-- Один чат на все жалобы и все действия службы (жалоба №15, 04.12.2026).
--
-- Зачем: раньше каждая пачка и каждый выпуск поднимали новую сессию OpenCode,
-- и владелец терялся в списке чатов. Теперь id рабочей сессии хранится в
-- bug_service_state, и служба продолжает тот же чат «Жалобы самосвалы».
--
-- work_session_id — сессия OpenCode, в которую идут задания пачки и выпуска.
--   NULL — ещё ни одного задания не было.
-- session_mark — время (мс) начала последнего задания в переиспользуемой
--   сессии. По нему служба отличает свежий ответ от старого: сессия уже
--   завершалась раньше, и её outcome нельзя принимать за итог нового задания.
--
-- Повторный запуск безопасен: колонки добавляются IF NOT EXISTS.
-- Защита от запуска не на тестовой базе — как в 051–056.
BEGIN;

DO $guard$ BEGIN IF current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean' THEN RAISE EXCEPTION 'TEST database required'; END IF; END $guard$;

ALTER TABLE bug_service_state ADD COLUMN IF NOT EXISTS work_session_id text;
ALTER TABLE bug_runs ADD COLUMN IF NOT EXISTS session_mark bigint;

COMMIT;
