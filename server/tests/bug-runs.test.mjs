import test from 'node:test';
import assert from 'node:assert/strict';

import {normalizeRunRequest, runPayload} from '../src/bug-runs.mjs';

// Юнит-проверки договора заявки на пачку (решение владельца 04.12.2026).
// База и сеть подменены: здесь только правила тела и вид ответа для админки.

test('normalizeRunRequest: выпуск только при явном true', () => {
  assert.deepEqual(normalizeRunRequest({release: true}), {release: true});
  // Всё остальное — безопасный вариант «не выпускать»: галочка снята.
  assert.deepEqual(normalizeRunRequest({release: 'true'}), {release: false});
  assert.deepEqual(normalizeRunRequest({release: 1}), {release: false});
  assert.deepEqual(normalizeRunRequest({}), {release: false});
  assert.deepEqual(normalizeRunRequest(null), {release: false});
  assert.deepEqual(normalizeRunRequest(undefined), {release: false});
});

test('normalizeRunRequest: лишние поля отбрасываются', () => {
  // Кнопка не должна уметь менять состав пачки, статус или автора.
  assert.deepEqual(normalizeRunRequest({release: true, reportIds: ['x'], status: 'done'}), {release: true});
});

test('runPayload: пустая строка — null', () => {
  assert.equal(runPayload(null), null);
  assert.equal(runPayload(undefined), null);
});

test('runPayload: число жалоб, флаг выпуска и время в миллисекундах', () => {
  const createdAt = new Date('2026-12-04T04:30:00.000Z');
  const payload = runPayload({
    run_id: 'run_1',
    status: 'running',
    release_after: true,
    report_ids: ['bug_a', 'bug_b', 'bug_c'],
    requested_by: 'admin_1',
    session_id: 'ses_1',
    note: 'в работе 3',
    created_at: createdAt,
    started_at: createdAt,
    finished_at: null,
  });
  assert.deepEqual(payload, {
    runId: 'run_1',
    status: 'running',
    release: true,
    count: 3,
    requestedBy: 'admin_1',
    sessionId: 'ses_1',
    note: 'в работе 3',
    createdAt: createdAt.getTime(),
    startedAt: createdAt.getTime(),
    finishedAt: null,
  });
});

test('runPayload: report_ids не массив — ноль жалоб, а не падение', () => {
  const payload = runPayload({run_id: 'run_2', status: 'queued', report_ids: null});
  assert.equal(payload.count, 0);
  assert.equal(payload.release, false);
  assert.equal(payload.finishedAt, null);
});
