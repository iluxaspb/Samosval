import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

import {
  parseCandidate, answerFrom, skillAttachments, nextTask, runOnce, closeReadyReports, trackStage, purgeArchive, purgeOrphanGroups, failReport,
  reportBrief, pickReport, pollRunning, ownerQuestion, waitOwner, analysisTask, workTask, publishTask, createSession,
  taskReportIds, liveRelease, closeReleasedRequests, attachShot,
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
test('ответ агента: берётся самое свежее сообщение, даже если список пришёл наоборот', () => {
  // 05.12.2026: ответ API пришёл от новых к старым (и обрезан последними 50).
  // Без сортировки «последним» считался самый старый ответ окна — середина
  // работы, и готовая пачка жалоб висела «в работе» до 6-часового предела.
  const messages = [
    {type: 'assistant', time: {created: 3000}, content: [{type: 'text', text: 'третий, свежий'}]},
    {type: 'assistant', time: {created: 1000}, content: [{type: 'text', text: 'первый, старый'}]},
    {type: 'assistant', time: {created: 2000}, content: [{type: 'text', text: 'второй'}]},
  ];
  assert.equal(answerFrom(messages), 'третий, свежий');
});

test('ответ агента: без времени порядок списка сохраняется', () => {
  const messages = [
    {type: 'assistant', content: [{type: 'text', text: 'первый'}]},
    {type: 'assistant', content: [{type: 'text', text: 'второй'}]},
  ];
  assert.equal(answerFrom(messages), 'второй');
});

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

test('sessionState: outcome — завершение, busy считается по числовому timestamp', async () => {
  const {sessionState} = await import('./bug-work.mjs');
  const previous = globalThis.fetch;
  try {
    // Контракт OpenCode v2.3.2: outcome — строка, time.busy/time.idle — числа.
    globalThis.fetch = async () => new Response(JSON.stringify({data: {time: {busy: 100, idle: 200}, outcome: 'runtime-value'}}));
    const done = await sessionState('ses_fixture');
    assert.equal(done.outcome, 'runtime-value');
    assert.equal(done.terminal, true, 'присутствующий outcome — завершение');
    assert.equal(done.succeeded, false, 'успех только succeeded');
    assert.equal(done.busy, false);

    globalThis.fetch = async () => new Response(JSON.stringify({data: {time: {busy: 1_700_000_000_000}}}));
    const busy = await sessionState('ses_busy');
    assert.equal(busy.terminal, false);
    assert.equal(busy.busy, true, 'числовой time.busy без позднего idle — работает');
  } finally { globalThis.fetch = previous; }
});

test('pollRunning leaves task active when session has no confirmed outcome', async () => {
  const pool = fakePool(sql => sql.includes("work_state='running' AND work_session_id IS NOT NULL")
    ? [sampleReport({status: 'working', work_state: 'running', work_session_id: 'ses_unknown'})]
    : []);
  await pollRunning(pool, 'ws', {
    state: async () => ({busy: false, terminal: false, succeeded: false, outcome: null}),
    messages: async () => [],
  });
  assert.equal(pool.calls.some(call => /work_state='done'|work_state='failed'/.test(call.sql)), false);
});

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

// Группа жалоб — одна задача. Массовое «Принять и выпустить» по двум жалобам
// одной группы не должно дать две сессии: слот задачи обязан назвать всех
// живых участников группы, а не только ведущую жалобу.
test('группа: задача диспетчера называет всех живых участников', async () => {
  const pool = fakePool((sql, params) => {
    if (sql.includes('group_id=$2')) return [{report_id: 'r1'}, {report_id: 'r2'}, {report_id: 'r3'}];
    return [];
  });
  const ids = await taskReportIds(pool, 'ws', {report_id: 'r1', group_id: 'g1'});
  assert.deepEqual(ids, ['r1', 'r2', 'r3']);
  assert.match(pool.calls[0].sql, /archived_at IS NULL/);
  assert.match(pool.calls[0].sql, /status NOT IN/);
});

test('одиночная жалоба: лишний запрос за группой не делается', async () => {
  const pool = fakePool(() => []);
  const ids = await taskReportIds(pool, 'ws', {report_id: 'r1', group_id: null});
  assert.deepEqual(ids, ['r1']);
  assert.equal(pool.calls.length, 0, 'для одиночной жалобы запрос не нужен');
});

// Пока один участник группы работает или уже закончил, соседнюю жалобу не
// берём: иначе после завершения первой сессии стартовала бы вторая по той же
// группе, и «одна задача» превратилась бы в две.
test('группа: пока сосед работает или закончил, вторую сессию не берём', async () => {
  const pool = fakePool(() => []);
  await pickReport(pool, 'ws', ['working']);
  const pick = pool.calls.find(call => call.sql.includes('b.status=ANY($2::text[])'));
  assert.ok(pick, 'нет запроса выбора жалобы');
  assert.match(pick.sql, /NOT EXISTS/);
  assert.match(pick.sql, /s\.work_state IN \('running','done'\)/);
});

test('группа: runOnce берёт одну задачу с полным набором report IDs', async () => {
  const lead = sampleReport({report_id: 'r1', group_id: 'g1', status: 'working', work_state: 'idle', number: 1});
  const pool = leasePool({
    lease: leaseRow({state: 'free', session_id: null, fencing_token: 1}),
    handler: (sql, params) => {
      if (sql.includes("work_state='stopping'")) return [];
      if (sql.includes("work_state='running' AND work_session_id IS NOT NULL")) return [];
      if (sql.includes('work_state=\'running\' LIMIT 1')) return [];
      if (sql.includes('group_id=$2')) return [{report_id: 'r1'}, {report_id: 'r2'}];
      if (sql.includes('b.status=ANY($2::text[])')) {
        const statuses = params[1] || [];
        return statuses.includes('working') ? [lead] : [];
      }
      return [];
    },
  });
  const result = await withOpenCodeStub(async () => runOnce(pool, 'ws'));
  assert.equal(result.started, 'work');
  const claims = pool.calls.filter(call => call.sql.includes('bug_task_lease')
    && String(call.params[3] || '').includes('"r1"'));
  assert.equal(claims.length, 1, 'на группу — ровно один claim');
  assert.deepEqual(JSON.parse(claims[0].params[3]), ['r1', 'r2'], 'в слоте весь набор группы');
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
  for (const call of updates) {
    assert.match(String(call.params[2]), /"version":"1\.17\.14"/);
    // Жалоба №6 (04.12.2026): выпущенная заявка уходит в архив, иначе она
    // навсегда висит в текущих и сводка не показывает «0 текущих».
    assert.match(call.sql, /archived_at=now\(\)/, 'выпущенная жалоба закрывается');
    assert.match(call.sql, /archived_reason='released'/, 'причина архива — выпуск');
    assert.match(String(call.params[3]), /1\.17\.14/, 'в архиве виден номер версии');
  }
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
  const state = async () => ({outcome: 'succeeded', terminal: true, busy: false, cost: 0});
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

// ─────────────── вопросы человеку запрещены (решение владельца 02.12.2026) ───────────────
// Служба жалоб запускает агента, когда владельца может не быть в OpenCode.
// Окно-опросник в этом случае никто не увидит, и задача повиснет навсегда.
// Поэтому вопрос — только блоком в конце ответа, а решения — в админке.

const QUESTION_BLOCK = 'НУЖНО РЕШЕНИЕ ВЛАДЕЛЬЦА:';

test('вопрос владельцу: блока нет — null', () => {
  assert.equal(ownerQuestion('Готово, всё поправил.'), null);
  assert.equal(ownerQuestion(''), null);
  assert.equal(ownerQuestion(null), null);
  // Пустая метка без вопроса не должна превращать работу в «ждёт решения».
  assert.equal(ownerQuestion(`Работа сделана.\n${QUESTION_BLOCK}`), null);
});

test('вопрос владельцу: вопрос и варианты разбираются', () => {
  const text = [
    'Поправил сетку.',
    '',
    `${QUESTION_BLOCK} удалить старый фильтр совсем или оставить как есть? | варианты: удалить; оставить`,
  ].join('\n');
  const parsed = ownerQuestion(text);
  assert.ok(parsed, 'блок не разобран');
  assert.equal(parsed.question, 'удалить старый фильтр совсем или оставить как есть?');
  assert.deepEqual(parsed.options, ['удалить', 'оставить']);
});

test('вопрос владельцу: вариантов нет — пустой список, а не мусор', () => {
  const parsed = ownerQuestion(`Итог.\n\n${QUESTION_BLOCK} переносить данные на новую базу?`);
  assert.equal(parsed.question, 'переносить данные на новую базу?');
  assert.deepEqual(parsed.options, []);
});

test('вопрос владельцу: жирный шрифт и метка отдельной строкой не мешают', () => {
  const bold = ownerQuestion('Готово.\n**НУЖНО РЕШЕНИЕ ВЛАДЕЛЬЦА:** менять ли версию?');
  assert.equal(bold.question, 'менять ли версию?');
  const apart = ownerQuestion(`Готово.\n${QUESTION_BLOCK}\nменять ли версию? | варианты: да; нет`);
  assert.equal(apart.question, 'менять ли версию?');
  assert.deepEqual(apart.options, ['да', 'нет']);
});

test('вопрос владельцу: берётся последний блок, а не черновик', () => {
  const text = `${QUESTION_BLOCK} старый вопрос | варианты: a\nПередумал.\n${QUESTION_BLOCK} новый вопрос | варианты: b; c`;
  const parsed = ownerQuestion(text);
  assert.equal(parsed.question, 'новый вопрос');
  assert.deepEqual(parsed.options, ['b', 'c']);
});

// Правило обязано быть в КАЖДОЙ из трёх задач службы: разбор, работа, выпуск.
// Забыть его в одной задаче — значит получить висящую сессию именно там.
test('тексты задач: правило «не спрашивать» есть у разбора, работы и выпуска', () => {
  const report = {number: 1, category: 'bug', screen: 'grid', screen_title: 'Таблица',
    author_name: 'Илья', author_role: 'admin', message: 'не открывается таблица'};
  const tasks = {
    разбор: analysisTask(report),
    работа: workTask(report, ''),
    выпуск: publishTask(report),
  };
  for (const [name, text] of Object.entries(tasks)) {
    assert.match(text, /никогда не задавай вопросов человеку и не вызывай инструмент question/, `нет правила в задаче: ${name}`);
    assert.ok(text.includes(QUESTION_BLOCK), `нет метки вопроса в задаче: ${name}`);
    assert.match(text, /\| варианты: /, `нет формата вариантов в задаче: ${name}`);
  }
});

// Сессия по жалобе №101 шла час и не сделала ни одной правки: строила стенд
// вместо поиска причины. Задача работы обязана ограничивать разбор по времени.
test('задача работы: ограничение по времени на разбор и запрет лишних стендов', () => {
  const text = workTask({number: 1, message: 'уведомление при двух операторах'}, '');
  assert.match(text, /20 минут на поиск причины/);
  assert.match(text, /юнит-тестом/);
  assert.match(text, /Если за 20 минут причина не найдена/);
});

// Сессия службы поднимается агентом bug-worker: обычному build окно-опросник
// разрешено, и владелец снова получил бы вопрос в OpenCode.
test('сессия службы: агент bug-worker, а не build', async () => {
  const calls = [];
  const api = async (method, pathname, body) => {
    calls.push({method, pathname, body});
    return {data: {id: 'ses_test'}};
  };
  const id = await createSession('Жалоба №4: не открывается таблица', '/tmp/work', api);
  assert.equal(id, 'ses_test');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].pathname, '/api/session');
  assert.equal(calls[0].body.agent, 'bug-worker');
  assert.equal(calls[0].body.location.directory, '/tmp/work');
});

// Нужен ответ владельца — жалоба не «готово», а «ждёт решения»: комментарий в
// карточке, состояние idle (служба сама её заново не возьмёт) и строка ленты.
test('ждёт решения владельца: комментарий, статус ready/idle и событие ленты', async () => {
  const pool = fakePool();
  const report = sampleReport({status: 'working', work_state: 'running', work_session_id: 'ses1', number: 7});
  const text = await waitOwner(pool, 'main_workspace', report, {question: 'менять ли версию?', options: ['да', 'нет']});
  assert.match(text, /Нужно ваше решение: менять ли версию\? \(варианты: да; нет\)/);
  const update = pool.calls.find(call => call.sql.includes('UPDATE bug_reports'));
  assert.ok(update, 'нет записи о решении владельца');
  assert.match(update.sql, /status='ready'/);
  assert.match(update.sql, /work_state='idle'/);
  assert.match(update.sql, /coalesce\(notes,'\[\]'::jsonb\)\|\|jsonb_build_array/);
  assert.equal(update.params[2], 'ждёт решения владельца');
  assert.equal(update.params[4], 'Служба');
  assert.match(update.params[5], /Нужно ваше решение: менять ли версию\?/);
  const events = eventCalls(pool);
  assert.equal(events.length, 1);
  assert.equal(events[0].params[4], 'ready');
  assert.equal(events[0].params[6], 'Ждёт вашего решения');
  assert.match(events[0].params[7], /менять ли версию/);
});

// Итог сессии с вопросом не должен закрывать жалобу как готовую: иначе
// владелец увидел бы «исправление готово» и не увидел самого вопроса.
test('итог сессии с вопросом: жалоба ждёт решения, а не «готово»', async () => {
  const pool = fakePool((sql) => {
    if (sql.includes('candidate')) {
      return [sampleReport({report_id: 'r5', status: 'working', work_state: 'running', work_session_id: 'ses1', number: 5})];
    }
    return [];
  });
  const answer = [
    'Правку сделал, но нужен ваш выбор.',
    '```json',
    '{"summary":"правка готова","files":["a.js"],"tests":["юнит: зелёные"]}',
    '```',
    `${QUESTION_BLOCK} удалить старый фильтр? | варианты: удалить; оставить`,
  ].join('\n');
  const state = async () => ({outcome: 'succeeded', terminal: true, busy: false, cost: 0});
  const messages = async () => [{type: 'assistant', content: [{type: 'text', text: answer}]}];
  await pollRunning(pool, 'main_workspace', {state, messages});
  const update = pool.calls.find(call => call.sql.includes('UPDATE bug_reports'));
  assert.ok(update, 'жалоба не обновлена');
  assert.match(update.sql, /status='ready'/);
  assert.match(update.sql, /work_state='idle'/);
  assert.equal(update.params[2], 'ждёт решения владельца');
  const events = eventCalls(pool);
  assert.equal(events.length, 1);
  assert.equal(events[0].params[6], 'Ждёт вашего решения');
  // Готового кандидата при вопросе не пишем: работа не принята.
  assert.equal(pool.calls.filter(call => /candidate=\$5::jsonb/.test(call.sql)).length, 0);
});

// ───────────── общий слот задачи: lease-прогоны ─────────────

// Пул со строкой общего слота: читает lease, отвечает на переходы, остальное —
// через handler. connect() нужен claimTask: слот берётся в транзакции.
function leasePool({lease = null, handler = () => []} = {}) {
  const calls = [];
  const row = lease ? {...lease, report_ids: [...lease.report_ids]} : null;
  const exec = (sql, params = []) => {
    calls.push({sql, params});
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return {rows: [], rowCount: 0};
    if (sql.includes('FROM bug_task_lease')) return {rows: row ? [{...row}] : [], rowCount: row ? 1 : 0};
    if (sql.includes('INSERT INTO bug_task_lease')) {
      return {rows: [{workspace_id: params[0], task_key: params[1], kind: params[2],
        report_ids: JSON.parse(params[3]), state: 'claimed', session_id: null,
        fencing_token: Number(params[4])}], rowCount: 1};
    }
    if (sql.includes('UPDATE bug_task_lease')) {
      if (sql.includes("state IN ('free','closed')")) {
        return {rows: [{workspace_id: params[0], task_key: params[1], kind: params[2],
          report_ids: JSON.parse(params[3]), state: 'claimed', session_id: null,
          fencing_token: Number(params[4])}], rowCount: 1};
      }
      return {rows: [{}], rowCount: 1};
    }
    const rows = handler(sql, params) || [];
    return {rows, rowCount: rows.length};
  };
  return {
    calls,
    async query(sql, params = []) { return exec(sql, params); },
    async connect() { return {query: async (sql, params = []) => exec(sql, params), release() {}}; },
  };
}

const leaseRow = (extra = {}) => ({
  workspace_id: 'ws', task_key: 'single:work:r1', kind: 'work', report_ids: ['r1'],
  state: 'running', session_id: 'ses1', fencing_token: 4, reason: null, ...extra,
});

// Заглушка OpenCode: файл с паролем и подменённый fetch. Настоящая сеть и
// настоящая сессия агенту в тестах не нужны.
async function withOpenCodeStub(callback, payload = {data: {id: 'ses_new'}}) {
  const {writeFileSync} = await import('node:fs');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const file = join(tmpdir(), `opencode-test-${process.pid}.env`);
  writeFileSync(file, 'OPENCODE_PASSWORD=test\n');
  const prevEnv = process.env.SAMOSVAL_OPENCODE_ENV;
  const prevFetch = globalThis.fetch;
  process.env.SAMOSVAL_OPENCODE_ENV = file;
  globalThis.fetch = async () => new Response(JSON.stringify(payload));
  try {
    return await callback();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevEnv === undefined) delete process.env.SAMOSVAL_OPENCODE_ENV;
    else process.env.SAMOSVAL_OPENCODE_ENV = prevEnv;
  }
}

const OK_ANSWER = 'Готово.\n```json\n{"summary":"исправлено","files":[],"tests":[]}\n```';

test('слот: подтверждённый успех закрывает задачу и освобождает слот', async () => {
  const pool = leasePool({
    lease: leaseRow(),
    handler: sql => sql.includes("work_state='running' AND work_session_id IS NOT NULL")
      ? [sampleReport({report_id: 'r1', status: 'working', work_state: 'running', work_session_id: 'ses1', number: 1})]
      : [],
  });
  await pollRunning(pool, 'ws', {
    state: async () => ({busy: false, terminal: true, succeeded: true, outcome: 'succeeded'}),
    messages: async () => [{type: 'assistant', content: [{type: 'text', text: OK_ANSWER}]}],
  });
  assert.ok(pool.calls.some(call => call.sql.includes("work_state='done'")), 'жалоба должна стать готовой');
  const released = pool.calls.find(call => call.sql.includes('UPDATE bug_task_lease') && call.sql.includes('SET state=$3'));
  assert.ok(released, 'слот должен освободиться после записи итога');
  assert.equal(released.params[2], 'closed');
});

test('слот: outcome≠succeeded — видимый провал и освобождение слота', async () => {
  const pool = leasePool({
    lease: leaseRow(),
    handler: sql => sql.includes("work_state='running' AND work_session_id IS NOT NULL")
      ? [sampleReport({report_id: 'r1', status: 'working', work_state: 'running', work_session_id: 'ses1', number: 1})]
      : [],
  });
  await pollRunning(pool, 'ws', {
    state: async () => ({busy: false, terminal: true, succeeded: false, outcome: 'runtime-value'}),
    messages: async () => [],
  });
  assert.ok(pool.calls.some(call => call.sql.includes("work_state='failed'")), 'провал должен быть видимым');
  assert.equal(pool.calls.some(call => call.sql.includes("work_state='done'")), false);
  const released = pool.calls.find(call => call.sql.includes('UPDATE bug_task_lease') && call.sql.includes('SET state=$3'));
  assert.ok(released, 'слот не должен остаться занятым после завершённой неуспешной сессии');
  assert.match(String(released.params[3]), /провал сессии/);
});

// Жалобы №86–89 (06.12.2026): после провала работы жалоба оставалась
// status='working' и навсегда висела «в работе», хотя исполнена и выпущена.
// Провал обязан вернуть её в «проверено» с видимой причиной.
test('провал работы: причина в карточке, а жалоба возвращается в «проверено»', async () => {
  const pool = fakePool(() => []);
  await failReport(pool, 'ws', sampleReport({report_id: 'r1', status: 'working', work_state: 'running'}), 'сессия закончила работу без итогового блока', 'work');
  const update = pool.calls.find(call => call.sql.includes("work_state='failed'"));
  assert.ok(update, 'провал должен быть записан');
  assert.match(update.sql, /status=CASE WHEN status IN \('working','analysis'\) THEN 'checked' ELSE status END/,
    'статус обязан вернуться из «в работе» в «проверено»');
  assert.match(update.sql, /work_session_id=NULL/, 'мёртвая сессия не должна оставаться в карточке');
  assert.equal(update.params[2], 'сессия закончила работу без итогового блока');
});

test('провал выпуска: жалоба остаётся «ждёт выпуска», а не уходит в «проверено»', async () => {
  const pool = fakePool(() => []);
  await failReport(pool, 'ws', sampleReport({report_id: 'r1', status: 'released', work_state: 'running'}), 'публикация не подтверждена', 'publish');
  const update = pool.calls.find(call => call.sql.includes("work_state='failed'"));
  assert.ok(update, 'провал выпуска должен быть записан');
  assert.doesNotMatch(update.sql, /status=CASE/, 'выпуск не должен менять стадию жалобы');
});

test('слот: ошибка после отправки задания не освобождает слот', async () => {
  const report = sampleReport({report_id: 'r1', status: 'working', work_state: 'idle', number: 1});
  const pool = leasePool({
    lease: leaseRow({state: 'free', session_id: null, fencing_token: 1}),
    handler: (sql, params) => {
      if (sql.includes("work_state='stopping'")) return [];
      if (sql.includes("work_state='running' AND work_session_id IS NOT NULL")) return [];
      if (sql.includes('b.status=ANY($2::text[])')) {
        const statuses = params[1] || [];
        return statuses.includes('working') ? [report] : [];
      }
      if (sql.includes('SET work_session_id=$3')) throw new Error('запись состояния сорвалась');
      return [];
    },
  });
  await withOpenCodeStub(async () => {
    await assert.rejects(() => runOnce(pool, 'ws'), /запись состояния сорвалась/);
  });
  // Сессия уже работает: освобождение слота подняло бы вторую.
  assert.equal(
    pool.calls.some(call => call.sql.includes('UPDATE bug_task_lease') && call.sql.includes('SET state=$3')),
    false,
    'слот нельзя освобождать после успешного promptSession',
  );
});

test('слот: ошибка до отправки задания освобождает слот', async () => {
  const report = sampleReport({report_id: 'r1', status: 'working', work_state: 'idle', number: 1});
  const pool = leasePool({
    lease: leaseRow({state: 'free', session_id: null, fencing_token: 1}),
    handler: (sql, params) => {
      if (sql.includes("work_state='stopping'")) return [];
      if (sql.includes("work_state='running' AND work_session_id IS NOT NULL")) return [];
      if (sql.includes('b.status=ANY($2::text[])')) {
        const statuses = params[1] || [];
        return statuses.includes('working') ? [report] : [];
      }
      return [];
    },
  });
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('OpenCode недоступен'); };
  try {
    await assert.rejects(() => runOnce(pool, 'ws'), /OpenCode недоступен/);
  } finally { globalThis.fetch = prevFetch; }
  const released = pool.calls.find(call => call.sql.includes('UPDATE bug_task_lease') && call.sql.includes('SET state=$3'));
  assert.ok(released, 'сессии нет — слот нужно вернуть, иначе служба встанет');
  assert.equal(released.params[2], 'closed');
});

test('слот: архивация работающей жалобы освобождает слот', async () => {
  const pool = leasePool({
    lease: leaseRow({session_id: 'ses1'}),
    handler: sql => sql.includes("work_state='stopping'")
      ? [{report_id: 'r1', work_session_id: 'ses1', number: 1}]
      : [],
  });
  await withOpenCodeStub(async () => { await runOnce(pool, 'ws'); });
  const released = pool.calls.find(call => call.sql.includes('UPDATE bug_task_lease')
    && call.sql.includes('SET state=$3') && call.params[2] === 'closed');
  assert.ok(released, 'слот не должен остаться занятым после остановки сессии');
  assert.match(String(released.params[3]), /архив/);
});

test('слот: --dry не меняет lease', async () => {
  const pool = leasePool({
    lease: leaseRow(),
    handler: sql => sql.includes("work_state='running' AND work_session_id IS NOT NULL")
      ? [sampleReport({report_id: 'r1', status: 'working', work_state: 'running', work_session_id: 'ses1', number: 1})]
      : [],
  });
  await pollRunning(pool, 'ws', {
    dry: true,
    state: async () => ({busy: false, terminal: true, succeeded: true, outcome: 'succeeded'}),
    messages: async () => [{type: 'assistant', content: [{type: 'text', text: OK_ANSWER}]}],
  });
  assert.equal(
    pool.calls.some(call => call.sql.includes('UPDATE bug_task_lease')),
    false,
    'пробный прогон не должен менять общий слот',
  );
});

test('слот: зависший слот успешной сессии освобождается, если жалоба уже не в работе', async () => {
  const pool = leasePool({
    lease: leaseRow(),
    handler: sql => {
      if (sql.includes("work_state='stopping'")) return [];
      if (sql.includes("work_state='running' AND work_session_id IS NOT NULL")) return [];
      if (sql.includes("work_state='running' LIMIT 1")) return [];
      if (sql.includes('b.status=ANY($2::text[])')) return [];
      return [];
    },
  });
  await withOpenCodeStub(async () => { await runOnce(pool, 'ws'); }, {data: {outcome: 'succeeded', time: {busy: 100, idle: 200}}});
  const released = pool.calls.find(call => call.sql.includes('UPDATE bug_task_lease')
    && call.sql.includes('SET state=$3') && call.params[2] === 'closed');
  assert.ok(released, 'слот подтверждённо завершённой сессии не должен зависать');
});

test('слот: integration_pending не освобождается как «зависший»', async () => {
  const pool = leasePool({
    lease: leaseRow({state: 'integration_pending', kind: 'batch'}),
    handler: sql => {
      if (sql.includes("work_state='stopping'")) return [];
      if (sql.includes("work_state='running' AND work_session_id IS NOT NULL")) return [];
      if (sql.includes('b.status=ANY($2::text[])')) return [];
      return [];
    },
  });
  await withOpenCodeStub(async () => { await runOnce(pool, 'ws'); }, {data: {outcome: 'succeeded', time: {busy: 100, idle: 200}}});
  assert.equal(
    pool.calls.some(call => call.sql.includes('UPDATE bug_task_lease') && call.sql.includes('SET state=$3')),
    false,
    'слот, ждущий вливания, освобождать нельзя',
  );
});

// Живая сверка публикации (жалоба №11, 04.12.2026). «Агент сказал published»
// ещё не значит, что канал отдаёт новую сборку: сессия могла собрать и не
// отправить, а карточка уже писала «выпущено». Отметку done ставим только
// после того, как живой канал совпал по версии и сборке.
const liveFetch = (version, build, manifestBuild = build) => async url => ({
  ok: true,
  json: async () => (String(url).includes('build-manifest')
    ? {version: manifestBuild, channel: `working-${version}`}
    : {version, build}),
});

test('живая сверка: версия и сборка совпали — публикация подтверждена', async () => {
  const result = await liveRelease({version: '1.17.52', build: 'abc123', fetchImpl: liveFetch('1.17.52', 'abc123')});
  assert.equal(result.ok, true);
  assert.equal(result.live.version, '1.17.52');
});

test('живая сверка: в канале старая версия — публикация не подтверждена', async () => {
  const result = await liveRelease({version: '1.17.52', build: 'abc123', fetchImpl: liveFetch('1.17.51', 'old999')});
  assert.equal(result.ok, false);
  assert.match(result.reason, /1\.17\.51/);
});

test('живая сверка: манифест от другой сборки — не подтверждена', async () => {
  const result = await liveRelease({version: '1.17.52', build: 'abc123', fetchImpl: liveFetch('1.17.52', 'abc123', 'old999')});
  assert.equal(result.ok, false);
  assert.match(result.reason, /манифест/);
});

test('живая сверка: канал недоступен — названа причина, а не «выпущено»', async () => {
  const result = await liveRelease({
    version: '1.17.52', build: 'abc123',
    fetchImpl: async () => ({ok: false, status: 503, json: async () => ({})}),
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, /503/);
});

test('подтверждённый выпуск закрывает и другие жалобы, ждавшие этой же версии', async () => {
  const pool = leasePool({handler: sql => {
    if (sql.includes("status='released' AND b.archived_at IS NULL")) return [{report_id: 'r5', decision: {}}];
    return [];
  }});
  const closed = await closeReleasedRequests(pool, 'ws', {version: '1.17.52', build: 'abc123'});
  assert.equal(closed, 1);
  const update = pool.calls.find(call => call.sql.includes('UPDATE bug_reports')
    && call.sql.includes('archived_at=now()'));
  assert.ok(update, 'ждавшая выпуска жалоба закрывается, а не висит «выпуск запрошен»');
  assert.equal(update.params[0], 'ws');
});

// Жалоба №30 (04.12.2026): событие выпуска писало «Выпущено: №undefined» —
// в выборке closeReleasedRequests не было номера жалобы.
test('событие выпуска называет номер жалобы, а не undefined', async () => {
  const pool = leasePool({handler: sql => {
    if (sql.includes("status='released' AND b.archived_at IS NULL")) {
      // Номер приходит только если он есть в самой выборке — как в живой БД.
      return [sql.includes('AS number')
        ? {report_id: 'r5', message: 'x', decision: {}, number: 5}
        : {report_id: 'r5', message: 'x', decision: {}}];
    }
    return [];
  }});
  await closeReleasedRequests(pool, 'ws', {version: '1.17.62', build: 'abc123'});
  const event = eventCalls(pool).find(call => call.params[4] === 'released');
  assert.ok(event, 'событие выпуска должно быть записано');
  assert.equal(event.params[6], 'Выпущено: №5');
  assert.doesNotMatch(event.params[6], /undefined/);
});

// Жалоба №17 (04.12.2026): старые released-жалобы без поля publish.requested
// висели в текущих, хотя их исправления уже в живом канале. Выборка больше не
// требует requested=true — закрывается всё, что released и не в архиве.
test('выпуск закрывает и старые released без запроса публикации', async () => {
  const pool = leasePool({handler: sql => {
    if (sql.includes("status='released' AND b.archived_at IS NULL")) {
      assert.doesNotMatch(sql, /\(decision->'publish'->>'requested'\)='true'/,
        'старый released без publish.requested тоже должен попадать в выборку');
      return [{report_id: 'old1', decision: {}}, {report_id: 'old2', decision: {publish: {requested: true}}}];
    }
    return [];
  }});
  const closed = await closeReleasedRequests(pool, 'ws', {version: '1.17.54', build: 'abc123'});
  assert.equal(closed, 2);
});

// ---------- жалоба №53: снимок с обводкой доходит до агента ----------

test('№53: снимок из жалобы сохраняется файлом, а путь попадает в задание', async () => {
  // Владелец обвёл место на снимке и спросил: «дошёл ли он до OpenCode?».
  // Раньше картинка лежала только строкой base64 в tech.shot: агент получал
  // текст и не видел, что обведено. Теперь снимок — файл, а в задании путь.
  const dir = '/tmp/opencode/bug-shot-test-' + process.pid;
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5]);
  const report = {
    number: 53, report_id: 'bug_478e5d5819a6c71f9aafc530b1bfbcfb', category: 'bug',
    screen: 'admin', screen_title: 'Админ', author_name: 'Илья', author_role: 'admin',
    message: 'Проверка обводка дошла до опенкода?',
    tech: {shot: 'data:image/jpeg;base64,' + bytes.toString('base64'), shotNote: 'обведено вручную'},
  };
  const briefed = attachShot(report, {dir});
  assert.ok(briefed.shotPath, 'путь к снимку появился');
  assert.match(briefed.shotPath, /\.jpg$/, 'JPEG сохранён с расширением .jpg');
  const written = readFileSync(briefed.shotPath);
  assert.deepEqual([...written], [...bytes], 'в файле те же байты, что пришли с жалобой');
  const brief = reportBrief(briefed);
  assert.match(brief, /Скриншот с обводкой: /, 'задание называет снимок');
  assert.ok(brief.includes(briefed.shotPath), 'в задании есть путь к файлу');
});

test('№53: без снимка в задании нет пустой строки про скриншот', () => {
  const report = {number: 54, category: 'bug', screen: 'admin', screen_title: 'Админ',
    author_name: 'Илья', author_role: 'admin', message: 'кнопка не нажимается', tech: {}};
  assert.equal(attachShot(report, {dir: '/tmp/opencode/bug-shot-test-none'}).shotPath, undefined,
    'снимка нет — путь не выдумывается');
  assert.doesNotMatch(reportBrief(report), /Скриншот с обводкой/, 'строки про снимок нет');
});

test('№53: негодная строка вместо картинки не роняет задание', () => {
  const report = {number: 55, report_id: 'bug_bad', category: 'bug', screen: 'admin',
    message: 'текст', tech: {shot: 'data:image/jpeg;base64,%%%не base64%%%'}};
  const briefed = attachShot(report, {dir: '/tmp/opencode/bug-shot-test-bad'});
  assert.equal(briefed.shotPath, undefined, 'битая картинка пропускается без исключения');
  assert.match(reportBrief(briefed), /Что не так: текст/, 'задание собирается как обычно');
});

// ---------- жалоба №96: технические данные прикладываются всегда ----------
//
// Владелец 07.12.2026: «Технические данные тоже должны прикладываться всегда.
// Надо как-то это нам исправить». В жалобе №96 всё это было в базе — маршрут,
// роль, окно, телефон, контекст экрана, — но в задании печатались только
// версия со сборкой. Агент не мог отличить телефон от компьютера, не знал
// размера окна и не видел, что было на экране, и сделал неверный вывод.

const TECH_REPORT = {
  number: 96, category: 'bug', screen: 'archive', screen_title: 'Архив',
  author_name: 'Илья Игоревич', author_role: 'admin',
  message: 'В архиве в корзине вместо удаления появился замочек',
  version: '1.17.97', build: '46e7f907e91950a0',
  tech: {
    version: '1.17.97', build: '46e7f907e91950a0', channel: 'working-test',
    screen: 'archive', route: '/index-working-test.html', role: 'admin',
    online: true, viewport: '393x852',
    ua: 'Mozilla/5.0 (Linux; Android 17; SM-S938B Build/CP2A.260605.016; wv) AppleWebKit/537.36',
    context: {shift: 'объект «Тест777», дневная', trucks: 45, online: 1},
    console: [{t: '01:29', s: 'error', x: 'Не удалось подготовить скриншот'}],
    net: [{m: 'POST', p: '/api/v1/bugs', s: 200, ms: 41}],
  },
};

test('№96: технические данные жалобы всегда попадают в задание', () => {
  const brief = reportBrief(TECH_REPORT);
  assert.match(brief, /Версия: 1\.17\.97, сборка: 46e7f907e91950a0/, 'версия и сборка');
  assert.match(brief, /канал working-test/, 'канал тестовой линии');
  assert.match(brief, /маршрут \/index-working-test\.html/, 'страница, с которой пришла жалоба');
  assert.match(brief, /роль admin/, 'роль автора');
  assert.match(brief, /окно 393x852/, 'размер окна: телефон, а не компьютер');
  assert.match(brief, /Android 17/, 'телефон автора');
  assert.match(brief, /объект «Тест777», дневная/, 'что было открыто на экране');
  assert.match(brief, /машин 45/, 'сколько машин было в линии');
  assert.match(brief, /людей онлайн 1/, 'сколько человек было онлайн');
});

test('№96: без ошибок в консоли блок техданных всё равно есть', () => {
  const quiet = {...TECH_REPORT, tech: {...TECH_REPORT.tech, console: [], net: []}};
  const brief = reportBrief(quiet);
  assert.match(brief, /маршрут \/index-working-test\.html/, 'техданные не зависят от ошибок');
  assert.doesNotMatch(brief, /Ошибки в консоли/, 'пустой журнал не выдумывает ошибок');
  assert.doesNotMatch(brief, /Неудачные запросы/, 'успешные запросы не выдаются за неудачные');
});

test('№96: старые жалобы без техданных не ломают задание', () => {
  const bare = {number: 5, category: 'bug', screen: 'line', screen_title: 'Линия',
    author_name: 'Иван', author_role: 'worker', message: 'кнопка не нажимается', tech: {}};
  const brief = reportBrief(bare);
  assert.match(brief, /Жалоба №5/, 'задание собирается как раньше');
  assert.match(brief, /Версия: —, сборка: —/, 'пустая версия честно обозначена');
});

test('№96: приложенный снимок и отменённая попытка не выдаются за «снимка нет»', () => {
  // Человек сначала снял снимок, потом убрал его и снял заново с обводкой.
  // В журнале осталась ошибка «Не удалось подготовить скриншот», хотя снимок
  // есть. Без пояснения агент решает, что картинка не дошла (так и вышло).
  const dir = '/tmp/opencode/bug-shot-test-96-' + process.pid;
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9]);
  const report = {...TECH_REPORT, report_id: 'bug_96shot',
    tech: {...TECH_REPORT.tech, shot: 'data:image/jpeg;base64,' + bytes.toString('base64'),
      shotNote: 'обведено вручную'}};
  const brief = reportBrief(attachShot(report, {dir}));
  assert.match(brief, /Скриншот с обводкой: .*\(обведено вручную\)/, 'путь и подпись снимка');
  assert.match(brief, /отменённая попытка снимка/i, 'ошибка про снимок объяснена, а не выдана за отсутствие');
});
