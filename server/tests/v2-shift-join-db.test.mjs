import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {applyMigrationsThrough} from './helpers/isolated-db.mjs';
import {loadActor} from '../src/shift-access-v2.mjs';
import {addShiftMember, removeShiftMember} from '../src/shift-members-v2.mjs';
import {finishShiftClose, prepareShiftClose} from '../src/shift-close-v2.mjs';
import {listVisibleShifts, readShiftSnapshot} from '../src/shift-read-v2.mjs';
import {
  approveShiftJoinRequest,
  listShiftJoinRequests,
  rejectShiftJoinRequest,
  requestShiftJoin,
  transferShiftOwner,
  withdrawShiftJoinRequest,
} from '../src/shift-join-v2.mjs';

// Лобби и заявки на смену (этап 1, design 2026-11-30, решение владельца).
//
// Корень идёт по S25-базе и применяет 026–035 привилегированным bootstrap-
// соединением, как это делает выпуск; все проверки — от имени приложения.
//
// Проверяется контракт:
//   * заявка: pending → approved | rejected(now|shift) | withdrawn, повторная
//     заявка после отказа «сейчас» — та же строка с ревизией +1;
//   * права решения: хозяин смены, старший прораб, администратор; наблюдателя
//     решает и видит только администратор;
//   * одобрение в одной транзакции пишет участника и закрывает заявку;
//   * передача смены: только хозяин и администратор, только участнику, старый
//     хозяин остаётся участником;
//   * закрытие смены: только хозяин/старший прораб/администратор; pending
//     заявки закрываются отказом «на эту смену»;
//   * снятие участника — те же три роли;
//   * состав участников расширен на все активные роли (наблюдатель — только
//     заявкой), в списке смен есть joinState и overdue.

const WORKSPACE = 'main_workspace';
const DAY_MS = 24 * 60 * 60 * 1000;

function moscowParts(ms) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(ms);
  const part = type => parts.find(item => item.type === type)?.value;
  return {
    date: `${part('year')}-${part('month')}-${part('day')}`,
    startDate: `${part('day')}.${part('month')}.${part('year')}`,
  };
}

// Точный опубликованный v2-документ: 025 требует ровно эти 14 ключей на INSERT.
function shiftPayload({id, objectId, workShift, startedAt, uid, name}) {
  const {date, startDate} = moscowParts(startedAt);
  return {
    payloadSchemaVersion: 2, id, shiftId: id, objectId,
    objectName: `Object ${objectId}`, startDate, date,
    workShift, type: workShift, state: 'active', isActive: true, startedAt,
    startedByUid: uid, startedBy: name,
  };
}

test('v2 shift join requests, owner transfer, close rights and lobby state', {skip: !process.env.TEST_DATABASE_URL}, async t => {
  const pool = new pg.Pool({connectionString: process.env.TEST_DATABASE_URL, max: 5});
  pool.on('error', () => {});
  const prefix = 'join_' + randomUUID().replaceAll('-', '');
  const ids = {
    admin: prefix + '_admin',
    senior: prefix + '_senior',
    owner: prefix + '_owner',
    other: prefix + '_other',
    lopater: prefix + '_lopater',
    lopater2: prefix + '_lopater2',
    viewer: prefix + '_viewer',
    viewer2: prefix + '_viewer2',
    inactive: prefix + '_inactive',
  };
  const object = {
    main: prefix + '_object_main',
    old: prefix + '_object_old',
    close: prefix + '_object_close',
  };
  const shift = {
    main: prefix + '_shift_main',
    old: prefix + '_shift_old',
    close: prefix + '_shift_close',
  };
  const now = Date.now();
  const today = moscowParts(now).date;
  const yesterday = moscowParts(now - DAY_MS).date;

  const capture = async promise => {
    try {
      await promise;
      return null;
    } catch (error) {
      return error;
    }
  };
  const expectError = async (promise, code, status, check) => {
    const error = await capture(promise);
    assert.ok(error, `expected ${code}`);
    assert.equal(error.name, 'V2Error', `expected a V2Error, got ${error?.message}`);
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    if (check) check(error);
    return error;
  };
  const actors = {};
  let operation = 0;
  const operationId = label => `${prefix}_${label}_${++operation}`;
  const requestRow = async (shiftId, uid) => (await pool.query(
    `SELECT status,reject_scope,decided_at,decided_by_uid,revision
       FROM shift_join_requests WHERE workspace_id=$1 AND shift_id=$2 AND uid=$3`,
    [WORKSPACE, shiftId, uid],
  )).rows[0];
  const membershipRow = async (shiftId, uid) => (await pool.query(
    `SELECT uid,removed_at,revision FROM shift_members
      WHERE workspace_id=$1 AND shift_id=$2 AND uid=$3`,
    [WORKSPACE, shiftId, uid],
  )).rows[0];
  const shiftRevision = async shiftId => Number((await pool.query(
    'SELECT revision FROM shifts WHERE workspace_id=$1 AND shift_id=$2',
    [WORKSPACE, shiftId],
  )).rows[0].revision);

  try {
    await applyMigrationsThrough(35);
    await pool.query('INSERT INTO workspaces(id) VALUES ($1) ON CONFLICT(id) DO NOTHING', [WORKSPACE]);
    for (const [uid, name, role, status] of [
      [ids.admin, 'Join admin', 'admin', 'active'],
      [ids.senior, 'Join senior', 'senior_foreman', 'active'],
      [ids.owner, 'Join owner', 'foreman', 'active'],
      [ids.other, 'Join other', 'foreman', 'active'],
      [ids.lopater, 'Join lopater', 'lopater', 'active'],
      [ids.lopater2, 'Join lopater two', 'lopater', 'active'],
      [ids.viewer, 'Join viewer', 'viewer', 'active'],
      [ids.viewer2, 'Join viewer two', 'viewer', 'active'],
      [ids.inactive, 'Join inactive', 'foreman', 'disabled'],
    ]) {
      await pool.query(
        'INSERT INTO app_users(uid,email,display_name,role,status) VALUES($1,$2,$3,$4,$5)',
        [uid, `${uid}@example.test`, name, role, status],
      );
    }
    for (const objectId of Object.values(object)) {
      await pool.query(
        'INSERT INTO workspace_objects(workspace_id,object_id,payload) VALUES($1,$2,$3)',
        [WORKSPACE, objectId, {id: objectId, name: `Object ${objectId}`}],
      );
    }
    // Изолированная матрица почти пустая: обычные права выдаются так же, как их
    // выдал бы экран администратора. `close_shift` есть у прораба и старшего
    // прораба, но закрыть смену это право само по себе не разрешает.
    for (const role of ['foreman', 'senior_foreman']) {
      for (const action of ['start_shift', 'edit_line', 'tab_line', 'close_shift']) {
        await pool.query(
          `INSERT INTO role_permissions(role,action,allowed) VALUES($1,$2,true)
           ON CONFLICT(role,action) DO UPDATE SET allowed=true`,
          [role, action],
        );
      }
    }

    const insertShift = async (shiftId, objectId, startedAt, workShift = 'day') => {
      await pool.query(
        'INSERT INTO shifts(workspace_id,shift_id,is_active,payload) VALUES($1,$2,true,$3)',
        [WORKSPACE, shiftId, shiftPayload({
          id: shiftId, objectId, workShift, startedAt,
          uid: ids.owner, name: 'Join owner',
        })],
      );
    };
    const insertMember = async (shiftId, uid) => {
      await pool.query(
        `INSERT INTO shift_members(workspace_id,shift_id,uid,assigned_at,assigned_by_uid)
         VALUES($1,$2,$3,now(),$4)`,
        [WORKSPACE, shiftId, uid, ids.owner],
      );
    };

    await insertShift(shift.main, object.main, now);
    await insertShift(shift.old, object.old, now - DAY_MS);
    await insertShift(shift.close, object.close, now, 'night');
    await insertMember(shift.main, ids.owner);
    await insertMember(shift.main, ids.other);
    await insertMember(shift.old, ids.owner);
    await insertMember(shift.close, ids.owner);
    await insertMember(shift.close, ids.senior);
    await insertMember(shift.close, ids.other);

    for (const uid of Object.values(ids)) {
      if (uid === ids.inactive) continue;
      actors[uid] = await loadActor(pool, uid);
    }

    await t.test('заявка: pending, повтор без движения, отзыв', async () => {
      const body = {workspaceId: WORKSPACE, shiftId: shift.main, operationId: operationId('request'), protocolVersion: 2};
      const requested = await requestShiftJoin(pool, actors[ids.lopater], body);
      assert.equal(requested.protocolVersion, 2);
      assert.equal(requested.replayed, false);
      assert.equal(requested.result.state, 'pending');
      assert.equal(requested.result.request.uid, ids.lopater);
      assert.equal(requested.result.request.displayName, 'Join lopater');
      assert.equal(requested.result.request.role, 'lopater');
      assert.equal(requested.result.request.status, 'pending');
      assert.equal(requested.result.request.revision, 1);

      const replay = await requestShiftJoin(pool, actors[ids.lopater], body);
      assert.equal(replay.replayed, true);
      assert.deepEqual(replay.result, requested.result);

      // Повторная просьба другим operationId ничего не двигает: заявка уже ждёт.
      const again = await requestShiftJoin(pool, actors[ids.lopater], {
        ...body, operationId: operationId('request_again'),
      });
      assert.equal(again.result.state, 'pending');
      assert.equal(again.result.request.revision, 1);

      // Участник попроситься не может.
      await expectError(requestShiftJoin(pool, actors[ids.other], {
        ...body, operationId: operationId('request_member'),
      }), 'join-already-member', 409);

      // Отключённый профиль — не актор вовсе.
      await expectError(requestShiftJoin(pool, {uid: ids.inactive, role: 'foreman'}, {
        ...body, operationId: operationId('request_inactive'),
      }), 'forbidden', 403, error => assert.equal(error.details.reason, 'inactive-actor'));
    });

    await t.test('права решения: хозяин и старший прораб решают, чужой — нет', async () => {
      await expectError(listShiftJoinRequests(pool, actors[ids.lopater], {
        workspaceId: WORKSPACE, shiftId: shift.main,
      }), 'forbidden', 403);

      const byOwner = await listShiftJoinRequests(pool, actors[ids.owner], {
        workspaceId: WORKSPACE, shiftId: shift.main,
      });
      assert.equal(byOwner.items.length, 1);
      assert.equal(byOwner.items[0].uid, ids.lopater);
      assert.equal(byOwner.items[0].canDecide, true);
      assert.equal(byOwner.shift.ownerUid, ids.owner);
      assert.equal(byOwner.shift.objectName, `Object ${object.main}`);
      assert.equal(byOwner.shift.shiftType, 'day');

      // Старший прораб — тоже решающий (он участник close-смены, а main видит
      // только по участию; поэтому проверяем на его собственной смене).
      const bySenior = await listShiftJoinRequests(pool, actors[ids.senior], {
        workspaceId: WORKSPACE, shiftId: shift.close,
      });
      assert.deepEqual(bySenior.items, []);
    });

    await t.test('одобрение пишет участника и закрывает заявку', async () => {
      const beforeRevision = await shiftRevision(shift.main);
      const approved = await approveShiftJoinRequest(pool, actors[ids.owner], {
        workspaceId: WORKSPACE,
        shiftId: shift.main,
        uid: ids.lopater,
        operationId: operationId('approve'),
        protocolVersion: 2,
        expectedRequestRevision: 1,
      });
      assert.equal(approved.result.request.status, 'approved');
      assert.equal(approved.result.request.revision, 2);
      assert.equal(approved.result.request.decidedByUid, ids.owner);
      assert.equal(approved.result.membership.uid, ids.lopater);
      assert.equal(approved.result.membership.revision, 1);
      assert.equal(approved.result.shift.shiftRevision, beforeRevision + 1);
      assert.equal(await shiftRevision(shift.main), beforeRevision + 1);

      const membership = await membershipRow(shift.main, ids.lopater);
      assert.equal(membership.removed_at, null);

      // Повторное решение по уже решённой заявке — стабильный отказ.
      await expectError(approveShiftJoinRequest(pool, actors[ids.owner], {
        workspaceId: WORKSPACE,
        shiftId: shift.main,
        uid: ids.lopater,
        operationId: operationId('approve_again'),
        protocolVersion: 2,
      }), 'join-request-not-pending', 409);
    });

    await t.test('наблюдателя решает и видит только администратор', async () => {
      const requested = await requestShiftJoin(pool, actors[ids.viewer], {
        workspaceId: WORKSPACE,
        shiftId: shift.main,
        operationId: operationId('viewer_request'),
        protocolVersion: 2,
      });
      assert.equal(requested.result.state, 'pending');

      // Хозяин смены вообще не видит строку наблюдателя — ни решать, ни знать.
      const ownerList = await listShiftJoinRequests(pool, actors[ids.owner], {
        workspaceId: WORKSPACE, shiftId: shift.main,
      });
      assert.equal(ownerList.items.some(item => item.uid === ids.viewer), false);
      await expectError(approveShiftJoinRequest(pool, actors[ids.owner], {
        workspaceId: WORKSPACE,
        shiftId: shift.main,
        uid: ids.viewer,
        operationId: operationId('viewer_approve_owner'),
        protocolVersion: 2,
      }), 'forbidden', 403, error => assert.equal(error.details.reason, 'viewer-admin-only'));

      // Администратор видит и одобряет.
      const adminList = await listShiftJoinRequests(pool, actors[ids.admin], {
        workspaceId: WORKSPACE, shiftId: shift.main,
      });
      assert.equal(adminList.items.find(item => item.uid === ids.viewer).canDecide, true);
      const approved = await approveShiftJoinRequest(pool, actors[ids.admin], {
        workspaceId: WORKSPACE,
        shiftId: shift.main,
        uid: ids.viewer,
        operationId: operationId('viewer_approve_admin'),
        protocolVersion: 2,
      });
      assert.equal(approved.result.request.status, 'approved');
      assert.equal(approved.result.membership.uid, ids.viewer);

      // Наблюдатель остаётся невидимым: в списке заявок хозяина его строки нет,
      // у администратора — есть.
      const ownerAfter = await listShiftJoinRequests(pool, actors[ids.owner], {
        workspaceId: WORKSPACE, shiftId: shift.main,
      });
      assert.equal(ownerAfter.items.some(item => item.uid === ids.viewer), false);
      const adminAfter = await listShiftJoinRequests(pool, actors[ids.admin], {
        workspaceId: WORKSPACE, shiftId: shift.main,
      });
      assert.equal(adminAfter.items.some(item => item.uid === ids.viewer), true);

      // И в участниках смены наблюдатель тоже инкогнито: хозяин его не видит,
      // администратор — видит. Свою строку наблюдатель видит всегда.
      const ownerSnapshot = await readShiftSnapshot(pool, actors[ids.owner], {
        workspaceId: WORKSPACE, shiftId: shift.main,
      });
      assert.equal(ownerSnapshot.members.some(member => member.uid === ids.viewer), false);
      const adminSnapshot = await readShiftSnapshot(pool, actors[ids.admin], {
        workspaceId: WORKSPACE, shiftId: shift.main,
      });
      assert.equal(adminSnapshot.members.some(member => member.uid === ids.viewer), true);
    });

    await t.test('отказ «сейчас» разрешает попроситься снова', async () => {
      const request = (label, uid = ids.lopater2) => requestShiftJoin(pool, actors[uid], {
        workspaceId: WORKSPACE,
        shiftId: shift.main,
        operationId: operationId(label),
        protocolVersion: 2,
      });
      const first = await request('now_request');
      assert.equal(first.result.request.revision, 1);

      const rejected = await rejectShiftJoinRequest(pool, actors[ids.owner], {
        workspaceId: WORKSPACE,
        shiftId: shift.main,
        uid: ids.lopater2,
        scope: 'now',
        operationId: operationId('now_reject'),
        protocolVersion: 2,
        expectedRequestRevision: 1,
      });
      assert.equal(rejected.result.request.status, 'rejected');
      assert.equal(rejected.result.request.rejectScope, 'now');
      assert.equal(rejected.result.request.revision, 2);

      const second = await request('now_request_again');
      assert.equal(second.result.state, 'pending');
      assert.equal(second.result.request.revision, 3);
      assert.equal(second.result.request.status, 'pending');
      assert.equal(second.result.request.rejectScope, null);

      // Устаревшая ревизия решения — стабильный отказ.
      await expectError(rejectShiftJoinRequest(pool, actors[ids.owner], {
        workspaceId: WORKSPACE,
        shiftId: shift.main,
        uid: ids.lopater2,
        scope: 'now',
        operationId: operationId('now_reject_stale'),
        protocolVersion: 2,
        expectedRequestRevision: 2,
      }), 'join-request-changed', 409, error => {
        assert.equal(error.details.expectedRequestRevision, 2);
        assert.equal(error.details.actualRequestRevision, 3);
      });
    });

    await t.test('отказ «на эту смену» закрывает вход до конца смены', async () => {
      const rejected = await rejectShiftJoinRequest(pool, actors[ids.owner], {
        workspaceId: WORKSPACE,
        shiftId: shift.main,
        uid: ids.lopater2,
        scope: 'shift',
        operationId: operationId('shift_reject'),
        protocolVersion: 2,
      });
      assert.equal(rejected.result.request.rejectScope, 'shift');

      await expectError(requestShiftJoin(pool, actors[ids.lopater2], {
        workspaceId: WORKSPACE,
        shiftId: shift.main,
        operationId: operationId('shift_request_blocked'),
        protocolVersion: 2,
      }), 'join-blocked', 403);

      const row = await requestRow(shift.main, ids.lopater2);
      assert.equal(row.status, 'rejected');
      assert.equal(row.reject_scope, 'shift');
      assert.equal(Number(row.revision), 4);
    });

    await t.test('отзыв своей заявки', async () => {
      const requested = await requestShiftJoin(pool, actors[ids.viewer2], {
        workspaceId: WORKSPACE,
        shiftId: shift.main,
        operationId: operationId('withdraw_request'),
        protocolVersion: 2,
      });
      assert.equal(requested.result.state, 'pending');
      const withdrawn = await withdrawShiftJoinRequest(pool, actors[ids.viewer2], {
        workspaceId: WORKSPACE,
        shiftId: shift.main,
        operationId: operationId('withdraw'),
        protocolVersion: 2,
      });
      assert.equal(withdrawn.result.request.status, 'withdrawn');
      assert.equal(withdrawn.result.request.revision, 2);

      // Отозвать можно только свою и только ожидающую заявку.
      await expectError(withdrawShiftJoinRequest(pool, actors[ids.viewer2], {
        workspaceId: WORKSPACE,
        shiftId: shift.main,
        operationId: operationId('withdraw_again'),
        protocolVersion: 2,
      }), 'join-request-not-pending', 409);
      await expectError(withdrawShiftJoinRequest(pool, actors[ids.other], {
        workspaceId: WORKSPACE,
        shiftId: shift.main,
        operationId: operationId('withdraw_foreign'),
        protocolVersion: 2,
      }), 'join-request-not-found', 404);
    });

    await t.test('передача смены: хозяин и администратор, только участнику', async () => {
      const beforeRevision = await shiftRevision(shift.main);
      await expectError(transferShiftOwner(pool, actors[ids.other], {
        workspaceId: WORKSPACE,
        shiftId: shift.main,
        uid: ids.lopater,
        operationId: operationId('owner_foreign'),
        protocolVersion: 2,
      }), 'forbidden', 403, error => assert.equal(error.details.reason, 'not-shift-owner'));

      await expectError(transferShiftOwner(pool, actors[ids.owner], {
        workspaceId: WORKSPACE,
        shiftId: shift.main,
        uid: ids.lopater2,
        operationId: operationId('owner_non_member'),
        protocolVersion: 2,
      }), 'owner-not-member', 409);

      const transferred = await transferShiftOwner(pool, actors[ids.owner], {
        workspaceId: WORKSPACE,
        shiftId: shift.main,
        uid: ids.other,
        operationId: operationId('owner_transfer'),
        protocolVersion: 2,
      });
      assert.equal(transferred.result.shift.ownerUid, ids.other);
      assert.equal(transferred.result.shift.ownerName, 'Join other');
      assert.equal(transferred.result.shift.shiftRevision, beforeRevision + 1);
      assert.equal(await shiftRevision(shift.main), beforeRevision + 1);

      // Старый хозяин остаётся участником.
      const oldOwner = await membershipRow(shift.main, ids.owner);
      assert.equal(oldOwner.removed_at, null);

      // Администратор тоже может передать смену (обратно хозяину).
      const back = await transferShiftOwner(pool, actors[ids.admin], {
        workspaceId: WORKSPACE,
        shiftId: shift.main,
        uid: ids.owner,
        operationId: operationId('owner_transfer_admin'),
        protocolVersion: 2,
      });
      assert.equal(back.result.shift.ownerUid, ids.owner);
    });

    await t.test('снятие участника: хозяин, старший прораб, администратор', async () => {
      // Обычный прораб-участник снять коллегу не может, даже имея
      // manage_shift_members.
      await expectError(removeShiftMember(pool, actors[ids.other], {
        workspaceId: WORKSPACE,
        shiftId: shift.main,
        uid: ids.lopater,
        operationId: operationId('remove_foreign'),
        protocolVersion: 2,
        expectedShiftRevision: await shiftRevision(shift.main),
        expectedMembershipRevision: 1,
      }), 'forbidden', 403, error => assert.equal(error.details.reason, 'not-shift-manager'));

      const removed = await removeShiftMember(pool, actors[ids.owner], {
        workspaceId: WORKSPACE,
        shiftId: shift.main,
        uid: ids.lopater,
        operationId: operationId('remove_owner'),
        protocolVersion: 2,
        expectedShiftRevision: await shiftRevision(shift.main),
        expectedMembershipRevision: 1,
      });
      assert.equal(removed.result.membership.uid, ids.lopater);
      assert.notEqual(removed.result.membership.removedAt, null);
    });

    await t.test('состав участников расширен, наблюдатель — только заявкой', async () => {
      // Лопатёр добавляется напрямую (до 035 триггер его не пропускал).
      const added = await addShiftMember(pool, actors[ids.owner], {
        workspaceId: WORKSPACE,
        shiftId: shift.main,
        uid: ids.lopater2,
        operationId: operationId('add_lopater'),
        protocolVersion: 2,
        expectedShiftRevision: await shiftRevision(shift.main),
        expectedMembershipRevision: null,
      });
      assert.equal(added.result.membership.uid, ids.lopater2);

      // Наблюдателя напрямую добавить нельзя: только заявка и только админ.
      await expectError(addShiftMember(pool, actors[ids.owner], {
        workspaceId: WORKSPACE,
        shiftId: shift.main,
        uid: ids.viewer2,
        operationId: operationId('add_viewer'),
        protocolVersion: 2,
        expectedShiftRevision: await shiftRevision(shift.main),
        expectedMembershipRevision: null,
      }), 'member-not-eligible', 400, error => assert.equal(error.details.reason, 'viewer-request-only'));
    });

    await t.test('закрытие смены: права и закрытие ожидающих заявок', async () => {
      // Ожидающая заявка на закрываемой смене.
      await requestShiftJoin(pool, actors[ids.lopater], {
        workspaceId: WORKSPACE,
        shiftId: shift.close,
        operationId: operationId('close_request'),
        protocolVersion: 2,
      });

      // Обычный прораб-участник (с правом close_shift) закрыть не может.
      await expectError(prepareShiftClose(pool, actors[ids.other], {
        workspaceId: WORKSPACE,
        shiftId: shift.close,
        operationId: operationId('close_prepare_foreign'),
        protocolVersion: 2,
        expectedShiftRevision: await shiftRevision(shift.close),
      }), 'forbidden', 403, error => assert.equal(error.details.reason, 'not-shift-manager'));

      // Хозяин готовит закрытие.
      const prepared = await prepareShiftClose(pool, actors[ids.owner], {
        workspaceId: WORKSPACE,
        shiftId: shift.close,
        operationId: operationId('close_prepare'),
        protocolVersion: 2,
        expectedShiftRevision: await shiftRevision(shift.close),
      });
      assert.equal(prepared.result.phase, 'prepared');
      assert.equal(prepared.result.shiftRevision, 2);

      // Старший прораб завершает закрытие; ожидающая заявка закрывается
      // отказом «на эту смену» в той же транзакции.
      const finished = await finishShiftClose(pool, actors[ids.senior], {
        workspaceId: WORKSPACE,
        shiftId: shift.close,
        operationId: operationId('close_finish'),
        protocolVersion: 2,
        closeToken: prepared.result.closeToken,
        expectedShiftRevision: prepared.result.shiftRevision,
        expectedArchiveRevision: 1,
        expectedMaterialMarkerRevision: null,
      });
      assert.equal(finished.result.phase, 'closed');
      assert.equal(finished.result.rejectedJoinRequests, 1);

      const row = await requestRow(shift.close, ids.lopater);
      assert.equal(row.status, 'rejected');
      assert.equal(row.reject_scope, 'shift');
      assert.equal(row.decided_by_uid, ids.senior);

      // В закрытую смену попроситься нельзя.
      await expectError(requestShiftJoin(pool, actors[ids.lopater2], {
        workspaceId: WORKSPACE,
        shiftId: shift.close,
        operationId: operationId('closed_request'),
        protocolVersion: 2,
      }), 'shift-closed', 410);
    });

    await t.test('список смен: joinState и overdue', async () => {
      const ownerList = (await listVisibleShifts(pool, actors[ids.owner], {workspaceId: WORKSPACE})).items;
      const mainItem = ownerList.find(item => item.shiftId === shift.main);
      assert.equal(mainItem.joinState, 'member');
      assert.equal(mainItem.overdue, false);
      // Хозяин в списке — тот, кому смену передали (после передачи обратно — автор).
      assert.equal(mainItem.ownerUid, ids.owner);
      assert.equal(mainItem.ownerName, 'Join owner');

      const oldItem = ownerList.find(item => item.shiftId === shift.old);
      assert.equal(oldItem.joinState, 'member');
      assert.equal(oldItem.overdue, true);
      assert.equal(oldItem.workDate, yesterday);

      const adminList = (await listVisibleShifts(pool, actors[ids.admin], {workspaceId: WORKSPACE})).items;
      assert.equal(adminList.find(item => item.shiftId === shift.main).joinState, 'bypass');
      // Решение владельца 01.12.2026: админ видит любую смену, но менять в ней
      // может только после входа. Клиент отличает это по isMember.
      assert.equal(mainItem.isMember, true);
      assert.equal(adminList.find(item => item.shiftId === shift.main).isMember, false);

      // Снапшот тоже честно помечает просроченную смену.
      const snapshot = await readShiftSnapshot(pool, actors[ids.owner], {
        workspaceId: WORKSPACE, shiftId: shift.old,
      });
      assert.equal(snapshot.shift.overdue, true);
      assert.equal(snapshot.shift.workDate, yesterday);

      const fresh = await readShiftSnapshot(pool, actors[ids.owner], {
        workspaceId: WORKSPACE, shiftId: shift.main,
      });
      assert.equal(fresh.shift.overdue, false);
    });
  } finally {
    await pool.end();
  }
});
