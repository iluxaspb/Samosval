import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';

import {applyMigrationsThrough, hasPrivilegedSetup} from './helpers/isolated-db.mjs';
import {readBugServiceState, setBugServicePaused} from '../src/bug-service-state.mjs';
import {readBugService, setBugServicePause, submitBugReport} from '../src/bug-store.mjs';

// Единая пауза службы жалоб на настоящей тестовой базе (Task 4).
// Юнит-проверки с поддельным пулом живут в server/tests/bug-service-state.test.mjs;
// здесь проверяется именно PostgreSQL: advisory-lock сериализует приём и
// переключение паузы, квитанция и строка жалобы не появляются при отказе.
//
// Схему доводим до 055 привилегированным bootstrap-соединением: цель стенда
// клонируется из шаблона S24. Сама пауза живёт в 054; 055 нужна принятой
// жалобе — submitBugReport читает у неё repeat_count, quarantined_at и repeats.
// Без TEST_DATABASE_URL файл не запускался — это отдельный DB-прогон на
// изолированном стенде (см. отчёт задачи).
let schemaReady = null;
const ensureSchema = () => schemaReady ??= (hasPrivilegedSetup() ? applyMigrationsThrough(55) : Promise.resolve([]));

const workspace = process.env.WORKSPACE_ID || 'main_workspace';
const uid = prefix => `${prefix}_${randomUUID().replaceAll('-', '')}`;
const reportId = () => 'bug_' + randomUUID().replaceAll('-', '');

// submitBugReport берёт workspace из окружения процесса, поэтому уборка идёт
// по нашим идентификаторам, а не по чужому workspace.
async function withService(run) {
  await ensureSchema();
  const pool = new pg.Pool({connectionString: process.env.TEST_DATABASE_URL, max: 4});
  const adminUid = uid('bug_service_admin');
  const workerUid = uid('bug_service_worker');
  const created = [];
  try {
    await pool.query("INSERT INTO app_users(uid,email,display_name,role,status) VALUES ($1,$2,$3,'admin','active')",
      [adminUid, adminUid + '@test.local', 'Админ Паузы']);
    await pool.query("INSERT INTO app_users(uid,email,display_name,role,status) VALUES ($1,$2,$3,'worker','active')",
      [workerUid, workerUid + '@test.local', 'Работник Паузы']);
    await setBugServicePaused(pool, workspace, {paused: false, by: adminUid});
    return await run({pool, adminUid, workerUid, created});
  } finally {
    await pool.query('DELETE FROM bug_reports WHERE report_id=ANY($1::text[])', [created]).catch(() => {});
    await pool.query('DELETE FROM bug_report_receipts WHERE operation_id=ANY($1::text[])', [created]).catch(() => {});
    await pool.query('DELETE FROM bug_service_state WHERE workspace_id=$1', [workspace]).catch(() => {});
    await pool.query('DELETE FROM app_users WHERE uid=ANY($1::text[])', [[adminUid, workerUid]]).catch(() => {});
    await pool.end();
  }
}

const body = (extra = {}) => ({
  reportId: reportId(), kind: 'complaint', screen: 'line', screenTitle: 'Линия',
  message: 'жалоба из DB-теста паузы', expected: '', tech: {}, ...extra,
});

test('bug.service.pause: при паузе POST даёт 503 и не создаёт квитанцию и жалобу', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withService(async ({pool, adminUid, created}) => {
    await setBugServicePause(pool, adminUid, {paused: true, note: 'остановлено на ночь'});
    const input = body();
    created.push(input.reportId);
    await assert.rejects(() => submitBugReport(pool, adminUid, input), error => {
      assert.equal(error.code, 'bug-service-paused');
      assert.equal(error.status, 503);
      return true;
    });
    const receipts = await pool.query('SELECT count(*)::int AS n FROM bug_report_receipts WHERE operation_id=$1', [input.reportId]);
    assert.equal(receipts.rows[0].n, 0, 'квитанции нет');
    const reports = await pool.query('SELECT count(*)::int AS n FROM bug_reports WHERE report_id=$1', [input.reportId]);
    assert.equal(reports.rows[0].n, 0, 'строки жалобы нет');
  });
});

test('bug.service.pause: повтор принятой жалобы при паузе возвращает прежнюю квитанцию, второй строки нет', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withService(async ({pool, adminUid, created}) => {
    const input = body();
    created.push(input.reportId);
    const first = await submitBugReport(pool, adminUid, input);
    assert.equal(first.status, 'new');
    await setBugServicePause(pool, adminUid, {paused: true, note: 'стоп'});
    const again = await submitBugReport(pool, adminUid, input);
    assert.equal(again.replayed, true);
    assert.equal(again.number, first.number);
    const reports = await pool.query('SELECT count(*)::int AS n FROM bug_reports WHERE report_id=$1', [input.reportId]);
    assert.equal(reports.rows[0].n, 1, 'вторая жалоба не создана');
    // Play возвращает обычный приём: новая жалоба с новым reportId проходит.
    const played = await setBugServicePause(pool, adminUid, {paused: false});
    assert.equal(played.paused, false);
    assert.equal(played.pausedAt, null, 'время паузы очищено');
    const fresh = body({message: 'другая жалоба после снятия паузы'});
    created.push(fresh.reportId);
    const accepted = await submitBugReport(pool, adminUid, fresh);
    assert.equal(accepted.duplicate, false);
    assert.ok(accepted.number >= 1);
  });
});

test('bug.service.pause: не-администратор не читает и не переключает паузу', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withService(async ({pool, workerUid}) => {
    await assert.rejects(() => setBugServicePause(pool, workerUid, {paused: true}), error => error.status === 403);
    await assert.rejects(() => readBugService(pool, workerUid), error => error.status === 403);
    const state = await readBugServiceState(pool, workspace);
    assert.equal(state.paused, false, 'состояние не изменилось');
  });
});

test('bug.service.pause: два одновременных переключения сериализуются', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withService(async ({pool, adminUid}) => {
    const results = await Promise.allSettled([
      setBugServicePause(pool, adminUid, {paused: true, note: 'пауза'}),
      setBugServicePause(pool, adminUid, {paused: false}),
    ]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 2, 'оба нажатия выполнены');
    // Итог — одно из двух состояний целиком, без «пауза без времени».
    const state = await readBugServiceState(pool, workspace);
    if (state.paused) assert.ok(state.pausedAt > 0, 'у паузы есть время');
    else assert.equal(state.pausedAt, null, 'у снятой паузы нет времени');
  });
});

test('bug.service.pause: гонка приём-против-паузы даёт приём целиком или 503 без записи', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withService(async ({pool, adminUid, created}) => {
    const input = body();
    created.push(input.reportId);
    const [accepted, toggled] = await Promise.allSettled([
      submitBugReport(pool, adminUid, input),
      setBugServicePause(pool, adminUid, {paused: true, note: 'гонка'}),
    ]);
    assert.equal(toggled.status, 'fulfilled', 'переключение не упало');
    const reports = await pool.query('SELECT count(*)::int AS n FROM bug_reports WHERE report_id=$1', [input.reportId]);
    const receipts = await pool.query('SELECT count(*)::int AS n FROM bug_report_receipts WHERE operation_id=$1', [input.reportId]);
    if (accepted.status === 'fulfilled') {
      assert.equal(reports.rows[0].n, 1, 'принятая жалоба записана целиком');
      assert.equal(receipts.rows[0].n, 1, 'и квитанция тоже');
    } else {
      assert.equal(accepted.reason.code, 'bug-service-paused');
      assert.equal(reports.rows[0].n, 0, 'отказ не оставил строки');
      assert.equal(receipts.rows[0].n, 0, 'отказ не оставил квитанции');
    }
  });
});
