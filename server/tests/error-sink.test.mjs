import test from 'node:test';
import assert from 'node:assert/strict';
import {
  firstLine, cleanErrorText, errorText, fingerprint, reportMessage,
  techFor, serverReport, serverError, ERROR_SINK_LIMITS
} from '../src/error-sink.mjs';

// Автоловля серверных ошибок (задача 2026-12-02, часть 2). База не нужна:
// правила (отпечаток, очистка секретов, текст жалобы) — чистые функции, а
// запись проверяется на заглушке пула. Заглушка отвечает по образцу SQL, как
// в тестах пачек, поэтому лишний служебный запрос тест не ломает.
function fakePool({hourly = 1, failConnect = false, failOn = ''} = {}) {
  const marks = new Map();
  const reports = [];
  const calls = [];
  const query = async (sql, params = []) => {
    calls.push({sql, params});
    if (failOn && sql.includes(failOn)) throw Object.assign(new Error('relation missing'), {code: '42P01'});
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return {rows: [], rowCount: 0};
    if (sql.includes('INSERT INTO server_error_marks')) {
      const key = params[1];
      if (marks.has(key)) return {rows: [], rowCount: 0};
      marks.set(key, {mark: key, where: params[2], count: 1, reportId: null});
      return {rows: [{mark: key}], rowCount: 1};
    }
    if (sql.includes('UPDATE server_error_marks SET count=count+1')) {
      const row = marks.get(params[1]);
      if (row) { row.count += 1; return {rows: [], rowCount: 1}; }
      return {rows: [], rowCount: 0};
    }
    if (sql.includes('SELECT count(*)::int AS n FROM server_error_marks')) {
      return {rows: [{n: hourly}], rowCount: 1};
    }
    if (sql.includes('INSERT INTO bug_reports')) {
      reports.push(params);
      return {rows: [], rowCount: 1};
    }
    if (sql.includes('UPDATE server_error_marks SET report_id')) {
      const row = marks.get(params[1]);
      if (row) row.reportId = params[2];
      return {rows: [], rowCount: 1};
    }
    return {rows: [], rowCount: 0};
  };
  return {
    calls, marks, reports, query,
    async connect() {
      if (failConnect) throw Object.assign(new Error('нет соединения'), {code: 'ECONNREFUSED'});
      return {query, release() { calls.push({sql: 'RELEASE', params: []}); }};
    }
  };
}

test('первая строка ошибки: только она, без хвоста стека и лишних пробелов', () => {
  assert.equal(firstLine('boom\n    at x (a.js:1:2)'), 'boom');
  assert.equal(firstLine('  пробелы  вокруг  '), 'пробелы  вокруг');
  assert.equal(firstLine(''), '');
  assert.equal(firstLine(undefined), '');
  assert.equal(firstLine(42), '42');
});

test('секреты, токены и query вырезаются из текста ошибки', () => {
  const clean = cleanErrorText('POST /api/v1/bugs?token=abcdef123456&x=1 failed password=hunter2 Authorization: Bearer abc.def.ghi');
  assert.equal(clean.includes('hunter2'), false, 'пароль остался в тексте');
  assert.equal(clean.includes('abcdef123456'), false, 'токен из query остался');
  assert.equal(clean.includes('abc.def.ghi'), false, 'bearer-токен остался');
  assert.match(clean, /POST \/api\/v1\/bugs failed/);
  // Обычные слова и код ошибки не портятся.
  assert.equal(cleanErrorText('duplicate key value violates unique constraint'), 'duplicate key value violates unique constraint');
});

test('отпечаток один и тот же для повтора, но разный у разных мест и кодов', () => {
  const error = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {code: 'ECONNREFUSED'});
  const a = fingerprint('x-api', error);
  const b = fingerprint('x-api', Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {code: 'ECONNREFUSED'}));
  assert.equal(a, b);
  assert.equal(a.length, 64, 'sha256 — 64 шестнадцатеричных знака');
  assert.notEqual(a, fingerprint('process', error), 'место ошибки входит в отпечаток');
  assert.notEqual(a, fingerprint('x-api', Object.assign(new Error('timeout'), {code: 'ETIMEDOUT'})));
  // Токен в тексте не должен делать отпечаток новым: иначе каждая утечка
  // секрета в сообщении создавала бы новую жалобу.
  assert.equal(
    fingerprint('x-api', new Error('failed token=aaaa1111bbbb2222')),
    fingerprint('x-api', new Error('failed token=cccc3333dddd4444')),
  );
});

test('текст жалобы: пометка [авто], место ошибки и обрезка до 900 символов', () => {
  const text = reportMessage('x-api', Object.assign(new Error('x'.repeat(2000)), {code: 'EBOOM'}));
  assert.ok(text.startsWith('[авто] сервер: x-api: EBOOM: '), text.slice(0, 60));
  assert.ok(text.length <= ERROR_SINK_LIMITS.messageMax + 60, 'текст жалобы не обрезан');
  assert.equal(reportMessage('process', new Error('boom')), '[авто] сервер: process: boom');
  assert.match(errorText(null), /неизвестная ошибка/);
});

test('техданные: канал working-test, стек одной записью, сеть пустая', () => {
  const error = new Error('boom');
  error.stack = 'Error: boom\n    at handler (index.mjs:1:1)\n' + 'x'.repeat(500);
  const tech = techFor(error, {route: '/api/v1/bugs?token=secret'});
  assert.equal(tech.channel, 'working-test');
  assert.equal(tech.route, '/api/v1/bugs');
  assert.deepEqual(tech.net, []);
  assert.equal(tech.console.length, 1);
  assert.equal(tech.console[0].s, 'error');
  assert.ok(tech.console[0].x.length <= ERROR_SINK_LIMITS.stackMax, 'стек не обрезан');
  assert.equal(JSON.stringify(tech).includes('secret'), false);
  // Без стека записей консоли нет: пустая строка не нужна.
  assert.deepEqual(techFor(new Error('x')).console.length, 1);
});

test('новая жалоба сервера: автора-человека нет, screen=server, kind=error', () => {
  const report = serverReport('x-api', new Error('boom'));
  assert.match(report.reportId, /^bug_[a-f0-9]{32}$/);
  assert.equal(report.uid, 'system');
  assert.equal(report.authorName, 'Сервер');
  assert.equal(report.authorRole, 'system');
  assert.equal(report.screen, 'server');
  assert.equal(report.kind, 'error');
  assert.ok(report.message.startsWith('[авто] сервер: x-api: '));
});

test('первая встреча создаёт жалобу, повтор только считает', async () => {
  const pool = fakePool({hourly: 1});
  const first = await serverError(pool, 'x-api', Object.assign(new Error('boom'), {code: 'EBOOM'}), {route: '/api/v1/bugs'});
  assert.equal(first.created, true);
  assert.match(first.reportId, /^bug_[a-f0-9]{32}$/);
  assert.equal(pool.reports.length, 1);
  const [report] = pool.reports;
  assert.equal(report[2], 'system', 'uid автора — system');
  assert.equal(report[3], 'Сервер');
  assert.equal(report[5], 'server');
  assert.equal(report[7], 'error');
  assert.match(String(report[8]), /^\[авто\] сервер: x-api: /);
  assert.equal(report[10].includes('"net":[]'), true, 'tech.net пустой');
  // Повтор: новая жалоба НЕ создаётся, счётчик растёт.
  const second = await serverError(pool, 'x-api', Object.assign(new Error('boom'), {code: 'EBOOM'}), {route: '/api/v1/bugs'});
  assert.deepEqual(second, {counted: true, mark: first.mark});
  assert.equal(pool.reports.length, 1);
  const mark = pool.marks.get(first.mark);
  assert.equal(mark.count, 2);
  assert.equal(mark.reportId, first.reportId, 'жалоба первой встречи записана в отпечаток');
  assert.ok(pool.calls.some(call => call.sql === 'COMMIT'));
  assert.ok(pool.calls.some(call => call.sql === 'RELEASE'), 'соединение возвращено в пул');
});

test('потолок 20 новых жалоб в час: двадцать первая только считается', async () => {
  const pool = fakePool({hourly: 21});
  const result = await serverError(pool, 'x-api', new Error('boom'));
  assert.deepEqual(result, {capped: true, mark: result.mark});
  assert.equal(pool.reports.length, 0, 'сверх потолка жалоба не создаётся');
  assert.ok(pool.calls.some(call => call.sql === 'COMMIT'), 'счётчик всё равно сохранён');
});

test('двадцать первая граница: ровно 20 жалоб в час ещё создаются', async () => {
  const pool = fakePool({hourly: 20});
  const result = await serverError(pool, 'x-api', new Error('boom'));
  assert.equal(result.created, true);
  assert.equal(pool.reports.length, 1);
});

test('сломанный пул не роняет запрос: sink возвращает failed и откатывает транзакцию', async () => {
  const pool = fakePool({failConnect: true});
  const result = await serverError(pool, 'x-api', new Error('boom'));
  assert.deepEqual(result, {failed: true});
});

test('ошибка внутри записи откатывается и не вылетает наружу', async () => {
  const pool = fakePool({hourly: 1, failOn: 'INSERT INTO bug_reports'});
  const result = await serverError(pool, 'x-api', new Error('boom'));
  assert.deepEqual(result, {failed: true});
  assert.ok(pool.calls.some(call => call.sql === 'ROLLBACK'));
});
