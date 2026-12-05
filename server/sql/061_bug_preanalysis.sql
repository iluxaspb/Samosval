-- Предварительный разбор жалоб «Жалобы 2.0» (05.12.2026).
--
-- Зачем: разбор причины (какие файлы виноваты, что править, какие тесты нужны)
-- занимал основную часть времени пачки. Жалобы приходят по одной и лежат
-- проверенными, пока владелец не нажал «Запустить», поэтому разбор можно
-- сделать заранее и к запуску начать сразу с правок.
--
-- Поля жалобы (bug_reports):
--   analysis_state      — null/«running»/«ready»/«failed»: где разбор сейчас.
--   analysis            — сам разбор: причина, файлы, план правки, тесты.
--   analysis_started_at — когда разбор начат (для поиска зависших).
--   analysis_at         — когда разбор закончен.
--   analysis_sha        — HEAD кода на момент разбора: если код с тех пор
--                         изменился, правку всё равно перепроверяют.
--   analysis_tries      — сколько раз пытались: после двух провалов жалоба
--                         не крутится в фоне бесконечно.
--   analysis_session_id — сессия OpenCode, которая делает разбор.
--
-- Настройка службы (bug_service_state):
--   auto_analysis — делать разбор заранее. true по умолчанию: владелец
--                   выключает его галочкой в настройках, а не миграцией.
--
-- Повторный запуск безопасен: ADD COLUMN IF NOT EXISTS.
-- Защита от запуска не на тестовой базе — как в 051–060: разрешены только
-- `samosval_test` и `samosval_test_clean`. Условие записано двумя `<>`, а не
-- `NOT IN (...)`: утилита временных баз подставляет имя временной базы вместо
-- последнего литерала.
BEGIN;

DO $guard$ BEGIN IF current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean' THEN RAISE EXCEPTION 'TEST database required'; END IF; END $guard$;

ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS analysis_state text;
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS analysis jsonb;
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS analysis_started_at timestamp with time zone;
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS analysis_at timestamp with time zone;
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS analysis_sha text;
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS analysis_tries integer NOT NULL DEFAULT 0;
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS analysis_session_id text;

ALTER TABLE bug_service_state ADD COLUMN IF NOT EXISTS auto_analysis boolean;
UPDATE bug_service_state SET auto_analysis=true WHERE auto_analysis IS NULL;
ALTER TABLE bug_service_state ALTER COLUMN auto_analysis SET DEFAULT true;

COMMIT;
