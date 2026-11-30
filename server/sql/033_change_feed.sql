-- Журнал изменений для схемы обмена «сервер сам сообщает об изменениях».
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

-- games
DROP TRIGGER IF EXISTS change_feed_capture ON game_records;
CREATE TRIGGER change_feed_capture AFTER INSERT OR UPDATE OR DELETE ON game_records
  FOR EACH ROW EXECUTE FUNCTION change_feed_capture('games', '');

-- line
DROP TRIGGER IF EXISTS change_feed_capture ON line_history;
CREATE TRIGGER change_feed_capture AFTER INSERT OR UPDATE OR DELETE ON line_history
  FOR EACH ROW EXECUTE FUNCTION change_feed_capture('line', '');

DROP TRIGGER IF EXISTS change_feed_capture ON line_trucks;
CREATE TRIGGER change_feed_capture AFTER INSERT OR UPDATE OR DELETE ON line_trucks
  FOR EACH ROW EXECUTE FUNCTION change_feed_capture('line', '');

DROP TRIGGER IF EXISTS change_feed_capture ON line_truck_statuses;
CREATE TRIGGER change_feed_capture AFTER INSERT OR UPDATE OR DELETE ON line_truck_statuses
  FOR EACH ROW EXECUTE FUNCTION change_feed_capture('line', '');

DROP TRIGGER IF EXISTS change_feed_capture ON line_logs;
CREATE TRIGGER change_feed_capture AFTER INSERT OR UPDATE OR DELETE ON line_logs
  FOR EACH ROW EXECUTE FUNCTION change_feed_capture('line', '');

DROP TRIGGER IF EXISTS change_feed_capture ON shifts;
CREATE TRIGGER change_feed_capture AFTER INSERT OR UPDATE OR DELETE ON shifts
  FOR EACH ROW EXECUTE FUNCTION change_feed_capture('line', 'object_id');

DROP TRIGGER IF EXISTS change_feed_capture ON shift_members;
CREATE TRIGGER change_feed_capture AFTER INSERT OR UPDATE OR DELETE ON shift_members
  FOR EACH ROW EXECUTE FUNCTION change_feed_capture('line', '');

DROP TRIGGER IF EXISTS change_feed_capture ON detached_open_trips;
CREATE TRIGGER change_feed_capture AFTER INSERT OR UPDATE OR DELETE ON detached_open_trips
  FOR EACH ROW EXECUTE FUNCTION change_feed_capture('line', '');

DROP TRIGGER IF EXISTS change_feed_capture ON shift_material_markers;
CREATE TRIGGER change_feed_capture AFTER INSERT OR UPDATE OR DELETE ON shift_material_markers
  FOR EACH ROW EXECUTE FUNCTION change_feed_capture('line', '');

-- tabel
DROP TRIGGER IF EXISTS change_feed_capture ON tabel_records;
CREATE TRIGGER change_feed_capture AFTER INSERT OR UPDATE OR DELETE ON tabel_records
  FOR EACH ROW EXECUTE FUNCTION change_feed_capture('tabel', 'object_id');

DROP TRIGGER IF EXISTS change_feed_capture ON tabel_policy;
CREATE TRIGGER change_feed_capture AFTER INSERT OR UPDATE OR DELETE ON tabel_policy
  FOR EACH ROW EXECUTE FUNCTION change_feed_capture('tabel', '');

-- archive
DROP TRIGGER IF EXISTS change_feed_capture ON shift_archives;
CREATE TRIGGER change_feed_capture AFTER INSERT OR UPDATE OR DELETE ON shift_archives
  FOR EACH ROW EXECUTE FUNCTION change_feed_capture('archive', '');

DROP TRIGGER IF EXISTS change_feed_capture ON shift_archive_revisions;
CREATE TRIGGER change_feed_capture AFTER INSERT OR UPDATE OR DELETE ON shift_archive_revisions
  FOR EACH ROW EXECUTE FUNCTION change_feed_capture('archive', '');

DROP TRIGGER IF EXISTS change_feed_capture ON shift_archive_series;
CREATE TRIGGER change_feed_capture AFTER INSERT OR UPDATE OR DELETE ON shift_archive_series
  FOR EACH ROW EXECUTE FUNCTION change_feed_capture('archive', '');

-- settings
DROP TRIGGER IF EXISTS change_feed_capture ON workspace_settings;
CREATE TRIGGER change_feed_capture AFTER INSERT OR UPDATE OR DELETE ON workspace_settings
  FOR EACH ROW EXECUTE FUNCTION change_feed_capture('settings', '');

-- catalog
DROP TRIGGER IF EXISTS change_feed_capture ON workspace_objects;
CREATE TRIGGER change_feed_capture AFTER INSERT OR UPDATE OR DELETE ON workspace_objects
  FOR EACH ROW EXECUTE FUNCTION change_feed_capture('catalog', 'object_id');

DROP TRIGGER IF EXISTS change_feed_capture ON truck_phones;
CREATE TRIGGER change_feed_capture AFTER INSERT OR UPDATE OR DELETE ON truck_phones
  FOR EACH ROW EXECUTE FUNCTION change_feed_capture('catalog', '');

-- auxiliary
DROP TRIGGER IF EXISTS change_feed_capture ON notification_outbox;
CREATE TRIGGER change_feed_capture AFTER INSERT OR UPDATE OR DELETE ON notification_outbox
  FOR EACH ROW EXECUTE FUNCTION change_feed_capture('auxiliary', '');

DROP TRIGGER IF EXISTS change_feed_capture ON workspace_aux_records;
CREATE TRIGGER change_feed_capture AFTER INSERT OR UPDATE OR DELETE ON workspace_aux_records
  FOR EACH ROW EXECUTE FUNCTION change_feed_capture('auxiliary', '');

-- admin
DROP TRIGGER IF EXISTS change_feed_capture ON app_users;
CREATE TRIGGER change_feed_capture AFTER INSERT OR UPDATE OR DELETE ON app_users
  FOR EACH ROW EXECUTE FUNCTION change_feed_capture('admin', '');

DROP TRIGGER IF EXISTS change_feed_capture ON role_permissions;
CREATE TRIGGER change_feed_capture AFTER INSERT OR UPDATE OR DELETE ON role_permissions
  FOR EACH ROW EXECUTE FUNCTION change_feed_capture('admin', '');

DROP TRIGGER IF EXISTS change_feed_capture ON role_permission_versions;
CREATE TRIGGER change_feed_capture AFTER INSERT OR UPDATE OR DELETE ON role_permission_versions
  FOR EACH ROW EXECUTE FUNCTION change_feed_capture('admin', '');

COMMIT;
