// Правила экрана «Кто сейчас онлайн» (этап 2, решение владельца 30.11.2026).
//
// Здесь только чистые функции: ни базы, ни побочных эффектов. Их вызывают
// серверные чтения и запись отметки (`presence-v2.mjs`), а тесты без базы
// проверяют именно этот файл.
//
// Главное правило — видимость. Наблюдатель (viewer) работает инкогнито: его
// строка не попадает в ответ никому, кроме администратора, и фильтр стоит на
// сервере (здесь и в SQL), а не на клиенте. Старший прораб видит все смены, но
// без наблюдателя; остальные роли — только свои открытые смены.
//
// «Онлайн» — не дольше двух минут без обновления: телефон в кармане на минуту
// не должен показывать «ушёл». Отметка пишется не чаще одного раза в 30 секунд;
// те же 30 секунд повторены в SQL-условии, поэтому два одновременных запроса не
// превращаются в две записи.

export const PRESENCE_ONLINE_WINDOW_MS = 120_000;
export const PRESENCE_HEARTBEAT_INTERVAL_MS = 30_000;
export const PRESENCE_OVERVIEW_FORMAT = 'samosval-presence-overview';
export const PRESENCE_HEARTBEAT_FORMAT = 'samosval-presence-heartbeat';

// Роли, которым открыт весь список смен. Наблюдатель в этот список не входит
// ни при каких условиях: `includeViewer` включает только администратор.
const ALL_SHIFT_ROLES = Object.freeze(['admin', 'senior_foreman']);

function toMs(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.length > 0) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

// Онлайн — отметка не старше двух минут. Будущая отметка (часы устройства
// убежали вперёд) считается свежей: человек точно не «ушёл».
export function isPresenceOnline(lastSeenAt, now = Date.now()) {
  const seen = toMs(lastSeenAt);
  if (seen === null) return false;
  return now - seen < PRESENCE_ONLINE_WINDOW_MS;
}

// Писать отметку можно, если её ещё нет или прошло не меньше 30 секунд.
// Условие обязано совпадать с SQL-условием в `presence-v2.mjs`.
export function shouldWritePresence(lastSeenAt, now = Date.now()) {
  const seen = toMs(lastSeenAt);
  if (seen === null) return true;
  return now - seen >= PRESENCE_HEARTBEAT_INTERVAL_MS;
}

// Кто что видит (design, таблица «Кто что видит»):
//   admin          — все смены и «вне смены», включая наблюдателя;
//   senior_foreman — все смены и «вне смены», без наблюдателя;
//   остальные     — только свои открытые смены, без наблюдателя.
// «Вне смены» для остальных пусто: иначе обычный участник увидел бы людей из
// чужих смен, а разделение по сменам и есть смысл экрана.
export function presenceVisibility(role) {
  if (role === 'admin') {
    return { allShifts: true, includeViewer: true, showOutside: true };
  }
  if (role === 'senior_foreman') {
    return { allShifts: true, includeViewer: false, showOutside: true };
  }
  return { allShifts: false, includeViewer: false, showOutside: false };
}

// Сравнение строк без Intl: серверный Node может быть собран с малым ICU, где
// `localeCompare('ru')` бросает RangeError. Для имён достаточно порядка кодовых
// точек: кириллица в Unicode идёт по алфавиту, а результат стабилен на любом
// сервере и в любом тесте.
function compareText(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function byNameThenUid(a, b) {
  const byName = compareText(a.name, b.name);
  if (byName !== 0) return byName;
  return compareText(a.uid, b.uid);
}

function orderMembers(a, b) {
  if (a.online !== b.online) return a.online ? -1 : 1;
  return byNameThenUid(a, b);
}

function orderShifts(a, b) {
  if (a.online !== b.online) return a.online > b.online ? -1 : 1;
  const byDate = compareText(b.workDate, a.workDate);
  if (byDate !== 0) return byDate;
  const byObject = compareText(a.objectName, b.objectName);
  if (byObject !== 0) return byObject;
  return compareText(a.shiftId, b.shiftId);
}

// Сборка ответа `GET /api/v2/presence/overview` из уже прочитанных строк.
//
// Вход:
//   shifts   — открытые смены [{shiftId, objectName, shiftKind, workDate, ownerName}];
//   members  — участники этих смен [{shiftId, uid, name, role, status?}];
//   presence — отметки [{uid, lastSeenAt}] по рабочему пространству;
//   outside  — кандидаты «вне смены» [{uid, name, role, status?}] (их уже
//              отобрал SQL: активные и без открытой смены).
//
// Выход — ровно форма дизайна: format, version, readAt, shifts, outside.
export function buildPresenceOverview({ actorRole, now = Date.now(), shifts = [], members = [], presence = [], outside = [] } = {}) {
  const visibility = presenceVisibility(actorRole);
  const seen = new Map();
  for (const row of presence) {
    const uid = typeof row?.uid === 'string' ? row.uid : null;
    if (!uid) continue;
    seen.set(uid, toMs(row.lastSeenAt ?? row.last_seen_at));
  }

  const groups = new Map();
  for (const row of shifts) {
    if (!row || typeof row.shiftId !== 'string' || row.shiftId.length === 0) continue;
    if (groups.has(row.shiftId)) continue;
    groups.set(row.shiftId, {
      shiftId: row.shiftId,
      objectName: typeof row.objectName === 'string' ? row.objectName : null,
      shiftKind: row.shiftKind === 'night' ? 'night' : 'day',
      workDate: typeof row.workDate === 'string' ? row.workDate : null,
      ownerName: typeof row.ownerName === 'string' ? row.ownerName : null,
      // Хозяин смены нужен клиенту, чтобы показать «Хозяин · Вы» и открыть
      // управление сменными правами только тем, кому это можно (решение
      // владельца 01.12.2026).
      ownerUid: typeof row.ownerUid === 'string' && row.ownerUid ? row.ownerUid : null,
      online: 0,
      members: [],
    });
  }

  for (const row of members) {
    const group = groups.get(row?.shiftId);
    if (!group) continue;
    if (typeof row.uid !== 'string' || row.uid.length === 0) continue;
    // Отключённые и ожидающие подтверждения люди в списки не попадают.
    if (row.status !== undefined && row.status !== 'active') continue;
    // Наблюдатель — только для администратора.
    if (row.role === 'viewer' && !visibility.includeViewer) continue;
    const lastSeenAt = seen.get(row.uid) ?? null;
    group.members.push({
      uid: row.uid,
      name: typeof row.name === 'string' ? row.name : '',
      role: typeof row.role === 'string' ? row.role : '',
      online: isPresenceOnline(lastSeenAt, now),
      lastSeenAt,
    });
  }

  const resultShifts = [...groups.values()].map(group => {
    group.members.sort(orderMembers);
    group.online = group.members.reduce((count, member) => count + (member.online ? 1 : 0), 0);
    return group;
  }).sort(orderShifts);

  const resultOutside = [];
  if (visibility.showOutside) {
    for (const row of outside) {
      if (!row || typeof row.uid !== 'string' || row.uid.length === 0) continue;
      if (row.status !== undefined && row.status !== 'active') continue;
      if (row.role === 'viewer' && !visibility.includeViewer) continue;
      const lastSeenAt = seen.get(row.uid) ?? null;
      // «Вне смены» — только те, у кого есть отметка: без неё человека не
      // отличить от «не заходил», а придумывать время нельзя.
      if (lastSeenAt === null) continue;
      resultOutside.push({
        uid: row.uid,
        name: typeof row.name === 'string' ? row.name : '',
        role: typeof row.role === 'string' ? row.role : '',
        online: isPresenceOnline(lastSeenAt, now),
        lastSeenAt,
      });
    }
    resultOutside.sort(orderMembers);
  }

  return {
    format: PRESENCE_OVERVIEW_FORMAT,
    version: 1,
    readAt: now,
    shifts: resultShifts,
    outside: resultOutside,
  };
}
