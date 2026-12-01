-- Работа над жалобой вместо «исправлено вручную» (решение владельца
-- 02.12.2026, договор docs/bug-report-20261201.md, раздел 4.2).
--
-- Зачем: раньше админка давала кнопку «Зачесть», и одно нажатие превращало
-- жалобу в «исправлено» и начисляло монеты. Это ничего не проверяло и никого
-- ни к чему не обязывало — владелец прямо сказал, что так неверно.
--
-- Теперь у жалобы есть путь работы, и каждый шаг виден:
--   new → checking → checked → analysis → working → ready → released
--   на любом шаге: archived (архив на 7 дней, потом запись удаляется)
--
-- Что хранится:
--   work_session_id  — сессия OpenCode, которая работает по жалобе;
--   work_state       — idle|running|done|failed (жив ли разбор);
--   work_note        — последняя строка состояния от разборщика;
--   candidate        — что подготовлено: разбор или готовое исправление
--                      (файлы, тесты, версия, сборка) — то, что видит владелец
--                      перед решением «Выпустить / Доработать»;
--   decision         — решение владельца: кто, когда, что выбрал, замечание;
--   prev_status      — куда вернуть жалобу из архива;
--   archived_*       — кто закрыл, когда и почему (сделан / отклонён / дубль).
--
-- Монеты за жалобы отменены (решение владельца 02.12.2026): столбец
-- reward_coins остаётся только ради старых записей, новые жалобы его не
-- заполняют. Отдельно не удаляем, чтобы не потерять историю.
--
-- Защита от запуска не на тестовой базе — как в 039 и 040.
BEGIN;

DO $guard$ BEGIN IF current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean' THEN RAISE EXCEPTION 'TEST database required'; END IF; END $guard$;

ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS work_session_id text;
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS work_state text;
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS work_note text;
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS candidate jsonb;
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS decision jsonb;
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS prev_status text;
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS archived_at timestamptz;
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS archived_by text;
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS archived_by_name text;
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS archived_reason text;
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS archive_note text;

-- Очистка архива идёт по дате закрытия; частичный индекс не раздумывает
-- основную таблицу, где архивных строк мало.
CREATE INDEX IF NOT EXISTS bug_reports_archive_idx
  ON bug_reports(workspace_id, archived_at DESC) WHERE archived_at IS NOT NULL;

COMMIT;
