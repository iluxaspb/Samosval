// Постоянные чаты разбора (решение владельца 05.12.2026): пять чатов, у
// каждого агента свой. Проверяем состав, повторное использование сохранённого
// чата и создание ровно одного нового, когда старый удалён.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ANALYSIS_CHATS, CHIEF_KEY, HELPER_KEYS, PACK_HELPER_KEYS, chatByKey, ensureChat, ensureAllChats,
} from './bug-chats.mjs';

test('пять чатов разбора: названия и агенты — как просил владелец', () => {
  assert.deepEqual(ANALYSIS_CHATS.map(chat => chat.title), [
    'Разбор номер один',
    'Агент по разбору номер один',
    'Агент по разбору номер два',
    'Агент по разбору жалоб номер один',
    'Агент по разбору жалоб номер два',
  ]);
  assert.equal(ANALYSIS_CHATS.length, 5, 'ровно пять чатов, не больше');
  assert.equal(chatByKey(CHIEF_KEY).agent, 'plan', 'бригадир — plan: он не правит файлы');
  for (const key of [...HELPER_KEYS, ...PACK_HELPER_KEYS]) {
    assert.equal(chatByKey(key).agent, 'explore', `${key}: помощник только читает`);
  }
  assert.deepEqual(HELPER_KEYS, ['analysis-helper-1', 'analysis-helper-2']);
  assert.deepEqual(PACK_HELPER_KEYS, ['pack-helper-1', 'pack-helper-2']);
});

test('ensureChat: сохранённый чат продолжается, новый не создаётся', async () => {
  const calls = [];
  const pool = {
    query: async (sql, args) => {
      calls.push({sql: String(sql), args});
      if (/FROM bug_chat_sessions/.test(sql)) return {rows: [{session_id: 'ses_saved'}]};
      return {rows: [], rowCount: 0};
    },
  };
  const api = async (method, pathname) => {
    assert.equal(method, 'GET');
    assert.match(pathname, /ses_saved/);
    return {data: {id: 'ses_saved'}};
  };
  const created = [];
  const id = await ensureChat(pool, 'ws', CHIEF_KEY, {api, create: async (...args) => created.push(args)});
  assert.equal(id, 'ses_saved');
  assert.equal(created.length, 0, 'второй чат не создаётся');
  assert.equal(calls.some(call => /INSERT INTO bug_chat_sessions/.test(call.sql)), false);
});

test('ensureChat: удалённый чат поднимается заново с тем же названием', async () => {
  const written = [];
  const pool = {
    query: async (sql, args) => {
      if (/FROM bug_chat_sessions/.test(sql)) return {rows: [{session_id: 'ses_gone'}]};
      if (/INSERT INTO bug_chat_sessions/.test(sql)) { written.push(args); return {rowCount: 1}; }
      return {rows: [], rowCount: 0};
    },
  };
  const api = async () => { throw new Error('OpenCode GET /api/session/ses_gone: HTTP 404 — not found'); };
  const created = [];
  const id = await ensureChat(pool, 'ws', 'analysis-helper-1', {
    api,
    create: async (title, directory, _api, agent) => {
      created.push({title, agent});
      return 'ses_new';
    },
  });
  assert.equal(id, 'ses_new');
  assert.deepEqual(created, [{title: 'Агент по разбору номер один', agent: 'explore'}]);
  assert.deepEqual(written[0], ['ws', 'analysis-helper-1', 'ses_new'], 'новый id запомнен');
});

test('ensureChat: служба недоступна — второй чат вслепую не создаётся', async () => {
  const pool = {
    query: async (sql) => {
      if (/FROM bug_chat_sessions/.test(sql)) return {rows: [{session_id: 'ses_saved'}]};
      return {rows: [], rowCount: 0};
    },
  };
  const api = async () => { throw new Error('OpenCode GET: HTTP 502 — gateway'); };
  await assert.rejects(() => ensureChat(pool, 'ws', CHIEF_KEY, {api, create: async () => 'ses_new'}));
});

test('ensureAllChats: ровно пять чатов, по одному на роль', async () => {
  const pool = {
    query: async (sql, args) => {
      if (/FROM bug_chat_sessions/.test(sql)) return {rows: [{session_id: 'ses_' + args[1]}]};
      return {rows: [], rowCount: 0};
    },
  };
  const chats = await ensureAllChats(pool, 'ws', {api: null, create: null});
  assert.equal(Object.keys(chats).length, 5);
  for (const chat of ANALYSIS_CHATS) assert.equal(chats[chat.key], 'ses_' + chat.key);
});

// 05.12.2026: на живой базе таблица ещё не была создана, и каждый тик службы
// создавал пустой «Разбор номер один» — id не сохранялся, а чат оставался.
// Теперь созданный чат сразу убирается, если id не записался.
test('ensureChat: id не сохранился — пустой чат убирается, ошибка видна', async () => {
  const deleted = [];
  const pool = {
    query: async (sql) => {
      if (/FROM bug_chat_sessions/.test(sql)) return {rows: []};
      if (/INSERT INTO bug_chat_sessions/.test(sql)) throw new Error('relation "bug_chat_sessions" does not exist');
      return {rows: [], rowCount: 0};
    },
  };
  const api = async (method, pathname) => {
    assert.equal(method, 'DELETE');
    deleted.push(pathname);
    return {ok: true};
  };
  await assert.rejects(
    () => ensureChat(pool, 'ws', CHIEF_KEY, {api, create: async () => 'ses_empty'}),
    /bug_chat_sessions/,
  );
  assert.deepEqual(deleted, ['/api/session/ses_empty'], 'пустой чат удалён');
});
