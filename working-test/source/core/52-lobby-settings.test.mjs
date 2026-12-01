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

test('транспорт: матрица админа требует ревизию, сохранение шлёт её на сервер', async () => {
  const matrix = { admin: { games: true }, master: { games: false } };
  const { transport, calls } = makeTransport((path, options) => Promise.resolve(options.method === 'POST'
    ? { revision: 6 }
    : { revision: 5, sections: matrix }));
  const loaded = await transport.readLobbySectionsAdmin();
  assert.equal(loaded.ok, true);
  assert.equal(loaded.revision, 5);
  assert.equal(JSON.stringify(loaded.matrix), JSON.stringify(matrix));
  assert.equal(calls[0].path, '/api/v2/lobby/sections/admin');

  const saved = await transport.saveLobbySections({ revision: 5, matrix: matrix });
  assert.equal(saved.ok, true);
  assert.equal(saved.revision, 6);
  assert.equal(calls[1].options.method, 'POST');
  assert.equal(JSON.stringify(calls[1].options.operation), JSON.stringify({ revision: 5, sections: matrix }));

  const noRevision = await transport.saveLobbySections({ matrix: matrix });
  assert.equal(noRevision.ok, false);
  assert.equal(noRevision.error.code, 'invalid-argument');
});

test('транспорт: конфликт ревизий приходит с кодом 409, а не теряется', async () => {
  const { transport } = makeTransport(() => Promise.reject({
    status: 409, serverCode: 'revision-conflict', retryable: false
  }));
  const result = await transport.saveLobbySections({
    revision: 2, matrix: { admin: { games: true } }
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.status, 409);
  assert.equal(result.error.code, 'revision-conflict');
});

// ---------- экран админки ----------

function makeSettings(overrides) {
  const opts = overrides || {};
  const mount = new FakeElement('div');
  const calls = { confirm: [], save: [], changed: 0 };
  const transport = {
    readLobbySectionsAdmin: () => Promise.resolve(opts.admin || {
      ok: true, revision: 7, matrix: opts.matrix || settingsApi.defaultMatrix()
    }),
    saveLobbySections: input => {
      calls.save.push(input);
      return Promise.resolve(opts.saveResult || { ok: true, revision: 8 });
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
  return { settings, mount, calls };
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

test('изменение и подтверждение: текст простым языком, запрос с ревизией', async () => {
  const h = makeSettings();
  await h.settings.load();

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
  assert.equal(h.calls.save[0].matrix.master.games, false);
  assert.equal(h.settings.state().status, 'Настройки сохранены.');
  assert.equal(h.settings.state().revision, 8);
  assert.equal(h.calls.changed, 1, 'лобби просят обновиться');
});

test('без подтверждения запрос не уходит', async () => {
  const h = makeSettings({ agree: false });
  await h.settings.load();
  h.settings.toggle('lopater', 'settings');
  const result = await h.settings.submit();
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.equal(h.calls.save.length, 0);
});

test('409 от сервера — понятный текст «изменил другой администратор»', async () => {
  const h = makeSettings({ saveResult: { ok: false, error: { code: 'revision-conflict', status: 409 } } });
  await h.settings.load();
  h.settings.toggle('foreman', 'directories');
  const result = await h.settings.submit();
  assert.equal(result.ok, false);
  assert.equal(h.settings.state().error, 'Настройки изменил другой администратор, обновите страницу.');
  assert.match(h.mount.textContent, /Настройки изменил другой администратор, обновите страницу\./);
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
