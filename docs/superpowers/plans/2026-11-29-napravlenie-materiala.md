# Направление материала рейса («по месту» / другой объект) — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Шаги отмечены `- [ ]`.

**Goal:** Дать возможность перенаправлять материал отдельных рейсов самосвала «по месту» или на другой объект, показывать это на карточке Линии, в листке сводки (с разбивкой по направлениям) и в табеле, с сохранением на сервере.

**Architecture:** Направление живёт в данных линии (JSONB, без миграций БД): у рейса — поле `destination`, у самосвала в смене — `status.direction` (план для следующих рейсов). Новое действие линии `direction` (право `edit_logs`), правка рейса принимает `destination`. Клиент — отдельный самодостаточный модуль `direction-ui.js`, который дорисовывает шестерёнку и подпись на карточке, окно настройки, шапку и нижние группы листка (через обёртки публичных функций, без правки `core.js`).

**Tech Stack:** Node 22 (ESM), PostgreSQL JSONB, ванильный JS в браузере, Python-сборщики (`tools/build-production.py`, `tools/build-working-test.py`), Playwright/Chromium для браузерных проверок.

**Spec:** этот документ (решения владельца 29.11.2026, вопросы-ответы в чате).

## Global Constraints

- Модели и агенты — только `hermes-proxy/oc-*`, без параметра `model`.
- Рабочая база `samosval_working_test_reserve` не трогается; все серверные проверки — на копии/изолированной БД.
- Рабочий API собран из коммита `0326116`, не из `root`; патч сервера делается поверх `0326116`.
- Миграций БД нет. Только поля в JSONB-полезных нагрузках.
- Сначала проверки, потом публикация (AGENTS.md §4). Рабочая версия — с явным «да» владельца.
- Версия клиента: 1.7.28 (рабочая), затем тестовая тем же кодом.
- Тексты для владельца — по-русски, кратко.
- Направление «как все» = `{mode:'default'}`; «по месту» = `{mode:'local'}`; другой объект = `{mode:'object',label:'<название>'}`. Названия объектов перемещения — свободный текст в рамках смены, в справочник объектов не попадают.
- Настройка живёт до конца смены. Конфликт решается «последняя настройка сильнее».
- Охват `scope`: `trip` (следующий рейс), `following` (все следующие), `today` (все рейсы за сегодня, включая уже сделанные).

## Контракты (общие для всех задач)

### Рейс (payload `line_logs`)
```json
{ "destination": { "mode": "default" } }
{ "destination": { "mode": "local" } }
{ "destination": { "mode": "object", "label": "Новгородский пр." } }
```
Отсутствие поля трактуется как `{mode:'default'}`.

### Статус самосвала в смене (`line_truck_statuses.payload`)
```json
"direction": { "mode": "local", "label": "", "scope": "following", "setAt": 1795000000000, "setBy": "Имя" }
```
`status.direction` — план для последующих погрузок. `status.pendingDirection` — разовое направление для следующей погрузки (`scope:'trip'`), снимается при создании рейса.

### Действие линии `direction`
```json
{ "id":"line_<uuid>", "type":"direction", "shiftId":"...", "truckId":"...", "createdAt":1795000000000,
  "expectedRevision":12, "expectedTtnRevision":3, "arrivalTimestamp":0, "lastLoadTimestamp":0,
  "wantArrived":false, "collect":false, "cycleMinutes":15,
  "direction": { "mode":"object", "label":"Новгородский пр." },
  "scope": "today" }
```
Ответ: `{ "outcome":"confirmed", "status":{...}, "logs":[{...обновлённые рейсы...}], "eventTime":<ts> }`.

### Правка рейса (`report.update`)
`data` дополнительно принимает `destination` (объект той же формы, необязательный). `reportVersion` включает `destination`, чтобы CAS учитывал направление.

### Итоги по направлениям (общая функция)
`directionTotals(logs)` → `[{key:'default'|'local'|'object:<label>', label, volume, trips:[{truckId,truckName,tripNo,volume}]}]`, порядок: default, local, объекты по алфавиту.

## Файлы

**Сервер (база `0326116`)**
- Modify: `server/src/line-rules.mjs` — тип `direction`, поле `destination` у рейса.
- Modify: `server/src/line-store.mjs` — `ACTIONS.direction`, `REPLAY_FIELDS`, запись ретро-обновлённых рейсов.
- Modify: `server/src/report-store.mjs` — `destination` в правке рейса и в `reportVersion`.
- Modify: `server/src/shift-archive.mjs` — `destination` в архивных рейсах, проверка суммы переносов.
- Modify: `working-test/synology/session-client.mjs` — `direction` в списке типов `submitLine`.
- Test: `server/tests/line-rules-direction.test.mjs`, `server/tests/report-destination.test.mjs`, `server/tests/shift-archive-direction.test.mjs`.

**Клиент линии и листка (дерево `root`, прод-комплект)**
- Create: `working-test/build/<build>/direction-ui.js` — окно, шестерёнка, подпись, шапка и группы листка, PNG.
- Modify: `index.html` — `<script src="./working-test/build/<build>/direction-ui.js"></script>` перед `release-history.js`.
- Test: `tests/direction/direction-ui.test.mjs` (юнит: `directionTotals`, разметка шапки и групп), `tests/direction/direction-browser.py` (браузер 393×852).

**Табель**
- Modify: `working-test/tabel-v2/material-transfer.mjs` — раскладка объёма по направлениям.
- Modify: `working-test/tabel-v2/table-domain.mjs` — строки «по месту»/объектов в разделе «Гранулят» и «Всего материала за день».
- Test: `tests/tabel-v2/direction-materials.test.mjs`.

---

### Task 1: Сервер — тип действия `direction`

**Files:**
- Modify: `server/src/line-rules.mjs`
- Modify: `server/src/line-store.mjs`
- Test: `server/tests/line-rules-direction.test.mjs`

**Interfaces:**
- Produces: `normalizeDirection(value) -> {mode,label}|null`, `applyLineOperation` принимает `op.type==='direction'` и возвращает `{outcome:'confirmed', status, logs, eventTime}`.

- [ ] Шаг 1: тест на валидацию направления и на применение к статусу и рейсам.
- [ ] Шаг 2: прогон, тест падает (`invalid-type`).
- [ ] Шаг 3: реализация в `line-rules.mjs` (валидация + применение) и `line-store.mjs` (право `edit_logs`, запись ретро-обновлённых рейсов, `REPLAY_FIELDS`).
- [ ] Шаг 4: `node --test server/tests/line-rules-direction.test.mjs` — зелёный.
- [ ] Шаг 5: коммит.

### Task 2: Сервер — направление в правке рейса и в архиве

**Files:**
- Modify: `server/src/report-store.mjs`, `server/src/shift-archive.mjs`, `working-test/synology/session-client.mjs`
- Test: `server/tests/report-destination.test.mjs`, `server/tests/shift-archive-direction.test.mjs`

- [ ] Шаг 1: тест — `report.update` с `destination` меняет только направление, CAS учитывает поле; архив сохраняет `destination`.
- [ ] Шаг 2: прогон — падает.
- [ ] Шаг 3: реализация.
- [ ] Шаг 4: прогон — зелёный; регрессия `server/tests/line-operation-types.test.mjs` (список типов клиент=сервер).
- [ ] Шаг 5: коммит.

### Task 3: Клиент — шестерёнка, окно направления, подпись на карточке

**Files:**
- Create: `working-test/build/<build>/direction-ui.js`
- Modify: `index.html`

**Interfaces:**
- Consumes: `state`, `settings`, `hasPermission`, `findTruck`, `getLogs`, `renderLine`, `nasRuntimeClient.submitLine`, `escapeHtml`, `showToastEl`, `showError`.
- Produces: `window.directionForTruck(truckId) -> {mode,label}`, `window.directionLabel(destination) -> 'по месту'|'Новгородский пр.'|'как все'`, `window.directionTotals(logs)`.

- [ ] Шаг 1: юнит-тест `directionTotals` (три направления, номера рейсов настоящие, порядок default→local→объекты).
- [ ] Шаг 2: прогон — падает (модуля нет).
- [ ] Шаг 3: модуль: обёртка `window.renderLine` (после отрисовки добавить шестерёнку `.truck-gear-btn` рядом с `.truck-phone-btn` и подпись `.truck-direction`), окно с тремя вариантами и тремя охватами, отправка `direction` через `submitLine`, блокировка при отсутствии права `edit_logs`.
- [ ] Шаг 4: прогон юнит-теста — зелёный.
- [ ] Шаг 5: коммит.

### Task 4: Клиент — шапка и нижние группы листка + PNG

**Files:**
- Modify: `working-test/build/<build>/direction-ui.js`

- [ ] Шаг 1: юнит-тест разметки шапки (только непустые направления, порядок default→local→объекты) и нижних групп.
- [ ] Шаг 2: прогон — падает.
- [ ] Шаг 3: обёртка `renderReport` (дорисовка шапки и групп в DOM) и PNG-hook на `html2pdf.Worker.prototype.from` (`buildReportHTML` — внутренняя функция `core.js`, её не правим; в `from` приходит готовый узел листка): в шапке «Общий объём: N м³ · M рейсов», ниже непустые строки направлений без повторного счётчика; в верхней таблице у уехавших рейсов пустая клетка на своём месте; ниже через пустую строку группы с маркой, госномером, номерами рейсов и объёмом.
- [ ] Шаг 4: прогон — зелёный.
- [ ] Шаг 5: коммит.

### Task 5: Клиент — направление в окне «Редактировать рейс» и в «Хронологии»

**Files:**
- Modify: `working-test/build/<build>/direction-ui.js`

- [ ] Шаг 1: юнит-тест: поле направления появляется в `#editLogModal`, сохранение уходит в `report.update` с `destination`.
- [ ] Шаг 2: прогон — падает.
- [ ] Шаг 3: обёртки `openEditLog`/`saveLogEdit` (добавить поле и передать `destination`), пометка направления в `#logsContainer`.
- [ ] Шаг 4: прогон — зелёный.
- [ ] Шаг 5: коммит.

### Task 6: Табель — раскладка материала по направлениям

**Files:**
- Modify: `working-test/tabel-v2/material-transfer.mjs`, `working-test/tabel-v2/table-domain.mjs`
- Test: `tests/tabel-v2/direction-materials.test.mjs`

- [ ] Шаг 1: тест — объём смены 72 м³ с направлениями 48/16/8 даёт три материала `гранулят · Пушкин`, `гранулят · по месту`, `гранулят · Новгородский пр.` и сходится по сумме.
- [ ] Шаг 2: прогон — падает.
- [ ] Шаг 3: реализация: `applyVolume` по каждой группе с ключом `shift.id + ':' + key`; строки направлений в разделе «Гранулят» и «Всего материала за день» только при наличии направлений; серверная проверка закрытия — сумма переносов равна объёму смены.
- [ ] Шаг 4: прогон — зелёный; `node --test tests/tabel-v2/*.test.mjs`.
- [ ] Шаг 5: коммит.

### Task 7: Сборка, проверки, выпуск

- [ ] Шаг 1: `node --check` по всем файлам `working-test/build/<build>/*.js`.
- [ ] Шаг 2: `python3 tools/build-production.py --version 1.7.28 ...` — новый build id, манифест, SW.
- [ ] Шаг 3: `python3 tools/check-production-integrity.py` — все assets сходятся.
- [ ] Шаг 4: браузерный прогон Chromium 393×852: шестерёнка → окно → рейс → сводка → PNG; консоль без `pageerror`.
- [ ] Шаг 5: образ API-кандидата из `0326116` + патч, проверка на копии базы, переключение `samosval-api-prod`, `/health/ready` 200.
- [ ] Шаг 6: публикация клиента в `root` одним коммитом, сверка live (`index.html`, `build-manifest.json`, `sw-working-test.js`).
- [ ] Шаг 7: тестовая линия тем же кодом; запись в `docs/opyt-oshibok.md` и `release-history.js`.
