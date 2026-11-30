// Правила настройки приветственного экрана по ролям (этап 3, решение
// владельца 30.11.2026).
//
// Здесь только чистые функции: ни базы, ни побочных эффектов. Их вызывают
// серверные чтения и запись матрицы (`lobby-sections-v2.mjs`), а тесты без базы
// проверяют именно этот файл.
//
// Главное правило — настройка может только СУЖАТЬ права. Действующий набор
// человека = права его роли (`role_permissions`, вкладки) И разрешение раздела.
// Включение клетки в админке не выдаёт право: если вкладки нет, раздел не
// появится. Поэтому `effectiveLobbySections` всегда сверяет настройку с правами,
// а не берёт её одну.
//
// Значения по умолчанию повторяют поведение версии 1.12.0, кроме правила
// владельца: наблюдателю (viewer) игры, чат и админка запрещены. Чат в 1.12.0
// показывался плиткой-обещанием «скоро»; здесь он закрыт настройкой, пока чата
// нет в коде.

import { v2Error } from './v2-errors.mjs';

export const LOBBY_SECTIONS = Object.freeze([
  'games',
  'timesheet_history',
  'directories',
  'history',
  'settings',
  'admin',
  'online',
  'chat',
  'line',
]);

export const LOBBY_SECTIONS_FORMAT = 'samosval-lobby-sections';
export const LOBBY_SECTIONS_ADMIN_FORMAT = 'samosval-lobby-sections-admin';

// Раздел -> вкладка прав, которая его открывает. `null` — отдельного права нет:
// раздел либо служебный (настройки, «кто онлайн»), либо управляется только
// настройкой (игры, чат). Админка проверяется по роли, а не по вкладке.
export const LOBBY_SECTION_TABS = Object.freeze({
  games: null,
  timesheet_history: 'timesheet',
  directories: 'archive',
  history: 'report',
  settings: null,
  admin: null,
  online: null,
  chat: null,
  line: 'line',
});

// Матрица по умолчанию: роль -> раздел -> разрешено.
//   admin          — всё, включая админку; чат и линия без смены закрыты;
//   senior_foreman — как админ, но без админки;
//   foreman        — как старший прораб (вкладки табеля ему дают права);
//   master/lopater — вкладок табеля, справочников и истории нет;
//   viewer         — правило владельца: игры, чат, админка закрыты; остальное
//                    как у активного пользователя без прав.
export const LOBBY_SECTION_DEFAULTS = Object.freeze({
  admin: Object.freeze({
    games: true, timesheet_history: true, directories: true, history: true,
    settings: true, admin: true, online: true, chat: false, line: false,
  }),
  senior_foreman: Object.freeze({
    games: true, timesheet_history: true, directories: true, history: true,
    settings: true, admin: false, online: true, chat: false, line: false,
  }),
  foreman: Object.freeze({
    games: true, timesheet_history: true, directories: true, history: true,
    settings: true, admin: false, online: true, chat: false, line: false,
  }),
  master: Object.freeze({
    games: true, timesheet_history: false, directories: false, history: false,
    settings: true, admin: false, online: true, chat: false, line: false,
  }),
  lopater: Object.freeze({
    games: true, timesheet_history: false, directories: false, history: false,
    settings: true, admin: false, online: true, chat: false, line: false,
  }),
  viewer: Object.freeze({
    games: false, timesheet_history: false, directories: false, history: false,
    settings: true, admin: false, online: true, chat: false, line: false,
  }),
});

// Значения по умолчанию одной роли. Копия, чтобы вызывающий код не мог
// случайно испортить общую таблицу.
export function lobbySectionDefaults(role) {
  const row = LOBBY_SECTION_DEFAULTS[role];
  if (!row) return null;
  return Object.fromEntries(LOBBY_SECTIONS.map(section => [section, row[section] === true]));
}

// Открывает ли право роли этот раздел. `tabs` — действующие вкладки роли
// (`roleView(...).tabs`): у администратора это весь список, у прораба табель
// добавляется правилом роли, а не записью в `role_permissions`.
export function lobbySectionPermission(role, section, tabs = []) {
  if (role === 'admin') return true;
  // Правило владельца жёстче настройки: наблюдателю игры и чат не попадают
  // никогда, даже если клетку включили в админке.
  if (role === 'viewer' && (section === 'games' || section === 'chat')) return false;
  if (section === 'admin') return false;
  const tab = LOBBY_SECTION_TABS[section];
  if (tab === null) return true;
  return Array.isArray(tabs) && tabs.includes(tab);
}

// Действующий набор разделов: права роли И настройка. Включённая клетка без
// права ничего не даёт — расширить права настройкой нельзя.
export function effectiveLobbySections({ role, tabs = [], settings } = {}) {
  const matrix = settings ?? lobbySectionDefaults(role) ?? {};
  return LOBBY_SECTIONS.filter(section =>
    matrix[section] === true && lobbySectionPermission(role, section, tabs));
}

// Полная матрица роль × раздел: значения по умолчанию, поверх — строки из базы.
// Неизвестные роли и разделы из базы игнорируются, а не расширяют ответ.
export function buildLobbyMatrix(rows = []) {
  const roles = {};
  for (const role of Object.keys(LOBBY_SECTION_DEFAULTS)) {
    roles[role] = lobbySectionDefaults(role);
  }
  for (const row of rows) {
    if (!row || typeof row.role !== 'string' || typeof row.section !== 'string') continue;
    if (!Object.hasOwn(roles, row.role)) continue;
    if (!LOBBY_SECTIONS.includes(row.section)) continue;
    roles[row.role][row.section] = row.allowed === true;
  }
  return { roles, sections: [...LOBBY_SECTIONS] };
}

// Изменения из тела POST: массив `{role, section, allowed}`. Любая неизвестная
// роль, раздел или не булево значение — понятная ошибка 400, а не тихо
// проигнорированная строка.
export function normalizeLobbyChanges(changes) {
  if (!Array.isArray(changes) || changes.length === 0) {
    throw invalid('changes');
  }
  if (changes.length > LOBBY_SECTIONS.length * Object.keys(LOBBY_SECTION_DEFAULTS).length) {
    throw invalid('changes');
  }
  const seen = new Set();
  return changes.map((change, index) => {
    if (!change || typeof change !== 'object' || Array.isArray(change)) throw invalid(`changes[${index}]`);
    const role = change.role;
    const section = change.section;
    if (typeof role !== 'string' || !Object.hasOwn(LOBBY_SECTION_DEFAULTS, role)) {
      throw invalid(`changes[${index}].role`);
    }
    if (typeof section !== 'string' || !LOBBY_SECTIONS.includes(section)) {
      throw invalid(`changes[${index}].section`);
    }
    if (typeof change.allowed !== 'boolean') throw invalid(`changes[${index}].allowed`);
    const key = `${role}\u0000${section}`;
    if (seen.has(key)) throw invalid(`changes[${index}]`);
    seen.add(key);
    return { role, section, allowed: change.allowed };
  });
}

// Ошибка в форме v2: роутер отдаёт её как `400 invalid-command` с полем.
function invalid(field) {
  return v2Error('invalid-command', 400, { field });
}
