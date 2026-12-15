import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createNasClient, NasClientError} from '../../working-test/synology/session-client.mjs';

// Полный контракт направления материала, а не только чистые функции:
//  1) операция direction обязана пройти клиентскую проверку submitLine
//     и уйти на сервер через /api/v1/line/operations с сохранённым полем direction;
//  2) PNG-листок обязан дорисовать разбивку через реальный hook растрировщика
//     (html2pdf.Worker.prototype.from): сборку HTML для PNG внутри core.js
//     не правим, а перехватываем готовый узел листка перед отрисовкой.
const root = fileURLToPath(new URL('../..', import.meta.url));
// Каталог сборки берём из version.json (как server/tests/line-operation-types.test.mjs):
// после пересборки номер build меняется, и жёсткий путь проверял бы устаревшую копию.
const build = JSON.parse(readFileSync(path.join(root, 'version.json'), 'utf8')).build;
const moduleSource = readFileSync(path.join(root, 'working-test', 'build', build, 'direction-ui.js'), 'utf8');

// №41: очистка материала и разбор направления приходят из общего источника
// tabel-v2/material-rules.js. В странице он подключён тегом раньше модуля,
// поэтому в тесте кладём его в тот же fakeWindow до загрузки модуля.
const rulesSource = readFileSync(
  path.join(root, 'working-test', 'tabel-v2', 'material-rules.js'), 'utf8');

function loadRules(fakeWindow) {
  const module = {exports: {}};
  new Function('window', 'module', 'exports', rulesSource)(fakeWindow, module, module.exports);
  return module.exports;
}

// ---------- 1. session-client: отправка direction ----------

function makeClient({onFetch}) {
  const owner = {uid: 'uid-1', getIdToken: async () => 'token-1'};
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({url, options});
    if (onFetch) return onFetch(url, options);
    return new Response(JSON.stringify({outcome: 'confirmed', status: {cycleRevision: 13}}), {
      status: 200,
      headers: {'Content-Type': 'application/json'}
    });
  };
  const client = createNasClient({
    baseUrl: 'https://api.example.test',
    workspaceId: 'main_workspace',
    getUser: () => owner,
    fetchImpl
  });
  return {client, calls};
}

function directionOperation(overrides = {}) {
  return {
    id: 'line_dir_1',
    type: 'direction',
    shiftId: 'shift-1',
    truckId: 'truck-1',
    createdAt: 1795000000000,
    expectedRevision: 12,
    expectedTtnRevision: 3,
    arrivalTimestamp: 0,
    lastLoadTimestamp: 0,
    wantArrived: false,
    collect: false,
    cycleMinutes: 15,
    direction: {mode: 'object', label: 'Новгородский пр.'},
    scope: 'following',
    ...overrides
  };
}

test('session-client принимает direction и отправляет операцию на сервер', async () => {
  const {client, calls} = makeClient({});
  const operation = directionOperation();
  const receipt = await client.submitLine(operation, {operationScope: client.scope});

  assert.equal(receipt.outcome, 'confirmed');
  assert.equal(calls.length, 1, 'операция направления должна уйти ровно одним запросом');
  assert.ok(calls[0].url.endsWith('/api/v1/line/operations'), 'direction уходит в /api/v1/line/operations');
  assert.equal(calls[0].options.method, 'POST');

  const sent = JSON.parse(calls[0].options.body);
  assert.equal(sent.id, operation.id);
  assert.equal(sent.type, 'direction');
  assert.deepEqual(sent.direction, {mode: 'object', label: 'Новгородский пр.'});
  assert.equal(sent.scope, 'following');
});

test('session-client по-прежнему отвергает неизвестный тип действия линии', async () => {
  const {client, calls} = makeClient({});
  await assert.rejects(
    () => client.submitLine(directionOperation({id: 'line_bad_1', type: 'teleport'}), {operationScope: client.scope}),
    error => error instanceof NasClientError && error.code === 'invalid-line-operation'
  );
  assert.equal(calls.length, 0, 'неизвестный тип не должен уходить на сервер');
});

test('session-client отвергает direction из чужой области очереди', async () => {
  const {client, calls} = makeClient({});
  await assert.rejects(
    () => client.submitLine(directionOperation(), {operationScope: 'ubuntu|https://other.test|main_workspace|uid-2'}),
    error => error instanceof NasClientError && error.code === 'outbox-scope-mismatch'
  );
  assert.equal(calls.length, 0);
});

test('очередь направления уходит тем же объектом через session-client', async () => {
  const {client, calls} = makeClient({});
  let journal = [];
  const state = {
    shift: {id: 'shift-1'},
    logs: [],
    trucks: [{id: 'truck-1', brand: 'КАМАЗ', number: 'А001АА77'}],
    truckStatus: {truck1: {}}
  };
  const {api} = loadDirectionModule(state, {
    offlineJournalRead: () => journal,
    offlineJournalWrite: items => { journal = items; },
    nasStorageScope: () => client.scope,
    getUserName: () => 'Прораб',
    findTruck: id => state.trucks.find(truck => truck.id === id) || null,
    getLogs: () => []
  });

  const queued = api.enqueueDirection('truck-1', {mode: 'local'}, 'following');
  assert.equal(queued.ok, true);
  assert.equal(journal.length, 1, 'намерение должно лечь в офлайн-очередь');
  const op = journal[0];
  assert.equal(op.type, 'direction');
  assert.deepEqual(op.direction, {mode: 'local'});
  assert.equal(op.operationScope, client.scope);

  const receipt = await client.submitLine(op, {operationScope: op.operationScope});
  assert.equal(receipt.outcome, 'confirmed');
  const sent = JSON.parse(calls[0].options.body);
  assert.equal(sent.type, 'direction');
  assert.deepEqual(sent.direction, {mode: 'local'});
  assert.equal(sent.truckId, 'truck-1');
});

// ---------- 2. PNG: hook window.html2pdf ----------

function fakeSheet({date, objectName = 'Объект: Пушкин'}) {
  const title = {textContent: date};
  const objectNode = {textContent: objectName};
  const header = {
    querySelector(selector) {
      if (selector === '.paper-report-title') return title;
      if (selector === '.paper-object-name') return objectNode;
      return null;
    }
  };
  return {
    classList: {contains: name => name === 'paper-report-container'},
    querySelectorAll: () => [],
    querySelector(selector) {
      if (selector === '.paper-header') return header;
      return null; // .paper-table отсутствует — дорисовка останавливается
    }
  };
}

function fakeWorkerFrom(fakeWindow) {
  return fakeWindow.html2pdf.Worker.prototype.from;
}

function loadDirectionModule(state, globals = {}) {
  const fakeWindow = Object.assign({state}, globals);
  loadRules(fakeWindow);
  const module = {exports: {}};
  const factory = new Function('window', 'document', 'module', 'exports', moduleSource);
  factory(fakeWindow, undefined, module, module.exports);
  return {api: module.exports, fakeWindow};
}

// Копия контракта html2pdf 0.10.1: фабрика возвращает Worker, а set() отдаёт
// НОВЫЙ worker (внутри this.then). Поэтому патч на экземпляре после set()
// теряется — hook обязан жить на Worker.prototype.from.
function fakeHtml2pdfFactory() {
  const sources = [];
  function Worker() {}
  Worker.prototype.set = function () { return new Worker(); };
  Worker.prototype.from = function (source) { sources.push(source); return this; };
  Worker.prototype.toContainer = function () { return Promise.resolve(); };
  const html2pdf = () => new Worker();
  html2pdf.Worker = Worker;
  return {html2pdf, sources, Worker};
}

test('PNG hook: обёрнут Worker.prototype.from, листок текущей смены дорисовывается', () => {
  const fake = fakeHtml2pdfFactory();
  const state = {shift: {id: 's1', startDate: '29.11.2026'}, logs: [], truckStatus: {}};
  const {api, fakeWindow} = loadDirectionModule(state, {html2pdf: fake.html2pdf});

  assert.equal(typeof fakeWindow.html2pdf, 'function');
  assert.equal(fakeWorkerFrom(fakeWindow).__directionWrapped, true, 'from должен быть обёрнут модулем');
  assert.equal(api.pngHookStats.calls, 0);

  const live = fakeSheet({date: '29.11.2026'});
  // Цепочка как в core.js: set() уже отдаёт другой worker — hook обязан выжить.
  fakeWindow.html2pdf().set({}).from(live);

  assert.equal(fake.sources[0], live, 'обёртка обязана передать тот же узел в html2pdf.from');
  assert.equal(api.pngHookStats.calls, 1, 'hook должен срабатывать на каждом PNG');
  assert.equal(api.pngHookStats.decorated, 1, 'листок текущей смены обязан получить разбивку');
});

test('PNG hook: архивный и ГАИ-лист не трогаются, но проходят в html2pdf', () => {
  const fake = fakeHtml2pdfFactory();
  const state = {shift: {id: 's1', startDate: '29.11.2026'}, logs: [], truckStatus: {}};
  const {api, fakeWindow} = loadDirectionModule(state, {html2pdf: fake.html2pdf});

  const archive = fakeSheet({date: '21.11.2026'});
  const gai = fakeSheet({date: '29.11.2026', objectName: 'Объект: Пушкин (ГАИ)'});
  fakeWindow.html2pdf().from(archive).toContainer();
  fakeWindow.html2pdf().from(gai).toContainer();

  assert.deepEqual(fake.sources, [archive, gai], 'оба листка обязаны дойти до растрировщика');
  assert.equal(api.pngHookStats.calls, 2);
  assert.equal(api.pngHookStats.decorated, 0, 'чужой листок не должен получать разбивку текущей смены');
});

test('PNG hook: без html2pdf модуль загружается и не падает', () => {
  const state = {shift: {id: 's1', startDate: '29.11.2026'}, logs: [], truckStatus: {}};
  const {api, fakeWindow} = loadDirectionModule(state);
  assert.equal(fakeWindow.html2pdf, undefined);
  assert.equal(api.pngHookStats.calls, 0);
});
