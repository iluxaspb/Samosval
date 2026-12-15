// Регрессионный тест (1.7.10): Firebase SDK не загружается в рабочей версии.
// Раньше shell.html грузил vendor/firebase-*-compat-10.8.0.js, а
// 00-config-state.js безусловно вызывал firebase.initializeApp(...) и
// db.enablePersistence(...) — в логе владельца это давало
// «Firestore 10.8.0 multi-tab persistence» на телефоне.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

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
// Тест проверяет чистый расчёт путей сборщика (input_paths/asset_paths/
// build_id_for) без build(), sync_pwa() и без чтения старых артефактов.
test('сборщик исключает из inputs и assets только firebase-storage, не трогая migration-export', () => {
  const storage = 'working-test/vendor/firebase-storage-compat-10.8.0.js';
  const probeBuildId = '0000000000000000';
  const probeBuildDir = path.join(root, 'working-test', 'build', probeBuildId);
  const env = { ...process.env };
  delete env.DISPLAY;
  delete env.WAYLAND_DISPLAY;
  const py = `
import importlib.util, json, sys
from pathlib import Path
root = Path(sys.argv[1])
probe = Path(sys.argv[2])
spec = importlib.util.spec_from_file_location('wt_builder_pure', root / 'tools' / 'build-working-test.py')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
modules = json.loads((root / 'working-test' / 'modules.json').read_text(encoding='utf-8'))
def rel(paths):
    return [p.relative_to(mod.ROOT).as_posix() for p in paths]
inputs = mod.input_paths()
assets = mod.asset_paths(probe, modules)
print(json.dumps({
    'excluded': sorted(mod.EXCLUDED),
    'inputs': rel(inputs),
    'assets': rel(assets),
    'build_id': mod.build_id_for(inputs),
    'build_id_again': mod.build_id_for(inputs),
}, ensure_ascii=False))
`;
  const actual = JSON.parse(execFileSync('python3', ['-c', py, root, probeBuildDir], {
    cwd: root, encoding: 'utf8', env
  }).trim());

  const walk = relDir => {
    const absDir = path.join(root, relDir);
    if (!existsSync(absDir)) return [];
    const out = [];
    const visit = (abs, rel) => {
      for (const entry of readdirSync(abs, { withFileTypes: true })) {
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        const childAbs = path.join(abs, entry.name);
        if (entry.isDirectory()) visit(childAbs, childRel);
        else if (entry.isFile()) out.push(childRel);
      }
    };
    visit(absDir, relDir);
    return out;
  };
  const excluded = new Set([storage]);
  const selected = dirs => dirs
    .flatMap(d => walk(`working-test/${d}`))
    .filter(p => !excluded.has(p));

  const expectedInputs = [
    'working-test/modules.json',
    'tools/build-working-test.py',
    ...walk('working-test/source').filter(p => /\.(js|css|html)$/.test(p)),
    'working-test/src/pwa.js',
    'manifest-working-test.webmanifest',
    'working-test/app-map.json',
    ...selected(['tabel-v2', 'tabel', 'synology', 'vendor', 'icons'])
  ].sort();

  const modules = JSON.parse(readFileSync(path.join(root, 'working-test', 'modules.json'), 'utf8'));
  const expectedAssets = [
    'index-working-test.html',
    'manifest-working-test.webmanifest',
    'working-test/app-map.json',
    ...selected(['src', 'tabel-v2', 'tabel', 'synology', 'vendor', 'icons']),
    ...modules.modules
      .filter(m => m.kind !== 'style')
      .map(m => `working-test/build/${probeBuildId}/${m.name}.js`)
  ].sort();

  assert.deepEqual(actual.excluded, [storage], 'список исключений сборщика — ровно firebase-storage');
  assert.equal(new Set(actual.inputs).size, actual.inputs.length, 'inputs без дублей');
  assert.equal(new Set(actual.assets).size, actual.assets.length, 'assets без дублей');
  assert.ok(!actual.inputs.includes(storage), 'firebase-storage не должен входить в inputs');
  assert.ok(!actual.assets.includes(storage), 'firebase-storage не должен входить в assets');
  assert.deepEqual([...actual.inputs].sort(), expectedInputs, 'inputs: полный набор путей совпадает с точным списком');
  assert.deepEqual([...actual.assets].sort(), expectedAssets, 'assets: полный набор путей совпадает с точным списком');

  for (const name of ['app', 'auth', 'firestore']) {
    const lib = `working-test/vendor/firebase-${name}-compat-10.8.0.js`;
    assert.ok(existsSync(path.join(root, lib)), `${lib} остаётся в репозитории`);
    assert.ok(actual.inputs.includes(lib), `firebase-${name} нужен migration-export.html и должен остаться в inputs`);
    assert.ok(actual.assets.includes(lib), `firebase-${name} нужен migration-export.html и должен остаться в assets`);
  }
  assert.ok(existsSync(path.join(root, storage)), 'исходник firebase-storage не удаляется из vendor');
  assert.equal(statSync(path.join(root, storage)).size, 40329, 'исходник firebase-storage цел (40 329 Б)');
  const license = path.join(root, 'working-test', 'vendor', 'Firebase-LICENSE.txt');
  assert.ok(existsSync(license) && statSync(license).size > 0, 'лицензия Firebase остаётся');

  const migration = readFileSync(path.join(root, 'working-test', 'synology', 'migration-export.html'), 'utf8');
  const migrationScripts = [...migration.matchAll(/<script[^>]+src="([^"]+)"/g)].map(m => m[1]);
  for (const name of ['app', 'auth', 'firestore']) {
    const ref = `../vendor/firebase-${name}-compat-10.8.0.js`;
    assert.ok(migrationScripts.includes(ref), `migration-export.html по-прежнему подключает firebase-${name}`);
  }
  assert.ok(!migrationScripts.some(src => src.includes('firebase-storage-compat')),
    'migration-export.html не подключает firebase-storage скриптом');

  assert.match(actual.build_id, /^[0-9a-f]{16}$/, 'чистый расчёт build id возвращает 16 hex-символов');
  assert.equal(actual.build_id, actual.build_id_again, 'чистый расчёт build id детерминирован');
});
