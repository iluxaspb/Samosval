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
  // Жалоба №29 (04.12.2026): плитки статистики слились с верхними счётчиками в
  // один компактный блок, а не остались вторым блоком внизу.
  assert.match(html, /data-bug-summary/, 'числа сводки — один блок');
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
  const html = admin.dashboardHtml([fresh, checked], {checked: 1, new: 1}, {total: 2}, {admin: true});
  // Жалоба №42 (04.12.2026): разделов больше нет, но подпись статуса осталась
  // честной — проверенную жалобу нельзя называть «ждёт разбора».
  assert.match(html, /№23/, 'проверенная жалоба в списке');
  assert.match(html, /№25/, 'новая жалоба в списке');
  const checkedCard = /bug-admin-item__num">№23[\s\S]{0,400}?bug-admin-status is-([a-z]+)/.exec(html);
  assert.ok(checkedCard, 'у проверенной жалобы виден статус');
  assert.equal(checkedCard[1], 'checked', 'статус проверенной — «проверена», а не разбор');
});

test('проверенная жалоба предлагает «Запустить», а не только разбор', () => {
  const checked = {
    ...published(), report_id: 'bug_' + 'c'.repeat(32), number: 23, status: 'checked',
    archived_at: null, decision: {}, work_state: 'idle',
  };
  assert.ok(admin.actionKinds(checked).includes('launch'), 'запуск в работу доступен');
});

// Жалоба №48 (04.12.2026): «обдумывается» стоял фиолетовым рядом с фиолетовой
// меткой «предложение» и сливался с ней. Цвет статуса — нейтральный цвет темы
// (в тёмной теме почти белый), а не фиолетовый.
test('№48: статус «обдумывается» не фиолетовый, а нейтральный цвет темы', () => {
  const rule = /\.bug-admin-status\.is-mulling\s*\{([^}]*)\}/.exec(css);
  assert.ok(rule, 'у статуса «обдумывается» есть своё правило цвета');
  assert.doesNotMatch(rule[1], /--violet/, 'фиолетовый цвет убран');
  assert.match(rule[1], /var\(--text\)/, 'цвет берётся из темы — в тёмной теме он белый');
});

// Жалоба №50 (04.12.2026): где нужен шаг владельца — ободок плавно пульсирует,
// где работа уже идёт — ободок крутится. Это разные состояния, и их нельзя
// путать: пульсация зовёт нажать кнопку, вращение говорит «идёт работа».
test('№50: статусы, требующие действия, плавно пульсируют', () => {
  assert.match(css, /@keyframes bug-status-pulse/, 'есть анимация пульсации');
  for (const status of ['new', 'checked', 'ready', 'released']) {
    assert.match(
      css,
      new RegExp(`\\.bug-admin-status\\.is-${status}::before[^{]*\\{[^}]*bug-status-pulse`),
      `статус «${status}» пульсирует`,
    );
  }
});

test('№50: рабочие статусы крутят ободок, в том числе «проверяется»', () => {
  const spinRule = /\.bug-admin-status\.is-analysis[\s\S]{0,1500}?bug-status-spin/.exec(css);
  assert.ok(spinRule, 'у рабочих статусов есть вращение');
  assert.match(spinRule[0], /\.is-checking/, '«проверяется» тоже рабочая стадия');
  assert.match(spinRule[0], /\.is-mulling/, '«обдумывается» тоже рабочая стадия');
});

test('№50: при «уменьшить движение» пульсация и вращение выключаются', () => {
  const reduced = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(css);
  assert.ok(reduced, 'есть блок «уменьшить движение»');
  assert.match(reduced[1], /is-new::before[\s\S]{0,300}?animation: none/, 'пульсация выключена');
  assert.match(reduced[1], /is-analysis::after[\s\S]{0,200}?animation: none/, 'вращение выключено');
});

// Жалоба №48 (04.12.2026): пока пачка в работе, вторая ставится в очередь и
// начнётся сама. Кнопка меняется на «В очередь», идущая работа не прерывается.
// Жалоба №75 (05.12.2026): галочки «выпустить сразу» больше нет — запуск
// только в работу, выпуск отдельным решением владельца.
test('№48: пока пачка работает, кнопка ставит следующую в очередь', () => {
  const state = {
    available: true, ready: 3, paused: false,
    active: {runId: 'run_1', status: 'running', count: 2},
    next: null,
  };
  const html = admin.packHtml(state, true, {});
  assert.match(html, /data-bug-pack-start="1"(?![^>]*disabled)/, 'кнопка запуска доступна');
  assert.match(html, /В очередь/, 'подпись честно говорит про очередь');
  assert.match(html, /· 3/, 'на кнопке число жалоб');
  assert.doesNotMatch(html, /data-bug-pack-release/, 'галочки выпуска нет (жалоба №75)');
  assert.doesNotMatch(html, /data-bug-pack-start="1"[^>]*disabled/, 'кнопка не выключена');
});

test('№48: очередь уже занята — второй очереди не предлагаем', () => {
  const state = {
    available: true, ready: 3, paused: false, release: false,
    active: {runId: 'run_1', status: 'running', count: 2},
    next: {runId: 'run_2', status: 'queued', count: 3},
  };
  const html = admin.packHtml(state, true, {});
  assert.match(html, /data-bug-pack-start="1"[^>]*disabled/, 'кнопка выключена: очередь занята');
  assert.match(html, /Отменить очередь/, 'видно, что снимается именно очередь');
  assert.match(admin.packStatusText(state), /далее в очереди: 3/, 'статус называет очередь');
});

test('№48: следующая заявка приходит с сервера отдельно от идущей', () => {
  const next = admin.packAfterLoad({}, {
    ready: 4, paused: false,
    active: {runId: 'run_1', status: 'running', count: 2},
    next: {runId: 'run_2', status: 'queued', count: 4},
    last: null,
  });
  assert.equal(next.active.runId, 'run_1');
  assert.equal(next.next.runId, 'run_2');
  // Жалоба №75: выпуск больше не выбирается в блоке пачки, поэтому состояния
  // release в нём нет вовсе.
  assert.equal('release' in next, false, 'выбора выпуска в блоке пачки нет');
});

// Жалоба №50 (04.12.2026): «Прошлые версии» внизу сводки. Кнопка только у
// администратора, откат — с подтверждением и без нейросети.
test('№50: кнопка «Прошлые версии» есть внизу сводки только у администратора', () => {
  const adminHtml = admin.dashboardHtml([], {}, {total: 0}, {admin: true});
  assert.match(adminHtml, /data-bug-rollback-open="1"/, 'кнопка отката у администратора');
  assert.match(adminHtml, /Прошлые версии/, 'подпись кнопки');
  assert.ok(adminHtml.indexOf('data-bug-rollback-open') > adminHtml.indexOf('bug-dashboard__footer'),
    'кнопка стоит в самом низу сводки');
  const userHtml = admin.dashboardHtml([], {}, {total: 0}, {admin: false});
  assert.doesNotMatch(userHtml, /data-bug-rollback-open/, 'обычный пользователь откат не видит');
});

test('№50: состояние отката называется простыми словами', () => {
  assert.equal(admin.rollbackStateText({active: null, last: null}), '');
  assert.match(admin.rollbackStateText({active: {status: 'running', version: '1.17.60'}}), /идёт/);
  assert.match(admin.rollbackStateText({active: {status: 'queued', version: '1.17.60'}}), /в очереди/);
  assert.match(admin.rollbackStateText({last: {status: 'done', version: '1.17.60'}}), /канал обновлён/);
  assert.match(admin.rollbackStateText({last: {status: 'failed', note: 'нет сборки'}}), /не удался · нет сборки/);
});

test('№50: список прошлых версий берётся из истории версий', () => {
  const historySource = readFileSync(join(here, 'release-history.js'), 'utf8');
  assert.match(historySource, /window\.WORKING_TEST_RELEASES\s*=/, 'история версий отдаёт список окну отката');
});

// ---------- жалоба №55: «в работе», а работы нет ----------

// Владелец нажал «Запустить работу», карточка молчала: статус «в работе»,
// шаги работы без подписи, ни слова о том, что задачу никто не взял. Задача 54
// простояла так 8 часов (жалоба №55, 05.12.2026). Если работы ещё нет, карточка
// обязана сказать это прямо.
test('№55: жалоба в работе без запущенной сессии говорит, что ждёт службу', () => {
  const waiting = {
    report_id: 'bug_' + 'f'.repeat(32),
    number: 54,
    status: 'working',
    work_state: 'idle',
    category: 'bug',
    message: 'Не даёт сделать скриншот',
    created_at: Date.parse('2026-12-04T22:48:16Z'),
    decision: {type: 'bug.launch', byName: 'Илья Игоревич', at: '2026-12-04T22:51:59.984Z'},
    tech: {},
  };
  const html = admin.itemHtml(waiting, true);
  assert.match(html, /Ждёт запуска работы/, 'карточка называет ожидание службы');
  assert.doesNotMatch(html, /Идёт работа в OpenCode/, 'работы нет — «идёт работа» было бы неправдой');
});

test('№55: когда сессия действительно идёт, карточка говорит о работе, а не об ожидании', () => {
  const running = {
    report_id: 'bug_' + 'e'.repeat(32),
    number: 54,
    status: 'working',
    work_state: 'running',
    work_note: 'работает',
    category: 'bug',
    message: 'Не даёт сделать скриншот',
    created_at: Date.parse('2026-12-04T22:48:16Z'),
    tech: {},
  };
  const html = admin.itemHtml(running, true);
  assert.match(html, /Идёт работа в OpenCode/, 'идёт работа — так и написано');
  assert.doesNotMatch(html, /Ждёт запуска работы/, 'ожидания нет');
});
