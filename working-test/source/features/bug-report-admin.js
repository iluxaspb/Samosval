// Админский раздел «🐞 Жалобы» (договор docs/bug-report-20261201.md, раздел 8).
//
// Читает GET /api/v1/bugs, показывает состояние службы проверки, счётчики,
// сами жалобы с шагами проверки и вердиктом, статистику и два рейтинга.
// Действия администратора уходят одной операцией POST /api/v1/bugs/operations;
// id операции создаётся один раз на нажатие, поэтому повтор не начисляет
// монеты дважды.
//
// Обновление раз в 15 секунд идёт ТОЛЬКО пока раздел открыт: чужой экран не
// должен тянуть список жалоб в фоне.
(function (root) {
  'use strict';

  const REFRESH_MS = 15000;
  const BADGE_MS = 60000;
  // Ставки монет по категориям (решение владельца 02.12.2026): критическая
  // ошибка — всегда 50, баг — 2…20 по ценности, предложение — до 10 и только
  // когда его зачли. Те же числа, что в server/src/bug-rules.mjs.
  const CATEGORY_COINS = Object.freeze({
    critical: Object.freeze({ 0: 50, 1: 50, 2: 50, 3: 50, 4: 50, 5: 50 }),
    bug: Object.freeze({ 0: 0, 1: 2, 2: 5, 3: 10, 4: 15, 5: 20 }),
    suggestion: Object.freeze({ 0: 0, 1: 2, 2: 4, 3: 6, 4: 8, 5: 10 })
  });
  const CATEGORY_LABELS = Object.freeze({
    bug: 'баг', suggestion: 'предложение', critical: 'критическая ошибка', none: 'не определена'
  });
  const CATEGORY_ORDER = Object.freeze(['bug', 'suggestion', 'critical', 'none']);
  const STATUS_LABELS = Object.freeze({
    new: 'новая', checking: 'проверяется', checked: 'проверена',
    fixed: 'исправлена', rejected: 'не баг', duplicate: 'дубль'
  });
  const STATUS_ORDER = Object.freeze(['new', 'checking', 'checked', 'fixed', 'rejected', 'duplicate']);
  const VERDICT_LABELS = Object.freeze({
    confirmed: 'подтверждается', likely: 'скорее да', unclear: 'непонятно', not_reproduced: 'не повторилось'
  });
  const SEVERITY_LABELS = Object.freeze({ low: 'низкая', medium: 'средняя', high: 'высокая' });

  let timer = null;
  let badgeTimer = null;
  let loading = false;
  let badgeLoading = false;
  let filter = 'all';
  let categoryFilter = 'all';
  let data = { worker: null, counts: {}, categories: {}, reports: [], stats: null };
  const expanded = new Set();
  // Открытая форма действия: зачесть / не баг / дубль / ценность.
  let editor = { reportId: '', kind: '', value: 3 };

  // ===================== помощники =====================

  function esc(value) {
    if (typeof escapeHtml === 'function') return escapeHtml(value);
    return String(value == null ? '' : value).replace(/[&<>"']/g, ch => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
    ));
  }

  function toast(text) {
    if (typeof showToastEl === 'function') { try { showToastEl(text, false); return; } catch (error) { /* нет панели */ } }
  }

  function fail(text) {
    if (typeof showError === 'function') { try { showError(text); return; } catch (error) { /* нет панели */ } }
    if (typeof showToastEl === 'function') { try { showToastEl(text, true); } catch (error) { /* нет панели */ } }
  }

  function isAdmin() {
    try { return typeof canAdmin === 'function' && canAdmin(); } catch (error) { return false; }
  }

  function timeOf(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    const ms = Date.parse(String(value || ''));
    return Number.isFinite(ms) ? ms : 0;
  }

  function hhmm(ms) {
    const date = new Date(Number(ms) || 0);
    return String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
  }

  function dateTime(ms) {
    if (!ms) return '—';
    const date = new Date(ms);
    const day = String(date.getDate()).padStart(2, '0');
    const month = String(date.getMonth() + 1).padStart(2, '0');
    return day + '.' + month + ' ' + hhmm(ms);
  }

  function reportIdOf(report) {
    return String(report && (report.reportId || report.report_id) || '');
  }

  function reportNumber(report) {
    const number = Number(report && report.number);
    return number > 0 ? '№' + number : '';
  }

  function newOperationId() {
    const cryptoApi = root.crypto;
    if (cryptoApi && typeof cryptoApi.randomUUID === 'function') return 'bugop_' + cryptoApi.randomUUID().replace(/-/g, '');
    const bytes = new Uint8Array(16);
    if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') cryptoApi.getRandomValues(bytes);
    else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
    let hex = '';
    for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
    return 'bugop_' + hex;
  }

  // ===================== запросы =====================

  async function api(method, path, body) {
    const base = (typeof nasApiBase === 'function' ? String(nasApiBase() || '') : '').replace(/\/+$/, '');
    if (!base) throw Object.assign(Error('Не настроен адрес сервера'), { code: 'no-api-base' });
    const user = typeof wtAuthUser === 'function' ? wtAuthUser() : null;
    if (!user || typeof user.getIdToken !== 'function') throw Object.assign(Error('Нужен вход в приложение'), { code: 'no-session' });
    const token = await user.getIdToken();
    const headers = { Authorization: 'Bearer ' + token };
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

  // ===================== данные =====================

  async function load() {
    if (loading || !isAdmin()) return;
    loading = true;
    try {
      const payload = await api('GET', '/api/v1/bugs?status=' + encodeURIComponent(filter) +
        '&category=' + encodeURIComponent(categoryFilter) + '&limit=100');
      data = {
        worker: payload.worker || null,
        counts: payload.counts || {},
        categories: payload.categories || {},
        reports: Array.isArray(payload.reports) ? payload.reports : [],
        stats: payload.stats || null
      };
      paint();
      paintBadge();
    } catch (error) {
      paintFailure(error);
    } finally {
      loading = false;
    }
  }

  // Значок «Админ»: красная точка, когда есть непроверенные жалобы. Заявки на
  // вход считает 04-subscriptions.js, поэтому оба числа складываем, а не
  // перетираем чужой значок.
  function paintBadge() {
    const badge = document.getElementById('navAdminBadge');
    if (!badge) return;
    let pending = 0;
    try { if (typeof pendingRegistrationRequests === 'function') pending = pendingRegistrationRequests().length; } catch (error) { pending = 0; }
    const fresh = Number(data.counts && data.counts.new) || 0;
    const total = fresh + pending;
    badge.style.display = total ? 'block' : 'none';
    badge.textContent = total ? String(total) : '';
  }

  async function refreshBadge() {
    if (!isAdmin() || badgeLoading) return;
    badgeLoading = true;
    try {
      const payload = await api('GET', '/api/v1/bugs?status=all&limit=1');
      if (payload && payload.counts) data.counts = payload.counts;
      paintBadge();
    } catch (error) {
      /* значок не критичен: молчим, иначе каждый опрос сыпал бы ошибку */
    } finally {
      badgeLoading = false;
    }
  }

  // ===================== отрисовка =====================

  function workerLine(worker) {
    if (!worker || typeof worker !== 'object') return { text: 'Служба проверки: нет данных', down: true };
    const last = timeOf(worker.lastRunAt);
    if (worker.alive === true) {
      return { text: 'Проверка работает · последний запуск ' + (last ? hhmm(last) : '—'), down: false };
    }
    const minutes = last ? Math.max(0, Math.round((Date.now() - last) / 60000)) : null;
    return {
      text: minutes === null ? 'Проверка остановлена' : 'Проверка остановлена ' + minutes + ' мин назад',
      down: true
    };
  }

  function countsHtml(counts) {
    const total = STATUS_ORDER.reduce((sum, key) => sum + (Number(counts[key]) || 0), 0);
    const chip = (key, label, value) => '<button type="button" class="bug-admin-count' + (filter === key ? ' is-active' : '') +
      '" data-bug-filter="' + esc(key) + '">' + esc(label) + ' · ' + (Number(value) || 0) + '</button>';
    return '<div class="bug-admin-counts">' + chip('all', 'Все', total) +
      STATUS_ORDER.map(key => chip(key, STATUS_LABELS[key], counts[key])).join('') + '</div>';
  }

  // Второй ряд кнопок — категории (решение владельца 02.12.2026). Категорию
  // ставит служба проверки, человек её только фильтрует: «покажи все баги».
  function categoriesHtml(categories) {
    const counts = categories && typeof categories === 'object' ? categories : {};
    const total = CATEGORY_ORDER.reduce((sum, key) => sum + (Number(counts[key]) || 0), 0);
    const chip = (key, label, value) => '<button type="button" class="bug-admin-count bug-admin-cat' +
      (key === 'all' ? '' : ' is-' + key) + (categoryFilter === key ? ' is-active' : '') +
      '" data-bug-category="' + esc(key) + '">' + esc(label) + ' · ' + (Number(value) || 0) + '</button>';
    return '<div class="bug-admin-counts bug-admin-categories">' + chip('all', 'Все', total) +
      CATEGORY_ORDER.map(key => chip(key, CATEGORY_LABELS[key], counts[key])).join('') + '</div>';
  }

  function techHtml(report) {
    const tech = report.tech && typeof report.tech === 'object' ? report.tech : {};
    const version = report.version || tech.version || '—';
    const build = report.build || tech.build || '—';
    const screen = report.screen || tech.screen || '—';
    const role = report.author_role || tech.role || '—';
    const lines = [];
    const list = Array.isArray(tech.console) ? tech.console.slice(-3) : [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      lines.push('· ' + String(item.t || '') + ' ' + String(item.s || '') + ': ' + String(item.x || '').slice(0, 200));
    }
    return 'Версия ' + esc(version) + ' · сборка ' + esc(build) + ' · экран ' + esc(screen) + ' · роль ' + esc(role) +
      (lines.length ? '\n' + esc(lines.join('\n')) : '');
  }

  function stepsHtml(report) {
    const steps = Array.isArray(report.steps) ? report.steps : [];
    if (!steps.length) return '';
    const rows = steps.map(step => {
      if (!step || typeof step !== 'object') return '';
      const mark = step.ok === false ? '✕' : step.ok === true ? '✔' : '•';
      const bad = step.ok === false ? ' class="is-bad"' : '';
      return '<li' + bad + '>' + mark + ' ' + esc(step.stage || '') + ' — ' + esc(step.detail || '') + '</li>';
    }).join('');
    return '<ul class="bug-admin-steps">' + rows + '</ul>';
  }

  function verdictHtml(report) {
    const verdict = report.diagnosis && typeof report.diagnosis === 'object' ? report.diagnosis : null;
    if (!verdict) return '';
    const parts = [];
    if (verdict.verdict) parts.push('Вердикт: ' + (VERDICT_LABELS[verdict.verdict] || String(verdict.verdict)));
    if (verdict.severity) parts.push('важность ' + (SEVERITY_LABELS[verdict.severity] || String(verdict.severity)));
    if (Number.isFinite(Number(verdict.value))) parts.push('ценность ' + Number(verdict.value));
    let text = parts.join(' · ');
    if (verdict.cause) text += '\nПричина: ' + String(verdict.cause);
    if (verdict.next_step) text += '\nСледующий шаг: ' + String(verdict.next_step);
    return '<div class="bug-admin-verdict">' + esc(text) + '</div>';
  }

  function valueHtml(report) {
    const value = Number(report.value_score);
    return '<div class="bug-admin-meta">Ценность: ' + (Number.isFinite(value) ? value : '—') +
      ' · монет: ' + (Number(report.reward_coins) || 0) + '</div>';
  }

  function editorHtml(id, kind, category) {
    const isValue = kind === 'fix' || kind === 'rescore';
    // Ставка монет зависит от категории жалобы: админ видит, сколько получит
    // автор, ещё до нажатия «Зачесть».
    const coins = CATEGORY_COINS[category] || CATEGORY_COINS.bug;
    const valueButtons = isValue
      ? '<div class="bug-admin-values">' + [0, 1, 2, 3, 4, 5].map(score =>
        '<button type="button" class="' + (editor.value === score ? 'is-active' : '') + '" data-bug-value="' + score + '">' +
        score + ' · ' + coins[score] + ' 🪙</button>').join('') + '</div>'
      : '';
    let fieldHtml = '';
    let runLabel = 'Зачесть';
    if (kind === 'fix') {
      fieldHtml = '<input type="text" class="form-control" data-bug-field="fixVersion" placeholder="Версия исправления (необязательно)" maxlength="40">';
    } else if (kind === 'rescore') {
      runLabel = 'Сохранить ценность';
    } else if (kind === 'reject') {
      runLabel = 'Не баг';
      fieldHtml = '<input type="text" class="form-control" data-bug-field="reason" placeholder="Почему это не ошибка" maxlength="1000">';
    } else if (kind === 'duplicate') {
      runLabel = 'Дубль';
      fieldHtml = '<input type="text" class="form-control" data-bug-field="duplicateOf" placeholder="Номер жалобы-дубля, например №12" maxlength="80">';
    }
    return '<div class="bug-admin-editor">' + valueButtons + fieldHtml +
      '<div class="bug-admin-actions">' +
      '<button type="button" class="btn btn-quick btn-small" data-bug-run="' + esc(kind) + '" data-bug-id="' + esc(id) + '">' + esc(runLabel) + '</button>' +
      '<button type="button" class="btn btn-secondary btn-small" data-bug-edit-cancel="1">Отмена</button>' +
      '</div></div>';
  }

  function actionsHtml(report, id) {
    const status = String(report.status || 'new');
    const parts = [];
    if (status !== 'fixed') parts.push('<button type="button" class="btn btn-quick btn-small" data-bug-action="fix" data-bug-id="' + esc(id) + '">Зачесть</button>');
    if (status !== 'rejected') parts.push('<button type="button" class="btn btn-secondary btn-small" data-bug-action="reject" data-bug-id="' + esc(id) + '">Не баг</button>');
    if (status !== 'duplicate') parts.push('<button type="button" class="btn btn-secondary btn-small" data-bug-action="duplicate" data-bug-id="' + esc(id) + '">Дубль</button>');
    parts.push('<button type="button" class="btn btn-secondary btn-small" data-bug-action="rescore" data-bug-id="' + esc(id) + '">Ценность</button>');
    let html = '<div class="bug-admin-actions">' + parts.join('') + '</div>';
    if (editor.reportId === id && editor.kind) html += editorHtml(id, editor.kind, report.category);
    return html;
  }

  function itemHtml(report) {
    const id = reportIdOf(report);
    const status = String(report.status || 'new');
    const isOpen = expanded.has(id);
    const number = reportNumber(report);
    const message = String(report.message || '');
    const short = message.length > 90 ? message.slice(0, 90) + '…' : message;
    const head =
      '<button type="button" class="bug-admin-item__head" data-bug-toggle="' + esc(id) + '" aria-expanded="' + (isOpen ? 'true' : 'false') + '">' +
      (number ? '<span class="bug-admin-item__num">' + esc(number) + '</span>' : '') +
      // Сбой приложения (кнопка «Отправить разработчику») помечаем ⚠️, чтобы
      // не путать с жалобами людей (договор п. 1.1).
      (report.kind === 'error' ? '<span class="bug-admin-kind" title="сбой приложения">⚠️ сбой приложения</span>' : '') +
      (CATEGORY_LABELS[report.category] ? '<span class="bug-admin-category is-' + esc(report.category) + '">' +
        esc(CATEGORY_LABELS[report.category]) + '</span>' : '') +
      '<span class="bug-admin-status is-' + esc(status) + '">' + esc(STATUS_LABELS[status] || status) + '</span>' +
      '<span class="bug-admin-meta">' + esc(dateTime(timeOf(report.created_at || report.createdAt))) + '</span>' +
      '<span class="bug-admin-item__text">' + esc(short) + '</span>' +
      '</button>';
    if (!isOpen) return '<div class="bug-admin-item">' + head + '</div>';
    const author = String(report.author_name || '—') + (report.author_role ? ' (' + report.author_role + ')' : '');
    const referrer = report.referrer_name ? ' · привёл: ' + report.referrer_name : '';
    const body =
      '<div class="bug-admin-item__body">' +
      '<div class="bug-admin-meta">Автор: ' + esc(author) + esc(referrer) + '</div>' +
      '<div class="bug-admin-text">' + esc(message) + '</div>' +
      (report.expected ? '<div class="bug-admin-text"><b>Ожидал:</b> ' + esc(report.expected) + '</div>' : '') +
      '<div class="bug-admin-tech">' + techHtml(report) + '</div>' +
      stepsHtml(report) +
      verdictHtml(report) +
      valueHtml(report) +
      (report.fix_version ? '<div class="bug-admin-meta">Исправлено в ' + esc(report.fix_version) + (report.fixer_name ? ' · ' + esc(report.fixer_name) : '') + '</div>' : '') +
      (report.duplicate_of ? '<div class="bug-admin-meta">Дубль: ' + esc(report.duplicate_of) + '</div>' : '') +
      actionsHtml(report, id) +
      '</div>';
    return '<div class="bug-admin-item">' + head + body + '</div>';
  }

  function statTile(label, value) {
    return '<div class="bug-admin-stat">' + esc(label) + '<b>' + (Number(value) || 0) + '</b></div>';
  }

  function ratingHtml(title, rows, kind) {
    const list = Array.isArray(rows) ? rows : [];
    if (!list.length) return '<div class="bug-admin-note">' + esc(title) + ': пока пусто.</div>';
    const head = kind === 'fixers'
      ? '<tr><th>Кто исправил</th><th>Исправил</th><th>Часов</th></tr>'
      : '<tr><th>Кто нашёл</th><th>Жалоб</th><th>Подтв.</th><th>Испр.</th><th>Монет</th></tr>';
    const body = list.map(row => {
      if (!row || typeof row !== 'object') return '';
      const name = esc(row.name || row.uid || '—');
      if (kind === 'fixers') {
        const hours = Number(row.avgHours);
        return '<tr><td>' + name + '</td><td>' + (Number(row.fixed) || 0) + '</td><td>' +
          (Number.isFinite(hours) ? Math.round(hours * 10) / 10 : '—') + '</td></tr>';
      }
      return '<tr><td>' + name + '</td><td>' + (Number(row.reports) || 0) + '</td><td>' + (Number(row.confirmed) || 0) +
        '</td><td>' + (Number(row.fixed) || 0) + '</td><td>' + (Number(row.coins) || 0) + '</td></tr>';
    }).join('');
    return '<div class="bug-admin-note">' + esc(title) + '</div><table class="bug-admin-rating">' +
      '<thead>' + head + '</thead><tbody>' + body + '</tbody></table>';
  }

  function statsHtml(stats) {
    if (!stats || typeof stats !== 'object') return '';
    return '<div class="bug-admin-stats">' +
      statTile('Всего', stats.total) + statTile('Подтверждено', stats.confirmed) +
      statTile('Исправлено', stats.fixed) + statTile('Монет начислено', stats.coins) +
      '</div>' +
      ratingHtml('Кто нашёл', stats.authors, 'authors') +
      ratingHtml('Кто исправил', stats.fixers, 'fixers');
  }

  function paint() {
    const host = document.getElementById('bugAdminRoot');
    if (!host) return;
    const worker = workerLine(data.worker);
    const reports = Array.isArray(data.reports) ? data.reports : [];
    host.innerHTML = '<div class="bug-admin">' +
      '<div class="bug-admin-worker' + (worker.down ? ' is-down' : '') + '">' + esc(worker.text) + '</div>' +
      countsHtml(data.counts || {}) +
      categoriesHtml(data.categories || {}) +
      (reports.length ? reports.map(itemHtml).join('') : '<div class="bug-admin-note">Жалоб нет.</div>') +
      statsHtml(data.stats) +
      '</div>';
    bind(host);
  }

  function paintFailure(error) {
    const host = document.getElementById('bugAdminRoot');
    if (!host) return;
    const text = error && error.code === 'forbidden'
      ? 'Жалобы видит только администратор'
      : 'Список жалоб не загрузился: ' + (error && error.message ? error.message : 'ошибка');
    host.innerHTML = '<div class="bug-admin"><div class="bug-admin-worker is-down">' + esc(text) + '</div>' +
      '<button type="button" class="btn btn-secondary btn-small" data-bug-reload="1">Повторить</button></div>';
    const retry = host.querySelector('[data-bug-reload]');
    if (retry) retry.onclick = () => { void load(); };
  }

  // ===================== действия =====================

  function fieldValue(name) {
    const host = document.getElementById('bugAdminRoot');
    if (!host || typeof host.querySelector !== 'function') return '';
    const node = host.querySelector('[data-bug-field="' + name + '"]');
    return node && typeof node.value === 'string' ? node.value.trim() : '';
  }

  async function runEditor(kind, id) {
    if (!id) return;
    if (kind === 'fix' || kind === 'rescore') {
      const payload = { reportId: id, valueScore: Number(editor.value) || 0 };
      if (kind === 'fix') payload.fixVersion = fieldValue('fixVersion');
      await operation(kind === 'fix' ? 'bug.fix' : 'bug.rescore', payload);
      return;
    }
    if (kind === 'reject') {
      const reason = fieldValue('reason');
      if (!reason) { fail('Укажите причину'); return; }
      await operation('bug.reject', { reportId: id, reason: reason });
      return;
    }
    if (kind === 'duplicate') {
      const duplicateOf = fieldValue('duplicateOf');
      if (!duplicateOf) { fail('Укажите номер жалобы-дубля'); return; }
      await operation('bug.duplicate', { reportId: id, duplicateOf: duplicateOf });
    }
  }

  async function operation(type, payload) {
    try {
      await api('POST', '/api/v1/bugs/operations', Object.assign({ id: newOperationId(), type: type }, payload));
      editor = { reportId: '', kind: '', value: 3 };
      toast('Жалоба обновлена');
      await load();
    } catch (error) {
      fail('Не сохранено: ' + (error && error.message ? error.message : 'ошибка'));
    }
  }

  function onAction(kind, id) {
    if (!id) return;
    if (editor.reportId === id && editor.kind === kind) {
      editor = { reportId: '', kind: '', value: 3 };
      paint();
      return;
    }
    const report = (data.reports || []).find(item => reportIdOf(item) === id);
    const current = Number(report && report.value_score);
    editor = { reportId: id, kind: kind, value: Number.isFinite(current) && current >= 0 ? current : 3 };
    paint();
  }

  function bind(host) {
    host.onclick = event => {
      const target = event && event.target;
      if (!target || typeof target.closest !== 'function') return;
      const toggle = target.closest('[data-bug-toggle]');
      if (toggle) {
        const id = toggle.dataset.bugToggle;
        if (expanded.has(id)) expanded.delete(id); else expanded.add(id);
        paint();
        return;
      }
      const filterButton = target.closest('[data-bug-filter]');
      if (filterButton) { filter = filterButton.dataset.bugFilter || 'all'; void load(); return; }
      const categoryButton = target.closest('[data-bug-category]');
      if (categoryButton) { categoryFilter = categoryButton.dataset.bugCategory || 'all'; void load(); return; }
      const valueButton = target.closest('[data-bug-value]');
      if (valueButton) { editor.value = Number(valueButton.dataset.bugValue) || 0; paint(); return; }
      const run = target.closest('[data-bug-run]');
      if (run) { void runEditor(run.dataset.bugRun, run.dataset.bugId); return; }
      if (target.closest('[data-bug-edit-cancel]')) { editor = { reportId: '', kind: '', value: 3 }; paint(); return; }
      const action = target.closest('[data-bug-action]');
      if (action) { onAction(action.dataset.bugAction, action.dataset.bugId); return; }
    };
  }

  // ===================== обновление и значок =====================

  function sectionOpen() {
    const admin = document.getElementById('tab-admin');
    const section = document.getElementById('admin-sub-bugs');
    if (!admin || !section) return false;
    if (document.hidden) return false;
    return admin.classList.contains('active') && section.classList.contains('active');
  }

  function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }

  function stopBadge() {
    if (!badgeTimer) return;
    clearInterval(badgeTimer);
    badgeTimer = null;
  }

  function sync() {
    if (!sectionOpen()) { stop(); return; }
    if (timer) return;
    void load();
    timer = setInterval(() => {
      if (!sectionOpen()) { stop(); return; }
      void load();
    }, REFRESH_MS);
  }

  function startBadge() {
    if (badgeTimer) return;
    void refreshBadge();
    badgeTimer = setInterval(() => {
      if (document.hidden || !isAdmin()) { stopBadge(); return; }
      void refreshBadge();
    }, BADGE_MS);
  }

  function start() {
    if (typeof document === 'undefined') return;
    if (!document.getElementById('bugAdminRoot')) return;
    if (typeof MutationObserver === 'function') {
      const observer = new MutationObserver(sync);
      const admin = document.getElementById('tab-admin');
      const section = document.getElementById('admin-sub-bugs');
      if (admin) observer.observe(admin, { attributes: true, attributeFilter: ['class'] });
      if (section) observer.observe(section, { attributes: true, attributeFilter: ['class'] });
    }
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { stop(); stopBadge(); return; }
      sync();
      if (isAdmin()) startBadge();
    });
    // Права приходят после разметки: значок и опрос включаем, когда появился
    // администратор, и гасим при выходе (updateNavUI зовётся на смене сеанса).
    const previous = root.updateNavUI;
    if (typeof previous === 'function' && !previous.__bugAdminWrapped) {
      const wrapped = function () {
        const out = previous.apply(this, arguments);
        try {
          if (isAdmin()) startBadge();
          else { stop(); stopBadge(); }
        } catch (error) { /* значок не критичен */ }
        return out;
      };
      wrapped.__bugAdminWrapped = true;
      root.updateNavUI = wrapped;
    }
    sync();
    if (isAdmin()) startBadge();
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
    else start();
  }

  root.renderBugAdmin = function () { void load(); };
  root.SamosvalBugAdmin = Object.freeze({
    refresh: load,
    stop: function () { stop(); stopBadge(); },
    sectionOpen: sectionOpen,
    newOperationId: newOperationId
  });
})(typeof window !== 'undefined' ? window : globalThis);
