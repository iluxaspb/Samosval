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
    released: 'ждёт выпуска', archived: 'в архиве',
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
  let data = {
    worker: null, counts: {}, categories: {}, reports: [], stats: null,
    batches: [], pending: [], counters: null, quarantine: null,
    // Последние события ленты «Ход работы» (жалоба №9): строка состояния в
    // сводке показывает, что служба правда делает прямо сейчас.
    events: []
  };
  // Жалоба, которую надо открыть по ссылке из push-уведомления (жалобы №7–8):
  // id ждёт первой загрузки списка и не теряется между опросами.
  let pendingFocus = '';
  let focusBusy = false;
  let focusAttempts = 0;
  // Единая пауза службы жалоб (Task 4). Состояние берётся только с сервера
  // (GET /api/v1/bugs/service): админка не изображает паузу сама и не меняет
  // видимое состояние до явного ответа. `available:false` — старый сервер или
  // нет доступа: управление не показываем, список жалоб при этом работает.
  let service = {
    paused: null, pausedAt: null, pausedBy: null, note: null,
    available: false, pending: false, stale: false, error: null
  };
  // План на будущее (план 2026-12-02, задача 8): один растущий список пожеланий.
  // Читается тем же разделом, но живёт отдельной карточкой: в списке жалоб
  // пожеланий нет вовсе (kind='plan').
  let plan = { counts: {}, items: [] };
  // Откуда открыли «План на будущее»: сводка или полный список. Возврат ведёт
  // туда же — иначе из сводки владелец попадал в старый список (жалоба №18).
  let planBack = 'list';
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
  // Жалоба №69 (05.12.2026): «поле ввода постоянно теряет фокус» — список
  // перерисовывается опросом раз в 5 секунд, и введённый текст пропадал.
  // Теперь черновик полей живёт в состоянии и переживает перерисовку.
  let editor = { reportId: '', kind: '', value: 3, note: '', duplicateOf: '' };
  function emptyEditor() { return { reportId: '', kind: '', value: 3, note: '', duplicateOf: '' }; }
  // Массовые решения (Task 7). Выбор живёт только в текущем экране сводки и
  // очищается от успешных после ответа сервера. `gate` не даёт двойному
  // нажатию создать второй operationId и второй запрос.
  let selected = new Set();
  let bulk = {
    gate: null, pending: false, kind: '', note: '', result: null,
    reasonOpen: false, reason: '', reasonError: ''
  };
  // Ручной запуск пачки (решение владельца 04.12.2026). `ready` — сколько
  // проверенных жалоб уйдёт в работу, `active` — текущая заявка. Галочки
  // «сразу выпустить» нет (жалоба №75): выпуск — отдельное действие.
  let pack = {
    available: false, ready: 0, paused: false, active: null, next: null, last: null,
    pending: false, error: ''
  };
  // Откат тестовой версии (жалоба №50, 04.12.2026). Кнопка «Прошлые версии»
  // стоит внизу сводки; `active` — идущий откат, `last` — прошлый.
  let rollback = { available: false, active: null, last: null, pending: false, error: '' };
  // Настройки службы жалоб (05.12.2026): режим 1.0/2.0, число задач, автозапуск
  // и галочка «Автоматический разбор выключен» убраны за значок-шестерёнку,
  // чтобы не занимать строку над кнопками. Это только видимая часть — сами
  // значения живут в `service`.
  let settingsOpen = false;

  // ===================== помощники =====================

  const DASH_STATUS_GROUPS = Object.freeze({
    action: ['ready'],
    queue: ['new', 'mulling', 'checking'],
    // «Проверено» — не разбор, а готовность к запуску (жалобы №23–26,
    // 04.12.2026): у такой жалобы доступна кнопка «Запустить», и держать её
    // в разделе разбора значит прятать от владельца готовую работу.
    verified: ['checked'],
    working: ['analysis', 'working'],
    done: ['released']
  });

  // Первое известное число из списка. Пустое/непонятное значение — не ноль, а
  // «неизвестно»: сводка не имеет права выдумывать счётчик, которого сервер не
  // отдал (Task 5 добавляет авторитетные counters/quarantine позже).
  function firstCount(...values) {
    for (const value of values) {
      if (value === null || value === undefined || value === '') continue;
      const number = Number(value);
      if (Number.isFinite(number) && number >= 0) return number;
    }
    return null;
  }

  // Четыре счётчика сводки: уникальные всего / от людей / авто / новые.
  // Источник — ответ сервера (counters), а не подсчёт по текущей странице:
  // иначе число зависело бы от фильтра и размера ответа. Нет поля — null.
  function dashboardCounters(counters, stats, counts) {
    const c = counters && typeof counters === 'object' ? counters : {};
    const s = stats && typeof stats === 'object' ? stats : {};
    const n = counts && typeof counts === 'object' ? counts : {};
    return {
      unique: firstCount(c.unique, c.uniqueTotal, c.unique_total, c.total, s.total, n.unique, n.total),
      human: firstCount(c.human, c.humanCount, c.human_count, s.human, n.human),
      auto: firstCount(c.auto, c.autoCount, c.auto_count, s.auto, n.auto),
      new: firstCount(c.new, c.newCount, c.new_count, n.new, s.new)
    };
  }

  // Отдельный счётчик шума/карантина. Пока сервер его не отдаёт — null.
  function quarantineCount(counters, counts, quarantine) {
    const c = counters && typeof counters === 'object' ? counters : {};
    const n = counts && typeof counts === 'object' ? counts : {};
    const q = quarantine && typeof quarantine === 'object' ? quarantine : {};
    const qCounts = q.counts && typeof q.counts === 'object' ? q.counts : {};
    return firstCount(c.quarantine, c.quarantineCount, c.quarantine_count,
      c.noise, c.noiseCount, c.noise_count,
      // Сервер Task 5 кладёт число в counts.quarantined, а выдача карантина —
      // в counts.quarantined своей таблицы. Оба авторитетны, берём первый.
      n.quarantined, qCounts.quarantined,
      Array.isArray(q.items) ? q.items.length : null);
  }

  // Повтор (Task 5): сколько раз приходил тот же текст. Пока поля нет —
  // карточка выглядит как раньше и ничего не досчитывает.
  function repeatInfo(report) {
    const count = firstCount(report && report.repeat_count, report && report.repeatCount);
    if (count === null || count <= 1) return null;
    return { count: count, last: timeOf(report && (report.last_seen || report.lastSeen)) };
  }

  // Карантин (Task 5): причина, источник и исходная жалоба. Возврат — только
  // если сервер сам назвал операцию (restore_type) и разрешил её: придумывать
  // серверное действие нельзя, иначе кнопка будет обещать несуществующий путь.
  function quarantineInfo(report) {
    if (!report || typeof report !== 'object') return null;
    const q = report.quarantine && typeof report.quarantine === 'object' ? report.quarantine : null;
    const flagged = Boolean(q) || report.quarantined === true || Boolean(report.quarantined_at) ||
      Boolean(report.quarantine_reason);
    if (!flagged) return null;
    const reason = String((q && q.reason) || report.quarantine_reason || '').trim();
    const source = String((q && (q.source || q.from)) || report.quarantine_source || '').trim();
    const original = firstCount(q && (q.original_number || q.originalNumber), report.quarantine_original_number);
    const restoreType = String((q && (q.restore_type || q.restoreType)) || report.quarantine_restore_type || '').trim();
    const restorable = Boolean((q && q.restorable === true) || report.quarantine_restorable === true) &&
      /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/i.test(restoreType);
    return {
      reason: reason, source: source, original: original,
      restoreType: restorable ? restoreType : '', restorable: restorable
    };
  }

  function dashboardSplit(reports) {
    // Шум/карантин — отдельная полка, а не «другая открытая» жалоба. Записи с
    // archived_at исключаются из пользовательских групп, даже если status ещё
    // живой: дата закрытия — авторитетный признак архива.
    const result = { action: [], queue: [], verified: [], working: [], done: [], other: [], noise: [] };
    for (const report of Array.isArray(reports) ? reports : []) {
      const status = String(report && report.status || '');
      if (isArchivedReport(report)) continue;
      if (quarantineInfo(report)) { result.noise.push(report); continue; }
      let matched = false;
      for (const [group, statuses] of Object.entries(DASH_STATUS_GROUPS)) {
        if (statuses.includes(status)) { result[group].push(report); matched = true; break; }
      }
      if (!matched && status) result.other.push(report);
    }
    return result;
  }

  // Жалоба №42 (04.12.2026): один список карточек. Порядок — по ходу работы:
  // ждёт решения → разбор → проверено → в работе → ждёт выпуска → другие.
  const DASH_FLAT_GROUPS = Object.freeze(['action', 'queue', 'verified', 'working', 'done', 'other']);
  function flatReports(reports, groups) {
    const split = groups && typeof groups === 'object' ? groups : dashboardSplit(reports);
    const out = [];
    for (const key of DASH_FLAT_GROUPS) out.push(...split[key]);
    return out;
  }

  // Карточки, которые можно выбрать для массового решения: только рабочие
  // разделы. Выпущенное и архивное в работу не берём.
  function selectableReports(reports, groups) {
    const split = groups && typeof groups === 'object' ? groups : dashboardSplit(reports);
    return flatReports(reports, split).filter(report => BULK_SECTIONS
      .some(key => (split[key] || []).indexOf(report) >= 0));
  }

  // ===================== массовые решения (Task 7) =====================

  // Выбор есть только в рабочих секциях сводки. «Выпущено» и шум — не набор
  // для массового решения: по выпущенному решать нечего, а шум возвращают по
  // одной записи, чтобы не смешать его с обычными жалобами.
  const BULK_SECTIONS = Object.freeze(['action', 'queue', 'working', 'other']);

  function makeBulkGate() {
    let busy = false;
    return {
      get busy() { return busy; },
      begin() { if (busy) return false; busy = true; return true; },
      end() { busy = false; }
    };
  }
  bulk.gate = makeBulkGate();

  function bulkTypeFor(kind) {
    const key = String(kind || '');
    if (key === 'reject') return 'bug.reject';
    if (key === 'rework' || key === 'restore-work') return 'bug.rework';
    if (key === 'restore') return 'bug.restore';
    if (key === 'launch') return 'bug.launch';
    return 'bug.release';
  }

  function pluralRu(count, one, few, many) {
    const n = Math.abs(Number(count) || 0);
    const tens = n % 100;
    const ones = n % 10;
    if (tens >= 11 && tens <= 14) return many;
    if (ones === 1) return one;
    if (ones >= 2 && ones <= 4) return few;
    return many;
  }

  // Точное последствие массового действия: число жалоб и что с ними станет.
  // Это текст подтверждения, поэтому он обязан совпадать с тем, что делает
  // сервер, а не обещать «мягкий» вариант.
  function bulkConsequence(kind, count) {
    const n = Number(count) || 0;
    const list = n + ' ' + pluralRu(n, 'жалоба', 'жалобы', 'жалоб');
    if (kind === 'reject') {
      return 'Все выбранные ' + list + ' уйдут в архив с указанной причиной. ' +
        'Работа по ним остановится; вернуть их можно будет в течение 7 дней.';
    }
    if (kind === 'rework') {
      return 'Выбранные ' + list + ' вернутся в работу. ' +
        'Служба заново возьмёт их в разбор и подготовит исправление.';
    }
    return 'Выбранные ' + list + ' будут приняты, а подготовленные исправления ' +
      'уйдут в тестовую версию после обязательных проверок.';
  }

  function bulkCodeLabel(code) {
    const map = {
      'bug-report-archived': 'уже в архиве',
      'bug-report-quarantined': 'отсеяна как шум (карантин)',
      'bug-report-wrong-status': 'уже на другой стадии',
      'bug-report-not-found': 'не найдена',
      'bug-report-archive-expired': 'прошло больше 7 дней — вернуть нельзя',
      'bug-report-not-archived': 'не в архиве',
      'bug-service-paused': 'служба на паузе',
      'operation-id-reused': 'повтор запроса с другим составом',
      'invalid-bug-operation': 'действие не подходит к этой жалобе'
    };
    return map[String(code || '')] || 'не выполнено';
  }

  function selectSection(current, ids, on) {
    const next = new Set(current || []);
    for (const id of Array.isArray(ids) ? ids : []) {
      if (!id) continue;
      if (on) next.add(id); else next.delete(id);
    }
    return next;
  }

  // После ответа снимаем только успешные: отклонённые остаются выделенными,
  // чтобы владелец видел их причину и мог повторить точечно.
  function selectionAfterBulk(current, result) {
    const accepted = new Set(Array.isArray(result && result.accepted) ? result.accepted : []);
    return new Set([...current].filter(id => !accepted.has(id)));
  }

  function retryIds(result) {
    return Array.isArray(result && result.rejected) ? result.rejected.slice() : [];
  }

  // Запрос пачки: один id на нажатие, без повторов в списке. Пустой выбор и
  // «Отклонить» без причины не отправляются вовсе.
  function bulkRequestFor(kind, ids, note, newId) {
    const list = [...new Set((Array.isArray(ids) ? ids : []).filter(id => typeof id === 'string' && id))];
    if (!list.length) return null;
    const text = String(note === undefined || note === null ? '' : note).trim();
    if (kind === 'reject' && !text) return null;
    const create = typeof newId === 'function' ? newId : newOperationId;
    return { id: create(), type: bulkTypeFor(kind), reportIds: list, note: text };
  }

  // Одна попытка на нажатие: gate закрывается до создания id. Если запрос не
  // сложился (пустой выбор/нет причины), gate открывается снова.
  function planBulkAction(gate, kind, ids, note, newId) {
    if (!gate || !gate.begin()) return null;
    const request = bulkRequestFor(kind, ids, note, newId);
    if (!request) { gate.end(); return null; }
    return request;
  }

  // Панель массовых решений: счётчик выбранного и три действия владельца.
  // Пока запрос идёт, кнопки заблокированы — второе нажатие не создаст вторую
  // операцию. «Повторить только отклонённые» появляется после частичного
  // ответа и шлёт новый id только по отказным жалобам.
  function bulkBarHtml(list) {
    const ids = Array.isArray(list) ? list : [...selected];
    const count = ids.length;
    // Жалоба №29 (04.12.2026): панель нужна только когда есть выбор. Пустая
    // панель занимала три строки и отодвигала список.
    if (!count) return '';
    const busy = bulk.pending ? ' disabled' : '';
    const retry = bulk.result ? retryIds(bulk.result) : [];
    return '<div class="bug-bulk" data-bug-bulk>' +
      '<span class="bug-bulk__count" data-bug-bulk-count>Выбрано: ' + count + '</span>' +
      '<button type="button" class="btn btn-primary btn-small bug-bulk__run" data-bug-bulk-run="release"' + busy + '>Принять</button>' +
      '<button type="button" class="btn btn-secondary btn-small bug-bulk__run" data-bug-bulk-run="reject"' + busy + '>Отклонить</button>' +
      '<button type="button" class="btn btn-secondary btn-small bug-bulk__run" data-bug-bulk-run="rework"' + busy + '>Вернуть</button>' +
      '<button type="button" class="btn btn-secondary btn-small bug-bulk__clear" data-bug-select-clear="1"' + busy + ' aria-label="Снять выбор">✕</button>' +
      (retry.length ? '<button type="button" class="btn btn-secondary btn-small bug-bulk__retry" data-bug-bulk-retry="1"' + busy + '>Повторить только отклонённые · ' + retry.length + '</button>' : '') +
      '</div>';
  }

  // Итог массового действия. Жалоба №83 (06.12.2026): владелец попросил
  // уведомления о ходе работы в верхний блок, где вся лента, а не посреди
  // списка. Раньше итог жил внутри панели выбора и при нулевом выборе
  // сжимался рядом с кнопками в нечитаемую кашу.
  function bulkResultHtml(result) {
    const rows = Array.isArray(result && result.results) ? result.results : [];
    if (!rows.length) return '';
    const items = rows.map(row => {
      const id = String(row && row.reportId || '');
      const number = reportNumber(reportById(id)) || id;
      const ok = row && row.outcome === 'accepted';
      const text = ok ? (row.covered ? 'в задаче группы' : 'принято') : bulkCodeLabel(row && row.code);
      return '<span class="bug-pack__bulk-row ' + (ok ? 'is-ok' : 'is-bad') + '">' +
        esc(number) + ' ' + esc(text) + '</span>';
    }).join('<span class="bug-pack__bulk-sep"> · </span>');
    const accepted = Array.isArray(result && result.accepted) ? result.accepted.length : 0;
    const rejected = Array.isArray(result && result.rejected) ? result.rejected.length : 0;
    return '<div class="bug-pack__bulk" data-bug-bulk-result role="status">' +
      '<b>' + (rejected
        ? 'Выполнено частично: принято ' + accepted + ', отклонено ' + rejected
        : 'Готово: принято ' + accepted) + '</b>' +
      '<span class="bug-pack__bulk-list">' + items + '</span>' +
      '<button type="button" class="bug-pack__bulk-close" data-bug-bulk-result-close="1"' +
      ' aria-label="Скрыть итог" title="Скрыть">✕</button>' +
      '</div>';
  }

  // Окно причины отказа. Число жалоб и последствие названы точно, причина
  // обязательна: пустая строка не отправляется, сервер её тоже отклонит.
  function bulkReasonHtml() {
    const count = selected.size;
    return '<div class="bug-bulk-modal" data-bug-bulk-modal>' +
      '<div class="bug-bulk-modal__card" role="dialog" aria-modal="true" aria-labelledby="bugBulkReasonTitle">' +
      '<h3 id="bugBulkReasonTitle">Отклонить ' + count + ' ' + pluralRu(count, 'жалобу', 'жалобы', 'жалоб') + '</h3>' +
      '<p class="bug-bulk-modal__text">' + esc(bulkConsequence('reject', count)) + '</p>' +
      '<label class="bug-bulk-modal__label" for="bugBulkReason">Причина (обязательно)</label>' +
      '<textarea id="bugBulkReason" class="bug-bulk-modal__reason" data-bug-bulk-reason rows="3" maxlength="1000"' +
      ' placeholder="Почему эти жалобы не будем делать">' + esc(bulk.reason) + '</textarea>' +
      (bulk.reasonError ? '<div class="bug-bulk-modal__error">' + esc(bulk.reasonError) + '</div>' : '') +
      '<div class="bug-bulk-modal__actions">' +
      '<button type="button" class="btn btn-secondary btn-small" data-bug-bulk-reason-cancel="1">Назад</button>' +
      '<button type="button" class="btn btn-danger btn-small" data-bug-bulk-reason-ok="1"' + (bulk.pending ? ' disabled' : '') + '>Отклонить и закрыть</button>' +
      '</div></div></div>';
  }

  // Обновление панели без перерисовки списка: счётчик, доступность кнопок и
  // состояние «выбрать все» в секциях. Так прокрутка и фокус не теряются.
  function syncBulkUi() {
    if (typeof document === 'undefined') return;
    const host = document.getElementById('bugAdminRoot');
    if (!host || typeof host.querySelector !== 'function') return;
    // Жалоба №29 (04.12.2026): панель выбора появляется только с выбором.
    // Пока её нет, первый же отмеченный чекбокс требует полной перерисовки —
    // иначе обновлять было бы нечего.
    if (!host.querySelector('[data-bug-bulk]')) {
      if (selected.size) paint();
      return;
    }
    const count = selected.size;
    const countEl = host.querySelector('[data-bug-bulk-count]');
    if (countEl) countEl.textContent = 'Выбрано: ' + count;
    for (const btn of host.querySelectorAll('[data-bug-bulk-run], [data-bug-select-clear]')) {
      btn.disabled = !count || bulk.pending;
    }
    const groups = dashboardSplit(data.reports);
    for (const box of host.querySelectorAll('[data-bug-select-all]')) {
      const key = box.dataset.bugSelectAll;
      const ids = (key === 'all' ? selectableReports(data.reports) : (groups[key] || []))
        .map(reportIdOf).filter(Boolean);
      box.checked = ids.length > 0 && ids.every(id => selected.has(id));
    }
  }

  function openBulkReason() {
    if (!selected.size || bulk.pending) return;
    bulk.reasonOpen = true;
    bulk.reason = '';
    bulk.reasonError = '';
    paint();
    const field = typeof document !== 'undefined' ? document.getElementById('bugBulkReason') : null;
    if (field && typeof field.focus === 'function') field.focus();
  }

  async function submitBulkReason() {
    if (bulk.pending) return;
    const note = String(bulk.reason || '').trim();
    if (!note) {
      bulk.reasonError = 'Причина обязательна — без неё отклонить нельзя';
      paint();
      return;
    }
    await runBulk('reject', [...selected], note);
  }

  // Запуск массового действия: один id на нажатие (gate), кнопки блокируются
  // до ответа. «Отклонить» идёт через окно причины, остальные — через
  // подтверждение с точным последствием.
  async function startBulk(kind) {
    if (!selected.size || bulk.pending) return;
    if (kind === 'reject') { openBulkReason(); return; }
    const ok = await ask(bulkConsequence(kind, selected.size));
    if (!ok) return;
    await runBulk(kind, [...selected], '');
  }

  async function runBulk(kind, ids, note) {
    const request = planBulkAction(bulk.gate, kind, ids, note, newOperationId);
    if (!request) return false;
    bulk.pending = true;
    bulk.reasonOpen = false;
    bulk.reasonError = '';
    paint();
    try {
      const response = await api('POST', '/api/v1/bugs/bulk', request);
      const result = response && typeof response === 'object' ? response : null;
      bulk.result = result;
      bulk.lastKind = kind;
      bulk.lastNote = String(note || '');
      selected = selectionAfterBulk(selected, result);
      if (result && Array.isArray(result.accepted) && result.accepted.length) {
        if (result.outcome === 'partial') {
          toast('Выполнено частично: принято ' + result.accepted.length +
            ', отклонено ' + (Array.isArray(result.rejected) ? result.rejected.length : 0));
        } else {
          toast('Готово: принято ' + result.accepted.length);
        }
      } else {
        fail('Не выполнено — причина по каждой жалобе в списке');
      }
    } catch (error) {
      const code = error && error.code;
      if (code === 'operation-id-reused') fail('Запрос уже отправлялся с другим составом — обновите список и повторите');
      else if (code === 'bug-service-paused') fail('Служба жалоб на паузе — сначала нажмите Play');
      else fail('Не выполнено: ' + (error && error.message ? error.message : 'ошибка'));
    } finally {
      bulk.pending = false;
      bulk.gate.end();
      await load();
    }
    return true;
  }

  // Повтор только по отклонённым: новый id, тот же тип действия и причина.
  async function retryBulk() {
    const ids = retryIds(bulk.result);
    if (!ids.length || bulk.pending) return;
    const kind = bulk.lastKind || 'release';
    if (kind === 'reject' && !String(bulk.lastNote || '').trim()) { openBulkReason(); return; }
    await runBulk(kind, ids, bulk.lastNote || '');
  }

  // Кнопка верхней плашки: все готовые жалобы уходят в выпуск одной операцией.
  // Список берём из загруженных данных: статус ready — исправление готово, но
  // владелец ещё не нажал «Выпустить».
  async function releaseAllReady() {
    if (bulk.pending) return;
    const ids = (Array.isArray(data.reports) ? data.reports : [])
      .filter(report => String(report && report.status || '') === 'ready' && !isArchivedReport(report))
      .map(reportIdOf).filter(Boolean);
    if (!ids.length) { toast('Готовых к выпуску жалоб нет'); return; }
    if (!(await ask(bulkConsequence('release', ids.length)))) return;
    await runBulk('release', ids, '');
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

  // Ответ GET/POST /api/v1/bugs/service → договор {paused, pausedAt, pausedBy,
  // note, mode, agentCap, autoStart}. paused оставляем null, если сервер не
  // сказал явно true/false. Режим по умолчанию — прежняя схема 1.0: если
  // сервер его не прислал (старая версия), админка не выдумывает 2.0.
  function normalizeServiceState(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const mode = source.mode === '2.0' ? '2.0' : '1.0';
    const cap = Number(source.agentCap);
    const auto = Number(source.autoStart);
    return {
      paused: typeof source.paused === 'boolean' ? source.paused : null,
      pausedAt: firstCount(source.pausedAt, source.paused_at),
      pausedBy: source.pausedBy || source.paused_by || null,
      note: typeof source.note === 'string' ? source.note : null,
      mode: mode,
      agentCap: Number.isFinite(cap) ? Math.min(5, Math.max(1, Math.floor(cap))) : 3,
      autoStart: Number.isFinite(auto) ? Math.min(20, Math.max(0, Math.floor(auto))) : 0,
      // Предварительный разбор (05.12.2026): поле появилось в миграции 061.
      // Сервер старой версии его не присылает — тогда считаем разбор
      // выключенным и не показываем включённым то, чего нет.
      autoAnalysis: source.autoAnalysis === true,
      // Постоянная настройка «выпускать тестовую версию сразу» (жалоба №75,
      // 06.12.2026): включена — каждая следующая пачка выпускает сама.
      // Сервер старой версии поле не присылает — считаем выключенным.
      autoRelease: source.autoRelease === true
    };
  }

  // Ответ POST Pause/Play меняет видимое состояние, только когда сервер явно
  // вернул paused=true/false. Ошибка, пустой или непонятный ответ оставляют
  // прежнее состояние: кнопка не показывает паузу, которую сервер не принял.
  function serviceAfterResponse(current, outcome) {
    const before = current && typeof current === 'object' ? current : {};
    if (!outcome || outcome.ok !== true) return before;
    const next = normalizeServiceState(outcome.state);
    if (next.paused === null) return before;
    return Object.assign({}, before, next, { available: true, stale: false, error: null });
  }

  // Строка состояния пачки: что происходит сейчас или чем кончился прошлый
  // запуск. Владельцу не нужен runId — только число жалоб и время.
  function packStatusText(state = pack) {
    const active = state.active;
    const next = state.next && typeof state.next === 'object' ? state.next : null;
    const nextText = next ? ' · далее в очереди: ' + (Number(next.count) || 0) + ' ' + reportsWord(Number(next.count) || 0) : '';
    if (active && active.status === 'running') {
      const count = Number(active.count) || 0;
      const since = active.startedAt ? ' · с ' + hhmm(active.startedAt) : '';
      return 'Работает: ' + count + ' ' + reportsWord(count) + since + nextText;
    }
    if (active && active.status === 'queued') {
      const count = Number(active.count) || 0;
      return 'Ждёт запуска: ' + count + ' ' + reportsWord(count);
    }
    const last = state.last;
    if (!last) return '';
    if (last.status === 'failed') return 'Прошлый запуск не удался' + (last.note ? ' · ' + last.note : '');
    if (last.status === 'done') {
      return last.release ? 'Прошлый запуск: выпущено в тестовую версию' : 'Прошлый запуск: готово, ждёт решения';
    }
    if (last.status === 'cancelled') return 'Прошлый запуск отменён';
    return '';
  }

  // Блок ручного запуска: сколько жалоб готово и одна кнопка. Пока идёт
  // работа, кнопка недоступна: вторая сессия в той же копии проекта только
  // помешала бы. Выпуск — постоянная настройка в шестерёнке (жалоба №75).
  // Текст состояния службы жалоб. Отдельной строкой, потому что он нужен и
  // блоку запуска, и запасной строке без управления.
  function serviceStateText(state) {
    const s = state && typeof state === 'object' ? state : {};
    if (s.available !== true || typeof s.paused !== 'boolean') {
      return s.error === 'forbidden' ? 'Служба жалоб: нет доступа' : 'Служба жалоб: нет данных';
    }
    const when = s.pausedAt ? dateTime(s.pausedAt) : '';
    const who = s.pausedBy ? ' · ' + String(s.pausedBy) : '';
    const note = s.note ? ' · ' + String(s.note) : '';
    return s.paused === true
      ? 'Служба жалоб остановлена' + (when ? ' · ' + when : '') + who + note
      : 'Служба жалоб работает';
  }

  // Управление настройками службы жалоб (05.12.2026): режим «2.0 / 1.0»,
  // число одновременных задач, порог автозапуска и галочка «Автоматический
  // разбор выключен». Значения живут на сервере и меняются сразу, без кнопки
  // «сохранить». Жалоба №66 (05.12.2026): это содержимое показывается в
  // отдельном модальном окне за значком-шестерёнкой в верхнем углу блока.
  function settingsControlsHtml(state) {
    const s = state && typeof state === 'object' ? state : {};
    if (typeof s.mode !== 'string') return '';
    const isV2 = s.mode === '2.0';
    const seg = '<span class="bug-pack__mode" data-bug-mode="' + esc(s.mode) + '">' +
      '<button type="button" class="bug-pack__mode-btn' + (isV2 ? ' is-active' : '') + '"' +
      ' data-bug-mode-set="2.0" aria-pressed="' + (isV2 ? 'true' : 'false') + '"' +
      (s.pending ? ' disabled' : '') + '>2.0</button>' +
      '<button type="button" class="bug-pack__mode-btn' + (!isV2 ? ' is-active' : '') + '"' +
      ' data-bug-mode-set="1.0" aria-pressed="' + (!isV2 ? 'true' : 'false') + '"' +
      (s.pending ? ' disabled' : '') + '>1.0</button>' +
      '</span>';
    const capOptions = [1, 2, 3, 4, 5].map(n =>
      '<option value="' + n + '"' + (n === s.agentCap ? ' selected' : '') + '>' + n + '</option>').join('');
    const autoOptions = [0, 3, 5, 10].map(n =>
      '<option value="' + n + '"' + (n === s.autoStart ? ' selected' : '') + '>' +
      (n === 0 ? 'выкл' : n) + '</option>').join('');
    const analysisOff = s.autoAnalysis === false;
    return '<div class="bug-pack__mode-wrap" title="Жалобы 2.0 — параллельные задачи в одном чате; 1.0 — прежняя схема">' +
      '<span class="bug-pack__hint">Режим:</span>' + seg + '</div>' +
      (isV2
        ? '<label class="bug-pack__opt">задач одновременно <select data-bug-cap-set' +
          (s.pending ? ' disabled' : '') + '>' + capOptions + '</select></label>' +
          '<label class="bug-pack__opt" title="Когда готовых жалоб наберётся столько, служба сама поставит их в работу. Выпуск — только вручную по жалобе">автозапуск от <select data-bug-autostart-set' +
          (s.pending ? ' disabled' : '') + '>' + autoOptions + '</select></label>'
        : '') +
      '<label class="bug-pack__analysis"><input type="checkbox" data-bug-autoanalysis-set="1"' +
      (analysisOff ? ' checked' : '') + (s.pending ? ' disabled' : '') + '>' +
      ' Автоматический разбор выключен</label>' +
      // Жалоба №75 (06.12.2026): выпуск — постоянная настройка, а не выбор
      // одной сессии. Включена — все следующие запуски после зелёных проверок
      // выпускают тестовую версию сами; выключена — ждём подтверждения.
      '<label class="bug-pack__release" title="Включено — тестовая версия выпускается сразу после зелёных проверок. Выключено — выпуск ждёт вашего подтверждения">' +
      '<input type="checkbox" data-bug-autorelease-set="1"' +
      (s.autoRelease === true ? ' checked' : '') + (s.pending ? ' disabled' : '') + '>' +
      ' Выпускать тестовую версию сразу</label>';
  }

  // Готовая панель настроек с заголовком и крестиком. Используется как
  // содержимое модального окна (жалоба №66) и остаётся в экспорте для тестов.
  function serviceSettingsHtml(state) {
    const controls = settingsControlsHtml(state);
    if (!controls) return '';
    return '<div class="bug-pack__settings" data-bug-settings>' +
      '<div class="bug-pack__settings-head">' +
      '<b>Настройки службы жалоб</b>' +
      '<button type="button" class="btn btn-secondary btn-small bug-pack__settings-close"' +
      ' data-bug-settings-close="1" aria-label="Закрыть настройки" title="Закрыть">✕</button>' +
      '</div>' +
      controls +
      '</div>';
  }

  // Отдельное модальное окно настроек (жалоба №66, 05.12.2026). Раньше панель
  // раскрывалась прямо под кнопками блока; теперь это самостоятельное окно
  // поверх страницы, как «Прошлые версии». Живёт вне #bugAdminRoot, поэтому
  // перерисовка админки (опрос раз в 5 секунд) его не закрывает.
  function renderSettingsBody(body) {
    if (!body) return;
    const html = settingsControlsHtml(service);
    body.innerHTML = html || '<p class="release-note">Настройки службы жалоб недоступны.</p>';
  }

  function refreshSettingsDialog() {
    const dialog = document.getElementById('bugSettingsDialog');
    if (!dialog) return;
    renderSettingsBody(dialog.querySelector('.bug-settings-body'));
  }

  function openSettingsDialog() {
    if (document.getElementById('bugSettingsDialog')) return;
    const dialog = document.createElement('dialog');
    dialog.id = 'bugSettingsDialog';
    dialog.className = 'release-dialog bug-settings-dialog';
    dialog.setAttribute('aria-labelledby', 'bugSettingsTitle');
    const header = document.createElement('div');
    header.className = 'release-heading';
    const title = document.createElement('h2');
    title.id = 'bugSettingsTitle';
    title.textContent = 'Настройки службы жалоб';
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '×';
    close.setAttribute('aria-label', 'Закрыть настройки');
    close.onclick = () => dialog.close();
    header.append(title, close);
    const body = document.createElement('div');
    body.className = 'release-body bug-settings-body';
    dialog.append(header, body);
    // Управление внутри окна: те же данные-атрибуты, что и раньше, но
    // обработчики свои — окно лежит вне #bugAdminRoot, где живёт делегирование.
    dialog.addEventListener('click', event => {
      const target = event && event.target;
      if (!target || typeof target.closest !== 'function') return;
      const modeBtn = target.closest('[data-bug-mode-set]');
      if (modeBtn) { void setMode(modeBtn.dataset.bugModeSet); return; }
      const analysis = target.closest('[data-bug-autoanalysis-set]');
      if (analysis) { void setMode({ autoAnalysis: analysis.checked !== true }); return; }
      const autoRelease = target.closest('[data-bug-autorelease-set]');
      if (autoRelease) { void setMode({ autoRelease: autoRelease.checked === true }); return; }
      if (target.closest('[data-bug-settings-close]')) { dialog.close(); return; }
    });
    dialog.addEventListener('change', event => {
      const target = event && event.target;
      if (!target || typeof target.closest !== 'function') return;
      const capSelect = target.closest('[data-bug-cap-set]');
      if (capSelect) { void setMode({ agentCap: Number(capSelect.value) }); return; }
      const autoSelect = target.closest('[data-bug-autostart-set]');
      if (autoSelect) { void setMode({ autoStart: Number(autoSelect.value) }); return; }
    });
    dialog.addEventListener('close', () => {
      settingsOpen = false;
      dialog.remove();
    }, { once: true });
    document.body.append(dialog);
    renderSettingsBody(body);
    settingsOpen = true;
    dialog.showModal();
    close.focus();
  }

  // Квадратик Play/Пауза (жалоба №29, 04.12.2026): одно нажатие, подпись — в
  // aria-label и title. Рядом с запуском работы он не должен занимать строку.
  function serviceIconButton(state) {
    const s = state && typeof state === 'object' ? state : {};
    if (s.available !== true || typeof s.paused !== 'boolean') return '';
    const paused = s.paused === true;
    const label = paused ? 'Запустить службу жалоб' : 'Остановить службу жалоб';
    return '<button type="button" class="btn btn-secondary btn-small bug-pack__pause"' +
      (paused ? ' data-bug-service-play="1"' : ' data-bug-service-pause="1"') +
      ' aria-label="' + label + '" title="' + label + '"' +
      (s.pending ? ' disabled' : '') + '>' + (paused ? '▶' : '⏸') + '</button>';
  }

  function packHtmlFor(state, admin, extra) {
    const s = state && typeof state === 'object' ? state : {};
    if (admin !== true) return '';
    const opts = extra && typeof extra === 'object' ? extra : {};
    // Жалоба №83 (06.12.2026): итог массового действия — часть верхнего блока,
    // поэтому он виден и тогда, когда сама служба жалоб недоступна.
    const bulkBlock = opts.bulkResult ? bulkResultHtml(opts.bulkResult) : '';
    if (s.available !== true) return bulkBlock ? '<div class="bug-pack" data-bug-pack>' + bulkBlock + '</div>' : '';
    const svc = opts.service && typeof opts.service === 'object' ? opts.service : null;
    const active = s.active;
    const next = s.next && typeof s.next === 'object' ? s.next : null;
    const running = Boolean(active && active.status === 'running');
    const ready = Number(s.ready) || 0;
    // Пока пачка работает, кнопка не выключается, а ставит следующую пачку в
    // очередь (жалоба №48, 04.12.2026). Очередь одна: вторую не предлагаем.
    const busy = s.pending === true || Boolean(active && active.status === 'queued');
    const canStart = ready > 0 && !busy && !running && s.paused !== true;
    const canQueue = running && !next && ready > 0 && s.pending !== true && s.paused !== true;
    // Жалоба №75 (06.12.2026): включённая настройка «выпускать тестовую версию
    // сразу» видна прямо на кнопке — не нужно открывать шестерёнку, чтобы
    // вспомнить, выпустится ли версия. Подпись в две строки ряд не ломает.
    const releaseOn = Boolean(svc && svc.autoRelease === true);
    const runText = canQueue
      ? (releaseOn ? '⏳ В очередь и выпустить' : '⏳ В очередь')
      : (releaseOn ? '▶ Запустить и выпустить' : '▶ Запустить работу');
    const status = packStatusText(s);
    // Разбор в фоне (05.12.2026): пока жалобы ждут запуска, их причины уже
    // ищутся. Без этой строки владелец видит только «Готовы к работе» и не
    // понимает, что разбор уже идёт и запуск будет быстрее.
    const analysisInfo = opts.analysis && typeof opts.analysis === 'object' ? opts.analysis : null;
    const analysisRow = analysisInfo && (analysisInfo.running || analysisInfo.ready)
      ? '<div class="bug-pack__analysis" data-bug-pack-analysis>' +
        (analysisInfo.running
          ? '<span class="is-running">Разбор в фоне: идёт ' + analysisInfo.running + ' ' + reportsWord(analysisInfo.running) + '</span>'
          : '') +
        (analysisInfo.running && analysisInfo.ready ? ' · ' : '') +
        (analysisInfo.ready
          ? '<span class="is-ready">разбор готов ' + analysisInfo.ready + ' ' + reportsWord(analysisInfo.ready) + '</span>'
          : '') +
        '</div>'
      : '';
    // Жалоба №29: «Остановить» и «Ход работы» стоят в одном ряду с запуском.
    // Состояние службы — строкой выше, чтобы владелец видел, что именно
    // переключает квадратик.
    const serviceRow = svc
      ? '<div class="bug-pack__service" data-bug-service data-bug-pack-service' +
        ' data-bug-service-paused="' + (svc.paused === true ? '1' : '0') + '">' +
        '<span class="bug-pack__service-text">' + esc(serviceStateText(svc)) + '</span>' +
        (svc.pending ? '<span class="bug-pack__hint">переключаю…</span>' : '') +
        (svc.stale ? '<span class="bug-pack__hint">статус не обновлён</span>' : '') +
        '</div>'
      : '';
    return '<div class="bug-pack" data-bug-pack>' +
      '<div class="bug-pack__head">' +
      // Жалоба №35 (04.12.2026): итог «всё обработано» — заголовок самого
      // верхнего блока, а не отдельная карточка ниже. Число готовых и итог не
      // спорят друг с другом: когда всё обработано, готовых быть не может.
      (opts.allDone === true
        ? '<span class="bug-pack__count is-clear" data-bug-pack-count>' +
          '<b>Все жалобы обработаны</b>' +
          '<span>0 текущих · выполненные заявки в архиве</span></span>'
        : '<span class="bug-pack__count" data-bug-pack-count>Готовы к работе: ' + ready + ' ' + reportsWord(ready) + '</span>') +
      // Жалоба №66 (05.12.2026): значок-шестерёнка стоит в правом верхнем углу
      // блока, а не в ряду кнопок. Настройки открываются в отдельном окне.
      (svc
        ? '<button type="button" class="btn btn-secondary btn-small bug-pack__gear" data-bug-settings-open="1"' +
          ' aria-label="Настройки службы жалоб" title="Настройки" aria-haspopup="dialog">⚙</button>'
        : '') +
      (status ? '<span class="bug-pack__state" data-bug-pack-state>' + esc(status) + '</span>' : '') +
      '</div>' +
      serviceRow +
      analysisRow +
      // Жалоба №38 (04.12.2026): «Ход работы сейчас» — тоже в верхнем блоке,
      // одной строкой. Длинный текст уезжает бегущей строкой, высота блока
      // остаётся прежней.
      (Array.isArray(opts.live) ? packLiveHtml(opts.live) : '') +
      // Жалоба №83 (06.12.2026): итог массового действия — в верхнем блоке,
      // рядом с лентой хода работы, а не посреди списка жалоб.
      (opts.bulkResult ? bulkResultHtml(opts.bulkResult) : '') +
      (s.paused ? '<div class="bug-admin-note">Служба жалоб на паузе — сначала нажмите ▶ Запустить.</div>' : '') +
      (s.error ? '<div class="bug-admin-note is-bad">' + esc(s.error) + '</div>' : '') +
      // Жалоба №75 (06.12.2026): выпуск — постоянная настройка в шестерёнке.
      // Когда она включена, подпись кнопки честно говорит, что версия
      // выпустится сама; выключена — прежнее «Запустить работу».
      '<div class="bug-pack__actions">' +
      '<button type="button" class="btn btn-primary btn-small bug-pack__run' +
      (releaseOn ? ' is-release' : '') + '" data-bug-pack-start="1"' +
      (canStart || canQueue ? '' : ' disabled') + '>' +
      '<span class="bug-pack__run-label">' + runText + '</span>' +
      (ready ? '<span class="bug-pack__run-count"> · ' + ready + '</span>' : '') + '</button>' +
      (svc ? serviceIconButton(svc) : '') +
      (next || (active && active.status === 'queued')
        ? '<button type="button" class="btn btn-secondary btn-small bug-pack__cancel" data-bug-pack-cancel="1"' +
          (s.pending ? ' disabled' : '') + '>Отменить' + (next ? ' очередь' : '') + '</button>'
        : '') +
      '</div>' +
      (s.pending ? '<div class="bug-admin-note">отправляю…</div>' : '') +
      '</div>';
  }

  function packHtml(extra) {
    const opts = extra && typeof extra === 'object' ? extra : {};
    return packHtmlFor(pack, isAdmin(), Object.assign({ service: service }, opts));
  }

  // Отправка заявки: одно нажатие — одна заявка. Подтверждение говорит, будет
  // ли публикация: это единственное последствие, которое владелец выбирает
  // галочкой.
  async function startPack() {
    if (pack.pending || pack.available !== true) return;
    const count = Number(pack.ready) || 0;
    const running = Boolean(pack.active && pack.active.status === 'running');
    const next = pack.next && typeof pack.next === 'object' ? pack.next : null;
    // Пока пачка работает, второе нажатие ставит следующую в очередь; третье
    // не нужно — очередь уже занята.
    if (!count || (pack.active && !running) || (running && next)) return;
    const word = reportsWord(count);
    // Жалоба №75 (06.12.2026): выпуск решает постоянная настройка службы.
    // Подтверждение говорит об этом прямо, чтобы нажатие не было сюрпризом.
    const releaseOn = service && service.autoRelease === true;
    const releaseNote = releaseOn
      ? ' После зелёных проверок тестовая версия выпустится сама.'
      : ' Выпуск останется за вами.';
    const ok = await ask(running
      ? 'Поставить в очередь ' + count + ' ' + word + '? Они начнутся сами, когда текущая пачка закончится.' + releaseNote
      : 'Запустить ' + count + ' ' + word + ' в работу?' + releaseNote);
    if (!ok) return;
    pack.pending = true;
    paint();
    try {
      // Тело пустое: выпуск берётся из настройки службы на сервере.
      const payload = await api('POST', '/api/v1/bugs/run', {});
      if (payload && payload.run) {
        pack = payload.queued
          ? Object.assign({}, pack, { next: payload.run, error: '' })
          : Object.assign({}, pack, { active: payload.run, error: '' });
      }
      toast(payload && payload.already
        ? 'Заявка уже стоит в очереди'
        : (payload && payload.queued ? 'Следующая пачка поставлена в очередь' : 'Пачка отправлена в работу'));
    } catch (error) {
      const code = error && error.code;
      if (code === 'forbidden') fail('Запускать работу может только администратор');
      else if (code === 'bug-service-paused') fail('Служба жалоб на паузе — сначала нажмите Play');
      else if (code === 'no-ready-reports') fail('Готовых к работе жалоб нет');
      else if (code === 'bug-runs-unavailable') fail('Нужна миграция 056 — обновите тестовую версию сервера');
      else fail('Не запустилось: ' + (error && error.message ? error.message : 'нет связи'));
    } finally {
      pack.pending = false;
      await load();
    }
  }

  // Отмена возможна только до старта сессии: идущую работу останавливает
  // пауза службы, а не удаление заявки.
  async function cancelPack() {
    if (pack.pending) return;
    const ok = await ask('Снять заявку? Сессия ещё не запускалась, работа не начнётся.');
    if (!ok) return;
    pack.pending = true;
    paint();
    try {
      await api('POST', '/api/v1/bugs/run/cancel', {});
      toast('Заявка снята');
    } catch (error) {
      fail('Не удалось снять заявку: ' + (error && error.message ? error.message : 'нет связи'));
    } finally {
      pack.pending = false;
      await load();
    }
  }

  // ===================== прошлые версии и откат (№50) =====================

  // Состояние отката строкой: идёт или чем кончился прошлый.
  function rollbackStateText(state = rollback) {
    const s = state && typeof state === 'object' ? state : {};
    const active = s.active;
    if (active && active.status) {
      const target = active.version ? ' на ' + active.version : '';
      if (active.status === 'running') return 'Откат' + target + ' идёт';
      return 'Откат' + target + ' в очереди';
    }
    const last = s.last;
    if (!last) return '';
    if (last.status === 'done') return 'Прошлый откат: ' + last.version + ' — канал обновлён';
    if (last.status === 'failed') return 'Прошлый откат не удался' + (last.note ? ' · ' + last.note : '');
    if (last.status === 'cancelled') return 'Прошлый откат снят';
    return '';
  }

  // Кнопка внизу сводки. «В самом низу» — просьба владельца: откат не должен
  // мешать ежедневной работе, но обязан быть под рукой.
  function rollbackHtml(options) {
    const opts = options && typeof options === 'object' ? options : {};
    if (opts.admin !== true) return '';
    const state = rollbackStateText();
    return '<div class="bug-rollback" data-bug-rollback>' +
      '<button type="button" class="btn btn-secondary btn-small" data-bug-rollback-open="1">↩ Прошлые версии</button>' +
      (state ? '<span class="bug-rollback__state" data-bug-rollback-state>' + esc(state) + '</span>' : '') +
      '</div>';
  }

  function rollbackVersions() {
    const list = root.WORKING_TEST_RELEASES;
    return Array.isArray(list) ? list : [];
  }

  // Окно «Прошлые версии»: тот же список, что в истории версий, плюс кнопка
  // «Вернуть». Откат выполняет служба на хосте — без нейросети.
  function openRollbackDialog() {
    if (document.getElementById('bugRollbackDialog')) return;
    const versions = rollbackVersions();
    const dialog = document.createElement('dialog');
    dialog.id = 'bugRollbackDialog';
    dialog.className = 'release-dialog bug-rollback-dialog';
    dialog.setAttribute('aria-labelledby', 'bugRollbackTitle');
    const header = document.createElement('div');
    header.className = 'release-heading';
    const title = document.createElement('h2');
    title.id = 'bugRollbackTitle';
    title.textContent = 'Прошлые версии';
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '×';
    close.setAttribute('aria-label', 'Закрыть прошлые версии');
    close.onclick = () => dialog.close();
    header.append(title, close);
    dialog.append(header);

    const body = document.createElement('div');
    body.className = 'release-body';
    if (!versions.length) {
      const empty = document.createElement('p');
      empty.className = 'release-note';
      empty.textContent = 'Список версий недоступен.';
      body.append(empty);
    }
    const busy = Boolean(rollback.active);
    versions.forEach((release, index) => {
      const section = document.createElement('section');
      section.className = 'bug-rollback-item' + (index === 0 ? ' is-current' : '');
      const head = document.createElement('div');
      head.className = 'bug-rollback-item__head';
      const version = document.createElement('b');
      version.textContent = release.version;
      head.append(version);
      if (release.date) {
        const date = document.createElement('span');
        date.className = 'bug-rollback-item__date';
        date.textContent = release.date;
        head.append(date);
      }
      if (index === 0) {
        const now = document.createElement('span');
        now.className = 'bug-rollback-item__now';
        now.textContent = 'сейчас';
        head.append(now);
      } else {
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'btn btn-secondary btn-small';
        back.textContent = 'Вернуть';
        back.disabled = busy;
        back.dataset.bugRollbackVersion = release.version;
        back.addEventListener('click', () => { void startRollback(release.version, dialog); });
        head.append(back);
      }
      section.append(head);
      const heading = document.createElement('div');
      heading.className = 'bug-rollback-item__title';
      heading.textContent = release.title || '';
      section.append(heading);
      if (Array.isArray(release.items) && release.items.length) {
        const list = document.createElement('ul');
        for (const item of release.items.slice(0, 4)) {
          const li = document.createElement('li');
          li.textContent = item;
          list.append(li);
        }
        section.append(list);
      }
      body.append(section);
    });
    const note = document.createElement('p');
    note.className = 'release-note';
    note.textContent = 'Откат возвращает файлы прошлой сборки в тестовый канал. Он выполняется без нейросети: служба восстанавливает уже проверенные файлы. Рабочая (production) версия не меняется.';
    body.append(note);
    dialog.append(body);
    document.body.append(dialog);
    dialog.addEventListener('close', () => dialog.remove(), {once: true});
    dialog.showModal();
    close.focus();
  }

  // Откат: подтверждение обязательно — приложение у всех обновится назад.
  async function startRollback(version, dialog) {
    if (rollback.pending) return;
    const ok = await ask('Откатить тестовую версию на ' + version + '? Приложение у всех обновится на неё, а текущая сборка останется в истории. Рабочая версия не меняется.');
    if (!ok) return;
    rollback.pending = true;
    try {
      const payload = await api('POST', '/api/v1/bugs/releases/rollback', {version});
      if (dialog && typeof dialog.close === 'function') dialog.close();
      toast(payload && payload.already ? 'Откат уже идёт' : 'Откат на ' + version + ' отправлен');
    } catch (error) {
      const code = error && error.code;
      if (code === 'forbidden') fail('Откатывать версию может только администратор');
      else if (code === 'invalid-rollback-target') fail('Не понял, какую версию вернуть');
      else if (code === 'rollback-unavailable') fail('Нужна миграция 059 — обновите тестовую версию сервера');
      else fail('Не откатилось: ' + (error && error.message ? error.message : 'нет связи'));
    } finally {
      rollback.pending = false;
      await load();
    }
  }

  async function loadRollback() {
    try {
      const payload = await api('GET', '/api/v1/bugs/releases/rollback');
      rollback = Object.assign({}, rollback, {
        available: true,
        active: payload && payload.active && typeof payload.active === 'object' ? payload.active : null,
        last: payload && payload.last && typeof payload.last === 'object' ? payload.last : null,
        error: ''
      });
    } catch (error) {
      rollback = Object.assign({}, rollback, { available: false, error: error && error.code ? error.code : 'network' });
    }
    return rollback;
  }


  // Строка службы в сводке: состояние + Stop/Play. Кнопки — только админу;
  // пока ответа нет, кнопка выключена, а подпись говорит «переключаю…».
  function serviceHtml(state, options) {
    const s = state && typeof state === 'object' ? state : {};
    const opts = options && typeof options === 'object' ? options : {};
    const admin = opts.admin === true;
    if (s.available !== true || typeof s.paused !== 'boolean') {
      return '<div class="bug-admin-worker bug-service" data-bug-service>' +
        '<span class="bug-service__state">' + esc(serviceStateText(s)) + '</span></div>';
    }
    const paused = s.paused === true;
    const text = serviceStateText(s);
    const button = !admin ? ''
      : paused
        ? '<button type="button" class="btn btn-quick btn-small bug-service__act" data-bug-service-play="1"' +
          (s.pending ? ' disabled' : '') + '>▶ Запустить</button>'
        : '<button type="button" class="btn btn-secondary btn-small bug-service__act" data-bug-service-pause="1"' +
          (s.pending ? ' disabled' : '') + '>⏸ Остановить</button>';
    return '<div class="bug-admin-worker bug-service' + (paused ? ' is-down' : '') + '" data-bug-service' +
      ' data-bug-service-paused="' + (paused ? '1' : '0') + '">' +
      '<span class="bug-service__state">' + esc(text) + '</span>' +
      (s.pending ? '<span class="bug-admin-note">переключаю…</span>' : '') +
      (s.stale ? '<span class="bug-admin-note">статус не обновлён</span>' : '') +
      button + '</div>';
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
      const [payload, batches, quarantine, plan, service, runState, events] = await Promise.all([
        api('GET', '/api/v1/bugs?status=' + encodeURIComponent(requestFilter) +
          '&category=' + encodeURIComponent(requestCategory) + '&limit=' + requestLimit),
        loadBatches(),
        // Отсеянный шум: отдельная выдача Task 5. Нет доступа/маршрута — null.
        loadQuarantine(),
        // Счётчик у кнопки «План на будущее» берётся из самого плана, поэтому
        // читаем его вместе со списком. Сбой не ломает жалобы: план пустой.
        loadPlan(),
        // Статус службы (пауза) — отдельный запрос: старый сервер без него не
        // должен ронять список жалоб, а кнопки Stop/Play просто не появятся.
        loadService(),
        // Заявка на ручной запуск пачки (решение владельца 04.12.2026).
        // Старый сервер без маршрута просто не покажет блок запуска.
        loadPack(),
        // Последние события «Хода работы» (жалоба №9): строка состояния в
        // сводке обновляется тем же опросом, что и список.
        loadEvents(),
        // Откат тестовой версии (жалоба №50): состояние кнопки «Прошлые
        // версии». Старый сервер без маршрута просто скроет её.
        loadRollback()
      ]);
      data = {
        worker: payload.worker || null,
        counts: payload.counts || {},
        categories: payload.categories || {},
        reports: Array.isArray(payload.reports) ? payload.reports : [],
        stats: payload.stats || null,
        batches: batches.batches,
        // Готовые жалобы вне итерации: из них владелец выбирает «срочную».
        pending: batches.pending,
        // Авторитетные счётчики из ответа Task 5. Нет полей — остаются null,
        // и сводка честно показывает «—», а не ноль.
        counters: payload.counters && typeof payload.counters === 'object' ? payload.counters : null,
        // Список отсеянного шума: отдельная выдача, иначе поля из основного
        // ответа (если сервер их положит рядом).
        quarantine: quarantine && typeof quarantine === 'object'
          ? quarantine
          : (payload.quarantine && typeof payload.quarantine === 'object'
            ? payload.quarantine
            : (payload.noise && typeof payload.noise === 'object' ? payload.noise : null)),
        events: Array.isArray(events) ? events : []
      };
      pack = packAfterLoad(pack, runState);
      offline = false;
      paint();
      paintBadge();
      // Ссылка из push (жалобы №7–8): открываем нужную карточку, когда данные
      // уже есть. Ошибка ссылки не ломает список.
      void openPendingFocus();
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
  async function loadBatches() {    try {
      const payload = await api('GET', '/api/v1/bugs/batches?limit=10');
      return {
        batches: Array.isArray(payload && payload.batches) ? payload.batches : [],
        pending: Array.isArray(payload && payload.pending) ? payload.pending : []
      };
    } catch (error) {
      return { batches: [], pending: [] };
    }
  }

  // Заявка на ручной запуск пачки (решение владельца 04.12.2026). Сбой или
  // старый сервер без маршрута не ломают жалобы: блок запуска просто скрыт.
  async function loadPack() {
    try {
      return await api('GET', '/api/v1/bugs/run');
    } catch (error) {
      return null;
    }
  }

  // Последние события ленты «Ход работы». Отдельный запрос, потому что лента
  // живёт своим маршрутом; сбой не должен ломать список жалоб. Жалоба №77
  // (05.12.2026): берём 20 событий — таймлайн показывает 5–8, а запас нужен,
  // чтобы повторы одного шага не вытеснили более ранние разные события.
  async function loadEvents() {
    try {
      const payload = await api('GET', '/api/v1/bugs/events?limit=20');
      return Array.isArray(payload && payload.events) ? payload.events : [];
    } catch (error) {
      return [];
    }
  }

  // Ответ GET /api/v1/bugs/run → состояние блока. Галочка «сразу выпустить»
  // сбрасывается, когда заявка закрылась: следующая пачка по умолчанию снова
  // безопасная (без публикации).
  function packAfterLoad(current, payload) {
    const before = current && typeof current === 'object' ? current : {};
    const source = payload && typeof payload === 'object' ? payload : null;
    if (!source) return Object.assign({}, before, { available: false, error: '' });
    const active = source.active && typeof source.active === 'object' ? source.active : null;
    const next = source.next && typeof source.next === 'object' ? source.next : null;
    const wasActive = Boolean(before.active && before.active.runId);
    const shown = next || active;
    return Object.assign({}, before, {
      available: true,
      ready: Number(source.ready) || 0,
      paused: source.paused === true,
      active,
      next,
      last: source.last && typeof source.last === 'object' ? source.last : null,
      error: ''
    });
  }

  // Карантин шума (Task 5): отдельная выдача, только администратору. Сбой или
  // старый сервер не ломают сводку: просто нет списка, а число берётся из
  // counts.quarantined основного ответа.
  async function loadQuarantine() {
    try {
      const payload = await api('GET', '/api/v1/bugs/quarantine?state=quarantined&limit=50');
      return {
        counts: payload && payload.counts && typeof payload.counts === 'object' ? payload.counts : {},
        items: Array.isArray(payload && payload.items) ? payload.items : []
      };
    } catch (error) {
      return null;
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

  // Статус службы (пауза). Отдельный маршрут Task 4; ошибку не показываем как
  // поломку списка: старый сервер или нет доступа — просто нет управления.
  async function loadService() {
    // Идёт переключение — опрос не должен перетереть pending и включить
    // повторное нажатие. После ответа toggleService сам перечитает статус.
    if (service.pending) return service;
    try {
      const payload = await api('GET', '/api/v1/bugs/service');
      service = Object.assign(normalizeServiceState(payload), {
        available: true, pending: false, stale: false, error: null
      });
    } catch (error) {
      const code = error && error.code ? error.code : 'network';
      const known = typeof service.paused === 'boolean';
      service = Object.assign({}, service, {
        pending: false,
        // Уже известное состояние оставляем, но помечаем «не обновлён»;
        // никогда не знали — управление не показываем.
        available: known,
        stale: known,
        error: code
      });
    }
    return service;
  }

  // Переключение паузы. Пока ответа нет — pending, но paused НЕ меняется:
  // видимое состояние переключает только явный ответ сервера, после чего
  // статус перечитывается тем же GET (он и есть источник истины).
  async function toggleService(direction) {
    if (service.pending || service.available !== true) return;
    const next = direction === 'play' ? 'play' : 'pause';
    service = Object.assign({}, service, { pending: true });
    paint();
    let outcome = null;
    try {
      const payload = await api('POST', '/api/v1/bugs/service/' + next,
        next === 'pause' ? { note: '' } : undefined);
      outcome = { ok: true, state: payload };
    } catch (error) {
      outcome = { ok: false, error: error };
      if (error && error.code === 'forbidden') fail('Останавливать службу может только администратор');
      else fail('Служба не переключилась: ' + (error && error.message ? error.message : 'нет связи'));
    }
    service = serviceAfterResponse(service, outcome);
    service = Object.assign({}, service, { pending: false });
    await loadService();
    paint();
  }

  // Переключение режима «Жалобы 2.0 / 1.0» и настроек (05.12.2026). Как и
  // пауза: видимое состояние меняет только явный ответ сервера, после чего
  // статус перечитывается тем же GET. Откат на 1.0 — тоже настройка, без
  // выпуска: прежняя служба остаётся в коде.
  async function setMode(next) {
    if (service.pending || service.available !== true) return;
    const body = {};
    if (next && typeof next === 'object') {
      if (next.mode) body.mode = next.mode;
      if (next.agentCap !== undefined) body.agentCap = Number(next.agentCap);
      if (next.autoStart !== undefined) body.autoStart = Number(next.autoStart);
      if (next.autoAnalysis !== undefined) body.autoAnalysis = next.autoAnalysis === true;
      if (next.autoRelease !== undefined) body.autoRelease = next.autoRelease === true;
    } else if (typeof next === 'string') {
      body.mode = next;
    }
    service = Object.assign({}, service, { pending: true });
    paint();
    refreshSettingsDialog();
    try {
      const payload = await api('POST', '/api/v1/bugs/service/mode', body);
      service = Object.assign({}, service, normalizeServiceState(payload), {
        available: true, pending: false, stale: false, error: null
      });
    } catch (error) {
      if (error && error.code === 'forbidden') fail('Менять режим службы может только администратор');
      else fail('Режим не переключился: ' + (error && error.message ? error.message : 'нет связи'));
      service = Object.assign({}, service, { pending: false });
    }
    await loadService();
    paint();
    refreshSettingsDialog();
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
    // Жалоба №11 (04.12.2026): «выпущена» в списке статусов обещала выпуск,
    // которого не было. В текущем списке статус released значит «ждёт выпуска»,
    // поэтому и число берём из awaitingRelease, а не из общего released.
    const countOf = key => (key === 'released' && counts.awaitingRelease !== undefined
      ? counts.awaitingRelease : counts[key]);
    return '<label class="bug-admin-filter">' +
      '<span>Статус</span>' +
      '<select class="bug-admin-select" data-bug-filter-select aria-label="Фильтр по статусу жалоб">' +
      option('all', 'Все', total) +
      STATUS_ORDER.map(key => option(key, STATUS_LABELS[key], countOf(key))).join('') +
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
    // Жалоба №47 (04.12.2026): к жалобе может быть приложен скриншот. Показываем
    // его картинкой, а не текстом: владельцу нужно увидеть место, о котором
    // говорят. Принимаем только data URL картинки и не больше 24 КБ — тот же
    // предел, что у сервера; чужую строку в src не пускаем.
    const shot = typeof tech.shot === 'string' && tech.shot.length <= 24 * 1024 &&
      /^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(tech.shot) ? tech.shot : '';
    const shotNote = shot && typeof tech.shotNote === 'string' ? tech.shotNote.slice(0, 60) : '';
    const shotHtml = shot
      ? '<div class="bug-admin-shot"><b>Скриншот' + (shotNote ? ' · ' + esc(shotNote) : '') + '</b>' +
        '<img src="' + shot + '" alt="Скриншот жалобы" loading="lazy"></div>'
      : '';
    return shotHtml + 'Версия ' + esc(version) + ' · сборка ' + esc(build) + ' · экран ' + esc(screen) + ' · роль ' + esc(role) +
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
    } else if (report.work_state === 'idle' && (status === 'working' || status === 'analysis')) {
      // Владелец нажал «Запустить работу», но сессии ещё нет: задача ждёт
      // службу. Раньше карточка молчала, и зависшая задача 54 выглядела как
      // идущая работа (жалоба №55, 05.12.2026).
      text = 'Ждёт запуска работы — служба ещё не взяла задачу';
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
      // Жалоба №11 (04.12.2026): номер подготовленной версии не должен
      // выглядеть выпущенным. Пока публикация не подтверждена, пишем прямо,
      // что версия ещё не вышла.
      const published = publishedInfo(report);
      lines.push((published ? 'Версия ' : 'Версия ещё не выпущена: ') +
        (candidate.version || '—') + ' · сборка ' + (candidate.build || '—'));
    }
    if (!lines.length) return '';
    return '<div class="bug-admin-candidate"><b>Что подготовлено</b><div>' + esc(lines.join('\n')) + '</div></div>';
  }

  // Решение владельца и состояние работы: видно, кто и когда нажал и что
  // именно решил — в том числе при возврате на доработку.
  function decisionHtml(report) {
    const decision = report.decision && typeof report.decision === 'object' ? report.decision : null;
    const rows = [];
    // Разбор причины показывается отдельным блоком (analysisHtml): владелец
    // видит состояние, причину, план и файлы, а не одну строку.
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
      fieldHtml = '<input type="text" class="form-control" data-bug-field="note" value="' + esc(editor.note) + '" placeholder="Что доработать (уйдёт в ту же сессию)" maxlength="1000">';
    } else if (kind === 'done') {
      runLabel = '✓ Сделано';
      fieldHtml = '<input type="text" class="form-control" data-bug-field="note" value="' + esc(editor.note) + '" placeholder="Комментарий (необязательно)" maxlength="1000">';
    } else if (kind === 'comment') {
      // Комментарий владельца (решение владельца 02.12.2026): служба заново
      // разбирает жалобу с его учётом, поэтому поле обязательное.
      runLabel = 'Сохранить';
      fieldHtml = '<input type="text" class="form-control" data-bug-field="note" value="' + esc(editor.note) + '" placeholder="Что изменить или добавить (служба перечитает жалобу)" maxlength="1000">';
    } else if (kind === 'reject') {
      runLabel = 'Отклонить';
      fieldHtml = '<input type="text" class="form-control" data-bug-field="note" value="' + esc(editor.note) + '" placeholder="Почему не будем делать (обязательно)" maxlength="1000">';
    } else if (kind === 'cancel') {
      // Отмена жалобы (решение владельца 02.12.2026): причина необязательна —
      // жалоба просто уходит в архив, а работа по ней останавливается.
      runLabel = '✕ Отменить жалобу';
      fieldHtml = '<input type="text" class="form-control" data-bug-field="note" value="' + esc(editor.note) + '" placeholder="Почему отменяем (необязательно)" maxlength="1000">';
    } else if (kind === 'duplicate') {
      runLabel = 'Дубль';
      fieldHtml = '<input type="text" class="form-control" data-bug-field="duplicateOf" value="' + esc(editor.duplicateOf) + '" placeholder="Номер жалобы-дубля, например 12" maxlength="80">';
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
      '<button type="button" class="btn btn-secondary btn-small" data-bug-edit-cancel="1" data-bug-run="' + esc(kind) + '" data-bug-id="' + esc(id) + '">Отмена</button>' +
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

  // Архив — это закрытый статус, дата закрытия или подтверждённый выпуск.
  // Жалоба №6 (04.12.2026): старые выпуски не проставляли archived_at, и
  // опубликованная жалоба оставалась в текущих. Признак публикации (publish
  // done) — такой же авторитетный, как дата: выпущенное в текущих не висит.
  function isArchivedReport(report) {
    if (!report) return false;
    const status = String(report.status || '');
    return Boolean(report.archived_at) || ARCHIVED_STATUSES.includes(status) || Boolean(publishedInfo(report));
  }

  // Стадии живых участников группы. Сервер меняет статус всем сразу, поэтому
  // кнопка доступна, только когда она подходит каждому участнику. Раньше
  // карточка смотрела на одну ведущую жалобу: №5 «ждёт решения», а №6 и №7
  // ещё «в работе» — и «Доработать» падало с «жалоба на другой стадии».
  function liveStatuses(report, group) {
    const own = String(report.status || 'new');
    if (!group) return [own];
    const list = group.members
      .filter(member => !isArchivedReport(member))
      .map(member => String(member.status || 'new'));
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
    if (isArchivedReport(report)) return ['restore'];
    // Отсеянная как шум запись не идёт по обычному пути: у неё отдельное
    // действие возврата, и только если сервер его поддерживает.
    if (quarantineInfo(report)) return [];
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

  // Публикация подтверждена службой: «выпущено» пишем только тогда, когда
  // служба сама сказала done и назвала версию (жалоба №10). Пока выпуск ждёт
  // или собирается, карточка не имеет права называть жалобу исправленной.
  function publishedInfo(report) {
    const direct = report && report.publish && typeof report.publish === 'object' ? report.publish : null;
    const decision = report && report.decision && typeof report.decision === 'object' ? report.decision : null;
    const publish = direct || (decision && decision.publish && typeof decision.publish === 'object' ? decision.publish : null);
    if (!publish) return null;
    const done = publish.state === 'done' || publish.done === true;
    if (!done) return null;
    return Object.assign({}, publish, { state: 'done' });
  }

  // Название статуса в шапке карточки. «Выпущена» — только когда публикация
  // действительно прошла: иначе шапка врала бы так же, как раньше кнопка.
  // Последняя стадия карточки (жалоба №71, 05.12.2026). Владелец: «когда статус
  // "Проверено" — он дышит, а когда "Разбор готов" — ничего не происходит».
  // Анимация должна показывать именно последнюю стадию, и она должна быть одна:
  // пока идёт разбор — крутится метка разбора, а статус молчит; разбор готов —
  // дышит метка разбора; разбора нет или он не удался — дышит статус, как раньше.
  function displayStage(report) {
    const status = String(report && report.status || 'new');
    if (status !== 'checked') return status;
    const analysis = String(report && report.analysis_state || '');
    if (analysis === 'running') return 'analysis';
    if (analysis === 'ready') return 'analysis-ready';
    return 'checked';
  }

  // Предварительный разбор виден в свёрнутом списке (05.12.2026). Владелец
  // включил автоматический разбор, разбор прошёл, но карточка по-прежнему
  // показывала только «проверена»: состояние разбора читалось лишь внутри
  // раскрытой карточки, и казалось, что разбор не включается. Отдельная метка
  // рядом со статусом отвечает на вопрос «разбор был или нет» без раскрытия.
  function analysisBadgeHtml(report) {
    const state = String(report && report.analysis_state || '');
    // Жалоба №71: метка разбора — последняя стадия только у проверенной
    // жалобы. Если работа уже идёт, дышит статус «в работе», а метка молчит.
    const settled = String(report && report.status || '') !== 'checked' ? ' is-settled' : '';
    if (state === 'running') {
      // Сколько уже идёт: полный разбор субагентом занимает минуты, и без
      // времени непонятно, работает он или повис.
      const since = timeOf(report.analysis_started_at);
      const minutes = since ? Math.max(0, Math.floor((Date.now() - since) / 60000)) : 0;
      return '<span class="bug-admin-analysis is-running' + settled + '">разбор идёт' +
        (minutes >= 1 ? ' · ' + minutes + ' мин' : '') + '</span>';
    }
    if (state === 'ready') {
      const at = timeOf(report.analysis_at);
      return '<span class="bug-admin-analysis is-ready' + settled + '">разбор готов' +
        (at ? ' · ' + hhmm(at) : '') + '</span>';
    }
    if (state === 'failed') return '<span class="bug-admin-analysis is-failed' + settled + '">разбор не удался</span>';
    return '';
  }

  // Сколько жалоб сейчас в фоновом разборе и сколько уже разобрано (05.12.2026).
  // Считаем только проверенные жалобы: остальные ещё не дошли до разбора.
  function analysisCounts(reports) {
    const list = Array.isArray(reports) ? reports : [];
    let running = 0;
    let ready = 0;
    for (const report of list) {
      if (!report || String(report.status || '') !== 'checked') continue;
      if (report.analysis_state === 'running') running += 1;
      else if (report.analysis_state === 'ready') ready += 1;
    }
    return { running, ready };
  }

  // Подробности разбора в раскрытой карточке (05.12.2026). Владелец просил
  // понятные уведомления: видно не только «причина найдена», но и что именно
  // нашли, что собираются править, в каких файлах и насколько уверены.
  function analysisHtml(report) {
    const state = String(report && report.analysis_state || '');
    if (!state) return '';
    const analysis = report.analysis && typeof report.analysis === 'object' ? report.analysis : null;
    const started = timeOf(report.analysis_started_at);
    const done = timeOf(report.analysis_at);
    const head = state === 'running'
      ? 'Разбор причины: идёт в фоне' + (started ? ' с ' + hhmm(started) : '') +
        ' — полный разбор кода субагентом, обычно 2–5 минут'
      : state === 'ready'
        ? 'Разбор причины: готов' + (done ? ' · ' + dateTime(done) : '') +
          ' — причина уже найдена, при запуске сразу начнётся правка'
        : 'Разбор причины: не удался' + (done ? ' · ' + dateTime(done) : '') +
          ' — при запуске причину будет искать обычный разбор пачки';
    const rows = [head];
    if (analysis && analysis.cause) rows.push('Что нашли: ' + analysis.cause);
    if (analysis && analysis.plan) rows.push('План правки: ' + analysis.plan);
    if (analysis && Array.isArray(analysis.files) && analysis.files.length) {
      rows.push('Файлы: ' + analysis.files.join(', '));
    }
    if (analysis && analysis.confidence) {
      const label = { high: 'высокая', medium: 'средняя', low: 'низкая' }[analysis.confidence] || analysis.confidence;
      rows.push('Уверенность разбора: ' + label);
    }
    return '<div class="bug-admin-meta bug-admin-analysis-block is-' + esc(state) + '">' +
      esc(rows.join('\n')) + '</div>';
  }

  function statusLabel(report) {
    const status = String(report.status || 'new');
    const published = publishedInfo(report);
    // Жалоба №10: везде, где показана жалоба, видно, что она исправлена и в
    // какой версии вышла. Это важнее формального статуса строки.
    if (published) return 'исправлена · ' + (published.version || 'версия выпущена');
    if (status === 'released') {
      const publish = report.publish && typeof report.publish === 'object' ? report.publish : null;
      if (!publish || publish.state === 'none') return 'выпуск запрошен';
      if (publish.state === 'failed') return 'выпуск не удался';
      if (publish.state === 'waiting') return 'выпуск ждёт';
      return 'выпускается';
    }
    return STATUS_LABELS[status] || status;
  }

  // Итог работ первым текстом карточки (жалоба №6): владелец открывает архив и
  // сразу читает, что было заявлено и что сделано. Вердикт, шаги и служебные
  // поля остаются ниже — они нужны для разбора, а не для первого взгляда.
  function outcomeHtml(report) {
    const status = String(report && report.status || '');
    const archived = isArchivedReport(report);
    const published = publishedInfo(report);
    if (!published && !archived) return '';
    const message = String(report.message || '').replace(/^\[авто\]\s*/i, '').trim();
    const asked = message.length > 220 ? message.slice(0, 219).trimEnd() + '…' : message;
    const candidate = report.candidate && typeof report.candidate === 'object' ? report.candidate : {};
    const done = String(candidate.summary || '').trim() ||
      (published ? 'исправлено и выпущено' : String(report.archive_note || report.work_note || 'закрыта').trim());
    const lines = [];
    if (asked) lines.push('<div class="bug-admin-outcome__asked"><b>Заявлено:</b> ' + esc(asked) + '</div>');
    lines.push('<div class="bug-admin-outcome__done"><b>Сделано:</b> ' + esc(done) + '</div>');
    if (published) {
      const parts = [];
      if (published.version) parts.push('версия ' + published.version);
      if (published.build) parts.push('сборка ' + published.build);
      if (published.at) parts.push(dateTime(timeOf(published.at)));
      if (parts.length) lines.push('<div class="bug-admin-outcome__release">Исправлена, выпущена: ' +
        esc(parts.join(' · ')) + '</div>');
    }
    return '<div class="bug-admin-outcome">' +
      '<div class="bug-admin-outcome__title">' + (published ? 'Исправлено и выпущено' : 'Закрыто') + '</div>' +
      lines.join('') + '</div>';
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

  // Повтор: видно, сколько раз приходил тот же текст. Поле приходит из ответа
  // Task 5; без него строки нет.
  function repeatHtml(report) {
    const repeat = repeatInfo(report);
    if (!repeat) return '';
    return '<div class="bug-admin-meta bug-admin-repeat">Повтор: ' + repeat.count + ' раз' +
      (repeat.last ? ' · последний ' + dateTime(repeat.last) : '') + '</div>';
  }

  // Карантин: причина, источник и исходная жалоба. Возврат — только админу и
  // только когда сервер сам назвал операцию возврата.
  function quarantineHtml(report) {
    const info = quarantineInfo(report);
    if (!info) return '';
    const rows = [];
    if (info.reason) rows.push('Причина: ' + info.reason);
    if (info.source) rows.push('Источник: ' + info.source);
    if (info.original) rows.push('Исходная жалоба: №' + info.original);
    const restore = info.restorable && isAdmin()
      ? '<div class="bug-admin-actions"><button type="button" class="btn btn-quick btn-small"' +
        ' data-bug-action="quarantineRestore" data-bug-id="' + esc(reportIdOf(report)) + '">Вернуть в работу</button></div>'
      : '';
    return '<div class="bug-admin-quarantine"><b>Отсеяно как шум</b>' +
      (rows.length ? '<div>' + esc(rows.join('\n')) + '</div>' : '') + restore + '</div>';
  }

  function itemHtml(report, forceOpen, selectable) {
    const id = reportIdOf(report);
    const status = String(report.status || 'new');
    const isOpen = forceOpen === true || expanded.has(id);
    const number = reportNumber(report);
    const message = String(report.message || '');
    // В заголовке карточки — краткий диагноз, если он есть: техметку
    // авто-сигнала «[авто]» не показываем (жалоба №34).
    const diagnosis = report && report.diagnosis && typeof report.diagnosis === 'object' ? report.diagnosis : {};
    const headline = String(diagnosis.what || message).replace(/^\[авто\]\s*/i, '').trim();
    const short = headline.length > 90 ? headline.slice(0, 90) + '…' : headline;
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
    // Жалобы №36 и №37 (04.12.2026): категория и статус — цветной полосой
    // сверху карточки, а чекбокс массового выбора — там же рядом с номером.
    // Раньше чекбокс стоял отдельной колонкой снаружи и сужал карточку.
    const badges =
      (CATEGORY_LABELS[report.category] ? '<span class="bug-admin-category is-' + esc(report.category) + '">' +
        esc(CATEGORY_LABELS[report.category]) + '</span>' : '') +
      // Жалоба №71: если разбор — последняя стадия, статус «проверена» уже не
      // последний и не должен дышать (is-settled гасит пульсацию).
      '<span class="bug-admin-status is-' + esc(status) +
        (displayStage(report) !== status ? ' is-settled' : '') + '">' + esc(statusLabel(report)) + '</span>' +
      analysisBadgeHtml(report);
    const selectHtml = selectable === true && id
      ? '<label class="bug-dash-select" title="Выбрать жалобу">' +
        '<input type="checkbox" data-bug-select="' + esc(id) + '"' + (selected.has(id) ? ' checked' : '') +
        ' aria-label="' + esc('Выбрать жалобу ' + (number ? '№' + number : id)) + '">' +
        '</label>'
      : '';
    // Чекбокс стоит вплотную к номеру жалобы: «☐ №35 · баг · ждёт решения».
    // Верхняя полоса есть у каждой карточки: номер, метки и выбор всегда сверху,
    // чтобы список читался одинаково (жалобы №36, №37).
    const topBadges = '<div class="bug-admin-item__top">' + selectHtml + numberHtml +
      '<div class="bug-admin-item__badges">' + badges + '</div></div>';
    const head =
      '<button type="button" class="bug-admin-item__head" data-bug-toggle="' + esc(id) + '" aria-expanded="' + (isOpen ? 'true' : 'false') + '">' +
      (others.length ? '<span class="bug-admin-group">· вместе с ' + esc(others.join(', ')) + '</span>' : '') +
      // Сбой приложения (кнопка «Отправить разработчику») помечаем ⚠️, чтобы
      // не путать с жалобами людей (договор п. 1.1).
      (report.kind === 'error' ? '<span class="bug-admin-kind" title="сбой приложения">⚠️ сбой приложения</span>' : '') +
      '<span class="bug-admin-meta">' + esc(dateTime(timeOf(report.created_at || report.createdAt))) + '</span>' +
      '<span class="bug-admin-item__text">' + esc(short) + '</span>' +
      '</button>';
    if (!isOpen) return '<div class="bug-admin-item">' + topBadges + head + '</div>';
    const author = String(report.author_name || '—') + (report.author_role ? ' (' + report.author_role + ')' : '');
    const referrer = report.referrer_name ? ' · привёл: ' + report.referrer_name : '';
    // Жалоба №39 (04.12.2026): сначала вердикт проверки, потом оригинальный
    // текст. Шаги, выпуск и решение — ниже: они нужны для разбора, а не для
    // первого взгляда. У группы — общий вердикт, затем тексты участников.
    const main = group
      ? groupVerdictHtml(group) + analysisHtml(report) + memberVerdictsHtml(group) + groupMembersHtml(group) +
        workStepsHtml(report) + publishHtml(report) + candidateHtml(report) + decisionHtml(report)
      : ownerQuestionHtml(report) + verdictHtml(report) + analysisHtml(report) +
        '<div class="bug-admin-meta">Автор: ' + esc(author) + esc(referrer) + '</div>' +
        '<div class="bug-admin-text">' + esc(message) + '</div>' +
        (report.expected ? '<div class="bug-admin-text"><b>Ожидал:</b> ' + esc(report.expected) + '</div>' : '') +
        notesHtml(report) +
        workStepsHtml(report) + publishHtml(report) + candidateHtml(report) + decisionHtml(report);
    // Жалоба №39: техническая информация не мешает читать карточку — она
    // свёрнута под «Подробнее» и раскрывается нажатием.
    const more = techHtml(report) || stepsHtml(report) || valueHtml(report) || report.duplicate_of;
    const body =
      '<div class="bug-admin-item__body">' +
      outcomeHtml(report) +
      repeatHtml(report) +
      quarantineHtml(report) +
      main +
      actionsHtml(report, id, group) +
      (more
        ? '<details class="bug-admin-more"><summary>Подробнее</summary>' +
          '<div class="bug-admin-tech">' + techHtml(report) + '</div>' +
          stepsHtml(report) +
          valueHtml(report) +
          (report.duplicate_of ? '<div class="bug-admin-meta">Дубль: ' + esc(report.duplicate_of) + '</div>' : '') +
          '</details>'
        : '') +
      '</div>';
    return '<div class="bug-admin-item">' + topBadges + head + body + '</div>';
  }

  function statTile(label, value) {
    return '<div class="bug-admin-stat">' + esc(label) + '<b>' + (Number(value) || 0) + '</b></div>';
  }

  function ratingHtml(title, rows) {
    const list = Array.isArray(rows) ? rows : [];
    if (!list.length) return '<div class="bug-admin-note">' + esc(title) + ': пока пусто.</div>';
    const head = '<tr><th>Кто нашёл</th><th>Жалоб</th><th>Подтв.</th><th>Выпущено</th></tr>';
    const body = list.map(row => {
      if (!row || typeof row !== 'object') return '';
      const name = esc(row.name || row.uid || '—');
      return '<tr><td>' + name + '</td><td>' + (Number(row.reports) || 0) + '</td><td>' + (Number(row.confirmed) || 0) +
        '</td><td>' + (Number(row.released) || 0) + '</td></tr>';
    }).join('');
    return '<div class="bug-admin-note">' + esc(title) + '</div><table class="bug-admin-rating">' +
      '<thead>' + head + '</thead><tbody>' + body + '</tbody></table>';
  }

  function statsHtml(stats) {
    if (!stats || typeof stats !== 'object') return '';
    // Монет в статистике нет (решение владельца 02.12.2026): считаем этапы.
    // Жалоба №11 (04.12.2026): «Выпущено» — только подтверждённые публикации.
    // Ждущие выпуска считаются отдельной плиткой, иначе счётчик врал бы, как
    // раньше: публикации нет, а число выпущенных растёт.
    const published = stats.published !== undefined ? stats.published : stats.released;
    const awaiting = stats.awaitingRelease;
    return '<div class="bug-admin-stats">' +
      statTile('Всего', stats.total) + statTile('Подтверждено', stats.confirmed) +
      statTile('В работе', stats.working) + statTile('Ждут решения', stats.waiting) +
      statTile('Выпущено', published) +
      (awaiting !== undefined ? statTile('Ждёт выпуска', awaiting) : '') +
      statTile('В архиве', stats.archived) +
      '</div>' +
      ratingsHtml(stats);
  }

  // Рейтинг авторов. Отдельно от плиток, потому что это не числа сводки, а
  // таблица (жалоба №29: плитки слились с числами). Второй рейтинг «Кто довёл
  // до выпуска» убран: те же люди и те же числа повторялись дважды
  // (жалоба №60, 05.12.2026).
  function ratingsHtml(stats) {
    if (!stats || typeof stats !== 'object') return '';
    return ratingHtml('Кто нашёл', stats.authors);
  }

  // Шапка раздела: кнопка «Ход работы» (если её нет в блоке запуска) и тихая
  // пометка «нет связи» — она не перекрывает список и не мешает читать.
  function barHtml(options) {
    const opts = options && typeof options === 'object' ? options : {};
    return '<div class="bug-admin-bar">' +
      (opts.events === false ? ''
        : '<button type="button" class="btn btn-secondary btn-small" data-bug-events-open="1">Ход работы</button>') +
      '<span class="bug-admin-offline" data-bug-offline' + (offline ? '' : ' hidden') + '>нет связи</span>' +
      '</div>';
  }

  // Жалоба №34 (04.12.2026): в сводке та же карточка, что и в полном списке —
  // номер, цветной статус, дата, метка баг/предложение, вердикт. Клик по
  // заголовку раскрывает её на месте: второго экрана для одной жалобы нет.
  // Жалоба №37: чекбокс массового выбора встроен внутрь карточки, поэтому она
  // больше не сужается отдельной колонкой.
  function dashboardCard(report, selectable) {
    return itemHtml(report, false, selectable === true);
  }

  // Плитка счётчика. null — «—», а не 0: сервер ещё не отдал число.
  function counterTile(label, value) {
    const known = value !== null && value !== undefined;
    return '<div class="bug-dash-counter' + (known ? '' : ' is-unknown') + '">' +
      '<b>' + (known ? Number(value) : '—') + '</b><span>' + esc(label) + '</span></div>';
  }

  function countersHtml(counters) {
    return '<div class="bug-dash-counters" aria-label="Счётчики жалоб">' +
      counterTile('всего уникальных', counters.unique) +
      counterTile('от людей', counters.human) +
      counterTile('авто', counters.auto) +
      counterTile('новые', counters.new) +
      '</div>';
  }

  // Жалоба №29 (04.12.2026): сверху был блок «всего уникальных / от людей /
  // авто / новые», внизу — семь плиток статистики и ещё блок ссылок. Владелец
  // читал одни и те же числа трижды. Теперь одно компактное поле чисел и
  // ссылок: плитки-«чипы» переносятся по строкам, но это один блок.
  function summaryChip(label, value, extra) {
    const known = value !== null && value !== undefined;
    return '<span class="bug-dash-chip' + (known ? '' : ' is-unknown') + (extra || '') + '">' +
      '<b>' + (known ? Number(value) : '—') + '</b>' + esc(label) + '</span>';
  }

  function summaryHtml(counters, stats, counts, planState, total) {
    const c = counters && typeof counters === 'object' ? counters : {};
    const s = stats && typeof stats === 'object' ? stats : {};
    const n = counts && typeof counts === 'object' ? counts : {};
    const published = s.published !== undefined ? s.published : s.released;
    const planCounts = planState && planState.counts && typeof planState.counts === 'object'
      ? planState.counts : {};
    const planLive = (Number(planCounts.planned) || 0) + (Number(planCounts.working) || 0);
    const archived = firstCount(s.archived, n.archive);
    return '<div class="bug-dash-summary" data-bug-summary>' +
      '<div class="bug-dash-summary__head"><h2>Сводка жалоб</h2>' +
      '<span class="bug-dash-summary__total"><b>' + (total === null || total === undefined ? '—' : Number(total)) +
      '</b>всего</span></div>' +
      '<div class="bug-dash-chips" aria-label="Счётчики жалоб">' +
      summaryChip('уникальных', c.unique) +
      summaryChip('от людей', c.human) +
      summaryChip('авто', c.auto) +
      summaryChip('новые', c.new) +
      '<button type="button" class="bug-dash-chip is-plan" data-bug-category="plan"' +
      ' data-bug-plan-open="dashboard" title="Пожелания на будущее: один растущий список">' +
      '<b>' + planLive + '</b>План на будущее</button>' +
      summaryChip('в работе', s.working) +
      summaryChip('ждут решения', s.waiting) +
      summaryChip('выпущено', published) +
      summaryChip('ждёт выпуска', s.awaitingRelease) +
      summaryChip('в архиве', archived) +
      '</div>' +
      '<div class="bug-dash-links">' +
      '<button type="button" class="bug-dashboard__list" data-dash-list="1">Все жалобы и фильтры</button>' +
      '<button type="button" class="bug-dashboard__list" data-dash-filter="archive">Архив · ' +
      (archived === null ? '—' : archived) + '</button>' +
      '</div></div>';
  }

  // Отдельная полка шума/карантина. Не сливается с «другими открытыми»: это
  // не рабочая жалоба, а отсеянная запись. Список раскрывается по нажатию
  // (details — клавиатура и экранный диктор работают без скрипта), причина и
  // источник видны, возврат — только администратору.
  function noiseHtml(count, items, admin) {
    const known = count !== null && count !== undefined;
    const list = Array.isArray(items) ? items : [];
    const rows = list.map(item => {
      if (!item || typeof item !== 'object') return '';
      const number = firstCount(item.number);
      const reason = String(item.reason || '').trim();
      const source = String(item.source || '').trim();
      const text = String(item.originalMessage || '').trim();
      const repeat = repeatInfo(item);
      const meta = [];
      if (reason) meta.push('Причина: ' + reason);
      if (source) meta.push('Источник: ' + (source === 'auto' ? 'автоловля' : source === 'manual' ? 'ручная' : source));
      if (repeat) meta.push('Повтор: ' + repeat.count + ' раз');
      const restore = admin === true && item.state === 'quarantined'
        ? '<div class="bug-admin-actions"><button type="button" class="btn btn-quick btn-small"' +
          ' data-bug-action="quarantineRestore" data-bug-id="' + esc(item.reportId || '') + '">Вернуть в работу</button></div>'
        : '';
      return '<div class="bug-dash-noise__item">' +
        '<div class="bug-admin-meta"><b>' + (number !== null ? '№' + number : 'шум') + '</b></div>' +
        (text ? '<div class="bug-admin-text">' + esc(text) + '</div>' : '') +
        (meta.length ? '<div class="bug-admin-meta">' + esc(meta.join(' · ')) + '</div>' : '') +
        restore + '</div>';
    }).join('');
    const body = list.length
      ? '<div class="bug-dash-noise__list">' + rows + '</div>'
      : '<div class="bug-dash-empty">' + (known ? 'Отсеянных записей нет' : 'Список недоступен') + '</div>';
    return '<details class="bug-dash-noise" data-dash-noise="' + (known ? '1' : '0') + '">' +
      '<summary class="bug-dash-noise__head">' +
      '<span class="bug-dash-noise__title">Отсеяно / шум</span>' +
      '<span class="bug-dash-noise__count">' + (known ? Number(count) : '—') + '</span>' +
      '</summary>' +
      (known ? '' : '<div class="bug-admin-note">нет данных от сервера</div>') +
      body +
      '</details>';
  }

  // Строка состояния «что происходит сейчас» (жалоба №9). Показывает последнее
  // по времени событие службы простыми словами: время и краткое описание.
  // Это не дубль ленты «Ход работы», а её свежая строка прямо в сводке.
  // Текст последнего события службы. Один источник для строки в сводке и
  // строки в верхнем блоке запуска (жалоба №38).
  function liveText(events) {
    const list = Array.isArray(events) ? events : [];
    const last = list
      .filter(event => event && event.title)
      .sort((a, b) => timeOf(b.at) - timeOf(a.at))[0] || null;
    return last
      ? '<b>' + hhmm(timeOf(last.at)) + '</b> · ' + esc(String(last.title)) +
        (last.detail ? ' — ' + esc(String(last.detail)) : '')
      : 'Пока событий нет';
  }

  // «Ход работы» в верхнем блоке запуска (жалоба №77, 05.12.2026). Раньше это
  // была бегущая строка с одним событием — читать историю было нельзя. Теперь
  // таймлайн из 5–8 последних событий: время, что случилось и этап. Кнопка
  // «Ход работы» из блока убрана: её место занял таймлайн.
  const TIMELINE_LIMIT = 6;
  // Этап события: поле stage («edit» → «правка») или заголовок «Шаг: тесты».
  function stageLabelOf(event) {
    const key = String(event && event.stage || '');
    const found = WORK_STAGES.find(stage => stage.key === key);
    if (found) return found.label;
    const match = String(event && event.title || '').match(/^Шаг:\s*(.+)$/);
    return match ? match[1] : '';
  }
  function packLiveHtml(events) {
    const list = Array.isArray(events) ? events : [];
    // Свежие сверху. Повтор «время + заголовок» не дублируем: служба пишет
    // шаг по каждой жалобе пачки, и один шаг не должен занять весь таймлайн.
    const seen = new Set();
    const rows = [];
    const sorted = list.filter(event => event && event.title)
      .sort((a, b) => timeOf(b.at) - timeOf(a.at));
    for (const event of sorted) {
      const stamp = hhmm(timeOf(event.at));
      const title = String(event.title);
      const key = stamp + '|' + title;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({ event, title, stamp });
      if (rows.length >= TIMELINE_LIMIT) break;
    }
    // «Вся история» — тонкая ссылка в шапке таймлайна, а не отдельная кнопка
    // в ряду действий: место в ряду отдано запуску и паузе (жалоба №77).
    const head = '<div class="bug-pack__timeline-head">' +
      '<span>Ход работы</span>' +
      '<button type="button" class="bug-pack__timeline-more" data-bug-events-open="1">вся история →</button>' +
      '</div>';
    if (!rows.length) {
      return '<div class="bug-pack__timeline" data-bug-live>' + head +
        '<div class="bug-pack__tl-empty">Пока событий нет</div></div>';
    }
    const items = rows.map(({ event, title, stamp }) => {
      const stage = stageLabelOf(event);
      return '<li class="bug-pack__tl-item">' +
        '<span class="bug-pack__tl-time">' + stamp + '</span>' +
        '<span class="bug-pack__tl-title">' + esc(title) + '</span>' +
        (stage ? '<span class="bug-pack__tl-stage">' + esc(stage) + '</span>' : '') +
        '</li>';
    }).join('');
    return '<div class="bug-pack__timeline" data-bug-live aria-live="polite">' + head +
      '<ol class="bug-pack__timeline-list">' + items + '</ol></div>';
  }

  function liveHtml(events) {
    return '<div class="bug-dash-live" aria-live="polite">' +
      '<span class="bug-dash-live__label">Ход работы сейчас</span>' +
      '<span class="bug-dash-live__text" data-bug-live>' + liveText(events) + '</span>' +
      '</div>';
  }

  // Верхняя плашка «Ждут выпуска» (жалоба №17, 04.12.2026). Раньше ждущие
  // выпуска терялись среди плиток и секций, и владелец не видел, что от него
  // ждут решения. Плашка стоит первой и называет точное число; кнопка
  // «Выпустить» отправляет все готовые жалобы одной операцией.
  function releaseAlertHtml(stats, counts, groups, admin) {
    const s = stats && typeof stats === 'object' ? stats : {};
    const c = counts && typeof counts === 'object' ? counts : {};
    const ready = firstCount(s.waiting, c.ready, groups && groups.action ? groups.action.length : null);
    const awaiting = firstCount(s.awaitingRelease, c.awaitingRelease, c.released,
      groups && groups.done ? groups.done.length : null);
    const readyCount = ready === null ? 0 : ready;
    const awaitingCount = awaiting === null ? 0 : awaiting;
    const total = readyCount + awaitingCount;
    if (!total) return '';
    const parts = [];
    if (readyCount) parts.push(readyCount + ' ' + pluralRu(readyCount, 'готова', 'готовы', 'готовы') + ' к выпуску');
    if (awaitingCount) parts.push(awaitingCount + ' ' + pluralRu(awaitingCount, 'выпускается', 'выпускаются', 'выпускаются'));
    return '<section class="bug-release-alert" data-bug-release-alert role="status">' +
      '<div class="bug-release-alert__text"><b>Ждут выпуска: ' + total + '</b>' +
      '<span>' + esc(parts.join(' · ')) + '. Выпуск — одна сборка на всю тестовую версию.</span></div>' +
      (admin === true && readyCount
        ? '<button type="button" class="btn btn-primary btn-small bug-release-alert__go" data-bug-release-all="1">Выпустить · ' + readyCount + '</button>'
        : '') +
      '</section>';
  }

  // Сколько жалоб сейчас в работе (без архива) и известно ли это число.
  // Один источник для сводки и верхнего блока запуска: «Все жалобы обработаны»
  // нельзя показывать, когда сервер не отдал статистику (жалоба №35).
  function activeInfo(stats, counts) {
    const s = stats && typeof stats === 'object' ? stats : {};
    const c = counts && typeof counts === 'object' ? counts : {};
    const archived = Number(c.archive) || Number(s.archived) || 0;
    const known = Number.isFinite(Number(s.total)) || Boolean(counts && Object.keys(counts).length);
    const active = Number.isFinite(Number(s.total))
      ? Math.max(0, Number(s.total) - archived)
      : null;
    return { known: known, active: active, allDone: known && active === 0 };
  }

  function dashboardHtml(reports, counts, stats, options) {
    const opts = options && typeof options === 'object' ? options : {};
    const groups = dashboardSplit(reports);
    const counters = dashboardCounters(opts.counters, stats, counts);
    // Счётчик шума: серверный, иначе — сколько отсеянных строк реально пришло
    // в ответе. Нет ни того, ни другого — «—», не выдуманный ноль.
    const serverNoise = quarantineCount(opts.counters, counts, opts.quarantine);
    const noise = serverNoise !== null ? serverNoise : (groups.noise.length ? groups.noise.length : null);
    const total = counters.unique !== null
      ? counters.unique
      : Object.values(counts || {}).reduce((sum, value) => sum + (Number(value) || 0), 0);
    const archivedCount = Number(counts && counts.archive) || Number(stats && stats.archived) || 0;
    // Жалоба №42 (04.12.2026): сводка — просто карточки. Секции-категории со
    // счётчиками убраны: карточки идут одним списком, отсортированы по статусу
    // (сначала то, что ждёт решения владельца, затем разбор, проверка, работа,
    // выпуск). Номер и статус у каждой карточки уже есть.
    const flat = flatReports(reports, groups);
    // Выбирать можно только те карточки, где массовое решение вообще имеет
    // смысл: выпущенное и архивное в работу не берём.
    const selectableIds = new Set(selectableReports(reports, groups).map(reportIdOf).filter(Boolean));
    const flatIds = Array.from(selectableIds);
    const allOn = flatIds.length > 0 && flatIds.every(id => selected.has(id));
    const selectAll = opts.admin === true && flatIds.length
      ? '<label class="bug-dash-select-all">' +
        '<input type="checkbox" data-bug-select-all="all"' + (allOn ? ' checked' : '') +
        ' aria-label="Выбрать все жалобы"><span>все</span></label>'
      : '';
    const listBar = flatIds.length
      ? '<div class="bug-dash-listbar"><span class="bug-dash-listbar__count">' +
        flatIds.length + ' ' + reportsWord(flatIds.length) + '</span>' + selectAll + '</div>'
      : '';
    const listBlock = '<div class="bug-dash-list" data-bug-dash-list>' +
      (flat.length
        ? flat.map(item => dashboardCard(item,
          opts.admin === true && selectableIds.has(reportIdOf(item)))).join('')
        : '<div class="bug-dash-empty">Здесь пока пусто</div>') +
      '</div>';
    const active = stats && Number.isFinite(Number(stats.total))
      ? Math.max(0, Number(stats.total) - archivedCount)
      : Object.values(groups).reduce((sum, list) => sum + list.length, 0);
    // Число текущих известно, только когда сервер отдал статистику или
    // счётчики: иначе «0 текущих» было бы выдумкой (правило сводки).
    const activeKnown = Boolean(stats && Number.isFinite(Number(stats.total))) ||
      Boolean(counts && Object.keys(counts).length);
    return '<section class="bug-dashboard" aria-label="Сводка жалоб">' +
      releaseAlertHtml(stats, counts, groups, opts.admin) +
      // Жалобы №35 и №38 (04.12.2026): когда верхний блок запуска уже
      // показывает «Ход работы сейчас» и «Все жалобы обработаны», сводка их
      // не повторяет. Без блока запуска (не админ) они остаются здесь.
      (opts.liveInPack === true ? '' : liveHtml(opts.events)) +
      (opts.liveInPack === true || !activeKnown || active !== 0
        ? ''
        : '<div class="bug-dash-clear" role="status"><b>Все жалобы обработаны</b>' +
          '<span>0 текущих · выполненные заявки в архиве</span></div>') +
      (opts.admin === true ? bulkBarHtml(opts.selected) : '') +
      listBar + listBlock +
      // Жалоба №73 (05.12.2026): «Этот блок надо переместить вниз списка
      // жалоб, где последняя жалоба, ниже неё вот этот блок должен быть».
      // Сводка чисел и ссылок стоит сразу под последней карточкой, а не
      // занимает верх экрана перед списком.
      //
      // Жалоба №29 (04.12.2026): заголовок, число «всего» и все счётчики —
      // один компактный блок (summaryHtml).
      summaryHtml(counters, stats, counts, opts.plan || plan, total) +
      // Итерации и статистика жили только в старом списке: владелец видел две
      // разные картины. Теперь это часть единой сводки (жалоба №18).
      (opts.batches ? batchesHtml(opts.batches, opts.pending) : '') +
      ratingsHtml(stats) +
      noiseHtml(noise, opts.quarantine && opts.quarantine.items, opts.admin) +
      '<div class="bug-dashboard__footer">В работе сейчас: ' + active + ' · обновление каждые 5 секунд</div>' +
      // Откат версии — в самом низу сводки (жалоба №50).
      rollbackHtml({ admin: opts.admin }) +
      '</section>' +
      (opts.admin === true && bulk.reasonOpen ? bulkReasonHtml() : '');
  }

  function openDashboard() {
    view = 'dashboard';
    editor = emptyEditor();
    paint();
  }

  // Ссылка из push-уведомления о жалобе (жалобы №7–8): адрес вида
  // «#bugs=bug_…» ведёт на карточку, «#bugs» — просто в раздел жалоб.
  // Чат сюда не подставляется: это отдельный адрес «#chat».
  function bugLinkId(hash) {
    const match = /^#bugs(?:=([A-Za-z0-9_-]+))?$/.exec(String(hash || '').trim());
    return match ? String(match[1] || '') : null;
  }

  function openAdminBugsSection() {
    try {
      if (typeof root.switchTab === 'function') root.switchTab('admin', document.getElementById('nav-admin'));
      if (typeof root.switchAdminTab === 'function') {
        const tab = document.querySelector('.admin-tab-btn[onclick*="switchAdminTab(\'bugs\'"]');
        root.switchAdminTab('bugs', tab);
      }
    } catch (error) { /* раздел недоступен — остаёмся на месте */ }
  }

  function focusReport(id) {
    pendingFocus = String(id || '');
    focusAttempts = 0;
    openAdminBugsSection();
    if (pendingFocus) void openPendingFocus();
  }

  // Открыть жалобу, когда список уже загружен. Выпущенная жалоба живёт в
  // архиве, поэтому при отсутствии в текущем списке читаем архив отдельно.
  async function openPendingFocus() {
    const id = pendingFocus;
    if (!id || !isAdmin() || focusBusy) return;
    focusBusy = true;
    try {
      let report = (data.reports || []).find(item => reportIdOf(item) === id);
      if (!report) {
        try {
          const payload = await api('GET', '/api/v1/bugs?status=archive&limit=200');
          const archived = Array.isArray(payload && payload.reports) ? payload.reports : [];
          const found = archived.find(item => reportIdOf(item) === id);
          if (found) {
            data.reports = archived.concat(data.reports || []);
            report = found;
          }
        } catch (error) { /* останется сводка */ }
      }
      if (pendingFocus !== id) return;
      if (!report) {
        // Список мог ещё не прийти: пробуем в следующих загрузках, но не
        // бесконечно — после трёх попыток ссылка считается битой.
        if (++focusAttempts >= 3) pendingFocus = '';
        return;
      }
      pendingFocus = '';
      focusAttempts = 0;
      const status = String(report.status || '');
      filter = isArchivedReport(report) ? 'archive' : status || 'all';
      categoryFilter = 'all';
      expanded.add(id);
      view = 'list';
      paint();
      try {
        const row = document.querySelector('[data-bug-toggle="' + id + '"]');
        if (row && typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'start' });
      } catch (error) { /* прокрутка не критична */ }
    } finally {
      focusBusy = false;
    }
  }

  // Адрес с жалобой открываем и после запуска приложения, и по hashchange, и
  // по сообщению сервис-воркера. Права приходят чуть позже разметки, поэтому
  // ждём администратора, а не сдаёмся с первого раза.
  function focusFromHashId(id) {
    if (isAdmin()) { focusReport(id); return; }
    let tries = 0;
    const timer = setInterval(() => {
      if (isAdmin()) { clearInterval(timer); focusReport(id); return; }
      if (++tries > 120) clearInterval(timer);
    }, 500);
  }

  function focusFromHash() {
    const id = bugLinkId(root.location && root.location.hash);
    if (id === null) return;
    focusFromHashId(id);
  }

  // Нажатие на уведомление о жалобе в APK: оболочка зовёт
  // window.openBugReport('bug_…'). Раньше такого имени в странице не было,
  // поэтому уведомление открывало приложение на прежнем экране (замечание
  // владельца 06.12.2026). Без id — просто раздел жалоб.
  root.openBugReport = function (id) {
    const reportId = String(id || '').trim();
    if (reportId) focusFromHashId(reportId);
    else openAdminBugsSection();
  };

  function paintDashboard() {
    const host = document.getElementById('bugAdminRoot');
    if (!host || view !== 'dashboard') return;
    if (holdRepaint()) return;
    const worker = workerLine(data.worker);
    // Жалоба №29 (04.12.2026): запуск, «Ход работы» и квадратик Play/Пауза —
    // один блок. Жалобы №35 и №38: итог «всё обработано» и строка «Ход работы
    // сейчас» живут в этом же верхнем блоке.
    const info = activeInfo(data.stats, data.counts);
    const packBlock = packHtml({ live: data.events, allDone: info.allDone, analysis: analysisCounts(data.reports), bulkResult: bulk.result });
    const focus = captureEditorFocus();
    host.innerHTML = '<div class="bug-admin">' +
      '<div class="bug-admin-worker' + (worker.down ? ' is-down' : '') + '">' + esc(worker.text) + '</div>' +
      (packBlock || serviceHtml(service, { admin: isAdmin() })) +
      barHtml({ events: !packBlock }) +
      dashboardHtml(data.reports, data.counts, data.stats, {
        counters: data.counters,
        quarantine: data.quarantine,
        events: data.events,
        batches: data.batches,
        pending: data.pending,
        plan: plan,
        selected: [...selected],
        admin: isAdmin(),
        liveInPack: Boolean(packBlock)
      }) + '</div>';
    markLiveMarquee(host);
    bind(host);
    restoreEditorFocus(focus);
  }

  // Бегущая строка «Хода работы» (жалоба №38): включаем прокрутку только когда
  // текст шире места. Так короткое событие стоит спокойно, а длинное видно
  // целиком и не растягивает верхний блок.
  function markLiveMarquee(host) {
    try {
      host.querySelectorAll('[data-bug-live]').forEach(node => {
        const inner = node.firstElementChild || node;
        const shift = inner.scrollWidth - node.clientWidth;
        if (shift > 2) {
          node.classList.add('is-scrolling');
          node.style.setProperty('--shift', shift + 'px');
        } else {
          node.classList.remove('is-scrolling');
          node.style.removeProperty('--shift');
        }
      });
    } catch (error) { /* прокрутка не критична */ }
  }

  // Жалоба №69 (05.12.2026): «поле ввода постоянно теряет фокус». Список
  // перерисовывается опросом раз в 5 секунд, поле создаётся заново и теряет
  // курсор. Запоминаем, где стоял курсор, и после перерисовки возвращаем его.
  // Жалоба №94 (06.12.2026): «поле постоянно дёргается, голосовой набор
  // сбрасывается каждые 10 секунд». Опрос раз в 5 секунд перерисовывал экран
  // через innerHTML, даже пока человек печатал (в том числе голосом) или было
  // открыто окно жалобы. Android сбрасывает голосовой ввод, когда узел поля
  // заменяется. Пока идёт ввод, перерисовку не делаем: данные продолжают
  // обновляться, экран перерисуется сразу после ухода из поля.
  function holdRepaint() {
    try {
      if (typeof document.querySelector === 'function' && document.querySelector('dialog.bug-report-dialog[open]')) return true;
      const active = document.activeElement;
      if (!active || typeof active.closest !== 'function') return false;
      if (active.isContentEditable) return true;
      const tag = String(active.tagName || '').toUpperCase();
      if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
      if (tag === 'INPUT') {
        const type = String(active.type || 'text').toLowerCase();
        return !['button', 'checkbox', 'radio', 'submit', 'reset', 'file', 'color', 'range'].includes(type);
      }
      return false;
    } catch (error) { return false; }
  }

  function captureEditorFocus() {
    const active = document.activeElement;
    if (!active || typeof active.closest !== 'function') return null;
    const field = active.closest('[data-bug-field]');
    if (!field) return null;
    return {
      name: field.getAttribute('data-bug-field'),
      start: typeof field.selectionStart === 'number' ? field.selectionStart : null,
      end: typeof field.selectionEnd === 'number' ? field.selectionEnd : null
    };
  }

  function restoreEditorFocus(saved) {
    if (!saved) return;
    const host = document.getElementById('bugAdminRoot');
    const field = host && typeof host.querySelector === 'function'
      ? host.querySelector('[data-bug-field="' + saved.name + '"]') : null;
    if (!field) return;
    try {
      if (typeof field.focus === 'function') field.focus({ preventScroll: true });
      if (saved.start !== null && typeof field.setSelectionRange === 'function') {
        field.setSelectionRange(saved.start, saved.end === null ? saved.start : saved.end);
      }
    } catch (error) { /* фокус не критичен */ }
  }

  // Кнопка действия той же записи: после перерисовки ленты это новый узел,
  // поэтому ищем по data-bug-action + data-bug-id, а не по старой ссылке.
  function bugActionNode(kind, id) {
    const host = document.getElementById('bugAdminRoot');
    if (!host || typeof host.querySelectorAll !== 'function') return null;
    const list = host.querySelectorAll('[data-bug-action][data-bug-id]');
    for (let i = 0; i < list.length; i++) {
      const node = list[i];
      if (node && node.dataset && node.dataset.bugAction === kind && node.dataset.bugId === id) return node;
    }
    return null;
  }

  // Возврат фокуса после закрытия редактора: только на ту же запись и только
  // если фокус не ушёл в другое окно/другую запись за время ответа.
  function returnToBugAction(kind, id, opener) {
    if (typeof __wtFocusReturn !== 'function') return false;
    return __wtFocusReturn(opener || null, function () { return bugActionNode(kind, id); });
  }

  function paint() {
    const host = document.getElementById('bugAdminRoot');
    if (!host) return;
    if (holdRepaint()) return;
    if (view === 'dashboard') { paintDashboard(); return; }
    // Открыт план — рисуем его: опрос обновляет и карточку плана.
    if (view === 'plan') { paintPlan(); return; }
    // Открыта лента — её рисует bug-events-view.js: опрос списка не должен
    // стирать экран и сбрасывать выбранный фильтр.
    if (view !== 'list') return;
    const worker = workerLine(data.worker);
    const reports = visibleReports(Array.isArray(data.reports) ? data.reports : []);
    // Жалоба №77: таймлайн «Ход работы» есть и в полном списке — иначе при
    // открытом списке ссылка «вся история» оставалась бы недоступной.
    const packBlock = packHtml({ live: data.events, bulkResult: bulk.result });
    const focus = captureEditorFocus();
    host.innerHTML = '<div class="bug-admin">' +
      '<button type="button" class="btn btn-secondary btn-small" data-bug-dashboard-back="1">← Сводка жалоб</button>' +
      '<div class="bug-admin-worker' + (worker.down ? ' is-down' : '') + '">' + esc(worker.text) + '</div>' +
      (packBlock || serviceHtml(service, { admin: isAdmin() })) +
      barHtml({ events: !packBlock }) +
      countsHtml(data.counts || {}) +
      categoriesHtml(data.categories || {}) +
      batchesHtml(data.batches, data.pending) +
      (reports.length ? reports.map(itemHtml).join('') : '<div class="bug-admin-note">Жалоб нет.</div>') +
      statsHtml(data.stats) +
      '</div>';
    bind(host);
    restoreEditorFocus(focus);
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
  function openPlan(back) {
    planBack = back === 'dashboard' ? 'dashboard' : 'list';
    view = 'plan';
    planLoading = !plan.items.length;
    paintPlan();
    void loadPlan().then(() => {
      planLoading = false;
      if (view === 'plan') paintPlan();
    });
  }

  function closePlan() {
    view = planBack === 'dashboard' ? 'dashboard' : 'list';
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
    const node = host && typeof host.querySelector === 'function'
      ? host.querySelector('[data-bug-field="' + name + '"]') : null;
    // Жалоба №69: если поле перерисовалось прямо перед нажатием, берём
    // сохранённый черновик — текст не должен пропадать.
    if (node && typeof node.value === 'string') return node.value.trim();
    return String(editor[name] || '').trim();
  }

  async function runEditor(kind, id) {
    if (!id) return;
    const opener = document.activeElement;
    if (kind === 'rescore') {
      await operation('bug.rescore', { reportId: id, valueScore: Number(editor.value) || 0 });
      if (!editor.reportId) returnToBugAction(kind, id, opener);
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
      if (!editor.reportId) returnToBugAction(kind, id, opener);
      return;
    }
    // Комментарий владельца: служба заново разберёт жалобу с его учётом.
    // Пустое поле не отправляем — разбирать нечего.
    if (kind === 'comment') {
      const note = fieldValue('note');
      if (!note) { fail('Напишите, что изменить или добавить'); return; }
      await operation('bug.comment', { reportId: id, note: note }, 'Комментарий сохранён');
      // Редактор закрылся штатно (ошибка оставляет его открытым) — вернуть
      // фокус на кнопку действия той же жалобы, если его не заняли другим.
      if (!editor.reportId) returnToBugAction(kind, id, opener);
      return;
    }
    if (kind === 'duplicate') {
      const duplicateOf = fieldValue('duplicateOf');
      if (!duplicateOf) { fail('Укажите номер жалобы-дубля'); return; }
      if (!(await ask('Закрыть жалобу как дубль №' + duplicateOf + '?'))) return;
      await operation('bug.duplicate', { reportId: id, duplicateOf: duplicateOf });
      if (!editor.reportId) returnToBugAction(kind, id, opener);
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
      editor = emptyEditor();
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

  // Отсеянная запись живёт в отдельной выдаче, а не в data.reports: карточки
  // шума берутся оттуда же, поэтому возврат ищет её и здесь.
  function quarantineItemById(id) {
    const list = data.quarantine && Array.isArray(data.quarantine.items) ? data.quarantine.items : [];
    return list.find(item => String(item && (item.reportId || item.report_id) || '') === String(id || '')) || null;
  }

  // Действия без формы: сразу операция (с подтверждением там, где оно нужно).
  async function runAction(kind, id) {
    if (!id) return;
    const report = reportById(id);
    const noise = quarantineItemById(id);
    const number = report ? reportNumber(report) : (noise && noise.number ? '№' + noise.number : '');
    // Возврат из шума: только операция, которую назвал сам сервер, и только
    // администратору. Запись карантина не входит в обычный список, поэтому
    // ищем её и там.
    if (kind === 'quarantineRestore') {
      if (!isAdmin()) { fail('Возврат из шума доступен только администратору'); return; }
      const info = report ? quarantineInfo(report) : null;
      const restoreType = info && info.restoreType ? info.restoreType
        : (noise || info ? 'bug.recover' : '');
      if (!restoreType) { fail('Возврат из шума недоступен'); return; }
      if (!(await ask('Вернуть жалобу ' + number + ' из шума в обычную работу?'))) return;
      await operation(restoreType, { reportId: id }, 'Жалоба возвращена в работу');
      return;
    }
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
    if (['analyze', 'launch', 'release', 'restore', 'split', 'quarantineRestore'].includes(kind)) { void runAction(kind, id); return; }
    if (editor.reportId === id && editor.kind === kind) {
      const opener = document.activeElement;
      editor = emptyEditor();
      paint();
      returnToBugAction(kind, id, opener);
      return;
    }
    const report = reportById(id);
    const current = Number(report && report.value_score);
    editor = Object.assign(emptyEditor(), { reportId: id, kind: kind, value: Number.isFinite(current) && current >= 0 ? current : 3 });
    paint();
  }

  function bind(host) {
    host.onclick = event => {
      const target = event && event.target;
      if (!target || typeof target.closest !== 'function') return;
      // Массовые решения (Task 7): окно причины, запуск, повтор и снятие выбора.
      // Проверяем до строк/фильтров, чтобы клик по панели не открывал карточку.
      if (target.closest('[data-bug-bulk-reason-cancel]')) {
        bulk.reasonOpen = false; bulk.reasonError = ''; paint(); return;
      }
      if (target.closest('[data-bug-bulk-reason-ok]')) { void submitBulkReason(); return; }
      const bulkRun = target.closest('[data-bug-bulk-run]');
      if (bulkRun) { void startBulk(bulkRun.dataset.bugBulkRun); return; }
      if (target.closest('[data-bug-bulk-retry]')) { void retryBulk(); return; }
      if (target.closest('[data-bug-release-all]')) { void releaseAllReady(); return; }
      if (target.closest('[data-bug-select-clear]')) { selected = new Set(); paint(); return; }
      // Итог массового действия (жалоба №83): скрывается крестиком, чтобы
      // строка не занимала верхний блок после того, как её прочитали.
      if (target.closest('[data-bug-bulk-result-close]')) { bulk.result = null; paint(); return; }
      // Пауза службы: кнопка только у админа; pending/ошибка не меняют
      // видимое состояние, после ответа статус перечитывается с сервера.
      if (target.closest('[data-bug-service-pause]')) { void toggleService('pause'); return; }
      if (target.closest('[data-bug-service-play]')) { void toggleService('play'); return; }
      // Режим «Жалобы 2.0 / 1.0» и его настройки (05.12.2026).
      const modeBtn = target.closest('[data-bug-mode-set]');
      if (modeBtn) { void setMode(modeBtn.dataset.bugModeSet); return; }
      // Значок-шестерёнка: настройки службы жалоб в отдельном окне (№66).
      if (target.closest('[data-bug-settings-open]')) {
        openSettingsDialog();
        return;
      }
      // Галочка «Автоматический разбор выключен»: по умолчанию разбор включён,
      // отметка выключает его до снятия.
      const analysisToggle = target.closest('[data-bug-autoanalysis-set]');
      if (analysisToggle) { void setMode({ autoAnalysis: analysisToggle.checked !== true }); return; }
      const releaseToggle = target.closest('[data-bug-autorelease-set]');
      if (releaseToggle) { void setMode({ autoRelease: releaseToggle.checked === true }); return; }
      // Ручной запуск пачки: одна кнопка и одна отмена до старта сессии.
      if (target.closest('[data-bug-pack-start]')) { void startPack(); return; }
      if (target.closest('[data-bug-rollback-open]')) { openRollbackDialog(); return; }
      if (target.closest('[data-bug-pack-cancel]')) { void cancelPack(); return; }
      if (target.closest('[data-dash-list]')) { view = 'list'; void load(); return; }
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
        if (key === 'plan') { openPlan(categoryButton.dataset.bugPlanOpen || ''); return; }
        categoryFilter = key;
        void load();
        return;
      }
      const valueButton = target.closest('[data-bug-value]');
      if (valueButton) { editor.value = Number(valueButton.dataset.bugValue) || 0; paint(); return; }
      if (target.closest('[data-bug-edit-cancel]')) { editor = emptyEditor();
        const cancel = target.closest('[data-bug-edit-cancel]');
        paint();
        if (cancel && cancel.dataset.bugRun && cancel.dataset.bugId) {
          returnToBugAction(cancel.dataset.bugRun, cancel.dataset.bugId, cancel);
        }
        return;
      }
      const run = target.closest('[data-bug-run]');
      if (run) { void runEditor(run.dataset.bugRun, run.dataset.bugId); return; }
      const action = target.closest('[data-bug-action]');
      if (action) { onAction(action.dataset.bugAction, action.dataset.bugId); return; }
    };
    // Статус — один список: выбор меняет фильтр сразу. Отдельно от onclick,
    // иначе клик по списку грузил бы список дважды — до и после выбора.
    host.onchange = event => {
      const target = event && event.target;
      if (!target || typeof target.closest !== 'function') return;
      // Массовый выбор: одна жалоба обновляет счётчик без перерисовки списка,
      // «выбрать все» действует только на свою секцию и перерисовывает её.
      const one = target.closest('[data-bug-select]');
      if (one) {
        const id = one.dataset.bugSelect;
        if (id) { if (one.checked) selected.add(id); else selected.delete(id); }
        syncBulkUi();
        return;
      }
      const all = target.closest('[data-bug-select-all]');
      if (all) {
        const key = all.dataset.bugSelectAll;
        const ids = (key === 'all' ? selectableReports(data.reports) : (dashboardSplit(data.reports)[key] || []))
          .map(reportIdOf).filter(Boolean);
        selected = selectSection(selected, ids, all.checked);
        paint();
        return;
      }
      const select = target.closest('[data-bug-filter-select]');
      if (select) {
        filter = select.value || 'all';
        void load();
        return;
      }
      // Настройки режима 2.0: число одновременных задач и порог автозапуска.
      // Меняются сразу на сервере, без отдельной кнопки «сохранить».
      const capSelect = target.closest('[data-bug-cap-set]');
      if (capSelect) { void setMode({ agentCap: Number(capSelect.value) }); return; }
      const autoSelect = target.closest('[data-bug-autostart-set]');
      if (autoSelect) { void setMode({ autoStart: Number(autoSelect.value) }); return; }
    };
    // Причина отказа: держим введённый текст в состоянии, чтобы перерисовка
    // (опрос раз в 5 секунд) не стёрла его и не сбросила ошибку.
    // Жалоба №69: то же самое для полей открытой формы действия — иначе
    // человек не мог дописать комментарий, его выбрасывало из поля.
    host.oninput = event => {
      const target = event && event.target;
      if (!target || typeof target.closest !== 'function') return;
      const field = target.closest('[data-bug-bulk-reason]');
      if (field) { bulk.reason = field.value; if (bulk.reasonError) bulk.reasonError = ''; }
      const editorField = target.closest('[data-bug-field]');
      if (editorField) {
        const name = editorField.getAttribute('data-bug-field');
        if (name === 'note') editor.note = editorField.value;
        else if (name === 'duplicateOf') editor.duplicateOf = editorField.value;
      }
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
    // Нажатие на push-уведомление о жалобе (жалобы №7–8): сервис-воркер
    // присылает id жалобы, админка открывает её карточку, а не чат.
    if (root.navigator && root.navigator.serviceWorker &&
      typeof root.navigator.serviceWorker.addEventListener === 'function') {
      root.navigator.serviceWorker.addEventListener('message', event => {
        const message = event && event.data;
        if (!message) return;
        if (message.type === 'open-url') {
          // Жалоба №16 (04.12.2026): уведомление со своим адресом открывает
          // именно его, а не чат. «#admin» — раздел жалоб в админке.
          if (String(message.hash || '') === '#admin') openAdminBugsSection();
          return;
        }
        if (message.type !== 'open-bugs') return;
        focusFromHashId(String(message.reportId || ''));
      });
    }
    if (root.location && typeof root.addEventListener === 'function') {
      root.addEventListener('hashchange', focusFromHash);
    }
    focusFromHash();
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
    // Верхняя плашка «Ждут выпуска» (жалоба №17): чистая разметка, чтобы тест
    // проверил точное число и кнопку без браузера.
    releaseAlertHtml: releaseAlertHtml,
    // Счётчики и состояние службы: юнит-тест проверяет, что админка берёт
    // авторитетные числа сервера и не переключает паузу до ответа.
    dashboardCounters: dashboardCounters,
    serviceAfterResponse: serviceAfterResponse,
    serviceHtml: serviceHtml,
    normalizeServiceState: normalizeServiceState,
    // Режим службы «Жалобы 2.0 / 1.0» (05.12.2026): юнит-тест проверяет, что
    // переключатель и настройки рисуются только по данным сервера. С
    // 05.12.2026 настройки открываются отдельным окном за шестерёнкой (жалоба
    // №66); serviceSettingsHtml отдаёт их содержимое, старое имя оставлено для
    // прежних тестов.
    serviceModeHtml: serviceSettingsHtml,
    serviceSettingsHtml: serviceSettingsHtml,
    // Повторы и карантин (Task 5): читаются только при наличии полей в ответе.
    repeatInfo: repeatInfo,
    quarantineInfo: quarantineInfo,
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
    planHtml: planHtml,
    // Массовые решения (Task 7): выбор только своей секции, обязательная
    // причина отказа, один id на нажатие, снятие только успешных и повтор
    // только отклонённых. Разметку и нажатия проверяет браузерный прогон.
    selectSection: selectSection,
    selectionAfterBulk: selectionAfterBulk,
    retryIds: retryIds,
    bulkRequestFor: bulkRequestFor,
    makeBulkGate: makeBulkGate,
    planBulkAction: planBulkAction,
    bulkConsequence: bulkConsequence,
    bulkCodeLabel: bulkCodeLabel,
    // Ручной запуск пачки (решение владельца 04.12.2026): разметка блока и
    // перенос состояния заявки в видимое состояние кнопки.
    packHtml: packHtmlFor,
    packStatusText: packStatusText,
    packAfterLoad: packAfterLoad,
    // Откат тестовой версии (жалоба №50): кнопка внизу сводки, её состояние и
    // текст подтверждения проверяются без DOM.
    rollbackHtml: rollbackHtml,
    rollbackStateText: rollbackStateText,
    rollbackVersions: rollbackVersions,
    // Жалобы №6, №9, №10 (04.12.2026): статус с версией выпуска, итог работ
    // первым текстом карточки, крупный итог «всё обработано» и строка
    // последнего события. Проверяются без DOM.
    statusLabel: statusLabel,
    // Метка предварительного разбора в свёрнутой карточке (05.12.2026):
    // владелец видит «разбор идёт / готов / не удался», не раскрывая карточку.
    analysisBadgeHtml: analysisBadgeHtml,
    // Жалоба №71: какая стадия карточки последняя — по ней и только по ней
    // работает анимация (разбор идёт → крутится метка, готов → дышит метка).
    displayStage: displayStage,
    // Подробности разбора в раскрытой карточке и счётчики для верхнего блока.
    analysisHtml: analysisHtml,
    analysisCounts: analysisCounts,
    statsHtml: statsHtml,
    countsHtml: countsHtml,
    outcomeHtml: outcomeHtml,
    itemHtml: itemHtml,
    liveHtml: liveHtml,
    // Жалобы №7–8: ссылка из push ведёт на жалобу, а не в чат.
    bugLinkId: bugLinkId
  });
})(typeof window !== 'undefined' ? window : globalThis);
