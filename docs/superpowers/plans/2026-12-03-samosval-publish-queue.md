# Очередь тестовых публикаций Samosval — план реализации

> **Для исполнителей-агентов:** использовать `superpowers:subagent-driven-development` (рекомендуется) или `superpowers:executing-plans`; выполнять задачи по одной и проверять каждую.

**Цель:** создать общий добровольный FIFO-учёт заявок на публикацию working-test. Текущий CLI не подключён к publisher и не является техническим барьером реальных выпусков.

**Архитектура:** отдельный Node CLI и JSON-состояние в общей папке `/home/iluxa/samosval-team`, с атомарным lock для изменений очереди. `begin`/`finish`/`fail`/`reconcile` фиксируют только вызовы CLI; реальный push не контролируется и не подтверждается.

**Стек:** Node.js, Python 3, `node:test`, локальные git-репозитории для интеграционного теста.

**Спецификация:** `docs/superpowers/specs/2026-12-03-samosval-publish-queue-design.md`.

## Общие ограничения
- Очередь применяется только к учёту публикаций working-test; production и рабочая БД не меняются.
- FIFO по атомарному вступлению; неактивность не удаляет участников.
- Участник — неизменяемый `OPENCODE_SESSION_ID`; имя чата только подпись.
- Ошибки и неизвестный исход не двигают состояние CLI автоматически; CLI не подтверждает факт реального push.
- Обязательные проверки перед реальной публикацией продолжают действовать.

## Проверочные сценарии
1. Параллельные CLI-операции не нарушают FIFO и атомарность состояния.
2. Повторный join с тем же session ID не создаёт дубликата; чужой ID не может пропустить участника.
3. Живой lock не снимается; неопределённый PID/start-time вызывает отказ без эвикции.
4. После добровольного `fail` очередь переходит в `needs-reconcile` и блокирует следующий `begin` до явного `reconcile`.
5. Локальный bare git используется только как модель последовательности вызовов CLI; никаких сетевых публикаций нет.

---

## Структура файлов

- `tools/publish-queue.mjs` — атомарное состояние общей очереди и CLI-команды.
- `tools/publish-queue.test.mjs` — тесты очереди, владельца, lock и восстановления с временным каталогом состояния.
- `tests/publish-queue-integration.test.mjs` — CLI-контрактные тесты и моделирование вызовов publisher через временные локальные bare/work repos без сети.
- `AGENTS.md` — правило с точным ограничением текущей очереди (она не блокирует реальный push).

### Task 1: Атомарная FIFO-очередь — выполнено

- API: `join({id,name})`, `list()`, `skip({id})`, `beginPublish({id})`, `finishPublish({id,commit})`, `failPublish({id,error})`, `reconcile({id,outcome,commit})`; состояние задаётся через `SAMOSVAL_PUBLISH_QUEUE_DIR` либо `/home/iluxa/samosval-team/publish-queue.json`.
- CLI: `node tools/publish-queue.mjs <join|list|skip|begin|finish|fail|reconcile>`.
- Lock восстанавливается только при подтверждённом несовпадении PID/start-time; при неопределённости операция отказывает.
- CLI сверяет session ID вызывающего; reconcile ограничен фиксированным ID владельца очереди.
- `node --test tools/publish-queue.test.mjs` — 9/9 прошли. Коммиты: `0de8dfe8`, `aa79fc98`, `6c04d58d`, `aa9411ce`.

### Task 2: Контрактные проверки CLI — выполнено

**Решение владельца 03.12.2026:** новый publisher не создавать, `/tmp/opencode/publish-wtest.py` не менять; очередь пока добровольная и не защищает реальные публикации от обхода.

- [x] Добавить CLI subprocess tests: first/non-first begin, finish, identity mismatch.
- [x] Смоделировать успешный bare push + finish, commit без push + fail, и push без finish + блокировка до fail/reconcile; все Git remote только локальные временные bare repos.
- [x] Выполнить `node --test tests/publish-queue-integration.test.mjs` и общий прогон вместе с unit-тестами; текущий общий результат — 14/14.
- [x] В `AGENTS.md` явно отметить, что CLI не подключён к publisher и не блокирует ручной/внешний push.
- [x] Ревью Task 2: одобрено; отдельный фиксированный admin ID используется для сценария reconcile.

### Task 3: Начальное место и правило — выполнено

- [x] В общей очереди зарегистрирована только текущая сессия `ses_dcce4ea9dffeXPtKclwua83uZp`, имя «Жалобы: стоп авто-отчётов»; `list` показывает одного участника в `queued`.
- [x] Зафиксировать добровольный характер CLI в `AGENTS.md`; реальная публикация технически не блокируется.
- [x] Проверить `git diff --check` и перечень файлов; production и рабочая БД не затронуты.

## Итоговые проверки

- `node --test tools/publish-queue.test.mjs tests/publish-queue-integration.test.mjs` — 14/14 прошли.
- `node tools/publish-queue.mjs list` — текущая сессия единственная, состояние `queued`.
- Сетевой push и публикация не выполнялись; очередь пока не связана с реальным publisher.
