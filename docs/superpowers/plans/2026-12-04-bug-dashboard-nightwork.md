# Жалобы: безопасная очередь и дашборд — план реализации

> **Для исполнителей:** использовать `superpowers:subagent-driven-development` (рекомендуется) или `superpowers:executing-plans`; выполнять задачи по порядку с чекбоксами, TDD и review после каждого этапа.

**Цель:** безопасно собирать только реальные автожалобы, сериализовать обработку, управлять полной паузой, фильтровать повторы/шум с восстановлением и дать администратору TEST понятный дашборд с групповыми действиями.

**Архитектура:** расширить текущие `bug-store`, `bug-diagnose`, `bug-work`, `bug-batch` и API, не создавать второй конвейер. Общие pause и dispatcher lease хранить в тестовой БД и проверять транзакционно во всех прямых путях; UI использует расширенный API и сохраняет существующую навигацию.

**Стек:** JavaScript ES modules, Node.js 22, PostgreSQL, существующий API/worker, браузерные тесты Playwright/Chromium, штатный сборщик `tools/build-working-test.py`.

**Спецификация:** `docs/superpowers/specs/2026-12-04-bug-dashboard-nightwork-design.md`

## Глобальные ограничения

- Все изменения — только feature-ветка от актуальной `origin/release/working-test`; интеграция только в единственную TEST линию после проверок.
- Production/root, рабочая БД, серверные службы/контейнеры и live deployment не менять; миграции — только isolated test DB через штатный harness.
- Одновременно не более одной активной задачи OpenCode по жалобам, включая ожидание и интеграцию; неизвестное состояние считать активным.
- При Pause новые POST жалоб отклоняются до записи кодом `bug-service-paused`; уже принятые жалобы видны; текущая задача завершается и интегрируется; следующая задача не стартует.
- Уже сохранённые локальные offline-жалобы остаются на клиенте и повторяются после Play; POST, впервые получивший 503 паузы, автоматически не повторяется.
- Не добавлять внешнюю LLM/HTTP-зависимость для семантической фильтрации; сомнительный дубль не удалять и не отклонять.
- Перед правкой каждого точного набора файлов сверять и claim-ить его через `tools/team-board.mjs`; не менять файлы активной чужой аренды.
- Версию TEST можно зарезервировать только штатной командой доски из worktree; это единственная разрешённая запись за его пределами (в общий `/home/iluxa/samosval-team/versions.json`). Остальные изменения — только внутри worktree. Кандидат можно собрать и проверить, но не push/deploy/publish в рамках этой задачи; передать артефакты и статус главному агенту без финального вопроса владельцу.

## Риски для обязательного review

1. POST с повторным `reportId` во время/после Pause: pause должна проверяться до receipt и не превращать отказ в replay-успех (тест задачи 4).
2. Два dispatcher-процесса одновременно видят свободный слот или один падает после создания OpenCode-сессии: один lease, неизвестное состояние блокирует второй запуск (задача 3).
3. Pause включается между claim и внешним side effect: транзакционная синхронизация исключает новые claims/sessions, но позволяет текущему task завершить интеграцию (задача 4).
4. Глобальный dedupe разных пользователей может скрыть новый симптом; границы — точный нормализованный текст + экран + 24 часа, разные экраны не объединяются (задача 5).
5. Частичный отказ bulk-операции/двойной клик: каждый результат адресуется исходному ID и повтор не повторяет уже успешную операцию (задача 7).

---

## Карта файлов

Точные файлы подтвердить по актуальной ветке и захватить на team-board непосредственно перед соответствующей задачей.

- **Автоотчёты и UI ошибки:** `working-test/source/core/00-config-state.js`, `working-test/source/core/18-line-ui.js`, `working-test/source/features/bug-report.js`, `working-test/source/core/{bug-report,error-panel}.test.mjs` и caller tests.
- **Глобальный OpenCode dispatcher:** `tools/bug-work.mjs`, `tools/bug-batch.mjs`, `tools/bug-diagnose.mjs`, их unit tests, возможно отдельный узкий модуль `tools/bug-dispatcher.mjs` и contract tests.
- **Состояние, прием, фильтр:** `server/src/bug-store.mjs`, новый `server/src/bug-service-state.mjs` либо аналог по установленному стилю, `server/src/index.mjs`, `server/src/bug-rules.mjs`, новые bug SQL migration, `server/scripts/isolated-db/legacy-guards.mjs`, `server/tests/migration-registry.test.mjs`, `server/tests/db-test-manifest.mjs`, `server/tests/db-test-discovery.test.mjs`.
- **Пауза workers:** `tools/bug-diagnose.mjs`, `tools/bug-work.mjs`, `tools/bug-batch.mjs`, `tools/bug-plan.mjs`, связанные unit/DB тесты.
- **Дашборд и массовые действия:** `working-test/source/features/bug-report-admin.js`, `working-test/source/styles/bug-report.css`, API store/server tests, существующие `tests/global/bug-*-browser.py` или новые изолированные браузерные тесты.
- **Документация:** `docs/bug-report-20261201.md`, новые/релевантные bug pipeline specs/plans, `docs/opyt-oshibok.md` при обнаружении новой ловушки.
- **Канал и артефакты:** только в финальной задаче после всех гейтов — `working-test/source/shell.html`, `features/working-test-release.js`, первая запись `features/release-history.js`, `tools/verify-working-test.py`, результаты `tools/build-working-test.py` и соответствующие артефакты. Не менять версию до выпуска.

## Общие правила этапов

- Перед началом — проверить чистоту и HEAD, team-board status, актуальность release base и точный claim. Файлы команды `team-board` из чужой активной задачи не включать.
- Существующий batch baseline на Node 22: `115 pass, 0 fail, 1 DB test skipped` при `env -u TEST_DATABASE_URL`; это исторический факт на предыдущем worktree, заново снять baseline на свежей ветке.
- Прогон Node выполнять через `/tmp/opencode/node-v22.20.0-linux-x64/bin/node`; системный Node 18 не использовать для оценки полного результата.
- Каждый этап: сначала новый падающий тест → целевой тест падает ожидаемо → минимальная реализация → целевой и смежный набор зелёный → self-review/commit → независимый task review. Один исполнительский subagent за раз, не параллелить правки.

## Этапы

### Task 1. База и согласованные контракты

**Файлы:** документация/только read-only до baseline; затем при нужде `docs/bug-report-20261201.md` и новые `tools/` contract tests.

**Интерфейсы:** фиксирует фактические сигнатуры, OpenCode outcomes, существующие операции и schema migration number для следующих задач.

- [ ] Создать/проверить feature worktree от актуального `origin/release/working-test`; подтвердить `git status`, доску и отсутствие аренд конфликтующих файлов.
- [ ] Снять baseline на Node 22: жалобы/error panel, batch/work/diagnose/plan tests, связанные bug server tests без DB и изолированный DB suite отдельно. Записать существующие падения в ledger, не исправлять их попутно.
- [ ] По локальному OpenCode API/кодовой базе определить наблюдаемые outcomes session и порядок session ID; idle/null/unknown не считать terminal. На установленном v2.3.2 буквальный allowlist outcome подтверждать только по authoritative schema/типам; если их локально нет, оставить unknown fail-closed и зафиксировать unresolved contract, не угадывая enum по строкам бинарника.
- [ ] Тестировать отдельно семантику `session.execution.succeeded|failed|interrupted` (если используются event stream) и поле `Session.Info.outcome`; наличие строк/events не считать доказательством enum API поля.
- [ ] Написать контрактные тесты на один активный global task через session+integration и на Pause policy; проверить, что они падают на текущем коде.
- [ ] Обновить API-договор точными будущими enum/status (с сохранением обратной совместимости) и зафиксировать миграционный номер из текущего `server/sql` и apply-migrations contract; на исходной ветке ожидаемый следующий номер `053`, повторно проверить перед созданием файла. Обновить ledger фактическими путями registry/guards/manifest, не считать отсутствующий `server/src/migration-registry.mjs` существующим.
- [ ] Запустить целевой baseline и сохранить результат; задача завершена, если тесты контракта красные только по отсутствующим гарантиям, baseline записан.

### Task 2. Автоотправка реальных ошибок и состояние панели

**Файлы:** core/config, line-ui, bug-report и целевые unit tests.

**Интерфейсы:** `autoReport` возвращает документированный результат `sent | queued | already_sent | not_sent` с `reason` для not_sent; если аудит показывает несовместимые внешние callers, сохранить совместимую обёртку и выделить новый метод.

- [ ] Тестами закрепить: `showError` обычного предупреждения, validation/403/conflict/modal/toast не вызывают auto report; реальные JS exception и network 5xx/no response вызывают.
- [ ] Тестом закрепить точечный explicit opt-in технического catch и запрет автожалобы без права/при уже отправленном идентичном событии.
- [ ] Тестами проверить четыре результата autoReport, offline queue отдельно от server sent, достоверный duplicate как already_sent.
- [ ] Тестами панели проверить CTA: не bug — скрыта; sent/queued/already_sent — текст «Сведения об ошибке уже были отправлены администратору»; not_sent — кнопка только с правом; кнопка не появляется до окончания автоотправки/ограниченного timeout.
- [ ] Минимально поменять callers и UI; не вводить глобальный callback, если lifecycle panel позволяет локальный Promise/результат.
- [ ] Выполнить `node --test working-test/source/core/bug-report.test.mjs working-test/source/core/error-panel.test.mjs` и относящиеся caller tests; все должны пройти.

### Task 3. Глобальная последовательность OpenCode tasks

**Файлы:** `tools/bug-work.mjs`, `tools/bug-batch.mjs`, `tools/bug-diagnose.mjs` только если задача diagnose вызывает dispatch; отдельный общий helper, migration только если атомарное состояние требует БД-строку; unit/DB concurrency tests.

**Интерфейсы:** общий `claimBugTask(pool, taskKey, metadata)` и `finishBugTask(pool, taskKey, outcome)` (либо эквивалент, именование подтвердить по стилю); lease сохраняется до terminal outcome + task integration/closure.

- [ ] Написать тесты для двух конкурентных `dispatchBatch`/`bug-work` процессов: только один получает слот; убедиться в ожидаемом падении.
- [ ] Написать тесты crash window (после создания session, до сохранения ID), restart при busy/unknown session, session terminal + integration pending, terminal integration outcome; неизвестное состояние должно блокировать.
- [ ] Написать тест одного payload для выбранной группы/пакета с несколькими report IDs; и тест, что другая группа остаётся pending.
- [ ] Добавить общий атомарный DB lease/lock с fencing/idempotency key, подключить одиночный и batch dispatch к единому helper; параметр cap не может превысить 1.
- [ ] Сохранять lease/active-task record до terminal session outcome и фиксированной интеграции/закрытия; неизвестный session не освобождает слот автоматически. Состояние и причина доступны админскому API.
- [ ] Обеспечить restart reconciliation без повторного OpenCode session; неизвестная сессия переводится в видимый safe-blocked state, только доказанный terminal освобождает.
- [ ] Прогнать `node --test tools/bug-batch.test.mjs tools/bug-work.test.mjs tools/bug-diagnose.test.mjs` и целевые DB concurrency tests на isolated DB; 0 fail.

### Task 4. Единая pause, отказ приёма, offline policy

**Файлы:** новая SQL migration и guard/registry/manifests/discovery, `server/src/bug-store.mjs`, новый/существующий service state module, `server/src/index.mjs`, workers `bug-diagnose/work/batch/plan`, клиент `bug-report.js`, tests и API doc.

**Интерфейсы:** авторизованные admin endpoints для GET/Pause/Play по точному API-договору; состояние `{paused, pausedAt, pausedBy, note}`; POST-paused: HTTP 503 `{error:'bug-service-paused'}` до receipt/report insert.

- [ ] DB tests: POST во время pause возвращает 503 и не создаёт receipt/report; existing reportId replay не обходит pause; Play возвращает обычный приём.
- [ ] DB tests: не-admin Pause/Play → 403; два параллельных переключения сериализованы; атомарная гонка submit-vs-pause даёт либо законченное принятие до паузы, либо 503 без записи.
- [ ] Tests всех workers/CLI entrypoints: diagnose claim/classify/mull, work next/start, batch slice/dispatch/new integration, plan worker прекращают новую работу при pause; polling текущей задачи и отмена разрешены.
- [ ] Tests текущая задача завершилась и интегрировалась при pause; следующий task не dispatch; после Play очередь продолжается без дубля.
- [ ] Клиент различает `bug-service-paused` от сетевой ошибки: новую отклонённую отправку не queue/retry, текст доступен пользователю; ранее существовавшая offline queue сохраняется, не теряется и возобновляется после Play без storm.
- [ ] Добавить миграцию только с разрешённым test DB guard; обновить legacy guard, migration registry/checksum/count, `db-test-manifest` (`dbFiles` + `consumersByFile`), discovery count; DB прогон через штатный isolated harness.
- [ ] Обновить договор API и проверить все целевые server/tool/client тесты.

### Task 5. Exact dedupe, repeat count, recoverable noise quarantine

**Файлы:** `server/src/bug-rules.mjs`, `server/src/bug-store.mjs`, миграция/guards/manifests, tools diagnose/work/batch filters, новые server/tool tests, API doc.

**Интерфейсы:** `normalizeBugFingerprint({message, screen}) -> {fingerprint, normalizedMessage}`; `quarantine/recover` через админскую серверную операцию; отчетные поля repeat count и quarantine reason/source/original ID.

- [ ] Unit tests нормализации Unicode/NFKC, case/whitespace/punctuation, безопасных изменчивых идентификаторов и токенов; секреты не попадают в fingerprint/log.
- [ ] DB tests: exact repeat разных авторов, того же экрана и 24h увеличивает исходный repeat_count/last_seen атомарно, не создаёт вторую запись; другой экран создаёт отдельную; одновременная отправка не создаёт двойного счётчика.
- [ ] Tests про короткий stack trace/diagnostic code не шум; только уверенно очевидные пустые/мусорные сообщения quarantine; неуверенное semantic match остаётся обычной жалобой; classifier отсутствует — safe fallback без потери.
- [ ] DB tests карантин сохраняет исходный текст, source, reason, связь; отдельная выдача и восстановление админом переводят запись в workflow, не создавая дубли и не обнуляя историю.
- [ ] Все точные повторы и quarantine применяются к ручным и auto жалобам; `kind='plan'` исключён.
- [ ] Добавить migration со всеми guard/registry/manifest/discovery изменениями; выполнить isolated DB tests.
- [ ] Проверить счётчики: уникальные жалобы, human/auto/new, quarantined, repeats не считаются новыми уникальными карточками.

### Task 6. Четыре счётчика, секции и Pause/Play UI

**Файлы:** `working-test/source/features/bug-report-admin.js`, `working-test/source/styles/bug-report.css`, browser/unit tests; связанные server store/API files только если не были выполнены задачами 4–5.

**Интерфейсы:** использовать state/count/report/quarantine response из предыдущих задач; UI не дублирует вычисление авторитетных counters.

- [ ] DOM/unit tests для status, четырёх счетчиков, секций и empty/error/loading состояния.
- [ ] В существующем маршруте заменить только summary composition: статус службы + реальная Stop/Play, total unique/human/auto/new, action queue, waiting, working, released, archive, separate noise/quarantine.
- [ ] Pause/Play показываются только администратору; pending/error response не переключает видимое состояние как будто сервер принял команду; после ответа перезагрузить статус.
- [ ] Repeat count и quarantine reason/source видимы; restore action только администратору.
- [ ] CSS узкого 393×852: нет горизонтального overflow, минимальные touch targets, keyboard/accessibility; сохранить карточки и навигацию.
- [ ] Прогнать module tests; Chromium browser test только в задаче 8 на собранной линии.

### Task 7. Массовые решения и прозрачный частичный результат

**Файлы:** `bug-report-admin.js`, server `bug-store.mjs`/`index.mjs`, API contract, client/server tests.

**Интерфейсы:** bulk request несёт `operationId` и список report IDs; server возвращает item results `{reportId, outcome, code?}`. Каждая операция остаётся совместимой с существующим `bugOperation` receipts.

- [ ] Unit/server tests: выбрать несколько, select-all только в актуальной секции; пустой выбор недопустим; двойной клик не дублирует действие.
- [ ] Server tests: каждый ID/статус валидируется независимо; частичный отказ возвращает исходный ID и причину; успешные операции не повторяются при повторе operationId.
- [ ] Тест групповой «Принять и выпустить»: один выбранный набор создаёт ровно одну задачу диспетчера с полным набором report IDs; отображение каждого ID проходит через ту же session → terminal outcome → integration/closure lease-цепочку задачи 3. Результат per-item отражает принято/обработано/отказано, повтор operationId не запускает вторую сессию. Эта внутренняя операция не публикует TEST/production и не спрашивает владельца напрямую; необходимые решения формируются в карточке жалобы согласно правилам сервиса.
- [ ] Тест «Отклонить» требует причины; подтверждающая модалка содержит число жалоб и точное последствие.
- [ ] Реализовать UI selection, confirmation, per-item result, очистку только успешных выбранных элементов; ошибочные остаются выделены с понятным статусом.
- [ ] Прогнать server/client tests и повторно concurrency tests dispatcher.

### Task 8. Браузерная, полная и собранная проверка

**Файлы:** новые/обновлённые `tests/global/*bug*browser.py`, при необходимости общие fixture; никаких релизных version sources до того, как вся остальная проверка прошла.

- [ ] Chromium 393×852: открыть TEST-кандидат, войти, открыть «Жалобы», проверить верстку и 0 `pageerror`/failed module requests.
- [ ] Проверить Stop/Play на isolated test API/DB: статус меняется сервером; во время pause новый POST получает 503 без записи, старые записи видны, активная задача завершается, новая не стартует; после Play локальная preexisting offline queue доставляется ровно один раз.
- [ ] Проверить multi-select, select-all, обе модалки подтверждения, отказ без причины, частичный результат, retry только оставшихся failed элементов, repeat count, quarantine/recover.
- [ ] Выполнить полный актуальный набор Chromium 393×852 по `AGENTS.md`: `tests/tabel-v2/*browser*`, `tests/backend-mode/browser.py`, `tests/tabel-v2/active-address-browser.py`, `tests/pwa/update-browser.py`; обязательные сценарии — вход в табель, вкладка Таблица/сетка/ячейка, имя+цвет пользователя во втором окне, сохранение/формулы/масштаб/период, PWA update без потери операций. Дополнительно — browser tests жалоб. Не пропускать backend-mode: файл в текущей ветке существует, несмотря на устаревшую заметку root.
- [ ] Прогнать `/tmp/opencode/node-v22.20.0-linux-x64/bin/node --test tests/tabel-v2/*.test.mjs`, все связанные unit/domain/server/tools tests; server DB suite строго через `npm run test:db` с тем же Node 22 и штатным isolated harness; записать все пропуски и ошибки.
- [ ] Проверить актуальные workflow из `.github/workflows`: `synology-server-tests`, `full-browser-integration`, `production-source-integrity`, `wincor-printer-tests`; каждый обязательный job должен быть зелёным. Красное — стоп candidate, исправление и полный цикл проверок заново.
- [ ] Собрать локального кандидата штатным builder; зафиксировать конкретный build ID/hash, открыть именно собранную страницу (не только source), пройти жалобы и табель/PWA; подтвердить на собранном кандидате 0 `pageerror`, 0 ошибок/неуспешных запросов модулей, сверить channel/assets и отсутствие production файлов в diff.

### Task 9. Подготовить, но не публиковать TEST candidate

**Файлы:** версионные source/artifact files только после успешной задачи 8 и получения версии с доски.

- [ ] Повторно проверить board status и получить версию штатным `node tools/team-board.mjs --chat "OpenCode: ночная переделка дашборда жалоб" version`; корректный порядок аргументов — options до команды. Это единственная разрешённая запись вне worktree (общий version allocator); не редактировать `versions.json` напрямую.
- [ ] Синхронно заполнить `working-test/source/shell.html` (meta и видимая шапка), `working-test/source/features/working-test-release.js`, первую запись `release-history.js`, собранные `index-working-test.html`, `working-test/build/*`, `working-test/build-manifest.json`; описание — простым языком, только реально включённые изменения.
- [ ] Пересобрать штатно, после сборки проверить version/build hash/channel/history, SHA-256 всех assets и production-source integrity; сохранить предыдущие build каталог/артефакты.
- [ ] Остановиться до push/deploy/publication. Передать главному агенту результаты, локальный build ID/hash и расположение кандидата; публикацию не запускать и не запрашивать у владельца подтверждение в рамках ночного плана.

## Критерий готовности

Все задачи 1–8 завершены, независимые task reviews чистые, обязательные тесты/Chromium/CI и собранная версия прошли; версия/artifacts согласованы; production и рабочая БД не изменены. Задача 9 может подготовить локальный кандидат; публикация и передача в live TEST остаются вне этого плана.

## Состояние выполнения (04.12.2026, 04:03)

Код и тесты этапов 1–7 выполнены и проверены независимыми ревью; этап 8 выполнен частично
(браузер локально, CI/БД недоступны); этап 9 подготовил локального кандидата и остановился
до публикации.

Отклонения от исходного текста плана, зафиксированные осознанно:
1. **Автоотправка жалоб (Task 2).** План и спека требовали автоматических жалоб на JS-исключения
   и сетевые 5xx/без ответа. Действующее решение владельца от 01.12.2026 (`docs/bug-report-20261201.md`
   §1.1, `docs/opyt-oshibok.md` §126) прямо запрещает автоматику. Противоречие не решалось самовольно:
   проводка и тесты готовы, но `AUTO_REPORT_ENABLED = false` — по умолчанию не отправляется ничего,
   жалобы уходят только кнопкой. Включение флага = отмена §1.1, нужно слово владельца
   (см. `task-2-report.md`, раздел «Открытое решение владельца»).
2. **Контракт OpenCode session outcome.** Вместо предположений об enum использовано фактическое
   наблюдение локального API v2.3.2 (50 сессий): `outcome` — строка, у завершённых `succeeded`,
   у работающей отсутствует; `time.busy`/`time.idle` — числовые timestamps. Литералы `failed`/
   `interrupted` не наблюдались и не выдумываются: любой присутствующий `outcome` ≠ `succeeded`
   трактуется как завершение с провалом, неизвестное — fail-closed.
3. **Массовые действия.** «Одна выбранная обработка = одна задача» реализована через существующую
   схему: группа жалоб раскрывается в одну задачу, набор ID фиксируется в квитанции пачки,
   повтор `operationId` не создаёт вторую сессию. Второй диспетчер не вводился.
4. **Проверки.** DB-прогон, GitHub Actions и публикация не выполнялись: нет изолированной БД,
   нет `act`, коммит в GitHub не отправлялся. Публикация исключена условиями задачи.

Подробности и цифры — в `.superpowers/sdd/2026-12-04-bug-dashboard-nightwork/`:
`progress.md`, `task-1..9-report.md`, `task-8-browser-report.md`, `task-8-suite-report.md`.

## Доработка по слову владельца (04.12.2026, 06:47)

Владелец уточнил управление службой: **никаких новых чекбоксов**. Кнопка
«▶ Запустить» включает всё сразу — приём жалоб, автоматический сбор сбоев и
автопроверку; «⏸ Остановить» выключает и сбор, и проверку. Это снимает
противоречие из п.1 раздела «Состояние выполнения»: прежний запрет §1.1
относился к кнопке в окне ошибки, а не к сбору сбоев.

Что изменено:
- `working-test/source/features/bug-report.js`: `AUTO_REPORT_ENABLED = true`;
  гейт — ответ сервера `503 bug-service-paused`. На паузе отпечаток сбоя
  сохраняется (нет шторма запросов), в очередь ничего не кладётся; сессионный
  лимит считает только принятые жалобы; авто-жалоба уходит молча (без плашки);
  очередь из-за паузы/обрыва досылается сама раз в минуту.
- Тесты `bug-report.test.mjs` и `bug-service-pause.test.mjs` больше не
  подменяют флаг в исходнике: проверяют Play (уходит), Stop (не уходит и не
  копится), повтор при Stop (нет второй попытки).
- Браузерный `tests/global/bug-auto-errors-browser.py` переписан под Play/Stop
  и проходит на собранной странице; в `bug-report-browser.py` убрана гонка
  проверки «переключаю…» (ждать подпись, а не `disabled`).
- Договор `docs/bug-report-20261201.md` §1.1/§1.2/§6, `docs/opyt-oshibok.md`
  §143, запись истории `1.17.49` обновлены.
- Кандидат пересобран: build `ad95c09bf588a6a0`, 160 assets.

## Выпуск (04.12.2026, 07:05–07:25)

Владелец: «публикуй тогда в релиз». Тестовая линия `1.17.49` выпущена.

- Ветка `release/working-test`: коммит `6ebbbdf1`, отправлен в GitHub.
- CI `working-test-browser-acceptance` на этом коммите — зелёный.
- Тестовая база `samosval_test_clean`: применены `052`, `053`, `054`, `055` (до выпуска было только до `051`); дамп до миграций — `/tmp/opencode/backups/samosval_test_clean_pre_11749.sql.gz`.
- API канала пересобран: образ `samosval-working-test:wt-1.17.49-ad95c09`, старый контейнер `samosval-api-working-test-prev-1.17.32` остановлен; `/health/ready` = 200, новый маршрут `/api/v1/bugs/service` отвечает 401 без токена.
- Сайт канала: коммит `57f81f7`, live `version.json` = `1.17.49` / `ad95c09bf588a6a0`, build-manifest 160 assets, 0 расхождений SHA-256, SW-кэш `samosval-working-test-shell-ad95c09bf588a6a0`, страница открывается без ошибок.
- Не включено выпуском: таймеры службы жалоб (`samosval-bug-*.timer`) выключены с 03.12 — отдельное решение владельца.
