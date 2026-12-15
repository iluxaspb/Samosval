// Открытие табеля из «Линии» (19-navigation.js): отмена выбора адреса в
// «Создать заявку» не должна гасить текущую вкладку и возвращать успех.
//
// Настоящий файл навигации грузится в vm, как в сборке. Модуль tabel-v2/entry.mjs
// заменён шпионом на границе динамического import: проверяется фактическое
// поведение openTabelV2 при ответе null (отмена), успешном открытии и ошибке.
//
// Запуск: node --test working-test/source/core/open-tabel-v2-cancel.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = fileURLToPath(new URL('./', import.meta.url));
const navigationFile = here + '19-navigation.js';

class FakeElement {
  constructor(tag, id = '') {
    this.tagName = String(tag).toUpperCase();
    this.id = id;
    this.children = [];
    this.parentNode = null;
    this.style = {};
    this.dataset = {};
    this.attrs = {};
    this.listeners = {};
    this._text = '';
    this.hidden = false;
    const classes = new Set();
    this.classList = {
      add: (...names) => names.forEach(name => classes.add(name)),
      remove: (...names) => names.forEach(name => classes.delete(name)),
      contains: name => classes.has(name),
      toggle: (name, on) => (on === false ? classes.delete(name) : classes.add(name))
    };
  }
  set className(value) { this.attrs.class = String(value); }
  get className() { return this.attrs.class || ''; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  getAttribute(name) { return this.attrs[name]; }
  set textContent(value) { this._text = String(value); }
  get textContent() { return this._text; }
  append(...nodes) {
    for (const node of nodes) {
      if (node.parentNode) node.remove();
      node.parentNode = this;
      this.children.push(node);
    }
  }
  appendChild(node) { this.append(node); return node; }
  remove() {
    if (!this.parentNode) return;
    const index = this.parentNode.children.indexOf(this);
    if (index >= 0) this.parentNode.children.splice(index, 1);
    this.parentNode = null;
  }
  addEventListener() {}
}

function makeWorld({ open } = {}) {
  const body = new FakeElement('body');
  const tabLine = new FakeElement('div', 'tab-line');
  tabLine.classList.add('tab-content', 'active');
  const tabTabel = new FakeElement('div', 'tab-tabel-v2');
  tabTabel.classList.add('tab-content');
  const navLine = new FakeElement('button', 'nav-line');
  navLine.classList.add('nav-btn', 'active');
  const navTabel = new FakeElement('button', 'nav-tabel-v2');
  navTabel.classList.add('nav-btn');
  body.append(tabLine, tabTabel, navLine, navTabel);

  const all = () => {
    const found = [];
    const walk = node => {
      found.push(node);
      (node.children || []).forEach(walk);
    };
    walk(body);
    return found;
  };
  const matches = (node, selector) => {
    if (selector.startsWith('.')) return node.classList.contains(selector.slice(1));
    if (selector.startsWith('#')) return node.id === selector.slice(1);
    return false;
  };
  const document = {
    baseURI: 'https://test.invalid/app/',
    readyState: 'complete',
    body,
    head: new FakeElement('head'),
    getElementById: id => all().find(node => node.id === id) || null,
    querySelector: selector => all().find(node => matches(node, selector)) || null,
    querySelectorAll: selector => all().filter(node => matches(node, selector)),
    createElement: tag => new FakeElement(tag),
    addEventListener() {}
  };

  const calls = { open: [], importUrls: [], errors: [] };
  const storage = new Map([['tabel-v2-last-request-object:test', 'object_1']]);
  const module = {
    open: async (...args) => {
      calls.open.push(args);
      if (typeof open === 'function') return open(...args);
      return { objectId: () => 'object_1' };
    }
  };
  const window = {
    document,
    URL,
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    localStorage: {
      getItem: key => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key)
    },
    navigator: { onLine: true },
    location: { href: document.baseURI },
    __wtTestImport: url => {
      calls.importUrls.push(url);
      return Promise.resolve(module);
    },
    isNasRuntime: () => false,
    showError: message => { calls.errors.push(String(message)); },
    state: { objects: [{ id: 'object_1', name: 'Объект' }], users: [], shift: null },
    firebaseConfig: { projectId: 'samosval-test' },
    wsRef: {},
    refs: {},
    usersRef: {},
    db: {},
    WORKSPACE_ID: 'workspace-test',
    FIREBASE_SDK_PRESENT: false,
    tfAwait: value => Promise.resolve(value),
    currentUid: 'u_1',
    currentUserRole: 'foreman',
    currentUserStatus: 'active',
    permissionsLoaded: true,
    hasPermission: () => true,
    hasTabAccess: () => true,
    getUserName: () => 'Пётр',
    sanitizeName: value => value,
    renderAll: () => {},
    updateSyncUI: () => {},
    offlineReplayJournal: () => {},
    offlineTransportRecovered: () => {},
    runMaxQueue: () => {},
    loadMaxQueue: () => {},
    toggleVolInput: () => {}
  };
  window.window = window;
  const context = vm.createContext(window);
  // Динамический import в vm без --experimental-vm-modules заменяем шпионом
  // ровно на границе модуля; остальной код файла исполняется без изменений.
  const source = readFileSync(navigationFile, 'utf8').replace(/\bimport\(/g, '__wtTestImport(');
  vm.runInContext(source, context, { filename: navigationFile });
  return {
    window,
    calls,
    storage,
    tabLine,
    tabTabel,
    navLine,
    navTabel,
    overlay: () => document.getElementById('tabel-v2-opening')
  };
}

test('отмена выбора адреса (entry.mjs вернул null): вкладка «Линия» остаётся, возврат false', async () => {
  const world = makeWorld({ open: () => null });
  const result = await world.window.openTabelV2(false, true);
  assert.equal(result, false, 'отмена — это не открытие табеля');
  assert.equal(world.calls.importUrls.length, 1, 'модуль табеля запрошен по своему адресу');
  assert.match(world.calls.importUrls[0], /\/working-test\/tabel-v2\/entry\.mjs$/);
  assert.equal(world.calls.open[0][1], false);
  assert.equal(world.calls.open[0][2].requestFirst, true);
  assert.equal(world.tabLine.classList.contains('active'), true, 'вкладка «Линия» остаётся активной');
  assert.equal(world.tabTabel.classList.contains('active'), false, 'вкладка табеля не открыта');
  assert.equal(world.navLine.classList.contains('active'), true, 'нижнее меню остаётся на «Линии»');
  assert.equal(world.navTabel.classList.contains('active'), false, 'кнопка «Табель» не подсвечена');
  assert.equal(world.overlay(), null, 'индикатор «Открываю табель…» убран');
  assert.equal(world.calls.errors.length, 0, 'отмена не показывается как ошибка');
  assert.equal(world.storage.get('tabel-v2-last-request-object:test'), 'object_1',
    'сохранённый выбор адреса не тронут');
});

test('после отмены повторное открытие сразу срабатывает и показывает форму', async () => {
  let attempt = 0;
  const world = makeWorld({
    open: () => {
      attempt += 1;
      return attempt === 1 ? null : { objectId: () => 'object_2' };
    }
  });
  assert.equal(await world.window.openTabelV2(false, true), false);
  assert.equal(await world.window.openTabelV2(false, true), true,
    'следующая попытка не блокируется флагом tabelV2Opening');
  assert.equal(world.calls.open.length, 2);
  assert.equal(world.tabLine.classList.contains('active'), false, 'после открытия «Линия» погашена');
  assert.equal(world.navTabel.classList.contains('active'), true, 'кнопка «Табель» подсвечена');
  assert.equal(world.overlay(), null, 'индикатор убран и после успеха');
});

test('обычное открытие табеля: вкладки переключаются, возврат true', async () => {
  const world = makeWorld();
  assert.equal(await world.window.openTabelV2(false, false), true);
  assert.equal(world.calls.open.length, 1);
  assert.equal(world.calls.open[0][1], false);
  assert.equal(world.calls.open[0][2].requestFirst, false);
  assert.equal(world.tabLine.classList.contains('active'), false);
  assert.equal(world.tabTabel.classList.contains('active'), false, 'вкладки приложения погашены под табелем');
  assert.equal(world.navLine.classList.contains('active'), false);
  assert.equal(world.navTabel.classList.contains('active'), true);
  assert.equal(world.overlay(), null);
});

test('настройки линии: вкладки не переключаются, возврат true', async () => {
  const world = makeWorld();
  assert.equal(await world.window.openTabelV2(true), true);
  assert.equal(world.calls.open[0][1], true);
  assert.equal(world.calls.open[0][2].requestFirst, false);
  assert.equal(world.tabLine.classList.contains('active'), true, 'человек остаётся на «Линии»');
  assert.equal(world.tabTabel.classList.contains('active'), false);
  assert.equal(world.navLine.classList.contains('active'), true);
  assert.equal(world.navTabel.classList.contains('active'), false);
  assert.equal(world.overlay(), null);
});

test('ошибка entry.mjs: возврат false, вкладка не меняется, индикатор убран', async () => {
  const world = makeWorld({ open: () => Promise.reject(new Error('Нет доступа к табелю')) });
  assert.equal(await world.window.openTabelV2(false, true), false);
  assert.deepEqual(world.calls.errors, ['Нет доступа к табелю']);
  assert.equal(world.tabLine.classList.contains('active'), true);
  assert.equal(world.navLine.classList.contains('active'), true);
  assert.equal(world.navTabel.classList.contains('active'), false);
  assert.equal(world.overlay(), null);
});
