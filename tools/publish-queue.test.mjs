import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createQueue } from './publish-queue.mjs';

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'publish-queue-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return createQueue({ directory: dir });
}

test('join preserves FIFO; duplicate id does not move or overwrite name', async t => {
  const q = await fixture(t);
  await q.join({ id: 'a', name: 'Alpha' });
  await q.join({ id: 'b', name: 'Beta' });
  await q.join({ id: 'a', name: 'Renamed' });
  assert.deepEqual((await q.list()).queue.map(x => [x.id, x.name]), [['a', 'Alpha'], ['b', 'Beta']]);
});

test('only owner can skip; only first can begin and finish', async t => {
  const q = await fixture(t);
  await q.join({ id: 'a', name: 'Alpha' });
  await q.join({ id: 'b', name: 'Beta' });
  await assert.rejects(q.skip({ id: 'b' }), /owner/i);
  await assert.rejects(q.beginPublish({ id: 'b' }), /first/i);
  await q.beginPublish({ id: 'a' });
  await assert.rejects(q.beginPublish({ id: 'a' }), /publishing/i);
  await assert.rejects(q.finishPublish({ id: 'b', commit: 'x' }), /first/i);
  await q.finishPublish({ id: 'a', commit: 'abc' });
  assert.deepEqual((await q.list()).queue.map(x => x.id), ['b']);
});

test('failed and unknown publish outcomes block until explicit reconciliation', async t => {
  const q = await fixture(t);
  await q.join({ id: 'a', name: 'Alpha' });
  await q.join({ id: 'b', name: 'Beta' });
  await q.beginPublish({ id: 'a' });
  await q.failPublish({ id: 'a', error: 'connection lost' });
  assert.equal((await q.list()).state, 'needs-reconcile');
  await assert.rejects(q.beginPublish({ id: 'b' }), /reconcil/i);
  await q.reconcile({ id: 'a', outcome: 'not-published' });
  assert.equal((await q.list()).state, 'queued');
  await q.beginPublish({ id: 'a' });
  await q.failPublish({ id: 'a', error: 'interrupted after push' });
  await q.reconcile({ id: 'a', outcome: 'published', commit: 'abc' });
  assert.deepEqual((await q.list()).queue.map(x => x.id), ['b']);
  assert.equal((await q.list()).state, 'published');
});

test('publishing blocks a second owner and environment path is injectable', async t => {
  const q = await fixture(t);
  await q.join({ id: 'a', name: 'A' });
  await q.join({ id: 'b', name: 'B' });
  await q.beginPublish({ id: 'a' });
  await assert.rejects(q.beginPublish({ id: 'b' }), /publishing/i);
});
