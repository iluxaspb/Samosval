// Массовые решения в админке жалоб (Task 7 плана 2026-12-04).
//
// Проверяем без DOM: выбор только текущей секции, обязательную причину у
// «Отклонить», единственный operationId при двойном нажатии, снятие только
// успешных и повтор только отклонённых. Разметку и нажатия в браузере
// проверяет отдельный Chromium-прогон задачи 8.
//
// Запуск: node --test working-test/source/features/bug-report-admin-bulk.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, 'bug-report-admin.js'), 'utf8');
const css = readFileSync(join(here, '..', 'styles', 'bug-report.css'), 'utf8');

function loadModule(code = source) {
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'bug-report-admin.js' });
  return sandbox.SamosvalBugAdmin;
}

const admin = loadModule();
const id = letter => 'bug_' + letter.repeat(32);

test('выбор и «выбрать все» действуют только на текущую секцию', () => {
  const other = id('z');
  const first = id('a');
  const second = id('b');
  let selected = new Set([other]);
  selected = admin.selectSection(selected, [first, second], true);
  assert.deepEqual([...selected].sort(), [other, first, second].sort(), 'чужая секция не потерялась');
  selected = admin.selectSection(selected, [first], false);
  assert.deepEqual([...selected].sort(), [other, second].sort(), 'снятие только текущей секции');
});

test('пустой выбор не отправляется, а «Отклонить» требует причину', () => {
  assert.equal(admin.bulkRequestFor('release', [], ''), null);
  assert.equal(admin.bulkRequestFor('reject', [id('a'), id('b')], '   '), null);
  const request = admin.bulkRequestFor('reject', [id('a'), id('b')], ' не баг ');
  assert.ok(request);
  assert.equal(request.type, 'bug.reject');
  assert.equal(request.note, 'не баг');
  assert.match(request.id, /^bugop_[0-9a-f]+$/);
  assert.deepEqual([...request.reportIds], [id('a'), id('b')]);
});

test('двойное нажатие: одно действие и один operationId', () => {
  const gate = admin.makeBulkGate();
  let created = 0;
  const newId = () => { created += 1; return 'bugop_' + '1'.repeat(32); };
  const first = admin.planBulkAction(gate, 'release', [id('a')], '', newId);
  const second = admin.planBulkAction(gate, 'release', [id('a')], '', newId);
  assert.ok(first, 'первое нажатие проходит');
  assert.equal(second, null, 'второе нажатие заблокировано');
  assert.equal(created, 1, 'operationId создан ровно один раз');
  gate.end();
  assert.ok(admin.planBulkAction(gate, 'release', [id('a')], '', newId), 'после ответа можно снова');
});

test('после ответа снимаются только успешные, отклонённые остаются выделены', () => {
  const accepted = id('a');
  const rejected = id('b');
  const unknown = id('c');
  const selected = new Set([accepted, rejected, unknown]);
  const next = admin.selectionAfterBulk(selected, { accepted: [accepted], rejected: [rejected] });
  assert.deepEqual([...next].sort(), [rejected, unknown].sort());
});

test('повтор идёт только по отклонённым и получает новый id', () => {
  const rejected = [id('b'), id('c')];
  assert.deepEqual(admin.retryIds({ accepted: [id('a')], rejected }), rejected);
  assert.deepEqual([...admin.retryIds(null)], []);
  const request = admin.bulkRequestFor('release', rejected, '');
  assert.deepEqual([...request.reportIds], rejected);
});

test('подтверждение отказа называет число жалоб и точное последствие', () => {
  const text = admin.bulkConsequence('reject', 3);
  assert.match(text, /3/);
  assert.match(text, /архив/);
  assert.match(text, /причин/i);
  assert.match(text, /7 дн/i);
  assert.match(admin.bulkConsequence('release', 2), /2/);
  assert.match(admin.bulkConsequence('rework', 2), /2/);
});

test('понятные причины отказа сервера переводятся по-русски', () => {
  assert.match(admin.bulkCodeLabel('bug-report-archived'), /архив/i);
  assert.match(admin.bulkCodeLabel('bug-report-quarantined'), /шум|карантин/i);
  assert.match(admin.bulkCodeLabel('bug-report-wrong-status'), /стади/i);
  assert.match(admin.bulkCodeLabel('bug-report-not-found'), /не найдена/i);
  assert.equal(admin.bulkCodeLabel(''), 'не выполнено');
});

test('разметка: чекбоксы и «выбрать все» только в активных секциях', () => {
  const ready = { report_id: id('a'), number: 1, status: 'ready', message: 'готова', created_at: 1 };
  const released = { report_id: id('b'), number: 2, status: 'released', message: 'выпущена', created_at: 2 };
  const html = admin.dashboardHtml([ready, released], { ready: 1, released: 1 }, { total: 2 },
    { admin: true, selected: [id('a')] });
  assert.match(html, /data-bug-select="bug_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"/, 'у активной жалобы есть чекбокс');
  assert.doesNotMatch(html, /data-bug-select="bug_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"/, 'у выпущенной чекбокса нет');
  // Жалоба №42 (04.12.2026): секций больше нет, поэтому «выбрать все» одно —
  // на весь список карточек.
  assert.match(html, /data-bug-select-all="all"/, 'выбрать все жалобы списка');
  assert.equal((html.match(/data-bug-select-all=/g) || []).length, 1, 'глобальный выбор один');
  assert.match(html, /Выбрано: 1/, 'счётчик выбранного виден');
  assert.match(html, /Принять/);
  assert.match(html, /Отклонить/);
  assert.match(html, /Вернуть/);
});

// Жалоба №29 (04.12.2026): панель выбора не должна висеть на экране без выбора
// и занимать три строки. Появилась галочка — появилась одна компактная строка.
test('панель выбора появляется только с выбором и стоит одной строкой', () => {
  const ready = { report_id: id('a'), number: 1, status: 'ready', message: 'готова', created_at: 1 };
  const idle = admin.dashboardHtml([ready], { ready: 1 }, { total: 1 }, { admin: true });
  assert.doesNotMatch(idle, /data-bug-bulk/, 'без выбора панели нет');
  const chosen = admin.dashboardHtml([ready], { ready: 1 }, { total: 1 },
    { admin: true, selected: [id('a')] });
  assert.match(chosen,
    /class="bug-bulk"[^>]*>[\s\S]*?Выбрано: 1[\s\S]*?Принять[\s\S]*?Отклонить[\s\S]*?Вернуть[\s\S]*?data-bug-select-clear/,
    'счётчик, три действия и снятие выбора — в одном блоке');
  assert.doesNotMatch(chosen, /bug-bulk__head/, 'панель не делится на две строки-блока');
});

test('источник: единый массовый маршрут, блокировка кнопок и частичный результат', () => {
  assert.match(source, /\/api\/v1\/bugs\/bulk/, 'один массовый маршрут');
  assert.match(source, /data-bug-select-all/, 'выбор всей секции');
  assert.match(source, /data-bug-bulk-run/, 'массовые кнопки');
  assert.match(source, /data-bug-bulk-retry/, 'повтор только отклонённых');
  assert.match(source, /bulk\.gate\.begin\(\)|planBulkAction\(/, 'защита от двойного нажатия');
  assert.match(source, /bulk\.pending/, 'кнопки блокируются на время запроса');
  assert.match(source, /disabled/, 'видимая блокировка');
  assert.match(source, /role="dialog"/, 'модалка причины');
  assert.match(source, /aria-modal="true"/);
  assert.match(source, /data-bug-bulk-reason/, 'поле причины');
  assert.match(source, /selectionAfterBulk/, 'снятие только успешных');
});

test('CSS: touch-цели и отсутствие горизонтального overflow на 393 px', () => {
  assert.match(css, /\.bug-bulk\b/);
  assert.match(css, /\.bug-dash-select\b/);
  assert.match(css, /min-height:\s*44px/, 'кнопки/чекбоксы не меньше 44 px');
  assert.match(css, /flex-wrap:\s*wrap/, 'панель переносится, а не вылезает');
  assert.match(css, /min-width:\s*0/, 'длинный текст не растягивает строку');
});

// Жалоба №42 (04.12.2026): вместе с секциями ушла и их полоса заголовка.
// «Выбрать все» стоит в одной строке со счётчиком карточек.
test('«выбрать все» стоит в строке счётчика карточек', () => {
  const ready = { report_id: id('a'), number: 1, status: 'ready', message: 'готова', created_at: 1 };
  const html = admin.dashboardHtml([ready], { ready: 1 }, { total: 1 }, { admin: true });
  assert.match(html,
    /class="bug-dash-listbar">[\s\S]{0,400}?data-bug-select-all="all"/,
    'счётчик и «все» — одна строка');
  assert.doesNotMatch(html, /bug-dash-block__select/, 'отдельной полосы выбора нет');
  assert.match(css, /\.bug-dash-listbar\s*\{[^}]*display:\s*flex/, 'строка счётчика — flex');
});
