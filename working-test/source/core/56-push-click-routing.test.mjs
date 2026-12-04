// Нажатие на push-уведомление ведёт по адресу уведомления (жалобы №7–8, №16,
// 04.12.2026). Раньше всё, что не «#bugs=…», просило открыть чат — и push о
// жалобе со старым адресом «#admin» уводил владельца в чат.
//
// Проверяем сам сервис-воркер: подгружаем его код в песочницу с поддельным
// `self`, посылаем notificationclick и смотрим, какое сообщение получит окно.
//
// Запуск: node --test working-test/source/core/56-push-click-routing.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '..', 'service-worker.js'), 'utf8');

// Песочница: один открытый клиент приложения, который запоминает сообщения.
function loadWorker() {
  const listeners = {};
  const posted = [];
  const client = {
    url: 'https://example.test/index-working-test.html',
    focus: async () => {},
    postMessage: message => posted.push(message),
  };
  const self = {
    addEventListener: (type, fn) => { listeners[type] = fn; },
    registration: { scope: 'https://example.test/', showNotification: async () => {} },
    clients: { matchAll: async () => [client], openWindow: async () => {} },
    location: { href: 'https://example.test/sw-working-test.js' },
    navigator: {},
    caches: { keys: async () => [], open: async () => ({ addAll: async () => {}, match: async () => null }), delete: async () => true },
    skipWaiting: async () => {},
    fetch: async () => ({ ok: true }),
    console,
  };
  const sandbox = { self, console, caches: self.caches, fetch: self.fetch, URL, Promise, setTimeout, clearTimeout };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'service-worker.js' });
  return { listeners, posted };
}

// Сообщения созданы в песочнице (другой realm): сравниваем поля, а не прототипы.
const seen = worker => worker.posted.map(message => ({...message}));

function click(worker, url) {
  let waiting = null;
  const event = {
    notification: { close() {}, data: { url } },
    waitUntil: promise => { waiting = promise; },
  };
  worker.listeners.notificationclick(event);
  return waiting;
}

test('уведомление о жалобе открывает карточку, а не чат', async () => {
  const worker = loadWorker();
  await click(worker, './index-working-test.html#bugs=bug_abc123');
  assert.deepEqual(seen(worker), [{ type: 'open-bugs', reportId: 'bug_abc123' }]);
});

test('уведомление чата открывает чат', async () => {
  const worker = loadWorker();
  await click(worker, './index-working-test.html#chat');
  assert.deepEqual(seen(worker), [{ type: 'open-chat' }]);
});

test('старый адрес «#admin» открывает админку, а не чат', async () => {
  const worker = loadWorker();
  await click(worker, './index-working-test.html#admin');
  assert.deepEqual(seen(worker), [{ type: 'open-url', hash: '#admin' }]);
  assert.notEqual(seen(worker)[0].type, 'open-chat', 'уведомление не уводит в чат');
});

test('раздел жалоб без id открывает раздел, а не чат', async () => {
  const worker = loadWorker();
  await click(worker, './index-working-test.html#bugs');
  assert.deepEqual(seen(worker), [{ type: 'open-bugs', reportId: '' }]);
});
