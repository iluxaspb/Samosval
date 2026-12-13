// Проверки клиента доставки изменений без браузера: разбор SSE, номер `since`,
// переподключение с ростом паузы, обрыв по тишине, stop()/start() без второго
// соединения, resync, объединение пачки событий и полный откат по флагу.
//
// Запуск: node --test tests/changefeed/change-stream.test.mjs (Node 22).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createChangeStream, ChangeStreamError } from '../../working-test/synology/change-stream.mjs';
import { createChangeFeed } from '../../working-test/synology/change-feed-client.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));

// Ручные таймеры: тест сам решает, когда «пройдёт время», без ожидания секунд.
function makeClock() {
  let id = 0;
  let now = 0;
  const timers = new Map();
  const nextDue = target => [...timers.entries()]
    .filter(([, t]) => t.at <= target)
    .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
  return {
    setTimer(fn, ms) { const key = ++id; timers.set(key, { fn, at: now + ms }); return key; },
    clearTimer(key) { timers.delete(key); },
    get size() { return timers.size; },
    // Текущее «время» часов: по нему тест проверяет фактические интервалы.
    get now() { return now; },
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        const next = nextDue(target);
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
        await flush();
      }
      now = target;
    },
    async runNext() {
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next) throw Error('нет запланированных таймеров');
      timers.delete(next[0]);
      now = next[1].at;
      next[1].fn();
      await flush();
    },
  };
}

// Тело SSE, которым управляет тест: push() отдаёт очередной кусок, abort()
// обрывает чтение так же, как это сделал бы настоящий fetch.
function createBody(signal) {
  const encoder = new TextEncoder();
  const queue = [];
  let done = false;
  let failed = null;
  let waiting = null;
  signal?.addEventListener('abort', () => {
    failed = new Error('aborted');
    if (waiting) { const w = waiting; waiting = null; w.reject(failed); }
  });
  const body = {
    push(text) {
      if (failed) return;
      if (waiting) { const w = waiting; waiting = null; w.resolve({ done: false, value: encoder.encode(text) }); }
      else queue.push(text);
    },
    end() {
      done = true;
      if (waiting) { const w = waiting; waiting = null; w.resolve({ done: true }); }
    },
    getReader() {
      return {
        read() {
          if (failed) return Promise.reject(failed);
          if (queue.length) return Promise.resolve({ done: false, value: encoder.encode(queue.shift()) });
          if (done) return Promise.resolve({ done: true });
          return new Promise((resolve, reject) => { waiting = { resolve, reject }; });
        },
        cancel() { done = true; return Promise.resolve(); },
        releaseLock() {},
      };
    },
  };
  return body;
}

function fakeFetch() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = createBody(init?.signal);
    calls.push({ url, init, body });
    return { ok: true, status: 200, body };
  };
  return { fetchImpl, calls };
}

const streamOptions = extra => ({
  url: 'https://api.test/api/v1/changes/stream',
  getToken: async () => 'token',
  since: 0,
  ...extra,
});

test('разбор SSE: heartbeat, ready и многострочный data обновляют since', async () => {
  const { fetchImpl, calls } = fakeFetch();
  const events = [];
  const states = [];
  const stream = createChangeStream(streamOptions({
    fetchImpl,
    onChanges: event => events.push(event),
    onState: (state, detail) => states.push({ state, detail }),
  }));
  stream.start();
  await flush();

  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/api\/v1\/changes\/stream\?since=0$/);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer token');

  const body = calls[0].body;
  body.push('retry: 3000\n\n: ping\n\nevent: ready\ndata: {"seq":5}\n\n');
  await flush();
  assert.ok(states.some(s => s.state === 'online'));
  assert.equal(stream.since, 5);

  // Две строки `data:` склеиваются через перевод строки — это валидный JSON.
  body.push('event: changes\ndata: {"seq":7,\ndata: "changes":[{"kind":"games"},{"kind":"line","objectId":"o1"}]}\n\n');
  await flush();
  assert.equal(events.length, 1);
  assert.equal(events[0].resync, false);
  assert.deepEqual(events[0].changes, [
    { kind: 'games' },
    { kind: 'line', objectId: 'o1' },
  ]);
  assert.equal(stream.since, 7);

  // `ready` с номером меньше нашего — признак восстановления из копии.
  body.push('event: ready\ndata: {"seq":2}\n\n');
  await flush();
  assert.equal(events.length, 2);
  assert.equal(events[1].resync, true);
  assert.equal(stream.since, 2);

  stream.stop();
});

test('переподключение: пауза растёт 3→6→12→24→30 секунд и не выше потолка', async () => {
  const clock = makeClock();
  const delays = [];
  const stream = createChangeStream(streamOptions({
    fetchImpl: async () => { throw new Error('network'); },
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    random: () => 0,
    onState: (state, detail) => { if (state === 'offline') delays.push(detail.delay); },
  }));
  stream.start();
  await flush();
  for (let i = 0; i < 5; i += 1) await clock.runNext();
  assert.deepEqual(delays.slice(0, 6), [3000, 6000, 12000, 24000, 30000, 30000]);
  stream.stop();
});

test('тишина 45 секунд обрывает мёртвое соединение и переподключает', async () => {
  const clock = makeClock();
  const { fetchImpl, calls } = fakeFetch();
  const states = [];
  const stream = createChangeStream(streamOptions({
    fetchImpl,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    random: () => 0,
    onState: (state, detail) => states.push({ state, detail }),
  }));
  stream.start();
  await flush();
  assert.equal(calls.length, 1);

  await clock.advance(44999);
  assert.equal(calls.length, 1, 'до сорока пяти секунд соединение живо');

  await clock.advance(1);
  assert.ok(states.some(s => s.state === 'offline' && s.detail.reason === 'idle'));
  stream.stop();
});

test('stop() и повторный start() не оставляют двух соединений', async () => {
  const { fetchImpl, calls } = fakeFetch();
  const events = [];
  const stream = createChangeStream(streamOptions({
    fetchImpl,
    onChanges: event => events.push(event),
  }));
  stream.start();
  await flush();
  assert.equal(calls.length, 1);

  stream.stop();
  stream.start();
  await flush();
  assert.equal(calls.length, 2, 'после перезапуска ровно одно новое соединение');

  calls[1].body.push('event: changes\ndata: {"seq":3,"changes":[{"kind":"games"}]}\n\n');
  await flush();
  assert.equal(events.length, 1);
  assert.equal(stream.since, 3);

  // Старое соединение уже закрыто: его данные не должны дойти до обработчика.
  calls[0].body.push('event: changes\ndata: {"seq":9,"changes":[{"kind":"line"}]}\n\n');
  await flush();
  assert.equal(events.length, 1);
  assert.equal(stream.since, 3);
  stream.stop();
});

test('ошибка без токена не раскрывает адрес и повторяется', async () => {
  const clock = makeClock();
  const reasons = [];
  const stream = createChangeStream(streamOptions({
    getToken: async () => '',
    fetchImpl: async () => { throw Error('не должно вызываться'); },
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onState: (state, detail) => { if (state === 'offline') reasons.push(detail.reason); },
  }));
  stream.start();
  await flush();
  assert.deepEqual(reasons, ['authentication-required']);
  stream.stop();
});

test('десять событий за 200 мс дают одно обновление после окна объединения', async () => {
  const clock = makeClock();
  const updates = [];
  const feed = createChangeFeed({
    baseUrl: 'https://api.test',
    getToken: async () => 'token',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ seq: 0, changes: [] }) }),
    coalesceMs: 1000,
    safetyMs: 60000,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    createStream: () => ({ start() {}, stop() {}, get live() { return true; } }),
    onChange: update => updates.push(update),
  });
  assert.equal(feed.start(), true);
  await flush();

  for (let i = 1; i <= 10; i += 1) {
    feed.push({ seq: i, changes: [{ kind: 'games' }, { kind: 'line', objectId: 'o' + i }] });
  }
  assert.equal(updates.length, 0, 'до конца окна обработчик не зовут');
  await clock.advance(999);
  assert.equal(updates.length, 0);
  await clock.advance(1);
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].kinds.games, []);
  assert.deepEqual([...updates[0].kinds.line].sort(), ['o1', 'o10', 'o2', 'o3', 'o4', 'o5', 'o6', 'o7', 'o8', 'o9']);
  assert.equal(feed.since, 10);
  feed.stop();
});

test('resync от сервера отдаётся как полная перезагрузка и обнуляет курсор', async () => {
  const clock = makeClock();
  const updates = [];
  const feed = createChangeFeed({
    baseUrl: 'https://api.test',
    getToken: async () => 'token',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ seq: 0, changes: [] }) }),
    coalesceMs: 1000,
    safetyMs: 60000,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    createStream: () => ({ start() {}, stop() {}, get live() { return true; } }),
    onChange: update => updates.push(update),
  });
  feed.since = 40;
  feed.start();
  await flush();
  feed.push({ seq: 3, resync: true, changes: [] });
  assert.equal(updates.length, 1);
  assert.equal(updates[0].resync, true);
  assert.equal(feed.since, 3, 'курсор берётся серверный, даже если он меньше');
  feed.stop();
});

test('флаг off: ни потока, ни запросов, ни таймеров', async () => {
  const clock = makeClock();
  let fetched = 0;
  const feed = createChangeFeed({
    baseUrl: 'https://api.test',
    getToken: async () => 'token',
    enabled: false,
    fetchImpl: async () => { fetched += 1; return { ok: true, json: async () => ({}) }; },
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    createStream: () => { throw Error('поток не должен создаваться'); },
  });
  assert.equal(feed.start(), false);
  await flush();
  assert.equal(fetched, 0);
  assert.equal(clock.size, 0);
  assert.equal(feed.running, false);
});

test('номер since сохраняется между запусками', async () => {
  const clock = makeClock();
  const saved = new Map();
  const storage = { setItem: (key, value) => saved.set(key, value), getItem: key => saved.get(key) ?? null };
  const feed = createChangeFeed({
    baseUrl: 'https://api.test',
    getToken: async () => 'token',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ seq: 0, changes: [] }) }),
    coalesceMs: 1000,
    safetyMs: 60000,
    storage,
    storageKey: 'since:test',
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    createStream: () => ({ start() {}, stop() {}, get live() { return true; } }),
  });
  feed.start();
  await flush();
  feed.push({ seq: 12, changes: [{ kind: 'tabel' }] });
  assert.equal(saved.get('since:test'), '12');
  feed.stop();
});

test('stop() не теряет уже принятые изменения', async () => {
  const clock = makeClock();
  const updates = [];
  const feed = createChangeFeed({
    baseUrl: 'https://api.test',
    getToken: async () => 'token',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ seq: 0, changes: [] }) }),
    coalesceMs: 1000,
    safetyMs: 60000,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    createStream: () => ({ start() {}, stop() {}, get live() { return true; } }),
    onChange: update => updates.push(update),
  });
  feed.start();
  await flush();
  feed.push({ seq: 2, changes: [{ kind: 'settings' }] });
  feed.stop();
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].kinds.settings, []);
});

// Страховочный опрос `GET /api/v1/changes?since=` не чаще safetyMs: он не
// заменяет поток, а проверяет, не потерялось ли событие. Поэтому на минуту
// приходится ровно одна проверка, и интервал между ними не сокращается — ни
// при живом потоке, ни после серии сбоев.
test('страховочный GET идёт не чаще safetyMs (60 с) и держит интервал', async () => {
  const clock = makeClock();
  const requests = [];
  const feed = createChangeFeed({
    baseUrl: 'https://api.test',
    getToken: async () => 'token',
    fetchImpl: async url => {
      requests.push({ url: String(url), at: clock.now });
      return { ok: true, status: 200, json: async () => ({ seq: 0, changes: [] }) };
    },
    safetyMs: 60000,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    createStream: () => ({ start() {}, stop() {}, get live() { return true; } }),
  });
  assert.equal(feed.start(), true);
  await flush();
  assert.equal(requests.length, 1, 'при старте — один догон, не больше');
  assert.match(requests[0].url, /\/api\/v1\/changes\?since=0$/);

  // Пять минут без событий: только страховочные проверки, по одной в минуту.
  await clock.advance(5 * 60_000);
  assert.equal(requests.length, 6, '5 минут = старт + 5 страховочных проверок');
  const gaps = requests.slice(1).map((row, index) => row.at - requests[index].at);
  assert.deepEqual(gaps, [60000, 60000, 60000, 60000, 60000], 'интервал ровно 60 с, не чаще');
  for (const gap of gaps) assert.ok(gap >= 60000, 'проверка не раньше safetyMs');

  // Живой поток событий не отменяет страховку и не учащает её.
  feed.push({ seq: 7, changes: [{ kind: 'line', objectId: 'o1' }] });
  feed.flushNow();
  await clock.advance(60_000);
  assert.equal(requests.length, 7, 'после события страховка осталась одна в минуту');
  assert.equal(requests[6].url, 'https://api.test/api/v1/changes?since=7', 'since — принятый номер');
  feed.stop();
  await clock.advance(5 * 60_000);
  assert.equal(requests.length, 7, 'после stop() страховочных запросов нет');
});

// Живой поток → потеря → восстановление: счётчик сбоев растёт на каждом
// обрыве, успешная страховка его обнуляет, а восстановление снова даёт live.
// Это те самые состояния, по которым 49-change-feed.js переключает интервал
// опроса 60 с ↔ 4 с.
test('live → потеря → live: состояния, счётчик сбоев и восстановление', async () => {
  const clock = makeClock();
  const states = [];
  let streamHandlers = null;
  let fetchOk = true;
  const feed = createChangeFeed({
    baseUrl: 'https://api.test',
    getToken: async () => 'token',
    fetchImpl: async () => {
      if (!fetchOk) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ seq: 0, changes: [] }) };
    },
    safetyMs: 60000,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onState: (state, detail) => states.push({ state, detail }),
    createStream: handlers => { streamHandlers = handlers; return { start() {}, stop() {}, get live() { return true; } }; },
  });
  assert.equal(feed.start(), true);
  await flush();
  assert.equal(states.at(-1).state, 'checked', 'старт даёт успешный догон');

  // Поток поднялся.
  streamHandlers.onState('online', {});
  assert.equal(states.at(-1).state, 'live');
  assert.equal(feed.failures, 0);

  // Три обрыва подряд — счётчик растёт, приложение деградирует на третьем.
  for (let n = 1; n <= 3; n += 1) {
    streamHandlers.onState('offline', { reason: 'transport' });
    assert.equal(states.at(-1).state, 'offline');
    assert.equal(states.at(-1).detail.failures, n, 'сбои считаются подряд');
    assert.equal(feed.failures, n);
  }

  // Страховка прошла успешно — счётчик обнулён, следующий обрыв снова первый.
  await clock.advance(60_000);
  assert.equal(feed.failures, 0, 'успешная проверка обнулила счётчик сбоев');
  streamHandlers.onState('offline', { reason: 'transport' });
  assert.equal(states.at(-1).detail.failures, 1, 'после восстановления счёт начинается заново');

  // Поток вернулся: live без дублей и без остатка сбоев.
  streamHandlers.onState('online', {});
  assert.equal(states.at(-1).state, 'live', 'восстановление даёт live');
  assert.equal(feed.failures, 0);
  const liveCount = states.filter(row => row.state === 'live').length;
  assert.equal(liveCount, 2, 'live ровно дважды: первый подъём и восстановление');

  // Страховочный GET с ошибкой даёт degraded с причиной http — это другой
  // сигнал, чем обрыв потока, и он тоже считается сбоем.
  fetchOk = false;
  await clock.advance(60_000);
  const degraded = states.at(-1);
  assert.equal(degraded.state, 'degraded');
  assert.equal(degraded.detail.reason, 'http');
  assert.equal(degraded.detail.status, 503);
  feed.stop();
});

test('неверные параметры отклоняются без побочных эффектов', () => {
  assert.throws(() => createChangeStream({}), /invalid-change-stream-url/);
  assert.throws(() => createChangeStream(streamOptions({ getToken: null })), /invalid-change-stream-token/);
  assert.throws(() => createChangeStream(streamOptions({ idleMs: 0 })), /invalid-change-stream-timing/);
  assert.throws(() => createChangeFeed({ baseUrl: 'ftp://x', getToken: async () => '' }), /invalid-change-feed-url/);
  assert.throws(() => createChangeFeed({ baseUrl: 'https://x', getToken: async () => '', safetyMs: 10 }), /invalid-change-feed-safety/);
  assert.ok(new ChangeStreamError('transport', { status: 502 }) instanceof Error);
});

// Жалоба №80 (06.12.2026): обрыв сети оставлял необработанный отказ. В finally
// connect() вызывался reader.cancel(); на сломанном потоке он возвращает
// Promise.reject(TypeError('network error')), а синхронный try/catch его не
// ловит — всплывал unhandledrejection, и приложение заводило авто-жалобу.
test('обрыв тела потока не оставляет необработанного отказа', async () => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const states = [];
    const rejecting = () => Promise.reject(new TypeError('network error'));
    const stream = createChangeStream(streamOptions({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        body: {
          getReader: () => ({ read: rejecting, cancel: rejecting, releaseLock() {} }),
        },
      }),
      onState: (state, detail) => states.push({ state, detail }),
    }));
    stream.start();
    await flush();
    await flush();
    assert.ok(states.some(s => s.state === 'offline' && s.detail.reason === 'transport'),
      'обрыв чтения — это transport, а не тишина');
    stream.stop();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.deepEqual(unhandled, [], 'отказ cancel() не должен всплывать наружу');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
