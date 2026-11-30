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

// Настройка приветственного экрана по ролям (этап 3, design 2026-12-01;
// поправка владельца 01.12.2026).
//
// Корень идёт по S25-базе и применяет 026–036 привилегированным bootstrap-
// соединением. Миграцию 037 тест применяет сам — после того, как в
// `role_permissions` выставлены вкладки: именно из них 037 считает умолчания
// («табель/справочники/история — тем, у кого сейчас есть вкладка»).
//
// Проверяется контракт:
//   * умолчания повторяют 1.12.0: игры — всем (наблюдателю тоже), настройки и
//     «кто онлайн» — всем, чат — никому, админка — только admin;
//   * раздела `line` нет ни в списке, ни в матрице, ни в базе;
//   * настройка главная: включённый раздел виден без права, выключенный не
//     виден с правом; админку настройкой выдать нельзя;
//   * ревизия защищает от молчаливой перезаписи (409), запись идёт одной
//     транзакцией и оставляет строку в `control_audit`;
//   * невалидные роль/раздел/тип — 400, не-администратор — 403;
//   * повторный прогон 037 не возвращает изменения администратора.

const WORKSPACE = 'main_workspace';
const sqlFile = fileURLToPath(new URL('../sql/037_lobby_sections.sql', import.meta.url));

test('v2 lobby sections: defaults, main setting, revision and audit', {skip: !process.env.TEST_DATABASE_URL}, async t => {
  const pool = new pg.Pool({connectionString: process.env.TEST_DATABASE_URL, max: 5});
  pool.on('error', () => {});
  const prefix = 'lobby_' + randomUUID().replaceAll('-', '');
  const ids = {
    admin: prefix + '_admin',
    master: prefix + '_master',
    viewer: prefix + '_viewer',
    foreman: prefix + '_foreman',
  };
  const actor = uid => ({
    uid,
    role: uid === ids.admin ? 'admin' : uid === ids.viewer ? 'viewer' : uid === ids.master ? 'master' : 'foreman',
  });

  try {
    // 037 считает умолчания по вкладкам роли, поэтому вкладки ставятся до неё.
    await applyMigrationsThrough(36);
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
    for (const [role, action] of [
      ['foreman', 'tab_archive'],
      ['foreman', 'tab_report'],
      ['master', 'tab_timesheet'],
      ['viewer', 'tab_archive'],
    ]) {
      await pool.query(
        'INSERT INTO role_permissions(role,action,allowed) VALUES($1,$2,true) ON CONFLICT DO NOTHING',
        [role, action],
      );
    }
    await applyMigrationsThrough(37);

    await t.test('миграция 037 заполнила матрицу по вкладкам и без раздела line', async () => {
      const {rows} = await pool.query(
        'SELECT role, section, allowed FROM lobby_sections WHERE workspace_id=$1',
        [WORKSPACE],
      );
      // 6 ролей × 8 разделов.
      assert.equal(rows.length, 48);
      assert.equal(rows.some(row => row.section === 'line'), false);
      const cell = (role, section) => rows.find(row => row.role === role && row.section === section)?.allowed;
      // Игры — всем, включая наблюдателя (поправка 01.12.2026).
      for (const role of ['admin', 'senior_foreman', 'foreman', 'master', 'lopater', 'viewer']) {
        assert.equal(cell(role, 'games'), true, `games: ${role}`);
        assert.equal(cell(role, 'settings'), true, `settings: ${role}`);
        assert.equal(cell(role, 'online'), true, `online: ${role}`);
        assert.equal(cell(role, 'chat'), false, `chat: ${role}`);
      }
      // Админка — только admin.
      assert.equal(cell('admin', 'admin'), true);
      for (const role of ['senior_foreman', 'foreman', 'master', 'lopater', 'viewer']) {
        assert.equal(cell(role, 'admin'), false, `admin: ${role}`);
      }
      // Вкладки роли задают умолчания для табеля, справочников и истории.
      assert.equal(cell('foreman', 'directories'), true, 'tab_archive у прораба');
      assert.equal(cell('foreman', 'history'), true, 'tab_report у прораба');
      assert.equal(cell('foreman', 'timesheet_history'), true, 'табель прораба — правило роли');
      assert.equal(cell('master', 'timesheet_history'), true, 'tab_timesheet у мастера');
      assert.equal(cell('master', 'directories'), false);
      assert.equal(cell('master', 'history'), false);
      assert.equal(cell('viewer', 'directories'), true, 'tab_archive у наблюдателя');
      assert.equal(cell('viewer', 'history'), false);
      const state = (await pool.query(
        'SELECT revision FROM lobby_sections_state WHERE workspace_id=$1',
        [WORKSPACE],
      )).rows[0];
      assert.equal(Number(state.revision), 1);
    });

    await t.test('действующий набор равен настройке, а не матрице прав', async () => {
      const admin = await readLobbySections(pool, actor(ids.admin), {workspaceId: WORKSPACE});
      assert.deepEqual(Object.keys(admin).sort(), ['format', 'revision', 'sections', 'version']);
      assert.equal(admin.format, 'samosval-lobby-sections');
      assert.equal(admin.version, 1);
      assert.deepEqual(admin.sections, [
        'games', 'timesheet_history', 'directories', 'history', 'settings', 'admin', 'online',
      ]);

      // У мастера вкладки табеля хватает только на табель: остальных прав нет,
      // но настройка главная — видно ровно то, что включено.
      const master = await readLobbySections(pool, actor(ids.master), {workspaceId: WORKSPACE});
      assert.deepEqual(master.sections, ['games', 'timesheet_history', 'settings', 'online']);

      const foreman = await readLobbySections(pool, actor(ids.foreman), {workspaceId: WORKSPACE});
      assert.deepEqual(foreman.sections, [
        'games', 'timesheet_history', 'directories', 'history', 'settings', 'online',
      ]);

      // Наблюдатель: игры видны (новая настройка), чата и админки нет.
      const viewer = await readLobbySections(pool, actor(ids.viewer), {workspaceId: WORKSPACE});
      assert.deepEqual(viewer.sections, ['games', 'directories', 'settings', 'online']);
    });

    await t.test('матрица админки: все роли и разделы, не-админу 403', async () => {
      const matrix = await readLobbySectionsAdmin(pool, actor(ids.admin), {workspaceId: WORKSPACE});
      assert.equal(matrix.format, 'samosval-lobby-sections-admin');
      assert.deepEqual(matrix.sections, [...LOBBY_SECTIONS]);
      assert.equal(matrix.revision, 1);
      for (const role of ['admin', 'senior_foreman', 'foreman', 'master', 'lopater', 'viewer']) {
        assert.deepEqual(Object.keys(matrix.roles[role]).sort(), [...LOBBY_SECTIONS].sort(), role);
      }
      assert.equal(matrix.roles.viewer.games, true);
      assert.equal(matrix.roles.viewer.admin, false);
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
        // Убранный раздел `line` больше не принимается.
        {revision: 1, changes: [{role: 'master', section: 'line', allowed: true}]},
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
      const state = (await pool.query(
        'SELECT revision FROM lobby_sections_state WHERE workspace_id=$1',
        [WORKSPACE],
      )).rows[0];
      assert.equal(Number(state.revision), 1);
    });

    await t.test('настройка включает раздел без права и выключает раздел с правом', async () => {
      const changes = [
        // У мастера нет вкладки справочников — включаем настройкой.
        {role: 'master', section: 'directories', allowed: true},
        // У прораба история есть по вкладке — выключаем настройкой.
        {role: 'foreman', section: 'history', allowed: false},
        // Админку пробуем выдать мастеру настройкой — не должна появиться.
        {role: 'master', section: 'admin', allowed: true},
        // Наблюдателю включаем чат — он виден по настройке, как у всех.
        {role: 'viewer', section: 'chat', allowed: true},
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
      assert.equal(cell('master', 'directories'), true);
      assert.equal(cell('foreman', 'history'), false);
      assert.equal(cell('master', 'admin'), true, 'клетка сохраняется');
      assert.equal(cell('viewer', 'chat'), true);

      // Включено без права — видно; выключено с правом — не видно.
      const master = await readLobbySections(pool, actor(ids.master), {workspaceId: WORKSPACE});
      assert.deepEqual(master.sections, ['games', 'timesheet_history', 'directories', 'settings', 'online']);
      assert.equal(master.sections.includes('admin'), false, 'админка настройкой не выдаётся');
      const foreman = await readLobbySections(pool, actor(ids.foreman), {workspaceId: WORKSPACE});
      assert.deepEqual(foreman.sections, ['games', 'timesheet_history', 'directories', 'settings', 'online']);
      const viewer = await readLobbySections(pool, actor(ids.viewer), {workspaceId: WORKSPACE});
      assert.deepEqual(viewer.sections, ['games', 'directories', 'settings', 'online', 'chat']);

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
        {role: 'master', section: 'directories', allowed: false},
        {role: 'foreman', section: 'history', allowed: true},
        {role: 'master', section: 'admin', allowed: false},
        {role: 'viewer', section: 'chat', allowed: false},
      ]);
      assert.deepEqual(audit.after_data.changes, changes);

      const matrix = await readLobbySectionsAdmin(pool, actor(ids.admin), {workspaceId: WORKSPACE});
      assert.equal(matrix.revision, 2);
      assert.equal(matrix.roles.master.directories, true);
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
        [WORKSPACE, 'master', 'directories'],
      )).rows[0];
      assert.equal(cell.allowed, true);
      const count = (await pool.query(
        'SELECT count(*)::int AS n FROM lobby_sections WHERE workspace_id=$1',
        [WORKSPACE],
      )).rows[0];
      assert.equal(count.n, 48);
      const line = (await pool.query(
        "SELECT count(*)::int AS n FROM lobby_sections WHERE workspace_id=$1 AND section='line'",
        [WORKSPACE],
      )).rows[0];
      assert.equal(line.n, 0);
    });
  } finally {
    await pool.query('DELETE FROM control_audit WHERE workspace_id=$1 AND type=$2', [WORKSPACE, 'lobby.sections']).catch(() => {});
    await pool.query('DELETE FROM lobby_sections WHERE workspace_id=$1', [WORKSPACE]).catch(() => {});
    await pool.query('DELETE FROM lobby_sections_state WHERE workspace_id=$1', [WORKSPACE]).catch(() => {});
    await pool.query('DELETE FROM app_users WHERE uid = ANY($1::text[])', [Object.values(ids)]).catch(() => {});
    await pool.query(
      "DELETE FROM role_permissions WHERE role = ANY($1::text[]) AND action IN ('tab_archive','tab_report','tab_timesheet')",
      [['foreman', 'master', 'viewer']],
    ).catch(() => {});
    await pool.end();
  }
});
