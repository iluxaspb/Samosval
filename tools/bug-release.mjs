#!/usr/bin/env node
// Один скрипт «хвоста» выпуска тестовой линии (задача 5 плана
// docs/superpowers/plans/2026-12-05-zhaloby-2.0.md).
//
// Что делает по порядку:
//   1. (если не --skip-checks) python3 tools/verify-working-test.py и юнит-тесты
//      tools/*.test.mjs tests/tabel-v2/*.test.mjs на Node 22;
//   2. git push origin release/working-test;
//   3. ждёт зелёный CI «Working-test browser acceptance» по отправленному HEAD;
//   4. публикует собранную линию в оба канала: GitHub Pages (зеркало и путь
//      отката) и свой сервер — источник обновлений APK;
//   5. сверяет живой version.json и sha256 всех ассетов build-manifest на
//      GitHub Pages и версию/сборку на своём сервере;
//   6. печатает JSON-сводку {version, build, ci, published, liveOk}.
//
// Режимы: --dry (показать план, ничего не выполнять), --skip-checks,
// --json (только итоговая сводка), --help.
//
// Вопросов человеку скрипт не задаёт: любой красный шаг — exit 1 с причиной.
// Чистая логика вынесена в releaseSteps(ctx): тест подменяет шаги заглушками и
// не трогает ни сеть, ни git, ни публикацию.

import {spawn} from 'node:child_process';
import {existsSync, readFileSync, readdirSync, statSync} from 'node:fs';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
export const BRANCH = 'release/working-test';
export const WORKFLOW = 'Working-test browser acceptance';
// Канал тестовой линии: клон iluxaspb/samosval-working-test (ветка main).
export const CHANNEL_DIR = process.env.SAMOSVAL_CHANNEL_DIR || '/tmp/opencode/publish-wt';
export const LIVE_BASE = process.env.SAMOSVAL_LIVE_BASE || 'https://iluxaspb.github.io/samosval-working-test';
// Свой сервер: оболочка APK берёт обновления содержимого и APK только отсюда.
// Выпуск обязан доехать и туда, иначе правки не видны на телефоне (выпуск
// 1.17.96 ушёл только в GitHub-канал — APK остался на 1.17.95).
export const TEST_APP_DIR = process.env.SAMOSVAL_TEST_APP_DIR || '/srv/samosval-test-app';

// Прогон CI появляется не сразу после push; канал обновляется за минуты.
// Дольше указанного — честный отказ, а не бесконечное ожидание.
const CI_FIND_MS = 3 * 60 * 1000;
const CI_WAIT_MS = 20 * 60 * 1000;
const LIVE_WAIT_MS = 5 * 60 * 1000;
const POLL_MS = 15000;
const NODE_FALLBACK = '/tmp/opencode/node-v22.20.0-linux-x64/bin/node';

const JSON_OUT = process.argv.includes('--json');

function log(message) {
  const stamp = new Date().toLocaleTimeString('ru-RU', {hour12: false});
  const line = `[${stamp}] ${message}`;
  // В режиме --json в stdout обязан остаться только JSON, журнал идёт в stderr.
  if (JSON_OUT) console.error(line);
  else console.log(line);
}

function firstLine(error) {
  const text = String(error?.stderr || error?.message || error || '').trim();
  return text.split('\n')[0].slice(0, 300);
}

function run(command, args, {cwd = REPO, env = process.env} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {cwd, env});
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => reject(Object.assign(error, {stdout, stderr})));
    child.on('close', code => {
      const result = {stdout: String(stdout), stderr: String(stderr)};
      if (code === 0) resolve(result);
      else reject(Object.assign(new Error(`${command} ${args[0] || ''} завершился с кодом ${code}`.trim()), {...result, code}));
    });
  });
}

// Node 22 обязателен: на более старом Node часть тестов проекта не запускается
// (см. tools/verify-working-test.py). Переменная может указывать и на каталог,
// и на сам бинарник.
export function nodeBinary(env = process.env) {
  const configured = env.SAMOSVAL_NODE_BIN;
  if (!configured) return NODE_FALLBACK;
  if (configured.endsWith(path.sep) || (existsSync(configured) && statSync(configured).isDirectory())) {
    return path.join(configured, 'bin', 'node');
  }
  return configured;
}

// Те же файлы, что и в обязательном наборе проверок, но без shell-глобов:
// execFile их не раскрывает.
function testFiles(root = REPO) {
  return ['tools', path.join('tests', 'tabel-v2')].flatMap(dir =>
    readdirSync(path.join(root, dir))
      .filter(name => name.endsWith('.test.mjs'))
      .sort()
      .map(name => path.join(dir, name)));
}

// Шаг 1: проверки. verify-working-test.py сам запускает локальные node-проверки,
// поэтому Node 22 передаём ему через SAMOSVAL_NODE_BIN.
export async function verify() {
  const node = nodeBinary();
  log(`проверки: verify-working-test.py (Node ${node})`);
  await run('python3', ['tools/verify-working-test.py'], {env: {...process.env, SAMOSVAL_NODE_BIN: node}});
  const files = testFiles();
  log(`проверки: юнит-тесты, файлов ${files.length}`);
  await run(node, ['--test', ...files]);
  return {ok: true};
}

// Шаг 2: отправка ветки. Возвращаем HEAD — по нему ищем прогон CI.
export async function push() {
  await run('git', ['push', 'origin', BRANCH]);
  const {stdout} = await run('git', ['rev-parse', 'HEAD']);
  return stdout.trim();
}

const gh = args => run('gh', args).then(result => result.stdout);

// Шаг 3а: найти прогон нужного workflow по отправленному HEAD.
export async function findCi(headSha) {
  const deadline = Date.now() + CI_FIND_MS;
  while (Date.now() < deadline) {
    const out = await gh(['run', 'list', '--branch', BRANCH, '--limit', '20',
      '--json', 'databaseId,headSha,status,conclusion,workflowName']);
    const runs = JSON.parse(out || '[]');
    const found = runs.find(item =>
      item.headSha === headSha && String(item.workflowName || '').startsWith(WORKFLOW));
    if (found) return found;
    await sleep(POLL_MS);
  }
  throw new Error(`прогон CI «${WORKFLOW}» не появился за 3 минуты после push`);
}

// Шаг 3б: дождаться завершения и вернуть conclusion.
export async function waitCi(ciRun) {
  const deadline = Date.now() + CI_WAIT_MS;
  let current = ciRun;
  while (Date.now() < deadline) {
    if (current.status === 'completed') return current.conclusion || 'unknown';
    await sleep(POLL_MS);
    const out = await gh(['run', 'view', String(current.databaseId), '--json', 'status,conclusion']);
    current = {...current, ...JSON.parse(out || '{}')};
    log(`CI ${current.databaseId}: ${current.status || '—'}${current.conclusion ? ' · ' + current.conclusion : ''}`);
  }
  throw new Error(`CI не завершился за 20 минут (последнее: ${current.status || '—'})`);
}

// Шаг 4: публикация собранной линии в оба канала.
//   GitHub Pages — зеркало и путь отката (iluxaspb/samosval-working-test);
//   свой сервер   — источник обновлений приложения (Caddy + /srv/samosval-test-app).
// Раньше публиковался только Pages, и правки не доезжали до APK.
export async function publishChannels({version, build}, runCmd = run) {
  await runCmd('python3', [path.join('tools', 'publish-working-test.py'), REPO, CHANNEL_DIR, version, build]);
  await runCmd('python3', [path.join('tools', 'publish-test-app.py')]);
  return {ok: true};
}

export async function publish({version, build}) {
  return publishChannels({version, build});
}

// Свой сервер отдаёт ровно то, что лежит в /srv/samosval-test-app/current
// (Caddy root), поэтому сверяем файл, а не ходим в сеть: с сервера публичный
// адрес изнутри нестабилен (hairpin NAT), а прокси в замерах врёт.
export function ownServerMismatch(live, version, build) {
  if (!live || live.version !== version) {
    return `свой сервер отдаёт версию ${live && live.version ? live.version : '—'}`;
  }
  if (live.build !== build) {
    return `свой сервер отдаёт сборку ${live && live.build ? live.build : '—'}`;
  }
  return null;
}

function readOwnServer() {
  return JSON.parse(readFileSync(path.join(TEST_APP_DIR, 'current', 'version.json'), 'utf8'));
}

// Расхождение ассетов: канал обязан отдавать ровно те же файлы с теми же
// хешами, что и локальная сборка. Иначе часть правок не доехала (урок №138).
export function assetMismatch(localAssets = [], liveAssets = []) {
  const live = new Map((liveAssets || []).map(item => [item.url, item.sha256]));
  if ((localAssets || []).length !== live.size) {
    return `в канале ${live.size} ассетов, локально ${(localAssets || []).length}`;
  }
  for (const asset of localAssets || []) {
    if (!live.has(asset.url)) return `в канале нет ассета ${asset.url}`;
    if (live.get(asset.url) !== asset.sha256) return `ассет ${asset.url}: sha256 не совпал`;
  }
  return null;
}

async function readJson(url) {
  const response = await fetch(url, {cache: 'no-store', signal: AbortSignal.timeout(30000)});
  if (!response.ok) throw new Error(`${url}: ответ ${response.status}`);
  return response.json();
}

// Шаг 5: живая сверка. GitHub Pages обновляется не мгновенно, поэтому ждём до
// пяти минут, но при расхождении честно возвращаем причину.
export async function liveCheck({version, build}) {
  const localManifest = JSON.parse(readFileSync(path.join(REPO, 'working-test', 'build-manifest.json'), 'utf8'));
  const deadline = Date.now() + LIVE_WAIT_MS;
  let reason = 'канал ещё не ответил';
  while (Date.now() < deadline) {
    try {
      const live = await readJson(`${LIVE_BASE}/version.json?cb=${Date.now()}`);
      if (live.version !== version) throw new Error(`в канале версия ${live.version || '—'}`);
      if (live.build !== build) throw new Error(`в канале сборка ${live.build || '—'}`);
      const manifest = await readJson(`${LIVE_BASE}/working-test/build-manifest.json?cb=${Date.now()}`);
      if (manifest.version !== build) throw new Error(`манифест канала — сборка ${manifest.version || '—'}`);
      const diff = assetMismatch(localManifest.assets, manifest.assets);
      if (diff) throw new Error(diff);
      // Свой сервер — источник обновлений APK: там должна быть та же сборка.
      const ownDiff = ownServerMismatch(readOwnServer(), version, build);
      if (ownDiff) throw new Error(ownDiff);
      return {ok: true, live: {version: live.version, build: live.build}};
    } catch (error) {
      reason = firstLine(error);
      log(`живая сверка: ${reason} — повтор через 15 с`);
      await sleep(POLL_MS);
    }
  }
  return {ok: false, reason: `канал не совпал за 5 минут: ${reason}`};
}

// ───────────────────────── чистая логика шагов ─────────────────────────

// releaseSteps(ctx) не знает, как выполняются шаги: ctx приносит функции
// verify, push, findCi, waitCi, publish, liveCheck, значения version/build и
// флаги dry/skipChecks. Поэтому тест проверяет порядок и отказы без сети.
export async function releaseSteps(ctx) {
  const write = typeof ctx.log === 'function' ? ctx.log : () => {};
  const version = ctx.version || null;
  const build = ctx.build || null;
  const summary = {version, build, ci: null, published: false, liveOk: false};

  const plan = [
    ...(ctx.skipChecks ? [] : ['проверить сборку и юнит-тесты (Node 22)']),
    `git push origin ${BRANCH}`,
    `дождаться CI «${WORKFLOW}»`,
    `опубликовать ${version || '<версия>'} — build ${build || '<сборка>'}`,
    'сверить живой version.json и sha256 ассетов',
  ];

  // Проверка без действий: показываем порядок и ничего не вызываем.
  if (ctx.dry) {
    if (ctx.skipChecks) write('[dry] проверки пропущены (--skip-checks)');
    for (const step of plan) write(`[dry] ${step}`);
    return {...summary, dry: true, planned: plan, ok: true};
  }

  let stepNo = 0;
  const step = async (label, action) => {
    stepNo += 1;
    write(`${stepNo}/${plan.length} ${label}`);
    return action();
  };

  try {
    if (ctx.skipChecks) {
      write('проверки пропущены (--skip-checks)');
    } else {
      await step(plan[0], async () => {
        const verdict = await ctx.verify();
        if (verdict === false || (verdict && verdict.ok === false)) {
          throw new Error((verdict && verdict.reason) || 'проверки красные');
        }
      });
    }

    const headSha = await step(`git push origin ${BRANCH}`, () => ctx.push());

    summary.ci = await step(`дождаться CI «${WORKFLOW}»`, async () => {
      const ciRun = await ctx.findCi(headSha);
      if (!ciRun) throw new Error(`прогон CI «${WORKFLOW}» не найден по HEAD ${String(headSha || '').slice(0, 12)}`);
      return ctx.waitCi(ciRun);
    });
    if (summary.ci !== 'success') {
      throw new Error(`CI завершился с итогом ${summary.ci || '—'}`);
    }

    await step(plan[plan.length - 2], () => ctx.publish({version, build}));
    summary.published = true;

    const live = await step(plan[plan.length - 1], () => ctx.liveCheck({version, build}));
    if (!live || live.ok !== true) {
      throw new Error((live && live.reason) || 'живой канал не совпал');
    }
    summary.liveOk = true;

    return {...summary, ok: true};
  } catch (error) {
    return {...summary, ok: false, error: firstLine(error)};
  }
}

// ───────────────────────── запуск из командной строки ─────────────────────────

function readRelease(root = REPO) {
  const data = JSON.parse(readFileSync(path.join(root, 'version.json'), 'utf8'));
  if (!data.version || !data.build) throw new Error('в version.json нет version или build');
  return {version: String(data.version), build: String(data.build)};
}

function usage() {
  console.log([
    'Использование: node tools/bug-release.mjs [--dry] [--skip-checks] [--json]',
    '',
    'Один хвост выпуска тестовой линии: проверки → push → CI → публикация → живая сверка.',
    '  --dry          показать план, ничего не выполнять;',
    '  --skip-checks  пропустить проверку сборки и юнит-тесты;',
    '  --json         напечатать только итоговую JSON-сводку;',
    '  --help         эта справка.',
    'Версию и build скрипт берёт из version.json корня репозитория.',
  ].join('\n'));
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    usage();
    return;
  }

  const release = readRelease();
  const result = await releaseSteps({
    ...release,
    dry: args.includes('--dry'),
    skipChecks: args.includes('--skip-checks'),
    verify, push, findCi, waitCi, publish, liveCheck,
    log,
  });

  const summary = {
    version: result.version,
    build: result.build,
    ci: result.ci,
    published: result.published,
    liveOk: result.liveOk,
    ...(result.dry ? {dry: true} : {}),
    ...(result.error ? {error: result.error} : {}),
  };
  if (JSON_OUT) console.log(JSON.stringify(summary));
  else if (result.dry) log('проверка без действий: ничего не выполнено');
  else if (!result.ok) log(`выпуск не закончен: ${result.error}`);
  else log(`выпуск готов: ${summary.version} — build ${summary.build}, канал совпал`);
  if (!result.ok) process.exitCode = 1;
}

const invokedDirectly = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (invokedDirectly) {
  main().catch(error => {
    const reason = firstLine(error);
    if (JSON_OUT) {
      console.log(JSON.stringify({version: null, build: null, ci: null, published: false, liveOk: false, error: reason}));
    } else {
      log(`ошибка: ${reason}`);
    }
    process.exitCode = 1;
  });
}
