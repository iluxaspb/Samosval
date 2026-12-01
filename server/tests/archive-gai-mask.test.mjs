import test from 'node:test';
import assert from 'node:assert/strict';
import {stripGai} from '../src/archive-gai-mask.mjs';

// Чужая смена выглядит как смена без ГАИ (решение владельца 01.12.2026,
// пункт 8): листочек открывается пустым, без ошибок и плашек. Общая операция
// одна и та же для удаления листочка администратором и для чтения архива
// чужим хозяином смены — поэтому она проверяется отдельно, без базы.

test('stripGai removes GAI trips and GAI-only trucks', () => {
  const archive = {
    id: 'archive_1',
    logs: [
      {id: 'l1', truckId: 'gai', isGAI: true, volume: 0},
      {id: 'l2', truckId: 'mix', isGAI: true, volume: 0},
      {id: 'l3', truckId: 'mix', isGAI: false, volume: 12},
      {id: 'l4', truckId: 'plain', isGAI: false, volume: 7},
    ],
    activeLineIds: ['gai', 'mix', 'plain', 'empty'],
    ttnStatus: {gai: true, mix: 'pending', plain: true, empty: false},
    totalVolume: 19,
    totalTrips: 2,
  };
  const {payload, removed} = stripGai(archive);
  assert.equal(removed, 2);
  assert.deepEqual(payload.logs.map(log => log.id), ['l3', 'l4']);
  // Машина только с ГАИ уходит с линии; машина с обычными рейсами остаётся.
  assert.deepEqual(payload.activeLineIds, ['mix', 'plain', 'empty']);
  assert.deepEqual(payload.ttnStatus, {mix: 'pending', plain: true, empty: false});
  assert.equal(payload.totalVolume, 19);
  assert.equal(payload.totalTrips, 2);
  // Исходная запись не меняется: маска не должна портить архив в памяти.
  assert.equal(archive.logs.length, 4);
  assert.equal(archive.activeLineIds.length, 4);
});

test('stripGai is a no-op when the shift has no GAI trips', () => {
  const archive = {logs: [{id: 'l1', truckId: 'a', isGAI: false, volume: 5}], activeLineIds: ['a'], ttnStatus: {a: true}};
  const {payload, removed} = stripGai(archive);
  assert.equal(removed, 0);
  assert.equal(payload, archive, 'the same object is returned, the response shape does not change');
});

test('stripGai tolerates a missing or empty document', () => {
  assert.deepEqual(stripGai(null), {payload: null, removed: 0});
  const empty = {logs: [], activeLineIds: []};
  const {payload, removed} = stripGai(empty);
  assert.equal(removed, 0);
  assert.equal(payload, empty);
});
