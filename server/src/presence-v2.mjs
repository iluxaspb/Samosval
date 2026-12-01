import { v2Error } from './v2-errors.mjs';
import { ROLES } from './identity-rules.mjs';
import { hasShiftOwnerColumns } from './shift-owner-columns.mjs';
import {
  PRESENCE_HEARTBEAT_FORMAT,
  buildPresenceOverview,
  presenceVisibility,
} from './presence-rules.mjs';

// «Кто сейчас онлайн» — серверная часть этапа 2 (design 2026-12-01, решение
// владельца 30.11.2026).
//
// Два маршрута, и оба требуют обычного входа (роутер уже проверил сессию и
// активный профиль через `loadActor`):
//
//   POST /api/v2/presence/heartbeat — отметка времени «я в приложении»;
//   GET  /api/v2/presence/overview  — кто онлайн, по сменам и вне смен.
//
// Отметка — не команда данных: у неё нет operationId, квитанции и аудита.
// Поэтому она пишется напрямую, а не через `runV2Command`. Чаще одного раза в
// 30 секунд строка не обновляется: телефон присылает heartbeat каждые 45
// секунд, а два открытых окна не должны удваивать запись. То же условие стоит
// в SQL (`WHERE last_seen_at <= ... - interval '30 seconds'`), поэтому гонка
// двух одновременных запросов не превращается в две записи.
//
// Правила видимости — в `presence-rules.mjs`: наблюдатель не отдаётся никому,
// кроме администратора, и это фильтр сервера, а не клиента. Здесь только SQL,
// который заранее отбрасывает отключённых, чужие смены и наблюдателя.

const ID = /^[A-Za-z0-9_-]{1,160}$/;

// Открытая смена для экрана и для `last_shift_id`: занимает линию, но ещё не
// закрывается. Это те же условия, что у игры «нужна открытая смена», поэтому
// «в смене» на экране и «можно играть» не расходятся.
const OPEN_SHIFT_SQL = `s.is_active = true
  AND s.payload->>'closing' IS DISTINCT FROM 'true'
  AND s.shift_type_resolution IN ('source','manual')
  AND s.payload->>'restored' IS DISTINCT FROM 'true'`;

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

function requireNow(value) {
  if (value === undefined || value === null) return Date.now();
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('presence now must be epoch milliseconds');
  return value;
}

async function hasPresenceTable(client) {
  const row = (await client.query(
    "SELECT to_regclass('public.user_presence') IS NOT NULL AS present",
  )).rows[0];
  return row?.present === true;
}

// Открытая смена человека, если он в ней участник или её хозяин. Одна — самая
// свежая: в `last_shift_id` нужна подсказка, а не весь список. Хозяин тоже
// считается «в смене»: администратор управляет без членства и не появляется в
// `shift_members`, но смена всё равно его.
async function openShiftOf(client, workspaceId, uid) {
  const hasOwner = await hasShiftOwnerColumns(client);
  const ownerUidExpr = hasOwner
    ? 'COALESCE(s.owner_uid, s.opened_by_uid)'
    : 's.opened_by_uid';
  const row = (await client.query(
    `SELECT rows.shift_id
       FROM (
         SELECT s.shift_id, s.opened_at
           FROM shift_members m
           JOIN shifts s ON s.workspace_id=m.workspace_id AND s.shift_id=m.shift_id
          WHERE m.workspace_id=$1 AND m.uid=$2 AND m.removed_at IS NULL
            AND ${OPEN_SHIFT_SQL}
         UNION
         SELECT s.shift_id, s.opened_at
           FROM shifts s
          WHERE s.workspace_id=$1 AND ${ownerUidExpr}=$2
            AND ${OPEN_SHIFT_SQL}
       ) rows
      ORDER BY rows.opened_at DESC, rows.shift_id COLLATE "C" ASC
      LIMIT 1`,
    [workspaceId, uid],
  )).rows[0];
  return row?.shift_id ?? null;
}

// Отметка «я здесь». Возвращает `saved:false`, когда запись пропущена по
// троттлингу: это не ошибка, а нормальный ответ на частый heartbeat.
export async function heartbeat(pool, actor, options = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new TypeError('heartbeat requires a database pool');
  const who = requireActor(actor);
  const workspaceId = requireWorkspace(options.workspaceId);
  const now = requireNow(options.now);
  const client = await pool.connect();
  try {
    if (!(await hasPresenceTable(client))) {
      // Миграция 036 ещё не применена: писать некуда. Честный отказ лучше
      // молчаливого «ok», после которого экран покажет пустоту.
      throw v2Error('maintenance', 503, { reason: 'presence-table-missing' });
    }
    const shiftId = await openShiftOf(client, workspaceId, who.uid);
    const written = (await client.query(
      `INSERT INTO user_presence(workspace_id, uid, last_seen_at, last_shift_id)
       VALUES ($1, $2, $3::timestamptz, $4)
       ON CONFLICT (workspace_id, uid) DO UPDATE
          SET last_seen_at = EXCLUDED.last_seen_at,
              last_shift_id = EXCLUDED.last_shift_id
        WHERE user_presence.last_seen_at <= EXCLUDED.last_seen_at - interval '30 seconds'
       RETURNING last_seen_at`,
      [workspaceId, who.uid, new Date(now), shiftId],
    )).rows[0];
    if (written) {
      return {
        format: PRESENCE_HEARTBEAT_FORMAT,
        version: 1,
        saved: true,
        lastSeenAt: new Date(written.last_seen_at).getTime(),
      };
    }
    const current = (await client.query(
      'SELECT last_seen_at FROM user_presence WHERE workspace_id=$1 AND uid=$2',
      [workspaceId, who.uid],
    )).rows[0];
    return {
      format: PRESENCE_HEARTBEAT_FORMAT,
      version: 1,
      saved: false,
      lastSeenAt: current ? new Date(current.last_seen_at).getTime() : now,
    };
  } finally {
    client.release();
  }
}

// Кто онлайн: открытые смены с составом и люди вне смен. Ответ собирает
// `buildPresenceOverview` — там же сортировка и фильтр наблюдателя.
export async function readPresenceOverview(pool, actor, options = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new TypeError('readPresenceOverview requires a database pool');
  const who = requireActor(actor);
  const workspaceId = requireWorkspace(options.workspaceId);
  const now = requireNow(options.now);
  const visibility = presenceVisibility(who.role);
  const client = await pool.connect();
  try {
    // Одно согласованное чтение: состав смены и отметки не разъедутся.
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    if (!(await hasPresenceTable(client))) {
      // Экран должен открыться и честно показать «никого»: это чтение, а не
      // запись, поэтому падать из-за неприменённой миграции незачем.
      await client.query('COMMIT');
      return buildPresenceOverview({ actorRole: who.role, now });
    }

    const hasOwner = await hasShiftOwnerColumns(client);
    const ownerExpr = hasOwner
      ? 'COALESCE(s.owner_name_snapshot, s.opened_by_name_snapshot)'
      : 's.opened_by_name_snapshot';
    // Хозяин смены — тот, кому она передана, иначе её автор. Администратор
    // управляет сменой без членства и в `shift_members` не попадает, поэтому
    // иначе мастер не видел бы в своей смене администратора-хозяина
    // (замечание владельца 01.12.2026).
    const ownerUidExpr = hasOwner
      ? 'COALESCE(s.owner_uid, s.opened_by_uid)'
      : 's.opened_by_uid';

    const shiftParams = [workspaceId];
    let membershipFilter = '';
    if (!visibility.allShifts) {
      shiftParams.push(who.uid);
      membershipFilter = `AND EXISTS (
        SELECT 1 FROM shift_members own
         WHERE own.workspace_id=s.workspace_id AND own.shift_id=s.shift_id
           AND own.uid=$2 AND own.removed_at IS NULL)`;
    }
    const shiftRows = (await client.query(
      `SELECT s.shift_id, s.object_name_snapshot, s.shift_type,
              to_char(s.work_date,'YYYY-MM-DD') AS work_date,
              ${ownerExpr} AS owner_name,
              ${ownerUidExpr} AS owner_uid
         FROM shifts s
        WHERE s.workspace_id=$1
          AND ${OPEN_SHIFT_SQL}
          ${membershipFilter}
        ORDER BY s.opened_at DESC, s.shift_id COLLATE "C" ASC`,
      shiftParams,
    )).rows;

    const shiftIds = shiftRows.map(row => row.shift_id);
    const memberFilter = visibility.includeViewer ? '' : "AND u.role <> 'viewer'";
    // Состав = участники + хозяева смен. `UNION` (не `UNION ALL`) убирает
    // дубликат, когда хозяин и так в составе.
    const memberRows = shiftIds.length === 0 ? [] : (await client.query(
      `SELECT rows.shift_id, rows.uid, rows.display_name, rows.role, rows.status
         FROM (
           SELECT m.shift_id, u.uid, u.display_name, u.role, u.status
             FROM shift_members m
             JOIN app_users u ON u.uid=m.uid
            WHERE m.workspace_id=$1 AND m.shift_id = ANY($2::text[])
              AND m.removed_at IS NULL
              AND u.status='active'
              ${memberFilter}
           UNION
           SELECT s.shift_id, u.uid, u.display_name, u.role, u.status
             FROM shifts s
             JOIN app_users u ON u.uid = ${ownerUidExpr}
            WHERE s.workspace_id=$1 AND s.shift_id = ANY($2::text[])
              AND u.status='active'
              ${memberFilter}
         ) rows
        ORDER BY rows.shift_id COLLATE "C", rows.display_name COLLATE "C", rows.uid COLLATE "C"`,
      [workspaceId, shiftIds],
    )).rows;

    const presenceRows = (await client.query(
      'SELECT uid, last_seen_at FROM user_presence WHERE workspace_id=$1',
      [workspaceId],
    )).rows;

    // «Вне смены» — активные люди с отметкой и без открытой смены. Для
    // остальных ролей список пуст: они видят только свои смены.
    let outsideRows = [];
    if (visibility.showOutside) {
      outsideRows = (await client.query(
        `SELECT u.uid, u.display_name, u.role, u.status
           FROM user_presence p
           JOIN app_users u ON u.uid=p.uid
          WHERE p.workspace_id=$1
            AND u.status='active'
            ${memberFilter}
            AND NOT EXISTS (
              SELECT 1
                FROM shift_members m
                JOIN shifts s ON s.workspace_id=m.workspace_id AND s.shift_id=m.shift_id
               WHERE m.workspace_id=$1 AND m.uid=u.uid AND m.removed_at IS NULL
                 AND ${OPEN_SHIFT_SQL})
            AND NOT EXISTS (
              SELECT 1
                FROM shifts s
               WHERE s.workspace_id=$1 AND ${ownerUidExpr}=u.uid
                 AND ${OPEN_SHIFT_SQL})`,
        [workspaceId],
      )).rows;
    }
    await client.query('COMMIT');

    return buildPresenceOverview({
      actorRole: who.role,
      now,
      shifts: shiftRows.map(row => ({
        shiftId: row.shift_id,
        objectName: row.object_name_snapshot,
        shiftKind: row.shift_type,
        workDate: row.work_date,
        ownerName: row.owner_name,
        ownerUid: row.owner_uid,
      })),
      members: memberRows.map(row => ({
        shiftId: row.shift_id,
        uid: row.uid,
        name: row.display_name,
        role: row.role,
        status: row.status,
      })),
      presence: presenceRows.map(row => ({
        uid: row.uid,
        lastSeenAt: new Date(row.last_seen_at).getTime(),
      })),
      outside: outsideRows.map(row => ({
        uid: row.uid,
        name: row.display_name,
        role: row.role,
        status: row.status,
      })),
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
