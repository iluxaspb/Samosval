import test from 'node:test';
import assert from 'node:assert/strict';
import { readChanges, createChangeHub, changeSince } from '../src/change-feed.mjs';

// Юнит-проверки журнала изменений без базы: подставной pool отвечает на два
// запроса модуля — «текущий номер» и «строки новее since».
function fakePool({ head = 0, rows = [] } = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      if (/max\(last_seq\)/.test(sql)) return { rows: [{ seq: String(head) }] };
      if (/ORDER BY last_seq/.test(sql)) {
        return {
          rows: rows
            .filter(row => Number(row.last_seq) > Number(params[1]))
            .sort((a, b) => Number(a.last_seq) - Number(b.last_seq)),
        };
      }
      throw new Error('unexpected query: ' + sql);
    },
  };
}

test('readChanges: пустой журнал — номер 0, пустой список, без resync', async () => {
  const pool = fakePool();
  const result = await readChanges(pool, { workspaceId: 'main_workspace', since: 0 });
  assert.deepEqual(result, { seq: 0, changes: [], resync: false });
  assert.deepEqual(pool.calls[0].params, ['main_workspace']);
});

test('readChanges: отдаёт только записи новее since, по возрастанию номера', async () => {
  const at = new Date('2026-11-30T10:00:00.000Z');
  const pool = fakePool({
    head: 9,
    rows: [
      { kind: 'line', object_id: '', last_seq: '9', last_at: at },
      { kind: 'games', object_id: '', last_seq: '7', last_at: at },
      { kind: 'tabel', object_id: 'object-1', last_seq: '8', last_at: at },
      { kind: 'settings', object_id: '', last_seq: '3', last_at: at },
    ],
  });
  const result = await readChanges(pool, { workspaceId: 'main_workspace', since: '6' });
  assert.equal(result.seq, 9);
  assert.equal(result.resync, false);
  assert.deepEqual(result.changes.map(change => change.seq), [7, 8, 9]);
  assert.deepEqual(result.changes.map(change => change.kind), ['games', 'tabel', 'line']);
  assert.equal(result.changes[1].objectId, 'object-1');
  assert.equal(result.changes[0].at, '2026-11-30T10:00:00.000Z');
  assert.deepEqual(pool.calls[1].params, ['main_workspace', 6]);
});

test('readChanges: номер из будущего просит полную перезагрузку (resync)', async () => {
  const pool = fakePool({ head: 4, rows: [] });
  const result = await readChanges(pool, { workspaceId: 'main_workspace', since: 9 });
  assert.deepEqual(result, { seq: 4, changes: [], resync: true });
});

test('readChanges: мусор в since считается нулём, а не ошибкой', async () => {
  const pool = fakePool({ head: 2 });
  await readChanges(pool, { since: 'abc' });
  assert.deepEqual(pool.calls[1].params, ['main_workspace', 0]);
});

test('changeSince: числа и строки, отрицательные и слишком большие — 0', () => {
  assert.equal(changeSince(0), 0);
  assert.equal(changeSince(17), 17);
  assert.equal(changeSince('42'), 42);
  assert.equal(changeSince(' 42 '), 42);
  assert.equal(changeSince(-3), 0);
  assert.equal(changeSince('999999999999999999999'), 0);
  assert.equal(changeSince(undefined), 0);
  assert.equal(changeSince('1e3'), 0);
});

function waitFor(predicate, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error('waitFor timeout'));
      setTimeout(poll, 10);
    };
    poll();
  });
}

test('createChangeHub: сообщает только при росте номера и останавливается без подписчиков', async () => {
  let head = 0;
  const pool = { query: async () => ({ rows: [{ seq: String(head) }] }) };
  const hub = createChangeHub(pool, { intervalMs: 60, onError: () => {} });
  const seen = [];
  const unsubscribe = hub.subscribe(seq => seen.push(seq));
  // Пока номер 0, подписчик не получает событий.
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual(seen, []);
  head = 3;
  await waitFor(() => seen.includes(3));
  assert.deepEqual(seen, [3]);
  // Тот же номер второй раз не рассылается.
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.deepEqual(seen, [3]);
  head = 5;
  await waitFor(() => seen.includes(5));
  assert.deepEqual(seen, [3, 5]);
  unsubscribe();
  hub.close();
});

test('createChangeHub: ошибка базы не убивает таймер', async () => {
  let fail = true;
  let head = 0;
  const errors = [];
  const pool = {
    async query() {
      if (fail) throw Object.assign(new Error('db-down'), { code: '57P01' });
      return { rows: [{ seq: String(head) }] };
    },
  };
  const hub = createChangeHub(pool, { intervalMs: 60, onError: error => errors.push(error.code) });
  const seen = [];
  const unsubscribe = hub.subscribe(seq => seen.push(seq));
  await waitFor(() => errors.length > 0);
  fail = false;
  head = 4;
  await waitFor(() => seen.includes(4));
  assert.ok(errors.includes('57P01'));
  unsubscribe();
  hub.close();
});
