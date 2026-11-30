import {v2Error} from './v2-errors.mjs';
import {runV2Command} from './v2-command.mjs';
import {hasAnyRight, loadActor} from './shift-access-v2.mjs';
import {
  requireId,
  requireOperation,
  requireProtocol,
  requireWorkspace,
} from './shift-trucks-v2.mjs';
import {
  canDecideJoin,
  canRequestJoin,
  canTransferShiftOwner,
  joinStateFor,
} from './shift-lobby-rules.mjs';

// Заявки на вход в смену (этап 1 «лобби», design 2026-11-30, решение владельца).
//
// Домен отдельный от `shift-members-v2.mjs`, потому что здесь человек, как
// правило, ещё НЕ участник смены: обычный ACL (`authorizeShift`) требует
// активного участия и для просящего не подходит. Поэтому у команд заявок своя
// авторизация — активный профиль (`loadActor`) плюс правила из
// `shift-lobby-rules.mjs`, а идемпотентность, квитанции и аудит по-прежнему
// даёт `runV2Command`.
//
// Правила (design §«Сервер»):
//   * попроситься может любой активный пользователь, кроме администратора и
//     старшего прораба — они входят без заявки (bypass); запрещено, если смена
//     не открыта, человек уже участник или по нему стоит отказ «на эту смену»;
//   * решают заявку администратор, старший прораб и хозяин смены
//     (`payload.startedByUid`); наблюдателя (viewer) — ТОЛЬКО администратор;
//   * одобрение в одной транзакции пишет `shift_members` и закрывает заявку;
//   * отклонение несёт scope: `now` (можно попроситься снова) или `shift`
//     (до конца смены заявки не принимаются);
//   * свою заявку человек отзывает сам;
//   * хозяин передаёт смену участнику: меняются `startedByUid`/`startedBy`,
//     ревизия смены растёт, старый хозяин остаётся участником.
//
// Наблюдатель остаётся инкогнито: его строки не отдаются никому, кроме
// администратора, — ни в списке заявок, ни в списке участников.

const ID = /^[A-Za-z0-9_-]{1,160}$/;
const CURSOR_PREFIX = 'v2j.1.';
const CURSOR_MAX = 512;
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export const REJECT_SCOPES = Object.freeze(['now', 'shift']);
export const DEFAULT_REQUEST_LIMIT = 50;
export const MAX_REQUEST_LIMIT = 200;

const SHIFT_FIELDS = `shift_id,state,revision,object_id,object_name_snapshot,
  to_char(work_date,'YYYY-MM-DD') AS work_date_text,shift_type,payload,
  owner_uid,owner_name_snapshot`;
const MEMBERSHIP_FIELDS = 'uid,assigned_at,assigned_by_uid,removed_at,removed_by_uid,revision';
const REQUEST_FIELDS = `r.uid,r.status,r.reject_scope,r.requested_at,r.decided_at,r.decided_by_uid,
  r.revision,u.display_name,u.role`;

function requireActor(actor) {
  if (!actor || typeof actor !== 'object' || Array.isArray(actor)
      || typeof actor.uid !== 'string' || actor.uid.length === 0 || actor.uid.length > 128) {
    throw v2Error('unauthenticated', 401);
  }
  return actor;
}

// `expectedRequestRevision` необязателен: решение уже защищено статусом заявки
// под блокировкой строки. Если клиент прислал ревизию — она проверяется.
function requireOptionalRevision(value, field) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 1) throw v2Error('invalid-command', 400, {field});
  return value;
}

function requireRejectScope(value) {
  if (!REJECT_SCOPES.includes(value)) throw v2Error('invalid-command', 400, {field: 'scope'});
  return value;
}

function requireLimit(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_REQUEST_LIMIT;
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !/^[1-9][0-9]{0,2}$/.test(text)) {
    throw v2Error('invalid-command', 400, {field: 'limit'});
  }
  const limit = Number(text);
  if (limit < 1 || limit > MAX_REQUEST_LIMIT) throw v2Error('invalid-command', 400, {field: 'limit'});
  return limit;
}

// Курсор непрозрачен и декодируется только в связанные параметры.
export function encodeRequestCursor({requestedAt, uid}) {
  const at = requestedAt instanceof Date ? requestedAt.toISOString() : String(requestedAt);
  if (!ISO_MS.test(at) || typeof uid !== 'string' || !ID.test(uid)) {
    throw new TypeError('encodeRequestCursor requires an ISO timestamp and a uid');
  }
  return CURSOR_PREFIX + Buffer.from(JSON.stringify({t: at, u: uid}), 'utf8').toString('base64url');
}

export function decodeRequestCursor(cursor) {
  if (typeof cursor !== 'string' || cursor.length <= CURSOR_PREFIX.length + 1
      || cursor.length > CURSOR_MAX || !cursor.startsWith(CURSOR_PREFIX)) {
    throw v2Error('invalid-command', 400, {field: 'cursor'});
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(cursor.slice(CURSOR_PREFIX.length), 'base64url').toString('utf8'));
  } catch {
    throw v2Error('invalid-command', 400, {field: 'cursor'});
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
      || Object.keys(parsed).sort().join(',') !== 't,u'
      || typeof parsed.t !== 'string' || !ISO_MS.test(parsed.t)
      || typeof parsed.u !== 'string' || !ID.test(parsed.u)
      || !Number.isFinite(Date.parse(parsed.t))) {
    throw v2Error('invalid-command', 400, {field: 'cursor'});
  }
  return {requestedAt: new Date(Date.parse(parsed.t)), uid: parsed.u};
}

async function loadShiftRow(client, workspaceId, shiftId, {lock = false} = {}) {
  const row = (await client.query(
    `SELECT ${SHIFT_FIELDS} FROM shifts WHERE workspace_id=$1 AND shift_id=$2${lock ? ' FOR UPDATE' : ''}`,
    [workspaceId, shiftId],
  )).rows[0];
  if (!row) throw v2Error('shift-not-visible', 404, {shiftId});
  return row;
}

// Хозяин смены: переданный (`owner_uid`, миграция 035) или автор смены
// (`payload.startedByUid`). Автора смены переписывать нельзя — это
// происхождение строки, его защищает триггер 025.
function ownerOf(shift) {
  const uid = shift?.owner_uid ?? shift?.payload?.startedByUid;
  return typeof uid === 'string' && uid.length > 0 ? uid : null;
}

function shiftSummary(row) {
  return {
    shiftId: row.shift_id,
    objectId: row.object_id,
    objectName: row.object_name_snapshot,
    workDate: row.work_date_text,
    shiftType: row.shift_type,
    state: row.state,
    shiftRevision: Number(row.revision),
    ownerUid: ownerOf(row),
    ownerName: typeof row.owner_name_snapshot === 'string'
      ? row.owner_name_snapshot
      : (typeof row.payload?.startedBy === 'string' ? row.payload.startedBy : null),
  };
}

function requestView(row) {
  return {
    uid: row.uid,
    displayName: row.display_name ?? null,
    role: row.role ?? null,
    status: row.status,
    rejectScope: row.reject_scope ?? null,
    requestedAt: new Date(row.requested_at).toISOString(),
    decidedAt: row.decided_at ? new Date(row.decided_at).toISOString() : null,
    decidedByUid: row.decided_by_uid ?? null,
    revision: Number(row.revision),
  };
}

function membershipView(row) {
  return {
    uid: row.uid,
    revision: Number(row.revision),
    assignedAt: new Date(row.assigned_at).toISOString(),
    assignedByUid: row.assigned_by_uid,
    removedAt: row.removed_at ? new Date(row.removed_at).toISOString() : null,
    removedByUid: row.removed_by_uid,
  };
}

// Смена должна быть открыта: `closing` заявки уже не принимает и не решает.
function requireOpenShift(row) {
  if (row.state === 'active') return row;
  if (row.state === 'closing') {
    throw v2Error('shift-closing', 409, {shiftId: row.shift_id, state: row.state});
  }
  throw v2Error('shift-closed', 410, {shiftId: row.shift_id, state: row.state});
}

async function loadRequest(client, workspaceId, shiftId, uid, {lock = false} = {}) {
  return (await client.query(
    `SELECT ${REQUEST_FIELDS}
       FROM shift_join_requests r JOIN app_users u ON u.uid=r.uid
      WHERE r.workspace_id=$1 AND r.shift_id=$2 AND r.uid=$3${lock ? ' FOR UPDATE OF r' : ''}`,
    [workspaceId, shiftId, uid],
  )).rows[0] ?? null;
}

async function loadActiveMembership(client, workspaceId, shiftId, uid) {
  return (await client.query(
    `SELECT ${MEMBERSHIP_FIELDS} FROM shift_members
      WHERE workspace_id=$1 AND shift_id=$2 AND uid=$3 AND removed_at IS NULL`,
    [workspaceId, shiftId, uid],
  )).rows[0] ?? null;
}

// Одобрение и вход старшего прораба пишут одну и ту же строку участника:
// новая запись, повторная активация снятой или честное «уже участник».
async function ensureMembership(client, workspaceId, shiftId, uid, byUid) {
  const existing = (await client.query(
    `SELECT ${MEMBERSHIP_FIELDS} FROM shift_members
      WHERE workspace_id=$1 AND shift_id=$2 AND uid=$3 FOR UPDATE`,
    [workspaceId, shiftId, uid],
  )).rows[0];
  if (existing && existing.removed_at === null) {
    return {membership: membershipView(existing), changed: false};
  }
  try {
    if (existing) {
      const reactivated = (await client.query(
        `UPDATE shift_members
            SET removed_at=NULL,removed_by_uid=NULL,assigned_at=now(),assigned_by_uid=$4,
                revision=revision+1
          WHERE workspace_id=$1 AND shift_id=$2 AND uid=$3
          RETURNING ${MEMBERSHIP_FIELDS}`,
        [workspaceId, shiftId, uid, byUid],
      )).rows[0];
      return {membership: membershipView(reactivated), changed: true};
    }
    const inserted = (await client.query(
      `INSERT INTO shift_members(workspace_id,shift_id,uid,assigned_at,assigned_by_uid,revision)
       VALUES($1,$2,$3,now(),$4,1) RETURNING ${MEMBERSHIP_FIELDS}`,
      [workspaceId, shiftId, uid, byUid],
    )).rows[0];
    return {membership: membershipView(inserted), changed: true};
  } catch (error) {
    // Неизвестный или отключённый человек — стабильный отказ, не 500.
    if (error?.code === '23503' || error?.code === '23514') {
      throw v2Error('member-not-eligible', 400, {field: 'uid'});
    }
    throw error;
  }
}

async function bumpShiftRevision(client, workspaceId, shiftId, shiftRevision) {
  await client.query(
    'UPDATE shifts SET revision=$3 WHERE workspace_id=$1 AND shift_id=$2',
    [workspaceId, shiftId, shiftRevision],
  );
}

// Права решающего: администратор — всегда, наблюдателя — только он, старший
// прораб и хозяин смены — по правилу, участник с `manage_shift_members` — тоже.
async function decideRights(client, workspaceId, decider, shift, target) {
  const membership = decider.role === 'admin'
    ? null
    : await loadActiveMembership(client, workspaceId, shift.shift_id, decider.uid);
  const hasManageRight = decider.role === 'admin'
    ? true
    : await hasAnyRight(client, decider.role, ['manage_shift_members']);
  const allowed = canDecideJoin({
    actorUid: decider.uid,
    actorRole: decider.role,
    shiftOwnerUid: ownerOf(shift),
    targetRole: target?.role ?? null,
    hasManageRight,
    isMember: membership !== null,
  });
  if (!allowed) {
    throw v2Error('forbidden', 403, {
      reason: target?.role === 'viewer' ? 'viewer-admin-only' : 'missing-right',
    });
  }
}

// Авторизация команды решения: активный профиль + правила заявки. Смена и
// цель читаются без блокировки — на каждый вызов, включая повтор.
function authorizeDecider(workspaceId, shiftId, uid) {
  return async (client, context) => {
    const decider = await loadActor(client, context.uid);
    const shift = await loadShiftRow(client, workspaceId, shiftId);
    const target = (await client.query(
      'SELECT uid,role,status FROM app_users WHERE uid=$1',
      [uid],
    )).rows[0] ?? null;
    await decideRights(client, workspaceId, decider, shift, target);
    return decider;
  };
}

// POST /api/v2/shifts/{shiftId}/join-requests — попроситься в смену.
export async function requestShiftJoin(pool, actor, input) {
  const options = input ?? {};
  const workspaceId = requireWorkspace(options.workspaceId);
  const shiftId = requireId(options.shiftId, 'shiftId');
  const operationId = requireOperation(options.operationId);
  const protocolVersion = requireProtocol(options.protocolVersion);
  const body = {};

  const authorize = async (client, context) => loadActor(client, context.uid);

  const mutate = async (client, context) => {
    const person = context.actor;
    const shift = await loadShiftRow(client, workspaceId, shiftId, {lock: true});
    requireOpenShift(shift);
    const current = Number(shift.revision);

    // Администратор работает во всех сменах без записи в участники — заявки ему
    // не нужно, и строка участия не создаётся.
    if (person.role === 'admin') {
      return {
        result: {state: 'bypass', request: null, membership: null, shift: shiftSummary(shift)},
        before: {state: 'bypass', shiftRevision: current},
        after: {state: 'bypass', shiftRevision: current},
      };
    }
    if (await loadActiveMembership(client, workspaceId, shiftId, person.uid)) {
      throw v2Error('join-already-member', 409, {shiftId, uid: person.uid});
    }
    // Старший прораб входит без заявки: «Войти» сразу пишет участника.
    if (person.role === 'senior_foreman') {
      const {membership, changed} = await ensureMembership(client, workspaceId, shiftId, person.uid, person.uid);
      const shiftRevision = changed ? current + 1 : current;
      if (changed) await bumpShiftRevision(client, workspaceId, shiftId, shiftRevision);
      return {
        result: {state: 'member', request: null, membership, shift: {...shiftSummary(shift), shiftRevision}},
        before: {state: 'bypass', shiftRevision: current},
        after: {state: 'member', shiftRevision, membershipRevision: membership.revision},
      };
    }

    const existing = await loadRequest(client, workspaceId, shiftId, person.uid, {lock: true});
    const state = joinStateFor({
      role: person.role,
      isMember: false,
      isOwner: ownerOf(shift) === person.uid,
      request: existing ? {status: existing.status, rejectScope: existing.reject_scope} : null,
    });
    if (state === 'blocked') throw v2Error('join-blocked', 403, {shiftId, uid: person.uid});
    if (existing?.status === 'pending') {
      // Уже ждёт решения: повторная просьба ничего не меняет и ревизию не двигает.
      // Проверяется до `canRequestJoin`: ожидание — не «нельзя попроситься».
      return {
        result: {state: 'pending', request: requestView(existing), membership: null, shift: shiftSummary(shift)},
        before: {state: 'pending', requestRevision: Number(existing.revision)},
        after: {state: 'pending', requestRevision: Number(existing.revision)},
      };
    }
    if (!canRequestJoin({role: person.role, state, shiftState: shift.state})) {
      throw v2Error('join-request-not-allowed', 409, {shiftId, uid: person.uid, state});
    }
    if (existing) {
      // Повторная заявка после отказа «сейчас» / отзыва — та же строка, ревизия +1.
      await client.query(
        `UPDATE shift_join_requests
            SET status='pending',reject_scope=NULL,requested_at=now(),decided_at=NULL,
                decided_by_uid=NULL,revision=revision+1
          WHERE workspace_id=$1 AND shift_id=$2 AND uid=$3`,
        [workspaceId, shiftId, person.uid],
      );
    } else {
      await client.query(
        `INSERT INTO shift_join_requests(workspace_id,shift_id,uid,status,requested_at,revision)
         VALUES($1,$2,$3,'pending',now(),1)`,
        [workspaceId, shiftId, person.uid],
      );
    }
    const request = await loadRequest(client, workspaceId, shiftId, person.uid);
    return {
      result: {state: 'pending', request: requestView(request), membership: null, shift: shiftSummary(shift)},
      before: {state: existing?.status ?? 'none', requestRevision: existing ? Number(existing.revision) : null},
      after: {state: 'pending', requestRevision: Number(request.revision)},
    };
  };

  return runV2Command({
    pool, uid: actor?.uid, workspaceId, shiftId, protocolVersion,
    operation: operationId, type: 'shift.join.request', body, authorize, mutate,
  });
}

// POST /api/v2/shifts/{shiftId}/join-requests/{uid}/approve — одобрить.
// Одобрение в одной транзакции пишет участника и переводит заявку в approved.
export async function approveShiftJoinRequest(pool, actor, input) {
  const options = input ?? {};
  const workspaceId = requireWorkspace(options.workspaceId);
  const shiftId = requireId(options.shiftId, 'shiftId');
  const uid = requireId(options.uid, 'uid');
  const operationId = requireOperation(options.operationId);
  const protocolVersion = requireProtocol(options.protocolVersion);
  const expectedRequestRevision = requireOptionalRevision(
    options.expectedRequestRevision, 'expectedRequestRevision',
  );
  const body = {uid, expectedRequestRevision};

  const mutate = async (client, context) => {
    const decider = context.actor;
    const shift = await loadShiftRow(client, workspaceId, shiftId, {lock: true});
    requireOpenShift(shift);
    // Хозяин мог смениться между авторизацией и блокировкой — правило читается
    // заново по заблокированной строке.
    const target = (await client.query(
      'SELECT uid,role,status FROM app_users WHERE uid=$1',
      [uid],
    )).rows[0] ?? null;
    await decideRights(client, workspaceId, decider, shift, target);
    const request = await loadRequest(client, workspaceId, shiftId, uid, {lock: true});
    if (!request) throw v2Error('join-request-not-found', 404, {shiftId, uid});
    if (request.status !== 'pending') throw v2Error('join-request-not-pending', 409, {shiftId, uid});
    if (expectedRequestRevision !== null && Number(request.revision) !== expectedRequestRevision) {
      throw v2Error('join-request-changed', 409, {
        expectedRequestRevision,
        actualRequestRevision: Number(request.revision),
      });
    }
    const {membership, changed} = await ensureMembership(client, workspaceId, shiftId, uid, decider.uid);
    const shiftRevision = changed ? Number(shift.revision) + 1 : Number(shift.revision);
    if (changed) await bumpShiftRevision(client, workspaceId, shiftId, shiftRevision);
    await client.query(
      `UPDATE shift_join_requests
          SET status='approved',reject_scope=NULL,decided_at=now(),decided_by_uid=$4,
              revision=revision+1
        WHERE workspace_id=$1 AND shift_id=$2 AND uid=$3`,
      [workspaceId, shiftId, uid, decider.uid],
    );
    const decided = await loadRequest(client, workspaceId, shiftId, uid);
    return {
      result: {
        request: requestView(decided),
        membership,
        shift: {...shiftSummary(shift), shiftRevision},
      },
      before: {state: 'pending', requestRevision: Number(request.revision)},
      after: {state: 'approved', requestRevision: Number(decided.revision), shiftRevision, uid},
    };
  };

  return runV2Command({
    pool, uid: actor?.uid, workspaceId, shiftId, protocolVersion,
    operation: operationId, type: 'shift.join.approve', body,
    authorize: authorizeDecider(workspaceId, shiftId, uid),
    mutate,
  });
}

// POST /api/v2/shifts/{shiftId}/join-requests/{uid}/reject — отклонить.
// scope='now' — можно попроситься снова; scope='shift' — до конца смены нет.
export async function rejectShiftJoinRequest(pool, actor, input) {
  const options = input ?? {};
  const workspaceId = requireWorkspace(options.workspaceId);
  const shiftId = requireId(options.shiftId, 'shiftId');
  const uid = requireId(options.uid, 'uid');
  const operationId = requireOperation(options.operationId);
  const protocolVersion = requireProtocol(options.protocolVersion);
  const scope = requireRejectScope(options.scope);
  const expectedRequestRevision = requireOptionalRevision(
    options.expectedRequestRevision, 'expectedRequestRevision',
  );
  const body = {uid, scope, expectedRequestRevision};

  const mutate = async (client, context) => {
    const decider = context.actor;
    const shift = await loadShiftRow(client, workspaceId, shiftId, {lock: true});
    requireOpenShift(shift);
    const target = (await client.query(
      'SELECT uid,role,status FROM app_users WHERE uid=$1',
      [uid],
    )).rows[0] ?? null;
    await decideRights(client, workspaceId, decider, shift, target);
    const request = await loadRequest(client, workspaceId, shiftId, uid, {lock: true});
    if (!request) throw v2Error('join-request-not-found', 404, {shiftId, uid});
    if (request.status !== 'pending') throw v2Error('join-request-not-pending', 409, {shiftId, uid});
    if (expectedRequestRevision !== null && Number(request.revision) !== expectedRequestRevision) {
      throw v2Error('join-request-changed', 409, {
        expectedRequestRevision,
        actualRequestRevision: Number(request.revision),
      });
    }
    await client.query(
      `UPDATE shift_join_requests
          SET status='rejected',reject_scope=$4,decided_at=now(),decided_by_uid=$5,
              revision=revision+1
        WHERE workspace_id=$1 AND shift_id=$2 AND uid=$3`,
      [workspaceId, shiftId, uid, scope, decider.uid],
    );
    const decided = await loadRequest(client, workspaceId, shiftId, uid);
    return {
      result: {request: requestView(decided), shift: shiftSummary(shift)},
      before: {state: 'pending', requestRevision: Number(request.revision)},
      after: {state: 'rejected', rejectScope: scope, requestRevision: Number(decided.revision), uid},
    };
  };

  return runV2Command({
    pool, uid: actor?.uid, workspaceId, shiftId, protocolVersion,
    operation: operationId, type: 'shift.join.reject', body,
    authorize: authorizeDecider(workspaceId, shiftId, uid),
    mutate,
  });
}

// DELETE /api/v2/shifts/{shiftId}/join-requests — человек отзывает свою заявку.
export async function withdrawShiftJoinRequest(pool, actor, input) {
  const options = input ?? {};
  const workspaceId = requireWorkspace(options.workspaceId);
  const shiftId = requireId(options.shiftId, 'shiftId');
  const operationId = requireOperation(options.operationId);
  const protocolVersion = requireProtocol(options.protocolVersion);
  const body = {};

  const authorize = async (client, context) => loadActor(client, context.uid);

  const mutate = async (client, context) => {
    const person = context.actor;
    // Отозвать можно и у закрывающейся смены: это не доступ, а отказ от заявки.
    const shift = await loadShiftRow(client, workspaceId, shiftId);
    const request = await loadRequest(client, workspaceId, shiftId, person.uid, {lock: true});
    if (!request) throw v2Error('join-request-not-found', 404, {shiftId, uid: person.uid});
    if (request.status !== 'pending') {
      throw v2Error('join-request-not-pending', 409, {shiftId, uid: person.uid});
    }
    await client.query(
      `UPDATE shift_join_requests
          SET status='withdrawn',reject_scope=NULL,decided_at=now(),decided_by_uid=$4,
              revision=revision+1
        WHERE workspace_id=$1 AND shift_id=$2 AND uid=$3`,
      [workspaceId, shiftId, person.uid, person.uid],
    );
    const withdrawn = await loadRequest(client, workspaceId, shiftId, person.uid);
    return {
      result: {request: requestView(withdrawn), shift: shiftSummary(shift)},
      before: {state: 'pending', requestRevision: Number(request.revision)},
      after: {state: 'withdrawn', requestRevision: Number(withdrawn.revision), uid: person.uid},
    };
  };

  return runV2Command({
    pool, uid: actor?.uid, workspaceId, shiftId, protocolVersion,
    operation: operationId, type: 'shift.join.withdraw', body, authorize, mutate,
  });
}

// POST /api/v2/shifts/{shiftId}/owner — хозяин передаёт смену участнику.
// Меняются `startedByUid`/`startedBy` и ревизия смены; старый хозяин остаётся
// участником, поэтому строка `shift_members` не трогается.
export async function transferShiftOwner(pool, actor, input) {
  const options = input ?? {};
  const workspaceId = requireWorkspace(options.workspaceId);
  const shiftId = requireId(options.shiftId, 'shiftId');
  const uid = requireId(options.uid, 'uid');
  const operationId = requireOperation(options.operationId);
  const protocolVersion = requireProtocol(options.protocolVersion);
  const body = {uid};

  const authorize = async (client, context) => {
    const current = await loadActor(client, context.uid);
    const shift = await loadShiftRow(client, workspaceId, shiftId);
    if (!canTransferShiftOwner({actorUid: current.uid, actorRole: current.role, shiftOwnerUid: ownerOf(shift)})) {
      throw v2Error('forbidden', 403, {reason: 'not-shift-owner'});
    }
    return current;
  };

  const mutate = async (client, context) => {
    const current = context.actor;
    const shift = await loadShiftRow(client, workspaceId, shiftId, {lock: true});
    requireOpenShift(shift);
    if (!canTransferShiftOwner({actorUid: current.uid, actorRole: current.role, shiftOwnerUid: ownerOf(shift)})) {
      throw v2Error('forbidden', 403, {reason: 'not-shift-owner'});
    }
    const previousOwnerUid = ownerOf(shift);
    if (previousOwnerUid === uid) {
      // Уже хозяин: честный no-op, ревизия не двигается зря.
      return {
        result: {shift: {...shiftSummary(shift)}},
        before: {ownerUid: previousOwnerUid, shiftRevision: Number(shift.revision)},
        after: {ownerUid: previousOwnerUid, shiftRevision: Number(shift.revision)},
      };
    }
    const target = (await client.query(
      'SELECT uid,display_name,role,status FROM app_users WHERE uid=$1',
      [uid],
    )).rows[0] ?? null;
    // Передать смену можно только участнику: иначе он не увидит линию.
    if (!target || target.status !== 'active'
        || !(await loadActiveMembership(client, workspaceId, shiftId, uid))) {
      throw v2Error('owner-not-member', 409, {shiftId, uid});
    }
    // Передача смены пишет отдельные колонки хозяина, а не payload: автора
    // смены (`startedByUid`/`startedBy`) менять нельзя — это происхождение
    // строки, защищённое триггером 025.
    const updated = (await client.query(
      `UPDATE shifts SET owner_uid=$3,owner_name_snapshot=$4,owner_since=now(),
              revision=revision+1
        WHERE workspace_id=$1 AND shift_id=$2
        RETURNING ${SHIFT_FIELDS}`,
      [workspaceId, shiftId, uid, target.display_name],
    )).rows[0];    return {
      result: {shift: shiftSummary(updated)},
      before: {ownerUid: previousOwnerUid, shiftRevision: Number(shift.revision)},
      after: {ownerUid: uid, shiftRevision: Number(updated.revision)},
    };
  };

  return runV2Command({
    pool, uid: actor?.uid, workspaceId, shiftId, protocolVersion,
    operation: operationId, type: 'shift.owner.transfer', body, authorize, mutate,
  });
}

// GET /api/v2/shifts/{shiftId}/join-requests — заявки смены.
//
// Наблюдателя видит только администратор: его строки не отдаются остальным
// вообще, поэтому фильтр стоит в SQL, а не в клиенте.
export async function listShiftJoinRequests(pool, actor, options = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new TypeError('listShiftJoinRequests requires a database pool');
  const who = requireActor(actor);
  const workspaceId = requireWorkspace(options.workspaceId);
  const shiftId = requireId(options.shiftId, 'shiftId');
  const limit = requireLimit(options.limit);
  const cursor = options.cursor === undefined || options.cursor === null
    ? null
    : decodeRequestCursor(options.cursor);

  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const shift = await loadShiftRow(client, workspaceId, shiftId);
    // Список заявок — управленческое чтение: хозяин, старший прораб,
    // администратор и участник с правом `manage_shift_members`.
    const membership = who.role === 'admin'
      ? null
      : await loadActiveMembership(client, workspaceId, shiftId, who.uid);
    const hasManageRight = who.role === 'admin'
      ? true
      : await hasAnyRight(client, who.role, ['manage_shift_members'], {share: false});
    if (!canDecideJoin({
      actorUid: who.uid,
      actorRole: who.role,
      shiftOwnerUid: ownerOf(shift),
      targetRole: null,
      hasManageRight,
      isMember: membership !== null,
    })) {
      throw v2Error('forbidden', 403, {reason: 'missing-right'});
    }

    const params = [workspaceId, shiftId];
    let keyset = '';
    if (cursor) {
      params.push(cursor.requestedAt.toISOString(), cursor.uid);
      keyset = `AND (r.requested_at,r.uid) < ($${params.length - 1}::timestamptz,$${params.length}::text)`;
    }
    params.push(limit + 1);
    const pageSize = `$${params.length}`;
    // viewer виден только администратору: для остальных его строк нет.
    const hideViewer = who.role === 'admin' ? '' : "AND u.role <> 'viewer'";
    const rows = (await client.query(
      `SELECT ${REQUEST_FIELDS}
         FROM shift_join_requests r JOIN app_users u ON u.uid=r.uid
        WHERE r.workspace_id=$1 AND r.shift_id=$2 ${hideViewer} ${keyset}
        ORDER BY r.requested_at DESC, r.uid DESC
        LIMIT ${pageSize}`,
      params,
    )).rows;
    await client.query('COMMIT');
    const page = rows.slice(0, limit);
    const ownerUid = ownerOf(shift);
    return {
      shift: shiftSummary(shift),
      items: page.map(row => ({
        ...requestView(row),
        // Кнопки «Одобрить/Отклонить» клиент показывает по этому флагу;
        // окончательное решение всё равно принимает сервер.
        canDecide: canDecideJoin({
          actorUid: who.uid,
          actorRole: who.role,
          shiftOwnerUid: ownerUid,
          targetRole: row.role,
          hasManageRight,
          isMember: membership !== null,
        }),
      })),
      nextCursor: rows.length > limit
        ? encodeRequestCursor({requestedAt: page[page.length - 1].requested_at, uid: page[page.length - 1].uid})
        : null,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
