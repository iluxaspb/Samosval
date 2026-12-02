# Плавающая иконка чата со счётчиком — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** круглая перемещаемая иконка чата поверх всех экранов тестовой версии с числом непрочитанных сообщений.

**Architecture:** отдельный модуль `features/chat-bubble.js` рисует кнопку, перетаскивает её (Pointer Events) и хранит позицию в `localStorage`; сетевой опрос непрочитанного живёт в `chat.js` и отдаётся наружу как `wtChat.unread()`; `chat.js` также шлёт событие `wt-chat-unread`, чтобы цифра менялась сразу после отправки и прочтения.

**Tech Stack:** ванильный JS (IIFE без импортов, как остальные модули), CSS-переменные темы, `node --test` для модульных тестов, Playwright для браузерной проверки.

**Spec:** `docs/superpowers/specs/2026-12-02-chat-bubble-design.md`

## Global Constraints

- Только тестовая линия (`working-test`); рабочая версия и её API не меняются.
- Сервер не меняется: новых маршрутов и миграций нет, образ API пересобирать не нужно.
- Стили — только переменные темы (`--bg/--card/--text/--muted/--border/--primary/--danger`), читаемо в тёмной и светлой теме.
- Слои: контент → иконка `z-index:10070` → окна подтверждения `10080/10090`. Иконка обязана быть **ниже** окон подтверждения.
- Размер иконки 48 px, зона перетаскивания ограничена: 4 px от краёв, сверху — не выше низа шапки, снизу — не ниже верха нижнего меню.
- Порог нажатия: сдвиг меньше 6 px — это клик, а не перетаскивание.
- Цифра: 1…99, дальше `99+`; при нуле цифры нет.
- Версия тестового канала после задачи: **1.17.30**.

## Review Focus

- Иконка после поворота телефона или изменения размера окна остаётся в видимой зоне (иначе её не достать).
- Иконка не перекрывает кнопки окна подтверждения критического действия.
- Счётчик не врёт: не показывает цифру при нуле и не залипает на старом числе после прочтения.
- Перетаскивание не открывает чат, а короткое нажатие открывает.
- Иконка исчезает на вкладке чата, на экране входа и у человека без права `tab_chat`.

---

### Task 1: модуль иконки и его тест

**Files:**
- Create: `working-test/source/features/chat-bubble.js`
- Test: `working-test/source/features/chat-bubble.test.mjs`

**Interfaces:**
- Consumes: глобальные `document`, `window`, `localStorage`; `window.wtChat.unread(): Promise<number>` (появится в Task 2); `window.hasTabAccess('chat')`, `window.switchTab(name, button)`.
- Produces: `window.wtChatBubble = { mount(), hide(), show(), position(), setUnread(count) }` и `window.wtChatBubble.place(x, y)`.

- [ ] **Step 1: написать падающий тест**

Файл `chat-bubble.test.mjs`, по образцу `chat-push-subscription.test.mjs`: поддельный DOM (`document.getElementById`, `createElement`, `body.appendChild`), поддельный `localStorage` (Map), модуль грузится через `new Function(readFileSync(...))()`. Проверки:

```js
test('позиция сохраняется и восстанавливается после перезапуска', ...)   // place(120,300) → localStorage wt_chat_bubble_v1 = {"x":120,"y":300} → новый load() даёт position() {x:120,y:300}
test('иконка не уходит за экран', ...)                                  // place(-50, 5000) при 393×852 и меню 56 → x>=4, y<=796-48
test('сдвиг меньше 6 px — это нажатие, а не перетаскивание', ...)       // pointerdown(100,100) → pointerup(103,102) → switchTab вызван с 'chat'
test('перетаскивание не открывает чат', ...)                            // pointerdown(100,100) → move(200,300) → up(200,300) → switchTab НЕ вызван, позиция изменилась
test('цифра 99+ и отсутствие цифры при нуле', ...)                      // setUnread(150) → текст '99+'; setUnread(0) → счётчик скрыт
test('на вкладке чата иконка скрыта', ...)                              // switchTab('chat') → hidden=true; switchTab('line') → hidden=false
test('опрос спрашивает wtChat.unread раз в 20 секунд', ...)             // поддельные setInterval/clearInterval: интервал 20000, при visible и hasTabAccess
```

- [ ] **Step 2: прогнать тест и убедиться, что он падает**

Run: `/home/iluxa/.local/node22/bin/node --test working-test/source/features/chat-bubble.test.mjs`
Expected: FAIL — `wtChatBubble is not defined`.

- [ ] **Step 3: написать модуль `features/chat-bubble.js`**

IIFE `(function (root) { 'use strict'; ... })(typeof window !== 'undefined' ? window : globalThis)`. Внутри:

- `const STORE = 'wt_chat_bubble_v1'; const SIZE = 48; const EDGE = 4; const MENU = 56; const POLL_MS = 20000;`
- `readPosition()` / `writePosition(x, y)` — `localStorage.getItem/setItem`, битый JSON игнорируется.
- `clamp(x, y)` — ограничение в видимую зону: `x` в `[EDGE, innerWidth - SIZE - EDGE]`, `y` в `[headerBottom + EDGE, innerHeight - MENU - SIZE - EDGE]`; высота шапки берётся из `#mainHeader` (если её нет — 0).
- `mount()` — создаёт `<button id="chatBubble" type="button">` с `<span class="chat-bubble-icon">💬</span>` и `<span id="chatBubbleCount" class="chat-bubble-count" hidden>`, вставляет в `document.body`, навешивает обработчики.
- Перетаскивание: `pointerdown` → `setPointerCapture`, запоминает старт; `pointermove` → сдвиг больше 6 px включает режим перетаскивания и двигает кнопку через `style.transform = translate(x,y)`; `pointerup` → если не перетаскивали, вызывает `switchTab('chat', document.getElementById('nav-chat'))`, иначе пишет позицию.
- `visible()` — человек вошёл (окно `authOverlay` скрыто или его нет), `hasTabAccess('chat')` истинно, вкладка `#tab-chat` не активна, экраны `pendingScreen`/`disabledScreen` не показаны.
- `paint()` — прячет/показывает кнопку и ставит `aria-label` («Чат» / «Чат, N новых сообщений»).
- `setUnread(count)` — число, `99+` при >99, `hidden` при 0.
- `startPolling()` / `stopPolling()` — `setInterval(tick, POLL_MS)`, `tick()` вызывает `root.wtChat.unread()` и `setUnread`, ошибки молча игнорируются; при `document.visibilityState === 'hidden'` не спрашивает.
- Обёртка `switchTab` с флагом `__chatBubbleHooked` — после каждого переключения `paint()` и старт/стоп опроса.
- `resize` и `orientationchange` — пересчёт `clamp` от текущей позиции.
- Экспорт `root.wtChatBubble = { mount, show, hide, position, place, setUnread }`.

- [ ] **Step 4: прогнать тест**

Run: `/home/iluxa/.local/node22/bin/node --test working-test/source/features/chat-bubble.test.mjs`
Expected: PASS, 7 из 7.

- [ ] **Step 5: коммит**

```bash
git add working-test/source/features/chat-bubble.js working-test/source/features/chat-bubble.test.mjs
git commit -m "feat(чат): плавающая иконка чата с перетаскиванием и счётчиком"
```

---

### Task 2: сеть для счётчика и подключение модуля к сборке

**Files:**
- Modify: `working-test/source/features/chat.js` (экспорт `unread`, событие `wt-chat-unread`)
- Modify: `working-test/source/shell.html` (маркер модуля)
- Modify: `working-test/source/styles/chat.css` (стили иконки)
- Modify: `working-test/modules.json` (модуль `chat-bubble`)
- Modify: `tools/verify-working-test.py` (`WT_ONLY_MODULES`)

**Interfaces:**
- Consumes: `api('GET', '/api/v1/chat?limit=1')` внутри `chat.js` (уже есть), `hasAccess()`.
- Produces: `window.wtChat.unread(): Promise<number>`; событие `document` `wt-chat-unread` с `detail: {unread}`.

- [ ] **Step 1: тест на `unread` и событие**

Дописать в `chat-bubble.test.mjs` два случая:
- `wtChat.unread()` возвращает число из ответа `{unread: 3}` (стенд подменяет `fetch` и `nasApiBase`);
- после `setUnread` модуль иконки показывает цифру и прячет её при 0.

Run: `node --test working-test/source/features/chat-bubble.test.mjs` → FAIL (нет `unread`).

- [ ] **Step 2: реализовать в `chat.js`**

```js
async function unreadNow() {
  if (!hasAccess()) return 0;
  const data = await api('GET', '/api/v1/chat?limit=1');
  const count = Number(data && data.unread);
  return isFinite(count) && count > 0 ? Math.floor(count) : 0;
}
```

и в `setUnread(count)` — после отрисовки точки на кнопке меню:

```js
try { document.dispatchEvent(new CustomEvent('wt-chat-unread', { detail: { unread: Number(count) || 0 } })); } catch (error) {}
```

В экспорт `root.wtChat` добавить `unread: unreadNow`.

- [ ] **Step 3: подключить модуль к сборке**

- `working-test/modules.json`: после модуля `chat-push` добавить
  `{"name": "chat-bubble", "kind": "script", "attributes": " id=\"test-chat-bubble\"", "sources": ["features/chat-bubble.js"]}`.
- `working-test/source/shell.html`: после `<!-- TEST-MODULE:chat-push -->` добавить `<!-- TEST-MODULE:chat-bubble -->`.
- `tools/verify-working-test.py`: в `WT_ONLY_MODULES` добавить `'chat-bubble'` рядом с `'chat-style', 'chat', 'chat-push'`.

- [ ] **Step 4: стили иконки в `chat.css`**

Блок в конце файла: `#chatBubble` — `position: fixed; left: 0; top: 0; width: 48px; height: 48px; border-radius: 50%; background: var(--primary); color: #fff; box-shadow: 0 4px 14px rgba(0,0,0,.35); z-index: 10070; touch-action: none; user-select: none; display: none;` (показ через `display:flex` из JS), `#chatBubble.is-visible { display: flex; }`; `.chat-bubble-count` — красный кружок `var(--danger)` в правом верхнем углу, `min-width: 20px; height: 20px; font-size: 11px; font-weight: 700`.

- [ ] **Step 5: прогнать тесты и коммит**

Run: `node --test working-test/source/features/*.test.mjs`
Expected: PASS, все (было 84, станет 93).

```bash
git add working-test/source/features/chat.js working-test/source/features/chat-bubble.test.mjs \
  working-test/source/shell.html working-test/source/styles/chat.css working-test/modules.json \
  tools/verify-working-test.py
git commit -m "feat(чат): иконка получает счётчик из chat.js и попадает в сборку"
```

---

### Task 3: браузерная проверка иконки

**Files:**
- Modify: `tests/chat/chat-browser.py`

**Interfaces:**
- Consumes: собранный клиент (`Site.prepare`), настоящий API стенда, `login()`, `send_text()`.
- Produces: проверки 9–12 в существующем прогоне; `PASS chat-browser`.

- [ ] **Step 1: добавить сценарий**

После проверки 7 (обрыв связи), до финального отчёта:

```python
# 9. Плавающая иконка чата: видна на «Линии», тащится, позиция запоминается.
# 10. Нажатие открывает чат; на вкладке чата иконка скрыта.
# 11. Новое сообщение от наблюдателя растит цифру на иконке без открытия чата.
# 12. Окно подтверждения перекрывает иконку (z-index).
```

Конкретно: `admin_page.click('#nav-line')`, дождаться `#chatBubble` видимой; `bounding_box()` до и после `mouse.move/down/move/up` — позиция изменилась и сохранилась после `reload()`; клик по иконке → `#tab-chat.active` и иконка скрыта; вернуться на «Линию», отправить сообщение наблюдателем (`viewer_page`) → дождаться цифры `1` на `#chatBubbleCount` (опрос 20 с — ждать до 30 с); открыть окно подтверждения (`pretty-confirm` через `window.pcmConfirm` или существующий помощник теста) и сравнить `z-index`/перекрытие.

- [ ] **Step 2: прогнать браузерную проверку**

Run: `python3 tests/chat/chat-browser.py --api http://127.0.0.1:18095 --admin-email … --viewer-email …`
Expected: `PASS chat-browser` со строками OK 9–12 и `pageerror` = 0.

- [ ] **Step 3: коммит**

```bash
git add tests/chat/chat-browser.py
git commit -m "test(чат): браузерная проверка плавающей иконки и счётчика"
```

---

### Task 4: выпуск 1.17.30

**Files:**
- Modify: `working-test/source/shell.html` (версия ×3)
- Modify: `working-test/source/features/working-test-release.js`
- Modify: `working-test/source/features/release-history.js` (первая запись)
- Modify: `tools/verify-working-test.py` (`REQUIRED_VERSION`)
- Modify: `docs/project-context.md`, `docs/opyt-oshibok.md`

- [ ] **Step 1: поднять версию и записать историю**

`1.17.29` → `1.17.30` в трёх местах `shell.html`, в `working-test-release.js`, в `REQUIRED_VERSION`; в `release-history.js` первой записью:

```js
{version:'1.17.30',date:'2026-12-02',title:'Чат: плавающая иконка со счётчиком',items:[
  'Иконка чата теперь плавает над всеми экранами: её можно перетащить пальцем в удобное место, и она останется там, где вы её отпустили.',
  'На иконке видно, сколько новых сообщений: цифра обновляется сама, даже когда чат закрыт.',
  'На самой вкладке чата иконка прячется, чтобы не мешать ленте. Поверх окон подтверждения она не выходит.',
]},
```

- [ ] **Step 2: полный прогон проверок**

```bash
/home/iluxa/.local/node22/bin/node --test working-test/source/core/*.test.mjs
/home/iluxa/.local/node22/bin/node --test working-test/source/features/*.test.mjs
PATH=/home/iluxa/.local/node22/bin:$PATH python3 tools/build-working-test.py
SAMOSVAL_NODE_BIN=/home/iluxa/.local/node22/bin/node PATH=/home/iluxa/.local/node22/bin:$PATH python3 tools/verify-working-test.py
```

Expected: core 851/851, features все зелёные, сборка печатает новый build id, verify — `ИТОГ: УСПЕШНО`.

- [ ] **Step 3: публикация в тестовый канал**

Перенести в `/tmp/opencode/publish-wt`: `index.html` = `index-working-test.html`, `sw-working-test.js`, `version.json`, `manifest-working-test.webmanifest`, `working-test/build/<bid>/**`, `working-test/build-manifest.json`, маркер `.complete-<bid>`; сверить SHA-256 всех ассетов, закоммитить, запушить, дождаться live `version.json` = 1.17.30 и `sw-working-test.js` с новым build id.

- [ ] **Step 4: живая проверка**

Открыть `https://iluxaspb.github.io/samosval-working-test/index-working-test.html` в Chromium 393×852 с настоящей сессией: иконка видна, тащится, цифра приходит, `pageerror` = 0. Снять скриншот для владельца.

- [ ] **Step 5: коммит и пуш**

```bash
git add -A && git commit -m "release(тест): 1.17.30 — плавающая иконка чата со счётчиком"
git push origin HEAD:release/working-test
```
