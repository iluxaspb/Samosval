# Материалы Линии на листке и живой перенос в Табель — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Листок считает каждый материал отдельной строкой, а объёмы по парам «материал + направление» сами попадают в Табель текущей смены, с осознанным ручным вводом и подсветкой.

**Architecture:** Клиент Линии после каждой операции пересчитывает полный итог по парам и записывает его в смену Табеля (`objectId/day:...`), где ячейка `values[materialId]` помечается `origin:'line'`. Ручная правка такой ячейки спрашивает выбор: оставить ручной ввод (подсветка, синк её пропускает) или вернуть линию. Старый перенос при закрытии смены распознаёт маркер `lineImports[shiftId] = {mode:'live'}` и не задваивает.

**Tech Stack:** классические ES-скрипты клиента (без сборщика), модули Табеля как ES-модули, Node `node --test` (в контейнере `node:22-slim`), Chromium/Playwright 393×852.

**Spec:** `docs/superpowers/specs/2026-11-30-line-materials-live-tabel-design.md`

## Global Constraints

- Рабочая (production) версия и рабочая БД не меняются; работа только в ветке `release/working-test` worktree `/home/iluxa/.local/share/opencode/worktree/83b6a4/testline-direction-material`.
- Локальный Node 18 даёт ложные падения `crypto is not defined` — все `node --test` запускать в контейнере: `docker run --rm -v "$PWD":/w -w /w node:22-slim sh -c 'node --test <файлы>'`.
- Версия тестовой линии правится в пяти местах одним коммитом: `working-test/source/shell.html` (meta + два видимых номера), `working-test/source/features/working-test-release.js`, первая запись `working-test/source/features/release-history.js`, `REQUIRED_VERSION` в `tools/verify-working-test.py`.
- Порядок модулей в `working-test/modules.json` обязан совпадать с порядком маркеров `<!-- TEST-MODULE:... -->` в `working-test/source/shell.html`.
- «Общий объём» и число рейсов в шапке листка остаются только по направлению по умолчанию (решение владельца, выпуск 1.7.33).
- Новых прав не вводим: используется существующее право на материалы Табеля; нет права — синк молча пропускается.
- Запись в Табель не должна ломать Линию: любая ошибка синка только в `console.warn`.

## Review Focus

- **Смена на будущую дату.** `D.setValue` для будущей даты бросает «Будущая смена — план». Синк на такую дату должен молча выходить, а не падать в консоль прораба.
- **Рейс ГАИ.** Рейсы ГАИ не имеют объёма и не должны создавать строки материалов (иначе в Табеле появятся нулевые «материалы»).
- **Повторный синк.** Две операции подряд, две вкладки, повтор после обрыва — цифра в Табеле обязана остаться той же (перезапись полным итогом, не прибавление).
- **Ручная правка до первого синка.** Ячейка с числом и без `origin:'line'` — ручная: синк её не перезаписывает и подсвечивает.
- **Удалённый рейс.** После удаления рейса его пара должна исчезнуть из Табеля (ячейка обнулена и убрана из `materialIds`), а не остаться висеть.
- **Пустые настройки объекта.** `currentMaterial`/`lineDestination` пусты — пара всё равно должна получить стабильное имя (имя объекта), а не создаваться заново каждый раз.

---

### Task 1: Листок считает материалы по всем рейсам

**Files:**
- Modify: `working-test/source/features/direction-ui.js` (`directionHeaderHtml`, около строки 380)
- Test: `tests/direction/direction-ui.test.mjs`
- Test: `tests/direction/material-browser.py`, `tests/direction/archive-sheet-browser.py`

**Interfaces:**
- Consumes: `materialTotals(logs)` и `defaultDirectionLogs(logs)` — уже есть в модуле.
- Produces: `directionHeaderHtml(totals, materialNameValue, logs)` печатает строку на каждый материал, считая по всем рейсам.

- [ ] **Step 1: Написать падающий тест**

В `tests/direction/direction-ui.test.mjs` добавить тест «материалы считаются по всем рейсам, направления и общий объём не меняются»: три рейса — `{mode:'default'}` без материала (23), `{mode:'local'}` с материалом `Песок` (23), `{mode:'object',label:'Карьер'}` с материалом `Обочина` (30). Ожидать строки шапки: `['По умолчанию (Пушкин АБЗ-1)', 'Обочина', 'Песок']` с объёмами `['23 м³', '30 м³', '23 м³']`, строки направлений `['По месту', 'Карьер']`, «Общий объём: 23 м³ · 1 рейс».

- [ ] **Step 2: Прогнать тест и убедиться, что падает**

Run: `docker run --rm -v "$PWD":/w -w /w node:22-slim sh -c 'node --test tests/direction/direction-ui.test.mjs'`
Expected: FAIL — в шапке сейчас только материал по умолчанию (`materialTotals(defaultDirectionLogs(logs))`).

- [ ] **Step 3: Заменить набор рейсов для материалов**

В `directionHeaderHtml` заменить `materialTotals(defaultDirectionLogs(logs))` на `materialTotals(logs)`; `decoratePaper` не менять (там «Общий объём» остаётся по `defaultDirectionLogs`).

- [ ] **Step 4: Прогнать тесты**

Run: `docker run --rm -v "$PWD":/w -w /w node:22-slim sh -c 'node --test tests/direction/*.test.mjs'`
Expected: 39/39 pass (было 38 + новый).

- [ ] **Step 5: Обновить браузерные ожидания шапки**

В `tests/direction/material-browser.py` ожидать `['По умолчанию (Пушкин АБЗ-1 Пушкин)', 'Песок', 'Обочина']` с объёмами по фактическому сценарию; в `tests/direction/archive-sheet-browser.py` — `['По умолчанию (Гранулят Пушкин)', '207 м³']` и, если в сценарии есть «по месту», отдельную строку материала «Песок» с 69 м³.

- [ ] **Step 6: Пересобрать и прогнать браузерные тесты**

Run: `python3 tools/build-working-test.py && python3 tests/direction/material-browser.py && python3 tests/direction/archive-sheet-browser.py`
Expected: `ИТОГ: OK` в обоих.

- [ ] **Step 7: Коммит**

```bash
git add working-test/source/features/direction-ui.js tests/direction/
git commit -m "Листок: строка на каждый материал, по всем рейсам смены"
```

---

### Task 2: Чистый модуль расчёта пар «материал + направление»

**Files:**
- Create: `working-test/tabel-v2/line-materials.mjs`
- Test: `tests/tabel-v2/line-materials.test.mjs`

**Interfaces:**
- Produces:
  - `normalizeMaterialName(value) -> string` — `trim`, схлопывание пробелов, пустое → `''`.
  - `lineMaterialKey(trip, labels) -> {material: string, direction: string}` где `labels = {material: string, direction: string, local: 'По месту'}`; для `destination.mode === 'default'` берётся `labels.material`/`labels.direction`, для `'local'` — `labels.material` и `'По месту'`, для `'object'` — `labels.material` и `destination.label`.
  - `aggregateLineMaterials(trips, labels) -> Array<{material, direction, volume}>` — без ГАИ и отменённых, округление до 0,001, отсортировано по `material`, затем `direction`.

- [ ] **Step 1: Написать падающий тест**

`tests/tabel-v2/line-materials.test.mjs`: рейсы 23 м³ default без материала, 23 м³ local с `Песок`, 30 м³ object `Карьер` с `Обочина`, рейс ГАИ и `cancelled:true` — в итог не входят. Ожидать ровно три пары с суммами `23 / 23 / 30` и ключами `('Гранулят','Пушкин АБЗ-1')`, `('Песок','По месту')`, `('Обочина','Карьер')`. Отдельный тест: пустые `labels` — материал и направление равны `''`, ключ стабилен при повторе.

- [ ] **Step 2: Прогнать и убедиться, что падает**

Run: `docker run --rm -v "$PWD":/w -w /w node:22-slim sh -c 'node --test tests/tabel-v2/line-materials.test.mjs'`
Expected: FAIL — модуля нет (`Cannot find module`).

- [ ] **Step 3: Реализовать модуль**

Файл `working-test/tabel-v2/line-materials.mjs`: только чистые функции, без DOM и без импортов из `store.mjs`. Нормализация материала — как `normalizeMaterial` в `direction-ui.js` (trim, сжатие пробелов, максимум 40 символов).

- [ ] **Step 4: Прогнать тест**

Run: `docker run --rm -v "$PWD":/w -w /w node:22-slim sh -c 'node --test tests/tabel-v2/line-materials.test.mjs'`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add working-test/tabel-v2/line-materials.mjs tests/tabel-v2/line-materials.test.mjs
git commit -m "Табель: расчёт пар «материал + направление» с линии"
```

---

### Task 3: Запись пар в смену Табеля

**Files:**
- Modify: `working-test/tabel-v2/workspace.mjs` (новый метод рядом с `ensureDay`, около строки 566)
- Modify: `working-test/tabel-v2/table-domain.mjs` (`setLineValue` рядом с `setValue`)
- Test: `tests/tabel-v2/line-sync.test.mjs`

**Interfaces:**
- Consumes: `aggregateLineMaterials`, `lineMaterialKey` из Task 2; `D.createDay`, `D.materialsForShift`.
- Produces:
  - `table-domain.mjs`: `export function setLineValue(c, d, material, direction, quantity, sourceId)` — находит материал по `name + direction` в `c.materials`, иначе создаёт `{id, name, unit:'м³', direction, section:'granulate'}` и добавляет id в `d.materialIds`; пишет `d.values[id] = {quantity, direction, origin:'line', sourceId}`; при `quantity === null` — обнуляет ячейку и убирает id из `d.materialIds`. Ручную ячейку (`manual === true` или число без `origin:'line'`) не трогает и возвращает `'manual'`.
  - `workspace.mjs`: `async syncLineMaterials({objectId, date, kind, trips, labels})` — `ensureDay`, чтение смены, `setLineValue` по каждой паре, `s.save(key, next, base, 'Материалы с линии')`, при конфликте — одно повторное чтение и запись.

- [ ] **Step 1: Написать падающий тест**

`tests/tabel-v2/line-sync.test.mjs`: `setLineValue` в чистом виде (без store). Проверить: создаёт материал и пишет ячейку; повторный вызов с тем же объёмом не меняет цифру; `quantity = null` обнуляет ячейку и убирает материал из `materialIds`; ячейка с `manual:true` не перезаписывается и возвращает `'manual'`; ячейка с числом без `origin:'line'` тоже считается ручной.

- [ ] **Step 2: Прогнать и убедиться, что падает**

Run: `docker run --rm -v "$PWD":/w -w /w node:22-slim sh -c 'node --test tests/tabel-v2/line-sync.test.mjs'`
Expected: FAIL — `setLineValue is not a function`.

- [ ] **Step 3: Реализовать `setLineValue`**

В `table-domain.mjs` рядом с `setValue`. Материал ищется по `String(m.name) === name && String(m.direction || '') === direction`.

- [ ] **Step 4: Реализовать `syncLineMaterials` в `workspace.mjs`**

Метод в объекте рантайма рядом с `ensureDay`: без прав или для будущей даты — `return {skipped:true}`; ошибки записи не пробрасывать выше `syncLineMaterials`, возвращать `{ok:false}`.

- [ ] **Step 5: Прогнать тесты**

Run: `docker run --rm -v "$PWD":/w -w /w node:22-slim sh -c 'node --test tests/tabel-v2/line-sync.test.mjs tests/tabel-v2/line-materials.test.mjs'`
Expected: PASS.

- [ ] **Step 6: Коммит**

```bash
git add working-test/tabel-v2/table-domain.mjs working-test/tabel-v2/workspace.mjs tests/tabel-v2/line-sync.test.mjs
git commit -m "Табель: живая запись материалов с линии в смену"
```

---

### Task 4: Вызов синка из Линии

**Files:**
- Modify: `working-test/tabel-v2/entry.mjs` (экспорт рядом с `ensureDay`)
- Modify: `working-test/source/core/21-nas-runtime.js` (после успешной операции линии)
- Modify: `working-test/source/core/15-shifts.js` (после открытия смены)
- Test: `tests/tabel-v2/line-sync-entry.test.mjs`

**Interfaces:**
- Consumes: `syncLineMaterials` из Task 3.
- Produces: `entry.mjs` → `export async function syncLineMaterials(host, request)` (тонкая обёртка, как `ensureDay`); `21-nas-runtime.js` → внутренняя `queueLineMaterialsSync()` с защитой от наложения и задержкой 800 мс.

- [ ] **Step 1: Написать падающий тест**

`tests/tabel-v2/line-sync-entry.test.mjs`: читает исходники `entry.mjs` и `21-nas-runtime.js`, требует наличия экспорта `syncLineMaterials` в `entry.mjs` и вызова `queueLineMaterialsSync()` в пути успешной операции (`nasReportAction`, `submitLineOperation`) — проверка по тексту, как в существующем `shift-kind-at-start.test.mjs`.

- [ ] **Step 2: Прогнать и убедиться, что падает**

Run: `docker run --rm -v "$PWD":/w -w /w node:22-slim sh -c 'node --test tests/tabel-v2/line-sync-entry.test.mjs'`
Expected: FAIL.

- [ ] **Step 3: Реализовать обёртку и вызовы**

`queueLineMaterialsSync()`: если смена не открыта — выход; `inFlight` не даёт наложиться; вызов обёрнут в `try/catch` с `console.warn`; данные — `state.logs` (уже без ГАИ на входе фильтра), `labels` из настроек объекта через `materialLabelFor` (материал) и `state.shift.objectName` (направление по умолчанию).

- [ ] **Step 4: Прогнать тесты**

Run: `docker run --rm -v "$PWD":/w -w /w node:22-slim sh -c 'node --test tests/tabel-v2/line-sync-entry.test.mjs'`
Expected: PASS.

- [ ] **Step 5: Проверить вручную в браузере**

Собрать (`python3 tools/build-working-test.py`), открыть `index-working-test.html` на локальном http-сервере, добавить рейс с материалом «Песок» по месту, открыть Табель на той же смене — строка «Песок · м³ · По месту» с верным объёмом; в консоли нет ошибок.

- [ ] **Step 6: Коммит**

```bash
git add working-test/tabel-v2/entry.mjs working-test/source/core/21-nas-runtime.js working-test/source/core/15-shifts.js tests/tabel-v2/line-sync-entry.test.mjs
git commit -m "Линия: материалы уходят в Табель после каждой операции"
```

---

### Task 5: Ручной ввод и подсветка в Табеле

**Files:**
- Modify: `working-test/tabel-v2/grid.mjs` (`linkedFacts`, отрисовка ячеек)
- Modify: `working-test/tabel-v2/workspace.css` (класс подсветки)
- Modify: `working-test/tabel-v2/messages.mjs` (окно выбора, если готового нет)
- Test: `tests/tabel-v2/line-manual.test.mjs`
- Test: `tests/tabel-v2/line-materials-browser.py`

**Interfaces:**
- Consumes: `D.setValue`, `D.value`, `values[id].origin`, `values[id].manual`.
- Produces: `askManualChoice(row, day)` в `grid.mjs` — возвращает `'manual'` или `'line'`; при `'line'` правка отменяется, значение возвращается к линии; при `'manual'` ставится `manual:true`, `manualAt`, `manualBy`.

- [ ] **Step 1: Написать падающий тест**

`tests/tabel-v2/line-manual.test.mjs`: чистая функция `resolveManualValue(cell, incoming)` (в `table-domain.mjs`) — при `cell.manual === true` или (число есть и `origin !== 'line'`) возвращает `'manual'`; иначе `'line'`.

- [ ] **Step 2: Прогнать и убедиться, что падает**

Run: `docker run --rm -v "$PWD":/w -w /w node:22-slim sh -c 'node --test tests/tabel-v2/line-manual.test.mjs'`
Expected: FAIL.

- [ ] **Step 3: Реализовать выбор в `linkedFacts`**

Перед `D.setValue` для `row.kind === 'value'`, если ячейка с `origin === 'line'`: окно «Эта цифра приходит с Линии» с кнопками «Оставить мой ввод» и «Брать с Линии». «Брать с Линии» — отменить правку (`throw Error('Оставлено значение с Линии')` с показом прежнего числа). «Оставить мой ввод» — записать с `manual:true`.

- [ ] **Step 4: Реализовать подсветку**

В `grid.mjs` при отрисовке ячейки строки `kind === 'value'`: если `values[id].manual === true` — добавить класс `tn-manual` и `title="Введено вручную · с Линии не обновляется"`; в `workspace.css` класс `tn-manual { background: rgba(245,158,11,.12); }` и маленький `✎` в подписи строки.

- [ ] **Step 5: Написать браузерный тест**

`tests/tabel-v2/line-materials-browser.py` (Chromium 393×852, локальный http-сервер, `index-working-test.html`): открыть смену с рейсами, проверить строку «Песок · м³ · По месту»; правка руками → окно; «Оставить мой ввод» → у ячейки класс `tn-manual`; повторный синк цифру не меняет; «Брать с Линии» → цифра вернулась и класс снят.

- [ ] **Step 6: Прогнать тесты**

Run: `python3 tests/tabel-v2/line-materials-browser.py` → `ИТОГ: OK`; `docker run --rm -v "$PWD":/w -w /w node:22-slim sh -c 'node --test tests/tabel-v2/*.test.mjs'` → без падений (было 117/117 + новые).

- [ ] **Step 7: Коммит**

```bash
git add working-test/tabel-v2/grid.mjs working-test/tabel-v2/workspace.css working-test/tabel-v2/messages.mjs working-test/tabel-v2/table-domain.mjs tests/tabel-v2/
git commit -m "Табель: ручной ввод материала с подсветкой и выбором «с линии / вручную»"
```

---

### Task 6: Закрытие смены не задваивает живой перенос

**Files:**
- Modify: `working-test/tabel-v2/material-transfer.mjs` (`transferClosedLine`, около строки 87)
- Modify: `working-test/source/core/21-nas-runtime.js` (текст предупреждения при закрытии)
- Test: `tests/tabel-v2/line-close.test.mjs`

**Interfaces:**
- Consumes: `day.lineImports[shiftId]`.
- Produces: `transferClosedLine` при `lineImports[shiftId].mode === 'live'` возвращает `{skipped:'live'}` и ничего не пишет; список ручных материалов смены возвращается как `{manual:[...]}` для предупреждения.

- [ ] **Step 1: Написать падающий тест**

В `tests/tabel-v2/line-close.test.mjs` добавить: смена с `lineImports[id] = {mode:'live'}` — `transferClosedLine` не добавляет объём и не бросает; смена с ручной позицией — возвращает её в `manual`.

- [ ] **Step 2: Прогнать и убедиться, что падает**

Run: `docker run --rm -v "$PWD":/w -w /w node:22-slim sh -c 'node --test tests/tabel-v2/line-close.test.mjs'`
Expected: FAIL.

- [ ] **Step 3: Реализовать маркер и предупреждение**

В `transferClosedLine` — ранний выход при `mode:'live'`; в `syncLineMaterials` (Task 3) при первой записи ставить `d.lineImports[shiftId] = {mode:'live'}`. В `nasCloseCurrentShift` перед подтверждением, если есть ручные позиции, показать: «Эти позиции ведутся вручную и не сверяются с линией: <список>».

- [ ] **Step 4: Прогнать тесты**

Run: `docker run --rm -v "$PWD":/w -w /w node:22-slim sh -c 'node --test tests/tabel-v2/line-close.test.mjs tests/tabel-v2/material-transfer.test.mjs'`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add working-test/tabel-v2/material-transfer.mjs working-test/source/core/21-nas-runtime.js tests/tabel-v2/line-close.test.mjs
git commit -m "Закрытие смены: живой перенос материалов не задваивается"
```

---

### Task 7: Выпуск тестовой линии 1.10.15

**Files:**
- Modify: `working-test/source/shell.html`, `working-test/source/features/working-test-release.js`, `working-test/source/features/release-history.js`, `tools/verify-working-test.py`

**Interfaces:**
- Consumes: всё предыдущее.
- Produces: собранная и опубликованная тестовая 1.10.15.

- [ ] **Step 1: Поднять версию в пяти местах**

`1.10.15`, запись в историю: материалы на листке отдельными строками; объёмы с линии попадают в Табель текущей смены; ручной ввод с подсветкой; закрытие не задваивает.

- [ ] **Step 2: Пересобрать и проверить целостность**

Run: `python3 tools/build-working-test.py && SAMOSVAL_NODE_BIN=/tmp/opencode/node22 python3 tools/verify-working-test.py`
Expected: `ИТОГ: УСПЕШНО`.

- [ ] **Step 3: Прогнать обязательные проверки**

Run: `docker run --rm -v "$PWD":/w -w /w node:22-slim sh -c 'node --test tests/tabel-v2/*.test.mjs tests/direction/*.test.mjs'` → все pass; браузерные `tests/direction/*-browser.py` и `tests/tabel-v2/line-materials-browser.py` → все `ИТОГ: OK`.

- [ ] **Step 4: Проверить собранную страницу в браузере**

Chromium 393×852, `index-working-test.html`: нет `pageerror` и неудачных запросов, версия совпадает с `version.json`.

- [ ] **Step 5: Коммит, публикация в `release/working-test`, сайт канала и API**

Пуш в `release/working-test`; синхронизировать `iluxaspb/samosval-working-test` (ветка `main`): `index.html` **и** `index-working-test.html`, `sw-working-test.js`, `version.json`, `working-test/build-manifest.json`, каталог сборки, `synology/`; пересобрать API канала (`samosval-working-test:<версия>-<build>`), старый контейнер переименовать в `samosval-api-working-test-prev-<версия>`.

- [ ] **Step 6: Проверить live**

`https://iluxaspb.github.io/samosval-working-test/version.json` = новая версия; корневая страница содержит новый build; SW `const VERSION` совпадает; Chromium без ошибок.
