-- Откат тестовой версии без участия нейросети (жалоба №50, решение владельца
-- 04.12.2026).
--
-- Кнопка «Прошлые версии» в админке пишет сюда заявку: какую версию вернуть.
-- Службу на хосте (tools/rollback-release.mjs) запускает уже существующий
-- таймер пачек, поэтому отдельного сервиса и отдельной установки нет.
-- Заявка durable: перезапуск сервера или таймера её не теряет.
--
-- Состояния:
--   queued    — владелец нажал «Вернуть», откат ещё не начался;
--   running   — служба восстанавливает файлы прошлой сборки и отправляет их
--               в канал (в note — на каком шаге остановилась);
--   done      — канал обновлён, живой version.json совпал с целью;
--   failed    — откат не удался; причина в note;
--   cancelled — заявку сняли до начала работы.
--
-- Одна активная заявка на workspace: два одновременных отката недопустимы.
--
-- Защита от запуска не на тестовой базе — как в 051–058.
BEGIN;

DO $guard$ BEGIN IF current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean' THEN RAISE EXCEPTION 'TEST database required'; END IF; END $guard$;

CREATE TABLE IF NOT EXISTS release_rollbacks (
  request_id     text        PRIMARY KEY,
  workspace_id   text        NOT NULL,
  requested_by   text        NOT NULL,
  target_version text        NOT NULL,
  target_build   text        NOT NULL DEFAULT '',
  status         text        NOT NULL DEFAULT 'queued',
  note           text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  started_at     timestamptz,
  finished_at    timestamptz,
  CONSTRAINT release_rollbacks_status_check
    CHECK (status IN ('queued','running','done','failed','cancelled'))
);

CREATE UNIQUE INDEX IF NOT EXISTS release_rollbacks_active_idx
  ON release_rollbacks(workspace_id) WHERE status IN ('queued','running');

CREATE INDEX IF NOT EXISTS release_rollbacks_recent_idx
  ON release_rollbacks(workspace_id, created_at DESC);

COMMIT;
