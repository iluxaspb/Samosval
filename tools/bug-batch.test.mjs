import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';

import {sliceBatch, fileOverlap, planTasks, leaseTasks, dispatchBatch, integrateBatch, cancelBatch, runCycle} from './bug-batch.mjs';

// Версия берётся из собранной линии, а не пишется числом: иначе каждый выпуск
// ломал бы проверку там, где всё в порядке.
const RELEASE_VERSION = /version:'([^']+)'/.exec(
  readFileSync(new URL('../working-test/source/features/working-test-release.js', import.meta.url), 'utf8'))[1];

// pg берём так же, как сама служба: из server/node_modules.
const require = createRequire(new URL('../server/package.json', import.meta.url));
const pg = await import(pathToFileURL(require.resolve('pg')).href).then(mod => mod.default || mod);

// ───────────────────── срез на фейковом пуле ─────────────────────
// Настоящая база в юнит-тестах не нужна: проверяем, какие запросы делает срез
// и с какими значениями. Фейковый пул отвечает по образцу SQL, а не по порядку
// вызовов — так тест не ломается от лишнего служебного запроса.
function fakePool(handler = () => []) {
  const calls = [];
  // Одна строка общего слота задачи: тесты диспетчера проверяют, что он его
  // занимает и освобождает. Настоящий row lock здесь не нужен — конкурентность
  // проверяется отдельно в tools/bug-task-lease.test.mjs.
  let leaseRow = null;
  const cloneLease = value => (value ? {...value, report_ids: [...value.report_ids]} : null);
  const stateGuard = text => {
    const match = String(text).match(/state IN \(([^)]*)\)/);
    return match ? [...match[1].matchAll(/'([^']+)'/g)].map(item => item[1]) : null;
  };
  const leaseQuery = (sql, params) => {
    const text = String(sql).replace(/\s+/g, ' ').trim();
    if (text.includes('INSERT INTO bug_task_lease')) {
      if (leaseRow) return {rows: [], rowCount: 0};
      leaseRow = {
        workspace_id: params[0], task_key: params[1], kind: params[2],
        report_ids: JSON.parse(params[3]), state: 'claimed', session_id: null,
        fencing_token: Number(params[4]), reason: null, claimed_at: params[5],
      };
      return {rows: [cloneLease(leaseRow)], rowCount: 1};
    }
    if (text.includes('FROM bug_task_lease')) return {rows: leaseRow ? [cloneLease(leaseRow)] : [], rowCount: leaseRow ? 1 : 0};
    if (text.includes('UPDATE bug_task_lease')) {
      if (text.includes("state IN ('free','closed')")) {
        if (!leaseRow || !['free', 'closed'].includes(leaseRow.state)) return {rows: [], rowCount: 0};
        leaseRow = {
          ...leaseRow, task_key: params[1], kind: params[2], report_ids: JSON.parse(params[3]),
          state: 'claimed', session_id: null, fencing_token: Number(params[4]), reason: null, claimed_at: params[5],
        };
        return {rows: [cloneLease(leaseRow)], rowCount: 1};
      }
      if (text.includes('session_id=COALESCE')) {
        const guard = stateGuard(text);
        if (!leaseRow || Number(leaseRow.fencing_token) !== Number(params[1])
          || (guard && !guard.includes(leaseRow.state))) return {rows: [], rowCount: 0};
        leaseRow = {...leaseRow, state: params[2], reason: params[3],
          session_id: params[4] === null || params[4] === undefined ? leaseRow.session_id : params[4]};
        return {rows: [cloneLease(leaseRow)], rowCount: 1};
      }
      if (text.includes('session_id=$3') && text.includes("state IN ('claimed','running')")) {
        if (!leaseRow || Number(leaseRow.fencing_token) !== Number(params[1])
          || !['claimed', 'running'].includes(leaseRow.state)) return {rows: [], rowCount: 0};
        leaseRow = {...leaseRow, session_id: params[2], state: 'running'};
        return {rows: [cloneLease(leaseRow)], rowCount: 1};
      }
      if (text.includes("SET state='running'")) {
        if (!leaseRow || Number(leaseRow.fencing_token) !== Number(params[1])) return {rows: [], rowCount: 0};
        leaseRow = {...leaseRow, state: 'running'};
        return {rows: [cloneLease(leaseRow)], rowCount: 1};
      }
    }
    return null;
  };
  const query = async (sql, params = []) => {
    calls.push({sql, params});
    const leased = leaseQuery(sql, params);
    if (leased) return leased;
    const rows = handler(sql, params) || [];
    return {rows, rowCount: rows.length};
  };
  return {
    calls,
    query,
    lease: () => cloneLease(leaseRow),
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

// ───────────────────── аренда файлов и задачи итерации ─────────────────────
// Жалоба одной задачи в том виде, в каком её отдаёт база: полей ровно столько,
// сколько нужно тексту задания (reportBrief/workTask).
const taskRow = (extra = {}) => ({
  report_id: 'bug_' + randomUUID().replaceAll('-', ''), group_id: null, category: 'bug',
  created_at: new Date(BASE), number: 4, screen: 'tabel', screen_title: 'Табель',
  author_name: 'Илья', author_role: 'admin', message: 'не открывается таблица',
  expected: null, notes: [], tech: {}, version: '1.17.13', build: 'abc',
  diagnosis: {files: []}, decision: null, ...extra,
});

test('аренда: две задачи с общим файлом — вторая в очередь', () => {
  const {leased, queued} = leaseTasks([
    {key: 't1', files: ['tools/a.mjs']},
    {key: 't2', files: ['tools/a.mjs', 'server/b.mjs']},
    {key: 't3', files: ['tools/c.mjs']},
  ]);
  // Пересечение считается только с уже взятыми: t2 ждёт t1, а t3 свободна.
  assert.deepEqual(leased.map(task => task.key), ['t1', 't3']);
  assert.deepEqual(queued.map(task => task.key), ['t2']);
});

test('аренда: задачи без файлов не конфликтуют друг с другом', () => {
  const {leased, queued} = leaseTasks([
    {key: 't1', files: []},
    {key: 't2', files: []},
    {key: 't3'},
  ]);
  assert.deepEqual(leased.map(task => task.key), ['t1', 't2', 't3']);
  assert.deepEqual(queued, []);
});

test('аренда: потолок агентов соблюдается', () => {
  const tasks = Array.from({length: 5}, (_, i) => ({key: `t${i}`, files: [`file-${i}.mjs`]}));
  const {leased, queued} = leaseTasks(tasks, 3);
  assert.equal(leased.length, 3);
  assert.equal(queued.length, 2);
  // Потолок действует и на задачи без файлов: они не конфликтуют, но лишние ждут.
  const empty = leaseTasks(Array.from({length: 5}, (_, i) => ({key: `e${i}`, files: []})), 3);
  assert.equal(empty.leased.length, 3);
  assert.equal(empty.queued.length, 2);
});

test('задачи: две жалобы одной группы — одна задача, одиночная — своя', async () => {
  const a = taskRow({group_id: 'grp_1', diagnosis: {files: ['tools/a.mjs']}});
  const b = taskRow({group_id: 'grp_1', diagnosis: {files: ['server/b.mjs', 'tools/a.mjs']}});
  const c = taskRow({diagnosis: {files: ['tools/c.mjs']}});
  const pool = fakePool(sql => (sql.includes('FROM bug_reports b') ? [a, b, c] : []));
  const tasks = await planTasks(pool, 'main_workspace', 'bat_1');
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].key, 'grp_1');
  assert.deepEqual(tasks[0].reportIds, [a.report_id, b.report_id]);
  assert.deepEqual(tasks[0].files, ['tools/a.mjs', 'server/b.mjs'], 'файлы задачи — объединение участников');
  assert.equal(tasks[1].key, c.report_id);
  assert.deepEqual(tasks[1].files, ['tools/c.mjs']);
  // В запросе — только жалобы этой итерации и без архивных.
  const select = pool.calls.find(call => call.sql.includes('FROM bug_reports b'));
  assert.match(select.sql, /batch_id=\$2/);
  assert.match(select.sql, /archived_at IS NULL/);
});

test('задачи: порядок — по самой ранней жалобе', async () => {
  const late = taskRow({group_id: 'grp_late', created_at: new Date(BASE + 20000)});
  const early = taskRow({group_id: 'grp_early', created_at: new Date(BASE + 1000)});
  const pool = fakePool(sql => (sql.includes('FROM bug_reports b') ? [early, late] : []));
  const tasks = await planTasks(pool, 'main_workspace', 'bat_1');
  assert.deepEqual(tasks.map(task => task.key), ['grp_early', 'grp_late']);
});

// ───────────────────── диспетчер на фейковом пуле ─────────────────────
// Настоящая база и настоящий OpenCode в тестах не нужны: проверяем, какие
// запросы делает диспетчер. Клиент OpenCode подменяется заглушкой — иначе
// тест поднял бы живую сессию агента (это уже случалось, см. bug-work.test.mjs).
const stubOc = () => {
  const calls = [];
  const api = async (method, pathname, body) => {
    calls.push({method, pathname, body});
    return {data: {id: 'ses_fake'}};
  };
  return {calls, api};
};

const dispatchPool = (rows, {status = 'cut'} = {}) => fakePool(sql => {
  if (sql.includes('FROM bug_batches')) return [{status, number: '2'}];
  if (sql.includes('FROM bug_reports b')) return rows;
  return [];
});

test('диспетчер: dry ничего не пишет в базу и возвращает план', async () => {
  const rows = [
    taskRow({group_id: 'grp_1', diagnosis: {files: ['tools/a.mjs']}}),
    taskRow({group_id: 'grp_2', diagnosis: {files: ['tools/a.mjs']}}),
    taskRow({diagnosis: {files: ['tools/c.mjs']}}),
  ];
  const pool = dispatchPool(rows);
  const {api} = stubOc();
  const plan = await dispatchBatch(pool, 'main_workspace', 'bat_1', {dry: true, oc: api, skipWorktree: true});
  assert.deepEqual(plan, {planned: 3, leased: 1, queued: 2});
  assert.equal(pool.calls.filter(call => /INSERT|UPDATE|DELETE/.test(call.sql)).length, 0,
    'пробный прогон не меняет базу');
});

test('диспетчер: жалобы задачи получают work_state=running и work_session_id', async () => {
  const a = taskRow({group_id: 'grp_1', diagnosis: {files: ['tools/a.mjs']}});
  const b = taskRow({group_id: 'grp_1', diagnosis: {files: ['tools/a.mjs']}});
  const pool = dispatchPool([a, b]);
  const {calls, api} = stubOc();
  const result = await dispatchBatch(pool, 'main_workspace', 'bat_1', {oc: api, skipWorktree: true});
  assert.deepEqual(result, {started: 1, failed: 0, queued: 0});
  // Сессия создана и задание отправлено — через заглушку, без живого OpenCode.
  assert.ok(calls.some(call => call.pathname === '/api/session'), 'нет создания сессии');
  assert.ok(calls.some(call => call.pathname === '/api/session/ses_fake/prompt'), 'нет задания агенту');
  const update = pool.calls.find(call => call.sql.includes("work_state='running'"));
  assert.ok(update, 'жалобы не переведены в работу');
  assert.deepEqual(update.params[1], [a.report_id, b.report_id]);
  assert.equal(update.params[2], 'ses_fake');
  // Задание склеивает обе жалобы: вторая — через пустую строку и общая строка.
  const prompt = calls.find(call => call.pathname === '/api/session/ses_fake/prompt').body.text;
  assert.match(prompt, /Это одна задача: исправь всё перечисленное/);
  assert.match(prompt, new RegExp(a.message));
  assert.match(prompt, new RegExp(b.message));
});

test('диспетчер: итерация переходит в running с числом агентов', async () => {
  const pool = dispatchPool([taskRow({diagnosis: {files: ['tools/a.mjs']}})]);
  const {api} = stubOc();
  await dispatchBatch(pool, 'main_workspace', 'bat_1', {oc: api, skipWorktree: true});
  const update = pool.calls.find(call => call.sql.includes('UPDATE bug_batches'));
  assert.ok(update, 'итерация не обновлена');
  assert.match(update.sql, /status=CASE WHEN/);
  assert.equal(update.params[2], 1, 'agent_count — число запущенных агентов');
  assert.deepEqual(JSON.parse(update.params[3]), ['tools/a.mjs'], 'в note — занятые файлы');
});

test('диспетчер: сбой одной задачи не блокирует следующую', async () => {
  const bad = taskRow({group_id: 'grp_bad', diagnosis: {files: ['tools/a.mjs']}});
  const good = taskRow({group_id: 'grp_good', diagnosis: {files: ['tools/b.mjs']}});
  const pool = dispatchPool([bad, good]);
  // Первая сессия падает, вторая проходит: диспетчер обязан освободить слот и
  // дать следующему проходу поднять следующую задачу.
  let attempt = 0;
  const api = async (method, pathname) => {
    if (pathname === '/api/session' && attempt++ === 0) throw new Error('OpenCode недоступен');
    return {data: {id: 'ses_fake'}};
  };
  const first = await dispatchBatch(pool, 'main_workspace', 'bat_1', {oc: api, skipWorktree: true});
  assert.deepEqual(first, {started: 0, failed: 1, queued: 1});
  const failed = pool.calls.find(call => call.sql.includes("work_state='failed'"));
  assert.ok(failed, 'упавшая задача не помечена сбоем');
  assert.deepEqual(failed.params[1], [bad.report_id]);
  assert.match(String(failed.params[2]), /запуск не удался/);
  assert.equal(pool.lease().state, 'closed', 'слот освобождён после сбоя запуска');

  // Фейковая база не меняет строки сама: отмечаем упавшую задачу закрытой так,
  // как это сделал бы UPDATE в настоящей базе.
  bad.work_state = 'failed';
  const second = await dispatchBatch(pool, 'main_workspace', 'bat_1', {oc: api, skipWorktree: true});
  assert.deepEqual(second, {started: 1, failed: 0, queued: 0}, 'следующая задача поднялась');
  assert.equal(pool.lease().state, 'running');
  assert.equal(pool.lease().task_key, 'batch:bat_1:grp_good');
});

test('диспетчер: отменённую итерацию в работу не поднимает', async () => {
  const pool = dispatchPool([taskRow()], {status: 'cancelled'});
  const {calls, api} = stubOc();
  const result = await dispatchBatch(pool, 'main_workspace', 'bat_1', {oc: api, skipWorktree: true});
  assert.deepEqual(result, {started: 0, failed: 0, queued: 0});
  assert.equal(calls.length, 0, 'сессия не создавалась');
  assert.equal(pool.calls.filter(call => /INSERT|UPDATE|DELETE/.test(call.sql)).length, 0);
});

// Жалоба в работе итерации — это та же пара состояний, что у одиночной работы:
// status='working' и work_state='running'. После работы служба слежения ставит
// status='ready' и work_state='done' — ровно то, что ждёт интегратор.
test('диспетчер: жалобам задачи ставится status=working', async () => {
  const pool = dispatchPool([taskRow({diagnosis: {files: ['tools/a.mjs']}})]);
  const {api} = stubOc();
  await dispatchBatch(pool, 'main_workspace', 'bat_1', {oc: api, skipWorktree: true});
  const update = pool.calls.find(call => call.sql.includes("work_state='running'"));
  assert.match(update.sql, /status='working'/);
});

// Глобальный слот один: работающая задача не даёт поднять вторую, даже если
// в аргументе пришёл больший cap. Две сессии на одной машине мешают друг другу.
test('диспетчер: при работающей задаче новый слот не занимается', async () => {
  const busy = taskRow({group_id: 'grp_busy', work_state: 'running', status: 'working', diagnosis: {files: ['tools/a.mjs']}});
  const waitA = taskRow({group_id: 'grp_a', diagnosis: {files: ['tools/b.mjs']}});
  const waitB = taskRow({group_id: 'grp_b', diagnosis: {files: ['tools/c.mjs']}});
  const pool = dispatchPool([busy, waitA, waitB], {status: 'running'});
  const {calls, api} = stubOc();
  const result = await dispatchBatch(pool, 'main_workspace', 'bat_1', {oc: api, skipWorktree: true, cap: 3});
  assert.deepEqual(result, {started: 0, failed: 0, queued: 2}, 'слот занят — новые сессии не поднимаются');
  assert.equal(calls.filter(call => call.pathname === '/api/session').length, 0, 'вторая сессия не создавалась');
  assert.equal(pool.calls.filter(call => call.sql.includes("work_state='running'")).length, 0);
});

// cap>1 не превращается в несколько глобальных задач: при свободном слоте
// поднимается ровно одна, остальные ждут следующего прохода.
test('диспетчер: cap>1 поднимает не больше одной задачи', async () => {
  const rows = [
    taskRow({group_id: 'grp_a', diagnosis: {files: ['tools/a.mjs']}}),
    taskRow({group_id: 'grp_b', diagnosis: {files: ['tools/b.mjs']}}),
    taskRow({group_id: 'grp_c', diagnosis: {files: ['tools/c.mjs']}}),
  ];
  const pool = dispatchPool(rows);
  const {calls, api} = stubOc();
  const result = await dispatchBatch(pool, 'main_workspace', 'bat_1', {oc: api, skipWorktree: true, cap: 3});
  assert.deepEqual(result, {started: 1, failed: 0, queued: 2});
  assert.equal(calls.filter(call => call.pathname === '/api/session').length, 1, 'только одна сессия');
  assert.equal(pool.calls.filter(call => call.sql.includes("work_state='running'")).length, 1);
  const lease = pool.lease();
  assert.equal(lease.state, 'running');
  assert.equal(lease.task_key, 'batch:bat_1:grp_a');
});

test('диспетчер: при занятом слоте ждущие задачи остаются в очереди', async () => {
  const rows = [
    taskRow({group_id: 'grp_1', work_state: 'running', diagnosis: {files: ['tools/a.mjs']}}),
    taskRow({group_id: 'grp_4', diagnosis: {files: ['tools/d.mjs']}}),
  ];
  const pool = dispatchPool(rows, {status: 'running'});
  const {calls, api} = stubOc();
  const result = await dispatchBatch(pool, 'main_workspace', 'bat_1', {oc: api, skipWorktree: true, cap: 3});
  assert.deepEqual(result, {started: 0, failed: 0, queued: 1});
  assert.equal(calls.length, 0, 'сессии не поднимались');
});

// ───────────────────── интегратор и отмена на фейковом пуле ─────────────────────
// Настоящий git в тестах не нужен: шаги git и проверок подменяются заглушкой,
// которая отвечает {ok:true}/{ok:false}, как настоящий запуск после обёртки.
const integratePool = (rows, {status = 'running', number = '2'} = {}) => fakePool(sql => {
  if (sql.includes('FROM bug_batches')) return [{status, number}];
  if (sql.includes('FROM bug_reports b')) return rows;
  return [];
});

// Заглушка шага: пишет вызовы и решает по команде и аргументам.
const stubStep = decide => {
  const calls = [];
  const run = async (command, args) => {
    calls.push({command, args});
    return decide(command, args) || {ok: true};
  };
  return {calls, run};
};

const doneRow = (extra = {}) => taskRow({work_state: 'done', status: 'ready', ...extra});

test('отмена: итерация из cut отпускает жалобы и закрывается как cancelled', async () => {
  const reports = [taskRow(), taskRow()];
  const pool = fakePool(sql => {
    if (sql.includes('FROM bug_batches')) return [{status: 'cut', number: '1'}];
    if (sql.includes('UPDATE bug_reports')) return reports;
    return [];
  });
  const result = await cancelBatch(pool, 'main_workspace', 'bat_1', {reason: 'передумали'});
  assert.deepEqual(result, {released: 2});
  const release = pool.calls.find(call => call.sql.includes('UPDATE bug_reports'));
  assert.match(release.sql, /batch_id=NULL/, 'жалобы возвращаются в накопитель');
  const closed = pool.calls.find(call => call.sql.includes("status='cancelled'"));
  assert.ok(closed, 'итерация не закрыта как cancelled');
  assert.equal(closed.params[2], 'передумали', 'причина отмены сохранена в note');
  assert.match(closed.sql, /finished_at=now\(\)/);
  assert.ok(pool.calls.some(call => call.sql === 'COMMIT'), 'изменения зафиксированы');
});

test('отмена: итерацию в работе отменить нельзя', async () => {
  const pool = fakePool(sql => (sql.includes('FROM bug_batches') ? [{status: 'running', number: '1'}] : []));
  await assert.rejects(
    cancelBatch(pool, 'main_workspace', 'bat_1'),
    error => error.code === 'bug-batch-not-cancellable',
  );
  assert.equal(pool.calls.filter(call => /INSERT|UPDATE|DELETE/.test(call.sql)).length, 0,
    'отказ ничего не меняет в базе');
});

test('интегратор: dry считает готовые и пропущенные, git не трогает', async () => {
  const rows = [
    doneRow({group_id: 'grp_1'}),
    taskRow({group_id: 'grp_2', work_state: 'running', status: 'working'}),
  ];
  const pool = integratePool(rows);
  const {calls, run} = stubStep(() => ({ok: true}));
  const result = await integrateBatch(pool, 'main_workspace', 'bat_1', {dry: true, run});
  assert.deepEqual(result, {merged: 1, failed: 0, skipped: 1});
  assert.equal(calls.length, 0, 'пробный прогон не зовёт git');
  assert.equal(pool.calls.filter(call => /INSERT|UPDATE|DELETE/.test(call.sql)).length, 0);
});

test('интегратор: зелёный прогон вливает задачу и закрывает итерацию', async () => {
  const pool = integratePool([doneRow({group_id: 'grp_1'})]);
  const {calls, run} = stubStep(() => ({ok: true}));
  const result = await integrateBatch(pool, 'main_workspace', 'bat_1', {run, repo: '/tmp/fake-repo'});
  assert.deepEqual(result, {merged: 1, failed: 0, skipped: 0});
  const line = call => `${call.command} ${call.args.join(' ')}`;
  assert.ok(calls.some(call => line(call) === 'git checkout release/working-test'), 'нет перехода на целевую ветку');
  assert.ok(calls.some(call => line(call) === 'git merge --no-ff bug/2/grp_1'), 'ветка задачи не влита');
  assert.ok(calls.some(call => call.command === 'python3'), 'проверка сборки не запускалась');
  const closed = pool.calls.find(call => call.sql.includes('UPDATE bug_batches'));
  assert.equal(closed.params[2], true, 'все задачи закрыты — итерация закончена');
});

test('интегратор: влитая итерация ставит уведомление «обновление готово»', async () => {
  const rows = [doneRow({group_id: 'grp_1'})];
  const pool = fakePool(sql => {
    if (sql.includes('FROM bug_batches')) return [{status: 'running', number: '2'}];
    if (sql.includes('FROM bug_reports b')) return rows;
    if (sql.includes('INSERT INTO bug_push_outbox')) return [{event_key: 'batch:bat_1'}];
    return [];
  });
  const {run} = stubStep(() => ({ok: true}));
  const result = await integrateBatch(pool, 'main_workspace', 'bat_1', {run, repo: '/tmp/fake-repo'});
  assert.deepEqual(result, {merged: 1, failed: 0, skipped: 0});
  const push = pool.calls.find(call => call.sql.includes('INSERT INTO bug_push_outbox'));
  assert.ok(push, 'уведомление о готовности не поставлено');
  assert.equal(push.params[1], 'batch:bat_1', 'ключ события — итерация, повтор не задвоит');
  assert.equal(push.params[2], `Версия ${RELEASE_VERSION} готова к выпуску`);
  assert.match(push.params[3], /Итерация №2: исправлено жалоб 1/);
  assert.ok(push.params[3].includes(`Версия ${RELEASE_VERSION} ждёт вашего подтверждения`),
    push.params[3]);
  const event = pool.calls.find(call => call.sql.includes('INSERT INTO bug_events'));
  assert.ok(event, 'строка в ленте «Ход работы» не записана');
  assert.equal(event.params[4], 'release_ready', 'вид события — обновление готово');
});

test('интегратор: красная ветка не останавливает остальные', async () => {
  const bad = doneRow({group_id: 'grp_bad'});
  const good = doneRow({group_id: 'grp_good'});
  const pool = integratePool([bad, good]);
  // После влития первой задачи проверки красные; после отката вторая вливается.
  let failing = false;
  const {calls, run} = stubStep((command, args) => {
    if (command === 'git' && args.includes('--no-ff')) failing = String(args[args.length - 1]).includes('grp_bad');
    if (command !== 'git' && failing) return {ok: false, reason: 'тесты упали'};
    return {ok: true};
  });
  const result = await integrateBatch(pool, 'main_workspace', 'bat_1', {run, repo: '/tmp/fake-repo'});
  assert.deepEqual(result, {merged: 1, failed: 1, skipped: 0});
  const line = call => `${call.command} ${call.args.join(' ')}`;
  assert.ok(calls.some(call => line(call) === 'git merge --abort'), 'провалившееся влитие не откатано');
  assert.ok(calls.some(call => line(call) === 'git merge --no-ff bug/2/grp_good'), 'следующая задача не влита');
  const failedUpdate = pool.calls.find(call => call.sql.includes("work_state='failed'"));
  assert.ok(failedUpdate, 'жалобы провалившейся задачи не помечены сбоем');
  assert.deepEqual(failedUpdate.params[1], [bad.report_id]);
  assert.match(String(failedUpdate.params[2]), /не влилась/);
  const note = pool.calls.find(call => call.sql.includes('UPDATE bug_batches'));
  assert.match(String(note.params[3]), /не влились: grp_bad/, 'в note — строка про сбой');
  assert.equal(note.params[2], true, 'задачи закрыты — итерация закончена');
});

test('интегратор: пока задача в работе, итерация не закрывается', async () => {
  const rows = [doneRow({group_id: 'grp_1'}), taskRow({group_id: 'grp_2', work_state: 'running', status: 'working'})];
  const pool = integratePool(rows);
  const {run} = stubStep(() => ({ok: true}));
  const result = await integrateBatch(pool, 'main_workspace', 'bat_1', {run, repo: '/tmp/fake-repo'});
  assert.deepEqual(result, {merged: 1, failed: 0, skipped: 1});
  const update = pool.calls.find(call => call.sql.includes('UPDATE bug_batches'));
  assert.equal(update.params[2], false, 'итерация ждёт работающую задачу');
});

// ───────────────────── цикл пачек на фейковом пуле ─────────────────────
// Фейковая база цикла: итерации и их жалобы. Выборку повторяем по смыслу SQL —
// окно отмены, статус и состояние жалоб, — чтобы тест проверял поведение
// («что попадёт в работу»), а не текст запроса. Порядок — как в службе: по
// времени среза, старые первыми.
const cycleDb = ({batches = [], reports = []} = {}) => {
  const bySlicedAt = (a, b) => new Date(a.sliced_at || 0) - new Date(b.sliced_at || 0)
    || String(a.batch_id).localeCompare(String(b.batch_id));
  const ownOf = batch => reports.filter(row => row.batch_id === batch.batch_id);
  // Занятые слоты — как в службе: по задачам (группа или одиночная жалоба),
  // а не по числу жалоб.
  const busySlots = own => new Set(own.filter(row => row.work_state === 'running')
    .map(row => row.group_id || row.report_id)).size;
  return fakePool((sql, params) => {
    if (sql.includes('cancel_until <=')) {
      const now = new Date(params[1]).getTime();
      return batches
        .filter(batch => batch.status === 'cut')
        .filter(batch => !batch.cancel_until || new Date(batch.cancel_until).getTime() <= now)
        .sort(bySlicedAt)
        .slice(0, 1)
        .map(batch => ({batch_id: batch.batch_id}));
    }
    // Добор слотов: итерация в работе, есть ждущая задача и есть свободное место.
    if (sql.includes("COALESCE(r.work_state,'idle')")) {
      const cap = Number(params[1]);
      return batches
        .filter(batch => batch.status === 'running')
        .filter(batch => {
          const own = ownOf(batch);
          const waiting = own.some(row => !['running', 'done', 'failed'].includes(String(row.work_state || 'idle')));
          return waiting && busySlots(own) < cap;
        })
        .sort(bySlicedAt)
        .slice(0, 1)
        .map(batch => ({batch_id: batch.batch_id}));
    }
    if (sql.includes('NOT EXISTS')) {
      return batches
        .filter(batch => batch.status === 'running')
        .filter(batch => {
          const own = ownOf(batch);
          return own.length > 0
            && own.every(row => ['done', 'failed'].includes(String(row.work_state || '')));
        })
        .sort(bySlicedAt)
        .slice(0, 1)
        .map(batch => ({batch_id: batch.batch_id}));
    }
    return [];
  });
};

// Заглушки шагов: настоящий запуск поднял бы живого агента, настоящий
// интегратор — живой git. Запоминаем, кого позвали.
const stubCycle = ({started = 1} = {}) => {
  const dispatched = [];
  const integrated = [];
  return {
    dispatched,
    integrated,
    dispatch: async (pool, workspace, batchId) => {
      dispatched.push(batchId);
      return {started, failed: 0, queued: 0};
    },
    integrate: async (pool, workspace, batchId) => {
      integrated.push(batchId);
      return {merged: 1, failed: 0, skipped: 0};
    },
  };
};

const NOW = new Date('2026-12-02T10:00:00Z');
const cutBatch = (batchId, extra = {}) => ({
  batch_id: batchId, status: 'cut', sliced_at: new Date(BASE), cancel_until: new Date(BASE), ...extra,
});
const runningBatch = (batchId, extra = {}) => ({
  batch_id: batchId, status: 'running', sliced_at: new Date(BASE), cancel_until: null, ...extra,
});
const reportOf = (batchId, workState, id = 'r') => ({
  batch_id: batchId, report_id: `${batchId}_${id}`, group_id: null, work_state: workState,
});

test('цикл: истёкшее окно отмены — итерация запускается', async () => {
  const pool = cycleDb({
    batches: [cutBatch('bat_1', {cancel_until: new Date(NOW.getTime() - 1000)})],
    reports: [reportOf('bat_1', 'queued')],
  });
  const stub = stubCycle();
  const result = await runCycle(pool, 'main_workspace', {now: NOW, ...stub});
  assert.equal(result.dispatched, 'bat_1');
  assert.deepEqual(stub.dispatched, ['bat_1']);
  assert.deepEqual(stub.integrated, []);
});

test('цикл: окно отмены ещё идёт — итерация не запускается', async () => {
  const pool = cycleDb({
    batches: [cutBatch('bat_1', {cancel_until: new Date(NOW.getTime() + 60 * 1000)})],
    reports: [reportOf('bat_1', 'queued')],
  });
  const stub = stubCycle();
  const result = await runCycle(pool, 'main_workspace', {now: NOW, ...stub});
  assert.equal(result.dispatched, null);
  assert.deepEqual(stub.dispatched, [], 'агенты не поднимались');
});

test('цикл: критичная итерация без окна отмены уходит сразу', async () => {
  const pool = cycleDb({
    batches: [cutBatch('bat_crit', {cancel_until: null})],
    reports: [reportOf('bat_crit', 'queued')],
  });
  const stub = stubCycle();
  const result = await runCycle(pool, 'main_workspace', {now: NOW, ...stub});
  assert.equal(result.dispatched, 'bat_crit');
  assert.deepEqual(stub.dispatched, ['bat_crit']);
});

test('цикл: отменённая итерация в работу не поднимается', async () => {
  const pool = cycleDb({
    batches: [cutBatch('bat_1', {status: 'cancelled'})],
    reports: [reportOf('bat_1', 'queued')],
  });
  const stub = stubCycle();
  const result = await runCycle(pool, 'main_workspace', {now: NOW, ...stub});
  assert.deepEqual(result, {dispatched: null, replenished: null, integrated: null});
  assert.deepEqual(stub.dispatched, []);
});

test('цикл: все жалобы готовы — итерация вливается', async () => {
  const pool = cycleDb({
    batches: [runningBatch('bat_1')],
    reports: [reportOf('bat_1', 'done'), reportOf('bat_1', 'done')],
  });
  const stub = stubCycle();
  const result = await runCycle(pool, 'main_workspace', {now: NOW, ...stub});
  assert.equal(result.integrated, 'bat_1');
  assert.deepEqual(stub.integrated, ['bat_1']);
  assert.deepEqual(stub.dispatched, [], 'запускать нечего');
});

test('цикл: пока жалоба в работе, итерация не вливается', async () => {
  const pool = cycleDb({
    batches: [runningBatch('bat_1')],
    reports: [reportOf('bat_1', 'done'), reportOf('bat_1', 'running')],
  });
  const stub = stubCycle();
  const result = await runCycle(pool, 'main_workspace', {now: NOW, ...stub});
  assert.equal(result.integrated, null);
  assert.deepEqual(stub.integrated, []);
});

// Очередь внутри итерации: пока ни одна задача не работает, свободный
// глобальный слот (один) добирается тем же диспетчером, не дожидаясь конца
// итерации. Остальные задачи остаются в очереди.
test('цикл: свободный слот итерации добирается', async () => {
  const pool = cycleDb({
    batches: [runningBatch('bat_1')],
    reports: [reportOf('bat_1', 'idle', 'b'), reportOf('bat_1', 'idle', 'c')],
  });
  const stub = stubCycle();
  const result = await runCycle(pool, 'main_workspace', {now: NOW, ...stub});
  assert.equal(result.replenished, 'bat_1');
  assert.deepEqual(stub.dispatched, ['bat_1'], 'добор идёт через диспетчер итерации');
  assert.equal(result.integrated, null, 'пока задачи ждут, итерация не вливается');
});

test('цикл: при занятом слоте новые задачи не добираются', async () => {
  const pool = cycleDb({
    batches: [runningBatch('bat_1')],
    reports: [reportOf('bat_1', 'running', 'a'), reportOf('bat_1', 'idle', 'd')],
  });
  const stub = stubCycle();
  const result = await runCycle(pool, 'main_workspace', {now: NOW, ...stub});
  assert.equal(result.replenished, null);
  assert.deepEqual(stub.dispatched, [], 'слот занят — второй агент не поднимается');
});

test('цикл: dry показывает добор слота, но диспетчер не зовёт', async () => {
  const pool = cycleDb({
    batches: [runningBatch('bat_1')],
    reports: [reportOf('bat_1', 'idle', 'b')],
  });
  const stub = stubCycle();
  const result = await runCycle(pool, 'main_workspace', {now: NOW, dry: true, ...stub});
  assert.equal(result.replenished, 'bat_1');
  assert.deepEqual(stub.dispatched, [], 'агенты не поднимались');
  assert.equal(pool.calls.filter(call => /INSERT|UPDATE|DELETE/.test(call.sql)).length, 0,
    'пробный прогон не меняет базу');
});

test('цикл: dry ничего не меняет в базе и не зовёт шаги', async () => {
  const pool = cycleDb({
    batches: [cutBatch('bat_1', {cancel_until: null}), runningBatch('bat_2')],
    reports: [reportOf('bat_1', 'queued'), reportOf('bat_2', 'done')],
  });
  const stub = stubCycle();
  const result = await runCycle(pool, 'main_workspace', {now: NOW, dry: true, ...stub});
  // В dry поля — намерение, а не факт: видно, что было бы сделано.
  assert.deepEqual(result, {dispatched: 'bat_1', replenished: null, integrated: 'bat_2'});
  assert.deepEqual(stub.dispatched, [], 'агенты не поднимались');
  assert.deepEqual(stub.integrated, [], 'git не трогали');
  assert.equal(pool.calls.filter(call => /INSERT|UPDATE|DELETE/.test(call.sql)).length, 0,
    'пробный прогон не меняет базу');
});

test('цикл: не больше одной итерации за проход', async () => {
  const pool = cycleDb({
    batches: [
      cutBatch('bat_old', {sliced_at: new Date(BASE), cancel_until: null}),
      cutBatch('bat_new', {sliced_at: new Date(BASE + 60000), cancel_until: null}),
    ],
    reports: [reportOf('bat_old', 'queued'), reportOf('bat_new', 'queued')],
  });
  const stub = stubCycle();
  const result = await runCycle(pool, 'main_workspace', {now: NOW, ...stub});
  assert.deepEqual(stub.dispatched, ['bat_old'], 'первая по времени среза, остальные ждут');
  assert.equal(result.dispatched, 'bat_old');
});

test('цикл: сбой запуска не мешает вливанию', async () => {
  const pool = cycleDb({
    batches: [cutBatch('bat_1', {cancel_until: null}), runningBatch('bat_2')],
    reports: [reportOf('bat_1', 'queued'), reportOf('bat_2', 'done')],
  });
  const stub = stubCycle();
  const result = await runCycle(pool, 'main_workspace', {
    now: NOW,
    dispatch: async () => { throw new Error('OpenCode недоступен'); },
    integrate: stub.integrate,
  });
  assert.equal(result.dispatched, null);
  assert.equal(result.integrated, 'bat_2', 'вливание продолжилось');
  assert.deepEqual(stub.integrated, ['bat_2']);
});

test('цикл: нулевой запуск не считается запуском', async () => {
  const pool = cycleDb({
    batches: [cutBatch('bat_1', {cancel_until: null})],
    reports: [reportOf('bat_1', 'queued')],
  });
  const stub = stubCycle({started: 0});
  const result = await runCycle(pool, 'main_workspace', {now: NOW, ...stub});
  assert.equal(result.dispatched, null, 'итерация остаётся на следующий проход');
});
