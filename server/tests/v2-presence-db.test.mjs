import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {applyMigrationsThrough} from './helpers/isolated-db.mjs';
import {heartbeat, readPresenceOverview} from '../src/presence-v2.mjs';

// «Кто сейчас онлайн» (этап 2, design 2026-12-01, решение владельца 30.11.2026).
//
// Корень идёт по S25-базе и применяет 026–036 привилегированным bootstrap-
// соединением, как это делает выпуск; все проверки — от имени приложения.
//
// Проверяется контракт:
//   * отметка пишется не чаще одного раза в 30 секунд, `saved:false` — не
//     ошибка, а нормальный ответ на частый heartbeat;
//   * `last_shift_id` — открытая смена, где человек участник;
//   * «онлайн» — не старше двух минут, старая отметка остаётся строкой «был в»;
//   * администратор видит всё и наблюдателя, старший прораб — всё без
//     наблюдателя, остальные — только свои открытые смены;
//   * закрывающаяся смена не открытая, отключённые люди не попадают;
//   * «вне смены» — активные с отметкой и без открытой смены.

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
    workShift, type: workShift, state: 'active', isActive: true,
    startedAt, startedByUid: uid, startedBy: name,
  };
}

test('v2 presence: heartbeat throttle, online window and server-side visibility', {skip: !process.env.TEST_DATABASE_URL}, async t => {
  const pool = new pg.Pool({connectionString: process.env.TEST_DATABASE_URL, max: 5});
  pool.on('error', () => {});
  const prefix = 'presence_' + randomUUID().replaceAll('-', '');
  const ids = {
    admin: prefix + '_admin',
    senior: prefix + '_senior',
    owner: prefix + '_owner',
    master: prefix + '_master',
    lopater: prefix + '_lopater',
    viewer: prefix + '_viewer',
    viewer2: prefix + '_viewer2',
    ghost: prefix + '_ghost',
    outside: prefix + '_outside',
    never: prefix + '_never',
  };
  const object = {
    main: prefix + '_object_main',
    night: prefix + '_object_night',
    closing: prefix + '_object_closing',
  };
  const shift = {
    main: prefix + '_shift_main',
    night: prefix + '_shift_night',
    closing: prefix + '_shift_closing',
  };
  const now = Date.now();

  const insertShift = async (shiftId, objectId, startedAt, workShift = 'day') => {
    // `is_active` передаётся явно: триггер 025 сверяет колонку с документом, а
    // колонка по умолчанию `false` — без этого INSERT падает как расхождение.
    await pool.query(
      'INSERT INTO shifts(workspace_id,shift_id,is_active,payload) VALUES($1,$2,true,$3)',
      [WORKSPACE, shiftId, shiftPayload({
        id: shiftId, objectId, workShift, startedAt,
        uid: ids.owner, name: 'Хозяин смены',
      })],
    );
  };
  // Закрывающаяся смена: линия ещё занята, но она уже не открытая. Маркеры
  // жизненного цикла добавляются обновлением — так же, как это делает
  // `shift-close.mjs` (на INSERT документ обязан быть ровно из 14 ключей).
  const startClosing = async (shiftId, closingAt) => {
    const {rows} = await pool.query(
      'SELECT payload FROM shifts WHERE workspace_id=$1 AND shift_id=$2',
      [WORKSPACE, shiftId],
    );
    await pool.query(
      'UPDATE shifts SET payload=$3 WHERE workspace_id=$1 AND shift_id=$2',
      [WORKSPACE, shiftId, {
        ...rows[0].payload, state: 'closing',
        closing: true, closingStartedAt: closingAt, closingByUid: ids.owner,
      }],
    );
  };
  const insertMember = async (shiftId, uid) => {
    await pool.query(
      `INSERT INTO shift_members(workspace_id,shift_id,uid,assigned_at,assigned_by_uid)
       VALUES($1,$2,$3,now(),$4)`,
      [WORKSPACE, shiftId, uid, ids.owner],
    );
  };
  const seedPresence = async (uid, seenAt, lastShiftId = null) => {
    await pool.query(
      `INSERT INTO user_presence(workspace_id,uid,last_seen_at,last_shift_id)
       VALUES($1,$2,to_timestamp($3::double precision / 1000.0),$4)`,
      [WORKSPACE, uid, seenAt, lastShiftId],
    );
  };
  const presenceRow = async uid => (await pool.query(
    'SELECT last_seen_at,last_shift_id FROM user_presence WHERE workspace_id=$1 AND uid=$2',
    [WORKSPACE, uid],
  )).rows[0];

  try {
    await applyMigrationsThrough(36);
    await pool.query('INSERT INTO workspaces(id) VALUES ($1) ON CONFLICT(id) DO NOTHING', [WORKSPACE]);
    for (const [uid, name, role, status] of [
      [ids.admin, 'Администратор', 'admin', 'active'],
      [ids.senior, 'Старший прораб', 'senior_foreman', 'active'],
      [ids.owner, 'Борис', 'foreman', 'active'],
      [ids.master, 'Анна', 'master', 'active'],
      [ids.lopater, 'Глеб', 'lopater', 'active'],
      [ids.viewer, 'Виктор', 'viewer', 'active'],
      [ids.viewer2, 'Василий', 'viewer', 'active'],
      [ids.ghost, 'Уволенный', 'foreman', 'active'],
      [ids.outside, 'Олег', 'foreman', 'active'],
      [ids.never, 'Ни разу', 'foreman', 'active'],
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

    await insertShift(shift.main, object.main, now);
    await insertShift(shift.night, object.night, now - 60_000, 'night');
    // Закрывающаяся смена: линия ещё занята, но она уже не открытая.
    await insertShift(shift.closing, object.closing, now - DAY_MS);
    await startClosing(shift.closing, now - 60_000);
    for (const [shiftId, uid] of [
      [shift.main, ids.owner], [shift.main, ids.master], [shift.main, ids.viewer], [shift.main, ids.ghost],
      [shift.night, ids.lopater],
      [shift.closing, ids.outside],
    ]) {
      await insertMember(shiftId, uid);
    }
    // Человек уволен уже после того, как попал в смену: в ответе его быть не должно.
    await pool.query("UPDATE app_users SET status='disabled' WHERE uid=$1", [ids.ghost]);

    // Отметки: у «master» 119 секунд — ещё онлайн; у «outside» 121 секунда — уже
    // «был», но строка остаётся. «never» не заходил вовсе, у него строки нет.
    await seedPresence(ids.owner, now - 10_000, shift.main);
    await seedPresence(ids.master, now - 119_000, shift.main);
    await seedPresence(ids.viewer, now - 5_000, shift.main);
    await seedPresence(ids.lopater, now - 60_000, shift.night);
    await seedPresence(ids.viewer2, now - 3_000);
    await seedPresence(ids.outside, now - 121_000);
    await seedPresence(ids.ghost, now - 1_000);

    await t.test('администратор видит все открытые смены, наблюдателя и «вне смены»', async () => {
      const result = await readPresenceOverview(pool, {uid: ids.admin, role: 'admin'}, {workspaceId: WORKSPACE, now});
      assert.deepEqual(Object.keys(result).sort(), ['format', 'outside', 'readAt', 'shifts', 'version']);
      assert.equal(result.format, 'samosval-presence-overview');
      assert.equal(result.version, 1);
      assert.equal(result.readAt, now);
      // Закрывающаяся смена не попадает: она уже не открытая.
      assert.deepEqual(result.shifts.map(item => item.shiftId), [shift.main, shift.night]);

      const main = result.shifts[0];
      assert.equal(main.objectName, `Object ${object.main}`);
      assert.equal(main.shiftKind, 'day');
      assert.equal(main.workDate, moscowParts(now).date);
      assert.equal(main.ownerName, 'Хозяин смены');
      // Отключённый участник не попадает, даже если у него есть отметка.
      assert.deepEqual(main.members.map(member => member.name), ['Анна', 'Борис', 'Виктор']);
      assert.equal(main.online, 3);
      const master = main.members.find(member => member.uid === ids.master);
      assert.equal(master.online, true, '119 секунд — ещё онлайн');
      assert.equal(master.lastSeenAt, now - 119_000);
      assert.equal(main.members.find(member => member.uid === ids.viewer).online, true);

      // «Вне смены»: онлайн вперёд, старая отметка остаётся строкой «был в».
      assert.deepEqual(result.outside.map(row => row.uid), [ids.viewer2, ids.outside]);
      assert.equal(result.outside[0].online, true);
      assert.equal(result.outside[1].online, false);
      assert.equal(result.outside[1].lastSeenAt, now - 121_000);
      assert.equal(result.outside.some(row => row.uid === ids.never), false);
      assert.equal(result.outside.some(row => row.uid === ids.ghost), false);
    });

    await t.test('старший прораб видит всё, но ни одной строки наблюдателя', async () => {
      const result = await readPresenceOverview(pool, {uid: ids.senior, role: 'senior_foreman'}, {workspaceId: WORKSPACE, now});
      assert.deepEqual(result.shifts.map(item => item.shiftId), [shift.main, shift.night]);
      const allMembers = result.shifts.flatMap(item => item.members);
      assert.equal(allMembers.some(member => member.uid === ids.viewer), false);
      assert.equal(allMembers.some(member => member.role === 'viewer'), false);
      assert.deepEqual(result.outside.map(row => row.uid), [ids.outside]);
      assert.equal(result.outside[0].role, 'foreman');
    });

    await t.test('участник видит только свои открытые смены и без наблюдателя', async () => {
      const owner = await readPresenceOverview(pool, {uid: ids.owner, role: 'foreman'}, {workspaceId: WORKSPACE, now});
      assert.deepEqual(owner.shifts.map(item => item.shiftId), [shift.main]);
      assert.deepEqual(owner.shifts[0].members.map(member => member.uid), [ids.master, ids.owner]);
      assert.deepEqual(owner.outside, []);

      const lopater = await readPresenceOverview(pool, {uid: ids.lopater, role: 'lopater'}, {workspaceId: WORKSPACE, now});
      assert.deepEqual(lopater.shifts.map(item => item.shiftId), [shift.night]);
      assert.deepEqual(lopater.outside, []);
    });

    await t.test('наблюдатель не виден даже самому наблюдателю и не имеет «вне смены»', async () => {
      const result = await readPresenceOverview(pool, {uid: ids.viewer, role: 'viewer'}, {workspaceId: WORKSPACE, now});
      assert.deepEqual(result.shifts.map(item => item.shiftId), [shift.main]);
      assert.deepEqual(result.shifts[0].members.map(member => member.uid), [ids.master, ids.owner]);
      assert.deepEqual(result.outside, []);
      const other = await readPresenceOverview(pool, {uid: ids.viewer2, role: 'viewer'}, {workspaceId: WORKSPACE, now});
      // Второй наблюдатель вне смен, поэтому своих смен у него нет.
      assert.deepEqual(other.shifts, []);
      assert.deepEqual(other.outside, []);
    });

    await t.test('отметка: первая запись, троттлинг 30 секунд, затем новая запись', async () => {
      const first = await heartbeat(pool, {uid: ids.never, role: 'foreman'}, {workspaceId: WORKSPACE, now});
      assert.deepEqual(Object.keys(first).sort(), ['format', 'lastSeenAt', 'saved', 'version']);
      assert.equal(first.format, 'samosval-presence-heartbeat');
      assert.equal(first.version, 1);
      assert.equal(first.saved, true);
      assert.equal(first.lastSeenAt, now);
      assert.equal((await presenceRow(ids.never)).last_shift_id, null);

      const throttled = await heartbeat(pool, {uid: ids.never, role: 'foreman'}, {workspaceId: WORKSPACE, now: now + 10_000});
      assert.equal(throttled.saved, false);
      assert.equal(throttled.lastSeenAt, now, 'время не сдвинулось: запись пропущена');
      assert.equal(new Date((await presenceRow(ids.never)).last_seen_at).getTime(), now);

      const written = await heartbeat(pool, {uid: ids.never, role: 'foreman'}, {workspaceId: WORKSPACE, now: now + 31_000});
      assert.equal(written.saved, true);
      assert.equal(written.lastSeenAt, now + 31_000);
    });

    await t.test('отметка записывает открытую смену человека', async () => {
      const result = await heartbeat(pool, {uid: ids.owner, role: 'foreman'}, {workspaceId: WORKSPACE, now: now + 40_000});
      assert.equal(result.saved, true);
      assert.equal((await presenceRow(ids.owner)).last_shift_id, shift.main);
    });

    // Замечание владельца 01.12.2026: у мастера администратор-хозяин смены не
    // показывался онлайн, потому что администратор управляет сменой без
    // членства и в `shift_members` его нет. Хозяин обязан быть в своей смене.
    await t.test('хозяин смены виден в своей смене, даже если он не участник', async () => {
      const ownerShift = prefix + '_shift_admin_owner';
      const ownerObject = prefix + '_object_admin_owner';
      await pool.query(
        'INSERT INTO workspace_objects(workspace_id,object_id,payload) VALUES($1,$2,$3)',
        [WORKSPACE, ownerObject, {id: ownerObject, name: 'Object admin'}],
      );
      await pool.query(
        'INSERT INTO shifts(workspace_id,shift_id,is_active,payload) VALUES($1,$2,true,$3)',
        [WORKSPACE, ownerShift, shiftPayload({
          id: ownerShift, objectId: ownerObject, workShift: 'day', startedAt: now,
          uid: ids.admin, name: 'Администратор',
        })],
      );
      // Мастер — участник, администратор — только хозяин, без членства.
      await insertMember(ownerShift, ids.master);
      await seedPresence(ids.admin, now - 5_000, ownerShift);

      const master = await readPresenceOverview(pool, {uid: ids.master, role: 'master'}, {workspaceId: WORKSPACE, now});
      const own = master.shifts.find(item => item.shiftId === ownerShift);
      assert.ok(own, 'мастер видит свою смену');
      const adminRow = own.members.find(member => member.uid === ids.admin);
      assert.ok(adminRow, 'администратор-хозяин есть в составе смены');
      assert.equal(adminRow.role, 'admin');
      assert.equal(adminRow.online, true, 'администратор онлайн');
      assert.equal(own.members.filter(member => member.uid === ids.admin).length, 1,
        'хозяин не задвоен, если он и участник');
      assert.equal(own.online, 2, 'мастер и администратор');

      // Своя смена — не повод показывать хозяина «вне смены».
      const adminView = await readPresenceOverview(pool, {uid: ids.admin, role: 'admin'}, {workspaceId: WORKSPACE, now});
      assert.equal(adminView.outside.some(row => row.uid === ids.admin), false);

      // И отметка хозяина ставит его в эту смену, хотя членства нет.
      await heartbeat(pool, {uid: ids.admin, role: 'admin'}, {workspaceId: WORKSPACE, now: now + 300_000});
      assert.equal((await presenceRow(ids.admin)).last_shift_id, ownerShift);
    });

    await t.test('закрывающаяся смена не считается открытой для last_shift_id', async () => {
      const result = await heartbeat(pool, {uid: ids.outside, role: 'foreman'}, {workspaceId: WORKSPACE, now: now + 200_000});
      assert.equal(result.saved, true);
      assert.equal((await presenceRow(ids.outside)).last_shift_id, null);
    });
  } finally {
    await pool.end();
  }
});
