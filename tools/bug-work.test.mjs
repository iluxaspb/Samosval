import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseCandidate, skillAttachments, nextTask, runOnce, closeReadyReports, trackStage, purgeArchive, failReport,
} from './bug-work.mjs';

// Предохранитель: тесты не должны поднимать настоящую сессию OpenCode. Адрес
// читается службой при каждом запросе, поэтому заведомо закрытый порт делает
// любую попытку старта громкой ошибкой теста, а не живой работой по жалобе.
process.env.SAMOSVAL_OPENCODE_URL = 'http://127.0.0.1:9';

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

// Лента хранится 30 дней и чистится в каждом проходе, даже когда архива нет.
test('чистка ленты: удаление старше 30 дней в каждом проходе', async () => {
  const pool = fakePool(() => []);
  await purgeArchive(pool, 'main_workspace');
  const clean = pool.calls.find(call => call.sql.includes('DELETE FROM bug_events'));
  assert.ok(clean, 'нет запроса чистки ленты');
  assert.match(clean.sql, /interval '30 days'/);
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
