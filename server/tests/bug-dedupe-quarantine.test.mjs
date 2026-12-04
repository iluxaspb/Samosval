import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FINGERPRINT_VERSION, NOISE_REASONS, classifyBugNoise, normalizeBugFingerprint, normalizeBugMessage,
} from '../src/bug-rules.mjs';
import {bugOperation, readBugQuarantine, submitBugReport} from '../src/bug-store.mjs';

// Точный отпечаток и карантин шума (Task 5 плана 2026-12-04).
// Ни базы, ни сети: проверяются правила нормализации, классификатор шума и
// ветки хранилища на поддельном пуле. PostgreSQL-атомарность повтора и recover
// проверяет отдельный DB-корень bug-dedupe-quarantine-db.test.mjs.

const fp = (message, screen = 'line') => normalizeBugFingerprint({message, screen});

test('fingerprint: NFKC, регистр и пробелы дают один и тот же отпечаток', () => {
  // Полная ширина и совместимые формы приводятся к одной (NFKC).
  assert.equal(fp('ＯＫ ошибка').fingerprint, fp('ok ошибка').fingerprint);
  // Составной символ и заранее собранный — тоже одна форма.
  assert.equal(fp('Cafe\u0301 сломан').fingerprint, fp('café сломан').fingerprint);
  // Регистр не важен.
  assert.equal(fp('КНОПКА НЕ РАБОТАЕТ').fingerprint, fp('кнопка не работает').fingerprint);
  // Лишние пробелы, табы и переводы строк схлопываются.
  assert.equal(fp('  кнопка\t\n не   работает ').fingerprint, fp('кнопка не работает').fingerprint);
});

test('fingerprint: пунктуация обрабатывается явно, точка внутри кода значима', () => {
  assert.equal(fp('Кнопка не работает!!!').fingerprint, fp('кнопка не работает').fingerprint);
  assert.equal(fp('«Ошибка» (в таблице), снова…').fingerprint, fp('ошибка в таблице снова').fingerprint);
  // Точка-разделитель предложения не значима, точка внутри имени файла — да.
  assert.equal(fp('ошибка в app.js.').fingerprint, fp('ошибка в app.js').fingerprint);
  assert.notEqual(fp('ошибка в app.js').fingerprint, fp('ошибка в app js').fingerprint);
});

test('fingerprint: изменчивые идентификаторы и токены не дробят одну ошибку', () => {
  // Пары «одна и та же ошибка, разные изменчивые значения»: после нормализации
  // обе половины должны дать один отпечаток. Плейсхолдер сохраняет, что
  // значение БЫЛО (ошибка «с id» отличается от ошибки «без id»).
  const pairs = [
    ['сбой при сохранении 550e8400-e29b-41d4-a716-446655440000', 'сбой при сохранении 11111111-2222-3333-4444-555555555555'],
    ['сбой при сохранении bug_' + 'a'.repeat(32), 'сбой при сохранении bug_' + 'b'.repeat(32)],
    ['сбой при сохранении 2026-12-04T01:22:33.456Z', 'сбой при сохранении 2026-12-05T09:00:00Z'],
    ['сбой при сохранении 01:22:33', 'сбой при сохранении 23:59:59'],
    ['сбой при сохранении 192.168.1.77', 'сбой при сохранении 10.0.0.1'],
    ['сбой при сохранении https://a.test/x?token=AAA', 'сбой при сохранении https://b.test/y?token=BBB'],
    ['сбой при сохранении 9f8e7d6c5b4a39281706f5e4d3c2b1a0', 'сбой при сохранении 0123456789abcdef0123456789abcdef'],
  ];
  for (const [left, right] of pairs) {
    assert.equal(fp(left).fingerprint, fp(right).fingerprint, `пара должна склеиться: ${left} / ${right}`);
  }
  // Секрет не остаётся ни в нормализованном тексте, ни тем более в хэше.
  const secret = fp('вход не работает token=SUPERSECRET123456');
  assert.equal(secret.normalizedMessage.includes('supersecret'), false);
  assert.equal(secret.normalizedMessage.includes('SUPERSECRET'), false);
  assert.match(secret.fingerprint, /^[0-9a-f]{64}$/);
});

test('fingerprint: экран входит в отпечаток, служебные поля — нет', () => {
  assert.notEqual(fp('одна и та же ошибка', 'line').fingerprint, fp('одна и та же ошибка', 'tabel').fingerprint);
  // reportId, автор, время и tech не участвуют: лишние ключи игнорируются.
  const plain = normalizeBugFingerprint({message: 'кнопка не работает', screen: 'line'});
  const noisy = normalizeBugFingerprint({
    message: 'кнопка не работает', screen: 'line',
    reportId: 'bug_' + 'b'.repeat(32), uid: 'u1', at: '2026-12-04T01:00:00Z',
    tech: {version: '1.17.48', console: [{x: 'SECRET'}]},
  });
  assert.deepEqual(noisy, plain);
  // Правило нормализации менялось (коды ошибок и секреты), поэтому версия
  // отпечатка поднята: старые отпечатки не сравниваются с новыми.
  assert.equal(FINGERPRINT_VERSION, 2);
  assert.equal(plain.normalizedMessage, 'кнопка не работает');
});

test('fingerprint: разные диагностические коды не склеиваются, случайный токен — да', () => {
  // R3: код ошибки из заглавных букв/цифр/подчёркиваний — это значимый текст,
  // а не случайный токен. Две разные ошибки обязаны дать разные отпечатки.
  const save = fp('ERR_SAVE_FAILED_TIMEOUT_4091');
  const load = fp('ERR_LOAD_FAILED_TIMEOUT_5002');
  assert.notEqual(save.fingerprint, load.fingerprint);
  assert.match(save.normalizedMessage, /err_save_failed_timeout_4091/);
  assert.match(load.normalizedMessage, /err_load_failed_timeout_5002/);
  assert.notEqual(fp('ERR_SAVE_FAILED_4091').fingerprint, fp('ERR_LOAD_FAILED_5002').fingerprint);
  // Настоящий случайный токен/хэш по-прежнему вырезается: смешанный регистр и
  // цифры — признак машинного значения, а не человеческого кода.
  const mixed = ['aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW', 'Zx9Yw8Vu7Ts6Rq5Po4Nm3Lk2Ji1Hg0Fe'];
  assert.equal(fp(`сбой ${mixed[0]}`).fingerprint, fp(`сбой ${mixed[1]}`).fingerprint);
  assert.equal(fp(`сбой ${mixed[0]}`).normalizedMessage.includes(mixed[0].toLowerCase()), false);
  // Длинный hex-хэш (нижний регистр + цифры) тоже остаётся изменчивым.
  assert.equal(fp('сбой 9f8e7d6c5b4a39281706f5e4d3c2b1a0').fingerprint,
    fp('сбой 0123456789abcdef0123456789abcdef').fingerprint);
});

test('normalizeBugMessage: секрет в заголовке Authorization и Bearer не попадает в текст', () => {
  // R4: значение токена из заголовка вырезается целиком, имя схемы остаётся
  // только меткой. Иначе секрет попадал бы в нормализованный текст.
  const auth = fp('ошибка при запросе authorization: Bearer SUPERSECRET123456');
  assert.equal(auth.normalizedMessage.includes('supersecret'), false);
  const bare = fp('ошибка при запросе Bearer abcdefSECRETvalue');
  assert.equal(bare.normalizedMessage.includes('abcdefsecretvalue'), false);
  // Значение не влияет на отпечаток: два разных секрета — одна ошибка.
  assert.equal(fp('ошибка authorization: Bearer AAA111').fingerprint,
    fp('ошибка authorization: Bearer BBB222').fingerprint);
});

test('normalizeBugMessage: пустой и служебный текст нормализуется предсказуемо', () => {
  assert.equal(normalizeBugMessage('!!!!!'), '');
  assert.equal(normalizeBugMessage('...'), '');
  assert.equal(normalizeBugMessage(null), '');
  assert.equal(normalizeBugMessage('  Тест   ТЕСТ  '), 'тест тест');
});

test('classifyBugNoise: карантин только для уверенно пустого или служебного текста', () => {
  assert.deepEqual(classifyBugNoise({message: '!!!!!'}), {noise: true, reason: NOISE_REASONS.empty});
  assert.deepEqual(classifyBugNoise({message: 'аааааа'}), {noise: true, reason: NOISE_REASONS.repeated});
  assert.deepEqual(classifyBugNoise({message: 'тест тест тест'}), {noise: true, reason: NOISE_REASONS.repeated});
  assert.deepEqual(classifyBugNoise({message: 'тест проверка'}), {noise: true, reason: NOISE_REASONS.junk});
  // Неуверенное — обычная жалоба: короткий стек и диагностический код не шум.
  for (const message of [
    'TypeError: x is undefined',
    'ERR_42',
    'at foo (app.js:1:2)',
    'не открывается таблица',
    '500 при сохранении смены',
  ]) {
    assert.deepEqual(classifyBugNoise({message}), {noise: false, reason: null}, `не шум: ${message}`);
  }
  // Пожелание плана не шум ни при каком тексте.
  assert.deepEqual(classifyBugNoise({message: '!!!!!', kind: 'plan'}), {noise: false, reason: null});
});

// ───────────────── поддельный пул: ветки хранилища ─────────────────

const reportId = () => 'bug_' + 'a'.repeat(32);

function fakePool(options = {}) {
  const store = {
    user: options.user ?? {
      uid: 'u_author', email: 'u@test.local', display_name: 'Илья', role: 'admin', status: 'active', profile: {},
    },
    receipts: new Map(),
    reports: new Map(options.reports ?? []),
    quarantine: new Map(options.quarantine ?? []),
    events: [],
    calls: [],
    repeatLocks: 0,
    duplicate: options.duplicate ?? null,
    seq: 0,
  };
  const textOf = sql => String(sql).replace(/\s+/g, ' ').trim();

  const client = {
    release() {},
    async query(sql, params = []) {
      const text = textOf(sql);
      store.calls.push({sql: text, params});
      if (text === 'COMMIT' || text === 'ROLLBACK') return {rows: [], rowCount: 0};
      if (/^(BEGIN|SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)/.test(text)) return {rows: [], rowCount: 0};
      if (text.includes('FROM app_users WHERE uid=$1')) return {rows: [store.user], rowCount: 1};
      if (text.includes('pg_advisory_xact_lock_shared')) return {rows: [{pg_advisory_xact_lock_shared: null}], rowCount: 1};
      if (text.includes('pg_advisory_xact_lock(hashtext($1))')) {
        store.repeatLocks += 1;
        return {rows: [{pg_advisory_xact_lock: null}], rowCount: 1};
      }
      if (text.includes('FROM bug_service_state')) return {rows: [], rowCount: 0};
      if (text.startsWith('INSERT INTO bug_report_receipts')) {
        const [operation_id, uid, request_hash] = params;
        if (store.receipts.has(operation_id)) return {rows: [], rowCount: 0};
        store.receipts.set(operation_id, {uid, request_hash, result: {}});
        return {rows: [{operation_id}], rowCount: 1};
      }
      if (text.includes('FROM bug_report_receipts WHERE operation_id=$1')) {
        const row = store.receipts.get(params[0]);
        return {rows: row ? [{uid: row.uid, request_hash: row.request_hash, result: row.result}] : [], rowCount: row ? 1 : 0};
      }
      if (text.includes('UPDATE bug_report_receipts SET result=$2::jsonb')) {
        const row = store.receipts.get(params[0]);
        if (row) row.result = JSON.parse(params[1]);
        return {rows: [], rowCount: row ? 1 : 0};
      }
      if (text.includes('count(*) AS n FROM bug_reports WHERE workspace_id=$1 AND uid=$2')) {
        return {rows: [{n: '0'}], rowCount: 1};
      }
      // Выборка точного повтора (её легко спутать с NUMBER_QUERY — проверяем
      // по fingerprint в условии).
      if (text.includes('b.screen=$2 AND b.fingerprint=$3')) {
        return {rows: store.duplicate ? [store.duplicate] : [], rowCount: store.duplicate ? 1 : 0};
      }
      if (text.includes('UPDATE bug_reports SET repeat_count=repeat_count+1')) {
        const [, id, payload] = params;
        const row = store.reports.get(id);
        const parsed = JSON.parse(payload);
        if (!row) return {rows: [], rowCount: 0};
        row.repeat_count = Number(row.repeat_count || 1) + 1;
        // Новый код присылает весь усечённый массив повторов, старый — один
        // payload. Поддельный пул повторяет обе формы, чтобы тест на усечение
        // проверял именно то, что записано в строку.
        row.repeats = Array.isArray(parsed) ? parsed : [...(row.repeats || []), parsed];
        store.lastRepeats = row.repeats;
        return {rows: [{repeat_count: row.repeat_count}], rowCount: 1};
      }
      if (text.startsWith('INSERT INTO bug_reports')) {
        const row = {
          report_id: params[1], uid: params[2], author_name: params[3], author_role: params[4],
          screen: params[7], screen_title: params[8], kind: params[9], message: params[10],
          expected: params[11], plan_state: params[16], fingerprint: params[17],
          fingerprint_version: params[18], quarantined_at: params[19] ?? null,
          status: 'new', archived_at: null, group_id: null, repeat_count: 1, repeats: [],
          created_at: new Date(), updated_at: new Date(),
        };
        store.seq += 1;
        store.reports.set(row.report_id, row);
        return {rows: [{report_id: row.report_id}], rowCount: 1};
      }
      if (text.startsWith('INSERT INTO bug_quarantine')) {
        const [, id, source, reason, fingerprint, version, originalMessage, originalExpected, screen, kind] = params;
        store.quarantine.set(id, {
          report_id: id, source, reason, fingerprint, fingerprint_version: version,
          original_message: originalMessage, original_expected: originalExpected,
          original_screen: screen, original_kind: kind, state: 'quarantined',
        });
        return {rows: [{report_id: id}], rowCount: 1};
      }
      if (text.startsWith('SELECT * FROM bug_reports WHERE workspace_id=$1 AND report_id=$2')) {
        const row = store.reports.get(params[1]);
        return {rows: row ? [row] : [], rowCount: row ? 1 : 0};
      }
      if (text.startsWith("UPDATE bug_quarantine SET state='recovered'")) {
        const [, id, by, operationId] = params;
        const row = store.quarantine.get(id);
        if (!row || row.state !== 'quarantined') return {rows: [], rowCount: 0};
        Object.assign(row, {state: 'recovered', recovered_by: by, recover_operation_id: operationId});
        return {rows: [{report_id: id}], rowCount: 1};
      }
      if (text.startsWith('SELECT state FROM bug_quarantine')) {
        const row = store.quarantine.get(params[1]);
        return {rows: row ? [{state: row.state}] : [], rowCount: row ? 1 : 0};
      }
      if (text.startsWith('UPDATE bug_reports SET quarantined_at=NULL')) {
        const row = store.reports.get(params[1]);
        if (!row || row.quarantined_at === null) return {rows: [], rowCount: 0};
        row.quarantined_at = null;
        return {rows: [{status: row.status}], rowCount: 1};
      }
      if (text.startsWith('INSERT INTO bug_events')) {
        store.events.push({kind: params[4], title: params[6]});
        return {rows: [], rowCount: 1};
      }
      if (text.includes('JOIN bug_reports b')) return {rows: [{n: String(store.seq || 1)}], rowCount: 1};
      return {rows: [], rowCount: 0};
    },
  };

  return {
    store,
    pool: {
      async connect() { return client; },
      async query(sql, params = []) { return client.query(sql, params); },
    },
  };
}

const input = (extra = {}) => ({
  reportId: reportId(), kind: 'complaint', screen: 'line', screenTitle: 'Линия',
  message: 'не открывается таблица', expected: '', tech: {}, ...extra,
});

test('submit: уверенно пустой текст уходит в карантин, но строка жалобы сохраняется', async () => {
  const {pool, store} = fakePool();
  const body = input({message: '!!!!!', kind: 'error'});
  const result = await submitBugReport(pool, 'u_author', body);
  assert.equal(result.quarantined, true);
  assert.equal(result.reason, NOISE_REASONS.empty);
  assert.equal(store.reports.size, 1);
  const row = [...store.reports.values()][0];
  assert.notEqual(row.quarantined_at, null, 'пометка карантина на жалобе');
  assert.match(row.fingerprint, /^[0-9a-f]{64}$/);
  const quarantined = store.quarantine.get(row.report_id);
  assert.ok(quarantined, 'отдельная строка карантина');
  assert.equal(quarantined.original_message, '!!!!!', 'исходный текст не меняется');
  assert.equal(quarantined.source, 'auto', 'сбой приложения — автоловля');
  assert.equal(quarantined.reason, NOISE_REASONS.empty);
  assert.equal(quarantined.state, 'quarantined');
});

test('submit: обычный и короткий диагностический текст не карантинится', async () => {
  for (const message of ['не открывается таблица', 'ERR_42', 'TypeError: x is undefined']) {
    const {pool, store} = fakePool();
    const result = await submitBugReport(pool, 'u_author', input({message}));
    assert.equal(result.quarantined, undefined, `не карантин: ${message}`);
    assert.equal(store.quarantine.size, 0);
    assert.equal([...store.reports.values()][0].quarantined_at, null);
  }
});

test('submit: пожелание плана не дедуплицируется и не карантинится', async () => {
  const {pool, store} = fakePool({duplicate: {report_id: 'bug_' + 'd'.repeat(32), status: 'new', repeat_count: '1', number: '3'}});
  const result = await submitBugReport(pool, 'u_author', input({kind: 'plan', message: '!!!!!'}));
  assert.equal(result.duplicate, false);
  assert.equal(result.quarantined, undefined);
  assert.equal(store.repeatLocks, 0, 'advisory-lock повтора для плана не берётся');
  assert.equal(store.quarantine.size, 0);
  assert.equal(store.reports.size, 1);
});

test('submit: точный повтор не создаёт вторую карточку и увеличивает счётчик', async () => {
  const canonical = 'bug_' + 'd'.repeat(32);
  const {pool, store} = fakePool({
    duplicate: {report_id: canonical, status: 'new', repeat_count: '1', number: '3'},
  });
  const body = input({message: 'не открывается таблица'});
  const result = await submitBugReport(pool, 'u_author', body);
  assert.equal(result.duplicate, true);
  assert.equal(result.reportId, canonical);
  assert.equal(result.repeatCount, 2);
  assert.equal(store.repeatLocks, 1);
  assert.equal(store.reports.size, 0, 'вторая строка не создаётся');
  assert.equal(store.quarantine.size, 0);
  assert.equal(store.receipts.get(body.reportId).result.repeatCount, 2);
});

test('submit: повтор отсеянной шумовой жалобы честно помечается карантином', async () => {
  // D1: каноническая карточка уже в карантине. Повтор не должен выглядеть как
  // обычная принятая жалоба: человеку нельзя писать «отправлено», если текст
  // отложен как пустой или служебный.
  const canonical = 'bug_' + 'd'.repeat(32);
  const {pool, store} = fakePool({
    duplicate: {
      report_id: canonical, status: 'new', repeat_count: '1', number: '3',
      quarantined_at: new Date('2026-12-04T01:00:00Z'),
    },
  });
  const result = await submitBugReport(pool, 'u_author', input({message: '!!!!!', kind: 'error'}));
  assert.equal(result.duplicate, true);
  assert.equal(result.quarantined, true, 'повтор шума не выдаётся за обычную жалобу');
  assert.equal(result.reason, NOISE_REASONS.empty);
  assert.equal(store.quarantine.size, 0, 'второй строки карантина не появляется');
});

test('submit: массив повторов хранит только последние 20, счётчик не теряется', async () => {
  // R2: payload'ы повторов не растут без предела. Полная история — это
  // repeat_count, а не бесконечный массив в строке жалобы.
  const canonical = 'bug_' + 'd'.repeat(32);
  const seeded = Array.from({length: 20}, (_, index) => ({
    reportId: 'bug_' + String(index).padStart(32, '0'),
    at: `2026-12-0${(index % 9) + 1}T00:00:00.000Z`,
  }));
  const {pool, store} = fakePool({
    duplicate: {report_id: canonical, status: 'new', repeat_count: '20', number: '3', repeats: seeded},
    reports: [[canonical, {report_id: canonical, repeat_count: 20, repeats: seeded, status: 'new'}]],
  });
  const body = input({message: 'не открывается таблица'});
  const result = await submitBugReport(pool, 'u_author', body);
  assert.equal(result.repeatCount, 21, 'счётчик считает все повторы');
  assert.equal(store.lastRepeats.length, 20, 'в строке только последние 20 payload');
  assert.equal(store.lastRepeats.at(-1).reportId, body.reportId, 'новый повтор сохранён');
  assert.equal(store.lastRepeats[0].reportId, seeded[1].reportId, 'самый старый вытеснен');
});

test('recover: возвращает ту же строку в поток и идемпотентен по operationId', async () => {
  const id = 'bug_' + 'e'.repeat(32);
  const report = {
    report_id: id, uid: 'u_author', author_name: 'Илья', author_role: 'admin', screen: 'line',
    kind: 'complaint', message: '!!!!!', status: 'new', archived_at: null, group_id: null,
    repeat_count: 1, quarantined_at: new Date(), created_at: new Date(), updated_at: new Date(),
  };
  const {pool, store} = fakePool({
    reports: [[id, report]],
    quarantine: [[id, {report_id: id, state: 'quarantined', reason: NOISE_REASONS.empty}]],
  });
  const op = {id: 'op_recover_1', type: 'bug.recover', reportId: id};
  const first = await bugOperation(pool, 'u_author', op);
  assert.equal(first.result.reportId, id);
  assert.equal(first.result.quarantined, false);
  assert.equal(store.reports.get(id).quarantined_at, null);
  assert.equal(store.quarantine.get(id).state, 'recovered');
  assert.equal(store.quarantine.get(id).recover_operation_id, 'op_recover_1');
  assert.ok(store.events.some(event => event.kind === 'recovered'));

  // Повтор той же операции — та же квитанция, состояние не меняется.
  const replay = await bugOperation(pool, 'u_author', op);
  assert.equal(replay.replayed, true);
  assert.equal(replay.result.reportId, id);

  // Новая операция по уже восстановленной записи — устаревший recover.
  await assert.rejects(() => bugOperation(pool, 'u_author', {...op, id: 'op_recover_2'}), error => {
    assert.equal(error.code, 'bug-report-quarantine-stale');
    assert.equal(error.status, 409);
    return true;
  });
});

test('recover: запись вне карантина отклоняется, второй жалобы не появляется', async () => {
  const id = 'bug_' + 'f'.repeat(32);
  const {pool, store} = fakePool({
    reports: [[id, {report_id: id, status: 'new', archived_at: null, group_id: null,
      message: 'обычная жалоба', created_at: new Date(), updated_at: new Date()}]],
  });
  await assert.rejects(() => bugOperation(pool, 'u_author', {id: 'op_recover_3', type: 'bug.recover', reportId: id}), error => {
    assert.equal(error.code, 'bug-report-not-quarantined');
    assert.equal(error.status, 409);
    return true;
  });
  assert.equal(store.reports.size, 1, 'новая строка не создана');
});

test('операция над карантинной строкой запрещена, кроме bug.recover', async () => {
  // R1: отсеянная строка невидима в обычном списке. Если разрешить над ней
  // bug.launch/bug.cancel, статус поменяется, а сама строка останется скрытой.
  const id = 'bug_' + 'a'.repeat(32);
  const report = {
    report_id: id, uid: 'u_author', author_name: 'Илья', author_role: 'admin', screen: 'line',
    kind: 'complaint', message: '!!!!!', status: 'new', archived_at: null, group_id: null,
    repeat_count: 1, quarantined_at: new Date(), created_at: new Date(), updated_at: new Date(),
  };
  const {pool, store} = fakePool({
    reports: [[id, report]],
    quarantine: [[id, {report_id: id, state: 'quarantined', reason: NOISE_REASONS.empty}]],
  });
  for (const type of ['bug.launch', 'bug.cancel', 'bug.comment']) {
    const input = {id: `op_${type.replace('.', '_')}`, type, reportId: id};
    if (type === 'bug.comment') input.note = 'вернуть в работу';
    await assert.rejects(
      () => bugOperation(pool, 'u_author', input),
      error => {
        assert.equal(error.code, 'bug-report-quarantined', `${type} должен быть отклонён`);
        assert.equal(error.status, 409);
        return true;
      },
    );
  }
  assert.equal(store.reports.get(id).status, 'new', 'статус отсеянной строки не тронут');
  assert.notEqual(store.reports.get(id).quarantined_at, null, 'пометка карантина на месте');
  // Возврат — единственный разрешённый путь (проверяется отдельным тестом).
});

// ───────────── выдача карантина: сшивка с админкой (Task 6) ─────────────
//
// Админка рисует «Вернуть в работу» только тогда, когда сервер сам назвал
// операцию возврата (`restore_type`) и разрешил её (`restorable`). Раньше этих
// полей в выдаче не было, и путь `bug.recover` существовал, но был недоступен
// из интерфейса: кнопка не появлялась никогда.

const quarantineRow = (id, state, extra = {}) => ({
  report_id: id, state, source: 'manual', reason: NOISE_REASONS.empty,
  fingerprint: 'a'.repeat(64), fingerprint_version: FINGERPRINT_VERSION,
  original_message: '!!!!!', original_expected: null, original_screen: 'line',
  original_kind: 'complaint', created_at: new Date('2026-12-04T01:00:00Z'),
  recovered_at: state === 'recovered' ? new Date('2026-12-04T02:00:00Z') : null,
  recovered_by: state === 'recovered' ? 'u_admin' : null,
  author_name: 'Илья', author_role: 'worker', kind: 'complaint', screen_title: 'Линия',
  repeat_count: 1, last_seen: null, number: 7,
  ...extra,
});

// Поддельный пул только для readBugQuarantine: профиль админа, строки карантина
// и счётчики по состояниям. Ничего не пишет и не требует базы.
function quarantinePool(rows) {
  const calls = [];
  const client = {
    release() {},
    async query(sql, params = []) {
      const text = String(sql).replace(/\s+/g, ' ').trim();
      calls.push({sql: text, params});
      if (/^(BEGIN|COMMIT|ROLLBACK)/.test(text)) return {rows: [], rowCount: 0};
      if (text.includes('FROM app_users WHERE uid=$1')) {
        return {rows: [{uid: 'u_admin', email: 'a@test.local', display_name: 'Админ',
          role: 'admin', status: 'active', profile: {}}], rowCount: 1};
      }
      if (text.includes('FROM bug_quarantine q')) {
        const state = params[1];
        const list = state ? rows.filter(row => row.state === state) : rows;
        return {rows: list, rowCount: list.length};
      }
      if (text.includes('FROM bug_quarantine WHERE workspace_id=$1 GROUP BY state')) {
        const counts = new Map();
        for (const row of rows) counts.set(row.state, (counts.get(row.state) || 0) + 1);
        return {rows: [...counts].map(([state, n]) => ({state, n})), rowCount: counts.size};
      }
      return {rows: [], rowCount: 0};
    },
  };
  return {pool: {async connect() { return client; }}, calls};
}

test('выдача карантина: элемент называет операцию возврата, восстановленный — нет', async () => {
  const open = 'bug_' + 'a'.repeat(32);
  const done = 'bug_' + 'b'.repeat(32);
  const {pool} = quarantinePool([quarantineRow(open, 'quarantined'), quarantineRow(done, 'recovered')]);
  const data = await readBugQuarantine(pool, 'u_admin', {state: 'all'});
  const byId = new Map(data.items.map(item => [item.reportId, item]));
  const pending = byId.get(open);
  // Пока запись в карантине — админка получает и имя операции, и разрешение.
  assert.equal(pending.state, 'quarantined');
  assert.equal(pending.restore_type, 'bug.recover');
  assert.equal(pending.restorable, true);
  // Уже восстановленную вернуть нельзя: поля операции нет, разрешение false.
  const recovered = byId.get(done);
  assert.equal(recovered.state, 'recovered');
  assert.equal(recovered.restorable, false);
  assert.equal('restore_type' in recovered, false, 'для восстановленной операции возврата не предлагаем');
  // Второй тип операции не выдумывается: имя только одно и оно разрешено.
  assert.deepEqual([...new Set(data.items.map(item => item.restore_type).filter(Boolean))], ['bug.recover']);
});

test('выдача карантина: восстановленная запись остаётся в выдаче, но не в списке активных', async () => {
  const done = 'bug_' + 'c'.repeat(32);
  const {pool} = quarantinePool([quarantineRow(done, 'recovered')]);
  const data = await readBugQuarantine(pool, 'u_admin', {state: 'recovered'});
  assert.equal(data.items.length, 1);
  assert.equal(data.items[0].restorable, false);
  assert.equal(data.items[0].recoveredBy, 'u_admin');
  assert.equal(data.counts.recovered, 1);
  assert.equal(data.counts.quarantined, 0);
});

test('recover: не администратор получает 403 и состояние карантина не меняется', async () => {
  const id = 'bug_' + 'd'.repeat(32);
  const {pool, store} = fakePool({
    user: {uid: 'u_worker', email: 'w@test.local', display_name: 'Рабочий',
      role: 'worker', status: 'active', profile: {}},
    reports: [[id, {report_id: id, status: 'new', archived_at: null, group_id: null,
      message: '!!!!!', quarantined_at: new Date(), created_at: new Date(), updated_at: new Date()}]],
    quarantine: [[id, {report_id: id, state: 'quarantined', reason: NOISE_REASONS.empty}]],
  });
  await assert.rejects(
    () => bugOperation(pool, 'u_worker', {id: 'op_recover_worker', type: 'bug.recover', reportId: id}),
    error => {
      assert.equal(error.code, 'forbidden');
      assert.equal(error.status, 403);
      return true;
    },
  );
  assert.equal(store.quarantine.get(id).state, 'quarantined', 'карантин не тронут');
  assert.notEqual(store.reports.get(id).quarantined_at, null, 'пометка на жалобе не снята');
  assert.equal(store.receipts.size, 0, 'квитанция не выдана');
});
