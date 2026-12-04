// Окно чата: вкладка чата вылетает из плавающей иконки и сворачивается обратно.
//
// Решение владельца 02.12.2026: чат — не вкладка, а окно поверх того экрана, с
// которого его открыли. Внизу остаётся плавающая иконка (chat-bubble), окно
// вылетает из неё и в неё же сворачивается. Разметка ленты не меняется: модуль
// только переносит #tab-chat в свою панель и показывает или прячет её.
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
  const GAP = 8;                          // зазор от низа шапки до верха окна

  // Три состояния: закрыто, открыто и «сворачивается» (панель ещё на экране,
  // идёт анимация 220 мс). Пока панель видна, окно для всех считается открытым.
  const CLOSED = 'closed';
  const OPEN = 'open';
  const CLOSING = 'closing';

  let panel = null;
  let backdrop = null;
  let state = CLOSED;
  let outTimer = 0;     // ожидание конца анимации сворачивания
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

  function placePanel() {
    setVar(panel, '--chat-window-top', (headerBottom() + GAP) + 'px');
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
        watching = true;
        return;
      } catch (error) {
        headerWatch = null; // не смогли — уходим на запасной путь
      }
    }
    // Браузер без ResizeObserver: остаётся поворот и изменение размера окна.
    // Отдельного события о появлении строки «Последнее действие» в проекте
    // нет (её показывает renderStatusTicker, ничего не сообщая наружу), своё
    // событие здесь не выдумываем — ограничиваемся resize.
    if (typeof root.addEventListener === 'function') {
      root.addEventListener('resize', onHeaderResize);
      watching = true;
    }
  }

  function onHeaderResize() {
    if (state !== OPEN) return;
    placePanel();
  }

  function unwatchHeader() {
    if (!watching) return;
    watching = false;
    if (headerWatch) {
      try { headerWatch.disconnect(); } catch (error) { /* уже отключён */ }
      headerWatch = null;
      return;
    }
    if (typeof root.removeEventListener === 'function') {
      root.removeEventListener('resize', onHeaderResize);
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
    if (event.cancelable && typeof event.preventDefault === 'function') event.preventDefault();
    close();
  }

  document.addEventListener('keydown', onKeydown, true);

  root.wtChatWindow = {
    open: open,
    close: close,
    isOpen: function () { return state !== CLOSED; }
  };
})(typeof window !== 'undefined' ? window : globalThis);
