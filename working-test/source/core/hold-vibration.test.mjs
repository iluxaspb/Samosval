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
  const btn = {
    style: { setProperty() {} },
    classList: { add() {}, remove() {} },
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
    shift: { id: 'shift-1' },
    truckStatus: { t1: { arriveStatus: true, lastLoadTimestamp: 0 } },
  };
  const document = {
    addEventListener() {},
    querySelector() { return null; },
  };
  const factory = new Function(
    'window', 'document', 'settings', 'state', 'requireEdit', 'isScrolling',
    'vibrate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout',
    'showToastEl', 'escapeHtml', 'appNotice',
    holdFragment() + '\nreturn { startHold, cancelHold };',
  );
  const api = factory(
    {}, document, settings, state, () => true, false,
    ms => pulses.push(ms),
    (fn, ms) => { timers.intervals.push({ fn, ms }); return timers.intervals.length; },
    () => {},
    (fn, ms) => { timers.timeouts.push({ fn, ms }); return timers.timeouts.length; },
    () => {}, () => {}, () => {},
  );
  api.startHold({ currentTarget: btn }, overrides.type || 'load', 't1');
  return { pulses, timers, api };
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
