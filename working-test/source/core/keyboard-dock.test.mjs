// Нижнее меню и экранная клавиатура (жалоба №89, 06.12.2026).
// В APK (Android WebView с adjustResize) клавиатура уменьшает окно, и меню,
// закреплённое внизу, поднимается вместе с ней: занята половина экрана, в
// таблице видно три строки. В обычном Chrome клавиатура накрывает страницу,
// поэтому там всё было нормально. Пока клавиатура открыта, меню прячется
// (body.kb-open), а полноэкранный табель занимает освободившееся место.
// Запуск: node --test working-test/source/core/keyboard-dock.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '29-keyboard-dock.js'), 'utf8');

function load() {
  const context = vm.createContext({});
  vm.runInContext(source, context, { filename: '29-keyboard-dock.js' });
  return vm.runInContext('WorkingTestKeyboardDock', context);
}

test('Chrome: клавиатура уменьшает только видимую область — меню прячется', () => {
  const dock = load();
  // Макет 852, видимая область над клавиатурой 380.
  assert.equal(dock.keyboardOpen({ base: 852, layout: 852, visual: 380 }), true);
  assert.equal(dock.keyboardOpen({ base: 852, layout: 852, visual: 852 }), false);
});

test('WebView adjustResize: окно ниже обычного и поле в фокусе — меню прячется', () => {
  const dock = load();
  assert.equal(dock.keyboardOpen({ base: 852, layout: 390, visual: 390, editable: true }), true);
  // Та же просадка без поля в фокусе — это изменение размера окна, а не
  // клавиатура: меню остаётся.
  assert.equal(dock.keyboardOpen({ base: 852, layout: 390, visual: 390, editable: false }), false);
});

test('клавиатура закрыта и небольшая просадка — меню на месте', () => {
  const dock = load();
  assert.equal(dock.keyboardOpen({ base: 852, layout: 852, visual: 852, editable: true }), false);
  // Адресная строка браузера прячется — это не клавиатура.
  assert.equal(dock.keyboardOpen({ base: 852, layout: 800, visual: 800, editable: true }), false);
  assert.equal(dock.keyboardOpen({}), false);
});

test('обычная высота не уменьшается от клавиатуры и пересчитывается при повороте', () => {
  const dock = load();
  let state = dock.nextBase({}, { layout: 852, width: 393 });
  assert.equal(state.base, 852);
  assert.equal(state.width, 393);
  // Клавиатура: макет просел, база остаётся прежней.
  state = dock.nextBase(state, { layout: 390, width: 393 });
  assert.equal(state.base, 852, 'клавиатура не должна уменьшать базу');
  // Клавиатура закрылась.
  state = dock.nextBase(state, { layout: 852, width: 393 });
  assert.equal(state.base, 852);
  // Поворот экрана: ширина другая — база пересчитывается.
  state = dock.nextBase(state, { layout: 393, width: 852 });
  assert.equal(state.base, 393, 'поворот: база — новая высота окна');
  assert.equal(state.width, 852);
});

test('печатают только поля ввода: кнопка и пустое место — не клавиатура', () => {
  const dock = load();
  assert.equal(dock.editable({ tagName: 'INPUT' }), true);
  assert.equal(dock.editable({ tagName: 'textarea' }), true);
  assert.equal(dock.editable({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(dock.editable({ tagName: 'BUTTON' }), false);
  assert.equal(dock.editable(null), false);
});

// Проверка подключения: класс kb-open ставится и снимается по событиям окна.
function harness(initial) {
  const listeners = {};
  const classes = new Set();
  const doc = {
    activeElement: initial.active || null,
    body: { classList: { toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); } } },
    addEventListener(type, fn) { (listeners['doc:' + type] = listeners['doc:' + type] || []).push(fn); }
  };
  const win = {
    innerHeight: initial.layout,
    innerWidth: initial.width || 393,
    visualViewport: initial.visual === undefined ? null : { height: initial.visual, addEventListener(type, fn) { (listeners['vv:' + type] = listeners['vv:' + type] || []).push(fn); } },
    addEventListener(type, fn) { (listeners['win:' + type] = listeners['win:' + type] || []).push(fn); }
  };
  const dock = load();
  const attached = dock.attach(win, doc);
  const fire = (key, event) => (listeners[key] || []).forEach(fn => fn(event || {}));
  return { dock, win, doc, classes, attached, fire, listeners };
}

test('attach: клавиатура открылась и закрылась — меню прячется и возвращается', () => {
  const app = harness({ layout: 852, visual: 852, active: { tagName: 'BODY' } });
  assert.equal(app.classes.has('kb-open'), false, 'сразу после запуска меню на месте');

  app.doc.activeElement = { tagName: 'INPUT' };
  app.win.innerHeight = 390;
  app.fire('win:resize');
  assert.equal(app.classes.has('kb-open'), true, 'клавиатура открыта — меню спрятано');

  app.win.innerHeight = 852;
  app.doc.activeElement = { tagName: 'BODY' };
  app.fire('win:resize');
  assert.equal(app.classes.has('kb-open'), false, 'клавиатура закрыта — меню вернулось');
});

test('attach: в Chrome клавиатуру видно по видимой области, без события resize окна', () => {
  const app = harness({ layout: 852, visual: 852, active: { tagName: 'INPUT' } });
  app.win.visualViewport.height = 380;
  app.fire('vv:resize');
  assert.equal(app.classes.has('kb-open'), true);
  app.win.visualViewport.height = 852;
  app.fire('vv:resize');
  assert.equal(app.classes.has('kb-open'), false);
});
