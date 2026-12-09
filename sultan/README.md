# Sultan Cafe — склад

Приложение для склада семейного кафе: товары, пересчёт (инвентаризация), история.
Основа для будущей системы кафе (цены, закупки, продажи, меню).

- `public/` — само приложение (PWA, на русском): `index.html`, `sw.js`, манифест, иконки.
- Данные — в Supabase, проект `SULTAN CAFE`. Доступ только через функции с PIN (таблицы закрыты RLS).

## Развёртывание (Cloudflare, один раз)

1. Cloudflare → Workers & Pages → Create → Import a repository → `Nepo`.
2. Project name: `sultancafe`. Advanced settings → Root directory (Path): `sultan`.
3. Build command — пусто. Deploy command — `npx wrangler deploy` (по умолчанию).
4. Deploy. Адрес: `https://sultancafe.nurbow220303.workers.dev`.

Дальше каждый push в `main` с изменениями в `sultan/` обновляет приложение сам.

## Телефон

Открыть адрес в Safari → «Поделиться» → «На экран „Домой“». При первом входе придумать PIN.
