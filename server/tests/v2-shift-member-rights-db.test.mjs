import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {applyMigrationsThrough} from './helpers/isolated-db.mjs';
import {addShiftMember, createShift} from '../src/shift-members-v2.mjs';
import {transferShiftOwner} from '../src/shift-join-v2.mjs';
import {loadActor, effectiveRights} from '../src/shift-access-v2.mjs';
import {
  readShiftMemberRights,
  saveShiftMemberRights,
} from '../src/shift-member-rights-v2.mjs';

// Права хозяина смены (решения владельца 01.12.2026, пункты 1, 2, 6–8).
//
// Проверяется контракт, ради которого всё делалось:
//   * набор `shift_owner` действует только в смене, которой человек ведёт:
//     в чужой смене и вне смены прав нет;
//   * хозяин выдаёт и отбирает личные права участнику; права привязаны к паре
//     «хозяин + человек» и переживают смену;
//   * личный запрет сильнее роли, личное разрешение добавляет к роли;
//   * потолок — набор хозяина, а добавлять/убирать людей делегировать нельзя;
//   * сменился хозяин — у человека снова права его роли;
//   * участник видит свои права, чужие — только хозяин и админ;
//   * переключатель «хозяин может отбирать права» действительно закрывает
//     отбор (403), а не просто прячет кнопку.

const WORKSPACE = 'main_workspace';

function moscowDate(ms = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(ms);
  const part = type => parts.find(item => item.type === type)?.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

test('shift owner rights: per-shift extension, personal overrides and cap', {skip: !process.env.TEST_DATABASE_URL}, async t => {
  const pool = new pg.Pool({connectionString: process.env.TEST_DATABASE_URL, max: 5});
  pool.on('error', () => {});
  const prefix = 'owner_' + randomUUID().replaceAll('-', '');
  const ids = {
    admin: prefix + '_admin',
    owner: prefix + '_owner',
    master: prefix + '_master',
    other: prefix + '_other',
  };
  const actorOf = uid => ({uid, role: uid === ids.admin ? 'admin' : uid === ids.owner ? 'foreman' : 'master'});
  const objectId = prefix + '_object';
  // Каждая смена — на своём объекте: дубль «объект + дата + тип» сервер
  // справедливо отвергает, а проверяем мы права, а не создание смен.
  const objectB = prefix + '_object_b';
  const objectC = prefix + '_object_c';
  const objectD = prefix + '_object_d';
  const workDate = moscowDate();

  const capture = async promise => {
    try {
      await promise;
      return null;
    } catch (error) {
      return error;
    }
  };
  const expectError = async (promise, code, status) => {
    const error = await capture(promise);
    assert.ok(error, `expected ${code}`);
    assert.equal(error.name, 'V2Error', `expected a V2Error, got ${error?.message}`);
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    return error;
  };

  let operation = 0;
  const operationId = label => `${prefix}_${label}_${++operation}`;

  try {
    await applyMigrationsThrough(38);
    await pool.query('INSERT INTO workspaces(id) VALUES ($1) ON CONFLICT(id) DO NOTHING', [WORKSPACE]);
    for (const [uid, name, role] of [
      [ids.admin, 'Owner admin', 'admin'],
      [ids.owner, 'Owner foreman', 'foreman'],
      [ids.master, 'Owner master', 'master'],
      [ids.other, 'Owner other', 'master'],
    ]) {
      await pool.query(
        'INSERT INTO app_users(uid,email,display_name,role,status) VALUES($1,$2,$3,$4,$5)',
        [uid, `${uid}@example.test`, name, role, 'active'],
      );
    }
    for (const id of [objectId, objectB, objectC, objectD]) {
      await pool.query(
        'INSERT INTO workspace_objects(workspace_id,object_id,payload) VALUES($1,$2,$3)',
        [WORKSPACE, id, {id, name: `Owner object ${id}`}],
      );
    }
    // Роль прораба: открыть смену и править линию. Роль мастера: погрузка и
    // ТТН — на них проверяется «личное разрешение добавляет, личный запрет
    // отбирает».
    for (const [role, action] of [
      ['foreman', 'start_shift'], ['foreman', 'edit_line'], ['foreman', 'tab_line'],
      ['master', 'action_load'], ['master', 'action_ttn'], ['master', 'tab_line'],
    ]) {
      await pool.query(
        `INSERT INTO role_permissions(role,action,allowed) VALUES($1,$2,true)
         ON CONFLICT(role,action) DO UPDATE SET allowed=true`,
        [role, action],
      );
    }
    const actors = {};
    for (const uid of Object.values(ids)) actors[uid] = await loadActor(pool, uid);

    const create = async (label, object, actor = actors[ids.owner]) => {
      const created = await createShift(pool, actor, {
        workspaceId: WORKSPACE,
        operationId: operationId(label),
        protocolVersion: 2,
        objectId: object,
        workDate,
        shiftType: 'day',
        cycleMinutes: 30,
      });
      return created.result.shift.shiftId;
    };
    const shiftA = await create('shift_a', objectId);
    // Чужая смена: её открыл администратор, поэтому хозяин-прораб на ней не
    // хозяин и набор `shift_owner` там не действует.
    const shiftB = await create('shift_b', objectB, actors[ids.admin]);
    // Своя смена без мастера — для проверки «настраивать только участника».
    const shiftC = await create('shift_c', objectD);
    const shiftRevision = async shiftId => Number((await pool.query(
      'SELECT revision FROM shifts WHERE workspace_id=$1 AND shift_id=$2',
      [WORKSPACE, shiftId],
    )).rows[0].revision);
    const addMember = async (shiftId, uid, label) => addShiftMember(pool, actors[ids.owner], {
      workspaceId: WORKSPACE,
      shiftId,
      uid,
      operationId: operationId(label),
      protocolVersion: 2,
      expectedShiftRevision: await shiftRevision(shiftId),
      expectedMembershipRevision: null,
    });
    await addMember(shiftA, ids.master, 'member_master_a');
    await addMember(shiftA, ids.other, 'member_other_a');

    const rightsOf = async (shiftId, uid) => {
      const actor = {uid, role: actorOf(uid).role};
      return effectiveRights(pool, {workspaceId: WORKSPACE, shiftId, uid: actor.uid, role: actor.role});
    };
    const has = (rights, action) => rights.all === true || (rights.actions instanceof Set && rights.actions.has(action));

    await t.test('owner set works only in the shift the person owns', async () => {
      const inOwn = await rightsOf(shiftA, ids.owner);
      assert.equal(inOwn.owner, true);
      assert.equal(has(inOwn, 'manage_shift_members'), true, 'owner keeps member management');
      assert.equal(has(inOwn, 'tab_archive'), true, 'owner set includes global archive access');
      const inOther = await rightsOf(shiftB, ids.owner);
      assert.equal(inOther.owner, false);
      assert.equal(has(inOther, 'view_gai_report'), false, 'a foreign shift gives only role rights');
      assert.equal(has(inOther, 'tab_archive'), false);
      // Вне смены набор не читается вовсе: другого shiftId просто нет.
      const admin = await rightsOf(shiftA, ids.admin);
      assert.equal(admin.all, true);
    });

    await t.test('owner grants and revokes personal rights of a member', async () => {
      const before = await rightsOf(shiftA, ids.master);
      assert.equal(has(before, 'action_load'), true, 'role right is present');
      assert.equal(has(before, 'action_ttn'), true);
      assert.equal(has(before, 'edit_line'), false, 'the master role cannot edit the line');

      await saveShiftMemberRights(pool, actorOf(ids.owner), {
        workspaceId: WORKSPACE, shiftId: shiftA, uid: ids.master,
        grant: ['edit_line'], deny: ['action_ttn'],
      });
      const after = await rightsOf(shiftA, ids.master);
      assert.equal(has(after, 'edit_line'), true, 'granted right is added');
      assert.equal(has(after, 'action_ttn'), false, 'denied right is removed even though the role has it');
      assert.equal(has(after, 'action_load'), true, 'untouched role right stays');

      // «Как у роли» — пустые списки снимают личные отклонения.
      await saveShiftMemberRights(pool, actorOf(ids.owner), {
        workspaceId: WORKSPACE, shiftId: shiftA, uid: ids.master, grant: [], deny: [],
      });
      const reset = await rightsOf(shiftA, ids.master);
      assert.equal(has(reset, 'action_ttn'), true);
      assert.equal(has(reset, 'edit_line'), false);
    });

    await t.test('cap is the owner set and member management is not delegable', async () => {
      await expectError(
        saveShiftMemberRights(pool, actorOf(ids.owner), {
          workspaceId: WORKSPACE, shiftId: shiftA, uid: ids.master,
          grant: ['manage_shift_members'], deny: [],
        }),
        'forbidden', 403,
      );
      await expectError(
        saveShiftMemberRights(pool, actorOf(ids.owner), {
          workspaceId: WORKSPACE, shiftId: shiftA, uid: ids.master,
          grant: ['import_backup'], deny: [],
        }),
        'forbidden', 403,
      );
      await expectError(
        saveShiftMemberRights(pool, actorOf(ids.master), {
          workspaceId: WORKSPACE, shiftId: shiftA, uid: ids.other,
          grant: ['action_load'], deny: [],
        }),
        'forbidden', 403,
      );
      // Настраивать можно только участника этой смены.
      await expectError(
        saveShiftMemberRights(pool, actorOf(ids.owner), {
          workspaceId: WORKSPACE, shiftId: shiftC, uid: ids.master,
          grant: ['action_load'], deny: [],
        }),
        'member-not-found', 409,
      );
    });

    await t.test('a member sees own rights, a stranger sees nothing', async () => {
      const mine = await readShiftMemberRights(pool, actorOf(ids.master), {workspaceId: WORKSPACE, shiftId: shiftA});
      assert.equal(mine.canManage, false);
      assert.equal(mine.ownerUid, ids.owner);
      assert.equal(mine.members.length, 1, 'a member sees only itself');
      assert.equal(mine.members[0].uid, ids.master);
      assert.ok(Array.isArray(mine.actions) && mine.actions.length > 0, 'owner cap is returned for toggles');

      const byOwner = await readShiftMemberRights(pool, actorOf(ids.owner), {workspaceId: WORKSPACE, shiftId: shiftA});
      assert.equal(byOwner.canManage, true);
      assert.equal(byOwner.canRevoke, true);
      assert.deepEqual(byOwner.members.map(row => row.uid).sort(), [ids.master, ids.other, ids.owner].sort());

      await expectError(
        readShiftMemberRights(pool, actorOf(ids.other), {workspaceId: WORKSPACE, shiftId: shiftB}),
        'shift-not-visible', 404,
      );
    });

    await t.test('the revoke switch closes revoking but keeps granting', async () => {
      await pool.query(
        `UPDATE role_permissions SET allowed=false WHERE role='shift_owner' AND action='shift_owner_revoke'`,
      );
      await expectError(
        saveShiftMemberRights(pool, actorOf(ids.owner), {
          workspaceId: WORKSPACE, shiftId: shiftA, uid: ids.master,
          grant: [], deny: ['action_load'],
        }),
        'forbidden', 403,
      );
      const granted = await saveShiftMemberRights(pool, actorOf(ids.owner), {
        workspaceId: WORKSPACE, shiftId: shiftA, uid: ids.master,
        grant: ['edit_line'], deny: [],
      });
      assert.equal(granted.ok, true);
      const view = await readShiftMemberRights(pool, actorOf(ids.owner), {workspaceId: WORKSPACE, shiftId: shiftA});
      assert.equal(view.canRevoke, false);
      await pool.query(
        `UPDATE role_permissions SET allowed=true WHERE role='shift_owner' AND action='shift_owner_revoke'`,
      );
    });

    await t.test('personal rights survive the shift and follow the owner pair', async () => {
      // Права пары «хозяин + человек» не привязаны к смене: в следующей смене
      // того же хозяина они снова действуют.
      await saveShiftMemberRights(pool, actorOf(ids.owner), {
        workspaceId: WORKSPACE, shiftId: shiftA, uid: ids.master,
        grant: ['edit_line'], deny: [],
      });
      const second = await create('shift_second', objectC);
      await addMember(second, ids.master, 'member_master_second');
      const inSecond = await rightsOf(second, ids.master);
      assert.equal(has(inSecond, 'edit_line'), true, 'the same owner keeps the granted right');

      // Передали хозяйство другому — пара другая, у человека снова права роли.
      await transferShiftOwner(pool, actors[ids.owner], {
        workspaceId: WORKSPACE,
        shiftId: shiftA,
        uid: ids.master,
        operationId: operationId('transfer'),
        protocolVersion: 2,
      });
      const formerOwner = await rightsOf(shiftA, ids.owner);
      assert.equal(formerOwner.owner, false, 'the former owner loses the extension at once');
      assert.equal(has(formerOwner, 'manage_shift_members'), true, 'foreman keeps the role right from 027');
      const newOwner = await rightsOf(shiftA, ids.master);
      assert.equal(newOwner.owner, true);
      assert.equal(has(newOwner, 'tab_archive'), true);
    });
  } finally {
    await pool.end();
  }
});
