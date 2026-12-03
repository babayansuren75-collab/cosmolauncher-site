#!/bin/bash
# Установка и обновление сервера CosmoLauncher (Ubuntu). Запускать от root.
set -euo pipefail
REPO=https://github.com/babayansuren75-collab/cosmolauncher-site.git
DIR=/opt/cosmolauncher

export DEBIAN_FRONTEND=noninteractive
command -v caddy >/dev/null && command -v node >/dev/null && command -v git >/dev/null || {
  apt-get update
  apt-get install -y caddy nodejs git
}

if [ -d "$DIR/.git" ]; then
  git -C "$DIR" fetch --depth 1 origin main
  git -C "$DIR" reset --hard origin/main
else
  git clone --depth 1 "$REPO" "$DIR"
fi

# Установщик лаунчера хранится в репозитории частями (лимит загрузки) — собираем в один файл
if ls "$DIR"/download/CosmoLauncher-Setup.exe.part* >/dev/null 2>&1; then
  mkdir -p "$DIR/site/download"
  cat "$DIR"/download/CosmoLauncher-Setup.exe.part* > "$DIR/site/download/CosmoLauncher-Setup.exe.tmp"
  mv "$DIR/site/download/CosmoLauncher-Setup.exe.tmp" "$DIR/site/download/CosmoLauncher-Setup.exe"
fi

install -m 644 "$DIR/deploy/cosmoskins.service" /etc/systemd/system/cosmoskins.service
install -m 644 "$DIR/deploy/Caddyfile" /etc/caddy/Caddyfile
install -m 644 "$DIR/deploy/cosmolauncher.cron" /etc/cron.d/cosmolauncher
install -m 644 "$DIR/deploy/cosmoads.service" /etc/systemd/system/cosmoads.service
mkdir -p /etc/cosmolauncher
systemctl daemon-reload
systemctl enable cosmoskins caddy
systemctl restart cosmoskins
# Бот рекламы запускается, только когда заполнен /etc/cosmolauncher/ads.env (ключи не хранятся в репозитории)
if [ -s /etc/cosmolauncher/ads.env ] && grep -q '^BOT_TOKEN=.\+' /etc/cosmolauncher/ads.env; then
  chmod 600 /etc/cosmolauncher/ads.env; chown root:root /etc/cosmolauncher/ads.env
  systemctl enable cosmoads
  systemctl restart cosmoads
else
  [ -f /etc/cosmolauncher/ads.env ] || install -m 600 "$DIR/ads-bot/env.example" /etc/cosmolauncher/ads.env
  echo "CosmoAds: заполни /etc/cosmolauncher/ads.env и запусти: systemctl restart cosmoads"
fi
systemctl reload caddy 2>/dev/null || systemctl restart caddy
echo "CosmoLauncher: готово"
