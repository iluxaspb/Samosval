// Правило «админ в чужой смене сначала входит» (решение владельца 01.12.2026).
//
// Проверяем тот самый файл, который уходит в сборку: 40-shift-contexts.js
// грузится в vm без DOM и сети. Решение — чистая функция `needsJoin`, поэтому
// проверяются все границы: участник, хозяин, чужая смена, не-админ, старый
// ответ сервера без поля `isMember`.
//
// Запуск: node --test working-test/source/core/40-shift-needs-join.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = fileURLToPath(new URL('./', import.meta.url));
const source = readFileSync(here + '40-shift-contexts.js', 'utf8');
const sandbox = { console, window: {} };
vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: '40-shift-contexts.js' });
const rules = sandbox.WorkingTestShiftContexts || sandbox.window.WorkingTestShiftContexts || {};
const needsJoin = rules.needsJoin;

const admin = { uid: 'admin_1', role: 'admin' };
const master = { uid: 'master_1', role: 'master' };
const shift = (extra) => Object.assign({ shiftId: 's1', state: 'active' }, extra);

test('правило экспортировано и вызывается', () => {
  assert.equal(typeof needsJoin, 'function');
});

test('админ в чужой смене: только просмотр до входа', () => {
  assert.equal(needsJoin(shift({ isMember: false, ownerUid: 'master_1' }), admin), true);
  assert.equal(needsJoin(shift({ isMember: false, startedByUid: 'master_1' }), admin), true);
  assert.equal(needsJoin(shift({ isMember: false }), admin), true);
});

test('участник и хозяин смены входят без окна', () => {
  assert.equal(needsJoin(shift({ isMember: true, ownerUid: 'master_1' }), admin), false);
  assert.equal(needsJoin(shift({ isMember: false, ownerUid: 'admin_1' }), admin), false);
  assert.equal(needsJoin(shift({ isMember: false, startedByUid: 'admin_1' }), admin), false);
  assert.equal(needsJoin(shift({ isMember: false, openedByUid: 'admin_1' }), admin), false);
});

test('не-админ правило не касается: у него свои права роли', () => {
  assert.equal(needsJoin(shift({ isMember: false, ownerUid: 'admin_1' }), master), false);
  assert.equal(needsJoin(shift({ isMember: false }), { uid: 'master_1', role: 'senior_foreman' }), false);
});

test('старый ответ сервера без isMember запрет не выдумывает', () => {
  assert.equal(needsJoin(shift({ ownerUid: 'master_1' }), admin), false);
  assert.equal(needsJoin(shift({}), admin), false);
});

test('пустые данные не роняют правило', () => {
  assert.equal(needsJoin(null, admin), false);
  assert.equal(needsJoin(shift({ isMember: false }), null), false);
});
