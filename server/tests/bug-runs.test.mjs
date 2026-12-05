import test from 'node:test';
import assert from 'node:assert/strict';

import {requestBugRun, runPayload} from '../src/bug-runs.mjs';

// Юнит-проверки договора заявки на пачку (решение владельца 04.12.2026).
// База и сеть подменены: здесь только правила заявки и вид ответа для админки.

// Жалоба №75 (06.12.2026): выпуск — постоянная настройка службы. Раньше его
// присылала кнопка из памяти браузера, и одно нажатие включало публикацию
// навсегда. Теперь тело запроса не влияет: только настройка в базе.
function runPool({release = false, ready = 2} = {}) {
  const inserts = [];
  const client = {
    async query(sql, params = []) {
      const text = String(sql);
      if (/FROM app_users/.test(text)) {
        return {rows: [{uid: 'admin_1', role: 'admin', status: 'active', profile: {}}], rowCount: 1};
      }
      if (/FROM bug_service_state/.test(text)) {
        return {rows: [{paused: false, paused_at: null, paused_by: null, note: null,
          bug_mode: '2.0', agent_cap: 3, auto_start: 0, auto_analysis: true,
          auto_release: release}], rowCount: 1};
      }
      if (/FROM bug_runs/.test(text)) return {rows: [], rowCount: 0};
      if (/SELECT report_id FROM bug_reports/.test(text)) {
        return {rows: Array.from({length: ready}, (_, i) => ({report_id: 'bug_' + i})), rowCount: ready};
      }
      if (/INSERT INTO bug_runs/.test(text)) {
        inserts.push(params);
        return {rows: [{run_id: params[0], status: 'queued', release_after: params[3],
          report_ids: JSON.parse(params[4]), requested_by: params[2], created_at: new Date(0)}], rowCount: 1};
      }
      return {rows: [], rowCount: 0};
    },
    release() {},
  };
  return {pool: {connect: async () => client}, inserts};
}

test('requestBugRun: выпуск берётся из настройки службы', async () => {
  const on = runPool({release: true});
  const started = await requestBugRun(on.pool, 'admin_1');
  assert.equal(started.run.release, true, 'включённая настройка выпускает');
  assert.equal(on.inserts[0][3], true);

  const off = runPool({release: false});
  const waiting = await requestBugRun(off.pool, 'admin_1');
  assert.equal(waiting.run.release, false, 'выключенная настройка ждёт подтверждения');
  assert.equal(off.inserts[0][3], false);
});

test('requestBugRun: тело запроса больше не задаёт выпуск', async () => {
  // Старый браузер мог бы прислать release:true — служба обязана его
  // игнорировать: источник правды один, настройка в базе.
  const {pool, inserts} = runPool({release: false});
  await requestBugRun(pool, 'admin_1', {release: true});
  assert.equal(inserts[0][3], false);
});

test('runPayload: пустая строка — null', () => {
  assert.equal(runPayload(null), null);
  assert.equal(runPayload(undefined), null);
});

test('runPayload: число жалоб, флаг выпуска и время в миллисекундах', () => {
  const createdAt = new Date('2026-12-04T04:30:00.000Z');
  const payload = runPayload({
    run_id: 'run_1',
    status: 'running',
    release_after: true,
    report_ids: ['bug_a', 'bug_b', 'bug_c'],
    requested_by: 'admin_1',
    session_id: 'ses_1',
    note: 'в работе 3',
    created_at: createdAt,
    started_at: createdAt,
    finished_at: null,
  });
  assert.deepEqual(payload, {
    runId: 'run_1',
    status: 'running',
    release: true,
    count: 3,
    requestedBy: 'admin_1',
    sessionId: 'ses_1',
    note: 'в работе 3',
    createdAt: createdAt.getTime(),
    startedAt: createdAt.getTime(),
    finishedAt: null,
  });
});

test('runPayload: report_ids не массив — ноль жалоб, а не падение', () => {
  const payload = runPayload({run_id: 'run_2', status: 'queued', report_ids: null});
  assert.equal(payload.count, 0);
  assert.equal(payload.release, false);
  assert.equal(payload.finishedAt, null);
});
