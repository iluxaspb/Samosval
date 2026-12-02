// Экран «Кто сейчас онлайн» (51-online.js) — контракт design «Этап 2 → Экран»
// и «Общие ограничения» (30.11.2026).
//
// Проверяем тот самый classic script, который уходит в сборку: файл грузится в
// vm без сети, DOM передаётся фейковый (jsdom в репозитории не установлен),
// транспорт и таймеры — шпионы, которые записывают фактические аргументы.
// Здесь же проверяются точки входа (кнопка «Кто онлайн» в лобби и в шапке) и
// пути presence в клиентском транспорте v2.
//
// Запуск: node --test working-test/source/core/51-online.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = fileURLToPath(new URL('./', import.meta.url));
const file = here + '51-online.js';
const source = readFileSync(file, 'utf8');
const sandbox = { console, structuredClone };
const context = vm.createContext(sandbox);
vm.runInContext(source, context, { filename: file });
const online = sandbox.WorkingTestOnline || {};

const navigationFile = here + '19-navigation.js';
const navigationSource = readFileSync(navigationFile, 'utf8');

const lobbyFile = here + '50-lobby.js';
const lobbySandbox = { console, structuredClone };
const lobbyContext = vm.createContext(lobbySandbox);
vm.runInContext(readFileSync(lobbyFile, 'utf8'), lobbyContext, { filename: lobbyFile });
const lobbyApi = lobbySandbox.WorkingTestLobby || {};

const transportFile = here + '41-v2-transport.js';
const transportSandbox = { console, structuredClone, URLSearchParams };
const transportContext = vm.createContext(transportSandbox);
vm.runInContext(readFileSync(transportFile, 'utf8'), transportContext, { filename: transportFile });
const transportApi = transportSandbox.WorkingTestV2Transport || {};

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

function byAction(root, action) {
  return findAll(root, node => node.dataset && node.dataset.action === action);
}

function texts(root, className) {
  return byClass(root, className).map(node => node.textContent);
}

const NOON = new Date(2026, 11, 1, 12, 40, 0).getTime();
const EVENING = new Date(2026, 11, 1, 15, 0, 0).getTime();

function sampleOverview() {
  return {
    format: 'samosval-presence-overview',
    version: 1,
    readAt: EVENING,
    shifts: [
      {
        shiftId: 'shift_a', objectName: 'Сетевая ул.', shiftKind: 'day', workDate: '2026-12-01',
        online: 1,
        members: [
          { uid: 'u1', name: 'Иван', role: 'foreman', online: true, lastSeenAt: EVENING },
          { uid: 'u2', name: 'Пётр', role: 'master', online: false, lastSeenAt: NOON }
        ]
      },
      {
        shiftId: 'shift_b', objectName: 'Объект 2', shiftKind: 'night', workDate: '2026-12-01',
        online: 0, members: []
      }
    ],
    outside: [
      { uid: 'u3', name: 'Анна', role: 'admin', online: true, lastSeenAt: EVENING },
      { uid: 'u4', name: 'Сергей', role: 'lopater', online: false, lastSeenAt: null }
    ]
  };
}

// Жалоба №5 (02.12.2026): администратор открыт в двух сменах сразу, других
// людей нет — значок связи рисовал «2». Один человек не может быть двумя.
function doubleShiftOverview() {
  return {
    format: 'samosval-presence-overview',
    version: 1,
    readAt: EVENING,
    shifts: [
      {
        shiftId: 'shift_a', objectName: 'Сетевая ул.', shiftKind: 'day', workDate: '2026-12-01',
        online: 1,
        members: [
          { uid: 'admin_1', name: 'Илья', role: 'admin', online: true, lastSeenAt: EVENING }
        ]
      },
      {
        shiftId: 'shift_b', objectName: 'Объект 2', shiftKind: 'night', workDate: '2026-12-01',
        online: 1,
        members: [
          { uid: 'admin_1', name: 'Илья', role: 'admin', online: true, lastSeenAt: EVENING },
          { uid: 'u2', name: 'Пётр', role: 'master', online: false, lastSeenAt: NOON }
        ]
      }
    ],
    outside: []
  };
}

// Жалоба №7 (02.12.2026, экран «Архив») — тот же человек, но другая форма
// ответа: он и в смене, и в «Вне смены» (так выглядели бы две presence-записи,
// которых опасалась автопроверка). В шапке он всё равно один.
function shiftAndOutsideOverview() {
  return {
    format: 'samosval-presence-overview',
    version: 1,
    readAt: EVENING,
    shifts: [
      {
        shiftId: 'shift_a', objectName: 'Сетевая ул.', shiftKind: 'day', workDate: '2026-12-01',
        online: 1,
        members: [
          { uid: 'admin_1', name: 'Илья', role: 'admin', online: true, lastSeenAt: EVENING }
        ]
      }
    ],
    outside: [
      { uid: 'admin_1', name: 'Илья', role: 'admin', online: true, lastSeenAt: EVENING },
      { uid: 'u2', name: 'Пётр', role: 'master', online: false, lastSeenAt: NOON }
    ]
  };
}

function makeTimers() {
  const intervals = [];
  return {
    intervals,
    setInterval(fn, ms) {
      const handle = { fn, ms, cleared: false };
      intervals.push(handle);
      return handle;
    },
    clearInterval(handle) {
      if (handle) handle.cleared = true;
    }
  };
}

function makeScreen(overrides) {
  const opts = overrides || {};
  const calls = { overview: 0, heartbeats: 0 };
  const timers = makeTimers();
  const mount = new FakeElement('div');
  const transport = opts.transport || {
    readPresenceOverview() {
      calls.overview += 1;
      return Promise.resolve({ ok: true, overview: sampleOverview() });
    },
    presenceHeartbeat() {
      calls.heartbeats += 1;
      return Promise.resolve({ ok: true });
    }
  };
  const screen = online.createOnlineScreen({
    doc: makeDoc(),
    mount,
    transport,
    now: () => EVENING,
    online: () => opts.online !== false,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    visibilityTarget: opts.visibilityTarget || new FakeElement('div'),
    onDiagnostics: opts.onDiagnostics,
    requests: opts.requests,
    onDecide: opts.onDecide,
    onCount: opts.onCount
  });
  return { screen, mount, calls, timers };
}

// ---------- правила раскладки ----------

test('заголовок группы: объект · тип смены · дата', () => {
  assert.equal(online.shiftTitle({
    objectName: 'Сетевая ул.', shiftKind: 'day', workDate: '2026-12-01'
  }), 'Сетевая ул. · День · 01.12');
  assert.equal(online.shiftTitle({
    objectName: 'Сетевая ул.', shiftKind: 'night', workDate: '2026-12-01'
  }), 'Сетевая ул. · Ночь · 01.12');
  assert.equal(online.shiftTitle({ objectName: 'Сетевая ул.' }), 'Сетевая ул.');
  assert.equal(online.shiftTitle({}), 'Объект не указан');
  assert.equal(online.dateShort('2026-12-01'), '01.12');
});

test('подписи: онлайн и «был в …», формат времени', () => {
  assert.equal(online.presenceText({ online: true, lastSeenAt: NOON }, EVENING), 'онлайн');
  assert.equal(online.presenceText({ online: false, lastSeenAt: NOON }, EVENING), 'был в 12:40');
  assert.equal(online.presenceText({ online: false, lastSeenAt: null }, EVENING), 'не заходил');
  // Другой день — дата рядом со временем, чтобы «был в 12:40» не путался.
  const yesterday = new Date(2026, 10, 30, 9, 5, 0).getTime();
  assert.equal(online.presenceText({ online: false, lastSeenAt: yesterday }, EVENING), 'был 30.11 в 09:05');
});

test('группы: порядок сервера, счётчик онлайна, «Вне смены» внизу', () => {
  const groups = online.buildGroups(online.normalizeOverview(sampleOverview()), EVENING);
  assert.equal(groups.map(group => group.kind).join(','), 'shift,shift,outside');
  assert.equal(groups[0].title, 'Сетевая ул. · День · 01.12');
  assert.equal(groups[0].online, 1);
  assert.equal(groups[1].online, 0);
  assert.equal(groups[2].title, 'Вне смены');
  assert.equal(groups[2].online, 1);
  assert.equal(groups[0].people.map(person => person.text).join('|'), 'онлайн|был в 12:40');
  assert.equal(groups[0].people.map(person => person.role).join('|'), 'Прораб|Мастер');
  assert.equal(groups[2].people.map(person => person.name).join('|'), 'Анна|Сергей');
});

test('порядок групп не переставляется клиентом', () => {
  const overview = online.normalizeOverview(sampleOverview());
  overview.shifts = [overview.shifts[1], overview.shifts[0]];
  const groups = online.buildGroups(overview, EVENING);
  assert.equal(groups.map(group => group.title).join('|'), [
    'Объект 2 · Ночь · 01.12',
    'Сетевая ул. · День · 01.12',
    'Вне смены'
  ].join('|'));
});

test('счётчик онлайна берётся у сервера, а без него считается по флагам', () => {
  const withServerCount = online.buildGroups({
    shifts: [{ shiftId: 's', members: [{ online: true }, { online: false }], online: 7 }],
    outside: []
  }, EVENING);
  assert.equal(withServerCount[0].online, 7);
  const withoutCount = online.buildGroups({
    shifts: [{ shiftId: 's', members: [{ online: true }, { online: false }, { online: true }] }],
    outside: []
  }, EVENING);
  assert.equal(withoutCount[0].online, 2);
});

// Общее число людей онлайн (жалоба №5, 02.12.2026): считается ЧЕЛОВЕК, а не
// строки смен. Внутри группы счёт остаётся посменным — там вопрос «сколько
// людей в этой смене», и ответ правильный.
test('общее число онлайн: один человек в двух сменах считается один раз', () => {
  const groups = online.buildGroups(doubleShiftOverview(), EVENING);
  assert.equal(groups[0].online, 1, 'число в группе смены не меняется');
  assert.equal(groups[1].online, 1);
  assert.equal(online.uniqueOnlineCount(groups), 1, 'Илья один, хотя в двух сменах');
});

test('общее число онлайн: офлайн не считается, без uid люди не сливаются', () => {
  assert.equal(online.uniqueOnlineCount(online.buildGroups(sampleOverview(), EVENING)), 2);
  const anonymous = online.buildGroups({
    shifts: [
      { shiftId: 's1', members: [{ name: 'Без имени', online: true }] },
      {
        shiftId: 's2',
        members: [
          { name: 'Без имени', online: true },
          { name: 'Тоже без имени', online: false }
        ]
      }
    ],
    outside: []
  }, EVENING);
  assert.equal(online.uniqueOnlineCount(anonymous), 2, 'без uid отличить людей нельзя');
  assert.equal(online.uniqueOnlineCount([]), 0);
  assert.equal(online.uniqueOnlineCount(null), 0);
});

test('чужой формат ответа не принимается за список', () => {
  assert.equal(online.normalizeOverview({ format: 'other', shifts: [], outside: [] }), null);
  assert.equal(online.normalizeOverview({ shifts: [] }), null);
  assert.equal(online.normalizeOverview(null), null);
});

// ---------- экран ----------

test('экран рисует группы, строки, счётчик и текстовые подписи', async () => {
  const h = makeScreen();
  h.screen.setOverview(sampleOverview());
  const root = h.mount;
  assert.equal(h.mount.hidden, true, 'до открытия лист скрыт');
  assert.equal(texts(root, 'online-group-title').join('|'), [
    'Сетевая ул. · День · 01.12',
    'Объект 2 · Ночь · 01.12',
    'Вне смены'
  ].join('|'));
  assert.equal(texts(root, 'online-chip').join('|'), '1 онлайн|0 онлайн|1 онлайн');
  assert.equal(texts(root, 'online-person-name').join('|'), 'Иван|Пётр|Анна|Сергей');
  assert.equal(texts(root, 'online-person-role').join('|'), 'Прораб|Мастер|Администратор|Лопатер');
  assert.equal(texts(root, 'online-person-when').join('|'), 'онлайн|был в 12:40|онлайн|не заходил');
  // Зелёная точка — дополнение, а не единственный признак: подписи есть текстом.
  const dots = byClass(root, 'online-dot');
  assert.equal(dots.filter(dot => hasClass(dot, 'is-online')).length, 2);
  assert.equal(dots.filter(dot => !hasClass(dot, 'is-online')).length, 2);
  assert.equal(texts(root, 'online-stamp')[0].startsWith('Обновлено в '), true);
});

test('пустой список — честная надпись, а не ошибка', async () => {
  const h = makeScreen({
    transport: { readPresenceOverview: () => Promise.resolve({ ok: true, overview: { shifts: [], outside: [] } }) }
  });
  const result = await h.screen.refresh();
  assert.equal(result.ok, true);
  assert.equal(texts(h.mount, 'online-note').join('|'), online.EMPTY_TEXT);
  assert.equal(byAction(h.mount, 'retry').length, 0);
  assert.equal(h.screen.state().error, '');
});

test('сервер не ответил: надпись и кнопка «Повторить», повтор обновляет список', async () => {
  let attempt = 0;
  const h = makeScreen({
    transport: {
      readPresenceOverview() {
        attempt += 1;
        if (attempt === 1) return Promise.resolve({ ok: false, code: 'presence-unavailable' });
        return Promise.resolve({ ok: true, overview: sampleOverview() });
      }
    }
  });
  const failed = await h.screen.refresh();
  assert.equal(failed.ok, false);
  assert.equal(texts(h.mount, 'online-error-text').join('|'), online.ERROR_TEXT);
  const retry = byAction(h.mount, 'retry');
  assert.equal(retry.length, 1);
  assert.equal(retry[0].textContent, 'Повторить');
  await retry[0].dispatch('click');
  assert.equal(attempt, 2);
  assert.equal(byClass(h.mount, 'online-group').length, 3);
  assert.equal(byAction(h.mount, 'retry').length, 0);
});

test('исключение транспорта не вылетает наружу: та же надпись', async () => {
  const h = makeScreen({
    transport: { readPresenceOverview: () => Promise.reject(new Error('нет сети')) }
  });
  const result = await h.screen.refresh();
  assert.equal(result.ok, false);
  assert.equal(texts(h.mount, 'online-error-text').join('|'), online.ERROR_TEXT);
});

test('открытие обновляет список, закрытие возвращает обратно и останавливает таймер', async () => {
  const h = makeScreen();
  h.screen.open();
  assert.equal(h.mount.hidden, false);
  assert.equal(h.screen.isOpen(), true);
  assert.equal(h.timers.intervals.length, 1);
  assert.equal(h.timers.intervals[0].ms, online.REFRESH_MS);
  assert.equal(h.timers.intervals[0].ms, 45000);
  await h.timers.intervals[0].fn();
  assert.equal(h.calls.overview, 2, 'открытие + тик 45 секунд');
  h.screen.close();
  assert.equal(h.mount.hidden, true);
  assert.equal(h.screen.isOpen(), false);
  assert.equal(h.timers.intervals[0].cleared, true);
  assert.equal(h.mount.hidden, true, 'после закрытия лист скрыт');
});

test('возврат приложения в активное состояние обновляет открытый экран', async () => {
  const visibilityTarget = new FakeElement('div');
  const h = makeScreen({ visibilityTarget });
  h.screen.open();
  await h.screen.refresh();
  const before = h.calls.overview;
  await visibilityTarget.dispatch('visibilitychange', {});
  assert.equal(h.calls.overview, before + 1);
  h.screen.close();
  await visibilityTarget.dispatch('visibilitychange', {});
  assert.equal(h.calls.overview, before + 1, 'закрытый экран не обновляется');
});

test('кнопка закрытия возвращает на прежний экран', async () => {
  const h = makeScreen();
  h.screen.setOverview(sampleOverview());
  h.screen.open();
  const close = byAction(h.mount, 'close');
  assert.equal(close.length, 1);
  await close[0].dispatch('click');
  assert.equal(h.screen.isOpen(), false);
  assert.equal(h.mount.hidden, true);
});

// ---------- heartbeat ----------

test('heartbeat: сразу при запуске и раз в 45 секунд, без сети молчит', async () => {
  const timers = makeTimers();
  let calls = 0;
  const beacon = online.createPresenceBeacon({
    transport: { presenceHeartbeat: () => { calls += 1; return Promise.resolve({ ok: true }); } },
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    visibilityTarget: new FakeElement('div'),
    online: () => true
  });
  beacon.start();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(calls, 1);
  assert.equal(timers.intervals[0].ms, 45000);
  await timers.intervals[0].fn();
  assert.equal(calls, 2);
  beacon.stop();
  assert.equal(timers.intervals[0].cleared, true);

  const offlineTimers = makeTimers();
  let offlineCalls = 0;
  const offlineBeacon = online.createPresenceBeacon({
    transport: { presenceHeartbeat: () => { offlineCalls += 1; return Promise.resolve({ ok: true }); } },
    setInterval: offlineTimers.setInterval,
    clearInterval: offlineTimers.clearInterval,
    visibilityTarget: new FakeElement('div'),
    online: () => false
  });
  offlineBeacon.start();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(offlineCalls, 0, 'без сети отметка не уходит');
});

test('heartbeat: ошибка транспорта не вылетает и не пишет в консоль', async () => {
  const timers = makeTimers();
  const beacon = online.createPresenceBeacon({
    transport: { presenceHeartbeat: () => Promise.reject(new Error('обрыв')) },
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    visibilityTarget: new FakeElement('div'),
    online: () => true
  });
  beacon.start();
  const result = await beacon.beat();
  assert.equal(result.ok, false);
  beacon.stop();
});

// ---------- точки входа ----------

const DAY = {
  shiftId: 'shift_a', objectName: 'Сетевая ул.', workDate: '2026-12-01', shiftType: 'day',
  ownerName: 'Пётр', ownerUid: 'u_owner', memberCount: 2, joinState: 'member'
};

function makeLobby() {
  const opened = [];
  const mount = new FakeElement('div');
  const headerMount = new FakeElement('div');
  const lobby = lobbyApi.createLobby({
    doc: makeDoc(),
    mount,
    headerMount,
    transport: {
      listShifts: () => Promise.resolve({ ok: true, items: [DAY] }),
      command: () => Promise.resolve({ ok: true, result: {} })
    },
    currentUser: () => ({ uid: 'u_me', displayName: 'Иван', role: 'foreman' }),
    activeShiftId: () => 'shift_a',
    now: () => EVENING,
    online: () => true,
    onOnline: () => opened.push('online')
  });
  lobby.setShifts([DAY]);
  lobby.show();
  lobby.render();
  return { lobby, mount, headerMount, opened };
}

test('«Кто онлайн» открывается из лобби, а в шапке — значок связи', async () => {
  const h = makeLobby();
  const inLobby = byAction(h.mount, 'lobby-online');
  assert.equal(inLobby.length, 1);
  assert.match(inLobby[0].textContent, /Кто онлайн/);
  // Решение владельца 01.12.2026: отдельного значка 👥 в шапке нет — лист
  // «Кто онлайн» открывает объединённый значок связи (19-navigation.js).
  assert.equal(byAction(h.headerMount, 'online').length, 0);
  await inLobby[0].dispatch('click');
  assert.equal(h.opened.join('|'), 'online');
});

// ---------- транспорт v2 ----------

function makeTransport(request) {
  return transportApi.createV2Transport({
    request,
    uid: 'u_me',
    workspaceId: 'main_workspace'
  });
}

test('транспорт читает overview и отправляет heartbeat по своим путям', async () => {
  const seen = [];
  const transport = makeTransport((path, options) => {
    seen.push({ path, method: options.method });
    return Promise.resolve(sampleOverview());
  });
  const overview = await transport.readPresenceOverview();
  assert.equal(overview.ok, true);
  assert.equal(overview.overview.format, 'samosval-presence-overview');
  const beat = await transport.presenceHeartbeat();
  assert.equal(beat.ok, true);
  assert.deepEqual(seen.map(item => item.path + ' ' + item.method), [
    '/api/v2/presence/overview GET',
    '/api/v2/presence/heartbeat POST'
  ]);
});

test('транспорт отвергает чужой формат списка и ошибку heartbeat', async () => {
  const badFormat = makeTransport(() => Promise.resolve({ format: 'other', shifts: [], outside: [] }));
  const result = await badFormat.readPresenceOverview();
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'invalid-api-response');

  const broken = makeTransport(() => Promise.reject(new Error('нет сети')));
  const beat = await broken.presenceHeartbeat();
  assert.equal(beat.ok, false);
});

test('в шапке листа есть маленькая «Диагностика» и она зовёт окно диагностики', () => {
  // Решение владельца 01.12.2026: подробности соединения открываются отсюда.
  let called = 0;
  const built = makeScreen({ onDiagnostics: () => { called += 1; } });
  built.screen.open();
  const heads = byClass(built.mount, 'online-head');
  assert.equal(heads.length, 1, 'шапка листа одна');
  const diag = byClass(heads[0], 'online-diag');
  assert.equal(diag.length, 1, 'кнопка «Диагностика» в шапке');
  assert.equal(diag[0].textContent, 'Диагностика');
  assert.equal(diag[0].dataset.action, 'diagnostics');
  return diag[0].dispatch('click').then(() => {
    assert.equal(called, 1, 'нажатие открывает диагностику');
  });
});

// Замечание владельца 01.12.2026: красная цифра заявок на значке связи вела в
// лист «Кто сейчас онлайн», где заявок не было — одобрить их было нечем.
// Теперь заявки стоят сверху листа, с теми же кнопками, что в лобби.
function sampleRequests() {
  return [
    { uid: 'u2', displayName: 'Пётр', role: 'master', shiftId: 'shift_a',
      shift: { objectName: 'Сетевая ул.' }, status: 'pending', canDecide: true },
    { uid: 'u4', displayName: 'Сергей', role: 'lopater', shiftId: 'shift_a',
      shift: { objectName: 'Сетевая ул.' }, status: 'pending', canDecide: false }
  ];
}

test('заявки показываются сверху листа, до групп людей', () => {
  const built = makeScreen({ requests: () => sampleRequests() });
  built.screen.open();
  const body = byClass(built.mount, 'online-body')[0];
  const block = byClass(body, 'online-requests')[0];
  assert.ok(block, 'блок заявок есть');
  assert.equal(body.children[0], block, 'блок стоит первым в теле листа');
  assert.deepEqual(texts(block, 'online-request-name'), ['Пётр', 'Сергей']);
  assert.equal(byClass(block, 'online-requests-title')[0].textContent, 'Заявки в мои смены');
  assert.equal(byClass(block, 'online-request-meta')[0].textContent, 'Сетевая ул.');
  // Роль и название смены видны: администратор решает, кого добавляет.
  assert.deepEqual(texts(block, 'online-chip').slice(1), ['Мастер', 'Лопатер']);
});

test('по заявке можно одобрить и отклонить прямо в листе', () => {
  const decisions = [];
  const built = makeScreen({
    requests: () => sampleRequests(),
    onDecide: (row, decision) => { decisions.push([row.uid, decision]); return Promise.resolve({ ok: true }); }
  });
  built.screen.open();
  const block = byClass(built.mount, 'online-requests')[0];
  const approve = byAction(block, 'approve')[0];
  const reject = byAction(block, 'reject-now')[0];
  const rejectShift = byAction(block, 'reject-shift')[0];
  assert.ok(approve && reject && rejectShift, 'все три решения на месте');
  assert.equal(approve.textContent, 'Одобрить');
  assert.equal(reject.textContent, 'Отклонить');
  assert.equal(rejectShift.textContent, 'Отклонить на эту смену');
  return approve.dispatch('click')
    .then(() => reject.dispatch('click'))
    .then(() => rejectShift.dispatch('click'))
    .then(() => {
      assert.deepEqual(decisions, [['u2', 'approve'], ['u2', 'reject-now'], ['u2', 'reject-shift']]);
    });
});

test('заявку, которую решает другой, лист не подписывает кнопками', () => {
  const built = makeScreen({ requests: () => sampleRequests() });
  built.screen.open();
  const rows = byClass(built.mount, 'online-request');
  const second = rows[1];
  assert.equal(byClass(second, 'online-req-btn').length, 0, 'кнопок решения нет');
  assert.match(second.textContent, /Решает администратор/);
});

test('когда заявок нет, блока нет и лист выглядит как раньше', async () => {
  const built = makeScreen({ requests: () => [] });
  built.screen.open();
  built.screen.setOverview(sampleOverview());
  assert.equal(byClass(built.mount, 'online-requests').length, 0);
  assert.ok(byClass(built.mount, 'online-group').length >= 2, 'группы людей на месте');
});

test('решение обновляет список заявок и снимает ожидание', async () => {
  let rows = sampleRequests();
  const built = makeScreen({
    requests: () => rows,
    onDecide: () => { rows = rows.slice(1); return Promise.resolve({ ok: true }); }
  });
  built.screen.open();
  assert.equal(byClass(built.mount, 'online-request').length, 2);
  await byAction(built.mount, 'approve')[0].dispatch('click');
  assert.equal(byClass(built.mount, 'online-request').length, 1, 'решение сразу убирает строку');
  assert.equal(built.screen.state().deciding, '', 'ожидание снято');
});

test('заявки обновляются снаружи без переоткрытия листа', () => {
  let rows = [];
  const built = makeScreen({ requests: () => rows });
  built.screen.open();
  assert.equal(byClass(built.mount, 'online-requests').length, 0);
  rows = sampleRequests();
  built.screen.refreshRequests();
  assert.equal(byClass(built.mount, 'online-request').length, 2, 'новая заявка видна сразу');
});

// Замечание владельца 01.12.2026: значок связи показывал число онлайн только
// после нажатия — счёт считался лишь при отрисовке открытого листа. Теперь
// фон обновляет счёт сам, пока приложение на экране.
test('значок получает число онлайн без открытия листа', async () => {
  const counts = [];
  const built = makeScreen({ onCount: total => counts.push(total) });
  built.screen.startWatch();
  await new Promise(resolve => setTimeout(resolve, 0));
  // В образце онлайн: Иван в смене и Анна вне смены — итого 2.
  assert.deepEqual(counts, [2], 'счёт посчитан фоном');
  assert.equal(built.screen.isOpen(), false, 'лист не открывался');
  assert.equal(byClass(built.mount, 'online-panel').length, 0, 'лист не рисовался');
});

// Жалоба №5 (02.12.2026): один человек в двух сменах удваивал число в значке,
// потому что счёт складывался из чисел групп. Значок обязан считать людей.
test('значок связи: человек в двух сменах не удваивает число людей', async () => {
  const counts = [];
  const built = makeScreen({
    transport: {
      readPresenceOverview: () => Promise.resolve({ ok: true, overview: doubleShiftOverview() }),
      presenceHeartbeat: () => Promise.resolve({ ok: true })
    },
    onCount: total => counts.push(total)
  });
  built.screen.startWatch();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(counts, [1], 'один человек в двух сменах не удваивает число');
});

// Жалоба №7 (02.12.2026, экран «Архив»): администратор один в сети, но ответ
// мог прийти и с ним же в двух местах списка — в смене и в «Вне смены».
// Автопроверка предполагала «две presence-сессии»; правило одно: считаем
// людей по uid, а не строки ответа.
test('жалоба №7: человек в смене и в «Вне смены» — в шапке один', async () => {
  const counts = [];
  const built = makeScreen({
    transport: {
      readPresenceOverview: () => Promise.resolve({ ok: true, overview: shiftAndOutsideOverview() }),
      presenceHeartbeat: () => Promise.resolve({ ok: true })
    },
    onCount: total => counts.push(total)
  });
  built.screen.startWatch();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(counts, [1], 'одна и та же запись в смене и вне смены не делает двоих');
});

// Жалоба №6 (02.12.2026, экран «Сводка», сборка 5ec4d083): «сверху в окне,
// где показывается количество людей онлайн, пишется два человека, а на самом
// деле я только один». Это тот же дефект, что №5: администратор участник
// дневной смены и хозяин ночной — сервер честно ставит его в обе, а значок
// складывал числа групп. Здесь закреплён именно случай из жалобы: дневная
// смена «Мастер тест» (он участник) и ночная «Мастер тест» (он хозяин).
function complaintSixOverview() {
  const person = { uid: 'bnbl_admin', name: 'Илья Игоревич', role: 'admin', online: true, lastSeenAt: EVENING };
  return {
    format: 'samosval-presence-overview',
    version: 1,
    readAt: EVENING,
    shifts: [
      {
        shiftId: 'shift_op_day', objectName: 'Мастер тест', shiftKind: 'day', workDate: '2026-12-01',
        online: 1, ownerUid: 'bnbl_admin', ownerName: 'Илья Игоревич', members: [person]
      },
      {
        shiftId: 'shift_cmd_night', objectName: 'Мастер тест', shiftKind: 'night', workDate: '2026-12-01',
        online: 1, ownerUid: 'bnbl_admin', ownerName: 'Илья Игоревич', members: [person]
      }
    ],
    outside: []
  };
}

test('жалоба №6: участник дневной и хозяин ночной — в шапке один человек', async () => {
  const counts = [];
  const built = makeScreen({
    transport: {
      readPresenceOverview: () => Promise.resolve({ ok: true, overview: complaintSixOverview() }),
      presenceHeartbeat: () => Promise.resolve({ ok: true })
    },
    onCount: total => counts.push(total)
  });
  built.screen.startWatch();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(counts, [1], 'две смены одного человека — по-прежнему один человек');
  // Правку не спутали со «скрыть строки»: в листе он виден в каждой своей
  // смене, и посменный счётчик остаётся честным.
  built.screen.setOverview(complaintSixOverview());
  assert.equal(texts(built.mount, 'online-chip').join('|'), '1 онлайн|1 онлайн',
    'внутри каждой смены по одному человеку');
  assert.equal(texts(built.mount, 'online-person-name').join('|'), 'Илья Игоревич|Илья Игоревич',
    'человека из второй смены не спрятали');
});

test('открытый лист отдаёт наружу то же число людей, что и фон', async () => {
  const counts = [];
  const built = makeScreen({
    transport: {
      readPresenceOverview: () => Promise.resolve({ ok: true, overview: doubleShiftOverview() }),
      presenceHeartbeat: () => Promise.resolve({ ok: true })
    },
    onCount: total => counts.push(total)
  });
  built.screen.open();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(counts[counts.length - 1], 1, 'значок считает людей');
  assert.equal(texts(built.mount, 'online-chip').join('|'), '1 онлайн|1 онлайн',
    'внутри группы счёт остаётся по смене');
});

test('фон обновляет счёт по таймеру, а не только один раз', async () => {
  const counts = [];
  const built = makeScreen({ onCount: total => counts.push(total) });
  built.screen.startWatch();
  await new Promise(resolve => setTimeout(resolve, 0));
  const watch = built.timers.intervals.filter(item => !item.cleared);
  assert.equal(watch.length, 1, 'один фоновый таймер');
  assert.equal(watch[0].ms, online.REFRESH_MS);
  assert.deepEqual(counts, [2], 'первый счёт — сразу при запуске');
  watch[0].fn();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(counts, [2, 2], 'счёт приходит и по таймеру');
});

test('пока лист открыт, фон не делает второй такой же запрос', async () => {
  const counts = [];
  const built = makeScreen({ onCount: total => counts.push(total) });
  built.screen.open();
  await Promise.resolve();
  const before = built.calls.overview;
  built.screen.startWatch();
  const result = await built.screen.refreshCount();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'sheet-open');
  assert.equal(built.calls.overview, before, 'лишнего запроса нет');
  assert.ok(counts.length >= 1, 'счёт уже пришёл от открытого листа');
});

test('stopWatch снимает фоновый таймер и слушатель видимости', () => {
  const built = makeScreen({ onCount: () => {} });
  built.screen.startWatch();
  const watch = built.timers.intervals.find(item => !item.cleared);
  built.screen.stopWatch();
  assert.equal(watch.cleared, true, 'таймер снят');
  built.screen.startWatch();
  assert.equal(built.timers.intervals.filter(item => !item.cleared).length, 1,
    'повторный запуск не плодит таймеры');
});

test('без сети фон молчит и счёт не обнуляет', async () => {
  const counts = [];
  const built = makeScreen({ onCount: total => counts.push(total), online: false });
  const result = await built.screen.refreshCount();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'offline');
  assert.deepEqual(counts, [], 'при отсутствии сети значок не трогаем');
});

test('навигация включает фоновый счёт сразу после создания листа', () => {
  // Без этого значок связи снова ждал бы первого нажатия (замечание
  // владельца 01.12.2026). Проверяем именно подключение в 19-navigation.js:
  // лист сам себя не запускает.
  assert.match(navigationSource, /onlineScreen\.startWatch\(\)/,
    'фоновая сводка включается вместе с мостом');
});
