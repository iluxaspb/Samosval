import assert from 'node:assert/strict';
import test from 'node:test';

import {runOnce as workRunOnce} from './bug-work.mjs';
import {dispatchBatch, sliceBatch} from './bug-batch.mjs';
import {claimReport, mullChecked} from './bug-diagnose.mjs';
import {runOnce as planRunOnce} from './bug-plan.mjs';

// Пауза службы жалоб в службах на хосте (Task 4 плана 2026-12-04).
// Без базы, сети и OpenCode: поддельный пул отвечает по образцу SQL. Главное
// правило: при паузе служба не берёт новую работу, но уже начатую не бросает
// (опрос сессий, закрытие готовых и уборка архива идут до проверки паузы).
process.env.SAMOSVAL_OPENCODE_URL = 'http://127.0.0.1:9';
process.env.SAMOSVAL_BUG_ARCHIVE_FILE = '/tmp/opencode/bug-service-pause-archive.md';

function fakePool(handler = () => []) {
  const calls = [];
  const client = {
    release() {},
    async query(sql, params = []) {
      const text = String(sql);
      calls.push({sql: text, params});
      const rows = handler(text, params) || [];
      return {rows, rowCount: rows.length};
    },
  };
  return {
    calls,
    pool: {
      async connect() { return client; },
      async query(sql, params = []) { return client.query(sql, params); },
    },
  };
}

const state = (paused, note = null) => [{paused, paused_at: paused ? new Date() : null, paused_by: paused ? 'u_admin' : null, note}];
const report = (extra = {}) => ({
  report_id: 'r1', status: 'working', category: 'bug', author_name: 'Илья', author_role: 'admin',
  screen: 'line', screen_title: 'Линия', message: 'не открывается таблица', expected: null,
  tech: {}, version: '1.17.48', build: 'abc12345', diagnosis: null, candidate: null, decision: null,
  work_session_id: null, work_state: 'idle', work_stage: null, number: 4, notes: [], ...extra,
});

const picked = calls => calls.some(call => call.sql.includes('b.status=ANY($2::text[])'));

test('служба работы: при паузе не выбирает задачу, но опрос и уборку делает', async () => {
  const {pool, calls} = fakePool(sql => (sql.includes('FROM bug_service_state') ? state(true, 'ночь') : []));
  const result = await workRunOnce(pool, 'ws');
  assert.equal(result.paused, true);
  assert.equal(result.started, null);
  assert.equal(picked(calls), false, 'очередь не выбиралась');
  assert.equal(calls.some(call => /INSERT INTO bug_task_lease|UPDATE bug_task_lease/.test(call.sql)), false,
    'слот не занимался');
  const heartbeat = calls.find(call => call.sql.includes('INSERT INTO bug_worker_state'));
  assert.match(String(heartbeat.params[1]), /паузе/);
});

test('служба работы: без паузы очередь выбирается как раньше', async () => {
  const {pool, calls} = fakePool(sql => (sql.includes('FROM bug_service_state') ? [] : []));
  await workRunOnce(pool, 'ws');
  assert.equal(picked(calls), true, 'без паузы служба ищет задачу');
});

test('служба работы: пауза, включённая после claim, не поднимает сессию и возвращает слот', async () => {
  let stateReads = 0;
  const {pool, calls} = fakePool(sql => {
    if (sql.includes('FROM bug_service_state')) {
      stateReads += 1;
      // Первая проверка — до выбора задачи (ещё работаем), вторая — перед сессией.
      return stateReads >= 2 ? state(true, 'нажали стоп') : [];
    }
    if (sql.includes('work_session_id IS NOT NULL')) return [];
    if (sql.includes('b.status=ANY($2::text[])')) return [report()];
    if (sql.includes('FROM bug_task_lease')) return [];
    if (sql.includes('INSERT INTO bug_task_lease')) {
      return [{workspace_id: 'ws', task_key: 'single:work:r1', kind: 'work', report_ids: ['r1'],
        state: 'claimed', session_id: null, fencing_token: 1, reason: null}];
    }
    if (sql.includes('UPDATE bug_task_lease')) return [{fencing_token: 1}];
    return [];
  });
  const result = await workRunOnce(pool, 'ws');
  assert.equal(result.paused, true);
  assert.equal(result.started, null);
  const release = calls.find(call => call.sql.includes('UPDATE bug_task_lease'));
  assert.ok(release, 'слот возвращён');
  assert.match(String(release.params[3]), /паузе/);
});

test('служба пачек: при паузе срез не создаёт итерацию', async () => {
  const {pool, calls} = fakePool(sql => (sql.includes('FROM bug_service_state') ? state(true) : []));
  const result = await sliceBatch(pool, 'ws');
  assert.equal(result, null);
  assert.equal(calls.some(call => call.sql.includes('INSERT INTO bug_batches')), false, 'итерация не создана');
  assert.equal(calls.some(call => call.sql.includes('FOR UPDATE')), false, 'жалобы не блокировались');
});

test('служба пачек: при паузе диспетчер не поднимает сессию', async () => {
  const ocCalls = [];
  const {pool} = fakePool(sql => {
    if (sql.includes('FROM bug_service_state')) return state(true, 'стоп');
    if (sql.includes('FROM bug_batches WHERE workspace_id=$1) t')) return [{status: 'cut', number: 1}];
    return [];
  });
  const result = await dispatchBatch(pool, 'ws', 'bat_1', {oc: async (...args) => { ocCalls.push(args); }});
  assert.deepEqual(result, {started: 0, failed: 0, queued: 0});
  assert.equal(ocCalls.length, 0, 'OpenCode не вызывался');
});

test('разборщик: claim жалобы закрыт паузой в том же запросе', async () => {
  const {pool, calls} = fakePool(() => []);
  assert.equal(await claimReport(pool, 'ws'), null);
  const claim = calls.find(call => call.sql.includes("status='new'") && call.sql.includes('FOR UPDATE SKIP LOCKED'));
  assert.ok(claim, 'запрос claim выполнен');
  assert.match(claim.sql, /NOT EXISTS \(SELECT 1 FROM bug_service_state s/);
  assert.match(claim.sql, /s\.paused/);
});

test('разборщик: доразбор старых жалоб тоже закрыт паузой', async () => {
  const {pool, calls} = fakePool(() => []);
  const map = {elements: [{id: 'e1', name: 'Таблица'}]};
  assert.equal(await mullChecked(pool, 'ws', map), 0);
  const select = calls.find(call => call.sql.includes("status='checked'") && call.sql.includes("understanding"));
  assert.ok(select, 'запрос доразбора выполнен');
  assert.match(select.sql, /NOT EXISTS \(SELECT 1 FROM bug_service_state s/);
});

test('служба плана: при паузе сообщения не разбираются и модель не зовётся', async () => {
  let asked = 0;
  const {pool, calls} = fakePool(sql => (sql.includes('FROM bug_service_state') ? state(true, 'ночь') : []));
  const result = await planRunOnce(pool, 'ws', {ask: async () => { asked += 1; return '{}'; }});
  assert.deepEqual(result, {merged: 0, created: 0, paused: true});
  assert.equal(asked, 0, 'модель не вызывалась');
  assert.equal(calls.some(call => call.sql.includes("kind='plan' AND plan_state='new'")), false,
    'очередь плана не читалась');
});
