// Права хозяина смены на клиенте (решения владельца 01.12.2026, пункты 1, 6–8).
//
// Проверяем ровно то, что видит человек:
//   * набор `shift_owner` добавляется только пока он хозяин ВЫБРАННОЙ смены;
//   * в чужой смене и без смены набор не действует — роль как была;
//   * личное разрешение хозяина добавляет право, личный запрет отбирает даже
//     право роли;
//   * администратор по-прежнему видит всё.
//
// Файл 02-permissions.js — фрагмент общей сборки: он читает переменные
// окружения из 00-config-state.js. Поэтому тест оборачивает исходник в
// функцию с теми же именами и вызывает настоящий код, а не его копию.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(path.join(here, '02-permissions.js'), 'utf8');

function harness(env) {
  const factory = new Function(
    'state', 'currentUid', 'currentUserRole', 'currentUserStatus', 'permissionsLoaded',
    'permissionsConfig', 'shiftOwnerRights', 'shiftMemberSelfRights', 'shiftOwnerUid',
    'FORCED_ADMIN_EMAIL',
    source + '\nreturn {hasPermission, hasTabAccess, isShiftOwnerNow, currentShiftOwnerUid, canViewHistoryJournal};',
  );
  return factory(
    env.state ?? null,
    env.currentUid ?? 'user_owner',
    env.currentUserRole ?? 'master',
    env.currentUserStatus ?? 'active',
    env.permissionsLoaded ?? true,
    env.permissionsConfig ?? {},
    env.shiftOwnerRights ?? { tabs: [], actions: [] },
    env.shiftMemberSelfRights ?? { granted: [], denied: [] },
    env.shiftOwnerUid ?? '',
    'forced-admin@example.test',
  );
}

const OWNER_SET = {
  tabs: ['line', 'report', 'archive', 'analytics'],
  actions: ['action_arrive', 'action_load', 'action_ttn', 'view_gai_report', 'close_shift', 'manage_shift_members'],
};
const MASTER = {
  tabs: ['line', 'report'],
  actions: ['action_arrive', 'action_load'],
};

test('owner set applies only in the shift the person owns', () => {
  const own = harness({
    state: { shift: { id: 'shift_a', ownerUid: 'user_owner' } },
    permissionsConfig: { master: MASTER },
    shiftOwnerRights: OWNER_SET,
  });
  assert.equal(own.isShiftOwnerNow(), true);
  assert.equal(own.hasPermission('view_gai_report'), true, 'global owner right works in own shift');
  assert.equal(own.hasPermission('close_shift'), true);
  assert.equal(own.hasTabAccess('archive'), true, 'owner sees the archive tab in own shift');
  assert.equal(own.hasTabAccess('timesheet'), false, 'rights the owner set does not include stay closed');

  const foreign = harness({
    state: { shift: { id: 'shift_b', ownerUid: 'someone_else' } },
    permissionsConfig: { master: MASTER },
    shiftOwnerRights: OWNER_SET,
  });
  assert.equal(foreign.isShiftOwnerNow(), false);
  assert.equal(foreign.hasPermission('view_gai_report'), false, 'a foreign shift gives only role rights');
  assert.equal(foreign.hasTabAccess('archive'), false);
  assert.equal(foreign.hasPermission('action_load'), true, 'the role right is still there');

  const noShift = harness({ state: { shift: null }, permissionsConfig: { master: MASTER }, shiftOwnerRights: OWNER_SET });
  assert.equal(noShift.isShiftOwnerNow(), false);
  assert.equal(noShift.hasPermission('view_gai_report'), false, 'outside a shift there is no extension');
});

test('the shift author is the owner until the shift is transferred', () => {
  const authored = harness({
    state: { shift: { id: 'shift_a', startedByUid: 'user_owner' } },
    permissionsConfig: { master: MASTER },
    shiftOwnerRights: OWNER_SET,
  });
  assert.equal(authored.currentShiftOwnerUid(), 'user_owner');
  assert.equal(authored.hasPermission('close_shift'), true);
});

test('a personal grant adds a right and a personal deny removes a role right', () => {
  const granted = harness({
    state: { shift: { id: 'shift_a', ownerUid: 'someone_else' } },
    currentUid: 'user_master',
    currentUserRole: 'master',
    permissionsConfig: { master: MASTER },
    shiftMemberSelfRights: { granted: ['action_ttn'], denied: [] },
  });
  assert.equal(granted.hasPermission('action_ttn'), true, 'granted by the owner');
  assert.equal(granted.hasPermission('action_load'), true, 'role right stays');

  const denied = harness({
    state: { shift: { id: 'shift_a', ownerUid: 'someone_else' } },
    currentUid: 'user_master',
    currentUserRole: 'master',
    permissionsConfig: { master: MASTER },
    shiftMemberSelfRights: { granted: [], denied: ['action_load'] },
  });
  assert.equal(denied.hasPermission('action_load'), false, 'deny beats the role');
  assert.equal(denied.hasPermission('action_arrive'), true);
});

test('an admin is never limited by the owner set', () => {
  const admin = harness({
    state: { shift: { id: 'shift_b', ownerUid: 'someone_else' } },
    currentUid: 'user_admin',
    currentUserRole: 'admin',
    permissionsConfig: {},
    shiftOwnerRights: { tabs: [], actions: [] },
  });
  assert.equal(admin.hasPermission('import_backup'), true);
  assert.equal(admin.hasTabAccess('admin'), true);
});

test('before permissions are loaded only the line tab is open', () => {
  const loading = harness({
    state: { shift: { id: 'shift_a', ownerUid: 'user_owner' } },
    permissionsLoaded: false,
    permissionsConfig: { master: MASTER },
    shiftOwnerRights: OWNER_SET,
  });
  assert.equal(loading.hasTabAccess('line'), true);
  assert.equal(loading.hasTabAccess('archive'), false);
  assert.equal(loading.hasPermission('view_gai_report'), false);
});


// Жалоба №41 (04.12.2026): хозяин смены просил журнал истории и получал 403.
// Журнал — право роли, а не хозяйство смены: сервер пускает только admin и
// роли с history_*. Проверяем, что клиент больше не расширяет этот гейт.
test('журнал истории — право роли, хозяйство смены его не даёт', () => {
  const owner = harness({
    state: { shift: { id: 'shift_a', ownerUid: 'user_owner' } },
    permissionsConfig: { master: MASTER },
    shiftOwnerRights: { tabs: [], actions: ['undo_action', 'close_shift', 'view_gai_report'] },
  });
  assert.equal(owner.hasPermission('undo_action'), true, 'хозяин может отменять действие');
  assert.equal(owner.canViewHistoryJournal(), false, 'но журнал истории ему не открыт');
});

test('журнал истории открыт администратору и роли с history_view', () => {
  const admin = harness({ currentUserRole: 'admin', permissionsConfig: { admin: MASTER } });
  assert.equal(admin.canViewHistoryJournal(), true, 'администратор видит журнал');
  const foreman = harness({
    currentUserRole: 'foreman',
    permissionsConfig: { foreman: { tabs: [], actions: ['history_view'] } },
  });
  assert.equal(foreman.canViewHistoryJournal(), true, 'роль с history_view видит журнал');
  const master = harness({ permissionsConfig: { master: MASTER } });
  assert.equal(master.canViewHistoryJournal(), false, 'мастер без history_* журнал не видит');
});
