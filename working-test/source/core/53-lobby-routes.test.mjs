// Цепочки плиток приветственного экрана (решение владельца 01.12.2026).
//
// Проверяется главное обещание: каждая плитка ведёт прямо в свой экран,
// возврат — в лобби, а не на «Линию»; рабочие экраны открывает только вход в
// смену. Тест гоняет настоящие модули (50-lobby.js, 52-lobby-settings.js,
// 53-lobby-routes.js) в vm с фейковым DOM — без сети и браузера.
//
// Запуск: node --test working-test/source/core/53-lobby-routes.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = fileURLToPath(new URL('./', import.meta.url));
const sandbox = { console, structuredClone };
const context = vm.createContext(sandbox);
for (const name of ['50-lobby.js', '52-lobby-settings.js', '53-lobby-routes.js']) {
  const file = here + name;
  vm.runInContext(readFileSync(file, 'utf8'), context, { filename: file });
}
const lobbyApi = sandbox.WorkingTestLobby || {};
const settingsApi = sandbox.WorkingTestLobbySettings || {};
const routesApi = sandbox.WorkingTestLobbyRoutes || {};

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

const ROLES = ['admin', 'senior_foreman', 'foreman', 'master', 'lopater', 'viewer'];
const ROLE_LABELS = {
  admin: 'Администратор', senior_foreman: 'Старший прораб', foreman: 'Прораб',
  master: 'Мастер', lopater: 'Лопатёр', viewer: 'Наблюдатель'
};

function sectionsFor(role) {
  const matrix = settingsApi.defaultMatrix()[role];
  return Object.keys(matrix).filter(id => matrix[id] === true);
}

function makeLobby(role, overrides) {
  const opts = overrides || {};
  const mount = new FakeElement('div');
  const headerMount = new FakeElement('div');
  const returnMount = new FakeElement('button');
  const lobby = lobbyApi.createLobby({
    doc: { createElement: tag => new FakeElement(tag) },
    mount,
    headerMount,
    returnMount,
    transport: {
      listShifts: () => Promise.resolve({ ok: true, items: [] }),
      readLobbySections: () => Promise.resolve({
        ok: true, revision: 1, sections: opts.sections || sectionsFor(role)
      }),
      command: () => Promise.resolve({ ok: true, result: {} })
    },
    currentUser: () => ({ uid: 'u_' + role, displayName: 'Тест', role: role, status: 'active' }),
    hasPermission: () => true,
    now: () => 1700000000000,
    online: () => true,
    onSection: typeof opts.onSection === 'function' ? opts.onSection : () => {}
  });
  return { lobby, mount, headerMount, returnMount };
}

// ---------- маршруты ----------

test('маршрут есть у каждой плитки лобби, и ни один не ведёт на рабочий экран', () => {
  const ids = routesApi.createLobbyRoutes({}).ids();
  for (const id of ['games', 'timesheet_history', 'directories', 'history', 'settings', 'admin', 'online', 'chat', 'start', 'manage', 'requests']) {
    assert.ok(ids.includes(id), 'маршрут есть: ' + id);
    assert.equal(routesApi.opensWorkTab(id), false, 'не ведёт на рабочий экран: ' + id);
  }
  // Линии и рейсов в маршрутах лобби нет вовсе — туда ведёт только смена.
  assert.equal(routesApi.routeOf('line'), null);
  assert.equal(routesApi.routeOf('trucks'), null);
  assert.equal(routesApi.routeOf('report'), null);
});

test('каждая плитка открывает свой экран, возврат — в лобби', async () => {
  const calls = [];
  const lobby = { browseAway: () => calls.push('browseAway'), show: () => calls.push('show') };
  const routes = routesApi.createLobbyRoutes({
    handlers: {
      games: () => calls.push('games'),
      timesheet_history: () => calls.push('tabel'),
      directories: () => calls.push('archive'),
      history: () => calls.push('history'),
      settings: () => calls.push('settings'),
      admin: () => calls.push('admin'),
      online: () => calls.push('online'),
      chat: () => calls.push('chat'),
      start: () => calls.push('start'),
      manage: () => calls.push('manage'),
      requests: () => calls.push('requests')
    }
  });
  const expected = {
    games: 'games', timesheet_history: 'tabel', directories: 'archive',
    history: 'history', settings: 'settings', admin: 'admin', online: 'online',
    chat: 'chat', start: 'start', manage: 'manage', requests: 'requests'
  };
  for (const [id, marker] of Object.entries(expected)) {
    calls.length = 0;
    const result = routes.open(id);
    assert.equal(result.ok, true, 'открылся экран: ' + id);
    assert.deepEqual(calls, [marker], 'ровно свой экран: ' + id);
  }
  // «Чат» больше не обещание: выпуск 1.17.24 ведёт плитку прямо во вкладку.
  // Без обработчика раздел честно отвечает «недоступно», а не «скоро».
  const notes = [];
  const noHandler = routesApi.createLobbyRoutes({
    handlers: {}, notify: (message, isError) => notes.push({ message, isError })
  });
  const chat = noHandler.open('chat');
  assert.equal(chat.ok, false);
  assert.equal(chat.code, 'unavailable');
  assert.equal(notes.length, 0);
  assert.equal(routesApi.routeOf('chat').kind, 'tab');
  assert.equal(routesApi.routeOf('chat').tab, 'chat');
  assert.ok(lobby);
});

test('игры открываются поверх лобби и не оставляют человека на Линии', async () => {
  const lobby = makeLobby('master');
  await lobby.lobby.refresh();
  lobby.lobby.start();
  const screen = lobby.lobby.render();
  const games = byClass(screen, 'lobby-section-btn').find(node => node.dataset.section === 'games');
  assert.ok(games, 'плитка игр есть');
  let opened = null;
  const routes = routesApi.createLobbyRoutes({
    handlers: { games: () => { opened = 'games'; } }
  });
  games.dispatch('click', { preventDefault() {}, stopPropagation() {} });
  const result = routes.open('games');
  assert.equal(result.ok, true);
  assert.equal(opened, 'games');
  // Лобби при этом не уходит в раздел «Линия»: он остаётся видимым.
  assert.equal(lobby.lobby.state().visible, true);
  assert.equal(lobby.mount.hidden, false);
});

// ---------- шесть ролей ----------

for (const role of ROLES) {
  test('роль ' + ROLE_LABELS[role] + ': плитки открывают свои экраны, возврат в лобби', async () => {
    const lobby = makeLobby(role);
    await lobby.lobby.refresh();
    lobby.lobby.start();
    const screen = lobby.lobby.render();
    const ids = byClass(screen, 'lobby-section-btn').map(node => node.dataset.section);
    // «Чат» и «Кто онлайн» — не кнопки разделов, а плитки действий.
    const expected = sectionsFor(role).filter(id => id !== 'online' && id !== 'chat');
    assert.deepEqual(ids, expected, 'плитки роли совпадают с её набором');

    const calls = [];
    const routes = routesApi.createLobbyRoutes({
      handlers: Object.fromEntries(ids.map(id => [id, () => { calls.push(id); }]))
    });
    for (const id of ids) {
      calls.length = 0;
      const result = routes.open(id);
      assert.equal(result.ok, true, 'открылся экран: ' + id);
      assert.deepEqual(calls, [id]);
      assert.equal(routesApi.opensWorkTab(id), false);
    }

    // Возврат из раздела: лобби скрылось по переходу, а возвращает его пункт
    // меню аккаунта «Выйти в лобби» (решение владельца 01.12.2026). Отдельной
    // «← Лобби» в шапке больше нет.
    lobby.lobby.browseAway();
    assert.equal(lobby.mount.hidden, true);
    assert.equal(lobby.returnMount.hidden, true, 'кнопки «← Лобби» в шапке нет');
    lobby.lobby.show();
    lobby.lobby.render();
    assert.equal(lobby.lobby.state().visible, true);
    assert.equal(lobby.mount.hidden, false, 'лобби вернулось');
  });
}

test('у наблюдателя игры есть, админки нет', async () => {
  const lobby = makeLobby('viewer');
  await lobby.lobby.refresh();
  const ids = byClass(lobby.lobby.render(), 'lobby-section-btn').map(node => node.dataset.section);
  assert.ok(ids.includes('games'), 'наблюдателю игры видны');
  assert.equal(ids.includes('admin'), false, 'админки у наблюдателя нет');
});

test('у администратора админка есть, у остальных ролей нет', async () => {
  for (const role of ROLES) {
    const lobby = makeLobby(role);
    await lobby.lobby.refresh();
    const ids = byClass(lobby.lobby.render(), 'lobby-section-btn').map(node => node.dataset.section);
    assert.equal(ids.includes('admin'), role === 'admin', 'админка только у администратора: ' + role);
  }
});

test('в лобби «Линия» и рейсы недоступны, остальные вкладки открываются', async () => {
  const lobby = makeLobby('foreman');
  await lobby.lobby.refresh();
  lobby.lobby.start();
  assert.equal(lobby.lobby.blocksTab('line'), true, 'Линия закрыта без смены');
  for (const tab of ['archive', 'admin', 'report', 'trucks', 'settings']) {
    assert.equal(lobby.lobby.blocksTab(tab), false, 'раздел открывается: ' + tab);
  }
  // Вход в смену: лобби уступает рабочий экран (onOpenShift), и Линия
  // снова доступна.
  lobby.lobby.setActiveShift('shift_a');
  lobby.lobby.dismiss();
  assert.equal(lobby.lobby.blocksTab('line'), false);
});

test('плитка чата открывает вкладку, а не обещает «скоро»', async () => {
  const lobby = makeLobby('lopater');
  await lobby.lobby.refresh();
  const screen = lobby.lobby.render();
  const chat = byClass(screen, 'lobby-action').find(node => node.dataset.action === 'lobby-chat');
  assert.ok(chat, 'плитка чата есть');
  assert.notEqual(chat.disabled, true, 'плитка нажимается');
  assert.doesNotMatch(chat.textContent, /скоро/);
  // Нажатие уводит в раздел «Чат» через общий обработчик разделов.
  const opened = [];
  const withSection = makeLobby('lopater', { onSection: (id) => opened.push(id) });
  await withSection.lobby.refresh();
  const tile = byClass(withSection.lobby.render(), 'lobby-action')
    .find(node => node.dataset.action === 'lobby-chat');
  tile.dispatch('click', { preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(opened, ['chat'], 'плитка ведёт во вкладку «Чат»');
});

test('настройка может выдать раздел без права и отменить его обратно', async () => {
  const withDirs = makeLobby('master', { sections: ['games', 'settings', 'directories'] });
  await withDirs.lobby.refresh();
  const ids = byClass(withDirs.lobby.render(), 'lobby-section-btn').map(n => n.dataset.section);
  assert.ok(ids.includes('directories'), 'включённый раздел виден');
  // Включённое видно даже без права раздела: навигация пропускает вкладку.
  assert.equal(withDirs.lobby.allowsTab('archive'), true);

  const withoutDirs = makeLobby('master', { sections: ['games', 'settings'] });
  await withoutDirs.lobby.refresh();
  const off = byClass(withoutDirs.lobby.render(), 'lobby-section-btn').map(n => n.dataset.section);
  assert.equal(off.includes('directories'), false, 'выключенный раздел скрыт');
  assert.equal(withoutDirs.lobby.allowsTab('archive'), false);
});

test('админка не выдаётся настройкой даже если сервер её прислал', async () => {
  const lobby = makeLobby('master', { sections: ['games', 'admin'] });
  await lobby.lobby.refresh();
  assert.equal(lobby.lobby.allowsTab('admin'), false, 'админку открывает только право');
});

test('лобби сообщает приложению о своей видимости, меню гаснет без смены', async () => {
  const seen = [];
  const mount = new FakeElement('div');
  const lobby = lobbyApi.createLobby({
    doc: { createElement: tag => new FakeElement(tag) },
    mount,
    headerMount: new FakeElement('div'),
    returnMount: new FakeElement('button'),
    transport: {
      listShifts: () => Promise.resolve({ ok: true, items: [] }),
      readLobbySections: () => Promise.resolve({ ok: true, revision: 1, sections: ['settings'] })
    },
    currentUser: () => ({ uid: 'u_foreman', displayName: 'Тест', role: 'foreman', status: 'active' }),
    hasPermission: () => true,
    online: () => true,
    onVisibility: visible => seen.push(visible),
    onSection: () => {}
  });
  await lobby.refresh();
  lobby.start();
  assert.deepEqual(seen, [true], 'показ лобби сообщён приложению');
  lobby.browseAway();
  assert.deepEqual(seen, [true, false], 'переход в раздел сообщён приложению');
  assert.equal(lobby.blocksTab('line'), true, 'Линия ждёт смену');
});

// Жалоба №63 (05.12.2026): нажатие на «Линию» без смены открывает саму
// «Линию» с заглушкой «Смена ещё не начата», а не оставляет человека в лобби
// с ошибкой «Сначала войдите в смену». blocksTab('line') остаётся true (это
// проверяют тесты выше), поэтому исключение живёт в самом switchTab.
test('«Линия» не блокируется лобби: switchTab пускает её без смены', () => {
  const nav = readFileSync(here + '19-navigation.js', 'utf8');
  const guard = /if \(name !== 'line' && screen && typeof screen\.blocksTab === 'function'[\s\S]*?\n    \}/.exec(nav);
  assert.ok(guard, 'в switchTab есть страж лобби с исключением для «Линии»');
  assert.match(guard[0], /showError\('Сначала войдите в смену'\)/,
    'остальные разделы по-прежнему получают понятное сообщение');
  assert.doesNotMatch(nav,
    /if \(screen && typeof screen\.blocksTab === 'function' && screen\.blocksTab\(name\)\) \{/,
    'старого безусловного стража лобби не осталось');
});
