import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LOBBY_SECTIONS,
  LOBBY_SECTION_DEFAULTS,
  buildLobbyMatrix,
  effectiveLobbySections,
  lobbySectionDefaults,
  lobbySectionVisible,
  normalizeLobbyChanges,
} from '../src/lobby-sections-rules.mjs';
import { readLobbySections, readLobbySectionsAdmin, saveLobbySections } from '../src/lobby-sections-v2.mjs';

// Настройка приветственного экрана по ролям (этап 3, 30.11.2026; поправка
// владельца 01.12.2026). Здесь только чистые правила и отказ без базы, поэтому
// файл не требует PostgreSQL.
//
// Главное, что фиксируется: настройка ГЛАВНАЯ — включённый раздел виден без
// права, выключенный не виден с правом; админка остаётся только у роли admin;
// наблюдателю игры разрешены; раздела `line` в списке нет.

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
        throw new Error(`unexpected query: ${sql}`);
      },
      release() {},
    }),
  };
}

const allOn = () => Object.fromEntries(LOBBY_SECTIONS.map(section => [section, true]));
const allOff = () => Object.fromEntries(LOBBY_SECTIONS.map(section => [section, false]));

test('разделы: восемь штук, раздела line нет', () => {
  assert.deepEqual(LOBBY_SECTIONS, [
    'games', 'timesheet_history', 'directories', 'history', 'settings', 'admin', 'online', 'chat',
  ]);
  assert.equal(LOBBY_SECTIONS.includes('line'), false);
});

test('значения по умолчанию повторяют поведение 1.12.0, наблюдателю игры разрешены', () => {
  // Игры — всем ролям, включая наблюдателя (поправка 01.12.2026).
  for (const role of Object.keys(LOBBY_SECTION_DEFAULTS)) {
    assert.equal(lobbySectionDefaults(role).games, true, `games: ${role}`);
    assert.equal(lobbySectionDefaults(role).settings, true, `settings: ${role}`);
    assert.equal(lobbySectionDefaults(role).online, true, `online: ${role}`);
    // Чат ещё в разработке — закрыт всем.
    assert.equal(lobbySectionDefaults(role).chat, false, `chat: ${role}`);
  }
  // Админка — только администратору.
  for (const role of ['senior_foreman', 'foreman', 'master', 'lopater', 'viewer']) {
    assert.equal(lobbySectionDefaults(role).admin, false, `admin: ${role}`);
  }
  assert.equal(lobbySectionDefaults('admin').admin, true);
  // Табель, справочники и история на чистой установке: у прораба табель
  // открыт правилом роли, у мастера/лопаты/наблюдателя вкладок нет.
  for (const role of ['senior_foreman', 'foreman']) {
    assert.equal(lobbySectionDefaults(role).timesheet_history, true, role);
    assert.equal(lobbySectionDefaults(role).directories, false, role);
    assert.equal(lobbySectionDefaults(role).history, false, role);
  }
  for (const role of ['master', 'lopater', 'viewer']) {
    assert.equal(lobbySectionDefaults(role).timesheet_history, false, role);
    assert.equal(lobbySectionDefaults(role).directories, false, role);
    assert.equal(lobbySectionDefaults(role).history, false, role);
  }
  assert.equal(lobbySectionDefaults('unknown'), null);
  // Копия, а не общая таблица: вызывающий не может испортить умолчания.
  const copy = lobbySectionDefaults('admin');
  copy.games = false;
  assert.equal(LOBBY_SECTION_DEFAULTS.admin.games, true);
});

test('настройка главная: включает раздел без права и выключает раздел с правом', () => {
  // Включено — видно, даже если в матрице прав такой вкладки нет: у мастера
  // вкладок нет вовсе, а разделы всё равно появляются.
  assert.deepEqual(
    effectiveLobbySections({ role: 'master', settings: allOn() }),
    ['games', 'timesheet_history', 'directories', 'history', 'settings', 'online', 'chat'],
  );
  // Выключено — не видно, даже если право есть: у прораба табель в правах, но
  // настройка его закрыла.
  const settings = {...allOn(), timesheet_history: false, directories: false};
  assert.deepEqual(
    effectiveLobbySections({ role: 'foreman', settings }),
    ['games', 'history', 'settings', 'online', 'chat'],
  );
  // Пустая настройка — пустой набор, никакие права его не «дорисуют».
  assert.deepEqual(effectiveLobbySections({ role: 'admin', settings: allOff() }), []);
});

test('админка — только роли admin, настройкой её не выдать', () => {
  assert.equal(lobbySectionVisible('master', 'admin', allOn()), false);
  assert.equal(lobbySectionVisible('viewer', 'admin', allOn()), false);
  assert.equal(lobbySectionVisible('admin', 'admin', allOn()), true);
  assert.equal(lobbySectionVisible('admin', 'admin', {...allOn(), admin: false}), false);
  assert.deepEqual(
    effectiveLobbySections({ role: 'master', settings: allOn() }).includes('admin'),
    false,
  );
});

test('наблюдателю игры доступны, чат и админка — нет', () => {
  // Новая настройка: игры включены и видны.
  assert.deepEqual(effectiveLobbySections({ role: 'viewer', settings: allOn() }), [
    'games', 'timesheet_history', 'directories', 'history', 'settings', 'online', 'chat',
  ]);
  // Умолчания: игры, настройки, кто онлайн.
  assert.deepEqual(effectiveLobbySections({ role: 'viewer' }), ['games', 'settings', 'online']);
  assert.equal(lobbySectionVisible('viewer', 'chat', allOn()), true, 'чат по настройке, как у всех');
  assert.equal(lobbySectionVisible('viewer', 'admin', allOn()), false);
});

test('матрица собирается из умолчаний и строк базы, чужие строки не расширяют ответ', () => {
  const matrix = buildLobbyMatrix([
    { role: 'master', section: 'games', allowed: false },
    { role: 'viewer', section: 'chat', allowed: true },
    { role: 'nobody', section: 'games', allowed: true },
    { role: 'admin', section: 'unknown', allowed: true },
    { role: 'admin', section: 'line', allowed: true },
    { role: 'admin' },
  ]);
  assert.deepEqual(matrix.sections, [...LOBBY_SECTIONS]);
  assert.equal(matrix.roles.master.games, false);
  assert.equal(matrix.roles.viewer.chat, true);
  assert.equal(matrix.roles.admin.games, true);
  assert.equal(Object.hasOwn(matrix.roles, 'nobody'), false);
  assert.equal(Object.hasOwn(matrix.roles.admin, 'unknown'), false);
  assert.equal(Object.hasOwn(matrix.roles.admin, 'line'), false);
  for (const role of ['admin', 'senior_foreman', 'foreman', 'master', 'lopater', 'viewer']) {
    assert.deepEqual(Object.keys(matrix.roles[role]).sort(), [...LOBBY_SECTIONS].sort());
  }
});

test('изменения проверяются строго: роль, раздел, тип, повторы, убранная line', () => {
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
    [{ role: 'master', section: 'line', allowed: true }],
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
  assert.deepEqual(viewer.sections, ['games', 'settings', 'online']);
  assert.equal(viewer.revision, 0);

  const matrix = await readLobbySectionsAdmin(pool, ADMIN, { workspaceId: 'main_workspace' });
  assert.equal(matrix.revision, 0);
  assert.deepEqual(matrix.sections, [...LOBBY_SECTIONS]);
  assert.equal(matrix.roles.viewer.games, true);
  assert.equal(matrix.roles.viewer.admin, false);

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
