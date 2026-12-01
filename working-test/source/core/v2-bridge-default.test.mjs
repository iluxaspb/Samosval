// Параллельные смены включены в канале по умолчанию (решение владельца
// 27.11.2026), поэтому мост v2 поднимается у всех, в том числе там, где сервер
// v2 ещё не отвечает. Проверяем поведение настоящего 21-nas-runtime.js в vm:
//
//   1) без флага мост не поднимается (отладочное выключение остаётся рабочим);
//   2) с флагом, но без единого ответа сервера, сбой моста НЕ попадает в общий
//      индикатор синхронизации — иначе экран показывал бы «Ошибка загрузки:
//      nas-shifts» вместо обычной работы v1;
//   3) когда мост уже отдал данные, сбой видим (проверка не вакуумная);
//   4) первый успешный ответ снимает накопленную ошибку, а не оставляет
//      «Перечитываем: nas-shifts» навсегда.
//
// Запуск: node --test working-test/source/core/v2-bridge-default.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const runtimeFile = fileURLToPath(new URL('./21-nas-runtime.js', import.meta.url));
const runtimeSource = readFileSync(runtimeFile, 'utf8');
const formattingSource = readFileSync(fileURLToPath(new URL('./03-formatting.js', import.meta.url)), 'utf8');

// Тело функции по балансу скобок: параметры вида {force=true}={} содержат свои
// фигурные скобки, поэтому тело ищется после закрывающей скобки параметров.
function functionBody(src, name) {
  const start = src.indexOf('function ' + name);
  if (start < 0) throw new Error('нет функции ' + name);
  const parens = src.indexOf('(', start);
  let depth = 0, bodyOpen = -1;
  for (let i = parens; i < src.length && bodyOpen < 0; i++) {
    if (src[i] === '(') depth++;
    else if (src[i] === ')') { depth--; if (!depth) bodyOpen = src.indexOf('{', i); }
  }
  let d = 0, end = bodyOpen;
  for (let i = bodyOpen; i < src.length; i++) {
    if (src[i] === '{') d++;
    else if (src[i] === '}') { d--; if (!d) { end = i; break; } }
  }
  return src.slice(start, end + 1);
}

function harness() {
  const reported = [];
  const marked = [];
  const warns = [];
  const events = [];
  const quietConsole = Object.create(console);
  quietConsole.warn = (...args) => warns.push(args);
  const c = {
    console: quietConsole,
    URL,
    Map,
    Set,
    Date,
    Promise,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    CustomEvent: class CustomEvent {
      constructor(type, init) { this.type = type; this.detail = init && init.detail; }
    },
    WORKSPACE_ID: 'main_workspace',
    WORKING_TEST_UBUNTU_API_BASE: 'https://stand.test',
    currentUid: 'uid_one',
    currentEmail: 'one@example.test',
    currentUserRole: 'admin',
    currentUserStatus: 'active',
    permissionsLoaded: true,
    state: { trucks: [], logs: [], truckStatus: {}, shift: null, objects: [], users: [] },
    settings: {},
    appConfig: {},
    syncState: { errors: {}, everConnected: {}, fromCache: {}, docCount: {}, pendingWrites: {} },
    initialized: false,
    document: {
      baseURI: 'https://stand.test/index-working-test.html',
      hidden: false,
      body: { setAttribute() {}, removeAttribute() {} },
      getElementById: () => ({ style: {}, textContent: '', classList: { add() {}, remove() {} } }),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {}
    },
    window: {
      dispatchEvent: event => { events.push(event); return true; },
      addEventListener() {}
    },
    navigator: { onLine: true },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    // Доставка изменений (49-change-feed.js) в этот харнесс не загружена:
    // интервалы остаются прежними, поток не поднимается.
    nasFeedIntervalMs: ms => ms,
    nasFeedActive: () => false,
    nasFeedAllowPoll: () => true,
    nasFeedTabelPollMs: () => 5000,
    nasFeedBindVisibility: () => {},
    nasFeedStart: async () => false,
    nasFeedStop: () => {},
    // Зависимости настоящего getSyncStatus (03-formatting.js): без них шапку
    // в этом харнессе не проверить.
    offlinePendingCount: () => 0,
    offlineServerUnreachable: false,
    offlineStatusSince: 0,
    OFFLINE_UI_GRACE_MS: 3000,
    pendingOps: 0,
    offlineUnreviewedFailures: () => [],
    reportSyncError: (source, error) => reported.push({ source, error }),
    // Повторяет наблюдаемую часть настоящего markSync из 03-formatting.js:
    // успешное чтение снимает ошибку источника и подтверждает его.
    markSync: (source, fromCache, hasPending, count) => {
      marked.push({ source, fromCache, hasPending, count });
      if (fromCache) c.syncState.fromCache[source] = true;
      else { delete c.syncState.errors[source]; c.syncState.everConnected[source] = true; }
      c.syncState.docCount[source] = count || 0;
    },
    updateSyncUI() {}
  };
  vm.createContext(c);
  vm.runInContext(runtimeSource, c, { filename: runtimeFile });
  return { c, reported, marked, warns, events };
}

// Реальная шапка приложения: тот же getSyncStatus, что рисует «Загрузка данных
// и прав…» / «Ошибка загрузки: …» / «Всё на сервере».
function syncStatus(h) {
  return vm.runInContext(functionBody(formattingSource, 'getSyncStatus') + '\ngetSyncStatus()', h.c);
}

// Мост поднимается вручную: фейковые store и транспорт повторяют контракт
// 40-shift-contexts.js / 41-v2-transport.js только в той части, которую читает
// 21-nas-runtime.js (visibleShifts и подписка с колбэками).
function bridge(h, { rows = [], context = null, openable = true } = {}) {
  const state = { rows, context, handlers: null, closed: false };
  const store = {
    visibleShifts: () => state.rows.slice(),
    // Настоящий store выбирает рабочую смену только среди тех, куда человека
    // пускают (joinState member/bypass). В фейке список короткий — берём первую,
    // если проверка не просит обратного.
    activeShiftId: () => (openable === false ? null : (state.rows[0] && state.rows[0].shiftId) || null),
    visibleContext: () => state.context
  };
  h.c.WorkingTestShiftContexts = { createShiftContextStore: () => store };
  h.c.WorkingTestV2Transport = {
    createV2Transport: () => ({
      subscribeShifts(handlers) {
        state.handlers = handlers;
        return { close() { state.closed = true; }, wake() {} };
      }
    })
  };
  const client = { uid: 'uid_one', workspaceId: 'main_workspace', requestV2: async () => ({}) };
  h.c.__client = client;
  vm.runInContext('nasRuntimeClient=__client;nasRuntimeEpoch=1;', h.c);
  const started = h.c.nasStartV2Shifts(1, client);
  return { started, state, store, client };
}

test('без флага мост не поднимается и не подписывается на сервер', () => {
  const h = harness();
  const fake = bridge(h);
  assert.equal(fake.started, null, 'флаг не выставлен — мост молчит');
  assert.equal(fake.state.handlers, null, 'подписки нет: запросов v2 нет');
  assert.equal(h.c.nasV2Shifts(), null);
});

test('с флагом мост поднимается даже там, где сервер v2 ещё не отвечает', () => {
  const h = harness();
  h.c.WORKING_TEST_V2_SHIFTS = true;
  const fake = bridge(h);
  assert.ok(fake.started, 'мост поднят');
  assert.equal(typeof fake.state.handlers.onList, 'function');
  assert.equal(typeof fake.state.handlers.onError, 'function');
});

test('до первого ответа сбой моста не красит общий индикатор синхронизации', () => {
  const h = harness();
  h.c.WORKING_TEST_V2_SHIFTS = true;
  const fake = bridge(h);
  const error = Object.assign(new Error('api-http-404'), { code: 'api-http-404', status: 404 });
  fake.state.handlers.onError(error);
  fake.state.handlers.onError(error);
  assert.deepEqual(h.reported, [], 'баннер «Ошибка загрузки: nas-shifts» не появляется');
  assert.equal(h.c.syncState.errors['nas-shifts'], undefined, 'ошибки в syncState нет');
  assert.equal(h.warns.length, 1, 'причина видна в консоли ровно один раз, без спама каждые 4 с');
});

test('когда мост уже отдал данные, сбой видим пользователю', () => {
  const h = harness();
  h.c.WORKING_TEST_V2_SHIFTS = true;
  const fake = bridge(h, { rows: [{ shiftId: 'shift_a', state: 'active' }] });
  fake.state.handlers.onError(Object.assign(new Error('api-http-500'), { code: 'api-http-500', status: 500 }));
  assert.equal(h.reported.length, 1, 'реальный сбой работающего моста не скрывается');
  assert.equal(h.reported[0].source, 'nas-shifts');
});

test('первый успешный ответ снимает накопленную ошибку моста', () => {
  const h = harness();
  h.c.WORKING_TEST_V2_SHIFTS = true;
  const fake = bridge(h, { rows: [{ shiftId: 'shift_a', state: 'active' }] });
  h.c.syncState.errors['nas-shifts'] = { code: 'unavailable', message: 'нет связи', at: 1 };
  fake.state.handlers.onList({ listGeneration: 2, items: [{ shiftId: 'shift_a' }], nextCursor: null });
  assert.equal(h.c.syncState.errors['nas-shifts'], undefined, '«Перечитываем: nas-shifts» не остаётся навсегда');
  assert.deepEqual(h.marked, [{ source: 'nas-shifts', fromCache: false, hasPending: false, count: 1 }]);
  assert.equal(h.events.length, 1, 'список по-прежнему доходит до интерфейса');
  assert.equal(h.events[0].type, 'samosval-working-test-shifts');
});

test('снимок смены тоже считается успехом моста и доходит до интерфейса', () => {
  const h = harness();
  h.c.WORKING_TEST_V2_SHIFTS = true;
  const fake = bridge(h, { rows: [{ shiftId: 'shift_a', state: 'active' }] });
  h.c.syncState.errors['nas-shifts'] = { code: 'unavailable', message: 'нет связи', at: 1 };
  fake.state.handlers.onSnapshot({ generation: 4, shiftId: 'shift_a', revision: 2, applied: true, visible: true });
  assert.equal(h.c.syncState.errors['nas-shifts'], undefined);
  assert.equal(h.events[0].type, 'samosval-working-test-shift-snapshot');
  assert.equal(h.events[0].detail.generation, 4);
});

// Пока открыто две смены, legacy-чтение линии отвечает 409 multiple-active-shifts,
// поэтому markSync('nas'|'shift'|'status'|'logs') не вызывался вовсе: шапка
// навсегда оставалась «Загрузка данных и прав…», а любая случайная ошибка
// превращалась в неснимаемую плашку «Ошибка загрузки: nas» (жалоба владельца
// 28.11.2026). Снимок выбранной смены v2 — такой же подтверждённый ответ
// сервера, и он обязан подтверждать эти источники.
test('снимок выбранной смены v2 подтверждает линию и снимает ошибку «nas»', () => {
  const h = harness();
  h.c.WORKING_TEST_V2_SHIFTS = true;
  const context = {
    shiftId: 'shift_a',
    shift: { shiftId: 'shift_a', state: 'active' },
    snapshot: { logs: [{ id: 'l1' }, { id: 'l2' }], statuses: [{ id: 't1' }] }
  };
  const fake = bridge(h, { rows: [{ shiftId: 'shift_a', state: 'active' }], context });
  h.c.syncState.errors.nas = { code: 'api-timeout', message: 'api-timeout: response-headers', at: 1 };
  h.c.syncState.errors.shift = { code: 'api-timeout', message: 'api-timeout: response-headers', at: 1 };
  fake.state.handlers.onSnapshot({ generation: 4, shiftId: 'shift_a', revision: 2, applied: true, visible: true });
  const marked = Object.fromEntries(h.marked.map(entry => [entry.source, entry.count]));
  for (const source of ['shift', 'status', 'logs', 'nas']) {
    assert.ok(source in marked, 'источник ' + source + ' подтверждён снимком v2');
  }
  assert.equal(marked.logs, 2, 'количество рейсов берётся из снимка');
  assert.equal(marked.status, 1, 'количество статусов берётся из снимка');
  assert.equal(h.c.syncState.errors.nas, undefined, 'ошибка «nas» снимается успешным снимком v2');
  assert.equal(h.c.initialized, true, 'первый подтверждённый снимок завершает первичную загрузку');
});

test('снимок невыбранной смены не подтверждает линию', () => {
  const h = harness();
  h.c.WORKING_TEST_V2_SHIFTS = true;
  const context = {
    shiftId: 'shift_a',
    shift: { shiftId: 'shift_a', state: 'active' },
    snapshot: { logs: [{ id: 'l1' }], statuses: [] }
  };
  const fake = bridge(h, { rows: [{ shiftId: 'shift_a', state: 'active' }], context });
  fake.state.handlers.onSnapshot({ generation: 4, shiftId: 'shift_b', revision: 2, applied: true, visible: false });
  assert.deepEqual(h.marked, [], 'снимок соседней смены не выдаётся за линию');
  assert.equal(h.c.initialized, false);
});

test('непринятый снимок v2 не подтверждает линию', () => {
  const h = harness();
  h.c.WORKING_TEST_V2_SHIFTS = true;
  const context = { shiftId: 'shift_a', shift: { shiftId: 'shift_a' }, snapshot: { logs: [], statuses: [] } };
  const fake = bridge(h, { rows: [{ shiftId: 'shift_a', state: 'active' }], context });
  fake.state.handlers.onSnapshot({ generation: 4, shiftId: 'shift_a', revision: 2, applied: false, visible: true });
  assert.deepEqual(h.marked, [], 'отказ применения (устаревшая ревизия) не считается подтверждением');
});

// Жалоба владельца 29.11.2026 (отладочная роль master на живом тестовом DB):
// в workspace открыты ДВЕ активные смены, пользователь не участник ни одной.
// v2-список для него пуст, v1-снимок законно отвечает 409 multiple-active-shifts.
// Прежнее правило «пустой список → читаем v1» держало шапку на «Загрузка данных
// и прав…» (initialized никогда не становился true), а вариант «показать 409»
// ещё хуже: «Ошибка загрузки: nas» каждые 4 секунды.
//
// Правильная семантика: пустой успешный v2-список — это подтверждённый ответ
// «видимой смены у пользователя нет». Линия пуста по факту, первичная загрузка
// завершается без выдуманного снимка, а 409 не превращается в вечную ошибку.
// Не-участнику данные линии через v1 в multi-shift режиме не выдаются: сервер
// их и не отдаёт, а клиент не должен выдавать отказ за сбой загрузки.
test('пустой v2-список (2+ смены, не участник) завершает загрузку пустой линией', () => {
  const h = harness();
  h.c.WORKING_TEST_V2_SHIFTS = true;
  // Сеанс и права уже пришли (так и бывает: шапка живёт, а линия — нет).
  for (const source of ['profile', 'permissions', 'trucks']) h.c.syncState.everConnected[source] = true;
  h.c.permissionsLoaded = true;
  // rows пуст: пользователь без членства, глобально открыто две смены.
  const fake = bridge(h, { rows: [] });
  const before = syncStatus(h);
  assert.equal(before.state, 'init', 'до ответа моста шапка ещё ждёт линию');
  assert.equal(before.text, 'Загрузка данных и прав…', 'именно этот текст и «зависал»');
  // Мост уже ответил один раз — с этого момента он владелец линии.
  fake.state.handlers.onList({ listGeneration: 1, items: [], nextCursor: null });
  const counts = Object.fromEntries(h.marked.map(entry => [entry.source, entry.count]));
  for (const source of ['nas', 'shift', 'status', 'logs']) {
    assert.equal(counts[source], 0, 'источник линии ' + source + ' подтверждён нулём');
  }
  assert.equal(h.c.syncState.everConnected.shift, true, 'смена подтверждена сервером');
  assert.equal(h.c.syncState.everConnected.status, true, 'статусы машин подтверждены сервером');
  assert.equal(vm.runInContext('initialized', h.c), true,
    'первичная загрузка завершена, шапка не висит на «Загрузка данных и прав…»');
  assert.equal(syncStatus(h).state, 'ok', 'шапка успокаивается: ' + JSON.stringify(syncStatus(h)));
  assert.equal(h.c.state.shift, null, 'снимок не выдуман: смены нет');
  assert.deepEqual(h.c.state.logs, [], 'рейсов нет');
  assert.deepEqual(h.c.state.truckStatus, {}, 'статусов машин нет');
  assert.deepEqual(h.reported, [], 'ошибок нет');

  // Тот же 409, что отдаёт v1 при двух открытых сменах.
  const refusal = Object.assign(new Error('multiple-active-shifts'), {
    code: 'api-http-409', serverCode: 'multiple-active-shifts', status: 409
  });
  h.c.nasLegacyLineError(refusal);
  assert.deepEqual(h.reported, [], '409 при живом мосте не красит шапку «Ошибка загрузки: nas»');
  assert.equal(h.c.syncState.errors.nas, undefined, 'ошибка «nas» не записывается');
  assert.equal(vm.runInContext('nasLegacyLineReadAllowed()', h.c), false,
    'повторять заведомо конфликтный v1-запрос каждые 4 секунды не нужно');
  // Отказ не вечен: вторую смену закрыли — линия снова одна, v1 должен ожить.
  vm.runInContext('nasV2LineRefusedAt=Date.now()-NAS_V2_LINE_REFUSED_RETRY_MS-1000;', h.c);
  assert.equal(vm.runInContext('nasLegacyLineReadAllowed()', h.c), true,
    'через паузу v1 спрашивается снова: отказ не превращается в «линии нет никогда»');
});

test('пустой v2-список подтверждает линию один раз, а не на каждом опросе', () => {
  const h = harness();
  h.c.WORKING_TEST_V2_SHIFTS = true;
  const fake = bridge(h, { rows: [] });
  fake.state.handlers.onList({ listGeneration: 1, items: [], nextCursor: null });
  const after = h.marked.length;
  fake.state.handlers.onList({ listGeneration: 2, items: [], nextCursor: null });
  fake.state.handlers.onList({ listGeneration: 3, items: [], nextCursor: null });
  assert.equal(h.marked.length, after, 'повторный пустой список не подтверждает источники заново');
});

test('непустой v2-список ничего не подтверждает до успешного снимка смены', () => {
  const h = harness();
  h.c.WORKING_TEST_V2_SHIFTS = true;
  const context = {
    shiftId: 'shift_a',
    shift: { shiftId: 'shift_a', state: 'active' },
    snapshot: { logs: [{ id: 'l1' }], statuses: [{ id: 't1' }] }
  };
  const fake = bridge(h, { rows: [{ shiftId: 'shift_a', state: 'active' }], context });
  fake.state.handlers.onList({ listGeneration: 1, items: [{ shiftId: 'shift_a' }], nextCursor: null });
  assert.deepEqual(h.marked, [], 'список смен — не снимок: линию он не подтверждает');
  assert.equal(vm.runInContext('initialized', h.c), false, 'первичная загрузка ждёт снимок');
  assert.equal(h.c.state.shift, null, 'данные линии из списка не выдумываются');
});

test('старый сервер без маршрутов v2: 409 остаётся видимой ошибкой', () => {
  const h = harness();
  h.c.WORKING_TEST_V2_SHIFTS = true;
  const fake = bridge(h, { rows: [] });
  fake.state.handlers.onError(Object.assign(new Error('api-http-404'), { code: 'api-http-404', status: 404 }));
  assert.equal(vm.runInContext('nasV2Unsupported', h.c), true, 'старый сервер распознан');
  h.c.nasLegacyLineError(Object.assign(new Error('multiple-active-shifts'), {
    code: 'api-http-409', serverCode: 'multiple-active-shifts', status: 409
  }));
  assert.equal(h.reported.length, 1, 'без v2 отказ v1 — настоящая ошибка, её видно');
  assert.equal(h.reported[0].source, 'nas');
  assert.equal(vm.runInContext('nasV2LineRefused', h.c), false, 'флаг отказа не ставится');
});

test('мост ещё не ответил: 409 остаётся видимой ошибкой', () => {
  const h = harness();
  h.c.WORKING_TEST_V2_SHIFTS = true;
  bridge(h, { rows: [] });
  h.c.nasLegacyLineError(Object.assign(new Error('multiple-active-shifts'), {
    code: 'api-http-409', serverCode: 'multiple-active-shifts', status: 409
  }));
  assert.equal(h.reported.length, 1, 'пока линия не подтверждена мостом, отказ честно виден');
});

test('пустой v2-список не перебивает линию, уже подтверждённую v1 (не мигрированная смена)', () => {
  const h = harness();
  h.c.WORKING_TEST_V2_SHIFTS = true;
  const fake = bridge(h, { rows: [] });
  // v1 отдал настоящую смену, которой нет в v2-списке: линия уже есть.
  h.c.state.shift = { id: 'legacy_shift', shiftId: 'legacy_shift' };
  h.c.syncState.everConnected.shift = true;
  h.c.syncState.docCount.shift = 1;
  fake.state.handlers.onList({ listGeneration: 1, items: [], nextCursor: null });
  assert.deepEqual(h.marked, [], 'нули не перебивают подтверждённую v1-линию');
  assert.equal(h.c.syncState.docCount.shift, 1, 'количество смен осталось прежним');
});

// Замечание владельца 01.12.2026: при смене аккаунта на мастера или лопатаря
// шапка показывала «Ошибка загрузки: nas-shifts», хотя связь была в порядке.
// Причина: список открытых смен видят все, а содержимое читает только участник,
// и ответ 404 shift-not-visible попадал в общий индикатор связи. Хуже — 404
// считался признаком «сервер не знает маршрутов v2» и навсегда выключал мост.
test('отказ по участию не красит шапку и не выключает v2', () => {
  const h = harness();
  h.c.WORKING_TEST_V2_SHIFTS = true;
  const fake = bridge(h, { rows: [{ shiftId: 'shift_a', state: 'active' }] });
  const error = Object.assign(new Error('api-http-404'), { code: 'shift-not-visible', status: 404 });
  fake.state.handlers.onError(error);
  fake.state.handlers.onError(error);
  assert.deepEqual(h.reported, [], '«Ошибка загрузки: nas-shifts» не появляется');
  assert.equal(h.c.syncState.errors['nas-shifts'], undefined, 'ошибки в syncState нет');
  assert.equal(vm.runInContext('nasV2Unsupported', h.c), false, 'мост v2 не выключается из-за отказа по участию');
  assert.equal(h.warns.length, 1, 'причина видна в консоли ровно один раз, без спама каждые 4 с');
});

test('отказ 403 not-shift-member тоже не сбой связи', () => {
  const h = harness();
  h.c.WORKING_TEST_V2_SHIFTS = true;
  const fake = bridge(h, { rows: [{ shiftId: 'shift_a', state: 'active' }] });
  fake.state.handlers.onError(Object.assign(new Error('api-http-403'), { code: 'not-shift-member', status: 403 }));
  assert.deepEqual(h.reported, []);
  assert.equal(vm.runInContext('nasV2Unsupported', h.c), false);
});

// Тот же случай с другой стороны: смена в списке есть, но человек в неё не
// входит. Тогда у него нет рабочей смены — линия пустая по факту, а не из-за
// сбоя. Источники линии подтверждаются нулями, шапка спокойная.
test('список с чужой сменой подтверждает пустую линию, а не ошибку', () => {
  const h = harness();
  h.c.WORKING_TEST_V2_SHIFTS = true;
  const fake = bridge(h, { rows: [{ shiftId: 'shift_a', state: 'active', joinState: 'can-request' }], openable: false });
  fake.state.handlers.onList({
    listGeneration: 1,
    items: [{ shiftId: 'shift_a', state: 'active', joinState: 'can-request' }],
    nextCursor: null
  });
  assert.deepEqual(h.reported, [], 'красной плашки нет');
  assert.deepEqual(h.marked.map(entry => entry.source), ['nas', 'shift', 'status', 'logs'],
    'линия подтверждена пустой: не-участник видит «Нет машин», а не ошибку');
  assert.equal(h.c.initialized, true, 'первичная загрузка завершена');
  const status = syncStatus(h);
  assert.notEqual(status.state, 'error', 'шапка не показывает ошибку загрузки');
  assert.doesNotMatch(status.text, /Ошибка загрузки/);
});
