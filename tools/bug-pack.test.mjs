import test from 'node:test';
import assert from 'node:assert/strict';

import {packTask, packTitle, finishPlan, markReportsFailed, releaseStuckReports, failReportsSql} from './bug-pack.mjs';

// Предохранитель: тесты не должны трогать настоящую службу OpenCode.
process.env.SAMOSVAL_OPENCODE_URL = 'http://127.0.0.1:9';

// Юнит-проверки ручного запуска пачки (решение владельца 04.12.2026).
// Сессии, база и сеть не нужны: проверяются только тексты и правила итога.

const report = (number, message, extra = {}) => ({
  number,
  category: 'bug',
  screen_title: 'Линия',
  author_name: 'Иван',
  author_role: 'worker',
  version: '1.17.49',
  build: 'ad95c09bf588a6a0',
  message,
  expected: '',
  notes: [],
  diagnosis: {},
  tech: {},
  ...extra,
});

test('packTask: все жалобы пачки — одна задача в одном задании', () => {
  const text = packTask([report(4, 'Строка закрывает кнопки'), report(5, 'Не сохраняется смена')], {release: false});
  assert.match(text, /пачку жалоб/i);
  assert.match(text, /В работе 2 — это одна задача/);
  assert.match(text, /Жалоба №4/);
  assert.match(text, /Жалоба №5/);
  assert.match(text, /Строка закрывает кнопки/);
  assert.match(text, /Не сохраняется смена/);
  assert.match(text, /Это одна задача: исправь всё перечисленное/);
});

test('packTask: без галочки публикация прямо запрещена', () => {
  const text = packTask([report(4, 'x')], {release: false});
  assert.match(text, /Публикацию в тестовый канал не выполняй/);
  assert.doesNotMatch(text, /Владелец разрешил сразу выпустить/);
  assert.match(text, /"published":false/);
});

test('packTask: с галочкой — выпуск тестовой версии и подтверждение published:true', () => {
  const text = packTask([report(4, 'x')], {release: true});
  assert.match(text, /Владелец разрешил сразу выпустить исправления в тестовую версию/);
  assert.match(text, /Рабочую \(production\) версию и рабочую базу не трогай/);
  assert.match(text, /Подтверди published:true только если публикация действительно прошла/);
  assert.doesNotMatch(text, /Публикацию в тестовый канал не выполняй/);
  // Пример блока остаётся published:false: true агент ставит только сам,
  // когда публикация действительно прошла.
  assert.match(text, /"published":false/);
});

test('packTask: агент не задаёт вопросов человеку', () => {
  const text = packTask([report(4, 'x')], {release: true});
  assert.match(text, /никогда не задавай вопросов/i);
  assert.match(text, /НУЖНО РЕШЕНИЕ ВЛАДЕЛЬЦА/);
});

test('packTitle: число жалоб и время в подписи', () => {
  const at = new Date('2026-12-04T04:30:00.000Z');
  const title = packTitle(3, at);
  assert.match(title, /^Пачка жалоб: 3 — \d{2}:\d{2}$/);
});

test('finishPlan: без разбивки по жалобам в карточке видно, что статус общий', () => {
  // Пачка №56-61: агент не прислал блок reports, и все шесть жалоб получили
  // общий «выпущено». Теперь в карточке честная пометка, что разбивки не было.
  const plan = finishPlan({published: true}, {release: true, noBreakdown: true});
  assert.equal(plan.status, 'released');
  assert.match(plan.note, /статус по жалобе агент не указал/);
  // Одиночная жалоба — разбивка не нужна, пометки нет.
  const single = finishPlan({published: true}, {release: true, noBreakdown: false});
  assert.doesNotMatch(single.note, /не указал/);
});

test('finishPlan: без выпуска — готово и ждёт решения владельца', () => {
  assert.deepEqual(finishPlan({summary: 'готово'}, {release: false}), {
    status: 'ready', workState: 'done', note: 'исправление готово, ждёт решения владельца', published: false,
  });
});

test('finishPlan: с выпуском и подтверждением — released', () => {
  assert.deepEqual(finishPlan({published: true}, {release: true}), {
    status: 'released', workState: 'done', note: 'выпущено в тестовую версию', published: true,
  });
});

test('finishPlan: выпуск не подтверждён — работа готова, но не выпущена', () => {
  const plan = finishPlan({published: false}, {release: true});
  assert.equal(plan.status, 'ready');
  assert.equal(plan.published, false);
  assert.match(plan.note, /выпуск не подтверждён/);
});

test('finishPlan: published без галочки не делает жалобу выпущенной', () => {
  // Агент мог опубликовать самовольно — это не решение владельца: жалоба
  // остаётся «ждёт решения», а не закрывается молча.
  const plan = finishPlan({published: true}, {release: false});
  assert.equal(plan.status, 'ready');
  assert.equal(plan.published, false);
});

// Жалоба №11 (04.12.2026): владелец нажимал «Выпустить», а публиковать было
// некому — запросы выпуска исполняла служба с выключенным таймером. Теперь их
// берёт работающая служба пачек: без заявки она смотрит запрос выпуска.
import {publishRequestDue, publishTitle, runPass, adoptLaunched} from './bug-pack.mjs';

function packPool({run = null, publish = null, paused = false, lease = null, reports = []} = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, params = []) {
      calls.push({sql, params});
      if (sql.includes('FROM bug_runs')) return {rows: run ? [run] : [], rowCount: run ? 1 : 0};
      if (sql.includes('FROM bug_reports b') && sql.includes('report_id=ANY')) {
        return {rows: reports, rowCount: reports.length};
      }
      // Уборка зависших (1.17.89): выборка строк «в работе, но работа
      // провалилась». Тест подаёт их через тот же параметр reports.
      if (sql.includes('FROM bug_reports') && sql.includes("work_state='failed'")) {
        return {rows: reports, rowCount: reports.length};
      }
      if (sql.includes('FROM bug_service_state')) return {rows: [{paused, note: null}], rowCount: 1};
      if (sql.includes('FROM bug_task_lease')) return {rows: lease ? [lease] : [], rowCount: lease ? 1 : 0};
      // Владелец слота выпуска читается по report_id=$2 (жалобы №80–82).
      if (sql.includes('FROM bug_reports b') && sql.includes('report_id=$2')) {
        return {rows: publish ? [publish] : [], rowCount: publish ? 1 : 0};
      }
      if (sql.includes("(b.decision->'publish'->>'requested')='true'")) {
        return {rows: publish ? [publish] : [], rowCount: publish ? 1 : 0};
      }
      return {rows: [], rowCount: 0};
    },
  };
}

const releaseRequest = (extra = {}) => ({
  report_id: 'bug_' + 'a'.repeat(32),
  number: 11,
  status: 'released',
  work_state: 'idle',
  decision: {publish: {requested: true, done: false, state: 'requested'}},
  ...extra,
});

test('запрос выпуска: нажатие «Выпустить» без публикации — ждёт исполнения', () => {
  assert.equal(publishRequestDue(releaseRequest()), true);
  assert.equal(publishRequestDue(releaseRequest({decision: {publish: {requested: true, done: false, state: 'building'}}})), true);
});

test('запрос выпуска: выпущенное и упавшее служба сама не берёт', () => {
  assert.equal(publishRequestDue(releaseRequest({decision: {publish: {requested: true, done: true}}})), false);
  assert.equal(publishRequestDue(releaseRequest({decision: {publish: {requested: true, done: false, state: 'failed'}}})), false);
  assert.equal(publishRequestDue(releaseRequest({decision: {}})), false);
  assert.equal(publishRequestDue(null), false);
});

test('без пачки служба берёт запрос выпуска, а не простаивает', async () => {
  const pool = packPool({publish: releaseRequest()});
  const result = await runPass(pool, 'ws', {dry: true});
  assert.equal(result.state, 'would-start-publish', 'нажатие «Выпустить» должно запускать публикацию');
});

test('без пачки и без запроса выпуска — честный простой', async () => {
  const result = await runPass(packPool(), 'ws', {dry: true});
  assert.equal(result.state, 'idle');
});

test('служба на паузе: запрос выпуска ждёт, сессия не поднимается', async () => {
  const pool = packPool({publish: releaseRequest(), paused: true});
  const result = await runPass(pool, 'ws', {dry: true});
  assert.equal(result.state, 'paused');
});

test('слот занят другой работой: выпуск ждёт следующего тика', async () => {
  const pool = packPool({
    publish: releaseRequest(),
    lease: {workspace_id: 'ws', kind: 'pack', report_ids: ['r1'], state: 'running', session_id: 'ses1', fencing_token: 3},
  });
  const result = await runPass(pool, 'ws', {dry: true});
  assert.equal(result.state, 'busy');
});

test('сессия выпуска уже идёт — вторую не поднимаем', async () => {
  const pool = packPool({publish: releaseRequest({work_state: 'running', work_session_id: 'ses_pub'})});
  const result = await runPass(pool, 'ws', {dry: true});
  assert.notEqual(result.state, 'would-start-publish', 'повторная сессия выпуска не нужна');
});

// Жалобы №80–82 (06.12.2026): выпуск по №82 держал слот 3 часа. Проход брал
// самый старый запрос выпуска (№81), видел занятый слот и ждал вечно, а слот
// держал выпуск по №82. Теперь при занятом слоте выпуска опрашивается именно
// его владелец, а застой закрывается провалом с причиной.
import {publishStale, PUBLISH_STALE_MS, runPublishPass} from './bug-pack.mjs';

function publishPool({lease = null, holder = null, publish = null} = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, params = []) {
      calls.push({sql, params});
      if (sql.includes('FROM bug_task_lease')) return {rows: lease ? [lease] : [], rowCount: lease ? 1 : 0};
      if (sql.includes('FROM bug_reports b') && sql.includes('report_id=$2')) {
        return {rows: holder ? [holder] : [], rowCount: holder ? 1 : 0};
      }
      if (sql.includes("(b.decision->'publish'->>'requested')='true'")) {
        return {rows: publish ? [publish] : [], rowCount: publish ? 1 : 0};
      }
      return {rows: [], rowCount: 0};
    },
  };
}

const publishLease = (reportId) => ({
  workspace_id: 'ws', task_key: 'publish:' + reportId, kind: 'publish', report_ids: [reportId],
  state: 'running', session_id: 'ses_pub', fencing_token: 7,
});

test('зависший выпуск: слот держит №82, проход опрашивает его, а не чужой запрос', async () => {
  const holder = releaseRequest({report_id: 'bug_' + 'b'.repeat(32), number: 82,
    work_state: 'running', work_session_id: 'ses_pub',
    decision: {publish: {requested: true, done: false, state: 'building', at: new Date().toISOString()}}});
  const pool = publishPool({lease: publishLease(holder.report_id), holder, publish: releaseRequest()});
  const result = await runPublishPass(pool, 'ws', {dry: true});
  const holderQuery = pool.calls.find(call => call.sql.includes('report_id=$2'));
  assert.ok(holderQuery, 'владелец слота прочитан');
  assert.equal(holderQuery.params[1], holder.report_id, 'опрашивается именно жалоба из слота');
  assert.notEqual(result.state, 'idle', 'проход не простаивает, пока слот занят выпуском');
});

test('застойный выпуск закрывается провалом с причиной и слот освобождается', async () => {
  const at = new Date(Date.now() - PUBLISH_STALE_MS - 60000).toISOString();
  const holder = releaseRequest({report_id: 'bug_' + 'c'.repeat(32), number: 82,
    work_state: 'running', work_session_id: 'ses_pub',
    decision: {publish: {requested: true, done: false, state: 'building', at}}});
  const pool = publishPool({lease: publishLease(holder.report_id), holder});
  const result = await runPublishPass(pool, 'ws', {dry: true});
  assert.equal(result.state, 'would-fail-stale');
  assert.equal(publishStale(holder), true);
});

test('publishStale: свежий запрос не трогаем, старый — закрываем', () => {
  const fresh = releaseRequest({decision: {publish: {requested: true, done: false, state: 'building', at: new Date().toISOString()}}});
  const old = releaseRequest({decision: {publish: {requested: true, done: false, state: 'building',
    at: new Date(Date.now() - PUBLISH_STALE_MS - 1000).toISOString()}}});
  assert.equal(publishStale(fresh), false);
  assert.equal(publishStale(old), true);
  assert.equal(publishStale(releaseRequest()), false, 'без времени запроса не гадаем');
});

test('publishTitle: номер жалобы и время в подписи', () => {
  const title = publishTitle(11, new Date('2026-12-04T10:05:00+03:00'));
  assert.match(title, /№11/);
  assert.match(title, /10:05/);
});

// Жалоба №15 (04.12.2026): один чат «Жалобы самосвалы» на все пачки и выпуски.
import {BUG_CHAT_TITLE, ensureWorkSession, answerFromSince, hasFresh, notifyPackResult} from './bug-pack.mjs';

test('один чат: сохранённая сессия переиспользуется, новая не создаётся', async () => {
  const pool = {query: async () => ({rows: [{work_session_id: 'ses_shared'}], rowCount: 1})};
  const calls = [];
  const api = async (method, pathname) => { calls.push([method, pathname]); return {data: {id: 'ses_shared'}}; };
  let created = 0;
  const id = await ensureWorkSession(pool, 'ws', {api, create: async () => { created += 1; return 'ses_new'; }});
  assert.equal(id, 'ses_shared');
  assert.equal(created, 0, 'второй чат не создаётся');
  assert.deepEqual(calls, [['GET', '/api/session/ses_shared']]);
});

test('один чат: удалённая сессия заменяется новым чатом с тем же именем', async () => {
  const writes = [];
  const pool = {
    query: async (sql, params = []) => {
      if (sql.includes('SELECT work_session_id')) return {rows: [{work_session_id: 'ses_gone'}], rowCount: 1};
      if (sql.includes('INSERT INTO bug_service_state')) { writes.push(params); return {rows: [], rowCount: 1}; }
      return {rows: [], rowCount: 0};
    },
  };
  const api = async () => { throw new Error('OpenCode GET /api/session/ses_gone: HTTP 404 — not found'); };
  let title = '';
  const id = await ensureWorkSession(pool, 'ws', {api, create: async value => { title = value; return 'ses_new'; }});
  assert.equal(id, 'ses_new');
  assert.equal(title, BUG_CHAT_TITLE);
  assert.equal(BUG_CHAT_TITLE, 'Жалобы самосвалы');
  assert.equal(writes[0][1], 'ses_new', 'новый чат запомнен');
});

test('общий чат: прошлый ответ не считается итогом нового задания', () => {
  const messages = [
    {type: 'assistant', time: {created: 100}, content: [{type: 'text', text: 'старый итог'}]},
    {type: 'user', time: {created: 200}, content: [{type: 'text', text: 'новое задание'}]},
  ];
  assert.equal(hasFresh(messages, 150), true);
  assert.equal(hasFresh(messages, 250), false, 'пока нового ответа нет — ждём');
  assert.equal(answerFromSince(messages, 150), '', 'старый ответ не выдаётся за новый');
  const fresh = messages.concat([{type: 'assistant', time: {created: 300}, content: [{type: 'text', text: 'новый итог'}]}]);
  assert.equal(answerFromSince(fresh, 150), 'новый итог');
});

test('push о версии: выпущено — версия в заголовке; готово — просьба подтвердить', async () => {
  const calls = [];
  const pool = {query: async (sql, params = []) => { calls.push(params); return {rows: [{event_key: params[1]}], rowCount: 1}; }};
  await notifyPackResult(pool, 'ws', {eventKey: 'pack:r1', published: true, version: '1.17.54', count: 7});
  assert.equal(calls[0][2], 'Версия 1.17.54 выпущена');
  assert.match(calls[0][3], /Жалоб: 7/);
  assert.match(calls[0][3], /уже в тестовой версии/);
  await notifyPackResult(pool, 'ws', {eventKey: 'pack:r2', published: false, version: '1.17.54', count: 2});
  assert.equal(calls[1][2], 'Версия 1.17.54 ждёт вашего подтверждения');
  assert.match(calls[1][3], /нажмите «Выпустить»/);
});

// Жалобы №20–22 (04.12.2026): владелец нажал «Выпустить», а следом «Запустить»
// для других проверенных жалоб. Заявка пачки видела занятый выпуском слот и
// возвращала busy, поэтому результат выпуска никто не забирал: слот оставался
// занятым, а жалобы висели «выпускается» и «ждут выпуска».
test('выпуск, занявший слот, доводится раньше очереди пачки', async () => {
  const pool = packPool({
    run: {run_id: 'run_q', status: 'queued', report_ids: ['r1'], release_after: true},
    reports: [{report_id: 'r1', status: 'checked'}],
    publish: releaseRequest({work_state: 'running', work_session_id: 'ses_pub'}),
    lease: {
      workspace_id: 'ws', kind: 'publish', report_ids: ['r_pub'], state: 'running',
      session_id: 'ses_pub', fencing_token: 7,
    },
  });
  const result = await runPass(pool, 'ws', {dry: true});
  assert.notEqual(result.state, 'busy', 'занятый выпуском слот не должен прятать его итог');
  assert.equal(result.reportId, 'bug_' + 'a'.repeat(32), 'проход занялся именно выпуском');
});

test('чужая работа по-прежнему держит очередь пачки', async () => {
  const pool = packPool({
    run: {run_id: 'run_q', status: 'queued', report_ids: ['r1'], release_after: true},
    reports: [{report_id: 'r1', status: 'checked'}],
    lease: {
      workspace_id: 'ws', kind: 'pack', report_ids: ['r1'], state: 'running',
      session_id: 'ses_pack', fencing_token: 3,
    },
  });
  const result = await runPass(pool, 'ws', {dry: true});
  assert.equal(result.state, 'busy');
  assert.equal(result.runId, 'run_q');
});

// Жалоба №30–31 (04.12.2026): служба закрыла заявку по жалобе №29 в середине
// работы — приняла мой же текст «Теперь тесты на сводку…» за итог, потому что
// у переиспользуемого чата `outcome` остаётся от прошлого запуска. Итогом
// считается только ответ, который заканчивается итоговым JSON-блоком.
import {isFinalAnswer, runStale, newestMessageAt, finalGraceOver, FINAL_GRACE_MS, sessionGone} from './bug-pack.mjs';

test('isFinalAnswer: текст середины работы — не итог', () => {
  assert.equal(isFinalAnswer('Теперь тесты на сводку и категорию плана:'), false);
  assert.equal(isFinalAnswer('Сейчас поправлю CSS и прогоню тесты.'), false);
  assert.equal(isFinalAnswer(''), false);
});

test('isFinalAnswer: итоговый блок в конце ответа — итог', () => {
  const answer = 'Готово.\n```json\n{"summary":"исправлено","files":[],"tests":[],"published":false}\n```';
  assert.equal(isFinalAnswer(answer), true);
});

test('isFinalAnswer: JSON в середине, а после него текст — ещё не итог', () => {
  const text = '```json\n{"summary":"черновик"}\n```\nДальше проверю сборку и напишу итог.';
  assert.equal(isFinalAnswer(text), false);
});

test('isFinalAnswer: голый JSON в самом конце тоже принимается', () => {
  assert.equal(isFinalAnswer('Итог: {"summary":"готово","files":[]}'), true);
});

test('runStale: старая заявка без итога закрывается, свежая ждёт', () => {
  const created = '2026-12-04T10:00:00.000Z';
  const sixHours = 6 * 60 * 60 * 1000;
  assert.equal(runStale({created_at: created}, Date.parse(created) + 60 * 1000), false);
  assert.equal(runStale({created_at: created}, Date.parse(created) + sixHours + 60 * 1000), true);
  assert.equal(runStale({}, Date.now()), false, 'без даты не гадаем');
});

// ───────────────────── схема «Жалобы 2.0» (05.12.2026) ─────────────────────
import {packTask2, reportAddress, parseReportStatuses} from './bug-pack.mjs';

const appMap = {
  elements: [
    {id: 'bug-admin-card', name: 'Карточка жалобы', screens: ['admin'],
      files: ['working-test/source/features/bug-report-admin.js'],
      note: 'Карточка жалобы. Тест: tests/global/bug-admin-layout-browser.py'},
    {id: 'bug-admin-filters', name: 'Фильтры жалоб', screens: ['admin'],
      files: ['working-test/source/features/bug-report-admin.js'],
      note: 'Фильтры. Тест: tests/global/bug-admin-filter-compact-browser.py'},
  ],
};

test('packTask2: адреса из карты, параллельный поиск причин, статус по каждой жалобе', () => {
  const text = packTask2([
    report(4, 'Карточка жалобы съезжает', {screen: 'admin', diagnosis: {understanding: {element: 'bug-admin-card'}}}),
    report(5, 'Фильтры не запоминаются', {screen: 'admin'}),
  ], {release: true, cap: 2, map: appMap});
  assert.match(text, /Жалобы 2\.0/);
  assert.match(text, /Жалоба №4 \(экран «Линия»\)/);
  assert.match(text, /bug-report-admin\.js/);
  assert.match(text, /одновременно не больше 2 субагентов/);
  assert.match(text, /ВНУТРИ этого чата, без sessionID/, 'субагенты — дети своей сессии');
  assert.match(text, /Постоянные чаты разбора.*авторазбор из приложения/, 'чужие чаты не трогать');
  assert.doesNotMatch(text, /sessionID: ses_/, 'sessionID постоянных чатов не передаётся');
  assert.match(text, /Новых чатов не создавай/);
  assert.match(text, /Субагент НИЧЕГО не меняет/);
  assert.match(text, /"reports"/);
  assert.match(text, /node tools\/bug-release\.mjs/);
  assert.match(text, /status="failed"/);
});

test('packTask2: без галочки выпуска публикация запрещена', () => {
  const text = packTask2([report(4, 'x')], {release: false, map: null});
  assert.match(text, /Публикацию в тестовый канал не выполняй/);
  assert.doesNotMatch(text, /node tools\/bug-release\.mjs/);
});

test('packTask2: карты нет — адрес честно отсутствует, задание всё равно строится', () => {
  const text = packTask2([report(7, 'сломано')], {map: null});
  assert.match(text, /адрес не найден в карте/);
});

test('reportAddress: прицел важнее экрана, тест берётся из подсказки', () => {
  const address = reportAddress(
    report(4, 'x', {screen: 'admin', diagnosis: {understanding: {element: 'bug-admin-filters'}}}),
    appMap,
  );
  assert.match(address, /Фильтры жалоб/);
  assert.match(address, /bug-admin-filter-compact-browser\.py/);
  assert.doesNotMatch(address, /Карточка жалобы/);
});

// Регрессия: раньше без прицела брались первые элементы экрана, и любая
// жалоба получала один и тот же адрес («Счётчик «Люди онлайн»»). Неверная
// подсказка хуже её отсутствия: агент шёл в чужой файл.
test('reportAddress: без прицела общие слова экрана адреса не дают', () => {
  assert.equal(reportAddress(report(9, 'Что-то не так, надо исправить', {screen: 'admin'}), appMap), null);
});

test('reportAddress: без прицела адрес находится по словам самой жалобы', () => {
  const address = reportAddress(
    report(9, 'Карточка жалобы съезжает, тест не проходит', {screen: 'admin'}),
    appMap,
  );
  // Первым идёт элемент, с которым совпало больше слов.
  assert.match(address, /Карточка жалобы/);
  assert.ok(address.indexOf('Карточка жалобы') < address.indexOf('Фильтры жалоб') || !address.includes('Фильтры жалоб'));
});

test('reportAddress: два равных места показываются как возможные', () => {
  const map = {elements: [
    {id: 'queue-button', name: 'Кнопка очереди', screens: ['admin'], files: ['a.js'], note: 'Очередь пачек запуск'},
    {id: 'queue-status', name: 'Статус очереди', screens: ['admin'], files: ['b.js'], note: 'Очередь пачек запуск'},
  ]};
  const address = reportAddress(report(9, 'Очередь пачек и запуск', {screen: 'admin'}), map);
  assert.match(address, /возможные места/);
  assert.match(address, /Кнопка очереди/);
  assert.match(address, /Статус очереди/);
});

test('идущая заявка без живых жалоб снимается, а не блокирует очередь', async () => {
  // 05.12.2026: удалили единственную жалобу идущей заявки, и она осталась
  // running до 6-часового предела. Все новые запуски из админки уходили
  // «в очередь» при пустой работе.
  const run = {
    run_id: 'run_ghost', status: 'running', session_id: 'ses_ghost', lease_token: 19,
    report_ids: ['bug_gone'], created_at: '2026-12-05T07:04:51Z', session_mark: 1,
  };
  const pool = packPool({run, reports: []});
  const result = await runPass(pool, 'ws', {dry: true});
  assert.equal(result.state, 'would-cancel');
});

test('идущая заявка, все жалобы которой сняты владельцем, тоже снимается', async () => {
  const run = {
    run_id: 'run_stopped', status: 'running', session_id: 'ses_stopped', lease_token: 20,
    report_ids: ['bug_stop'], created_at: '2026-12-05T07:04:51Z', session_mark: 1,
  };
  const pool = packPool({
    run,
    reports: [{report_id: 'bug_stop', number: 54, work_state: 'stopping', message: 'x'}],
  });
  const result = await runPass(pool, 'ws', {dry: true});
  assert.equal(result.state, 'would-cancel');
});

test('идущая заявка с живой жалобой не снимается, даже если часть снята', async () => {
  const run = {
    run_id: 'run_mixed', status: 'running', session_id: 'ses_mixed', lease_token: 21,
    report_ids: ['bug_stop', 'bug_live'], created_at: '2026-12-05T07:04:51Z', session_mark: 1,
  };
  const pool = packPool({
    run,
    reports: [
      {report_id: 'bug_stop', number: 54, work_state: 'stopping', message: 'x'},
      {report_id: 'bug_live', number: 55, work_state: 'running', message: 'y'},
    ],
  });
  // До сессии дело дойдёт только если заявка не снята: в dry это не сетевое
  // состояние, а проверка ветки — sessionState в dry всё равно вызывается,
  // поэтому здесь достаточно убедиться, что ветка снятия не сработала.
  const result = await runPass(pool, 'ws', {dry: true}).catch(error => ({state: 'error', error}));
  assert.notEqual(result.state, 'would-cancel');
});

test('снятая заявка: сессия прерывается, слот закрывается, жалобы становятся idle', async () => {
  const run = {
    run_id: 'run_ghost2', status: 'running', session_id: 'ses_ghost2', lease_token: 22,
    report_ids: ['bug_stop'], created_at: '2026-12-05T07:04:51Z', session_mark: 1,
  };
  const pool = packPool({
    run,
    reports: [{report_id: 'bug_stop', number: 54, work_state: 'stopping', message: 'x'}],
  });
  const apiCalls = [];
  const api = async (method, path) => { apiCalls.push(method + ' ' + path); return {}; };
  const result = await runPass(pool, 'ws', {api});
  assert.equal(result.state, 'cancelled');
  assert.ok(apiCalls.some(call => call.includes('/interrupt')), 'сессия должна быть прервана');
  assert.ok(pool.calls.some(call => call.sql.includes('UPDATE bug_runs') && call.params.includes('cancelled')), 'заявка снимается');
  assert.ok(pool.calls.some(call => call.sql.includes("work_state='idle'")), 'снятая жалоба не остаётся stopping');
  assert.ok(pool.calls.some(call => call.sql.includes('UPDATE bug_task_lease')), 'слот освобождается');
});

test('замолчавшая сессия без итогового блока: закрываем заявку через 3 минуты, а не 6 часов', () => {
  // 05.12.2026: пачка №56-61 отработала в 11:02, а заявка закрылась в 11:17 —
  // служба не видела итог. Даже когда итога нет вовсе, ждать шесть часов
  // нельзя: заявка держит очередь, и следующие пачки не запускаются.
  const now = Date.parse('2026-12-05T08:20:00Z');
  const fresh = [{type: 'assistant', time: {created: now - 30 * 1000}, content: []}];
  const stale = [{type: 'assistant', time: {created: now - 4 * 60 * 1000}, content: []}];
  assert.equal(finalGraceOver(fresh, now), false, 'агент только что ответил — ждём');
  assert.equal(finalGraceOver(stale, now), true, 'сессия замолчала — пора закрывать');
  assert.equal(finalGraceOver([], now), false, 'без сообщений время неизвестно — ждём');
  assert.equal(FINAL_GRACE_MS, 3 * 60 * 1000);
  assert.equal(newestMessageAt(fresh), now - 30 * 1000);
});

test('сессия удалена: заявка закрывается, а не висит до утра', () => {
  assert.equal(sessionGone(new Error('OpenCode GET /api/session/ses_1: HTTP 404 — NotFound')), true);
  assert.equal(sessionGone(new Error('OpenCode GET /api/session/ses_1: HTTP 500 — boom')), false);
  assert.equal(sessionGone(new Error('fetch failed')), false);
});

test('parseReportStatuses: номера и статусы из итогового блока', () => {
  const map = parseReportStatuses({reports: [
    {number: 4, status: 'fixed'}, {number: 5, status: 'failed', note: 'тест красный'},
    {number: '6', status: 'непонятно'}, {number: 'x'},
  ]});
  assert.equal(map.get(4).status, 'fixed');
  assert.equal(map.get(5).status, 'failed');
  assert.equal(map.get(5).note, 'тест красный');
  assert.equal(map.get(6).status, 'fixed', 'неизвестный статус считается исправленным');
  assert.equal(map.has('x'), false);
});

test('parseReportStatuses: блока нет — пустая карта, итог общий как в 1.0', () => {
  assert.equal(parseReportStatuses({summary: 'готово'}).size, 0);
  assert.equal(parseReportStatuses(null).size, 0);
});

test('finishPlan: не исправленная жалоба не получает «готово»', () => {
  const failed = finishPlan({published: true}, {release: true, row: {status: 'failed', note: 'тест красный'}});
  assert.equal(failed.workState, 'failed');
  assert.equal(failed.published, false);
  assert.match(failed.note, /не исправлено: тест красный/);
  const skipped = finishPlan({published: true}, {release: true, row: {status: 'skipped'}});
  assert.equal(skipped.workState, 'idle');
  assert.match(skipped.note, /не бралась/);
  const fixed = finishPlan({published: true}, {release: true, row: {status: 'fixed'}});
  assert.equal(fixed.status, 'released');
});

// ─────────────── пачка 2.0: адреса, статусы по жалобам ───────────────

test('packTask2: у каждой жалобы адрес из карты и параллельный поиск причин', () => {
  const map = {elements: [{
    id: 'bug-admin-card', name: 'Карточка жалобы', screens: ['admin'],
    files: ['working-test/source/features/bug-report-admin.js'],
    note: 'Карточка жалобы. Тест: tests/global/bug-admin-layout-browser.py',
  }]};
  const text = packTask2([report(7, 'Карточка съезжает', {screen: 'admin', diagnosis: {understanding: {element: 'bug-admin-card'}}})],
    {release: true, cap: 2, map});
  assert.match(text, /Жалобы 2\.0/);
  assert.match(text, /Карточка жалобы/);
  assert.match(text, /bug-report-admin\.js/);
  assert.match(text, /bug-admin-layout-browser\.py/);
  assert.match(text, /одновременно не больше 2 субагентов/);
  assert.match(text, /ВНУТРИ этого чата, без sessionID/);
  assert.match(text, /Файлы правит только ты/);
  assert.match(text, /"reports"/);
  assert.match(text, /node tools\/bug-release\.mjs/);
});

// Ответ на вопрос владельца 05.12.2026: «разбор идёт заранее, а при запуске
// сразу правки». Если разбор уже готов и код с тех пор не менялся — шаг поиска
// причин пропускается, пачка начинает с правки.
test('packTask2: готовый разбор — сразу правки, без повторного поиска', () => {
  const sha = 'abc123';
  const text = packTask2([
    report(7, 'Карточка съезжает', {
      screen: 'admin',
      diagnosis: {understanding: {element: 'bug-admin-card'}},
      analysis: {cause: 'нет обработчика', plan: 'добавить обработчик', sha},
    }),
  ], {release: true, cap: 3, map: appMap, sha});
  assert.match(text, /ПРАВКИ СРАЗУ — №7/);
  assert.match(text, /разбор кода уже сделан в фоне/i);
  assert.doesNotMatch(text, /ПОИСК ПРИЧИН — параллельно/, 'готовый разбор не ищем заново');
});

// 05.12.2026: разбор без отпечатков файлов и другой HEAD — это не «искать
// заново», а «проверь место»: причина уже есть, полный поиск только если она
// не подтвердилась.
test('packTask2: разбор устарел — сначала проверь место, полный поиск не нужен', () => {
  const text = packTask2([
    report(7, 'Карточка съезжает', {
      screen: 'admin',
      analysis: {cause: 'нет обработчика', plan: 'добавить', sha: 'old111'},
    }),
  ], {release: true, cap: 3, map: appMap, sha: 'new222'});
  assert.match(text, /ПРОВЕРЬ МЕСТО — №7/);
  assert.doesNotMatch(text, /ПОИСК ПРИЧИН — параллельно/);
  assert.doesNotMatch(text, /ПРАВКИ СРАЗУ/);
});

test('packTask2: без галочки выпуска публикация запрещена', () => {
  const text = packTask2([report(7, 'x')], {release: false});
  assert.match(text, /Публикацию в тестовый канал не выполняй/);
});

test('packTask2: карты нет — задание не падает и говорит искать по тексту', () => {
  const text = packTask2([report(7, 'x')], {map: null});
  assert.match(text, /адрес не найден в карте/);
});

test('parseReportStatuses: номера жалоб и их статусы из итога', () => {
  const map = parseReportStatuses({reports: [
    {number: 4, status: 'fixed'}, {number: 5, status: 'failed', note: 'тест красный'},
    {number: 'x', status: 'fixed'}, {number: 6, status: 'непонятно'},
  ]});
  assert.equal(map.get(4).status, 'fixed');
  assert.equal(map.get(5).status, 'failed');
  assert.equal(map.get(5).note, 'тест красный');
  assert.equal(map.get(6).status, 'fixed');
  assert.equal(map.size, 3);
});

test('parseReportStatuses: нет блока — пусто, итог общий как в 1.0', () => {
  assert.equal(parseReportStatuses({summary: 'готово'}).size, 0);
  assert.equal(parseReportStatuses(null).size, 0);
});

test('finishPlan: не исправленная жалоба не получает «готово»', () => {
  const failed = finishPlan({published: true}, {release: true, row: {status: 'failed', note: 'тест красный'}});
  assert.equal(failed.status, 'checked');
  assert.equal(failed.workState, 'failed');
  assert.equal(failed.published, false);
  assert.match(failed.note, /не исправлено: тест красный/);
  const skipped = finishPlan({}, {row: {status: 'skipped'}});
  assert.equal(skipped.workState, 'idle');
  const fixed = finishPlan({published: true}, {release: true, row: {status: 'fixed'}});
  assert.equal(fixed.status, 'released');
});

// ─────────────── автозапуск понятых жалоб (Жалобы 2.0) ───────────────
import {maybeAutoStart, runAnalysisPass, readFileHashes, refreshStaleAnalyses, finishAnalysis, ANALYSIS_REFRESH_MAX} from './bug-pack.mjs';

function autoPool({paused = false, mode = '2.0', autoStart = 5, ready = 5, active = null, inserted = [], analysis = true, release = false} = {}) {
  const calls = [];
  const pool = {
    async query(sql, params = []) {
      const text = String(sql);
      calls.push({sql: text, params});
      if (text.includes('FROM bug_service_state')) {
        return {rows: [{paused, paused_at: null, paused_by: null, note: null,
          bug_mode: mode, agent_cap: 3, auto_start: autoStart, auto_analysis: analysis,
          auto_release: release}]};
      }
      if (text.includes('FROM bug_runs')) return {rows: active ? [active] : []};
      if (text.includes('count(*)::int AS n')) return {rows: [{n: ready}]};
      if (text.includes('SELECT report_id')) return {rows: Array.from({length: Math.min(ready, 5)}, (_, i) => ({report_id: 'r' + i}))};
      if (text.includes('INSERT INTO bug_runs')) { inserted.push(params); return {rows: [], rowCount: 1}; }
      return {rows: []};
    },
  };
  return {pool, calls, inserted};
}

// Жалоба №75 (06.12.2026): выпуск берётся из постоянной настройки службы.
// Выключена — автозаявка ждёт подтверждения владельца; включена — выпускает
// после зелёных проверок, как и ручной запуск.
test('автозапуск: настройка выпуска выключена — создаёт заявку без выпуска', async () => {
  const {pool, inserted} = autoPool({ready: 5, release: false});
  const result = await maybeAutoStart(pool, 'ws');
  assert.equal(result.state, 'started');
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0][2], 'service', 'заявка от имени службы');
  assert.equal(inserted[0][3], false, 'автозаявка без выпуска');
  assert.deepEqual(JSON.parse(inserted[0][4]), ['r0', 'r1', 'r2', 'r3', 'r4']);
});

test('автозапуск: настройка выпуска включена — автозаявка выпускает', async () => {
  const {pool, inserted} = autoPool({ready: 5, release: true});
  const result = await maybeAutoStart(pool, 'ws');
  assert.equal(result.state, 'started');
  assert.equal(inserted[0][3], true, 'автозаявка наследует постоянную настройку');
});

test('автозапуск: порог не достигнут — ждёт', async () => {
  const {pool, inserted} = autoPool({ready: 3});
  const result = await maybeAutoStart(pool, 'ws');
  assert.equal(result.state, 'waiting');
  assert.equal(inserted.length, 0);
});

test('автозапуск: выключен в 1.0, при паузе и при нулевом пороге', async () => {
  assert.equal((await maybeAutoStart(autoPool({mode: '1.0'}).pool, 'ws')).state, 'off');
  assert.equal((await maybeAutoStart(autoPool({paused: true}).pool, 'ws')).state, 'paused');
  assert.equal((await maybeAutoStart(autoPool({autoStart: 0}).pool, 'ws')).state, 'off');
});

test('автозапуск: активная заявка — вторую не создаёт', async () => {
  const {pool, inserted} = autoPool({ready: 9, active: {run_id: 'run_1', status: 'running'}});
  const result = await maybeAutoStart(pool, 'ws');
  assert.equal(result.state, 'busy');
  assert.equal(inserted.length, 0);
});

test('автозапуск: dry ничего не вставляет', async () => {
  const {pool, inserted} = autoPool({ready: 5});
  const result = await maybeAutoStart(pool, 'ws', {dry: true});
  assert.equal(result.state, 'would-start');
  assert.equal(inserted.length, 0);
});

// ─────────────── фоновый разбор жалоб (05.12.2026) ───────────────

test('разбор: нулевой порог и выключенная галочка останавливают разбор', async () => {
  assert.equal((await runAnalysisPass(autoPool({analysis: false}).pool, 'ws')).state, 'off');
  assert.equal((await runAnalysisPass(autoPool({paused: true}).pool, 'ws')).state, 'paused');
});

test('разбор: заявка в очереди — новые разборы не начинаются', async () => {
  const {pool, calls} = autoPool({ready: 2, active: {run_id: 'run_q', status: 'queued'}});
  const result = await runAnalysisPass(pool, 'ws');
  assert.equal(result.state, 'busy');
  assert.equal(calls.some(call => call.sql.includes('FROM bug_reports b')), false,
    'пока заявка ждёт запуска, сессии разбора не поднимаются');
});

// 05.12.2026: проверка «что было бы» (dry) оставляла жалобу в состоянии
// «разбор идёт» без сессии — карточка врала, что разбор запущен, и так висело
// до 20-минутного срока. Сухой прогон обязан быть только чтением.
test('разбор: сухой прогон ничего не пишет в базу', async () => {
  const calls = [];
  const pending = {
    report_id: 'bug_68', number: 68, category: 'bug', author_name: 'Илья', author_role: 'admin',
    screen: 'admin', screen_title: 'Админ', message: 'текст', expected: null, notes: [],
    tech: {}, version: '1.17.76', build: 'b', diagnosis: null,
    analysis_state: null, analysis: null, analysis_started_at: null, analysis_tries: 0,
    analysis_session_id: null,
  };
  const pool = {
    async query(sql, params = []) {
      const text = String(sql);
      calls.push({sql: text, params});
      if (text.includes('FROM bug_service_state')) {
        return {rows: [{paused: false, paused_at: null, paused_by: null, note: null,
          bug_mode: '2.0', agent_cap: 5, auto_start: 0, auto_analysis: true}]};
      }
      if (text.includes('FROM bug_runs')) return {rows: []};
      if (text.includes('FROM bug_reports b')) return {rows: [pending]};
      return {rows: [], rowCount: 0};
    },
  };
  const result = await runAnalysisPass(pool, 'ws', {dry: true});
  assert.equal(result.state, 'worked');
  assert.equal(result.started, 1);
  assert.equal(calls.some(call => /^\s*(UPDATE|INSERT|DELETE)/i.test(call.sql)), false,
    'в сухом прогоне нет ни одной записи');
});

// ---------- жалоба №55: задача, отправленная в работу по одной карточке ----------

// Кнопки «На анализ» и «Запустить работу» по одной карточке только пишут
// намерение в базу (status='working', work_state='idle'). Исполняла их
// одиночная служба samosval-bug-work, у которой таймер выключен. Задача 54
// простояла так 8 часов, и владелец написал «задача зависла» (жалоба №55,
// 05.12.2026). Теперь такие жалобы забирает работающая служба пачек.
test('№55: жалоба, отправленная в работу по одной карточке, берётся заявкой', async () => {
  const calls = [];
  const pool = {
    async query(sql, params = []) {
      calls.push({sql, params});
      if (sql.includes('FROM bug_service_state')) return {rows: [{paused: false, note: null}], rowCount: 1};
      if (sql.includes("b.status IN ('working','analysis')")) {
        return {rows: [{report_id: 'bug_launch54', number: 54}], rowCount: 1};
      }
      return {rows: [], rowCount: 1};
    },
  };
  const result = await adoptLaunched(pool, 'ws');
  assert.equal(result.adopted, 1, 'жалоба взята в работу');
  const insert = calls.find(call => call.sql.includes('INSERT INTO bug_runs'));
  assert.ok(insert, 'создана заявка bug_runs');
  assert.deepEqual(JSON.parse(insert.params[3]), ['bug_launch54'], 'в заявке именно эта жалоба');
  assert.match(insert.sql, /false,'queued'/, 'выпуск сам не запускается: его решает владелец');
  assert.match(String(insert.params[4]), /Запустить работу/, 'в заявке видно, откуда она взялась');
});

test('№55: без отправленных в работу жалоб пустая заявка не создаётся', async () => {
  const calls = [];
  const pool = {
    async query(sql) {
      calls.push(sql);
      if (sql.includes('FROM bug_service_state')) return {rows: [{paused: false, note: null}], rowCount: 1};
      return {rows: [], rowCount: 0};
    },
  };
  const result = await adoptLaunched(pool, 'ws');
  assert.equal(result.adopted, 0);
  assert.ok(!calls.some(sql => sql.includes('INSERT INTO bug_runs')), 'пустую заявку не пишем');
});

test('№55: служба на паузе — жалоба ждёт, заявка не создаётся', async () => {
  const calls = [];
  const pool = {
    async query(sql) {
      calls.push(sql);
      if (sql.includes('FROM bug_service_state')) return {rows: [{paused: true, note: 'Play'}], rowCount: 1};
      return {rows: [{report_id: 'bug_launch54', number: 54}], rowCount: 1};
    },
  };
  const result = await adoptLaunched(pool, 'ws');
  assert.equal(result.adopted, 0);
  assert.equal(result.paused, true, 'причина отказа названа: служба на паузе');
  assert.ok(!calls.some(sql => sql.includes('INSERT INTO bug_runs')), 'на паузе заявку не создаём');
});

test('№55: заявку уже создал другой проход — второй нет и падения нет', async () => {
  const pool = {
    async query(sql) {
      if (sql.includes('FROM bug_service_state')) return {rows: [{paused: false, note: null}], rowCount: 1};
      if (sql.includes("b.status IN ('working','analysis')")) {
        return {rows: [{report_id: 'bug_launch54', number: 54}], rowCount: 1};
      }
      if (sql.includes('INSERT INTO bug_runs')) throw Object.assign(new Error('duplicate'), {code: '23505'});
      return {rows: [], rowCount: 0};
    },
  };
  const result = await adoptLaunched(pool, 'ws');
  assert.equal(result.adopted, 0, 'вторая заявка не создаётся и проход не падает');
});

test('№55: проход службы забирает такую жалобу сам, а не простаивает', async () => {
  const calls = [];
  let runs = [];
  const pool = {
    async query(sql, params = []) {
      calls.push({sql, params});
      if (sql.includes('FROM bug_service_state')) return {rows: [{paused: false, note: null}], rowCount: 1};
      if (sql.includes('FROM bug_runs')) return {rows: runs, rowCount: runs.length};
      if (sql.includes("b.status IN ('working','analysis')")) {
        return {rows: [{report_id: 'bug_launch54', number: 54}], rowCount: 1};
      }
      if (sql.includes('INSERT INTO bug_runs')) {
        runs = [{run_id: params[0], status: 'queued', report_ids: params[3]}];
        return {rows: [], rowCount: 1};
      }
      if (sql.includes('FROM bug_task_lease')) return {rows: [], rowCount: 0};
      return {rows: [], rowCount: 0};
    },
  };
  const result = await runPass(pool, 'ws', {dry: true});
  assert.equal(result.state, 'would-start', 'проход не говорит «простой», когда жалоба ждёт работы');
  assert.equal(result.count, 1);
  assert.ok(!calls.some(call => call.sql.includes('INSERT INTO bug_runs')), 'пробный проход ничего не пишет');
});

// Жалобы №68–69 (05.12.2026): готовый разбор выбрасывался из-за постороннего
// коммита, и пачка заново поднимала разборщиков. Теперь свежесть — по файлам
// разбора, а причина без свежих отпечатков идёт в «проверь место», а не в
// полный поиск.
test('packTask2: разбор свежий по файлам — сразу правки, хотя HEAD другой', () => {
  const file = 'working-test/source/features/bug-report.js';
  const text = packTask2([
    report(7, 'Миниатюра не открывается', {
      analysis: {cause: 'нет обработчика', plan: 'добавить', sha: 'old111', file_sha: {[file]: 'blob1'}},
    }),
  ], {sha: 'new222', hashes: {[file]: 'blob1'}});
  assert.match(text, /ПРАВКИ СРАЗУ — №7/);
  assert.doesNotMatch(text, /ПОИСК ПРИЧИН — параллельно/);
  assert.doesNotMatch(text, /ПРОВЕРЬ МЕСТО/);
});

test('packTask2: причина есть, файлы менялись — проверь место, а не ищи заново', () => {
  const file = 'working-test/source/features/bug-report.js';
  const text = packTask2([
    report(7, 'Миниатюра не открывается', {
      analysis: {cause: 'нет обработчика', plan: 'добавить', sha: 'old111', file_sha: {[file]: 'blob1'}},
    }),
  ], {sha: 'new222', hashes: {[file]: 'blob2'}});
  assert.match(text, /ПРОВЕРЬ МЕСТО — №7/);
  assert.match(text, /сам/i);
  assert.doesNotMatch(text, /ПОИСК ПРИЧИН — параллельно/);
  assert.doesNotMatch(text, /ПРАВКИ СРАЗУ/);
});

test('packTask2: три группы жалоб не смешиваются', () => {
  const file = 'features/a.js';
  const text = packTask2([
    report(7, 'свежая', {analysis: {cause: 'c1', sha: 'old', file_sha: {[file]: 'b1'}}}),
    report(8, 'устаревшая', {analysis: {cause: 'c2', sha: 'old', file_sha: {[file]: 'b2'}}}),
    report(9, 'без разбора'),
  ], {sha: 'new', hashes: {[file]: 'b1'}});
  assert.match(text, /ПРАВКИ СРАЗУ — №7/);
  assert.match(text, /ПРОВЕРЬ МЕСТО — №8/);
  assert.match(text, /ПОИСК ПРИЧИН — параллельно, только по №9/);
});

test('readFileHashes: отпечаток файла и пустая строка для пропавшего', () => {
  const map = readFileHashes(['tools/bug-analysis.mjs', 'нет-такого-файла-12345.js']);
  assert.match(map['tools/bug-analysis.mjs'], /^[0-9a-f]{40}$/);
  assert.equal(map['нет-такого-файла-12345.js'], '');
});


// Неудача обновления устаревшего разбора не должна выбрасывать старую причину:
// она ещё годится как подсказка «проверь место». Проверяем на подставной базе:
// сессия OpenCode недоступна (порт 9), поэтому обновление падает.
// 05.12.2026: обновление устаревшего разбора больше не создаёт новый чат —
// оно ставит жалобу в очередь чата plan (жалоба №78). Старая причина остаётся
// в analysis подсказкой «проверь место».
test('refreshStaleAnalyses: устаревший разбор встаёт в очередь чата plan', async () => {
  const file = 'working-test/source/features/bug-report.js';
  const row = {
    report_id: 'bug_test', number: 68, message: 'Миниатюра не открывается', screen: 'line',
    analysis_state: 'ready', analysis_tries: 1, analysis_session_id: null,
    analysis: {cause: 'старая причина', plan: 'старый план', sha: 'old', file_sha: {[file]: 'blob1'}},
  };
  const queries = [];
  const pool = {
    query: async (sql, args) => {
      queries.push({sql: String(sql), args});
      if (/FROM bug_reports b/.test(sql)) return {rows: [row]};
      if (/UPDATE bug_reports SET analysis_state='running'/.test(sql)) return {rowCount: 1, rows: [{report_id: 'bug_test'}]};
      return {rows: [], rowCount: 0};
    },
  };
  const refreshed = await refreshStaleAnalyses(pool, 'ws', {sha: 'new', capacity: 1, dry: false});
  assert.equal(refreshed, 1, 'устаревший разбор поставлен в очередь');
  const claim = queries.find(item => /UPDATE bug_reports SET analysis_state='running'/.test(item.sql));
  assert.ok(claim, 'жалоба переведена в работу');
  const payload = JSON.parse(claim.args[2]);
  assert.equal(payload.cause, 'старая причина', 'старая причина сохранена подсказкой');
  assert.equal(payload.stage, 'plan', 'работать будет чат plan');
  assert.equal(payload.since, null, 'задание уйдёт на ближайшем проходе');
  assert.equal(payload.refresh_count, 1, 'счётчик обновлений вырос');
  assert.ok(payload.refresh_at, 'видно, что это попытка обновления');
  assert.equal(queries.some(item => /INSERT INTO bug_chat_sessions/.test(item.sql)), false,
    'новый чат не создаётся');
});

// Неудача обновления не выбрасывает старую причину: она остаётся подсказкой
// с пометкой refresh_failed (иначе жалоба потеряла бы уже найденную причину).
test('неудача обновления разбора сохраняет старую причину', async () => {
  const row = {
    report_id: 'bug_test', number: 68, message: 'x', screen: 'line',
    analysis_state: 'running', analysis_tries: 2, analysis_session_id: 'ses_chief',
    analysis: {cause: 'старая причина', plan: 'старый план', refresh_at: '2026-12-05T10:00:00Z'},
  };
  const queries = [];
  const pool = {
    query: async (sql, args) => {
      queries.push({sql: String(sql), args});
      return {rows: [], rowCount: 1};
    },
  };
  await finishAnalysis(pool, 'ws', row, {state: 'failed', reason: 'бригадир не ответил'});
  const keep = queries.find(item => /SET analysis_state='ready', analysis=\$3/.test(item.sql));
  assert.ok(keep, 'старая причина записана обратно');
  const payload = JSON.parse(keep.args[2]);
  assert.equal(payload.cause, 'старая причина');
  assert.ok(payload.refresh_failed, 'причина неудачи сохранена');
});

// Активная разработка не должна обновлять один и тот же разбор на каждый
// коммит: число обновлений ограничено.
test('обновление разбора ограничено, чтобы коммиты не гоняли его бесконечно', () => {
  assert.equal(ANALYSIS_REFRESH_MAX, 3);
});

// 07.12.2026: постоянные чаты разбора принадлежат только авторазбору из
// приложения. Пачка запускает субагентов в своей сессии, без sessionID, и
// никаких чатов-помощников не создаёт.
test('packTask2: субагенты запускаются внутри своей сессии, без чужих sessionID', () => {
  const text = packTask2([report(7, 'Карточка съезжает')], {release: true, cap: 2});
  assert.match(text, /Новых чатов не создавай/);
  assert.match(text, /ВНУТРИ этого чата, без sessionID/);
  assert.doesNotMatch(text, /sessionID: ses_/);
  assert.doesNotMatch(text, /Агент по разбору жалоб/);
});

// ─────────── push «Разбор готов» (жалоба №76, 05.12.2026) ───────────
// Владелец: «Хочу получать пуш-уведомления, когда авторазбор жалобы закончен.
// Сейчас не приходит… А вот когда авторазбор, тогда нужно пуш-уведомление».
// Раньше готовность разбора только писалась в ленту: finishAnalysis не ставил
// push. Теперь первый готовый разбор ставит одно уведомление с ключом
// analysis:<id>; провал и обновление устаревшего разбора молчат.
function pushPool() {
  const queries = [];
  const pool = {
    query: async (sql, args = []) => {
      queries.push({sql: String(sql), args});
      return {rows: [], rowCount: 1};
    },
  };
  return {pool, queries};
}

test('разбор готов: ставится одно push-уведомление с ключом analysis:<id>', async () => {
  const {pool, queries} = pushPool();
  const row = {report_id: 'bug_test', number: 76, message: 'Нет пуша о разборе', analysis: null};
  await finishAnalysis(pool, 'ws', row, {
    state: 'ready', analysis: {cause: 'Завершение разбора не ставит push'}, sha: 'abc',
  });
  const push = queries.find(item => /INSERT INTO bug_push_outbox/.test(item.sql));
  assert.ok(push, 'уведомление о готовом разборе поставлено');
  assert.equal(push.args[1], 'analysis:bug_test', 'ключ события — разбор этой жалобы');
  assert.match(push.args[2], /Разбор готов/, 'заголовок говорит, что разбор готов');
  assert.match(push.args[2], /76/, 'в заголовке номер жалобы');
  assert.match(push.args[3], /Завершение разбора не ставит push/, 'в тексте причина разбора');
});

test('разбор не удался: push не ставится', async () => {
  const {pool, queries} = pushPool();
  const row = {report_id: 'bug_test', number: 76, message: 'x', analysis: null};
  await finishAnalysis(pool, 'ws', row, {state: 'failed', reason: 'бригадир не ответил'});
  assert.equal(queries.some(item => /INSERT INTO bug_push_outbox/.test(item.sql)), false,
    'провал разбора не уведомляет');
});

test('обновление устаревшего разбора: push не ставится', async () => {
  const {pool, queries} = pushPool();
  const row = {
    report_id: 'bug_test', number: 76, message: 'x',
    analysis: {cause: 'старая причина', refresh_at: '2026-12-05T10:00:00Z'},
  };
  await finishAnalysis(pool, 'ws', row, {state: 'ready', analysis: {cause: 'новая причина'}, sha: 'abc'});
  assert.equal(queries.some(item => /INSERT INTO bug_push_outbox/.test(item.sql)), false,
    'обновление не шлёт второй пуш');
});

// ─────────── лента «Ход работы»: шаги и провал (жалоба №77, 05.12.2026) ───────────
// Владелец: «Хочу видеть, что происходит, а не бегущую строку». Служба пачек
// теперь пишет шаг работы в ленту по фактическим вызовам агента, а провал
// работы — существующим видом failed, а не выдуманным work_failed (его не было
// в закрытом списке видов, и событие молча терялось).
import {trackPackStage, resultEventKind} from './bug-pack.mjs';

function stagePool() {
  const calls = [];
  return {
    calls,
    async query(sql, params = []) { calls.push({sql: String(sql), params}); return {rows: [], rowCount: 1}; },
  };
}

test('№77: шаг работы пишется событием stage только при смене шага', async () => {
  const pool = stagePool();
  const messages = [{ type: 'assistant', content: [{ type: 'tool', name: 'edit', state: { input: {} } }] }];
  const reports = [{ report_id: 'bug_77', number: 77, message: 'нет шага', work_stage: null }];
  await trackPackStage(pool, 'ws', reports, messages);
  const update = pool.calls.find(call => /UPDATE bug_reports SET work_stage/.test(call.sql));
  assert.ok(update, 'шаг записан в жалобу');
  assert.equal(update.params[2], 'edit', 'шаг определён по вызову инструмента');
  const event = pool.calls.find(call => /INSERT INTO bug_events/.test(call.sql));
  assert.ok(event, 'событие шага записано в ленту');
  assert.equal(event.params[4], 'stage', 'вид события — stage');
  assert.equal(event.params[5], 'edit', 'этап сохранён в событии');
  assert.match(event.params[6], /Шаг: правка/, 'заголовок по-русски');
  // Повторный проход с тем же шагом ничего не пишет: лента не забивается.
  const before = pool.calls.length;
  reports[0].work_stage = 'edit';
  await trackPackStage(pool, 'ws', reports, messages);
  assert.equal(pool.calls.length, before, 'без смены шага события нет');
});

test('№77: провал работы пишется видом failed, а не work_failed', () => {
  assert.equal(resultEventKind({ published: false, workState: 'failed' }), 'failed');
  assert.equal(resultEventKind({ published: true, workState: 'done' }), 'released');
  assert.equal(resultEventKind({ published: false, workState: 'done' }), 'ready');
});

// ─────────── пять постоянных чатов разбора (жалоба №78, 05.12.2026) ───────────
// Владелец: «Пять чатов, каждый делает разбор целиком». Проверяем ёмкость
// (min(настройка, свободные чаты), по умолчанию пять) и что новые разборы
// раздаются по слотам plan, а не через помощника.
import {analysisCapacity} from './bug-pack.mjs';
import {ANALYSIS_SLOTS} from './bug-chats.mjs';

function analysisPool({ready = [], service = {}, active = null} = {}) {
  return {
    async query(sql, params = []) {
      const text = String(sql);
      if (text.includes('FROM bug_service_state')) {
        return {rows: [Object.assign({
          paused: false, paused_at: null, paused_by: null, note: null,
          bug_mode: '2.0', agent_cap: 5, auto_start: 0, auto_analysis: true,
        }, service)]};
      }
      if (text.includes('FROM bug_runs')) return {rows: active ? [active] : []};
      // Очередь разбора содержит «analysis_state IS NULL», готовые — «='ready'».
      if (text.includes('analysis_state IS NULL')) return {rows: ready};
      if (text.includes("analysis_state='ready'")) return {rows: []};
      return {rows: [], rowCount: 0};
    },
  };
}

test('№78: по умолчанию пять слотов разбора, настройка уменьшает', () => {
  assert.equal(analysisCapacity({agentCap: 5}), 5);
  assert.equal(analysisCapacity({agentCap: 2}), 2, 'настройка службы уменьшает число слотов');
  assert.equal(analysisCapacity(null), ANALYSIS_SLOTS, 'без настройки — пять');
  assert.equal(ANALYSIS_SLOTS, 5);
});

test('№78: новые разборы раздаются по пяти слотам plan', async () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({
    report_id: 'bug_' + i, number: i + 1, message: 'x',
    analysis_state: null, analysis: null, analysis_tries: 0, analysis_session_id: null,
  }));
  const result = await runAnalysisPass(analysisPool({ ready: rows }), 'ws', { dry: true });
  assert.equal(result.started, 5, 'ёмкость — пять слотов, не больше');
  assert.equal(result.state, 'worked');
});

test('№78: активная заявка пачки останавливает новые разборы', async () => {
  const rows = [{ report_id: 'bug_1', number: 1, message: 'x', analysis_state: null, analysis: null, analysis_tries: 0, analysis_session_id: null }];
  const result = await runAnalysisPass(
    analysisPool({ ready: rows, active: { run_id: 'run_1' } }), 'ws', { dry: true });
  assert.equal(result.state, 'busy', 'пока идёт пачка, новые разборы не начинаем');
});

// Жалобы №86–89 (06.12.2026): после провала пачки жалобы оставались
// status='working' и висели «в работе» даже после выпуска. Провал обязан
// вернуть их в «проверено», а уборка — подобрать строки от прежней версии.
test('провал пачки: жалобы возвращаются в «проверено» с причиной', async () => {
  const pool = packPool();
  await markReportsFailed(pool, 'ws', [{report_id: 'r1'}, {report_id: 'r2'}], 'сессия закончила работу без итогового блока');
  const update = pool.calls.find(call => call.sql.includes("work_state='failed'"));
  assert.ok(update, 'провал должен быть записан');
  assert.match(update.sql, /status=CASE WHEN status IN \('working','analysis'\) THEN 'checked' ELSE status END/);
  assert.deepEqual(update.params[1], ['r1', 'r2']);
  assert.equal(update.params[2], 'сессия закончила работу без итогового блока');
});

test('уборка зависших: «в работе» с провалом возвращается в «проверено»', async () => {
  const pool = packPool({reports: [{report_id: 'r1'}, {report_id: 'r2'}]});
  const result = await releaseStuckReports(pool, 'ws');
  assert.equal(result.count, 2);
  const update = pool.calls.find(call => call.sql.includes("SET status='checked'"));
  assert.ok(update, 'зависшие строки должны вернуться в «проверено»');
  assert.match(update.sql, /work_state='failed'/);
  assert.deepEqual(update.params[1], ['r1', 'r2']);
});

test('уборка зависших: пусто — запросов на запись нет', async () => {
  const pool = packPool();
  const result = await releaseStuckReports(pool, 'ws');
  assert.equal(result.count, 0);
  assert.equal(pool.calls.some(call => call.sql.includes("SET status='checked'")), false);
});

test('failReportsSql: смена статуса только из «в работе» и «на анализе»', () => {
  const sql = failReportsSql();
  assert.match(sql, /THEN 'checked' ELSE status END/);
  assert.match(sql, /work_session_id=NULL/);
});

test('итоговый блок 2.0: один объект, reports внутри, published по факту', () => {
  // Жалобы 90–95 (07.12.2026): агент выдал ответ массивом [{number,status,note}].
  // Служба прочитала его как «итог без разбивки» и поставила шести исправленным
  // жалобам «ждёт решения» через минуту после настоящего выпуска. Поэтому в
  // задании прямо сказано, что блок — объект, а не массив.
  const text = packTask2([report(90, 'Кнопка чата'), report(91, 'Закрытие смены')], {release: true});
  assert.match(text, /reports/);
  assert.match(text, /Блок — ОДИН объект/);
  assert.match(text, /отдельным массивом ответ не пиши/);
  assert.match(text, /"published":true ставь только если публикация действительно прошла/);
});

// ---------- жалоба №96: снимок и техданные доходят до исполнителя ----------
//
// Владелец 07.12.2026: «Скриншот я сделал, потом удалил через службу жалоб, а
// потом вставил обводку тоже через службу жалоб. Поэтому до тебя дошла
// неправильная информация». Снимок лежал в tech.shot, но пачка 2.0 собирала
// задание без attachShot — пути к файлу не было, и картинку пришлось искать в
// базе вручную. Теперь снимок сохраняется файлом на любом пути пачки.

const shotReport = (number, extra = {}) => ({
  number, report_id: 'bug_' + String(number).repeat(12), category: 'bug',
  screen: 'archive', screen_title: 'Архив', author_name: 'Илья', author_role: 'admin',
  message: 'замочек в корзине', version: '1.17.97', build: '46e7f907e91950a0',
  tech: {shot: 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 7, 7]).toString('base64'),
    shotNote: 'обведено вручную', route: '/index-working-test.html', role: 'admin'},
  ...extra,
});

test('№96: пачка 2.0 прикладывает снимок файлом и называет путь', () => {
  const text = packTask2([shotReport(96)], {map: null});
  assert.match(text, /Скриншот с обводкой: \/tmp\/opencode\/bug-shots\/bug-96-[^ ]+\.jpg/, 'путь к файлу снимка');
});

test('№96: пачка 1.0 тоже прикладывает снимок файлом', () => {
  const text = packTask([shotReport(97)], {release: false});
  assert.match(text, /Скриншот с обводкой: \/tmp\/opencode\/bug-shots\/bug-97-[^ ]+\.jpg/, 'путь к файлу снимка');
});
