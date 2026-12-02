-- Текущий шаг работы по жалобе (решение владельца 02.12.2026, договор
-- docs/superpowers/specs/2026-12-02-admin-transparency-design.md, раздел
-- «Шаги работы»).
--
-- Зачем отдельная колонка: админка показывает полоску «разбор → правка →
-- тесты → сборка → проверка → публикация». Шаг определяет служба
-- (tools/bug-work.mjs) по вызовам инструментов в сообщениях сессии OpenCode,
-- а хранит здесь — иначе после перезапуска службы полоска начиналась бы заново.
--
-- Шаг только двигается вперёд: значение перезаписывает служба, откатов нет.
-- Пустое значение — работа ещё не начиналась или жалоба старая.
--
-- Повторный запуск безопасен: ADD COLUMN IF NOT EXISTS. Защита от запуска не
-- на тестовой базе — как в 039, 040, 041 и 042.
BEGIN;

DO $guard$ BEGIN IF current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean' THEN RAISE EXCEPTION 'TEST database required'; END IF; END $guard$;

ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS work_stage text;

COMMIT;
