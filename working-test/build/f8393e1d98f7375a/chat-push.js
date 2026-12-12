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
  // Сервер сказал, что подписка этого человека отвергнута push-сервисом
  // (ответ 410): такую подписку надо пересоздать, а не регистрировать заново.
  let deadOnServer = false;
  // Человек выключил уведомления сам (кнопка «выключить»). Автовосстановление
  // не должно включать их обратно против воли.
  let switchedOff = false;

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
    deadOnServer = data.pushDead === true;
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

  // Подписка браузера годится, только если создана с текущим ключом сервера.
  // Подписка с чужим (или неизвестным) ключом выглядит рабочей, но push-сервис
  // отвечает на неё 410 — и уведомления не приходят никогда. Дефект живого
  // канала 02.12.2026: телефон показывал «включено», на сервере подписок ноль.
  function sameKey(subscription, base64) {
    const current = subscription && subscription.options && subscription.options.applicationServerKey;
    if (!current) return false;
    let have;
    try { have = new Uint8Array(current); } catch (error) { return false; }
    const want = keyBytes(base64);
    if (have.length !== want.length) return false;
    let diff = 0;
    for (let i = 0; i < want.length; i++) diff |= have[i] ^ want[i];
    return diff === 0;
  }

  // Регистрация подписки на сервере. Всегда, даже если подписка уже была:
  // сервер мог потерять строку (410/404, чистка, смена базы), и тогда телефон
  // остаётся «включённым», а уведомления не приходят.
  function register(subscription) {
    return api('POST', '/api/v1/chat/push', { type: 'subscribe', subscription: subscriptionBody(subscription) });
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
      // Разрешение ещё не выдано — включать нечего и спрашивать без нажатия
      // нельзя (браузеры требуют действия человека).
      if (root.Notification.permission !== 'granted') return set('default');
      if (switchedOff) return set('default');
      // Браузер вправе потерять подписку сам (сброс push-токена, чистка данных,
      // обновление системы), а разрешение при этом остаётся выданным. Молча
      // создаём подписку заново: иначе «один раз включил» превращается в
      // «уведомления сами отключились» (жалоба владельца 1.17.30).
      if (!subscription) return enable(true);
      // Подписка с чужим ключом или отвергнутая push-сервисом бесполезна:
      // пересоздаём её молча (разрешение уже выдано, спрашивать не нужно).
      if (!sameKey(subscription, key) || await refreshDead()) return enable(true);
      // Подписка есть и ключ совпадает — но на сервере строки может уже не быть.
      // Возвращаем её сами, иначе «включено» на телефоне и тишина на сервере.
      try { await register(subscription); } catch (error) { /* нет сети — повторим при следующем открытии */ }
      return set('enabled');
    } catch (error) {
      // Сеть или сервер недоступны — оставляем прежнее состояние, но не врём
      // про «включено», если разрешение ещё не выдано.
      return set(root.Notification.permission === 'granted' ? state : 'default');
    }
  }

  // Признак «подписку отверг push-сервис» нельзя запоминать на весь сеанс:
  // приложение живёт на телефоне неделями, подписка умирает позже — и тогда
  // телефон показывает «включено», а уведомления молча не приходят. Один
  // короткий запрос при открытии чата дешевле тишины в уведомлениях.
  async function refreshDead() {
    try {
      const data = await api('GET', '/api/v1/chat?limit=1');
      deadOnServer = data.pushDead === true;
    } catch (error) { /* нет сети — остаётся прежнее знание */ }
    return deadOnServer;
  }

  // force=true — подписка точно мертва (сервер только что получил на неё 410):
  // пересоздаём её, даже если ключ совпадает. Иначе телефон навсегда остаётся
  // с недействительным endpoint, а сервер каждый раз его удаляет.
  async function enable(force) {
    if (!supported() || iosWithoutInstall()) return set('unsupported');
    // Человек нажал «включить» — прежний явный отказ больше не действует.
    switchedOff = false;
    const permission = await root.Notification.requestPermission();
    if (permission !== 'granted') return set(permission === 'denied' ? 'denied' : 'default');
    const key = await ensureKey();
    if (!key) return set('disabled');
    const registration = await root.navigator.serviceWorker.ready;
    let subscription = await registration.pushManager.getSubscription();
    if (subscription && (force === true || !sameKey(subscription, key))) {
      // Подписка от прежнего ключа или уже отвергнутая push-сервисом:
      // пользоваться ею нельзя, push-сервис ответит на неё 410.
      try { await subscription.unsubscribe(); } catch (error) { /* уже снята */ }
      subscription = null;
    }
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: keyBytes(key)
      });
    }
    try {
      await register(subscription);
      // Сервер принял подписку — прежний признак «мертва» больше не действует.
      deadOnServer = false;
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
    switchedOff = true;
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

  // Сервис-воркер сообщает о новой подписке (событие pushsubscriptionchange):
  // браузер перевыпустил её сам, старый endpoint уже мёртв. Регистрируем новый,
  // иначе сервер продолжит слать на старый и получит 410.
  try {
    if (root.navigator && root.navigator.serviceWorker
      && typeof root.navigator.serviceWorker.addEventListener === 'function') {
      root.navigator.serviceWorker.addEventListener('message', function (event) {
        const data = event && event.data;
        if (!data || data.type !== 'chat-push-resubscribe' || !data.subscription) return;
        register(data.subscription).catch(function () { /* зарегистрируем при следующем открытии */ });
      });
    }
  } catch (error) { /* без service worker подписки и не было */ }

  root.wtChatPush = { enable, disable, status, probe };
  console.log('[chat-push] ✅ Подписка на уведомления готова');
})(typeof window !== 'undefined' ? window : globalThis);
