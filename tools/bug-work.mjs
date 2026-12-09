#!/usr/bin/env node
// Служба работы по жалобам (решение владельца 02.12.2026, договор
// docs/bug-report-20261201.md, раздел 6.1).
//
// Что делает: по кнопке администратора «На анализ» или «Запустить» поднимает
// настоящую сессию OpenCode в рабочей копии проекта, следит за ней, складывает
// результат в жалобу и останавливает сессию, если жалобу закрыли.
//
// Почему отдельная служба, а не сервер API: сервер живёт в контейнере и не
// имеет доступа ни к OpenCode, ни к рабочей копии. Служба работает на хосте,
// рядом с проектом, и получает доступ к базе так же, как разборщик жалоб
// (tools/bug-diagnose.mjs): параметры подключения читаются из окружения
// контейнера через docker inspect, пароль не пишется в файлы и в лог.
//
// Что НЕ делает: не публикует ничего сам. Публикация — отдельная сессия,
// которую запускает только решение владельца «Выпустить» (status='released').
//
// Жалобы итерации (batch_id IS NOT NULL) эта служба сама в работу не берёт: их
// ведёт служба пачек (tools/bug-batch.mjs) в отдельных worktree. Здесь остаётся
// только слежение за их сессиями — чтобы довести жалобу до «готово».
//
// Запуск: systemd-таймер раз в минуту, `node tools/bug-work.mjs --once`.
// Проверка без действий: `node tools/bug-work.mjs --once --dry`.
//
// Вопросов человеку служба не задаёт (решение владельца 02.12.2026): агента
// могут запустить, когда владельца нет в OpenCode, и задача повиснет. Всё, что
// требует решения владельца, показывается в админке приложения «Самосвалы»:
// агент дописывает блок «НУЖНО РЕШЕНИЕ ВЛАДЕЛЬЦА:», служба переносит его в
// комментарий жалобы и в ленту. Поэтому сессия поднимается отдельным агентом
// bug-worker, которому инструмент question запрещён настройками.

import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {readFileSync, appendFileSync, mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';

import {detectStage, publishEvent} from './bug-stages.mjs';
// Общий блок технических данных (жалоба №96): одинаковый текст в задании
// пачки, в разборе и у помощника.
import {techLines} from './bug-tech.mjs';
import {recordBugEvent} from '../server/src/bug-events.mjs';
import {readBugServiceState} from '../server/src/bug-service-state.mjs';
import {
  claimTask, setTaskSession, finishTask, releaseTask, readTaskLease, reconcileTask,
  isLeaseActive, leaseCoversReport,
} from './bug-task-lease.mjs';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const API_CONTAINER = 'samosval-api-working-test';
const PG_CONTAINER = 'samosval-postgres-ubuntu';
const DEFAULT_WORKSPACE = 'main_workspace';
// OpenCode слушает только localhost; пароль — из конфигурации OpenCode, не из базы.
const OPENCODE_URL = process.env.SAMOSVAL_OPENCODE_URL || 'http://127.0.0.1:14097';
const OPENCODE_ENV = process.env.SAMOSVAL_OPENCODE_ENV || path.join(process.env.HOME || '', '.config', 'opencode', 'opencode.env');
// Рабочая копия проекта, в которой агент делает правки. Отдельная от той, где
// идёт выпуск: жалоба не должна мешать выпуску и наоборот.
const WORKTREE = process.env.SAMOSVAL_BUG_WORKTREE || REPO;
// Сессию поднимает отдельный агент bug-worker: ему инструмент question запрещён
// настройками, потому что владельца может не быть в OpenCode (решение владельца
// 02.12.2026). Обычный build спрашивать умеет — для службы жалоб это не годится.
const AGENT = process.env.SAMOSVAL_BUG_AGENT || 'bug-worker';
const ARCHIVE_DAYS = Number(process.env.SAMOSVAL_BUG_ARCHIVE_DAYS || 7);
const DEFAULT_ARCHIVE_FILE = '/home/iluxa/samosval-bugs/archive.md';
const LOG_LIMIT = 4000;
// Служба — не человек: в ленте у её событий свой автор, чтобы владелец видел,
// кто именно сделал шаг.
const SERVICE_UID = 'service';
const SERVICE_NAME = 'Служба';
// Повторное «выпуск ждёт» не чаще раза в 10 минут: иначе лента забьётся
// одинаковыми строками, пока идёт чужая правка.
const RELEASE_WAIT_MS = 10 * 60 * 1000;

const DRY = process.argv.includes('--dry');

function log(message) {
  const stamp = new Date().toLocaleTimeString('ru-RU', {hour12: false});
  console.log(`[${stamp}] ${message}`);
}

function firstLine(error) {
  const text = String(error?.stderr || error?.message || error || '').trim();
  return text.split('\n')[0].slice(0, 300);
}

// Файл архива читается при каждом вызове, а не один раз при загрузке: тесты
// подставляют временный путь и не пишут в настоящий архив владельца.
function archiveFile() {
  return process.env.SAMOSVAL_BUG_ARCHIVE_FILE || DEFAULT_ARCHIVE_FILE;
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {cwd: REPO, ...options});
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', chunk => { stdout += chunk; });
    child.stderr?.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve({stdout, stderr});
      else reject(Object.assign(new Error(`${command} exited ${code}`), {stdout, stderr}));
    });
  });
}

function parseDockerEnv(list) {
  const out = {};
  for (const item of list || []) {
    const at = String(item).indexOf('=');
    if (at > 0) out[String(item).slice(0, at)] = String(item).slice(at + 1);
  }
  return out;
}

async function readConnection() {
  const {stdout} = await run('docker', ['inspect', '-f', '{{json .Config.Env}}', API_CONTAINER], {timeout: 15000});
  const env = parseDockerEnv(JSON.parse(stdout));
  for (const key of ['POSTGRES_DB', 'POSTGRES_USER', 'POSTGRES_PASSWORD']) {
    if (!env[key]) throw new Error(`в контейнере ${API_CONTAINER} нет переменной ${key}`);
  }
  const net = await run('docker', ['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}', PG_CONTAINER], {timeout: 15000});
  const host = String(net.stdout).trim().split(/\s+/).find(Boolean);
  if (!host) throw new Error(`у контейнера ${PG_CONTAINER} нет IP`);
  return {
    host,
    port: Number(env.PGPORT || 5432),
    database: process.env.SAMOSVAL_BUG_DB || env.POSTGRES_DB,
    user: env.POSTGRES_USER,
    password: env.POSTGRES_PASSWORD,
    workspace: env.WORKSPACE_ID || DEFAULT_WORKSPACE,
  };
}

async function loadPg() {
  const require = createRequire(path.join(REPO, 'server', 'package.json'));
  const mod = await import(pathToFileURL(require.resolve('pg')).href);
  return mod.default || mod;
}

// ───────────────────────── OpenCode: сессии ─────────────────────────

// Пароль берём из файла конфигурации OpenCode. В лог и в базу он не попадает:
// наружу уходят только коды ответов.
function opencodeAuth() {
  const text = readFileSync(OPENCODE_ENV, 'utf8');
  const line = text.split('\n').find(row => row.startsWith('OPENCODE_PASSWORD='));
  if (!line) throw new Error(`в ${OPENCODE_ENV} нет OPENCODE_PASSWORD`);
  const password = line.slice('OPENCODE_PASSWORD='.length).trim();
  return 'Basic ' + Buffer.from(`opencode:${password}`).toString('base64');
}

// Экспорт для диспетчера пачек (tools/bug-batch.mjs): он создаёт сессии в
// своих worktree тем же способом, что и одиночная служба.
export async function oc(method, pathname, body) {
  // Адрес читается при каждом запросе, а не один раз при загрузке: тесты
  // подставляют заведомо недоступный адрес и не могут случайно поднять
  // настоящую сессию агента.
  const base = process.env.SAMOSVAL_OPENCODE_URL || OPENCODE_URL;
  const response = await fetch(base + pathname, {
    method,
    headers: {'Authorization': opencodeAuth(), 'Content-Type': 'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  // Тело ответа в ошибке: иначе в журнале видно только «HTTP 400» и причину
  // приходится искать вручную (так и потерялся час 02.12.2026 — схема skills).
  if (!response.ok) {
    const reason = (data && (data.message || data.error)) || String(text || '').slice(0, 200);
    throw new Error(`OpenCode ${method} ${pathname}: HTTP ${response.status}${reason ? ` — ${reason}` : ''}`);
  }
  return data;
}

// Схема API ждёт объекты навыков, а не строки: [{id: 'systematic-debugging'}].
// Строка даёт «Expected PromptInput.SkillAttachment at ["skills"][0]».
export function skillAttachments(skills) {
  return (skills || []).filter(Boolean).map((skill) => ({id: String(skill)}));
}

// Сессия создаётся с агентом и рабочей папкой. Права не расширяем: агент
// работает по своей конфигурации — так же, как в обычном чате OpenCode.
// Папка и клиент API — параметры: диспетчер пачек запускает сессию в своём
// worktree и подменяет клиента в тестах.
// agent — необязательный: предварительный разбор жалоб (05.12.2026) идёт
// агентом «plan», который по устройству OpenCode только читает и планирует.
// Так запрет правок держит сам OpenCode, а не одна фраза в задании.
export async function createSession(title, directory = WORKTREE, api = oc, agent = AGENT) {
  const data = await api('POST', '/api/session', {
    title,
    agent: agent || AGENT,
    location: {directory},
  });
  const id = data?.data?.id || data?.id;
  if (!id) throw new Error('OpenCode не вернул идентификатор сессии');
  return id;
}

export async function promptSession(sessionId, text, skills, api = oc) {
  const attached = skillAttachments(skills);
  await api('POST', `/api/session/${sessionId}/prompt`, {text, ...(attached.length ? {skills: attached} : {})});
}

// Состояние сессии по контракту OpenCode v2.3.2, подтверждённому read-only
// снимком локального API (GET /api/session, 50 сессий):
//  - Session.Info.outcome — реальное строковое поле. У 49 завершённых сессий
//    значение 'succeeded'; у единственной работающей поле отсутствует.
//    Литералы 'failed'/'interrupted' не наблюдались и здесь не выдумываются:
//    любой присутствующий outcome — завершение, успех только 'succeeded'.
//  - time.busy и time.idle — ЧИСЛОВЫЕ timestamps, не boolean. У завершённой
//    сессии есть оба, idle позже busy; у работающей time.idle нет.
// Прежняя проверка `time.busy === true` всегда была ложной, поэтому «работает»
// не определялось, а terminal был жёстко false — задача не могла закрыться.
//
// Неизвестное (нет outcome и нет busy) остаётся fail-closed: не terminal и не
// busy, вызывающий код сохраняет блокировку.
export async function sessionState(sessionId) {
  const data = await oc('GET', `/api/session/${sessionId}`);
  const session = data?.data || data || {};
  const outcome = typeof session.outcome === 'string' ? session.outcome : null;
  const busyAt = session.time?.busy;
  const idleAt = session.time?.idle;
  const numericBusy = typeof busyAt === 'number';
  const finishedByTime = numericBusy && typeof idleAt === 'number' && idleAt > busyAt;
  // Чат «Жалобы самосвалы» переиспользуется, поэтому outcome остаётся от
  // прошлого запуска. Работу определяем по времени: числовой busy без более
  // позднего idle — сессия ещё работает, и её итог не подтверждён (№30–31).
  const busy = numericBusy && !finishedByTime;
  const terminal = outcome !== null && !busy;
  return {
    outcome,
    terminal,
    succeeded: outcome === 'succeeded',
    busy,
    cost: Number(session.cost || 0),
  };
}

// Последний ответ агента: берём только текстовые части, рассуждения не нужны.
// Сообщения читаются одним запросом: по ним же считается шаг работы, и второй
// запрос за тем же самым только удлинял бы проход таймера.
// Экспорт для службы пачки (tools/bug-pack.mjs): ей нужен последний ответ
// сессии, чтобы записать итог всем жалобам пачки.
export async function sessionMessages(sessionId) {
  const data = await oc('GET', `/api/session/${sessionId}/message`);
  return data?.data || data || [];
}

export function answerFrom(messages) {
  const list = Array.isArray(messages) ? messages : [];
  // Порядок в ответе API — от новых сообщений к старым (и список обрезан
  // последними 50). Полагаться на порядок нельзя: без сортировки «последним»
  // оказывался самый старый ответ окна, то есть середина работы. 05.12.2026
  // из-за этого пачка №56–61 с готовым итогом висела «в работе».
  const ordered = list
    .map((message, index) => ({message, index, at: Number(message?.time?.created) || 0}))
    .sort((a, b) => (a.at === b.at ? a.index - b.index : a.at - b.at))
    .map(row => row.message);
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const message = ordered[i];
    if (message?.type !== 'assistant') continue;
    const parts = Array.isArray(message.content) ? message.content : [];
    const text = parts.filter(part => part?.type === 'text').map(part => part.text).join('\n').trim();
    if (text) return text;
  }
  return '';
}

// Одна строка в ленту. Ошибка записи не должна останавливать работу: лента —
// удобство для владельца, а исправление жалобы важнее. Поэтому причина уходит
// в журнал службы, а проход продолжается.
async function recordEvent(pool, workspace, report, kind, extra = {}) {
  const event = publishEvent(report, kind, extra);
  if (!event.title) return;
  // Проверка без действий ничего не пишет — ни в жалобу, ни в ленту.
  if (DRY) {
    log(`[dry] событие ${kind} по жалобе №${report.number}`);
    return;
  }
  try {
    await recordBugEvent(pool, {
      workspaceId: workspace,
      reportId: report.report_id,
      reportNumber: report.number,
      reportTitle: String(report.message || '').slice(0, 60),
      kind: event.kind,
      stage: extra.stage || null,
      title: event.title,
      detail: event.detail,
      actorUid: SERVICE_UID,
      actorName: SERVICE_NAME,
    });
  } catch (error) {
    log(`жалоба №${report.number}: событие не записано — ${firstLine(error)}`);
  }
}

async function interrupt(sessionId) {
  await oc('POST', `/api/session/${sessionId}/interrupt`, {});
}

// ───────────────────────── тексты задач ─────────────────────────

const CATEGORY_WORDS = {bug: 'баг', suggestion: 'предложение', critical: 'критическая ошибка'};

// Снимок с обводкой из окна жалобы (жалоба №53, 05.12.2026). Раньше картинка
// лежала только строкой base64 в tech.shot: агент получал текст и не видел, что
// человек обвёл, — на вопрос «дошёл ли снимок» ответить было нечем. Теперь
// снимок сохраняется файлом, а в задании появляется путь: картинку можно
// открыть и посмотреть.
export const SHOT_DIR = process.env.SAMOSVAL_BUG_SHOT_DIR || '/tmp/opencode/bug-shots';

export function attachShot(report, {dir = SHOT_DIR} = {}) {
  const tech = report?.tech || {};
  const shot = typeof tech.shot === 'string' ? tech.shot : '';
  const match = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(shot);
  if (!match) return report;
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
  const tail = String(report.report_id || '').replace(/^bug_/, '').slice(0, 12) || 'shot';
  const file = path.join(dir, `bug-${report.number || 'x'}-${tail}.${ext}`);
  try {
    mkdirSync(dir, {recursive: true});
    writeFileSync(file, Buffer.from(match[2].replace(/\s+/g, ''), 'base64'));
  } catch (error) {
    log(`жалоба №${report.number}: снимок не сохранён файлом — ${firstLine(error)}`);
    return report;
  }
  return {...report, shotPath: file};
}

// Экспорт для теста: комментарии владельца обязаны попадать в задачу
// исполнителю (тест tools/bug-work.test.mjs), а не только в промпт службы.
export function reportBrief(report) {
  const tech = report.tech || {};
  const lines = [
    `Жалоба №${report.number} (${CATEGORY_WORDS[report.category] || 'категория не определена'}).`,
    `Экран: ${report.screen_title || report.screen || '—'}. Автор: ${report.author_name} (${report.author_role}).`,
    `Версия: ${report.version || '—'}, сборка: ${report.build || '—'}.`,
    `Что не так: ${report.message}`,
  ];
  if (report.expected) lines.push(`Что ожидалось: ${report.expected}`);
  // Снимок с обводкой: без пути агент видит только текст и не может сказать,
  // что человек обвёл (жалоба №53, 05.12.2026). Подпись снимка («обведено
  // вручную») идёт рядом с путём: по ней видно, сам человек отметил место.
  if (report.shotPath) {
    const note = typeof tech.shotNote === 'string' && tech.shotNote.trim() ? ` (${tech.shotNote.trim()})` : '';
    lines.push(`Скриншот с обводкой: ${report.shotPath}${note} (открой файл — на нём видно, что человек обвёл красным)`);
  }
  // Комментарии владельца (миграция 047): исполнитель обязан их видеть — по ним
  // служба перечитывает жалобу. Пустой список строку не добавляет.
  const notes = Array.isArray(report.notes)
    ? report.notes.map(note => (note && typeof note.text === 'string' ? note.text.trim() : '')).filter(Boolean)
    : [];
  if (notes.length) lines.push('Комментарии владельца: ' + notes.join(' | '));
  const diagnosis = report.diagnosis || {};
  if (diagnosis.verdict) lines.push(`Вердикт автопроверки: ${diagnosis.verdict}; причина: ${diagnosis.cause || '—'}; следующий шаг: ${diagnosis.next_step || '—'}`);
  // Технические данные жалобы — всегда (жалоба №96, 07.12.2026).
  lines.push(...techLines(report));
  return lines.join('\n');
}

export const RESULT_FORMAT = `В самом конце ответа выведи блок ровно в таком виде (без него результат не примут):

\`\`\`json
{"summary":"одна-две фразы: что сделано","files":["путь/файл"],"tests":["что прогнал и с каким итогом"],"version":"1.17.13","build":"хеш сборки","checks":["юнит: зелёные","браузер: зелёные"],"published":false}
\`\`\``;

// Жёсткое правило для всех трёх задач службы (решение владельца 02.12.2026):
// агент не задаёт вопросов человеку. Окно-опросник OpenCode уходит владельцу,
// которого может не быть в этой программе, — и задача повисает навсегда.
// Решение владельца приходит через админку приложения, поэтому вопрос агенту
// нужно не задавать, а дописать блоком в конце ответа.
export const NO_QUESTIONS = `ВАЖНО: никогда не задавай вопросов человеку и не вызывай инструмент question.
Владельца может не быть в OpenCode, и задача повиснет. Решай сам по правилам проекта и
памяти; если решение действительно за владельцем — не спрашивай, а допиши в самом конце
ответа отдельным блоком:
НУЖНО РЕШЕНИЕ ВЛАДЕЛЬЦА: <одна-две фразы вопроса> | варианты: <вариант 1>; <вариант 2>
и закончи работу.`;

// Ограничение по времени на разбор (решение владельца 10.12.2026): сессия по
// жалобе №101 шла час, строила отдельный стенд и не сделала ни одной правки.
// Владелец ждёт результат, а не исследование: причину ищут по коду и тестам,
// стенды — только если без них случай не воспроизвести.
export const BOUNDED_EFFORT = `Уложись в 20 минут на поиск причины и переходи к правке.
Порядок: прочитай код по следам жалобы, подтверди гипотезу юнит-тестом и сразу правь.
Не поднимай отдельные стенды, временные серверы и e2e-окружения, если случай
воспроизводится юнит-тестом — это съедает время, а владелец ждёт исправление.
Если за 20 минут причина не найдена — остановись и доложи честно: что проверено,
что исключено, какая гипотеза осталась и что нужно, чтобы её подтвердить.`;

// Экспорт для теста: в тексте разбора тоже обязан быть запрет вопросов.
export function analysisTask(report) {
  return [
    'Ты разбираешь жалобу пользователя тестового канала «Самосвалы».',
    '',
    reportBrief(report),
    '',
    'Задача: найти КОРНЕВУЮ причину. Код НЕ править, файлы проекта не менять, ничего не публиковать.',
    'Работай по правилам сервера и проектной памяти: сначала причина, потом вывод.',
    'Посмотри код, журналы, тесты; при возможности воспроизведи в браузере (Chromium, 393×852).',
    'В ответе: причина, чем подтверждена, что именно и где править, какие тесты закрывают случай.',
    '',
    NO_QUESTIONS,
    '',
    RESULT_FORMAT.replace('"published":false', '"published":false').replace('что сделано', 'итог разбора'),
  ].join('\n');
}

// Задача исполнителю. Экспорт для диспетчера пачек: задача итерации может
// состоять из нескольких жалоб одной группы — их краткие описания идут подряд.
export function workTask(report, reworkNote, extraBriefs = []) {
  const extra = Array.isArray(extraBriefs) ? extraBriefs.filter(Boolean) : [];
  const lines = [
    extra.length
      ? 'Ты исправляешь жалобы пользователя тестового канала «Самосвалы».'
      : 'Ты исправляешь жалобу пользователя тестового канала «Самосвалы».',
    '',
    reportBrief(report),
  ];
  if (extra.length) lines.push('', extra.join('\n\n'), '', 'Это одна задача: исправь всё перечисленное');
  if (reworkNote) lines.push('', `Замечание владельца к предыдущей попытке: ${reworkNote}`);
  lines.push(
    '',
    'Задача: довести до готового исправления, но НЕ публиковать.',
    '1) найди причину (systematic-debugging), 2) сделай минимальную правку в стиле проекта,',
    '3) добавь тест на исправленный случай (TDD), 4) прогони относящиеся тесты,',
    '5) собери тестовую сборку (tools/build-working-test.py) и прогони проверку (tools/verify-working-test.py).',
    '',
    BOUNDED_EFFORT,
    'Публикацию в тестовый канал не выполняй: её запустит владелец кнопкой «Выпустить».',
    'Рабочую (production) версию и рабочую базу не трогай.',
    '',
    NO_QUESTIONS,
    '',
    RESULT_FORMAT,
  );
  return lines.join('\n');
}

// Экспорт для теста: правило «не спрашивать» одинаково во всех трёх задачах.
export function publishTask(report) {
  return [
    'Владелец разрешил выпуск исправления по жалобе. Выполни штатную процедуру выпуска',
    'тестовой версии по правилам проекта: сборка, обязательные проверки, публикация в канал,',
    'сверка живого index/build-manifest/sw, отметка в release-history.js.',
    '',
    reportBrief(report),
    '',
    report.candidate ? 'Что подготовлено ранее: ' + JSON.stringify(report.candidate).slice(0, 2000) : '',
    '',
    NO_QUESTIONS,
    '',
    RESULT_FORMAT.replace('"published":false', '"published":true'),
  ].join('\n');
}

// ───────────────────────── результат ─────────────────────────

// Агент отвечает человеку, а не машине, поэтому JSON ищем мягко: последний
// блок ```json, иначе первый {…}. Не разобрали — сохраняем текст целиком:
// владельцу полезнее прочитать ответ, чем увидеть «результат не разобран».
export function parseCandidate(text) {
  const source = String(text || '');
  const blocks = [...source.matchAll(/```json\s*([\s\S]*?)```/gi)].map(match => match[1]);
  const attempts = [...blocks.reverse()];
  const braces = source.match(/\{[\s\S]*\}/g);
  if (braces) attempts.push(...braces.reverse());
  for (const attempt of attempts) {
    try {
      const parsed = JSON.parse(attempt.trim());
      if (parsed && typeof parsed === 'object') {
        return {
          summary: String(parsed.summary || '').slice(0, 2000),
          files: Array.isArray(parsed.files) ? parsed.files.map(String).slice(0, 60) : [],
          tests: Array.isArray(parsed.tests) ? parsed.tests.map(String).slice(0, 30) : [],
          checks: Array.isArray(parsed.checks) ? parsed.checks.map(String).slice(0, 30) : [],
          version: parsed.version ? String(parsed.version).slice(0, 40) : null,
          build: parsed.build ? String(parsed.build).slice(0, 40) : null,
          published: parsed.published === true,
          parsed: true,
        };
      }
    } catch { /* пробуем следующее */ }
  }
  return {summary: source.slice(0, LOG_LIMIT), files: [], tests: [], checks: [], version: null, build: null, published: false, parsed: false};
}

// Итог сессии — только ответ, который ЗАКАНЧИВАЕТСЯ итоговым JSON-блоком
// (RESULT_FORMAT: «в самом конце ответа»). Жалобы №30–31 (04.12.2026): служба
// приняла текст середины работы за итог и поставила жалобе «ждёт выпуска»,
// хотя работа ещё шла. JSON в середине ответа — черновик, а не итог.
export function isFinalAnswer(text) {
  const source = String(text || '').trimEnd();
  if (!source) return false;
  if (!parseCandidate(source).parsed) return false;
  return /```json\s*[\s\S]*?```$/i.test(source) || /\}\s*$/.test(source);
}

// Заявка без итогового ответа старше шести часов закрывается видимым провалом:
// иначе забытый чат держал бы жалобу «в работе» вечно. Шесть часов — с запасом
// на долгую правку и браузерные прогоны.
const RUN_STALE_MS = 6 * 60 * 60 * 1000;

export function runStale(run, now = Date.now()) {
  const created = Date.parse(String((run && run.created_at) || ''));
  if (!Number.isFinite(created)) return false;
  return Number(now) - created > RUN_STALE_MS;
}

// ─────────────────── вопрос владельцу без окна-опросника ───────────────────

// Метка, которую агент дописывает в конце ответа, когда решение действительно
// за владельцем. Так вопрос попадает в админку приложения, а не в чат OpenCode:
// владельца может не быть за компьютером, и ждать ответа некому.
const OWNER_MARK = 'НУЖНО РЕШЕНИЕ ВЛАДЕЛЬЦА:';

// Разбор блока «НУЖНО РЕШЕНИЕ ВЛАДЕЛЬЦА: <вопрос> | варианты: <a>; <b>».
// Возвращаем null, если блока нет или в нём нет самого вопроса: пустая метка
// не должна превращать готовую работу в «ждёт решения».
// Экспорт для теста (tools/bug-work.test.mjs).
export function ownerQuestion(text) {
  const source = String(text || '');
  const at = source.toUpperCase().lastIndexOf(OWNER_MARK);
  if (at < 0) return null;
  const tail = source.slice(at + OWNER_MARK.length);
  // Блок — одна-две строки в конце ответа. Берём первый непустой остаток:
  // агент может поставить метку отдельной строкой, а вопрос следующей.
  const line = tail.split('\n').map(row => row.trim()).find(Boolean) || '';
  // Жирный шрифт и двоеточия агент ставит как удобно — снимаем оформление.
  let body = line.replace(/^[\s*_`>:–—-]+/, '').trim();
  const options = [];
  const split = body.search(/\|\s*варианты\s*:/i);
  if (split >= 0) {
    for (const option of body.slice(split).replace(/^\|\s*варианты\s*:/i, '').split(';')) {
      const clean = option.replace(/[*_`]+/g, '').trim();
      if (clean) options.push(clean.slice(0, 120));
    }
    body = body.slice(0, split);
  }
  const question = body.replace(/[*_`]+/g, '').replace(/[\s.,;:]+$/, '').trim();
  if (!question) return null;
  return {question: question.slice(0, 500), options: options.slice(0, 6)};
}

// ───────────────────────── выпуск ─────────────────────────

// Версию и сборку служба берёт с диска, а не из ответа агента: агент может
// ошибиться в цифрах, а собранная копия — факт. В version.json лежит номер
// версии, в build-manifest.json — хеш сборки (так же читает и разборщик жалоб).
export function readRelease(repo = WORKTREE) {
  let version = null;
  let build = null;
  try {
    version = JSON.parse(readFileSync(path.join(repo, 'version.json'), 'utf8')).version || null;
  } catch (error) {
    log(`version.json не прочитан — ${firstLine(error)}`);
  }
  try {
    const manifest = JSON.parse(readFileSync(path.join(repo, 'working-test', 'build-manifest.json'), 'utf8'));
    build = manifest.version || null;
  } catch (error) {
    log(`build-manifest.json не прочитан — ${firstLine(error)}`);
  }
  return {version, build};
}

// Живой канал тестовой линии: по нему проверяется, что публикация действительно
// прошла, а не только подтверждена словами сессии.
export const LIVE_BASE = process.env.SAMOSVAL_LIVE_BASE || 'https://iluxaspb.github.io/samosval-working-test';

// Живая сверка публикации (жалоба №11, 04.12.2026). «Агент сказал published»
// и «канал правда отдаёт новую сборку» — разные вещи: сессия могла собрать
// версию и не отправить её, а карточка уже писала «выпущено». Поэтому отметку
// done ставим только после того, как живой version.json и манифест совпали.
export async function liveRelease({version, build, base = LIVE_BASE, fetchImpl = globalThis.fetch, now = Date.now} = {}) {
  if (!version || !build) return {ok: false, reason: 'не известны версия или сборка'};
  const read = async name => {
    const response = await fetchImpl(`${base}/${name}?cb=${now()}`, {cache: 'no-store'});
    if (!response.ok) throw new Error(`${name}: ответ ${response.status}`);
    return response.json();
  };
  try {
    const live = await read('version.json');
    if (live.version !== version) return {ok: false, reason: `в канале версия ${live.version || '—'}`};
    if (live.build !== build) return {ok: false, reason: `в канале сборка ${live.build || '—'}`};
    const manifest = await read('working-test/build-manifest.json');
    if (manifest.version !== build) return {ok: false, reason: `манифест канала — сборка ${manifest.version || '—'}`};
    return {ok: true, live: {version: live.version, build: live.build}};
  } catch (error) {
    return {ok: false, reason: `канал не ответил: ${firstLine(error)}`};
  }
}

// Состояние выпуска в решении жалобы. Держим в одном месте, чтобы «запрошен»,
// «ждёт», «выпускается», «выпущено» и «не удалось» нельзя было записать
// по-разному в разных ветках службы.
export function publishDecision(report, patch) {
  const current = report.decision && typeof report.decision === 'object' ? report.decision : {};
  const publish = {...(current.publish || {}), requested: true, done: false, at: new Date().toISOString(), ...patch};
  return {...current, publish};
}

// ───────────────────────── проход службы ─────────────────────────

// Выбор новой жалобы для сессии службы. Жалобы итерации (batch_id IS NOT NULL)
// сюда не попадают: их ведёт служба пачек (tools/bug-batch.mjs) — каждая в своём
// worktree. Если бы старая служба подняла по такой жалобе вторую сессию в общей
// копии, две сессии правили бы один проект и мешали друг другу.
// Исключение одно — выпуск: его запускает только решение владельца, и кнопка
// «Выпустить» по жалобе итерации обязана работать так же, как по одиночной.
// Поэтому выпуск зовёт pickReport с singlesOnly: false.
export async function pickReport(pool, workspace, statuses, {singlesOnly = true} = {}) {
  const {rows} = await pool.query(
    `SELECT b.report_id, b.status, b.category, b.author_name, b.author_role, b.screen, b.screen_title,
            b.group_id, b.message, b.expected, b.notes, b.tech, b.version, b.build, b.diagnosis, b.candidate, b.decision,
            b.work_session_id, b.work_state, b.work_stage,
            (SELECT count(*) FROM bug_reports n WHERE n.workspace_id=b.workspace_id
               AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)) AS number
       FROM bug_reports b
      WHERE b.workspace_id=$1 AND b.archived_at IS NULL AND b.status=ANY($2::text[])
        -- Пожелание плана — не жалоба: его ведёт служба плана, а не сессия
        -- работы (договор §9). Иначе она подняла бы сессию по «хочу вот так».
        AND b.kind<>'plan'
        -- Карантин шума (Task 5): строка отложена до решения владельца и в
        -- очередь работы не входит.
        AND b.quarantined_at IS NULL
        ${singlesOnly ? 'AND b.batch_id IS NULL' : ''}
        AND (b.work_state IS NULL OR b.work_state IN ('idle','failed'))
        -- Группа — одна задача: пока другой её участник работает или уже
        -- закончил, соседнюю жалобу второй сессией не берём. Иначе массовый
        -- «Принять и выпустить» по двум жалобам одной группы поднял бы вторую
        -- сессию после завершения первой.
        AND NOT EXISTS (
          SELECT 1 FROM bug_reports s
           WHERE s.workspace_id=b.workspace_id AND b.group_id IS NOT NULL
             AND s.group_id=b.group_id AND s.report_id<>b.report_id
             AND s.work_state IN ('running','done')
        )
      ORDER BY CASE WHEN b.category='critical' THEN 0 ELSE 1 END, b.updated_at ASC
      LIMIT 1`,
    [workspace, statuses],
  );
  return rows[0] || null;
}

// Полный набор report IDs задачи. Группа жалоб — одна тема и одна задача:
// массовый «Принять и выпустить» по двум жалобам одной группы не должен
// превратиться в две сессии. bugOperation уже переводит всю группу в работу,
// а слот задачи обязан назвать всех её живых участников, а не только ведущую.
// Для одиночной жалобы лишний запрос не делаем.
export async function taskReportIds(pool, workspace, report) {
  if (!report || !report.report_id) return [];
  if (!report.group_id) return [report.report_id];
  const {rows} = await pool.query(
    `SELECT report_id FROM bug_reports
      WHERE workspace_id=$1 AND group_id=$2 AND archived_at IS NULL
        AND status NOT IN ('archived','fixed','rejected','duplicate')
      ORDER BY created_at, report_id`,
    [workspace, report.group_id],
  );
  const ids = rows.map(row => row.report_id);
  return ids.length ? ids : [report.report_id];
}

async function startWork(pool, workspace, report, kind, {lease = null} = {}) {
  const title = `Жалоба №${report.number}: ${String(report.message).slice(0, 60)}`;
  // Снимок с обводкой кладём файлом и отдаём путь в задании (жалоба №53).
  const briefed = attachShot(report);
  const text = kind === 'analysis' ? analysisTask(briefed)
    : kind === 'publish' ? publishTask(briefed)
      : workTask(briefed, report.decision?.rework?.note || '');
  const skills = kind === 'analysis'
    ? ['systematic-debugging']
    : kind === 'publish' ? ['verification-before-completion']
      : ['systematic-debugging', 'test-driven-development', 'verification-before-completion'];
  if (DRY) {
    log(`[dry] запустил бы ${kind} по жалобе №${report.number}`);
    return null;
  }
  let sessionId = null;
  // Всё, что происходит до отправки задания, — ещё не запуск: сессии либо нет,
  // либо она без задания. Только такой сбой разрешено закрывать освобождением
  // слота (флаг releaseSlot). После успешного promptSession сессия уже правит
  // файлы, и освобождать слот нельзя ни при какой ошибке записи в базу.
  try {
    sessionId = await createSession(title);
    // Ссылку на сессию сохраняем сразу после создания, до отправки задания: так
    // crash-window «сессия есть, а в lease её нет» короче. Если процесс упадёт
    // между create и этим UPDATE, reconcile увидит claimed без session_id и
    // переведёт слот в safe_blocked, а не запустит вторую сессию.
    if (lease) {
      const saved = await setTaskSession(pool, workspace, lease.fencingToken, sessionId);
      if (!saved.updated) {
        // Слот уже принадлежит другому владельцу: продолжать нельзя — две
        // сессии правили бы одну копию проекта.
        throw Object.assign(
          new Error('слот задачи уже принадлежит другому процессу'),
          {code: 'lease-stale'},
        );
      }
    }
    await promptSession(sessionId, text, skills);
  } catch (error) {
    if (sessionId) await oc('POST', `/api/session/${sessionId}/interrupt`).catch(() => {});
    await failReport(pool, workspace, report, `не запустилось: ${firstLine(error)}`.slice(0, 300), kind)
      .catch(failError => log(`жалоба №${report.number}: причина сбоя не записана — ${firstLine(failError)}`));
    error.releaseSlot = true;
    throw error;
  }
  // Задание отправлено, сессия работает. Дальнейшие ошибки — не повод
  // освобождать слот: агент уже меняет файлы, а его сессия отслеживается.
  try {
    // Выпуск сразу помечается «выпускается»: до этого карточка честно писала
    // «запрошен» или «ждёт», и владелец видел, что публикация ещё не началась.
    if (kind === 'publish') {
      await pool.query(
        `UPDATE bug_reports SET work_session_id=$3, work_state='running', work_note=$4, decision=$5::jsonb, updated_at=now()
          WHERE workspace_id=$1 AND report_id=$2`,
        [workspace, report.report_id, sessionId, 'запущено: выпуск', JSON.stringify(publishDecision(report, {state: 'building'}))],
      );
    } else {
      await pool.query(
        `UPDATE bug_reports SET work_session_id=$3, work_state='running', work_note=$4, updated_at=now()
          WHERE workspace_id=$1 AND report_id=$2`,
        [workspace, report.report_id, sessionId, `запущено: ${kind}`],
      );
    }
    await recordEvent(pool, workspace, report, kind === 'analysis' ? 'analyze' : kind === 'publish' ? 'release_building' : 'launch');
  } catch (error) {
    log(`жалоба №${report.number}: сессия ${sessionId} запущена, но запись состояния не удалась — ${firstLine(error)}`);
    throw error;
  }
  log(`жалоба №${report.number}: ${kind} в сессии ${sessionId}`);
  return sessionId;
}

// Жалоба, которой нужно решение владельца. Служба не задаёт вопросов сама
// (решение владельца 02.12.2026): вопрос становится комментарием карточки и
// строкой ленты, а статус — «ждёт решения», чтобы админка показала его первой.
// work_state='idle' важен: очередь службы такую жалобу заново не берёт, пока
// владелец не ответит комментарием.
export async function waitOwner(pool, workspace, report, question) {
  const at = new Date().toISOString();
  const text = question.options.length
    ? `Нужно ваше решение: ${question.question} (варианты: ${question.options.join('; ')})`
    : `Нужно ваше решение: ${question.question}`;
  if (DRY) {
    log(`[dry] жалоба №${report.number} ждала бы решения владельца: ${text}`);
    return text;
  }
  await pool.query(
    `UPDATE bug_reports SET status='ready', work_state='idle', work_note=$3,
            notes=coalesce(notes,'[]'::jsonb)||jsonb_build_array(
              jsonb_build_object('at',$4::text,'by',$5::text,'text',$6::text)),
            updated_at=now()
      WHERE workspace_id=$1 AND report_id=$2`,
    [workspace, report.report_id, 'ждёт решения владельца', at, SERVICE_NAME, text.slice(0, 1000)],
  );
  await recordEvent(pool, workspace, report, 'ready', {title: 'Ждёт вашего решения', detail: text});
  return text;
}

// Итог сессии: анализ возвращает жалобу в «проверено» с разбором, работа —
// в «ждёт решения» с кандидатом, выпуск — закрывает все готовые жалобы.
export async function finishWork(pool, workspace, report, text, kind) {
  const candidate = parseCandidate(text);
  // Агент не спрашивает владельца в OpenCode: если решение действительно нужно,
  // он дописывает блок в конце ответа. Такой итог — не «готово», а «ждёт
  // решения»: вопрос уходит в карточку жалобы и в ленту админки приложения.
  const question = ownerQuestion(text);
  if (question) {
    await waitOwner(pool, workspace, report, question);
    log(`жалоба №${report.number}: ждёт решения владельца — ${question.question.slice(0, 80)}`);
    return {waiting: true};
  }
  if (kind === 'publish') {
    // Агент обязан сам подтвердить, что публикация прошла: «сессия закончилась»
    // и «код вышел в канал» — разные вещи. Не подтвердил — честный сбой.
    if (!candidate.published) {
      await failReport(pool, workspace, report, 'агент не подтвердил выпуск', 'publish');
      return {waiting: false, failed: true};
    }
    const release = readRelease();
    const version = release.version || candidate.version;
    const build = release.build || candidate.build;
    // Слова агента проверяем фактом: живой канал обязан отдавать именно эту
    // версию и сборку. Иначе жалоба остаётся «выпуск не удался» с причиной —
    // так владелец видит правду, а не обещанный номер (жалоба №11).
    const live = await liveRelease({version, build});
    if (!live.ok) {
      await failReport(pool, workspace, report, `публикация не подтверждена: ${live.reason}`, 'publish');
      return {waiting: false, failed: true};
    }
    const at = new Date().toISOString();
    const archiveNote = ('исправлено и выпущено' + (version ? ' в ' + version : '')).slice(0, 300);
    // Жалоба №6 (04.12.2026): выпущенная заявка уходит в архив. Без archived_at
    // она навсегда оставалась в текущих, и сводка не могла честно показать
    // «все жалобы обработаны, 0 текущих».
    await pool.query(
      `UPDATE bug_reports SET work_state='done', work_note=$3, decision=$4::jsonb,
              prev_status=status, status='released', archived_at=now(),
              archived_reason='released', archive_note=$5, updated_at=now()
        WHERE workspace_id=$1 AND report_id=$2`,
      [workspace, report.report_id, `выпущено ${version || ''}`.trim(),
        JSON.stringify(publishDecision(report, {done: true, state: 'done', version, build, at})),
        archiveNote],
    );
    await recordEvent(pool, workspace, report, 'released', {version, build});
    // Выпуск один на всю папку: все готовые жалобы закрываются этой же версией
    // и сборкой. Жалоба, которая ещё в работе, остаётся — решение по ней
    // владелец не принимал.
    const closed = await closeReadyReports(pool, workspace, {version, build, at});
    // И другие жалобы, по которым владелец уже нажимал «Выпустить»: одна
    // сборка выходит на всю копию, поэтому их запрос исполнен этой же
    // публикацией. Без этого они навсегда висели бы «выпуск запрошен»
    // (жалоба №11, 04.12.2026).
    const released = await closeReleasedRequests(pool, workspace, {version, build, at});
    log(`жалоба №${report.number}: выпущено${version ? ` ${version}` : ''}, закрыто готовых: ${closed}, ждавших выпуска: ${released}`);
    return {waiting: false, released: true};
  }
  const next = kind === 'analysis' ? 'checked' : 'ready';
  await pool.query(
    `UPDATE bug_reports SET status=$3, work_state='done', work_note=$4, candidate=$5::jsonb, updated_at=now()
      WHERE workspace_id=$1 AND report_id=$2`,
    [workspace, report.report_id, next,
      kind === 'analysis' ? 'разбор готов' : 'исправление готово, ждёт решения владельца',
      JSON.stringify(candidate)],
  );
  await recordEvent(pool, workspace, report, kind === 'analysis' ? 'analysis' : 'ready', {summary: candidate.summary});
  log(`жалоба №${report.number}: ${kind} готов, статус ${next}`);
  return {waiting: false, done: true};
}

// Все готовые жалобы этой папки закрываются одним выпуском: собрать отдельно
// одну жалобу физически нельзя — сборка берёт рабочую копию целиком. Иначе
// следующая готовая запустила бы вторую публикацию того же кода с новым номером.
export async function closeReadyReports(pool, workspace, {version = null, build = null, at = new Date().toISOString()} = {}) {
  const {rows} = await pool.query(
    `SELECT b.report_id, b.message, b.decision,
            (SELECT count(*) FROM bug_reports n WHERE n.workspace_id=b.workspace_id
               AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)) AS number
       FROM bug_reports b
      WHERE b.workspace_id=$1 AND b.status='ready' AND b.work_state='done' AND b.archived_at IS NULL
        -- Карантин шума (Task 5) не бывает «готовым», но независимая выборка
        -- выпуска фильтрует сама (урок 29).
        AND b.quarantined_at IS NULL`,
    [workspace],
  );
  for (const row of rows) {
    // Жалоба №6: выпущенная заявка уходит в архив (archived_at), но статус
    // остаётся released — по нему считается статистика выпусков. Архивный
    // список сервер отдаёт по archived_at, поэтому карточка сразу видна в
    // архиве и исчезает из текущих.
    const archiveNote = ('исправлено и выпущено' + (version ? ' в ' + version : '')).slice(0, 300);
    await pool.query(
      `UPDATE bug_reports SET status='released', decision=$3::jsonb, updated_at=now(),
              prev_status=status, archived_at=now(), archived_reason='released', archive_note=$4
        WHERE workspace_id=$1 AND report_id=$2`,
      [workspace, row.report_id, JSON.stringify(publishDecision(row, {done: true, state: 'done', version, build, at})),
        archiveNote],
    );
    await recordEvent(pool, workspace, row, 'released', {version, build});
  }
  return rows.length;
}

// Остальные жалобы, по которым владелец нажал «Выпустить», но публикация ещё
// не подтверждена: их закрывает та же подтверждённая публикация. Сборка одна на
// всю рабочую копию, поэтому отдельного выпуска для них не будет — иначе они
// навсегда остались бы «выпуск запрошен» при уже вышедшей версии (жалоба №11,
// 04.12.2026). Жалобу, которая прямо сейчас собирается, не трогаем: её
// закрывает собственная сессия.
//
// Жалоба №17 (04.12.2026): раньше здесь были только явно запрошенные выпуски.
// Жалобы, помеченные released до появления поля publish.requested, висели в
// текущих вечно, хотя их исправления уже вошли в живую сборку. Подтверждённый
// выпуск закрывает все такие жалобы: сборка одна, и она их содержит.
export async function closeReleasedRequests(pool, workspace, {version = null, build = null, at = new Date().toISOString()} = {}) {
  const {rows} = await pool.query(
    `SELECT b.report_id, b.message, b.decision,
            (SELECT count(*) FROM bug_reports n WHERE n.workspace_id=b.workspace_id
               AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)) AS number
       FROM bug_reports b
      WHERE b.workspace_id=$1 AND b.status='released' AND b.archived_at IS NULL
        AND b.kind<>'plan' AND b.quarantined_at IS NULL
        AND coalesce(b.decision->'publish'->>'done','false')<>'true'
        AND coalesce(b.decision->'publish'->>'state','')<>'building'`,
    [workspace],
  );
  for (const row of rows) {
    const archiveNote = ('исправлено и выпущено' + (version ? ' в ' + version : '')).slice(0, 300);
    await pool.query(
      `UPDATE bug_reports SET work_state='done', work_note=$3, decision=$4::jsonb, updated_at=now(),
              prev_status=status, status='released', archived_at=now(),
              archived_reason='released', archive_note=$5
        WHERE workspace_id=$1 AND report_id=$2`,
      [workspace, row.report_id, `выпущено ${version || ''}`.trim(),
        JSON.stringify(publishDecision(row, {done: true, state: 'done', version, build, at})),
        archiveNote],
    );
    await recordEvent(pool, workspace, row, 'released', {version, build});
  }
  return rows.length;
}

// Сбой — всегда с причиной: пустая карточка «что-то пошло не так» бесполезна и
// владельцу, и следующей сессии. У выпуска своё событие, чтобы в ленте было
// видно, что упала именно публикация.
export async function failReport(pool, workspace, report, reason, kind) {
  const text = String(reason || 'причина неизвестна').slice(0, 300);
  if (kind === 'publish') {
    await pool.query(
      `UPDATE bug_reports SET work_state='failed', work_note=$3, decision=$4::jsonb, updated_at=now()
        WHERE workspace_id=$1 AND report_id=$2`,
      [workspace, report.report_id, `выпуск не удался: ${text}`, JSON.stringify(publishDecision(report, {state: 'failed', reason: text}))],
    );
    await recordEvent(pool, workspace, report, 'release_failed', {reason: text});
    return;
  }
  // Провал работы возвращает жалобу в «проверено»: причина видна в карточке,
  // у владельца снова есть кнопка «Запустить», и жалоба больше не висит
  // «в работе» (жалобы №86–89, 06.12.2026 — исполненные жалобы висели как
  // рабочие, потому что статус не менялся).
  await pool.query(
    `UPDATE bug_reports SET work_state='failed', work_note=$3,
            status=CASE WHEN status IN ('working','analysis') THEN 'checked' ELSE status END,
            work_session_id=NULL, work_stage=NULL, updated_at=now()
      WHERE workspace_id=$1 AND report_id=$2`,
    [workspace, report.report_id, text],
  );
  await recordEvent(pool, workspace, report, 'failed', {reason: text});
}

// Шаг работы по сообщениям сессии. Событие пишется только при смене шага:
// иначе таймер раз в минуту забил бы ленту одинаковыми «Шаг: тесты».
export async function trackStage(pool, workspace, report, messages) {
  const stage = detectStage(messages, report.work_stage || null);
  if (!stage || stage === report.work_stage) return stage;
  if (DRY) {
    log(`[dry] шаг жалобы №${report.number}: ${stage}`);
    return stage;
  }
  await pool.query(
    `UPDATE bug_reports SET work_stage=$3, updated_at=now()
      WHERE workspace_id=$1 AND report_id=$2`,
    [workspace, report.report_id, stage],
  );
  await recordEvent(pool, workspace, report, 'stage', {stage});
  return stage;
}

// Слежение за идущими сессиями. Здесь видны ВСЕ жалобы в работе, включая
// жалобы итерации (batch_id IS NOT NULL): их сессии поднимает служба пачек, но
// доводит до итога именно этот проход — иначе сессии итераций повисли бы
// навсегда, а их задачи никогда не стали бы «готово» для вливания.
// state/messages — параметры для тестов: подменяют живой OpenCode заглушкой.
// Слот задачи держится до подтверждённого завершения и закрытия результата.
// Неизвестный исход не освобождает его: переводим в safe_blocked с причиной,
// чтобы владелец видел, почему новая задача не запускается.
async function blockLeaseForReport(pool, workspace, report, reason) {
  // Пробный прогон состояние не меняет: dry ничего не пишет.
  if (DRY) return false;
  try {
    const lease = await readTaskLease(pool, workspace);
    if (!leaseCoversReport(lease, report.report_id)) return false;
    const blocked = await finishTask(pool, workspace, lease.fencing_token, {
      state: 'safe_blocked',
      reason: String(reason || 'исход сессии не подтверждён').slice(0, 300),
    });
    return blocked.updated;
  } catch (error) {
    log(`жалоба №${report.number}: слот не переведён в safe_blocked — ${firstLine(error)}`);
    return false;
  }
}

// Подтверждённый неуспех — не «вечный running»: жалоба становится видимым
// провалом с причиной, а слот освобождается, чтобы очередь не встала навсегда.
// Сессия уже не работает (outcome присутствует), файлы она не меняет.
async function failLeaseForReport(pool, workspace, report, reason) {
  return releaseLeaseForReport(pool, workspace, report, `провал сессии: ${reason}`);
}

// Освобождение слота конкретной жалобы: трогаем только свою запись (по
// report_ids), чужой слот не закрываем.
async function releaseLeaseForReport(pool, workspace, report, reason) {
  if (DRY) return false;
  try {
    const lease = await readTaskLease(pool, workspace);
    if (!leaseCoversReport(lease, report.report_id)) return false;
    const released = await releaseTask(pool, workspace, lease.fencing_token,
      String(reason || 'задача закрыта').slice(0, 300));
    return released.updated;
  } catch (error) {
    log(`жалоба №${report.number}: слот не освобождён — ${firstLine(error)}`);
    return false;
  }
}

// Terminal-сессия: одиночная задача закрывается сразу, пачечная остаётся в
// integration_pending до вливания. Вопрос владельцу — не «готово»: слот
// освобождается, потому что агент больше не работает, а задача ждёт ответа.
async function settleLeaseAfterFinish(pool, workspace, report, result) {
  if (DRY) return false;
  try {
    const lease = await readTaskLease(pool, workspace);
    if (!leaseCoversReport(lease, report.report_id)) return false;
    if (report.batch_id && !result?.waiting) {
      const held = await finishTask(pool, workspace, lease.fencing_token, {
        state: 'integration_pending',
        reason: 'сессия завершилась, ждёт вливания',
      });
      return held.updated;
    }
    const released = await releaseTask(pool, workspace, lease.fencing_token,
      result?.waiting ? 'ждёт решения владельца' : 'задача закрыта');
    return released.updated;
  } catch (error) {
    log(`жалоба №${report.number}: слот не обновлён после завершения — ${firstLine(error)}`);
    return false;
  }
}

export async function pollRunning(pool, workspace, {
  state: readState = sessionState, messages: readMessages = sessionMessages, dry = DRY,
} = {}) {
  // Пробный прогон не трогает общий слот: dry только показывает намерение.
  const writeLease = !dry;
  const {rows} = await pool.query(
    `SELECT report_id, status, batch_id, message, work_session_id, work_state, work_stage, decision, candidate,
            (SELECT count(*) FROM bug_reports n WHERE n.workspace_id=b.workspace_id
               AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)) AS number,
            b.created_at
       FROM bug_reports b WHERE b.workspace_id=$1 AND work_state='running' AND work_session_id IS NOT NULL`,
    [workspace],
  );
  for (const report of rows) {
    const kind = report.status === 'analysis' ? 'analysis'
      : report.status === 'released' ? 'publish' : 'work';
    let state;
    try {
      state = await readState(report.work_session_id);
    } catch (error) {
      // Недоступное состояние не доказывает завершение; сохраняем блокировку.
      log(`жалоба №${report.number}: состояние сессии недоступно — ${firstLine(error)}`);
      if (writeLease) await blockLeaseForReport(pool, workspace, report, `состояние сессии недоступно: ${firstLine(error)}`);
      continue;
    }
    // Сообщения читаем один раз: по ним и шаг, и итоговый ответ. Не прочитали —
    // не выдумываем итог, а пробуем в следующий проход.
    let messages;
    try {
      messages = await readMessages(report.work_session_id);
    } catch (error) {
      log(`жалоба №${report.number}: сообщения не прочитаны — ${firstLine(error)}`);
      if (writeLease) await blockLeaseForReport(pool, workspace, report, `сообщения сессии недоступны: ${firstLine(error)}`);
      continue;
    }
    // Сбой учёта шага не должен останавливать саму работу.
    await trackStage(pool, workspace, report, messages)
      .catch(error => log(`жалоба №${report.number}: шаг не записан — ${firstLine(error)}`));
    if (state.busy) {
      await pool.query('UPDATE bug_reports SET work_note=$3, updated_at=updated_at WHERE workspace_id=$1 AND report_id=$2',
        [workspace, report.report_id, 'работает']);
      continue;
    }
    // Исхода нет вовсе (пусто, ошибка контракта) — fail-closed: слот держим,
    // задачу не выдумываем ни готовой, ни проваленной.
    if (state.terminal !== true) {
      log(`жалоба №${report.number}: исход не подтверждён, оставлена заблокированной`);
      if (writeLease) await blockLeaseForReport(pool, workspace, report, 'исход сессии не подтверждён');
      continue;
    }
    // Сессия завершилась, но не успехом. Литералы failed/interrupted не
    // подтверждены, поэтому любой присутствующий outcome≠succeeded — это
    // видимый провал с причиной, а не вечный running.
    const succeeded = state.succeeded === true || state.outcome === 'succeeded';
    if (!succeeded) {
      const reason = `сессия завершилась с исходом «${state.outcome}»`;
      log(`жалоба №${report.number}: ${reason} — нужен разбор`);
      await failReport(pool, workspace, report, reason, kind);
      if (writeLease) await failLeaseForReport(pool, workspace, report, reason);
      continue;
    }
    const answer = answerFrom(messages);
    // Жалоба №30–31: текст середины работы — не итог. Пока ответ не
    // заканчивается итоговым блоком, задача остаётся в работе. Совсем
    // зависшая заявка закрывается видимым провалом, а не молчанием.
    // Блок «НУЖНО РЕШЕНИЕ ВЛАДЕЛЬЦА» — законный итог, его принимаем.
    if (!isFinalAnswer(answer) && !ownerQuestion(answer)) {
      if (runStale(report)) {
        const reason = 'сессия не дала итоговый ответ за 6 часов';
        log(`жалоба №${report.number}: ${reason} — нужен разбор`);
        await failReport(pool, workspace, report, reason, kind);
        if (writeLease) await failLeaseForReport(pool, workspace, report, reason);
        continue;
      }
      log(`жалоба №${report.number}: итогового ответа пока нет, остаётся в работе`);
      if (writeLease) {
        await pool.query('UPDATE bug_reports SET work_note=$3, updated_at=updated_at WHERE workspace_id=$1 AND report_id=$2',
          [workspace, report.report_id, 'ждёт итогового ответа']);
      }
      continue;
    }
    const finished = await finishWork(pool, workspace, report, answer, kind);
    if (writeLease) await settleLeaseAfterFinish(pool, workspace, report, finished);
  }
}

// Закрытую жалобу нельзя оставить с работающей сессией: она продолжила бы
// менять код по вопросу, который владелец уже закрыл.
async function stopArchived(pool, workspace) {
  const {rows} = await pool.query(
    `SELECT report_id, work_session_id,
            (SELECT count(*) FROM bug_reports n WHERE n.workspace_id=b.workspace_id
               AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)) AS number
       FROM bug_reports b WHERE b.workspace_id=$1 AND work_state='stopping'`,
    [workspace],
  );
  for (const report of rows) {
    if (report.work_session_id) {
      await interrupt(report.work_session_id).catch(error => log(`жалоба №${report.number}: не остановить — ${firstLine(error)}`));
    }
    // Сессия остановлена — слот не должен остаться занятым навсегда. Жалоба
    // закрыта владельцем, следующая задача может начинаться.
    await releaseLeaseForReport(pool, workspace, report, 'жалоба в архиве');
    await pool.query(`UPDATE bug_reports SET work_state='idle', work_note='остановлено: жалоба закрыта', updated_at=now()
                       WHERE workspace_id=$1 AND report_id=$2`, [workspace, report.report_id]);
    log(`жалоба №${report.number}: работа остановлена (жалоба в архиве)`);
  }
}

// Через 7 дней запись архива удаляется из базы, но текст остаётся навсегда в
// отдельном файле: история жалоб не должна зависеть от срока хранения.
// Лента событий живёт 30 дней и чистится здесь же — в каждом проходе, даже
// когда архива нет: иначе чистка зависела бы от появления старых жалоб.
// Группы без участников чистятся тем же проходом — см. purgeOrphanGroups.
export async function purgeArchive(pool, workspace) {
  if (!DRY) {
    await pool.query(
      `DELETE FROM bug_events WHERE workspace_id=$1 AND created_at < now() - interval '30 days'`,
      [workspace],
    );
  }
  const {rows} = await pool.query(
    `SELECT * FROM bug_reports WHERE workspace_id=$1 AND archived_at IS NOT NULL
       AND archived_at < now() - ($2::int * interval '1 day')`,
    [workspace, ARCHIVE_DAYS],
  );
  const file = archiveFile();
  let removed = 0;
  if (rows.length && !DRY) {
    mkdirSync(path.dirname(file), {recursive: true});
    const block = rows.map(row => [
      `## №${row.report_id} · ${new Date(row.created_at).toISOString().slice(0, 10)} · ${row.screen}`,
      `Автор: ${row.author_name} (${row.author_role}) · категория: ${row.category || '—'} · статус: ${row.status}`,
      `Закрыта: ${new Date(row.archived_at).toISOString().slice(0, 10)} · ${row.archived_reason || '—'} · ${row.archived_by_name || '—'}`,
      row.archive_note ? `Замечание: ${row.archive_note}` : '',
      `«${row.message}»`,
      row.expected ? `Ожидалось: ${row.expected}` : '',
      '',
    ].filter(Boolean).join('\n')).join('\n');
    appendFileSync(file, `\n${block}`);
    await pool.query('DELETE FROM bug_reports WHERE workspace_id=$1 AND report_id=ANY($2::text[])',
      [workspace, rows.map(row => row.report_id)]);
    removed = rows.length;
  } else if (rows.length) {
    log(`[dry] удалил бы ${rows.length} жалоб(ы) из архива`);
  }
  const groups = await purgeOrphanGroups(pool, workspace);
  if (removed) log(`архив: ${removed} жалоб(ы) удалены из базы, групп без участников: ${groups}, текст сохранён в ${file}`);
  else if (groups) log(`архив: удалено групп без участников: ${groups}`);
  return removed;
}

// Группы жалоб должны переживать удаление участника (так задумано в
// server/sql/045_bug_groups.sql: внешнего ключа нет специально), но строка, у
// которой не осталось ни одной жалобы, остаётся сиротой: lead_report_id ведут
// в удалённую запись, участников нет. Такую строку читает админка (карточки
// групп) и склейка (выбор ведущей), и сама она никогда не исчезнет — со
// временем их было бы столько же, сколько закрытых тем. Удаляем только группы
// совсем без участников: группу с архивными, но живыми записями не трогаем.
export async function purgeOrphanGroups(pool, workspace) {
  const {rows} = await pool.query(
    `SELECT g.group_id FROM bug_groups g
      WHERE g.workspace_id=$1
        AND NOT EXISTS (SELECT 1 FROM bug_reports r
                         WHERE r.workspace_id=g.workspace_id AND r.group_id=g.group_id)`,
    [workspace],
  );
  if (!rows.length) return 0;
  if (DRY) {
    log(`[dry] удалил бы ${rows.length} групп(у) без участников`);
    return 0;
  }
  await pool.query('DELETE FROM bug_groups WHERE workspace_id=$1 AND group_id=ANY($2::text[])',
    [workspace, rows.map(row => row.group_id)]);
  return rows.length;
}

// Сессия подтверждённо закончилась, а жалоба уже не числится работающей:
// записывать итог некуда, но слот должен освободиться, иначе служба встанет
// навсегда. Трогаем только запись с этим же session ID.
async function releaseOrphanLease(pool, workspace, sessionId, reason) {
  if (DRY) return false;
  try {
    const lease = await readTaskLease(pool, workspace);
    if (!isLeaseActive(lease) || String(lease.session_id || '') !== String(sessionId)) return false;
    // Трогаем только «ещё работающий» слот: integration_pending и safe_blocked
    // означают, что задачу уже перевели дальше, и закрывать их нечем.
    if (lease.state !== 'claimed' && lease.state !== 'running') return false;
    const {rows} = await pool.query(
      `SELECT 1 FROM bug_reports
        WHERE workspace_id=$1 AND work_session_id=$2 AND work_state='running' LIMIT 1`,
      [workspace, sessionId],
    );
    if (rows.length) return false;
    const released = await releaseTask(pool, workspace, lease.fencing_token, String(reason).slice(0, 300));
    if (released.updated) log(`слот сессии ${sessionId} освобождён: ${reason}`);
    return released.updated;
  } catch (error) {
    log(`слот сессии ${sessionId} не освобождён — ${firstLine(error)}`);
    return false;
  }
}

async function heartbeat(pool, workspace, note) {
  await pool.query(
    `INSERT INTO bug_worker_state(workspace_id,last_run_at,note) VALUES ($1,now(),$2)
     ON CONFLICT (workspace_id) DO UPDATE SET last_run_at=now(), note=$2`,
    [workspace, note],
  );
}

// «Выпуск ждёт»: причина — номер идущей сессии, чтобы владелец видел, чего
// именно ждать. Повтор не чаще раза в 10 минут, иначе лента забьётся.
async function waitRelease(pool, workspace, report, number) {
  const at = report.decision?.publish?.at;
  const last = at ? new Date(at).getTime() : 0;
  if (Number.isFinite(last) && Date.now() - last < RELEASE_WAIT_MS) return false;
  const reason = `№${number}`;
  await pool.query(
    `UPDATE bug_reports SET decision=$3::jsonb, updated_at=now()
      WHERE workspace_id=$1 AND report_id=$2`,
    [workspace, report.report_id, JSON.stringify(publishDecision(report, {state: 'waiting', reason}))],
  );
  await recordEvent(pool, workspace, report, 'release_waiting', {reason});
  return true;
}

// Что делать в этом проходе. Выпуск стоит первым: владелец нажал «Выпустить»,
// и ждать он может только идущую сессию — она правит ту же папку. Разбор и
// работа подождут следующего прохода таймера.
export async function nextTask(pool, workspace) {
  // Идущие сессии: только одиночные (batch_id IS NULL). Сессия итерации живёт в
  // своём worktree и общую копию не трогает, поэтому выпуск её не ждёт — иначе
  // пачечная сессия, идущая часами, держала бы выпуск вечно. И жалобы итерации
  // в очередь этой службы не берутся: их ведёт служба пачек.
  const {rows} = await pool.query(
    `SELECT b.report_id, b.status, b.message, b.work_stage, b.decision,
            (SELECT count(*) FROM bug_reports n WHERE n.workspace_id=b.workspace_id
               AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)) AS number
       FROM bug_reports b
      WHERE b.workspace_id=$1 AND b.work_state='running' AND b.work_session_id IS NOT NULL
        AND b.batch_id IS NULL
      ORDER BY b.updated_at ASC LIMIT 1`,
    [workspace],
  );
  const running = rows[0] || null;
  // Выпуск берёт и жалобы итерации: его запускает решение владельца, а не
  // собственная инициатива службы (см. pickReport).
  const publish = await pickReport(pool, workspace, ['released'], {singlesOnly: false});
  // Упавший выпуск сами не повторяем: каждая попытка — дорогая сессия агента.
  // Повтор запускает владелец кнопкой «Повторить выпуск» (сервер ставит
  // состояние «запрошен» заново).
  const publishDue = Boolean(publish && publish.decision?.publish?.done !== true
    && publish.decision?.publish?.state !== 'failed');
  if (running) return {busy: 1, running, publish: publishDue ? publish : null};
  if (publishDue) return {kind: 'publish', report: publish};
  const analysis = await pickReport(pool, workspace, ['analysis']);
  if (analysis) return {kind: 'analysis', report: analysis};
  const work = await pickReport(pool, workspace, ['working']);
  if (work) return {kind: 'work', report: work};
  return {};
}

export async function runOnce(pool, workspace) {
  await stopArchived(pool, workspace);
  // Reconciliation идёт до выбора новой задачи: занятый/неизвестный слот не
  // должен приводить к повторному запуску OpenCode-сессии после перезапуска.
  // В пробном прогоне состояние не меняем: dry не должен ничего записывать.
  let pendingFinish = null;
  if (!DRY) {
    const reconciled = await reconcileTask(pool, workspace, {readState: sessionState, holdOnSuccess: false});
    if (reconciled.readyToFinish) pendingFinish = reconciled;
  }
  await pollRunning(pool, workspace);
  // Подтверждённый успех, а строки жалобы в работе уже нет (например, её
  // закрыли или перевели вручную): итог записывать некуда, но слот не должен
  // зависнуть навсегда. Освобождаем только свою запись и только когда сессия
  // действительно больше не числится работающей.
  if (pendingFinish?.lease?.session_id) {
    await releaseOrphanLease(pool, workspace, pendingFinish.lease.session_id, 'итог сессии записан');
  }
  await purgeArchive(pool, workspace);
  // Пауза службы (Task 4): новую работу не начинаем, но всё, что уже идёт,
  // доведено выше — опрос сессий, закрытие готовых и уборка архива. Пауза
  // живёт в общей строке базы, а не в этом процессе: таймер не остановить
  // словом владельца, поэтому проверка стоит здесь и ещё раз перед сессией.
  const service = await readBugServiceState(pool, workspace);
  if (service.paused) {
    log('служба жалоб на паузе — новую работу не начинаю');
    await heartbeat(pool, workspace, `служба на паузе${service.note ? ': ' + service.note : ''}`.slice(0, 300));
    return {started: null, paused: true};
  }
  // Одна сессия за раз: две сессии на одной копии проекта правят одни и те же
  // файлы и мешают друг другу. Таймер идёт раз в минуту, поэтому вторая
  // задача просто начнётся следующим проходом (живой случай 02.12.2026:
  // две жалобы стартовали с разницей в 22 секунды). Глобальный слот общий с
  // диспетчером пачек — локальной проверки running уже недостаточно.
  const task = await nextTask(pool, workspace);
  if (task.busy) {
    const waiting = task.publish ? await waitRelease(pool, workspace, task.publish, task.running.number) : false;
    await heartbeat(pool, workspace, waiting
      ? `выпуск ждёт: идёт работа по жалобе №${task.running.number}`
      : 'идёт работа по другой жалобе');
    return {started: null, busy: task.busy, waiting};
  }
  const lease = await readTaskLease(pool, workspace);
  if (isLeaseActive(lease)) {
    const reason = lease.reason || lease.state;
    log(`слот занят (${lease.state}): ${reason}`);
    await heartbeat(pool, workspace, `слот занят: ${reason}`.slice(0, 300));
    return {started: null, busy: 1, lease: lease.state, reason};
  }
  // Одна задача за проход: две сессии на одной копии проекта мешали бы друг
  // другу (общие файлы сборки), а таймер идёт раз в минуту.
  if (task.report) {
    if (DRY) {
      await startWork(pool, workspace, task.report, task.kind);
      await heartbeat(pool, workspace, `[dry] ${task.kind} по жалобе №${task.report.number}`);
      return {started: task.kind, number: task.report.number};
    }
    const claim = await claimTask(pool, workspace, {
      taskKey: `single:${task.kind}:${task.report.report_id}`,
      kind: task.kind,
      reportIds: await taskReportIds(pool, workspace, task.report),
    });
    if (!claim.won) {
      log(`жалоба №${task.report.number}: слот занят другим процессом`);
      await heartbeat(pool, workspace, `слот занят: ${claim.reason || 'другая задача'}`);
      return {started: null, busy: 1, leaseBlocked: true};
    }
    // Последняя проверка паузы перед созданием сессии: владелец мог нажать
    // «Стоп» между выбором задачи и claim. Слот возвращаем, иначе служба
    // встала бы навсегда, а задачу возьмёт следующий проход после Play.
    const stillPaused = await readBugServiceState(pool, workspace);
    if (stillPaused.paused) {
      await releaseTask(pool, workspace, claim.fencingToken, 'служба жалоб на паузе')
        .catch(releaseError => log(`слот не освобождён после паузы — ${firstLine(releaseError)}`));
      log(`жалоба №${task.report.number}: пауза включена, сессия не поднята`);
      await heartbeat(pool, workspace, 'служба на паузе');
      return {started: null, paused: true};
    }
    try {
      await startWork(pool, workspace, task.report, task.kind, {lease: claim});
    } catch (error) {
      // Освобождаем слот только при доказанном сбое запуска ДО отправки
      // задания. После успешного promptSession сессия уже правит файлы, и
      // закрывать слот нельзя — иначе следующий проход поднял бы вторую.
      if (error?.releaseSlot === true) {
        await releaseTask(pool, workspace, claim.fencingToken, `запуск не удался: ${firstLine(error)}`.slice(0, 300))
          .catch(releaseError => log(`слот не освобождён после сбоя запуска — ${firstLine(releaseError)}`));
      } else {
        log(`жалоба №${task.report.number}: сессия уже запущена, слот оставлен занятым`);
      }
      throw error;
    }
    const note = task.kind === 'publish' ? `выпуск по жалобе №${task.report.number}`
      : task.kind === 'analysis' ? `разбор жалобы №${task.report.number}`
        : `работа по жалобе №${task.report.number}`;
    await heartbeat(pool, workspace, note);
    return {started: task.kind, number: task.report.number, fencingToken: claim.fencingToken};
  }
  // Свободного слота нет и новых задач нет — просто отмечаем проход в журнале.
  await heartbeat(pool, workspace, 'задач нет');
  return {started: null};
}

async function main() {
  const conn = await readConnection();
  const {Pool} = await loadPg();
  const pool = new Pool({host: conn.host, port: conn.port, database: conn.database, user: conn.user, password: conn.password, max: 3});
  try {
    const result = await runOnce(pool, conn.workspace);
    if (result.started) log(`итог прохода: ${result.started} (жалоба №${result.number})`);
    else log('итог прохода: задач нет');
  } finally {
    await pool.end().catch(() => {});
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (invokedDirectly) {
  main().catch(error => {
    log(`ошибка: ${firstLine(error)}`);
    process.exitCode = 1;
  });
}
