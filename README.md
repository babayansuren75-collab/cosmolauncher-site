# CosmoLauncher — сайт, скин-сервер и бот рекламы

- `site/` — сайт cosmolauncher.com (главная, /ads, /privacy, /terms, /changelog)
- `download/` — установщик лаунчера для Windows частями; сервер собирает его в `site/download/CosmoLauncher-Setup.exe`
- `skin-server/` — CosmoSkins: скины для игры по нику (authlib-injector), skins.cosmolauncher.com
- `ads-bot/` — CosmoAds: Telegram-бот и API рекламы (ключи — только на сервере в /etc/cosmolauncher/ads.env)
- `deploy/` — настройка сервера (Caddy + systemd). Сервер сам подтягивает изменения из этого репозитория раз в 5 минут.
