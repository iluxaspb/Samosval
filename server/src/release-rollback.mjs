// Заявка на откат тестовой версии (жалоба №50, решение владельца 04.12.2026).
//
// Кнопка «Прошлые версии» в админке выбирает версию и подтверждает откат.
// Сервер только записывает заявку: канал публикуется с хоста, а сервер API
// живёт в контейнере и до git-копии канала не достаёт. Саму работу выполняет
// служба на хосте (tools/rollback-release.mjs) по тому же таймеру, что и пачки
// жалоб, — без нейросети и без ручных команд.
//
// Права: как у запуска пачки и паузы службы — только активный администратор.

import {fail} from './tabel-access.mjs';

const WS = process.env.WORKSPACE_ID || 'main_workspace';
// Версия — «1.17.66», сборка — 16 шестнадцатеричных знаков. Другие значения
// не ищем в истории канала: иначе откат стал бы способом выполнить что угодно
// от имени службы.
const VERSION_RE = /^\d{1,3}(?:\.\d{1,3}){1,3}$/;
const BUILD_RE = /^[a-f0-9]{16}$/;

const profile = async (client, uid, lock = '') =>
  (await client.query('SELECT uid,role,status,profile FROM app_users WHERE uid=$1 ' + lock, [uid])).rows[0];
const active = row => row?.status === 'active' && !row?.profile?.deleted;

async function requireAdmin(client, uid) {
  const actor = await profile(client, uid);
  if (!active(actor) || actor.role !== 'admin') throw fail('forbidden', 403);
  return actor;
}

// Тело запроса: версия (и сборка, если клиент её знает — обычно нет).
// Всё остальное отбрасываем — кнопка не должна уметь менять что-то ещё.
export function normalizeRollbackRequest(body) {
  const source = body && typeof body === 'object' ? body : {};
  const version = typeof source.version === 'string' ? source.version.trim() : '';
  const build = typeof source.build === 'string' ? source.build.trim().toLowerCase() : '';
  if (!VERSION_RE.test(version) || (build && !BUILD_RE.test(build))) throw fail('invalid-rollback-target', 400);
  return {version, build};
}

// Строка базы → договор для админки. Время — миллисекундами, как у жалоб.
export function rollbackPayload(row) {
  if (!row) return null;
  const time = value => (value ? new Date(value).getTime() : null);
  return {
    requestId: row.request_id,
    status: row.status,
    version: row.target_version,
    build: row.target_build,
    note: row.note || null,
    requestedBy: row.requested_by || null,
    createdAt: time(row.created_at),
    startedAt: time(row.started_at),
    finishedAt: time(row.finished_at),
  };
}

async function readActive(pool, workspace) {
  try {
    const {rows} = await pool.query(
      `SELECT * FROM release_rollbacks WHERE workspace_id=$1 AND status IN ('queued','running')
        ORDER BY created_at DESC LIMIT 1`,
      [workspace],
    );
    return rows[0] || null;
  } catch (error) {
    if (error?.code === '42P01') return null;
    throw error;
  }
}

async function readLast(pool, workspace) {
  try {
    const {rows} = await pool.query(
      `SELECT * FROM release_rollbacks WHERE workspace_id=$1
        ORDER BY created_at DESC LIMIT 1`,
      [workspace],
    );
    return rows[0] || null;
  } catch (error) {
    if (error?.code === '42P01') return null;
    throw error;
  }
}

// Состояние для кнопки: идёт ли откат и чем кончился прошлый.
export async function readReleaseRollback(pool, uid) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await requireAdmin(client, uid);
    const activeRow = await readActive(client, WS);
    const lastRow = activeRow ? null : await readLast(client, WS);
    await client.query('COMMIT');
    return {active: rollbackPayload(activeRow), last: rollbackPayload(lastRow)};
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// Создать заявку. Пока один откат не закрыт, второй не ставится: два
// одновременных отката канала недопустимы.
export async function requestReleaseRollback(pool, uid, input = {}) {
  const {version, build} = normalizeRollbackRequest(input);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await requireAdmin(client, uid);
    const existing = await readActive(client, WS);
    if (existing) {
      await client.query('COMMIT');
      return {already: true, request: rollbackPayload(existing)};
    }
    const requestId = 'rbk_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const {rows} = await client.query(
      `INSERT INTO release_rollbacks(request_id, workspace_id, requested_by, target_version, target_build, status)
       VALUES ($1,$2,$3,$4,$5,'queued') RETURNING *`,
      [requestId, WS, uid, version, build],
    );
    await client.query('COMMIT');
    return {already: false, request: rollbackPayload(rows[0])};
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error?.code === '42P01') throw fail('rollback-unavailable', 503);
    if (error?.code === '23505') {
      const existing = await readActive(pool, WS);
      if (existing) return {already: true, request: rollbackPayload(existing)};
    }
    throw error;
  } finally {
    client.release();
  }
}

// Снять можно только ждущую заявку: начатый откат уже правит канал.
export async function cancelReleaseRollback(pool, uid) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await requireAdmin(client, uid);
    const existing = await readActive(client, WS);
    if (!existing) throw fail('no-active-rollback', 409);
    if (existing.status !== 'queued') throw fail('rollback-running', 409);
    const {rows} = await client.query(
      `UPDATE release_rollbacks SET status='cancelled', note='снята владельцем', finished_at=now()
        WHERE workspace_id=$1 AND request_id=$2 AND status='queued' RETURNING *`,
      [WS, existing.request_id],
    );
    await client.query('COMMIT');
    return {cancelled: true, request: rollbackPayload(rows[0])};
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
