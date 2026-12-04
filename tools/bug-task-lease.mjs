// Общий координатор активной задачи служб жалоб (Task 3 плана
// docs/superpowers/plans/2026-12-04-bug-dashboard-nightwork.md).
//
// Зачем: одиночная служба (tools/bug-work.mjs) и диспетчер пачек
// (tools/bug-batch.mjs) — разные процессы. Их локальные проверки «нет ли уже
// running-задачи» не дают взаимного исключения: оба могут одновременно увидеть
// пустой слот и поднять две сессии агента в одной рабочей копии.
//
// Что делает: одна durable-строка состояния на workspace в PostgreSQL. Claim
// идёт в транзакции с row lock; только победитель получает слот. Все переходы
// проверяют fencing token, поэтому устаревший владелец (долгая пауза, обрыв
// соединения) не перезапишет более новое состояние и не освободит чужой слот.
//
// Почему не advisory lock на всё время задачи: session-level lock снимается при
// обрыве соединения, хотя сессия агента может продолжать менять файлы. Durable
// строка с fencing token переживает перезапуск службы и даёт видимую причину
// блокировки.
//
// Состояния:
//   free / closed        — слот свободен (closed хранит причину прошлого закрытия);
//   claimed              — слот занят, сессия ещё не подтверждена;
//   running              — сессия создана и работает;
//   integration_pending  — сессия завершилась, но результат/вливание не закрыты;
//   safe_blocked         — состояние неизвестно, нужен разбор; слот НЕ освобождён.
//
// Неизвестный terminal никогда не освобождает слот. Освобождение — только
// явным finish/release после подтверждённого завершения и закрытия результата.

export const SERVER_TASK_CAP = 1;

const FREE_STATES = new Set(['free', 'closed']);
const ACTIVE_STATES = new Set(['claimed', 'running', 'integration_pending', 'safe_blocked']);
const ALL_STATES = new Set([...FREE_STATES, ...ACTIVE_STATES]);

function firstLine(error) {
  const text = String(error?.stderr || error?.message || error || '').trim();
  return text.split('\n')[0].slice(0, 300);
}

// Таблицы нет — служба работать не может, но причина должна быть понятной:
// «примените миграцию 053», а не голый «relation does not exist».
function explainMissingTable(error) {
  if (error?.code !== '42P01') return error;
  return Object.assign(
    new Error('нет таблицы bug_task_lease: примените миграцию server/sql/053_bug_task_lease.sql'),
    {code: error.code, cause: error},
  );
}

// Переход состояния разрешён только из перечисленных состояний. Список
// подставляется литералами из закрытого набора (никаких внешних данных), чтобы
// SQL оставался простым, а поддельный пул в тестах — читаемым.
function stateList(states) {
  return [...states].map(state => `'${state}'`).join(',');
}

// Потолок активных задач на серверном пути — всегда 1, каким бы ни был аргумент.
// Значение <=0 или мусор трактуем как «по умолчанию 1», а не как «без предела».
export function normalizeTaskCap(cap = SERVER_TASK_CAP) {
  const value = Number(cap);
  if (!Number.isFinite(value) || value < 1) return SERVER_TASK_CAP;
  return Math.min(SERVER_TASK_CAP, Math.floor(value));
}

export function isLeaseActive(lease) {
  return Boolean(lease && ACTIVE_STATES.has(String(lease.state || 'free')));
}

// report_ids в PostgreSQL — jsonb, в тестах — обычный массив. Приводим к списку
// строк, чтобы одна задача пачки с несколькими жалобами распознавалась целиком.
export function leaseReportIds(lease) {
  const value = lease?.report_ids;
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

export function leaseCoversReport(lease, reportId) {
  return isLeaseActive(lease) && leaseReportIds(lease).includes(String(reportId));
}

export async function readTaskLease(pool, workspace) {
  try {
    const {rows} = await pool.query(
      `SELECT workspace_id, task_key, kind, report_ids, state, session_id, fencing_token, reason,
              claimed_at, heartbeat_at, updated_at
         FROM bug_task_lease WHERE workspace_id=$1`,
      [workspace],
    );
    return rows[0] || null;
  } catch (error) {
    throw explainMissingTable(error);
  }
}

// Атомарный claim: транзакция + SELECT ... FOR UPDATE на строке workspace.
// Если строки ещё нет, два конкурента вставляют её одновременно; уникальный
// первичный ключ (workspace_id) оставляет ровно одного победителя, второй
// получает пустой RETURNING и уходит в busy.
export async function claimTask(pool, workspace, {taskKey, kind, reportIds = []}, {cap = SERVER_TASK_CAP, now = new Date()} = {}) {
  const limit = normalizeTaskCap(cap);
  if (limit < 1) return {won: false, lease: null, reason: 'cap'};
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const {rows} = await client.query(
      `SELECT workspace_id, task_key, kind, report_ids, state, session_id, fencing_token, reason
         FROM bug_task_lease WHERE workspace_id=$1 FOR UPDATE`,
      [workspace],
    );
    const current = rows[0] || null;
    if (current && !FREE_STATES.has(String(current.state))) {
      await client.query('ROLLBACK');
      return {won: false, lease: current, reason: 'busy'};
    }
    const fencingToken = Number(current?.fencing_token || 0) + 1;
    let claimed = null;
    if (current) {
      const result = await client.query(
        `UPDATE bug_task_lease
            SET task_key=$2, kind=$3, report_ids=$4::jsonb, state='claimed', session_id=NULL,
                fencing_token=$5, reason=NULL, claimed_at=$6, heartbeat_at=$6, updated_at=$6
          WHERE workspace_id=$1 AND state IN ('free','closed')
          RETURNING *`,
        [workspace, taskKey, kind, JSON.stringify(reportIds), fencingToken, now],
      );
      claimed = result.rows[0] || null;
    } else {
      const result = await client.query(
        `INSERT INTO bug_task_lease(workspace_id, task_key, kind, report_ids, state, session_id,
                                    fencing_token, reason, claimed_at, heartbeat_at, updated_at)
         VALUES ($1,$2,$3,$4::jsonb,'claimed',NULL,$5,NULL,$6,$6,$6)
         ON CONFLICT (workspace_id) DO NOTHING
         RETURNING *`,
        [workspace, taskKey, kind, JSON.stringify(reportIds), fencingToken, now],
      );
      claimed = result.rows[0] || null;
    }
    if (!claimed) {
      await client.query('ROLLBACK');
      return {won: false, lease: null, reason: 'busy'};
    }
    await client.query('COMMIT');
    return {won: true, lease: claimed, fencingToken: Number(claimed.fencing_token)};
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw explainMissingTable(error);
  } finally {
    client.release();
  }
}

// Сохранить session ID сразу после создания сессии, до отправки задания: это
// сужает crash-window «сессия есть, а ссылки на неё нет».
export async function setTaskSession(pool, workspace, fencingToken, sessionId) {
  const token = Number(fencingToken);
  if (!Number.isFinite(token)) return {updated: false, stale: true, lease: null};
  const {rows} = await pool.query(
    `UPDATE bug_task_lease
        SET session_id=$3, state='running', heartbeat_at=now(), updated_at=now()
      WHERE workspace_id=$1 AND fencing_token=$2 AND state IN ('claimed','running')
      RETURNING *`,
    [workspace, token, sessionId],
  );
  const lease = rows[0] || null;
  return {updated: Boolean(lease), stale: !lease, lease};
}

// Любой переход состояния проверяет fencing token. Устаревший владелец получает
// updated:false и не может ни освободить, ни перезаписать чужой слот.
//
// from — из каких состояний переход допустим. Без него разрешены все активные
// состояния (обычное закрытие задачи). Для перехода «в интеграцию» список уже:
// иначе запоздавший reconcile мог бы воскресить уже закрытый слот.
export async function finishTask(pool, workspace, fencingToken, {
  state = 'closed', reason = null, sessionId = undefined, from = null,
} = {}) {
  const token = Number(fencingToken);
  if (!Number.isFinite(token)) return {updated: false, stale: true, lease: null};
  if (!ALL_STATES.has(state)) return {updated: false, stale: false, lease: null, reason: 'unknown-state'};
  const allowed = (Array.isArray(from) ? from : [...ACTIVE_STATES]).filter(item => ALL_STATES.has(item));
  if (!allowed.length) return {updated: false, stale: false, lease: null, reason: 'no-transition'};
  const {rows} = await pool.query(
    `UPDATE bug_task_lease
        SET state=$3, reason=$4, session_id=COALESCE($5, session_id),
            heartbeat_at=now(), updated_at=now()
      WHERE workspace_id=$1 AND fencing_token=$2 AND state IN (${stateList(allowed)})
      RETURNING *`,
    [workspace, token, state, reason, sessionId ?? null],
  );
  const lease = rows[0] || null;
  return {updated: Boolean(lease), stale: !lease, lease};
}

export function releaseTask(pool, workspace, fencingToken, reason = null) {
  return finishTask(pool, workspace, fencingToken, {state: 'closed', reason});
}

export function blockTask(pool, workspace, fencingToken, reason) {
  return finishTask(pool, workspace, fencingToken, {
    state: 'safe_blocked',
    reason,
    from: ['claimed', 'running', 'integration_pending'],
  });
}

// Reconciliation после перезапуска: слот занят — новую сессию не поднимаем.
// Busy — оставляем running. Terminal + подтверждённый успех — integration_pending
// (слот держится до закрытия результата/вливания). Всё неизвестное — safe_blocked
// с видимой причиной, без повторного запуска OpenCode-сессии.
//
// holdOnSuccess=false — для одиночной службы: её «интеграция» это запись итога в
// жалобу, её делает pollRunning сразу после. Такой слот не переводим в
// integration_pending, иначе падение между reconcile и pollRunning оставило бы
// его занятым навсегда (закрывать интеграцию у одиночной задачи некому).
export async function reconcileTask(pool, workspace, {
  readState, holdOnSuccess = true, kinds = null,
} = {}) {
  const lease = await readTaskLease(pool, workspace);
  if (!isLeaseActive(lease)) return {active: false, state: 'free', lease: lease || null};
  // Чужой слот не трогаем: служба пачек разбирает только batch-задачи, а
  // одиночная служба — только свои. Иначе один процесс перевёл бы слот
  // другого в состояние, закрывать которое ему нечем.
  if (Array.isArray(kinds) && kinds.length && !kinds.includes(String(lease.kind || ''))) {
    return {active: true, state: lease.state, lease, skipped: true};
  }
  if (lease.state === 'integration_pending') {
    return {active: true, state: 'integration_pending', lease, reason: lease.reason || null};
  }
  if (lease.state === 'safe_blocked') {
    return {active: true, state: 'safe_blocked', lease, reason: lease.reason || null};
  }
  if (!lease.session_id) {
    const reason = 'сессия не сохранена: возможен сбой запуска';
    const blocked = await blockTask(pool, workspace, lease.fencing_token, reason);
    return {active: true, state: 'safe_blocked', lease: blocked.lease || lease, reason};
  }
  if (typeof readState !== 'function') {
    const reason = 'проверка сессии недоступна';
    const blocked = await blockTask(pool, workspace, lease.fencing_token, reason);
    return {active: true, state: 'safe_blocked', lease: blocked.lease || lease, reason};
  }
  let state;
  try {
    state = await readState(lease.session_id);
  } catch (error) {
    const reason = `состояние сессии недоступно: ${firstLine(error)}`;
    const blocked = await blockTask(pool, workspace, lease.fencing_token, reason);
    return {active: true, state: 'safe_blocked', lease: blocked.lease || lease, reason};
  }
  if (state?.busy === true) {
    await pool.query(
      `UPDATE bug_task_lease SET state='running', heartbeat_at=now(), updated_at=now()
        WHERE workspace_id=$1 AND fencing_token=$2 AND state IN ('claimed','running')`,
      [workspace, Number(lease.fencing_token)],
    );
    return {active: true, state: 'running', lease: {...lease, state: 'running'}};
  }
  if (state?.terminal === true && (state.succeeded === true || state.outcome === 'succeeded')) {
    if (!holdOnSuccess) {
      // Одиночная задача: исход подтверждён, итог запишет pollRunning. Слот
      // остаётся занятым (running), пока итог не будет зафиксирован.
      return {active: true, state: 'running', lease, readyToFinish: true};
    }
    const held = await finishTask(pool, workspace, lease.fencing_token, {
      state: 'integration_pending',
      reason: 'сессия завершилась, результат не зафиксирован',
      from: ['claimed', 'running'],
    });
    if (!held.updated) {
      // Слот уже перевели дальше (например, одиночная служба закрыла задачу) —
      // не воскрешаем его, читаем фактическое состояние.
      const fresh = await readTaskLease(pool, workspace);
      return {active: isLeaseActive(fresh), state: fresh?.state || 'free', lease: fresh || null};
    }
    return {active: true, state: 'integration_pending', lease: held.lease || lease};
  }
  const reason = state?.terminal === true
    ? `сессия завершилась с исходом «${state.outcome || 'неизвестно'}»; нужен разбор`
    : 'исход сессии не подтверждён';
  const blocked = await blockTask(pool, workspace, lease.fencing_token, reason);
  return {active: true, state: 'safe_blocked', lease: blocked.lease || lease, reason};
}
