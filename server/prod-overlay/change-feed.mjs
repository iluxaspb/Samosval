// Журнал изменений «что изменилось с номера N» и поток событий для него.
//
// Номер версии живёт в таблице change_state (миграция 032): триггеры пишут
// туда last_seq = nextval('change_feed_seq') на каждое изменение пользовательских
// данных. Клиент присылает номер, который уже видел, и получает только то, что
// изменилось позже. Это заменяет опрос всего состояния каждые 4–5 секунд.
//
// Здесь нет доступа к данным приложения: модуль только читает журнал и следит
// за ростом номера. Ошибки базы в фоновом таймере логируются и не убивают
// процесс — следующая попытка будет через обычный интервал.

export const DEFAULT_WORKSPACE = 'main_workspace';

// Номер версии из строки запроса: нечисло, отрицательное и слишком большое
// значение считаем «с начала» (0), а не ошибкой — поток обязан открываться.
export function changeSince(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : 0;
  if (typeof value !== 'string' || !/^[0-9]{1,18}$/.test(value.trim())) return 0;
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

function toSeq(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

function toAt(value) {
  return value instanceof Date ? value.toISOString() : (value == null ? null : String(value));
}

// Чтение журнала: текущий номер, изменившиеся виды после `since` и признак
// resync, когда клиент прислал номер из будущего (после восстановления из
// резервной копии) — тогда нужна полная перезагрузка, а не догон.
export async function readChanges(pool, { workspaceId = DEFAULT_WORKSPACE, since = 0 } = {}) {
  const after = changeSince(since);
  const head = toSeq((await pool.query(
    'SELECT coalesce(max(last_seq),0) AS seq FROM change_state WHERE workspace_id=$1',
    [workspaceId]
  )).rows[0]?.seq);
  const rows = (await pool.query(
    `SELECT kind, object_id, last_seq, last_at
       FROM change_state
      WHERE workspace_id=$1 AND last_seq>$2
      ORDER BY last_seq`,
    [workspaceId, after]
  )).rows;
  return {
    seq: head,
    changes: rows.map(row => ({
      kind: String(row.kind),
      objectId: row.object_id == null ? '' : String(row.object_id),
      seq: toSeq(row.last_seq),
      at: toAt(row.last_at),
    })),
    resync: after > head,
  };
}

// Один таймер на процесс: за тик ровно один запрос «какой сейчас номер».
// Подписчикам сообщаем только когда номер вырос; первый тик после подписки
// тоже сообщает номер, чтобы не потерять изменение, пришедшее между
// подпиской и первым опросом, — обработчик сам решит, есть ли что отдавать.
export function createChangeHub(pool, {
  workspaceId = DEFAULT_WORKSPACE,
  intervalMs = 1000,
  onError = error => console.error('[change-feed] poll failed', error?.code || error?.name || 'unknown'),
} = {}) {
  if (!pool || typeof pool.query !== 'function') throw new TypeError('invalid-pool');
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 50) throw new TypeError('invalid-interval');
  const subscribers = new Set();
  let timer = null;
  let busy = false;
  let closed = false;
  let last = null;

  async function tick() {
    if (busy || closed) return;
    busy = true;
    try {
      const seq = toSeq((await pool.query(
        'SELECT coalesce(max(last_seq),0) AS seq FROM change_state WHERE workspace_id=$1',
        [workspaceId]
      )).rows[0]?.seq);
      if (last === null) {
        last = seq;
        if (!seq) return;
      } else {
        if (seq <= last) return;
        last = seq;
      }
      for (const fn of [...subscribers]) {
        if (closed) return;
        try {
          await fn(seq);
        } catch (error) {
          onError(error);
        }
      }
    } catch (error) {
      // Сбой БД не должен останавливать таймер: следующий тик попробует снова.
      onError(error);
    } finally {
      busy = false;
    }
  }

  function start() {
    if (closed || timer) return;
    timer = setInterval(tick, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  return Object.freeze({
    subscribe(fn) {
      if (typeof fn !== 'function') throw new TypeError('invalid-subscriber');
      if (closed) return () => {};
      subscribers.add(fn);
      start();
      return () => {
        subscribers.delete(fn);
        if (!subscribers.size && timer) {
          clearInterval(timer);
          timer = null;
          last = null;
        }
      };
    },
    close() {
      closed = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      subscribers.clear();
      last = null;
    },
  });
}
