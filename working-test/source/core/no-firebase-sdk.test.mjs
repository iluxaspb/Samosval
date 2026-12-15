// Регрессионный тест (1.7.10): Firebase SDK не загружается в рабочей версии.
// Раньше shell.html грузил vendor/firebase-*-compat-10.8.0.js, а
// 00-config-state.js безусловно вызывал firebase.initializeApp(...) и
// db.enablePersistence(...) — в логе владельца это давало
// «Firestore 10.8.0 multi-tab persistence» на телефоне.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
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
// №37: из комплекта исключаются 24 служебных материала tabel/tabel-v2
// (документация, тесты, старые фото, патчи, правила, утилита, данные).
// №38: старый каталог working-test/tabel/ (35 файлов первого поколения
// табеля, включая заглушку plugin.js) отделён от действующего комплекта.
// Перечни заданы здесь независимо и не считываются из сборщика.
// Тест проверяет чистый расчёт путей сборщика (input_paths/asset_paths/
// build_id_for) без build(), sync_pwa() и без чтения старых артефактов.
test('сборщик исключает из inputs и assets служебные файлы №36–37 и весь старый каталог tabel №38, не трогая migration-export, tabel-v2 и нужные ресурсы', () => {
  const storage = 'working-test/vendor/firebase-storage-compat-10.8.0.js';
  const service37 = [
    ['working-test/tabel-v2/FIREBASE-SETUP.md', 3730],
    ['working-test/tabel-v2/PLAN-2026-10-28.txt', 93498],
    ['working-test/tabel-v2/README.md', 22127],
    ['working-test/tabel-v2/request-address.test.mjs', 1982],
    ['working-test/tabel/ACCEPTANCE.md', 9462],
    ['working-test/tabel/CHANGED_FILES.txt', 4286],
    ['working-test/tabel/CHANGELOG.md', 2767],
    ['working-test/tabel/ETALON_PERVOGO_LISTA.jpg', 346562],
    ['working-test/tabel/PROTECTED_CHANGES.md', 4804],
    ['working-test/tabel/README.md', 8503],
    ['working-test/tabel/SPECIFICATION.md', 66150],
    ['working-test/tabel/firestore.sandbox.rules', 7381],
    ['working-test/tabel/prepare-protected-diffs.py', 4767],
    ['working-test/tabel/proposals/FIREBASE-READINESS-20261027.md', 5937],
    ['working-test/tabel/proposals/firebase-integration-NOT-APPLIED.patch', 12055],
    ['working-test/tabel/proposals/firebase-live-deployment.json', 1456],
    ['working-test/tabel/proposals/firebase-live-integration.patch', 17911],
    ['working-test/tabel/proposals/firebase-published-confirmation-20261027.jpg', 41488],
    ['working-test/tabel/proposals/firestore.integrated-emulator.rules', 27896],
    ['working-test/tabel/proposals/firestore.live-before-20261027.rules', 12334],
    ['working-test/tabel/proposals/firestore.live-integrated.rules', 29436],
    ['working-test/tabel/releases/3.4.16-files.txt', 1933],
    ['working-test/tabel/releases/3.4.16.md', 3308],
    ['working-test/tabel/test-results.json', 515]
  ];
  const service37Paths = service37.map(([p]) => p);
  const oldCode38 = [
    ['working-test/tabel/app.mjs', 8785],
    ['working-test/tabel/catalog.mjs', 3248],
    ['working-test/tabel/domain.mjs', 13546],
    ['working-test/tabel/editor.mjs', 28131],
    ['working-test/tabel/entry.mjs', 1025],
    ['working-test/tabel/forms.mjs', 8573],
    ['working-test/tabel/plugin.js', 124],
    ['working-test/tabel/report.mjs', 4202],
    ['working-test/tabel/request.mjs', 4311],
    ['working-test/tabel/service.mjs', 14588],
    ['working-test/tabel/settings.mjs', 9673],
    ['working-test/tabel/shift.mjs', 13894],
    ['working-test/tabel/storage-core.mjs', 14500],
    ['working-test/tabel/tabel.css', 8325],
    ['working-test/tabel/ui.mjs', 3094]
  ];
  const oldCode38Paths = oldCode38.map(([p]) => p);
  const oldTabelPaths = [...service37Paths.filter(p => p.startsWith('working-test/tabel/')), ...oldCode38Paths];
  const excludedPaths = [storage, ...service37Paths];
  const excludedForSets = new Set([storage, ...service37Paths, ...oldCode38Paths]);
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
  const selected = dirs => dirs
    .flatMap(d => walk(`working-test/${d}`))
    .filter(p => !excludedForSets.has(p));

  // №37–38: сначала фиксируем лишние файлы в каждом наборе, чтобы RED был
  // однозначным: служебные материалы и весь старый каталог tabel не должны
  // попадать ни в inputs, ни в assets.
  const leftovers = {
    inputs: actual.inputs.filter(p => oldTabelPaths.includes(p)).sort(),
    assets: actual.assets.filter(p => oldTabelPaths.includes(p)).sort()
  };
  assert.deepEqual(leftovers, { inputs: [], assets: [] },
    `№38: старый каталог tabel остаётся в наборах сборщика (inputs: ${leftovers.inputs.length}, assets: ${leftovers.assets.length})`);

  const shellSource = readFileSync(path.join(sourceDir, 'shell.html'), 'utf8');
  assert.ok(!/id=["']tabel-plugin["']/.test(shellSource),
    'shell.html не подключает старую заглушку tabel-plugin');
  assert.ok(!/working-test\/tabel\/plugin\.js/.test(shellSource),
    'shell.html не ссылается на working-test/tabel/plugin.js');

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

  assert.deepEqual(actual.excluded, [...excludedPaths].sort(),
    'список исключений сборщика — ровно firebase-storage и 24 согласованных материала №37');
  assert.equal(new Set(actual.inputs).size, actual.inputs.length, 'inputs без дублей');
  assert.equal(new Set(actual.assets).size, actual.assets.length, 'assets без дублей');
  assert.ok(!actual.inputs.includes(storage), 'firebase-storage не должен входить в inputs');
  assert.ok(!actual.assets.includes(storage), 'firebase-storage не должен входить в assets');
  for (const rel of service37Paths) {
    assert.ok(!actual.inputs.includes(rel), `${rel} не должен входить в inputs`);
    assert.ok(!actual.assets.includes(rel), `${rel} не должен входить в assets`);
  }
  for (const rel of oldTabelPaths) {
    assert.ok(!actual.inputs.includes(rel), `${rel} не должен входить в inputs`);
    assert.ok(!actual.assets.includes(rel), `${rel} не должен входить в assets`);
  }
  assert.ok(!actual.inputs.some(p => p.startsWith('working-test/tabel/')),
    'из inputs исключён весь каталог старого поколения tabel/');
  assert.ok(!actual.assets.some(p => p.startsWith('working-test/tabel/')),
    'из assets исключён весь каталог старого поколения tabel/');
  assert.deepEqual([...actual.inputs].sort(), expectedInputs, 'inputs: полный набор путей совпадает с точным списком');
  assert.deepEqual([...actual.assets].sort(), expectedAssets, 'assets: полный набор путей совпадает с точным списком');

  // №36: три нужные библиотеки и лицензия остаются в репозитории и наборах.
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

  // №37: 24 файла остаются на диске в репозитории, их байты не меняются.
  let service37Bytes = 0;
  for (const [rel, size] of service37) {
    const abs = path.join(root, rel);
    assert.ok(existsSync(abs), `${rel} остаётся в репозитории и не удаляется с диска`);
    assert.equal(statSync(abs).size, size, `${rel}: размер исходника не изменился (${size} Б)`);
    service37Bytes += size;
  }
  assert.equal(service37Bytes, 730288, 'суммарный размер 24 служебных материалов — 730 288 Б');

  // №38: 15 файлов старого поколения табеля остаются в репозитории, их байты
  // не меняются, а заглушка plugin.js цела и по-прежнему пуста.
  let oldCode38Bytes = 0;
  for (const [rel, size] of oldCode38) {
    const abs = path.join(root, rel);
    assert.ok(existsSync(abs), `${rel} остаётся в репозитории и не удаляется с диска`);
    assert.equal(statSync(abs).size, size, `${rel}: размер исходника не изменился (${size} Б)`);
    oldCode38Bytes += size;
  }
  assert.equal(oldCode38Bytes, 136019, 'суммарный размер 15 файлов старого поколения — 136 019 Б');
  const pluginBytes = readFileSync(path.join(root, 'working-test/tabel/plugin.js'));
  assert.equal(pluginBytes.length, 124, 'старая заглушка plugin.js цела (124 Б)');
  assert.equal(createHash('sha256').update(pluginBytes).digest('hex'),
    '9ab13bc8c55d2901181a5592e24bf4c861c0cfedf8010e0eb511a2be6c216fb3',
    'sha256 старой заглушки plugin.js не изменился');
  const oldCatalogFiles = walk('working-test/tabel');
  assert.equal(oldCatalogFiles.length, 35, 'в старом каталоге tabel ровно 35 файлов');
  assert.equal(oldCatalogFiles.reduce((sum, rel) => sum + statSync(path.join(root, rel)).size, 0),
    744970, 'суммарный размер старого каталога tabel — 744 970 Б');

  // №37–38: нужные ресурсы не потеряны; фильтр не отключает проверку ресурсов и
  // не выкидывает все .md/.json/.txt подряд (vendor/README.md и sources.json,
  // лицензии, view.html, app-map.json, иконки, рабочие модули tabel-v2).
  const neededBoth = [
    'working-test/vendor/README.md',
    'working-test/vendor/sources.json',
    'working-test/vendor/Caveat-OFL.txt',
    'working-test/vendor/ExcelJS-LICENSE.txt',
    'working-test/vendor/Firebase-LICENSE.txt',
    'working-test/vendor/html2pdf-LICENSE.txt',
    'working-test/tabel-v2/view.html',
    'working-test/tabel-v2/entry.mjs',
    'working-test/tabel-v2/workspace.mjs',
    'working-test/tabel-v2/workspace.css',
    'working-test/tabel-v2/ui.css',
    'working-test/tabel-v2/material-transfer.mjs',
    'working-test/synology/migration-export.html',
    'working-test/synology/migration-export.mjs',
    'working-test/synology/line-transport.mjs',
    'working-test/synology/migration-snapshot.mjs',
    'working-test/icons/icon-monochrome-192.png',
    'working-test/app-map.json'
  ];
  for (const rel of neededBoth) {
    assert.ok(existsSync(path.join(root, rel)), `${rel} остаётся на диске`);
    assert.ok(actual.inputs.includes(rel), `${rel} остаётся в inputs`);
    assert.ok(actual.assets.includes(rel), `${rel} остаётся в assets`);
  }
  for (const rel of ['working-test/modules.json', 'working-test/src/pwa.js', 'manifest-working-test.webmanifest']) {
    assert.ok(actual.inputs.includes(rel), `${rel} остаётся в inputs`);
  }
  for (const rel of ['index-working-test.html', 'working-test/src/storage.js', 'manifest-working-test.webmanifest']) {
    assert.ok(actual.assets.includes(rel), `${rel} остаётся в assets`);
  }

  assert.match(actual.build_id, /^[0-9a-f]{16}$/, 'чистый расчёт build id возвращает 16 hex-символов');
  assert.equal(actual.build_id, actual.build_id_again, 'чистый расчёт build id детерминирован');
});
