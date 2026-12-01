-- Жалобы пользователей об ошибке на странице (кнопка 🐞, договор
-- docs/bug-report-20261201.md, разделы 4–6).
--
-- Зачем отдельные таблицы:
--
-- 1. `bug_reports` — сама жалоба: кто, с какого экрана, что не так, что ждал,
--    технические данные и весь путь от `new` до `fixed`/`rejected`/`duplicate`.
--    Это не запись линии и не табель: жалоба не влияет на смену, поэтому лежит
--    своей таблицей и в рабочие данные не попадает.
--
-- 2. `bug_report_steps` — журнал шагов автопроверки (версия, сборка, сервер,
--    код, тест, нейросеть), по строке на шаг. Отдельная таблица, а не jsonb в
--    жалобе: шаги пишутся по одному по ходу проверки, и перезапуск проверки
--    заменяет их целиком, не переписывая вердикт.
--
-- 3. `bug_worker_state` — одна строка на пространство: жив ли разборщик.
--    По ней админка показывает «проверка работает / остановлена N мин назад».
--
-- 4. `bug_report_receipts` — квитанции отправки по `reportId`, как в остальных
--    операциях (`line_operation_receipts`, `identity_receipts`). Без них
--    повторная отправка из телефона после потери связи создала бы вторую
--    жалобу, а телефон обязан получить прежний номер.
--
-- Номер жалобы («Жалоба №12») отдельным полем НЕ хранится: он считается по
-- порядку `created_at` при чтении и записи. Так номер не разъедется, если
-- миграцию прогонят повторно или базу восстановят из резерва, и не нужен ни
-- счётчик, ни последовательность. Жалобы не удаляются — номера не «прыгают».
--
-- Индексы: выборка «что нового» (`status`, `created_at`) и проверка частоты
-- отправки/поиск дубля по автору (`uid`, `created_at`).
--
-- Защита от запуска не на тестовой базе — как в 006_identity.sql, но здесь
-- разрешены ДВА имени: резервная база `samosval_test` и база тестового канала
-- `samosval_test_clean`. Рабочая база (`samosval`/`samosval_working`) не
-- проходит проверку и миграция падает до любых изменений.
-- Условие записано двумя `<>`, а не `NOT IN (...)`: утилита временных баз
-- (`scripts/isolated-db/legacy-guards.mjs`) подставляет имя временной базы
-- вместо последнего литерала, и скобка в конце условия сломала бы замену.
BEGIN;

DO $guard$ BEGIN IF current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean' THEN RAISE EXCEPTION 'TEST database required'; END IF; END $guard$;

CREATE TABLE IF NOT EXISTS bug_reports (
  workspace_id  text        NOT NULL,
  report_id     text        NOT NULL,                 -- 'bug_<32 hex>' с клиента
  uid           text        NOT NULL,                 -- автор
  author_name   text        NOT NULL,
  author_role   text        NOT NULL,
  referrer_uid  text,                                 -- кто одобрил автора (profile.decisionBy)
  referrer_name text,
  screen        text        NOT NULL,
  screen_title  text,
  kind          text        NOT NULL DEFAULT 'complaint', -- complaint|error (сбой приложения)
  message       text        NOT NULL,
  expected      text,
  tech          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  version       text,
  build         text,
  channel       text,
  status        text        NOT NULL DEFAULT 'new',    -- new|checking|checked|fixed|rejected|duplicate
  severity      text,                                 -- low|medium|high
  value_score   integer,                              -- 0..5, выставляет проверка, подтверждает админ
  reward_coins  integer     NOT NULL DEFAULT 0,
  fixer_uid     text,
  fixer_name    text,
  fix_version   text,
  duplicate_of  text,
  diagnosis     jsonb,                                -- вердикт проверки целиком
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, report_id)
);

-- Колонка появилась позже самой таблицы: если сборка уже успела прогнать
-- миграцию без неё, повторный запуск добавит поле, не трогая жалобы.
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'complaint';

CREATE TABLE IF NOT EXISTS bug_report_steps (
  workspace_id text        NOT NULL,
  report_id    text        NOT NULL,
  step_no      integer     NOT NULL,
  stage        text        NOT NULL,
  detail       text        NOT NULL,
  ok           boolean,
  at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, report_id, step_no)
);

CREATE TABLE IF NOT EXISTS bug_worker_state (
  workspace_id   text        PRIMARY KEY,
  last_run_at    timestamptz,
  last_report_id text,
  note           text
);

CREATE TABLE IF NOT EXISTS bug_report_receipts (
  operation_id text        PRIMARY KEY,
  uid          text        NOT NULL,
  request_hash text        NOT NULL,
  result       jsonb       NOT NULL,
  recorded_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS bug_reports_status_idx
  ON bug_reports(workspace_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS bug_reports_author_idx
  ON bug_reports(workspace_id, uid, created_at DESC);

COMMIT;
