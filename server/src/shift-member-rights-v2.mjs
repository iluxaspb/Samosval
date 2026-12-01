import { v2Error } from './v2-errors.mjs';
import { ROLES, OWNER_KEY, ACTIONS } from './identity-rules.mjs';
import { shiftOwnerUid } from './shift-access-v2.mjs';

// Права участника смены, которые выдаёт хозяин (решение владельца 01.12.2026).
//
// Модель:
//   * набор `shift_owner` — потолок: хозяин не может выдать больше, чем имеет сам;
//   * хозяин смены (или админ) раздаёт личные права конкретному участнику;
//   * личные права привязаны к паре «хозяин + человек» и переживают смену;
//   * сменился хозяин — пара другая, человек снова видит права своей роли;
//   * запрет (`deny`) хранится отдельно от «не выдано»: только так можно отобрать
//     право, которое даёт роль.
//
// Почему чтение доступно участнику: владелец просил, чтобы мастер видел свои
// права в смене. Поэтому GET отдаёт участнику его собственный набор и список
// доступных в этой смене действий, а чужие личные права — только хозяину и админу.

const ID = /^[A-Za-z0-9_-]{1,160}$/;
const ACTIONSET = new Set(ACTIONS);

function requireId(value, field) {
  if (typeof value !== 'string' || !ID.test(value)) throw v2Error('invalid-command', 400, { field });
  return value;
}

function requireActor(actor) {
  if (!actor || typeof actor !== 'object' || Array.isArray(actor)
      || typeof actor.uid !== 'string' || actor.uid.length === 0 || actor.uid.length > 128
      || !ROLES.includes(actor.role)) {
    throw v2Error('invalid-command', 400, { field: 'actor' });
  }
  return { uid: actor.uid, role: actor.role };
}

function workspaceOf(value) {
  const id = value === undefined || value === null
    ? (process.env.WORKSPACE_ID || 'main_workspace')
    : value;
  return requireId(id, 'workspaceId');
}

async function hasTable(client) {
  const row = (await client.query(
    "SELECT to_regclass('public.shift_member_rights') AS name",
  )).rows[0];
  return !!row?.name;
}

// Права, которые хозяин НЕ может делегировать: они только его. Добавлять и
// убирать людей, передавать смену и отбирать права участнику нельзя — иначе
// участник получил бы власть над составом смены (решение владельца 01.12.2026).
// Передача смены и так живёт отдельным маршрутом, а «отбирать права» — это
// переключатель `shift_owner_revoke`, он в ACTIONS не входит и сюда не попадает.
const NON_DELEGABLE = new Set(['manage_shift_members']);

// Потолок хозяина: только действия из набора `shift_owner`, кроме
// недемонстрируемых. Вкладки сюда не входят: личные права — про действия в
// смене, а не про разделы приложения.
async function ownerCap(client) {
  const rows = (await client.query(
    'SELECT action FROM role_permissions WHERE role=$1 AND allowed=true',
    [OWNER_KEY],
  )).rows;
  return new Set(rows
    .map(row => row.action)
    .filter(action => ACTIONSET.has(action) && !NON_DELEGABLE.has(action)));
}

// Переключатель «хозяин может отбирать права» (по умолчанию включён).
async function ownerCanRevoke(client) {
  return (await client.query(
    `SELECT allowed FROM role_permissions WHERE role=$1 AND action='shift_owner_revoke'`,
    [OWNER_KEY],
  )).rows[0]?.allowed === true;
}

async function shiftRow(client, workspaceId, shiftId) {
  const row = (await client.query(
    `SELECT s.shift_id,s.state,s.revision,COALESCE(s.owner_uid,s.opened_by_uid) AS owner_uid,
            COALESCE(o.display_name, s.owner_name_snapshot) AS owner_name
       FROM shifts s
       LEFT JOIN app_users o ON o.uid=COALESCE(s.owner_uid,s.opened_by_uid)
      WHERE s.workspace_id=$1 AND s.shift_id=$2`,
    [workspaceId, shiftId],
  )).rows[0];
  if (!row) throw v2Error('shift-not-visible', 404, { shiftId });
  return row;
}

async function activeMembers(client, workspaceId, shiftId) {
  return (await client.query(
    `SELECT m.uid, COALESCE(u.display_name, m.uid) AS name, COALESCE(u.role,'viewer') AS role
       FROM shift_members m
       LEFT JOIN app_users u ON u.uid=m.uid
      WHERE m.workspace_id=$1 AND m.shift_id=$2 AND m.removed_at IS NULL
      ORDER BY name`,
    [workspaceId, shiftId],
  )).rows;
}

async function rightsRows(client, workspaceId, ownerUid) {
  return (await client.query(
    `SELECT r.member_uid,r.action,r.allowed,r.updated_at,r.updated_by_uid,
            COALESCE(u.display_name, r.updated_by_uid) AS updated_by_name
       FROM shift_member_rights r
       LEFT JOIN app_users u ON u.uid=r.updated_by_uid
      WHERE r.workspace_id=$1 AND r.owner_uid=$2`,
    [workspaceId, ownerUid],
  )).rows;
}

function memberView(row, rights) {
  const granted = rights.filter(item => item.allowed === true).map(item => item.action).sort();
  const denied = rights.filter(item => item.allowed !== true).map(item => item.action).sort();
  const stamp = rights.reduce((max, item) => Math.max(max, item.updated_at ? new Date(item.updated_at).getTime() : 0), 0);
  const by = rights.find(item => item.updated_by_uid)?.updated_by_uid ?? null;
  const byName = rights.find(item => item.updated_by_name)?.updated_by_name ?? null;
  return {
    uid: row.uid,
    name: row.name,
    role: row.role,
    granted,
    denied,
    updatedAt: stamp || null,
    updatedByUid: by,
    updatedByName: byName,
  };
}

// GET /api/v2/shifts/{shiftId}/member-rights
export async function readShiftMemberRights(pool, actor, options = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new TypeError('readShiftMemberRights requires a database pool');
  const who = requireActor(actor);
  const workspaceId = workspaceOf(options.workspaceId);
  const shiftId = requireId(options.shiftId, 'shiftId');
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const shift = await shiftRow(client, workspaceId, shiftId);
    const isOwner = shift.owner_uid === who.uid;
    const isAdmin = who.role === 'admin';
    const member = (await client.query(
      `SELECT 1 FROM shift_members
        WHERE workspace_id=$1 AND shift_id=$2 AND uid=$3 AND removed_at IS NULL`,
      [workspaceId, shiftId, who.uid],
    )).rowCount > 0;
    if (!isAdmin && !isOwner && !member) throw v2Error('shift-not-visible', 404, { shiftId });
    if (!(await hasTable(client))) {
      throw v2Error('maintenance', 503, { reason: 'member-rights-table-missing' });
    }
    const cap = [...await ownerCap(client)].sort();
    const canRevoke = isAdmin || (isOwner && await ownerCanRevoke(client));
    const rows = await rightsRows(client, workspaceId, shift.owner_uid);
    const members = await activeMembers(client, workspaceId, shiftId);
    const visible = isAdmin || isOwner
      ? members
      // Участник видит только себя: чужие личные права его не касаются.
      : members.filter(row => row.uid === who.uid);
    await client.query('COMMIT');
    return {
      format: 'samosval-shift-member-rights',
      version: 1,
      workspaceId,
      shiftId,
      ownerUid: shift.owner_uid,
      ownerName: shift.owner_name || null,
      canManage: isAdmin || isOwner,
      canRevoke,
      actions: cap,
      members: visible.map(row => memberView(row, rows.filter(item => item.member_uid === row.uid))),
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function normalizeList(value, field) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw v2Error('invalid-command', 400, { field });
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string' || !ACTIONSET.has(item)) {
      throw v2Error('invalid-command', 400, { field });
    }
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

// PUT /api/v2/shifts/{shiftId}/member-rights/{uid}
//
// Тело: `{ grant: [...], deny: [...] }` — полный набор личных прав участника.
// Оба списка ограничены потолком хозяина; пересечение запрещено (одно действие
// не может быть одновременно выдано и отобрано).
export async function saveShiftMemberRights(pool, actor, options = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new TypeError('saveShiftMemberRights requires a database pool');
  const who = requireActor(actor);
  const workspaceId = workspaceOf(options.workspaceId);
  const shiftId = requireId(options.shiftId, 'shiftId');
  const uid = requireId(options.uid, 'uid');
  const grant = normalizeList(options.grant, 'grant');
  const deny = normalizeList(options.deny, 'deny');
  const both = grant.filter(action => deny.includes(action));
  if (both.length) throw v2Error('invalid-command', 400, { field: 'grant' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const shift = await shiftRow(client, workspaceId, shiftId);
    const isAdmin = who.role === 'admin';
    const isOwner = shift.owner_uid === who.uid;
    if (!isAdmin && !isOwner) throw v2Error('forbidden', 403, { reason: 'not-shift-owner' });
    if (uid === shift.owner_uid) throw v2Error('invalid-command', 400, { field: 'uid' });
    if (!(await hasTable(client))) {
      throw v2Error('maintenance', 503, { reason: 'member-rights-table-missing' });
    }
    const member = (await client.query(
      `SELECT 1 FROM shift_members
        WHERE workspace_id=$1 AND shift_id=$2 AND uid=$3 AND removed_at IS NULL`,
      [workspaceId, shiftId, uid],
    )).rowCount > 0;
    if (!member) throw v2Error('member-not-found', 409, { shiftId, uid });

    // Потолок: только то, что входит в набор хозяина. Админ не ограничен — он
    // и так может всё, но и выдавать больше набора хозяина ему незачем: права
    // действуют в смене по правилам хозяина.
    const cap = await ownerCap(client);
    for (const action of [...grant, ...deny]) {
      if (!cap.has(action)) throw v2Error('forbidden', 403, { reason: 'beyond-owner-rights', action });
    }
    // Отбирать право может только тот, кому это разрешено переключателем
    // «хозяин может отбирать права» (по умолчанию включён).
    if (deny.length && !isAdmin && !(await ownerCanRevoke(client))) {
      throw v2Error('forbidden', 403, { reason: 'revoke-not-allowed' });
    }

    const before = (await rightsRows(client, workspaceId, shift.owner_uid))
      .filter(item => item.member_uid === uid)
      .map(item => ({ action: item.action, allowed: item.allowed === true }));
    await client.query(
      'DELETE FROM shift_member_rights WHERE workspace_id=$1 AND owner_uid=$2 AND member_uid=$3',
      [workspaceId, shift.owner_uid, uid],
    );
    for (const action of grant) {
      await client.query(
        `INSERT INTO shift_member_rights(workspace_id,owner_uid,member_uid,action,allowed,last_shift_id,updated_by_uid)
         VALUES ($1,$2,$3,$4,true,$5,$6)`,
        [workspaceId, shift.owner_uid, uid, action, shiftId, who.uid],
      );
    }
    for (const action of deny) {
      await client.query(
        `INSERT INTO shift_member_rights(workspace_id,owner_uid,member_uid,action,allowed,last_shift_id,updated_by_uid)
         VALUES ($1,$2,$3,$4,false,$5,$6)`,
        [workspaceId, shift.owner_uid, uid, action, shiftId, who.uid],
      );
    }
    // Журнал: «кто кому что выдал» — короткая запись без персональных данных,
    // кроме имени участника, которое и так есть в составе смены.
    const name = (await client.query('SELECT display_name FROM app_users WHERE uid=$1', [uid])).rows[0]?.display_name || uid;
    await client.query(
      `INSERT INTO line_audit(workspace_id,operation_id,uid,type,status)
       VALUES ($1,$2,$3,'shift.member-rights','recorded') ON CONFLICT DO NOTHING`,
      [workspaceId, 'rights_' + shiftId + '_' + uid + '_' + Date.now(), who.uid],
    );
    await client.query('COMMIT');
    return {
      ok: true,
      shiftId,
      ownerUid: shift.owner_uid,
      member: { uid, name, granted: [...grant].sort(), denied: [...deny].sort() },
      before,
      changed: JSON.stringify(before) !== JSON.stringify(
        [...grant.map(action => ({ action, allowed: true })),
         ...deny.map(action => ({ action, allowed: false }))]
          .sort((a, b) => a.action.localeCompare(b.action)),
      ),
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// Хозяин смены для проверок снаружи (например, фильтра ГАИ).
export { shiftOwnerUid };
