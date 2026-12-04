#!/usr/bin/env node
// Служба плана на будущее «Самосвал» (тестовый канал working-test).
//
// Зачем: в окне 🐞 есть галочка «это не жалоба, а план на будущее». Такое
// сообщение ложится в bug_reports с kind='plan' (квитанции, право 🐞 и очередь
// телефона достаются от жалоб), но в поток жалоб не попадает. Эта служба
// вливает его в один растущий список пунктов `bug_plan_items`: похожее
// сообщение дополняет записанный пункт, непохожее становится новым.
//
// Режимы:
//   (без флагов) / --once — один проход: влить до 5 сообщений плана;
//   --list               — напечатать план пунктами (только чтение);
//   --start N            — то же, что кнопка «Приступить» у пункта N;
//   --report             — пересобрать /home/iluxa/samosval-bugs/plan.md.
//
// Важно: служба ничего не меняет в коде и не запускает агентов. Модель через
// шлюз только решает «вливать или завести новый пункт». Пароль базы берётся из
// окружения контейнера и никогда не печатается и не пишется в файлы.
//
// Договор: docs/bug-report-20261201.md, раздел 9; проект
// docs/superpowers/specs/2026-12-02-future-plan-design.md.

import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {writeFile, rename, mkdir, readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

// Чистые правила плана — отдельный модуль: заголовок пункта, запись источника
// и разбор ответа модели проверяются тестами без базы и сети.
import {planItemTitle, planSourcesEntry, parsePlanAnswer, planPrompt,
  planItemStatusFromTask, PLAN_TITLE_MAX, PLAN_DETAIL_MAX} from '../server/src/bug-plan.mjs';
// Тот же разбор текста, что у склейки жалоб: второй набор правил «похоже или
// нет» разошёлся бы с первым (docs/opyt-oshibok.md, урок про дубли правил).
import {normalizeText, textSimilarity} from './bug-groups.mjs';
// Лента «Ход работы»: «Приступить» из консоли должно быть видно владельцу так
// же, как нажатие кнопки в админке.
import {recordBugEvent} from '../server/src/bug-events.mjs';
// Единая пауза службы жалоб (Task 4): пожелания не обрабатываются, пока
// владелец не снимет паузу. Состояние читается из общей строки базы.
import {readBugServiceState} from '../server/src/bug-service-state.mjs';

const run = promisify(execFile);

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Корень рабочей копии: tools/bug-plan.mjs → на уровень выше.
const REPO = path.resolve(HERE, '..');

const CHANNEL = 'working-test';
const PLAN_DIR = '/home/iluxa/samosval-bugs';
const PLAN_FILE = path.join(PLAN_DIR, 'plan.md');

const API_CONTAINER = 'samosval-api-working-test';
const PG_CONTAINER = 'samosval-postgres-ubuntu';
const DEFAULT_WORKSPACE = 'main_workspace';

const GATEWAY_URL = 'http://172.17.0.1:8651/m/it-admin/v1/chat/completions';
// Модель плана: та же дешёвая, что у разбора жалоб. Задача — сравнить два
// коротких текста, дорогая модель тут ничего не добавляет.
const GATEWAY_MODEL = 'oc-general';
// Предел прохода: таймер идёт раз в минуту, и проход не должен тянуться дольше.
const PASS_LIMIT = Number(process.env.SAMOSVAL_BUG_PLAN_BATCH || 5);
// Ответ модели ждёт не дольше 30 с: иначе один зависший запрос держал бы
// транзакцию и блокировал остальные сообщения плана.
const ASK_TIMEOUT_MS = 30000;
const ASK_MAX_TOKENS = 600;
// Порог «почти дословно» — тот же, что у дубля жалоб в tools/bug-groups.mjs
// (там он не экспортируется): одно слово из десяти ещё можно простить,
// пересказ своими словами — уже другой пункт.
const NEAR_TEXT_THRESHOLD = 0.85;

export const STATUS_LABELS = {planned: 'записан', working: 'в работе', done: 'сделано', dropped: 'убран'};

function log(message) {
  const stamp = new Date().toLocaleTimeString('ru-RU', {timeZone: 'Europe/Moscow', hour12: false});
  console.log(`[${stamp}] ${message}`);
}

function firstLine(error) {
  const text = String(error?.stderr || error?.message || error || '').trim();
  return text.split('\n')[0].slice(0, 300);
}

// Русское склонение при числе: «1 сообщение», «2 сообщения», «5 сообщений».
function plural(count, forms) {
  const n = Math.abs(Number(count) || 0) % 100;
  const last = n % 10;
  if (n > 10 && n < 20) return forms[2];
  if (last > 1 && last < 5) return forms[1];
  if (last === 1) return forms[0];
  return forms[2];
}

// Дата по Москве в коротком виде: в журнале плана время нужно для чтения, а не
// для машинной сверки.
const MSK = new Intl.DateTimeFormat('ru-RU', {timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
function moscowStamp(value) {
  const date = value instanceof Date ? value : new Date(value ?? 0);
  if (Number.isNaN(date.getTime())) return '—';
  const parts = Object.fromEntries(MSK.formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.day}.${parts.month} ${parts.hour}:${parts.minute}`;
}

// ───────────────────────── решения (их покрывают тесты) ─────────────────────────

// Пункт, в который уже влит почти такой же текст. Сравниваем со всеми
// источниками: пересказ одного и того же пожелания другим человеком должен
// попасть в тот же пункт, а не завести второй.
export function nearItem(report, items) {
  const message = String(report?.message ?? '');
  if (!message.trim()) return null;
  for (const item of Array.isArray(items) ? items : []) {
    const texts = Array.isArray(item?.sources) ? item.sources.map((source) => source?.text) : [];
    // Заголовок тоже источник смысла: у старых пунктов без sources он один.
    if (texts.length === 0 && item?.title) texts.push(item.title);
    if (texts.some((text) => textSimilarity(message, text) >= NEAR_TEXT_THRESHOLD)) return item;
  }
  return null;
}

// Решение по одному сообщению. Порядок проверок важен:
// 1. почти дословный повтор — вливаем без вопроса модели (дешевле и точнее);
// 2. ответ модели «merge» — вливаем, но только в пункт, который ещё не в работе;
// 3. всё остальное (модель молчит, ответ мусорный, пункт уже в работе) — новый
//    пункт с текстом автора. Ничего не теряется, идущая задача не меняется.
export function mergeDecision(report, items, answer) {
  const list = Array.isArray(items) ? items : [];
  const near = nearItem(report, list);
  if (near && near.status === 'planned') {
    return {action: 'merge', item: Number(near.number), title: null, why: 'почти дословный повтор', itemId: near.item_id};
  }
  const parsed = parsePlanAnswer(answer, {itemCount: list.reduce((max, item) => Math.max(max, Number(item.number) || 0), 0)});
  if (parsed?.action === 'merge') {
    const target = list.find((item) => Number(item.number) === parsed.item);
    // Пункт в работе: менять состав идущей задачи нельзя (договор, раздел 3).
    // Сообщение становится новым пунктом с пометкой «похоже на пункт N».
    if (target && target.status === 'working') {
      return {action: 'new', title: planItemTitle(report?.message), detail: fullDetail(report), screen: screenOf(report), near: Number(target.number)};
    }
    if (target) return {action: 'merge', item: Number(target.number), title: parsed.title, why: parsed.why, itemId: target.item_id};
  }
  if (parsed?.action === 'new') {
    return {action: 'new', title: parsed.title, detail: parsed.detail || fullDetail(report),
      screen: parsed.screen || screenOf(report), near: near ? Number(near.number) : null};
  }
  return {action: 'new', title: planItemTitle(report?.message), detail: fullDetail(report),
    screen: screenOf(report), near: near ? Number(near.number) : null};
}

function fullDetail(report) {
  return String(report?.message ?? '').trim().slice(0, PLAN_DETAIL_MAX);
}

function screenOf(report) {
  const screen = String(report?.screen ?? '').trim();
  return screen || null;
}

// Влить одно сообщение плана: решение + запись. Возвращает решение, чтобы
// проход мог отчитаться в журнал. Клиент базы передаётся снаружи — тесты
// подменяют его записывающей заглушкой, а проход даёт настоящий.
export async function ingestReport(client, report, {items, ask} = {}) {
  const list = Array.isArray(items) ? items : [];
  let answer = null;
  if (typeof ask === 'function' && !(nearItem(report, list)?.status === 'planned')) {
    try {
      answer = await ask(list, report);
    } catch (error) {
      // Модель недоступна — сообщение всё равно становится пунктом. Это и есть
      // предохранитель договора: ничего не теряется.
      log(`модель недоступна: ${firstLine(error)}`);
      answer = null;
    }
  }
  const decision = mergeDecision(report, list, answer);
  const entry = planSourcesEntry({reportId: report.reportId ?? report.report_id, number: report.number,
    uid: report.uid, authorName: report.authorName ?? report.author_name, message: report.message,
    at: report.at ?? report.created_at ?? new Date().toISOString()});
  const workspace = report.workspace ?? DEFAULT_WORKSPACE;
  let itemId;
  if (decision.action === 'merge') {
    itemId = decision.itemId;
    if (!itemId) throw new Error(`у пункта ${decision.item} нет item_id`);
    await client.query(
      `UPDATE bug_plan_items SET sources=sources||$3::jsonb, title=coalesce($4,title), updated_at=now()
        WHERE workspace_id=$1 AND item_id=$2`,
      [workspace, itemId, JSON.stringify([entry]), decision.title || null]);
  } else {
    itemId = `plan_${randomUUID().replaceAll('-', '')}`;
    await client.query(
      `INSERT INTO bug_plan_items(workspace_id,item_id,title,detail,screen,status,sources)
       VALUES ($1,$2,$3,$4,$5,'planned',$6::jsonb)`,
      [workspace, itemId, decision.title.slice(0, PLAN_TITLE_MAX), decision.detail || decision.title,
        decision.screen || null, JSON.stringify([entry])]);
  }
  // Пометка сообщения: второй проход таймера его больше не возьмёт. Отдельное
  // поле, а не status: статус жалобы плану не принадлежит (договор, раздел 3).
  await client.query(
    `UPDATE bug_reports SET plan_state=$3, plan_item_id=$4, updated_at=now()
      WHERE workspace_id=$1 AND report_id=$2`,
    [workspace, report.reportId ?? report.report_id, 'merged', itemId]);
  return {decision, itemId};
}

// ───────────────────────── чтение и печать плана ─────────────────────────

// Пункты плана с номером (место по времени появления) и номером задачи, если
// она уже создана. Номер не хранится в таблице — как у жалоб (миграция 052).
const PLAN_ITEMS_SQL = `SELECT * FROM (
    SELECT i.*, row_number() OVER (ORDER BY i.created_at, i.item_id) AS number
      FROM bug_plan_items i WHERE i.workspace_id=$1) t
  LEFT JOIN LATERAL (
    SELECT b.report_id AS task_report_id, b.status AS task_status,
           (SELECT count(*)::int FROM bug_reports n
             WHERE n.workspace_id=b.workspace_id AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)) AS task_number
      FROM bug_reports b WHERE b.workspace_id=t.workspace_id AND b.report_id=t.task_report_id) task ON true
  ORDER BY CASE t.status WHEN 'planned' THEN 0 WHEN 'working' THEN 1 WHEN 'done' THEN 2 ELSE 3 END, t.number`;

export async function readPlanItems(client, workspace = DEFAULT_WORKSPACE) {
  const rows = (await client.query(PLAN_ITEMS_SQL, [workspace])).rows;
  return rows.map((row) => ({
    number: Number(row.number), item_id: row.item_id, title: row.title, detail: row.detail || '',
    screen: row.screen || null, status: row.status, task_report_id: row.task_report_id || null,
    task_number: row.task_report_id ? Number(row.task_number) || null : null,
    task_status: row.task_report_id ? row.task_status ?? null : null,
    sources: Array.isArray(row.sources) ? row.sources : [],
    created_at: row.created_at, updated_at: row.updated_at,
  }));
}

// Статус пункта догоняет статус созданной из него задачи (договор §9):
// задача дошла до выпуска — пункт «сделано»; задачу отклонили или отменили —
// пункт снова «записан», чтобы пожелание не пропало и его можно было взять
// заново. Правило перевода — чистое (planItemStatusFromTask), здесь только
// отбор того, что действительно надо записать: без изменений UPDATE не нужен.
// Убранные пункты не трогаем: владелец уже решил, что этого не будет.
export function planStatusChanges(items) {
  const changes = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!item?.task_report_id || !item?.task_status) continue;
    if (item.status === 'dropped') continue;
    const next = planItemStatusFromTask(item.task_status);
    if (next !== item.status) changes.push({item_id: item.item_id, number: item.number, status: next});
  }
  return changes;
}

// Запись догоняющих статусов: один UPDATE на пункт, в той же транзакции, что и
// вливание сообщений. Ошибка здесь не должна останавливать проход — пункт
// поправится на следующем, а сообщения важнее.
export async function syncPlanStatuses(client, workspace = DEFAULT_WORKSPACE, items) {
  const changes = planStatusChanges(items);
  for (const change of changes) {
    await client.query(
      'UPDATE bug_plan_items SET status=$3, updated_at=now() WHERE workspace_id=$1 AND item_id=$2 AND status<>$3',
      [workspace, change.item_id, change.status]);
  }
  return changes;
}

// Строка пункта для консоли: «1. Липкая шапка — записан · 2 сообщения».
function listLine(item) {
  const status = STATUS_LABELS[item.status] || item.status;
  const task = item.status === 'working' && item.task_number ? ` · №${item.task_number}` : '';
  const count = item.sources.length;
  return `${item.number}. ${item.title} — ${status}${task} · ${count} ${plural(count, ['сообщение', 'сообщения', 'сообщений'])}`;
}

export function planListText({items} = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return 'План на будущее пуст.';
  return list.map(listLine).join('\n');
}

// Файл плана: тот же список, но с подробностями и авторами — чтобы план
// читался без базы (договор, раздел 5).
export function planReport({items, now = new Date()} = {}) {
  const list = Array.isArray(items) ? items : [];
  const counts = {planned: 0, working: 0, done: 0, dropped: 0};
  for (const item of list) if (item.status in counts) counts[item.status] += 1;
  const head = [
    '# План на будущее',
    '',
    `Обновлено: ${moscowStamp(now)} (МСК). Всего ${list.length} · в работе ${counts.working} · сделано ${counts.done}.`,
    '',
  ];
  if (!list.length) return [...head, 'План пока пуст.'].join('\n');
  const lines = [];
  for (const item of list) {
    const status = STATUS_LABELS[item.status] || item.status;
    const task = item.task_number ? ` · №${item.task_number}` : '';
    const date = item.status === 'done' && item.updated_at ? ` · ${moscowStamp(item.updated_at).split(' ')[0]}` : '';
    lines.push(`${item.number}. ${item.title} — ${status}${task}${date}`);
    const who = [...new Set(item.sources.map((source) => String(source?.author_name || '').trim()).filter(Boolean))];
    const parts = [];
    if (item.screen) parts.push(`экран: ${item.screen}`);
    if (who.length) parts.push(`просили: ${who.join(', ')}`);
    parts.push(`${item.sources.length} ${plural(item.sources.length, ['сообщение', 'сообщения', 'сообщений'])}`);
    lines.push(`   ${parts.join(' · ')}`);
    if (item.detail && item.detail !== item.title) lines.push(`   ${item.detail.replace(/\s+/g, ' ')}`);
  }
  return [...head, ...lines].join('\n');
}

// ───────────────────────── команды службы ─────────────────────────

// Разбор аргументов отдельной функцией: ошибку команды видно до подключения к
// базе, а тесты проверяют её без docker и сети.
export function parsePlanCli(args) {
  const list = Array.isArray(args) ? args : [];
  if (!list.length || list[0] === '--once') return {mode: 'once'};
  if (list[0] === '--list') return {mode: 'list'};
  if (list[0] === '--report') return {mode: 'report'};
  if (list[0] === '--start') {
    if (list[1] === undefined) return {error: 'после --start нужен номер пункта'};
    const number = Number(list[1]);
    if (!Number.isInteger(number) || number < 1) return {error: 'номер пункта должен быть целым числом больше нуля'};
    return {mode: 'start', number};
  }
  return {error: `неизвестная команда: ${list[0]}`};
}

// ───────────────────────── окружение: docker и база ─────────────────────────

// Окружение контейнера читаем через docker inspect: пароль не дублируется в
// файлах и не попадает в вывод (тот же помощник, что в tools/bug-diagnose.mjs).
function parseDockerEnv(lines) {
  const out = {};
  for (const line of Array.isArray(lines) ? lines : []) {
    const text = String(line ?? '');
    const eq = text.indexOf('=');
    if (eq <= 0) continue;
    out[text.slice(0, eq)] = text.slice(eq + 1);
  }
  return out;
}

async function readContainerEnv(name) {
  try {
    const {stdout} = await run('docker', ['inspect', '-f', '{{json .Config.Env}}', name], {timeout: 15000, maxBuffer: 1 << 20});
    return parseDockerEnv(JSON.parse(stdout));
  } catch (error) {
    throw new Error(`не удалось прочитать окружение контейнера ${name} (docker inspect): ${firstLine(error)}`);
  }
}

// PGHOST в контейнере — имя контейнера, с хоста оно не резолвится: берём IP.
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
    // SAMOSVAL_BUG_DB — только для ручной проверки службы на отдельной базе:
    // боевой проход всегда берёт базу из окружения контейнера.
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

// ───────────────────────── шлюз моделей ─────────────────────────

async function readGatewayKey() {
  const file = path.join(process.env.HOME || '', '.config', 'opencode', 'opencode.json');
  try {
    const config = JSON.parse(await readFile(file, 'utf8'));
    const key = config?.provider?.hermes?.options?.apiKey || process.env.HERMES_API_KEY;
    if (!key) throw new Error('ключ шлюза не найден');
    return key;
  } catch (error) {
    throw new Error(`ключ шлюза недоступен: ${firstLine(error)}`);
  }
}

// Один вопрос модели: вливать ли сообщение в записанный пункт. Ошибка шлюза —
// исключение; вызывающий превращает её в «новый пункт».
async function askGateway(items, report) {
  const key = await readGatewayKey();
  const messages = [
    {role: 'system', content: 'Ты помощник по плану развития приложения «Самосвал». Сравниваешь пожелание с уже записанными пунктами и отвечаешь строго одним JSON-объектом по заданной схеме, без markdown и пояснений.'},
    {role: 'user', content: planPrompt({items, message: report.message, screenTitle: report.screen_title || report.screenTitle,
      files: Array.isArray(report.files) ? report.files : []})},
  ];
  const response = await fetch(GATEWAY_URL, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Authorization: `Bearer ${key}`},
    body: JSON.stringify({model: GATEWAY_MODEL, max_tokens: ASK_MAX_TOKENS, temperature: 0.2, messages}),
    signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`шлюз ответил ${response.status}`);
  const body = await response.json();
  return body?.choices?.[0]?.message?.content || '';
}

// ───────────────────────── проходы ─────────────────────────

// Догоняем статусы пунктов по их задачам: раз в проход, даже если новых
// сообщений нет — иначе «сделано» появилось бы только после следующего
// пожелания. Ошибка не останавливает проход: сообщения важнее.
async function syncStatuses(pool, workspace) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const items = await readPlanItems(client, workspace);
    const changes = await syncPlanStatuses(client, workspace, items);
    await client.query('COMMIT');
    for (const change of changes) log(`пункт ${change.number}: статус ${change.status}`);
    return changes;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    log(`статусы плана не обновлены: ${firstLine(error)}`);
    return [];
  } finally {
    client.release();
  }
}

// Один проход: до PASS_LIMIT сообщений плана. Каждое сообщение — в своей
// транзакции: падение на одном не откатывает уже влитые.
export async function runOnce(pool, workspace = DEFAULT_WORKSPACE, {ask = askGateway} = {}) {
  let merged = 0, created = 0;
  await syncStatuses(pool, workspace);
  // Пауза службы (Task 4): новые пожелания не разбираем — каждое сообщение это
  // вызов модели и запись пункта. Статусы выше уже догнаны: это чтение и
  // отражение чужих задач, а не новая работа.
  const service = await readBugServiceState(pool, workspace);
  if (service.paused) {
    log('служба жалоб на паузе — сообщения плана не разбираю');
    return {merged: 0, created: 0, paused: true};
  }
  for (let i = 0; i < PASS_LIMIT; i += 1) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const {rows} = await client.query(
        `SELECT report_id, uid, author_name, message, screen, screen_title, created_at
           FROM bug_reports
          WHERE workspace_id=$1 AND kind='plan' AND plan_state='new' AND archived_at IS NULL
            -- Пауза службы (Task 4): проверка в том же запросе, что и claim,
            -- поэтому включённая на ходу пауза не даёт взять следующее.
            AND NOT EXISTS (SELECT 1 FROM bug_service_state s
                             WHERE s.workspace_id=$1 AND s.paused)
          ORDER BY created_at, report_id
          LIMIT 1 FOR UPDATE SKIP LOCKED`, [workspace]);
      const report = rows[0];
      if (!report) {
        await client.query('ROLLBACK');
        break;
      }
      const items = await readPlanItems(client, workspace);
      const result = await ingestReport(client, {
        reportId: report.report_id, number: null, uid: report.uid, authorName: report.author_name,
        message: report.message, screen: report.screen, screenTitle: report.screen_title,
        at: new Date(report.created_at).toISOString(), workspace,
      }, {items, ask});
      await client.query('COMMIT');
      if (result.decision.action === 'merge') {
        merged += 1;
        log(`сообщение ${report.report_id} влито в пункт ${result.decision.item}: ${result.decision.why || 'по решению модели'}`);
      } else {
        created += 1;
        const near = result.decision.near ? ` (похоже на пункт ${result.decision.near})` : '';
        log(`новый пункт «${result.decision.title}»${near}`);
      }
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      log(`сообщение не обработано: ${firstLine(error)}`);
      break;
    } finally {
      client.release();
    }
  }
  log(`проход плана: влито ${merged}, новых пунктов ${created}`);
  return {merged, created};
}

async function runList(pool, workspace) {
  const client = await pool.connect();
  try {
    const items = await readPlanItems(client, workspace);
    console.log(planListText({items}));
    return {items};
  } finally {
    client.release();
  }
}

// «Приступить» из консоли: тот же набор UPDATE, что у операции plan.start в
// server/src/bug-store.mjs (общий помощник туда не вынести — разные модули:
// служба работает на хосте, операция — внутри API). Держать их в согласии
// обязательно: иначе кнопка и консоль дадут разные задачи.
export async function startItem(client, workspace, item, actor) {
  if (item.status !== 'planned') throw new Error(`пункт ${item.number} уже в работе (${STATUS_LABELS[item.status] || item.status})`);
  const reportId = `bug_${randomUUID().replaceAll('-', '')}`;
  const who = [...new Set(item.sources.map((source) => String(source?.author_name || '').trim()).filter(Boolean))];
  const message = [
    item.title,
    item.detail && item.detail !== item.title ? item.detail : '',
    who.length ? `Просили: ${who.join(', ')}` : '',
  ].filter(Boolean).join('\n\n').slice(0, 4000);
  const diagnosis = {plan: {item_id: item.item_id, number: item.number}};
  await client.query(
    `INSERT INTO bug_reports(workspace_id,report_id,uid,author_name,author_role,screen,kind,message,diagnosis,status,category)
     VALUES ($1,$2,$3,$4,'admin',$5,'complaint',$6,$7::jsonb,'new','suggestion')`,
    [workspace, reportId, actor.uid, actor.name, item.screen, message, JSON.stringify(diagnosis)]);
  await client.query(
    `UPDATE bug_plan_items SET status='working', task_report_id=$3, updated_at=now()
      WHERE workspace_id=$1 AND item_id=$2 AND status='planned'`,
    [workspace, item.item_id, reportId]);
  const number = Number((await client.query(
    `SELECT count(*)::int AS n FROM bug_reports n JOIN bug_reports b
       ON b.workspace_id=n.workspace_id AND b.report_id=$2
      WHERE n.workspace_id=$1 AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)`,
    [workspace, reportId])).rows[0].n);
  await recordBugEvent(client, {workspaceId: workspace, reportId, reportNumber: number,
    reportTitle: message.slice(0, 60), kind: 'plan_start', title: `Взято в работу: ${item.title}`,
    detail: `Пункт плана ${item.number}`, actorUid: actor.uid, actorName: actor.name});
  return {itemId: item.item_id, itemNumber: item.number, taskReportId: reportId, taskNumber: number, status: 'working'};
}

async function runStart(pool, workspace, number) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const items = await readPlanItems(client, workspace);
    const item = items.find((entry) => entry.number === number);
    if (!item) throw new Error(`пункта ${number} нет в плане`);
    // Автор задачи — владелец: план ведёт он, и в ленте «Ход работы» должно быть
    // видно, что работу взял он, а не безымянная служба.
    const actor = await planActor(client);
    const result = await startItem(client, workspace, item, actor);
    await client.query('COMMIT');
    log(`пункт ${number} взят в работу: задача №${result.taskNumber}`);
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// Кто берёт пункт в работу из консоли: владелец (администратор). Отдельная
// переменная — только для ручных прогонов на временной базе.
async function planActor(client) {
  const uid = process.env.SAMOSVAL_PLAN_UID || '';
  const row = uid
    ? (await client.query("SELECT uid, display_name FROM app_users WHERE uid=$1 AND role='admin'", [uid])).rows[0]
    : (await client.query("SELECT uid, display_name FROM app_users WHERE role='admin' AND status='active' ORDER BY uid LIMIT 1")).rows[0];
  if (!row) throw new Error('не найден администратор: план некому взять в работу');
  return {uid: row.uid, name: row.display_name || row.uid};
}

async function runReport(pool, workspace) {
  const client = await pool.connect();
  try {
    const items = await readPlanItems(client, workspace);
    const text = `${planReport({items})}\n`;
    await mkdir(PLAN_DIR, {recursive: true});
    // Пишем через временный файл: оборванная запись не должна оставить
    // владельцу половину плана.
    const temp = `${PLAN_FILE}.tmp`;
    await writeFile(temp, text, 'utf8');
    await rename(temp, PLAN_FILE);
    log(`план записан: ${PLAN_FILE} (${items.length} пунктов)`);
    return {items, file: PLAN_FILE};
  } finally {
    client.release();
  }
}

async function main() {
  const cli = parsePlanCli(process.argv.slice(2));
  if (cli.error) {
    log(cli.error);
    process.exitCode = 2;
    return;
  }
  try {
    const connection = await readConnection();
    const {Pool} = await loadPg();
    const pool = new Pool({host: connection.host, port: connection.port, database: connection.database,
      user: connection.user, password: connection.password, max: 2});
    try {
      if (cli.mode === 'list') await runList(pool, connection.workspace);
      else if (cli.mode === 'start') await runStart(pool, connection.workspace, cli.number);
      else if (cli.mode === 'report') await runReport(pool, connection.workspace);
      else await runOnce(pool, connection.workspace);
    } finally {
      await pool.end().catch(() => {});
    }
    process.exitCode = 0;
  } catch (error) {
    log(`ошибка: ${firstLine(error)}`);
    process.exitCode = 1;
  }
}

// Запуск только когда файл вызван напрямую: тесты импортируют чистые функции
// и не должны трогать docker, базу и сеть.
const invokedDirectly = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) main();
