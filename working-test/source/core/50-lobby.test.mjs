// Приветственный экран «Лобби» (50-lobby.js) — контракт design
// «Правила интерфейса» и «Обязательные окна подтверждения» (30.11.2026).
//
// Проверяем тот самый classic script, который уходит в сборку: файл грузится в
// vm без сети, DOM передаётся фейковый (jsdom в репозитории не установлен),
// транспорт и журнал — шпионы, которые записывают фактические аргументы.
//
// Запуск: node --test working-test/source/core/50-lobby.test.mjs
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

// Фейковый DOM: ровно те операции, которые нужны экрану.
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
  // Значок связи в шапке: на него лобби ставит кружок заявок.
  const nodes = { hdrConnBtn: new FakeElement('button') };
  return { createElement: tag => new FakeElement(tag), getElementById: id => nodes[id] || null, nodes };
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

function byAction(root, action) {
  return findAll(root, node => node.dataset && node.dataset.action === action);
}

const DAY = {
  shiftId: 'shift_a', state: 'active', objectId: 'object_1', objectName: 'Сетевая ул.',
  workDate: '2026-11-30', shiftType: 'day', ownerName: 'Пётр', ownerUid: 'u_owner',
  memberCount: 4, joinState: 'can-request'
};
const NIGHT = {
  shiftId: 'shift_b', state: 'active', objectId: 'object_2', objectName: 'Объект 2',
  workDate: '2026-11-30', shiftType: 'night', ownerName: 'Сергей', ownerUid: 'u_other',
  memberCount: 2, joinState: 'can-request'
};

function makeHarness(overrides) {
  const opts = overrides || {};
  const calls = { confirm: [], command: [], enqueue: [], notify: [], open: [], section: [] };
  let confirmResult = opts.confirmResult !== false;
  const mount = new FakeElement('div');
  const headerMount = new FakeElement('div');
  const popupMount = new FakeElement('div');
  const transport = {
    command(settings) {
      calls.command.push(settings);
      return Promise.resolve({ ok: true, result: {} });
    },
    listShifts() {
      return Promise.resolve({ ok: true, items: opts.items || [DAY, NIGHT] });
    }
  };
  const journal = {
    enqueue(command) { calls.enqueue.push(command); return { ok: true }; }
  };
  const doc = makeDoc();
  const lobby = lobbyApi.createLobby({
    doc,
    mount,
    headerMount,
    popupMount,
    transport: opts.transport || transport,
    journal,
    now: () => 1700000000000,
    online: () => opts.online !== false,
    currentUser: () => opts.user || { uid: 'u_me', displayName: 'Иван', role: 'lopater' },
    confirm: (title, message, options) => {
      calls.confirm.push({ title, message, options });
      return Promise.resolve(confirmResult);
    },
    notify: (message, isError) => calls.notify.push({ message, isError }),
    describeError: () => 'Понятная ошибка',
    onOpenShift: row => calls.open.push(row),
    onSection: id => calls.section.push(id),
    onLogout: opts.onLogout,
    activeShiftId: opts.activeShiftId === undefined ? undefined : () => opts.activeShiftId,
    fetchIncoming: opts.fetchIncoming
  });
  return {
    lobby, calls, mount, headerMount, popupMount, transport, doc,
    setConfirmResult(value) { confirmResult = value; }
  };
}

// ---------- чистые правила ----------

test('состояние кнопки совпадает с правилами дизайна', () => {
  const cases = [
    ['member', 'Войти', true],
    ['pending', 'Ждём одобрения', false],
    ['can-request', 'Присоединиться', true],
    ['bypass', 'Войти без заявки', true],
    ['blocked', 'Вход закрыт', false]
  ];
  for (const [state, label, enabled] of cases) {
    const button = lobbyApi.buttonFor({ shiftId: 's', joinState: state });
    assert.equal(button.state, state);
    assert.equal(button.label, label);
    assert.equal(button.enabled, enabled);
  }
});

test('подпись смены и тексты окон — точные, по-русски', () => {
  assert.equal(lobbyApi.shiftName(DAY), 'Сетевая ул., День');
  assert.equal(lobbyApi.accusative('Иван'), 'Ивана');
  assert.equal(lobbyApi.accusative('Анна'), 'Анну');
  assert.equal(
    lobbyApi.switchQuestion(DAY, NIGHT),
    'Вы в смене «Сетевая ул., День». Выйти из неё и войти в «Объект 2, Ночь»? '
      + 'В этой смене вы больше не работаете, вернуться можно по новой заявке.'
  );
  const request = { uid: 'u2', displayName: 'Иван', targetRole: 'foreman', shift: DAY };
  assert.equal(
    lobbyApi.approveQuestion(request),
    'Добавить Ивана (Прораб) в смену «Сетевая ул., День»? Он сразу увидит Линию и сможет работать.'
  );
  assert.equal(
    lobbyApi.rejectQuestion(request, 'now'),
    'Отклонить заявку Ивана? Он сможет попроситься снова.'
  );
  assert.equal(
    lobbyApi.rejectQuestion(request, 'shift'),
    'Отклонить заявку Ивана до конца смены? Больше он попроситься в эту смену не сможет.'
  );
});

test('наблюдателя решает только администратор', () => {
  const viewerRequest = { uid: 'v1', targetRole: 'viewer', shiftOwnerUid: 'u_owner', canDecide: undefined };
  assert.equal(lobbyApi.canDecideRequest(viewerRequest, { uid: 'u_owner', role: 'foreman' }), false);
  assert.equal(lobbyApi.canDecideRequest(viewerRequest, { uid: 'u_sr', role: 'senior_foreman' }), false);
  assert.equal(lobbyApi.canDecideRequest(viewerRequest, { uid: 'u_admin', role: 'admin' }), true);
  // Явное решение сервера важнее локального правила.
  assert.equal(lobbyApi.canDecideRequest({ canDecide: false, targetRole: 'foreman' }, { role: 'admin' }), false);
});

// ---------- состав экрана ----------

test('экран рисует смены с датой, типом, хозяином и числом участников', () => {
  const h = makeHarness();
  h.lobby.setShifts([DAY, NIGHT]);
  const screen = h.lobby.render();

  const cards = byClass(screen, 'lobby-shift');
  assert.equal(cards.length, 2);
  assert.equal(byClass(cards[0], 'lobby-shift-name')[0].textContent, 'Сетевая ул.');
  assert.match(byClass(cards[0], 'lobby-shift-meta')[0].textContent, /30\.11\.2026/);
  assert.match(byClass(cards[0], 'lobby-shift-meta')[0].textContent, /День/);
  assert.match(byClass(cards[0], 'lobby-shift-meta')[0].textContent, /хозяин: Пётр/);
  assert.match(byClass(cards[0], 'lobby-shift-meta')[0].textContent, /участников: 4/);

  const buttons = byClass(screen, 'lobby-btn-shift');
  assert.deepEqual(buttons.map(node => node.textContent), ['Присоединиться', 'Присоединиться']);
  assert.equal(buttons[0].disabled, false);
});

test('кнопка «Ждём одобрения» неактивна, «Вход закрыт» тоже', () => {
  const h = makeHarness();
  h.lobby.setShifts([
    Object.assign({}, DAY, { joinState: 'pending' }),
    Object.assign({}, NIGHT, { joinState: 'blocked' })
  ]);
  const screen = h.lobby.render();
  const buttons = byClass(screen, 'lobby-btn-shift');
  assert.equal(buttons[0].textContent, 'Ждём одобрения');
  assert.equal(buttons[0].disabled, true);
  assert.equal(buttons[1].textContent, 'Вход закрыт');
  assert.equal(buttons[1].disabled, true);
});

test('блок «Заявки в мои смены» видят только хозяин, старший прораб и админ', () => {
  const incoming = [{ uid: 'u2', displayName: 'Иван', targetRole: 'foreman', shiftId: 'shift_a', shift: DAY, canDecide: true }];

  const worker = makeHarness({ user: { uid: 'u_me', displayName: 'Иван', role: 'lopater' } });
  worker.lobby.setShifts([DAY]);
  worker.lobby.setIncoming(incoming);
  assert.equal(byClass(worker.lobby.render(), 'lobby-incoming').length, 0);

  const owner = makeHarness({ user: { uid: 'u_owner', displayName: 'Пётр', role: 'foreman' } });
  owner.lobby.setShifts([DAY]);
  owner.lobby.setIncoming(incoming);
  const ownerScreen = owner.lobby.render();
  assert.equal(byClass(ownerScreen, 'lobby-incoming').length, 1);
  assert.equal(byAction(ownerScreen, 'approve').length, 1);
  assert.equal(byAction(ownerScreen, 'reject-shift').length, 1);

  const admin = makeHarness({ user: { uid: 'u_admin', displayName: 'Админ', role: 'admin' } });
  admin.lobby.setShifts([DAY]);
  admin.lobby.setIncoming(incoming);
  assert.equal(byClass(admin.lobby.render(), 'lobby-incoming').length, 1);
});

test('наблюдатель в списке заявок виден админу, но кнопки решает сервер', () => {
  const viewerRequest = { uid: 'v1', displayName: 'Ольга', targetRole: 'viewer', shiftId: 'shift_a', shift: DAY, canDecide: false };
  const admin = makeHarness({ user: { uid: 'u_admin', displayName: 'Админ', role: 'admin' } });
  admin.lobby.setShifts([DAY]);
  admin.lobby.setIncoming([viewerRequest]);
  const screen = admin.lobby.render();
  assert.equal(byClass(screen, 'lobby-incoming').length, 1);
  assert.equal(byAction(screen, 'approve').length, 0);
  assert.match(screen.textContent, /Решает администратор/);
});

test('разделы без смены зависят от роли, Линия и рейсы закрыты', () => {
  const worker = makeHarness({ user: { uid: 'u_me', displayName: 'Иван', role: 'lopater' } });
  worker.lobby.setShifts([]);
  const workerScreen = worker.lobby.render();
  const workerSections = byClass(workerScreen, 'lobby-section-btn').map(node => node.dataset.section);
  assert.deepEqual(workerSections, ['games', 'settings']);
  assert.match(workerScreen.textContent, /Линия и рейсы откроются после входа в смену/);

  const admin = makeHarness({ user: { uid: 'u_admin', displayName: 'Админ', role: 'admin' } });
  admin.lobby.setShifts([]);
  const adminSections = byClass(admin.lobby.render(), 'lobby-section-btn').map(node => node.dataset.section);
  assert.ok(adminSections.includes('admin'));
  assert.ok(adminSections.includes('timesheet_history'));
  assert.ok(adminSections.includes('directories'));
});

// ---------- подтверждение смены смены ----------

test('вход в другую смену спрашивает крупным окном и сначала выходит из текущей', async () => {
  const h = makeHarness({ activeShiftId: 'shift_a' });
  h.lobby.setShifts([Object.assign({}, DAY, { joinState: 'member' }), NIGHT]);

  const result = await h.lobby.switchTo(NIGHT);
  assert.equal(result.ok, true);
  assert.equal(h.calls.confirm.length, 1);
  assert.equal(h.calls.confirm[0].title, 'Сменить смену');
  assert.equal(
    h.calls.confirm[0].message,
    'Вы в смене «Сетевая ул., День». Выйти из неё и войти в «Объект 2, Ночь»? '
      + 'В этой смене вы больше не работаете, вернуться можно по новой заявке.'
  );
  assert.equal(h.calls.confirm[0].options.confirmLabel, 'Выйти и войти');
  assert.equal(h.calls.confirm[0].options.cancelLabel, 'Остаться');

  assert.equal(h.calls.command.length, 2);
  assert.equal(h.calls.command[0].method, 'DELETE');
  assert.equal(h.calls.command[0].path, '/api/v2/shifts/shift_a/members/u_me');
  assert.equal(h.calls.command[1].method, 'POST');
  assert.equal(h.calls.command[1].path, '/api/v2/shifts/shift_b/join-requests');
});

test('«Остаться» отменяет переход: ни одной команды', async () => {
  const h = makeHarness({ activeShiftId: 'shift_a', confirmResult: false });
  h.lobby.setShifts([Object.assign({}, DAY, { joinState: 'member' }), NIGHT]);
  const result = await h.lobby.switchTo(NIGHT);
  assert.equal(result.cancelled, true);
  assert.equal(h.calls.command.length, 0);
});

test('участник открытой смены при входе остаётся на рабочем экране', () => {
  const opened = [];
  const h = makeHarness({ user: { uid: 'u_me', displayName: 'Иван', role: 'foreman' } });
  h.lobby.start();
  h.lobby.setShifts([Object.assign({}, DAY, { joinState: 'member' })]);
  h.lobby.setActiveShift('shift_a');
  // Решение владельца 01.12.2026: после обновления страницы участник смены
  // возвращается на рабочий экран, а не в приветственный список.
  assert.equal(h.mount.hidden, true);
  // Явное «Сменить смену» лобби открывает.
  h.lobby.show();
  assert.equal(h.mount.hidden, false);
});

test('«Сменить смену» не закрывается следующим опросом списка', () => {
  const h = makeHarness({ activeShiftId: 'shift_a' });
  h.lobby.setShifts([Object.assign({}, DAY, { joinState: 'member' })]);
  h.lobby.hide();
  assert.equal(h.mount.hidden, true);
  h.lobby.show();
  assert.equal(h.mount.hidden, false);
  // Новый список пришёл, пока человек выбирает: лобби остаётся открытым.
  h.lobby.setShifts([Object.assign({}, DAY, { joinState: 'member' })]);
  assert.equal(h.mount.hidden, false);
});

test('старший прораб входит без заявки командой участия', async () => {
  const h = makeHarness({ user: { uid: 'u_sr', displayName: 'Сергей', role: 'senior_foreman' } });
  h.lobby.setShifts([Object.assign({}, DAY, { joinState: 'bypass' })]);
  const result = await h.lobby.joinShift(Object.assign({}, DAY, { joinState: 'bypass' }));
  assert.equal(result.ok, true);
  assert.equal(h.calls.command[0].method, 'POST');
  assert.equal(h.calls.command[0].path, '/api/v2/shifts/shift_a/members');
  assert.equal(h.calls.command[0].body.uid, 'u_sr');
  assert.equal(h.calls.open.length, 1);
});

test('администратор открывает любую смену без записи в участники', async () => {
  const h = makeHarness({ user: { uid: 'u_admin', displayName: 'Админ', role: 'admin' } });
  const result = await h.lobby.joinShift(Object.assign({}, DAY, { joinState: 'bypass' }));
  assert.equal(result.ok, true);
  assert.equal(h.calls.command.length, 0);
  assert.equal(h.calls.open.length, 1);
});

// ---------- офлайн-заявка ----------

test('без связи заявка уходит в очередь и не отправляется командой', async () => {
  const h = makeHarness({ online: false });
  h.lobby.setShifts([DAY]);
  const result = await h.lobby.requestJoin(DAY);
  assert.equal(result.queued, true);
  assert.equal(h.calls.command.length, 0);
  assert.equal(h.calls.enqueue.length, 1);
  assert.equal(h.calls.enqueue[0].commandType, 'join-request');
  assert.equal(h.calls.enqueue[0].shiftId, 'shift_a');
  assert.equal(h.calls.enqueue[0].protocolVersion, 2);
  assert.equal(h.lobby.state().myRequests.length, 1);
  assert.match(h.calls.notify[0].message, /Нет связи/);
});

test('со связью «Присоединиться» отправляет заявку на сервер', async () => {
  const h = makeHarness();
  h.lobby.setShifts([DAY]);
  const result = await h.lobby.requestJoin(DAY);
  assert.equal(result.ok, true);
  assert.equal(h.calls.enqueue.length, 0);
  assert.equal(h.calls.command.length, 1);
  assert.equal(h.calls.command[0].method, 'POST');
  assert.equal(h.calls.command[0].path, '/api/v2/shifts/shift_a/join-requests');
});

// ---------- одобрение и отказ ----------

test('одобрение идёт через окно с точным текстом и путём', async () => {
  const h = makeHarness({ user: { uid: 'u_owner', displayName: 'Пётр', role: 'foreman' } });
  const request = { uid: 'u2', displayName: 'Иван', targetRole: 'foreman', shiftId: 'shift_a', shift: DAY, canDecide: true };
  h.lobby.setShifts([DAY]);
  h.lobby.setIncoming([request]);
  const result = await h.lobby.approve(request);
  assert.equal(result.ok, true);
  assert.equal(h.calls.confirm.length, 1);
  assert.equal(
    h.calls.confirm[0].message,
    'Добавить Ивана (Прораб) в смену «Сетевая ул., День»? Он сразу увидит Линию и сможет работать.'
  );
  assert.equal(h.calls.confirm[0].options.confirmLabel, 'Добавить');
  assert.equal(h.calls.command[0].path, '/api/v2/shifts/shift_a/join-requests/u2/approve');
});

test('отказ «до конца смены» передаёт scope=shift и точный текст', async () => {
  const h = makeHarness({ user: { uid: 'u_admin', displayName: 'Админ', role: 'admin' } });
  const request = { uid: 'u2', displayName: 'Иван', targetRole: 'foreman', shiftId: 'shift_a', shift: DAY, canDecide: true };
  h.lobby.setShifts([DAY]);
  h.lobby.setIncoming([request]);
  const result = await h.lobby.reject(request, 'shift');
  assert.equal(result.ok, true);
  assert.equal(
    h.calls.confirm[0].message,
    'Отклонить заявку Ивана до конца смены? Больше он попроситься в эту смену не сможет.'
  );
  assert.equal(h.calls.confirm[0].options.confirmLabel, 'Отклонить до конца смены');
  assert.equal(h.calls.command[0].path, '/api/v2/shifts/shift_a/join-requests/u2/reject');
  assert.equal(h.calls.command[0].body.scope, 'shift');
});

test('без окна подтверждения критическое действие не выполняется', async () => {
  const calls = { command: [] };
  const doc = makeDoc();
  const lobby = lobbyApi.createLobby({
    doc,
    mount: new FakeElement('div'),
    transport: { command(settings) { calls.command.push(settings); return Promise.resolve({ ok: true }); } },
    currentUser: () => ({ uid: 'u_owner', role: 'foreman' }),
    online: () => true
  });
  const request = { uid: 'u2', displayName: 'Иван', targetRole: 'foreman', shiftId: 'shift_a', shift: DAY };
  const result = await lobby.approve(request);
  assert.equal(result.cancelled, true);
  assert.equal(calls.command.length, 0);
});

test('отзыв заявки тоже требует подтверждения', async () => {
  const h = makeHarness();
  const mine = Object.assign({}, DAY, { joinState: 'pending', status: 'pending' });
  h.lobby.setShifts([mine]);
  await h.lobby.withdraw(mine);
  assert.equal(h.calls.confirm.length, 1);
  assert.match(h.calls.confirm[0].message, /Отозвать заявку в смену «Сетевая ул., День»/);
  assert.equal(h.calls.command[0].method, 'DELETE');
  assert.equal(h.lobby.state().myRequests.length, 0);
});

// ---------- шапка и всплывающее окно ----------

test('в шапке нет значков смены и онлайна, счётчик заявок — на значке связи', () => {
  // Решение владельца 01.12.2026: «Сменить смену» и «Выйти в лобби» переехали
  // в меню аккаунта, «Кто онлайн» слилось со значком связи первой строки.
  const h = makeHarness({ activeShiftId: 'shift_a', user: { uid: 'u_owner', displayName: 'Пётр', role: 'foreman' } });
  h.lobby.setShifts([Object.assign({}, DAY, { joinState: 'member' })]);
  h.lobby.setIncoming([{ uid: 'u2', displayName: 'Иван', targetRole: 'foreman', shiftId: 'shift_a', shift: DAY, canDecide: true }]);
  h.lobby.renderHeader();
  assert.equal(byClass(h.headerMount, 'lobby-header-indicator').length, 0, 'длинный текстовый индикатор не рисуется');
  assert.equal(h.headerMount.children.length, 0, 'в шапке лобби ничего не рисуется');
  assert.equal(h.headerMount.hidden, true, 'полоса шапки скрыта');
  // Кружок заявок лежит на объединённом значке связи и не занимает место.
  const badge = byClass(h.doc.nodes.hdrConnBtn, 'lobby-header-badge')[0];
  assert.equal(badge.textContent, '1');
  assert.equal(badge.getAttribute('aria-label'), 'Заявок: 1');
});

test('хозяину всплывает «Иван просится в смену» с тремя кнопками', () => {
  const h = makeHarness({ user: { uid: 'u_owner', displayName: 'Пётр', role: 'foreman' } });
  const request = { uid: 'u2', displayName: 'Иван', targetRole: 'foreman', shiftId: 'shift_a', shift: DAY, canDecide: true };
  const popup = h.lobby.notifyRequest(request);
  assert.ok(popup);
  assert.match(popup.textContent, /Иван просится в смену/);
  assert.deepEqual(
    byClass(popup, 'lobby-btn').map(node => node.textContent),
    ['Одобрить', 'Отклонить', 'Позже']
  );
});

test('обычному участнику чужое всплывающее окно не показывается', () => {
  const h = makeHarness({ user: { uid: 'u_me', displayName: 'Иван', role: 'lopater' } });
  const request = { uid: 'u2', displayName: 'Пётр', targetRole: 'foreman', shiftId: 'shift_a', shift: DAY };
  assert.equal(h.lobby.notifyRequest(request), null);
  assert.equal(h.popupMount.children.length, 0);
});

// ---------- передача смены ----------

test('текст окна передачи смены — точный, из дизайна', () => {
  assert.equal(
    lobbyApi.transferQuestion(DAY, 'Иван'),
    'Передать смену «Сетевая ул., День» Ивану? Он станет хозяином и будет одобрять заявки. Вы останетесь участником.'
  );
  assert.equal(lobbyApi.dative('Иван'), 'Ивану');
  assert.equal(lobbyApi.dative('Анна'), 'Анне');
  assert.equal(lobbyApi.dative('Андрей'), 'Андрею');
  assert.equal(lobbyApi.dative('Мария'), 'Марии');
  assert.equal(lobbyApi.dative(''), 'Без имени');
});

function transferHarness({ canOffer = true, confirmResult = true, ok = true } = {}) {
  const calls = { confirm: [], transfer: [], notify: [] };
  const management = {
    canTransferOwner: () => canOffer,
    transferOwner: input => { calls.transfer.push(input); return Promise.resolve(ok ? { ok: true } : { ok: false, code: 'forbidden' }); },
    describe: () => 'Передать смену может только её хозяин.'
  };
  const helper = lobbyApi.createOwnerTransfer({
    management,
    confirm: (title, message, options) => { calls.confirm.push({ title, message, options }); return Promise.resolve(confirmResult); },
    notify: (message, isError) => calls.notify.push({ message, isError })
  });
  return { helper, calls };
}

test('передача смены: действие только для хозяина и администратора', async () => {
  const allowed = transferHarness({ canOffer: true });
  assert.equal(allowed.helper.canOffer(DAY), true);
  const denied = transferHarness({ canOffer: false });
  assert.equal(denied.helper.canOffer(DAY), false);
  const result = await denied.helper.confirmAndTransfer(DAY, { uid: 'u2', displayName: 'Иван' });
  assert.equal(result.ok, false, 'не хозяин — команда не уходит');
  assert.equal(denied.calls.transfer.length, 0);
  assert.equal(denied.calls.confirm.length, 0, 'и окно не показывается');
});

test('передача смены: без подтверждения команда не уходит', async () => {
  const cancelled = transferHarness({ confirmResult: false });
  const result = await cancelled.helper.confirmAndTransfer(DAY, { uid: 'u2', displayName: 'Иван' });
  assert.equal(result.cancelled, true);
  assert.equal(cancelled.calls.confirm.length, 1);
  assert.equal(cancelled.calls.confirm[0].title, 'Передать смену');
  assert.equal(
    cancelled.calls.confirm[0].message,
    'Передать смену «Сетевая ул., День» Ивану? Он станет хозяином и будет одобрять заявки. Вы останетесь участником.'
  );
  assert.equal(cancelled.calls.confirm[0].options.confirmLabel, 'Передать');
  assert.equal(cancelled.calls.confirm[0].options.cancelLabel, 'Отмена');
  assert.equal(cancelled.calls.transfer.length, 0, 'отмена — команды нет');
});

test('передача смены: успех отправляет uid и сообщает «Смена передана»', async () => {
  const h = transferHarness({ confirmResult: true, ok: true });
  const result = await h.helper.confirmAndTransfer(DAY, { uid: 'u2', displayName: 'Иван' });
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls.transfer)), [{ shiftId: 'shift_a', uid: 'u2' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls.notify)), [{ message: 'Смена передана', isError: false }]);
});

test('передача смены: ошибка объясняется по-русски', async () => {
  const h = transferHarness({ confirmResult: true, ok: false });
  const result = await h.helper.confirmAndTransfer(DAY, { uid: 'u2', displayName: 'Иван' });
  assert.equal(result.ok, false);
  assert.equal(h.calls.notify[0].isError, true);
  assert.equal(h.calls.notify[0].message, 'Передать смену может только её хозяин.');
});


test('refresh загружает смены и подтягивает заявки только тем, кому положено', async () => {
  const incoming = [{ uid: 'u2', displayName: 'Иван', targetRole: 'foreman', shiftId: 'shift_a', shift: DAY, canDecide: true }];
  let asked = 0;
  const h = makeHarness({
    user: { uid: 'u_owner', displayName: 'Пётр', role: 'foreman' },
    fetchIncoming: async () => { asked += 1; return incoming; }
  });
  const result = await h.lobby.refresh();
  assert.equal(result.ok, true);
  assert.equal(asked, 1);
  assert.equal(h.lobby.state().shifts.length, 2);
  assert.equal(h.lobby.state().incoming.length, 1);

  let workerAsked = 0;
  const worker = makeHarness({
    user: { uid: 'u_me', displayName: 'Иван', role: 'lopater' },
    items: [NIGHT],
    fetchIncoming: async () => { workerAsked += 1; return incoming; }
  });
  await worker.lobby.refresh();
  assert.equal(workerAsked, 0);
});

// ---------- выход из аккаунта ----------

test('кнопка «Выйти» стоит в приветствии, спрашивает точным текстом и зовёт выход приложения', async () => {
  const logged = [];
  const h = makeHarness({ onLogout: () => logged.push('logout') });
  h.lobby.setShifts([]);
  const screen = h.lobby.render();

  const button = byAction(screen, 'logout')[0];
  assert.ok(button, 'кнопка выхода нарисована в блоке приветствия');
  assert.equal(button.textContent, 'Выйти');
  assert.equal(button.disabled, false);

  await button.dispatch('click');
  assert.equal(h.calls.confirm.length, 1, 'перед выходом одно окно подтверждения');
  assert.equal(h.calls.confirm[0].title, 'Выйти из аккаунта');
  assert.equal(
    h.calls.confirm[0].message,
    'Выйти из аккаунта? Чтобы вернуться, нужно будет войти заново.'
  );
  assert.equal(h.calls.confirm[0].options.confirmLabel, 'Выйти');
  assert.equal(h.calls.confirm[0].options.cancelLabel, 'Отмена');
  assert.deepEqual(logged, ['logout'], 'выход выполнила функция приложения');
});

test('отмена окна выхода не завершает сессию', async () => {
  const logged = [];
  const h = makeHarness({ onLogout: () => logged.push('logout'), confirmResult: false });
  h.lobby.setShifts([]);
  const screen = h.lobby.render();
  await byAction(screen, 'logout')[0].dispatch('click');
  assert.equal(h.calls.confirm.length, 1, 'вопрос задан');
  assert.deepEqual(logged, [], 'без согласия выход не выполняется');
});

test('в красном экране запрета второй кнопки выхода нет — она уже в pending-card', () => {
  const h = makeHarness({ user: { uid: 'u_me', displayName: 'Иван', role: 'lopater', status: 'disabled' } });
  const screen = h.lobby.render();
  assert.match(screen.textContent, /Доступ запрещён/);
  assert.equal(byAction(screen, 'logout').length, 0, 'кнопку не дублируем');
});

// ---------- смена в закрытии ----------

test('смена в закрытии: пометка «Смена закрывается» и неактивный «Вход закрыт»', () => {
  const h = makeHarness();
  h.lobby.setShifts([Object.assign({}, DAY, { state: 'closing', closing: true })]);
  const screen = h.lobby.render();
  const card = byClass(screen, 'lobby-shift')[0];
  assert.match(card.textContent, /Смена закрывается/);
  const button = byClass(card, 'lobby-btn-shift')[0];
  assert.equal(button.textContent, 'Вход закрыт');
  assert.equal(button.disabled, true);
  assert.equal(button.dataset.action, 'none');
});

test('buttonFor: закрытие важнее joinState — заявку всё равно не отправить', () => {
  const closing = lobbyApi.buttonFor({ shiftId: 's', closing: true, joinState: 'can-request' });
  assert.equal(closing.label, 'Вход закрыт');
  assert.equal(closing.enabled, false);
  const closingByState = lobbyApi.buttonFor({ shiftId: 's', state: 'closing', joinState: 'member' });
  assert.equal(closingByState.label, 'Вход закрыт');
  assert.equal(closingByState.enabled, false);
  // Обычная смена по-прежнему «Присоединиться».
  assert.equal(lobbyApi.buttonFor({ shiftId: 's', joinState: 'can-request' }).label, 'Присоединиться');
});

// Замечание владельца 01.12.2026: мастер нажал «Присоединиться» и ждёт
// одобрения, а ниже появлялся ещё один блок «Мои заявки» с той же сменой.
// Нужна одна карточка: состояние ожидания и отзыв в ней же.
test('ожидание одобрения и отзыв — в одной карточке, без блока «Мои заявки»', () => {
  const h = makeHarness();
  h.lobby.setShifts([Object.assign({}, DAY, { joinState: 'pending' })]);
  const screen = h.lobby.render();
  const cards = byClass(screen, 'lobby-shift');
  assert.equal(cards.length, 1, 'карточка смены одна');
  assert.equal(byClass(screen, 'lobby-my-requests').length, 0, 'отдельного блока «Мои заявки» нет');
  assert.equal(byClass(screen, 'lobby-request').length, 0, 'второй карточки той же смены нет');
  const wait = byClass(cards[0], 'lobby-btn-shift')[0];
  assert.equal(wait.textContent, 'Ждём одобрения');
  assert.equal(wait.disabled, true);
  const withdraw = byClass(cards[0], 'lobby-btn-withdraw');
  assert.equal(withdraw.length, 1, 'кнопка «Отозвать» в той же карточке');
  assert.equal(withdraw[0].textContent, 'Отозвать');
});

test('отзыв из карточки отправляет ту же команду и возвращает «Присоединиться»', async () => {
  const h = makeHarness();
  h.lobby.setShifts([Object.assign({}, DAY, { joinState: 'pending' })]);
  const screen = h.lobby.render();
  const withdraw = byClass(screen, 'lobby-btn-withdraw')[0];
  await withdraw.dispatch('click');
  assert.equal(h.calls.confirm.length, 1, 'спрашиваем подтверждение перед отзывом');
  assert.equal(h.calls.command.length, 1);
  assert.equal(h.calls.command[0].method, 'DELETE');
  assert.equal(h.calls.command[0].path, '/api/v2/shifts/shift_a/join-requests');
  assert.equal(h.lobby.state().myRequests.length, 0);
  const after = byClass(h.lobby.render(), 'lobby-btn-shift')[0];
  assert.equal(after.textContent, 'Присоединиться');
  assert.equal(byClass(h.lobby.render(), 'lobby-btn-withdraw').length, 0);
});

test('карточка без заявки кнопку «Отозвать» не показывает', () => {
  const h = makeHarness();
  h.lobby.setShifts([DAY]);
  const screen = h.lobby.render();
  assert.equal(byClass(screen, 'lobby-btn-withdraw').length, 0);
});
