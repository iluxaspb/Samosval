// Наблюдатель инкогнито в играх (design 2026-12-01, «Общие ограничения»).
//
// Рейтинг и кошелёк клиент считает сам из записей, которые отдаёт сервер
// (`GET /api/v1/games`: `records`, `players`, `adjustments`). Поэтому фильтр
// стоит на сервере: строки наблюдателя (viewer) не попадают в ответ никому,
// кроме администратора.
//
// Свою строку человек видит всегда. Иначе собственный кошелёк и ранг
// наблюдателя обнулились бы: клиент складывает начисления именно из `records`.
// Это та же логика, что у состава смены («свою строку человек видит всегда»),
// и она не выдаёт наблюдателя другим людям.
//
// Функции чистые: их вызывают `game-store.mjs` и тесты без базы.

// Кто именно наблюдатель: uid и почта (почта нужна старым записям, где нет
// uid — например, штрафу за удалённый рейс).
export function hiddenViewerIdentities(rows = []) {
  const uids = new Set();
  const emails = new Set();
  for (const row of rows) {
    if (typeof row?.uid === 'string' && row.uid.length > 0) uids.add(row.uid);
    const email = typeof row?.email === 'string' ? row.email.trim().toLowerCase() : '';
    if (email) emails.add(email);
  }
  return { uids, emails };
}

export function hasHiddenViewers(hidden) {
  return Boolean(hidden && (hidden.uids.size > 0 || hidden.emails.size > 0));
}

const UID_FIELDS = Object.freeze(['userUid', 'targetUid', 'createdByUid', 'uid']);
const EMAIL_FIELDS = Object.freeze(['userEmail', 'targetEmail', 'createdByEmail', 'email']);

function recordIdentities(record) {
  const uids = [];
  const emails = [];
  for (const field of UID_FIELDS) {
    if (typeof record?.[field] === 'string' && record[field].length > 0) uids.push(record[field]);
  }
  for (const field of EMAIL_FIELDS) {
    if (typeof record?.[field] === 'string' && record[field].length > 0) {
      emails.push(record[field].trim().toLowerCase());
    }
  }
  return { uids, emails };
}

function selfIdentity(self = {}) {
  const uid = typeof self?.uid === 'string' && self.uid.length > 0 ? self.uid : null;
  const email = typeof self?.email === 'string' && self.email.length > 0
    ? self.email.trim().toLowerCase()
    : null;
  return { uid, email };
}

// Строка наблюдателя скрывается, если она не про самого читателя.
export function isHiddenGameRecord(record, hidden, self = {}) {
  if (!hasHiddenViewers(hidden)) return false;
  const { uids, emails } = recordIdentities(record);
  const viewerUid = uids.some(uid => hidden.uids.has(uid));
  const viewerEmail = emails.some(email => hidden.emails.has(email));
  if (!viewerUid && !viewerEmail) return false;
  const me = selfIdentity(self);
  if (me.uid && uids.some(uid => uid === me.uid)) return false;
  if (me.email && emails.some(email => email === me.email)) return false;
  return true;
}

export function visibleGameRecords(records = [], { hidden, self, admin = false } = {}) {
  if (admin || !hasHiddenViewers(hidden)) return records;
  return records.filter(record => !isHiddenGameRecord(record, hidden, self));
}

// `players` — карта uid → итоги раундов; рейтинг клиента строится по ней.
export function visibleGamePlayers(players = {}, { hidden, self, admin = false } = {}) {
  if (admin || !hasHiddenViewers(hidden) || !players || typeof players !== 'object') return players;
  const me = selfIdentity(self);
  const result = {};
  for (const [uid, value] of Object.entries(players)) {
    if (hidden.uids.has(uid) && uid !== me.uid) continue;
    result[uid] = value;
  }
  return result;
}
