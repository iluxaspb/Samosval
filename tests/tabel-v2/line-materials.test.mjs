import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeMaterialName,
  lineMaterialKey,
  aggregateLineMaterials,
} from '../../working-test/tabel-v2/line-materials.mjs';

// Пары «материал + направление» с Линии (design §2, plan Task 2).

const labels = {
  material: 'Гранулят',
  direction: 'Пушкин АБЗ-1',
  local: 'По месту',
};

function trip(volume, material, destination) {
  return { volume, material, destination };
}

test('normalizeMaterialName: trim, схлопывание пробелов, пустое и предел 40', () => {
  assert.equal(normalizeMaterialName('  Песок   мытый '), 'Песок мытый');
  assert.equal(normalizeMaterialName(null), '');
  assert.equal(normalizeMaterialName(undefined), '');
  assert.equal(normalizeMaterialName('   '), '');
  assert.equal(normalizeMaterialName('x'.repeat(60)).length, 40);
});

test('aggregate: три пары, ГАИ и отменённые рейсы не входят', () => {
  const trips = [
    trip(23, '', { mode: 'default', label: '' }),
    trip(23, 'Песок', { mode: 'local', label: '' }),
    trip(30, 'Обочина', { mode: 'object', label: 'Карьер' }),
    { ...trip(10, '', { mode: 'default', label: '' }), isGAI: true },
    { ...trip(23, 'Песок', { mode: 'local', label: '' }), cancelled: true },
  ];
  assert.deepEqual(aggregateLineMaterials(trips, labels), [
    { material: 'Гранулят', direction: 'Пушкин АБЗ-1', volume: 23 },
    { material: 'Обочина', direction: 'Карьер', volume: 30 },
    { material: 'Песок', direction: 'По месту', volume: 23 },
  ]);
});

test('aggregate: объём суммируется и округляется до 0,001', () => {
  const trips = [
    trip(0.1, 'Песок', { mode: 'local' }),
    trip(0.2, 'Песок', { mode: 'local' }),
    trip(0.0004, 'Песок', { mode: 'local' }),
  ];
  assert.deepEqual(aggregateLineMaterials(trips, labels), [
    { material: 'Песок', direction: 'По месту', volume: 0.3 },
  ]);
});

test('lineMaterialKey: пустые labels дают пустые строки и стабильный ключ', () => {
  const empty = lineMaterialKey(trip(23, '', { mode: 'default' }), {});
  assert.deepEqual(empty, { material: '', direction: '' });
  assert.deepEqual(lineMaterialKey(trip(23, '', { mode: 'default' }), undefined), empty);
  assert.deepEqual(lineMaterialKey(trip(23, '', { mode: 'default' }), {}), empty);

  const fallbackLocal = lineMaterialKey(trip(5, '', { mode: 'local' }), {});
  assert.deepEqual(fallbackLocal, { material: '', direction: 'По месту' });

  const object = lineMaterialKey(trip(5, ' Обочина ', { mode: 'object', label: ' Карьер ' }), labels);
  assert.deepEqual(object, { material: 'Обочина', direction: 'Карьер' });

  const local = lineMaterialKey(trip(5, 'Песок', { mode: 'local' }), labels);
  assert.deepEqual(local, { material: 'Песок', direction: 'По месту' });

  const dflt = lineMaterialKey(trip(5, '', { mode: 'default' }), labels);
  assert.deepEqual(dflt, { material: 'Гранулят', direction: 'Пушкин АБЗ-1' });
});
