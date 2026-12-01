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
// Запуск: systemd-таймер раз в минуту, `node tools/bug-work.mjs --once`.
// Проверка без действий: `node tools/bug-work.mjs --once --dry`.

import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {readFileSync, appendFileSync, mkdirSync} from 'node:fs';
import path from 'node:path';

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
const AGENT = process.env.SAMOSVAL_BUG_AGENT || 'build';
const ARCHIVE_DAYS = Number(process.env.SAMOSVAL_BUG_ARCHIVE_DAYS || 7);
const ARCHIVE_FILE = process.env.SAMOSVAL_BUG_ARCHIVE_FILE || '/home/iluxa/samosval-bugs/archive.md';
const LOG_LIMIT = 4000;

const DRY = process.argv.includes('--dry');

function log(message) {
  const stamp = new Date().toLocaleTimeString('ru-RU', {hour12: false});
  console.log(`[${stamp}] ${message}`);
}

function firstLine(error) {
  const text = String(error?.stderr || error?.message || error || '').trim();
  return text.split('\n')[0].slice(0, 300);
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

async function oc(method, pathname, body) {
  const response = await fetch(OPENCODE_URL + pathname, {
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
async function createSession(title) {
  const data = await oc('POST', '/api/session', {
    title,
    agent: AGENT,
    location: {directory: WORKTREE},
  });
  const id = data?.data?.id || data?.id;
  if (!id) throw new Error('OpenCode не вернул идентификатор сессии');
  return id;
}

async function promptSession(sessionId, text, skills) {
  const attached = skillAttachments(skills);
  await oc('POST', `/api/session/${sessionId}/prompt`, {text, ...(attached.length ? {skills: attached} : {})});
}

async function sessionState(sessionId) {
  const data = await oc('GET', `/api/session/${sessionId}`);
  const session = data?.data || data || {};
  return {
    outcome: session.outcome || null,
    busy: Boolean(session.time?.busy) && !session.outcome,
    cost: Number(session.cost || 0),
  };
}

// Последний ответ агента: берём только текстовые части, рассуждения не нужны.
async function lastAnswer(sessionId) {
  const data = await oc('GET', `/api/session/${sessionId}/message`);
  const list = data?.data || data || [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i];
    if (message?.type !== 'assistant') continue;
    const parts = Array.isArray(message.content) ? message.content : [];
    const text = parts.filter(part => part?.type === 'text').map(part => part.text).join('\n').trim();
    if (text) return text;
  }
  return '';
}

async function interrupt(sessionId) {
  await oc('POST', `/api/session/${sessionId}/interrupt`, {});
}

// ───────────────────────── тексты задач ─────────────────────────

const CATEGORY_WORDS = {bug: 'баг', suggestion: 'предложение', critical: 'критическая ошибка'};

function reportBrief(report) {
  const lines = [
    `Жалоба №${report.number} (${CATEGORY_WORDS[report.category] || 'категория не определена'}).`,
    `Экран: ${report.screen_title || report.screen || '—'}. Автор: ${report.author_name} (${report.author_role}).`,
    `Версия: ${report.version || '—'}, сборка: ${report.build || '—'}.`,
    `Что не так: ${report.message}`,
  ];
  if (report.expected) lines.push(`Что ожидалось: ${report.expected}`);
  const diagnosis = report.diagnosis || {};
  if (diagnosis.verdict) lines.push(`Вердикт автопроверки: ${diagnosis.verdict}; причина: ${diagnosis.cause || '—'}; следующий шаг: ${diagnosis.next_step || '—'}`);
  const tech = report.tech || {};
  const errors = Array.isArray(tech.console) ? tech.console.filter(row => row.s === 'error').slice(-8) : [];
  if (errors.length) lines.push('Ошибки в консоли: ' + errors.map(row => `${row.t || ''} ${row.x || ''}`.trim()).join(' | '));
  const failed = Array.isArray(tech.net) ? tech.net.filter(row => row.s >= 400).slice(-8) : [];
  if (failed.length) lines.push('Неудачные запросы: ' + failed.map(row => `${row.m} ${row.p} → ${row.s}`).join(' | '));
  return lines.join('\n');
}

const RESULT_FORMAT = `В самом конце ответа выведи блок ровно в таком виде (без него результат не примут):

\`\`\`json
{"summary":"одна-две фразы: что сделано","files":["путь/файл"],"tests":["что прогнал и с каким итогом"],"version":"1.17.13","build":"хеш сборки","checks":["юнит: зелёные","браузер: зелёные"],"published":false}
\`\`\``;

function analysisTask(report) {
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
    RESULT_FORMAT.replace('"published":false', '"published":false').replace('что сделано', 'итог разбора'),
  ].join('\n');
}

function workTask(report, reworkNote) {
  const lines = [
    'Ты исправляешь жалобу пользователя тестового канала «Самосвалы».',
    '',
    reportBrief(report),
  ];
  if (reworkNote) lines.push('', `Замечание владельца к предыдущей попытке: ${reworkNote}`);
  lines.push(
    '',
    'Задача: довести до готового исправления, но НЕ публиковать.',
    '1) найди причину (systematic-debugging), 2) сделай минимальную правку в стиле проекта,',
    '3) добавь тест на исправленный случай (TDD), 4) прогони относящиеся тесты,',
    '5) собери тестовую сборку (tools/build-working-test.py) и прогони проверку (tools/verify-working-test.py).',
    'Публикацию в тестовый канал не выполняй: её запустит владелец кнопкой «Выпустить».',
    'Рабочую (production) версию и рабочую базу не трогай.',
    '',
    RESULT_FORMAT,
  );
  return lines.join('\n');
}

function publishTask(report) {
  return [
    'Владелец разрешил выпуск исправления по жалобе. Выполни штатную процедуру выпуска',
    'тестовой версии по правилам проекта: сборка, обязательные проверки, публикация в канал,',
    'сверка живого index/build-manifest/sw, отметка в release-history.js.',
    '',
    reportBrief(report),
    '',
    report.candidate ? 'Что подготовлено ранее: ' + JSON.stringify(report.candidate).slice(0, 2000) : '',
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

// ───────────────────────── проход службы ─────────────────────────

async function pickReport(pool, workspace, statuses) {
  const {rows} = await pool.query(
    `SELECT b.report_id, b.status, b.category, b.author_name, b.author_role, b.screen, b.screen_title,
            b.message, b.expected, b.tech, b.version, b.build, b.diagnosis, b.candidate, b.decision,
            b.work_session_id, b.work_state,
            (SELECT count(*) FROM bug_reports n WHERE n.workspace_id=b.workspace_id
               AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)) AS number
       FROM bug_reports b
      WHERE b.workspace_id=$1 AND b.archived_at IS NULL AND b.status=ANY($2::text[])
        AND (b.work_state IS NULL OR b.work_state IN ('idle','failed'))
      ORDER BY CASE WHEN b.category='critical' THEN 0 ELSE 1 END, b.updated_at ASC
      LIMIT 1`,
    [workspace, statuses],
  );
  return rows[0] || null;
}

async function startWork(pool, workspace, report, kind) {
  const title = `Жалоба №${report.number}: ${String(report.message).slice(0, 60)}`;
  const text = kind === 'analysis' ? analysisTask(report)
    : kind === 'publish' ? publishTask(report)
      : workTask(report, report.decision?.rework?.note || '');
  const skills = kind === 'analysis'
    ? ['systematic-debugging']
    : kind === 'publish' ? ['verification-before-completion']
      : ['systematic-debugging', 'test-driven-development', 'verification-before-completion'];
  if (DRY) {
    log(`[dry] запустил бы ${kind} по жалобе №${report.number}`);
    return null;
  }
  const sessionId = await createSession(title);
  try {
    await promptSession(sessionId, text, skills);
  } catch (error) {
    // Сессия без задания — мусор, а жалоба должна получить причину, а не
    // молча ждать следующего прохода.
    await oc('POST', `/api/session/${sessionId}/interrupt`).catch(() => {});
    await pool.query(
      `UPDATE bug_reports SET work_state='failed', work_note=$3, updated_at=now()
        WHERE workspace_id=$1 AND report_id=$2`,
      [workspace, report.report_id, `не запустилось: ${firstLine(error)}`.slice(0, 300)],
    );
    throw error;
  }
  await pool.query(
    `UPDATE bug_reports SET work_session_id=$3, work_state='running', work_note=$4, updated_at=now()
      WHERE workspace_id=$1 AND report_id=$2`,
    [workspace, report.report_id, sessionId, `запущено: ${kind}`],
  );
  log(`жалоба №${report.number}: ${kind} в сессии ${sessionId}`);
  return sessionId;
}

// Итог сессии: анализ возвращает жалобу в «проверено» с разбором, работа —
// в «ждёт решения» с кандидатом, выпуск — отмечает публикацию.
async function finishWork(pool, workspace, report, sessionId, kind) {
  const text = await lastAnswer(sessionId).catch(error => {
    log(`жалоба №${report.number}: ответ не прочитан — ${firstLine(error)}`);
    return '';
  });
  const candidate = parseCandidate(text);
  if (kind === 'publish') {
    const decision = {...(report.decision || {}), publish: {requested: true, done: true, at: new Date().toISOString(), build: candidate.build, version: candidate.version}};
    await pool.query(
      `UPDATE bug_reports SET work_state='done', work_note=$3, decision=$4::jsonb, updated_at=now()
        WHERE workspace_id=$1 AND report_id=$2`,
      [workspace, report.report_id, `выпущено ${candidate.version || ''}`.trim(), JSON.stringify(decision)],
    );
    log(`жалоба №${report.number}: выпуск отмечен${candidate.version ? ` (${candidate.version})` : ''}`);
    return;
  }
  const next = kind === 'analysis' ? 'checked' : 'ready';
  await pool.query(
    `UPDATE bug_reports SET status=$3, work_state='done', work_note=$4, candidate=$5::jsonb, updated_at=now()
      WHERE workspace_id=$1 AND report_id=$2`,
    [workspace, report.report_id, next,
      kind === 'analysis' ? 'разбор готов' : 'исправление готово, ждёт решения владельца',
      JSON.stringify(candidate)],
  );
  log(`жалоба №${report.number}: ${kind} готов, статус ${next}`);
}

async function pollRunning(pool, workspace) {
  const {rows} = await pool.query(
    `SELECT report_id, status, work_session_id, work_state, decision, candidate,
            (SELECT count(*) FROM bug_reports n WHERE n.workspace_id=b.workspace_id
               AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)) AS number
       FROM bug_reports b WHERE b.workspace_id=$1 AND work_state='running' AND work_session_id IS NOT NULL`,
    [workspace],
  );
  for (const report of rows) {
    let state;
    try {
      state = await sessionState(report.work_session_id);
    } catch (error) {
      // Сессию могли удалить вручную — это не повод держать жалобу вечно.
      await pool.query(`UPDATE bug_reports SET work_state='failed', work_note=$3, updated_at=now()
                         WHERE workspace_id=$1 AND report_id=$2`,
        [workspace, report.report_id, `сессия недоступна: ${firstLine(error)}`]);
      log(`жалоба №${report.number}: сессия недоступна`);
      continue;
    }
    if (state.busy) {
      await pool.query('UPDATE bug_reports SET work_note=$3, updated_at=updated_at WHERE workspace_id=$1 AND report_id=$2',
        [workspace, report.report_id, 'работает']);
      continue;
    }
    if (state.outcome === 'failed' || state.outcome === 'cancelled') {
      await pool.query(`UPDATE bug_reports SET work_state='failed', work_note=$3, updated_at=now()
                         WHERE workspace_id=$1 AND report_id=$2`,
        [workspace, report.report_id, `сессия завершилась: ${state.outcome}`]);
      log(`жалоба №${report.number}: сессия ${state.outcome}`);
      continue;
    }
    const kind = report.status === 'analysis' ? 'analysis'
      : report.status === 'released' ? 'publish' : 'work';
    await finishWork(pool, workspace, report, report.work_session_id, kind);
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
    await pool.query(`UPDATE bug_reports SET work_state='idle', work_note='остановлено: жалоба закрыта', updated_at=now()
                       WHERE workspace_id=$1 AND report_id=$2`, [workspace, report.report_id]);
    log(`жалоба №${report.number}: работа остановлена (жалоба в архиве)`);
  }
}

// Через 7 дней запись архива удаляется из базы, но текст остаётся навсегда в
// отдельном файле: история жалоб не должна зависеть от срока хранения.
async function purgeArchive(pool, workspace) {
  const {rows} = await pool.query(
    `SELECT * FROM bug_reports WHERE workspace_id=$1 AND archived_at IS NOT NULL
       AND archived_at < now() - ($2::int * interval '1 day')`,
    [workspace, ARCHIVE_DAYS],
  );
  if (!rows.length) return 0;
  if (DRY) {
    log(`[dry] удалил бы ${rows.length} жалоб(ы) из архива`);
    return 0;
  }
  mkdirSync(path.dirname(ARCHIVE_FILE), {recursive: true});
  const block = rows.map(row => [
    `## №${row.report_id} · ${new Date(row.created_at).toISOString().slice(0, 10)} · ${row.screen}`,
    `Автор: ${row.author_name} (${row.author_role}) · категория: ${row.category || '—'} · статус: ${row.status}`,
    `Закрыта: ${new Date(row.archived_at).toISOString().slice(0, 10)} · ${row.archived_reason || '—'} · ${row.archived_by_name || '—'}`,
    row.archive_note ? `Замечание: ${row.archive_note}` : '',
    `«${row.message}»`,
    row.expected ? `Ожидалось: ${row.expected}` : '',
    '',
  ].filter(Boolean).join('\n')).join('\n');
  appendFileSync(ARCHIVE_FILE, `\n${block}`);
  await pool.query('DELETE FROM bug_reports WHERE workspace_id=$1 AND report_id=ANY($2::text[])',
    [workspace, rows.map(row => row.report_id)]);
  log(`архив: ${rows.length} жалоб(ы) удалены из базы, текст сохранён в ${ARCHIVE_FILE}`);
  return rows.length;
}

async function heartbeat(pool, workspace, note) {
  await pool.query(
    `INSERT INTO bug_worker_state(workspace_id,last_run_at,note) VALUES ($1,now(),$2)
     ON CONFLICT (workspace_id) DO UPDATE SET last_run_at=now(), note=$2`,
    [workspace, note],
  );
}

export async function runOnce(pool, workspace) {
  await stopArchived(pool, workspace);
  await pollRunning(pool, workspace);
  await purgeArchive(pool, workspace);
  // Одна сессия за раз: две сессии на одной копии проекта правят одни и те же
  // файлы и мешают друг другу. Таймер идёт раз в минуту, поэтому вторая
  // задача просто начнётся следующим проходом (живой случай 02.12.2026:
  // две жалобы стартовали с разницей в 22 секунды).
  const {rows: busyRows} = await pool.query(
    `SELECT count(*)::int AS n FROM bug_reports
      WHERE workspace_id=$1 AND work_state='running' AND work_session_id IS NOT NULL`,
    [workspace],
  );
  if (busyRows[0].n > 0) {
    await heartbeat(pool, workspace, 'идёт работа по другой жалобе');
    return {started: null, busy: busyRows[0].n};
  }
  // Одна задача за проход: две сессии на одной копии проекта мешали бы друг
  // другу (общие файлы сборки), а таймер идёт раз в минуту.
  const analysis = await pickReport(pool, workspace, ['analysis']);
  if (analysis) {
    await startWork(pool, workspace, analysis, 'analysis');
    await heartbeat(pool, workspace, `разбор жалобы №${analysis.number}`);
    return {started: 'analysis', number: analysis.number};
  }
  const work = await pickReport(pool, workspace, ['working']);
  if (work) {
    await startWork(pool, workspace, work, 'work');
    await heartbeat(pool, workspace, `работа по жалобе №${work.number}`);
    return {started: 'work', number: work.number};
  }
  // Выпуск — только по решению владельца: status='released' ставит сервер по
  // нажатию «Выпустить», здесь лишь исполнение.
  const publish = await pickReport(pool, workspace, ['released']);
  if (publish && publish.decision?.publish?.done !== true) {
    await startWork(pool, workspace, publish, 'publish');
    await heartbeat(pool, workspace, `выпуск по жалобе №${publish.number}`);
    return {started: 'publish', number: publish.number};
  }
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
