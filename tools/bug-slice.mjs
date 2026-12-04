#!/usr/bin/env node
// Служба среза итераций «Самосвал» (тестовый канал working-test).
//
// Зачем: раз в 15 минут отрезать «понятые» жалобы в итерацию — пачку, с которой
// дальше работают агенты. Тонкая обёртка: вся логика среза живёт в
// tools/bug-batch.mjs (sliceBatch), здесь только подключение к базе и итог
// одной строкой для журнала службы.
//
// Запуск: systemd-таймер раз в 15 минут, `node tools/bug-slice.mjs --once`.
// `--dry` — пробный прогон: показать, что попало бы в срез, но итерацию не
// создавать (нужен для ручной проверки на живой базе).
//
// Пароль базы берётся из окружения контейнера и никогда не печатается.

import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {sliceBatch, readConnection, loadPg} from './bug-batch.mjs';

function log(message) {
  const stamp = new Date().toLocaleTimeString('ru-RU', {hour12: false});
  console.log(`[${stamp}] ${message}`);
}

function firstLine(error) {
  const text = String(error?.stderr || error?.message || error || '').trim();
  return text.split('\n')[0].slice(0, 300);
}

// Задачи для пробного прогона считаются так же, как в sliceBatch: одна
// группа — одна задача, одиночная жалоба без группы — тоже задача.
function countTasks(rows) {
  const groups = new Set();
  let singles = 0;
  for (const row of rows) {
    const groupId = typeof row.group_id === 'string' ? row.group_id.trim() : '';
    if (groupId) groups.add(groupId);
    else singles += 1;
  }
  return groups.size + singles;
}

async function dryRun(pool, workspace) {
  const {rows} = await pool.query(
    `SELECT report_id, group_id
       FROM bug_reports
      WHERE workspace_id=$1 AND status='checked' AND batch_id IS NULL AND archived_at IS NULL
        -- Пожелание плана и карантин шума — не жалобы: пробный срез должен
        -- считать ровно то, что возьмёт настоящий (урок 29).
        AND kind<>'plan' AND quarantined_at IS NULL
      ORDER BY created_at, report_id`,
    [workspace],
  );
  if (!rows.length) {
    console.log('срез: нечего отрезать');
    return;
  }
  console.log(`срез: пробный прогон, жалоб ${rows.length}, задач ${countTasks(rows)}`);
}

async function main() {
  const args = process.argv.slice(2);
  const dry = args.includes('--dry');
  if (!dry && !args.includes('--once')) {
    log('использование: node tools/bug-slice.mjs --once [--dry]');
    return;
  }
  const conn = await readConnection();
  const {Pool} = await loadPg();
  const pool = new Pool({host: conn.host, port: conn.port, database: conn.database,
    user: conn.user, password: conn.password, max: 2});
  try {
    if (dry) {
      await dryRun(pool, conn.workspace);
      return;
    }
    const batch = await sliceBatch(pool, conn.workspace);
    if (!batch) console.log('срез: нечего отрезать');
    else console.log(`срез: итерация ${batch.batchId}, жалоб ${batch.reportCount}, задач ${batch.taskCount}`);
  } finally {
    await pool.end().catch(() => {});
  }
}

// Запуск только когда файл вызван напрямую: модуль импортируется без побочных
// действий (docker, база).
const invokedDirectly = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  main().catch((error) => {
    log(`ошибка: ${firstLine(error)}`);
    process.exitCode = 1;
  });
}
