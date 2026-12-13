#!/usr/bin/env python3
"""Chromium-регрессия аудита 106, пункт 14: действие уходит сразу по концу
удержания, тряска его не задерживает и не создаёт дубля.

Требование плана (этап 4, п.14): «Отправлять действие сразу по окончании
удержания. Тряска не задерживает запись и не создаёт дубля».

Почему браузер, а не `node --test`: нужны настоящий таймер удержания, настоящие
касания (CDP), реальная CSS-анимация тряски и настоящий порядок «таймер →
executeAction → обёртка anim-speeds → очередь». Самодельный DOM не даёт ни
таймингов, ни класса `shaking`, ни `classList` живой карточки.

Методика (важно: отправку нельзя мерить от pointerup):
  * `executeAction` — это и есть момент конца удержания (его вызывает таймер
    `startHold`). Тест оборачивает `executeAction` и пишет `performance.now()`
    на входе;
  * `offlineQueueAction` — граница локальной записи. Тест подменяет её
    синхронным двойником-счётчиком (`return true`), поэтому ни журнал, ни
    сеть, ни сервер, ни повтор не вызываются;
  * задержка п.14 = `offlineQueueAction.at − executeAction.at`; бюджет 50 мс;
  * `pointerup` снимается отдельно и НЕ является началом отсчёта: удержание
    выполняется таймером, пока палец ещё зажат (семантика п.2 сохранена);
  * тряска измеряется наблюдателем за атрибутами карточки: когда появился и
    когда снялся класс `shaking`. Класс обязан появиться не раньше локальной
    записи (после неё) и жить свою длительность, не задерживая запись.

Фикстура: 30 машин по 19 рейсов (предел сценария — 30×20, добавление рейса не
делается). Данные вымышленные, локальный http-сервер, service worker
заблокирован, внешние запросы отрезаны и считаются.

Что проверяется:

  A1  `executeAction → offlineQueueAction` ≤ 50 мс при `shake = 1`;
  A2  то же при `shake = 4` (до правки это ~1,4 с ожидания тряски);
  A3  ровно одна команда на одно удержание, тот же самосвал и тип;
  A4  до конца удержания команд нет (проверка на 300 мс при удержании 500 мс);
  A5  короткое удержание 150 мс (pointerup до дедлайна) — 0 команд;
  A6  прямой повторный вызов `toggleArrive(id)` дважды подряд — одна команда
      (замок `lineActionInFlight` реально взводится и снимается);
  A7  второе штатное удержание сразу после первого — ровно одна новая команда
      (замок снят, следующее действие не блокируется);
  A8  тряска видна: класс `shaking` появляется после локальной записи и
      снимается через свою длительность, при `shake = 0/1/4`;
  A9  пути «Приехал», «Погрузка», ТТН — через обёртки с тряской; «Больше не
      приедет» — без тряски (обёртки нет), но так же сразу и ровно один раз;
  A10 `pageerror` 0, ошибок консоли 0, ошибок загрузки модулей 0, внешних
      запросов 0, предел 30×20 до и после каждого сценария;
  A11 «Приехал» на машине, которая реально переезжает вверх: тряска идёт
      одновременно с FLIP-анимацией приезда и НЕ даёт скачка. Покадровая трасса
      (requestAnimationFrame) пишет визуальный верх карточки на странице,
      `offsetTop`, вычисленный transform, имя анимации, класс `shaking` и флаг
      `__lineAnimating`; скачок — это смещение > 12 px со скоростью > 1 px/мс
      (сам FLIP идёт ~0,05 px/мс). До правки тряска ставила
      `animation: cardShake !important` и на время тряски отбрасывала
      вертикальный сдвиг FLIP: карточка мгновенно вставала на конечное место
      (прыжок ~164 px), а после снятия класса FLIP начинался заново с прежнего
      места — второй прыжок;
  A12 то же для FLIP на переходе (`transition`): «Погрузка» сдвигает карточку
      вниз, тряска не должна ни отменять переход, ни дёргать карточку;
  A13 тряска длиннее FLIP: быстрый темп карточек (0,2× → FLIP 0,7 с) и
      тряска ×4 (1,4 с) — тряска переживает конец FLIP и всё равно не даёт
      скачка, карточка заканчивает ровно на своём месте;
  A14 тряска выключена ползунком (0 → минимум 0,2×): скачков нет;
  A15 очередь отказала (`offlineQueueAction` вернул false): запись не
      применилась, карточка стоит на месте и не прыгает, ошибок нет;
  A16 машину убрали с линии между записью и тряской (карточки больше нет):
      действие поставлено в очередь, падения и ошибки нет, трясать нечего;
  A17 повторная тряска на той же карточке (ревью I2, M-3): второй жест
      отменяет первую анимацию, но её `finished` не снимает свежую метку
      `.shaking` — класс живёт всю вторую тряску и снимается по её концу.

Режимы:
  * по умолчанию (и с флагом `--source` для единообразия с другими тестами) —
    `index-working-test.html`, в котором модули `core` (все
    текущие исходники) и `anim-speeds` подставлены из `working-test/source`.
    Сборка не выполняется, файлы не пишутся: подмена живёт только в ответе
    локального сервера. Именно так RED/GREEN относятся к текущему коду, а не к
    устаревшей сборке;
  * `--anim PATH` / `--core PATH` — подставить конкретную копию файла
    (например, `git show <old>:working-test/source/...`), чтобы повторить RED
    на прежнем коде после правки.

Окно: локально браузер ВИДИМЫЙ на рабочем столе `:99` (правило сервера), в CI
(`CI`/`GITHUB_ACTIONS` = `1` или `true` — GitHub Actions ставит именно `true`) —
headless. Песочница Chromium включена везде, кроме локального изолированного
стенда, где её приходится выключать (`PLAYWRIGHT_CHROMIUM_SANDBOX=0`); в CI
переменная не задаётся, и песочница остаётся включённой.

Запуск:
  DISPLAY=:99 PLAYWRIGHT_CHROMIUM_SANDBOX=0 \
    python3 tests/global/hold-action-immediate-browser.py --source
  env -u DISPLAY CI=true GITHUB_ACTIONS=true \
    python3 tests/global/hold-action-immediate-browser.py --source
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
CORE_MODULE = "core/17-trip-actions.js"

TRUCKS = 30
TRIPS = 19            # предел 30×20: фикстура не доходит до 20
HOLD_MS = 500         # settings.holdArrive по умолчанию
DISPATCH_BUDGET_MS = 50
BEFORE_DEADLINE_MS = 300
SHORT_HOLD_MS = 150

# Фикстура: n машин по m рейсов, порядок линии предсказуем (t1 … t30).
FIX = """({n, m, shake, overall}) => {
  try { localStorage.setItem('wt_anim_speeds_v1',
    JSON.stringify({overall:overall || 1, fill:1, shake:shake, wave:1})); } catch(e) {}
  hasPermission = () => true; hasTabAccess = () => true; permissionsLoaded = true;
  currentUid = 'u14'; currentEmail = 'operator14@example.test';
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

# Машина уже «Приехала»: активна кнопка «Погрузка» (btn-quick). Машин может быть
# несколько: тогда порядок внутри группы «приехавших» задают рейсы, и действие
# одной из них реально сдвигает её в списке (нужно для FLIP на переходе).
ARRIVE_MANY = """(ids) => {
  ids.forEach((id, i) => {
    const st = state.truckStatus[id] || {};
    state.truckStatus[id] = Object.assign({}, st, {arriveStatus:'09:0' + i,
      arriveBy:'Оператор', arriveTimestamp:Date.now() + i, lastLoadTimestamp:0});
  });
  window.__cardJustArrived = null; window.__cardJustLoaded = null;
  window.renderLine();
  return true;
}"""

# Измерительная обвязка. `executeAction` — момент конца удержания,
# `offlineQueueAction` — граница локальной записи. Двойник очереди ведёт себя
# как настоящий `core/16-offline-replay.js` после записи в журнал: применяет
# pending-операцию к `state`, взводит метку перехода (`signalLineTransition`) и
# перерисовывает линию (`refreshLineViews`). Без этого тряска проверялась бы на
# неподвижной карточке, хотя в жизни она идёт поверх FLIP-перестановки. Журнала,
# сети, сервера и повтора по-прежнему нет.
PROBE = """() => {
  window.__h14 = window.__h14 || {q: [], ex: [], downs: [], shakes: [], errors: [],
    ptr: null, shakeMo: null, trace: [], traceOn: false, failNext: false,
    dropTruck: false, renders: []};
  const now = () => +performance.now().toFixed(2);
  if (!window.__h14Wired) {
    window.__h14Wired = true;
    const origExec = executeAction;
    executeAction = function(type, id) {
      window.__h14.ex.push({type: type, id: id, at: now()});
      return origExec.apply(this, arguments);
    };
    offlineQueueAction = function(type, id, intent) {
      const p = window.__h14;
      p.q.push({type: type, id: id, at: now(), shiftId: intent && intent.shiftId});
      if (p.failNext) { p.failNext = false; return false; }  // отказ записи
      if (p.dropTruck) {
        // Машину убрали с линии между записью и тряской: настоящий renderLine
        // удаляет её карточку, трясать становится нечего.
        p.dropTruck = false;
        delete state.truckStatus[id];
        if (typeof refreshLineViews === 'function') refreshLineViews();
        else window.renderLine();
        return true;
      }
      // Двойник локальной записи: ни журнала, ни сети, ни сервера.
      const before = state.truckStatus[id];
      const next = Object.assign({}, before);
      const stamp = Date.now();
      if (type === 'arrive') { next.arriveStatus = '09:00'; next.arriveTimestamp = stamp;
        next.arriveBy = 'Оператор'; }
      else if (type === 'load') {
        next.lastLoadTimestamp = stamp; next.lastLoadBy = 'Оператор';
        // Локальная запись рейса: настоящая очередь добавляет pending-рейс, и
        // getLogs() сразу показывает его, поэтому карточка меняет место в
        // группе «приехавших» (сортировка по времени последнего рейса).
        state.logs.push({id: 'local_' + id + '_' + stamp, truckId: id,
          volume: 12, timestamp: stamp, shiftId: state.shift.id,
          offlineLocal: true});
      }
      else if (type === 'ttn') { next.ttnStatus = before && before.ttnStatus ? null : true; }
      else if (type === 'no-return') { next.noReturn = true; }
      state.truckStatus[id] = next;
      if (typeof signalLineTransition === 'function') signalLineTransition(id, before, next);
      if (typeof refreshLineViews === 'function') refreshLineViews();
      else window.renderLine();
      return true;
    };
    document.addEventListener('pointerdown', function(e) {
      window.__h14.ptr = now();
      window.__h14.downs.push({at: now(), type: e.pointerType,
        target: e.target && e.target.className
          ? String(e.target.className).slice(0, 40) : null});
    }, true);
    const origErr = console.error;
    console.error = function() {
      window.__h14.errors.push(
        Array.prototype.map.call(arguments, String).join(' ').slice(0, 200));
      return origErr.apply(console, arguments);
    };
    // Счётчик отрисовок линии: за один сценарий должна быть ровно одна. Вторая
    // отрисовка после конца FLIP означает перезапуск движения — карточка
    // прыгает на прежнее место и едет снова.
    const origRender = window.renderLine;
    window.renderLine = function() {
      const p = window.__h14;
      p.renders.push({at: now(), fl: !!window.__lineAnimating,
        pending: !!window.__linePendingRender,
        cards: document.querySelectorAll('#trucksLineList .truck-card').length});
      const out = origRender.apply(this, arguments);
      p.renders[p.renders.length - 1].after =
        document.querySelectorAll('#trucksLineList .truck-card').length;
      return out;
    };
  }
  return true;
}"""

RESET_PROBE = """() => {
  const p = window.__h14;
  p.q.length = 0; p.ex.length = 0; p.downs.length = 0; p.shakes.length = 0;
  p.errors.length = 0; p.ptr = null; p.failNext = false; p.dropTruck = false;
  p.trace.length = 0; p.traceOn = false; p.renders.length = 0;
  if (p.shakeMo) { p.shakeMo.disconnect(); p.shakeMo = null; }
  return true;
}"""

# Покадровая трасса карточки: визуальное положение (верх и центр по странице,
# без влияния прокрутки), раскладка (offsetTop), вычисленные transform/translate,
# имя работающей CSS-анимации, метка тряски и флаг идущего FLIP.
#
# Узел карточки ищется заново каждый кадр: отрисовка линии (п.10) правит
# изменившуюся карточку заменой узла, поэтому держать ссылку на узел нельзя —
# трасса смотрела бы на откреплённый узел (нулевые размеры, пустой
# computed style). `nid` показывает, менялся ли узел, `conn` — подключён ли он.
START_TRACE = """(id) => {
  const p = window.__h14;
  if (!document.querySelector('.truck-card[data-truck-id="' + id + '"]')) return false;
  p.nodeSeq = p.nodeSeq || 0;
  p.trace = [];
  p.traceOn = true;
  const push = () => {
    if (!p.traceOn) return;
    const card = document.querySelector('.truck-card[data-truck-id="' + id + '"]');
    if (!card) {
      p.trace.push({at: +performance.now().toFixed(1), gone: true});
      requestAnimationFrame(push);
      return;
    }
    if (!card.__h14Node) card.__h14Node = ++p.nodeSeq;
    const r = card.getBoundingClientRect();
    const cs = getComputedStyle(card);
    p.trace.push({at: +performance.now().toFixed(1),
      top: +(r.top + window.scrollY).toFixed(2),
      cx: +(r.left + r.width / 2).toFixed(2),
      off: card.offsetTop,
      nid: card.__h14Node,
      conn: card.isConnected === true,
      tr: cs.transform, tl: cs.translate, an: cs.animationName,
      sh: card.classList.contains('shaking'),
      fl: !!window.__lineAnimating});
    requestAnimationFrame(push);
  };
  requestAnimationFrame(push);
  return true;
}"""

STOP_TRACE = """() => {
  const p = window.__h14;
  p.traceOn = false;
  return p.trace.slice();
}"""

# Наблюдатель тряски — на контейнере линии, а не на одном узле: отрисовка может
# заменить узел карточки, и наблюдатель на старом узле потерял бы класс.
OBSERVE_SHAKE = """(id) => {
  const p = window.__h14;
  const list = document.getElementById('trucksLineList');
  if (!list) return false;
  const now = () => +performance.now().toFixed(2);
  const push = () => {
    const card = document.querySelector('.truck-card[data-truck-id="' + id + '"]');
    p.shakes.push({at: now(),
      shaking: !!(card && card.classList.contains('shaking')),
      dur: card ? (card.style.getPropertyValue('--shake-dur') || '') : ''});
  };
  push();
  const mo = new MutationObserver(push);
  mo.observe(list, {attributes: true, attributeFilter: ['class', 'style'],
    subtree: true, childList: true});
  p.shakeMo = mo;
  return true;
}"""

BUTTON = """(args) => {
  const b = document.querySelector('.truck-card[data-truck-id="' + args.id + '"] '
    + args.sel);
  if (!b) return null;
  const r = b.getBoundingClientRect();
  return {x: r.left + r.width / 2, y: r.top + r.height / 2,
    width: r.width, height: r.height, disabled: b.disabled === true,
    wired: (b.getAttribute('onpointerdown') || '') + '|'
      + (b.getAttribute('onpointerup') || '')};
}"""

STATE = """() => {
  const p = window.__h14;
  if (!p) return {q: [], ex: [], ptr: null, shakes: [], downs: [], errors: [],
    trucks: 0, tripsMax: 0, gone: true};
  const perTruck = {};
  state.logs.forEach(l => { perTruck[l.truckId] = (perTruck[l.truckId] || 0) + 1; });
  const trips = Object.keys(perTruck).map(k => perTruck[k]);
  return {q: p.q.slice(), ex: p.ex.slice(),
    ptr: p.ptr, shakes: p.shakes.slice(),
    downs: p.downs.slice(), errors: p.errors.slice(),
    trucks: state.trucks.length,
    tripsMax: trips.length ? Math.max.apply(null, trips) : 0};
}"""

Q_LEN = "() => window.__h14.q.length"

SETTLE = """(args) => {
  const b = document.querySelector('.truck-card[data-truck-id="' + args.id + '"] '
    + args.sel);
  if (!b) return null;
  const r = b.getBoundingClientRect();
  return [r.left, r.top, r.width, r.height];
}"""

# «Линия успокоилась»: FLIP закончился, ни одна карточка не трясётся и не
# подпрыгивает, ни одна анимация не идёт. Нужно потому, что хвост FLIP живёт
# дольше самой анимации: на 30 машинах волна добавляет до 7,5 с задержки, а
# после движения каждая карточка получает `dominoBump` и прокрутку-доводку.
# Следующий сценарий, начатый в этом хвосте, мерил бы чужую анимацию.
QUIET = """() => {
  if (window.__lineAnimating) return false;
  const list = document.getElementById('trucksLineList');
  if (!list) return true;
  if (list.querySelector('.truck-card.shaking, .truck-card.bumping')) return false;
  const cards = list.querySelectorAll('.truck-card');
  for (let i = 0; i < cards.length; i++) {
    if (cards[i].getAnimations && cards[i].getAnimations().length) return false;
  }
  return true;
}"""


def build_id():
    return json.loads((APP / "build-manifest.json").read_text())["version"]


def source_page(anim_path=None, core_path=None):
    """index-working-test.html с текущими исходниками core и anim-speeds.

    Сборка не выполняется, файлы не пишутся: подмена живёт только в ответе
    локального http-сервера. `core` собирается из всех текущих исходников (как
    в резервном пути hold-cancel-browser.py), потому что точечная подмена внутри
    собранного core.js после правки перестаёт совпадать с HEAD.
    """
    html = (ROOT / "index-working-test.html").read_text()
    core_tag = re.search(
        r'<script[^>]*src="\./working-test/build/[0-9a-f]+/core\.js"[^>]*></script>',
        html)
    anim_tag = re.search(
        r'<script[^>]*src="\./working-test/build/[0-9a-f]+/anim-speeds\.js"[^>]*></script>',
        html)
    if not core_tag:
        raise SystemExit("в index-working-test.html не найден тег модуля core")
    if not anim_tag:
        raise SystemExit("в index-working-test.html не найден тег модуля anim-speeds")

    spec = json.loads((APP / "modules.json").read_text())
    module = next((m for m in spec["modules"] if m["name"] == "core"), None)
    if not module or "sources" not in module:
        raise SystemExit("в modules.json модуль core собран не из sources")
    core_body = "".join((SOURCE / p).read_text() for p in module["sources"])
    if core_path:
        old = (SOURCE / CORE_MODULE).read_text()
        if old not in core_body:
            raise SystemExit("не найден текущий %s для подмены" % CORE_MODULE)
        core_body = core_body.replace(old, Path(core_path).read_text(), 1)
    anim_body = (Path(anim_path).read_text() if anim_path
                 else (SOURCE / ANIM_MODULE).read_text())

    for name, body in (("core", core_body), ("anim-speeds", anim_body)):
        if "</script" in body:
            raise SystemExit("в исходнике %s есть '</script' — inline-подмена "
                             "невозможна" % name)

    html = html.replace(core_tag.group(0), "<script>\n" + core_body + "\n</script>")
    html = html.replace(anim_tag.group(0), "<script>\n" + anim_body + "\n</script>")
    print("РЕЖИМ: сборка", build_id(), "— core из", len(module["sources"]),
          "исходников" + (" (17 подменён из %s)" % core_path if core_path else ""),
          "и anim-speeds из", anim_path or ANIM_MODULE)
    return html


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


def touch(cdp, kind, points):
    cdp.send("Input.dispatchTouchEvent", {"type": kind, "touchPoints": points})


def wait_settled(page, sel, timeout_ms=8000, truck="t1"):
    """Ждём конца входной анимации карточки: пока она едет, кнопка уходит
    из-под неподвижного касания и pointerleave/позиция недостоверны."""
    previous, stable, waited = None, 0, 0
    while waited < timeout_ms:
        current = page.evaluate(SETTLE, {"id": truck, "sel": sel})
        if current and previous and all(abs(a - b) <= 0.5 for a, b in zip(current, previous)):
            stable += 1
            if stable >= 2:
                return True
        else:
            stable = 0
        previous = current
        page.wait_for_timeout(100)
        waited += 100
    return False


def wait_quiet(page, timeout_ms=30000, window_ms=1500):
    """Ждём полного конца движения линии (см. QUIET) и окна тишины.

    Окно тишины длиннее хвоста FLIP: после `__lineAnimating = false` линия ещё
    живёт — каждая карточка получает `dominoBump` с задержкой до 29×40 мс, потом
    идёт прокрутка-доводка (`SETTLE_DELAY_MS` + `SETTLE`). Проверка «флаг снят и
    анимаций нет» проходит в промежутке между концом FLIP и началом этих
    хвостов, и следующий сценарий мерил бы чужую анимацию (именно так в A11
    появились прыжки `dominoBump` и второй `arriveFlyFront`). Поэтому требуем
    непрерывное окно тишины и неподвижную прокрутку.

    Таймаут щедрый осознанно: на 30 машинах волна приезда идёт до 7,5 с, а
    `totalDur` доходит до ~11 с. Возвращаем False, если линия так и не
    успокоилась — тогда замер недостоверен и это надо показать, а не скрыть.
    """
    need = max(1, int(window_ms / 100))
    quiet, waited, last_scroll = 0, 0, None
    while waited < timeout_ms:
        scroll = page.evaluate("() => window.scrollY")
        still = last_scroll is not None and abs(scroll - last_scroll) <= 0.5
        if page.evaluate(QUIET) is True and still:
            quiet += 1
            if quiet >= need:
                return True
        else:
            quiet = 0
        last_scroll = scroll
        page.wait_for_timeout(100)
        waited += 100
    return False


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--source", action="store_true",
                        help="исходники из working-test/source (режим по "
                             "умолчанию; флаг оставлен для единообразия с "
                             "line-motion-no-block-browser.py и workflow)")
    parser.add_argument("--anim", default=None,
                        help="файл модуля anim-speeds для подмены")
    parser.add_argument("--core", default=None,
                        help="файл core/17-trip-actions.js для подмены")
    parser.add_argument("--headed", action="store_true",
                        help="показать окно браузера (по умолчанию локально)")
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
        raise SystemExit("видимый браузер требует DISPLAY=:99 "
                         "(или запустите с --headless)")
    print("ОКНО:", "headless" if headless
          else "видимое на DISPLAY=" + os.environ["DISPLAY"])

    page_override = source_page(args.anim, args.core)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0),
                                             make_handler(page_override))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = "http://127.0.0.1:%d" % server.server_port

    failures, results = [], {}
    external, module_failures = [], []

    def check(tag, ok, message):
        if not ok:
            failures.append(tag + ": " + message)

    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(executable_path=args.chromium,
                                           headless=headless,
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
                navs = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.on("framenavigated",
                        lambda f: navs.append(f.url))

                def on_failed(req):
                    url = req.url
                    if url.startswith(base_url) and url.split("?")[0].endswith(".js"):
                        module_failures.append("requestfailed " + url + ": "
                                               + str(req.failure))

                def on_response(resp):
                    url = resp.url
                    if url.startswith(base_url) and url.split("?")[0].endswith(".js") \
                            and resp.status >= 400:
                        module_failures.append("HTTP %d %s" % (resp.status, url))

                page.on("requestfailed", on_failed)
                page.on("response", on_response)
                page.goto(base_url + PAGE_PATH, wait_until="domcontentloaded")
                page.wait_for_timeout(2500)
                if page.evaluate("() => typeof window.renderLine") != "function":
                    raise SystemExit("renderLine не загрузился: страница не готова")
                if page.evaluate(PROBE) is not True:
                    raise SystemExit("измерительная обвязка не установилась")
                cdp = context.new_cdp_session(page)

                def limits(tag, info):
                    check(tag, info["cards"] == TRUCKS,
                          "карточек %d вместо %d" % (info["cards"], TRUCKS))
                    check(tag, info["logs"] == TRUCKS * TRIPS,
                          "рейсов %d вместо %d" % (info["logs"], TRUCKS * TRIPS))
                    check(tag, info["trucks"] <= TRUCKS and info["tripsMax"] <= 20,
                          "предел 30×20 нарушен: машин %d, рейсов на машину %d"
                          % (info["trucks"], info["tripsMax"]))

                def prepare(tag, shake, sel, arrived_ids=None, overall=1,
                            target="t1"):
                    info = page.evaluate(FIX, {"n": TRUCKS, "m": TRIPS,
                                               "shake": shake,
                                               "overall": overall})
                    if arrived_ids:
                        page.evaluate(ARRIVE_MANY, list(arrived_ids))
                    page.evaluate(RESET_PROBE)
                    limits(tag + " предел", info)
                    if not wait_quiet(page):
                        failures.append(tag + ": линия не успокоилась за 30 с — "
                                             "замер недостоверен")
                    if not wait_settled(page, sel, truck=target):
                        failures.append(tag + ": карточка не успокоилась, "
                                             "замер недостоверен")
                    page.wait_for_timeout(80)
                    page.evaluate(RESET_PROBE)
                    if page.evaluate(OBSERVE_SHAKE, target) is not True:
                        failures.append(tag + ": карточка " + target + " не "
                                             "найдена для наблюдения тряски")

                def fresh(tag, shake, sel, arrived_ids=None, overall=1,
                          target="t1"):
                    """Сценарий движения — на чистой странице.

                    Остатки прошлого сценария (хвост `dominoBump`, доводка
                    прокрутки, отложенная перерисовка) живут дольше FLIP и
                    попадали в трассу следующего замера: в A11 так появились
                    чужие прыжки. Перезагрузка страницы гарантирует точные
                    условия: 30 машин по 19 рейсов, ноль анимаций, ноль
                    таймеров, `__lineAnimating` снят.
                    """
                    page.goto(base_url + PAGE_PATH, wait_until="domcontentloaded")
                    page.wait_for_timeout(1500)
                    if page.evaluate("() => typeof window.renderLine") != "function":
                        failures.append(tag + ": страница не загрузилась")
                        return None
                    if page.evaluate(PROBE) is not True:
                        failures.append(tag + ": обвязка не установилась на "
                                             "чистой странице")
                        return None
                    prepare(tag, shake, sel, arrived_ids=arrived_ids,
                            overall=overall, target=target)
                    left = page.evaluate(
                        "() => ({anim: !!window.__lineAnimating,"
                        " shaking: document.querySelectorAll('.truck-card.shaking').length,"
                        " bumping: document.querySelectorAll('.truck-card.bumping').length,"
                        " renders: window.__h14.renders.length})")
                    if left["anim"] or left["shaking"] or left["bumping"] \
                            or left["renders"]:
                        failures.append(tag + ": предусловие не выполнено — "
                                             "на чистой странице осталась "
                                             "активность: %r" % (left,))
                    return left

                def button(tag, sel, target="t1"):
                    box = page.evaluate(BUTTON, {"id": target, "sel": sel})
                    if not box:
                        failures.append(tag + ": кнопка " + sel + " не отрисована")
                        return None
                    if "Hold" not in box["wired"] or "cancelHold" not in box["wired"]:
                        failures.append(tag + ": кнопка " + sel
                                        + " без фактических обработчиков удержания: "
                                        + repr(box["wired"]))
                    if box["disabled"]:
                        failures.append(tag + ": кнопка " + sel + " выключена на "
                                             "фикстуре — проверить действие нельзя")
                        return None
                    return box

                def shake_window(shake):
                    return int(350 * max(shake, 0.2)) + 600

                def check_shake(tag, shake, st, no_shake=False):
                    q, shakes = st["q"], st["shakes"]
                    started = [s for s in shakes if s["shaking"]]
                    results[tag + " тряска"] = {
                        "shake": shake, "entries": len(shakes),
                        "start": started[0]["at"] if started else None,
                        "end": next((s["at"] for s in shakes
                                     if not s["shaking"] and started
                                     and s["at"] > started[0]["at"]), None),
                        "queue": q[0]["at"] if q else None,
                        "duration": (round(next((s["at"] for s in shakes
                                                 if not s["shaking"] and started
                                                 and s["at"] > started[0]["at"]),
                                              0) - started[0]["at"], 1)
                                     if started else None),
                        "durVar": started[0]["dur"] if started else None}
                    if no_shake:
                        check(tag, not started,
                              "тряска появилась там, где её нет по смыслу "
                              "(«Больше не приедет» без обёртки)")
                        return
                    if not started:
                        failures.append(tag + ": класс shaking не появился — "
                                             "тряска не видна")
                        return
                    if not q:
                        return
                    check(tag, started[0]["at"] >= q[0]["at"] - 5,
                          "тряска началась ДО локальной записи: shaking %.2f, "
                          "очередь %.2f (запись не должна ждать тряску)"
                          % (started[0]["at"], q[0]["at"]))
                    end = next((s["at"] for s in shakes if not s["shaking"]
                                and s["at"] > started[0]["at"]), None)
                    if end is None:
                        failures.append(tag + ": класс shaking не снялся — "
                                             "тряска осталась навсегда")
                        return
                    expected = 350 * max(shake, 0.2) + 10
                    dur = end - started[0]["at"]
                    check(tag, 0.5 * expected <= dur <= expected + 400,
                          "длительность тряски %.1f мс не совпала с ожидаемой "
                          "~%.0f мс" % (dur, expected))

                def measure(tag, shake, sel, expect_type, arrived_ids=None,
                            overall=1):
                    """Одно удержание: 0 до дедлайна, ровно одна команда, замер."""
                    prepare(tag, shake, sel, arrived_ids=arrived_ids,
                            overall=overall)
                    box = button(tag, sel)
                    if not box:
                        return None
                    x, y = box["x"], box["y"]
                    touch(cdp, "touchStart", [{"x": x, "y": y, "id": 1}])
                    page.wait_for_timeout(BEFORE_DEADLINE_MS)
                    early = page.evaluate(Q_LEN)
                    page.wait_for_timeout(HOLD_MS - BEFORE_DEADLINE_MS + 100)
                    touch(cdp, "touchEnd", [])
                    try:
                        page.wait_for_function("() => window.__h14.q.length >= 1",
                                               timeout=4500)
                    except Exception:
                        pass
                    page.wait_for_timeout(shake_window(shake))
                    st = page.evaluate(STATE)
                    q, ex = st["q"], st["ex"]
                    rec = {"shake": shake, "early_commands": early,
                           "execute_actions": ex,
                           "queue": q,
                           "pointerdown": st["ptr"],
                           "down_to_execute": (round(ex[0]["at"] - st["ptr"], 1)
                                               if ex and st["ptr"] else None),
                           "execute_to_queue": (round(q[0]["at"] - ex[0]["at"], 1)
                                                if q and ex else None),
                           "tripsMax": st["tripsMax"], "trucks": st["trucks"]}
                    results[tag] = rec
                    check(tag, early == 0,
                          "команда ушла ДО конца удержания (%d через %d мс)"
                          % (early, BEFORE_DEADLINE_MS))
                    if not ex:
                        failures.append(tag + ": executeAction не вызван — "
                                             "таймер удержания не сработал")
                        return rec
                    check(tag, ex[0]["type"] == expect_type and ex[0]["id"] == "t1",
                          "executeAction с неверным действием/машиной: %r"
                          % (ex[0],))
                    check(tag, 450 <= rec["down_to_execute"] <= 950,
                          "таймер удержания сработал через %r мс вместо ~500"
                          % rec["down_to_execute"])
                    check(tag, len(q) == 1,
                          "на одно удержание %d команд вместо одной: %r"
                          % (len(q), q))
                    if q:
                        check(tag, q[0]["type"] == expect_type and q[0]["id"] == "t1",
                              "в очередь ушла чужая команда: %r" % (q[0],))
                        check(tag, rec["execute_to_queue"] is not None
                              and rec["execute_to_queue"] <= DISPATCH_BUDGET_MS,
                              "отправка задержалась на %r мс (бюджет %d мс)"
                              % (rec["execute_to_queue"], DISPATCH_BUDGET_MS))
                    check_shake(tag, shake, st, no_shake=(expect_type == "no-return"))
                    check(tag, st["tripsMax"] <= 20 and st["trucks"] <= TRUCKS,
                          "предел 30×20 нарушен: машин %d, рейсов %d"
                          % (st["trucks"], st["tripsMax"]))
                    return rec

                def analyse_trace(trace):
                    """Скачки визуального верха карточки и видимость тряски.

                    Скачок — смещение больше 12 px со скоростью больше 1 px/мс.
                    Сам FLIP идёт ~0,05 px/мс (164 px за 3,5 с), прокрутка
                    вычтена (верх считается вместе с `window.scrollY`), тряска
                    вертикаль не меняет. Мгновенная подмена transform даёт
                    ~10 px/мс, то есть в двести раз больше нормы.
                    """
                    live = [t for t in trace if not t.get("gone") and t.get("conn")]
                    jumps = []
                    for prev, cur in zip(live, live[1:]):
                        dt = cur["at"] - prev["at"]
                        d = cur["top"] - prev["top"]
                        if dt <= 0:
                            continue
                        if abs(d) > 12 and abs(d) / dt > 1.0:
                            jumps.append({"from": prev["at"], "to": cur["at"],
                                          "d": round(d, 1),
                                          "v": round(abs(d) / dt, 2),
                                          "tr": cur["tr"], "an": cur["an"],
                                          "sh": cur["sh"], "fl": cur["fl"]})
                    tops = [t["top"] for t in live]
                    nodes = []
                    for t in live:
                        if not nodes or nodes[-1] != t["nid"]:
                            nodes.append(t["nid"])
                    base = (live[0]["top"] - live[0]["off"]) if live else 0
                    cx0 = live[0]["cx"] if live else 0
                    shake = [t for t in live if t["sh"]]
                    during = [t for t in shake if t["fl"]]
                    # Тряска на фоне идущего движения: пары соседних кадров
                    # тряски, между которыми карточка реально ехала. Это
                    # отделяет «тряска одновременно с FLIP» от «тряска уже
                    # после его конца» (второй случай ничего не проверяет).
                    moving = 0
                    for prev, cur in zip(shake, shake[1:]):
                        if cur["at"] - prev["at"] > 0 and abs(cur["top"] - prev["top"]) > 0.2:
                            moving += 1
                    return {
                        "frames": len(trace),
                        "live_frames": len(live),
                        "nodes": nodes,
                        "jumps": jumps,
                        "travel": round(max(tops) - min(tops), 1) if tops else 0,
                        "top_from": round(tops[0], 1) if tops else None,
                        "top_last": round(tops[-1], 1) if tops else None,
                        "residual": (round(live[-1]["top"] - live[-1]["off"] - base, 2)
                                     if live else None),
                        "shake_frames": len(shake),
                        "shake_max_x": (round(max(abs(t["cx"] - cx0) for t in shake), 2)
                                        if shake else None),
                        "shake_during_flip": len(during),
                        "shake_moving": moving,
                        "shake_x_during_flip": (round(max(abs(t["cx"] - cx0)
                                                          for t in during), 2)
                                                if during else None),
                        "flip_frames": sum(1 for t in live if t["fl"]),
                        "shake_an": sorted({t["an"] for t in shake})[:4],
                        "shake_tl": sorted({t["tl"] for t in shake})[:6],
                        "shake_tr": sorted({t["tr"] for t in shake})[:4],
                    }

                def measure_motion(tag, shake, sel, expect_type, target="t2",
                                   overall=1, arrived_ids=None, fail_queue=False,
                                   expect_shake=True, expect_move=True,
                                   check_jumps=True):
                    """Удержание на машине, которая реально переезжает.

                    Трасса пишется от касания до конца FLIP: важно, что тряска
                    идёт одновременно с движением карточки и не подменяет его.
                    Замер идёт на чистой странице (fresh): хвост прошлого
                    сценария не должен попадать в трассу.
                    """
                    if fresh(tag, shake, sel, arrived_ids=arrived_ids,
                             overall=overall, target=target) is None:
                        return None
                    box = button(tag, sel, target)
                    if not box:
                        return None
                    if fail_queue:
                        page.evaluate("() => { window.__h14.failNext = true; }")
                    if page.evaluate(START_TRACE, target) is not True:
                        failures.append(tag + ": карточка " + target
                                             + " не найдена для трассы")
                        return None
                    touch(cdp, "touchStart", [{"x": box["x"], "y": box["y"],
                                               "id": 1}])
                    page.wait_for_timeout(BEFORE_DEADLINE_MS)
                    early = page.evaluate(Q_LEN)
                    page.wait_for_timeout(HOLD_MS - BEFORE_DEADLINE_MS + 120)
                    touch(cdp, "touchEnd", [])
                    if not wait_quiet(page):
                        failures.append(tag + ": линия не успокоилась за 25 с — "
                                             "трасса недостоверна")
                    page.wait_for_timeout(300)
                    trace = page.evaluate(STOP_TRACE)
                    renders = page.evaluate("() => window.__h14.renders.slice()")
                    st = page.evaluate(STATE)
                    q, ex = st["q"], st["ex"]
                    rec = {"shake": shake, "overall": overall, "target": target,
                           "early_commands": early, "queue": q,
                           "execute_actions": ex,
                           "console_errors": st["errors"],
                           "renders": renders,
                           "execute_to_queue": (round(q[0]["at"] - ex[0]["at"], 1)
                                                if q and ex else None),
                           "trace": analyse_trace(trace) if trace else None}
                    results[tag] = rec
                    check(tag, st["errors"] == [],
                          "console.error во время сценария: %r" % (st["errors"],))
                    # Одна команда — одна отрисовка. Вторая отрисовка после
                    # конца FLIP означает перезапуск движения (карточка прыгает
                    # на прежнее место и едет снова), поэтому это проверка, а не
                    # украшение отчёта. При отказе очереди состояние не меняется
                    # и отрисовки нет вовсе — это тоже верно.
                    want_renders = 0 if fail_queue else 1
                    check(tag, len(renders) == want_renders,
                          "за сценарий %d отрисовок линии вместо %d: %r"
                          % (len(renders), want_renders, renders))
                    check(tag, early == 0,
                          "команда ушла ДО конца удержания (%d через %d мс)"
                          % (early, BEFORE_DEADLINE_MS))
                    if not ex:
                        failures.append(tag + ": executeAction не вызван — "
                                             "таймер удержания не сработал")
                        return rec
                    check(tag, ex[0]["type"] == expect_type and ex[0]["id"] == target,
                          "executeAction с неверным действием/машиной: %r"
                          % (ex[0],))
                    check(tag, len(q) == 1,
                          "на одно удержание %d команд вместо одной: %r"
                          % (len(q), q))
                    if q:
                        check(tag, q[0]["type"] == expect_type and q[0]["id"] == target,
                              "в очередь ушла чужая команда: %r" % (q[0],))
                        check(tag, rec["execute_to_queue"] is not None
                              and rec["execute_to_queue"] <= DISPATCH_BUDGET_MS,
                              "отправка задержалась на %r мс (бюджет %d мс)"
                              % (rec["execute_to_queue"], DISPATCH_BUDGET_MS))
                    a = rec["trace"]
                    if not a:
                        failures.append(tag + ": трасса не записалась")
                        return rec
                    if expect_move:
                        check(tag, a["travel"] >= 100,
                              "карточка не переехала (ход %.1f px) — сценарий "
                              "ничего не проверяет" % a["travel"])
                    if check_jumps:
                        check(tag, not a["jumps"],
                              "скачок карточки при тряске: %r (кадров %d)"
                              % (a["jumps"], a["frames"]))
                        if expect_move:
                            check(tag, abs(a["residual"]) <= 2,
                                  "после FLIP остался сдвиг %.2f px"
                                  % a["residual"])
                    if expect_shake:
                        check(tag, a["shake_frames"] > 0,
                              "тряска не видна: класс shaking не появлялся")
                        check(tag, (a["shake_max_x"] or 0) >= 2,
                              "тряска не сдвигает карточку по горизонтали "
                              "(макс %.2f px)" % (a["shake_max_x"] or 0))
                        if expect_move:
                            check(tag, a["shake_during_flip"] > 0
                                  and (a["shake_x_during_flip"] or 0) >= 2,
                                  "тряска не шла одновременно с FLIP: кадров "
                                  "тряски под FLIP %d, сдвиг %r"
                                  % (a["shake_during_flip"],
                                     a["shake_x_during_flip"]))
                            check(tag, a["shake_moving"] > 0,
                                  "тряска шла только после конца движения "
                                  "(кадров с движением %d из %d) — сценарий "
                                  "не проверяет совместную работу"
                                  % (a["shake_moving"], a["shake_frames"]))
                    else:
                        check(tag, a["shake_frames"] == 0,
                              "тряска появилась там, где её быть не должно "
                              "(кадров %d)" % a["shake_frames"])
                    return rec

                # A1/A4/A8 — «Приехал», обычный темп тряски.
                measure("A1 приехал shake=1", 1, ".btn-arrive", "arrive")
                # A2 — «Приехал», тряска в 4 раза длиннее.
                measure("A2 приехал shake=4", 4, ".btn-arrive", "arrive")
                # A8 — «Приехал», тряска выключена ползунком (0 → минимум 0.2).
                measure("A8 приехал shake=0", 0, ".btn-arrive", "arrive")
                # A9 — «Погрузка» (машина уже приехала).
                measure("A9 погрузка", 1, ".btn-quick", "load",
                        arrived_ids=["t1"])
                # A9 — ТТН.
                measure("A9 ттн", 1, ".btn-ttn", "ttn")
                # A9 — «Больше не приедет»: обёртки с тряской нет.
                measure("A9 не приедет", 1, ".btn-no-return", "no-return")

                # A11 — «Приехал» на машине, которая реально переезжает вверх:
                # тряска идёт одновременно с FLIP-анимацией приезда и не даёт
                # скачка (до правки здесь было два прыжка по ~164 px).
                measure_motion("A11 приезд без скачка", 1, ".btn-arrive", "arrive",
                               target="t2")
                # A12 — FLIP на переходе: «Погрузка» сдвигает приехавшую машину
                # вниз (сортировка по времени ходки), тряска не отменяет переход.
                measure_motion("A12 погрузка без скачка", 1, ".btn-quick", "load",
                               target="t1", arrived_ids=["t1", "t2"])
                # A13 — тряска длиннее FLIP: темп карточек 0,2× (FLIP 0,7 с),
                # тряска ×4 (1,4 с) переживает конец движения.
                measure_motion("A13 тряска длиннее FLIP", 4, ".btn-arrive",
                               "arrive", target="t2", overall=0.2)
                # A14 — тряска выключена ползунком (0 → минимум 0,2×).
                measure_motion("A14 тряска выключена", 0, ".btn-arrive", "arrive",
                               target="t2")
                # A15 — очередь отказала: запись не применилась, карточка стоит
                # на месте и не прыгает, ошибок нет. Тряска здесь остаётся:
                # обёртка не ждёт исхода записи и не должна (иначе видимая
                # реакция зависела бы от ответа очереди).
                measure_motion("A15 отказ очереди", 1, ".btn-arrive", "arrive",
                               target="t2", fail_queue=True, expect_move=False)

                # A16 — машину убрали с линии между записью и тряской: карточки
                # уже нет, трясать нечего, падения быть не должно.
                prepare("A16 карточка исчезла", 1, ".btn-arrive")
                box = button("A16 карточка исчезла", ".btn-arrive")
                if box:
                    page.evaluate("() => { window.__h14.dropTruck = true; }")
                    touch(cdp, "touchStart", [{"x": box["x"], "y": box["y"],
                                               "id": 1}])
                    page.wait_for_timeout(HOLD_MS + 150)
                    touch(cdp, "touchEnd", [])
                    page.wait_for_timeout(1200)
                    st = page.evaluate(STATE)
                    left = page.evaluate("() => document.querySelectorAll("
                                         "'.truck-card[data-truck-id=\"t1\"]').length")
                    results["A16 карточка исчезла"] = {
                        "queue": st["q"], "cards_left": left,
                        "console_errors": st["errors"],
                        "shaking": any(s["shaking"] for s in st["shakes"])}
                    check("A16 карточка исчезла", len(st["q"]) == 1,
                          "действие не поставлено в очередь: %r" % (st["q"],))
                    check("A16 карточка исчезла", left == 0,
                          "карточка убранной машины осталась: %d" % left)
                    check("A16 карточка исчезла", st["errors"] == [],
                          "console.error на исчезнувшей карточке: %r"
                          % (st["errors"],))
                    check("A16 карточка исчезла",
                          not any(s["shaking"] for s in st["shakes"]),
                          "тряска на несуществующей карточке")

                # A17 — повторная тряска на той же карточке (ревью I2, M-3).
                # Второй жест запускает новую тряску и отменяет первую. У
                # отменённой WAAPI-анимации `finished` завершается отказом, и
                # обработчик прежнего запуска без проверки поколения снимал
                # СВЕЖУЮ метку `.shaking`: карточка переставала считаться
                # занятой (line-motion-no-block-browser.py читает эту метку),
                # хотя вторая тряска ещё идёт. Проверяем, что метка живёт всю
                # вторую анимацию и снимается только по её концу.
                prepare("A17 повторная тряска", 1, ".btn-arrive")
                if page.evaluate(OBSERVE_SHAKE, "t1") is not True:
                    failures.append("A17 повторная тряска: карточка t1 не "
                                    "найдена для наблюдения тряски")
                else:
                    a17 = page.evaluate("""async () => {
                      const q = () => document.querySelector(
                        '.truck-card[data-truck-id="t1"]');
                      const has = () => !!(q() && q().classList.contains('shaking'));
                      const out = {second: false, after100: false, afterEnd: null,
                        queue: 0, errors: 0, sameNode: false};
                      // Отрисовка линии на время замера выключена: иначе вторая
                      // команда заменяет узел карточки, тряска идёт уже на новом
                      // узле, а снятие класса на старом узле никому не видно —
                      // дефект M-3 маскируется. Здесь проверяется именно метка
                      // на одном узле, а не поведение отрисовки.
                      const node = q();
                      const origRender = window.renderLine;
                      window.renderLine = () => {};
                      try {
                        window.toggleArrive('t1');
                        await new Promise(r => setTimeout(r, 60));
                        window.performLoad('t1');
                        out.second = has();
                        await new Promise(r => setTimeout(r, 100));
                        out.after100 = has();
                        out.sameNode = q() === node;
                        await new Promise(r => setTimeout(r, 400));
                        out.afterEnd = has();
                        out.queue = window.__h14.q.length;
                        out.errors = window.__h14.errors.length;
                      } finally {
                        window.renderLine = origRender;
                      }
                      return out;
                    }""")
                    results["A17 повторная тряска"] = a17
                    check("A17 повторная тряска", a17["sameNode"],
                          "узел карточки подменился во время замера — проверка "
                          "метки M-3 потеряла смысл")
                    check("A17 повторная тряска", a17["second"],
                          "метка shaking пропала сразу после второго запуска")
                    check("A17 повторная тряска", a17["after100"],
                          "отменённая анимация прежнего поколения сняла свежую "
                          "метку shaking через 100 мс второй тряски")
                    check("A17 повторная тряска", a17["afterEnd"] is False,
                          "метка shaking осталась после конца второй тряски: %r"
                          % (a17["afterEnd"],))
                    check("A17 повторная тряска", a17["queue"] == 2,
                          "ожидались две команды (приехал + погрузка), получено %d"
                          % a17["queue"])
                    check("A17 повторная тряска", a17["errors"] == 0,
                          "console.error при повторной тряске: %d"
                          % a17["errors"])

                # A5 — короткое удержание отменено до дедлайна.
                prepare("A5 короткое удержание", 1, ".btn-arrive")
                box = button("A5 короткое удержание", ".btn-arrive")
                if box:
                    touch(cdp, "touchStart", [{"x": box["x"], "y": box["y"], "id": 1}])
                    page.wait_for_timeout(SHORT_HOLD_MS)
                    touch(cdp, "touchEnd", [])
                    page.wait_for_timeout(1200)
                    st = page.evaluate(STATE)
                    results["A5 короткое удержание"] = {
                        "queue": st["q"], "execute_actions": st["ex"],
                        "hold_class": page.evaluate(
                            "() => document.querySelectorAll('.holding').length")}
                    check("A5 короткое удержание",
                          st["q"] == [] and st["ex"] == [],
                          "короткое удержание %d мс всё равно выполнило действие: "
                          "executeAction %r, очередь %r"
                          % (SHORT_HOLD_MS, st["ex"], st["q"]))

                # A6 — прямой повторный вызов обёртки дважды подряд.
                prepare("A6 повторный вызов", 1, ".btn-arrive")
                dup = page.evaluate("""async () => {
                  const before = window.__h14.q.length;
                  const r1 = window.toggleArrive('t1');
                  const r2 = window.toggleArrive('t1');
                  const out = await Promise.all([r1, r2]);
                  return {before: before, after: window.__h14.q.length,
                    outcomes: out.map(o => o && o.outcome)};
                }""")
                page.wait_for_timeout(shake_window(1))
                st = page.evaluate(STATE)
                dup["queue"] = st["q"]
                dup["added"] = len(st["q"]) - dup["before"]
                results["A6 повторный вызов"] = dup
                check("A6 повторный вызов", dup["added"] == 1,
                      "два прямых вызова toggleArrive дали %d команд вместо одной: %r"
                      % (dup["added"], st["q"]))
                check("A6 повторный вызов", dup["outcomes"].count("queued") == 1,
                      "исходы двух вызовов: %r (ожидался ровно один queued)"
                      % (dup["outcomes"],))

                # A7 — второе штатное удержание сразу после первого.
                prepare("A7 второе удержание", 1, ".btn-arrive")
                box = button("A7 второе удержание", ".btn-arrive")
                if box:
                    x, y = box["x"], box["y"]
                    touch(cdp, "touchStart", [{"x": x, "y": y, "id": 1}])
                    page.wait_for_timeout(HOLD_MS + 150)
                    touch(cdp, "touchEnd", [])
                    try:
                        page.wait_for_function(
                            "() => window.__h14.q.length >= 1", timeout=2500)
                    except Exception:
                        pass
                    page.wait_for_timeout(400)
                    after_first = page.evaluate(Q_LEN)
                    touch(cdp, "touchStart", [{"x": x, "y": y, "id": 1}])
                    page.wait_for_timeout(HOLD_MS + 150)
                    touch(cdp, "touchEnd", [])
                    try:
                        page.wait_for_function(
                            "() => window.__h14.q.length >= 2", timeout=2500)
                    except Exception:
                        pass
                    page.wait_for_timeout(shake_window(1))
                    st = page.evaluate(STATE)
                    results["A7 второе удержание"] = {
                        "after_first": after_first, "queue": st["q"]}
                    check("A7 второе удержание",
                          after_first == 1 and len(st["q"]) == 2,
                          "два штатных удержания подряд дали %d и %d команд "
                          "вместо 1 и 2 (замок не снялся?)"
                          % (after_first, len(st["q"])))
                    check("A7 второе удержание",
                          all(c["type"] == "arrive" and c["id"] == "t1"
                              for c in st["q"]),
                          "во второй команде чужие тип/машина: %r" % (st["q"],))

                results["ошибки консоли"] = page.evaluate(
                    "() => window.__h14.errors.slice()")
                results["навигаций"] = len(navs)
                # Перезагрузки между сценариями движения — наши (чистая
                # страница на замер). Чужая навигация — это уход со страницы
                # приложения (выход из сессии, перезапуск), и её быть не должно.
                page_url = base_url + PAGE_PATH
                check("A10", all(u == page_url for u in navs),
                      "страница уходила со сценария: %r"
                      % ([u for u in navs if u != page_url],))
                check("A10", results["ошибки консоли"] == [],
                      "console.error во время сценариев: %r"
                      % (results["ошибки консоли"],))
                if errors:
                    failures.append("A10: pageerror: " + repr(errors[:3]))
                if module_failures:
                    failures.append("A10: ошибки загрузки модулей: "
                                    + repr(module_failures[:5]))
                if external:
                    failures.append("A10: внешние запросы: " + repr(external[:5]))
                results["внешние запросы"] = len(external)
                results["pageerror"] = len(errors)
            finally:
                browser.close()
    finally:
        server.shutdown()

    for problem in failures:
        print("ПРОВАЛ:", problem)
    print("ИТОГ:", "OK" if not failures else "%d провалов (RED)" % len(failures))
    for k in sorted(results):
        print("  ", k, "=", results[k])
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
