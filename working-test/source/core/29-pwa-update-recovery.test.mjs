// Контракт починки «зависшего» обновления working-test (1.6.3).
// Проверяется по файлам исходников без DOM и сети: таймауты и дедлайн в
// service worker, приём полного воркера по фактической версии в обеих копиях
// pwa.js, синхронность двух копий pwa.js и рабочая страница восстановления.
// Обязан падать на старых файлах и проходить после правок.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const read = rel => readFileSync(path.join(root, rel), 'utf8');

const sw = read('working-test/source/service-worker.js');
const sourcePwa = read('working-test/source/src/pwa.js');
const buildPwa = read('working-test/src/pwa.js');
const recovery = read('update-working-test.html');

// (контекст вырезания waitForVerifiedBuild удалён вместе с функцией в 1.8.4)
// где сверка version === expected (например, waitForActivation) — они остаются.
const waitBody = text => {
  const match = text.match(/function\s+waitForVerifiedBuild\s*\([^)]*\)\s*\{([\s\S]*?)\n {2}\}/);
  assert.ok(match, 'не найдена функция waitForVerifiedBuild');
  return match[1];
};

test('service worker: запрос на скачивание с таймаутом и повторами', () => {
  assert.match(sw, /AbortController/, 'нужен AbortController для отмены запроса');
  assert.match(sw, /fetchWithTimeout/, 'нужна функция fetchWithTimeout');
  assert.match(sw, /30000/, 'нужен таймаут запроса 30 с');
  assert.match(sw, /400\s*\*\s*\(?attempt/, 'нужна пауза 400*attempt между попытками');
});

test('service worker: общий дедлайн установки заканчивается ошибкой, а не зависанием', () => {
  assert.match(sw, /240000/, 'нужен общий дедлайн установки 240 с');
  assert.match(sw, /Promise\.race/, 'нужен Promise.race между работой установки и таймером');
  assert.match(sw, /caches\.delete\(CACHE\)/, 'при сбое установки неполный кэш обязан удаляться');
});

test('страница сама включает уже скачанную сборку, но не ждёт её вручную (обе копии)', () => {
  // С 1.8.4 страница не скачивает сборку сама и не ждёт её (waitForVerifiedBuild
  // удалён). Но браузер не всегда активирует новый воркер после skipWaiting в
  // install: он оставался в waiting, а приложение работало на старом кэше
  // (жалоба №13, 02.12.2026). Поэтому страница просит ожидающий воркер
  // включиться сообщением APPLY и больше ничего у него не выпрашивает.
  for (const pwa of [sourcePwa, buildPwa]) {
    assert.doesNotMatch(pwa, /function\s+waitForVerifiedBuild/, 'ручное ожидание сборки удалено из пути обновления');
    assert.match(pwa, /async function applyWaitingUpdate/, 'страница обязана включать уже скачанный воркер');
    assert.match(pwa, /TEST_PWA_APPLY/, 'включение происходит сообщением APPLY');
    assert.doesNotMatch(pwa, /TEST_PWA_APPLY[\s\S]{0,400}await cache|function\s+downloadBuild/, 'страница не скачивает сборку вручную');
  }
});

test('SW: skipWaiting вызывается сразу после полной загрузки и SHA-проверки (install)', () => {
  const install = sw.slice(sw.indexOf("addEventListener('install'"), sw.indexOf("addEventListener('activate'"));
  assert.ok(install.length > 100, 'не найден install-обработчик');
  const completeAt = install.indexOf('cache.put(COMPLETE');
  const skipAt = install.indexOf('skipWaiting');
  assert.ok(completeAt > -1, 'маркер полной сборки COMPLETE обязателен');
  assert.ok(skipAt > completeAt, 'skipWaiting обязан вызываться ПОСЛЕ записи COMPLETE (все файлы скачаны и проверены)');
});

test('SW: activate сразу забирает окна clients.claim', () => {
  const activate = sw.slice(sw.indexOf("addEventListener('activate'"), sw.indexOf("addEventListener('fetch'"));
  assert.match(activate, /clients\.claim\(\)/, 'activate обязан вызывать clients.claim()');
});

test('обе копии pwa.js совпадают после замены префикса WORKING_TEST_PWA_ на TEST_PWA_', () => {
  const normalized = buildPwa.replaceAll('WORKING_TEST_PWA_', 'TEST_PWA_');
  assert.equal(normalized, sourcePwa,
    'файлы различаются не только префиксом сообщений: ' +
    'working-test/src/pwa.js против working-test/source/src/pwa.js');
});

test('страница восстановления: свой манифест, свои сообщения, без чужого манифеста', () => {
  assert.ok(recovery.includes('./working-test/build-manifest.json'),
    'нужен ./working-test/build-manifest.json');
  assert.ok(recovery.includes('WORKING_TEST_PWA_STATUS'),
    'нужно сообщение WORKING_TEST_PWA_STATUS');
  assert.ok(recovery.includes('WORKING_TEST_PWA_APPLY'),
    'нужно сообщение WORKING_TEST_PWA_APPLY');
  const staleManifestRef = ['test-app', 'build-manifest.json'].join('/');
  assert.ok(!recovery.includes(staleManifestRef),
    'страница восстановления не должна ссылаться на устаревший служебный манифест');
});

console.log('OK: контракт обновления working-test 1.6.3 соблюдён');