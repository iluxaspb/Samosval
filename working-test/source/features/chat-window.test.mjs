// Окно чата: вкладка чата выезжает из плавающей иконки и сворачивается обратно.
//
// Договор, который стережёт этот тест (решение владельца 02.12.2026):
//   1. окно открывается поверх текущего экрана: затемнение + панель, лента внутри;
//   2. повторное открытие не плодит панелей и не теряет ленту;
//   3. закрывают окно кнопка «Свернуть», нажатие на затемнение и Esc, другая
//      клавиша — нет;
//   4. окно вылетает из центра иконки, без иконки — из нижней середины экрана;
//   5. без #tab-chat окно не открывается и не падает;
//   6. при prefers-reduced-motion окно показывается без анимации;
//   7. каждое изменение состояния сообщается событием wt-chat-window;
//   8. слой окна (10070) ниже окон подтверждения (10080), а сообщения чата
//      (тост) видны поверх окна, но ниже подтверждений;
//   9. пока окно открыто, его верх следует за высотой шапки (полоса
//      «Последнее действие»), а при закрытии слежение снимается;
//  10. клик, которым окно открыли (эхо тапа по иконке), не закрывает его, а
//      цикл «открыл — закрыл — открыл» повторяется без залипаний.
//
// Запуск: /home/iluxa/.local/node22/bin/node --test working-test/source/features/chat-window.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, 'chat-window.js');

// Стиль поддельного элемента: обычные свойства плюс переменные CSS.
function makeStyle() {
  const vars = new Map();
  return {
    setProperty(name, value) { vars.set(name, String(value)); },
    getPropertyValue(name) { return vars.has(name) ? vars.get(name) : ''; },
    removeProperty(name) { vars.delete(name); },
  };
}

// Элемент поддельного DOM: ровно те свойства, которые читает модуль.
function el(id) {
  const classes = new Set();
  const node = {
    id: id || '',
    tagName: 'DIV',
    style: makeStyle(),
    dataset: {},
    hidden: false,
    textContent: '',
    attributes: {},
    listeners: {},
    children: [],
    parentNode: null,
    classList: {
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); },
      contains(name) { return classes.has(name); },
      toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
    },
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    removeEventListener(type, fn) {
      const list = this.listeners[type] || [];
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    },
    appendChild(child) {
      if (child.parentNode && child.parentNode.children) {
        const index = child.parentNode.children.indexOf(child);
        if (index >= 0) child.parentNode.children.splice(index, 1);
      }
      this.children.push(child);
      child.parentNode = this;
      return child;
    },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return name in this.attributes ? this.attributes[name] : null; },
    removeAttribute(name) { delete this.attributes[name]; },
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
    getClientRects() { return []; },
    fire(type, event) { for (const fn of [...(this.listeners[type] || [])]) fn(event || {}); },
  };
  Object.defineProperty(node, 'className', {
    get() { return [...classes].join(' '); },
    set(value) {
      classes.clear();
      String(value).split(/\s+/).filter(Boolean).forEach(name => classes.add(name));
    },
  });
  return node;
}

// Стенд: поддельные document/окно, подмена таймеров (сворачивание ждёт 220 мс)
// и иконки чата. Панель окна получает прямоугольник 393×700 под шапкой.
// Высота шапки меняется через growHeader(): так проверяем, что окно следит за
// её ростом, пока открыто.
function stand(options = {}) {
  let header = options.header === undefined ? 90 : options.header;
  const tabPresent = options.tab !== false;
  const created = [];
  const events = [];
  const timers = [];
  const saved = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    addEventListener: globalThis.addEventListener,
    removeEventListener: globalThis.removeEventListener,
  };
  let seq = 0;

  // Поддельный ResizeObserver: запоминает наблюдателей и даёт вызвать их вручную.
  const observers = [];
  function FakeObserver(callback) {
    this.callback = callback;
    this.targets = [];
    this.active = false;
    observers.push(this);
  }
  FakeObserver.prototype.observe = function (target, options) {
    this.targets.push(target);
    this.options = options || null;
    this.active = true;
  };
  FakeObserver.prototype.disconnect = function () {
    this.targets = [];
    this.active = false;
  };

  // Запасной путь без ResizeObserver: подменяем подписку на события окна.
  const rootListeners = {};
  if (options.observer === false) {
    globalThis.addEventListener = (type, fn) => {
      (rootListeners[type] = rootListeners[type] || []).push(fn);
    };
    globalThis.removeEventListener = (type, fn) => {
      const list = rootListeners[type] || [];
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    };
  }

  const body = el('body');
  const nodes = new Map();

  const document = {
    visibilityState: 'visible',
    body: body,
    listeners: {},
    getElementById(id) {
      if (nodes.has(id)) return nodes.get(id);
      const stack = [body];
      while (stack.length) {
        const item = stack.pop();
        if (item.id === id) return item;
        for (const child of item.children || []) stack.push(child);
      }
      return null;
    },
    createElement(tag) {
      const node = el();
      node.tagName = String(tag).toUpperCase();
      // Панель стоит под шапкой: её верх повторяет текущую высоту шапки.
      node.getBoundingClientRect = () => ({
        left: 0, top: header, right: 393, bottom: header + 700, width: 393, height: 700,
      });
      created.push(node);
      return node;
    },
    addEventListener(type, fn, capture) {
      (this.listeners[type] = this.listeners[type] || []).push({ fn, capture: !!capture });
    },
    removeEventListener(type, fn) {
      const list = this.listeners[type] || [];
      const index = list.findIndex(item => item.fn === fn);
      if (index >= 0) list.splice(index, 1);
    },
    dispatchEvent(event) { events.push(event); return true; },
    // Как в браузере: сначала фаза перехвата, потом обычная.
    fire(type, event) {
      const list = [...(this.listeners[type] || [])];
      for (const item of list) if (item.capture) item.fn(event || {});
      for (const item of list) if (!item.capture) item.fn(event || {});
    },
  };

  if (header !== null) {
    const mainHeader = el('mainHeader');
    mainHeader.getBoundingClientRect = () => ({
      left: 0, top: 0, right: 393, bottom: header, width: 393, height: header,
    });
    nodes.set('mainHeader', mainHeader);
  }

  const tabChat = el('tab-chat');
  const feed = el('chatMessages');
  tabChat.appendChild(feed);
  body.appendChild(tabChat);
  if (!tabPresent) {
    const index = body.children.indexOf(tabChat);
    if (index >= 0) body.children.splice(index, 1);
    tabChat.parentNode = null;
  } else {
    nodes.set('tab-chat', tabChat);
  }

  globalThis.document = document;
  globalThis.setTimeout = (fn, ms) => { seq += 1; timers.push({ id: seq, fn, ms, done: false, ran: false }); return seq; };
  globalThis.clearTimeout = (id) => {
    const timer = timers.find(item => item.id === id);
    if (timer) timer.done = true;
  };

  if (options.bubble === false) delete globalThis.wtChatBubble;
  else {
    const point = options.bubble || { x: 100, y: 200 };
    globalThis.wtChatBubble = { position: () => ({ x: point.x, y: point.y }) };
  }

  if (options.reduced) globalThis.matchMedia = () => ({ matches: true, media: '(prefers-reduced-motion: reduce)' });
  else delete globalThis.matchMedia;

  // Окно подтверждения поверх чата: pretty-confirm держит здесь функцию своего
  // закрытия, пока диалог открыт.
  if (options.confirm) globalThis.__closeActiveConfirmation = options.confirm;
  else delete globalThis.__closeActiveConfirmation;

  // Наблюдатель за шапкой. По умолчанию поддельный: без него модуль ушёл бы
  // на настоящий globalThis.addEventListener и оставил следы в других тестах.
  if (options.observer === false) delete globalThis.ResizeObserver;
  else globalThis.ResizeObserver = FakeObserver;

  delete globalThis.wtChatWindow;

  return {
    created, events, timers, body, tabChat, feed, document,
    opens() { return events.filter(item => item.type === 'wt-chat-window').map(item => item.detail.open); },
    // Шапка выросла (появилась полоса «Последнее действие»): меняем её высоту
    // и, как браузер, зовём колбэк всех активных наблюдателей.
    growHeader(px) {
      header = px;
      for (const item of observers) if (item.active) item.callback([{ target: item.targets[0] }], item);
    },
    activeObservers() { return observers.filter(item => item.active).length; },
    // Параметры наблюдения: окно обязано видеть рост и от padding, и от новой
    // строки — значит, наблюдает внешнюю рамку, а не только содержимое.
    observerOptions() {
      const item = observers.find(entry => entry.active);
      return item ? item.options : null;
    },
    // Запасной путь без ResizeObserver: подписки на события окна.
    rootListeners(type) { return (rootListeners[type] || []).length; },
    fireRoot(type, event) { for (const fn of [...(rootListeners[type] || [])]) fn(event || {}); },
    addCollapse() {
      const button = el('chatCollapse');
      tabChat.appendChild(button);
      nodes.set('chatCollapse', button);
      return button;
    },
    flush() {
      for (let guard = 0; guard < 50; guard += 1) {
        const timer = timers.find(item => !item.done && !item.ran);
        if (!timer) return;
        timer.ran = true;
        timer.fn();
      }
    },
    restore() {
      globalThis.setTimeout = saved.setTimeout;
      globalThis.clearTimeout = saved.clearTimeout;
      globalThis.addEventListener = saved.addEventListener;
      globalThis.removeEventListener = saved.removeEventListener;
      delete globalThis.ResizeObserver;
      delete globalThis.document;
      delete globalThis.wtChatBubble;
      delete globalThis.wtChatWindow;
      delete globalThis.matchMedia;
      delete globalThis.__closeActiveConfirmation;
    },
  };
}

// Модуль — обычная IIFE без импортов; текст выполняется заново на каждый
// случай, иначе Node отдаёт закэшированный модуль и стенд не подменяется.
function load() {
  new Function(readFileSync(source, 'utf8'))();
  return globalThis.wtChatWindow;
}

test('открытие создаёт затемнение и панель, переносит вкладку чата и помечает её активной', () => {
  const bench = stand();
  try {
    const chat = load();
    assert.equal(chat.isOpen(), false, 'до открытия окно закрыто');
    assert.equal(chat.open(), true);

    const panel = bench.document.getElementById('chatWindow');
    const backdrop = bench.document.getElementById('chatWindowBackdrop');
    assert.ok(panel, 'панель окна создана');
    assert.ok(backdrop, 'затемнение создано');
    assert.ok(panel.classList.contains('chat-window'));
    assert.equal(panel.attributes.role, 'dialog');
    assert.equal(panel.attributes['aria-modal'], 'true');
    assert.equal(panel.attributes['aria-label'], 'Чат');
    assert.equal(panel.attributes.tabindex, '-1');
    assert.equal(panel.hidden, false, 'панель показана');
    assert.equal(backdrop.className, 'chat-window-backdrop');
    assert.equal(backdrop.hidden, false, 'затемнение показано');
    assert.equal(panel.parentNode, bench.body);
    assert.equal(backdrop.parentNode, bench.body);
    assert.equal(bench.tabChat.parentNode, panel, 'вкладка чата переехала в панель');
    assert.ok(bench.tabChat.classList.contains('active'), 'вкладка помечена активной');
    assert.ok(bench.body.classList.contains('chat-window-open'), 'на body есть chat-window-open');
    assert.equal(panel.style.getPropertyValue('--chat-window-top'), '98px', 'окно начинается под шапкой');
    assert.ok(panel.classList.contains('chat-window-anim'), 'анимация разрешена');
    assert.deepEqual(bench.opens(), [true], 'событие об открытии одно');
  } finally { bench.restore(); }
});

test('повторное открытие не создаёт второй панели и не теряет ленту', () => {
  const bench = stand();
  try {
    const chat = load();
    chat.open();
    chat.open();
    const panels = bench.created.filter(node => node.id === 'chatWindow');
    assert.equal(panels.length, 1, 'панель одна');
    assert.equal(bench.document.getElementById('chatMessages'), bench.feed, 'лента на месте');
    assert.equal(bench.feed.parentNode, bench.tabChat);
    assert.equal(bench.tabChat.parentNode, panels[0]);
    assert.equal(chat.isOpen(), true);
    assert.deepEqual(bench.opens(), [true], 'повторное открытие не шлёт второе событие');
  } finally { bench.restore(); }
});

test('закрытие прячет окно, снимает active с вкладки и шлёт wt-chat-window open:false', () => {
  const bench = stand();
  try {
    const chat = load();
    chat.open();
    chat.close();
    assert.equal(chat.isOpen(), true, 'панель ещё на экране — окно считается открытым');
    assert.ok(bench.timers.some(timer => timer.ms === 220), 'сворачивание ждёт 220 мс');
    assert.deepEqual(bench.opens(), [true], 'пока идёт анимация, окно ещё открыто для ленты');

    bench.flush();
    assert.equal(chat.isOpen(), false, 'после анимации окно закрыто');
    const panel = bench.document.getElementById('chatWindow');
    const backdrop = bench.document.getElementById('chatWindowBackdrop');
    assert.equal(panel.hidden, true, 'панель спрятана');
    assert.equal(backdrop.hidden, true, 'затемнение спрятано');
    assert.equal(bench.tabChat.classList.contains('active'), false, 'active с вкладки снят');
    assert.equal(bench.body.classList.contains('chat-window-open'), false, 'класс с body снят');
    assert.deepEqual(bench.opens(), [true, false], 'пришло событие о закрытии');

    chat.close();
    assert.deepEqual(bench.opens(), [true, false], 'повторное закрытие ничего не шлёт');
  } finally { bench.restore(); }
});

test('нажатие на затемнение закрывает окно', () => {
  const bench = stand();
  try {
    const chat = load();
    chat.open();
    const backdrop = bench.document.getElementById('chatWindowBackdrop');
    // Настоящее нажатие: pointerdown пришёл на затемнение, следом click.
    backdrop.fire('pointerdown', { target: backdrop });
    backdrop.fire('click', { target: backdrop });
    bench.flush();
    assert.equal(chat.isOpen(), false);
    assert.equal(bench.document.getElementById('chatWindow').hidden, true);
    assert.deepEqual(bench.opens(), [true, false]);
  } finally { bench.restore(); }
});

// Жалоба №1 (04.12.2026): «нажимаешь Развернуть на иконку — анимация
// появляется и опять сворачивается». Панель появляется между pointerup и
// click, поэтому клик, которым открыли чат, браузер доставляет уже затемнению.
// Без защиты этот «эхо-клик» сразу закрывал окно.
test('клик, которым открыли окно, не закрывает его', () => {
  const bench = stand();
  try {
    const chat = load();
    chat.open();
    const backdrop = bench.document.getElementById('chatWindowBackdrop');
    backdrop.fire('click', { target: backdrop }); // pointerdown был на иконке
    assert.equal(chat.isOpen(), true, 'окно осталось открытым');
    assert.equal(
      bench.document.getElementById('chatWindow').classList.contains('chat-window-out'),
      false,
      'сворачивание не началось'
    );
    assert.ok(!bench.timers.some(timer => timer.ms === 220), 'анимации закрытия нет');
    assert.deepEqual(bench.opens(), [true], 'события о закрытии нет');
    assert.equal(bench.document.getElementById('chatWindow').hidden, false);
  } finally { bench.restore(); }
});

test('нажал — развернулось, закрыл — свернулось, нажал снова — развернулось', () => {
  const bench = stand();
  try {
    const chat = load();
    chat.open();
    chat.close();
    bench.flush();
    assert.equal(chat.isOpen(), false, 'после «Выхода» окно свёрнуто');
    assert.equal(chat.open(), true, 'повторное нажатие снова разворачивает');
    assert.equal(chat.isOpen(), true);
    assert.equal(bench.document.getElementById('chatWindow').hidden, false);
    assert.deepEqual(bench.opens(), [true, false, true], 'цикл открыт/закрыт/открыт');
  } finally { bench.restore(); }
});

test('Esc закрывает окно, другая клавиша — нет', () => {
  const bench = stand();
  try {
    const chat = load();
    chat.open();
    bench.document.fire('keydown', { key: 'a', cancelable: true });
    assert.equal(chat.isOpen(), true, 'обычная клавиша окно не трогает');
    bench.document.fire('keydown', { key: 'Escape', cancelable: true });
    bench.flush();
    assert.equal(chat.isOpen(), false, 'Esc закрыл окно');
    assert.equal(bench.document.getElementById('chatWindow').hidden, true);
  } finally { bench.restore(); }
});

test('при открытом окне подтверждения Esc не закрывает чат', () => {
  const bench = stand({ confirm: function () {} });
  try {
    const chat = load();
    chat.open();
    bench.document.fire('keydown', { key: 'Escape', cancelable: true });
    assert.equal(chat.isOpen(), true, 'Esc достался окну подтверждения, чат остался открыт');
    assert.equal(bench.document.getElementById('chatWindow').hidden, false);
    assert.deepEqual(bench.opens(), [true], 'события о закрытии нет');

    // Подтверждение закрылось и сбросило функцию — теперь Esc снова наш.
    delete globalThis.__closeActiveConfirmation;
    bench.document.fire('keydown', { key: 'Escape', cancelable: true });
    bench.flush();
    assert.equal(chat.isOpen(), false, 'без подтверждения Esc закрывает чат');
  } finally { bench.restore(); }
});

test('Esc уступает подтверждению, даже если подтверждение ловит его первым', () => {
  const bench = stand();
  try {
    // Так ведёт себя pretty-confirm: он загружается раньше окна чата и ловит
    // Esc в обычной фазе, сразу обнуляя функцию закрытия. Без перехвата наш
    // обработчик сработал бы вторым, увидел null и закрыл чат.
    let handled = 0;
    globalThis.__closeActiveConfirmation = function () {};
    bench.document.addEventListener('keydown', () => {
      if (typeof globalThis.__closeActiveConfirmation !== 'function') return;
      handled += 1;
      globalThis.__closeActiveConfirmation = null;
    });
    const chat = load();
    chat.open();
    bench.document.fire('keydown', { key: 'Escape', cancelable: true });
    assert.equal(handled, 1, 'подтверждение получило Esc');
    assert.equal(chat.isOpen(), true, 'чат остался открыт');
    assert.equal(bench.timers.length, 0, 'сворачивание чата не началось');
    assert.equal(
      bench.document.getElementById('chatWindow').classList.contains('chat-window-out'),
      false,
      'класса сворачивания нет'
    );
  } finally { bench.restore(); }
});

test('повторное открытие во время сворачивания отменяет сворачивание', () => {
  const bench = stand();
  try {
    const chat = load();
    chat.open();
    chat.close();
    assert.equal(chat.isOpen(), true, 'идёт сворачивание — окно ещё на экране');

    assert.equal(chat.open(), true);
    const panel = bench.document.getElementById('chatWindow');
    assert.equal(chat.isOpen(), true, 'окно снова открыто');
    assert.equal(panel.hidden, false, 'панель не спряталась');
    assert.equal(panel.classList.contains('chat-window-out'), false, 'класс сворачивания снят');

    bench.flush();
    assert.equal(chat.isOpen(), true, 'старый таймер не спрятал окно');
    assert.equal(panel.hidden, false);
    assert.equal(bench.tabChat.classList.contains('active'), true);
    assert.deepEqual(bench.opens(), [true], 'второго open:true без false нет');
  } finally { bench.restore(); }
});

test('кнопка #chatCollapse закрывает окно', () => {
  const bench = stand();
  try {
    const chat = load();
    chat.open();
    assert.equal(chat.isOpen(), true, 'без кнопки в разметке окно всё равно открылось');
    chat.close();
    bench.flush();

    // Кнопку «Свернуть» добавляет разметка шапки; модуль обязан найти её
    // при следующем открытии.
    const button = bench.addCollapse();
    chat.open();
    button.fire('click', {});
    bench.flush();
    assert.equal(chat.isOpen(), false, 'кнопка свернула окно');
    assert.equal(bench.document.getElementById('chatWindow').hidden, true);
    assert.deepEqual(bench.opens(), [true, false, true, false]);
  } finally { bench.restore(); }
});

test('transform-origin считается от центра иконки', () => {
  const bench = stand({ bubble: { x: 100, y: 200 } });
  try {
    const chat = load();
    chat.open();
    const panel = bench.document.getElementById('chatWindow');
    // Иконка 48 px: центр (124, 224). Панель начинается с top = 90.
    assert.equal(panel.style.transformOrigin, '124px 134px');
  } finally { bench.restore(); }
});

test('нет #mainHeader — окно начинается с 8px', () => {
  const bench = stand({ header: null });
  try {
    const chat = load();
    chat.open();
    const panel = bench.document.getElementById('chatWindow');
    assert.equal(panel.style.getPropertyValue('--chat-window-top'), '8px');
  } finally { bench.restore(); }
});

test('без иконки окно открывается с origin 50% 100%', () => {
  const bench = stand({ bubble: false });
  try {
    const chat = load();
    chat.open();
    const panel = bench.document.getElementById('chatWindow');
    assert.equal(panel.style.transformOrigin, '50% 100%');
  } finally { bench.restore(); }
});

// Шапка растёт, когда на линии что-то произошло: в её низу появляется полоса
// «Последнее действие» (#statusTicker внутри #mainHeader) и добавляет к шапке
// 38–66 px. Раньше верх окна считался только при открытии, и полоса оказывалась
// под окном. Теперь окно следит за высотой шапки, пока оно открыто.
test('шапка выросла при открытом окне — верх окна пересчитан', () => {
  const bench = stand();
  try {
    const chat = load();
    chat.open();
    const panel = bench.document.getElementById('chatWindow');
    assert.equal(panel.style.getPropertyValue('--chat-window-top'), '98px', 'при открытии — под шапкой 90 px');
    const origin = panel.style.transformOrigin;

    // Появилась строка «Последнее действие»: шапка выросла с 90 до 128 px.
    bench.growHeader(128);

    assert.deepEqual(
      bench.observerOptions(), { box: 'border-box' },
      'наблюдатель смотрит на внешнюю рамку шапки: рост от padding тоже виден'
    );
    assert.equal(
      panel.style.getPropertyValue('--chat-window-top'), '136px',
      'верх окна вырос ровно на прирост шапки (128 + 8)'
    );
    assert.equal(panel.style.transformOrigin, origin, 'точка роста из иконки не пересчитана');
    assert.equal(panel.hidden, false, 'окно осталось открытым');
  } finally { bench.restore(); }
});

test('после закрытия окна рост шапки ничего не пишет', () => {
  const bench = stand();
  try {
    const chat = load();
    chat.open();
    const panel = bench.document.getElementById('chatWindow');
    chat.close();
    bench.flush();
    assert.equal(chat.isOpen(), false, 'окно закрыто');
    assert.equal(bench.activeObservers(), 0, 'наблюдатель отключён при закрытии');

    const before = panel.style.getPropertyValue('--chat-window-top');
    bench.growHeader(170);
    assert.equal(
      panel.style.getPropertyValue('--chat-window-top'), before,
      'закрытое окно высоту шапки не считает'
    );
  } finally { bench.restore(); }
});

test('повторное открытие не плодит наблюдателей за шапкой', () => {
  const bench = stand();
  try {
    const chat = load();
    chat.open();
    chat.close();
    bench.flush();
    chat.open();
    chat.close();
    bench.flush();
    assert.equal(bench.activeObservers(), 0, 'после двух закрытий наблюдателей нет');

    chat.open();
    assert.equal(bench.activeObservers(), 1, 'на открытое окно ровно один наблюдатель');
    bench.growHeader(120);
    assert.equal(
      bench.document.getElementById('chatWindow').style.getPropertyValue('--chat-window-top'),
      '128px',
      'единственный наблюдатель считает верх один раз'
    );
  } finally { bench.restore(); }
});

test('без ResizeObserver верх пересчитывается по resize окна', () => {
  const bench = stand({ observer: false });
  try {
    const chat = load();
    chat.open();
    const panel = bench.document.getElementById('chatWindow');
    assert.equal(bench.rootListeners('resize'), 1, 'запасной обработчик повешен один');

    bench.growHeader(128);
    bench.fireRoot('resize');
    assert.equal(panel.style.getPropertyValue('--chat-window-top'), '136px', 'верх пересчитан по resize');

    chat.close();
    bench.flush();
    assert.equal(bench.rootListeners('resize'), 0, 'при закрытии обработчик снят');
  } finally { bench.restore(); }
});

test('нет #tab-chat — open() возвращает false и не падает', () => {
  const bench = stand({ tab: false });
  try {
    const chat = load();
    assert.equal(chat.open(), false);
    assert.equal(chat.isOpen(), false);
    assert.equal(bench.document.getElementById('chatWindow'), null, 'панель не создана');
    assert.deepEqual(bench.opens(), [], 'события нет');
    chat.close();
    assert.equal(chat.isOpen(), false);
  } finally { bench.restore(); }
});

test('prefers-reduced-motion: reduce — окно показывается без класса анимации', () => {
  const bench = stand({ reduced: true });
  try {
    const chat = load();
    chat.open();
    const panel = bench.document.getElementById('chatWindow');
    assert.equal(panel.hidden, false, 'окно показано');
    assert.equal(panel.classList.contains('chat-window-anim'), false, 'класса анимации нет');
    chat.close();
    assert.equal(bench.timers.length, 0, 'сворачивание без ожидания');
    assert.equal(panel.hidden, true, 'окно спрятано сразу');
    assert.deepEqual(bench.opens(), [true, false]);
  } finally { bench.restore(); }
});

// Текст правила по селектору: от «селектор {» до закрывающей скобки. Так
// проверяем значение именно внутри нужного правила, а не «где-то в файле».
function ruleBody(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|[},\\s])${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  return match ? match[1] : '';
}

test('слой окна чата ниже окон подтверждения', () => {
  const styles = join(here, '..', 'styles');
  const chatCss = readFileSync(join(styles, 'chat.css'), 'utf8');
  const confirmCss = readFileSync(join(styles, 'style-04.css'), 'utf8');

  const panel = /z-index:\s*(\d+)/.exec(ruleBody(chatCss, '.chat-window'));
  assert.ok(panel, 'у .chat-window в chat.css есть z-index');
  assert.equal(panel[1], '10070', 'окно чата — 10070');

  const backdrop = /z-index:\s*(\d+)/.exec(ruleBody(chatCss, '.chat-window-backdrop'));
  assert.ok(backdrop, 'у .chat-window-backdrop в chat.css есть z-index');
  assert.equal(backdrop[1], '10068', 'затемнение — 10068, под панелью');

  // Окна подтверждения (pretty-confirm и «требуется действие») — 10080:
  // критическое действие обязано перекрывать чат, а не наоборот.
  const confirm = /z-index:\s*(\d+)/.exec(ruleBody(confirmCss, '.pcm-overlay'));
  assert.ok(confirm, 'у .pcm-overlay в style-04.css есть z-index');
  assert.equal(confirm[1], '10080', 'окна подтверждения — 10080');

  assert.ok(Number(panel[1]) < Number(confirm[1]), 'чат ниже подтверждения');
});

// Сообщения чата (fail/toast в features/chat.js) рисуются общим #toast. Пока
// чат был вкладкой, тост был ярким; с окном и затемнением он оказался под
// завесой и выглядел приглушённо. Теперь тост лежит между окном и
// подтверждениями: виден поверх чата, но критическое действие главнее.
test('сообщения чата видны поверх окна, но ниже окон подтверждения', () => {
  const styles = join(here, '..', 'styles');
  const chatCss = readFileSync(join(styles, 'chat.css'), 'utf8');
  const confirmCss = readFileSync(join(styles, 'style-04.css'), 'utf8');

  const toastRule = ruleBody(confirmCss, '.toast');
  const toast = /z-index:\s*(\d+)/.exec(toastRule);
  assert.ok(toast, 'у .toast в style-04.css есть z-index');
  assert.equal(toast[1], '10075', 'тост — 10075, между окном и подтверждениями');
  assert.match(toastRule, /pointer-events:\s*none/, 'тост не перехватывает нажатия');

  const panel = /z-index:\s*(\d+)/.exec(ruleBody(chatCss, '.chat-window'));
  const backdrop = /z-index:\s*(\d+)/.exec(ruleBody(chatCss, '.chat-window-backdrop'));
  const confirm = /z-index:\s*(\d+)/.exec(ruleBody(confirmCss, '.pcm-overlay'));
  assert.ok(panel && backdrop && confirm, 'слои окна и подтверждений на месте');

  assert.ok(Number(toast[1]) > Number(backdrop[1]), 'тост выше затемнения чата');
  assert.ok(Number(toast[1]) > Number(panel[1]), 'тост выше панели чата');
  assert.ok(Number(toast[1]) < Number(confirm[1]), 'тост ниже окон подтверждения');
});
