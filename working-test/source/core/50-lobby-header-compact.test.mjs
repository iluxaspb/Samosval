// Компактная шапка (решение владельца 01.12.2026): прежняя занимала 203 px
// из 852 и съедала полстраницы. Вторая строка шапки теперь несёт не длинные
// подписи, а значки 26×26 с aria-label/title, поэтому проверяем именно их.
//
// Файл грузит тот же classic script, что уходит в сборку (50-lobby.js), в vm
// без сети и с фейковым DOM — так же, как 50-lobby.test.mjs.
//
// Запуск: node --test working-test/source/core/50-lobby-header-compact.test.mjs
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

const DAY = {
  shiftId: 'shift_a', state: 'active', objectId: 'object_1', objectName: 'Сетевая ул.',
  workDate: '2026-12-01', shiftType: 'day', ownerName: 'Пётр', ownerUid: 'u_owner',
  memberCount: 4, joinState: 'member'
};

function makeHarness(overrides) {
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
      command: () => Promise.resolve({ ok: true, result: {} }),
      listShifts: () => Promise.resolve({ ok: true, items: [DAY] })
    },
    now: () => 1700000000000,
    online: () => true,
    currentUser: () => opts.user || { uid: 'u_owner', displayName: 'Пётр', role: 'foreman' },
    activeShiftId: opts.activeShiftId === undefined ? undefined : () => opts.activeShiftId
  });
  return { lobby, mount, headerMount, returnMount };
}

test('шапка рисует ровно два значка с aria-label, без длинных подписей', () => {
  const h = makeHarness({ activeShiftId: 'shift_a' });
  h.lobby.setShifts([DAY]);
  h.lobby.renderHeader();
  const icons = byClass(h.headerMount, 'hdr-icon');
  assert.equal(icons.length, 2, 'две кнопки-значка: смена и онлайн');
  assert.deepEqual(
    icons.map(node => node.getAttribute('aria-label')),
    ['Сменить смену', 'Кто онлайн']
  );
  assert.deepEqual(
    icons.map(node => node.title),
    ['Сменить смену', 'Кто онлайн'],
    'title нужен для подсказки на телефоне'
  );
  assert.deepEqual(icons.map(node => node.textContent), ['🔄', '👥']);
  const text = h.headerMount.textContent;
  assert.equal(/Сменить смену|Кто онлайн/.test(text), false, 'длинных подписей в шапке нет');
  assert.equal(byClass(h.headerMount, 'lobby-header-indicator').length, 0,
    'объект и дата уже в первой строке — отдельный индикатор не нужен');
});test('счётчик заявок — число в бейдже и скрыт при нуле', () => {
  const h = makeHarness({ activeShiftId: 'shift_a' });
  h.lobby.setShifts([DAY]);
  h.lobby.setIncoming([
    { uid: 'u2', displayName: 'Иван', targetRole: 'foreman', shiftId: 'shift_a', shift: DAY, canDecide: true },
    { uid: 'u3', displayName: 'Сергей', targetRole: 'foreman', shiftId: 'shift_a', shift: DAY, canDecide: true }
  ]);
  h.lobby.renderHeader();
  const badge = byClass(h.headerMount, 'lobby-header-badge');
  assert.equal(badge.length, 1);
  assert.equal(badge[0].textContent, '2');
  assert.equal(badge[0].getAttribute('aria-label'), 'Заявок: 2');

  h.lobby.setIncoming([]);
  h.lobby.renderHeader();
  assert.equal(byClass(h.headerMount, 'lobby-header-badge').length, 0, 'при нуле бейджа нет');
});

test('«←» в шапке скрыт при активной смене и виден без неё', () => {
  const h = makeHarness({ activeShiftId: 'shift_a' });
  h.lobby.setShifts([DAY]);
  h.lobby.browseAway();
  h.lobby.renderReturnButton();
  assert.equal(h.returnMount.hidden, true, 'в смене возврат в лобби не нужен');

  const free = makeHarness({ activeShiftId: null });
  free.lobby.setShifts([DAY]);
  // Человек ушёл в раздел без смены — приветственный экран скрыт, «←» нужна.
  free.lobby.browseAway();
  free.lobby.renderReturnButton();
  assert.equal(free.returnMount.hidden, false, 'без смены возврат в лобби виден');
});

test('в исходниках стилей шапка ровно в две строки 46 + 28 px', () => {
  const css = readFileSync(here + '../styles/style-04.css', 'utf8');
  assert.match(css, /\.top-row\s*\{[^}]*height:\s*46px/);
  assert.match(css, /\.hdr-stats-row\s*\{[^}]*height:\s*28px/);
  assert.equal(/\.stats-bar-compact\s*\{/.test(css), false, 'старая растягивающая полоса убрана');
  assert.equal(/\.header-main-row\s*\{/.test(css), false, 'старая строка шапки убрана');
});
