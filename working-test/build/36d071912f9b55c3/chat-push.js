// Подписка на Web Push для общего чата (Web Push + VAPID, без Firebase).
//
// Договор — docs/superpowers/specs/2026-12-02-chat-design.md: ключ отдаёт
// GET /api/v1/chat (поле pushPublicKey), подписка уходит на
// POST /api/v1/chat/push {type:'subscribe'}. Если ключей на сервере нет —
// ответ 503 push-disabled, кнопка показывает «не настроено», чат работает.
//
// status() синхронный (его ждёт кнопка «🔔»): состояние обновляет probe(),
// а об изменении модуль сообщает событием wt-chat-push-state на document.
(function (root) {
  'use strict';

  let state = 'default';   // 'enabled'|'denied'|'default'|'unsupported'|'disabled'
  let publicKey = '';
  let keyChecked = false;

  function set(value) {
    state = value;
    try { document.dispatchEvent(new CustomEvent('wt-chat-push-state', { detail: { state: value } })); } catch (error) { /* без события */ }
    return state;
  }

  function supported() {
    return !!root.navigator && 'serviceWorker' in root.navigator
      && 'PushManager' in root && 'Notification' in root;
  }

  // На iPhone push работает только у приложения, добавленного на «Домой»:
  // в обычной вкладке Safari разрешения на уведомления нет.
  function iosWithoutInstall() {
    const ua = String(root.navigator && root.navigator.userAgent || '');
    const ios = /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && 'ontouchend' in document);
    if (!ios) return false;
    const standalone = (root.navigator && root.navigator.standalone === true)
      || !!(root.matchMedia && root.matchMedia('(display-mode: standalone)').matches);
    return !standalone;
  }

  function apiBase() {
    const base = typeof nasApiBase === 'function' ? String(nasApiBase() || '') : '';
    return base.replace(/\/+$/, '');
  }

  async function token() {
    const user = typeof wtAuthUser === 'function' ? wtAuthUser() : null;
    if (!user || typeof user.getIdToken !== 'function') {
      throw Object.assign(Error('Нужен вход в приложение'), { code: 'no-session' });
    }
    const value = await user.getIdToken();
    if (!value) throw Object.assign(Error('Нужен вход в приложение'), { code: 'no-session' });
    return value;
  }

  async function api(method, path, body) {
    const base = apiBase();
    if (!base) throw Object.assign(Error('Не настроен адрес сервера'), { code: 'no-api-base' });
    const value = await token();
    const headers = { Authorization: 'Bearer ' + value };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let response;
    try {
      response = await fetch(base + path, {
        method: method,
        headers: headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer'
      });
    } catch (error) {
      throw Object.assign(Error('Нет связи с сервером'), { code: 'network' });
    }
    let payload = null;
    try { payload = await response.json(); } catch (error) { payload = null; }
    if (!response.ok) {
      const code = payload && typeof payload.error === 'string' ? payload.error : 'http-' + response.status;
      throw Object.assign(Error(code), { code: code, status: response.status });
    }
    return payload || {};
  }

  // Публичный VAPID-ключ сервера. Спрашиваем один раз за сеанс: он не меняется,
  // пока сервер не перевыпустит ключи.
  async function ensureKey() {
    if (keyChecked) return publicKey;
    const data = await api('GET', '/api/v1/chat?limit=1');
    publicKey = typeof data.pushPublicKey === 'string' ? data.pushPublicKey : '';
    keyChecked = true;
    return publicKey;
  }

  // Ключ приходит в base64url, а PushManager ждёт Uint8Array.
  function keyBytes(base64) {
    const clean = String(base64 || '').replace(/-/g, '+').replace(/_/g, '/');
    const padded = clean + '='.repeat((4 - clean.length % 4) % 4);
    const raw = root.atob(padded);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes;
  }

  function subscriptionBody(subscription) {
    return typeof subscription.toJSON === 'function' ? subscription.toJSON() : subscription;
  }

  // Обновить состояние без разрешения на уведомления: нужно, чтобы кнопка
  // сразу показывала правду (включено / не настроено / нет установки).
  async function probe() {
    if (!supported() || iosWithoutInstall()) return set('unsupported');
    if (root.Notification.permission === 'denied') return set('denied');
    try {
      const key = await ensureKey();
      if (!key) return set('disabled');
      const registration = await root.navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription();
      return set(subscription && root.Notification.permission === 'granted' ? 'enabled' : 'default');
    } catch (error) {
      // Сеть или сервер недоступны — оставляем прежнее состояние, но не врём
      // про «включено», если разрешение ещё не выдано.
      return set(root.Notification.permission === 'granted' ? state : 'default');
    }
  }

  async function enable() {
    if (!supported() || iosWithoutInstall()) return set('unsupported');
    const permission = await root.Notification.requestPermission();
    if (permission !== 'granted') return set(permission === 'denied' ? 'denied' : 'default');
    const key = await ensureKey();
    if (!key) return set('disabled');
    const registration = await root.navigator.serviceWorker.ready;
    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: keyBytes(key)
      });
    }
    try {
      await api('POST', '/api/v1/chat/push', { type: 'subscribe', subscription: subscriptionBody(subscription) });
    } catch (error) {
      if (error && error.code === 'push-disabled') {
        // Сервер без VAPID-ключей: подписка браузера бесполезна, снимаем её.
        try { await subscription.unsubscribe(); } catch (ignore) { /* уже снята */ }
        return set('disabled');
      }
      throw error;
    }
    return set('enabled');
  }

  async function disable() {
    try {
      const registration = await root.navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription();
      if (subscription) {
        try {
          // Шлём и полную подписку, и endpoint: маршрут сервера принимает
          // `subscription`, а хранилище снимает подписку по её endpoint.
          await api('POST', '/api/v1/chat/push', {
            type: 'unsubscribe',
            subscription: subscriptionBody(subscription),
            endpoint: subscription.endpoint
          });
        } catch (error) { /* сервер уберёт подписку сам после 404/410 */ }
        try { await subscription.unsubscribe(); } catch (error) { /* уже снята */ }
      }
    } catch (error) { /* без service worker подписки и не было */ }
    set('default');
  }

  function status() { return state; }

  root.wtChatPush = { enable, disable, status, probe };
  console.log('[chat-push] ✅ Подписка на уведомления готова');
})(typeof window !== 'undefined' ? window : globalThis);
