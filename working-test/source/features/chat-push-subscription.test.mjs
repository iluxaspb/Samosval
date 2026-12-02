// Подписка на push: клиент обязан сам приводить браузерную подписку в рабочее
// состояние. Дефект живого канала 02.12.2026 (Android Chrome): кнопка «🔔»
// показывала «Уведомления включены», на сервере подписок было ноль, а
// проверочное уведомление не приходило — клиент считал любую существующую
// подписку доказательством доставки.
//
// Договор, который стережёт этот тест:
//   1. подписка, созданная с другим ключом VAPID (или с неизвестным ключом),
//      пересоздаётся, а не используется вслепую — иначе push-сервис отвечает
//      410 и уведомления не приходят никогда;
//   2. подписка всегда регистрируется на сервере, даже если она уже была в
//      браузере: сервер мог потерять строку (410/404, чистка, смена базы);
//   3. без подтверждения сервера состояние «включено» не выставляется.
//
// Запуск: node --test working-test/source/features/chat-push-subscription.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, 'chat-push.js');

// Ключи — 65 байт (P-256), как у настоящего VAPID-ключа. Содержимое не важно:
// проверяется сравнение байтов, а не криптография.
const keyOf = (seed) => Buffer.from(Array.from({ length: 65 }, (_, i) => (seed + i) & 0xff)).toString('base64url');
const SERVER_KEY = keyOf(1);
const OTHER_KEY = keyOf(99);

function bytesOf(base64) {
  const clean = String(base64).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(clean + '='.repeat((4 - clean.length % 4) % 4));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

// Стенд: поддельные navigator/serviceWorker/PushManager/Notification/fetch.
function stand({ permission = 'granted', existing = null, serverFails = false, deadOnServer = false } = {}) {
  const calls = { subscribe: [], unsubscribed: 0, posts: [] };
  let current = existing;
  // Снятая подписка перестаёт быть текущей — как в настоящем PushManager.
  // Иначе стенд после unsubscribe() отдаёт тот же объект, и тест «выключил
  // сам» проверяет не то поведение.
  if (current && typeof current.unsubscribe === 'function') {
    const original = current.unsubscribe.bind(current);
    current.unsubscribe = async function () { current = null; return original(); };
  }

  const makeSubscription = (endpoint, key) => ({
    endpoint,
    options: key ? { applicationServerKey: bytesOf(key) } : {},
    toJSON() { return { endpoint, keys: { p256dh: 'p256', auth: 'auth' } }; },
    async unsubscribe() { calls.unsubscribed += 1; current = null; return true; },
  });

  const pushManager = {
    async getSubscription() { return current; },
    async subscribe(options) {
      calls.subscribe.push(options);
      const key = Buffer.from(options.applicationServerKey).toString('base64url');
      current = makeSubscription('https://push.example/new-' + calls.subscribe.length, key);
      return current;
    },
  };

  const navigator = {
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) Chrome/131.0.0.0 Mobile Safari/537.36',
    serviceWorker: {
      ready: Promise.resolve({ pushManager }),
      addEventListener() {},
    },
  };

  const document = {
    dispatchEvent() { return true; },
  };

  const Notification = {
    permission,
    async requestPermission() { return permission; },
  };

  const fetch = async (url, options = {}) => {
    const path = String(url).replace('https://api.test', '');
    const body = options.body ? JSON.parse(options.body) : null;
    if (body && body.type === 'subscribe') calls.posts.push(body);
    if (serverFails && body && body.type === 'subscribe') {
      return { ok: false, status: 500, async json() { return { error: 'boom' }; } };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        // pushDead может меняться по ходу теста: подписка умирает уже после
        // того, как приложение один раз успешно её проверило.
        if (path.startsWith('/api/v1/chat')) {
          return { messages: [], pushPublicKey: SERVER_KEY, pushDead: typeof deadOnServer === 'function' ? deadOnServer() : deadOnServer };
        }
        return { ok: true };
      },
    };
  };

  Object.defineProperty(globalThis, 'navigator', { value: navigator, configurable: true });
  // supported() проверяет наличие PushManager в окне.
  Object.defineProperty(globalThis, 'PushManager', { value: function PushManager() {}, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: document, configurable: true });
  Object.defineProperty(globalThis, 'Notification', { value: Notification, configurable: true });
  Object.defineProperty(globalThis, 'fetch', { value: fetch, configurable: true });
  globalThis.nasApiBase = () => 'https://api.test';
  globalThis.wtAuthUser = () => ({ getIdToken: async () => 'token' });
  delete globalThis.wtChatPush;

  return { calls, get current() { return current; } };
}

// Модуль — обычная IIFE без импортов; выполняем текст заново на каждый случай,
// иначе Node отдаёт закэшированный модуль и подмена стенда не работает.
function load() {
  new Function(readFileSync(source, 'utf8'))();
  return globalThis.wtChatPush;
}

test('подписка с другим ключом VAPID пересоздаётся, а не используется вслепую', async () => {
  const old = {
    endpoint: 'https://push.example/old',
    options: { applicationServerKey: bytesOf(OTHER_KEY) },
    toJSON() { return { endpoint: 'https://push.example/old', keys: { p256dh: 'p', auth: 'a' } }; },
    async unsubscribe() { this.unsubscribed = true; return true; },
  };
  const bench = stand({ existing: old });
  const push = load();

  assert.equal(await push.enable(), 'enabled');
  assert.equal(old.unsubscribed, true, 'старая подписка должна быть снята');
  assert.equal(bench.calls.subscribe.length, 1, 'нужна новая подписка с ключом сервера');
  assert.equal(
    Buffer.from(bench.calls.subscribe[0].applicationServerKey).toString('base64url'),
    SERVER_KEY,
    'новая подписка создаётся именно с ключом сервера'
  );
  assert.equal(bench.calls.posts.length, 1, 'подписка уходит на сервер');
});

test('подписка без сведений о ключе тоже пересоздаётся', async () => {
  const old = {
    endpoint: 'https://push.example/unknown-key',
    options: {},
    toJSON() { return { endpoint: 'https://push.example/unknown-key', keys: { p256dh: 'p', auth: 'a' } }; },
    async unsubscribe() { this.unsubscribed = true; return true; },
  };
  const bench = stand({ existing: old });
  const push = load();

  assert.equal(await push.enable(), 'enabled');
  assert.equal(old.unsubscribed, true, 'ключ неизвестен — подписку нельзя считать годной');
  assert.equal(bench.calls.subscribe.length, 1);
});

test('годная подписка не пересоздаётся, но всё равно регистрируется на сервере', async () => {
  const good = {
    endpoint: 'https://push.example/good',
    options: { applicationServerKey: bytesOf(SERVER_KEY) },
    toJSON() { return { endpoint: 'https://push.example/good', keys: { p256dh: 'p', auth: 'a' } }; },
    async unsubscribe() { this.unsubscribed = true; return true; },
  };
  const bench = stand({ existing: good });
  const push = load();

  assert.equal(await push.enable(), 'enabled');
  assert.equal(good.unsubscribed, undefined, 'рабочую подписку не трогаем');
  assert.equal(bench.calls.subscribe.length, 0, 'новую подписку не создаём');
  assert.equal(bench.calls.posts.length, 1, 'сервер обязан получить подписку заново');
  assert.equal(bench.calls.posts[0].subscription.endpoint, 'https://push.example/good');
});

test('открытие вкладки восстанавливает потерянную на сервере подписку', async () => {
  const good = {
    endpoint: 'https://push.example/kept',
    options: { applicationServerKey: bytesOf(SERVER_KEY) },
    toJSON() { return { endpoint: 'https://push.example/kept', keys: { p256dh: 'p', auth: 'a' } }; },
    async unsubscribe() { this.unsubscribed = true; return true; },
  };
  const bench = stand({ existing: good });
  const push = load();

  assert.equal(await push.probe(), 'enabled');
  assert.equal(bench.calls.posts.length, 1, 'probe тоже отправляет подписку на сервер');
});

test('мёртвую подписку можно пересоздать принудительно, даже с верным ключом', async () => {
  const dead = {
    endpoint: 'https://push.example/dead',
    options: { applicationServerKey: bytesOf(SERVER_KEY) },
    toJSON() { return { endpoint: 'https://push.example/dead', keys: { p256dh: 'p', auth: 'a' } }; },
    async unsubscribe() { this.unsubscribed = true; return true; },
  };
  const bench = stand({ existing: dead });
  const push = load();

  assert.equal(await push.enable(true), 'enabled');
  assert.equal(dead.unsubscribed, true, 'подписку, на которую push-сервис ответил 410, надо снять');
  assert.equal(bench.calls.subscribe.length, 1, 'и создать новую');
  assert.equal(bench.calls.posts.length, 1, 'новая подписка уходит на сервер');
});

test('открытие чата пересоздаёт подписку, которую отверг push-сервис', async () => {
  // Телефон хранит подписку с верным ключом, но сервер сообщает pushDead:
  // push-сервис ответил на неё 410, и она уже не примет ни одного уведомления.
  const dead = {
    endpoint: 'https://push.example/dead-on-server',
    options: { applicationServerKey: bytesOf(SERVER_KEY) },
    toJSON() { return { endpoint: 'https://push.example/dead-on-server', keys: { p256dh: 'p', auth: 'a' } }; },
    async unsubscribe() { this.unsubscribed = true; return true; },
  };
  const bench = stand({ existing: dead, deadOnServer: true });
  const push = load();

  assert.equal(await push.probe(), 'enabled', 'после пересоздания состояние включено');
  assert.equal(dead.unsubscribed, true, 'мёртвую подписку снимаем без нажатия на 🔔');
  assert.equal(bench.calls.subscribe.length, 1, 'создаём новую подписку');
  assert.equal(bench.calls.posts.length, 1, 'и отдаём её серверу');
  assert.equal(bench.calls.posts[0].subscription.endpoint, 'https://push.example/new-1');
});

test('без подтверждения сервера состояние «включено» не выставляется', async () => {
  const bench = stand({ serverFails: true });
  const push = load();

  await assert.rejects(() => push.enable(), error => error.code === 'boom' || error.message === 'boom');
  assert.notEqual(push.status(), 'enabled', 'нельзя обещать доставку, если сервер не принял подписку');
  assert.equal(bench.calls.posts.length, 1);
});

test('в исходнике нет «доверия» подписке без проверки ключа', async () => {
  const text = readFileSync(source, 'utf8');
  assert.match(text, /applicationServerKey/, 'ключ подписки читается и сравнивается');
  assert.match(text, /sameKey|keyMatches/, 'сравнение ключа вынесено в отдельную функцию');
});

// Жалоба владельца 1.17.30: «почему-то иногда случайно отключаются
// push-уведомления; один раз включил — больше не отключаются». Браузер вправе
// сам потерять подписку (сброс push-токена, чистка данных, обновление системы),
// разрешение при этом остаётся выданным. Приложение обязано молча создать
// подписку заново: спрашивать разрешение второй раз не нужно, оно уже есть.
test('пропавшая подписка создаётся заново при открытии чата, без нажатия на 🔔', async () => {
  const bench = stand({ existing: null });
  const push = load();

  assert.equal(await push.probe(), 'enabled', 'разрешение выдано — состояние включено');
  assert.equal(bench.calls.subscribe.length, 1, 'подписку надо создать заново');
  assert.equal(bench.calls.posts.length, 1, 'и отдать её серверу');
  assert.equal(push.status(), 'enabled');
});

// Подписка умирает не в момент открытия, а позже: push-сервис ответил 410, и
// сервер пометил её dead_at. Если клиент запомнил «мёртвых нет» на весь сеанс,
// он будет вечно перерегистрировать мёртвый endpoint: телефон показывает
// «включено», уведомления не приходят.
test('подписка, умершая после первого открытия, пересоздаётся при следующем', async () => {
  const good = {
    endpoint: 'https://push.example/good',
    options: { applicationServerKey: bytesOf(SERVER_KEY) },
    toJSON() { return { endpoint: 'https://push.example/good', keys: { p256dh: 'p', auth: 'a' } }; },
    async unsubscribe() { this.unsubscribed = true; return true; },
  };
  let dead = false;
  const bench = stand({ existing: good, deadOnServer: () => dead });
  const push = load();

  assert.equal(await push.probe(), 'enabled');
  assert.equal(bench.calls.subscribe.length, 0, 'живую подписку не трогаем');

  dead = true;
  assert.equal(await push.probe(), 'enabled');
  assert.equal(good.unsubscribed, true, 'мёртвую подписку снимаем без нажатия на 🔔');
  assert.equal(bench.calls.subscribe.length, 1, 'и создаём новую');
  assert.equal(bench.calls.posts.length, 2, 'новая подписка уходит на сервер');
});

// Обратная сторона: выключил сам — значит выключил. Автовосстановление не
// должно включать уведомления против воли человека.
test('после явного выключения открытие чата не включает уведомления само', async () => {
  const good = {
    endpoint: 'https://push.example/good',
    options: { applicationServerKey: bytesOf(SERVER_KEY) },
    toJSON() { return { endpoint: 'https://push.example/good', keys: { p256dh: 'p', auth: 'a' } }; },
    async unsubscribe() { this.unsubscribed = true; return true; },
  };
  const bench = stand({ existing: good });
  const push = load();

  await push.disable();
  assert.equal(push.status(), 'default');

  assert.equal(await push.probe(), 'default', 'выключено остаётся выключенным');
  assert.equal(bench.calls.subscribe.length, 0, 'новую подписку не создаём');
});
