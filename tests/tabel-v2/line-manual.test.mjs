import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveManualValue } from '../../working-test/tabel-v2/table-domain.mjs';

// Ручной ввод материала, пришедшего с Линии (plan Task 5).
// Чистая функция: по ячейке смены values[id] решает, ручная она или линия.

test('пустая ячейка и undefined считаются линией', () => {
  assert.equal(resolveManualValue(undefined), 'line');
  assert.equal(resolveManualValue(null), 'line');
  assert.equal(resolveManualValue({}), 'line');
});

test('ячейка с origin line и без ручной отметки — линия', () => {
  assert.equal(resolveManualValue({ origin: 'line' }), 'line');
  assert.equal(resolveManualValue({ origin: 'line', quantity: 5 }), 'line');
});

test('manual:true на ячейке линии — ручная', () => {
  assert.equal(resolveManualValue({ origin: 'line', manual: true }), 'manual');
  assert.equal(
    resolveManualValue({ origin: 'line', quantity: 5, manual: true }),
    'manual',
  );
});

test('число без origin считается ручным вводом', () => {
  assert.equal(resolveManualValue({ quantity: 10 }), 'manual');
  assert.equal(resolveManualValue({ quantity: 0 }), 'manual');
});
