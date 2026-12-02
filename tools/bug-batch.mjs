#!/usr/bin/env node
// Служба пачек жалоб (план docs/superpowers/plans/2026-12-02-bug-batch-processing.md,
// задача 2).
//
// Что делает: раз в 15 минут отрезает «понятые» жалобы в итерацию — пачку, с
// которой дальше работают агенты. В этой задаче только срез: отбор жалоб,
// строка итерации в bug_batches и простановка им batch_id.
//
// Почему окно отмены: после среза у владельца есть 3 минуты, чтобы остановить
// итерацию, пока агенты ещё не пошли в работу. У чисто критичной пачки окна
// нет — такая жалоба уходит сразу, ждать нельзя.
//
// Доступ к базе — как у соседних служб (tools/bug-work.mjs, tools/bug-diagnose.mjs):
// параметры читаются из окружения контейнера через docker inspect, пароль не
// пишется ни в файлы, ни в лог.
//
// Запуск: systemd-таймер раз в 15 минут, `node tools/bug-batch.mjs --slice`.

import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import path from 'node:path';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const API_CONTAINER = 'samosval-api-working-test';
const PG_CONTAINER = 'samosval-postgres-ubuntu';
const DEFAULT_WORKSPACE = 'main_workspace';
// Окно отмены итерации: 3 минуты после среза (план, общие ограничения).
const CANCEL_MS = 3 * 60 * 1000;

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

// Подключение к базе — общее для служб пачек и среза (tools/bug-slice.mjs).
export async function readConnection() {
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

// pg берём из server/node_modules — новых зависимостей не ставим.
export async function loadPg() {
  const require = createRequire(path.join(REPO, 'server', 'package.json'));
  const mod = await import(pathToFileURL(require.resolve('pg')).href);
  return mod.default || mod;
}

// ───────────────────────── срез итерации ─────────────────────────

// Срез: понятые жалобы (status='checked'), ещё не попавшие в итерацию и не
// архивные, уходят в новую пачку. Пустой накопитель итерацию не создаёт:
// пустая строка в ленте админки только мешает.
export async function sliceBatch(pool, workspace, {now = new Date(), cancelMs = CANCEL_MS} = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // FOR UPDATE: два среза подряд (таймер и ручной запуск) не должны забрать
    // одну и ту же жалобу в две итерации — вторая пропустит уже занятые строки.
    const {rows} = await client.query(
      `SELECT report_id, category, group_id
         FROM bug_reports
        WHERE workspace_id=$1 AND status='checked' AND batch_id IS NULL AND archived_at IS NULL
        ORDER BY created_at, report_id
        FOR UPDATE`,
      [workspace],
    );
    if (!rows.length) {
      await client.query('ROLLBACK');
      return null;
    }
    const batchId = 'bat_' + randomUUID().replaceAll('-', '');
    // Чисто критичная пачка идёт в работу сразу: окна отмены у неё нет.
    const allCritical = rows.every(row => row.category === 'critical');
    const cancelUntil = allCritical ? null : new Date(now.getTime() + cancelMs);
    // Задачи считаются по группам: одна группа — одна задача, одиночная
    // жалоба без группы — тоже задача.
    const groupOf = row => (typeof row.group_id === 'string' ? row.group_id.trim() : '');
    const groups = new Set(rows.map(groupOf).filter(Boolean));
    const singles = rows.filter(row => !groupOf(row)).length;
    const taskCount = groups.size + singles;
    await client.query(
      `INSERT INTO bug_batches(workspace_id, batch_id, status, sliced_at, cancel_until, report_count, task_count)
       VALUES ($1,$2,'cut',$3,$4,$5,$6)`,
      [workspace, batchId, now, cancelUntil, rows.length, taskCount],
    );
    await client.query(
      `UPDATE bug_reports SET batch_id=$3
        WHERE workspace_id=$1 AND report_id=ANY($2::text[])`,
      [workspace, rows.map(row => row.report_id), batchId],
    );
    await client.query('COMMIT');
    return {batchId, reportCount: rows.length, taskCount};
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// Аренда файлов: две задачи одной итерации не должны править один файл, иначе
// агенты сломают друг другу сборку. Возвращает общие пути (пусто — пересечения нет).
export function fileOverlap(filesA, filesB) {
  const normalize = list => (Array.isArray(list) ? list : [])
    .filter(item => typeof item === 'string')
    .map(item => item.trim())
    .filter(Boolean);
  const other = new Set(normalize(filesB));
  return [...new Set(normalize(filesA))].filter(item => other.has(item));
}

async function main() {
  if (!process.argv.includes('--slice')) {
    log('использование: node tools/bug-batch.mjs --slice');
    return;
  }
  const conn = await readConnection();
  const {Pool} = await loadPg();
  const pool = new Pool({host: conn.host, port: conn.port, database: conn.database, user: conn.user, password: conn.password, max: 2});
  try {
    const batch = await sliceBatch(pool, conn.workspace);
    if (!batch) log('итог среза: понятых жалоб нет');
    else log(`итог среза: итерация ${batch.batchId}, жалоб ${batch.reportCount}, задач ${batch.taskCount}`);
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
