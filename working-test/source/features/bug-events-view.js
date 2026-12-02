// Экран «Ход работы» в админке жалоб (договор docs/bug-report-20261201.md,
// раздел 8; решение владельца 02.12.2026).
//
// Одна лента вместо захода в OpenCode: что случилось с жалобой и когда —
// пришла, запустили работу, шаг агента, выпуск запрошен/ждёт/собирается/
// выпущено или не удалось. Свежие события сверху, время — ЧЧ:ММ.
//
// Данные берутся тем же запросом админки (GET /api/v1/bugs/events), поэтому
// права и заголовок авторизации здесь не дублируются: модуль получает готовую
// функцию запроса от bug-report-admin.js. Ошибки сети показываем тихо —
// надписью «нет связи», без всплывающих окон: лента не стоит перезагрузки.
(function (root) {
  'use strict';

  const LIMIT = 100;
  // «Выпуски» — всё, что относится к публикации; «ошибки» — только провалы.
  const RELEASE_KINDS = Object.freeze([
    'release_requested', 'release_waiting', 'release_building', 'released', 'release_failed',
    // «Нужно обновление» и «обновление готово» — тоже про выпуск (часть 3).
    'release_needed', 'release_ready'
  ]);
  const ERROR_KINDS = Object.freeze(['release_failed', 'failed']);
  const FILTERS = Object.freeze([
    { key: 'all', label: 'все' },
    { key: 'release', label: 'только выпуски' },
    { key: 'error', label: 'только ошибки' }
  ]);

  let state = { host: null, api: null, events: [], filter: 'all', status: 'idle' };

  function esc(value) {
    if (typeof escapeHtml === 'function') return escapeHtml(value);
    return String(value == null ? '' : value).replace(/[&<>"']/g, ch => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
    ));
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

  function kindOf(event) {
    return String(event && event.kind || '');
  }

  // Фильтр по kind, а не по заголовку: заголовки меняются, вид события — нет.
  function visibleEvents() {
    const events = Array.isArray(state.events) ? state.events : [];
    if (state.filter === 'release') return events.filter(event => RELEASE_KINDS.includes(kindOf(event)));
    if (state.filter === 'error') return events.filter(event => ERROR_KINDS.includes(kindOf(event)));
    return events;
  }

  function rowHtml(event) {
    const title = String(event && event.title || 'Событие');
    const detail = event && event.detail ? String(event.detail) : '';
    // Подпись вида события по-русски берётся из админки жалоб, если она
    // загружена: «нужно обновление» / «обновление готово» (часть 3).
    let kindLabel = '';
    try {
      const admin = root.SamosvalBugAdmin;
      if (admin && typeof admin.eventKindLabel === 'function') kindLabel = admin.eventKindLabel(kindOf(event));
    } catch (error) { kindLabel = ''; }
    return '<div class="bug-event">' +
      '<div class="bug-event__head">' +
      '<span class="bug-event__time">' + hhmm(timeOf(event && event.at)) + '</span>' +
      '<span class="bug-event__title">' + esc(title) + '</span>' +
      (kindLabel ? '<span class="bug-event__kind">' + esc(kindLabel) + '</span>' : '') +
      '</div>' +
      (detail ? '<div class="bug-event__detail">' + esc(detail) + '</div>' : '') +
      '</div>';
  }

  function filtersHtml() {
    const chip = filter => '<button type="button" class="bug-admin-count' +
      (state.filter === filter.key ? ' is-active' : '') +
      '" data-bug-events-filter="' + esc(filter.key) + '">' + esc(filter.label) + '</button>';
    return '<div class="bug-admin-counts bug-events-filters">' + FILTERS.map(chip).join('') + '</div>';
  }

  function bodyHtml() {
    if (state.status === 'error') {
      return '<div class="bug-admin-note">нет связи</div>' +
        '<button type="button" class="btn btn-secondary btn-small" data-bug-events-retry="1">Повторить</button>';
    }
    if (state.status === 'loading' && !state.events.length) {
      return '<div class="bug-admin-note">Загружаю ленту…</div>';
    }
    const events = visibleEvents();
    if (!events.length) {
      return '<div class="bug-admin-note">Пока событий нет</div>';
    }
    return '<div class="bug-events-list">' + events.map(rowHtml).join('') + '</div>';
  }

  function paint() {
    const host = state.host;
    if (!host) return;
    host.innerHTML = '<div class="bug-events">' +
      '<div class="bug-admin-bar">' +
      '<button type="button" class="btn btn-secondary btn-small" data-bug-events-back="1">Назад</button>' +
      '<b>Ход работы</b>' +
      '</div>' +
      filtersHtml() +
      bodyHtml() +
      '</div>';
  }

  async function load() {
    const request = state.api && state.api.request;
    if (typeof request !== 'function') { state.status = 'error'; paint(); return; }
    state.status = 'loading';
    paint();
    try {
      const payload = await request('GET', '/api/v1/bugs/events?limit=' + LIMIT);
      const events = Array.isArray(payload && payload.events) ? payload.events : [];
      // Сервер уже отдаёт свежие сверху; сортируем сами, чтобы порядок не
      // зависел от версии сервера.
      state.events = events.slice().sort((a, b) => timeOf(b && b.at) - timeOf(a && a.at));
      state.status = 'ok';
    } catch (error) {
      state.events = [];
      state.status = 'error';
    }
    paint();
  }

  function bind(host) {
    host.onclick = event => {
      const target = event && event.target;
      if (!target || typeof target.closest !== 'function') return;
      const filterButton = target.closest('[data-bug-events-filter]');
      if (filterButton) { state.filter = filterButton.dataset.bugEventsFilter || 'all'; paint(); return; }
      if (target.closest('[data-bug-events-retry]')) { void load(); return; }
      if (target.closest('[data-bug-events-back]')) {
        const back = state.api && state.api.back;
        if (typeof back === 'function') back();
      }
    };
  }

  function mount(container, api) {
    if (!container) return;
    state = { host: container, api: api || null, events: [], filter: 'all', status: 'idle' };
    bind(container);
    paint();
    void load();
  }

  root.SamosvalBugEvents = Object.freeze({ mount: mount });
})(typeof window !== 'undefined' ? window : globalThis);
