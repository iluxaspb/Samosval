// Матрица штатных ролей для экрана «Линии» без смены (аудит 106, п.26).
//
// Проверяем права, а не разметку: что роль получает по матрице, то и должно
// решать, какие действия видит человек на пустой линии. Разметку и текст
// проверяет tests/global/line-empty-role-browser.py — здесь доказательство
// того, что сама матрица не расходится с DEFAULT_PERMISSIONS.
//
// Файл 02-permissions.js — фрагмент общей сборки, поэтому тест оборачивает
// настоящий исходник в функцию с теми же именами (как shift-owner-rights.test.mjs)
// и берёт DEFAULT_PERMISSIONS из 00-config-state.js, а не из копии.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const permissionsSource = readFileSync(path.join(here, '02-permissions.js'), 'utf8');
const configSource = readFileSync(path.join(here, '00-config-state.js'), 'utf8');

// DEFAULT_PERMISSIONS — литерал в 00-config-state.js. Достаём ровно его тело и
// вычисляем как значение: в источнике есть комментарии, поэтому JSON тут не
// годится. Тест падает, если в источнике появится шестая роль или новое право.
function readDefaults() {
  const start = configSource.indexOf('const DEFAULT_PERMISSIONS = {');
  assert.notEqual(start, -1, 'в 00-config-state.js нет DEFAULT_PERMISSIONS');
  const open = configSource.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < configSource.length; i++) {
    const ch = configSource[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return new Function('return ' + configSource.slice(open, i + 1))();
    }
  }
  throw new Error('DEFAULT_PERMISSIONS не закрыт');
}

// ALL_TABS — тоже из настоящего источника (00-config-state.js:356), а не
// копия в тесте: новая вкладка в приложении обязана появиться и здесь.
function readAllTabs() {
  const match = /const ALL_TABS = \[([^\]]*)\];/.exec(configSource);
  assert.ok(match, 'в 00-config-state.js нет литерала ALL_TABS');
  const tabs = new Function('return [' + match[1] + ']')();
  assert.ok(Array.isArray(tabs) && tabs.length >= 9, 'ALL_TABS пуст или короткий');
  return tabs;
}

const DEFAULTS = readDefaults();
const ALL_TABS = readAllTabs();
const ROLE_NAMES = Object.keys(DEFAULTS);

function harness(env = {}) {
  const factory = new Function(
    'state', 'currentUid', 'currentUserRole', 'currentUserStatus', 'permissionsLoaded',
    'permissionsConfig', 'shiftOwnerRights', 'shiftMemberSelfRights', 'shiftOwnerUid',
    'FORCED_ADMIN_EMAIL',
    permissionsSource + '\nreturn {hasPermission, hasTabAccess, isShiftOwnerNow};',
  );
  return factory(
    env.state ?? { shift: null },
    env.currentUid ?? 'user_x',
    env.currentUserRole ?? 'viewer',
    env.currentUserStatus ?? 'active',
    env.permissionsLoaded ?? true,
    env.permissionsConfig ?? DEFAULTS,
    env.shiftOwnerRights ?? { tabs: [], actions: [] },
    env.shiftMemberSelfRights ?? { granted: [], denied: [] },
    env.shiftOwnerUid ?? '',
    'forced-admin@example.test',
  );
}

test('в матрице пять записей ролей и администратор отдельно', () => {
  assert.deepEqual(ROLE_NAMES.sort(),
    ['foreman', 'lopater', 'master', 'senior_foreman', 'viewer']);
  const admin = harness({ currentUserRole: 'admin', permissionsConfig: DEFAULTS });
  for (const tab of ALL_TABS) assert.equal(admin.hasTabAccess(tab), true, 'админ видит ' + tab);
});

test('видимая вкладка = hasTabAccess для каждой роли и каждого раздела', () => {
  for (const role of ROLE_NAMES) {
    const p = harness({ currentUserRole: role, permissionsConfig: DEFAULTS });
    for (const tab of ALL_TABS) {
      let expected = (DEFAULTS[role].tabs || []).includes(tab);
      // Штатное правило: прорабам табель открыт всегда.
      if (tab === 'timesheet' && (role === 'foreman' || role === 'senior_foreman')) expected = true;
      if (tab === 'admin') expected = false; // вкладка админки — по canAdmin
      assert.equal(p.hasTabAccess(tab), expected, role + ' / ' + tab);
    }
  }
});

test('экран без смены: старт и табель решаются правами роли', () => {
  const matrix = {};
  for (const role of ROLE_NAMES) {
    const p = harness({ currentUserRole: role, permissionsConfig: DEFAULTS });
    matrix[role] = { start: p.hasPermission('start_shift'), tabel: p.hasTabAccess('timesheet') };
  }
  matrix.admin = {
    start: harness({ currentUserRole: 'admin', permissionsConfig: DEFAULTS }).hasPermission('start_shift'),
    tabel: harness({ currentUserRole: 'admin', permissionsConfig: DEFAULTS }).hasTabAccess('timesheet'),
  };
  // Ожидание записано руками по DEFAULT_PERMISSIONS: если матрицу изменят
  // осознанно, тест придётся обновить — это и есть сверка, а не автоподгонка.
  assert.deepEqual(matrix, {
    senior_foreman: { start: true, tabel: true },
    foreman: { start: true, tabel: true },
    master: { start: true, tabel: false },
    lopater: { start: false, tabel: false },
    viewer: { start: false, tabel: false },
    admin: { start: true, tabel: true },
  });
});

test('выданная ролью вкладка табеля даёт путь в табель без права старта', () => {
  const withTabel = JSON.parse(JSON.stringify(DEFAULTS));
  withTabel.lopater.tabs = [...withTabel.lopater.tabs, 'timesheet'];
  const p = harness({ currentUserRole: 'lopater', permissionsConfig: withTabel });
  assert.equal(p.hasPermission('start_shift'), false, 'права старта по-прежнему нет');
  assert.equal(p.hasTabAccess('timesheet'), true, 'табель открыт настройкой вкладок роли');
});

test('набор хозяина смены не действует без смены и не открывает вкладки лично', () => {
  const owner = { tabs: ['timesheet'], actions: ['start_shift'] };
  const noShift = harness({
    currentUserRole: 'master',
    permissionsConfig: DEFAULTS,
    shiftOwnerRights: owner,
    currentUid: 'user_x',
  });
  assert.equal(noShift.isShiftOwnerNow(), false, 'без смены хозяина нет');
  assert.equal(noShift.hasTabAccess('timesheet'), false, 'вкладка хозяина не открывается вне смены');
  assert.equal(noShift.hasPermission('start_shift'), true, 'право роли мастера остаётся');

  const ownShift = harness({
    currentUserRole: 'master',
    permissionsConfig: DEFAULTS,
    shiftOwnerRights: owner,
    currentUid: 'user_x',
    state: { shift: { id: 's1', ownerUid: 'user_x' } },
  });
  assert.equal(ownShift.hasTabAccess('timesheet'), true, 'в своей смене набор хозяина действует');
});

test('личные права участника относятся к действиям, а не к вкладкам', () => {
  const granted = harness({
    currentUserRole: 'viewer',
    permissionsConfig: DEFAULTS,
    shiftMemberSelfRights: { granted: ['timesheet', 'action_load'], denied: [] },
  });
  assert.equal(granted.hasTabAccess('timesheet'), false, 'личное право не открывает вкладку');
  assert.equal(granted.hasPermission('action_load'), true, 'личное право действия работает');
});

test('пока права не загружены, табель закрыт, а «Линия» доступна', () => {
  const loading = harness({ currentUserRole: 'foreman', permissionsConfig: {}, permissionsLoaded: false });
  assert.equal(loading.hasTabAccess('line'), true);
  assert.equal(loading.hasTabAccess('timesheet'), false);
  assert.equal(loading.hasPermission('start_shift'), false);
});
