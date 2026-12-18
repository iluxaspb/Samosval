import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import pg from 'pg';

import {applyMigrationsThrough, hasPrivilegedSetup} from './helpers/isolated-db.mjs';
import {bugOperation, readBugQuarantine, readBugReports, submitBugReport} from '../src/bug-store.mjs';
import {FINGERPRINT_VERSION, NOISE_REASONS, normalizeBugFingerprint} from '../src/bug-rules.mjs';

// Текст миграции проверяется без базы: повторный запуск безопасен, guard не
// пускает файл в рабочую базу, а уникального индекса по отпечатку нет —
// одинаковый текст легален, решение ограничено экраном и окном 24 часа.
test('миграция 055: идемпотентна, guard — две тестовые базы, без unique по fingerprint', () => {
  const sql = readFileSync(new URL('../sql/055_bug_dedupe_quarantine.sql', import.meta.url), 'utf8');
  assert.match(sql, /ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS fingerprint text/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS repeat_count integer NOT NULL DEFAULT 1/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS last_seen timestamptz/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS quarantined_at timestamptz/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS bug_quarantine/);
  assert.match(sql, /PRIMARY KEY \(workspace_id, report_id\)/);
  assert.match(sql, /FOREIGN KEY \(workspace_id, report_id\)/);
  assert.match(sql, /source IN \('manual','auto'\)/);
  assert.match(sql, /state IN \('quarantined','recovered'\)/);
  assert.match(sql, /current_database\(\)/);
  assert.doesNotMatch(sql, /DROP TABLE/);
  assert.doesNotMatch(sql, /CREATE UNIQUE INDEX[^;]*fingerprint/i, 'unique по fingerprint запрещён');
});

// Точный повтор и карантин на настоящей тестовой базе (Task 5).
// Юнит-проверки с поддельным пулом живут в bug-dedupe-quarantine.test.mjs;
// здесь проверяется PostgreSQL: advisory-lock сериализует одновременные
// отправки, repeat_count не задваивается, карантин не попадает в список и
// возвращается той же строкой.
//
// Схему доводим до 055 привилегированным bootstrap-соединением: цель стенда
// клонируется из шаблона S24, и колонок/таблицы 055 в нём ещё нет.
// Без TEST_DATABASE_URL файл не запускался — это отдельный DB-прогон на
// изолированном стенде (см. отчёт задачи).
let schemaReady = null;
const ensureSchema = () => schemaReady ??= (hasPrivilegedSetup() ? applyMigrationsThrough(55) : Promise.resolve([]));

const workspace = process.env.WORKSPACE_ID || 'main_workspace';
const uid = prefix => `${prefix}_${randomUUID().replaceAll('-', '')}`;
const reportId = () => 'bug_' + randomUUID().replaceAll('-', '');

async function withStore(run) {
  await ensureSchema();
  const pool = new pg.Pool({connectionString: process.env.TEST_DATABASE_URL, max: 4});
  const adminUid = uid('bug_dedupe_admin');
  const authorUid = uid('bug_dedupe_author');
  const otherUid = uid('bug_dedupe_other');
  const created = [];
  // Личное право на кнопку 🐞 (bug-rules.mjs, isBugReporterAllowed): админ
  // может всё, обычному пользователю право выдаётся в profile.bugReport.
  // Предмет этого файла — дедупликация и карантин, а не проверка права
  // (она в bug-rules.test.mjs), поэтому фикстура сразу даёт авторам право.
  const reporterProfile = JSON.stringify({bugReport: true});
  try {
    await pool.query("INSERT INTO app_users(uid,email,display_name,role,status) VALUES ($1,$2,$3,'admin','active')",
      [adminUid, adminUid + '@test.local', 'Админ Повтора']);
    await pool.query("INSERT INTO app_users(uid,email,display_name,role,status,profile) VALUES ($1,$2,$3,'worker','active',$4::jsonb)",
      [authorUid, authorUid + '@test.local', 'Автор Повтора', reporterProfile]);
    await pool.query("INSERT INTO app_users(uid,email,display_name,role,status,profile) VALUES ($1,$2,$3,'worker','active',$4::jsonb)",
      [otherUid, otherUid + '@test.local', 'Второй Автор', reporterProfile]);
    return await run({pool, adminUid, authorUid, otherUid, created});
  } finally {
    await pool.query('DELETE FROM bug_events WHERE actor_uid=ANY($1::text[]) OR report_id=ANY($1::text[])',
      [[adminUid, authorUid, otherUid], created]).catch(() => {});
    await pool.query('DELETE FROM bug_reports WHERE uid=ANY($1::text[])', [[adminUid, authorUid, otherUid]]).catch(() => {});
    await pool.query('DELETE FROM bug_report_receipts WHERE operation_id=ANY($1::text[])', [created]).catch(() => {});
    await pool.query('DELETE FROM app_users WHERE uid=ANY($1::text[])', [[adminUid, authorUid, otherUid]]).catch(() => {});
    await pool.end();
  }
}

const body = (extra = {}) => ({
  reportId: reportId(), kind: 'complaint', screen: 'line', screenTitle: 'Линия',
  message: 'не открывается таблица сохранения', expected: '', tech: {}, ...extra,
});

const rowsOf = async (pool, id) => (await pool.query(
  'SELECT report_id,message,repeat_count,repeats,quarantined_at,fingerprint,fingerprint_version FROM bug_reports WHERE report_id=$1', [id],
)).rows[0];

test('bug.repeat: точный повтор другого автора того же экрана — одна карточка и счётчик 2', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withStore(async ({pool, authorUid, otherUid, created}) => {
    const first = body();
    const second = body();
    created.push(first.reportId, second.reportId);
    const one = await submitBugReport(pool, authorUid, first);
    const two = await submitBugReport(pool, otherUid, second);
    assert.equal(one.duplicate, false);
    assert.equal(two.duplicate, true, 'повтор не создаёт вторую карточку');
    assert.equal(two.reportId, one.reportId);
    assert.equal(two.repeatCount, 2);
    const row = await rowsOf(pool, one.reportId);
    assert.equal(Number(row.repeat_count), 2);
    assert.equal(row.repeats.length, 1, 'минимальный payload повтора сохранён');
    assert.equal(row.repeats[0].reportId, second.reportId, 'id повторной отправки сохранён');
    assert.equal(row.repeats[0].uid, otherUid);
    assert.equal(row.message, first.message, 'исходный текст карточки не переписан');
    assert.equal(row.fingerprint, normalizeBugFingerprint({message: first.message, screen: first.screen}).fingerprint);
    assert.equal(Number(row.fingerprint_version), FINGERPRINT_VERSION);
    const count = await pool.query('SELECT count(*)::int AS n FROM bug_reports WHERE report_id=$1', [one.reportId]);
    assert.equal(count.rows[0].n, 1);
    const stored = await pool.query('SELECT repeat_count,last_seen FROM bug_reports WHERE report_id=$1', [one.reportId]);
    assert.notEqual(stored.rows[0].last_seen, null);
  });
});

test('bug.repeat: тот же текст на другом экране — отдельная карточка', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withStore(async ({pool, authorUid, otherUid, created}) => {
    const first = body();
    const second = body({screen: 'tabel', screenTitle: 'Табель'});
    created.push(first.reportId, second.reportId);
    const one = await submitBugReport(pool, authorUid, first);
    const two = await submitBugReport(pool, otherUid, second);
    assert.equal(two.duplicate, false);
    assert.notEqual(two.reportId, one.reportId);
  });
});

test('bug.repeat: одновременная отправка не задваивает счётчик', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withStore(async ({pool, authorUid, otherUid, created}) => {
    const first = body();
    const second = body();
    created.push(first.reportId, second.reportId);
    const [one, two] = await Promise.all([
      submitBugReport(pool, authorUid, first),
      submitBugReport(pool, otherUid, second),
    ]);
    const canonical = one.duplicate ? one.reportId : two.reportId;
    const rows = await pool.query('SELECT repeat_count FROM bug_reports WHERE report_id=$1', [canonical]);
    assert.equal(rows.rows.length, 1, 'ровно одна карточка');
    assert.equal(Number(rows.rows[0].repeat_count), 2, 'счётчик ровно 2, без двойного инкремента');
  });
});

test("bug.plan: пожелание исключено из dedupe и quarantine", {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withStore(async ({pool, authorUid, created}) => {
    const first = body({kind: 'plan', screen: 'tabel', message: 'хочу липкую шапку в таблице'});
    const second = body({kind: 'plan', screen: 'tabel', message: 'хочу липкую шапку в таблице'});
    created.push(first.reportId, second.reportId);
    const one = await submitBugReport(pool, authorUid, first);
    const two = await submitBugReport(pool, authorUid, second);
    assert.equal(one.duplicate, false);
    assert.equal(two.duplicate, false, 'план не дедуплицируется');
    assert.notEqual(one.reportId, two.reportId);
    const rows = await pool.query('SELECT count(*)::int AS n FROM bug_reports WHERE report_id=ANY($1::text[])',
      [[first.reportId, second.reportId]]);
    assert.equal(rows.rows[0].n, 2);
    const quarantine = await pool.query('SELECT count(*)::int AS n FROM bug_quarantine WHERE report_id=ANY($1::text[])',
      [[first.reportId, second.reportId]]);
    assert.equal(quarantine.rows[0].n, 0, 'план не карантинится');
  });
});

test('bug.quarantine: пустой текст отложен отдельно, не в списке и не в «новых»', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withStore(async ({pool, adminUid, authorUid, created}) => {
    const junk = body({message: '!!!!!'});
    const normal = body({message: 'не открывается таблица сохранения'});
    created.push(junk.reportId, normal.reportId);
    const quarantined = await submitBugReport(pool, authorUid, junk);
    const kept = await submitBugReport(pool, authorUid, normal);
    assert.equal(quarantined.quarantined, true);
    assert.equal(quarantined.reason, NOISE_REASONS.empty);
    assert.equal(kept.quarantined, undefined);

    const row = await rowsOf(pool, quarantined.reportId);
    assert.notEqual(row.quarantined_at, null);
    const details = await pool.query('SELECT * FROM bug_quarantine WHERE report_id=$1', [quarantined.reportId]);
    assert.equal(details.rows.length, 1);
    assert.equal(details.rows[0].original_message, '!!!!!', 'исходный текст сохранён');
    assert.equal(details.rows[0].source, 'manual');
    assert.equal(details.rows[0].reason, NOISE_REASONS.empty);
    assert.equal(details.rows[0].state, 'quarantined');

    const list = await readBugReports(pool, adminUid, {limit: 200});
    assert.equal(list.reports.some(report => report.report_id === quarantined.reportId), false,
      'карантин не попадает в обычный список');
    assert.ok(list.counts.quarantined >= 1, 'отдельный счётчик карантина есть');
    assert.ok(list.stats.quarantined >= 1);
    assert.equal(list.reports.some(report => report.report_id === kept.reportId), true);

    const quarantine = await readBugQuarantine(pool, adminUid, {state: 'quarantined', limit: 200});
    const item = quarantine.items.find(entry => entry.reportId === quarantined.reportId);
    assert.ok(item, 'карантин виден отдельной выдачей');
    assert.equal(item.originalMessage, '!!!!!');
    assert.equal(item.source, 'manual');
    assert.equal(item.reason, NOISE_REASONS.empty);
    assert.ok(quarantine.counts.quarantined >= 1);
  });
});

test('bug.quarantine: короткий стек и диагностический код — не шум', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withStore(async ({pool, authorUid, created}) => {
    for (const message of ['TypeError: x is undefined', 'ERR_42', 'at foo (app.js:1:2)']) {
      const input = body({message, reportId: reportId()});
      created.push(input.reportId);
      const result = await submitBugReport(pool, authorUid, input);
      assert.equal(result.quarantined, undefined, `не карантин: ${message}`);
      const row = await rowsOf(pool, result.reportId);
      assert.equal(row.quarantined_at, null);
    }
  });
});

test('bug.recover: возвращает ту же строку, не создаёт дубль, CAS против устаревшего recover', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withStore(async ({pool, adminUid, authorUid, created}) => {
    const junk = body({message: 'тест тест тест'});
    created.push(junk.reportId);
    const quarantined = await submitBugReport(pool, authorUid, junk);
    assert.equal(quarantined.quarantined, true);

    const op = {id: 'op_' + randomUUID().replaceAll('-', ''), type: 'bug.recover', reportId: quarantined.reportId};
    const recovered = await bugOperation(pool, adminUid, op);
    assert.equal(recovered.result.reportId, quarantined.reportId);
    assert.equal(recovered.result.quarantined, false);

    const row = await rowsOf(pool, quarantined.reportId);
    assert.equal(row.quarantined_at, null);
    const details = await pool.query('SELECT state,recovered_by,recover_operation_id FROM bug_quarantine WHERE report_id=$1',
      [quarantined.reportId]);
    assert.equal(details.rows[0].state, 'recovered');
    assert.equal(details.rows[0].recovered_by, adminUid);
    assert.equal(details.rows[0].recover_operation_id, op.id);

    // Та же операция — та же квитанция.
    const replay = await bugOperation(pool, adminUid, op);
    assert.equal(replay.replayed, true);

    // Другая операция по уже восстановленной записи — устаревший recover.
    await assert.rejects(
      () => bugOperation(pool, adminUid, {...op, id: 'op_' + randomUUID().replaceAll('-', '')}),
      error => {
        assert.equal(error.code, 'bug-report-quarantine-stale');
        assert.equal(error.status, 409);
        return true;
      },
    );

    // Вторая жалоба не появилась, а восстановленная снова видна в списке.
    const count = await pool.query('SELECT count(*)::int AS n FROM bug_reports WHERE report_id=$1', [quarantined.reportId]);
    assert.equal(count.rows[0].n, 1);
    const list = await readBugReports(pool, adminUid, {limit: 200});
    assert.equal(list.reports.some(report => report.report_id === quarantined.reportId), true);
  });
});
