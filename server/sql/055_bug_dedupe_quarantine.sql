-- Точный повтор жалобы и восстановимый карантин шума (Task 5 плана
-- docs/superpowers/plans/2026-12-04-bug-dashboard-nightwork.md).
--
-- Зачем это нужно:
--
-- 1. Одна и та же ошибка, присланная разными людьми с одного экрана, — это
--    одна карточка с числом повторов, а не поток одинаковых жалоб. Отпечаток
--    (fingerprint) считается в server/src/bug-rules.mjs по нормализованному
--    тексту и экрану: без reportId, автора, времени и tech/console/net.
--    Версия правил лежит рядом (`fingerprint_version`), чтобы старые
--    отпечатки не сравнивались с новыми после изменения нормализации.
--
-- 2. Пустой или служебный текст («!!!!!», «тест тест тест») не должен
--    занимать очередь разбора, но и терять его нельзя. Такая жалоба остаётся
--    строкой `bug_reports` (report_id, номер, автор и квитанция не меняются),
--    получает пометку `quarantined_at`, а подробности — в `bug_quarantine`:
--    неизменяемый исходный текст, источник (ручная/авто), причина, отпечаток,
--    состояние и след восстановления. Администратор возвращает ту же строку в
--    поток операцией `bug.recover`; второй жалобы не создаётся.
--
-- Почему НЕТ уникального индекса по fingerprint: одинаковый текст легален.
-- Решение «это повтор» ограничено экраном и окном 24 часа, а после окна
-- законно начинается новая карточка. Уникальность сделала бы это невозможным
-- и превратила бы гонку двух отправок в ошибку вставки. Вместо неё —
-- обычный индекс для поиска и advisory-lock в транзакции приёма.
--
-- Старые строки не переписываются и не склеиваются: repeat_count получает
-- значение 1, last_seen остаётся пустым (читается как created_at), отпечатка
-- у прошлых жалоб нет, пока их не пересчитают отдельно. Квитанции, номера,
-- идентификаторы и история не затрагиваются.
--
-- Повторный запуск безопасен: колонки, таблица и индексы создаются
-- IF NOT EXISTS. Защита от запуска не на тестовой базе — как в 051–054:
-- разрешены только `samosval_test` и `samosval_test_clean`. Условие записано
-- двумя `<>`, а не `NOT IN (...)`: утилита временных баз
-- (scripts/isolated-db/legacy-guards.mjs) подставляет имя временной базы вместо
-- последнего литерала, и скобка в конце условия сломала бы замену.
BEGIN;

DO $guard$ BEGIN IF current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean' THEN RAISE EXCEPTION 'TEST database required'; END IF; END $guard$;

-- Поля повтора на самой жалобе. repeat_count — число присланных копий,
-- last_seen — последняя из них (у старых строк NULL, читается как created_at),
-- repeats — минимальные payload'ы повторов: кто, когда, исходный текст и
-- версия. Старые поля карточки повтор не переписывает.
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS fingerprint text;
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS fingerprint_version integer;
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS repeat_count integer NOT NULL DEFAULT 1;
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS last_seen timestamptz;
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS repeats jsonb NOT NULL DEFAULT '[]'::jsonb;
-- Пометка карантина на самой жалобе. NULL — обычная жалоба; время — строка
-- отложена как шум и не входит в активные выборки и счётчики.
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS quarantined_at timestamptz;

CREATE TABLE IF NOT EXISTS bug_quarantine (
  workspace_id        text        NOT NULL,
  report_id           text        NOT NULL,               -- та же строка bug_reports
  source              text        NOT NULL,               -- manual | auto
  reason              text        NOT NULL,               -- empty | repeated | junk
  fingerprint         text        NOT NULL,
  fingerprint_version integer     NOT NULL,
  original_message    text        NOT NULL,               -- исходный текст, не меняется
  original_expected   text,
  original_screen     text        NOT NULL,
  original_kind       text        NOT NULL,               -- complaint | error
  state               text        NOT NULL DEFAULT 'quarantined',
  recover_operation_id text,                              -- id операции recover (идемпотентность)
  recovered_at        timestamptz,
  recovered_by        text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, report_id),
  CONSTRAINT bug_quarantine_source_check CHECK (source IN ('manual','auto')),
  CONSTRAINT bug_quarantine_state_check CHECK (state IN ('quarantined','recovered')),
  -- Внешний ключ на жалобу: карантин без строки не имеет смысла, а удаление
  -- архивной жалобы (очистка через 7 дней) уносит и его подробности.
  CONSTRAINT bug_quarantine_report_fk FOREIGN KEY (workspace_id, report_id)
    REFERENCES bug_reports(workspace_id, report_id) ON DELETE CASCADE
);

-- Поиск точного повтора: экран + отпечаток + время. Не уникальный — см. шапку.
CREATE INDEX IF NOT EXISTS bug_reports_fingerprint_idx
  ON bug_reports(workspace_id, screen, fingerprint, created_at DESC);

-- Отдельная выдача карантина по состоянию: администратор смотрит свежие сверху.
CREATE INDEX IF NOT EXISTS bug_quarantine_state_idx
  ON bug_quarantine(workspace_id, state, created_at DESC);

-- Быстрый счётчик отложенных строк: частичный индекс только по помеченным.
CREATE INDEX IF NOT EXISTS bug_reports_quarantine_idx
  ON bug_reports(workspace_id, quarantined_at)
  WHERE quarantined_at IS NOT NULL;

COMMIT;
