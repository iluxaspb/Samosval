// Люди в смене в листе «Кто сейчас онлайн» (51-online.js) — решение владельца
// 01.12.2026: хозяин своей смены и администратор добавляют и убирают
// участников и передают хозяйство прямо здесь.
//
// Проверяем тот самый classic script, который уходит в сборку: файл грузится в
// vm без сети, DOM фейковый, команды — шпионы, которые записывают аргументы.
// Главное правило: экран ничего не решает сам — он показывает кнопки и
// передаёт действие наружу, а правила проверяет сервер.
//
// Запуск: node --test working-test/source/core/51-online-people.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = fileURLToPath(new URL('./', import.meta.url));
const file = here + '51-online.js';
const source = readFileSync(file, 'utf8');
const sandbox = { console, structuredClone };
vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: file });
const online = sandbox.WorkingTestOnline || {};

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
    this.value = '';
    this.title = '';
    this.type = '';
    this.classList = {
      _set: new Set(),
      add(name) { this._set.add(String(name)); },
      remove(name) { this._set.delete(String(name)); },
      contains(name) { return this._set.has(String(name)); }
    };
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

function byClass(root, name) {
  return findAll(root, node => String(node.className).split(/\s+/).includes(name));
}

function byAction(root, action) {
  return findAll(root, node => node.dataset && node.dataset.action === action);
}

function texts(root, className) {
  return byClass(root, className).map(node => node.textContent);
}

const NOW = new Date(2026, 11, 1, 14, 20, 0).getTime();

function overview(extra) {
  const shift = Object.assign({
    shiftId: 'shift_a', objectName: 'Сетевая ул.', shiftKind: 'day', workDate: '2026-12-01',
    online: 1, ownerUid: 'owner_1', ownerName: 'Иван П.',
    members: [
      { uid: 'owner_1', name: 'Иван П.', role: 'foreman', online: true, lastSeenAt: NOW },
      { uid: 'master_1', name: 'Пётр С.', role: 'master', online: false, lastSeenAt: NOW }
    ]
  }, extra || {});
  return { format: 'samosval-presence-overview', version: 1, readAt: NOW, shifts: [shift], outside: [] };
}

function tick() {
  return new Promise(resolve => setTimeout(resolve, 5));
}

function makeScreen(overrides) {
  const opts = overrides || {};
  const mount = new FakeElement('div');
  const calls = { add: [], remove: [], transfer: [], refreshes: 0 };
  const transport = {
    readPresenceOverview() {
      calls.refreshes += 1;
      const data = typeof opts.overview === 'function' ? opts.overview(calls.refreshes) : (opts.overview || overview());
      return Promise.resolve({ ok: true, overview: data });
    },
    presenceHeartbeat() { return Promise.resolve({ ok: true }); }
  };
  const screen = online.createOnlineScreen({
    doc: makeDoc(),
    mount,
    transport,
    now: () => NOW,
    online: () => true,
    setInterval: () => null,
    clearInterval: () => {},
    visibilityTarget: new FakeElement('div'),
    me: () => ({ uid: opts.uid || 'owner_1', role: opts.role || 'foreman', name: 'Я' }),
    candidates: () => Promise.resolve(opts.candidates || [
      { uid: 'master_1', name: 'Пётр С.', role: 'master' },
      { uid: 'lopater_1', name: 'Анна Л.', role: 'lopater' },
      { uid: 'admin_1', name: 'Админ', role: 'admin' },
      { uid: 'viewer_1', name: 'Наблюдатель', role: 'viewer' }
    ]),
    onAddMember: (shiftId, uid) => {
      calls.add.push({ shiftId, uid });
      return Promise.resolve(opts.addResult || { ok: true });
    },
    onRemoveMember: (shiftId, uid, person) => {
      calls.remove.push({ shiftId, uid, name: person && person.name });
      return Promise.resolve(opts.removeResult || { ok: true });
    },
    onTransferOwner: (shiftId, uid, person) => {
      calls.transfer.push({ shiftId, uid, name: person && person.name });
      return Promise.resolve(opts.transferResult || { ok: true });
    }
  });
  return { screen, mount, calls };
}

async function openScreen(harness) {
  harness.screen.open();
  await tick();
  return harness.mount;
}

// ---------- кто видит управление составом ----------

test('хозяин своей смены видит добавление и кнопки участника', async () => {
  const h = makeScreen({ uid: 'owner_1', role: 'foreman' });
  const mount = await openScreen(h);
  assert.equal(byAction(mount, 'toggle-add').length, 1, 'кнопка «+ Добавить человека»');
  assert.equal(byAction(mount, 'toggle-add')[0].textContent, '+ Добавить человека');
  // Раскрываем карточку участника — там «передать» и «убрать».
  const rows = byAction(mount, 'open-rights');
  assert.equal(rows.length, 2, 'обе строки смены раскрываются');
  await rows[1].dispatch('click');
  assert.equal(byAction(mount, 'transfer-owner').length, 1);
  assert.equal(byAction(mount, 'remove-member').length, 1);
});

test('у хозяина нет кнопок на своей же строке', async () => {
  const h = makeScreen({ uid: 'owner_1', role: 'foreman' });
  const mount = await openScreen(h);
  const rows = byAction(mount, 'open-rights');
  await rows[0].dispatch('click'); // строка хозяина
  assert.equal(byAction(mount, 'transfer-owner').length, 0, 'себе смену не передают');
  assert.equal(byAction(mount, 'remove-member').length, 0, 'хозяина из смены не убирают');
});

test('администратор управляет составом в любой смене', async () => {
  const h = makeScreen({ uid: 'admin_1', role: 'admin' });
  const mount = await openScreen(h);
  assert.equal(byAction(mount, 'toggle-add').length, 1);
});

test('мастер в чужой смене не видит управления составом', async () => {
  const h = makeScreen({ uid: 'master_1', role: 'master' });
  const mount = await openScreen(h);
  assert.equal(byAction(mount, 'toggle-add').length, 0);
  assert.equal(byAction(mount, 'open-rights').length, 0);
});

// ---------- добавление ----------

test('добавление: в списке только подходящие люди, команда уходит одна', async () => {
  const h = makeScreen({ uid: 'owner_1', role: 'foreman' });
  const mount = await openScreen(h);
  await byAction(mount, 'toggle-add')[0].dispatch('click');
  await tick();

  const select = byClass(mount, 'online-select')[0];
  assert.ok(select, 'появился выбор человека');
  const options = select.children.map(node => node.textContent);
  assert.deepEqual(options, ['Выберите человека…', 'Анна Л. · Лопатер'],
    'уже в смене — не предлагаются, админ и наблюдатель — тоже');

  select.value = 'lopater_1';
  await byAction(mount, 'add-member-confirm')[0].dispatch('click');
  await tick();

  assert.deepEqual(h.calls.add, [{ shiftId: 'shift_a', uid: 'lopater_1' }]);
  assert.equal(h.calls.refreshes >= 2, true, 'после добавления список перечитан');
  assert.equal(byAction(mount, 'toggle-add').length, 1, 'панель добавления закрылась');
});

test('добавление без выбора: команда не уходит, человек видит подсказку', async () => {
  const h = makeScreen({ uid: 'owner_1', role: 'foreman' });
  const mount = await openScreen(h);
  await byAction(mount, 'toggle-add')[0].dispatch('click');
  await tick();
  await byAction(mount, 'add-member-confirm')[0].dispatch('click');
  await tick();
  assert.equal(h.calls.add.length, 0);
  assert.deepEqual(texts(mount, 'online-error-text'), ['Выберите человека из списка.']);
});

test('ошибка сервера при добавлении: красная строка с русским текстом', async () => {
  const h = makeScreen({
    uid: 'owner_1', role: 'foreman',
    addResult: { ok: false, code: 'member-not-eligible', message: 'Эту учётную запись нельзя добавить в смену: она неактивна или удалена.' }
  });
  const mount = await openScreen(h);
  await byAction(mount, 'toggle-add')[0].dispatch('click');
  await tick();
  const select = byClass(mount, 'online-select')[0];
  select.value = 'lopater_1';
  await byAction(mount, 'add-member-confirm')[0].dispatch('click');
  await tick();
  assert.deepEqual(texts(mount, 'online-error-text'),
    ['Эту учётную запись нельзя добавить в смену: она неактивна или удалена.']);
});

// ---------- убрать и передать ----------

test('убрать из смены: отмена в окне — команда не уходит и ошибки нет', async () => {
  const h = makeScreen({ uid: 'owner_1', role: 'foreman', removeResult: { ok: false, cancelled: true } });
  const mount = await openScreen(h);
  await byAction(mount, 'open-rights')[1].dispatch('click');
  await byAction(mount, 'remove-member')[0].dispatch('click');
  await tick();
  assert.equal(h.calls.remove.length, 1, 'окно подтверждения спросило снаружи');
  assert.equal(h.calls.remove[0].uid, 'master_1');
  assert.deepEqual(texts(mount, 'online-error-text'), [], 'отмена — не ошибка');
});

test('передать смену: уходит ровно одна команда с выбранным человеком', async () => {
  const h = makeScreen({ uid: 'owner_1', role: 'foreman' });
  const mount = await openScreen(h);
  await byAction(mount, 'open-rights')[1].dispatch('click');
  await byAction(mount, 'transfer-owner')[0].dispatch('click');
  await tick();
  assert.deepEqual(h.calls.transfer, [{ shiftId: 'shift_a', uid: 'master_1', name: 'Пётр С.' }]);
  assert.equal(h.calls.refreshes >= 2, true, 'после передачи список перечитан');
});

test('ошибка передачи: красная строка, список остаётся на месте', async () => {
  const h = makeScreen({
    uid: 'owner_1', role: 'foreman',
    transferResult: { ok: false, code: 'not-shift-owner', message: 'Передать смену может только её хозяин.' }
  });
  const mount = await openScreen(h);
  await byAction(mount, 'open-rights')[1].dispatch('click');
  await byAction(mount, 'transfer-owner')[0].dispatch('click');
  await tick();
  assert.deepEqual(texts(mount, 'online-error-text'), ['Передать смену может только её хозяин.']);
  assert.equal(byAction(mount, 'open-rights').length, 2, 'люди не пропали из листа');
});
