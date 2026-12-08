// Общий чат бригады: лента, отправка текста и файлов.
//
// Сам чат — окно поверх текущего экрана (features/chat-window.js): вылетает из
// плавающей иконки и сворачивается обратно. Здесь живёт только содержимое —
// лента, поле ввода и сеть. Окно сообщает о своём состоянии событием
// wt-chat-window, лента по нему включает и выключает опрос.
//
// Договор с сервером — docs/superpowers/specs/2026-12-02-chat-design.md:
// один общий чат, до 5 вложений в сообщении, файл до 50 МБ. Чтение — только
// опросом раз в 3 секунды (никакого второго источника правды), и только когда
// окно чата открыто и приложение на экране. Push-подписка живёт отдельно
// в features/chat-push.js: здесь только кнопка «🔔» и её подпись.
//
// Права как у остальных вкладок: видимость — hasTabAccess('chat'), запись —
// hasPermission('chat_write'). Наблюдатель видит ленту, но без поля ввода.
(function (root) {
  'use strict';

  const POLL_MS = 3000;              // опрос ленты, пока чат открыт
  const PAGE_LIMIT = 50;             // сколько сообщений просим за раз
  const MAX_TEXT = 4000;             // предел текста, как у сервера
  const MAX_ATTACH = 5;              // вложений в одном сообщении
  const MAX_FILE = 52428800;         // 50 МБ — предел одного файла
  const UPLOAD_TIMEOUT = 300000;     // 5 минут на большой файл
  const BLOB_LIMIT = 60;             // сколько превью держим в памяти
  const MSK_OFFSET = 3 * 60 * 60 * 1000; // Москва = UTC+3, без перехода
  // Подписи кнопки уведомлений по состоянию push-подписки.
  const PUSH_LABELS = {
    enabled: ['🔔', 'Уведомления включены — нажмите, чтобы проверить'],
    default: ['🔔', 'Включить уведомления'],
    denied: ['🔕', 'Уведомления запрещены в настройках браузера'],
    disabled: ['🔕', 'Уведомления не настроены на сервере'],
    unsupported: ['🔕', 'Уведомления недоступны: откройте приложение с экрана «Домой»']
  };

  let messages = [];       // лента по возрастанию времени
  let lastId = '';         // id последнего сообщения — курсор опроса
  let readAt = '';         // до какого времени сервер считает прочитанным
  let readMark = '';       // что уже отправили в «прочитано» (без повторов)
  let unread = 0;
  let loaded = false;      // первая загрузка ленты состоялась
  let loading = false;     // запрос ленты уже идёт
  let shown = false;       // чат открыт: лента на экране и опрос идёт
  let sending = false;
  let pollTimer = 0;
  let pendingFiles = [];   // выбранные файлы, ещё не загруженные
  let staged = [];         // уже загруженные вложения (после сбоя отправки)
  // Один id на все попытки отправки: если сервер записал сообщение, а ответ
  // не дошёл, повтор с тем же id вернёт уже созданное, а не создаст дубль.
  let draftId = '';
  const blobs = new Map(); // id вложения → objectURL превью

  // ===================== мелкие помощники =====================

  function byId(id) { return document.getElementById(id); }

  function text(value) { return value === null || value === undefined ? '' : String(value); }

  function pad(value) { return String(value).padStart(2, '0'); }

  function toast(message, isError) {
    const safe = typeof escapeHtml === 'function' ? escapeHtml(message) : message;
    if (typeof showToastEl === 'function') {
      try { showToastEl(safe, !!isError); return; } catch (error) { /* панель недоступна */ }
    }
  }

  function fail(message) {
    if (typeof showError === 'function') {
      try { showError(message); return; } catch (error) { /* панель недоступна */ }
    }
    toast(message, true);
  }

  function canWrite() {
    return typeof hasPermission === 'function' && hasPermission('chat_write');
  }

  function hasAccess() {
    return typeof hasTabAccess === 'function' && hasTabAccess('chat');
  }

  function isAdmin() {
    return typeof canAdmin === 'function' && canAdmin();
  }

  function uuid() {
    const api = root.crypto;
    if (api && typeof api.randomUUID === 'function') return api.randomUUID();
    const bytes = new Uint8Array(16);
    if (api && typeof api.getRandomValues === 'function') api.getRandomValues(bytes);
    else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
    let hex = '';
    for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-'
      + hex.slice(16, 20) + '-' + hex.slice(20);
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

  // JSON-запрос к чату: тот же порядок, что у жалоб и админки (bug-report.js).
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

  // Время сообщений хранится в UTC, показываем по Москве (UTC+3 без перехода).
  function msk(iso) {
    const time = Date.parse(text(iso));
    return isFinite(time) ? new Date(time + MSK_OFFSET) : null;
  }

  function timeText(iso) {
    const date = msk(iso);
    return date ? pad(date.getUTCHours()) + ':' + pad(date.getUTCMinutes()) : '';
  }

  function dayText(iso) {
    const date = msk(iso);
    return date ? pad(date.getUTCDate()) + '.' + pad(date.getUTCMonth() + 1) + '.' + date.getUTCFullYear() : '';
  }

  function dayLabel(iso) {
    const date = msk(iso);
    if (!date) return '';
    const now = new Date(Date.now() + MSK_OFFSET);
    const today = now.getUTCFullYear() + '-' + pad(now.getUTCMonth() + 1) + '-' + pad(now.getUTCDate());
    const key = date.getUTCFullYear() + '-' + pad(date.getUTCMonth() + 1) + '-' + pad(date.getUTCDate());
    if (key === today) return 'Сегодня';
    return dayText(iso);
  }

  function sizeText(bytes) {
    const value = Number(bytes) || 0;
    if (value >= 1024 * 1024) return (Math.round(value / (1024 * 1024) * 10) / 10).toString().replace('.', ',') + ' МБ';
    if (value >= 1024) return Math.round(value / 1024) + ' КБ';
    return value + ' Б';
  }

  function isImage(mime) { return /^image\//.test(text(mime)); }

  // ===================== состояние вкладки =====================

  function setStatus(message, isError) {
    const node = byId('chatStatus');
    if (!node) return;
    node.textContent = message || '';
    node.classList.toggle('is-error', !!isError);
  }

  // Цифра на плавающей иконке (chat-bubble.js) питается этим числом: событие
  // избавляет иконку от второго источника правды. Значка в нижнем меню больше
  // нет — кнопка «Чат» оттуда убрана вместе с переездом чата в окно.
  function setUnread(count) {
    const value = Math.max(0, Math.floor(Number(count) || 0));
    try {
      document.dispatchEvent(new CustomEvent('wt-chat-unread', { detail: { unread: value } }));
    } catch (error) { /* старый браузер без CustomEvent — иконка спросит сама */ }
  }

  function paintPermission() {
    const writable = canWrite();
    const composer = byId('chatComposer');
    const note = byId('chatReadOnly');
    if (composer) composer.hidden = !writable;
    if (note) note.hidden = writable;
  }

  function paintPush() {
    const button = byId('chatNotify');
    if (!button) return;
    const push = root.wtChatPush;
    const state = push && typeof push.status === 'function' ? push.status() : 'unsupported';
    const item = PUSH_LABELS[state] || PUSH_LABELS.unsupported;
    button.textContent = item[0];
    button.title = item[1];
    button.dataset.state = state;
  }

  // ===================== лента =====================

  function feed() { return byId('chatMessages'); }

  function atBottom() {
    const node = feed();
    if (!node) return true;
    return node.scrollHeight - node.scrollTop - node.clientHeight < 48;
  }

  function scrollBottom() {
    const node = feed();
    if (node) node.scrollTop = node.scrollHeight;
  }

  function byTime(a, b) {
    const left = Date.parse(text(a && a.createdAt));
    const right = Date.parse(text(b && b.createdAt));
    return (isFinite(left) ? left : 0) - (isFinite(right) ? right : 0);
  }

  function canDelete(message) {
    if (!message) return false;
    if (isAdmin()) return true;
    const user = typeof wtAuthUser === 'function' ? wtAuthUser() : null;
    return !!user && !!user.uid && message.authorUid === user.uid;
  }

  function emptyNode() {
    const node = document.createElement('div');
    node.className = 'chat-empty';
    node.textContent = 'Сообщений пока нет. Напишите первым.';
    return node;
  }

  // Превью картинки: файл запрашивается с токеном и превращается в objectURL,
  // потому что <img src> не умеет передавать Authorization. Кэш общий: тот же
  // файл нужен и превью, и кнопке скачивания.
  async function fileUrl(attachment) {
    if (blobs.has(attachment.id)) return blobs.get(attachment.id);
    const base = apiBase();
    if (!base) throw Object.assign(Error('Не настроен адрес сервера'), { code: 'no-api-base' });
    const value = await token();
    let response;
    try {
      response = await fetch(base + '/api/v1/chat/files/' + encodeURIComponent(attachment.id), {
        headers: { Authorization: 'Bearer ' + value },
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer'
      });
    } catch (error) {
      throw Object.assign(Error('Нет связи с сервером'), { code: 'network' });
    }
    if (!response.ok) throw Object.assign(Error('Файл не открылся'), { code: 'http-' + response.status });
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    if (blobs.size >= BLOB_LIMIT) {
      const oldest = blobs.keys().next().value;
      if (oldest) { try { URL.revokeObjectURL(blobs.get(oldest)); } catch (error) { /* уже отозван */ } blobs.delete(oldest); }
    }
    blobs.set(attachment.id, url);
    return url;
  }

  // Скачивание: файл получаем с токеном и отдаём браузеру как вложение.
  async function download(attachment) {
    try {
      const url = await fileUrl(attachment);
      const link = document.createElement('a');
      link.href = url;
      link.download = attachment.name || 'файл';
      document.body.appendChild(link);
      link.click();
      link.remove();
    } catch (error) {
      fail('Файл не открылся: ' + (error && error.message ? error.message : 'ошибка'));
    }
  }

  function openPhoto(attachment) {
    const url = blobs.get(attachment.id);
    if (url) { try { root.open(url, '_blank', 'noopener'); return; } catch (error) { /* скачаем */ } }
    download(attachment);
  }

  function paintAttachments(host, attachment) {
    if (isImage(attachment.mime)) {
      const frame = document.createElement('button');
      frame.type = 'button';
      frame.className = 'chat-photo';
      frame.title = attachment.name || 'Фото';
      const image = document.createElement('img');
      image.alt = attachment.name || 'Фото';
      image.loading = 'lazy';
      frame.appendChild(image);
      frame.addEventListener('click', () => openPhoto(attachment));
      host.appendChild(frame);
      fileUrl(attachment).then(url => { image.src = url; }).catch(() => {
        frame.classList.add('is-broken');
        image.remove();
        frame.appendChild(document.createTextNode('🖼 ' + (attachment.name || 'фото')));
      });
      return;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'chat-file';
    button.title = 'Открыть ' + (attachment.name || 'файл');
    const icon = document.createElement('span');
    icon.textContent = '📄';
    const name = document.createElement('span');
    name.className = 'chat-file-name';
    name.textContent = attachment.name || 'файл';
    const size = document.createElement('span');
    size.className = 'chat-file-size';
    size.textContent = sizeText(attachment.bytes);
    button.append(icon, name, size);
    button.addEventListener('click', () => download(attachment));
    host.appendChild(button);
  }

  function messageNode(message) {
    const node = document.createElement('div');
    node.className = 'chat-msg';
    node.dataset.id = message.id;
    const user = typeof wtAuthUser === 'function' ? wtAuthUser() : null;
    if (user && user.uid && message.authorUid === user.uid) node.classList.add('is-own');

    const head = document.createElement('div');
    head.className = 'chat-msg-head';
    const author = document.createElement('span');
    author.className = 'chat-msg-author';
    author.textContent = message.authorName || 'Без имени';
    const time = document.createElement('span');
    time.className = 'chat-msg-time';
    time.textContent = timeText(message.createdAt);
    head.append(author, time);

    if (canDelete(message)) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'chat-msg-del';
      remove.textContent = '×';
      remove.title = 'Удалить сообщение';
      remove.setAttribute('aria-label', 'Удалить сообщение');
      remove.addEventListener('click', () => removeMessage(message));
      head.appendChild(remove);
    }
    node.appendChild(head);

    if (text(message.body)) {
      const body = document.createElement('div');
      body.className = 'chat-msg-body';
      body.textContent = message.body;
      node.appendChild(body);
    }

    const list = Array.isArray(message.attachments) ? message.attachments : [];
    if (list.length) {
      const host = document.createElement('div');
      host.className = 'chat-attach';
      list.forEach(attachment => { if (attachment && attachment.id) paintAttachments(host, attachment); });
      node.appendChild(host);
    }
    return node;
  }

  function paint() {
    const node = feed();
    if (!node) return;
    node.textContent = '';
    if (!messages.length) { node.appendChild(emptyNode()); return; }
    let day = '';
    for (const message of messages) {
      const label = dayText(message.createdAt);
      if (label && label !== day) {
        day = label;
        const separator = document.createElement('div');
        separator.className = 'chat-day';
        separator.textContent = dayLabel(message.createdAt);
        node.appendChild(separator);
      }
      node.appendChild(messageNode(message));
    }
    scrollBottom();
  }

  // Новые сообщения дописываем в конец: перерисовка ленты заново заставляла бы
  // заново тянуть все превью картинок.
  function append(list) {
    const node = feed();
    if (!node) return;
    const empty = node.querySelector('.chat-empty');
    if (empty) empty.remove();
    // Разделитель дня ставим только если новый день отличается от предыдущего
    // сообщения в ленте.
    const first = list[0];
    const index = first ? messages.findIndex(message => message.id === first.id) : -1;
    let day = index > 0 ? dayText(messages[index - 1].createdAt) : '';
    for (const message of list) {
      const label = dayText(message.createdAt);
      if (label && label !== day) {
        day = label;
        const separator = document.createElement('div');
        separator.className = 'chat-day';
        separator.textContent = dayLabel(message.createdAt);
        node.appendChild(separator);
      }
      node.appendChild(messageNode(message));
    }
  }

  function setProgress(percent, label) {
    const bar = byId('chatProgressBar');
    const textNode = byId('chatProgressText');
    const box = byId('chatProgress');
    if (bar) bar.style.width = Math.max(0, Math.min(100, percent)) + '%';
    if (box) box.hidden = percent >= 100 || percent < 0;
    if (textNode) {
      textNode.textContent = label || '';
      textNode.hidden = !label;
    }
  }

  // ===================== запросы ленты =====================

  async function refresh() {
    if (loading || !hasAccess()) return;
    loading = true;
    try {
      const query = lastId
        ? '?after=' + encodeURIComponent(lastId) + '&limit=' + PAGE_LIMIT
        : '?limit=' + PAGE_LIMIT;
      const data = await api('GET', '/api/v1/chat' + query);
      apply(data);
      setStatus('');
    } catch (error) {
      if (error && (error.code === 'forbidden' || error.code === 'tab-forbidden')) {
        setStatus('Нет доступа к чату', true);
        stop();
      } else if (error && error.code === 'no-session') {
        setStatus('Нужен вход в приложение', true);
      } else {
        setStatus('Нет связи — повторю через 3 секунды', true);
      }
    } finally {
      loading = false;
    }
  }

  function apply(data) {
    const list = (Array.isArray(data.messages) ? data.messages : [])
      .filter(message => message && typeof message.id === 'string');
    if (typeof data.readAt === 'string' && data.readAt) readAt = data.readAt;

    if (!loaded) {
      loaded = true;
      messages = list.slice().sort(byTime);
      paint();
    } else {
      const known = new Set(messages.map(message => message.id));
      const fresh = list.filter(message => !known.has(message.id)).sort(byTime);
      if (fresh.length) {
        const bottom = atBottom();
        messages = messages.concat(fresh).sort(byTime);
        append(fresh);
        if (bottom) scrollBottom();
      }
    }

    if (messages.length) lastId = messages[messages.length - 1].id;
    else if (typeof data.latest === 'string' && data.latest) lastId = data.latest;

    const count = Number(data.unread);
    unread = isFinite(count) ? count : unread;
    // Если последнее сообщение уже отмечено прочитанным, счётчик с сервера
    // мог не обновиться — точку на кнопке всё равно не показываем.
    if (messages.length && readMark && readMark >= messages[messages.length - 1].createdAt) unread = 0;
    setUnread(unread);
    markRead();
  }

  // Прочитано отмечаем только когда лента действительно на экране. Повторно
  // то же время не отправляем: иначе каждый опрос дёргал бы сервер.
  async function markRead() {
    if (!shown || !messages.length) return;
    if (document.visibilityState === 'hidden') return;
    const last = messages[messages.length - 1];
    if (!last || !last.createdAt) return;
    if (readMark && readMark >= last.createdAt) return;
    if (readAt && readAt >= last.createdAt) { readMark = last.createdAt; return; }
    readMark = last.createdAt;
    try {
      const data = await api('POST', '/api/v1/chat/read', { at: last.createdAt });
      if (data && typeof data.readAt === 'string' && data.readAt) readAt = data.readAt;
      unread = 0;
      setUnread(0);
    } catch (error) {
      readMark = ''; // следующий опрос попробует снова
    }
  }

  function start() {
    if (pollTimer) return;
    pollTimer = setInterval(tick, POLL_MS);
  }

  function stop() {
    if (!pollTimer) return;
    clearInterval(pollTimer);
    pollTimer = 0;
  }

  function tick() {
    const tab = byId('tab-chat');
    if (!tab || !tab.classList.contains('active')) { leave(); return; }
    if (document.visibilityState === 'hidden') return;
    refresh();
  }

  // ===================== отправка =====================

  function safeMime(value) {
    const mime = text(value).toLowerCase().split(';')[0].trim();
    return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mime) ? mime : 'application/octet-stream';
  }

  // Загрузка файла: сырое тело, прогресс и таймаут 5 минут (XMLHttpRequest,
  // потому что fetch не даёт прогресс отправки).
  function uploadFile(file, value) {
    return new Promise((resolve, reject) => {
      const id = 'att_' + uuid().replace(/-/g, '');
      const request = new XMLHttpRequest();
      request.open('POST', apiBase() + '/api/v1/chat/files', true);
      request.timeout = UPLOAD_TIMEOUT;
      request.setRequestHeader('Authorization', 'Bearer ' + value);
      request.setRequestHeader('Content-Type', 'application/octet-stream');
      request.setRequestHeader('X-Chat-File-Id', id);
      request.setRequestHeader('X-Chat-File-Name', encodeURIComponent(file.name || 'файл'));
      request.setRequestHeader('X-Chat-File-Mime', safeMime(file.type));
      request.setRequestHeader('X-Chat-File-Bytes', String(file.size));
      request.upload.onprogress = event => {
        if (!event.lengthComputable) return;
        const percent = Math.round(event.loaded / event.total * 100);
        setProgress(percent, 'Загрузка: ' + percent + '%');
      };
      request.onload = () => {
        let data = null;
        try { data = JSON.parse(request.responseText); } catch (error) { data = null; }
        if (request.status >= 200 && request.status < 300 && data && data.id) {
          setProgress(100, '');
          resolve(data);
          return;
        }
        const code = data && typeof data.error === 'string' ? data.error : 'http-' + request.status;
        reject(Object.assign(Error(code), { code: code, status: request.status }));
      };
      request.onerror = () => reject(Object.assign(Error('Нет связи с сервером'), { code: 'network' }));
      request.ontimeout = () => reject(Object.assign(Error('Время загрузки вышло'), { code: 'timeout' }));
      request.send(file);
    });
  }

  function paintStaged() {
    const host = byId('chatAttachList');
    if (!host) return;
    host.textContent = '';
    const add = (name, bytes, ready, onRemove) => {
      const chip = document.createElement('span');
      chip.className = 'chat-chip' + (ready ? ' is-ready' : '');
      const label = document.createElement('span');
      label.className = 'chat-chip-name';
      label.textContent = (ready ? '✅ ' : '📎 ') + name;
      const size = document.createElement('span');
      size.className = 'chat-chip-size';
      size.textContent = sizeText(bytes);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.title = 'Убрать';
      remove.setAttribute('aria-label', 'Убрать вложение');
      remove.addEventListener('click', onRemove);
      chip.append(label, size, remove);
      host.appendChild(chip);
    };
    staged.forEach((attachment, index) => add(attachment.name, attachment.bytes, true, () => {
      staged.splice(index, 1);
      paintStaged();
    }));
    pendingFiles.forEach((file, index) => add(file.name, file.size, false, () => {
      pendingFiles.splice(index, 1);
      paintStaged();
    }));
  }

  function pickFiles(list) {
    const chosen = Array.from(list || []);
    if (!chosen.length) return;
    const room = MAX_ATTACH - staged.length - pendingFiles.length;
    if (room <= 0) { fail('К сообщению можно приложить не больше ' + MAX_ATTACH + ' файлов'); return; }
    for (const file of chosen.slice(0, room)) {
      if (file.size > MAX_FILE) { fail('Файл «' + file.name + '» больше 50 МБ'); continue; }
      pendingFiles.push(file);
    }
    if (chosen.length > room) fail('К сообщению можно приложить не больше ' + MAX_ATTACH + ' файлов');
    paintStaged();
  }

  function setBusy(busy) {
    sending = busy;
    const button = byId('chatSend');
    if (button) {
      button.disabled = busy;
      button.textContent = busy ? '…' : '➤';
    }
  }

  function errorText(error) {
    const code = error && error.code;
    if (code === 'forbidden' || code === 'chat-forbidden') return 'Нет права писать в чат';
    if (code === 'network') return 'Нет связи — сообщение не отправлено';
    if (code === 'timeout') return 'Время загрузки вышло — попробуйте файл меньше';
    if (code === 'invalid-chat-file') return 'Файл не принят: больше 50 МБ или неверный тип';
    if (code === 'invalid-chat-text') return 'Слишком длинное сообщение';
    if (code === 'invalid-chat-attachments') return 'Слишком много вложений';
    if (code === 'invalid-chat-empty') return 'Пустое сообщение';
    // Жалоба №98: сервер не смог записать файл (права тома Docker). Без этой
    // строки человек видел безликое «server-error» и не знал, что делать.
    if (code === 'chat-files-unavailable') return 'Хранилище файлов недоступно — сообщите администратору';
    return 'Сообщение не отправлено: ' + (error && error.message ? error.message : 'ошибка');
  }

  async function send() {
    if (sending) return;
    const input = byId('chatText');
    const body = input ? String(input.value || '').trim() : '';
    if (!body && !staged.length && !pendingFiles.length) return;
    if (body.length > MAX_TEXT) { fail('Сообщение длиннее ' + MAX_TEXT + ' символов'); return; }
    if (!canWrite()) { fail('Нет права писать в чат'); return; }

    setBusy(true);
    try {
      const value = await token();
      while (pendingFiles.length) {
        const file = pendingFiles[0];
        const uploaded = await uploadFile(file, value);
        staged.push({
          id: uploaded.id,
          name: uploaded.name || file.name,
          mime: uploaded.mime || safeMime(file.type),
          bytes: Number(uploaded.bytes) || file.size,
          sha256: uploaded.sha256 || ''
        });
        pendingFiles.shift();
        paintStaged();
      }
      setProgress(-1, '');
      const payload = {
        // id сохраняется между попытками: повтор после потерянного ответа
        // возвращает уже записанное сообщение, а не создаёт дубль.
        id: draftId || (draftId = 'msg_' + uuid().replace(/-/g, '')),
        text: body,
        attachments: staged.map(item => ({
          id: item.id, name: item.name, mime: item.mime, bytes: item.bytes, sha256: item.sha256
        }))
      };
      const data = await api('POST', '/api/v1/chat/messages', payload);
      const message = data && data.message ? data.message : null;
      if (message && typeof message.id === 'string') {
        const known = new Set(messages.map(item => item.id));
        if (!known.has(message.id)) {
          messages.push(message);
          messages.sort(byTime);
          append([message]);
          scrollBottom();
          lastId = messages[messages.length - 1].id;
        }
      }
      if (input) input.value = '';
      autoGrow();
      staged = [];
      pendingFiles = [];
      draftId = '';
      paintStaged();
      setStatus('');
      refresh();
    } catch (error) {
      setProgress(-1, '');
      fail(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  async function removeMessage(message) {
    if (!message || !canDelete(message)) return;
    const question = 'Удалить сообщение' + (message.authorName ? ' от ' + message.authorName : '') + '?';
    let confirmed = true;
    if (typeof root.appConfirm === 'function') {
      try { confirmed = await root.appConfirm(question); } catch (error) { confirmed = false; }
    } else if (typeof root.confirm === 'function') {
      confirmed = root.confirm(question);
    }
    if (!confirmed) return;
    try {
      await api('POST', '/api/v1/chat/messages/delete', { id: message.id });
      messages = messages.filter(item => item.id !== message.id);
      const node = feed() && feed().querySelector('[data-id="' + message.id + '"]');
      if (node) node.remove();
      if (!messages.length) paint();
      lastId = messages.length ? messages[messages.length - 1].id : '';
      toast('Сообщение удалено');
    } catch (error) {
      if (error && error.code === 'forbidden') fail('Удалять чужие сообщения может только администратор');
      else fail('Не удалось удалить: ' + (error && error.message ? error.message : 'ошибка'));
    }
  }

  function autoGrow() {
    const input = byId('chatText');
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = Math.min(96, Math.max(34, input.scrollHeight)) + 'px';
  }

  // ===================== push =====================

  // Проверочное уведомление: показываем правду сервера, а не «отправлено».
  // Сервер отвечает, сколько подписок реально приняли push (sent), сколько
  // умерло (removed) и сколько не принято (failed). Раньше любой ответ 200
  // означал «отправлено», хотя подписок на сервере могло быть ноль —
  // дефект живого канала 02.12.2026.
  async function testPush() {
    const result = await api('POST', '/api/v1/chat/push', { type: 'test' });
    const sent = Number(result && result.sent) || 0;
    const removed = Number(result && result.removed) || 0;
    return { sent, removed };
  }

  async function onNotify() {
    const push = root.wtChatPush;
    if (!push || typeof push.enable !== 'function') { fail('Уведомления не подключены'); return; }
    const button = byId('chatNotify');
    if (button) button.disabled = true;
    try {
      const state = typeof push.status === 'function' ? push.status() : 'default';
      if (state === 'enabled') {
        const result = await testPush();
        if (result.sent > 0) { toast('Проверочное уведомление отправлено'); return; }
        // Ни одна подписка не приняла уведомление. Значит, эта подписка
        // бесполезна (сервер её не знает или push-сервис ответил 410) —
        // пересоздаём её целиком: старый endpoint уже не примет никогда.
        const again = await push.enable(true);
        if (again !== 'enabled') { fail(pushFailText(again)); return; }
        const retry = await testPush();
        if (retry.sent > 0) { toast('Уведомления включены, проверочное отправлено'); return; }
        fail('Уведомление не доставлено: подписка не сохранилась на сервере');
        return;
      }
      const result = await push.enable();
      if (result === 'enabled') {
        const check = await testPush().catch(() => ({ sent: 0, removed: 0 }));
        if (check.sent > 0) toast('Уведомления включены');
        else toast('Уведомления включены, но проверка не дошла — попробуйте ещё раз');
      } else {
        fail(pushFailText(result));
      }
    } catch (error) {
      if (error && error.code === 'push-disabled') fail('Уведомления не настроены на сервере');
      else fail('Уведомления не включились: ' + (error && error.message ? error.message : 'ошибка'));
    } finally {
      if (button) button.disabled = false;
      paintPush();
    }
  }

  function pushFailText(state) {
    if (state === 'denied') return 'Уведомления запрещены в настройках браузера';
    if (state === 'disabled') return 'Уведомления не настроены на сервере';
    if (state === 'unsupported') return 'Уведомления недоступны: откройте приложение с экрана «Домой»';
    return 'Уведомления не включились';
  }

  // ===================== открытие окна =====================

  // Окно чата — features/chat-window.js. Спрашиваем его при каждом открытии,
  // а не при загрузке: порядок модулей в сборке может отличаться.
  function windowApi() {
    const api = root.wtChatWindow;
    return api && typeof api.open === 'function' && typeof api.close === 'function' ? api : null;
  }

  // Исходный switchTab — тот, что был до нашей обёртки. Нужен, когда модуля
  // окна в сборке нет: тогда чат открывается прежним способом, обычной вкладкой.
  let plainSwitchTab = null;

  // Права загружены? Пока нет, штатный switchTab показывает «Подождите, идёт
  // загрузка прав…», а не молча отказывает. Признак тот же, что у whenReady.
  function permsReady() {
    return !!(document.body && document.body.dataset && document.body.dataset.permsReady === '1');
  }

  // Показать ленту и включить опрос. Это прежнее тело open() без проверки прав:
  // показом теперь командует окно, а лента отвечает на его событие.
  function show() {
    shown = true;
    paintPermission();
    paintPush();
    if (root.wtChatPush && typeof root.wtChatPush.probe === 'function') {
      Promise.resolve(root.wtChatPush.probe()).then(paintPush).catch(() => paintPush());
    }
    start();
    refresh();
  }

  // Открыть чат: теперь это окно поверх текущего экрана, а не вкладка. Ленту
  // включит событие wt-chat-window. Без модуля окна (старая сборка) остаётся
  // прежнее поведение: вкладку открываем штатным switchTab, ленту — сами.
  function open() {
    // Права ещё грузятся: человек должен увидеть причину, а не тишину.
    if (!permsReady()) { fail('Подождите, идёт загрузка прав...'); return; }
    if (!hasAccess()) { setStatus('Нет доступа к чату', true); stop(); return; }
    const api = windowApi();
    if (api) { api.open(); return; }
    if (plainSwitchTab) {
      try { plainSwitchTab('chat', null); } catch (error) { /* откроется кнопкой меню */ }
    }
    show();
  }

  // Якорь #chat ставит push-уведомление, когда приложение было закрыто. Он
  // ОДНОРАЗОВЫЙ (жалоба №72, 05.12.2026): «при обновлении страницы открывается
  // чат, хотя он был закрыт». Пока якорь остаётся в адресе, каждое обновление
  // снова открывает окно — поэтому гасим его сразу, как только он сработал.
  // Состояние «чат закрыт» в localStorage не вводим: это второй источник лжи.
  function clearChatHash() {
    if (!root.location || root.location.hash !== '#chat') return;
    try {
      root.history.replaceState(null, '', root.location.pathname + root.location.search);
    } catch (error) { /* старый браузер: якорь останется, но откроется один раз */ }
  }

  // Закрыть чат тем же способом, каким его открыли.
  function close() {
    clearChatHash();
    const api = windowApi();
    if (api) api.close();
    else leave();
  }

  function leave() {
    shown = false;
    stop();
  }

  // Окно открылось или свернулось — включаем или выключаем ленту. Пока окно
  // открыто, #tab-chat помечен active, поэтому опрос tick() продолжается.
  function onWindowEvent(event) {
    const detail = event && event.detail;
    if (detail && detail.open) show();
    else leave();
  }

  // Кнопки «Чат» в нижнем меню больше нет, но открыть чат по-прежнему просят
  // через switchTab('chat') — так делает иконка. Это имя перехватываем и
  // вкладку не переключаем: иначе текущий экран под окном погаснет. Остальные
  // имена идут как раньше. Без модуля окна оставляем прежний порядок: сначала
  // штатный switchTab (он и откроет вкладку), потом лента.
  function hookSwitch() {
    const original = root.switchTab;
    if (typeof original !== 'function' || original.__chatHooked) return;
    plainSwitchTab = original;
    const wrapped = function (name) {
      if (name === 'chat' && windowApi()) {
        // Права ещё грузятся: показываем ту же подсказку, что и штатный
        // switchTab, и окно не открываем — иначе нажатие на иконку молчало бы.
        if (!permsReady()) { fail('Подождите, идёт загрузка прав...'); return; }
        try { open(); } catch (error) { console.warn('[chat] окно', error && error.message); }
        return;
      }
      const result = original.apply(this, arguments);
      try {
        // Проверку прав сделал штатный switchTab выше, второй раз не повторяем:
        // просто включаем ленту у уже открытой вкладки.
        if (name === 'chat') show();
        else if (shown) leave();
      } catch (error) { console.warn('[chat] вкладка', error && error.message); }
      return result;
    };
    wrapped.__chatHooked = true;
    root.switchTab = wrapped;
  }

  // Уведомление нажали в системном списке: сервис-воркер просит открыть чат.
  // Идём через switchTab: он проверяет права и загрузку прав, а дальше обёртка
  // выше открывает окно.
  function onServiceMessage(event) {
    const data = event && event.data;
    if (!data || data.type !== 'open-chat') return;
    try {
      if (typeof root.switchTab === 'function') root.switchTab('chat');
    } catch (error) { /* откроется иконкой */ }
  }

  // Нажатие на уведомление в APK: оболочка зовёт window.openChatWindow().
  // Права при холодном старте приходят позже разметки, поэтому ждём их, а не
  // сдаёмся с первого раза — иначе приложение открывалось на прежнем экране
  // и чат не показывался (замечание владельца 06.12.2026).
  function openFromPush() {
    let tries = 0;
    const attempt = function () {
      if (permsReady()) {
        try { open(); } catch (error) { console.warn('[chat] пуш', error && error.message); }
        return;
      }
      if (++tries > 60) return;
      setTimeout(attempt, 250);
    };
    attempt();
  }
  root.openChatWindow = openFromPush;

  // Один запрос при старте: счётчик непрочитанного на кнопке и публичный ключ
  // push нужны раньше, чем человек откроет чат. Это не опрос — один раз.
  async function prime() {
    if (!hasAccess() || shown || readMark) return;
    try {
      const data = await api('GET', '/api/v1/chat?limit=1');
      const count = Number(data.unread);
      if (isFinite(count)) { unread = count; setUnread(count); }
    } catch (error) { /* без сети счётчик появится при открытии вкладки */ }
  }

  // Сколько сообщений не прочитано прямо сейчас. Нужен плавающей иконке
  // (features/chat-bubble.js): она спрашивает раз в 20 секунд, пока приложение
  // открыто на экране. Адрес сервера, токен и разбор ответа живут здесь.
  async function unreadNow() {
    if (!hasAccess()) return 0;
    const data = await api('GET', '/api/v1/chat?limit=1');
    const count = Number(data && data.unread);
    return isFinite(count) && count > 0 ? Math.floor(count) : 0;
  }

  function whenReady(callback) {
    const ready = () => document.body && document.body.dataset.permsReady === '1';
    if (ready()) { callback(); return; }
    let tries = 0;
    const timer = setInterval(() => {
      if (ready()) { clearInterval(timer); callback(); return; }
      if (++tries > 120) clearInterval(timer);
    }, 500);
  }

  function bind() {
    const attach = byId('chatAttach');
    const input = byId('chatFileInput');
    const sendButton = byId('chatSend');
    const refreshButton = byId('chatRefresh');
    const notify = byId('chatNotify');
    const closeButton = byId('chatClose');
    const area = byId('chatText');
    if (attach && input) attach.addEventListener('click', () => input.click());
    if (input) input.addEventListener('change', () => { pickFiles(input.files); input.value = ''; });
    if (sendButton) sendButton.addEventListener('click', send);
    if (refreshButton) refreshButton.addEventListener('click', () => { refresh(); });
    if (notify) notify.addEventListener('click', onNotify);
    // «Выход» — кнопка в шапке окна: закрывает чат тем же путём, что и
    // сворачивание в иконку (жалоба владельца 04.12.2026).
    if (closeButton) closeButton.addEventListener('click', close);
    if (area) area.addEventListener('input', () => { draftId = ''; autoGrow(); });
    document.addEventListener('wt-chat-push-state', paintPush);
    document.addEventListener('wt-chat-window', onWindowEvent);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && shown) { refresh(); markRead(); }
    });
    if (root.navigator && root.navigator.serviceWorker && root.navigator.serviceWorker.addEventListener) {
      root.navigator.serviceWorker.addEventListener('message', onServiceMessage);
    }
  }

  hookSwitch();
  bind();
  whenReady(() => {
    paintPermission();
    paintPush();
    paintStaged();
    prime();
    if (root.location && root.location.hash === '#chat') {
      // Сначала снимаем якорь, потом открываем: иначе reload снова его увидит.
      clearChatHash();
      try { open(); } catch (error) { /* откроется иконкой */ }
    }
  });

  root.wtChat = {
    render: open,
    close: close,
    refresh: refresh,
    setUnread: setUnread,
    unread: unreadNow
  };
  console.log('[chat] ✅ Общий чат готов');
})(typeof window !== 'undefined' ? window : globalThis);
