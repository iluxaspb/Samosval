// Окно чата: вкладка чата вылетает из плавающей иконки и сворачивается обратно.
//
// Решение владельца 02.12.2026: чат — не вкладка, а окно поверх того экрана, с
// которого его открыли. Внизу остаётся плавающая иконка (chat-bubble), окно
// вылетает из неё и в неё же сворачивается. Разметка ленты не меняется: модуль
// только переносит #tab-chat в свою панель и показывает или прячет её.
//
// Решение владельца 05.12.2026 (жалоба №64): иконка видна и в открытом окне,
// окно встаёт с той стороны от неё, где осталось больше места, и не накрывает
// иконку. При перетаскивании иконки окно переезжает и пересчитывает размер.
//
// Слой окна — 10070 (как у иконки): выше нижнего меню, ниже окон подтверждения
// (10080/10090). Критическое действие всегда перекрывает чат, а не наоборот.
//
// Про сеть и ленту модуль ничего не знает — это features/chat.js. Наружу он
// сообщает только событием wt-chat-window { open }, чтобы лента включала и
// выключала свой опрос, а иконка пряталась, пока окно открыто.
(function (root) {
  'use strict';

  const PANEL_ID = 'chatWindow';          // панель окна
  const BACKDROP_ID = 'chatWindowBackdrop'; // затемнение позади окна
  const TAB_ID = 'tab-chat';              // сама лента (разметка уже есть)
  const COLLAPSE_ID = 'chatCollapse';     // кнопка «Свернуть» в шапке окна
  const OUT_MS = 220;                     // длительность сворачивания
  const BUBBLE_SIZE = 48;                 // диаметр иконки, как в chat-bubble
  const GAP = 8;                          // зазор от низа шапки и от иконки до окна
  const EDGE = 8;                         // зазор окна от краёв экрана

  // Три состояния: закрыто, открыто и «сворачивается» (панель ещё на экране,
  // идёт анимация 220 мс). Пока панель видна, окно для всех считается открытым.
  const CLOSED = 'closed';
  const OPEN = 'open';
  const CLOSING = 'closing';

  let panel = null;
  let backdrop = null;
  let state = CLOSED;
  let outTimer = 0;     // ожидание конца анимации сворачивания
  let opener = null;    // кто открыл окно: сюда вернём фокус после сворачивания
  let headerWatch = null; // ResizeObserver на шапку, пока окно открыто
  let watching = false;   // слежение за шапкой уже включено

  function byId(id) { return document.getElementById(id); }

  function num(value) {
    const n = Number(value);
    return isFinite(n) ? n : 0;
  }

  // ===================== разрешена ли анимация =====================

  // Если браузер не умеет matchMedia, считаем, что анимация разрешена.
  function motionAllowed() {
    try {
      if (typeof root.matchMedia !== 'function') return true;
      const query = root.matchMedia('(prefers-reduced-motion: reduce)');
      return !(query && query.matches);
    } catch (error) { return true; }
  }

  // ===================== сборка окна =====================

  function headerBottom() {
    const header = byId('mainHeader');
    try {
      const box = header && header.getBoundingClientRect();
      if (box && box.height > 0) return Math.round(box.bottom);
    } catch (error) { /* шапки нет — считаем нулём */ }
    return 0;
  }

  function setVar(node, name, value) {
    if (!node || !node.style) return;
    node.style.setProperty(name, value);
  }

  // Кнопку «Свернуть» рисует разметка шапки. В старых сборках её нет, поэтому
  // отсутствие — не ошибка: ищем при каждом открытии. Повторный вызов
  // addEventListener не плодит обработчиков.
  function hookCollapse() {
    const button = byId(COLLAPSE_ID);
    if (!button) return;
    button.addEventListener('click', onCollapse);
  }

  // Первый вызов создаёт затемнение и панель и переносит в панель ленту.
  // Возвращает false, если в документе нет body — тогда открывать нечего.
  function ensure() {
    if (!panel) {
      const box = document.createElement('div');
      box.id = PANEL_ID;
      box.className = 'chat-window';
      box.setAttribute('role', 'dialog');
      box.setAttribute('aria-modal', 'true');
      box.setAttribute('aria-label', 'Чат');
      box.setAttribute('tabindex', '-1');
      box.hidden = true;
      panel = box;
    }
    if (!backdrop) {
      const shade = document.createElement('div');
      shade.id = BACKDROP_ID;
      shade.className = 'chat-window-backdrop';
      shade.hidden = true;
      // Закрытие по затемнению требует настоящего нажатия на него: клик,
      // которым открыли окно, браузер доставляет уже затемнению (панель
      // появляется между pointerup и click). Без этой проверки чат
      // «разворачивался и сразу сворачивался» (жалоба владельца 04.12.2026).
      shade.addEventListener('pointerdown', onBackdropDown);
      shade.addEventListener('click', onBackdrop);
      backdrop = shade;
    }
    const body = document.body;
    if (!body) return false;
    if (backdrop.parentNode !== body) body.appendChild(backdrop);
    if (panel.parentNode !== body) body.appendChild(panel);
    const tab = byId(TAB_ID);
    if (tab && tab.parentNode !== panel) panel.appendChild(tab);
    hookCollapse();
    return true;
  }

  // ===================== анимация «из иконки» =====================

  // Прямоугольник плавающей иконки. Модуль иконки отдаёт rect() с координатами
  // на экране; старые сборки — только position(), тогда достраиваем размер.
  function bubbleRect() {
    const bubble = root.wtChatBubble;
    if (!bubble) return null;
    try {
      if (typeof bubble.rect === 'function') {
        const box = bubble.rect();
        if (box) return box;
      }
      if (typeof bubble.position === 'function') {
        const point = bubble.position();
        if (!point) return null;
        return { left: num(point.x), top: num(point.y),
                 right: num(point.x) + BUBBLE_SIZE, bottom: num(point.y) + BUBBLE_SIZE,
                 size: BUBBLE_SIZE };
      }
    } catch (error) { return null; }
    return null;
  }

  // Окно занимает остаток экрана с той стороны от иконки, где места больше:
  // над иконкой, под ней, слева или справа. Так иконка всегда остаётся на виду,
  // а окно получает максимально возможную площадь, не накрывая её.
  function placePanel() {
    if (!panel) return;
    const baseTop = headerBottom() + GAP;
    const width = num(root.innerWidth);
    const height = num(root.innerHeight);
    const box = bubbleRect();

    // По умолчанию — под шапкой во всю ширину до низа экрана.
    let left = EDGE;
    let right = EDGE;
    let top = baseTop;
    let bottom = null; // null — низ по CSS (calc с safe-area)

    if (box && width > 0 && height > 0) {
      const above = Math.max(0, box.top - baseTop - GAP);
      const below = Math.max(0, height - box.bottom - GAP - EDGE);
      const toLeft = Math.max(0, box.left - GAP - EDGE);
      const toRight = Math.max(0, width - box.right - GAP - EDGE);
      const vertical = Math.max(above, below);
      const horizontal = Math.max(toLeft, toRight);
      // Режем по той оси, где свободного места больше; внутри оси берём
      // большую сторону. Второй размер окно занимает почти целиком.
      if (vertical >= horizontal) {
        if (above >= below) bottom = height - box.top + GAP; // окно над иконкой
        else top = box.bottom + GAP;                          // окно под иконкой
      } else if (toRight >= toLeft) {
        left = box.right + GAP;                               // окно справа от иконки
      } else {
        right = width - box.left + GAP;                       // окно слева от иконки
      }
    }

    setVar(panel, '--chat-window-top', top + 'px');
    setVar(panel, '--chat-window-left', left + 'px');
    setVar(panel, '--chat-window-right', right + 'px');
    if (bottom === null) {
      if (panel.style && typeof panel.style.removeProperty === 'function') {
        panel.style.removeProperty('--chat-window-bottom');
      }
    } else {
      setVar(panel, '--chat-window-bottom', bottom + 'px');
    }
  }

  // ===================== шапка выросла, пока окно открыто =====================

  // Шапка не всегда одной высоты: когда на линии что-то произошло, в самом её
  // низу появляется полоса «Последнее действие» (#statusTicker внутри
  // #mainHeader) и прибавляет к шапке 38–66 px. Верх окна считается один раз
  // при открытии, поэтому выросшая полоса оказывалась под окном: слой окна
  // 10070, шапки — 30. Это уже случалось в 1.17.26 и вернулось с переездом
  // чата в окно, так что высотой шапки теперь следит сам модуль окна.
  //
  // Следим только пока окно открыто: в закрытом состоянии ни наблюдателя, ни
  // обработчика не держим, иначе при многократном открытии они копились бы.
  function watchHeader() {
    if (watching) return;
    const header = byId('mainHeader');
    const Observer = root.ResizeObserver;
    if (header && typeof Observer === 'function') {
      try {
        headerWatch = new Observer(function () {
          // Пока идёт сворачивание (CLOSING), верх окна уже не нужен: панель
          // уезжает, а лишний пересчёт дёргал бы раскладку впустую.
          if (state !== OPEN) return;
          placePanel();
        });
        // Смотрим на внешнюю рамку шапки, а не на содержимое: высота может
        // вырасти не только от новой строки, но и от padding/рамки — окно
        // должно уехать вниз в любом случае (по умолчанию ResizeObserver
        // следит за content-box и такой рост пропустил бы).
        headerWatch.observe(header, { box: 'border-box' });
      } catch (error) {
        headerWatch = null; // не смогли — уходим на запасной путь
      }
    }
    // Поворот и изменение размера окна: окно пересчитывает сторону и размер.
    // Отдельного события о появлении строки «Последнее действие» в проекте нет
    // (её показывает renderStatusTicker, ничего не сообщая наружу), поэтому
    // при отсутствии ResizeObserver рост шапки ловит только resize.
    if (typeof root.addEventListener === 'function') {
      root.addEventListener('resize', onHeaderResize);
    }
    // Иконку перетащили при открытом окне — оно переезжает за ней.
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('wt-chat-bubble-move', onBubbleMove);
    }
    watching = true;
  }

  function onHeaderResize() {
    if (state !== OPEN) return;
    placePanel();
  }

  // Иконку перетащили — окно переезжает и точка роста снова в её центре.
  function onBubbleMove() {
    if (state !== OPEN) return;
    placePanel();
    aimOrigin();
  }

  function unwatchHeader() {
    if (!watching) return;
    watching = false;
    if (headerWatch) {
      try { headerWatch.disconnect(); } catch (error) { /* уже отключён */ }
      headerWatch = null;
    }
    if (typeof root.removeEventListener === 'function') {
      root.removeEventListener('resize', onHeaderResize);
    }
    if (typeof document.removeEventListener === 'function') {
      document.removeEventListener('wt-chat-bubble-move', onBubbleMove);
    }
  }

  // Точка роста окна — центр плавающей иконки в координатах панели. Без иконки
  // окно растёт из нижней середины, как обычное модальное окно.
  function aimOrigin() {
    if (!panel) return;
    panel.style.transformOrigin = '50% 100%';
    const bubble = root.wtChatBubble;
    if (!bubble || typeof bubble.position !== 'function') return;
    let point = null;
    try { point = bubble.position(); } catch (error) { return; }
    if (!point) return;
    const box = panel.getBoundingClientRect ? panel.getBoundingClientRect() : null;
    if (!box || !box.width || !box.height) return;
    const cx = num(point.x) + BUBBLE_SIZE / 2;
    const cy = num(point.y) + BUBBLE_SIZE / 2;
    panel.style.transformOrigin =
      Math.round(cx - num(box.left)) + 'px ' + Math.round(cy - num(box.top)) + 'px';
  }

  // ===================== событие для ленты =====================

  function fire(isOpen) {
    const detail = { open: isOpen };
    let event = null;
    try {
      event = new root.CustomEvent('wt-chat-window', { detail: detail });
    } catch (error) {
      event = { type: 'wt-chat-window', detail: detail };
    }
    try { document.dispatchEvent(event); } catch (error) { /* слушателей нет — не страшно */ }
  }

  // ===================== открыть и закрыть =====================

  function open() {
    const tab = byId(TAB_ID);
    if (!tab) return false;          // чата в разметке нет — открывать нечего
    if (state === OPEN) return true; // уже открыто: вторую панель не делаем

    // Открыли во время сворачивания — отменяем анимацию и оставляем окно как
    // было. Событие не шлём: для ленты состояние и не менялось.
    if (state === CLOSING) {
      if (outTimer) { root.clearTimeout(outTimer); outTimer = 0; }
      if (panel) panel.classList.remove('chat-window-out');
      state = OPEN;
      watchHeader(); // сворачивание отменили — слежение за шапкой вернулось
      return true;
    }

    if (!ensure()) return false;
    opener = document.activeElement;

    placePanel();
    // Показываем до измерения: у скрытой панели нет размеров.
    if (panel) panel.hidden = false;
    if (backdrop) backdrop.hidden = false;
    aimOrigin();
    if (panel) {
      if (motionAllowed()) panel.classList.add('chat-window-anim');
      else panel.classList.remove('chat-window-anim');
    }

    tab.classList.add('active');
    if (document.body && document.body.classList) document.body.classList.add('chat-window-open');

    state = OPEN;
    watchHeader();
    const input = byId('chatText');
    if (input && typeof input.focus === 'function') {
      try { input.focus({ preventScroll: true }); } catch (error) { /* фокус не критичен */ }
    }
    fire(true);
    return true;
  }

  function close() {
    if (state !== OPEN) return;   // закрыто или уже сворачивается — ничего
    state = CLOSING;
    // Шапка больше не нужна: снимаем наблюдателя сразу, ещё до анимации.
    // Панель при этом остаётся на экране до finish() — верх ей уже не меняют.
    unwatchHeader();
    const tab = byId(TAB_ID);

    const finish = function () {
      outTimer = 0;
      state = CLOSED;
      if (panel) {
        panel.hidden = true;
        panel.classList.remove('chat-window-anim');
        panel.classList.remove('chat-window-out');
      }
      if (backdrop) backdrop.hidden = true;
      if (tab && tab.classList) tab.classList.remove('active');
      if (document.body && document.body.classList) document.body.classList.remove('chat-window-open');
      const returnTo = opener;
      opener = null;
      if (typeof root.__wtFocusReturn === 'function') {
        root.__wtFocusReturn(returnTo, function () { return byId('chatBubble'); });
      }
      fire(false);
    };

    if (panel && motionAllowed()) {
      panel.classList.add('chat-window-out');
      outTimer = root.setTimeout(finish, OUT_MS);
    } else {
      finish();
    }
  }

  // ===================== закрытие жестами =====================

  // Нажатие на затемнение запоминаем отдельно от клика: клик от того же тапа,
  // которым окно открыли, приходит уже затемнению и закрывать чат не должен.
  let backdropDown = false;

  function onBackdropDown() { backdropDown = true; }

  function onBackdrop() {
    const pressed = backdropDown;
    backdropDown = false;
    if (!pressed) return;   // это «эхо» тапа, открывшего окно
    close();
  }

  function onCollapse() { close(); }

  // Слушатель висит всегда, но срабатывает только при открытом окне: иначе Esc
  // закрывал бы чат, которого на экране нет.
  //
  // Если поверх чата открыто окно подтверждения, Esc принадлежит ему: иначе одно
  // нажатие закрыло бы и подтверждение, и чат. pretty-confirm держит функцию
  // своего закрытия в window.__closeActiveConfirmation, пока диалог открыт.
  //
  // Слушаем в фазе перехвата: pretty-confirm ловит Esc раньше (он загружается
  // раньше нас) и в своём обработчике сразу обнуляет эту функцию. С перехватом
  // мы смотрим на неё до того, как подтверждение начнёт закрываться.
  function onKeydown(event) {
    if (state !== OPEN) return;
    const key = event && (event.key || event.code);
    if (key !== 'Escape' && key !== 'Esc') return;
    if (typeof root.__closeActiveConfirmation === 'function') return;
    // Escape закрывает только верхний слой: если над чатом открыт видимый
    // слой (подтверждение, жалоба, настройки, диагностика, меню, окно), чат
    // остаётся открытым — независимо от того, куда сейчас поставлен фокус.
    const target = event && event.target;
    if (typeof root.__wtHasLayerAbove === 'function') {
      if (root.__wtHasLayerAbove(10070, panel)) return;
    } else if (target && typeof target.closest === 'function'
        && target.closest('dialog[open], .pcm-overlay.pcm-open, .bug-report-dialog[open], .bug-report-shot-view, .bug-report-mark, .bug-bulk-modal, #wtDiagOverlay.is-open, #settingsModal.open, #settingsCategoryModal.open, #wtAccountMenu, .tp-overlay, .modal.open, #onlineSheet:not([hidden])')) return;
    if (event.cancelable && typeof event.preventDefault === 'function') event.preventDefault();
    close();
  }

  document.addEventListener('keydown', onKeydown, true);

  // Переключатель для иконки: открыт — закрыть, закрыт — открыть. Жалоба №64.
  function toggle() {
    if (state === OPEN || state === CLOSING) { close(); return false; }
    return open();
  }

  root.wtChatWindow = {
    open: open,
    close: close,
    toggle: toggle,
    isOpen: function () { return state !== CLOSED; }
  };
})(typeof window !== 'undefined' ? window : globalThis);
