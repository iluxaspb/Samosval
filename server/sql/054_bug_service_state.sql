-- Единая пауза службы жалоб (Task 4 плана
-- docs/superpowers/plans/2026-12-04-bug-dashboard-nightwork.md).
--
-- Зачем таблица: «остановить службу жалоб» должно быть одним действием
-- владельца, а не остановкой четырёх таймеров на хосте. Службы разбора
-- (tools/bug-diagnose.mjs), работы (tools/bug-work.mjs), пачек
-- (tools/bug-batch.mjs) и плана (tools/bug-plan.mjs) — разные процессы со
-- своими таймерами; локальный флаг в одном из них ничего не остановит.
-- Durable-строка на workspace читается каждым процессом и переживает
-- перезапуск, а приём жалоб (server/src/bug-store.mjs) проверяет её в той же
-- транзакции, что и создаёт квитанцию.
--
-- Одна строка на workspace: PRIMARY KEY (workspace_id). Строки может не быть —
-- это значит «служба работает»: пауза не включалась ни разу.
--
-- Состояния:
--   paused=false — обычная работа, приём жалоб открыт;
--   paused=true  — новая работа не начинается, POST жалобы отвечает
--                  503 {error:'bug-service-paused'}; текущая задача
--                  доводится и интегрируется.
--
-- paused_by — uid администратора, который последним переключил состояние;
-- paused_at — когда включили паузу (при снятии очищается); note — причина,
-- которую владелец видит в админке.
--
-- Повторный запуск безопасен: таблица создаётся IF NOT EXISTS.
-- Защита от запуска не на тестовой базе — как в 051/052/053: разрешены только
-- `samosval_test` и `samosval_test_clean`. Условие записано двумя `<>`, а не
-- `NOT IN (...)`: утилита временных баз (scripts/isolated-db/legacy-guards.mjs)
-- подставляет имя временной базы вместо последнего литерала.
BEGIN;

DO $guard$ BEGIN IF current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean' THEN RAISE EXCEPTION 'TEST database required'; END IF; END $guard$;

CREATE TABLE IF NOT EXISTS bug_service_state (
  workspace_id text        PRIMARY KEY,
  paused       boolean     NOT NULL DEFAULT false,
  paused_at    timestamptz,
  paused_by    text,
  note         text,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

COMMIT;
