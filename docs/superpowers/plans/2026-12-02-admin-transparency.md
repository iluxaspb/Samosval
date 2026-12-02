# Прозрачная админка жалоб — план реализации

> **Для агентов:** ОБЯЗАТЕЛЬНЫЙ ПОД-НАВЫК: используй `subagent-driven-development` (рекомендуется) или `executing-plans`, чтобы выполнять этот план задача за задачей. Шаги отмечаются галочками (`- [ ]`).

**Цель:** в админке жалоб видно каждый шаг работы, честное состояние выпуска и полная лента событий — без захода в OpenCode.

**Архитектура:** новая таблица `bug_events` — единая лента жизни жалобы. Сервер пишет в неё события при каждой операции, служба `tools/bug-work.mjs` — при старте, смене шага, завершении, сбое и на всех стадиях выпуска. Шаг работы определяется по вызовам инструментов в сообщениях сессии OpenCode (агента просить ни о чём не нужно). Админка показывает полоску шагов, живую строку и блок выпуска, плюс отдельный экран «Ход работы», и обновляется опросом раз в 5 секунд.

**Стек:** Node.js ESM, PostgreSQL, vanilla JS (модульная сборка `tools/build-working-test.py`), Playwright для браузерных проверок.

**Проект:** `docs/superpowers/specs/2026-12-02-admin-transparency-design.md`

## Общие ограничения

- Только тестовый канал. Production (`samosval-api-prod`, 18092) и рабочая база не трогаются.
- Node на хосте v18.19.1; для тестов использовать `/tmp/opencode/node-v22.20.0-linux-x64/bin/node`.
- Тестовая база: `docker exec samosval-postgres-ubuntu psql -U samosval_test -d samosval_test_clean`.
- Все новые тексты — по-русски, коротко, без технического жаргона.
- Админка — только для роли `admin`; обычный пользователь не видит ни ленты, ни шагов.
- Лента хранится 30 дней.
- Внутренний лог агента (рассуждения, тексты команд) в админку не попадает.
- Секреты (пароль OpenCode, доступ к базе) не пишутся в файлы, логи и коммиты.

## Что проверять особенно внимательно

1. **Нажали «Выпустить», а публикации ещё не было** — карточка обязана показывать «запрошен / ждёт / выпускается», а не «выпущено».
2. **Две жалобы выпущены подряд** — вторая не должна запускать вторую публикацию того же кода с новым номером версии.
3. **Жалоба удалена из архива через 7 дней** — её события в ленте остаются с номером и текстом, без «№ —».
4. **Сессия агента упала или её прервали** — в ленте причина по-русски, а не пустая карточка.
5. **Вкладка админки открыта, но пользователь ушёл** — опрос прекращается (проверяется `document.hidden`), батарея и трафик не тратятся.

---

### Задача 1: Таблица событий и заполнение задним числом

**Файлы:**
- Создать: `server/sql/042_bug_events.sql`
- Создать: `server/tests/bug-events-schema.test.mjs`

**Интерфейсы:**
- Создаёт: таблицу `bug_events` с колонками `id, workspace_id, report_id, report_number, report_title, kind, stage, title, detail, actor_uid, actor_name, created_at`.

- [ ] **Шаг 1: Написать падающий тест схемы**

`server/tests/bug-events-schema.test.mjs` (по образцу `server/tests/notification-store.test.mjs`: пропуск без `TEST_DATABASE_URL`):

```js
import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import pg from 'pg';
test('bug_events: таблица, индексы и заполнение задним числом',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});
 try{
  const cols=(await pool.query("SELECT column_name,data_type,is_nullable FROM information_schema.columns WHERE table_name='bug_events' ORDER BY ordinal_position")).rows;
  assert.deepEqual(cols.map(c=>c.column_name),['id','workspace_id','report_id','report_number','report_title','kind','stage','title','detail','actor_uid','actor_name','created_at']);
  const idx=(await pool.query("SELECT indexname FROM pg_indexes WHERE tablename='bug_events' ORDER BY indexname")).rows.map(r=>r.indexname);
  assert.ok(idx.includes('bug_events_report'));
  assert.ok(idx.includes('bug_events_time'));
 }finally{await pool.end();}
});
```

- [ ] **Шаг 2: Прогнать тест, убедиться что падает**

Run: `TEST_DATABASE_URL=... /tmp/opencode/node-v22.20.0-linux-x64/bin/node --test server/tests/bug-events-schema.test.mjs`
Ожидается: FAIL — таблицы нет.

- [ ] **Шаг 3: Написать миграцию**

`server/sql/042_bug_events.sql`: `CREATE TABLE IF NOT EXISTS bug_events (...)` с колонками из Интерфейсов, `id bigserial PRIMARY KEY`, `created_at timestamptz NOT NULL DEFAULT now()`; два индекса — `bug_events_report (workspace_id, report_id, created_at DESC)` и `bug_events_time (workspace_id, created_at DESC)`. Затем `INSERT … SELECT` по одной строке `created` на каждую существующую жалобу (`kind='created'`, `report_number` из окна `row_number() OVER (ORDER BY created_at, report_id)`, `report_title = left(message, 60)`, `title = 'Пришла жалоба №' || number`, `actor_name = author_name`) и по строке о последнем решении для жалоб с `decision->>'type' IS NOT NULL`. Миграция должна быть повторно применимой: `ON CONFLICT DO NOTHING` не годится (нет уникального ключа) — вместо этого заполнение оборачивается в `WHERE NOT EXISTS (SELECT 1 FROM bug_events)`.

- [ ] **Шаг 4: Применить миграцию к тестовой базе и прогнать тест**

Run: `docker exec -i samosval-postgres-ubuntu psql -U samosval_test -d samosval_test_clean < server/sql/042_bug_events.sql`
Затем: `TEST_DATABASE_URL=... node --test server/tests/bug-events-schema.test.mjs`
Ожидается: PASS.

- [ ] **Шаг 5: Проверить заполнение вручную**

Run: `docker exec samosval-postgres-ubuntu psql -U samosval_test -d samosval_test_clean -c "SELECT kind, report_number, title FROM bug_events ORDER BY id"`
Ожидается: по строке на каждую из существующих жалоб, номера 1..N без пропусков.

- [ ] **Шаг 6: Коммит**

```bash
git add server/sql/042_bug_events.sql server/tests/bug-events-schema.test.mjs
git commit -m "Жалобы: лента событий — таблица и заполнение задним числом"
```

---

### Задача 2: Модуль событий на сервере

**Файлы:**
- Создать: `server/src/bug-events.mjs`
- Создать: `server/tests/bug-events.test.mjs`
- Изменить: `server/tests/db-test-manifest.mjs` (добавить `'bug-events'` в `dbFiles`)

**Интерфейсы:**
- Производит:
  - `export async function recordBugEvent(client, {workspaceId, reportId, reportNumber, reportTitle, kind, stage, title, detail, actorUid, actorName})` → `Promise<void>`. Работает внутри уже открытой транзакции вызывающего, сам `COMMIT` не делает.
  - `export async function readBugEvents(pool, uid, query)` → `Promise<{format:'samosval-bug-events', version:1, events:Array<{id:number, reportId:string|null, reportNumber:number|null, reportTitle:string|null, kind:string, stage:string|null, title:string, detail:string|null, actorName:string|null, at:number}>}>`. `query` — `{report?, since?, limit?, kind?}`. Только роль `admin`, иначе `fail('forbidden',403)`.
  - `export const EVENT_KINDS` — массив допустимых `kind`.
- Потребляет: `fail` из `./tabel-access.mjs`, таблицу `bug_events` (задача 1).

- [ ] **Шаг 1: Написать падающий тест**

`server/tests/bug-events.test.mjs` — два теста:

```js
test('readBugEvents: неизвестный kind и отрицательный limit отклоняются', async () => {
  await assert.rejects(readBugEvents(pool, adminUid, {kind:'nonsense'}), {status:400});
  await assert.rejects(readBugEvents(pool, adminUid, {limit:'-5'}), {status:400});
});
test('readBugEvents: обычный пользователь не видит ленту', async () => {
  await assert.rejects(readBugEvents(pool, viewerUid, {}), {status:403});
});
```

и один тест на запись и чтение в тестовой базе (`skip:!process.env.TEST_DATABASE_URL`): записать три события в транзакции (`created`, `stage`, `released`), прочитать с `{report: reportId}`, убедиться что порядок — от нового к старому, `at` — число (миллисекунды), а событие другого workspace не попадает в выборку.

- [ ] **Шаг 2: Прогнать тест, убедиться что падает**

Run: `node --test server/tests/bug-events.test.mjs`
Ожидается: FAIL — модуля нет.

- [ ] **Шаг 3: Написать `server/src/bug-events.mjs`**

`EVENT_KINDS = ['created','checked','analyze','analysis','launch','stage','ready','rework','release_requested','release_waiting','release_building','released','release_failed','failed','archived','restored']`. `recordBugEvent` — один `INSERT` без проверки прав (вызывается из уже проверенных мест). `readBugEvents` — `BEGIN … READ ONLY`, профиль через `app_users`, проверка `role==='admin'`, разбор `query` (неизвестный `kind` → `fail('invalid-bug-query',400)`, `limit` по умолчанию 50, максимум 200), выборка с `WHERE workspace_id=$1` и необязательными `report_id=$2`, `created_at > $3`, `kind=$4`, `ORDER BY created_at DESC, id DESC`.

- [ ] **Шаг 4: Прогнать тесты**

Run: `TEST_DATABASE_URL=... node --test server/tests/bug-events.test.mjs`
Ожидается: PASS.

- [ ] **Шаг 5: Добавить файл в манифест БД-тестов и прогнать манифест**

Run: `node --test server/tests/db-test-manifest.test.mjs`
Ожидается: PASS.

- [ ] **Шаг 6: Коммит**

```bash
git add server/src/bug-events.mjs server/tests/bug-events.test.mjs server/tests/db-test-manifest.mjs
git commit -m "Жалобы: модуль ленты событий — запись и чтение только для админа"
```

---

### Задача 3: События из операций и честный `publish` в API

**Файлы:**
- Изменить: `server/src/bug-store.mjs` (`reportRow`, `bugOperation`, `readBugReports`)
- Изменить: `server/src/index.mjs` (новый маршрут `/api/v1/bugs/events`)
- Изменить: `server/tests/bug-rules.test.mjs` (или новый `server/tests/bug-store-events.test.mjs`)

**Интерфейсы:**
- Потребляет: `recordBugEvent`, `readBugEvents` из задачи 2.
- Производит:
  - в ответе `/api/v1/bugs` у каждой жалобы появляется `publish`: `{state:'none'|'requested'|'waiting'|'building'|'done'|'failed', version:string|null, build:string|null, reason:string|null, at:number|null}`;
  - `GET /api/v1/bugs/events?report=&since=&kind=&limit=` → ответ `readBugEvents`.

- [ ] **Шаг 1: Написать падающий тест на `publish`**

В `server/tests/bug-store-events.test.mjs` (юнит, без базы): функция `publishState(decision)` экспортируется из `bug-store.mjs` и проверяется на пяти входах:

```js
assert.deepEqual(publishState(null), {state:'none',version:null,build:null,reason:null,at:null});
assert.equal(publishState({publish:{requested:true,done:false}}).state, 'requested');
assert.equal(publishState({publish:{requested:true,done:false,state:'waiting',reason:'№2'}}).state, 'waiting');
assert.equal(publishState({publish:{requested:true,done:true,version:'1.17.14',build:'abc'}}).state, 'done');
assert.equal(publishState({publish:{requested:true,done:false,state:'failed',reason:'проверка красная'}}).state, 'failed');
```

- [ ] **Шаг 2: Прогнать, убедиться что падает**

Run: `node --test server/tests/bug-store-events.test.mjs`
Ожидается: FAIL — `publishState` не экспортирован.

- [ ] **Шаг 3: Реализовать `publishState` и подключить к `reportRow`**

`export function publishState(decision)` в `bug-store.mjs`: `done:true` → `done`; иначе `state` из `decision.publish.state`, по умолчанию `requested`; `version`, `build`, `reason`, `at` — из `decision.publish`, отсутствующие → `null`. В `reportRow` добавить `publish:publishState(row.decision)`.

- [ ] **Шаг 4: Прогнать тест**

Run: `node --test server/tests/bug-store-events.test.mjs`
Ожидается: PASS.

- [ ] **Шаг 5: Написать падающий тест на событие из операции**

В том же файле, тест с `skip:!process.env.TEST_DATABASE_URL`: после `bugOperation(pool, adminUid, {id:'op1', type:'bug.launch', reportId})` в `bug_events` есть строка `kind='launch'`, `report_number` равен номеру жалобы, `actor_uid=adminUid`.

- [ ] **Шаг 6: Прогнать, убедиться что падает**

Run: `TEST_DATABASE_URL=... node --test server/tests/bug-store-events.test.mjs`
Ожидается: FAIL — события не пишутся.

- [ ] **Шаг 7: Писать события в каждой ветке `bugOperation`**

В `bug-store.mjs` после успешного `UPDATE` в каждой ветке — вызов `recordBugEvent(client, …)` в той же транзакции:

| Ветка | kind | title |
|---|---|---|
| `bug.analyze` | `analyze` | `Владелец отправил на анализ` |
| `bug.launch` | `launch` | `Владелец запустил работу` |
| `bug.rework` | `rework` | `Возвращено на доработку` + `detail=op.note` |
| `bug.release` | `release_requested` | `Выпуск запрошен` |
| `bug.done` | `archived` | `В архив: сделано` |
| `bug.reject` | `archived` | `В архив: отклонено` |
| `bug.duplicate` | `archived` | `В архив: дубль №N` |
| `bug.restore` | `restored` | `Возвращено из архива` |
| `bug.rescore` | — (без события) | — |

В `bug.release` дополнительно: `decision.publish = {requested:true, done:false, state:'requested', at:nowIso}`.

- [ ] **Шаг 8: Прогнать тесты**

Run: `TEST_DATABASE_URL=... node --test server/tests/bug-store-events.test.mjs`
Ожидается: PASS.

- [ ] **Шаг 9: Подключить маршрут**

В `server/src/index.mjs` рядом с `/api/v1/bugs/operations` добавить `if(path==='/api/v1/bugs/events'&&req.method==='GET')` — `verifyRequestUser`, `readBugEvents(pool,uid,Object.fromEntries(requestUrl.searchParams))`, ошибки так же, как у соседних маршрутов (`[400,403,409,413,429]` → код, иначе 500 и лог `[bug-api] events failed`).

- [ ] **Шаг 10: Прогнать роутерные тесты**

Run: `TEST_DATABASE_URL=... node --test server/tests/v2-router.test.mjs`
Ожидается: PASS (регрессий нет).

- [ ] **Шаг 11: Коммит**

```bash
git add server/src/bug-store.mjs server/src/index.mjs server/tests/bug-store-events.test.mjs
git commit -m "Жалобы: события при каждой операции и честное состояние выпуска в API"
```

---

### Задача 4: Шаги работы и события из службы

**Файлы:**
- Создать: `tools/bug-stages.mjs`
- Создать: `tools/bug-stages.test.mjs`
- Изменить: `tools/bug-work.mjs`
- Изменить: `tools/bug-work.test.mjs`

**Интерфейсы:**
- Производит:
  - `export const STAGES` — `[{key:'explore',label:'разбор'},{key:'edit',label:'правка'},{key:'tests',label:'тесты'},{key:'build',label:'сборка'},{key:'verify',label:'проверка'},{key:'publish',label:'публикация'}]`;
  - `export function stageFromTool(tool)` → `key|null` — по одному элементу `{type:'tool', name, state:{input}}`;
  - `export function detectStage(messages, previous)` → `key|null` — максимальный по порядку `STAGES` среди всех инструментов, но не меньше `previous` (шаг только вперёд);
  - `export function publishEvent(report, kind, extra)` → `{kind, title, detail}` — тексты событий для службы.
- Потребляет: `recordBugEvent` (задача 2), `publishState` (задача 3).

- [ ] **Шаг 1: Написать падающие тесты шагов**

`tools/bug-stages.test.mjs`:

```js
test('shell с node --test — это шаг «тесты»', () => {
  assert.equal(stageFromTool({type:'tool',name:'shell',state:{input:{command:'node --test tests/tabel-v2/*.test.mjs'}}}), 'tests');
});
test('shell с build-working-test.py — «сборка», с verify-working-test.py — «проверка»', () => {
  assert.equal(stageFromTool({type:'tool',name:'shell',state:{input:{command:'python3 tools/build-working-test.py'}}}), 'build');
  assert.equal(stageFromTool({type:'tool',name:'shell',state:{input:{command:'python3 tools/verify-working-test.py'}}}), 'verify');
});
test('edit/write — «правка», read/grep/glob — «разбор»', () => {
  assert.equal(stageFromTool({type:'tool',name:'edit',state:{input:{filePath:'a.js'}}}), 'edit');
  assert.equal(stageFromTool({type:'tool',name:'grep',state:{input:{pattern:'x'}}}), 'explore');
});
test('шаг только вперёд: правка после проверки не откатывает полоску', () => {
  const messages = [{content:[{type:'tool',name:'shell',state:{input:{command:'python3 tools/verify-working-test.py'}}},{type:'tool',name:'edit',state:{input:{}}}]}];
  assert.equal(detectStage(messages, 'verify'), 'verify');
});
test('без инструментов шаг остаётся прежним', () => {
  assert.equal(detectStage([{content:[{type:'text',text:'думаю'}]}], 'edit'), 'edit');
});
```

- [ ] **Шаг 2: Прогнать, убедиться что падает**

Run: `/tmp/opencode/node-v22.20.0-linux-x64/bin/node --test tools/bug-stages.test.mjs`
Ожидается: FAIL — модуля нет.

- [ ] **Шаг 3: Реализовать `tools/bug-stages.mjs`**

`stageFromTool`: для `shell`/`bash` смотреть `state.input.command` — `build-working-test.py` → `build`, `verify-working-test.py` → `verify`, `--test` → `tests`, `git commit`/`git push` → `publish`, иначе `null`. Для `edit`/`write`/`patch` → `edit`. Для `read`/`grep`/`glob`/`list` → `explore`. Остальное → `null`. `detectStage`: пройти все `content`, собрать ключи, взять максимальный индекс в `STAGES`, сравнить с индексом `previous`, вернуть больший.

- [ ] **Шаг 4: Прогнать тесты**

Run: `node --test tools/bug-stages.test.mjs`
Ожидается: PASS.

- [ ] **Шаг 5: Написать падающий тест на тексты событий**

В `tools/bug-stages.test.mjs`:

```js
test('событие выпуска: успех несёт версию и сборку, сбой — причину', () => {
  const ok = publishEvent({number:4}, 'released', {version:'1.17.14', build:'abc123'});
  assert.equal(ok.title, 'Выпущено: №4');
  assert.match(ok.detail, /1\.17\.14/);
  const bad = publishEvent({number:4}, 'release_failed', {reason:'проверка красная'});
  assert.equal(bad.title, 'Выпуск не удался: №4');
  assert.equal(bad.detail, 'проверка красная');
});
```

- [ ] **Шаг 6: Реализовать `publishEvent` и прогнать**

Run: `node --test tools/bug-stages.test.mjs`
Ожидается: PASS.

- [ ] **Шаг 7: Писать события из `bug-work.mjs`**

- `startWork` после успешного `UPDATE` (status running): событие `launch` (работа) или `analyze` (разбор) или `release_building` (выпуск), `title` вида `Взял в работу №4` / `Разбираю жалобу №4` / `Собираю выпуск`.
- `pollRunning`: при смене шага (`detectStage` по сообщениям сессии, читаются тем же запросом, что и `lastAnswer`) — событие `stage` с `stage` и `title` «Шаг: тесты»; событие пишется только при изменении, текущий шаг хранится в `bug_reports.work_stage` (новая колонка, миграция `043_bug_work_stage.sql`, `text`).
- `finishWork` для `work`: `ready`; для `analysis`: `analysis`; для `publish`: `released` с версией и сборкой.
- при `work_state='failed'` (все три места, где он ставится): событие `failed` с причиной.
- `stopArchived`: событие `archived` не нужно (его пишет сервер) — только остановка сессии.

- [ ] **Шаг 8: Честный выпуск — ждать, обгонять, закрывать всё готовое**

- В `runOnce` блок выпуска перенести **выше** разбора и работы: сначала `pickReport(['released'])`, потом `analysis`, потом `working`.
- Перед проверкой «busy»: если в очереди есть выпуск, а идёт сессия по жалобе №N — записать `release_waiting` с `detail='№N'` и `state:'waiting'` в `decision.publish`, но не чаще одного раза в 10 минут (сравнивать с `decision.publish.at`).
- При старте сессии публикации: `state:'building'`.
- После успеха (`finishWork`, `kind==='publish'`): всем жалобам со `status='ready'` и `work_state='done'` в этом workspace поставить `status='released'`, `decision.publish={requested:true,done:true,version,build,at,state:'done'}` и событие `released` на каждую.
- Если публикация упала: `state:'failed'`, `reason` в `decision.publish`, событие `release_failed`.

- [ ] **Шаг 9: Чистка ленты старше 30 дней**

В `purgeArchive` (там же, где удаляются жалобы из архива) добавить `DELETE FROM bug_events WHERE workspace_id=$1 AND created_at < now() - interval '30 days'`. Тест в `tools/bug-work.test.mjs`: на фейковом пуле проверить, что запрос удаления выполняется в каждом проходе и содержит `interval '30 days'`.

- [ ] **Шаг 10: Прогнать тесты службы**

Run: `node --test tools/bug-work.test.mjs tools/bug-stages.test.mjs`
Ожидается: PASS, включая новые тесты на приоритет выпуска, на «все готовые закрываются» (на фейковом пуле с записью запросов) и на чистку ленты.

- [ ] **Шаг 11: Коммит**

```bash
git add tools/bug-stages.mjs tools/bug-stages.test.mjs tools/bug-work.mjs tools/bug-work.test.mjs server/sql/043_bug_work_stage.sql
git commit -m "Жалобы: служба пишет шаги и события, выпуск обгоняет очередь и закрывает всё готовое"
```

---

### Задача 5: Админка — шаги, выпуск, лента

**Файлы:**
- Изменить: `working-test/source/features/bug-report-admin.js`
- Изменить: `working-test/source/features/bug-report-admin.css` (или файл стилей админки жалоб, если он отдельный)
- Создать: `working-test/source/features/bug-events-view.js`

**Интерфейсы:**
- Потребляет: `report.publish` и `report.work_stage` из API (задача 3), `GET /api/v1/bugs/events` (задача 3).
- Производит: `window.SamosvalBugEvents = {mount(container, api)}` — экран «Ход работы».

- [ ] **Шаг 1: Написать падающий браузерный тест**

`tests/global/bug-admin-transparency-browser.py` (по образцу `tests/global/tabel-status-alert-browser.py`, порт 0, 393×852): подменить ответ `/api/v1/bugs` на фикстуру с жалобой, у которой `publish.state='waiting'`, `publish.reason='№2'`, `work_stage='tests'`, и проверить:
- в карточке есть текст `Ждёт: №2` и НЕТ текста `выпущено` в прошедшем времени;
- полоска шагов содержит `тесты` как текущий шаг;
- экран «Ход работы» открывается и показывает три события из фикстуры `/api/v1/bugs/events`;
- `pageerror` нет.

- [ ] **Шаг 2: Прогнать, убедиться что падает**

Run: `python3 tests/global/bug-admin-transparency-browser.py`
Ожидается: FAIL — элементов нет.

- [ ] **Шаг 3: Полоска шагов и живая строка**

В `bug-report-admin.js`: функция `workStepsHtml(report)` — `['explore','edit','tests','build','verify','publish']` с русскими подписями, пройденные — `✓`, текущий — `●`, будущие — `○`; функция `publishHtml(report)` — по `report.publish.state`: `requested` → `Выпуск запрошен · в очереди`, `waiting` → `Выпуск ждёт: идёт работа по №{reason}`, `building` → `Выпускается · {version}`, `done` → `Выпущено {version} · сборка {build}`, `failed` → `Выпуск не удался: {reason}` плюс кнопка `Повторить выпуск` (отправляет `bug.release` повторно, если статус `released`). Вставить оба блока в карточку выше кандидата.

- [ ] **Шаг 4: Экран «Ход работы»**

`bug-events-view.js`: кнопка `Ход работы` рядом с фильтрами, открывает панель со списком событий (время `ЧЧ:ММ`, заголовок, подробность), фильтры `все / только выпуски / только ошибки`, кнопка `Назад`. Данные — `GET /api/v1/bugs/events?limit=100`.

- [ ] **Шаг 5: Автообновление**

В `bug-report-admin.js`: пока вкладка видима и открыт раздел жалоб — `setInterval` 5 секунд на перезагрузку списка; `document.hidden` → пропуск; `visibilitychange` → немедленная загрузка при возврате; ошибка сети — тихая пометка `нет связи`, без всплывающих окон.

- [ ] **Шаг 6: Собрать и прогнать браузерный тест**

Run: `python3 tools/build-working-test.py && python3 tests/global/bug-admin-transparency-browser.py`
Ожидается: PASS, `pageerror` нет.

- [ ] **Шаг 7: Прогнать существующие браузерные тесты жалоб**

Run: `python3 tests/global/bug-report-browser.py` и `python3 tests/tabel-v2/bug-report-fab-tabel-browser.py`
Ожидается: ИТОГ OK в обоих.

- [ ] **Шаг 8: Коммит**

```bash
git add working-test/source/features/bug-report-admin.js working-test/source/features/bug-events-view.js working-test/source/features/bug-report-admin.css tests/global/bug-admin-transparency-browser.py
git commit -m "Админка жалоб: шаги работы, честный выпуск и лента событий"
```

---

### Задача 6: Общая проверка и выпуск

**Файлы:**
- Изменить: `working-test/source/features/release-history.js` (запись о выпуске)
- Изменить: `docs/opyt-oshibok.md` (урок)

- [ ] **Шаг 1: Прогнать все юнит-тесты**

Run: `node --test server/tests/*.test.mjs tools/*.test.mjs tests/tabel-v2/*.test.mjs`
Ожидается: зелёные, кроме известных предсуществующих красных (2 harness/runner, 2 watch `crypto is not defined`).

- [ ] **Шаг 2: Прогнать общую проверку сборки**

Run: `SAMOSVAL_NODE_BIN=/tmp/opencode/node-v22.20.0-linux-x64/bin/node python3 tools/verify-working-test.py`
Ожидается: `ИТОГ: УСПЕШНО`.

- [ ] **Шаг 3: Записать выпуск в историю**

В `release-history.js` первой записью — новый номер версии и три пункта: «в админке жалоб видно, на каком шаге работа и что делает агент прямо сейчас», «выпуск честно показывает: запрошен, ждёт, выпускается, выпущено с версией и сборкой», «отдельный экран „Ход работы“ — лента всех событий».

- [ ] **Шаг 4: Живой прогон**

Запустить работу по тестовой жалобе, дождаться `ready`, нажать «Выпустить» и убедиться, что в админке по шагам видно: `запрошен` → `выпускается` → `выпущено <версия> · <сборка>`, а в ленте — все события.

- [ ] **Шаг 5: Коммит и выпуск**

```bash
git add working-test/source/features/release-history.js docs/opyt-oshibok.md
git commit -m "1.17.14: прозрачная админка жалоб — шаги, честный выпуск, лента"
```
Дальше — штатная процедура выпуска тестового канала (`docs/bug-report-20261201.md`, раздел 4).
