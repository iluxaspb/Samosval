/* Куда идёт материал самосвала (1.7.28).
 *
 * Отдельный самодостаточный слой поверх core.js: шестерёнка на карточке
 * «Линии», окно настройки направления, подпись на карточке, разбивка листка
 * сводки (шапка + нижние группы) и направление в правке рейса.
 *
 * core.js не правится: работаем обёртками публичных функций. Направление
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
  var MODES = { default: 'как все', local: 'по месту' };

  function normalizeDestination(value) {
    if (!value || typeof value !== 'object') return { mode: 'default', label: '' };
    var mode = value.mode === 'local' ? 'local' : value.mode === 'object' ? 'object' : 'default';
    if (mode === 'object') return { mode: 'object', label: String(value.label == null ? '' : value.label).trim() };
    return { mode: mode, label: '' };
  }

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

  function hasDirectionBreakdown(totals) {
    return (totals || []).some(function (group) {
      return group.key !== 'default' && (group.trips || []).length > 0;
    });
  }

  // Подпись направления «как все»: материал и направление из настроек смены
  // Табеля («Гранулят Пушкин»). Если там пусто — прежняя понятная подпись.
  function defaultDirectionLabel(materialNameValue) {
    var value = String(materialNameValue == null ? '' : materialNameValue).trim();
    return value || 'Как все (объект смены)';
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
  function directionHeaderHtml(totals, materialNameValue) {
    var colors = directionColorMap(totals);
    var rows = [];
    (totals || []).forEach(function (group) {
      if (!group.trips || !group.trips.length) return;
      var isDefault = group.key === 'default';
      var label = isDefault
        ? defaultDirectionLabel(materialNameValue)
        : capitalize(group.label);
      var color = directionColor(colors, group.key);
      rows.push('<div class="paper-direction-line' + (isDefault ? ' is-default' : '') + '">'
        + (isDefault ? '' : '<span class="paper-dir-swatch" style="background:' + color.accent + '"></span>')
        + '<span class="paper-dir-name"' + (isDefault ? '' : ' style="color:' + color.accent + '"') + '>' + esc(label) + '</span>'
        + '<span class="paper-dir-dots"' + (isDefault ? '' : ' style="border-bottom-color:' + color.accent + '66"') + ' aria-hidden="true"></span>'
        + '<span class="paper-dir-vol"' + (isDefault ? '' : ' style="color:' + color.accent + '"') + '>' + volumeText(group.volume) + ' м³</span></div>');
    });
    if (!rows.length) return '';
    return '<div class="paper-direction-totals">' + rows.join('') + '</div>';
  }

  // Нижние строки листка: «По месту» и каждый объект, отдельной строкой на
  // пару «самосвал + направление». «Как все» остаётся в верхней таблице.
  function directionSectionRows(totals) {
    var out = [];
    var colors = directionColorMap(totals);
    (totals || []).forEach(function (group) {
      if (group.key === 'default' || !(group.trips || []).length) return;
      var color = directionColor(colors, group.key);
      var byTruck = new Map();
      group.trips.forEach(function (trip) {
        var row = byTruck.get(trip.truckId);
        if (!row) {
          row = { truckId: trip.truckId, truckName: trip.truckName, volume: 0, trips: [] };
          byTruck.set(trip.truckId, row);
        }
        row.trips.push(trip);
        row.volume += Number(trip.volume) || 0;
      });
      var list = Array.from(byTruck.values());
      list.forEach(function (row) {
        row.trips.sort(function (a, b) { return a.tripNo - b.tripNo; });
        row.firstAt = Number((row.trips[0] && row.trips[0].log && row.trips[0].log.timestamp) || 0);
      });
      // Порядок как в верхней таблице: кто раньше погрузился, тот выше.
      list.sort(function (a, b) {
        return (a.firstAt - b.firstAt)
          || String(a.truckName).localeCompare(String(b.truckName), 'ru');
      });
      list.forEach(function (row) {
        out.push({
          key: group.key,
          label: capitalize(group.label),
          color: color,
          truckId: row.truckId,
          truckName: row.truckName,
          volume: Math.round(row.volume * 100) / 100,
          tripsCount: row.trips.length,
          trips: row.trips
        });
      });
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
  function directionSectionHtml(totals, maxTrips, lookup) {
    var rows = directionSectionRows(totals);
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
        + '<div class="paper-dir-label" style="color:' + row.color.fg + ';background:' + row.color.bg + ';border-left:3px solid ' + row.color.accent + '">' + esc(row.label) + '</div>'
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
      var departed = dest.mode !== 'default';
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
    return { direction: normalizeDestination(last.direction), scope: last.scope || 'following' };
  }

  function directionForTruck(truckId) {
    var pending = pendingDirectionIntent(truckId);
    if (pending) return { mode: pending.direction.mode, label: pending.direction.label };
    var status = (stateRef().truckStatus || {})[truckId] || {};
    if (status.pendingDirection && typeof status.pendingDirection === 'object') {
      return normalizeDestination(status.pendingDirection);
    }
    if (status.direction && typeof status.direction === 'object') {
      return normalizeDestination(status.direction);
    }
    return { mode: 'default', label: '' };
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
  function enqueueDirection(truckId, direction, scope) {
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

  function saveDirection(truckId, direction, scope) {
    if (!hasEditRight()) { notifyError('Нет прав на изменение рейсов'); return false; }
    var dest = normalizeDestination(direction);
    if (dest.mode === 'object' && !dest.label) { notifyNotice('Введите название объекта'); return false; }
    var result = enqueueDirection(truckId, dest, scope);
    if (!result.ok) { notifyError(result.error || 'Не удалось сохранить направление'); return false; }
    refreshLineViews();
    notifyToast('Сохранено');
    flushDirectionQueue();
    return true;
  }

  // ===== Окно настройки направления =====
  var directionModalNode = null;

  function choiceButton(attributes, text, active) {
    return '<button type="button" class="dir-choice' + (active ? ' active' : '') + '" ' + attributes + '>' + esc(text) + '</button>';
  }

  function directionModalMarkup(view) {
    var truck = view.truck || {};
    var title = [truck.brand, truck.number].filter(Boolean).join(' ');
    var current = view.mode === 'default' ? 'Как все (объект смены)' : capitalize(directionLabel({ mode: view.mode, label: view.label }));
    return '<div class="tp-head"><div><div class="tp-title">Куда идёт материал</div>'
      + '<div class="tp-sub">' + esc(title || 'Самосвал') + ' · сейчас: ' + esc(current) + '</div></div>'
      + '<button type="button" class="tp-close" data-dir="close" aria-label="Закрыть">×</button></div>'
      + '<div class="dir-section"><div class="dir-section-title">Направление</div>'
      + choiceButton('data-dir-mode="default"', 'Как все (объект смены)', view.mode === 'default')
      + choiceButton('data-dir-mode="local"', 'По месту', view.mode === 'local')
      + choiceButton('data-dir-mode="object"', 'Другой объект', view.mode === 'object')
      + '<input type="text" class="form-control dir-label-input" data-dir="label" maxlength="60" '
      + 'placeholder="Название объекта, например «Новгородский пр.»" value="' + esc(view.label || '') + '"'
      + (view.mode === 'object' ? '' : ' hidden') + '></div>'
      + '<div class="dir-section"><div class="dir-section-title">Охват</div>'
      + choiceButton('data-dir-scope="trip"', 'Только следующий рейс', view.scope === 'trip')
      + choiceButton('data-dir-scope="following"', 'Все следующие', view.scope === 'following')
      + choiceButton('data-dir-scope="today"', 'Все рейсы за сегодня (включая уже сделанные)', view.scope === 'today')
      + '</div>'
      + '<p class="dir-error" data-dir="error" role="alert"></p>'
      + '<div class="tp-actions dir-actions">'
      + '<button type="button" class="btn btn-quick" data-dir="save">Сохранить</button>'
      + '<button type="button" class="btn btn-secondary" data-dir="reset">Вернуть как все</button>'
      + '<button type="button" class="btn btn-secondary" data-dir="cancel">Отмена</button>'
      + '</div>';
  }

  function closeDirectionModal() {
    var node = directionModalNode;
    directionModalNode = null;
    if (node && node.parentNode) node.parentNode.removeChild(node);
  }

  function openDirectionModal(truckId) {
    if (!hasEditRight()) { notifyError('Нет прав на изменение рейсов'); return; }
    var truck = findTruckRef(truckId);
    if (!truck) return;
    if (typeof document === 'undefined' || !document.body) return;
    closeDirectionModal();
    var current = directionForTruck(truckId);
    var view = {
      truck: truck,
      truckId: truckId,
      mode: current.mode,
      label: current.label,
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

    function draw() {
      card.innerHTML = directionModalMarkup(view);
      var labelInput = card.querySelector('[data-dir="label"]');
      if (labelInput) {
        view.label = labelInput.value;
        labelInput.addEventListener('input', function () { view.label = labelInput.value; });
      }
      var close = card.querySelector('[data-dir="close"]');
      if (close) close.addEventListener('click', closeDirectionModal);
      var cancel = card.querySelector('[data-dir="cancel"]');
      if (cancel) cancel.addEventListener('click', closeDirectionModal);
      card.querySelectorAll('[data-dir-mode]').forEach(function (button) {
        button.addEventListener('click', function () {
          if (view.mode === 'object' && button.dataset.dirMode !== 'object' && labelInput) view.label = labelInput.value;
          view.mode = button.dataset.dirMode;
          draw();
        });
      });
      card.querySelectorAll('[data-dir-scope]').forEach(function (button) {
        button.addEventListener('click', function () {
          if (labelInput) view.label = labelInput.value;
          view.scope = button.dataset.dirScope;
          draw();
        });
      });
      var save = card.querySelector('[data-dir="save"]');
      if (save) save.addEventListener('click', function () {
        var input = card.querySelector('[data-dir="label"]');
        if (input) view.label = input.value;
        var errorNode = card.querySelector('[data-dir="error"]');
        if (view.mode === 'object' && !String(view.label || '').trim()) {
          if (errorNode) errorNode.textContent = 'Введите название объекта';
          return;
        }
        if (saveDirection(view.truckId, { mode: view.mode, label: view.label }, view.scope)) closeDirectionModal();
      });
      var reset = card.querySelector('[data-dir="reset"]');
      if (reset) reset.addEventListener('click', function () {
        if (saveDirection(view.truckId, { mode: 'default' }, 'following')) closeDirectionModal();
      });
    }

    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) closeDirectionModal();
    });
    draw();
    var first = card.querySelector('.dir-choice');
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

  function makeDirectionBadge(truckId) {
    var direction = directionForTruck(truckId);
    var text = shortDirectionText(direction);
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

  // Дорисовывает шапку с разбивкой, очищает клетки уехавших рейсов и
  // добавляет нижние группы. Работает и на живом листке, и на HTML для PNG.
  function decoratePaper(container, logs, activeLineIds, lookup) {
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
    if (!hasDirectionBreakdown(totals)) return;

    header.insertAdjacentHTML('beforeend', directionHeaderHtml(totals, materialLabel()));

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

    var sectionHtml = directionSectionHtml(totals, maxTrips, lookup);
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
  var pendingEditDestination = null;

  function editDestinationGroup() {
    if (typeof document === 'undefined') return null;
    return document.getElementById('editLogDestinationGroup');
  }

  function setEditDestinationMode(mode) {
    var group = editDestinationGroup();
    if (!group) return;
    group.querySelectorAll('[data-edit-dest]').forEach(function (button) {
      button.classList.toggle('active', button.dataset.editDest === mode);
    });
    var label = group.querySelector('#editLogDestinationLabel');
    if (label) label.hidden = mode !== 'object';
  }

  function injectEditDestinationField() {
    if (typeof document === 'undefined') return null;
    var body = document.querySelector('#editLogModal .modal-body');
    if (!body) return null;
    var group = body.querySelector('#editLogDestinationGroup');
    if (group) return group;
    group = document.createElement('div');
    group.className = 'form-group';
    group.id = 'editLogDestinationGroup';
    group.innerHTML = '<label>Куда поедет материал</label>'
      + '<div class="dir-choice-row">'
      + '<button type="button" class="dir-choice dir-choice-sm" data-edit-dest="default">Как все</button>'
      + '<button type="button" class="dir-choice dir-choice-sm" data-edit-dest="local">По месту</button>'
      + '<button type="button" class="dir-choice dir-choice-sm" data-edit-dest="object">Другой объект</button>'
      + '</div>'
      + '<input type="text" id="editLogDestinationLabel" class="form-control" maxlength="60" '
      + 'placeholder="Название объекта, например «Новгородский пр.»" hidden>';
    body.appendChild(group);
    group.addEventListener('click', function (event) {
      var button = event.target && event.target.closest ? event.target.closest('[data-edit-dest]') : null;
      if (!button) return;
      setEditDestinationMode(button.dataset.editDest);
    });
    return group;
  }

  function fillEditDestination(id) {
    var group = injectEditDestinationField();
    if (!group) return;
    var log = (stateRef().logs || []).find(function (item) { return item && item.id === id; });
    var dest = normalizeDestination(log && log.destination);
    var label = group.querySelector('#editLogDestinationLabel');
    if (label) label.value = dest.label || '';
    setEditDestinationMode(dest.mode);
  }

  function readEditDestination() {
    var group = editDestinationGroup();
    if (!group) return null;
    var active = group.querySelector('[data-edit-dest].active');
    var mode = active ? active.dataset.editDest : 'default';
    if (mode === 'object') {
      var label = group.querySelector('#editLogDestinationLabel');
      return { mode: 'object', label: String(label ? label.value : '').trim() };
    }
    return { mode: mode };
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
    if (!win || typeof win.html2pdf !== 'function') return false;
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
        var destination = null;
        try { destination = readEditDestination(); } catch (_) {}
        if (destination && destination.mode === 'object' && !destination.label) {
          notifyNotice('Введите название объекта');
          return Promise.resolve();
        }
        pendingEditDestination = destination;
        var done = Promise.resolve(originalSaveLogEdit.apply(this, arguments));
        return done.finally(function () { pendingEditDestination = null; });
      };
      wrappedSaveLogEdit.__directionWrapped = true;
      win.saveLogEdit = wrappedSaveLogEdit;
    }

    // Правка рейса уходит в nasReportAction('report.update', ...) — добавляем
    // destination, не переписывая саму функцию сохранения.
    if (typeof win.nasReportAction === 'function' && !win.nasReportAction.__directionWrapped) {
      var originalNasReportAction = win.nasReportAction;
      var wrappedNasReportAction = function (type, log, data) {
        if (type === 'report.update' && pendingEditDestination) {
          data = Object.assign({}, data, { destination: pendingEditDestination });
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
      '.truck-gear-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;min-width:28px;padding:0;flex:0 0 auto;border-radius:999px;border:1px solid var(--border);background:rgba(148,163,184,0.16);color:#cbd5e1;cursor:pointer;transition:background 0.15s ease,transform 0.15s ease;-webkit-tap-highlight-color:transparent}',
      '.truck-gear-btn:active{background:rgba(148,163,184,0.3);transform:scale(0.94)}',
      '.truck-gear-btn svg{width:16px;height:16px;display:block}',
      '.truck-gear-btn.dir-active{background:rgba(250,204,21,0.18);border-color:rgba(250,204,21,0.5);color:#fde047}',
      '.truck-mini-row{display:flex;align-items:center;gap:6px}',
      '.truck-direction{display:inline-block;font-size:10px;font-weight:700;line-height:1.5;padding:1px 7px;border-radius:999px;background:rgba(250,204,21,0.14);border:1px solid rgba(250,204,21,0.4);color:#fbbf24;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;align-self:flex-start}',
      '.log-direction{font-size:11px;font-weight:700;color:#fbbf24}',
      '.dir-overlay .dir-card{max-width:400px;max-height:calc(100vh - 32px);overflow-y:auto}',
      '.dir-section{margin-bottom:12px}',
      '.dir-section-title{font-size:12px;font-weight:700;color:var(--muted);margin-bottom:6px;text-transform:uppercase;letter-spacing:0.4px}',
      '.dir-choice{display:block;width:100%;min-height:46px;margin-bottom:6px;padding:10px 12px;border:1px solid var(--border);border-radius:10px;background:var(--card);color:var(--text);font-size:14px;font-weight:600;text-align:left;cursor:pointer;-webkit-tap-highlight-color:transparent}',
      '.dir-choice:active{background:rgba(148,163,184,0.18)}',
      '.dir-choice.active{background:rgba(34,197,94,0.18);border-color:var(--success);color:#dcfce7;box-shadow:0 0 0 1px var(--success) inset}',
      '.dir-choice-row{display:flex;gap:6px}',
      '.dir-choice-sm{flex:1 1 0;min-height:44px;padding:8px 6px;margin-bottom:0;text-align:center;font-size:13px}',
      '.dir-label-input{margin-top:8px}',
      '.dir-error{min-height:16px;font-size:12px;color:#fca5a5;margin:0 0 8px}',
      '.dir-actions{flex-wrap:wrap}',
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
    materialLabelFromConfig: materialLabelFromConfig,
    directionMatrixPlan: directionMatrixPlan,
    matrixCellSlots: matrixCellSlots,
    reportTruckOrder: reportTruckOrder,
    hasDirectionBreakdown: hasDirectionBreakdown,
    directionForTruck: directionForTruck,
    directionScopeForTruck: directionScopeForTruck,
    decoratePaper: decoratePaper,
    openDirectionModal: openDirectionModal,
    closeDirectionModal: closeDirectionModal,
    saveDirection: saveDirection,
    enqueueDirection: enqueueDirection,
    pngHookStats: pngHookStats,
    decoratePngSource: decoratePngSource
  };

  if (win) Object.assign(win, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;

  try {
    injectStyle();
    installWrappers();
  } catch (error) {
    try { console.warn('[direction] инициализация', error); } catch (_) {}
  }
})();
