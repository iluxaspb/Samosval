import assert from 'node:assert/strict';
import test from 'node:test';
import {sessionState, pollRunning} from './bug-work.mjs';

// Контракт OpenCode v2.3.2 подтверждён read-only снимком локального API
// (GET /api/session по 50 сессиям):
//  - Session.Info.outcome — реальное строковое поле; у 49 завершённых сессий
//    значение 'succeeded', у единственной работающей поле ОТСУТСТВУЕТ.
//    Литералы 'failed'/'interrupted' не наблюдались и здесь не выдумываются:
//    любой присутствующий outcome — завершение, успех только 'succeeded'.
//  - time.busy и time.idle — ЧИСЛОВЫЕ timestamps, не boolean. У завершённой
//    сессии есть оба, idle позже busy; у работающей time.idle нет.
//
// Раньше служба проверяла `time.busy === true`, поэтому «работает» никогда не
// определялось, а `terminal` был жёстко false — задача не могла закрыться.

const withFetch = async (payload, callback) => {
  const previous = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify(payload));
  try { return await callback(); } finally { globalThis.fetch = previous; }
};

// Заглушка живой сессии: строка жалобы в работе и пустая таблица слота.
const runningPool = (report = {}) => {
  const calls = [];
  return {
    calls,
    async query(sql, params = []) {
      calls.push({sql, params});
      if (sql.includes("work_state='running' AND work_session_id IS NOT NULL")) {
        return {rows: [{
          report_id: 'bug_x', status: 'working', batch_id: null, message: 'x',
          work_session_id: 'ses_x', work_state: 'running', work_stage: null,
          decision: null, candidate: null, number: 1, ...report,
        }]};
      }
      return {rows: [], rowCount: 0};
    },
  };
};

const ANSWER = 'Готово.\n```json\n{"summary":"исправлено","files":[],"tests":[]}\n```';

test('terminal: присутствующий outcome — завершение, succeeded — успех', async () => {
  const done = await withFetch({data: {time: {busy: 100, idle: 200}, outcome: 'succeeded'}},
    () => sessionState('ses_done'));
  assert.equal(done.outcome, 'succeeded');
  assert.equal(done.terminal, true);
  assert.equal(done.succeeded, true);
  assert.equal(done.busy, false);

  // Ненаблюдавшиеся литералы не выдумываем, но и не считаем успехом.
  const other = await withFetch({data: {time: {busy: 100, idle: 200}, outcome: 'runtime-value'}},
    () => sessionState('ses_other'));
  assert.equal(other.terminal, true);
  assert.equal(other.succeeded, false);
  assert.equal(other.busy, false);
});

test('busy: работающая сессия — числовой time.busy без более позднего idle', async () => {
  const busy = await withFetch({data: {time: {busy: 1_700_000_000_000}}}, () => sessionState('ses_busy'));
  assert.equal(busy.terminal, false);
  assert.equal(busy.succeeded, false);
  assert.equal(busy.busy, true, 'числовой time.busy означает «работает»');

  // boolean time.busy контрактом не является: true не должен включать «работает».
  const legacy = await withFetch({data: {time: {busy: true}}}, () => sessionState('ses_legacy'));
  assert.equal(legacy.busy, false);
});

test('завершённая сессия без outcome не считается работающей', async () => {
  // idle позже busy — сессия уже не работает, даже если outcome почему-то пуст.
  const state = await withFetch({data: {time: {busy: 100, idle: 200}}}, () => sessionState('ses_idle'));
  assert.equal(state.terminal, false);
  assert.equal(state.busy, false);
});

test('нет outcome и нет busy — не terminal и не busy (fail-closed)', async () => {
  for (const payload of [{data: {}}, {data: {time: {}}}, {}]) {
    const state = await withFetch(payload, () => sessionState('ses_empty'));
    assert.equal(state.terminal, false);
    assert.equal(state.busy, false);
  }
});

test('pollRunning завершает задачу после подтверждённого успеха', async () => {
  const pool = runningPool();
  await pollRunning(pool, 'ws', {
    state: async () => ({busy: false, terminal: true, succeeded: true, outcome: 'succeeded'}),
    messages: async () => [{type: 'assistant', content: [{type: 'text', text: ANSWER}]}],
  });
  assert.ok(pool.calls.some(call => call.sql.includes("work_state='done'")), 'жалоба должна стать готовой');
  assert.equal(pool.calls.some(call => call.sql.includes("work_state='failed'")), false);
});

test('pollRunning делает видимый провал при terminal outcome≠succeeded', async () => {
  const pool = runningPool();
  await pollRunning(pool, 'ws', {
    state: async () => ({busy: false, terminal: true, succeeded: false, outcome: 'runtime-value'}),
    messages: async () => [],
  });
  const failed = pool.calls.find(call => call.sql.includes("work_state='failed'"));
  assert.ok(failed, 'неуспешный исход должен быть видимым провалом, а не вечным running');
  assert.match(String(failed.params[2]), /runtime-value/);
  assert.equal(pool.calls.some(call => call.sql.includes("work_state='done'")), false);
});

test('pollRunning оставляет задачу в работе при busy', async () => {
  const pool = runningPool();
  await pollRunning(pool, 'ws', {
    state: async () => ({busy: true, terminal: false, succeeded: false, outcome: null}),
    messages: async () => [],
  });
  assert.equal(pool.calls.some(call => /work_state='done'|work_state='failed'/.test(call.sql)), false);
});

test('pollRunning не финализирует задачу без подтверждённого исхода', async () => {
  const pool = runningPool();
  await pollRunning(pool, 'ws', {
    state: async () => ({busy: false, terminal: false, succeeded: false, outcome: null}),
    messages: async () => [],
  });
  assert.equal(pool.calls.some(call => /work_state='done'|work_state='failed'/.test(call.sql)), false);
});

// Жалоба №30–31 (04.12.2026): чат «Жалобы самосвалы» переиспользуется, и поле
// outcome остаётся от прошлого запуска. Из-за этого служба считала работающую
// сессию завершённой и закрывала заявку текстом середины работы.
test('переиспользуемый чат: outcome от прошлого запуска не делает сессию завершённой', async () => {
  const state = await withFetch({data: {outcome: 'succeeded', time: {busy: 300, idle: 200}}},
    () => sessionState('ses_reused'));
  assert.equal(state.busy, true, 'busy новее idle — сессия ещё работает');
  assert.equal(state.terminal, false, 'пока сессия работает, итог не подтверждён');
  assert.equal(state.succeeded, true, 'исход прошлого запуска не теряем');
});

test('переиспользуемый чат: после остановки итог снова подтверждён', async () => {
  const state = await withFetch({data: {outcome: 'succeeded', time: {busy: 200, idle: 300}}},
    () => sessionState('ses_reused_done'));
  assert.equal(state.busy, false);
  assert.equal(state.terminal, true);
});
