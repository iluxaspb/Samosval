-- Автоловля ошибок сервера и уведомление «нужно выпустить обновление»
-- (задача 2026-12-02, части 2 и 3).
--
-- Зачем две таблицы:
--
-- 1. `server_error_marks` — память о встреченных ошибках сервера. Ключ —
--    отпечаток (workspace_id, mark): он считается из места (`where`), кода
--    ошибки и первой строки сообщения, поэтому одна и та же ошибка не
--    превращается в поток жалоб. Первая встреча создаёт жалобу в
--    `bug_reports` (report_id в этой же строке), повторы только увеличивают
--    `count` и обновляют `last_seen`. Так владелец видит «эта ошибка уже была
--    37 раз», а не 37 одинаковых карточек.
--
-- 2. `bug_push_outbox` — очередь уведомлений администраторам. Событие кладётся
--    в очередь (pending) в той же транзакции, что и решение («нужно
--    обновление» / «обновление готово»), а доставку делает отдельный таймер.
--    Так push не задерживает ответ и не теряется, если push-служба молчит:
--    строка остаётся pending и повторится до 5 раз с паузой.
--
-- Пределы и защита от потопа — в коде (`server/src/error-sink.mjs`,
-- `server/src/bug-push.mjs`): потолок новых серверных жалоб в час и не больше
-- 5 попыток доставки. В таблицах только состояние.
--
-- Колонка `where` взята в кавычки: это зарезервированное слово SQL, но имя
-- оставлено как в задаче, чтобы отпечаток и запросы читались одинаково.
--
-- Повторный запуск безопасен: обе таблицы и индексы создаются IF NOT EXISTS.
-- Защита от запуска не на тестовой базе — как в 039–050: разрешены только
-- `samosval_test` и `samosval_test_clean`. Условие записано двумя `<>`, а не
-- `NOT IN (...)`: утилита временных баз (`scripts/isolated-db/legacy-guards.mjs`)
-- подставляет имя временной базы вместо последнего литерала, и скобка в конце
-- условия сломала бы замену.
BEGIN;

DO $guard$ BEGIN IF current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean' THEN RAISE EXCEPTION 'TEST database required'; END IF; END $guard$;

CREATE TABLE IF NOT EXISTS server_error_marks (
  workspace_id text        NOT NULL,
  mark         text        NOT NULL,               -- sha256(where|код|первая строка)
  "where"      text        NOT NULL,               -- 'x-api', 'auth-api', 'process'
  first_seen   timestamptz NOT NULL DEFAULT now(), -- первая встреча отпечатка
  last_seen    timestamptz NOT NULL DEFAULT now(), -- последняя встреча
  count        integer     NOT NULL DEFAULT 1,     -- сколько раз встретили
  report_id    text,                               -- жалоба первой встречи (bug_<32 hex>)
  PRIMARY KEY (workspace_id, mark)
);

-- Потолок «20 новых жалоб в час» считается по first_seen: индекс по времени
-- первой встречи делает этот запрос дешёвым даже на большой истории.
CREATE INDEX IF NOT EXISTS server_error_marks_first_seen_idx
  ON server_error_marks(workspace_id, first_seen);

CREATE TABLE IF NOT EXISTS bug_push_outbox (
  workspace_id text        NOT NULL,
  event_key    text        NOT NULL,               -- 'report:<id>' | 'batch:<id>'
  title        text        NOT NULL,
  body         text        NOT NULL,
  state        text        NOT NULL DEFAULT 'pending', -- pending|sent|failed
  attempts     integer     NOT NULL DEFAULT 0,
  next_attempt timestamptz NOT NULL DEFAULT now(),
  last_error   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, event_key)
);

-- Доставщик берёт только pending с наступившим сроком: без индекса он
-- перебирал бы всю историю уведомлений каждые 5 секунд.
CREATE INDEX IF NOT EXISTS bug_push_outbox_pending_idx
  ON bug_push_outbox(workspace_id, state, next_attempt);

COMMIT;
