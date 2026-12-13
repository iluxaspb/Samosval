// Транспорт v2 параллельных смен (41-v2-transport.js).
//
// Проверяем тот самый файл, который уходит в сборку: classic script грузится в
// vm вместе с store контекстов задачи 13, поэтому тест доказывает и глобальный
// контракт (`globalThis.WorkingTestV2Transport`), и работу через store.
//
// Запуск: node --test working-test/source/core/v2-transport.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createNasClient } from '../../synology/session-client.mjs';

const here = fileURLToPath(new URL('./', import.meta.url));
// structuredClone и URLSearchParams передаём из хоста: иначе объекты из vm
// принадлежат другому realm и глубокое сравнение в тесте ведёт себя иначе.
const sandbox = { structuredClone, URLSearchParams, console };
const context = vm.createContext(sandbox);
for (const name of ['40-shift-contexts.js', '41-v2-transport.js']) {
  const file = here + name;
  vm.runInContext(readFileSync(file, 'utf8'), context, { filename: file });
}
const contextsApi = sandbox.WorkingTestShiftContexts || {};
const transportApi = sandbox.WorkingTestV2Transport || {};

const WORKSPACE = 'workspace_main';
const UID = 'uid_alpha';

// Настоящий обработчик состояний потока из 49-change-feed.js: тест подписки
// проверяет не литералы 4000/60000, а продуктовый код, который решает, когда
// включать страховочный темп (живой поток → 60 с, три сбоя подряд → 4 с,
// восстановление → снова 60 с).
const feedSandbox = {
  console: { info() {}, log() {}, warn() {}, error() {} },
  nasV2Bridge: null,
  resumeCount: 0,
  nasResumePolling() { feedSandbox.resumeCount += 1; },
};
const feedContext = vm.createContext(feedSandbox);
vm.runInContext(readFileSync(here + '49-change-feed.js', 'utf8'), feedContext, { filename: '49-change-feed.js' });

const shiftA = { shiftId: 'shift_a', state: 'active', objectId: 'object_1', objectName: 'Невский проспект', workDate: '2026-11-23', shiftType: 'day', shiftRevision: 3 };
const shiftB = { shiftId: 'shift_b', state: 'active', objectId: 'object_2', objectName: 'Пулково', workDate: '2026-11-23', shiftType: 'night', shiftRevision: 5 };

function memoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); }
  };
}

function makeStore() {
  return contextsApi.createShiftContextStore({ storage: memoryStorage(), uid: UID, workspaceId: WORKSPACE });
}

function snapshot(shiftId, overrides = {}) {
  const revision = overrides.shiftRevision ?? 4;
  const base = shiftId === 'shift_b' ? shiftB : shiftA;
  return {
    protocolVersion: 2,
    workspaceId: WORKSPACE,
    shiftId,
    shiftRevision: revision,
    shift: { ...base, shiftId, id: shiftId, shiftRevision: revision },
    members: [{ uid: UID, shiftId }],
    statuses: [{ id: 'truck_1', shiftId, cycleRevision: 2, ttnRevision: 1 }],
    logs: [{ id: 'log_1', shiftId, truckId: 'truck_1' }],
    detachedOpenTrips: [],
    revisions: { shift: revision, status: 2, ttn: 1 },
    serverGeneration: 'server-' + revision,
    pendingServerReceipts: 0,
    ...overrides
  };
}

function receipt(operationId, result = {}) {
  return { protocolVersion: 2, operationId, replayed: false, result };
}

// Ошибка в том виде, в каком её бросает session-client.
function nasError(code, extra = {}) {
  const error = new Error(code);
  error.name = 'NasClientError';
  Object.assign(error, { code, status: 0, retryable: false, uncertain: false }, extra);
  return error;
}

// Фейковый общий запрос. handler(call, index) возвращает тело ответа или
// бросает ошибку; транспорт обязан сам разобрать ответ.
function harness(handler, options = {}) {
  const calls = [];
  const request = async (path, opts = {}) => {
    const call = {
      path,
      method: opts.method || (opts.operation === undefined ? 'GET' : 'POST'),
      body: opts.operation === undefined ? undefined : structuredClone(opts.operation)
    };
    calls.push(call);
    return handler(call, calls.length);
  };
  const store = options.store === undefined ? makeStore() : options.store;
  // Личность транспорта — тоже часть фикстуры: второй пользователь обязан
  // получить свой uid и своё рабочее пространство, а не значения по умолчанию.
  const uid = options.uid === undefined ? UID : options.uid;
  const workspaceId = options.workspaceId === undefined ? WORKSPACE : options.workspaceId;
  const transport = transportApi.createV2Transport({ request, uid, workspaceId, store });
  return { calls, store, transport, uid, workspaceId };
}

function silentTimers() {
  return { setTimeout: () => 0, clearTimeout: () => {} };
}

// Ручные таймеры подписки: тест сам решает, когда «пройдёт время», и видит
// фактическую задержку каждого следующего опроса.
function manualClock() {
  let seq = 0;
  let pending = null;
  return {
    setTimeout(fn, delay) { pending = { id: ++seq, fn, delay }; return pending.id; },
    clearTimeout(id) { if (pending && pending.id === id) pending = null; },
    get size() { return pending ? 1 : 0; },
    // Задержка назначенного таймера без его срабатывания.
    peek() {
      if (!pending) throw new Error('нет запланированного таймера');
      return pending.delay;
    },
    // Забирает назначенный таймер: задержка видна тесту до срабатывания.
    take() {
      const entry = pending;
      pending = null;
      if (!entry) throw new Error('нет запланированного таймера');
      return { delay: entry.delay, fn: entry.fn };
    },
    async fire() {
      const entry = this.take();
      entry.fn();
      // Тик асинхронный: даём ему завершиться, не полагаясь на «магические» паузы.
      for (let index = 0; index < 50; index++) await new Promise(resolve => setImmediate(resolve));
      return entry.delay;
    }
  };
}

// Ожидание асинхронного состояния без таймеров и без «магических» пауз.
async function until(check, label) {
  for (let index = 0; index < 100; index++) {
    if (check()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('не дождались: ' + label);
}

test('классический скрипт публикует полный набор команд v2', () => {
  assert.equal(typeof transportApi.createV2Transport, 'function', 'глобальный контракт WorkingTestV2Transport');
  const { transport } = harness(() => ({}));
  for (const name of [
    'listShifts', 'readShiftSnapshot', 'createShift', 'changeShiftObject',
    'addMember', 'removeMember', 'addTruck', 'removeTruck',
    'forceTransferTruck', 'completeDetachedTrip', 'submitLineV2',
    'prepareClose', 'confirmMaterial', 'finishClose', 'cancelClose', 'readRestoredArchive', 'submitArchiveV2',
    'subscribeShifts', 'refreshCrossShift'
  ]) assert.equal(typeof transport[name], 'function', name);
});

test('непрозрачный курсор передаётся и возвращается байт-в-байт', async () => {
  const cursor = 'eyJ2IjoxfQ==+/~x y';
  const nextCursor = 'eyJ2IjoyfQ==+/~z';
  const { transport, calls, store } = harness(() => ({ items: [shiftA], nextCursor }));
  const list = await transport.listShifts({ cursor });
  assert.equal(list.ok, true);
  assert.equal(list.nextCursor, nextCursor, 'nextCursor не пересобирается');
  const query = new URLSearchParams(calls[0].path.split('?')[1]);
  assert.equal(query.get('cursor'), cursor, 'курсор доезжает до сервера без потерь');
  assert.equal(query.get('state'), 'active,closing');
  assert.equal(query.get('limit'), '50');
  assert.equal(store.visibleShifts().map(row => row.shiftId).join(','), 'shift_a');
});

test('список с чужим workspace не публикуется в контексты', async () => {
  const { transport, store } = harness(() => ({ items: [{ ...shiftA, workspaceId: 'other_workspace' }], nextCursor: null }));
  store.replaceVisibleShifts([shiftB]);
  const list = await transport.listShifts({});
  assert.equal(list.ok, false);
  assert.equal(list.error.code, 'invalid-api-response');
  assert.equal(list.error.details.reason, 'workspace-mismatch');
  assert.equal(store.visibleShifts().map(row => row.shiftId).join(','), 'shift_b', 'прежний список сохранён');
});

test('поздний список отменённого поколения не публикуется', async () => {
  const pending = [];
  const { transport, store } = harness(call => new Promise(resolve => pending.push(resolve)));
  store.replaceVisibleShifts([shiftA]);
  const first = transport.listShifts({});
  const second = transport.listShifts({});
  await until(() => pending.length === 2, 'два списка');
  pending[1]({ items: [shiftB], nextCursor: null });
  const secondResult = await second;
  pending[0]({ items: [shiftA], nextCursor: null });
  const firstResult = await first;
  assert.equal(secondResult.ok, true);
  assert.equal(firstResult.ok, false);
  assert.equal(firstResult.error.code, 'stale-list-generation');
  assert.equal(store.visibleShifts().map(row => row.shiftId).join(','), 'shift_b', 'остался новый список');
});

test('снимок с другим protocolVersion не публикуется', async () => {
  const { transport, store } = harness(() => snapshot('shift_a', { protocolVersion: 1 }));
  store.replaceVisibleShifts([shiftA]);
  const result = await transport.readShiftSnapshot({ shiftId: 'shift_a' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'invalid-api-response');
  assert.equal(result.error.details.reason, 'protocol-version-mismatch');
  assert.equal(store.context('shift_a').loaded, false);
});

test('снимок другой смены не публикуется', async () => {
  const { transport, store } = harness(() => snapshot('shift_b'));
  store.replaceVisibleShifts([shiftA]);
  const result = await transport.readShiftSnapshot({ shiftId: 'shift_a' });
  assert.equal(result.ok, false);
  assert.equal(result.error.details.reason, 'shift-mismatch');
  assert.equal(store.context('shift_a').loaded, false);
});

test('снимок с чужим workspace не публикуется', async () => {
  const { transport, store } = harness(() => snapshot('shift_a', { workspaceId: 'other_workspace' }));
  store.replaceVisibleShifts([shiftA]);
  const result = await transport.readShiftSnapshot({ shiftId: 'shift_a' });
  assert.equal(result.ok, false);
  assert.equal(result.error.details.reason, 'workspace-mismatch');
  assert.equal(store.context('shift_a').loaded, false);
});

test('снимок со строкой статуса чужой смены не публикуется', async () => {
  const { transport, store } = harness(() => snapshot('shift_a', { statuses: [{ id: 'truck_1', shiftId: 'shift_b' }] }));
  store.replaceVisibleShifts([shiftA]);
  const result = await transport.readShiftSnapshot({ shiftId: 'shift_a' });
  assert.equal(result.ok, false);
  assert.equal(result.error.details.reason, 'entity-shift-mismatch');
  assert.equal(store.context('shift_a').loaded, false);
});

test('снимок без workspaceId или с неверной ревизией строки не публикуется', async () => {
  const noWorkspace = harness(() => {
    const data = snapshot('shift_a');
    delete data.workspaceId;
    return data;
  });
  noWorkspace.store.replaceVisibleShifts([shiftA]);
  let result = await noWorkspace.transport.readShiftSnapshot({ shiftId: 'shift_a' });
  assert.equal(result.ok, false);
  assert.equal(result.error.details.reason, 'workspace-mismatch');
  assert.equal(noWorkspace.store.context('shift_a').loaded, false);

  const badRevision = harness(() => snapshot('shift_a', { statuses: [{ id: 'truck_1', shiftId: 'shift_a', cycleRevision: -1 }] }));
  badRevision.store.replaceVisibleShifts([shiftA]);
  result = await badRevision.transport.readShiftSnapshot({ shiftId: 'shift_a' });
  assert.equal(result.ok, false);
  assert.equal(result.error.details.reason, 'invalid-entity-revision');
  assert.equal(badRevision.store.context('shift_a').loaded, false);
});

test('поздний ответ отменённого поколения запроса не публикуется', async () => {
  const pending = [];
  const { transport, store } = harness(call => new Promise(resolve => pending.push({ call, resolve })));
  store.replaceVisibleShifts([shiftA]);
  const first = transport.readShiftSnapshot({ shiftId: 'shift_a' });
  const second = transport.readShiftSnapshot({ shiftId: 'shift_a' });
  await Promise.resolve();
  assert.equal(pending.length, 2, 'оба запроса ушли');
  pending[1].resolve(snapshot('shift_a', { shiftRevision: 9 }));
  const secondResult = await second;
  pending[0].resolve(snapshot('shift_a', { shiftRevision: 5 }));
  const firstResult = await first;
  assert.equal(secondResult.ok, true);
  assert.equal(secondResult.applied, true);
  assert.equal(firstResult.ok, false);
  assert.equal(firstResult.applied, false);
  assert.equal(firstResult.error.code, 'snapshot-not-applied');
  assert.equal(store.context('shift_a').revisions.shift, 9, 'остался только новый снимок');
});

test('таймаут повторяется ровно один раз с тем же operationId', async () => {
  const { transport, calls } = harness((call, index) => {
    if (index === 1) throw nasError('api-timeout', { retryable: true, uncertain: true, phase: 'response-headers' });
    return receipt(call.body.operationId, { shift: { id: 'shift_new' } });
  });
  const result = await transport.createShift({ operationId: 'op-1', objectId: 'object_1', workDate: '2026-11-23', shiftType: 'day', cycleMinutes: 30 });
  assert.equal(result.ok, true);
  assert.equal(result.retried, true);
  assert.equal(calls.length, 2, 'ровно один повтор');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].path, '/api/v2/shifts');
  assert.equal(calls[0].body.operationId, 'op-1');
  assert.equal(calls[0].body.protocolVersion, 2);
  assert.deepEqual(calls[0].body, calls[1].body, 'повтор идёт с тем же телом и тем же operationId');
});

test('502 от прокси повторяется ровно один раз, и heartbeat не теряется', async () => {
  // Жалоба №97: Caddy отдал 502 на POST /api/v2/presence/heartbeat, потому что
  // переиспользовал соединение, которое сервер уже закрыл. GET прокси повторяет
  // сам, POST — нет, поэтому повтор делает транспорт. Без этой проверки повтор
  // однажды уберут и отметка «я онлайн» начнёт пропадать.
  const { transport, calls } = harness((call, index) => {
    if (index === 1) throw nasError('api-http-502', { status: 502, retryable: true });
    return { ok: true };
  });
  const result = await transport.presenceHeartbeat();
  assert.equal(result.ok, true);
  assert.equal(result.retried, true);
  assert.equal(calls.length, 2, 'ровно один повтор');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].path, '/api/v2/presence/heartbeat');
});

test('доменный конфликт не повторяется и сохраняет стабильный код', async () => {
  const { transport, calls } = harness(() => {
    throw nasError('api-http-409', { status: 409, retryable: false, serverCode: 'shift-changed', serverDetails: { expectedRevision: 3, currentRevision: 5 } });
  });
  const result = await transport.changeShiftObject({ shiftId: 'shift_a', operationId: 'op-2', objectId: 'object_2', expectedShiftRevision: 3 });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'shift-changed', 'код сервера не потерян');
  assert.equal(result.error.status, 409);
  assert.equal(result.error.details.expectedRevision, 3);
  assert.equal(result.error.details.currentRevision, 5);
  assert.equal(calls.length, 1, 'конфликт не повторяется');
});

test('детали ошибки сокращаются до безопасного белого списка', async () => {
  const { transport } = harness(() => {
    throw nasError('api-http-409', {
      status: 409,
      serverCode: 'truck-assigned-to-other-shift',
      serverDetails: {
        sourceShiftId: 'shift_b',
        objectName: 'Пулково',
        workDate: '2026-11-23',
        shiftType: 'night',
        driverPhone: '+79990000000',
        actorEmail: 'driver@example.com',
        nested: { uid: 'other' }
      }
    });
  });
  const result = await transport.addTruck({ shiftId: 'shift_a', operationId: 'op-3', truckId: 'truck_1', expectedShiftRevision: 2 });
  assert.equal(result.error.code, 'truck-assigned-to-other-shift');
  assert.deepEqual(Object.keys(result.error.details).sort(), ['objectName', 'shiftType', 'sourceShiftId', 'workDate']);
  assert.equal(result.error.details.driverPhone, undefined, 'телефон не попадает в результат');
  assert.equal(result.error.details.actorEmail, undefined);
});

test('конфликт ревизий доносит и ожидаемое, и фактическое число', async () => {
  const { transport } = harness(() => {
    throw nasError('api-http-409', {
      status: 409,
      retryable: false,
      serverCode: 'revision-conflict',
      serverDetails: {
        expectedShiftRevision: 5, actualShiftRevision: 6,
        expectedStatusRevision: 2, actualStatusRevision: 3,
        expectedCycleRevision: 2, actualCycleRevision: 3,
        expectedTtnRevision: 1, actualTtnRevision: 2,
        uid: 'uid_secret', email: 'secret@example.com'
      }
    });
  });
  const result = await transport.addTruck({ shiftId: 'shift_a', operationId: 'op-3', truckId: 'truck_1', expectedShiftRevision: 5 });
  assert.equal(result.error.code, 'revision-conflict');
  // Пара expected/actual — единственное, чем можно честно объяснить конфликт.
  // Клиентский белый список обязан совпадать с серверным DETAIL_KEYS.
  const details = JSON.parse(JSON.stringify(result.error.details));
  assert.deepEqual(details, {
    expectedShiftRevision: 5, actualShiftRevision: 6,
    expectedStatusRevision: 2, actualStatusRevision: 3,
    expectedCycleRevision: 2, actualCycleRevision: 3,
    expectedTtnRevision: 1, actualTtnRevision: 2
  });
  assert.equal(result.error.details.uid, undefined, 'uid не проходит');
  assert.equal(result.error.details.email, undefined, 'e-mail не проходит');
});

test('квитанция с чужим operationId или protocolVersion отклоняется', async () => {
  const wrongId = harness(() => receipt('op-other', {}));
  let result = await wrongId.transport.createShift({ operationId: 'op-4', objectId: 'object_1', workDate: '2026-11-23', shiftType: 'day' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'invalid-api-response');
  assert.equal(result.error.details.reason, 'operation-id-mismatch');

  const wrongVersion = harness(() => ({ ...receipt('op-4', {}), protocolVersion: 1 }));
  result = await wrongVersion.transport.createShift({ operationId: 'op-4', objectId: 'object_1', workDate: '2026-11-23', shiftType: 'day' });
  assert.equal(result.ok, false);
  assert.equal(result.error.details.reason, 'protocol-version-mismatch');
});

test('перевод самосвала без явного подтверждения не уходит на сервер', async () => {
  const { transport, calls } = harness(() => receipt('op-5', {}));
  const result = await transport.forceTransferTruck({
    destinationShiftId: 'shift_b', truckId: 'truck_1', operationId: 'op-5', sourceShiftId: 'shift_a',
    expectedSourceShiftRevision: 1, expectedDestinationShiftRevision: 1,
    expectedStatusRevision: 1, expectedCycleRevision: 1, expectedTtnRevision: 1,
    confirmTransfer: false
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'transfer-confirmation-required');
  assert.equal(calls.length, 0);
});

test('перевод самосвала публикует обе смены только вместе', async () => {
  const { transport, store, calls } = harness(call => {
    if (call.method === 'POST') return receipt('op-6', {});
    if (call.path.includes('/shift_a/')) return snapshot('shift_a', { shiftRevision: 6 });
    return snapshot('shift_b', { shiftRevision: 7 });
  });
  store.replaceVisibleShifts([shiftA, shiftB]);
  const result = await transport.forceTransferTruck({
    destinationShiftId: 'shift_b', truckId: 'truck_1', operationId: 'op-6', sourceShiftId: 'shift_a',
    expectedSourceShiftRevision: 3, expectedDestinationShiftRevision: 5,
    expectedStatusRevision: 2, expectedCycleRevision: 2, expectedTtnRevision: 1,
    confirmTransfer: true
  });
  assert.equal(result.ok, true);
  assert.equal(result.crossShift.applied, true);
  assert.equal(store.context('shift_a').revisions.shift, 6);
  assert.equal(store.context('shift_b').revisions.shift, 7);
  const post = calls.find(call => call.method === 'POST');
  assert.equal(post.path, '/api/v2/shifts/shift_b/trucks/truck_1/force-transfer');
  // Смена назначения едет и в пути, и в теле: сервер сверяет их и без поля в
  // теле отвечает invalid-command/destinationShiftId (контракт §5.4).
  assert.deepEqual(post.body, {
    operationId: 'op-6',
    protocolVersion: 2,
    sourceShiftId: 'shift_a',
    destinationShiftId: 'shift_b',
    expectedSourceShiftRevision: 3,
    expectedDestinationShiftRevision: 5,
    expectedStatusRevision: 2,
    expectedCycleRevision: 2,
    expectedTtnRevision: 1,
    confirmTransfer: true
  });
  assert.equal(post.body.destinationShiftId, 'shift_b', 'тело называет ту же смену, что и путь');
});

test('завершение отсоединённого рейса называет исходную смену и в теле', async () => {
  const { transport, calls } = harness(call => {
    if (call.method === 'POST') return receipt('op-8', {});
    if (call.path.includes('/shift_a/')) return snapshot('shift_a', { shiftRevision: 6 });
    return snapshot('shift_b', { shiftRevision: 7 });
  });
  const result = await transport.completeDetachedTrip({
    operationId: 'op-8', sourceShiftId: 'shift_a', destinationShiftId: 'shift_b',
    cycleId: 'cycle_1', truckId: 'truck_1', type: 'load',
    expectedSourceShiftRevision: 3, expectedDestinationShiftRevision: 5,
    expectedDetachedCycleRevision: 4, fields: { createdAt: 1764000000000 }
  });
  assert.equal(result.ok, true);
  const post = calls.find(call => call.method === 'POST');
  assert.equal(post.path, '/api/v2/shifts/shift_a/detached-trips/cycle_1/complete');
  // Сервер читает sourceShiftId из тела и сверяет со сменой пути (§5.4):
  // без поля команда отвечала invalid-command/sourceShiftId.
  assert.equal(post.body.sourceShiftId, 'shift_a', 'исходная смена есть в теле');
  assert.equal(post.body.destinationShiftId, 'shift_b');
  assert.equal(post.body.createdAt, 1764000000000, 'момент подтверждения доходит до сервера');
});

test('несовпавший снимок второй смены не публикует ни одну', async () => {
  const { transport, store } = harness(call => {
    if (call.method === 'POST') return receipt('op-7', {});
    // На снимок shift_b сервер отвечает чужой сменой.
    return snapshot('shift_a', { shiftRevision: 6 });
  });
  store.replaceVisibleShifts([shiftA, shiftB]);
  const result = await transport.forceTransferTruck({
    destinationShiftId: 'shift_b', truckId: 'truck_1', operationId: 'op-7', sourceShiftId: 'shift_a',
    expectedSourceShiftRevision: 3, expectedDestinationShiftRevision: 5,
    expectedStatusRevision: 2, expectedCycleRevision: 2, expectedTtnRevision: 1,
    confirmTransfer: true
  });
  assert.equal(result.ok, true, 'сама команда принята сервером');
  assert.equal(result.crossShift.applied, false);
  assert.equal(result.crossShift.reason, 'snapshot-shift-mismatch');
  assert.equal(store.context('shift_a').loaded, false);
  assert.equal(store.context('shift_b').loaded, false);
  assert.equal(store.context('shift_b').badge.conflict, true, 'обе смены помечены на перечитывание');
});

test('подписка читает выбранную и фоновые смены с generation-токенами', async () => {
  const requested = [];
  const { transport, store } = harness(call => {
    if (call.path.startsWith('/api/v2/shifts?')) {
      requested.push('list');
      return { items: [shiftA, { ...shiftB, pendingServerReceipts: 2 }], nextCursor: null };
    }
    const shiftId = call.path.split('/')[4];
    requested.push(shiftId);
    return snapshot(shiftId);
  });
  store.replaceVisibleShifts([shiftA, shiftB]);
  store.selectShift('shift_a');
  const seen = [];
  const handle = transport.subscribeShifts({
    intervalMs: 4000,
    timers: silentTimers(),
    onList: list => seen.push({ kind: 'list', generation: list.listGeneration, items: list.items.map(row => row.shiftId) }),
    onSnapshot: result => seen.push({ kind: 'snapshot', shiftId: result.shiftId, generation: result.generation }),
    onError: error => seen.push({ kind: 'error', code: error.code })
  });
  await handle.tick();
  handle.close();
  assert.equal(requested.join(','), 'list,shift_a,shift_b', 'выбранная смена и фоновая с незавершёнными операциями');
  assert.equal(seen.length, 3);
  assert.equal(seen[0].kind, 'list');
  assert.equal(seen[0].items.join(','), 'shift_a,shift_b');
  assert.ok(seen[0].generation > 0, 'у списка своё поколение');
  assert.equal(seen[1].kind, 'snapshot');
  assert.equal(seen[1].shiftId, 'shift_a');
  assert.equal(seen[1].generation.shiftId, 'shift_a');
  assert.equal(seen[1].generation.workspaceId, WORKSPACE);
  assert.equal(seen[1].generation.uid, UID);
  assert.equal(typeof seen[1].generation.generation, 'number');
  assert.equal(seen[2].shiftId, 'shift_b');
});

test('подписка не публикует ответ, не совпавший с поколением', async () => {
  const pending = [];
  const { transport, store } = harness(call => {
    if (call.path.startsWith('/api/v2/shifts?')) return { items: [shiftA], nextCursor: null };
    return new Promise(resolve => pending.push(resolve));
  });
  store.replaceVisibleShifts([shiftA]);
  const seen = [];
  const handle = transport.subscribeShifts({
    timers: silentTimers(),
    onList: () => {},
    onSnapshot: result => seen.push(result),
    onError: () => {}
  });
  const tick = handle.tick();
  await until(() => pending.length === 1, 'снимок подписки');
  // Пока тик ждёт снимок, экран запросил смену заново — поколение выросло.
  const newer = transport.readShiftSnapshot({ shiftId: 'shift_a' });
  await until(() => pending.length === 2, 'снимок экрана');
  pending[1](snapshot('shift_a', { shiftRevision: 8 }));
  const newerResult = await newer;
  pending[0](snapshot('shift_a', { shiftRevision: 4 }));
  await tick;
  handle.close();
  assert.equal(newerResult.applied, true);
  assert.equal(seen.length, 0, 'устаревший ответ подписки не опубликован');
  assert.equal(store.context('shift_a').revisions.shift, 8);
});

test('подписка прекращает опрос после close', async () => {
  let calls = 0;
  const { transport, store } = harness(() => {
    calls++;
    return { items: [shiftA], nextCursor: null };
  });
  store.replaceVisibleShifts([shiftA]);
  const handle = transport.subscribeShifts({
    timers: silentTimers(),
    onList: () => {}, onSnapshot: () => {}, onError: () => {}
  });
  await handle.tick();
  const afterFirst = calls;
  handle.close();
  await handle.tick();
  assert.equal(calls, afterFirst, 'после close новых запросов нет');
});

test('закрытие смены отправляет точные поля CAS', async () => {
  const { transport, calls } = harness(call => receipt(call.body.operationId, { phase: call.path.endsWith('/prepare') ? 'prepared' : 'closed' }));
  await transport.prepareClose({ shiftId: 'shift_a', operationId: 'op-8', expectedShiftRevision: 4 });
  assert.equal(calls[0].path, '/api/v2/shifts/shift_a/close/prepare');
  assert.deepEqual(calls[0].body, { operationId: 'op-8', protocolVersion: 2, expectedShiftRevision: 4 });
  await transport.finishClose({ shiftId: 'shift_a', operationId: 'op-9', closeToken: 'token-1', expectedShiftRevision: 5, expectedArchiveRevision: 1, expectedMaterialMarkerRevision: 2 });
  assert.equal(calls[1].path, '/api/v2/shifts/shift_a/close/finish');
  assert.deepEqual(calls[1].body, {
    operationId: 'op-9',
    protocolVersion: 2,
    closeToken: 'token-1',
    expectedShiftRevision: 5,
    expectedArchiveRevision: 1,
    expectedMaterialMarkerRevision: 2
  });
});

test('подтверждение материала идёт на /close/material и сохраняет null-ревизию marker', async () => {
  const { transport, calls } = harness(call => receipt(call.body.operationId, { phase: 'material', materialMarkerRevision: 1 }));
  const result = await transport.confirmMaterial({
    shiftId: 'shift_a',
    operationId: 'op-material',
    closeToken: 'token-1',
    materialId: 'material_1',
    volume: 42.5,
    expectedShiftRevision: 5,
    expectedArchiveRevision: 1,
    expectedMaterialMarkerRevision: null
  });
  assert.equal(result.ok, true);
  assert.equal(calls[0].path, '/api/v2/shifts/shift_a/close/material');
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].body, {
    operationId: 'op-material',
    protocolVersion: 2,
    closeToken: 'token-1',
    materialId: 'material_1',
    volume: 42.5,
    expectedShiftRevision: 5,
    expectedArchiveRevision: 1,
    expectedMaterialMarkerRevision: null
  });
  // §5.5: смена адресуется только путём, в теле её нет — иначе хеш операции
  // расходился бы у клиентов, которые кладут поле в тело и которые нет.
  assert.ok(!('shiftId' in calls[0].body), 'shiftId не уходит в тело close/material');
  assert.match(calls[0].path, /\/shifts\/shift_a\/close\/material$/, 'смена осталась в пути');
  // null — это значение CAS «marker ещё не создан», а не отсутствие поля.
  assert.ok('expectedMaterialMarkerRevision' in calls[0].body, 'null-ревизия не выбрасывается из тела');
});

test('finishClose передаёт expectedMaterialMarkerRevision: null как значение CAS', async () => {
  const { transport, calls } = harness(call => receipt(call.body.operationId, { phase: 'closed' }));
  await transport.finishClose({
    shiftId: 'shift_a',
    operationId: 'op-finish-null',
    closeToken: 'token-1',
    expectedShiftRevision: 5,
    expectedArchiveRevision: 1,
    expectedMaterialMarkerRevision: null
  });
  assert.ok('expectedMaterialMarkerRevision' in calls[0].body, 'поле осталось в теле');
  assert.equal(calls[0].body.expectedMaterialMarkerRevision, null);
});

test('подтверждение материала без обязательных полей не уходит на сервер', async () => {
  const { transport, calls } = harness(() => ({}));
  const missingVolume = await transport.confirmMaterial({
    shiftId: 'shift_a', operationId: 'op-m1', closeToken: 'token-1', materialId: 'material_1'
  });
  assert.equal(missingVolume.ok, false);
  assert.equal(missingVolume.error.code, 'invalid-argument');
  assert.equal(missingVolume.error.details.field, 'volume');
  const missingToken = await transport.confirmMaterial({
    shiftId: 'shift_a', operationId: 'op-m2', materialId: 'material_1', volume: 1
  });
  assert.equal(missingToken.error.details.field, 'closeToken');
  assert.equal(calls.length, 0, 'неполная команда не отправляется');
});

test('восстановленный архив читается с ревизией, лимитом и курсором', async () => {
  const { transport, calls } = harness(() => ({
    protocolVersion: 2,
    archiveId: 'archive_1',
    archiveRevision: 3,
    archiveSha256: 'a'.repeat(64),
    restoredContextId: 'ctx_1',
    contextRevision: 2,
    shiftSnapshot: {},
    trips: [],
    ttn: [],
    provenance: {}
  }));
  const result = await transport.readRestoredArchive({ archiveId: 'archive_1', revision: 3, limit: 100, cursor: 'c1==' });
  assert.equal(result.ok, true);
  assert.equal(result.data.restoredContextId, 'ctx_1');
  assert.equal(calls[0].path.split('?')[0], '/api/v2/archives/archive_1/restored');
  const query = new URLSearchParams(calls[0].path.split('?')[1]);
  assert.equal(query.get('revision'), '3');
  assert.equal(query.get('limit'), '100');
  assert.equal(query.get('cursor'), 'c1==');
});

test('правка восстановленного архива идёт в operations с protocolVersion 2', async () => {
  const { transport, calls } = harness(call => receipt(call.body.operationId, { archiveId: 'archive_1' }));
  const result = await transport.submitArchiveV2({
    archiveId: 'archive_1', operationId: 'op-10', restoredContextId: 'ctx_1', type: 'trip.update',
    recordId: 'trip_1', expectedContextRevision: 2, expectedBaseArchiveRevision: 3,
    expectedBaseSha256: 'b'.repeat(64), fields: { volume: 12 }
  });
  assert.equal(result.ok, true);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].path, '/api/v2/archives/archive_1/operations');
  assert.deepEqual(calls[0].body, {
    operationId: 'op-10',
    protocolVersion: 2,
    restoredContextId: 'ctx_1',
    type: 'trip.update',
    recordId: 'trip_1',
    expectedContextRevision: 2,
    expectedBaseArchiveRevision: 3,
    expectedBaseSha256: 'b'.repeat(64),
    volume: 12
  });
});

test('транспорт никогда не откатывается на маршруты v1', async () => {
  const paths = [];
  const { transport, store } = harness(call => {
    paths.push(call.path);
    if (call.path.startsWith('/api/v2/shifts?')) return { items: [shiftA], nextCursor: null };
    if (call.path.endsWith('/snapshot')) return snapshot('shift_a');
    if (call.path.includes('/restored')) return { protocolVersion: 2, archiveId: 'archive_1', trips: [] };
    return receipt(call.body.operationId, {});
  });
  store.replaceVisibleShifts([shiftA]);
  await transport.listShifts({});
  await transport.readShiftSnapshot({ shiftId: 'shift_a' });
  await transport.createShift({ operationId: 'op-11', objectId: 'object_1', workDate: '2026-11-23', shiftType: 'day' });
  await transport.addMember({ shiftId: 'shift_a', operationId: 'op-12', uid: 'uid_b', expectedShiftRevision: 4, expectedMembershipRevision: null });
  await transport.removeMember({ shiftId: 'shift_a', uid: 'uid_b', operationId: 'op-13', expectedShiftRevision: 4, expectedMembershipRevision: 1 });
  await transport.addTruck({ shiftId: 'shift_a', operationId: 'op-14', truckId: 'truck_1', expectedShiftRevision: 4 });
  await transport.removeTruck({ shiftId: 'shift_a', truckId: 'truck_1', operationId: 'op-15', expectedShiftRevision: 4, expectedStatusRevision: 1, expectedCycleRevision: 1, expectedTtnRevision: 1 });
  await transport.submitLineV2({ shiftId: 'shift_a', operationId: 'op-16', type: 'arrive', truckId: 'truck_1', expectedShiftRevision: 4, expectedStatusRevision: 1, expectedCycleRevision: 1, expectedTtnRevision: 1, fields: { volume: 0 } });
  await transport.prepareClose({ shiftId: 'shift_a', operationId: 'op-17', expectedShiftRevision: 4 });
  await transport.readRestoredArchive({ archiveId: 'archive_1' });
  await transport.submitArchiveV2({ archiveId: 'archive_1', operationId: 'op-18', restoredContextId: 'ctx_1', type: 'trip.delete', recordId: 'trip_1', expectedContextRevision: 1, expectedBaseArchiveRevision: 1, expectedBaseSha256: 'c'.repeat(64) });
  assert.ok(paths.length >= 11, 'все команды дошли до транспорта');
  for (const path of paths) assert.match(path, /^\/api\/v2\//, 'только v2: ' + path);
});

// Скрипт включения флага из оболочки канала: берём ровно тот текст, который
// уходит в сборку, и исполняем его в vm. Так проверка не сверяет регулярку с
// регуляркой, а доказывает поведение: значение по умолчанию и защиту от
// перезаписи заранее выставленного (стенд, отладочное выключение).
function runShellFlagScript(preset) {
  const shell = readFileSync(new URL('../shell.html', import.meta.url), 'utf8');
  const match = /<script>([^<]*WORKING_TEST_V2_SHIFTS[^<]*)<\/script>/.exec(shell);
  assert.ok(match, 'в shell.html есть встроенный скрипт включения флага');
  const window = {};
  if (preset !== undefined) window.WORKING_TEST_V2_SHIFTS = preset;
  vm.runInContext(match[1], vm.createContext({ window }));
  return window.WORKING_TEST_V2_SHIFTS;
}

test('канал включает параллельные смены по умолчанию, но не перезаписывает заданное значение', () => {
  const shell = readFileSync(new URL('../shell.html', import.meta.url), 'utf8');
  const flagAt = shell.indexOf('WORKING_TEST_V2_SHIFTS');
  assert.ok(flagAt > 0, 'флаг упоминается в оболочке канала');
  assert.ok(flagAt < shell.indexOf('working-test/src/storage.js'), 'флаг выставляется до storage.js');
  assert.ok(flagAt < shell.indexOf('<!-- TEST-MODULE:core -->'), 'флаг выставляется до модулей ядра');
  // Решение владельца 28.11.2026: канал проверяет новую линию смен, поэтому v2
  // включён по умолчанию. Стенд может выключить его через
  // window.WORKING_TEST_V2_SHIFTS=false; переключателей через адрес страницы и
  // localStorage нет.
  assert.match(shell, /if \(typeof window\.WORKING_TEST_V2_SHIFTS === 'undefined'\) window\.WORKING_TEST_V2_SHIFTS = true;/);
  assert.doesNotMatch(shell, /WORKING_TEST_V2_SHIFTS[^\n]*(localStorage|URLSearchParams)/, 'нет переключателя через localStorage или адрес');
  assert.equal(runShellFlagScript(), true, 'по умолчанию в канале флаг включён');
  assert.equal(runShellFlagScript(false), false, 'заранее выставленное false не перезаписывается');
  assert.equal(runShellFlagScript(true), true, 'заранее выставленное true остаётся true');
});

test('мост рантайма включается флагом и несёт generation в колбэках', () => {
  const runtime = readFileSync(here + '21-nas-runtime.js', 'utf8');
  assert.match(runtime, /typeof WORKING_TEST_V2_SHIFTS!=='undefined'&&WORKING_TEST_V2_SHIFTS===true/, 'включение только флагом');
  assert.match(runtime, /WorkingTestShiftContexts\.createShiftContextStore/, 'store контекстов задачи 13');
  assert.match(runtime, /WorkingTestV2Transport\.createV2Transport/, 'транспорт v2');
  assert.match(runtime, /client\.requestV2/, 'общий запрос session-client');
  assert.match(runtime, /detail:\{generation:list\.listGeneration/, 'колбэк списка несёт поколение');
  assert.match(runtime, /detail:\{generation:result\.generation/, 'колбэк снимка несёт поколение');
  assert.match(runtime, /nasStopV2Shifts\(\)/, 'мост останавливается при смене сеанса');
});

test('общий запрос session-client умеет GET, POST, PATCH, DELETE и сохраняет код v2', async () => {
  const seen = [];
  const reply = (body, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    clone() { return this; },
    json: async () => structuredClone(body)
  });
  const fetchImpl = async (url, options) => {
    seen.push({ url, method: options.method, hasBody: 'body' in options, body: options.body, headers: options.headers });
    if (options.method === 'PATCH') return reply({ protocolVersion: 2, error: 'shift-changed', details: { expectedRevision: 3 } }, 409);
    return reply({ protocolVersion: 2, operationId: 'op', replayed: false, result: {} });
  };
  const client = createNasClient({ getUser: () => ({ uid: 'one', getIdToken: async () => 'token' }), fetchImpl });

  await client.requestV2({ method: 'GET', path: '/api/v2/shifts?limit=1', validate: () => true });
  assert.equal(seen[0].method, 'GET');
  assert.equal(seen[0].hasBody, false, 'GET без тела');

  await client.requestV2({ method: 'POST', path: '/api/v2/shifts', body: { operationId: 'op-1' }, validate: () => true });
  assert.equal(seen[1].method, 'POST');
  assert.equal(JSON.parse(seen[1].body).operationId, 'op-1');

  await client.requestV2({ method: 'DELETE', path: '/api/v2/shifts/shift_a/members/uid_b', body: { operationId: 'op-2' }, validate: () => true });
  assert.equal(seen[2].method, 'DELETE');
  assert.equal(JSON.parse(seen[2].body).operationId, 'op-2');
  assert.equal(seen[2].headers['Content-Type'], 'application/json');

  await assert.rejects(
    client.requestV2({ method: 'PATCH', path: '/api/v2/shifts/shift_a/object', body: { operationId: 'op-3' }, validate: () => true }),
    error => error.status === 409 && error.serverCode === 'shift-changed'
  );
  assert.equal(seen[3].method, 'PATCH');
  assert.equal(JSON.parse(seen[3].body).operationId, 'op-3');
  client.stop();
});

test('отмена закрытия идёт на /close/cancel с пустым телом и operationId', async () => {
  const { transport, calls } = harness(call => receipt(call.body.operationId, { state: 'active' }));
  const result = await transport.cancelClose({ shiftId: 'shift_a', operationId: 'op-cancel' });
  assert.equal(result.ok, true);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].path, '/api/v2/shifts/shift_a/close/cancel');
  assert.deepEqual(calls[0].body, { operationId: 'op-cancel', protocolVersion: 2 },
    'тело — только operationId и версия протокола: смену берём из пути');

  const missing = await transport.cancelClose({ shiftId: 'shift_a' });
  assert.equal(missing.ok, false, 'без operationId запрос не уходит');
  assert.equal(calls.length, 1);
});

// Регрессия 01.12.2026: владелец-лопатёр не мог попроситься в смену, экран
// отвечал «Не удалось выполнить действие (код: transport-unavailable)».
// Причина: команда записи `command` была объявлена в транспорте, но не
// отдавалась наружу, а лобби вызывает именно transport.command.
test('транспорт отдаёт наружу command: заявка на вход уходит на сервер', async () => {
  const { transport, calls } = harness(call => receipt(call.body.operationId, { state: 'pending' }));
  assert.equal(typeof transport.command, 'function', 'command обязателен для лобби');

  const result = await transport.command({
    operationId: 'op-join',
    method: 'POST',
    path: '/api/v2/shifts/shift_a/join-requests',
    shiftId: 'shift_a',
    body: {}
  });
  assert.equal(result.ok, true);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].path, '/api/v2/shifts/shift_a/join-requests');
  assert.deepEqual(calls[0].body, { operationId: 'op-join', protocolVersion: 2 });
});

test('все методы транспорта, которые зовут экраны, есть в публичном наборе', () => {
  // Ровно тот класс ошибки, что дал transport-unavailable: экран зовёт метод,
  // а транспорт его наружу не отдал. Поэтому сверяем не список руками, а все
  // обращения `transport.<метод>` в файлах, которые получают живой транспорт.
  const screens = [
    '50-lobby.js',
    '19-navigation.js',
    '47-shift-transfer-ui.js',
    '44-shift-management.js',
    '52-lobby-settings.js'
  ];
  const used = new Set();
  for (const name of screens) {
    const source = readFileSync(here + name, 'utf8');
    for (const match of source.matchAll(/transport\.([a-zA-Z0-9_]+)/g)) {
      if (match[1] !== 'js') used.add(match[1]);
    }
  }
  assert.ok(used.size >= 10, 'обращения к транспорту действительно найдены');
  const { transport } = harness(() => ({ ok: false, code: 'unused' }));
  const missing = [...used].filter(name => typeof transport[name] !== 'function');
  assert.deepEqual(missing, [], 'экраны зовут методы, которых нет в наборе транспорта');
});

// ── Пункт 18: замер резервного опроса (запросы и байты) ───────────────────────
// Стенд тот же: vm + подставной fetch. Ни сети, ни БД, ни сервера. Фикстура
// строго вымышленная и не больше предела 30 машин × 20 рейсов = 600 логов;
// превышение предела роняет тест, а не «примерно похоже».

const MAX_TRUCKS = 30;
const MAX_TRIPS_PER_TRUCK = 20;
const TICK_MS = 4000;
const MINUTE_MS = 60000;
// Эталоны байт фикстуры 30×20 (вымышленные данные, UTF-8), снятые замером на
// базовой версии транспорта. Держим точные числа, а не «примерно»: любое
// изменение формата снимка обязано обновить эталон, иначе рост ответа
// проскочит незамеченным. Разница между снимками — только шапка смены.
const LIST_BYTES = 376;
const SNAPSHOT_A_BYTES = 287640;
const SNAPSHOT_B_BYTES = 287625;
const TICK_BYTES = 575641;
const TICK_REQUESTS = 3;
const MINUTE_REQUESTS = 45;
const MINUTE_BYTES = 8634615;

function syntheticLine(trucks, tripsPerTruck, shiftId) {
  if (trucks > MAX_TRUCKS) throw new Error('фикстура превышает предел 30 машин');
  if (tripsPerTruck > MAX_TRIPS_PER_TRUCK) throw new Error('фикстура превышает предел 20 рейсов у машины');
  const statuses = [];
  const logs = [];
  for (let t = 0; t < trucks; t++) {
    const truckId = 'truck_' + String(t + 1).padStart(2, '0');
    // Форма строки взята из server/src/shift-read-v2.mjs: payload развёрнут,
    // сверху workspaceId/shiftId/id/truckId и ревизии. Только так байты замера
    // сравнимы с эталоном preflight §3.
    // Ровно по одной строке статуса на машину и ровно `tripsPerTruck` строк
    // журнала: дублей нет, каждая строка адресуется своим id.
    statuses.push({
      workspaceId: WORKSPACE, shiftId, id: truckId, truckId,
      statusRevision: 2, cycleRevision: 2, ttnRevision: 1,
      state: 'loaded', objectId: 'object_1', objectName: 'Невский проспект, участок ' + (t + 1),
      driverName: 'Водитель ' + (t + 1), driverPhone: '+7999000' + String(t + 1).padStart(4, '0'),
      truckNumber: 'А' + String(100 + t), volume: 12.5,
      arrivedAt: 1764000000000 + t * 1000, loadedAt: 1764000060000 + t * 1000,
      ttnNumber: 'TTN-' + String(t + 1).padStart(5, '0'),
      comment: 'Рейс принят без замечаний, объект ' + (t + 1)
    });
    for (let n = 0; n < tripsPerTruck; n++) {
      logs.push({
        workspaceId: WORKSPACE, shiftId,
        id: truckId + '_trip_' + String(n + 1).padStart(2, '0'),
        logId: truckId + '_trip_' + String(n + 1).padStart(2, '0'), truckId,
        type: n % 2 === 0 ? 'arrive' : 'load',
        createdAt: 1764000000000 + n * 60000, volume: 12.5,
        cycleRevision: 2, ttnRevision: 1, objectId: 'object_1',
        objectName: 'Невский проспект, участок ' + (t + 1),
        driverName: 'Водитель ' + (t + 1), truckNumber: 'А' + String(100 + t),
        ttnNumber: 'TTN-' + String(t + 1).padStart(5, '0') + '-' + String(n + 1).padStart(2, '0'),
        comment: 'Рейс ' + (n + 1) + ' машины ' + (t + 1) + ', запись принята'
      });
    }
  }
  return snapshot(shiftId, { statuses, logs, revisions: { shift: 4, status: 2, ttn: 1 } });
}

function utf8Bytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

// Один тик подписки с точным замером: сколько запросов, сколько байт ушло и
// сколько пришло. Байты запроса — только тело (GET тела не несёт), байты
// ответа — сериализованное тело фикстуры.
async function measureTick(options) {
  const items = options.items;
  const intervalMs = options.intervalMs || TICK_MS;
  const bodies = [];
  const { transport, store, calls } = harness(call => {
    if (call.path.startsWith('/api/v2/shifts?')) {
      bodies.push({ path: call.path, response: { items, nextCursor: null } });
      return { items, nextCursor: null };
    }
    const shiftId = call.path.split('/')[4];
    const data = options.snapshotFor(shiftId);
    bodies.push({ path: call.path, response: data });
    return data;
  }, { store: options.store || makeStore() });
  const seen = [];
  const handle = transport.subscribeShifts({
    intervalMs,
    timers: silentTimers(),
    onList: list => seen.push({ kind: 'list', count: list.items.length }),
    onSnapshot: result => seen.push({ kind: 'snapshot', shiftId: result.shiftId }),
    onError: error => seen.push({ kind: 'error', code: error.code })
  });
  await handle.tick();
  handle.close();
  const requestBytes = calls.reduce((sum, call) => sum + (call.body === undefined ? 0 : utf8Bytes(call.body)), 0);
  const responseBytes = bodies.reduce((sum, body) => sum + utf8Bytes(body.response), 0);
  return { calls, seen, requestBytes, responseBytes, bodies, store, transport };
}

test('замер резервного опроса: 1 список + N снимков за тик, байты за тик и за минуту', async () => {
  const store = makeStore();
  store.replaceVisibleShifts([shiftA, { ...shiftB, pendingServerReceipts: 1 }]);
  store.selectShift('shift_a');
  const result = await measureTick({
    items: [shiftA, { ...shiftB, pendingServerReceipts: 1 }],
    store,
    snapshotFor: shiftId => syntheticLine(30, 20, shiftId)
  });

  // Цели опроса: активная смена + смена с неподтверждёнными квитанциями.
  assert.equal(result.calls.length, TICK_REQUESTS, 'тик = 1 список + 2 снимка, без лишних запросов');
  assert.match(result.calls[0].path, /^\/api\/v2\/shifts\?/, 'первым идёт список');
  assert.deepEqual(
    result.calls.slice(1).map(call => call.path),
    ['/api/v2/shifts/shift_a/snapshot', '/api/v2/shifts/shift_b/snapshot'],
    'снимки ровно по целям опроса'
  );
  assert.equal(result.seen.filter(row => row.kind === 'error').length, 0, 'ошибок нет');
  assert.equal(result.requestBytes, 0, 'весь тик — GET без тела, байт запроса ноль');

  // Считаем ОТДЕЛЬНО один снимок и отдельно их сумму: иначе предел на тик
  // маскирует и объём одного снимка, и число целей.
  const listBytes = utf8Bytes(result.bodies[0].response);
  const perSnapshot = result.bodies.slice(1).map(body => utf8Bytes(body.response));
  const snapshotBytes = perSnapshot.reduce((sum, bytes) => sum + bytes, 0);
  assert.equal(perSnapshot.length, 2, 'ровно два снимка в тике');
  assert.equal(listBytes, LIST_BYTES, 'список двух смен — эталон ' + LIST_BYTES + ' байт');
  // Один снимок 30×20: эталон preflight §3 ≈ 304 КиБ, здесь 280,9 КиБ, потому
  // что поля фикстуры короче настоящих. Фиксируем фактическое число, а не вилку.
  assert.equal(perSnapshot[0], SNAPSHOT_A_BYTES, 'снимок shift_a — эталон ' + SNAPSHOT_A_BYTES + ' байт');
  assert.equal(perSnapshot[1], SNAPSHOT_B_BYTES, 'снимок shift_b — эталон ' + SNAPSHOT_B_BYTES + ' байт');
  assert.equal(snapshotBytes, SNAPSHOT_A_BYTES + SNAPSHOT_B_BYTES, 'два снимка вместе — сумма эталонов');
  assert.equal(result.responseBytes, TICK_BYTES, 'байт ответа за тик — эталон ' + TICK_BYTES);
  assert.equal(result.responseBytes, listBytes + snapshotBytes, 'сумма байт ответа за тик сходится');

  // Ни одна строка не задвоена: 30 машин × 20 рейсов = 600 записей журнала.
  const sent = result.bodies[1].response;
  assert.equal(sent.statuses.length, 30, '30 строк статуса, ни одной лишней');
  assert.equal(sent.logs.length, 600, '600 записей журнала, дублей нет');
  assert.equal(new Set(sent.logs.map(row => row.id)).size, 600, 'id записей уникальны');
  assert.equal(new Set(sent.statuses.map(row => row.truckId)).size, 30, 'машины уникальны');
  for (const row of sent.logs) assert.equal(row.shiftId, sent.shiftId, 'журнал только этой смены');
  for (const row of sent.statuses) assert.equal(row.workspaceId, WORKSPACE, 'статусы только этого workspace');

  // Пересчёт на минуту при резервном интервале 4 с: 15 тиков.
  const ticksPerMinute = MINUTE_MS / TICK_MS;
  assert.equal(ticksPerMinute, 15);
  assert.equal(result.calls.length * ticksPerMinute, MINUTE_REQUESTS, '45 запросов/мин на телефон при двух целях и 4 с');
  const bytesPerMinute = result.responseBytes * ticksPerMinute;
  assert.equal(bytesPerMinute, MINUTE_BYTES, 'байт ответа в минуту — эталон ' + MINUTE_BYTES);
  // 8,23 МиБ/мин на один телефон: это и есть цена резервного опроса при 4 с.
  assert.equal(Number((bytesPerMinute / 1048576).toFixed(2)), 8.23, '8,23 МиБ/мин на телефон');
});

test('фикстура замера не выходит за предел 30 машин × 20 рейсов', () => {
  const line = syntheticLine(30, 20, 'shift_a');
  assert.equal(line.statuses.length, 30);
  assert.equal(line.logs.length, 600);
  assert.throws(() => syntheticLine(31, 20, 'shift_a'), /предел 30 машин/, '31 машина запрещена');
  assert.throws(() => syntheticLine(30, 21, 'shift_a'), /предел 20 рейсов/, '21 рейс у машины запрещён');
});

test('замер: интервал 60000 даёт один тик в минуту, вне диапазона отклоняется', async () => {
  const store = makeStore();
  store.replaceVisibleShifts([shiftA]);
  store.selectShift('shift_a');
  const result = await measureTick({
    items: [shiftA],
    store,
    intervalMs: 60000,
    snapshotFor: shiftId => syntheticLine(30, 20, shiftId)
  });
  assert.equal(result.calls.length, 2, '1 список + 1 снимок активной смены');
  const ticksPerMinute = MINUTE_MS / 60000;
  assert.equal(ticksPerMinute, 1);
  assert.equal(result.calls.length * ticksPerMinute, 2, '2 запроса/мин при живом потоке изменений');

  const { transport } = harness(() => ({}));
  const handle = transport.subscribeShifts({
    intervalMs: 60000, timers: silentTimers(), onList: () => {}, onSnapshot: () => {}, onError: () => {}
  });
  assert.equal(handle.setIntervalMs(4000), true, 'возврат к резервным 4 с разрешён');
  assert.equal(handle.setIntervalMs(60000), true, 'страховочные 60 с разрешены');
  assert.equal(handle.setIntervalMs(999), false, 'меньше 1 с отклоняется');
  assert.equal(handle.setIntervalMs(60001), false, 'больше 60 с отклоняется');
  handle.close();
});

// Два настоящих синтетических пользователя на ОДНОМ хранилище и в одном
// рабочем пространстве. Раньше здесь было два отдельных memoryStorage и два
// разных workspace, поэтому проверялось только «разные хранилища не мешают», а
// не настоящая изоляция по uid. Ключ выбора у store — `uid/workspaceId`, так
// что общий storage обязан разделять выбор по uid, а не по объекту хранилища.
test('два uid на одном хранилище и одном workspace: выбор, список и снимок не смешиваются', async () => {
  const shared = memoryStorage();
  const alpha = contextsApi.createShiftContextStore({ storage: shared, uid: 'uid_alpha', workspaceId: WORKSPACE });
  const beta = contextsApi.createShiftContextStore({ storage: shared, uid: 'uid_beta', workspaceId: WORKSPACE });

  // alpha выбирает смену — beta на том же хранилище этот выбор не наследует.
  alpha.replaceVisibleShifts([shiftA]);
  alpha.selectShift('shift_a');
  assert.equal(alpha.activeShiftId(), 'shift_a');
  assert.equal(beta.activeShiftId(), null, 'выбор чужого uid не наследуется');
  assert.equal(beta.visibleShifts().length, 0, 'и список чужого uid не виден');

  // Ключи хранилища различаются именно по uid при одном и том же workspace.
  const prefix = 'samosval:shift-contexts:selection:';
  assert.equal(shared.getItem(prefix + 'uid_alpha/' + WORKSPACE),
    JSON.stringify({ uid: 'uid_alpha', workspaceId: WORKSPACE, shiftId: 'shift_a' }));
  assert.equal(shared.getItem(prefix + 'uid_beta/' + WORKSPACE), null);

  // Свой успешный ответ: beta получает свою смену и публикует её у себя.
  // Транспорт создаётся с uid_beta — иначе проверялся бы alpha под видом beta.
  const betaList = harness(() => ({ items: [{ ...shiftB, workspaceId: WORKSPACE }], nextCursor: null }),
    { store: beta, uid: 'uid_beta' });
  const ownList = await betaList.transport.listShifts({});
  assert.equal(betaList.uid, 'uid_beta', 'транспорт beta создан со своим uid');
  assert.equal(ownList.ok, true, 'свой список приходит успешно');
  assert.deepEqual(beta.visibleShifts().map(row => row.shiftId), ['shift_b']);
  beta.selectShift('shift_b');
  assert.equal(beta.activeShiftId(), 'shift_b');
  assert.equal(alpha.activeShiftId(), 'shift_a', 'выбор beta не переписал выбор alpha');

  const betaShot = harness(() => snapshot('shift_b', { members: [{ uid: 'uid_beta', shiftId: 'shift_b' }] }),
    { store: beta, uid: 'uid_beta' });
  const ownShot = await betaShot.transport.readShiftSnapshot({ shiftId: 'shift_b' });
  assert.equal(ownShot.ok, true, 'свой снимок приходит успешно');
  assert.equal(beta.context('shift_b').loaded, true, 'свой контекст загружен');
  // Участник в успешном снимке — тот же uid, что у транспорта и у store.
  assert.deepEqual(beta.context('shift_b').snapshot.members, [{ uid: 'uid_beta', shiftId: 'shift_b' }],
    'members снимка содержат uid beta, а не alpha');
  assert.equal(alpha.context('shift_b'), null, 'у alpha нет контекста чужой смены');

  // Чужое рабочее пространство в списке: отказ, ничего не публикуется.
  const beforeAlpha = alpha.visibleShifts().map(row => row.shiftId);
  const foreignWs = harness(() => ({ items: [{ ...shiftA, workspaceId: 'workspace_foreign' }], nextCursor: null }), { store: alpha });
  const foreignList = await foreignWs.transport.listShifts({});
  assert.equal(foreignList.ok, false);
  assert.equal(foreignList.error.details.reason, 'workspace-mismatch');
  assert.deepEqual(alpha.visibleShifts().map(row => row.shiftId), beforeAlpha, 'список alpha не изменился');

  // Чужая смена: запрошен shift_a, сервер вернул shift_b — отказ.
  const foreignShift = harness(() => snapshot('shift_b'), { store: alpha });
  const wrongShift = await foreignShift.transport.readShiftSnapshot({ shiftId: 'shift_a' });
  assert.equal(wrongShift.ok, false, 'снимок другой смены не публикуется');
  assert.equal(wrongShift.error.details.reason, 'shift-mismatch');

  // Чужая строка внутри снимка: статус принадлежит другой смене — отказ.
  const foreignRow = harness(() => snapshot('shift_a', {
    statuses: [{ id: 'truck_x', shiftId: 'shift_b', cycleRevision: 2, ttnRevision: 1 }]
  }), { store: alpha });
  const wrongRow = await foreignRow.transport.readShiftSnapshot({ shiftId: 'shift_a' });
  assert.equal(wrongRow.ok, false, 'строка чужой смены не публикуется');
  assert.equal(wrongRow.error.details.reason, 'entity-shift-mismatch');
  assert.equal(alpha.context('shift_a').loaded, false, 'отказ не оставил загруженного контекста');
});

// Переходы интервала подписки при live → потере потока → live. Состояния
// прогоняются через НАСТОЯЩИЙ nasFeedOnState из 49-change-feed.js: он решает,
// когда включать страховочные 60 с и когда возвращать резервные 4 с (три сбоя
// подряд). Проверяются фактические задержки назначенных таймеров.
//
// Важное свойство: уже назначенный таймер не переназначается. Новый интервал
// применяется при следующем планировании — так и в коде, и в тесте.
test('интервал подписки: live → потеря → live через nasFeedOnState', async () => {
  const clock = manualClock();
  const store = makeStore();
  store.replaceVisibleShifts([shiftA]);
  store.selectShift('shift_a');
  const seen = [];
  const { transport, calls } = harness(call => {
    if (call.path.startsWith('/api/v2/shifts?')) return { items: [shiftA], nextCursor: null };
    return snapshot('shift_a');
  }, { store });
  const handle = transport.subscribeShifts({
    intervalMs: 4000,
    timers: clock,
    onList: () => seen.push('list'),
    onSnapshot: result => seen.push('snapshot:' + result.shiftId),
    onError: error => seen.push('error:' + error.code)
  });
  // Приложение связано с подпиской через nasV2Bridge.handle — тот же путь, что
  // в 49-change-feed.js.
  feedSandbox.nasV2Bridge = { handle };
  feedSandbox.resumeCount = 0;
  const onState = (state, detail) => feedContext.nasFeedOnState(state, detail);

  // Первый тик назначен немедленно.
  assert.equal(clock.peek(), 0, 'первый опрос — сразу');
  await clock.fire();
  assert.equal(calls.length, 2, 'тик — список и один снимок');
  assert.equal(clock.peek(), 4000, 'без потока опрос каждые 4 с');

  // Поток поднялся: настоящий обработчик ставит страховочные 60 с. Уже
  // назначенный таймер остаётся 4 с — интервал применяется на следующем шаге.
  onState('live', {});
  assert.equal(clock.peek(), 4000, 'назначенный таймер не переназначается');
  await clock.fire();
  assert.equal(clock.peek(), 60000, 'со следующего планирования — 60 с');

  // Два сбоя подряд ещё не деградация: порог — три.
  onState('offline', { failures: 1, reason: 'transport' });
  onState('offline', { failures: 2, reason: 'transport' });
  assert.equal(clock.peek(), 60000, 'два сбоя не меняют интервал');
  await clock.fire();
  assert.equal(clock.peek(), 60000, 'темп держится');

  // Третий сбой подряд: nasFeedDegrade возвращает резервные 4 с.
  onState('offline', { failures: 3, reason: 'transport' });
  assert.equal(clock.peek(), 60000, 'уже назначенный таймер снова не тронут');
  await clock.fire();
  assert.equal(clock.peek(), 4000, 'после деградации — 4 с');

  // Поток восстановился: снова 60 с, и темп держится без мигания.
  onState('live', {});
  assert.equal(clock.peek(), 4000, 'восстановление тоже ждёт следующего планирования');
  await clock.fire();
  assert.equal(clock.peek(), 60000, 'после восстановления снова 60 с');
  await clock.fire();
  assert.equal(clock.peek(), 60000, 'и держится на следующем планировании');

  // Пять сработавших тиков: немедленный, 4 с, 60 с, 60 с, 4 с, 60 с.
  const fired = 6;
  const snapshots = seen.filter(row => row.startsWith('snapshot:'));
  assert.equal(snapshots.length, fired, 'по одному снимку за тик, без дублей');
  assert.deepEqual([...new Set(snapshots)], ['snapshot:shift_a'], 'все снимки — своя смена');
  assert.equal(seen.filter(row => row.startsWith('error:')).length, 0, 'ошибок нет');
  // Настоящий обработчик перезапускал общий опрос трижды: live, деградация, live.
  assert.equal(feedSandbox.resumeCount, 3, 'смена интервала перезапускала общий опрос трижды');

  // Внеочередное пробуждение по событию сервера: нулевая задержка, ровно один тик.
  handle.wake();
  assert.equal(clock.peek(), 0, 'wake() будит проверку сразу');
  await clock.fire();
  assert.equal(seen.filter(row => row.startsWith('snapshot:')).length, fired + 1,
    'wake() дал ровно один дополнительный тик');
  handle.close();
});

test('подписка не публикует чужую смену и чужую строку смены', async () => {
  const store = makeStore();
  store.replaceVisibleShifts([shiftA]);
  store.selectShift('shift_a');
  const seen = [];
  const wrongShift = harness(call => {
    if (call.path.startsWith('/api/v2/shifts?')) return { items: [shiftA], nextCursor: null };
    return snapshot('shift_b');
  }, { store });
  const handle = wrongShift.transport.subscribeShifts({
    timers: silentTimers(),
    onList: () => seen.push('list'),
    onSnapshot: result => seen.push('snapshot:' + result.shiftId),
    onError: error => seen.push('error:' + (error.details && error.details.reason))
  });
  await handle.tick();
  handle.close();
  assert.deepEqual(seen, ['list', 'error:shift-mismatch'], 'снимок чужой смены ушёл в ошибку, не в экран');
  assert.equal(store.context('shift_a').loaded, false);

  const foreignRow = harness(call => {
    if (call.path.startsWith('/api/v2/shifts?')) return { items: [shiftA], nextCursor: null };
    return snapshot('shift_a', { logs: [{ id: 'log_x', shiftId: 'shift_b', truckId: 'truck_1' }] });
  }, { store });
  const seen2 = [];
  const handle2 = foreignRow.transport.subscribeShifts({
    timers: silentTimers(),
    onList: () => seen2.push('list'),
    onSnapshot: () => seen2.push('snapshot'),
    onError: error => seen2.push('error:' + (error.details && error.details.reason))
  });
  await handle2.tick();
  handle2.close();
  assert.deepEqual(seen2, ['list', 'error:entity-shift-mismatch'], 'строка чужой смены не публикуется');
  assert.equal(store.context('shift_a').loaded, false);
});

test('обрыв связи: ровно один повтор и восстановление на следующем тике', async () => {
  const store = makeStore();
  store.replaceVisibleShifts([shiftA]);
  store.selectShift('shift_a');
  let listCalls = 0;
  const seen = [];
  const { transport, calls } = harness(call => {
    if (call.path.startsWith('/api/v2/shifts?')) {
      listCalls++;
      if (listCalls === 1) throw nasError('api-timeout', { retryable: true, uncertain: true, phase: 'response-headers' });
      return { items: [shiftA], nextCursor: null };
    }
    return syntheticLine(30, 20, 'shift_a');
  }, { store });
  const handle = transport.subscribeShifts({
    intervalMs: TICK_MS,
    timers: silentTimers(),
    onList: () => seen.push('list'),
    onSnapshot: () => seen.push('snapshot'),
    onError: error => seen.push('error:' + error.code)
  });
  await handle.tick();
  assert.deepEqual(seen, ['list', 'snapshot'], 'после одного повтора тик дошёл до экрана');
  assert.equal(calls.length, 3, '1 неудачный запрос + 1 повтор + 1 снимок');
  assert.equal(calls[0].path, calls[1].path, 'повтор идёт тем же путём');

  // Восстановление: следующий тик штатный, без добавочных повторов.
  await handle.tick();
  handle.close();
  assert.deepEqual(seen, ['list', 'snapshot', 'list', 'snapshot'], 'второй тик без ошибок');
  assert.equal(calls.length, 5, 'следующий тик = 2 запроса, повторов больше нет');
});

test('retryable отказ дважды: один повтор, ошибка в onError, восстановление следующим тиком', async () => {
  const store = makeStore();
  store.replaceVisibleShifts([shiftA]);
  store.selectShift('shift_a');
  let listCalls = 0;
  const seen = [];
  const { transport, calls } = harness(call => {
    if (call.path.startsWith('/api/v2/shifts?')) {
      listCalls++;
      if (listCalls <= 2) throw nasError('api-timeout', { retryable: true, uncertain: true });
      return { items: [shiftA], nextCursor: null };
    }
    return snapshot('shift_a');
  }, { store });
  const handle = transport.subscribeShifts({
    intervalMs: TICK_MS,
    timers: silentTimers(),
    onList: () => seen.push('list'),
    onSnapshot: () => seen.push('snapshot'),
    onError: error => seen.push('error:' + error.code)
  });
  await handle.tick();
  assert.deepEqual(seen, ['error:api-timeout'], 'после второго отказа ошибка ушла наверх');
  assert.equal(calls.length, 2, 'ровно один повтор, третьей попытки нет');
  await handle.tick();
  handle.close();
  assert.deepEqual(seen, ['error:api-timeout', 'list', 'snapshot'], 'следующий тик восстановился');
  assert.equal(calls.length, 4, 'второй тик: список + снимок');
});

test('неретраябельный отказ (abort) не повторяется и не считается обрывом связи', async () => {
  const store = makeStore();
  store.replaceVisibleShifts([shiftA]);
  store.selectShift('shift_a');
  const seen = [];
  const { transport, calls } = harness(call => {
    if (call.path.startsWith('/api/v2/shifts?')) throw nasError('api-aborted', { retryable: false });
    return snapshot('shift_a');
  }, { store });
  const handle = transport.subscribeShifts({
    intervalMs: TICK_MS,
    timers: silentTimers(),
    onList: () => seen.push('list'),
    onSnapshot: () => seen.push('snapshot'),
    onError: error => seen.push('error:' + error.code + ':' + error.retryable)
  });
  await handle.tick();
  handle.close();
  assert.deepEqual(seen, ['error:api-aborted:false'], 'отмена дошла как отмена, не как сбой сети');
  assert.equal(calls.length, 1, 'отмена не повторяется');
});
