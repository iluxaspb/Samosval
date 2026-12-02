// Кнопка 🐞 и окно «Сообщить об ошибке» (договор docs/bug-report-20261201.md).
//
// Право личное, а не ролевое: администратор видит кнопку всегда, остальным её
// включает галочка 🐞 в разделе «Юзеры» (профиль: bugReport=true). Поэтому
// проверка права живёт в 02-permissions.js, а здесь только показ кнопки.
//
// Без сети жалоба остаётся в телефоне и уходит сама, когда связь вернётся.
// reportId создаётся один раз при открытии окна и переживает очередь: повтор
// того же номера сервер считает той же жалобой и вторую не создаёт.
(function (root) {
  'use strict';

  // Модуль входит только в тестовый канал — в рабочую сборку его не кладут.
  const CHANNEL = 'working-test';
  const QUEUE_KEY = 'samsval.bugReports.queue.v1';
  const QUEUE_MAX = 20;
  const MESSAGE_MIN = 5;
  const MESSAGE_MAX = 4000;
  // Предел поля «ожидание» остался в договоре с сервером (п. 1): самого поля в
  // окне больше нет (жалоба №12), оно уходит пустым.
  const EXPECTED_MAX = 2000;
  const CONSOLE_KEEP = 40;
  const NET_KEEP = 20;
  const BODY_LIMIT = 32 * 1024;
  // Строка журнала запроса: «POST /api/v1/line/operations → 409 · 420 мс».
  // Без ответа сервера вместо кода стоит «нет ответа» — это тоже жалоба.
  const NET_LINE = /^([A-Z]+)\s+(\S+)\s+→\s+(нет ответа|\d+)\s+·\s+(\d+)\s*мс/;

  // Окно жалобы — маленькая плавающая карточка (жалоба №12, решение владельца
  // 02.12.2026): заголовок с «Закрыть», одно поле в одну строку, один чекбокс
  // техданных и две маленькие кнопки внизу. Поля «Что вы ожидали?» больше нет:
  // в договоре с сервером оно осталось и уходит пустым.
  const DIALOG_HTML = [
    '<form class="bug-report-form" novalidate>',
    '<div class="bug-report-head" data-bug-drag>',
    '<span class="bug-report-title">🐞 Сообщить об ошибке</span>',
    '<button type="button" class="bug-report-close" data-bug-cancel>Закрыть</button></div>',
    '<textarea class="form-control bug-report-message" data-bug-message rows="1" maxlength="' + MESSAGE_MAX + '"',
    ' placeholder="Что вы делали и что пошло не так" aria-label="Что вы делали и что пошло не так"></textarea>',
    '<label class="bug-report-tech"><input type="checkbox" data-bug-tech checked> Приложить технические данные</label>',
    '<div class="bug-report-actions">',
    '<button type="button" class="btn btn-secondary" data-bug-cancel>Отмена</button>',
    '<button type="button" class="btn btn-quick" data-bug-send>Отправить</button>',
    '</div>',
    '</form>'
  ].join('');

  let reportId = '';
  let sending = false;
  let flushing = false;
  let button = null;
  let dialog = null;
  // Перетаскивание окна за заголовок: сдвиг от угла окна в момент нажатия.
  let drag = null;

  // ===================== мелкие помощники =====================

  function meta(name) {
    try {
      const node = document.querySelector('meta[name="' + name + '"]');
      return node && typeof node.content === 'string' ? node.content : '';
    } catch (error) { return ''; }
  }

  function toast(html, isError) {
    if (typeof showToastEl === 'function') {
      try { showToastEl(html, !!isError); return; } catch (error) { /* панель недоступна */ }
    }
  }

  // Короткий текст ошибки — тем же путём, что и остальные отказы приложения:
  // до 60 символов это toast, длиннее — панель с «Понятно».
  function fail(text) {
    if (typeof showError === 'function') {
      try { showError(text); return; } catch (error) { /* панель недоступна */ }
    }
    toast(text, true);
  }

  function screenNow() {
    try {
      const active = document.querySelector('.tab-content.active');
      if (active && typeof active.id === 'string' && active.id.startsWith('tab-')) return active.id.slice(4);
    } catch (error) { /* остаёмся на линии */ }
    return 'line';
  }

  function screenTitle(screen) {
    try {
      if (typeof TAB_LABELS !== 'undefined' && TAB_LABELS && TAB_LABELS[screen]) return TAB_LABELS[screen];
    } catch (error) { /* подписи нет — отдадим код экрана */ }
    return screen;
  }

  function viewportSize() {
    const width = Number(root.innerWidth) || 0;
    const height = Number(root.innerHeight) || 0;
    return width && height ? width + 'x' + height : '';
  }

  function routePath() {
    try { return String(root.location && root.location.pathname || ''); } catch (error) { return ''; }
  }

  function timeLabel(ts) {
    const date = new Date(Number(ts) || Date.now());
    return String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
  }

  // Последние записи журнала приложения: только ошибки, предупреждения и
  // запросы к серверу. Токены и телефоны вырезаны ещё при записи в журнал
  // (00-config-state.js), поэтому здесь только отбор и обрезка.
  function consoleTail() {
    let list = [];
    try { if (typeof appConsoleLogs !== 'undefined' && Array.isArray(appConsoleLogs)) list = appConsoleLogs; } catch (error) { list = []; }
    return list
      .filter(item => item && (item.type === 'error' || item.type === 'warn' || item.src === 'net'))
      .slice(-CONSOLE_KEEP)
      .map(item => ({ t: timeLabel(item.ts), s: String(item.type || 'log'), x: String(item.text || '').slice(0, 500) }));
  }

  function parseNetLine(text) {
    const match = NET_LINE.exec(String(text || ''));
    if (!match) return null;
    const code = match[3];
    return { m: match[1], p: match[2], s: /^\d+$/.test(code) ? Number(code) : 0, ms: Number(match[4]) || 0 };
  }

  function netTail() {
    let list = [];
    try { if (typeof appConsoleLogs !== 'undefined' && Array.isArray(appConsoleLogs)) list = appConsoleLogs; } catch (error) { list = []; }
    const out = [];
    for (const item of list) {
      if (!item || item.src !== 'net') continue;
      const parsed = parseNetLine(item.text);
      if (parsed) out.push(parsed);
    }
    return out.slice(-NET_KEEP);
  }

  // Что было на экране: смена и число машин. Без этого жалоба «не считается
  // погрузка» не говорит, на каком объекте это было.
  function contextInfo() {
    const info = {};
    try {
      if (typeof state !== 'undefined' && state && state.shift) {
        const shift = state.shift;
        const name = typeof objectTitle === 'function'
          ? objectTitle(shift.objectId, shift.objectName)
          : String(shift.objectName || '');
        const kind = shift.shiftType || shift.workShift || shift.type;
        const kindText = kind === 'night' ? 'ночная' : kind === 'day' ? 'дневная' : '';
        info.shift = 'объект «' + name + '»' + (kindText ? ', ' + kindText : '');
      }
      if (typeof state !== 'undefined' && state) {
        const ids = typeof getActiveLineIds === 'function' ? getActiveLineIds() : [];
        info.trucks = Array.isArray(ids) && ids.length ? ids.length : (state.trucks || []).length || 0;
      }
      const counter = document.getElementById('hdrOnlineCount');
      if (counter && !counter.hidden) info.online = Number(counter.textContent) || 0;
    } catch (error) { /* контекст необязателен */ }
    return info;
  }

  function collectTech() {
    let role = '';
    try { if (typeof currentUserRole === 'string' && currentUserRole) role = currentUserRole; } catch (error) { role = ''; }
    const screen = screenNow();
    return {
      version: meta('working-test-version'),
      build: meta('working-test-build'),
      channel: CHANNEL,
      screen: screen,
      route: routePath(),
      role: role,
      online: root.navigator ? root.navigator.onLine !== false : true,
      ua: String(root.navigator && root.navigator.userAgent || '').slice(0, 300),
      viewport: viewportSize(),
      console: consoleTail(),
      net: netTail(),
      context: contextInfo()
    };
  }

  // ===================== идентификатор и очередь =====================

  function newReportId() {
    const bytes = new Uint8Array(16);
    const cryptoApi = root.crypto;
    if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') cryptoApi.getRandomValues(bytes);
    else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
    let hex = '';
    for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
    return 'bug_' + hex;
  }

  function readQueue() {
    try {
      const raw = root.localStorage ? root.localStorage.getItem(QUEUE_KEY) : null;
      const list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list.filter(item => item && typeof item.reportId === 'string') : [];
    } catch (error) { return []; }
  }

  function writeQueue(list) {
    try { root.localStorage.setItem(QUEUE_KEY, JSON.stringify(list.slice(-QUEUE_MAX))); } catch (error) { /* место кончилось — жалоба уже отправлена или потеряна */ }
  }

  function queueAdd(payload) {
    const list = readQueue().filter(item => item.reportId !== payload.reportId);
    list.push(payload);
    writeQueue(list);
  }

  function queueRemove(id) {
    writeQueue(readQueue().filter(item => item.reportId !== id));
  }

  // ===================== отправка =====================

  function isOfflineError(error) {
    if (root.navigator && root.navigator.onLine === false) return true;
    if (!error) return false;
    if (error.code === 'network' || error.code === 'no-session' || error.code === 'no-api-base') return true;
    return error.name === 'TypeError';
  }

  function reportError(error) {
    const code = error && error.code;
    if (code === 'bug-report-not-allowed') { fail('Вам не выдано право сообщать об ошибках'); return; }
    if (code === 'bug-report-rate-limit') { fail('Слишком часто. Попробуйте позже'); return; }
    if (code === 'invalid-bug-report') { fail('Жалоба не отправлена: проверьте текст'); return; }
    fail('Жалоба не отправлена: ' + (error && error.message ? error.message : 'ошибка'));
  }

  function sentText(result) {
    const number = result && Number(result.number) > 0 ? '№' + Number(result.number) : '';
    if (!number) return 'Жалоба отправлена';
    return 'Жалоба ' + number + ' отправлена' + (result.duplicate ? ' (такая уже есть)' : '');
  }

  function apiBase() {
    const base = typeof nasApiBase === 'function' ? String(nasApiBase() || '') : '';
    return base.replace(/\/+$/, '');
  }

  async function postReport(payload) {
    const base = apiBase();
    if (!base) throw Object.assign(Error('Не настроен адрес сервера'), { code: 'no-api-base' });
    const user = typeof wtAuthUser === 'function' ? wtAuthUser() : null;
    if (!user || typeof user.getIdToken !== 'function') throw Object.assign(Error('Нужен вход в приложение'), { code: 'no-session' });
    const token = await user.getIdToken();
    if (!token) throw Object.assign(Error('Нужен вход в приложение'), { code: 'no-session' });
    let response;
    try {
      response = await fetch(base + '/api/v1/bugs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(payload),
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer'
      });
    } catch (error) {
      throw Object.assign(Error('Нет связи с сервером'), { code: 'network' });
    }
    let data = null;
    try { data = await response.json(); } catch (error) { data = null; }
    if (!response.ok) {
      const code = data && typeof data.error === 'string' ? data.error : 'http-' + response.status;
      throw Object.assign(Error(code), { code: code, status: response.status });
    }
    return data || {};
  }

  // Тело не должно превышать 32 КБ: сначала режем журнал и запросы, потом
  // ожидание. Текст жалобы и её номер не трогаем никогда.
  function fitBody(payload) {
    const body = {
      reportId: payload.reportId,
      kind: payload.kind === 'error' ? 'error' : 'complaint',
      screen: payload.screen,
      screenTitle: payload.screenTitle,
      message: payload.message,
      expected: payload.expected,
      tech: payload.tech
    };
    const steps = [
      () => { body.tech.console = body.tech.console.slice(-10); body.tech.net = body.tech.net.slice(-5); },
      () => { body.tech.console = []; body.tech.net = []; },
      () => { body.expected = String(body.expected || '').slice(0, 500); }
    ];
    for (const step of steps) {
      if (JSON.stringify(body).length <= BODY_LIMIT) break;
      try { step(); } catch (error) { /* режем дальше */ }
    }
    return body;
  }

  async function sendNow(payload) {
    const body = fitBody(payload);
    const result = await postReport(body);
    toast(sentText(result));
    return result;
  }

  async function flushQueue() {
    if (flushing) return;
    if (root.navigator && root.navigator.onLine === false) return;
    if (!readQueue().length) return;
    flushing = true;
    try {
      for (const item of readQueue()) {
        if (root.navigator && root.navigator.onLine === false) break;
        try {
          await sendNow(item);
          queueRemove(item.reportId);
        } catch (error) {
          if (isOfflineError(error)) break;   // связь пропала — ждём события online
          queueRemove(item.reportId);         // постоянный отказ: очередь не копим
          reportError(error);
        }
      }
    } finally {
      flushing = false;
    }
  }

  // ===================== окно =====================

  function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }

  // Окно жалобы двигается за заголовок: человек разговаривает и смотрит, что
  // происходит на экране, поэтому карточку можно сдвинуть в сторону. Позиция
  // держится в пределах окна браузера — утащить карточку за край нельзя.
  function startDrag(event) {
    if (!dialog || !event) return;
    if (Number(event.button) > 0) return;
    const target = event.target;
    if (target && typeof target.closest === 'function' && target.closest('button')) return;
    const rect = dialog.getBoundingClientRect();
    drag = { dx: event.clientX - rect.left, dy: event.clientY - rect.top, w: rect.width, h: rect.height };
    dialog.classList.add('is-dragging');
    try { dialog.setPointerCapture(event.pointerId); } catch (error) { /* без захвата тоже тянется */ }
    if (typeof event.preventDefault === 'function') event.preventDefault();
  }

  function moveDrag(event) {
    if (!drag || !dialog || !event) return;
    const maxX = Math.max(0, (Number(root.innerWidth) || 0) - drag.w);
    const maxY = Math.max(0, (Number(root.innerHeight) || 0) - drag.h);
    dialog.style.left = Math.round(clamp(event.clientX - drag.dx, 0, maxX)) + 'px';
    dialog.style.top = Math.round(clamp(event.clientY - drag.dy, 0, maxY)) + 'px';
  }

  function endDrag() {
    if (!drag) return;
    drag = null;
    if (dialog) dialog.classList.remove('is-dragging');
  }

  // При открытии окно снова встаёт по центру сверху: там оно не закрывает
  // главное, а дальше человек сам двигает его, куда удобно.
  function placeDialog() {
    if (!dialog) return;
    const rect = dialog.getBoundingClientRect();
    const width = Number(root.innerWidth) || 0;
    const left = Math.max(8, Math.round((width - rect.width) / 2));
    dialog.style.margin = '0';
    dialog.style.left = left + 'px';
    dialog.style.top = '64px';
  }

  function ensureDialog() {
    if (dialog) return dialog;
    dialog = document.createElement('dialog');
    dialog.className = 'bug-report-dialog';
    dialog.setAttribute('aria-label', 'Сообщить об ошибке');
    dialog.innerHTML = DIALOG_HTML;
    dialog.addEventListener('click', event => {
      const target = event && event.target;
      if (!target || typeof target.closest !== 'function') return;
      if (target.closest('[data-bug-send]')) { void submit(); return; }
      if (target.closest('[data-bug-cancel]')) { dialog.close(); return; }
    });
    // Заголовок — ручка: тянем окно мышью или пальцем. Захват указателя на
    // самом окне держит движение, даже если палец ушёл за его край.
    const head = dialog.querySelector('[data-bug-drag]');
    if (head) head.addEventListener('pointerdown', startDrag);
    dialog.addEventListener('pointermove', moveDrag);
    dialog.addEventListener('pointerup', endDrag);
    dialog.addEventListener('pointercancel', endDrag);
    // Окно не модальное (show), поэтому Esc браузер сам не обрабатывает.
    dialog.addEventListener('keydown', event => {
      if (event && event.key === 'Escape') { dialog.close(); }
    });
    // Esc закрывает окно, но следующий показ должен получить новый номер жалобы.
    dialog.addEventListener('close', () => { reportId = ''; endDrag(); });
    document.body.append(dialog);
    return dialog;
  }

  function field(selector) {
    const node = dialog ? dialog.querySelector(selector) : null;
    return node || null;
  }

  function openDialog() {
    if (typeof canBugReport === 'function' && !canBugReport()) { fail('Вам не выдано право сообщать об ошибках'); return; }
    ensureDialog();
    // Окно не модальное: экран за ним виден и живой — можно смотреть, что
    // происходит, пока рассказываешь о проблеме. Повторное нажатие 🐞 не
    // открывает второе окно, а возвращает к уже открытому.
    if (dialog.open) {
      const opened = field('[data-bug-message]');
      if (opened && typeof opened.focus === 'function') { try { opened.focus(); } catch (error) { /* фокус не критичен */ } }
      return;
    }
    reportId = newReportId();
    const message = field('[data-bug-message]');
    const tech = field('[data-bug-tech]');
    if (message) message.value = '';
    if (tech) tech.checked = true;
    if (typeof dialog.show === 'function') { try { dialog.show(); } catch (error) { dialog.setAttribute('open', ''); } }
    else dialog.setAttribute('open', '');
    placeDialog();
    if (message && typeof message.focus === 'function') { try { message.focus(); } catch (error) { /* фокус не критичен */ } }
  }

  async function submit() {
    if (sending) return;
    const messageNode = field('[data-bug-message]');
    const techNode = field('[data-bug-tech]');
    const message = String(messageNode && messageNode.value || '').trim();
    // Поля «Что вы ожидали?» в окне больше нет (жалоба №12): договор с сервером
    // оставляет это поле, поэтому оно уходит пустым.
    const expected = '';
    if (message.length < MESSAGE_MIN) { fail('Опишите, что не так (не короче 5 символов)'); return; }
    if (message.length > MESSAGE_MAX) { fail('Слишком длинный текст жалобы'); return; }
    const payload = {
      reportId: reportId || newReportId(),
      kind: 'complaint',
      screen: screenNow(),
      screenTitle: '',
      message: message,
      expected: expected,
      tech: techNode && techNode.checked === false ? {} : collectTech()
    };
    payload.screenTitle = screenTitle(payload.screen);
    sending = true;
    const sendButton = field('[data-bug-send]');
    if (sendButton) sendButton.disabled = true;
    try {
      await sendNow(payload);
      if (dialog) dialog.close();
    } catch (error) {
      if (isOfflineError(error)) {
        queueAdd(payload);
        if (dialog) dialog.close();
        toast('📴 Жалоба сохранена — уйдёт при связи', false);
      } else {
        reportError(error);
      }
    } finally {
      sending = false;
      if (sendButton) sendButton.disabled = false;
    }
  }

  // «Отправить разработчику» из окна ошибки (договор п. 1.1). Только по
  // нажатию, никакой автоматической отправки: та же жалоба, но kind='error',
  // текст ошибки вместо описания и пустое ожидание. Повторы одной и той же
  // ошибки сервер склеивает сам и возвращает номер прежней жалобы.
  async function sendErrorReport(text) {
    const message = String(text || '').trim().slice(0, MESSAGE_MAX);
    if (message.length < MESSAGE_MIN) { fail('Текст ошибки пуст — сообщить нечего'); return; }
    if (typeof canBugReport === 'function' && !canBugReport()) { fail('Вам не выдано право сообщать об ошибках'); return; }
    if (sending) return;
    const screen = screenNow();
    const payload = {
      reportId: newReportId(),
      kind: 'error',
      screen: screen,
      screenTitle: screenTitle(screen),
      message: message,
      expected: '',
      tech: collectTech()
    };
    sending = true;
    try {
      await sendNow(payload);
    } catch (error) {
      if (isOfflineError(error)) {
        queueAdd(payload);
        toast('📴 Жалоба сохранена — уйдёт при связи', false);
      } else {
        reportError(error);
      }
    } finally {
      sending = false;
    }
  }

  // ===================== кнопка =====================

  function allowed() {
    try { return typeof canBugReport === 'function' && canBugReport(); } catch (error) { return false; }
  }

  function ensureButton() {
    if (button) return button;
    button = document.createElement('button');
    button.type = 'button';
    button.id = 'bugReportButton';
    button.className = 'bug-report-fab';
    button.textContent = '🐞';
    button.title = 'Сообщить об ошибке';
    button.setAttribute('aria-label', 'Сообщить об ошибке');
    button.hidden = true;
    button.addEventListener('click', openDialog);
    document.body.append(button);
    return button;
  }

  // Кнопка видна только вошедшему человеку с правом: до готовности прав и на
  // экранах входа/ожидания её нет.
  function syncButton() {
    const node = ensureButton();
    let ready = true;
    try { ready = !document.body || document.body.getAttribute('data-perms-ready') === '1'; } catch (error) { ready = true; }
    node.hidden = !(ready && allowed());
    return node.hidden;
  }

  // Табель — отдельный полноэкранный слой (.tn-app) со своей нижней строкой
  // состояния и вкладками. Кнопку поднимаем над ними классом body.tabel-open:
  // без этого она закрывала бы «Справочник» и «Историю» табеля
  // (жалоба владельца 02.12.2026). Следим за появлением слоя, а не за нажатием
  // «Табель»: слой открывается и из лобби, и из настроек линии.
  function syncTabelLayer() {
    try {
      const app = document.querySelector('.tn-app');
      const open = !!(app && !app.hidden);
      document.body.classList.toggle('tabel-open', open);
    } catch (error) { /* разметка без табеля — класс не нужен */ }
  }

  function start() {
    if (typeof document === 'undefined') return;
    ensureButton();
    syncButton();
    syncTabelLayer();
    // Состояние входа меняет updateNavUI (02-permissions.js): подписываемся на
    // него, чтобы кнопка появлялась сразу после входа без перезагрузки.
    const previous = root.updateNavUI;
    if (typeof previous === 'function' && !previous.__bugReportWrapped) {
      const wrapped = function () {
        const out = previous.apply(this, arguments);
        try { syncButton(); } catch (error) { /* кнопка не критична */ }
        return out;
      };
      wrapped.__bugReportWrapped = true;
      root.updateNavUI = wrapped;
    }
    root.addEventListener('online', () => { void flushQueue(); syncButton(); });
    root.addEventListener('offline', () => { /* очередь ждёт связи */ });
    // Слой табеля появляется и исчезает асинхронно (модель грузится по клику),
    // поэтому наблюдаем за разметкой: childList — сам слой, attributes — его
    // признак hidden (фонтовый режим прячет табель тем же атрибутом).
    if (typeof MutationObserver === 'function') {
      const observer = new MutationObserver(syncTabelLayer);
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'class'] });
    }
    // Очередь прошлого запуска: отправляем сразу, если сеть есть.
    void flushQueue();
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
    else start();
  }

  root.SamosvalBugReport = Object.freeze({
    newReportId: newReportId,
    collectTech: collectTech,
    parseNetLine: parseNetLine,
    screenNow: screenNow,
    flushQueue: flushQueue,
    open: openDialog,
    syncButton: syncButton,
    sendErrorReport: sendErrorReport
  });
  // Окно ошибки (18-line-ui.js, кнопка «Отправить разработчику») зовёт эту
  // функцию по имени: модуль грузится отдельным файлом и своей области не видит.
  root.sendBugReportFromError = function (text) { return sendErrorReport(text); };
})(typeof window !== 'undefined' ? window : globalThis);
