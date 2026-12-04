// Жалобы №42–43 (04.12.2026): сводка жалоб — простые карточки по статусам,
// а статусы «в работе» и «на анализе» показывают, что работа идёт.
//
// №42 — в сводке нет секций-категорий: один список карточек с номером и
//       статусом, отсортированный по статусу.
// №43 — вокруг статуса «в работе»/«на анализе» крутится обводка прогресса,
//       а при «уменьшить движение» анимация выключается.
//
// Проверяем без DOM: разметку собирают чистые функции, стили читаем из CSS.
//
// Запуск: node --test working-test/source/features/bug-report-admin-flat.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, 'bug-report-admin.js'), 'utf8');
const css = readFileSync(join(here, '..', 'styles', 'bug-report.css'), 'utf8');

function loadModule() {
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'bug-report-admin.js' });
  return sandbox.SamosvalBugAdmin;
}

const admin = loadModule();

// Жалоба с заданным статусом и номером: всё остальное для сводки не важно.
function report(number, status) {
  return {
    report_id: 'bug_' + String(number).padStart(32, '0'),
    number,
    status,
    category: 'bug',
    message: 'Жалоба №' + number,
    created_at: Date.parse('2026-12-04T09:00:00+03:00')
  };
}

test('№42: сводка — один список карточек без секций-категорий', () => {
  const reports = [report(1, 'new'), report(2, 'working'), report(3, 'ready')];
  const html = admin.dashboardHtml(reports, {}, { total: 3, archived: 0 }, { admin: true });
  assert.doesNotMatch(html, /bug-dash-block/, 'секций-категорий со счётчиками нет');
  assert.match(html, /class="bug-dash-list"/, 'карточки идут одним списком');
  // Каждая карточка по-прежнему с номером и статусом.
  assert.match(html, /№1/, 'номер первой карточки');
  assert.match(html, /bug-admin-status is-new[^>]*>новая/, 'статус первой карточки');
  assert.match(html, /bug-admin-status is-working[^>]*>в работе/, 'статус второй карточки');
});

test('№42: карточки отсортированы по статусу, а не по порядку ответа', () => {
  // Ответ сервера нарочно вперемешку: выпуск раньше работы, работа раньше
  // решения. Сводка обязана расставить карточки по ходу работы.
  const reports = [
    report(1, 'released'),
    report(2, 'working'),
    report(3, 'new'),
    report(4, 'ready'),
    report(5, 'checked')
  ];
  const html = admin.dashboardHtml(reports, {}, { total: 5, archived: 0 }, { admin: true });
  const order = ['№4', '№3', '№5', '№2', '№1'];
  const positions = order.map(mark => html.indexOf(mark));
  assert.ok(positions.every(pos => pos >= 0), 'все карточки на месте: ' + positions);
  const sorted = positions.slice().sort((a, b) => a - b);
  assert.deepEqual(positions, sorted,
    'порядок: ждёт решения → новая → проверена → в работе → ждёт выпуска');
});

test('№42: архив и шум в общий список не попадают', () => {
  const archived = report(1, 'released');
  archived.archived_at = Date.parse('2026-12-04T10:00:00+03:00');
  const html = admin.dashboardHtml([archived, report(2, 'new')], {}, { total: 2, archived: 1 },
    { admin: true });
  assert.doesNotMatch(html, /№1/, 'архивная жалоба не висит в текущем списке');
  assert.match(html, /№2/, 'текущая жалоба на месте');
});

// Кольцо рисует псевдоэлемент статуса: текст при этом не вращается.
function ringOf(status) {
  const re = new RegExp('\\.bug-admin-status\\.is-' + status + '::after[^{]*\\{([^}]*)\\}');
  return re.exec(css);
}

test('№43: у статуса «в работе» крутится обводка прогресса', () => {
  const working = ringOf('working');
  assert.ok(working, 'обводка статуса «в работе» есть');
  assert.match(working[1], /animation\s*:/, 'обводка анимирована');
  assert.match(css, /@keyframes\s+bug-status-spin/, 'есть кадры вращения');
  assert.match(css, /conic-gradient/, 'обводка — вращающийся градиент');
});

test('№43: у статуса «на анализе» та же обводка прогресса', () => {
  const analysis = ringOf('analysis');
  assert.ok(analysis, 'обводка статуса «на анализе» есть');
  assert.match(analysis[1], /animation\s*:/, 'обводка анимирована');
});

test('№43: при «уменьшить движение» обводка стоит на месте', () => {
  const blocks = [];
  const re = /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n\}/g;
  let hit;
  while ((hit = re.exec(css))) blocks.push(hit[1]);
  const reduced = blocks.find(text => /bug-admin-status\.is-working/.test(text));
  assert.ok(reduced, 'статус «в работе» есть в правиле уменьшенного движения');
  assert.match(reduced, /animation:\s*none/, 'анимация выключается');
});

// Жалоба №45 (04.12.2026): «У цветного статуса обдумывается нет анимации,
// надо тоже добавить, потому что это тоже рабочий процесс». «Обдумывается» —
// такая же движущаяся стадия, как «на анализе» и «в работе».
test('№45: у статуса «обдумывается» тоже крутится обводка прогресса', () => {
  const mulling = ringOf('mulling');
  assert.ok(mulling, 'обводка статуса «обдумывается» есть');
  assert.match(mulling[1], /animation\s*:/, 'обводка анимирована');
});

test('№45: у «обдумывается» свой цвет, чтобы обводка была видна', () => {
  assert.match(css, /\.bug-admin-status\.is-mulling\s*\{[^}]*color\s*:/,
    'цвет статуса задан переменной темы');
});

test('№45: при «уменьшить движение» обводка «обдумывается» стоит', () => {
  const blocks = [];
  const re = /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n\}/g;
  let hit;
  while ((hit = re.exec(css))) blocks.push(hit[1]);
  const reduced = blocks.find(text => /bug-admin-status\.is-mulling/.test(text));
  assert.ok(reduced, 'статус «обдумывается» есть в правиле уменьшенного движения');
  assert.match(reduced, /animation:\s*none/, 'анимация выключается');
});
