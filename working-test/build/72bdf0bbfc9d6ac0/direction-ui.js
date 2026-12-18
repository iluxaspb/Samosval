/* Куда идёт материал самосвала (тестовая линия 1.10.x).
 *
 * Перенос модуля направления/материала из рабочей версии (1.7.28) на core
 * тестовой линии: шестерёнка на карточке «Линии», окно настройки направления,
 * подпись на карточке, разбивка листка сводки (шапка + нижние строки) и
 * направление в правке рейса.
 *
 * Ядро тестовой линии рисует сводку в те же узлы, что и рабочая
 * (.paper-header/.paper-table/#paperTotalVolume), поэтому decoratePaper
 * сохраняет живой узел объёма и не переписывает шапку через innerHTML.
 * Работаем обёртками публичных функций (renderLine/renderReport/openEditLog/
 * saveLogEdit/nasReportAction) и собственными точками линии (getLogs,
 * getActiveLineIds, findTruck, state.truckStatus, offlineJournal*). Направление
 * приходит с сервера:
 *   рейс   — log.destination = {mode:'default'} | {mode:'local'} |
 *            {mode:'object', label:'...'}; нет поля = default;
 *   статус — truckStatus[id].direction = {mode,label,scope} (план) и
 *            truckStatus[id].pendingDirection (разовый рейс).
 * Старый API без этих полей трактуется как «как все» — листок и карточки
 * выглядят как раньше.
 *
 * Чистые функции (directionTotals, directionHeaderLines, directionSectionRows,
 * directionMatrixPlan) не трогают DOM и экспортируются в module.exports,
 * поэтому их можно проверять без браузера.
 */
(function () {
  'use strict';

  var win = (typeof window !== 'undefined') ? window : null;

  // ===== Общий источник правил материала и направления (план 106, №41) =====
  // Очистка названия материала и разбор направления — общие с Табелем
  // (tabel-v2/line-materials.mjs). Один исполняемый источник —
  // tabel-v2/material-rules.js: в странице он подключён классическим тегом
  // раньше этого модуля, поэтому к первому вызову объект уже готов. Своего
  // повтора здесь нет намеренно: иначе правила снова разойдутся.
  function materialRulesAt(root) {
    var sources = [root, (typeof globalThis !== 'undefined' ? globalThis : null)];
    for (var i = 0; i < sources.length; i++) {
      var candidate = sources[i];
      if (!candidate) continue;
      var rules = candidate.SamosvalMaterialRules;
      if (rules && typeof rules.normalizeMaterialName === 'function'
        && typeof rules.normalizeDestination === 'function') return rules;
    }
    throw new Error('direction-ui.js: нет SamosvalMaterialRules — не подключён tabel-v2/material-rules.js');
  }

  var RULES = materialRulesAt(win);

  // ===== Безопасный доступ к функциям и данным core.js =====
  function G(name) {
    try { if (win && typeof win[name] === 'function') return win[name]; } catch (_) {}
    try { if (typeof globalThis !== 'undefined' && typeof globalThis[name] === 'function') return globalThis[name]; } catch (_) {}
    return null;
  }
  function stateRef() {
    try { if (typeof state !== 'undefined' && state) return state; } catch (_) {}
    return (win && win.state) || {};
  }
  function settingsRef() {
    try { if (typeof settings !== 'undefined' && settings) return settings; } catch (_) {}
    return (win && win.settings) || {};
  }
  function currentEmailSafe() {
    try { if (typeof currentEmail !== 'undefined' && currentEmail) return String(currentEmail); } catch (_) {}
    return '';
  }
  function userNameSafe() {
    var fn = G('getUserName');
    if (fn) { try { return String(fn() || '—'); } catch (_) {} }
    return '—';
  }
  function esc(value) {
    var fn = G('escapeHtml');
    if (fn) { try { return fn(value); } catch (_) {} }
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function notifyError(message) {
    var fn = G('showError');
    if (fn) { try { fn(message); return; } catch (_) {} }
    try { console.error('[direction]', message); } catch (_) {}
  }
  function notifyToast(message) {
    var fn = G('showToastEl');
    if (fn) { try { fn(message, false); return; } catch (_) {} }
  }
  function notifyNotice(message) {
    var fn = G('appNotice');
    if (fn) { try { fn(message); return; } catch (_) {} }
    notifyError(message);
  }
  function findTruckRef(id) {
    var fn = G('findTruck');
    if (fn) { try { return fn(id); } catch (_) {} }
    return (stateRef().trucks || []).find(function (t) { return t && t.id === id; }) || null;
  }
  function activeLineIdsRef() {
    var fn = G('getActiveLineIds');
    if (fn) { try { return fn() || []; } catch (_) {} }
    var statuses = stateRef().truckStatus || {};
    return Object.keys(statuses).filter(function (id) { return statuses[id] && statuses[id].onLine === true; });
  }
  function logsRef() {
    var fn = G('getLogs');
    if (fn) { try { return fn() || []; } catch (_) {} }
    var state = stateRef();
    var shiftId = state.shift && state.shift.id;
    if (!shiftId) return [];
    return (state.logs || []).filter(function (l) { return l && l.shiftId === shiftId; });
  }
  function hasEditRight() {
    var fn = G('hasPermission');
    if (!fn) return false;
    try { return !!fn('edit_logs'); } catch (_) { return false; }
  }

  // ===== Чистые функции: направление =====
  var MODES = { default: 'по умолчанию', local: 'по месту' };

  // Разбор направления — из общего источника (№41); здесь только подписи и
  // ключ Линии: они прикладные и у Табеля свои.
  var normalizeDestination = RULES.normalizeDestination;

  function directionLabel(destination) {
    var dest = normalizeDestination(destination);
    if (dest.mode === 'local') return MODES.local;
    if (dest.mode === 'object') return dest.label || 'другой объект';
    return MODES.default;
  }

  function directionKey(destination) {
    var dest = normalizeDestination(destination);
    if (dest.mode === 'object') return 'object:' + dest.label;
    return dest.mode;
  }

  // Короткая подпись на карточке: «→ по месту», «→ Новгородский пр.».
  function shortDirectionText(destination) {
    var dest = normalizeDestination(destination);
    if (dest.mode === 'default') return '';
    return directionLabel(dest);
  }

  function capitalize(text) {
    var s = String(text == null ? '' : text);
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
  }
  function plural(n, one, few, many) {
    var a = Math.abs(Number(n) || 0) % 100, b = a % 10;
    if (a > 10 && a < 20) return many;
    if (b > 1 && b < 5) return few;
    if (b === 1) return one;
    return many;
  }
  function volumeText(value) {
    var n = Math.round((Number(value) || 0) * 100) / 100;
    return String(n);
  }

  function tripCompare(a, b) {
    var ta = Number(a && a.timestamp) || 0, tb = Number(b && b.timestamp) || 0;
    if (ta !== tb) return ta - tb;
    return String((a && a.id) || '').localeCompare(String((b && b.id) || ''));
  }

  // Рейсы одного самосвала в порядке времени — нумерация как в сводке.
  function sortedTruckLogs(logs, truckId) {
    return (logs || []).filter(function (l) {
      return l && l.truckId === truckId && !l.isGAI;
    }).slice().sort(tripCompare);
  }

  function clockTime(timestamp) {
    var ts = Number(timestamp) || 0;
    if (!ts) return '';
    try {
      return new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    } catch (_) {
      return '';
    }
  }

  // Предупреждение перед сменой материала или направления с охватом
  // «Все за сегодня»: сохранение переписывает уже сделанные рейсы, поэтому
  // показываем их список и обе строки изменения (материал и направление),
  // даже если меняется только одно. Пустой список — предупреждение не нужно.
  function materialChangeWarning(input) {
    var data = input || {};
    var trips = Array.isArray(data.trips) ? data.trips.slice() : [];
    if (!trips.length) return null;
    var defaultMaterial = String(data.materialDefault == null ? '' : data.materialDefault).trim() || 'По умолчанию';
    function materialOf(value) {
      var text = String(value == null ? '' : value).trim();
      return text || defaultMaterial;
    }
    function directionOf(value) {
      var text = String(value == null ? '' : value).trim();
      return text || 'По умолчанию';
    }
    trips.sort(function (a, b) {
      var ta = Number(a && a.timestamp) || 0, tb = Number(b && b.timestamp) || 0;
      if (ta !== tb) return ta - tb;
      return String((a && a.time) || '').localeCompare(String((b && b.time) || ''));
    });
    var rows = trips.map(function (trip, index) {
      var item = trip || {};
      return '<li>' + esc((index + 1) + '-й рейс · ' + String(item.time || '')
        + ' · ' + materialOf(item.material)
        + ' · ' + directionOf(item.directionLabel)) + '</li>';
    });
    var html = '<div class="dir-change-warning">'
      + '<ul class="dir-change-trips" style="max-height:180px;overflow-y:auto;margin:6px 0 8px;padding-left:18px;">' + rows.join('') + '</ul>'
      + '<p class="dir-change-line">Материал: <b>' + esc(materialOf(data.fromMaterial)) + '</b> → <b>'
      + esc(materialOf(data.toMaterial)) + '</b></p>'
      + '<p class="dir-change-line">Направление: <b>' + esc(directionOf(data.fromDirectionLabel)) + '</b> → <b>'
      + esc(directionOf(data.toDirectionLabel)) + '</b></p>'
      + '<p class="dir-change-question" style="font-weight:700;color:#fca5a5;margin:8px 0 0;">Вы точно уверены, что хотите изменить уже сделанные рейсы?</p>'
      + '</div>';
    return { title: 'Изменить уже сделанные рейсы?', html: html };
  }

  // Рейсы самосвала текущей смены для предупреждения: номер по времени,
  // время ЧЧ:ММ, материал и подпись направления.
  function tripsForTruck(truckId) {
    var fallback = materialLabel();
    return sortedTruckLogs(logsRef(), truckId).map(function (log, index) {
      return {
        tripNo: index + 1,
        timestamp: Number(log.timestamp) || 0,
        time: String(log.timeStr || clockTime(log.timestamp)),
        material: normalizeMaterialName(log.material) || fallback,
        directionLabel: capitalize(directionLabel(log.destination))
      };
    });
  }

  function confirmMaterialChange(warning) {
    var modal = G('showConfirmModal');
    if (modal) {
      try {
        return Promise.resolve(modal(warning.title, warning.html, {
          confirmLabel: 'Да, изменить все',
          cancelLabel: 'Отмена',
          danger: true,
          icon: '⚠️'
        })).then(function (ok) { return !!ok; });
      } catch (_) {}
    }
    var confirm = G('appConfirm');
    if (confirm) {
      var text = warning.title + '\n\n' + String(warning.html || '')
        .replace(/<\/(li|p)>/g, '\n')
        .replace(/<[^>]*>/g, '')
        .replace(/\n{2,}/g, '\n')
        .trim();
      try {
        return Promise.resolve(confirm(text)).then(function (ok) { return !!ok; });
      } catch (_) {}
    }
    // Окон подтверждения нет (например, урезанное окружение) — не блокируем
    // сохранение, как было до предупреждения.
    return Promise.resolve(true);
  }

  function truckDisplayName(truckId, log, trucks, lookup) {
    var truck = null;
    if (typeof lookup === 'function') { try { truck = lookup(truckId); } catch (_) {} }
    if (!truck && Array.isArray(trucks)) truck = trucks.find(function (t) { return t && t.id === truckId; }) || null;
    if (truck) {
      var name = [truck.brand, truck.number].filter(Boolean).join(' ').trim();
      return name || 'Машина';
    }
    if (log && log.truckName) return String(log.truckName);
    return 'Машина';
  }

  // Настоящие номера рейсов: 1-based по времени внутри самосвала.
  function tripNumbers(logs) {
    var byTruck = new Map();
    (logs || []).forEach(function (log) {
      if (!log || log.isGAI) return;
      if (!byTruck.has(log.truckId)) byTruck.set(log.truckId, []);
      byTruck.get(log.truckId).push(log);
    });
    var numbers = new Map();
    byTruck.forEach(function (list) {
      list.sort(tripCompare).forEach(function (log, index) { numbers.set(log, index + 1); });
    });
    return numbers;
  }

  function directionOrder(key) {
    if (key === 'default') return 0;
    if (key === 'local') return 1;
    return 2;
  }

  // [{key,label,volume,trips:[{truckId,truckName,tripNo,volume}]}]
  // Порядок: как все → по месту → объекты по алфавиту.
  function directionTotals(logs, trucks, lookup) {
    var list = (logs || []).filter(function (l) { return l && !l.isGAI; });
    var numbers = tripNumbers(list);
    var groups = new Map();
    list.forEach(function (log) {
      var dest = normalizeDestination(log.destination);
      var key = directionKey(dest);
      var group = groups.get(key);
      if (!group) {
        group = { key: key, label: directionLabel(dest), volume: 0, trips: [] };
        groups.set(key, group);
      }
      var volume = Number(log.volume) || 0;
      group.volume += volume;
      group.trips.push({
        truckId: log.truckId,
        truckName: truckDisplayName(log.truckId, log, trucks, lookup),
        tripNo: numbers.get(log) || 0,
        volume: volume,
        logId: log.id || '',
        // Сам рейс нужен нижним строкам листка: время, номер и автор печатаются
        // ровно так же, как в верхней таблице.
        log: log
      });
    });
    var out = Array.from(groups.values());
    out.forEach(function (group) {
      group.volume = Math.round(group.volume * 100) / 100;
      group.trips.sort(function (a, b) {
        return a.truckName.localeCompare(b.truckName, 'ru') || (a.tripNo - b.tripNo);
      });
    });
    out.sort(function (a, b) {
      var delta = directionOrder(a.key) - directionOrder(b.key);
      if (delta) return delta;
      if (a.key !== b.key && a.key.indexOf('object:') === 0 && b.key.indexOf('object:') === 0) {
        return a.label.localeCompare(b.label, 'ru');
      }
      return 0;
    });
    return out;
  }

  // ===== Материал рейса =====
  // Материал — свободная подпись, пустая строка означает материал по умолчанию
  // из настроек смены Табеля. Справочника нет: список собирается из рейсов и
  // планов этой смены, поэтому он одинаков на всех устройствах.
  var MATERIAL_MAX = RULES.MATERIAL_MAX;

  // Ограничение и очистка — из общего источника (№41): то же правило
  // действует в Табеле, поэтому maxlength поля и значение совпадают.
  var normalizeMaterialName = RULES.normalizeMaterialName;

  function tripMaterial(log) {
    return normalizeMaterialName(log && log.material);
  }

  // [{key,label,volume,trips}] — «по умолчанию» (ключ '') первым, дальше по алфавиту.
  function materialTotals(logs) {
    var groups = new Map();
    (logs || []).forEach(function (log) {
      if (!log || log.isGAI) return;
      var key = tripMaterial(log);
      var group = groups.get(key);
      if (!group) { group = { key: key, label: key, volume: 0, trips: [] }; groups.set(key, group); }
      var volume = Number(log.volume) || 0;
      group.volume += volume;
      group.trips.push(log);
    });
    var out = Array.from(groups.values());
    out.forEach(function (group) { group.volume = Math.round(group.volume * 100) / 100; });
    out.sort(function (a, b) {
      if (!a.key) return -1;
      if (!b.key) return 1;
      return a.label.localeCompare(b.label, 'ru');
    });
    return out;
  }

  // Рейсы, которые остаются в верхней таблице листка: направление по умолчанию.
  // Всё, что ушло «по месту» или на другой объект, считается только в нижних
  // строках направлений — иначе объём задваивается (207 + 69 давало 276 + 69).
  function defaultDirectionLogs(logs) {
    return (logs || []).filter(function (log) {
      return log && !log.isGAI && normalizeDestination(log.destination).mode === 'default';
    });
  }

  // Есть ли в смене рейсы с материалом, отличным от материала по умолчанию.
  function hasMaterialBreakdown(materials) {
    return (materials || []).some(function (group) {
      return !!group.key && (group.trips || []).length > 0;
    });
  }

  function hasDirectionBreakdown(totals) {
    return (totals || []).some(function (group) {
      return group.key !== 'default' && (group.trips || []).length > 0;
    });
  }

  // Подпись материала по умолчанию: название из настроек смены Табеля в
  // скобках («По умолчанию (Пушкин АБЗ-1)»). Пусто — просто «По умолчанию».
  function defaultDirectionLabel(materialNameValue) {
    var value = String(materialNameValue == null ? '' : materialNameValue).trim();
    return value ? 'По умолчанию (' + value + ')' : 'По умолчанию';
  }

  // Цветовая маркировка направлений: «по месту» всегда одно и то же, каждый
  // объект — свой цвет. Набор подобран так, чтобы плашки читались и на бумаге,
  // и в PNG: светлая заливка + тёмный текст того же тона.
  var DIRECTION_COLORS = [
    { bg: '#fef3c7', fg: '#92400e', accent: '#b45309' }, // янтарный — «по месту»
    { bg: '#dbeafe', fg: '#1e3a8a', accent: '#1d4ed8' }, // синий
    { bg: '#dcfce7', fg: '#14532d', accent: '#15803d' }, // зелёный
    { bg: '#f3e8ff', fg: '#6b21a8', accent: '#9333ea' }, // фиолетовый
    { bg: '#ffe4e6', fg: '#9f1239', accent: '#e11d48' }, // розовый
    { bg: '#ccfbf1', fg: '#115e59', accent: '#0f766e' }, // бирюзовый
    { bg: '#fef9c3', fg: '#854d0e', accent: '#ca8a04' }, // жёлтый
    { bg: '#e0e7ff', fg: '#3730a3', accent: '#4f46e5' }  // индиго
  ];
  var DEFAULT_DIRECTION_COLOR = { bg: '#f3f4f6', fg: '#1a1a1a', accent: '#4b5563' };

  // Номер цвета закреплён за направлением, а не за порядком строк листка:
  // «по месту» всегда первый цвет, объекты получают цвета по порядку появления
  // в смене (кто раньше погрузился). Поэтому новое третье направление берёт
  // третий цвет и не перекрашивает уже работающие.
  function directionFirstAt(group) {
    var first = 0;
    (group.trips || []).forEach(function (trip) {
      var at = Number((trip.log && trip.log.timestamp) || 0);
      if (at && (!first || at < first)) first = at;
    });
    return first;
  }

  function directionColorMap(totals) {
    var map = {};
    var objects = [];
    (totals || []).forEach(function (group) {
      if (group.key === 'default' || !(group.trips || []).length) return;
      if (group.key === 'local') { map[group.key] = DIRECTION_COLORS[0]; return; }
      objects.push({ key: group.key, at: directionFirstAt(group) });
    });
    objects.sort(function (a, b) {
      // Без времени (старые записи) — по алфавиту, чтобы цвет был стабильным.
      if (a.at && b.at && a.at !== b.at) return a.at - b.at;
      return String(a.key).localeCompare(String(b.key), 'ru');
    });
    objects.forEach(function (item, index) {
      map[item.key] = DIRECTION_COLORS[(index + 1) % DIRECTION_COLORS.length];
    });
    return map;
  }

  function directionColor(map, key) {
    return (map && map[key]) || DEFAULT_DIRECTION_COLOR;
  }

  // Строки шапки листка: «Гранулят Пушкин: 48 м³», «По месту: 16 м³», ...
  function directionHeaderLines(totals, materialNameValue) {
    var lines = [];
    (totals || []).forEach(function (group) {
      if (!group.trips || !group.trips.length) return;
      var label = group.key === 'default'
        ? defaultDirectionLabel(materialNameValue)
        : capitalize(group.label);
      lines.push(label + ': ' + volumeText(group.volume) + ' м³');
    });
    return lines;
  }

  // Общая шапка листка: объём и число рейсов в одной строке. Число рейсов
  // печатается только здесь — отдельной строки-счётчика в разбивке нет.
  function totalInfoHtml(totalVolume, tripsCount) {
    return 'Общий объём: <b>' + volumeText(totalVolume) + ' м³</b> · '
      + tripsCount + ' ' + plural(tripsCount, 'рейс', 'рейса', 'рейсов');
  }

  // Разбивка в шапке: цветной квадратик, название, точечная направляющая и
  // объём. Цвет тот же, что у плашки направления в нижних строках таблицы.
  // Строка материала («как все») — не направление, поэтому остаётся нейтральной.
  // Разбивка в шапке: сначала материалы (материал по умолчанию и добавленные),
  // затем направления. Материал по умолчанию печатается чёрным, остальные
  // материалы — нейтральные, направления — своим цветом.
  function directionHeaderHtml(totals, materialNameValue, logs) {
    var colors = directionColorMap(totals);
    var rows = [];
    // Без рейсов (старый вызов) материал берём из итогов направления: так шапка
    // не теряет строку «По умолчанию», даже если logs не передали.
    // Материалы считаются по рейсам верхней таблицы (направление по умолчанию),
    // каждое направление ниже идёт своей строкой; «Общий объём» в decoratePaper —
    // сумма всех рейсов смены, чтобы строки шапки складывались в него.
    var materials = materialTotals(defaultDirectionLogs(logs));
    if (!Array.isArray(logs)) {
      var fallback = (totals || []).find(function (group) { return group.key === 'default'; });
      materials = [{ key: '', label: '', volume: fallback ? fallback.volume : 0, trips: [] }];
    }
    materials.forEach(function (group) {
      var isDefault = !group.key;
      var label = isDefault ? defaultDirectionLabel(materialNameValue) : group.label;
      rows.push('<div class="paper-direction-line' + (isDefault ? ' is-default' : ' is-material') + '">'
        + '<span class="paper-dir-name">' + esc(label) + '</span>'
        + '<span class="paper-dir-dots" aria-hidden="true"></span>'
        + '<span class="paper-dir-vol">' + volumeText(group.volume) + ' м³</span></div>');
    });
    (totals || []).forEach(function (group) {
      if (group.key === 'default' || !group.trips || !group.trips.length) return;
      var color = directionColor(colors, group.key);
      rows.push('<div class="paper-direction-line">'
        + '<span class="paper-dir-swatch" style="background:' + color.accent + '"></span>'
        + '<span class="paper-dir-name" style="color:' + color.accent + '">' + esc(capitalize(group.label)) + '</span>'
        + '<span class="paper-dir-dots" style="border-bottom-color:' + color.accent + '66" aria-hidden="true"></span>'
        + '<span class="paper-dir-vol" style="color:' + color.accent + '">' + volumeText(group.volume) + ' м³</span></div>');
    });
    if (!rows.length) return '';
    return '<div class="paper-direction-totals">' + rows.join('') + '</div>';
  }

  // Нижние строки листка: строка на пару «самосвал + направление + материал».
  // Всё, что ушло с материала по умолчанию, печатается здесь: рейсы «по месту»,
  // объекты и любой другой материал. Рейсы по умолчанию остаются в таблице.
  function directionSectionRows(totals, logs, lookup) {
    var colors = directionColorMap(totals);
    var numbers = tripNumbers(logs || []);
    // Имена машин: сначала справочник, иначе — уже посчитанные строки итогов.
    var names = new Map();
    (totals || []).forEach(function (group) {
      (group.trips || []).forEach(function (trip) {
        if (trip && trip.truckId && trip.truckName && !names.has(trip.truckId)) names.set(trip.truckId, trip.truckName);
      });
    });
    var map = new Map();
    (logs || []).forEach(function (log) {
      if (!log || log.isGAI) return;
      var dest = normalizeDestination(log.destination);
      var material = tripMaterial(log);
      // Рейс по умолчанию и по материалу по умолчанию — верхняя таблица.
      if (dest.mode === 'default' && !material) return;
      var key = directionKey(dest);
      var mapKey = log.truckId + '|' + key + '|' + material;
      var row = map.get(mapKey);
      if (!row) {
        // Направление по умолчанию не печатается: в этой строке важен материал,
        // который и увёл рейс из верхней таблицы.
        row = {
          key: key,
          label: dest.mode === 'default' ? '' : capitalize(directionLabel(dest)),
          material: material,
          color: directionColor(colors, key),
          truckId: log.truckId,
          truckName: (function () {
            var name = truckDisplayName(log.truckId, log, null, lookup);
            if (name === 'Машина' && names.has(log.truckId)) return names.get(log.truckId);
            return name;
          })(),
          volume: 0,
          trips: []
        };
        map.set(mapKey, row);
      }
      var volume = Number(log.volume) || 0;
      row.volume += volume;
      row.trips.push({
        truckId: log.truckId,
        truckName: row.truckName,
        tripNo: numbers.get(log) || 0,
        volume: volume,
        log: log
      });
    });
    var out = Array.from(map.values());
    out.forEach(function (row) {
      row.volume = Math.round(row.volume * 100) / 100;
      row.trips.sort(function (a, b) { return a.tripNo - b.tripNo; });
      row.tripsCount = row.trips.length;
      row.firstAt = Number((row.trips[0] && row.trips[0].log && row.trips[0].log.timestamp) || 0);
    });
    // Порядок как в верхней таблице: направления по старшинству, материалы —
    // материал по умолчанию первым, дальше по алфавиту, внутри — кто раньше.
    out.sort(function (a, b) {
      return (directionOrder(a.key) - directionOrder(b.key))
        || (a.material ? 1 : 0) - (b.material ? 1 : 0)
        || String(a.material).localeCompare(String(b.material), 'ru')
        || (a.firstAt - b.firstAt)
        || String(a.truckName).localeCompare(String(b.truckName), 'ru');
    });
    return out;
  }

  function plateHtml(number) {
    var fn = G('renderRussianPlate');
    if (fn && number) {
      try { return fn(number); } catch (_) {}
    }
    return number ? '<div class="paper-dir-plate-text">' + esc(number) + '</div>' : '';
  }

  function authorText(log) {
    var fn = G('resolveUserDisplayName');
    if (fn) {
      try { return String(fn(log && log.createdByEmail, log && log.createdBy) || ''); } catch (_) {}
    }
    return String((log && log.createdBy) || '');
  }

  // Строки нижней части таблицы: тот же листок, тот же шрифт и та же клетка
  // рейса, что и сверху. Отличается только левая колонка: номера нет, под
  // госномером мелко написано направление материала.
  function directionSectionHtml(totals, maxTrips, lookup, logs) {
    var rows = directionSectionRows(totals, logs, lookup);
    if (!rows.length) return '';
    var columns = Math.max(1, Number(maxTrips) || 0) + 2;
    var html = '<tr class="paper-dir-divider"><td colspan="' + columns + '"></td></tr>';
    rows.forEach(function (row) {
      var truck = typeof lookup === 'function' ? lookup(row.truckId) : null;
      var brand = (truck && truck.brand) || row.truckName || 'Машина';
      var number = (truck && truck.number) || '';
      html += '<tr class="paper-dir-row"><td></td>'
        + '<td class="truck-cell">'
        + '<div class="paper-truck-brand">' + esc(brand)
        + ' <span class="paper-truck-volume">' + volumeText(row.volume) + ' м³ / ' + row.tripsCount + ' р</span></div>'
        + plateHtml(number)
        + '<div class="paper-dir-label" style="color:' + row.color.fg + ';background:' + row.color.bg + ';border-left:3px solid ' + row.color.accent + '">'
        + (row.label ? esc(row.label) : '') + (row.label && row.material ? ' · ' : '') + (row.material ? esc(row.material) : '') + '</div>'
        + '</td>';
      for (var index = 1; index <= maxTrips; index += 1) {
        var trip = null;
        for (var i = 0; i < row.trips.length; i += 1) {
          if (row.trips[i].tripNo === index) { trip = row.trips[i]; break; }
        }
        if (!trip) { html += '<td></td>'; continue; }
        var log = trip.log || {};
        var comment = log.comment
          ? '<div class="paper-dir-comment">' + esc(log.comment) + '</div>'
          : '';
        html += '<td><div class="cell-content">'
          + '<div class="paper-time">' + esc(log.timeStr || '') + '</div>'
          + '<div class="paper-trip-num">' + trip.tripNo + '</div>'
          + '<div class="paper-author">' + esc(authorText(log)) + '</div>'
          + comment
          + '</div></td>';
      }
      html += '</tr>';
    });
    return html;
  }

  // Рейсы самосвала для верхней таблицы листка. Уехавшие рейсы («по месту» и
  // объекты) остаются на своём месте пустой клеткой, а объём машины считается
  // только по рейсам «как все».
  function directionMatrixPlan(logs, truckId) {
    var trips = sortedTruckLogs(logs, truckId);
    var defaultVolume = 0, defaultTrips = 0, volume = 0;
    var planTrips = trips.map(function (log, index) {
      var dest = normalizeDestination(log.destination);
      // Вниз уходит всё, что не материал по умолчанию и не «по умолчанию»:
      // рейс с чужим материалом печатается в нижней части так же, как чужое
      // направление.
      var departed = dest.mode !== 'default' || !!tripMaterial(log);
      var tripVolume = Number(log.volume) || 0;
      volume += tripVolume;
      if (!departed) {
        defaultVolume += tripVolume;
        defaultTrips += 1;
      }
      return { log: log, tripNo: index + 1, departed: departed, destination: dest, volume: tripVolume };
    });
    return {
      truckId: truckId,
      trips: planTrips,
      defaultVolume: Math.round(defaultVolume * 100) / 100,
      defaultTrips: defaultTrips,
      volume: Math.round(volume * 100) / 100,
      tripsCount: trips.length
    };
  }

  // Раскладка клеток: departed === true — клетку очищаем, номер рейса сохраняется.
  function matrixCellSlots(plan, maxTrips) {
    var slots = [];
    var total = Math.max(0, Number(maxTrips) || 0);
    for (var i = 0; i < total; i += 1) {
      var trip = plan && plan.trips ? plan.trips[i] : null;
      slots.push({
        index: i,
        departed: !!(trip && trip.departed),
        tripNo: trip ? trip.tripNo : null,
        log: trip ? trip.log : null
      });
    }
    return slots;
  }

  // Порядок самосвалов в листке повторяет renderReport: по первой погрузке,
  // машины без рейсов — внизу. Нужен, чтобы найти строку самосвала в таблице.
  function reportTruckOrder(logs, activeLineIds, lookup) {
    var standard = (logs || []).filter(function (l) { return l && !l.isGAI; });
    var ids = [];
    (activeLineIds || []).forEach(function (id) {
      var truck = typeof lookup === 'function' ? lookup(id) : null;
      if (truck && !truck.isGAI) ids.push(id);
    });
    var set = new Set(ids);
    standard.forEach(function (log) { set.add(log.truckId); });
    var firstTime = {};
    standard.forEach(function (log) {
      if (firstTime[log.truckId] === undefined || log.timestamp < firstTime[log.truckId]) firstTime[log.truckId] = log.timestamp;
    });
    var rows = Array.from(set).map(function (id) {
      var truck = typeof lookup === 'function' ? lookup(id) : null;
      return truck || { id: id, brand: 'Машина', number: '', defaultVol: 0 };
    });
    rows.sort(function (a, b) {
      return ((firstTime[a.id] === undefined) - (firstTime[b.id] === undefined))
        || ((firstTime[a.id] || 0) - (firstTime[b.id] || 0))
        || String(a.id).localeCompare(String(b.id));
    });
    return rows;
  }

  // ===== Состояние направления на карточке =====
  function pendingDirectionIntent(truckId) {
    var read = G('offlineJournalRead');
    if (!read) return null;
    var items = [];
    try { items = read() || []; } catch (_) { return null; }
    var shiftId = (stateRef().shift || {}).id;
    var matches = items.filter(function (op) {
      return op && op.type === 'direction' && op.status === 'pending'
        && op.truckId === truckId && (!shiftId || op.shiftId === shiftId);
    });
    var last = matches[matches.length - 1];
    if (!last) return null;
    return {
      direction: normalizeDestination(last.direction),
      material: normalizeMaterialName(last.material),
      scope: last.scope || 'following'
    };
  }

  // Текущее назначение самосвала: направление и материал вместе. Материал
  // едет в том же плане, что и направление, поэтому и читается рядом.
  function directionForTruck(truckId) {
    var pending = pendingDirectionIntent(truckId);
    if (pending) return { mode: pending.direction.mode, label: pending.direction.label, material: pending.material };
    var status = (stateRef().truckStatus || {})[truckId] || {};
    if (status.pendingDirection && typeof status.pendingDirection === 'object') {
      return Object.assign(normalizeDestination(status.pendingDirection),
        { material: normalizeMaterialName(status.pendingDirection.material) });
    }
    if (status.direction && typeof status.direction === 'object') {
      return Object.assign(normalizeDestination(status.direction),
        { material: normalizeMaterialName(status.direction.material) });
    }
    return { mode: 'default', label: '', material: '' };
  }

  function directionScopeForTruck(truckId) {
    var pending = pendingDirectionIntent(truckId);
    if (pending && pending.scope) return pending.scope;
    var status = (stateRef().truckStatus || {})[truckId] || {};
    if (status.pendingDirection && status.pendingDirection.scope) return status.pendingDirection.scope;
    if (status.direction && status.direction.scope) return status.direction.scope;
    return 'following';
  }

  // ===== Отправка операции =====
  function uuid() {
    try { if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID().replace(/-/g, ''); } catch (_) {}
    return 'x' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }

  // Операция направления живёт в том же офлайн-журнале, что и действия линии:
  // повтор, восстановление связи и защита от потери уже есть в core.js.
  function enqueueDirection(truckId, direction, scope, material) {
    var state = stateRef();
    var shift = state.shift;
    if (!shift || !shift.id) return { ok: false, error: 'Смена не начата' };
    var read = G('offlineJournalRead'), write = G('offlineJournalWrite');
    if (!read || !write) return { ok: false, error: 'Очередь действий недоступна' };
    var status = (state.truckStatus || {})[truckId] || {};
    var truck = findTruckRef(truckId);
    var dest = normalizeDestination(direction);
    var now = Date.now();
    var op = {
      id: 'line_' + uuid(),
      type: 'direction',
      shiftId: shift.id,
      truckId: truckId,
      createdAt: now,
      expectedRevision: Number(status.cycleRevision || 0),
      expectedTtnRevision: Number(status.ttnRevision || 0),
      arrivalTimestamp: Number(status.arriveTimestamp || 0),
      lastLoadTimestamp: Number(status.lastLoadTimestamp || 0),
      wantArrived: false,
      collect: false,
      cycleMinutes: Math.max(15, Number(settingsRef().cycleMinutes || 15)),
      direction: dest.mode === 'object' ? { mode: 'object', label: dest.label } : { mode: dest.mode },
      material: normalizeMaterialName(material),
      scope: (scope === 'trip' || scope === 'today') ? scope : 'following',
      actor: userNameSafe(),
      email: currentEmailSafe(),
      truckName: truck ? [truck.brand, truck.number].filter(Boolean).join(' ') : 'Машина',
      beforeStatus: Object.assign({}, status),
      status: 'pending'
    };
    var scopeFn = G('nasStorageScope');
    if (scopeFn) { try { op.operationScope = scopeFn(); } catch (_) {} }
    try {
      var items = read() || [];
      items.push(op);
      write(items);
    } catch (error) {
      return { ok: false, error: (error && error.message) || String(error) };
    }
    // Локальная проекция core.js пересчитывает статусы из журнала: без неё
    // план не виден сразу, а следующая погрузка ушла бы со старым
    // expectedRevision и сервер отверг бы её по CAS.
    var project = G('offlineProjectState');
    if (project) { try { project(); } catch (error) { console.warn('[direction] projection', error); } }
    return { ok: true, op: op };
  }

  function refreshLineViews() {
    var renderLine = G('renderLine');
    if (renderLine) { try { renderLine(); } catch (error) { console.warn('[direction] renderLine', error); } }
    var renderReport = G('renderReport');
    if (renderReport) { try { renderReport(); } catch (error) { console.warn('[direction] renderReport', error); } }
  }

  function flushDirectionQueue() {
    var replay = G('replayNasOfflineJournal');
    var refresh = G('nasRefreshLine');
    var chain = Promise.resolve();
    if (replay) chain = chain.then(function () { return replay(); });
    if (refresh) chain = chain.then(function () { return refresh(); });
    chain.catch(function () { /* офлайн: операция останется в журнале и повторится */ });
  }

  // Админ в чужой смене сначала входит в неё (решение владельца 01.12.2026):
  // пока он не участник, направление и материал менять нельзя — окно
  // «Войти в смену?» спрашивает, и после «Войти» действие повторяется само.
  async function joinGateOpen() {
    var required = G('shiftJoinRequired'), join = G('ensureShiftJoined');
    var state = stateRef();
    var shiftId = state && state.shift && state.shift.id;
    if (!shiftId || typeof required !== 'function' || !required(shiftId)) return true;
    if (typeof join !== 'function') return true;
    return (await join(shiftId)) === true;
  }

  function saveDirection(truckId, direction, scope, material) {
    if (!hasEditRight()) { notifyError('Нет прав на изменение рейсов'); return false; }
    var dest = normalizeDestination(direction);
    if (dest.mode === 'object' && !dest.label) { notifyNotice('Введите название объекта'); return false; }
    var result = enqueueDirection(truckId, dest, scope, material);
    if (!result.ok) { notifyError(result.error || 'Не удалось сохранить направление'); return false; }
    refreshLineViews();
    notifyToast('Сохранено');
    flushDirectionQueue();
    return true;
  }

  // То же сохранение, но с проверкой входа в смену: кнопки карточки зовут его.
  async function saveDirectionChecked(truckId, direction, scope, material) {
    if (!(await joinGateOpen())) return false;
    return saveDirection(truckId, direction, scope, material);
  }

  // ===== Окно настройки направления =====
  var directionModalNode = null;
  var directionModalOpener = null, directionModalTruckId = null;

  function choiceChip(attributes, text, active) {
    return '<button type="button" class="dir-chip' + (active ? ' active' : '') + '" ' + attributes + '>' + esc(text) + '</button>';
  }

  function choiceButton(attributes, text, active) {
    return '<button type="button" class="dir-choice' + (active ? ' active' : '') + '" ' + attributes + '>' + esc(text) + '</button>';
  }

  // Материалы этой смены: рейсы и планы самосвалов. Отдельного справочника
  // нет — список приходит с сервера вместе с линией, поэтому он одинаков на
  // всех устройствах, а новое название появляется сразу после сохранения.
  function knownMaterials() {
    var seen = new Map();
    function push(name) {
      var value = normalizeMaterialName(name);
      if (value && !seen.has(value)) seen.set(value, true);
    }
    (logsRef() || []).forEach(function (log) { push(log && log.material); });
    var statuses = stateRef().truckStatus || {};
    Object.keys(statuses).forEach(function (id) {
      var st = statuses[id] || {};
      [st.direction, st.pendingDirection].forEach(function (plan) {
        if (plan && typeof plan === 'object') push(plan.material);
      });
    });
    return Array.from(seen.keys()).sort(function (a, b) { return a.localeCompare(b, 'ru'); });
  }

  function materialChipsHtml(view) {
    var chips = ['<button type="button" class="dir-chip' + (view.material ? '' : ' active') + '" data-dir-material="">'
      + esc(defaultDirectionLabel(view.materialDefault)) + '</button>'];
    (view.materials || []).forEach(function (name) {
      chips.push('<button type="button" class="dir-chip' + (view.material === name ? ' active' : '') + '" data-dir-material="'
        + esc(name) + '">' + esc(name) + '</button>');
    });
    chips.push('<button type="button" class="dir-chip dir-chip-add' + (view.addingMaterial ? ' active' : '') + '" data-dir="add-material">+ Материал</button>');
    return '<div class="dir-chips">' + chips.join('') + '</div>';
  }

  function directionModalMarkup(view) {
    var truck = view.truck || {};
    var title = [truck.brand, truck.number].filter(Boolean).join(' ');
    // «Сейчас»: материал и направление, без повтора «по умолчанию · по умолчанию».
    var materialNow = view.material || defaultDirectionLabel(view.materialDefault);
    var directionNow = view.mode === 'default' ? '' : capitalize(directionLabel({ mode: view.mode, label: view.label }));
    var current = directionNow ? materialNow + ' · ' + directionNow : materialNow;
    return '<div class="tp-head"><div><div class="tp-title">Куда идёт материал</div>'
      + '<div class="tp-sub">' + esc(title || 'Самосвал') + ' · сейчас: ' + esc(current) + '</div></div>'
      + '<button type="button" class="tp-close" data-dir="close" aria-label="Закрыть">×</button></div>'
      + '<div class="dir-section"><div class="dir-section-title">Материал</div>'
      + materialChipsHtml(view)
      + '<input type="text" class="form-control dir-label-input" data-dir="material" maxlength="' + MATERIAL_MAX + '" '
      + 'placeholder="Название материала, например «Обочина»" value="' + esc(view.addingMaterial ? view.material : '') + '"'
      + (view.addingMaterial ? '' : ' hidden') + '></div>'
      + '<div class="dir-section"><div class="dir-section-title">Направление</div>'
      + '<div class="dir-chips">'
      // В направлении — короткая подпись: название материала уже стоит выше,
      // в блоке «Материал», и повторять его в скобках незачем.
      + choiceChip('data-dir-mode="default"', 'По умолчанию', view.mode === 'default')
      + choiceChip('data-dir-mode="local"', 'По месту', view.mode === 'local')
      + choiceChip('data-dir-mode="object"', 'Другой объект', view.mode === 'object')
      + '</div>'
      + '<input type="text" class="form-control dir-label-input" data-dir="label" maxlength="60" '
      + 'placeholder="Название объекта, например «Новгородский пр.»" value="' + esc(view.label || '') + '"'
      + (view.mode === 'object' ? '' : ' hidden') + '></div>'
      + '<div class="dir-section"><div class="dir-section-title">Охват</div>'
      + '<div class="dir-chips">'
      + choiceChip('data-dir-scope="trip"', 'Следующий рейс', view.scope === 'trip')
      + choiceChip('data-dir-scope="following"', 'Все следующие', view.scope === 'following')
      + choiceChip('data-dir-scope="today"', 'Все за сегодня', view.scope === 'today')
      + '</div></div>'
      + '<p class="dir-error" data-dir="error" role="alert"></p>'
      + '<div class="tp-actions dir-actions">'
      + '<button type="button" class="btn btn-quick" data-dir="save">Сохранить</button>'
      + '<button type="button" class="btn btn-secondary" data-dir="reset">Вернуть по умолчанию</button>'
      + '<button type="button" class="btn btn-secondary" data-dir="cancel">Отмена</button>'
      + '</div>';
  }

  function closeDirectionModal(restoreFocus) {
    var node = directionModalNode;
    directionModalNode = null;
    if (restoreFocus === false) { directionModalOpener = null; directionModalTruckId = null; }
    var opener = directionModalOpener, truckId = directionModalTruckId;
    directionModalOpener = null; directionModalTruckId = null;
    if (node && node.parentNode) node.parentNode.removeChild(node);
    if (opener && typeof window.__wtFocusReturn === 'function') {
      window.__wtFocusReturn(opener, function () {
        var card = truckId == null ? null : document.querySelector('.truck-card[data-truck-id="' + String(truckId).replace(/"/g, '\\"') + '"]');
        return card ? (card.querySelector('.truck-gear-btn') || card.querySelector('.dir-chip')) : null;
      });
    }
  }

  function openDirectionModal(truckId) {
    if (!hasEditRight()) { notifyError('Нет прав на изменение рейсов'); return; }
    var truck = findTruckRef(truckId);
    if (!truck) return;
    if (typeof document === 'undefined' || !document.body) return;
    var wasOpen = !!directionModalNode, prevOpener = directionModalOpener, prevId = directionModalTruckId;
    closeDirectionModal(false);
    if (wasOpen) { directionModalOpener = prevOpener; directionModalTruckId = prevId; }
    else { directionModalOpener = document.activeElement; directionModalTruckId = truckId; }
    var current = directionForTruck(truckId);
    var view = {
      truck: truck,
      truckId: truckId,
      mode: current.mode,
      label: current.label,
      material: current.material || '',
      materialDefault: materialLabel(),
      materials: knownMaterials(),
      addingMaterial: false,
      scope: directionScopeForTruck(truckId)
    };
    var overlay = document.createElement('div');
    overlay.className = 'tp-overlay dir-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    var card = document.createElement('div');
    card.className = 'tp-card dir-card';
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    directionModalNode = overlay;

    function keepTyped() {
      var labelInput = card.querySelector('[data-dir="label"]');
      if (labelInput) view.label = labelInput.value;
      var materialInput = card.querySelector('[data-dir="material"]');
      if (materialInput && view.addingMaterial) view.material = materialInput.value;
    }

    function draw() {
      card.innerHTML = directionModalMarkup(view);
      var labelInput = card.querySelector('[data-dir="label"]');
      if (labelInput) {
        labelInput.addEventListener('input', function () { view.label = labelInput.value; });
      }
      var materialInput = card.querySelector('[data-dir="material"]');
      if (materialInput) {
        materialInput.addEventListener('input', function () { view.material = materialInput.value; });
        if (view.addingMaterial && materialInput.focus) materialInput.focus();
      }
      var close = card.querySelector('[data-dir="close"]');
      if (close) close.addEventListener('click', closeDirectionModal);
      var cancel = card.querySelector('[data-dir="cancel"]');
      if (cancel) cancel.addEventListener('click', closeDirectionModal);
      card.querySelectorAll('[data-dir-material]').forEach(function (button) {
        button.addEventListener('click', function () {
          keepTyped();
          view.material = normalizeMaterialName(button.dataset.dirMaterial);
          view.addingMaterial = false;
          draw();
        });
      });
      var addMaterial = card.querySelector('[data-dir="add-material"]');
      if (addMaterial) addMaterial.addEventListener('click', function () {
        keepTyped();
        view.addingMaterial = true;
        if (!view.material) view.material = '';
        draw();
      });
      card.querySelectorAll('[data-dir-mode]').forEach(function (button) {
        button.addEventListener('click', function () {
          keepTyped();
          view.mode = button.dataset.dirMode;
          draw();
        });
      });
      card.querySelectorAll('[data-dir-scope]').forEach(function (button) {
        button.addEventListener('click', function () {
          keepTyped();
          view.scope = button.dataset.dirScope;
          draw();
        });
      });
      var save = card.querySelector('[data-dir="save"]');
      if (save) save.addEventListener('click', async function () {
        keepTyped();
        var errorNode = card.querySelector('[data-dir="error"]');
        if (view.mode === 'object' && !String(view.label || '').trim()) {
          if (errorNode) errorNode.textContent = 'Введите название объекта';
          return;
        }
        if (view.addingMaterial && !normalizeMaterialName(view.material)) {
          if (errorNode) errorNode.textContent = 'Введите название материала или выберите «По умолчанию»';
          return;
        }
        // «Все за сегодня» переписывает уже сделанные рейсы: показываем их
        // список и спрашиваем подтверждение. Отказ — ничего не меняем и
        // окно настройки оставляем открытым.
        if (view.scope === 'today') {
          var trips = tripsForTruck(view.truckId);
          if (trips.length) {
            var current = directionForTruck(view.truckId);
            var fallback = materialLabel();
            var warning = materialChangeWarning({
              trips: trips,
              fromMaterial: normalizeMaterialName(current.material) || fallback,
              toMaterial: normalizeMaterialName(view.material) || fallback,
              fromDirectionLabel: current.mode === 'default' ? 'По умолчанию'
                : capitalize(directionLabel({ mode: current.mode, label: current.label })),
              toDirectionLabel: view.mode === 'default' ? 'По умолчанию'
                : capitalize(directionLabel({ mode: view.mode, label: view.label })),
              materialDefault: fallback
            });
            if (warning && !(await confirmMaterialChange(warning))) return;
          }
        }
        if (await saveDirectionChecked(view.truckId, { mode: view.mode, label: view.label }, view.scope, view.material)) closeDirectionModal();
      });
      var reset = card.querySelector('[data-dir="reset"]');
      if (reset) reset.addEventListener('click', async function () {
        if (await saveDirectionChecked(view.truckId, { mode: 'default' }, 'following', '')) closeDirectionModal();
      });
    }

    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) closeDirectionModal();
    });
    draw();
    var first = card.querySelector('.dir-chip');
    if (first && first.focus) first.focus();
  }


  // ===== Карточки «Линии» =====
  var GEAR_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" '
    + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
    + '<circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.11-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.64 8.6a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34H9a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87V9a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1z"/></svg>';

  function makeGearButton(truckId) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'truck-gear-btn';
    button.setAttribute('aria-label', 'Куда идёт материал');
    button.title = 'Куда идёт материал';
    button.dataset.truckId = truckId;
    button.innerHTML = GEAR_SVG;
    button.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      openDirectionModal(truckId);
    });
    return button;
  }

  // Подпись на карточке: материал (если он не по умолчанию) и направление.
  // Материал печатается первым — так же, как в шапке листка.
  function assignmentText(assignment) {
    var parts = [];
    if (assignment && assignment.material) parts.push(assignment.material);
    var direction = shortDirectionText(assignment);
    if (direction) parts.push(direction);
    return parts.join(' · ');
  }

  function makeDirectionBadge(truckId) {
    var direction = directionForTruck(truckId);
    var text = assignmentText(direction);
    if (!text) return null;
    var badge = document.createElement('span');
    badge.className = 'truck-direction';
    badge.textContent = '→ ' + text;
    badge.title = 'Куда идёт материал: ' + text;
    return badge;
  }

  // Ядро рисует .truck-header/.truck-name, актуальная сборка (anim-speeds) —
  // .truck-identity/.truck-info. Поддерживаем оба вида карточки.
  function decorateCard(card) {
    if (!card) return;
    var truckId = card.dataset.truckId;
    if (!truckId) return;
    var canEdit = hasEditRight();
    var gear = card.querySelector('.truck-gear-btn');
    var phone = card.querySelector('.truck-phone-btn');
    var nameBox = card.querySelector('.truck-name');
    var identity = card.querySelector('.truck-identity');
    var info = card.querySelector('.truck-info');

    if (canEdit && !gear) {
      gear = makeGearButton(truckId);
      // Трубка и шестерёнка стоят в одной строке того же размера: высота
      // карточки не меняется, даже если трубки нет (нет права на телефон).
      var iconHost = (phone && phone.parentNode) || identity || card.querySelector('.truck-header') || card;
      var iconRow = Array.prototype.find.call(iconHost.children || [], function (node) {
        return node && node.classList && node.classList.contains('truck-mini-row');
      });
      if (!iconRow) {
        iconRow = document.createElement('div');
        iconRow.className = 'truck-mini-row';
        if (phone && phone.parentNode === iconHost) iconHost.insertBefore(iconRow, phone);
        else iconHost.appendChild(iconRow);
      }
      if (phone && phone.parentNode !== iconRow) iconRow.appendChild(phone);
      iconRow.appendChild(gear);
    } else if (!canEdit && gear) {
      gear.remove();
      gear = null;
    }

    var badge = card.querySelector('.truck-direction');
    var fresh = makeDirectionBadge(truckId);
    if (badge && !fresh) { badge.remove(); badge = null; }
    if (fresh && !badge) {
      if (nameBox) nameBox.appendChild(fresh);
      else if (info) info.insertBefore(fresh, info.firstChild);
      else if (identity) identity.appendChild(fresh);
      else card.appendChild(fresh);
      badge = fresh;
    } else if (fresh && badge) {
      badge.textContent = fresh.textContent;
      badge.title = fresh.title;
    }
    if (gear && fresh) gear.classList.add('dir-active');
    else if (gear) gear.classList.remove('dir-active');
  }

  function decorateCards() {
    if (typeof document === 'undefined') return;
    var host = document.getElementById('trucksLineList');
    if (!host) return;
    host.querySelectorAll('.truck-card[data-truck-id]').forEach(decorateCard);
  }

  // ===== Листок сводки =====
  // Материал и направление смены («Гранулят Пушкин») живут в настройках Табеля
  // под ключом «<объект>/config». Читаем локальный снимок Табеля только на
  // чтение: без сети, без записи и без создания базы.
  var materialState = { objectId: '', label: '', started: false, loadedAt: 0 };

  function materialLabel() {
    try {
      if (win && typeof win.__directionMaterialName === 'function') {
        var override = win.__directionMaterialName();
        if (override) return String(override).trim();
      }
    } catch (_) {}
    var shift = stateRef().shift || {};
    var objectId = shift.objectId || '';
    if (materialState.objectId !== objectId) {
      materialState = { objectId: objectId, label: '', started: false, loadedAt: 0 };
    }
    var stale = !materialState.started || (Date.now() - materialState.loadedAt > 30000);
    if (objectId && stale) loadMaterialLabel(objectId);
    return materialState.label;
  }

  function materialLabelFromConfig(config) {
    if (!config || typeof config !== 'object') return '';
    var material = String(config.currentMaterial == null ? '' : config.currentMaterial).trim();
    var direction = String(config.lineDestination == null ? '' : config.lineDestination).trim();
    if (!direction && Array.isArray(config.destinations) && config.destinations.length === 1) {
      direction = String(config.destinations[0] == null ? '' : config.destinations[0]).trim();
    }
    return [material, direction].filter(Boolean).join(' ');
  }

  // Только имя материала из настроек смены Табеля, без направления: пара
  // «материал + направление» в Табеле хранится двумя полями, и склеенный ярлык
  // в качестве имени материала создавал дубли строк (например «Гранулят
  // Пушкин АБЗ-1» рядом с «Гранулят»).
  function materialNameFromConfig(config) {
    if (!config || typeof config !== 'object') return '';
    return String(config.currentMaterial == null ? '' : config.currentMaterial).trim();
  }

  // Снимок Табеля лежит в локальной базе indexedDB. Приложение (storage.js)
  // добавляет к именам баз префикс канала, поэтому работаем с фактическими
  // именами из indexedDB.databases(): открывать их «как есть» нельзя — патч
  // добавил бы префикс второй раз и создал пустую базу-двойника.
  var TABEL_DB_MARKER = 'samosval_tabel_v2_v1_';

  function idbScopedPrefix() {
    try {
      return 'wt_' + encodeURIComponent(location.pathname) + ':';
    } catch (_) { return ''; }
  }

  function idbNamesArePrefixed() {
    try {
      return String(IDBFactory.prototype.open).indexOf('prefix') !== -1;
    } catch (_) { return false; }
  }

  function tabelDatabaseNames() {
    if (typeof indexedDB === 'undefined' || typeof indexedDB.databases !== 'function') {
      return Promise.resolve([]);
    }
    var patched = idbNamesArePrefixed();
    var ours = idbScopedPrefix();
    return indexedDB.databases().then(function (list) {
      var out = [];
      (list || []).forEach(function (item) {
        var name = item && item.name;
        if (typeof name !== 'string') return;
        var at = name.indexOf(TABEL_DB_MARKER);
        if (at < 0) return;
        var prefix = name.slice(0, at);
        // Своя база этого канала: без префикса (до разделения хранилищ) или с
        // префиксом текущего пути. Чужие каналы и старые пути не трогаем.
        var mine = patched ? prefix === ours : prefix === '';
        if (!mine) return;
        out.push({ physical: name, logical: name.slice(at) });
      });
      return out;
    }).catch(function () { return []; });
  }

  function readConfigFromDb(name, objectId) {
    return new Promise(function (resolve) {
      var request;
      try { request = indexedDB.open(name); } catch (_) { resolve(null); return; }
      request.onerror = function () { resolve(null); };
      request.onsuccess = function () {
        var db = request.result;
        var done = function (value) { try { db.close(); } catch (_) {} resolve(value); };
        try {
          var get = db.transaction('state', 'readonly').objectStore('state').get('main');
          get.onsuccess = function () {
            var snapshot = get.result || {};
            var record = (snapshot.records || {})[objectId + '/config'];
            done(record && record.data ? record.data : null);
          };
          get.onerror = function () { done(null); };
        } catch (_) { done(null); }
      };
    });
  }

  function readTabelConfig(objectId) {
    return tabelDatabaseNames().then(function (names) {
      if (!names.length) return null;
      // Обычно база одна; если их несколько — берём первую с настройками объекта.
      return names.reduce(function (chain, item) {
        return chain.then(function (found) {
          if (found) return found;
          return readConfigFromDb(item.logical, objectId).then(function (config) {
            return config && (config.currentMaterial || config.lineDestination) ? config : null;
          });
        });
      }, Promise.resolve(null));
    }).catch(function () { return null; });
  }

  function loadMaterialLabel(objectId) {
    if (typeof document === 'undefined' || typeof indexedDB === 'undefined') return;
    if (materialState.started && Date.now() - materialState.loadedAt < 30000) return;
    materialState.started = true;
    materialState.loadedAt = Date.now();
    readTabelConfig(objectId)
      .then(function (config) {
        var label = materialLabelFromConfig(config);
        if (!label || materialState.objectId !== objectId) return;
        materialState.label = label;
        // Шапка уже нарисована — перерисовываем листок один раз, без цикла.
        try { decorateReportDom(); } catch (_) {}
      })
      .catch(function () { /* нет локального снимка Табеля — остаётся «Как все» */ });
  }

  // Название материала по умолчанию для любого объекта (нужно листку архива:
  // закрытая смена хранит рейсы, но не настройки объекта). Ничего не кэширует
  // и не пишет — только читает локальный снимок Табеля.
  function materialLabelFor(objectId) {
    if (!objectId) return Promise.resolve('');
    if (typeof indexedDB === 'undefined') return Promise.resolve('');
    return readTabelConfig(objectId).then(materialLabelFromConfig).catch(function () { return ''; });
  }

  // Направление по умолчанию из настроек смены Табеля («Пушкин АБЗ-1»).
  // Синк с Линии обязан писать рейсы основного направления в ту же строку
  // Табеля, что и листок; имя объекта сюда не подходит — оно создало бы
  // новую строку «Гранулят / <объект>».
  function directionNameFromConfig(config) {
    if (!config || typeof config !== 'object') return '';
    var direction = String(config.lineDestination == null ? '' : config.lineDestination).trim();
    if (!direction && Array.isArray(config.destinations) && config.destinations.length === 1) {
      direction = String(config.destinations[0] == null ? '' : config.destinations[0]).trim();
    }
    return direction;
  }

  function directionNameFor(objectId) {
    if (!objectId) return Promise.resolve('');
    if (typeof indexedDB === 'undefined') return Promise.resolve('');
    return readTabelConfig(objectId).then(directionNameFromConfig).catch(function () { return ''; });
  }

  // То же для одного имени материала: используется синком с Линии, чтобы
  // материал не получал в названии направление.
  function materialNameFor(objectId) {
    if (!objectId) return Promise.resolve('');
    if (typeof indexedDB === 'undefined') return Promise.resolve('');
    return readTabelConfig(objectId).then(materialNameFromConfig).catch(function () { return ''; });
  }

  // Дорисовывает шапку с разбивкой, очищает клетки уехавших рейсов и
  // добавляет нижние группы. Работает и на живом листке, и на HTML для PNG.
  function decoratePaper(container, logs, activeLineIds, lookup, materialNameValue) {
    if (!container || !container.querySelector) return;
    container.querySelectorAll('.paper-direction-totals, .paper-direction-groups').forEach(function (node) { node.remove(); });
    var header = container.querySelector('.paper-header');
    var table = container.querySelector('.paper-table');
    if (!header || !table) return;
    var standardLogs = (logs || []).filter(function (l) { return l && !l.isGAI; });
    var totals = directionTotals(standardLogs, null, lookup);

    // Лист ГАИ ведёт свой счётчик («Всего рейсов ГАИ») — его шапку не трогаем.
    var objectName = header.querySelector('.paper-object-name');
    var isGai = !!(objectName && /\(ГАИ\)/.test(objectName.textContent || ''));
    var totalInfo = header.querySelector('.paper-total-info');
    if (!isGai && totalInfo) {
      // «Общий объём» — сумма ВСЕХ рейсов смены: все материалы и все
      // направления. Строки шапки (материал по умолчанию + направления)
      // складываются ровно в него, а рейсы считаются те же, что в таблице.
      var totalVolume = standardLogs.reduce(function (sum, log) { return sum + (Number(log.volume) || 0); }, 0);
      var doc = totalInfo.ownerDocument || (typeof document !== 'undefined' ? document : null);
      // Ядро держит живую ссылку #paperTotalVolume и пишет в неё на каждой
      // отрисовке сводки. Узел нельзя пересоздавать: сохраняем его, меняем
      // только текст объёма, а число рейсов печатаем отдельным соседним узлом.
      var volumeNode = totalInfo.querySelector('#paperTotalVolume');
      if (!volumeNode) {
        // Листок для PNG собирает core.js без id — берём его собственный <b>,
        // чтобы подпись «Общий объем:» осталась на месте.
        var ownBold = totalInfo.querySelector('b');
        if (ownBold && !ownBold.id) ownBold.id = 'paperTotalVolume';
        volumeNode = ownBold || null;
      }
      if (!volumeNode && doc) {
        volumeNode = doc.createElement('b');
        volumeNode.id = 'paperTotalVolume';
        totalInfo.appendChild(volumeNode);
      }
      var labelNode = totalInfo.firstChild;
      if (labelNode && labelNode.nodeType === 3 && /объ[её]м/i.test(labelNode.nodeValue || '')) {
        labelNode.nodeValue = 'Общий объём: ';
      }
      if (volumeNode) {
        volumeNode.textContent = volumeText(totalVolume) + ' м³';
        var tripCountNode = totalInfo.querySelector('.paper-trip-count');
        if (!tripCountNode && doc) {
          tripCountNode = doc.createElement('span');
          tripCountNode.className = 'paper-trip-count';
          totalInfo.appendChild(tripCountNode);
        }
        if (tripCountNode) {
          tripCountNode.textContent = ' · ' + standardLogs.length + ' '
            + plural(standardLogs.length, 'рейс', 'рейса', 'рейсов');
        }
      }
    }
    // Нижняя часть нужна, если хоть один рейс ушёл на другое направление или
    // записан другим материалом.
    if (!hasDirectionBreakdown(totals) && !hasMaterialBreakdown(materialTotals(standardLogs))) return;

    header.insertAdjacentHTML('beforeend', directionHeaderHtml(totals, materialNameValue === undefined ? materialLabel() : materialNameValue, standardLogs));

    var body = table.querySelector('tbody') || table;
    // Строки, дорисованные прошлой отрисовкой, убираем: листок собирается заново.
    body.querySelectorAll('tr.paper-dir-divider, tr.paper-dir-row').forEach(function (node) { node.remove(); });

    var order = reportTruckOrder(standardLogs, activeLineIds, lookup);
    var rows = Array.prototype.slice.call(table.querySelectorAll('tbody tr'));
    var maxTrips = 0;
    rows.forEach(function (row) {
      maxTrips = Math.max(maxTrips, Math.max(0, row.children.length - 2));
    });
    var kept = [];
    rows.forEach(function (row, index) {
      // Строку уже декорировали — самосвал известен по метке. Иначе (свежая
      // отрисовка ядра) строка стоит на своём месте в том же порядке, что и
      // order. Метка нужна, потому что после ухода машины в нижнюю часть строк
      // становится меньше и простой счёт по индексу сдвинулся бы.
      var truckId = '';
      try { truckId = row.getAttribute('data-dir-truck') || ''; } catch (_) {}
      if (!truckId) truckId = (order[index] && order[index].id) || '';
      if (!truckId) { kept.push(row); return; }
      try { row.setAttribute('data-dir-truck', truckId); } catch (_) {}
      var plan = directionMatrixPlan(standardLogs, truckId);
      // Машина без рейсов остаётся на месте (как и раньше): пустая клетка под
      // будущий рейс — нормальный вид листка. Если же все её рейсы уехали на
      // другое направление, верхняя строка не нужна — машина печатается внизу.
      if (plan.tripsCount > 0 && plan.defaultTrips === 0) { row.remove(); return; }
      var slots = matrixCellSlots(plan, maxTrips);
      slots.forEach(function (slot) {
        var cell = row.children[slot.index + 2];
        if (cell && slot.departed) cell.innerHTML = '';
      });
      var volumeNode = row.querySelector('.paper-truck-volume');
      if (volumeNode) volumeNode.textContent = volumeText(plan.defaultVolume) + ' м³ / ' + plan.defaultTrips + ' р';
      kept.push(row);
    });
    // Номера в первой колонке идут подряд, без пропусков после убранных строк.
    kept.forEach(function (row, index) {
      var cell = row.children[0];
      if (cell) cell.textContent = String(index + 1);
    });

    var sectionHtml = directionSectionHtml(totals, maxTrips, lookup, standardLogs);
    if (sectionHtml) body.insertAdjacentHTML('beforeend', sectionHtml);
  }

  function decorateReportDom() {
    if (typeof document === 'undefined') return;
    var wrapper = document.getElementById('paperReportWrapper');
    if (wrapper && wrapper.style && wrapper.style.display === 'none') return;
    var container = document.getElementById('paperReportContainer');
    if (!container) return;
    decoratePaper(container, logsRef(), activeLineIdsRef(), findTruckRef);
  }

  // ===== Хронология рейсов =====
  function decorateLogs() {
    if (typeof document === 'undefined') return;
    var host = document.getElementById('logsContainer');
    if (!host) return;
    var logs = logsRef();
    var items = host.querySelectorAll('.log-item');
    items.forEach(function (item, index) {
      var old = item.querySelector('.log-direction');
      if (old) old.remove();
      var log = logs[index];
      if (!log) return;
      var text = shortDirectionText(log.destination);
      if (!text) return;
      var badge = document.createElement('span');
      badge.className = 'log-direction';
      badge.textContent = ' · → ' + text;
      var meta = item.querySelector('.log-meta') || item.querySelector('.log-info') || item;
      meta.appendChild(badge);
    });
  }

  // ===== Окно «Редактировать рейс» =====
  // Правка рейса меняет направление и материал этого рейса. Названия — те же
  // «По умолчанию (<материал смены>)» и чипы, что в окне шестерёнки, чтобы
  // человек не видел двух разных подписей одного и того же.
  var pendingEditDirection = null;

  function editDirectionGroup() {
    if (typeof document === 'undefined') return null;
    return document.getElementById('editLogDirectionGroup');
  }

  function setEditDirectionMode(mode) {
    var group = editDirectionGroup();
    if (!group) return;
    group.querySelectorAll('[data-edit-dest]').forEach(function (button) {
      button.classList.toggle('active', button.dataset.editDest === mode);
    });
    var label = group.querySelector('#editLogDestinationLabel');
    if (!label) return;
    var wasHidden = label.hidden;
    label.hidden = mode !== 'object';
    // Пункт 21 (аудит 106): поле названия объекта раскрывается ниже кнопок и на
    // невысоком экране оказывается за краем прокручиваемого тела окна — человек
    // выбирает «Другой объект» и не видит, куда печатать. Подводим в видимую
    // часть только это поле, и только в момент раскрытия: `block:'nearest'`
    // прокручивает минимально, вёрстка и остальное поведение окна не меняются.
    if (mode === 'object' && wasHidden && typeof label.scrollIntoView === 'function') {
      label.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }

  function editMaterialChipsHtml(current) {
    var chips = ['<button type="button" class="dir-chip' + (current ? '' : ' active') + '" data-edit-material="">'
      + esc(defaultDirectionLabel(materialLabel())) + '</button>'];
    knownMaterials().forEach(function (name) {
      chips.push('<button type="button" class="dir-chip' + (current === name ? ' active' : '') + '" data-edit-material="'
        + esc(name) + '">' + esc(name) + '</button>');
    });
    chips.push('<button type="button" class="dir-chip dir-chip-add" data-edit="add-material">+ Материал</button>');
    return '<div class="dir-chips">' + chips.join('') + '</div>'
      + '<input type="text" id="editLogMaterial" class="form-control dir-label-input" maxlength="' + MATERIAL_MAX + '" '
      + 'placeholder="Название материала, например «Обочина»" value="' + esc(current || '') + '"'
      + (current && knownMaterials().indexOf(current) === -1 ? '' : ' hidden') + '>';
  }

  function injectEditDirectionField() {
    if (typeof document === 'undefined') return null;
    var body = document.querySelector('#editLogModal .modal-body');
    if (!body) return null;
    var group = body.querySelector('#editLogDirectionGroup');
    if (group) return group;
    group = document.createElement('div');
    group.className = 'form-group';
    group.id = 'editLogDirectionGroup';
    group.innerHTML = '<label>Материал рейса</label>'
      + editMaterialChipsHtml('')
      + '<label style="margin-top:8px">Куда поедет материал</label>'
      + '<div class="dir-chips">'
      + '<button type="button" class="dir-chip" data-edit-dest="default">По умолчанию</button>'
      + '<button type="button" class="dir-chip" data-edit-dest="local">По месту</button>'
      + '<button type="button" class="dir-chip" data-edit-dest="object">Другой объект</button>'
      + '</div>'
      + '<input type="text" id="editLogDestinationLabel" class="form-control dir-label-input" maxlength="60" '
      + 'placeholder="Название объекта, например «Новгородский пр.»" hidden>';
    body.appendChild(group);
    group.addEventListener('click', function (event) {
      var target = event.target;
      if (!target || !target.closest) return;
      var materialButton = target.closest('[data-edit-material]');
      if (materialButton) {
        var current = materialButton.dataset.editMaterial || '';
        group.querySelectorAll('[data-edit-material]').forEach(function (button) {
          button.classList.toggle('active', button === materialButton);
        });
        var input = group.querySelector('#editLogMaterial');
        if (input) {
          input.value = current;
          input.hidden = true;
        }
        return;
      }
      var add = target.closest('[data-edit="add-material"]');
      if (add) {
        var field = group.querySelector('#editLogMaterial');
        if (field) {
          field.hidden = false;
          group.querySelectorAll('[data-edit-material]').forEach(function (button) { button.classList.remove('active'); });
          if (field.focus) field.focus();
        }
        return;
      }
      var button = target.closest('[data-edit-dest]');
      if (!button) return;
      setEditDirectionMode(button.dataset.editDest);
    });
    return group;
  }

  function fillEditDestination(id) {
    var group = injectEditDirectionField();
    if (!group) return;
    var log = (stateRef().logs || []).find(function (item) { return item && item.id === id; });
    var dest = normalizeDestination(log && log.destination);
    var material = normalizeMaterialName(log && log.material);
    var chips = group.querySelector('.dir-chips');
    // Материал перерисовываем целиком: список мог пополниться новым названием.
    var materialHost = group.firstElementChild && group.querySelector('[data-edit-material]');
    if (materialHost && materialHost.parentNode) {
      var holder = document.createElement('div');
      holder.innerHTML = editMaterialChipsHtml(material);
      materialHost.parentNode.replaceWith.apply(materialHost.parentNode, Array.prototype.slice.call(holder.children));
    }
    var label = group.querySelector('#editLogDestinationLabel');
    if (label) label.value = dest.label || '';
    setEditDirectionMode(dest.mode);
  }

  function readEditDirection() {
    var group = editDirectionGroup();
    if (!group) return null;
    var active = group.querySelector('[data-edit-dest].active');
    var mode = active ? active.dataset.editDest : 'default';
    var materialField = group.querySelector('#editLogMaterial');
    var destination = mode === 'object'
      ? { mode: 'object', label: String((group.querySelector('#editLogDestinationLabel') || {}).value || '').trim() }
      : { mode: mode };
    var material = normalizeMaterialName(materialField ? materialField.value : '');
    return { destination: destination, material: material };
  }

  // ===== PNG =====
  // Сборку HTML для PNG (buildReportHTML) не трогаем: правка core.js запрещена.
  // Реальная точка перехвата — растрировщик: core.js и просмотр листа отдают
  // готовый узел листка в html2pdf().from(node) перед отрисовкой. Hook стоит на
  // html2pdf.Worker.prototype.from — единственном месте, которое проходит любая
  // выгрузка PNG. Внимание: html2pdf().set() возвращает НОВЫЙ worker (then),
  // поэтому патч на объекте-экземпляре теряется; нужен именно прототип.
  var pngHookStats = {calls: 0, decorated: 0};

  function isCurrentShiftSheet(node) {
    if (!node || !node.classList || typeof node.classList.contains !== 'function') return false;
    if (!node.classList.contains('paper-report-container')) return false;
    // Листок закрытой смены из архива — снимок, его нельзя перерисовывать
    // данными живой смены, даже если даты совпали.
    if (node.hasAttribute && node.hasAttribute('data-frozen-archive')) return false;
    if (typeof node.querySelector !== 'function') return false;
    var shift = stateRef().shift;
    if (!shift || !shift.startDate) return false;
    var header = node.querySelector('.paper-header');
    if (!header) return false;
    var objectName = header.querySelector('.paper-object-name');
    if (objectName && /\(ГАИ\)/.test(objectName.textContent || '')) return false;
    var title = header.querySelector('.paper-report-title');
    if (!title) return false;
    return String(title.textContent || '').trim() === String(shift.startDate).trim();
  }

  function decoratePngSource(node) {
    pngHookStats.calls += 1;
    if (!isCurrentShiftSheet(node)) return false;
    decoratePaper(node, logsRef(), activeLineIdsRef(), findTruckRef);
    pngHookStats.decorated += 1;
    return true;
  }

  function installPngHook() {
    if (!win || typeof win.html2pdf !== 'function') {
      // Пункт 19 плана: html2pdf грузится по требованию. Как только группа
      // «экспорт» поднялась, перехват ставится заново — иначе выгрузка PNG
      // теряла бы оформление направления (перехват стоит на
      // Worker.prototype.from, а прототипа до загрузки библиотеки нет).
      if (!win.__wtDirectionPngWaiting) {
        win.__wtDirectionPngWaiting = true;
        document.addEventListener('wt-lazy-loaded', function (event) {
          if (!event || !event.detail || event.detail.group !== 'export') return;
          win.__wtDirectionPngWaiting = false;
          installPngHook();
        });
      }
      return false;
    }
    var worker = win.html2pdf.Worker;
    var proto = worker && worker.prototype;
    if (!proto || typeof proto.from !== 'function') return false;
    if (proto.from.__directionWrapped) return true;
    var originalFrom = proto.from;
    var wrappedFrom = function (source) {
      try { decoratePngSource(source); } catch (error) { console.warn('[direction] png', error); }
      return originalFrom.apply(this, arguments);
    };
    wrappedFrom.__directionWrapped = true;
    proto.from = wrappedFrom;
    return true;
  }

  // ===== Обёртки публичных функций core.js =====
  function installWrappers() {
    if (!win) return;

    if (typeof win.renderLine === 'function' && !win.renderLine.__directionWrapped) {
      var originalRenderLine = win.renderLine;
      var wrappedRenderLine = function () {
        var result = originalRenderLine.apply(this, arguments);
        try { decorateCards(); } catch (error) { console.warn('[direction] cards', error); }
        return result;
      };
      wrappedRenderLine.__directionWrapped = true;
      win.renderLine = wrappedRenderLine;
      // Карточка могла быть построена раньше этого модуля: ранний запрос
      // выполняется при установке отрисовщика в anim-speeds. Оформляем
      // готовую карточку сразу, без повторной отрисовки и нового таймера.
      try { decorateCards(); } catch (error) { console.warn('[direction] cards', error); }
    }

    if (typeof win.renderReport === 'function' && !win.renderReport.__directionWrapped) {
      var originalRenderReport = win.renderReport;
      var wrappedRenderReport = function () {
        var result = originalRenderReport.apply(this, arguments);
        try { decorateReportDom(); decorateLogs(); } catch (error) { console.warn('[direction] report', error); }
        return result;
      };
      wrappedRenderReport.__directionWrapped = true;
      win.renderReport = wrappedRenderReport;
    }

    installPngHook();

    if (typeof win.openEditLog === 'function' && !win.openEditLog.__directionWrapped) {
      var originalOpenEditLog = win.openEditLog;
      var wrappedOpenEditLog = function (id) {
        var result = originalOpenEditLog.apply(this, arguments);
        try { fillEditDestination(id); } catch (error) { console.warn('[direction] edit log', error); }
        return result;
      };
      wrappedOpenEditLog.__directionWrapped = true;
      win.openEditLog = wrappedOpenEditLog;
    }

    if (typeof win.saveLogEdit === 'function' && !win.saveLogEdit.__directionWrapped) {
      var originalSaveLogEdit = win.saveLogEdit;
      var wrappedSaveLogEdit = function () {
        var direction = null;
        try { direction = readEditDirection(); } catch (_) {}
        if (direction && direction.destination.mode === 'object' && !direction.destination.label) {
          notifyNotice('Введите название объекта');
          return Promise.resolve();
        }
        pendingEditDirection = direction;
        var done = Promise.resolve(originalSaveLogEdit.apply(this, arguments));
        return done.finally(function () { pendingEditDirection = null; });
      };
      wrappedSaveLogEdit.__directionWrapped = true;
      win.saveLogEdit = wrappedSaveLogEdit;
    }

    // Правка рейса уходит в nasReportAction('report.update', ...) — добавляем
    // destination, не переписывая саму функцию сохранения.
    if (typeof win.nasReportAction === 'function' && !win.nasReportAction.__directionWrapped) {
      var originalNasReportAction = win.nasReportAction;
      var wrappedNasReportAction = function (type, log, data) {
        if (type === 'report.update' && pendingEditDirection) {
          data = Object.assign({}, data, {
            destination: pendingEditDirection.destination,
            material: pendingEditDirection.material
          });
          return originalNasReportAction.call(this, type, log, data);
        }
        return originalNasReportAction.apply(this, arguments);
      };
      wrappedNasReportAction.__directionWrapped = true;
      win.nasReportAction = wrappedNasReportAction;
    }
  }

  // ===== Стили =====
  function injectStyle() {
    if (typeof document === 'undefined' || !document.head) return;
    if (document.getElementById('direction-ui-style')) return;
    var style = document.createElement('style');
    style.id = 'direction-ui-style';
    style.textContent = [
      // Аудит 106, п.21: шестерёнка — область касания 44×44 (было 28×28),
      // зазор в строке значков 8 px (было 6), чтобы края не наезжали.
      '.truck-gear-btn{display:inline-flex;align-items:center;justify-content:center;width:44px;height:44px;min-width:44px;min-height:44px;padding:0;flex:0 0 auto;border-radius:999px;border:1px solid var(--border);background:rgba(148,163,184,0.16);color:#cbd5e1;cursor:pointer;transition:background 0.15s ease,transform 0.15s ease;-webkit-tap-highlight-color:transparent}',
      '.truck-gear-btn:active{background:rgba(148,163,184,0.3);transform:scale(0.94)}',
      '.truck-gear-btn svg{width:18px;height:18px;display:block}',
      '.truck-gear-btn.dir-active{background:rgba(250,204,21,0.18);border-color:rgba(250,204,21,0.5);color:#fde047}',
      '.truck-mini-row{display:flex;align-items:center;gap:8px}',
      '.truck-direction{display:inline-block;font-size:10px;font-weight:700;line-height:1.5;padding:1px 7px;border-radius:999px;background:rgba(250,204,21,0.14);border:1px solid rgba(250,204,21,0.4);color:#fbbf24;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;align-self:flex-start}',
      '.log-direction{font-size:11px;font-weight:700;color:#fbbf24}',
      '.dir-overlay .dir-card{max-width:380px;max-height:calc(100vh - 16px);overflow-y:auto;padding:12px}',
      '.dir-section{margin-bottom:8px}',
      '.dir-section-title{font-size:11px;font-weight:700;color:var(--muted);margin-bottom:4px;text-transform:uppercase;letter-spacing:0.4px}',
      // Аудит 106, п.21: органы управления окна настроек — не меньше 44 px по
      // высоте (чип 36, выбор 42/38, кнопка 40, поле ввода 36 до правки).
      '.dir-chips{display:flex;flex-wrap:wrap;gap:6px}',
      '.dir-chip{flex:1 1 auto;min-height:44px;padding:6px 10px;border:1px solid var(--border);border-radius:9px;background:var(--card);color:var(--text);font-size:12.5px;font-weight:600;line-height:1.15;text-align:center;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;-webkit-tap-highlight-color:transparent}',
      '.dir-chip:active{background:rgba(148,163,184,0.18)}',
      '.dir-chip.active{background:rgba(34,197,94,0.18);border-color:var(--success);color:#dcfce7;box-shadow:0 0 0 1px var(--success) inset}',
      '.dir-chip-add{flex:0 0 auto;color:#93c5fd;border-style:dashed}',
      // `.dir-choice` / `.dir-choice-sm` — мёртвый CSS: функция `choiceButton()`
      // объявлена, но нигде не вызывается, разметки с этими классами нет ни в
      // окне шестерёнки, ни в окне правки рейса. Пункт 21 их не трогает: это не
      // орган управления, и увеличивать его «для порядка» значило бы выдать
      // мёртвое правило за проверенный контрол. Оставлены как на BASE.
      '.dir-choice{display:block;width:100%;min-height:42px;margin-bottom:6px;padding:9px 12px;border:1px solid var(--border);border-radius:10px;background:var(--card);color:var(--text);font-size:13.5px;font-weight:600;text-align:left;cursor:pointer;-webkit-tap-highlight-color:transparent}',
      '.dir-choice:active{background:rgba(148,163,184,0.18)}',
      '.dir-choice.active{background:rgba(34,197,94,0.18);border-color:var(--success);color:#dcfce7;box-shadow:0 0 0 1px var(--success) inset}',
      '.dir-choice-row{display:flex;gap:6px}',
      '.dir-choice-sm{flex:1 1 0;min-height:38px;padding:6px 6px;margin-bottom:0;text-align:center;font-size:12.5px}',
      '.dir-label-input{margin-top:6px;padding:8px 10px;min-height:44px;font-size:13px}',
      '.dir-error{min-height:14px;font-size:11.5px;color:#fca5a5;margin:0 0 6px}',
      '.dir-actions{flex-wrap:wrap;gap:6px}',
      '.dir-actions .btn{min-height:44px;font-size:13px;padding:8px 12px}',
      '.paper-direction-totals{margin-top:6px;display:flex;flex-direction:column;gap:1px;font-family:sans-serif;max-width:360px}',
      '.paper-direction-line{display:flex;align-items:baseline;gap:6px;font-size:13px;line-height:1.35;color:#333}',
      '.paper-dir-swatch{flex:0 0 auto;width:9px;height:9px;border-radius:2px;transform:translateY(0px)}',
      '.paper-dir-name{font-weight:700;white-space:nowrap}',
      '.paper-direction-line.is-default .paper-dir-name{color:#1a1a1a}',
      '.paper-dir-dots{flex:1 1 auto;min-width:12px;border-bottom:1px dotted #b0b0b0;transform:translateY(-3px)}',
      '.paper-dir-vol{font-weight:800;color:#1e40af;white-space:nowrap}',
      // Разделитель нижней части листка: тонкая чёрная линия во всю ширину.
      '.paper-table tr.paper-dir-divider td{padding:0;border:0;height:3px;line-height:0;font-size:0;background:#1a1a1a}',
      // Строка «уехавшего» самосвала: та же клетка, что сверху, плюс направление.
      '.paper-table tr.paper-dir-row td{padding-top:2px;padding-bottom:2px}',
      '.paper-dir-label{font-family:sans-serif;font-size:10px;font-weight:800;line-height:1.25;color:#92400e;background:#fef3c7;border-radius:0 3px 3px 0;padding:0 5px;margin-top:2px;display:block;width:max-content;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.paper-dir-comment{font-size:10px;color:#c2410c;margin-top:2px;font-family:sans-serif;line-height:1.1}',
      '.paper-dir-plate-text{font-family:sans-serif;font-size:12px;font-weight:800;color:#1a1a1a}',
      '.paper-direction-groups{margin-top:14px;display:flex;flex-direction:column;gap:10px;font-family:sans-serif}',
      '.paper-direction-group{border-top:2px dashed #999;padding-top:6px}',
      '.paper-direction-group-title{display:flex;justify-content:space-between;gap:10px;font-size:14px;font-weight:800;color:#1a1a1a}',
      '.paper-direction-group-row{display:flex;justify-content:space-between;gap:10px;font-size:13px;color:#1e40af;padding:2px 0;border-bottom:1px dotted #bbb}',
      '.paper-direction-truck{font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.paper-direction-trips{color:#555;white-space:nowrap}',
      '.paper-direction-volume{font-weight:700;white-space:nowrap}'
    ].join('\n');
    document.head.appendChild(style);
  }

  // ===== Экспорт =====
  var api = {
    normalizeDestination: normalizeDestination,
    normalizeMaterialName: normalizeMaterialName,
    tripMaterial: tripMaterial,
    materialTotals: materialTotals,
    defaultDirectionLogs: defaultDirectionLogs,
    hasMaterialBreakdown: hasMaterialBreakdown,
    assignmentText: assignmentText,
    defaultDirectionLabel: defaultDirectionLabel,
    directionLabel: directionLabel,
    directionKey: directionKey,
    directionTotals: directionTotals,
    directionHeaderLines: directionHeaderLines,
    directionHeaderHtml: directionHeaderHtml,
    directionSectionRows: directionSectionRows,
    directionSectionHtml: directionSectionHtml,
    directionColorMap: directionColorMap,
    directionColors: DIRECTION_COLORS,
    totalInfoHtml: totalInfoHtml,
    materialLabel: materialLabel,
    materialLabelFor: materialLabelFor,
    materialLabelFromConfig: materialLabelFromConfig,
    materialNameFor: materialNameFor,
    materialNameFromConfig: materialNameFromConfig,
    directionNameFor: directionNameFor,
    directionNameFromConfig: directionNameFromConfig,
    directionMatrixPlan: directionMatrixPlan,
    matrixCellSlots: matrixCellSlots,
    reportTruckOrder: reportTruckOrder,
    hasDirectionBreakdown: hasDirectionBreakdown,
    directionForTruck: directionForTruck,
    directionScopeForTruck: directionScopeForTruck,
    materialChangeWarning: materialChangeWarning,
    tripsForTruck: tripsForTruck,
    decoratePaper: decoratePaper,
    openDirectionModal: openDirectionModal,
    closeDirectionModal: closeDirectionModal,
    saveDirection: saveDirection,
    enqueueDirection: enqueueDirection,
    pngHookStats: pngHookStats,
    decoratePngSource: decoratePngSource
  };

  if (win) Object.assign(win, api);
  if (win) win.directionMaterialLabelFor = materialLabelFor;
  if (win) win.directionMaterialNameFor = materialNameFor;
  if (win) win.directionDefaultNameFor = directionNameFor;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;

  try {
    injectStyle();
    installWrappers();
  } catch (error) {
    try { console.warn('[direction] инициализация', error); } catch (_) {}
  }
})();
