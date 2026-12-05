// Уведомление «нужно выпустить обновление» (задача 2026-12-02, часть 3).
//
// Зачем отдельная очередь, а не прямой вызов push из разборщика:
//
// 1. Решение принимает служба (`tools/bug-diagnose.mjs`, `tools/bug-batch.mjs`),
//    а доставку делает сервер. Очередь — единственная нить между ними, и она
//    переживает перезапуск любого из них.
// 2. Push может молчать (нет сети у телефона, push-служба тормозит). Решение
//    от этого не отменяется: строка остаётся pending и повторяется.
// 3. Одно событие — одно уведомление. Ключ события (`report:<id>` или
//    `batch:<id>`) не даёт разборщику, который перечитал ту же жалобу,
//    отправить второе «нужно обновление».
//
// Текст уведомления короткий и без имён людей: «Нужно обновление» / «Жалоба
// №12: …». Полный текст жалобы остаётся в админке.
//
// Push-модуль (`chat-push.mjs`) подключается лениво и только при доставке:
// службам на сервере хоста (`tools/bug-*.mjs`) нужен лишь постановщик в
// очередь, а `web-push` там не установлен. Поэтому `deliver` и
// `pushConfigured` можно передать аргументами — тесты так и делают.

const WS = process.env.WORKSPACE_ID || 'main_workspace';
// Пять попыток — как у подписки чата: после этого считаем доставку неудачной
// и не крутим её вечно.
const MAX_ATTEMPTS = 5;
// Пауза между попытками: минута. Push-служба, которая лежит, не должна
// получать запрос каждые пять секунд.
const RETRY_MS = 60 * 1000;
const BATCH = 20;
const BODY_MAX = 400;

// Тело push-сообщения: заголовок и текст, обрезанные по договору чата (160
// символов на тело). Открытие — карточка жалобы, а не чат: адрес несёт id
// жалобы («#bugs=bug_…»), чтобы нажатие переносило владельца к самой записи
// (жалобы №7–8, 04.12.2026). Событие без жалобы (итерация) открывает раздел.
export function pushPayload({title, body, reportId, kind = 'report'}) {
  const cleanTitle = String(title || 'Жалобы').slice(0, 80);
  const text = String(body || '').trim();
  const id = typeof reportId === 'string' ? reportId.trim().slice(0, 120) : '';
  return {
    title: cleanTitle,
    body: text.length > 160 ? text.slice(0, 157) + '…' : text,
    url: './index-working-test.html#bugs' + (id ? '=' + encodeURIComponent(id) : ''),
    // Своя метка на каждую жалобу: два вердикта подряд не должны молча
    // заменить уведомление друг друга. У готового разбора своя метка
    // (жалоба №76, 05.12.2026): «Разбор готов» не затирает «Нужно обновление».
    tag: id ? (kind === 'analysis' ? 'bug-analysis-' : 'bug-report-') + id : 'bug-release'
  };
}

// Ключ события очереди — единственная нить к жалобе: «report:<id>» ставит
// разбор по конкретной жалобе, «batch:<id>» — готовность итерации. Из него и
// берётся адрес уведомления, без новой колонки в очереди.
// Ключ события разбора — тоже про конкретную жалобу: «analysis:<id>» ставит
// готовый разбор (жалоба №76). Оба префикса ведут на карточку жалобы.
export function pushReportId(eventKey) {
  const key = String(eventKey || '');
  if (key.startsWith('report:')) return key.slice('report:'.length);
  if (key.startsWith('analysis:')) return key.slice('analysis:'.length);
  return '';
}

// Вид события для метки уведомления. Разбор и вердикт по одной жалобе — разные
// уведомления и не должны заменять друг друга.
export function pushEventKind(eventKey) {
  return String(eventKey || '').startsWith('analysis:') ? 'analysis' : 'report';
}

// Поставить событие в очередь. Работает в транзакции вызывающего (как
// recordBugEvent): решение и уведомление должны появиться вместе. Повтор того
// же события ничего не делает — ON CONFLICT DO NOTHING.
export async function queueBugPush(client, {eventKey, title, body, workspaceId = WS} = {}) {
  const key = typeof eventKey === 'string' ? eventKey.trim().slice(0, 200) : '';
  const head = typeof title === 'string' ? title.trim().slice(0, 120) : '';
  const text = typeof body === 'string' ? body.trim().slice(0, BODY_MAX) : '';
  if (!key || !head || !text) return {queued: false, reason: 'invalid'};
  const result = await client.query(
    `INSERT INTO bug_push_outbox(workspace_id,event_key,title,body)
     VALUES($1,$2,$3,$4)
     ON CONFLICT (workspace_id,event_key) DO NOTHING
     RETURNING event_key`,
    [workspaceId, key, head, text]);
  return {queued: result.rowCount > 0, eventKey: key};
}

// Подписки только администраторов: «нужно выпустить обновление» — решение
// владельца, остальным бригаде это уведомление не нужно.
const ADMIN_SUBSCRIPTIONS = `SELECT s.subscription_id, s.endpoint, s.p256dh, s.auth
   FROM chat_push_subscriptions s
   JOIN app_users u ON u.uid = s.uid
  WHERE s.workspace_id=$1 AND s.dead_at IS NULL AND u.role='admin'
    AND u.status='active' AND COALESCE(u.profile->>'deleted','false') <> 'true'
  LIMIT 50`;

// Доставка очереди. Один проход берёт до BATCH событий, у которых наступил
// срок. Ошибка одной строки не мешает остальным. Возвращает короткий итог для
// журнала и теста.
// Соединяем переданные функции с модулем чата. Своя функция важнее модуля:
// так тест подменяет доставку. Но если передана только одна из двух, вторая
// обязана прийти из модуля — иначе `pushConfigured` окажется undefined и
// сервер упадёт с TypeError (эта ошибка была в 1.17.32 до исправления).
export function resolvePush(push, chat) {
  return {
    pushConfigured: push?.pushConfigured || chat?.pushConfigured,
    deliver: push?.deliver || chat?.deliver,
  };
}

export async function deliverBugPush(pool, {send, deliver, pushConfigured, limit = BATCH, now = Date.now()} = {}) {
  const empty = {pending: 0, sent: 0, retry: 0, failed: 0, skipped: true};
  let push = {pushConfigured, deliver};
  if (!push.pushConfigured || !push.deliver) {
    try {
      const chat = await import('./chat-push.mjs');
      push = resolvePush(push, chat);
    } catch (error) {
      // Нет push-модуля (на сервере хоста его и не должно быть) — очередь
      // просто ждёт: строки не сгорают.
      console.error('[bug-push] push-модуль недоступен', error?.code || 'unknown');
      return {...empty, skipped: true};
    }
  }
  // Без ключей VAPID push не настроен: строки не трогаем, иначе каждое
  // событие сгорело бы в failed и владелец не узнал бы о выпуске никогда.
  if (!push.pushConfigured()) return empty;
  let rows = [];
  try {
    rows = (await pool.query(
      `SELECT event_key, title, body, attempts FROM bug_push_outbox
        WHERE workspace_id=$1 AND state='pending' AND next_attempt <= to_timestamp($2::double precision / 1000)
        ORDER BY created_at LIMIT $3`,
      [WS, Number(now), limit])).rows;
  } catch (error) {
    console.error('[bug-push] queue read failed', error?.code || 'unknown');
    return {...empty, skipped: false};
  }
  if (!rows.length) return {...empty, skipped: false};
  let subs = [];
  try {
    subs = (await pool.query(ADMIN_SUBSCRIPTIONS, [WS])).rows;
  } catch (error) {
    console.error('[bug-push] subscriptions read failed', error?.code || 'unknown');
    return {...empty, pending: rows.length, skipped: false};
  }
  const summary = {pending: rows.length, sent: 0, retry: 0, failed: 0, skipped: false};
  for (const row of rows) {
    let result = {sent: 0, failed: 0, removed: 0};
    if (subs.length) {
      try {
        result = await push.deliver(pool, subs, pushPayload({
          title: row.title,
          body: row.body,
          reportId: pushReportId(row.event_key),
          kind: pushEventKind(row.event_key)
        }), {send});
      } catch (error) {
        result = {sent: 0, failed: 1, removed: 0};
        console.error('[bug-push] delivery failed', error?.code || 'unknown');
      }
    }
    if (result.sent > 0) {
      summary.sent += 1;
      await pool.query(
        `UPDATE bug_push_outbox SET state='sent', attempts=attempts+1, last_error=NULL
          WHERE workspace_id=$1 AND event_key=$2`, [WS, row.event_key]).catch(() => {});
      continue;
    }
    // Ни одной доставки: нет подписок, все отвергнуты или push-служба молчит.
    // Считаем попытку и откладываем; после пятой — честный failed.
    const attempts = Number(row.attempts) + 1;
    const dead = attempts >= MAX_ATTEMPTS;
    if (dead) summary.failed += 1;
    else summary.retry += 1;
    const reason = subs.length
      ? (result.removed ? 'подписка отвергнута' : 'push-служба не ответила')
      : 'нет подписок администратора';
    await pool.query(
      `UPDATE bug_push_outbox
          SET state=$3, attempts=$4, last_error=$5,
              next_attempt=to_timestamp($6::double precision / 1000)
        WHERE workspace_id=$1 AND event_key=$2`,
      [WS, row.event_key, dead ? 'failed' : 'pending', attempts, reason,
        Number(now) + RETRY_MS]).catch(() => {});
  }
  return summary;
}

export const BUG_PUSH_LIMITS = Object.freeze({maxAttempts: MAX_ATTEMPTS, retryMs: RETRY_MS, batch: BATCH});
