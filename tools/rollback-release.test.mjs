// Откат тестовой версии без нейросети (жалоба №50, 04.12.2026).
//
// Проверяем без настоящего git и без сети: подменяем команды и базу. Главное —
// служба восстанавливает ровно ту сборку, что просил владелец, и честно
// закрывает заявку, только когда живой канал совпал.
//
// Запуск: node --test tools/rollback-release.test.mjs
import {test} from 'node:test';
import assert from 'node:assert/strict';

import {runRollbackPass, rollbackSubject, LIVE_URL} from './rollback-release.mjs';

const WORKSPACE = 'main_workspace';
const BUILD = '0123456789abcdef';

function fakePool(row) {
  const state = {row: row ? {...row} : null, updates: []};
  return {
    state,
    async query(sql, params) {
      if (/^\s*SELECT \* FROM release_rollbacks WHERE workspace_id=\$1 AND status IN/.test(sql)) {
        return {rows: state.row && ['queued', 'running'].includes(state.row.status) ? [state.row] : []};
      }
      if (/^\s*UPDATE release_rollbacks SET status='running'/.test(sql)) {
        state.row = {...state.row, status: 'running', note: 'готовлю откат', started_at: new Date().toISOString()};
        state.updates.push({sql, params});
        return {rows: [state.row]};
      }
      if (/^\s*UPDATE release_rollbacks SET target_build/.test(sql)) {
        state.row = {...state.row, target_build: params[2]};
        state.updates.push({sql, params});
        return {rows: [state.row]};
      }
      if (/^\s*UPDATE release_rollbacks SET note/.test(sql)) {
        state.row = {...state.row, note: params[2]};
        state.updates.push({sql, params});
        return {rows: [state.row]};
      }
      if (/^\s*UPDATE release_rollbacks SET status=\$3/.test(sql)) {
        state.row = {...state.row, status: params[2], note: params[3]};
        state.updates.push({sql, params});
        return {rows: [state.row]};
      }
      throw new Error('unexpected sql: ' + sql);
    }
  };
}

function fakeRun(log, {logOut = `abc1234 Тестовая 1.17.60 — build ${BUILD}\n`, failOn = null} = {}) {
  return async (cmd, args) => {
    log.push([cmd, ...args].join(' '));
    if (failOn && log[log.length - 1].includes(failOn)) {
      const error = new Error('boom');
      error.stderr = 'fatal: boom';
      throw error;
    }
    if (cmd === 'git' && args[0] === 'log') return logOut;
    return '';
  };
}

const queued = (extra = {}) => ({
  request_id: 'rbk_test', workspace_id: WORKSPACE, requested_by: 'uid_admin',
  target_version: '1.17.60', target_build: '', status: 'queued', note: null,
  created_at: new Date().toISOString(), started_at: null, finished_at: null, ...extra,
});

test('откат: заявка восстанавливает прошлую сборку и отправляет её в канал', async () => {
  const pool = fakePool(queued());
  const log = [];
  const result = await runRollbackPass(pool, WORKSPACE, {
    run: fakeRun(log), dir: '/tmp/fake-channel', fetchJson: async () => null,
  });
  assert.equal(result.state, 'pushed');
  assert.equal(pool.state.row.target_build, BUILD, 'сборка взята из истории канала');
  assert.ok(pool.state.row.note.startsWith(`pushed:1.17.60 ${BUILD}`), 'пометка «отправлено»');
  assert.ok(log.some(line => line.startsWith('git log') && line.includes('--grep=Тестовая 1.17.60 — build')), 'ищет по версии');
  assert.ok(log.some(line => line.startsWith('git worktree add')), 'готовит копию прошлой сборки');
  assert.ok(log.some(line => line.startsWith('rsync') && line.includes('--delete')), 'убирает лишние файлы');
  assert.ok(log.some(line => line === `git commit -m ${rollbackSubject('1.17.60', BUILD)}`), 'коммит отката');
  assert.ok(log.some(line => line === 'git push origin main'), 'отправка в канал');
});

test('откат: сборки нет в истории канала — заявка падает с понятной причиной', async () => {
  const pool = fakePool(queued({target_version: '1.0.0'}));
  const result = await runRollbackPass(pool, WORKSPACE, {
    run: fakeRun([], {logOut: ''}), dir: '/tmp/fake-channel', fetchJson: async () => null,
  });
  assert.equal(result.state, 'failed');
  assert.equal(pool.state.row.status, 'failed');
  assert.match(pool.state.row.note, /нет сборки 1\.0\.0/);
});

test('откат: ошибка git не оставляет заявку в работе', async () => {
  const pool = fakePool(queued());
  const result = await runRollbackPass(pool, WORKSPACE, {
    run: fakeRun([], {failOn: 'git push'}),
    dir: '/tmp/fake-channel', fetchJson: async () => null,
  });
  assert.equal(result.state, 'failed');
  assert.equal(pool.state.row.status, 'failed');
  assert.match(pool.state.row.note, /boom/);
});

test('откат: отправлено, живой канал совпал — заявка закрывается', async () => {
  const pool = fakePool(queued({status: 'running', target_build: BUILD, note: `pushed:1.17.60 ${BUILD}`}));
  const result = await runRollbackPass(pool, WORKSPACE, {
    run: fakeRun([]), dir: '/tmp/fake-channel',
    fetchJson: async url => {
      assert.equal(url, `${LIVE_URL}/version.json`);
      return {version: '1.17.60', build: BUILD};
    },
  });
  assert.equal(result.state, 'done');
  assert.equal(pool.state.row.status, 'done');
});

test('откат: канал ещё не обновился — заявка ждёт, а не врёт «готово»', async () => {
  const pool = fakePool(queued({status: 'running', target_build: BUILD, note: `pushed:1.17.60 ${BUILD}`}));
  const result = await runRollbackPass(pool, WORKSPACE, {
    run: fakeRun([]), dir: '/tmp/fake-channel',
    fetchJson: async () => ({version: '1.17.66', build: 'ffffffffffffffff'}),
    now: () => Date.now(),
  });
  assert.equal(result.state, 'verifying');
  assert.equal(pool.state.row.status, 'running');
});

test('откат: десять минут без обновления канала — честный отказ', async () => {
  const started = Date.now() - 11 * 60 * 1000;
  const pool = fakePool(queued({
    status: 'running', target_build: BUILD, note: `pushed:1.17.60 ${BUILD}`,
    started_at: new Date(started).toISOString(),
  }));
  const result = await runRollbackPass(pool, WORKSPACE, {
    run: fakeRun([]), dir: '/tmp/fake-channel', fetchJson: async () => null,
  });
  assert.equal(result.state, 'failed');
  assert.match(pool.state.row.note, /10 минут/);
});

test('откат: проверочный проход ничего не трогает', async () => {
  const pool = fakePool(queued());
  const log = [];
  const result = await runRollbackPass(pool, WORKSPACE, {
    dry: true, run: fakeRun(log), dir: '/tmp/fake-channel', fetchJson: async () => null,
  });
  assert.equal(result.state, 'dry');
  assert.equal(log.length, 0, 'ни одной команды git');
  assert.equal(pool.state.updates.length, 0, 'ни одной записи в базу');
});

test('откат: пустая база — просто нет заявок', async () => {
  const pool = fakePool(null);
  const result = await runRollbackPass(pool, WORKSPACE, {run: fakeRun([]), dir: '/tmp/fake-channel'});
  assert.equal(result.state, 'idle');
});
