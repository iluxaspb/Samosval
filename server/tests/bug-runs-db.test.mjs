import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';

import {applyMigrationsThrough, hasPrivilegedSetup} from './helpers/isolated-db.mjs';
import {cancelBugRun, readBugRun, requestBugRun} from '../src/bug-runs.mjs';
import {setBugServicePaused} from '../src/bug-service-state.mjs';

// Заявка на ручной запуск пачки на настоящей тестовой базе (решение владельца
// 04.12.2026). Проверяется именно PostgreSQL: одна активная заявка на
// workspace, отказ при паузе, права владельца, отмена до старта сессии.
//
// Схему доводим до 056 привилегированным bootstrap-соединением: цель стенда
// клонируется из шаблона, и таблицы bug_runs в нём ещё нет. Без
// TEST_DATABASE_URL файл не запускался — это отдельный DB-прогон.
let schemaReady = null;
const ensureSchema = () => schemaReady ??= (hasPrivilegedSetup() ? applyMigrationsThrough(63) : Promise.resolve([]));

const workspace = process.env.WORKSPACE_ID || 'main_workspace';
const uid = prefix => `${prefix}_${randomUUID().replaceAll('-', '')}`;
const reportId = () => 'bug_' + randomUUID().replaceAll('-', '');

async function withRun(run) {
  await ensureSchema();
  const pool = new pg.Pool({connectionString: process.env.TEST_DATABASE_URL, max: 4});
  const adminUid = uid('bug_run_admin');
  const workerUid = uid('bug_run_worker');
  const reports = [];
  try {
    await pool.query("INSERT INTO app_users(uid,email,display_name,role,status) VALUES ($1,$2,$3,'admin','active')",
      [adminUid, adminUid + '@test.local', 'Админ Пачки']);
    await pool.query("INSERT INTO app_users(uid,email,display_name,role,status) VALUES ($1,$2,$3,'worker','active')",
      [workerUid, workerUid + '@test.local', 'Работник Пачки']);
    await setBugServicePaused(pool, workspace, {paused: false, by: adminUid});
    return await run({pool, adminUid, workerUid, reports});
  } finally {
    await pool.query('DELETE FROM bug_runs WHERE workspace_id=$1', [workspace]).catch(() => {});
    await pool.query('DELETE FROM bug_reports WHERE report_id=ANY($1::text[])', [reports]).catch(() => {});
    await pool.query('DELETE FROM bug_service_state WHERE workspace_id=$1', [workspace]).catch(() => {});
    await pool.query('DELETE FROM app_users WHERE uid=ANY($1::text[])', [[adminUid, workerUid]]).catch(() => {});
    await pool.end();
  }
}

// Жалоба №75 (06.12.2026): выпуск — постоянная настройка службы. Тесты
// включают её перед заявкой, как это делает галочка в настройках.
async function setRelease(pool, on) {
  await pool.query('UPDATE bug_service_state SET auto_release=$2 WHERE workspace_id=$1', [workspace, on]);
}

// Готовая к работе жалоба: разобрана (checked), не в пачке, не в карантине.
async function addReady(pool, reports, extra = {}) {
  const id = reportId();
  reports.push(id);
  await pool.query(
    `INSERT INTO bug_reports(workspace_id, report_id, uid, author_name, author_role, screen, message, status, kind)
     VALUES ($1,$2,$3,'Автор','worker','line','жалоба из DB-теста пачки','checked','complaint')`,
    [workspace, id, uid('author')],
  );
  if (extra.quarantined) {
    await pool.query('UPDATE bug_reports SET quarantined_at=now() WHERE workspace_id=$1 AND report_id=$2', [workspace, id]);
  }
  if (extra.batch) {
    await pool.query('UPDATE bug_reports SET batch_id=$3 WHERE workspace_id=$1 AND report_id=$2', [workspace, id, extra.batch]);
  }
  if (extra.kind) {
    await pool.query('UPDATE bug_reports SET kind=$3 WHERE workspace_id=$1 AND report_id=$2', [workspace, id, extra.kind]);
  }
  return id;
}

test('bug.run: готовыми считаются только проверенные одиночные жалобы', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withRun(async ({pool, adminUid, reports}) => {
    const ready = await addReady(pool, reports);
    await addReady(pool, reports, {quarantined: true});
    await addReady(pool, reports, {batch: 'bat_x'});
    await addReady(pool, reports, {kind: 'plan'});
    const state = await readBugRun(pool, adminUid);
    assert.equal(state.ready, 1, 'в пачку идёт одна готовая жалоба');
    assert.equal(state.active, null);
    assert.equal(state.paused, false);
    const created = await requestBugRun(pool, adminUid);
    assert.equal(created.already, false);
    assert.equal(created.ready, 1);
    assert.deepEqual(created.run.count, 1);
    assert.equal(created.run.status, 'queued');
    assert.equal(created.run.release, false);
    // Состав зафиксирован: в заявке ровно та жалоба, что была готова.
    const {rows} = await pool.query('SELECT report_ids FROM bug_runs WHERE run_id=$1', [created.run.runId]);
    assert.deepEqual(rows[0].report_ids, [ready]);
  });
});

test('bug.run: второе нажатие не создаёт вторую заявку', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withRun(async ({pool, adminUid, reports}) => {
    await addReady(pool, reports);
    await setRelease(pool, true);
    const first = await requestBugRun(pool, adminUid);
    const second = await requestBugRun(pool, adminUid);
    assert.equal(first.already, false);
    assert.equal(second.already, true);
    assert.equal(second.run.runId, first.run.runId);
    assert.equal(second.run.release, true);
    const {rows} = await pool.query(
      "SELECT count(*)::int AS n FROM bug_runs WHERE workspace_id=$1 AND status IN ('queued','running')",
      [workspace],
    );
    assert.equal(rows[0].n, 1);
  });
});

test('bug.run: без готовых жалоб заявка не создаётся', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withRun(async ({pool, adminUid}) => {
    await assert.rejects(() => requestBugRun(pool, adminUid), error => error.code === 'no-ready-reports');
  });
});

test('bug.run: при паузе службы заявка отклоняется тем же кодом, что приём жалоб', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withRun(async ({pool, adminUid, reports}) => {
    await addReady(pool, reports);
    await setBugServicePaused(pool, workspace, {paused: true, by: adminUid});
    await assert.rejects(() => requestBugRun(pool, adminUid), error => error.code === 'bug-service-paused');
    const state = await readBugRun(pool, adminUid);
    assert.equal(state.paused, true);
    assert.equal(state.active, null);
  });
});

test('bug.run: работник не может ни читать, ни создавать заявку', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withRun(async ({pool, adminUid, workerUid, reports}) => {
    await addReady(pool, reports);
    await assert.rejects(() => readBugRun(pool, workerUid), error => error.code === 'forbidden');
    await assert.rejects(() => requestBugRun(pool, workerUid), error => error.code === 'forbidden');
    await assert.rejects(() => cancelBugRun(pool, workerUid), error => error.code === 'forbidden');
    // Заявку, созданную админом, работник не отменит.
    await requestBugRun(pool, adminUid);
    await assert.rejects(() => cancelBugRun(pool, workerUid), error => error.code === 'forbidden');
  });
});

test('bug.run: отмена возможна до старта и освобождает место для новой заявки', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withRun(async ({pool, adminUid, reports}) => {
    await addReady(pool, reports);
    const first = await requestBugRun(pool, adminUid);
    const cancelled = await cancelBugRun(pool, adminUid);
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.run.status, 'cancelled');
    // После отмены можно поставить новую заявку — уникальный индекс свободен.
    await setRelease(pool, true);
    const second = await requestBugRun(pool, adminUid);
    assert.equal(second.already, false);
    assert.notEqual(second.run.runId, first.run.runId);
    // Идущую сессию отменить нельзя: её останавливает пауза, а не удаление.
    // Ждущей заявки нет — снимать нечего.
    await pool.query("UPDATE bug_runs SET status='running' WHERE run_id=$1", [second.run.runId]);
    await assert.rejects(() => cancelBugRun(pool, adminUid), error => error.code === 'no-active-run');
  });
});

test('bug.run: пока пачка работает, следующая встаёт в очередь и не мешает идущей', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withRun(async ({pool, adminUid, reports}) => {
    const firstReady = await addReady(pool, reports);
    await setRelease(pool, true);
    const first = await requestBugRun(pool, adminUid);
    // Сессия начала работу: заявка running, её жалоба уже «в работе».
    await pool.query("UPDATE bug_runs SET status='running', started_at=now() WHERE run_id=$1", [first.run.runId]);
    await pool.query("UPDATE bug_reports SET status='working' WHERE workspace_id=$1 AND report_id=$2", [workspace, firstReady]);
    // Вторая готовая жалоба ждёт своей очереди.
    const secondReady = await addReady(pool, reports);
    await setRelease(pool, false);
    const second = await requestBugRun(pool, adminUid);
    assert.equal(second.already, false);
    assert.equal(second.queued, true, 'заявка встала в очередь, а не запустилась второй сессией');
    assert.equal(second.run.status, 'queued');
    assert.equal(second.run.release, false);
    const state = await readBugRun(pool, adminUid);
    assert.equal(state.active.runId, first.run.runId, 'идующая заявка осталась первой');
    assert.equal(state.active.status, 'running');
    assert.equal(state.next.runId, second.run.runId, 'следующая видна отдельно');
    assert.deepEqual(
      (await pool.query('SELECT report_ids FROM bug_runs WHERE run_id=$1', [second.run.runId])).rows[0].report_ids,
      [secondReady],
    );
    // Третья заявка не нужна: очередь уже занята.
    await setRelease(pool, true);
    const third = await requestBugRun(pool, adminUid);
    assert.equal(third.already, true);
    assert.equal(third.run.runId, second.run.runId);
    // Отмена снимает именно очередь, а идущая работа продолжается.
    const cancelled = await cancelBugRun(pool, adminUid);
    assert.equal(cancelled.run.runId, second.run.runId);
    const after = await readBugRun(pool, adminUid);
    assert.equal(after.active.status, 'running');
    assert.equal(after.next, null);
  });
});

test('bug.run: последняя закрытая заявка видна в состоянии', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withRun(async ({pool, adminUid, reports}) => {
    await addReady(pool, reports);
    const created = await requestBugRun(pool, adminUid);
    await pool.query(
      "UPDATE bug_runs SET status='done', note='готово', finished_at=now() WHERE run_id=$1",
      [created.run.runId],
    );
    const state = await readBugRun(pool, adminUid);
    assert.equal(state.active, null);
    assert.equal(state.last.status, 'done');
    assert.equal(state.last.note, 'готово');
    assert.equal(state.last.runId, created.run.runId);
  });
});
