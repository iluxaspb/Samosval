// Админский раздел «🐞 Жалобы» (договор docs/bug-report-20261201.md, раздел 8).
//
// Читает GET /api/v1/bugs, показывает состояние службы проверки, счётчики,
// сами жалобы с шагами проверки и вердиктом, статистику и два рейтинга.
// Действия администратора уходят одной операцией POST /api/v1/bugs/operations;
// id операции создаётся один раз на нажатие, поэтому повтор не начисляет
// монеты дважды.
//
// Обновление раз в 5 секунд идёт ТОЛЬКО пока раздел открыт: чужой экран не
// должен тянуть список жалоб в фоне. Скрытая вкладка молчит, возврат на неё
// грузит сразу (решение владельца 02.12.2026: список должен быть свежим).
(function (root) {
  'use strict';

  const REFRESH_MS = 5000;
  const BADGE_MS = 60000;
  // Монет за жалобы больше нет (решение владельца 02.12.2026): жалоба — это
  // работа, а не игра. Ценность остаётся оценкой важности и ничего не начисляет.
  const CATEGORY_LABELS = Object.freeze({
    bug: 'баг', suggestion: 'предложение', critical: 'критическая ошибка', none: 'не определена'
  });
  const CATEGORY_ORDER = Object.freeze(['bug', 'suggestion', 'critical', 'none']);
  // Путь жалобы (решение владельца 02.12.2026): проверка → разбор → работа в
  // OpenCode → решение владельца → выпуск. Архив — отдельная ветка.
  const STATUS_LABELS = Object.freeze({
    new: 'новая', mulling: 'обдумывается', checking: 'проверяется', checked: 'проверена',
    analysis: 'на анализе', working: 'в работе', ready: 'ждёт решения',
    released: 'выпущена', archived: 'в архиве',
    fixed: 'в архиве', rejected: 'в архиве', duplicate: 'в архиве'
  });
  const STATUS_ORDER = Object.freeze(['new', 'mulling', 'checking', 'checked', 'analysis', 'working', 'ready', 'released']);
  // Что можно нажать на каждой стадии. Те же переходы проверяет сервер
  // (server/src/bug-store.mjs): админка только не показывает лишних кнопок.
  const ACTIONS = Object.freeze({
    analyze: 'На анализ', launch: 'Запустить', release: 'Выпустить', rework: 'Доработать',
    done: '✓ Сделано', comment: '💬 Изменить', reject: 'Отклонить',
    // Решение владельца 02.12.2026: одна понятная кнопка вместо «Отклонить».
    // Отменяет жалобу и убирает её в архив с любой стадии.
    cancel: '✕ Отменить жалобу', duplicate: 'Дубль',
    restore: 'Вернуть', rescore: 'Ценность'
  });
  const VERDICT_LABELS = Object.freeze({
    confirmed: 'подтверждается', likely: 'скорее да', unclear: 'непонятно', not_reproduced: 'не повторилось'
  });
  const SEVERITY_LABELS = Object.freeze({ low: 'низкая', medium: 'средняя', high: 'высокая' });
  // Итерации пачечной обработки (план 2026-12-02, задача 3): владелец видит,
  // что склеилось в задачу и на каком шаге итерация. Подписи — по-русски,
  // машинные коды остаются в данных.
  const BATCH_STATUS_LABELS = Object.freeze({
    cut: 'окно отмены', running: 'в работе', integrating: 'сливается', done: 'готово', cancelled: 'отменена'
  });
  const BATCH_TASK_LABELS = Object.freeze({
    running: 'агент работает', queued: 'в очереди', waiting: 'ждёт', done: 'готово', failed: 'сбой'
  });
  // Виды событий ленты «Ход работы» по-русски (задача 2026-12-02, часть 3):
  // разбор подтвердил ошибку — «нужно обновление»; итерация влита — «обновление
  // готово». Машинные коды остаются в данных, подпись видит владелец.
  const EVENT_KIND_LABELS = Object.freeze({
    release_needed: 'нужно обновление',
    release_ready: 'обновление готово'
  });
  function eventKindLabel(kind) {
    return EVENT_KIND_LABELS[String(kind || '')] || '';
  }

  let timer = null;
  let badgeTimer = null;
  let loading = false;
  let badgeLoading = false;
  let filter = 'all';
  let categoryFilter = 'all';
  // Какой экран раздела открыт: список жалоб или лента «Ход работы».
  // Пока открыта лента, опрос списка её не перерисовывает.
  let view = 'dashboard';
  // Тихая пометка «нет связи»: сеть пропала — список остаётся на экране,
  // чтобы владелец читал то, что уже загружено, а не пустой экран.
  let offline = false;
  let data = { worker: null, counts: {}, categories: {}, reports: [], stats: null, batches: [], pending: [] };
  // План на будущее (план 2026-12-02, задача 8): один растущий список пожеланий.
  // Читается тем же разделом, но живёт отдельной карточкой: в списке жалоб
  // пожеланий нет вовсе (kind='plan').
  let plan = { counts: {}, items: [] };
  const expanded = new Set();
  // Раскрытые пункты плана и свёрнутый хвост «сделано и убрано».
  const planOpen = new Set();
  let planDoneOpen = false;
  let planLoading = false;
  // Откуда открыта лента «Ход работы»: из плана или из списка жалоб.
  let eventsFrom = 'list';
  // Раскрытие итераций: последняя (первая в списке) открыта сразу, остальные
  // свёрнуты. Здесь только то, что владелец переключил руками.
  const batchOpen = new Map();
  // У какой итерации открыт выбор «срочной» жалобы: одна форма на ленту,
  // иначе на телефоне откроется несколько списков сразу.
  let batchAddFor = '';
  // Открытая форма действия: зачесть / не баг / дубль / ценность.
  let editor = { reportId: '', kind: '', value: 3 };

  // ===================== помощники =====================

  const DASH_STATUS_GROUPS = Object.freeze({
    action: ['ready'],
    queue: ['new', 'mulling', 'checking', 'checked'],
    working: ['analysis', 'working'],
    done: ['released']
  });

  function dashboardSplit(reports) {
    const result = { action: [], queue: [], working: [], done: [], other: [] };
    for (const report of Array.isArray(reports) ? reports : []) {
      const status = String(report && report.status || '');
      if (['archived', 'fixed', 'rejected', 'duplicate'].includes(status) || report.archived_at) continue;
      let matched = false;
      for (const [group, statuses] of Object.entries(DASH_STATUS_GROUPS)) {
        if (statuses.includes(status)) { result[group].push(report); matched = true; break; }
      }
      if (!matched && status) result.other.push(report);
    }
    return result;
  }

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

  // Группа похожих жалоб (задача 6 плана склейки). Сервер отдаёт состав в
  // поле group: одна карточка вместо трёх, один общий вердикт, действия на всю
  // группу. Жалоба без поля group — обычная карточка, как раньше.
  function groupOf(report) {
    const group = report && report.group;
    if (!group || typeof group !== 'object') return null;
    const id = String(group.group_id || '');
    if (!id) return null;
    const members = (Array.isArray(group.members) ? group.members : [])
      .filter(member => member && typeof member === 'object' && Number(member.number) > 0)
      .map(member => ({
        number: Number(member.number),
        author: String(member.author_name || ''),
        message: String(member.message || ''),
        expected: String(member.expected || ''),
        // Стадия участника нужна кнопкам: сервер меняет статус всей группе.
        status: String(member.status || 'new'),
        // Комментарии владельца у каждого участника свои (миграция 047).
        notes: Array.isArray(member.notes) ? member.notes : [],
        duplicate: Number(member.duplicate_of_number) > 0 ? Number(member.duplicate_of_number) : 0
      }))
      .sort((a, b) => a.number - b.number);
    // Группа из одной жалобы — это уже не группа: карточка выглядит как раньше.
    if (members.length < 2) return null;
    return {
      id: id,
      status: String(group.status || ''),
      lead: Number(group.lead_number) || members[0].number,
      members: members,
      verdict: group.verdict && typeof group.verdict === 'object' ? group.verdict : null
    };
  }

  function memberOf(group, number) {
    return group.members.find(member => member.number === Number(number)) || null;
  }

  function reportsWord(count) {
    const tens = count % 100;
    const ones = count % 10;
    if (tens >= 11 && tens <= 14) return 'жалоб';
    if (ones === 1) return 'жалоба';
    if (ones >= 2 && ones <= 4) return 'жалобы';
    return 'жалоб';
  }

  // Слово «задача» в нужном числе: «1 задача → 2 задачи», а не «1 задач».
  function tasksWord(count) {
    const tens = count % 100;
    const ones = count % 10;
    if (tens >= 11 && tens <= 14) return 'задач';
    if (ones === 1) return 'задача';
    if (ones >= 2 && ones <= 4) return 'задачи';
    return 'задач';
  }

  // Подпись группы у кнопки: «Запустить (3 жалобы)». У одиночной жалобы
  // подпись остаётся прежней — счётчика нет.
  function groupSuffix(group) {
    if (!group) return '';
    return ' (' + group.members.length + ' ' + reportsWord(group.members.length) + ')';
  }

  // Одна карточка на группу: ведущая — самая старая жалоба (lead_number), её
  // номер и текст показывает карточка. Если ведущей нет в текущей выборке
  // (фильтр/архив), карточкой становится самый ранний из видимых участников.
  function visibleReports(reports) {
    const chosen = new Map();
    for (const report of reports) {
      const group = groupOf(report);
      if (!group) continue;
      const previous = chosen.get(group.id);
      if (!previous) { chosen.set(group.id, report); continue; }
      const previousLead = Number(previous.number) === group.lead;
      const isLead = Number(report.number) === group.lead;
      if (!previousLead && (isLead || Number(report.number) < Number(previous.number))) {
        chosen.set(group.id, report);
      }
    }
    return reports.filter(report => {
      const group = groupOf(report);
      return !group || chosen.get(group.id) === report;
    });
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
      // Сводка и полный список используют один набор свежих данных; при запросе
      // без фильтра сервер возвращает totals для групп и не прячет другие этапы.
      const requestFilter = view === 'dashboard' ? 'all' : filter;
      const requestCategory = view === 'dashboard' ? 'all' : categoryFilter;
      const requestLimit = view === 'dashboard' ? 200 : 100;
      // Лента итераций идёт отдельным запросом: если он упал (старый сервер,
      // нет таблицы), список жалоб всё равно обязан загрузиться.
      const [payload, batches] = await Promise.all([
        api('GET', '/api/v1/bugs?status=' + encodeURIComponent(requestFilter) +
          '&category=' + encodeURIComponent(requestCategory) + '&limit=' + requestLimit),
        loadBatches(),
        // Счётчик у кнопки «План на будущее» берётся из самого плана, поэтому
        // читаем его вместе со списком. Сбой не ломает жалобы: план пустой.
        loadPlan()
      ]);
      data = {
        worker: payload.worker || null,
        counts: payload.counts || {},
        categories: payload.categories || {},
        reports: Array.isArray(payload.reports) ? payload.reports : [],
        stats: payload.stats || null,
        batches: batches.batches,
        // Готовые жалобы вне итерации: из них владелец выбирает «срочную».
        pending: batches.pending
      };
      offline = false;
      paint();
      paintBadge();
    } catch (error) {
      // Права и отказ сервера — отдельный разговор; пропавшая сеть — только
      // пометка «нет связи»: опрос повторится сам через 5 секунд.
      if (error && error.code === 'forbidden') { offline = false; paintFailure(error); return; }
      offline = true;
      if (hasPainted()) markOffline(); else paintFailure(error);
    } finally {
      loading = false;
    }
  }

  // Итерации пачек и готовые жалобы вне итерации. Сбой запроса не должен
  // ломать админку: лента просто пустая, а «срочную» добавить не из чего.
  async function loadBatches() {
    try {
      const payload = await api('GET', '/api/v1/bugs/batches?limit=10');
      return {
        batches: Array.isArray(payload && payload.batches) ? payload.batches : [],
        pending: Array.isArray(payload && payload.pending) ? payload.pending : []
      };
    } catch (error) {
      return { batches: [], pending: [] };
    }
  }

  // План на будущее: маршрут отдельный, потому что пожелания — не жалобы.
  // Ошибку не показываем: старый сервер или сбой сети, а список жалоб важнее.
  async function loadPlan() {
    try {
      const payload = await api('GET', '/api/v1/bugs/plan');
      plan = {
        counts: payload && payload.counts && typeof payload.counts === 'object' ? payload.counts : {},
        items: Array.isArray(payload && payload.items) ? payload.items : []
      };
    } catch (error) {
      plan = { counts: {}, items: [] };
    }
    return plan;
  }

  function hasPainted() {
    const host = document.getElementById('bugAdminRoot');
    return Boolean(host && host.querySelector('.bug-admin'));
  }

  function markOffline() {
    const host = document.getElementById('bugAdminRoot');
    const note = host && host.querySelector('[data-bug-offline]');
    if (!note) { paintFailure({ code: 'network', message: 'нет связи' }); return; }
    note.hidden = false;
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

  // Заголовок итерации: «Итерация №3 · срез 12:40 · 3 жалобы → 2 задачи · окно
  // отмены». Номер и время дают владельцу привязку ко времени, а не к id.
  // Статус — отдельной меткой: цвет несёт смысл (окно отмены, готово), а сам
  // заголовок остаётся обычным текстом. Числа держим вместе со словами
  // неразрывным пробелом: иначе на 320 px «→ 2» уезжает от «задачи».
  function batchTitleHtml(batch) {
    const number = Number(batch && batch.number) || 0;
    const sliced = timeOf(batch && batch.slicedAt);
    const reports = Number(batch && batch.reportCount) || 0;
    const tasks = Number(batch && batch.taskCount) || 0;
    const status = String(batch && batch.status || '');
    const label = BATCH_STATUS_LABELS[status] || status;
    return '<span class="bug-admin-batch__title">Итерация №' + number +
      ' · срез ' + esc(sliced ? hhmm(sliced) : '—') +
      ' · ' + reports + '\u00a0' + reportsWord(reports) +
      ' → ' + tasks + '\u00a0' + tasksWord(tasks) +
      ' · <span class="bug-admin-batch__status is-' + esc(status) + '">' + esc(label) + '</span></span>';
  }

  // Задача итерации: элемент карты, склеенные номера жалоб и живой статус.
  // «[№4 + №11]» — это одна задача из двух жалоб, а не две строки. Длинное имя
  // элемента обрезается многоточием, а не ломает строку: полный текст остаётся
  // в подсказке при наведении.
  function batchTaskHtml(task) {
    const element = String(task && task.element || '').trim() || 'Задача';
    const members = (Array.isArray(task && task.members) ? task.members : [])
      .filter(member => member && Number(member.number) > 0);
    const numbers = members.map(member => '№' + Number(member.number)).join(' + ');
    const status = String(task && task.status || '');
    const label = BATCH_TASK_LABELS[status] || status;
    return '<div class="bug-admin-batch__task">' +
      '<span class="bug-admin-batch__element" title="' + esc(element) + '">' + esc(element) + '</span>' +
      (numbers ? '<span class="bug-admin-batch__numbers">[' + esc(numbers) + ']</span>' : '') +
      '<span class="bug-admin-batch__state is-' + esc(status) + '">' + esc(label) + '</span>' +
      '</div>';
  }

  // Действия над итерацией (план 2026-12-02, задача 5). Пока итерация в окне
  // отмены, владелец может её остановить или добавить в неё срочную жалобу.
  // Кнопки — целиком шириной не меньше 48 px: на телефоне по ним нажимают
  // пальцем, а не мышью. Подписи по-русски, без машинных кодов.
  function batchActionsHtml(batch, pending) {
    const id = String(batch && batch.batchId || '');
    if (String(batch && batch.status || '') !== 'cut') return '';
    const list = Array.isArray(pending) ? pending : [];
    const form = batchAddFor === id
      ? '<div class="bug-admin-batch__add">' +
        '<select class="bug-admin-select" data-batch-pending aria-label="Готовая жалоба вне итерации">' +
        (list.length
          ? list.map(item => {
            const number = Number(item && item.number) || 0;
            const element = String(item && item.element || '').trim();
            const message = String(item && item.message || '').trim();
            const title = element || message.slice(0, 60) || 'жалоба';
            return '<option value="' + esc(String(item && item.reportId || '')) + '">' +
              '№' + number + ' · ' + esc(title) + '</option>';
          }).join('')
          : '<option value="">Нет готовых жалоб</option>') +
        '</select>' +
        '<button type="button" class="btn btn-secondary bug-admin-batch__act" data-batch-add-run="' +
        esc(id) + '">Добавить</button>' +
        '</div>'
      : '';
    return '<div class="bug-admin-batch__actions">' +
      '<button type="button" class="btn btn-secondary bug-admin-batch__act" data-batch-cancel="' +
      esc(id) + '">Остановить</button>' +
      '<button type="button" class="btn btn-secondary bug-admin-batch__act" data-batch-add="' +
      esc(id) + '">Добавить срочную</button>' +
      '</div>' + form;
  }

  // Лента итераций пачечной обработки (план 2026-12-02, задача 3). Владелец
  // должен видеть, что склеилось в задачу, сколько задач и на каком шаге
  // итерация: без этого пачка — чёрный ящик. Это плотный список: итерации
  // разделяет одна тонкая линия, а не рамка вокруг каждой. Итераций нет —
  // пустая строка: место в списке не занимаем.
  function batchesHtml(batches, pending) {
    const list = Array.isArray(batches) ? batches : [];
    if (!list.length) return '';
    return '<div class="bug-admin-batches">' + list.map((batch, index) => {
      const id = String(batch && batch.batchId || '');
      // Последняя (первая в списке) раскрыта сразу, остальные свёрнуты.
      const open = batchOpen.has(id) ? batchOpen.get(id) : index === 0;
      const status = String(batch && batch.status || '');
      const tasks = (Array.isArray(batch && batch.tasks) ? batch.tasks : []).map(batchTaskHtml).join('');
      // Окно отмены: пока оно открыто, итерацию можно остановить. Подпись
      // говорит до какого времени, кнопки — ниже, в действиях итерации.
      const cancel = status === 'cut' ? timeOf(batch && batch.cancelUntil) : 0;
      const hint = cancel
        ? '<div class="bug-admin-batch__hint">можно остановить до ' + esc(hhmm(cancel)) + '</div>'
        : '';
      return '<div class="bug-admin-batch' + (status === 'cut' ? ' is-cut' : '') + '">' +
        '<button type="button" class="bug-admin-batch__head" data-batch-toggle="' + esc(id) + '"' +
        ' aria-expanded="' + (open ? 'true' : 'false') + '">' +
        batchTitleHtml(batch) +
        '<span class="bug-admin-batch__chevron" aria-hidden="true">' + (open ? '▾' : '▸') + '</span>' +
        '</button>' + hint +
        batchActionsHtml(batch, pending) +
        (open ? '<div class="bug-admin-batch__tasks">' +
          (tasks || '<div class="bug-admin-note">Задач пока нет.</div>') + '</div>' : '') +
        '</div>';
    }).join('') + '</div>';
  }

  function countsHtml(counts) {
    const total = STATUS_ORDER.reduce((sum, key) => sum + (Number(counts[key]) || 0), 0);
    // Жалоба №9 (1.17.19): десять кнопок статусов занимали четыре строки на
    // телефоне и отодвигали список. Один компактный список вместо ряда кнопок;
    // счётчики остаются в подписях пунктов, «Архив» — последний пункт.
    const option = (key, label, value) => '<option value="' + esc(key) + '"' +
      (filter === key ? ' selected' : '') + '>' + esc(label) + ' · ' + (Number(value) || 0) + '</option>';
    return '<label class="bug-admin-filter">' +
      '<span>Статус</span>' +
      '<select class="bug-admin-select" data-bug-filter-select aria-label="Фильтр по статусу жалоб">' +
      option('all', 'Все', total) +
      STATUS_ORDER.map(key => option(key, STATUS_LABELS[key], counts[key])).join('') +
      option('archive', 'Архив', counts.archive) +
      '</select></label>';
  }

  // Второй ряд кнопок — категории (решение владельца 02.12.2026). Категорию
  // ставит служба проверки, человек её только фильтрует: «покажи все баги».
  function categoriesHtml(categories) {
    const counts = categories && typeof categories === 'object' ? categories : {};
    const total = CATEGORY_ORDER.reduce((sum, key) => sum + (Number(counts[key]) || 0), 0);
    const chip = (key, label, value) => '<button type="button" class="bug-admin-count bug-admin-cat' +
      (key === 'all' ? '' : ' is-' + key) + (categoryFilter === key ? ' is-active' : '') +
      '" data-bug-category="' + esc(key) + '">' + esc(label) + ' · ' + (Number(value) || 0) + '</button>';
    // «План на будущее» — не фильтр категорий, а отдельный экран: пожелания
    // в списке жалоб не показываются. Счётчик — сколько пунктов ждут и в работе.
    const planLive = (Number(plan.counts.planned) || 0) + (Number(plan.counts.working) || 0);
    const planChip = '<button type="button" class="bug-admin-count bug-admin-cat is-plan"' +
      ' data-bug-category="plan"' +
      ' title="Пожелания на будущее: один растущий список">План на будущее · ' + planLive + '</button>';
    return '<div class="bug-admin-counts bug-admin-categories">' + chip('all', 'Все', total) +
      CATEGORY_ORDER.map(key => chip(key, CATEGORY_LABELS[key], counts[key])).join('') + planChip + '</div>';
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

  // Главное в карточке — вердикт проверяющего (решение владельца 02.12.2026):
  // категория, вердикт, важность и причина. Всё остальное (журнал, шаги) —
  // подробности ниже, чтобы не отвлекать от сути.
  function verdictHtml(report, title) {
    const verdict = report.diagnosis && typeof report.diagnosis === 'object' ? report.diagnosis : null;
    const parts = [];
    const category = report.category ? (CATEGORY_LABELS[report.category] || report.category) : '';
    if (category) parts.push('категория: ' + category);
    if (verdict && verdict.verdict) parts.push('вердикт: ' + (VERDICT_LABELS[verdict.verdict] || String(verdict.verdict)));
    if (verdict && verdict.severity) parts.push('важность: ' + (SEVERITY_LABELS[verdict.severity] || String(verdict.severity)));
    if (Number.isFinite(Number(report.value_score))) parts.push('оценка: ' + Number(report.value_score));
    if (!parts.length) return '<div class="bug-admin-verdict is-empty">Проверка ещё не дала вердикта</div>';
    let text = parts.join(' · ');
    if (verdict && verdict.cause) text += '\nПричина: ' + String(verdict.cause);
    if (verdict && verdict.next_step) text += '\nЧто проверить: ' + String(verdict.next_step);
    // Понимание по карте приложения (решение владельца 02.12.2026): к какому
    // элементу отнесена жалоба и в чём её суть. По сути склеиваются жалобы с
    // разных экранов, поэтому владельцу видно, почему они вместе.
    const understanding = verdict && verdict.understanding && typeof verdict.understanding === 'object' ? verdict.understanding : null;
    if (understanding && (understanding.name || understanding.element)) {
      text += '\nЭлемент: ' + String(understanding.name || understanding.element);
    }
    if (understanding && understanding.essence) text += '\nСуть: ' + String(understanding.essence);
    if (understanding && Number.isFinite(Number(understanding.confidence)) && Number(understanding.confidence) > 0) {
      text += '\nУверенность разбора: ' + Math.round(Number(understanding.confidence) * 100) + '%';
    }
    return '<div class="bug-admin-verdict"><b>' + esc(title || 'Вердикт проверки') + '</b><div>' + esc(text) + '</div></div>';
  }

  // Все тексты участников группы — под шапкой «вместе с …»: владелец читает
  // формулировки людей, а не догадывается по одному заголовку. Дубль подписан
  // номером и автором ведущей: «дубль №2 · Илья».
  function groupMembersHtml(group) {
    return '<div class="bug-admin-members">' + group.members.map(member => {
      const lead = member.duplicate ? memberOf(group, member.duplicate) : null;
      const label = '№' + member.number + (member.author ? ' · ' + member.author : '') +
        (member.duplicate ? ' · дубль №' + member.duplicate + (lead && lead.author ? ' · ' + lead.author : '') : '');
      return '<div class="bug-admin-member">' +
        '<div class="bug-admin-meta"><b>' + esc(label) + '</b></div>' +
        (member.message ? '<div class="bug-admin-text">' + esc(member.message) + '</div>' : '') +
        (member.expected ? '<div class="bug-admin-text"><b>Ожидал:</b> ' + esc(member.expected) + '</div>' : '') +
        notesHtml(member) +
        '</div>';
    }).join('') + '</div>';
  }

  // Один общий вердикт на группу (задача 4): что общего, в чём причина, что
  // делать и краткий вывод. Отдельные вердикты ниже — только если отличаются.
  function groupVerdictHtml(group) {
    const verdict = group.verdict;
    if (!verdict) return '<div class="bug-admin-verdict bug-admin-group-verdict is-empty">Общего вердикта группы пока нет</div>';
    const parts = [];
    if (verdict.category) parts.push('категория: ' + (CATEGORY_LABELS[verdict.category] || verdict.category));
    if (verdict.severity) parts.push('важность: ' + (SEVERITY_LABELS[verdict.severity] || verdict.severity));
    let text = parts.join(' · ');
    if (verdict.cause) text += '\nПричина: ' + String(verdict.cause);
    if (verdict.next_step) text += '\nЧто делать: ' + String(verdict.next_step);
    if (verdict.summary) text += '\nВывод: ' + String(verdict.summary);
    return '<div class="bug-admin-verdict bug-admin-group-verdict"><b>Общий вердикт группы</b><div>' + esc(text) + '</div></div>';
  }

  function sameText(a, b) {
    const norm = value => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
    return norm(a) === norm(b);
  }

  // Вердикт жалобы показываем, только если он правда отличается от общего:
  // иначе одна и та же причина висела бы три раза подряд.
  function verdictDiffers(verdict, groupVerdict) {
    if (!verdict) return false;
    const cause = String(verdict.cause || '');
    const summary = String(verdict.summary || '');
    if (!cause && !summary) return false;
    if (!groupVerdict) return true;
    if (cause && !sameText(cause, groupVerdict.cause)) return true;
    if (summary && !sameText(summary, groupVerdict.summary)) return true;
    if (cause && !groupVerdict.cause) return true;
    if (summary && !groupVerdict.summary) return true;
    return false;
  }

  function memberVerdictsHtml(group) {
    const byNumber = new Map();
    for (const report of data.reports || []) {
      const number = Number(report && report.number);
      if (number > 0) byNumber.set(number, report);
    }
    const rows = [];
    for (const member of group.members) {
      const report = byNumber.get(member.number);
      const verdict = report && report.diagnosis && typeof report.diagnosis === 'object' ? report.diagnosis : null;
      if (!verdict || !verdictDiffers(verdict, group.verdict)) continue;
      rows.push('<div class="bug-admin-member-verdict">' + verdictHtml(report, 'Вердикт по №' + member.number) + '</div>');
    }
    return rows.length ? '<div class="bug-admin-member-verdicts">' + rows.join('') + '</div>' : '';
  }

  // Шаги работы по жалобе (решение владельца 02.12.2026). Владелец не должен
  // заходить в OpenCode, чтобы понять, на каком шаге дело: полоска показывает
  // пройденное и текущее, шаг двигает служба по фактическим вызовам агента.
  const WORK_STAGES = Object.freeze([
    { key: 'explore', label: 'разбор' }, { key: 'edit', label: 'правка' },
    { key: 'tests', label: 'тесты' }, { key: 'build', label: 'сборка' },
    { key: 'verify', label: 'проверка' }, { key: 'publish', label: 'публикация' }
  ]);
  // Шаги показываем только когда работа правда шла: иначе пустая полоска
  // висела бы у каждой новой жалобы и мешала читать карточку.
  const WORK_STATUSES = Object.freeze(['analysis', 'working', 'ready', 'released']);
  function workStepsHtml(report) {
    const status = String(report.status || '');
    const current = String(report.work_stage || '');
    const index = WORK_STAGES.findIndex(stage => stage.key === current);
    const running = report.work_state === 'running';
    if (index < 0 && !running && !WORK_STATUSES.includes(status)) return '';
    const marks = WORK_STAGES.map((stage, i) => {
      const done = index >= 0 && i < index;
      const now = index >= 0 && i === index;
      const mark = now ? '●' : done ? '✓' : '○';
      return '<span class="bug-admin-stage' + (now ? ' is-now' : done ? ' is-done' : '') + '">' +
        mark + ' ' + esc(stage.label) + '</span>';
    }).join('');
    let text = '';
    if (report.work_state === 'running') {
      text = 'Сейчас: ' + (index >= 0 ? WORK_STAGES[index].label : 'работа') +
        (report.work_note && report.work_note !== 'работает' ? ' · ' + String(report.work_note) : '');
    } else if (report.work_state === 'failed') {
      text = 'Работа остановилась: ' + (report.work_note || 'причина неизвестна');
    } else if (report.work_state === 'done') {
      text = status === 'ready' ? 'Готово, ждёт вашего решения' : 'Шаги работы пройдены';
    }
    return '<div class="bug-admin-work">' +
      '<b>Шаги работы</b>' +
      '<div class="bug-admin-stages">' + marks + '</div>' +
      (text ? '<div class="bug-admin-meta">' + esc(text) + '</div>' : '') +
      '</div>';
  }

  // Честный выпуск (решение владельца 02.12.2026). Нажатие «Выпустить» —
  // просьба, а не факт: публикует служба отдельной сессией. Пока не выпущено,
  // карточка обязана это сказать, иначе владелец идёт в приложение зря.
  function publishHtml(report) {
    const publish = report.publish && typeof report.publish === 'object' ? report.publish : null;
    if (!publish || publish.state === 'none') return '';
    const when = publish.at ? ' · ' + dateTime(timeOf(publish.at)) : '';
    let text;
    if (publish.state === 'done') {
      text = 'Выпущено ' + (publish.version || '—') + ' · сборка ' + (publish.build || '—') + when;
    } else if (publish.state === 'waiting') {
      text = 'Выпуск ждёт: идёт работа по ' + (publish.reason || 'другой жалобе') + when;
    } else if (publish.state === 'building') {
      text = 'Выпускается' + (publish.version ? ' · ' + publish.version : '') + when;
    } else if (publish.state === 'failed') {
      text = 'Выпуск не удался: ' + (publish.reason || 'причина неизвестна') + when;
    } else {
      text = 'Выпуск запрошен · в очереди' + when;
    }
    const bad = publish.state === 'failed' ? ' is-bad' : publish.state === 'done' ? ' is-done' : ' is-wait';
    // Выпуск упал — даём повторить. Кнопка идёт тем же путём, что обычное
    // «Выпустить» (та же операция bug.release и тот же id нажатия): второго
    // начисления и второго события от повтора быть не должно.
    const retry = publish.state === 'failed' && String(report.status || '') === 'released'
      ? '<div class="bug-admin-actions"><button type="button" class="btn btn-quick btn-small"' +
        ' data-bug-retry-release="1" data-bug-action="release" data-bug-id="' + esc(reportIdOf(report)) + '">' +
        'Повторить выпуск</button></div>'
      : '';
    return '<div class="bug-admin-publish' + bad + '"><b>Выпуск</b><div>' + esc(text) + '</div>' + retry + '</div>';
  }

  // Что подготовила служба: разбор (анализ) или готовое исправление. Это то,
  // на что владелец смотрит перед «Выпустить».
  function candidateHtml(report) {
    const candidate = report.candidate && typeof report.candidate === 'object' ? report.candidate : null;
    if (!candidate) return '';
    const lines = [];
    if (candidate.summary) lines.push(String(candidate.summary));
    if (Array.isArray(candidate.files) && candidate.files.length) lines.push('Файлы: ' + candidate.files.join(', '));
    if (Array.isArray(candidate.checks) && candidate.checks.length) lines.push('Проверки: ' + candidate.checks.join(' · '));
    if (Array.isArray(candidate.tests) && candidate.tests.length) lines.push('Тесты: ' + candidate.tests.join(' · '));
    if (candidate.version || candidate.build) {
      lines.push('Версия ' + (candidate.version || '—') + ' · сборка ' + (candidate.build || '—'));
    }
    if (!lines.length) return '';
    return '<div class="bug-admin-candidate"><b>Что подготовлено</b><div>' + esc(lines.join('\n')) + '</div></div>';
  }

  // Решение владельца и состояние работы: видно, кто и когда нажал и что
  // именно решил — в том числе при возврате на доработку.
  function decisionHtml(report) {
    const decision = report.decision && typeof report.decision === 'object' ? report.decision : null;
    const rows = [];
    if (report.work_state === 'running') rows.push('Идёт работа в OpenCode' + (report.work_note ? ' · ' + report.work_note : ''));
    else if (report.work_state === 'failed') rows.push('Работа остановилась: ' + (report.work_note || 'причина неизвестна'));
    if (decision && decision.type) {
      rows.push('Решение: ' + (ACTIONS[decision.type.replace('bug.', '')] || decision.type) +
        (decision.byName ? ' · ' + decision.byName : '') + (decision.at ? ' · ' + dateTime(timeOf(decision.at)) : ''));
    }
    if (decision && decision.rework && decision.rework.note) rows.push('Замечание: ' + decision.rework.note);
    if (decision && decision.note && decision.type !== 'bug.rework') rows.push('Комментарий: ' + decision.note);
    if (report.archived_at) {
      const left = Math.max(0, 7 - Math.floor((Date.now() - timeOf(report.archived_at)) / 86400000));
      rows.push('Закрыта' + (report.archived_by_name ? ' · ' + report.archived_by_name : '') +
        (report.archive_note ? ' · ' + report.archive_note : '') + ' · вернуть можно ' + left + ' дн.');
    }
    if (!rows.length) return '';
    return '<div class="bug-admin-meta bug-admin-decision">' + esc(rows.join('\n')) + '</div>';
  }

  function valueHtml(report) {
    const value = Number(report.value_score);
    // Оценка важности — без монет: они отменены (решение владельца 02.12.2026).
    return '<div class="bug-admin-meta">Оценка важности: ' + (Number.isFinite(value) ? value : '—') + '</div>';
  }

  function editorHtml(id, kind, report) {
    const isValue = kind === 'rescore';
    // Ценность — только оценка важности. Монет нет: значки монет убраны, чтобы
    // никто не ждал начисления (решение владельца 02.12.2026).
    const valueButtons = isValue
      ? '<div class="bug-admin-values">' + [0, 1, 2, 3, 4, 5].map(score =>
        '<button type="button" class="' + (editor.value === score ? 'is-active' : '') + '" data-bug-value="' + score + '">' +
        score + '</button>').join('') + '</div>'
      : '';
    let fieldHtml = '';
    let runLabel = 'Сохранить';
    if (kind === 'rescore') {
      runLabel = 'Сохранить оценку';
    } else if (kind === 'rework') {
      runLabel = 'Вернуть в работу';
      fieldHtml = '<input type="text" class="form-control" data-bug-field="note" placeholder="Что доработать (уйдёт в ту же сессию)" maxlength="1000">';
    } else if (kind === 'done') {
      runLabel = '✓ Сделано';
      fieldHtml = '<input type="text" class="form-control" data-bug-field="note" placeholder="Комментарий (необязательно)" maxlength="1000">';
    } else if (kind === 'comment') {
      // Комментарий владельца (решение владельца 02.12.2026): служба заново
      // разбирает жалобу с его учётом, поэтому поле обязательное.
      runLabel = 'Сохранить';
      fieldHtml = '<input type="text" class="form-control" data-bug-field="note" placeholder="Что изменить или добавить (служба перечитает жалобу)" maxlength="1000">';
    } else if (kind === 'reject') {
      runLabel = 'Отклонить';
      fieldHtml = '<input type="text" class="form-control" data-bug-field="note" placeholder="Почему не будем делать (обязательно)" maxlength="1000">';
    } else if (kind === 'cancel') {
      // Отмена жалобы (решение владельца 02.12.2026): причина необязательна —
      // жалоба просто уходит в архив, а работа по ней останавливается.
      runLabel = '✕ Отменить жалобу';
      fieldHtml = '<input type="text" class="form-control" data-bug-field="note" placeholder="Почему отменяем (необязательно)" maxlength="1000">';
    } else if (kind === 'duplicate') {
      runLabel = 'Дубль';
      fieldHtml = '<input type="text" class="form-control" data-bug-field="duplicateOf" placeholder="Номер жалобы-дубля, например 12" maxlength="80">';
    }
    // Что именно произойдёт — прямо над кнопкой: закрытие уводит жалобу из
    // списка в архив на 7 дней, и это должно быть понятно до нажатия.
    const hint = kind === 'comment'
      ? '<div class="bug-admin-hint">Служба заново разберёт жалобу с учётом комментария.</div>'
      : kind === 'cancel'
        ? '<div class="bug-admin-hint">Жалоба уйдёт в архив, работа по ней остановится. Вернуть можно 7 дней.</div>'
        : kind === 'done' || kind === 'reject' || kind === 'duplicate'
          ? '<div class="bug-admin-hint">Жалоба уйдёт из списка в архив. Вернуть можно 7 дней.</div>'
          : '';
    return '<div class="bug-admin-editor">' + hint + valueButtons + fieldHtml +
      '<div class="bug-admin-actions">' +
      '<button type="button" class="btn btn-quick btn-small" data-bug-run="' + esc(kind) + '" data-bug-id="' + esc(id) + '">' + esc(runLabel) + '</button>' +
      '<button type="button" class="btn btn-secondary btn-small" data-bug-edit-cancel="1">Отмена</button>' +
      '</div></div>';
  }

  // Из какой стадии сервер выполнит действие для ВСЕЙ группы
  // (server/src/bug-store.mjs, TRANSITIONS). Карточка не обещает кнопку,
  // которую сервер отвергнет: «жалоба на другой стадии».
  const ACTION_STAGES = Object.freeze({
    analyze: ['new', 'checking', 'checked'],
    launch: ['new', 'checking', 'checked', 'analysis'],
    release: ['ready'],
    rework: ['ready']
  });
  const ARCHIVED_STATUSES = Object.freeze(['archived', 'fixed', 'rejected', 'duplicate']);

  // Стадии живых участников группы. Сервер меняет статус всем сразу, поэтому
  // кнопка доступна, только когда она подходит каждому участнику. Раньше
  // карточка смотрела на одну ведущую жалобу: №5 «ждёт решения», а №6 и №7
  // ещё «в работе» — и «Доработать» падало с «жалоба на другой стадии».
  function liveStatuses(report, group) {
    const own = String(report.status || 'new');
    if (!group) return [own];
    const list = group.members
      .map(member => String(member.status || 'new'))
      .filter(status => !ARCHIVED_STATUSES.includes(status));
    return list.length ? list : [own];
  }

  function allStages(stages, statuses) {
    return statuses.every(status => stages.includes(status));
  }

  // Почему общих кнопок нет: у группы разные стадии. Молчать нельзя — иначе
  // владелец ищет кнопку, которой нет, и не знает, что делать.
  function stagesHint(group, statuses) {
    if (!group || !statuses.length) return '';
    if ([...new Set(statuses)].length < 2) return '';
    const list = group.members.map(member => {
      const status = String(member.status || 'new');
      return '№' + member.number + ' — ' + (STATUS_LABELS[status] || status);
    }).join(', ');
    return '<div class="bug-admin-hint bug-admin-stages-hint">Жалобы в разных стадиях: ' + esc(list) +
      '. Разделите их, чтобы запустить нужную.</div>';
  }

  // Что можно нажать на карточке. Один источник и для разметки, и для
  // юнит-теста: список считается по стадиям всех живых участников группы.
  function actionKinds(report, group) {
    const status = String(report.status || 'new');
    const statuses = liveStatuses(report, group);
    if (Boolean(report.archived_at) || ARCHIVED_STATUSES.includes(status)) return ['restore'];
    const kinds = [];
    if (allStages(ACTION_STAGES.release, statuses)) {
      // Главное решение владельца: выпустить подготовленное или вернуть.
      kinds.push('release', 'rework');
    } else if (allStages(ACTION_STAGES.launch, statuses)) {
      if (allStages(ACTION_STAGES.analyze, statuses)) kinds.push('analyze');
      kinds.push('launch');
    }
    kinds.push('comment', 'done', 'cancel');
    if (allStages(ACTION_STAGES.analyze, statuses)) kinds.push('duplicate', 'rescore');
    // Разделить можно только группу: одиночной жалобе делить нечего.
    if (group) kinds.push('split');
    return kinds;
  }

  // Кнопки по стадии: админка не предлагает «выпустить» то, что ещё не
  // сделано, и не предлагает «запустить» закрытое. Сервер проверяет то же
  // самое (bug-store.mjs), это только удобство.
  function actionsHtml(report, id, group) {
    const statuses = liveStatuses(report, group);
    // Действия, которые сервер применяет ко всей группе: подпись честно
    // говорит, сколько жалоб изменится. Оценка важности и возврат из архива —
    // по одной жалобе, у них счётчика нет.
    const GROUP_ACTIONS = ['analyze', 'launch', 'release', 'rework', 'done', 'cancel', 'reject', 'duplicate'];
    const QUICK = ['restore', 'release', 'launch'];
    const button = (kind, label, style) => '<button type="button" class="btn ' + (style || 'btn-secondary') +
      ' btn-small" data-bug-action="' + kind + '" data-bug-id="' + esc(id) + '">' +
      esc(label + (GROUP_ACTIONS.includes(kind) ? groupSuffix(group) : '')) + '</button>';
    const parts = actionKinds(report, group).map(kind => kind === 'split'
      ? '<button type="button" class="btn btn-secondary btn-small" data-bug-action="split"' +
        ' data-bug-id="' + esc(id) + '">Разделить</button>'
      : button(kind, ACTIONS[kind], QUICK.includes(kind) ? 'btn-quick' : 'btn-secondary'));
    let html = '<div class="bug-admin-actions">' + parts.join('') + '</div>';
    // Общей кнопки нет — говорим словами, почему, и даём выход «Разделить».
    if (!allStages(ACTION_STAGES.release, statuses) && !allStages(ACTION_STAGES.launch, statuses)) {
      html += stagesHint(group, statuses);
    }
    if (editor.reportId === id && editor.kind) html += editorHtml(id, editor.kind, report);
    return html;
  }

  // Название статуса в шапке карточки. «Выпущена» — только когда публикация
  // действительно прошла: иначе шапка врала бы так же, как раньше кнопка.
  function statusLabel(report) {
    const status = String(report.status || 'new');
    if (status === 'released') {
      const publish = report.publish && typeof report.publish === 'object' ? report.publish : null;
      if (!publish || publish.state === 'none') return 'выпуск запрошен';
      if (publish.state === 'done') return STATUS_LABELS.released;
      if (publish.state === 'failed') return 'выпуск не удался';
      if (publish.state === 'waiting') return 'выпуск ждёт';
      return 'выпускается';
    }
    return STATUS_LABELS[status] || status;
  }

  // Вопрос службы владельцу (решение владельца 02.12.2026, жалоба №14).
  // Служба жалоб больше не спрашивает через OpenCode: если ей действительно
  // нужно решение, она пишет вопрос комментарием в карточку и ставит статус
  // «ждёт решения». Здесь этот вопрос показывается первым и крупно, вместе с
  // тем, как ответить — кнопкой «💬 Изменить». Ответ уходит комментарием, и
  // служба перечитывает жалобу уже с ним.
  function ownerQuestionHtml(report) {
    if (!report || String(report.status || '') !== 'ready') return '';
    const notes = Array.isArray(report.notes) ? report.notes : [];
    // Берём последний вопрос службы: на него владелец ещё не ответил.
    let question = null;
    for (const note of notes) {
      if (!note || typeof note !== 'object' || !note.text) continue;
      if (String(note.by || '') !== 'Служба') continue;
      question = String(note.text);
    }
    if (!question) return '';
    return '<div class="bug-admin-question">' +
      '<div class="bug-admin-question__title">Нужно ваше решение</div>' +
      '<div class="bug-admin-question__text">' + esc(question) + '</div>' +
      '<div class="bug-admin-question__hint">Ответьте кнопкой «💬 Изменить» — служба продолжит работу сама.</div>' +
      '</div>';
  }

  // Комментарии владельца к жалобе (решение владельца 02.12.2026). Пишутся
  // кнопкой «💬 Изменить»: время, автор и текст. Служба перечитывает жалобу с
  // их учётом, поэтому они лежат прямо в карточке, а не только в ленте.
  function notesHtml(report) {
    const notes = Array.isArray(report && report.notes) ? report.notes : [];
    const rows = notes.map(note => {
      if (!note || typeof note !== 'object' || !note.text) return '';
      const who = String(note.by || '');
      return '<div class="bug-admin-member">' +
        '<div class="bug-admin-meta"><b>💬 ' + esc(dateTime(timeOf(note.at))) + (who ? ' · ' + esc(who) : '') + '</b></div>' +
        '<div class="bug-admin-text">' + esc(note.text) + '</div>' +
        '</div>';
    }).join('');
    return rows ? '<div class="bug-admin-notes">' + rows + '</div>' : '';
  }

  function itemHtml(report) {
    const id = reportIdOf(report);
    const status = String(report.status || 'new');
    const isOpen = expanded.has(id);
    const number = reportNumber(report);
    const message = String(report.message || '');
    const short = message.length > 90 ? message.slice(0, 90) + '…' : message;
    const group = groupOf(report);
    // Дубль подписан номером и автором ведущей, а не сырым id: «дубль №2 · Илья».
    const own = group ? memberOf(group, Number(report.number)) : null;
    const duplicate = own && own.duplicate ? memberOf(group, own.duplicate) : null;
    const numberHtml = duplicate
      ? '<span class="bug-admin-item__num">дубль №' + duplicate.number +
        (duplicate.author ? ' · ' + esc(duplicate.author) : '') + '</span>'
      : (number ? '<span class="bug-admin-item__num">' + esc(number) + '</span>' : '');
    const others = group
      ? group.members.filter(member => member.number !== Number(report.number)).map(member => '№' + member.number)
      : [];
    const head =
      '<button type="button" class="bug-admin-item__head" data-bug-toggle="' + esc(id) + '" aria-expanded="' + (isOpen ? 'true' : 'false') + '">' +
      numberHtml +
      (others.length ? '<span class="bug-admin-group">· вместе с ' + esc(others.join(', ')) + '</span>' : '') +
      // Сбой приложения (кнопка «Отправить разработчику») помечаем ⚠️, чтобы
      // не путать с жалобами людей (договор п. 1.1).
      (report.kind === 'error' ? '<span class="bug-admin-kind" title="сбой приложения">⚠️ сбой приложения</span>' : '') +
      (CATEGORY_LABELS[report.category] ? '<span class="bug-admin-category is-' + esc(report.category) + '">' +
        esc(CATEGORY_LABELS[report.category]) + '</span>' : '') +
      '<span class="bug-admin-status is-' + esc(status) + '">' + esc(statusLabel(report)) + '</span>' +
      '<span class="bug-admin-meta">' + esc(dateTime(timeOf(report.created_at || report.createdAt))) + '</span>' +
      '<span class="bug-admin-item__text">' + esc(short) + '</span>' +
      '</button>';
    if (!isOpen) return '<div class="bug-admin-item">' + head + '</div>';
    const author = String(report.author_name || '—') + (report.author_role ? ' (' + report.author_role + ')' : '');
    const referrer = report.referrer_name ? ' · привёл: ' + report.referrer_name : '';
    // У группы сначала все тексты участников и один общий вердикт, потом —
    // отличные отдельные вердикты. У одиночной жалобы порядок прежний.
    const main = group
      ? groupMembersHtml(group) + groupVerdictHtml(group) + memberVerdictsHtml(group) +
        workStepsHtml(report) + publishHtml(report) + candidateHtml(report) + decisionHtml(report)
      : ownerQuestionHtml(report) + verdictHtml(report) + workStepsHtml(report) + publishHtml(report) +
        candidateHtml(report) + decisionHtml(report) +
        '<div class="bug-admin-meta">Автор: ' + esc(author) + esc(referrer) + '</div>' +
        '<div class="bug-admin-text">' + esc(message) + '</div>' +
        (report.expected ? '<div class="bug-admin-text"><b>Ожидал:</b> ' + esc(report.expected) + '</div>' : '') +
        notesHtml(report);
    const body =
      '<div class="bug-admin-item__body">' +
      main +
      actionsHtml(report, id, group) +
      '<div class="bug-admin-tech">' + techHtml(report) + '</div>' +
      stepsHtml(report) +
      valueHtml(report) +
      (report.duplicate_of ? '<div class="bug-admin-meta">Дубль: ' + esc(report.duplicate_of) + '</div>' : '') +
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
      ? '<tr><th>Кто довёл до выпуска</th><th>Выпущено</th><th>Часов</th></tr>'
      : '<tr><th>Кто нашёл</th><th>Жалоб</th><th>Подтв.</th><th>Выпущено</th></tr>';
    const body = list.map(row => {
      if (!row || typeof row !== 'object') return '';
      const name = esc(row.name || row.uid || '—');
      if (kind === 'fixers') {
        const hours = Number(row.avgHours);
        return '<tr><td>' + name + '</td><td>' + (Number(row.released) || 0) + '</td><td>' +
          (Number.isFinite(hours) ? Math.round(hours * 10) / 10 : '—') + '</td></tr>';
      }
      return '<tr><td>' + name + '</td><td>' + (Number(row.reports) || 0) + '</td><td>' + (Number(row.confirmed) || 0) +
        '</td><td>' + (Number(row.released) || 0) + '</td></tr>';
    }).join('');
    return '<div class="bug-admin-note">' + esc(title) + '</div><table class="bug-admin-rating">' +
      '<thead>' + head + '</thead><tbody>' + body + '</tbody></table>';
  }

  function statsHtml(stats) {
    if (!stats || typeof stats !== 'object') return '';
    // Монет в статистике нет (решение владельца 02.12.2026): считаем этапы.
    return '<div class="bug-admin-stats">' +
      statTile('Всего', stats.total) + statTile('Подтверждено', stats.confirmed) +
      statTile('В работе', stats.working) + statTile('Ждут решения', stats.waiting) +
      statTile('Выпущено', stats.released) + statTile('В архиве', stats.archived) +
      '</div>' +
      ratingHtml('Кто нашёл', stats.authors, 'authors') +
      ratingHtml('Кто довёл до выпуска', stats.fixers, 'fixers');
  }

  // Шапка раздела: одна кнопка «Ход работы» рядом с фильтрами и тихая
  // пометка «нет связи» — она не перекрывает список и не мешает читать.
  function barHtml() {
    return '<div class="bug-admin-bar">' +
      '<button type="button" class="btn btn-secondary btn-small" data-bug-events-open="1">Ход работы</button>' +
      '<span class="bug-admin-offline" data-bug-offline' + (offline ? '' : ' hidden') + '>нет связи</span>' +
      '</div>';
  }

  function dashboardRow(report) {
    const number = Number(report && report.number) || 0;
    const id = reportIdOf(report);
    const diagnosis = report && report.diagnosis && typeof report.diagnosis === 'object' ? report.diagnosis : {};
    const summary = String(diagnosis.what || report.message || 'Без описания').replace(/^\[авто\]\s*/i, '').trim();
    const text = summary.length > 150 ? summary.slice(0, 149).trimEnd() + '…' : summary;
    const label = STATUS_LABELS[String(report && report.status || '')] || 'жалоба';
    return '<button type="button" class="bug-dash-row" data-dash-report="' + esc(id) + '"' +
      ' data-dash-status="' + esc(report && report.status || '') + '">' +
      '<span class="bug-dash-row__number">' + (number ? '№' + number : '—') + '</span>' +
      '<span class="bug-dash-row__main"><span class="bug-dash-row__text">' + esc(text) + '</span>' +
      '<span class="bug-dash-row__status">' + esc(label) + '</span></span>' +
      '<span class="bug-dash-row__chevron" aria-hidden="true">›</span></button>';
  }

  function dashboardHtml(reports, counts, stats) {
    const groups = dashboardSplit(reports);
    const definitions = [
      ['action', 'Нужно ваше решение', 'ready'],
      ['queue', 'Ждут разбора', 'new'],
      ['working', 'В работе', 'working'],
      ['done', 'Выпущено', 'released'],
      ['other', 'Другие открытые', 'all']
    ];
    const total = stats && Number.isFinite(Number(stats.total))
      ? Number(stats.total)
      : Object.values(counts || {}).reduce((sum, value) => sum + (Number(value) || 0), 0);
    const countInfo = key => {
      const statuses = DASH_STATUS_GROUPS[key] || [];
      let value = 0, exact = false;
      for (const status of statuses) {
        if (counts && counts[status] !== undefined && counts[status] !== null) {
          value += Number(counts[status]) || 0;
          exact = true;
        }
      }
      if (key === 'other') {
        if (stats && Number.isFinite(Number(stats.total))) {
          const archived = Number(counts && counts.archive) || Number(stats.archived) || 0;
          const grouped = ['action', 'queue', 'working', 'done']
            .reduce((sum, name) => sum + countInfo(name).value, 0);
          value = Math.max(0, Number(stats.total) - archived - grouped);
          exact = true;
        } else if (!exact) value = groups.other.length;
      }
      return { value: exact ? value : groups[key].length, exact: exact };
    };
    const archivedCount = Number(counts && counts.archive) || Number(stats && stats.archived) || 0;
    const blocks = definitions.map(([key, title, status]) => {
      const items = groups[key];
      const info = countInfo(key);
      const rows = !info.exact || items.length >= info.value
        ? items.map(dashboardRow).join('') : '';
      return '<section class="bug-dash-block is-' + key + '">' +
        '<button type="button" class="bug-dash-block__head" data-dash-filter="' + status + '">' +
        '<span class="bug-dash-block__title">' + title + '</span><span class="bug-dash-block__count">' + info.value + '</span></button>' +
        (rows ? '<div class="bug-dash-block__rows">' + rows + '</div>'
          : '<div class="bug-dash-empty">' + (info.value ? 'Жалобы загрузятся в полном списке' : 'Здесь пока пусто') + '</div>') +
        (info.value ? '<button type="button" class="bug-dash-more" data-dash-filter="' + status + '">Показать все · ' + info.value + '</button>' : '') + '</section>';
    }).join('');
    const active = stats && Number.isFinite(Number(stats.total))
      ? Math.max(0, Number(stats.total) - archivedCount)
      : Object.values(groups).reduce((sum, list) => sum + list.length, 0);
    return '<section class="bug-dashboard" aria-label="Сводка жалоб">' +
      '<div class="bug-dashboard__overview"><div><h2>Сводка жалоб</h2><p>Текущие обращения и их состояние</p></div>' +
      '<div class="bug-dashboard__total"><b>' + total + '</b><span>всего</span></div></div>' +
      '<div class="bug-dashboard__grid">' + blocks + '</div>' +
      '<div class="bug-dashboard__footer">В работе сейчас: ' + active + ' · обновление каждые 5 секунд</div>' +
      '<div class="bug-dashboard__actions">' +
      '<button type="button" class="bug-dashboard__list" data-dash-list="1">Открыть полный список жалоб</button>' +
      '<button type="button" class="bug-dashboard__list" data-dash-filter="archive">Архив · ' + archivedCount + '</button>' +
      '</div></section>';
  }

  function openDashboard() {
    view = 'dashboard';
    editor = { reportId: '', kind: '', value: 3 };
    paint();
  }

  function openReportFromDashboard(id) {
    const report = (data.reports || []).find(item => reportIdOf(item) === id);
    if (!report) return;
    categoryFilter = 'all';
    const status = String(report.status || '');
    filter = ['archived', 'fixed', 'rejected', 'duplicate'].includes(status) || report.archived_at ? 'archive' : status || 'all';
    categoryFilter = 'all';
    expanded.add(id);
    view = 'list';
    paint();
  }

  function paintDashboard() {
    const host = document.getElementById('bugAdminRoot');
    if (!host || view !== 'dashboard') return;
    const worker = workerLine(data.worker);
    host.innerHTML = '<div class="bug-admin"><div class="bug-admin-worker' + (worker.down ? ' is-down' : '') + '">' + esc(worker.text) + '</div>' +
      barHtml() + dashboardHtml(data.reports, data.counts, data.stats) + '</div>';
    bind(host);
  }

  function paint() {
    const host = document.getElementById('bugAdminRoot');
    if (!host) return;
    if (view === 'dashboard') { paintDashboard(); return; }
    // Открыт план — рисуем его: опрос обновляет и карточку плана.
    if (view === 'plan') { paintPlan(); return; }
    // Открыта лента — её рисует bug-events-view.js: опрос списка не должен
    // стирать экран и сбрасывать выбранный фильтр.
    if (view !== 'list') return;
    const worker = workerLine(data.worker);
    const reports = visibleReports(Array.isArray(data.reports) ? data.reports : []);
    host.innerHTML = '<div class="bug-admin">' +
      '<button type="button" class="btn btn-secondary btn-small" data-bug-dashboard-back="1">← Сводка жалоб</button>' +
      '<div class="bug-admin-worker' + (worker.down ? ' is-down' : '') + '">' + esc(worker.text) + '</div>' +
      barHtml() +
      batchesHtml(data.batches, data.pending) +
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
    if (view !== 'list') return;
    const text = error && error.code === 'forbidden'
      ? 'Жалобы видит только администратор'
      : 'Список жалоб не загрузился: ' + (error && error.message ? error.message : 'нет связи');
    host.innerHTML = '<div class="bug-admin">' +
      '<div class="bug-admin-worker is-down">' + esc(text) + '</div>' +
      '<div class="bug-admin-bar">' +
      '<button type="button" class="btn btn-secondary btn-small" data-bug-reload="1">Повторить</button>' +
      '<span class="bug-admin-offline" data-bug-offline' + (offline ? '' : ' hidden') + '>нет связи</span>' +
      '</div></div>';
    const retry = host.querySelector('[data-bug-reload]');
    if (retry) retry.onclick = () => { void load(); };
  }

  // ===================== экран «План на будущее» =====================
  //
  // Пожелания копятся в один список: пришло новое — оно либо дополнило пункт,
  // либо стало новым. Здесь одна карточка на весь план (договор, раздел 9):
  // номер и краткая формулировка, под ней «экран · просили · сообщений».
  // Нажатие раскрывает полный текст и исходные сообщения; у пункта без задачи
  // есть «Приступить» — она создаёт обычную задачу службы жалоб.
  const PLAN_SCREENS = Object.freeze({
    line: 'Линия', report: 'Сводка', archive: 'Архив', trucks: 'База',
    analytics: 'Аналитика', chat: 'Чат', backup: 'Резерв', admin: 'Админ',
    tabel: 'Табель', server: 'Сервер', other: 'Другое'
  });
  const PLAN_LIVE = Object.freeze(['planned', 'working']);

  function messagesWord(count) {
    const tens = count % 100;
    const ones = count % 10;
    if (tens >= 11 && tens <= 14) return 'сообщений';
    if (ones === 1) return 'сообщение';
    if (ones >= 2 && ones <= 4) return 'сообщения';
    return 'сообщений';
  }

  function planScreen(screen) {
    const code = String(screen || '');
    return PLAN_SCREENS[code] || code;
  }

  // Исходные сообщения пункта: кто, когда и что написал. План только копится,
  // поэтому старые формулировки не теряются — владелец читает их все.
  function planSourcesHtml(sources) {
    return sources.map(source => {
      if (!source || typeof source !== 'object') return '';
      const who = String(source.author_name || '').trim() || 'без имени';
      const number = Number(source.number) > 0 ? '№' + Number(source.number) + ' · ' : '';
      return '<div class="bug-plan-source">' +
        '<div class="bug-admin-meta"><b>' + esc(number + who) + '</b> · ' + esc(dateTime(timeOf(source.at))) + '</div>' +
        '<div class="bug-admin-text">' + esc(String(source.text || '')) + '</div>' +
        '</div>';
    }).join('');
  }

  function planItemHtml(item, quiet) {
    const id = String(item && item.item_id || '');
    const number = Number(item && item.number) || 0;
    const status = String(item && item.status || 'planned');
    const title = String(item && item.title || '');
    const sources = Array.isArray(item && item.sources) ? item.sources : [];
    const open = planOpen.has(id);
    const screen = planScreen(item && item.screen);
    const names = [...new Set(sources
      .map(source => String(source && source.author_name || '').trim())
      .filter(Boolean))];
    // Краткая строка под пунктом: где, кто просил и сколько сообщений влилось.
    const meta = [
      screen ? 'экран: ' + screen : '',
      names.length ? 'просили: ' + names.join(', ') : '',
      sources.length ? sources.length + ' ' + messagesWord(sources.length) : ''
    ].filter(Boolean).join(' · ');
    const task = Number(item && item.task_number) > 0 ? '№' + Number(item.task_number) : '';
    const state = status === 'working' ? 'в работе' + (task ? ' · ' + task : '')
      : status === 'done' ? 'сделано'
        : status === 'dropped' ? 'убрано' : '';
    const head = '<button type="button" class="bug-plan-item__head" data-bug-plan-toggle="' + esc(id) + '"' +
      ' aria-expanded="' + (open ? 'true' : 'false') + '">' +
      '<span class="bug-plan-item__num">' + number + '.</span>' +
      '<span class="bug-plan-item__title">' + esc(title) + '</span>' +
      (state ? '<span class="bug-plan-item__state">' + esc(state) + '</span>' : '') +
      '<span class="bug-plan-item__chevron" aria-hidden="true">' + (open ? '▾' : '▸') + '</span>' +
      '</button>';
    // «Приступить» — только у пункта без задачи: у идущего уже есть своя работа,
    // второй задачи из того же пункта быть не должно.
    const action = quiet || status !== 'planned' ? ''
      : '<div class="bug-plan-item__act">' +
        '<button type="button" class="btn btn-quick btn-small" data-bug-plan-start="' + esc(id) + '"' +
        ' data-bug-plan-name="' + esc(title) + '">Приступить</button></div>';
    const body = '<div class="bug-plan-item__body"' + (open ? '' : ' hidden') + '>' +
      (item && item.detail ? '<div class="bug-admin-text">' + esc(String(item.detail)) + '</div>' : '') +
      (task ? '<div class="bug-admin-meta">к задаче ' + esc(task) + '</div>' : '') +
      (sources.length ? planSourcesHtml(sources) : '<div class="bug-admin-meta">Исходных сообщений нет.</div>') +
      '</div>';
    return '<div class="bug-plan-item is-' + esc(status) + '">' +
      head +
      (meta ? '<div class="bug-plan-item__meta">' + esc(meta) + '</div>' : '') +
      action + body +
      '</div>';
  }

  // Сделанное и убранное — свёрнутый хвост: план только копится, ничего не
  // исчезает, но и не мешает читать то, что впереди.
  function planDoneHtml(items) {
    if (!items.length) return '';
    return '<div class="bug-plan-done">' +
      '<button type="button" class="bug-plan-done__head" data-bug-plan-done="1"' +
      ' aria-expanded="' + (planDoneOpen ? 'true' : 'false') + '">' +
      '<span>Сделано и убрано (' + items.length + ')</span>' +
      '<span aria-hidden="true">' + (planDoneOpen ? '▾' : '▸') + '</span></button>' +
      '<div class="bug-plan-done__list"' + (planDoneOpen ? '' : ' hidden') + '>' +
      items.map(item => planItemHtml(item, true)).join('') +
      '</div></div>';
  }

  function planHtml(source) {
    const payload = source && typeof source === 'object' ? source : {};
    const counts = payload.counts && typeof payload.counts === 'object' ? payload.counts : {};
    const items = Array.isArray(payload.items) ? payload.items : [];
    const byNumber = (a, b) => (Number(a && a.number) || 0) - (Number(b && b.number) || 0);
    const live = items.filter(item => PLAN_LIVE.includes(String(item && item.status || 'planned'))).sort(byNumber);
    const closed = items.filter(item => !PLAN_LIVE.includes(String(item && item.status || 'planned'))).sort(byNumber);
    const total = live.length + closed.length;
    const working = Number(counts.working) || 0;
    const done = Number(counts.done) || 0;
    return '<div class="bug-plan-card">' +
      '<div class="bug-plan-head">' +
      '<button type="button" class="btn btn-secondary btn-small" data-bug-plan-back="1">← Жалобы</button>' +
      '<span class="bug-plan-title">ПЛАН НА БУДУЩЕЕ</span>' +
      '</div>' +
      '<div class="bug-plan-sum">всего ' + total + ' · в работе ' + working + ' · сделано ' + done + '</div>' +
      (live.length
        ? live.map(item => planItemHtml(item, false)).join('')
        : '<div class="bug-admin-note">Пожеланий пока нет. Поставьте галочку «Это не жалоба, а план на будущее» в окне 🐞.</div>') +
      planDoneHtml(closed) +
      '</div>';
  }

  function paintPlan() {
    const host = document.getElementById('bugAdminRoot');
    if (!host || view !== 'plan') return;
    // Пока план не пришёл, честно говорим «загружаю», а не «пожеланий нет»:
    // иначе первый кадр врёт, что план пуст.
    const empty = !plan.items.length;
    const body = empty && planLoading
      ? '<div class="bug-admin-note">Загружаю план…</div>'
      : planHtml(plan);
    host.innerHTML = '<div class="bug-admin">' + barHtml() + body + '</div>';
    bind(host);
  }

  // Открыть план: свой экран, как лента «Ход работы». Данные перечитываем
  // сразу — карточка должна быть свежей, а не с прошлого опроса.
  function openPlan() {
    view = 'plan';
    planLoading = !plan.items.length;
    paintPlan();
    void loadPlan().then(() => {
      planLoading = false;
      if (view === 'plan') paintPlan();
    });
  }

  function closePlan() {
    view = 'list';
    void load();
  }

  // «Приступить»: обычная операция службы жалоб, только адресуется пунктом
  // плана. Двойное нажатие не создаст вторую задачу — квитанция по id.
  async function runPlanStart(itemId, title) {
    if (!itemId) return;
    const name = title ? '«' + title + '»' : 'пункт плана';
    if (!(await ask('Приступить к пункту ' + name + '?\nСоздастся обычная задача службы жалоб: разбор → работа → ваше решение о выпуске.'))) return;
    await operation('plan.start', { itemId: itemId }, 'Взято в работу: ' + (title || 'пункт плана'));
  }

  // ===================== экран «Ход работы» =====================

  function openEvents() {
    const host = document.getElementById('bugAdminRoot');
    if (!host) return;
    eventsFrom = view;
    const events = root.SamosvalBugEvents;
    if (!events || typeof events.mount !== 'function') return;
    view = 'events';
    host.innerHTML = '<div class="bug-admin"><div id="bugEventsPanel"></div></div>';
    // Запрос берём у админки: тот же адрес сервера, тот же заголовок
    // авторизации и те же понятные ошибки.
    events.mount(host.querySelector('#bugEventsPanel'), { request: api, back: closeEvents });
  }

  function closeEvents() {
    // Из плана лента открывается редко, но «назад» должно возвращать туда,
    // откуда пришли: иначе владелец теряет карточку плана.
    if (view === 'events' && eventsFrom === 'plan') {
      view = 'plan';
      paintPlan();
      return;
    }
    view = 'list';
    void load();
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
    if (kind === 'rescore') {
      await operation('bug.rescore', { reportId: id, valueScore: Number(editor.value) || 0 });
      return;
    }
    if (kind === 'rework' || kind === 'done' || kind === 'reject' || kind === 'cancel') {
      const note = fieldValue('note');
      if (kind === 'reject' && !note) { fail('Укажите причину отказа'); return; }
      const text = kind === 'rework'
        ? 'Вернуть жалобу в работу с замечанием?'
        : kind === 'cancel'
          ? 'Отменить жалобу и убрать в архив? Работа по ней остановится.'
          : 'Закрыть жалобу и убрать в архив?';
      if (!(await ask(text + (note ? '\n' + note : '')))) return;
      await operation('bug.' + kind, { reportId: id, note: note });
      return;
    }
    // Комментарий владельца: служба заново разберёт жалобу с его учётом.
    // Пустое поле не отправляем — разбирать нечего.
    if (kind === 'comment') {
      const note = fieldValue('note');
      if (!note) { fail('Напишите, что изменить или добавить'); return; }
      await operation('bug.comment', { reportId: id, note: note }, 'Комментарий сохранён');
      return;
    }
    if (kind === 'duplicate') {
      const duplicateOf = fieldValue('duplicateOf');
      if (!duplicateOf) { fail('Укажите номер жалобы-дубля'); return; }
      if (!(await ask('Закрыть жалобу как дубль №' + duplicateOf + '?'))) return;
      await operation('bug.duplicate', { reportId: id, duplicateOf: duplicateOf });
    }
  }

  // Окно подтверждения — по правилу проекта для критических действий
  // (запуск работы, выпуск, закрытие, возврат из архива).
  async function ask(text) {
    if (typeof root.appConfirm === 'function') {
      try { return await root.appConfirm(text); } catch (error) { return false; }
    }
    if (typeof window !== 'undefined' && typeof window.showConfirmModal === 'function') {
      try {
        return await window.showConfirmModal('Подтверждение', esc(text).replace(/\n/g, '<br>'),
          { confirmLabel: 'Подтвердить', cancelLabel: 'Назад' });
      } catch (error) { return false; }
    }
    return true;
  }

  async function operation(type, payload, okText) {
    try {
      await api('POST', '/api/v1/bugs/operations', Object.assign({ id: newOperationId(), type: type }, payload));
      editor = { reportId: '', kind: '', value: 3 };
      // Форма «срочной» закрывается: после действия лента перерисуется.
      batchAddFor = '';
      toast(okText || 'Жалоба обновлена');
      await load();
    } catch (error) {
      const code = error && error.code;
      // Понятные причины отказа сервера: не «ошибка», а что именно не так.
      if (code === 'bug-report-archived') fail('Жалоба уже в архиве');
      else if (code === 'bug-report-wrong-status') fail('Жалоба уже на другой стадии — список обновлён. Посмотрите, какая кнопка доступна сейчас.');
      else if (code === 'bug-report-not-archived') fail('Жалоба не в архиве');
      else if (code === 'bug-report-archive-expired') fail('Прошло больше 7 дней — вернуть нельзя');
      // Итерация: окно отмены уже закрылось или жалоба не готова к работе.
      else if (code === 'bug-batch-not-cancellable') fail('Итерация уже пошла в работу — остановить нельзя');
      else if (code === 'bug-batch-closed') fail('Итерация уже закрыта для добавления');
      else if (code === 'bug-batch-not-found') fail('Итерация не найдена — лента обновлена');
      else if (code === 'bug-report-not-ready') fail('Жалоба ещё не проверена или уже в другой итерации');
      // Пункт плана уже взяли в работу (или он пропал): карточка перечитывается,
      // второй задачи из того же пункта не будет.
      else if (String(code || '').startsWith('bug-plan')) fail('Пункт плана уже изменился — карточка обновлена');
      else fail('Не сохранено: ' + (error && error.message ? error.message : 'ошибка'));
      await load();
    }
  }

  function reportById(id) {
    return (data.reports || []).find(item => reportIdOf(item) === id) || null;
  }

  // Действия без формы: сразу операция (с подтверждением там, где оно нужно).
  async function runAction(kind, id) {
    if (!id) return;
    const report = reportById(id);
    const number = report ? reportNumber(report) : '';
    if (kind === 'analyze') {
      await operation('bug.analyze', { reportId: id });
      return;
    }
    if (kind === 'launch') {
      if (!(await ask('Запустить работу по жалобе ' + number + '?\nАгент найдёт причину, исправит и подготовит сборку. Публикация — только после вашего «Выпустить».'))) return;
      await operation('bug.launch', { reportId: id });
      return;
    }
    if (kind === 'release') {
      if (!(await ask('Выпустить подготовленное исправление по жалобе ' + number + '?\nПосле этого уйдёт тестовая версия со всеми проверками.'))) return;
      await operation('bug.release', { reportId: id });
      return;
    }
    if (kind === 'restore') {
      if (!(await ask('Вернуть жалобу ' + number + ' из архива в работу?'))) return;
      await operation('bug.restore', { reportId: id });
      return;
    }
    // «Разделить» — отмена ошибки машины: каждая жалоба снова живёт отдельно,
    // разбор и вердикты остаются. Поэтому спрашиваем и называем номера.
    if (kind === 'split') {
      const group = report ? groupOf(report) : null;
      const numbers = group ? group.members.map(member => '№' + member.number).join(', ') : number;
      if (!(await ask('Жалобы ' + numbers + ' станут отдельными задачами. Разбор и вердикты сохранятся.'))) return;
      await operation('bug.split', { reportId: id }, 'Жалобы разделены');
    }
  }

  // ===================== действия с итерацией =====================

  function batchById(id) {
    return (data.batches || []).find(item => String(item && item.batchId || '') === id) || null;
  }

  // «Остановить» — критическое действие: жалобы уходят из итерации обратно в
  // очередь, поэтому только через окно подтверждения, как и остальные такие
  // действия (решение владельца 30.11.2026).
  async function runBatchCancel(batchId) {
    if (!batchId) return;
    const batch = batchById(batchId);
    const number = Number(batch && batch.number) || 0;
    if (!(await ask('Остановить итерацию №' + number + '? Жалобы вернутся в очередь и уйдут в следующую итерацию.'))) return;
    await operation('bug.batchCancel', { batchId: batchId, note: '' }, 'Итерация остановлена');
  }

  // «Добавить срочную»: выбранная жалоба входит в открытую итерацию. Список
  // готовит сервер (readBatches.pending) — админка показывает номера и имена,
  // а отправляет reportId выбранного пункта.
  async function runBatchAdd(batchId) {
    if (!batchId) return;
    const host = document.getElementById('bugAdminRoot');
    const select = host && typeof host.querySelector === 'function'
      ? host.querySelector('[data-batch-pending]') : null;
    const reportId = select && typeof select.value === 'string' ? select.value : '';
    if (!reportId) { toast('Нет готовых жалоб вне итерации'); return; }
    await operation('bug.batchAdd', { batchId: batchId, reportId: reportId }, 'Жалоба добавлена в итерацию');
  }

  function onAction(kind, id) {
    if (!id) return;
    if (['analyze', 'launch', 'release', 'restore', 'split'].includes(kind)) { void runAction(kind, id); return; }
    if (editor.reportId === id && editor.kind === kind) {
      editor = { reportId: '', kind: '', value: 3 };
      paint();
      return;
    }
    const report = reportById(id);
    const current = Number(report && report.value_score);
    editor = { reportId: id, kind: kind, value: Number.isFinite(current) && current >= 0 ? current : 3 };
    paint();
  }

  function bind(host) {
    host.onclick = event => {
      const target = event && event.target;
      if (!target || typeof target.closest !== 'function') return;
      if (target.closest('[data-dash-list]')) { view = 'list'; void load(); return; }
      const dashReport = target.closest('[data-dash-report]');
      if (dashReport) { openReportFromDashboard(dashReport.dataset.dashReport); return; }
      const dashFilter = target.closest('[data-dash-filter]');
      if (dashFilter) {
        filter = dashFilter.dataset.dashFilter || 'all';
        categoryFilter = 'all';
        view = 'list';
        void load();
        return;
      }
      if (target.closest('[data-bug-dashboard-back]')) { openDashboard(); return; }
      const toggle = target.closest('[data-bug-toggle]');
      if (toggle) {
        const id = toggle.dataset.bugToggle;
        if (expanded.has(id)) expanded.delete(id); else expanded.add(id);
        paint();
        return;
      }
      // Раскрытие итерации: последняя открыта сразу, остальные по нажатию.
      // После перерисовки возвращаем фокус на тот же заголовок, иначе работа
      // с клавиатуры обрывается на первом нажатии.
      const batchToggle = target.closest('[data-batch-toggle]');
      if (batchToggle) {
        const id = batchToggle.dataset.batchToggle;
        const open = batchToggle.getAttribute('aria-expanded') === 'true';
        batchOpen.set(id, !open);
        paint();
        const again = document.querySelector('[data-batch-toggle="' + id + '"]');
        if (again) again.focus();
        return;
      }
      // «Остановить итерацию»: подтверждение, затем операция и перерисовка.
      const batchCancel = target.closest('[data-batch-cancel]');
      if (batchCancel) { void runBatchCancel(batchCancel.dataset.batchCancel); return; }
      // «Добавить срочную»: без готовых жалоб форма не открывается — иначе
      // владелец видел бы пустой список и не понимал, что делать.
      const batchAdd = target.closest('[data-batch-add]');
      if (batchAdd) {
        const id = batchAdd.dataset.batchAdd;
        const list = Array.isArray(data.pending) ? data.pending : [];
        if (!list.length) { toast('Нет готовых жалоб вне итерации'); return; }
        batchAddFor = batchAddFor === id ? '' : id;
        paint();
        const again = document.querySelector('[data-batch-add="' + id + '"]');
        if (again) again.focus();
        return;
      }
      const batchAddRun = target.closest('[data-batch-add-run]');
      if (batchAddRun) { void runBatchAdd(batchAddRun.dataset.batchAddRun); return; }
      if (target.closest('[data-bug-events-open]')) { openEvents(); return; }
      // План на будущее: свой экран, раскрытие пункта, свёрнутый хвост и
      // «Приступить». Проверяем до общих действий — у плана свои данные.
      if (target.closest('[data-bug-plan-back]')) { closePlan(); return; }
      if (target.closest('[data-bug-plan-done]')) { planDoneOpen = !planDoneOpen; paintPlan(); return; }
      const planToggle = target.closest('[data-bug-plan-toggle]');
      if (planToggle) {
        const id = planToggle.dataset.bugPlanToggle;
        if (planOpen.has(id)) planOpen.delete(id); else planOpen.add(id);
        paintPlan();
        return;
      }
      const planStart = target.closest('[data-bug-plan-start]');
      if (planStart) { void runPlanStart(planStart.dataset.bugPlanStart, planStart.dataset.bugPlanName || ''); return; }
      const categoryButton = target.closest('[data-bug-category]');
      if (categoryButton) {
        const key = categoryButton.dataset.bugCategory || 'all';
        // «План на будущее» — не фильтр категорий, а отдельная карточка:
        // в списке жалоб пожеланий нет вовсе.
        if (key === 'plan') { openPlan(); return; }
        categoryFilter = key;
        void load();
        return;
      }
      const valueButton = target.closest('[data-bug-value]');
      if (valueButton) { editor.value = Number(valueButton.dataset.bugValue) || 0; paint(); return; }
      const run = target.closest('[data-bug-run]');
      if (run) { void runEditor(run.dataset.bugRun, run.dataset.bugId); return; }
      if (target.closest('[data-bug-edit-cancel]')) { editor = { reportId: '', kind: '', value: 3 }; paint(); return; }
      const action = target.closest('[data-bug-action]');
      if (action) { onAction(action.dataset.bugAction, action.dataset.bugId); return; }
    };
    // Статус — один список: выбор меняет фильтр сразу. Отдельно от onclick,
    // иначе клик по списку грузил бы список дважды — до и после выбора.
    host.onchange = event => {
      const target = event && event.target;
      if (!target || typeof target.closest !== 'function') return;
      const select = target.closest('[data-bug-filter-select]');
      if (!select) return;
      filter = select.value || 'all';
      void load();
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
    dashboardSplit: dashboardSplit,
    dashboardHtml: dashboardHtml,
    stop: function () { stop(); stopBadge(); },
    sectionOpen: sectionOpen,
    // Какие кнопки карточка предложит: по ним проверяется, что админка не
    // обещает действие, которое сервер отклонит (жалоба №10).
    actionKinds: actionKinds,
    newOperationId: newOperationId,
    // Лента итераций: по ней проверяется, что владелец видит склейку жалоб и
    // задачи пачки (юнит-тест рисует её без DOM).
    batchesHtml: batchesHtml,
    // Подпись вида события ленты по-русски (часть 3): «нужно обновление»,
    // «обновление готово». Пустая строка — вид без своей подписи.
    eventKindLabel: eventKindLabel,
    // Карточка плана: юнит-тест рисует её без DOM и проверяет нумерацию,
    // «в работе · №14» и свёрнутый хвост сделанного.
    planHtml: planHtml
  });
})(typeof window !== 'undefined' ? window : globalThis);
