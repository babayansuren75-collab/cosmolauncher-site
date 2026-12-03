// CosmoSkins — скин-сервер CosmoLauncher.
// 1) Yggdrasil-совместимый API для authlib-injector: игра берёт скины игроков отсюда (любая версия 1.7.10+).
//    Если у ника нет своего скина, а ник куплен у Mojang — отдаём скин лицензии.
// 2) API лаунчера: надеть скин (ник закрепляется за CosmoID), сбросить, узнать текущий.
// 3) Ответчик статуса для заголовков категорий в списке серверов (иконка папки вместо ошибки).
// Без зависимостей: нужен только Node.js 18+.

"use strict";
const http = require("http");
const net = require("net");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");

const PORT = +process.env.PORT || 8787;
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || "";
const FOLDERS_PORT = +process.env.FOLDERS_PORT || 25599;

fs.mkdirSync(path.join(DATA_DIR, "textures"), { recursive: true });

// ---------- Ключи подписи ----------
const keyFile = path.join(DATA_DIR, "signing-key.pem");
if (!fs.existsSync(keyFile)) {
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 4096 });
  fs.writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
}
const privateKey = crypto.createPrivateKey(fs.readFileSync(keyFile));
const publicPem = crypto.createPublicKey(privateKey).export({ type: "spki", format: "pem" });
const sign = (data) => crypto.sign("sha1", Buffer.from(data), privateKey).toString("base64");

// ---------- Хранилище ----------
const dbFile = path.join(DATA_DIR, "db.json");
let db = { players: {} }; // lowerName -> { name, uuid, owner, skin, model, updated }
try { db = JSON.parse(fs.readFileSync(dbFile, "utf8")); } catch {}
let saveTimer = null;
const save = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFileSync(dbFile + ".tmp", JSON.stringify(db));
    fs.renameSync(dbFile + ".tmp", dbFile);
  }, 200);
};
const byUuid = new Map();
for (const p of Object.values(db.players)) byUuid.set(p.uuid, p);

function offlineUuid(name) {
  const d = crypto.createHash("md5").update("OfflinePlayer:" + name).digest();
  d[6] = (d[6] & 0x0f) | 0x30;
  d[8] = (d[8] & 0x3f) | 0x80;
  return d.toString("hex");
}
const validName = (n) => typeof n === "string" && /^[A-Za-z0-9_]{3,16}$/.test(n);

function player(name, create = true) {
  const key = name.toLowerCase();
  let p = db.players[key];
  if (!p && create) {
    p = { name, uuid: offlineUuid(name), owner: null, skin: null, model: "classic", updated: Date.now() };
    db.players[key] = p;
    byUuid.set(p.uuid, p);
    save();
  }
  return p;
}

// ---------- Скины лицензии Mojang (если у ника нет своего) ----------
const mojangCache = new Map(); // lowerName -> { at, skin: {url, slim} | null }
async function mojangSkin(name) {
  const key = name.toLowerCase();
  const hit = mojangCache.get(key);
  if (hit && Date.now() - hit.at < 30 * 60 * 1000) return hit.skin;
  let skin = null;
  try {
    const r = await fetch(`https://api.mojang.com/users/profiles/minecraft/${encodeURIComponent(name)}`);
    if (r.status === 200) {
      const { id } = await r.json();
      const pr = await fetch(`https://sessionserver.mojang.com/session/minecraft/profile/${id}`);
      if (pr.ok) {
        const prof = await pr.json();
        const prop = (prof.properties || []).find((x) => x.name === "textures");
        if (prop) {
          const tex = JSON.parse(Buffer.from(prop.value, "base64").toString("utf8")).textures || {};
          if (tex.SKIN) skin = { url: tex.SKIN.url.replace(/^http:/, "https:"), slim: tex.SKIN.metadata?.model === "slim" };
        }
      }
    }
  } catch {}
  mojangCache.set(key, { at: Date.now(), skin });
  return skin;
}

async function texturesFor(p) {
  if (p.skin) return { url: `${PUBLIC_URL}/textures/${p.skin}`, slim: p.model === "slim" };
  return mojangSkin(p.name);
}

async function profileJson(p, signed) {
  const skin = await texturesFor(p);
  const textures = {};
  if (skin) textures.SKIN = skin.slim ? { url: skin.url, metadata: { model: "slim" } } : { url: skin.url };
  const value = Buffer.from(JSON.stringify({ timestamp: Date.now(), profileId: p.uuid, profileName: p.name, textures })).toString("base64");
  const prop = { name: "textures", value };
  if (signed) prop.signature = sign(value);
  return { id: p.uuid, name: p.name, properties: [prop] };
}

// ---------- PNG ----------
function pngSize(buf) {
  if (buf.length < 24 || buf.toString("latin1", 1, 4) !== "PNG") return null;
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

// ---------- CosmoID (Supabase) ----------
async function cosmoUser(req) {
  const auth = req.headers.authorization || "";
  if (!SUPABASE_URL || !auth.startsWith("Bearer ")) return null;
  try {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SUPABASE_ANON_KEY, Authorization: auth } });
    if (!r.ok) return null;
    const u = await r.json();
    return u && u.id ? u : null;
  } catch { return null; }
}

// ---------- HTTP ----------
function send(res, code, body, headers = {}) {
  const h = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization,content-type", "X-Authlib-Injector-API-Location": "/", ...headers };
  if (body === undefined || body === null) { res.writeHead(code, h); return res.end(); }
  if (Buffer.isBuffer(body)) { res.writeHead(code, h); return res.end(body); }
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", ...h });
  res.end(JSON.stringify(body));
}
const readBody = (req, limit = 1_000_000) => new Promise((resolve, reject) => {
  let size = 0; const chunks = [];
  req.on("data", (c) => { size += c.length; if (size > limit) { reject(new Error("too big")); req.destroy(); } else chunks.push(c); });
  req.on("end", () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); } catch { reject(new Error("bad json")); } });
  req.on("error", reject);
});
const err = (res, code, msg) => send(res, code, { error: "Error", errorMessage: msg });

const host = new URL(PUBLIC_URL).hostname;
const metadata = {
  meta: {
    serverName: "CosmoLauncher",
    implementationName: "CosmoSkins",
    implementationVersion: "1.0.0",
    links: { homepage: PUBLIC_URL },
    "feature.non_email_login": true,
  },
  skinDomains: [host, "textures.minecraft.net"],
  signaturePublickey: publicPem,
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, PUBLIC_URL);
  const p = url.pathname.replace(/\/+$/, "") || "/";
  try {
    if (req.method === "OPTIONS") return send(res, 204);

    // ----- Yggdrasil для authlib-injector -----
    if (req.method === "GET" && p === "/") return send(res, 200, metadata);

    let m = p.match(/^\/sessionserver\/session\/minecraft\/profile\/([0-9a-fA-F-]{32,36})$/);
    if (m && req.method === "GET") {
      const pl = byUuid.get(m[1].replace(/-/g, "").toLowerCase());
      if (!pl) return send(res, 204);
      return send(res, 200, await profileJson(pl, url.searchParams.get("unsigned") === "false"));
    }
    if (p === "/sessionserver/session/minecraft/join" && req.method === "POST") return send(res, 204);
    if (p === "/sessionserver/session/minecraft/hasJoined") {
      const name = url.searchParams.get("username") || "";
      const pl = validName(name) ? player(name, false) : null;
      return pl ? send(res, 200, await profileJson(pl, true)) : send(res, 204);
    }
    if (p === "/api/profiles/minecraft" && req.method === "POST") {
      const names = await readBody(req);
      if (!Array.isArray(names)) return err(res, 400, "Ожидается массив ников");
      return send(res, 200, names.filter(validName).slice(0, 100).map((n) => { const pl = player(n); return { id: pl.uuid, name: pl.name }; }));
    }
    m = p.match(/^\/api\/users\/profiles\/minecraft\/([A-Za-z0-9_]{3,16})$/);
    if (m) { const pl = player(m[1]); return send(res, 200, { id: pl.uuid, name: pl.name }); }
    if (p.startsWith("/authserver/")) return err(res, 403, "Вход через CosmoLauncher");

    // Сервисы Minecraft 1.19+ (чтобы не отключались чат и сетевая игра)
    const privileges = { onlineChat: { enabled: true }, multiplayerServer: { enabled: true }, multiplayerRealms: { enabled: false }, telemetry: { enabled: false } };
    if (p === "/minecraftservices/player/attributes") return send(res, 200, { privileges, profanityFilterPreferences: { profanityFilterOn: false } });
    if (p === "/minecraftservices/privileges") return send(res, 200, { privileges });
    if (p === "/minecraftservices/privacy/blocklist") return send(res, 200, { blockedProfiles: [] });
    if (p.startsWith("/minecraftservices/")) return send(res, 404);

    m = p.match(/^\/textures\/([0-9a-f]{64})$/);
    if (m && req.method === "GET") {
      const f = path.join(DATA_DIR, "textures", m[1] + ".png");
      if (!fs.existsSync(f)) return send(res, 404);
      return send(res, 200, fs.readFileSync(f), { "Content-Type": "image/png", "Cache-Control": "public, max-age=31536000, immutable" });
    }

    // ----- API лаунчера -----
    if (p === "/cosmo/hello" && req.method === "POST") {
      const { name } = await readBody(req);
      if (!validName(name)) return err(res, 400, "Неверный ник");
      const pl = player(name);
      return send(res, 200, { uuid: pl.uuid });
    }
    m = p.match(/^\/cosmo\/skin\/([A-Za-z0-9_]{3,16})$/);
    if (m && req.method === "GET") {
      const pl = player(m[1], false);
      const u = await cosmoUser(req);
      const skin = pl ? await texturesFor(pl) : await mojangSkin(m[1]);
      return send(res, 200, {
        name: pl ? pl.name : m[1],
        own: !!pl?.skin,
        claimed: !!pl?.owner,
        mine: !!(u && pl?.owner === u.id),
        url: skin ? skin.url : null,
        model: skin?.slim ? "slim" : "classic",
      });
    }
    if (p === "/cosmo/skin" && (req.method === "PUT" || req.method === "DELETE")) {
      const u = await cosmoUser(req);
      if (!u) return err(res, 401, "Войди в CosmoID, чтобы менять скин");
      const body = await readBody(req, 300_000);
      if (!validName(body.name)) return err(res, 400, "Неверный ник");
      const pl = player(body.name);
      if (pl.owner && pl.owner !== u.id) return err(res, 403, `Ник ${pl.name} уже закреплён за другим игроком`);
      pl.owner = u.id;
      if (req.method === "DELETE") {
        pl.skin = null;
      } else {
        const png = Buffer.from(String(body.png || "").replace(/^data:image\/png;base64,/, ""), "base64");
        const size = pngSize(png);
        if (!size || size.w !== 64 || (size.h !== 64 && size.h !== 32)) return err(res, 400, "Скин должен быть PNG 64×64 или 64×32");
        const hash = crypto.createHash("sha256").update(png).digest("hex");
        fs.writeFileSync(path.join(DATA_DIR, "textures", hash + ".png"), png);
        pl.skin = hash;
        pl.model = body.model === "slim" ? "slim" : "classic";
      }
      pl.updated = Date.now();
      save();
      return send(res, 200, { ok: true, url: pl.skin ? `${PUBLIC_URL}/textures/${pl.skin}` : null });
    }

    if (p === "/health") return send(res, 200, { ok: true, players: Object.keys(db.players).length });
    return err(res, 404, "Не найдено");
  } catch (e) {
    return err(res, 400, e.message || "Ошибка");
  }
});

// ---------- Ответчик статуса для заголовков категорий ----------
function crcTable() {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
}
const CRC = crcTable();
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function makePng(w, h, pixel) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = pixel(x, y);
      const o = y * (w * 4 + 1) + 1 + x * 4;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = a;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
// Пиксельная папка 16×16, растянутая до 64×64
const FOLDER = [
  "................", "................", ".TTTTT..........", "TLLLLLT.........", "TLLLLLTTTTTTTTT.", "TLLLLLLLLLLLLLLT",
  "TDDDDDDDDDDDDDDT", "TDMMMMMMMMMMMMDT", "TDMMMMMMMMMMMMDT", "TDMMMMMMMMMMMMDT", "TDMMMMMMMMMMMMDT", "TDMMMMMMMMMMMMDT",
  "TDDDDDDDDDDDDDDT", ".TTTTTTTTTTTTTT.", "................", "................",
];
const FC = { T: [36, 18, 80, 255], L: [167, 139, 250, 255], D: [109, 63, 214, 255], M: [139, 92, 246, 255] };
const folderIcon = "data:image/png;base64," + makePng(64, 64, (x, y) => FC[FOLDER[y >> 2][x >> 2]] || [0, 0, 0, 0]).toString("base64");

function varint(n) { const out = []; n >>>= 0; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b); } while (n); return Buffer.from(out); }
function readVarint(buf, pos) { let v = 0, s = 0, b; do { if (pos >= buf.length) return null; b = buf[pos++]; v |= (b & 0x7f) << s; s += 7; } while (b & 0x80 && s < 35); return [v, pos]; }
const packet = (id, payload) => { const body = Buffer.concat([varint(id), payload]); return Buffer.concat([varint(body.length), body]); };
const mcString = (s) => { const b = Buffer.from(s, "utf8"); return Buffer.concat([varint(b.length), b]); };

const folders = net.createServer((sock) => {
  sock.setTimeout(8000, () => sock.destroy());
  let buf = Buffer.alloc(0);
  let state = 0, protocol = 0;
  sock.on("error", () => {});
  sock.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    if (state === 0 && buf[0] === 0xfe) { // очень старые версии (до 1.7)
      const s = ["§1", "127", "Категория", "Категория CosmoLauncher", "0", "0"].join("\0");
      const body = Buffer.from(s, "utf16le").swap16();
      const head = Buffer.from([0xff, 0, 0]); head.writeUInt16BE(s.length, 1);
      return sock.end(Buffer.concat([head, body]));
    }
    for (;;) {
      const l = readVarint(buf, 0); if (!l) return;
      const [len, p0] = l; if (buf.length < p0 + len) return;
      const pkt = buf.subarray(p0, p0 + len); buf = buf.subarray(p0 + len);
      const idr = readVarint(pkt, 0); if (!idr) return;
      const [id, p1] = idr;
      if (state === 0 && id === 0) {
        const pr = readVarint(pkt, p1); protocol = pr ? pr[0] : 0;
        const next = pkt[pkt.length - 1];
        state = next === 2 ? 2 : 1;
      } else if (state === 1 && id === 0) {
        const status = {
          version: { name: "Категория", protocol },
          players: { max: 0, online: 0 },
          description: { text: "§7Категория из CosmoLauncher §8— §fсерверы ниже ⬇" },
          favicon: folderIcon,
        };
        sock.write(packet(0, mcString(JSON.stringify(status))));
      } else if (state === 1 && id === 1) {
        sock.end(packet(1, pkt.subarray(p1)));
      } else if (state === 2) {
        sock.end(packet(0, mcString(JSON.stringify({ text: "Это заголовок категории — выбери сервер ниже", color: "light_purple" }))));
      }
    }
  });
});

server.listen(PORT, () => console.log(`CosmoSkins: ${PUBLIC_URL} (порт ${PORT})`));
folders.listen(FOLDERS_PORT, () => console.log(`Заголовки категорий: порт ${FOLDERS_PORT}`));

module.exports = { offlineUuid, makePng, profileJson, player, server, folders };
