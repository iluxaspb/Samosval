// Регрессионный тест (1.7.10): Firebase SDK не загружается в рабочей версии.
// Раньше shell.html грузил vendor/firebase-*-compat-10.8.0.js, а
// 00-config-state.js безусловно вызывал firebase.initializeApp(...) и
// db.enablePersistence(...) — в логе владельца это давало
// «Firestore 10.8.0 multi-tab persistence» на телефоне.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, mkdirSync, cpSync, rmSync, appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';

const here = path.dirname(fileURLToPath(import.meta.url));
const sourceDir = path.resolve(here, '..');
const root = path.resolve(sourceDir, '../..');

test('shell.html не грузит Firebase SDK', () => {
  const shell = readFileSync(path.join(sourceDir, 'shell.html'), 'utf8');
  const scriptMatches = shell.match(/<script[^>]+src="[^"]*firebase[^"]*"/gi) || [];
  assert.deepEqual(scriptMatches, [], 'в shell.html не должно быть firebase-скриптов: ' + scriptMatches.join(', '));
  assert.ok(!shell.includes('firebase-app-compat'), 'vendor/firebase-app-compat не должен подключаться');
  assert.ok(!shell.includes('firebase-auth-compat'), 'vendor/firebase-auth-compat не должен подключаться');
  assert.ok(!shell.includes('firebase-firestore-compat'), 'vendor/firebase-firestore-compat не должен подключаться');
});

test('собранный вход (если есть) не грузит Firebase SDK', () => {
  const built = path.join(root, 'index-working-test.html');
  if (!existsSync(built)) return; // сборки ещё нет — проверяем только исходник
  const html = readFileSync(built, 'utf8');
  const scriptMatches = html.match(/<script[^>]+src="[^"]*firebase[^"]*"/gi) || [];
  assert.deepEqual(scriptMatches, [], 'в собранном index-working-test.html не должно быть firebase-скриптов');
});

// Регрессионный тест (очистка 2026-11-23): репликация Firebase→Ubuntu и
// телеметрия firebase-traffic-* удалены — Ubuntu единственный сервер данных.
test('модули репликации и телеметрии Firebase удалены', () => {
  const removed = [
    'core/23-replica.js',
    'core/23-replica.test.mjs',
    'features/firebase-traffic-hook.js',
    'features/firebase-traffic-inference.js',
    'features/firebase-traffic-dashboard.js'
  ];
  for (const rel of removed) {
    assert.ok(!existsSync(path.join(sourceDir, rel)), rel + ' должен быть удалён');
  }
  const modules = JSON.parse(readFileSync(path.join(sourceDir, '..', 'modules.json'), 'utf8'));
  for (const module of modules.modules) {
    const sources = (module.parts || module.sources || []).map(p => p.source || p);
    for (const src of sources) {
      assert.ok(!/firebase-traffic/.test(src), 'modules.json не должен ссылаться на firebase-traffic: ' + src);
      assert.ok(src !== 'core/23-replica.js', 'modules.json не должен подключать 23-replica.js');
    }
  }
  const shell = readFileSync(path.join(sourceDir, 'shell.html'), 'utf8');
  assert.ok(!/TEST-MODULE:firebase-traffic/.test(shell), 'в shell.html не должно быть маркеров firebase-traffic');
  const subscriptions = readFileSync(path.join(sourceDir, 'core/04-subscriptions.js'), 'utf8');
  assert.ok(!subscriptions.includes('startReplica'), 'вызов startReplica() удалён');
  assert.ok(!/FirebaseTraffic/.test(subscriptions), 'вызовы FirebaseTraffic* удалены');
  const built = path.join(root, 'index-working-test.html');
  if (existsSync(built)) {
    const html = readFileSync(built, 'utf8');
    assert.ok(!/firebase-traffic|23-replica|startReplica/.test(html), 'собранная страница не должна содержать удалённые модули');
  }
});

test('00-config-state.js не инициализирует Firebase безусловно', () => {
  const config = readFileSync(path.join(sourceDir, 'core/00-config-state.js'), 'utf8');
  const initPattern = /firebase\s*\.\s*initializeApp\s*\(/;
  assert.ok(!initPattern.test(config), 'безусловный firebase.initializeApp(...) удалён');
  assert.ok(!/enablePersistence\s*\(/.test(config), 'db.enablePersistence(...) удалён');
  assert.ok(!/workingFirebaseApp\.auth\s*\(/.test(config), 'auth больше не берётся из Firebase-приложения');
});

test('обращения firebase.* в активном коде — только за флагом SDK', () => {
  const files = [
    'core/04-subscriptions.js',
    'core/19-navigation.js',
    'core/15-shifts.js',
    'features/auto-backup.js'
  ];
  for (const rel of files) {
    const text = readFileSync(path.join(sourceDir, rel), 'utf8');
    const lines = text.split('\n');
    lines.forEach((line, i) => {
      if (!/firebase\.firestore\.|firebase\.app\s*\(/.test(line)) return;
      // Упоминание допустимо только под защитой флага FIREBASE_SDK_PRESENT.
      assert.ok(
        line.includes('FIREBASE_SDK_PRESENT') || text.includes('FIREBASE_SDK_PRESENT && typeof firebase'),
        `${rel}:${i + 1} обращение к firebase.* без защиты FIREBASE_SDK_PRESENT: ${line.trim().slice(0, 100)}`
      );
    });
  }
});

test('firebaseConfig остаётся для localStorage-ключей (projectId)', () => {
  const config = readFileSync(path.join(sourceDir, 'core/00-config-state.js'), 'utf8');
  assert.ok(/const firebaseConfig/.test(config), 'firebaseConfig объявлен');
  assert.ok(/projectId:\s*"samosval-test"/.test(config), 'projectId сохранён для ключей хранилища');
});

test('modules.json не содержит встроенных патчей', () => {
  const modules = JSON.parse(readFileSync(path.join(sourceDir, '..', 'modules.json'), 'utf8'));
  const names = modules.modules.map(m => m.name);
  assert.ok(!names.includes('built-in-patches'), 'модуль built-in-patches удалён');
});

// №36: из пользовательского комплекта исключается только firebase-storage
// (его не подключает ни одна страница). app/auth/firestore нужны странице
// synology/migration-export.html, лицензия и исходник остаются в репозитории.
test('сборщик исключает из inputs и assets только firebase-storage, не трогая migration-export', () => {
  const tempRoot = existsSync('/tmp/opencode') ? '/tmp/opencode' : os.tmpdir();
  const tmp = mkdtempSync(path.join(tempRoot, 'p36-firebase-'));
  const build = dir => {
    const env = { ...process.env };
    delete env.DISPLAY;
    delete env.WAYLAND_DISPLAY;
    const out = execFileSync('python3', ['tools/build-working-test.py'], {
      cwd: dir, encoding: 'utf8', env
    });
    return JSON.parse(out.trim().split('\n').at(-1));
  };
  try {
    mkdirSync(path.join(tmp, 'tools'), { recursive: true });
    cpSync(path.join(root, 'tools', 'build-working-test.py'), path.join(tmp, 'tools', 'build-working-test.py'));
    cpSync(path.join(root, 'manifest-working-test.webmanifest'), path.join(tmp, 'manifest-working-test.webmanifest'));
    cpSync(path.join(root, 'working-test'), path.join(tmp, 'working-test'), {
      recursive: true,
      filter: src => !src.startsWith(path.join(root, 'working-test', 'build'))
    });

    const first = build(tmp);
    const manifest = JSON.parse(readFileSync(path.join(tmp, 'working-test', 'build-manifest.json'), 'utf8'));
    const urls = manifest.assets.map(a => a.url);
    assert.ok(!urls.includes('./working-test/vendor/firebase-storage-compat-10.8.0.js'),
      'firebase-storage не должен входить в assets');
    for (const name of ['app', 'auth', 'firestore']) {
      assert.ok(urls.includes(`./working-test/vendor/firebase-${name}-compat-10.8.0.js`),
        `firebase-${name} нужен migration-export.html и должен остаться в assets`);
    }
    assert.ok(existsSync(path.join(tmp, 'working-test', 'vendor', 'firebase-storage-compat-10.8.0.js')),
      'исходник firebase-storage не удаляется из vendor');
    assert.ok(existsSync(path.join(tmp, 'working-test', 'vendor', 'Firebase-LICENSE.txt')),
      'лицензия Firebase остаётся');
    const sw = readFileSync(path.join(tmp, 'sw-working-test.js'), 'utf8');
    const records = JSON.parse(sw.match(/^const RECORDS = (\[.*\]);$/m)[1]);
    assert.deepEqual(records, manifest.assets, 'RECORDS SW совпадает с assets');
    assert.ok(!records.some(r => r.url.includes('firebase-storage-compat')),
      'firebase-storage не должен входить в RECORDS');
    const html = readFileSync(path.join(tmp, 'index-working-test.html'), 'utf8');
    assert.ok(!/<script[^>]+src="[^"]*firebase[^"]*"/i.test(html), 'вход не грузит Firebase SDK');
    const migration = readFileSync(path.join(tmp, 'working-test', 'synology', 'migration-export.html'), 'utf8');
    for (const name of ['app', 'auth', 'firestore']) {
      assert.ok(migration.includes(`../vendor/firebase-${name}-compat-10.8.0.js`),
        `migration-export.html по-прежнему подключает firebase-${name}`);
    }

    appendFileSync(path.join(tmp, 'working-test', 'vendor', 'firebase-storage-compat-10.8.0.js'), '\n// probe excluded\n');
    const second = build(tmp);
    assert.equal(second.build, first.build,
      'изменение исключённого firebase-storage не должно менять build id');
    appendFileSync(path.join(tmp, 'working-test', 'tabel-v2', 'material-transfer.mjs'), '\n// probe active\n');
    const third = build(tmp);
    assert.notEqual(third.build, first.build,
      'изменение рабочего ресурса material-transfer.mjs должно менять build id');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
