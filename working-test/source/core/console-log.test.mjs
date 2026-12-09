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
function createApp({ storage = new Map(), share = null, clipboard = true, view = null, hidden = false } = {}) {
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
    flushTimers: () => { const pending = [...timers.values()]; timers.clear(); pending.forEach(fn => fn()); }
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

// Жалоба №97 (07.12.2026): в присланном журнале нельзя показывать параметры
// запроса — там бывают ключи табеля и идентификаторы объектов.
test('журнал запроса обрезает параметры адреса и не пишет данные', () => {
  const app = createApp();
  app.run('__wtLogRequest({method:"POST",path:"/api/v1/tabel/records?key=secret&objectId=private",status:503,ms:12,code:"api-http-503"})');
  const entry = app.logs().find(item => item.src === 'net');
  assert.ok(entry, 'запрос попал в журнал');
  assert.match(entry.text, /POST \/api\/v1\/tabel\/records → 503 · 12 мс/);
  assert.doesNotMatch(entry.text, /secret|private/);
});

// Слой запросов к серверу (synology/session-client.mjs) обязан отдавать в
// журнал метод, путь, код ответа и время — иначе по присланному логу нельзя
// понять, что именно ответил сервер.
test('табельный HTTP-клиент пишет безопасные метаданные в консоль админки', async () => {
  const { createTabelRemote } = await import('../../synology/tabel-remote.mjs');
  const calls=[];
  const previous=globalThis.__wtLogRequest;
  globalThis.__wtLogRequest=info=>calls.push(info);
  try {
    const remote=createTabelRemote({baseUrl:'https://samosval-test.iluxa.pro',getIdToken:async()=> 'private-token',fetchImpl:async(url,options)=>({
      ok:true,status:200,headers:{get:()=>null},json:async()=>({record:{revision:2,data:null}})
    })});
    await remote.read('_catalog/config');
    assert.equal(calls.length,1);
    assert.equal(calls[0].method,'GET');
    assert.equal(calls[0].path,'/api/v1/tabel/records');
    assert.equal(calls[0].status,200);
    assert.equal(typeof calls[0].ms,'number');
    assert.doesNotMatch(JSON.stringify(calls),/private-token|catalog|Authorization/);
  } finally {
    if(previous===undefined)delete globalThis.__wtLogRequest;else globalThis.__wtLogRequest=previous;
  }
});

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
// случай, что таймаут в фоне, — авто-жалобы быть не должно.
test('обрыв связи в фоне (api-unreachable) не заводит авто-жалобу', () => {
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
});

// Жалобы №86–88 (06.12.2026): «GET /api/v1/archive/snapshot → нет ответа»,
// «POST /api/v2/presence/heartbeat → нет ответа» и «GET /api/v1/games → нет
// ответа» пришли пачкой сразу после возврата APK из фона. Приложение само
// обрывает зависшие чтения (api-aborted) и тут же повторяет их, а сеть WebView
// просыпается мгновением позже — повтор падает с «Failed to fetch»
// (api-unreachable). Связь возвращается сама через секунды, сервер и адреса
// исправны. Поэтому одиночный обрыв — не сбой приложения: жалоба только когда
// тот же адрес не отвечает повторно, не раньше чем через две секунды.
test('одиночный обрыв не заводит жалобу, повтор того же адреса через 2 с — заводит', () => {
  const app = createApp();
  const complaints = [];
  app.context.window.__wtAutoError = (kind, text) => complaints.push({kind, text});

  app.run("__wtLogRequest({ method: 'GET', path: '/api/v1/archive/snapshot', status: 0, ms: 93, code: 'api-unreachable', at: 1000 })");
  assert.equal(app.logs().length, 1, 'журнал всё равно пишет строку');
  assert.deepEqual(complaints, [], 'одиночный перебой — не сбой приложения');

  app.run("__wtLogRequest({ method: 'GET', path: '/api/v1/archive/snapshot', status: 0, ms: 40, code: 'api-unreachable', at: 1500 })");
  assert.deepEqual(complaints, [], 'повтор внутри той же серии — всё ещё один перебой');

  app.run("__wtLogRequest({ method: 'GET', path: '/api/v1/archive/snapshot', status: 0, ms: 40, code: 'api-unreachable', at: 3100 })");
  assert.equal(complaints.length, 1, 'адрес молчит больше двух секунд — это сбой');
  assert.equal(complaints[0].kind, 'net');
  assert.match(complaints[0].text, /GET \/api\/v1\/archive\/snapshot → нет ответа/);

  app.run("__wtLogRequest({ method: 'GET', path: '/api/v1/archive/snapshot', status: 200, ms: 30, at: 4000 })");
  app.run("__wtLogRequest({ method: 'GET', path: '/api/v1/archive/snapshot', status: 0, ms: 20, code: 'api-unreachable', at: 9000 })");
  assert.equal(complaints.length, 1, 'после успешного ответа нужен новый повтор');

  app.run("__wtLogRequest({ method: 'GET', path: '/api/v1/games', status: 0, ms: 3, code: 'api-unreachable', at: 9000 })");
  assert.equal(complaints.length, 1, 'у каждого адреса свой счёт: чужой перебой не в счёт');
});

// Жалоба №100 (10.12.2026): «GET /api/v1/tabel/records → нет ответа» с кодом
// api-unreachable пришла ночью, когда телефон просыпался: два мгновенных
// отказа «Failed to fetch» (17–20 мс) с промежутком в один страховочный опрос
// (≈5 с). Между этими двумя моментами адрес никто не спрашивал, поэтому
// «молчит больше двух секунд» из правила жалоб №86–88 здесь не доказано:
// двух опросов в разные моменты достаточно, чтобы поймать перебой сети
// телефона. Настоящая недоступность адреса даёт серию из трёх и больше
// отказов подряд — тогда жалоба заводится, как и раньше.
test('два мгновенных обрыва в разные моменты — перебой сети, жалоба на третьем', () => {
  const app = createApp();
  const complaints = [];
  app.context.window.__wtAutoError = (kind, text) => complaints.push({kind, text});

  app.run("__wtLogRequest({ method: 'GET', path: '/api/v1/tabel/records', status: 0, ms: 18, code: 'api-unreachable', at: 1000 })");
  app.run("__wtLogRequest({ method: 'GET', path: '/api/v1/tabel/records', status: 0, ms: 15, code: 'api-unreachable', at: 6000 })");
  assert.equal(app.logs().length, 2, 'журнал всё равно пишет обе строки');
  assert.deepEqual(complaints, [], 'два отказа в разные моменты — ещё перебой связи, а не сбой адреса');

  app.run("__wtLogRequest({ method: 'GET', path: '/api/v1/tabel/records', status: 0, ms: 17, code: 'api-unreachable', at: 11000 })");
  assert.equal(complaints.length, 1, 'третий отказ подряд — адрес действительно недоступен');
  assert.equal(complaints[0].kind, 'net');
  assert.match(complaints[0].text, /GET \/api\/v1\/tabel\/records → нет ответа/);

  // Три отказа в серии, но без двух секунд между первым и последним (частые
  // повторы в одном окне) — тоже живой перебой, жалобы нет.
  app.run("__wtLogRequest({ method: 'GET', path: '/api/v1/games', status: 0, ms: 9, code: 'api-unreachable', at: 40000 })");
  app.run("__wtLogRequest({ method: 'GET', path: '/api/v1/games', status: 0, ms: 8, code: 'api-unreachable', at: 40300 })");
  app.run("__wtLogRequest({ method: 'GET', path: '/api/v1/games', status: 0, ms: 8, code: 'api-unreachable', at: 40600 })");
  assert.equal(complaints.length, 1, 'без двух секунд молчания жалобы нет даже у трёх отказов');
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
