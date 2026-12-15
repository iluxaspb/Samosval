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

// №41: очистка материала и разбор направления приходят из общего источника
// tabel-v2/material-rules.js. В странице он подключён тегом раньше модуля,
// поэтому в тесте кладём его в тот же fakeWindow до загрузки модуля.
const rulesSource = readFileSync(
  path.join(root, 'working-test', 'tabel-v2', 'material-rules.js'), 'utf8');

function loadRules(fakeWindow) {
  const module = {exports: {}};
  new Function('window', 'module', 'exports', rulesSource)(fakeWindow, module, module.exports);
  return module.exports;
}

function loadModule() {
  const fakeWindow = {};
  loadRules(fakeWindow);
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

test('directionLabel: по умолчанию / по месту / название объекта', () => {
  assert.equal(api.directionLabel(undefined), 'по умолчанию');
  assert.equal(api.directionLabel({mode: 'default'}), 'по умолчанию');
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
    'По умолчанию (Гранулят Пушкин): 16 м³',
    'По месту: 16 м³',
    'Новгородский пр.: 8 м³'
  ]);
  const totalInfo = api.totalInfoHtml(40, 5);
  assert.equal(totalInfo, 'Общий объём: <b>40 м³</b> · 5 рейсов');
  const html = api.directionHeaderHtml(totals, 'Гранулят Пушкин');
  assert.match(html, /paper-direction-line is-default"><span class="paper-dir-name">По умолчанию \(Гранулят Пушкин\)</, 'в шапке нет строки материала по умолчанию');
  assert.match(html, /paper-dir-vol">16 м³</, 'объём материала по умолчанию не напечатан');
  assert.match(html, /paper-dir-name" style="color:#b45309">По месту</);
  assert.match(html, /paper-dir-name" style="color:#1d4ed8">Новгородский пр\./);
  // Строка материала — не направление: у неё нет цветного квадратика.
  assert.equal((html.match(/paper-dir-swatch/g) || []).length, 2);
  assert.equal(api.directionColorMap(totals).local.accent, '#b45309');
  assert.equal(api.directionColorMap(totals)['object:Новгородский пр.'].accent, '#1d4ed8');
  assert.ok(html.includes('paper-dir-dots'), 'между названием и объёмом идёт точечная направляющая');
  assert.ok(!html.includes('рейсов'), 'счётчик рейсов не должен дублироваться в разбивке');
  assert.ok(!html.includes('Автово'));
});

test('шапка без материала: подпись по умолчанию', () => {
  const totals = api.directionTotals(logs, trucks);
  const lines = api.directionHeaderLines(totals, '');
  assert.equal(lines[0], 'По умолчанию: 16 м³');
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

test('нижние строки: «По месту», затем объекты, без «как все»', () => {
  const totals = api.directionTotals(logs, trucks);
  const rows = api.directionSectionRows(totals, logs);
  assert.deepEqual(rows.map(row => row.label), ['По месту', 'По месту', 'Новгородский пр.']);
  // Порядок как в верхней таблице: кто раньше погрузился, тот выше.
  assert.deepEqual(rows.map(row => row.truckName), ['МАЗ в123ор77', 'КАМАЗ е456кх178', 'МАЗ в123ор77']);
  const kamaz = rows.find(row => row.truckId === 't2');
  assert.equal(kamaz.volume, 8);
  assert.deepEqual(kamaz.trips.map(trip => trip.tripNo), [2]);
  assert.ok(kamaz.trips[0].log, 'нижняя строка печатает тот же рейс, что и сверху');
  // Госномер печатает ядро (renderRussianPlate): в браузере это та же пластина,
  // что и в верхней таблице. В тесте подставляем его заглушку.
  fakeWindow.renderRussianPlate = number => '<div class="ru-plate">' + number + '</div>';
  const html = api.directionSectionHtml(totals, 3, id => trucks.find(truck => truck.id === id), logs);
  delete fakeWindow.renderRussianPlate;
  assert.ok(html.includes('paper-dir-divider'), 'перед нижними строками идёт разделитель');
  assert.ok(html.includes('paper-dir-row'));
  assert.match(html, /paper-dir-label" style="[^"]*">По месту</);
  assert.match(html, /paper-dir-label" style="[^"]*">Новгородский пр\.</);
  // Плашка направления красится тем же цветом, что и строка в шапке.
  assert.match(html, /paper-dir-label" style="color:#92400e;background:#fef3c7;border-left:3px solid #b45309">По месту</);
  assert.match(html, /paper-dir-label" style="color:#1e3a8a;background:#dbeafe;border-left:3px solid #1d4ed8">Новгородский пр\.</);
  assert.ok(html.includes('paper-trip-num">2<'), 'в клетке стоит номер рейса, как сверху');
  assert.ok(html.includes('ru-plate'), 'госномер печатается пластиной, как сверху');
  assert.ok(!html.includes('как все'));
  assert.ok(!html.includes('Гранулят'));
});

test('цвета направлений: «по месту» первый, объекты — по порядку появления', () => {
  const totals = api.directionTotals(logs, trucks);
  const map = api.directionColorMap(totals);
  assert.equal(map.local, api.directionColors[0]);
  assert.equal(map['object:Новгородский пр.'], api.directionColors[1]);
  assert.equal(map.default, undefined, 'строка «как все» остаётся нейтральной');
  // Новое направление берёт следующий свободный цвет и не перекрашивает
  // то, что уже работает: «Новгородский пр.» остаётся синим.
  const withThird = totals.concat([{
    key: 'object:Автово', label: 'Автово', volume: 5,
    trips: [{truckId: 't1', tripNo: 9, volume: 5, log: {timestamp: 4000}}]
  }]);
  const three = api.directionColorMap(withThird);
  assert.equal(three['object:Новгородский пр.'].accent, map['object:Новгородский пр.'].accent);
  const used = ['local', 'object:Новгородский пр.', 'object:Автово'].map(key => three[key].accent);
  assert.equal(new Set(used).size, 3, 'цвета направлений не должны совпадать');
  // Цвет не зависит от порядка строк листка: считается по направлению.
  const reversed = api.directionColorMap(withThird.slice().reverse());
  assert.equal(reversed.local.accent, three.local.accent);
  assert.equal(reversed['object:Автово'].accent, three['object:Автово'].accent);
});

test('строка нижней части ставит рейс в свою колонку', () => {
  const totals = api.directionTotals(logs, trucks);
  const html = api.directionSectionHtml(totals, 4, id => trucks.find(truck => truck.id === id), logs);
  // Первая строка — разделитель на всю ширину, дальше строки машин.
  assert.match(html, /^<tr class="paper-dir-divider"><td colspan="6"><\/td><\/tr>/);
  const row = html.split('<tr class="paper-dir-row">')[1].split('</tr>')[0];
  const cells = row.split(/<td/).slice(1);
  // пустая клетка номера, самосвал, затем четыре колонки рейсов
  assert.equal(cells.length, 6);
  assert.match(cells[0], /^><\/td>$/);
  assert.match(cells[1], /truck-cell/);
  // У КАМАЗ второй рейс ушёл «по месту» — номер стоит ровно в своей колонке.
  assert.match(cells[2], /^><\/td>$/);
  assert.match(cells[3], /paper-trip-num">2</);
  assert.match(cells[4], /^><\/td>$/);
  assert.match(cells[5], /^><\/td>$/);
});

test('старый API без поля destination работает как раньше', () => {
  const oldLogs = logs.map(log => ({id: log.id, truckId: log.truckId, timestamp: log.timestamp, volume: log.volume}));
  const totals = api.directionTotals(oldLogs, trucks);
  assert.equal(totals.length, 1);
  assert.equal(totals[0].key, 'default');
  assert.equal(totals[0].volume, 40);
  assert.equal(api.hasDirectionBreakdown(totals), false);
  assert.deepEqual(api.directionSectionRows(totals), []);
  assert.equal(api.directionSectionHtml(totals, 3, () => null), '');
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
  assert.deepEqual(api.directionForTruck('t1'), {mode: 'local', label: '', material: ''});
  assert.deepEqual(api.directionForTruck('t2'), {mode: 'object', label: 'Ямбург', material: ''});
  assert.deepEqual(api.directionForTruck('unknown'), {mode: 'default', label: '', material: ''});
  assert.equal(api.directionScopeForTruck('t1'), 'following');
  fakeWindow.state = {};
});

test('разметка листка: шапка, пустая клетка уехавшего рейса и нижние строки', () => {
  const totals = api.directionTotals(logs, trucks);
  const header = '<div class="paper-header"><div class="paper-total-info">' + api.totalInfoHtml(40, 5) + '</div>'
    + api.directionHeaderHtml(totals, 'Гранулят Пушкин', logs) + '</div>';
  const plan = api.directionMatrixPlan(logs, 't1');
  // Клетки строки самосвала: рейс 1 «как все», рейсы 2 и 3 уехали — пустые
  // клетки остаются на своих местах, чтобы номера рейсов не сдвинулись.
  const cells = api.matrixCellSlots(plan, 4).map(slot => {
    if (!slot.log || slot.departed) return '<td></td>';
    return '<td><div class="paper-trip-num">' + slot.tripNo + '</div></td>';
  }).join('');
  const sheet = header + '<table class="paper-table"><tbody><tr>' + cells + '</tr>'
    + api.directionSectionHtml(totals, 4, id => trucks.find(truck => truck.id === id), logs) + '</tbody></table>';

  assert.match(sheet, /5 рейсов/);
  assert.match(sheet, /Гранулят Пушкин/);
  assert.match(sheet, /paper-dir-name" style="[^"]*">По месту</);
  assert.match(sheet, /paper-dir-name" style="[^"]*">Новгородский пр\.</);
  assert.match(sheet, /paper-dir-label" style="[^"]*">По месту</);
  assert.match(sheet, /<td><div class="paper-trip-num">1<\/div><\/td><td><\/td><td><\/td>/);
  assert.match(sheet, /paper-dir-divider/);
  assert.match(sheet, /paper-dir-row/);
});

// ===== Материал рейса =====
const materialLogs = [
  {id: 'm1', truckId: 't1', timestamp: 1000, volume: 10, destination: {mode: 'default'}},
  {id: 'm2', truckId: 't1', timestamp: 2000, volume: 10, destination: {mode: 'default'}, material: 'Обочина'},
  {id: 'm3', truckId: 't2', timestamp: 3000, volume: 6, destination: {mode: 'local'}, material: 'Песок'},
  {id: 'm4', truckId: 't2', timestamp: 4000, volume: 6, destination: {mode: 'local'}}
];

test('название материала: обрезка, схлопывание пробелов и предел длины', () => {
  assert.equal(api.normalizeMaterialName(undefined), '');
  assert.equal(api.normalizeMaterialName(null), '');
  assert.equal(api.normalizeMaterialName('   '), '');
  assert.equal(api.normalizeMaterialName('  Обочина   грунт '), 'Обочина грунт');
  assert.equal(api.normalizeMaterialName('x'.repeat(40)), 'x'.repeat(40));
  assert.equal(api.normalizeMaterialName('x'.repeat(41)).length, 40);
  assert.equal(api.tripMaterial({material: ' Песок '}), 'Песок');
  assert.equal(api.tripMaterial({}), '');
  assert.equal(api.tripMaterial(null), '');
});

test('материалы: по умолчанию первым, дальше по алфавиту, объёмы верные', () => {
  const groups = api.materialTotals(materialLogs);
  assert.deepEqual(groups.map(group => group.key), ['', 'Обочина', 'Песок']);
  assert.deepEqual(groups.map(group => group.volume), [16, 10, 6]);
  assert.equal(api.hasMaterialBreakdown(groups), true);
  assert.equal(api.hasMaterialBreakdown(api.materialTotals([materialLogs[0]])), false);
  // ГАИ в материалы не попадает: у него нет объёма.
  assert.deepEqual(api.materialTotals([{truckId: 'g', volume: 0, isGAI: true}]), []);
});

test('подпись материала по умолчанию: название из Табеля в скобках', () => {
  assert.equal(api.defaultDirectionLabel('Пушкин АБЗ-1'), 'По умолчанию (Пушкин АБЗ-1)');
  assert.equal(api.defaultDirectionLabel(''), 'По умолчанию');
  assert.equal(api.defaultDirectionLabel(undefined), 'По умолчанию');
});

test('подпись на карточке: материал, затем направление', () => {
  assert.equal(api.assignmentText({mode: 'default', label: '', material: 'Обочина'}), 'Обочина');
  assert.equal(api.assignmentText({mode: 'local', label: '', material: ''}), 'по месту');
  assert.equal(api.assignmentText({mode: 'local', label: '', material: 'Песок'}), 'Песок · по месту');
  assert.equal(api.assignmentText({mode: 'default', label: '', material: ''}), '');
});

test('рейс с чужим материалом уходит из верхней таблицы, как чужое направление', () => {
  const plan = api.directionMatrixPlan(materialLogs, 't1');
  assert.equal(plan.tripsCount, 2);
  assert.equal(plan.defaultTrips, 1, 'в верхней таблице остаётся только рейс по материалу по умолчанию');
  assert.equal(plan.defaultVolume, 10);
  assert.deepEqual(api.matrixCellSlots(plan, 2).map(slot => slot.departed), [false, true]);
});

test('нижние строки: материал и направление в одной строке самосвала', () => {
  const totals = api.directionTotals(materialLogs, trucks);
  const rows = api.directionSectionRows(totals, materialLogs, id => trucks.find(truck => truck.id === id));
  // Порядок как в листке: строка без направления (только материал) идёт первой,
  // дальше направления по алфавиту, внутри — по материалу.
  assert.deepEqual(rows.map(row => [row.label, row.material, row.volume]), [
    ['', 'Обочина', 10],
    ['По месту', '', 6],
    ['По месту', 'Песок', 6]
  ]);
  assert.deepEqual(rows.map(row => row.tripsCount), [1, 1, 1]);
  const html = api.directionSectionHtml(totals, 3, id => trucks.find(truck => truck.id === id), materialLogs);
  assert.match(html, /paper-dir-label" style="[^"]*">Обочина</, 'материал без направления печатается в плашке');
  assert.match(html, /paper-dir-label" style="[^"]*">По месту · Песок</);
  assert.ok(!html.includes('По умолчанию · '), 'направление по умолчанию в плашке не печатается');
  assert.ok(!html.includes('undefined'), 'счётчик рейсов обязан быть числом');
});

test('шапка: материалы верхней таблицы сверху, направления ниже', () => {
  const totals = api.directionTotals(materialLogs, trucks);
  const html = api.directionHeaderHtml(totals, 'Пушкин АБЗ-1', materialLogs);
  const names = [...html.matchAll(/paper-dir-name"[^>]*>([^<]*)</g)].map(match => match[1]);
  // Материалы считаются по рейсам верхней таблицы (направление по умолчанию):
  // m1 без своего материала и m2 с обочиной. Рейсы «по месту» печатаются
  // отдельной строкой направления, их материалы в шапку не попадают.
  assert.deepEqual(names, ['По умолчанию (Пушкин АБЗ-1)', 'Обочина', 'По месту']);
  const volumes = [...html.matchAll(/paper-dir-vol"[^>]*>([^<]*)</g)].map(match => match[1]);
  assert.deepEqual(volumes, ['10 м³', '10 м³', '12 м³']);
  // Строки шапки складываются в «Общий объём»: 10 + 10 + 12 = 32 м³ смены.
  assert.equal(volumes.reduce((sum, text) => sum + Number.parseFloat(text), 0), 32);
  // У материалов нет цветного квадратика, у направлений — есть.
  assert.equal((html.match(/paper-dir-swatch/g) || []).length, 1);
});

test('«Общий объём» — вся смена, строка материала — только направление по умолчанию', () => {
  // Смена 29.11 «Сетевая ул.»: 9 рейсов по умолчанию (207 м³) и 3 рейса
  // «по месту» (69 м³). «Общий объём» — все 12 рейсов (276 м³), а строка
  // материала по умолчанию — только рейсы верхней таблицы (207 м³).
  const trips = [];
  for (let i = 0; i < 9; i += 1) {
    trips.push({id: 'd' + i, truckId: 't1', timestamp: 1000 + i, volume: 23, destination: {mode: 'default'}});
  }
  for (let i = 0; i < 3; i += 1) {
    trips.push({id: 'l' + i, truckId: 't2', timestamp: 2000 + i, volume: 23, destination: {mode: 'local'}});
  }
  const totals = api.directionTotals(trips, trucks);
  const html = api.directionHeaderHtml(totals, 'Пушкин АБЗ-1', trips);
  const names = [...html.matchAll(/paper-dir-name"[^>]*>([^<]*)</g)].map(match => match[1]);
  const volumes = [...html.matchAll(/paper-dir-vol"[^>]*>([^<]*)</g)].map(match => match[1]);
  assert.deepEqual(names, ['По умолчанию (Пушкин АБЗ-1)', 'По месту']);
  assert.deepEqual(volumes, ['207 м³', '69 м³']);
  // Строки шапки складываются в «Общий объём»: 207 + 69 = 276 м³.
  assert.equal(volumes.reduce((sum, text) => sum + Number.parseFloat(text), 0), 276);

  const defaultLogs = api.defaultDirectionLogs(trips);
  assert.equal(defaultLogs.length, 9);
  assert.equal(defaultLogs.reduce((sum, log) => sum + log.volume, 0), 207);
  // «Общий объём» в decoratePaper считается по всем рейсам смены: 276 м³, 12 рейсов.
  const totalVolume = trips.reduce((sum, log) => sum + log.volume, 0);
  assert.equal(api.totalInfoHtml(totalVolume, trips.length).replace(/<\/?b>/g, ''),
    'Общий объём: 276 м³ · 12 рейсов');
});

test('материалы верхней таблицы отдельными строками, направления и общий объём согласованы', () => {
  // Рейс по умолчанию (гранулят), рейс «по месту» с песком и рейс на объект
  // с обочиной: в шапке материалы только верхней таблицы, направления ниже —
  // своей строкой, «Общий объём» — сумма всех рейсов смены.
  const trips = [
    {id: 'd1', truckId: 't1', timestamp: 1000, volume: 23, destination: {mode: 'default'}},
    {id: 'l1', truckId: 't2', timestamp: 2000, volume: 23, destination: {mode: 'local'}, material: 'Песок'},
    {id: 'o1', truckId: 't1', timestamp: 3000, volume: 30, destination: {mode: 'object', label: 'Карьер'}, material: 'Обочина'}
  ];
  const totals = api.directionTotals(trips, trucks);
  const html = api.directionHeaderHtml(totals, 'Пушкин АБЗ-1', trips);
  // Строка материала — без цветного квадратика; направление — со своим цветом.
  const rows = html.split('<div class="paper-direction-line').slice(1).map(chunk => ({
    name: (chunk.match(/paper-dir-name[^>]*>([^<]*)</) || [])[1],
    volume: (chunk.match(/paper-dir-vol[^>]*>([^<]*)</) || [])[1],
    direction: chunk.includes('paper-dir-swatch')
  }));
  const materials = rows.filter(row => !row.direction);
  const directions = rows.filter(row => row.direction);
  assert.deepEqual(materials.map(row => row.name), ['По умолчанию (Пушкин АБЗ-1)']);
  assert.deepEqual(materials.map(row => row.volume), ['23 м³']);
  assert.deepEqual(directions.map(row => row.name), ['По месту', 'Карьер']);
  assert.deepEqual(directions.map(row => row.volume), ['23 м³', '30 м³']);

  // Строки шапки складываются в «Общий объём»: 23 + 23 + 30 = 76 м³, 3 рейса.
  const totalVolume = trips.reduce((sum, log) => sum + log.volume, 0);
  assert.equal(totalVolume, 76);
  assert.equal(api.totalInfoHtml(totalVolume, trips.length).replace(/<\/?b>/g, ''),
    'Общий объём: 76 м³ · 3 рейса');
});
