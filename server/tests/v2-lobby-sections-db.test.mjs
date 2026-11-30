import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import pg from 'pg';
import {applyMigrationsThrough} from './helpers/isolated-db.mjs';
import {
  readLobbySections,
  readLobbySectionsAdmin,
  saveLobbySections,
} from '../src/lobby-sections-v2.mjs';
import {LOBBY_SECTIONS} from '../src/lobby-sections-rules.mjs';

// Настройка приветственного экрана по ролям (этап 3, design 2026-12-01, решение
// владельца 30.11.2026).
//
// Корень идёт по S25-базе и применяет 026–037 привилегированным bootstrap-
// соединением, как это делает выпуск; все проверки — от имени приложения.
//
// Проверяется контракт:
//   * сид миграции 037 идемпотентен и не возвращает изменения администратора;
//   * матрица по умолчанию повторяет поведение 1.12.0 (наблюдателю игры и чат
//     закрыты);
//   * настройка только сужает права: включённая клетка без вкладки ничего не
//     даёт, а игры наблюдателю не включаются никогда;
//   * ревизия защищает от молчаливой перезаписи (409), запись идёт одной
//     транзакцией и оставляет строку в `control_audit`;
//   * невалидные роль/раздел/тип — 400, не-администратор — 403.

const WORKSPACE = 'main_workspace';
const sqlFile = fileURLToPath(new URL('../sql/037_lobby_sections.sql', import.meta.url));

test('v2 lobby sections: defaults, narrowing, revision and audit', {skip: !process.env.TEST_DATABASE_URL}, async t => {
  const pool = new pg.Pool({connectionString: process.env.TEST_DATABASE_URL, max: 5});
  pool.on('error', () => {});
  const prefix = 'lobby_' + randomUUID().replaceAll('-', '');
  const ids = {
    admin: prefix + '_admin',
    master: prefix + '_master',
    viewer: prefix + '_viewer',
    foreman: prefix + '_foreman',
  };
  const actor = uid => ({uid, role: uid === ids.admin ? 'admin' : uid === ids.viewer ? 'viewer' : uid === ids.master ? 'master' : 'foreman'});

  try {
    await applyMigrationsThrough(37);
    await pool.query('INSERT INTO workspaces(id) VALUES ($1) ON CONFLICT(id) DO NOTHING', [WORKSPACE]);
    for (const [uid, name, role] of [
      [ids.admin, 'Администратор', 'admin'],
      [ids.master, 'Мастер', 'master'],
      [ids.viewer, 'Наблюдатель', 'viewer'],
      [ids.foreman, 'Прораб', 'foreman'],
    ]) {
      await pool.query(
        'INSERT INTO app_users(uid,email,display_name,role,status) VALUES($1,$2,$3,$4,$5)',
        [uid, `${uid}@example.test`, name, role, 'active'],
      );
    }
    // Права вкладок: у прораба они есть, у мастера нет — это и проверяет
    // правило «настройка не расширяет права».
    for (const action of ['tab_timesheet', 'tab_archive', 'tab_report', 'tab_line']) {
      await pool.query(
        'INSERT INTO role_permissions(role,action,allowed) VALUES($1,$2,true) ON CONFLICT DO NOTHING',
        ['foreman', action],
      );
    }

    await t.test('миграция 037 заполнила матрицу значениями по умолчанию', async () => {
      const {rows} = await pool.query(
        'SELECT role, section, allowed FROM lobby_sections WHERE workspace_id=$1',
        [WORKSPACE],
      );
      // 6 ролей × 9 разделов.
      assert.equal(rows.length, 54);
      const cell = (role, section) => rows.find(row => row.role === role && row.section === section)?.allowed;
      assert.equal(cell('admin', 'admin'), true);
      assert.equal(cell('admin', 'chat'), false);
      assert.equal(cell('admin', 'line'), false);
      assert.equal(cell('senior_foreman', 'admin'), false);
      assert.equal(cell('master', 'timesheet_history'), false);
      assert.equal(cell('viewer', 'games'), false);
      assert.equal(cell('viewer', 'chat'), false);
      assert.equal(cell('viewer', 'settings'), true);
      assert.equal(cell('viewer', 'online'), true);
      const state = (await pool.query(
        'SELECT revision FROM lobby_sections_state WHERE workspace_id=$1',
        [WORKSPACE],
      )).rows[0];
      assert.equal(Number(state.revision), 1);
    });

    await t.test('действующий набор: права роли И настройка', async () => {
      const admin = await readLobbySections(pool, actor(ids.admin), {workspaceId: WORKSPACE});
      assert.deepEqual(Object.keys(admin).sort(), ['format', 'revision', 'sections', 'version']);
      assert.equal(admin.format, 'samosval-lobby-sections');
      assert.equal(admin.version, 1);
      assert.deepEqual(admin.sections, [
        'games', 'timesheet_history', 'directories', 'history', 'settings', 'admin', 'online',
      ]);

      // У мастера вкладок нет: остаются игры, настройки и «кто онлайн».
      const master = await readLobbySections(pool, actor(ids.master), {workspaceId: WORKSPACE});
      assert.deepEqual(master.sections, ['games', 'settings', 'online']);

      // У прораба вкладки есть — разделы появляются.
      const foreman = await readLobbySections(pool, actor(ids.foreman), {workspaceId: WORKSPACE});
      assert.deepEqual(foreman.sections, [
        'games', 'timesheet_history', 'directories', 'history', 'settings', 'online',
      ]);

      // Наблюдатель: игры и чат не попадают, даже если их включить настройкой.
      const viewer = await readLobbySections(pool, actor(ids.viewer), {workspaceId: WORKSPACE});
      assert.deepEqual(viewer.sections, ['settings', 'online']);
    });

    await t.test('матрица админки: все роли и разделы, не-админу 403', async () => {
      const matrix = await readLobbySectionsAdmin(pool, actor(ids.admin), {workspaceId: WORKSPACE});
      assert.equal(matrix.format, 'samosval-lobby-sections-admin');
      assert.deepEqual(matrix.sections, [...LOBBY_SECTIONS]);
      assert.equal(matrix.revision, 1);
      for (const role of ['admin', 'senior_foreman', 'foreman', 'master', 'lopater', 'viewer']) {
        assert.deepEqual(Object.keys(matrix.roles[role]).sort(), [...LOBBY_SECTIONS].sort(), role);
      }
      assert.equal(matrix.roles.viewer.games, false);
      await assert.rejects(
        readLobbySectionsAdmin(pool, actor(ids.master), {workspaceId: WORKSPACE}),
        error => error.name === 'V2Error' && error.code === 'forbidden' && error.status === 403,
      );
    });

    await t.test('сохранение: 403 не-админу, 400 на плохие поля, 409 на старую ревизию', async () => {
      const changes = [{role: 'master', section: 'games', allowed: false}];
      await assert.rejects(
        saveLobbySections(pool, actor(ids.master), {workspaceId: WORKSPACE, revision: 1, changes}),
        error => error.name === 'V2Error' && error.code === 'forbidden' && error.status === 403,
      );
      for (const body of [
        {revision: 1, changes: [{role: 'nobody', section: 'games', allowed: false}]},
        {revision: 1, changes: [{role: 'master', section: 'unknown', allowed: false}]},
        {revision: 1, changes: [{role: 'master', section: 'games', allowed: 'no'}]},
        {revision: 1, changes: []},
        {revision: '1', changes},
        {revision: 1, changes: [{role: 'master', section: 'games', allowed: false}, {role: 'master', section: 'games', allowed: true}]},
      ]) {
        await assert.rejects(
          saveLobbySections(pool, actor(ids.admin), {workspaceId: WORKSPACE, ...body}),
          error => error.name === 'V2Error' && error.code === 'invalid-command' && error.status === 400,
          JSON.stringify(body),
        );
      }
      await assert.rejects(
        saveLobbySections(pool, actor(ids.admin), {workspaceId: WORKSPACE, revision: 99, changes}),
        error => error.name === 'V2Error' && error.code === 'revision-conflict'
          && error.status === 409
          && error.details.expectedRevision === 99
          && error.details.actualRevision === 1,
      );
      // Ничего не записалось: ревизия и клетка прежние.
      const state = (await pool.query(
        'SELECT revision FROM lobby_sections_state WHERE workspace_id=$1',
        [WORKSPACE],
      )).rows[0];
      assert.equal(Number(state.revision), 1);
    });

    await t.test('сохранение меняет матрицу, повышает ревизию и пишет аудит', async () => {
      const changes = [
        {role: 'master', section: 'games', allowed: false},
        {role: 'viewer', section: 'games', allowed: true},
        {role: 'viewer', section: 'chat', allowed: true},
        {role: 'master', section: 'timesheet_history', allowed: true},
      ];
      const saved = await saveLobbySections(pool, actor(ids.admin), {
        workspaceId: WORKSPACE, revision: 1, changes,
      });
      assert.deepEqual(saved, {
        format: 'samosval-lobby-sections-admin',
        version: 1,
        revision: 2,
        changed: changes,
      });
      const rows = (await pool.query(
        'SELECT role, section, allowed FROM lobby_sections WHERE workspace_id=$1',
        [WORKSPACE],
      )).rows;
      const cell = (role, section) => rows.find(row => row.role === role && row.section === section)?.allowed;
      assert.equal(cell('master', 'games'), false);
      assert.equal(cell('master', 'timesheet_history'), true);
      assert.equal(cell('viewer', 'games'), true);
      assert.equal(cell('viewer', 'chat'), true);

      // Настройка не расширяет: у мастера нет вкладки табеля, а игры и чат
      // наблюдателю закрыты жёстко, даже включённой клеткой.
      const master = await readLobbySections(pool, actor(ids.master), {workspaceId: WORKSPACE});
      assert.deepEqual(master.sections, ['settings', 'online']);
      const viewer = await readLobbySections(pool, actor(ids.viewer), {workspaceId: WORKSPACE});
      assert.deepEqual(viewer.sections, ['settings', 'online']);

      const audit = (await pool.query(
        "SELECT operation_id, uid, type, before_data, after_data FROM control_audit WHERE workspace_id=$1 AND type='lobby.sections' ORDER BY created_at DESC LIMIT 1",
        [WORKSPACE],
      )).rows[0];
      assert.ok(audit, 'строка аудита записана');
      assert.equal(audit.uid, ids.admin);
      assert.equal(audit.operation_id, 'lobby_sections_2');
      assert.equal(audit.before_data.revision, 1);
      assert.equal(audit.after_data.revision, 2);
      assert.deepEqual(audit.before_data.changes, [
        {role: 'master', section: 'games', allowed: true},
        {role: 'viewer', section: 'games', allowed: false},
        {role: 'viewer', section: 'chat', allowed: false},
        {role: 'master', section: 'timesheet_history', allowed: false},
      ]);
      assert.deepEqual(audit.after_data.changes, changes);

      const matrix = await readLobbySectionsAdmin(pool, actor(ids.admin), {workspaceId: WORKSPACE});
      assert.equal(matrix.revision, 2);
      assert.equal(matrix.roles.master.games, false);
    });

    await t.test('повторный прогон 037 не возвращает изменения администратора', async () => {
      const sql = await readFile(sqlFile, 'utf8');
      // Повтор миграции — это DDL, роли приложения он недоступен; гоняем тем же
      // привилегированным соединением, что и выпуск.
      const sqlPool = process.env.SAMOSVAL_TEST_BOOTSTRAP_URL
        ? new pg.Pool({connectionString: process.env.SAMOSVAL_TEST_BOOTSTRAP_URL, max: 1})
        : pool;
      try {
        await sqlPool.query(sql);
        await sqlPool.query(sql);
      } finally {
        if (sqlPool !== pool) await sqlPool.end();
      }
      const state = (await pool.query(
        'SELECT revision FROM lobby_sections_state WHERE workspace_id=$1',
        [WORKSPACE],
      )).rows[0];
      assert.equal(Number(state.revision), 2);
      const cell = (await pool.query(
        'SELECT allowed FROM lobby_sections WHERE workspace_id=$1 AND role=$2 AND section=$3',
        [WORKSPACE, 'master', 'games'],
      )).rows[0];
      assert.equal(cell.allowed, false);
      // Новых строк не появилось.
      const count = (await pool.query(
        'SELECT count(*)::int AS n FROM lobby_sections WHERE workspace_id=$1',
        [WORKSPACE],
      )).rows[0];
      assert.equal(count.n, 54);
    });
  } finally {
    await pool.query('DELETE FROM control_audit WHERE workspace_id=$1 AND type=$2', [WORKSPACE, 'lobby.sections']).catch(() => {});
    await pool.query('DELETE FROM lobby_sections WHERE workspace_id=$1', [WORKSPACE]).catch(() => {});
    await pool.query('DELETE FROM lobby_sections_state WHERE workspace_id=$1', [WORKSPACE]).catch(() => {});
    await pool.query('DELETE FROM app_users WHERE uid = ANY($1::text[])', [Object.values(ids)]).catch(() => {});
    await pool.query("DELETE FROM role_permissions WHERE role='foreman' AND action = ANY($1::text[])", [
      ['tab_timesheet', 'tab_archive', 'tab_report', 'tab_line'],
    ]).catch(() => {});
    await pool.end();
  }
});
