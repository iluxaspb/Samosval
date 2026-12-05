import test from 'node:test';
import assert from 'node:assert/strict';
import {pushPayload, pushReportId, queueBugPush, deliverBugPush, resolvePush, BUG_PUSH_LIMITS} from '../src/bug-push.mjs';

// Уведомление «нужно выпустить обновление» (задача 2026-12-02, часть 3).
// Сети и настоящего push нет: доставка подменяется функцией, а пул отвечает
// по образцу SQL. Так проверяются именно правила очереди — одно событие на
// ключ, пять попыток, отложенный повтор и честный failed.
//
// Модуль push (`chat-push.mjs`) сюда не подключается: `deliver` и
// `pushConfigured` передаются аргументами, как это делает сервер при запуске.
// Иначе тесту понадобился бы пакет web-push, которого нет на сервере хоста.

// Фейковый пул: очередь и подписки отвечают по образцу запроса.
function fakePool({queue = [], subs = [], onUpdate = () => {}} = {}) {
  const calls = [];
  const known = new Set(queue.map(row => row.event_key));
  const query = async (sql, params = []) => {
    calls.push({sql, params});
    if (sql.includes('FROM bug_push_outbox')) return {rows: queue, rowCount: queue.length};
    if (sql.includes('FROM chat_push_subscriptions')) return {rows: subs, rowCount: subs.length};
    if (sql.includes('UPDATE bug_push_outbox')) {
      onUpdate(sql, params);
      return {rows: [], rowCount: 1};
    }
    if (sql.includes('INSERT INTO bug_push_outbox')) {
      if (known.has(params[1])) return {rows: [], rowCount: 0};
      known.add(params[1]);
      return {rows: [{event_key: params[1]}], rowCount: 1};
    }
    return {rows: [], rowCount: 0};
  };
  return {calls, query};
}

const adminSub = {subscription_id: 'sub_1', endpoint: 'https://push.example/one', p256dh: 'p', auth: 'a'};
const event = (extra = {}) => ({event_key: 'report:bug_1', title: 'Нужно обновление', body: 'Жалоба №12: сбой', attempts: 0, ...extra});
const enabled = () => true;
const delivered = () => ({sent: 1, failed: 0, removed: 0});

test('текст push: заголовок, обрезка тела до 160 и адрес раздела жалоб', () => {
  const short = pushPayload({title: 'Нужно обновление', body: 'короткий текст'});
  assert.equal(short.title, 'Нужно обновление');
  assert.equal(short.body, 'короткий текст');
  assert.equal(short.tag, 'bug-release');
  assert.match(short.url, /index-working-test\.html#bugs$/);
  const long = pushPayload({title: 'x'.repeat(200), body: 'y'.repeat(500)});
  assert.equal(long.title.length, 80);
  assert.ok(long.body.length <= 160, 'тело не длиннее 160 символов');
  assert.ok(long.body.endsWith('…'), 'длинное тело обрезано многоточием');
  // Пустое событие — не повод для уведомления.
  assert.equal(pushPayload({}).title, 'Жалобы');
});

// Жалоба №7–8 (04.12.2026): нажатие на уведомление переносит к самой жалобе,
// а не в чат. Адрес несёт id жалобы, и у каждой жалобы своя метка — иначе
// второе уведомление молча заменило бы первое.
test('push о жалобе ведёт на её карточку, а не в чат', () => {
  const payload = pushPayload({title: 'Нужно обновление', body: 'Жалоба №12', reportId: 'bug_' + 'a'.repeat(32)});
  assert.equal(payload.url, './index-working-test.html#bugs=bug_' + 'a'.repeat(32));
  assert.doesNotMatch(payload.url, /chat/);
  assert.equal(payload.tag, 'bug-report-bug_' + 'a'.repeat(32));
});

test('очередь: повтор того же события не создаёт вторую строку', async () => {
  const pool = fakePool({queue: []});
  const first = await queueBugPush(pool, {eventKey: 'report:bug_1', title: 'Нужно обновление', body: 'текст'});
  assert.deepEqual(first, {queued: true, eventKey: 'report:bug_1'});
  const again = await queueBugPush(pool, {eventKey: 'report:bug_1', title: 'Нужно обновление', body: 'текст'});
  assert.equal(again.queued, false, 'ключ события уже в очереди');
  const insert = pool.calls.find(call => call.sql.includes('INSERT INTO bug_push_outbox'));
  assert.match(insert.sql, /ON CONFLICT \(workspace_id,event_key\) DO NOTHING/);
});

test('очередь: без ключа или текста событие не ставится', async () => {
  const pool = fakePool();
  assert.equal((await queueBugPush(pool, {eventKey: '', title: 'a', body: 'b'})).queued, false);
  assert.equal((await queueBugPush(pool, {eventKey: 'k', title: '', body: 'b'})).queued, false);
  assert.equal((await queueBugPush(pool, {eventKey: 'k', title: 'a', body: '   '})).queued, false);
  assert.equal(pool.calls.length, 0, 'пустые события до базы не доходят');
});

test('без ключей VAPID очередь не трогаем: события не сгорают в failed', async () => {
  const pool = fakePool({queue: [event()]});
  const result = await deliverBugPush(pool, {pushConfigured: () => false, deliver: delivered});
  assert.equal(result.skipped, true);
  assert.equal(result.sent, 0);
  assert.equal(pool.calls.length, 0, 'без push база не запрашивается');
});

test('успешная доставка: событие помечается sent, попытка одна', async () => {
  const updates = [];
  const pool = fakePool({queue: [event()], subs: [adminSub], onUpdate: (sql, params) => updates.push({sql, params})});
  const sent = [];
  const result = await deliverBugPush(pool, {
    pushConfigured: enabled,
    deliver: async (poolArg, subs, payload, options) => {
      sent.push({pool: poolArg, subs, payload, options});
      await options.send(subs[0], JSON.stringify(payload));
      return delivered();
    },
    send: async () => {}
  });
  assert.equal(result.sent, 1);
  assert.equal(result.retry, 0);
  assert.equal(result.failed, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.title, 'Нужно обновление');
  assert.equal(sent[0].payload.tag, 'bug-report-bug_1');
  assert.equal(sent[0].payload.url, './index-working-test.html#bugs=bug_1', 'нажатие ведёт к жалобе');
  const update = updates.find(item => /state='sent'/.test(item.sql));
  assert.ok(update, 'событие помечено отправленным');
  assert.equal(update.params[1], 'report:bug_1');
});

test('подписки только администраторов: в запросе роль и активность', async () => {
  const pool = fakePool({queue: [event()], subs: [adminSub]});
  await deliverBugPush(pool, {pushConfigured: enabled, deliver: delivered});
  const read = pool.calls.find(call => call.sql.includes('FROM chat_push_subscriptions'));
  assert.match(read.sql, /u\.role='admin'/);
  assert.match(read.sql, /u\.status='active'/);
  assert.match(read.sql, /s\.dead_at IS NULL/);
});

test('push-служба молчит: попытка растёт, событие остаётся pending', async () => {
  const updates = [];
  const pool = fakePool({queue: [event({attempts: 1})], subs: [adminSub], onUpdate: (sql, params) => updates.push({sql, params})});
  const result = await deliverBugPush(pool, {
    pushConfigured: enabled,
    deliver: async () => ({sent: 0, failed: 1, removed: 0})
  });
  assert.equal(result.sent, 0);
  assert.equal(result.retry, 1);
  assert.equal(result.failed, 0);
  const update = updates.find(item => item.sql.includes('SET state=$3'));
  assert.equal(update.params[2], 'pending');
  assert.equal(update.params[3], 2, 'попытка посчитана');
  assert.ok(update.params[5] > Date.now(), 'следующая попытка отложена');
});

test('пятая неудачная попытка — честный failed, дальше не крутим', async () => {
  const updates = [];
  const pool = fakePool({queue: [event({attempts: BUG_PUSH_LIMITS.maxAttempts - 1})], subs: [adminSub], onUpdate: (sql, params) => updates.push({sql, params})});
  const result = await deliverBugPush(pool, {
    pushConfigured: enabled,
    deliver: async () => ({sent: 0, failed: 1, removed: 0})
  });
  assert.equal(result.failed, 1);
  const update = updates.find(item => item.sql.includes('SET state=$3'));
  assert.equal(update.params[2], 'failed');
  assert.equal(update.params[3], BUG_PUSH_LIMITS.maxAttempts);
});

test('нет подписок администратора: событие ждёт, причина записана', async () => {
  const updates = [];
  const pool = fakePool({queue: [event()], subs: [], onUpdate: (sql, params) => updates.push({sql, params})});
  let called = false;
  const result = await deliverBugPush(pool, {
    pushConfigured: enabled,
    deliver: async () => { called = true; return delivered(); }
  });
  assert.equal(result.retry, 1);
  assert.equal(called, false, 'без подписок отправлять некому');
  const update = updates.find(item => item.sql.includes('SET state=$3'));
  assert.equal(update.params[4], 'нет подписок администратора');
  assert.equal(update.params[2], 'pending');
});

test('пустая очередь: один запрос, доставки нет', async () => {
  const pool = fakePool({queue: []});
  const result = await deliverBugPush(pool, {pushConfigured: enabled, deliver: () => { throw new Error('не должен вызываться'); }});
  assert.equal(result.pending, 0);
  assert.equal(result.sent, 0);
  assert.equal(result.skipped, false);
  assert.equal(pool.calls.length, 1, 'подписки без событий не читаются');
});

test('сбой чтения очереди не роняет таймер доставки', async () => {
  const pool = {query: async () => { throw Object.assign(new Error('нет базы'), {code: 'ECONNREFUSED'}); }};
  const result = await deliverBugPush(pool, {pushConfigured: enabled, deliver: delivered});
  assert.equal(result.skipped, false);
  assert.equal(result.sent, 0);
});

// Ошибка 1.17.32: сервер запускался без аргументов, а `{pushConfigured, deliver}`
// с undefined затирал функции из модуля чата — в журнале каждые 5 секунд
// «[bug-push] worker failed TypeError». Теперь недостающая функция берётся из
// модуля, а переданная своя остаётся главной.
test('без аргументов функции push берутся из модуля чата', () => {
  const chat = {pushConfigured: enabled, deliver: delivered};
  const merged = resolvePush({pushConfigured: undefined, deliver: undefined}, chat);
  assert.equal(merged.pushConfigured, enabled);
  assert.equal(merged.deliver, delivered);
  assert.equal(typeof merged.pushConfigured, 'function');
});

test('переданная своя функция важнее модуля, вторая добирается из модуля', () => {
  const chat = {pushConfigured: enabled, deliver: delivered};
  const own = () => ({sent: 0, failed: 0, removed: 0});
  const merged = resolvePush({deliver: own}, chat);
  assert.equal(merged.deliver, own);
  assert.equal(merged.pushConfigured, enabled);
});

test('модуль недоступен и функция не передана — остаётся undefined, вызов падает понятно', () => {
  const merged = resolvePush({}, null);
  assert.equal(merged.pushConfigured, undefined);
  assert.equal(merged.deliver, undefined);
});

// Жалоба №76 (05.12.2026): «Хочу получать пуш-уведомления, когда авторазбор
// жалобы закончен». Ключ события разбора — analysis:<id>, метка своя, чтобы
// «Разбор готов» не затирал «Нужно обновление» по той же жалобе.
test('push о готовом разборе: свой ключ и своя метка', () => {
  assert.equal(pushReportId('analysis:bug_x'), 'bug_x');
  assert.equal(pushReportId('report:bug_x'), 'bug_x');
  assert.equal(pushReportId('batch:b_1'), '');
  const payload = pushPayload({
    title: 'Разбор готов: №76', body: 'причина найдена', reportId: 'bug_x', kind: 'analysis'
  });
  assert.equal(payload.tag, 'bug-analysis-bug_x');
  assert.equal(payload.url, './index-working-test.html#bugs=bug_x', 'нажатие ведёт к карточке');
  assert.equal(pushPayload({title: 't', body: 'b', reportId: 'bug_x'}).tag, 'bug-report-bug_x',
    'старое поведение не изменилось');
});

test('доставка разбора ставит метку bug-analysis, а не bug-report', async () => {
  const queue = [{event_key: 'analysis:bug_1', title: 'Разбор готов: №1', body: 'причина', attempts: 0}];
  const pool = fakePool({queue, subs: [adminSub]});
  const sent = [];
  await deliverBugPush(pool, {
    pushConfigured: enabled,
    deliver: async (poolArg, subs, payload, options) => { sent.push(payload); return delivered(); },
    send: async () => {}
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].tag, 'bug-analysis-bug_1');
  assert.equal(sent[0].url, './index-working-test.html#bugs=bug_1');
});
