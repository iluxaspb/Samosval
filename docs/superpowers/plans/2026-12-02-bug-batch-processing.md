# Пачечная обработка жалоб — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Перестроить обработку жалоб из «по одной» в пачечную: непрерывный разбор, срез в итерации раз в 15 минут, параллельные агенты в изолированных worktree, общая интеграция и прозрачная лента итераций в админке.

**Architecture:** К существующим `tools/bug-diagnose.mjs` (разбор) и `tools/bug-work.mjs` (одиночная сессия) добавляется новый модуль `tools/bug-batch.mjs` — срез, диспетчер, интегратор. Новая таблица `bug_batches` фиксирует итерации; `bug_reports.batch_id` привязывает жалобу к итерации. Админка читает итерации через новый `readBatches` и рисует ленту поверх списка жалоб.

**Tech Stack:** Node.js (ESM), PostgreSQL, systemd-таймеры, существующие `tools/*.mjs`, `server/src/*.mjs`, `working-test/source/features/bug-report-admin.js`.

**Spec:** `docs/superpowers/specs/2026-12-02-bug-batch-processing-design.md` (сейчас лежит в `/home/iluxa/.opencode/plan/2026-12-02-bug-batch-processing-design.md`, переносится в репозиторий задачей 0).

## Global Constraints

- Тестовый канал `working-test`; production и рабочая БД не трогаются. Миграции разрешены только в БД `samosval_test` и `samosval_test_clean` (guard как в 047).
- Срез: интервал 15 минут (`OnUnitActiveSec=15min`). Окно отмены: 3 минуты (`cancel_until = sliced_at + 3min`). Критичные (`category='critical'`) — вне окна.
- Потолок параллельных агентов: 3 (`AGENT_CAP`).
- Один агент = один worktree = ветка `bug/<номер итерации>/<id задачи>`.
- Аренда файлов: две задачи одной итерации не имеют общих путей в `diagnosis.files`; пересечение → слияние задач либо последовательный запуск.
- Интеграция строго последовательная: после каждого влития — `node --test tools/*.test.mjs tests/tabel-v2/*.test.mjs working-test/**/*.test.mjs` и `python3 tools/verify-working-test.py`.
- Все подписи в админке — по-русски. Секреты (пароль OpenCode, пароль БД) в чат/лог/коммиты не писать.
- Новая таблица `bug_batches` не должна менять существующие запросы к `bug_reports` (новая колонка nullable, старые жалобы — `batch_id IS NULL`).
- Node для прогонов тестов: `/tmp/opencode/node-v22.20.0-linux-x64/bin/node`; службы systemd и контейнер — на своём node.

## Review Focus

1. **Две задачи одной итерации трогают один файл.** Аренда файлов обязана отсекать пересечение `diagnosis.files`; иначе два агента сломают сборку. → тест в задаче 4.
2. **Жалоба пришла между срезом и запуском.** Должна уйти в следующую итерацию, а не потеряться и не влезть в уже отрезанную. → тест в задаче 2.
3. **Критичная жалоба в момент открытого окна отмены.** Обязана уйти в работу сразу, не дожидаясь окна и не ждя следующего среза. → тест в задаче 2.
4. **Срез при пустом накопителе.** Не должен создавать пустую итерацию (report_count=0) и не должен забирать архивные/ещё-не-проверенные. → тест в задаче 2.
5. **Агент упал посреди worktree.** Жалоба не должна молча потеряться: задача помечается «не влилась»/сбой, ветка откатывается, жалоба видна в ленте итерации. → тест в задаче 5.

---

### Task 0: Перенос дизайн-дока и заготовка плана в репозиторий

**Files:**
- Create: `docs/superpowers/specs/2026-12-02-bug-batch-processing-design.md`
- Create: `docs/superpowers/plans/2026-12-02-bug-batch-processing.md`

**Interfaces:**
- Produces: файлы-источники, на которые ссылаются все задачи (путь к спеце).

- [ ] **Step 1: Скопировать дизайн-док**

```bash
cp /home/iluxa/.opencode/plan/2026-12-02-bug-batch-processing-design.md \
   docs/superpowers/specs/2026-12-02-bug-batch-processing-design.md
cp /home/iluxa/.opencode/plan/2026-12-02-bug-batch-processing.md \
   docs/superpowers/plans/2026-12-02-bug-batch-processing.md
```

- [ ] **Step 2: Проверить, что файлы на месте**

Run: `ls docs/superpowers/specs/2026-12-02-bug-batch-processing-design.md docs/superpowers/plans/2026-12-02-bug-batch-processing.md`
Expected: оба пути существуют.

- [ ] **Step 3: Commit**

```bash
git add docs/superpowers/specs/2026-12-02-bug-batch-processing-design.md docs/superpowers/plans/2026-12-02-bug-batch-processing.md
git commit -m "docs: дизайн и план пачечной обработки жалоб"
```

---

### Task 1: Схема итерации — миграция 048 и статусы

**Files:**
- Create: `server/sql/048_bug_batches.sql`
- Modify: `server/src/bug-rules.mjs` (добавить `BATCH_STATUSES`)

**Interfaces:**
- Produces:
  - таблица `bug_batches(workspace_id, batch_id, number, status, sliced_at, cancel_until, started_at, finished_at, report_count, task_count, agent_count, note)`; PK `(workspace_id, batch_id)`; `number` — порядковый через `row_number() OVER (ORDER BY sliced_at, batch_id)` при чтении (не колонка, чтобы не плодить sequence).
  - `bug_reports.batch_id text` (nullable, без внешнего ключа — как `group_id`).
  - `export const BATCH_STATUSES = Object.freeze(['cut','running','integrating','done','cancelled']);`

- [ ] **Step 1: Написать миграцию `048_bug_batches.sql`**

По образцу 047: `BEGIN; DO $guard$ ... TEST database required ... END $guard$; CREATE TABLE IF NOT EXISTS bug_batches(...); ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS batch_id text; COMMIT;`

Колонки `bug_batches`:
```sql
workspace_id text NOT NULL,
batch_id     text NOT NULL,
status       text NOT NULL DEFAULT 'cut',
sliced_at    timestamptz NOT NULL DEFAULT now(),
cancel_until timestamptz,
started_at   timestamptz,
finished_at  timestamptz,
report_count integer NOT NULL DEFAULT 0,
task_count   integer NOT NULL DEFAULT 0,
agent_count  integer NOT NULL DEFAULT 0,
note         text,
PRIMARY KEY (workspace_id, batch_id)
```

- [ ] **Step 2: Применить миграцию к тестовой БД**

```bash
docker exec -i samosval-postgres-ubuntu psql -U samosval_test -d samosval_test_clean < server/sql/048_bug_batches.sql
```
Expected: `BEGIN` / `COMMIT` без ошибок; `SELECT * FROM bug_batches LIMIT 0` возвращает пусто; `\d bug_reports` содержит `batch_id`.

- [ ] **Step 3: Добавить `BATCH_STATUSES` в `bug-rules.mjs`**

Рядом с `STATUSES`, с тем же стилем и комментарием «статусы итерации пачечной обработки».

- [ ] **Step 4: Прогнать миграционный тест на живой тестовой БД**

```bash
SAMOSVAL_TEST_BOOTSTRAP_URL="postgres://samosval_test:${PW}@172.21.0.5:5432/postgres" \
/tmp/opencode/node-v22.20.0-linux-x64/bin/node --test tests/migration-registry.test.mjs
```
Expected: pass (registry видит 048, checksum сходится после пересчёта).

- [ ] **Step 5: Commit**

```bash
git add server/sql/048_bug_batches.sql server/src/bug-rules.mjs
git commit -m "feat: таблица итераций bug_batches и статусы итерации"
```

---

### Task 2: Срез — собрать «понятые» жалобы в итерацию

**Files:**
- Create: `tools/bug-batch.mjs` (модуль: срез + диспетчер + интегратор; в этой задаче — только срез)
- Create: `tools/bug-batch.test.mjs`

**Interfaces:**
- Produces:
  - `export async function sliceBatch(pool, workspace, {now = new Date()} = {}) -> {batchId, number, reportCount, taskCount} | null`
    - берёт `status='checked'`, `batch_id IS NULL`, `archived_at IS NULL`; критичные — не ждут окна (см. ниже); создаёт строку `bug_batches` (status `cut`, `sliced_at=now`, `cancel_until = now+3min` для не-критичных, `NULL` для чисто критичной итерации); ставит жалобам `batch_id`; считает задачи (группы среди отобранных) и пишет `report_count`, `task_count`; возвращает `null`, если отобранных нет.
  - `export function fileOverlap(filesA, filesB) -> string[]` (общие пути; пустой массив — пересечения нет).

- [ ] **Step 1: Написать падающие тесты в `tools/bug-batch.test.mjs`**

Тесты (на живой тестовой БД или на `pg-mem`-эквиваленте, как принято в `tools/bug-work.test.mjs` — см. его каркас):
1. `срез забирает только checked+без batch_id и создаёт итерацию` — две checked-жалобы, одна уже с `batch_id` от старой итерации, одна `new`; `sliceBatch` вернёт `reportCount=2` (только новые checked), номер итерации больше предыдущего.
2. `пустой накопитель не создаёт итерацию` — нет checked/batck_id — вернёт `null`, в `bug_batches` не прибавится строк.
3. `критичная жалоба уходит сразу, cancel_until=NULL` — одна critical+checked → итерация с `cancel_until IS NULL`.
4. `жалоба, пришедшая после среза, в эту итерацию не попадает` — жалоба получает `batch_id` другой/никакой после повторного среза.
5. `задачи = группы среди отобранных` — две жалобы одной группы → `taskCount=1`; одиночная без группы → `taskCount` растёт на неё.

- [ ] **Step 2: Запустить тесты, убедиться, что падают**

Run: `SAMOSVAL_TEST_BOOTSTRAP_URL="..." /tmp/opencode/node-v22.20.0-linux-x64/bin/node --test tools/bug-batch.test.mjs`
Expected: FAIL — `sliceBatch` не определён.

- [ ] **Step 3: Реализовать `sliceBatch` и `fileOverlap` в `tools/bug-batch.mjs`**

`sliceBatch` одной транзакцией: `SELECT ... WHERE status='checked' AND batch_id IS NULL AND archived_at IS NULL ORDER BY created_at, report_id`; если пусто — `return null`; `INSERT INTO bug_batches(workspace_id,batch_id,status,sliced_at,cancel_until,report_count,task_count) VALUES(...)`; `UPDATE bug_reports SET batch_id=$b WHERE report_id=ANY(...)`; число задач = число уникальных `group_id` среди отобранных + число отобранных без `group_id`. Критичность: если все отобранные `category='critical'`, `cancel_until=NULL`.

- [ ] **Step 4: Запустить тесты, убедиться, что проходят**

Run: тот же `node --test tools/bug-batch.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add tools/bug-batch.mjs tools/bug-batch.test.mjs
git commit -m "feat: срез понятых жалоб в итерацию"
```

---

### Task 3: Чтение итераций и лента в админке

**Files:**
- Modify: `server/src/bug-store.mjs` (добавить `readBatches`)
- Modify: `server/src/index.mjs` (маршрут `GET /api/v1/bugs/batches`)
- Modify: `working-test/source/features/bug-report-admin.js` (лента итераций)
- Test: `server/tests/bug-batch.test.mjs`, `tests/global/bug-batch-browser.py` (новый)

**Interfaces:**
- Consumes: таблица `bug_batches` и `bug_reports.batch_id` из задачи 1.
- Produces:
  - `export async function readBatches(pool, uid, query = {}) -> {batches:[{batchId, number, status, slicedAt, cancelUntil, startedAt, finishedAt, reportCount, taskCount, agentCount, note, tasks:[{group_id|null, lead_number, element, status, members:[{number, author_name, status, category}]}]}]}`
    - только администратор (как `readBugReports`); `number` через `row_number() OVER (ORDER BY sliced_at, batch_id)`; задачи — группы внутри итерации, статус задачи = «работает/в очереди/готово» по `work_state` участников; `element` — человеческое имя элемента карты ведущей жалобы (`diagnosis.understanding.name`).

- [ ] **Step 1: Написать тест `readBatches` в `server/tests/bug-batch.test.mjs`**

Тесты: «администратор видит итерации с задачами и числом жалоб», «не-администратор получает 403», «итерации отсортированы по номеру, последняя сверху», «задача несёт склеенные номера участников».

- [ ] **Step 2: Запустить, убедиться в падении**

Expected: FAIL — `readBatches` не определён.

- [ ] **Step 3: Реализовать `readBatches` в `bug-store.mjs` и маршрут в `index.mjs`**

`readBatches` собирает: список итераций (с номером), по каждой — жалобы с `batch_id`, группировка в задачи по `group_id`, `element` из `diagnosis->'understanding'->>'name'`. Маршрут в `index.mjs` рядом с `GET /api/v1/bugs`: `GET /api/v1/bugs/batches` → `readBatches(pool, uid, searchParams)`.

- [ ] **Step 4: Лента итераций в админке**

В `bug-report-admin.js`: сверху списка — блок ленты. Последняя итерация развёрнута; строка заголовка `Итерация №N · срез ЧЧ:ММ · X жалоб → Y задач · <статус>`; под ней задачи с числом склеенных жалоб `[№a + №b]` и живым статусом; итерация в статусе `cut` (окно отмены) — кнопки «Остановить»/«Добавить срочную» (на первом шаге — только отображение, действия в задаче 5). Данные — из `/api/v1/bugs/batches`, стиль в духе существующих `bug-admin-*`.

- [ ] **Step 5: Браузерная проверка ленты**

`tests/global/bug-batch-browser.py`: собрать сборку, открыть админку жалоб (Chromium 393×852), убедиться, что заголовок итерации и задачи с числами склеенных жалоб видны, без `pageerror`.

- [ ] **Step 6: Прогнать и закоммитить**

Run: `node --test server/tests/bug-batch.test.mjs`, сборка `tools/build-working-test.py`, `python3 tests/global/bug-batch-browser.py`.
Commit.

---

### Task 4: Диспетчер — параллельные агенты в worktree с арендой файлов

**Files:**
- Modify: `tools/bug-batch.mjs` (добавить `dispatchBatch`, `AGENT_CAP`)
- Modify: `tools/bug-work.mjs` (вынести запуск сессии так, чтобы `bug-batch.mjs` мог переиспользовать `createSession`/`promptSession`; либо продублировать по образцу)
- Test: `tools/bug-batch.test.mjs` (расширить)

**Interfaces:**
- Consumes: `sliceBatch` (задача 2), `createSession`/`promptSession`/`sessionState` из `bug-work.mjs` (задача 4 требует их экспорта — см. ниже).
- Produces:
  - `export async function dispatchBatch(pool, workspace, batchId, {concurrency = 3, opencode = oc} = {}) -> {started:number}`
    - берёт задачи итерации в статусе `cut`; для каждой задачи заводит worktree с веткой `bug/<batchNumber>/<taskKey>`; перед запуском проверяет аренду файлов через `fileOverlap` по `diagnosis.files` — пересекающиеся задачи объединяет в одну (или оставляет в очереди); запускает не более `AGENT_CAP` сессий; каждой жалобе задачи ставит `work_state='running'`, `work_session_id`; итерации — `status='running'`, `started_at`, `agent_count`.
  - В `bug-work.mjs`: экспортировать `createSession`, `promptSession`, `sessionState`, `oc` (сейчас не экспортированы) — минимальная правка, поведение не меняется.

- [ ] **Step 1: Написать падающие тесты диспетчера**

1. `аренда файлов не пускает две задачи с общим путём` — две задачи с `diagnosis.files` `['a.mjs']` и `['a.mjs','b.mjs']` → `fileOverlap` возвращает `['a.mjs']`.
2. `не больше AGENT_CAP сессий` — 5 задач, `concurrency=3` → `dispatchBatch` запускает 3, остальные в очереди (статус не `running`).
3. `жалобы задачи получают work_session_id и work_state=running`.
4. `итерация переходит в running с started_at и agent_count`.

- [ ] **Step 2: Запустить, убедиться в падении.**

- [ ] **Step 3: Реализовать `dispatchBatch` и экспорт функций из `bug-work.mjs`**

Worktree создаётся `git worktree add <path> -b bug/<batchNumber>/<taskKey> release/working-test` (путь в `/tmp/opencode/wt/<batchId>/<taskKey>`); `createSession` вызывается с `location.directory = <path>`. Аренда: заведённый в итерации список занятых путей складывается в `bug_batches.note` (jsonb-массив путей) — при пересечении новая задача ждёт очереди. Ошибки сессии не роняют весь диспетчер: задача помечается `failed` (как `failReport`), остальные продолжают.

- [ ] **Step 4: Запустить, убедиться в прохождении.**

- [ ] **Step 5: Commit.**

---

### Task 5: Интегратор — слияние по одной и завершение итерации

**Files:**
- Modify: `tools/bug-batch.mjs` (добавить `integrateBatch`)
- Modify: `working-test/source/features/bug-report-admin.js` (действия «Остановить»/«Добавить срочную» в окне отмены)
- Test: `tools/bug-batch.test.mjs` (расширить)

**Interfaces:**
- Consumes: `readRelease`/`verify-working-test.py`, `dispatchBatch` (задача 4).
- Produces:
  - `export async function integrateBatch(pool, workspace, batchId) -> {merged:number, failed:number}`
    - по готовым задачам итерации: вливает ветку каждой по одной в `release/working-test` (`git merge`), после каждого влития — полный прогон и `python3 tools/verify-working-test.py`; зелёно → следующая, красная/конфликт → задача «не влилась», ветка откатывается, жалобы помечаются сбоем, остальные идут; в конце итерация `status='done'` (или `cancelled` при отмене в окне), `finished_at`.
  - Операция `bug.batchCancel` (или через `bugOperation` с новым `type`) — остановка итерации в окне отмены: возвращает жалобы к `batch_id=NULL`, итерация `cancelled`.

- [ ] **Step 1: Написать падающие тесты интегратора и отмены**

1. `интегратор вливает по одной и считает merged/failed` (на git-репо-песочнице или с моками git).
2. `красная ветка не останавливает остальные` — первая падает, вторая вливается → `merged=1, failed=1`.
3. `отмена в окне возвращает жалобы без batch_id` — `bugBatchCancel` → итерация `cancelled`, жалобы `batch_id=NULL`.
4. `агент упал посреди worktree — жалоба не теряется` — задача `failed`, жалоба видна в итерации со сбоем.

- [ ] **Step 2: Запустить, убедиться в падении.**

- [ ] **Step 3: Реализовать `integrateBatch` и отмену.**

- [ ] **Step 4: Действия в админке**

Кнопки «Остановить» (в окне отмены) → операция отмены итерации; «Добавить срочную» → взять срочную checked-жалобу в текущую итерацию вне очереди. Оба — через существующий `bugOperation`/новый endpoint `POST /api/v1/bugs/batches/cancel`.

- [ ] **Step 5: Прогнать полный набор и закоммитить.**

Run: `node --test tools/*.test.mjs tests/tabel-v2/*.test.mjs working-test/**/*.test.mjs`, `python3 tools/verify-working-test.py`, браузерные.
Commit.

---

### Task 6: Таймер среза и непрерывный разбор пачкой

**Files:**
- Modify: `tools/bug-diagnose.mjs` (разбирать все новые жалобы за проход, не одну)
- Create: `/etc/systemd/system/samosval-bug-slice.{service,timer}` (через `systemctl` на хосте)
- Test: `tools/bug-diagnose.test.mjs` (расширить)

**Interfaces:**
- Consumes: `claimReport`/`runOnce` из `bug-diagnose.mjs`.
- Produces:
  - `bug-diagnose.mjs --once` обрабатывает за проход все `status='new'` (цикл по `claimReport` до `null`), а не `LIMIT 1`.
  - `samosval-bug-slice.timer`: `OnUnitActiveSec=15min`, `ExecStart=/usr/bin/node tools/bug-slice.mjs --once` (тонкая обёртка, зовёт `sliceBatch`).

- [ ] **Step 1: Тест непрерывного разбора** — «за один проход разбираются все новые жалобы, не одна».

- [ ] **Step 2: Реализовать цикл по `claimReport` в `runOnce`.**

- [ ] **Step 3: Таймер среза** — создать unit-файлы, `systemctl daemon-reload && systemctl enable --now samosval-bug-slice.timer`.

- [ ] **Step 4: Прогнать и закоммитить.**

---

## Порядок сдачи

1. **Задача 0–3** — видимая часть: итерации, срез, лента в админке. Владелец уже видит «что склеилось, сколько задач, где срез» на живых данных (одни и те же жалобы, но срез и лента работают).
2. **Задача 4–5** — механика: параллельные агенты и интеграция. Лента в этот момент показывает живые статусы агентов.
3. **Задача 6** — ритм: таймер 15 минут и непрерывный разбор.

Каждая задача — самостоятельный, тестируемый шаг; сдача по одной, без «всё сразу».
