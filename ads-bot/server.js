// CosmoAds — покупка рекламы CosmoLauncher: Telegram-бот + API для сайта + вебхуки оплаты.
// Без зависимостей, Node.js 18+. Все ключи — в переменных окружения (см. env.example).
"use strict";

const http = require("http");
const crypto = require("crypto");

// ---------------- Настройки ----------------
const env = (k, d = "") => (process.env[k] ?? d).trim();
const CFG = {
  botToken: env("BOT_TOKEN"),
  admins: env("ADMIN_TELEGRAM_ID").split(",").map((s) => s.trim()).filter(Boolean).map(Number),
  manager: env("MANAGER_USERNAME", "cosmolauncher_help").replace(/^@/, ""),
  supabaseUrl: env("SUPABASE_URL", "https://ytivtplcdsgwmzuxykhk.supabase.co").replace(/\/$/, ""),
  serviceKey: env("SUPABASE_SERVICE_ROLE_KEY"),
  publicUrl: env("PUBLIC_URL", "https://cosmolauncher.com").replace(/\/$/, ""),
  port: +env("PORT", "8790"),
  provider: env("PAY_PROVIDER", "cryptobot"), // cryptobot | nowpayments | none
  cryptobotToken: env("CRYPTOBOT_TOKEN"),
  cryptobotTestnet: env("CRYPTOBOT_TESTNET", "0") === "1",
  cryptobotAssets: env("CRYPTOBOT_ASSETS", "USDT,TON,BTC,LTC"),
  nowKey: env("NOWPAYMENTS_API_KEY"),
  nowIpnSecret: env("NOWPAYMENTS_IPN_SECRET"),
  slotPrices: env("SLOT_PRICES"), // JSON: {"top":{"base":20000,"step":2000,"discount":12,"days":30}}
};
for (const k of ["botToken", "serviceKey"]) {
  if (!CFG[k]) { console.error(`Нет ${k === "botToken" ? "BOT_TOKEN" : "SUPABASE_SERVICE_ROLE_KEY"} в окружении — бот не запущен`); process.exit(1); }
}
if (!CFG.admins.length) console.warn("ADMIN_TELEGRAM_ID не задан — заявки некому модерировать");
let BOT_USERNAME = env("BOT_USERNAME").replace(/^@/, "");

const log = (...a) => console.log(new Date().toISOString(), ...a);
const rub = (n) => `${Number(n).toLocaleString("ru-RU")} ₽`;
const esc = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);

// ---------------- Supabase (сервисный ключ: обходит RLS, хранится только на сервере) ----------------
async function sb(path, { method = "GET", body, prefer, headers = {} } = {}) {
  const r = await fetch(`${CFG.supabaseUrl}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: CFG.serviceKey,
      Authorization: `Bearer ${CFG.serviceKey}`,
      "Content-Type": "application/json",
      ...(prefer ? { Prefer: prefer } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}
const one = async (path) => (await sb(path))[0] ?? null;
const rpc = (fn, args) => sb(`rpc/${fn}`, { method: "POST", body: args });
const patch = (table, filter, body) => sb(`${table}?${filter}`, { method: "PATCH", body: { ...body, updated_at: new Date().toISOString() }, prefer: "return=representation" });
const insert = async (table, body) => (await sb(table, { method: "POST", body, prefer: "return=representation" }))[0];

async function uploadBanner(path, bytes, mime) {
  const r = await fetch(`${CFG.supabaseUrl}/storage/v1/object/ad-media/${path}`, {
    method: "POST",
    headers: { apikey: CFG.serviceKey, Authorization: `Bearer ${CFG.serviceKey}`, "Content-Type": mime, "x-upsert": "true" },
    body: bytes,
  });
  if (!r.ok) throw new Error(`Загрузка баннера: ${r.status} ${await r.text()}`);
}

/** Пользователь сайта по его токену CosmoID */
async function cosmoUser(req) {
  const auth = req.headers.authorization || "";
  if (!auth.startsWith("Bearer ")) return null;
  const r = await fetch(`${CFG.supabaseUrl}/auth/v1/user`, { headers: { apikey: CFG.serviceKey, Authorization: auth } });
  if (!r.ok) return null;
  const u = await r.json();
  return u && u.id ? u : null;
}

// Цены из .env (если заданы) переписывают цены в базе при старте
async function applySlotPrices() {
  if (!CFG.slotPrices) return;
  try {
    const p = JSON.parse(CFG.slotPrices);
    for (const [id, v] of Object.entries(p)) {
      const body = {};
      if (v.base) body.base_price_rub = v.base;
      if (v.step !== undefined) body.step_rub = v.step;
      if (v.discount !== undefined) body.position_discount_pct = v.discount;
      if (v.days) body.duration_days = v.days;
      if (v.positions) body.positions = v.positions;
      if (Object.keys(body).length) await sb(`ad_slots?id=eq.${encodeURIComponent(id)}`, { method: "PATCH", body });
    }
    log("Цены слотов обновлены из SLOT_PRICES");
  } catch (e) {
    console.error("SLOT_PRICES: неверный JSON —", e.message);
  }
}

// ---------------- Заказы ----------------
const slotById = (id) => one(`ad_slots?id=eq.${encodeURIComponent(id)}&select=*`);
const orderByToken = (t) => one(`ad_orders?token=eq.${encodeURIComponent(t)}&select=*`);
const orderById = (id) => one(`ad_orders?id=eq.${id}&select=*`);
const subById = (id) => one(`server_submissions?id=eq.${id}&select=*`);
const subByOrder = (id) => one(`server_submissions?order_id=eq.${id}&select=*&order=created_at.desc`);

async function createOrder({ slotId, position, method, userId = null, tgUserId = null }) {
  const slot = await slotById(slotId);
  if (!slot || !slot.active) throw new Error("Такого рекламного места нет");
  position = Math.floor(+position);
  if (!(position >= 1 && position <= slot.positions)) throw new Error(`Место: от 1 до ${slot.positions}`);
  const price = await rpc("ad_price", { p_slot: slotId, p_position: position });
  const order = await insert("ad_orders", {
    slot_id: slotId, position, amount_rub: price, method, user_id: userId, tg_user_id: tgUserId,
    provider: method === "crypto" ? CFG.provider : null,
  });
  if (method === "crypto") {
    const inv = await createInvoice(order, slot);
    return (await patch("ad_orders", `id=eq.${order.id}`, { provider_invoice_id: String(inv.id), pay_url: inv.url }))[0];
  }
  return order;
}

const botLink = (start) => `https://t.me/${BOT_USERNAME}?start=${start}`;

// ---------------- Крипто-шлюзы ----------------
const CRYPTOBOT_API = () => (CFG.cryptobotTestnet ? "https://testnet-pay.crypt.bot/api" : "https://pay.crypt.bot/api");

async function cryptobot(method, params) {
  const r = await fetch(`${CRYPTOBOT_API()}/${method}`, {
    method: "POST",
    headers: { "Crypto-Pay-API-Token": CFG.cryptobotToken, "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(`CryptoBot: ${JSON.stringify(j.error)}`);
  return j.result;
}

async function createInvoice(order, slot) {
  const desc = `CosmoLauncher: ${slot.title}, место ${order.position}, ${slot.duration_days} дн.`;
  if (CFG.provider === "cryptobot") {
    if (!CFG.cryptobotToken) throw new Error("Оплата криптой ещё не настроена (CRYPTOBOT_TOKEN)");
    const inv = await cryptobot("createInvoice", {
      currency_type: "fiat", fiat: "RUB", amount: String(order.amount_rub), accepted_assets: CFG.cryptobotAssets,
      description: desc, payload: order.token, expires_in: 3600,
      paid_btn_name: "openBot", paid_btn_url: botLink(`order_${order.token}`),
    });
    return { id: inv.invoice_id, url: inv.bot_invoice_url || inv.mini_app_invoice_url || inv.web_app_invoice_url };
  }
  if (CFG.provider === "nowpayments") {
    if (!CFG.nowKey) throw new Error("Оплата криптой ещё не настроена (NOWPAYMENTS_API_KEY)");
    const r = await fetch("https://api.nowpayments.io/v1/invoice", {
      method: "POST",
      headers: { "x-api-key": CFG.nowKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        price_amount: order.amount_rub, price_currency: "rub", order_id: order.token, order_description: desc,
        ipn_callback_url: `${CFG.publicUrl}/api/pay/nowpayments`, success_url: botLink(`order_${order.token}`),
        cancel_url: `${CFG.publicUrl}/ads`,
      }),
    });
    const j = await r.json();
    if (!r.ok || !j.invoice_url) throw new Error(`NOWPayments: ${JSON.stringify(j).slice(0, 200)}`);
    return { id: j.id, url: j.invoice_url };
  }
  throw new Error("Оплата криптой отключена — выбери оплату картой");
}

/** Проверка оплаты напрямую у шлюза (если вебхук не дошёл) */
async function refreshPaid(order) {
  if (order.status !== "created" || order.method !== "crypto") return order;
  try {
    if (order.provider === "cryptobot" && order.provider_invoice_id) {
      const res = await cryptobot("getInvoices", { invoice_ids: order.provider_invoice_id });
      const inv = (res.items || [])[0];
      if (inv && inv.status === "paid") return markPaid(order);
    }
  } catch (e) {
    log("refreshPaid:", e.message);
  }
  return order;
}

async function markPaid(order) {
  if (order.status !== "created") return order;
  const [o] = await patch("ad_orders", `id=eq.${order.id}&status=eq.created`, { status: "paid", paid_at: new Date().toISOString() });
  if (o) {
    log(`Заказ ${o.token} оплачен`);
    if (o.tg_user_id) startQuestionnaire(o.tg_user_id, o).catch((e) => log("questionnaire:", e.message));
    notifyAdmins(`💰 Оплачен заказ <code>${o.token}</code>: место ${o.position} (${esc(o.slot_id)}), ${rub(o.amount_rub)}. Ждём данные сервера от клиента.`);
  }
  return o || order;
}

// ---------------- Telegram ----------------
async function tg(method, params = {}) {
  const r = await fetch(`https://api.telegram.org/bot${CFG.botToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(`Telegram ${method}: ${j.description}`);
  return j.result;
}
const send = (chat_id, text, extra = {}) => tg("sendMessage", { chat_id, text, parse_mode: "HTML", disable_web_page_preview: true, ...extra });
const kb = (rows) => ({ reply_markup: { inline_keyboard: rows } });
const btn = (text, data) => ({ text, callback_data: data });
const urlBtn = (text, url) => ({ text, url });
const notifyAdmins = (text, extra) => Promise.all(CFG.admins.map((a) => send(a, text, extra).catch((e) => log("admin:", e.message))));

// Сессии анкеты: tgUserId → { step, subId, orderId, modes }
const sessions = new Map();
// Админ пишет причину отказа: adminId → subId
const rejecting = new Map();

const MODES = [["anarchy", "Анархия"], ["grief", "Гриферский"], ["pvp", "PvP"], ["minigames", "Мини-игры"], ["survival", "Выживание"], ["skyblock", "SkyBlock"], ["rp", "RP"]];
const AUTH = { offline: "Пиратка", license: "Лицензия", both: "Пиратка + лицензия" };

async function startQuestionnaire(tgId, order, prefill = {}) {
  let sub = await subByOrder(order.id);
  if (!sub) {
    sub = await insert("server_submissions", { order_id: order.id, user_id: order.user_id, tg_user_id: tgId, status: "draft", ...prefill });
  } else if (sub.status === "approved") {
    return send(tgId, "Этот заказ уже опубликован ✅");
  } else {
    await patch("server_submissions", `id=eq.${sub.id}`, { status: "draft", tg_user_id: tgId, ...prefill });
  }
  sessions.set(tgId, { step: prefill.name ? (prefill.ip ? "version" : "ip") : "name", subId: sub.id, orderId: order.id, modes: sub.modes || [] });
  const slot = await slotById(order.slot_id);
  await send(tgId, `✅ Оплата подтверждена: <b>${esc(slot?.title)}</b>, место <b>${order.position}</b>.\n\nЗаполним карточку сервера — это пара минут.`);
  return askStep(tgId);
}

async function askStep(tgId) {
  const s = sessions.get(tgId);
  if (!s) return;
  const skip = kb([[btn("Пропустить", "skip")]]);
  switch (s.step) {
    case "name": return send(tgId, "1/7 · <b>Название сервера</b> (до 40 символов):");
    case "ip": return send(tgId, "2/7 · <b>IP-адрес</b> (например play.server.ru или 1.2.3.4:25565):");
    case "version": return send(tgId, "3/7 · <b>Версия</b> (например 1.16.5–1.21):");
    case "description": return send(tgId, "4/7 · <b>Короткое описание</b> — что есть на сервере (до 300 символов):");
    case "banner": return send(tgId, "5/7 · <b>Обложка/баннер</b> — пришли картинку (лучше 1280×400 или 16:9):", skip);
    case "auth": return send(tgId, "6/7 · <b>Какой вход</b> на сервере?", kb([[btn("Пиратка", "auth:offline"), btn("Лицензия", "auth:license")], [btn("Оба", "auth:both")]]));
    case "modes": return send(tgId, "7/7 · <b>Режимы</b> — выбери всё, что есть, и нажми «Готово»:", modesKb(s.modes));
    case "confirm": return showSummary(tgId);
  }
}

function modesKb(sel) {
  const rows = [];
  for (let i = 0; i < MODES.length; i += 3) rows.push(MODES.slice(i, i + 3).map(([k, l]) => btn(`${sel.includes(k) ? "✅ " : ""}${l}`, `mode:${k}`)));
  rows.push([btn("Готово →", "modes:done")]);
  return kb(rows);
}

async function showSummary(tgId) {
  const s = sessions.get(tgId);
  const sub = await subById(s.subId);
  const text = cardText(sub) + "\n\nВсё верно?";
  return send(tgId, text, kb([[btn("✅ Отправить на модерацию", "submit")], [btn("✏️ Заполнить заново", "restart")]]));
}

function cardText(sub, order) {
  return [
    `<b>${esc(sub.name)}</b>`,
    `IP: <code>${esc(sub.ip)}</code>`,
    `Версия: ${esc(sub.version || "—")}`,
    `Вход: ${AUTH[sub.auth_type] || "—"}`,
    `Режимы: ${(sub.modes || []).map((m) => MODES.find((x) => x[0] === m)?.[1] || m).join(", ") || "—"}`,
    sub.description ? `\n${esc(sub.description)}` : "",
    order ? `\nЗаказ: место <b>${order.position}</b> (${esc(order.slot_id)}), ${rub(order.amount_rub)}, ${order.method === "crypto" ? "крипта" : "карта"}` : "",
  ].filter(Boolean).join("\n");
}

const bannerUrl = (p) => `${CFG.supabaseUrl}/storage/v1/object/public/ad-media/${p}`;

async function submitForModeration(tgId, from) {
  const s = sessions.get(tgId);
  if (!s) return;
  const sub = (await patch("server_submissions", `id=eq.${s.subId}`, { status: "pending_moderation", tg_username: from.username || null }))[0];
  const order = (await patch("ad_orders", `id=eq.${s.orderId}`, { status: "submitted", tg_user_id: tgId }))[0];
  sessions.delete(tgId);
  const who = from.username ? `@${esc(from.username)}` : `<a href="tg://user?id=${tgId}">${esc(from.first_name || "клиент")}</a>`;
  const caption = `🆕 <b>Заявка на рекламу</b> от ${who}\n\n${cardText(sub, order)}`;
  const buttons = kb([[btn("✅ Одобрить", `approve:${sub.id}`), btn("❌ Отклонить", `reject:${sub.id}`)]]);
  for (const a of CFG.admins) {
    try {
      if (sub.banner_path) await tg("sendPhoto", { chat_id: a, photo: bannerUrl(sub.banner_path), caption, parse_mode: "HTML", ...buttons });
      else await send(a, caption, buttons);
    } catch (e) {
      log("admin send:", e.message);
      await send(a, caption, buttons).catch(() => {});
    }
  }
  return send(tgId, "📨 Заявка отправлена на модерацию. Обычно это занимает до нескольких часов — я напишу, когда сервер появится в лаунчере.");
}

async function onText(msg) {
  const tgId = msg.from.id;
  const text = (msg.text || "").trim();

  // Админ пишет причину отказа
  if (rejecting.has(tgId) && text && !text.startsWith("/")) {
    const subId = rejecting.get(tgId);
    rejecting.delete(tgId);
    const sub = (await patch("server_submissions", `id=eq.${subId}`, { status: "rejected", reject_reason: text.slice(0, 500) }))[0];
    if (sub?.order_id) await patch("ad_orders", `id=eq.${sub.order_id}`, { status: "paid" });
    if (sub?.tg_user_id) {
      await send(sub.tg_user_id, `❌ Заявку на рекламу вернули на доработку.\n\n<b>Причина:</b> ${esc(text)}`, kb([[btn("✏️ Исправить заявку", `fix:${sub.id}`)]]));
    }
    return send(tgId, "Причина отправлена клиенту.");
  }

  if (text.startsWith("/start")) return onStart(msg, text.split(/\s+/)[1] || "");
  if (text === "/cancel") { sessions.delete(tgId); return send(tgId, "Ок, отменил. /start — начать заново."); }
  if (text === "/id") return send(tgId, `Твой Telegram ID: <code>${tgId}</code>`);

  const s = sessions.get(tgId);
  if (!s) return send(tgId, "Привет! Я помогу разместить твой сервер в CosmoLauncher.", mainMenu());

  // Шаг ввода (баннер ждём картинкой)
  if (s.step === "banner" && msg.photo) return onBanner(msg, s);
  if (!text) return askStep(tgId);
  const set = (field, value, next) => patch("server_submissions", `id=eq.${s.subId}`, { [field]: value }).then(() => { s.step = next; return askStep(tgId); });
  switch (s.step) {
    case "name": return text.length > 40 ? send(tgId, "Слишком длинно — до 40 символов") : set("name", text, s.cardFlow ? "ip" : "ip");
    case "ip":
      if (!/^[\w.-]+(:\d{2,5})?$/.test(text)) return send(tgId, "Похоже, это не IP. Пример: play.server.ru или 1.2.3.4:25565");
      if (s.cardFlow) return finishCardRequest(msg, s, text);
      return set("ip", text.toLowerCase(), "version");
    case "version": return set("version", text.slice(0, 30), "description");
    case "description": return set("description", text.slice(0, 300), "banner");
    case "banner": return send(tgId, "Пришли картинку или нажми «Пропустить».", kb([[btn("Пропустить", "skip")]]));
    default: return askStep(tgId);
  }
}

async function onBanner(msg, s) {
  const photo = msg.photo[msg.photo.length - 1];
  try {
    const file = await tg("getFile", { file_id: photo.file_id });
    const r = await fetch(`https://api.telegram.org/file/bot${CFG.botToken}/${file.file_path}`);
    const bytes = Buffer.from(await r.arrayBuffer());
    const path = `${s.subId}/banner-${Date.now()}.jpg`;
    await uploadBanner(path, bytes, "image/jpeg");
    await patch("server_submissions", `id=eq.${s.subId}`, { banner_path: path });
    s.step = "auth";
    return askStep(msg.from.id);
  } catch (e) {
    log("banner:", e.message);
    return send(msg.from.id, "Не получилось сохранить картинку, попробуй ещё раз или нажми «Пропустить».", kb([[btn("Пропустить", "skip")]]));
  }
}

function mainMenu() {
  return kb([[btn("📣 Купить рекламу", "menu:slots")], [urlBtn("🌐 Места и цены на сайте", `${CFG.publicUrl}/ads`)], [urlBtn("💬 Менеджер", `https://t.me/${CFG.manager}`)]]);
}

async function onStart(msg, param) {
  const tgId = msg.from.id;
  sessions.delete(tgId);
  // Сценарий А: оплачено криптой на сайте
  let m = param.match(/^order_([a-f0-9]{16,64})$/);
  if (m) {
    let order = await orderByToken(m[1]);
    if (!order) return send(tgId, "Заказ не найден. Проверь ссылку или напиши менеджеру @" + CFG.manager);
    if (order.tg_user_id && order.tg_user_id !== tgId) return send(tgId, "Этот заказ уже привязан к другому Telegram-аккаунту.");
    if (!order.tg_user_id) order = (await patch("ad_orders", `id=eq.${order.id}`, { tg_user_id: tgId }))[0];
    order = await refreshPaid(order);
    if (order.status === "created") {
      return send(tgId, "⏳ Оплата по этому заказу ещё не пришла. Если ты уже оплатил — подожди минуту и нажми кнопку.", kb([[btn("🔄 Проверить оплату", `check:${order.token}`)], ...(order.pay_url ? [[urlBtn("💳 Оплатить", order.pay_url)]] : [])]));
    }
    if (order.status === "published") return send(tgId, "Этот заказ уже опубликован ✅");
    return startQuestionnaire(tgId, order);
  }
  // Сценарий Б: оплата картой — card_<slot>_<позиция>
  m = param.match(/^card_([a-z0-9]{2,16})_(\d{1,2})$/);
  if (m) return startCardFlow(tgId, m[1], +m[2]);
  return send(tgId, "Привет! Я бот рекламы <b>CosmoLauncher</b> — помогу вывести твой сервер в топ лаунчера.", mainMenu());
}

async function startCardFlow(tgId, slotId, position) {
  const slot = await slotById(slotId);
  if (!slot || position < 1 || position > slot.positions) return send(tgId, "Такого места нет. Выбери заново:", mainMenu());
  const price = await rpc("ad_price", { p_slot: slotId, p_position: position });
  sessions.set(tgId, { step: "name", cardFlow: true, slotId, position, price });
  return send(tgId, `💳 <b>Оплата картой</b>\n${esc(slot.title)}, место <b>${position}</b> — <b>${rub(price)}</b> за ${slot.duration_days} дн.\n\nНапиши <b>название сервера</b>:`);
}

async function finishCardRequest(msg, s, ip) {
  const tgId = msg.from.id;
  // В карточном сценарии name сохраняем в сессии, пока нет заказа
  const order = await createOrder({ slotId: s.slotId, position: s.position, method: "card", tgUserId: tgId });
  const sub = await insert("server_submissions", { order_id: order.id, tg_user_id: tgId, tg_username: msg.from.username || null, name: s.name, ip: ip.toLowerCase(), status: "draft" });
  sessions.delete(tgId);
  const who = msg.from.username ? `@${esc(msg.from.username)}` : `<a href="tg://user?id=${tgId}">${esc(msg.from.first_name || "клиент")}</a>`;
  await notifyAdmins(
    `💳 <b>Заявка на оплату картой</b>\nКлиент: ${who} (ID <code>${tgId}</code>)\nМесто: <b>${order.position}</b> (${esc(order.slot_id)})\nСумма: <b>${rub(order.amount_rub)}</b>\nСервер: <b>${esc(sub.name)}</b> — <code>${esc(sub.ip)}</code>\nЗаказ: <code>${order.token}</code>`,
    kb([[btn("✅ Оплата получена", `cardpaid:${order.id}`)], [btn("🗑 Отменить заявку", `cardcancel:${order.id}`)]]),
  );
  return send(tgId, `✅ Заявка отправлена, с вами скоро свяжется менеджер @${CFG.manager} для оплаты картой и размещения.`);
}

async function showSlots(chatId) {
  const board = await rpc("ad_board", {});
  const slots = [...new Map(board.map((r) => [r.slot_id, r])).values()];
  for (const s of slots) {
    const rows = board.filter((r) => r.slot_id === s.slot_id);
    const lines = rows.map((r) => `${r.position}. ${r.occupied ? `<b>${esc(r.server_name)}</b>` : "<i>свободно</i>"} — ${rub(r.price_rub)}`);
    const buttons = [];
    for (let i = 0; i < rows.length; i += 5) buttons.push(rows.slice(i, i + 5).map((r) => btn(`${r.position} · ${Math.round(r.price_rub / 1000)}k`, `pick:${r.slot_id}:${r.position}`)));
    await send(chatId, `📍 <b>${esc(s.slot_title)}</b> (${s.duration_days} дн.)\n${esc(s.slot_description)}\n\n${lines.join("\n")}\n\nЗаняв место, ты встаёшь на него, а все ниже сдвигаются на одну позицию.`, kb(buttons));
  }
}

async function onCallback(q) {
  const tgId = q.from.id;
  const data = q.data || "";
  const answer = (text) => tg("answerCallbackQuery", { callback_query_id: q.id, text }).catch(() => {});
  const s = sessions.get(tgId);
  const isAdmin = CFG.admins.includes(tgId);
  const [cmd, a1, a2] = data.split(":");

  try {
    if (cmd === "menu") { await answer(); return showSlots(tgId); }
    if (cmd === "pick") {
      await answer();
      const price = await rpc("ad_price", { p_slot: a1, p_position: +a2 });
      const rows = [[btn("💳 Картой (через менеджера)", `paycard:${a1}:${a2}`)]];
      if (CFG.provider !== "none") rows.unshift([btn("🪙 Криптой (автоматически)", `paycrypto:${a1}:${a2}`)]);
      return send(tgId, `Место <b>${a2}</b> — <b>${rub(price)}</b>. Как оплатишь?`, kb(rows));
    }
    if (cmd === "paycard") { await answer(); return startCardFlow(tgId, a1, +a2); }
    if (cmd === "paycrypto") {
      await answer("Создаю счёт…");
      const order = await createOrder({ slotId: a1, position: +a2, method: "crypto", tgUserId: tgId });
      return send(tgId, `🪙 Счёт на <b>${rub(order.amount_rub)}</b> создан. После оплаты вернись сюда и нажми «Проверить».`, kb([[urlBtn("Оплатить", order.pay_url)], [btn("🔄 Проверить оплату", `check:${order.token}`)]]));
    }
    if (cmd === "check") {
      let order = await orderByToken(a1);
      if (!order) return answer("Заказ не найден");
      order = await refreshPaid(order);
      if (order.status === "created") return answer("Оплата ещё не пришла");
      await answer("Оплачено!");
      return startQuestionnaire(tgId, order);
    }
    // Анкета
    if (cmd === "skip" && s?.step === "banner") { await answer(); s.step = "auth"; return askStep(tgId); }
    if (cmd === "auth" && s) { await answer(); await patch("server_submissions", `id=eq.${s.subId}`, { auth_type: a1 }); s.step = "modes"; return askStep(tgId); }
    if (cmd === "mode" && s) {
      s.modes = s.modes.includes(a1) ? s.modes.filter((m) => m !== a1) : [...s.modes, a1];
      await answer();
      return tg("editMessageReplyMarkup", { chat_id: tgId, message_id: q.message.message_id, ...modesKb(s.modes) }).catch(() => {});
    }
    if (cmd === "modes" && s) { await answer(); await patch("server_submissions", `id=eq.${s.subId}`, { modes: s.modes }); s.step = "confirm"; return askStep(tgId); }
    if (cmd === "submit" && s) { await answer(); return submitForModeration(tgId, q.from); }
    if (cmd === "restart" && s) { await answer(); s.step = "name"; return askStep(tgId); }
    if (cmd === "fix") {
      await answer();
      const sub = await subById(a1);
      if (!sub || sub.tg_user_id !== tgId) return;
      const order = await orderById(sub.order_id);
      return startQuestionnaire(tgId, order);
    }

    // Модерация
    if (cmd === "approve" && isAdmin) {
      const pos = await rpc("ad_publish", { p_submission: a1 });
      const sub = await subById(a1);
      await answer(`Опубликовано на месте ${pos}`);
      await tg("editMessageReplyMarkup", { chat_id: tgId, message_id: q.message.message_id, reply_markup: { inline_keyboard: [[btn(`✅ Опубликовано (место ${pos})`, "noop")]] } }).catch(() => {});
      if (sub?.tg_user_id) await send(sub.tg_user_id, `🎉 Сервер <b>${esc(sub.name)}</b> опубликован в CosmoLauncher на месте <b>${pos}</b>! Он появится у игроков в течение пары минут.`);
      return;
    }
    if (cmd === "reject" && isAdmin) {
      rejecting.set(tgId, a1);
      await answer();
      return send(tgId, "Напиши причину отказа одним сообщением — я перешлю её клиенту.");
    }
    if (cmd === "cardpaid" && isAdmin) {
      const order = await orderById(a1);
      if (!order) return answer("Заказ не найден");
      const o = await markPaid(order);
      await answer("Оплата отмечена");
      await tg("editMessageReplyMarkup", { chat_id: tgId, message_id: q.message.message_id, reply_markup: { inline_keyboard: [[btn("💰 Оплата получена", "noop")]] } }).catch(() => {});
      const sub = await subByOrder(o.id);
      if (o.tg_user_id) await startQuestionnaire(o.tg_user_id, o, sub ? { name: sub.name, ip: sub.ip } : {});
      return;
    }
    if (cmd === "cardcancel" && isAdmin) {
      const [o] = await patch("ad_orders", `id=eq.${a1}`, { status: "cancelled" });
      await answer("Отменено");
      if (o?.tg_user_id) await send(o.tg_user_id, `Заявку на рекламу отменили. Вопросы — @${CFG.manager}`);
      return;
    }
    return answer();
  } catch (e) {
    log("callback:", e.message);
    return answer(e.message.slice(0, 180));
  }
}

// Название в карточном сценарии хранится в сессии до создания заказа
const _onText = onText;
async function onTextWrapped(msg) {
  const s = sessions.get(msg.from.id);
  if (s?.cardFlow && s.step === "name" && msg.text && !msg.text.startsWith("/")) {
    if (msg.text.trim().length > 40) return send(msg.from.id, "Слишком длинно — до 40 символов");
    s.name = msg.text.trim();
    s.step = "ip";
    return send(msg.from.id, "Теперь <b>IP-адрес</b> сервера:");
  }
  return _onText(msg);
}

async function poll() {
  let offset = 0;
  for (;;) {
    try {
      const updates = await tg("getUpdates", { offset, timeout: 50, allowed_updates: ["message", "callback_query"] });
      for (const u of updates) {
        offset = u.update_id + 1;
        try {
          if (u.message?.from && u.message.chat.type === "private") await onTextWrapped(u.message);
          else if (u.callback_query) await onCallback(u.callback_query);
        } catch (e) {
          log("update:", e.message);
          const chat = u.message?.chat?.id || u.callback_query?.from?.id;
          if (chat) send(chat, "Что-то пошло не так 😕 Попробуй ещё раз или напиши @" + CFG.manager).catch(() => {});
        }
      }
    } catch (e) {
      log("poll:", e.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

// ---------------- HTTP API для сайта и вебхуки ----------------
function json(res, code, body) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": CFG.publicUrl, "Access-Control-Allow-Headers": "authorization,content-type", "Access-Control-Allow-Methods": "GET,POST,OPTIONS" });
  res.end(JSON.stringify(body));
}
const readRaw = (req, limit = 100_000) => new Promise((resolve, reject) => {
  const chunks = []; let size = 0;
  req.on("data", (c) => { size += c.length; if (size > limit) { reject(new Error("too big")); req.destroy(); } else chunks.push(c); });
  req.on("end", () => resolve(Buffer.concat(chunks)));
  req.on("error", reject);
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, CFG.publicUrl);
  const p = url.pathname.replace(/\/+$/, "");
  try {
    if (req.method === "OPTIONS") return json(res, 204, {});
    if (p === "/api/health") return json(res, 200, { ok: true, bot: BOT_USERNAME, provider: CFG.provider });

    // Создать заказ с сайта (нужен вход в CosmoID)
    if (p === "/api/ads/orders" && req.method === "POST") {
      const user = await cosmoUser(req);
      if (!user) return json(res, 401, { error: "Войди в CosmoID" });
      const body = JSON.parse((await readRaw(req)).toString() || "{}");
      const method = body.method === "card" ? "card" : "crypto";
      if (method === "card") {
        // Карта — через менеджера в боте, заказ создаст бот
        return json(res, 200, { method, botUrl: botLink(`card_${body.slotId}_${+body.position}`) });
      }
      const order = await createOrder({ slotId: String(body.slotId || ""), position: body.position, method, userId: user.id });
      return json(res, 200, { method, token: order.token, amount: order.amount_rub, payUrl: order.pay_url, botUrl: botLink(`order_${order.token}`) });
    }
    // Статус своего заказа
    let m = p.match(/^\/api\/ads\/orders\/([a-f0-9]{16,64})$/);
    if (m && req.method === "GET") {
      const user = await cosmoUser(req);
      if (!user) return json(res, 401, { error: "Войди в CosmoID" });
      let order = await orderByToken(m[1]);
      if (!order || order.user_id !== user.id) return json(res, 404, { error: "Заказ не найден" });
      order = await refreshPaid(order);
      return json(res, 200, { token: order.token, status: order.status, amount: order.amount_rub, slotId: order.slot_id, position: order.position, payUrl: order.pay_url, botUrl: botLink(`order_${order.token}`) });
    }
    // Вебхук CryptoBot
    if (p === "/api/pay/cryptobot" && req.method === "POST") {
      const raw = await readRaw(req);
      const secret = crypto.createHash("sha256").update(CFG.cryptobotToken).digest();
      const sig = crypto.createHmac("sha256", secret).update(raw).digest("hex");
      const got = String(req.headers["crypto-pay-api-signature"] || "");
      if (!CFG.cryptobotToken || got.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(got))) return json(res, 401, { error: "bad signature" });
      const upd = JSON.parse(raw.toString());
      if (upd.update_type === "invoice_paid" && upd.payload?.payload) {
        const order = await orderByToken(upd.payload.payload);
        if (order) await markPaid(order);
      }
      return json(res, 200, { ok: true });
    }
    // Вебхук NOWPayments (IPN)
    if (p === "/api/pay/nowpayments" && req.method === "POST") {
      const raw = await readRaw(req);
      const body = JSON.parse(raw.toString());
      const sorted = JSON.stringify(sortKeys(body));
      const sig = crypto.createHmac("sha512", CFG.nowIpnSecret).update(sorted).digest("hex");
      const got = String(req.headers["x-nowpayments-sig"] || "");
      if (!CFG.nowIpnSecret || got.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(got))) return json(res, 401, { error: "bad signature" });
      if (["finished", "confirmed"].includes(body.payment_status) && body.order_id) {
        const order = await orderByToken(body.order_id);
        if (order) await markPaid(order);
      }
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: "not found" });
  } catch (e) {
    log("api:", e.message);
    return json(res, 400, { error: e.message });
  }
});

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") return Object.keys(v).sort().reduce((o, k) => ((o[k] = sortKeys(v[k])), o), {});
  return v;
}

(async () => {
  const me = await tg("getMe");
  BOT_USERNAME = BOT_USERNAME || me.username;
  log(`Бот @${BOT_USERNAME} запущен, оплата: ${CFG.provider}`);
  await tg("setMyCommands", { commands: [{ command: "start", description: "Купить рекламу сервера" }, { command: "cancel", description: "Отменить заполнение" }, { command: "id", description: "Мой Telegram ID" }] }).catch(() => {});
  await applySlotPrices();
  server.listen(CFG.port, "127.0.0.1", () => log(`API: 127.0.0.1:${CFG.port}`));
  poll();
})().catch((e) => { console.error(e); process.exit(1); });
