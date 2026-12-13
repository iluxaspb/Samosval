#!/usr/bin/env python3
"""Chromium-регрессия аудита 106, пункт 13: движение карточек не блокирует
остальные действия.

Требование плана (этап 4, п.13): «Сохранить движение карточек без блокировки
других кнопок. Проверить короткое и длинное перемещение с двумя операторами».

Почему браузер, а не `node --test`: нужны настоящие `offsetTop`, CSS-переходы,
`requestAnimationFrame`, порядок наложения (z-index), `elementFromPoint` и
настоящие `pointerdown`/касания. Самодельный DOM не даёт ни раскладки, ни
попадания пальца в элемент.

Методика (важна: неверная методика уже один раз дала ложный «дефект»):
  * нажимаем кнопку ДРУГОЙ машины, а не той, что едет: «независимый контроль
    второй карточки» из плана. Машина в движении (arrivedId) исключается из
    выбора; предпочитается неподвижная карточка, если она видна;
  * точку нажатия выбираем и нажимаем БЕЗ паузы — `mouse.move`+`mouse.down`
    сразу после выбора, иначе карточка успевает уехать и нажатие попадает в
    другую машину (это ошибка теста, а не продукта);
  * цель проверяем В МОМЕНТ `pointerdown`: `elementFromPoint` + ближайшая
    карточка + своя ли кнопка; несовпавшая цель = провал, а не «попытка мимо»;
  * кнопка обязана быть РЕАЛЬНО доступна: `disabled === false`, без `.holding`,
    без `.shaking`, карточка ещё не в статусе «прибыл». Нажатие в перекрытую
    точку не адресуется скрытой кнопке чужой машины: pass-through не делаем;
  * свидетель видимости взводится ДО нажатия и привязан к этой машине и к
    НОВОМУ состоянию (arriveStatus был пуст → стал непуст). Видимым результат
    считается только после реальной мутации DOM (класс `arrived`, строка
    `.info-arrive`, ненулевая высота) и ДВУХ `requestAnimationFrame` после неё;
  * раздельно измеряем: удержание (`pointerdown → executeAction`, это 0.5 с и
    зона п.14), тряска (`executeAction → запись состояния`, п.14), задержка
    планировщика (`запись состояния → DOM`) и отрисовка (`DOM → два rAF`).
    Порог п.13 — планировщик: результат второго оператора обязан стать видимым
    ДО конца движения, а не после него.

Что проверяется (предел сценария — 30 машин × 20 рейсов):

  S1  короткое перемещение (приезд второй машины): нажатие «Приехал» на
      ДРУГОЙ карточке (не той, что приехала; предпочтительно неподвижной, но в
      волне все видимые карточки едут, поэтому берётся другая движущаяся) даёт
      ровно одно действие этой машины, движение первой карточки продолжается,
      результат виден до конца движения.
  S2  то же для длинного перемещения (машина из середины уезжает наверх):
      независимая карточка другой машины.
  S3  касание (CDP touch) по независимой карточке во время длинного движения.
  S4  попадания указателя: пока идёт движение, центр кнопки каждой видимой
      карточки попадает либо в свою кнопку, либо в ЛЕТЯЩУЮ карточку
      (`anim-front`/`anim-up`/`anim-down`/`anim-loading`) — это по замыслу
      анимации. Перекрытие неподвижной карточкой или пустотой — провал.
  S5  правка без смены порядка карточек движение не запускает.
  S6  `pageerror` 0, ошибок загрузки модулей 0, внешних запросов 0, предел
      30×20 до и после каждого сценария, после движения нет остаточных
      `transform`, классов `anim-*` и `holding`, порядок карточек совпадает с
      порядком по данным линии, ровно один FLIP на сценарий.

Два оператора синтетические: А — приезд машины (запись в `state` + `renderLine`,
как после подтверждённой записи), Б — нажатие кнопки другой машины (удержание
0.5 с). Очередь заменена двойником, который повторяет только то, что приложение
делает после записи: проекция состояния и перерисовка. Живой API, реальная БД и
второй телефон не используются; сеть наружу отрезана, service worker
заблокирован, данные вымышленные. Это не заявление о живом сценарии.

Режимы:
  * по умолчанию — собранная страница `index-working-test.html` как есть;
  * --source — тот же документ, но модуль `anim-speeds` подставлен из текущего
    исходника (без сборки: подмена живёт только в ответе локального сервера);
  * --module PATH — произвольная копия модуля (например, исходник до п.12:
    `git show cbe8e2bd:working-test/source/features/anim-speeds.js`);
  * --mutation block-during-flip — в подставленный модуль добавляется
    документированная мутация: на время FLIP контейнер линии получает
    `pointer-events: none` (ровно та блокировка кнопок, от которой защищает
    п.13). Это проверка самого теста (RED на фиксированной мутации), а не
    изменение продукта: файл продукта не меняется, подмена живёт в ответе
    локального сервера.

Окно: локально браузер ВИДИМЫЙ на рабочем столе `:99` (правило сервера), в CI
(`CI`/`GITHUB_ACTIONS` = `1` или `true` — GitHub Actions ставит именно `true`) —
headless. Песочница Chromium включена везде, кроме локального изолированного
стенда, где её приходится выключать (`PLAYWRIGHT_CHROMIUM_SANDBOX=0`); в CI
переменная не задаётся, и песочница остаётся включённой.

Запуск:
  DISPLAY=:99 PLAYWRIGHT_CHROMIUM_SANDBOX=0 \
    python3 tests/global/line-motion-no-block-browser.py --source
  env -u DISPLAY CI=true GITHUB_ACTIONS=true \
    python3 tests/global/line-motion-no-block-browser.py --source
Код возврата: 0 — все проверки прошли, 1 — есть провалы.
"""
import argparse
import http.server
import json
import os
import re
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "working-test"
SOURCE = APP / "source"
PAGE_PATH = "/index-working-test.html"
ANIM_MODULE = "features/anim-speeds.js"

TRUCKS = 30
TRIPS = 20             # предел: не больше 20 рейсов на машину
BASE_TRIPS = TRIPS - 1  # фикстура
HOLD_MS = 500          # settings.holdArrive
PRESS_MS = 700         # нажатие с запасом (удержание 0.5 с + 200 мс)
# Планировщик линии: снятие удержания → грейс 400 мс → 50 мс → rAF → DOM.
# Порог с запасом: результат второго оператора обязан появиться раньше, чем
# закончится движение, и заметно раньше, чем 1.2 с после записи состояния.
VISIBLE_BUDGET_MS = 1200
VISIBLE_MARGIN_MS = 300   # насколько раньше конца движения он обязан быть виден
MIN_ANIM_AFTER_PRESS_MS = 1500  # движение не оборвалось нажатием

# Мутации для проверки самого теста (RED). Каждая — список точных замен;
# каждая замена обязана встретиться ровно один раз, иначе тест падает.
MUTATIONS = {
    "block-during-flip": [
        # Блокировка ввода на время FLIP — то, от чего защищает п.13.
        ("      if (animList.length) {\n        window.__lineAnimating = true;",
         "      if (animList.length) {\n"
         "        // МУТАЦИЯ block-during-flip: движение блокирует все кнопки линии.\n"
         "        c.style.pointerEvents = 'none';\n"
         "        window.__lineAnimating = true;"),
        # Снятие блокировки вместе с классами движения.
        ("        setTimeout(() => {\n          animList.forEach(({ card }) => {",
         "        setTimeout(() => {\n"
         "          c.style.pointerEvents = '';\n"
         "          animList.forEach(({ card }) => {"),
    ],
}

# Фикстура: n машин по m рейсов, порядок линии предсказуем (t1 … t30).
FIX = """({n, m}) => {
  try { localStorage.setItem('wt_anim_speeds_v1',
    JSON.stringify({overall:1, fill:1, shake:1, wave:1})); } catch(e) {}
  hasPermission = () => true; hasTabAccess = () => true; permissionsLoaded = true;
  // Без учётной записи офлайн-очередь отказывает (offlineQueueAction: !currentUid).
  // Учётная запись вымышленная.
  currentUid = 'u13'; currentEmail = 'operator13@example.test';
  document.body.setAttribute('data-perms-ready', '1');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  settings.cycleMinutes = 15;
  settings.holdArrive = 0.5; settings.holdLoad = 0.5; settings.holdTtn = 0.5;
  settings.holdNoReturn = 0.5; settings.holdVib = 0;
  isScrolling = false; touchStartY = 0; touchStartX = 0;
  state.shift = {id:'s', objectId:'o', objectName:'Объект', startDate:'13.12.2026'};
  const base = Date.now() - 30 * 24 * 3600000;
  state.trucks = []; state.logs = []; state.truckStatus = {};
  for (let i = 1; i <= n; i++) {
    const id = 't' + i;
    state.trucks.push({id, brand:'Мерседес ' + i,
      number:'к' + String(100 + i) + 'хм199', defaultVol:12, isGAI:false});
    for (let j = 0; j < m; j++) {
      state.logs.push({id:'l' + i + '_' + j, truckId:id, volume:12,
        timestamp: base + i * 60000 + j * 1000, shiftId:'s'});
    }
    state.truckStatus[id] = {onLine:true, shiftId:'s', cycleRevision:1, ttnRevision:0};
  }
  offlinePendingForTruck = () => false;
  offlineRemoteStatuses = Object.assign({}, state.truckStatus);
  offlineRemoteLogs = state.logs.slice();
  confirmedLoadIds = new Set(state.logs.map(l => l.id));
  document.querySelectorAll('.container').forEach(x => x.style.display = 'block');
  document.querySelectorAll('.tab-content').forEach(x => x.classList.remove('active'));
  const tab = document.getElementById('tab-line');
  if (tab) {
    tab.classList.add('active'); tab.style.display = 'block';
    document.querySelectorAll('.tab-content').forEach(x => { if (x !== tab) x.style.display = 'none'; });
  }
  window.__lineAnimating = false; window.__linePendingRender = false;
  window.__cardJustLoaded = null; window.__cardJustArrived = null;
  document.getElementById('trucksLineList').innerHTML = '';
  window.renderLine();
  const perTruck = {};
  state.logs.forEach(l => { perTruck[l.truckId] = (perTruck[l.truckId] || 0) + 1; });
  const trips = Object.keys(perTruck).map(k => perTruck[k]);
  return {cards: document.querySelectorAll('#trucksLineList .truck-card').length,
    logs: state.logs.length, trucks: state.trucks.length,
    tripsMax: trips.length ? Math.max.apply(null, trips) : 0};
}"""

# Измерительная обвязка:
#  * журнал действий (executeAction), журнал записи состояния (offlineQueueAction),
#  * журнал pointerdown/pointerup с фактической целью и состоянием кнопки,
#  * свидетель «результат виден» (взводится ДО нажатия, срабатывает только на
#    реальной мутации DOM нужной машины + два rAF),
#  * часы движения (`__lineAnimating` true → false) и число FLIP,
#  * сэмплер попаданий в кнопки.
PROBE = """() => {
  window.__m13 = {
    acts: [], calls: [], downs: [], ups: [], errors: [], arm: null,
    anim: {startAt: null, endAt: null, running: false, starts: 0},
    hits: {own: 0, flying: 0, other: 0, gap: 0, samples: 0, firstOther: null},
    sampling: false
  };
  const origExec = executeAction;
  executeAction = function(type, id) {
    window.__m13.acts.push({type: type, id: id, at: +performance.now().toFixed(1)});
    return origExec.apply(this, arguments);
  };
  offlineQueueAction = function(type, id) {
    window.__m13.calls.push({type: type, id: id, at: +performance.now().toFixed(1)});
    // Двойник записи: журнал и сервер на синтетическом стенде отсутствуют.
    // Повторяется только то, что приложение делает после записи.
    if (type === 'arrive') {
      const st = state.truckStatus[id] || {};
      state.truckStatus[id] = Object.assign({}, st, {arriveStatus:'09:00',
        arriveBy:'Оператор Б', arriveTimestamp: Date.now()});
      window.__cardJustArrived = {id: id, time: Date.now()};
    }
    renderAll();
    return true;
  };
  const origErr = console.error;
  console.error = function() {
    window.__m13.errors.push(
      Array.prototype.map.call(arguments, String).join(' ').slice(0, 200));
    return origErr.apply(console, arguments);
  };
  document.addEventListener('pointerdown', function(e) {
    const btn = e.target && e.target.closest ? e.target.closest('button') : null;
    const card = btn && btn.closest ? btn.closest('.truck-card') : null;
    const under = document.elementFromPoint(e.clientX, e.clientY);
    const uc = under && under.closest ? under.closest('.truck-card') : null;
    window.__m13.downs.push({at: +performance.now().toFixed(1),
      x: Math.round(e.clientX), y: Math.round(e.clientY), type: e.pointerType,
      card: card ? card.dataset.truckId : null,
      btn: btn ? String(btn.className).slice(0, 30) : null,
      btnDisabled: btn ? btn.disabled === true : null,
      btnHolding: btn ? btn.classList.contains('holding') : null,
      cardClass: card ? String(card.className).slice(0, 44) : null,
      underCard: uc ? uc.dataset.truckId : null,
      underTag: under ? under.tagName : null});
  }, true);
  document.addEventListener('pointerup', function(e) {
    window.__m13.ups = window.__m13.ups || [];
    window.__m13.ups.push({at: +performance.now().toFixed(1),
      type: e.pointerType});
  }, true);
  // Свидетель видимости результата. Взводится ДО нажатия и привязывается к
  // машине и к НОВОМУ состоянию: до нажатия arriveStatus пуст, после — непуст.
  // Видимым считаем только реальную мутацию DOM (класс arrived + строка
  // .info-arrive + ненулевая высота) и ДВА кадра после неё. Состояние в state
  // само по себе доказательством не является.
  window.__m13.armWitness = function(id) {
    const list = document.getElementById('trucksLineList');
    const st = state.truckStatus[id] || {};
    const preArrive = st.arriveStatus || '';
    const preNode = list.querySelector('.truck-card[data-truck-id="' + id + '"]');
    const arm = window.__m13.arm = {id: id, preArrive: preArrive,
      preClass: preNode ? String(preNode.className) : null,
      armedAt: +performance.now().toFixed(1),
      domAt: null, paintAt: null, how: null, mutations: 0, checks: 0,
      visibleStill: null, armedOnNewState: false, armedBeforePress: false};
    const visible = function() {
      const c = list.querySelector('.truck-card[data-truck-id="' + id + '"]');
      if (!c || !c.isConnected) return false;
      if (!c.classList.contains('arrived')) return false;
      const info = c.querySelector('.info-arrive');
      if (!info || !String(info.textContent || '').trim()) return false;
      const r = c.getBoundingClientRect();
      if (!(r.height > 0 && r.width > 0)) return false;
      const cur = (state.truckStatus[id] || {}).arriveStatus || '';
      if (!cur || cur === preArrive) return false;
      return true;
    };
    // Взвод обязан произойти ДО результата: если он уже виден, это ошибка
    // методики, а не успех.
    arm.armedOnNewState = !visible();
    const mo = new MutationObserver(function(recs) {
      arm.mutations += recs.length;
      arm.checks++;
      if (arm.domAt) return;
      if (!visible()) return;
      arm.domAt = +performance.now().toFixed(1);
      arm.how = 'mutation';
      requestAnimationFrame(function() {
        requestAnimationFrame(function() {
          arm.paintAt = +performance.now().toFixed(1);
          arm.visibleStill = visible();
          mo.disconnect();
        });
      });
    });
    mo.observe(list, {childList:true, subtree:true, characterData:true, attributes:true});
    arm.mo = mo;
    return {ok: arm.armedOnNewState, preArrive: preArrive,
      preClass: arm.preClass, at: arm.armedAt};
  };
  // Часы движения: начало и конец __lineAnimating, число FLIP.
  const animTick = function() {
    const a = window.__m13.anim;
    const on = !!window.__lineAnimating;
    if (on && !a.running) {
      a.running = true; a.starts++;
      a.startAt = +performance.now().toFixed(1); a.endAt = null;
    } else if (!on && a.running) {
      a.running = false; a.endAt = +performance.now().toFixed(1);
    }
    requestAnimationFrame(animTick);
  };
  requestAnimationFrame(animTick);
  // Сэмплер попаданий: центр кнопки «Приехал» видимой карточки должен попадать
  // в свою кнопку либо в карточку, которая едет (по замыслу анимации).
  const tick = function() {
    if (!window.__m13.sampling) return;
    const list = document.getElementById('trucksLineList');
    const hits = window.__m13.hits;
    hits.samples++;
    list.querySelectorAll('.truck-card[data-truck-id]').forEach(function(card) {
      const b = card.querySelector('.btn-arrive');
      if (!b) return;
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      if (cy < 8 || cy > window.innerHeight - 8) return;
      const el = document.elementFromPoint(cx, cy);
      if (!el || !list.contains(el)) return;
      const hc = el.closest ? el.closest('.truck-card') : null;
      const hb = el.closest ? el.closest('button') : null;
      if (hc && hc.dataset.truckId === card.dataset.truckId && hb === b) {
        hits.own++;
        return;
      }
      if (!hc) { hits.gap++; return; }
      // Перекрытие ЛЮБОЙ карточкой в движении — по замыслу анимации: карточки
      // едут друг по другу (anim-up/anim-down/anim-front/anim-loading или
      // остаточный transform). Провал — перекрытие неподвижной карточкой:
      // это «дыра» от прежней раскладки.
      const hcls = String(hc.className || '');
      const htr = String(hc.style.transform || '');
      if (/anim-(up|down|front|loading)/.test(hcls) || (htr && htr !== 'translateY(0px)')) {
        hits.flying++;
        return;
      }
      hits.other++;
      if (!hits.firstOther) {
        hits.firstOther = {id: card.dataset.truckId, hit: hc.dataset.truckId,
          cls: String(hc.className || '').slice(0, 40),
          tr: String(hc.style.transform || '').slice(0, 24),
          t: Math.round(performance.now())};
      }
    });
    requestAnimationFrame(tick);
  };
  window.__m13.sampling = true;
  requestAnimationFrame(tick);
  return true;
}"""

RESET_PROBE = """() => {
  window.__m13.acts.length = 0;
  window.__m13.calls.length = 0;
  window.__m13.downs.length = 0;
  window.__m13.errors.length = 0;
  window.__m13.ups = [];
  window.__m13.arm = null;
  window.__m13.anim = {startAt: null, endAt: null, running: false, starts: 0};
  window.__m13.hits.own = 0;
  window.__m13.hits.flying = 0;
  window.__m13.hits.other = 0;
  window.__m13.hits.gap = 0;
  window.__m13.hits.samples = 0;
  window.__m13.hits.firstOther = null;
  window.__m13.sampling = true;
  return true;
}"""

# Событие А: состояние + прямой renderLine, как refreshLineViews после
# подтверждённой записи.
ARRIVE = """(id) => {
  const st = state.truckStatus[id] || {};
  state.truckStatus[id] = Object.assign({}, st,
    {arriveStatus:'09:00', arriveBy:'Оператор А', arriveTimestamp: Date.now()});
  window.__cardJustArrived = {id: id, time: Date.now()};
  window.__cardJustLoaded = null;
  window.renderLine();
  return {animating: !!window.__lineAnimating,
    animFront: !!document.querySelector('.truck-card[data-truck-id="' + id + '"].anim-front'),
    t0: Math.round(performance.now())};
}"""

# Выбор точки нажатия. kind = 'independent': ЛЮБАЯ видимая и реально своя
# кнопка ДРУГОЙ машины, кроме приехавшей (arrivedId), доступная (не disabled,
# не holding, не shaking, карточка ещё не arrived/не faded), предпочтительно
# на неподвижной карточке. pass-through к скрытой кнопке не делается: own
# означает, что elementFromPoint вернул именно эту кнопку.
PICK = """(args) => {
  const kind = args && args.kind || 'independent';
  const exclude = args && args.exclude || null;
  const list = document.getElementById('trucksLineList');
  const cards = Array.prototype.slice.call(list.querySelectorAll('.truck-card[data-truck-id]'));
  const info = function(card) {
    const b = card.querySelector('.btn-arrive');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    if (cy < 8 || cy > window.innerHeight - 8) return null;
    const el = document.elementFromPoint(cx, cy);
    const hc = el && el.closest ? el.closest('.truck-card') : null;
    const hb = el && el.closest ? el.closest('button') : null;
    const cls = String(card.className || '');
    const id = card.dataset.truckId;
    const st = state.truckStatus[id] || {};
    return {id: id, cx: cx, cy: cy,
      own: !!(hc && hc.dataset.truckId === id && hb === b),
      hitCard: hc ? hc.dataset.truckId : null,
      hitTag: el ? el.tagName : null,
      hitCls: hc ? String(hc.className || '').slice(0, 40) : null,
      moving: /anim-(up|down|loading)/.test(cls), front: /anim-front/.test(cls),
      arrived: !!st.arriveStatus, faded: card.classList.contains('faded'),
      absent: st.noReturn === true, disabled: b.disabled === true,
      holding: b.classList.contains('holding'),
      busy: card.classList.contains('shaking'),
      btnText: String(b.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 24),
      cls: cls.slice(0, 44)};
  };
  const all = cards.map(info).filter(Boolean);
  const eligible = all.filter(function(x) {
    if (!x.own || x.disabled || x.holding || x.busy) return false;
    if (x.arrived || x.faded || x.absent || x.front) return false;
    if (exclude && x.id === exclude) return false;
    return true;
  });
  const statics = eligible.filter(function(x) { return !x.moving; });
  const pick = (kind === 'independent') ? (statics[0] || eligible[0] || null)
    : (eligible[0] || null);
  return {pick: pick, count: all.length, excluded: exclude,
    staticPick: !!(pick && !pick.moving),
    kinds: {visible: all.filter(function(x) { return x.own; }).length,
      eligible: eligible.length, staticEligible: statics.length}};
}"""

# Диагностика «почему нет доступной кнопки»: печатается в RED, чтобы провал
# был измеренным фактом (что вернул elementFromPoint), а не просто «FAIL».
DIAG = """(args) => {
  const exclude = args && args.exclude || null;
  const list = document.getElementById('trucksLineList');
  const cards = Array.prototype.slice.call(list.querySelectorAll('.truck-card[data-truck-id]'));
  const rows = [];
  cards.slice(0, 6).forEach(function(card) {
    const b = card.querySelector('.btn-arrive');
    if (!b) return;
    const r = b.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const el = document.elementFromPoint(cx, cy);
    const hc = el && el.closest ? el.closest('.truck-card') : null;
    rows.push({id: card.dataset.truckId, cx: Math.round(cx), cy: Math.round(cy),
      tag: el ? el.tagName : null,
      cls: el ? String(el.className || '').slice(0, 30) : null,
      hitCard: hc ? hc.dataset.truckId : null,
      disabled: b.disabled === true,
      holding: b.classList.contains('holding'),
      cardCls: String(card.className || '').slice(0, 40),
      containerPointerEvents: getComputedStyle(list).pointerEvents,
      cardPointerEvents: getComputedStyle(card).pointerEvents});
  });
  return {excluded: exclude, animating: !!window.__lineAnimating,
    cards: cards.length,
    containerPointerEvents: getComputedStyle(list).pointerEvents,
    rows: rows};
}"""

STATE = """() => ({acts: window.__m13.acts, calls: window.__m13.calls,
  downs: window.__m13.downs, ups: window.__m13.ups || [], arm: window.__m13.arm,
  anim: window.__m13.anim,
  animating: !!window.__lineAnimating, pending: !!window.__linePendingRender})"""

# Состояние движущейся карточки (событие А) в момент нажатия: движение не
# должно оборваться нажатием.
DURING = """(sid) => {
  const c = document.querySelector('.truck-card[data-truck-id="' + sid + '"]');
  return {animating: !!window.__lineAnimating,
    subject: sid,
    subjectClass: c ? String(c.className) : null,
    subjectTransform: c ? String(c.style.transform || '') : null,
    subjectAnim: c ? String(c.style.animation || '') : null,
    holding: document.querySelectorAll('.holding').length,
    cards: document.querySelectorAll('#trucksLineList .truck-card[data-truck-id]').length};
}"""

# Ожидание свидетеля: возвращает arm, как только поставлен paintAt, иначе
# отдаёт то, что есть, по истечении срока (это и есть провал по видимости).
WAIT_WITNESS = """(maxMs) => new Promise(function(resolve) {
  const t0 = performance.now();
  const step = function() {
    const a = window.__m13.arm;
    if (a && a.paintAt) return resolve(a);
    if (performance.now() - t0 > maxMs) return resolve(a);
    requestAnimationFrame(step);
  };
  step();
})"""

SETTLE = """async (maxMs) => {
  const t0 = performance.now();
  while (performance.now() - t0 < maxMs) {
    if (!window.__lineAnimating && !window.__linePendingRender) {
      await new Promise(function(r) { setTimeout(r, 120); });
      if (!window.__lineAnimating && !window.__linePendingRender) return true;
    }
    await new Promise(function(r) { setTimeout(r, 40); });
  }
  return false;
}"""

FINAL = """() => {
  const list = document.getElementById('trucksLineList');
  const cards = Array.prototype.slice.call(list.querySelectorAll('.truck-card[data-truck-id]'));
  const perTruck = {};
  state.logs.forEach(function(l) { perTruck[l.truckId] = (perTruck[l.truckId] || 0) + 1; });
  const trips = Object.keys(perTruck).map(function(k) { return perTruck[k]; });
  // Ожидаемый порядок по данным линии — тот же порядок, который строит
  // renderLine: нет «больше не приедет», потом прибывшие, потом ТТН, потом
  // по времени последнего рейса. Сравнение с фактическим DOM ловит и потерю
  // порядка, и лишнюю перестановку.
  const lastTs = {};
  state.logs.forEach(function(l) { if (lastTs[l.truckId] === undefined) lastTs[l.truckId] = l.timestamp || 0; });
  const expected = getActiveLineIds().map(function(id) {
    return {id: id, s: state.truckStatus[id] || {}, ts: lastTs[id] || 0};
  });
  expected.sort(function(a, b) {
    const nA = a.s.noReturn === true ? 1 : 0, nB = b.s.noReturn === true ? 1 : 0;
    if (nA !== nB) return nA - nB;
    const aA = a.s.arriveStatus ? 1 : 0, aB = b.s.arriveStatus ? 1 : 0;
    if (aA !== aB) return aB - aA;
    const tA = a.s.ttnStatus === true ? 1 : 0, tB = b.s.ttnStatus === true ? 1 : 0;
    if (tA !== tB) return tA - tB;
    const lA = a.ts || 0, lB = b.ts || 0;
    if (lA === 0 && lB === 0) return 0;
    if (lA === 0) return -1;
    if (lB === 0) return 1;
    return lA - lB;
  });
  return {animating: !!window.__lineAnimating, pending: !!window.__linePendingRender,
    anim: window.__m13.anim,
    cards: cards.length,
    order: cards.map(function(c) { return c.dataset.truckId; }),
    expected: expected.map(function(x) { return x.id; }),
    stale: cards.filter(function(c) {
      return (c.style.transform && c.style.transform !== '') || c.style.animation;
    }).map(function(c) { return c.dataset.truckId; }),
    animClasses: cards.filter(function(c) {
      return /anim-(up|down|front|loading)/.test(String(c.className));
    }).map(function(c) { return c.dataset.truckId; }),
    stray: Array.prototype.slice.call(list.children)
      .filter(function(n) { return !(n.classList && n.classList.contains('truck-card')); })
      .map(function(n) { return n.className || n.nodeName; }),
    holding: document.querySelectorAll('.holding').length,
    activeConnected: !!(document.activeElement
      && (document.activeElement === document.body || document.activeElement.isConnected)),
    trucks: state.trucks.length,
    tripsMax: trips.length ? Math.max.apply(null, trips) : 0,
    errors: window.__m13.errors,
    hits: window.__m13.hits,
    arrived: Object.keys(state.truckStatus).filter(function(id) {
      return !!state.truckStatus[id].arriveStatus; })};
}"""


def build_id():
    return json.loads((APP / "build-manifest.json").read_text())["version"]


def apply_mutation(body, name):
    if not name:
        return body
    if name not in MUTATIONS:
        raise SystemExit("неизвестная мутация %r (есть: %s)"
                         % (name, ", ".join(sorted(MUTATIONS))))
    for old, new in MUTATIONS[name]:
        count = body.count(old)
        if count != 1:
            raise SystemExit("мутация %r: якорь встречается %d раз, ожидался 1:\n%s"
                             % (name, count, old[:120]))
        body = body.replace(old, new)
    print("МУТАЦИЯ:", name, "— ввод линии заблокирован на время FLIP "
          "(проверка теста, не продукта)")
    return body


def source_page(module_path=None, mutation=None):
    """index-working-test.html с модулем anim-speeds из исходника или из файла.

    Сборка не выполняется, файлы не пишутся: подмена живёт только в ответе
    локального http-сервера. Модуль состоит из одного файла, поэтому подмена
    точная.
    """
    html = (ROOT / "index-working-test.html").read_text()
    tag = re.search(
        r'<script[^>]*src="\./working-test/build/[0-9a-f]+/anim-speeds\.js"[^>]*></script>',
        html)
    if not tag:
        raise SystemExit("в index-working-test.html не найден тег модуля anim-speeds")
    path = Path(module_path) if module_path else (SOURCE / ANIM_MODULE)
    body = apply_mutation(path.read_text(), mutation)
    if "</script" in body:
        raise SystemExit("в исходнике anim-speeds есть '</script' — inline-подмена невозможна")
    print("РЕЖИМ: модуль", path, "(сборка", build_id() + ")"
          + (", мутация " + mutation if mutation else ""))
    return html.replace(tag.group(0), "<script>\n" + body + "\n</script>")


def make_handler(page_override=None):
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

        def do_GET(self):
            if page_override is not None and self.path.split("?")[0] == PAGE_PATH:
                body = page_override.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            super().do_GET()

    return Handler


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--source", action="store_true",
                        help="подставить модуль anim-speeds из исходника (без сборки)")
    parser.add_argument("--module", default=None,
                        help="файл модуля anim-speeds для подмены")
    parser.add_argument("--mutation", default=None,
                        choices=sorted(MUTATIONS),
                        help="мутация модуля для проверки самого теста (RED)")
    parser.add_argument("--headed", action="store_true",
                        help="показать окно браузера (по умолчанию локально, не в CI)")
    parser.add_argument("--headless", action="store_true",
                        help="без окна (по умолчанию в CI)")
    parser.add_argument("--chromium", default=None,
                        help="путь к исполняемому файлу Chromium")
    args = parser.parse_args()
    sandbox = os.environ.get("PLAYWRIGHT_CHROMIUM_SANDBOX", "1") != "0"
    ci = (os.environ.get("CI", "").lower() in ("1", "true")
          or os.environ.get("GITHUB_ACTIONS", "").lower() in ("1", "true"))
    headless = True if ci else False
    if args.headed:
        headless = False
    if args.headless:
        headless = True
    if not headless and not os.environ.get("DISPLAY"):
        raise SystemExit("видимый браузер требует DISPLAY=:99 (или запустите с --headless)")
    print("ОКНО:", "headless" if headless else "видимое на DISPLAY=" + os.environ["DISPLAY"])

    page_override = (source_page(args.module, args.mutation)
                     if (args.source or args.module or args.mutation) else None)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(page_override))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = "http://127.0.0.1:%d" % server.server_port

    failures = []
    results = {}
    external = []
    external_boot = []

    def check(name, ok, message):
        if not ok:
            failures.append(name + ": " + message)

    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(executable_path=args.chromium, headless=headless,
                                           chromium_sandbox=sandbox)
            try:
                context = browser.new_context(viewport={"width": 393, "height": 852},
                                              device_scale_factor=3, is_mobile=True,
                                              has_touch=True, service_workers="block")

                def route(route_obj):
                    url = route_obj.request.url
                    if url.startswith(base_url) or url.startswith("data:") \
                            or url.startswith("blob:"):
                        route_obj.continue_()
                    else:
                        external.append(url)
                        route_obj.abort()

                context.route("**/*", route)
                page = context.new_page()
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.goto(base_url + PAGE_PATH, wait_until="domcontentloaded")
                page.wait_for_timeout(2500)
                page.evaluate(PROBE)
                external_boot = list(external)
                del external[:]
                cdp = context.new_cdp_session(page)

                def scenario():
                    page.evaluate(RESET_PROBE)
                    info = page.evaluate(FIX, {"n": TRUCKS, "m": BASE_TRIPS})
                    page.evaluate(SETTLE, 9000)
                    page.wait_for_timeout(150)
                    page.evaluate(RESET_PROBE)
                    return info

                def check_limits(tag, info):
                    check(tag, info["cards"] == TRUCKS,
                          "карточек %d вместо %d" % (info["cards"], TRUCKS))
                    check(tag, info["logs"] == TRUCKS * BASE_TRIPS,
                          "рейсов %d вместо %d" % (info["logs"], TRUCKS * BASE_TRIPS))
                    check(tag, info["trucks"] <= TRUCKS and info["tripsMax"] <= TRIPS,
                          "предел 30×20 нарушен: машин %d, рейсов на машину %d"
                          % (info["trucks"], info["tripsMax"]))

                def press_independent(tag, exclude, touch=False, attempts=12):
                    """Нажать свою видимую кнопку ДРУГОЙ машины во время движения.

                    Свидетель видимости взводится до нажатия. Возвращает запись
                    с фактической целью, действиями и раздельными задержками.

                    Замер «движение ещё идёт» (`during`) снимается внутри
                    удержания, через 140 мс после pointerdown и ДО pointerup:
                    именно в этот момент палец на кнопке, а движение не должно
                    быть оборвано. Это не замер задержки отправки: отправка
                    происходит по таймеру удержания (0.5 с) и измеряется
                    отдельно как `down_to_handler`.
                    """
                    picked_info = None
                    for n in range(attempts):
                        picked = page.evaluate(PICK, {"kind": "independent",
                                                      "exclude": exclude})
                        picked_info = picked
                        p = picked["pick"]
                        if not p:
                            page.wait_for_timeout(70)
                            continue
                        armed = page.evaluate("(id) => window.__m13.armWitness(id)", p["id"])
                        if not armed.get("ok"):
                            results["%s свидетель" % tag] = armed
                            page.wait_for_timeout(70)
                            continue
                        if touch:
                            cdp.send("Input.dispatchTouchEvent",
                                     {"type": "touchStart", "touchPoints": [
                                         {"x": p["cx"], "y": p["cy"], "id": 1}]})
                        else:
                            page.mouse.move(p["cx"], p["cy"])
                            page.mouse.down()
                        page.wait_for_timeout(140)
                        during = page.evaluate(DURING, exclude)
                        during["at"] = "hold+140ms (до pointerup)"
                        page.wait_for_timeout(PRESS_MS - 140)
                        if touch:
                            cdp.send("Input.dispatchTouchEvent",
                                     {"type": "touchEnd", "touchPoints": []})
                        else:
                            page.mouse.up()
                        wit = page.evaluate(WAIT_WITNESS, 12000)
                        st = page.evaluate(STATE)
                        down = st["downs"][-1] if st["downs"] else None
                        matched = bool(down) and down.get("card") == p["id"] \
                            and down.get("underCard") == p["id"] \
                            and down.get("underTag") == "BUTTON"
                        act = st["acts"][0] if st["acts"] else None
                        call = st["calls"][0] if st["calls"] else None
                        rec = {"kind": "independent", "try": n, "picked": p,
                               "pickInfo": {k: picked[k] for k in ("count", "kinds",
                                                                   "staticPick")},
                               "armed": armed, "down": down, "match": matched,
                               "during": during, "acts": st["acts"],
                               "calls": st["calls"],
                               "animating": st["animating"],
                               "pending": st["pending"],
                               "arm": wit,
                               "down_to_handler": (round(act["at"] - down["at"], 1)
                                                   if (matched and act and down) else None),
                               "handler_to_state": (round(call["at"] - act["at"], 1)
                                                    if (call and act) else None),
                               "state_to_dom": (round(wit["domAt"] - call["at"], 1)
                                                if (call and wit and wit.get("domAt")) else None),
                               "dom_to_paint": (round(wit["paintAt"] - wit["domAt"], 1)
                                                if (wit and wit.get("paintAt")
                                                    and wit.get("domAt")) else None),
                               "state_to_visible": (round(wit["paintAt"] - call["at"], 1)
                                                    if (call and wit and wit.get("paintAt"))
                                                    else None)}
                        results["%s независимая" % tag] = rec
                        if matched:
                            return rec
                        # Цель не совпала — это провал, а не «попытка мимо»:
                        # повтор мог бы дать второе действие.
                        return rec
                    diag = page.evaluate(DIAG, {"exclude": exclude})
                    results["%s независимая" % tag] = {"match": False,
                                                       "pickInfo": picked_info,
                                                       "diag": diag}
                    results["%s недоступность" % tag] = diag
                    return None

                def check_after(tag, fin, extra_ids):
                    check(tag, not fin["animating"] and not fin["pending"],
                          "движение не завершилось: флаг %r, отложенная перерисовка %r"
                          % (fin["animating"], fin["pending"]))
                    check(tag, fin["cards"] == TRUCKS,
                          "после движения %d карточек вместо %d" % (fin["cards"], TRUCKS))
                    missing = [i for i in extra_ids
                               if i and i != "?" and i not in fin["order"]]
                    check(tag, not missing, "в списке нет карточек %r" % missing)
                    check(tag, not fin["stale"],
                          "остались сдвиги: %r" % fin["stale"][:5])
                    check(tag, not fin["animClasses"],
                          "остались классы движения: %r" % fin["animClasses"][:5])
                    check(tag, not fin["stray"], "лишние узлы в списке: %r" % fin["stray"][:3])
                    check(tag, fin["holding"] == 0,
                          "осталось %d кнопок в состоянии holding" % fin["holding"])
                    check(tag, fin["activeConnected"], "фокус ушёл на отключённый узел")
                    check(tag, fin["trucks"] <= TRUCKS and fin["tripsMax"] <= TRIPS,
                          "предел 30×20 после движения: машин %d, рейсов %d"
                          % (fin["trucks"], fin["tripsMax"]))
                    check(tag, fin["order"] == fin["expected"],
                          "порядок карточек разошёлся с данными линии: %r вместо %r"
                          % (fin["order"][:6], fin["expected"][:6]))
                    check(tag, fin["anim"]["starts"] == 1,
                          "FLIP запускался %d раз вместо одного" % fin["anim"]["starts"])

                def check_hits(tag, fin):
                    hits = fin["hits"]
                    check(tag, hits["samples"] > 10,
                          "сэмплер попаданий не работал (%d кадров)" % hits["samples"])
                    check(tag, hits["other"] == 0,
                          "кнопки перекрыты НЕ летящей карточкой %d кадров: %r"
                          % (hits["other"], hits["firstOther"]))
                    check(tag, hits["gap"] == 0,
                          "центр кнопки %d кадров попадал в пустоту" % hits["gap"])

                def check_press(tag, rec, expect_id, subject, touch=False):
                    """Проверки нажатия. Не зависят от конца движения.

                    Всё, что требует момента конца движения (`fin`), вынесено в
                    `check_timing` и вызывается ровно один раз после settle.
                    """
                    check(tag, rec is not None,
                          "не нашлось видимой своей доступной кнопки ДРУГОЙ машины")
                    if not rec:
                        return
                    p = rec.get("picked") or {}
                    check(tag, rec.get("match"),
                          "pointerdown попал в %r вместо %r (видимая цель)"
                          % (rec.get("down") and rec["down"].get("card"), p.get("id")))
                    check(tag, p.get("id") != subject,
                          "нажата та же машина %r, что и в движении" % (p.get("id"),))
                    check(tag, p.get("disabled") is False and p.get("holding") is False
                          and p.get("busy") is False,
                          "кнопка была недоступна/занята: disabled=%r holding=%r busy=%r"
                          % (p.get("disabled"), p.get("holding"), p.get("busy")))
                    down = rec.get("down") or {}
                    check(tag, down.get("btnDisabled") is False
                          and down.get("btnHolding") is False,
                          "в момент pointerdown кнопка была disabled=%r holding=%r"
                          % (down.get("btnDisabled"), down.get("btnHolding")))
                    acts = rec.get("acts") or []
                    check(tag, len(acts) == 1 and acts[0]["id"] == expect_id
                          and acts[0]["type"] == "arrive",
                          "действия %r вместо одного arrive для %s" % (acts, expect_id))
                    calls = rec.get("calls") or []
                    check(tag, len(calls) == 1 and calls[0]["id"] == expect_id,
                          "в очередь ушло %r вместо одной записи %s" % (calls, expect_id))
                    check(tag, rec.get("down_to_handler") is not None
                          and HOLD_MS - 60 <= rec["down_to_handler"] <= HOLD_MS + 220,
                          "удержание %r мс вместо ~%d" % (rec.get("down_to_handler"), HOLD_MS))
                    during = rec.get("during") or {}
                    check(tag, during.get("animating") is True,
                          "нажатие оборвало движение (флаг снят)")
                    scls = str(during.get("subjectClass") or "")
                    alive = bool(re.search(r"anim-(up|down|front|loading)", scls)) \
                        or bool(during.get("subjectTransform")) \
                        or bool(during.get("subjectAnim"))
                    check(tag, alive, "движущаяся карточка %s потеряла движение: %r"
                          % (subject, during.get("subjectClass")))
                    arm = rec.get("arm") or {}
                    check(tag, arm.get("armedOnNewState") is True,
                          "свидетель взведён на уже видимом состоянии — ошибка методики")
                    check(tag, arm.get("how") == "mutation" and arm.get("domAt"),
                          "результат не стал видимым по DOM (метка %r)" % (arm.get("how"),))
                    check(tag, arm.get("visibleStill") is True,
                          "после двух кадров результат снова не виден")
                    check(tag, rec.get("state_to_visible") is not None
                          and rec["state_to_visible"] <= VISIBLE_BUDGET_MS,
                          "запись→видно %r мс, дольше бюджета %d мс (планировщик)"
                          % (rec.get("state_to_visible"), VISIBLE_BUDGET_MS))
                    if touch:
                        check(tag, down.get("type") == "touch",
                              "нажатие пришло как %r, а не касание" % (down.get("type"),))

                def check_timing(tag, rec, subject, fin):
                    """Проверки против фактического конца движения.

                    Вызывается ТОЛЬКО после settle, когда `fin` уже снят:
                    иначе `endAt` пуст и проверка «виден до конца движения»
                    падает на корректном интерфейсе.
                    """
                    if not rec:
                        return
                    arm = rec.get("arm") or {}
                    down = rec.get("down") or {}
                    end_at = (fin.get("anim") or {}).get("endAt")
                    down_at = down.get("at")
                    margin = (round(end_at - arm.get("paintAt"), 1)
                              if (end_at and arm.get("paintAt")) else None)
                    rec["visible_margin"] = margin
                    check(tag, margin is not None and margin >= VISIBLE_MARGIN_MS,
                          "результат стал виден за %r мс до конца движения (нужно ≥%d)"
                          % (margin, VISIBLE_MARGIN_MS))
                    check(tag, end_at and down_at
                          and end_at - down_at >= MIN_ANIM_AFTER_PRESS_MS,
                          "движение закончилось через %r мс после нажатия (нужно ≥%d)"
                          % ((round(end_at - down_at, 1) if (end_at and down_at) else None),
                             MIN_ANIM_AFTER_PRESS_MS))

                # ===== S1: короткое перемещение + независимая кнопка =====
                info = scenario()
                results["S1 база"] = info
                check_limits("S1", info)
                start = page.evaluate(ARRIVE, "t2")
                results["S1 старт"] = start
                check("S1", start["animating"] and start["animFront"],
                      "короткое движение не началось: %r/%r"
                      % (start["animating"], start["animFront"]))
                page.wait_for_timeout(120)
                rec = press_independent("S1", "t2")
                expect = rec["picked"]["id"] if rec and rec.get("picked") else "?"
                check_press("S1", rec, expect, "t2")
                page.evaluate(SETTLE, 20000)
                page.wait_for_timeout(200)
                fin = page.evaluate(FINAL)
                results["S1 итог"] = fin
                check_after("S1", fin, ["t1", "t2", expect])
                check_hits("S1", fin)
                check("S1", "t2" in fin["arrived"],
                      "приезд второй машины не записан: %r" % (fin["arrived"][:4],))
                check_timing("S1", rec, "t2", fin)

                # ===== S2: длинное перемещение + независимая кнопка =====
                info = scenario()
                results["S2 база"] = info
                check_limits("S2", info)
                start = page.evaluate(ARRIVE, "t15")
                results["S2 старт"] = start
                check("S2", start["animating"] and start["animFront"],
                      "длинное движение не началось: %r/%r"
                      % (start["animating"], start["animFront"]))
                page.wait_for_timeout(120)
                rec = press_independent("S2", "t15")
                expect = rec["picked"]["id"] if rec and rec.get("picked") else "?"
                check_press("S2", rec, expect, "t15")
                page.evaluate(SETTLE, 30000)
                page.wait_for_timeout(200)
                fin = page.evaluate(FINAL)
                results["S2 итог"] = fin
                check_after("S2", fin, ["t15", expect])
                check_hits("S2", fin)
                check("S2", "t15" in fin["arrived"],
                      "приезд машины t15 не записан: %r" % (fin["arrived"][:4],))
                check_timing("S2", rec, "t15", fin)

                # ===== S3: касание по независимой карточке (длинное) =====
                info = scenario()
                results["S3 база"] = info
                check_limits("S3", info)
                start = page.evaluate(ARRIVE, "t15")
                check("S3", start["animating"], "длинное движение не началось")
                page.wait_for_timeout(120)
                rec = press_independent("S3", "t15", touch=True)
                expect = rec["picked"]["id"] if rec and rec.get("picked") else "?"
                check_press("S3", rec, expect, "t15", touch=True)
                page.evaluate(SETTLE, 30000)
                page.wait_for_timeout(200)
                fin = page.evaluate(FINAL)
                results["S3 итог"] = fin
                check_after("S3", fin, ["t15", expect])
                check_timing("S3", rec, "t15", fin)

                # ===== S4: правка без смены порядка движение не запускает =====
                scenario()
                idle = page.evaluate("""() => {
                  state.logs.push({id:'idle_extra', truckId:'t1', volume:7,
                    timestamp: Date.now() - 500000, shiftId:'s'});
                  renderAll();
                  const cards = Array.prototype.slice.call(
                    document.querySelectorAll('#trucksLineList .truck-card[data-truck-id]'));
                  return {animating: !!window.__lineAnimating,
                    starts: window.__m13.anim.starts,
                    moved: cards.filter(function(c) {
                      return getComputedStyle(c).transform !== 'none'; }).length,
                    order: cards.map(function(c) { return c.dataset.truckId; }).slice(0, 3)};
                }""")
                results["S4"] = idle
                check("S4", not idle["animating"] and idle["moved"] == 0,
                      "правка без смены порядка запустила движение: %r/%r"
                      % (idle["animating"], idle["moved"]))
                check("S4", idle["starts"] == 0,
                      "FLIP запускался %d раз при правке без смены порядка" % idle["starts"])
                check("S4", idle["order"][:1] == ["t1"],
                      "правка без смены порядка переставила карточки: %r" % (idle["order"],))

                # ===== S5: страница и сеть =====
                page.wait_for_timeout(200)
                check("S5", not errors, "ошибки страницы: %r" % (errors[:3],))
                check("S5", not external, "запросы наружу: %r" % (external[:5],))
                console_errors = page.evaluate("() => window.__m13.errors")
                check("S5", not console_errors,
                      "ошибки в консоли: %r" % (console_errors[:3],))
            finally:
                browser.close()
    finally:
        server.shutdown()

    results["external_boot"] = external_boot
    for problem in failures:
        print("ПРОВАЛ:", problem)
    print("ИТОГ:", "OK" if not failures else "%d провалов (RED)" % len(failures))
    for key in ("S1 старт", "S2 старт"):
        if key in results:
            print("  ", key, "=", results[key])
    for key in ("S1 независимая", "S2 независимая", "S3 независимая"):
        if key not in results:
            continue
        v = results[key]
        if not v or not v.get("picked"):
            print("  ", key, "=", v)
            continue
        print("  ", key, "=", json.dumps({
            "id": v["picked"]["id"], "static": v["pickInfo"].get("staticPick"),
            "kinds": v["pickInfo"].get("kinds"),
            "target": {"card": (v.get("down") or {}).get("card"),
                       "underCard": (v.get("down") or {}).get("underCard"),
                       "tag": (v.get("down") or {}).get("underTag"),
                       "type": (v.get("down") or {}).get("type")},
            "disabled": v["picked"]["disabled"], "holding": v["picked"]["holding"],
            "acts": v.get("acts"), "calls": v.get("calls"),
            "down_to_handler": v.get("down_to_handler"),
            "handler_to_state": v.get("handler_to_state"),
            "state_to_dom": v.get("state_to_dom"),
            "dom_to_paint": v.get("dom_to_paint"),
            "state_to_visible": v.get("state_to_visible"),
            "visible_margin": v.get("visible_margin"),
            "animating_at_press": (v.get("during") or {}).get("animating"),
            "subject_class": (v.get("during") or {}).get("subjectClass"),
            "arm": {k: (v.get("arm") or {}).get(k) for k in
                    ("how", "mutations", "checks", "armedOnNewState", "visibleStill")}
        }, ensure_ascii=False))
    for key in ("S1 итог", "S2 итог", "S3 итог"):
        if key not in results:
            continue
        v = results[key]
        print("  ", key, "=", {"cards": v["cards"], "order0": v["order"][:4],
                                "expected0": v["expected"][:4],
                                "stale": v["stale"][:3], "animClasses": v["animClasses"][:3],
                                "tripsMax": v["tripsMax"], "holding": v["holding"],
                                "hits": v["hits"], "anim": v["anim"],
                                "animating": v["animating"], "pending": v["pending"]})
    if "S4" in results:
        print("   S4 =", results["S4"])
    print("   внешних запросов при загрузке:", len(results["external_boot"]))
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
