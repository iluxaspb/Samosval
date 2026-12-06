// Постоянные чаты разбора жалоб (решение владельца 05.12.2026, уточнено
// жалобой №78).
//
// Было: на каждую жалобу создавался новый чат «Разбор жалобы №N», а он ещё
// поднимал субагента отдельным чатом. За день в списке сессий появлялись
// десятки «Разбор жалобы №68» и безымянных explore-чатов.
//
// Стало (жалоба №78): пять постоянных чатов авторазбора, у каждого агент
// `plan`. Каждый чат делает разбор жалобы ЦЕЛИКОМ — находит причину, проверяет
// по коду и выдаёт итог. Двухступенчатой схемы «помощник explore → бригадир
// plan» больше нет: она удваивала число чатов и время разбора.
//
//   analysis-1 «Разбор номер один»   plan — разбор целиком;
//   analysis-2 «Разбор номер два»    plan — разбор целиком;
//   analysis-3 «Разбор номер три»    plan — разбор целиком;
//   analysis-4 «Разбор номер четыре» plan — разбор целиком;
//   analysis-5 «Разбор номер пять»   plan — разбор целиком.
//
// Постоянные чаты — ТОЛЬКО для авторазбора из приложения: служба сама пишет в
// них задание через API. Разбор, который ведёт человек в своём чате OpenCode,
// их не трогает: там он запускает субагентов внутри своей сессии.
//
// Прежние два чата-помощника пачки («Агент по разбору жалоб номер один/два»,
// explore) удалены 07.12.2026: задание в них никогда не отправлялось, они
// только засоряли список сессий и подсказывали пачке неверный способ запуска
// субагента (sessionID чужой сессии инструмент не принимает).
//
// Чат создаётся один раз, его id хранится в базе (таблица bug_chat_sessions,
// миграция 062) и дальше просто продолжается новым заданием.
//
// Модуль без сети по умолчанию: клиент OpenCode подставляется параметром, как
// в ensureWorkSession (tools/bug-pack.mjs), поэтому правила проверяются тестами
// без настоящей службы.

export const ANALYSIS_CHATS = Object.freeze([
  {key: 'analysis-1', title: 'Разбор номер один', agent: 'plan'},
  {key: 'analysis-2', title: 'Разбор номер два', agent: 'plan'},
  {key: 'analysis-3', title: 'Разбор номер три', agent: 'plan'},
  {key: 'analysis-4', title: 'Разбор номер четыре', agent: 'plan'},
  {key: 'analysis-5', title: 'Разбор номер пять', agent: 'plan'},
]);

// Слоты авторазбора: пять постоянных чатов агента plan.
export const ANALYSIS_KEYS = Object.freeze([
  'analysis-1', 'analysis-2', 'analysis-3', 'analysis-4', 'analysis-5',
]);
// Сколько разборов идёт одновременно, если настройка не задана (жалоба №78).
export const ANALYSIS_SLOTS = ANALYSIS_KEYS.length;

export function chatByKey(key) {
  return ANALYSIS_CHATS.find(chat => chat.key === key) || null;
}

// id чата из базы. Нет таблицы (миграция не накатана) — null: разбор тогда
// просто не начинается, а служба не падает.
export async function readChatSession(pool, workspace, key) {
  try {
    const {rows} = await pool.query(
      'SELECT session_id FROM bug_chat_sessions WHERE workspace_id=$1 AND chat_key=$2',
      [workspace, key],
    );
    return rows[0]?.session_id || null;
  } catch (error) {
    if (error?.code === '42P01' || error?.code === '42703') return null;
    throw error;
  }
}

async function writeChatSession(pool, workspace, key, sessionId) {
  await pool.query(
    `INSERT INTO bug_chat_sessions(workspace_id, chat_key, session_id, updated_at)
     VALUES ($1,$2,$3,now())
     ON CONFLICT (workspace_id, chat_key) DO UPDATE
        SET session_id=EXCLUDED.session_id, updated_at=now()`,
    [workspace, key, sessionId],
  );
}

// Постоянный чат: берём сохранённый, если он ещё существует; иначе создаём
// ровно один новый и запоминаем. Удалённый чат — не сбой, а повод поднять его
// заново с тем же названием.
export async function ensureChat(pool, workspace, key, {api = null, create = null} = {}) {
  const chat = chatByKey(key);
  if (!chat) throw new Error(`неизвестный чат разбора: ${key}`);
  const saved = await readChatSession(pool, workspace, key);
  if (saved) {
    try {
      if (!api) return saved;
      await api('GET', `/api/session/${saved}`);
      return saved;
    } catch (error) {
      if (!/HTTP 404/.test(String(error?.message || ''))) {
        // Служба недоступна — не создаём второй чат вслепую.
        throw error;
      }
    }
  }
  if (typeof create !== 'function') throw new Error(`чат «${chat.title}» не создан: нет клиента OpenCode`);
  const sessionId = await create(chat.title, undefined, undefined, chat.agent);
  try {
    await writeChatSession(pool, workspace, key, sessionId);
  } catch (error) {
    // id не сохранился (например, миграция ещё не накатана): созданный чат
    // сразу убираем, иначе каждый тик плодит пустой «Разбор номер один».
    if (api) await api('DELETE', `/api/session/${sessionId}`).catch(() => {});
    throw error;
  }
  return sessionId;
}

// Все постоянные чаты одним вызовом: {key: sessionId}.
export async function ensureAllChats(pool, workspace, options = {}) {
  const out = {};
  for (const chat of ANALYSIS_CHATS) out[chat.key] = await ensureChat(pool, workspace, chat.key, options);
  return out;
}
