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

  // Каждое серверное действие клиент обязан принимать — иначе оператор
  // сохраняет намерение в очередь и оно вечно отвергается (урок 1.7.25).
  const missing = serverTypes.filter(type => !clientTypes.includes(type));
  assert.deepEqual(missing, [], 'клиент не принимает серверные действия линии: ' + missing.join(', '));

  // Обратное направление (клиент знает больше сервера) допустимо только для
  // типов, которые уже вышли в клиенте и ждут серверного выпуска. Список
  // закрытый: случайный мусор в allowlist по-прежнему валит тест.
  const PENDING_SERVER = ['direction'];
  const extra = clientTypes.filter(type => !serverTypes.includes(type));
  const unexpected = extra.filter(type => !PENDING_SERVER.includes(type));
  assert.deepEqual(unexpected, [], 'клиент принимает типы без серверной матрицы: ' + unexpected.join(', '));
  for (const type of extra) {
    assert.ok(PENDING_SERVER.includes(type), 'тип ' + type + ' не оформлен как ожидающий сервера');
  }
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
