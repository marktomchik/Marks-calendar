# Mark Calendar

A fast Google Calendar view for Obsidian — much lighter than general-purpose calendar plugins (~490 KB).

> 🇺🇦 **Коротко українською:** швидкий календар Google для Obsidian. Двостороння синхронізація з Google Calendar, кольори подій як у Google, гортання днів свайпом, нотатки до подій без дублікатів, масштаб годин через Ctrl/Shift + прокрутку, нагадування та погода в стилі iPhone. Інтерфейс плагіна — українською.

## Features
- **Google Calendar, two-way sync** — view, create, edit, drag & resize, delete. Several calendars, each with its own colour. Deleting a repeating event asks, like Google, whether to delete this event, this and following, or all of them.
- **Views** — month, week, 3 days, day, list. 24-hour time.
- **Time zoom** — stretch or squeeze the hours in week / 3-day / day views with **Ctrl/Cmd + scroll**, **Shift + scroll** or a trackpad pinch; the time under the cursor stays in place. Remembered separately for desktop and phone; also available as commands (zoom in / out / reset).
- **Linked notes** — one note per event in a chosen folder, created from a template. Never creates duplicates, even right after startup or a sync. Ctrl/Cmd+click an event to open its note.
- **Daily note** opens when you click a date.
- **Reminders** — in-app pop-up plus a system notification. The event's own Google reminders take priority.
- **iPhone-style weather** — current conditions, a 10-day forecast and an hourly temperature graph you can scrub with a finger or mouse ("feels like", rain, wind, humidity, UV). Weather icons in day headers. Data from [Open-Meteo](https://open-meteo.com), no API key needed.
- **Swipe between days** — swipe left / right on a phone (or scroll horizontally on a trackpad) to move through the calendar. In the 3-day and day views the columns follow your finger and snap to whole days, the hour axis stays in place; week, month and list move by a page.
- **Categories and colours from Google** — events show the same category (Google Calendar "event labels") and colour as in Google, including custom ones. Pick a category when creating or editing an event and it is saved to Google. Calendars without categories keep Google's 11 event colours. Calendar colours follow Google too, unless you set your own.
- **Time statistics** — a separate tab shows how many hours went to each category per day, week, month, year or any period, with a chart, a comparison with the previous period and the events inside each category.
- **Fast loading** — events are cached per month, neighbouring months are prefetched, edits appear instantly, and the last known events and weather show right away after a restart (even offline), then refresh in the background.
- **Mobile layout** — 3-day view and compact controls; swiping on the calendar or the weather panel no longer opens Obsidian's side menus.
- **Phone gestures** — tap an event to edit it; press and hold to drag it to another time or day. The colour picker folds into one small chip that opens a compact grid.

The interface language is Ukrainian.

## Installation
### Manual
1. Download `main.js`, `manifest.json` and `styles.css` from the [latest release](../../releases/latest).
2. Put them into `<your vault>/.obsidian/plugins/mark-calendar/`.
3. Reload Obsidian and enable **Mark Calendar** in *Settings → Community plugins*.

### BRAT
Add this repository in the [BRAT](https://github.com/TfTHacker/obsidian42-brat) plugin.

## Connecting Google
The plugin talks to Google directly with your own OAuth client — no third-party server. Credentials and tokens are stored only in your vault's plugin `data.json`.

### 🇺🇦 Як підключити Google Calendar (покроково)

**А. Google Cloud Console** (один раз, зручніше на комп'ютері, але можна й з телефону в браузері)
1. Відкрийте [console.cloud.google.com](https://console.cloud.google.com/) → вгорі **Select a project → New project** → назва будь-яка (напр. `Mark Calendar`) → **Create**.
2. **APIs & Services → Library** → знайдіть **Google Calendar API** → **Enable**.
3. **Google Auth Platform** (раніше *OAuth consent screen*) → **Get started**: назва застосунку, ваша пошта → тип **External** → **Create**.
4. **Audience → Test users → Add users** → додайте **ту саму пошту, з якої будете входити**.
   - Порада: тут же можна натиснути **Publish app** («In production»). Тоді вхід не злітатиме кожні 7 днів (у режимі *Testing* Google видає токен лише на 7 днів). Попередження «Google не перевірив застосунок» залишиться — це нормально для особистого використання.
5. **Clients → Create client** → тип **Desktop app** (⚠️ не *Web application*, інакше буде `redirect_uri_mismatch`) → **Create**.
6. Скопіюйте **Client ID** (закінчується на `.apps.googleusercontent.com`) і **Client Secret**.

**Б. Obsidian на комп'ютері**
1. Налаштування → **Mark Calendar** → вставте Client ID і Client Secret.
2. **Підключити** → у браузері виберіть акаунт → дозвольте доступ → вкладка напише «✅ Календар підключено».

**В. Інший пристрій — посилання або QR з паролем (найпростіше)**

Працює в обидва боки: з комп'ютера на телефон і з телефону на комп'ютер.
1. На пристрої, де календар уже підключений: Налаштування → **Mark Calendar** → **QR для телефону** (на комп'ютері) або **Передати на комп'ютер** (на телефоні).
2. Придумайте **пароль**, повторіть його → **Створити QR і посилання**.
3. На новому пристрої — будь-який спосіб:
   - **Сканувати QR** (на телефоні) — сфотографуйте код з екрана;
   - **Вставити посилання** — надішліть посилання собі (Telegram «Збережене», нотатки, пошта) і вставте його;
   - або просто натисніть на посилання `obsidian://mark-calendar?locked=…` — відкриється Obsidian.
4. Введіть той самий пароль → **Підключити**. Client ID, Secret і вхід перенесуться автоматично.
   - 🔒 Посилання зашифроване паролем (PBKDF2 + AES-256-GCM, як у Drive Vault Sync). Без пароля його не відкрити.
   - Пароль можна вимкнути перемикачем «Захистити паролем», але тоді QR і посилання дають доступ до календаря будь-кому, хто їх побачить.

**Ґ. Obsidian на телефоні — без комп'ютера**
1. Налаштування → **Mark Calendar** → вставте Client ID і Client Secret (без пробілів).
2. **Підключити** → **1. Увійти в Google** → відкриється браузер.
3. Виберіть акаунт. Якщо з'явиться «Google не перевірив цей застосунок» → **Додатково** → **Перейти до … (небезпечно)**. Поставте всі галочки доступу → **Продовжити**.
4. Браузер покаже помилку **«Сайт недоступний» / «127.0.0.1 refused to connect»** — так і має бути.
5. Торкніться рядка адреси й скопіюйте **всю** адресу (вона починається з `http://127.0.0.1:53682/?state=…&code=…`).
6. Поверніться в Obsidian → вставте адресу в поле (або кнопка **Вставити з буфера**) → **2. Готово**.

> Якщо налаштування Obsidian синхронізуються між пристроями (папка `.obsidian` разом із `plugins/mark-calendar/data.json`), достатньо підключитися на одному пристрої.

**Якщо не виходить**
| Повідомлення | Що робити |
|---|---|
| `access_denied` / «Доступ заблоковано» | Вашої пошти немає в **Test users** (крок А4) |
| `redirect_uri_mismatch` | Клієнт створено не як **Desktop app** — створіть новий (крок А5) |
| `invalid_client` | Помилка в Client ID / Secret — скопіюйте ще раз, без пробілів |
| `invalid_grant` | Код уже використано або застарів — пройдіть вхід ще раз і вставте нову адресу |
| «Сесія Google закінчилась» через тиждень | Застосунок у режимі *Testing* — натисніть **Publish app** (крок А4) і підключіться знову |
| «Щоб показати категорії… потрібен ще один дозвіл» | Вхід зроблено у версії до 1.5.0 — натисніть **Підключити знову** і поставте всі галочки |
| Google API 403 | Не увімкнено **Google Calendar API** (крок А2) |

### English (short)
1. In Google Cloud Console enable **Google Calendar API**, configure the consent screen (External), add your account to *Test users* (or publish the app to avoid 7-day token expiry).
2. Create an OAuth client of type **Desktop app**.
3. Paste Client ID and Secret into the plugin settings and click **Connect**.
   - Desktop: sign-in uses a local `127.0.0.1` redirect.
   - Phone: easiest — on a signed-in desktop click **QR для телефону**, then on the phone **Сканувати QR з комп'ютера**. Or: the browser ends on a "can't connect to 127.0.0.1" page — copy that page's full address and paste it back into the plugin.
   - Desktop from a signed-in phone: on the phone tap **Передати на комп'ютер** → copy the link, then open it on the desktop (or paste it into **Вхід з телефону**).

## Building
```bash
npm install
npm run build        # type-check + main.js
npm run dev          # watch mode
VAULT_PLUGIN_DIR="/path/to/vault/.obsidian/plugins/mark-calendar" npm run install-vault
```

## Credits
Calendar grid by [FullCalendar](https://fullcalendar.io) (MIT, © Adam Shaw). Weather data by [Open-Meteo](https://open-meteo.com) (CC BY 4.0).

## License
[MIT](LICENSE) © 2026 Mark Lysak
