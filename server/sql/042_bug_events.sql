-- Лента жизни жалобы (решение владельца 02.12.2026, договор
-- docs/superpowers/specs/2026-12-02-admin-transparency-design.md).
--
-- Зачем отдельная таблица, а не поля в bug_reports: владельцу нужна история
-- «что было раньше», а не только текущее состояние. Каждая операция сервера и
-- каждый шаг службы пишут сюда одну короткую строку, и админка показывает их
-- без захода в OpenCode.
--
-- Номер и текст жалобы КОПИРУЮТСЯ в событие. Жалоба из архива физически
-- удаляется через 7 дней, а лента живёт 30: без копии в ленте остались бы
-- строки «№ —». Внешнего ключа нет специально — событие должно переживать
-- жалобу.
--
-- Номер жалобы в bug_reports не хранится: это её место по (created_at,
-- report_id), см. комментарий в server/src/bug-store.mjs. Здесь он считается
-- тем же окном, чтобы в ленте был тот же номер, что в списке.
--
-- Заполнение задним числом: у каждой существующей жалобы появляется строка
-- `created`, а если есть решение владельца — ещё и строка об этом решении.
-- Полная реконструкция невозможна и не нужна; важно, чтобы старые жалобы не
-- открывались пустым экраном.
--
-- Повторный запуск безопасен: таблица и индексы создаются IF NOT EXISTS, а
-- заполнение идёт только в пустую таблицу (у событий нет уникального ключа,
-- поэтому ON CONFLICT DO NOTHING здесь не годится).
--
-- Защита от запуска не на тестовой базе — как в 039–041: разрешены только
-- `samosval_test` и `samosval_test_clean`.
BEGIN;

DO $guard$ BEGIN IF current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean' THEN RAISE EXCEPTION 'TEST database required'; END IF; END $guard$;

CREATE TABLE IF NOT EXISTS bug_events (
  id            bigserial   PRIMARY KEY,
  workspace_id  text        NOT NULL,
  report_id     text,                       -- NULL для событий не про жалобу
  report_number integer,                    -- номер жалобы на момент события
  report_title  text,                       -- короткий текст жалобы на момент события
  kind          text        NOT NULL,       -- created|stage|released|failed|…
  stage         text,                       -- шаг работы, если есть
  title         text        NOT NULL,       -- короткая строка для ленты
  detail        text,                       -- версия, причина, замечание
  actor_uid     text,                       -- владелец, служба, система
  actor_name    text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Лента по одной жалобе (карточка) и общая лента (экран «Ход работы»).
CREATE INDEX IF NOT EXISTS bug_events_report ON bug_events (workspace_id, report_id, created_at DESC);
CREATE INDEX IF NOT EXISTS bug_events_time   ON bug_events (workspace_id, created_at DESC);

-- Заполнение задним числом: одна строка «пришла жалоба» на каждую жалобу и
-- одна строка о последнем решении, если оно есть. Оба набора — в одном
-- INSERT, иначе после первой вставки защита «таблица пуста» уже не сработает.
WITH numbered AS (
  SELECT b.*,
         row_number() OVER (PARTITION BY b.workspace_id ORDER BY b.created_at, b.report_id) AS number,
         left(b.message, 60) AS short_message
    FROM bug_reports b
), backfill AS (
  SELECT workspace_id, report_id, number, short_message,
         'created' AS kind,
         NULL::text AS stage,
         'Пришла жалоба №' || number AS title,
         NULL::text AS detail,
         uid AS actor_uid,
         author_name AS actor_name,
         created_at
    FROM numbered
  UNION ALL
  SELECT workspace_id, report_id, number, short_message,
         CASE decision->>'type'
           WHEN 'bug.analyze'   THEN 'analyze'
           WHEN 'bug.launch'    THEN 'launch'
           WHEN 'bug.rework'    THEN 'rework'
           WHEN 'bug.release'   THEN 'release_requested'
           WHEN 'bug.done'      THEN 'archived'
           WHEN 'bug.reject'    THEN 'archived'
           WHEN 'bug.duplicate' THEN 'archived'
           WHEN 'bug.restore'   THEN 'restored'
           ELSE 'stage'
         END,
         NULL,
         CASE decision->>'type'
           WHEN 'bug.analyze'   THEN 'Владелец отправил на анализ'
           WHEN 'bug.launch'    THEN 'Владелец запустил работу'
           WHEN 'bug.rework'    THEN 'Возвращено на доработку'
           WHEN 'bug.release'   THEN 'Выпуск запрошен'
           WHEN 'bug.done'      THEN 'В архив: сделано'
           WHEN 'bug.reject'    THEN 'В архив: отклонено'
           WHEN 'bug.duplicate' THEN 'В архив: дубль'
           WHEN 'bug.restore'   THEN 'Возвращено из архива'
           ELSE 'Решение владельца'
         END,
         nullif(decision->>'note', ''),
         decision->>'by',
         decision->>'byName',
         CASE WHEN decision->>'at' ~ '^\d{4}-\d{2}-\d{2}' THEN (decision->>'at')::timestamptz ELSE updated_at END
    FROM numbered
   WHERE decision->>'type' IS NOT NULL
)
INSERT INTO bug_events(workspace_id,report_id,report_number,report_title,kind,stage,title,detail,actor_uid,actor_name,created_at)
SELECT workspace_id,report_id,number,short_message,kind,stage,title,detail,actor_uid,actor_name,created_at
  FROM backfill
 WHERE NOT EXISTS (SELECT 1 FROM bug_events);

COMMIT;
