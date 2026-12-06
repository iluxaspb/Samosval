// Плавающая иконка чата: круглая кнопка поверх всех экранов.
//
// Договор, который стережёт этот тест (решение владельца 02.12.2026):
//   1. позиция иконки запоминается в браузере и восстанавливается;
//   2. иконка не уходит за границы экрана, в том числе после поворота;
//   3. короткое нажатие открывает чат, перетаскивание — нет;
//   4. на иконке число непрочитанных: 1…99, дальше «99+», при нуле цифры нет;
//   5. в открытом окне чата иконка остаётся (кнопка «свернуть»), а на экране
//      входа и без права на чат её нет; второй тап закрывает окно;
//   6. счётчик спрашивает сервер раз в 20 секунд и только когда страница видима;
//   7. событие окна wt-chat-window возвращает иконку сразу, без секундной сверки.
//
// Запуск: node --test working-test/source/features/chat-bubble.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, 'chat-bubble.js');

// Элемент поддельного DOM: ровно те свойства, которые читает модуль.
function el(id) {
  const node = {
    id: id || '',
    tagName: 'DIV',
    style: {},
    dataset: {},
    hidden: false,
    textContent: '',
    attributes: {},
    listeners: {},
    children: [],
    className: '',
    classList: {
      set: new Set(),
      add(name) { this.set.add(name); },
      remove(name) { this.set.delete(name); },
      contains(name) { return this.set.has(name); },
      toggle(name, on) { if (on) this.set.add(name); else this.set.delete(name); },
    },
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    removeEventListener() {},
    appendChild(child) { this.children.push(child); child.parent = this; return child; },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return name in this.attributes ? this.attributes[name] : null; },
    removeAttribute(name) { delete this.attributes[name]; },
    setPointerCapture() {},
    releasePointerCapture() {},
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
    getClientRects() { return []; },
    fire(type, event) { for (const fn of this.listeners[type] || []) fn(event || {}); },
  };
  return node;
}

// Стенд: поддельные document/localStorage/окно и подмена таймеров, чтобы
// проверять опрос без ожидания реальных 20 секунд.
function stand(options = {}) {
  const {
    width = 393, height = 852, stored = null, access = true,
    visibility = 'visible', unread = 3,
  } = options;
  const nodes = new Map();
  const created = [];
  const calls = { switchTab: [], intervals: [], cleared: [], unread: 0 };
  const store = new Map();
  if (stored !== null) store.set('wt_chat_bubble_v1', stored);

  const body = el('body');
  body.appendChild = function (child) {
    this.children.push(child);
    child.parent = this;
    if (child.id) nodes.set(child.id, child);
    return child;
  };

  const document = {
    visibilityState: visibility,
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
    createElement(tag) { const node = el(); node.tagName = String(tag).toUpperCase(); created.push(node); return node; },
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    dispatchEvent() { return true; },
  };

  const localStorage = {
    getItem(key) { return store.has(key) ? store.get(key) : null; },
    setItem(key, value) { store.set(key, String(value)); },
    removeItem(key) { store.delete(key); },
  };

  const tabChat = el('tab-chat');
  if (options.tab === 'chat') tabChat.classList.add('active');
  nodes.set('tab-chat', tabChat);

  const authOverlay = el('authOverlay');
  authOverlay.style.display = options.auth === 'open' ? 'flex' : 'none';
  nodes.set('authOverlay', authOverlay);

  const mainHeader = el('mainHeader');
  mainHeader.getBoundingClientRect = () => ({ left: 0, top: 0, right: width, bottom: options.header || 0, width, height: options.header || 0 });
  nodes.set('mainHeader', mainHeader);

  if (options.pending) {
    const pending = el('pendingScreen');
    pending.style.display = 'flex';
    nodes.set('pendingScreen', pending);
  }

  const windowListeners = {};

  globalThis.document = document;
  globalThis.localStorage = localStorage;
  globalThis.innerWidth = width;
  globalThis.innerHeight = height;
  globalThis.addEventListener = (type, fn) => { (windowListeners[type] = windowListeners[type] || []).push(fn); };
  globalThis.removeEventListener = () => {};
  globalThis.setInterval = (fn, ms) => { calls.intervals.push({ fn, ms }); return calls.intervals.length; };
  globalThis.clearInterval = (id) => { calls.cleared.push(id); };
  globalThis.hasTabAccess = (name) => (name === 'chat' ? access : true);
  globalThis.switchTab = (name) => { calls.switchTab.push(name); if (name === 'chat') tabChat.classList.add('active'); else tabChat.classList.remove('active'); };
  globalThis.wtChat = { unread: async () => { calls.unread += 1; return unread; } };
  delete globalThis.wtChatBubble;

  return {
    nodes, created, calls, store, body, tabChat, authOverlay, windowListeners, document,
    fireWindow(type) { for (const fn of windowListeners[type] || []) fn({}); },
    // События документа: окно чата сообщает о себе через document.dispatchEvent,
    // поэтому стенд умеет их доставлять подписчикам.
    fireDocument(type, event) {
      const list = [...(document.listeners[type] || [])];
      for (const fn of list) fn(event || {});
    },
    interval(ms) { return calls.intervals.filter(item => item.ms === ms).map(item => item.fn); },
    restore() {
      delete globalThis.document; delete globalThis.localStorage;
      delete globalThis.hasTabAccess; delete globalThis.switchTab;
      delete globalThis.wtChat; delete globalThis.wtChatBubble;
    },
  };
}

// Модуль — обычная IIFE без импортов; текст выполняется заново на каждый
// случай, иначе Node отдаёт закэшированный модуль и стенд не подменяется.
function load() {
  new Function(readFileSync(source, 'utf8'))();
  return globalThis.wtChatBubble;
}

function pointer(x, y, extra = {}) {
  return { clientX: x, clientY: y, button: 0, pointerId: 1, pointerType: 'touch', detail: 1, ...extra };
}

test('иконка создаётся и по умолчанию стоит в правом нижнем углу над меню', () => {
  const bench = stand();
  try {
    const bubble = load();
    const node = globalThis.document.getElementById('chatBubble');
    assert.ok(node, 'кнопка иконки создана');
    assert.equal(node.attributes['type'], 'button');
    assert.ok(globalThis.document.getElementById('chatBubbleCount'), 'счётчик создан');
    const pos = bubble.position();
    assert.ok(pos.x > 393 / 2, 'иконка справа');
    assert.ok(pos.y > 852 / 2, 'иконка снизу');
    assert.ok(pos.y + 48 <= 852 - 56, 'иконка не залезает под нижнее меню');
    assert.equal(node.style.display, 'flex', 'на обычной вкладке иконка видна');
  } finally { bench.restore(); }
});

test('позиция запоминается и восстанавливается после перезапуска', () => {
  let bench = stand();
  try {
    load().place(120, 300);
    assert.equal(bench.store.get('wt_chat_bubble_v1'), '{"x":120,"y":300}');
  } finally { bench.restore(); }

  bench = stand({ stored: '{"x":120,"y":300}' });
  try {
    const bubble = load();
    assert.deepEqual(bubble.position(), { x: 120, y: 300 });
    assert.equal(globalThis.document.getElementById('chatBubble').style.left, '120px');
  } finally { bench.restore(); }
});

test('иконка не уходит за экран ни в одну сторону', () => {
  const bench = stand();
  try {
    const bubble = load();
    assert.deepEqual(bubble.place(-50, 5000), { x: 4, y: 744 });
    assert.deepEqual(bubble.place(5000, -100), { x: 341, y: 4 });
  } finally { bench.restore(); }
});

test('после поворота экрана иконка возвращается в видимую зону', () => {
  const bench = stand();
  try {
    const bubble = load();
    bubble.place(341, 744);
    globalThis.innerWidth = 852;
    globalThis.innerHeight = 393;
    bench.fireWindow('resize');
    const pos = bubble.position();
    assert.ok(pos.x <= 852 - 48 - 4, 'по ширине в экране');
    assert.ok(pos.y <= 393 - 56 - 48 - 4, 'по высоте в экране');
  } finally { bench.restore(); }
});

// Жалоба №95 (06.12.2026): «кнопка чата убегает на середину правого края».
// Причина: экранная клавиатура на миг уменьшает высоту окна, иконка
// прижималась вверх, а это уже сжатое положение записывалось как новое.
// Теперь намерение хранится отдельно: после закрытия клавиатуры иконка
// возвращается туда, куда её поставили.
test('№95: временное сжатие экрана не переносит иконку навсегда', () => {
  const bench = stand();
  try {
    const bubble = load();
    const home = bubble.place(341, 744);
    assert.deepEqual(home, { x: 341, y: 744 });

    // Открылась экранная клавиатура: окно стало ниже.
    globalThis.innerHeight = 400;
    bench.fireWindow('resize');
    const squeezed = bubble.position();
    assert.ok(squeezed.y < 744, 'пока клавиатура открыта, иконка прижата вверх');
    assert.ok(squeezed.y + 48 <= 400 - 56, 'иконка не под меню');

    // Клавиатура закрылась — иконка вернулась на своё место, а не осталась
    // на середине края.
    globalThis.innerHeight = 852;
    bench.fireWindow('resize');
    assert.deepEqual(bubble.position(), { x: 341, y: 744 });
    assert.equal(bench.store.get('wt_chat_bubble_v1'), '{"x":341,"y":744}',
      'сохранённое место не перезаписано сжатым');
  } finally { bench.restore(); }
});

test('короткое нажатие открывает чат', () => {
  const bench = stand();
  try {
    load();
    const node = globalThis.document.getElementById('chatBubble');
    node.fire('pointerdown', pointer(100, 100));
    node.fire('pointerup', pointer(103, 102));
    assert.deepEqual(bench.calls.switchTab, ['chat']);
  } finally { bench.restore(); }
});

test('перетаскивание двигает иконку и не открывает чат', () => {
  const bench = stand();
  try {
    const bubble = load();
    const before = bubble.position();
    const node = globalThis.document.getElementById('chatBubble');
    node.fire('pointerdown', pointer(100, 100));
    node.fire('pointermove', pointer(40, 20));
    node.fire('pointerup', pointer(40, 20));
    assert.deepEqual(bench.calls.switchTab, [], 'перетаскивание не открывает вкладку');
    const after = bubble.position();
    assert.equal(after.x, before.x - 60);
    assert.equal(after.y, before.y - 80);
    assert.ok(bench.store.get('wt_chat_bubble_v1'), 'новая позиция запомнена');
  } finally { bench.restore(); }
});

test('цифра на иконке: 1…99, дальше 99+, при нуле цифры нет', () => {
  const bench = stand();
  try {
    const bubble = load();
    const badge = globalThis.document.getElementById('chatBubbleCount');
    const node = globalThis.document.getElementById('chatBubble');
    bubble.setUnread(7);
    assert.equal(badge.textContent, '7');
    assert.equal(badge.hidden, false);
    assert.equal(node.attributes['aria-label'], 'Чат, новых сообщений: 7');
    bubble.setUnread(150);
    assert.equal(badge.textContent, '99+');
    bubble.setUnread(0);
    assert.equal(badge.textContent, '');
    assert.equal(badge.hidden, true);
    assert.equal(node.attributes['aria-label'], 'Чат');
  } finally { bench.restore(); }
});

// Жалоба №64 (05.12.2026): иконка остаётся на виду и в открытом окне чата —
// она же кнопка «свернуть обратно в иконку». Раньше модуль её прятал.
test('иконка остаётся видимой в открытом окне чата и на остальных экранах', () => {
  const bench = stand({ tab: 'chat' });
  try {
    const bubble = load();
    const node = globalThis.document.getElementById('chatBubble');
    assert.equal(node.style.display, 'flex', 'чат открыт — иконка всё равно видна');
    assert.equal(node.attributes['aria-label'], 'Свернуть чат',
      'в открытом окне иконка подписана как «Свернуть чат»');
    globalThis.switchTab('line');
    assert.equal(node.style.display, 'flex', 'вернулись на «Линию» — иконка видна');
    assert.equal(node.attributes['aria-label'], 'Чат');
    assert.ok(bubble);
  } finally { bench.restore(); }
});

// Жалоба №64: второй тап по иконке при открытом окне закрывает чат.
test('второй тап по иконке закрывает открытое окно чата', () => {
  const bench = stand();
  try {
    const bubble = load();
    const calls = { open: 0, close: 0 };
    globalThis.wtChatWindow = {
      isOpen: () => true,
      close: () => { calls.close += 1; },
      open: () => { calls.open += 1; },
    };
    const node = globalThis.document.getElementById('chatBubble');
    node.fire('pointerdown', pointer(20, 20));
    node.fire('pointerup', pointer(20, 20));
    assert.equal(calls.close, 1, 'окно закрылось повторным нажатием на иконку');
    assert.deepEqual(bench.calls.switchTab, [], 'вкладку чата повторно не открывали');
    assert.ok(bubble);
  } finally { delete globalThis.wtChatWindow; bench.restore(); }
});

// Жалоба №64: перетаскивание иконки сообщает окну новые координаты.
test('перенос иконки шлёт wt-chat-bubble-move с новыми координатами', () => {
  const bench = stand();
  try {
    const bubble = load();
    const seen = [];
    bench.document.dispatchEvent = (event) => { seen.push(event); return true; };
    const node = globalThis.document.getElementById('chatBubble');
    node.fire('pointerdown', pointer(30, 400));
    node.fire('pointermove', pointer(90, 360));
    node.fire('pointerup', pointer(90, 360));
    const move = seen.filter(item => item.type === 'wt-chat-bubble-move').pop();
    assert.ok(move, 'событие переноса отправлено');
    const pos = bubble.position();
    assert.equal(move.detail.x, pos.x);
    assert.equal(move.detail.y, pos.y);
    assert.deepEqual(bubble.rect(), { left: pos.x, top: pos.y, right: pos.x + 48, bottom: pos.y + 48, size: 48 });
  } finally { bench.restore(); }
});

test('без права на чат и на экране входа иконки нет', () => {
  let bench = stand({ access: false });
  try {
    load();
    assert.equal(globalThis.document.getElementById('chatBubble').style.display, 'none');
  } finally { bench.restore(); }

  bench = stand({ auth: 'open' });
  try {
    load();
    assert.equal(globalThis.document.getElementById('chatBubble').style.display, 'none');
  } finally { bench.restore(); }

  bench = stand({ pending: true });
  try {
    load();
    assert.equal(globalThis.document.getElementById('chatBubble').style.display, 'none');
  } finally { bench.restore(); }
});

test('счётчик спрашивает сервер раз в 20 секунд и только когда страница видима', async () => {
  const bench = stand({ unread: 4 });
  try {
    const bubble = load();
    const poll = bench.interval(20000);
    assert.equal(poll.length, 1, 'один опрос с шагом 20 секунд');
    const before = bench.calls.unread;
    await poll[0]();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(bench.calls.unread, before + 1, 'опрос спросил сервер');
    assert.equal(globalThis.document.getElementById('chatBubbleCount').textContent, '4');

    globalThis.document.visibilityState = 'hidden';
    await poll[0]();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(bench.calls.unread, before + 1, 'скрытая страница сервер не спрашивает');
    assert.ok(bubble);
  } finally { bench.restore(); }
});

test('на вкладке чата тихий опрос останавливается', () => {
  const bench = stand();
  try {
    load();
    globalThis.switchTab('chat');
    assert.ok(bench.calls.cleared.length > 0, 'опрос счётчика снят');
  } finally { bench.restore(); }
});

// Окно чата закрывается анимацией 220 мс и только потом снимает active с
// #tab-chat и шлёт wt-chat-window. Раньше иконка ждала секундной сверки и
// появлялась с заметной задержкой — теперь перерисовывается по событию.
// Жалоба №64: при открытии окна иконка не прячется, но её тихий опрос
// останавливается — ленту опрашивает chat.js. После закрытия опрос вернулся.
test('событие wt-chat-window оставляет иконку, но останавливает тихий опрос', () => {
  const bench = stand();
  try {
    load();
    const node = globalThis.document.getElementById('chatBubble');
    assert.equal(node.style.display, 'flex', 'до открытия окна иконка видна');
    const before = bench.calls.cleared.length;

    // Окно открылось: модуль окна ставит active и шлёт событие.
    bench.tabChat.classList.add('active');
    bench.fireDocument('wt-chat-window', { detail: { open: true } });
    assert.equal(node.style.display, 'flex', 'окно открыто — иконка осталась видимой');
    assert.ok(bench.calls.cleared.length > before, 'тихий опрос счётчика остановлен');

    // Окно свернулось: класс active снят, пришло open:false.
    bench.tabChat.classList.remove('active');
    bench.fireDocument('wt-chat-window', { detail: { open: false } });
    assert.equal(node.style.display, 'flex', 'иконка на месте');
    const polls = bench.interval(20000);
    assert.ok(polls.length >= 2, 'опрос счётчика снова запущен после закрытия');
  } finally { bench.restore(); }
});

// Обработчик события — одна стабильная функция модуля, поэтому повторный
// mount() (его зовут при входе и из проверок) не плодит подписок.
test('повторный mount() не плодит обработчиков события окна', () => {
  const bench = stand();
  try {
    const bubble = load();
    assert.equal((bench.document.listeners['wt-chat-window'] || []).length, 1,
      'подписка на событие окна одна');
    bubble.mount();
    bubble.mount();
    assert.equal((bench.document.listeners['wt-chat-window'] || []).length, 1,
      'повторный mount() вторую подписку не добавил');
    assert.equal(bench.document.getElementById('chatBubble').style.display, 'flex');
  } finally { bench.restore(); }
});
