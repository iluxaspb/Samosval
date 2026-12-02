import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PRESENCE_HEARTBEAT_INTERVAL_MS,
  PRESENCE_ONLINE_WINDOW_MS,
  buildPresenceOverview,
  isPresenceOnline,
  presenceVisibility,
  shouldWritePresence,
} from '../src/presence-rules.mjs';
import {heartbeat, readPresenceOverview} from '../src/presence-v2.mjs';

// Правила экрана «Кто сейчас онлайн» (этап 2, 30.11.2026). Здесь только чистые
// функции, поэтому файл не требует базы: он фиксирует окно «онлайн», троттлинг
// отметки и то, кому какие строки вообще разрешено видеть.

const NOW = Date.parse('2026-12-01T09:00:00.000Z');

test('онлайн — не старше двух минут, будущая отметка считается свежей', () => {
  assert.equal(PRESENCE_ONLINE_WINDOW_MS, 120_000);
  assert.equal(isPresenceOnline(null, NOW), false);
  assert.equal(isPresenceOnline(undefined, NOW), false);
  assert.equal(isPresenceOnline(NOW - 119_999, NOW), true);
  // Ровно две минуты — уже «был», а не «онлайн».
  assert.equal(isPresenceOnline(NOW - 120_000, NOW), false);
  assert.equal(isPresenceOnline(NOW - 120_001, NOW), false);
  // Часы устройства убежали вперёд — человек точно не «ушёл».
  assert.equal(isPresenceOnline(NOW + 5_000, NOW), true);
  // Строка из базы приходит датой, число — тоже допустимо.
  assert.equal(isPresenceOnline(new Date(NOW - 1_000), NOW), true);
  assert.equal(isPresenceOnline('2026-12-01T08:59:00.000Z', NOW), true);
  assert.equal(isPresenceOnline('не дата', NOW), false);
});

test('отметка пишется не чаще одного раза в 30 секунд', () => {
  assert.equal(PRESENCE_HEARTBEAT_INTERVAL_MS, 30_000);
  assert.equal(shouldWritePresence(null, NOW), true);
  assert.equal(shouldWritePresence(undefined, NOW), true);
  assert.equal(shouldWritePresence(NOW - 29_999, NOW), false);
  // Ровно 30 секунд — уже можно писать (то же условие стоит в SQL).
  assert.equal(shouldWritePresence(NOW - 30_000, NOW), true);
  assert.equal(shouldWritePresence(NOW - 30_001, NOW), true);
  assert.equal(shouldWritePresence(new Date(NOW - 31_000), NOW), true);
});

test('видимость: администратор — всё, старший прораб — без наблюдателя, остальные — только свои смены', () => {
  assert.deepEqual(presenceVisibility('admin'), { allShifts: true, includeViewer: true, showOutside: true });
  assert.deepEqual(presenceVisibility('senior_foreman'), { allShifts: true, includeViewer: false, showOutside: true });
  for (const role of ['foreman', 'master', 'lopater', 'viewer', undefined]) {
    assert.deepEqual(presenceVisibility(role), { allShifts: false, includeViewer: false, showOutside: false });
  }
});

const shifts = [
  { shiftId: 's_day', objectName: 'Сетевая', shiftKind: 'day', workDate: '2026-12-01', ownerName: 'Пётр' },
  { shiftId: 's_night', objectName: 'Сетевая', shiftKind: 'night', workDate: '2026-12-01', ownerName: 'Иван' },
];
const members = [
  { shiftId: 's_day', uid: 'u_foreman', name: 'Борис', role: 'foreman', status: 'active' },
  { shiftId: 's_day', uid: 'u_master', name: 'Анна', role: 'master', status: 'active' },
  { shiftId: 's_day', uid: 'u_viewer', name: 'Виктор', role: 'viewer', status: 'active' },
  { shiftId: 's_day', uid: 'u_off', name: 'Отключённый', role: 'foreman', status: 'disabled' },
  { shiftId: 's_night', uid: 'u_lopater', name: 'Глеб', role: 'lopater', status: 'active' },
];
const presence = [
  { uid: 'u_foreman', lastSeenAt: NOW - 10_000 },
  { uid: 'u_master', lastSeenAt: NOW - 200_000 },
  { uid: 'u_viewer', lastSeenAt: NOW - 5_000 },
  { uid: 'u_off', lastSeenAt: NOW - 1_000 },
  { uid: 'u_lopater', lastSeenAt: NOW - 60_000 },
  { uid: 'o_oleg', lastSeenAt: NOW - 30_000 },
  { uid: 'o_stale', lastSeenAt: NOW - 300_000 },
  { uid: 'o_viewer', lastSeenAt: NOW - 2_000 },
  { uid: 'o_disabled', lastSeenAt: NOW - 2_000 },
];
const outside = [
  { uid: 'o_oleg', name: 'Олег', role: 'foreman', status: 'active' },
  { uid: 'o_stale', name: 'Семён', role: 'foreman', status: 'active' },
  { uid: 'o_viewer', name: 'Василий', role: 'viewer', status: 'active' },
  { uid: 'o_disabled', name: 'Заблокированный', role: 'foreman', status: 'disabled' },
  { uid: 'o_never', name: 'Ни разу', role: 'foreman', status: 'active' },
];

test('администратор видит все смены, наблюдателя и «вне смены»', () => {
  const result = buildPresenceOverview({ actorRole: 'admin', now: NOW, shifts, members, presence, outside });
  assert.deepEqual(Object.keys(result).sort(), ['format', 'outside', 'readAt', 'shifts', 'version']);
  assert.equal(result.format, 'samosval-presence-overview');
  assert.equal(result.version, 1);
  assert.equal(result.readAt, NOW);
  assert.equal(result.shifts.length, 2);

  const day = result.shifts.find(item => item.shiftId === 's_day');
  assert.deepEqual(day.members.map(member => member.uid).sort(), ['u_foreman', 'u_master', 'u_viewer']);
  // Отключённый участник не попадает, даже если у него есть отметка.
  assert.equal(day.members.some(member => member.uid === 'u_off'), false);
  assert.equal(day.online, 2);
  assert.equal(day.shiftKind, 'day');
  assert.equal(day.workDate, '2026-12-01');
  assert.equal(day.ownerName, 'Пётр');
  const viewer = day.members.find(member => member.uid === 'u_viewer');
  assert.equal(viewer.online, true);
  assert.equal(viewer.lastSeenAt, NOW - 5_000);
  const master = day.members.find(member => member.uid === 'u_master');
  assert.equal(master.online, false);
  assert.equal(master.lastSeenAt, NOW - 200_000);

  assert.deepEqual(result.outside.map(row => row.uid).sort(), ['o_oleg', 'o_stale', 'o_viewer']);
  // Человек без отметки не появляется: время последнего входа неизвестно.
  assert.equal(result.outside.some(row => row.uid === 'o_never'), false);
  assert.equal(result.outside.some(row => row.uid === 'o_disabled'), false);
  assert.equal(result.outside.find(row => row.uid === 'o_oleg').online, true);
  // Старая отметка — «был в …»: человек в списке, но не онлайн.
  assert.equal(result.outside.find(row => row.uid === 'o_stale').online, false);
});

// Жалоба №6 (02.12.2026): администратор — участник дневной смены и хозяин
// ночной. Сервер обязан показать его в каждой своей смене: состав смен — факт.
// В каждой смене он один онлайн; строк в ответе две, а человек один — общее
// число людей считает клиент по uid (`uniqueOnlineCount`). Тест закрепляет,
// что сервер человека не прячет и второго не выдумывает.
test('один человек в двух сменах: сервер показывает его в каждой, по одному онлайн', () => {
  const twoShiftMembers = [
    { shiftId: 's_day', uid: 'u_admin', name: 'Илья', role: 'admin', status: 'active' },
    { shiftId: 's_night', uid: 'u_admin', name: 'Илья', role: 'admin', status: 'active' },
  ];
  const result = buildPresenceOverview({
    actorRole: 'admin', now: NOW, shifts, members: twoShiftMembers,
    presence: [{ uid: 'u_admin', lastSeenAt: NOW - 5_000 }], outside: [],
  });
  assert.deepEqual(result.shifts.map(item => item.online), [1, 1]);
  assert.deepEqual(result.shifts.map(item => item.members.map(member => member.uid)),
    [['u_admin'], ['u_admin']]);
  const onlineUids = new Set(result.shifts
    .flatMap(item => item.members)
    .filter(member => member.online)
    .map(member => member.uid));
  assert.equal(onlineUids.size, 1, 'людей в сети один, хотя строк две');
});

test('старший прораб видит все смены, но ни одной строки наблюдателя', () => {
  const result = buildPresenceOverview({ actorRole: 'senior_foreman', now: NOW, shifts, members, presence, outside });
  assert.equal(result.shifts.length, 2);
  const allMembers = result.shifts.flatMap(item => item.members);
  assert.equal(allMembers.some(member => member.uid === 'u_viewer'), false);
  assert.equal(allMembers.some(member => member.role === 'viewer'), false);
  assert.equal(result.shifts.find(item => item.shiftId === 's_day').online, 1);
  // «Вне смены» есть, но наблюдателя в нём нет.
  assert.deepEqual(result.outside.map(row => row.uid), ['o_oleg', 'o_stale']);
});

test('обычный участник и сам наблюдатель видят только свои смены и без наблюдателя', () => {
  // SQL отдаёт остальным только смены, где человек участник; правило не
  // расширяет этот список и не показывает «вне смены».
  for (const actorRole of ['foreman', 'master', 'lopater', 'viewer']) {
    const result = buildPresenceOverview({
      actorRole, now: NOW,
      shifts: shifts.filter(item => item.shiftId === 's_night'),
      members: members.filter(item => item.shiftId === 's_night'),
      presence, outside,
    });
    assert.equal(result.shifts.length, 1, `смены для роли ${actorRole}`);
    assert.deepEqual(result.outside, [], `«вне смены» для роли ${actorRole}`);
    assert.deepEqual(result.shifts[0].members.map(member => member.uid), ['u_lopater']);
  }
});

test('наблюдатель не виден даже самому наблюдателю в списке смены', () => {
  const result = buildPresenceOverview({
    actorRole: 'viewer', now: NOW,
    shifts: [shifts[0]], members: members.filter(item => item.shiftId === 's_day'),
    presence, outside,
  });
  assert.deepEqual(result.shifts[0].members.map(member => member.uid).sort(), ['u_foreman', 'u_master']);
});

test('порядок: смены с онлайном вперёд, внутри смены онлайн сверху и по имени', () => {
  const result = buildPresenceOverview({ actorRole: 'admin', now: NOW, shifts, members, presence, outside });
  // День: двое онлайн (2), ночь: один онлайн (1) — день первым.
  assert.deepEqual(result.shifts.map(item => item.shiftId), ['s_day', 's_night']);
  // Внутри дня: онлайн Борис, потом онлайн Виктор (по имени: Б < В), затем Анна.
  assert.deepEqual(
    result.shifts[0].members.map(member => member.name),
    ['Борис', 'Виктор', 'Анна'],
  );

  // Если онлайн нигде нет, порядок стабильный: дата, объект, номер смены.
  const offline = buildPresenceOverview({
    actorRole: 'admin', now: NOW, shifts, members,
    presence: [], outside: [],
  });
  assert.deepEqual(offline.shifts.map(item => item.shiftId), ['s_day', 's_night']);
  assert.equal(offline.shifts.every(item => item.online === 0), true);
});

test('без миграции 036 отметка честно отказывает, а обзор показывает пусто', async () => {
  // Миграция ещё не применена: писать некуда. Отметка — это запись, поэтому
  // честный 503 лучше молчаливого «ok»; обзор — чтение, он просто пустой.
  const client = {
    released: false,
    async query(sql) {
      if (sql.includes('to_regclass')) return {rows: [{present: false}]};
      return {rows: []};
    },
    release() { this.released = true; },
  };
  const pool = {connect: async () => client};

  const error = await heartbeat(pool, {uid: 'u1', role: 'foreman'}, {workspaceId: 'main_workspace', now: NOW})
    .then(() => null, reason => reason);
  assert.ok(error, 'отметка без таблицы должна падать');
  assert.equal(error.name, 'V2Error');
  assert.equal(error.code, 'maintenance');
  assert.equal(error.status, 503);
  assert.equal(client.released, true);

  const overview = await readPresenceOverview(pool, {uid: 'u1', role: 'foreman'}, {workspaceId: 'main_workspace', now: NOW});
  assert.deepEqual(overview.shifts, []);
  assert.deepEqual(overview.outside, []);
  assert.equal(overview.readAt, NOW);
});

test('пустые и битые входы не ломают ответ', () => {
  const empty = buildPresenceOverview({ actorRole: 'admin', now: NOW });
  assert.deepEqual(empty.shifts, []);
  assert.deepEqual(empty.outside, []);
  const broken = buildPresenceOverview({
    actorRole: 'admin', now: NOW,
    shifts: [null, { shiftId: '' }, { shiftId: 'ok' }],
    members: [null, { shiftId: 'unknown', uid: 'u' }, { shiftId: 'ok', uid: '', role: 'foreman' }],
    presence: [null, { uid: '' }],
    outside: [null, { uid: '' }],
  });
  assert.deepEqual(broken.shifts.map(item => item.shiftId), ['ok']);
  assert.deepEqual(broken.shifts[0].members, []);
  assert.deepEqual(broken.outside, []);
});
