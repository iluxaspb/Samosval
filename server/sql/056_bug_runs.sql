-- Ручной запуск пачки готовых жалоб одной сессией (решение владельца
-- 04.12.2026, спецификация
-- docs/superpowers/specs/2026-12-04-bug-pack-run-design.md).
--
-- Зачем таблица: кнопку нажимают в приложении, а сессию OpenCode поднимает
-- служба на хосте (tools/bug-pack.mjs) — сервер API живёт в контейнере и до
-- OpenCode не достаёт. Заявка должна пережить перезапуск сервера и таймера,
-- поэтому она durable-строка в базе, а не флаг в памяти процесса.
--
-- Одна активная заявка на workspace: частичный уникальный индекс не даёт
-- второму нажатию запустить вторую сессию, пока первая не закрыта.
--
-- Состояния:
--   queued    — владелец нажал кнопку, сессия ещё не поднята;
--   running   — сессия работает (session_id заполнен);
--   done      — работа закончена, итог записан в жалобы;
--   failed    — сессия не поднялась или упала; причина в note;
--   cancelled — заявку сняли до запуска сессии.
--
-- release_after=true — после зелёных проверок сессия публикует тестовую версию.
-- lease_token — номер слота задачи (bug_task_lease.fencing_token): по нему
-- служба закрывает свой слот и не трогает чужой.
-- report_ids — состав пачки на момент запуска: по нему итог пишется ровно тем
-- жалобам, которые ушли в работу, даже если список успел измениться.
--
-- Повторный запуск безопасен: таблица создаётся IF NOT EXISTS.
-- Защита от запуска не на тестовой базе — как в 051/052/053/054/055: разрешены
-- только `samosval_test` и `samosval_test_clean`. Условие записано двумя `<>`,
-- а не `NOT IN (...)`: утилита временных баз (scripts/isolated-db/legacy-guards.mjs)
-- подставляет имя временной базы вместо последнего литерала.
BEGIN;

DO $guard$ BEGIN IF current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean' THEN RAISE EXCEPTION 'TEST database required'; END IF; END $guard$;

CREATE TABLE IF NOT EXISTS bug_runs (
  run_id       text        PRIMARY KEY,
  workspace_id text        NOT NULL,
  requested_by text        NOT NULL,
  release_after boolean    NOT NULL DEFAULT false,
  status       text        NOT NULL DEFAULT 'queued',
  report_ids   jsonb       NOT NULL DEFAULT '[]'::jsonb,
  session_id   text,
  lease_token  bigint,
  note         text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  started_at   timestamptz,
  finished_at  timestamptz,
  CONSTRAINT bug_runs_status_check
    CHECK (status IN ('queued','running','done','failed','cancelled'))
);

-- Одна активная заявка на workspace: второе нажатие не плодит сессии.
CREATE UNIQUE INDEX IF NOT EXISTS bug_runs_active_idx
  ON bug_runs(workspace_id) WHERE status IN ('queued','running');

-- История заявок читается по времени: последняя сверху.
CREATE INDEX IF NOT EXISTS bug_runs_recent_idx
  ON bug_runs(workspace_id, created_at DESC);

COMMIT;
