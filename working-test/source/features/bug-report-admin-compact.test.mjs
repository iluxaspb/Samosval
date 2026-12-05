// Жалобы №35–40 (04.12.2026): верх админки жалоб компактнее.
//
// №35 — «Все жалобы обработаны» живёт внутри верхнего блока запуска, а не
//       отдельной карточкой ниже.
// №36 — категория и статус пишутся сверху карточки, а не цветными блоками
//       посреди текста.
// №37 — чекбокс выбора стоит внутри карточки рядом с номером и не сужает её.
// №38 — «Ход работы сейчас» есть в сводке, когда блока запуска нет.
// №77 — «Ход работы» в блоке запуска — таймлайн 5–8 событий, а не бегущая
//       строка; кнопка «Ход работы» из блока убрана.
// №39 — в раскрытой карточке сначала вердикт, потом оригинальный текст;
//       кнопки компактные, техника — под спойлером «Подробнее».
// №40 — плитки сводки прокручиваются влево-вправо одной строкой.
//
// Проверяем без DOM: разметку собирают чистые функции.
//
// Запуск: node --test working-test/source/features/bug-report-admin-compact.test.mjs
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

const PACK = {
  available: true, ready: 2, paused: false, active: null,
  pending: false, release: false, error: ''
};
const SERVICE = { available: true, paused: false, pausedAt: null, pausedBy: null, note: null };

const report = () => ({
  report_id: 'bug_' + 'a'.repeat(32),
  number: 39,
  status: 'checked',
  category: 'bug',
  message: 'Нажал «Погрузку», а карточка не открылась',
  expected: 'Карточка открывается',
  created_at: Date.parse('2026-12-04T09:00:00+03:00'),
  work_state: 'done',
  diagnosis: {
    verdict: 'confirmed',
    cause: 'обработчик не привязан',
    next_step: 'поправить обработчик'
  },
  tech: { version: '1.17.62', build: '30b898bc12831747', screen: 'line', role: 'admin' },
  steps: [{ stage: 'тесты', detail: 'зелёные', ok: true }]
});

test('№35: «Все жалобы обработаны» стоит внутри верхнего блока запуска', () => {
  const html = admin.packHtml(PACK, true, { service: SERVICE, events: [], allDone: true });
  assert.match(html, /Все жалобы обработаны/, 'итог виден в блоке запуска');
  assert.ok(html.indexOf('data-bug-pack') < html.indexOf('Все жалобы обработаны'),
    'итог не отдельной карточкой ниже, а в верхнем блоке');
  // Сводка не повторяет этот блок, когда он уже наверху.
  const dash = admin.dashboardHtml([], { released: 3 }, { total: 3, archived: 3 },
    { admin: true, liveInPack: true });
  assert.doesNotMatch(dash, /bug-dash-clear/, 'второго блока «всё обработано» нет');
});

// Жалоба №77 (05.12.2026): «Ход работы» бегущей строкой читать неудобно —
// одно событие и то уезжает. Теперь в верхнем блоке таймлайн из 5–8 последних
// событий: время, что случилось и этап. Кнопка «Ход работы» из блока убрана —
// её место занял таймлайн.
test('№77: «Ход работы» — таймлайн последних событий, а не бегущая строка', () => {
  const at = Date.parse('2026-12-04T09:41:00+03:00');
  const events = [
    { at: at + 60000, title: 'Шаг: тесты', stage: 'tests', kind: 'stage' },
    { at, title: 'Разбор готов: №40', detail: 'причина найдена', kind: 'analysis' },
  ];
  const html = admin.packHtml(PACK, true, { service: SERVICE, live: events });
  assert.match(html, /bug-pack__timeline/, 'таймлайн в верхнем блоке');
  assert.doesNotMatch(html, /bug-pack__live|is-scrolling|bug-pack-shift/,
    'бегущей строки больше нет');
  assert.match(html, /data-bug-live/, 'контейнер живой ленты сохранён');
  assert.match(html, /bug-pack__tl-time/, 'у события есть время');
  assert.match(html, /Шаг: тесты/, 'событие видно текстом');
  assert.match(html, /bug-pack__tl-stage[^>]*>тесты/, 'у события есть этап');
  assert.ok(html.indexOf('Шаг: тесты') < html.indexOf('Разбор готов'),
    'свежие события сверху');
  // Отдельной кнопки-действия «Ход работы» в ряду больше нет; вся история
  // открывается тонкой ссылкой в шапке таймлайна.
  assert.doesNotMatch(html, /bug-pack__events"|bug-pack__events /, 'старой кнопки-действия нет');
  assert.match(html, /bug-pack__timeline-more[^>]*data-bug-events-open="1"/, 'вся история открывается из таймлайна');
});

test('№77: таймлайн показывает 5–8 последних событий, а не все', () => {
  const base = Date.parse('2026-12-04T09:00:00+03:00');
  const events = Array.from({ length: 15 }, (_, i) => ({
    at: base + i * 60000, title: 'Событие ' + i
  }));
  const html = admin.packHtml(PACK, true, { service: SERVICE, live: events });
  const count = (html.match(/bug-pack__tl-item/g) || []).length;
  assert.ok(count >= 5 && count <= 8, 'в таймлайне 5–8 событий: ' + count);
  assert.match(html, /Событие 14/, 'самое свежее событие на месте');
  assert.doesNotMatch(html, /Событие 0</, 'самые старые события не тянутся');
});

test('№77: пустой таймлайн честно говорит, что событий нет', () => {
  const html = admin.packHtml(PACK, true, { service: SERVICE, live: [] });
  assert.match(html, /Пока событий нет/);
  assert.doesNotMatch(html, /bug-pack__tl-item/, 'пустых строк не рисуем');
});

test('№38: строка «Ход работы сейчас» есть в сводке, когда блока запуска нет', () => {
  const at = Date.parse('2026-12-04T09:41:00+03:00');
  const dash = admin.dashboardHtml([], {}, { total: 0, archived: 0 },
    { events: [{ at, title: 'Жалоба №40: правка' }], liveInPack: false });
  assert.match(dash, /bug-dash-live/, 'в сводке своя строка, когда блока нет');
  assert.match(dash, /Жалоба №40: правка/);
});

test('№36: категория и статус стоят сверху карточки, а не в тексте', () => {
  const html = admin.itemHtml(report(), true);
  const top = html.indexOf('bug-admin-item__top');
  const head = html.indexOf('bug-admin-item__head');
  const category = html.indexOf('bug-admin-category');
  const status = html.indexOf('bug-admin-status');
  assert.ok(top >= 0, 'у карточки есть верхняя полоса');
  assert.ok(top < head, 'полоса стоит выше заголовка');
  assert.ok(category > top && category < head, 'категория в верхней полосе');
  assert.ok(status > top && status < head, 'статус в верхней полосе');
});

test('№37: чекбокс выбора внутри карточки и не отнимает у неё ширину', () => {
  const html = admin.itemHtml(report(), false, true);
  const select = html.indexOf('data-bug-select');
  const head = html.indexOf('bug-admin-item__head');
  assert.ok(select >= 0, 'чекбокс есть');
  assert.ok(select < head, 'чекбокс стоит в карточке рядом с номером');
  assert.doesNotMatch(html, /bug-dash-item--card/, 'внешней обёртки, сужавшей карточку, нет');
  assert.match(css, /\.bug-admin-item__top\s*\{[^}]*display:\s*flex/, 'верхняя полоса держит чекбокс и метки');
  assert.match(css, /\.bug-dash-select\s*\{[^}]*min-width:\s*28px/, 'чекбокс небольшой');
});

test('№39: сначала вердикт, потом оригинальный текст, техника под «Подробнее»', () => {
  const html = admin.itemHtml(report(), true);
  const verdict = html.indexOf('Вердикт проверки');
  const message = html.lastIndexOf('Нажал «Погрузку»');
  assert.ok(verdict >= 0, 'вердикт есть');
  assert.ok(message > verdict, 'оригинальный текст идёт после вердикта');
  assert.match(html, /<details class="bug-admin-more"[\s\S]*?<summary>Подробнее<\/summary>/,
    'техническая информация свёрнута под спойлер');
  assert.ok(html.indexOf('bug-admin-tech') > html.indexOf('bug-admin-more'),
    'техника лежит внутри спойлера');
});

test('№39: кнопки действий компактные', () => {
  const block = /\.bug-admin-actions\s*\{([^}]*)\}/.exec(css);
  assert.ok(block, 'правило кнопок есть');
  assert.match(block[1], /gap:\s*4px/, 'кнопки стоят плотнее');
  assert.match(css, /\.bug-admin-actions \.btn[^{]*\{[^}]*min-height:\s*34px/,
    'кнопки ниже, но остаются нажимаемыми');
});

test('№40: плитки сводки прокручиваются одной строкой', () => {
  const chips = /\.bug-dash-chips\s*\{([^}]*)\}/.exec(css);
  assert.ok(chips, 'правило плиток есть');
  assert.match(chips[1], /flex-wrap:\s*nowrap/, 'плитки не раздувают верх на несколько строк');
  assert.match(chips[1], /overflow-x:\s*auto/, 'лишние плитки прокручиваются влево-вправо');
});

test('№40: разделы админки идут одной прокручиваемой строкой', () => {
  const compact = readFileSync(join(here, 'admin-compact.js'), 'utf8');
  const tabs = /\.admin-tabs\{([^}]*)\}/.exec(compact);
  assert.ok(tabs, 'правило ряда разделов есть');
  assert.match(tabs[1], /flex-wrap:nowrap/, 'разделы не разъезжаются на три ряда');
  assert.match(tabs[1], /overflow-x:auto/, 'лишние разделы прокручиваются влево-вправо');
  const button = /\.admin-tab-btn\{([^}]*)\}/.exec(compact);
  assert.ok(button, 'правило кнопки раздела есть');
  assert.match(button[1], /flex:0 0 auto/, 'кнопка не сжимается и не рвёт подпись');
  assert.match(button[1], /min-height:32px/, 'кнопка ниже прежней, но нажимается');
});
