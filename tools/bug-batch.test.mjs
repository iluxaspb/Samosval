import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';

import {sliceBatch, fileOverlap} from './bug-batch.mjs';

// pg берём так же, как сама служба: из server/node_modules.
const require = createRequire(new URL('../server/package.json', import.meta.url));
const pg = await import(pathToFileURL(require.resolve('pg')).href).then(mod => mod.default || mod);

// ───────────────────── срез на фейковом пуле ─────────────────────
// Настоящая база в юнит-тестах не нужна: проверяем, какие запросы делает срез
// и с какими значениями. Фейковый пул отвечает по образцу SQL, а не по порядку
// вызовов — так тест не ломается от лишнего служебного запроса.
function fakePool(handler = () => []) {
  const calls = [];
  const query = async (sql, params = []) => {
    calls.push({sql, params});
    const rows = handler(sql, params) || [];
    return {rows, rowCount: rows.length};
  };
  return {
    calls,
    query,
    async connect() {
      return {calls, query, release() { calls.push({sql: 'RELEASE', params: []}); }};
    },
  };
}

const sampleRow = (extra = {}) => ({report_id: 'bug_' + randomUUID().replaceAll('-', ''), category: 'bug', group_id: null, ...extra});
const batchInserts = pool => pool.calls.filter(call => call.sql.includes('INSERT INTO bug_batches'));

test('срез: пустой накопитель не создаёт итерацию', async () => {
  const pool = fakePool(() => []);
  assert.equal(await sliceBatch(pool, 'main_workspace'), null);
  assert.equal(batchInserts(pool).length, 0, 'пустая итерация не пишется в bug_batches');
  assert.ok(pool.calls.some(call => call.sql === 'ROLLBACK'), 'транзакция закрыта');
  assert.ok(pool.calls.some(call => call.sql === 'RELEASE'), 'соединение возвращено в пул');
});

test('срез: берутся только checked без batch_id и не архивные', async () => {
  const rows = [sampleRow({group_id: 'grp_1'}), sampleRow()];
  const pool = fakePool(sql => (sql.includes('FROM bug_reports') ? rows : []));
  const batch = await sliceBatch(pool, 'main_workspace');
  const select = pool.calls.find(call => call.sql.includes('FROM bug_reports'));
  assert.match(select.sql, /status='checked'/);
  assert.match(select.sql, /batch_id IS NULL/);
  assert.match(select.sql, /archived_at IS NULL/);
  assert.match(select.sql, /ORDER BY created_at, report_id/);
  assert.equal(batch.reportCount, 2);
  assert.match(batch.batchId, /^bat_[a-f0-9]{32}$/);
  // Жалобам проставлена та же итерация, что записана в bug_batches.
  const update = pool.calls.find(call => call.sql.includes('UPDATE bug_reports'));
  assert.equal(update.params[2], batch.batchId);
  assert.deepEqual(update.params[1], rows.map(row => row.report_id));
  assert.equal(batchInserts(pool)[0].params[1], batch.batchId);
});

test('срез: критичная пачка идёт без окна отмены', async () => {
  const pool = fakePool(() => [sampleRow({category: 'critical'}), sampleRow({category: 'critical'})]);
  await sliceBatch(pool, 'main_workspace');
  assert.equal(batchInserts(pool)[0].params[3], null, 'у чисто критичной итерации cancel_until нет');

  // Обычная пачка получает окно отмены: срез + 3 минуты.
  const now = new Date('2026-12-02T10:00:00Z');
  const mixed = fakePool(() => [sampleRow({category: 'bug'}), sampleRow({category: 'critical'})]);
  await sliceBatch(mixed, 'main_workspace', {now});
  assert.equal(batchInserts(mixed)[0].params[3].toISOString(), '2026-12-02T10:03:00.000Z');
  assert.equal(batchInserts(mixed)[0].params[2], now, 'sliced_at — время среза');
});

test('срез: задачи считаются по группам, одиночная жалоба — тоже задача', async () => {
  const pool = fakePool(() => [
    sampleRow({group_id: 'grp_1'}), sampleRow({group_id: 'grp_1'}),
    sampleRow({group_id: 'grp_2'}), sampleRow(),
  ]);
  const batch = await sliceBatch(pool, 'main_workspace');
  assert.equal(batch.reportCount, 4);
  assert.equal(batch.taskCount, 3, 'две группы и одна одиночная жалоба');
  assert.equal(batchInserts(pool)[0].params[5], 3);
});

// ───────────────────────── аренда файлов ─────────────────────────
test('fileOverlap: находит общие пути', () => {
  assert.deepEqual(fileOverlap(['tools/a.mjs', 'server/b.mjs'], ['server/b.mjs', 'tools/c.mjs']), ['server/b.mjs']);
});

test('fileOverlap: без общих путей — пусто', () => {
  assert.deepEqual(fileOverlap(['tools/a.mjs'], ['server/b.mjs']), []);
  assert.deepEqual(fileOverlap([], ['server/b.mjs']), []);
  assert.deepEqual(fileOverlap(['tools/a.mjs'], []), []);
});

test('fileOverlap: мусор в массиве не ломает сравнение', () => {
  assert.deepEqual(fileOverlap([null, 7, '  tools/a.mjs  ', '', undefined], ['tools/a.mjs', 5, null]), ['tools/a.mjs']);
  assert.deepEqual(fileOverlap(null, ['tools/a.mjs']), []);
});

// ───────────────────── срез на живой тестовой базе ─────────────────────
// Тестовая база общая: работаем в своём пространстве, чтобы чужие жалобы не
// попали в срез, и в конце удаляем все свои строки.
const BASE = Date.parse('2032-01-01T00:00:00Z');
const rid = () => 'bug_' + randomUUID().replaceAll('-', '');

const insertReport = async (pool, ws, row) => {
  await pool.query(
    `INSERT INTO bug_reports(workspace_id,report_id,uid,author_name,author_role,screen,message,status,
       category,group_id,batch_id,created_at,updated_at)
     VALUES ($1,$2,$3,'Автор Жалобы','worker','tabel',$4,$5,$6,$7,$8,$9,$9)`,
    [ws, row.id, 'bug_batch_author', `Сообщение ${row.id}`, row.status || 'checked',
      row.category || 'bug', row.group_id || null, row.batchId || null, new Date(BASE + (row.at || 0) * 1000)],
  );
};

test('bug.batch: срез забирает только понятые жалобы и создаёт итерацию',
  {skip: !process.env.TEST_DATABASE_URL}, async () => {
    const pool = new pg.Pool({connectionString: process.env.TEST_DATABASE_URL});
    const ws = 'bug_batch_test_' + randomUUID().replaceAll('-', '');
    const ids = {a: rid(), b: rid(), old: rid(), fresh: rid(), late: rid()};
    try {
      // Старая итерация: жалоба с batch_id уже занята и в новый срез не идёт.
      await pool.query(
        `INSERT INTO bug_batches(workspace_id,batch_id,status,sliced_at,report_count)
         VALUES ($1,'bat_prev','cut',$2,1)`,
        [ws, new Date(Date.now() - 3600 * 1000)],
      );
      await insertReport(pool, ws, {id: ids.a, at: 0, group_id: 'grp_1'});
      await insertReport(pool, ws, {id: ids.b, at: 1, group_id: 'grp_1'});
      await insertReport(pool, ws, {id: ids.old, at: 2, batchId: 'bat_prev'});
      await insertReport(pool, ws, {id: ids.fresh, at: 3, status: 'new'});

      const batch = await sliceBatch(pool, ws);
      assert.ok(batch, 'итерация создана');
      assert.equal(batch.reportCount, 2, 'только checked без batch_id');
      assert.equal(batch.taskCount, 1, 'две жалобы одной группы — одна задача');

      const rows = (await pool.query(
        'SELECT report_id,batch_id FROM bug_reports WHERE workspace_id=$1', [ws])).rows;
      const byId = Object.fromEntries(rows.map(row => [row.report_id, row.batch_id]));
      assert.equal(byId[ids.a], batch.batchId, 'жалоба привязана к итерации');
      assert.equal(byId[ids.b], batch.batchId);
      assert.equal(byId[ids.old], 'bat_prev', 'чужая итерация не тронута');
      assert.equal(byId[ids.fresh], null, 'непроверенная жалоба в срез не попала');

      // Номер итерации считается при чтении: старая итерация первая.
      const number = (await pool.query(
        `SELECT number FROM (SELECT batch_id, row_number() OVER (ORDER BY sliced_at, batch_id) AS number
           FROM bug_batches WHERE workspace_id=$1) t WHERE batch_id=$2`, [ws, batch.batchId])).rows[0].number;
      assert.equal(Number(number), 2, 'номер новой итерации больше предыдущего');

      const saved = (await pool.query(
        'SELECT report_count,task_count,cancel_until FROM bug_batches WHERE workspace_id=$1 AND batch_id=$2',
        [ws, batch.batchId])).rows[0];
      assert.equal(saved.report_count, 2);
      assert.equal(saved.task_count, 1);
      assert.ok(saved.cancel_until, 'у обычной пачки есть окно отмены');

      // Жалоба, пришедшая после среза, в уже отрезанную итерацию не попадает.
      await insertReport(pool, ws, {id: ids.late, at: 4});
      const next = await sliceBatch(pool, ws);
      assert.ok(next);
      assert.notEqual(next.batchId, batch.batchId, 'вторая итерация — своя');
      assert.equal(next.reportCount, 1);
      const lateRow = (await pool.query(
        'SELECT batch_id FROM bug_reports WHERE workspace_id=$1 AND report_id=$2', [ws, ids.late])).rows[0];
      assert.equal(lateRow.batch_id, next.batchId);
      assert.equal((await pool.query(
        'SELECT batch_id FROM bug_reports WHERE workspace_id=$1 AND report_id=$2', [ws, ids.a])).rows[0].batch_id,
      batch.batchId, 'первая итерация не изменилась');
    } finally {
      await pool.query('DELETE FROM bug_reports WHERE workspace_id=$1', [ws]);
      await pool.query('DELETE FROM bug_batches WHERE workspace_id=$1', [ws]);
      await pool.end();
    }
  });
