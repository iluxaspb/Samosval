import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import manifest from './db-test-manifest.mjs';
import { discoverTests } from '../scripts/isolated-db/discovery.mjs';
import { canonicalReason, loadManifest } from '../scripts/isolated-db/manifest.mjs';
import { auditHardcodedDatabaseNames } from '../scripts/isolated-db/hardcoded-db-audit.mjs';

const serverDirectory = new URL('..', import.meta.url);

async function fixture(files) {
  const root = await mkdtemp(join(tmpdir(), 'samosval-discovery-'));
  for (const [file, source] of Object.entries(files)) {
    const path = join(root, file);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, source);
  }
  return root;
}

test('discovered_equals_manifest_including_existing_replica_root', async () => {
  const discovery = await discoverTests(serverDirectory, { harnessFixtures: manifest.harnessFixtures });
  await loadManifest(manifest, { serverDirectory, discovered: discovery.roots });
  // 90 roots: the inventory count is part of the contract, so adding a root
  // means updating it in the same commit as the manifest entry. 90 = 89 + the
  // S26 replica/restore fixture root added by Task 7 of the isolated-db suite.
  // 92 = 90 + the two Task 20 truck/transfer roots.
  // 93 = 92 + the Task 21 scoped line-operation root.
  // 94 = 93 + the Task 22 two-phase close root.
  // 95 = 94 + the Task 27 derived-effects root.
  // 96 = 95 + the Task 28 query-isolation root.
  // 97 = 96 + the Task 29B full-flow parallel-shift acceptance root.
  // 98 = 97 + the Task 29A service-gate unit root, which is already present in
  // the shared worktree; the manifest owns every discovered root, so it is
  // registered here in the same commit instead of leaving discovery red.
  // 100 = 98 + the Task 30 maintenance rehearsal unit root and its db root.
  // 102 = 100 + the v2 restored-archive unit root and its db root.
  // 105 = 102 + the three unit roots of the 1.9.0 sync work (shared snapshot
  // serialization, byte-for-byte response text, and the Moscow time format
  // that the journal and cards ship as a string).
  // 106 = 105 + the 1.10.0 root that proves payload revisions mirror into the
  // normalized status columns (migration 030).
  // 110 = 106 + the direction/material roots (rules, report version, archive
  // and the live line-store check of the trip material).
  // 112 = 110 + the change-feed unit root and its db root (migration 033).
  // 114 = 112 + the lobby unit root and the join-request db root (migration 035).
  // 117 = 114 + the presence rules and game-visibility unit roots and the
  // presence db root (migration 036, «кто сейчас онлайн», этап 2).
  // 119 = 117 + the lobby-sections rules unit root and its db root
  // (migration 037, настройка приветственного экрана по ролям, этап 3).
  // 121 = 119 + the shift-owner rights unit root (GAI masking) and its db root
  // (migration 038, права «Хозяин смены», этап 2, решения владельца 01.12.2026).
  // 122 = 121 + the bug-report rules unit root (кнопка 🐞, migration 039).
  // 125 = 122 + the bug event log roots (миграция 042: схема ленты, модуль
  // событий) and the honest-publish unit root (решение владельца 02.12.2026).
  // 126 = 125 + the bug operation event root (события из кнопок владельца,
  // миграция 042, шаг 7 плана прозрачности).
  // 127 = 126 + the bug group storage root (миграция 044, склейка жалоб в одну
  // задачу).
  // 128 = 127 + the bug group actions root (задача 5: действия по всей группе
  // и «Разделить»).
  // 130 = 128 + the owner-comment root (миграция 047: комментарий владельца к
  // жалобе) and the batch-iteration root (миграция 048: срез, лента итераций,
  // аренда файлов). Оба добавлены вместе с записями в реестре.
  // 132 = 130 + the chat rules unit root and the chat store db root
  // (миграция 049: общий чат бригады).
  // 133 = 132 + the chat file storage unit root (каталог CHAT_FILES_DIR).
  // 134 = 133 + the Web Push unit root (VAPID из env/файла, без сети).
  // 135 = 134 + the chat HTTP root (маршруты /api/v1/chat на живом сервере).
  // 137 = 135 + the server error sink unit root (миграция 051: автоловля
  // ошибок сервера) and the release-push outbox unit root (очередь уведомлений
  // «нужно выпустить обновление»). Оба корня чистые: сеть и база подменены.
  // 138 = 137 + the plan items schema root (миграция 052: таблица
  // bug_plan_items и пометки plan_state/plan_item_id у сообщения).
  // 139 = 138 + the plan rules unit root (заголовок пункта, разбор ответа
  // модели и статус пункта — без базы и сети).
  // 140 = 139 + the plan store DB root (readPlan, plan.start/plan.drop,
  // исключение пожеланий из списка жалоб).
  // 141 = 140 + the task lease DB root (атомарный claim общего слота активной
  // задачи служб жалоб, миграция 053).
  // 143 = 141 + the bug service pause unit root (пауза службы жалоб: приём,
  // квитанции, переключение) и its db root (миграция 054).
  // 145 = 143 + the exact fingerprint/quarantine unit root (нормализация,
  // классификатор шума, recover) and its db root (миграция 055: repeat_count,
  // repeats, bug_quarantine).
  // 146 = 145 + the bulk bug operations unit root (Task 7: один id на набор,
  // частичный результат; база и сеть подменены).
  // 148 = 146 + the manual pack run unit root (договор заявки bug_runs) и its
  // db root (одна активная заявка, пауза, права, отмена — миграция 056).
  // 149 = 148 + the release rollback unit root (заявка на откат тестовой
  // версии: правила тела, вид ответа; миграция 059).
  // 150 = 149 + the HTTP keep-alive timeout unit root (жалоба №97: таймауты
  // сервера согласованы с Caddy, иначе прокси отдаёт 502 на POST).
  assert.equal(discovery.roots.length, 150);
  assert.ok(discovery.roots.some(item => item.file === 'tests/chat-rules.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/chat-store.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/chat-files.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/chat-push.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/error-sink.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/bug-push.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/chat-http.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/bug-group-actions.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/bug-events.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/bug-events-schema.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/bug-groups-schema.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/bug-store-events.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/bug-publish-state.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/bug-rules.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/bug-dedupe-quarantine.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/bug-dedupe-quarantine-db.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/lobby-sections-rules.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/v2-lobby-sections-db.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/archive-gai-mask.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/v2-shift-member-rights-db.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/presence-rules.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/game-visibility.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/v2-presence-db.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/change-feed.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/shift-lobby-rules.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/v2-shift-join-db.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/change-feed-db.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/line-status-mirror-db.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/snapshot-cache.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/snapshot-text.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/moscow-time.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/isolated-db-s26-fixtures.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/v2-truck-transfer-db.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/v2-detached-completion-db.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/v2-line-operations-db.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/v2-shift-close-db.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/replica-materialize-parallel-shifts.test.mjs'));
  assert.ok(manifest.harnessFixtures.includes('tests/fixtures/marker-tamper.test.mjs'));
  assert.ok(manifest.harnessFixtures.includes('tests/fixtures/isolated-db-process.test.mjs'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/isolated-db-env.test.mjs' && item.kind === 'harness-contract'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/isolated-db-process.test.mjs' && item.kind === 'harness-contract'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/isolated-db-http-tree.test.mjs' && item.kind === 'harness-contract' && item.discovery === 'harness-contract'));
  assert.ok(discovery.roots.some(item => item.file === 'tests/isolated-db-lifecycle.test.mjs' && item.kind === 'harness-contract' && item.discovery === 'harness-contract'));
  // migration-registry needs CREATE DATABASE/TEMPLATE and the 025 role boundary,
  // which a db child (samosval_test_app, DML only) never receives: it is a
  // harness contract, not a db root. The root count itself is unchanged.
  assert.ok(discovery.roots.some(item => item.file === 'tests/migration-registry.test.mjs' && item.kind === 'harness-contract' && item.discovery === 'harness-contract'));
  assert.deepEqual(manifest.entries.find(item => item.file === 'tests/migration-registry.test.mjs').env, ['bootstrap-url']);
});

test('recursive discovery reports an unexpected nested root but excludes only a registered fixture', async () => {
  const root = await fixture({
    'tests/root.test.mjs': "import test from 'node:test';\n",
    'tests/generated/new.test.mjs': "import test from 'node:test';\n",
    'tests/fixtures/registered.test.mjs': "import test from 'node:test';\n"
  });
  const discovery = await discoverTests(root, { harnessFixtures: ['tests/fixtures/registered.test.mjs'] });
  assert.deepEqual(discovery.roots.map(item => item.file), ['tests/generated/new.test.mjs', 'tests/root.test.mjs']);
  await assert.rejects(loadManifest({ manifestVersion: 1, entries: [], harnessFixtures: ['tests/fixtures/registered.test.mjs'] }, { serverDirectory: root, discovered: discovery.roots }), /missing root entry.*generated\/new/i);
});

test('typed import graph propagates multiline execFile HTTP child from an imported helper', async () => {
  const root = await fixture({
    'tests/http.test.mjs': "import '../src/start-api.mjs';\n",
    'src/start-api.mjs': "import { execFile } from 'node:child_process';\n" + "exec" + "File(\n process.execPath,\n ['src/index.mjs']\n);\n"
  });
  const [entry] = (await discoverTests(root)).roots;
  assert.equal(entry.kind, 'db');
  assert.equal(entry.discovery, 'indirect-http');
  assert.deepEqual(entry.consumers, ['src/start-api.mjs:http-child']);
});

test('audited classification cannot erase a newly injected DB signal', async () => {
  const root = await fixture({ 'tests/a.test.mjs': "import test from 'node:test';\nconst url = process.env." + "TEST_DATABASE_URL;\n" });
  const [scanned] = (await discoverTests(root)).roots;
  const entry = { file: 'tests/a.test.mjs', kind: 'unit', discovery: 'pure-import', consumers: [] };
  entry.reason = canonicalReason(entry);
  await assert.rejects(loadManifest({ manifestVersion: 1, entries: [entry], harnessFixtures: [] }, { serverDirectory: root, discovered: [scanned] }), /classification drift.*db\/direct|consumer drift.*db-env/i);
});

test('consumer signature drift blocks manifest preflight independently of kind equality', async () => {
  const root = await fixture({ 'tests/a.test.mjs': "import " + "pg from 'pg';\n" });
  const [scanned] = (await discoverTests(root)).roots;
  const entry = {
    file: 'tests/a.test.mjs', kind: 'db', discovery: 'direct', consumers: ['tests/a.test.mjs:db-env'],
    baseline: 'S24', migrationsThrough: null, customSchema: [], importTables: [], fixtures: [], env: [], timeoutMs: 30_000, serial: false, exclusive: false, allowedSkips: []
  };
  entry.reason = canonicalReason(entry);
  await assert.rejects(loadManifest({ manifestVersion: 1, entries: [entry], harnessFixtures: [] }, { serverDirectory: root, discovered: [scanned] }), /consumer drift.*pg/i);
});

test('unregistered nested future root is never silently excluded', async () => {
  const root = await fixture({ 'tests/future/s26.test.mjs': "import test from 'node:test';\n" });
  const discovery = await discoverTests(root);
  assert.deepEqual(discovery.roots.map(item => item.file), ['tests/future/s26.test.mjs']);
});

test('filesystem discovery sees an untracked nested root inside a git repository', async () => {
  const root = await fixture({ 'tests/tracked.test.mjs': "import test from 'node:test';\n" });
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  await run('git', ['init'], { cwd: root });
  await run('git', ['add', 'tests/tracked.test.mjs'], { cwd: root });
  await mkdir(join(root, 'tests', 'generated'), { recursive: true });
  await writeFile(join(root, 'tests', 'generated', 'untracked.test.mjs'), "import test from 'node:test';\n");
  const discovery = await discoverTests(root);
  assert.deepEqual(discovery.roots.map(item => item.file), ['tests/generated/untracked.test.mjs', 'tests/tracked.test.mjs']);
});

test('audited dependency is scanned and fails when its typed signature drifts', async () => {
  const root = await fixture({
    'tests/updater.test.mjs': "import test from 'node:test'; im" + "port '../updater/agent.mjs';\n",
    'updater/agent.mjs': "import " + "pg from 'pg';\nconst db = process.env." + "POSTGRES_DB;\n"
  });
  const audit = { 'tests/updater.test.mjs': { dependency: '../updater/agent.mjs', expectedConsumers: ['updater/agent.mjs:db-env', 'updater/agent.mjs:pg'], id: 'updater-release-only' } };
  const [entry] = (await discoverTests(root, { auditedDependencies: audit })).roots;
  assert.deepEqual(entry.consumers, ['audit:updater-release-only']);
  await writeFile(join(root, 'updater', 'agent.mjs'), "import " + "pg from 'pg';\nimport { execFile } from 'node:child_process';\nconst db = process.env." + "POSTGRES_DB;\n" + "exec" + "File(process.execPath, ['src/index.mjs']);\n");
  await assert.rejects(discoverTests(root, { auditedDependencies: audit }), /audited dependency drift.*updater-release-only.*http-child/i);
});

test('literal dynamic pg and local helper imports propagate typed consumers', async () => {
  const dynamicKeyword = ['im', 'port'].join('');
  const root = await fixture({
    'tests/dynamic.test.mjs': `await ${dynamicKeyword}('pg');\nawait ${dynamicKeyword}('../src/helper.mjs');\n`,
    'src/helper.mjs': "const db = process.env." + "TEST_DATABASE_URL;\n"
  });
  const [entry] = (await discoverTests(root)).roots;
  assert.deepEqual(entry.consumers, ['src/helper.mjs:db-env', 'tests/dynamic.test.mjs:pg']);
  await writeFile(join(root, 'tests', 'dynamic.test.mjs'), `const helperName = '../src/helper.mjs'; await ${dynamicKeyword}(helperName);\n`);
  await assert.rejects(discoverTests(root), /nonliteral dynamic import/i);
});

test('hardcoded database audit rejects count drift', async () => {
  const root = await fixture({ 'src/guard.mjs': "export const name = 'samosval_test';\n" });
  const allowlist = [{ file: 'src/guard.mjs', pattern: 'samosval_test', expectedCount: 1, reason: 'reserved-name guard' }];
  assert.equal((await auditHardcodedDatabaseNames(root, allowlist)).matches.length, 1);
  await writeFile(join(root, 'src', 'guard.mjs'), "export const names = ['samosval_test', 'samosval_test'];\n");
  await assert.rejects(auditHardcodedDatabaseNames(root, allowlist), /count drift.*src\/guard\.mjs/i);
});
