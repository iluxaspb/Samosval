import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

// Модуль направления материала — обычный классический скрипт канала.
// Загружаем его в минимальное окружение без DOM: чистые функции обязаны
// работать, а браузерные обёртки — молча пропускаться.
const root = fileURLToPath(new URL('../..', import.meta.url));
// Каталог сборки берём из version.json (как server/tests/line-operation-types.test.mjs):
// после пересборки номер build меняется, и жёсткий путь проверял бы устаревшую копию.
const build = JSON.parse(readFileSync(path.join(root, 'version.json'), 'utf8')).build;
const source = readFileSync(path.join(root, 'working-test', 'build', build, 'direction-ui.js'), 'utf8');

function loadModule() {
  const fakeWindow = {};
  const module = {exports: {}};
  const factory = new Function('window', 'document', 'module', 'exports', source);
  factory(fakeWindow, undefined, module, module.exports);
  return {api: module.exports, window: fakeWindow};
}

const {api, window: fakeWindow} = loadModule();

const trucks = [
  {id: 't1', brand: 'МАЗ', number: 'в123ор77'},
  {id: 't2', brand: 'КАМАЗ', number: 'е456кх178'}
];
const logs = [
  {id: 'l1', truckId: 't1', timestamp: 1000, volume: 8, destination: {mode: 'default'}},
  {id: 'l2', truckId: 't1', timestamp: 2000, volume: 8, destination: {mode: 'local'}},
  {id: 'l3', truckId: 't1', timestamp: 3000, volume: 8, destination: {mode: 'object', label: 'Новгородский пр.'}},
  {id: 'l4', truckId: 't2', timestamp: 1500, volume: 8, destination: {mode: 'default'}},
  {id: 'l5', truckId: 't2', timestamp: 2500, volume: 8, destination: {mode: 'local'}}
];

test('модуль экспортирует функции и в window, и в module.exports', () => {
  assert.equal(typeof api.directionTotals, 'function');
  assert.equal(fakeWindow.directionTotals, api.directionTotals);
  assert.equal(typeof fakeWindow.directionForTruck, 'function');
});

test('directionLabel: как все / по месту / название объекта', () => {
  assert.equal(api.directionLabel(undefined), 'как все');
  assert.equal(api.directionLabel({mode: 'default'}), 'как все');
  assert.equal(api.directionLabel({mode: 'local'}), 'по месту');
  assert.equal(api.directionLabel({mode: 'object', label: 'Новгородский пр.'}), 'Новгородский пр.');
  assert.equal(api.directionLabel({mode: 'object', label: '   '}), 'другой объект');
});

test('directionTotals: три направления, верные объёмы и настоящие номера рейсов', () => {
  const totals = api.directionTotals(logs, trucks);
  assert.deepEqual(totals.map(group => group.key), ['default', 'local', 'object:Новгородский пр.']);
  assert.deepEqual(totals.map(group => group.volume), [16, 16, 8]);

  const byTruck = (group, id) => group.trips.find(trip => trip.truckId === id);
  const defaultGroup = totals[0];
  assert.equal(byTruck(defaultGroup, 't1').tripNo, 1);
  assert.equal(byTruck(defaultGroup, 't2').tripNo, 1);
  assert.equal(byTruck(totals[1], 't1').tripNo, 2);
  assert.equal(byTruck(totals[1], 't2').tripNo, 2);
  assert.equal(byTruck(totals[2], 't1').tripNo, 3);
  assert.equal(byTruck(totals[2], 't1').truckName, 'МАЗ в123ор77');
  assert.equal(byTruck(totals[2], 't1').volume, 8);
});

test('directionTotals: объекты идут по алфавиту после «по месту»', () => {
  const withObjects = logs.concat([
    {id: 'l6', truckId: 't2', timestamp: 4000, volume: 4, destination: {mode: 'object', label: 'Ямбург'}},
    {id: 'l7', truckId: 't2', timestamp: 5000, volume: 4, destination: {mode: 'object', label: 'Автово'}}
  ]);
  const keys = api.directionTotals(withObjects, trucks).map(group => group.key);
  assert.deepEqual(keys, ['default', 'local', 'object:Автово', 'object:Новгородский пр.', 'object:Ямбург']);
});

test('шапка листка: объём и число рейсов в одной строке, только непустые направления', () => {
  const totals = api.directionTotals(logs, trucks);
  const lines = api.directionHeaderLines(totals, 'Гранулят Пушкин');
  assert.deepEqual(lines, [
    'Гранулят Пушкин: 16 м³',
    'По месту: 16 м³',
    'Новгородский пр.: 8 м³'
  ]);
  const totalInfo = api.totalInfoHtml(40, 5);
  assert.equal(totalInfo, 'Общий объём: <b>40 м³</b> · 5 рейсов');
  const html = api.directionHeaderHtml(totals, 'Гранулят Пушкин');
  for (const line of lines) assert.ok(html.includes(line), 'в шапке нет строки ' + line);
  assert.ok(!html.includes('рейсов'), 'счётчик рейсов не должен дублироваться в разбивке');
  assert.ok(!html.includes('Автово'));
});

test('шапка без материала: подпись по умолчанию', () => {
  const totals = api.directionTotals(logs, trucks);
  const lines = api.directionHeaderLines(totals, '');
  assert.equal(lines[0], 'По умолчанию (объект смены): 16 м³');
});

test('матрица листка: уехавший рейс оставляет пустую клетку на своём месте', () => {
  const plan = api.directionMatrixPlan(logs, 't1');
  assert.equal(plan.tripsCount, 3);
  assert.equal(plan.defaultVolume, 8);
  assert.equal(plan.defaultTrips, 1);
  const slots = api.matrixCellSlots(plan, 8);
  assert.equal(slots.length, 8);
  assert.equal(slots[0].departed, false);
  assert.equal(slots[0].tripNo, 1);
  assert.equal(slots[1].departed, true, 'второй рейс «по месту» должен освободить клетку');
  assert.equal(slots[1].tripNo, 2);
  assert.equal(slots[2].departed, true);
  assert.equal(slots[2].tripNo, 3);
  assert.equal(slots[3].departed, false);
  assert.equal(slots[3].tripNo, null);
});

test('нижние группы: «По месту», затем объекты, без «как все»', () => {
  const totals = api.directionTotals(logs, trucks);
  const groups = api.directionGroups(totals);
  assert.deepEqual(groups.map(group => group.label), ['По месту', 'Новгородский пр.']);
  const local = groups[0];
  assert.equal(local.volume, 16);
  assert.equal(local.rows.length, 2);
  const kamaz = local.rows.find(row => row.truckId === 't2');
  assert.deepEqual(kamaz.tripNos, [2]);
  assert.equal(kamaz.volume, 8);
  const html = api.directionGroupsHtml(totals);
  assert.ok(html.includes('По месту'));
  assert.ok(html.includes('Новгородский пр.'));
  assert.ok(html.includes('рейсы 2'));
  assert.ok(!html.includes('как все'));
  assert.ok(!html.includes('Гранулят'));
});

test('старый API без поля destination работает как раньше', () => {
  const oldLogs = logs.map(log => ({id: log.id, truckId: log.truckId, timestamp: log.timestamp, volume: log.volume}));
  const totals = api.directionTotals(oldLogs, trucks);
  assert.equal(totals.length, 1);
  assert.equal(totals[0].key, 'default');
  assert.equal(totals[0].volume, 40);
  assert.equal(api.hasDirectionBreakdown(totals), false);
  assert.deepEqual(api.directionGroups(totals), []);
  assert.equal(api.directionGroupsHtml(totals), '');
  const plan = api.directionMatrixPlan(oldLogs, 't1');
  assert.equal(plan.defaultTrips, 3);
  assert.equal(plan.defaultVolume, 24);
});

test('directionForTruck читает план и разовое направление из статуса', () => {
  fakeWindow.state = {
    shift: {id: 's1'},
    logs: [],
    truckStatus: {
      t1: {direction: {mode: 'local', label: '', scope: 'following'}},
      t2: {direction: {mode: 'local', label: ''}, pendingDirection: {mode: 'object', label: 'Ямбург'}}
    }
  };
  assert.deepEqual(api.directionForTruck('t1'), {mode: 'local', label: ''});
  assert.deepEqual(api.directionForTruck('t2'), {mode: 'object', label: 'Ямбург'});
  assert.deepEqual(api.directionForTruck('unknown'), {mode: 'default', label: ''});
  assert.equal(api.directionScopeForTruck('t1'), 'following');
  fakeWindow.state = {};
});

test('разметка листка: шапка, пустая клетка уехавшего рейса и нижние группы', () => {
  const totals = api.directionTotals(logs, trucks);
  const header = '<div class="paper-header"><div class="paper-total-info">' + api.totalInfoHtml(40, 5) + '</div>'
    + api.directionHeaderHtml(totals, 'Гранулят Пушкин') + '</div>';
  const plan = api.directionMatrixPlan(logs, 't1');
  // Клетки строки самосвала: рейс 1 «как все», рейсы 2 и 3 уехали — пустые
  // клетки остаются на своих местах, чтобы номера рейсов не сдвинулись.
  const cells = api.matrixCellSlots(plan, 4).map(slot => {
    if (!slot.log || slot.departed) return '<td></td>';
    return '<td><div class="paper-trip-num">' + slot.tripNo + '</div></td>';
  }).join('');
  const sheet = header + '<table class="paper-table"><tbody><tr>' + cells + '</tr></tbody></table>'
    + api.directionGroupsHtml(totals);

  assert.match(sheet, /5 рейсов/);
  assert.match(sheet, /Гранулят Пушкин: 16 м³/);
  assert.match(sheet, /По месту: 16 м³/);
  assert.match(sheet, /Новгородский пр\.: 8 м³/);
  assert.match(sheet, /<td><div class="paper-trip-num">1<\/div><\/td><td><\/td><td><\/td>/);
  assert.match(sheet, /paper-direction-group/);
  assert.match(sheet, /рейсы 2/);
});
