import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { readChanges } from '../src/change-feed.mjs';

// 032: свой журнал изменений в рабочей линии.
//
// Проверяем именно свойство таблиц, а не соглашение между хранилищами:
// триггеры обязаны писать событие на любую пользовательскую запись, не писать
// на UPDATE без фактического изменения строки, не писать на присутствие и
// служебные таблицы и отдавать событие при удалении.
//
// Присутствие Табеля (tabel_presence) живёт в памяти API и таблицы в базе не
// имеет; поэтому «номер не поднимает присутствие» проверяется на
// server_presence — единственной таблице присутствия в схеме.
//
// Тест работает и на клоне рабочей базы, и на чистой CI-схеме: набор таблиц
// под триггером сверяется с фактически существующими, потому что в рабочей
// линии нет модулей параллельных смен и на минимальной CI-схеме часть таблиц
// из списка отсутствует.
const WORKSPACE = 'main_workspace';
const MIGRATION = new URL('../sql/032_change_feed.sql', import.meta.url);

// Список таблиц и ожидаемых видов — тот же, что в миграции.
const CAPTURE = [
  ['game_records', 'games'], ['line_history', 'line'], ['line_trucks', 'line'],
  ['line_truck_statuses', 'line'], ['line_logs', 'line'], ['shifts', 'line'],
  ['shift_members', 'line'], ['detached_open_trips', 'line'],
  ['shift_material_markers', 'line'], ['tabel_records', 'tabel'],
  ['tabel_policy', 'tabel'], ['shift_archives', 'archive'],
  ['shift_archive_revisions', 'archive'], ['shift_archive_series', 'archive'],
  ['workspace_settings', 'settings'], ['workspace_objects', 'catalog'],
  ['truck_phones', 'catalog'], ['notification_outbox', 'auxiliary'],
  ['workspace_aux_records', 'auxiliary'], ['app_users', 'admin'],
  ['role_permissions', 'admin'], ['role_permission_versions', 'admin'],
];
// Служебные таблицы: журнал не должен на них реагировать.
const EXCLUDED = [
  'server_presence', 'tabel_receipts', 'line_audit', 'replica_stream',
  'reserve_replica_outbox', 'user_sessions', 'registration_requests', 'server_authority',
];

test('change feed: запись поднимает номер и отдаёт вид, присутствие — нет',
  { skip: process.env.TEST_DATABASE_URL ? false : 'needs TEST_DATABASE_URL' }, async () => {
    const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
    pool.on('error', () => {});
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
    const recordId = 'cf_' + suffix;
    const presenceId = 'presence_' + suffix;
    try {
      // Миграция идемпотентна: повторный накат на уже обновлённую базу — no-op.
      await pool.query(readFileSync(MIGRATION, 'utf8'));
      await pool.query("INSERT INTO workspaces(id) VALUES ($1) ON CONFLICT DO NOTHING", [WORKSPACE]);

      const start = await readChanges(pool, { workspaceId: WORKSPACE });
      const since = start.seq;

      // 1. Запись игры: вид games, у таблицы нет object_id — пустая строка.
      await pool.query(
        `INSERT INTO game_records(workspace_id,record_id,collection,payload)
         VALUES($1,$2,'audit',$3::jsonb)`,
        [WORKSPACE, recordId, { id: recordId }]
      );
      const games = await readChanges(pool, { workspaceId: WORKSPACE, since });
      assert.equal(games.seq, since + 1);
      assert.deepEqual(games.changes.map(change => [change.kind, change.objectId]), [['games', '']]);
      assert.equal(games.resync, false);

      // 2. Запись Табеля: вид tabel и идентификатор объекта из колонки object_id.
      await pool.query(
        `INSERT INTO tabel_records(workspace_id,record_id,object_id,record_key,payload)
         VALUES($1,$2,$3,$4,$5::jsonb)`,
        [WORKSPACE, recordId, 'object_cf_1', 'key_' + suffix, { id: recordId }]
      );
      const tabel = await readChanges(pool, { workspaceId: WORKSPACE, since: games.seq });
      assert.deepEqual(tabel.changes.map(change => [change.kind, change.objectId]), [['tabel', 'object_cf_1']]);

      // 3. UPDATE без изменения строки не плодит событий.
      const beforeNoop = tabel.seq;
      await pool.query(
        'UPDATE tabel_records SET payload=payload WHERE workspace_id=$1 AND record_id=$2',
        [WORKSPACE, recordId]
      );
      assert.equal((await readChanges(pool, { workspaceId: WORKSPACE })).seq, beforeNoop,
        'UPDATE без изменения не поднимает номер');

      // 4. Присутствие не поднимает номер версии.
      await pool.query(
        `INSERT INTO server_presence(workspace_id,actor_type,actor_id,provider)
         VALUES($1,'phone',$2,'ubuntu')`,
        [WORKSPACE, presenceId]
      );
      assert.equal((await readChanges(pool, { workspaceId: WORKSPACE })).seq, beforeNoop,
        'присутствие не поднимает номер');

      // 5. Удаление строки даёт событие с идентификатором из OLD.
      await pool.query(
        'DELETE FROM tabel_records WHERE workspace_id=$1 AND record_id=$2',
        [WORKSPACE, recordId]
      );
      const removed = await readChanges(pool, { workspaceId: WORKSPACE, since: beforeNoop });
      assert.deepEqual(removed.changes.map(change => [change.kind, change.objectId]), [['tabel', 'object_cf_1']]);
      assert.equal(removed.seq, beforeNoop + 1);

      // 6. Триггер висит ровно на разрешённых таблицах: присутствие, квитанции,
      //    аудит, реплика и резерв не поднимают номер версии.
      const existing = new Set((await pool.query(
        "SELECT c.relname FROM pg_class c WHERE c.relkind='r' AND c.relnamespace='public'::regnamespace"
      )).rows.map(row => row.relname));
      const attached = new Set((await pool.query(
        `SELECT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
          WHERE t.tgname='change_feed_capture' AND NOT t.tgisinternal`
      )).rows.map(row => row.relname));
      const expected = CAPTURE.filter(([name]) => existing.has(name)).map(([name]) => name);
      assert.deepEqual([...attached].sort(), expected.sort(),
        'триггер должен стоять ровно на разрешённых существующих таблицах');
      for (const name of EXCLUDED) {
        if (existing.has(name)) assert.ok(!attached.has(name), 'триггера не должно быть на ' + name);
      }
    } finally {
      await pool.query('DELETE FROM game_records WHERE workspace_id=$1 AND record_id=$2', [WORKSPACE, recordId]).catch(() => {});
      await pool.query('DELETE FROM tabel_records WHERE workspace_id=$1 AND record_id=$2', [WORKSPACE, recordId]).catch(() => {});
      await pool.query('DELETE FROM server_presence WHERE workspace_id=$1 AND actor_id=$2', [WORKSPACE, presenceId]).catch(() => {});
      await pool.end();
    }
  });
