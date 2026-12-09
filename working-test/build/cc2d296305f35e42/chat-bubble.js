// Плавающая иконка чата: круглая кнопка поверх всех экранов.
//
// Решение владельца 02.12.2026: иконку можно перетащить пальцем в удобное
// место, она остаётся там, где её отпустили, и показывает число непрочитанных
// сообщений. Счётчик спрашивает сервер тихо раз в 20 секунд, только пока
// приложение открыто на экране.
//
// Сеть живёт в features/chat.js (одна точка правды про адрес сервера, токен и
// разбор ответа): здесь только вызов root.wtChat.unread(). Сама лента при
// открытом окне опрашивается там же раз в 3 секунды, поэтому тихий опрос
// счётчика на это время останавливается.
//
// Решение владельца 05.12.2026 (жалоба №64): окно чата раскрывается из иконки,
// а сама иконка остаётся на виду и поверх окна. Повторное нажатие на неё
// закрывает чат и «убирает» окно обратно в иконку. Куда бы иконку ни
// перетащили, она остаётся видимой, а окно подстраивается под остаток экрана.
//
// Слой: выше контента, нижнего меню и самого окна чата (10070), но ниже окон
// подтверждения (10080/10090) — критическое действие перекрывает иконку.
(function (root) {
  'use strict';

  const STORE = 'wt_chat_bubble_v1';   // позиция в этом браузере
  const SIZE = 48;                     // диаметр кнопки
  const EDGE = 4;                      // зазор до края экрана
  const MENU = 56;                     // высота нижнего меню
  const DRAG_MIN = 6;                  // меньше сдвиг — это нажатие, а не перенос
  const POLL_MS = 20000;               // тихий опрос счётчика
  const WATCH_MS = 1000;               // слежение за входом и переключением вкладок

  let node = null;
  let badge = null;
  let pos = { x: 0, y: 0 };
  // Куда иконку поставил человек (до временного сжатия экрана). Экранная
  // клавиатура уменьшает innerHeight, и границы на миг становятся ниже. Если
  // запоминать уже сжатое положение, иконка «убегает» на середину правого
  // края и там остаётся (жалоба №95, 06.12.2026). Поэтому храним намерение
  // отдельно, а pos — только то, что видно сейчас.
  let anchor = { x: 0, y: 0 };
  let unread = 0;
  let drag = null;
  let timer = 0;
  let shownNow = null;   // null — вид ещё не выставлялся
  let shownLabel = null; // последняя подпись для экранного диктора

  function byId(id) { return document.getElementById(id); }

  function num(value) {
    const n = Number(value);
    return isFinite(n) ? n : 0;
  }

  // ===================== границы экрана =====================

  function headerBottom() {
    const header = byId('mainHeader');
    try {
      const box = header && header.getBoundingClientRect();
      if (box && box.height > 0) return Math.round(box.bottom);
    } catch (error) { /* шапки нет — считаем нулём */ }
    return 0;
  }

  function bounds() {
    const width = num(root.innerWidth);
    const height = num(root.innerHeight);
    const minX = EDGE;
    const minY = headerBottom() + EDGE;
    return {
      minX: minX,
      minY: minY,
      maxX: Math.max(minX, width - SIZE - EDGE),
      maxY: Math.max(minY, height - MENU - SIZE - EDGE)
    };
  }

  function clamp(x, y) {
    const box = bounds();
    return {
      x: Math.round(Math.min(Math.max(num(x), box.minX), box.maxX)),
      y: Math.round(Math.min(Math.max(num(y), box.minY), box.maxY))
    };
  }

  // ===================== позиция =====================

  function readPosition() {
    try {
      const raw = root.localStorage && root.localStorage.getItem(STORE);
      if (!raw) return null;
      const saved = JSON.parse(raw);
      if (!saved || typeof saved !== 'object') return null;
      return { x: num(saved.x), y: num(saved.y) };
    } catch (error) { return null; }
  }

  function writePosition(next) {
    try {
      if (root.localStorage) {
        root.localStorage.setItem(STORE, JSON.stringify({ x: next.x, y: next.y }));
      }
    } catch (error) { /* приватный режим — позиция просто не запомнится */ }
  }

  // Показать текущее намерение (anchor) в пределах сегодняшних границ.
  // Границы могут быть временно меньше из-за клавиатуры: иконка прижмётся
  // вверх, но anchor не изменится, и после закрытия клавиатуры она вернётся.
  function paintPosition() {
    pos = clamp(anchor.x, anchor.y);
    if (node) {
      node.style.left = pos.x + 'px';
      node.style.top = pos.y + 'px';
    }
    // Окно чата переезжает вслед за иконкой: сообщаем ему новые координаты.
    // Событие на document — его же слушает chat-window.js, пока окно открыто.
    try {
      let event = null;
      try {
        event = new root.CustomEvent('wt-chat-bubble-move', { detail: { x: pos.x, y: pos.y } });
      } catch (error) {
        event = { type: 'wt-chat-bubble-move', detail: { x: pos.x, y: pos.y } };
      }
      document.dispatchEvent(event);
    } catch (error) { /* окно ещё не загружено — не страшно */ }
    return { x: pos.x, y: pos.y };
  }

  function apply(next) {
    anchor = { x: num(next.x), y: num(next.y) };
    return paintPosition();
  }

  // Прямоугольник иконки на экране: окно считает по нему, с какой стороны
  // остаётся место и насколько ему можно растянуться.
  function rect() {
    return { left: pos.x, top: pos.y, right: pos.x + SIZE, bottom: pos.y + SIZE, size: SIZE };
  }

  // Жалоба №95 (06.12.2026): без сохранённой позиции иконка встаёт в правый
  // нижний угол — над нижним меню и выше кнопки «Резерв», а не посередине
  // правого края. Дальше она остаётся там, куда её поставил человек.
  function defaultPosition() {
    const box = bounds();
    return { x: box.maxX, y: box.maxY };
  }

  // ===================== когда иконку видно =====================

  function signedIn() {
    const overlay = byId('authOverlay');
    if (!overlay) return true;
    try {
      if (typeof root.getComputedStyle === 'function') {
        return root.getComputedStyle(overlay).display === 'none';
      }
    } catch (error) { /* нет стилей — смотрим inline */ }
    return overlay.style.display === 'none';
  }

  function screenShown(id) {
    const screen = byId(id);
    if (!screen) return false;
    try {
      if (typeof root.getComputedStyle === 'function') {
        return root.getComputedStyle(screen).display !== 'none';
      }
    } catch (error) { /* нет стилей — смотрим inline */ }
    return screen.style.display !== 'none';
  }

  function chatOpen() {
    const tab = byId('tab-chat');
    return !!tab && !!tab.classList && tab.classList.contains('active');
  }

  function visible() {
    if (typeof root.hasTabAccess === 'function' && !root.hasTabAccess('chat')) return false;
    if (!signedIn()) return false;
    if (screenShown('pendingScreen') || screenShown('disabledScreen')) return false;
    // Жалоба №64: в открытом окне чата иконка ОСТАЁТСЯ. Она — кнопка «свернуть
    // обратно в иконку», поэтому прятать её нельзя.
    return true;
  }

  // ===================== вид кнопки =====================

  function label() {
    // Подпись для экранного диктора: в открытом окне иконка — кнопка закрытия.
    if (chatOpen()) return unread > 0 ? 'Свернуть чат, новых сообщений: ' + unread : 'Свернуть чат';
    return unread > 0 ? 'Чат, новых сообщений: ' + unread : 'Чат';
  }

  function paintLabel() {
    if (!node) return;
    const next = label();
    if (next === shownLabel) return;
    shownLabel = next;
    node.setAttribute('aria-label', next);
  }

  function setUnread(value) {
    unread = Math.max(0, Math.floor(num(value)));
    if (badge) {
      badge.textContent = unread > 99 ? '99+' : (unread > 0 ? String(unread) : '');
      badge.hidden = unread === 0;
      badge.style.display = unread > 0 ? 'flex' : 'none';
    }
    paintLabel();
  }

  // Лента уже знает новое число (после отправки или прочтения) — берём его
  // сразу, не дожидаясь очередного тихого опроса.
  function onUnreadEvent(event) {
    const detail = event && event.detail;
    if (detail && detail.unread !== undefined) setUnread(detail.unread);
  }

  // Окно чата открылось или свернулось — перерисовываем иконку в тот же кадр,
  // не дожидаясь секундной сверки. Функция стабильная (одна на модуль), поэтому
  // повторный mount() не плодит обработчиков.
  function onWindowEvent() {
    try { paint(); } catch (error) { /* разметка ещё не готова — догонит сверка */ }
  }

  function paint() {
    if (!node) return;
    const show = visible();
    if (show !== shownNow) {
      shownNow = show;
      node.style.display = show ? 'flex' : 'none';
      node.setAttribute('aria-hidden', show ? 'false' : 'true');
    }
    paintLabel();
    // Ленту при открытом окне опрашивает chat.js раз в 3 секунды, поэтому
    // тихий счётчик на это время останавливаем, хотя иконка и видна.
    if (show && !chatOpen()) startPolling();
    else stopPolling();
  }

  // ===================== опрос счётчика =====================

  function tick() {
    if (document.visibilityState === 'hidden') return;
    const chat = root.wtChat;
    if (!chat || typeof chat.unread !== 'function') return;
    Promise.resolve(chat.unread()).then(setUnread).catch(function () {
      /* без сети цифра просто не обновится — лента обновится при открытии */
    });
  }

  function startPolling() {
    if (timer) return;
    tick();
    timer = root.setInterval(tick, POLL_MS);
  }

  function stopPolling() {
    if (!timer) return;
    root.clearInterval(timer);
    timer = 0;
  }

  // ===================== перетаскивание и нажатие =====================

  function pointOf(event) {
    const source = (event && event.touches && event.touches[0]) || event || {};
    return { x: num(source.clientX), y: num(source.clientY) };
  }

  function onDown(event) {
    if (event && event.pointerType !== 'touch' && event.button !== undefined && event.button !== 0) return;
    drag = { start: pointOf(event), origin: { x: pos.x, y: pos.y }, moved: false };
    try {
      if (node && node.setPointerCapture && event && event.pointerId !== undefined) {
        node.setPointerCapture(event.pointerId);
      }
    } catch (error) { /* захват указателя не критичен */ }
  }

  function onMove(event) {
    if (!drag) return;
    const now = pointOf(event);
    const dx = now.x - drag.start.x;
    const dy = now.y - drag.start.y;
    if (!drag.moved && Math.abs(dx) < DRAG_MIN && Math.abs(dy) < DRAG_MIN) return;
    drag.moved = true;
    apply({ x: drag.origin.x + dx, y: drag.origin.y + dy });
    if (event && event.cancelable && typeof event.preventDefault === 'function') event.preventDefault();
  }

  function onUp() {
    if (!drag) return;
    const moved = drag.moved;
    drag = null;
    if (!moved) { openChat(); return; }
    // Фиксируем именно то место, где иконку отпустили (уже в границах экрана),
    // а не промежуточное значение во время переноса.
    anchor = { x: pos.x, y: pos.y };
    writePosition(anchor);
  }

  function onCancel() { drag = null; }

  // Клавиатура (Enter, пробел) не присылает pointer-события: у такого click
  // detail равен нулю. Нажатия пальцем и мышью обрабатывает onUp, чтобы
  // перетаскивание не открывало чат.
  function onClick(event) {
    if (event && event.detail === 0) openChat();
  }

  function openChat() {
    const win = root.wtChatWindow;
    // Жалоба №64: второй раз нажали на иконку при открытом окне — чат
    // закрывается и уезжает обратно в иконку.
    if (win && typeof win.isOpen === 'function' && win.isOpen()) {
      try { if (typeof win.close === 'function') win.close(); return; } catch (error) { /* ниже обычный путь */ }
    }
    if (typeof root.switchTab !== 'function') return;
    try { root.switchTab('chat'); } catch (error) { /* откроется иконкой позже */ }
  }

  // ===================== сборка кнопки =====================

  function mount() {
    if (node) return node;
    node = byId('chatBubble');
    if (!node) {
      node = document.createElement('button');
      node.id = 'chatBubble';
      node.className = 'chat-bubble';
      node.setAttribute('type', 'button');
      node.setAttribute('aria-label', 'Чат');
      const icon = document.createElement('span');
      icon.className = 'chat-bubble-icon';
      icon.setAttribute('aria-hidden', 'true');
      icon.textContent = '💬';
      node.appendChild(icon);
      if (document.body && typeof document.body.appendChild === 'function') {
        document.body.appendChild(node);
      }
    }
    badge = byId('chatBubbleCount');
    if (!badge) {
      badge = document.createElement('span');
      badge.id = 'chatBubbleCount';
      badge.className = 'chat-bubble-count';
      badge.hidden = true;
      node.appendChild(badge);
    }
    node.addEventListener('pointerdown', onDown);
    node.addEventListener('pointermove', onMove);
    node.addEventListener('pointerup', onUp);
    node.addEventListener('pointercancel', onCancel);
    node.addEventListener('click', onClick);
    apply(readPosition() || defaultPosition());
    setUnread(unread);
    hookSwitch();
    root.addEventListener('resize', reflow);
    root.addEventListener('orientationchange', reflow);
    document.addEventListener('visibilitychange', paint);
    document.addEventListener('wt-chat-unread', onUnreadEvent);
    document.addEventListener('wt-chat-window', onWindowEvent);
    paint();
    // Вход и права приходят асинхронно, а переключение вкладок может идти мимо
    // switchTab. Раз в секунду сверяем только вид кнопки — без сети.
    root.setInterval(paint, WATCH_MS);
    return node;
  }

  // После поворота телефона или изменения окна позиция пересчитывается в
  // видимую зону: иначе иконку не достать пальцем. Намерение (anchor) при
  // этом не меняется — когда экран снова станет прежним, иконка вернётся на
  // своё место, а не останется прижатой к середине края.
  function reflow() {
    paintPosition();
    paint();
  }

  function hookSwitch() {
    const original = root.switchTab;
    if (typeof original !== 'function' || original.__chatBubbleHooked) return;
    const wrapped = function () {
      const result = original.apply(this, arguments);
      try { paint(); } catch (error) { /* иконка не критична для вкладки */ }
      return result;
    };
    wrapped.__chatBubbleHooked = true;
    root.switchTab = wrapped;
  }

  function boot() {
    try { mount(); } catch (error) { console.warn('[чат] иконка', error && error.message); }
  }

  if (document.body) boot();
  else document.addEventListener('DOMContentLoaded', boot);

  root.wtChatBubble = {
    mount: mount,
    show: function () { paint(); },
    hide: function () { if (node) { shownNow = false; node.style.display = 'none'; } },
    position: function () { return { x: pos.x, y: pos.y }; },
    rect: rect,
    place: function (x, y) {
      apply({ x: x, y: y });
      anchor = { x: pos.x, y: pos.y };
      writePosition(anchor);
      return { x: pos.x, y: pos.y };
    },
    setUnread: setUnread
  };
})(typeof window !== 'undefined' ? window : globalThis);
