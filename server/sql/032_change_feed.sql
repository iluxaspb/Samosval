-- Журнал изменений для схемы обмена «сервер сам сообщает об изменениях».
--
-- Перенесено из тестовой линии (миграция 033_change_feed.sql, коммит 563484d)
-- в рабочую линию как 032: здесь последняя применённая миграция — 031.
--
-- Зачем своя таблица, а не reserve_outbox*/replica_*: у резервного outbox
-- (reserve_replica_outbox) своя задача — доставка копии на резервный сервер,
-- и его курсор/формат привязаны к протоколу репликации. Приложению нужен
-- простой номер версии «что изменилось с N» и поток событий; переиспользование
-- outbox тянуло бы за собой чужие записи, курсоры и чистку, а сбой доставки
-- на резерв останавливал бы обновление телефона. Поэтому здесь отдельная
-- последовательность, отдельная таблица состояния и отдельный триггер.
--
-- В журнал попадают только пользовательские данные. Присутствие
-- (server_presence, in-memory tabel_presence), телеметрия сервера, квитанции
-- операций, аудит, реплика и сессии намеренно исключены: их изменения не
-- должны поднимать номер версии и будить клиентов.
--
-- Отличия рабочей базы от тестовой линии, учтённые здесь:
--   * в рабочей линии нет модулей параллельных смен, поэтому на чистой
--     CI-схеме (001–014 + 031) отсутствуют shift_members, detached_open_trips,
--     shift_material_markers, shift_archive_revisions, shift_archive_series.
--     Триггер на отсутствующую таблицу не создаётся (NOTICE), чтобы миграция
--     не падала; в рабочей базе все эти таблицы есть и триггеры создаются;
--   * у `shifts` в минимальной CI-схеме нет колонки `object_id` — тогда
--     триггер пишет пустой object_id, а не падает;
--   * у `app_users`, `role_permissions`, `role_permission_versions` нет
--     `workspace_id` — функция подставляет 'main_workspace'.
--
-- Миграция идемпотентна: последовательность, таблица и индекс создаются
-- через IF NOT EXISTS, функция заменяется, триггеры пересоздаются.

BEGIN;

CREATE SEQUENCE IF NOT EXISTS change_feed_seq;

CREATE TABLE IF NOT EXISTS change_state (
  workspace_id text NOT NULL,
  kind         text NOT NULL,
  object_id    text NOT NULL DEFAULT '',
  last_seq     bigint NOT NULL,
  last_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, kind, object_id)
);
CREATE INDEX IF NOT EXISTS change_state_seq_idx ON change_state(workspace_id, last_seq DESC);

-- Универсальный AFTER-триггер: пишет в журнал вид изменений (TG_ARGV[0]) и
-- идентификатор объекта из колонки TG_ARGV[1] (пустая строка — колонки нет).
-- UPDATE без фактического изменения строки журнал не трогает.
CREATE OR REPLACE FUNCTION change_feed_capture() RETURNS trigger
LANGUAGE plpgsql AS $change_feed$
DECLARE
  v_row    jsonb;
  v_ws     text;
  v_object text;
  v_seq    bigint;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_row := to_jsonb(OLD);
  ELSE
    v_row := to_jsonb(NEW);
  END IF;

  IF TG_OP = 'UPDATE' AND to_jsonb(OLD) = to_jsonb(NEW) THEN
    RETURN NULL;
  END IF;

  v_ws := coalesce(nullif(v_row->>'workspace_id', ''), 'main_workspace');

  IF coalesce(TG_ARGV[1], '') <> '' THEN
    v_object := coalesce(v_row->>TG_ARGV[1], '');
  ELSE
    v_object := '';
  END IF;

  v_seq := nextval('change_feed_seq');

  INSERT INTO change_state(workspace_id, kind, object_id, last_seq, last_at)
  VALUES (v_ws, TG_ARGV[0], v_object, v_seq, clock_timestamp())
  ON CONFLICT (workspace_id, kind, object_id) DO UPDATE
    SET last_seq = GREATEST(change_state.last_seq, EXCLUDED.last_seq),
        last_at  = EXCLUDED.last_at;

  RETURN NULL;
END
$change_feed$;

-- Список «таблица → вид изменений → колонка идентификатора объекта».
-- Пустая колонка — у таблицы нет отдельного object_id.
DO $change_feed_triggers$
DECLARE
  spec     record;
  v_object text;
BEGIN
  FOR spec IN
    SELECT * FROM (VALUES
      ('game_records',           'games',     ''),
      ('line_history',           'line',      ''),
      ('line_trucks',            'line',      ''),
      ('line_truck_statuses',    'line',      ''),
      ('line_logs',              'line',      ''),
      ('shifts',                 'line',      'object_id'),
      ('shift_members',          'line',      ''),
      ('detached_open_trips',    'line',      ''),
      ('shift_material_markers', 'line',      ''),
      ('tabel_records',          'tabel',     'object_id'),
      ('tabel_policy',           'tabel',     ''),
      ('shift_archives',         'archive',   ''),
      ('shift_archive_revisions','archive',   ''),
      ('shift_archive_series',   'archive',   ''),
      ('workspace_settings',     'settings',  ''),
      ('workspace_objects',      'catalog',   'object_id'),
      ('truck_phones',           'catalog',   ''),
      ('notification_outbox',    'auxiliary', ''),
      ('workspace_aux_records',  'auxiliary', ''),
      ('app_users',              'admin',     ''),
      ('role_permissions',       'admin',     ''),
      ('role_permission_versions','admin',    '')
    ) AS t(table_name, kind, object_column)
  LOOP
    IF to_regclass('public.' || spec.table_name) IS NULL THEN
      RAISE NOTICE 'change_feed: таблицы % нет, триггер пропущен', spec.table_name;
      CONTINUE;
    END IF;

    v_object := spec.object_column;
    IF v_object <> '' AND NOT EXISTS (
      SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = spec.table_name
         AND column_name = v_object
    ) THEN
      RAISE NOTICE 'change_feed: у таблицы % нет колонки %, object_id будет пустым',
        spec.table_name, v_object;
      v_object := '';
    END IF;

    EXECUTE format('DROP TRIGGER IF EXISTS change_feed_capture ON %I', spec.table_name);
    EXECUTE format(
      'CREATE TRIGGER change_feed_capture AFTER INSERT OR UPDATE OR DELETE ON %I '
      'FOR EACH ROW EXECUTE FUNCTION change_feed_capture(%L, %L)',
      spec.table_name, spec.kind, v_object
    );
  END LOOP;
END
$change_feed_triggers$;

COMMIT;
