import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LOBBY_SECTIONS,
  LOBBY_SECTION_DEFAULTS,
  buildLobbyMatrix,
  effectiveLobbySections,
  lobbySectionDefaults,
  lobbySectionPermission,
  normalizeLobbyChanges,
} from '../src/lobby-sections-rules.mjs';
import { readLobbySections, readLobbySectionsAdmin, saveLobbySections } from '../src/lobby-sections-v2.mjs';

// Настройка приветственного экрана по ролям (этап 3, 30.11.2026). Здесь только
// чистые правила и отказ без базы, поэтому файл не требует PostgreSQL: он
// фиксирует главное — настройка может только сужать права, а значения по
// умолчанию повторяют поведение 1.12.0.

const ADMIN = { uid: 'uid_admin', displayName: 'Админ', role: 'admin', status: 'active' };
const MASTER = { uid: 'uid_master', displayName: 'Мастер', role: 'master', status: 'active' };
const VIEWER = { uid: 'uid_viewer', displayName: 'Наблюдатель', role: 'viewer', status: 'active' };

// Заглушка пула: миграция 037 не применена, таблиц нет.
function missingTablesPool() {
  return {
    connect: async () => ({
      query: async sql => {
        if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql.trim())) return { rows: [] };
        if (sql.includes('to_regclass')) return { rows: [{ present: false }] };
        if (sql.includes('role_permissions')) return { rows: [] };
        throw new Error(`unexpected query: ${sql}`);
      },
      release() {},
    }),
  };
}

test('разделы и значения по умолчанию совпадают с поведением 1.12.0', () => {
  assert.deepEqual(LOBBY_SECTIONS, [
    'games', 'timesheet_history', 'directories', 'history', 'settings', 'admin', 'online', 'chat', 'line',
  ]);
  // Администратор: всё, включая админку; чат и линия без смены закрыты.
  assert.deepEqual(lobbySectionDefaults('admin'), {
    games: true, timesheet_history: true, directories: true, history: true,
    settings: true, admin: true, online: true, chat: false, line: false,
  });
  // Старший прораб и прораб: как админ, но без админки.
  for (const role of ['senior_foreman', 'foreman']) {
    assert.deepEqual(lobbySectionDefaults(role), {
      games: true, timesheet_history: true, directories: true, history: true,
      settings: true, admin: false, online: true, chat: false, line: false,
    }, role);
  }
  // Мастер и лопата: вкладок табеля, справочников и истории нет.
  for (const role of ['master', 'lopater']) {
    assert.deepEqual(lobbySectionDefaults(role), {
      games: true, timesheet_history: false, directories: false, history: false,
      settings: true, admin: false, online: true, chat: false, line: false,
    }, role);
  }
  // Правило владельца: наблюдателю игры, чат и админка запрещены.
  assert.deepEqual(lobbySectionDefaults('viewer'), {
    games: false, timesheet_history: false, directories: false, history: false,
    settings: true, admin: false, online: true, chat: false, line: false,
  });
  assert.equal(lobbySectionDefaults('unknown'), null);
  // Копия, а не общая таблица: вызывающий не может испортить умолчания.
  const copy = lobbySectionDefaults('admin');
  copy.games = false;
  assert.equal(LOBBY_SECTION_DEFAULTS.admin.games, true);
});

test('настройка не расширяет права: включённая клетка без вкладки ничего не даёт', () => {
  const allOn = Object.fromEntries(LOBBY_SECTIONS.map(section => [section, true]));
  // У мастера нет вкладок — остаются только разделы без отдельного права.
  assert.deepEqual(
    effectiveLobbySections({ role: 'master', tabs: [], settings: allOn }),
    ['games', 'settings', 'online', 'chat'],
  );
  // Прораб получает табель, справочники и историю только через вкладки.
  assert.deepEqual(
    effectiveLobbySections({ role: 'foreman', tabs: ['timesheet', 'archive', 'report', 'line'], settings: allOn }),
    ['games', 'timesheet_history', 'directories', 'history', 'settings', 'online', 'chat', 'line'],
  );
  // Право есть, но настройка выключена — раздел скрыт (сужение работает).
  const settings = { ...allOn, games: false, history: false };
  assert.deepEqual(
    effectiveLobbySections({ role: 'foreman', tabs: ['timesheet', 'archive', 'report'], settings }),
    ['timesheet_history', 'directories', 'settings', 'online', 'chat'],
  );
  // Админка — только по роли, вкладкой её не выдать.
  assert.equal(lobbySectionPermission('master', 'admin', ['admin']), false);
  assert.equal(lobbySectionPermission('admin', 'admin', ['admin']), true);
});

test('наблюдатель никогда не получает игры, чат и админку', () => {
  const allOn = Object.fromEntries(LOBBY_SECTIONS.map(section => [section, true]));
  assert.deepEqual(
    effectiveLobbySections({ role: 'viewer', tabs: ['line', 'timesheet', 'archive', 'report'], settings: allOn }),
    ['timesheet_history', 'directories', 'history', 'settings', 'online', 'line'],
  );
  // С настройками по умолчанию — только «настройки» и «кто онлайн».
  assert.deepEqual(
    effectiveLobbySections({ role: 'viewer', tabs: [], settings: lobbySectionDefaults('viewer') }),
    ['settings', 'online'],
  );
});

test('матрица собирается из умолчаний и строк базы, чужие строки не расширяют ответ', () => {
  const matrix = buildLobbyMatrix([
    { role: 'master', section: 'games', allowed: false },
    { role: 'viewer', section: 'chat', allowed: true },
    { role: 'nobody', section: 'games', allowed: true },
    { role: 'admin', section: 'unknown', allowed: true },
    { role: 'admin' },
  ]);
  assert.deepEqual(matrix.sections, [...LOBBY_SECTIONS]);
  assert.equal(matrix.roles.master.games, false);
  assert.equal(matrix.roles.viewer.chat, true);
  assert.equal(matrix.roles.admin.games, true);
  assert.equal(Object.hasOwn(matrix.roles, 'nobody'), false);
  assert.equal(Object.hasOwn(matrix.roles.admin, 'unknown'), false);
  // Все роли присутствуют, у каждой — все разделы.
  for (const role of ['admin', 'senior_foreman', 'foreman', 'master', 'lopater', 'viewer']) {
    assert.deepEqual(Object.keys(matrix.roles[role]).sort(), [...LOBBY_SECTIONS].sort());
  }
});

test('изменения проверяются строго: роль, раздел, тип, повторы', () => {
  assert.deepEqual(
    normalizeLobbyChanges([{ role: 'master', section: 'games', allowed: false }]),
    [{ role: 'master', section: 'games', allowed: false }],
  );
  const bad = [
    undefined,
    [],
    'changes',
    [null],
    [{ role: 'nobody', section: 'games', allowed: true }],
    [{ role: 'master', section: 'unknown', allowed: true }],
    [{ role: 'master', section: 'games', allowed: 'yes' }],
    [{ role: 'master', section: 'games' }],
    [
      { role: 'master', section: 'games', allowed: true },
      { role: 'master', section: 'games', allowed: false },
    ],
  ];
  for (const value of bad) {
    assert.throws(() => normalizeLobbyChanges(value), error => {
      assert.equal(error.name, 'V2Error');
      assert.equal(error.code, 'invalid-command');
      assert.equal(error.status, 400);
      assert.equal(typeof error.details.field, 'string');
      return true;
    }, JSON.stringify(value));
  }
});

test('до миграции 037 чтение отдаёт умолчания, а запись отказывает 503', async () => {
  const pool = missingTablesPool();
  const admin = await readLobbySections(pool, ADMIN, { workspaceId: 'main_workspace' });
  assert.deepEqual(admin, {
    format: 'samosval-lobby-sections',
    version: 1,
    sections: ['games', 'timesheet_history', 'directories', 'history', 'settings', 'admin', 'online'],
    revision: 0,
  });
  const viewer = await readLobbySections(pool, VIEWER, { workspaceId: 'main_workspace' });
  assert.deepEqual(viewer.sections, ['settings', 'online']);
  assert.equal(viewer.revision, 0);

  const matrix = await readLobbySectionsAdmin(pool, ADMIN, { workspaceId: 'main_workspace' });
  assert.equal(matrix.revision, 0);
  assert.deepEqual(matrix.sections, [...LOBBY_SECTIONS]);
  assert.equal(matrix.roles.viewer.games, false);

  await assert.rejects(
    readLobbySectionsAdmin(pool, MASTER, { workspaceId: 'main_workspace' }),
    error => error.name === 'V2Error' && error.code === 'forbidden' && error.status === 403,
  );
  await assert.rejects(
    saveLobbySections(pool, ADMIN, {
      workspaceId: 'main_workspace',
      revision: 1,
      changes: [{ role: 'master', section: 'games', allowed: false }],
    }),
    error => error.name === 'V2Error' && error.code === 'maintenance' && error.status === 503,
  );
});
