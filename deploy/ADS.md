# Реклама серверов: запуск бота CosmoAds

База (таблицы ad_slots, ad_orders, server_submissions, ad_placements, функция сдвига ad_publish) уже создана в Supabase (`deploy/ads.sql`).

## 1. Ключи (один раз, на сервере)
Hetzner → сервер cosmolauncher-web → Console (или `ssh root@5.222.76.119`):

```
nano /etc/cosmolauncher/ads.env
```

Заполни:
- `BOT_TOKEN` — токен бота от @BotFather. Тот, что был в чате, лучше перевыпустить: @BotFather → /mybots → бот → API Token → Revoke.
- `ADMIN_TELEGRAM_ID` — твой числовой ID (напиши боту `/id`, когда он запустится, или узнай у @userinfobot).
- `SUPABASE_SERVICE_ROLE_KEY` — Supabase → Project Settings → API Keys → secret / service_role.
- `CRYPTOBOT_TOKEN` — @CryptoBot → Crypto Pay → Create App → API Token. В том же приложении: Webhooks → включить → URL `https://cosmolauncher.com/api/pay/cryptobot`.
- `SLOT_PRICES` — цены в рублях (по умолчанию топ: 1-е место 20 000 ₽, каждое следующее на 12% дешевле, перебить +2 000 ₽; баннер: 30 000 ₽).

Сохрани (Ctrl+O, Enter, Ctrl+X) и запусти:

```
systemctl enable --now cosmoads && systemctl restart cosmoads
journalctl -u cosmoads -n 20
```

Должно быть «Бот @… запущен». Проверка: https://cosmolauncher.com/api/health

## 2. Как это работает
- **Сайт /ads** — места, кто их занимает, цена. Вход через CosmoID.
- **Крипта:** сайт создаёт заказ → счёт CryptoBot → вебхук отмечает оплату → кнопка «Перейти в бота» (`?start=order_<токен>`).
- **Карта:** кнопка ведёт в бота (`?start=card_<слот>_<место>`), клиент пишет название и IP, тебе приходит заявка с суммой и кнопками «Оплата получена» / «Отменить».
- **Бот:** анкета (название, IP, версия, описание, баннер, вход, режимы) → тебе приходит карточка с ✅ / ❌.
  ✅ — сервер встаёт на своё место, все ниже сдвигаются (King of the Hill), клиенту приходит уведомление.
  ❌ — бот спросит причину и отправит её клиенту с кнопкой «Исправить».
- **Лаунчер** берёт купленные места из представлений `public_servers` / `public_banners` при каждом запуске.
