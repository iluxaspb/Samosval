// Выбор смены для закрытия (55-close-target.js) — дефект 01.12.2026.
//
// Симптом: смену нельзя было закрыть ни мастером, ни хозяином смены, ни
// администратором — сервер отвечал 409 shift-already-closed.
//
// Причина: в многосменном режиме старый снимок линии отвечает
// 409 multiple-active-shifts, `state.shift` остаётся от прежней (уже закрытой)
// смены, и кнопка «Закрыть смену» слала id именно оттуда. Проверяем правило
// выбора цели: при живом v2 — смена из полосы, без v2 — старый снапшот.
//
// Запуск: node --test working-test/source/core/55-close-target.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = fileURLToPath(new URL('./', import.meta.url));
const file = here + '55-close-target.js';
const sandbox = { console };
vm.createContext(sandbox);
vm.runInContext(readFileSync(file, 'utf8'), sandbox, { filename: file });
const target = sandbox.WorkingTestCloseTarget || {};

// Объекты приходят из песочницы vm: у них другой прототип, поэтому
// deepEqual (deepStrictEqual) ругался бы на «same structure but not
// reference-equal». Сравниваем обычную копию — значения, а не прототип.
function plain(value) {
  return value === null || typeof value !== 'object' ? value : Object.assign({}, value);
}

const ACTIVE = { shiftId: 'shift_now', state: 'active' };
const CLOSING = { shiftId: 'shift_closing', state: 'closing' };
const CLOSED = { shiftId: 'shift_old', state: 'closed' };

test('модуль публикует правило выбора смены', () => {
  assert.equal(typeof target.pick, 'function', 'WorkingTestCloseTarget.pick');
});

test('v2: закрывается смена из полосы, а не старая из снапшота линии', () => {
  // Тот самый дефект: старый снапшот указывает на уже закрытую смену.
  const picked = target.pick({
    v2: true,
    rows: [ACTIVE, CLOSED],
    activeId: 'shift_now',
    legacyShift: { id: 'shift_old', isActive: false }
  });
  assert.deepEqual(plain(picked), { shiftId: 'shift_now', closing: false, source: 'v2' });
});

test('v2: закрывающаяся смена узнаётся как closing, а не как новая', () => {
  const picked = target.pick({ v2: true, rows: [ACTIVE, CLOSING], activeId: 'shift_closing' });
  assert.deepEqual(plain(picked), { shiftId: 'shift_closing', closing: true, source: 'v2' });
  // Флаг closing без state тоже считается закрытием.
  const byFlag = target.pick({ v2: true, rows: [{ shiftId: 'shift_x', closing: true }], activeId: 'shift_x' });
  assert.equal(byFlag.closing, true);
});

test('v2: смена не выбрана или уже закрыта — закрывать нечего', () => {
  assert.equal(target.pick({ v2: true, rows: [ACTIVE], activeId: '' }), null, 'нет выбранной смены');
  assert.equal(target.pick({ v2: true, rows: [ACTIVE], activeId: 'shift_missing' }), null, 'смены нет в полосе');
  assert.equal(target.pick({ v2: true, rows: [CLOSED], activeId: 'shift_old' }), null, 'закрытая смена');
});

test('без v2: цель — старый снапшот линии, но только открытая или закрывающаяся', () => {
  assert.deepEqual(
    plain(target.pick({ v2: false, legacyShift: { id: 'shift_legacy', isActive: true } })),
    { shiftId: 'shift_legacy', closing: false, source: 'legacy' }
  );
  assert.deepEqual(
    plain(target.pick({ v2: false, legacyShift: { id: 'shift_legacy', closing: true } })),
    { shiftId: 'shift_legacy', closing: true, source: 'legacy' }
  );
  assert.equal(target.pick({ v2: false, legacyShift: { id: 'shift_legacy', isActive: false } }), null,
    'закрытая смена без v2 — «Смена не начата», как раньше');
  assert.equal(target.pick({ v2: false, legacyShift: null }), null);
  // Старое поле shiftId тоже читается: снапшот отдаёт и id, и shiftId.
  assert.equal(target.pick({ v2: false, legacyShift: { shiftId: 'shift_legacy', isActive: true } }).shiftId, 'shift_legacy');
});

test('мусор на входе не роняет выбор', () => {
  assert.equal(target.pick(null), null);
  assert.equal(target.pick({}), null);
  assert.equal(target.pick({ v2: true, rows: 'нет', activeId: 'shift_now' }), null);
});
