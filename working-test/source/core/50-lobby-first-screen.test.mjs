// Лобби — первый экран после входа (дефект выпуска 1.11.0, решения владельца
// 01.12.2026): проверяем видимость для всех ролей, действия по существующим
// правам, красный экран статуса аккаунта и возврат «← Лобби».
//
// Файл грузит тот же classic script, что уходит в сборку (50-lobby.js), в vm
// без сети и с фейковым DOM.
//
// Запуск: node --test working-test/source/core/50-lobby-first-screen.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = fileURLToPath(new URL('./', import.meta.url));
const file = here + '50-lobby.js';
const source = readFileSync(file, 'utf8');
const sandbox = { console, structuredClone };
const context = vm.createContext(sandbox);
vm.runInContext(source, context, { filename: file });
const lobbyApi = sandbox.WorkingTestLobby || {};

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

function byAction(root, action) {
  return findAll(root, node => node.dataset && node.dataset.action === action);
}

function actionIds(root) {
  return byClass(root, 'lobby-action').map(node => String(node.dataset.action || '').replace('lobby-', ''));
}

const DAY = {
  shiftId: 'shift_a', state: 'active', objectName: 'Сетевая ул.', workDate: '2026-12-01',
  shiftType: 'day', ownerName: 'Пётр', ownerUid: 'u_owner', memberCount: 2, joinState: 'can-request'
};

const ROLES = ['admin', 'senior_foreman', 'foreman', 'master', 'lopater', 'viewer'];

function makeHarness(overrides) {
  const opts = overrides || {};
  const calls = { start: 0, manage: 0, requests: 0, online: 0, section: [] };
  const mount = new FakeElement('div');
  const headerMount = new FakeElement('div');
  const returnMount = new FakeElement('button');
  const rights = opts.rights || {};
  const lobby = lobbyApi.createLobby({
    doc: makeDoc(),
    mount,
    headerMount,
    returnMount,
    transport: {
      listShifts: () => Promise.resolve({ ok: true, items: opts.items || [DAY] }),
      command: () => Promise.resolve({ ok: true, result: {} })
    },
    currentUser: () => opts.user || { uid: 'u_me', displayName: 'Иван', role: 'foreman', status: 'active' },
    activeShiftId: typeof opts.activeShiftId === 'function' ? opts.activeShiftId : undefined,
    hasPermission: action => rights[action] === true,
    now: () => 1700000000000,
    online: () => true,
    onStartShift: () => { calls.start += 1; },
    onManageShifts: () => { calls.manage += 1; },
    onRequests: () => { calls.requests += 1; },
    onOnline: () => { calls.online += 1; },
    canChat: typeof opts.canChat === 'function' ? opts.canChat : undefined,
    onOpenShift: typeof opts.onOpenShift === 'function' ? opts.onOpenShift : undefined,
    onSection: id => calls.section.push(id)
  });
  return { lobby, mount, headerMount, returnMount, calls, rights };
}

// ---------- лобби как первый экран ----------

for (const role of ROLES) {
  test('вход в приложение: роль ' + role + ' видит лобби', () => {
    const h = makeHarness({ user: { uid: 'u_' + role, displayName: 'Тест', role: role, status: 'active' } });
    h.lobby.start();
    h.lobby.setShifts([DAY]);
    assert.equal(h.lobby.state().visible, true, 'лобби открыто после первого списка смен');
    assert.equal(h.mount.hidden, false);
    assert.equal(byClass(h.mount, 'lobby-hello').length, 1, 'содержимое лобби нарисовано');
  });
}

test('участник смены после обновления страницы остаётся на рабочем экране', () => {
  const opened = [];
  const h = makeHarness({
    user: { uid: 'u_me', displayName: 'Иван', role: 'master', status: 'active' },
    onOpenShift: row => opened.push(row.shiftId)
  });
  h.lobby.start();
  h.lobby.setShifts([Object.assign({}, DAY, { joinState: 'member' })]);
  assert.equal(h.lobby.state().visible, false, 'лобби не всплывает поверх рабочей смены');
  assert.equal(h.mount.hidden, true);
  assert.deepEqual(opened, ['shift_a'], 'открывается смена, в которой человек состоит');
});

test('хозяин своей смены после обновления страницы тоже остаётся на рабочем экране', () => {
  const opened = [];
  const h = makeHarness({
    user: { uid: 'u_owner', displayName: 'Пётр', role: 'master', status: 'active' },
    onOpenShift: row => opened.push(row.shiftId)
  });
  h.lobby.start();
  h.lobby.setShifts([Object.assign({}, DAY, { joinState: 'member', ownerUid: 'u_owner' })]);
  assert.equal(h.lobby.state().visible, false);
  assert.deepEqual(opened, ['shift_a']);
});

test('человек без смены видит приветственный экран и после обновления', () => {
  const h = makeHarness({
    user: { uid: 'u_me', displayName: 'Иван', role: 'foreman', status: 'active' }
  });
  h.lobby.start();
  h.lobby.setShifts([DAY]);
  assert.equal(h.lobby.state().visible, true);
});

test('вход в смену скрывает лобби, следующий опрос не возвращает его', () => {
  let active = null;
  const h = makeHarness({
    user: { uid: 'u_me', displayName: 'Иван', role: 'foreman', status: 'active' },
    activeShiftId: () => active
  });
  h.lobby.start();
  h.lobby.setShifts([DAY]);
  assert.equal(h.mount.hidden, false);
  active = 'shift_a';
  h.lobby.dismiss();
  assert.equal(h.mount.hidden, true);
  h.lobby.setShifts([Object.assign({}, DAY, { joinState: 'member' })]);
  assert.equal(h.mount.hidden, true, 'после входа в смену лобби не всплывает само');
});

test('смена закрылась — приветственный экран возвращается сам', () => {
  let active = 'shift_a';
  const h = makeHarness({
    user: { uid: 'u_me', displayName: 'Иван', role: 'foreman', status: 'active' },
    activeShiftId: () => active
  });
  h.lobby.start();
  h.lobby.setShifts([Object.assign({}, DAY, { joinState: 'member' })]);
  h.lobby.dismiss();
  assert.equal(h.mount.hidden, true);
  // Смену закрыли: следующий ответ списка возвращает лобби.
  active = null;
  h.lobby.setShifts([DAY]);
  assert.equal(h.mount.hidden, false);
});

test('раздел без смены: фоновый опрос не возвращает лобби поверх раздела', () => {
  const h = makeHarness({ user: { uid: 'u_me', displayName: 'Иван', role: 'foreman', status: 'active' } });
  h.lobby.start();
  h.lobby.setShifts([DAY]);
  h.lobby.browseAway();
  assert.equal(h.lobby.state().visible, false);
  h.lobby.setShifts([DAY]);
  assert.equal(h.lobby.state().visible, false, 'лобби не всплывает поверх раздела');
});

test('«Сменить смену» снова показывает лобби', () => {
  const h = makeHarness({ user: { uid: 'u_me', displayName: 'Иван', role: 'foreman', status: 'active' } });
  h.lobby.start();
  h.lobby.setShifts([DAY]);
  h.lobby.hide();
  h.lobby.show();
  assert.equal(h.mount.hidden, false);
});

test('пока лобби открыто, Линия недоступна; после входа в смену — доступна', () => {
  let active = null;
  const h = makeHarness({
    user: { uid: 'u_me', displayName: 'Иван', role: 'foreman', status: 'active' },
    activeShiftId: () => active
  });
  h.lobby.start();
  h.lobby.setShifts([DAY]);
  assert.equal(h.lobby.blocksTab('line'), true);
  assert.equal(h.lobby.blocksTab('report'), false, 'остальные вкладки не блокируются');
  // Ушёл в раздел без смены: Линия всё равно не открывается.
  h.lobby.browseAway();
  assert.equal(h.lobby.blocksTab('line'), true, 'без смены Линия закрыта и из раздела');
  // Вошёл в смену — Линия доступна.
  active = 'shift_a';
  assert.equal(h.lobby.blocksTab('line'), false);
});

test('список смен не пришёл — лобби всё равно открывается с ошибкой', async () => {
  const mount = new FakeElement('div');
  const lobby = lobbyApi.createLobby({
    doc: makeDoc(),
    mount,
    transport: { listShifts: () => Promise.reject(new Error('нет сети')) },
    currentUser: () => ({ uid: 'u_me', displayName: 'Иван', role: 'foreman', status: 'active' }),
    online: () => true
  });
  lobby.start();
  const result = await lobby.refresh();
  assert.equal(result.ok, false);
  assert.equal(mount.hidden, false, 'вместо старого экрана показывается лобби');
  assert.equal(byClass(mount, 'lobby-error').length, 1);
});

// ---------- действия по правам ----------

test('админ видит все действия, чат — рабочая плитка раздела', () => {
  const h = makeHarness({
    user: { uid: 'u_admin', displayName: 'Админ', role: 'admin', status: 'active' },
    rights: { start_shift: true }
  });
  h.lobby.start();
  h.lobby.setShifts([DAY]);
  assert.equal(actionIds(h.mount).join(','), 'start,manage,online,chat');
  const chat = byAction(h.mount, 'lobby-chat');
  assert.equal(chat.length, 1);
  assert.notEqual(chat[0].disabled, true, 'чат нажимается');
  assert.equal(byClass(chat[0], 'lobby-action-note').length, 0, 'обещания «скоро» больше нет');
});

test('без права start_shift и без своей смены «Открыть смену» и «Мои смены» нет', () => {
  const h = makeHarness({
    user: { uid: 'u_lop', displayName: 'Лопатер', role: 'lopater', status: 'active' },
    rights: {}
  });
  h.lobby.start();
  h.lobby.setShifts([DAY]);
  assert.equal(actionIds(h.mount).join(','), 'online,chat');
});

test('право start_shift показывает «Открыть смену» и ведёт в существующий экран', async () => {
  const h = makeHarness({
    user: { uid: 'u_me', displayName: 'Иван', role: 'foreman', status: 'active' },
    rights: { start_shift: true }
  });
  h.lobby.start();
  h.lobby.setShifts([DAY]);
  const start = byAction(h.mount, 'lobby-start');
  assert.equal(start.length, 1);
  await start[0].dispatch('click');
  assert.equal(h.calls.start, 1, 'вызван тот же путь открытия смены, без дубля');
});

test('хозяин открытой смены видит «Мои смены», остальные — нет', () => {
  const owner = makeHarness({
    user: { uid: 'u_owner', displayName: 'Пётр', role: 'foreman', status: 'active' }
  });
  owner.lobby.start();
  owner.lobby.setShifts([DAY]);
  assert.equal(actionIds(owner.mount).includes('manage'), true);

  const other = makeHarness({
    user: { uid: 'u_other', displayName: 'Иван', role: 'foreman', status: 'active' }
  });
  other.lobby.start();
  other.lobby.setShifts([DAY]);
  assert.equal(actionIds(other.mount).includes('manage'), false);
});

test('старший прораб видит «Мои смены» без участия в смене', () => {
  const h = makeHarness({
    user: { uid: 'u_sr', displayName: 'Сергей', role: 'senior_foreman', status: 'active' }
  });
  h.lobby.start();
  h.lobby.setShifts([DAY]);
  assert.equal(actionIds(h.mount).includes('manage'), true);
  assert.equal(h.lobby.state().visible, true);
});

test('заявки: плитка с числом только у того, кто вправе решать', () => {
  const owner = makeHarness({
    user: { uid: 'u_owner', displayName: 'Пётр', role: 'foreman', status: 'active' }
  });
  owner.lobby.start();
  owner.lobby.setShifts([DAY]);
  owner.lobby.setIncoming([
    { uid: 'u_new', name: 'Анна', role: 'master', shiftId: 'shift_a', status: 'pending', canDecide: true }
  ]);
  owner.lobby.render();
  const tile = byAction(owner.mount, 'lobby-requests');
  assert.equal(tile.length, 1);
  assert.equal(byClass(tile[0], 'lobby-action-badge')[0].textContent, '1');

  const outsider = makeHarness({
    user: { uid: 'u_other', displayName: 'Иван', role: 'foreman', status: 'active' }
  });
  outsider.lobby.start();
  outsider.lobby.setShifts([DAY]);
  outsider.lobby.setIncoming([
    { uid: 'u_new', name: 'Анна', role: 'master', shiftId: 'shift_a', status: 'pending' }
  ]);
  outsider.lobby.render();
  assert.equal(byAction(outsider.mount, 'lobby-requests').length, 0);
});

test('«Кто онлайн» есть в блоке действий и открывает экран', async () => {
  const h = makeHarness({ user: { uid: 'u_me', displayName: 'Иван', role: 'master', status: 'active' } });
  h.lobby.start();
  h.lobby.setShifts([DAY]);
  const tile = byAction(h.mount, 'lobby-online');
  assert.equal(tile.length, 1);
  await tile[0].dispatch('click');
  assert.equal(h.calls.online, 1);
});

// ---------- статус аккаунта ----------

for (const status of ['pending', 'disabled']) {
  test('статус ' + status + ': только красный экран, без смен, игр и чата', () => {
    const h = makeHarness({
      user: { uid: 'u_me', displayName: 'Иван', role: 'foreman', status: status }
    });
    h.lobby.start();
    h.lobby.setShifts([DAY]);
    assert.equal(h.lobby.isBlocked(), true);
    assert.equal(h.mount.hidden, false, 'запрет показывается и без списка смен');
    assert.equal(byClass(h.mount, 'lobby-denied').length, 1);
    assert.equal(byClass(h.mount, 'lobby-denied-text')[0].textContent,
      'Доступ запрещён. Обратитесь к администратору.');
    assert.equal(byClass(h.mount, 'lobby-shifts').length, 0, 'списков смен нет');
    assert.equal(byClass(h.mount, 'lobby-actions').length, 0, 'действий и чата нет');
    assert.equal(byClass(h.mount, 'lobby-sections').length, 0, 'разделов нет');
  });
}

test('наблюдатель видит плитку чата и может читать ленту', () => {
  const h = makeHarness({ user: { uid: 'u_me', displayName: 'Иван', role: 'viewer', status: 'active' } });
  h.lobby.start();
  h.lobby.setShifts([DAY]);
  assert.equal(actionIds(h.mount).includes('chat'), true);
  assert.notEqual(byAction(h.mount, 'lobby-chat')[0].disabled, true,
    'право писать проверяет сама вкладка, а не плитка');
});

test('активный пользователь без права на чат: плитки чата нет', () => {
  const h = makeHarness({
    user: { uid: 'u_me', displayName: 'Иван', role: 'viewer', status: 'active' },
    canChat: () => false
  });
  h.lobby.start();
  h.lobby.setShifts([DAY]);
  assert.equal(actionIds(h.mount).includes('chat'), false);
  assert.equal(byAction(h.mount, 'lobby-chat').length, 0);
});

// ---------- Возврат в лобби ----------
// Решение владельца 01.12.2026: отдельной «← Лобби» в шапке больше нет —
// возврат в лобби живёт пунктом меню аккаунта. Узел шапки остался в разметке,
// но всегда скрыт. Жалоба №62 (05.12.2026): высоту шапки табелю больше не
// сообщаем — табель начинается с top:0 и сам закрывает шапку.

test('«← Лобби» больше не кнопка шапки: узел всегда скрыт', () => {
  const h = makeHarness({
    user: { uid: 'u_me', displayName: 'Иван', role: 'foreman', status: 'active' },
    activeShiftId: () => null
  });
  h.lobby.start();
  h.lobby.setShifts([DAY]);
  h.lobby.hide();
  assert.equal(h.returnMount.hidden, true, 'в разделе без смены кнопки шапки нет');
  assert.equal(h.lobby.renderReturnButton(), h.returnMount);
});

test('в активной смене «← Лобби» тоже скрыта: возврат — в меню аккаунта', () => {
  const h = makeHarness({
    user: { uid: 'u_me', displayName: 'Иван', role: 'foreman', status: 'active' },
    activeShiftId: () => 'shift_a'
  });
  h.lobby.start();
  h.lobby.setShifts([DAY]);
  h.lobby.hide();
  assert.equal(h.returnMount.hidden, true);
});


// Жалоба №62 (05.12.2026): «в табеле не должно быть верхней шапки». Раньше
// body.lobby-back-open сдвигал табель вниз под шапку приложения ради кнопки
// «← Лобби», которой нет с 01.12.2026. Теперь табель занимает экран с top:0.
test('табель не сдвигается под шапку приложения: правила lobby-back-open нет', () => {
  const style05 = readFileSync(new URL('../styles/style-05.css', import.meta.url), 'utf8');
  assert.doesNotMatch(style05, /body\.lobby-back-open\s+\.tn-app/,
    'правило сдвига табеля под шапку удалено');
  assert.doesNotMatch(source, /--lobby-back-top|lobby-back-open/,
    'модуль лобби больше не двигает табель и не пишет высоту шапки');
});
