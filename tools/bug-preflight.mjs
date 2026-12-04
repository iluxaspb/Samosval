#!/usr/bin/env node
// Предварительная проверка рабочего места перед выпуском жалобы
// (план docs/superpowers/plans/2026-12-05-zhaloby-2.0.md, задача 3).
//
// Зачем: выпуск одной жалобы терял время не на правке, а на сюрпризах
// окружения — не та ветка, старый Node, не поднят QA API, не видна база, лежит
// OpenCode, нет браузера или клона канала публикации. Одна команда проверяет всё
// разом и честно говорит, что не готово, до того как агент начнёт работу.
//
// Что делает: один проход, по строке на проверку, в конце exit 0 (всё готово или
// только предупреждения) или exit 1 (есть ошибки). Ничего не меняет: команда
// только читает состояние — не коммитит, не публикует, не трогает базу и сессии.
//
// Режимы:
//   (без флагов) — человеческие строки по-русски;
//   --json        — одна JSON-сводка {ok, checks:[{name,label,ok,warn,text}]};
//   --dry         — пробный прогон: показать список проверок, ничего не запускать.
//
// Проверки:
//   1. git-ветка release/working-test и чистое дерево (это предупреждения);
//   2. Node 22 (ищем $SAMOSVAL_NODE_BIN → PATH → /tmp/opencode/node22bin);
//   3. python3, git, gh, node в PATH; 4. node_modules в корне репозитория;
//   5. QA API samosval-api-dirqa, GET /health/ready (порт 18098);
//   6. тестовая база (readConnection() из tools/bug-batch.mjs + SELECT 1);
//   7. OpenCode GET /api/session?limit=1 (авторизация как в tools/bug-work.mjs);
//   8. Playwright (python-модуль или node-модуль);
//   9. карта приложения working-test/app-map.json + `node tools/app-map.mjs --check`;
//  10. клон канала публикации /tmp/opencode/publish-wt с remote origin
//      samosval-working-test.
//
// Чистые проверки экспортируются отдельно (`checks`): каждая — функция (ctx) =>
// {ok, warn?, text}, где ctx несёт инжектируемые зависимости (пути, fetch, exec).
// Поэтому тест (tools/bug-preflight.test.mjs) гоняет их на заглушках и не ходит
// ни в сеть, ни в базу, ни в OpenCode.

import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {existsSync, statSync, readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Корень рабочей копии: tools/bug-preflight.mjs → на уровень выше.
export const REPO = path.resolve(HERE, '..');

const OPENCODE_URL = process.env.SAMOSVAL_OPENCODE_URL || 'http://127.0.0.1:14097';
const OPENCODE_ENV = process.env.SAMOSVAL_OPENCODE_ENV
  || path.join(process.env.HOME || '', '.config', 'opencode', 'opencode.env');
const QA_HEALTH_URL = process.env.SAMOSVAL_QA_HEALTH || 'http://127.0.0.1:18098/health/ready';
const PUBLISH_CLONE = process.env.SAMOSVAL_PUBLISH_CLONE || '/tmp/opencode/publish-wt';
const TARGET_BRANCH = 'release/working-test';

// Куда смотреть бинарь Node 22, если его нет ни в $SAMOSVAL_NODE_BIN, ни в PATH.
// Первый — каталог (в нём лежит `node`), второй — сам файл бинаря; разбираемся
// по типу пути в nodeBinCandidates().
export const NODE_BIN_DEFAULTS = [
  '/tmp/opencode/node-v22.20.0-linux-x64/bin',
  '/tmp/opencode/node22bin',
];

// Человеческие подписи проверок — в строках и JSON рядом с машинным именем.
export const LABELS = {
  gitBranch: 'git-ветка',
  gitTree: 'рабочее дерево',
  nodeVersion: 'Node 22',
  toolsPath: 'инструменты в PATH',
  nodeModules: 'node_modules',
  qaApi: 'QA API',
  database: 'тестовая база',
  opencode: 'OpenCode',
  playwright: 'Playwright',
  appMap: 'карта приложения',
  publishClone: 'клон канала публикации',
};

function log(message) {
  const stamp = new Date().toLocaleTimeString('ru-RU', {hour12: false});
  console.log(`[${stamp}] ${message}`);
}

function firstLine(error) {
  const text = String(error?.stderr || error?.message || error || '').trim();
  return text.split('\n')[0].slice(0, 300);
}

// ───────────────────────── результаты проверок ─────────────────────────

// Одна проверка отвечает одним из трёх: прошло, предупреждение (ok:true +
// warn:true) или ошибка (ok:false). Предупреждение не валит общий итог:
// чужая ветка или грязное дерево мешают, но не делают выпуск невозможным.
function pass(text) { return {ok: true, text}; }
function warn(text) { return {ok: true, warn: true, text}; }
function fail(text) { return {ok: false, text}; }

// ───────────────────────── отдельные проверки ─────────────────────────

// Ветка: на чужой ветке правка ушла бы не туда. Это предупреждение — работу
// можно начать, но сначала стоит переключиться.
export async function gitBranch(ctx) {
  const result = await ctx.exec('git', ['branch', '--show-current'], {cwd: ctx.repo});
  if (!result.ok) return fail(`git branch не выполнился: ${firstLine(result)}`);
  const branch = String(result.stdout).trim();
  if (branch === TARGET_BRANCH) return pass(`ветка ${branch}`);
  return warn(`ветка ${branch || '—'}, ожидалась ${TARGET_BRANCH}`);
}

// Дерево: чужие незакоммиченные изменения смешаются с правкой жалобы. Тоже
// предупреждение, а не ошибка — их можно отложить (git stash) перед работой.
export async function gitTree(ctx) {
  const result = await ctx.exec('git', ['status', '--porcelain'], {cwd: ctx.repo});
  if (!result.ok) return fail(`git status не выполнился: ${firstLine(result)}`);
  const changes = String(result.stdout).trim().split('\n').filter(Boolean);
  if (!changes.length) return pass('рабочее дерево чистое');
  const shown = changes.slice(0, 3).map(row => row.trim()).join(', ');
  const more = changes.length > 3 ? ` и ещё ${changes.length - 3}` : '';
  return warn(`в дереве ${changes.length} изменённых файл(ов): ${shown}${more}`);
}

// Кандидаты Node по порядку: $SAMOSVAL_NODE_BIN, PATH, затем известные пути.
// Каталог превращаем в «каталог/node»: в одном месте лежит файл бинаря, в
// другом — каталог с ним.
function nodeBinCandidates(ctx) {
  const list = [];
  if (ctx.env && ctx.env.SAMOSVAL_NODE_BIN) list.push(ctx.env.SAMOSVAL_NODE_BIN);
  const onPath = ctx.which('node');
  if (onPath) list.push(onPath);
  for (const candidate of NODE_BIN_DEFAULTS) list.push(candidate);
  return list
    .filter(Boolean)
    .map(candidate => (ctx.isDirectory(candidate) ? path.join(candidate, 'node') : candidate));
}

// Node 22 обязателен: на старом Node падают тесты и сборка. Пробуем кандидатов
// по порядку и берём первый, который реально отвечает major >= 22.
export async function nodeVersion(ctx) {
  const tried = [];
  for (const bin of nodeBinCandidates(ctx)) {
    if (!ctx.exists(bin)) continue;
    const result = await ctx.exec(bin, ['--version']);
    if (!result.ok) continue;
    const version = String(result.stdout).trim();
    const major = Number((version.match(/^v?(\d+)/) || [])[1] || 0);
    tried.push(`${bin} (${version || '—'})`);
    if (major >= 22) return pass(`Node ${version.replace(/^v/, '')} — ${bin}`);
  }
  if (!tried.length) return fail('Node 22 не найден: ни $SAMOSVAL_NODE_BIN, ни PATH, ни известные пути не дали рабочего node');
  return fail(`Node 22 не найден — найденные версии: ${tried.join(', ')}`);
}

// Обязательные инструменты в PATH. Без gh не дождаться CI, без python3 не
// прогнать проверки/сборку.
export async function toolsPath(ctx) {
  const required = ['python3', 'git', 'gh', 'node'];
  const missing = required.filter(command => !ctx.which(command));
  if (missing.length) return fail(`в PATH нет: ${missing.join(', ')}`);
  return pass(`инструменты в PATH: ${required.join(', ')}`);
}

// node_modules нужен для resolve('pg') и прочих зависимостей служб.
export async function nodeModules(ctx) {
  const dir = path.join(ctx.repo, 'node_modules');
  if (ctx.exists(dir)) return pass('node_modules на месте');
  return fail('node_modules не найден в корне — выполните npm install');
}

// QA API dirqa: без него браузерные и серверные проверки не поднять. Контейнер
// может быть просто не запущен — это ошибка, а не предупреждение.
export async function qaApi(ctx) {
  try {
    const response = await ctx.fetch(ctx.qaHealthUrl);
    if (!response || response.ok !== true) {
      return fail(`QA API ответил ${response ? response.status : '—'} на ${ctx.qaHealthUrl}`);
    }
    return pass(`QA API готов (${ctx.qaHealthUrl})`);
  } catch (error) {
    return fail(`QA API недоступен: ${firstLine(error)} — поднимите samosval-api-dirqa (порт 18098)`);
  }
}

// Тестовая база: доступ через readConnection() из tools/bug-batch.mjs (параметры
// из docker inspect, пароль не печатается) и простой SELECT 1.
export async function database(ctx) {
  try {
    const connection = await ctx.readConnection();
    const {Pool} = await ctx.loadPg();
    const pool = new Pool({
      host: connection.host,
      port: connection.port,
      database: connection.database,
      user: connection.user,
      password: connection.password,
      max: 1,
    });
    try {
      await pool.query('SELECT 1');
    } finally {
      await pool.end().catch(() => {});
    }
    return pass(`база доступна (${connection.host}:${connection.port}/${connection.database})`);
  } catch (error) {
    return fail(`тестовая база недоступна: ${firstLine(error)}`);
  }
}

// OpenCode: без него не поднять сессию агента. Авторизация — как в
// tools/bug-work.mjs (Basic из OPENCODE_PASSWORD, в вывод не попадает).
export async function opencode(ctx) {
  try {
    const response = await ctx.fetch(`${ctx.opencodeUrl}/api/session?limit=1`, {
      headers: {Authorization: ctx.opencodeAuth()},
    });
    if (!response || response.ok !== true) {
      return fail(`OpenCode ответил ${response ? response.status : '—'} (${ctx.opencodeUrl})`);
    }
    return pass(`OpenCode доступен (${ctx.opencodeUrl})`);
  } catch (error) {
    return fail(`OpenCode недоступен: ${firstLine(error)} (${ctx.opencodeUrl})`);
  }
}

// Playwright нужен браузерным проверкам. Достаточно python-модуля ИЛИ
// node-модуля: где он есть — там и запускаются проверки.
export async function playwright(ctx) {
  const python = await ctx.exec('python3', ['-c', 'import playwright']);
  if (python.ok) return pass('Playwright доступен (python:playwright)');
  try {
    ctx.requireModule('playwright');
    return pass('Playwright доступен (node:playwright)');
  } catch {
    return fail('Playwright не найден ни как python-, ни как node-модуль — браузерные проверки не запустятся');
  }
}

// Карта приложения должна быть собрана и сходиться с текущими исходниками;
// иначе разбор жалобы ищет место в коде по устаревшим адресам.
export async function appMap(ctx) {
  const file = path.join(ctx.repo, 'working-test', 'app-map.json');
  if (!ctx.exists(file)) {
    return fail('working-test/app-map.json не собран — выполните node tools/app-map.mjs');
  }
  const result = await ctx.exec(ctx.nodeBin, ['tools/app-map.mjs', '--check'], {cwd: ctx.repo});
  if (!result.ok) {
    const detail = String(result.stderr || result.stdout || '')
      .split('\n').map(row => row.trim()).filter(Boolean).slice(0, 3).join(' | ');
    return fail(`app-map --check красный: ${detail || firstLine(result) || 'расхождение карты'}`);
  }
  return pass('карта приложения сходится (app-map --check)');
}

// Клон канала публикации: публикация идёт в него, и его origin обязан указывать
// на samosval-working-test, иначе выпуск уедет не туда.
export async function publishClone(ctx) {
  const dir = ctx.publishClone;
  if (!ctx.exists(dir)) return fail(`клон канала ${dir} не найден`);
  const result = await ctx.exec('git', ['-C', dir, 'remote', 'get-url', 'origin'], {cwd: ctx.repo});
  if (!result.ok) return fail(`у клона ${dir} нет remote origin: ${firstLine(result)}`);
  const url = String(result.stdout).trim();
  if (!url.includes('samosval-working-test')) {
    return fail(`remote origin клона ${dir} — ${url || '—'}, ожидался samosval-working-test`);
  }
  return pass(`клон канала на месте (${dir})`);
}

// Именованный набор проверок — для тестов и внешних сценариев.
export const checks = {
  gitBranch, gitTree, nodeVersion, toolsPath, nodeModules,
  qaApi, database, opencode, playwright, appMap, publishClone,
};

// Порядок прохода. Сначала дешёвые локальные проверки, потом сеть/база/браузер:
// так человек видит очевидные проблемы прежде, чем ждать таймауты.
const ORDER = [
  ['gitBranch', gitBranch],
  ['gitTree', gitTree],
  ['nodeVersion', nodeVersion],
  ['toolsPath', toolsPath],
  ['nodeModules', nodeModules],
  ['qaApi', qaApi],
  ['database', database],
  ['opencode', opencode],
  ['playwright', playwright],
  ['appMap', appMap],
  ['publishClone', publishClone],
];

// Приведение результата к стабильному виду: ok всегда boolean, warn — только у
// предупреждений, text непустой.
function normalize(result) {
  const ok = result?.ok === true;
  const text = String(result?.text || '').trim() || (ok ? 'ок' : 'ошибка');
  const out = {ok, text};
  if (ok && result?.warn) out.warn = true;
  return out;
}

// Один проход по всем проверкам. Сбой одной проверки (исключение) не роняет
// остальные: он превращается в её ошибку с причиной.
export async function runChecks(ctx, {only = null} = {}) {
  const results = [];
  for (const [name, fn] of ORDER) {
    if (only && !only.includes(name)) continue;
    let result;
    try {
      result = await fn(ctx);
    } catch (error) {
      result = {ok: false, text: firstLine(error)};
    }
    results.push({name, label: LABELS[name] || name, ...normalize(result)});
  }
  const ok = results.every(item => item.ok === true);
  return {ok, checks: results};
}

// Человеческий вывод: по строке на проверку и итог.
export function formatLines(summary) {
  const lines = summary.checks.map(item => {
    const mark = item.ok ? (item.warn ? 'ПРЕДУПРЕЖДЕНИЕ' : 'ОК') : 'ОШИБКА';
    return `[${mark}] ${item.label}: ${item.text}`;
  });
  lines.push(summary.ok ? 'ИТОГ: рабочее место готово' : 'ИТОГ: проверка не пройдена');
  return lines;
}

// JSON-сводка: ровно {ok, checks:[{name,label,ok,warn,text}]}.
export function toJson(summary) {
  return JSON.stringify({
    ok: summary.ok,
    checks: summary.checks.map(item => ({
      name: item.name,
      label: item.label,
      ok: item.ok,
      warn: item.warn === true,
      text: item.text,
    })),
  });
}

// ───────────────────────── реальные зависимости ─────────────────────────

// Запуск команды без исключений: любая ошибка превращается в {ok:false}. Прогон
// проверки не должен падать из-за отсутствующей утилиты.
function realRun(command, args, options = {}) {
  return new Promise(resolve => {
    const child = spawn(command, args, {cwd: REPO, ...options});
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', chunk => { stdout += chunk; });
    child.stderr?.on('data', chunk => { stderr += chunk; });
    child.on('error', error => resolve({ok: false, code: null, stdout, stderr, error: error.message}));
    child.on('close', code => resolve({ok: code === 0, code, stdout, stderr}));
  });
}

// Поиск команды в PATH (без вызова which): проверяем, что файл существует.
function whichCommand(command) {
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, command);
    try {
      if (statSync(full).isFile()) return full;
    } catch { /* нет такого файла — идём дальше */ }
  }
  return null;
}

function isDirectory(target) {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

// fetch с таймаутом: не зависаем на недоступном контейнере (по умолчанию 5 с).
function realFetch(url, options = {}) {
  const {timeoutMs = 5000, ...rest} = options;
  return globalThis.fetch(url, {
    ...rest,
    signal: rest.signal || AbortSignal.timeout(timeoutMs),
  });
}

// resolve('playwright') из корня репозитория — как это сделал бы сам проект.
function requireFromRepo(name) {
  const require = createRequire(path.join(REPO, 'package.json'));
  return require(name);
}

// Авторизация OpenCode — как в tools/bug-work.mjs: Basic из OPENCODE_PASSWORD.
// Пароль читается из файла конфигурации и наружу не идёт.
function opencodeAuth() {
  const text = readFileSync(OPENCODE_ENV, 'utf8');
  const line = text.split('\n').find(row => row.startsWith('OPENCODE_PASSWORD='));
  if (!line) throw new Error(`в ${OPENCODE_ENV} нет OPENCODE_PASSWORD`);
  const password = line.slice('OPENCODE_PASSWORD='.length).trim();
  return 'Basic ' + Buffer.from(`opencode:${password}`).toString('base64');
}

// Настоящие зависимости. readConnection/loadPg грузим лениво: тесты импортируют
// только чистые проверки и не тянут всю службу пачек с её серверными модулями.
async function realContext() {
  return {
    repo: REPO,
    env: process.env,
    exists: target => existsSync(target),
    isDirectory,
    which: whichCommand,
    exec: (command, args, options = {}) => realRun(command, args, options),
    fetch: realFetch,
    requireModule: requireFromRepo,
    readConnection: async () => (await import('./bug-batch.mjs')).readConnection(),
    loadPg: async () => (await import('./bug-batch.mjs')).loadPg(),
    opencodeUrl: OPENCODE_URL,
    opencodeAuth,
    qaHealthUrl: QA_HEALTH_URL,
    nodeBin: process.execPath,
    publishClone: PUBLISH_CLONE,
  };
}

// ───────────────────────── запуск ─────────────────────────

async function main() {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const dry = args.includes('--dry');

  if (dry) {
    log('пробный прогон — проверки не запускаю, показываю список:');
    for (const [name] of ORDER) log(`  ${LABELS[name] || name}`);
    process.exitCode = 0;
    return;
  }

  const ctx = await realContext();
  const summary = await runChecks(ctx);

  if (json) {
    // JSON печатаем без штампа времени: иначе это не JSON.
    console.log(toJson(summary));
  } else {
    for (const line of formatLines(summary)) log(line);
  }

  process.exitCode = summary.ok ? 0 : 1;
}

const invokedDirectly = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main().catch(error => {
    log(`ошибка: ${firstLine(error)}`);
    process.exitCode = 1;
  });
}