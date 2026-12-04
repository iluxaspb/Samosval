#!/usr/bin/env node
// Служба пачек жалоб (план docs/superpowers/plans/2026-12-02-bug-batch-processing.md,
// задачи 2 и 4).
//
// Что делает: раз в 15 минут отрезает «понятые» жалобы в итерацию — пачку, с
// которой дальше работают агенты, и запускает агентов пачки. Срез: отбор
// жалоб, строка итерации в bug_batches и простановка им batch_id. Диспетчер:
// задачи итерации, аренда файлов и по сессии агента на задачу в своём worktree.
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
// Цикл пачек: systemd-таймер раз в минуту, `node tools/bug-batch.mjs --cycle [--dry]`
// — один проход: запустить одну итерацию с истёкшим окном отмены, добрать
// освободившиеся слоты в идущей итерации, влить одну готовую.
// Диспетчер: `node tools/bug-batch.mjs --dispatch <batchId> [--dry]`.
// Интегратор: `node tools/bug-batch.mjs --integrate <batchId> [--dry]`.
// Отмена в окне: `node tools/bug-batch.mjs --cancel <batchId> [--reason "..."]`.

import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import path from 'node:path';

import {createSession, promptSession, workTask, reportBrief, attachShot, sessionState, readRelease, oc as realOc} from './bug-work.mjs';
import {
  claimTask, setTaskSession, releaseTask, readTaskLease, reconcileTask, normalizeTaskCap, isLeaseActive,
} from './bug-task-lease.mjs';
// Уведомление «обновление готово» (задача 2026-12-02, часть 3): после вливания
// итерации владельцу уходит push и строка в ленте «Ход работы». Ключ события
// `batch:<id>` не даёт интегратору, который повторил проход, отправить второе
// уведомление.
import {queueBugPush} from '../server/src/bug-push.mjs';
import {recordBugEvent} from '../server/src/bug-events.mjs';
import {readBugServiceState, readBugServiceStateLocked} from '../server/src/bug-service-state.mjs';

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
    // Пауза службы (Task 4): срез создаёт новую итерацию и назначает ей
    // жалобы — это начало работы, а не уборка. Проверка идёт в этой же
    // транзакции под общим advisory-lock с переключением паузы, поэтому
    // «нажали Стоп» и «отрезали итерацию» не могут проскочить друг мимо
    // друга. Жалобы остаются в накопителе и уйдут после Play, без потери и
    // без дубля. Нет таблицы 054 — savepoint считает службу работающей.
    const service = await readBugServiceStateLocked(client, workspace);
    if (service.paused) {
      await client.query('ROLLBACK');
      log('служба жалоб на паузе — итерацию не отрезаю');
      return null;
    }
    // FOR UPDATE: два среза подряд (таймер и ручной запуск) не должны забрать
    // одну и ту же жалобу в две итерации — вторая пропустит уже занятые строки.
    const {rows} = await client.query(
      `SELECT report_id, category, group_id
         FROM bug_reports
        WHERE workspace_id=$1 AND status='checked' AND batch_id IS NULL AND archived_at IS NULL
          -- Пожелание плана и карантин шума — не жалобы: в итерацию не берём
          -- (урок 29: каждая независимая выборка жалоб фильтрует сама).
          AND kind<>'plan' AND quarantined_at IS NULL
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

// ───────────────────── диспетчер параллельных агентов ─────────────────────

// Потолок параллельных агентов итерации (план, общие ограничения): больше
// трёх сессий на одной машине начинают мешать друг другу.
export const AGENT_CAP = Number(process.env.SAMOSVAL_BUG_AGENT_CAP || 3);
// Где живут worktree агентов. Отдельно от рабочей копии выпуска: правка жалоб
// не должна мешать сборке.
const WT_BASE = process.env.SAMOSVAL_BUG_WT_BASE || '/tmp/opencode/wt/batches';
// От какой ветки отводится ветка задачи.
const WT_BRANCH = 'release/working-test';
// Навыки исполнителя задачи: те же, что у одиночной работы (bug-work.mjs).
const WORK_SKILLS = ['systematic-debugging', 'test-driven-development', 'verification-before-completion'];

// Файлы из разбора жалобы: diagnosis.files — массив путей. Пусто, если разбор
// файлов не определил: такая задача ни с кем не конфликтует.
function diagnosisFiles(diagnosis) {
  let value = diagnosis;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { value = null; }
  }
  const list = value && typeof value === 'object' ? value.files : null;
  return (Array.isArray(list) ? list : [])
    .filter(item => typeof item === 'string')
    .map(item => item.trim())
    .filter(Boolean);
}

// Задачи итерации: одна группа жалоб — одна задача, одиночная жалоба без
// группы — своя. Порядок — по самой ранней жалобе: первыми идут те, что ждут
// дольше. Файлы задачи — объединение файлов всех участников (по ним аренда).
export async function planTasks(pool, workspace, batchId) {
  const {rows} = await pool.query(
    `SELECT * FROM (SELECT b.*, row_number() OVER (ORDER BY b.created_at, b.report_id) AS number
                      FROM bug_reports b
                     WHERE b.workspace_id=$1 AND b.batch_id=$2 AND b.archived_at IS NULL) t
      ORDER BY created_at, report_id`,
    [workspace, batchId],
  );
  const tasks = [];
  const byKey = new Map();
  for (const row of rows) {
    const groupId = typeof row.group_id === 'string' ? row.group_id.trim() : '';
    const key = groupId || row.report_id;
    let task = byKey.get(key);
    if (!task) {
      task = {key, reportIds: [], files: [], reports: []};
      byKey.set(key, task);
      tasks.push(task);
    }
    task.reportIds.push(row.report_id);
    task.reports.push(row);
    for (const file of diagnosisFiles(row.diagnosis)) {
      if (!task.files.includes(file)) task.files.push(file);
    }
  }
  return tasks;
}

// Аренда файлов: идём по задачам по порядку и берём те, что не пересекаются по
// файлам с уже взятыми, но не больше cap. Задача без файлов не конфликтует ни
// с кем, однако потолок агентов действует и на неё. Остальные — в очередь.
// busy — задачи, которые уже работают (при дозапуске слотов): их файлы тоже
// заняты, иначе новая задача правила бы тот же файл, что и работающая.
export function leaseTasks(tasks, cap = AGENT_CAP, busy = []) {
  const limit = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : AGENT_CAP;
  const leased = [];
  const queued = [];
  const taken = Array.isArray(busy) ? busy.filter(Boolean) : [];
  for (const task of tasks) {
    const files = Array.isArray(task?.files) ? task.files : [];
    if (leased.length >= limit) {
      queued.push(task);
      continue;
    }
    const overlap = [...taken, ...leased].some(other => fileOverlap(files, other.files).length > 0);
    if (overlap) queued.push(task);
    else leased.push(task);
  }
  return {leased, queued};
}

// Номер и статус итерации: номер считается при чтении, как в ленте админки.
async function readBatch(pool, workspace, batchId) {
  const {rows} = await pool.query(
    `SELECT t.status, t.number FROM (SELECT batch_id, status, sliced_at,
            row_number() OVER (ORDER BY sliced_at, batch_id) AS number
       FROM bug_batches WHERE workspace_id=$1) t
     WHERE t.batch_id=$2`,
    [workspace, batchId],
  );
  if (!rows.length) throw new Error(`итерация ${batchId} не найдена`);
  return {status: rows[0].status, number: Number(rows[0].number)};
}

// Состояние задачи по её жалобам: «в работе» — хоть одна жалоба запущена,
// «закрыта» — все отработаны или упали. Задача, которая ещё не начиналась,
// не попадает ни туда, ни туда — именно её и берёт дозапуск слотов.
function taskRunning(task) {
  return task.reports.some(report => String(report.work_state || '') === 'running');
}

function taskClosed(task) {
  return task.reports.every(report => ['done', 'failed'].includes(String(report.work_state || '')));
}

// Запуск итерации: каждой арендованной задаче — свой worktree, своя ветка и
// своя сессия агента. Сбой одной задачи не роняет остальные: она помечается
// failed, остальные идут дальше. Аренда файлов не даёт двум агентам править
// один файл; остальные задачи ждут следующей итерации.
//
// Функция же добирает освободившиеся слоты: если итерация уже идёт, работающие
// задачи повторно не запускаются (иначе на одну задачу было бы две сессии), а
// свободных мест берётся ровно «потолок минус задачи в работе».
export async function dispatchBatch(pool, workspace, batchId, {cap = AGENT_CAP, oc = null, dry = false, skipWorktree = false} = {}) {
  const api = oc || realOc;
  const batch = await readBatch(pool, workspace, batchId);
  const tasks = await planTasks(pool, workspace, batchId);
  // Пауза службы (Task 4): новые сессии не поднимаем. Уже работающие задачи не
  // трогаем — их доведёт опрос и вольёт интегратор; ждущие остаются в очереди
  // до Play и стартуют следующим проходом без дубля.
  const service = await readBugServiceState(pool, workspace);
  if (service.paused) {
    const waiting = tasks.filter(task => !taskRunning(task) && !taskClosed(task)).length;
    log(`итерация ${batchId}: служба жалоб на паузе, запуск не начинаю (ждут ${waiting})`);
    return {started: 0, failed: 0, queued: waiting};
  }
  // Слоты считаются по задачам, а не по жалобам: одна задача — одна сессия,
  // даже если в ней несколько склеенных жалоб. Глобальный слот общий с
  // одиночной службой, поэтому cap на серверном пути всегда 1.
  const limit = normalizeTaskCap(cap);
  const running = tasks.filter(taskRunning);
  const pending = tasks.filter(task => !taskRunning(task) && !taskClosed(task) && !taskReady(task));
  const free = Math.max(0, limit - running.length);
  // Ноль свободных мест — не «потолок по умолчанию»: все ждущие остаются в
  // очереди до следующего прохода (leaseTasks с нулём понял бы его как «не задан»).
  const {leased, queued} = free > 0
    ? leaseTasks(pending, free, running)
    : {leased: [], queued: [...pending]};
  const reportCount = tasks.reduce((sum, task) => sum + task.reportIds.length, 0);
  if (dry) {
    log(`[dry] итерация ${batchId}: жалоб ${reportCount}, задач ${tasks.length}, `
      + `работают ${running.length}, в работу ${leased.length}, в очередь ${queued.length}`);
    for (const task of leased) log(`[dry]   задача ${task.key}: ${task.reportIds.length} жалоб, файлы ${task.files.join(', ') || '—'}`);
    return {planned: tasks.length, leased: leased.length, queued: queued.length};
  }
  // Отменённую или законченную итерацию в работу не поднимаем: агенты правили
  // бы код по вопросу, который уже закрыт.
  if (batch.status === 'cancelled' || batch.status === 'done') {
    log(`итерация ${batchId}: статус ${batch.status}, запуск не нужен`);
    return {started: 0, failed: 0, queued: queued.length};
  }
  const started = [];
  const failed = [];
  // В note — все занятые файлы итерации: сначала уже работающих задач, потом
  // только что запущенных. По ним видно, что аренда сработала.
  const leasedFiles = [];
  for (const task of running) {
    for (const file of task.files) if (!leasedFiles.includes(file)) leasedFiles.push(file);
  }
  for (const task of leased) {
    const first = task.reports[0];
    const worktreePath = path.join(WT_BASE, batchId, task.key);
    const claim = await claimTask(pool, workspace, {
      taskKey: `batch:${batchId}:${task.key}`,
      kind: 'batch',
      reportIds: task.reportIds,
    });
    if (!claim.won) {
      // Слот занят другим процессом или одиночной службой: задача остаётся в
      // очереди и будет взята следующим проходом после освобождения.
      queued.push(task);
      log(`итерация ${batchId}, задача ${task.key}: слот занят (${claim.reason || 'busy'})`);
      continue;
    }
    // Пауза могла включиться между проверкой в начале и claim: слот возвращаем,
    // задачу — в очередь, остальные не запускаем (владелец нажал «Стоп»).
    const pausedNow = await readBugServiceState(pool, workspace);
    if (pausedNow.paused) {
      await releaseTask(pool, workspace, claim.fencingToken, 'служба жалоб на паузе')
        .catch(error => log(`итерация ${batchId}: слот не освобождён после паузы — ${firstLine(error)}`));
      queued.push(task);
      log(`итерация ${batchId}: пауза включена, задача ${task.key} остаётся в очереди`);
      break;
    }
    // promptDone отделяет доказанный сбой запуска (сессии нет или она без
    // задания — слот можно вернуть) от ошибки после отправки задания: там
    // сессия уже правит файлы, и слот освобождать нельзя.
    let promptDone = false;
    try {
      if (!skipWorktree) {
        mkdirSync(path.dirname(worktreePath), {recursive: true});
        await run('git', ['worktree', 'add', worktreePath, '-b', `bug/${batch.number}/${task.key}`, WT_BRANCH]);
      }
      const title = `Итерация №${batch.number}, жалоба №${first.number}: ${String(first.message || '').slice(0, 50)}`;
      // Несколько жалоб одной задачи — одно задание: их краткие описания идут
      // подряд, чтобы агент видел весь список.
      // Снимок с обводкой — файлом и путём в задании (жалоба №53).
      const text = workTask(attachShot(first), first.decision?.rework?.note || '',
        task.reports.slice(1).map(report => reportBrief(attachShot(report))));
      const sessionId = await createSession(title, worktreePath, api);
      // session ID фиксируем сразу после создания, до prompt: crash-window
      // «сессия есть, ссылки нет» сужается до одного вызова.
      const saved = await setTaskSession(pool, workspace, claim.fencingToken, sessionId);
      if (!saved.updated) {
        // Слот уже чужой: вторую сессию в той же копии поднимать нельзя.
        await api('POST', `/api/session/${sessionId}/interrupt`, {}).catch(() => {});
        throw Object.assign(new Error('слот задачи уже принадлежит другому процессу'), {code: 'lease-stale'});
      }
      try {
        await promptSession(sessionId, text, WORK_SKILLS, api);
        promptDone = true;
      } catch (error) {
        // Сессия без задания — мусор, а жалоба должна получить причину.
        await api('POST', `/api/session/${sessionId}/interrupt`, {}).catch(() => {});
        throw error;
      }
      // status='working' — та же пара состояний, что у одиночной работы: в
      // работе «working/running», после работы «ready/done». По этой паре
      // интегратор и понимает, что задачу можно вливать.
      await pool.query(
        `UPDATE bug_reports SET status='working', work_state='running', work_session_id=$3, work_stage=NULL, updated_at=now()
          WHERE workspace_id=$1 AND report_id=ANY($2::text[])`,
        [workspace, task.reportIds, sessionId],
      );
      started.push(task.key);
      for (const file of task.files) if (!leasedFiles.includes(file)) leasedFiles.push(file);
      log(`итерация ${batchId}, задача ${task.key}: сессия ${sessionId} в ${worktreePath}`);
    } catch (error) {
      const reason = firstLine(error);
      failed.push(task.key);
      if (!promptDone) {
        // Слот возвращаем только при доказанном сбое запуска: сессия прервана
        // или не создана. Если процесс упал раньше, reconcile увидит claimed/
        // running и оставит слот занятым до разбора.
        await releaseTask(pool, workspace, claim.fencingToken, `запуск не удался: ${reason}`.slice(0, 300))
          .catch(releaseError => log(`итерация ${batchId}, задача ${task.key}: слот не освобождён — ${firstLine(releaseError)}`));
        await pool.query(
          `UPDATE bug_reports SET work_state='failed', work_note=$3, updated_at=now()
            WHERE workspace_id=$1 AND report_id=ANY($2::text[])`,
          [workspace, task.reportIds, `запуск не удался: ${reason}`.slice(0, 300)],
        ).catch(() => {});
      } else {
        // Задание уже отправлено: агент работает и правит файлы. Слот держим,
        // иначе следующий проход поднял бы вторую сессию в той же копии.
        log(`итерация ${batchId}, задача ${task.key}: сессия запущена, но запись состояния не удалась — ${reason}`);
      }
      log(`итерация ${batchId}, задача ${task.key}: сбой — ${reason}`);
    }
  }
  // Итерация идёт, только если хоть один агент действительно поднялся. В note —
  // занятые файлы: по ним видно, что аренда сработала. agent_count — все агенты
  // итерации: работавшие до дозапуска плюс поднятые сейчас.
  await pool.query(
    `UPDATE bug_batches
        SET status=CASE WHEN $3::int > 0 THEN 'running' ELSE status END,
            started_at=CASE WHEN $3::int > 0 THEN COALESCE(started_at, now()) ELSE started_at END,
            agent_count=$5, note=$4
      WHERE workspace_id=$1 AND batch_id=$2`,
    [workspace, batchId, started.length, JSON.stringify(leasedFiles), running.length + started.length],
  );
  log(`итог запуска итерации ${batchId}: запущено ${started.length}, сбой ${failed.length}, в очереди ${queued.length}`);
  return {started: started.length, failed: failed.length, queued: queued.length};
}

// ───────────────────────── интегратор итерации ─────────────────────────

// Куда вливаются ветки готовых задач.
const INTEGRATE_BRANCH = 'release/working-test';
// Рабочая копия, в которой идёт вливание. Отдельная от worktree агентов:
// сборка и правка жалоб не должны мешать друг другу.
const BUG_REPO = process.env.SAMOSVAL_BUG_REPO
  || '/home/iluxa/.local/share/opencode/worktree/83b6a4/testline-direction-material';
// Проверки после каждого влития (план, задача 5): сначала юнит- и доменные
// тесты, потом аудит собранной тестовой версии. Красная любая — влитие
// откатывается: половина чужой правки в целевой ветке недопустима.
const INTEGRATE_CHECKS = [
  ['bash', ['-lc', 'node --test tools/*.test.mjs tests/tabel-v2/*.test.mjs']],
  ['python3', ['tools/verify-working-test.py']],
];

// Готовые статусы жалобы: отработана и ждёт решения владельца либо уже
// выпущена. «released» попал сюда потому, что сервер по выпуску сбрасывает
// work_state в 'idle' — иначе задача итерации навсегда осталась бы «не готовой».
const DONE_STATUSES = ['ready', 'released'];

// Задача готова к вливанию: все её жалобы отработаны агентом и ждут выпуска.
function taskReady(task) {
  return task.reports.every(report => (report.work_state === 'done'
    || DONE_STATUSES.includes(report.status))
    && (report.status === 'ready' || report.status === 'released'));
}

// Задача ещё в работе или в очереди: агент работает, ждёт запуска или
// остановлен. Сбой и готовность — закрытые состояния.
function taskBusy(task) {
  return task.reports.some(report => !['done', 'failed'].includes(String(report.work_state || '')));
}

// Освобождение общего слота после закрытия задачи итерации. Слот общий с
// одиночной службой, поэтому освобождаем только свою задачу по task_key: чужая
// запись (single/batch) не должна пострадать.
async function releaseBatchLease(pool, workspace, batchId, taskKey, reason) {
  const lease = await readTaskLease(pool, workspace);
  if (!isLeaseActive(lease)) return false;
  if (String(lease.task_key || '') !== `batch:${batchId}:${taskKey}`) return false;
  const released = await releaseTask(pool, workspace, lease.fencing_token, String(reason || '').slice(0, 300));
  return released.updated;
}

// Отмена итерации в окне: если слот принадлежит её задаче, возвращаем его.
async function releaseCancelledBatchLease(pool, workspace, batchId, reason) {
  const lease = await readTaskLease(pool, workspace);
  if (!isLeaseActive(lease)) return false;
  if (!String(lease.task_key || '').startsWith(`batch:${batchId}:`)) return false;
  const released = await releaseTask(pool, workspace, lease.fencing_token, String(reason || '').slice(0, 300));
  return released.updated;
}

// Интегратор: вливает ветки готовых задач итерации по одной в целевую ветку.
// После каждого влития — проверки; красные или конфликт откатывают только эту
// задачу, остальные продолжают вливаться. Пробный прогон git не трогает и
// возвращает число задач, готовых к вливанию, в поле merged.
export async function integrateBatch(pool, workspace, batchId, {repo = null, run: runStep = null, dry = false} = {}) {
  const batch = await readBatch(pool, workspace, batchId);
  if (batch.status === 'cancelled') {
    log(`итерация ${batchId}: отменена, вливать нечего`);
    return {merged: 0, failed: 0, skipped: 0};
  }
  const tasks = await planTasks(pool, workspace, batchId);
  const ready = tasks.filter(taskReady);
  // Пауза службы (Task 4) сюда намеренно не проверяется: уже сделанную работу
  // нужно довести до конца — брошенная на полу ветка задачи хуже, чем влитая.
  // Новые задачи при этом не запускаются (dispatchBatch/sliceBatch закрыты).
  const skipped = tasks.length - ready.length;
  if (dry) {
    log(`[dry] итерация ${batchId}: к вливанию ${ready.length}, пропущено ${skipped}`);
    for (const task of ready) log(`[dry]   ветка bug/${batch.number}/${task.key}`);
    return {merged: ready.length, failed: 0, skipped};
  }
  const dir = repo || BUG_REPO;
  // Один шаг: git или проверка. Заглушка в тестах и настоящий запуск отвечают
  // одинаково — {ok, reason}, — поэтому сбой шага не вылетает наружу.
  const step = async (command, args) => {
    if (runStep) {
      const result = await runStep(command, args, {cwd: dir});
      if (result && result.ok === false) return {ok: false, reason: firstLine(result.reason || result.stderr || '')};
      return {ok: true};
    }
    try {
      await run(command, args, {cwd: dir});
      return {ok: true};
    } catch (error) {
      return {ok: false, reason: firstLine(error)};
    }
  };
  // Вливаем только в целевую ветку: на чужой ветке merge ушёл бы не туда, а
  // откат потом было бы не к чему применить.
  const checkout = await step('git', ['checkout', INTEGRATE_BRANCH]);
  if (!checkout.ok) throw new Error(`рабочая копия ${dir} не встала на ${INTEGRATE_BRANCH}: ${checkout.reason}`);
  const merged = [];
  const failed = [];
  for (const task of ready) {
    const branch = `bug/${batch.number}/${task.key}`;
    let reason = '';
    const merge = await step('git', ['merge', '--no-ff', branch]);
    if (!merge.ok) {
      reason = merge.reason || 'конфликт';
    } else {
      for (const [command, args] of INTEGRATE_CHECKS) {
        const check = await step(command, args);
        if (!check.ok) {
          reason = check.reason || 'проверки красные';
          break;
        }
      }
    }
    if (!reason) {
      merged.push(task.key);
      await releaseBatchLease(pool, workspace, batchId, task.key, 'влито').catch(() => {});
      log(`итерация ${batchId}, задача ${task.key}: влита`);
      continue;
    }
    // Откат: в целевой ветке не должно остаться половины чужой правки.
    await step('git', ['merge', '--abort']);
    failed.push(task.key);
    await releaseBatchLease(pool, workspace, batchId, task.key, `не влилась: ${reason}`).catch(() => {});
    await pool.query(
      `UPDATE bug_reports SET work_state='failed', work_note=$3, updated_at=now()
        WHERE workspace_id=$1 AND report_id=ANY($2::text[])`,
      [workspace, task.reportIds, `не влилась: ${reason}`.slice(0, 300)],
    );
    log(`итерация ${batchId}, задача ${task.key}: не влилась — ${reason}`);
  }
  // Итерация закрывается, когда ни одна задача не осталась в работе или в
  // очереди. Сбой вливания — тоже закрытая задача: её разбирают отдельно.
  const busy = tasks.filter(task => !merged.includes(task.key) && !failed.includes(task.key) && taskBusy(task));
  const note = failed.length ? `не влились: ${failed.join(', ')}` : '';
  await pool.query(
    `UPDATE bug_batches
        SET status=CASE WHEN $3::boolean THEN 'done' ELSE status END,
            finished_at=CASE WHEN $3::boolean THEN now() ELSE finished_at END,
            note=CASE WHEN $4::text = '' THEN note ELSE COALESCE(note,'') || E'\n' || $4::text END
      WHERE workspace_id=$1 AND batch_id=$2`,
    [workspace, batchId, busy.length === 0, note],
  );
  log(`итог вливания итерации ${batchId}: влито ${merged.length}, сбой ${failed.length}, пропущено ${skipped}`);
  // Обновление готово: хотя бы одна задача влилась — владельцу нужен выпуск.
  // Считаем исправленные жалобы по влитым задачам, а не по всей итерации:
  // упавшая задача в выпуск не входит.
  if (merged.length) {
    const fixed = tasks
      .filter(task => merged.includes(task.key))
      .reduce((sum, task) => sum + task.reportIds.length, 0);
    const lead = tasks.find(task => merged.includes(task.key));
    const first = lead && lead.reports[0];
    try {
      // Жалоба №14: в уведомлении о готовности обязательно версия — иначе
      // непонятно, что именно ждёт подтверждения.
      const version = readRelease().version || '';
      const label = version ? `Версия ${version}` : 'Обновление';
      const queued = await queueBugPush(pool, {
        eventKey: `batch:${batchId}`,
        title: `${label} готова к выпуску`,
        body: `Итерация №${batch.number}: исправлено жалоб ${fixed}. ${label} ждёт вашего подтверждения.`,
        workspaceId: workspace,
      });
      if (queued.queued && first) {
        await recordBugEvent(pool, {
          workspaceId: workspace,
          reportId: first.report_id,
          reportNumber: first.number,
          reportTitle: String(first.message || '').slice(0, 60),
          kind: 'release_ready',
          title: `Итерация №${batch.number}: обновление готово к выпуску`,
          detail: `исправлено жалоб: ${fixed}`,
        });
      }
    } catch (error) {
      // Уведомление не должно отменять уже сделанное вливание.
      log(`итерация ${batchId}: уведомление о готовности не поставлено (${firstLine(error)})`);
    }
  }
  return {merged: merged.length, failed: failed.length, skipped};
}

// Отмена итерации в окне отмены: жалобы возвращаются в накопитель (batch_id
// NULL), сама итерация закрывается как cancelled. Отменять можно только
// отрезанную итерацию: в работе и после вливания откат уже небезопасен.
export async function cancelBatch(pool, workspace, batchId, {reason = ''} = {}) {
  const batch = await readBatch(pool, workspace, batchId);
  if (batch.status !== 'cut') {
    throw Object.assign(
      new Error(`итерацию ${batchId} нельзя отменить: статус ${batch.status}`),
      {code: 'bug-batch-not-cancellable'},
    );
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const released = await client.query(
      `UPDATE bug_reports SET batch_id=NULL, updated_at=now()
        WHERE workspace_id=$1 AND batch_id=$2`,
      [workspace, batchId],
    );
    await client.query(
      `UPDATE bug_batches SET status='cancelled', finished_at=now(), note=$3
        WHERE workspace_id=$1 AND batch_id=$2`,
      [workspace, batchId, reason],
    );
    await client.query('COMMIT');
    await releaseCancelledBatchLease(pool, workspace, batchId, `итерация отменена: ${reason}`.slice(0, 300)).catch(() => {});
    return {released: Number(released.rowCount ?? released.rows?.length ?? 0)};
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// ───────────────────────── цикл пачек ─────────────────────────

// Один проход службы пачек: раз в минуту двигает итерации на шаг вперёд.
// Шаг 1 — запуск отрезанной итерации, у которой истекло окно отмены.
// Шаг 2 — добор освободившихся слотов в уже работающей итерации.
// Шаг 3 — вливание итерации, где все задачи уже закрыты (готово или сбой).
//
// Почему по одной итерации за проход: агенты дорогие — каждый запуск это
// отдельная сессия модели и отдельные деньги, а проход идёт раз в минуту.
// Вся очередь, поднятая сразу, съела бы потолок сессий и бюджет, а ошибка
// одной итерации остановила бы остальные. По одной за проход очередь идёт
// ровно и предсказуемо: следующий проход через минуту поднимет следующую.
//
// dry — только посчитать и показать намерение: на живой базе так проверяется
// выборка без единой записи. Поэтому в dry поля dispatched/replenished/
// integrated несут не факт, а то, что было бы сделано.
export async function runCycle(pool, workspace, {
  now = new Date(),
  dry = false,
  dispatch = dispatchBatch,
  integrate = integrateBatch,
  cap = AGENT_CAP,
} = {}) {
  const result = {dispatched: null, replenished: null, integrated: null};
  // Глобальный слот общий с одиночной службой: даже если в окружении задан
  // больший потолок, серверный путь берёт не больше одной задачи.
  const limit = normalizeTaskCap(cap);
  // Сверка слота после перезапуска: он мог остаться claimed/running от упавшего
  // процесса. Разбираем только batch-задачи — одиночные ведёт их служба.
  // Занятый или неизвестный слот не освобождаем и новую сессию не поднимаем.
  if (!dry) {
    try {
      const reconciled = await reconcileTask(pool, workspace, {readState: sessionState, kinds: ['batch']});
      if (reconciled.active && reconciled.state !== 'running') {
        log(`цикл: слот задачи в состоянии ${reconciled.state}`
          + (reconciled.reason ? ` — ${reconciled.reason}` : ''));
      }
    } catch (error) {
      // Сбой сверки не должен останавливать вливание уже готовых задач.
      log(`цикл: сверка слота пропущена — ${firstLine(error)}`);
    }
  }

  // Шаг 1: запуск. В выборку идут только отрезанные итерации (status='cut'),
  // у которых окно отмены истекло или его нет вовсе — у чисто критичной пачки
  // окна нет, она уходит сразу. Отменённая итерация в выборку не попадает.
  try {
    const {rows} = await pool.query(
      `SELECT batch_id FROM bug_batches
        WHERE workspace_id=$1 AND status='cut'
          AND (cancel_until IS NULL OR cancel_until <= $2)
        ORDER BY sliced_at, batch_id
        LIMIT 1`,
      [workspace, now],
    );
    const batchId = rows[0]?.batch_id || null;
    if (batchId && dry) {
      log(`[dry] цикл: запустилась бы итерация ${batchId}`);
      result.dispatched = batchId;
    } else if (batchId) {
      const started = await dispatch(pool, workspace, batchId, {cap: limit});
      // Итерацию считаем запущенной, только если агент действительно поднялся:
      // нулевой запуск (успели отменить, все задачи упали) оставляет её на
      // следующий проход.
      if (Number(started?.started) > 0) result.dispatched = batchId;
      else log(`цикл: итерация ${batchId} не запустилась, остаётся на следующий проход`);
    }
  } catch (error) {
    // Сбой шага не роняет проход: вливание следующей итерации важнее.
    log(`цикл: шаг запуска пропущен — ${firstLine(error)}`);
  }

  // Шаг 2: добор слотов. В работающей итерации часть задач могла ждать запуска
  // из-за потолка агентов, а часть — уже закончиться. Освободившиеся места
  // нужно занять, иначе очередь итерации стояла бы до самого её конца.
  // Свободные места = потолок минус задачи в работе (считаем по задачам, а не
  // по жалобам: одна задача — одна сессия, даже если в ней несколько жалоб).
  // Сколько именно взять, решает сам диспетчер — он видит задачи и аренду
  // файлов; здесь только находим подходящую итерацию, не больше одной за проход.
  try {
    const {rows} = await pool.query(
      `SELECT b.batch_id
         FROM bug_batches b
        WHERE b.workspace_id=$1 AND b.status='running'
          AND EXISTS (SELECT 1 FROM bug_reports r
                       WHERE r.workspace_id=b.workspace_id AND r.batch_id=b.batch_id
                         AND r.archived_at IS NULL
                         AND COALESCE(r.work_state,'idle') NOT IN ('running','done','failed')
                         AND r.status NOT IN ('ready','released'))
          AND (SELECT count(DISTINCT COALESCE(NULLIF(btrim(r.group_id),''), r.report_id))
                 FROM bug_reports r
                WHERE r.workspace_id=b.workspace_id AND r.batch_id=b.batch_id
                  AND r.archived_at IS NULL AND r.work_state='running') < $2
        ORDER BY b.sliced_at, b.batch_id
        LIMIT 1`,
      [workspace, limit],
    );
    const batchId = rows[0]?.batch_id || null;
    if (batchId && dry) {
      log(`[dry] цикл: добрал бы слоты итерации ${batchId}`);
      result.replenished = batchId;
    } else if (batchId) {
      const started = await dispatch(pool, workspace, batchId, {cap: limit});
      // Как и на шаге запуска: нулевой добор не считается — итерация остаётся
      // на следующий проход (например, все задачи уже упали или заняты файлами).
      if (Number(started?.started) > 0) result.replenished = batchId;
      else log(`цикл: итерация ${batchId} слотов не добрала, остаётся на следующий проход`);
    }
  } catch (error) {
    log(`цикл: шаг добора слотов пропущен — ${firstLine(error)}`);
  }

  // Шаг 3: вливание. Итерация в работе, но ни одной жалобы в работе нет —
  // все либо готовы (work_state='done'), либо со сбоем. Тогда ветки готовых
  // задач можно вливать. Итерация без жалоб не вливается: вливать нечего.
  try {
    const {rows} = await pool.query(
      `SELECT b.batch_id
         FROM bug_batches b
        WHERE b.workspace_id=$1 AND b.status='running'
          AND EXISTS (SELECT 1 FROM bug_reports r
                       WHERE r.workspace_id=b.workspace_id AND r.batch_id=b.batch_id
                         AND r.archived_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM bug_reports r
                           WHERE r.workspace_id=b.workspace_id AND r.batch_id=b.batch_id
                             AND r.archived_at IS NULL
                             AND COALESCE(r.work_state,'') NOT IN ('done','failed')
                             AND r.status NOT IN ('ready','released'))
        ORDER BY b.sliced_at, b.batch_id
        LIMIT 1`,
      [workspace],
    );
    const batchId = rows[0]?.batch_id || null;
    if (batchId && dry) {
      log(`[dry] цикл: влилась бы итерация ${batchId}`);
      result.integrated = batchId;
    } else if (batchId) {
      await integrate(pool, workspace, batchId);
      result.integrated = batchId;
    }
  } catch (error) {
    log(`цикл: шаг вливания пропущен — ${firstLine(error)}`);
  }

  return result;
}

async function main() {
  const args = process.argv.slice(2);
  const dry = args.includes('--dry');
  // Цикл: `--cycle [--dry]` — один проход службы пачек (таймер раз в минуту).
  if (args.includes('--cycle')) {
    const conn = await readConnection();
    const {Pool} = await loadPg();
    const pool = new Pool({host: conn.host, port: conn.port, database: conn.database, user: conn.user, password: conn.password, max: 3});
    try {
      const result = await runCycle(pool, conn.workspace, {dry});
      if (dry) {
        log(`цикл (пробный): ${result.dispatched ? `запустилась бы итерация ${result.dispatched}` : 'запускать нечего'}; `
          + `${result.replenished ? `добрались бы слоты итерации ${result.replenished}` : 'добирать нечего'}; `
          + `${result.integrated ? `влилась бы итерация ${result.integrated}` : 'вливать нечего'}`);
      } else {
        if (result.dispatched) log(`цикл: запущена итерация ${result.dispatched}`);
        if (result.replenished) log(`цикл: добраны слоты итерации ${result.replenished}`);
        if (result.integrated) log(`цикл: влита итерация ${result.integrated}`);
        if (!result.dispatched && !result.replenished && !result.integrated) log('цикл: нечего делать');
      }
    } finally {
      await pool.end().catch(() => {});
    }
    return;
  }
  // Диспетчер: `--dispatch <batchId> [--dry]` — запустить агентов итерации.
  const at = args.indexOf('--dispatch');
  if (at >= 0) {
    const batchId = args[at + 1];
    if (!batchId || batchId.startsWith('--')) {
      log('использование: node tools/bug-batch.mjs --dispatch <batchId> [--dry]');
      return;
    }
    const conn = await readConnection();
    const {Pool} = await loadPg();
    const pool = new Pool({host: conn.host, port: conn.port, database: conn.database, user: conn.user, password: conn.password, max: 3});
    try {
      const result = await dispatchBatch(pool, conn.workspace, batchId, {dry});
      if (dry) log(`план итерации ${batchId}: задач ${result.planned}, в работу ${result.leased}, в очередь ${result.queued}`);
      else log(`итог итерации ${batchId}: запущено ${result.started}, сбой ${result.failed}, в очереди ${result.queued}`);
    } finally {
      await pool.end().catch(() => {});
    }
    return;
  }
  // Интегратор: `--integrate <batchId> [--dry]` — влить ветки готовых задач.
  const integrateAt = args.indexOf('--integrate');
  if (integrateAt >= 0) {
    const batchId = args[integrateAt + 1];
    if (!batchId || batchId.startsWith('--')) {
      log('использование: node tools/bug-batch.mjs --integrate <batchId> [--dry]');
      return;
    }
    const conn = await readConnection();
    const {Pool} = await loadPg();
    const pool = new Pool({host: conn.host, port: conn.port, database: conn.database, user: conn.user, password: conn.password, max: 3});
    try {
      const result = await integrateBatch(pool, conn.workspace, batchId, {dry});
      if (dry) log(`план вливания итерации ${batchId}: готово ${result.merged}, пропущено ${result.skipped}`);
      else log(`итог вливания итерации ${batchId}: влито ${result.merged}, сбой ${result.failed}, пропущено ${result.skipped}`);
    } finally {
      await pool.end().catch(() => {});
    }
    return;
  }
  // Отмена в окне: `--cancel <batchId> [--reason "..."]`.
  const cancelAt = args.indexOf('--cancel');
  if (cancelAt >= 0) {
    const batchId = args[cancelAt + 1];
    if (!batchId || batchId.startsWith('--')) {
      log('использование: node tools/bug-batch.mjs --cancel <batchId> [--reason "..."]');
      return;
    }
    const reasonAt = args.indexOf('--reason');
    const reason = reasonAt >= 0 ? String(args[reasonAt + 1] || '') : '';
    const conn = await readConnection();
    const {Pool} = await loadPg();
    const pool = new Pool({host: conn.host, port: conn.port, database: conn.database, user: conn.user, password: conn.password, max: 3});
    try {
      const result = await cancelBatch(pool, conn.workspace, batchId, {reason});
      log(`итог отмены итерации ${batchId}: жалоб возвращено ${result.released}`);
    } finally {
      await pool.end().catch(() => {});
    }
    return;
  }
  if (!args.includes('--slice')) {
    log('использование: node tools/bug-batch.mjs --slice | --cycle [--dry] | --dispatch <batchId> [--dry] | --integrate <batchId> [--dry] | --cancel <batchId> [--reason "..."]');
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
