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
  // Время выводится по часам устройства, поэтому ожидание считаем так же:
  // тест обязан проходить и на сервере CI, где часы стоят по UTC.
  const shown = new Date(at);
  const hhmm = String(shown.getHours()).padStart(2, '0') + ':' +
    String(shown.getMinutes()).padStart(2, '0');
  assert.match(html, new RegExp(hhmm.replace(':', '\\:')), 'время последнего события');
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

// Жалоба №11 (04.12.2026): владелец нажал «Выпустить», карточка и счётчики
// называли жалобу выпущенной, а публикации не было. Подпись «выпущена» имеет
// право стоять только там, где выпуск подтверждён живой сверкой канала.
const requested = () => ({
  report_id: 'bug_' + 'b'.repeat(32),
  number: 11,
  status: 'released',
  message: 'Написано, что выпущена 1.17.52, а по факту ничего не выпущено',
  created_at: Date.parse('2026-12-04T09:00:00+03:00'),
  work_state: 'idle',
  candidate: {summary: 'пять жалоб исправлены', version: '1.17.52', build: 'd520c4f6fab62d12'},
  decision: {publish: {requested: true, done: false, state: 'requested', at: '2026-12-04T07:01:17.341Z'}},
  diagnosis: {verdict: 'confirmed'}
});

test('жалоба с запросом выпуска не называется выпущенной', () => {
  const label = admin.statusLabel(requested());
  assert.doesNotMatch(label, /исправлен/i, 'исправление не подтверждено публикацией');
  assert.doesNotMatch(label, /^выпущена$/, 'слово «выпущена» без публикации — обман');
  assert.match(label, /выпуск/i);
});

test('подготовленная версия подписана как «ещё не выпущена»', () => {
  const html = admin.itemHtml(requested(), true);
  assert.match(html, /ещё не выпущен/i, 'номер версии не выдаёт себя за выпущенный');
  assert.match(html, /1\.17\.52/, 'номер подготовленной версии всё же виден');
});

test('счётчики не записывают в «Выпущено» ждущие публикации', () => {
  const html = admin.statsHtml({total: 3, released: 3, published: 0, awaitingRelease: 3, archived: 0});
  assert.match(html, /Выпущено<b>0<\/b>/, 'подтверждённых выпусков нет — ноль');
  assert.match(html, /Ждёт выпуска<b>3<\/b>/, 'ждущие публикации посчитаны отдельно');
});

test('в списке статусов ждущее выпуска подписано честно и считается отдельно', () => {
  const html = admin.countsHtml({released: 5, awaitingRelease: 2, archive: 0});
  assert.match(html, /ждёт выпуска · 2/, 'фильтр не называет ждущие выпуска выпущенными');
  assert.doesNotMatch(html, /выпущена · 5/);
});

// Жалоба №17 (04.12.2026): ждущие выпуска должны быть видны сверху сводки, а не
// теряться среди плиток. Кнопка выпуска — только администратору.
test('верхняя плашка называет точное число ждущих выпуска', () => {
  const html = admin.releaseAlertHtml({waiting: 2, awaitingRelease: 1}, {}, null, true);
  assert.match(html, /Ждут выпуска: 3/);
  assert.match(html, /2 готовы к выпуску/);
  assert.match(html, /data-bug-release-all="1"/, 'кнопка выпуска есть у администратора');
  assert.match(html, /Выпустить · 2/);
});

test('без ждущих выпуска плашки нет, а без прав — нет кнопки', () => {
  assert.equal(admin.releaseAlertHtml({waiting: 0, awaitingRelease: 0}, {}, null, true), '');
  const html = admin.releaseAlertHtml({waiting: 1}, {}, null, false);
  assert.match(html, /Ждут выпуска: 1/);
  assert.doesNotMatch(html, /data-bug-release-all/);
});

// Жалоба №18 (04.12.2026): сводка — единый центр. Итерации и статистика
// больше не живут только в старом списке.
test('сводка показывает итерации и статистику вместе с секциями', () => {
  const html = admin.dashboardHtml([], {}, {total: 0, archived: 0}, {
    admin: true,
    batches: [{batchId: 'bat_1', number: 3, status: 'running', reports: 2, tasks: 2, tasksDone: 0}],
    pending: [],
  });
  assert.match(html, /Итерация №3/, 'лента итераций видна в сводке');
  assert.match(html, /bug-admin-stats/, 'статистика видна в сводке');
  assert.match(html, /Все жалобы и фильтры/, 'полный список — фильтр сводки, а не второй центр');
});

// Жалобы №23–26 (04.12.2026): проверенная жалоба — это «можно запустить», а не
// «ждёт разбора». Владелец видел проверенные заявки в разделе разбора и не
// понимал, что с ними уже можно работать.
test('проверенная жалоба лежит в «Проверено — можно запустить», а не в разборе', () => {
  const checked = {
    ...published(), report_id: 'bug_' + 'c'.repeat(32), number: 23, status: 'checked',
    archived_at: null, archived_reason: null, archive_note: null,
    work_state: 'idle', decision: {},
  };
  const fresh = {
    ...checked, report_id: 'bug_' + 'd'.repeat(32), number: 25, status: 'new',
  };
  const html = admin.dashboardHtml([checked, fresh], {checked: 1, new: 1}, {total: 2}, {admin: true});
  assert.match(html, /Проверено — можно запустить<\/span><span class="bug-dash-block__count">1/,
    'проверенная жалоба стоит в своём разделе');
  assert.match(html, /Ждут разбора<\/span><span class="bug-dash-block__count">1/,
    'в разборе осталась только новая жалоба');
});

test('проверенная жалоба предлагает «Запустить», а не только разбор', () => {
  const checked = {
    ...published(), report_id: 'bug_' + 'c'.repeat(32), number: 23, status: 'checked',
    archived_at: null, decision: {}, work_state: 'idle',
  };
  assert.ok(admin.actionKinds(checked).includes('launch'), 'запуск в работу доступен');
});

test('пользовательский статус не раскрывает внутренние этапы службы', () => {
  assert.equal(admin.userStatus({ status: 'new' }).label, 'Принято');
  assert.equal(admin.userStatus({ status: 'checking' }).label, 'Разбираем');
  assert.equal(admin.userStatus({ status: 'working' }).label, 'Исправляем');
  assert.equal(admin.userStatus({ status: 'ready' }).label, 'Ждём решения');
  assert.equal(admin.userStatus({ status: 'released' }).label, 'Выпускаем');
  assert.equal(admin.userStatus({ status: 'archived' }).label, 'Закрыто');
});

test('верхняя строка центра обращений честно показывает свежесть сигнала', () => {
  const fresh = admin.centerStatusHtml({
    worker: {status: 'working', message: 'OpenCode разбирает обращения'},
    events: [{at: Date.now() - 2 * 60 * 1000, title: 'Проверка начата'}]
  });
  assert.match(fresh, /OpenCode разбирает обращения/);
  assert.match(fresh, /Последний сигнал/);
  const stale = admin.centerStatusHtml({
    worker: {status: 'working', message: 'OpenCode работает'},
    events: [{at: Date.now() - 20 * 60 * 1000, title: 'Старый сигнал'}]
  });
  assert.match(stale, /нет свежего сигнала/);
});

test('очередь обращений выделяет мои, ожидающие ответа и просроченные', () => {
  const now = Date.now();
  const reports = [
    {status: 'new', assignee_uid: 'me', updated_at: now},
    {status: 'ready', assignee_uid: 'other', due_at: now - 1000},
    {status: 'working', assignee_uid: 'me', due_at: now + 60000},
    {status: 'checking', waiting_for: 'requester', updated_at: now}
  ];
  const queues = admin.queueCounts(reports, {uid: 'me', now});
  assert.equal(queues.mine, 2);
  assert.equal(queues.waiting, 1);
  assert.equal(queues.overdue, 1);
});

test('мобильная карточка отделяет обращение от инженерной работы', () => {
  const html = admin.mobileCardHtml({number: 42, message: 'Не сохраняется рейс', status: 'working', author_name: 'Иван', assignee_name: 'Олег'});
  assert.match(html, /Не сохраняется рейс/);
  assert.match(html, /Исправляем/);
  assert.match(html, /Ответственный/);
  assert.match(html, /Инженерная работа/);
});

test('счётчики плавающей кнопки показывают новые, в работе и ждут ответа', () => {
  const html = admin.fabCountersHtml({new: 3, working: 2, waiting: 1});
  assert.match(html, /Новые<b>3<\/b>/);
  assert.match(html, /В работе<b>2<\/b>/);
  assert.match(html, /Ждут ответа<b>1<\/b>/);
});

test('сводка помечает пустые очереди для компактного мобильного режима', () => {
  const html = admin.dashboardHtml([], {new: 0, working: 0, ready: 0}, {total: 0}, {admin: true});
  assert.match(html, /bug-dash-block is-queue is-empty/);
  assert.match(html, /bug-dash-block is-working is-empty/);
});

test('мобильный центр показывает пять рабочих очередей и единую ленту', () => {
  const html = admin.mobileCenterHtml([
    {number: 7, report_id: 'bug_7', status: 'new', message: 'Не сохраняется рейс'},
    {number: 8, report_id: 'bug_8', status: 'working', message: 'Пропала машина'}
  ], {new: 1, working: 1}, {uid: 'me', now: Date.now()});
  for (const label of ['Новые', 'Мои', 'Ждут ответа', 'В работе', 'Просрочены']) assert.match(html, new RegExp(label));
  assert.match(html, /Не сохраняется рейс/);
  assert.match(html, /Пропала машина/);
});

test('мобильная карточка содержит рабочие действия и историю', () => {
  const html = admin.mobileDetailHtml({number: 7, status: 'new', message: 'Не сохраняется рейс', author_name: 'Иван', notes: [{text: 'Проверить на линии'}]});
  assert.match(html, /На анализ/);
  assert.doesNotMatch(html, /Назначить/);
  assert.doesNotMatch(html, /Изменить статус/);
  assert.match(html, /История/);
  assert.match(html, /Проверить на линии/);
});
