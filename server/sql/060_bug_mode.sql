-- Режим службы жалоб «Жалобы 2.0» и его настройки (05.12.2026).
--
-- Зачем: владелец попросил новую схему работы с жалобами и возможность
-- вернуться к прежней одной настройкой. Поэтому режим — это поле в уже
-- существующей durable-строке bug_service_state (054), а не отдельная ветка
-- кода: старая служба (tools/bug-pack.mjs) остаётся нетронутой и работает при
-- bug_mode='1.0'. Переключение не требует выпуска новой версии.
--
-- Поля:
--   bug_mode   — '2.0' новая схема, '1.0' прежняя (одна сессия на пачку).
--                NULL трактуется как '2.0' (значение по умолчанию миграции);
--                если колонки ещё нет вовсе (миграция не применена), служба
--                работает по-старому — '1.0', чтобы отставшая миграция не
--                включала непроверенную схему.
--   agent_cap  — сколько задач пачки можно вести одновременно (1..5, старт 3).
--   auto_start — сколько понятых жалоб накопить, чтобы пачка началась сама,
--                без нажатия кнопки (0 — автозапуск выключен, старт 5).
--
-- Повторный запуск безопасен: ALTER ... ADD COLUMN IF NOT EXISTS.
-- Защита от запуска не на тестовой базе — как в 051–059: разрешены только
-- `samosval_test` и `samosval_test_clean`. Условие записано двумя `<>`, а не
-- `NOT IN (...)`: утилита временных баз (scripts/isolated-db/legacy-guards.mjs)
-- подставляет имя временной базы вместо последнего литерала.
BEGIN;

DO $guard$ BEGIN IF current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean' THEN RAISE EXCEPTION 'TEST database required'; END IF; END $guard$;

ALTER TABLE bug_service_state ADD COLUMN IF NOT EXISTS bug_mode text;
ALTER TABLE bug_service_state ADD COLUMN IF NOT EXISTS agent_cap integer;
ALTER TABLE bug_service_state ADD COLUMN IF NOT EXISTS auto_start integer;

-- Значения по умолчанию для уже существующей строки: включаем новую схему.
-- Пустая строка (паузу ни разу не включали) появится при первом переключении
-- и получит те же значения из DEFAULT ниже.
UPDATE bug_service_state SET bug_mode='2.0' WHERE bug_mode IS NULL;
UPDATE bug_service_state SET agent_cap=3 WHERE agent_cap IS NULL;
UPDATE bug_service_state SET auto_start=5 WHERE auto_start IS NULL;

ALTER TABLE bug_service_state ALTER COLUMN bug_mode SET DEFAULT '2.0';
ALTER TABLE bug_service_state ALTER COLUMN agent_cap SET DEFAULT 3;
ALTER TABLE bug_service_state ALTER COLUMN auto_start SET DEFAULT 5;

COMMIT;