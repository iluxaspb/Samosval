import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const read = p => readFileSync(new URL('../../' + p, import.meta.url), 'utf8');

// Действие оператора на линии сначала проверяется на клиенте, потом на сервере.
// Если клиентский список типов отстаёт от серверной матрицы, действие оператора
// сохраняется в офлайн-очередь и вечно отвергается как invalid-line-operation:
// индикатор синхронизации «скачет», а отметка не доходит до сервера.
// Так уже случилось при переносе кнопки «больше не приедет» в 1.7.25.
test('client accepts every line action the server knows', () => {
  const server = read('server/src/line-store.mjs');
  const actions = server.match(/const ACTIONS = \{([^}]*)\}/);
  assert.ok(actions, 'в line-store.mjs не найдена матрица ACTIONS');
  const serverTypes = [...actions[1].matchAll(/(?:'([a-z-]+)'|([a-z-]+))\s*:/g)].map(m => m[1] || m[2]).sort();
  assert.ok(serverTypes.length > 0, 'матрица ACTIONS пуста');

  const client = read('working-test/synology/session-client.mjs');
  const line = client.split('\n').find(l => l.includes("invalid-line-operation'"));
  assert.ok(line, 'в session-client.mjs не найдена проверка submitLine');
  const list = line.match(/\[([^\]]*)\]\s*\.includes/);
  assert.ok(list, 'в проверке submitLine не найден список типов');
  const clientTypes = [...list[1].matchAll(/'([a-z-]+)'/g)].map(m => m[1]).sort();

  assert.deepEqual(clientTypes, serverTypes,
    'клиентский список типов действий линии должен совпадать с серверной матрицей');
});

test('permanently rejected journal entry does not loop forever', () => {
  // Отказ клиента (invalid-*) — постоянный: очередь помечается отклонённой,
  // иначе повтор идёт на каждом серверном снимке.
  const build = JSON.parse(read('version.json')).build;
  const core = read('working-test/build/' + build + '/core.js');
  const replay = core.slice(core.indexOf('async function replayNasOfflineJournal'));
  assert.ok(replay.includes("/^invalid-/"), 'replay должен распознавать постоянный отказ клиента');
  assert.ok(replay.includes("offlineResolve(op.id,'rejected'"), 'постоянный отказ должен закрывать операцию как отклонённую');
});
