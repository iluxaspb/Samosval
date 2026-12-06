// Правила лобби и заявок на смену (этап 1, решение владельца 30.11.2026).
//
// Здесь только чистые функции: ни базы, ни побочных эффектов. Их вызывают
// серверные команды (`shift-join-v2.mjs`), чтение списка и снапшота
// (`shift-read-v2.mjs`), закрытие смены (`shift-close-v2.mjs`) и снятие
// участника (`shift-members-v2.mjs`), поэтому правило существует в одном месте,
// а не копируется по маршрутам. Тесты без базы проверяют именно этот файл.
//
// Контракт состояний в списке смен (design §«Сервер»):
//   member      — человек уже участник смены;
//   pending     — его заявка ждёт решения;
//   can-request — можно попроситься;
//   bypass      — входит без заявки (администратор, старший прораб, хозяин);
//   blocked     — вход закрыт: по нему стоит отказ «на эту смену»
//                 (reject_scope='shift') либо смена уже закрывается.
//
// `blocked` для закрывающейся смены появился 01.12.2026: сервер и раньше
// отказывал в заявке (`canRequestJoin` требует `active`), но список отдавал
// `can-request`, и клиент предлагал «Присоединиться» на смену, куда вход уже
// закрыт. Отдельное поле `closing` говорит клиенту показать «Смена закрывается»,
// а не «отказ».
//
// Роли, которые входят в любую смену без заявки: администратор работает во
// всех сменах без записи в участники, старший прораб — «Войти» без заявки.

export const JOIN_STATES = Object.freeze(['member', 'pending', 'can-request', 'bypass', 'blocked']);

// Роли, входящие без заявки. Наблюдатель (viewer) сюда не входит: он просится
// и ждёт одобрения администратора.
export const BYPASS_ROLES = Object.freeze(['admin', 'senior_foreman']);

// Кто может закрыть смену и снять участника: хозяин смены, старший прораб,
// администратор. Прочие участники — нет, даже с правом close_shift.
export const SHIFT_MANAGER_ROLES = Object.freeze(['admin', 'senior_foreman']);

// Отказ «на эту смену»: до конца смены заявки не принимаются.
export const SHIFT_WIDE_REJECT = 'shift';

export function isBypassRole(role) {
  return BYPASS_ROLES.includes(role);
}

// Состояние текущего человека для одной смены. `request` — сохранённая заявка
// ({status, rejectScope}) или null. Участник и обход важнее заявки: если человек
// уже в смене, остаток старой заявки ничего не меняет.
//
// `closing` — смена уже закрывается (`state='closing'`). Войти в неё как новый
// участник нельзя, но завершить закрытие должны те, кто имеет на это право:
// участник остаётся `member`, администратор, старший прораб и хозяин получают
// `bypass` (они могут открыть смену и довести закрытие). Остальным — `blocked`.
// Жалоба №92 (06.12.2026): раньше `blocked` получал и администратор, который
// эту смену открыл, — его выкидывало из смены с текстом «Смена не начата», и
// закрыть её было некому.
export function joinStateFor({ role, isMember = false, isOwner = false, request = null, closing = false } = {}) {
  if (isMember === true) return 'member';
  if (closing === true) return (isBypassRole(role) || isOwner === true) ? 'bypass' : 'blocked';
  if (isBypassRole(role) || isOwner === true) return 'bypass';
  if (request?.status === 'pending') return 'pending';
  if (request?.status === 'rejected' && request.rejectScope === SHIFT_WIDE_REJECT) return 'blocked';
  return 'can-request';
}

// Может ли человек попроситься в эту смену. Запрещено: смена не открыта,
// он уже участник, по нему стоит отказ «на эту смену». Администратор и старший
// прораб не просятся вовсе — у них вход без заявки.
export function canRequestJoin({ role, state, shiftState }) {
  if (shiftState !== 'active') return false;
  if (isBypassRole(role)) return false;
  return state === 'can-request';
}

// Кто решает заявку: администратор — всегда; наблюдателя — только он;
// старший прораб и хозяин смены — без отдельного права; участник с правом
// `manage_shift_members` — тоже может.
export function canDecideJoin({ actorUid, actorRole, shiftOwnerUid, targetRole, hasManageRight = false, isMember = false } = {}) {
  if (actorRole === 'admin') return true;
  // Инкогнито наблюдателя: его заявку видит и решает только администратор.
  if (targetRole === 'viewer') return false;
  if (SHIFT_MANAGER_ROLES.includes(actorRole)) return true;
  if (typeof actorUid === 'string' && actorUid.length > 0 && actorUid === shiftOwnerUid) return true;
  return isMember === true && hasManageRight === true;
}

// Закрытие смены: хозяин, старший прораб, администратор.
export function canCloseShift({ actorUid, actorRole, shiftOwnerUid } = {}) {
  if (SHIFT_MANAGER_ROLES.includes(actorRole)) return true;
  return typeof actorUid === 'string' && actorUid.length > 0 && actorUid === shiftOwnerUid;
}

// Снятие участника: тот же список, что и закрытие.
export function canRemoveShiftMember(options = {}) {
  return canCloseShift(options);
}

// Передача смены: только текущий хозяин и администратор.
export function canTransferShiftOwner({ actorUid, actorRole, shiftOwnerUid } = {}) {
  if (actorRole === 'admin') return true;
  return typeof actorUid === 'string' && actorUid.length > 0 && actorUid === shiftOwnerUid;
}

// Пометка «просрочена»: смена открыта (active/closing), а её рабочая дата уже
// прошла. Смена сама не закрывается — это только честная пометка для людей.
export function isOverdueShift({ state, workDate, today } = {}) {
  if (state !== 'active' && state !== 'closing') return false;
  if (typeof workDate !== 'string' || typeof today !== 'string') return false;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate) || !/^\d{4}-\d{2}-\d{2}$/.test(today)) return false;
  // ISO-даты одной длины сравниваются лексикографически так же, как по времени.
  return workDate < today;
}

// Рабочая дата Москвы: дата смены всегда московская, а не серверная локальная.
export function moscowDate(ms = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(ms);
  const part = type => parts.find(item => item.type === type)?.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}
