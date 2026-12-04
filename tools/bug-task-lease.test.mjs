import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SERVER_TASK_CAP, normalizeTaskCap, claimTask, setTaskSession, finishTask, releaseTask, blockTask,
  readTaskLease, reconcileTask, isLeaseActive, leaseCoversReport,
} from './bug-task-lease.mjs';

// Поддельный пул без pg и без настоящей базы. Он изображает одну строку
// bug_task_lease на workspace и сериализует транзакции так же, как row lock в
// PostgreSQL: второй claim ждёт COMMIT/ROLLBACK первого и видит уже занятый слот.
function fakeLeasePool() {
  const calls = [];
  let row = null;
  let tail = Promise.resolve();

  const clone = value => (value ? {...value, report_ids: [...value.report_ids]} : null);
  // Список состояний из `state IN ('a','b')` — так поддельная строка ведёт себя
  // как настоящий SQL: переход из запрещённого состояния не проходит.
  const stateGuard = text => {
    const match = String(text).match(/state IN \(([^)]*)\)/);
    return match ? [...match[1].matchAll(/'([^']+)'/g)].map(item => item[1]) : null;
  };
  const acquire = () => {
    let unlock;
    const gate = new Promise(resolve => { unlock = resolve; });
    const previous = tail;
    tail = previous.then(() => gate);
    return previous.then(() => unlock);
  };

  const exec = (sql, params = []) => {
    const text = String(sql).replace(/\s+/g, ' ').trim();
    if (text.includes('INSERT INTO bug_task_lease')) {
      if (row) return {rows: [], rowCount: 0};
      row = {
        workspace_id: params[0], task_key: params[1], kind: params[2],
        report_ids: JSON.parse(params[3]), state: 'claimed', session_id: null,
        fencing_token: Number(params[4]), reason: null,
        claimed_at: params[5], heartbeat_at: params[5], updated_at: params[5],
      };
      return {rows: [clone(row)], rowCount: 1};
    }
    if (text.includes('FROM bug_task_lease')) return {rows: row ? [clone(row)] : [], rowCount: row ? 1 : 0};
    if (text.includes('UPDATE bug_task_lease')) {
      if (text.includes("state IN ('free','closed')")) {
        if (!row || !['free', 'closed'].includes(row.state)) return {rows: [], rowCount: 0};
        row = {
          ...row, task_key: params[1], kind: params[2], report_ids: JSON.parse(params[3]),
          state: 'claimed', session_id: null, fencing_token: Number(params[4]), reason: null,
          claimed_at: params[5], heartbeat_at: params[5], updated_at: params[5],
        };
        return {rows: [clone(row)], rowCount: 1};
      }
      if (text.includes('session_id=COALESCE')) {
        const guard = stateGuard(text);
        if (!row || Number(row.fencing_token) !== Number(params[1])
          || (guard && !guard.includes(row.state))) return {rows: [], rowCount: 0};
        row = {
          ...row, state: params[2], reason: params[3],
          session_id: params[4] === null || params[4] === undefined ? row.session_id : params[4],
        };
        return {rows: [clone(row)], rowCount: 1};
      }
      if (text.includes('session_id=$3') && text.includes("state IN ('claimed','running')")) {
        if (!row || Number(row.fencing_token) !== Number(params[1])
          || !['claimed', 'running'].includes(row.state)) return {rows: [], rowCount: 0};
        row = {...row, session_id: params[2], state: 'running'};
        return {rows: [clone(row)], rowCount: 1};
      }
      if (text.includes("SET state='running'")) {
        if (!row || Number(row.fencing_token) !== Number(params[1])) return {rows: [], rowCount: 0};
        row = {...row, state: 'running'};
        return {rows: [clone(row)], rowCount: 1};
      }
    }
    return {rows: [], rowCount: 0};
  };

  const query = async (sql, params = []) => {
    calls.push({sql, params});
    const unlock = await acquire();
    try {
      return exec(sql, params);
    } finally {
      unlock();
    }
  };

  const connect = async () => {
    const unlock = await acquire();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      unlock();
    };
    return {
      async query(sql, params = []) {
        calls.push({sql, params});
        if (sql === 'BEGIN') return {rows: [], rowCount: 0};
        if (sql === 'COMMIT' || sql === 'ROLLBACK') {
          release();
          return {rows: [], rowCount: 0};
        }
        return exec(sql, params);
      },
      release,
    };
  };

  return {calls, query, connect, snapshot: () => clone(row)};
}

const task = (extra = {}) => ({taskKey: 'single:work:r1', kind: 'work', reportIds: ['r1'], ...extra});

test('cap на серверном пути всегда 1: 0, 1 и 3 не дают больше одной активной задачи', async () => {
  assert.equal(SERVER_TASK_CAP, 1);
  for (const cap of [0, 1, 3, 10]) assert.equal(normalizeTaskCap(cap), 1);
  assert.equal(normalizeTaskCap(undefined), 1);
  assert.equal(normalizeTaskCap('мусор'), 1);

  const pool = fakeLeasePool();
  const first = await claimTask(pool, 'ws', task(), {cap: 3});
  assert.equal(first.won, true, 'первый claim с cap=3 должен получить слот');
  const second = await claimTask(pool, 'ws', task({taskKey: 'batch:bat_1:t2', reportIds: ['r2']}), {cap: 3});
  assert.equal(second.won, false, 'второй claim с cap=3 не должен получить второй слот');
  assert.equal(second.reason, 'busy');
  assert.equal(pool.snapshot().task_key, 'single:work:r1', 'в строке осталась первая задача');
});

test('конкурентный claim даёт ровно одного победителя', async () => {
  const pool = fakeLeasePool();
  const results = await Promise.all([
    claimTask(pool, 'ws', task({taskKey: 'single:work:r1', reportIds: ['r1']})),
    claimTask(pool, 'ws', task({taskKey: 'batch:bat_1:t1', reportIds: ['r2']})),
  ]);
  assert.equal(results.filter(result => result.won).length, 1, 'победитель должен быть один');
  assert.equal(results.filter(result => !result.won).length, 1);
  const lease = await readTaskLease(pool, 'ws');
  assert.equal(isLeaseActive(lease), true);
  assert.equal(lease.fencing_token, 1);
});

test('fencing token: устаревший владелец не освобождает и не перезаписывает слот', async () => {
  const pool = fakeLeasePool();
  const first = await claimTask(pool, 'ws', task());
  assert.equal(first.fencingToken, 1);
  await setTaskSession(pool, 'ws', first.fencingToken, 'ses_1');
  const released = await releaseTask(pool, 'ws', first.fencingToken, 'закрыто');
  assert.equal(released.updated, true);

  const second = await claimTask(pool, 'ws', task({taskKey: 'single:work:r2', reportIds: ['r2']}));
  assert.equal(second.won, true);
  assert.equal(second.fencingToken, 2, 'новый владелец получает следующий token');

  const stale = await finishTask(pool, 'ws', first.fencingToken, {state: 'closed', reason: 'старый владелец'});
  assert.equal(stale.updated, false, 'старый token не должен менять состояние');
  assert.equal(stale.stale, true);
  const lease = await readTaskLease(pool, 'ws');
  assert.equal(lease.fencing_token, 2);
  assert.equal(lease.task_key, 'single:work:r2');
  assert.equal(lease.state, 'claimed');
});

test('unknown terminal не освобождает слот, а переводит в safe_blocked с причиной', async () => {
  const pool = fakeLeasePool();
  const claim = await claimTask(pool, 'ws', task());
  await setTaskSession(pool, 'ws', claim.fencingToken, 'ses_unknown');

  const result = await reconcileTask(pool, 'ws', {
    readState: async () => ({busy: false, terminal: false, outcome: 'runtime-value'}),
  });
  assert.equal(result.active, true);
  assert.equal(result.state, 'safe_blocked');
  const lease = await readTaskLease(pool, 'ws');
  assert.equal(lease.state, 'safe_blocked');
  assert.match(lease.reason, /исход сессии не подтверждён/);

  const retry = await claimTask(pool, 'ws', task({taskKey: 'single:work:r2', reportIds: ['r2']}));
  assert.equal(retry.won, false, 'safe_blocked держит слот, второй задачи не будет');
});

test('ошибка API состояния сессии переводит слот в safe_blocked, а не освобождает', async () => {
  const pool = fakeLeasePool();
  const claim = await claimTask(pool, 'ws', task());
  await setTaskSession(pool, 'ws', claim.fencingToken, 'ses_1');
  const result = await reconcileTask(pool, 'ws', {
    readState: async () => { throw new Error('OpenCode недоступен'); },
  });
  assert.equal(result.state, 'safe_blocked');
  const lease = await readTaskLease(pool, 'ws');
  assert.equal(lease.state, 'safe_blocked');
  assert.match(lease.reason, /недоступно/);
  assert.equal((await claimTask(pool, 'ws', task({taskKey: 'other'}))).won, false);
});

test('нет session ID после claim — safe_blocked, без повторного запуска сессии', async () => {
  const pool = fakeLeasePool();
  const claim = await claimTask(pool, 'ws', task());
  let readCalls = 0;
  const result = await reconcileTask(pool, 'ws', {
    readState: async () => { readCalls += 1; return {busy: false, terminal: true, outcome: 'succeeded'}; },
  });
  assert.equal(readCalls, 0, 'без session ID состояние сессии не читается');
  assert.equal(result.state, 'safe_blocked');
  const lease = await readTaskLease(pool, 'ws');
  assert.equal(lease.state, 'safe_blocked');
  assert.match(lease.reason, /сессия не сохранена/);
});

test('busy сессия оставляет слот занятым', async () => {
  const pool = fakeLeasePool();
  const claim = await claimTask(pool, 'ws', task());
  await setTaskSession(pool, 'ws', claim.fencingToken, 'ses_1');
  const result = await reconcileTask(pool, 'ws', {readState: async () => ({busy: true, terminal: false, outcome: null})});
  assert.equal(result.active, true);
  assert.equal(result.state, 'running');
  assert.equal((await claimTask(pool, 'ws', task({taskKey: 'other'}))).won, false);
});

test('terminal + незавершённая интеграция держит слот в integration_pending', async () => {
  const pool = fakeLeasePool();
  const claim = await claimTask(pool, 'ws', task({taskKey: 'batch:bat_1:grp_1', kind: 'batch', reportIds: ['r1', 'r2']}));
  await setTaskSession(pool, 'ws', claim.fencingToken, 'ses_1');

  const result = await reconcileTask(pool, 'ws', {
    readState: async () => ({busy: false, terminal: true, outcome: 'succeeded'}),
  });
  assert.equal(result.state, 'integration_pending');
  const lease = await readTaskLease(pool, 'ws');
  assert.equal(lease.state, 'integration_pending');
  assert.equal((await claimTask(pool, 'ws', task({taskKey: 'single:work:r3', reportIds: ['r3']}))).won, false,
    'пока интеграция не закрыта, слот занят');

  const closed = await finishTask(pool, 'ws', claim.fencingToken, {state: 'closed', reason: 'влито'});
  assert.equal(closed.updated, true);
  const next = await claimTask(pool, 'ws', task({taskKey: 'single:work:r3', reportIds: ['r3']}));
  assert.equal(next.won, true, 'после закрытия интеграции слот освобождается');
  assert.equal(next.fencingToken, 2);
});

test('terminal с неизвестным исходом не освобождает слот', async () => {
  const pool = fakeLeasePool();
  const claim = await claimTask(pool, 'ws', task());
  await setTaskSession(pool, 'ws', claim.fencingToken, 'ses_1');
  const result = await reconcileTask(pool, 'ws', {
    readState: async () => ({busy: false, terminal: true, outcome: 'runtime-value'}),
  });
  assert.equal(result.state, 'safe_blocked');
  const lease = await readTaskLease(pool, 'ws');
  assert.match(lease.reason, /нужен разбор/);
  assert.equal((await claimTask(pool, 'ws', task({taskKey: 'other'}))).won, false);
});

test('одна batch-задача с несколькими report IDs распознаётся целиком', async () => {
  const pool = fakeLeasePool();
  const claim = await claimTask(pool, 'ws', task({taskKey: 'batch:bat_1:grp_1', kind: 'batch', reportIds: ['r1', 'r2']}));
  assert.equal(claim.won, true);
  const lease = await readTaskLease(pool, 'ws');
  assert.equal(leaseCoversReport(lease, 'r1'), true);
  assert.equal(leaseCoversReport(lease, 'r2'), true);
  assert.equal(leaseCoversReport(lease, 'r3'), false);
});

test('release освобождает слот, а blockTask оставляет его занятым', async () => {
  const pool = fakeLeasePool();
  const first = await claimTask(pool, 'ws', task());
  await blockTask(pool, 'ws', first.fencingToken, 'нужен разбор');
  assert.equal((await claimTask(pool, 'ws', task({taskKey: 'other'}))).won, false);

  const blocked = await readTaskLease(pool, 'ws');
  await releaseTask(pool, 'ws', blocked.fencing_token, 'разобрано');
  const next = await claimTask(pool, 'ws', task({taskKey: 'other'}));
  assert.equal(next.won, true);
});

test('запоздавшая сверка не воскрешает закрытый слот', async () => {
  const pool = fakeLeasePool();
  const claim = await claimTask(pool, 'ws', task());
  await setTaskSession(pool, 'ws', claim.fencingToken, 'ses_1');
  await releaseTask(pool, 'ws', claim.fencingToken, 'задача закрыта');

  // Тот же fencing token, но слот уже закрыт: переход «в интеграцию» разрешён
  // только из claimed/running, поэтому закрытый слот не переоткрывается.
  const held = await finishTask(pool, 'ws', claim.fencingToken, {
    state: 'integration_pending',
    reason: 'запоздавшая сверка',
    from: ['claimed', 'running'],
  });
  assert.equal(held.updated, false);
  const lease = await readTaskLease(pool, 'ws');
  assert.equal(lease.state, 'closed');
  assert.equal((await claimTask(pool, 'ws', task({taskKey: 'other'}))).won, true);
});

test('сверка не трогает слот другой службы', async () => {
  const pool = fakeLeasePool();
  const claim = await claimTask(pool, 'ws', task({kind: 'work'}));
  await setTaskSession(pool, 'ws', claim.fencingToken, 'ses_1');
  let readCalls = 0;
  const result = await reconcileTask(pool, 'ws', {
    kinds: ['batch'],
    readState: async () => { readCalls += 1; return {busy: false, terminal: true, outcome: 'succeeded'}; },
  });
  assert.equal(result.skipped, true);
  assert.equal(readCalls, 0, 'чужое состояние сессии не читается');
  assert.equal((await readTaskLease(pool, 'ws')).state, 'running');
});

test('одиночная задача: подтверждённый успех оставляет слот занятым до записи итога', async () => {
  const pool = fakeLeasePool();
  const claim = await claimTask(pool, 'ws', task({kind: 'work'}));
  await setTaskSession(pool, 'ws', claim.fencingToken, 'ses_1');
  const result = await reconcileTask(pool, 'ws', {
    holdOnSuccess: false,
    readState: async () => ({busy: false, terminal: true, outcome: 'succeeded'}),
  });
  assert.equal(result.state, 'running');
  assert.equal(result.readyToFinish, true);
  assert.equal(result.active, true, 'слот не освобождён до записи итога');
  assert.equal((await claimTask(pool, 'ws', task({taskKey: 'other'}))).won, false);
});

test('нет таблицы слотов — понятная ошибка про миграцию 053', async () => {
  const pool = {
    async query() {
      throw Object.assign(new Error('relation "bug_task_lease" does not exist'), {code: '42P01'});
    },
  };
  await assert.rejects(() => readTaskLease(pool, 'ws'), /053_bug_task_lease\.sql/);
});
