// Открытие своей смены, когда смена уже открыта другим человеком.
//
// Жалоба владельца 01.12.2026: мастер в лобби нажимает «Открыть смену»,
// выбирает объект и «Дневная», и ничего не происходит — смена не открывается.
// Причина: старый маршрут start разрешает одну смену на всё рабочее
// пространство (server/src/shift-start.mjs → 409 shift-already-active), а
// параллельные смены живут в v2 (POST /api/v2/shifts, уникальность по
// «объект + дата + тип»). Здесь проверяется фактическое поведение
// startShiftWithObject из 15-shifts.js, а не текст файла.
//
// Запуск: node --test working-test/source/core/shift-start-v2.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const file = fileURLToPath(new URL('./15-shifts.js', import.meta.url));
const source = readFileSync(file, 'utf8');

function harness(options) {
  const opts = options || {};
  const calls = { create: [], business: [], refresh: 0, toasts: [], errors: [], closed: 0, tabel: [] };
  const store = new Map();
  const localStorage = {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)); },
    removeItem: key => { store.delete(key); }
  };
  const c = {
    console,
    Intl,
    Date,
    navigator: { onLine: true },
    localStorage,
    currentUid: '',
    WORKSPACE_ID: 'main_workspace',
    firebaseConfig: { projectId: 'test' },
    nasStorageScope: () => 'scope',
    state: { shift: opts.shift || null, objects: [] },
    settings: { cycleMinutes: 30 },
    startShiftInFlight: false,
    requireEdit: () => true,
    appNotice: message => calls.errors.push(message),
    isNasRuntime: () => true,
    nasV2ShiftsEnabled: () => opts.v2 !== false,
    nasBusinessCommand: async (channel, target, fields) => {
      calls.business.push({ channel, target, fields });
      if (opts.businessThrows) throw new Error('shift-already-active');
      return { ok: true };
    },
    nasRefreshLine: async () => { calls.refresh += 1; },
    closeStartShiftModal: () => { calls.closed += 1; },
    showToastEl: (message, isError) => calls.toasts.push({ message, isError }),
    showError: message => calls.errors.push(message),
    // closeStartShiftModal и openTabelShiftForLine объявлены в самом
    // 15-shifts.js, поэтому подставные функции их не заменят: окно закрывается
    // через document, а табель не открывается без загруженных прав.
    document: { getElementById: () => ({ classList: { remove: () => { calls.closed += 1; } } }) },
    permissionsLoaded: false,
    window: {}
  };
  if (opts.create) c.window.__wtCreateShiftV2 = async input => { calls.create.push(input); return opts.create(input); };
  vm.createContext(c);
  vm.runInContext(source, c, { filename: file });
  return { c, calls };
}

test('мастер открывает свою смену через v2, а не старым маршрутом', async () => {
  const h = harness({ create: () => ({ ok: true, result: { shift: { shiftId: 'shift_new' } } }) });
  await h.c.startShiftWithObject('Тестовая смена', 'object_1', 'day');
  assert.equal(h.calls.business.length, 0, 'старый маршрут start не зовётся: он откажет при открытой чужой смене');
  assert.equal(h.calls.create.length, 1, 'смена создаётся маршрутом v2');
  const input = h.calls.create[0];
  assert.equal(input.objectId, 'object_1');
  assert.equal(input.shiftType, 'day', 'выбранный тип смены уходит как есть');
  assert.match(input.workDate, /^\d{4}-\d{2}-\d{2}$/, 'дата в формате сервера');
  assert.equal(input.cycleMinutes, 30, 'цикл из настроек');
  assert.equal(h.calls.refresh, 1, 'линия перечитывается');
  assert.equal(h.calls.closed, 1, 'окно выбора объекта закрывается');
  assert.deepEqual(h.calls.toasts.map(t => t.message), ['Смена начата']);
  assert.equal(h.calls.errors.length, 0);
});

test('отказ сервера виден понятным текстом, а не молчанием', async () => {
  const h = harness({
    create: () => ({ ok: false, code: 'duplicate-shift', message: 'Такая смена уже открыта: этот объект, дата и день/ночь уже есть в полосе смен.' })
  });
  await h.c.startShiftWithObject('Тестовая смена', 'object_1', 'day');
  assert.equal(h.calls.errors.length, 1, 'человек видит причину');
  assert.match(h.calls.errors[0], /уже открыта/);
  assert.equal(h.calls.closed, 0, 'окно остаётся открытым: можно выбрать другой объект или тип');
  assert.equal(h.calls.toasts.length, 0);
});

test('без v2 (старый сервер) работает прежний маршрут', async () => {
  const h = harness({ v2: false });
  await h.c.startShiftWithObject('Тестовая смена', 'object_1', 'night');
  assert.equal(h.calls.create.length, 0);
  assert.equal(h.calls.business.length, 1);
  assert.equal(h.calls.business[0].channel, 'start');
  assert.equal(JSON.stringify(h.calls.business[0].fields),
    JSON.stringify({ objectId: 'object_1', workShift: 'night' }));
});

test('без открытия v2-функции путь остаётся старым', async () => {
  const h = harness({});
  await h.c.startShiftWithObject('Тестовая смена', 'object_1', 'day');
  assert.equal(h.calls.business.length, 1, 'запасной путь не потерян');
});

test('тип смены по-прежнему обязателен', async () => {
  const h = harness({ create: () => ({ ok: true }) });
  await h.c.startShiftWithObject('Тестовая смена', 'object_1', '');
  assert.equal(h.calls.create.length, 0);
  assert.match(h.calls.errors[0], /Выберите тип смены/);
});
