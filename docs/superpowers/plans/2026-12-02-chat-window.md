# Чат как окно из плавающей иконки — план

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task-by-task.
> Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Чат перестаёт быть вкладкой: он открывается модальным окном из плавающей
иконки, сворачивается обратно в неё и возвращает тот экран, с которого открыли; кнопки
«Чат» в нижнем меню больше нет.

**Architecture:** Разметка чата (`#tab-chat`) не переписывается — её переносят в оболочку
окна (затемнение + панель), которую создаёт новый модуль `features/chat-window.js`.
`chat.js` перехватывает `switchTab('chat')` и вместо смены вкладки открывает окно, поэтому
push-уведомление и старые вызовы работают без переделки. Анимация «из иконки» — масштаб
панели с `transform-origin` в центре иконки (`wtChatBubble.position()`).

**Tech Stack:** чистый JS в браузере (IIFE-модули, без сборщика), CSS с переменными темы,
`node --test` на поддельном DOM, Playwright для браузерной проверки.

**Spec:** `docs/superpowers/specs/2026-12-02-chat-window-design.md`

## Global Constraints

- Работаем только в ветке `release/working-test` тестовой линии; рабочую версию
  (production) не трогаем.
- Версия выпуска — **1.17.31**, меняется в пяти местах: `working-test/source/shell.html`
  (meta `working-test-version` + два видимых номера), `features/working-test-release.js`,
  первая запись `features/release-history.js`, `REQUIRED_VERSION` в
  `tools/verify-working-test.py`.
- Слои интерфейса: меню `10060`, окно чата `10070` (как иконка), окна подтверждения
  `10080`/`10090` — подтверждение всегда выше.
- Только переменные темы (`--bg/--card/--text/--muted/--border/--primary`), без жёстких
  цветов: интерфейс обязан читаться в тёмной и светлой теме.
- Node — только `/home/iluxa/.local/node22/bin/node` (системный 18 падает на `crypto`).
- В `/tmp/opencode/wt-chat-rel/server` перед `tools/verify-working-test.py` удалять
  симлинк `node_modules` (он в `.gitignore`).
- Комментарии в коде и тексты для владельца — по-русски, простыми словами.
- `prefers-reduced-motion: reduce` — без анимации, окно просто появляется.

## Review Focus

- **Клавиатура телефона.** При открытой клавиатуре окно не должно уезжать под неё и
  обрезать поле ввода: панель прижата к низу, поле ввода — последний элемент колонки.
- **Полоса открытых смен** (`body.shift-strip-open`, `--shift-strip-h`) раньше поднимала
  вкладку чата; окно её перекрывает — убедиться, что поле ввода не оказалось под полосой
  и что полоса не «просвечивает» сквозь окно.
- **Повторное открытие и быстрые нажатия.** Двойное нажатие на иконку, нажатие во время
  анимации, открытие по push при уже открытом окне — без дублей узлов и без застрявшего
  затемнения.
- **Возврат на прежний экран.** Открыли с «Архива» — после «Свернуть» активна «Архив»,
  а не «Линия»; при открытии с Табеля (`#tabel-v2`) табель не закрывается.
- **Иконка после закрытия.** Возвращается на своё место, с прежним числом непрочитанных,
  не остаётся скрытой и не показывает цифру при нуле.

---

### Task 1: Модуль окна `features/chat-window.js` + тест

**Files:**
- Create: `working-test/source/features/chat-window.js`
- Test: `working-test/source/features/chat-window.test.mjs`
- Modify: `working-test/source/styles/chat.css` (стили окна — в Task 3)

**Interfaces:**
- Produces: `window.wtChatWindow = { open(): boolean, close(): void, isOpen(): boolean }`;
  событие `wt-chat-window` на `document` с `detail: { open: boolean }` при каждом
  фактическом изменении состояния.
- Consumes: `window.wtChatBubble.position() -> { x, y }` (если модуля иконки нет — окно
  открывается без привязки к точке, `transform-origin` по умолчанию 50% 100%).
- Внутри окна: `#tab-chat` (переносится в панель), кнопка `#chatCollapse`, затемнение
  `#chatWindowBackdrop`, панель `#chatWindow`.

- [ ] **Step 1: Написать падающий тест**

`working-test/source/features/chat-window.test.mjs` — стенд с поддельным `document`
(как в `chat-bubble.test.mjs`: `createElement`, `getElementById`, `appendChild`,
`classList`, `addEventListener`, `dispatchEvent`, `getBoundingClientRect`). Проверки:

```js
test('открытие создаёт затемнение и панель, переносит вкладку чата и помечает её активной')
test('повторное открытие не создаёт второй панели и не теряет ленту')
test('закрытие прячет окно, снимает active с вкладки и шлёт wt-chat-window open:false')
test('нажатие на затемнение закрывает окно')
test('Esc закрывает окно, другая клавиша — нет')
test('кнопка #chatCollapse закрывает окно')
test('transform-origin считается от центра иконки')
test('без иконки окно открывается с origin 50% 100%')
test('нет #tab-chat — open() возвращает false и не падает')
test('prefers-reduced-motion: reduce — окно показывается без класса анимации')
test('в chat.css слой окна 10070 ниже окон подтверждения 10080 и 10090')
```

- [ ] **Step 2: Прогнать тест — должен упасть**

Run: `/home/iluxa/.local/node22/bin/node --test working-test/source/features/chat-window.test.mjs`
Expected: FAIL — `chat-window.js` ещё нет, `wtChatWindow` не определён.

- [ ] **Step 3: Написать модуль**

`working-test/source/features/chat-window.js`, IIFE `(function (root) { ... })(window)`:

- `ensure()` — при первом вызове создаёт `#chatWindowBackdrop` (`div`, класс
  `chat-window-backdrop`, `hidden`) и `#chatWindow` (`div`, класс `chat-window`,
  `role="dialog"`, `aria-modal="true"`, `aria-label="Чат"`, `tabindex="-1"`, `hidden`),
  добавляет оба в `document.body`, переносит в панель `#tab-chat`;
- `open()` — если окно уже открыто, вернуть `true`; если `#tab-chat` нет — `false`;
  выставить `--chat-window-top` = низ `#mainHeader` + 8 px; вычислить `transform-origin`
  из `wtChatBubble.position()` (центр иконки в координатах панели, после её показа);
  снять `hidden`, добавить `.active` на `#tab-chat`, класс `chat-window-open` на `body`;
  без `prefers-reduced-motion` добавить класс `chat-window-anim`; послать событие
  `wt-chat-window {open:true}`; вернуть `true`;
- `close()` — если не открыто, ничего; добавить `chat-window-out` (если анимация
  разрешена), через 220 мс (или сразу) снять `hidden`, снять `.active` с `#tab-chat`,
  снять `chat-window-open` с `body`, послать событие `{open:false}`;
- слушатели: `click` на затемнении, `click` на `#chatCollapse`, `keydown` Esc на
  `document` — только пока окно открыто;
- `isOpen()` — по флагу модуля.

- [ ] **Step 4: Прогнать тест — должен пройти**

Run: `/home/iluxa/.local/node22/bin/node --test working-test/source/features/chat-window.test.mjs`
Expected: PASS, 11/11.

- [ ] **Step 5: Коммит**

```bash
git add working-test/source/features/chat-window.js working-test/source/features/chat-window.test.mjs
git commit -m "feat(чат): окно чата — оболочка, анимация из иконки, закрытие"
```

---

### Task 2: `chat.js` открывает окно вместо вкладки

**Files:**
- Modify: `working-test/source/features/chat.js` (`open()` ~836, `hookSwitch()` ~860,
  `onServiceMessage()` ~940, `leave()`)
- Test: `working-test/source/features/chat-bubble.test.mjs` (правка одного утверждения)

**Interfaces:**
- Consumes: `wtChatWindow.open()/close()` и событие `wt-chat-window` из Task 1.
- Produces: `open()` сохраняет прежний смысл «показать чат», но показывает окно;
  `switchTab('chat', ...)` открывает окно и **не** гасит текущую вкладку.

- [ ] **Step 1: Написать падающую проверку**

В `chat-bubble.test.mjs` заменить утверждение «на вкладке чата иконки нет» на два:
иконка скрыта, когда `#tab-chat` имеет класс `active` (окно открыто), и снова видна
после снятия класса. Тест должен падать на текущем `chat.js`? — нет, он проверяет
иконку; падать он будет после правки `chat.js`, если `.active` перестанут ставить.
Поэтому проверку пишем как сторож контракта: `chat-window.js` обязан ставить `.active`.

Run: `/home/iluxa/.local/node22/bin/node --test working-test/source/features/chat-bubble.test.mjs`
Expected: PASS до правок (сторож фиксирует нынешнее поведение).

- [ ] **Step 2: Разделить показ окна и показ содержимого в `chat.js`**

- тело нынешнего `open()` (кроме проверки прав) вынести в `show()`;
- новый `open()`: проверить `hasAccess()` (иначе `setStatus('Нет доступа к чату', true)`
  и `stop()`); если есть `root.wtChatWindow` — `root.wtChatWindow.open()` и выход;
  иначе `show()` (прежнее поведение, если модуль окна не загрузился);
- `close()`: `root.wtChatWindow ? root.wtChatWindow.close() : leave()`;
- подписка на `wt-chat-window`: `detail.open` → `show()`, иначе `leave()`;
- в `show()` убрать прокрутку к `#nav-chat` (кнопки больше нет) и оставить
  `paintChrome/watchChrome/paintPermission/paintPush/start/refresh`.

- [ ] **Step 3: Перехват `switchTab`**

В `hookSwitch()` для `name === 'chat'` вызывать `open()` и **не** звать оригинальный
`switchTab` (иначе текущая вкладка погаснет и экран под окном пропадёт). Для остальных
имён — как сейчас.

- [ ] **Step 4: Прогнать тесты**

Run: `/home/iluxa/.local/node22/bin/node --test working-test/source/features/chat-bubble.test.mjs working-test/source/features/chat-window.test.mjs`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add working-test/source/features/chat.js working-test/source/features/chat-bubble.test.mjs
git commit -m "feat(чат): switchTab('chat') открывает окно, а не вкладку"
```

---

### Task 3: Разметка и стили — нет кнопки «Чат» в меню, есть «Свернуть»

**Files:**
- Modify: `working-test/source/shell.html:286-308` (шапка чата), `:617-630` (`#bottomNav`)
- Modify: `working-test/source/features/nav-sort.js:6` (`DEFAULT_ORDER`)
- Modify: `working-test/source/styles/chat.css:11-31` и конец файла

**Interfaces:**
- Produces: `#chatCollapse` внутри `.chat-head`; `#tab-chat` — обычная колонка внутри
  панели; `#nav-chat` отсутствует в DOM.

- [ ] **Step 1: Убрать кнопку «Чат» из меню**

Удалить строку `<button class="nav-btn" id="nav-chat" ...>` из `#bottomNav`. В
`nav-sort.js` убрать `'nav-chat'` из `DEFAULT_ORDER`. Ничего больше не трогать: сохранённый
порядок старых устройств сам отбрасывает несуществующую кнопку.

- [ ] **Step 2: Добавить кнопку «Свернуть» в шапку чата**

В `.chat-head` перед заголовком:

```html
<button class="chat-collapse" id="chatCollapse" type="button"
        title="Свернуть чат обратно" aria-label="Свернуть чат">⌄</button>
```

- [ ] **Step 3: Стили окна в конце `chat.css`**

- `#tab-chat.active`: убрать `position: fixed`, `left/right/bottom/top`; оставить
  `display:flex; flex-direction:column; flex:1 1 auto; min-height:0; overflow:hidden`;
- `.chat-window-backdrop` — `position: fixed; inset: 0; z-index: 10068;
  background: rgba(0,0,0,.45)`, плавное появление 0,22 с;
- `.chat-window` — `position: fixed; left:8px; right:8px; top: var(--chat-window-top, 8px);
  bottom: calc(8px + env(safe-area-inset-bottom, 0px)); z-index: 10070; display:flex;
  flex-direction:column; background: var(--card); color: var(--text);
  border: 1px solid var(--border); border-radius: 18px; overflow: hidden;
  box-shadow: 0 18px 50px rgba(0,0,0,.55);
  transform-origin: var(--chat-origin-x, 50%) var(--chat-origin-y, 100%)`;
- `.chat-window[hidden]`, `.chat-window-backdrop[hidden]` — `display: none`;
- `@keyframes chat-window-in` — `from { transform: scale(.18); opacity: 0 }` →
  `to { transform: scale(1); opacity: 1 }`, 260 мс `cubic-bezier(.22,1,.36,1)`;
  `@keyframes chat-window-out` — обратное, 220 мс `ease-in`;
- `.chat-collapse` — круглая 30×30, `border: 1px solid var(--border)`,
  `background: var(--bg)`, `color: var(--text)`, `font-size: 16px`, `line-height: 1`,
  `flex: 0 0 auto`, `cursor: pointer`;
- `body.chat-window-open { overflow: hidden; }`;
- `@media (prefers-reduced-motion: reduce) { .chat-window, .chat-window-backdrop {
  animation: none !important; } }`.

- [ ] **Step 4: Проверить синтаксис и вид руками**

Run: `/home/iluxa/.local/node22/bin/node --check working-test/source/features/nav-sort.js`
Expected: без вывода (успех).

- [ ] **Step 5: Коммит**

```bash
git add working-test/source/shell.html working-test/source/features/nav-sort.js working-test/source/styles/chat.css
git commit -m "feat(чат): чат — окно с кнопкой «Свернуть», кнопки «Чат» в меню нет"
```

---

### Task 4: Подключить модуль к сборке

**Files:**
- Modify: `working-test/modules.json` (после модуля `chat-bubble`)
- Modify: `working-test/source/shell.html` (`<!-- TEST-MODULE:chat-window -->`)
- Modify: `tools/verify-working-test.py` (`WT_ONLY_MODULES`, `ALLOWED_NEW_FILES`)

**Interfaces:**
- Produces: модуль `chat-window` в сборке сразу после `chat-bubble`; проверка канала
  знает про новые файлы.

- [ ] **Step 1: `modules.json`**

```json
{
  "name": "chat-window",
  "kind": "script",
  "attributes": " id=\"test-chat-window\"",
  "files": ["features/chat-window.js"]
}
```

- [ ] **Step 2: `shell.html`**

Строку `<!-- TEST-MODULE:chat-window -->` поставить сразу после
`<!-- TEST-MODULE:chat-bubble -->`.

- [ ] **Step 3: `verify-working-test.py`**

В `WT_ONLY_MODULES` добавить `'chat-window'`; в `ALLOWED_NEW_FILES` — 
`working-test/source/features/chat-window.js`, `working-test/source/features/chat-window.test.mjs`,
`docs/superpowers/specs/2026-12-02-chat-window-design.md`,
`docs/superpowers/plans/2026-12-02-chat-window.md`.

- [ ] **Step 4: Прогнать все модульные тесты**

Run: `/home/iluxa/.local/node22/bin/node --test working-test/source/features/*.test.mjs`
Expected: PASS, счёт не меньше 106 (было 95 + 11 новых).

- [ ] **Step 5: Коммит**

```bash
git add working-test/modules.json working-test/source/shell.html tools/verify-working-test.py
git commit -m "build(чат): модуль chat-window в тестовой сборке"
```

---

### Task 5: Браузерная проверка окна на собранном клиенте

**Files:**
- Modify: `tests/chat/chat-browser.py` (проверки 9–13)

**Interfaces:**
- Consumes: собранный клиент и QA-стенд (docker `samosval-chat-qa-pg`, база
  `samosval_test`, миграции через 50, QA-API на 18095).
- Produces: PASS с новыми проверками и `pageerror` = 0.

- [ ] **Step 1: Переписать проверки 9–13**

```python
#  9. в нижнем меню нет кнопки «Чат» (в DOM нет #nav-chat);
# 10. нажатие на плавающую иконку открывает окно #chatWindow: оно видно,
#     вкладка чата активна, стартовый масштаб меньше 1 (вылетело из иконки);
# 11. кнопка «Свернуть» закрывает окно и возвращает прежний экран: #tab-line
#     остаётся active, #tab-chat без active, иконка снова видна на своём месте;
# 12. затемнение и Esc тоже закрывают; открытие с «Сводки» возвращает «Сводку»;
# 13. окно подтверждения перекрывает окно чата; pageerror = 0.
```

- [ ] **Step 2: Поднять QA-стенд**

```bash
docker run -d --name samosval-chat-qa-pg -p 127.0.0.1:55432:5432 \
  -e POSTGRES_PASSWORD=<пароль> -e POSTGRES_USER=samosval_test_bootstrap_admin \
  -e POSTGRES_DB=postgres postgres:16-alpine
# миграции через 50, QA-учётки qa_admin/qa_viewer, QA-API на 18095
```

- [ ] **Step 3: Прогнать браузерную проверку**

Run: `CHAT_QA_ADMIN_EMAIL=... CHAT_QA_ADMIN_PASSWORD=... CHAT_QA_VIEWER_EMAIL=... CHAT_QA_VIEWER_PASSWORD=... python3 tests/chat/chat-browser.py`
Expected: PASS, проверки 1–13 OK, `pageerror` = 0.

- [ ] **Step 4: Коммит**

```bash
git add tests/chat/chat-browser.py
git commit -m "test(чат): браузерная проверка окна из иконки и возврата на прежний экран"
```

---

### Task 6: Версия 1.17.31, сборка, публикация, живая проверка

**Files:**
- Modify: `working-test/source/shell.html` (три номера), `features/working-test-release.js`,
  `features/release-history.js`, `tools/verify-working-test.py` (`REQUIRED_VERSION`)
- Create: сборка `working-test/build/<build-id>/` (делает `tools/build-working-test.py`)

- [ ] **Step 1: Поднять версию в пяти местах**

1.17.31 и запись в истории: «Чат теперь открывается из плавающей иконки и сворачивается
обратно в неё; кнопки «Чат» в нижнем меню больше нет».

- [ ] **Step 2: Собрать и проверить**

Run: `python3 tools/build-working-test.py` затем `python3 tools/verify-working-test.py`
Expected: «ИТОГ УСПЕШНО».

- [ ] **Step 3: Опубликовать в тестовый канал**

`python3 /tmp/opencode/publish-test.py` (переносит только свою сборку и сверяет SHA-256),
затем коммит и push в `iluxaspb/samosval-working-test`, дождаться live
`version.json` = 1.17.31 и `sw-working-test.js` с новым `VERSION`.

- [ ] **Step 4: Живая проверка в Chromium 393×852**

Сценарий `/tmp/opencode/live-bubble-11730.py` переписать под окно (с `--disable-quic`:
на этом хосте объявлен HTTP/3, но UDP-порт не отвечает — см. `docs/opyt-oshibok.md` №135):
иконка → окно вылетело → «Свернуть» → вернулись на Линию → иконка на месте с числом.
Скриншот и превью 200 px владельцу.

- [ ] **Step 5: Коммит и запись в журнал**

```bash
git add -A && git commit -m "Тестовая 1.17.31 — чат открывается окном из иконки"
git push origin HEAD:release/working-test
```
Запись в `~/hermes-pamyat/журнал.md` (сверху, с датой) и, если нашлась ловушка, в
`docs/opyt-oshibok.md`.
