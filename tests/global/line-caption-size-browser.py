#!/usr/bin/env python3
"""Chromium-регрессия аудита 106, пункт 23: крупнее подписи и время, без обрезки.

Требование плана (этап 6, п.23): подписи и время на карточке «Линии» читаются
на телефоне — размеры не ниже согласованных в §4 задания, а при увеличении
ничего не обрезается и не наезжает на узком экране 320 px.

Итоговые размеры (CSS px по фактическому стилю, §4 задания):
  .info-row 12, .info-trip 12 в ОБОИХ блоках стилей, .card-status-label 11,
  .load-age-card 12 даже при ширине ≤360, .info-arrive и .card-arrival-time 12,
  .card-arrival-author 11, .idle-label 10, .idle-timer и .cooldown-timer 16
  (мешающий inline 14 у «Ходки» убран), .ticker-time 10, .log-meta 12,
  .audit-time 12.

Что именно проверяется (перевод требования в проверяемое поведение):

  S1 обычная и ГАИ машины с 20 рейсами и длинным реальным итогом:
     `.info-trip` и `.info-row` — 12 px, текст непустой, ни один знак не
     выходит за рамку, `scrollWidth ≤ clientWidth + 1`.
  S2 прибытие с именем 16 символов и временем; «Простой» короткий и около
     23:59:00: `.info-arrive`/`.card-arrival-time` 12, `.card-arrival-author`
     11, `.idle-label` 10, `.idle-timer` 16. Оба таймера (короткий и с часами)
     проверяются на обрезку по настоящим `Range.getClientRects()` внутри
     рамки кнопки, а не по факту «есть ellipsis».
  S3 «Ходка» короткая и длинная (с часами; цикл 120 мин разрешён настройкой):
     `.cooldown-timer` 16, inline `font-size:14px` убран (элемент без inline
     размера), подпись `.idle-label` 10, `font-variant-numeric` таймера не
     испорчен.
  S4 штатная длинная марка 20 символов, знак `А123ВС777`, ТТН и «Больше не
     приедет», время последней погрузки: `.load-age-card` 12 на всех ширинах
     (в том числе 320/360), знак и надписи не обрезаны, `.truck-brand` и
     `.absent-mark` НЕ изменились (пункт их не трогает; обрезка марки
     многоточием — прежнее поведение BASE, отдельное ограничение).
  S5 геометрия 30 карточек: нет горизонтальной прокрутки страницы, карточки
     не наезжают друг на друга, кнопки строки действий не пересекаются и не
     выходят за карточку, цели касания №21 не уменьшены (46×44, высота 44),
     текст кнопок не обрезан. Высота карточки пишется фактически; рост
     относительно BASE ограничен (не «зафиксирована старая высота»).
  S6 настоящая видимая бегущая строка: `#mainHeader` показан, уведомление
     типа `arrive` с совпадающим `shiftId`, `.ticker-time` 10 px. Полный текст
     действия доступен после завершения слайда (transform снят, opacity 1),
     а не в середине движения.
  S7 журнал рейсов и доступная запись аудита: `.log-meta` и `.audit-time`
     12 px на настоящих записях, текст непустой и не обрезан.

Почему браузер, а не `node --test`: размеры шрифта, переносы, обрезка и
наложения существуют только в настоящей раскладке. Node-шим не даёт ни
`Range.getClientRects`, ни геометрии.

Как меряется обрезка. Для каждого узла берутся прямоугольники текста
(`Range.getClientRects()`), сравниваются с рамкой самого узла и с рамкой
ближайшего контейнера (`.btn` для подписей кнопок, `.truck-card` для строк
карточки) с допуском 1 px; дополнительно `scrollWidth/scrollHeight` против
`clientWidth/clientHeight` (для блочных элементов с `overflow:hidden`).
Пустая выборка, скрытый узел и нулевой размер считаются провалом: «элемента
нет» — не «всё хорошо».

Предел сценария — 30 машин × 20 рейсов на каждой линии в любой момент, данные
вымышленные, стенд локальный `127.0.0.1`, запросов наружу нет.

Режимы:
  * `--source` (по умолчанию, так запускает CI) — собранная страница
    `index-working-test.html`, но из текущих исходников подставлены ВСЕ
    файлы, которые меняют результат пункта: `features/anim-speeds.js`,
    `features/ticker-name.js`, `features/direction-ui.js` (размеры №21) и
    `styles/style-04.css` на место первого блока стилей (совпал — заменяется
    содержимое, иначе копия встаёт сразу после первого блока). Сборка не
    выполняется, файлы не пишутся: подмена живёт только в ответе локального
    http-сервера. Каскад сохраняется: исходники встают на место сборки, а не
    поверх неё в конец `<head>`.
  * `--built` — собранная страница как есть. На отстающей сборке режим честно
    красный (правка живёт в исходниках), это не повод запускать его в CI.
    `--built` обязателен локально после штатной сборки кандидата.
  * Окно браузера: вне CI — видимое на рабочем столе `:99` (правило сервера),
    в CI (`CI`/`GITHUB_ACTIONS` = `1`/`true`) — headless. `--headed`/`--headless`
    задают режим явно.
  * `--shots DIR` — снимки 393×852 для визуального прогона.

Запуск:
  PLAYWRIGHT_CHROMIUM_SANDBOX=0 DISPLAY=:99 python3 tests/global/line-caption-size-browser.py --source
  env -u DISPLAY CI=true GITHUB_ACTIONS=true python3 tests/global/line-caption-size-browser.py --source
Код возврата: 0 — все сценарии совпали с ожиданием, 1 — есть провалы.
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
STYLE_FILE = "styles/style-04.css"
# Все источники, которые меняют результат пункта. direction-ui.js — размеры
# №21 (трубка, шестерёнка, строка `.truck-mini-row`): без него карточка в
# `--source` была бы смесью старой сборки и нового anim-speeds.
MODULES = ("features/anim-speeds.js", "features/ticker-name.js",
           "features/direction-ui.js")

TRUCKS = 30
TRIPS = 20
WIDTHS = (320, 360, 393, 430)
TOL = 1              # допуск геометрии, px
MIN_TARGET = 44      # цель касания №21, px
CARD_MIN = 154       # минимальная высота карточки (№21), px
# Высота карточек на BASE 401b3ac4 (снята до правки, все 30 машин, все ширины):
# обычная 173,1, самая высокая (с надписью «ТТН забрал») 188,1. Пункт не
# фиксирует высоту, но рост обязан быть минимальным: текст обязан влезть
# целиком, а карточка — не разъехаться.
HEIGHT_BASE_MAX = 188.1
HEIGHT_GROWTH_MAX = 6

# Итоговые размеры §4 задания. Ключ — роль, значение — селектор и размер.
EXPECT = {
    "info_row": ('.truck-card[data-truck-id="t1"] .info-row.info-load', 12),
    "info_trip": ('.truck-card[data-truck-id="t1"] .info-row.info-trip', 12),
    "info_trip_gai": ('.truck-card[data-truck-id="t8"] .info-row.info-trip', 12),
    "status_label": ('.truck-card[data-truck-id="t1"] .card-status-label', 11),
    "load_age": ('.truck-card[data-truck-id="t1"] .load-age-card', 12),
    "load_age_never": ('.truck-card[data-truck-id="t10"] .load-age-card', 12),
    "info_arrive": ('.truck-card[data-truck-id="t1"] .info-row.info-arrive', 12),
    "arrival_time": ('.truck-card[data-truck-id="t1"] .card-arrival-time', 12),
    "arrival_author": ('.truck-card[data-truck-id="t1"] .card-arrival-author', 11),
    "idle_label": ('.truck-card[data-truck-id="t1"] .idle-label', 10),
    "cooldown_label": ('.truck-card[data-truck-id="t4"] .idle-label', 10),
    "idle_timer": ('.truck-card[data-truck-id="t1"] .idle-timer', 16),
    "idle_timer_long": ('.truck-card[data-truck-id="t3"] .idle-timer', 16),
    "cooldown_short": ('.truck-card[data-truck-id="t2"] .cooldown-timer', 16),
    "cooldown_long": ('.truck-card[data-truck-id="t4"] .cooldown-timer', 16),
}
# Элементы, которые пункт НЕ меняет. Значения сняты на BASE 401b3ac4.
UNCHANGED = {
    "brand": ('.truck-card[data-truck-id="t7"] .truck-brand', 10.5),
    "absent": ('.truck-card[data-truck-id="t5"] .absent-mark', 10),
    "quick_btn": ('.truck-card[data-truck-id="t1"] .btn-quick', 11),
}

# Фикстура: 30 машин, у t1 и t8 по 20 рейсов (предел 30×20 на линию).
#   t1 — «приехал»: имя 16 символов, «Простой» короткий, 20 рейсов;
#   t2 — «Ходка» короткая (цикл 120 мин, погрузка 119 мин назад);
#   t3 — «Простой» около 23:59:00 (таймер с часами);
#   t4 — «Ходка» длинная с часами (погрузка минуту назад);
#   t5 — «Больше не приедет»;  t6 — «ТТН забрал»;
#   t7 — штатная марка ровно 20 символов и знак А123ВС777;
#   t8 — ГАИ с 20 рейсами;  t9 — «приехал + больше не приедет»;
#   t10 — погрузки не было («ещё не было»).
FIX = r"""(() => {
  try { localStorage.setItem('wt_anim_speeds_v1',
    JSON.stringify({overall:0.2,fill:0.2,shake:0.2,wave:0.2})); } catch(e) {}
  window.__permAll = ['edit_logs','view_truck_phone','call_truck_phone',
    'add_truck_phone','action_arrive','action_load','action_ttn','action_no_return',
    'view_card_stats','line_timer_reset','view_gai_report'];
  window.__allowed = new Set(window.__permAll);
  hasPermission = a => window.__allowed.has(a);
  hasTabAccess = () => true; permissionsLoaded = true;
  currentUserStatus = 'active'; currentUid = 'u1'; currentEmail = 'e@test';
  document.body.setAttribute('data-perms-ready','1');
  // S6: полоса «Последнее действие» живёт в шапке. Штатный вход прячет
  // #mainHeader до подтверждения профиля — в стенде профиль уже подтверждён.
  const hdr = document.getElementById('mainHeader'); if (hdr) hdr.style.display = 'block';
  const overlay = document.getElementById('authOverlay'); if (overlay) overlay.style.display='none';
  // Цикл 120 мин разрешён настройкой (предел 10080): без него «Ходка» не
  // покажет время с часами и проверка длинного таймера была бы недостижима.
  settings.cycleMinutes = 120;
  settings.holdArrive = 60; settings.holdLoad = 60; settings.holdTtn = 60;
  settings.holdNoReturn = 60; settings.holdVib = 0;
  isScrolling = false; touchStartY = 0; touchStartX = 0;
  state.shift = {id:'s',objectId:'o',objectName:'Объект',startDate:'13.12.2026'};
  const base = Date.now() - 30*24*3600000;
  state.trucks = []; state.logs = []; state.truckStatus = {};
  // Ровно 20 символов: «Мерседес-Бенц Актрос».
  const longBrand = 'Мерседес-Бенц Актрос';
  for (let n = 1; n <= 30; n++) {
    const id = 't' + n;
    state.trucks.push({id, brand: n === 7 ? longBrand : ('Мерседес ' + n),
      number: n === 7 ? 'А123ВС777' : ('к' + String(100+n) + 'хм199'),
      defaultVol: 30, isGAI: n === 8});
    const trips = (n === 1 || n === 8) ? 20 : 0;
    for (let i = 0; i < trips; i++) {
      state.logs.push({id:'l'+n+'_'+i, truckId:id, volume:30,
        timestamp: base + n*60000 + i*1000, shiftId:'s',
        timeStr:'12:' + String(i).padStart(2,'0'), createdBy:'Илья'});
    }
    state.truckStatus[id] = {onLine:true, shiftId:'s', cycleRevision:1, ttnRevision:0};
  }
  state.truckStatus.t1.arriveStatus = '10:20';
  state.truckStatus.t1.arriveTimestamp = Date.now() - 7*60000;
  state.truckStatus.t1.arriveBy = 'Александр Петров';   // ровно 16 символов
  state.truckStatus.t2.lastLoadTimestamp = Date.now() - 119*60000;
  state.truckStatus.t3.arriveStatus = '23:59';
  state.truckStatus.t3.arriveTimestamp = Date.now() - (23*3600 + 59*60)*1000;
  state.truckStatus.t4.lastLoadTimestamp = Date.now() - 60000;
  state.truckStatus.t5.noReturn = true; state.truckStatus.t5.noReturnAt = Date.now();
  state.truckStatus.t6.ttnStatus = true;
  state.truckStatus.t8.arriveStatus = '10:40';
  state.truckStatus.t8.arriveTimestamp = Date.now() - 3*60000;
  state.truckStatus.t9.arriveStatus = '10:45';
  state.truckStatus.t9.arriveTimestamp = Date.now() - 2*60000;
  state.truckStatus.t9.noReturn = true; state.truckStatus.t9.noReturnAt = Date.now();
  // Журнал рейсов (S7) и запись аудита: настоящие поля, без подмены текста
  // после отрисовки.
  state.audit = [{id:'a1', timeStr:'14:35', timestamp: Date.now() - 600000,
    text:'🚛 Прибытие на линию: Мерседес 1 а101хм199',
    userEmail:'e@test', userName:'Илья', objectName:'Объект'}];
  // Полоса «Последнее действие» (S6): уведомление того же типа и той же смены,
  // что открыта. Чужой shiftId полоса не показывает — проверяем живой путь.
  state.notifications = [{id:'n1', type:'arrive', shiftId:'s', truckId:'t1',
    timestamp: Date.now() - 5000, createdBy:'Илья',
    html:'🚛 Прибытие на линию: <b>Мерседес 1</b> а101хм199'}];
  if (typeof resetTruckPhones === 'function') resetTruckPhones();
  offlinePendingForTruck = () => false;
  document.querySelectorAll('.container').forEach(x => x.style.display='block');
  document.querySelectorAll('.tab-content').forEach(x => x.classList.remove('active'));
  const tab = document.getElementById('tab-line');
  if (tab) { tab.classList.add('active'); tab.style.display='block';
    document.querySelectorAll('.tab-content').forEach(x => { if (x !== tab) x.style.display='none'; }); }
  window.__lineAnimating = false; window.__linePendingRender = false;
  window.renderLine();
  window.renderStatusTicker();
  return true;
})()"""

# Замер одного текстового узла: размер шрифта, видимость, обрезка по тексту и
# по рамке контейнера, служебные признаки (tabular-nums, inline-размер).
PROBE = r"""(sel) => {
  const el = document.querySelector(sel);
  if (!el) return {missing: true};
  const cs = getComputedStyle(el);
  const r = el.getBoundingClientRect();
  const range = document.createRange();
  range.selectNodeContents(el);
  const rects = [...range.getClientRects()].filter(q => q.width > 0 || q.height > 0);
  const outside = rects.filter(q => q.left < r.left - 1 || q.right > r.right + 1
    || q.top < r.top - 1 || q.bottom > r.bottom + 1);
  const box = el.closest('.btn') || el.closest('.truck-card')
    || el.closest('.ticker-text-wrapper') || el;
  const br = box.getBoundingClientRect();
  const outsideBox = rects.filter(q => q.left < br.left - 1 || q.right > br.right + 1
    || q.top < br.top - 1 || q.bottom > br.bottom + 1);
  const visible = cs.display !== 'none' && cs.visibility !== 'hidden'
    && parseFloat(cs.opacity || '1') > 0 && r.width > 0 && r.height > 0;
  return {
    font: cs.fontSize,
    visible,
    text: (el.textContent || '').trim().replace(/\s+/g, ' '),
    rect: {w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10},
    rects: rects.length,
    outside: outside.length,
    outsideBox: outsideBox.length,
    sw: el.scrollWidth, cw: el.clientWidth,
    sh: el.scrollHeight, ch: el.clientHeight,
    inlineFont: el.style ? el.style.fontSize : '',
    variant: cs.fontVariantNumeric,
    box: box.className || box.id || box.tagName,
    boxRect: {w: Math.round(br.width * 10) / 10, h: Math.round(br.height * 10) / 10},
    lastChar: (() => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let last = null, node;
      while ((node = walker.nextNode())) { if (node.textContent.trim()) last = node; }
      if (!last) return null;
      const t = last.textContent;
      const rr = document.createRange();
      rr.setStart(last, t.length - 1);
      rr.setEnd(last, t.length);
      const q = rr.getClientRects()[0];
      if (!q) return null;
      return {ch: t[t.length - 1],
        inside: q.left >= r.left - 1 && q.right <= r.right + 1
          && q.top >= r.top - 1 && q.bottom <= r.bottom + 1};
    })()
  };
}"""

# Геометрия всех карточек: высота, прокрутка, пересечения соседей.
CARDS = r"""() => {
  const list = document.getElementById('trucksLineList');
  const cards = [...list.querySelectorAll('.truck-card[data-truck-id]')];
  const sy = window.scrollY || document.documentElement.scrollTop || 0;
  return {
    count: cards.length,
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    boxes: cards.map(c => {
      const r = c.getBoundingClientRect();
      return {id: c.dataset.truckId,
        l: Math.round(r.left), r: Math.round(r.right),
        t: Math.round(r.top + sy), b: Math.round(r.bottom + sy),
        h: Math.round(r.height * 10) / 10,
        sw: c.scrollWidth, cw: c.clientWidth,
        sh: c.scrollHeight, ch: c.clientHeight};
    })
  };
}"""

# Строка действий одной карточки: кнопки, их цели касания и текст.
ROW = r"""(id) => {
  const card = document.querySelector('.truck-card[data-truck-id="' + id + '"]');
  if (!card) return null;
  const cr = card.getBoundingClientRect();
  const row = card.querySelector('.action-row');
  if (!row) return null;
  const rr = row.getBoundingClientRect();
  const btns = [...row.querySelectorAll('.btn')].map(b => {
    const r = b.getBoundingClientRect();
    const cs = getComputedStyle(b);
    const rg = document.createRange();
    rg.selectNodeContents(b);
    const q = [...rg.getClientRects()].filter(x => x.width > 0 || x.height > 0);
    const padL = parseFloat(cs.paddingLeft) || 0;
    const padR = parseFloat(cs.paddingRight) || 0;
    const bl = parseFloat(cs.borderLeftWidth) || 0;
    const br = parseFloat(cs.borderRightWidth) || 0;
    const innerL = r.left + padL + bl, innerR = r.right - padR - br;
    const tl = q.length ? Math.min(...q.map(x => x.left)) : null;
    const tr = q.length ? Math.max(...q.map(x => x.right)) : null;
    const outside = q.filter(x => x.left < r.left - 1 || x.right > r.right + 1
      || x.top < r.top - 1 || x.bottom > r.bottom + 1).length;
    return {cls: b.className.trim(),
      l: Math.round(r.left * 10) / 10, r: Math.round(r.right * 10) / 10,
      t: Math.round(r.top * 10) / 10, b: Math.round(r.bottom * 10) / 10,
      w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10,
      text: (b.textContent || '').trim().replace(/\s+/g, ' '),
      sw: b.scrollWidth, cw: b.clientWidth,
      textOutside: outside,
      slackL: tl === null ? null : Math.round((tl - innerL) * 10) / 10,
      slackR: tr === null ? null : Math.round((innerR - tr) * 10) / 10};
  });
  return {
    card: {w: Math.round(cr.width * 10) / 10, h: Math.round(cr.height * 10) / 10},
    row: {l: Math.round(rr.left * 10) / 10, r: Math.round(rr.right * 10) / 10,
      t: Math.round(rr.top * 10) / 10, b: Math.round(rr.bottom * 10) / 10,
      w: Math.round(rr.width * 10) / 10, h: Math.round(rr.height * 10) / 10},
    btns
  };
}"""

# Внутренняя геометрия карточки: строки информации, личность, их пересечения.
INSIDE = r"""(id) => {
  const card = document.querySelector('.truck-card[data-truck-id="' + id + '"]');
  if (!card) return null;
  const rect = el => {
    const r = el.getBoundingClientRect();
    return {l: r.left, r: r.right, t: r.top, b: r.bottom,
      w: r.width, h: r.height, cls: el.className};
  };
  const ident = card.querySelector('.truck-identity');
  const info = card.querySelector('.truck-info');
  const rows = [...card.querySelectorAll('.truck-info > .info-row')].map(rect);
  const idents = ident ? [...ident.children].map(rect) : [];
  return {card: rect(card), ident: ident ? rect(ident) : null,
    info: info ? rect(info) : null, rows, idents};
}"""

# Состояние бегущей строки: шапка, полоса, время и текст действия.
TICKER = r"""() => {
  const hdr = document.getElementById('mainHeader');
  const t = document.getElementById('statusTicker');
  const time = t && t.querySelector('.ticker-time');
  const active = t && t.querySelector('.ticker-left.active');
  const wrap = t && t.querySelector('.ticker-text-wrapper');
  const box = el => { if (!el) return null; const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10,
      l: r.left, r: r.right, t: r.top, b: r.bottom,
      display: cs.display, opacity: cs.opacity, transform: cs.transform,
      font: cs.fontSize, text: (el.textContent || '').trim().replace(/\s+/g, ' '),
      sw: el.scrollWidth, cw: el.clientWidth}; };
  let textInside = null;
  if (active && wrap) {
    const rg = document.createRange();
    rg.selectNodeContents(active);
    const q = [...rg.getClientRects()].filter(x => x.width > 0 || x.height > 0);
    const wr = wrap.getBoundingClientRect();
    textInside = {rects: q.length,
      outside: q.filter(x => x.left < wr.left - 1 || x.right > wr.right + 1).length};
  }
  return {header: box(hdr), ticker: box(t), time: box(time),
    active: box(active), wrap: box(wrap), textInside};
}"""


def build_id():
    return json.loads((APP / "build-manifest.json").read_text())["version"]


def source_page():
    """Страница канала с исходниками пункта вместо сборки.

    Подмена живёт только в ответе локального http-сервера: сборка не
    выполняется, файлы не пишутся. Каждый модуль встаёт ровно на место своего
    тега сборки, поэтому порядок загрузки и каскад не меняются.

    Стили: если первый блок `<style>` страницы — style-04 (признаки `@import`
    и `.truck-phone-btn`), заменяется его содержимое; иначе копия встаёт
    отдельным блоком сразу после первого. В конец `<head>` не вставляем:
    иначе копия перебила бы по порядку более поздние правила и проверка
    показала бы не тот экран, что у владельца.
    """
    html = (ROOT / "index-working-test.html").read_text()
    for module in MODULES:
        name = module.rsplit("/", 1)[-1]
        tag = re.search(
            r'<script[^>]*src="\./working-test/build/[0-9a-f]+/%s"[^>]*></script>'
            % re.escape(name), html)
        if not tag:
            raise SystemExit("в index-working-test.html не найден тег модуля " + name)
        body = (SOURCE / module).read_text()
        if "</script" in body:
            raise SystemExit("в исходнике %s есть '</script' — inline-подмена невозможна" % name)
        html = html.replace(tag.group(0), "<script>\n" + body + "\n</script>")

    css = (SOURCE / STYLE_FILE).read_text()
    if "</style" in css:
        raise SystemExit("в исходнике style-04.css есть '</style' — inline-подмена невозможна")
    first = html.find("<style")
    close = html.find("</style>", first)
    if first < 0 or close < 0:
        raise SystemExit("в index-working-test.html нет первого блока стилей")
    inner = html[html.find(">", first) + 1:close]
    if "@import" in inner and ".truck-phone-btn" in inner:
        mode = "содержимое"
        html = html[:html.find(">", first) + 1] + "\n" + css + "\n" + html[close:]
    else:
        mode = "после первого блока"
        html = (html[:close + len("</style>")] + '\n  <style id="source-style-04">\n'
                + css + "\n  </style>" + html[close + len("</style>"):])
    print("РЕЖИМ: исходники %s + style-04, стили подставлены: %s (сборка %s)"
          % (", ".join(m.rsplit("/", 1)[-1] for m in MODULES), mode, build_id()))
    return html, mode


def make_handler(page_override=None):
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

        def do_GET(self):
            path, _, query = self.path.partition("?")
            if page_override is not None and path == PAGE_PATH and "src=1" in query:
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
                        help="подставить исходники пункта (по умолчанию)")
    parser.add_argument("--built", action="store_true",
                        help="собранная страница как есть (на отставшей сборке красная)")
    parser.add_argument("--headed", action="store_true",
                        help="показать окно браузера (по умолчанию локально, не в CI)")
    parser.add_argument("--headless", action="store_true", help="без окна (по умолчанию в CI)")
    parser.add_argument("--chromium", default=None, help="путь к исполняемому файлу Chromium")
    parser.add_argument("--shots", default=None, help="каталог для снимков 393×852")
    args = parser.parse_args()

    use_source = not args.built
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
    if not use_source:
        print("РЕЖИМ: собранная страница как есть (сборка %s)" % build_id())

    shots = Path(args.shots) if args.shots else None
    if shots:
        shots.mkdir(parents=True, exist_ok=True)

    page_override, style_mode = source_page() if use_source else (None, None)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(page_override))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = "http://127.0.0.1:%d" % server.server_port
    page_url = base_url + PAGE_PATH + ("?src=1" if use_source else "")

    failures = []
    external = []
    measured = {}

    def check(name, ok, message):
        if not ok:
            failures.append(name + ": " + message)

    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(executable_path=args.chromium, headless=headless,
                                           chromium_sandbox=sandbox)
            try:
                context = browser.new_context(viewport={"width": 393, "height": 852},
                                              device_scale_factor=1, is_mobile=True,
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
                page.goto(page_url, wait_until="domcontentloaded")
                page.wait_for_timeout(2500)
                page.evaluate(FIX)
                page.wait_for_timeout(1000)   # markCooldownButtons: 20/100/300/500/1500 мс
                external_boot = list(external)
                del external[:]

                if use_source:
                    order = page.evaluate(r"""() => {
                      const styles = [...document.head.querySelectorAll('style')];
                      const first = styles[0];
                      return {blocks: styles.length,
                        hasImport: !!first && first.textContent.includes('@import'),
                        hasPhone: !!first && first.textContent.includes('.truck-phone-btn'),
                        separate: !!document.getElementById('source-style-04'),
                        hasSpeed: styles.some(s => s.textContent.includes('.truck-card .info-row')),
                        hasTicker: styles.some(s => s.textContent.includes('#statusTicker .ticker-time')),
                        hasDirection: !!document.querySelector('.truck-gear-btn, .truck-mini-row')};
                    }""")
                    measured["styles"] = dict(order, mode=style_mode)
                    check("стили", order["hasImport"] and order["hasPhone"],
                          "первый блок стилей не содержит style-04 (@import=%r, .truck-phone-btn=%r)"
                          % (order["hasImport"], order["hasPhone"]))
                    check("стили", order["separate"] == (style_mode != "содержимое"),
                          "способ подстановки стилей не совпал с заявленным: %r" % (style_mode,))
                    check("стили", order["hasSpeed"],
                          "встроенный <style> anim-speeds не найден — модуль не подставлен")
                    check("стили", order["hasTicker"],
                          "встроенный <style> ticker-name не найден — модуль не подставлен")
                    check("стили", order["hasDirection"],
                          "разметки direction-ui (шестерёнка/строка иконок) нет — модуль не подставлен")

                def settle():
                    page.evaluate("""async () => {
                      const t0 = Date.now();
                      while (window.__lineAnimating && Date.now() - t0 < 9000) {
                        await new Promise(r => setTimeout(r, 50));
                      }
                      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                    }""")

                def shot(name):
                    if not shots:
                        return
                    page.screenshot(path=str(shots / (name + ".png")))

                def probe(name, sel, want, key, strict=True):
                    """Проверить размер, видимость, непустой текст и отсутствие обрезки.

                    strict=False — элемент пункт не меняет (`.truck-brand`,
                    `.absent-mark`): размер и текст проверяются, а обрезка
                    записывается как известное поведение BASE, а не как
                    регрессия пункта.
                    """
                    info = page.evaluate(PROBE, sel)
                    if not info or info.get("missing"):
                        check(key + "/найден", False, "элемента нет: " + sel)
                        print("  %-18s НЕТ ЭЛЕМЕНТА %s" % (name, sel))
                        return None
                    font = float(info["font"].replace("px", ""))
                    ok_font = abs(font - want) < 0.05
                    flags = []
                    if not ok_font:
                        flags.append("РАЗМЕР %s вместо %gpx" % (info["font"], want))
                    if not info["visible"]:
                        flags.append("НЕ ВИДЕН")
                    if not info["text"]:
                        flags.append("ПУСТОЙ ТЕКСТ")
                    if info["rect"]["w"] <= 0 or info["rect"]["h"] <= 0:
                        flags.append("НУЛЕВОЙ РАЗМЕР %r" % (info["rect"],))
                    if info["rects"] == 0:
                        flags.append("НЕТ ПРЯМОУГОЛЬНИКОВ ТЕКСТА")
                    if info["outside"]:
                        flags.append("ТЕКСТ ВЫХОДИТ ЗА УЗЕЛ %d" % info["outside"])
                    if info["outsideBox"]:
                        flags.append("ТЕКСТ ВЫХОДИТ ЗА %s %d" % (info["box"], info["outsideBox"]))
                    if info["sw"] > info["cw"] + TOL:
                        flags.append("ОБРЕЗКА sw %d > cw %d" % (info["sw"], info["cw"]))
                    if info["sh"] > info["ch"] + TOL:
                        flags.append("ОБРЕЗКА sh %d > ch %d" % (info["sh"], info["ch"]))
                    lc = info.get("lastChar")
                    if lc is not None and not lc["inside"]:
                        flags.append("ПОСЛЕДНИЙ ЗНАК %r СНАРУЖИ" % lc["ch"])
                    known = []
                    if not strict:
                        keep = []
                        for f in flags:
                            if f.startswith(("ТЕКСТ ВЫХОДИТ", "ОБРЕЗКА", "ПОСЛЕДНИЙ ЗНАК")):
                                known.append(f)
                            else:
                                keep.append(f)
                        flags = keep
                    check(key + "/размер", ok_font,
                          "%s = %s вместо %gpx" % (name, info["font"], want))
                    check(key + "/виден", info["visible"], "узел не виден")
                    check(key + "/текст", bool(info["text"]), "текст пустой")
                    check(key + "/не-нулевой", info["rect"]["w"] > 0 and info["rect"]["h"] > 0,
                          "нулевой размер %r" % (info["rect"],))
                    check(key + "/прямоугольники", info["rects"] > 0,
                          "Range.getClientRects() пуст — текст не разложен")
                    if strict:
                        check(key + "/не-обрезан", not info["outside"],
                              "текст выходит за рамку узла в %d местах" % info["outside"])
                        check(key + "/не-обрезан-контейнером", not info["outsideBox"],
                              "текст выходит за %s в %d местах" % (info["box"], info["outsideBox"]))
                        check(key + "/scroll", info["sw"] <= info["cw"] + TOL
                              and info["sh"] <= info["ch"] + TOL,
                              "scroll %dx%d > client %dx%d"
                              % (info["sw"], info["sh"], info["cw"], info["ch"]))
                        check(key + "/последний-знак", lc is None or lc["inside"],
                              "последний знак %r за рамкой" % (lc["ch"] if lc else None))
                    else:
                        measured.setdefault("known", {})[key] = known
                    measured[key] = {"font": info["font"], "rect": info["rect"],
                                     "text": info["text"][:32], "box": info["box"]}
                    tail = " ".join(flags) if flags else "OK"
                    if known:
                        tail += "  [BASE: %s]" % "; ".join(known)
                    print("  %-18s %-6s %-10s %-34s %s"
                          % (name, info["font"], "%gx%g" % (info["rect"]["w"], info["rect"]["h"]),
                             repr(info["text"][:32]), tail))
                    return info

                # ======================= ширины 320…430 ======================
                for width in WIDTHS:
                    page.set_viewport_size({"width": width, "height": 852})
                    page.wait_for_timeout(200)
                    settle()
                    print("\n===== ширина %d =====" % width)

                    # --- S1: 20 рейсов, длинный итог, обычная и ГАИ машины ---
                    print("S1 20 рейсов и длинный итог:")
                    probe("info-row", *EXPECT["info_row"], "S1/%d/info-row" % width)
                    trip = probe("info-trip", *EXPECT["info_trip"], "S1/%d/info-trip" % width)
                    gai = probe("info-trip ГАИ", *EXPECT["info_trip_gai"],
                                "S1/%d/info-trip-gai" % width)
                    if trip:
                        check("S1/%d/рейсы" % width, "20-й рейсов" in trip["text"],
                              "в итоге нет числа рейсов: %r" % trip["text"])
                        check("S1/%d/объём" % width, "600 м³" in trip["text"],
                              "в итоге нет объёма: %r" % trip["text"])
                    if gai:
                        check("S1/%d/гаи" % width, "20-й рейсов" in gai["text"],
                              "у ГАИ нет числа рейсов: %r" % gai["text"])
                    probe("card-status", *EXPECT["status_label"], "S1/%d/status" % width)

                    # --- S2: прибытие, имя 16 символов, «Простой» ---
                    print("S2 прибытие и «Простой»:")
                    arr = probe("info-arrive", *EXPECT["info_arrive"], "S2/%d/info-arrive" % width)
                    probe("arrival-time", *EXPECT["arrival_time"], "S2/%d/time" % width)
                    author = probe("arrival-author", *EXPECT["arrival_author"],
                                   "S2/%d/author" % width)
                    if arr:
                        check("S2/%d/время-прибытия" % width, "10:20" in arr["text"],
                              "во времени прибытия нет 10:20: %r" % arr["text"])
                    if author:
                        check("S2/%d/имя-16" % width, author["text"] == "Александр Петров",
                              "имя автора %r вместо 16 символов" % author["text"])
                    label = probe("idle-label", *EXPECT["idle_label"], "S2/%d/label" % width)
                    timer = probe("idle-timer", *EXPECT["idle_timer"], "S2/%d/timer" % width)
                    if label:
                        check("S2/%d/подпись-простой" % width, label["text"] == "Простой",
                              "подпись %r вместо «Простой»" % label["text"])
                    if timer:
                        check("S2/%d/таймер-короткий" % width,
                              re.fullmatch(r"\d{2}:\d{2}", timer["text"]) is not None,
                              "короткий таймер %r не в формате мм:сс" % timer["text"])
                        check("S2/%d/tabular" % width, "tabular-nums" in timer["variant"],
                              "у таймера пропал tabular-nums: %r" % timer["variant"])
                    long = probe("idle-timer 23:59", *EXPECT["idle_timer_long"],
                                 "S2/%d/timer-long" % width)
                    if long:
                        check("S2/%d/таймер-часы" % width,
                              re.fullmatch(r"23:59:\d{2}", long["text"]) is not None,
                              "длинный таймер %r не около 23:59:00" % long["text"])

                    # --- S3: «Ходка» короткая и с часами ---
                    print("S3 «Ходка» короткая и длинная:")
                    short = probe("cooldown-короткая", *EXPECT["cooldown_short"],
                                  "S3/%d/cooldown-short" % width)
                    clong = probe("cooldown-часы", *EXPECT["cooldown_long"],
                                  "S3/%d/cooldown-long" % width)
                    if short:
                        check("S3/%d/короткая" % width,
                              re.fullmatch(r"0\d:\d{2}", short["text"]) is not None,
                              "короткая «Ходка» %r не в формате мм:сс" % short["text"])
                        check("S3/%d/без-inline" % width, short["inlineFont"] in ("", None),
                              "у «Ходки» остался inline font-size %r" % short["inlineFont"])
                    if clong:
                        check("S3/%d/часы" % width,
                              re.fullmatch(r"1:\d{2}:\d{2}", clong["text"]) is not None,
                              "длинная «Ходка» %r не с часами" % clong["text"])
                    hlabel = probe("idle-label ходка", *EXPECT["cooldown_label"],
                                   "S3/%d/label" % width)
                    if hlabel:
                        check("S3/%d/подпись-ходка" % width, hlabel["text"] == "Ходка",
                              "у карточки t4 подпись %r вместо «Ходка»" % hlabel["text"])

                    # --- S4: длинная марка, знак, ТТН, отсутствие, погрузка ---
                    print("S4 марка 20, знак, ТТН, отсутствие:")
                    brand = probe("brand", *UNCHANGED["brand"], "S4/%d/brand" % width,
                                  strict=False)
                    probe("absent-mark", *UNCHANGED["absent"], "S4/%d/absent" % width)
                    probe("load-age", *EXPECT["load_age"], "S4/%d/load-age" % width)
                    probe("load-age нет", *EXPECT["load_age_never"],
                          "S4/%d/load-age-never" % width)
                    if brand:
                        check("S4/%d/марка-20" % width, brand["text"] == "Мерседес-Бенц Актрос",
                              "марка %r не 20 символов" % brand["text"])
                    plate = page.evaluate(r"""() => {
                      const p = document.querySelector('.truck-card[data-truck-id="t7"] .ru-plate');
                      if (!p) return null;
                      const r = p.getBoundingClientRect();
                      const rg = document.createRange();
                      rg.selectNodeContents(p);
                      const q = [...rg.getClientRects()].filter(x => x.width > 0 || x.height > 0);
                      return {w: Math.round(r.width), h: Math.round(r.height),
                        text: p.textContent.replace(/\s+/g, ' ').trim(),
                        outside: q.filter(x => x.left < r.left - 1 || x.right > r.right + 1
                          || x.top < r.top - 1 || x.bottom > r.bottom + 1).length};
                    }""")
                    measured["S4/%d/plate" % width] = plate
                    check("S4/%d/знак" % width, plate and plate["w"] > 0 and plate["h"] > 0,
                          "знак не отрисован: %r" % (plate,))
                    check("S4/%d/знак-текст" % width, plate and "123" in plate["text"]
                          and "777" in plate["text"],
                          "в знаке нет А123ВС777: %r" % (plate["text"] if plate else None))
                    check("S4/%d/знак-не-обрезан" % width, plate and plate["outside"] == 0,
                          "знак обрезан в %d местах" % (plate["outside"] if plate else -1))
                    marks = page.evaluate(r"""() => {
                      const q = id => document.querySelector('.truck-card[data-truck-id="' + id + '"] .absent-mark');
                      const out = {};
                      for (const id of ['t5', 't6', 't9']) {
                        const el = q(id);
                        if (!el) { out[id] = null; continue; }
                        const r = el.getBoundingClientRect();
                        const cs = getComputedStyle(el);
                        out[id] = {text: el.textContent.trim(), w: Math.round(r.width),
                          h: Math.round(r.height), font: cs.fontSize,
                          color: cs.color, opacity: cs.opacity};
                      }
                      return out;
                    }""")
                    measured["S4/%d/marks" % width] = marks
                    check("S4/%d/не-приедет" % width, marks.get("t5")
                          and marks["t5"]["text"] == "Больше не приедет"
                          and marks["t5"]["w"] > 0 and marks["t5"]["h"] > 0,
                          "надписи «Больше не приедет» нет: %r" % (marks.get("t5"),))
                    check("S4/%d/ттн" % width, marks.get("t6")
                          and marks["t6"]["text"] == "ТТН забрал"
                          and marks["t6"]["w"] > 0 and marks["t6"]["h"] > 0,
                          "надписи «ТТН забрал» нет: %r" % (marks.get("t6"),))

                    # --- S5: геометрия 30 карточек ---
                    print("S5 геометрия 30 карточек:")
                    data = page.evaluate(CARDS)
                    measured["S5/%d" % width] = {"count": data["count"],
                                                 "scrollWidth": data["scrollWidth"],
                                                 "innerWidth": data["innerWidth"]}
                    check("S5/%d/карточки" % width, data["count"] == TRUCKS,
                          "на линии %d карточек вместо %d (ошибка фикстуры)"
                          % (data["count"], TRUCKS))
                    check("S5/%d/прокрутка" % width,
                          data["scrollWidth"] <= data["innerWidth"] + TOL,
                          "горизонтальная прокрутка: scrollWidth %d > innerWidth %d"
                          % (data["scrollWidth"], data["innerWidth"]))
                    boxes = sorted(data["boxes"], key=lambda b: b["t"])
                    overlap = []
                    for i in range(len(boxes) - 1):
                        a, b = boxes[i], boxes[i + 1]
                        if b["t"] < a["b"] - TOL and min(a["r"], b["r"]) > max(a["l"], b["l"]):
                            overlap.append([a["id"], b["id"], a["b"] - b["t"]])
                    check("S5/%d/наложения" % width, not overlap,
                          "карточки наезжают друг на друга: %r" % (overlap[:3],))
                    heights = [b["h"] for b in boxes]
                    measured["S5/%d/heights" % width] = {"min": min(heights), "max": max(heights)}
                    print("  высота карточек: min %.1f max %.1f (BASE max %.1f, допуск роста %d)"
                          % (min(heights), max(heights), HEIGHT_BASE_MAX, HEIGHT_GROWTH_MAX))
                    check("S5/%d/высота-не-уменьшена" % width, min(heights) >= CARD_MIN,
                          "карточка %.1f ниже минимума №21 %d" % (min(heights), CARD_MIN))
                    check("S5/%d/рост-высоты" % width,
                          max(heights) <= HEIGHT_BASE_MAX + HEIGHT_GROWTH_MAX,
                          "карточка выросла до %.1f при BASE %.1f — рост больше %d px"
                          % (max(heights), HEIGHT_BASE_MAX, HEIGHT_GROWTH_MAX))
                    bad_cards = [b["id"] for b in boxes
                                 if b["sw"] > b["cw"] + TOL or b["sh"] > b["ch"] + TOL]
                    check("S5/%d/карточка-не-обрезана" % width, not bad_cards,
                          "содержимое выходит за карточку: %r" % (bad_cards[:3],))

                    for tid in ("t1", "t3", "t4", "t8", "t9"):
                        row = page.evaluate(ROW, tid)
                        if not row:
                            check("S5/%d/строка-%s" % (width, tid), False,
                                  "строки действий нет у %s" % tid)
                            continue
                        btns = row["btns"]
                        check("S5/%d/%s/кнопок" % (width, tid), len(btns) == 4,
                              "в строке %d кнопок вместо 4" % len(btns))
                        pairs = []
                        for i in range(len(btns)):
                            for j in range(i + 1, len(btns)):
                                a, b = btns[i], btns[j]
                                ox = min(a["r"], b["r"]) - max(a["l"], b["l"])
                                oy = min(a["b"], b["b"]) - max(a["t"], b["t"])
                                if ox > TOL and oy > TOL:
                                    pairs.append([a["cls"], b["cls"], round(ox, 1)])
                        check("S5/%d/%s/пересечения" % (width, tid), not pairs,
                              "кнопки наезжают друг на друга: %r" % (pairs,))
                        outside = [b["cls"] for b in btns
                                   if b["r"] > row["row"]["r"] + TOL
                                   or b["l"] < row["row"]["l"] - TOL]
                        check("S5/%d/%s/в-строке" % (width, tid), not outside,
                              "кнопки выходят за строку: %r" % (outside,))
                        clipped = [b["cls"] for b in btns
                                   if b["sw"] > b["cw"] + TOL or b["textOutside"]]
                        check("S5/%d/%s/текст-кнопок" % (width, tid), not clipped,
                              "текст кнопок обрезан: %r" % (clipped,))
                        small = [b for b in btns
                                 if b["h"] < MIN_TARGET - TOL
                                 or (b["w"] < MIN_TARGET - TOL
                                     and ("btn-ttn" in b["cls"] or "btn-no-return" in b["cls"]))]
                        check("S5/%d/%s/цели-касания" % (width, tid), not small,
                              "цель касания меньше %d px: %r"
                              % (MIN_TARGET, [(b["cls"], b["w"], b["h"]) for b in small]))
                        measured["S5/%d/%s/btns" % (width, tid)] = [
                            {k: b[k] for k in ("cls", "w", "h", "text", "slackL", "slackR")}
                            for b in btns]
                        print("  %s: карточка %gx%g, строка %gx%g, кнопки %s"
                              % (tid, row["card"]["w"], row["card"]["h"],
                                 row["row"]["w"], row["row"]["h"],
                                 ", ".join("%s %gx%g" % (b["cls"].replace("btn ", ""),
                                                         b["w"], b["h"]) for b in btns)))

                    inside = page.evaluate(INSIDE, "t1")
                    if inside:
                        rows = inside["rows"]
                        bad = []
                        for i in range(len(rows)):
                            for j in range(i + 1, len(rows)):
                                a, b = rows[i], rows[j]
                                ox = min(a["r"], b["r"]) - max(a["l"], b["l"])
                                oy = min(a["b"], b["b"]) - max(a["t"], b["t"])
                                if ox > TOL and oy > TOL:
                                    bad.append([a["cls"], b["cls"], round(ox, 1)])
                        check("S5/%d/строки-инфо" % width, not bad,
                              "строки информации наезжают: %r" % (bad,))
                        idents = inside["idents"]
                        bad_i = []
                        for i in range(len(idents)):
                            for j in range(i + 1, len(idents)):
                                a, b = idents[i], idents[j]
                                ox = min(a["r"], b["r"]) - max(a["l"], b["l"])
                                oy = min(a["b"], b["b"]) - max(a["t"], b["t"])
                                if ox > TOL and oy > TOL:
                                    bad_i.append([a["cls"], b["cls"], round(ox, 1)])
                        check("S5/%d/личность" % width, not bad_i,
                              "надписи личности наезжают: %r" % (bad_i,))
                        if inside["ident"] and inside["info"]:
                            a, b = inside["ident"], inside["info"]
                            ox = min(a["r"], b["r"]) - max(a["l"], b["l"])
                            oy = min(a["b"], b["b"]) - max(a["t"], b["t"])
                            check("S5/%d/инфо-личность" % width, not (ox > TOL and oy > TOL),
                                  "блок информации наезжает на личность на %r" % (round(ox, 1),))
                        check("S5/%d/без-обрезки-карточки" % width,
                              inside["card"]["w"] > 0 and inside["card"]["h"] > 0,
                              "карточка нулевая: %r" % (inside["card"],))

                    if width == 393:
                        shot("line-%d" % width)

                # ======================= S6 бегущая строка ==================
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(200)
                page.evaluate("""() => {
                  state.notifications = [{id:'n2', type:'arrive', shiftId:'s', truckId:'t1',
                    timestamp: Date.now() - 4000, createdBy:'Илья',
                    html:'🚛 Прибытие на линию: <b>Мерседес 1</b> а101хм199'}];
                  window.renderStatusTicker();
                }""")
                page.wait_for_timeout(1000)   # слайд 0.8 с должен завершиться
                print("\nS6 бегущая строка:")
                tick = page.evaluate(TICKER)
                measured["S6"] = tick
                check("S6/шапка", tick["header"] and tick["header"]["display"] != "none"
                      and tick["header"]["w"] > 0 and tick["header"]["h"] > 0,
                      "#mainHeader не показан: %r" % (tick["header"],))
                check("S6/полоса", tick["ticker"] and tick["ticker"]["display"] != "none"
                      and tick["ticker"]["w"] > 0 and tick["ticker"]["h"] > 0,
                      "бегущая строка не показана: %r" % (tick["ticker"],))
                tinfo = probe("ticker-time", "#statusTicker .ticker-time", 10, "S6/time")
                if tinfo:
                    check("S6/время-непустое", bool(tinfo["text"]),
                          "время полосы пустое")
                if tick["active"] and tick["wrap"]:
                    check("S6/слайд-завершён", tick["active"]["transform"] in
                          ("none", "matrix(1, 0, 0, 1, 0, 0)"),
                          "слайд не завершён: transform %r" % (tick["active"]["transform"],))
                    check("S6/прозрачность", abs(float(tick["active"]["opacity"]) - 1) < 0.01,
                          "текст полосы прозрачен: %r" % (tick["active"]["opacity"],))
                    check("S6/полный-текст", tick["textInside"]
                          and tick["textInside"]["rects"] > 0
                          and tick["textInside"]["outside"] == 0,
                          "полный текст действия не помещается в полосу: %r"
                          % (tick["textInside"],))
                    check("S6/текст-действия", "Прибытие" in tick["active"]["text"],
                          "в полосе не тот текст: %r" % (tick["active"]["text"],))
                    print("  полоса: %gx%g, время %r %s, текст %r"
                          % (tick["ticker"]["w"], tick["ticker"]["h"],
                             tick["time"]["text"] if tick["time"] else None,
                             tick["time"]["font"] if tick["time"] else "?",
                             tick["active"]["text"][:40]))
                if shots:
                    page.screenshot(path=str(shots / "ticker-393.png"),
                                    clip={"x": 0, "y": 0, "width": 393, "height": 160})

                # ======================= S7 журнал и аудит ==================
                print("\nS7 журнал и аудит:")
                page.evaluate("""() => {
                  document.querySelectorAll('.tab-content').forEach(x => {
                    x.classList.remove('active'); x.style.display = 'none'; });
                  const rep = document.getElementById('tab-report');
                  rep.classList.add('active'); rep.style.display = 'block';
                  try { window.renderReport(); } catch(e) { window.__repErr = String(e); }
                }""")
                page.wait_for_timeout(250)
                logmeta = probe("log-meta", "#logsContainer .log-meta", 12, "S7/log-meta")
                if logmeta:
                    check("S7/запись-журнала", bool(logmeta["text"]),
                          "метаданные записи журнала пусты")
                page.evaluate("""() => {
                  document.querySelectorAll('.tab-content').forEach(x => {
                    x.classList.remove('active'); x.style.display = 'none'; });
                  const an = document.getElementById('tab-analytics');
                  an.classList.add('active'); an.style.display = 'block';
                  try { window.renderAnalytics(true); } catch(e) { window.__anErr = String(e); }
                  // Запись аудита человек видит в панели «Ритм объекта»: блок
                  // «Журнал действий (аудит)» — это <details>. Раскрываем его
                  // так же, как нажатие на summary: данные не подменяются.
                  const dash = document.getElementById('trip-analytics');
                  if (dash) {
                    dash.querySelectorAll('details').forEach(d => {
                      const sum = d.querySelector('summary');
                      if (sum && sum.textContent.includes('Журнал действий')) d.open = true;
                    });
                  }
                }""")
                page.wait_for_timeout(250)
                audit = probe("audit-time", "#trip-analytics .audit-time", 12, "S7/audit-time")
                if audit:
                    check("S7/запись-аудита", bool(audit["text"]),
                          "метаданные записи аудита пусты")
                audit_all = page.evaluate("""() => {
                  const els = [...document.querySelectorAll('#trip-analytics .audit-time')];
                  return {count: els.length,
                    fonts: [...new Set(els.map(e => getComputedStyle(e).fontSize))],
                    texts: els.map(e => e.textContent.trim())};
                }""")
                measured["S7/audit-all"] = audit_all
                check("S7/аудит-размеры", audit_all["count"] >= 2
                      and audit_all["fonts"] == ["12px"],
                      "у записей аудита размеры %r при %d записях"
                      % (audit_all["fonts"], audit_all["count"]))
                if shots:
                    page.screenshot(path=str(shots / "audit-393.png"))
                    page.evaluate("""() => {
                      document.querySelectorAll('.tab-content').forEach(x => {
                        x.classList.remove('active'); x.style.display = 'none'; });
                      const rep = document.getElementById('tab-report');
                      rep.classList.add('active'); rep.style.display = 'block';
                    }""")
                    page.wait_for_timeout(200)
                    page.screenshot(path=str(shots / "journal-393.png"))

                # ======================= общий итог =========================
                check("страница/ошибки", not errors,
                      "ошибки страницы: %r" % (errors[:3],))
                check("страница/наружу", not external_boot and not external,
                      "запросы наружу: %r" % ((external_boot + external)[:3],))
                print("\nошибки страницы: %d, запросов наружу: %d"
                      % (len(errors), len(external_boot) + len(external)))
            finally:
                browser.close()
    finally:
        server.shutdown()

    print("\nИТОГ:", "OK" if not failures else "ПРОВАЛОВ %d" % len(failures))
    for f in failures[:80]:
        print("  -", f)
    if len(failures) > 80:
        print("  ... ещё %d" % (len(failures) - 80))
    if shots:
        (shots / "measured.json").write_text(
            json.dumps(measured, ensure_ascii=False, indent=1))
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
