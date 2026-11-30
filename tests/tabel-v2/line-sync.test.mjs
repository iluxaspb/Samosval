import test from 'node:test';
import assert from 'node:assert/strict';
import { setLineValue, materialPairKey } from '../../working-test/tabel-v2/table-domain.mjs';

// Живая запись материалов Линии в смену Табеля (plan Task 3).
// Проверяется только чистая функция setLineValue, без store.

function config() {
  return { materials: [] };
}
function day() {
  return { values: {} };
}

test('создаёт материал и пишет ячейку с origin line', () => {
  const c = config(), d = day();
  assert.equal(setLineValue(c, d, 'Песок', 'По месту', 23, 'shift-1'), 'written');
  assert.equal(c.materials.length, 1);
  const m = c.materials[0];
  assert.equal(m.name, 'Песок');
  assert.equal(m.direction, 'По месту');
  assert.equal(m.unit, 'м³');
  assert.equal(m.section, 'granulate');
  assert.ok(m.id);
  assert.deepEqual(d.values[m.id], {
    quantity: 23,
    direction: 'По месту',
    origin: 'line',
    sourceId: 'shift-1',
  });
  assert.ok(Array.isArray(d.materialIds));
  assert.ok(d.materialIds.includes(m.id));
});

test('повторный вызов с тем же объёмом не меняет цифру и не плодит материал', () => {
  const c = config(), d = day();
  setLineValue(c, d, 'Песок', 'По месту', 23, 'shift-1');
  const id = c.materials[0].id;
  assert.equal(setLineValue(c, d, 'Песок', 'По месту', 23, 'shift-1'), 'written');
  assert.equal(c.materials.length, 1);
  assert.equal(d.materialIds.length, 1);
  assert.deepEqual(d.values[id], {
    quantity: 23,
    direction: 'По месту',
    origin: 'line',
    sourceId: 'shift-1',
  });
  // Полный итог перезаписывается, а не прибавляется.
  assert.equal(setLineValue(c, d, 'Песок', 'По месту', 31, 'shift-1'), 'written');
  assert.equal(d.values[id].quantity, 31);
});

test('quantity null обнуляет ячейку и убирает материал из materialIds', () => {
  const c = config(), d = day();
  setLineValue(c, d, 'Песок', 'По месту', 23, 'shift-1');
  const id = c.materials[0].id;
  assert.equal(setLineValue(c, d, 'Песок', 'По месту', null, 'shift-1'), 'removed');
  assert.equal(d.values[id], undefined);
  assert.ok(!d.materialIds.includes(id));
  // Материал остаётся в справочнике объекта: история и ручные записи.
  assert.equal(c.materials.length, 1);
});

test('ячейка с manual:true не перезаписывается', () => {
  const c = config(), d = day();
  setLineValue(c, d, 'Песок', 'По месту', 23, 'shift-1');
  const id = c.materials[0].id;
  d.values[id] = { ...d.values[id], quantity: 40, manual: true };
  assert.equal(setLineValue(c, d, 'Песок', 'По месту', 23, 'shift-1'), 'manual');
  assert.equal(d.values[id].quantity, 40);
  assert.equal(d.values[id].manual, true);
});

test('число без origin line считается ручным вводом и забирается под наблюдение Линии', () => {
  const c = config(), d = day();
  setLineValue(c, d, 'Песок', 'По месту', 23, 'shift-1');
  const id = c.materials[0].id;
  d.values[id] = { quantity: 7, direction: 'По месту' };
  assert.equal(setLineValue(c, d, 'Песок', 'По месту', 23, 'shift-1'), 'manual');
  // Цифра прораба не перезаписана, но ячейка теперь помечена ручной: её видно
  // по подсветке, а «Брать с Линии» вернёт объём Линии (lineQuantity).
  assert.equal(d.values[id].quantity, 7);
  assert.equal(d.values[id].manual, true);
  assert.equal(d.values[id].origin, 'line');
  assert.equal(d.values[id].lineQuantity, 23);
  // Повторный синк ничего не меняет.
  assert.equal(setLineValue(c, d, 'Песок', 'По месту', 30, 'shift-1'), 'manual');
  assert.equal(d.values[id].quantity, 7);
});

test('материал ищется по паре name+direction', () => {
  const c = config(), d = day();
  setLineValue(c, d, 'Песок', 'По месту', 10, 'shift-1');
  setLineValue(c, d, 'Песок', 'Карьер', 20, 'shift-1');
  assert.equal(c.materials.length, 2);
  const local = c.materials.find((m) => m.direction === 'По месту');
  const quarry = c.materials.find((m) => m.direction === 'Карьер');
  assert.notEqual(local.id, quarry.id);
  assert.equal(d.values[local.id].quantity, 10);
  assert.equal(d.values[quarry.id].quantity, 20);
  assert.deepEqual(d.materialIds, [local.id, quarry.id]);
});

// Владелец: «по месту» для гранулята создавало новую графу с тем же
// материалом. Пара ищется по нормализованному ключу: регистр, лишние пробелы
// и ё/е не должны плодить строки в справочнике объекта.
test('находит существующий материал «Гранулят/по месту» и пишет в него', () => {
  const c = config(), d = day();
  const existing = {
    id: 'granulate-local',
    name: 'Гранулят',
    unit: 'м³',
    direction: 'по месту',
    section: 'granulate',
  };
  c.materials.push(existing);
  assert.equal(setLineValue(c, d, 'Гранулят', 'По месту', 15, 'shift-1'), 'written');
  assert.equal(c.materials.length, 1);
  assert.equal(c.materials[0].id, 'granulate-local');
  // Написание в справочнике не переписывается.
  assert.equal(c.materials[0].name, 'Гранулят');
  assert.equal(c.materials[0].direction, 'по месту');
  assert.equal(d.values['granulate-local'].quantity, 15);
});

test('нормализация пары: пробелы, регистр и ё вместо е находят тот же материал', () => {
  const c = config(), d = day();
  c.materials.push({
    id: 'shcheben-id',
    name: 'Щёбень',
    unit: 'м³',
    direction: 'по месту',
    section: 'granulate',
  });
  assert.equal(
    setLineValue(c, d, '  щебень  ', 'ПО   МЕСТУ', 5, 'shift-1'),
    'written',
  );
  assert.equal(c.materials.length, 1);
  assert.equal(c.materials[0].name, 'Щёбень');
  assert.equal(d.values['shcheben-id'].quantity, 5);
  assert.equal(materialPairKey('Щёбень', 'по месту'), materialPairKey('щебень', ' ПО МЕСТУ '));
});

test('реально новая пара по-прежнему создаёт строку с принятым написанием направления', () => {
  const c = config(), d = day();
  c.materials.push({
    id: 'granulate-local',
    name: 'Гранулят',
    unit: 'м³',
    direction: 'по месту',
    section: 'granulate',
  });
  assert.equal(setLineValue(c, d, 'Песок', 'По месту', 7, 'shift-1'), 'written');
  assert.equal(c.materials.length, 2);
  const sand = c.materials.find((m) => m.name === 'Песок');
  // Направление берём в написании, которое уже принято в этом объекте.
  assert.equal(sand.direction, 'по месту');
  assert.equal(d.values[sand.id].quantity, 7);
});

test('серия синков с разным написанием пары не плодит материалы', () => {
  const c = config(), d = day();
  const variants = [
    ['Гранулят', 'по месту'],
    ['Гранулят', 'По месту'],
    ['гранулят', 'ПО МЕСТУ'],
    ['  Гранулят  ', ' по  месту '],
    ['Гранулят', 'по месту'],
  ];
  for (const [name, dir] of variants)
    assert.equal(setLineValue(c, d, name, dir, 15, 'shift-1'), 'written');
  assert.equal(c.materials.length, 1);
  assert.equal(d.materialIds.length, 1);
  const keys = new Set(c.materials.map((m) => materialPairKey(m.name, m.direction)));
  assert.equal(keys.size, c.materials.length);
});
