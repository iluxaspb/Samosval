-- Очередь следующей пачки жалоб (жалоба №48, решение владельца 04.12.2026).
--
-- Раньше на workspace могла быть только одна активная заявка (056,
-- bug_runs_active_idx). Владелец попросил: пока пачка в работе, поставить
-- следующую в очередь, чтобы она началась сама после выпуска текущей.
--
-- Что меняется: активная заявка разделена на две роли.
--   running — сессия уже работает; такая заявка одна на workspace;
--   queued  — следующая в очереди; такая тоже одна, чтобы очередь не росла.
-- Вместе они дают «работает одна, ждёт одна» — ровно то, что просил владелец.
-- Служба на хосте (tools/bug-pack.mjs) всегда берёт running раньше queued,
-- поэтому идущая работа не прерывается.
--
-- Повторный запуск безопасен: индексы создаются IF NOT EXISTS, старый
-- bug_runs_active_idx удаляется IF EXISTS.
-- Защита от запуска не на тестовой базе — как в 051–057: разрешены только
-- `samosval_test` и `samosval_test_clean`. Условие записано двумя `<>`, а не
-- `NOT IN (...)`: утилита временных баз (scripts/isolated-db/legacy-guards.mjs)
-- подставляет имя временной базы вместо последнего литерала.
BEGIN;

DO $guard$ BEGIN IF current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean' THEN RAISE EXCEPTION 'TEST database required'; END IF; END $guard$;

DROP INDEX IF EXISTS bug_runs_active_idx;

CREATE UNIQUE INDEX IF NOT EXISTS bug_runs_running_idx
  ON bug_runs(workspace_id) WHERE status='running';

CREATE UNIQUE INDEX IF NOT EXISTS bug_runs_queued_idx
  ON bug_runs(workspace_id) WHERE status='queued';

COMMIT;
