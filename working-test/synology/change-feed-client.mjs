// Клиент доставки изменений: поток событий + редкая страховка + объединение.
//
// Задачи модуля:
//   • держать ОДНО соединение потока (createChangeStream) и переподключать его;
//   • объединять пачку событий в одно обновление вида (coalesce), чтобы десять
//     изменений за 200 мс не давали десять запросов;
//   • догонять пропущенное дешёвым `GET /api/v1/changes?since=N` при старте,
//     возврате из фона и как страховку не чаще раза в safetyMs;
//   • отдавать наружу только «что изменилось» — какие виды и какие объекты.
//
// Модуль не знает ни про DOM, ни про конкретные загрузчики: маршрутизацию
// «вид → существующая функция обновления» делает вызывающий слой. Флаг отката
// тоже решает он: при `enabled:false` модуль не открывает ни потока, ни
// запросов и не заводит таймеров.

import { createChangeStream } from './change-stream.mjs';

export const CHANGE_FEED_DEFAULTS = Object.freeze({
  coalesceMs: 1000,   // не чаще одного обновления вида за это окно
  safetyMs: 60000,    // страховочная проверка `GET /api/v1/changes`
  maxKinds: 32,       // защита от мусорного ответа
});

const emptyKinds = () => new Map();

export function createChangeFeed({
  baseUrl,
  getToken,
  fetchImpl = globalThis.fetch,
  since = 0,
  enabled = true,
  onChange = () => {},
  onState = () => {},
  coalesceMs = CHANGE_FEED_DEFAULTS.coalesceMs,
  safetyMs = CHANGE_FEED_DEFAULTS.safetyMs,
  storage = null,
  storageKey = '',
  createStream = createChangeStream,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  if (typeof baseUrl !== 'string' || !/^https?:\/\//.test(baseUrl)) throw new TypeError('invalid-change-feed-url');
  if (typeof getToken !== 'function') throw new TypeError('invalid-change-feed-token');
  if (typeof fetchImpl !== 'function') throw new TypeError('invalid-change-feed-fetch');
  if (typeof onChange !== 'function' || typeof onState !== 'function') throw new TypeError('invalid-change-feed-handlers');
  if (!Number.isSafeInteger(since) || since < 0) throw new TypeError('invalid-change-feed-since');
  if (!Number.isSafeInteger(coalesceMs) || coalesceMs < 0 || coalesceMs > 60000) throw new TypeError('invalid-change-feed-coalesce');
  if (!Number.isSafeInteger(safetyMs) || safetyMs < 1000) throw new TypeError('invalid-change-feed-safety');
  const root = baseUrl.replace(/\/$/, '');
  let cursor = since;
  let started = false;
  let stream = null;
  let pending = emptyKinds();
  let resyncPending = false;
  let flushTimer = null;
  let safetyTimer = null;
  let catchUpFlight = null;
  let failures = 0;

  const report = (state, detail) => {
    try { onState(state, detail || {}); } catch (_) {}
  };
  const persist = () => {
    if (!storage || !storageKey) return;
    try { storage.setItem(storageKey, String(cursor)); } catch (_) {}
  };
  const advance = seq => {
    if (Number.isSafeInteger(seq) && seq > cursor) { cursor = seq; persist(); }
  };
  // Восстановление из копии: серверный номер — истина, даже если он меньше
  // сохранённого. Иначе курсор из «будущего» просил бы resync бесконечно.
  const adopt = seq => {
    if (Number.isSafeInteger(seq) && seq >= 0) { cursor = seq; persist(); }
  };

  // Один вызов обработчика на пачку: виды собираются в Map, объекты — в Set.
  function flush() {
    if (flushTimer !== null) { clearTimer(flushTimer); flushTimer = null; }
    const resync = resyncPending;
    const kinds = pending;
    pending = emptyKinds();
    resyncPending = false;
    if (resync) { try { onChange({ resync: true, kinds: {} }); } catch (_) {} return; }
    if (!kinds.size) return;
    const payload = {};
    for (const [kind, objects] of kinds) payload[kind] = [...objects];
    try { onChange({ resync: false, kinds: payload }); } catch (_) {}
  }

  function schedule() {
    if (flushTimer !== null) return;
    if (coalesceMs === 0) { flush(); return; }
    flushTimer = setTimer(() => { flushTimer = null; flush(); }, coalesceMs);
  }

  // Приём изменений из любого источника (поток или страховочный GET).
  function push(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    if (payload.resync === true) {
      adopt(payload.seq);
      pending = emptyKinds();
      resyncPending = true;
      flush();
      return;
    }
    advance(payload.seq);
    const changes = Array.isArray(payload.changes) ? payload.changes : [];
    let touched = false;
    for (const row of changes) {
      if (!row || typeof row.kind !== 'string' || !row.kind) continue;
      if (pending.size >= CHANGE_FEED_DEFAULTS.maxKinds && !pending.has(row.kind)) continue;
      if (!pending.has(row.kind)) pending.set(row.kind, new Set());
      if (typeof row.objectId === 'string' && row.objectId) pending.get(row.kind).add(row.objectId);
      touched = true;
    }
    if (touched) schedule();
  }

  // Догон: дешёвое чтение журнала. Возвращает true, если ответ принят.
  async function catchUp() {
    if (!started) return false;
    if (catchUpFlight) return catchUpFlight;
    const flight = (async () => {
      let response;
      try {
        response = await fetchImpl(root + '/api/v1/changes?since=' + cursor, {
          method: 'GET',
          headers: { Authorization: 'Bearer ' + await getToken(), Accept: 'application/json' },
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
        });
      } catch (_) {
        failures += 1;
        report('degraded', { reason: 'transport', failures });
        return false;
      }
      if (!response || response.ok !== true) {
        failures += 1;
        report('degraded', { reason: 'http', status: response?.status || 0, failures });
        return false;
      }
      let payload;
      try { payload = await response.json(); } catch (_) {
        failures += 1;
        report('degraded', { reason: 'invalid-response', failures });
        return false;
      }
      failures = 0;
      push(payload);
      report('checked', { seq: cursor });
      return true;
    })();
    catchUpFlight = flight;
    try { return await flight; } finally { if (catchUpFlight === flight) catchUpFlight = null; }
  }

  function scheduleSafety() {
    if (safetyTimer !== null) clearTimer(safetyTimer);
    safetyTimer = setTimer(async () => {
      safetyTimer = null;
      if (!started) return;
      // Поток жив — это всего лишь редкая проверка «не потеряли ли событие».
      // Поток мёртв — проверка и есть запасной канал: тот же дешёвый журнал.
      await catchUp();
      if (started) scheduleSafety();
    }, safetyMs);
  }

  function start() {
    if (started) return true;
    if (enabled !== true) { report('disabled', {}); return false; }
    started = true;
    failures = 0;
    stream = createStream({
      url: root + '/api/v1/changes/stream',
      getToken,
      since: cursor,
      onChanges: payload => { failures = 0; push(payload); },
      onReady: payload => { failures = 0; advance(payload?.seq); report('ready', { seq: cursor }); },
      onState: (state, detail) => {
        if (state === 'online') { failures = 0; report('live', { seq: cursor }); return; }
        if (state === 'offline') { failures += 1; report('offline', { ...detail, failures }); return; }
        if (state === 'resync') { advance(detail?.seq); return; }
        report(state, detail);
      },
    });
    void catchUp();
    stream.start();
    scheduleSafety();
    return true;
  }

  function stop() {
    if (!started) return;
    // Уже принятые, но ещё не отданные изменения не теряем: курсор ушёл
    // вперёд, и после возврата догон их бы уже не увидел.
    if (flushTimer !== null) { clearTimer(flushTimer); flushTimer = null; }
    flush();
    started = false;
    if (safetyTimer !== null) { clearTimer(safetyTimer); safetyTimer = null; }
    pending = emptyKinds();
    resyncPending = false;
    stream?.stop?.();
    stream = null;
    report('stopped', { seq: cursor });
  }

  return Object.freeze({
    start,
    stop,
    push,
    catchUp,
    flushNow: flush,
    get since() { return cursor; },
    set since(value) { if (Number.isSafeInteger(value) && value > cursor) { cursor = value; persist(); } },
    get live() { return !!stream?.live; },
    get running() { return started; },
    get failures() { return failures; },
    // Только для тестов и диагностики: сколько ещё не отдано обработчику.
    get pendingKinds() { return [...pending.keys()]; },
  });
}
