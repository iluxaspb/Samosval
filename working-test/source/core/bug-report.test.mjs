// Тест кнопки 🐞 и админского раздела «Жалобы».
//
// Договор: docs/bug-report-20261201.md. Проверяем то, что нельзя увидеть
// глазами в юнит-прогоне: формат номера жалобы, разбор строки журнала запросов,
// состав технических данных, очередь без сети, личное право 🐞 и связку
// «вкладка админа → модуль разбора жалоб». Настоящее окно и сеть проверяет
// браузерный прогон, здесь — только логика и договорённости о полях.
//
// Запуск: node --test working-test/source/core/bug-report.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const read = (...parts) => readFileSync(join(here, ...parts), 'utf8');

const reportSource = read('..', 'features', 'bug-report.js');
const adminSource = read('..', 'features', 'bug-report-admin.js');
const permissionsSource = read('02-permissions.js');
const configState = read('00-config-state.js');
const lineUi = read('18-line-ui.js');
const auth = read('05-authentication.js');
const shell = read('..', 'shell.html');
const css = read('..', 'styles', 'bug-report.css');
const modules = JSON.parse(read('..', '..', 'modules.json'));

// ---------- загрузка модулей в песочницу без DOM ----------
//
// Модули рассчитаны на браузер: без `document` они только объявляют функции и
// ничего не рисуют. Именно это и нужно — проверить чистые помощники.

function loadModule(source, extra) {
  const sandbox = Object.assign({ console }, extra || {});
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'module.js' });
  return sandbox;
}

let randomCalls = 0;
const report = loadModule(reportSource, {
  crypto: {
    getRandomValues: bytes => {
      // Счётчик вместо случайности: номер должен меняться от вызова к вызову,
      // а сам генератор проверяется отдельно — на «нет crypto» ниже.
      randomCalls += 1;
      for (let i = 0; i < bytes.length; i++) bytes[i] = (randomCalls * 31 + i) % 256;
      return bytes;
    }
  }
});
const admin = loadModule(adminSource);

// ---------- отправка жалобы ----------

test('номер жалобы — bug_ и 32 шестнадцатеричных знака (договор п. 5)', () => {
  const id = report.SamosvalBugReport.newReportId();
  assert.match(id, /^bug_[0-9a-f]{32}$/, 'формат reportId: bug_ + 32 hex');
  assert.notEqual(id, report.SamosvalBugReport.newReportId(), 'номер не повторяется');
});

test('без crypto.getRandomValues номер тоже создаётся и держит формат', () => {
  const bare = loadModule(reportSource);
  assert.match(bare.SamosvalBugReport.newReportId(), /^bug_[0-9a-f]{32}$/);
});

test('строка журнала запросов разбирается в метод, путь, код и время', () => {
  const parsed = report.SamosvalBugReport.parseNetLine('POST /api/v1/line/operations → 409 · 420 мс');
  // Объект приходит из песочницы vm: сравниваем поля, а не прототипы.
  assert.equal(parsed.m, 'POST');
  assert.equal(parsed.p, '/api/v1/line/operations');
  assert.equal(parsed.s, 409);
  assert.equal(parsed.ms, 420);
  assert.equal(report.SamosvalBugReport.parseNetLine('что-то другое'), null, 'чужая строка не разбирается');
});

test('жалоба уходит на POST /api/v1/bugs с Bearer-токеном и полем kind', () => {
  assert.match(reportSource, /'\/api\/v1\/bugs'/, 'адрес отправки');
  assert.match(reportSource, /Authorization: 'Bearer ' \+ token/, 'обычный вход по Bearer-токену');
  // Видов три: жалоба, сбой приложения и пожелание на будущее (договор п. 5
  // и раздел 9: план на будущее).
  assert.match(reportSource, /kind: payload\.kind === 'error' \? 'error' : payload\.kind === 'plan' \? 'plan' : 'complaint'/,
    'kind = complaint | error | plan (договор п. 5)');
  // Обязательные поля тела запроса.
  for (const field of ['reportId', 'screen', 'screenTitle', 'message', 'expected', 'tech']) {
    assert.match(reportSource, new RegExp('\\b' + field + ':'), 'поле тела ' + field);
  }
});

test('технические данные собираются по договору п. 3', () => {
  for (const field of ['version', 'build', 'channel', 'screen', 'route', 'role', 'online', 'ua', 'viewport', 'console', 'net', 'context']) {
    assert.match(reportSource, new RegExp('\\b' + field + ':'), 'поле tech.' + field);
  }
  assert.match(reportSource, /CONSOLE_KEEP = 40/, 'до 40 записей журнала');
  assert.match(reportSource, /NET_KEEP = 20/, 'до 20 запросов');
  assert.match(reportSource, /BODY_LIMIT = 32 \* 1024/, 'тело не больше 32 КБ');
  assert.match(reportSource, /working-test-version/, 'версия из meta-тега сборки');
});

test('без сети жалоба ждёт в телефоне и уходит при связи', () => {
  assert.match(reportSource, /QUEUE_KEY = 'samsval\.bugReports\.queue\.v1'/, 'ключ очереди');
  assert.match(reportSource, /localStorage\.setItem\(QUEUE_KEY/, 'очередь пишется на телефон');
  assert.match(reportSource, /addEventListener\('online'/, 'по событию online очередь отправляется');
  assert.match(reportSource, /queueAdd\(payload\)/, 'при обрыве связи жалоба остаётся в очереди');
  assert.match(reportSource, /Жалоба сохранена/, 'человеку сказано, что жалоба сохранена');
});

test('отказы сервера объясняются по-русски (403, 429, 400)', () => {
  assert.match(reportSource, /bug-report-not-allowed[\s\S]{0,80}Вам не выдано право сообщать об ошибках/,
    '403 — нет права');
  assert.match(reportSource, /bug-report-rate-limit[\s\S]{0,80}Слишком часто/, '429 — ограничение частоты');
  assert.match(reportSource, /invalid-bug-report[\s\S]{0,80}проверьте текст/, '400 — неверная жалоба');
});

test('текст жалобы ограничен 5–4000 символами, ожидание — 2000', () => {
  assert.match(reportSource, /MESSAGE_MIN = 5/);
  assert.match(reportSource, /MESSAGE_MAX = 4000/);
  assert.match(reportSource, /EXPECTED_MAX = 2000/);
});

test('повтор жалобы помечается «такая уже есть»', () => {
  assert.match(reportSource, /result\.duplicate \? ' \(такая уже есть\)'/, 'дубль виден человеку');
  assert.match(reportSource, /'Жалоба ' \+ number \+ ' отправлена'/, 'подтверждение с номером');
});

test('окно ошибки шлёт ту же жалобу с kind=error и без ожидания', () => {
  assert.match(reportSource, /kind: 'error'/, 'сбой приложения помечается kind=error');
  assert.match(reportSource, /expected: '',/, 'у сбоя пустое ожидание');
  assert.match(reportSource, /root\.sendBugReportFromError = /, 'окно ошибки зовёт отправку по имени');
  assert.match(lineUi, /error-panel-send/, 'в окне ошибки есть кнопка «Сообщить о проблеме»');
  assert.match(lineUi, /Сообщить о проблеме/);
  assert.match(lineUi, /window\.sendBugReportFromError\(text\)/, 'нажатие зовёт модуль жалоб');
  assert.match(lineUi, /sendBtn\.hidden = pending \|\| \(!alreadySent && !allowed\)/, 'до результата нет CTA, после — только при праве либо подтверждённой отправке');
});

// Жалоба №12 (решение владельца 02.12.2026): окно «Сообщить об ошибке» должно
// быть маленьким, в одну строчку, с кнопкой «Закрыть» сверху и маленькой
// «Отправить» внизу. Жалоба №47 (04.12.2026): галочки техданных и второй
// кнопки «Отмена» больше нет, зато есть «Скриншот» и «Указать на объект».
// Поля «Что вы ожидали?» тоже нет: в договоре оно осталось только у сервера и
// уходит пустым. Окно двигается за заголовок, чтобы видеть экран.
test('окно жалобы компактное: одна строка, «Закрыть» сверху, скриншот', () => {
  assert.match(reportSource, /data-bug-message/, 'поле «Что вы делали и что пошло не так» осталось');
  assert.doesNotMatch(reportSource, /data-bug-expected/, 'поля «Что вы ожидали?» больше нет');
  assert.doesNotMatch(reportSource, /Как должно было быть/, 'подсказки второго поля больше нет');
  assert.doesNotMatch(reportSource, /data-bug-tech/, 'галочки техданных больше нет — они всегда с жалобой');
  // Жалоба №57: надпись заменил красный квадрат-крестик с именем «Закрыть».
  assert.match(reportSource, /data-bug-cancel[^>]*aria-label="Закрыть"/, 'кнопка «Закрыть» сверху');
  assert.doesNotMatch(reportSource, /data-bug-cancel>Отмена</, 'второй кнопки «Отмена» внизу нет');
  assert.match(reportSource, /data-bug-shot=/, 'кнопка «Скриншот»');
  assert.match(reportSource, /data-bug-mark=/, 'кнопка «Указать на объект»');
  assert.match(reportSource, /data-bug-send>Отправить</, 'кнопка «Отправить» внизу');
  // Ожидание остаётся в теле жалобы (договор п. 5): в окне поля нет, уходит пусто.
  assert.match(reportSource, /expected: expected,/, 'поле expected по-прежнему в теле жалобы');
});

test('окно жалобы двигается за заголовок и не затемняет экран', () => {
  assert.match(reportSource, /data-bug-drag/, 'заголовок — ручка перетаскивания');
  assert.match(reportSource, /addEventListener\('pointerdown', startDrag\)/, 'перетаскивание начинается по нажатию');
  assert.match(reportSource, /setPointerCapture\(event\.pointerId\)/, 'палец не теряет окно при быстром движении');
  assert.match(reportSource, /dialog\.style\.left = /, 'окно двигается по горизонтали');
  assert.match(reportSource, /dialog\.style\.top = /, 'окно двигается по вертикали');
  assert.match(reportSource, /dialog\.show\(\)/, 'окно не модальное — экран за ним виден и живой');
  assert.doesNotMatch(reportSource, /showModal\(/, 'модального затемнения больше нет');
  assert.match(reportSource, /addEventListener\('keydown',[\s\S]{0,120}Escape/, 'Esc по-прежнему закрывает окно');
  const head = /\.bug-report-head\s*\{([^}]*)\}/.exec(css);
  assert.ok(head, 'стиль заголовка окна');
  assert.match(head[1], /cursor:\s*move/, 'за заголовок берутся как за ручку');
  assert.match(head[1], /touch-action:\s*none/, 'на телефоне движение окна не превращается в прокрутку');
  const dialogRule = /\.bug-report-dialog\s*\{([^}]*)\}/.exec(css);
  assert.ok(dialogRule, 'стиль окна');
  assert.match(dialogRule[1], /position:\s*fixed/, 'окно плавает поверх экрана');
  assert.match(dialogRule[1], /z-index:\s*\d+/, 'окно выше кнопки 🐞');
  assert.match(dialogRule[1], /width:\s*min\(100% - 16px, 3\d\dpx\)/, 'окно узкое, а не во весь экран');
  assert.doesNotMatch(css, /\.bug-report-dialog::backdrop/, 'экран не затемняется');
  const actions = /\.bug-report-actions\s*\.btn\s*\{([^}]*)\}/.exec(css);
  assert.ok(actions, 'стиль нижних кнопок');
  assert.match(actions[1], /flex:\s*0 0 auto/, 'кнопки маленькие, а не во всю ширину');
});

// ---------- личное право ----------

function permissionSandbox(overrides) {
  const sandbox = Object.assign({
    state: { users: [] },
    currentUid: 'u1',
    currentUserRole: 'master',
    currentUserStatus: 'active',
    permissionsLoaded: true,
    wtSession: null
  }, overrides || {});
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(permissionsSource, sandbox, { filename: '02-permissions.js' });
  return sandbox;
}

test('сводка раскладывает жалобы по пользовательским этапам и исключает архив', () => {
  const split = admin.SamosvalBugAdmin.dashboardSplit([
    { report_id: 'a', status: 'ready' },
    { report_id: 'b', status: 'new' },
    { report_id: 'c', status: 'checking' },
    { report_id: 'd', status: 'checked' },
    { report_id: 'e', status: 'mulling' },
    { report_id: 'f', status: 'analysis' },
    { report_id: 'g', status: 'working' },
    { report_id: 'h', status: 'released' },
    { report_id: 'i', status: 'archived' },
    { report_id: 'j', status: 'open' },
    { report_id: 'k', status: 'fixed' }
  ]);
  const ids = list => list.map(item => item.report_id).join(',');
  assert.equal(ids(split.action), 'a');
  assert.equal(ids(split.queue), 'b,c,e');
  assert.equal(ids(split.verified), 'd', 'проверенное — отдельно от разбора');
  assert.equal(ids(split.working), 'f,g');
  assert.equal(ids(split.done), 'h');
  assert.equal(ids(split.other), 'j');
});

test('сводка показывает диагноз и снимает техметку авто-сигнала', () => {
  const html = admin.SamosvalBugAdmin.dashboardHtml([
    { report_id: 'auto', number: 15, status: 'new', category: 'bug', created_at: '2026-12-04T10:00:00.000Z', message: '[авто] js: TypeError: x', diagnosis: { what: 'Экран не открывается' } },
    { report_id: 'long', number: 16, status: 'ready', message: 'x'.repeat(180) }
  ], { new: 1, ready: 1, archive: 0 }, { total: 2, archived: 0 });
  assert.match(html, /Экран не открывается/);
  assert.doesNotMatch(html, /\[авто\]/);
  // Жалоба №34 (04.12.2026): в сводке та же карточка, что на детальном экране,
  // а не сокращённая строка со вторым экраном.
  assert.match(html, /data-bug-toggle="auto"/);
  assert.doesNotMatch(html, /data-dash-report=/);
  assert.match(html, /bug-admin-item__num[^>]*>№15</, 'номер жалобы в карточке');
  assert.match(html, /bug-admin-status is-new[^>]*>/, 'цветной статус в карточке');
  assert.match(html, /bug-admin-meta/, 'дата в карточке');
  assert.match(html, /bug-admin-category/, 'метка баг/предложение в карточке');
  // Жалоба №42 (04.12.2026): сводка — один список карточек без секций, поэтому
  // полный список открывает отдельная кнопка «Все жалобы и фильтры».
  assert.match(html, /class="bug-dash-list" data-bug-dash-list/, 'карточки идут одним списком');
  assert.match(html, /data-dash-list="1"/, 'кнопка полного списка на месте');
  assert.doesNotMatch(html, /Показать все/, 'повторяющейся ссылки «Показать все» нет');
});

test('сводка не выдаёт страницу API за полный список и даёт открыть полный набор', () => {
  const reports = Array.from({ length: 100 }, (_, index) => ({
    report_id: 'r' + index, number: index + 1, status: 'new', message: 'Жалоба ' + index
  }));
  const html = admin.SamosvalBugAdmin.dashboardHtml(reports, { new: 137, archive: 0 }, { total: 137, archived: 0 });
  assert.equal((html.match(/data-dash-report=/g) || []).length, 0, 'постраничные строки не выглядят как полный набор');
  assert.match(html, /bug-dash-summary__total"><b>137<\/b>всего/, 'точное число видно в сводке');
  assert.match(html, /bug-dash-listbar__count">100 жалоб/, 'список честно называет число показанных карточек');
  assert.match(adminSource, /limit=\x27 \+ requestLimit/);
  assert.match(adminSource, /const requestLimit = view === 'dashboard' \? 200 : 100/);
});

test('архив открывается отдельно, а возврат из карточки предсказуемо сбрасывает категорию', () => {
  const html = admin.SamosvalBugAdmin.dashboardHtml([], {}, { total: 0, archived: 12 });
  assert.match(html, /data-dash-filter="archive"/);
  assert.match(html, /Архив · 12/);
  assert.match(html, /data-dash-list="1"/, 'возврат к полному списку');
  assert.match(adminSource, /categoryFilter = 'all';[\s\S]*?function openDashboard/);
});

// Одобрено владельцем: дата закрытия — авторитетный признак архива. Запись с
// archived_at не попадает ни в одну пользовательскую группу, даже если status
// ещё живой (архив выставляется отдельно от смены статуса).
test('сводка исключает запись с archived_at, даже если статус ещё живой', () => {
  const split = admin.SamosvalBugAdmin.dashboardSplit([
    { report_id: 'live', status: 'working' },
    { report_id: 'archived-at', status: 'working', archived_at: 1700000000000 },
    { report_id: 'archived-status', status: 'archived' }
  ]);
  const ids = list => (list || []).map(item => item.report_id).join(',');
  assert.equal(ids(split.working), 'live', 'живая запись остаётся в работе');
  for (const key of ['action', 'queue', 'working', 'done', 'other', 'noise']) {
    assert.ok(!ids(split[key]).includes('archived-at'), 'archived_at не попадает в ' + key);
  }
});

// Task 5 отдаёт авторитетные счётчики. Админка их не пересчитывает по
// странице: чего сервер не сказал, того не выдумываем.
test('четыре счётчика сводки берутся с сервера и не выдумываются', () => {
  const full = admin.SamosvalBugAdmin.dashboardCounters(
    { unique: 12, human: 9, auto: 3, new: 4 }, { total: 99 }, { new: 99 });
  assert.equal(full.unique, 12, 'уникальные — из ответа, а не из stats');
  assert.equal(full.human, 9);
  assert.equal(full.auto, 3);
  assert.equal(full.new, 4);
  // Нет серверных counters — берём только реально известное.
  const partial = admin.SamosvalBugAdmin.dashboardCounters(null, { total: 7 }, { new: 2 });
  assert.equal(partial.unique, 7, 'всего уникальных = stats.total');
  assert.equal(partial.new, 2, 'новые = counts.new');
  assert.equal(partial.human, null, 'от людей не считается по странице');
  assert.equal(partial.auto, null, 'авто не считается по странице');
  // Task 5 кладёт human/auto в stats, quarantined — в counts: админка берёт их
  // оттуда, а не считает по загруженной странице.
  const serverStats = admin.SamosvalBugAdmin.dashboardCounters(null, { total: 5, human: 4, auto: 1 }, { new: 2 });
  assert.equal(serverStats.unique, 5);
  assert.equal(serverStats.human, 4);
  assert.equal(serverStats.auto, 1);
});

test('сводка показывает счётчики в одном блоке и отдельную полку шума', () => {
  const html = admin.SamosvalBugAdmin.dashboardHtml([], { new: 2, archive: 0 }, { total: 5, archived: 0 }, {
    counters: { unique: 5, human: 4, auto: 1, new: 2 },
    quarantine: { count: 3 }
  });
  assert.match(html, /data-bug-summary/, 'числа — один блок');
  assert.match(html, /всего/);
  assert.match(html, /от людей/);
  assert.match(html, /авто/);
  assert.match(html, /новые/);
  assert.match(html, /Отсеяно \/ шум/);
  assert.match(html, /bug-dash-noise/);
  // Без серверных данных счётчики — «—», а не выдуманный ноль.
  const unknown = admin.SamosvalBugAdmin.dashboardHtml([], {}, { total: 0, archived: 0 });
  assert.match(unknown, /bug-dash-chip is-unknown/);
  assert.match(unknown, /нет данных от сервера/);
});

// Pause/Play: видимое состояние переключает только явный ответ сервера.
test('Pause/Play не переключают состояние при ошибке или пустом ответе', () => {
  const working = { paused: false, pausedAt: null, pausedBy: null, note: null, available: true };
  const afterError = admin.SamosvalBugAdmin.serviceAfterResponse(working, { ok: false, error: { code: 'network' } });
  assert.equal(afterError.paused, false, 'ошибка сети не включает паузу');
  const afterEmpty = admin.SamosvalBugAdmin.serviceAfterResponse(working, { ok: true, state: {} });
  assert.equal(afterEmpty.paused, false, 'пустой ответ не считается принятой командой');
  const afterPause = admin.SamosvalBugAdmin.serviceAfterResponse(working, { ok: true, state: { paused: true } });
  assert.equal(afterPause.paused, true, 'явное paused=true от сервера применяется');
  assert.equal(afterPause.available, true);
});

test('Stop/Play видны только администратору и выключены, пока нет ответа', () => {
  const paused = { paused: true, available: true, pausedAt: 0, pausedBy: 'u', note: null, pending: false };
  const adminHtml = admin.SamosvalBugAdmin.serviceHtml(paused, { admin: true });
  assert.match(adminHtml, /data-bug-service-play/);
  assert.match(adminHtml, /Запустить/);
  const userHtml = admin.SamosvalBugAdmin.serviceHtml(paused, { admin: false });
  assert.doesNotMatch(userHtml, /data-bug-service-(pause|play)=/, 'не админу кнопок нет');
  const pending = admin.SamosvalBugAdmin.serviceHtml(Object.assign({}, paused, { pending: true }), { admin: true });
  assert.match(pending, /disabled/, 'пока ответа нет, кнопка не активна');
  // Нет данных от сервера — честная строка без управления.
  const unknown = admin.SamosvalBugAdmin.serviceHtml({ available: false, error: 'http-404' }, { admin: true });
  assert.doesNotMatch(unknown, /data-bug-service-(pause|play)=/);
  assert.match(unknown, /нет данных/);
});

// Task 5: повтор и причина/источник шума видны, возврат — только если сервер
// сам назвал операцию. Придумывать серверное действие нельзя.
test('карточка показывает повтор и шум, возврат — только по возможностям API', () => {
  const repeat = admin.SamosvalBugAdmin.repeatInfo({ repeat_count: 3, last_seen: 0 });
  assert.equal(repeat.count, 3);
  assert.equal(admin.SamosvalBugAdmin.repeatInfo({ repeat_count: 1 }), null, 'одиночная запись без повтора');
  const info = admin.SamosvalBugAdmin.quarantineInfo({
    quarantine: { reason: 'пустое сообщение', source: 'auto', original_number: 4 }
  });
  assert.equal(info.reason, 'пустое сообщение');
  assert.equal(info.source, 'auto');
  assert.equal(info.original, 4);
  assert.equal(info.restorable, false, 'без restore_type кнопку не рисуем');
  const restorable = admin.SamosvalBugAdmin.quarantineInfo({
    quarantine: { reason: 'x', restore_type: 'bug.quarantineRestore', restorable: true }
  });
  assert.equal(restorable.restorable, true);
  assert.equal(restorable.restoreType, 'bug.quarantineRestore');
  // Отсеянная запись не идёт по обычному пути действий.
  assert.deepEqual([...admin.SamosvalBugAdmin.actionKinds({ status: 'new', quarantine: { reason: 'x' } }, null)], []);
});

// Выдача карантина Task 5: причина, источник и исходный текст видны, возврат —
// только администратору, и число берётся из counts.quarantined сервера.
test('полка шума: причина, источник, исходный текст и возврат только админу', () => {
  const quarantine = {
    counts: { quarantined: 1, recovered: 0 },
    items: [{
      reportId: 'q1', number: 4, state: 'quarantined', reason: 'пустое сообщение',
      source: 'auto', originalMessage: '...', repeatCount: 2
    }]
  };
  const adminHtml = admin.SamosvalBugAdmin.dashboardHtml([], { quarantined: 1 }, { total: 0, archived: 0 },
    { quarantine: quarantine, admin: true });
  assert.match(adminHtml, /Причина: пустое сообщение/);
  assert.match(adminHtml, /Источник: автоловля/);
  assert.match(adminHtml, /Повтор: 2 раз/);
  assert.match(adminHtml, /data-bug-action="quarantineRestore"/, 'админ может вернуть запись');
  assert.match(adminHtml, /data-bug-id="q1"/);
  const userHtml = admin.SamosvalBugAdmin.dashboardHtml([], { quarantined: 1 }, { total: 0, archived: 0 },
    { quarantine: quarantine, admin: false });
  assert.doesNotMatch(userHtml, /quarantineRestore/, 'не админу возврата нет');
  // Нет ни счётчика, ни списка — «—» и честная подпись, без выдуманного нуля.
  const empty = admin.SamosvalBugAdmin.dashboardHtml([], {}, { total: 0, archived: 0 });
  assert.match(empty, /нет данных от сервера/);
});

test('сводка 393×852: счётчики и шум без горизонтального overflow', () => {
  assert.match(css, /\.bug-dash-counters\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/,
    'две колонки на телефоне');
  assert.match(css, /\.bug-dash-counter\s*\{[^}]*min-width:\s*0/, 'плитка не растягивает страницу');
  assert.match(css, /\.bug-dash-noise__head\s*\{[^}]*flex-wrap:\s*wrap/, 'полка шума переносится');
  assert.match(css, /\.bug-dash-noise__head\s*\{[^}]*min-height:\s*44px/, 'заголовок шума — цель 44 px');
  assert.match(css, /\.bug-service__act\s*\{[^}]*min-height:\s*44px/, 'кнопка Stop/Play — цель 44 px');
  assert.match(css, /\.bug-dash-block__head\s*\{[^}]*min-height:\s*44px/, 'заголовок секции — цель 44 px');
});

test('право 🐞: администратор всегда, остальным — по личной галочке', () => {
  const adminOk = permissionSandbox({ currentUserRole: 'admin' });
  assert.equal(adminOk.canBugReport(), true, 'администратору кнопка видна всегда');

  const off = permissionSandbox();
  assert.equal(off.canBugReport(), false, 'без галочки права нет');

  const on = permissionSandbox({ wtSession: { profile: { uid: 'u1', bugReport: true } } });
  assert.equal(on.canBugReport(), true, 'галочка в профиле включает право');

  const asString = permissionSandbox({ wtSession: { profile: { uid: 'u1', bugReport: 'true' } } });
  assert.equal(asString.canBugReport(), true, 'строковый флаг из базы тоже считается');

  const disabled = permissionSandbox({ currentUserStatus: 'disabled', wtSession: { profile: { uid: 'u1', bugReport: true } } });
  assert.equal(disabled.canBugReport(), false, 'ограниченный доступ отменяет право');
});

test('право 🐞 не входит в матрицу ролей и отдаётся модулям через window', () => {
  assert.doesNotMatch(permissionsSource, /'bug_report'|\bbug_report\b(?!')/, 'в матрице прав ролей его нет');
  assert.match(permissionsSource, /window\.canBugReport = canBugReport/, 'доступно отдельным модулям');
  assert.match(lineUi, /data-user-bug-report=/, 'галочка есть в строке пользователя');
  assert.match(lineUi, /runNasAdminAction\('user\.bug_report',\{uid,enabled\}\)/, 'сохраняется операцией доступа');
  assert.match(lineUi, /u\.bugReport===true\?'checked'/, 'состояние галочки берётся из профиля');
});

// ---------- админский раздел ----------

test('раздел «Жалобы» читает список и шлёт операции (договор п. 5)', () => {
  assert.match(adminSource, /'\/api\/v1\/bugs\?status='/, 'GET списка с фильтром по статусу');
  assert.match(adminSource, /'\/api\/v1\/bugs\/operations'/, 'POST действий администратора');
  // Новый путь работы (решение владельца 02.12.2026): запуск в OpenCode,
  // решение владельца о выпуске, закрытие и возврат из архива. Часть действий
  // идёт из формы («Сделано», «Отменить жалобу», «Доработать»), поэтому собираются
  // как 'bug.' + вид.
  for (const type of ['bug.analyze', 'bug.launch', 'bug.release', 'bug.restore', 'bug.rescore', 'bug.duplicate']) {
    assert.ok(adminSource.includes("'" + type + "'"), 'действие ' + type);
  }
  assert.match(adminSource, /operation\('bug\.' \+ kind/, 'действия из формы собираются как bug.<вид>');
  assert.match(adminSource, /newOperationId\(\)/, 'id операции на каждое нажатие');
});

test('карточка показывает, к какому элементу отнесена жалоба и в чём суть', () => {
  // Понимание по карте приложения (решение владельца 02.12.2026): владелец
  // видит элемент, суть и уверенность разбора — по ним жалобы с разных
  // экранов склеиваются в одну задачу.
  assert.match(adminSource, /verdict\.understanding/, 'карточка читает understanding из диагноза');
  assert.match(adminSource, /Элемент: /, 'показывает элемент приложения');
  assert.match(adminSource, /Суть: /, 'показывает суть проблемы');
  assert.match(adminSource, /Уверенность разбора/, 'показывает уверенность разбора');
  assert.match(adminSource, /mulling: 'обдумывается'/, 'статус буфера обдумывания виден в админке');
});

test('id операции — bugop_ и UUID без дефисов', () => {
  assert.match(adminSource, /'bugop_' \+ cryptoApi\.randomUUID\(\)\.replace\(\/-\/g, ''\)/);
  const id = admin.SamosvalBugAdmin.newOperationId();
  assert.match(id, /^bugop_[0-9a-f]{32}$/, 'формат id операции');
});

// Решение владельца 02.12.2026: монеты за жалобы отменены полностью. Жалоба —
// работа, а не игра; осталась только оценка важности 0..5.
test('монет нет: ставки и «🪙» убраны из админки', () => {
  assert.doesNotMatch(adminSource, /CATEGORY_COINS/, 'таблицы ставок быть не должно');
  assert.doesNotMatch(adminSource, /🪙/, 'значка монет быть не должно');
  assert.doesNotMatch(adminSource, /Монет начислено/, 'в статистике нет монет');
  assert.match(adminSource, /\[0, 1, 2, 3, 4, 5\]/, 'выбор оценки важности 0..5 остаётся');
});

// Решение владельца 02.12.2026: список жалоб обновляется раз в 5 секунд, но
// только пока раздел открыт и вкладка видима — скрытая вкладка молчит.
test('раздел обновляется раз в 5 секунд и только пока открыт', () => {
  assert.match(adminSource, /REFRESH_MS = 5000/, 'шаг обновления');
  assert.match(adminSource, /function sectionOpen\(\)/, 'проверка «вкладка открыта»');
  assert.match(adminSource, /admin-sub-bugs/, 'раздел ищется по id');
  assert.match(adminSource, /if \(document\.hidden\) return false;/, 'скрытая вкладка не опрашивается');
  assert.match(adminSource, /if \(!sectionOpen\(\)\) \{ stop\(\); return; \}/, 'закрыли вкладку — опрос остановлен');
  assert.match(adminSource, /addEventListener\('visibilitychange'/, 'возврат на вкладку грузит сразу');
});

// Экран «Ход работы» — отдельный модуль со своей лентой и фильтрами.
test('лента «Ход работы» подключена к админке жалоб', () => {
  const eventsSource = read('..', 'features', 'bug-events-view.js');
  assert.match(adminSource, /data-bug-events-open/, 'кнопка «Ход работы» рядом с фильтрами');
  assert.match(adminSource, /SamosvalBugEvents/, 'модуль ленты вызывается из админки');
  assert.match(eventsSource, /window\.SamosvalBugEvents|root\.SamosvalBugEvents = Object\.freeze/, 'экспорт mount');
  assert.match(eventsSource, /\/api\/v1\/bugs\/events\?limit=/, 'лента читает события');
  assert.match(eventsSource, /release_requested[\s\S]*released[\s\S]*release_failed/, 'выпуски в фильтре');
  assert.match(eventsSource, /'release_failed', 'failed'/, 'ошибки в фильтре');
  assert.match(eventsSource, /Пока событий нет/, 'пустая лента говорит словами');
  assert.match(eventsSource, /нет связи/, 'сбой сети — тихая надпись');
});

// «Повторить выпуск» идёт тем же путём, что обычное «Выпустить»: иначе повтор
// начислял бы и писал события второй раз.
test('повтор выпуска — та же операция bug.release', () => {
  assert.match(adminSource, /data-bug-retry-release/, 'кнопка повтора у упавшего выпуска');
  assert.match(adminSource, /publish\.state === 'failed' && String\(report\.status \|\| ''\) === 'released'/,
    'повтор только когда выпуск упал, а жалоба выпущена');
  assert.match(adminSource, /data-bug-action="release"/, 'повтор идёт общей кнопкой действия');
});

test('в разделе есть состояние службы, счётчики, шаги, вердикт и рейтинг авторов', () => {
  assert.match(adminSource, /Проверка работает · последний запуск/, 'строка состояния службы');
  assert.match(adminSource, /Проверка остановлена/, 'красная строка, если служба стоит');
  assert.match(adminSource, /data-bug-filter-select/, 'фильтр по статусам');
  assert.match(adminSource, /bug-admin-steps/, 'шаги проверки');
  assert.match(adminSource, /Вердикт проверки/, 'вердикт проверки крупным блоком');
  assert.match(adminSource, /Кто нашёл/, 'рейтинг авторов');
  // Жалоба №60 (05.12.2026): второй рейтинг «Кто довёл до выпуска» повторял
  // те же люди и те же числа — владелец попросил убрать дубль.
  assert.doesNotMatch(adminSource, /Кто довёл до выпуска/, 'второго рейтинга-дубля нет');
  assert.match(adminSource, /Ждут решения/, 'блок статистики');
  assert.match(adminSource, /navAdminBadge/, 'красная точка на кнопке «Админ»');
  assert.match(adminSource, /kind === 'error'/, 'сбой приложения помечен отдельно');
});

// Решение владельца 02.12.2026: нажатие кнопки ≠ «исправлено». В карточке —
// вердикт проверяющего, кнопки запуска работы в OpenCode и решение владельца.
test('карточка показывает вердикт, подготовленное и решение владельца', () => {
  assert.match(adminSource, /function verdictHtml\(/, 'вердикт отдельным блоком');
  assert.match(adminSource, /bug-admin-verdict/, 'вердикт оформлен');
  assert.match(adminSource, /function candidateHtml\(/, 'что подготовила служба');
  assert.match(adminSource, /bug-admin-candidate/, 'блок «что подготовлено»');
  assert.match(adminSource, /function decisionHtml\(/, 'решение владельца и ход работы');
  assert.match(adminSource, /function actionsHtml\(/, 'кнопки по стадии');
  // Кнопки: запуск работы и решение о выпуске — главные.
  for (const label of ['На анализ', 'Запустить', 'Выпустить', 'Доработать', '✓ Сделано', '✕ Отменить жалобу', 'Вернуть']) {
    assert.ok(adminSource.includes(label), 'кнопка «' + label + '»');
  }
});

// Жалоба №10 (1.17.19): «Жалобу №5 запустить в работу, а выскакивает ошибка…
// жалоба на другой стадии». Причина не в формате жалобы: у группы №5–№7
// ведущая была «ждёт решения», а №6 и №7 ещё «в работе». Карточка строила
// кнопки по одной ведущей, а сервер меняет статус всей группе и отказывает.
// Кнопки должны совпадать с тем, что сервер действительно выполнит.
test('кнопки группы считаются по стадиям всех участников, а не одной ведущей', () => {
  const group = members => ({ members: members.map((status, i) => ({ number: i + 5, status: status })) });
  const lead = status => ({ number: 5, status: status });
  const kinds = (status, group) => admin.SamosvalBugAdmin.actionKinds(lead(status), group);
  // Разные стадии: «Доработать» и «Выпустить» сервер отклонит целиком.
  const mixed = kinds('ready', group(['ready', 'working', 'working']));
  assert.ok(!mixed.includes('release'), 'нельзя обещать выпуск, пока №6 и №7 в работе');
  assert.ok(!mixed.includes('rework'), 'нельзя обещать доработку, пока №6 и №7 в работе');
  assert.ok(mixed.includes('split'), 'выход «Разделить» остаётся');
  // Вся группа готова — главное решение владельца доступно.
  const ready = kinds('ready', group(['ready', 'ready', 'ready']));
  assert.ok(ready.includes('release') && ready.includes('rework'), 'готовая группа: выпуск и доработка');
  // Вся группа проверена — можно запустить работу.
  const checked = kinds('checked', group(['checked', 'checked', 'checked']));
  assert.ok(checked.includes('launch'), 'проверенная группа: запуск работы');
  assert.ok(!checked.includes('release'), 'выпускать нечего');
  // Одиночная жалоба ведёт себя как раньше.
  assert.ok(kinds('new', null).includes('launch'), 'одиночная новая жалоба: запуск');
  assert.deepEqual([...kinds('archived', null)], ['restore'], 'архивная жалоба: только возврат');
});

test('архив отдельным пунктом: закрытые жалобы не мешают работе', () => {
  assert.match(adminSource, /option\('archive', 'Архив'/, 'пункт «Архив» со счётчиком');
  assert.match(adminSource, /archived_at/, 'признак архива — дата закрытия');
  assert.match(adminSource, /вернуть можно /, 'видно, сколько дней осталось на возврат');
});

// Жалоба №9 (1.17.19): десять кнопок статусов занимали четыре строки на
// телефоне (154 px) и вместе с категориями съедали четверть экрана до первой
// жалобы. Статус выбирается одним компактным списком, счётчики — в подписях.
test('фильтр статусов — один компактный список со счётчиками', () => {
  assert.match(adminSource, /<select[^>]*data-bug-filter-select/, 'статус выбирается списком');
  assert.match(adminSource, /aria-label="Фильтр по статусу жалоб"/, 'у списка понятное имя');
  assert.doesNotMatch(adminSource, /data-bug-filter=/, 'ряда кнопок-статусов больше нет');
  const order = /STATUS_ORDER = Object\.freeze\(\[([^\]]*)\]\)/.exec(adminSource);
  assert.ok(order, 'порядок статусов объявлен');
  for (const key of ['new', 'mulling', 'checking', 'checked', 'analysis', 'working', 'ready', 'released']) {
    assert.ok(order[1].includes("'" + key + "'"), 'в списке есть ' + key);
  }
  assert.match(adminSource, /STATUS_ORDER\.map\(key => option\(key/, 'пункты строятся из порядка статусов');
  assert.ok(adminSource.includes("option('archive'"), 'архив последним пунктом');
  assert.match(adminSource, /' · ' \+ \(Number\(value\) \|\| 0\)/, 'счётчик стоит в подписи пункта');
  assert.match(adminSource, /host\.onchange = /, 'выбор списка сразу меняет фильтр');
  assert.match(adminSource, /filter = select\.value \|\| 'all'/, 'выбранный статус уходит в запрос');
  assert.match(css, /\.bug-admin-select/, 'у списка своё оформление');
});

test('критические действия идут через окно подтверждения', () => {
  for (const text of ['Запустить работу по жалобе', 'Выпустить подготовленное', 'убрать в архив', 'Вернуть жалобу']) {
    assert.ok(adminSource.includes(text), 'подтверждение: ' + text);
  }
  assert.match(adminSource, /appConfirm|showConfirmModal/, 'окно подтверждения проекта');
});

// Жалоба №10 (решение владельца 02.12.2026): нужна понятная кнопка «Отменить
// жалобу», которая отменяет её и убирает в архив. Раньше на карточке был только
// «Отклонить» с обязательной причиной, и владелец не понимал, как закрыть
// ненужную жалобу. Теперь отмена доступна на любой живой стадии.
test('кнопка «Отменить жалобу»: с любой стадии, причина необязательна, в архив', () => {
  assert.ok(adminSource.includes("cancel: '✕ Отменить жалобу'"), 'подпись кнопки отмены');
  // Любая живая стадия: от новой до выпущенной. Архивная — только «Вернуть».
  const report = status => ({ number: 5, status: status });
  for (const status of ['new', 'mulling', 'checking', 'checked', 'analysis', 'working', 'ready', 'released']) {
    assert.ok(admin.SamosvalBugAdmin.actionKinds(report(status), null).includes('cancel'),
      'отмена доступна на стадии ' + status);
  }
  assert.deepEqual([...admin.SamosvalBugAdmin.actionKinds(report('archived'), null)], ['restore'],
    'архивная жалоба: только возврат');
  // Группа: отмена действует на всех, подпись честно говорит, на скольких.
  const group = { members: [{ number: 5, status: 'ready' }, { number: 6, status: 'working' }] };
  assert.ok(admin.SamosvalBugAdmin.actionKinds(report('ready'), group).includes('cancel'),
    'группу тоже можно отменить целиком');
  assert.match(adminSource, /'cancel'/, 'вид действия в списке групповых');
  // Причина необязательна — в отличие от «Отклонить».
  assert.match(adminSource, /Почему отменяем \(необязательно\)/, 'поле причины необязательное');
  assert.match(adminSource, /operation\('bug\.' \+ kind/, 'уходит операцией bug.cancel');
  assert.ok(adminSource.includes('Отменить жалобу и убрать в архив? Работа по ней остановится.'),
    'подтверждение объясняет, что произойдёт');
  assert.ok(adminSource.includes('Жалоба уйдёт в архив, работа по ней остановится'),
    'подсказка над кнопкой');
});

// Решение владельца 02.12.2026 (задача №3): к каждой неархивной жалобе можно
// добавить комментарий «что изменить или добавить». Служба перечитывает
// жалобу с его учётом, а сам комментарий остаётся в карточке.
test('пункт «💬 Изменить»: форма, операция bug.comment и показ комментариев', () => {
  assert.ok(adminSource.includes("comment: '💬 Изменить'"), 'подпись кнопки «💬 Изменить»');
  assert.match(adminSource, /kinds\.push\('comment', 'done', 'cancel'\)/, 'кнопка есть на неархивной карточке');
  assert.match(adminSource, /button\(kind, ACTIONS\[kind\]/, 'подписи кнопок берутся из одного списка действий');
  assert.match(adminSource, /kind === 'comment'/, 'у действия своя форма');
  assert.match(adminSource, /data-bug-field="note"/, 'поле комментария');
  assert.match(adminSource, /Что изменить или добавить \(служба перечитает жалобу\)/, 'подсказка в поле');
  assert.match(adminSource, /maxlength="1000"/, 'предел 1000 знаков, как у сервера');
  assert.match(adminSource, /Служба заново разберёт жалобу с учётом комментария/, 'владельцу сказано, что будет');
  assert.match(adminSource, /operation\('bug\.comment', \{ reportId: id, note: note \}/,
    'операция уходит с type bug.comment и текстом из поля');
  assert.match(adminSource, /if \(!note\) \{ fail\('Напишите, что изменить или добавить'\)/,
    'пустой комментарий не отправляется');
  // Сохранённые комментарии видны в карточке: время, автор и текст.
  assert.match(adminSource, /function notesHtml\(/, 'отдельный блок комментариев');
  assert.match(adminSource, /Array\.isArray\(report && report\.notes\)/, 'читает report.notes');
  assert.match(adminSource, /notesHtml\(report\)/, 'блок вставлен под текстом жалобы');
  assert.match(adminSource, /💬 ' \+ esc\(dateTime\(timeOf\(note\.at\)\)\)/, 'время комментария');
});

test('вкладка «🐞 Жалобы» есть в админке и включает модуль разбора', () => {
  assert.match(shell, /switchAdminTab\('bugs', this\)/, 'кнопка вкладки');
  assert.match(shell, /🐞 Жалобы/, 'подпись вкладки');
  assert.match(shell, /id="admin-sub-bugs"/, 'раздел вкладки');
  assert.match(shell, /id="bugAdminRoot"/, 'место для списка жалоб');
  // Пункт 19 плана: модуль жалоб отложен до открытия раздела, поэтому вкладка
  // сначала поднимает группу «админка», а потом просит список. Раньше она звала
  // renderBugAdmin напрямую — модуль к этому моменту уже был загружен на старте.
  assert.match(auth, /tab === 'bugs'[\s\S]{0,400}__wtLazy\.load\('admin'\)/, 'переключение вкладки поднимает группу «админка»');
  assert.match(auth, /tab === 'bugs'[\s\S]{0,600}renderBugAdmin/, 'переключение вкладки грузит жалобы');
  assert.match(adminSource, /root\.renderBugAdmin = function/, 'модуль отдаёт renderBugAdmin');
});

// Жалоба №33 (04.12.2026): при открытии «Админ» первым разделом идут «Жалобы».
test('«Жалобы» — первый и активный раздел админки', () => {
  const bugsAt = shell.indexOf("switchAdminTab('bugs'");
  const serverAt = shell.indexOf("switchAdminTab('server'");
  assert.ok(bugsAt > 0 && serverAt > 0, 'обе кнопки есть');
  assert.ok(bugsAt < serverAt, 'кнопка «Жалобы» стоит первой');
  assert.match(shell, /class="admin-tab-btn active"[^>]*switchAdminTab\('bugs', this\)/,
    '«Жалобы» активны по умолчанию');
  assert.doesNotMatch(shell, /class="admin-tab-btn active"[^>]*switchAdminTab\('requests', this\)/,
    'старый раздел «Заявки» больше не активен по умолчанию');
  const bugsSub = shell.indexOf('id="admin-sub-bugs"');
  const requestsSub = shell.indexOf('id="admin-sub-requests"');
  assert.ok(bugsSub > 0 && bugsSub < requestsSub, 'раздел «Жалобы» идёт первым');
  assert.match(shell, /id="admin-sub-bugs" class="admin-section active"/,
    'раздел «Жалобы» открыт по умолчанию');
});

// Открытие админки должно само включать активный подраздел: раньше
// switchAdminTab не вызывался и «Жалобы» оставались пустыми.
test('switchTab(admin) включает активный подраздел админки', () => {
  const nav = read('19-navigation.js');
  assert.match(nav, /name === 'admin'[\s\S]{0,600}?switchAdminTab\(/,
    'при открытии админки подраздел включается');
});

// ---------- сборка ----------

test('модули зарегистрированы в modules.json и порядок совпадает с оболочкой', () => {
  const names = modules.modules.map(module => module.name);
  for (const name of ['bug-report-style', 'bug-report', 'bug-report-admin']) {
    assert.ok(names.includes(name), 'модуль ' + name + ' зарегистрирован');
  }
  const byName = Object.fromEntries(modules.modules.map(module => [module.name, module]));
  assert.equal(byName['bug-report-style'].kind, 'style');
  assert.deepEqual(byName['bug-report-style'].sources, ['styles/bug-report.css']);
  assert.equal(byName['bug-report'].kind, 'script');
  assert.deepEqual(byName['bug-report'].sources, ['features/bug-report.js']);
  assert.deepEqual(byName['bug-report-admin'].sources, ['features/bug-report-admin.js']);

  const markers = [...shell.matchAll(/<!--\s*[A-Z-]*MODULE:([a-z0-9-]+)\s*-->/g)].map(match => match[1]);
  assert.deepEqual(markers, names, 'маркеры оболочки идут в том же порядке, что modules.json');
});

test('стили жалоб используют переменные темы, а не жёсткие цвета', () => {
  assert.match(css, /\.bug-report-fab/, 'кнопка 🐞');
  assert.match(css, /\.bug-report-dialog/, 'окно жалобы');
  assert.match(css, /\.bug-admin/, 'админский раздел');
  assert.match(css, /var\(--card\)/, 'цвета берутся из темы');
  assert.doesNotMatch(css, /#[0-9a-fA-F]{6}/, 'жёстких цветов нет — иначе светлая тема ломается');
});

// Решение владельца 02.12.2026: жалобы делятся на баги, предложения и
// критические ошибки. Категорию ставит служба проверки, в админке — метка у
// записи и фильтр по категориям.
test('категории жалоб видны в админке и фильтруются', () => {
  assert.match(adminSource, /CATEGORY_LABELS/, 'подписи категорий');
  assert.match(adminSource, /data-bug-category/, 'кнопки фильтра по категориям');
  assert.match(adminSource, /bug-admin-category is-/, 'метка категории у записи');
  assert.match(css, /\.bug-admin-category\.is-critical/, 'критичная ошибка выделена');
  assert.match(css, /\.bug-admin-cat\.is-critical/, 'фильтр критичных выделен');
});

// Жалоба №8 (1.17.17): метка категории «предложение» и статус «на анализе»
// были одного синего цвета (--primary) — рядом в шапке карточки их было не
// отличить. Категория и стадия работы — разные вещи, цвета обязаны различаться.
test('«предложение» и «на анализе» различаются цветом, а не одним токеном', () => {
  const style04 = read('..', 'styles', 'style-04.css');
  const tokenOf = selector => {
    const rule = new RegExp(selector.replace(/\./g, '\\.') + '\\s*\\{([^}]*)\\}').exec(css);
    assert.ok(rule, 'правило ' + selector + ' есть в стилях жалоб');
    const color = /color:\s*var\((--[a-z0-9-]+)\)/.exec(rule[1]);
    assert.ok(color, selector + ' берёт цвет из переменной темы, а не жёстко');
    return color[1];
  };
  const category = tokenOf('.bug-admin-category.is-suggestion');
  const analysis = tokenOf('.bug-admin-status.is-analysis');
  assert.notEqual(category, analysis, 'у метки категории и статуса разные токены темы');
  const valueOf = token => {
    const found = new RegExp(token + ':\\s*([^;]+);').exec(style04);
    assert.ok(found, 'в теме объявлен ' + token);
    return found[1].trim().toLowerCase();
  };
  assert.notEqual(valueOf(category), valueOf(analysis), 'и сами цвета в теме различаются');
});

// Жалоба владельца 02.12.2026: в табеле кнопки 🐞 не было. Табель — свой
// полноэкранный слой с тем же z-index, что кнопка, и вставляется в страницу
// позже, то есть рисовался поверх и полностью её закрывал.
test('кнопка 🐞 лежит выше слоя табеля и не закрывает его переключатели', () => {
  const workspace = read('..', '..', 'tabel-v2', 'workspace.css');
  const layer = (source, selector) => Number(new RegExp(selector + '\\s*\\{[^}]*z-index:\\s*(\\d+)').exec(source)[1]);
  const fab = layer(css, '\\.bug-report-fab');
  const app = layer(workspace, '\\.tn-app');
  assert.ok(fab > app, `слой кнопки ${fab} обязан быть выше табеля ${app}`);

  // Под кнопкой в табеле лежат его строка состояния (46 px) и свои вкладки
  // (38 px), поэтому кнопка поднимается выше них, а не висит поверх них.
  assert.match(css, /body\.tabel-open \.bug-report-fab\s*\{[^}]*bottom:\s*calc\(56px \+ 38px \+ 46px/,
    'в табеле кнопка поднимается над его строкой состояния и вкладками');
  assert.match(reportSource, /classList\.toggle\('tabel-open'/, 'класс ставит модуль жалоб');
  assert.match(reportSource, /new MutationObserver\(syncTabelLayer\)/,
    'слой табеля появляется асинхронно — следим наблюдателем, а не по клику');
});

// Прозрачность пачечной обработки (план 2026-12-02, задача 3). Главное
// требование владельца: в админке видно итерации, их задачи и склейку жалоб
// «№4 + №11». Рисуем ленту без DOM — как и остальные помощники админки.
test('лента итераций: заголовок с жалобами и задачами, склейка и статусы', () => {
  const html = admin.SamosvalBugAdmin.batchesHtml([
    {
      batchId: 'bat_1', number: 3, status: 'cut',
      slicedAt: Date.parse('2026-12-02T12:40:00'), cancelUntil: Date.parse('2026-12-02T12:43:00'),
      reportCount: 3, taskCount: 2,
      tasks: [
        { key: 'grp_1', lead_number: 4, element: 'строка состояния', status: 'queued',
          members: [{ number: 4 }, { number: 11 }] },
        { key: null, lead_number: 12, element: 'Линия', status: 'running', members: [{ number: 12 }] }
      ]
    },
    { batchId: 'bat_0', number: 2, status: 'done', reportCount: 1, taskCount: 1,
      slicedAt: Date.parse('2026-12-02T12:10:00'), cancelUntil: null,
      tasks: [{ key: null, lead_number: 1, element: 'Табель', status: 'done', members: [{ number: 1 }] }] }
  ]);
  assert.match(html, /Итерация №3/, 'номер итерации');
  assert.match(html, /срез 12:40/, 'время среза');
  // Числа держатся со словами неразрывным пробелом — проверяем оба вида.
  assert.match(html, /3[\s\u00a0]жалобы → 2[\s\u00a0]задачи/, 'число жалоб и задач');
  assert.match(html, /окно отмены/, 'статус итерации по-русски');
  assert.match(html, /№4 \+ №11/, 'склейка жалоб в одну задачу');
  assert.match(html, /title="строка состояния"/, 'полное имя элемента доступно в подсказке');
  assert.match(html, /строка состояния/, 'элемент карты у задачи');
  assert.match(html, /в очереди/, 'статус задачи по-русски');
  assert.match(html, /агент работает/, 'живой статус задачи');
  assert.match(html, /можно остановить до 12:43/, 'окно отмены подписано временем');
  assert.match(html, /data-batch-toggle="bat_1"/, 'итерация раскрывается кнопкой');
  assert.equal((html.match(/aria-expanded="true"/g) || []).length, 1,
    'раскрыта только последняя итерация, остальные свёрнуты');
});

test('лента итераций: пустой список ничего не рисует', () => {
  assert.equal(admin.SamosvalBugAdmin.batchesHtml([]), '');
  assert.equal(admin.SamosvalBugAdmin.batchesHtml(null), '');
});

test('лента итераций: статусы итерации и задачи — по-русски', () => {
  const html = admin.SamosvalBugAdmin.batchesHtml([
    { batchId: 'bat_2', number: 2, status: 'done', reportCount: 1, taskCount: 1,
      slicedAt: Date.parse('2026-12-02T12:00:00'),
      tasks: [{ key: null, lead_number: 1, element: 'Табель', status: 'failed', members: [{ number: 1 }] }] },
    { batchId: 'bat_1', number: 1, status: 'cancelled', reportCount: 0, taskCount: 0,
      slicedAt: Date.parse('2026-12-02T11:30:00'), tasks: [] }
  ]);
  assert.match(html, />готово</, 'итерация «готово»');
  assert.match(html, /отменена/, 'итерация «отменена»');
  assert.match(html, /сбой/, 'задача «сбой»');
  assert.doesNotMatch(html, />done<|>cancelled<|>failed</, 'машинные коды не показываются');
});

// Действия над итерацией (план 2026-12-02, задача 5). Пока открыто окно
// отмены, владелец может остановить итерацию или добавить в неё срочную
// жалобу. Кнопки есть только у итерации в статусе cut: закрытую пачку не
// останавливают и не дополняют.
test('итерация: у окна отмены есть «Остановить» и «Добавить срочную»', () => {
  const html = admin.SamosvalBugAdmin.batchesHtml([
    { batchId: 'bat_cut', number: 5, status: 'cut',
      slicedAt: Date.parse('2026-12-02T12:40:00'), cancelUntil: Date.parse('2026-12-02T12:43:00'),
      reportCount: 1, taskCount: 1,
      tasks: [{ key: null, lead_number: 12, element: 'кнопка выхода', status: 'queued', members: [{ number: 12 }] }] },
    { batchId: 'bat_done', number: 4, status: 'done',
      slicedAt: Date.parse('2026-12-02T12:10:00'), reportCount: 1, taskCount: 1,
      tasks: [{ key: null, lead_number: 3, element: 'Табель', status: 'done', members: [{ number: 3 }] }] }
  ], [{ reportId: 'bug_' + 'a1'.repeat(16), number: 12, message: 'Не закрывается смена',
    element: 'кнопка выхода', category: 'bug' }]);
  assert.match(html, /data-batch-cancel="bat_cut"/, 'кнопка остановки итерации');
  assert.match(html, /Остановить</, 'подпись остановки по-русски');
  assert.match(html, /data-batch-add="bat_cut"/, 'кнопка добавления срочной жалобы');
  assert.match(html, /Добавить срочную/, 'подпись добавления по-русски');
  assert.doesNotMatch(html, /data-batch-cancel="bat_done"/, 'у закрытой итерации остановки нет');
  assert.doesNotMatch(html, /data-batch-add="bat_done"/, 'у закрытой итерации добавления нет');
});

test('итерация: действия уходят своими операциями и с подтверждением', () => {
  // Остановка — критическое действие: сначала окно подтверждения ask(),
  // потом операция bug.batchCancel с номером итерации в вопросе.
  assert.match(adminSource, /ask\('Остановить итерацию №' \+ number \+ '\?/,
    'остановка спрашивает подтверждение');
  assert.match(adminSource, /operation\('bug\.batchCancel', \{ batchId: batchId, note: '' \}, 'Итерация остановлена'\)/,
    'остановка отправляет bug.batchCancel');
  // Добавление: без готовых жалоб форма не открывается, а выбранная жалоба
  // уходит в bug.batchAdd с идентификатором пачки и жалобы.
  assert.match(adminSource, /toast\('Нет готовых жалоб вне итерации'\)/,
    'пустой список готовых жалоб объяснён владельцу');
  assert.match(adminSource, /operation\('bug\.batchAdd', \{ batchId: batchId, reportId: reportId \}/,
    'добавление отправляет bug.batchAdd');
  assert.match(adminSource, /data-batch-pending/, 'выбор готовой жалобы есть в разметке');
  assert.match(adminSource, /data-batch-add-run/, 'кнопка «Добавить» есть в разметке');
  // После действия лента перерисовывается: operation() заканчивается load().
  assert.match(adminSource, /async function operation\(type, payload, okText\)[\s\S]*?await load\(\);/,
    'после операции лента перечитывается');
});

test('итерация: кнопки действий не меньше 48 px и на токенах темы', () => {
  assert.match(css, /\.bug-admin-batch__actions \.bug-admin-batch__act\s*\{[^}]*min-height:\s*48px/,
    'высота кнопки остановки и добавления — не меньше 48 px');
  assert.match(css, /\.bug-admin-batch__add \.bug-admin-select\s*\{[^}]*min-height:\s*48px/,
    'список готовых жалоб — цель не меньше 48 px');
  assert.doesNotMatch(css, /\.bug-admin-batch__act[^{]*\{[^}]*background:\s*#/,
    'цвет кнопок берётся из токенов темы, а не жёстко');
});

// ---------- автоловля ошибок и бейдж (задача 2026-12-02) ----------

// Песочница для авто-жалоб: память телефона, сеть и право 🐞 подменены.
// DOM нет — модуль в этом случае работает «вхолостую», и это ровно то, что
// нужно: проверяются ограничители, а не разметка.
function autoSandbox(options = {}) {
  const store = new Map();
  const requests = [];
  const sandbox = {
    console,
    localStorage: {
      getItem: key => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { store.set(key, String(value)); },
      removeItem: key => { store.delete(key); }
    },
    navigator: { onLine: options.online !== false, userAgent: 'test' },
    crypto: {
      getRandomValues: bytes => {
        for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 7 + 1) % 256;
        return bytes;
      }
    },
    canBugReport: () => options.allowed !== false,
    nasApiBase: () => 'https://api.test',
    wtAuthUser: () => ({ getIdToken: async () => 'token' }),
    fetch: async (url, init) => {
      requests.push({ url, init });
      if (options.networkFailure) throw new TypeError('offline');
      if (options.permanentFailure) return { ok: false, status: 403, json: async () => ({ error: 'forbidden' }) };
      // Stop в админке: сервер отвечает 503, автоматический сбор выключен.
      if (options.paused) return { ok: false, status: 503, json: async () => ({ error: 'bug-service-paused' }) };
      return { ok: true, status: 200, json: async () => ({ number: requests.length, duplicate: options.duplicate === true }) };
    }
  };
  // Автосбор включён и подчиняется Play/Stop службы жалоб (решение владельца
  // 04.12.2026): пока служба работает, ошибки уходят сами; на паузе сервер
  // отвечает 503, и клиент ничего не отправляет и не копит.
  const module = loadModule(reportSource, sandbox);
  return { module, requests, store };
}

test('при выключенной автоотправке ручная отправка кнопкой работает как раньше', async () => {
  const { module, requests } = autoSandbox();
  await module.SamosvalBugReport.sendErrorReport('Прибытие уже изменено другим оператором');
  assert.equal(requests.length, 1, 'кнопка отправляет жалобу независимо от флага');
  const body = JSON.parse(requests[0].init.body);
  assert.equal(body.kind, 'error');
  assert.match(body.message, /^Прибытие уже изменено/);
});

test('автосбор включён: пока служба работает, ошибка уходит жалобой', async () => {
  const { module, requests } = autoSandbox();
  const js = await module.SamosvalBugReport.autoReport('js', 'Uncaught TypeError: x is undefined');
  assert.equal(js.status, 'sent', 'при Play авто-жалоба отправляется');
  const net = await module.SamosvalBugReport.autoReport('net', 'POST /api/v1/admin/settings → 500');
  assert.equal(net.status, 'sent');
  const modal = await module.SamosvalBugReport.autoReport('modal', 'техническая ошибка окна', { autoReport: true });
  assert.equal(modal.status, 'sent');
  assert.equal(requests.length, 3);
  assert.match(reportSource, /const AUTO_REPORT_ENABLED = true;/, 'главный выключатель автосбора включён');
});

test('Stop: на паузе службы авто-жалоба не уходит, не копится и не долбит сервер', async () => {
  const { module, requests } = autoSandbox({ paused: true });
  const js = await module.SamosvalBugReport.autoReport('js', 'Uncaught TypeError: x is undefined');
  assert.equal(js.status, 'not_sent');
  assert.equal(js.reason, 'bug-service-paused', 'причина отказа — пауза службы');
  // Тот же сбой при Stop больше не повторяется: отпечаток остаётся, запрос один.
  const again = await module.SamosvalBugReport.autoReport('js', 'Uncaught TypeError: x is undefined');
  assert.equal(again.status, 'already_sent', 'второй такой же сбой при паузе не отправляется');
  assert.equal(requests.length, 1, 'второй такой же ошибки при паузе нет');
});

test('автоловля: первая ошибка уходит жалобой с пометкой [авто]', async () => {
  const { module, requests } = autoSandbox({});
  const sent = await module.SamosvalBugReport.autoReport('js', 'Uncaught TypeError: x is undefined');
  assert.equal(sent.status, 'sent', 'первая ошибка отправлена');
  assert.equal(requests.length, 1);
  const body = JSON.parse(requests[0].init.body);
  assert.equal(body.kind, 'error', 'авто-жалоба — ошибка, а не жалоба');
  assert.match(body.message, /^\[авто\] js: Uncaught TypeError/);
  assert.equal(body.screen, 'line', 'экран по умолчанию — линия');
});

test('автоловля: тот же отпечаток не повторяется 24 часа', async () => {
  const { module, requests } = autoSandbox({});
  assert.equal((await module.SamosvalBugReport.autoReport('js', 'Uncaught TypeError: x is undefined')).status, 'sent');
  assert.equal((await module.SamosvalBugReport.autoReport('js', 'Uncaught TypeError: x is undefined')).status, 'already_sent',
    'повтор той же ошибки не создаёт вторую жалобу');
  assert.equal(requests.length, 1, 'вторая жалоба не ушла');
  // Номер строки в тексте ошибки не делает её новой: отпечаток считается по
  // тексту без чисел, hex, id и query-части адреса.
  const a = await module.SamosvalBugReport.autoFingerprint('js', 'GET /api/v1/bugs?token=abc123 → 500 · 42 мс');
  const b = await module.SamosvalBugReport.autoFingerprint('js', 'GET /api/v1/bugs?token=def456 → 500 · 77 мс');
  assert.equal(a, b, 'числа и токены в адресе не меняют отпечаток');
  // Другой текст — уже другая ошибка.
  assert.equal((await module.SamosvalBugReport.autoReport('js', 'Uncaught RangeError: bad value')).status, 'sent');
  assert.equal(requests.length, 2);
});

test('автоловля: постоянный отказ удаляет отпечаток для повторной попытки', async () => {
  const { module, requests, store } = autoSandbox({ permanentFailure: true });
  const first = await module.SamosvalBugReport.autoReport('js', 'Uncaught TypeError: x is undefined');
  assert.equal(first.status, 'not_sent');
  assert.equal(JSON.parse(store.get('samsval.bugReports.auto.v1') || '{}')[await module.SamosvalBugReport.autoFingerprint('js', 'Uncaught TypeError: x is undefined')], undefined);
  const second = await module.SamosvalBugReport.autoReport('js', 'Uncaught TypeError: x is undefined');
  assert.equal(second.status, 'not_sent');
  assert.equal(requests.length, 2);
});

test('автоловля: свои пометки [авто] не пересылаются', async () => {
  const { module, requests } = autoSandbox({});
  assert.equal((await module.SamosvalBugReport.autoReport('js', 'Uncaught TypeError: [авто] internal')).status, 'not_sent');
  assert.equal((await module.SamosvalBugReport.autoReport('modal', 'обычная ошибка окна')).status, 'not_sent');
  assert.equal((await module.SamosvalBugReport.autoReport('modal', 'техническая ошибка окна', { autoReport: true })).status, 'sent');
  assert.equal(requests.length, 1, 'пометка [авто] и обычное окно не создают отчёт, явный технический отчёт разрешён');
});

test('автоловля: не больше 8 жалоб за сессию', async () => {
  const { module, requests } = autoSandbox({});
  const words = ['альфа', 'бета', 'гамма', 'дельта', 'epsilon', 'зета', 'ета', 'тета', 'йота', 'каппа'];
  for (const word of words) {
    await module.SamosvalBugReport.autoReport('js', 'Uncaught TypeError: сбой ' + word);
  }
  assert.equal(requests.length, 8, 'за сессию уходит не больше восьми авто-жалоб');
});

test('автоловля: без права 🐞 и без сети молчит', async () => {
  const noRight = autoSandbox({ allowed: false });
  assert.equal((await noRight.module.SamosvalBugReport.autoReport('js', 'Uncaught TypeError: x')).status, 'not_sent');
  assert.equal(noRight.requests.length, 0, 'без права сервер всё равно отказал бы');

  const offline = autoSandbox({ online: false });
  assert.equal((await offline.module.SamosvalBugReport.autoReport('js', 'Uncaught TypeError: x')).status, 'not_sent');
  assert.equal(offline.requests.length, 0, 'без сети авто-жалоба не копится');
});

test('автоловля принимает только JavaScript и сетевые сбои, не обычные предупреждения', async () => {
  const { module, requests } = autoSandbox({});
  assert.equal((await module.SamosvalBugReport.autoReport('warning', 'Обычное предупреждение')).status, 'not_sent');
  assert.equal((await module.SamosvalBugReport.autoReport('validation', 'Проверьте поле')).status, 'not_sent');
  assert.equal((await module.SamosvalBugReport.autoReport('net', 'POST /api/x → 403')).status, 'not_sent');
  assert.equal((await module.SamosvalBugReport.autoReport('net', 'POST /api/x → 409')).status, 'not_sent');
  assert.equal((await module.SamosvalBugReport.autoReport('net', 'POST /api/x → 500')).status, 'sent');
  assert.equal((await module.SamosvalBugReport.autoReport('net', 'POST /api/x → нет ответа')).status, 'sent');
  assert.equal(requests.length, 2);
});

test('результат автоотправки структурирован и дубль отличим от отказа', async () => {
  const { module, requests } = autoSandbox({});
  const first = await module.SamosvalBugReport.autoReport('js', 'Uncaught TypeError: x is undefined');
  const duplicate = await module.SamosvalBugReport.autoReport('js', 'Uncaught TypeError: x is undefined');
  assert.equal(first.status, 'sent');
  assert.equal(duplicate.status, 'already_sent');
  assert.equal(requests.length, 1);
});

test('автоловля подключена к журналу, opt-in окну ошибки и запросам', () => {
  assert.match(configState, /window\.__wtAutoError\?\.\('net'/, 'запрос без ответа или 5xx — авто-жалоба');
  assert.match(configState, /window\.__wtAutoError\?\.\('js'/, 'исключение JS — авто-жалоба');
  assert.match(lineUi, /opts\.autoReport === true/, 'окно ошибки отчитывается только по явному opt-in');
  assert.match(lineUi, /window\.__wtAutoError\('modal', plain, \{ autoReport: true \}\)/, 'opt-in передаётся в модуль жалоб');
  assert.match(reportSource, /root\.__wtAutoError = /, 'единая точка входа для ядра');
  assert.match(reportSource, /AUTO_KEY = 'samsval\.bugReports\.auto\.v1'/, 'память отпечатков на телефоне');
  assert.match(reportSource, /AUTO_TTL = 24 \* 60 \* 60 \* 1000/, 'сутки на отпечаток');
  assert.match(reportSource, /AUTO_SESSION_MAX = 8/, 'восемь жалоб за сессию');
});

test('бейдж 🐞: число задач и новых жалоб, только администратору', () => {
  assert.match(reportSource, /BATCH_BUSY = Object\.freeze\(\['cut', 'running', 'integrating'\]\)/,
    'в работе — срез, работа и слияние итерации');
  assert.match(reportSource, /badge\.className = 'bug-report-fab-badge'/, 'число живёт на самой кнопке');
  assert.match(reportSource, /badge\.hidden = !total/, 'пустой бейдж скрыт');
  assert.match(reportSource, /\/api\/v1\/bugs\/batches\?limit=50/, 'число итераций берётся из ленты');
  assert.match(reportSource, /bugs\.counts\.new/, 'новые жалобы — из счётчиков');
  assert.match(reportSource, /const BADGE_MS = 60000/, 'обновление раз в минуту');
  assert.match(reportSource, /if \(!isAdminNow\(\)\) \{ paintBadge\(node, 0, 0, \[\]\); return; \}/,
    'не администратору число не показывается');
  assert.match(css, /\.bug-report-fab-badge\s*\{[^}]*pointer-events:\s*none/,
    'бейдж не мешает нажать кнопку');
});

test('из окна жалобы администратор сразу попадает в раздел «Жалобы»', () => {
  assert.match(reportSource, /data-bug-admin[^>]*>Жалобы</, 'кнопка «Жалобы» в окне');
  assert.match(reportSource, /function openAdminBugs\(\)[\s\S]*?switchAdminTab\('bugs'/, 'ведёт в раздел жалоб');
  assert.match(reportSource, /adminButton\.hidden = !isAdminNow\(\)/, 'кнопку видит только администратор');
});

test('события выпуска подписаны по-русски в ленте «Ход работы»', () => {
  assert.equal(admin.SamosvalBugAdmin.eventKindLabel('release_needed'), 'нужно обновление');
  assert.equal(admin.SamosvalBugAdmin.eventKindLabel('release_ready'), 'обновление готово');
  assert.equal(admin.SamosvalBugAdmin.eventKindLabel('batch_cancelled'), '', 'чужие события без подписи');
});

// ---------- план на будущее (план 2026-12-02, задачи 7–8) ----------
//
// Владелец и остальные с правом 🐞 говорят не только «сломалось», но и «хочу
// вот так». Такое сообщение — не жалоба: галочка в том же окне отправляет его
// с kind='plan', журнал и запросы к пожеланию не прикладываются, а в админке
// оно живёт одной карточкой «План на будущее». Договор — раздел 9.

test('в окне есть галочка «план на будущее»', () => {
  assert.match(reportSource, /data-bug-plan/, 'галочка плана в окне 🐞');
  assert.match(reportSource, /Это не жалоба, а план на будущее/, 'подпись галочки словами владельца');
});

test('вид plan доходит до сервера', () => {
  const sandbox = loadModule(reportSource, {});
  const body = sandbox.SamosvalBugReport.fitBody({
    reportId: 'bug_' + 'a'.repeat(32), kind: 'plan', screen: 'tabel',
    message: 'Хочу липкую шапку', expected: '', tech: {}
  });
  assert.equal(body.kind, 'plan', 'пожелание уходит своим видом, а не жалобой');
});

test('с галочкой окно становится планом: заголовок и подсказка поля', () => {
  assert.match(reportSource, /💡 План на будущее/, 'заголовок окна для плана');
  assert.match(reportSource, /Что хочу сделать и зачем/, 'подсказка поля для плана');
  assert.match(reportSource, /function syncPlanMode\(/, 'переключение вида окна отдельной функцией');
  assert.match(reportSource, /addEventListener\('change'/, 'галочка переключает окно сразу');
  assert.match(reportSource, /🐞 Сообщить об ошибке/, 'обратно — прежний заголовок');
});

test('у плана нет журнала и запросов, а версия и экран остаются', () => {
  const sandbox = loadModule(reportSource, {});
  const body = sandbox.SamosvalBugReport.fitBody({
    reportId: 'bug_' + 'b'.repeat(32), kind: 'plan', screen: 'tabel', screenTitle: 'Табель',
    message: 'Хочу липкую шапку', expected: '',
    tech: {
      version: '1.17.36', screen: 'tabel',
      console: [{ t: '10:00', s: 'error', x: 'сбой' }],
      net: [{ m: 'GET', p: '/api/v1/bugs', s: 500, ms: 12 }]
    }
  });
  // Массивы приходят из песочницы vm: смотрим длину, а не прототип.
  assert.equal(body.tech.console.length, 0, 'пожелание не про сбой — журнал не нужен');
  assert.equal(body.tech.net.length, 0, 'запросы к пожеланию не прикладываются');
  assert.equal(body.tech.version, '1.17.36', 'версия остаётся: видно, с какой сборки просили');
  assert.equal(body.screen, 'tabel', 'экран остаётся');
});

test('подтверждение плана: «План №7 добавлен»', () => {
  const sandbox = loadModule(reportSource, {});
  const sent = sandbox.SamosvalBugReport.sentText;
  assert.equal(sent({ number: 7 }, 'plan'), 'План №7 добавлен');
  assert.equal(sent({ number: 7, duplicate: true }, 'plan'), 'План №7 добавлен (такая уже есть)');
  assert.equal(sent({ number: 7 }, 'complaint'), 'Жалоба №7 отправлена', 'у жалобы подпись прежняя');
});

test('подтверждение: отсеянный шум не выдаётся за отправленную жалобу', () => {
  const sandbox = loadModule(reportSource, {});
  const sent = sandbox.SamosvalBugReport.sentText;
  // D1: сервер пометил повтор (или первую отправку) карантином шума. Обещать
  // «Жалоба отправлена» нельзя: в работу такой текст не попал.
  const duplicate = sent({ number: 7, duplicate: true, quarantined: true, reason: 'empty' }, 'complaint');
  assert.doesNotMatch(duplicate, /отправлена/);
  assert.match(duplicate, /в работу не взято/);
  const first = sent({ number: 8, quarantined: true, reason: 'junk' }, 'complaint');
  assert.doesNotMatch(first, /отправлена/);
  assert.match(first, /в работу не взято/);
});

test('план без сети ждёт в той же очереди и уходит планом', async () => {
  const { module, requests } = autoSandbox();
  // Очередь — общая: сообщение с kind='plan' лежит там же, где жалобы.
  const payload = { reportId: 'bug_' + 'c'.repeat(32), kind: 'plan', screen: 'tabel',
    screenTitle: 'Табель', message: 'Хочу липкую шапку', expected: '', tech: { version: '1.17.36' } };
  const body = module.SamosvalBugReport.fitBody(payload);
  assert.equal(body.kind, 'plan', 'из очереди план уходит планом, а не жалобой');
  assert.equal(requests.length, 0, 'сам по себе fitBody ничего не отправляет');
});

test('в админке есть отдельная категория «План на будущее»', () => {
  assert.match(adminSource, /data-bug-category="plan"/, 'кнопка-категория плана');
  assert.match(adminSource, /План на будущее/, 'подпись кнопки');
  assert.match(adminSource, /plan\.start/, 'кнопка «Приступить» шлёт операцию плана');
  assert.match(adminSource, /\/api\/v1\/bugs\/plan/, 'план читается своим маршрутом');
});

test('карточка плана: нумерация, «в работе · №14» и кнопка «Приступить»', () => {
  const html = admin.SamosvalBugAdmin.planHtml({
    counts: { planned: 2, working: 1, done: 1, dropped: 0 },
    items: [
      { item_id: 'plan_' + '1'.repeat(32), number: 1, title: 'Липкая шапка в табеле',
        detail: 'Шапка должна оставаться на месте при прокрутке', screen: 'tabel',
        status: 'planned', sources: [
          { number: 3, author_name: 'Илья', text: 'Хочу липкую шапку', at: Date.parse('2026-12-02T10:00:00') },
          { number: 4, author_name: 'Пётр', text: 'Шапка уезжает', at: Date.parse('2026-12-02T11:00:00') }
        ] },
      { item_id: 'plan_' + '2'.repeat(32), number: 2, title: 'Печать листка после смены',
        detail: '', screen: 'line', status: 'working', task_report_id: 'bug_' + 'f'.repeat(32),
        task_number: 14, task_status: 'working', sources: [] },
      { item_id: 'plan_' + '3'.repeat(32), number: 3, title: 'Своя иконка на iPhone',
        detail: '', screen: 'line', status: 'done', task_number: 9, sources: [] }
    ]
  });
  assert.match(html, /ПЛАН НА БУДУЩЕЕ/, 'заголовок карточки');
  assert.match(html, /1\./, 'пункт под номером 1');
  assert.match(html, /Липкая шапка в табеле/, 'краткая формулировка пункта');
  assert.match(html, /экран: Табель/, 'экран по-русски, а не кодом');
  assert.match(html, /просили: Илья, Пётр/, 'кто просил — по именам');
  assert.match(html, /2 сообщения/, 'сколько сообщений влилось');
  assert.match(html, /Приступить/, 'у пункта без задачи есть кнопка');
  assert.match(html, /в работе · №14/, 'у пункта с задачей виден её номер');
  assert.match(html, /data-bug-plan-start="plan_/, 'кнопка знает свой пункт');
  assert.doesNotMatch(html, /data-bug-plan-start="plan_2/, 'у пункта в работе кнопки нет');
  assert.match(html, /Сделано и убрано \(1\)/, 'сделанное свёрнуто в отдельный блок');
  assert.match(html, /Шапка должна оставаться на месте/, 'разворот пункта показывает полный текст');
  assert.match(html, /Хочу липкую шапку/, 'исходные сообщения доступны');
});

test('пустой план говорит словами, а не пустым экраном', () => {
  const html = admin.SamosvalBugAdmin.planHtml({ counts: {}, items: [] });
  assert.match(html, /ПЛАН НА БУДУЩЕЕ/, 'заголовок остаётся');
  assert.match(html, /Пока пусто|пожеланий пока нет/i, 'пустой план объяснён');
});

test('стили карточки плана — на переменных темы', () => {
  assert.match(css, /\.bug-plan-card/, 'карточка плана');
  assert.match(css, /\.bug-plan-item/, 'пункт плана');
  assert.match(css, /\.bug-plan-item\.is-working/, 'пункт в работе выделен');
  assert.match(css, /\.bug-plan-done/, 'свёрнутый блок сделанного');
  const item = /\.bug-plan-item\s*\{([^}]*)\}/.exec(css);
  assert.ok(item, 'правило пункта');
  assert.match(item[1], /var\(--/, 'цвета из темы');
  assert.doesNotMatch(css.slice(css.indexOf('.bug-plan-card')), /#[0-9a-fA-F]{3,6}/,
    'жёстких цветов в стилях плана нет — иначе светлая тема ломается');
});


// Жалоба №29 (04.12.2026): «всего / уникальных / от людей / авто / новые» сверху
// и плитки статистики снизу дублировали друг друга, а ссылки «Все жалобы» и
// «Архив» стояли отдельным блоком. Теперь одно компактное поле чисел и ссылок.
test('сводка: один компактный блок чисел вместо двух и без повторов', () => {
  const reports = [{ report_id: 'a', number: 5, status: 'ready', message: 'Кнопка' }];
  const html = admin.SamosvalBugAdmin.dashboardHtml(reports, { ready: 1, archive: 4, new: 2 },
    { total: 9, archived: 4, working: 2, waiting: 1, published: 3, awaitingRelease: 1, confirmed: 6 },
    { counters: { unique: 9, human: 7, auto: 2, new: 2 } });
  assert.equal((html.match(/data-bug-summary/g) || []).length, 1, 'один блок чисел');
  const start = html.indexOf('data-bug-summary');
  const summary = html.slice(start, html.indexOf('bug-dashboard__grid', start));
  for (const label of ['всего', 'от людей', 'авто', 'новые', 'в работе',
    'ждут решения', 'выпущено', 'в архиве', 'План на будущее']) {
    assert.match(summary, new RegExp(label), 'в сводке есть «' + label + '»');
  }
  assert.match(summary, /data-dash-list="1"/, 'полный список — в том же блоке');
  assert.match(summary, /data-dash-filter="archive"/, 'архив — в том же блоке');
  assert.doesNotMatch(html, /Показать все/, 'дублирующих ссылок «Показать все» нет');
  assert.doesNotMatch(html, /bug-admin-stats/, 'второго блока плиток нет');
});

// Жалоба №29: «План на будущее» — такая же категория, как остальные. Отдельной
// кнопки-бара над сводкой больше нет, счётчик живёт в категории.
test('«План на будущее» — категория в сводке, а не отдельная кнопка', () => {
  const html = admin.SamosvalBugAdmin.dashboardHtml([], {}, { total: 0, archived: 0 });
  assert.match(html, /data-bug-category="plan"/, 'категория плана есть в сводке');
  assert.match(html, /План на будущее/, 'подпись категории');
  assert.doesNotMatch(adminSource, /function planButtonHtml/, 'отдельной кнопки-бара больше нет');
  assert.doesNotMatch(adminSource, /planButtonHtml\(\)/, 'и она не рисуется');
});

// Жалоба №29: заголовок сводки и число «всего» — часть того же компактного
// блока, а не отдельная шапка с повтором числа.
test('сводка: заголовок и «всего» внутри одного блока чисел', () => {
  const html = admin.SamosvalBugAdmin.dashboardHtml([], { new: 1 }, { total: 7, archived: 0 });
  const start = html.indexOf('data-bug-summary');
  const summary = html.slice(start, html.indexOf('bug-dashboard__grid', start));
  assert.match(summary, /bug-dash-summary__head/, 'заголовок внутри блока');
  assert.match(summary, /Сводка жалоб/, 'заголовок на месте');
  assert.match(summary, /<b>7<\/b>всего/, 'число «всего» внутри блока');
  assert.doesNotMatch(html, /bug-dashboard__overview/, 'отдельной шапки-дубля нет');
});

// Жалоба №73 (05.12.2026): «Этот блок надо переместить вниз списка жалоб, где
// последняя жалоба, ниже неё вот этот блок должен быть». Речь о блоке «Сводка
// жалоб»: раньше он стоял первым и занимал верх экрана.
test('№73: сводка жалоб стоит ниже последней карточки списка', () => {
  const reports = [
    { report_id: 'bug_a', number: 5, status: 'ready', message: 'Кнопка' },
    { report_id: 'bug_b', number: 6, status: 'working', message: 'Поле' },
  ];
  const html = admin.SamosvalBugAdmin.dashboardHtml(reports, { ready: 1 },
    { total: 2, archived: 0, working: 1 });
  const summary = html.indexOf('data-bug-summary');
  const lastCard = html.lastIndexOf('class="bug-admin-item"');
  assert.ok(summary > 0, 'сводка на месте');
  assert.ok(lastCard > 0, 'карточки списка на месте');
  assert.ok(summary > lastCard, 'сводка идёт после последней карточки, а не до списка');
});

// ---------- жалоба №83: итог массового действия — в верхнем блоке ----------

test('№83: итог массового действия рисуется в верхнем блоке, а не в списке жалоб', () => {
  const result = {
    results: [
      { reportId: 'bug_a', outcome: 'accepted' },
      { reportId: 'bug_b', outcome: 'rejected', code: 'already-released' },
    ],
    accepted: ['bug_a'],
    rejected: ['bug_b'],
  };
  const pack = admin.SamosvalBugAdmin.packHtml(
    { available: true, ready: 0, active: null, paused: false },
    true,
    { service: { paused: false, autoRelease: false }, bulkResult: result },
  );
  assert.ok(pack.indexOf('data-bug-bulk-result') > 0, 'итог есть в верхнем блоке');
  assert.match(pack, /Выполнено частично: принято 1, отклонено 1/, 'числа названы точно');
  assert.ok(pack.indexOf('data-bug-bulk-result') > pack.indexOf('data-bug-pack'), 'итог внутри верхнего блока');
  // В самом списке жалоб итога больше нет: там только карточки.
  const reports = [{ report_id: 'bug_a', number: 5, status: 'ready', message: 'Кнопка' }];
  const html = admin.SamosvalBugAdmin.dashboardHtml(reports, { ready: 1 },
    { total: 1, archived: 0 }, { admin: true, selected: ['bug_a'] });
  assert.ok(html.indexOf('data-bug-bulk-result') < 0, 'в списке итога нет');
  assert.ok(html.indexOf('data-bug-bulk') > 0, 'панель выбора осталась в списке');
});

test('№83: итог виден и без службы жалоб — крестик скрывает его', () => {
  const pack = admin.SamosvalBugAdmin.packHtml({ available: false }, true,
    { bulkResult: { results: [{ reportId: 'bug_a', outcome: 'accepted' }], accepted: ['bug_a'], rejected: [] } });
  assert.ok(pack.indexOf('data-bug-bulk-result') > 0, 'итог не теряется вместе со службой');
  assert.match(pack, /data-bug-bulk-result-close/, 'есть кнопка «скрыть»');
});

test('№73: плашка «Ждут выпуска» остаётся выше списка жалоб', () => {
  const reports = [{ report_id: 'bug_a', number: 5, status: 'ready', message: 'Кнопка' }];
  const html = admin.SamosvalBugAdmin.dashboardHtml(reports, { ready: 1, released: 1 },
    { total: 2, archived: 0, waiting: 1, awaitingRelease: 1 });
  assert.ok(html.indexOf('bug-release-alert') > 0, 'плашка есть');
  assert.ok(html.indexOf('bug-release-alert') < html.indexOf('class="bug-admin-item"'),
    'плашка напоминает о выпуске до списка');
});

// ---------- жалоба №47: окно без лишних галочек, со скриншотом ----------

test('№47: техданные прикладываются всегда — галочки «Приложить технические данные» больше нет', () => {
  assert.doesNotMatch(reportSource, /data-bug-tech/, 'галочка техданных убрана из окна');
  // Отправка не спрашивает галочку: технические данные собираются всегда.
  assert.match(reportSource, /tech:\s*collectTech\(\)/, 'техданные уходят с каждой жалобой');
  assert.doesNotMatch(reportSource, /techNode\s*&&\s*techNode\.checked/, 'условия «приложить или нет» больше нет');
});

test('№47: внизу окна нет второй кнопки «Отмена» — закрывает верхняя «Закрыть»', () => {
  const actions = /const DIALOG_HTML = \[([\s\S]*?)\]\.join/.exec(reportSource);
  assert.ok(actions, 'разметка окна найдена');
  assert.doesNotMatch(actions[1], /data-bug-cancel>Отмена/, 'кнопки «Отмена» в нижнем ряду нет');
  assert.match(actions[1], /data-bug-cancel[^>]*aria-label="Закрыть"/, 'верхняя кнопка «Закрыть» осталась');
});

test('№47: в окне есть «Скриншот» и «Указать на объект»', () => {
  assert.match(reportSource, /data-bug-shot/, 'кнопка скриншота');
  assert.match(reportSource, /data-bug-mark/, 'кнопка «Указать на объект»');
  assert.match(reportSource, /Скриншот/, 'подпись кнопки скриншота');
  assert.match(reportSource, /Указать на объект/, 'подпись кнопки разметки');
});

test('№47: скриншот принимается только как картинка и не раздувает тело жалобы', () => {
  const allowed = report.SamosvalBugReport.shotAllowed;
  assert.equal(typeof allowed, 'function', 'есть проверка скриншота');
  const small = 'data:image/jpeg;base64,' + 'A'.repeat(2000);
  assert.equal(allowed(small), true, 'маленький JPEG принимается');
  assert.equal(allowed('data:image/png;base64,' + 'A'.repeat(2000)), true, 'PNG тоже принимается');
  assert.equal(allowed('data:text/html;base64,PHNjcmlwdD4='), false, 'не картинка — отказ');
  assert.equal(allowed('javascript:alert(1)'), false, 'скрипт вместо картинки — отказ');
  assert.equal(allowed('data:image/jpeg;base64,' + 'A'.repeat(40000)), false, 'слишком большая картинка — отказ');
  assert.equal(allowed(''), false, 'пустое значение — отказ');
});

test('№47: в карточке админки скриншот виден картинкой', () => {
  const shot = 'data:image/jpeg;base64,' + 'A'.repeat(1200);
  const reportOne = {
    report_id: 'bug_' + 'e'.repeat(32), number: 47, status: 'new', message: 'Кнопка не работает',
    author_name: 'Илья', author_role: 'admin', screen: 'admin', created_at: Date.parse('2026-12-04T12:00:00+03:00'),
    tech: {version: '1.17.67', build: 'abc', screen: 'admin', role: 'admin', console: [], net: [], shot}
  };
  const html = admin.SamosvalBugAdmin.itemHtml(reportOne, true);
  assert.match(html, /<img[^>]+src="data:image\/jpeg;base64,/, 'скриншот показан картинкой');
  assert.match(html, /Скриншот/, 'у картинки есть подпись');
});

// ---------- жалоба №52: снимок для разметки совпадает с экраном ----------

test('№52: снимок снимается шириной экрана, а не листа A4', () => {
  // html2pdf по умолчанию раскладывает копию на листе A4 (~794 px): внутри
  // него .container с max-width:600px центрируется, и снимок 393 px вырезал
  // левый угол — экран «уезжал» вправо, правый край терялся.
  assert.match(reportSource, /this\.prop\.container\.style\.width\s*=\s*width\s*\+\s*'px'/,
    'ширина контейнера html2pdf равна ширине экрана');
  assert.match(reportSource, /this\.prop\.container\.style\.maxWidth\s*=\s*'none'/,
    'ограничение ширины контейнера снято');
});

test('№52: в копии для снимка выключены анимации — иначе вкладка съезжает на 10 px', () => {
  // .tab-content.active { animation: tabFadeSlide } начинается с
  // translateY(10px) и opacity:0. В клоне html2canvas анимация запускается
  // заново, и на снимке содержимое оказывается ниже и бледнее.
  assert.match(reportSource, /onclone/, 'у снимка есть обработчик копии документа');
  assert.match(reportSource, /animation:none!important/, 'анимации в копии выключены');
  assert.match(reportSource, /transition:none!important/, 'переходы в копии выключены');
});

test('№52: снимок учитывает прокрутку — видно то, на что показывает человек', () => {
  assert.match(reportSource, /root\.scrollY/, 'берётся текущая прокрутка страницы');
  assert.match(reportSource, /body\.style\.marginTop\s*=\s*\(-scrollY\)/, 'копия поднимается на величину прокрутки');
  assert.match(reportSource, /body\.style\.marginLeft\s*=\s*\(-scrollX\)/, 'горизонтальная прокрутка тоже учтена');
});

test('№52: снимок не пропадает на «тяжёлом» экране — лестница доходит до мелких размеров', () => {
  // Полный снимок 393×852 с фотографиями не влезает в 18 КБ даже при 0.34;
  // раньше человек получал «Не удалось подготовить скриншот».
  const widths = /const SHOT_WIDTHS = \[([^\]]+)\]/.exec(reportSource);
  const qualities = /const SHOT_QUALITIES = \[([^\]]+)\]/.exec(reportSource);
  assert.ok(widths && qualities, 'ступени сжатия заданы списками');
  const minWidth = Math.min(...widths[1].split(',').map(Number));
  const minQuality = Math.min(...qualities[1].split(',').map(Number));
  assert.ok(minWidth <= 240, 'есть ступень не шире 240 px');
  assert.ok(minQuality <= 0.3, 'есть качество не выше 0.3');
});

test('№52: штрих ложится под палец с учётом полей object-fit: contain', () => {
  // Картинка показывается целиком в области ниже полосы, по краям остаются
  // поля; без их учёта штрих уезжал от пальца.
  assert.match(reportSource, /const scale = Math\.min\(rect\.width \/ canvas\.width, rect\.height \/ canvas\.height\)/,
    'масштаб показа считается как у contain');
  assert.match(reportSource, /const left = rect\.left \+ \(rect\.width - canvas\.width \* scale\) \/ 2/,
    'левое поле учтено');
  assert.match(reportSource, /const top = rect\.top \+ \(rect\.height - canvas\.height \* scale\) \/ 2/,
    'верхнее поле учтено');
});

// ---------- жалоба №57: окно жалобы в один ряд с иконками ----------

// Владелец просил сделать окно «Сообщить об ошибке» компактнее: в верхнем ряду
// заголовок, маленькая кнопка снимка, маленькая кнопка «указать на объект» и
// красный квадрат-крестик вместо кнопки «Закрыть». Отдельного ряда кнопок
// снизу быть не должно — он и съедал место (жалоба №57, 05.12.2026).
test('№57: кнопки снимка и разметки стоят в шапке окна, а не отдельным рядом', () => {
  const dialog = /const DIALOG_HTML = \[([\s\S]*?)\]\.join/.exec(reportSource);
  assert.ok(dialog, 'разметка окна найдена');
  const head = /<div class="bug-report-head"[\s\S]*?<\/div>/.exec(dialog[1]);
  assert.ok(head, 'шапка окна найдена');
  assert.match(head[0], /data-bug-shot=/, 'кнопка снимка в шапке');
  assert.match(head[0], /data-bug-mark=/, 'кнопка «указать на объект» в шапке');
  assert.doesNotMatch(dialog[1], /bug-report-shotbar/, 'отдельного ряда кнопок больше нет');
});

test('№57: кнопки шапки — значки без подписи, но с понятным именем для чтения с экрана', () => {
  const dialog = /const DIALOG_HTML = \[([\s\S]*?)\]\.join/.exec(reportSource)[1];
  const shot = /<button[^>]*data-bug-shot[^>]*>([^<]*)<\/button>/.exec(dialog);
  const mark = /<button[^>]*data-bug-mark[^>]*>([^<]*)<\/button>/.exec(dialog);
  assert.ok(shot && mark, 'обе кнопки найдены');
  assert.ok(shot[1].trim().length <= 4, 'у кнопки снимка только значок, без слова: ' + shot[1]);
  assert.ok(mark[1].trim().length <= 4, 'у кнопки разметки только значок: ' + mark[1]);
  assert.match(shot[0], /aria-label="Скриншот"/, 'снимок назван для чтения с экрана');
  assert.match(mark[0], /aria-label="Указать на объект"/, 'разметка названа для чтения с экрана');
});

test('№57: закрытие — красный квадрат-крестик, а не кнопка с надписью', () => {
  const dialog = /const DIALOG_HTML = \[([\s\S]*?)\]\.join/.exec(reportSource)[1];
  const close = /<button[^>]*data-bug-cancel[^>]*>([^<]*)<\/button>/.exec(dialog);
  assert.ok(close, 'кнопка закрытия найдена');
  assert.equal(close[1].trim(), '✕', 'внутри только крестик: ' + close[1]);
  assert.match(close[0], /aria-label="Закрыть"/, 'крестик назван «Закрыть» для чтения с экрана');
  const rule = /\.bug-report-close\s*\{([^}]*)\}/.exec(css);
  assert.ok(rule, 'стиль крестика');
  assert.match(rule[1], /background:\s*var\(--danger\)/, 'крестик красный');
  assert.match(rule[1], /width:\s*28px/, 'крестик маленький');
  const icon = /\.bug-report-icon\s*\{([^}]*)\}/.exec(css);
  assert.ok(icon, 'стиль маленьких кнопок-значков');
  assert.match(icon[1], /width:\s*28px/, 'значки маленькие');
});

// ---------- жалобы №56 и №58: лишняя надпись над списком жалоб ----------

// Владелец обвёл пустое место над списком жалоб (№56) и отдельно попросил
// «удалить надпись» (№58). Это одна и та же строка — заголовок «👑 Админ-панель»
// с отступом сверху: раздел и так открыт, а место на телефоне он съедал.
test('№56/№58: над списком жалоб нет лишнего заголовка «Админ-панель»', () => {
  assert.doesNotMatch(shell, /class="section-title">👑 Админ-панель/, 'заголовок «Админ-панель» убран');
  const admin = /<div id="tab-admin"[\s\S]*?<div class="admin-tabs">/.exec(shell);
  assert.ok(admin, 'вкладка «Админ» на месте');
  assert.doesNotMatch(admin[0], /section-title/, 'над вкладками админки нет заголовка-пустышки');
});

test('№60: в сводке жалоб один рейтинг, без повтора людей и чисел', () => {
  const ratings = /function ratingsHtml\(stats\)[\s\S]*?\n  \}/.exec(adminSource);
  assert.ok(ratings, 'сводка рейтингов найдена');
  assert.match(ratings[0], /Кто нашёл/, 'рейтинг авторов остался');
  assert.doesNotMatch(ratings[0], /fixers/, 'второй рейтинг убран');
});

// ---------- жалоба №68: снимок открывается на весь экран ----------

// Владелец: «при нажатии на сделанный скриншот или выбор, обведённый с помощью
// карандашика, должен открываться полноэкранный предпросмотр». Раньше миниатюра
// была просто картинкой без обработчика: клик всплывал до окна и ничего не
// находил. Проверяем разметку, ветку обработчика, слой просмотра и стили.
test('№68: миниатюра снимка — кнопка, по нажатию открывается просмотр', () => {
  const dialog = /const DIALOG_HTML = \[([\s\S]*?)\]\.join/.exec(reportSource)[1];
  const image = /<img[^>]*data-bug-shot-img[^>]*>/.exec(dialog);
  assert.ok(image, 'миниатюра снимка найдена');
  assert.match(image[0], /data-bug-shot-open/, 'у миниатюры есть признак «открыть просмотр»');
  assert.match(image[0], /role="button"/, 'миниатюра читается как кнопка');
  assert.match(image[0], /tabindex="0"/, 'до миниатюры можно дойти клавиатурой');
  assert.match(image[0], /aria-label="[^"]*снимок[^"]*"/i, 'у миниатюры понятное имя');
  // Ветка обработчика стоит после «убрать», иначе клик по × открывал бы просмотр.
  const click = /dialog\.addEventListener\('click'[\s\S]*?\n    \}\);/.exec(reportSource);
  assert.ok(click, 'обработчик нажатий окна найден');
  const removeAt = click[0].indexOf('[data-bug-shot-remove]');
  const openAt = click[0].indexOf('[data-bug-shot-open]');
  assert.ok(openAt > 0, 'ветка открытия просмотра есть');
  assert.ok(openAt > removeAt, 'сначала «убрать», потом просмотр — × не открывает слой');
});

test('№68: слой просмотра выше окна жалобы и закрывается всеми способами', () => {
  const rule = /\.bug-report-shot-view\s*\{([^}]*)\}/.exec(css);
  assert.ok(rule, 'стиль слоя просмотра есть');
  assert.match(rule[1], /position:\s*fixed/, 'слой накрывает экран');
  assert.match(rule[1], /inset:\s*0/, 'слой во весь экран');
  const z = /z-index:\s*(\d+)/.exec(rule[1]);
  assert.ok(z && Number(z[1]) > 10070, 'слой выше окна жалобы (10070): ' + (z && z[1]));
  assert.match(css, /\.bug-report-shot-view__image\s*\{[^}]*object-fit:\s*contain/,
    'снимок целиком, без обрезки');
  // Просмотр закрывается по кнопке, фону, Esc и при сбросе снимка.
  const open = /function openShotView\(\)[\s\S]*?\n  \}/.exec(reportSource);
  assert.ok(open, 'функция открытия просмотра найдена');
  assert.match(open[0], /shot/, 'просмотр показывает текущий снимок');
  const clear = /function clearShot\(\)[\s\S]*?\n  \}/.exec(reportSource);
  assert.ok(clear, 'сброс снимка найден');
  assert.match(clear[0], /closeShotView/, 'сброс снимка закрывает просмотр');
  assert.match(reportSource, /function closeShotView\(restoreFocus\)/, 'есть функция закрытия слоя');
  assert.match(reportSource, /event\.key === 'Escape'/, 'Esc закрывает слой');
  assert.match(reportSource, /className = 'bug-report-shot-view'/, 'слой создаётся в body');
});

// Пункт 19 плана, исправление по review 14.12: значок «Админ» до открытия
// раздела — это узкий счётчик, а не вся группа «админка» (243 КБ). Группа
// поднимается только при открытии защищённой вкладки, а права проверяются
// ещё раз, когда отложенная загрузка завершилась.
test('№19: значок админа — узкий счётчик, группа грузится только при открытии', () => {
  const subscriptions = read('04-subscriptions.js');
  assert.match(shell, /__wtAdminBadge/, 'узкий счётчик значка живёт в shell.html');
  assert.ok(shell.includes('/api/v1/bugs?status=all&limit=1'),
    'счётчик берёт один короткий ответ, а не весь список жалоб');
  assert.match(shell, /uid !== currentUid/, 'ответ после смены роли или выхода отбрасывается');
  assert.match(shell, /group !== 'admin'/, 'после загрузки раздела значок ведёт его модуль');
  assert.doesNotMatch(subscriptions, /versionAllowed && window\.__wtLazy\) window\.__wtLazy\.load\('admin'\)/,
    'права администратора больше не поднимают всю группу на входе');
  assert.match(subscriptions, /__wtAdminBadge\?\.sync\(\)/, 'права включают узкий счётчик');
  assert.match(auth, /loading\.then\(function \(\) \{[\s\S]{0,300}canAdmin\(\)/,
    'после отложенной загрузки права админа проверяются снова');
  assert.match(shell, /data-wt-lazy-done/,
    'повтор после отказа не перезагружает уже исполненные файлы группы');
});

// ---------- №19: ветка «Настройки» при отказе группы «игры» ----------
//
// Тот же пункт 19, но проверка поведением, а не текстом. switchAdminTab
// ('appsettings') поднимает группу «игры» ради блока настроек мини-игр и
// раньше не прикладывал обработчик отказа: промис отвергался «в пустоту».
// Браузер считает это ошибкой страницы (unhandledrejection), а сам блок
// мини-игр в настройках молча не появлялся.
//
// Здесь исполняется настоящий код: загрузчик из shell.html и настоящий
// core/05-authentication.js в песочнице. Поддельный только документ —
// сети нет, исход загрузки тегов задаёт тест.

function lazyLoaderSource() {
  const groupsAt = shell.indexOf('var groups = {};');
  assert.notEqual(groupsAt, -1, 'в shell.html есть загрузчик отложенных групп');
  const start = shell.lastIndexOf('(function () {', groupsAt);
  const apiAt = shell.indexOf('window.__wtLazy = {', groupsAt);
  const end = shell.indexOf('})();', apiAt);
  assert.ok(start >= 0 && apiAt > groupsAt && end > apiAt, 'загрузчик вырезан целиком');
  return shell.slice(start, end + '})();'.length);
}

function fakeNode(tag) {
  const classes = new Set();
  return {
    tagName: String(tag || '').toUpperCase(),
    style: {}, value: '', checked: false, textContent: '', id: '',
    attributes: {},
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
    },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
    },
    removeAttribute(name) { delete this.attributes[name]; },
    remove() { this.removed = true; },
    addEventListener() {},
    closest() { return null; },
  };
}

// Мир «Настройки»: документ, заглушки группы «игры» и план загрузки файлов.
// plan — исход каждого запроса тега по порядку: 'fail' или 'ok' (по умолчанию).
// delayMs — задержка ответа «сети» перед исходом. Она нужна, чтобы ожидание
// конца загрузки шло по настоящему событию: при задержке больше любого
// фиксированного тайма тест не может решить, что всё готово, по часам.
function settingsWorld({ files = 3, plan = ['fail'], delayMs = 0 } = {}) {
  const world = { shown: [], requested: [], plan: plan.slice(), adminChecks: 0 };

  const placeholders = [];
  for (let index = 0; index < files; index += 1) {
    const holder = fakeNode('script');
    holder.id = 'road-mod-' + index;
    holder.attributes = {
      id: holder.id, type: 'text/plain', 'data-wt-lazy': 'games',
      src: './games-' + index + '.js',
    };
    holder.parentNode = { insertBefore() {} };
    holder.nextSibling = null;
    placeholders.push(holder);
  }
  let request = 0;
  // Ответ «сети» приходит только после этой задержки. Ноль — ближайший ход
  // цикла событий, без выдуманных пауз в обычных проверках.
  const deliver = delayMs > 0 ? (fn) => setTimeout(fn, delayMs) : setImmediate;
  for (const holder of placeholders) {
    holder.parentNode.insertBefore = (script) => {
      world.requested.push(script.getAttribute('src') || script.src);
      const outcome = world.plan[request] || 'ok';
      request += 1;
      deliver(() => {
        if (outcome === 'fail') { if (typeof script.onerror === 'function') script.onerror(); }
        else if (typeof script.onload === 'function') script.onload();
      });
    };
  }

  const byId = new Map();
  const node = (id) => {
    if (!byId.has(id)) { const created = fakeNode('div'); created.id = id; byId.set(id, created); }
    return byId.get(id);
  };
  // Человек стоит в «Настройках»: вкладка админки и подраздел активны.
  node('tab-admin').classList.add('active');
  node('admin-sub-appsettings').classList.add('active');

  // Настоящий приёмник событий документа: загрузчик сообщает о конце группы
  // событиями wt-lazy-loaded / wt-lazy-failed (shell.html, load). Тест ждёт
  // именно их, а не часы.
  const listeners = new Map();
  const documentStub = {
    readyState: 'complete',
    addEventListener(type, handler) {
      if (typeof handler !== 'function') return;
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
    },
    removeEventListener(type, handler) {
      if (listeners.has(type)) listeners.get(type).delete(handler);
    },
    dispatchEvent(event) {
      const set = listeners.get(event && event.type);
      if (set) for (const handler of Array.from(set)) handler(event);
      return true;
    },
    getElementById: (id) => node(id),
    querySelector(selector) {
      return selector.includes('data-admin-tab="appsettings"') ? fakeNode('button') : null;
    },
    querySelectorAll(selector) {
      const match = /data-wt-lazy="([^"]+)"/.exec(selector);
      if (!match) return [];
      return placeholders.filter((holder) => holder.getAttribute('data-wt-lazy') === match[1]
        && holder.getAttribute('data-wt-lazy-done') !== '1');
    },
    createElement: (tag) => fakeNode(tag),
  };

  const sandbox = {
    console,
    setTimeout, setImmediate, queueMicrotask,
    Promise, Error, Array, Object, String, Math, JSON,
    CustomEvent: function ProbeCustomEvent(type, init) {
      this.type = type;
      this.detail = init && init.detail;
    },
    document: documentStub,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    addEventListener() {},
    removeEventListener() {},
    // Соседние модули собранного core.js: здесь их роль — только заглушки.
    wtApplyAuthUser() {},
    wtSetSessionHandler() {},
    WorkingTestLastTab: { saveAdmin() {} },
    renderAppSettingsIfActive() {},
    canAdmin: () => { world.adminChecks += 1; return true; },
    showError: (message) => world.shown.push(String(message)),
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(lazyLoaderSource(), sandbox, { filename: 'shell.html (__wtLazy)' });
  vm.runInContext(auth, sandbox, { filename: 'core/05-authentication.js' });
  sandbox.window = sandbox;

  // Вход в «Настройки» так, как это делает приложение: сначала открыта вкладка
  // «Админ», затем её подраздел.
  world.openSettings = () => {
    node('tab-admin').classList.add('active');
    sandbox.switchAdminTab('appsettings', null);
  };
  // Человек ушёл с «Настроек», пока группа грузилась.
  world.leaveSettings = () => {
    node('admin-sub-appsettings').classList.remove('active');
    node('tab-admin').classList.remove('active');
  };
  world.state = () => sandbox.__wtLazy.state('games');
  // Загрузку группы мог начать кто-то другой — например кнопка 🎮
  // (shell.html:856). Вход в «Настройки» в это время должен остаться слышимым.
  world.lazyLoad = () => sandbox.__wtLazy.load('games');

  // Ожидание настоящего конца загрузки группы: событие загрузчика, а не срок.
  // Ограничение времени — только предохранитель: если события нет, ожидание
  // падает с текущим состоянием, а не выдаёт успех по часам.
  world.waitSettled = (limitMs = 5000, group = 'games') => new Promise((resolve, reject) => {
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      documentStub.removeEventListener('wt-lazy-loaded', done);
      documentStub.removeEventListener('wt-lazy-failed', done);
    };
    const done = (event) => {
      if (!event.detail || event.detail.group !== group) return;
      cleanup();
      resolve(event.type === 'wt-lazy-loaded' ? 'loaded' : 'failed');
    };
    timer = setTimeout(() => {
      cleanup();
      reject(new Error('группа ' + group + ' не завершила загрузку за ' + limitMs
        + ' мс; состояние: ' + sandbox.__wtLazy.state(group)));
    }, limitMs);
    documentStub.addEventListener('wt-lazy-loaded', done);
    documentStub.addEventListener('wt-lazy-failed', done);
  });

  // Барьер микрозадач сразу после события: обработчик отказа, приложенный к
  // промису загрузки, встаёт в очередь за событием. Это ожидание хода, а не
  // пауза: если обработчика нет, ждать нечего и тест упадёт на проверке.
  world.flush = async () => {
    for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
  };
  return world;
}

// Все проверки ниже ждут настоящий конец загрузки группы: событие загрузчика
// (wt-lazy-loaded / wt-lazy-failed) с предохранителем по времени. Ответ «сети»
// в этих мирах приходит с задержкой 60 мс — больше любого прежнего
// фиксированного тайма успеха, поэтому «просто подождали 40 мс» здесь не
// проходит. Необработанный отказ тест не перехватывает: если обработчика в
// приложении нет, прогон node --test падает сам.
const SLOW = 60;

test('№19: отказ группы «игры» в «Настройках» — без необработанного отказа, одно сообщение, повтор догружает', async () => {
  // Первый файл группы загрузился, второй — нет: проверяем и повтор.
  const world = settingsWorld({ files: 3, plan: ['ok', 'fail'], delayMs: SLOW });
  const first = world.waitSettled();
  world.openSettings();
  assert.equal(world.state(), 'loading', 'открытие «Настроек» поднимает группу «игры»');
  assert.equal(await first, 'failed', 'загрузка закончилась отказом, а не сроком');
  await world.flush();

  assert.equal(world.state(), 'failed', 'загрузчик держит состояние failed — повтор возможен');
  assert.deepEqual(world.shown, ['Настройки игр не загрузились. Откройте раздел ещё раз'],
    'человек видит одно понятное сообщение в открытых «Настройках»');
  assert.equal(world.adminChecks, 0, 'отказ не добавляет проверок прав');
  assert.deepEqual(world.requested, ['./games-0.js', './games-1.js'], 'второй файл не загрузился');

  // Повтор: человек открывает раздел ещё раз — план теперь 'ok' по умолчанию.
  const retry = world.waitSettled();
  world.openSettings();
  assert.equal(await retry, 'loaded', 'повтор догрузил остаток группы');
  await world.flush();
  assert.equal(world.state(), 'loaded', 'повторный вход догружает группу');
  assert.deepEqual(world.requested, ['./games-0.js', './games-1.js', './games-1.js', './games-2.js'],
    'исполненный файл группы повторно не скачивается');
  assert.equal(world.shown.length, 1, 'успешный повтор не добавляет сообщений');

  // Третий вход: группа уже загружена — ни запросов, ни сообщений, ни события.
  world.openSettings();
  await world.flush();
  assert.equal(world.requested.length, 4, 'загруженная группа не запрашивается снова');
  assert.equal(world.shown.length, 1, 'сообщений по-прежнему одно');
});

test('№19: человек ушёл с «Настроек» — отказ обработан, но сообщения на чужом экране нет', async () => {
  const world = settingsWorld({ files: 2, plan: ['fail'], delayMs: SLOW });
  const done = world.waitSettled();
  world.openSettings();
  world.leaveSettings();
  assert.equal(await done, 'failed', 'загрузка закончилась отказом после ухода');
  await world.flush();

  assert.deepEqual(world.shown, [], 'сообщение не показывается на покинутом экране');
  assert.equal(world.state(), 'failed', 'состояние готово к повтору');
});

test('№19: группа «игры» загрузилась — сообщений нет', async () => {
  const world = settingsWorld({ files: 2, plan: ['ok', 'ok'], delayMs: SLOW });
  const done = world.waitSettled();
  world.openSettings();
  assert.equal(await done, 'loaded', 'загрузка закончилась успешно');
  await world.flush();
  assert.equal(world.state(), 'loaded', 'группа загрузилась');
  assert.deepEqual(world.shown, [], 'при успехе человеку ничего не говорят');
  assert.equal(world.adminChecks, 0, 'успешная загрузка прав не трогает');
});

// Загрузчик отдаёт всем пришедшим во время загрузки один и тот же промис.
// Значит, повторный вход до отказа не должен прибавлять второе сообщение:
// отказ один — и сказать о нём надо один раз.
test('№19: два быстрых входа в «Настройки» до отказа — одно сообщение', async () => {
  const world = settingsWorld({ files: 2, plan: ['fail'], delayMs: SLOW });
  const done = world.waitSettled();
  world.openSettings();
  world.openSettings();          // второй вход, пока первая загрузка идёт
  assert.equal(world.state(), 'loading', 'обе загрузки — одна и та же');
  assert.equal(await done, 'failed', 'общая загрузка закончилась отказом');
  await world.flush();

  assert.deepEqual(world.shown, ['Настройки игр не загрузились. Откройте раздел ещё раз'],
    'один отказ — ровно одно сообщение');
  assert.equal(world.state(), 'failed', 'состояние готово к независимому повтору');
});

test('№19: ушёл и вернулся, пока грузится, — одно сообщение', async () => {
  const world = settingsWorld({ files: 2, plan: ['fail'], delayMs: SLOW });
  const done = world.waitSettled();
  world.openSettings();
  world.leaveSettings();         // ушёл на другой экран
  world.openSettings();          // вернулся до отказа
  assert.equal(await done, 'failed', 'загрузка закончилась отказом');
  await world.flush();

  assert.deepEqual(world.shown, ['Настройки игр не загрузились. Откройте раздел ещё раз'],
    'одно сообщение на один отказ, а не по числу входов');
});

test('№19: независимый повтор после отказа снова не загрузился — новое сообщение одно', async () => {
  const world = settingsWorld({ files: 2, plan: ['fail', 'fail'], delayMs: SLOW });
  const first = world.waitSettled();
  world.openSettings();
  assert.equal(await first, 'failed', 'первая загрузка закончилась отказом');
  await world.flush();
  assert.equal(world.shown.length, 1, 'первый отказ — одно сообщение');
  assert.equal(world.state(), 'failed', 'после отказа можно повторить');

  const retry = world.waitSettled();
  world.openSettings();
  assert.equal(await retry, 'failed', 'повтор тоже закончился отказом');
  await world.flush();
  assert.equal(world.state(), 'failed', 'повтор снова не загрузился');
  assert.equal(world.shown.length, 2, 'второй отказ — второе сообщение, по одному на отказ');
});

test('№19: вход в «Настройки» во время чужой загрузки — причина всё равно слышна один раз', async () => {
  const world = settingsWorld({ files: 2, plan: ['fail'], delayMs: SLOW });
  const done = world.waitSettled();
  // Группу уже поднимает кнопка 🎮 (shell.html:856) — свой обработчик у неё есть.
  world.lazyLoad().then(null, () => {});
  world.openSettings();
  assert.equal(await done, 'failed', 'загрузка закончилась отказом');
  await world.flush();

  assert.deepEqual(world.shown, ['Настройки игр не загрузились. Откройте раздел ещё раз'],
    'вход во время чужой загрузки говорит причину один раз');
});
