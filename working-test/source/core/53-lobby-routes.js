// Цепочки плиток приветственного экрана: каждая ведёт прямо в свой экран
// (решение владельца 01.12.2026).
//
// Раньше плитка «Игры» нажимала кнопку аркады в шапке, лобби закрывалось, а
// активной вкладкой оставалась «Линия» — после закрытия игры человек видел
// пустой рабочий экран. Теперь у каждой плитки своя цепочка: экран открывается
// поверх лобби (или вместо него), а возврат всегда ведёт в лобби, а не на
// «Линию». Линию и рейсы открывает только вход в смену.
//
// Файл — classic script (IIFE → globalThis). Реальные экраны приложения
// приходят снаружи обработчиками, поэтому маршруты проверяются без браузера.
(function (root) {
  'use strict';

  // kind:
  //   dialog — окно поверх лобби (аркада, история версий);
  //   modal  — форма поверх лобби (настройки, смена, управление сменами);
  //   sheet  — лист поверх лобби (кто онлайн);
  //   tab    — раздел приложения: лобби уступает экран, назад — «← Лобби»;
  //   screen — отдельный полноэкранный экран (табель): назад — своя кнопка;
  //   lobby  — действие внутри лобби (заявки);
  //   none   — экрана ещё нет («Чат · скоро»).
  const ROUTES = Object.freeze({
    games: Object.freeze({ kind: 'dialog', label: 'Игры' }),
    timesheet_history: Object.freeze({ kind: 'screen', label: 'Табель прошлых смен', back: 'tabel' }),
    directories: Object.freeze({ kind: 'tab', tab: 'archive', label: 'Справочники' }),
    history: Object.freeze({ kind: 'dialog', label: 'История' }),
    settings: Object.freeze({ kind: 'modal', label: 'Настройки' }),
    admin: Object.freeze({ kind: 'tab', tab: 'admin', label: 'Админка' }),
    online: Object.freeze({ kind: 'sheet', label: 'Кто онлайн' }),
    chat: Object.freeze({ kind: 'none', label: 'Чат' }),
    start: Object.freeze({ kind: 'modal', label: 'Открыть смену' }),
    manage: Object.freeze({ kind: 'modal', label: 'Мои смены' }),
    requests: Object.freeze({ kind: 'lobby', label: 'Заявки' })
  });

  // Рабочие экраны, которые без смены не открываются. Проверка нужна тестам и
  // будущим маршрутам: ни один маршрут лобби не имеет права вести сюда.
  const WORK_TABS = Object.freeze(['line', 'trucks', 'report']);

  function routeOf(id) {
    return Object.prototype.hasOwnProperty.call(ROUTES, id) ? ROUTES[id] : null;
  }

  function createLobbyRoutes(options) {
    const config = options || {};
    const handlers = config.handlers || {};
    const notify = typeof config.notify === 'function' ? config.notify : function () {};

    // Возвращает понятный итог: тест и вызывающий код видят и маршрут, и
    // причину отказа. Молча ничего не делаем только у «Чат · скоро».
    function open(id) {
      const route = routeOf(id);
      if (!route) return { ok: false, id: id, code: 'unknown-section' };
      if (route.kind === 'none') {
        notify('Раздел ещё в разработке: появится позже.', false);
        return { ok: false, id: id, route: route, code: 'coming-soon' };
      }
      const handler = handlers[id];
      if (typeof handler !== 'function') {
        return { ok: false, id: id, route: route, code: 'unavailable' };
      }
      try {
        const result = handler(route);
        if (result === false) return { ok: false, id: id, route: route, code: 'unavailable' };
        return { ok: true, id: id, route: route };
      } catch (error) {
        return { ok: false, id: id, route: route, code: 'failed', error: error };
      }
    }

    return {
      open,
      route: routeOf,
      ids: function () { return Object.keys(ROUTES); },
      needsBack: function (id) {
        const route = routeOf(id);
        return !!route && route.kind === 'screen';
      },
      // Маршруты, которые уводят из лобби в раздел приложения.
      tabRoutes: function () {
        return Object.keys(ROUTES).filter(id => ROUTES[id].kind === 'tab');
      }
    };
  }

  root.WorkingTestLobbyRoutes = Object.freeze({
    createLobbyRoutes: createLobbyRoutes,
    routeOf: routeOf,
    ROUTES: ROUTES,
    WORK_TABS: WORK_TABS,
    // Ни один маршрут лобби не открывает рабочие экраны: это проверяется
    // тестом, чтобы новая плитка не вернула дефект «пустая Линия».
    opensWorkTab: function (id) {
      const route = routeOf(id);
      return !!route && !!route.tab && WORK_TABS.indexOf(route.tab) >= 0;
    }
  });
})(typeof window !== 'undefined' ? window : globalThis);
