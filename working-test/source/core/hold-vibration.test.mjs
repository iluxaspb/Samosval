// Регрессионный тест длинной вибрации удержания кнопок «Линии» (жалоба №99).
//
// Владелец: «при долгом удержании кнопок раньше была длинная вибрация, сейчас
// её нет, вибрация только в конце; она настраивается в шестерёнке, в разделе
// про вибрации». Здесь закреплено:
//   1) удержание вибрирует серией импульсов сразу и всё время, пока кнопка
//      нажата (не только по отпусканию);
//   2) длительность импульса берётся из настройки settings.holdVib (ползунок
//      «Удержание кнопок» в разделе «Вибрация»), 0 — выключено;
//   3) общий выключатель settings.hapticHold гасит удержание целиком;
//   4) выключенная вибрация действия (hapticLoad/Arrive/Ttn) не даёт и
//      удержанию вибрировать — как было раньше;
//   5) у новых установок есть разумные значения по умолчанию (25 мс, включено).
//
// Запуск: node --test working-test/source/core/hold-vibration.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const read = p => readFileSync(join(here, '..', p), 'utf8');
const tripActions = read('core/17-trip-actions.js');
const configState = read('core/00-config-state.js');

// Берём только блок удержания: остальной файл тянет сеть, смены и очередь.
function holdFragment() {
  const start = tripActions.indexOf('// === УДЕРЖАНИЕ ===');
  const end = tripActions.indexOf('function startArriveHold(', start);
  assert.ok(start > 0 && end > start, 'блок удержания найден в core/17-trip-actions.js');
  return tripActions.slice(start, end);
}

function makeHold(overrides = {}) {
  const pulses = [];
  const timers = { intervals: [], timeouts: [] };
  const exec = [];
  const btn = {
    style: { setProperty() {} },
    classList: { added: [], removed: [], add(c) { this.added.push(c); }, remove(c) { this.removed.push(c); } },
  };
  const settings = {
    hapticArrive: true,
    hapticLoad: true,
    hapticTtn: true,
    hapticHold: true,
    holdVib: 25,
    holdLoad: 0.5,
    holdArrive: 0.5,
    holdTtn: 0.5,
    cycleMinutes: 15,
    ...overrides.settings,
  };
  const state = {
    shift: { id: 'shift-1', ...(overrides.shift || {}) },
    truckStatus: { t1: { arriveStatus: true, lastLoadTimestamp: 0, ...(overrides.truckStatus || {}) } },
  };
  const listeners = {};
  const document = {
    addEventListener(type, fn) { listeners[type] = fn; },
    querySelector() { return null; },
  };
  const factory = new Function(
    'window', 'document', 'settings', 'state', 'requireEdit',
    'vibrate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout',
    'showToastEl', 'escapeHtml', 'appNotice',
    'vibArrive', 'vibLoad', 'vibTtn', 'toggleArrive', 'performLoad', 'toggleTtn', 'toggleNoReturn',
    'let isScrolling = false;\n' + holdFragment()
      + '\nreturn { startHold, cancelHold, getScrolling: () => isScrolling, setScrolling: v => { isScrolling = v; } };',
  );
  const api = factory(
    overrides.window || {}, document, settings, state, overrides.requireEdit || (() => true),
    ms => pulses.push(ms),
    (fn, ms) => { timers.intervals.push({ fn, ms, cleared: false }); return timers.intervals.length; },
    id => { const it = timers.intervals[id - 1]; if (it) it.cleared = true; },
    (fn, ms) => { timers.timeouts.push({ fn, ms, cleared: false }); return timers.timeouts.length; },
    id => { const t = timers.timeouts[id - 1]; if (t) t.cleared = true; },
    () => {}, () => {}, () => {},
    () => {}, () => {}, () => {},
    (id) => exec.push({ type: 'arrive', id }),
    (id) => exec.push({ type: 'load', id }),
    (id) => exec.push({ type: 'ttn', id }),
    (id) => exec.push({ type: 'no-return', id }),
  );
  if (!overrides.noStart) api.startHold({ currentTarget: btn }, overrides.type || 'load', 't1');
  return { pulses, timers, api, exec, btn, listeners };
}

test('удержание вибрирует сразу и продолжает импульсами, пока кнопка нажата', () => {
  const { pulses, timers } = makeHold({ settings: { holdVib: 30 } });
  assert.deepEqual(pulses, [30], 'нет первого импульса в начале удержания');
  const interval = timers.intervals.find(t => t.ms === 120);
  assert.ok(interval, 'нет повторов вибрации каждые 120 мс: вибрация только в конце');
  interval.fn();
  interval.fn();
  assert.deepEqual(pulses, [30, 30, 30], 'повторы удержания не вибрируют');
});

test('ползунок «Удержание кнопок»: 0 мс полностью выключает вибрацию удержания', () => {
  const { pulses, timers } = makeHold({ settings: { holdVib: 0 } });
  assert.deepEqual(pulses, [], 'при 0 мс удержание всё равно вибрирует');
  assert.equal(timers.intervals.length, 0, 'при 0 мс зря запускается таймер вибрации');
});

test('общий выключатель hapticHold гасит удержание', () => {
  const { pulses, timers } = makeHold({ settings: { hapticHold: false } });
  assert.deepEqual(pulses, [], 'hapticHold=false не выключил вибрацию удержания');
  assert.equal(timers.intervals.length, 0, 'при hapticHold=false зря идёт таймер');
});

test('выключенная вибрация действия не даёт вибрировать удержанию', () => {
  const { pulses } = makeHold({ settings: { hapticLoad: false } });
  assert.deepEqual(pulses, [], 'hapticLoad=false, а удержание вибрирует');
});

test('длительность импульса ограничена сверху и не ломается от мусора в настройке', () => {
  const huge = makeHold({ settings: { holdVib: 5000 } });
  assert.deepEqual(huge.pulses, [80], 'слишком длинный импульс не ограничен 80 мс');
  const broken = makeHold({ settings: { holdVib: 'abc' } });
  assert.deepEqual(broken.pulses, [], 'нечисловая настройка должна означать «выключено»');
});

test('у новых установок длинная вибрация включена по умолчанию (25 мс)', () => {
  assert.match(configState, /hapticHold:\s*true/, 'в настройках по умолчанию нет hapticHold: true');
  assert.match(configState, /holdVib:\s*25/, 'в настройках по умолчанию нет holdVib: 25');
});

test('клавиатура: Enter запускает удержание с вибрацией, окончание гасит серию', () => {
  const win = {
    started: 0, ended: 0,
    __lineKeyboardHoldStart() { this.started++; },
    __lineKeyboardHoldEnd() { this.ended++; },
  };
  const h = makeHold({ noStart: true, window: win });
  let prevented = false;
  h.api.startHold({ type: 'keydown', key: 'Enter', currentTarget: h.btn,
    preventDefault() { prevented = true; } }, 'load', 't1');
  assert.equal(prevented, true, 'keydown не подавил штатный click кнопки');
  assert.deepEqual(h.pulses, [25], 'клавиатурное удержание не вибрирует');
  assert.ok(h.btn.classList.added.includes('holding'), 'нет индикатора .holding');
  assert.equal(h.timers.intervals.length, 1, 'нет серии импульсов вибрации');
  assert.equal(h.timers.timeouts.length, 1, 'нет таймера удержания');
  assert.equal(win.started, 1, 'заморозка перерисовки не уведомлена о клавиатурном удержании');
  h.api.cancelHold(h.btn);
  assert.equal(h.timers.intervals[0].cleared, true, 'серия вибрации не остановлена');
  assert.equal(h.timers.timeouts[0].cleared, true, 'таймер удержания не снят');
  assert.ok(h.btn.classList.removed.includes('holding'), 'индикатор .holding не снят');
  assert.equal(win.ended, 1, 'окончание клавиатурного удержания не сняло заморозку');
  assert.equal(h.exec.length, 0, 'короткое нажатие выполнило действие');
});

test('клавиатура: автоповтор repeat не заводит второй таймер и не отменяет удержание', () => {
  const h = makeHold({ noStart: true });
  const ev = { type: 'keydown', key: 'Enter', currentTarget: h.btn, preventDefault() {} };
  h.api.startHold(ev, 'load', 't1');
  assert.equal(h.timers.timeouts.length, 1);
  assert.equal(h.timers.intervals.length, 1);
  h.api.startHold({ ...ev, repeat: true }, 'load', 't1');
  assert.equal(h.timers.timeouts.length, 1, 'repeat завёл второй таймер');
  assert.equal(h.timers.intervals.length, 1, 'repeat завёл вторую серию вибрации');
  assert.equal(h.btn.classList.removed.includes('holding'), false, 'repeat отменил удержание');
  h.timers.timeouts[0].fn();
  assert.deepEqual(h.exec, [{ type: 'load', id: 't1' }], 'полное удержание не выполнило действие');
  h.api.startHold({ ...ev, repeat: true }, 'load', 't1');
  assert.equal(h.timers.timeouts.length, 1, 'repeat после срабатывания завёл новый таймер');
  assert.equal(h.exec.length, 1, 'repeat после срабатывания дал дубль');
});

test('клавиатура: Escape, Tab и keyup отменяют удержание без записи', () => {
  for (const key of ['Escape', 'Tab', 'Enter']) {
    const h = makeHold({ noStart: true });
    h.api.startHold({ type: 'keydown', key: 'Enter', currentTarget: h.btn, preventDefault() {} }, 'load', 't1');
    if (key === 'Enter') h.api.cancelHold(h.btn);
    else h.api.startHold({ type: 'keydown', key, currentTarget: h.btn, preventDefault() {} }, 'load', 't1');
    assert.equal(h.timers.timeouts[0].cleared, true, `${key}: таймер не снят`);
    assert.equal(h.btn.classList.removed.includes('holding'), true, `${key}: .holding остался`);
    assert.equal(h.exec.length, 0, `${key}: отмена выполнила действие`);
  }
});

test('клавиатура: hs<=0 выполняет действие один раз без таймера и .holding, repeat не дублирует', () => {
  const h = makeHold({ noStart: true, settings: { holdLoad: 0 } });
  const ev = { type: 'keydown', key: ' ', currentTarget: h.btn, preventDefault() {} };
  h.api.startHold(ev, 'load', 't1');
  assert.deepEqual(h.exec, [{ type: 'load', id: 't1' }], 'hs<=0 не выполнил действие сразу');
  assert.equal(h.timers.timeouts.length, 0, 'hs<=0 завёл таймер удержания');
  assert.equal(h.timers.intervals.length, 0, 'hs<=0 завёл вибрацию удержания');
  assert.equal(h.btn.classList.added.includes('holding'), false, 'hs<=0 показал .holding');
  h.api.startHold({ ...ev, repeat: true }, 'load', 't1');
  assert.equal(h.exec.length, 1, 'автоповтор при hs<=0 дал дубль');
  const neg = makeHold({ noStart: true, settings: { holdLoad: -1 } });
  neg.api.startHold(ev, 'load', 't1');
  assert.equal(neg.exec.length, 1, 'отрицательный порог не выполнил действие один раз');
});

test('клавиатура: смена контекста смены не выполняет действие', () => {
  let active = 'shift-1';
  const win = { __wtActiveShiftId: () => active };
  const h = makeHold({ noStart: true, window: win, truckStatus: { shiftId: 'shift-1' } });
  h.api.startHold({ type: 'keydown', key: 'Enter', currentTarget: h.btn, preventDefault() {} }, 'load', 't1');
  assert.equal(h.timers.timeouts.length, 1, 'в своей смене удержание не началось');
  active = 'shift-2';
  h.timers.timeouts[0].fn();
  assert.equal(h.exec.length, 0, 'удержание выполнило действие в уже другой смене');
  assert.equal(h.btn.classList.removed.includes('holding'), true, '.holding остался после смены смены');
  active = 'shift-2';
  const h2 = makeHold({ noStart: true, window: win, truckStatus: { shiftId: 'shift-1' } });
  h2.api.startHold({ type: 'keydown', key: 'Enter', currentTarget: h2.btn, preventDefault() {} }, 'load', 't1');
  assert.equal(h2.timers.timeouts.length, 0, 'при чужом снимке машины удержание началось');
  assert.equal(h2.exec.length, 0, 'при чужом снимке машины действие выполнено');
});


test('касание: touchend/touchcancel снимают блокировку прокрутки, отпускание одного пальца — нет', () => {
  const h = makeHold({ noStart: true });
  const touch = (type, ys) => h.listeners[type]({
    touches: ys.map(y => ({ clientY: y, clientX: 0 })),
  });
  touch('touchstart', [100]);
  touch('touchmove', [40]);
  assert.equal(h.api.getScrolling(), true, 'жест >10 px не выставил isScrolling');
  touch('touchend', [40]);
  assert.equal(h.api.getScrolling(), true, 'отпускание одного из двух пальцев сняло блокировку прокрутки');
  touch('touchend', []);
  assert.equal(h.api.getScrolling(), false, 'touchend без оставшихся пальцев не снял isScrolling');
  touch('touchstart', [100]);
  touch('touchmove', [40]);
  touch('touchcancel', [40]);
  assert.equal(h.api.getScrolling(), true, 'touchcancel с оставшимся пальцем снял блокировку');
  touch('touchcancel', []);
  assert.equal(h.api.getScrolling(), false, 'touchcancel без оставшихся пальцев не снял isScrolling');
  h.api.startHold({ type: 'keydown', key: 'Enter', currentTarget: h.btn, preventDefault() {} }, 'load', 't1');
  assert.equal(h.timers.timeouts.length, 1, 'после завершённого жеста клавиатурное удержание не началось');
});
