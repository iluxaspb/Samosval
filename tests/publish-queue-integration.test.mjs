import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const cli = path.resolve('tools/publish-queue.mjs');

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'publish-queue-contract-'));
  const queueDir = path.join(root, 'queue');
  const env = { ...process.env, SAMOSVAL_PUBLISH_QUEUE_DIR: queueDir };
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = (command, id, options = {}) => spawnSync(process.execPath, [cli, command, ...(id ? ['--id', id] : []), ...Object.entries(options).flatMap(([key, value]) => [`--${key}`, value])], {
    encoding: 'utf8', env: { ...env, OPENCODE_SESSION_ID: options.session ?? id ?? '' },
  });
  const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  return { root, run, git };
}

function succeeds(result) {
  assert.equal(result.status, 0, result.stderr);
}
function rejects(result) {
  assert.notEqual(result.status, 0, 'expected CLI command to fail');
}

test('CLI allows only first queue member to begin and only that session to finish', async t => {
  const { run } = await fixture(t);
  succeeds(run('join', 'first', { name: 'First' }));
  succeeds(run('join', 'second', { name: 'Second' }));
  rejects(run('begin', 'second'));
  succeeds(run('begin', 'first'));
  rejects(run('finish', 'second', { commit: 'deadbeef' }));
  succeeds(run('finish', 'first', { commit: 'deadbeef' }));
  const queue = JSON.parse(run('list').stdout);
  assert.deepEqual(queue.queue.map(item => item.id), ['second']);
});

test('CLI rejects a supplied identity that differs from OPENCODE_SESSION_ID', async t => {
  const { run } = await fixture(t);
  const result = run('join', 'claimed-id', { session: 'different-id', name: 'Chat' });
  rejects(result);
  assert.match(result.stderr, /must match OPENCODE_SESSION_ID/);
});

test('local bare push followed by finish advances FIFO without network access', async t => {
  const { root, run, git } = await fixture(t);
  succeeds(run('join', 'first', { name: 'First' }));
  succeeds(run('join', 'second', { name: 'Second' }));
  succeeds(run('begin', 'first'));
  assert.equal(git('init', '--bare', path.join(root, 'remote.git')).status, 0);
  const repo = path.join(root, 'repo');
  assert.equal(git('init', repo).status, 0);
  const command = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  assert.equal(command('config', 'user.email', 'test@example.invalid').status, 0);
  assert.equal(command('config', 'user.name', 'Contract Test').status, 0);
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path.join(repo, 'payload.txt'), 'local only\n');
  assert.equal(command('add', 'payload.txt').status, 0);
  assert.equal(command('commit', '-m', 'local contract').status, 0);
  const commit = command('rev-parse', 'HEAD').stdout.trim();
  assert.equal(command('remote', 'add', 'origin', path.join(root, 'remote.git')).status, 0);
  assert.equal(command('push', 'origin', 'HEAD:refs/heads/working-test').status, 0);
  succeeds(run('finish', 'first', { commit }));
  assert.deepEqual(JSON.parse(run('list').stdout).queue.map(item => item.id), ['second']);
});

test('commit without push fails into needs-reconcile while retaining first place', async t => {
  const { root, run, git } = await fixture(t);
  succeeds(run('join', 'first', { name: 'First' }));
  succeeds(run('join', 'second', { name: 'Second' }));
  succeeds(run('begin', 'first'));
  const repo = path.join(root, 'repo');
  assert.equal(git('init', repo).status, 0);
  const command = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  assert.equal(command('config', 'user.email', 'test@example.invalid').status, 0);
  assert.equal(command('config', 'user.name', 'Contract Test').status, 0);
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path.join(repo, 'payload.txt'), 'committed, not pushed\n');
  assert.equal(command('add', 'payload.txt').status, 0);
  assert.equal(command('commit', '-m', 'local commit without push').status, 0);
  succeeds(run('fail', 'first', { error: 'push was not performed' }));
  const state = JSON.parse(run('list').stdout);
  assert.deepEqual(state.queue.map(item => item.id), ['first', 'second']);
  assert.equal(state.state, 'needs-reconcile');
  rejects(run('begin', 'second'));
  rejects(run('begin', 'first'));
});

test('successful bare push without finish remains publishing and blocks next member', async t => {
  const { root, run, git } = await fixture(t);
  const admin = 'ses_dcce4ea9dffeXPtKclwua83uZp';
  succeeds(run('join', admin, { name: 'First' }));
  succeeds(run('join', 'second', { name: 'Second' }));
  succeeds(run('begin', admin));
  assert.equal(git('init', '--bare', path.join(root, 'remote.git')).status, 0);
  const repo = path.join(root, 'repo');
  assert.equal(git('init', repo).status, 0);
  const command = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  assert.equal(command('config', 'user.email', 'test@example.invalid').status, 0);
  assert.equal(command('config', 'user.name', 'Contract Test').status, 0);
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path.join(repo, 'payload.txt'), 'pushed but unconfirmed\n');
  assert.equal(command('add', 'payload.txt').status, 0);
  assert.equal(command('commit', '-m', 'local push without finish').status, 0);
  assert.equal(command('remote', 'add', 'origin', path.join(root, 'remote.git')).status, 0);
  assert.equal(command('push', 'origin', 'HEAD:refs/heads/working-test').status, 0);
  rejects(run('begin', 'second'));
  const state = JSON.parse(run('list').stdout);
  assert.equal(state.state, 'publishing');
  assert.deepEqual(state.queue.map(item => item.id), [admin, 'second']);
  // Recovery of an interrupted publisher is represented by fail -> explicit owner reconcile.
  succeeds(run('fail', admin, { error: 'publisher exited before confirming push' }));
  succeeds(run('reconcile', admin, { session: admin, outcome: 'published', commit: command('rev-parse', 'HEAD').stdout.trim() }));
  assert.deepEqual(JSON.parse(run('list').stdout).queue.map(item => item.id), ['second']);
});
