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
  // Мини-поиск по классу: лобби ищет старый бейдж заявок у значка связи.
  querySelector(selector) {
    const name = String(selector || '').replace(/^\./, '');
    let found = null;
    walk(this, node => {
      if (found || node === this) return;
      if (hasClass(node, name)) found = node;
    });
    return found;
  }
}

function makeDoc() {
  // Урезанный документ: лобби ищет только значок связи, остальное ему не
  // нужно. Так проверка не зависит от настоящего shell.html.
  const nodes = { hdrConnBtn: new FakeElement('button') };
  return {
    createElement: tag => new FakeElement(tag),
    getElementById: id => nodes[id] || null,
    body: { classList: { toggle() {} } },
    documentElement: { style: { setProperty() {} } },
    nodes
  };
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
  const doc = makeDoc();
  const lobby = lobbyApi.createLobby({
    doc,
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
  return { lobby, mount, headerMount, returnMount, doc };
}

test('шапка больше не рисует значки смены и онлайна', () => {
  // Решение владельца 01.12.2026: «Сменить смену» и «Выйти в лобби» ушли в
  // меню аккаунта, «Кто онлайн» слилось со значком связи в первой строке.
  const h = makeHarness({ activeShiftId: 'shift_a' });
  h.lobby.setShifts([DAY]);
  h.lobby.renderHeader();
  assert.equal(byClass(h.headerMount, 'hdr-icon').length, 0, 'значков смены и онлайна в шапке нет');
  assert.equal(h.headerMount.children.length, 0);
  assert.equal(h.headerMount.hidden, true, 'прежняя полоса шапки скрыта');
});

test('счётчик заявок ставится на объединённый значок связи', () => {
  const h = makeHarness({ activeShiftId: 'shift_a' });
  h.lobby.setShifts([DAY]);
  h.lobby.setIncoming([
    { uid: 'u2', displayName: 'Иван', targetRole: 'foreman', shiftId: 'shift_a', shift: DAY, canDecide: true },
    { uid: 'u3', displayName: 'Сергей', targetRole: 'foreman', shiftId: 'shift_a', shift: DAY, canDecide: true }
  ]);
  h.lobby.renderHeader();
  const conn = h.doc.nodes.hdrConnBtn;
  const badge = byClass(conn, 'lobby-header-badge');
  assert.equal(badge.length, 1);
  assert.equal(badge[0].textContent, '2');
  assert.equal(badge[0].getAttribute('aria-label'), 'Заявок: 2');

  h.lobby.setIncoming([]);
  h.lobby.renderHeader();
  assert.equal(byClass(conn, 'lobby-header-badge').length, 0, 'при нуле бейджа нет');
});

test('«← Лобби» больше нет кнопкой в шапке', () => {
  // Возврат в лобби живёт в меню аккаунта. Узел шапки не трогаем: он остался
  // в разметке ради совместимости, но всегда скрыт.
  const h = makeHarness({ activeShiftId: null });
  h.lobby.setShifts([DAY]);
  h.lobby.browseAway();
  h.lobby.renderReturnButton();
  assert.equal(h.returnMount.hidden, true, 'узел всегда скрыт');
});

test('в исходниках стилей нулевая строка 16 px и две по 28 px', () => {
  const css = readFileSync(here + '../styles/style-04.css', 'utf8');
  assert.match(css, /\.hdr-status-row\s*\{[^}]*height:\s*16px/, 'нулевая строка 16 px');
  assert.match(css, /\.top-row\s*\{[^}]*height:\s*28px/);
  assert.match(css, /\.hdr-line-row\s*\{[^}]*height:\s*28px/);
  assert.equal(/\.hdr-actions-row\s*\{/.test(css), false, 'прежней второй строки нет');
  assert.equal(/\.stats-bar-compact\s*\{/.test(css), false, 'старая растягивающая полоса убрана');
  assert.equal(/\.header-main-row\s*\{/.test(css), false, 'старая строка шапки убрана');
  assert.equal(/\.hdr-stats-row\s*\{/.test(css), false, 'прежняя вторая строка убрана');
});

test('«Выйти с линии» доступен хозяину смены, старшему прорабу и админу', () => {
  const owner = makeHarness({ activeShiftId: 'shift_a' });
  owner.lobby.setShifts([DAY]);
  assert.equal(owner.lobby.canLeaveShift(), true, 'хозяин смены выходит сам');

  const other = makeHarness({
    activeShiftId: 'shift_a',
    user: { uid: 'u_other', displayName: 'Иван', role: 'master' }
  });
  other.lobby.setShifts([DAY]);
  assert.equal(other.lobby.canLeaveShift(), false, 'обычный участник выйти не может');

  const senior = makeHarness({
    activeShiftId: 'shift_a',
    user: { uid: 'u_sr', displayName: 'Сергей', role: 'senior_foreman' }
  });
  senior.lobby.setShifts([DAY]);
  assert.equal(senior.lobby.canLeaveShift(), true);

  const none = makeHarness({ activeShiftId: null });
  none.lobby.setShifts([DAY]);
  assert.equal(none.lobby.canLeaveShift(), false, 'без активной смены выходить неоткуда');
});
