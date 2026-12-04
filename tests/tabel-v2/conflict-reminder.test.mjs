// Жалоба №19 (04.12.2026): кнопок «Конфликты» и «Обновить» в шапке табеля
// больше нет. Конфликт показывается сам модальным окном с удобным прочтением
// различий и выбором «решить сейчас» или «Позже». Если владелец отложил,
// окно возвращается через пять минут, пока конфликт не разрешён.
//
// Здесь проверяется именно повтор напоминания — без DOM и без ожидания
// настоящих пяти минут: часы и показ окна подставляются тестом.
//
// Запуск: node --test tests/tabel-v2/conflict-reminder.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {autoConflicts} from '../../working-test/tabel-v2/conflict-view.mjs';

// Часы с ручным ходом: помним таймеры по задержке и запускаем нужную.
function fakeClock() {
  let seq = 0;
  const timers = new Map();
  return {
    setTimeout(fn, ms) { const id = ++seq; timers.set(id, {fn, ms}); return id; },
    clearTimeout(id) { timers.delete(id); },
    run(ms) {
      const due = [...timers.entries()].filter(([, t]) => t.ms === ms);
      for (const [id, t] of due) { timers.delete(id); t.fn(); }
      return due.length;
    },
    delays() { return [...timers.values()].map((t) => t.ms); },
  };
}

// Поддельный табель: только то, что нужно автоматическому показу конфликтов.
function fakeTabel(jobs) {
  return {
    store: {closed: false, state: {jobs}, listeners: new Set()},
    root: {getClientRects: () => [{}]},
  };
}

function setup(jobs, {remindMs = 5 * 60 * 1000} = {}) {
  const clock = fakeClock();
  const shown = [];
  const closers = [];
  const s = fakeTabel(jobs);
  const ui = autoConflicts(s, {
    show: (_s, id) => {
      shown.push(id);
      return {addEventListener: (type, fn) => { if (type === 'close') closers.push(fn); }};
    },
    openDialog: () => false,
    visible: () => true,
    remindMs,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  return {clock, shown, closers, s, ui};
}

test('конфликт показывается сам, без кнопки в шапке', () => {
  const {clock, shown} = setup([{id: 'j1', status: 'conflict'}]);
  clock.run(0);
  assert.deepEqual(shown, ['j1'], 'окно конфликта должно открыться само');
});

test('«Позже» откладывает разбор, а через пять минут окно возвращается', () => {
  const {clock, shown, closers} = setup([{id: 'j1', status: 'conflict'}]);
  clock.run(0);
  closers.at(-1)();
  assert.ok(clock.delays().includes(5 * 60 * 1000), 'напоминание поставлено на пять минут');
  clock.run(0);
  assert.deepEqual(shown, ['j1'], 'сразу после «Позже» окно не мешает повторно');
  clock.run(5 * 60 * 1000);
  clock.run(0);
  assert.deepEqual(shown, ['j1', 'j1'], 'через пять минут окно показано снова');
});

test('разрешённый конфликт больше не напоминает о себе', () => {
  const {clock, shown, closers, s} = setup([{id: 'j1', status: 'conflict'}]);
  clock.run(0);
  s.store.state.jobs.length = 0; // владелец выбрал версию — конфликт исчез
  closers.at(-1)();
  clock.run(0);
  clock.run(5 * 60 * 1000);
  assert.deepEqual(shown, ['j1'], 'после разрешения окно не возвращается');
});

test('несколько конфликтов читаются по одному, у каждого свой срок напоминания', () => {
  const {clock, shown, closers} = setup([
    {id: 'j1', status: 'conflict'},
    {id: 'j2', status: 'conflict'},
  ]);
  clock.run(0);
  assert.deepEqual(shown, ['j1']);
  closers.at(-1)();
  clock.run(0);
  assert.deepEqual(shown, ['j1', 'j2'], 'после первого окна сразу открывается второй конфликт');
  closers.at(-1)();
  clock.run(0);
  assert.deepEqual(shown, ['j1', 'j2'], 'третьего окна нет — конфликтов всего два');
  clock.run(5 * 60 * 1000);
  clock.run(0);
  assert.deepEqual(shown, ['j1', 'j2', 'j1', 'j2'], 'оба отложенных конфликта напомнили о себе');
});

test('новый конфликт показывается сразу, не дожидаясь напоминания', () => {
  const {clock, shown, closers, s} = setup([{id: 'j1', status: 'conflict'}]);
  clock.run(0);
  closers.at(-1)();
  s.store.state.jobs.push({id: 'j2', status: 'conflict'});
  clock.run(0);
  assert.deepEqual(shown, ['j1', 'j2'], 'новый конфликт не ждёт пять минут');
});
