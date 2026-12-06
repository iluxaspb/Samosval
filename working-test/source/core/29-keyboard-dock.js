// Нижнее меню и экранная клавиатура (жалоба №89, 06.12.2026).
// В APK (Android WebView с adjustResize) клавиатура уменьшает окно, и нижнее
// меню, закреплённое внизу, поднимается вместе с ней: занята половина экрана,
// в таблице видно три строки. В обычном Chrome клавиатура накрывает страницу
// и меню не двигает, поэтому там всё было нормально.
//
// Решение: пока клавиатура открыта, меню прячется (body.kb-open), а
// полноэкранный табель занимает освободившееся место. Клавиатуру узнаём по
// двум признакам: видимая область заметно меньше макета (Chrome) или окно
// просело при поле в фокусе (WebView adjustResize). Небольшая просадка от
// адресной строки браузера клавиатурой не считается.
//
// Здесь только чистые правила и подписка на события: DOM и окно передаются
// снаружи, поэтому правила проверяются без браузера.
(function (root) {
  'use strict';

  if (root.WorkingTestKeyboardDock) return;

  // Клавиатура занимает заметную часть экрана; адресная строка — десятки
  // пикселей. Порог посередине.
  const KEYBOARD_MIN_PX = 140;

  // Печатают только поля ввода: кнопка или пустое место клавиатуру не зовут.
  function editable(el) {
    if (!el) return false;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    return el.isContentEditable === true;
  }

  // Клавиатура открыта? base — обычная высота окна, layout — текущая высота
  // окна, visual — высота видимой области (visualViewport), editable — поле
  // ввода в фокусе.
  function keyboardOpen(env) {
    const e = env || {};
    const base = Number(e.base) || 0;
    const layout = Number(e.layout) || 0;
    const visual = Number(e.visual) || 0;
    if (layout > 0 && visual > 0 && layout - visual > KEYBOARD_MIN_PX) return true;
    if (base > 0 && layout > 0 && base - layout > KEYBOARD_MIN_PX && e.editable === true) return true;
    return false;
  }

  // Обычная высота окна не должна уменьшаться от клавиатуры: иначе после
  // закрытия клавиатуры меню «залипнет» спрятанным. Запоминаем высоту и
  // пересчитываем её только при смене ширины (поворот экрана).
  function nextBase(state, env) {
    const s = state || {};
    const e = env || {};
    const layout = Number(e.layout) || 0;
    const width = Number(e.width) || 0;
    if (!s.base || (width && s.width && width !== s.width)) {
      return { base: layout, width: width };
    }
    return { base: s.base, width: s.width || width };
  }

  // Подписка: держит body.kb-open в согласии с окном и фокусом.
  function attach(win, doc) {
    if (!win || !doc) return null;
    let state = nextBase({}, { layout: win.innerHeight, width: win.innerWidth });
    const body = doc.body;

    function sync() {
      state = nextBase(state, { layout: win.innerHeight, width: win.innerWidth });
      const vv = win.visualViewport;
      const open = keyboardOpen({
        base: state.base,
        layout: win.innerHeight,
        visual: vv ? vv.height : undefined,
        editable: editable(doc.activeElement)
      });
      if (body && body.classList) body.classList.toggle('kb-open', open);
      return open;
    }

    const on = (target, type) => {
      if (target && typeof target.addEventListener === 'function') target.addEventListener(type, sync);
    };
    on(win, 'resize');
    on(win, 'orientationchange');
    on(doc, 'focusin');
    on(doc, 'focusout');
    const vv = win.visualViewport;
    on(vv, 'resize');
    on(vv, 'scroll');

    sync();
    return { sync: sync };
  }

  const api = { KEYBOARD_MIN_PX: KEYBOARD_MIN_PX, editable: editable, keyboardOpen: keyboardOpen, nextBase: nextBase, attach: attach };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  Object.freeze(api);
  root.WorkingTestKeyboardDock = api;
})(typeof window !== 'undefined' ? window : globalThis);
