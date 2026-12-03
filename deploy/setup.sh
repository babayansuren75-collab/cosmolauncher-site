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

install -m 644 "$DIR/deploy/cosmoskins.service" /etc/systemd/system/cosmoskins.service
install -m 644 "$DIR/deploy/Caddyfile" /etc/caddy/Caddyfile
install -m 644 "$DIR/deploy/cosmolauncher.cron" /etc/cron.d/cosmolauncher
systemctl daemon-reload
systemctl enable cosmoskins caddy
systemctl restart cosmoskins
systemctl reload caddy 2>/dev/null || systemctl restart caddy
echo "CosmoLauncher: готово"
