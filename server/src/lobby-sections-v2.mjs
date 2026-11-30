import { v2Error } from './v2-errors.mjs';
import { ROLES, TABS, roleView } from './identity-rules.mjs';
import {
  LOBBY_SECTIONS,
  LOBBY_SECTIONS_ADMIN_FORMAT,
  LOBBY_SECTIONS_FORMAT,
  buildLobbyMatrix,
  effectiveLobbySections,
  lobbySectionDefaults,
  normalizeLobbyChanges,
} from './lobby-sections-rules.mjs';

// Настройка «что видно в приветственном экране какой роли» — серверная часть
// этапа 3 (design 2026-12-01, решение владельца 30.11.2026).
//
// Три маршрута, все требуют обычного входа (роутер уже проверил сессию и
// активный профиль через `loadActor`):
//
//   GET  /api/v2/lobby/sections        — действующий набор текущего человека;
//   GET  /api/v2/lobby/sections/admin  — матрица роль × раздел (администратор);
//   POST /api/v2/lobby/sections/admin  — сохранение матрицы (администратор).
//
// Действующий набор всегда считается как «права роли И настройка»: включённая
// клетка без права раздела ничего не даёт (правило «настройка только сужает»).
// Поэтому чтение для человека соединяет `role_permissions` и `lobby_sections`,
// а не отдаёт матрицу как есть.
//
// Сохранение — одна транзакция: блокировка строки ревизии, проверка ожидаемой
// ревизии (иначе 409), запись клеток, повышение ревизии и строка аудита в
// `control_audit` — той же таблице, что у остальных админских команд.

const ID = /^[A-Za-z0-9_-]{1,160}$/;

function requireWorkspace(value) {
  const workspaceId = value ?? process.env.WORKSPACE_ID ?? 'main_workspace';
  if (typeof workspaceId !== 'string' || !ID.test(workspaceId)) {
    throw v2Error('invalid-command', 400, { field: 'workspaceId' });
  }
  return workspaceId;
}

function requireActor(actor) {
  if (!actor || typeof actor !== 'object' || Array.isArray(actor)
      || typeof actor.uid !== 'string' || actor.uid.length === 0 || actor.uid.length > 128
      || !ROLES.includes(actor.role)) {
    throw v2Error('unauthenticated', 401);
  }
  return actor;
}

function requireAdmin(actor) {
  if (actor.role !== 'admin') throw v2Error('forbidden', 403);
  return actor;
}

// Обе таблицы приходят одной миграцией 037. Если её ещё не применили, чтение
// отдаёт значения по умолчанию (приложение работает как раньше), а запись
// честно отказывает: молча «сохранить в никуда» нельзя.
async function hasLobbyTables(client) {
  const row = (await client.query(
    `SELECT to_regclass('public.lobby_sections') IS NOT NULL
        AND to_regclass('public.lobby_sections_state') IS NOT NULL AS present`,
  )).rows[0];
  return row?.present === true;
}

// Действующие вкладки роли: та же логика, что у сессии (`roleView`), поэтому
// прораб получает табель правилом роли, а администратор — весь список.
async function readRoleTabs(client, role) {
  if (role === 'admin') return [...TABS];
  const rows = (await client.query(
    'SELECT action, allowed FROM role_permissions WHERE role=$1',
    [role],
  )).rows;
  return roleView(role, rows).tabs;
}

async function readRevision(client, workspaceId) {
  const row = (await client.query(
    'SELECT revision FROM lobby_sections_state WHERE workspace_id=$1',
    [workspaceId],
  )).rows[0];
  const value = Number(row?.revision);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

// Настройка одной роли из базы, поверх значений по умолчанию. Неизвестные
// строки не расширяют набор: их отбрасывает `buildLobbyMatrix`.
function roleSettings(role, rows) {
  const settings = lobbySectionDefaults(role) ?? {};
  for (const row of rows) {
    if (!row || typeof row.section !== 'string') continue;
    if (!LOBBY_SECTIONS.includes(row.section)) continue;
    settings[row.section] = row.allowed === true;
  }
  return settings;
}

// Действующий набор разделов текущего человека. До применения миграции 037
// работает по значениям по умолчанию с ревизией 0 — экран не ломается.
export async function readLobbySections(pool, actor, options = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new TypeError('readLobbySections requires a database pool');
  const who = requireActor(actor);
  const workspaceId = requireWorkspace(options.workspaceId);
  const client = await pool.connect();
  try {
    const tabs = await readRoleTabs(client, who.role);
    if (!(await hasLobbyTables(client))) {
      return {
        format: LOBBY_SECTIONS_FORMAT,
        version: 1,
        sections: effectiveLobbySections({ role: who.role, tabs }),
        revision: 0,
      };
    }
    const rows = (await client.query(
      'SELECT role, section, allowed FROM lobby_sections WHERE workspace_id=$1 AND role=$2',
      [workspaceId, who.role],
    )).rows;
    return {
      format: LOBBY_SECTIONS_FORMAT,
      version: 1,
      sections: effectiveLobbySections({ role: who.role, tabs, settings: roleSettings(who.role, rows) }),
      revision: await readRevision(client, workspaceId),
    };
  } finally {
    client.release();
  }
}

// Матрица для админки: все роли и все разделы, значения по умолчанию поверх —
// строки из базы. Не-администратор получает 403.
export async function readLobbySectionsAdmin(pool, actor, options = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new TypeError('readLobbySectionsAdmin requires a database pool');
  const who = requireAdmin(requireActor(actor));
  const workspaceId = requireWorkspace(options.workspaceId);
  const client = await pool.connect();
  try {
    if (!(await hasLobbyTables(client))) {
      const matrix = buildLobbyMatrix([]);
      return {
        format: LOBBY_SECTIONS_ADMIN_FORMAT,
        version: 1,
        roles: matrix.roles,
        sections: matrix.sections,
        revision: 0,
      };
    }
    const rows = (await client.query(
      'SELECT role, section, allowed FROM lobby_sections WHERE workspace_id=$1',
      [workspaceId],
    )).rows;
    const matrix = buildLobbyMatrix(rows);
    return {
      format: LOBBY_SECTIONS_ADMIN_FORMAT,
      version: 1,
      roles: matrix.roles,
      sections: matrix.sections,
      revision: await readRevision(client, workspaceId),
    };
  } finally {
    client.release();
  }
}

// Сохранение матрицы. Тело: `{revision, changes:[{role, section, allowed}]}`.
// Ревизия — защита от молчаливой перезаписи: два администратора не должны
// затереть друг друга. Невалидная роль/раздел/тип — 400, не-админ — 403,
// устаревшая ревизия — 409.
export async function saveLobbySections(pool, actor, input = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new TypeError('saveLobbySections requires a database pool');
  const who = requireAdmin(requireActor(actor));
  const workspaceId = requireWorkspace(input.workspaceId);
  const changes = normalizeLobbyChanges(input.changes);
  if (!Number.isSafeInteger(input.revision) || input.revision < 0) {
    throw v2Error('invalid-command', 400, { field: 'revision' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (!(await hasLobbyTables(client))) {
      throw v2Error('maintenance', 503, { reason: 'lobby-sections-table-missing' });
    }
    let current = (await client.query(
      'SELECT revision FROM lobby_sections_state WHERE workspace_id=$1 FOR UPDATE',
      [workspaceId],
    )).rows[0];
    if (!current) {
      // Строки ревизии нет (например, её удалили вручную): начинаем с 1, но не
      // молча — сохранение всё равно требует совпадения ожидаемой ревизии.
      await client.query(
        'INSERT INTO lobby_sections_state(workspace_id, revision) VALUES($1, 1) ON CONFLICT DO NOTHING',
        [workspaceId],
      );
      current = { revision: 1 };
    }
    const actualRevision = Number(current.revision);
    if (input.revision !== actualRevision) {
      throw v2Error('revision-conflict', 409, {
        expectedRevision: input.revision,
        actualRevision,
      });
    }

    const rows = (await client.query(
      'SELECT role, section, allowed FROM lobby_sections WHERE workspace_id=$1',
      [workspaceId],
    )).rows;
    const beforeMatrix = buildLobbyMatrix(rows).roles;
    const before = changes.map(change => ({
      role: change.role,
      section: change.section,
      allowed: beforeMatrix[change.role][change.section] === true,
    }));

    for (const change of changes) {
      await client.query(
        `INSERT INTO lobby_sections(workspace_id, role, section, allowed)
         VALUES($1, $2, $3, $4)
         ON CONFLICT (workspace_id, role, section) DO UPDATE SET allowed=EXCLUDED.allowed`,
        [workspaceId, change.role, change.section, change.allowed],
      );
    }
    const revision = actualRevision + 1;
    await client.query(
      'UPDATE lobby_sections_state SET revision=$2 WHERE workspace_id=$1',
      [workspaceId, revision],
    );
    await client.query(
      `INSERT INTO control_audit(workspace_id, operation_id, uid, type, before_data, after_data)
       VALUES($1, $2, $3, 'lobby.sections', $4, $5)`,
      [
        workspaceId,
        'lobby_sections_' + revision,
        who.uid,
        { revision: actualRevision, changes: before },
        { revision, changes },
      ],
    );
    await client.query('COMMIT');
    return {
      format: LOBBY_SECTIONS_ADMIN_FORMAT,
      version: 1,
      revision,
      changed: changes,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
