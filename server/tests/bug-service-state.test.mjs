import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';

import {
  BUG_SERVICE_PAUSED, normalizeBugServiceState, readBugServiceState, setBugServicePaused,
} from '../src/bug-service-state.mjs';
import {readBugService, setBugServicePause, setBugServiceMode, startsBugWork, submitBugReport} from '../src/bug-store.mjs';
import {normalizeBugReport} from '../src/bug-rules.mjs';

// Единая пауза службы жалоб (Task 4 плана 2026-12-04). Ни базы, ни сети:
// поддельный пул отвечает по образцу SQL и хранит одну строку состояния и
// квитанции приёма. Так проверяются правила, а не PostgreSQL:
//   • при паузе отказ приходит ДО квитанции и строки жалобы;
//   • повтор уже принятого reportId паузу не обходит и второй строки не даёт;
//   • отсутствующая таблица не блокирует приём (миграция могла отстать);
//   • читать и переключать состояние может только администратор.

const reportId = () => 'bug_' + 'a'.repeat(32);

function fakeBugPool(options = {}) {
  const store = {
    paused: options.paused === true,
    pausedAt: options.pausedAt ?? null,
    pausedBy: options.pausedBy ?? null,
    note: options.note ?? null,
    receipts: new Map(),
    reports: [],
    calls: [],
    committed: 0,
    rolledBack: 0,
    seq: 0,
  };
  const author = options.author ?? {
    uid: 'u_author', email: 'u@test.local', display_name: 'Илья', role: 'admin', status: 'active', profile: {},
  };
  const stateRow = () => (store.paused || store.pausedAt || store.pausedBy
    ? [{paused: store.paused, paused_at: store.pausedAt, paused_by: store.pausedBy, note: store.note}]
    : []);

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
        if (options.missingTable) throw Object.assign(new Error('relation "bug_service_state" does not exist'), {code: '42P01'});
        return {rows: stateRow(), rowCount: 1};
      }
      if (text.startsWith('INSERT INTO bug_service_state')) {
        const [workspace_id, paused, paused_at, paused_by, note] = params;
        store.paused = paused === true;
        store.pausedAt = paused_at;
        store.pausedBy = paused_by;
        store.note = note;
        return {rows: stateRow(), rowCount: 1};
      }
      if (text.startsWith('INSERT INTO bug_report_receipts')) {
        const [operation_id, uid, request_hash] = params;
        if (store.receipts.has(operation_id)) return {rows: [], rowCount: 0};
        store.receipts.set(operation_id, {uid, request_hash, result: {}});
        return {rows: [{operation_id}], rowCount: 1};
      }
      if (text.includes('FROM bug_report_receipts WHERE operation_id=$1')) {
        const row = store.receipts.get(params[0]);
        return {rows: row ? [{uid: row.uid, request_hash: row.request_hash, result: row.result}] : [], rowCount: row ? 1 : 0};
      }
      if (text.includes('UPDATE bug_report_receipts SET result=$2::jsonb')) {
        const row = store.receipts.get(params[0]);
        if (row) row.result = JSON.parse(params[1]);
        return {rows: [], rowCount: row ? 1 : 0};
      }
      if (text.includes('count(*) AS n FROM bug_reports WHERE workspace_id=$1 AND uid=$2')) return {rows: [{n: '0'}], rowCount: 1};
      if (text.includes('SELECT b.report_id, b.status')) return {rows: [], rowCount: 0};
      if (text.startsWith('INSERT INTO bug_reports')) {
        store.seq += 1;
        const report_id = params[1];
        store.reports.push({report_id});
        return {rows: [{report_id}], rowCount: 1};
      }
      if (text.includes('JOIN bug_reports b')) return {rows: [{n: String(store.seq)}], rowCount: 1};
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

const input = (extra = {}) => ({
  reportId: reportId(), kind: 'complaint', screen: 'line', screenTitle: 'Линия',
  message: 'не открывается таблица', expected: '', tech: {}, ...extra,
});

const receiptHash = body => createHash('sha256').update(JSON.stringify(normalizeBugReport(body))).digest('hex');

test('миграция 054: повторный запуск безопасен, guard — две тестовые базы, без DROP', () => {
  const sql = readFileSync(new URL('../sql/054_bug_service_state.sql', import.meta.url), 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS bug_service_state/);
  assert.match(sql, /workspace_id\s+text\s+PRIMARY KEY/);
  assert.match(sql, /paused\s+boolean\s+NOT NULL DEFAULT false/);
  assert.match(sql, /paused_at\s+timestamptz/);
  assert.match(sql, /paused_by\s+text/);
  assert.match(sql, /note\s+text/);
  // Guard пишется двумя `<>`: legacy-guards.mjs подставляет имя временной базы
  // вместо последнего литерала. Форма NOT IN (...) ломала бы стенд (§29).
  assert.match(sql, /current_database\(\)<>'samosval_test' AND current_database\(\)<>'samosval_test_clean'/);
  assert.doesNotMatch(sql, /current_database\(\) NOT IN/);
  assert.doesNotMatch(sql, /DROP TABLE/);
});

test('состояние: строки нет — служба работает, время в миллисекундах', async () => {
  const {pool} = fakeBugPool();
  assert.deepEqual(await readBugServiceState(pool, 'ws'),
    {paused: false, pausedAt: null, pausedBy: null, note: null, mode: '1.0', agentCap: 3, autoStart: 0, autoAnalysis: false, autoRelease: false});
  const at = new Date('2026-12-04T10:00:00.000Z');
  assert.deepEqual(normalizeBugServiceState({paused: true, paused_at: at, paused_by: 'u1', note: 'обед'}),
    {paused: true, pausedAt: at.getTime(), pausedBy: 'u1', note: 'обед', mode: '1.0', agentCap: 3, autoStart: 0, autoAnalysis: false, autoRelease: false});
});

test('состояние: нет таблицы — приём не блокируется (миграция могла отстать)', async () => {
  const {pool} = fakeBugPool({missingTable: true});
  assert.deepEqual(await readBugServiceState(pool, 'ws'),
    {paused: false, pausedAt: null, pausedBy: null, note: null, mode: '1.0', agentCap: 3, autoStart: 0, autoAnalysis: false, autoRelease: false});
});

test('переключение: upsert одной строки, при снятии паузы причина и время очищаются', async () => {
  const {pool, store} = fakeBugPool();
  const paused = await setBugServicePaused(pool, 'ws', {paused: true, by: 'u_admin', note: 'останови на ночь'});
  assert.equal(paused.paused, true);
  assert.equal(paused.pausedBy, 'u_admin');
  assert.equal(paused.note, 'останови на ночь');
  assert.ok(paused.pausedAt > 0, 'время паузы заполнено');
  const upsert = store.calls.find(call => call.sql.startsWith('INSERT INTO bug_service_state'));
  assert.match(upsert.sql, /ON CONFLICT \(workspace_id\) DO UPDATE/);
  const played = await setBugServicePaused(pool, 'ws', {paused: false, by: 'u_admin'});
  assert.deepEqual(played, {paused: false, pausedAt: null, pausedBy: 'u_admin', note: null, mode: '1.0', agentCap: 3, autoStart: 0, autoAnalysis: false, autoRelease: false});
});

test('админский GET: не-администратору 403, администратору все поля службы', async () => {
  const worker = fakeBugPool({author: {uid: 'u1', role: 'worker', status: 'active', profile: {}}});
  await assert.rejects(() => readBugService(worker.pool, 'u1'), error => error.code === 'forbidden' && error.status === 403);
  const admin = fakeBugPool({paused: true, pausedAt: new Date(), pausedBy: 'u_admin', note: 'ночь'});
  const state = await readBugService(admin.pool, 'u_author');
  assert.deepEqual(Object.keys(state).sort(),
    ['agentCap', 'autoAnalysis', 'autoRelease', 'autoStart', 'mode', 'note', 'paused', 'pausedAt', 'pausedBy']);
  assert.equal(state.paused, true);
});

test('админский GET: неактивная учётная запись тоже получает 403', async () => {
  const {pool} = fakeBugPool({author: {uid: 'u1', role: 'admin', status: 'blocked', profile: {}}});
  await assert.rejects(() => readBugService(pool, 'u1'), error => error.status === 403);
});

test('пауза: не-администратор не переключает и строка не пишется', async () => {
  const {pool, store} = fakeBugPool({author: {uid: 'u1', role: 'worker', status: 'active', profile: {}}});
  await assert.rejects(() => setBugServicePause(pool, 'u1', {paused: true}), error => error.status === 403);
  assert.equal(store.calls.some(call => call.sql.startsWith('INSERT INTO bug_service_state')), false);
  assert.equal(store.rolledBack, 1, 'транзакция отменена');
});

test('приём: при паузе отказ bug-service-paused до квитанции и строки жалобы', async () => {
  const {pool, store} = fakeBugPool({paused: true, note: 'остановлено'});
  const body = input();
  await assert.rejects(() => submitBugReport(pool, 'u_author', body), error => {
    assert.equal(error.code, BUG_SERVICE_PAUSED);
    assert.equal(error.status, 503);
    return true;
  });
  assert.equal(store.calls.some(call => call.sql.startsWith('INSERT INTO bug_report_receipts')), false,
    'квитанция не создаётся');
  assert.equal(store.calls.some(call => call.sql.startsWith('INSERT INTO bug_reports')), false,
    'строка жалобы не создаётся');
  assert.equal(store.reports.length, 0);
  assert.equal(store.rolledBack, 1);
});

test('приём: повтор уже принятой жалобы при паузе возвращает прежнюю квитанцию без новой строки', async () => {
  const {pool, store} = fakeBugPool();
  const body = input();
  const first = await submitBugReport(pool, 'u_author', body);
  assert.equal(first.replayed, undefined);
  assert.equal(store.reports.length, 1);
  // Владелец нажал «Стоп» уже после приёма — телефон повторяет отправку.
  store.paused = true;
  const again = await submitBugReport(pool, 'u_author', body);
  assert.equal(again.replayed, true);
  assert.equal(again.number, first.number, 'номер тот же');
  assert.equal(store.reports.length, 1, 'вторая жалоба не создана');
  assert.equal(store.receipts.size, 1, 'вторая квитанция не создана');
});

test('приём: тот же reportId с другим текстом при паузе — operation-id-reused', async () => {
  const {pool, store} = fakeBugPool();
  const body = input();
  await submitBugReport(pool, 'u_author', body);
  store.paused = true;
  await assert.rejects(() => submitBugReport(pool, 'u_author', input({reportId: body.reportId, message: 'совсем другой текст'})),
    error => error.code === 'operation-id-reused' && error.status === 409);
  assert.equal(store.reports.length, 1);
});

test('приём: без паузы работает как раньше (квитанция, номер, новая строка)', async () => {
  const {pool, store} = fakeBugPool();
  const body = input();
  const result = await submitBugReport(pool, 'u_author', body);
  assert.deepEqual(result, {reportId: body.reportId, number: 1, status: 'new', duplicate: false});
  assert.equal(store.receipts.get(body.reportId).request_hash, receiptHash(body));
  assert.equal(store.reports.length, 1);
  assert.equal(store.committed, 1);
});

test('приём: без таблицы состояния жалоба принимается (пауза не могла быть включена)', async () => {
  const {pool, store} = fakeBugPool({missingTable: true});
  const result = await submitBugReport(pool, 'u_author', input());
  assert.equal(result.status, 'new');
  assert.equal(store.reports.length, 1);
});

test('правило «начало работы»: запуск, доработка, выпуск и добавление в пачку — да, отмена и архив — нет', () => {
  for (const type of ['bug.analyze', 'bug.launch', 'bug.rework', 'bug.release', 'bug.batchAdd', 'plan.start']) {
    assert.equal(startsBugWork(type), true, type);
  }
  for (const type of ['bug.batchCancel', 'bug.done', 'bug.reject', 'bug.cancel',
    'bug.duplicate', 'bug.restore', 'bug.rescore', 'bug.comment', 'bug.split', 'plan.drop']) {
    assert.equal(startsBugWork(type), false, type);
  }
});

// Один чат на все жалобы (жалоба №15, 04.12.2026): служба запоминает сессию
// OpenCode и продолжает её, а не создаёт новый чат на каждую пачку.
import {readWorkSession, writeWorkSession} from '../src/bug-service-state.mjs';

test('один чат: сохранённая сессия читается, отсутствие строки — null', async () => {
  const saved = {query: async () => ({rows: [{work_session_id: 'ses_shared'}], rowCount: 1})};
  assert.equal(await readWorkSession(saved, 'ws'), 'ses_shared');
  const empty = {query: async () => ({rows: [], rowCount: 0})};
  assert.equal(await readWorkSession(empty, 'ws'), null);
});

test('один чат: без колонки (миграция отстала) служба работает как раньше', async () => {
  const stale = {query: async () => { throw Object.assign(new Error('column does not exist'), {code: '42703'}); }};
  assert.equal(await readWorkSession(stale, 'ws'), null);
  assert.equal(await writeWorkSession(stale, 'ws', 'ses_new'), false);
  const missing = {query: async () => { throw Object.assign(new Error('no table'), {code: '42P01'}); }};
  assert.equal(await readWorkSession(missing, 'ws'), null);
});

test('один чат: новая сессия записывается upsert-ом, пауза не сбрасывается', async () => {
  const calls = [];
  const pool = {query: async (sql, params = []) => { calls.push({sql: String(sql), params}); return {rows: [], rowCount: 1}; }};
  assert.equal(await writeWorkSession(pool, 'ws', ' ses_shared '), true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /ON CONFLICT \(workspace_id\) DO UPDATE/);
  assert.doesNotMatch(calls[0].sql, /paused/, 'пауза и её автор не перезаписываются');
  assert.deepEqual(calls[0].params, ['ws', 'ses_shared'], 'id обрезан по краям');
  assert.equal(await writeWorkSession(pool, 'ws', ''), false, 'пустой id не пишется');
  assert.equal(calls.length, 1);
});

// ─────────────── режим «Жалобы 2.0 / 1.0» (миграция 060, 05.12.2026) ───────────────

test('миграция 060: аддитивная, с защитой тестовой базы и без DROP', () => {
  const sql = readFileSync(new URL('../sql/060_bug_mode.sql', import.meta.url), 'utf8');
  assert.match(sql, /ADD COLUMN IF NOT EXISTS bug_mode text/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS agent_cap integer/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS auto_start integer/);
  assert.match(sql, /current_database\(\)<>'samosval_test' AND current_database\(\)<>'samosval_test_clean'/);
  assert.doesNotMatch(sql, /DROP TABLE|DROP COLUMN/);
});

function modePool({mode = null, cap = null, auto = null, rows = null, failRead = false} = {}) {
  const store = {mode, cap, auto, calls: []};
  const client = {
    release() {},
    async query(sql, params = []) {
      const text = String(sql).replace(/\s+/g, ' ').trim();
      store.calls.push({sql: text, params});
      if (/^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)/.test(text)) return {rows: [], rowCount: 0};
      if (text.includes('FROM app_users WHERE uid=$1')) {
        return {rows: [{uid: 'u_admin', role: 'admin', status: 'active', profile: {}}], rowCount: 1};
      }
      if (text.includes('pg_advisory_xact_lock')) return {rows: [{pg_advisory_xact_lock: null}], rowCount: 1};
      if (text.includes('FROM bug_service_state')) {
        if (failRead && text.includes('bug_mode')) throw Object.assign(new Error('column "bug_mode" does not exist'), {code: '42703'});
        if (failRead) return {rows: [{paused: false, paused_at: null, paused_by: null, note: null}], rowCount: 1};
        return {rows: rows || (store.mode ? [{paused: false, paused_at: null, paused_by: null, note: null,
          bug_mode: store.mode, agent_cap: store.cap, auto_start: store.auto}] : []), rowCount: 1};
      }
      if (text.startsWith('INSERT INTO bug_service_state')) {
        const [, nextMode, nextCap, nextAuto] = params;
        store.mode = nextMode; store.cap = nextCap; store.auto = nextAuto;
        return {rows: [{paused: false, paused_at: null, paused_by: null, note: null,
          bug_mode: nextMode, agent_cap: nextCap, auto_start: nextAuto}], rowCount: 1};
      }
      return {rows: [], rowCount: 0};
    },
  };
  return {store, pool: {async connect() { return client; }, async query(sql, params = []) { return client.query(sql, params); }}};
}

test('режим: владелец переключает 2.0 и обратно 1.0, настройки сохраняются', async () => {
  const {pool, store} = modePool();
  const on = await setBugServiceMode(pool, 'u_admin', {mode: '2.0', agentCap: 4, autoStart: 5});
  assert.equal(on.mode, '2.0');
  assert.equal(on.agentCap, 4);
  assert.equal(on.autoStart, 5);
  const off = await setBugServiceMode(pool, 'u_admin', {mode: '1.0'});
  assert.equal(off.mode, '1.0');
  assert.equal(off.agentCap, 4, 'кап не сброшен переключением режима');
  assert.equal(store.calls.some(call => call.sql.startsWith('INSERT INTO bug_service_state')), true);
});

test('режим: не-администратору 403 и запись не идёт', async () => {
  const {pool, store} = modePool();
  const client = await pool.connect();
  const original = client.query.bind(client);
  client.query = async (sql, params) => {
    const text = String(sql);
    if (text.includes('FROM app_users WHERE uid=$1')) return {rows: [{uid: 'u1', role: 'worker', status: 'active', profile: {}}], rowCount: 1};
    return original(sql, params);
  };
  await assert.rejects(() => setBugServiceMode(pool, 'u1', {mode: '2.0'}), error => error.status === 403);
  assert.equal(store.calls.some(call => call.sql.startsWith('INSERT INTO bug_service_state')), false);
});

test('режим: колонки 060 ещё нет — GET отдаёт 1.0 и не падает', async () => {
  const {pool} = modePool({failRead: true});
  const state = await readBugService(pool, 'u_admin');
  assert.equal(state.mode, '1.0');
  assert.equal(state.agentCap, 3);
  assert.equal(state.autoStart, 0);
});
