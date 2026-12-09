import test from 'node:test';
import assert from 'node:assert/strict';

import {releaseSteps, assetMismatch, publishChannels, ownServerMismatch, compareVersions, pickNewer} from './bug-release.mjs';

// Предохранитель: тесты не трогают настоящую службу OpenCode.
process.env.SAMOSVAL_OPENCODE_URL = 'http://127.0.0.1:9';

// Юнит-проверки «одного скрипта выпуска» (задача 5 плана 2026-12-05).
// Сеть, git, gh и публикация не нужны: все шаги подменены заглушками.

const silent = () => {};

function fakeCtx(overrides = {}) {
  const calls = [];
  const ctx = {
    version: '1.17.68',
    build: 'abcdef0123456789',
    dry: false,
    skipChecks: false,
    log: silent,
    verify: async () => { calls.push('verify'); return {ok: true}; },
    push: async () => { calls.push('push'); return 'deadbeef'; },
    findCi: async () => { calls.push('findCi'); return {databaseId: 1, headSha: 'deadbeef', status: 'queued'}; },
    waitCi: async () => { calls.push('waitCi'); return 'success'; },
    publish: async () => { calls.push('publish'); return {ok: true}; },
    liveCheck: async () => { calls.push('liveCheck'); return {ok: true}; },
    ...overrides,
  };
  return {ctx, calls};
}

test('--dry: показывает план и не вызывает ни один шаг', async () => {
  const {ctx, calls} = fakeCtx({dry: true});
  const result = await releaseSteps(ctx);
  assert.equal(result.dry, true);
  assert.equal(result.ok, true);
  assert.deepEqual(calls, []);
  assert.equal(result.planned.length, 5);
  assert.match(result.planned[0], /проверить сборку/);
  assert.equal(result.published, false);
  assert.equal(result.liveOk, false);
});

test('все шаги зелёные: версия, build и подтверждённая публикация', async () => {
  const {ctx, calls} = fakeCtx();
  const result = await releaseSteps(ctx);
  assert.equal(result.ok, true);
  assert.equal(result.version, '1.17.68');
  assert.equal(result.build, 'abcdef0123456789');
  assert.equal(result.ci, 'success');
  assert.equal(result.published, true);
  assert.equal(result.liveOk, true);
  assert.deepEqual(calls, ['verify', 'push', 'findCi', 'waitCi', 'publish', 'liveCheck']);
});

test('красная проверка: выпуск останавливается до push', async () => {
  const {ctx, calls} = fakeCtx({verify: async () => ({ok: false, reason: 'verify: 2 дефекта'})});
  const result = await releaseSteps(ctx);
  assert.equal(result.ok, false);
  assert.match(result.error, /2 дефекта/);
  assert.equal(result.published, false);
  assert.equal(result.liveOk, false);
  assert.equal(calls.includes('push'), false);
});

test('проверка упала исключением: тоже отказ', async () => {
  const {ctx, calls} = fakeCtx({verify: async () => { throw new Error('юнит-тесты: 1 провал'); }});
  const result = await releaseSteps(ctx);
  assert.equal(result.ok, false);
  assert.match(result.error, /1 провал/);
  assert.equal(calls.includes('push'), false);
});

test('CI не success: публикации нет', async () => {
  const {ctx, calls} = fakeCtx({waitCi: async () => 'failure'});
  const result = await releaseSteps(ctx);
  assert.equal(result.ok, false);
  assert.equal(result.ci, 'failure');
  assert.match(result.error, /failure/);
  assert.equal(result.published, false);
  assert.equal(calls.includes('publish'), false);
});

test('прогон CI не найден: отказ с причиной', async () => {
  const {ctx, calls} = fakeCtx({findCi: async () => null});
  const result = await releaseSteps(ctx);
  assert.equal(result.ok, false);
  assert.match(result.error, /не найден/);
  assert.equal(calls.includes('publish'), false);
});

test('живой канал не совпал: публикация была, но не подтверждена', async () => {
  const {ctx} = fakeCtx({liveCheck: async () => ({ok: false, reason: 'в канале версия 1.17.67'})});
  const result = await releaseSteps(ctx);
  assert.equal(result.ok, false);
  assert.equal(result.published, true);
  assert.equal(result.liveOk, false);
  assert.match(result.error, /1\.17\.67/);
});

test('--skip-checks: проверка не вызывается, остальные шаги идут', async () => {
  const {ctx, calls} = fakeCtx({skipChecks: true});
  const result = await releaseSteps(ctx);
  assert.equal(result.ok, true);
  assert.equal(calls.includes('verify'), false);
  assert.deepEqual(calls, ['push', 'findCi', 'waitCi', 'publish', 'liveCheck']);
});

test('assetMismatch: одинаковые sha256 — совпало, разные — причина', () => {
  const local = [{url: './a.js', sha256: 'aa'}, {url: './b.js', sha256: 'bb'}];
  assert.equal(assetMismatch(local, local.map(item => ({...item}))), null);
  assert.match(assetMismatch(local, [{url: './a.js', sha256: 'aa'}, {url: './b.js', sha256: 'cc'}]), /b\.js/);
  assert.match(assetMismatch(local, [{url: './a.js', sha256: 'aa'}]), /ассетов/);
});

// Решение владельца 07.12.2026: выпуск кладёт сборку в оба канала. Раньше
// «хвост» публиковал только GitHub Pages, а приложение берёт обновления со
// своего сервера — правки жалоб до телефона не доезжали (выпуск 1.17.96).
test('publishChannels: публикует и в GitHub-канал, и на свой сервер', async () => {
  const calls = [];
  const run = async (cmd, args) => { calls.push([cmd, args]); return ''; };
  await publishChannels({version: '1.17.97', build: 'abcdef0123456789'}, run);
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], 'python3');
  assert.match(calls[0][1][0], /publish-working-test\.py$/);
  assert.deepEqual(calls[0][1].slice(-2), ['1.17.97', 'abcdef0123456789']);
  assert.equal(calls[1][0], 'python3');
  assert.match(calls[1][1][0], /publish-test-app\.py$/);
});

test('ownServerMismatch: свой сервер обязан отдавать ту же версию и сборку', () => {
  const live = {version: '1.17.97', build: 'abcdef0123456789'};
  assert.equal(ownServerMismatch(live, '1.17.97', 'abcdef0123456789'), null);
  assert.match(ownServerMismatch({...live, version: '1.17.95'}, '1.17.97', 'abcdef0123456789'), /версию/);
  assert.match(ownServerMismatch({...live, build: 'ffff'}, '1.17.97', 'abcdef0123456789'), /сборку/);
});

// Жалоба №100 (10.12.2026): работа лежала на ветке задачи
// release/working-test-1.17.104, а выпуск пушил общую ветку 1.17.103 — правка
// молча не доезжала до канала. Выбор источника проверяется без git.
test('compareVersions: версии сравниваются по числам, а не по строкам', () => {
  assert.equal(compareVersions('1.17.104', '1.17.103') > 0, true);
  assert.equal(compareVersions('1.17.99', '1.17.100') < 0, true);
  assert.equal(compareVersions('1.17.104', '1.17.104'), 0);
  assert.equal(compareVersions('1.17', '1.17.0'), 0);
  assert.equal(compareVersions('', '1.0.0') < 0, true);
});

test('pickNewer: одна ветка новее — выпускается она', () => {
  const current = {version: '1.17.103', build: 'aaaa'};
  const branch = {ref: 'release/working-test-1.17.104', version: '1.17.104', build: 'bbbb'};
  const picked = pickNewer([branch, {ref: 'release/working-test-1.17.100', version: '1.17.100', build: 'cccc'}], current);
  assert.equal(picked.error, null);
  assert.equal(picked.source.ref, 'release/working-test-1.17.104');
});

test('pickNewer: веток с новой версией нет — остаётся текущая копия', () => {
  const picked = pickNewer([{ref: 'release/working-test-1.17.103', version: '1.17.103', build: 'aaaa'}],
    {version: '1.17.103', build: 'aaaa'});
  assert.equal(picked.source, null);
  assert.equal(picked.error, null);
});

test('pickNewer: две новые ветки — честный отказ, а не догадка', () => {
  const picked = pickNewer([
    {ref: 'release/working-test-1.17.104', version: '1.17.104', build: 'bbbb'},
    {ref: 'release/working-test-1.17.105', version: '1.17.105', build: 'dddd'},
  ], {version: '1.17.103', build: 'aaaa'});
  assert.equal(picked.source, null);
  assert.match(picked.error, /несколько веток/);
  assert.match(picked.error, /1\.17\.105/);
});
