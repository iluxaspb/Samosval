import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { readLineSnapshot } from '../src/line-read.mjs';
import { listVisibleShifts, readShiftSnapshot } from '../src/shift-read-v2.mjs';

test('line snapshot access, workspace isolation and concurrent consistency in PostgreSQL',
  { skip: !process.env.TEST_DATABASE_URL }, async t => {
    const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 5 });
    const prefix = 'read_' + randomUUID().replaceAll('-', '');
    const ws = prefix, other = prefix + '_other', uid = prefix + '_admin', role = prefix + '_operator';
    const reader = prefix + '_reader', disabled = prefix + '_disabled';
    const truck = 'truck', current = 'current', old = 'old';
    const q = (text, args) => pool.query(text, args);
    try {
      await q('INSERT INTO workspaces(id,cycle_minutes) VALUES ($1,60),($2,15)', [ws, other]);
      for (const [id, userRole, status] of [[uid, 'admin', 'active'], [reader, role, 'active'], [disabled, 'admin', 'disabled']]) {
        await q('INSERT INTO app_users(uid,email,display_name,role,status) VALUES ($1,$2,$3,$4,$5)',
          [id, 'fixture@example.test', 'Fixture', userRole, status]);
      }
      await q('INSERT INTO shifts(workspace_id,shift_id,is_active,payload) VALUES ($1,$2,true,$3),($1,$4,false,$5),($6,$2,true,$3)',
        [ws, current, { id: 'wrong-payload-id', objectName: 'TEST' }, old, { id: old }, other]);
      await q('INSERT INTO line_trucks(workspace_id,truck_id,payload) VALUES ($1,$2,$3),($4,$2,$5)',
        [ws, truck, { id: 'wrong-payload-id', number: 'TEST' }, other, { number: 'OTHER' }]);
      await q('INSERT INTO line_truck_statuses(workspace_id,truck_id,shift_id,payload) VALUES ($1,$2,$3,$4)',
        [ws, truck, current, { onLine: true, cycleRevision: 1 }]);
      await q('INSERT INTO line_logs(workspace_id,log_id,shift_id,truck_id,payload) VALUES ($1,$2,$3,$4,$5),($6,$2,$7,$4,$5)',
        [ws, 'old-log', old, truck, { timestamp: 1 }, other, current]);

      await t.test('unknown accounts and disabled administrators receive no data', async () => {
        for (const id of ['missing_' + prefix, disabled]) {
          await assert.rejects(readLineSnapshot(pool, id, ws), { status: 403 });
        }
      });
      await t.test('line tab permission is default deny and revocation takes effect', async () => {
        await assert.rejects(readLineSnapshot(pool, reader, ws), { status: 403 });
        await q('INSERT INTO role_permissions(role,action,allowed) VALUES ($1,$2,true)', [role, 'tab_line']);
        assert.equal((await readLineSnapshot(pool, reader, ws)).shift.id, current);
        await q('UPDATE role_permissions SET allowed=false WHERE role=$1', [role]);
        await assert.rejects(readLineSnapshot(pool, reader, ws), { status: 403 });
      });
      await t.test('only current workspace and shift are returned with database IDs', async () => {
        const snapshot = await readLineSnapshot(pool, uid, ws);
        assert.equal(snapshot.cycleMinutes, 60);
        assert.equal(snapshot.source, 'ubuntu');
        assert.equal(snapshot.shift.id, current);
        assert.equal(snapshot.trucks.length, 1);
        assert.equal(snapshot.trucks[0].id, truck);
        assert.equal(snapshot.trucks[0].number, 'TEST');
        assert.equal(snapshot.statuses.length, 1);
        assert.equal(snapshot.statuses[0].shiftId, current);
        assert.deepEqual(snapshot.logs, []);
        assert.equal(JSON.stringify(snapshot).includes('fixture@example.test'), false);
      });
      await t.test('a concurrent committed load cannot produce a mixed snapshot', async () => {
        let changed = false;
        const interleaved = { connect: async () => {
          const client = await pool.connect();
          return { release: () => client.release(), query: async (text, args) => {
            const result = await client.query(text, args);
            if (!changed && text.includes('FROM shifts WHERE workspace_id=')) {
              changed = true;
              const writer = await pool.connect();
              try {
                await writer.query('BEGIN');
                await writer.query('UPDATE line_truck_statuses SET payload=$2 WHERE workspace_id=$1',
                  [ws, { onLine: true, cycleRevision: 2 }]);
                await writer.query('INSERT INTO line_logs(workspace_id,log_id,shift_id,truck_id,payload) VALUES ($1,$2,$3,$4,$5)',
                  [ws, 'new-log', current, truck, { timestamp: 2 }]);
                await writer.query('COMMIT');
              } catch (error) { await writer.query('ROLLBACK'); throw error; }
              finally { writer.release(); }
            }
            return result;
          } };
        } };
        const before = await readLineSnapshot(interleaved, uid, ws);
        assert.equal(changed, true);
        assert.equal(before.statuses[0].cycleRevision, 1);
        assert.deepEqual(before.logs, []);
        const after = await readLineSnapshot(pool, uid, ws);
        assert.equal(after.statuses[0].cycleRevision, 2);
        assert.deepEqual(after.logs.map(log => log.id), ['new-log']);
      });
      await t.test('two active shifts are reported as inconsistent, never guessed', async () => {
        await q('UPDATE shifts SET is_active=true WHERE workspace_id=$1 AND shift_id=$2', [ws, old]);
        await assert.rejects(readLineSnapshot(pool, uid, ws), { status: 409, message: 'multiple-active-shifts' });
        await q('UPDATE shifts SET is_active=false WHERE workspace_id=$1', [ws]);
      });
      await t.test('closed line returns no previous shift statuses or trips', async () => {
        const snapshot = await readLineSnapshot(pool, uid, ws);
        assert.equal(snapshot.shift, null);
        assert.deepEqual(snapshot.statuses, []);
        assert.deepEqual(snapshot.logs, []);
      });
      await t.test('closing shift remains readable for resumable material transfer; deleted trucks are hidden',async()=>{
        await q("UPDATE shifts SET payload=payload||'{\"closing\":true}'::jsonb WHERE workspace_id=$1 AND shift_id=$2",[ws,current]);
        await q("INSERT INTO line_trucks(workspace_id,truck_id,payload) VALUES ($1,'deleted',$2)",[ws,{deleted:true,number:'HIDDEN'}]);
        const snapshot=await readLineSnapshot(pool,uid,ws);
        assert.equal(snapshot.shift.id,current);assert.equal(snapshot.shift.isActive,false);assert.equal(snapshot.shift.closing,true);
        assert.equal(snapshot.trucks.some(x=>x.id==='deleted'),false);assert.equal(snapshot.statuses.length,1);
        await q("UPDATE shifts SET payload=payload-'closing' WHERE workspace_id=$1 AND shift_id=$2",[ws,current]);
      });
      await t.test('unprepared workspace fails instead of presenting an empty successful line', async () => {
        await assert.rejects(readLineSnapshot(pool, uid, prefix + '_missing'),
          { status: 409, message: 'workspace-not-ready' });
      });
    } finally {
      // Only namespaced fixtures in the disposable test database.
      for (const table of ['line_logs', 'line_truck_statuses', 'line_trucks', 'shifts']) {
        await q(`DELETE FROM ${table} WHERE workspace_id IN ($1,$2)`, [ws, other]);
      }
      await q('DELETE FROM workspaces WHERE id IN ($1,$2)', [ws, other]);
      await q('DELETE FROM app_users WHERE uid IN ($1,$2,$3)', [uid, reader, disabled]);
      await q('DELETE FROM role_permissions WHERE role=$1', [role]);
      await pool.end();
    }
  });

// ---------------------------------------------------------------------------
// Пункт 18 плана: замер серверной части резервного опроса БЕЗ PostgreSQL.
//
// Клиент резервного опроса делает на каждый тик `GET /api/v2/shifts` и по
// одному снимку на цель, поэтому цена одного снимка на сервере — это цена
// одного тика. Здесь она измеряется на подставном пуле: считаем SQL-запросы,
// проверяем значения привязок (workspace/shift/uid) и размер собранного
// снимка для синтетики 30 машин × 20 рейсов (600 логов).
//
// Никакой реальной базы, сети и сервера: `pool.connect()` отдаёт записывающий
// `client.query()`, который отвечает на SQL по шаблону. Неожиданный SQL — это
// падение теста, а не тихий пропуск: иначе счётчик запросов ничего не значит.
//
// В этом блоке два вида утверждений, и их нельзя путать:
//   * ИЗМЕРЕННЫЕ ФАКТЫ (число SQL, байты) — зафиксированы по факту прогона;
//     их изменение означает изменение контракта, и тест это показывает;
//   * ИНВАРИАНТЫ БЕЗОПАСНОСТИ (границы workspace/shift/uid, отсутствие чужих
//     строк) — то, что нарушать нельзя никогда.
// ---------------------------------------------------------------------------

const SYNTHETIC_TRUCKS = 30;
const SYNTHETIC_TRIPS = 20;

const SYNTHETIC = (() => {
  const trucks = Array.from({ length: SYNTHETIC_TRUCKS }, (_, index) => {
    const number = String(index + 1).padStart(2, '0');
    return { truck_id: `truck_${number}`, payload: { number: `Т${number}`, brand: 'Самосвал', model: '6x4', defaultVol: 20 } };
  });
  const statuses = trucks.map((truck, index) => ({
    truck_id: truck.truck_id,
    status_revision: 40 + index,
    cycle_revision: 20 + index,
    ttn_revision: 20 + index,
    payload: {
      onLine: true, arriveStatus: '08:15', arriveTimestamp: 1764550000000 + index * 1000,
      arriveBy: 'Хозяин Синтетика', loadedAfterArrive: true, noReturn: false,
      lastLoadTimestamp: 1764550000000 + index * 1000 + 900000, lastLoadBy: 'Хозяин Синтетика',
      cycleRevision: 20 + index, ttnStatus: true,
    },
  }));
  // Форма строки повторяет то, что пишет `line-rules.mjs` (load): id, shiftId,
  // truckId, truckName, volume, timeStr, timestamp, arrivalTimestamp, createdBy,
  // createdByEmail, isGAI, comment, clientOperationId, destination, material.
  const logs = trucks.flatMap((truck, index) => Array.from({ length: SYNTHETIC_TRIPS }, (_, trip) => {
    const ts = 1764550000000 + (index * SYNTHETIC_TRIPS + trip) * 60000;
    return {
      log_id: `load_${truck.truck_id}_${String(trip + 1).padStart(2, '0')}`,
      truck_id: truck.truck_id,
      payload: {
        id: `load_${truck.truck_id}_${String(trip + 1).padStart(2, '0')}`,
        shiftId: 'shift_synthetic_30x20',
        truckId: truck.truck_id,
        truckName: `Самосвал Т${String(index + 1).padStart(2, '0')}`,
        volume: 20,
        timeStr: '09:00',
        timestamp: ts,
        arrivalTimestamp: ts - 900000,
        createdBy: 'Хозяин Синтетика',
        createdByEmail: 'synthetic@example.test',
        isGAI: false,
        comment: '',
        clientOperationId: `op_${index}_${trip}`,
        destination: { mode: 'default', objectId: 'object_synthetic', objectName: 'Карьер Синтетика' },
        material: 'песок',
      },
    };
  }));
  assert.equal(trucks.length, SYNTHETIC_TRUCKS);
  assert.equal(logs.length, SYNTHETIC_TRUCKS * SYNTHETIC_TRIPS);
  return { trucks, statuses, logs };
})();

function syntheticWorkspace({ workspaceId, shiftId, ownerUid, objectName }) {
  return {
    workspaceId, shiftId, ownerUid, objectName,
    cycleMinutes: 60,
    shift: {
      shift_id: shiftId, is_active: true, revision: 7,
      object_id: 'object_synthetic', object_name_snapshot: objectName,
      work_date: '2026-12-13', shift_type: 'day', shift_type_resolution: 'source',
      state: 'active', opened_at: new Date('2026-12-13T05:00:00.000Z'), opened_by_uid: ownerUid,
      opened_by_name_snapshot: 'Хозяин Синтетика', payload_schema_version: 2,
      identity_resolution: 'resolved', object_locked_at: null, closing_started_at: null,
      closing_by_uid: null, closed_at: null, closed_by_uid: null,
      payload: { objectName, startedByUid: ownerUid, startedBy: 'Хозяин Синтетика', closing: false },
    },
    trucks: SYNTHETIC.trucks,
    statuses: SYNTHETIC.statuses,
    logs: SYNTHETIC.logs,
  };
}

const WS = 'ws_synthetic_30x20';
const SHIFT = 'shift_synthetic_30x20';
const UID_ADMIN = 'uid_synthetic_admin';
const UID_FOREMAN = 'uid_synthetic_foreman';
const OTHER_WS = 'ws_synthetic_other';
const OTHER_SHIFT = 'shift_synthetic_other';
const OTHER_UID = 'uid_synthetic_other_owner';

// Подставной пул. Отвечает по шаблону SQL, пишет каждый запрос и его привязки,
// поэтому тест видит и число запросов, и точные значения параметров.
function fakeServerPool(options = {}) {
  const role = options.role ?? 'admin';
  const uid = options.uid ?? UID_ADMIN;
  const workspaces = options.workspaces ?? [
    syntheticWorkspace({ workspaceId: WS, shiftId: SHIFT, ownerUid: UID_ADMIN, objectName: 'Карьер Синтетика' }),
    syntheticWorkspace({ workspaceId: OTHER_WS, shiftId: OTHER_SHIFT, ownerUid: OTHER_UID, objectName: 'Карьер Чужой' }),
  ];
  const byWorkspace = new Map(workspaces.map(item => [item.workspaceId, item]));
  const tables = { detached: options.detached ?? true, joinRequests: options.joinRequests ?? true };
  const queries = [];

  const rowsFor = (workspaceId, shiftId) => {
    const fixture = byWorkspace.get(workspaceId);
    if (!fixture) return { trucks: [], statuses: [], logs: [] };
    const sameShift = shiftId === fixture.shiftId;
    return {
      trucks: fixture.trucks,
      statuses: sameShift ? fixture.statuses : [],
      logs: sameShift ? fixture.logs : [],
    };
  };

  const handlers = [
    [/^(BEGIN|COMMIT|ROLLBACK)\b/, () => ({ rows: [], rowCount: 0 })],
    [/information_schema\.columns[\s\S]*owner_uid/, () => ({ rows: [{ present: true }], rowCount: 1 })],
    [/information_schema\.columns[\s\S]*shift_operation_receipts/, () => ({ rows: [{ present: true }], rowCount: 1 })],
    [/information_schema\.tables[\s\S]*shift_member_rights/, () => ({ rows: [], rowCount: 0 })],
    [/to_regclass\('public\.detached_open_trips'\)/, () => ({ rows: [{ present: tables.detached }], rowCount: 1 })],
    [/to_regclass\('public\.shift_join_requests'\)/, () => ({ rows: [{ present: tables.joinRequests }], rowCount: 1 })],
    [/FROM app_users WHERE uid=\$1/, () => ({
      rows: [{ uid, display_name: 'Синтетика', role, status: 'active' }], rowCount: 1,
    })],
    [/FROM role_permissions WHERE role=\$1 AND action='tab_line'/, () => ({ rows: [{ allowed: true }], rowCount: 1 })],
    [/FROM role_permissions\s+WHERE role=\$1 AND action = ANY/, () => ({ rows: [{ allowed: true }], rowCount: 1 })],
    // Матрица ролей: чтение линии разрешено роли — иначе участник получил бы 403.
    [/SELECT action,allowed FROM role_permissions WHERE role=\$1/, () => ({ rows: [{ action: 'tab_line', allowed: true }], rowCount: 1 })],
    [/FROM shift_member_rights/, () => ({ rows: [], rowCount: 0 })],
    [/FROM detached_open_trips d/, () => ({ rows: [], rowCount: 0 })],
    [/FROM shift_operation_receipts/, () => ({ rows: [], rowCount: 0 })],
    [/FROM shift_join_requests/, () => ({ rows: [], rowCount: 0 })],
    [/SELECT shift_id FROM shift_members/, () => ({ rows: [], rowCount: 0 })],
    // Состав снимка смены: `SELECT m.uid, m.assigned_at, ...`. Шаблон привязан к
    // списку колонок, потому что в странице списка есть подзапрос
    // `FROM shift_members m JOIN app_users u` для счётчика участников.
    [/SELECT m\.uid, m\.assigned_at/, (args) => ({
      rows: [{ uid: UID_FOREMAN, assigned_at: new Date('2026-12-13T05:05:00.000Z'), assigned_by_uid: UID_ADMIN, removed_at: null, removed_by_uid: null, revision: 2 }],
      rowCount: 1,
    })],
    [/FROM shift_members\s+WHERE workspace_id=\$1 AND shift_id=\$2 AND uid=\$3/, (args) => ({
      rows: args[2] === UID_FOREMAN
        ? [{ uid: UID_FOREMAN, assigned_at: new Date('2026-12-13T05:05:00.000Z'), assigned_by_uid: UID_ADMIN, removed_at: null, removed_by_uid: null, revision: 2 }]
        : [],
      rowCount: 1,
    })],
    [/FROM shift_members\s+WHERE workspace_id=\$1 AND shift_id=\$2/, () => ({
      rows: [{ uid: UID_FOREMAN, assigned_at: new Date('2026-12-13T05:05:00.000Z'), assigned_by_uid: UID_ADMIN, removed_at: null, removed_by_uid: null, revision: 2 }],
      rowCount: 1,
    })],
    [/SELECT owner_uid, owner_name_snapshot FROM shifts/, (args) => {
      const fixture = byWorkspace.get(args[0]);
      return { rows: [{ owner_uid: fixture?.ownerUid ?? null, owner_name_snapshot: 'Хозяин Синтетика' }], rowCount: 1 };
    }],
    [/SELECT COALESCE\(owner_uid, opened_by_uid\) AS owner_uid/, (args) => {
      const fixture = byWorkspace.get(args[0]);
      return { rows: [{ owner_uid: fixture?.ownerUid ?? null }], rowCount: 1 };
    }],
    // Страница списка: привязки [workspaceId, states[], limit+1] — конкретной
    // смены в запросе ещё нет, поэтому фильтр только по рабочему пространству.
    [/SELECT s\.shift_id, s\.object_id, s\.object_name_snapshot/, (args) => {
      const fixture = byWorkspace.get(args[0]);
      if (!fixture) return { rows: [], rowCount: 0 };
      return {
        rows: [{
          shift_id: fixture.shift.shift_id, object_id: fixture.shift.object_id,
          object_name_snapshot: fixture.objectName, work_date: fixture.shift.work_date,
          shift_type: fixture.shift.shift_type, state: fixture.shift.state,
          opened_at: fixture.shift.opened_at, revision: fixture.shift.revision,
          owner_uid: fixture.ownerUid, owner_name: 'Хозяин Синтетика',
          active_members: 2, member_revision_sum: 3,
        }],
        rowCount: 1,
      };
    }],
    [/SELECT shift_id, object_id, object_name_snapshot/, (args) => {
      const fixture = byWorkspace.get(args[0]);
      if (!fixture || fixture.shiftId !== args[1]) return { rows: [], rowCount: 0 };
      return { rows: [fixture.shift], rowCount: 1 };
    }],
    [/SELECT workspace_id,shift_id,state,revision,object_id,shift_type/, (args) => {
      const fixture = byWorkspace.get(args[0]);
      if (!fixture || fixture.shiftId !== args[1]) return { rows: [], rowCount: 0 };
      return {
        rows: [{
          workspace_id: fixture.workspaceId, shift_id: fixture.shiftId, state: 'active',
          revision: 7, object_id: 'object_synthetic', shift_type: 'day',
        }],
        rowCount: 1,
      };
    }],
    [/FROM shifts WHERE workspace_id=\$1 AND \(is_active=true OR payload->>'closing'='true'\) AND payload->>'restored'='true'/, () => ({ rows: [], rowCount: 0 })],
    [/FROM shifts WHERE workspace_id=\$1 AND \(is_active=true OR payload->>'closing'='true'\) AND payload->>'restored' IS DISTINCT FROM 'true'/, (args) => {
      const fixture = byWorkspace.get(args[0]);
      return { rows: fixture ? [fixture.shift] : [], rowCount: fixture ? 1 : 0 };
    }],
    [/FROM line_trucks/, (args) => {
      const rows = rowsFor(args[0]).trucks;
      return { rows, rowCount: rows.length };
    }],
    [/FROM line_truck_statuses/, (args) => {
      const rows = rowsFor(args[0], args[1]).statuses;
      return { rows, rowCount: rows.length };
    }],
    [/FROM line_logs/, (args) => {
      const rows = rowsFor(args[0], args[1]).logs;
      return { rows, rowCount: rows.length };
    }],
    [/FROM workspaces WHERE id=\$1/, (args) => {
      const fixture = byWorkspace.get(args[0]);
      return { rows: fixture ? [{ cycle_minutes: fixture.cycleMinutes }] : [], rowCount: fixture ? 1 : 0 };
    }],
    [/FROM server_authority/, () => ({ rows: [{ generation: 3 }], rowCount: 1 })],
  ];

  const client = {
    released: false,
    async query(text, args = []) {
      const sql = String(text).replace(/\s+/g, ' ').trim();
      queries.push({ sql, args });
      for (const [pattern, handler] of handlers) {
        if (pattern.test(sql)) return handler(args);
      }
      throw new Error(`unexpected SQL in fake server pool: ${sql}`);
    },
    release() { this.released = true; },
  };
  const pool = { connect: async () => client, queries };
  return { pool, client, queries };
}

// ИНВАРИАНТ 1: КАЖДЫЙ запрос к таблице, у которой есть рабочее пространство,
// обязан нести эту границу — и текстом SQL, и значением привязки. Проверяется
// только ресурсный запрос: служебные (`BEGIN`/`COMMIT`, проверки схемы по
// information_schema/to_regclass) рабочего пространства не касаются и в
// проверку не попадают — иначе утверждение превратилось бы в бессмысленное
// «у любого запроса первый аргумент равен workspaceId».
//
// Привязка ищется по имени, а не по номеру: у страницы списка привязки
// `[workspaceId, states[], limit+1]`, у keyset-страницы добавляются курсор и
// смена, у снимка — `[workspaceId, shiftId]`. Номер позиции здесь был бы
// хрупким; имя параметра в SQL — это и есть контракт.
const WORKSPACE_TABLES = /\b(shifts|shift_members|shift_join_requests|shift_operation_receipts|shift_member_rights|line_trucks|line_truck_statuses|line_logs|user_presence|workspaces)\b/;
const NOT_A_RESOURCE_QUERY = /information_schema|to_regclass|^(BEGIN|COMMIT|ROLLBACK)\b/;

function resourceQueries(queries) {
  return queries.filter(item => !NOT_A_RESOURCE_QUERY.test(item.sql) && WORKSPACE_TABLES.test(item.sql));
}

function assertWorkspaceScoped(queries, workspaceId) {
  const scoped = resourceQueries(queries);
  assert.ok(scoped.length > 0, 'чтение обязано обращаться к таблицам с рабочим пространством');
  for (const item of scoped) {
    // `workspaces` адресуется по первичному ключу `id`, остальные — по
    // `workspace_id`; в обоих случаях это первая привязка запроса.
    assert.ok(
      /workspace_id\s*=\s*\$1|\b(?:id|p\.workspace_id)\s*=\s*\$1/.test(item.sql),
      `запрос без границы рабочего пространства: ${item.sql}`,
    );
    assert.equal(item.args[0], workspaceId, `чужое рабочее пространство в привязке: ${item.sql}`);
  }
  return scoped;
}

// ИНВАРИАНТ 2: там, где читаются данные смены (статусы, логи), границей служит
// и `shift_id=$2`. Проверяется на каждом таком запросе, а не по факту наличия.
function assertShiftScoped(queries, shiftId) {
  const shiftQueries = queries.filter(item => /FROM (line_truck_statuses|line_logs)\b/.test(item.sql));
  for (const item of shiftQueries) {
    assert.ok(/shift_id=\$2/.test(item.sql), `запрос без границы смены: ${item.sql}`);
    assert.equal(item.args[1], shiftId, `чужая смена в привязке: ${item.sql}`);
  }
  return shiftQueries;
}

function idsOf(rows, key) {
  return new Set(rows.map(row => row[key]));
}

test('снимок линии 30×20: SQL-запросы, привязки и байты на подставном пуле', async t => {
  const { pool, client, queries } = fakeServerPool();
  const snapshot = await readLineSnapshot(pool, UID_ADMIN, WS);
  const bytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');

  assert.equal(client.released, true, 'соединение обязано вернуться в пул');
  assert.equal(snapshot.shift.id, SHIFT);
  assert.equal(snapshot.trucks.length, SYNTHETIC_TRUCKS);
  assert.equal(snapshot.statuses.length, SYNTHETIC_TRUCKS);
  assert.equal(snapshot.logs.length, SYNTHETIC_TRUCKS * SYNTHETIC_TRIPS);
  // Ни одной строки чужого рабочего пространства или смены в ответе.
  assert.equal(idsOf(snapshot.trucks, 'id').has('truck_other'), false);
  assert.equal(snapshot.statuses.every(row => row.shiftId === SHIFT), true);
  assert.equal(snapshot.logs.every(row => row.shiftId === SHIFT), true);

  assertWorkspaceScoped(queries, WS);
  assertShiftScoped(queries, SHIFT);

  // ИЗМЕРЕНО на этом стенде: BEGIN, профиль, смены, restored-смены, машины,
  // статусы, логи, цикл, проверка колонок хозяина, хозяин, COMMIT.
  t.diagnostic(`readLineSnapshot 30x20: ${queries.length} SQL, ${bytes} байт снимка`);
  assert.equal(queries.length, 11, 'число SQL-запросов на снимок линии изменилось');
  assert.equal(queries.filter(item => item.sql === 'COMMIT').length, 1);
  assert.equal(queries.filter(item => item.sql.startsWith('ROLLBACK')).length, 0);

  // Байтовый бюджет: снимок v1 всегда полный (у /api/v1 нет ETag/304).
  assert.ok(bytes > 150_000, `снимок подозрительно мал: ${bytes}`);
  assert.ok(bytes <= 450_000, `снимок 30×20 превысил бюджет: ${bytes} байт`);
});

test('снимок линии не смешивает рабочие пространства и смены', async t => {
  const { pool, queries } = fakeServerPool();
  const foreign = await readLineSnapshot(pool, OTHER_UID, OTHER_WS);
  assert.equal(foreign.shift.id, OTHER_SHIFT);
  assert.equal(foreign.trucks.length, SYNTHETIC_TRUCKS);
  // Привязки второго чтения — своё рабочее пространство, а не первое.
  assertWorkspaceScoped(queries, OTHER_WS);
  assertShiftScoped(queries, OTHER_SHIFT);
  const synthetic = await readLineSnapshot(pool, UID_ADMIN, WS);
  assert.equal(synthetic.shift.id, SHIFT);
  assert.notEqual(synthetic.shift.id, foreign.shift.id);
  assert.notEqual(synthetic.shift.objectName, foreign.shift.objectName);
  t.diagnostic(`два рабочих пространства: ${queries.length} SQL на два снимка`);
});

test('список смен: число запросов, привязки и разделение пользователей', async t => {
  const { pool, client, queries } = fakeServerPool({ role: 'foreman', uid: UID_FOREMAN });
  const page = await listVisibleShifts(pool, { uid: UID_FOREMAN, role: 'foreman' }, { workspaceId: WS });
  assert.equal(client.released, true);
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].shiftId, SHIFT);
  assert.equal(page.nextCursor, null);

  assertWorkspaceScoped(queries, WS);
  // Список не читает данные смены (статусы/логи): это отдельный снимок.
  assert.equal(queries.some(item => /FROM (line_truck_statuses|line_logs)\b/.test(item.sql)), false);

  // Участие и заявки фильтруются по uid зрителя, чужой uid не попадает вовсе.
  const uidQueries = queries.filter(item => item.args.includes(UID_FOREMAN));
  assert.ok(uidQueries.length >= 2, 'участие и заявки обязаны фильтроваться по uid зрителя');
  assert.equal(queries.some(item => item.args.includes(OTHER_UID)), false,
    'чужой uid не должен попадать в запросы списка');

  t.diagnostic(`listVisibleShifts: ${queries.length} SQL, ${Buffer.byteLength(JSON.stringify(page))} байт страницы`);
  // ИЗМЕРЕНО: BEGIN, проверка колонок хозяина, страница, проверка квитанций,
  // проверка таблицы заявок, заявки, участие, COMMIT.
  assert.equal(queries.length, 9, 'число SQL-запросов на страницу списка изменилось');
});

test('снимок смены 30×20: SQL-запросы, байты и чужая смена не видна', async t => {
  const { pool, client, queries } = fakeServerPool();
  const snapshot = await readShiftSnapshot(pool, { uid: UID_ADMIN, role: 'admin' }, { workspaceId: WS, shiftId: SHIFT });
  const bytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');

  assert.equal(client.released, true);
  assert.equal(snapshot.shiftId, SHIFT);
  assert.equal(snapshot.workspaceId, WS);
  assert.equal(snapshot.statuses.length, SYNTHETIC_TRUCKS);
  assert.equal(snapshot.logs.length, SYNTHETIC_TRUCKS * SYNTHETIC_TRIPS);
  assert.equal(snapshot.statuses.every(row => row.shiftId === SHIFT && row.workspaceId === WS), true);
  assert.equal(snapshot.logs.every(row => row.shiftId === SHIFT && row.workspaceId === WS), true);
  assert.equal(snapshot.detachedOpenTrips.length, 0);

  assertWorkspaceScoped(queries, WS);
  assertShiftScoped(queries, SHIFT);
  t.diagnostic(`readShiftSnapshot(admin) 30x20: ${queries.length} SQL, ${bytes} байт снимка`);
  assert.equal(queries.length, 11, 'число SQL-запросов на снимок смены изменилось');
  assert.ok(bytes > 150_000, `снимок смены подозрительно мал: ${bytes}`);
  assert.ok(bytes <= 450_000, `снимок смены 30×20 превысил бюджет: ${bytes} байт`);

  // Смена другого рабочего пространства: тот же стенд, другой владелец данных.
  const foreign = await readShiftSnapshot(pool, { uid: UID_ADMIN, role: 'admin' }, { workspaceId: OTHER_WS, shiftId: OTHER_SHIFT });
  assert.equal(foreign.shiftId, OTHER_SHIFT);
  assert.equal(foreign.workspaceId, OTHER_WS);
  assert.notEqual(foreign.shift.objectName, snapshot.shift.objectName);

  // Невидимая смена: строки нет — 404, существование не раскрывается.
  await assert.rejects(
    readShiftSnapshot(pool, { uid: UID_ADMIN, role: 'admin' }, { workspaceId: WS, shiftId: 'shift_missing' }),
    { status: 404 },
  );
});

// Транспортный контракт резервного опроса v2: тик — это ОДНА страница списка
// и снимки целей, и всё это одним и тем же участником в одном и том же
// рабочем пространстве и смене. Складывать v1-снимок администратора со
// v2-списком прораба нельзя: это разные ответы разных маршрутов, и «тик» из
// них не собирается. Поэтому v1-снимок измеряется отдельным тестом выше, а
// здесь тик строится строго из v2-вызовов одного участника.
//
// Минутные числа — РАСЧЁТНЫЕ: тик × (60000 / интервал). Одна цель (активная
// смена) и две цели (активная + смена с неподтверждёнными квитанциями) — это
// разные величины, и они названы отдельно.
test('тик резервного опроса v2: список и снимок одного участника', async t => {
  const { pool, queries } = fakeServerPool({ role: 'foreman', uid: UID_FOREMAN });
  const actor = { uid: UID_FOREMAN, role: 'foreman' };

  // Один и тот же участник, одно рабочее пространство, одна смена.
  const page = await listVisibleShifts(pool, actor, { workspaceId: WS });
  const snapshot = await readShiftSnapshot(pool, actor, { workspaceId: WS, shiftId: SHIFT });

  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].shiftId, SHIFT, 'список того же участника ведёт в ту же смену');
  assert.equal(snapshot.shiftId, SHIFT, 'снимок того же участника — та же смена');
  assert.equal(snapshot.workspaceId, WS, 'и то же рабочее пространство');

  // Ни один запрос тика не уходит в чужое пространство или чужую смену.
  assertWorkspaceScoped(queries, WS);
  assertShiftScoped(queries, SHIFT);

  // Независимый эталон байтов: строки ответа пересобраны из фикстуры по
  // описанному контракту (payload + границы + идентификаторы), а не взяты из
  // результата функции. Совпадение по структуре и по размеру означает, что
  // снимок не добавляет и не теряет ничего сверх контракта.
  const expectedStatuses = SYNTHETIC.statuses.map(row => ({
    ...row.payload,
    workspaceId: WS,
    shiftId: SHIFT,
    id: row.truck_id,
    truckId: row.truck_id,
    statusRevision: row.status_revision,
    cycleRevision: row.cycle_revision,
    ttnRevision: row.ttn_revision,
  }));
  const expectedLogs = SYNTHETIC.logs.map(row => ({
    ...row.payload,
    workspaceId: WS,
    shiftId: SHIFT,
    id: row.log_id,
    logId: row.log_id,
    truckId: row.truck_id,
  }));
  assert.deepEqual(snapshot.statuses, expectedStatuses, 'статусы снимка совпадают с эталоном из фикстуры');
  assert.deepEqual(snapshot.logs, expectedLogs, 'журнал снимка совпадает с эталоном из фикстуры');
  const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
  assert.equal(bytes(snapshot.statuses), bytes(expectedStatuses), 'статусы: байт в байт с эталоном');
  assert.equal(bytes(snapshot.logs), bytes(expectedLogs), 'журнал: байт в байт с эталоном');

  const listBytes = bytes(page);
  const snapshotBytes = bytes(snapshot);
  const tickBytes = listBytes + snapshotBytes;

  // РАСЧЁТ на минуту: 4 с — резервный темп без потока, 60 с — страховочный при
  // живом потоке. Числа ниже — произведение измеренного тика на число тиков.
  const perMinute = (intervalMs, targets) => ({
    ticks: 60_000 / intervalMs,
    requests: (1 + targets) * (60_000 / intervalMs),
    bytes: (listBytes + snapshotBytes * targets) * (60_000 / intervalMs),
  });
  const oneTargetFallback = perMinute(4_000, 1);
  const twoTargetsFallback = perMinute(4_000, 2);
  const oneTargetGuarded = perMinute(60_000, 1);

  t.diagnostic(`тик v2 (прораб, ${WS}/${SHIFT}): ${queries.length} SQL, `
    + `${tickBytes} Б = список ${listBytes} + снимок ${snapshotBytes}`);
  t.diagnostic(`расчёт на минуту: 1 цель 4 с — ${oneTargetFallback.requests} запросов, `
    + `${Math.round(oneTargetFallback.bytes / 1024)} КиБ; 2 цели 4 с — ${twoTargetsFallback.requests} запросов, `
    + `${Math.round(twoTargetsFallback.bytes / 1024)} КиБ; 1 цель 60 с — ${oneTargetGuarded.requests} запроса, `
    + `${Math.round(oneTargetGuarded.bytes / 1024)} КиБ`);

  // Измеренное число SQL: страница списка участника и его снимок.
  assert.equal(queries.filter(item => /SELECT s\.shift_id, s\.object_id/.test(item.sql)).length, 1,
    'в тике ровно одна страница списка');
  assert.equal(queries.filter(item => /FROM line_logs\b/.test(item.sql)).length, 1,
    'в тике ровно один снимок смены (один запрос журнала)');

  // Одна цель: список + снимок.
  assert.equal(oneTargetFallback.ticks, 15, '4 с — это 15 тиков в минуту');
  assert.equal(oneTargetFallback.requests, 30, '1 цель 4 с — 30 расчётных запросов/мин');
  assert.equal(twoTargetsFallback.requests, 45, '2 цели 4 с — 45 расчётных запросов/мин');
  assert.equal(oneTargetGuarded.requests, 2, '1 цель 60 с — 2 расчётных запроса/мин');
  // Вторая цель добавляет ровно один снимок, а не второй список.
  assert.equal(twoTargetsFallback.bytes - oneTargetFallback.bytes, snapshotBytes * 15,
    'вторая цель добавляет только снимок');
  // Точный расчётный объём минуты: тик × 15. Числа зафиксированы, чтобы
  // «примерно 4,5 МиБ» не подменяло факт.
  assert.equal(oneTargetFallback.bytes, (listBytes + snapshotBytes) * 15,
    '1 цель 4 с — расчётный объём минуты');
  assert.equal(twoTargetsFallback.bytes, (listBytes + snapshotBytes * 2) * 15,
    '2 цели 4 с — расчётный объём минуты');
  assert.equal(twoTargetsFallback.bytes > oneTargetFallback.bytes, true,
    'две цели дороже одной — величины не перепутаны');
  // Одна цель при 4 с: ~4,9 МиБ/мин (342 638 Б × 15 = 5 139 570 Б), а не 4,5 —
  // прежняя оценка preflight считалась по снимку 304 КиБ из v1.
  assert.equal(Math.round(oneTargetFallback.bytes / 1048576 * 100) / 100, 4.9,
    '1 цель 4 с — 4,9 МиБ/мин расчётно');
  assert.equal(Math.round(twoTargetsFallback.bytes / 1048576 * 100) / 100, 9.8,
    '2 цели 4 с — 9,8 МиБ/мин расчётно');
});

test('снимок смены участником: запросы участия привязаны к своему uid и смене', async t => {
  const { pool, queries } = fakeServerPool({ role: 'foreman', uid: UID_FOREMAN });
  const snapshot = await readShiftSnapshot(pool, { uid: UID_FOREMAN, role: 'foreman' }, { workspaceId: WS, shiftId: SHIFT });
  assert.equal(snapshot.shiftId, SHIFT);
  assert.equal(snapshot.logs.length, SYNTHETIC_TRUCKS * SYNTHETIC_TRIPS);
  assertWorkspaceScoped(queries, WS);
  assertShiftScoped(queries, SHIFT);

  const membership = queries.find(item => /FROM shift_members\s+WHERE workspace_id=\$1 AND shift_id=\$2 AND uid=\$3/.test(item.sql));
  assert.ok(membership, 'путь прав обязан спросить участие');
  assert.deepEqual(membership.args, [WS, SHIFT, UID_FOREMAN]);
  t.diagnostic(`readShiftSnapshot(участник): ${queries.length} SQL`);

  // Участник без строки участия получает отказ, а не чужой снимок.
  const stranger = fakeServerPool({ role: 'foreman', uid: 'uid_stranger' });
  await assert.rejects(
    readShiftSnapshot(stranger.pool, { uid: 'uid_stranger', role: 'foreman' }, { workspaceId: WS, shiftId: SHIFT }),
    { status: 404 },
  );
});
