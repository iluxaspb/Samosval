// Жалобы №6, №9, №10 (04.12.2026): выпущенная жалоба уходит в архив, в карточке
// первым идёт краткий итог работ, в сводке видно «все жалобы обработаны» и
// последнее событие работы, а статус называет выпущенную версию.
//
// Проверяем без DOM: разметку собирают чистые функции, поэтому браузерный
// прогон для этих правил не нужен.
//
// Запуск: node --test working-test/source/features/bug-report-admin-status.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, 'bug-report-admin.js'), 'utf8');

function loadModule() {
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'bug-report-admin.js' });
  return sandbox.SamosvalBugAdmin;
}

const admin = loadModule();

// Выпущенная жалоба: публикация подтверждена службой, версия и сборка есть.
const published = () => ({
  report_id: 'bug_' + 'a'.repeat(32),
  number: 6,
  status: 'released',
  message: 'В сводке жалоб выполненная заявка видна как «Выполнено»',
  expected: 'Выполненные заявки уходят в архив',
  created_at: Date.parse('2026-12-04T09:00:00+03:00'),
  archived_at: Date.parse('2026-12-04T10:00:00+03:00'),
  archived_reason: 'released',
  archive_note: 'исправлено и выпущено в 1.17.52',
  work_state: 'done',
  candidate: { summary: 'выполненные жалобы перенесены в архив' },
  decision: {
    publish: {
      requested: true, done: true, state: 'done',
      version: '1.17.52', build: 'abc123def456', at: '2026-12-04T10:00:00+03:00'
    }
  },
  diagnosis: { verdict: 'confirmed', cause: 'нет фильтра архива', next_step: 'поправить список' }
});

test('статус выпущенной жалобы называет исправление и версию', () => {
  const label = admin.statusLabel(published());
  assert.match(label, /исправлен/i, 'слово «исправлена» видно в статусе');
  assert.match(label, /1\.17\.52/, 'номер выпущенной версии виден в статусе');
});

test('в карточке первым идёт краткий итог: что заявлено и что сделано', () => {
  const html = admin.outcomeHtml(published());
  assert.match(html, /Заявлено:/, 'есть исходная жалоба пользователя');
  assert.match(html, /Сделано:/, 'есть краткий итог работ');
  assert.match(html, /архив/, 'итог работ описывает фактическое исправление');
  assert.match(html, /1\.17\.52/, 'виден номер выпущенной версии');
});

test('итог стоит выше вердикта в раскрытой карточке', () => {
  const html = admin.itemHtml(published(), true);
  const outcome = html.indexOf('bug-admin-outcome');
  const verdict = html.indexOf('Вердикт проверки');
  assert.ok(outcome >= 0, 'блок итога есть');
  assert.ok(verdict >= 0, 'вердикт есть');
  assert.ok(outcome < verdict, 'итог работ выше вердикта');
});

test('сводка без текущих жалоб крупно говорит, что всё обработано', () => {
  const html = admin.dashboardHtml([], { released: 3 }, { total: 3, archived: 3 }, { admin: true });
  assert.match(html, /Все жалобы обработаны/, 'крупный итог виден');
  assert.match(html, /0 текущих/, 'ноль текущих назван явно');
});

test('сводка показывает последнее событие работы с временем', () => {
  const at = Date.parse('2026-12-04T09:41:00+03:00');
  const html = admin.liveHtml([{ at, title: 'Жалоба №6: правка', detail: 'шаг тесты' }]);
  assert.match(html, /09:41/, 'время последнего события');
  assert.match(html, /Жалоба №6: правка/, 'краткое описание по-русски');
});

test('ссылка из push ведёт на жалобу, а не в чат', () => {
  assert.equal(admin.bugLinkId('#bugs=bug_' + 'a'.repeat(32)), 'bug_' + 'a'.repeat(32));
  assert.equal(admin.bugLinkId('#bugs'), '', 'раздел жалоб без конкретной записи');
  assert.equal(admin.bugLinkId('#chat'), null, 'чат — не жалоба');
  assert.equal(admin.bugLinkId(''), null);
});

test('выпущенная жалоба уходит из текущих, даже если даты архива нет', () => {
  // Старые выпуски не проставляли archived_at: статус released и publish done
  // уже означают архив (жалоба №6).
  const legacy = published();
  delete legacy.archived_at;
  delete legacy.archived_reason;
  delete legacy.archive_note;
  const html = admin.dashboardHtml([legacy], { released: 1 }, { total: 1, archived: 1 }, { admin: true });
  assert.match(html, /Все жалобы обработаны/, 'в текущих такой жалобы нет');
  assert.match(html, /0 текущих/);
  assert.doesNotMatch(html, /Ждут выпуска<\/span><span class="bug-dash-count">1/, 'счётчик ожидания не считает выпущенное');
});

test('service worker различает жалобу и чат при нажатии на push', () => {
  const sw = readFileSync(join(here, '..', 'service-worker.js'), 'utf8');
  assert.match(sw, /open-bugs/, 'жалоба открывается своим сообщением');
  assert.match(sw, /#bugs/, 'адрес жалобы распознаётся');
  assert.match(source, /open-bugs/, 'админка принимает сообщение сервис-воркера');
});
