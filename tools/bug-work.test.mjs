import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseCandidate, skillAttachments, nextTask, runOnce, closeReadyReports, trackStage, purgeArchive, purgeOrphanGroups, failReport,
  reportBrief, pickReport, pollRunning,
} from './bug-work.mjs';

// Предохранитель: тесты не должны поднимать настоящую сессию OpenCode. Адрес
// читается службой при каждом запросе, поэтому заведомо закрытый порт делает
// любую попытку старта громкой ошибкой теста, а не живой работой по жалобе.
process.env.SAMOSVAL_OPENCODE_URL = 'http://127.0.0.1:9';

// Второй предохранитель: чистка архива сохраняет тексты жалоб в файл. Тесты
// пишут во временный файл, а не в настоящий архив владельца (путь служба
// читает при каждом вызове).
process.env.SAMOSVAL_BUG_ARCHIVE_FILE = '/tmp/opencode/bug-work-test-archive.md';

// Разбор ответа агента: служба обязана принимать ответ как есть — модель
// отвечает человеку, а не машине, и строгий JSON.parse тут не годится.
test('кандидат: чистый json-блок читается целиком', () => {
  const text = 'Готово.\n\n```json\n{"summary":"поправил слои","files":["a.js"],"tests":["юнит: зелёные"],"version":"1.17.13","build":"abc","checks":["сборка: ок"],"published":false}\n```';
  const result = parseCandidate(text);
  assert.equal(result.parsed, true);
  assert.equal(result.summary, 'поправил слои');
  assert.deepEqual(result.files, ['a.js']);
  assert.deepEqual(result.tests, ['юнит: зелёные']);
  assert.equal(result.version, '1.17.13');
  assert.equal(result.build, 'abc');
  assert.equal(result.published, false);
});

test('кандидат: берётся последний блок, а не первый', () => {
  const text = '```json\n{"summary":"черновик"}\n```\nПередумал:\n```json\n{"summary":"итог"}\n```';
  assert.equal(parseCandidate(text).summary, 'итог');
});

test('кандидат: json без блока тоже принимается', () => {
  const result = parseCandidate('Итог: {"summary":"починил вход в смену","files":[],"tests":[]}');
  assert.equal(result.parsed, true);
  assert.equal(result.summary, 'починил вход в смену');
});

test('кандидат: ответ без json сохраняется текстом, а не теряется', () => {
  const result = parseCandidate('Причина в member-rights: маршрут ждёт другой метод.');
  assert.equal(result.parsed, false);
  assert.match(result.summary, /member-rights/);
  assert.deepEqual(result.files, []);
});

test('кандидат: пустой ответ не ломает разбор', () => {
  const result = parseCandidate('');
  assert.equal(result.parsed, false);
  assert.equal(result.summary, '');
  assert.equal(result.published, false);
});

test('кандидат: published читается строго булевым', () => {
  assert.equal(parseCandidate('```json\n{"summary":"x","published":"true"}\n```').published, false);
  assert.equal(parseCandidate('```json\n{"summary":"x","published":true}\n```').published, true);
});

test('кандидат: длинный текст обрезается, а не рвёт базу', () => {
  const result = parseCandidate('я'.repeat(20000));
  assert.ok(result.summary.length <= 4000, `длина ${result.summary.length}`);
});

// Схема API OpenCode ждёт объекты навыков: строки дают HTTP 400
// «Expected PromptInput.SkillAttachment» (живой отказ 02.12.2026).
test('навыки уходят в API объектами, а не строками', () => {
  assert.deepEqual(skillAttachments(['systematic-debugging', 'test-driven-development']),
    [{id: 'systematic-debugging'}, {id: 'test-driven-development'}]);
  assert.deepEqual(skillAttachments([]), []);
  assert.deepEqual(skillAttachments(null), []);
  assert.deepEqual(skillAttachments([null, 'x']), [{id: 'x'}]);
});

// ───────────────────── служба на фейковом пуле ─────────────────────
// Настоящая база и настоящий OpenCode в тестах не нужны: проверяем, какие
// запросы служба делает и с какими значениями. Фейковый пул отвечает по
// образцу SQL, а не по порядку вызовов — так тест не ломается от лишнего
// служебного запроса.
function fakePool(handler = () => []) {
  const calls = [];
  return {
    calls,
    async query(sql, params = []) {
      calls.push({sql, params});
      const rows = handler(sql, params) || [];
      return {rows, rowCount: rows.length};
    },
  };
}

const sampleReport = (extra = {}) => ({
  report_id: 'r1', status: 'released', category: 'bug', author_name: 'Илья', author_role: 'admin',
  screen: 'grid', screen_title: 'Таблица', message: 'не открывается таблица', expected: null,
  tech: {}, version: '1.17.13', build: 'abc12345', diagnosis: null, candidate: null, decision: null,
  work_session_id: null, work_state: 'done', work_stage: null, number: 4, ...extra,
});

const eventCalls = (pool) => pool.calls.filter(call => call.sql.includes('INSERT INTO bug_events'));

// Выпуск обгоняет очередь: в очереди и разбор, и работа, но владелец нажал
// «Выпустить» — значит первым идёт выпуск, а не чужая правка.
test('очередь: выпуск выбирается раньше разбора и работы', async () => {
  const pool = fakePool((sql, params) => {
    if (sql.includes("work_state='running'")) return [];
    if (sql.includes('b.status=ANY($2::text[])')) {
      const statuses = params[1] || [];
      if (statuses.includes('released')) return [sampleReport()];
      if (statuses.includes('analysis')) return [sampleReport({status: 'analysis', number: 5})];
      if (statuses.includes('working')) return [sampleReport({status: 'working', number: 6})];
    }
    return [];
  });
  const task = await nextTask(pool, 'main_workspace');
  assert.equal(task.kind, 'publish');
  assert.equal(task.report.number, 4);
});

test('очередь: выпущенная жалоба не запускает второй выпуск', async () => {
  const pool = fakePool((sql, params) => {
    if (sql.includes("work_state='running'")) return [];
    if (sql.includes('b.status=ANY($2::text[])')) {
      const statuses = params[1] || [];
      if (statuses.includes('released')) return [sampleReport({decision: {publish: {requested: true, done: true}}})];
      if (statuses.includes('analysis')) return [sampleReport({status: 'analysis', number: 5})];
    }
    return [];
  });
  const task = await nextTask(pool, 'main_workspace');
  assert.equal(task.kind, 'analysis');
});

// Упавший выпуск сам не повторяется: иначе каждую минуту поднималась бы новая
// дорогая сессия. Повтор — только кнопкой владельца «Повторить выпуск».
test('очередь: упавший выпуск сам не перезапускается', async () => {
  const pool = fakePool((sql, params) => {
    if (sql.includes("work_state='running'")) return [];
    if (sql.includes('b.status=ANY($2::text[])')) {
      const statuses = params[1] || [];
      if (statuses.includes('released')) {
        return [sampleReport({decision: {publish: {requested: true, done: false, state: 'failed', reason: 'проверка красная'}}})];
      }
      if (statuses.includes('analysis')) return [sampleReport({status: 'analysis', number: 5})];
    }
    return [];
  });
  const task = await nextTask(pool, 'main_workspace');
  assert.equal(task.kind, 'analysis');
});

// Выпуск ждёт только идущую сессию и называет её по номеру — иначе владелец
// видит «идёт другая задача» и не понимает, чего ждать.
test('выпуск ждёт идущую сессию: состояние waiting и событие с номером', async () => {
  const pool = fakePool((sql) => {
    if (sql.includes('work_session_id IS NOT NULL')) {
      return sql.includes('candidate') ? [] : [sampleReport({status: 'working', work_state: 'running', work_session_id: 'ses1', number: 2})];
    }
    if (sql.includes('b.status=ANY($2::text[])')) return [sampleReport()];
    return [];
  });
  const result = await runOnce(pool, 'main_workspace');
  assert.equal(result.busy, 1);
  const waiting = pool.calls.find(call => call.sql.includes('UPDATE bug_reports') && String(call.params[2]).includes('"state":"waiting"'));
  assert.ok(waiting, 'нет записи состояния waiting');
  assert.match(String(waiting.params[2]), /"reason":"№2"/);
  const events = eventCalls(pool);
  assert.equal(events.length, 1);
  assert.equal(events[0].params[4], 'release_waiting');
});

test('выпуск ждёт: повторное событие не чаще раза в 10 минут', async () => {
  const pool = fakePool((sql) => {
    if (sql.includes('work_session_id IS NOT NULL')) {
      return sql.includes('candidate') ? [] : [sampleReport({status: 'working', work_state: 'running', work_session_id: 'ses1', number: 2})];
    }
    if (sql.includes('b.status=ANY($2::text[])')) {
      return [sampleReport({decision: {publish: {requested: true, done: false, at: new Date().toISOString()}}})];
    }
    return [];
  });
  await runOnce(pool, 'main_workspace');
  assert.equal(eventCalls(pool).length, 0);
  assert.equal(pool.calls.filter(call => String(call.params[2] || '').includes('"state":"waiting"')).length, 0);
});

// Жалобы итерации (batch_id IS NOT NULL) ведёт служба пачек: в очередь этой
// службы они не попадают, иначе по одной жалобе поднялись бы две сессии — в
// общей рабочей копии и в своём worktree.
test('очередь: жалоба итерации в работу не берётся', async () => {
  const pool = fakePool((sql) => {
    // Как настоящая база: условие batch_id IS NULL отсекает жалобы итерации.
    if (sql.includes('b.status=ANY($2::text[])') && !sql.includes('b.batch_id IS NULL')) {
      return [sampleReport({status: 'working', batch_id: 'bat_1', number: 7})];
    }
    return [];
  });
  assert.equal(await pickReport(pool, 'main_workspace', ['working']), null);
  const pick = pool.calls[0];
  assert.match(pick.sql, /b\.batch_id IS NULL/);
});

// Но выпуск по жалобе итерации обязан запускаться: его включает владелец
// кнопкой «Выпустить», а не служба по своей инициативе.
test('очередь: выпуск по жалобе итерации не теряется', async () => {
  const pool = fakePool((sql) => {
    if (sql.includes('b.status=ANY($2::text[])') && !sql.includes('b.batch_id IS NULL')) {
      return [sampleReport({batch_id: 'bat_1'})];
    }
    return [];
  });
  const picked = await pickReport(pool, 'main_workspace', ['released'], {singlesOnly: false});
  assert.equal(picked.batch_id, 'bat_1');
  assert.doesNotMatch(pool.calls[0].sql, /b\.batch_id IS NULL/);
});

// Пачечная сессия живёт в своём worktree и общую копию не трогает, поэтому
// выпуск её не ждёт: иначе итерация, идущая часами, держала бы «Выпустить»
// вечно. Одиночная сессия правит ту же копию — её выпуск ждёт, как и раньше.
test('выпуск не ждёт пачечную сессию', async () => {
  const pool = fakePool((sql, params) => {
    if (sql.includes('LIMIT 1') && sql.includes('work_session_id IS NOT NULL')) {
      // Как настоящая база: условие batch_id IS NULL отсекает сессии итераций.
      return sql.includes('b.batch_id IS NULL') ? [] : [sampleReport({
        batch_id: 'bat_1', status: 'working', work_state: 'running', work_session_id: 'ses_batch', number: 8,
      })];
    }
    if (sql.includes('b.status=ANY($2::text[])') && (params[1] || []).includes('released')) return [sampleReport()];
    return [];
  });
  const task = await nextTask(pool, 'main_workspace');
  assert.equal(task.kind, 'publish', 'выпуск не заблокирован итерацией');
  assert.equal(task.busy, undefined);
  const runningSelect = pool.calls.find(call => call.sql.includes('LIMIT 1') && call.sql.includes('work_session_id IS NOT NULL'));
  assert.match(runningSelect.sql, /b\.batch_id IS NULL/);
});

// Выпуск один на всю папку: после успеха закрываются ВСЕ готовые жалобы этой
// версией и сборкой, иначе следующая готовая запустит второй выпуск того же кода.
test('после выпуска закрываются все готовые жалобы', async () => {
  const pool = fakePool((sql) => {
    if (sql.includes("status='ready'") && sql.includes("work_state='done'")) {
      return [
        sampleReport({report_id: 'r1', status: 'ready', number: 4}),
        sampleReport({report_id: 'r2', status: 'ready', number: 5}),
      ];
    }
    return [];
  });
  const closed = await closeReadyReports(pool, 'main_workspace', {version: '1.17.14', build: 'abc123'});
  assert.equal(closed, 2);
  const updates = pool.calls.filter(call => call.sql.includes("status='released'"));
  assert.equal(updates.length, 2);
  for (const call of updates) assert.match(String(call.params[2]), /"version":"1\.17\.14"/);
  const events = eventCalls(pool);
  assert.equal(events.length, 2);
  assert.deepEqual(events.map(call => call.params[4]), ['released', 'released']);
});

// Шаг только вперёд и событие только при смене шага: иначе лента забьётся
// одинаковыми «Шаг: тесты» на каждом проходе таймера.
test('смена шага: одно событие и запись work_stage', async () => {
  const pool = fakePool();
  const report = sampleReport({status: 'working', work_state: 'running', work_session_id: 'ses1', work_stage: 'edit'});
  const messages = [{content: [{type: 'tool', name: 'shell', state: {input: {command: 'node --test tools/bug-work.test.mjs'}}}]}];
  const stage = await trackStage(pool, 'main_workspace', report, messages);
  assert.equal(stage, 'tests');
  const update = pool.calls.find(call => call.sql.includes('SET work_stage'));
  assert.ok(update);
  assert.equal(update.params[2], 'tests');
  const events = eventCalls(pool);
  assert.equal(events.length, 1);
  assert.equal(events[0].params[4], 'stage');
  assert.equal(events[0].params[5], 'tests');
  // Второй проход с тем же шагом молчит.
  const before = pool.calls.length;
  await trackStage(pool, 'main_workspace', {...report, work_stage: 'tests'}, messages);
  assert.equal(pool.calls.length, before);
});

// Слежение обязано видеть и жалобы итерации: их сессии поднимает служба пачек,
// а доводит до «готово» этот проход. Иначе сессия итерации повисла бы навсегда,
// а её задача никогда не стала бы готовой к вливанию.
test('слежение: пачечная жалоба доводится до ready/done', async () => {
  const pool = fakePool((sql) => {
    // Выборка слежения — та, что читает candidate; условие batch_id в ней нет.
    if (sql.includes('candidate')) {
      return [sampleReport({
        report_id: 'r9', status: 'working', batch_id: 'bat_1',
        work_state: 'running', work_session_id: 'ses_batch', number: 9,
      })];
    }
    return [];
  });
  const text = 'Готово.\n```json\n{"summary":"поправил таблицу","files":["a.js"],"tests":["юнит: зелёные"]}\n```';
  const state = async () => ({outcome: null, busy: false, cost: 0});
  const messages = async () => [{type: 'assistant', content: [{type: 'text', text}]}];
  await pollRunning(pool, 'main_workspace', {state, messages});
  const update = pool.calls.find(call => call.sql.includes("work_state='done'"));
  assert.ok(update, 'жалоба итерации не переведена в готово');
  assert.equal(update.params[1], 'r9');
  assert.equal(update.params[2], 'ready');
  assert.match(String(update.params[3]), /ждёт решения владельца/);
  const select = pool.calls.find(call => call.sql.includes('candidate'));
  assert.doesNotMatch(select.sql, /batch_id IS NULL/);
  const events = eventCalls(pool);
  assert.equal(events.length, 1);
  assert.equal(events[0].params[4], 'ready');
});

// Лента хранится 30 дней и чистится в каждом проходе, даже когда архива нет.
test('чистка ленты: удаление старше 30 дней в каждом проходе', async () => {
  const pool = fakePool(() => []);
  await purgeArchive(pool, 'main_workspace');
  const clean = pool.calls.find(call => call.sql.includes('DELETE FROM bug_events'));
  assert.ok(clean, 'нет запроса чистки ленты');
  assert.match(clean.sql, /interval '30 days'/);
});

// Закрытая жалоба архива: поле expired значит «лежит в архиве дольше срока» и
// попадёт в выборку на удаление. Остальные поля — как в настоящей строке базы,
// из них служба собирает текст для файла архива.
const archivedReport = (extra = {}) => ({
  report_id: 'r1', group_id: 'g1', created_at: '2026-11-20T10:00:00.000Z',
  archived_at: '2026-11-25T10:00:00.000Z', screen: 'grid', author_name: 'Илья',
  author_role: 'admin', category: 'bug', status: 'released', message: 'не открывается таблица',
  expected: null, archived_reason: 'исправлено', archived_by_name: 'Илья', archive_note: null, ...extra,
});

// Фейковая база жалоб и групп: запросы разбираются по образцу SQL, а удаление
// правда убирает строки из состояния — так видно, что осталось после чистки.
function fakeArchive({reports = [], groups = []} = {}) {
  const state = {reports: [...reports], groups: [...groups]};
  const pool = fakePool((sql, params) => {
    const text = String(sql).replace(/\s+/g, ' ');
    if (text.includes('DELETE FROM bug_reports')) {
      state.reports = state.reports.filter(row => !params[1].includes(row.report_id));
      return [];
    }
    if (text.includes('DELETE FROM bug_groups')) {
      state.groups = state.groups.filter(row => !params[1].includes(row.group_id));
      return [];
    }
    if (text.includes('FROM bug_groups') && text.includes('NOT EXISTS')) {
      return state.groups
        .filter(group => !state.reports.some(row => row.group_id === group.group_id))
        .map(group => ({group_id: group.group_id}));
    }
    if (text.includes('FROM bug_reports') && text.includes('archived_at < now()')) {
      return state.reports.filter(row => row.expired);
    }
    return [];
  });
  return {pool, state};
}

// Группа переживает удаление участника (так задумано в 045_bug_groups.sql):
// пока хоть одна жалоба цела, строка группы нужна — в ней общий вердикт.
test('чистка архива: группа с живым участником остаётся', async () => {
  const {pool, state} = fakeArchive({
    reports: [archivedReport({report_id: 'r1', expired: true}), archivedReport({report_id: 'r2'})],
    groups: [{group_id: 'g1'}],
  });
  const removed = await purgeArchive(pool, 'main_workspace');
  assert.equal(removed, 1);
  assert.deepEqual(state.reports.map(row => row.report_id), ['r2']);
  assert.deepEqual(state.groups.map(row => row.group_id), ['g1']);
  assert.equal(pool.calls.filter(call => call.sql.includes('DELETE FROM bug_groups')).length, 0);
});

// Обе жалобы удалены — строка группы остаётся сиротой: lead_report_id ведут в
// удалённую запись, участников нет. Её читает админка и склейка, поэтому
// сирота уходит вместе с последней жалобой.
test('чистка архива: группа без участников удаляется', async () => {
  const {pool, state} = fakeArchive({
    reports: [archivedReport({report_id: 'r1', expired: true}), archivedReport({report_id: 'r2', expired: true})],
    groups: [{group_id: 'g1'}],
  });
  await purgeArchive(pool, 'main_workspace');
  assert.deepEqual(state.reports, []);
  assert.deepEqual(state.groups.map(row => row.group_id), []);
  const drop = pool.calls.find(call => call.sql.includes('DELETE FROM bug_groups'));
  assert.ok(drop, 'нет запроса удаления группы-сироты');
  assert.deepEqual(drop.params[1], ['g1']);
});

// Счётчик удалённых групп — как счётчик жалоб: сколько убрали, столько и
// возвращаем. Живая группа (с участником) в счётчик не попадает.
test('чистка групп: возвращает число удалённых сирот и не трогает живые', async () => {
  const {pool, state} = fakeArchive({
    reports: [archivedReport({report_id: 'r1', group_id: 'g-live'})],
    groups: [{group_id: 'g-live'}, {group_id: 'g-a'}, {group_id: 'g-b'}],
  });
  assert.equal(await purgeOrphanGroups(pool, 'main_workspace'), 2);
  assert.deepEqual(state.groups.map(row => row.group_id), ['g-live']);
  assert.equal(await purgeOrphanGroups(pool, 'main_workspace'), 0);
});

// Публикация упала — карточка обязана сказать причину, а не «выпущено».
test('сбой выпуска: состояние failed и событие release_failed', async () => {
  const pool = fakePool();
  const report = sampleReport();
  await failReport(pool, 'main_workspace', report, 'проверка красная', 'publish');
  const update = pool.calls.find(call => call.sql.includes('UPDATE bug_reports'));
  assert.ok(update);
  assert.match(String(update.params[3]), /"state":"failed"/);
  assert.match(String(update.params[3]), /"reason":"проверка красная"/);
  const events = eventCalls(pool);
  assert.equal(events.length, 1);
  assert.equal(events[0].params[4], 'release_failed');
  assert.equal(events[0].params[7], 'проверка красная');
});

// Комментарий владельца (миграция 047) обязан попасть в задачу исполнителю:
// владелец пишет «что изменить», и работа идёт с учётом этих слов, а не только
// текста жалобы. Пустой список ничего не добавляет — старые жалобы не меняются.
test('задача исполнителю: комментарии владельца видны, пустые — нет', () => {
  const base = {number: 3, category: 'bug', screen: 'tabel', screen_title: 'Табель',
    author_name: 'Илья', author_role: 'admin', message: 'Строка снизу мешает'};
  const withNotes = reportBrief({...base, notes: [
    {at: '2026-12-02T03:10:00Z', by: 'Илья', text: 'Убрать снизу совсем'},
    {at: '2026-12-02T03:12:00Z', by: 'Илья', text: 'Сверху 14 px бегущей строкой'},
  ]});
  assert.match(withNotes, /Комментарии владельца: Убрать снизу совсем \| Сверху 14 px бегущей строкой/);

  const withoutNotes = reportBrief(base);
  assert.doesNotMatch(withoutNotes, /Комментарии владельца/);

  const junk = reportBrief({...base, notes: [null, {text: '  '}, 'строка', {text: 'нормальный'}]});
  assert.match(junk, /Комментарии владельца: нормальный/);
  assert.doesNotMatch(junk, /строка/);
});
