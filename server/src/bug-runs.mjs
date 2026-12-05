// Ручной запуск пачки готовых жалоб (решение владельца 04.12.2026).
//
// Кнопка в админке пишет заявку в bug_runs (миграция 056). Служба на хосте
// tools/bug-pack.mjs читает заявку, поднимает ОДНУ сессию OpenCode на всю
// пачку и записывает итог. Сервер API живёт в контейнере и до OpenCode не
// достаёт, поэтому здесь только заявка и её видимое состояние.
//
// Права: читать и создавать заявку может только владелец (role='admin'), как
// паузу службы и список жалоб. Проверка живёт в этом модуле, а не в маршруте,
// чтобы не разъехаться между вызовами.

import {fail} from './tabel-access.mjs';
import {BUG_SERVICE_PAUSED, readBugServiceState} from './bug-service-state.mjs';

const WS = process.env.WORKSPACE_ID || 'main_workspace';
// Что считается готовым к работе: разобранная жалоба, не в пачке, не в
// карантине и не пожелание плана. Тот же отбор делает служба на хосте —
// состав фиксируется в report_ids при создании заявки.
const READY_SQL = `
  SELECT report_id FROM bug_reports
   WHERE workspace_id=$1 AND status='checked' AND archived_at IS NULL
     AND batch_id IS NULL AND quarantined_at IS NULL AND kind<>'plan'
   ORDER BY created_at, report_id`;

const profile = async (client, uid, lock = '') =>
  (await client.query('SELECT uid,role,status,profile FROM app_users WHERE uid=$1 ' + lock, [uid])).rows[0];
const active = row => row?.status === 'active' && !row?.profile?.deleted;

// Строка базы → договор для админки. Время — миллисекундами, как у жалоб.
export function runPayload(row) {
  if (!row) return null;
  const time = value => (value ? new Date(value).getTime() : null);
  return {
    runId: row.run_id,
    status: row.status,
    release: row.release_after === true,
    count: Array.isArray(row.report_ids) ? row.report_ids.length : 0,
    requestedBy: row.requested_by || null,
    sessionId: row.session_id || null,
    note: row.note || null,
    createdAt: time(row.created_at),
    startedAt: time(row.started_at),
    finishedAt: time(row.finished_at),
  };
}

// Идущая работа и следующая в очереди — разные заявки (жалоба №48,
// 04.12.2026). Идущая всегда важнее: очередь не должна подменять её.
// Нет таблицы — активной заявки нет: отставшая миграция не должна ронять
// раздел жалоб.
export async function readRunningRun(pool, workspace = WS) {
  try {
    const {rows} = await pool.query(
      `SELECT * FROM bug_runs WHERE workspace_id=$1 AND status='running'
        ORDER BY created_at DESC LIMIT 1`,
      [workspace],
    );
    return rows[0] || null;
  } catch (error) {
    if (error?.code === '42P01') return null;
    throw error;
  }
}

export async function readQueuedRun(pool, workspace = WS) {
  try {
    const {rows} = await pool.query(
      `SELECT * FROM bug_runs WHERE workspace_id=$1 AND status='queued'
        ORDER BY created_at DESC LIMIT 1`,
      [workspace],
    );
    return rows[0] || null;
  } catch (error) {
    if (error?.code === '42P01') return null;
    throw error;
  }
}

// Активная заявка: сначала идущая, иначе ждущая запуска. Так её видят
// отмена и старые вызовы, которым не важно, кто именно активен.
export async function readActiveRun(pool, workspace = WS) {
  return (await readRunningRun(pool, workspace)) || (await readQueuedRun(pool, workspace));
}

// Последняя закрытая заявка: админке полезно видеть, чем кончился прошлый
// запуск, даже когда активной заявки уже нет.
export async function readLastRun(pool, workspace = WS) {
  try {
    const {rows} = await pool.query(
      `SELECT * FROM bug_runs WHERE workspace_id=$1
        ORDER BY created_at DESC LIMIT 1`,
      [workspace],
    );
    return rows[0] || null;
  } catch (error) {
    if (error?.code === '42P01') return null;
    throw error;
  }
}

async function requireAdmin(client, uid, lock = 'FOR SHARE') {
  const actor = await profile(client, uid, lock);
  if (!active(actor) || actor.role !== 'admin') throw fail('forbidden', 403);
  return actor;
}

// Состояние для кнопки: сколько готово и что происходит сейчас.
export async function readBugRun(pool, uid) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    // Чтение идёт в read-only транзакции, а FOR SHARE там запрещён: блокировка
    // строки не нужна — права не меняются за время одного запроса.
    await requireAdmin(client, uid, '');
    const ready = (await client.query(READY_SQL, [WS])).rows.length;
    const runningRow = await readRunningRun(client, WS);
    // Пока пачка работает, очередь — отдельная строка: админка показывает и
    // «работает», и «следующая в очереди».
    const queuedRow = await readQueuedRun(client, WS);
    const lastRow = runningRow || queuedRow ? null : await readLastRun(client, WS);
    const service = await readBugServiceState(client, WS);
    await client.query('COMMIT');
    return {
      ready,
      paused: service.paused === true,
      active: runPayload(runningRow || queuedRow),
      next: runningRow ? runPayload(queuedRow) : null,
      last: runPayload(lastRow),
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// Создать заявку. Пока пачка работает, вторая заявка становится следующей в
// очереди (жалоба №48, 04.12.2026): она начнётся сама, как только текущая
// закончится. Повторное нажатие, пока заявка уже стоит, не плодит третью:
// возвращаем существующую с already=true.
//
// Выпуск берётся из постоянной настройки службы (жалоба №75, 06.12.2026), а не
// из тела запроса: галочка в блоке запуска жила в памяти браузера и включалась
// навсегда. Тело запроса кнопка больше не присылает.
export async function requestBugRun(pool, uid) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await requireAdmin(client, uid);
    // Пауза службы — тот же код, что у приёма жалобы и кнопок работы: владелец
    // нажал Stop, значит новая сессия не поднимается.
    const service = await readBugServiceState(client, WS);
    if (service.paused) throw fail(BUG_SERVICE_PAUSED, 409);
    // Настройка читается в той же транзакции, что и создание заявки: включили
    // галочку — эта и все следующие заявки выпускают сами.
    const release = service.autoRelease === true;
    const running = await readRunningRun(client, WS);
    const queued = await readQueuedRun(client, WS);
    if (queued) {
      await client.query('COMMIT');
      return {already: true, queued: Boolean(running), run: runPayload(queued), ready: null};
    }
    const readyRows = (await client.query(READY_SQL, [WS])).rows;
    if (!readyRows.length) throw fail('no-ready-reports', 409);
    const ids = readyRows.map(row => row.report_id);
    const runId = 'run_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const {rows} = await client.query(
      `INSERT INTO bug_runs(run_id, workspace_id, requested_by, release_after, status, report_ids, note)
       VALUES ($1,$2,$3,$4,'queued',$5::jsonb,$6) RETURNING *`,
      [runId, WS, uid, release, JSON.stringify(ids), running ? 'следующая пачка' : null],
    );
    await client.query('COMMIT');
    return {already: false, queued: Boolean(running), run: runPayload(rows[0]), ready: ids.length};
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error?.code === '42P01') {
      throw fail('bug-runs-unavailable', 503);
    }
    // Гонка двух нажатий: уникальный индекс не дал вставить вторую заявку.
    if (error?.code === '23505') {
      const queued = await readQueuedRun(pool, WS);
      if (queued) return {already: true, queued: true, run: runPayload(queued), ready: null};
    }
    throw error;
  } finally {
    client.release();
  }
}

// Снять можно только ждущую заявку: идущую работу останавливает пауза службы,
// а не удаление заявки (сессия уже правит файлы). Если в очереди ничего нет,
// снимать нечего — даже когда идёт работа.
export async function cancelBugRun(pool, uid) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await requireAdmin(client, uid);
    const existing = await readQueuedRun(client, WS);
    if (!existing) throw fail('no-active-run', 409);
    const {rows} = await client.query(
      `UPDATE bug_runs SET status='cancelled', note='снята владельцем', finished_at=now()
        WHERE workspace_id=$1 AND run_id=$2 AND status='queued' RETURNING *`,
      [WS, existing.run_id],
    );
    await client.query('COMMIT');
    return {cancelled: true, run: runPayload(rows[0])};
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
