import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BUG_MODE_V1, BUG_MODE_V2,
  normalizeBugMode, normalizeAgentCap, normalizeAutoStart, normalizeAutoRelease,
  normalizeBugServiceState, readBugServiceState, writeBugMode, autoStartDue,
} from '../server/src/bug-service-state.mjs';

// Режим «Жалобы 2.0» (миграция 060). Без базы и сети: проверяются правила
// нормализации и запросы через поддельный клиент, как в bug-service-pause.

test('normalizeBugMode: неизвестное и отсутствующее — прежняя схема 1.0', () => {
  assert.equal(normalizeBugMode(undefined), BUG_MODE_V1);
  assert.equal(normalizeBugMode(null), BUG_MODE_V1);
  assert.equal(normalizeBugMode('что-то'), BUG_MODE_V1);
  assert.equal(normalizeBugMode('2.0'), BUG_MODE_V2);
  assert.equal(normalizeBugMode('1.0'), BUG_MODE_V1);
});

test('normalizeAgentCap: старт 3, границы 1..5', () => {
  assert.equal(normalizeAgentCap(undefined), 3);
  assert.equal(normalizeAgentCap(0), 1);
  assert.equal(normalizeAgentCap(99), 5);
  assert.equal(normalizeAgentCap(2.7), 2);
  assert.equal(normalizeAgentCap('4'), 4);
});

test('normalizeAutoStart: выключено по умолчанию, границы 0..20', () => {
  assert.equal(normalizeAutoStart(undefined), 0);
  assert.equal(normalizeAutoStart(-3), 0);
  assert.equal(normalizeAutoStart(50), 20);
  assert.equal(normalizeAutoStart(5), 5);
});

// Жалоба №75 (06.12.2026): «выпускать сразу» — постоянная настройка, а не
// выбор одной сессии. Пока миграции 063 нет, она выключена: публикация без
// подтверждения не должна включаться отставшей миграцией.
test('normalizeAutoRelease: включено только при явном true/1', () => {
  assert.equal(normalizeAutoRelease(undefined), false);
  assert.equal(normalizeAutoRelease(null), false);
  assert.equal(normalizeAutoRelease(false), false);
  assert.equal(normalizeAutoRelease('false'), false);
  assert.equal(normalizeAutoRelease(0), false);
  assert.equal(normalizeAutoRelease(true), true);
  assert.equal(normalizeAutoRelease('true'), true);
  assert.equal(normalizeAutoRelease(1), true);
});

test('normalizeBugServiceState: колонок режима нет — 1.0 и без автозапуска', () => {
  const state = normalizeBugServiceState({paused: true, paused_at: new Date(), paused_by: 'u1', note: 'ночь'});
  assert.equal(state.mode, BUG_MODE_V1);
  assert.equal(state.agentCap, 3);
  assert.equal(state.autoStart, 0);
  assert.equal(state.autoRelease, false, 'без миграции 063 выпуск не включается');
  assert.equal(state.paused, true);
});

test('normalizeBugServiceState: строка 2.0 читается целиком', () => {
  const state = normalizeBugServiceState({paused: false, bug_mode: '2.0', agent_cap: 4, auto_start: 5,
    auto_analysis: true, auto_release: true});
  assert.equal(state.mode, '2.0');
  assert.equal(state.agentCap, 4);
  assert.equal(state.autoStart, 5);
  assert.equal(state.autoRelease, true, 'настройка выпуска читается из базы');
});

test('readBugServiceState: колонок 060/061 нет — пауза читается, режим 1.0', async () => {
  const queries = [];
  const pool = {
    async query(sql) {
      queries.push(String(sql));
      if (String(sql).includes('bug_mode')) {
        throw Object.assign(new Error('column "bug_mode" does not exist'), {code: '42703'});
      }
      return {rows: [{paused: true, paused_at: new Date(), paused_by: 'u1', note: 'пауза'}]};
    },
  };
  const state = await readBugServiceState(pool, 'ws');
  assert.equal(queries.length, 4, 'после трёх 42703 читается только пауза');
  assert.equal(state.paused, true);
  assert.equal(state.mode, BUG_MODE_V1);
  assert.equal(state.autoAnalysis, false, 'без миграции 061 разбор выключен');
  assert.equal(state.autoRelease, false, 'без миграции 063 выпуск выключен');
});

function fakeClient(current = null) {
  const calls = [];
  return {
    calls,
    async query(sql, params = []) {
      const text = String(sql);
      calls.push({sql: text, params});
      if (/^SELECT bug_mode/.test(text)) {
        if (current === 'no-columns') throw Object.assign(new Error('42703'), {code: '42703'});
        return {rows: current ? [current] : [], rowCount: current ? 1 : 0};
      }
      if (/INSERT INTO bug_service_state/.test(text)) {
        return {rows: [{paused: false, paused_at: null, paused_by: null, note: null,
          bug_mode: params[1], agent_cap: params[2], auto_start: params[3],
          auto_analysis: params[4], auto_release: params[5]}], rowCount: 1};
      }
      return {rows: [], rowCount: 0};
    },
  };
}

test('writeBugMode: переданный кап сохраняется, режим нормализуется', async () => {
  const client = fakeClient({bug_mode: '2.0', agent_cap: 3, auto_start: 5});
  const state = await writeBugMode(client, 'ws', {mode: '2.0', agentCap: 4});
  assert.equal(state.mode, '2.0');
  assert.equal(state.agentCap, 4);
  assert.equal(state.autoStart, 5, 'автозапуск не передан — прежнее значение');
  const insert = client.calls.find(call => /INSERT INTO bug_service_state/.test(call.sql));
  assert.deepEqual(insert.params, ['ws', '2.0', 4, 5, true, false],
    'выпуск не передан — остаётся выключенным');
});

test('writeBugMode: галочка разбора сохраняется отдельно от режима', async () => {
  const client = fakeClient({bug_mode: '2.0', agent_cap: 3, auto_start: 5, auto_analysis: true});
  await writeBugMode(client, 'ws', {autoAnalysis: false});
  const insert = client.calls.find(call => /INSERT INTO bug_service_state/.test(call.sql));
  assert.deepEqual(insert.params, ['ws', '2.0', 3, 5, false, false]);
});

// Жалоба №75 (06.12.2026): включённая настройка выпуска сохраняется и
// возвращается админке — кнопка показывает, что выпуск включён.
test('writeBugMode: настройка выпуска сохраняется отдельно от остальных', async () => {
  const client = fakeClient({bug_mode: '2.0', agent_cap: 3, auto_start: 5,
    auto_analysis: true, auto_release: false});
  const state = await writeBugMode(client, 'ws', {autoRelease: true});
  assert.equal(state.autoRelease, true);
  const insert = client.calls.find(call => /INSERT INTO bug_service_state/.test(call.sql));
  assert.deepEqual(insert.params, ['ws', '2.0', 3, 5, true, true]);
  assert.match(insert.sql, /auto_release=EXCLUDED\.auto_release/, 'настройка обновляется upsert-ом');
});

test('writeBugMode: миграции 063 нет — выпуск не включается вслепую', async () => {
  // Первая выборка падает на auto_release, дальше работает без неё.
  const calls = [];
  const client = {
    calls,
    async query(sql, params = []) {
      const text = String(sql);
      calls.push({sql: text, params});
      if (/auto_release/.test(text) && /^SELECT/.test(text)) {
        throw Object.assign(new Error('column "auto_release" does not exist'), {code: '42703'});
      }
      if (/^SELECT bug_mode/.test(text)) {
        return {rows: [{bug_mode: '2.0', agent_cap: 3, auto_start: 5, auto_analysis: true}], rowCount: 1};
      }
      if (/INSERT INTO bug_service_state/.test(text)) {
        return {rows: [{paused: false, paused_at: null, paused_by: null, note: null,
          bug_mode: '2.0', agent_cap: 3, auto_start: 5, auto_analysis: true}], rowCount: 1};
      }
      return {rows: [], rowCount: 0};
    },
  };
  const state = await writeBugMode(client, 'ws', {autoRelease: true});
  assert.equal(state.autoRelease, false, 'без колонки настройка не включается');
  const insert = client.calls.find(call => /INSERT INTO bug_service_state/.test(call.sql));
  assert.doesNotMatch(insert.sql, /auto_release/, 'в SQL без колонки её нет');
});

test('writeBugMode: откат на 1.0 одной настройкой', async () => {
  const client = fakeClient({bug_mode: '2.0', agent_cap: 3, auto_start: 5});
  const state = await writeBugMode(client, 'ws', {mode: '1.0'});
  assert.equal(state.mode, '1.0');
  assert.equal(state.agentCap, 3);
});

test('writeBugMode: колонок нет — пишем с нуля через точку сохранения', async () => {
  const client = fakeClient('no-columns');
  const state = await writeBugMode(client, 'ws', {mode: '2.0', autoStart: 5});
  assert.equal(state.mode, '2.0');
  assert.equal(state.agentCap, 3);
  assert.equal(state.autoStart, 5);
  assert.ok(client.calls.some(call => /ROLLBACK TO SAVEPOINT bug_mode_read/.test(call.sql)));
});

test('autoStartDue: только 2.0, только без активной заявки, только при пороге', () => {
  assert.equal(autoStartDue({mode: '2.0', autoStart: 5, ready: 5, active: null}), true);
  assert.equal(autoStartDue({mode: '2.0', autoStart: 5, ready: 5, active: {run_id: 'r'}}), false);
  assert.equal(autoStartDue({mode: '2.0', autoStart: 5, ready: 4, active: null}), false);
  assert.equal(autoStartDue({mode: '2.0', autoStart: 0, ready: 9, active: null}), false);
  assert.equal(autoStartDue({mode: '1.0', autoStart: 5, ready: 9, active: null}), false);
});