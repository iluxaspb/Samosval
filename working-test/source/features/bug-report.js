// Кнопка 🐞 и окно «Сообщить об ошибке» (договор docs/bug-report-20261201.md).
//
// Тем же окном пишут и пожелание: галочка «Это не жалоба, а план на будущее»
// отправляет сообщение с kind='plan' (договор, раздел 9). Такое сообщение не
// попадает в список жалоб, а вливается в один растущий план в админке.
//
// Право личное, а не ролевое: администратор видит кнопку всегда, остальным её
// включает галочка 🐞 в разделе «Юзеры» (профиль: bugReport=true). Поэтому
// проверка права живёт в 02-permissions.js, а здесь только показ кнопки.
//
// Без сети жалоба остаётся в телефоне и уходит сама, когда связь вернётся.
// reportId создаётся один раз при открытии окна и переживает очередь: повтор
// того же номера сервер считает той же жалобой и вторую не создаёт.
(function (root) {
  'use strict';

  // Модуль входит только в тестовый канал — в рабочую сборку его не кладут.
  const CHANNEL = 'working-test';
  const QUEUE_KEY = 'samsval.bugReports.queue.v1';
  const QUEUE_MAX = 20;
  const MESSAGE_MIN = 5;
  const MESSAGE_MAX = 4000;
  // Скриншот жалобы (жалоба №47, 04.12.2026): картинка уходит вместе с
  // техданными. Тело жалобы — 32 КБ, поэтому снимок держим до 18 КБ: иначе
  // текст жалобы и журнал уже не помещались бы в один запрос.
  const SHOT_MAX = 18 * 1024;
  // Предел поля «ожидание» остался в договоре с сервером (п. 1): самого поля в
  // окне больше нет (жалоба №12), оно уходит пустым.
  const EXPECTED_MAX = 2000;
  const CONSOLE_KEEP = 40;
  const NET_KEEP = 20;
  const BODY_LIMIT = 32 * 1024;
  // Автоловля ошибок (задача 2026-12-02, часть 1): приложение само замечает
  // сбой и отправляет обычную жалобу с пометкой «[авто]». Предохранители
  // обязательны — иначе одна сломанная кнопка за минуту завалила бы админку:
  //   • один отпечаток — не чаще одного раза в 24 часа (память в телефоне);
  //   • не больше 8 авто-жалоб за сессию (счётчик в памяти);
  //   • без сети не отправляем вовсе — жалоба ушла бы в очередь и всплыла
  //     при следующем запуске как «старая».
  const AUTO_KEY = 'samsval.bugReports.auto.v1';
  const AUTO_TTL = 24 * 60 * 60 * 1000;
  const AUTO_SESSION_MAX = 8;
  const AUTO_TEXT_MAX = 900;
  // Автосбор ошибок — часть службы жалоб и подчиняется её Play/Stop.
  // Решение владельца 04.12.2026: пока служба работает (▶), работают и
  // автоматический сбор, и автоматическая проверка; на Stop (⏸) отключается
  // всё сразу, отдельных галочек нет. Поэтому главный выключатель здесь
  // включён, а настоящий гейт — пауза службы на сервере: при паузе POST
  // жалобы отвечает 503 bug-service-paused, и autoReport ничего не отправляет
  // и не копит в очереди. Ручная кнопка 🐞 работает всегда.
  const AUTO_REPORT_ENABLED = true;
  // Бейдж на кнопке 🐞 у администратора (задача 2026-12-02, часть 4): число
  // задач в работе и новых жалоб. Обновление раз в минуту, только у админа и
  // только пока вкладка видима.
  const BADGE_MS = 60000;
  const BATCH_BUSY = Object.freeze(['cut', 'running', 'integrating']);
  const BATCH_STAGE_LABELS = Object.freeze({
    cut: 'окно отмены', running: 'в работе', integrating: 'сливается'
  });
  // Строка журнала запроса: «POST /api/v1/line/operations → 409 · 420 мс».
  // Без ответа сервера вместо кода стоит «нет ответа» — это тоже жалоба.
  const NET_LINE = /^([A-Z]+)\s+(\S+)\s+→\s+(нет ответа|\d+)\s+·\s+(\d+)\s*мс/;

  // Окно жалобы — маленькая плавающая карточка (жалоба №12, решение владельца
  // 02.12.2026): заголовок с «Закрыть», одно поле в одну строку и две
  // маленькие кнопки внизу. Поля «Что вы ожидали?» больше нет: в договоре с
  // сервером оно осталось и уходит пустым.
  //
  // Жалоба №47 (04.12.2026): технические данные прикладываются всегда, поэтому
  // галочки «Приложить технические данные» больше нет. Второй кнопки «Отмена»
  // тоже нет — окно закрывает верхняя «Закрыть». Вместо них две быстрые
  // кнопки: «Скриншот» снимает текущий экран без окна, «Указать на объект»
  // даёт обвести нужное место пальцем.
  //
  // Вторая галочка — «Это не жалоба, а план на будущее» (договор, раздел 9).
  // Она не открывает второе окно: то же поле, только подсказка и заголовок
  // говорят про пожелание, а сообщение уходит с kind='plan'.
  const DIALOG_HTML = [
    '<form class="bug-report-form" novalidate>',
    '<div class="bug-report-head" data-bug-drag>',
    '<span class="bug-report-title" data-bug-title>🐞 Сообщить об ошибке</span>',
    // Жалоба №57 (05.12.2026): окно компактнее — кнопки снимка и разметки
    // переехали в шапку значками без подписи, «Закрыть» стала красным
    // квадратом-крестиком. Отдельный ряд кнопок снизу убран.
    '<button type="button" class="bug-report-icon" data-bug-shot="1" aria-label="Скриншот" title="Скриншот">📷</button>',
    '<button type="button" class="bug-report-icon" data-bug-mark="1" aria-label="Указать на объект" title="Указать на объект">✏️</button>',
    '<button type="button" class="bug-report-close" data-bug-cancel aria-label="Закрыть" title="Закрыть">✕</button></div>',
    '<textarea class="form-control bug-report-message" data-bug-message rows="1" maxlength="' + MESSAGE_MAX + '"',
    ' placeholder="Что вы делали и что пошло не так" aria-label="Что вы делали и что пошло не так"></textarea>',
    '<label class="bug-report-tech"><input type="checkbox" data-bug-plan> Это не жалоба, а план на будущее</label>',
    '<div class="bug-report-shot-preview" data-bug-shot-preview hidden>',
    // Жалоба №68 (05.12.2026): снимок — кнопка. По нажатию (и с клавиатуры)
    // открывается полноэкранный просмотр, чтобы разглядеть мелкие детали.
    '<img data-bug-shot-img data-bug-shot-open role="button" tabindex="0"',
    ' aria-label="Открыть снимок на весь экран" alt="Скриншот жалобы">',
    '<span class="bug-report-shot-note" data-bug-shot-note></span>',
    '<button type="button" class="bug-report-shot-remove" data-bug-shot-remove="1" aria-label="Убрать скриншот">×</button>',
    '</div>',
    '<div class="bug-report-actions">',
    // «Жалобы» — только администратору (задача 2026-12-02, часть 4): из окна
    // жалобы сразу в раздел «Жалобы» админки, без поиска вкладки.
    '<button type="button" class="btn btn-secondary" data-bug-admin hidden>Жалобы</button>',
    '<button type="button" class="btn btn-quick" data-bug-send>Отправить</button>',
    '</div>',
    '</form>'
  ].join('');

  let reportId = '';
  let sending = false;
  let flushing = false;
  let button = null;
  let dialog = null;
  // Перетаскивание окна за заголовок: сдвиг от угла окна в момент нажатия.
  let drag = null;
  // Автоловля ошибок: сколько ушло за сессию и защита от рекурсии. Авто-жалоба
  // может сама вызвать окно ошибки (например, отказ сервера), и без флага
  // получилась бы бесконечная петля «ошибка → жалоба → ошибка».
  let autoSent = 0;
  let autoBusy = false;
  // Бейдж на 🐞: таймер и защита от наложения запросов.
  let badgeTimer = null;
  let badgeBusy = false;
  // Скриншот жалобы (жалоба №47): data URL картинки, подпись и защита от
  // второго снимка, пока первый готовится.
  let shot = '';
  let shotNote = '';
  let capturing = false;
  // Слой полноэкранного просмотра снимка (жалоба №68): узел в body, пока
  // человек рассматривает картинку. Один на окно, закрывается вместе с ним.
  let shotView = null;
  let dialogOpener = null, shotViewOpener = null;

  // ===================== мелкие помощники =====================

  function meta(name) {
    try {
      const node = document.querySelector('meta[name="' + name + '"]');
      return node && typeof node.content === 'string' ? node.content : '';
    } catch (error) { return ''; }
  }

  function toast(html, isError) {
    if (typeof showToastEl === 'function') {
      try { showToastEl(html, !!isError); return; } catch (error) { /* панель недоступна */ }
    }
  }

  // Короткий текст ошибки — тем же путём, что и остальные отказы приложения:
  // до 60 символов это toast, длиннее — панель с «Понятно».
  function fail(text) {
    if (typeof showError === 'function') {
      try { showError(text); return; } catch (error) { /* панель недоступна */ }
    }
    toast(text, true);
  }

  function screenNow() {
    try {
      const active = document.querySelector('.tab-content.active');
      if (active && typeof active.id === 'string' && active.id.startsWith('tab-')) return active.id.slice(4);
    } catch (error) { /* остаёмся на линии */ }
    return 'line';
  }

  function screenTitle(screen) {
    try {
      if (typeof TAB_LABELS !== 'undefined' && TAB_LABELS && TAB_LABELS[screen]) return TAB_LABELS[screen];
    } catch (error) { /* подписи нет — отдадим код экрана */ }
    return screen;
  }

  function viewportSize() {
    const width = Number(root.innerWidth) || 0;
    const height = Number(root.innerHeight) || 0;
    return width && height ? width + 'x' + height : '';
  }

  function routePath() {
    try { return String(root.location && root.location.pathname || ''); } catch (error) { return ''; }
  }

  function timeLabel(ts) {
    const date = new Date(Number(ts) || Date.now());
    return String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
  }

  // Последние записи журнала приложения: только ошибки, предупреждения и
  // запросы к серверу. Токены и телефоны вырезаны ещё при записи в журнал
  // (00-config-state.js), поэтому здесь только отбор и обрезка.
  function consoleTail() {
    let list = [];
    try { if (typeof appConsoleLogs !== 'undefined' && Array.isArray(appConsoleLogs)) list = appConsoleLogs; } catch (error) { list = []; }
    return list
      .filter(item => item && (item.type === 'error' || item.type === 'warn' || item.src === 'net'))
      .slice(-CONSOLE_KEEP)
      .map(item => ({ t: timeLabel(item.ts), s: String(item.type || 'log'), x: String(item.text || '').slice(0, 500) }));
  }

  function parseNetLine(text) {
    const match = NET_LINE.exec(String(text || ''));
    if (!match) return null;
    const code = match[3];
    return { m: match[1], p: match[2], s: /^\d+$/.test(code) ? Number(code) : 0, ms: Number(match[4]) || 0 };
  }

  function netTail() {
    let list = [];
    try { if (typeof appConsoleLogs !== 'undefined' && Array.isArray(appConsoleLogs)) list = appConsoleLogs; } catch (error) { list = []; }
    const out = [];
    for (const item of list) {
      if (!item || item.src !== 'net') continue;
      const parsed = parseNetLine(item.text);
      if (parsed) out.push(parsed);
    }
    return out.slice(-NET_KEEP);
  }

  // Что было на экране: смена и число машин. Без этого жалоба «не считается
  // погрузка» не говорит, на каком объекте это было.
  function contextInfo() {
    const info = {};
    try {
      if (typeof state !== 'undefined' && state && state.shift) {
        const shift = state.shift;
        const name = typeof objectTitle === 'function'
          ? objectTitle(shift.objectId, shift.objectName)
          : String(shift.objectName || '');
        const kind = shift.shiftType || shift.workShift || shift.type;
        const kindText = kind === 'night' ? 'ночная' : kind === 'day' ? 'дневная' : '';
        info.shift = 'объект «' + name + '»' + (kindText ? ', ' + kindText : '');
      }
      if (typeof state !== 'undefined' && state) {
        const ids = typeof getActiveLineIds === 'function' ? getActiveLineIds() : [];
        info.trucks = Array.isArray(ids) && ids.length ? ids.length : (state.trucks || []).length || 0;
      }
      const counter = document.getElementById('hdrOnlineCount');
      if (counter && !counter.hidden) info.online = Number(counter.textContent) || 0;
    } catch (error) { /* контекст необязателен */ }
    return info;
  }

  function collectTech() {
    let role = '';
    try { if (typeof currentUserRole === 'string' && currentUserRole) role = currentUserRole; } catch (error) { role = ''; }
    const screen = screenNow();
    return {
      version: meta('working-test-version'),
      build: meta('working-test-build'),
      channel: CHANNEL,
      screen: screen,
      route: routePath(),
      role: role,
      online: root.navigator ? root.navigator.onLine !== false : true,
      ua: String(root.navigator && root.navigator.userAgent || '').slice(0, 300),
      viewport: viewportSize(),
      console: consoleTail(),
      net: netTail(),
      context: contextInfo()
    };
  }

  // ===================== скриншот жалобы (№47) =====================

  // Принимаем только картинку и только до 18 КБ. Это не косметика: тело
  // жалобы целиком ограничено 32 КБ, а текст и журнал тоже занимают место.
  function shotAllowed(value) {
    if (typeof value !== 'string' || !value || value.length > SHOT_MAX) return false;
    return /^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(value);
  }

  // html2canvas внутри html2pdf не знает современных функций цвета: Chrome
  // отдаёт вычисленное значение color-mix() строкой color(srgb …), а разборщик
  // падает с «Attempting to parse an unsupported color function "color"». На
  // экране «Линия» такие цвета есть у вкладок смены и списка людей, поэтому
  // снимок не получался вовсе (жалоба №54, 05.12.2026). Переводим такие
  // значения в привычный rgb()/rgba() в копии страницы — живой экран не трогаем.
  const SHOT_COLOR_PROPS = [
    'color', 'background-color', 'background-image',
    'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
    'outline-color', 'text-decoration-color', 'box-shadow', 'caret-color',
    'fill', 'stroke', '-webkit-text-stroke-color'
  ];

  function shotColorNumber(raw) {
    const text = String(raw).trim();
    if (!text) return NaN;
    if (text.endsWith('%')) return parseFloat(text) / 100;
    return parseFloat(text);
  }

  // Линейный sRGB в обычный: цвет(color-mix()) браузер считает в sRGB, но
  // color(srgb-linear …) встречается в чужих стилях — пусть будет верно.
  function shotColorChannel(space, value) {
    const key = String(space || '').toLowerCase();
    if (key === 'srgb-linear') {
      return value <= 0.0031308 ? 12.92 * value : 1.055 * Math.pow(value, 1 / 2.4) - 0.055;
    }
    // srgb и display-p3: считаем как sRGB. Лучше чуть иной оттенок, чем
    // отсутствующий снимок.
    return value;
  }

  function shotCssColors(value) {
    if (typeof value !== 'string' || value.indexOf('color(') < 0) return value;
    return value.replace(/color\(\s*([a-z0-9-]+)\s+([^)]*)\)/gi, function (whole, space, body) {
      const chunks = String(body).split('/');
      const channels = chunks[0].trim().split(/\s+/).map(shotColorNumber);
      if (channels.length < 3 || channels.slice(0, 3).some(n => !Number.isFinite(n))) return whole;
      const alphaRaw = chunks[1] !== undefined ? shotColorNumber(chunks[1]) : 1;
      const alpha = Number.isFinite(alphaRaw) ? Math.min(1, Math.max(0, alphaRaw)) : 1;
      const rgb = channels.slice(0, 3).map(v => {
        const channel = shotColorChannel(space, Math.min(1, Math.max(0, v)));
        return Math.round(Math.min(1, Math.max(0, channel)) * 255);
      });
      if (alpha >= 1) return 'rgb(' + rgb.join(', ') + ')';
      return 'rgba(' + rgb.join(', ') + ', ' + Math.round(alpha * 1000) / 1000 + ')';
    });
  }

  // Проходим по копии страницы и подставляем переведённые цвета в те свойства,
  // которые читает html2canvas. Только там, где цвет действительно современный:
  // обычные rgb()/hex не трогаем, чтобы не менять вид снимка зря.
  function shotFixColors(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return;
    const view = doc.defaultView;
    if (!view || typeof view.getComputedStyle !== 'function') return;
    let nodes = [];
    try { nodes = Array.prototype.slice.call(doc.querySelectorAll('*')); } catch (error) { return; }
    for (const node of nodes) {
      const style = node && node.style;
      if (!style || typeof style.setProperty !== 'function') continue;
      const computed = view.getComputedStyle(node);
      if (!computed || typeof computed.getPropertyValue !== 'function') continue;
      for (const prop of SHOT_COLOR_PROPS) {
        const current = computed.getPropertyValue(prop);
        if (!current || current.indexOf('color(') < 0) continue;
        try { style.setProperty(prop, shotCssColors(current), 'important'); } catch (error) { /* пусть html2canvas пробует сам */ }
      }
    }
  }

  // Причина сбоя словами: английская ошибка библиотеки человеку ничего не
  // говорит, а «недоступен» скрывает настоящую причину от разбора жалобы.
  function shotFailReason(raw) {
    const text = String(raw || '').trim();
    if (!text) return 'причина неизвестна';
    if (/unsupported color function/i.test(text)) return 'на экране современный цвет, который снимок пока не понимает';
    return text.slice(0, 160);
  }

  // Снимок экрана через html2pdf: он уже загружен в оболочке и умеет отрисовать
  // страницу в canvas. Окно жалобы на время снимка прячем — владелец просил
  // «скриншот текущего экрана без открытого окна».
  let shotReason = '';
  async function captureCanvas() {
    shotReason = '';
    // Пункт 19 плана: html2pdf отложен до первого снимка/выгрузки.
    if (root.__wtLazy) { try { await root.__wtLazy.load('export'); } catch (_) { /* ниже вернём причину */ } }
    const factory = root.html2pdf;
    if (typeof factory !== 'function') {
      shotReason = 'средство снимка не загрузилось';
      return null;
    }
    const width = Math.max(1, Number(root.innerWidth) || 360);
    const height = Math.max(1, Number(root.innerHeight) || 640);
    // Снимок — то, что человек видит сейчас. Если страница прокручена,
    // html2canvas без поправки снимает верх документа, и на картинке не то,
    // на что человек показывает пальцем (жалоба №52, 05.12.2026).
    const scrollX = Math.max(0, Number(root.scrollX) || 0);
    const scrollY = Math.max(0, Number(root.scrollY) || 0);
    const previous = dialog ? dialog.style.visibility : '';
    if (dialog && dialog.open) dialog.style.visibility = 'hidden';
    try {
      const worker = factory().set({
        margin: 0,
        pagebreak: {mode: []},
        html2canvas: {
          scale: 1,
          useCORS: true,
          logging: false,
          backgroundColor: root.getComputedStyle(document.body).backgroundColor || '#0f172a',
          width: width,
          height: height,
          windowWidth: width,
          windowHeight: height,
          scrollX: 0,
          scrollY: 0,
          // В клоне html2canvas анимации запускаются заново: вкладка с
          // animation: tabFadeSlide начинает с translateY(10px) и прозрачности,
          // поэтому содержимое снимка «уезжало» вниз на 10 px (жалоба №52).
          // Выключаем анимации и переходы только в копии — живой экран не
          // трогаем, он в этот момент и так скрыт окном жалобы.
          onclone: function (doc) {
            const style = doc.createElement('style');
            style.textContent = '*,*::before,*::after{animation:none!important;transition:none!important}';
            (doc.head || doc.documentElement).appendChild(style);
            // Современные цвета (color-mix → color(srgb …)) переводим в rgb(),
            // иначе html2canvas бросает разбор всего снимка (жалоба №54).
            shotFixColors(doc);
          }
        }
      }).from(document.body).toContainer().then(function () {
        // Контейнер html2pdf по умолчанию — лист A4 шириной около 794 px.
        // Внутри него страница раскладывается шире телефона и центрируется,
        // поэтому снимок вырезал левый верхний угол: экран «уезжал» вправо и
        // вниз, а правый и нижний край терялись (жалоба №52, 05.12.2026).
        // Ширину контейнера приравниваем к экрану — так же делают выгрузки
        // PNG в core/08-png-export.js и features/paper-viewer.js.
        this.prop.container.style.width = width + 'px';
        this.prop.container.style.maxWidth = 'none';
        this.prop.container.style.margin = '0';
        this.prop.container.style.height = 'auto';
        this.prop.container.style.overflow = 'visible';
        // Прокрутку переносим на копию страницы: поднимаем её на столько же,
        // на сколько прокручен настоящий экран, и в снимок попадает видимый
        // кусок. Закреплённые элементы (шапка, кнопка жалобы) остаются на
        // своих местах — их html2canvas рисует от начала снимка.
        const body = this.prop.container.querySelector('body');
        if (body) {
          body.style.marginTop = (-scrollY) + 'px';
          body.style.marginLeft = (-scrollX) + 'px';
        }
      });
      const canvas = await worker.toCanvas().get('canvas');
      if (canvas && canvas.width) return canvas;
      shotReason = 'страница не отрисовалась в картинку';
      return null;
    } catch (error) {
      // Ошибку не глотаем молча: без неё в жалобе остаётся только
      // «недоступен», и причину приходится угадывать (жалоба №54).
      shotReason = String((error && error.message) || error || '');
      return null;
    } finally {
      if (dialog) dialog.style.visibility = previous;
    }
  }

  // Из canvas — JPEG нужного размера. Ширину и качество уменьшаем, пока
  // картинка не влезет в SHOT_MAX. Так снимок 393 px весит около 10–12 КБ.
  // Лестница длиннее, чем кажется нужным: на «тяжёлом» экране (фотографии,
  // шумный фон, много цвета) полный снимок 393×852 не влезает даже при
  // качестве 0.34, и раньше человек получал «Не удалось подготовить
  // скриншот» (жалоба №52, 05.12.2026). Последние ступени гарантируют
  // картинку: лучше мелкий снимок, чем никакого.
  const SHOT_WIDTHS = [420, 393, 360, 320, 300, 260, 240, 220, 200, 180];
  const SHOT_QUALITIES = [0.6, 0.5, 0.42, 0.34, 0.28, 0.24, 0.2];
  function shotFromCanvas(canvas) {
    if (!canvas || !canvas.width) return '';
    for (const width of SHOT_WIDTHS) {
      const scale = Math.min(1, width / canvas.width);
      const out = document.createElement('canvas');
      out.width = Math.max(1, Math.round(canvas.width * scale));
      out.height = Math.max(1, Math.round(canvas.height * scale));
      const ctx = out.getContext('2d');
      if (!ctx) return '';
      ctx.drawImage(canvas, 0, 0, out.width, out.height);
      for (const quality of SHOT_QUALITIES) {
        let url = '';
        // toDataURL может отказать (например, при нехватке памяти на большом
        // снимке) — тогда пробуем следующую, меньшую ступень, а не падаем.
        try { url = out.toDataURL('image/jpeg', quality); } catch (error) { url = ''; }
        if (shotAllowed(url)) return url;
      }
    }
    return '';
  }

  // «Указать на объект»: тот же снимок, но поверх него можно обвести место
  // пальцем. Рисуем прямо на копии снимка и возвращаем готовую картинку.
  function annotate(base) {
    return new Promise(resolve => {
      const layer = document.createElement('div');
      layer.className = 'bug-report-mark';
      layer.setAttribute('role', 'dialog');
      layer.setAttribute('aria-label', 'Обведите объект пальцем');
      const bar = document.createElement('div');
      bar.className = 'bug-report-mark__bar';
      const hint = document.createElement('span');
      hint.className = 'bug-report-mark__hint';
      hint.textContent = 'Обведите объект пальцем';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'btn btn-secondary btn-small';
      cancel.textContent = 'Отмена';
      const done = document.createElement('button');
      done.type = 'button';
      done.className = 'btn btn-quick btn-small';
      done.textContent = 'Готово';
      bar.append(hint, cancel, done);
      const canvas = document.createElement('canvas');
      canvas.width = base.width;
      canvas.height = base.height;
      canvas.className = 'bug-report-mark__canvas';
      const ctx = canvas.getContext('2d');
      if (ctx) ctx.drawImage(base, 0, 0);
      layer.append(bar, canvas);
      document.body.append(layer);

      let drawing = false;
      let last = null;
      // Координаты пальца → координаты картинки. Канвас на экране показывается
      // целиком (object-fit: contain), поэтому по краям остаются поля, и просто
      // поделить на ширину элемента нельзя: штрих уезжал бы от пальца
      // (жалоба №52, 05.12.2026). Считаем ту же рамку, что строит contain.
      const point = event => {
        const rect = canvas.getBoundingClientRect();
        if (!rect.width || !rect.height) return null;
        const scale = Math.min(rect.width / canvas.width, rect.height / canvas.height);
        if (!scale) return null;
        const left = rect.left + (rect.width - canvas.width * scale) / 2;
        const top = rect.top + (rect.height - canvas.height * scale) / 2;
        return {
          x: (event.clientX - left) / scale,
          y: (event.clientY - top) / scale
        };
      };
      const stroke = (from, to) => {
        if (!ctx) return;
        ctx.strokeStyle = '#ff3b30';
        ctx.lineWidth = Math.max(3, Math.round(canvas.width / 130));
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(from.x, from.y);
        ctx.lineTo(to.x, to.y);
        ctx.stroke();
      };
      const down = event => {
        const at = point(event);
        if (!at) return;
        drawing = true;
        last = at;
        try { canvas.setPointerCapture(event.pointerId); } catch (error) { /* без захвата тоже рисует */ }
        event.preventDefault();
      };
      const move = event => {
        if (!drawing) return;
        const at = point(event);
        if (!at) return;
        stroke(last, at);
        last = at;
        event.preventDefault();
      };
      const up = () => { drawing = false; last = null; };
      canvas.addEventListener('pointerdown', down);
      canvas.addEventListener('pointermove', move);
      canvas.addEventListener('pointerup', up);
      canvas.addEventListener('pointercancel', up);

      // «Отмена» — штатный исход null, а не пустой снимок (''): иначе жалоба
      // показывала ложную ошибку подготовки скриншота.
      cancel.addEventListener('click', () => {
        layer.remove();
        resolve(null);
      });
      done.addEventListener('click', () => {
        const result = shotFromCanvas(canvas);
        layer.remove();
        resolve(result);
      });
      canvas.focus?.();
    });
  }

  function paintShotPreview() {
    const box = field('[data-bug-shot-preview]');
    if (!box) return;
    const image = field('[data-bug-shot-img]');
    const note = field('[data-bug-shot-note]');
    if (shot) {
      if (image) image.src = shot;
      if (note) note.textContent = shotNote;
      box.hidden = false;
    } else {
      if (image) image.removeAttribute('src');
      if (note) note.textContent = '';
      box.hidden = true;
    }
  }

  // Полноэкранный просмотр снимка (жалоба №68, 05.12.2026). Слой лежит в body:
  // окно жалобы — маленькая карточка, а разглядеть обводку нужно целиком.
  function closeShotView(restoreFocus) {
    const opener = shotViewOpener;
    shotViewOpener = null;
    if (shotView) { shotView.remove(); shotView = null; }
    document.removeEventListener('keydown', onShotViewKey);
    if (restoreFocus !== false && opener && typeof __wtFocusReturn === 'function') {
      __wtFocusReturn(opener, () => {
        if (dialog && dialog.open) return field('[data-bug-shot-open]') || field('[data-bug-message]');
        return document.getElementById('bugReportButton') || document.querySelector('[data-bug-report]');
      });
    }
  }

  function onShotViewKey(event) {
    if (event && event.key === 'Escape') {
      event.preventDefault();
      closeShotView();
    }
  }

  function openShotView() {
    if (!shot || !shotAllowed(shot)) return;
    closeShotView(false);
    shotViewOpener = document.activeElement;
    const layer = document.createElement('div');
    layer.className = 'bug-report-shot-view';
    layer.setAttribute('role', 'dialog');
    layer.setAttribute('aria-modal', 'true');
    layer.setAttribute('aria-label', 'Снимок жалобы');
    const image = document.createElement('img');
    image.className = 'bug-report-shot-view__image';
    image.src = shot;
    image.alt = shotNote || 'Снимок жалобы';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'bug-report-shot-view__close';
    close.setAttribute('aria-label', 'Закрыть просмотр');
    close.textContent = '✕';
    // Клик по фону закрывает, по самой картинке — нет: иначе на телефоне
    // просмотр закрывался бы случайным касанием при попытке приблизить.
    layer.addEventListener('click', event => {
      if (event && event.target === layer) closeShotView();
    });
    close.addEventListener('click', closeShotView);
    layer.append(image, close);
    document.body.append(layer);
    shotView = layer;
    document.addEventListener('keydown', onShotViewKey);
    try { close.focus(); } catch (error) { /* фокус не критичен */ }
  }

  function setShot(dataUrl, note) {
    shot = shotAllowed(dataUrl) ? dataUrl : '';
    shotNote = shot ? String(note || '') : '';
    paintShotPreview();
  }

  function clearShot() {
    shot = '';
    shotNote = '';
    closeShotView(false);
    paintShotPreview();
  }

  async function takeShot(mark) {
    if (capturing || !dialog) return;
    // Новый снимок не должен открываться поверх старого просмотра.
    closeShotView(false);
    const shotOpener = document.activeElement;
    capturing = true;
    const buttons = dialog.querySelectorAll('[data-bug-shot],[data-bug-mark]');
    buttons.forEach(node => { node.disabled = true; });
    try {
      const base = await captureCanvas();
      if (!base) { fail('Скриншот не получился: ' + shotFailReason(shotReason)); return; }
      const dataUrl = mark ? await annotate(base) : shotFromCanvas(base);
      // Штатная отмена разметки (null) — не ошибка подготовки снимка.
      if (dataUrl === null) return;
      if (!dataUrl) { fail('Не удалось подготовить скриншот'); return; }
      setShot(dataUrl, mark ? 'обведено вручную' : 'снимок экрана');
    } finally {
      capturing = false;
      buttons.forEach(node => { node.disabled = false; });
      if (shotOpener && typeof __wtFocusReturn === 'function') {
        __wtFocusReturn(shotOpener, () => field('[data-bug-mark]') || field('[data-bug-shot]'));
      }
    }
  }

  // ===================== идентификатор и очередь =====================

  function newReportId() {
    const bytes = new Uint8Array(16);
    const cryptoApi = root.crypto;
    if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') cryptoApi.getRandomValues(bytes);
    else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
    let hex = '';
    for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
    return 'bug_' + hex;
  }

  function readQueue() {
    try {
      const raw = root.localStorage ? root.localStorage.getItem(QUEUE_KEY) : null;
      const list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list.filter(item => item && typeof item.reportId === 'string') : [];
    } catch (error) { return []; }
  }

  function writeQueue(list) {
    try { root.localStorage.setItem(QUEUE_KEY, JSON.stringify(list.slice(-QUEUE_MAX))); } catch (error) { /* место кончилось — жалоба уже отправлена или потеряна */ }
  }

  function queueAdd(payload) {
    const list = readQueue().filter(item => item.reportId !== payload.reportId);
    list.push(payload);
    writeQueue(list);
  }

  function queueRemove(id) {
    writeQueue(readQueue().filter(item => item.reportId !== id));
  }

  // ===================== автоловля ошибок =====================

  // Текст без чисел, hex, id и query: две одинаковые ошибки, отличающиеся
  // номером строки или адресом запроса, должны склеиться в один отпечаток.
  function autoNormalize(value) {
    return String(value || '')
      .replace(/https?:\/\/\S+/gi, ' ')
      .replace(/\?[^\s]*/g, ' ')
      .replace(/\bbug_[a-z0-9]+/gi, ' ')
      .replace(/0x[0-9a-f]+/gi, ' ')
      .replace(/\b[0-9a-f]{8,}\b/gi, ' ')
      .replace(/\d+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase()
      .slice(0, 300);
  }

  // Отпечаток: sha256 от «источник|нормализованный текст». Если браузер не
  // даёт crypto.subtle (старый WebView, http без защищённого контекста),
  // берём короткий FNV-хеш: он нужен только для дедупликации в телефоне, а не
  // для безопасности.
  async function autoFingerprint(source, text) {
    const base = source + '|' + autoNormalize(text);
    const subtle = root.crypto && root.crypto.subtle;
    if (subtle && typeof subtle.digest === 'function' && typeof TextEncoder === 'function') {
      try {
        const bytes = await subtle.digest('SHA-256', new TextEncoder().encode(base));
        let hex = '';
        for (const byte of new Uint8Array(bytes)) hex += byte.toString(16).padStart(2, '0');
        return hex;
      } catch (error) { /* без subtle — запасной хеш */ }
    }
    let hash = 2166136261;
    for (let i = 0; i < base.length; i += 1) {
      hash ^= base.charCodeAt(i);
      hash = Math.imul(hash, 16777619) >>> 0;
    }
    return 'fnv' + hash.toString(16);
  }

  function readAutoMarks() {
    try {
      const raw = root.localStorage ? root.localStorage.getItem(AUTO_KEY) : null;
      const data = raw ? JSON.parse(raw) : {};
      if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
      const now = Date.now();
      const out = {};
      for (const [mark, stamp] of Object.entries(data)) {
        // Старые отпечатки не копим: через сутки они уже не мешают отправке.
        if (typeof mark === 'string' && mark && now - Number(stamp) < AUTO_TTL) out[mark] = Number(stamp);
      }
      return out;
    } catch (error) { return {}; }
  }

  function writeAutoMarks(marks) {
    try { root.localStorage.setItem(AUTO_KEY, JSON.stringify(marks)); } catch (error) { /* место кончилось — дедуп не критичен */ }
  }

  // Авто-отчёт о подтверждённом техническом сбое. Результат различает
  // отправку на сервер, локальную очередь, дубль и отказ с причиной.
  //
  // Свои же пометки «[авто]» не пересылаем: иначе текст авто-жалобы, показанный
  // в окне ошибки, стал бы новой авто-жалобой.
  async function autoReport(source, text, options) {
    const notSent = reason => ({ status: 'not_sent', reason: reason });
    // Главный выключатель. Настоящий гейт — Play/Stop службы жалоб на сервере:
    // на паузе POST отвечает 503, и ниже такая жалоба не уходит и не копится.
    if (!AUTO_REPORT_ENABLED) return notSent('disabled');
    if (autoBusy) return notSent('busy');
    try {
      // Явный opt-in технического обработчика: только он разрешает источник
      // «окно ошибки». Обычный showError/панель флаг не передаёт.
      const explicit = options && options.autoReport === true;
      const kind = ['js', 'net'].includes(source) ? source : explicit && source === 'modal' ? 'modal' : null;
      if (!kind) return notSent('unsupported_source');
      const body = String(text || '').trim().slice(0, AUTO_TEXT_MAX);
      if (body.length < 5) return notSent('empty');
      if (/\[авто\]/i.test(body)) return notSent('auto_report');
      if (source === 'js' && !/\b(?:Error|Exception|rejected|Uncaught)\b/i.test(body)) return notSent('not_exception');
      if (kind === 'net' && !(/(?:→|:|\s)(?:5\d\d|нет ответа|network|api-timeout)/i.test(body))) return notSent('not_server_error');
      // Право 🐞 личное: без него сервер всё равно ответит отказом.
      if (!allowed()) return notSent('no_permission');
      if (root.navigator && root.navigator.onLine === false) return notSent('offline');
      if (autoSent >= AUTO_SESSION_MAX) return notSent('session_limit');
      const mark = await autoFingerprint(kind, body);
      const marks = readAutoMarks();
      if (marks[mark] && Date.now() - marks[mark] < AUTO_TTL) return { status: 'already_sent' };
      // Отпечаток фиксируем ДО отправки: пока идёт запрос, второй такой же
      // вызов не должен создать вторую жалобу.
      marks[mark] = Date.now();
      writeAutoMarks(marks);
      autoBusy = true;
      const screen = screenNow();
      const payload = {
        reportId: newReportId(),
        kind: 'error',
        screen: screen,
        screenTitle: screenTitle(screen),
        message: '[авто] ' + kind + ': ' + body,
        expected: '',
        tech: collectTech()
      };
      try {
        // Авто-жалоба уходит молча: человек не нажимал кнопку и не должен
        // получать плашку «Жалоба отправлена» на каждый сбой приложения.
        const result = await sendNow(payload, { silent: true });
        // Сессионный лимит считает только принятые жалобы: отказы (пауза,
        // связь) не должны съедать его, иначе после Play сбор замолчал бы.
        if (!result || !result.duplicate) autoSent += 1;
        return result && result.duplicate ? { status: 'already_sent' } : { status: 'sent' };
      } catch (error) {
        // Связь пропала после обнаружения ошибки: очередь отдельно от отправки.
        if (isOfflineError(error)) { autoSent += 1; queueAdd(payload); return { status: 'queued' }; }
        // Stop службы (пауза): это не сбой связи. Отпечаток оставляем, чтобы
        // один и тот же сбой не долбил сервер, пока стоит пауза, и в очередь
        // ничего не кладём — после Play соберутся новые сбои.
        if (error && error.code === 'bug-service-paused') return notSent('bug-service-paused');
        delete marks[mark];
        writeAutoMarks(marks);
        return notSent(error && error.code ? String(error.code) : 'send_failed');
      } finally {
        autoBusy = false;
      }
    } catch (error) {
      autoBusy = false;
      return notSent('report_failed');
    }
  }

  // ===================== отправка =====================

  function isOfflineError(error) {
    if (root.navigator && root.navigator.onLine === false) return true;
    if (!error) return false;
    if (error.code === 'network' || error.code === 'no-session' || error.code === 'no-api-base') return true;
    return error.name === 'TypeError';
  }

  function reportError(error) {
    const code = error && error.code;
    // Пауза службы (Task 4): это не сбой связи. Жалоба не уходит в очередь и не
    // повторяется сама — человеку честно сказано, что приём остановлен.
    if (code === 'bug-service-paused') { fail('Приём жалоб приостановлен. Попробуйте позже'); return; }
    if (code === 'bug-report-not-allowed') { fail('Вам не выдано право сообщать об ошибках'); return; }
    if (code === 'bug-report-rate-limit') { fail('Слишком часто. Попробуйте позже'); return; }
    if (code === 'invalid-bug-report') { fail('Жалоба не отправлена: проверьте текст'); return; }
    fail('Жалоба не отправлена: ' + (error && error.message ? error.message : 'ошибка'));
  }

  function sentText(result, kind) {
    const number = result && Number(result.number) > 0 ? '№' + Number(result.number) : '';
    // Отсеянный шум (Task 5): сервер отложил текст как пустой или служебный.
    // Обещать «Жалоба отправлена» нельзя — в работу она не попала. Это же
    // правило для повтора уже отсеянной жалобы (duplicate + quarantined).
    if (result && result.quarantined) {
      return 'Сообщение получено, но похоже на пустое или служебное — в работу не взято';
    }
    const tail = result && result.duplicate ? ' (такая уже есть)' : '';
    // Пожелание подтверждаем своими словами: «План №7 добавлен», а не «Жалоба
    // отправлена» — иначе человек думает, что нажаловался.
    if (kind === 'plan') return (number ? 'План ' + number + ' добавлен' : 'План добавлен') + tail;
    if (!number) return 'Жалоба отправлена';
    return 'Жалоба ' + number + ' отправлена' + tail;
  }

  function apiBase() {
    const base = typeof nasApiBase === 'function' ? String(nasApiBase() || '') : '';
    return base.replace(/\/+$/, '');
  }

  async function postReport(payload) {
    const base = apiBase();
    if (!base) throw Object.assign(Error('Не настроен адрес сервера'), { code: 'no-api-base' });
    const user = typeof wtAuthUser === 'function' ? wtAuthUser() : null;
    if (!user || typeof user.getIdToken !== 'function') throw Object.assign(Error('Нужен вход в приложение'), { code: 'no-session' });
    const token = await user.getIdToken();
    if (!token) throw Object.assign(Error('Нужен вход в приложение'), { code: 'no-session' });
    let response;
    try {
      response = await fetch(base + '/api/v1/bugs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(payload),
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer'
      });
    } catch (error) {
      throw Object.assign(Error('Нет связи с сервером'), { code: 'network' });
    }
    let data = null;
    try { data = await response.json(); } catch (error) { data = null; }
    if (!response.ok) {
      const code = data && typeof data.error === 'string' ? data.error : 'http-' + response.status;
      throw Object.assign(Error(code), { code: code, status: response.status });
    }
    return data || {};
  }

  // Тело не должно превышать 32 КБ: сначала режем журнал и запросы, потом
  // ожидание. Текст жалобы и её номер не трогаем никогда.
  //
  // Вид сообщения: жалоба, сбой приложения или пожелание на будущее. У плана
  // журнала и запросов нет вовсе — он про «хочу так», а не про сбой, — поэтому
  // они снимаются здесь, в одном месте: так и повтор из очереди без сети уйдёт
  // без них. Версия и экран остаются: по ним видно, с какой сборки просили.
  function fitBody(payload) {
    const body = {
      reportId: payload.reportId,
      kind: payload.kind === 'error' ? 'error' : payload.kind === 'plan' ? 'plan' : 'complaint',
      screen: payload.screen,
      screenTitle: payload.screenTitle,
      message: payload.message,
      expected: payload.expected,
      tech: Object.assign({}, payload.tech || {})
    };
    if (body.kind === 'plan') { body.tech.console = []; body.tech.net = []; }
    const steps = [
      () => { body.tech.console = body.tech.console.slice(-10); body.tech.net = body.tech.net.slice(-5); },
      () => { body.tech.console = []; body.tech.net = []; },
      () => { body.expected = String(body.expected || '').slice(0, 500); },
      // Скриншот снимаем последним: без него жалоба остаётся понятной по
      // тексту, а без текста она бессмысленна.
      () => { delete body.tech.shot; delete body.tech.shotNote; }
    ];
    for (const step of steps) {
      if (JSON.stringify(body).length <= BODY_LIMIT) break;
      try { step(); } catch (error) { /* режем дальше */ }
    }
    return body;
  }

  async function sendNow(payload, options) {
    const body = fitBody(payload);
    const result = await postReport(body);
    // Авто-жалоба отправляется молча (см. autoReport): плашку показывает
    // только действие человека.
    if (!(options && options.silent === true)) toast(sentText(result, body.kind));
    return result;
  }

  async function flushQueue() {
    if (flushing) return;
    if (root.navigator && root.navigator.onLine === false) return;
    if (!readQueue().length) return;
    flushing = true;
    try {
      for (const item of readQueue()) {
        if (root.navigator && root.navigator.onLine === false) break;
        try {
          await sendNow(item);
          queueRemove(item.reportId);
        } catch (error) {
          if (isOfflineError(error)) break;   // связь пропала — ждём события online
          // Пауза службы (Task 4): очередь не трогаем и проход прекращаем.
          // Иначе каждая жалоба из очереди получила бы отказ, всплыло бы
          // столько же окон, а после Play отправлять было бы уже нечего.
          if (error && error.code === 'bug-service-paused') break;
          queueRemove(item.reportId);         // постоянный отказ: очередь не копим
          reportError(error);
        }
      }
    } finally {
      flushing = false;
    }
  }

  // ===================== окно =====================

  function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }

  // Окно жалобы двигается за заголовок: человек разговаривает и смотрит, что
  // происходит на экране, поэтому карточку можно сдвинуть в сторону. Позиция
  // держится в пределах окна браузера — утащить карточку за край нельзя.
  function startDrag(event) {
    if (!dialog || !event) return;
    if (Number(event.button) > 0) return;
    const target = event.target;
    if (target && typeof target.closest === 'function' && target.closest('button')) return;
    const rect = dialog.getBoundingClientRect();
    drag = { dx: event.clientX - rect.left, dy: event.clientY - rect.top, w: rect.width, h: rect.height };
    dialog.classList.add('is-dragging');
    try { dialog.setPointerCapture(event.pointerId); } catch (error) { /* без захвата тоже тянется */ }
    if (typeof event.preventDefault === 'function') event.preventDefault();
  }

  function moveDrag(event) {
    if (!drag || !dialog || !event) return;
    const maxX = Math.max(0, (Number(root.innerWidth) || 0) - drag.w);
    const maxY = Math.max(0, (Number(root.innerHeight) || 0) - drag.h);
    dialog.style.left = Math.round(clamp(event.clientX - drag.dx, 0, maxX)) + 'px';
    dialog.style.top = Math.round(clamp(event.clientY - drag.dy, 0, maxY)) + 'px';
  }

  function endDrag() {
    if (!drag) return;
    drag = null;
    if (dialog) dialog.classList.remove('is-dragging');
  }

  // При открытии окно снова встаёт по центру сверху: там оно не закрывает
  // главное, а дальше человек сам двигает его, куда удобно.
  function placeDialog() {
    if (!dialog) return;
    const rect = dialog.getBoundingClientRect();
    const width = Number(root.innerWidth) || 0;
    const left = Math.max(8, Math.round((width - rect.width) / 2));
    dialog.style.margin = '0';
    dialog.style.left = left + 'px';
    dialog.style.top = '64px';
  }

  function ensureDialog() {
    if (dialog) return dialog;
    dialog = document.createElement('dialog');
    dialog.className = 'bug-report-dialog';
    dialog.setAttribute('aria-label', 'Сообщить об ошибке');
    dialog.innerHTML = DIALOG_HTML;
    dialog.addEventListener('click', event => {
      const target = event && event.target;
      if (!target || typeof target.closest !== 'function') return;
      if (target.closest('[data-bug-send]')) { void submit(); return; }
      if (target.closest('[data-bug-shot]')) { void takeShot(false); return; }
      if (target.closest('[data-bug-mark]')) { void takeShot(true); return; }
      if (target.closest('[data-bug-shot-remove]')) { clearShot(); return; }
      // Жалоба №68: нажатие на сам снимок открывает его на весь экран.
      if (target.closest('[data-bug-shot-open]')) { openShotView(); return; }
      if (target.closest('[data-bug-admin]')) { openAdminBugs(); return; }
      if (target.closest('[data-bug-cancel]')) { dialog.close(); return; }
    });
    // Заголовок — ручка: тянем окно мышью или пальцем. Захват указателя на
    // самом окне держит движение, даже если палец ушёл за его край.
    const head = dialog.querySelector('[data-bug-drag]');
    if (head) head.addEventListener('pointerdown', startDrag);
    // Галочка плана переключает окно сразу: заголовок и подсказку поля.
    dialog.addEventListener('change', event => {
      const target = event && event.target;
      if (!target || typeof target.closest !== 'function') return;
      if (target.closest('[data-bug-plan]')) syncPlanMode(!!target.checked);
    });
    dialog.addEventListener('pointermove', moveDrag);
    dialog.addEventListener('pointerup', endDrag);
    dialog.addEventListener('pointercancel', endDrag);
    // Окно не модальное (show), поэтому Esc браузер сам не обрабатывает.
    dialog.addEventListener('keydown', event => {
      if (!event) return;
      if (event.key === 'Escape') { dialog.close(); return; }
      // Жалоба №68: снимок открывается и с клавиатуры, как обычная кнопка.
      const target = event.target;
      if (target && typeof target.closest === 'function' && target.closest('[data-bug-shot-open]') &&
          (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault();
        openShotView();
      }
    });
    // Esc закрывает окно, но следующий показ должен получить новый номер жалобы.
    dialog.addEventListener('close', () => {
      reportId = ''; endDrag(); closeShotView(false);
      const opener = dialogOpener; dialogOpener = null;
      if (opener && typeof __wtFocusReturn === 'function') {
        __wtFocusReturn(opener, () => document.getElementById('bugReportButton') || document.querySelector('[data-bug-report]'));
      }
    });
    document.body.append(dialog);
    return dialog;
  }

  function field(selector) {
    const node = dialog ? dialog.querySelector(selector) : null;
    return node || null;
  }

  // Галочка «Это не жалоба, а план на будущее»: то же окно, но заголовок и
  // подсказка поля говорят про пожелание. Обратно — прежние слова, чтобы
  // человек не отправил жалобу, думая, что пишет план.
  function syncPlanMode(plan) {
    const title = field('[data-bug-title]');
    if (title) title.textContent = plan ? '💡 План на будущее' : '🐞 Сообщить об ошибке';
    const message = field('[data-bug-message]');
    if (message) {
      const hint = plan ? 'Что хочу сделать и зачем' : 'Что вы делали и что пошло не так';
      message.placeholder = hint;
      message.setAttribute('aria-label', hint);
    }
  }

  function openDialog() {
    if (typeof canBugReport === 'function' && !canBugReport()) { fail('Вам не выдано право сообщать об ошибках'); return; }
    ensureDialog();
    // Окно не модальное: экран за ним виден и живой — можно смотреть, что
    // происходит, пока рассказываешь о проблеме. Повторное нажатие 🐞 не
    // открывает второе окно, а возвращает к уже открытому.
    if (dialog.open) {
      const opened = field('[data-bug-message]');
      if (opened && typeof opened.focus === 'function') { try { opened.focus(); } catch (error) { /* фокус не критичен */ } }
      return;
    }
    reportId = newReportId();
    dialogOpener = document.activeElement;
    const message = field('[data-bug-message]');
    // Галочка плана сбрасывается: новое окно всегда начинает с жалобы.
    const plan = field('[data-bug-plan]');
    // «Жалобы» видит только администратор: остальным эта кнопка не нужна и
    // только занимала бы место в маленькой карточке.
    const adminButton = field('[data-bug-admin]');
    if (adminButton) adminButton.hidden = !isAdminNow();
    if (message) message.value = '';
    if (plan) plan.checked = false;
    // Скриншот прошлой жалобы не переносится в новую.
    clearShot();
    syncPlanMode(false);
    if (typeof dialog.show === 'function') { try { dialog.show(); } catch (error) { dialog.setAttribute('open', ''); } }
    else dialog.setAttribute('open', '');
    placeDialog();
    if (message && typeof message.focus === 'function') { try { message.focus(); } catch (error) { /* фокус не критичен */ } }
  }

  async function submit() {
    if (sending) return;
    const messageNode = field('[data-bug-message]');
    const planNode = field('[data-bug-plan]');
    const isPlan = !!(planNode && planNode.checked);
    const message = String(messageNode && messageNode.value || '').trim();
    // Поля «Что вы ожидали?» в окне больше нет (жалоба №12): договор с сервером
    // оставляет это поле, поэтому оно уходит пустым.
    const expected = '';
    if (message.length < MESSAGE_MIN) {
      fail(isPlan ? 'Опишите, что хотите сделать (не короче 5 символов)' : 'Опишите, что не так (не короче 5 символов)');
      return;
    }
    if (message.length > MESSAGE_MAX) { fail('Слишком длинный текст жалобы'); return; }
    // Технические данные прикладываются всегда (жалоба №47): галочки больше
    // нет. Скриншот — необязательная картинка рядом с ними.
    const tech = collectTech();
    if (shotAllowed(shot)) {
      tech.shot = shot;
      if (shotNote) tech.shotNote = shotNote;
    }
    const payload = {
      reportId: reportId || newReportId(),
      // Пожелание уходит своим видом: в списке жалоб его не будет, а план в
      // админке пополнится (договор, раздел 9).
      kind: isPlan ? 'plan' : 'complaint',
      screen: screenNow(),
      screenTitle: '',
      message: message,
      expected: expected,
      tech: tech
    };
    payload.screenTitle = screenTitle(payload.screen);
    sending = true;
    const sendButton = field('[data-bug-send]');
    if (sendButton) sendButton.disabled = true;
    try {
      await sendNow(payload);
      if (dialog) dialog.close();
    } catch (error) {
      if (isOfflineError(error)) {
        queueAdd(payload);
        if (dialog) dialog.close();
        toast(isPlan ? '📴 План сохранён — уйдёт при связи' : '📴 Жалоба сохранена — уйдёт при связи', false);
      } else {
        reportError(error);
      }
    } finally {
      sending = false;
      if (sendButton) sendButton.disabled = false;
    }
  }

  // «Отправить разработчику» из окна ошибки (договор п. 1.1). Только по
  // нажатию, никакой автоматической отправки: та же жалоба, но kind='error',
  // текст ошибки вместо описания и пустое ожидание. Повторы одной и той же
  // ошибки сервер склеивает сам и возвращает номер прежней жалобы.
  async function sendErrorReport(text) {
    const message = String(text || '').trim().slice(0, MESSAGE_MAX);
    if (message.length < MESSAGE_MIN) { fail('Текст ошибки пуст — сообщить нечего'); return; }
    if (typeof canBugReport === 'function' && !canBugReport()) { fail('Вам не выдано право сообщать об ошибках'); return; }
    if (sending) return;
    const screen = screenNow();
    const payload = {
      reportId: newReportId(),
      kind: 'error',
      screen: screen,
      screenTitle: screenTitle(screen),
      message: message,
      expected: '',
      tech: collectTech()
    };
    sending = true;
    try {
      await sendNow(payload);
    } catch (error) {
      if (isOfflineError(error)) {
        queueAdd(payload);
        toast('📴 Жалоба сохранена — уйдёт при связи', false);
      } else {
        reportError(error);
      }
    } finally {
      sending = false;
    }
  }

  // ===================== бейдж и переход в админку =====================

  function isAdminNow() {
    try { return typeof canAdmin === 'function' && canAdmin(); } catch (error) { return false; }
  }

  // Слово «задача» в нужном числе: «1 задача → 2 задачи».
  function tasksWord(count) {
    const tens = count % 100;
    const ones = count % 10;
    if (tens >= 11 && tens <= 14) return 'задач';
    if (ones === 1) return 'задача';
    if (ones >= 2 && ones <= 4) return 'задачи';
    return 'задач';
  }

  async function apiGet(path) {
    const base = apiBase();
    if (!base) throw Object.assign(Error('Не настроен адрес сервера'), { code: 'no-api-base' });
    const user = typeof wtAuthUser === 'function' ? wtAuthUser() : null;
    if (!user || typeof user.getIdToken !== 'function') throw Object.assign(Error('Нужен вход в приложение'), { code: 'no-session' });
    const token = await user.getIdToken();
    let response;
    try {
      response = await fetch(base + path, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + token },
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
    if (!response.ok) throw Object.assign(Error('http-' + response.status), { status: response.status });
    return payload || {};
  }

  // Бейдж на кнопке 🐞 — только администратору и только когда есть о чём
  // сказать: сколько задач в работе (итерации пачки) и сколько новых жалоб.
  // Ошибки сети молчат: значок не стоит окна ошибки и повторов.
  function paintBadge(node, inWork, fresh, stages) {
    const badge = node ? node.querySelector('.bug-report-fab-badge') : null;
    if (!badge) return;
    const total = inWork + fresh;
    badge.hidden = !total;
    badge.textContent = total ? String(total) : '';
    const parts = [];
    if (inWork) parts.push('в работе ' + inWork + ' ' + tasksWord(inWork) + (stages.length ? ' (' + stages.join(', ') + ')' : ''));
    if (fresh) parts.push('новых жалоб ' + fresh);
    node.title = parts.length ? parts.join(', ') : 'Сообщить об ошибке';
    node.setAttribute('aria-label', node.title);
  }

  async function refreshBadge() {
    const node = button;
    if (!node) return;
    if (!isAdminNow()) { paintBadge(node, 0, 0, []); return; }
    if (badgeBusy) return;
    badgeBusy = true;
    try {
      const [batches, bugs] = await Promise.all([
        apiGet('/api/v1/bugs/batches?limit=50').catch(() => null),
        apiGet('/api/v1/bugs?status=all&limit=1').catch(() => null)
      ]);
      if (!isAdminNow()) { paintBadge(node, 0, 0, []); return; }
      const list = batches && Array.isArray(batches.batches) ? batches.batches : [];
      const busy = list.filter(batch => BATCH_BUSY.includes(String(batch && batch.status || '')));
      const stages = [...new Set(busy.map(batch => BATCH_STAGE_LABELS[String(batch.status)]).filter(Boolean))];
      const fresh = Number(bugs && bugs.counts && bugs.counts.new) || 0;
      paintBadge(node, busy.length, fresh, stages);
    } catch (error) {
      /* значок не критичен */
    } finally {
      badgeBusy = false;
    }
  }

  function stopBadge() {
    if (!badgeTimer) return;
    clearInterval(badgeTimer);
    badgeTimer = null;
  }

  function startBadge() {
    if (badgeTimer) return;
    void refreshBadge();
    badgeTimer = setInterval(() => {
      // Скрытая вкладка не опрашивает сервер: вернувшись, человек получит
      // свежее число при следующем тике.
      if (document.hidden || !isAdminNow()) { stopBadge(); return; }
      void refreshBadge();
    }, BADGE_MS);
  }

  // «Жалобы» в окне жалобы: закрыть карточку и открыть админку на разделе
  // жалоб. Путь тот же, что у нижнего меню и у матрицы прав: switchTab('admin')
  // плюс switchAdminTab('bugs') — своих переключателей не изобретаем.
  function openAdminBugs() {
    if (dialog) { try { dialog.close(); } catch (error) { /* окно уже закрыто */ } }
    try {
      if (typeof switchTab === 'function') switchTab('admin', document.getElementById('nav-admin'));
      if (typeof switchAdminTab === 'function') {
        const tabButton = document.querySelector('.admin-tab-btn[onclick*="switchAdminTab(\'bugs\'"]');
        switchAdminTab('bugs', tabButton);
      }
    } catch (error) { /* админка недоступна — остаёмся на месте */ }
  }

  // ===================== кнопка =====================

  function allowed() {
    try { return typeof canBugReport === 'function' && canBugReport(); } catch (error) { return false; }
  }

  function ensureButton() {
    if (button) return button;
    button = document.createElement('button');
    button.type = 'button';
    button.id = 'bugReportButton';
    button.className = 'bug-report-fab';
    button.textContent = '🐞';
    button.title = 'Сообщить об ошибке';
    button.setAttribute('aria-label', 'Сообщить об ошибке');
    button.hidden = true;
    // Бейдж — отдельный элемент внутри кнопки, чтобы число не сдвигало и не
    // закрывало саму иконку. Скрыт, пока считать нечего (часть 4).
    const badge = document.createElement('span');
    badge.className = 'bug-report-fab-badge';
    badge.hidden = true;
    button.append(badge);
    button.addEventListener('click', openDialog);
    document.body.append(button);
    return button;
  }

  // Кнопка видна только вошедшему человеку с правом: до готовности прав и на
  // экранах входа/ожидания её нет.
  function syncButton() {
    const node = ensureButton();
    let ready = true;
    try { ready = !document.body || document.body.getAttribute('data-perms-ready') === '1'; } catch (error) { ready = true; }
    node.hidden = !(ready && allowed());
    return node.hidden;
  }

  // Табель — отдельный полноэкранный слой (.tn-app) со своей нижней строкой
  // состояния и вкладками. Кнопку поднимаем над ними классом body.tabel-open:
  // без этого она закрывала бы «Справочник» и «Историю» табеля
  // (жалоба владельца 02.12.2026). Следим за появлением слоя, а не за нажатием
  // «Табель»: слой открывается и из лобби, и из настроек линии.
  function syncTabelLayer() {
    try {
      const app = document.querySelector('.tn-app');
      const open = !!(app && !app.hidden);
      document.body.classList.toggle('tabel-open', open);
    } catch (error) { /* разметка без табеля — класс не нужен */ }
  }

  function start() {
    if (typeof document === 'undefined') return;
    ensureButton();
    syncButton();
    syncTabelLayer();
    // Состояние входа меняет updateNavUI (02-permissions.js): подписываемся на
    // него, чтобы кнопка появлялась сразу после входа без перезагрузки.
    const previous = root.updateNavUI;
    if (typeof previous === 'function' && !previous.__bugReportWrapped) {
      const wrapped = function () {
        const out = previous.apply(this, arguments);
        try { syncButton(); if (isAdminNow()) startBadge(); else stopBadge(); } catch (error) { /* кнопка не критична */ }
        return out;
      };
      wrapped.__bugReportWrapped = true;
      root.updateNavUI = wrapped;
    }
    root.addEventListener('online', () => { void flushQueue(); syncButton(); });
    root.addEventListener('offline', () => { /* очередь ждёт связи */ });
    // Вернулись на вкладку — бейдж снова живой (на скрытой он молчит).
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && isAdminNow()) { startBadge(); void refreshBadge(); }
    });
    // Слой табеля появляется и исчезает асинхронно (модель грузится по клику),
    // поэтому наблюдаем за разметкой: childList — сам слой, attributes — его
    // признак hidden (фонтовый режим прячет табель тем же атрибутом).
    if (typeof MutationObserver === 'function') {
      const observer = new MutationObserver(syncTabelLayer);
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'class'] });
    }
    // Очередь прошлого запуска: отправляем сразу, если сеть есть.
    void flushQueue();
    // Очередь после Play: жалоба, оставшаяся в телефоне из-за паузы или
    // пропавшей связи, уходит сама в течение минуты, без перезагрузки.
    setInterval(() => { if (readQueue().length) void flushQueue(); }, 60000);
    // Бейдж у администратора (часть 4): сразу, а дальше раз в минуту.
    if (isAdminNow()) startBadge();
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
    else start();
  }

  root.SamosvalBugReport = Object.freeze({
    newReportId: newReportId,
    collectTech: collectTech,
    parseNetLine: parseNetLine,
    screenNow: screenNow,
    flushQueue: flushQueue,
    open: openDialog,
    syncButton: syncButton,
    sendErrorReport: sendErrorReport,
    // Тело запроса и подпись ответа: по ним проверяется, что пожелание уходит
    // планом (без журнала и запросов) и подтверждается «План №N добавлен».
    fitBody: fitBody,
    sentText: sentText,
    // Скриншот жалобы (№47): проверка картинки и ограничение размера.
    shotAllowed: shotAllowed,
    // Жалоба №54: перевод современных цветов и честная причина сбоя снимка.
    shotCssColors: shotCssColors,
    shotFailReason: shotFailReason,
    // Автоловля (часть 1) и бейдж (часть 4): по ним проверяются ограничители —
    // дедупликация по отпечатку, лимит за сессию и число на кнопке.
    autoReport: autoReport,
    autoFingerprint: autoFingerprint,
    refreshBadge: refreshBadge,
    openAdminBugs: openAdminBugs
  });
  // Окно ошибки (18-line-ui.js, кнопка «Отправить разработчику») зовёт эту
  // функцию по имени: модуль грузится отдельным файлом и своей области не видит.
  root.sendBugReportFromError = function (text) { return sendErrorReport(text); };
  // Точка авто-ловли для ядра (00-config-state.js, 18-line-ui.js): исключения
  // JS, запросы без ответа и 5xx, а также окно ошибки только с явным opt-in
  // технического обработчика. Своей области у ядра нет, поэтому имя одно и то
  // же во всех модулях.
  root.__wtAutoError = function (source, text, options) { return autoReport(source, text, options); };
})(typeof window !== 'undefined' ? window : globalThis);
