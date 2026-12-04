-- Общий слот активной задачи служб жалоб (Task 3 плана
-- docs/superpowers/plans/2026-12-04-bug-dashboard-nightwork.md).
--
-- Зачем таблица: одиночная служба (tools/bug-work.mjs) и диспетчер пачек
-- (tools/bug-batch.mjs) — разные процессы. Локальная проверка «нет ли уже
-- running-задачи» не даёт взаимного исключения: оба могут одновременно увидеть
-- пустой слот и поднять две сессии агента в одной рабочей копии. Durable-строка
-- на workspace сериализует claim в PostgreSQL, переживает перезапуск службы и
-- даёт видимую причину блокировки.
--
-- Одна строка на workspace: PRIMARY KEY (workspace_id). Победитель claim
-- получает fencing_token; все последующие finish/reconcile проверяют его, чтобы
-- устаревший владелец не освободил чужой слот.
--
-- Состояния:
--   free                — слот свободен (строка могла быть создана заранее);
--   claimed             — слот занят, сессия ещё не подтверждена;
--   running             — сессия создана и работает;
--   integration_pending — сессия завершилась, результат/вливание не закрыты;
--   safe_blocked        — состояние неизвестно, нужен разбор; слот НЕ свободен;
--   closed              — прошлая задача закрыта, слот можно занять снова.
--
-- Повторный запуск безопасен: таблица и индекс создаются IF NOT EXISTS.
-- Защита от запуска не на тестовой базе — как в 051/052: разрешены только
-- `samosval_test` и `samosval_test_clean`. Условие записано двумя `<>`, а не
-- `NOT IN (...)`: утилита временных баз (scripts/isolated-db/legacy-guards.mjs)
-- подставляет имя временной базы вместо последнего литерала.
BEGIN;

DO $guard$ BEGIN IF current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean' THEN RAISE EXCEPTION 'TEST database required'; END IF; END $guard$;

CREATE TABLE IF NOT EXISTS bug_task_lease (
  workspace_id  text        PRIMARY KEY,
  task_key      text,                                -- single:<kind>:<report_id> или batch:<batch_id>:<task_key>
  kind          text,                                -- analysis | work | publish | batch
  report_ids    jsonb       NOT NULL DEFAULT '[]'::jsonb,
  state         text        NOT NULL DEFAULT 'free',
  session_id    text,                                -- OpenCode session id, пока сессия жива
  fencing_token bigint      NOT NULL DEFAULT 0,      -- монотонный токен владельца слота
  reason        text,                                -- причина блокировки/закрытия для админки
  claimed_at    timestamptz,
  heartbeat_at  timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bug_task_lease_state_check CHECK (
    state IN ('free','claimed','running','integration_pending','safe_blocked','closed')
  )
);

-- Админке и диагностике нужен быстрый поиск занятого слота без перебора строк.
CREATE INDEX IF NOT EXISTS bug_task_lease_state_idx
  ON bug_task_lease(state, updated_at);

COMMIT;
