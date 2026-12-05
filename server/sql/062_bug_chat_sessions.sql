-- Постоянные чаты разбора жалоб (решение владельца 05.12.2026).
--
-- Раньше на каждую жалобу создавался новый чат «Разбор жалобы №N», а он ещё
-- поднимал субагента отдельным чатом: список сессий рос без предела. Владелец:
-- «Я хочу, чтобы было 5 чатов… у каждого агента свой чат, и он туда свои
-- сообщения кидает, чтобы не плодить в системе много чатов».
--
-- Пять постоянных чатов, по одному на агента:
--   analysis-chief    — «Разбор номер один» (plan): проверяет причину и выдаёт итог;
--   analysis-helper-1 — «Агент по разбору номер один» (explore): ищет причину;
--   analysis-helper-2 — «Агент по разбору номер два» (explore): ищет причину;
--   pack-helper-1     — «Агент по разбору жалоб номер один» (explore): пачка;
--   pack-helper-2     — «Агент по разбору жалоб номер два» (explore): пачка.
--
-- Таблица хранит id сессии для каждой роли: чат создаётся один раз и потом
-- только продолжается. Повторный запуск безопасен (IF NOT EXISTS).
-- Защита от запуска не на тестовой базе — как в 051–061: разрешены только
-- `samosval_test` и `samosval_test_clean`. Условие записано двумя `<>`, а не
-- `NOT IN (...)`: утилита временных баз подставляет имя временной базы вместо
-- последнего литерала.
BEGIN;

DO $guard$ BEGIN IF current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean' THEN RAISE EXCEPTION 'TEST database required'; END IF; END $guard$;

CREATE TABLE IF NOT EXISTS bug_chat_sessions(
  workspace_id text NOT NULL,
  chat_key     text NOT NULL,
  session_id   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, chat_key)
);

COMMIT;
