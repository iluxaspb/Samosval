// Поток изменений (Server-Sent Events) — одно долгое соединение вместо частого
// опроса. Чистый ES-модуль без DOM и без зависимостей: проверяется в Node на
// подставном `fetch`, поэтому его поведение (разбор SSE, номер `since`,
// переподключение, сторож тишины) доказывается тестами, а не глазами.
//
// Контракт сервера (server/src/index.mjs, `GET /api/v1/changes/stream`):
//   retry: 3000            — подсказка паузы перед переподключением;
//   event: ready           — догонять нечего, `data` = {"seq":N};
//   event: changes         — `data` = {"seq":N,"changes":[{kind,objectId,seq,at}]};
//   ": ping" каждые 20 с   — комментарий-SSE, байты есть, события нет.
//
// Ошибки наружу отдаются только кодом и статусом: ни URL, ни токен, ни тело
// ответа в текст ошибки не попадают.

export const CHANGE_STREAM_DEFAULTS = Object.freeze({
  retryMs: 3000,       // пауза из `retry:` или по умолчанию
  minRetryMs: 1000,    // нижняя граница паузы
  maxRetryMs: 30000,   // верхняя граница роста
  idleMs: 45000,       // тишина, после которой соединение считается мёртвым
  jitterRatio: 0.2,    // разброс паузы, чтобы телефоны не били одновременно
});

export class ChangeStreamError extends Error {
  constructor(code, { status = 0 } = {}) {
    super(code);
    this.name = 'ChangeStreamError';
    this.code = code;
    this.status = Number.isSafeInteger(status) ? status : 0;
  }
}

const isSafeCount = value => Number.isSafeInteger(value) && value >= 0;

// Уборка после соединения не должна шуметь. cancel()/releaseLock() могут
// вернуть промис, который на уже сломанном потоке отклоняется (жалоба №80):
// без catch отказ всплывает как unhandledrejection и заводит авто-жалобу.
// Синхронные исключения по-прежнему ловит вызывающий.
function quiet(result) {
  if (result && typeof result.catch === 'function') result.catch(() => {});
  return result;
}

export function createChangeStream({
  url,
  getToken,
  since = 0,
  onChanges = () => {},
  onReady = () => {},
  onState = () => {},
  fetchImpl = globalThis.fetch,
  retryMs = CHANGE_STREAM_DEFAULTS.retryMs,
  minRetryMs = CHANGE_STREAM_DEFAULTS.minRetryMs,
  maxRetryMs = CHANGE_STREAM_DEFAULTS.maxRetryMs,
  idleMs = CHANGE_STREAM_DEFAULTS.idleMs,
  jitterRatio = CHANGE_STREAM_DEFAULTS.jitterRatio,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  random = Math.random,
} = {}) {
  if (typeof url !== 'string' || !url) throw new TypeError('invalid-change-stream-url');
  if (typeof getToken !== 'function') throw new TypeError('invalid-change-stream-token');
  if (![onChanges, onReady, onState].every(fn => typeof fn === 'function')) throw new TypeError('invalid-change-stream-handlers');
  if (typeof fetchImpl !== 'function') throw new TypeError('invalid-change-stream-fetch');
  if (!isSafeCount(since)) throw new TypeError('invalid-change-stream-since');
  for (const value of [retryMs, minRetryMs, maxRetryMs, idleMs]) {
    if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('invalid-change-stream-timing');
  }
  if (minRetryMs > maxRetryMs) throw new TypeError('invalid-change-stream-timing');
  if (typeof jitterRatio !== 'number' || jitterRatio < 0 || jitterRatio > 1) throw new TypeError('invalid-change-stream-timing');

  // `runId` — номер текущего запуска. Он, а не флаг `stopped`, решает, жив ли
  // цикл: после stop()+start() старый цикл обязан завершиться, даже если флаг
  // уже снова false. Иначе два цикла держали бы два соединения.
  let runId = 0;
  let running = null;          // промис цикла: второй start() его же и вернёт
  let attempt = 0;
  let cursor = since;
  let retryHint = 0;
  let controller = null;
  let waitTimer = null;
  let resolveWait = null;
  let connected = false;

  const report = (state, detail) => {
    try { onState(state, detail || {}); } catch (_) { /* состояние — не повод падать */ }
  };
  const seqOf = payload => (payload && Number.isSafeInteger(payload.seq) && payload.seq > 0 ? payload.seq : 0);

  function applyPayload(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    const seq = seqOf(payload);
    if (payload.resync === true) {
      // Номер из будущего (восстановление из копии): догон невозможен,
      // вызывающий обязан перезагрузить состояние целиком. Курсор берём
      // серверный, даже если он МЕНЬШЕ нашего: иначе после восстановления
      // поток вечно считал бы себя впереди и просил resync на каждом шаге.
      cursor = seq;
      report('resync', { seq: cursor });
      try { onChanges({ resync: true, seq: cursor, changes: [] }); } catch (_) {}
      return;
    }
    if (seq > cursor) cursor = seq;
    const changes = Array.isArray(payload.changes)
      ? payload.changes.filter(row => row && typeof row.kind === 'string' && row.kind)
      : [];
    if (changes.length) {
      try { onChanges({ resync: false, seq: cursor, changes }); } catch (_) {}
    }
  }

  // Один блок SSE: строки `field: value`, комментарии `:` — heartbeat,
  // несколько `data:` склеиваются через перевод строки (по спецификации).
  function dispatchBlock(block) {
    if (!block) return;
    let event = 'message';
    let data = null;
    for (const raw of block.split('\n')) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (!line || line[0] === ':') continue;
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') event = value;
      else if (field === 'data') data = data === null ? value : data + '\n' + value;
      else if (field === 'retry') {
        const hint = Number(value);
        if (Number.isSafeInteger(hint) && hint >= minRetryMs && hint <= maxRetryMs) retryHint = hint;
      }
    }
    if (data === null) return;
    let payload;
    try { payload = JSON.parse(data); } catch (_) { return; }
    if (event === 'changes' || event === 'message') { applyPayload(payload); return; }
    if (event === 'ready') {
      const seq = seqOf(payload);
      // `ready` с номером меньше нашего — тот же признак восстановления из
      // копии, что и `resync:true` в обычном чтении: догон невозможен.
      if (seq && seq < cursor) { applyPayload({ resync: true, seq }); return; }
      if (seq > cursor) cursor = seq;
      try { onReady({ seq: cursor }); } catch (_) {}
    }
  }

  // Разбор накопленного буфера: возвращает остаток (незакрытый блок).
  function consume(buffer) {
    let rest = buffer;
    for (;;) {
      const lf = rest.indexOf('\n\n');
      const crlf = rest.indexOf('\r\n\r\n');
      let at = -1;
      let size = 0;
      if (lf >= 0 && (crlf < 0 || lf <= crlf)) { at = lf; size = 2; }
      else if (crlf >= 0) { at = crlf; size = 4; }
      if (at < 0) return rest;
      const block = rest.slice(0, at);
      rest = rest.slice(at + size);
      dispatchBlock(block);
    }
  }

  function wait(delay) {
    return new Promise(resolve => {
      resolveWait = resolve;
      waitTimer = setTimer(() => { waitTimer = null; resolveWait = null; resolve(); }, delay);
    });
  }

  function nextDelay() {
    const base = Math.max(minRetryMs, retryHint || retryMs);
    const grown = Math.min(maxRetryMs, base * Math.pow(2, Math.min(attempt, 6)));
    attempt += 1;
    const spread = Math.round(grown * (1 + random() * jitterRatio));
    return Math.max(minRetryMs, Math.min(maxRetryMs, spread));
  }

  async function connect(run) {
    const stale = () => run !== runId;
    let token;
    try { token = await getToken(); } catch (_) { throw new ChangeStreamError('authentication-unavailable'); }
    if (stale()) throw new ChangeStreamError('stopped');
    if (typeof token !== 'string' || !token) throw new ChangeStreamError('authentication-required');
    const active = new AbortController();
    controller = active;
    // Сторож тишины — свой у каждого соединения: таймер старого цикла не должен
    // оборвать новое соединение после stop()+start().
    let idleTimer = null;
    const disarmIdle = () => { if (idleTimer !== null) { clearTimer(idleTimer); idleTimer = null; } };
    const armIdle = () => {
      disarmIdle();
      idleTimer = setTimer(() => {
        idleTimer = null;
        if (stale() || !active) return;
        // Сорок пять секунд без единого байта при heartbeat раз в 20 с — это
        // мёртвый сокет (телефон в фоне, смена сети), а не «нет изменений».
        active.dead = 'idle';
        try { active.abort(); } catch (_) {}
      }, idleMs);
    };
    let response;
    try {
      response = await fetchImpl(url + (url.includes('?') ? '&' : '?') + 'since=' + cursor, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + token, Accept: 'text/event-stream' },
        signal: active.signal,
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
      });
    } catch (_) {
      if (stale()) throw new ChangeStreamError('stopped');
      throw new ChangeStreamError('transport');
    }
    if (!response || response.ok !== true) throw new ChangeStreamError('http', { status: response?.status || 0 });
    const body = response.body;
    if (!body || typeof body.getReader !== 'function') throw new ChangeStreamError('no-body');
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    connected = true;
    attempt = 0;
    armIdle();
    report('online', {});
    try {
      while (!stale()) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (stale()) break;
        armIdle();
        buffer += decoder.decode(chunk.value, { stream: true });
        buffer = consume(buffer);
      }
      return { reason: stale() ? 'stopped' : 'closed' };
    } catch (_) {
      if (stale()) return { reason: 'stopped' };
      return { reason: active.dead === 'idle' ? 'idle' : 'transport' };
    } finally {
      disarmIdle();
      if (controller === active) { controller = null; connected = false; }
      // Жалоба №80 (06.12.2026): на сломанном потоке cancel() возвращает
      // Promise.reject(TypeError('network error')), и синхронный try/catch его
      // не ловит — всплывал unhandledrejection, а с ним авто-жалоба. Гасим
      // отказ явно: отмена чтения — уборка, а не событие для пользователя.
      quiet(reader.cancel());
      try { quiet(reader.releaseLock?.()); } catch (_) {}
    }
  }

  async function loop(run) {
    while (run === runId) {
      let outcome;
      try {
        outcome = await connect(run);
      } catch (error) {
        outcome = { reason: error?.code || 'transport', status: error?.status || 0 };
      }
      if (run !== runId) break;
      const delay = nextDelay();
      report('offline', { reason: outcome.reason, status: outcome.status || 0, delay, attempt });
      if (run !== runId) break;
      await wait(delay);
    }
    if (run === runId) {
      running = null;
      report('stopped', {});
    }
  }

  return Object.freeze({
    start() {
      if (running) return running;
      const run = ++runId;
      attempt = 0;
      running = loop(run);
      return running;
    },
    stop() {
      runId += 1;
      if (waitTimer !== null) { clearTimer(waitTimer); waitTimer = null; }
      if (resolveWait) { const resolve = resolveWait; resolveWait = null; resolve(); }
      if (controller) { try { controller.abort(); } catch (_) {} }
      connected = false;
      running = null;
    },
    get since() { return cursor; },
    set since(value) { if (isSafeCount(value) && value > cursor) cursor = value; },
    get live() { return connected; },
    get running() { return !!running; },
  });
}
