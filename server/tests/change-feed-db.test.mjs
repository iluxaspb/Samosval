import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { applyMigrationsThrough, requireIsolatedDatabase } from './helpers/isolated-db.mjs';
import { readChanges } from '../src/change-feed.mjs';

// 033: свой журнал изменений.
//
// Проверяем именно свойство таблиц, а не соглашение между хранилищами:
// триггеры обязаны писать событие на любую пользовательскую запись, не писать
// на UPDATE без фактического изменения строки, не писать на присутствие и
// служебные таблицы и отдавать событие при удалении.
//
// Присутствие Табеля (tabel_presence) живёт в памяти API и таблицы в базе не
// имеет; поэтому «номер не поднимает присутствие» проверяется на
// server_presence — единственной таблице присутствия в схеме.
const WORKSPACE = 'main_workspace';

const connectionString = process.env.TEST_DATABASE_URL;
let approved = false;
if (connectionString && process.env.SAMOSVAL_ISOLATED_TEST === '1') {
  try { requireIsolatedDatabase(connectionString); approved = true; } catch {}
}

test('change feed: запись поднимает номер и отдаёт вид, присутствие — нет', { skip: approved ? false : 'needs the isolated cluster' }, async () => {
  await applyMigrationsThrough(33);
  const pool = new pg.Pool({ connectionString: requireIsolatedDatabase(process.env.TEST_DATABASE_URL).href, max: 2 });
  pool.on('error', () => {});
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const recordId = 'cf_' + suffix;
  const presenceId = 'presence_' + suffix;
  try {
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
    assert.equal((await readChanges(pool, { workspaceId: WORKSPACE })).seq, beforeNoop, 'UPDATE без изменения не поднимает номер');

    // 4. Присутствие не поднимает номер версии.
    await pool.query(
      `INSERT INTO server_presence(workspace_id,actor_type,actor_id,provider)
       VALUES($1,'phone',$2,'ubuntu')`,
      [WORKSPACE, presenceId]
    );
    assert.equal((await readChanges(pool, { workspaceId: WORKSPACE })).seq, beforeNoop, 'присутствие не поднимает номер');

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
    const attached = new Set((await pool.query(
      `SELECT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
        WHERE t.tgname='change_feed_capture' AND NOT t.tgisinternal`
    )).rows.map(row => row.relname));
    assert.equal(attached.size, 22);
    for (const name of ['game_records', 'tabel_records', 'tabel_policy', 'shifts', 'shift_archive_revisions',
      'workspace_settings', 'workspace_objects', 'truck_phones', 'notification_outbox',
      'workspace_aux_records', 'app_users', 'role_permissions', 'role_permission_versions']) {
      assert.ok(attached.has(name), 'триггер должен быть на ' + name);
    }
    for (const name of ['server_presence', 'tabel_receipts', 'line_audit', 'replica_stream',
      'reserve_replica_outbox', 'user_sessions', 'registration_requests', 'server_authority']) {
      assert.ok(!attached.has(name), 'триггера не должно быть на ' + name);
    }
  } finally {
    await pool.query('DELETE FROM game_records WHERE workspace_id=$1 AND record_id=$2', [WORKSPACE, recordId]).catch(() => {});
    await pool.query('DELETE FROM server_presence WHERE workspace_id=$1 AND actor_id=$2', [WORKSPACE, presenceId]).catch(() => {});
    await pool.end();
  }
});
