// Журнал встроенной консоли админки (решение владельца 01.12.2026).
// Раньше журнал жил только в памяти: после перезагрузки страницы причина
// сбоя пропадала, а запросы к серверу в него не писались вовсе — по
// присланному логу нельзя было понять, что произошло. Теперь журнал
// переживает перезагрузку (localStorage, 800 последних записей), пишет
// действия приложения (net/shift) и отправляется одной кнопкой.
// Запуск: node --test working-test/source/core/console-log.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '00-config-state.js'), 'utf8');

// Мини-окружение браузера: DOM подменяем заглушками, таймеры — ручные,
// localStorage — карта в памяти.
function createApp({ storage = new Map(), share = null, clipboard = true, view = null, hidden = false,
                    fetch: fetchStub = null, apiBase = 'https://api.test' } = {}) {
  const toasts = [];
  const listeners = {};
  const timers = new Map();
  let timerId = 0;
  const store = {
    getItem: key => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => { storage.set(key, String(value)); },
    removeItem: key => { storage.delete(key); }
  };
  const clipboardCalls = [];
  const navigator = {
    clipboard: clipboard ? { writeText: async text => { clipboardCalls.push(text); } } : undefined
  };
  if (share) navigator.share = share;
  const windowStub = {
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    dispatchEvent() { return true; },
    localStorage: store
  };
  const viewStub = view || null;
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {}, info() {} },
    localStorage: store,
    window: windowStub,
    document: {
      hidden,
      getElementById: id => (id === 'consoleView' ? viewStub : null),
      querySelectorAll: () => []
    },
    // Проба связи перед авто-жалобой «нет ответа» (жалобы №23, №24, №26).
    // Адрес API и сеть подменяются: настоящий сервер в юнит-прогоне не нужен.
    nasApiBase: () => apiBase,
    AbortController,
    ...(fetchStub ? { fetch: fetchStub } : {}),
    navigator,
    requestAnimationFrame: () => 0,
    setTimeout: (fn) => { const id = ++timerId; timers.set(id, fn); return id; },
    clearTimeout: id => { timers.delete(id); },
    showToastEl: (message, isError) => { toasts.push({ message, isError }); }
  });
  vm.runInContext(source, context, { filename: '00-config-state.js' });
  return {
    context,
    storage,
    toasts,
    clipboardCalls,
    listeners,
    run: code => vm.runInContext(code, context),
    logs: () => vm.runInContext('appConsoleLogs.slice()', context),
    flushTimers: () => { const pending = [...timers.values()]; timers.clear(); pending.forEach(fn => fn()); },
    // Проба связи отвечает обещанием: даём ему дойти до конца.
    settle: async () => { for (let i = 0; i < 6; i += 1) await new Promise(resolve => setImmediate(resolve)); }
  };
}

test('запись попадает в журнал с полями type/text/ts/src', () => {
  const app = createApp();
  app.run("appLog('log', 'net', 'GET /api/v1/shifts', '→ 200')");
  const logs = app.logs();
  assert.equal(logs.length, 1);
  const entry = logs[0];
  assert.equal(entry.type, 'log');
  assert.equal(entry.src, 'net');
  assert.equal(entry.text, 'GET /api/v1/shifts → 200');
  assert.equal(typeof entry.ts, 'number');
  assert.ok(entry.ts > 0, 'у записи есть время');
});

test('при переполнении остаётся ровно 800 последних записей', () => {
  const app = createApp();
  for (let i = 1; i <= 900; i += 1) app.run(`appLog('log', 'app', 'запись №${i}')`);
  const logs = app.logs();
  assert.equal(logs.length, 800);
  assert.equal(logs[0].text, 'запись №101', 'самые старые записи вытесняются');
  assert.equal(logs[799].text, 'запись №900', 'последняя запись на месте');
});

test('журнал восстанавливается из localStorage и не падает на битом JSON', () => {
  const saved = new Map();
  saved.set('wt_console_v1', JSON.stringify([
    { type: 'error', text: 'старая ошибка', ts: 1700000000000, src: 'error' },
    { type: 'log', text: 'старый запрос', ts: 1700000001000, src: 'net' }
  ]));
  const restored = createApp({ storage: saved });
  const logs = restored.logs();
  assert.equal(logs.length, 2, 'записи подняты после перезагрузки');
  assert.equal(logs[0].text, 'старая ошибка');
  assert.equal(logs[1].src, 'net');

  const broken = new Map();
  broken.set('wt_console_v1', '{"это": не журнал');
  const app = createApp({ storage: broken });
  assert.equal(app.logs().length, 0, 'битый JSON — начинаем с пустого журнала');
});

test('принудительное сохранение пишет журнал в localStorage (pagehide)', () => {
  const app = createApp();
  app.run("appLog('log', 'app', 'до перезагрузки')");
  assert.equal(app.storage.has('wt_console_v1'), false, 'обычная запись отложена ограничением частоты');
  app.listeners.pagehide.forEach(fn => fn());
  const raw = app.storage.get('wt_console_v1');
  assert.match(raw, /до перезагрузки/);
  assert.equal(JSON.parse(raw)[0].src, 'app');
});

test('Bearer, password=, token и телефон вырезаются из текста', () => {
  const app = createApp();
  app.run(`appLog('error', 'net',
    'Authorization: Bearer abc.def-123',
    'password=hunter2',
    '{"token":"secret-value"}',
    'звонок +79161234567')`);
  const text = app.logs()[0].text;
  assert.doesNotMatch(text, /abc\.def-123/, 'токен Authorization вырезан');
  assert.doesNotMatch(text, /hunter2/, 'пароль вырезан');
  assert.doesNotMatch(text, /secret-value/, 'token из JSON вырезан');
  assert.doesNotMatch(text, /\+79161234567/, 'телефон вырезан');
  assert.match(text, /Bearer \*\*\*/);
  assert.match(text, /password=\*\*\*/);
});

test('одна запись не длиннее 2000 символов, циклические объекты не роняют журнал', () => {
  const app = createApp();
  app.run(`const loop = { name: 'объект' }; loop.self = loop; appLog('log', 'app', loop, 'x'.repeat(5000));`);
  const logs = app.logs();
  assert.equal(logs.length, 1);
  assert.ok(logs[0].text.length <= 2000, 'запись обрезана до 2000 символов');
  assert.match(logs[0].text, /циклическая ссылка/);
});

test('запрос к серверу пишется без query и без токенов', () => {
  const app = createApp();
  app.run(`__wtLogRequest({ method: 'get', path: '/api/v1/tabel/presence?objectId=7&token=abc', status: 200, ms: 120 })`);
  const entry = app.logs()[0];
  assert.equal(entry.src, 'net');
  assert.match(entry.text, /^GET \/api\/v1\/tabel\/presence → 200 · 120 мс$/);
  assert.doesNotMatch(entry.text, /objectId|token=abc/);
});

test('ошибка запроса попадает в журнал с серверным кодом', () => {
  const app = createApp();
  app.run(`__wtLogRequest({ method: 'POST', path: '/api/v1/shifts/join', status: 409, ms: 87, code: 'shift-closing' })`);
  const entry = app.logs()[0];
  assert.equal(entry.type, 'warn');
  assert.equal(entry.src, 'net');
  assert.match(entry.text, /POST \/api\/v1\/shifts\/join → 409 · 87 мс · код shift-closing/);
});

test('фильтр «Сеть» отбирает записи src:net, остальные не показывает', () => {
  const view = { innerHTML: '', scrollTop: 0, scrollHeight: 0 };
  const app = createApp({ view });
  app.run("appLog('log', 'app', 'обычная запись'); __wtLogRequest({ method: 'GET', path: '/api/v1/session', status: 200, ms: 5 });");
  app.run("consoleFilter('net')");
  assert.match(view.innerHTML, /\[net\]/, 'у записи есть серая метка источника');
  assert.match(view.innerHTML, /\/api\/v1\/session/);
  assert.doesNotMatch(view.innerHTML, /обычная запись/, 'чужие записи скрыты');
  app.run("consoleFilter('all')");
  assert.match(view.innerHTML, /обычная запись/, 'фильтр «Все» возвращает журнал');
});

test('consoleShare без navigator.share копирует журнал и показывает тост', async () => {
  const app = createApp();
  app.run("appLog('error', 'shift', 'код shift-closing')");
  await app.context.consoleShare();
  assert.equal(app.clipboardCalls.length, 1, 'текст скопирован в буфер');
  assert.match(app.clipboardCalls[0], /\[ERROR\] \[shift\] код shift-closing/);
  assert.deepEqual(app.toasts.at(-1), { message: 'Журнал скопирован — вставьте в сообщение', isError: false });
});

test('consoleShare с navigator.share открывает системное «Поделиться»', async () => {
  const shared = [];
  const app = createApp({ share: async payload => { shared.push(payload); } });
  app.run("appLog('log', 'net', 'GET /api/v1/line/snapshot → 200 · 15 мс')");
  await app.context.consoleShare();
  assert.equal(shared.length, 1);
  assert.equal(shared[0].title, 'Журнал Самосвал');
  assert.match(shared[0].text, /GET \/api\/v1\/line\/snapshot/);
  assert.equal(app.toasts.length, 0, 'при успешном «Поделиться» тост не нужен');
});

test('отказ пользователя (AbortError) — молча выходим без ошибки и копии', async () => {
  const app = createApp({ share: async () => { const error = new Error('отмена'); error.name = 'AbortError'; throw error; } });
  app.run("appLog('log', 'app', 'запись')");
  await app.context.consoleShare();
  assert.equal(app.clipboardCalls.length, 0);
  assert.equal(app.toasts.length, 0);
});

test('текст для отправки обрезается до 40 000 символов (последние записи)', async () => {
  const app = createApp();
  for (let i = 1; i <= 100; i += 1) {
    app.run(`appLog('log', 'app', 'строка №${i} ' + 'я'.repeat(1000))`);
  }
  await app.context.consoleShare();
  const text = app.clipboardCalls[0];
  assert.ok(text.length <= 40000, `длина ${text.length} не больше 40 000`);
  assert.ok(text.length > 35000, 'журнал не обрезан до пустоты');
  assert.match(text, /строка №100/, 'в отправке есть последние записи');
  assert.doesNotMatch(text, /строка №1 /, 'самые старые записи в лимит не попали');
});

test('очистка консоли стирает и сохранённый журнал', () => {
  const app = createApp();
  app.run("appLog('log', 'app', 'мусор')");
  app.listeners.pagehide.forEach(fn => fn());
  assert.ok(app.storage.has('wt_console_v1'));
  app.run('consoleClear()');
  assert.equal(app.logs().length, 0);
  assert.equal(app.storage.has('wt_console_v1'), false);
});

// Слой запросов к серверу (synology/session-client.mjs) обязан отдавать в
// журнал метод, путь, код ответа и время — иначе по присланному логу нельзя
// понять, что именно ответил сервер.
test('session-client пишет каждый запрос в журнал: метод, путь, код, время', async () => {
  const { createNasClient } = await import('../../synology/session-client.mjs');
  const calls = [];
  const previous = globalThis.__wtLogRequest;
  globalThis.__wtLogRequest = info => calls.push(info);
  try {
    const okResponse = {
      ok: true, status: 200,
      headers: { get: () => null },
      json: async () => ({
        format: 'samosval-session', version: 1, source: 'ubuntu', workspaceId: 'main_workspace',
        identityReady: true,
        profile: { uid: 'one', status: 'active', role: 'admin', deleted: false },
        permissions: { tabs: ['line'], actions: [] }
      }),
      clone() { return this; }
    };
    const client = createNasClient({
      baseUrl: 'https://samosval-test.iluxa.pro',
      workspaceId: 'main_workspace',
      getUser: () => ({ uid: 'one', getIdToken: async () => 'token' }),
      fetchImpl: async () => okResponse
    });
    await client.readSession();
    assert.equal(calls.length, 1, 'один запрос — одна запись в журнале');
    const info = calls[0];
    assert.equal(info.method, 'GET');
    assert.equal(info.path, '/api/v1/session');
    assert.equal(info.status, 200);
    assert.equal(typeof info.ms, 'number');
    assert.equal(info.code, undefined, 'успешный ответ без кода ошибки');

    calls.length = 0;
    const failing = createNasClient({
      baseUrl: 'https://samosval-test.iluxa.pro',
      workspaceId: 'main_workspace',
      getUser: () => ({ uid: 'one', getIdToken: async () => 'token' }),
      fetchImpl: async () => ({
        ok: false, status: 409,
        headers: { get: () => null },
        json: async () => ({ error: 'shift-closing' }),
        clone() { return this; }
      })
    });
    await assert.rejects(failing.readSession(), { serverCode: 'shift-closing' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].status, 409);
    assert.equal(calls[0].code, 'shift-closing', 'серверный код ошибки попадает в журнал');
  } finally {
    if (previous === undefined) delete globalThis.__wtLogRequest;
    else globalThis.__wtLogRequest = previous;
  }
});

// Жалобы №3 и №4 (04.12.2026): «[авто] net: POST /api/v1/presence → нет
// ответа» и «GET /api/v2/shifts → нет ответа». Причина — не сервер: при
// возврате на экран приложение само обрывает зависшие чтения (abortInflight),
// и транспорт помечает такой обрыв кодом api-aborted. Журнал обязан отличать
// его от настоящего таймаута: обрыв по своей команде не заводит авто-жалобу,
// а реальный таймаут и 5xx — по-прежнему повод.
test('свой обрыв (api-aborted) не заводит авто-жалобу, а таймаут заводит', () => {
  const app = createApp();
  const complaints = [];
  app.context.window.__wtAutoError = (kind, text) => complaints.push({ kind, text });

  app.run(`__wtLogRequest({ method: 'POST', path: '/api/v1/presence', status: 0, ms: 20000, code: 'api-aborted' })`);
  const aborted = app.logs()[0];
  assert.match(aborted.text, /POST \/api\/v1\/presence → нет ответа/, 'запись в журнале остаётся');
  assert.match(aborted.text, /код api-aborted/);
  assert.deepEqual(complaints, [], 'свой обрыв — не сбой приложения');

  app.run(`__wtLogRequest({ method: 'GET', path: '/api/v2/shifts', status: 0, ms: 20000, code: 'api-timeout' })`);
  assert.equal(complaints.length, 1, 'настоящий таймаут остаётся поводом для жалобы');
  assert.equal(complaints[0].kind, 'net');
  assert.match(complaints[0].text, /GET \/api\/v2\/shifts → нет ответа/);
});

// Жалобы №12–13 (04.12.2026): «[авто] net: GET /api/v1/session → нет ответа» и
// «POST /api/v2/presence/heartbeat → нет ответа» приходили, когда телефон был
// в фоне: сеть засыпала, клиент обрывал запрос, а приложение считало это
// сбоем. Авто-жалоба на таймаут в фоне и на отметку присутствия — ложная.
test('таймаут в фоне и таймаут отметки присутствия не заводят авто-жалобу', () => {
  const background = createApp({ hidden: true });
  const bgComplaints = [];
  background.context.window.__wtAutoError = (kind, text) => bgComplaints.push(text);
  background.run(`__wtLogRequest({ method: 'GET', path: '/api/v1/session', status: 0, ms: 20000, code: 'api-timeout' })`);
  assert.match(background.logs()[0].text, /GET \/api\/v1\/session → нет ответа/, 'журнал всё равно пишет строку');
  assert.deepEqual(bgComplaints, [], 'телефон в фоне — не сбой приложения');

  const visible = createApp();
  const complaints = [];
  visible.context.window.__wtAutoError = (kind, text) => complaints.push(text);
  visible.run(`__wtLogRequest({ method: 'POST', path: '/api/v2/presence/heartbeat', status: 0, ms: 20000, code: 'api-timeout' })`);
  assert.deepEqual(complaints, [], 'отметка присутствия — служебный фон, а не сбой');

  visible.run(`__wtLogRequest({ method: 'GET', path: '/api/v1/session', status: 0, ms: 20000, code: 'api-timeout' })`);
  assert.equal(complaints.length, 1, 'на экране настоящий таймаут по-прежнему виден');
});

// Жалобы №20–22 (04.12.2026): «GET /api/v1/games → нет ответа»,
// «GET /api/v1/truck-phones → нет ответа» и «GET /api/v1/archive/snapshot →
// нет ответа» с кодом api-unreachable и временем 9–30 мс. По журналу Caddy
// эти запросы до сервера не дошли: браузер оборвал их сам, когда телефон
// ушёл в фон (net::ERR_ABORTED приходит как «Failed to fetch»). Это тот же
// случай, что таймаут в фоне, — авто-жалобы быть не должно. На экране
// недоступность сервера по-прежнему остаётся поводом.
test('обрыв связи в фоне (api-unreachable) не заводит авто-жалобу, а на экране заводит', () => {
  const background = createApp({ hidden: true });
  const bgComplaints = [];
  background.context.window.__wtAutoError = (kind, text) => bgComplaints.push(text);
  for (const path of ['/api/v1/games', '/api/v1/truck-phones', '/api/v1/archive/snapshot']) {
    background.run(`__wtLogRequest({ method: 'GET', path: '${path}', status: 0, ms: 18, code: 'api-unreachable' })`);
  }
  const bgLogs = background.logs();
  assert.equal(bgLogs.length, 3, 'журнал всё равно пишет строку на каждый запрос');
  assert.match(bgLogs[0].text, /GET \/api\/v1\/games → нет ответа/);
  assert.match(bgLogs[0].text, /код api-unreachable/);
  assert.deepEqual(bgComplaints, [], 'телефон в фоне — не сбой приложения');

  const visible = createApp();
  const complaints = [];
  visible.context.window.__wtAutoError = (kind, text) => complaints.push(text);
  visible.run(`__wtLogRequest({ method: 'GET', path: '/api/v1/games', status: 0, ms: 18, code: 'api-unreachable' })`);
  assert.equal(complaints.length, 1, 'на экране недоступность сервера по-прежнему видна');
});

// Браузер отвергает fetch с «signal is aborted without reason», когда клиент
// сам закрывает запрос. Это отмена, а не исключение: в журнале строка остаётся
// спокойной (info), авто-жалоба не уходит.
test('отмена запроса (AbortError) не считается ошибкой приложения', () => {
  const app = createApp();
  const complaints = [];
  app.context.window.__wtAutoError = (kind, text) => complaints.push(text);
  const handlers = app.listeners.unhandledrejection || [];
  assert.ok(handlers.length > 0, 'обработчик отказов обещаний установлен');
  handlers.forEach(fn => fn({ reason: { name: 'AbortError', message: 'signal is aborted without reason' } }));
  assert.deepEqual(complaints, [], 'отмена не превращается в жалобу');
  const entry = app.logs().at(-1);
  assert.equal(entry.type, 'info', 'в журнале запись спокойная');
  assert.match(entry.text, /aborted/);
});

// Жалобы №23, №24, №26 (04.12.2026): «нет ответа» — не доказательство отказа
// сервера. Пока телефон в фоне или меняет сеть, браузер обрывает начатые
// запросы сам, и такой обрыв приходит как api-unreachable уже на экране.
// Поэтому перед авто-жалобой идёт короткая проба /health/live: ответил —
// связь есть, обрыв был местный, жалобы нет (строка в журнале остаётся).
test('«нет ответа» без подтверждения сервера жалобы не заводит', () => {
  const app = createApp();
  const complaints = [];
  const probes = [];
  app.context.window.__wtAutoError = (kind, text) => complaints.push(text);
  app.context.window.__wtConfirmOutage = report => { probes.push(report); };
  app.run("__wtLogRequest({ method: 'POST', path: '/api/v1/presence', status: 0, ms: 63083, code: 'api-unreachable' })");
  assert.equal(probes.length, 1, 'перед жалобой спрашиваем сервер');
  assert.deepEqual(complaints, [], 'проба ещё не ответила — жалобы пока нет');
  assert.match(app.logs()[0].text, /POST \/api\/v1\/presence → нет ответа/);
});

test('проба сервера не ответила — жалоба приходит', () => {
  const app = createApp();
  const complaints = [];
  app.context.window.__wtAutoError = (kind, text) => complaints.push(text);
  app.context.window.__wtConfirmOutage = report => report();
  app.run("__wtLogRequest({ method: 'GET', path: '/api/v2/shifts', status: 0, ms: 90000, code: 'api-unreachable' })");
  assert.deepEqual(complaints, ['GET /api/v2/shifts → нет ответа'], 'сервер недоступен — это настоящий сбой');
});

test('5xx не ждёт пробы: сервер сам ответил ошибкой', () => {
  const app = createApp();
  const complaints = [];
  const probes = [];
  app.context.window.__wtAutoError = (kind, text) => complaints.push(text);
  app.context.window.__wtConfirmOutage = report => { probes.push(report); };
  app.run("__wtLogRequest({ method: 'POST', path: '/api/v1/admin/settings', status: 500, ms: 12 })");
  assert.deepEqual(probes, [], 'пятисотка — ответ сервера, проверять связь незачем');
  assert.deepEqual(complaints, ['POST /api/v1/admin/settings → 500']);
});

test('проба связи: живой сервер отменяет жалобу «нет ответа»', async () => {
  const calls = [];
  const app = createApp({ fetch: async url => { calls.push(url); return { ok: true, status: 200 }; } });
  const complaints = [];
  app.context.window.__wtAutoError = (kind, text) => complaints.push(text);
  app.run("__wtLogRequest({ method: 'GET', path: '/api/v2/presence/overview', status: 0, ms: 149, code: 'api-unreachable' })");
  await app.settle();
  assert.deepEqual(calls, ['https://api.test/health/live'], 'проба идёт на дешёвый /health/live без токена');
  assert.deepEqual(complaints, [], 'сервер жив — обрыв был местный, жалоба была бы ложной');
});

test('проба связи: недоступный сервер подтверждает жалобу', async () => {
  const app = createApp({ fetch: async () => { throw new TypeError('Failed to fetch'); } });
  const complaints = [];
  app.context.window.__wtAutoError = (kind, text) => complaints.push(text);
  app.run("__wtLogRequest({ method: 'GET', path: '/api/v2/shifts', status: 0, ms: 300, code: 'api-unreachable' })");
  await app.settle();
  assert.deepEqual(complaints, ['GET /api/v2/shifts → нет ответа'], 'сервер не ответил и на пробу — сбой настоящий');
});

test('проба связи: 503 на /health/live тоже считается недоступностью', async () => {
  const app = createApp({ fetch: async () => ({ ok: false, status: 503 }) });
  const complaints = [];
  app.context.window.__wtAutoError = (kind, text) => complaints.push(text);
  app.run("__wtLogRequest({ method: 'GET', path: '/api/v2/shifts', status: 0, ms: 300, code: 'api-unreachable' })");
  await app.settle();
  assert.equal(complaints.length, 1, 'сервер не готов — жалоба уходит');
});

test('проба связи: молчащий сервер не держит жалобу дольше четырёх секунд', async () => {
  const app = createApp({
    fetch: (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')));
    })
  });
  const complaints = [];
  app.context.window.__wtAutoError = (kind, text) => complaints.push(text);
  app.run("__wtLogRequest({ method: 'GET', path: '/api/v2/shifts', status: 0, ms: 300, code: 'api-unreachable' })");
  await app.settle();
  assert.deepEqual(complaints, [], 'пока проба идёт, жалобы нет');
  app.flushTimers();
  await app.settle();
  assert.equal(complaints.length, 1, 'через четыре секунды молчания — жалоба');
});

// Таймаут — другой случай: сервер ответил, но слишком поздно. Это настоящий
// признак медленного или зависшего маршрута, поэтому проба связи его не
// отменяет (проба ответит «жив», а маршрут всё равно не уложился).
test('таймаут на экране жалобу не отменяет и пробы не ждёт', () => {
  const app = createApp();
  const complaints = [];
  const probes = [];
  app.context.window.__wtAutoError = (kind, text) => complaints.push(text);
  app.context.window.__wtConfirmOutage = report => { probes.push(report); };
  app.run("__wtLogRequest({ method: 'GET', path: '/api/v2/shifts', status: 0, ms: 20000, code: 'api-timeout' })");
  assert.deepEqual(probes, [], 'таймаут — не обрыв связи');
  assert.equal(complaints.length, 1, 'медленный маршрут по-прежнему виден');
});
