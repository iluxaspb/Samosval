
const firebaseConfig = {
    apiKey: "AIzaSyB42a5kp__3i9rD2BocdnOuKKoSlvEFLI4",
    authDomain: "samosval-test.firebaseapp.com",
    projectId: "samosval-test",
    messagingSenderId: "537285153088",
    storageBucket: "samosval-test.firebasestorage.app",
    appId: "1:537285153088:web:cc40d712f36581784a2aa5"
  };

  // ==========================================
  // ВСТРОЕННАЯ КОНСОЛЬ ОТЛАДКИ
  // ==========================================
  // Журнал живёт не только в памяти: последние записи сохраняются в
  // localStorage, поэтому после перезагрузки страницы причина сбоя остаётся
  // на месте. Пишутся не только ошибки, но и действия приложения: запросы к
  // серверу, обрыв/восстановление связи, отказы заявок и смен.
  const appConsoleLogs = [];
  const APP_CONSOLE_MAX = 800;
  const APP_CONSOLE_STORE_KEY = 'wt_console_v1';
  const APP_CONSOLE_TEXT_MAX = 2000;
  const APP_CONSOLE_SHARE_MAX = 40000;
  const APP_CONSOLE_SAVE_GAP_MS = 2000;
  let consoleFilterMode = 'all';
  let _consoleSaveTimer = null;
  let _consoleLastSaveAt = 0;
  const _origConsoleLog = console.log.bind(console);
  const _origConsoleWarn = console.warn.bind(console);
  const _origConsoleError = console.error.bind(console);
  const _origConsoleInfo = console.info.bind(console);

  // Только текст: объекты сериализуются безопасно (без падения на циклических
  // ссылках), секреты и телефоны вырезаются, запись обрезается до 2000 символов.
  function _consoleJson(value) {
    const seen = new WeakSet();
    return JSON.stringify(value, (key, item) => {
      if (typeof item === 'bigint') return String(item);
      if (typeof item === 'object' && item !== null) {
        if (seen.has(item)) return '[циклическая ссылка]';
        seen.add(item);
      }
      return item;
    });
  }

  function _consoleCleanText(value) {
    let text;
    if (typeof value === 'string') text = value;
    else if (value instanceof Error) text = value.message + (value.stack ? '\n' + value.stack.split('\n').slice(1,3).join(' ') : '');
    else if (typeof value === 'object' && value !== null) { try { text = _consoleJson(value); } catch(e) { text = String(value); } }
    else text = String(value);
    text = text
      .replace(/Bearer\s+[A-Za-z0-9._-]+/g, 'Bearer ***')
      .replace(/"token"\s*:\s*"[^"]*"/g, '"token":"***"')
      .replace(/\bpassword\s*=\s*[^\s&;]+/gi, 'password=***')
      .replace(/\+7\d{10}\b/g, '+7**********');
    return text;
  }

  function _consoleArgsText(args) {
    const text = (args || []).map(_consoleCleanText).filter(part => part !== '').join(' ');
    if (text.length > APP_CONSOLE_TEXT_MAX) return text.slice(0, APP_CONSOLE_TEXT_MAX - 1) + '…';
    return text;
  }

  // --- сохранение журнала между перезагрузками ---
  function _saveConsoleNow() {
    try {
      localStorage.setItem(APP_CONSOLE_STORE_KEY, _consoleJson(appConsoleLogs));
    } catch(e) {}
  }
  // Частая запись тормозит телефон, поэтому не чаще раза в 2 секунды.
  // При уходе со страницы (beforeunload/pagehide) сохраняем принудительно.
  function _scheduleConsoleSave() {
    if (_consoleSaveTimer) return;
    const wait = Math.max(0, APP_CONSOLE_SAVE_GAP_MS - (Date.now() - _consoleLastSaveAt));
    _consoleSaveTimer = setTimeout(() => {
      _consoleSaveTimer = null;
      _consoleLastSaveAt = Date.now();
      _saveConsoleNow();
    }, wait);
  }
  function _flushConsoleSave() {
    if (_consoleSaveTimer) { clearTimeout(_consoleSaveTimer); _consoleSaveTimer = null; }
    _consoleLastSaveAt = Date.now();
    _saveConsoleNow();
  }
  // Битый JSON не должен ронять приложение: молча начинаем с пустого журнала.
  function _restoreConsole() {
    try {
      const raw = localStorage.getItem(APP_CONSOLE_STORE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (!Array.isArray(saved)) return;
      saved.forEach(item => {
        if (!item || typeof item !== 'object') return;
        const text = typeof item.text === 'string' ? item.text : '';
        if (!text) return;
        appConsoleLogs.push({
          type: typeof item.type === 'string' && item.type ? item.type : 'log',
          text: text.slice(0, APP_CONSOLE_TEXT_MAX),
          ts: Number.isFinite(item.ts) ? item.ts : Date.now(),
          src: typeof item.src === 'string' && item.src ? item.src : 'app'
        });
      });
      while (appConsoleLogs.length > APP_CONSOLE_MAX) appConsoleLogs.shift();
    } catch(e) { appConsoleLogs.length = 0; }
  }
  _restoreConsole();
  try {
    window.addEventListener('beforeunload', _flushConsoleSave);
    window.addEventListener('pagehide', _flushConsoleSave);
  } catch(e) {}

  function _pushConsoleEntry(type, src, text) {
    try {
      appConsoleLogs.push({ type, text, ts: Date.now(), src });
      while (appConsoleLogs.length > APP_CONSOLE_MAX) appConsoleLogs.shift();
      _scheduleConsoleSave();
      renderConsoleIfActive();
    } catch(e) {}
  }

  function _addConsoleEntry(type, args, src) {
    _pushConsoleEntry(type, src || (type === 'error' ? 'error' : 'app'), _consoleArgsText(args));
  }

  // Публичный вход в журнал: appLog('log', 'net', 'GET /api/v1/shifts → 200').
  function appLog(type, src, ...args) {
    const text = _consoleArgsText(args);
    if (!text) return '';
    _pushConsoleEntry(String(type || 'log'), String(src || 'app'), text);
    return text;
  }
  window.appLog = appLog;

  console.log = function(...args) { _addConsoleEntry('log', args, 'app'); _origConsoleLog.apply(console, args); };
  console.warn = function(...args) { _addConsoleEntry('warn', args, 'app'); _origConsoleWarn.apply(console, args); };
  console.error = function(...args) { _addConsoleEntry('error', args, 'error'); _origConsoleError.apply(console, args); };
  console.info = function(...args) { _addConsoleEntry('info', args, 'app'); _origConsoleInfo.apply(console, args); };

  // Запросы к серверу: session-client.mjs зовёт это после каждого ответа или
  // ошибки. Только метод, путь без query, код и время — ни тел, ни токенов.
  function __wtLogRequest(info) {
    try {
      if (!info || typeof info !== 'object') return;
      const method = String(info.method || 'GET').toUpperCase();
      let path = String(info.path || '');
      const cut = path.search(/[?#]/);
      if (cut >= 0) path = path.slice(0, cut);
      const status = Number(info.status) || 0;
      const ms = Number.isFinite(info.ms) ? Math.max(0, Math.round(info.ms)) : 0;
      const code = typeof info.code === 'string' ? info.code : '';
      let text = method + ' ' + (path || '—') + ' → ' + (status ? status : 'нет ответа') + ' · ' + ms + ' мс';
      if (code) text += ' · код ' + code;
      appLog(status && status < 400 ? 'log' : 'warn', 'net', text);
      // Запрос без ответа или 5xx — повод для авто-жалобы (задача 2026-12-02,
      // часть 1). 4xx не ловим: это отказ по правилам (нет права, конфликт),
      // а не сбой приложения. Свои ограничители — в features/bug-report.js.
      //
      // Жалобы №12–13 (04.12.2026): авто-жалобы «GET /api/v1/session → нет
      // ответа» и «POST /api/v2/presence/heartbeat → нет ответа» приходили,
      // когда телефон уходил в фон, а приложение по команде само обрывало
      // запросы. Это не сбой: отмену делает сам клиент, а сервер тут ни при
      // чём. Поэтому авто-жалоба не заводится на:
      //   • собственный обрыв (`api-aborted`, `request-aborted`, `session-changed`);
      //   • таймаут в фоне (страница скрыта — сеть телефона засыпает);
      //   • таймаут отметки присутствия: сервер сам знает, что человек ушёл.
      // Жалобы №20–22 (04.12.2026): «GET /api/v1/games», «truck-phones» и
      // «archive/snapshot» → нет ответа с кодом api-unreachable за 9–30 мс.
      // По журналу Caddy эти запросы до сервера не дошли: браузер оборвал их
      // сам при уходе телефона в фон (net::ERR_ABORTED приходит как
      // «Failed to fetch»). Поэтому недоступность в фоне, как и таймаут в
      // фоне, — не сбой приложения.
      const deliberate = code === 'api-aborted' || code === 'request-aborted' ||
        code === 'session-changed';
      const background = typeof document !== 'undefined' && document.hidden === true;
      const presence = /presence|heartbeat/i.test(path);
      const quiet = deliberate ||
        (background && (code === 'api-timeout' || code === 'api-unreachable')) ||
        (code === 'api-timeout' && presence);
      if ((!status || status >= 500) && !quiet) {
        // Таймаут и обрыв связи — разные сбои: первый означает «сервер ответил
        // поздно», второй — «связи не было». Поэтому в тексте они различимы,
        // иначе медленный маршрут склеился бы с обрывом в одну карточку.
        const reason = status ? String(status) : code === 'api-timeout' ? 'нет ответа (таймаут)' : 'нет ответа';
        const detail = method + ' ' + (path || '—') + ' → ' + reason;
        const report = () => {
          try { window.__wtAutoError?.('net', detail); } catch (e) { /* автоловля не критична */ }
        };
        // «Нет ответа» — не доказательство отказа сервера (жалобы №23, №24,
        // №26, 04.12.2026). Пока телефон в фоне или меняет сеть, браузер
        // обрывает начатые запросы сам, а приходит это как api-unreachable.
        // Поэтому такой обрыв сначала проверяем пробой /health/live: ответил
        // — связь есть, жалоба была бы ложной. Таймаут пробы не ждёт: сервер
        // ответил поздно, значит маршрут действительно медленный.
        const connectionLost = !status && (code === 'api-unreachable' || !code);
        if (connectionLost && typeof window.__wtConfirmOutage === 'function') window.__wtConfirmOutage(report);
        else report();
      }
    } catch(e) {}
  }
  window.__wtLogRequest = __wtLogRequest;

  // Проба связи перед авто-жалобой «нет ответа». Дешёвый GET /health/live без
  // токена: сервер отвечает «жив» и тогда местный обрыв запроса — не его сбой.
  // Не ответил за четыре секунды или ответил ошибкой — недоступность настоящая,
  // и жалоба уходит. Ошибка самой пробы тоже считается недоступностью: лучше
  // лишняя жалоба о реальном сбое, чем молчание о нём.
  const SERVER_PROBE_MS = 4000;
  window.__wtConfirmOutage = function (report) {
    let settled = false;
    let timer = 0;
    const done = alive => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      timer = 0;
      if (alive) return;
      try { report(); } catch (e) { /* автоловля не критична */ }
    };
    try {
      const base = typeof nasApiBase === 'function' ? String(nasApiBase() || '') : '';
      if (!base || typeof fetch !== 'function') { done(false); return; }
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      timer = setTimeout(() => {
        try { if (controller) controller.abort(); } catch (e) { /* уже отменён */ }
        done(false);
      }, SERVER_PROBE_MS);
      fetch(base + '/health/live', {
        method: 'GET',
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        ...(controller ? { signal: controller.signal } : {})
      }).then(response => done(Boolean(response && response.ok)), () => done(false));
    } catch (e) { done(false); }
  };

  // Исключения JS и необработанные отказы обещаний: сначала строка в журнал
  // консоли (как раньше), затем авто-жалоба. Два разных вызова, потому что
  // журнал нужен всегда, а жалоба — только человеку с правом 🐞.
  window.addEventListener('error', (e) => {
    const text = '[Uncaught] ' + (e.message||'') + ' — ' + (e.filename||'').split('/').pop() + ':' + (e.lineno||'');
    _addConsoleEntry('error', [text], 'error');
    try { window.__wtAutoError?.('js', text); } catch (err) { /* автоловля не критична */ }
  });
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason;
    const text = '[Promise rejection] ' + (r?.message || r || 'unknown');
    // Отмена собственного запроса — не сбой приложения (жалобы №12–13,
    // 04.12.2026). Браузер отвергает fetch с «signal is aborted without
    // reason», когда клиент сам закрывает запрос при возврате на экран или
    // уходе телефона в фон. В журнале строка остаётся, но авто-жалобы на неё
    // быть не должно: иначе каждая отмена выглядит как ошибка.
    const aborted = r?.name === 'AbortError' || /aborted without reason|AbortError/i.test(text);
    _addConsoleEntry(aborted ? 'info' : 'error', [text], aborted ? 'app' : 'error');
    if (!aborted) {
      try { window.__wtAutoError?.('js', text); } catch (err) { /* автоловля не критична */ }
    }
  });

  function renderConsoleIfActive() {
    const tabAdmin = document.getElementById('tab-admin');
    if (!tabAdmin || !tabAdmin.classList.contains('active')) return;
    const sec = document.getElementById('admin-sub-console');
    if (!sec || !sec.classList.contains('active')) return;
    renderConsole();
  }

  // Фильтр «Все» показывает всё; остальные — по типу записи или по её
  // источнику (кнопка «Сеть» отбирает записи с src:'net').
  function _consoleMatches(entry, mode) {
    if (mode === 'all') return true;
    return entry.type === mode || entry.src === mode;
  }

  function renderConsole() {
    const view = document.getElementById('consoleView');
    if (!view) return;
    const filtered = appConsoleLogs.filter(l => _consoleMatches(l, consoleFilterMode));
    if (!filtered.length) { view.innerHTML = '<div style="color:#475569; text-align:center; padding:20px; font-family:sans-serif;">Пусто</div>'; return; }
    view.innerHTML = filtered.slice(-APP_CONSOLE_MAX).map(l => {
      const color = l.type === 'error' ? '#f87171' : l.type === 'warn' ? '#fbbf24' : l.type === 'info' ? '#60a5fa' : l.type === 'net' ? '#7dd3fc' : '#94a3b8';
      const icon = l.type === 'error' ? '❌' : l.type === 'warn' ? '⚠️' : l.type === 'info' ? 'ℹ️' : l.type === 'net' ? '⇄' : '›';
      const time = new Date(l.ts).toLocaleTimeString('ru-RU', {hour:'2-digit',minute:'2-digit',second:'2-digit'});
      const safeText = String(l.text).replace(/[&<>]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
      const src = l.src && l.src !== 'app' ? `<span style="color:#64748b; font-size:9px;">[${String(l.src).replace(/[&<>]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]))}]</span> ` : '';
      return `<div style="color:${color}; border-bottom:1px solid #1e293b; padding:5px 0; word-break:break-all; user-select:text; font-family:'Courier New',monospace;"><span style="color:#475569; font-size:9px;">${time}</span> ${icon} ${src}${safeText}</div>`;
    }).join('');
    requestAnimationFrame(() => { view.scrollTop = view.scrollHeight; });
  }

  // Текст журнала: время + тип + источник + текст. Для отправки берём только
  // последние записи в пределах лимита, чтобы «Поделиться» не упало.
  function _consoleText(list, limit) {
    let text = list.map(l => {
      const time = new Date(l.ts).toLocaleTimeString('ru-RU');
      const src = l.src && l.src !== 'app' ? ` [${l.src}]` : '';
      return `[${time}] [${String(l.type).toUpperCase()}]${src} ${l.text}`;
    }).join('\n');
    if (limit && text.length > limit) {
      text = text.slice(text.length - limit);
      const nl = text.indexOf('\n');
      if (nl >= 0) text = text.slice(nl + 1);
    }
    return text;
  }

  function consoleClear() {
    appConsoleLogs.length = 0;
    try { localStorage.removeItem(APP_CONSOLE_STORE_KEY); } catch(e) {}
    renderConsole();
    if (typeof showToastEl === 'function') showToastEl('🗑 Консоль очищена', false);
  }
  async function consoleCopy() {
    const filtered = appConsoleLogs.filter(l => _consoleMatches(l, consoleFilterMode));
    if (!filtered.length) { if (typeof showToastEl === 'function') showToastEl('Нечего копировать', true); return; }
    const text = _consoleText(filtered, 0);
    try { await navigator.clipboard.writeText(text); if (typeof showToastEl === 'function') showToastEl('📋 Скопировано в буфер', false); }
    catch(e) { if (typeof showToastEl === 'function') showToastEl('⚠️ Браузер заблокировал копирование', true); }
  }
  // «Отправить»: системное «Поделиться», а если его нет — копирование в буфер.
  async function consoleShare() {
    const filtered = appConsoleLogs.filter(l => _consoleMatches(l, consoleFilterMode));
    if (!filtered.length) { if (typeof showToastEl === 'function') showToastEl('Нечего отправлять', true); return; }
    const text = _consoleText(filtered, APP_CONSOLE_SHARE_MAX);
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        await navigator.share({ title: 'Журнал Самосвал', text });
        return;
      } catch(e) {
        // Пользователь передумал — молча выходим, без ошибки и без копии.
        if (e && e.name === 'AbortError') return;
        // Поделиться не получилось (нет жеста, запрет браузера) — копируем.
      }
    }
    try {
      await navigator.clipboard.writeText(text);
      if (typeof showToastEl === 'function') showToastEl('Журнал скопирован — вставьте в сообщение', false);
    } catch(e) {
      if (typeof showToastEl === 'function') showToastEl('Не удалось отправить журнал', true);
    }
  }
  function consoleFilter(mode) {
    consoleFilterMode = mode;
    document.querySelectorAll('[data-console-filter]').forEach(b => {
      if (b.dataset.consoleFilter === mode) { b.classList.add('btn-quick'); b.classList.remove('btn-secondary'); }
      else { b.classList.remove('btn-quick'); b.classList.add('btn-secondary'); }
    });
    renderConsole();
  }

  const FORCED_ADMIN_EMAIL = 'iluxaspb@gmail.com';
  const GAI_PDF_DELAY_MS = 60000;

  // short — подпись для узкой шапки: полное слово там не помещается и
  // выдавливает монеты и игры (решение владельца 01.12.2026).
  const ROLES = {
    admin: { label: 'Администратор', short: 'АДМИН', icon: '👑', color: 'admin' },
    senior_foreman: { label: 'Старший прораб', short: 'СТ. ПРОРАБ', icon: '👑', color: 'senior_foreman' },
    foreman: { label: 'Прораб', short: 'ПРОРАБ', icon: '🔧', color: 'foreman' },
    master: { label: 'Мастер', short: 'МАСТЕР', icon: '🛠', color: 'master' },
    lopater: { label: 'Лопатер', short: 'ЛОПАТЁР', icon: '🪏', color: 'lopater' },
    viewer: { label: 'Наблюдатель', short: 'НАБЛЮД.', icon: '👁', color: 'viewer' }
  };

  const ALL_TABS = ['line', 'timesheet', 'report', 'archive', 'trucks', 'analytics', 'chat', 'backup', 'admin'];
  const TAB_LABELS = { timesheet: 'Табель', line: 'Линия', report: 'Сводка', archive: 'Архив', trucks: 'База', analytics: 'Аналитика', chat: 'Чат', backup: 'Резерв', admin: 'Админ' };

  const ALL_ACTIONS = [
    'timesheet_edit', 'timesheet_manage', 'timesheet_export',
    'start_shift', 'close_shift', 'edit_line', 'action_arrive', 'action_load', 'action_ttn', 'action_no_return', 'line_timer_reset', 'undo_action',
    'view_truck_phone', 'call_truck_phone', 'add_truck_phone',
    'edit_logs', 'manage_trucks', 'manage_objects', 'archive_edit', 'archive_delete', 'import_backup',
    'view_card_stats', 'view_header', 'undo_any', 'view_gai_report', 'view_reis_in_ticker',
    // Общий чат: видимость вкладки — в списке вкладок, право писать — здесь.
    'chat_write'
  ];
  const ACTION_LABELS = {
    timesheet_edit: 'Табель: часы и материалы', timesheet_manage: 'Табель: справочники и экипажи', timesheet_export: 'Табель: выгрузка CSV',
    start_shift: 'Начать смену', close_shift: 'Закрыть смену', edit_line: 'Изменять линию',
    action_arrive: 'Кнопка «Приехал»', action_load: 'Кнопка «Погрузка»', action_ttn: 'Кнопка «ТТН»', action_no_return: 'Кнопка «Самосвал больше не приедет»', line_timer_reset: 'Сброс таймера ходки (долгое удержание кнопки «Ходка»)',
    undo_action: 'Отменять СВОИ действия', undo_any: 'Отменять действия ЛЮБОГО пользователя',
    view_truck_phone: 'Читать телефон самосвала', call_truck_phone: 'Кнопка Позвонить', add_truck_phone: 'Добавлять отсутствующий телефон',
    edit_logs: 'Редактировать рейсы', manage_trucks: 'Управлять базой самосвалов', manage_objects: 'Управлять базой объектов',
    archive_edit: 'Редактировать архив', archive_delete: 'Удалять из архива', import_backup: 'Импорт бэкапа',
    view_card_stats: 'Показывать рейсы/объем на карточках', view_header: 'Показывать верхнюю панель (шапку)',
    view_gai_report: 'Показывать отчет ГАИ', view_reis_in_ticker: 'Показывать № рейса в статус-баре',
    chat_write: 'Писать в чат'
  };

  ALL_ACTIONS.push('history_view','history_undo_own','history_undo_any','history_redo_own','history_redo_any');
  Object.assign(ACTION_LABELS,{"history_view": "Открывать журнал отмены и восстановления", "history_undo_own": "Отменять свои действия в журнале", "history_undo_any": "Отменять любые действия в журнале", "history_redo_own": "Восстанавливать свои действия в журнале", "history_redo_any": "Восстанавливать любые действия в журнале"});
  // Гранулярные права на вкладки табеля. Если роли ни одно из них не выдано,
  // табель показывает все вкладки как раньше (обратная совместимость).
  ALL_ACTIONS.push('tabel_tab_shift','tabel_tab_table','tabel_tab_request','tabel_tab_catalog','tabel_tab_history');
  Object.assign(ACTION_LABELS,{"tabel_tab_shift": "Табель: Смена", "tabel_tab_table": "Табель: Таблица", "tabel_tab_request": "Табель: Заявки", "tabel_tab_catalog": "Табель: Справочник", "tabel_tab_history": "Табель: История"});
  const DEFAULT_PERMISSIONS = {
    // Старший прораб: все права прораба плюс сброс таймера ходки.
    senior_foreman: { tabs: ['line', 'report', 'archive', 'trucks', 'analytics', 'chat', 'backup'], actions: ['start_shift', 'close_shift', 'edit_line', 'action_arrive', 'action_load', 'action_ttn', 'action_no_return', 'line_timer_reset', 'undo_action', 'undo_any', 'edit_logs', 'manage_trucks', 'manage_objects', 'archive_edit', 'archive_delete', 'view_card_stats', 'view_header', 'view_gai_report', 'view_reis_in_ticker', 'chat_write'] },
    foreman: { tabs: ['line', 'report', 'archive', 'trucks', 'analytics', 'chat', 'backup'], actions: ['start_shift', 'close_shift', 'edit_line', 'action_arrive', 'action_load', 'action_ttn', 'action_no_return', 'line_timer_reset', 'undo_action', 'undo_any', 'edit_logs', 'manage_trucks', 'manage_objects', 'archive_edit', 'archive_delete', 'view_card_stats', 'view_header', 'view_gai_report', 'view_reis_in_ticker', 'chat_write'] },
    master: { tabs: ['line', 'report', 'archive', 'analytics', 'chat'], actions: ['start_shift', 'edit_line', 'action_arrive', 'action_load', 'action_ttn', 'action_no_return', 'line_timer_reset', 'undo_action', 'view_card_stats', 'view_header', 'view_gai_report', 'view_reis_in_ticker', 'chat_write'] },
    lopater: { tabs: ['line', 'report', 'chat'], actions: ['action_arrive', 'action_load', 'undo_action', 'view_card_stats', 'view_header', 'chat_write'] },
    // Наблюдатель видит чат, но писать не может (решение владельца 02.12.2026).
    viewer: { tabs: ['line', 'report', 'archive', 'analytics', 'chat'], actions: ['view_card_stats', 'view_header', 'view_gai_report', 'view_reis_in_ticker'] }
  };

  // Если приложение открыто с домена Ubuntu — API по тому же origin:
  // это убирает CORS, порты и внешние блокировки.
  const WORKING_TEST_UBUNTU_API_BASE = (typeof location !== 'undefined' && location.hostname === 'samosval-test.iluxa.pro')
    ? location.origin
    : 'https://samosval-test.iluxa.pro';
  // Рабочая версия всегда работает через Ubuntu API (NAS-рантайм). Firebase
  // SDK не загружается (см. shell.html): все обращения firebase.* в активном
  // коде — за флагом FIREBASE_SDK_PRESENT, который здесь всегда false.
  // firebaseConfig остаётся: projectId используется в ключах localStorage.
  const FIREBASE_SDK_PRESENT = typeof firebase !== 'undefined';
  const workingFirebaseApp = null;
  const auth = null;
  // Заглушка db/refs для мёртвых Firebase-веток: построение цепочки
  // (.collection().doc()) ничего не бросает, но любой await такого объекта
  // отклоняется понятной ошибкой — мёртвые ветки падают громко, а загрузка
  // приложения не ломается.
  function makeFirebaseStub() {
    const unavailable = new Error('Firebase SDK не загружен: рабочая версия использует Ubuntu API');
    const stub = new Proxy(function () {}, {
      get(target, key) {
        if (key === 'then') return (resolve, reject) => Promise.reject(unavailable).then(resolve, reject);
        if (key === 'catch' || key === 'finally') return (fn) => Promise.reject(unavailable)[key](fn);
        if (key === Symbol.toPrimitive || key === 'toString') return () => 'firebase-unavailable';
        return stub;
      },
      apply() { return stub; }
    });
    return stub;
  }
  let secondaryApp;
  if (FIREBASE_SDK_PRESENT) {
    // Инвариант NAS-сборки: SDK не загружается. Если скрипты вернули в shell,
    // падаем громко на старте, а не по загадочным ошибкам в рантайме.
    throw new Error('Firebase SDK загружен, но рабочая версия работает только через Ubuntu API');
  }
  const db = makeFirebaseStub();
  // Legacy versions stored passwords in localStorage. Remove these credentials.
  try { localStorage.removeItem('working-test-saved-pass'); } catch (e) { console.warn('Не удалось очистить старый пароль', e); }
  window.TestStorageState = FIREBASE_SDK_PRESENT ? window.TestStorageState : { persistent: false, error: 'firebase-sdk-not-loaded' };
  const WT_STORAGE_PREFIX = 'working-test:';
  const WORKSPACE_ID = 'main_workspace';
  const wsRef = db.collection('workspaces').doc(WORKSPACE_ID);
  const refs = {
    trucks: wsRef.collection('trucks'), objects: wsRef.collection('objects'), logs: wsRef.collection('logs'),
    truckStatus: wsRef.collection('truckStatus'), shift: wsRef.collection('shift').doc('current'),
    archive: wsRef.collection('archive'), trash: wsRef.collection('trash'), audit: wsRef.collection('audit'),
    coinTransactions: wsRef.collection('coinTransactions'),
    notifications: wsRef.collection('notifications'), plugins: wsRef.collection('plugins'),
    patches: wsRef.collection('patches')
  };
  const usersRef = db.collection('users');
  const permsRef = db.collection('settings').doc('permissions');
  const requestsRef = db.collection('registration_requests');
  const appConfigRef = db.collection('settings').doc('appConfig');

  const TRASH_DAYS = 30;
  const MS_PER_DAY = 24 * 60 * 60 * 1000;
  const MIN_CYCLE_MINUTES = 15;

  let settings = Object.assign({ hapticArrive: true, hapticLoad: true, hapticTtn: true, cycleMinutes: MIN_CYCLE_MINUTES, holdLoad: 0.5, holdArrive: 0.5, holdTtn: 0.5 }, JSON.parse(localStorage.getItem('working-test-settings') || '{}'));

  let state = { trucks: [], objects: [], logs: [], truckStatus: {}, shift: null, restoredShifts: [], archive: [], trash: [], audit: [], notifications: [], users: [], requests: [], plugins: [], patches: [] };
  // Object IDs are stable across rename; snapshot names are only fallback.
  function objectTitle(id, fallback = '—') {
    return (state.objects || []).find(o => o.id === id)?.name || fallback || '—';
  }
  let permissionsConfig = JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS));
  let appConfig = { maxEnabled: false, maxUrl: '', maxToken: '', maxChatId: '', notifyStart: true, notifyArrive: true, notifyLoad: true, notifyTtn: true, notifyLineStart: true, notifyLineEnd: true };

  let unsubscribers = [];
  let currentEmail = '';
  let currentUid = '';
  let currentUserRole = null;
  let currentUserStatus = null;
  // Права хозяина смены (решение владельца 01.12.2026). Это НЕ роль: набор
  // включается только пока человек — хозяин открытой смены, и только в ней.
  // `shiftOwnerRights` приходит из сеанса вместе с правами роли, а
  // `shiftMemberSelfRights` — личные права, которые выдал хозяин: `granted`
  // добавляет, `denied` отбирает даже то, что даёт роль.
  let shiftOwnerRights = { tabs: [], actions: [] };
  let shiftMemberSelfRights = { granted: [], denied: [] };
  let shiftOwnerUid = '';
  let activeProfileKey = '';
  let permissionsLoaded = false; // === SECURITY: флаг готовности прав ===
  let currentUserNickname = '';
  let initialized = false;
  let viewingArchiveId = null;
  let viewingArchiveGAITable = false;
  let editingLogId = null;
  let toastTimer1 = null, toastTimer2 = null;
  let touchStartY = 0, touchStartX = 0, isScrolling = false;
  let pendingOps = 0;
  let loadInFlight = {};
  let renderLinePending = false;
  let usersUnsubscriber = null;
  let reqsUnsubscriber = null;
  let userDocUnsubscriber = null;
  let profileServerConfirmed = false;
  let permissionsServerConfirmed = false;
  // Monotonically changes for every Firebase Auth callback, including logout.
  // Async profile/permission work must never cross this boundary.
  let authSessionGeneration = 0;
  function isAuthSessionReady(generation = authSessionGeneration) {
    return generation === authSessionGeneration
      && !!currentUid
      && currentUserStatus === 'active'
      && profileServerConfirmed
      && permissionsServerConfirmed;
  }
  let appConfigSyncUid = '';
  let appConfigSyncGeneration = 0;
  let showGAITable = false;
  let confirmedLoadIds = new Set();
  function validTickerNotification(item) {
    if (!item) return false;
    if (item.type !== 'load') return true;
    return !!item.logId && confirmedLoadIds.has(item.logId)
      && state.logs.some(log => log.id === item.logId
        && (!state.shift || log.shiftId === state.shift.id));
  }
  // Полоса «Последнее действие» принадлежит выбранной смене. Журнал
  // уведомлений общий на рабочее пространство: без фильтра по shiftId
  // прибытие на одном объекте висело в шапке, когда открыта другая смена.
  function tickerBelongsToShift(item, shiftId) {
    if (!item || typeof shiftId !== 'string' || !shiftId) return false;
    if (typeof item.shiftId === 'string' && item.shiftId) return item.shiftId === shiftId;
    // Запись без смены (старый канал) не показываем в конкретной смене:
    // иначе чужое действие снова смешивается с выбранной.
    return false;
  }
  function lastValidNotification() {
    const shiftId = state.shift && state.shift.id;
    return (state.notifications || []).find(item => validTickerNotification(item) && tickerBelongsToShift(item, shiftId)) || null;
  }
  let lastTickerId = null;
  let lastTickerTs = 0;
  let pluginTabs = {};
  let pluginPdfButtons = [];

  function pendingStart() { pendingOps++; updateSyncUI(); }
  function pendingEnd() { pendingOps = Math.max(0, pendingOps - 1); updateSyncUI(); }
  function tf(p) { pendingStart(); p.then(() => pendingEnd()).catch(e => { console.warn(e); pendingEnd(); }); }
  async function tfAwait(p) { pendingStart(); try { return await p; } finally { pendingEnd(); } }
  let syncState = { fromCache: {}, everConnected: {}, docCount: {}, pendingWrites: {}, lastSuccessAt: 0 };

  // === СИСТЕМА ПАТЧЕЙ ===
