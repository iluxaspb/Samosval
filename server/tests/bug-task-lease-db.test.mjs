import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import pg from 'pg';

import {applyMigrationsThrough, hasPrivilegedSetup} from './helpers/isolated-db.mjs';
import {
  claimTask, setTaskSession, finishTask, releaseTask, readTaskLease, reconcileTask,
} from '../../tools/bug-task-lease.mjs';

// Текст миграции проверяется без базы: повторный запуск безопасен, состояния
// ограничены списком, guard не даёт применить файл к рабочей базе.
test('миграция 053 написана для повторного запуска и ограничивает состояния', () => {
  const sql = readFileSync(new URL('../sql/053_bug_task_lease.sql', import.meta.url), 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS bug_task_lease/);
  assert.match(sql, /workspace_id\s+text\s+PRIMARY KEY/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS bug_task_lease_state_idx/);
  assert.match(sql, /state IN \('free','claimed','running','integration_pending','safe_blocked','closed'\)/);
  assert.match(sql, /current_database\(\)/);
  assert.doesNotMatch(sql, /DROP TABLE/);
});

// Конкурентный слот активной задачи на настоящей тестовой базе (Task 3).
// Юнит-проверки с поддельным пулом живут в tools/bug-task-lease.test.mjs; здесь
// проверяется именно PostgreSQL-атомарность: row lock и уникальный ключ
// workspace. Файл не запускался без TEST_DATABASE_URL — это отдельный
// DB-прогон, который остаётся на изолированный стенд.
//
// Схему доводим до 053 привилегированным bootstrap-соединением: цель стенда
// клонируется из шаблона S24, и таблицы bug_task_lease в нём ещё нет.
let schemaReady = null;
const ensureSchema = () => schemaReady ??= (hasPrivilegedSetup() ? applyMigrationsThrough(53) : Promise.resolve([]));

const workspaceId = () => 'bug_task_lease_test_' + randomUUID().replaceAll('-', '');

async function withLease(run) {
  await ensureSchema();
  const pool = new pg.Pool({connectionString: process.env.TEST_DATABASE_URL, max: 4});
  const workspace = workspaceId();
  try {
    return await run({pool, workspace});
  } finally {
    await pool.query('DELETE FROM bug_task_lease WHERE workspace_id=$1', [workspace]).catch(() => {});
    await pool.end();
  }
}

const task = (extra = {}) => ({taskKey: 'single:work:r1', kind: 'work', reportIds: ['r1'], ...extra});

test('bug.task.lease: конкурентный claim даёт ровно одного победителя', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withLease(async ({pool, workspace}) => {
    const results = await Promise.all([
      claimTask(pool, workspace, task({taskKey: 'single:work:r1', reportIds: ['r1']})),
      claimTask(pool, workspace, task({taskKey: 'batch:bat_1:t1', kind: 'batch', reportIds: ['r2']})),
    ]);
    assert.equal(results.filter(result => result.won).length, 1, 'должен победить ровно один claim');
    const lease = await readTaskLease(pool, workspace);
    assert.equal(lease.state, 'claimed');
    // fencing_token — bigint: драйвер pg отдаёт его строкой, поэтому значение
    // сверяем числом. Number применяет claimTask в своём fencingToken, а
    // readTaskLease возвращает сырую строку колонки — её и приводим здесь.
    assert.equal(Number(lease.fencing_token), 1);
  });
});

test('bug.task.lease: устаревший fencing token не освобождает слот', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withLease(async ({pool, workspace}) => {
    const first = await claimTask(pool, workspace, task());
    assert.equal(first.won, true);
    await releaseTask(pool, workspace, first.fencingToken, 'закрыто');
    const second = await claimTask(pool, workspace, task({taskKey: 'single:work:r2', reportIds: ['r2']}));
    assert.equal(second.won, true);
    assert.equal(second.fencingToken, 2);

    const stale = await finishTask(pool, workspace, first.fencingToken, {state: 'closed', reason: 'старый владелец'});
    assert.equal(stale.updated, false, 'старый владелец не должен менять состояние');
    const lease = await readTaskLease(pool, workspace);
    assert.equal(Number(lease.fencing_token), 2);
    assert.equal(lease.state, 'claimed');
  });
});

test('bug.task.lease: unknown terminal держит слот в safe_blocked', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withLease(async ({pool, workspace}) => {
    const claim = await claimTask(pool, workspace, task());
    await setTaskSession(pool, workspace, claim.fencingToken, 'ses_unknown');
    const result = await reconcileTask(pool, workspace, {
      readState: async () => ({busy: false, terminal: false, outcome: 'runtime-value'}),
    });
    assert.equal(result.state, 'safe_blocked');
    const lease = await readTaskLease(pool, workspace);
    assert.equal(lease.state, 'safe_blocked');
    assert.match(lease.reason, /исход сессии не подтверждён/);
    assert.equal((await claimTask(pool, workspace, task({taskKey: 'other'}))).won, false);
  });
});

test('bug.task.lease: terminal + незавершённая интеграция держит слот', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withLease(async ({pool, workspace}) => {
    const claim = await claimTask(pool, workspace, task({taskKey: 'batch:bat_1:grp_1', kind: 'batch', reportIds: ['r1', 'r2']}));
    await setTaskSession(pool, workspace, claim.fencingToken, 'ses_1');
    const result = await reconcileTask(pool, workspace, {
      readState: async () => ({busy: false, terminal: true, outcome: 'succeeded'}),
    });
    assert.equal(result.state, 'integration_pending');
    assert.equal((await claimTask(pool, workspace, task({taskKey: 'single:work:r3', reportIds: ['r3']}))).won, false,
      'пока интеграция не закрыта, второй задачи быть не должно');

    await finishTask(pool, workspace, claim.fencingToken, {state: 'closed', reason: 'влито'});
    const next = await claimTask(pool, workspace, task({taskKey: 'single:work:r3', reportIds: ['r3']}));
    assert.equal(next.won, true);
    assert.equal(next.fencingToken, 2);
  });
});

test('bug.task.lease: cap>1 не даёт второй активной задачи', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  await withLease(async ({pool, workspace}) => {
    const first = await claimTask(pool, workspace, task(), {cap: 3});
    assert.equal(first.won, true);
    const second = await claimTask(pool, workspace, task({taskKey: 'other'}), {cap: 3});
    assert.equal(second.won, false);
    assert.equal(second.reason, 'busy');
  });
});
