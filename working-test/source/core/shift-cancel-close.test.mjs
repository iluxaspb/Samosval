// Лист управления сменой (19-navigation.js): «Отменить закрытие» для смены в
// состоянии closing.
//
// Настоящий файл навигации грузится в vm, как в сборке. Окружение — фейковый
// DOM и фейковый v2-мост: проверяется фактическая разметка листа и фактическая
// команда, ушедшая в транспорт, а не «функция вызвалась».
//
// Запуск: node --test working-test/source/core/shift-cancel-close.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = fileURLToPath(new URL('./', import.meta.url));

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.style = {};
    this.dataset = {};
    this.attrs = {};
    this.listeners = {};
    this._text = '';
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    const classes = new Set();
    this.classList = {
      add: name => classes.add(name),
      remove: name => classes.delete(name),
      contains: name => classes.has(name),
      toggle: (name, on) => (on === false ? classes.delete(name) : classes.add(name))
    };
    this._classes = classes;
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
  addEventListener(type, handler) { (this.listeners[type] || (this.listeners[type] = [])).push(handler); }
  dispatch(type, event) { return Promise.all((this.listeners[type] || []).map(handler => handler(event))); }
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

function byText(root, text) {
  return findAll(root, node => node.textContent === text && !node.children.length);
}

// Смена в закрытии: сервер отдаёт state closing и closing: true.
const CLOSING_SHIFT = {
  shiftId: 'shift_closing', state: 'closing', closing: true,
  objectId: 'object_1', objectName: 'Невский проспект',
  workDate: '2026-12-01', shiftType: 'day',
  ownerUid: 'u_owner', startedByUid: 'u_owner'
};

function makeWorld({ rows = [CLOSING_SHIFT], cancelResponse, confirmResult = true } = {}) {
  const calls = { cancelClose: [], confirm: [] };
  const ids = {
    shiftManagementModal: new FakeElement('div'),
    shiftManagementBody: new FakeElement('div'),
    shiftManagementBtn: new FakeElement('button')
  };
  // Все созданные узлы: после успешной отмены лист перерисовывается, и
  // сообщение «Закрытие отменено» остаётся только в прежнем узле статуса.
  const created = [];
  const document = {
    getElementById: id => ids[id] || null,
    createElement: tag => {
      const node = new FakeElement(tag);
      created.push(node);
      return node;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    body: { classList: { add() {}, remove() {}, toggle() {} } }
  };
  const window = {
    document,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    location: { reload() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { onLine: true },
    setTimeout,
    clearTimeout,
    // Навигация заводит служебные таймеры (обновление синхронизации).
    // В тесте они не нужны: подменяем пустыми, чтобы vm не падал.
    setInterval: () => 0,
    clearInterval: () => {},
    showConfirmModal(title, message, options) {
      calls.confirm.push({ title, message, options });
      return Promise.resolve(confirmResult);
    }
  };
  window.window = window;
  const context = vm.createContext(window);
  // Модули, на которые навигация опирается, — настоящие файлы сборки.
  for (const name of ['44-shift-management.js']) {
    vm.runInContext(readFileSync(here + name, 'utf8'), context, { filename: here + name });
  }
  const store = {
    visibleShifts: () => rows.map(row => ({ ...row })),
    activeShiftId: () => 'shift_closing',
    context: shiftId => ({
      shiftId,
      revisions: { shift: 5 },
      snapshot: {
        shift: { ...(rows[0] || CLOSING_SHIFT) },
        members: [{ uid: 'u_owner', revision: 1 }],
        logs: []
      }
    }),
    projectActiveContextToLegacyState() {},
    subscribe() { return () => {}; }
  };
  const transport = {
    cancelClose: async input => {
      calls.cancelClose.push(input);
      return cancelResponse || { ok: true, operationId: input.operationId, result: { state: 'active' } };
    }
  };
  // v2-мост: навигация берёт его через глобальную nasV2Shifts().
  window.nasV2Shifts = () => ({ store, transport, handle: { close() {}, wake() {} }, epoch: 1 });
  window.WorkingTestShiftSelector = {
    createShiftSelector: () => ({
      render() {}, destroy() {}, refreshBadges() {}, activeShiftId: () => 'shift_closing'
    })
  };
  // Остальное окружение приложения — ровно то, что нужно листу.
  window.state = { objects: [{ id: 'object_1', name: 'Невский проспект' }], users: [] };
  window.settings = { cycleMinutes: 30 };
  window.currentUid = 'u_owner';
  window.currentUserRole = 'foreman';
  window.currentUserStatus = 'active';
  window.permissionsLoaded = true;
  window.hasPermission = () => true;
  window.hasTabAccess = () => true;
  window.getUserName = () => 'Пётр';
  window.sanitizeName = value => value;
  window.renderAll = () => {};
  window.showError = () => {};
  window.showToastEl = () => {};
  // Служебные функции приложения, которые навигация зовёт на верхнем уровне
  // (синхронизация, очередь отправки). Листу управления они не нужны.
  window.updateSyncUI = () => {};
  window.offlineReplayJournal = () => {};
  window.offlineTransportRecovered = () => {};
  window.runMaxQueue = () => {};
  window.loadMaxQueue = () => {};
  window.preloadTabelV2Modules = () => {};
  window.toggleVolInput = () => {};
  window.showConfirmModal = window.showConfirmModal;
  vm.runInContext(readFileSync(here + '19-navigation.js', 'utf8'), context, { filename: here + '19-navigation.js' });
  return { window, calls, created, body: ids.shiftManagementBody, modal: ids.shiftManagementModal };
}

test('смена в закрытии: в листе есть «Отменить закрытие», закрывать нечего', () => {
  const world = makeWorld();
  world.window.openShiftManagement();
  assert.ok(world.modal.classList.contains('open'), 'лист открылся');
  const cancel = byText(world.body, 'Отменить закрытие');
  assert.equal(cancel.length, 1, 'кнопка отмены закрытия одна');
  // Кнопка закрытия и поля материала спрятаны: смена уже закрывается.
  assert.equal(byText(world.body, 'Закрыть смену').length, 0, 'второго «Закрыть смену» нет');
  assert.match(world.body.textContent, /Смена закрывается/);
});

test('отмена закрытия спрашивает точным текстом и уходит командой cancelClose', async () => {
  const world = makeWorld();
  world.window.openShiftManagement();
  const button = byText(world.body, 'Отменить закрытие')[0];
  await button.dispatch('click');

  assert.equal(world.calls.confirm.length, 1, 'одно окно подтверждения');
  const confirm = world.calls.confirm[0];
  assert.equal(confirm.title, 'Отменить закрытие');
  assert.equal(
    confirm.message,
    'Отменить закрытие смены «Невский проспект, День»? Смена снова станет рабочей, участники смогут присоединяться.'
  );
  assert.equal(confirm.options.confirmLabel, 'Отменить закрытие');
  assert.equal(confirm.options.cancelLabel, 'Оставить как есть');
  assert.deepEqual(world.calls.cancelClose.map(call => call.shiftId), ['shift_closing'],
    'команда ушла в транспорт v2 ровно один раз');
  // После успеха лист перерисовывается под новое состояние смены, поэтому
  // сообщение ищем в узле статуса, который был создан в этом открытии листа.
  const status = world.created.filter(node => node.className.includes('shift-management-status'));
  assert.ok(status.some(node => /Закрытие отменено/.test(node.textContent)),
    'человек видит подтверждение успеха: ' + status.map(node => node.textContent).join('|'));
});

test('отказ «Оставить как есть» не отправляет команду', async () => {
  const world = makeWorld({ confirmResult: false });
  world.window.openShiftManagement();
  await byText(world.body, 'Отменить закрытие')[0].dispatch('click');
  assert.equal(world.calls.confirm.length, 1, 'вопрос задан');
  assert.deepEqual(world.calls.cancelClose, [], 'без согласия команда не уходит');
});

test('ошибка сервера объясняется понятным текстом, а не общим', async () => {
  const world = makeWorld({
    cancelResponse: { ok: false, error: { code: 'close-cancel-blocked', details: {} } }
  });
  world.window.openShiftManagement();
  await byText(world.body, 'Отменить закрытие')[0].dispatch('click');
  assert.match(world.body.textContent, /Отменить закрытие нельзя: архив уже публикуется/);
});

test('обычная смена: отмены закрытия в листе нет, есть «Закрыть смену»', () => {
  const world = makeWorld({ rows: [{ ...CLOSING_SHIFT, state: 'active', closing: false }] });
  world.window.openShiftManagement();
  assert.equal(byText(world.body, 'Отменить закрытие').length, 0);
  // «Закрыть смену» — заголовок раздела и кнопка действия.
  assert.ok(byText(world.body, 'Закрыть смену').length >= 1, 'закрытие доступно');
});
