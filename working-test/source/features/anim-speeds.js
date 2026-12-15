(function(){
  if (window.__animSpeedsV7) return;
  window.__animSpeedsV7 = true;

  const SPEEDS_KEY = 'wt_anim_speeds_v1';
  const DEFAULTS = { overall: 1, fill: 1, shake: 1, wave: 1 };

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function loadSpeeds() {
    try {
      const raw = localStorage.getItem(SPEEDS_KEY);
      if (!raw) return { ...DEFAULTS };
      const s = JSON.parse(raw);
      return {
        overall: clamp(s.overall ?? 1, 0.2, 4.0),
        fill: clamp(s.fill ?? 1, 0.2, 4.0),
        shake: clamp(s.shake ?? 1, 0.2, 4.0),
        wave: clamp(s.wave ?? 1, 0.2, 4.0),
      };
    } catch(e) { return { ...DEFAULTS }; }
  }
  function saveSpeeds(s) { try { localStorage.setItem(SPEEDS_KEY, JSON.stringify(s)); } catch(e) {} }

  function getTimings() {
    const s = loadSpeeds();
    return {
      ARRIVE: 3.5 * s.overall,
      LOAD_OUT: 3.5 * s.overall,
      LOAD_FILL: 1.5 * s.overall * s.fill,
      SHAKE: 0.35 * s.shake,
      WAVE_MS: 260 * s.wave,
      SETTLE: 0.8 * s.overall,
      SETTLE_DELAY_MS: 500 * s.overall,
      BUMP: 0.35 * s.overall
    };
  }

  const ANIM_EASE = 'cubic-bezier(0.4, 0.0, 0.2, 1)';

  // ===== CSS =====
  ['arrive-fix-css', 'visual-cards-css', 'visual-cards-v2-css', 'domino-bump-css', 'focus-arrive-css', 'anim-speeds-css'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.remove();
  });

  const css = document.createElement('style');
  css.id = 'anim-speeds-css';
  css.textContent = `
    .truck-card {
      height: 142px !important; min-height: 142px !important; max-height: 142px !important;
      padding: 10px 12px !important; margin-bottom: 10px !important;
      box-sizing: border-box !important; display: flex !important; flex-direction: column !important;
      gap: 8px !important; overflow: hidden !important; position: relative !important; z-index: 2 !important;
      border-width: 1px !important; border-radius: 12px !important; will-change: transform, box-shadow;
    }
    .truck-card.arrived {
      border-color: var(--warning) !important;
      box-shadow: 0 0 0 1px var(--warning), 0 0 10px rgba(245, 158, 11, 0.35) !important;
    }
    .truck-card.faded:not(.arrived) { background: #131b2e !important; }
    /* Затемняется содержимое карточки по частям, а не весь верхний блок:
       надписи «Больше не приедет» и «ТТН забрал» остаются яркими, чтобы их
       было видно сразу. */
    .truck-card.faded:not(.arrived) .truck-top > .truck-info,
    .truck-card.faded:not(.arrived) .truck-identity > :not(.absent-mark) { opacity: 0.35 !important; filter: grayscale(50%) !important; }
    .truck-card.faded .absent-mark.ttn-mark { color: #4ade80 !important; }
    .truck-card.faded:not(.arrived) .action-row > .btn-arrive,
    .truck-card.faded:not(.arrived) .action-row > .btn-quick { opacity: 0.35 !important; filter: grayscale(50%) !important; }
    .truck-card .truck-top { flex: 1 1 auto !important; display: flex !important; gap: 12px !important; min-height: 0 !important; overflow: hidden !important; }
    .truck-card .truck-identity {
      flex: 0 0 130px !important; width: 130px !important;
      display: flex !important; flex-direction: column !important; justify-content: center !important;
      gap: 4px !important; min-width: 0 !important; overflow: hidden !important;
    }
    .truck-card .truck-brand {
      font-size: 10.5px !important; font-weight: 700 !important; color: var(--muted) !important;
      text-transform: uppercase !important; letter-spacing: 0.6px !important; line-height: 1 !important;
      /* Аудит 106, п.23, раунд 1: план требует «без обрезки». Типографика
         марки не меняется (10,5 / 700 / цвет / регистр), но длинная и слитная
         марка переносится целиком, а не обрезается многоточием. Короткая
         марка остаётся в одну строку — карточка не растёт без нужды. */
      overflow: visible !important; text-overflow: clip !important;
      white-space: normal !important; overflow-wrap: anywhere !important;
    }
    .truck-card .truck-plate-wrap { display: flex !important; min-width: 0 !important; }
    .truck-card .truck-plate-wrap .ru-plate { height: 34px !important; margin: 0 !important; }
    .truck-card .truck-plate-wrap .ru-plate-main { font-size: 20px !important; padding: 0 6px !important; gap: 1px !important; }
    .truck-card .truck-plate-wrap .ru-plate-main .plate-letter { font-size: 20px !important; }
    .truck-card .truck-plate-wrap .ru-plate-main .plate-digit { font-size: 21px !important; letter-spacing: 1.5px !important; }
    .truck-card .truck-plate-wrap .ru-plate-region { width: 28px !important; min-width: 28px !important; max-width: 28px !important; padding: 1px 0 !important; }
    .truck-card .truck-plate-wrap .ru-plate-region .region-code.region-2 { font-size: 13px !important; }
    .truck-card .truck-plate-wrap .ru-plate-region .region-code.region-3 { font-size: 12px !important; }
    .truck-card .truck-plate-wrap .ru-plate-region .region-rus { font-size: 5px !important; }
    .truck-card .truck-plate-wrap .ru-plate-region .ru-plate-flag { width: 12px !important; height: 7.5px !important; }
    .truck-card .truck-info {
      flex: 1 1 auto !important; min-width: 0 !important;
      display: flex !important; flex-direction: column !important;
      justify-content: center !important; gap: 3px !important; overflow: hidden !important;
    }
    .truck-card .info-row {
      font-size: 12px !important; line-height: 1.2 !important;
      white-space: nowrap !important; overflow: hidden !important; text-overflow: ellipsis !important;
      color: var(--muted) !important; display: flex !important; align-items: center !important; gap: 4px !important;
    }
    .truck-card .info-row b { color: var(--text) !important; font-weight: 700 !important; }
    .truck-card .info-row.info-trip { color: #93c5fd !important; font-weight: 800 !important; font-size: 12px !important; }
    .truck-card .info-row.info-trip b { color: #93c5fd !important; }
    .truck-card .info-row.info-load b { color: #38bdf8 !important; }
    .truck-card .info-row.info-arrive { color: #f59e0b !important; font-weight: 700 !important; }
    .truck-card .info-row.info-arrive b { color: #f59e0b !important; }
    .truck-card .action-row {
      flex: 0 0 44px !important; height: 44px !important; margin: 0 !important;
      display: grid !important; grid-template-columns: auto 1fr 46px 46px !important;
      gap: 5px !important; align-items: stretch !important;
    }
    .truck-card .btn {
      min-height: 0 !important; height: 100% !important;
      padding: 4px 6px !important; font-size: 11px !important; font-weight: 700 !important;
      overflow: hidden !important; text-overflow: ellipsis !important; white-space: nowrap !important; line-height: 1.1 !important;
    }
    .truck-card .btn-arrive .idle-timer { font-size: 16px !important; }
    /* «Ходка» — тот же таймер по смыслу, но разметка давала inline 14px.
       Правило перекрывает inline и держит оба таймера одного размера. */
    .truck-card .btn-arrive .cooldown-timer { font-size: 16px !important; }
    .truck-card .btn-arrive .idle-label { font-size: 10px !important; }
    /* Значки — векторные (core/35-line-icons.js), поэтому размер задаётся не
       в font-size: значок растягивается на всю площадь кнопки (сама кнопка
       46×46 не меняется), цвет внутри SVG задан самим значком. */
    .truck-card .btn-ttn, .truck-card .btn-no-return {
      font-size: 0 !important; padding: 2px !important; background: #4b5563 !important;
      color: #fff !important;
    }
    .truck-card .btn-ttn { border: 1px solid #94a3b8 !important; }
    .truck-card .btn-no-return { border: 1px solid #6b7280 !important; }
    .truck-card .btn-ttn svg, .truck-card .btn-no-return svg {
      width: 100% !important; height: 100% !important; display: block !important;
    }
    .truck-card .btn-ttn.active-ttn, .truck-card .btn-no-return.active-no-return {
      background: #166534 !important; border: 1px solid #4ade80 !important;
    }
    /* Выключенная кнопка не должна сохранять свой цвет: у ТТН и «не приедет»
       цвет задан с !important, поэтому серый disabled повторяется здесь.
       Исключение — выполненное действие: зелёный остаётся, меняется только
       прозрачность, иначе «ТТН забрана» и «самосвал больше не приедет»
       выглядели бы выключенными. */
    .truck-card .btn:disabled {
      background: #475569 !important; color: #cbd5e1 !important;
      border-color: transparent !important; opacity: 0.6 !important;
    }
    .truck-card .btn-ttn.active-ttn:disabled,
    .truck-card .btn-no-return.active-no-return:disabled {
      background: #166534 !important; border: 1px solid #4ade80 !important;
      opacity: 1 !important;
    }
    .truck-card.anim-up { z-index: 100 !important; }
    .truck-card.anim-down { z-index: 1 !important; }
    .truck-card.anim-loading {
      z-index: 1 !important;
      box-shadow: 0 6px 22px rgba(0, 0, 0, 0.6), 0 0 0 1px rgba(34, 197, 94, 0.45) !important;
    }
    .truck-card.anim-front {
      z-index: 100 !important;
      box-shadow:
        0 16px 45px rgba(0, 0, 0, 0.7),
        0 0 0 2px var(--warning),
        0 0 20px rgba(245, 158, 11, 0.6) !important;
    }
    #trucksLineList { overflow: hidden !important; }

    /* Тряска НЕ описана правилом с animation !important.
       Аудит 106, п.14 (ревью, I-2): правило на .shaking подменяло
       animation FLIP-перестановки — то же свойство, — и на время тряски
       вертикальный сдвиг приезда пропадал: карточка мгновенно вставала на
       конечное место (прыжок ~167 px), а после снятия класса FLIP стартовал
       заново с прежнего места (второй прыжок). Теперь тряска идёт через
       Web Animations API по независимому свойству translate (см. shakeCard):
       оно складывается с transform FLIP-а, а не заменяет его.
       Класс .shaking остался только меткой «карточка трясётся» — по нему
       line-motion-no-block-browser.py отличает занятую карточку. */
    @keyframes dominoBump {
      0%   { transform: translateY(0); }
      30%  { transform: translateY(-3px); }
      60%  { transform: translateY(1.5px); }
      100% { transform: translateY(0); }
    }
    .truck-card.bumping {
      animation: dominoBump var(--bump-dur, 0.35s) ease-out !important;
    }
    @keyframes arriveFlyFront {
      0%   { transform: translateY(var(--from-y, 0px)) scale(1); }
      10%  { transform: translateY(calc(var(--from-y, 0px) * 0.9)) scale(1.03); }
      90%  { transform: translateY(0) scale(1.03); }
      100% { transform: translateY(0) scale(1); }
    }
    @keyframes gapFillFly {
      0%   { transform: translateY(var(--from-y, 0px)) scale(1); }
      15%  { transform: translateY(calc(var(--from-y, 0px) * 0.7)) scale(1.03); }
      85%  { transform: translateY(0) scale(1.03); }
      100% { transform: translateY(0) scale(1); }
    }

    /* ===== UI настроек ===== */
    .speed-slider-row { padding: 10px 0; border-bottom: 1px solid var(--border); }
    .speed-slider-row:last-of-type { border-bottom: none; }
    .speed-label-row { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; }
    .speed-label { font-size: 13px; font-weight: 600; }
    .speed-value { font-size: 13px; font-weight: 800; color: var(--primary); font-variant-numeric: tabular-nums; }
    .speed-slider { width: 100%; accent-color: var(--primary); height: 24px; }
    .speed-presets { display: flex; gap: 6px; margin-bottom: 12px; }
    .speed-preset-btn { flex: 1; padding: 8px 4px; font-size: 11px; font-weight: 700; border-radius: 8px; line-height: 1.3; }
  `;
    css.textContent += `
      .truck-card{height:auto!important;min-height:154px!important;max-height:none!important}
      .truck-card .truck-top{min-height:76px!important;flex:1 0 auto!important;align-items:center!important;gap:10px!important;overflow:visible!important}
      .truck-card .truck-identity{flex:0 0 148px!important;width:148px!important;overflow:visible!important}
      .truck-card .truck-brand{max-width:148px!important;line-height:1.25!important}
      .truck-card .truck-plate-wrap{width:max-content!important;max-width:100%!important;overflow:visible!important}
      .truck-card .truck-plate-wrap .ru-plate{flex-shrink:0!important;white-space:nowrap!important}
      .truck-card .truck-info{gap:5px!important;overflow:visible!important;align-self:stretch!important}
      .truck-card .truck-info .info-row{white-space:normal!important;overflow:visible!important;line-height:1.25!important;min-width:0!important}
      .truck-card .truck-info .info-trip{flex-wrap:wrap!important;font-size:12px!important;gap:3px!important}
      .truck-card .truck-info .info-load,.truck-card .truck-info .info-arrive{display:flex!important;flex-direction:column!important;align-items:flex-start!important;gap:1px!important;padding:4px 6px!important;border-radius:7px!important}
      .truck-card .truck-info .info-load{background:rgba(56,189,248,.08)!important}
      .truck-card .card-status-label{color:var(--muted)!important;font-size:11px!important;font-weight:500!important}
      .truck-card .load-age-card{font-size:12px!important;overflow-wrap:normal!important}
      .truck-card .truck-info .info-arrive{background:rgba(245,158,11,.08)!important;font-size:12px!important}
      .truck-card .card-arrival-time{font-size:12px!important}
      .truck-card .card-arrival-author{font-size:11px!important;color:var(--muted)!important;max-width:100%!important;white-space:nowrap!important;overflow:hidden!important;text-overflow:ellipsis!important;font-weight:500!important}
      @media(max-width:360px){
        .truck-card .truck-identity{flex-basis:132px!important;width:132px!important}
        .truck-card .truck-brand{max-width:132px!important}
        .truck-card .truck-top{gap:8px!important}
        .truck-card .truck-plate-wrap .ru-plate-main{font-size:18px!important;padding:0 4px!important}
        .truck-card .truck-plate-wrap .ru-plate-main .plate-letter{font-size:18px!important}
        .truck-card .truck-plate-wrap .ru-plate-main .plate-digit{font-size:19px!important;letter-spacing:1px!important}
        /* D4: таймер 16 px на 320 px. Ослабляем только зазоры и отступы
           строки действий; высота кнопок 44 и ширина значков 46 не меняются. */
        .truck-card .load-age-card{font-size:12px!important}
        .truck-card .action-row{gap:3px!important}
        .truck-card .action-row .btn{padding:4px 4px!important}
      }
    `;
  document.head.appendChild(css);

  // ===== Утилиты =====
  function parseCubicBezier(str) {
    const m = String(str).match(/cubic-bezier\(\s*([\d.\-]+)\s*,\s*([\d.\-]+)\s*,\s*([\d.\-]+)\s*,\s*([\d.\-]+)\s*\)/);
    if (!m) return [0.4, 0.0, 0.2, 1];
    return [parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]), parseFloat(m[4])];
  }
  function cubicBezierProgress(t, p1x, p1y, p2x, p2y) {
    function A(a1, a2) { return 1 - 3 * a2 + 3 * a1; }
    function B(a1, a2) { return 3 * a2 - 6 * a1; }
    function C(a1) { return 3 * a1; }
    function calcBezier(t, a1, a2) { return ((A(a1, a2) * t + B(a1, a2)) * t + C(a1)) * t; }
    function getSlope(t, a1, a2) { return 3 * A(a1, a2) * t * t + 2 * B(a1, a2) * t + C(a1); }
    function getTForX(x) {
      let t = x;
      for (let i = 0; i < 8; i++) {
        const slope = getSlope(t, p1x, p2x);
        if (slope === 0) return t;
        const x2 = calcBezier(t, p1x, p2x) - x;
        t -= x2 / slope;
      }
      return t;
    }
    const tf = getTForX(t);
    return calcBezier(tf, p1y, p2y);
  }

  let activeScrollRaf = null;
  function startSyncScroll(targetDelta, durationSec, easingStr) {
    if (activeScrollRaf) { cancelAnimationFrame(activeScrollRaf); activeScrollRaf = null; }
    const startScroll = window.scrollY;
    const startTime = performance.now();
    const [p1x, p1y, p2x, p2y] = parseCubicBezier(easingStr);
    const durMs = durationSec * 1000;
    function tick() {
      const elapsed = performance.now() - startTime;
      const t = Math.min(1, elapsed / durMs);
      const eased = cubicBezierProgress(t, p1x, p1y, p2x, p2y);
      const next = startScroll + targetDelta * eased;
      const maxScroll = document.documentElement.scrollHeight - window.innerHeight;
      window.scrollTo(0, Math.max(0, Math.min(maxScroll, next)));
      if (t < 1) activeScrollRaf = requestAnimationFrame(tick);
      else activeScrollRaf = null;
    }
    activeScrollRaf = requestAnimationFrame(tick);
  }

  function formatReis(n) {
    if (n === 0) return 'Нет рейсов';
    // Аудит 106, п.24. Суффикс «-й» делает числительное порядковым, а
    // порядковое в русском всегда согласуется с именительным падежом
    // единственного числа: «второй рейс», «пятый рейс», «одиннадцатый рейс»,
    // «двадцатый рейс». Формы «рейса»/«рейсов» относятся к количественному
    // числительному («два рейса», «пять рейсов») и с «-й» не сочетаются.
    // Не возвращайте сюда плюральную ветку: она даёт «2-й рейса», «5-й рейсов».
    return n + '-й рейс';
  }

  // ===== Тряска =====
  //
  // Аудит 106, п.14. Тряска — отклик на жест, а не подтверждение результата:
  // она появляется и когда очередь приняла действие, и когда отказала (A15).
  // Поэтому она не говорит «записано», а просто показывает нажатие, идёт ПОСЛЕ
  // локальной записи и не задерживает её (см. обёртки ниже).
  //
  // Ревью, I-2: раньше тряска была правилом `.truck-card.shaking {
  // animation: cardShake ... !important }`. CSS-анимация и FLIP-перестановка
  // приезда используют одно свойство `animation`, и тряска его подменяла:
  // вертикальный сдвиг FLIP пропадал (карточка мгновенно вставала на конечное
  // место), а когда класс снимался, FLIP стартовал заново — карточка прыгала
  // обратно и ехала второй раз. Замерено: два прыжка по ~167 px.
  //
  // Теперь тряска — анимация Web Animations API по отдельному свойству
  // `translate`. Оно складывается с `transform` (в нём живёт FLIP), поэтому
  // движение приезда и тряска видны одновременно и ни одна не отменяет другую.
  // Кадры, длительность и кривая прежние. Класс `.shaking` ставится как метка
  // (её читает line-motion-no-block-browser.py) и снимается вместе с анимацией.
  const SHAKE_FRAMES = [
    { translate: '0px', offset: 0 },
    { translate: '-6px', offset: 0.15 },
    { translate: '6px', offset: 0.30 },
    { translate: '-5px', offset: 0.45 },
    { translate: '5px', offset: 0.60 },
    { translate: '-3px', offset: 0.75 },
    { translate: '3px', offset: 0.90 },
    { translate: '0px', offset: 1 }
  ];
  const shakes = new WeakMap();
  // Поколение тряски по карточке (ревью I2, M-3). Метка `.shaking` принадлежит
  // только последнему запуску: у отменённой анимации прежнего поколения
  // `finished` завершается отказом, и её обработчик без этой проверки снимал бы
  // свежую метку новой тряски. Поколение хранится в WeakMap рядом с анимацией.
  const shakeGen = new WeakMap();
  let shakeSeq = 0;

  function stopShake(card) {
    const running = shakes.get(card);
    if (running) {
      shakes.delete(card);
      try { running.cancel(); } catch (e) {}
    }
    card.classList.remove('shaking');
  }

  function shakeCard(id) {
    const card = document.querySelector(`.truck-card[data-truck-id="${id}"]`);
    if (!card) return Promise.resolve();
    const t = getTimings();
    // Повторный запуск на той же карточке не должен копить анимации: прежняя
    // снимается, новая начинается с чистого `translate`.
    stopShake(card);
    const gen = ++shakeSeq;
    shakeGen.set(card, gen);
    card.style.setProperty('--shake-dur', t.SHAKE + 's');
    card.classList.add('shaking');
    const ms = t.SHAKE * 1000;
    return new Promise(resolve => {
      let anim = null;
      let settled = false;
      try {
        anim = card.animate(SHAKE_FRAMES,
          { duration: ms, easing: 'ease-in-out', composite: 'add', fill: 'none' });
      } catch (e) {
        // Браузер без WAAPI: остаётся только метка, тряски нет — но и подмены
        // FLIP-а тоже, поэтому хуже прежнего поведения это не делает.
        anim = null;
      }
      const done = () => {
        if (settled) return;
        settled = true;
        // Прежнее поколение (запуск отменён новой тряской) метку не трогает:
        // класс `.shaking` принадлежит актуальному запуску.
        if (shakeGen.get(card) !== gen) { resolve(); return; }
        shakeGen.delete(card);
        if (shakes.get(card) === anim) shakes.delete(card);
        // Узел мог быть заменён отрисовкой: тогда класс на нём уже не наш.
        card.classList.remove('shaking');
        resolve();
      };
      if (anim) {
        shakes.set(card, anim);
        anim.finished.then(done, done);
        // Страховка: если анимация не завершится (кадр потерян, узел убран),
        // метка всё равно снимется и обещание разрешится.
        setTimeout(done, ms + 60);
      } else {
        setTimeout(done, ms + 10);
      }
    });
  }

  // ===== Действия: отправка сразу, тряска отдельно и после записи =====
  //
  // Аудит 106, п.14. Раньше обёртка ждала тряску ДО вызова оригинала
  // (`await shakeCard(id)`): при shake = 1 запись отставала на ~0,36 с, при
  // shake = 4 — на ~1,41 с. Человек видел «сработало», а команда ещё не
  // встала в очередь, и уход с экрана в этом окне терял действие молча.
  //
  // Теперь команда уходит сразу: оригинал вызывается первым и ставит её в
  // очередь синхронно, а тряска запускается после и не ожидается. Она остаётся
  // видимой и не задерживает запись; порядок «сначала запись, потом тряска»
  // показывает её уже на обновлённой карточке. Замок дубля
  // (lineActionInFlight) взводится в core/17 до первой работы с очередью,
  // поэтому повторный прямой вызов в том же тике вторую команду не ставит.
  const confirmed_toggleArrive=window.toggleArrive;
  window.toggleArrive=async function(id){
    if(!requireEdit('action_arrive')||lineActionInFlight[id])return {outcome:'ignored'};
    const intent=captureLineIntent(id);if(!intent)return {outcome:'ignored'};
    const result=confirmed_toggleArrive.call(this,id,intent);
    shakeCard(id);
    return result;
  };
  const confirmed_performLoad=window.performLoad;
  window.performLoad=async function(id){
    if(!requireEdit('action_load')||lineActionInFlight[id])return {outcome:'ignored'};
    const intent=captureLineIntent(id);if(!intent)return {outcome:'ignored'};
    const result=confirmed_performLoad.call(this,id,intent);
    shakeCard(id);
    return result;
  };
  const confirmed_toggleTtn=window.toggleTtn;
  window.toggleTtn=async function(id){
    if(!requireEdit('action_ttn')||lineActionInFlight[id])return {outcome:'ignored'};
    const intent=captureLineIntent(id);if(!intent)return {outcome:'ignored'};
    const result=confirmed_toggleTtn.call(this,id,intent);
    shakeCard(id);
    return result;
  };

  // ===== renderLine =====
  // Аудит 106, п.10: постоянный индекс карточек по идентификатору машины.
  //
  // Раньше каждая отрисовка делала `c.innerHTML = trucks.map(...)` и заменяла
  // ВСЕ карточки: правка одной машины пересоздавала тридцать узлов, сносила
  // декорации (шестерёнка направления, монетка, офлайн-метка, метка удержания
  // сброса таймера) и теряла кнопку в фокусе. Теперь узел карточки живёт между
  // отрисовками: список сверяется по data-truck-id, изменившаяся карточка
  // правится на месте, новая вставляется, исчезнувшая удаляется, а
  // перестановка делается insertBefore без пересоздания узлов.
  //
  // Контейнер без узловых операций (заглушка в юнит-тестах, чужой DOM) —
  // безопасный откат на прежнюю полную пересборку через innerHTML.
  const lineCardIndex = new Map();     // truckId → { node, html }
  const LINE_CARD_SELECTOR = '.truck-card[data-truck-id]';

  // Аудит 106, п.11: повтор без изменений ничего не трогает.
  //
  // Индекс п.10 уже не даёт пересоздавать карточки, но каждая отрисовка всё
  // равно заново собирала разметку всех машин. Здесь появляется ключ
  // отображаемых данных: если он совпал с ключом последней успешной
  // отрисовки, DOM согласован (состав, порядок, родитель, подключённость) и
  // нет активной анимации, отрисовка выходит сразу — узлы, декорации и фокус
  // остаются на месте. Ключ описывает ровно то, что попадает в разметку:
  // отформатированные времена тикают сами (tickTimers), офлайн-метка,
  // монетка, направление и метка удержания принадлежат другим модулям и в
  // ключ не входят.
  const EMPTY_LINE_KEY = '\u0000empty-line';
  let lineRenderKey = null;

  // Три состояния ТТН: 0 — не отмечена, 1 — подтверждена сервером (true),
  // 2 — 'pending' (офлайн-отметка ещё не подтверждена). Разметка карточки
  // использует ttn как truthy, поэтому 'pending' уже рисуется активной
  // кнопкой и блокирует «Больше не приедет» — это отдельное состояние.
  function ttnKey(value) {
    if (value === true) return 1;
    return value ? 2 : 0;
  }

  // Аудит 106, п.15: статистика линии одним обходом рейсов.
  //
  // Раньше один и тот же рейс читался несколько раз за отрисовку: сначала
  // `lastTs` (первое время для сортировки), потом раскладка `logsByTruck` по
  // машинам, затем `lineDataKey` заново суммировал объём и искал максимальное
  // время, а `buildCard` повторял `reduce` и `Math.max(...tLogs.map(...))`.
  // На 30×20 (600 рейсов) это два полных прохода по рейсам плюс спред на 20
  // элементов в каждой из 30 карточек.
  //
  // Теперь каждый рейс читается ровно один раз: число рейсов, сумма м³ и
  // максимальное время складываются здесь, а ключ данных, сортировка и
  // карточка берут готовые числа. Глобального кэша нет — таблица живёт одну
  // отрисовку.
  //
  // Семантика сохранена: `v` — та же сумма в том же порядке (`0 + volume`),
  // поэтому дробные объёмы и `0` не меняются; `ts` — максимум времени рейса,
  // он же первое время в `getLogs` (та сортирует по времени вниз), поэтому
  // сортировка линии и показ `max(lastLoadTimestamp, ts)` дают прежний
  // результат; неизвестный `truckId` просто не попадает ни в одну карточку.
  const EMPTY_TRIP_STATS = { n: 0, v: 0, ts: 0 };
  function lineTripStats(logs) {
    const stats = Object.create(null);
    for (let i = 0; i < logs.length; i++) {
      const l = logs[i];
      const ts = Number(l.timestamp) || 0;
      let s = stats[l.truckId];
      if (!s) s = stats[l.truckId] = { n: 0, v: 0, ts: 0 };
      s.n++;
      s.v += l.volume;
      if (ts > s.ts) s.ts = ts;
    }
    return stats;
  }

  function lineDataKey(trucks, tripStats, ctx) {
    const parts = [ctx.shiftId, ctx.canEditArrive ? 1 : 0, ctx.canEditLoad ? 1 : 0,
      ctx.canEditTtn ? 1 : 0, ctx.canEditNoReturn ? 1 : 0, ctx.showStats ? 1 : 0,
      ctx.showPhone ? 1 : 0, trucks.length];
    for (let i = 0; i < trucks.length; i++) {
      const t = trucks[i];
      const st = state.truckStatus[t.id] || {};
      const s = tripStats[t.id] || EMPTY_TRIP_STATS;
      const lastL = Number(st.lastLoadTimestamp) || 0;
      const entry = (typeof truckPhoneEntry === 'function') ? truckPhoneEntry(t.id) : null;
      parts.push(
        t.id, t.brand, t.number, t.isGAI ? 1 : 0,
        st.arriveStatus || '', st.arriveBy || '',
        Number(st.arriveTimestamp) || 0,
        lastL,
        (lastL > 0 && (ctx.now - lastL) < ctx.cyc) ? 1 : 0,
        // ТТН — три состояния, а не два: null (не отмечена), 'pending'
        // (офлайн-отметка ещё не подтверждена сервером, core/16-offline-replay)
        // и true. Разметка использует ttn как truthy — у 'pending' уже стоит
        // active-ttn, подпись «ТТН забрана» и заблокировано «не приедет»,
        // поэтому 0/1 здесь оставили бы старую карточку.
        ttnKey(st.ttnStatus),
        st.noReturn === true ? 1 : 0,
        s.n, s.v, Math.max(lastL, s.ts),
        entry && entry.phone ? entry.phone : ''
      );
    }
    return parts.join('\u0001');
  }

  // Заглушка «Нет машин» — тоже состояние линии: повтор не должен её переписывать.
  function lineStubIntact(c) {
    const kids = Array.prototype.slice.call(c.children || []);
    return kids.length === 1 && kids[0].classList && kids[0].classList.contains('form-card');
  }

  // Пропускать отрисовку можно только если DOM действительно соответствует
  // данным: состав, порядок, родитель и подключённость каждого узла. Иначе
  // один сбой заморозил бы линию навсегда — лучше пересобрать.
  function lineDomMatches(c, trucks) {
    const kids = Array.prototype.slice.call(c.children || []);
    if (kids.length !== trucks.length) return false;
    for (let i = 0; i < trucks.length; i++) {
      const node = kids[i];
      if (!node || !node.classList || !node.classList.contains('truck-card')) return false;
      if (!node.dataset || node.dataset.truckId !== trucks[i].id) return false;
      if (node.parentElement !== c || !node.isConnected) return false;
    }
    return true;
  }

  // Активная перестановка: пока идёт FLIP, пропуск оставил бы карточки с
  // инлайн-сдвигом. Флаг __lineAnimating проверяется в начале renderLine
  // (п.12: данные применяются, вторая анимация не запускается), здесь —
  // остатки незавершённой анимации.
  function lineLayoutAnimating(c) {
    if (window.__lineAnimating) return true;
    const kids = c.children || [];
    for (let i = 0; i < kids.length; i++) {
      const node = kids[i];
      if (!node) continue;
      if (node.style && (node.style.transform || node.style.transition || node.style.animation)) return true;
      if (node.classList && (node.classList.contains('anim-up') || node.classList.contains('anim-down')
        || node.classList.contains('anim-loading') || node.classList.contains('anim-front'))) return true;
    }
    return false;
  }

  // Контейнер без узловых операций (заглушка в юнит-тестах, чужой DOM):
  // тогда работает прежняя полная пересборка через innerHTML.
  function lineListSupportsPatch(c) {
    return !!(c && typeof c.insertBefore === 'function' && typeof c.removeChild === 'function'
      && typeof c.replaceChild === 'function' && typeof document.createElement === 'function'
      && typeof c.firstChild !== 'undefined');
  }

  function makeCardNode(html) {
    const holder = document.createElement('div');
    holder.innerHTML = html;
    return holder.firstElementChild;
  }

  // В карточке есть «живые» значения: сколько машина грузится, сколько стоит,
  // сколько осталось ходки, и их метки времени. Текст меняется каждую секунду
  // сам по себе, метка — при каждом новом рейсе, но узел карточки от этого
  // меняться не должен. Поэтому в шаблоне на месте этих значений стоят метки:
  // по шаблону с метками карточки сравниваются, а значения подставляются при
  // создании узла и обновляются на месте. Иначе карточка с таймером или с новым
  // рейсом пересоздавалась бы, то есть возвращался бы тот же дефект, тише.
  const LIVE_LOAD = '\u0001load\u0001';
  const LIVE_COOLDOWN = '\u0001cooldown\u0001';
  const LIVE_IDLE = '\u0001idle\u0001';
  const LIVE_TS = '\u0001ts\u0001';
  const LIVE_LOAD_TS = '\u0001loadts\u0001';
  const LIVE_SINCE = '\u0001since\u0001';

  function fillLiveText(tpl, live) {
    return tpl
      .split(LIVE_LOAD).join(live.loadText || '')
      .split(LIVE_COOLDOWN).join(live.cooldownText || '')
      .split(LIVE_IDLE).join(live.idleText || '')
      .split(LIVE_TS).join(live.loadTs || '')
      .split(LIVE_LOAD_TS).join(live.loadTs || '')
      .split(LIVE_SINCE).join(live.since || '');
  }

  function applyLiveText(node, live) {
    if (!node || !live) return;
    const slots = [
      ['.load-age-card', 'textContent', live.loadText, 'data-timestamp', live.loadTs],
      ['.cooldown-timer', 'textContent', live.cooldownText, 'data-load-ts', live.loadTs],
      ['.idle-timer', 'textContent', live.idleText, 'data-since', live.since]
    ];
    slots.forEach(slot => {
      const el = node.querySelector(slot[0]);
      if (!el) return;
      const text = slot[2];
      if (text != null && el.textContent !== text) el.textContent = text;
      const attr = slot[4];
      if (attr != null && el.getAttribute(slot[3]) !== attr) el.setAttribute(slot[3], attr);
    });
  }

  // Разметка карточки и её поля считаются в одном месте: по этим же полям
  // карточка правится на месте, поэтому создание и правка не расходятся.
  function buildCard(t, ctx) {
    const st = state.truckStatus[t.id] || {};
    // П.15: число рейсов, сумма м³ и максимальное время рейса приходят из
    // одной агрегации (`lineTripStats`), а не пересчитываются здесь заново.
    const s = ctx.tripStats[t.id] || EMPTY_TRIP_STATS;
    const sum = s.v;
    const isA = !!st.arriveStatus;
    const lastL = st.lastLoadTimestamp || 0;
    const inC = lastL > 0 && (ctx.now - lastL) < ctx.cyc;
    const ttn = st.ttnStatus;
    const absent = st.noReturn === true;
    // ТТН забрана, а машина ещё на линии: карточка так же гаснет, но вместо
    // «Больше не приедет» печатается своя надпись.
    const ttnMark = ttn === true && !isA;
    const faded = ttnMark || absent;
    const lTs = Math.max(Number(lastL) || 0, s.ts);
    const isGAI = !!t.isGAI;
    const tripsCount = s.n;

    const canEditArrive = ctx.canEditArrive;
    const canEditLoad = ctx.canEditLoad;
    const canEditTtn = ctx.canEditTtn;
    const canEditNoReturn = ctx.canEditNoReturn;

    let arrBtn;
    let cooldownText = null;
    let idleText = null;
    // «Больше не приедет» снимается только кнопкой «Приехал»: кулдаун ходки не
    // должен запирать машину в этом статусе.
    if (inC && !absent) {
      cooldownText = formatIdleDuration(ctx.cyc - (ctx.now - lastL));
      arrBtn = `<button class="btn btn-arrive" disabled><span style="display:flex;flex-direction:column;align-items:center;line-height:1.1;"><span class="idle-label">Ходка</span><span class="cooldown-timer" data-load-ts="${LIVE_LOAD_TS}">${LIVE_COOLDOWN}</span></span></button>`;
    } else if (isA) {
      idleText = formatIdleDuration(ctx.now - (st.arriveTimestamp || ctx.now));
      arrBtn = `<button class="btn btn-arrive active-arrive" ${canEditArrive ? `onpointerdown="startArriveHold(event, '${t.id}')" onpointerup="cancelHold(this)" onkeydown="startArriveHold(event, '${t.id}')" onkeyup="cancelHold(this)" onblur="cancelHold(this)"` : ''} ${!canEditArrive ? 'disabled' : ''}><span style="display:flex;flex-direction:column;align-items:center;line-height:1.1;"><span class="idle-label">Простой</span><span class="idle-timer" data-since="${LIVE_SINCE}">${LIVE_IDLE}</span></span></button>`;
    } else {
      arrBtn = `<button class="btn btn-arrive" ${canEditArrive ? `onpointerdown="startArriveHold(event, '${t.id}')" onpointerup="cancelHold(this)" onkeydown="startArriveHold(event, '${t.id}')" onkeyup="cancelHold(this)" onblur="cancelHold(this)"` : ''} ${!canEditArrive ? 'disabled' : ''}>🚛 Приехал</button>`;
    }

    // Значки векторные (core/35-line-icons.js): в узкой квадратной кнопке
    // эмодзи рендерятся по-разному на разных телефонах. Смысл держит
    // aria-label, собранная ТТН — зелёная кнопка (active-ttn).
    const ttnTxt = svgTtnIcon(ttn === true);
    const ttnAria = ttn ? 'ТТН забрана' : 'Забрать ТТН';
    const loadBtnTxt = '⚡ Погрузка';

    let tripInner = '';
    if (ctx.showStats) {
      if (isGAI) tripInner = `<b>${formatReis(tripsCount)}</b>`;
      else tripInner = `<b>${formatReis(tripsCount)}</b> · <b>${sum} м³</b>`;
    }
    const loadText = formatLoadAge(lTs);
    const arriveTime = escapeHtml(st.arriveStatus || '');
    const arriveBy = escapeHtml(st.arriveBy || '');
    const arriveInner = `Прибыл <b>${arriveTime}</b>`;

    const infoHtml = (tripInner ? `<div class="info-row info-trip">${tripInner}</div>` : '')
      + `<div class="info-row info-load"><span class="card-status-label">Загрузился</span><b class="load-age-card" data-timestamp="${LIVE_TS}">${LIVE_LOAD}</b></div>`
      + (isA ? `<div class="info-row info-arrive"><span class="card-arrival-time">${arriveInner}</span>${arriveBy?`<span class="card-arrival-author" title="${arriveBy}">${arriveBy}</span>`:''}</div>` : '');

    const quickTag = `<button class="btn btn-quick" ${!canEditLoad || !isA ? 'disabled' : ''} ${canEditLoad && isA ? `onpointerdown="startQuickLoadHold(event, '${t.id}')" onpointerup="cancelHold(this)" onkeydown="startQuickLoadHold(event, '${t.id}')" onkeyup="cancelHold(this)" onblur="cancelHold(this)"` : ''}>${loadBtnTxt}</button>`;

    const html = `<div class="truck-card ${isA ? 'arrived' : ''} ${faded ? 'faded' : ''}" data-truck-id="${t.id}">
        <div class="truck-top">
          <div class="truck-identity">
            <div class="truck-brand">${escapeHtml(t.brand)}</div>
            ${absent ? '<span class="absent-mark">Больше не приедет</span>'
              : (ttnMark ? '<span class="absent-mark ttn-mark">ТТН забрал</span>' : '')}
            <div class="truck-plate-wrap">${renderRussianPlate(t.number)}</div>
            ${truckPhoneIcon(t)}
          </div>
          <div class="truck-info">${infoHtml}</div>
        </div>
        <div class="action-row">
          ${arrBtn}
          ${quickTag}
          <button class="btn btn-ttn ${ttn ? 'active-ttn' : ''}" aria-label="${ttnAria}" ${!canEditTtn || absent ? 'disabled' : ''} ${canEditTtn && !absent ? `onpointerdown="startTtnHold(event, '${t.id}')" onpointerup="cancelHold(this)" onkeydown="startTtnHold(event, '${t.id}')" onkeyup="cancelHold(this)" onblur="cancelHold(this)"` : ''}>${ttnTxt}</button>
          <button class="btn btn-no-return ${absent ? 'active-no-return' : ''}" aria-label="Самосвал больше не приедет" ${!canEditNoReturn || absent || ttn ? 'disabled' : ''} ${canEditNoReturn && !absent && !ttn ? `onpointerdown="startNoReturnHold(event, '${t.id}')" onpointerup="cancelHold(this)" onkeydown="startNoReturnHold(event, '${t.id}')" onkeyup="cancelHold(this)" onblur="cancelHold(this)"` : ''}>${svgNoReturnIcon(absent === true)}</button>
        </div>
      </div>`;

    return {
      tpl: html,
      live: {
        loadText, cooldownText, idleText,
        loadTs: String(lTs),
        since: String(st.arriveTimestamp || ctx.now)
      }
    };
  }

  // Сверка списка с индексом. Живой узел карточки не пересоздаётся: если
  // разметка машины не изменилась, узел остаётся тем же (декорации, фокус,
  // позиция). Изменилась — меняется только этот один узел. Машина ушла —
  // удаляется её узел, пришла — вставляется новый, порядок держит insertBefore.
  function syncLineCards(c, trucks, partsById) {
    const wanted = new Set(trucks.map(t => t.id));
    // 1. Индекс не держит узлы, которых уже нет в списке (сбой посреди
    //    отрисовки, чужой innerHTML, замена контейнера).
    lineCardIndex.forEach((rec, id) => {
      if (!rec || !rec.node || rec.node.parentElement !== c) lineCardIndex.delete(id);
    });
    // 2. Узлы, стоящие в списке, но потерянные в индексе, снова берём в
    //    индекс; настоящий дубль того же id убираем.
    Array.prototype.slice.call(c.children || []).forEach(node => {
      if (!node.classList || !node.classList.contains('truck-card')) return;
      const id = node.dataset && node.dataset.truckId;
      if (!id) return;
      const rec = lineCardIndex.get(id);
      if (!rec) { lineCardIndex.set(id, { node, tpl: null }); return; }
      if (rec.node !== node && node.parentNode === c) c.removeChild(node);
    });
    // 3. Сначала убираем то, чего больше нет на линии, и посторонние узлы
    //    (заглушка «Нет машин»). Иначе сдвиг ниже стоящих карточек выглядел бы
    //    как перестановка всех подряд.
    lineCardIndex.forEach((rec, id) => {
      if (wanted.has(id)) return;
      if (rec && rec.node && rec.node.parentElement === c) c.removeChild(rec.node);
      lineCardIndex.delete(id);
    });
    Array.prototype.slice.call(c.children || []).forEach(node => {
      if (!node.classList || !node.classList.contains('truck-card')) c.removeChild(node);
    });
    // 4. Порядок и содержимое: правка на месте, вставка, перестановка.
    let cursor = c.firstChild;
    const used = new Set();
    trucks.forEach(t => {
      const parts = partsById[t.id];
      const rec = lineCardIndex.get(t.id);
      let node = rec && rec.node;
      let refocus = null;
      if (!node || rec.tpl !== parts.tpl) {
        const fresh = makeCardNode(fillLiveText(parts.tpl, parts.live));
        if (!fresh) return;
        // Пункт 35: если фокус был внутри заменяемой карточки (например, на
        // кнопке действия), переносим его на ту же кнопку новой карточки.
        const focused = node && node.contains(document.activeElement) ? document.activeElement : null;
        if (node && node.parentElement === c) {
          // Старый узел стоял на месте курсора — курсор переезжает на его
          // соседа, иначе insertBefore получит узел уже не из этого списка.
          if (cursor === node) cursor = node.nextSibling;
          c.replaceChild(fresh, node);
          if (focused) {
            let next = null;
            if (focused.id) {
              // id может содержать спецсимволы селектора — сравниваем строкой.
              const sameId = Array.from(fresh.querySelectorAll('[id]')).find(el => el.id === focused.id);
              if (sameId) next = sameId;
            }
            if (!next) {
              const cls = String(focused.className || '').trim().split(/\s+/).filter(Boolean);
              const sel = focused.tagName.toLowerCase() + (cls.length ? '.' + cls.join('.') : '');
              try { next = fresh.querySelector(sel); } catch (e) { next = null; }
            }
            refocus = next;
          }
        }
        node = fresh;
        lineCardIndex.set(t.id, { node, tpl: parts.tpl });
      } else {
        // Разметка та же — меняются только живые часы.
        applyLiveText(node, parts.live);
      }
      used.add(t.id);
      if (node !== cursor) c.insertBefore(node, cursor);
      cursor = node.nextSibling;
      // Фокус ставим после вставки узла: перенос узла insertBefore сам по себе
      // сбрасывает фокус в body.
      if (refocus && !refocus.disabled && typeof refocus.focus === 'function') {
        try { refocus.focus({ preventScroll: true }); } catch (e) { /* не критично */ }
      }
    });
    // 5. Индекс не должен пережить отрисовку с лишними записями.
    lineCardIndex.forEach((rec, id) => { if (!used.has(id)) lineCardIndex.delete(id); });
  }

  // ===== Экран без смены (аудит 106, п.26) =====
  //
  // Раньше видимость блока «Смена еще не начата» зависела от одного права
  // `start_shift`. У роли с табелем, но без права старта (лопатер или
  // наблюдатель с выданной вкладкой) вкладка «Линия» оставалась пустой:
  // блок скрыт, кнопка старта скрыта, а кнопка «Создать заявку» невидима
  // вместе с блоком. Ни объяснения, ни пути в разрешённый табель.
  //
  // Здесь блок говорит словами, что смены нет и кто её открывает, и держит
  // только те действия, на которые есть право. Права не меняются: функция
  // читает те же hasPermission/hasTabAccess, что и раньше.
  //
  // Текст не обещает отсутствующей кнопки: строка «нажмите кнопку ниже»
  // осталась только там, где кнопка старта действительно есть. Пока права не
  // загружены (permissionsLoaded === false), hasTabAccess('timesheet') ещё
  // false — это не отказ, поэтому показываем нейтральное ожидание, а не
  // «нет доступа» и не кнопки.
  const LINE_EMPTY_TEXT = {
    loading: ['Проверяю права доступа…', 'Это займёт пару секунд.'],
    canStart: ['Смена еще не начата', 'Выберите объект и начните смену — машины появятся на линии.'],
    tabelOnly: ['Смена еще не начата', 'Смену открывает прораб или мастер. Табель можно открыть и без смены: там часы, материалы и заявки.'],
    none: ['Смена еще не начата', 'Открыть смену может прораб или мастер. Когда он её откроет, машины появятся здесь.']
  };
  function lineEmptyKind() {
    if (!permissionsLoaded) return 'loading';
    if (hasPermission('start_shift')) return 'canStart';
    if (hasTabAccess('timesheet')) return 'tabelOnly';
    return 'none';
  }
  // Единственное место, которое решает вид экрана без смены. Вызывается из
  // renderLine и из applyRoleUI (core/04): профиль из кеша обновляет роль без
  // renderAll, и подсказка не должна остаться от прежней роли.
  function syncLineEmptyState() {
    const sc = document.getElementById('startShiftContainer');
    if (!sc) return null;
    const ac = document.getElementById('activeShiftContainer');
    const cb = document.getElementById('changeObjBtn');
    if (state.shift) { sc.style.display = 'none'; return 'shift'; }
    if (ac) ac.style.display = 'none';
    if (cb) cb.style.display = 'none';
    // Вкладка «Линия» недоступна роли — экран смены ей не показываем вовсе.
    if (permissionsLoaded && !hasTabAccess('line')) { sc.style.display = 'none'; return 'no-line'; }
    // Лобби уже объясняет, что смены нет: второй такой экран под ним не нужен.
    const lobby = document.getElementById('lobbyScreen');
    if (lobby && lobby.hidden === false) { sc.style.display = 'none'; return 'lobby'; }
    const kind = lineEmptyKind();
    const text = LINE_EMPTY_TEXT[kind];
    const title = document.getElementById('startShiftTitle');
    const note = document.getElementById('startShiftNote');
    if (title && title.textContent !== text[0]) title.textContent = text[0];
    if (note && note.textContent !== text[1]) note.textContent = text[1];
    const canTabel = permissionsLoaded && hasTabAccess('timesheet');
    const startBtn = document.getElementById('startShiftBtn');
    const tabelBtn = document.getElementById('lineOpenTabelBtn');
    const requestBtn = document.getElementById('tabelCreateRequestBtn');
    if (startBtn) startBtn.style.display = kind === 'canStart' ? '' : 'none';
    // «Открыть табель» — путь в действующий табель через штатную навигацию;
    // «Создать заявку» открытием табеля не считается и без права не видна.
    if (tabelBtn) tabelBtn.style.display = canTabel ? '' : 'none';
    if (requestBtn) requestBtn.style.display = canTabel ? '' : 'none';
    sc.style.display = 'block';
    return kind;
  }
  window.__wtSyncLineEmptyState = syncLineEmptyState;

  // Единственный отрисовщик «Линии» (аудит 106, п.42). Ставится через реестр
  // хуков (core/18-line-ui.js), а не прямым присваиванием window.renderLine:
  // иначе затирались хуки, зарегистрированные до загрузки этого модуля
  // (reset-hold регистрируется раньше и держался только на setInterval).
  setLineRenderer(function() {
    // Аудит 106, п.12: поступление данных отделено от анимации.
    //
    // Раньше идущая анимация пересортировки запирала линию: следующее событие
    // (снимок от другого оператора) только взводило __linePendingRender и
    // ждало конца движения — до T.ARRIVE (3.5 с) плюс волна, то есть на 30×20
    // второе событие появлялось на экране через ~11 с. Данные при этом уже
    // лежали в state: ждала только отрисовка.
    //
    // Теперь событие во время анимации применяется к DOM сразу: карточки и
    // порядок обновляются по принятым данным, а вторая анимация НЕ
    // запускается — FLIP остаётся один, уже идущий, его totalDur, переходы и
    // очистка не меняются. Отложенная перерисовка взводится как страховка:
    // если правка DOM под анимацией не удалась, после её конца линия
    // пересоберётся (история жалобы №101 сохранена).
    const animating = !!window.__lineAnimating;
    if (animating) window.__linePendingRender = true;

    const T = getTimings();

    const sc = document.getElementById('startShiftContainer');
    const ac = document.getElementById('activeShiftContainer');
    const cb = document.getElementById('changeObjBtn');

    if (!state.shift) {
      // П.26: вид экрана без смены решает одно место — syncLineEmptyState.
      syncLineEmptyState();
      lineCardIndex.clear();
      lineRenderKey = null;
      return;
    }
    sc.style.display = 'none';
    ac.style.display = 'block';
    cb.style.display = hasPermission('edit_line') ? 'inline-block' : 'none';

    const c = document.getElementById('trucksLineList');

    const ids = getActiveLineIds();
    if (!ids.length) {
      lineCardIndex.clear();
      // Повтор на пустой линии не переписывает заглушку «Нет машин».
      if (lineRenderKey === EMPTY_LINE_KEY && lineStubIntact(c)) return;
      lineRenderKey = null;
      c.innerHTML = '<div class="form-card" style="text-align:center;color:var(--muted);">Нет машин</div>';
      lineRenderKey = EMPTY_LINE_KEY;
      return;
    }

    const logs = getLogs();
    // П.15: единственный проход по рейсам за отрисовку. Дальше и сортировка
    // линии, и ключ данных, и карточки берут готовые числа отсюда.
    const tripStats = lineTripStats(logs);

    let trucks = ids.map(id => findTruck(id)).filter(Boolean);
    trucks.sort((a, b) => {
      const sA = state.truckStatus[a.id], sB = state.truckStatus[b.id];
      const nA = sA.noReturn === true ? 1 : 0, nB = sB.noReturn === true ? 1 : 0;
      if (nA !== nB) return nA - nB;
      const aA = sA.arriveStatus ? 1 : 0, aB = sB.arriveStatus ? 1 : 0;
      if (aA !== aB) return aB - aA;
      const tA = sA.ttnStatus === true ? 1 : 0, tB = sB.ttnStatus === true ? 1 : 0;
      if (tA !== tB) return tA - tB;
      // Прежняя семантика: ключ — время первого рейса в `getLogs` (она
      // сортирует по времени вниз, поэтому это максимум времени машины).
      const lA = tripStats[a.id] ? tripStats[a.id].ts : 0;
      const lB = tripStats[b.id] ? tripStats[b.id].ts : 0;
      if (lA === 0 && lB === 0) return 0;
      if (lA === 0) return -1;
      if (lB === 0) return 1;
      return lA - lB;
    });

    const now = Date.now();
    const cyc = (settings.cycleMinutes || 15) * 60000;
    const canEditArrive = hasPermission('action_arrive');
    const canEditLoad = hasPermission('action_load');
    const canEditTtn = hasPermission('action_ttn');
    const canEditNoReturn = hasPermission('action_no_return');
    const showStats = hasPermission('view_card_stats');

    // П.15: раскладка рейсов по машинам больше не нужна — число рейсов, сумма
    // объёма и максимальное время уже посчитаны одним проходом выше.
    const ctx = {
      tripStats, now, cyc,
      canEditArrive, canEditLoad, canEditTtn, canEditNoReturn, showStats
    };

    // Повтор без изменений: ключ отображаемых данных совпал, DOM согласован,
    // активной перестановки нет — выходим, не собирая разметку и не читая
    // раскладку. Узлы, декорации и фокус остаются как были.
    const key = lineDataKey(trucks, tripStats, {
      now, cyc, shiftId: state.shift.id,
      canEditArrive, canEditLoad, canEditTtn, canEditNoReturn, showStats,
      showPhone: hasPermission('view_truck_phone')
    });
    if (key === lineRenderKey && lineDomMatches(c, trucks) && !lineLayoutAnimating(c)) {
      return;
    }
    // До записи нового ключа он сброшен: если отрисовка упадёт, следующий
    // вызов пересоберёт линию, а не пропустит устаревший DOM.
    lineRenderKey = null;

    // Под идущей анимацией позиции для FLIP не читаем: вторая анимация не
    // запускается, а раскладку незачем дёргать лишний раз.
    const oldP = {};
    const beforeIds = [];
    if (!animating) {
      c.querySelectorAll(LINE_CARD_SELECTOR).forEach(x => {
        oldP[x.dataset.truckId] = x.offsetTop;
        beforeIds.push(x.dataset.truckId);
      });
    }

    const partsById = {};
    const htmlList = [];
    trucks.forEach(t => {
      const parts = buildCard(t, ctx);
      partsById[t.id] = parts;
      htmlList.push(fillLiveText(parts.tpl, parts.live));
    });

    const afterIds = trucks.map(t => t.id);
    const orderChanged = beforeIds.join('|') !== afterIds.join('|');

    if (lineListSupportsPatch(c)) {
      syncLineCards(c, trucks, partsById);
    } else {
      // Контейнер без узловых операций (заглушка юнит-теста, чужой DOM):
      // прежняя полная пересборка, иначе карточки не появятся вовсе.
      lineCardIndex.clear();
      c.innerHTML = htmlList.join('');
    }
    // Ключ записывается только после успешной отрисовки: упавшая отрисовка
    // оставляет null, и следующий вызов пересоберёт линию.
    lineRenderKey = key;

    // ===== АНИМАЦИЯ =====
    // FLIP запускаем только при смене порядка (перестановка, приезд, погрузка,
    // удаление/добавление). Правка содержимого одной карточки не должна
    // сдвигать и запирать все карточки ниже (дефект D3). Под уже идущей
    // анимацией второй FLIP не запускаем (п.12): данные уже применены выше.
    if (!animating && Object.keys(oldP).length && orderChanged) {
      const loadedInfo = window.__cardJustLoaded;
      const isFreshLoad = loadedInfo && (Date.now() - loadedInfo.time) < 5000;
      const loadedId = isFreshLoad ? loadedInfo.id : null;

      const arrivedInfo = window.__cardJustArrived;
      const isFreshArrival = arrivedInfo && (Date.now() - arrivedInfo.time) < 6000;
      const arrivedId = isFreshArrival ? arrivedInfo.id : null;
      const arrivedWasFaded = arrivedId ? arrivedInfo.wasFaded : false;

      const isLoadMode = !!loadedId && !arrivedId;

      const animList = [];
      c.querySelectorAll('.truck-card[data-truck-id]').forEach(card => {
        const oldTop = oldP[card.dataset.truckId];
        if (oldTop === undefined) return;
        const newTop = card.offsetTop;
        const delta = oldTop - newTop;
        const tid = card.dataset.truckId;
        if (Math.abs(delta) < 2) return;
        animList.push({
          card, delta, tid,
          isLoaded: (tid === loadedId) && delta < 0,
          isArrive: (tid === arrivedId) && delta > 0
        });
      });

      if (animList.length) {
        window.__lineAnimating = true;
        // Жалоба №101 (10.12.2026): флаг анимации снимался только в конце
        // setTimeout. Ошибка внутри подготовки анимации оставляла его
        // поднятым навсегда, и тогда КАЖДАЯ следующая перерисовка линии (в том
        // числе действие другого оператора) молча откладывалась — карточки
        // замирали, а полоса «последнее действие» жила своей жизнью. Снимаем
        // флаг при любой ошибке и пробуем отрисовать отложенное.
        try {

        const allAfterRender = Array.from(c.querySelectorAll('.truck-card[data-truck-id]'));
        allAfterRender.sort((a, b) => a.offsetTop - b.offsetTop);
        const cardFinalIdx = {};
        allAfterRender.forEach((card, idx) => { cardFinalIdx[card.dataset.truckId] = idx; });

        let masterIdx = -1;
        let maxDelay = 0;
        if (!isLoadMode) {
          const masterId = arrivedId || loadedId;
          masterIdx = masterId != null ? cardFinalIdx[masterId] : -1;
          if (masterIdx >= 0) {
            animList.forEach(({ tid }) => {
              const idx = cardFinalIdx[tid];
              if (idx != null) {
                const d = Math.abs(idx - masterIdx) * T.WAVE_MS;
                if (d > maxDelay) maxDelay = d;
              }
            });
          }
        }

        // Автоскролл
        if (arrivedId) {
          const arrivedCardEl = c.querySelector(`.truck-card[data-truck-id="${arrivedId}"]`);
          if (arrivedCardEl) {
            const rect = arrivedCardEl.getBoundingClientRect();
            const cardAbsTop = rect.top + window.scrollY;
            const headerEl = document.getElementById('mainHeader');
            const headerH = headerEl ? headerEl.offsetHeight : 0;
            const desiredScroll = Math.max(0, cardAbsTop - headerH - 16);
            const scrollDelta = desiredScroll - window.scrollY;
            if (Math.abs(scrollDelta) > 2) startSyncScroll(scrollDelta, T.ARRIVE, ANIM_EASE);
          }
        }

        animList.forEach(({ card, delta, isLoaded, isArrive }) => {
          card.style.transition = 'none';
          card.style.transform = `translateY(${delta}px)`;
          if (isLoaded) {
            card.classList.add('anim-loading');
          } else if (isArrive) {
            card.classList.add('anim-front');
            if (arrivedWasFaded) {
              card.style.opacity = '0.35';
              card.style.filter = 'grayscale(50%)';
              card.style.backgroundColor = '#131b2e';
            }
          } else {
            card.classList.add(delta > 0 ? 'anim-up' : 'anim-down');
          }
        });

        void c.offsetWidth;

        let totalDur;

        if (isLoadMode) {
          totalDur = Math.max(T.LOAD_OUT, T.LOAD_FILL) * 1000 + 300;
          requestAnimationFrame(() => {
            animList.forEach(({ card, delta, isLoaded }) => {
              if (isLoaded) {
                card.style.transition = `transform ${T.LOAD_OUT}s ${ANIM_EASE}`;
                card.style.transform = 'translateY(0)';
              } else if (delta > 0) {
                card.style.setProperty('--from-y', `${delta}px`);
                card.style.transform = '';
                card.style.animation = `gapFillFly ${T.LOAD_FILL}s ${ANIM_EASE} forwards`;
              } else {
                card.style.transition = `transform ${T.LOAD_OUT}s ${ANIM_EASE}`;
                card.style.transform = 'translateY(0)';
              }
            });
          });
        } else {
          totalDur = T.ARRIVE * 1000 + maxDelay + 300;
          animList.forEach(({ card, delta, tid, isArrive }) => {
            const idx = cardFinalIdx[tid];
            let delay = 0;
            if (masterIdx >= 0 && idx != null) delay = Math.abs(idx - masterIdx) * T.WAVE_MS;

            setTimeout(() => {
              if (isArrive) {
                card.style.setProperty('--from-y', `${delta}px`);
                card.style.transform = '';
                card.style.animation = `arriveFlyFront ${T.ARRIVE}s ${ANIM_EASE} forwards`;
                const props = [];
                if (arrivedWasFaded) {
                  props.push(`opacity ${T.ARRIVE}s ease-in-out`);
                  props.push(`filter ${T.ARRIVE}s ease-in-out`);
                  props.push(`background-color ${T.ARRIVE}s ease-in-out`);
                }
                if (props.length) card.style.transition = props.join(', ');
                if (arrivedWasFaded) {
                  card.style.opacity = '1';
                  card.style.filter = 'grayscale(0%)';
                  card.style.backgroundColor = '#1e293b';
                }
              } else {
                card.style.transition = `transform ${T.ARRIVE}s ${ANIM_EASE}`;
                card.style.transform = 'translateY(0)';
              }
            }, delay);
          });
        }

        setTimeout(() => {
          animList.forEach(({ card }) => {
            card.style.transition = '';
            card.style.transform = '';
            card.style.animation = '';
            card.style.opacity = '';
            card.style.filter = '';
            card.style.backgroundColor = '';
            card.classList.remove('anim-up', 'anim-down', 'anim-loading', 'anim-front');
          });

          const freshCards = Array.from(c.querySelectorAll('.truck-card[data-truck-id]'));
          freshCards.sort((a, b) => a.offsetTop - b.offsetTop);
          const arrivedIdx2 = arrivedId ? freshCards.findIndex(cd => cd.dataset.truckId === arrivedId) : -1;

          freshCards.forEach((card, idx) => {
            let delay = 0;
            if (!isLoadMode && arrivedIdx2 >= 0) delay = Math.abs(idx - arrivedIdx2) * 40;
            setTimeout(() => {
              card.style.setProperty('--bump-dur', T.BUMP + 's');
              card.classList.add('bumping');
              setTimeout(() => card.classList.remove('bumping'), T.BUMP * 1000 + 50);
            }, delay);
          });

          if (!isLoadMode && arrivedIdx2 > 0) {
            setTimeout(() => {
              const fcs = Array.from(c.querySelectorAll('.truck-card[data-truck-id]'));
              fcs.sort((a, b) => a.offsetTop - b.offsetTop);
              const firstCard = fcs[0];
              if (!firstCard) return;
              const firstRect = firstCard.getBoundingClientRect();
              const headerEl = document.getElementById('mainHeader');
              const headerBottom = headerEl ? headerEl.getBoundingClientRect().bottom : 0;
              const delta = firstRect.top - (headerBottom + 12);
              if (delta < -4) {
                const maxScroll = document.documentElement.scrollHeight - window.innerHeight;
                const targetScroll = Math.max(0, Math.min(maxScroll, window.scrollY + delta));
                const actualDelta = targetScroll - window.scrollY;
                if (Math.abs(actualDelta) > 2) startSyncScroll(actualDelta, T.SETTLE, ANIM_EASE);
              }
            }, T.SETTLE_DELAY_MS);
          }

          window.__lineAnimating = false;
          window.__cardJustLoaded = null;
          window.__cardJustArrived = null;
          if (window.__linePendingRender) {
            window.__linePendingRender = false;
            window.renderLine();
          }
        }, totalDur);
        } catch (error) {
          // Анимация не собралась — карточки важнее: снимаем замок, отдаём
          // ошибку в журнал и выполняем отложенную перерисовку.
          window.__lineAnimating = false;
          lineRenderKey = null;
          console.error('[line] анимация карточек не удалась:', error);
          if (window.__linePendingRender) {
            window.__linePendingRender = false;
            setTimeout(() => { try { window.renderLine(); } catch (_) {} }, 0);
          }
        }
      }
    }
  });

  // ===== UI в настройках =====
  function renderSpeedSettings() {
    const modalBody = document.querySelector('#settingsModal .modal-body');
    if (!modalBody) return;
    if (document.getElementById('speed-settings-block')) return;

    const block = document.createElement('div');
    block.id = 'speed-settings-block';
    block.style.cssText = 'margin-top: 20px; border-top: 2px solid var(--border); padding-top: 16px;';

    block.innerHTML = `
      <div class="settings-label" style="margin-bottom: 6px;">🎬 Анимация карточек на «Линии»</div>
      <p style="font-size:12px;line-height:1.5;color:var(--muted);margin:0 0 12px">Диапазон 0,2–4,0×: меньше значение — быстрее, больше — медленнее. Только для карточек на вкладке «Линия».</p>
      <div class="speed-presets">
        <button class="btn btn-secondary speed-preset-btn" data-preset="slow">🐢<br>Медленно</button>
        <button class="btn btn-quick speed-preset-btn" data-preset="normal">🚀<br>Обычно</button>
        <button class="btn btn-secondary speed-preset-btn" data-preset="fast">⚡<br>Быстро</button>
      </div>

      <div class="speed-slider-row">
        <div class="speed-label-row">
          <span class="speed-label">Общий темп карточек</span>
          <span class="speed-value" id="sv-overall">1.0×</span>
        </div>
        <input type="range" min="0.2" max="4.0" step="0.1" class="speed-slider" id="sl-overall">
      </div>

      <div class="speed-slider-row">
        <div class="speed-label-row">
          <span class="speed-label">Заполнение пустоты (погрузка)</span>
          <span class="speed-value" id="sv-fill">1.0×</span>
        </div>
        <input type="range" min="0.2" max="4.0" step="0.1" class="speed-slider" id="sl-fill">
      </div>

      <div class="speed-slider-row">
        <div class="speed-label-row">
          <span class="speed-label">Дрожание перед действием</span>
          <span class="speed-value" id="sv-shake">1.0×</span>
        </div>
        <input type="range" min="0.2" max="4.0" step="0.1" class="speed-slider" id="sl-shake">
      </div>

      <div class="speed-slider-row">
        <div class="speed-label-row">
          <span class="speed-label">Волна домино (приехал)</span>
          <span class="speed-value" id="sv-wave">1.0×</span>
        </div>
        <input type="range" min="0.2" max="4.0" step="0.1" class="speed-slider" id="sl-wave">
      </div>

      <button class="btn btn-secondary btn-small" style="width: 100%; margin-top: 12px;" id="speed-reset">↺ Сбросить по умолчанию</button>
    `;

    modalBody.appendChild(block);

    const setVal = (key, val) => {
      const sl = document.getElementById('sl-' + key);
      const sv = document.getElementById('sv-' + key);
      if (sl) sl.value = val;
      if (sv) sv.textContent = val.toFixed(1) + '×';
    };

    const init = loadSpeeds();
    setVal('overall', init.overall);
    setVal('fill', init.fill);
    setVal('shake', init.shake);
    setVal('wave', init.wave);

    ['overall', 'fill', 'shake', 'wave'].forEach(key => {
      const sl = document.getElementById('sl-' + key);
      if (!sl) return;
      sl.addEventListener('input', () => {
        const v = parseFloat(sl.value);
        const cur = loadSpeeds();
        cur[key] = v;
        saveSpeeds(cur);
        document.getElementById('sv-' + key).textContent = v.toFixed(1) + '×';
      });
    });

    block.querySelectorAll('.speed-preset-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const p = btn.dataset.preset;
        let v = 1;
        if (p === 'slow') v = 1.6;
        else if (p === 'fast') v = 0.7;
        saveSpeeds({ overall: v, fill: v, shake: v, wave: v });
        ['overall', 'fill', 'shake', 'wave'].forEach(k => setVal(k, v));
        if (window.showToastEl) window.showToastEl('✅ Пресет применён', false);
      });
    });

    const resetBtn = document.getElementById('speed-reset');
    if (resetBtn) {
      resetBtn.addEventListener('click', () => {
        saveSpeeds({ ...DEFAULTS });
        ['overall', 'fill', 'shake', 'wave'].forEach(k => setVal(k, 1));
        if (window.showToastEl) window.showToastEl('↺ Сброшено', false);
      });
    }
  }

  const origOpenSettings = window.openSettingsModal;
  window.openSettingsModal = function() {
    if (origOpenSettings) origOpenSettings();
    setTimeout(renderSpeedSettings, 60);
  };
})();