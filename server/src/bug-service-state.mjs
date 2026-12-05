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

// Режим службы жалоб (05.12.2026, миграция 060). '2.0' — новая схема,
// '1.0' — прежняя, одной сессией на пачку. Переключение — настройка в базе,
// поэтому откат не требует выпуска: старая служба остаётся в коде.
export const BUG_MODE_V1 = '1.0';
export const BUG_MODE_V2 = '2.0';

const EMPTY_STATE = Object.freeze({
  paused: false, pausedAt: null, pausedBy: null, note: null,
  // Нет таблицы (миграции нет) — работаем по-старому и автозапуск не включаем:
  // отставшая миграция не должна включать непроверенную схему.
  mode: BUG_MODE_V1, agentCap: 3, autoStart: 0,
  // Предварительный разбор — тоже выключен, пока нет миграции 061: без
  // колонок служба не должна запускать фоновые сессии.
  autoAnalysis: false,
  // Выпуск сразу после работы (жалоба №75, миграция 063): по умолчанию ждём
  // подтверждения владельца. Включённая по умолчанию публикация была бы
  // опаснее, чем лишнее нажатие.
  autoRelease: false,
});

// Неизвестное/отсутствующее значение — '1.0': безопасный откат к прежней схеме.
export function normalizeBugMode(value) {
  return value === BUG_MODE_V2 ? BUG_MODE_V2 : BUG_MODE_V1;
}

// Сколько задач пачки вести одновременно: старт 3, разумные границы 1..5
// (больше трёх агентов на одной машине начинают мешать друг другу).
export function normalizeAgentCap(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 3;
  return Math.min(5, Math.max(1, Math.floor(n)));
}

// Сколько понятых жалоб накопить для автозапуска пачки. 0 — выключено.
export function normalizeAutoStart(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(20, Math.max(0, Math.floor(n)));
}

// Предварительный разбор жалоб (05.12.2026, миграция 061). Включён по
// умолчанию: пока колонки нет (миграция не применена) — выключен, иначе
// отставшая миграция включала бы фоновые сессии. Явное false — выключен.
export function normalizeAutoAnalysis(value) {
  if (value === undefined || value === null) return false;
  return value !== false && value !== 'false' && value !== 0 && value !== '0';
}

// Выпускать тестовую версию сразу после работы (жалоба №75, миграция 063).
// Это постоянная настройка, а не выбор одной сессии: включена — все следующие
// запуски выпускают сами; выключена — ждём подтверждения владельца. Пока
// колонки нет (миграция не применена) — выключено: публикация без
// подтверждения не должна включаться отставшей миграцией.
export function normalizeAutoRelease(value) {
  if (value === undefined || value === null) return false;
  return value === true || value === 'true' || value === 1 || value === '1';
}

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
    // Колонок режима может не быть (060 не применена) — тогда значение
    // undefined, и нормализация даёт прежнюю схему.
    mode: normalizeBugMode(row.bug_mode),
    agentCap: normalizeAgentCap(row.agent_cap),
    autoStart: normalizeAutoStart(row.auto_start),
    autoAnalysis: normalizeAutoAnalysis(row.auto_analysis),
    autoRelease: normalizeAutoRelease(row.auto_release),
  };
}

// Чтение состояния вне транзакции (службы на хосте). Нет таблицы — «работает»:
// служба не должна вставать из-за отставшей миграции, ведь пауза тогда и не
// могла быть включена.
const STATE_FIELDS = 'paused, paused_at, paused_by, note';
const MODE_FIELDS = ', bug_mode, agent_cap, auto_start';
// Колонка auto_analysis появилась в 061, auto_release — в 063. Отдельным
// запросом: если её ещё нет, остальные настройки должны читаться и работать.
const ANALYSIS_FIELDS = ', auto_analysis';
const RELEASE_FIELDS = ', auto_release';
const stateSelect = (fields) => `SELECT ${fields} FROM bug_service_state WHERE workspace_id=$1`;

// Колонки режима появились в 060, auto_analysis — в 061, auto_release — в 063.
// Пока миграция не применена, запрос падает 42703, и мы отступаем на шаг:
// сначала без auto_release, потом без auto_analysis, потом только пауза. Так
// служба не встаёт из-за отставшей миграции, а новая настройка не отнимает
// уже работающие.
async function readStateRow(query) {
  try {
    return (await query(STATE_FIELDS + MODE_FIELDS + ANALYSIS_FIELDS + RELEASE_FIELDS)).rows[0];
  } catch (error) {
    if (error?.code !== '42703') throw error;
  }
  try {
    return (await query(STATE_FIELDS + MODE_FIELDS + ANALYSIS_FIELDS)).rows[0];
  } catch (error) {
    if (error?.code !== '42703') throw error;
  }
  try {
    return (await query(STATE_FIELDS + MODE_FIELDS)).rows[0];
  } catch (error) {
    if (error?.code !== '42703') throw error;
  }
  return (await query(STATE_FIELDS)).rows[0];
}

export async function readBugServiceState(pool, workspace) {
  try {
    const row = await readStateRow(fields => pool.query(stateSelect(fields), [workspace]));
    return normalizeBugServiceState(row);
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
    let row;
    try {
      row = (await client.query(
        stateSelect(STATE_FIELDS + MODE_FIELDS + ANALYSIS_FIELDS + RELEASE_FIELDS), [workspace])).rows[0];
    } catch (error) {
      if (error?.code !== '42703') throw error;
      // Колонки auto_release ещё нет (063 не применена): без неё.
      await client.query('ROLLBACK TO SAVEPOINT bug_service_state');
      try {
        row = (await client.query(stateSelect(STATE_FIELDS + MODE_FIELDS + ANALYSIS_FIELDS), [workspace])).rows[0];
      } catch (analysisError) {
        if (analysisError?.code !== '42703') throw analysisError;
        await client.query('ROLLBACK TO SAVEPOINT bug_service_state');
        try {
          row = (await client.query(stateSelect(STATE_FIELDS + MODE_FIELDS), [workspace])).rows[0];
        } catch (modeError) {
          if (modeError?.code !== '42703') throw modeError;
          await client.query('ROLLBACK TO SAVEPOINT bug_service_state');
          row = (await client.query(stateSelect(STATE_FIELDS), [workspace])).rows[0];
        }
      }
    }
    await client.query('RELEASE SAVEPOINT bug_service_state');
    return normalizeBugServiceState(row);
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

// Один чат на все жалобы (жалоба №15, 04.12.2026). Служба запоминает сессию
// OpenCode и продолжает её в следующий раз, а не создаёт новый чат на каждую
// пачку. Нет колонки (миграция 057 ещё не применена) — работаем как раньше:
// вернуть null, и служба создаст обычную сессию.
export async function readWorkSession(pool, workspace) {
  try {
    const {rows} = await pool.query(
      'SELECT work_session_id FROM bug_service_state WHERE workspace_id=$1', [workspace]);
    return rows[0]?.work_session_id || null;
  } catch (error) {
    if (error?.code === '42P01' || error?.code === '42703') return null;
    throw error;
  }
}

// Запоминаем чат. Пауза и прочие поля строки не меняются: upsert трогает
// только work_session_id. Отсутствие таблицы/колонки не роняет службу —
// задание всё равно выполнится, просто в новой сессии.
export async function writeWorkSession(pool, workspace, sessionId) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!id) return false;
  try {
    await pool.query(
      `INSERT INTO bug_service_state(workspace_id, work_session_id, updated_at)
       VALUES ($1,$2,now())
       ON CONFLICT (workspace_id) DO UPDATE
          SET work_session_id=EXCLUDED.work_session_id, updated_at=now()`,
      [workspace, id]);
    return true;
  } catch (error) {
    if (error?.code === '42P01' || error?.code === '42703') return false;
    throw error;
  }
}

// Режим службы жалоб «Жалобы 2.0» (05.12.2026, миграция 060).
// Читается службой пачек перед каждым проходом: одна настройка выбирает, каким
// путём идёт работа, поэтому откат на прежнюю схему не требует выпуска.
export async function readBugMode(pool, workspace) {
  const state = await readBugServiceState(pool, workspace);
  return {mode: state.mode, agentCap: state.agentCap, autoStart: state.autoStart,
    autoAnalysis: state.autoAnalysis, autoRelease: state.autoRelease};
}

// Переключение режима и его настроек. Не переданное поле сохраняет прежнее
// значение: владелец может поменять только кап, не трогая режим и автозапуск.
// Пауза при этом не меняется — режим и остановка службы независимы.
// Запись режима внутри уже открытой транзакции (под advisory-lock, как пауза):
// upsert одной строки, пауза и прочие поля не меняются. Не переданное поле
// сохраняет прежнее значение.
export async function writeBugMode(client, workspace, {mode, agentCap, autoStart, autoAnalysis, autoRelease} = {}) {
  // Колонки появились в 060 (режим), 061 (auto_analysis) и 063 (auto_release).
  // Читаем самой полной выборкой и на 42703 отступаем на шаг, чтобы отставшая
  // миграция не ломала уже работающие настройки. Точки сохранения разные:
  // после отката к одной из них транзакция остаётся целой.
  let current = null;
  let hasAnalysis = true;
  let hasRelease = true;
  await client.query('SAVEPOINT bug_mode_read_release');
  try {
    const {rows} = await client.query(
      'SELECT bug_mode, agent_cap, auto_start, auto_analysis, auto_release FROM bug_service_state WHERE workspace_id=$1',
      [workspace]);
    current = rows[0] || null;
  } catch (error) {
    if (error?.code !== '42703') throw error;
    hasRelease = false;
    await client.query('ROLLBACK TO SAVEPOINT bug_mode_read_release');
    await client.query('SAVEPOINT bug_mode_read');
    try {
      const {rows} = await client.query(
        'SELECT bug_mode, agent_cap, auto_start, auto_analysis FROM bug_service_state WHERE workspace_id=$1',
        [workspace]);
      current = rows[0] || null;
    } catch (analysisError) {
      if (analysisError?.code !== '42703') throw analysisError;
      hasAnalysis = false;
      await client.query('ROLLBACK TO SAVEPOINT bug_mode_read');
      await client.query('SAVEPOINT bug_mode_read_legacy');
      try {
        const {rows} = await client.query(
          'SELECT bug_mode, agent_cap, auto_start FROM bug_service_state WHERE workspace_id=$1',
          [workspace]);
        current = rows[0] || null;
      } catch (legacyError) {
        // Колонок режима нет — значит и строки с ними нет: создаём с нуля.
        if (legacyError?.code !== '42703') throw legacyError;
        await client.query('ROLLBACK TO SAVEPOINT bug_mode_read_legacy');
      }
    }
  }
  const nextMode = mode === undefined ? normalizeBugMode(current?.bug_mode ?? BUG_MODE_V2) : normalizeBugMode(mode);
  const nextCap = agentCap === undefined ? normalizeAgentCap(current?.agent_cap ?? 3) : normalizeAgentCap(agentCap);
  const nextAuto = autoStart === undefined ? normalizeAutoStart(current?.auto_start ?? 5) : normalizeAutoStart(autoStart);
  const nextAnalysis = autoAnalysis === undefined
    ? normalizeAutoAnalysis(current?.auto_analysis ?? true)
    : normalizeAutoAnalysis(autoAnalysis);
  // Выпуск сразу — постоянная настройка (жалоба №75). Не переданное поле
  // сохраняет прежнее значение, как и остальные настройки.
  const nextRelease = autoRelease === undefined
    ? normalizeAutoRelease(current?.auto_release ?? false)
    : normalizeAutoRelease(autoRelease);
  let sql;
  let params;
  if (hasAnalysis) {
    sql = hasRelease
      ? `INSERT INTO bug_service_state(workspace_id, bug_mode, agent_cap, auto_start, auto_analysis, auto_release, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,now())
         ON CONFLICT (workspace_id) DO UPDATE
            SET bug_mode=EXCLUDED.bug_mode,
                agent_cap=EXCLUDED.agent_cap,
                auto_start=EXCLUDED.auto_start,
                auto_analysis=EXCLUDED.auto_analysis,
                auto_release=EXCLUDED.auto_release,
                updated_at=now()
         RETURNING paused, paused_at, paused_by, note, bug_mode, agent_cap, auto_start, auto_analysis, auto_release`
      : `INSERT INTO bug_service_state(workspace_id, bug_mode, agent_cap, auto_start, auto_analysis, updated_at)
         VALUES ($1,$2,$3,$4,$5,now())
         ON CONFLICT (workspace_id) DO UPDATE
            SET bug_mode=EXCLUDED.bug_mode,
                agent_cap=EXCLUDED.agent_cap,
                auto_start=EXCLUDED.auto_start,
                auto_analysis=EXCLUDED.auto_analysis,
                updated_at=now()
         RETURNING paused, paused_at, paused_by, note, bug_mode, agent_cap, auto_start, auto_analysis`;
    params = hasRelease
      ? [workspace, nextMode, nextCap, nextAuto, nextAnalysis, nextRelease]
      : [workspace, nextMode, nextCap, nextAuto, nextAnalysis];
  } else {
    sql = `INSERT INTO bug_service_state(workspace_id, bug_mode, agent_cap, auto_start, updated_at)
       VALUES ($1,$2,$3,$4,now())
       ON CONFLICT (workspace_id) DO UPDATE
          SET bug_mode=EXCLUDED.bug_mode,
              agent_cap=EXCLUDED.agent_cap,
              auto_start=EXCLUDED.auto_start,
              updated_at=now()
       RETURNING paused, paused_at, paused_by, note, bug_mode, agent_cap, auto_start`;
    params = [workspace, nextMode, nextCap, nextAuto];
  }
  const {rows} = await client.query(sql, params);
  const state = normalizeBugServiceState(rows[0]);
  // Колонки auto_release нет — возвращаем то, что реально записали, чтобы
  // админка не показывала включённым то, чего в базе нет.
  return hasRelease ? state : {...state, autoRelease: false};
}

// Переключение режима с собственной транзакцией: exclusive-lock сериализует
// два одновременных нажатия, как у паузы.
export async function setBugMode(pool, workspace, {mode, agentCap, autoStart, autoAnalysis, by = null} = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockBugServiceWrite(client, workspace);
    const state = await writeBugMode(client, workspace, {mode, agentCap, autoStart, autoAnalysis});
    await client.query('COMMIT');
    return state;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw explainMissingTable(error);
  } finally {
    client.release();
  }
}

// Достигнут ли порог автозапуска: сколько жалоб готово и стоило ли начинать.
export function autoStartDue({mode, autoStart, ready, active} = {}) {
  if (mode !== BUG_MODE_V2) return false;
  if (active) return false;
  const threshold = normalizeAutoStart(autoStart);
  if (threshold <= 0) return false;
  return Number(ready) >= threshold;
}
