# План на будущее: план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Добавить в службу жалоб накопительный «План на будущее»: галочка в окне 🐞, один растущий список пунктов со склейкой повторов, карточка в админке и кнопка «Приступить», создающая обычную задачу службы.

**Architecture:** Сообщение с галочкой сохраняется в `bug_reports` с `kind='plan'` (переиспользуются квитанции, право 🐞, очередь без сети) и из обычной работы исключается. Отдельная служба `tools/bug-plan.mjs` вливает такие сообщения в пункты таблицы `bug_plan_items` решением модели. «Приступить» — операция `plan.start`, создающая обычную жалобу-задачу и связывающая её с пунктом.

**Tech Stack:** Node 18 ESM, PostgreSQL 16 (миграции `server/sql`), node:test, Playwright/Chromium, ванильный JS фронтенда `working-test/source`.

**Spec:** `docs/superpowers/specs/2026-12-02-future-plan-design.md`

## Global Constraints

- Только тестовый канал `working-test`; рабочая база и production не затрагиваются.
- Новая миграция получает номер `052` и тот же guard, что 051: `current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean'`, и **обязательно** попадает в `server/scripts/isolated-db/legacy-guards.mjs` со своим sha256.
- Новый файл `server/tests/*.test.mjs` в том же коммите: запись в `server/tests/db-test-manifest.mjs` (`unitFiles`/`dbFiles` + `consumersByFile`) и увеличение счётчика корней в `server/tests/db-test-discovery.test.mjs` (сейчас `137`).
- Весь текст интерфейса и комментарии кода — по-русски, в стиле окружающего кода.
- Служба не задаёт вопросов человеку (правило раздела 8 `AGENTS.md`); при сомнении пишет пункт и продолжает.
- Модель — только через шлюз (`GATEWAY_URL` = `http://172.17.0.1:8651/m/it-admin/v1/chat/completions`, `model: 'oc-general'`), как в `tools/bug-diagnose.mjs`.
- Перед правкой файлов — `node tools/team-board.mjs claim --chat "<чат>" --task "<задача>" --files "<файлы>"`; закончил — `release`.
- Коммит после каждой задачи, сообщение в стиле репозитория: `feat(bug): …` / `test(bug): …` / `docs: …`.

## Review Focus

- Сообщение с галочкой при отсутствии сети: остаётся в очереди телефона и после восстановления связи становится пунктом плана, а не жалобой.
- Модель недоступна или ответила мусором: сообщение всё равно становится пунктом с текстом автора, ничего не теряется.
- Тот же текст отправлен дважды: один пункт, в `sources` два сообщения, второй пункт не появляется.
- Пункт уже в работе, пришло похожее сообщение: идущая задача не меняется, сообщение становится новым пунктом с пометкой «похоже на пункт N».
- Двойное нажатие «Приступить» и повтор запроса с тем же `id`: одна задача, второй ответ — квитанция.

---

### Task 1: Таблица пунктов плана (миграция 052)

**Files:**
- Create: `server/sql/052_bug_plan.sql`
- Modify: `server/scripts/isolated-db/legacy-guards.mjs` (добавить запись `052_bug_plan.sql`)
- Modify: `server/tests/migration-registry.test.mjs` (счётчик миграций `48` → `49`, плюс `assert.ok` на `052_bug_plan.sql`)
- Test: `server/tests/bug-plan-schema.test.mjs`

**Interfaces:**
- Produces: таблица `bug_plan_items(workspace_id,item_id,title,detail,screen,status,task_report_id,sources,created_at,updated_at)`; колонки `bug_reports.plan_state text`, `bug_reports.plan_item_id text`.

- [ ] **Step 1: Написать падающий тест схемы**

`server/tests/bug-plan-schema.test.mjs` — по образцу `server/tests/bug-groups-schema.test.mjs`: подключение `pg` по `process.env.TEST_DATABASE_URL`, проверка `information_schema.columns` для `bug_plan_items` (все семь полей и типы `text`/`jsonb`/`timestamptz`) и для новых колонок `bug_reports`.

```js
test('bug_plan_items: поля пункта плана на месте', async () => {
  const rows = (await pool.query(
    "SELECT column_name,data_type FROM information_schema.columns WHERE table_name='bug_plan_items' ORDER BY column_name")).rows;
  assert.deepEqual(rows.map(r => r.column_name),
    ['created_at','detail','item_id','screen','sources','status','task_report_id','title','updated_at','workspace_id']);
});
```

- [ ] **Step 2: Прогнать тест и увидеть падение**

Run: `cd server && TEST_DATABASE_URL=... node --test tests/bug-plan-schema.test.mjs`
Expected: FAIL — таблицы `bug_plan_items` нет.

- [ ] **Step 3: Написать миграцию**

`server/sql/052_bug_plan.sql`: guard как в 051; `CREATE TABLE IF NOT EXISTS bug_plan_items` с полями из Interfaces и `PRIMARY KEY (workspace_id,item_id)`; `ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS plan_state text` и `plan_item_id text`; индексы `bug_plan_items_status_idx (workspace_id,status,created_at)` и `bug_reports_plan_idx (workspace_id,kind,plan_state)`; `COMMENT`-строки как в 039 (почему отдельная таблица, почему номер не хранится).

- [ ] **Step 4: Зарегистрировать guard**

Добавить в `legacy-guards.mjs` строку `'052_bug_plan.sql': ['<sha256 файла>', "current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean'"]` и комментарий, что guard тот же, что у 051. sha256 взять `sha256sum server/sql/052_bug_plan.sql`.

В `migration-registry.test.mjs` (около строки 115) — `assert.equal(first.length, 49, …)` вместо `48`, комментарий про 052 и `assert.ok(afterFirst.some(row => row.filename === '052_bug_plan.sql'))` рядом с 051.

- [ ] **Step 5: Внести тест в реестр**

В `server/tests/db-test-manifest.mjs`: `'bug-plan-schema'` в `dbFiles` и `consumersByFile` с `tests/bug-plan-schema.test.mjs:db-env` и `:pg`. В `db-test-discovery.test.mjs` — `137` → `138` и строка комментария `138 = 137 + the plan items schema root (миграция 052)`.

- [ ] **Step 6: Прогнать тест и проверки реестра**

Run: `cd server && TEST_DATABASE_URL=... node --test tests/bug-plan-schema.test.mjs tests/db-test-manifest.test.mjs tests/db-test-discovery.test.mjs`
Expected: PASS.

- [ ] **Step 7: Коммит**

```bash
git add server/sql/052_bug_plan.sql server/scripts/isolated-db/legacy-guards.mjs server/tests/bug-plan-schema.test.mjs server/tests/db-test-manifest.mjs server/tests/db-test-discovery.test.mjs
git commit -m "feat(bug): таблица пунктов плана на будущее (миграция 052)"
```

---

### Task 2: Чистые правила плана

**Files:**
- Create: `server/src/bug-plan.mjs`
- Test: `server/tests/bug-plan.test.mjs`

**Interfaces:**
- Produces:
  - `PLAN_STATUSES = ['planned','working','done','dropped']`
  - `PLAN_TITLE_MAX = 120`, `PLAN_DETAIL_MAX = 4000`
  - `planItemTitle(message: string): string` — первая строка, обрезка по границе слова, без хвостовых знаков.
  - `planSourcesEntry({reportId, number, uid, authorName, message, at}): {report_id,number,uid,author_name,text,at}`
  - `parsePlanAnswer(raw: string, {itemCount: number}): {action:'merge',item:number,title:string|null,why:string}|{action:'new',title:string,detail:string,screen:string|null}|null`
  - `planPrompt({items, message, screenTitle, files}): string`
  - `planItemStatusFromTask(status: string): 'working'|'done'|'planned'`

- [ ] **Step 1: Написать падающие тесты**

`server/tests/bug-plan.test.mjs` (unit, без базы) — по образцу `server/tests/bug-rules.test.mjs`:

```js
test('заголовок пункта: одна строка и обрезка по слову', () => {
  assert.equal(planItemTitle('  Хочу липкую шапку\nи чтобы не сворачивалась '), 'Хочу липкую шапку');
  const long = planItemTitle('слово '.repeat(40));
  assert.ok(long.length <= PLAN_TITLE_MAX);
  assert.ok(long.endsWith('слово') || long.endsWith('слово…'));
});

test('ответ модели: merge только на существующий пункт', () => {
  assert.deepEqual(parsePlanAnswer('{"action":"merge","item":3,"title":"Липкая шапка"}', {itemCount: 3}),
    {action:'merge', item:3, title:'Липкая шапка', why:''});
  assert.equal(parsePlanAnswer('{"action":"merge","item":9}', {itemCount: 3}), null);
  assert.equal(parsePlanAnswer('не json', {itemCount: 3}), null);
  const fresh = parsePlanAnswer('```json\n{"action":"new","title":"Своя иконка","detail":"На iPhone","screen":"tabel"}\n```', {itemCount: 0});
  assert.equal(fresh.action, 'new');
  assert.equal(fresh.title, 'Своя иконка');
});

test('статус пункта из статуса задачи', () => {
  assert.equal(planItemStatusFromTask('working'), 'working');
  assert.equal(planItemStatusFromTask('released'), 'done');
  assert.equal(planItemStatusFromTask('archived'), 'planned');
});
```

- [ ] **Step 2: Прогнать и увидеть падение**

Run: `cd server && node --test tests/bug-plan.test.mjs`
Expected: FAIL — модуля нет.

- [ ] **Step 3: Написать модуль**

Реализовать функции из Interfaces. `parsePlanAnswer` снимает ```-обёртку и берёт первый целый `{…}` тем же приёмом, что `parseAiAnswer` в `tools/bug-diagnose.mjs` (вынести общий помощник не нужно — копия намеренная, как в `bug-groups.mjs`). `planPrompt` перечисляет пункты строками `N. title — экран`, новый текст и найденные места; в конце — требование ответить строго JSON из договора.

- [ ] **Step 4: Прогнать тест**

Run: `cd server && node --test tests/bug-plan.test.mjs`
Expected: PASS.

- [ ] **Step 5: Внести в реестр**

`unitFiles` += `'bug-plan'`, `consumersByFile['bug-plan'] = []`; счётчик корней `138` → `139` с комментарием.

- [ ] **Step 6: Коммит**

```bash
git add server/src/bug-plan.mjs server/tests/bug-plan.test.mjs server/tests/db-test-manifest.mjs server/tests/db-test-discovery.test.mjs
git commit -m "feat(bug): чистые правила плана на будущее"
```

---

### Task 3: Вид «план» и операции плана в правилах

**Files:**
- Modify: `server/src/bug-rules.mjs`
- Test: `server/tests/bug-rules.test.mjs` (дополнить)

**Interfaces:**
- Produces: `KINDS` включает `'plan'`; `OPERATIONS` включает `'plan.start'` и `'plan.drop'`; `PLAN_ITEM_ID = /^plan_[a-f0-9]{32}$/`; `normalizeBugOperation` для этих двух типов требует `itemId` и не требует `reportId`.

- [ ] **Step 1: Дописать падающие тесты в `server/tests/bug-rules.test.mjs`**

```js
test('вид plan принимается, неизвестный вид — нет', () => {
  const bug = normalizeBugReport({reportId:'bug_'+'a'.repeat(32), kind:'plan', screen:'tabel', message:'Хочу липкую шапку'});
  assert.equal(bug.kind, 'plan');
  assert.throws(() => normalizeBugReport({reportId:'bug_'+'a'.repeat(32), kind:'plan2', screen:'tabel', message:'Хочу липкую шапку'}));
});

test('операции плана адресуются пунктом, а не жалобой', () => {
  const start = normalizeBugOperation({id:'op_1', type:'plan.start', itemId:'plan_'+'b'.repeat(32)});
  assert.equal(start.itemId, 'plan_'+'b'.repeat(32));
  assert.equal(start.reportId, undefined);
  assert.throws(() => normalizeBugOperation({id:'op_1', type:'plan.start', reportId:'bug_'+'a'.repeat(32)}));
  assert.throws(() => normalizeBugOperation({id:'op_1', type:'plan.drop', itemId:'plan_zzz'}));
});
```

- [ ] **Step 2: Прогнать и увидеть падение**

Run: `cd server && node --test tests/bug-rules.test.mjs`
Expected: FAIL — `plan` не в `KINDS`, операций нет.

- [ ] **Step 3: Правки `bug-rules.mjs`**

`KINDS` → `['complaint','error','plan']` с комментарием, что `plan` — не жалоба, а пожелание (договор `docs/bug-report-20261201.md`, раздел 9). `OPERATIONS` += `'plan.start'` («Приступить»: создать задачу из пункта) и `'plan.drop'` (убрать пункт с причиной). В `normalizeBugOperation` ввести `const planOp = type==='plan.start'||type==='plan.drop'`, для них требовать `itemId` по `PLAN_ITEM_ID`, `reportId` не требовать; `note` обязателен для `plan.drop`.

- [ ] **Step 4: Прогнать тест**

Run: `cd server && node --test tests/bug-rules.test.mjs`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add server/src/bug-rules.mjs server/tests/bug-rules.test.mjs
git commit -m "feat(bug): вид plan и операции пункта плана"
```

---

### Task 4: Хранилище плана и операция «Приступить»

**Files:**
- Modify: `server/src/bug-store.mjs`
- Modify: `tools/bug-work.mjs` (`pickReport`: `AND b.kind<>'plan'`), `tools/bug-diagnose.mjs` (выборка новых жалоб: `AND kind<>'plan'`)
- Test: `server/tests/bug-plan-db.test.mjs`, `tools/bug-plan.test.mjs` (проверка исходников на исключение плана)

**Interfaces:**
- Consumes: `planItemTitle`, `planSourcesEntry`, `planItemStatusFromTask` из Task 2; `plan.start`/`plan.drop` из Task 3.
- Produces:
  - `readPlan(pool, uid, query): {format:'samosval-bugs-plan',version:1,counts:{planned,working,done,dropped},items:Array<{item_id,number,title,detail,screen,status,task_report_id,task_number,task_status,sources,created_at,updated_at}>}`
  - `bugOperation` понимает `plan.start` (создаёт жалобу-задачу, ставит пункту `working`) и `plan.drop` (ставит `dropped`).
  - `submitBugReport` для `kind='plan'` ставит `plan_state='new'`.

- [ ] **Step 1: Написать падающий DB-тест**

`server/tests/bug-plan-db.test.mjs` (по образцу `bug-group-actions.test.mjs`: `pg.Pool` по `TEST_DATABASE_URL`, уборка в `finally`). Проверить три вещи:

```js
test('сообщение-план не попадает в список жалоб, а попадает в план', ...)
// submitBugReport(kind:'plan') → readBugReports() не содержит reportId; readPlan() — не содержит пункта (его создаёт служба)
test('plan.start создаёт одну задачу и связывает пункт', ...)
// вставить пункт, вызвать bugOperation({type:'plan.start',itemId}); повтор с тем же id → replayed:true, вторая жалоба не создана
test('план только копится: пункт и источники остаются', ...)
// readPlan после plan.drop: counts.dropped=1, пункт на месте
```

- [ ] **Step 2: Прогнать и увидеть падение**

Run: `cd server && TEST_DATABASE_URL=... node --test tests/bug-plan-db.test.mjs`
Expected: FAIL — `readPlan` не экспортируется.

- [ ] **Step 3: Правки `bug-store.mjs`**

1. В `submitBugReport` в INSERT добавить `plan_state` = `bug.kind==='plan'?'new':null` и `plan_item_id` = NULL.
2. В `readBugReports` во все выборки списка, счётчиков статусов, категорий, `totals`, `authors`, `fixers` добавить `AND kind<>'plan'` (в подзапросах — по алиасу строки), с комментарием «план — не жалоба».
3. В `tools/bug-work.mjs` (`pickReport`) и `tools/bug-diagnose.mjs` (выборка новых жалоб) добавить `AND kind<>'plan'`: иначе служба работы возьмёт пожелание как жалобу. В `tools/bug-plan.test.mjs` добавить проверку исходников: `assert.match(read('bug-work.mjs'), /kind<>'plan'/)` и то же для `bug-diagnose.mjs`.
3. Добавить `readPlan`: только администратор (как `readBugReports`); `REPEATABLE READ READ ONLY`; номера пунктов через `row_number() OVER (ORDER BY created_at,item_id)`; для пунктов с `task_report_id` подтянуть `number` и `status` задачи одним `LEFT JOIN`; `sources` отдать массивом как есть; сортировка: сначала `planned` и `working`, затем `done`, `dropped`.
4. В `bugOperation` до загрузки жалобы обработать `plan.start`/`plan.drop` (как ветку пачки): `FOR UPDATE` пункта, проверка статуса (`plan.start` только из `planned`, `plan.drop` из `planned`/`working`), создание жалобы с `report_id='bug_'+randomUUID().replaceAll('-','')`, `kind='complaint'`, `category='suggestion'`, `screen` пункта, `message` = `title` + `\n\n` + `detail` + `\n\nПросили: …`, `diagnosis` = `{plan:{item_id,number}}`, `status='new'`; `UPDATE bug_plan_items SET status='working',task_report_id=…`; строка в ленту `recordBugEvent` (`kind:'plan_start'`, заголовок «Взято в работу: <title>»). Ответ — квитанция `{outcome:'confirmed',operationId,result:{itemId,itemNumber,taskReportId,taskNumber,status}}`.

- [ ] **Step 4: Прогнать тест**

Run: `cd server && TEST_DATABASE_URL=... node --test tests/bug-plan-db.test.mjs`
Expected: PASS.

- [ ] **Step 5: Внести в реестр**

`dbFiles` += `'bug-plan-db'`, `consumersByFile['bug-plan-db'] = ['tests/bug-plan-db.test.mjs:db-env','tests/bug-plan-db.test.mjs:pg']`; счётчик `139` → `140`.

- [ ] **Step 6: Коммит**

```bash
git add server/src/bug-store.mjs server/tests/bug-plan-db.test.mjs server/tests/db-test-manifest.mjs server/tests/db-test-discovery.test.mjs
git commit -m "feat(bug): хранилище плана и кнопка «Приступить»"
```

---

### Task 5: Маршрут чтения плана

**Files:**
- Modify: `server/src/index.mjs` (рядом с `/api/v1/bugs/batches`)
- Test: `server/tests/bug-plan-db.test.mjs` (дополнить проверкой маршрута не нужно — маршрут проверяется живым прогоном в Task 10)

**Interfaces:**
- Consumes: `readPlan` из Task 4.
- Produces: `GET /api/v1/bugs/plan` → тело `readPlan`, ошибки как у соседних маршрутов (`401`, `403`, `400`).

- [ ] **Step 1: Добавить маршрут**

По образцу `/api/v1/bugs/batches`: проверка `verifyRequestUser`, вызов `readPlan(pool,uid,Object.fromEntries(requestUrl.searchParams))`, `catch` с теми же кодами и `serverError(pool,'bug-api',e,{route:path})`.

- [ ] **Step 2: Проверить синтаксис и импорт**

Run: `cd server && node --check src/index.mjs && node -e "import('./src/bug-store.mjs').then(m=>console.log(typeof m.readPlan))"`
Expected: `function`.

- [ ] **Step 3: Коммит**

```bash
git add server/src/index.mjs
git commit -m "feat(bug): маршрут чтения плана на будущее"
```

---

### Task 6: Служба плана и команды OpenCode

**Files:**
- Create: `tools/bug-plan.mjs`
- Create: `deploy/samosval-bug-plan.service`, `deploy/samosval-bug-plan.timer`
- Test: `tools/bug-plan.test.mjs`

**Interfaces:**
- Consumes: `parsePlanAnswer`, `planItemTitle`, `planSourcesEntry`, `planPrompt` из Task 2; `isNearDuplicate`, `normalizeText` из `tools/bug-groups.mjs`; подключение к базе как в `tools/bug-diagnose.mjs`.
- Produces: CLI `node tools/bug-plan.mjs [--once|--list|--start N|--report]`; функции `ingestReport(client, report, {items, ask})` и `mergeDecision(report, items, answer)` для тестов.

- [ ] **Step 1: Написать падающий unit-тест**

`tools/bug-plan.test.mjs` (без базы, `ask` подменяется):

```js
test('почти дословный повтор вливается без вопроса модели', ...)
// items=[{number:1,title:'Липкая шапка',sources:[{text:'Хочу липкую шапку в табеле'}]}], report.message тот же →
// решение {action:'merge',item:1}, ask не вызван
test('модель молчит — сообщение становится пунктом с текстом автора', ...)
// ask бросает → {action:'new', title: planItemTitle(message)}
test('пункт в работе не переписывается', ...)
// items=[{number:2,status:'working',...}] и модель говорит merge 2 → решение {action:'new', ..., near:2}
```

- [ ] **Step 2: Прогнать и увидеть падение**

Run: `node --test tools/bug-plan.test.mjs`
Expected: FAIL — модуля нет.

- [ ] **Step 3: Написать службу**

- Подключение к базе: скопировать помощник из `tools/bug-diagnose.mjs` (env контейнера через `docker inspect`, пароль не печатать).
- `--once`: выбрать до 5 сообщений `kind='plan' AND plan_state='new'` (с `FOR UPDATE SKIP LOCKED`), для каждого — `mergeDecision`; `merge` — `UPDATE bug_plan_items SET sources=sources||$3::jsonb, title=coalesce($4,title), updated_at=now()`; `new` — `INSERT INTO bug_plan_items` с `item_id='plan_'+randomUUID().replaceAll('-','')`; в обоих случаях `UPDATE bug_reports SET plan_state='merged', plan_item_id=…`.
- `ask(items, report)` — один вызов шлюза, `model:'oc-general'`, `temperature:0.2`, таймаут 30 с; при ошибке — `null` (тогда решение `new`).
- `--list`: печать `N. title — статус[, №task]` и `sources.length` сообщений; при `--list` база только читается.
- `--start N`: то же, что кнопка: вставить жалобу-задачу и связать пункт (вынести общий помощник `startItem(client, itemId, uid)` и вызывать его и из `bug-store.mjs` нельзя — разные модули; поэтому `--start` вызывает SQL-операцию напрямую тем же набором UPDATE, что и `plan.start`, с комментарием-ссылкой).
- `--report`: пересобрать `/home/iluxa/samosval-bugs/plan.md` (заголовок, пункты по порядку, у сделанных — дата).
- Заголовки журнала: `[чч:мм] …`, как в соседних службах.
- `deploy/*.service|timer` — копия `samosval-bug-slice.*` с заменой `ExecStart` на `bug-plan.mjs --once`, `OnUnitActiveSec=1min`.

- [ ] **Step 4: Прогнать тест**

Run: `node --test tools/bug-plan.test.mjs`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add tools/bug-plan.mjs tools/bug-plan.test.mjs deploy/samosval-bug-plan.service deploy/samosval-bug-plan.timer
git commit -m "feat(bug): служба плана на будущее и команды OpenCode"
```

---

### Task 7: Галочка в окне 🐞

**Files:**
- Modify: `working-test/source/features/bug-report.js` (`DIALOG_HTML`, `fitBody`, `sentText`, отправка)
- Test: `working-test/source/core/bug-report.test.mjs` (дополнить)

**Interfaces:**
- Produces: `DIALOG_HTML` содержит `data-bug-plan`; `fitBody` пропускает `kind:'plan'`; подтверждение — `План №N добавлен`.

- [ ] **Step 1: Дописать падающие проверки**

```js
test('в окне есть галочка «план на будущее»', () => {
  assert.match(reportSource, /data-bug-plan/);
  assert.match(reportSource, /Это не жалоба, а план на будущее/);
});
test('вид plan доходит до сервера', () => {
  const sandbox = loadModule(reportSource, {});
  const body = sandbox.fitBody({reportId:'bug_'+'a'.repeat(32), kind:'plan', screen:'tabel', message:'Хочу липкую шапку', expected:'', tech:{}});
  assert.equal(body.kind, 'plan');
});
```

- [ ] **Step 2: Прогнать и увидеть падение**

Run: `node --test working-test/source/core/bug-report.test.mjs`
Expected: FAIL.

- [ ] **Step 3: Правки окна**

- В `DIALOG_HTML` после поля ввода: `<label class="bug-report-tech"><input type="checkbox" data-bug-plan> Это не жалоба, а план на будущее</label>`.
- При переключении галочки: заголовок окна «💡 План на будущее», подсказка поля «Что хочу сделать и зачем»; обратно — «🐞 Сообщить об ошибке» и прежняя подсказка.
- `fitBody`: `kind: payload.kind === 'error' ? 'error' : payload.kind === 'plan' ? 'plan' : 'complaint'`.
- При отправке читать `dialog.querySelector('[data-bug-plan]').checked`; для плана не прикладывать `console`/`net` (пожелание не про сбой) — `tech` остаётся с версией и экраном.
- `sentText(result)`: если `kind==='plan'` → `План №N добавлен`, иначе как сейчас.
- Обновить договор в комментарии шапки файла (одна строка).

- [ ] **Step 4: Прогнать тест**

Run: `node --test working-test/source/core/bug-report.test.mjs`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add working-test/source/features/bug-report.js working-test/source/core/bug-report.test.mjs
git commit -m "feat(bug): галочка «план на будущее» в окне 🐞"
```

---

### Task 8: Карточка плана в админке

**Files:**
- Modify: `working-test/source/features/bug-report-admin.js`
- Modify: `working-test/source/styles/bug-report.css` (стили карточки и пунктов)
- Test: `working-test/source/core/bug-report.test.mjs` (дополнить)

**Interfaces:**
- Consumes: `GET /api/v1/bugs/plan`, `POST /api/v1/bugs/operations` с `{type:'plan.start',itemId}`.
- Produces: кнопка категории `data-bug-category="plan"`; вид `view='plan'`; функция `renderPlan(plan)`.

- [ ] **Step 1: Дописать падающие проверки**

```js
test('в админке есть отдельная категория «План на будущее»', () => {
  assert.match(adminSource, /data-bug-category="plan"/);
  assert.match(adminSource, /План на будущее/);
  assert.match(adminSource, /plan\.start/);
});
```

- [ ] **Step 2: Прогнать и увидеть падение**

Run: `node --test working-test/source/core/bug-report.test.mjs`
Expected: FAIL.

- [ ] **Step 3: Правки админки**

- В ряду категорий добавить кнопку «План на будущее · N» (`data-bug-category="plan"`); счётчик — из `counts` плана, который приходит вместе с `readPlan` (запрашивать при загрузке раздела вместе со списком).
- Нажатие: `view='plan'`, `GET /api/v1/bugs/plan`, `renderPlan`.
- `renderPlan`: заголовок «ПЛАН НА БУДУЩЕЕ», строка «всего N · в работе N · сделано N»; пункты `planned`/`working` по порядку: `1. <title>` + строка «экран · просили: имена · N сообщений»; у `working` — «в работе · №14» вместо кнопки; у `planned` — кнопка «Приступить»; разворот пункта по нажатию: `detail`, все `sources` (автор, дата, текст), ссылка «к задаче №14».
- «Приступить»: `POST /api/v1/bugs/operations` с `{id:'op_'+случайный, type:'plan.start', itemId}`; успех — перезагрузка плана и тост «Взято в работу: <title>».
- Ниже — свёрнутый блок «Сделано и убрано (N)»: пункты `done`/`dropped` серым, без кнопок.
- Стили: `.bug-plan-card`, `.bug-plan-item`, `.bug-plan-item.is-working`, `.bug-plan-done` — в стиле существующих карточек (`bug-report.css`), компактно, читаемо в тёмной теме.

- [ ] **Step 4: Прогнать тест**

Run: `node --test working-test/source/core/bug-report.test.mjs`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add working-test/source/features/bug-report-admin.js working-test/source/styles/bug-report.css working-test/source/core/bug-report.test.mjs
git commit -m "feat(bug): карточка «План на будущее» в админке"
```

---

### Task 9: Договор, память ошибок, журнал выпуска

**Files:**
- Modify: `docs/bug-report-20261201.md` (новый раздел 9 «План на будущее»)
- Modify: `docs/opyt-oshibok.md` (запись: новый вид `kind='plan'` исключён из всех выборок жалоб; миграция 052 требует записи в legacy-guards)
- Modify: `working-test/source/features/release-history.js` (первая запись — фактические изменения выпуска)

**Interfaces:** нет.

- [ ] **Step 1: Дописать договор**

Раздел 9: галочка, `kind='plan'`, `plan_state`, таблица `bug_plan_items`, поля `sources`, статусы, `plan.start`/`plan.drop`, `GET /api/v1/bugs/plan`, правило «план только копится», «идущий пункт не переписывается».

- [ ] **Step 2: Дописать опыт ошибок**

Симптом → причина → что делать для двух ловушек: (1) новый `kind` обязан быть исключён из списка, счётчиков, `bug-work.pickReport` и `bug-diagnose`; (2) новая миграция без записи в `legacy-guards.mjs` роняет прогон изолированной базы.

- [ ] **Step 3: Запись в истории выпуска**

Первая запись `release-history.js` — версия из `node tools/team-board.mjs version --chat "..."`, текст: «План на будущее: галочка в окне 🐞, один растущий список пожеланий, карточка в админке и кнопка «Приступить»».

- [ ] **Step 4: Коммит**

```bash
git add docs/bug-report-20261201.md docs/opyt-oshibok.md working-test/source/features/release-history.js
git commit -m "docs: договор и опыт плана на будущее"
```

---

### Task 10: Проверки в браузере и сборка канала

**Files:**
- Create: `tests/global/bug-plan-browser.py`
- Modify: `working-test/source/features/working-test-release.js`, `working-test/source/shell.html` (номер версии — при выпуске)

**Interfaces:** нет.

- [ ] **Step 1: Написать браузерный прогон**

По образцу `tests/global/bug-report-browser.py`: локальный http-сервер на собранной странице канала, Chromium 393×852, сеть подменена (`/api/v1/bugs/plan` отдаёт два пункта, `/api/v1/bugs/operations` — успех). Проверить: галочка видна в окне 🐞; с галочкой заголовок меняется на «План на будущее»; отправка уходит с `kind:'plan'`; в админке кнопка «План на будущее» открывает карточку, пункты идут `1.`, `2.`; «Приступить» шлёт `plan.start`; 0 `pageerror` и 0 ошибок загрузки модулей. Снимки — в `/tmp/opencode/shots`.

- [ ] **Step 2: Собрать канал и прогнать**

Run: `node tools/build-working-test.py` (или штатная команда сборки из `docs/runbook.md`), затем `python3 tests/global/bug-plan-browser.py`
Expected: PASS, 0 ошибок консоли.

- [ ] **Step 3: Прогнать обязательные проверки**

Run: `node --test tests/tabel-v2/*.test.mjs`, `node --test server/tests/bug-*.test.mjs tools/bug-plan.test.mjs`, `python3 tools/verify-working-test.py`
Expected: всё зелёное.

- [ ] **Step 4: Коммит**

```bash
git add tests/global/bug-plan-browser.py working-test/build working-test/build-manifest.json index-working-test.html sw-working-test.js version.json
git commit -m "test(bug): браузерная проверка плана на будущее"
```
