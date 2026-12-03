import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, stat } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createQueue } from './publish-queue.mjs';

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'publish-queue-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { queue: createQueue({ directory: dir }), dir };
}

test('join preserves FIFO; duplicate id does not move or overwrite name', async t => {
  const { queue: q } = await fixture(t);
  await q.join({ id: 'a', name: 'Alpha' });
  await q.join({ id: 'b', name: 'Beta' });
  await q.join({ id: 'a', name: 'Renamed' });
  assert.deepEqual((await q.list()).queue.map(x => [x.id, x.name]), [['a', 'Alpha'], ['b', 'Beta']]);
});

test('only owner can skip; only first can begin and finish', async t => {
  const { queue: q } = await fixture(t);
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
  const { queue: q } = await fixture(t);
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

test('publishing blocks a second owner', async t => {
  const { queue: q } = await fixture(t);
  await q.join({ id: 'a', name: 'A' });
  await q.join({ id: 'b', name: 'B' });
  await q.beginPublish({ id: 'a' });
  await assert.rejects(q.beginPublish({ id: 'b' }), /publishing/i);
});

test('CLI honors an injected state directory without touching the default directory', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'publish-queue-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cli = path.join(path.dirname(new URL(import.meta.url).pathname), 'publish-queue.mjs');
  const result = spawnSync(process.execPath, [cli, 'join', '--id', 'cli-user', '--name', 'CLI'], {
    encoding: 'utf8', env: { ...process.env, SAMOSVAL_PUBLISH_QUEUE_DIR: dir, OPENCODE_SESSION_ID: 'cli-user' }
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).map(entry => entry.id), ['cli-user']);
  assert.equal(JSON.parse(await (await import('node:fs/promises')).readFile(path.join(dir, 'publish-queue.json'), 'utf8')).queue[0].id, 'cli-user');
  const spoofed = spawnSync(process.execPath, [cli, 'skip', '--id', 'someone-else'], {
    encoding: 'utf8', env: { ...process.env, SAMOSVAL_PUBLISH_QUEUE_DIR: dir, OPENCODE_SESSION_ID: 'cli-user' }
  });
  assert.notEqual(spoofed.status, 0);
  assert.match(spoofed.stderr, /must match OPENCODE_SESSION_ID/);
  const unauthorizedReconcile = spawnSync(process.execPath, [cli, 'reconcile', '--id', 'cli-user', '--outcome', 'not-published'], {
    encoding: 'utf8', env: { ...process.env, SAMOSVAL_PUBLISH_QUEUE_DIR: dir, OPENCODE_SESSION_ID: 'cli-user' }
  });
  assert.notEqual(unauthorizedReconcile.status, 0);
  assert.match(unauthorizedReconcile.stderr, /configured queue owner/);
  const attemptedOverride = spawnSync(process.execPath, [cli, 'reconcile', '--id', 'attacker', '--outcome', 'not-published'], {
    encoding: 'utf8', env: { ...process.env, SAMOSVAL_PUBLISH_QUEUE_DIR: dir, OPENCODE_SESSION_ID: 'attacker', SAMOSVAL_PUBLISH_QUEUE_ADMIN_ID: 'attacker' }
  });
  assert.notEqual(attemptedOverride.status, 0);
  assert.match(attemptedOverride.stderr, /configured queue owner/);
  const authorizedReconcile = spawnSync(process.execPath, [cli, 'reconcile', '--id', 'ses_dcce4ea9dffeXPtKclwua83uZp', '--outcome', 'not-published'], {
    encoding: 'utf8', env: { ...process.env, SAMOSVAL_PUBLISH_QUEUE_DIR: dir, OPENCODE_SESSION_ID: 'ses_dcce4ea9dffeXPtKclwua83uZp' }
  });
  assert.notEqual(authorizedReconcile.status, 0);
  assert.doesNotMatch(authorizedReconcile.stderr, /restricted to the configured queue owner/);
});

test('valid lock owned by a live PID remains in place', async t => {
  const { queue: q, dir } = await fixture(t);
  const lockPath = path.join(dir, 'publish-queue.lock');
  const workerCode = `import {open} from 'node:fs/promises'; const h=await open(process.argv[1],'wx'); await h.writeFile(JSON.stringify({pid:process.pid,started:process.argv[2],token:'live'})); await h.close(); await new Promise(r=>setTimeout(r,3000));`;
  const worker = spawn(process.execPath, ['--input-type=module', '-e', workerCode, lockPath, 'unknown']);
  t.after(() => worker.kill('SIGTERM'));
  let owner;
  for (let attempt = 0; attempt < 100; attempt++) {
    try { owner = JSON.parse(await (await import('node:fs/promises')).readFile(lockPath, 'utf8')); break; }
    catch { await new Promise(resolve => setTimeout(resolve, 10)); }
  }
  assert.ok(owner, 'worker must finish writing lock metadata');
  const procStat = await (await import('node:fs/promises')).readFile(`/proc/${owner.pid}/stat`, 'utf8');
  const started = procStat.slice(procStat.lastIndexOf(')') + 2).split(' ')[19];
  await (await import('node:fs/promises')).writeFile(lockPath, JSON.stringify({ ...owner, started }));
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `import {createQueue} from ${JSON.stringify(new URL('./publish-queue.mjs', import.meta.url).href)}; await createQueue({directory:${JSON.stringify(dir)}}).join({id:'blocked',name:'Blocked'});`], { timeout: 150, encoding: 'utf8' });
  assert.equal(result.error?.code, 'ETIMEDOUT');
  assert.equal(JSON.parse(await (await import('node:fs/promises')).readFile(lockPath, 'utf8')).pid, owner.pid);
});

test('valid metadata with unavailable process start time refuses to evict lock', async t => {
  const { dir } = await fixture(t);
  const lockPath = path.join(dir, 'publish-queue.lock');
  await writeFile(lockPath, JSON.stringify({ pid: 12345, started: 'known-start', token: 'owner' }));
  const queue = createQueue({ directory: dir, processStart: () => null });
  await assert.rejects(queue.join({ id: 'blocked', name: 'Blocked' }), /cannot verify.*owner/i);
  assert.equal(JSON.parse(await (await import('node:fs/promises')).readFile(lockPath, 'utf8')).token, 'owner');
});

test('malformed old lock errors rather than being evicted by age', async t => {
  const { queue: q, dir } = await fixture(t);
  const lockPath = path.join(dir, 'publish-queue.lock');
  await writeFile(lockPath, '{malformed');
  const old = new Date(Date.now() - 60000);
  await (await import('node:fs/promises')).utimes(lockPath, old, old);
  const moduleUrl = new URL('./publish-queue.mjs', import.meta.url).href;
  const code = `import {createQueue} from ${JSON.stringify(moduleUrl)}; await createQueue({directory:${JSON.stringify(dir)}}).join({id:'blocked',name:'Blocked'});`;
  const call = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  assert.notEqual(call.status, 0);
  assert.match(call.stdout + call.stderr, /unreadable/i);
  assert.ok(await stat(lockPath));
  assert.deepEqual((await q.list()).queue, []);
});

test('lock from a PID with mismatched process start time is recovered', async t => {
  const { queue: q, dir } = await fixture(t);
  const lockPath = path.join(dir, 'publish-queue.lock');
  const worker = spawn(process.execPath, ['-e', `setTimeout(() => {}, 5000)`]);
  t.after(() => worker.kill('SIGTERM'));
  await new Promise(resolve => worker.once('spawn', resolve));
  const liveStat = await (await import('node:fs/promises')).readFile(`/proc/${worker.pid}/stat`, 'utf8');
  const liveStart = liveStat.slice(liveStat.lastIndexOf(')') + 2).split(' ')[19];
  await writeFile(lockPath, JSON.stringify({ pid: worker.pid, started: `${liveStart}-mismatch`, token: 'stale' }));
  const old = new Date(Date.now() - 60000);
  await (await import('node:fs/promises')).utimes(lockPath, old, old);
  await q.join({ id: 'recovered', name: 'Recovered' });
  assert.deepEqual((await q.list()).queue.map(entry => entry.id), ['recovered']);
  const entries = await (await import('node:fs/promises')).readdir(dir);
  assert.ok(entries.some(entry => entry.startsWith('publish-queue.lock.stale-')));
  void worker;
});
