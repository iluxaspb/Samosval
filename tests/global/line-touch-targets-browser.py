#!/usr/bin/env python3
"""Chromium-регрессия аудита 106, пункт 21: области касания телефона и настроек.

Требование плана (этап 6, п.21): области телефона и настроек от 44 px без
перекрытия, края соседних кнопок не наезжают друг на друга.

Перевод в проверяемое поведение:
  1) каждый видимый `.truck-phone-btn` и `.truck-gear-btn` — не меньше 44×44;
  2) эффективная площадь: 9 точек сетки 3×3 (±15 px от центра, с зажимом в
     границы вьюпорта) через `document.elementFromPoint` попадают в саму
     кнопку или её потомка — это ловит перекрытие соседом;
  3) зазор между трубкой и шестерёнкой в одной строке ≥ 8 px;
  4) попарные пересечения детей `.truck-identity` = 0 px²;
  5) ничего не обрезано: `ident.scrollHeight − clientHeight = 0`,
     `card.scrollHeight − clientHeight ≤ 1`, дети не выходят за карточку
     больше чем на 1 px, высота `.truck-card` ≥ 154 px;
  6) окно телефона: `.tp-close` ≥ 44×44, кнопки `.tp-actions > *` ≥ 44 по
     высоте, окно целиком в экране;
  7) окно настроек: чипы, `.dir-actions .btn` и `.dir-label-input` ≥ 44 по
     высоте, чипы не пересекаются, в обычном состоянии окно не прокручивается
     на 393×852 и 360×852, развёрнутое «+ Материал» не выше экрана. Мёртвый
     CSS `.dir-choice`/`.dir-choice-sm` (`choiceButton()` не вызывается) не
     считается органом управления: вместо высоты утверждается, что таких
     элементов нет в DOM;
  7а) настоящее окно «Редактировать рейс» (`openEditLog`): реальные `.dir-chip`
     и `.dir-label-input` ≥ 44, «+ Материал» и «Другой объект» реально
     раскрывают поля, а выбранное поле названия объекта сразу оказывается
     целиком в видимой части прокручиваемого тела окна на нескольких высотах
     экрана (393×852/740/640, 360×852/700/600), держит фокус и принимает ввод;
     рост окна пишется фактическими scrollHeight/clientHeight, без
     искусственного лимита. Каждый вьюпорт начинается с ЧИСТОГО окна: тест
     закрывает его, удаляет внедрённую `#editLogDirectionGroup` и обнуляет
     `scrollTop` тела — иначе последующие геометрические замеры наследуют поля
     и прокрутку прошлого сценария. На чистом открытии в DOM сейчас два
     `#editLogMaterial`: новое поле с текущим материалом стоит перед исходным
     пустым полем. Тест принимает 1 или 2 поля, сверяет число между чистыми
     открытиями и требует одно ВИДИМОЕ поле после раскрытия. Реальный повторный
     `openEditLog()` без сброса здесь НЕ покрывается: остаётся старое видимое
     поле, а сохранение может прочитать другое. Это отдельный нерешённый дефект;
  8) ширины 320/360/393/430 при 30 машинах: нет горизонтальной прокрутки,
     критерии 1–5 держатся на каждой ширине;
  9) права: без `edit_logs` шестерёнки нет, без `view_truck_phone` трубки нет,
     карточка не ломается, пустой 44 px строки не остаётся;
 10) ноль `pageerror` и ноль запросов наружу.

Почему браузер, а не `node --test`: размеры, `elementFromPoint`, перекрытия и
обрезка существуют только в настоящем layout. Node-шим не даёт ни раскладки,
ни попадания точки в элемент.

Предел сценария — 30 машин × 20 рейсов, данные вымышленные, стенд локальный.

Режимы:
  * --source (по умолчанию, так его запускает CI) — собранная страница
    `index-working-test.html`, но модуль `features/direction-ui.js` подставлен
    из текущего исходника, а `styles/style-04.css` — на место первого блока
    стилей: если блок побайтно совпадает с исходником, заменяется его
    содержимое, иначе копия встаёт отдельным `<style>` сразу после первого
    блока. Сборка не выполняется, файлы не пишутся: подмена живёт только в
    памяти http-ответа. @import, порядок каскада и цвет номера версии при этом
    не меняются — тест сверяет цвет с собранной страницей. В CI сборки нет,
    поэтому workflow проверяет именно исходники.
  * --built — собранная страница как есть. Это локальный обязательный гейт
    после штатной сборки кандидата: сначала `--built` обоих браузерных тестов
    (`line-touch-targets-browser.py` и `material-modal-browser.py`), затем
    `tools/verify-working-test.py`. На отстающей сборке режим честно красный —
    это не повод запускать его в CI.

Окно браузера: локально — видимое на рабочем столе `:99` (правило сервера),
в CI (`CI`/`GITHUB_ACTIONS` = `1`/`true`) — headless. Флаги `--headed` и
`--headless` задают режим явно. Песочница Chromium включена везде, кроме
локального изолированного стенда (`PLAYWRIGHT_CHROMIUM_SANDBOX=0`).

Запуск:
  PLAYWRIGHT_CHROMIUM_SANDBOX=0 DISPLAY=:99 python3 tests/global/line-touch-targets-browser.py --source
  env -u DISPLAY CI=true GITHUB_ACTIONS=true python3 tests/global/line-touch-targets-browser.py --source
Код возврата: 0 — все сценарии совпали с ожиданием, 1 — есть провалы.
"""
import argparse
import http.server
import json
import os
import re
import sys
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "working-test"
SOURCE = APP / "source"
PAGE_PATH = "/index-working-test.html"
DIRECTION_MODULE = "features/direction-ui.js"
# Стили модуля style-04: база и файлы владельцев, порядок склейки как в
# modules.json (аудит 106, №43). Читает style_module_sources.

TRUCKS = 30
TRIPS = 20
WIDTHS = (320, 360, 393, 430)
MIN_TARGET = 44      # область касания
MIN_GAP = 8          # зазор между соседними кнопками строки
MIN_CARD = 154       # минимальная высота карточки не уменьшена
# Сколько `#editLogMaterial` появляется на ЧИСТОМ окне правки рейса за одно
# `openEditLog()`. В текущем продукте их два из-за pre-existing дефекта:
# `fillEditDestination()` заменяет первый `.dir-chips` на новые чипы и новое
# поле, поэтому поле со значением рейса оказывается ПЕРЕД полем, созданным
# `injectEditDirectionField()`. Число 2 — верхняя граница диагностического
# ожидания для текущего кода, а не желаемое поведение: тест принимает 1 или 2 и
# сверяет число между независимыми чистыми сценариями. Рост при повторном открытии и потерю ввода
# этот тест не проверяет (известный нерешённый баг, отдельная задача).
EDIT_MATERIAL_FRESH = 2

# Фикстура: 30 машин, у двух по 20 рейсов (предел 30×20).
#   t2 — длинный бренд (проверка 320 px и переноса подписи);
#   t3 — «Больше не приедет»;  t4 — «ТТН забрал»;
#   t5 — нет телефона в данных (иконка без зелёной подсветки);
#   у остальных номер есть. Права задаются набором, а не «всегда true»:
#   сценарий S6 снимает по одному флагу и проверяет, что именно меняется.
FIX = """(() => {
  try { localStorage.setItem('wt_anim_speeds_v1',
    JSON.stringify({overall:0.2,fill:0.2,shake:0.2,wave:0.2})); } catch(e) {}
  window.__permAll = ['edit_logs','view_truck_phone','call_truck_phone',
    'add_truck_phone','action_arrive','action_load','action_ttn','action_no_return',
    'view_card_stats'];
  window.__allowed = new Set(window.__permAll);
  hasPermission = a => window.__allowed.has(a);
  hasTabAccess = () => true; permissionsLoaded = true;
  currentUserStatus = 'active'; currentUid = 'u1'; currentEmail = 'e@test';
  document.body.setAttribute('data-perms-ready','1');
  const overlay = document.getElementById('authOverlay'); if (overlay) overlay.style.display='none';
  settings.cycleMinutes = 15;
  settings.holdArrive = 0.5; settings.holdLoad = 0.5; settings.holdTtn = 0.5;
  settings.holdNoReturn = 0.5; settings.holdVib = 0;
  isScrolling = false; touchStartY = 0; touchStartX = 0;
  state.shift = {id:'s',objectId:'o',objectName:'Объект',startDate:'13.12.2026'};
  const base = Date.now() - 30*24*3600000;
  state.trucks = []; state.logs = []; state.truckStatus = {};
  const longBrand = 'Мерседес-Бенц Актрос 1845 LS с прицепом и очень длинным названием';
  for (let n = 1; n <= 30; n++) {
    const id = 't' + n;
    state.trucks.push({id, brand: n === 2 ? longBrand : ('Мерседес ' + n),
      number: 'к' + String(100+n) + 'хм199', defaultVol: 12, isGAI: false});
    const trips = (n === 1 || n === 2) ? 20 : 0;
    for (let i = 0; i < trips; i++) {
      state.logs.push({id:'l'+n+'_'+i, truckId:id, volume:12,
        timestamp: base + n*60000 + i*1000, shiftId:'s'});
    }
    state.truckStatus[id] = {onLine:true, shiftId:'s', cycleRevision:1, ttnRevision:0};
  }
  state.truckStatus.t3.noReturn = true;
  state.truckStatus.t4.ttnStatus = true;
  if (typeof resetTruckPhones === 'function') resetTruckPhones();
  if (typeof truckPhoneRows !== 'undefined') {
    state.trucks.forEach(t => {
      if (t.id === 't5') return;   // у этой машины номера в данных нет
      truckPhoneRows.set(t.id, {phone:'+7999000000' + String(t.id.slice(1)).padStart(2,'0'),
        driverName:'Водитель ' + t.id.slice(1)});
    });
  }
  offlinePendingForTruck = () => false;
  document.querySelectorAll('.container').forEach(x => x.style.display='block');
  document.querySelectorAll('.tab-content').forEach(x => x.classList.remove('active'));
  const tab = document.getElementById('tab-line');
  if (tab) { tab.classList.add('active'); tab.style.display='block';
    document.querySelectorAll('.tab-content').forEach(x => { if (x !== tab) x.style.display='none'; }); }
  window.__lineAnimating = false; window.__linePendingRender = false;
  window.renderLine();
  return true;
})()"""

# Замер карточек. Каждая карточка прокручивается в центр экрана, чтобы
# elementFromPoint работал по-настоящему (за кадром он вернул бы null).
# Верх/низ пишутся в координатах документа, поэтому соседство карточек можно
# сравнивать между разными положениями прокрутки.
MEASURE_CARDS = """async () => {
  const list = document.getElementById('trucksLineList');
  const cards = [...list.querySelectorAll('.truck-card[data-truck-id]')];
  const raf = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  const rect = el => { const r = el.getBoundingClientRect();
    return {l:r.left, t:r.top, r:r.right, b:r.bottom, w:r.width, h:r.height}; };
  const overlap = (a, b) => {
    const w = Math.min(a.r, b.r) - Math.max(a.l, b.l);
    const h = Math.min(a.b, b.b) - Math.max(a.t, b.t);
    return (w > 0 && h > 0) ? Math.round(w * h * 100) / 100 : 0;
  };
  const area = btn => {
    const r = btn.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    let hits = 0; const misses = [];
    for (const dy of [-15, 0, 15]) for (const dx of [-15, 0, 15]) {
      const x = Math.min(window.innerWidth - 1, Math.max(0, cx + dx));
      const y = Math.min(window.innerHeight - 1, Math.max(0, cy + dy));
      const el = document.elementFromPoint(x, y);
      if (el && (el === btn || btn.contains(el))) hits++;
      else misses.push({x:Math.round(x), y:Math.round(y),
        at: el ? (el.className || el.tagName) : null});
    }
    return {hits, misses};
  };
  const out = [];
  for (const card of cards) {
    card.scrollIntoView({block:'center'});
    await raf();
    const cr = rect(card);
    const scrollY = window.scrollY || document.documentElement.scrollTop || 0;
    const ident = card.querySelector('.truck-identity');
    const ir = ident ? rect(ident) : null;
    const phone = card.querySelector('.truck-phone-btn');
    const gear = card.querySelector('.truck-gear-btn');
    const pr = phone ? rect(phone) : null, gr = gear ? rect(gear) : null;
    const kids = [...(ident ? ident.children : [])].map(el => ({
      cls: (typeof el.className === 'string' ? el.className : el.tagName), rect: rect(el)}));
    let cross = 0; const crossPairs = [];
    for (let i = 0; i < kids.length; i++) for (let j = i + 1; j < kids.length; j++) {
      const px = overlap(kids[i].rect, kids[j].rect);
      if (px > 0) { cross += px; crossPairs.push([kids[i].cls, kids[j].cls, px]); }
    }
    const cardKids = [...card.children].map(el => ({
      cls: (typeof el.className === 'string' ? el.className : el.tagName), rect: rect(el)}));
    const escapes = cardKids.filter(k => k.rect.l < cr.l - 1 || k.rect.r > cr.r + 1
      || k.rect.t < cr.t - 1 || k.rect.b > cr.b + 1).map(k => k.cls);
    // Строка со значками не должна вылезать за свою колонку и наезжать на
    // правую колонку с цифрами: 44 px кнопки расширяют строку, а не карточку.
    const mini = card.querySelector('.truck-mini-row');
    const info = card.querySelector('.truck-info');
    const mr = mini ? rect(mini) : null;
    const inf = info ? rect(info) : null;
    out.push({
      id: card.dataset.truckId,
      card: {w:Math.round(cr.w), h:Math.round(cr.h),
        overflowY: Math.round(card.scrollHeight - card.clientHeight)},
      docTop: Math.round(cr.t + scrollY), docBottom: Math.round(cr.b + scrollY),
      ident: ir ? {w:Math.round(ir.w), h:Math.round(ir.h),
        overflow: Math.round(ident.scrollHeight - ident.clientHeight)} : null,
      miniRow: mr ? {right: Math.round(mr.r * 100) / 100,
        over: Math.round((mr.r - (ir ? ir.r : cr.r)) * 100) / 100,
        intoInfo: inf ? overlap(mr, inf) : null} : null,
      phone: pr ? {w:Math.round(pr.w), h:Math.round(pr.h), hits:area(phone).hits,
        misses:area(phone).misses,
        // Номер в данных есть → зелёная подсветка tp-has-phone. Машина без
        // номера получает ту же кнопку (права позволяют), но без подсветки.
        highlighted: phone.classList.contains('tp-has-phone'),
        bg: getComputedStyle(phone).backgroundColor} : null,
      gear: gr ? {w:Math.round(gr.w), h:Math.round(gr.h), hits:area(gear).hits,
        misses:area(gear).misses} : null,
      gap: (pr && gr) ? Math.round((gr.l - pr.r) * 100) / 100 : null,
      cross: Math.round(cross * 100) / 100, crossPairs, escapes,
      // Число рейсов из правой колонки карточки: подтверждает предел
      // фикстуры 30×20 (у t1 и t2 по 20 рейсов, у остальных 0). Подпись вида
      // «20-й рейсов», поэтому берётся первое число.
      trips: (() => {
        const b = card.querySelector('.info-row.info-trip b');
        const m = b ? /(\\d+)/.exec(String(b.textContent)) : null;
        return m ? Number(m[1]) : null;
      })(),
      hasMiniRow: !!mini,
      classes: card.className
    });
  }
  return {cards: out, scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth, count: cards.length};
}"""

# Замер окна (телефон и настройки). Мертвый CSS отделен от органов управления:
# `.dir-choice` / `.dir-choice-sm` объявлены только правилами — функция
# `choiceButton()` в direction-ui.js ни разу не вызывается, разметки с этими
# классами нет ни в окне шестеренки, ни в окне правки рейса (направление там
# рисуется `.dir-chip`). Поэтому высота этих правил НЕ проверяется как область
# касания: они не орган управления. Вместо этого фиксируется факт отсутствия
# таких элементов в DOM (`deadChoice`), чтобы мёртвое правило нельзя было позже
# выдать за проверенный контрол.
MEASURE_MODAL = """(kind) => {
  const overlay = kind === 'phone'
    ? document.querySelector('.tp-overlay:not(.dir-overlay)')
    : document.querySelector('.dir-overlay');
  if (!overlay) return {missing:true};
  const card = overlay.querySelector('.tp-card');
  const box = card.getBoundingClientRect();
  const heights = sel => [...card.querySelectorAll(sel)]
    .filter(el => el.getClientRects().length)
    .map(el => Math.round(el.getBoundingClientRect().height));
  const rect = el => { const r = el.getBoundingClientRect();
    return {l:r.left, t:r.top, r:r.right, b:r.bottom}; };
  const overlap = (a, b) => {
    const w = Math.min(a.r, b.r) - Math.max(a.l, b.l);
    const h = Math.min(a.b, b.b) - Math.max(a.t, b.t);
    return (w > 0 && h > 0) ? Math.round(w * h * 100) / 100 : 0;
  };
  const chips = [...card.querySelectorAll('.dir-chips')].map(group => {
    const items = [...group.children].map(el => ({cls:el.className, rect:rect(el)}));
    let sum = 0; const pairs = [];
    for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
      const px = overlap(items[i].rect, items[j].rect);
      if (px > 0) { sum += px; pairs.push([items[i].cls, items[j].cls, px]); }
    }
    return {cross: Math.round(sum * 100) / 100, pairs, n: items.length};
  });
  // Проба нужна только для скрытого поля ввода (`.dir-label-input` спрятан до
  // «+ Материал»/«Другой объект»): меряется правило в той же карточке окна.
  const probe = (cls, tag) => {
    const el = document.createElement(tag || 'button');
    if (!tag || tag === 'button') { el.type = 'button'; el.textContent = 'проба'; }
    else { el.type = 'text'; el.value = 'проба'; }
    el.className = cls;
    el.style.visibility = 'hidden';
    card.appendChild(el);
    const h = Math.round(el.getBoundingClientRect().height);
    el.remove();
    return h;
  };
  return {
    cardHeight: Math.round(box.height),
    viewportHeight: window.innerHeight,
    scrolls: card.scrollHeight > card.clientHeight + 1,
    close: heights('.tp-close'),
    actions: heights('.tp-actions > *'),
    chips: heights('.dir-chip'),
    chipGroups: chips,
    // Мёртвый CSS: ожидается 0 элементов. Это утверждение, а не пропуск.
    deadChoice: document.querySelectorAll('.dir-choice, .dir-choice-sm').length,
    dirActions: heights('.dir-actions .btn'),
    inputs: heights('.dir-label-input'),
    hiddenInputs: [...card.querySelectorAll('.dir-label-input')]
      .filter(el => !el.getClientRects().length).length,
    probeInput: kind === 'dir' ? probe('form-control dir-label-input', 'input') : null,
    title: (card.querySelector('.tp-title') || {}).textContent || ''
  };
}"""

# Замер настоящего окна «Редактировать рейс» (`#editLogModal`). Здесь всё по
# делу: направление рисуется `.dir-chip`, поля материала и объекта —
# `.dir-label-input`. `.dir-choice`/`.dir-choice-sm` в этой разметке нет и быть
# не должно (мёртвый CSS): пробы правила для них нет, вместо неё их отсутствие
# утверждается через `deadChoice`.
MEASURE_EDIT = """() => {
  const modal = document.getElementById('editLogModal');
  if (!modal || !modal.classList.contains('open')) return {missing:true};
  const card = modal.querySelector('.modal-content');
  if (!card) return {missing:true};
  const body = card.querySelector('.modal-body');
  const heights = sel => [...card.querySelectorAll(sel)]
    .filter(el => el.getClientRects().length)
    .map(el => Math.round(el.getBoundingClientRect().height));
  return {
    cardHeight: Math.round(card.getBoundingClientRect().height),
    viewportHeight: window.innerHeight,
    bodyClient: body ? Math.round(body.clientHeight) : 0,
    bodyScroll: body ? Math.round(body.scrollHeight) : 0,
    bodyScrollTop: body ? Math.round(body.scrollTop) : 0,
    chips: heights('.dir-chip'),
    inputs: heights('.dir-label-input'),
    // Крестик этого окна — общий `.modal-head-row .btn-del`, он же у всех
    // окон приложения. Меряется и печатается как наблюдение: правка общего
    // класса выходит за объём п.21 (карточка, телефон, настройки).
    close: heights('.modal-head-row .btn-del'),
    actions: heights('.btn'),
    destMode: (card.querySelector('[data-edit-dest].active') || {}).textContent || null,
    materialVisible: !!(card.querySelector('#editLogMaterial') &&
      card.querySelector('#editLogMaterial').getClientRects().length),
    // Сколько полей материала в окне всего и сколько из них видно. Всего —
    // 1 или 2 в зависимости от реализации (на чистом открытии текущего кода 2:
    // pre-existing дубль id, см. константу); видно всегда одно. Второе число —
    // то, чем человек реально пользуется, первое — диагностический снимок
    // текущего открытия, а не защита от накопления дублей (накопление снимает
    // RESET_EDIT, а сам повторный-open дефект тестом не покрыт).
    materials: card.querySelectorAll('#editLogMaterial').length,
    materialsVisible: [...card.querySelectorAll('#editLogMaterial')]
      .filter(el => el.getClientRects().length).length,
    groups: document.querySelectorAll('#editLogDirectionGroup').length,
    objectVisible: !!(card.querySelector('#editLogDestinationLabel') &&
      card.querySelector('#editLogDestinationLabel').getClientRects().length),
    objectValue: (card.querySelector('#editLogDestinationLabel') || {}).value || '',
    // Мёртвый CSS: в настоящей форме таких элементов быть не должно.
    deadChoice: document.querySelectorAll('.dir-choice, .dir-choice-sm').length
  };
}"""

# Состояние поля «Другой объект» внутри прокручиваемого `.modal-body`. Замер
# только читает геометрию и `scrollTop`: прокрутку делает сам диалог при
# раскрытии поля (разрешено владельцем), а тест проверяет результат сразу, без
# колеса мыши и без `scrollIntoView` со своей стороны. Рост окна не
# ограничивается числом: пишутся фактические scrollHeight/clientHeight.
EDIT_OBJECT_STATE = """() => {
  const card = document.querySelector('#editLogModal .modal-content');
  if (!card) return {missing:true};
  const body = card.querySelector('.modal-body');
  const el = card.querySelector('#editLogDestinationLabel');
  if (!body || !el) return {missing:true};
  const br = body.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  return {
    scrollTop: Math.round(body.scrollTop),
    scrollMax: Math.round(body.scrollHeight - body.clientHeight),
    bodyClient: Math.round(body.clientHeight),
    bodyScroll: Math.round(body.scrollHeight),
    fullyVisible: r.top >= br.top - 1 && r.bottom <= br.bottom + 1,
    visibleHeight: Math.max(0, Math.round(Math.min(r.bottom, br.bottom)
      - Math.max(r.top, br.top))),
    fieldHeight: Math.round(r.height),
    fieldTop: Math.round(r.top), fieldBottom: Math.round(r.bottom),
    bodyTop: Math.round(br.top), bodyBottom: Math.round(br.bottom),
    bodyX: Math.round(br.left + br.width / 2),
    bodyY: Math.round(br.top + br.height / 2)
  };
}"""

# Чистое состояние перед каждым геометрическим сценарием. Повторное открытие
# без такого reset может оставить старое видимое поле материала и scrollTop;
# тест жизненного цикла должен проверять этот сценарий отдельно. Здесь окно
# закрывается, внедрённая группа удаляется целиком и прокрутка обнуляется, чтобы
# размеры и автопрокрутка не зависели от предыдущего геометрического замера.
RESET_EDIT = """() => {
  try { if (typeof closeEditLogModal === 'function') closeEditLogModal(); } catch (e) {}
  const modal = document.getElementById('editLogModal');
  if (modal) modal.classList.remove('open');
  document.querySelectorAll('#editLogDirectionGroup').forEach(el => el.remove());
  const body = document.querySelector('#editLogModal .modal-content .modal-body');
  if (body) body.scrollTop = 0;
  return {
    groups: document.querySelectorAll('#editLogDirectionGroup').length,
    materials: document.querySelectorAll('#editLogMaterial').length,
    open: !!(modal && modal.classList.contains('open')),
    bodyScrollTop: body ? Math.round(body.scrollTop) : null
  };
}"""


# Аудит 106, №41: страница с общими правилами материала. Помощник лежит в
# tests/global — этот каталог уже входит в фильтр paths приёмки, поэтому
# одиночная правка помощника запускает те же девять сценариев. При запуске
# скриптом каталог уже первый в sys.path, но importlib по пути его не
# добавляет, поэтому каталог сценария добавляется явно.
sys.path.insert(0, str(Path(__file__).resolve().parent))
import material_rules_page as rules_page  # noqa: E402
import style_module_sources  # noqa: E402


def build_id():
    return json.loads((APP / "build-manifest.json").read_text())["version"]


def source_page():
    """Страница канала с модулем direction-ui из исходника и стилями style-04.

    Подмена живёт только в ответе локального http-сервера: сборка не
    выполняется, файлы не пишутся.

    Стили: если первый блок `<style>` страницы побайтно совпадает с
    `styles/style-04.css`, заменяется ровно его содержимое — тот же блок, то же
    место, тот же каскад. Иначе (страница разошлась с исходником) копия
    вставляется отдельным блоком сразу после первого блока. В конец `<head>` не
    вставляем: тогда копия перебила бы по порядку более поздние правила (цвет
    номера версии), и проверка показала бы не тот экран, что у владельца.
    """
    html = (ROOT / "index-working-test.html").read_text()
    html, rules_mode = rules_page.ensure(html, SOURCE, ROOT)
    tag = re.search(
        r'<script[^>]*src="\./working-test/build/[0-9a-f]+/direction-ui\.js"[^>]*></script>',
        html)
    if not tag:
        raise SystemExit("в index-working-test.html не найден тег модуля direction-ui")
    body = (SOURCE / DIRECTION_MODULE).read_text()
    if "</script" in body:
        raise SystemExit("в исходнике direction-ui есть '</script' — inline-подмена невозможна")
    html = html.replace(tag.group(0), "<script>\n" + body + "\n</script>")

    # Аудит 106, №43: style-04 — модуль из базы и файлов владельцев; стенд
    # берёт весь модуль, иначе правила владельцев не попадут на страницу.
    css = style_module_sources.read_text(SOURCE)
    if "</style" in css:
        raise SystemExit("в исходнике style-04.css есть '</style' — inline-подмена невозможна")
    first = html.find("<style")
    close = html.find("</style>", first)
    if first < 0 or close < 0:
        raise SystemExit("в index-working-test.html нет первого блока стилей")
    inner = html[html.find(">", first) + 1:close]
    if inner.strip() == css.strip():
        mode = "содержимое"
        html = html[:html.find(">", first) + 1] + "\n" + css + "\n" + html[close:]
    else:
        mode = "после первого блока"
        html = (html[:close + len("</style>")] + '\n  <style id="source-style-04">\n'
                + css + "\n  </style>" + html[close + len("</style>"):])
    print("РЕЖИМ: исходники direction-ui + style-04, стили подставлены: %s (сборка %s)"
          % (mode, build_id()))
    print("ПРАВИЛА МАТЕРИАЛА: %s, %s"
          % (rules_mode, rules_page.verify(html, "line-touch-targets")))
    return html, mode


def make_handler(page_override=None):
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

        def do_GET(self):
            path, _, query = self.path.partition("?")
            if (page_override is not None and path == PAGE_PATH and "src=1" in query):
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
                        help="подставить direction-ui и style-04 из исходников (по умолчанию)")
    parser.add_argument("--built", action="store_true",
                        help="собранная страница как есть (на текущем коммите ожидаемо красная)")
    parser.add_argument("--headed", action="store_true",
                        help="показать окно браузера (по умолчанию локально, не в CI)")
    parser.add_argument("--headless", action="store_true", help="без окна (по умолчанию в CI)")
    parser.add_argument("--chromium", default=None,
                        help="путь к исполняемому файлу Chromium (по умолчанию — из Playwright)")
    parser.add_argument("--shots", default=None,
                        help="каталог для снимков 393×852 (карточки, окна)")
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
        print("РЕЖИМ: собранная страница как есть (сборка", build_id() + ")")

    shots = Path(args.shots) if args.shots else None
    if shots:
        shots.mkdir(parents=True, exist_ok=True)

    page_override, style_mode = source_page() if use_source else (None, None)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(page_override))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = "http://127.0.0.1:%d" % server.server_port
    # `?src=1` — страница с подменой, без него — собранная как есть. Так тест
    # меряет базовую страницу (цвет номера версии) и страницу исходников в
    # одном прогоне, на одном сервере и в одном браузере.
    page_url = base_url + PAGE_PATH + ("?src=1" if use_source else "")

    failures = []
    results = {}
    external = []

    def check(name, ok, message):
        if not ok:
            failures.append(name + ": " + message)

    def check_target(name, who, box):
        check(name, box["w"] >= MIN_TARGET and box["h"] >= MIN_TARGET,
              "%s %d×%d меньше %d×%d" % (who, box["w"], box["h"], MIN_TARGET, MIN_TARGET))
        check(name, box["hits"] == 9,
              "%s: эффективная площадь %d из 9 точек (сосед перекрывает край): %r"
              % (who, box["hits"], box["misses"][:3]))

    def check_heights(name, label, heights, probe):
        """Видимые органы — как есть; если в этом состоянии их нет, меряется
        правило пробой того же класса в той же карточке окна."""
        if heights:
            check(name, min(heights) >= MIN_TARGET,
                  "%s ниже %d px: %r" % (label, MIN_TARGET, heights))
        else:
            check(name, probe is not None and probe >= MIN_TARGET,
                  "%s: ни одного видимого элемента и проба правила ниже %d px: %r"
                  % (label, MIN_TARGET, probe))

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

                # Базовая страница (собранная как есть) нужна только для одного:
                # сравнить цвет номера версии до и после подмены стилей. Копия
                # style-04 не должна менять каскад.
                baseline = {}
                if use_source:
                    probe_page = context.new_page()
                    probe_page.goto(base_url + PAGE_PATH, wait_until="domcontentloaded")
                    probe_page.wait_for_timeout(1200)
                    baseline = probe_page.evaluate("""() => {
                      const hdr = document.getElementById('hdrVersionLabel');
                      const auth = document.getElementById('authVersionText');
                      return {hdr: hdr ? getComputedStyle(hdr).color : null,
                              auth: auth ? getComputedStyle(auth).color : null};
                    }""")
                    probe_page.close()

                page = context.new_page()
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.goto(page_url, wait_until="domcontentloaded")
                page.wait_for_timeout(2500)
                page.evaluate(FIX)
                page.wait_for_timeout(600)
                external_boot = list(external)
                del external[:]

                # Подмена стилей не должна ни переставить блок, ни изменить
                # каскад: тот же первый блок, @import на месте, цвет версии тот
                # же, что у собранной страницы.
                if use_source:
                    order = page.evaluate("""() => {
                      const styles = [...document.head.querySelectorAll('style')];
                      const first = styles[0];
                      const hdr = document.getElementById('hdrVersionLabel');
                      const auth = document.getElementById('authVersionText');
                      return {blocks: styles.length,
                        firstId: first ? first.id : null,
                        hasImport: !!first && first.textContent.includes('@import'),
                        hasPhone: !!first && first.textContent.includes('.truck-phone-btn'),
                        separate: !!document.getElementById('source-style-04'),
                        hdr: hdr ? getComputedStyle(hdr).color : null,
                        auth: auth ? getComputedStyle(auth).color : null};
                    }""")
                    results["styles"] = dict(order, mode=style_mode, baseline=baseline)
                    check("стили", order["hasImport"] and order["hasPhone"],
                          "первый блок стилей не содержит style-04 (@import=%r, .truck-phone-btn=%r)"
                          % (order["hasImport"], order["hasPhone"]))
                    check("стили", order["separate"] == (style_mode != "содержимое"),
                          "способ подстановки стилей не совпал с заявленным: %r" % (style_mode,))
                    check("стили", order["hdr"] == baseline.get("hdr"),
                          "цвет номера версии в шапке изменился: %r вместо %r"
                          % (order["hdr"], baseline.get("hdr")))
                    check("стили", order["auth"] == baseline.get("auth"),
                          "цвет номера версии на входе изменился: %r вместо %r"
                          % (order["auth"], baseline.get("auth")))

                def settle():
                    page.evaluate("""async () => {
                      const t0 = Date.now();
                      while (window.__lineAnimating && Date.now() - t0 < 9000) {
                        await new Promise(r => setTimeout(r, 50));
                      }
                      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                    }""")

                # ===== S1/S2/S5/S7: ширины 320/360/393/430, 30 машин =====
                per_width = {}
                for width in WIDTHS:
                    page.set_viewport_size({"width": width, "height": 852})
                    page.wait_for_timeout(120)
                    settle()
                    data = page.evaluate(MEASURE_CARDS)
                    per_width[width] = data
                    results["width_%d" % width] = {
                        "cards": len(data["cards"]),
                        "scrollWidth": data["scrollWidth"], "innerWidth": data["innerWidth"],
                        "phone": [c["phone"] for c in data["cards"] if c["phone"]][:2],
                        "gear": [c["gear"] for c in data["cards"] if c["gear"]][:2],
                        "gap": [c["gap"] for c in data["cards"] if c["gap"] is not None][:2],
                        "card": [c["card"] for c in data["cards"]][:2],
                        "cross": sum(c["cross"] for c in data["cards"]),
                        "escapes": [c["escapes"] for c in data["cards"] if c["escapes"]][:3],
                        "identOverflow": max([c["ident"]["overflow"] for c in data["cards"]
                                              if c["ident"]] or [0]),
                        "cardOverflow": max([c["card"]["overflowY"] for c in data["cards"]] or [0]),
                        "minCardHeight": min([c["card"]["h"] for c in data["cards"]] or [0]),
                    }
                    name = "S1/%d" % width
                    check(name, len(data["cards"]) == TRUCKS,
                          "на линии %d карточек вместо %d (ошибка фикстуры)"
                          % (len(data["cards"]), TRUCKS))
                    phones = [c for c in data["cards"] if c["phone"]]
                    gears = [c for c in data["cards"] if c["gear"]]
                    # Кнопка трубки есть у всех: её показывает право
                    # view_truck_phone, а не наличие номера. Номер в данных
                    # включает только зелёную подсветку tp-has-phone, поэтому
                    # у t5 (номера нет) кнопка есть, подсветки нет.
                    check(name, len(phones) == TRUCKS,
                          "трубок %d вместо %d (право view_truck_phone включено)"
                          % (len(phones), TRUCKS))
                    lit = [c["id"] for c in phones if c["phone"]["highlighted"]]
                    check(name, len(lit) == TRUCKS - 1,
                          "подсвечено %d трубок вместо %d (номер есть у всех, кроме t5)"
                          % (len(lit), TRUCKS - 1))
                    t5 = [c for c in phones if c["id"] == "t5"]
                    check(name, t5 and not t5[0]["phone"]["highlighted"],
                          "у t5 (номера нет) трубка подсвечена как «номер есть»")
                    check(name, t5 and t5[0]["phone"]["bg"] != "rgba(34, 197, 94, 0.16)",
                          "у t5 (номера нет) зелёный фон трубки: %r"
                          % (t5[0]["phone"]["bg"] if t5 else None))
                    check(name, len(gears) == TRUCKS,
                          "шестерёнок %d вместо %d (ошибка фикстуры/прав)"
                          % (len(gears), TRUCKS))
                    # Предел фикстуры 30×20: у t1 и t2 по 20 рейсов, у t3 рейсов
                    # нет вовсе — правой колонке нечего показывать, строки нет.
                    for tid, want in (("t1", TRIPS), ("t2", TRIPS), ("t3", None)):
                        card = next((c for c in data["cards"] if c["id"] == tid), None)
                        got = card["trips"] if card else None
                        check(name, card is not None and got == want,
                              "%s: рейсов %r вместо %r (ошибка фикстуры)"
                              % (tid, got, want))
                    for c in phones:
                        check_target(name, "%s трубка" % c["id"], c["phone"])
                    for c in gears:
                        check_target(name, "%s шестерёнка" % c["id"], c["gear"])
                    for c in data["cards"]:
                        # В S1 права полные: и трубка, и шестерёнка есть у всех.
                        check(name, c["gap"] is not None,
                              "%s: трубка и шестерёнка не в одной строке (ошибка фикстуры)"
                              % c["id"])
                        if c["gap"] is None:
                            continue
                        check(name, c["gap"] >= MIN_GAP,
                              "%s: зазор между кнопками %r px (нужно ≥%d)"
                              % (c["id"], c["gap"], MIN_GAP))
                    # S2: перекрытия, обрезка, высота карточки
                    name2 = "S2/%d" % width
                    for c in data["cards"]:
                        check(name2, c["cross"] == 0,
                              "%s: дети .truck-identity пересекаются на %r px²: %r"
                              % (c["id"], c["cross"], c["crossPairs"][:3]))
                        check(name2, c["ident"] and c["ident"]["overflow"] == 0,
                              "%s: .truck-identity обрезан на %r px"
                              % (c["id"], c["ident"]["overflow"] if c["ident"] else None))
                        check(name2, c["card"]["overflowY"] <= 1,
                              "%s: карточка обрезана на %r px" % (c["id"], c["card"]["overflowY"]))
                        check(name2, not c["escapes"],
                              "%s: дети выходят за карточку: %r" % (c["id"], c["escapes"]))
                        check(name2, c["card"]["h"] >= MIN_CARD,
                              "%s: высота карточки %d px (минимум %d не уменьшен)"
                              % (c["id"], c["card"]["h"], MIN_CARD))
                        # Строка со значками остаётся в своей колонке и не
                        # наезжает на цифры справа.
                        if c["miniRow"]:
                            check(name2, c["miniRow"]["over"] <= 1,
                                  "%s: строка значков выходит за .truck-identity на %r px"
                                  % (c["id"], c["miniRow"]["over"]))
                            check(name2, not c["miniRow"]["intoInfo"],
                                  "%s: строка значков наезжает на .truck-info на %r px²"
                                  % (c["id"], c["miniRow"]["intoInfo"]))
                    # S5: нет горизонтальной прокрутки и карточки не наезжают
                    name5 = "S5/%d" % width
                    check(name5, data["scrollWidth"] <= data["innerWidth"],
                          "горизонтальная прокрутка: %d > %d"
                          % (data["scrollWidth"], data["innerWidth"]))
                    ordered = sorted(data["cards"], key=lambda c: c["docTop"])
                    for prev, nxt in zip(ordered, ordered[1:]):
                        check(name5, prev["docBottom"] <= nxt["docTop"] + 0.5,
                              "%s и %s наезжают: %r > %r"
                              % (prev["id"], nxt["id"], prev["docBottom"], nxt["docTop"]))
                    # S7: состояния «Больше не приедет» и «ТТН забрал»
                    name7 = "S7/%d" % width
                    special = {c["id"]: c for c in data["cards"] if c["id"] in ("t3", "t4")}
                    for tid, want in (("t3", "faded"), ("t4", "faded")):
                        c = special.get(tid)
                        check(name7, c is not None, "%s: карточки нет" % tid)
                        if not c:
                            continue
                        check(name7, want in c["classes"],
                              "%s: карточка без состояния %r: %r" % (tid, want, c["classes"]))
                        check(name7, c["card"]["h"] >= MIN_CARD and c["card"]["overflowY"] <= 1,
                              "%s: 44 px строка не помещается: высота %r, обрезано %r"
                              % (tid, c["card"]["h"], c["card"]["overflowY"]))
                        check(name7, c["gap"] is not None and c["gap"] >= MIN_GAP,
                              "%s: зазор между кнопками %r" % (tid, c["gap"]))

                # ===== Снимки для владельца =====
                if shots:
                    page.set_viewport_size({"width": 393, "height": 852})
                    page.wait_for_timeout(150)
                    settle()
                    page.evaluate("""() => {
                      document.querySelector('.truck-card[data-truck-id="t1"]')
                        .scrollIntoView({block:'start'});
                    }""")
                    page.wait_for_timeout(200)
                    page.screenshot(path=str(shots / "line-touch-card-393.png"))
                    page.evaluate("""() => {
                      document.querySelector('.truck-card[data-truck-id="t3"]')
                        .scrollIntoView({block:'center'});
                    }""")
                    page.wait_for_timeout(200)
                    page.screenshot(path=str(shots / "line-touch-card-noreturn-393.png"))

                # ===== S3: окно телефона =====
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(120)
                settle()
                page.locator('.truck-card[data-truck-id="t1"] .truck-phone-btn').click()
                page.wait_for_timeout(350)
                phone_view = page.evaluate(MEASURE_MODAL, "phone")
                results["S3"] = phone_view
                check("S3", not phone_view.get("missing"), "окно телефона не открылось")
                if not phone_view.get("missing"):
                    check("S3", phone_view["title"] == "Телефон водителя",
                          "заголовок окна телефона: %r" % (phone_view["title"],))
                    check("S3", phone_view["close"] and phone_view["close"][0] >= MIN_TARGET,
                          "крестик окна телефона ниже %d px: %r"
                          % (MIN_TARGET, phone_view["close"]))
                    check("S3", len(phone_view["actions"]) >= 2,
                          "в окне телефона меньше двух кнопок действий: %r"
                          % (phone_view["actions"],))
                    check("S3", phone_view["actions"] and min(phone_view["actions"]) >= MIN_TARGET,
                          "кнопка окна телефона ниже %d px: %r"
                          % (MIN_TARGET, phone_view["actions"]))
                    check("S3", phone_view["cardHeight"] <= phone_view["viewportHeight"] - 16,
                          "окно телефона выше экрана: %r при %r"
                          % (phone_view["cardHeight"], phone_view["viewportHeight"]))
                if shots:
                    page.screenshot(path=str(shots / "line-touch-phone-modal-393.png"))
                page.locator('.tp-overlay:not(.dir-overlay) .tp-close').click()
                page.wait_for_timeout(200)
                check("S3", not page.evaluate(
                    "() => !!document.querySelector('.tp-overlay:not(.dir-overlay)')"),
                    "окно телефона не закрылось")

                # ===== S4: окно настроек (393 и 360) =====
                for width in (393, 360):
                    page.set_viewport_size({"width": width, "height": 852})
                    page.wait_for_timeout(120)
                    settle()
                    page.locator('.truck-card[data-truck-id="t1"] .truck-gear-btn').click()
                    page.wait_for_timeout(350)
                    view = page.evaluate(MEASURE_MODAL, "dir")
                    results["S4/%d" % width] = view
                    name = "S4/%d" % width
                    check(name, not view.get("missing"), "окно настроек не открылось")
                    if view.get("missing"):
                        continue
                    check(name, view["close"] and view["close"][0] >= MIN_TARGET,
                          "крестик окна настроек ниже %d px: %r" % (MIN_TARGET, view["close"]))
                    check(name, view["chips"] and min(view["chips"]) >= MIN_TARGET,
                          "чип материала ниже %d px: %r" % (MIN_TARGET, view["chips"]))
                    check(name, view["dirActions"] and min(view["dirActions"]) >= MIN_TARGET,
                          "кнопка окна настроек ниже %d px: %r" % (MIN_TARGET, view["dirActions"]))
                    # `.dir-choice`/`.dir-choice-sm` — мёртвый CSS, не орган
                    # управления: высота правила не проверяется, но факт
                    # отсутствия таких элементов в DOM утверждается явно.
                    check(name, view["deadChoice"] == 0,
                          "в окне появились элементы мёртвого CSS .dir-choice*: %r"
                          % (view["deadChoice"],))
                    # `.dir-label-input` скрыт до «+ Материал»/«Другой объект»:
                    # видимые меряются как есть, скрытые — пробой того же правила
                    # в той же карточке окна, ниже проверяется и раскрытие.
                    check_heights(name, "поле ввода настроек", view["inputs"],
                                  view["probeInput"])
                    check(name, view["hiddenInputs"] >= 1,
                          "в обычном состоянии нет скрытых полей ввода — "
                          "проверка раскрытия недостоверна: %r" % (view["hiddenInputs"],))
                    check(name, view["probeInput"] is not None
                          and view["probeInput"] >= MIN_TARGET,
                          "правило .dir-label-input ниже %d px: %r"
                          % (MIN_TARGET, view["probeInput"]))
                    for i, group in enumerate(view["chipGroups"]):
                        check(name, group["cross"] == 0,
                              "чипы группы %d пересекаются на %r px²: %r"
                              % (i, group["cross"], group["pairs"][:3]))
                    check(name, not view["scrolls"],
                          "окно настроек прокручивается в обычном состоянии")
                    check(name, view["cardHeight"] <= view["viewportHeight"] - 16,
                          "окно настроек выше экрана: %r при %r"
                          % (view["cardHeight"], view["viewportHeight"]))
                    if width == 393 and shots:
                        page.screenshot(path=str(shots / "line-touch-settings-modal-393.png"))
                    # Развёрнутое состояние: «+ Материал» и «Другой объект»
                    page.locator('.dir-overlay [data-dir="add-material"]').click()
                    page.wait_for_timeout(150)
                    page.locator('.dir-overlay [data-dir-mode="object"]').click()
                    page.wait_for_timeout(200)
                    full = page.evaluate(MEASURE_MODAL, "dir")
                    results["S4full/%d" % width] = full
                    check(name, full["cardHeight"] <= full["viewportHeight"] - 16,
                          "развёрнутое окно настроек выше экрана: %r при %r"
                          % (full["cardHeight"], full["viewportHeight"]))
                    check(name, full["inputs"] and min(full["inputs"]) >= MIN_TARGET,
                          "поле ввода в развёрнутом окне ниже %d px: %r"
                          % (MIN_TARGET, full["inputs"]))
                    if width == 393 and shots:
                        page.screenshot(path=str(shots / "line-touch-settings-full-393.png"))
                    page.locator('.dir-overlay [data-dir="cancel"]').click()
                    page.wait_for_timeout(200)
                    check(name, not page.evaluate("() => !!document.querySelector('.dir-overlay')"),
                          "окно настроек не закрылось")

                # ===== S9: настоящее окно «Редактировать рейс» =====
                # Не синтетическая проба, а реальная форма: `openEditLog()`
                # штатно открывает `#editLogModal`, направление рисуется
                # `.dir-chip`, поля — `.dir-label-input`.
                #
                # Проверяется поведение раскрытия «Другой объект» на нескольких
                # высотах экрана: поле должно оказаться целиком в видимой части
                # прокручиваемого `.modal-body` сразу после выбора, без ручной
                # прокрутки. На BASE дефект проявлялся на части размеров: поле
                # 393×740 видно целиком, при 393×640 — 0 из 36 px, при
                # 360×700 — 0 из 36 px, при 360×600 — 6 из 36 px. Рост окна не
                # ограничивается числом: пишем фактические
                # scrollHeight/clientHeight/scrollTop.
                edit_cases = ((393, 852), (393, 740), (393, 640),
                              (360, 852), (360, 700), (360, 600))
                for width, height in edit_cases:
                    page.set_viewport_size({"width": width, "height": height})
                    page.wait_for_timeout(140)
                    settle()
                    # Чистое окно: закрыть, убрать внедрённую группу, обнулить
                    # прокрутку тела. Без этого следующий вьюпорт наследовал
                    # раскрытое поле и scrollTop предыдущего (см. RESET_EDIT).
                    fresh = page.evaluate(RESET_EDIT)
                    key = "%dx%d" % (width, height)
                    name = "S9/%s" % key
                    results["S9fresh/%s" % key] = fresh
                    check(name, not fresh["open"], "окно правки рейса не закрылось перед сценарием")
                    check(name, fresh["groups"] == 0,
                          "перед сценарием осталась внедрённая группа: %r" % (fresh["groups"],))
                    check(name, fresh["materials"] == 0,
                          "перед сценарием остались поля материала: %r" % (fresh["materials"],))
                    check(name, fresh["bodyScrollTop"] in (0, None),
                          "перед сценарием тело окна не в начале: scrollTop %r"
                          % (fresh["bodyScrollTop"],))
                    opened = page.evaluate(
                        "() => { if (typeof openEditLog !== 'function') return false;"
                        " openEditLog('l1_0'); return true; }")
                    page.wait_for_timeout(350)
                    edit = page.evaluate(MEASURE_EDIT)
                    results["S9/%s" % key] = edit
                    check(name, opened, "openEditLog() недоступна — форма не открыта")
                    check(name, not edit.get("missing"), "окно правки рейса не открылось")
                    if edit.get("missing"):
                        continue
                    # Геометрический сценарий начинает с чистого окна. Число
                    # полей на этом открытии — диагностический снимок текущего
                    # кода (1 или 2), а не защита от повторного-open дефекта.
                    # Требуется: оно не «плавает» между открытиями и после
                    # раскрытия остаётся тем же; видимое поле материала одно.
                    check(name, edit["groups"] == 1,
                          "групп направления %r вместо 1" % (edit["groups"],))
                    check(name, edit["materials"] in (1, EDIT_MATERIAL_FRESH),
                          "неожиданное число полей материала %r (ожидалось 1 или текущие %r)"
                          % (edit["materials"], EDIT_MATERIAL_FRESH))
                    first_materials = results.get("S9first/materials")
                    if first_materials is None:
                        results["S9first/materials"] = edit["materials"]
                    else:
                        check(name, edit["materials"] == first_materials,
                              "полей материала %r, а на первом чистом открытии было %r "
                              "(число нестабильно)"
                              % (edit["materials"], first_materials))
                    check(name, edit["materialsVisible"] == 0,
                          "поле материала показано до «+ Материал»: видно %r"
                          % (edit["materialsVisible"],))
                    check(name, edit["chips"] and min(edit["chips"]) >= MIN_TARGET,
                          "чип направления в окне правки ниже %d px: %r"
                          % (MIN_TARGET, edit["chips"]))
                    check(name, edit["deadChoice"] == 0,
                          "в окне правки появились элементы мёртвого CSS "
                          ".dir-choice*: %r" % (edit["deadChoice"],))
                    check(name, edit["cardHeight"] <= edit["viewportHeight"] - 16,
                          "окно правки рейса выше экрана: %r при %r"
                          % (edit["cardHeight"], edit["viewportHeight"]))
                    # Состояние ДО выбора «Другой объект»: поле скрыто, значит
                    # прокрутка ещё ничего не подкручивала — и, главное, она не
                    # унаследована от предыдущего вьюпорта.
                    before = page.evaluate(EDIT_OBJECT_STATE)
                    results["S9before/%s" % key] = before
                    check(name, before["scrollTop"] == 0,
                          "окно правки открылось не с начала: scrollTop %r из %r"
                          % (before["scrollTop"], before["scrollMax"]))
                    page.locator('#editLogModal [data-edit="add-material"]').click()
                    page.wait_for_timeout(150)
                    page.locator('#editLogModal [data-edit-dest="object"]').click()
                    page.wait_for_timeout(250)
                    # Сразу после выбора, без всякой ручной прокрутки.
                    state = page.evaluate(EDIT_OBJECT_STATE)
                    results["S9after/%s" % key] = state
                    check(name, not state.get("missing"),
                          "поле «Другой объект» не найдено после раскрытия")
                    if state.get("missing"):
                        continue
                    edit_open = page.evaluate(MEASURE_EDIT)
                    results["S9open/%s" % key] = edit_open
                    check(name, edit_open["materialVisible"],
                          "«+ Материал» не раскрыл поле материала")
                    check(name, edit_open["objectVisible"],
                          "«Другой объект» не раскрыл поле названия объекта")
                    check(name, edit_open["inputs"] and min(edit_open["inputs"]) >= MIN_TARGET,
                          "поле ввода окна правки ниже %d px: %r"
                          % (MIN_TARGET, edit_open["inputs"]))
                    # Ожидаемое число полей в раскрытом окне: материал и объект —
                    # ровно два видимых `.dir-label-input`, живое поле материала
                    # одно, а всего полей материала столько же, сколько было на
                    # этом открытии (абсолют 2 не закрепляем: принимается 1 или 2).
                    check(name, len(edit_open["inputs"]) == 2,
                          "видимых полей ввода %r вместо 2: %r"
                          % (len(edit_open["inputs"]), edit_open["inputs"]))
                    check(name, edit_open["materialsVisible"] == 1,
                          "видимых полей материала %r вместо 1"
                          % (edit_open["materialsVisible"],))
                    check(name, edit_open["materials"] == edit["materials"],
                          "полей материала после раскрытия %r, на этом открытии было %r"
                          % (edit_open["materials"], edit["materials"]))
                    check(name, state["fullyVisible"],
                          "после выбора «Другой объект» поле не видно целиком без "
                          "ручной прокрутки: поле %r..%r, окно %r..%r, видно %r из "
                          "%r px, scrollTop %r из %r"
                          % (state["fieldTop"], state["fieldBottom"],
                             state["bodyTop"], state["bodyBottom"],
                             state["visibleHeight"], state["fieldHeight"],
                             state["scrollTop"], state["scrollMax"]))
                    # Прокрутка только вниз и только настолько, насколько нужно:
                    # минимальный сдвиг, а не прыжок в центр и не в начало.
                    needed = max(0, state["scrollMax"] - state["scrollTop"])
                    check(name, state["scrollTop"] >= (before.get("scrollTop") or 0),
                          "поле «Другой объект» подкрутило окно вверх: было %r, стало %r"
                          % (before.get("scrollTop"), state["scrollTop"]))
                    check(name, state["scrollTop"] <= state["scrollMax"],
                          "прокрутка вышла за предел окна: %r из %r"
                          % (state["scrollTop"], state["scrollMax"]))
                    if before.get("fullyVisible"):
                        # Поле уже было видно (высокий экран) — окно не дёргается.
                        check(name, state["scrollTop"] == before.get("scrollTop"),
                              "окно прокрутилось, хотя поле и так было видно: %r → %r"
                              % (before.get("scrollTop"), state["scrollTop"]))
                    # Ввод — как у человека: щелчок по полю и набор с клавиатуры.
                    page.click("#editLogDestinationLabel")
                    page.keyboard.type("Новгородский пр.")
                    page.wait_for_timeout(150)
                    typed = page.evaluate(
                        "() => ({value: document.getElementById('editLogDestinationLabel').value,"
                        " focused: document.activeElement && document.activeElement.id})")
                    check(name, typed["value"] == "Новгородский пр.",
                          "поле «Другой объект» не приняло ввод: %r" % (typed,))
                    check(name, typed["focused"] == "editLogDestinationLabel",
                          "после щелчка по полю «Другой объект» фокус ушёл: %r" % (typed,))
                    if width == 393 and height == 640 and shots:
                        page.screenshot(path=str(shots / "line-touch-edit-log-393x640.png"))
                    if width == 393 and height == 852 and shots:
                        page.screenshot(path=str(shots / "line-touch-edit-log-393.png"))
                    page.evaluate("() => closeEditLogModal()")
                    page.wait_for_timeout(200)
                    check(name, not page.evaluate(
                        "() => document.getElementById('editLogModal').classList.contains('open')"),
                        "окно правки рейса не закрылось")
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(120)

                # ===== S6: матрица прав =====
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(120)

                def perm_case(name, allowed):
                    page.evaluate("""async (allowed) => {
                      window.__allowed = new Set(allowed);
                      const list = document.getElementById('trucksLineList');
                      list.innerHTML = '';
                      window.renderLine();
                      const t0 = Date.now();
                      while (window.__lineAnimating && Date.now() - t0 < 9000) {
                        await new Promise(r => setTimeout(r, 50));
                      }
                      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                    }""", allowed)
                    return page.evaluate(MEASURE_CARDS)

                all_perms = ["edit_logs", "view_truck_phone", "call_truck_phone",
                             "add_truck_phone", "action_arrive", "action_load",
                             "action_ttn", "action_no_return", "view_card_stats"]
                no_edit = [p for p in all_perms if p != "edit_logs"]
                no_phone = [p for p in all_perms if p != "view_truck_phone"]
                neither = [p for p in no_edit if p != "view_truck_phone"]

                for label, allowed, want_gear, want_phone in (
                        ("без edit_logs", no_edit, False, True),
                        ("без view_truck_phone", no_phone, True, False),
                        ("без обоих", neither, False, False)):
                    data = perm_case(label, allowed)
                    results["S6/%s" % label] = {
                        "cards": len(data["cards"]),
                        "gears": sum(1 for c in data["cards"] if c["gear"]),
                        "phones": sum(1 for c in data["cards"] if c["phone"]),
                        "miniRows": sum(1 for c in data["cards"] if c["hasMiniRow"]),
                        "cross": sum(c["cross"] for c in data["cards"]),
                        "minCardHeight": min([c["card"]["h"] for c in data["cards"]] or [0]),
                        "escapes": [c["escapes"] for c in data["cards"] if c["escapes"]][:3],
                    }
                    name = "S6/%s" % label
                    gears = sum(1 for c in data["cards"] if c["gear"])
                    phones = sum(1 for c in data["cards"] if c["phone"])
                    check(name, len(data["cards"]) == TRUCKS,
                          "карточек %d вместо %d" % (len(data["cards"]), TRUCKS))
                    check(name, gears == (TRUCKS if want_gear else 0),
                          "шестерёнок %d (ожидалось %d)" % (gears, TRUCKS if want_gear else 0))
                    check(name, phones == (TRUCKS if want_phone else 0),
                          "трубок %d (ожидалось %d)"
                          % (phones, TRUCKS if want_phone else 0))
                    if want_phone:
                        lit = sum(1 for c in data["cards"]
                                  if c["phone"] and c["phone"]["highlighted"])
                        check(name, lit == TRUCKS - 1,
                              "подсвечено трубок %d вместо %d (номер есть у всех, кроме t5)"
                              % (lit, TRUCKS - 1))
                    if not want_gear:
                        mini = sum(1 for c in data["cards"] if c["hasMiniRow"])
                        check(name, mini == 0,
                              "осталась пустая строка .truck-mini-row у %d карточек" % mini)
                    for c in data["cards"]:
                        check(name, c["cross"] == 0,
                              "%s: дети .truck-identity пересекаются на %r px²"
                              % (c["id"], c["cross"]))
                        check(name, c["card"]["h"] >= MIN_CARD and c["card"]["overflowY"] <= 1,
                              "%s: карточка сломана: высота %r, обрезано %r"
                              % (c["id"], c["card"]["h"], c["card"]["overflowY"]))
                        check(name, not c["escapes"],
                              "%s: дети выходят за карточку: %r" % (c["id"], c["escapes"]))
                        if c["miniRow"]:
                            check(name, c["miniRow"]["over"] <= 1,
                                  "%s: строка значков выходит за .truck-identity на %r px"
                                  % (c["id"], c["miniRow"]["over"]))
                            check(name, not c["miniRow"]["intoInfo"],
                                  "%s: строка значков наезжает на .truck-info на %r px²"
                                  % (c["id"], c["miniRow"]["intoInfo"]))
                        if c["gear"]:
                            check_target(name, "%s шестерёнка" % c["id"], c["gear"])
                        if c["phone"]:
                            check_target(name, "%s трубка" % c["id"], c["phone"])

                # вернуть полные права для чистоты дальнейших проверок
                perm_case("полные права", all_perms)

                # ===== S8: ошибки страницы и внешние запросы =====
                results["S8"] = {"pageerror": errors[:5], "external": external[:5],
                                 "externalBoot": external_boot[:5]}
                check("S8", not errors, "pageerror: %r" % (errors[:3],))
                check("S8", not external, "внешние запросы: %r" % (external[:3],))
                check("S8", not external_boot, "внешние запросы при загрузке: %r"
                      % (external_boot[:3],))
            finally:
                browser.close()
    finally:
        server.shutdown()

    for width in WIDTHS:
        r = results.get("width_%d" % width) or {}
        if not r:
            continue
        phone = r["phone"][0] if r["phone"] else None
        gear = r["gear"][0] if r["gear"] else None
        print("ШИРИНА %d: карточек %d, карточка %r, трубка %r, шестерёнка %r, зазор %r, "
              "пересечения %r, обрезка ident %r/card %r, мин. высота %r"
              % (width, r["cards"], r["card"][0] if r["card"] else None,
                 (phone["w"], phone["h"]) if phone else None,
                 (gear["w"], gear["h"]) if gear else None,
                 r["gap"][0] if r["gap"] else None, r["cross"],
                 r["identOverflow"], r["cardOverflow"], r["minCardHeight"]))
    for key in ("S3", "S4/393", "S4/360"):
        r = results.get(key) or {}
        if not r or r.get("missing"):
            continue
        print("%s: окно %r px, прокрутка %r, крестик %r, действия %r, чипы %r, "
              "поле %r, мёртвых .dir-choice* %r"
              % (key, r["cardHeight"], r["scrolls"], r["close"], r["actions"],
                 r["chips"], r["inputs"], r["deadChoice"]))
    for key in ("S9/393x852", "S9/393x740", "S9/393x640",
                "S9/360x852", "S9/360x700", "S9/360x600"):
        r = results.get(key) or {}
        if not r or r.get("missing"):
            continue
        opened = results.get(key.replace("S9/", "S9open/")) or {}
        before = results.get(key.replace("S9/", "S9before/")) or {}
        after = results.get(key.replace("S9/", "S9after/")) or {}
        fresh = results.get(key.replace("S9/", "S9fresh/")) or {}
        print("%s: старт чистый %r (групп/полей материала/scrollTop), окно правки "
              "рейса %r px (экран %r), тело %r/%r, чипы %r, поля %r, полей материала "
              "%r (видно %r); после выбора «Другой объект» scrollTop %r→%r из %r, "
              "поле целиком видно %r (%r из %r px), крестик окна %r"
              % (key, (fresh.get("groups"), fresh.get("materials"),
                       fresh.get("bodyScrollTop")),
                 r["cardHeight"], r["viewportHeight"], r["bodyClient"],
                 r["bodyScroll"], r["chips"], opened.get("inputs"),
                 opened.get("materials"), opened.get("materialsVisible"),
                 before.get("scrollTop"), after.get("scrollTop"),
                 after.get("scrollMax"), after.get("fullyVisible"),
                 after.get("visibleHeight"), after.get("fieldHeight"), r["close"]))
    if shots:
        print("СНИМКИ:", shots)

    for problem in failures:
        print("ПРОВАЛ:", problem)
    print("ИТОГ:", "OK" if not failures else "%d провалов" % len(failures))
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
