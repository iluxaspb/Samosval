// Настройки приветственного экрана (design «Этап 3»): матрица «раздел × роль»,
// окно подтверждения, понятные ошибки сервера и лобби, которое берёт разделы
// из ответа сервера, а при его отсутствии — резервный список по правам.
//
// Файлы грузятся те же, что уходят в сборку (41-v2-transport.js, 50-lobby.js,
// 52-lobby-settings.js), в vm без сети и с фейковым DOM.
//
// Запуск: node --test working-test/source/core/52-lobby-settings.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  LOBBY_SECTIONS,
  LOBBY_SECTIONS_ADMIN_FORMAT,
  buildLobbyMatrix,
  normalizeLobbyChanges
} from '../../../server/src/lobby-sections-rules.mjs';

const here = fileURLToPath(new URL('./', import.meta.url));
const sandbox = { console, structuredClone };
const context = vm.createContext(sandbox);
for (const name of ['41-v2-transport.js', '50-lobby.js', '52-lobby-settings.js']) {
  const file = here + name;
  vm.runInContext(readFileSync(file, 'utf8'), context, { filename: file });
}
const transportApi = sandbox.WorkingTestV2Transport || {};
const lobbyApi = sandbox.WorkingTestLobby || {};
const settingsApi = sandbox.WorkingTestLobbySettings || {};

// Формат ответа настоящего серверного кода (server/src/lobby-sections-v2.mjs):
// матрица в `roles`, список разделов в `sections`, админский `format`.
function serverAdminPayload(roles, revision) {
  return {
    format: LOBBY_SECTIONS_ADMIN_FORMAT,
    version: 1,
    roles,
    sections: [...LOBBY_SECTIONS],
    revision
  };
}

function serverDefaults() {
  return structuredClone(buildLobbyMatrix([]).roles);
}

function cloneMatrix(input) {
  return structuredClone(input);
}

// Полный список ролей серверного кода — эталон проверок матрицы.
const SERVER_ROLES = Object.keys(buildLobbyMatrix([]).roles);

// Матрица с ключами в обратном порядке: проверка не должна зависеть от порядка.
function reverseKeys(matrix) {
  const out = {};
  for (const role of Object.keys(matrix).reverse()) {
    const row = {};
    for (const section of Object.keys(matrix[role]).reverse()) row[section] = matrix[role][section];
    out[role] = row;
  }
  return out;
}

// Матрица из vm принадлежит другому realm: для deepEqual приводим её к
// обычным объектам текущего теста.
function plainMatrix(input) {
  return JSON.parse(JSON.stringify(input));
}

function cellCount(roles) {
  let count = 0;
  for (const role of Object.keys(roles)) {
    for (const section of Object.keys(roles[role])) {
      if (typeof roles[role][section] === 'boolean') count += 1;
    }
  }
  return count;
}

function changedCells(before, after) {
  const diff = [];
  for (const role of Object.keys(after)) {
    for (const section of Object.keys(after[role])) {
      if (before[role][section] !== after[role][section]) {
        diff.push({ role, section, allowed: after[role][section] });
      }
    }
  }
  return diff;
}

// Ошибка в том виде, в каком её бросает session-client после ответа сервера.
function nasFromServer(error, fallbackStatus) {
  const out = new Error(error && error.code ? error.code : 'api-http-400');
  out.name = 'NasClientError';
  out.status = Number(error && error.status) || fallbackStatus || 400;
  out.serverCode = error && typeof error.code === 'string' ? error.code : 'invalid-command';
  out.serverDetails = error && error.details ? error.details : {};
  out.retryable = false;
  out.uncertain = false;
  return out;
}

function serverConflict(expectedRevision, actualRevision) {
  const error = new Error('api-http-409');
  error.name = 'NasClientError';
  Object.assign(error, {
    status: 409,
    serverCode: 'revision-conflict',
    serverDetails: { expectedRevision, actualRevision },
    retryable: false,
    uncertain: false
  });
  return error;
}

// Настоящий серверный контракт на чистых функциях сервера: чтение отдаёт
// формат `samosval-lobby-sections-admin`, запись принимает `{revision, changes}`,
// проверяет ревизию, применяет РОВНО переданные отличия и повышает ревизию на 1.
// Базы и сети нет: `request` — подставной общий запрос session-client.
function makeServer(overrides) {
  const opts = overrides || {};
  const state = {
    roles: cloneMatrix(opts.roles || serverDefaults()),
    revision: opts.revision === undefined ? 5 : opts.revision,
    postError: opts.postError || null,
    postPayload: opts.postPayload || null,
    requests: []
  };
  const request = async (path, options) => {
    const settings = options || {};
    const method = settings.method || 'GET';
    const body = settings.operation;
    state.requests.push({
      path,
      method,
      body: body === undefined ? undefined : structuredClone(body)
    });
    if (path !== '/api/v2/lobby/sections/admin') {
      throw new Error('неожиданный путь: ' + path);
    }
    if (method === 'GET') return serverAdminPayload(cloneMatrix(state.roles), state.revision);
    if (method !== 'POST') throw new Error('неожиданный метод: ' + method);
    if (state.postError) throw state.postError;
    // Сервер сначала проверяет форму изменений (400), затем ревизию (409).
    let changes;
    try {
      changes = normalizeLobbyChanges(body && body.changes);
    } catch (error) {
      throw nasFromServer(error);
    }
    if (!body || body.revision !== state.revision) {
      throw serverConflict(body && body.revision, state.revision);
    }
    for (const change of changes) state.roles[change.role][change.section] = change.allowed;
    state.revision += 1;
    if (state.postPayload) return state.postPayload;
    return {
      format: LOBBY_SECTIONS_ADMIN_FORMAT,
      version: 1,
      revision: state.revision,
      changed: changes
    };
  };
  const transport = transportApi.createV2Transport({
    request,
    uid: 'u_admin',
    workspaceId: 'main_workspace'
  });
  return { transport, state, requests: state.requests };
}

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.style = {};
    this.dataset = {};
    this.attrs = {};
    this.listeners = {};
    this._text = '';
    this.parentNode = null;
    this.hidden = false;
    this.disabled = false;
    this.title = '';
    this.type = '';
  }
  set className(value) { this.attrs.class = String(value); }
  get className() { return this.attrs.class || ''; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  getAttribute(name) { return this.attrs[name]; }
  set textContent(value) {
    this.children.forEach(child => { child.parentNode = null; });
    this.children = [];
    this._text = String(value);
  }
  get textContent() {
    if (this.children.length) return this.children.map(child => child.textContent).join('');
    return this._text;
  }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null;
    return child;
  }
  addEventListener(type, handler) { (this.listeners[type] || (this.listeners[type] = [])).push(handler); }
  dispatch(type, event) { return Promise.all((this.listeners[type] || []).map(handler => handler(event))); }
}

function makeDoc() {
  return { createElement: tag => new FakeElement(tag) };
}

function walk(node, visit) {
  visit(node);
  (node.children || []).forEach(child => walk(child, visit));
}

function findAll(root, predicate) {
  const found = [];
  walk(root, node => { if (predicate(node)) found.push(node); });
  return found;
}

function hasClass(node, name) {
  return String(node.className).split(/\s+/).includes(name);
}

function byClass(root, name) {
  return findAll(root, node => hasClass(node, name));
}

function cell(root, role, section) {
  return findAll(root, node => node.dataset
    && node.dataset.role === role && node.dataset.section === section)[0] || null;
}

const DAY = {
  shiftId: 'shift_a', state: 'active', objectName: 'Сетевая ул.', workDate: '2026-12-01',
  shiftType: 'day', ownerName: 'Пётр', ownerUid: 'u_owner', memberCount: 2, joinState: 'can-request'
};

// ---------- транспорт: чтение и сохранение матрицы ----------

function makeTransport(handler) {
  const calls = [];
  const transport = transportApi.createV2Transport({
    request: (path, options) => {
      calls.push({ path, options });
      return handler(path, options, calls.length);
    },
    uid: 'u_admin',
    workspaceId: 'main_workspace'
  });
  return { transport, calls };
}

test('транспорт: набор разделов принимается списком и картой', async () => {
  const list = makeTransport(() => Promise.resolve({
    format: 'samosval-lobby-sections', revision: 3, sections: ['games', 'settings', 'chat']
  }));
  const fromList = await list.transport.readLobbySections();
  assert.equal(fromList.ok, true);
  assert.equal(fromList.sections.join('|'), 'games|settings|chat');
  assert.equal(fromList.revision, 3);
  assert.equal(list.calls[0].path, '/api/v2/lobby/sections');
  assert.equal(list.calls[0].options.method, 'GET');

  const map = makeTransport(() => Promise.resolve({
    revision: 1, sections: { games: true, settings: false, online: true }
  }));
  const fromMap = await map.transport.readLobbySections();
  assert.equal(fromMap.ok, true);
  assert.equal(fromMap.sections.join('|'), 'games|online');
});

test('транспорт: личный GET не меняется — свой формат, список или карта, чужой формат отклонён', async () => {
  const own = makeTransport(() => Promise.resolve({
    format: 'samosval-lobby-sections', version: 1, revision: 4, sections: ['games', 'chat']
  }));
  const personal = await own.transport.readLobbySections();
  assert.equal(personal.ok, true);
  assert.equal(personal.sections.join('|'), 'games|chat');
  assert.equal(personal.revision, 4);
  assert.equal(own.calls[0].path, '/api/v2/lobby/sections');
  assert.equal(own.calls[0].options.method, 'GET');

  const legacyMap = makeTransport(() => Promise.resolve({
    format: 'samosval-lobby-sections', revision: 2, allowed: { games: true, admin: true }
  }));
  const fromMap = await legacyMap.transport.readLobbySections();
  assert.equal(fromMap.ok, true);
  assert.equal(fromMap.sections.join('|'), 'games|admin', 'карта allowed по-прежнему принимается');

  const foreign = makeTransport(() => Promise.resolve({
    format: LOBBY_SECTIONS_ADMIN_FORMAT, version: 1, revision: 4, sections: ['games']
  }));
  const rejected = await foreign.transport.readLobbySections();
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.details.reason, 'lobby-sections-format');
});

test('транспорт: админская матрица читается в формате настоящего серверного кода', async () => {
  const server = makeServer({ revision: 3 });
  const loaded = await server.transport.readLobbySectionsAdmin();
  assert.equal(loaded.ok, true);
  assert.equal(loaded.revision, 3);
  assert.equal(cellCount(loaded.matrix), 48, '6 ролей × 8 разделов');
  assert.deepEqual(Object.keys(loaded.matrix).sort(),
    ['admin', 'foreman', 'lopater', 'master', 'senior_foreman', 'viewer']);
  assert.deepEqual(Object.keys(loaded.matrix.admin).sort(), [...LOBBY_SECTIONS].sort());
  assert.deepEqual(plainMatrix(loaded.matrix), plainMatrix(server.state.roles), 'матрица берётся из roles, а не из списка sections');
  assert.deepEqual(server.requests[0], {
    path: '/api/v2/lobby/sections/admin', method: 'GET', body: undefined
  });
});

test('транспорт: чужой формат, плоский sections и отсутствие ревизии не принимаются', async () => {
  const clientFormat = makeTransport(() => Promise.resolve({
    format: 'samosval-lobby-sections', version: 1, revision: 3, roles: serverDefaults()
  }));
  let result = await clientFormat.transport.readLobbySectionsAdmin();
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'invalid-api-response');
  assert.equal(result.error.details.reason, 'lobby-sections-format');

  const flatSections = makeTransport(() => Promise.resolve({
    format: LOBBY_SECTIONS_ADMIN_FORMAT, version: 1, revision: 3, sections: [...LOBBY_SECTIONS]
  }));
  result = await flatSections.transport.readLobbySectionsAdmin();
  assert.equal(result.ok, false);
  assert.equal(result.error.details.reason, 'lobby-sections-matrix');

  const badVersion = makeTransport(() => Promise.resolve({
    format: LOBBY_SECTIONS_ADMIN_FORMAT, version: 2, revision: 3, roles: serverDefaults()
  }));
  result = await badVersion.transport.readLobbySectionsAdmin();
  assert.equal(result.ok, false);
  assert.equal(result.error.details.reason, 'lobby-sections-version');

  const noRevision = makeTransport(() => Promise.resolve({
    format: LOBBY_SECTIONS_ADMIN_FORMAT, version: 1, sections: [...LOBBY_SECTIONS], roles: serverDefaults()
  }));
  result = await noRevision.transport.readLobbySectionsAdmin();
  assert.equal(result.ok, false);
  assert.equal(result.error.details.reason, 'lobby-sections-revision');
});

test('транспорт: неполная, лишняя или небулева матрица не принимается', async () => {
  const full = serverDefaults();
  const withoutRole = cloneMatrix(full);
  delete withoutRole.viewer;
  const extraRole = cloneMatrix(full);
  extraRole.driver = cloneMatrix(full.viewer);
  const withoutSection = cloneMatrix(full);
  delete withoutSection.master.chat;
  const extraSection = cloneMatrix(full);
  extraSection.master.line = true;
  const stringCell = cloneMatrix(full);
  stringCell.foreman.games = 'true';
  const numberCell = cloneMatrix(full);
  numberCell.lopater.online = 1;
  const nullCell = cloneMatrix(full);
  nullCell.admin.chat = null;
  const cases = [
    ['без роли viewer', withoutRole],
    ['чужая роль driver', extraRole],
    ['без раздела chat', withoutSection],
    ['чужой раздел line', extraSection],
    ['строка вместо boolean', stringCell],
    ['число вместо boolean', numberCell],
    ['null вместо boolean', nullCell],
    ['массив вместо карты ролей', []],
    ['строка вместо карты ролей', 'roles'],
    ['null вместо карты ролей', null]
  ];
  for (const [name, roles] of cases) {
    const { transport } = makeTransport(() => Promise.resolve(serverAdminPayload(roles, 3)));
    const result = await transport.readLobbySectionsAdmin();
    assert.equal(result.ok, false, name);
    assert.equal(result.error.code, 'invalid-api-response', name);
    assert.equal(result.error.details.reason, 'lobby-sections-matrix', name);
  }
});

test('транспорт: список sections сверяется с матрицей как множество, без дублей и подмены', async () => {
  const full = serverDefaults();
  const base = () => serverAdminPayload(full, 3);
  const badLists = [
    ['без раздела', LOBBY_SECTIONS.filter(id => id !== 'chat')],
    ['чужой раздел', [...LOBBY_SECTIONS, 'line']],
    ['дубль раздела', [...LOBBY_SECTIONS, 'games']],
    ['карта вместо списка', { games: true, chat: false }],
    ['строка вместо списка', 'games,chat'],
    ['пустой список', []]
  ];
  for (const [name, sections] of badLists) {
    const { transport } = makeTransport(() => Promise.resolve({ ...base(), sections }));
    const result = await transport.readLobbySectionsAdmin();
    assert.equal(result.ok, false, name);
    assert.equal(result.error.code, 'invalid-api-response', name);
    assert.equal(result.error.details.reason, 'lobby-sections-sections', name);
  }
});

test('транспорт: полная матрица принимается при любом порядке ключей и разделов', async () => {
  const full = serverDefaults();
  const { transport } = makeTransport(() => Promise.resolve({
    ...serverAdminPayload(reverseKeys(full), 3),
    sections: [...LOBBY_SECTIONS].reverse()
  }));
  const loaded = await transport.readLobbySectionsAdmin();
  assert.equal(loaded.ok, true);
  assert.deepEqual(plainMatrix(loaded.matrix), plainMatrix(full), 'значения совпадают с эталоном');
  assert.deepEqual(Object.keys(loaded.matrix).sort(), [...SERVER_ROLES].sort());
  for (const role of SERVER_ROLES) {
    assert.deepEqual(Object.keys(loaded.matrix[role]).sort(), [...LOBBY_SECTIONS].sort(), role);
    for (const section of LOBBY_SECTIONS) {
      assert.equal(typeof loaded.matrix[role][section], 'boolean', role + '.' + section);
    }
  }
});

test('транспорт: известные роли и разделы совпадают с экраном и сервером', async () => {
  assert.equal(settingsApi.ROLES.map(item => item.id).sort().join('|'), [...SERVER_ROLES].sort().join('|'),
    'роли транспорта и экрана не разошлись с сервером');
  assert.equal(settingsApi.SECTIONS.map(item => item.id).sort().join('|'), [...LOBBY_SECTIONS].sort().join('|'),
    'разделы транспорта и экрана не разошлись с сервером');
  const screen = settingsApi.defaultMatrix();
  assert.equal(Object.keys(screen).sort().join('|'), [...SERVER_ROLES].sort().join('|'));
  for (const role of SERVER_ROLES) {
    assert.equal(Object.keys(screen[role]).sort().join('|'), [...LOBBY_SECTIONS].sort().join('|'), role);
  }
});

test('транспорт: сохранение шлёт только отличия с revision и changes, POST и повторное чтение согласованы', async () => {
  const server = makeServer({ revision: 4 });
  const before = cloneMatrix(server.state.roles);
  const changes = [{ role: 'master', section: 'chat', allowed: true }];
  const saved = await server.transport.saveLobbySections({ revision: 4, changes });
  assert.equal(saved.ok, true);
  assert.equal(saved.revision, 5);
  assert.deepEqual(plainMatrix(saved.changed), changes, 'ответ POST называет ровно принятые изменения');

  const post = server.requests.find(request => request.method === 'POST');
  assert.deepEqual(post.body, { revision: 4, changes }, 'в теле только ревизия и отличия');
  assert.ok(!('sections' in post.body), 'полная матрица в теле не отправляется');
  assert.equal(normalizeLobbyChanges(post.body.changes).length, 1, 'тело принимает настоящий серверный разбор');

  const afterPost = cloneMatrix(server.state.roles);
  assert.equal(cellCount(afterPost), 48, 'матрица остаётся полной');
  assert.deepEqual(changedCells(before, afterPost), changes, 'изменена ровно одна клетка из 48');
  assert.equal(afterPost.master.chat, true);
  for (const role of Object.keys(before)) {
    for (const section of Object.keys(before[role])) {
      if (role === 'master' && section === 'chat') continue;
      assert.equal(afterPost[role][section], before[role][section], 'остальные 47 клеток не тронуты: ' + role + '.' + section);
    }
  }

  const reread = await server.transport.readLobbySectionsAdmin();
  assert.equal(reread.ok, true);
  assert.equal(reread.revision, 5, 'повторное чтение отдаёт новую ревизию');
  assert.deepEqual(plainMatrix(reread.matrix), plainMatrix(afterPost), 'повторное чтение отдаёт сохранённую матрицу');
  assert.equal(reread.matrix.master.chat, true);
  assert.equal(cellCount(reread.matrix), 48);
});

test('транспорт: неполные или некорректные изменения не уходят на сервер', async () => {
  const one = { role: 'master', section: 'chat', allowed: true };
  const cases = [
    { revision: 5 },
    { revision: 5, changes: [] },
    { revision: 5, changes: 'not-a-list' },
    { revision: 5, changes: [{ role: 'master', section: 'chat' }] },
    { revision: 5, changes: [{ role: 'master', section: 'chat', allowed: 'yes' }] },
    { revision: 5, changes: [{ role: '', section: 'chat', allowed: true }] },
    { revision: 5, changes: [one, { ...one }] },
    { revision: 5, changes: Array.from({ length: 49 }, (_, index) => ({
      role: 'master', section: 'chat', allowed: index % 2 === 0
    })) },
    { changes: [one] },
    { revision: -1, changes: [one] }
  ];
  for (const input of cases) {
    const { transport, calls } = makeTransport(() => { throw new Error('запрос не должен уходить'); });
    const result = await transport.saveLobbySections(input);
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.equal(result.error.code, 'invalid-argument');
    assert.ok(['changes', 'revision'].includes(result.error.details.field), JSON.stringify(result.error));
    assert.equal(calls.length, 0, 'некорректные данные не отправляются: ' + JSON.stringify(input));
  }
});

test('транспорт: ответ POST проверяется — без ложного успеха', async () => {
  const changes = [{ role: 'master', section: 'chat', allowed: true }];
  const badResponses = [
    { reason: 'lobby-sections-save', body: null },
    { reason: 'lobby-sections-format', body: { format: 'samosval-lobby-sections', version: 1, revision: 8, changed: changes } },
    { reason: 'lobby-sections-version', body: { format: LOBBY_SECTIONS_ADMIN_FORMAT, version: 2, revision: 8, changed: changes } },
    { reason: 'lobby-sections-revision', body: { format: LOBBY_SECTIONS_ADMIN_FORMAT, version: 1, revision: 7, changed: changes } },
    { reason: 'lobby-sections-changed', body: { format: LOBBY_SECTIONS_ADMIN_FORMAT, version: 1, revision: 8 } },
    { reason: 'lobby-sections-changed', body: { format: LOBBY_SECTIONS_ADMIN_FORMAT, version: 1, revision: 8, changed: [{ role: 'master', section: 'chat', allowed: false }] } }
  ];
  for (const item of badResponses) {
    const { transport } = makeTransport(() => Promise.resolve(item.body));
    const result = await transport.saveLobbySections({ revision: 7, changes });
    assert.equal(result.ok, false, item.reason);
    assert.equal(result.error.code, 'invalid-api-response', item.reason);
    assert.equal(result.error.details.reason, item.reason);
  }
});

test('транспорт: конфликт ревизий приходит с кодом 409 и фактическими числами', async () => {
  const server = makeServer({ revision: 6 });
  const result = await server.transport.saveLobbySections({
    revision: 5, changes: [{ role: 'master', section: 'chat', allowed: true }]
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.status, 409);
  assert.equal(result.error.code, 'revision-conflict');
  assert.equal(result.error.details.expectedRevision, 5);
  assert.equal(result.error.details.actualRevision, 6);
});

test('транспорт: 409 не маскируется разбором тела и не повторяется', async () => {
  const conflict = Object.assign(new Error('api-http-409'), {
    status: 409,
    serverCode: 'revision-conflict',
    serverDetails: { expectedRevision: 4, actualRevision: 5 },
    retryable: false
  });
  // Тело ответа даже не разбирается: серверный отказ должен дойти как есть.
  let calls = 0;
  const transport = transportApi.createV2Transport({
    request: () => {
      calls += 1;
      return Promise.reject(conflict);
    },
    uid: 'u_admin',
    workspaceId: 'main_workspace'
  });
  const result = await transport.saveLobbySections({
    revision: 4, changes: [{ role: 'master', section: 'chat', allowed: true }]
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'revision-conflict');
  assert.equal(result.error.status, 409);
  assert.equal(calls, 1, 'повтора после конфликта нет');
});

// ---------- экран админки ----------

function makeSettings(overrides) {
  const opts = overrides || {};
  const mount = new FakeElement('div');
  const calls = { confirm: [], save: [], changed: 0 };
  // По умолчанию экран работает через настоящий транспорт и серверный
  // контракт на чистых функциях сервера, а не через литералы клиентского
  // формата. `admin`/`saveResult` остаются для проверки текста ошибок.
  const server = opts.server || (opts.transport ? null : makeServer({
    roles: opts.matrix,
    revision: opts.revision === undefined ? 7 : opts.revision,
    postError: opts.postError,
    postPayload: opts.postPayload
  }));
  const base = opts.transport || server.transport;
  const transport = {
    readLobbySectionsAdmin: opts.admin
      ? () => Promise.resolve(opts.admin)
      : () => base.readLobbySectionsAdmin(),
    saveLobbySections: input => {
      calls.save.push(structuredClone(input));
      if (opts.saveResult) return Promise.resolve(opts.saveResult);
      return base.saveLobbySections(input);
    }
  };
  const settings = settingsApi.createLobbySettings({
    doc: makeDoc(),
    mount,
    transport,
    confirm: (title, message, confirmOpts) => {
      calls.confirm.push({ title, message, opts: confirmOpts });
      return Promise.resolve(opts.agree !== false);
    },
    notify: () => {},
    onChange: () => { calls.changed += 1; }
  });
  return { settings, mount, calls, server };
}

test('матрица рисуется по ответу сервера: 8 разделов и 6 ролей, без «Линии»', async () => {
  const matrix = settingsApi.defaultMatrix();
  matrix.master.games = false;
  matrix.viewer.games = true;
  matrix.viewer.chat = true;
  const h = makeSettings({ matrix });
  await h.settings.load();

  assert.equal(byClass(h.mount, 'lobby-matrix-role').length, 6, 'столбцы — шесть ролей');
  const rows = findAll(h.mount, node => node.tagName === 'TR');
  assert.equal(rows.length, 9, 'строка заголовка и восемь разделов');
  assert.equal(byClass(h.mount, 'lobby-perm').length, 48, '8 разделов × 6 ролей');
  assert.match(h.mount.textContent, /Здесь решается, что человек видит до входа в смену/);
  assert.match(h.mount.textContent, /Включённое видно, даже если в правах раздела нет; кроме админки/);
  // «Линия и рейсы» в настройке не настраивается вовсе: без смены закрыта всем.
  assert.equal(cell(h.mount, 'foreman', 'line'), null, 'строки «Линия и рейсы» нет');

  assert.equal(cell(h.mount, 'admin', 'games').getAttribute('aria-checked'), 'true');
  assert.equal(cell(h.mount, 'master', 'games').getAttribute('aria-checked'), 'false');
  // Админка — единственное исключение: видна только администратору и не
  // переключается ни у кого.
  assert.equal(cell(h.mount, 'admin', 'admin').getAttribute('aria-checked'), 'true');
  assert.equal(cell(h.mount, 'admin', 'admin').disabled, true);
  assert.equal(cell(h.mount, 'foreman', 'admin').getAttribute('aria-checked'), 'false');
  assert.equal(cell(h.mount, 'foreman', 'admin').disabled, true);
  // Наблюдателю игры и чат доступны: клиент ничего не скрывает сам.
  assert.equal(cell(h.mount, 'viewer', 'games').getAttribute('aria-checked'), 'true');
  assert.equal(cell(h.mount, 'viewer', 'games').disabled, false);
  assert.equal(cell(h.mount, 'viewer', 'chat').getAttribute('aria-checked'), 'true');
  assert.equal(cell(h.mount, 'viewer', 'chat').disabled, false);
  assert.match(h.mount.textContent, /Админку видит только администратор/);
});

test('изменение и подтверждение: текст простым языком, запрос с ревизией и только отличиями', async () => {
  const h = makeSettings();
  await h.settings.load();
  const before = cloneMatrix(h.server.state.roles);

  assert.equal(h.settings.toggle('master', 'games'), false);
  assert.equal(h.settings.changes().length, 1);
  const result = await h.settings.submit();

  assert.equal(result.ok, true);
  assert.equal(h.calls.confirm.length, 1);
  assert.equal(h.calls.confirm[0].title, 'Сохранить настройки?');
  assert.equal(h.calls.confirm[0].message, 'Игры: Мастер — было видно, станет скрыто');
  assert.equal(h.calls.confirm[0].opts.confirmLabel, 'Сохранить');
  assert.equal(h.calls.confirm[0].opts.cancelLabel, 'Отмена');
  assert.equal(h.calls.save.length, 1);
  assert.equal(h.calls.save[0].revision, 7);
  assert.deepEqual(h.calls.save[0].changes,
    [{ role: 'master', section: 'games', allowed: false }], 'на сервер уходит ровно подтверждённое отличие');
  assert.ok(!('sections' in h.calls.save[0]), 'полная матрица не отправляется');
  assert.equal(h.settings.state().status, 'Настройки сохранены.');
  assert.equal(h.settings.state().revision, 8);
  assert.equal(h.calls.changed, 1, 'лобби просят обновиться');

  assert.deepEqual(changedCells(before, h.server.state.roles),
    [{ role: 'master', section: 'games', allowed: false }], 'сервер изменил ровно одну клетку');
  assert.equal(cellCount(h.server.state.roles), 48);
  const reread = await h.server.transport.readLobbySectionsAdmin();
  assert.equal(reread.ok, true);
  assert.equal(reread.revision, 8);
  assert.deepEqual(plainMatrix(reread.matrix), plainMatrix(h.server.state.roles), 'повторное чтение согласовано с POST');
  assert.equal(reread.matrix.master.games, false);
});

test('две правки: сохранены только они, 46 клеток не тронуты', async () => {
  const h = makeSettings();
  await h.settings.load();
  const before = cloneMatrix(h.server.state.roles);
  h.settings.toggle('master', 'games');
  h.settings.toggle('viewer', 'chat');
  const result = await h.settings.submit();
  assert.equal(result.ok, true);
  const accepted = [
    { role: 'master', section: 'games', allowed: false },
    { role: 'viewer', section: 'chat', allowed: true }
  ];
  assert.deepEqual(h.calls.save[0].changes, accepted);
  assert.deepEqual(changedCells(before, h.server.state.roles), accepted);
  assert.equal(cellCount(h.server.state.roles), 48);
  const reread = await h.server.transport.readLobbySectionsAdmin();
  assert.deepEqual(plainMatrix(reread.matrix), plainMatrix(h.server.state.roles));
  assert.equal(h.settings.changes().length, 0, 'после сохранения отличий нет');
});

test('без подтверждения запрос не уходит и сервер не меняется', async () => {
  const h = makeSettings({ agree: false });
  await h.settings.load();
  const before = cloneMatrix(h.server.state.roles);
  h.settings.toggle('lopater', 'settings');
  const result = await h.settings.submit();
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.equal(h.calls.save.length, 0);
  assert.equal(h.server.requests.filter(request => request.method === 'POST').length, 0, 'POST не уходил');
  assert.deepEqual(h.server.state.roles, before);
  assert.equal(h.server.state.revision, 7);
  assert.equal(h.settings.changes().length, 1, 'черновик остался');
  const reread = await h.server.transport.readLobbySectionsAdmin();
  assert.equal(reread.revision, 7);
  assert.deepEqual(plainMatrix(reread.matrix), plainMatrix(before));
});

test('невалидное первое чтение: сохранять нельзя, окно не спрашивается, POST не уходит', async () => {
  const withoutViewer = serverDefaults();
  delete withoutViewer.viewer;
  const { transport: broken } = makeTransport(() => Promise.resolve(serverAdminPayload(withoutViewer, 7)));
  const posts = [];
  const h = makeSettings({
    transport: {
      readLobbySectionsAdmin: () => broken.readLobbySectionsAdmin(),
      saveLobbySections: input => {
        posts.push(structuredClone(input));
        return Promise.resolve({ ok: true, revision: 8 });
      }
    }
  });
  const loaded = await h.settings.load();
  assert.equal(loaded.ok, false);
  assert.equal(h.settings.state().revision, null, 'ревизии для записи нет');
  assert.equal(h.settings.state().error, 'Не удалось загрузить настройки. Показаны текущие значения.');
  h.settings.toggle('master', 'games');
  const result = await h.settings.submit();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'transport-unavailable');
  assert.equal(h.calls.confirm.length, 0, 'окно подтверждения не открывалось');
  assert.equal(posts.length, 0, 'POST не уходил');
  assert.equal(h.settings.changes().length, 1, 'черновик остался');
});

test('409 от сервера — понятный текст, черновик и ревизия не теряются', async () => {
  const h = makeSettings();
  await h.settings.load();
  const before = cloneMatrix(h.server.state.roles);
  // Пока админ думал, настройку сохранил другой администратор.
  h.server.state.revision = 8;
  h.settings.toggle('foreman', 'directories');
  const result = await h.settings.submit();
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'revision-conflict');
  assert.equal(result.error.details.expectedRevision, 7);
  assert.equal(result.error.details.actualRevision, 8);
  assert.equal(h.settings.state().error, 'Настройки изменил другой администратор, обновите страницу.');
  assert.match(h.mount.textContent, /Настройки изменил другой администратор, обновите страницу\./);
  assert.equal(h.settings.state().status, '', 'ложного «сохранено» нет');
  assert.equal(h.settings.state().revision, 7, 'ревизия не подменена');
  assert.equal(h.settings.changes().length, 1, 'черновик не потерян');
  assert.deepEqual(h.server.state.roles, before, 'чужая настройка не затёрта');
});

test('ошибка сервера — понятный текст, ложного успеха нет', async () => {
  const error = new Error('api-http-500');
  Object.assign(error, { status: 500, serverCode: 'internal', retryable: false });
  const h = makeSettings({ postError: error });
  await h.settings.load();
  h.settings.toggle('master', 'games');
  const result = await h.settings.submit();
  assert.equal(result.ok, false);
  assert.equal(h.settings.state().status, '');
  assert.equal(h.settings.state().error, 'Не удалось сохранить настройки. Попробуйте ещё раз.');
  assert.equal(h.settings.state().revision, 7);
  assert.equal(h.settings.changes().length, 1);
});

test('некорректный ответ POST не выдаётся за сохранение', async () => {
  // Сервер мог записать, но ответ без changed/revision не доказывает успех.
  const h = makeSettings({
    postPayload: { format: LOBBY_SECTIONS_ADMIN_FORMAT, version: 1, revision: 8 }
  });
  await h.settings.load();
  h.settings.toggle('master', 'games');
  const result = await h.settings.submit();
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'invalid-api-response');
  assert.equal(h.settings.state().status, '', 'ложного «Настройки сохранены.» нет');
  assert.equal(h.settings.state().error, 'Не удалось сохранить настройки. Попробуйте ещё раз.');
  assert.equal(h.settings.state().revision, 7);
  assert.equal(h.settings.changes().length, 1);
});

test('без изменений окно не спрашивается и POST не уходит', async () => {
  const h = makeSettings();
  await h.settings.load();
  const result = await h.settings.submit();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'no-changes');
  assert.equal(h.calls.confirm.length, 0);
  assert.equal(h.calls.save.length, 0);
  assert.equal(h.server.requests.filter(request => request.method === 'POST').length, 0);
});

test('наблюдателю игры и чат остаются видны даже если сервер их не дал', async () => {
  const matrix = settingsApi.defaultMatrix();
  matrix.viewer.games = false;
  matrix.viewer.chat = false;
  const h = makeSettings({ matrix });
  await h.settings.load();
  // Сервер — источник правды для конкретной клетки, но клиент больше не
  // выключает наблюдателя сам (решение 01.12.2026).
  assert.equal(h.settings.state().matrix.viewer.games, false);
  assert.equal(h.settings.toggle('viewer', 'games'), true);
  assert.equal(h.settings.state().matrix.viewer.games, true);
});

test('админку нельзя ни выдать, ни отобрать настройкой', async () => {
  const h = makeSettings();
  await h.settings.load();
  assert.equal(h.settings.toggle('foreman', 'admin'), false);
  assert.equal(h.settings.state().matrix.foreman.admin, false);
  assert.equal(h.settings.toggle('admin', 'admin'), false);
  assert.equal(h.settings.state().matrix.admin.admin, true);
});

test('нет сервера — показаны значения по умолчанию, сохранить нельзя', async () => {
  const mount = new FakeElement('div');
  const calls = [];
  const settings = settingsApi.createLobbySettings({
    doc: makeDoc(),
    mount,
    transport: null,
    confirm: () => Promise.resolve(true)
  });
  const loaded = await settings.load();
  assert.equal(loaded.ok, false);
  assert.match(mount.textContent, /Настройки с сервера недоступны/);
  settings.toggle('master', 'games');
  const saved = await settings.submit();
  assert.equal(saved.ok, false);
  assert.equal(saved.code, 'transport-unavailable');
  assert.equal(calls.length, 0);
  assert.match(mount.textContent, /Нет связи с сервером/);
});

// ---------- лобби берёт разделы с сервера ----------

function makeLobby(overrides) {
  const opts = overrides || {};
  const mount = new FakeElement('div');
  const headerMount = new FakeElement('div');
  const returnMount = new FakeElement('button');
  const lobby = lobbyApi.createLobby({
    doc: makeDoc(),
    mount,
    headerMount,
    returnMount,
    transport: {
      listShifts: () => Promise.resolve({ ok: true, items: opts.items || [] }),
      readLobbySections: opts.readLobbySections || (() => Promise.resolve({ ok: false })),
      command: () => Promise.resolve({ ok: true, result: {} })
    },
    currentUser: () => opts.user || { uid: 'u_me', displayName: 'Иван', role: 'foreman', status: 'active' },
    hasPermission: () => false,
    now: () => 1700000000000,
    online: () => true,
    onSection: () => {}
  });
  return { lobby, mount, headerMount, returnMount };
}

test('лобби рисует разделы из ответа сервера, а не из захардкоженного списка', async () => {
  const h = makeLobby({
    readLobbySections: () => Promise.resolve({
      ok: true, revision: 4, sections: ['games', 'settings', 'chat', 'online']
    })
  });
  await h.lobby.refresh();
  const screen = h.lobby.render();
  const ids = byClass(screen, 'lobby-section-btn').map(node => node.dataset.section);
  assert.deepEqual(ids, ['games', 'settings'], 'в сетке только серверные разделы из каталога');
  const actions = byClass(screen, 'lobby-action').map(node => node.dataset.action);
  assert.ok(actions.includes('lobby-online'), 'кто онлайн разрешён сервером');
  assert.ok(actions.includes('lobby-chat'), 'чат разрешён сервером');
  // Отдельного значка 👥 в шапке больше нет: лист открывает значок связи
  // (решение владельца 01.12.2026).
  assert.equal(byClass(h.headerMount, 'lobby-header-online').length, 0);
});

test('лобби скрывает «Кто онлайн» и чат, если сервер их не дал', async () => {
  const h = makeLobby({
    readLobbySections: () => Promise.resolve({ ok: true, revision: 5, sections: ['settings'] })
  });
  await h.lobby.refresh();
  const screen = h.lobby.render();
  const ids = byClass(screen, 'lobby-section-btn').map(node => node.dataset.section);
  assert.deepEqual(ids, ['settings']);
  const actions = byClass(screen, 'lobby-action').map(node => node.dataset.action);
  assert.equal(actions.includes('lobby-online'), false);
  assert.equal(actions.includes('lobby-chat'), false);
  assert.equal(byClass(h.headerMount, 'lobby-header-online').length, 0);
});

test('сервер не ответил — лобби работает по резервному списку прав', async () => {
  const h = makeLobby({ readLobbySections: () => Promise.reject(new Error('offline')) });
  await h.lobby.refresh();
  const screen = h.lobby.render();
  const ids = byClass(screen, 'lobby-section-btn').map(node => node.dataset.section);
  assert.deepEqual(ids, ['games', 'timesheet_history', 'directories', 'history', 'settings']);
  assert.equal(h.lobby.state().sections, null);
  // «Кто онлайн» и чат остаются по прежним правилам: сервер их не запрещал.
  const actions = byClass(screen, 'lobby-action').map(node => node.dataset.action);
  assert.ok(actions.includes('lobby-online'));
  assert.ok(actions.includes('lobby-chat'));
});

test('пустой набор с сервера — разделов нет, резерв не подставляется', async () => {
  const h = makeLobby({
    readLobbySections: () => Promise.resolve({ ok: true, revision: 6, sections: [] })
  });
  await h.lobby.refresh();
  const screen = h.lobby.render();
  assert.equal(byClass(screen, 'lobby-section-btn').length, 0);
  assert.equal(h.lobby.state().sections.length, 0);
});
