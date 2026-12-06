// Жалоба №85 (06.12.2026): после возврата APK из фона «нет связи с сервером,
// ошибки везде», помогает только перезапуск. Причина: страница и служба
// фоновых уведомлений продлевают один и тот же сеанс, сервер отзывает старую
// пару, и страница остаётся с отозванным токеном. Продление 401 молча
// проглатывалось (catch (_) {}), поэтому запросы вечно получали 401.
//
// Тест исполняет настоящий файл 05-authentication.js в vm: проверяем, что
//  1) 401 от /auth/refresh очищает сеанс и показывает вход с понятным текстом;
//  2) сетевой сбой при продлении оставляет сеанс (офлайн — не выход);
//  3) свежая пара из оболочки APK принимается без сети;
//  4) сеанс другого пользователя из оболочки не подменяет вход;
//  5) автовход берёт свежую пару оболочки и не ходит в сеть.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

// Проверяем тот самый файл, который уходит в сборку, а не его копию.
const file = fileURLToPath(new URL('./05-authentication.js', import.meta.url));
const source = readFileSync(file, 'utf8');
const PROFILE = { uid: 'uid-85', nickname: 'Илья', role: 'admin', status: 'active', deleted: false };

function harness({ storage = {}, shell = null, fetchImpl } = {}) {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, { style: {}, textContent: '', value: '' });
    return nodes.get(id);
  };
  const map = new Map(Object.entries(storage));
  const localStorage = {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
  };
  const calls = [];
  const window = {
    localStorage,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
  };
  if (shell) window.SamosvalShell = shell;
  const document = {
    readyState: 'complete',
    addEventListener() {},
    getElementById: id => node(id),
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => ({ style: {}, append() {} }),
  };
  const context = vm.createContext({
    console, JSON, Date, Math, Promise, Number, String, Object, Array, Error,
    setTimeout: () => 0,
    clearTimeout() {},
    document, window, localStorage,
    navigator: { userAgent: 'test', platform: 'test' },
    fetch: async (url, options) => {
      calls.push(String(url));
      if (!fetchImpl) throw TypeError('Failed to fetch');
      return fetchImpl(url, options);
    },
    WORKING_TEST_UBUNTU_API_BASE: 'https://api.test',
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
  });
  // Внутренние функции файла живут в общей области видимости сборки: чтобы
  // дотянуться до них из теста, дописываем экспорт в тот же скрипт.
  vm.runInContext(source + '\n;globalThis.__authTest={wtAuthUser,wtRefreshSession,wtResumeStoredSession,wtClearSession,wtStoreSession,wtSessionNow:()=>wtSession};', context, { filename: file });
  return { context, api: context.__authTest, nodes, calls, storage: map };
}

const reply = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

function expiredPage(extra = {}) {
  const harnessed = harness(extra);
  harnessed.api.wtStoreSession({
    profile: PROFILE,
    accessToken: 'old-access',
    refreshToken: 'old-refresh',
    expiresAt: Date.now() - 1000,
  });
  return harnessed;
}

test('№85: 401 при продлении очищает сеанс и показывает вход «Сеанс истёк»', async () => {
  const { api, nodes, storage } = expiredPage({
    fetchImpl: async () => reply({ error: 'invalid-session' }, 401),
  });
  const token = await api.wtAuthUser().getIdToken(true);
  assert.equal(token, '', 'мёртвый токен не возвращается в запросы');
  assert.equal(api.wtSessionNow(), null, 'сеанс очищен');
  assert.equal(storage.has('wt_refresh_token'), false, 'отозванный refresh-токен удалён');
  assert.equal(nodes.get('authOverlay').style.display, 'flex', 'показан экран входа');
  assert.match(nodes.get('authError').textContent, /Сеанс истёк/, 'человек видит понятную причину');
});

test('№85: сетевой сбой при продлении оставляет сеанс — это офлайн, а не выход', async () => {
  const { api, storage } = expiredPage({
    fetchImpl: async () => { throw TypeError('Failed to fetch'); },
  });
  const token = await api.wtAuthUser().getIdToken(true);
  assert.equal(token, 'old-access', 'старый токен остаётся для офлайн-режима');
  assert.ok(api.wtSessionNow(), 'сеанс не очищен из-за отсутствия сети');
  assert.equal(storage.get('wt_refresh_token'), 'old-refresh', 'refresh-токен сохранён');
});

test('№85: свежая пара из оболочки APK принимается без сети', async () => {
  const shell = {
    getSession: () => JSON.stringify({
      accessToken: 'shell-access', refreshToken: 'shell-refresh',
      expiresAt: Date.now() + 10 * 60 * 1000, uid: PROFILE.uid,
    }),
  };
  const { api, calls, storage } = expiredPage({ shell });
  const token = await api.wtAuthUser().getIdToken(true);
  assert.equal(token, 'shell-access', 'запросы идут с токеном, который продлила служба');
  assert.equal(calls.length, 0, 'сеть для продления не нужна');
  assert.equal(storage.get('wt_refresh_token'), 'shell-refresh', 'новая пара сохранена у страницы');
  assert.equal(storage.get('wt_access_token'), 'shell-access');
});

test('№85: сеанс другого пользователя из оболочки не подменяет вход', async () => {
  const shell = {
    getSession: () => JSON.stringify({
      accessToken: 'stranger-access', refreshToken: 'stranger-refresh',
      expiresAt: Date.now() + 30 * 60 * 1000, uid: 'uid-other',
    }),
  };
  const { api, storage } = harness({ shell });
  api.wtStoreSession({
    profile: PROFILE, accessToken: 'page-access', refreshToken: 'page-refresh',
    expiresAt: Date.now() + 10 * 60 * 1000,
  });
  const token = await api.wtAuthUser().getIdToken(false);
  assert.equal(token, 'page-access', 'работает сеанс страницы');
  assert.equal(storage.get('wt_access_token'), 'page-access', 'чужой токен не подставлен');
});

test('№85: автовход берёт свежую пару оболочки и не ходит в сеть', () => {
  const shell = {
    getSession: () => JSON.stringify({
      accessToken: 'shell-access', refreshToken: 'shell-refresh',
      expiresAt: Date.now() + 10 * 60 * 1000, uid: PROFILE.uid,
    }),
  };
  const { api, calls } = harness({
    shell,
    storage: {
      wt_user_profile: JSON.stringify(PROFILE),
      wt_access_token: 'stale-access',
      wt_refresh_token: 'stale-refresh',
      wt_access_expires: String(Date.now() - 1000),
    },
    fetchImpl: async () => reply({ error: 'invalid-session' }, 401),
  });
  api.wtResumeStoredSession();
  assert.equal(api.wtSessionNow().accessToken, 'shell-access', 'сеанс собран из пары оболочки');
  assert.equal(calls.length, 0, 'вход не ждёт сеть');
});

test('№85: автовход с отозванным сеансом показывает вход с причиной', async () => {
  const { api, nodes, storage } = harness({
    storage: {
      wt_user_profile: JSON.stringify(PROFILE),
      wt_access_token: 'old-access',
      wt_refresh_token: 'old-refresh',
      wt_access_expires: String(Date.now() - 1000),
    },
    fetchImpl: async () => reply({ error: 'invalid-session' }, 401),
  });
  api.wtResumeStoredSession();
  for (let i = 0; i < 50 && api.wtSessionNow(); i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(api.wtSessionNow(), null, 'сеанс очищен');
  assert.equal(storage.has('wt_refresh_token'), false, 'токены удалены');
  assert.equal(nodes.get('authOverlay').style.display, 'flex', 'показан вход');
  assert.match(nodes.get('authError').textContent, /Сеанс истёк/, 'причина названа');
});
