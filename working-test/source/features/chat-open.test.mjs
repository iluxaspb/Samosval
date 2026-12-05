// Открытие чата: окно, вкладка и права.
//
// Договор, который стережёт этот тест:
//   1. без модуля окна (старая сборка) чат открывается прежним способом —
//      штатным switchTab, и #tab-chat получает класс active, иначе лента
//      невидима и опрос через 3 секунды гаснет;
//   2. с модулем окна switchTab('chat') открывает окно и не переключает вкладку;
//   3. пока права не загружены, нажатие на чат показывает подсказку
//      «Подождите, идёт загрузка прав...», а не молчит.
//
// Запуск: node --test working-test/source/features/chat-open.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, 'chat.js');

// Элемент поддельного DOM: ровно те свойства, которые читает chat.js.
function el(id) {
  return {
    id: id || '',
    tagName: 'DIV',
    style: { setProperty() {} },
    dataset: {},
    hidden: false,
    textContent: '',
    className: '',
    classList: {
      set: new Set(),
      add(name) { this.set.add(name); },
      remove(name) { this.set.delete(name); },
      contains(name) { return this.set.has(name); },
      toggle(name, on) { if (on) this.set.add(name); else this.set.delete(name); },
    },
    listeners: {},
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    removeEventListener() {},
    appendChild(child) { return child; },
    setAttribute() {},
    getAttribute() { return null; },
    getBoundingClientRect() { return { left: 0, top: 0, right: 393, bottom: 56, width: 393, height: 56 }; },
    fire(type, event) { for (const fn of this.listeners[type] || []) fn(event || {}); },
  };
}

// Стенд: поддельные document/окно, подмена таймеров и «серверной» части.
function stand(options = {}) {
  const { permsReady = true, hash = '', withWindow = false } = options;
  const nodes = new Map();
  const calls = { switchTab: [], opened: 0, closed: 0, errors: [], intervals: [], cleared: [], replaced: [] };
  const docListeners = {};

  const body = el('body');
  body.dataset = { permsReady: permsReady ? '1' : '0' };

  const document = {
    visibilityState: 'visible',
    body: body,
    getElementById(id) { return nodes.get(id) || null; },
    createElement(tag) { const node = el(); node.tagName = String(tag).toUpperCase(); return node; },
    querySelectorAll() { return []; },
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    dispatchEvent(event) { for (const fn of docListeners[event.type] || []) fn(event); return true; },
  };

  const tabChat = el('tab-chat');
  nodes.set('tab-chat', tabChat);
  // Кнопка «Выход» в шапке чата (жалоба владельца 04.12.2026).
  const chatClose = el('chatClose');
  nodes.set('chatClose', chatClose);

  // Штатное переключение вкладок: как в core/19-navigation.js — сначала гасит
  // все вкладки, потом включает нужную. Здесь только то, что видит chat.js.
  globalThis.switchTab = (name) => {
    calls.switchTab.push(name);
    tabChat.classList.remove('active');
    if (name === 'chat') tabChat.classList.add('active');
  };

  globalThis.document = document;
  // Жалоба №72 (05.12.2026): якорь #chat одноразовый. Модуль гасит его через
  // history.replaceState, поэтому стенд запоминает такие вызовы.
  globalThis.location = { hash: hash, pathname: '/index-working-test.html', search: '' };
  globalThis.history = {
    replaceState(_state, _title, url) {
      calls.replaced.push(url);
      globalThis.location.hash = '';
    },
  };
  globalThis.addEventListener = () => {};
  globalThis.removeEventListener = () => {};
  globalThis.setInterval = (fn, ms) => { calls.intervals.push({ fn, ms }); return calls.intervals.length; };
  globalThis.clearInterval = (id) => { calls.cleared.push(id); };
  globalThis.setTimeout = () => 0;
  globalThis.hasTabAccess = (name) => name === 'chat';
  globalThis.hasPermission = () => true;
  globalThis.showError = (message) => { calls.errors.push(message); };
  delete globalThis.wtChatWindow;
  delete globalThis.wtChat;

  if (withWindow) {
    globalThis.wtChatWindow = {
      open() { calls.opened += 1; tabChat.classList.add('active'); fireWindow(true); return true; },
      close() { calls.closed += 1; tabChat.classList.remove('active'); fireWindow(false); },
      isOpen() { return false; },
    };
  }

  function fireWindow(open) {
    document.dispatchEvent({ type: 'wt-chat-window', detail: { open: open } });
  }

  return {
    calls, tabChat, chatClose, body, fireWindow,
    poll() { return calls.intervals.filter(item => item.ms === 3000).length; },
    restore() {
      delete globalThis.document; delete globalThis.location; delete globalThis.history;
      delete globalThis.addEventListener; delete globalThis.removeEventListener;
      delete globalThis.setInterval; delete globalThis.clearInterval; delete globalThis.setTimeout;
      delete globalThis.hasTabAccess; delete globalThis.hasPermission;
      delete globalThis.showError; delete globalThis.wtChatWindow; delete globalThis.wtChat;
    },
  };
}

// Дождаться хвостов промисов ленты: refresh() и prime() уходят в сеть
// асинхронно, и без этого стенд снимается у них из-под ног.
function flush() { return new Promise(resolve => setImmediate(resolve)); }

// Модуль — обычная IIFE; текст выполняем заново на каждый случай.
function load() {
  const log = console.log;
  console.log = () => {}; // «[chat] ✅ Общий чат готов» в выводе теста не нужен
  try { new Function(readFileSync(source, 'utf8'))(); } finally { console.log = log; }
  return globalThis.wtChat;
}

test('без модуля окна переход по #chat открывает вкладку, а не пустоту', async () => {
  const bench = stand({ hash: '#chat' });
  try {
    load();
    assert.deepEqual(bench.calls.switchTab, ['chat'], 'вкладку открыл штатный switchTab');
    assert.equal(bench.tabChat.classList.contains('active'), true, '#tab-chat получил active');
    assert.equal(bench.poll(), 1, 'опрос ленты включён');
  } finally { await flush(); bench.restore(); }
});

test('без модуля окна wtChat.render() тоже открывает вкладку', async () => {
  const bench = stand();
  try {
    const chat = load();
    chat.render();
    assert.deepEqual(bench.calls.switchTab, ['chat']);
    assert.equal(bench.tabChat.classList.contains('active'), true);
    assert.equal(bench.poll(), 1, 'опрос ленты включён');
  } finally { await flush(); bench.restore(); }
});

test('с модулем окна switchTab(chat) открывает окно и не переключает вкладку', async () => {
  const bench = stand({ withWindow: true });
  try {
    load();
    globalThis.switchTab('chat');
    assert.equal(bench.calls.opened, 1, 'окно открыто');
    assert.deepEqual(bench.calls.switchTab, [], 'штатный switchTab не вызывался');
    assert.equal(bench.poll(), 1, 'лента включилась по событию окна');
    bench.fireWindow(false);
    assert.ok(bench.calls.cleared.length > 0, 'закрытие окна снимает опрос');
  } finally { await flush(); bench.restore(); }
});

test('пока права не загружены, нажатие на чат показывает подсказку', async () => {
  const bench = stand({ permsReady: false, withWindow: true });
  try {
    load();
    globalThis.switchTab('chat');
    assert.deepEqual(bench.calls.errors, ['Подождите, идёт загрузка прав...']);
    assert.equal(bench.calls.opened, 0, 'окно не открылось');
    assert.deepEqual(bench.calls.switchTab, [], 'штатная логика не сработала второй раз');
    assert.equal(bench.tabChat.classList.contains('active'), false, 'вкладка не открыта');
  } finally { await flush(); bench.restore(); }
});

test('пока права не загружены, open() тоже не открывает окно молча', async () => {
  const bench = stand({ permsReady: false, withWindow: true });
  try {
    const chat = load();
    chat.render();
    assert.deepEqual(bench.calls.errors, ['Подождите, идёт загрузка прав...']);
    assert.equal(bench.calls.opened, 0, 'окно не открылось');
    assert.equal(bench.poll(), 0, 'опрос не включился');
  } finally { await flush(); bench.restore(); }
});

// Жалоба №1 (04.12.2026): «Внутри чата нет кнопки Выход, нужно сделать
// обязательно». Кнопка живёт в шапке окна и закрывает его тем же путём, что и
// сворачивание в плавающую иконку.
test('кнопка «Выход» закрывает окно чата', async () => {
  const bench = stand({ withWindow: true });
  try {
    const chat = load();
    globalThis.switchTab('chat');
    assert.equal(bench.calls.opened, 1, 'окно открыто');
    bench.chatClose.fire('click');
    assert.equal(bench.calls.closed, 1, 'кнопка «Выход» закрыла окно');
  } finally { await flush(); bench.restore(); }
});

// Жалоба №72 (05.12.2026): «При обновлении страницы открывается чат. Такого
// быть не должно, потому что он был закрыт перед началом обновления».
//
// Якорь #chat ставит push-уведомление, когда приложение было закрыто. Он
// ОДНОРАЗОВЫЙ: после первого открытия его надо снять, иначе каждое обновление
// снова открывает чат.
test('#chat открывает окно один раз и сразу снимает якорь', async () => {
  const bench = stand({ hash: '#chat', withWindow: true });
  try {
    load();
    assert.equal(bench.calls.opened, 1, 'окно открыто по якорю');
    assert.equal(bench.calls.replaced.length, 1, 'якорь снят через history.replaceState');
    assert.equal(bench.calls.replaced[0], '/index-working-test.html', 'адрес без якоря');
    assert.equal(globalThis.location.hash, '', 'в адресе больше нет #chat');
  } finally { await flush(); bench.restore(); }
});

test('после закрытия окна якоря в адресе нет — reload не откроет чат', async () => {
  const bench = stand({ hash: '#chat', withWindow: true });
  try {
    load();
    bench.fireWindow(false);
    assert.equal(globalThis.location.hash, '', 'закрытие не оставляет #chat');
    // Повторная загрузка того же адреса: якоря нет — окно не открывается.
    const again = stand({ hash: globalThis.location.hash, withWindow: true });
    try {
      load();
      assert.equal(again.calls.opened, 0, 'без якоря окно не открывается само');
    } finally { await flush(); again.restore(); }
  } finally { await flush(); bench.restore(); }
});

test('закрытие чата снимает якорь, даже если его поставили до открытия', async () => {
  const bench = stand({ hash: '#chat', withWindow: true });
  try {
    const chat = load();
    // Якорь вернулся (например, из истории браузера) — close() обязан его снять.
    globalThis.location.hash = '#chat';
    chat.close();
    assert.equal(globalThis.location.hash, '', 'close() снял якорь');
  } finally { await flush(); bench.restore(); }
});

test('без якоря #chat при загрузке окно не открывается', async () => {
  const bench = stand({ withWindow: true });
  try {
    load();
    assert.equal(bench.calls.opened, 0, 'обычная загрузка чат не открывает');
  } finally { await flush(); bench.restore(); }
});
