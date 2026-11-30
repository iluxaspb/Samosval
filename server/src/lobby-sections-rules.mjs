// Правила настройки приветственного экрана по ролям (этап 3, решение
// владельца 30.11.2026, поправка владельца 01.12.2026).
//
// Здесь только чистые функции: ни базы, ни побочных эффектов. Их вызывают
// серверные чтения и запись матрицы (`lobby-sections-v2.mjs`), а тесты без базы
// проверяют именно этот файл.
//
// Главное правило (поправка владельца 01.12.2026) — настройка ГЛАВНАЯ.
// Действующий набор человека — это ровно разрешённые ему разделы из матрицы:
// включено — раздел виден, даже если в матрице прав такой вкладки нет;
// выключено — не виден, даже если право есть. Единственное исключение:
// раздел `admin` доступен только роли `admin` — настройкой выдать админку
// никому нельзя.
//
// Раздела `line` в списке нет: Линия и рейсы открываются только входом в смену,
// отдельной плиткой в приветственном экране они не показываются.
//
// Значения по умолчанию повторяют поведение версии 1.12.0: игры — всем ролям
// (включая наблюдателя, поправка 01.12.2026), «настройки» и «кто онлайн» —
// всем, чат — никому (чат ещё в разработке), админка — только администратору.
// Табель прошлых смен, справочники и история по умолчанию повторяют вкладки
// роли: в миграции 037 они считаются по `role_permissions` (плюс правило
// `roleView` для табеля прораба), а здесь записан снимок чистого 1.12.0, когда
// вкладки ещё не настроены.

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
]);

export const LOBBY_SECTIONS_FORMAT = 'samosval-lobby-sections';
export const LOBBY_SECTIONS_ADMIN_FORMAT = 'samosval-lobby-sections-admin';

// Матрица по умолчанию: роль -> раздел -> разрешено. Это снимок поведения
// 1.12.0 на чистой установке, где вкладки роли ещё не настроены: у прораба
// табель доступен правилом `roleView`, остальные вкладки — только у админа.
// Боевые значения при выпуске считает миграция 037 по `role_permissions`.
export const LOBBY_SECTION_DEFAULTS = Object.freeze({
  admin: Object.freeze({
    games: true, timesheet_history: true, directories: true, history: true,
    settings: true, admin: true, online: true, chat: false,
  }),
  senior_foreman: Object.freeze({
    games: true, timesheet_history: true, directories: false, history: false,
    settings: true, admin: false, online: true, chat: false,
  }),
  foreman: Object.freeze({
    games: true, timesheet_history: true, directories: false, history: false,
    settings: true, admin: false, online: true, chat: false,
  }),
  master: Object.freeze({
    games: true, timesheet_history: false, directories: false, history: false,
    settings: true, admin: false, online: true, chat: false,
  }),
  lopater: Object.freeze({
    games: true, timesheet_history: false, directories: false, history: false,
    settings: true, admin: false, online: true, chat: false,
  }),
  viewer: Object.freeze({
    // Поправка владельца 01.12.2026: игры наблюдателю разрешены. Его результаты
    // и кошелёк при этом остаются скрытыми от других (`game-visibility.mjs`).
    games: true, timesheet_history: false, directories: false, history: false,
    settings: true, admin: false, online: true, chat: false,
  }),
});

// Значения по умолчанию одной роли. Копия, чтобы вызывающий код не мог
// случайно испортить общую таблицу.
export function lobbySectionDefaults(role) {
  const row = LOBBY_SECTION_DEFAULTS[role];
  if (!row) return null;
  return Object.fromEntries(LOBBY_SECTIONS.map(section => [section, row[section] === true]));
}

// Виден ли раздел человеку при такой настройке. Настройка главная: матрица
// прав здесь не участвует. Единственное исключение — админка: её нельзя выдать
// настройкой никому, кроме роли `admin`.
export function lobbySectionVisible(role, section, settings) {
  if (!LOBBY_SECTIONS.includes(section)) return false;
  if (!settings || settings[section] !== true) return false;
  if (section === 'admin') return role === 'admin';
  return true;
}

// Действующий набор разделов — ровно разрешённые настройкой (см. выше).
export function effectiveLobbySections({ role, settings } = {}) {
  const matrix = settings ?? lobbySectionDefaults(role) ?? {};
  return LOBBY_SECTIONS.filter(section => lobbySectionVisible(role, section, matrix));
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
// роль, раздел (в том числе убранная `line`) или не булево значение — понятная
// ошибка 400, а не тихо проигнорированная строка.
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
