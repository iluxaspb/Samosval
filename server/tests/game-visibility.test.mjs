import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hasHiddenViewers,
  hiddenViewerIdentities,
  isHiddenGameRecord,
  visibleGamePlayers,
  visibleGameRecords,
} from '../src/game-visibility.mjs';
import {gamesText, presentGames} from '../src/game-store.mjs';

// Наблюдатель инкогнито в играх (design 2026-12-01). Клиент считает рейтинг и
// кошелёк сам из записей сервера, поэтому проверяем именно серверный фильтр:
// строки наблюдателя не уходят никому, кроме администратора, а свою строку
// человек видит всегда (иначе его собственный кошелёк обнулится).

const hidden = hiddenViewerIdentities([
  { uid: 'u_viewer', email: 'viewer@example.test' },
  { uid: 'u_viewer2', email: 'VIEWER2@example.test' },
]);

const records = [
  { id: 'r1', eventType: 'game_arcade', userUid: 'u_player', userEmail: 'player@example.test', gameRound: 1 },
  { id: 'r2', eventType: 'game_arcade', userUid: 'u_viewer', userEmail: 'viewer@example.test', gameRound: 2 },
  { id: 'r3', eventType: 'history', userUid: 'u_viewer', userEmail: 'viewer@example.test', timestamp: 5 },
  { id: 'r4', eventType: 'game_penalty', targetEmail: 'VIEWER2@example.test', targetName: 'Второй' },
  { id: 'r5', eventType: 'game_coin_adjustment', targetUid: 'u_player', targetEmail: 'player@example.test' },
];

test('наблюдатели определяются по uid и почте без учёта регистра', () => {
  assert.deepEqual([...hidden.uids].sort(), ['u_viewer', 'u_viewer2']);
  assert.deepEqual([...hidden.emails].sort(), ['viewer2@example.test', 'viewer@example.test']);
  assert.equal(hasHiddenViewers(hidden), true);
  assert.equal(hasHiddenViewers(hiddenViewerIdentities([])), false);
  assert.equal(hasHiddenViewers(undefined), false);
});

test('строка наблюдателя скрывается, строка обычного человека — нет', () => {
  assert.equal(isHiddenGameRecord(records[0], hidden), false);
  assert.equal(isHiddenGameRecord(records[1], hidden), true);
  assert.equal(isHiddenGameRecord(records[2], hidden), true);
  assert.equal(isHiddenGameRecord(records[3], hidden), true);
  assert.equal(isHiddenGameRecord(records[4], hidden), false);
  // Свою строку человек видит всегда.
  assert.equal(isHiddenGameRecord(records[1], hidden, { uid: 'u_viewer' }), false);
  assert.equal(isHiddenGameRecord(records[2], hidden, { uid: 'u_viewer' }), false);
  assert.equal(isHiddenGameRecord(records[3], hidden, { email: 'viewer2@example.test' }), false);
  // Без наблюдателей фильтр ничего не делает.
  assert.equal(isHiddenGameRecord(records[1], hiddenViewerIdentities([])), false);
});

test('список записей: администратор видит всё, остальные — без чужих наблюдателей', () => {
  assert.deepEqual(visibleGameRecords(records, { hidden, admin: true }).map(r => r.id), ['r1', 'r2', 'r3', 'r4', 'r5']);
  assert.deepEqual(
    visibleGameRecords(records, { hidden, self: { uid: 'u_player', email: 'player@example.test' } }).map(r => r.id),
    ['r1', 'r5'],
  );
  // Наблюдатель видит свои строки, но не строки другого наблюдателя.
  assert.deepEqual(
    visibleGameRecords(records, { hidden, self: { uid: 'u_viewer', email: 'viewer@example.test' } }).map(r => r.id),
    ['r1', 'r2', 'r3', 'r5'],
  );
  assert.deepEqual(visibleGameRecords(records, {}).map(r => r.id), ['r1', 'r2', 'r3', 'r4', 'r5']);
});

test('карта игроков (рейтинг): чужие наблюдатели убраны, свой остаётся', () => {
  const players = {
    u_player: { net: 10 },
    u_viewer: { net: -5 },
    u_viewer2: { net: 0 },
  };
  assert.deepEqual(Object.keys(visibleGamePlayers(players, { hidden, admin: true })).sort(), ['u_player', 'u_viewer', 'u_viewer2']);
  assert.deepEqual(Object.keys(visibleGamePlayers(players, { hidden, self: { uid: 'u_player' } })).sort(), ['u_player']);
  assert.deepEqual(Object.keys(visibleGamePlayers(players, { hidden, self: { uid: 'u_viewer' } })).sort(), ['u_player', 'u_viewer']);
});

test('ответ readGames (presentGames) не отдаёт строки наблюдателя другим', () => {
  const data = {
    records, adjustments: [], head: { gameRound: 2, bank: 1000 },
    players: { u_player: { net: 10 }, u_viewer: { net: -5 } }, hidden,
  };
  const admin = presentGames(data, { uid: 'admin', role: 'admin' }, 'admin', 'ws');
  assert.equal(admin.records.length, 5);
  assert.equal(Object.hasOwn(admin.players, 'u_viewer'), true);

  const player = presentGames(data, { uid: 'u_player', role: 'lopater', email: 'player@example.test' }, 'u_player', 'ws');
  assert.deepEqual(player.records.map(r => r.id), ['r1', 'r5']);
  assert.deepEqual(Object.keys(player.players), ['u_player']);

  const viewer = presentGames(data, { uid: 'u_viewer', role: 'viewer', email: 'viewer@example.test' }, 'u_viewer', 'ws');
  assert.deepEqual(viewer.records.map(r => r.id), ['r1', 'r2', 'r3', 'r5']);
  assert.deepEqual(Object.keys(viewer.players).sort(), ['u_player', 'u_viewer']);
});

test('быстрый ответ gamesText: тот же фильтр, без повторной сериализации для остальных', () => {
  const data = {
    records, adjustments: [], head: { gameRound: 2, bank: 1000 },
    players: { u_player: { net: 10 }, u_viewer: { net: -5 } }, hidden,
  };
  const snapshot = {
    recordsText: JSON.stringify(records),
    publicRecordsText: JSON.stringify(visibleGameRecords(records, { hidden })),
    adjustments: [], head: data.head, players: data.players,
    publicPlayers: visibleGamePlayers(data.players, { hidden }),
    hidden, viewerTexts: new Map(),
  };
  const admin = JSON.parse(gamesText(snapshot, { uid: 'admin', role: 'admin' }, 'admin', 'ws'));
  assert.equal(admin.records.length, 5);

  const player = JSON.parse(gamesText(snapshot, { uid: 'u_player', role: 'lopater', email: 'player@example.test' }, 'u_player', 'ws'));
  assert.deepEqual(player.records.map(r => r.id), ['r1', 'r5']);
  assert.deepEqual(Object.keys(player.players), ['u_player']);

  const viewer = JSON.parse(gamesText(snapshot, { uid: 'u_viewer', role: 'viewer', email: 'viewer@example.test' }, 'u_viewer', 'ws'));
  assert.deepEqual(viewer.records.map(r => r.id), ['r1', 'r2', 'r3', 'r5']);
  assert.deepEqual(Object.keys(viewer.players).sort(), ['u_player', 'u_viewer']);
  // Свой текст собран один раз и переиспользуется.
  assert.equal(snapshot.viewerTexts.size, 1);
});
