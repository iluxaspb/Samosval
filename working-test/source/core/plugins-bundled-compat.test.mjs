// Совместимость встроенных плагинов и старой заглушки tabel/plugin.js.
//
// Настоящий 04-subscriptions.js и nav-sort.js грузятся в vm с фейковым DOM.
// Проверяется фактическое поведение: пустой комплектный список не мешает
// сохранённым плагинам, устаревший плагин табеля отфильтрован, сохранённые
// настройки перекрывают комплектные, плагин появляется один раз и сохраняет
// своё место в порядке вкладок wt_nav_order_v2.
//
// Запуск: node --test working-test/source/core/plugins-bundled-compat.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = fileURLToPath(new URL('./', import.meta.url));
const root = here + '../../..';
const read = path => readFileSync(root + path, 'utf8');

class FakeElement {
  constructor(tag, id = '') {
    this.tagName = String(tag).toUpperCase();
    this.id = id;
    this.children = [];
    this.parentNode = null;
    this.style = {};
    this.dataset = {};
    this.attrs = {};
    this._text = '';
    this._html = '';
    this.hidden = false;
    const classes = new Set();
    this.classList = {
      add: (...names) => names.forEach(name => classes.add(name)),
      remove: (...names) => names.forEach(name => classes.delete(name)),
      contains: name => classes.has(name),
      toggle: (name, on) => (on === false ? classes.delete(name) : classes.add(name))
    };
    this._classes = classes;
  }
  set className(value) {
    this.attrs.class = String(value);
    this._classes.clear();
    String(value).split(/\s+/).filter(Boolean).forEach(name => this._classes.add(name));
  }
  get className() { return [...this._classes].join(' '); }
  set innerHTML(value) {
    this._html = String(value);
    if (!value) {
      this.children.forEach(child => { child.parentNode = null; });
      this.children = [];
    }
  }
  get innerHTML() { return this._html; }
  set textContent(value) { this._text = String(value); }
  get textContent() { return this._text; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  getAttribute(name) { return this.attrs[name]; }
  appendChild(node) {
    if (node.parentNode) node.remove();
    node.parentNode = this;
    this.children.push(node);
    return node;
  }
  insertBefore(node, reference) {
    if (node.parentNode) node.remove();
    const index = this.children.indexOf(reference);
    node.parentNode = this;
    if (index < 0) this.children.push(node);
    else this.children.splice(index, 0, node);
    return node;
  }
  remove() {
    if (!this.parentNode) return;
    const index = this.parentNode.children.indexOf(this);
    if (index >= 0) this.parentNode.children.splice(index, 1);
    this.parentNode = null;
  }
  addEventListener() {}
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  querySelectorAll(selector) {
    const found = [];
    const walk = node => {
      (node.children || []).forEach(child => {
        if (matches(child, selector)) found.push(child);
        walk(child);
      });
    };
    walk(this);
    return found;
  }
}

function matches(node, selector) {
  if (selector.startsWith('.')) return node.classList.contains(selector.slice(1));
  if (selector.startsWith('#')) return node.id === selector.slice(1);
  return false;
}

function makeWorld({ projectId = 'samosval-working-test-offline', bundled, saved = [], order = null } = {}) {
  const body = new FakeElement('body');
  const bottomNav = new FakeElement('nav', 'bottomNav');
  const navIds = ['nav-line', 'nav-report', 'nav-archive', 'nav-trucks', 'nav-analytics', 'nav-admin', 'nav-backup', 'nav-tabel-v2'];
  const navButtons = {};
  for (const id of navIds) {
    const btn = new FakeElement('button', id);
    btn.className = 'nav-btn';
    navButtons[id] = btn;
    bottomNav.appendChild(btn);
  }
  const tabsContainer = new FakeElement('div', 'plugin-tabs-container');
  body.appendChild(bottomNav);
  body.appendChild(tabsContainer);

  const all = () => {
    const found = [];
    const walk = node => {
      found.push(node);
      (node.children || []).forEach(walk);
    };
    walk(body);
    return found;
  };
  const document = {
    body,
    getElementById: id => all().find(node => node.id === id) || null,
    querySelector: selector => all().find(node => matches(node, selector)) || null,
    querySelectorAll: selector => all().filter(node => matches(node, selector)),
    createElement: tag => new FakeElement(tag),
    addEventListener() {}
  };

  const storage = new Map();
  if (order) storage.set('wt_nav_order_v2', JSON.stringify(order));
  const calls = { switchTab: [], toasts: [], errors: [], disposed: [] };
  const state = { plugins: saved.map(p => ({ ...p })), objects: [], shift: null, trucks: [], truckStatus: [], logs: [], audit: [], archive: [] };
  const window = {
    document,
    console,
    URL,
    setTimeout: fn => { fn(); return 0; },
    clearTimeout: () => {},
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
    location: { href: 'https://test.invalid/app/' },
    firebaseConfig: { projectId },
    state,
    wsRef: {},
    refs: {},
    db: {},
    WORKSPACE_ID: 'workspace-test',
    FIREBASE_SDK_PRESENT: false,
    currentUid: 'u_1',
    currentUserRole: 'foreman',
    currentUserStatus: 'active',
    currentEmail: 'user@example.invalid',
    permissionsLoaded: true,
    hasPermission: () => true,
    hasTabAccess: () => true,
    getUserName: () => 'Пётр',
    escapeHtml: value => String(value),
    renderRussianPlate: value => String(value),
    addAudit: () => {},
    showToastEl: (message, isError) => calls.toasts.push({ message, isError }),
    showError: message => calls.errors.push(String(message)),
    switchTab: (name, btn) => calls.switchTab.push({ name, btnId: btn && btn.id }),
    pluginTabs: {},
    pluginPdfButtons: []
  };
  if (bundled !== undefined) window.SamosvalBundledPlugins = bundled;
  window.window = window;
  const context = vm.createContext(window);
  const subsFile = here + '04-subscriptions.js';
  vm.runInContext(readFileSync(subsFile, 'utf8'), context, { filename: subsFile });
  return { window, context, document, body, bottomNav, tabsContainer, navButtons, storage, calls, state };
}

test('старая заглушка tabel/plugin.js сохранена и инициализирует пустой список плагинов', () => {
  const bytes = readFileSync(root + '/working-test/tabel/plugin.js');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  assert.equal(sha256, '9ab13bc8c55d2901181a5592e24bf4c861c0cfedf8010e0eb511a2be6c216fb3',
    'оригинальный файл старого каталога не удалён и не изменён');
  const code = bytes.toString('utf8');
  assert.match(code, /window\.SamosvalBundledPlugins\s*=\s*\[\]/,
    'заглушка объявляет пустой встроенный список');
  const sandbox = { window: {} };
  vm.runInContext(code, vm.createContext(sandbox));
  assert.deepEqual([...sandbox.window.SamosvalBundledPlugins], [],
    'после заглушки встроенных плагинов нет');
});

test('getPluginRecords: без window.SamosvalBundledPlugins сохранённые плагины не теряются', () => {
  const world = makeWorld({
    projectId: 'samosval-working-test-offline',
    saved: [{ id: 'saved-1', name: 'Мой плагин', enabled: true, code: 'ctx.registerTab("saved1","Мой","⭐",()=>{});' }]
  });
  const records = world.window.getPluginRecords();
  assert.equal(records.length, 1);
  assert.equal(records[0].id, 'saved-1');
  assert.equal(records[0].name, 'Мой плагин');
  assert.equal(records[0].bundled, undefined, 'сохранённая запись остаётся как есть');
});

test('getPluginRecords: встроенные плагины учитываются только в offline-канале и не дублируются', () => {
  const bundled = [
    { id: 'bundle-1', name: 'Комплектный', enabled: true, code: 'ctx.registerTab("bundle1","Комплектный","📦",()=>{});' },
    { id: 'bundle-2', name: 'Второй', enabled: true, code: 'ctx.registerTab("bundle2","Второй","🧩",()=>{});' }
  ];
  const offline = makeWorld({
    projectId: 'samosval-working-test-offline',
    bundled,
    saved: [
      { id: 'bundle-1', name: 'Сохранённое имя', enabled: false, code: 'ctx.registerTab("saved","Сохранённый","💾",()=>{});' },
      { id: 'saved-9', name: 'Свой', enabled: true, code: 'ctx.registerTab("own","Свой","⭐",()=>{});' }
    ]
  });
  const records = offline.window.getPluginRecords();
  assert.deepEqual(Array.from(records.map(r => r.id)), ['bundle-1', 'bundle-2', 'saved-9'],
    'сохранённые настройки перекрывают комплектные по id, второй плагин и свой сохранены');
  const overridden = records.find(r => r.id === 'bundle-1');
  assert.equal(overridden.name, 'Сохранённое имя', 'сохранённые настройки перекрывают комплектные');
  assert.equal(overridden.enabled, false);
  assert.equal(overridden.bundled, true, 'запись остаётся помеченной как комплектная');
  assert.equal(records.filter(r => r.id === 'bundle-1').length, 1, 'дубля по id нет');

  const firebase = makeWorld({
    projectId: 'samosval-test',
    bundled,
    saved: [{ id: 'saved-9', name: 'Свой', enabled: true, code: 'ctx.registerTab("own","Свой","⭐",()=>{});' }]
  });
  assert.deepEqual(Array.from(firebase.window.getPluginRecords().map(r => r.id)), ['saved-9'],
    'в ветви обычного проекта комплектные плагины не подмешиваются');
});

test('retiredTabelPlugin: старое поколение отсекается по id или названию с версией', () => {
  const cases = [
    [{ id: 'builtin-tabel', name: 'Любое', version: '9.9.9' }, true],
    [{ id: 'other', name: 'Табель', version: '1.1.0-test.3' }, true],
    [{ id: 'other', name: 'Старый табель', version: '2.0.0', code: '// 1.1.0-test.3' }, true],
    [{ id: 'other', name: 'Табель', version: '2.0.0', code: 'ctx.registerTab("x","x","x",()=>{});' }, false],
    [{ id: 'other', name: 'Другой плагин', version: '1.1.0-test.3', code: '' }, false]
  ];
  for (const [plugin, retired] of cases) {
    const world = makeWorld({ projectId: 'samosval-working-test-offline', saved: [plugin] });
    const records = world.window.getPluginRecords();
    assert.equal(records.length === 0, retired,
      `${JSON.stringify(plugin)} → ${retired ? 'отсечён' : 'оставлен'}`);
    assert.equal(world.window.retiredTabelPlugin(plugin), retired);
  }
});

test('синтетический плагин появляется один раз, переинициализация не дублирует и сохраняет активную вкладку', () => {
  const bundled = [{
    id: 'demo',
    name: 'Демо',
    enabled: true,
    code: 'ctx.registerTab("demo", "Демо", "🧪", () => {}); ctx.onDispose(() => { ctx.state.disposed = (ctx.state.disposed || 0) + 1; });'
  }];
  const world = makeWorld({ projectId: 'samosval-working-test-offline', bundled });
  world.window.initPlugins();

  const countButtons = () => world.bottomNav.children.filter(b => b.id === 'nav-plugin-demo').length;
  const countTabs = () => world.tabsContainer.children.filter(t => t.id === 'tab-plugin-demo').length;
  assert.equal(countButtons(), 1, 'кнопка плагина появилась один раз');
  assert.equal(countTabs(), 1, 'вкладка плагина появилась один раз');
  assert.equal(world.calls.errors.length, 0, 'плагин выполнился без ошибок');
  assert.equal(world.calls.toasts.length, 0);

  const firstTab = world.window.pluginTabs['plugin-demo'].container;
  firstTab.classList.add('active');
  world.window.initPlugins();
  assert.equal(countButtons(), 1, 'повторная инициализация не добавила вторую кнопку');
  assert.equal(countTabs(), 1, 'повторная инициализация не добавила вторую вкладку');
  assert.equal(world.state.disposed, 1, 'старый экземпляр плагина получил onDispose');
  const activeCalls = world.calls.switchTab.filter(call => call.name === 'plugin-demo');
  assert.equal(activeCalls.length, 1, 'активная вкладка плагина восстановлена после переинициализации');
  assert.equal(activeCalls[0].btnId, 'nav-plugin-demo');

  // Плагин выключили сохранённой настройкой — активная вкладка плагина
  // закрывается возвратом на «Линию».
  world.state.plugins = [{ id: 'demo', enabled: false }];
  world.window.pluginTabs['plugin-demo'].container.classList.add('active');
  world.window.initPlugins();
  assert.equal(countButtons(), 0, 'выключенный плагин убран из меню');
  assert.equal(countTabs(), 0, 'выключенный плагин убран из контейнера');
  assert.equal(world.calls.switchTab.at(-1).name, 'line', 'активная вкладка выключенного плагина возвращает на «Линию»');
});

test('сохранённый порядок wt_nav_order_v2 сохраняет место кнопки плагина', () => {
  const bundled = [{
    id: 'demo',
    name: 'Демо',
    enabled: true,
    code: 'ctx.registerTab("demo", "Демо", "🧪", () => {});'
  }];
  const order = ['nav-plugin-demo', 'nav-line', 'nav-report', 'nav-archive', 'nav-trucks',
    'nav-analytics', 'nav-admin', 'nav-backup', 'nav-tabel-v2'];
  const world = makeWorld({ projectId: 'samosval-working-test-offline', bundled, order });
  world.window.initPlugins();
  // nav-sort.js сам применяет сохранённый порядок при загрузке (таймеры здесь
  // выполняются сразу) и ставит кнопку плагина туда, где её сохранил человек.
  const navSortFile = here + '../features/nav-sort.js';
  vm.runInContext(readFileSync(navSortFile, 'utf8'), world.context, { filename: navSortFile });
  assert.deepEqual(world.bottomNav.children.map(b => b.id), order,
    'сохранённый порядок вкладок не сломан появлением плагина');
});

test('без сохранённого порядка кнопка плагина уходит в конец, штатные вкладки не сдвигаются', () => {
  const bundled = [{
    id: 'demo',
    name: 'Демо',
    enabled: true,
    code: 'ctx.registerTab("demo", "Демо", "🧪", () => {});'
  }];
  const world = makeWorld({ projectId: 'samosval-working-test-offline', bundled });
  world.window.initPlugins();
  const navSortFile = here + '../features/nav-sort.js';
  vm.runInContext(readFileSync(navSortFile, 'utf8'), world.context, { filename: navSortFile });
  assert.deepEqual(world.bottomNav.children.map(b => b.id), [
    'nav-line', 'nav-report', 'nav-archive', 'nav-trucks', 'nav-analytics',
    'nav-admin', 'nav-backup', 'nav-tabel-v2', 'nav-plugin-demo'
  ]);
});

test('подписка Firebase и обновление Ubuntu вызывают initPlugins при изменении плагинов', () => {
  const subscriptions = read('/working-test/source/core/04-subscriptions.js');
  const pluginLine = subscriptions.split('\n').find(line => line.includes('refs.plugins.onSnapshot('));
  assert.ok(pluginLine, 'подписка на плагины другого поставщика осталась');
  assert.match(pluginLine, /state\.plugins\s*=\s*s\.docs\.map/, 'подписка обновляет state.plugins');
  assert.match(pluginLine, /initPlugins\(\)/, 'подписка переинициализирует плагины');

  const runtime = read('/working-test/source/core/21-nas-runtime.js');
  const start = runtime.indexOf('async function refreshNasAuxiliary()');
  assert.notEqual(start, -1, 'refreshNasAuxiliary найдена');
  const end = runtime.indexOf('\n  function nasAuxCollection', start);
  const body = runtime.slice(start, end < 0 ? undefined : end);
  assert.match(body, /const pluginsChanged\s*=\s*JSON\.stringify\(state\.plugins\)\s*!==\s*JSON\.stringify\(snapshot\.plugins\)/,
    'изменение плагинов сравнивается по содержимому');
  assert.match(body, /state\.plugins\s*=\s*snapshot\.plugins/, 'state.plugins обновляется из ответа');
  assert.match(body, /if\(pluginsChanged\)initPlugins\(\);/, 'initPlugins вызывается только при изменении');
});
