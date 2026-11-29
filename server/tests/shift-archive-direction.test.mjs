import test from 'node:test';
import assert from 'node:assert/strict';
import {buildShiftArchive, materialImportKey, requireMaterialImport} from '../src/shift-archive.mjs';

const shift = {id:'shift', objectId:'site', objectName:'Объект', startDate:'30.10.2026', workShift:'day',
  startedAt:Date.parse('2026-10-30T08:00:00+03:00'), closingStartedAt:1000000, closingBy:'Админ'};
const trip = (id, destination, volume=24) => ({id, truckId:'truck', timestamp:100, shiftId:'shift', volume, destination});
const row = lineImports => ({data:{lineImports}});

test('archive keeps the trip destination and reads absence as "по умолчанию"', () => {
  const archive = buildShiftArchive(shift,
    [trip('a', {mode:'object', label:'Карьер'}), trip('b', {mode:'local'}), trip('c', undefined)], {}, 500);
  assert.deepEqual(archive.logs.map(l=>l.destination),
    [{mode:'object', label:'Карьер'}, {mode:'local'}, {mode:'default'}]);
  assert.equal(archive.totalVolume, 72);
});

test('archive keeps the trip material and reads absence as the default material', () => {
  const archive = buildShiftArchive(shift,
    [trip('a', {mode:'local'}, 24), {...trip('b', {mode:'local'}, 12), material:' Обочина '}], {}, 500);
  assert.deepEqual(archive.logs.map(l=>l.material), ['', 'Обочина']);
});

test('material import keys stay stable: the shift itself or the shift plus direction', () => {
  assert.equal(materialImportKey('shift', {mode:'default'}), 'shift');
  assert.equal(materialImportKey('shift', undefined), 'shift');
  assert.equal(materialImportKey('shift', {mode:'local'}), 'shift:local');
  assert.equal(materialImportKey('shift', {mode:'object', label:'Карьер'}), 'shift:object:Карьер');
});

test('several transfers of one shift are accepted when their volumes add up to the archive', () => {
  const archive = {totalTrips:3, totalVolume:60};
  // Старый единственный ключ смены продолжает работать.
  requireMaterialImport(shift, archive, row({shift:{volume:60, materialId:'m'}}));
  requireMaterialImport(shift, archive, row({
    shift:{volume:20, materialId:'m1'},
    'shift:local':{volume:24, materialId:'m2'},
    'shift:object:Карьер':{volume:16, materialId:'m3'},
  }));
});

test('a shortfall, an excess, a foreign shift and a missing material are refused', () => {
  const archive = {totalTrips:3, totalVolume:60};
  for (const lineImports of [
    {'shift:local':{volume:24, materialId:'m'}},
    {shift:{volume:36, materialId:'m'}, 'shift:local':{volume:36, materialId:'m'}},
    {shift:{volume:60, materialId:''}},
    {shift:{volume:60}},
    {'shift_other':{volume:60, materialId:'m'}},
    {'shift:local':{volume:'abc', materialId:'m'}},
    {},
  ]) assert.throws(() => requireMaterialImport(shift, archive, row(lineImports)), {code:'material-not-confirmed'});
  // Пустая смена закрывается без подтверждения материала.
  requireMaterialImport(shift, {totalTrips:0, totalVolume:0}, null);
});
