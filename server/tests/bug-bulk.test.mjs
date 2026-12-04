// Массовые решения по жалобам (Task 7 плана 2026-12-04).
//
// Проверяем без базы: поддельный пул отвечает по образцу SQL и хранит
// квитанции/строки жалоб. Внутренняя операция подменяется шпионом, поэтому
// видно, сколько действий реально запущено и с какими производными id.
//
//   • пустой/кривой список — 400 до любой записи;
//   • каждый ID проверяется независимо, ответ — частичный;
//   • повтор того же id возвращает сохранённый результат и не повторяет
//     действия, другое тело — 409;
//   • группа жалоб даёт ровно одно действие (одна задача/один слот), а не
//     вторую сессию;
//   • архив/карантин/plan в массовые действия не берутся;
//   • пауза службы отклоняет всю пачку до запуска работы.

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {bulkBugOperation} from '../src/bug-store.mjs';
import {normalizeBugBulkOperation} from '../src/bug-rules.mjs';

const reportId = (letter = 'a') => 'bug_' + letter.repeat(32);
const groupId = 'grp_' + '1'.repeat(32);

function fakeBulkPool(options = {}) {
  const store = {
    paused: options.paused === true,
    receipts: new Map(),
    reports: new Map(),
    calls: [],
    committed: 0,
    rolledBack: 0,
  };
  const author = options.author ?? {
    uid: 'u_admin', email: 'admin@test.local', display_name: 'Илья',
    role: 'admin', status: 'active', profile: {},
  };
  const client = {
    release() {},
    async query(sql, params = []) {
      const text = String(sql).replace(/\s+/g, ' ').trim();
      store.calls.push({sql: text, params});
      if (text === 'COMMIT') { store.committed += 1; return {rows: [], rowCount: 0}; }
      if (text === 'ROLLBACK') { store.rolledBack += 1; return {rows: [], rowCount: 0}; }
      if (/^(BEGIN|SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)/.test(text)) return {rows: [], rowCount: 0};
      if (text.includes('FROM app_users WHERE uid=$1')) return {rows: [author], rowCount: 1};
      if (text.includes('pg_advisory_xact_lock')) return {rows: [{pg_advisory_xact_lock: null}], rowCount: 1};
      if (text.includes('FROM bug_service_state')) {
        return {rows: store.paused ? [{paused: true, paused_at: new Date(), paused_by: 'u_admin', note: 'ночь'}] : [], rowCount: 1};
      }
      if (text.startsWith('INSERT INTO bug_report_receipts')) {
        const [operation_id, uid, request_hash] = params;
        if (store.receipts.has(operation_id)) return {rows: [], rowCount: 0};
        store.receipts.set(operation_id, {uid, request_hash, result: {}});
        return {rows: [{operation_id}], rowCount: 1};
      }
      if (text.includes('FROM bug_report_receipts WHERE operation_id=$1')) {
        const row = store.receipts.get(params[0]);
        return {
          rows: row ? [{uid: row.uid, request_hash: row.request_hash, result: row.result}] : [],
          rowCount: row ? 1 : 0,
        };
      }
      if (text.includes('UPDATE bug_report_receipts SET result=$2::jsonb')) {
        const row = store.receipts.get(params[0]);
        if (row) row.result = JSON.parse(params[1]);
        return {rows: [], rowCount: row ? 1 : 0};
      }
      if (text.includes('FROM bug_reports b') && text.includes('report_id=ANY')) {
        const rows = params[1].map(id => store.reports.get(id)).filter(Boolean);
        return {rows, rowCount: rows.length};
      }
      return {rows: [], rowCount: 0};
    },
  };
  return {
    store,
    pool: {
      async connect() { return client; },
      async query(sql, params = []) { return client.query(sql, params); },
    },
  };
}

function addReport(store, id, extra = {}) {
  store.reports.set(id, {
    report_id: id, group_id: null, kind: 'complaint', archived_at: null,
    status: 'new', quarantined_at: null, number: store.reports.size + 1,
    ...extra,
  });
}

function spyOperation(calls) {
  return async (_pool, _uid, op) => {
    calls.push(op);
    return {outcome: 'confirmed', operationId: op.id, result: {reportId: op.reportId, status: 'working'}};
  };
}

const bulk = (ids, extra = {}) => ({id: 'bugop_' + 'f'.repeat(32), type: 'bug.launch', reportIds: ids, ...extra});

test('список жалоб: пустой, больше 100 и с повторами — 400 до записи', () => {
  assert.throws(() => normalizeBugBulkOperation({id: 'bulk_1', type: 'bug.launch', reportIds: []}),
    error => error.status === 400 && error.code === 'invalid-bug-operation');
  const many = Array.from({length: 101}, (_, index) => reportId(String.fromCharCode(97 + (index % 26))));
  assert.throws(() => normalizeBugBulkOperation({id: 'bulk_1', type: 'bug.launch', reportIds: many}),
    error => error.status === 400);
  const id = reportId();
  assert.throws(() => normalizeBugBulkOperation({id: 'bulk_1', type: 'bug.launch', reportIds: [id, id]}),
    error => error.status === 400);
});

test('«Отклонить» без причины и операция не над жалобой — 400', async () => {
  assert.throws(() => normalizeBugBulkOperation({id: 'bulk_1', type: 'bug.reject', reportIds: [reportId()]}),
    error => error.status === 400);
  const {pool, store} = fakeBulkPool();
  await assert.rejects(() => bulkBugOperation(pool, 'u_admin', bulk([reportId()], {type: 'plan.start'})),
    error => error.status === 400 && error.code === 'invalid-bug-operation');
  assert.equal(store.calls.length, 0, 'до базы дело не дошло');
});

test('каждый ID проверяется независимо: плохой не отменяет остальные', async () => {
  const {pool, store} = fakeBulkPool();
  const ok = reportId('a');
  const archived = reportId('b');
  const quarantined = reportId('c');
  const plan = reportId('d');
  const missing = reportId('e');
  addReport(store, ok);
  addReport(store, archived, {status: 'archived', archived_at: new Date()});
  addReport(store, quarantined, {quarantined_at: new Date()});
  addReport(store, plan, {kind: 'plan'});
  const calls = [];
  const result = await bulkBugOperation(pool, 'u_admin',
    bulk([missing, archived, quarantined, plan, ok]), {operation: spyOperation(calls)});
  assert.equal(result.outcome, 'partial');
  assert.deepEqual(result.accepted, [ok]);
  assert.deepEqual(result.rejected, [missing, archived, quarantined, plan]);
  assert.deepEqual(result.results.map(row => row.outcome),
    ['rejected', 'rejected', 'rejected', 'rejected', 'accepted']);
  assert.deepEqual(result.results.map(row => row.code),
    ['bug-report-not-found', 'bug-report-archived', 'bug-report-quarantined', 'invalid-bug-operation', undefined]);
  assert.equal(calls.length, 1, 'запущено ровно одно действие — по годной жалобе');
  assert.equal(calls[0].reportId, ok);
});

test('повтор того же id возвращает сохранённый результат и не запускает действие снова', async () => {
  const {pool, store} = fakeBulkPool();
  const id = reportId();
  addReport(store, id);
  const calls = [];
  const input = bulk([id]);
  const first = await bulkBugOperation(pool, 'u_admin', input, {operation: spyOperation(calls)});
  assert.equal(first.replayed, undefined);
  assert.equal(calls.length, 1);
  const again = await bulkBugOperation(pool, 'u_admin', input, {operation: spyOperation(calls)});
  assert.equal(again.replayed, true);
  assert.deepEqual(again.accepted, first.accepted);
  assert.equal(calls.length, 1, 'второй сессии/действия нет');
});

test('незавершённая пачка (сбой посреди) безопасно повторяется', async () => {
  const {pool, store} = fakeBulkPool();
  const id = reportId();
  addReport(store, id);
  const calls = [];
  const input = bulk([id]);
  await bulkBugOperation(pool, 'u_admin', input, {operation: spyOperation(calls)});
  assert.equal(calls.length, 1);
  // Имитируем падение после квитанции, но до финального результата: квитанция
  // есть, outcome пуст. Повтор обязан доиграть пачку, а не вернуть пустоту.
  store.receipts.get(input.id).result = {};
  const again = await bulkBugOperation(pool, 'u_admin', input, {operation: spyOperation(calls)});
  assert.equal(again.outcome, 'confirmed');
  assert.equal(calls.length, 2, 'элемент повторён идемпотентно');
  assert.equal(store.receipts.get(input.id).result.outcome, 'confirmed', 'результат сохранён');
});

test('тот же id с другим телом — 409 operation-id-reused', async () => {
  const {pool, store} = fakeBulkPool();
  const first = reportId('a');
  const second = reportId('b');
  addReport(store, first);
  addReport(store, second);
  const calls = [];
  await bulkBugOperation(pool, 'u_admin', bulk([first]), {operation: spyOperation(calls)});
  await assert.rejects(() => bulkBugOperation(pool, 'u_admin', bulk([second]), {operation: spyOperation(calls)}),
    error => error.status === 409 && error.code === 'operation-id-reused');
  assert.equal(calls.length, 1);
});

test('группа жалоб — одно действие и одна квитанция, а не две сессии', async () => {
  const {pool, store} = fakeBulkPool();
  const first = reportId('a');
  const second = reportId('b');
  addReport(store, first, {group_id: groupId, status: 'checked', number: 1});
  addReport(store, second, {group_id: groupId, status: 'checked', number: 2});
  const calls = [];
  const result = await bulkBugOperation(pool, 'u_admin', bulk([first, second]), {operation: spyOperation(calls)});
  assert.equal(calls.length, 1, 'на группу — ровно один запуск задачи');
  assert.equal(calls[0].reportId, first);
  assert.deepEqual(result.accepted, [first, second]);
  assert.equal(result.results[1].covered, true, 'вторая жалоба покрыта действием группы');
  // Производный id укладывается в предел схемы и не равен id пачки.
  assert.ok(calls[0].id.length <= 128);
  assert.match(calls[0].id, /^[A-Za-z0-9_-]+$/);
  assert.ok(calls[0].id.startsWith('bugop_'));
  assert.notEqual(calls[0].id, 'bugop_' + 'f'.repeat(32));
});

test('пауза службы: работа-начинающая пачка отклоняется целиком, действий нет', async () => {
  const {pool, store} = fakeBulkPool({paused: true});
  const id = reportId();
  addReport(store, id);
  const calls = [];
  await assert.rejects(() => bulkBugOperation(pool, 'u_admin', bulk([id]), {operation: spyOperation(calls)}),
    error => error.status === 503 && error.code === 'bug-service-paused');
  assert.equal(calls.length, 0, 'ни одна сессия не поднята');
  assert.equal(store.committed, 0, 'квитанция пачки не зафиксирована');
  assert.equal(store.rolledBack, 1);
});

test('не-администратор получает 403 и квитанцию не создаёт', async () => {
  const {pool, store} = fakeBulkPool({author: {uid: 'u1', role: 'worker', status: 'active', profile: {}}});
  addReport(store, reportId());
  const calls = [];
  await assert.rejects(() => bulkBugOperation(pool, 'u1', bulk([reportId()]), {operation: spyOperation(calls)}),
    error => error.status === 403 && error.code === 'forbidden');
  assert.equal(store.calls.some(call => call.sql.startsWith('INSERT INTO bug_report_receipts')), false);
  assert.equal(calls.length, 0);
});

test('маршрут POST /api/v1/bugs/bulk подключён к хранилищу', () => {
  const source = readFileSync(new URL('../src/index.mjs', import.meta.url), 'utf8');
  assert.match(source, /bulkBugOperation/);
  assert.match(source, /path==='\/api\/v1\/bugs\/bulk'&&req\.method==='POST'/);
});
