#!/usr/bin/env node
// Служба автопроверки жалоб «Самосвал» (тестовый канал working-test).
//
// Зачем: пользователь нажимает 🐞 и пишет жалобу, а разбирать её должен не
// человек, а служба — она сверяет версию/сборку/сервер, ищет слова из жалобы
// в коде, гоняет один тест рядом с найденным файлом и просит нейросеть дать
// вердикт. Результат ложится в базу и в общий файл /home/iluxa/samosval-bugs/reports.md.
//
// Режимы:
//   (без флагов) / --once — один проход: разобрать новые жалобы пачкой (до 5);
//   --watch               — то же в цикле каждые 120 с (для ручного запуска);
//   --report              — только пересобрать reports.md, без проверки жалоб.
//
// Важно: служба НИЧЕГО не меняет в коде и не запускает агентов. Нейросеть —
// только оценка. Пароль базы берётся из окружения контейнера и никогда не
// печатается и не пишется в файлы.
//
// Договор: docs/bug-report-20261201.md (разделы 4–7).

import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash, randomUUID} from 'node:crypto';
import {readFile, writeFile, rename, mkdir, readdir} from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath, pathToFileURL} from 'node:url';

// Склейка похожих жалоб — чистые функции отдельного модуля: базы и сети там
// нет, поэтому решение «одна ли это задача» проверяется тестами отдельно от
// службы. Здесь остаётся только обвязка: кого сравнить и куда записать.
import {groupCandidate, groupPrompt, parseGroupAnswer, isNearDuplicate, filesOverlap,
  groupVerdictPrompt, parseGroupVerdict, verdictNeedsRefresh, normalizeText,
  reportElement, reportEssence} from './bug-groups.mjs';

// Понимание жалобы по карте приложения (решение владельца 02.12.2026): вместо
// поиска слов в коде — два прохода модели по карте «что где лежит». Файлы
// берутся из карты, поэтому большой release-history.js больше не «совпадает
// со всем подряд».
import {loadMap, indexMap} from './app-map.mjs';
import {sightsPrompt, parseSights, closePrompt, parseClose,
  SIGHTS_TOKENS, SIGHTS_TIMEOUT_MS, CLOSE_TOKENS, CLOSE_TIMEOUT_MS, GROUP_TOKENS,
  essenceSimilarity} from './bug-understand.mjs';

// Лента «Ход работы»: склейка должна быть видна владельцу, а не только в шагах
// проверки. Путь импорта тот же, что у службы работы (tools/bug-work.mjs).
import {recordBugEvent} from '../server/src/bug-events.mjs';
// Единая пауза службы жалоб (Task 4): состояние живёт в базе, а не в этом
// процессе, потому что таймер разборщика запускается снаружи.
import {readBugServiceState} from '../server/src/bug-service-state.mjs';
// Уведомление о выпуске (задача 2026-12-02, часть 3): подтверждённая ошибка
// без новой сборки не исправится, поэтому решение ложится в очередь push и в
// ленту «Ход работы» одним событием. Повторный разбор той же жалобы второго
// уведомления не даёт — ключ события `report:<id>`.
import {queueBugPush} from '../server/src/bug-push.mjs';

const run = promisify(execFile);

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Корень рабочей копии: tools/bug-diagnose.mjs → на уровень выше.
const REPO = path.resolve(HERE, '..');

// Канал проверки — тестовый (рабочая версия и рабочая база не трогаются).
const CHANNEL = 'working-test';
const VERSION_URL = 'https://iluxaspb.github.io/samosval-working-test/version.json';
const HEALTH_URL = 'https://samosval-test.iluxa.pro/health/ready';
const REPORTS_DIR = '/home/iluxa/samosval-bugs';
const REPORTS_FILE = path.join(REPORTS_DIR, 'reports.md');

const API_CONTAINER = 'samosval-api-working-test';
const PG_CONTAINER = 'samosval-postgres-ubuntu';
const DEFAULT_WORKSPACE = 'main_workspace';

const GATEWAY_URL = 'http://172.17.0.1:8651/m/it-admin/v1/chat/completions';
const OPENCODE_CONFIG = path.join(os.homedir(), '.config', 'opencode', 'opencode.json');

const WATCH_INTERVAL_MS = 120000;
// Зависшая в 'checking' жалоба старше этого срока считается брошенной упавшим
// процессом и возвращается в 'new' — иначе она застряла бы навсегда.
const STALE_CHECKING = '15 minutes';
// Предел разбора за один проход: таймер идёт раз в 2 минуты, поэтому проход
// не должен тянуться дольше. Не больше 5 жалоб за проход; при ручной проверке
// предел можно уменьшить переменной окружения.
const PASS_LIMIT = Number(process.env.SAMOSVAL_BUG_DIAGNOSE_BATCH || 5);

// Путь жалобы (решение владельца 02.12.2026): проверка → разбор → работа в
// OpenCode → решение владельца → выпуск. Старые значения остались ради записей
// прошлых выпусков и в файле показываются как «в архиве».
export const STATUS_LABELS = {new: 'новая', mulling: 'обдумывается', checking: 'проверяется', checked: 'проверено',
  analysis: 'на анализе', working: 'в работе', ready: 'ждёт решения', released: 'выпущено',
  archived: 'в архиве', fixed: 'в архиве', rejected: 'в архиве', duplicate: 'в архиве'};
export const VERDICT_LABELS = {confirmed: 'подтверждается', likely: 'скорее подтверждается', unclear: 'неясно', not_reproduced: 'не воспроизводится'};
export const SEVERITY_LABELS = {low: 'низкая', medium: 'средняя', high: 'высокая'};
// Категории жалоб (решение владельца 02.12.2026): ставит только служба.
// От категории зависит порядок проверки (критичные — первыми) и ставка монет.
export const CATEGORIES = ['bug', 'suggestion', 'critical'];
export const CATEGORY_LABELS = {bug: 'баг', suggestion: 'предложение', critical: 'критическая ошибка'};
const SCREEN_LABELS = {line: 'Линия', tabel: 'Таблица', lobby: 'Смена', admin: 'Админ', users: 'Юзеры', settings: 'Настройки', reports: 'Сводка'};

// ───────────────────────── чистые функции (их покрывают тесты) ─────────────────────────

// Ответ нейросети приходит «как получится»: иногда в ```json-обёртке, иногда с
// пояснением до/после JSON. Поэтому снимаем обёртку, находим первый целый
// {...} с учётом кавычек и только потом разбираем. Любое поле проверяем:
// мусор от модели не должен попасть в базу и в вознаграждение.
export function parseAiAnswer(raw) {
  const text = String(raw ?? '');
  const bare = text.replace(/```[a-zA-Z]*\s*/g, '').replace(/```/g, '');
  const start = bare.indexOf('{');
  let data = null;
  if (start >= 0) {
    const end = findJsonEnd(bare, start);
    if (end > start) {
      try { data = JSON.parse(bare.slice(start, end + 1)); } catch { data = null; }
    }
  }
  const pick = (list, value, fallback) => (list.includes(value) ? value : fallback);
  const verdict = pick(['confirmed', 'likely', 'unclear', 'not_reproduced'], data?.verdict, 'unclear');
  const severity = pick(['low', 'medium', 'high'], data?.severity, 'low');
  // Категория: неизвестное или отсутствующее значение — null, «ещё не
  // определена». Подставлять «баг» нельзя: служба тогда молча решала бы за
  // нейросеть, а категория влияет на порядок проверки и на монеты.
  const category = CATEGORIES.includes(data?.category) ? data.category : null;
  const rawValue = Number(data?.value);
  const value = Number.isFinite(rawValue) ? Math.min(5, Math.max(0, Math.round(rawValue))) : 0;
  const cause = shortText(data?.cause, 600);
  const nextStep = shortText(data?.next_step ?? data?.nextStep, 600);
  return {verdict, severity, category, value, cause, next_step: nextStep, parsed: Boolean(data)};
}

// Конец JSON-объекта: считаем фигурные скобки, но не внутри строк.
function findJsonEnd(text, start) {
  let depth = 0, inString = false, escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function shortText(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// Номер сборки в жалобе может быть коротким (8 знаков), а в манифесте —
// полным (16). Сравниваем по общему началу, но не меньше 8 знаков: иначе
// «совпадением» станет случайный префикс из двух символов.
export function buildMatches(reported, live) {
  const a = String(reported || '').trim().toLowerCase();
  const b = String(live || '').trim().toLowerCase();
  if (!a || !b) return false;
  const n = Math.min(a.length, b.length);
  return n >= 8 && a.slice(0, n) === b.slice(0, n);
}

// Окружение контейнера приходит как массив строк KEY=VALUE; нужен объект.
// Значения не логируются — в них есть пароль базы.
export function parseDockerEnv(lines) {
  const out = {};
  for (const line of Array.isArray(lines) ? lines : []) {
    const text = String(line ?? '');
    const eq = text.indexOf('=');
    if (eq <= 0) continue;
    out[text.slice(0, eq)] = text.slice(eq + 1);
  }
  return out;
}

// hourCycle h23 — чтобы полночь была «00:05», а не «24:05» в некоторых сборках ICU.
const MSK = new Intl.DateTimeFormat('ru-RU', {timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});

// Время по Москве в виде «01.12 20:15» — так жалобы читает владелец.
export function moscowStamp(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const parts = Object.fromEntries(MSK.formatToParts(date).map((p) => [p.type, p.value]));
  return `${parts.day}.${parts.month} ${parts.hour}:${parts.minute}`;
}

// Строка шага для консоли и журнала: ✓ прошло, ✗ не прошло, · не проверялось.
export function formatStep(step) {
  const mark = step?.ok === true ? '✓' : step?.ok === false ? '✗' : '·';
  return `${mark} ${step?.stage || 'шаг'}: ${step?.detail || ''}`;
}

// Заголовок выпуска в записи жалобы: «тест 1.17.9 (41d43733)».
export function channelLabel(report) {
  const tech = report?.tech && typeof report.tech === 'object' ? report.tech : {};
  const version = report?.version || tech.version || '—';
  const build = String(report?.build || tech.build || '');
  const channel = report?.channel || tech.channel || CHANNEL;
  const kind = channel === 'production' ? 'прод' : 'тест';
  return `${kind} ${version}${build ? ` (${build.slice(0, 8)})` : ''}`;
}

// Одна запись жалобы по разделу 7 договора.
export function formatReport(report) {
  const tech = report?.tech && typeof report.tech === 'object' ? report.tech : {};
  const screen = report?.screen_title || SCREEN_LABELS[report?.screen] || report?.screen || 'экран';
  const lines = [];
  lines.push(`## №${report?.number ?? '?'} · ${moscowStamp(report?.created_at)} · ${screen} · ${channelLabel(report)}`);
  const referrer = report?.referrer_name ? ` · привёл: ${report.referrer_name}` : '';
  const category = CATEGORY_LABELS[report?.category] ? ` · категория: ${CATEGORY_LABELS[report.category]}` : '';
  lines.push(`Автор: ${report?.author_name || '—'} (${report?.author_role || tech.role || '—'})${referrer} · статус: ${STATUS_LABELS[report?.status] || report?.status || '—'}${category}`);
  lines.push(`«${shortText(report?.message, 500)}»`);
  const steps = Array.isArray(report?.steps) ? report.steps : [];
  // Вердикт нейросети показывается отдельной строкой ниже, поэтому в «Проверке»
  // оставляем только фактические проверки — иначе строка распухает.
  const facts = steps.filter((step) => step?.stage !== 'нейросеть');
  if (facts.length) lines.push(`Проверка: ${shortText(facts.map((s) => s.detail).join('; '), 700)}`);
  const diagnosis = report?.diagnosis && typeof report.diagnosis === 'object' ? report.diagnosis : null;
  if (diagnosis?.verdict) {
    const value = report?.value_score ?? diagnosis.value ?? 0;
    lines.push(`Вердикт: ${VERDICT_LABELS[diagnosis.verdict] || diagnosis.verdict} · важность ${SEVERITY_LABELS[diagnosis.severity] || diagnosis.severity || '—'} · оценка ${value}`);
  }
  if (diagnosis && (diagnosis.cause || diagnosis.next_step)) {
    lines.push(`Причина: ${shortText(diagnosis.cause, 400) || '—'} Следующий шаг: ${shortText(diagnosis.next_step, 400) || '—'}`);
  }
  // Что подготовлено и что решил владелец — в файле это главное после вердикта.
  const candidate = report?.candidate && typeof report.candidate === 'object' ? report.candidate : null;
  if (candidate?.summary) lines.push(`Подготовлено: ${shortText(candidate.summary, 500)}`);
  if (candidate?.version || candidate?.build) {
    lines.push(`Версия ${candidate.version || '—'}${candidate.build ? ` · сборка ${String(candidate.build).slice(0, 8)}` : ''}`);
  }
  const decision = report?.decision && typeof report.decision === 'object' ? report.decision : null;
  if (decision?.type) {
    const words = {analyze: 'на анализ', launch: 'в работу', rework: 'на доработку', release: 'выпуск разрешён',
      done: 'закрыта как сделанная', reject: 'отклонена', duplicate: 'дубль', restore: 'возвращена из архива'};
    lines.push(`Решение владельца: ${words[String(decision.type).replace('bug.', '')] || decision.type}` +
      (decision.byName ? ` · ${decision.byName}` : '') + (decision.note ? ` · ${shortText(decision.note, 300)}` : ''));
  }
  if (report?.archive_note) lines.push(`Замечание при закрытии: ${shortText(report.archive_note, 300)}`);
  return lines.join('\n');
}

// Файл reports.md целиком. Разделы «Сводка», «В работе», «Проверено»,
// «Исправлено» — по договору; записи новые сверху. Отклонённые и дубли
// показываются в «Проверено» со своим статусом: отдельного раздела договор
// не предусматривает, а прятать их нельзя.
export function buildMarkdown({reports = [], worker = null, now = new Date()} = {}) {
  const rows = [...reports].sort((a, b) => time(b?.created_at) - time(a?.created_at));
  const counts = {new: 0, checking: 0, checked: 0, analysis: 0, working: 0, ready: 0, released: 0, archived: 0};
  const authors = new Map();
  for (const row of rows) {
    // Старые статусы (fixed/rejected/duplicate) считаются архивом: иначе
    // сумма по разделам не сошлась бы с числом записей в файле.
    const status = ['fixed', 'rejected', 'duplicate', 'archived'].includes(row?.status) ? 'archived' : row?.status;
    if (status in counts) counts[status] += 1;
    const key = row?.uid || '—';
    const author = authors.get(key) || {name: row?.author_name || '—', reports: 0, confirmed: 0, released: 0};
    author.reports += 1;
    if (row?.diagnosis?.verdict && ['confirmed', 'likely'].includes(row.diagnosis.verdict)) author.confirmed += 1;
    if (row?.status === 'released') author.released += 1;
    if (author.name === '—' && row?.author_name) author.name = row.author_name;
    authors.set(key, author);
  }
  const top = [...authors.values()].sort((a, b) => b.reports - a.reports || b.released - a.released).slice(0, 5);

  const out = [];
  out.push('# Жалобы «Самосвал»', '');
  out.push(`Обновлено: ${moscowStamp(now)} (МСК) · всего жалоб: ${rows.length}${workerNote(worker, now)}`, '');
  out.push('# Сводка', '');
  // Монет нет (решение владельца 02.12.2026): считаем этапы работы.
  out.push(`- новые: ${counts.new} · проверяются: ${counts.checking} · проверено: ${counts.checked} · на анализе: ${counts.analysis} · в работе: ${counts.working} · ждут решения: ${counts.ready} · выпущено: ${counts.released} · в архиве: ${counts.archived}`);
  // Категории считаются по тем же строкам, что и статусы: список берётся
  // целиком, поэтому цифры в файле всегда сходятся с записями ниже.
  const categories = {bug: 0, suggestion: 0, critical: 0, none: 0};
  for (const row of rows) {
    const key = CATEGORY_LABELS[row?.category] ? row.category : 'none';
    categories[key] += 1;
  }
  out.push(`- категории: баги ${categories.bug} · предложения ${categories.suggestion} · критично ${categories.critical} · не определено ${categories.none}`);
  if (top.length) out.push(`- кто находит: ${top.map((a) => `${a.name} — ${a.reports} (подтверждено ${a.confirmed}, выпущено ${a.released})`).join(' · ')}`);
  else out.push('- кто находит: пока никто');

  const groups = [
    ['Ждут проверки', rows.filter((r) => ['new', 'mulling', 'checking'].includes(r?.status))],
    ['В работе', rows.filter((r) => ['analysis', 'working'].includes(r?.status))],
    ['Проверено', rows.filter((r) => r?.status === 'checked')],
    ['Ждут решения владельца', rows.filter((r) => r?.status === 'ready')],
    ['Выпущено', rows.filter((r) => r?.status === 'released')],
    ['В архиве', rows.filter((r) => ['archived', 'fixed', 'rejected', 'duplicate'].includes(r?.status))],
  ];
  for (const [title, list] of groups) {
    out.push('', `# ${title}`, '');
    out.push(list.length ? list.map((r) => formatReport(r)).join('\n\n') : '_пока пусто_');
  }
  return `${out.join('\n')}\n`;
}

function workerNote(worker, now) {
  const at = worker?.last_run_at;
  if (!at) return ' · служба проверки ещё не запускалась';
  const age = time(now) - time(at);
  const stamp = moscowStamp(at);
  // 10 минут — вдвое больше интервала таймера: пропуск двух запусков подряд
  // означает, что служба не работает, и это видно прямо в файле.
  return age <= 10 * 60 * 1000 ? ` · служба проверки: работает (последний запуск ${stamp})` : ` · служба проверки: молчит с ${stamp}`;
}

function time(value) {
  const date = value instanceof Date ? value : new Date(value ?? 0);
  return Number.isNaN(date.getTime()) ? 0 : date.getTime();
}

// ───────────────────────── окружение: docker и база ─────────────────────────

// Окружение контейнера читаем через docker inspect: пароль не дублируется в
// файлах и не попадает в вывод. Ошибка docker — понятная и без секретов.
async function readContainerEnv(name) {
  try {
    const {stdout} = await run('docker', ['inspect', '-f', '{{json .Config.Env}}', name], {timeout: 15000, maxBuffer: 1 << 20});
    return parseDockerEnv(JSON.parse(stdout));
  } catch (error) {
    throw new Error(`не удалось прочитать окружение контейнера ${name} (docker inspect): ${firstLine(error)}`);
  }
}

// Адрес базы: PGHOST в контейнере — имя контейнера, с хоста оно не резолвится,
// поэтому берём IP из docker inspect.
async function readPgHost() {
  try {
    const {stdout} = await run('docker', ['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}', PG_CONTAINER], {timeout: 15000, maxBuffer: 1 << 20});
    const ip = String(stdout).trim().split(/\s+/).find(Boolean);
    if (!ip) throw new Error('у контейнера нет IP (не запущен?)');
    return ip;
  } catch (error) {
    throw new Error(`не удалось найти контейнер базы ${PG_CONTAINER}: ${firstLine(error)}`);
  }
}

async function readConnection() {
  const env = await readContainerEnv(API_CONTAINER);
  for (const key of ['POSTGRES_DB', 'POSTGRES_USER', 'POSTGRES_PASSWORD']) {
    if (!env[key]) throw new Error(`в контейнере ${API_CONTAINER} нет переменной ${key}`);
  }
  return {
    host: await readPgHost(),
    port: Number(env.PGPORT || 5432),
    // SAMOSVAL_BUG_DB — только для ручной проверки самой службы на отдельной
    // временной базе: боевой проход всегда берёт базу из окружения контейнера.
    database: process.env.SAMOSVAL_BUG_DB || env.POSTGRES_DB,
    user: env.POSTGRES_USER,
    password: env.POSTGRES_PASSWORD,
    workspace: env.WORKSPACE_ID || DEFAULT_WORKSPACE,
  };
}

// pg берём из server/node_modules — новых зависимостей не ставим.
async function loadPg() {
  try {
    const require = createRequire(path.join(REPO, 'server', 'package.json'));
    const pgPath = require.resolve('pg');
    const mod = await import(pathToFileURL(pgPath).href);
    return mod.default || mod;
  } catch (error) {
    throw new Error(`модуль pg не найден в server/node_modules: ${firstLine(error)}`);
  }
}

function firstLine(error) {
  const text = String(error?.stderr || error?.message || error || '').trim();
  return text.split('\n')[0].slice(0, 300);
}

// ───────────────────────── шаги проверки ─────────────────────────

async function stepVersion(report) {
  const tech = report.tech && typeof report.tech === 'object' ? report.tech : {};
  const wantVersion = String(report.version || tech.version || '').trim();
  const wantBuild = String(report.build || tech.build || '').trim();
  if (!wantVersion && !wantBuild) return {stage: 'версия', ok: false, detail: 'в жалобе нет версии и сборки'};
  const live = await fetchJson(`${VERSION_URL}?cb=${Date.now()}`, 10000);
  const liveVersion = String(live?.version || '');
  const liveBuild = String(live?.build || '');
  const versionOk = Boolean(wantVersion) && wantVersion === liveVersion;
  const buildOk = Boolean(wantBuild) && buildMatches(wantBuild, liveBuild);
  const parts = [];
  parts.push(versionOk ? `версия совпадает (${liveVersion})` : `версия в жалобе ${wantVersion || '—'}, на сайте ${liveVersion || '—'}`);
  parts.push(buildOk ? 'сборка совпадает' : `сборка в жалобе ${wantBuild || '—'}, на сайте ${liveBuild || '—'}`);
  return {stage: 'версия', ok: versionOk && buildOk, detail: parts.join('; ')};
}

async function stepBuild(report) {
  const tech = report.tech && typeof report.tech === 'object' ? report.tech : {};
  const build = String(report.build || tech.build || '').trim().toLowerCase();
  if (!/^[0-9a-f]{8,64}$/.test(build)) return {stage: 'сборка', ok: false, detail: 'в жалобе нет корректного номера сборки'};
  const buildRoot = path.join(REPO, 'working-test', 'build');
  const dirs = await readdir(buildRoot).catch(() => []);
  const dir = dirs.find((name) => name.toLowerCase().startsWith(build)) || null;
  if (!dir) return {stage: 'сборка', ok: false, detail: `каталога working-test/build/${build} нет — сборка не сохранилась`};

  let manifest;
  try {
    manifest = JSON.parse(await readFile(path.join(REPO, 'working-test', 'build-manifest.json'), 'utf8'));
  } catch (error) {
    return {stage: 'сборка', ok: false, detail: `build-manifest.json не читается: ${firstLine(error)}`};
  }
  // Манифест описывает текущий выпуск канала; жалоба со старой сборки получит
  // честное «не найдена в манифесте», а не ложное совпадение.
  if (!buildMatches(build, manifest.version)) {
    return {stage: 'сборка', ok: false, detail: `каталог ${dir} есть, но в build-manifest.json другая сборка (${manifest.version || '—'})`};
  }

  // Сверяем SHA-256 не больше чем у двух файлов: этого достаточно, чтобы
  // заметить подмену, и не тормозит проход на больших сборках.
  const assets = (Array.isArray(manifest.assets) ? manifest.assets : []).slice(0, 2);
  let checked = 0, matched = 0, broken = 0;
  for (const asset of assets) {
    const rel = String(asset?.url || '').replace(/^\.\//, '');
    if (!rel || !asset.sha256) continue;
    try {
      const data = await readFile(path.join(REPO, rel));
      const sha = createHash('sha256').update(data).digest('hex');
      checked += 1;
      if (sha === String(asset.sha256).toLowerCase()) matched += 1; else broken += 1;
    } catch {
      broken += 1;
    }
  }
  if (!checked) return {stage: 'сборка', ok: false, detail: `сборка ${dir} в манифесте, но файлы для сверки не найдены`};
  const ok = broken === 0 && matched > 0;
  return {stage: 'сборка', ok, detail: `сборка ${dir} найдена, sha256 совпал у ${matched} из ${checked} файлов${broken ? `, не совпал у ${broken}` : ''}`};
}

async function stepServer() {
  try {
    const response = await fetch(HEALTH_URL, {cache: 'no-store', signal: AbortSignal.timeout(10000)});
    const ok = response.status === 200;
    return {stage: 'сервер', ok, detail: ok ? 'health/ready отвечает 200' : `health/ready вернул ${response.status}`};
  } catch (error) {
    return {stage: 'сервер', ok: false, detail: `health/ready не ответил за 10 с: ${firstLine(error)}`};
  }
}

// Пас 1 — «прицел»: модель по карте выбирает до трёх вероятных элементов.
// Карты нет или она пуста — шаг честно говорит об этом, а разбор всё равно
// пройдёт: жалоба не должна потеряться из-за отсутствия карты.
async function stepSights(report, map) {
  const elements = (map?.elements || []);
  if (!elements.length) return {step: {stage: 'прицел', ok: false, detail: 'карта приложения пуста — разбираю без подсказок'}, candidates: []};
  let raw = '';
  try {
    raw = await askGateway(sightsPrompt(report, elements), SIGHTS_TOKENS, SIGHTS_TIMEOUT_MS);
  } catch (error) {
    return {step: {stage: 'прицел', ok: false, detail: `модель недоступна: ${firstLine(error)}`}, candidates: [], failed: true};
  }
  const parsed = parseSights(raw, {elementIds: elements.map((element) => element.id)});
  const names = parsed.candidates.map((candidate) => {
    const found = elements.find((element) => element.id === candidate.element);
    return found?.name || candidate.element;
  });
  return {
    step: {
      stage: 'прицел',
      ok: names.length > 0,
      detail: names.length ? `похоже на: ${names.join(', ')}` : 'по карте не узнал, разбираю по экрану',
    },
    candidates: parsed.candidates,
    raw,
    failed: false,
  };
}

// Пас 2 — «разбор»: по выбранным элементам и их настоящим файлам модель даёт
// понимание (элемент, файлы, причина, суть, уверенность) и вердикт. Файлы
// берутся из карты — поиска по словам больше нет.
async function stepClose(report, candidates, map) {
  const index = indexMap(map || {elements: []});
  // Что показываем модели: выбранные прицелом элементы, а если прицел пуст —
  // элементы экрана, с которого пришла жалоба. Потолок — 6: длинный список
  // размывает разбор и раздувает запрос.
  let elements = (candidates || []).map((candidate) => index.element(candidate.element)).filter(Boolean);
  if (!elements.length) elements = index.byScreen(report.screen);
  elements = elements.slice(0, 6);
  const fileSet = [...new Set(elements.flatMap((element) => element.files || []))];

  let raw = '';
  try {
    raw = await askGateway(closePrompt(report, elements), CLOSE_TOKENS, CLOSE_TIMEOUT_MS);
  } catch (error) {
    return {step: {stage: 'понимание', ok: false, detail: `модель недоступна: ${firstLine(error)}`}, answer: null, raw: '', files: []};
  }
  const answer = parseClose(raw, {elementIds: elements.map((element) => element.id), fileSet});
  if (!answer) return {step: {stage: 'понимание', ok: false, detail: 'ответ не разобрался как JSON'}, answer: null, raw, files: []};

  const element = index.element(answer.element);
  const elementLabel = element?.name ? `«${element.name}»` : 'элемент не определён';
  const files = answer.files.length ? answer.files : (element?.files || []).slice(0, 2);
  return {
    step: {
      stage: 'понимание',
      ok: Boolean(answer.element),
      detail: `${elementLabel}, уверенность ${answer.confidence}` +
        (files.length ? `; файлы: ${files.join(', ')}` : '; файлы не определены'),
    },
    answer,
    raw,
    files,
  };
}

async function stepTest(files) {
  const tests = new Set();
  for (const file of files.slice(0, 2)) {
    const dir = path.dirname(file);
    const list = await readdir(path.join(REPO, dir)).catch(() => []);
    for (const name of list) if (name.endsWith('.test.mjs')) tests.add(path.join(dir, name));
  }
  if (!tests.size) return {stage: 'тест', ok: null, detail: 'рядом с найденными файлами тестов нет'};
  const results = [];
  let allOk = true;
  for (const test of [...tests].slice(0, 2)) {
    try {
      await run(process.execPath, ['--test', test], {cwd: REPO, timeout: 60000, maxBuffer: 4 << 20});
      results.push(`${test}: прошёл`);
    } catch (error) {
      allOk = false;
      const reason = error?.killed ? 'таймаут 60 с' : `упал (код ${error?.code ?? '?'})`;
      results.push(`${test}: ${reason}`);
    }
  }
  return {stage: 'тест', ok: allOk, detail: results.join('; ')};
}

// Один запрос к шлюзу Hermes: ключ, модель и температура одинаковые для
// полной проверки и для короткой сортировки по категориям. Ошибка шлюза
// возвращается исключением — вызывающий сам решает, что записать в шаг.
//
// Жалоба №53 (05.12.2026): шлюз считает скрытые рассуждения модели внутри
// max_tokens (в ответе это completion_thinking_tokens). Если запаса мало,
// ответ обрывается посреди JSON, разбор пишет «ответ не разобрался как JSON»,
// а карточка — «модель не дала ответа», хотя модель ответила. Поэтому
// обрезанный ответ (finish_reason: length) переспрашивается один раз с двойным
// запасом, а если и его мало — шаг получает честную причину.
export async function askGateway(messages, maxTokens = 1200, timeoutMs = 60000, {fetchImpl = fetch, key = null} = {}) {
  const auth = key || await readGatewayKey();
  const ask = async tokens => {
    const response = await fetchImpl(GATEWAY_URL, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', Authorization: `Bearer ${auth}`},
      body: JSON.stringify({model: 'oc-general', max_tokens: tokens, temperature: 0.2, messages}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`шлюз ответил ${response.status}`);
    const body = await response.json();
    const choice = body?.choices?.[0] || {};
    return {content: choice.message?.content || '', truncated: choice.finish_reason === 'length'};
  };
  const first = await ask(maxTokens);
  if (!first.truncated) return first.content;
  const second = await ask(maxTokens * 2);
  if (second.truncated) throw new Error('ответ модели обрезан по лимиту токенов');
  return second.content;
}

// ───────────────────────── склейка похожих жалоб ─────────────────────────

// Сколько раз за проход можно спросить модель «одна ли это задача». Ответ
// модели ждёт до 30 с, поэтому без потолка большая очередь держала бы
// транзакцию минутами.
const GROUP_ASK_LIMIT = 6;

// Кого сравниваем: неархивные жалобы этого пространства, которые уже прошли
// или ещё ждут проверку. Номер считаем тем же подзапросом, что и в остальном
// файле, — иначе в шаге склейки были бы чужие номера.
const GROUP_CANDIDATES_SQL = `SELECT r.report_id, r.screen, r.screen_title, r.message, r.expected, r.tech,
        r.category, r.severity, r.diagnosis, r.created_at, r.group_id,
        g.status AS group_status, g.lead_report_id AS group_lead_report_id,
        (SELECT count(*)::int FROM bug_reports x
          WHERE x.workspace_id=r.workspace_id AND (x.created_at, x.report_id) <= (r.created_at, r.report_id)) AS number
   FROM bug_reports r
   LEFT JOIN bug_groups g ON g.workspace_id=r.workspace_id AND g.group_id=r.group_id
  WHERE r.workspace_id=$1 AND r.report_id<>$2
    AND r.status IN ('checked','new')
    -- Пожелание плана и карантин шума — не жалобы: в склейку не берём
    -- (урок 29: каждая независимая выборка жалоб фильтрует сама).
    AND r.kind<>'plan' AND r.quarantined_at IS NULL
    AND (r.group_id IS NULL OR g.status='open')
  ORDER BY r.created_at ASC, r.report_id ASC`;

// Открытая группа самой жалобы: если её уже зафиксировали («На анализ» или
// «Запустить»), состав менять нельзя — жалоба начнёт новую группу.
async function openGroupOf(client, workspace, groupId) {
  if (!groupId) return null;
  const {rows} = await client.query(
    'SELECT lead_report_id, status FROM bug_groups WHERE workspace_id=$1 AND group_id=$2',
    [workspace, groupId],
  );
  const row = rows[0];
  return row?.status === 'open' ? {group_id: groupId, lead_report_id: row.lead_report_id} : null;
}

// Более старая из двух жалоб: она и становится ведущей группы. При равном
// времени решает report_id — так выбор не зависит от порядка строк в базе.
function olderOf(a, b) {
  const at = time(a?.created_at);
  const bt = time(b?.created_at);
  if (at !== bt) return at <= bt ? a : b;
  return String(a?.report_id || '') <= String(b?.report_id || '') ? a : b;
}

// Может ли вторая жалоба войти в группу первой. Две разные открытые группы не
// сливаем: иначе состав уже начатой задачи поменялся бы незаметно.
function canJoin(current, other) {
  if (!other?.group_id) return true;
  if (other.group_status !== 'open') return false;
  return !current || other.group_id === current.group_id;
}

// Порядок сравнения: сначала жалобы с тем же элементом (самые вероятные), потом
// с общим местом в коде, потом с похожей сутью, остальные — по времени. Так при
// потолке вопросов модель спрашивают о тех, с кем склейка правдоподобнее.
function likelyFirst(self, rows) {
  const selfElement = reportElement(self);
  const selfEssence = reportEssence(self);
  const rank = (row) => {
    const element = reportElement(row);
    if (selfElement && element && selfElement === element) return 0;
    if (filesOverlap(self, row)) return 1;
    if (essenceSimilarity(selfEssence, reportEssence(row)) >= 0.3) return 2;
    return 3;
  };
  return [...rows].sort((a, b) => rank(a) - rank(b) || time(a.created_at) - time(b.created_at));
}

// Участники группы для общего вердикта: только неархивные жалобы. Номер
// считаем тем же подзапросом, что и в остальном файле, — иначе в вердикте
// группы были бы чужие номера.
const GROUP_MEMBERS_SQL = `SELECT r.report_id, r.message, r.expected, r.screen, r.screen_title,
        r.author_name, r.category, r.severity, r.diagnosis,
        (SELECT count(*)::int FROM bug_reports x
          WHERE x.workspace_id=r.workspace_id AND (x.created_at, x.report_id) <= (r.created_at, r.report_id)) AS number
   FROM bug_reports r
  WHERE r.workspace_id=$1 AND r.group_id=$2 AND r.archived_at IS NULL
  ORDER BY r.created_at ASC, r.report_id ASC`;

// Потолок одного запроса вердикта: ответ короткий (пять полей), но модель
// может думать до 30 с — дольше держать транзакцию нельзя.
const GROUP_VERDICT_TOKENS = 500;
const GROUP_VERDICT_TIMEOUT_MS = 30000;

// Общий вердикт группы (решение владельца 02.12.2026). Один запрос на всё
// вступление: если жалоба ничего нового не добавила (дубль), модель не
// спрашиваем вовсе. Битый ответ — не ошибка: прежний вердикт остаётся.
async function refreshGroupVerdict(client, workspace, groupId, ask) {
  const current = (await client.query(
    'SELECT verdict FROM bug_groups WHERE workspace_id=$1 AND group_id=$2 FOR UPDATE',
    [workspace, groupId],
  )).rows[0]?.verdict ?? null;
  const {rows: members} = await client.query(GROUP_MEMBERS_SQL, [workspace, groupId]);
  if (!verdictNeedsRefresh(members, current)) return null;
  const parsed = parseGroupVerdict(await ask(groupVerdictPrompt(members), GROUP_VERDICT_TOKENS, GROUP_VERDICT_TIMEOUT_MS));
  if (!parsed) return null;
  // texts — нормализованные тексты участников: по ним следующий проход решит,
  // нужен ли пересчёт. at — когда вывод вынесен, чтобы карточка не врала.
  const verdict = {
    ...parsed,
    texts: members.map((member) => normalizeText(member.message)).filter(Boolean),
    at: new Date().toISOString(),
  };
  await client.query(
    'UPDATE bug_groups SET verdict=$3::jsonb, updated_at=now() WHERE workspace_id=$1 AND group_id=$2',
    [workspace, groupId, JSON.stringify(verdict)],
  );
  return verdict;
}

// Заголовок события склейки: владелец сразу видит, с кем жалоба стала одной
// задачей. Длинный список в ленте не читается, поэтому показываем четыре
// номера, а остальные — счётчиком.
function groupedTitle(number, others) {
  const list = others.slice(0, 4).map((other) => `№${other}`).join(', ');
  const rest = others.length - 4;
  return `Жалоба №${number} — вместе с ${list}${rest > 0 ? ` и ещё ${rest}` : ''}`;
}

// Событие «жалоба вошла в общую задачу». Автора не заполняем: склейку сделала
// автопроверка, а не человек. Остальных участников берём из фактического
// состава группы, а не из пары: к моменту записи жалоба уже в группе.
async function recordGroupedEvent(client, workspace, self, other, group, elementName) {
  const {rows: members} = await client.query(GROUP_MEMBERS_SQL, [workspace, group.group_id]);
  const others = members.filter((member) => member.report_id !== self.report_id).map((member) => member.number);
  await recordBugEvent(client, {
    workspaceId: workspace,
    reportId: self.report_id,
    reportNumber: self.number,
    reportTitle: String(self.message || '').slice(0, 60),
    kind: 'grouped',
    title: groupedTitle(self.number, others.length ? others : [other.number]),
    detail: groupCandidate(self, other, {elementName}).why,
  });
}

// Записать обе жалобы в группу и, если текст почти дословный, пометить дубль.
// Возвращает группу, чтобы следующие жалобы входили уже в неё же.
async function enterGroup(client, workspace, self, other, current, ask, elementName) {
  let group;
  if (current && other.group_id === current.group_id) {
    group = current;
  } else if (other.group_id && other.group_status === 'open') {
    // У второй жалобы уже есть открытая группа — вступаем в неё. Ведущую
    // пересчитаем ниже по фактическому составу группы.
    group = {group_id: other.group_id, lead_report_id: other.group_lead_report_id || other.report_id};
  } else if (current) {
    group = current;
  } else {
    const lead = olderOf(self, other);
    group = {group_id: `grp_${randomUUID()}`, lead_report_id: lead.report_id};
    await client.query(
      `INSERT INTO bug_groups(workspace_id, group_id, lead_report_id, status)
       VALUES ($1,$2,$3,'open') ON CONFLICT (workspace_id, group_id) DO NOTHING`,
      [workspace, group.group_id, group.lead_report_id],
    );
  }
  // Была ли проверяемая жалоба в этой группе до вызова. В одном проходе
  // enterGroup зовётся на каждую похожую жалобу; вступление одно, поэтому и
  // событие в ленту должно быть одно, а не на каждую пару участников.
  const selfWasIn = self.group_id === group.group_id;
  for (const reportId of [self.report_id, other.report_id]) {
    await client.query(
      'UPDATE bug_reports SET group_id=$3, updated_at=now() WHERE workspace_id=$1 AND report_id=$2',
      [workspace, reportId, group.group_id],
    );
  }
  // Ведущая — самая старая жалоба группы, и её номер показывает карточка.
  // Пересчитываем после вступления (состав уже обновлён): иначе жалоба старше
  // ведущей вошла бы в чужую открытую группу, а карточка показывала бы номер
  // не самой старой — владелец искал бы жалобу не там.
  const lead = (await client.query(
    `UPDATE bug_groups SET lead_report_id = (
              SELECT r.report_id FROM bug_reports r
               WHERE r.workspace_id=$1 AND r.group_id=$2
               ORDER BY r.created_at, r.report_id LIMIT 1), updated_at=now()
      WHERE workspace_id=$1 AND group_id=$2
      RETURNING lead_report_id`,
    [workspace, group.group_id],
  )).rows[0];
  if (lead && lead.lead_report_id) group.lead_report_id = lead.lead_report_id;
  // Дубль — более новая из двух: ведущая остаётся главной карточкой группы.
  if (isNearDuplicate(self, other)) {
    const duplicate = olderOf(self, other) === self ? other : self;
    await client.query(
      'UPDATE bug_reports SET duplicate_of=$3, updated_at=now() WHERE workspace_id=$1 AND report_id=$2',
      [workspace, duplicate.report_id, group.lead_report_id],
    );
  }
  // Строка в ленту «Ход работы»: владелец должен видеть, что жалоба ушла в
  // общую задачу, не заходя в OpenCode. Свой SAVEPOINT по образцу вердикта:
  // упавшая запись ленты не отменяет склейку — жалоба уже в группе.
  if (!selfWasIn) {
    try {
      await client.query('SAVEPOINT bug_group_event');
      await recordGroupedEvent(client, workspace, self, other, group, elementName);
      await client.query('RELEASE SAVEPOINT bug_group_event');
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT bug_group_event').catch(() => {});
      log(`жалоба №${self.number}: событие склейки не записано — ${firstLine(error)}`);
    }
  }
  // Общий вердикт обновляем после того, как состав и ведущая уже записаны.
  // Свой SAVEPOINT: упавший запрос к модели или SQL вердикта не должен
  // отменять склейку — жалоба уже в группе, а вердикт можно вынести позже.
  try {
    await client.query('SAVEPOINT bug_group_verdict');
    await refreshGroupVerdict(client, workspace, group.group_id, ask);
    await client.query('RELEASE SAVEPOINT bug_group_verdict');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT bug_group_verdict').catch(() => {});
  }
  return group;
}

// Проход склейки внутри транзакции сохранения результата. Ошибка любого рода
// (модель, битый ответ, SQL) не должна отменять проверку: возвращаем шаг с
// ok:false и оставляем жалобу отдельной. SAVEPOINT нужен потому, что ошибка
// SQL обрывает транзакцию целиком — откат к точке возвращает её в рабочее
// состояние.
export async function stepGroup(report, diagnosis, client, workspace, {ask = askGateway, map = null} = {}) {
  const self = {...report, diagnosis};
  try {
    await client.query('SAVEPOINT bug_group');
    const step = await groupWithOthers(self, client, workspace, ask, map);
    await client.query('RELEASE SAVEPOINT bug_group');
    return step;
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT bug_group').catch(() => {});
    return {stage: 'склейка', ok: false, detail: `склейка не удалась: ${firstLine(error)}`};
  }
}

// Человеческое имя элемента карты для шага и события склейки: владелец должен
// видеть «тот же элемент: «Счётчик „Люди онлайн“»», а не технический id.
function elementNamer(map) {
  if (!map?.elements) return undefined;
  const byId = new Map(map.elements.map((element) => [element.id, element.name]));
  return (id) => byId.get(id) || '';
}

async function groupWithOthers(self, client, workspace, ask, map) {
  const elementName = elementNamer(map);
  let current = await openGroupOf(client, workspace, self.group_id);
  const {rows} = await client.query(GROUP_CANDIDATES_SQL, [workspace, self.report_id]);
  const joined = [];
  let asked = 0;
  for (const other of likelyFirst(self, rows)) {
    if (!canJoin(current, other)) continue;
    // Дешёвый отбор без модели: разная важность или нет общих признаков —
    // вопрос не задаём вовсе. Экран в отборе не участвует: жалоба на общий
    // элемент приходит с той вкладки, где человек был.
    if (!groupCandidate(self, other, {elementName}).ok) continue;
    // Потолок вопросов: очередь из десятков жалоб не должна держать транзакцию
    // минутами. Оставшиеся не вошли — значит останутся отдельными, как при
    // «не успели склеить».
    if (asked >= GROUP_ASK_LIMIT) break;
    asked += 1;
    const answer = parseGroupAnswer(await ask(groupPrompt(self, other), 400, 30000));
    // Битый ответ — это сбой, а не «нет»: бросаем наверх, чтобы откатиться к
    // точке сохранения и оставить жалобу отдельной (а не склеить наугад).
    if (answer.why === 'ответ не разобрался') throw new Error('ответ модели не разобрался');
    if (!answer.same) continue;
    current = await enterGroup(client, workspace, self, other, current, ask, elementName);
    self.group_id = current.group_id;
    if (!joined.includes(other.number)) joined.push(other.number);
  }
  if (joined.length) {
    return {stage: 'склейка', ok: true, detail: `вместе с ${joined.map((n) => `№${n}`).join(', ')}`};
  }
  return {stage: 'склейка', ok: false, detail: 'похожих не нашлось'};
}

// Короткая сортировка по категориям ДО полной проверки: иначе критичную
// жалобу не отличить от предложения, пока она не проверена, и «критичные
// первыми» превратилось бы в пустые слова. Запрос дешёвый (мало токенов),
// ответ — только категория. Ошибка шлюза не мешает проверке: жалоба просто
// останется без категории до полного ответа нейросети.
async function classifyCategory(report) {
  const tech = report.tech && typeof report.tech === 'object' ? report.tech : {};
  const messages = [
    {role: 'system', content: 'Ты сортируешь жалобы на приложение «Самосвал». Отвечай строго одним JSON-объектом, без пояснений.'},
    {role: 'user', content: [
      `Экран: ${report.screen_title || report.screen || '—'}, роль: ${report.author_role || tech.role || '—'}`,
      `Что написал человек: ${shortText(report.message, 1200)}`,
      report.expected ? `Что ожидал: ${shortText(report.expected, 600)}` : '',
      'К какой категории относится жалоба? bug — сломалось и работает неправильно; suggestion — работает, но нужно иначе (удобство, новая возможность); critical — не работает совсем: экран не открывается, данные теряются, смена встала.',
      '{"category":"bug|suggestion|critical"}',
    ].filter(Boolean).join('\n')},
  ];
  const raw = await askGateway(messages, GROUP_TOKENS, 20000);
  return parseAiAnswer(raw).category;
}

// Ключ шлюза лежит в конфигурации OpenCode. В лог и в файлы он не попадает —
// только в заголовок запроса.
async function readGatewayKey() {
  let config;
  try {
    config = JSON.parse(await readFile(OPENCODE_CONFIG, 'utf8'));
  } catch (error) {
    throw new Error(`не читается ${OPENCODE_CONFIG}: ${firstLine(error)}`);
  }
  const key = config?.provider?.['hermes-proxy']?.options?.apiKey;
  if (!key) throw new Error('в конфигурации OpenCode нет ключа провайдера hermes-proxy');
  return key;
}

async function fetchJson(url, timeoutMs) {
  const response = await fetch(url, {cache: 'no-store', signal: AbortSignal.timeout(timeoutMs)});
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

// Один проход: все шаги идут по порядку, сбой шага не роняет проход —
// он превращается в шаг с ok=false, потому что проверка обязана закончиться.
async function runChecks(report, map) {
  const steps = [];
  // След обдумывания: две попытки (прицел и разбор) с сырыми ответами модели.
  // Сохраняется в bug_mulls в той же транзакции, что и результат проверки.
  const mulls = [];
  const push = (step) => { steps.push(step); log(formatStep(step)); return step; };

  // Шаг 0 — категория из короткой сортировки (именно она задаёт порядок очереди).
  // Пишется в журнал, чтобы в админке и в файле было видно, как жалоба попала
  // в «баг / предложение / критично», а не только итоговый вердикт.
  push(report.category
    ? {stage: 'категория', ok: true, detail: `сортировка определила: ${CATEGORY_LABELS[report.category]}`}
    : {stage: 'категория', ok: false, detail: 'категория ещё не определена (короткая сортировка не прошла)'});

  try { push(await stepVersion(report)); } catch (error) { push({stage: 'версия', ok: false, detail: `не удалось сверить версию: ${firstLine(error)}`}); }
  try { push(await stepBuild(report)); } catch (error) { push({stage: 'сборка', ok: false, detail: `не удалось проверить сборку: ${firstLine(error)}`}); }
  try { push(await stepServer()); } catch (error) { push({stage: 'сервер', ok: false, detail: `не удалось проверить сервер: ${firstLine(error)}`}); }

  // Пас 1 — прицел по карте. Пас 2 — разбор по выбранным элементам. Это замена
  // старому «поиску слов в коде»: файлы теперь приходят из карты, а не из grep.
  let candidates = [];
  try {
    const sights = await stepSights(report, map);
    candidates = sights.candidates;
    push(sights.step);
    mulls.push({attempt: 1, stage: 'sights', question: 'к каким элементам карты относится жалоба', answer: sights.raw || '', parsed: {candidates}, ok: !sights.failed && candidates.length > 0});
  } catch (error) { push({stage: 'прицел', ok: false, detail: `прицел не удался: ${firstLine(error)}`}); }

  let answer = null;
  let files = [];
  try {
    const close = await stepClose(report, candidates, map);
    answer = close.answer;
    files = close.files;
    push(close.step);
    mulls.push({attempt: 2, stage: 'close', question: 'разбор жалобы по элементам карты', answer: close.raw || '', parsed: answer, ok: Boolean(answer)});
  } catch (error) { push({stage: 'понимание', ok: false, detail: `разбор не удался: ${firstLine(error)}`}); }

  try { push(await stepTest(files)); } catch (error) { push({stage: 'тест', ok: false, detail: `тест не запустился: ${firstLine(error)}`}); }

  const diagnosis = {
    verdict: answer?.verdict || 'unclear',
    severity: answer?.severity || 'low',
    // Разбор по карте видит больше короткой сортировки, поэтому его категория
    // главнее. Если модель категорию не назвала, остаётся та, что уже записана
    // при сортировке (или NULL — «не определена»).
    category: answer?.category || null,
    value: answer?.value ?? 0,
    cause: answer?.cause || 'модель не дала ответа',
    next_step: answer?.next_step || 'разобрать жалобу вручную',
    // Файлы элемента из карты: по ним склейка понимает, что две жалобы про
    // одно место, и по ним же запускается тест рядом.
    files: Array.isArray(files) ? files : [],
    // Понимание жалобы: что за элемент, в чём суть, насколько уверена модель.
    // Именно суть позволяет склеить жалобы, пришедшие с разных экранов.
    understanding: {
      element: answer?.element ?? null,
      // Человеческое название элемента: в карточке владелец должен читать
      // «Счётчик „Люди онлайн“», а не технический id.
      name: (answer?.element && indexMap(map || {elements: []}).element(answer.element)?.name) || '',
      essence: answer?.essence || '',
      confidence: answer?.confidence ?? 0,
    },
    steps: steps.map(({stage, detail, ok}) => ({stage, detail, ok})),
    checkedAt: new Date().toISOString(),
    source: 'bug-diagnose',
  };
  return {steps, diagnosis, mulls};
}

// ───────────────────────── база ─────────────────────────
//
// Почему здесь свой SQL, а не server/src/bug-store.mjs: служба — отдельный
// процесс вне контейнера и должна переживать правки серверных модулей (её
// нельзя сломать переименованием функции в API-слое). Общий договор — миграция
// server/sql/039_bug_reports.sql: имена таблиц, колонок и статусов берутся
// оттуда, а не из кода сервера. Запись результата идёт одной транзакцией, чтобы
// шаги, вердикт, важность и ценность не разъехались при сбое.

async function ensureTables(pool, workspace) {
  const {rows} = await pool.query(
    `SELECT to_regclass('public.bug_reports') IS NOT NULL AS reports,
            to_regclass('public.bug_report_steps') IS NOT NULL AS steps,
            to_regclass('public.bug_worker_state') IS NOT NULL AS worker,
            EXISTS(SELECT 1 FROM information_schema.columns
                    WHERE table_schema='public' AND table_name='bug_reports' AND column_name='category') AS category`,
  );
  const row = rows[0] || {};
  if (!row.reports || !row.steps || !row.worker) {
    throw new Error('таблиц жалоб в базе нет (миграция 039 не выполнена) — проверять нечего');
  }
  // Категория появилась позже (миграция 040). Без неё служба не смогла бы
  // сохранить вердикт, поэтому говорим прямо, чего не хватает.
  if (!row.category) {
    throw new Error('в таблице жалоб нет поля category (миграция 040 не выполнена)');
  }
  await pool.query('SELECT 1 FROM bug_reports WHERE workspace_id=$1 LIMIT 1', [workspace]);
}

// Брошенные проверки возвращаем в очередь: процесс мог упасть между 'mulling'
// (обдумыванием) и записью результата. Старые 'checking' тоже чиним — записи,
// начатые до перехода на буфер обдумывания.
export async function requeueStale(pool, workspace) {
  const {rowCount} = await pool.query(
    `UPDATE bug_reports SET status='new', updated_at=now()
     WHERE workspace_id=$1 AND status IN ('mulling','checking') AND updated_at < now() - interval '${STALE_CHECKING}'`,
    [workspace],
  );
  if (rowCount) log(`вернул в очередь зависших проверок: ${rowCount}`);
}

// Короткая сортировка новых жалоб по категориям (решение владельца 02.12.2026).
// За проход — не больше пяти: полная проверка одной жалобы важнее, чем
// категории всего списка. Ошибка шлюза прекращает сортировку и не мешает
// проверке: жалоба получит категорию из полного ответа нейросети.
async function classifyPending(pool, workspace) {
  // Берём все жалобы без категории, а не только новые: категория могла не
  // появиться у старых записей (до миграции 040) или не дойти из-за сбоя
  // шлюза. Категория не зависит от статуса, поэтому «проверено» тоже
  // досортировывается — иначе в админке навсегда осталось бы «не определена».
  const {rows} = await pool.query(
    `SELECT report_id, author_role, screen, screen_title, message, expected, tech
       FROM bug_reports
      WHERE workspace_id=$1 AND category IS NULL
        -- Пожелание плана и карантин шума не жалобы: модель на них не тратим.
        AND kind<>'plan' AND quarantined_at IS NULL
      ORDER BY created_at ASC, report_id ASC
      LIMIT 5`,
    [workspace],
  );
  let done = 0;
  for (const row of rows) {
    let category = null;
    try {
      category = await classifyCategory(row);
    } catch (error) {
      log(`категория не определена: ${firstLine(error)}`);
      break;
    }
    if (!category) continue;
    // Условие category IS NULL не даёт переписать категорию, если её успел
    // поставить другой проход.
    await pool.query(
      'UPDATE bug_reports SET category=$3, updated_at=now() WHERE workspace_id=$1 AND report_id=$2 AND category IS NULL',
      [workspace, row.report_id, category],
    );
    done += 1;
  }
  if (done) log(`отсортировано по категориям: ${done}`);
  return done;
}

// Берём ровно одну жалобу и сразу помечаем 'mulling' (обдумывается) в той же
// транзакции: SKIP LOCKED не даёт двум проходам схватить одну и ту же запись.
// Пока идёт обдумывание, жалоба не склеивается и не получает вердикт — это и
// есть буфер: непонятая жалоба никуда не прикрепляется.
// exclude — жалобы, которые в этом проходе уже упали: их не берём повторно,
// иначе одна сломанная жалоба крутилась бы до предела прохода.
export async function claimReport(pool, workspace, {exclude = []} = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const {rows} = await client.query(
      `SELECT report_id, uid, author_name, author_role, referrer_name, screen, screen_title,
              message, expected, tech, version, build, channel, status, category, created_at, group_id
       FROM bug_reports
       WHERE workspace_id=$1 AND status='new' AND NOT (report_id = ANY($2::text[]))
         -- Пожелания плана разбирает служба плана (договор §9): разборщик
         -- жалоб не должен искать причину поломки в «хочу липкую шапку».
         AND kind<>'plan'
         -- Карантин шума (Task 5) — не жалоба: он ждёт решения владельца и не
         -- тратит проход разборщика.
         AND quarantined_at IS NULL
         -- Пауза службы (Task 4): проверка в том же запросе, что и claim, —
         -- пауза, включённая между проходом и claim, не даёт взять жалобу.
         AND NOT EXISTS (SELECT 1 FROM bug_service_state s
                          WHERE s.workspace_id=$1 AND s.paused)
       ORDER BY CASE WHEN category='critical' THEN 0 ELSE 1 END, created_at ASC, report_id ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED`,
      [workspace, exclude],
    );
    const report = rows[0];
    if (!report) {
      await client.query('ROLLBACK');
      return null;
    }
    await client.query(
      `UPDATE bug_reports SET status='mulling', updated_at=now() WHERE workspace_id=$1 AND report_id=$2`,
      [workspace, report.report_id],
    );
    // Номер для человека («Жалоба №12») считаем на стороне базы: JS-Date
    // теряет микросекунды timestamptz, и сравнение дат из приложения могло бы
    // посчитать номер на единицу меньше.
    const ordinal = await client.query(
      `SELECT (SELECT count(*)::int FROM bug_reports x
               WHERE x.workspace_id=$1 AND (x.created_at, x.report_id) <= (y.created_at, y.report_id)) AS number
       FROM bug_reports y WHERE y.workspace_id=$1 AND y.report_id=$2`,
      [workspace, report.report_id],
    );
    report.number = ordinal.rows[0]?.number || 1;
    await client.query('COMMIT');
    return report;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// Живость службы: последний запуск виден в админке и в файле жалоб.
async function heartbeat(pool, workspace, note, reportId = null) {
  await pool.query(
    `INSERT INTO bug_worker_state(workspace_id, last_run_at, last_report_id, note)
     VALUES ($1, now(), $2, $3)
     ON CONFLICT(workspace_id) DO UPDATE
       SET last_run_at=now(),
           last_report_id=COALESCE(EXCLUDED.last_report_id, bug_worker_state.last_report_id),
           note=EXCLUDED.note`,
    [workspace, reportId, note],
  );
}

// «Нужно обновление»: разбор подтвердил ошибку — без новой сборки её не
// исправить. Уведомление админам уходит через очередь (push), а в ленту
// «Ход работы» пишется событие `release_needed`, чтобы владелец видел решение
// там же, где «Выпуск запрошен».
//
// Повторный разбор той же жалобы молчит: ключ события `report:<id>` в очереди
// уже есть, значит уведомление и строку ленты уже поставили. Неуверенный
// вердикт (unclear/not_reproduced) повода для выпуска не даёт.
async function announceRelease(client, workspace, report, diagnosis) {
  const verdict = diagnosis && diagnosis.verdict;
  if (verdict !== 'confirmed' && verdict !== 'likely') return null;
  try {
    const message = shortText(report.message, 120) || 'без текста';
    const queued = await queueBugPush(client, {
      eventKey: `report:${report.report_id}`,
      title: 'Нужно обновление',
      body: `Жалоба №${report.number}: ${message}`,
      workspaceId: workspace,
    });
    if (!queued.queued) return null;
    await recordBugEvent(client, {
      workspaceId: workspace,
      reportId: report.report_id,
      reportNumber: report.number,
      reportTitle: shortText(report.message, 60),
      kind: 'release_needed',
      title: `Жалоба №${report.number}: нужно обновление`,
      detail: shortText(diagnosis.cause, 200) || null,
    });
    return queued;
  } catch (error) {
    // Очередь уведомлений не должна отменять сохранённый результат проверки.
    log(`жалоба №${report.number}: уведомление о выпуске не поставлено (${firstLine(error)})`);
    return null;
  }
}

// Сохранение результата одной транзакцией: шаги, вердикт и склейка с похожими
// жалобами. Склейка идёт здесь, а не в runChecks, потому что ей нужен client
// этой же транзакции — отдельное соединение могло бы записать группу, а
// результат проверки потерять.
export async function saveResult(pool, workspace, report, steps, diagnosis, {group = true, ask = askGateway, map = null, mulls = []} = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // След обдумывания пишется в той же транзакции, что и результат: буфер не
    // должен оторваться от вывода. Старые попытки этой жалобы заменяем — след
    // не растёт с каждым перезапуском.
    if (mulls.length) {
      await client.query('DELETE FROM bug_mulls WHERE workspace_id=$1 AND report_id=$2', [workspace, report.report_id]);
      for (const mull of mulls) {
        await client.query(
          `INSERT INTO bug_mulls(workspace_id, report_id, attempt, stage, question, answer, parsed, ok)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (workspace_id, report_id, attempt) DO UPDATE
             SET stage=EXCLUDED.stage, question=EXCLUDED.question, answer=EXCLUDED.answer,
                 parsed=EXCLUDED.parsed, ok=EXCLUDED.ok, created_at=now()`,
          [workspace, report.report_id, mull.attempt, mull.stage, mull.question,
            mull.answer || null, mull.parsed ? JSON.stringify(mull.parsed) : null, mull.ok === true],
        );
      }
    }
    if (group) {
      const step = await stepGroup(report, diagnosis, client, workspace, {ask, map});
      steps.push(step);
      if (Array.isArray(diagnosis.steps)) diagnosis.steps.push({stage: step.stage, detail: step.detail, ok: step.ok});
      log(formatStep(step));
    }
    await client.query('DELETE FROM bug_report_steps WHERE workspace_id=$1 AND report_id=$2', [workspace, report.report_id]);
    for (let i = 0; i < steps.length; i += 1) {
      await client.query(
        'INSERT INTO bug_report_steps(workspace_id, report_id, step_no, stage, detail, ok) VALUES ($1,$2,$3,$4,$5,$6)',
        [workspace, report.report_id, i + 1, steps[i].stage, steps[i].detail, steps[i].ok],
      );
    }
    await client.query(
      `UPDATE bug_reports
       SET status='checked', severity=$3, value_score=$4, category=COALESCE($6, category), diagnosis=$5, updated_at=now()
       WHERE workspace_id=$1 AND report_id=$2`,
      [workspace, report.report_id, diagnosis.severity, diagnosis.value, JSON.stringify(diagnosis), diagnosis.category || null],
    );
    await heartbeat(client, workspace, `проверена жалоба №${report.number}`, report.report_id);
    await announceRelease(client, workspace, report, diagnosis);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// Откат захвата: если сохранить результат не удалось, жалоба должна вернуться
// в очередь, а не остаться в 'checking' до утра.
// Отдельно про потерю связи с базой: если подключение упало ДО захвата, жалоба
// осталась 'new' — трогать нечего. Если упало ПОСЛЕ захвата (проверка шла, а
// сохранить не успели), эта функция возвращает её в 'new'. Если же процесс
// убили посреди прохода и откатить не успели, жалобу подберёт requeueStale
// через 15 минут — поэтому брошенных проверок не остаётся.
export async function releaseReport(pool, workspace, reportId) {
  await pool.query(
    `UPDATE bug_reports SET status='new', updated_at=now() WHERE workspace_id=$1 AND report_id=$2 AND status IN ('mulling','checking')`,
    [workspace, reportId],
  );
}

async function loadReports(pool, workspace) {
  // 500 последних жалоб — файл не должен расти бесконечно; старые записи
  // остаются в базе и видны в админке.
  const {rows} = await pool.query(
    `SELECT r.report_id, r.uid, r.author_name, r.author_role, r.referrer_name, r.screen, r.screen_title,
            r.message, r.expected, r.tech, r.version, r.build, r.channel, r.status, r.category, r.severity,
            r.value_score, r.diagnosis, r.created_at, r.updated_at,
            r.candidate, r.decision, r.archive_note,
            (SELECT count(*)::int FROM bug_reports x WHERE x.workspace_id=r.workspace_id AND x.created_at <= r.created_at) AS number
     FROM bug_reports r
     WHERE r.workspace_id=$1
       -- Файл жалоб — про жалобы: пожелание плана и карантин шума в него не
       -- попадают (у плана свой список, у карантина отдельная выдача).
       AND r.kind<>'plan' AND r.quarantined_at IS NULL
     ORDER BY r.created_at DESC
     LIMIT 500`,
    [workspace],
  );
  const steps = await pool.query(
    `SELECT s.report_id, s.stage, s.detail, s.ok, s.at
     FROM bug_report_steps s
     JOIN bug_reports r ON r.workspace_id=s.workspace_id AND r.report_id=s.report_id
     WHERE s.workspace_id=$1
     ORDER BY s.report_id, s.step_no`,
    [workspace],
  );
  const byReport = new Map();
  for (const row of steps.rows) {
    if (!byReport.has(row.report_id)) byReport.set(row.report_id, []);
    byReport.get(row.report_id).push({stage: row.stage, detail: row.detail, ok: row.ok, at: row.at});
  }
  return rows.map((row) => ({...row, steps: byReport.get(row.report_id) || []}));
}

async function readWorker(pool, workspace) {
  const {rows} = await pool.query('SELECT last_run_at, last_report_id, note FROM bug_worker_state WHERE workspace_id=$1', [workspace]);
  return rows[0] || null;
}

// Файл жалоб пересобирается целиком: так не бывает расхождений между базой и
// файлом. Пишем через временный файл и rename — читатель не увидит половину.
async function rebuildReport(pool, workspace) {
  const [reports, worker] = await Promise.all([loadReports(pool, workspace), readWorker(pool, workspace)]);
  const markdown = buildMarkdown({reports, worker, now: new Date()});
  await mkdir(REPORTS_DIR, {recursive: true});
  const tmp = `${REPORTS_FILE}.tmp`;
  await writeFile(tmp, markdown, 'utf8');
  await rename(tmp, REPORTS_FILE);
  log(`файл жалоб обновлён: ${reports.length} записей`);
  return reports.length;
}

// ───────────────────────── проход и режимы ─────────────────────────

// Один проход разбора: берём новые жалобы пачкой, пока они есть и не исчерпан
// предел. Раньше за проход разбиралась ровно одна жалоба, и очередь из десяти
// человек ждала десять проходов по две минуты. Теперь проход забирает до
// PASS_LIMIT жалоб, а файл жалоб пересобирается один раз в конце.
//
// Ошибка одной жалобы проход не роняет: жалоба возвращается в очередь
// (releaseReport), её разберёт следующий проход. Повторно в этом же проходе
// её не берём (exclude) — иначе упавшая жалоба крутилась бы до предела.
// Предел считает попытки, а не только успехи: проход ограничен по времени.
export async function diagnosePass(pool, workspace, {map = null, limit = PASS_LIMIT,
  claim = claimReport, release = releaseReport, check = runChecks, save = saveResult} = {}) {
  const failed = [];
  let checked = 0;
  let attempts = 0;
  while (attempts < limit) {
    const report = await claim(pool, workspace, {exclude: failed});
    if (!report) break;
    attempts += 1;
    log(`проверяю жалобу №${report.number} (экран ${report.screen || '—'}, роль ${report.author_role || '—'})`);
    try {
      const {steps, diagnosis, mulls} = await check(report, map);
      await save(pool, workspace, report, steps, diagnosis, {map, mulls});
      checked += 1;
      log(`жалоба №${report.number}: ${diagnosis.verdict}, ценность ${diagnosis.value}`);
    } catch (error) {
      failed.push(report.report_id);
      await release(pool, workspace, report.report_id).catch(() => {});
      log(`жалоба №${report.number} не разобралась: ${firstLine(error)}`);
    }
  }
  return {checked, failed: failed.length};
}

async function runOnce({reportOnly = false} = {}) {
  const conn = await readConnection();
  const {Pool} = await loadPg();
  const pool = new Pool({
    host: conn.host,
    port: conn.port,
    database: conn.database,
    user: conn.user,
    password: conn.password,
    max: 2,
    connectionTimeoutMillis: 8000,
    statement_timeout: 20000,
  });
  try {
    await ensureTables(pool, conn.workspace);
    if (reportOnly) {
      await rebuildReport(pool, conn.workspace);
      return {ok: true, checked: 0};
    }
    await requeueStale(pool, conn.workspace);
    // Пауза службы (Task 4): брошенные проверки вернули выше (это уборка), а
    // новую работу не начинаем — ни сортировку категорий, ни разбор, ни
    // доразбор. Внешние вызовы модели при паузе не делаются вовсе.
    const service = await readBugServiceState(pool, conn.workspace);
    if (service.paused) {
      await heartbeat(pool, conn.workspace, `служба на паузе${service.note ? ': ' + service.note : ''}`.slice(0, 300));
      log('служба жалоб на паузе — разбор не начинаю');
      return {ok: true, checked: 0, paused: true};
    }
    // Карта приложения читается из рабочей копии: служба понимает жалобы на том
    // коде, который лежит рядом. Нет карты — работаем без подсказок, но честно
    // пишем об этом в журнал.
    const map = await loadMap().catch(() => null);
    if (!map) log('карта приложения не найдена — разбор пойдёт без подсказок');
    // Сначала короткая сортировка новых жалоб по категориям, потом проверка:
    // критичная жалоба должна проверяться первой, а не той, что пришла раньше.
    await classifyPending(pool, conn.workspace);
    // Разбор пачкой: за проход — до PASS_LIMIT жалоб, а не одна.
    const {checked, failed} = await diagnosePass(pool, conn.workspace, {map});
    if (!checked && !failed) {
      // Новых жалоб нет — добираем понимание у старых «проверено».
      // Так жалобы, проверенные до перехода на карту, тоже начинают склеиваться.
      // Доразбор идёт по одной за проход, а не пачкой: один разбор — это два
      // запроса к модели по 30–60 с, и пачка из пяти растянула бы проход
      // заметно дольше интервала таймера.
      const mulled = await mullChecked(pool, conn.workspace, map).catch((error) => {
        log(`доразбор старых жалоб не удался: ${firstLine(error)}`);
        return 0;
      });
      if (mulled) {
        await rebuildReport(pool, conn.workspace).catch(() => {});
        return {ok: true, checked: 0, mulled};
      }
      await heartbeat(pool, conn.workspace, 'новых жалоб нет');
      log('новых жалоб нет');
      return {ok: true, checked: 0};
    }
    if (!checked) {
      // Взятые жалобы упали: сохранять нечего, но и «новых жалоб нет» писать
      // нельзя — в журнале живости должна быть честная причина.
      await heartbeat(pool, conn.workspace, 'жалобы не разобрались');
      return {ok: true, checked: 0};
    }

    // Пересборка файла не должна считаться частью проверки: жалобы уже
    // сохранены. Файл собираем один раз за проход, а не после каждой жалобы.
    try {
      await rebuildReport(pool, conn.workspace);
    } catch (error) {
      log(`файл жалоб не пересобрался: ${firstLine(error)}`);
    }
    return {ok: true, checked};
  } finally {
    await pool.end().catch(() => {});
  }
}

// Доразбор старых жалоб (решение владельца 02.12.2026). Жалобы, проверенные до
// перехода на карту, не имеют понимания и поэтому не склеиваются: три жалобы про
// счётчик онлайн так и остались раздельными. Здесь по одной за проход им
// добавляется понимание, после чего обычная склейка решает, одна ли это задача.
// Берём только «проверено»: работу, анализ и выпуск не трогаем — там уже идёт
// дело, и менять состав нельзя.
export async function mullChecked(pool, workspace, map) {
  if (!map?.elements?.length) return 0;
  const {rows} = await pool.query(
    `SELECT r.report_id, r.uid, r.author_name, r.author_role, r.referrer_name, r.screen, r.screen_title,
            r.message, r.expected, r.tech, r.version, r.build, r.channel, r.status, r.category, r.severity,
            r.diagnosis, r.created_at, r.group_id, r.notes,
            (SELECT count(*)::int FROM bug_reports x
              WHERE x.workspace_id=r.workspace_id AND (x.created_at, x.report_id) <= (r.created_at, r.report_id)) AS number
       FROM bug_reports r
      WHERE r.workspace_id=$1 AND r.status='checked' AND r.diagnosis IS NOT NULL
        AND (r.diagnosis->'understanding') IS NULL
        -- Пауза службы (Task 4): доразбор тоже начинается с вызова модели,
        -- поэтому при паузе жалоба не выбирается этим запросом.
        AND NOT EXISTS (SELECT 1 FROM bug_service_state s
                         WHERE s.workspace_id=$1 AND s.paused)
      ORDER BY r.created_at ASC, r.report_id ASC
      LIMIT 1`,
    [workspace],
  );
  const report = rows[0];
  if (!report) return 0;

  const sights = await stepSights(report, map);
  const close = await stepClose(report, sights.candidates, map);
  const answer = close.answer;
  // Неудачу тоже помечаем: иначе жалоба без понимания выбиралась бы каждым
  // проходом и вечно занимала очередь. Владелец видит честное «не понял».
  const understanding = answer
    ? {element: answer.element ?? null,
        name: (answer.element && indexMap(map).element(answer.element)?.name) || '',
        essence: answer.essence || '', confidence: answer.confidence ?? 0}
    : {element: null, essence: '', confidence: 0, failed: true};
  const diagnosis = {
    ...(report.diagnosis && typeof report.diagnosis === 'object' ? report.diagnosis : {}),
    files: answer ? close.files : ((report.diagnosis?.files) || []),
    understanding,
  };

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM bug_mulls WHERE workspace_id=$1 AND report_id=$2', [workspace, report.report_id]);
    const mulls = [
      {attempt: 1, stage: 'sights', question: 'к каким элементам карты относится жалоба', answer: sights.raw || '', parsed: {candidates: sights.candidates}, ok: !sights.failed && sights.candidates.length > 0},
      {attempt: 2, stage: 'close', question: 'разбор жалобы по элементам карты', answer: close.raw || '', parsed: answer, ok: Boolean(answer)},
    ];
    for (const mull of mulls) {
      await client.query(
        `INSERT INTO bug_mulls(workspace_id, report_id, attempt, stage, question, answer, parsed, ok)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [workspace, report.report_id, mull.attempt, mull.stage, mull.question,
          mull.answer || null, mull.parsed ? JSON.stringify(mull.parsed) : null, mull.ok === true],
      );
    }
    await client.query(
      'UPDATE bug_reports SET diagnosis=$3, updated_at=now() WHERE workspace_id=$1 AND report_id=$2',
      [workspace, report.report_id, JSON.stringify(diagnosis)],
    );
    // Шаги понимания дописываем в конец: прежние проверки не переписываем —
    // владелец видит и старый разбор, и новый.
    for (const step of [sights.step, close.step]) {
      await client.query(
        `INSERT INTO bug_report_steps(workspace_id, report_id, step_no, stage, detail, ok)
         VALUES ($1,$2,(SELECT COALESCE(MAX(step_no),0)+1 FROM bug_report_steps WHERE workspace_id=$1 AND report_id=$2),$3,$4,$5)`,
        [workspace, report.report_id, step.stage, step.detail, step.ok],
      );
    }
    const step = await stepGroup(report, diagnosis, client, workspace, {map});
    await client.query(
      `INSERT INTO bug_report_steps(workspace_id, report_id, step_no, stage, detail, ok)
       VALUES ($1,$2,(SELECT COALESCE(MAX(step_no),0)+1 FROM bug_report_steps WHERE workspace_id=$1 AND report_id=$2),$3,$4,$5)`,
      [workspace, report.report_id, step.stage, step.detail, step.ok],
    );
    await client.query('COMMIT');
    log(`жалоба №${report.number}: доразобрана по карте (${understanding.element || 'элемент не определён'}), ${formatStep(step)}`);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  return 1;
}

function log(message) {
  const stamp = new Date().toLocaleTimeString('ru-RU', {timeZone: 'Europe/Moscow', hour12: false});
  console.log(`[${stamp}] ${message}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const args = process.argv.slice(2);
  const watch = args.includes('--watch');
  const reportOnly = args.includes('--report');

  if (!watch) {
    try {
      await runOnce({reportOnly});
      process.exitCode = 0;
    } catch (error) {
      log(`ошибка: ${firstLine(error)}`);
      process.exitCode = 1;
    }
    return;
  }

  // Цикл для ручного запуска: ошибка прохода не останавливает службу —
  // следующая попытка через интервал.
  let stopping = false;
  const stop = () => { stopping = true; };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  while (!stopping) {
    try {
      await runOnce({reportOnly});
    } catch (error) {
      log(`ошибка прохода: ${firstLine(error)}`);
    }
    if (stopping) break;
    await sleep(WATCH_INTERVAL_MS);
  }
  log('остановлено');
}

// Запуск только когда файл вызван напрямую: тесты импортируют чистые функции
// и не должны трогать docker, базу и сеть.
const invokedDirectly = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) main();
