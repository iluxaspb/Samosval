// Жалоба №41 (04.12.2026): «есть смена, которая не закрывается».
//
// Мастер был хозяином смены, смена зависла в «закрывается», а кнопки
// «Завершить закрытие» и «Отменить закрытие» были отключены. Причина — клиент
// требовал право матрицы close_shift, которого у мастера нет, хотя сервер
// (canCloseShift) закрытие хозяину разрешает. Теперь клиент повторяет правило
// сервера: хозяин смены, старший прораб, администратор.
//
// Файлы — фрагменты общей сборки, поэтому проверяем исходники: разметку листа
// собирает DOM-код, а решение «можно ли закрыть» — чистые функции.
//
// Запуск: node --test working-test/source/core/shift-close-owner.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const read = name => readFileSync(join(here, name), 'utf8');
const permissions = read('02-permissions.js');
const shifts = read('15-shifts.js');
const navigation = read('19-navigation.js');
const undoRedo = readFileSync(join(here, '..', 'features', 'undo-redo.js'), 'utf8');

test('№41: закрытие смены проверяет хозяйство, а не только право матрицы', () => {
  const gate = /function canCloseShiftNow\(shiftId\)\{([\s\S]*?)\n  \}/.exec(permissions);
  assert.ok(gate, 'на клиенте есть общий гейт закрытия смены');
  assert.match(gate[1], /role === 'admin'/, 'администратор закрывает');
  assert.match(gate[1], /role === 'senior_foreman'/, 'старший прораб закрывает');
  assert.match(gate[1], /shiftOwnerUidFor\(shiftId\)/, 'хозяин конкретной смены закрывает');
  assert.match(gate[1], /hasPermission\('close_shift'\)/, 'право матрицы остаётся запасным путём');
});

test('№41: кнопка «Закрыть смену» пускает хозяина, а не требует close_shift', () => {
  assert.match(shifts, /canCloseShiftNow\(target\.shiftId\)/, 'кнопка спрашивает гейт закрытия');
  const start = shifts.indexOf('async function closeShift() {');
  const end = shifts.indexOf('function openStartShiftModal', start);
  assert.ok(start > 0 && end > start, 'функция закрытия на месте');
  const body = shifts.slice(start, end);
  assert.doesNotMatch(body, /requireEdit\('close_shift'\)/,
    'право close_shift больше не единственный вход');
});

test('№41: лист управления проверяет закрытие по id смены', () => {
  assert.match(navigation, /management\.canClose\(targetShiftId\)/, 'кнопки закрытия знают свою смену');
  assert.doesNotMatch(navigation, /management\.canClose\(\)/, 'проверки без id не осталось');
});

test('№41: зависшую смену видно в листе, даже если она не выбрана', () => {
  // Смена в «закрывается» может не быть активной: тогда раньше блок закрытия
  // не рисовался вовсе, и сделать было нечего.
  assert.match(navigation, /const stuckRow = activeRow \? null : visibleRows\.find\(row => row/,
    'лист ищет закрывающуюся смену, которую человек вправе закрыть');
  assert.match(navigation, /row\.state === 'closing' \|\| row\.closing === true/,
    'признак зависшего закрытия');
  assert.match(navigation, /const targetShiftId = activeShiftId \|\| \(stuckRow \? stuckRow\.shiftId : null\)/,
    'цель закрытия — активная или зависшая смена');
});

test('№41: журнал истории больше не просит сервер без права', () => {
  assert.match(undoRedo, /function canUndo\(\) \{\s*return canViewHistoryJournal\(\);/,
    'журнал закрыт тем же гейтом, что и на сервере');
});
