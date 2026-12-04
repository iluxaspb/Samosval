// Единая пауза службы жалоб (Task 4 плана
// docs/superpowers/plans/2026-12-04-bug-dashboard-nightwork.md).
//
// Одна durable-строка на workspace в таблице bug_service_state (миграция 054).
// Её читают и сервер (приём жалобы), и все службы на хосте: разбор, работа,
// пачки, план. Остановить четыре таймера по отдельности нельзя — они живут в
// разных процессах, поэтому пауза обязана быть общим состоянием в базе.
//
// Строки может не быть: это «служба работает» (паузу ни разу не включали).
// Нет и самой таблицы (миграция ещё не применена) — тоже «работает»: иначе
// невыполненная миграция молча остановила бы приём жалоб. Для админской
// записи отсутствие таблицы, наоборот, ошибка с понятным текстом.
//
// Почему advisory lock, а не row lock: строки может не быть вовсе, и тогда
// блокировать нечего — пауза успела бы вставиться между чтением и записью
// жалобы. Пара `pg_advisory_xact_lock_shared` (приём) / `pg_advisory_xact_lock`
// (переключение) даёт линейный порядок: жалоба либо принимается целиком до
// паузы, либо получает 503 и не оставляет ни квитанции, ни строки.

export const BUG_SERVICE_PAUSED = 'bug-service-paused';

const EMPTY_STATE = Object.freeze({paused: false, pausedAt: null, pausedBy: null, note: null});

function explainMissingTable(error) {
  if (error?.code !== '42P01') return error;
  return Object.assign(
    new Error('нет таблицы bug_service_state: примените миграцию server/sql/054_bug_service_state.sql'),
    {code: error.code, cause: error},
  );
}

const lockKey = workspace => `bug-service:${workspace}`;

// Exclusive-lock на время транзакции: переключение паузы не пересекается ни с
// другим переключением, ни с приёмом жалобы (он берёт shared-lock).
export async function lockBugServiceWrite(client, workspace) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [lockKey(workspace)]);
}

// Строка базы → договор состояния. Время отдаём миллисекундами, как у жалоб:
// клиенту не нужно разбирать строки и часовые пояса.
export function normalizeBugServiceState(row) {
  if (!row) return {...EMPTY_STATE};
  const at = row.paused_at ? new Date(row.paused_at).getTime() : null;
  return {
    paused: row.paused === true,
    pausedAt: Number.isFinite(at) ? at : null,
    pausedBy: row.paused_by || null,
    note: row.note || null,
  };
}

// Чтение состояния вне транзакции (службы на хосте). Нет таблицы — «работает»:
// служба не должна вставать из-за отставшей миграции, ведь пауза тогда и не
// могла быть включена.
export async function readBugServiceState(pool, workspace) {
  try {
    const {rows} = await pool.query(
      'SELECT paused, paused_at, paused_by, note FROM bug_service_state WHERE workspace_id=$1',
      [workspace],
    );
    return normalizeBugServiceState(rows[0]);
  } catch (error) {
    if (error?.code === '42P01') return {...EMPTY_STATE};
    throw error;
  }
}

// Чтение внутри уже открытой транзакции приёма жалобы. Shared-lock совместим с
// другими приёмами и ждёт переключения паузы; savepoint нужен, чтобы
// отсутствующая таблица не оборвала транзакцию приёма (см. шапку файла).
export async function readBugServiceStateLocked(client, workspace) {
  await client.query('SELECT pg_advisory_xact_lock_shared(hashtext($1))', [lockKey(workspace)]);
  await client.query('SAVEPOINT bug_service_state');
  try {
    const {rows} = await client.query(
      'SELECT paused, paused_at, paused_by, note FROM bug_service_state WHERE workspace_id=$1',
      [workspace],
    );
    await client.query('RELEASE SAVEPOINT bug_service_state');
    return normalizeBugServiceState(rows[0]);
  } catch (error) {
    if (error?.code !== '42P01') throw error;
    await client.query('ROLLBACK TO SAVEPOINT bug_service_state');
    return {...EMPTY_STATE};
  }
}

// Запись состояния внутри уже открытой транзакции: upsert одной строки.
// При включении паузы фиксируется время и автор, при снятии — время и причина
// очищаются (в админке не должно остаться «на паузе» без самой паузы).
export async function writeBugServiceState(client, workspace, {paused, by = null, note = null, at = new Date()} = {}) {
  const on = paused === true;
  try {
    const {rows} = await client.query(
      `INSERT INTO bug_service_state(workspace_id, paused, paused_at, paused_by, note, updated_at)
       VALUES ($1,$2,$3,$4,$5,now())
       ON CONFLICT (workspace_id) DO UPDATE
          SET paused=EXCLUDED.paused, paused_at=EXCLUDED.paused_at,
              paused_by=EXCLUDED.paused_by, note=EXCLUDED.note, updated_at=now()
       RETURNING paused, paused_at, paused_by, note`,
      [workspace, on, on ? at : null, by || null, on ? (note || null) : null],
    );
    return normalizeBugServiceState(rows[0]);
  } catch (error) {
    throw explainMissingTable(error);
  }
}

// Переключение паузы с собственной транзакцией: exclusive-lock сериализует
// два одновременных нажатия (и не даёт приёму проскочить между ними).
export async function setBugServicePaused(pool, workspace, options = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockBugServiceWrite(client, workspace);
    const state = await writeBugServiceState(client, workspace, options);
    await client.query('COMMIT');
    return state;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw explainMissingTable(error);
  } finally {
    client.release();
  }
}

export async function isBugServicePaused(pool, workspace) {
  return (await readBugServiceState(pool, workspace)).paused === true;
}
