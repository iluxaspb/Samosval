// Постоянные чаты разбора жалоб (решение владельца 05.12.2026).
//
// Было: на каждую жалобу создавался новый чат «Разбор жалобы №N», а он ещё
// поднимал субагента отдельным чатом. За день в списке сессий появлялись
// десятки «Разбор жалобы №68» и безымянных explore-чатов.
//
// Стало: пять постоянных чатов, у каждого агента свой. Чат создаётся один раз,
// его id хранится в базе (таблица bug_chat_sessions, миграция 062) и дальше
// просто продолжается новым заданием.
//
//   analysis-chief    «Разбор номер один»                  plan    — бригадир:
//                     проверяет причину по коду и выдаёт итог;
//   analysis-helper-1 «Агент по разбору номер один»         explore — ищет причину;
//   analysis-helper-2 «Агент по разбору номер два»          explore — ищет причину;
//   pack-helper-1     «Агент по разбору жалоб номер один»   explore — пачка;
//   pack-helper-2     «Агент по разбору жалоб номер два»    explore — пачка.
//
// Модуль без сети по умолчанию: клиент OpenCode подставляется параметром, как
// в ensureWorkSession (tools/bug-pack.mjs), поэтому правила проверяются тестами
// без настоящей службы.

export const ANALYSIS_CHATS = Object.freeze([
  {key: 'analysis-chief', title: 'Разбор номер один', agent: 'plan'},
  {key: 'analysis-helper-1', title: 'Агент по разбору номер один', agent: 'explore'},
  {key: 'analysis-helper-2', title: 'Агент по разбору номер два', agent: 'explore'},
  {key: 'pack-helper-1', title: 'Агент по разбору жалоб номер один', agent: 'explore'},
  {key: 'pack-helper-2', title: 'Агент по разбору жалоб номер два', agent: 'explore'},
]);

export const CHIEF_KEY = 'analysis-chief';
export const HELPER_KEYS = Object.freeze(['analysis-helper-1', 'analysis-helper-2']);
export const PACK_HELPER_KEYS = Object.freeze(['pack-helper-1', 'pack-helper-2']);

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

// Все пять чатов одним вызовом: {key: sessionId}.
export async function ensureAllChats(pool, workspace, options = {}) {
  const out = {};
  for (const chat of ANALYSIS_CHATS) out[chat.key] = await ensureChat(pool, workspace, chat.key, options);
  return out;
}
