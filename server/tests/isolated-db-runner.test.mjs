import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { scheduleManifestJobs } from '../scripts/isolated-db/scheduler.mjs';
import { parseNodeEvents } from '../scripts/isolated-db/reporter.mjs';
import { writeAtomicReport } from '../scripts/isolated-db/report.mjs';

const runner = new URL('../scripts/test-isolated-db.mjs', import.meta.url);
const shellLauncher = new URL('../scripts/test-isolated-db.sh', import.meta.url);
const sentinelTest = new URL('./fixtures/isolated-db-sentinel.test.mjs', import.meta.url);
const signalTest = new URL('./fixtures/sigterm-self.test.mjs', import.meta.url);
const injectionFixture = new URL('./fixtures/node-options-injection.mjs', import.meta.url);
const testsDirectory = fileURLToPath(new URL('.', import.meta.url));
const approvedUrl = 'postgresql://fixture-user:fixture-password@127.0.0.1:55432/samosval_parallel_shifts_test';

function run(env, args = [sentinelTest.pathname]) {
  const directory = mkdtempSync(join(tmpdir(), 'samosval-isolated-runner-'));
  const sentinel = env.ISOLATED_DB_SENTINEL ?? join(directory, 'loaded');
  const result = spawnSync(process.execPath, [runner.pathname, ...args], {
    cwd: new URL('..', import.meta.url),
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`,
      NODE_TEST_CONTEXT: undefined,
      SAMOSVAL_ISOLATED_TEST: undefined,
      TEST_DATABASE_URL: undefined,
      ...env,
      // The outer run owns the report artifact named by these variables (the CI
      // job uploads it even when the job fails), so a nested runner started by
      // this file must never write it.
      SAMOSVAL_ISOLATED_REPORT: undefined,
      ISOLATED_DB_REPORT: undefined,
      ISOLATED_DB_SENTINEL: sentinel,
    },
  });
  const loaded = existsSync(sentinel);
  rmSync(directory, { recursive: true, force: true });
  return { ...result, loaded };
}

test('isolated runner rejects unsafe target before loading tests and redacts credentials', () => {
  const secret = 'do-not-print-this';
  const result = run({
    SAMOSVAL_ISOLATED_TEST: '1',
    TEST_DATABASE_URL: `postgresql://fixture:${secret}@127.0.0.1:1/samosval_test`,
  });
  assert.notEqual(result.status, 0);
  assert.equal(result.loaded, false);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, new RegExp(secret));
});

test('isolated runner requires marker before loading tests', () => {
  const result = run({ TEST_DATABASE_URL: approvedUrl });
  assert.notEqual(result.status, 0);
  assert.equal(result.loaded, false);
  assert.match(result.stderr, /SAMOSVAL_ISOLATED_TEST=1 is required/);
});

test('isolated runner loads a unit selection without a database URL', () => {
  const result = run({ SAMOSVAL_ISOLATED_TEST: '1' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.loaded, true, `${result.stdout}${result.stderr}`);
});

test('official direct shell entrypoint is executable and blocks hostile Node startup env', () => {
  const directory = mkdtempSync(join(tmpdir(), 'samosval-isolated-direct-'));
  const sentinel = join(directory, 'loaded');
  const mode = statSync(shellLauncher).mode & 0o777;
  const shellLines = readFileSync(shellLauncher, 'utf8').split(/\r?\n/).filter(line => line && !line.startsWith('#!'));
  const result = spawnSync(shellLauncher.pathname, [sentinelTest.pathname], {
    cwd: new URL('..', import.meta.url),
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`,
      NODE_TEST_CONTEXT: undefined,
      NODE_OPTIONS: `--import=${injectionFixture.href}`,
      NODE_PATH: join(directory, 'malicious-node-path'),
      SAMOSVAL_ISOLATED_TEST: undefined,
      TEST_DATABASE_URL: undefined,
      ISOLATED_DB_SENTINEL: sentinel,
    },
  });
  assert.notEqual(mode & 0o111, 0, 'official shell entrypoint must be executable');
  assert.equal(shellLines[0], 'unset NODE_OPTIONS NODE_PATH');
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(sentinel), false, `${result.stdout}${result.stderr}`);
  assert.match(`${result.stdout}${result.stderr}`, /SAMOSVAL_ISOLATED_TEST=1 is required/);
  rmSync(directory, { recursive: true, force: true });
});

test('npm convenience alias is characterised as outside the hostile-env security boundary', () => {
  const directory = mkdtempSync(join(tmpdir(), 'samosval-isolated-npm-characterisation-'));
  const sentinel = join(directory, 'loaded');
  const result = spawnSync('npm', ['run', 'test:db', '--', sentinelTest.pathname], {
    cwd: new URL('..', import.meta.url),
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_TEST_CONTEXT: undefined,
      NODE_OPTIONS: `--import=${injectionFixture.href}`,
      SAMOSVAL_ISOLATED_TEST: undefined,
      TEST_DATABASE_URL: undefined,
      ISOLATED_DB_SENTINEL: sentinel,
    },
  });
  assert.notEqual(result.status, 0);
  // npm is a Node process, so NODE_OPTIONS preloads inside npm before the
  // lifecycle shell can unset it: the characterisation is that npm is outside
  // the hostile-env boundary. The runner itself must still refuse before the
  // test child loads, so the sentinel may only carry the preload marker and
  // never the child's environment dump.
  assert.equal(existsSync(sentinel), true, 'parent npm executes NODE_OPTIONS before lifecycle shell');
  assert.equal(readFileSync(sentinel, 'utf8'), 'NODE_OPTIONS preload executed\n');
  assert.match(`${result.stdout}${result.stderr}`, /SAMOSVAL_ISOLATED_TEST=1 is required/);
  rmSync(directory, { recursive: true, force: true });
});

test('official documentation names only the direct shell command as hostile-env boundary', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(readme, /official security boundary[^\n]*\.\/scripts\/test-isolated-db\.sh/i);
  assert.match(readme, /npm run test:db[^\n]*convenience[^\n]*not[^\n]*security boundary/i);
});

test('a nested child SIGTERM is a failed file, not an external runner interruption', () => {
  const directory = mkdtempSync(join(tmpdir(), 'samosval-isolated-signal-report-'));
  const report = join(directory, 'report.json');
  try {
    const result = spawnSync(shellLauncher.pathname, [signalTest.pathname], {
    cwd: new URL('..', import.meta.url),
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`,
      NODE_TEST_CONTEXT: undefined,
      NODE_OPTIONS: undefined,
      NODE_PATH: undefined,
      SAMOSVAL_ISOLATED_TEST: '1',
       ISOLATED_DB_SIGNAL_FIXTURE: '1',
       SAMOSVAL_ISOLATED_REPORT: report,
     },
    });
    assert.equal(result.signal, null, `${result.stdout}${result.stderr}`);
    assert.equal(result.status, 1);
    const saved = JSON.parse(readFileSync(report, 'utf8'));
    assert.equal(saved.interrupted, false);
    assert.equal(saved.originalSignal, null);
    assert.equal(saved.files[0].status, 'failed');
    // The artifact must prove completeness on its own (Task 12): a reader
    // compares discovered/manifest/attempted/passed without the run log.
    assert.equal(typeof saved.discovered, 'number');
    assert.equal(typeof saved.manifest, 'number');
    assert.equal(saved.discovered, saved.manifest);
    assert.equal(saved.attempted, saved.files.length);
    assert.equal(saved.passed, saved.files.filter(file => file.status === 'passed').length);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});


test('runner rejects options and traversal before child tests load', () => {
  // Both classes are configuration errors, so the documented exit is 2: no
  // child ever loads and nothing touches a database.
  for (const [arg, expected] of [
    [`--import=${injectionFixture.href}`, /unknown option/],
    ['--require=./tests/fixtures/node-options-injection.mjs', /unknown option/],
    ['--test-reporter=spec', /unknown option/],
    ['../outside.test.mjs', /test path is not approved/],
  ]) {
    const result = run({ SAMOSVAL_ISOLATED_TEST: '1' }, [arg]);
    assert.equal(result.status, 2, arg);
    assert.equal(result.loaded, false, arg);
    assert.match(`${result.stdout}${result.stderr}`, expected, arg);
  }
});

test('runner rejects a symlink escape before child tests load', () => {
  const directory = mkdtempSync(join(tmpdir(), 'samosval-isolated-argv-'));
  const outside = join(directory, 'outside.test.mjs');
  const symlink = join(directory, `outside-link-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.test.mjs`);
  writeFileSync(outside, `import {writeFileSync} from 'node:fs'; writeFileSync(process.env.ISOLATED_DB_SENTINEL, 'escaped');`);
  symlinkSync(outside, symlink);
  try {
    const result = run({ SAMOSVAL_ISOLATED_TEST: '1' }, [symlink]);
    assert.notEqual(result.status, 0);
    assert.equal(result.loaded, false);
    assert.match(`${result.stdout}${result.stderr}`, /test path is not approved/i);
  } finally {
    rmSync(symlink, { force: true });
    rmSync(directory, { recursive: true, force: true });
  }
});

test('legacy selection starts every approved file in a distinct process group', () => {
  const directory = mkdtempSync(join(tmpdir(), 'samosval-isolated-groups-'));
  const log = join(directory, 'pids');
  try {
    const fixture = new URL('./fixtures/isolated-db-process.test.mjs', import.meta.url);
    const result = run({
      SAMOSVAL_ISOLATED_TEST: '1',
      ISOLATED_DB_PROCESS_LOG: log,
    }, [fixture.pathname, fixture.pathname]);
    assert.equal(result.status, 0, result.stderr);
    const pids = readFileSync(log, 'utf8').trim().split(/\r?\n/);
    assert.equal(pids.length, 2);
    assert.notEqual(pids[0], pids[1]);
    assert.notEqual(Number(pids[0]), process.pid);
    assert.notEqual(Number(pids[1]), process.pid);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('selection runs an unclassified file with a unit child environment and no database variables', () => {
  const directory = mkdtempSync(join(tmpdir(), 'samosval-isolated-envprobe-'));
  const envLog = join(directory, 'env');
  try {
    const result = run({
      SAMOSVAL_ISOLATED_TEST: '1',
      SAMOSVAL_TEST_ADMIN_URL: 'postgresql://admin:admin-secret@127.0.0.1:55432/postgres',
      SAMOSVAL_TEST_APP_PASSWORD: 'app-secret',
      SAMOSVAL_TEST_RUNTIME_PASSWORD: 'runtime-secret',
      SAMOSVAL_TEST_BOOTSTRAP_URL: 'postgresql://bootstrap:bootstrap-secret@127.0.0.1:55432/postgres',
      DATABASE_URL: 'postgresql://alias:alias-secret@127.0.0.1:55432/alias',
      PGHOST: '127.0.0.1',
      POSTGRES_PASSWORD: 'postgres-secret',
      ISOLATED_DB_SENTINEL: envLog,
    }, [sentinelTest.pathname]);
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    const names = readFileSync(envLog, 'utf8').split('\n');
    assert.ok(names.includes('PATH'), 'tooling variables survive');
    for (const forbidden of [
      'TEST_DATABASE_URL', 'SAMOSVAL_ISOLATED_TEST', 'DATABASE_URL', 'PGHOST', 'POSTGRES_PASSWORD',
      'SAMOSVAL_TEST_ADMIN_URL', 'SAMOSVAL_TEST_APP_PASSWORD', 'SAMOSVAL_TEST_RUNTIME_PASSWORD', 'SAMOSVAL_TEST_BOOTSTRAP_URL',
      'NODE_OPTIONS', 'NODE_PATH',
    ]) {
      assert.equal(names.includes(forbidden), false, `${forbidden} must not reach a unit child`);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('selection rejects a harness entry without privileged URL before loading tests', () => {
  const result = run({
    SAMOSVAL_ISOLATED_TEST: '1',
  }, [new URL('./isolated-db-bootstrap.test.mjs', import.meta.url).pathname]);
  assert.notEqual(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.equal(result.loaded, false);
  assert.match(result.stderr, /privileged isolated database URL is required/i);
});

test('package test:db rejects unsafe URL before loading tests', () => {
  const directory = mkdtempSync(join(tmpdir(), 'samosval-isolated-package-'));
  const sentinel = join(directory, 'loaded');
  const secret = 'package-secret-must-stay-redacted';
  const result = spawnSync('npm', ['run', 'test:db', '--', sentinelTest.pathname], {
    cwd: new URL('..', import.meta.url),
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_TEST_CONTEXT: undefined,
      SAMOSVAL_ISOLATED_TEST: '1',
      TEST_DATABASE_URL: `postgresql://fixture:${secret}@127.0.0.1:1/samosval_test`,
      ISOLATED_DB_SENTINEL: sentinel,
    },
  });
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(sentinel), false);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, new RegExp(secret));
  rmSync(directory, { recursive: true, force: true });
});

test('failure_continues_and_exclusive_waits_for_all_jobs', async () => {
  const entries = [
    { file: 'tests/a.test.mjs' },
    { file: 'tests/b.test.mjs' },
    { file: 'tests/c.test.mjs', exclusive: true },
    { file: 'tests/d.test.mjs' },
  ];
  const events = [];
  const gates = new Map();
  for (const entry of entries) gates.set(entry.file, {});
  const gate = file => new Promise(resolve => { gates.get(file).resolve = resolve; });
  const scheduled = scheduleManifestJobs({
    entries,
    jobs: 2,
    runJob: async entry => {
      events.push(`start:${entry.file}`);
      await gate(entry.file);
      events.push(`end:${entry.file}`);
      if (entry.file === 'tests/b.test.mjs') throw new Error('fixture assertion failure');
      return { status: 'passed' };
    },
  });

  // The first normal pair starts concurrently and the next exclusive entry
  // cannot start until both have settled (including the failed job).
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['start:tests/a.test.mjs', 'start:tests/b.test.mjs']);
  gates.get('tests/b.test.mjs').resolve();
  gates.get('tests/a.test.mjs').resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events.slice(-3), ['end:tests/b.test.mjs', 'end:tests/a.test.mjs', 'start:tests/c.test.mjs']);

  // The exclusive job blocks later normal work until its own completion.
  assert.equal(events.includes('start:tests/d.test.mjs'), false);
  gates.get('tests/c.test.mjs').resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.at(-1), 'start:tests/d.test.mjs');
  gates.get('tests/d.test.mjs').resolve();

  const results = await scheduled;
  assert.deepEqual(results.map(result => result.file), entries.map(entry => entry.file));
  assert.equal(results[1].status, 'failed');
  assert.match(results[1].error, /fixture assertion failure/);
  assert.equal(results[3].status, 'passed', 'a failure does not stop later files');
});

test('failed database file preserves proven cleanup and database metadata', async () => {
  const error = Object.assign(new Error('fixture assertion failure'), {
    code: 'TEST_FAILURE',
    cleanup: 'complete',
    database: 'samosval_i5_run_file_a',
    leak: false,
    recovery: 'drop-target',
  });
  const [result] = await scheduleManifestJobs({
    entries: [{ file: 'tests/a.test.mjs' }],
    runJob: async () => { throw error; },
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.cleanup, 'complete');
  assert.equal(result.database, 'samosval_i5_run_file_a');
  assert.equal(result.leak, false);
  assert.equal(result.recovery, 'drop-target');
  assert.equal(result.code, 'TEST_FAILURE');
});

test('reporter parses real node TAP and makes unexpected skips failures', () => {
  const directory = mkdtempSync(join(tmpdir(), 'samosval-real-tap-'));
  const fixture = join(directory, 'real.test.mjs');
  writeFileSync(fixture, `import test from 'node:test';
test('ordinary', () => {});
test('documented platform skip', {skip: 'unsupported on this platform'}, () => {});
test('unexpected skip', {skip: 'missing environment'}, () => {});
`);
  // This test characterises the parser against real Node TAP, so it must ask
  // for the TAP reporter: on the measured Node 26.13.1 a piped stdout defaults
  // to `spec`, which is a different machine format, not a TAP sample.
  const output = spawnSync(process.execPath, ['--test', '--experimental-test-isolation=none', '--test-reporter=tap', fixture], { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
  const tap = output.stdout;
  const parsed = parseNodeEvents(tap, {
    allowedSkips: [{ name: 'documented platform skip', reason: 'unsupported on this platform' }],
  });
  assert.deepEqual(parsed.counts, { tests: 3, passed: 1, failed: 0, skipped: 2, todo: 0 });
  assert.equal(parsed.events.find(event => event.name === 'documented platform skip').allowedSkip, true);
  assert.deepEqual(parsed.unexpectedSkips.map(event => event.name), ['unexpected skip']);
  assert.equal(parsed.ok, false);
  rmSync(directory, { recursive: true, force: true });
});

test('runner requests TAP from a child file and counts every event', () => {
  const result = run({ SAMOSVAL_ISOLATED_TEST: '1' }, [sentinelTest.pathname]);
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  // The runner's verdict comes from the TAP parser, so the child reporter is a
  // runner contract: inheriting the piped-stdout default (measured `spec` on
  // Node 26.13.1) would parse as zero events and fail a passing file.
  assert.match(result.stdout, /^TAP version 13$/m);
  assert.match(result.stdout, /^ok 1 - isolated DB subprocess sentinel loads$/m);
  assert.match(result.stdout, /^1\.\.1$/m);
  assert.doesNotMatch(result.stdout, /✔/);
});

test('runner counts an unapproved child skip as a failure and exits 1', () => {
  const tamperTest = new URL('./fixtures/marker-tamper.test.mjs', import.meta.url);
  const result = run({ SAMOSVAL_ISOLATED_TEST: '1' }, [tamperTest.pathname]);
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
  const events = result.stdout.split(/\r?\n/).filter(line => /^ok \d+ - /.test(line));
  assert.equal(events.length, 2, result.stdout);
  assert.match(result.stdout, /^ok 2 - deliberate marker tamper[^\n]*# SKIP/m);
  assert.match(result.stdout, /^1\.\.2$/m);
});

test('reporter counts a real failing child as a failure, never as a pass', () => {
  const directory = mkdtempSync(join(tmpdir(), 'samosval-real-tap-failure-'));
  const fixture = join(directory, 'mixed.test.mjs');
  writeFileSync(fixture, `import test from 'node:test';
import assert from 'node:assert/strict';
test('good one', () => {});
test('bad one', () => { assert.equal(1, 2); });
test('skipped one', {skip: 'not here'}, () => {});
`);
  const output = spawnSync(process.execPath, ['--test', '--experimental-test-isolation=none', '--test-reporter=tap', fixture], { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
  const parsed = parseNodeEvents(output.stdout);
  assert.equal(output.status, 1, `${output.stdout}${output.stderr}`);
  assert.deepEqual(parsed.counts, { tests: 3, passed: 1, failed: 1, skipped: 1, todo: 0 });
  assert.equal(parsed.ok, false);
  assert.deepEqual(parsed.unexpectedSkips.map(event => event.name), ['skipped one']);
  rmSync(directory, { recursive: true, force: true });
});

test('reporter rejects empty output as not a test run', () => {
  const parsed = parseNodeEvents('TAP version 13\n1..0\n');
  assert.equal(parsed.counts.tests, 0);
  assert.equal(parsed.ok, false);
});

test('reporter rejects an unexpected skip at any TAP nesting level', () => {
  const parsed = parseNodeEvents(`TAP version 13
ok 1 - top skip # SKIP missing environment
    # Subtest: nested
    ok 1 - child
1..2
# tests 2
# pass 1
# fail 0
# skipped 1
`);
  assert.equal(parsed.ok, false);
  assert.deepEqual(parsed.unexpectedSkips.map(event => event.name), ['top skip']);
});

test('reporter redacts capability and database URL from emitted events', () => {
  const secret = 'a'.repeat(64);
  const tap = `TAP version 13\nnot ok 1 - failure at postgresql://user:pw@127.0.0.1:55432/db # ${secret}\n# tests 1\n# pass 0\n# fail 1\n# skipped 0`;
  const parsed = parseNodeEvents(tap, { secrets: [secret, 'pw'] });
  const encoded = JSON.stringify(parsed);
  assert.equal(encoded.includes(secret), false);
  assert.equal(encoded.includes('user:pw@'), false);
});

test('atomic report is stable, redacted, and replaces only a regular report file', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'samosval-report-'));
  const reportPath = join(directory, 'report.json');
  try {
    const secret = 'database-password-do-not-print';
    await writeAtomicReport(reportPath, {
      selection: 'filtered',
      files: [
        { file: 'tests/z.test.mjs', status: 'passed' },
        { file: 'tests/a.test.mjs', status: 'failed', detail: `postgresql://user:${secret}@127.0.0.1:55432/db` },
      ],
    });
    const saved = readFileSync(reportPath, 'utf8');
    const parsed = JSON.parse(saved);
    assert.deepEqual(parsed.files.map(file => file.file), ['tests/a.test.mjs', 'tests/z.test.mjs']);
    assert.equal(saved.includes(secret), false);
    assert.match(saved, /postgresql:\/\/127\.0\.0\.1:55432\/db/);
    assert.equal(lstatSync(reportPath).isFile(), true);
    await writeAtomicReport(reportPath, { selection: 'full', files: [] });
    assert.equal(JSON.parse(readFileSync(reportPath, 'utf8')).selection, 'full');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('--list validates the manifest and needs no database configuration', () => {
  const result = spawnSync(process.execPath, [runner.pathname, '--list'], {
    cwd: new URL('..', import.meta.url),
    encoding: 'utf8',
    env: {
      ...process.env,
      SAMOSVAL_ISOLATED_TEST: undefined,
      SAMOSVAL_TEST_ADMIN_URL: undefined,
      SAMOSVAL_TEST_BOOTSTRAP_URL: undefined,
      TEST_DATABASE_URL: undefined,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const counts = result.stdout.match(/discovered=(\d+) manifest=(\d+)/);
  assert.ok(counts, result.stdout);
  assert.equal(counts[1], counts[2], 'discovered must equal manifest');
});

test('--file runs only db and harness-contract roots and rejects a unit root as configuration', () => {
  const result = run({ SAMOSVAL_ISOLATED_TEST: '1' }, ['--file', 'tests/isolated-db-cli.test.mjs']);
  assert.equal(result.status, 2, `${result.stdout}${result.stderr}`);
  assert.equal(result.loaded, false);
  assert.match(`${result.stdout}${result.stderr}`, /unit root/);
});

test('--report overrides the environment report path and records the completeness counts', () => {
  const directory = mkdtempSync(join(tmpdir(), 'samosval-isolated-report-'));
  const fromEnvironment = join(directory, 'env.json');
  const fromOption = join(directory, 'cli.json');
  try {
    const result = spawnSync(process.execPath, [
      runner.pathname,
      '--file', 'tests/isolated-db-guard.test.mjs',
      '--report', fromOption,
    ], {
      cwd: new URL('..', import.meta.url),
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`,
        NODE_TEST_CONTEXT: undefined,
        SAMOSVAL_ISOLATED_TEST: '1',
        SAMOSVAL_ISOLATED_REPORT: fromEnvironment,
        // A harness-contract root never connects, but the runner still requires
        // the orchestrator URL for a non-unit selection.
        SAMOSVAL_TEST_ADMIN_URL: approvedUrl,
        TEST_DATABASE_URL: undefined,
      },
    });
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    assert.equal(existsSync(fromEnvironment), false, 'the option wins over the environment');
    const report = JSON.parse(readFileSync(fromOption, 'utf8'));
    assert.equal(report.selection, 'filtered');
    assert.equal(report.attempted, 1);
    assert.equal(report.passed, 1);
    assert.equal(report.discovered, report.manifest);
    assert.deepEqual(report.files.map(file => file.status), ['passed']);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a nested runner never writes a report path given to the helper', () => {
  const directory = mkdtempSync(join(tmpdir(), 'samosval-isolated-report-env-'));
  const report = join(directory, 'nested.json');
  const aliasReport = join(directory, 'nested-alias.json');
  try {
    // The outer run owns the artifact named by these variables (the CI job
    // uploads it even when the job fails), so a nested runner started by this
    // file must never replace it with its own one-file report.
    const result = run({
      SAMOSVAL_ISOLATED_TEST: '1',
      SAMOSVAL_ISOLATED_REPORT: report,
      ISOLATED_DB_REPORT: aliasReport,
    });
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    assert.equal(existsSync(report), false, 'a nested run must not write the report artifact');
    assert.equal(existsSync(aliasReport), false, 'a nested run must not write the report alias artifact');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
