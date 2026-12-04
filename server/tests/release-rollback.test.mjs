import test from 'node:test';
import assert from 'node:assert/strict';

import {normalizeRollbackRequest, rollbackPayload} from '../src/release-rollback.mjs';

// Договор заявки на откат тестовой версии (жалоба №50, 04.12.2026).
// База и сеть не нужны: проверяем правила тела и вид ответа для админки.

test('normalizeRollbackRequest: версия обязательна, сборка необязательна', () => {
  assert.deepEqual(normalizeRollbackRequest({version: '1.17.60'}), {version: '1.17.60', build: ''});
  assert.deepEqual(
    normalizeRollbackRequest({version: ' 1.17.60 ', build: ' 0123456789ABCDEF '}),
    {version: '1.17.60', build: '0123456789abcdef'},
  );
});

test('normalizeRollbackRequest: чужие значения не проходят', () => {
  // Версия уходит в поиск по истории канала, поэтому мусор и команды запрещены.
  for (const bad of [
    {}, null, undefined, {version: ''}, {version: 'latest'}, {version: '1.17.60; rm -rf /'},
    {version: '1.17.60', build: 'zzz'}, {version: '../1.17.60'}, {version: 11760},
  ]) {
    assert.throws(() => normalizeRollbackRequest(bad), {code: 'invalid-rollback-target'}, JSON.stringify(bad));
  }
});

test('normalizeRollbackRequest: лишние поля отбрасываются', () => {
  assert.deepEqual(
    normalizeRollbackRequest({version: '1.17.60', status: 'done', requestedBy: 'чужой'}),
    {version: '1.17.60', build: ''},
  );
});

test('rollbackPayload: пустая строка — null, время в миллисекундах', () => {
  assert.equal(rollbackPayload(null), null);
  const payload = rollbackPayload({
    request_id: 'rbk_1', target_version: '1.17.60', target_build: '0123456789abcdef',
    status: 'done', note: 'канал на 1.17.60', requested_by: 'uid_admin',
    created_at: '2026-12-04T12:00:00.000Z', started_at: null, finished_at: null,
  });
  assert.equal(payload.version, '1.17.60');
  assert.equal(payload.build, '0123456789abcdef');
  assert.equal(payload.status, 'done');
  assert.equal(payload.createdAt, Date.parse('2026-12-04T12:00:00.000Z'));
  assert.equal(payload.startedAt, null);
});
