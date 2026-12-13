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
  * точку нажатия выбираем и нажимаем БЕЗ паузы — `mouse.move`+`mouse.down`
    сразу после выбора, иначе карточка успевает уехать и нажатие попадает в
    другую машину (это ошибка теста, а не продукта);
  * цель проверяем В МОМЕНТ `pointerdown`: `elementFromPoint` + ближайшая
    карточка + своя ли кнопка; несовпавшая цель = попытка не считается,
    печатается «сдвинулось»;
  * раздельно измеряем `pointerdown → обработчик действия` и
    `действие → видимый результат`; задержка второго относится к п.14 и
    здесь НЕ является провалом;
  * накрытую летящей карточкой точку не нажимаем: там нет видимой кнопки,
    адресовать нажатие скрытой кнопке чужой машины нельзя.

Что проверяется (предел сценария — 30 машин × 20 рейсов):

  S1  короткое перемещение (приезд второй машины, волна вниз): нажатие на
      кнопку «Приехал» ДВИЖУЩЕЙСЯ карточки приходит в свою кнопку, даёт РОВНО
      одно действие нужной машины, первое движение продолжается.
  S2  то же для длинного перемещения (машина из середины уезжает наверх).
  S3  касание (CDP touch) по кнопке движущейся карточки во время длинного
      перемещения: одна цель, ровно одно действие.
  S4  попадания указателя: пока идёт движение, центр кнопки каждой видимой
      карточки попадает либо в свою кнопку, либо в ЛЕТЯЩУЮ карточку
      (`anim-front`/`anim-up`) — это по замыслу анимации. Перекрытие остатком
      сдвига от прежней раскладки — провал.
  S5  правка без смены порядка карточек движение не запускает.
  S6  `pageerror` 0, ошибок загрузки модулей 0, внешних запросов 0, предел
      30×20 до и после каждого сценария, после движения нет остаточных
      `transform`, классов `anim-*` и `holding`.

Два оператора синтетические: А — приезд машины (запись в `state` + `renderLine`,
как после подтверждённой записи), Б — нажатие кнопки (удержание 0.5 с). Очередь
заменена двойником, который повторяет только то, что приложение делает после
записи: проекция состояния и перерисовка. Живой API, реальная БД и второй
телефон не используются; сеть наружу отрезана, service worker заблокирован,
данные вымышленные. Это не заявление о живом сценарии.

Режимы:
  * по умолчанию — собранная страница `index-working-test.html` как есть;
  * --source — тот же документ, но модуль `anim-speeds` подставлен из текущего
    исходника (без сборки: подмена живёт только в ответе локального сервера);
  * --module PATH — произвольная копия модуля.

Окно: локально браузер ВИДИМЫЙ на рабочем столе `:99` (правило сервера), в CI
(`CI=1`/`GITHUB_ACTIONS=1`) — headless.

Запуск:
  DISPLAY=:99 PLAYWRIGHT_CHROMIUM_SANDBOX=0 \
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
PRESS_MS = 700         # нажатие с запасом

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

# Измерительная обвязка: журнал действий (executeAction), журнал очереди,
# журнал pointerdown с фактической целью, метка «результат виден» (наблюдатель
# взводится ДО нажатия) и сэмплер попаданий в кнопки.
PROBE = """() => {
  window.__m13 = {acts: [], calls: [], downs: [], errors: [], arm: null,
    hits: {own: 0, flying: 0, other: 0, gap: 0, samples: 0, firstOther: null},
    sampling: false};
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
      btn: btn ? String(btn.className).slice(0, 26) : null,
      underCard: uc ? uc.dataset.truckId : null,
      underTag: under ? under.tagName : null});
  }, true);
  document.addEventListener('pointerup', function(e) {
    window.__m13.ups = window.__m13.ups || [];
    window.__m13.ups.push({at: +performance.now().toFixed(1),
      type: e.pointerType});
  }, true);
  // Метка видимости результата для одной машины; взводится ДО нажатия.
  window.__m13.watch = function(id) {
    const list = document.getElementById('trucksLineList');
    const arm = window.__m13.arm = {id: id, at: null, how: null};
    const check = function() {
      if (arm.at) return true;
      const c = list.querySelector('.truck-card[data-truck-id="' + id + '"]');
      if (c && c.isConnected && c.classList.contains('arrived')
          && c.querySelector('.info-arrive') && c.getBoundingClientRect().height > 0) {
        arm.at = +performance.now().toFixed(1);
        arm.how = 'mutation';
        return true;
      }
      return false;
    };
    const mo = new MutationObserver(function() { if (check()) mo.disconnect(); });
    mo.observe(list, {childList:true, subtree:true, characterData:true, attributes:true});
    arm.mo = mo;
    check();
    return true;
  };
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
      // это «дыра» от прежней раскладки, из-за которой чужая кнопка стала
      // недоступна без всякой анимации.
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
  window.__m13.arm = null;
  window.__m13.ups = [];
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

# Выбор точки и её проверка. kind: moving (кнопка движущейся карточки),
# flying (сама летящая), static (неподвижная).
PICK = """(kind) => {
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
    return {id: card.dataset.truckId, cx: cx, cy: cy,
      own: !!(hc && hc.dataset.truckId === card.dataset.truckId && hb === b),
      hitCard: hc ? hc.dataset.truckId : null,
      hitCls: hc ? String(hc.className || '').slice(0, 38) : null,
      moving: /anim-(up|down)/.test(cls), flying: /anim-front/.test(cls),
      disabled: b.disabled === true, cls: cls.slice(0, 44)};
  };
  const all = cards.map(info).filter(Boolean);
  let pick = null;
  if (kind === 'moving') pick = all.filter(function(x) { return x.own && x.moving; })[0] || null;
  else if (kind === 'flying') pick = all.filter(function(x) { return x.own && x.flying; })[0] || null;
  else pick = all.filter(function(x) { return x.own && !x.moving && !x.flying; })[0] || null;
  return {pick: pick, count: all.length,
    kinds: {moving: all.filter(function(x) { return x.own && x.moving; }).length,
      flying: all.filter(function(x) { return x.own && x.flying; }).length,
      static: all.filter(function(x) { return x.own && !x.moving && !x.flying; }).length}};
}"""

STATE = """() => ({acts: window.__m13.acts, calls: window.__m13.calls,
  downs: window.__m13.downs, ups: window.__m13.ups || [], arm: window.__m13.arm,
  animating: !!window.__lineAnimating, pending: !!window.__linePendingRender})"""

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
  return {animating: !!window.__lineAnimating, pending: !!window.__linePendingRender,
    cards: cards.length,
    order: cards.map(function(c) { return c.dataset.truckId; }),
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


def source_page(module_path=None):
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
    body = path.read_text()
    if "</script" in body:
        raise SystemExit("в исходнике anim-speeds есть '</script' — inline-подмена невозможна")
    print("РЕЖИМ: модуль", path, "(сборка", build_id() + ")")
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
    parser.add_argument("--headed", action="store_true",
                        help="показать окно браузера (по умолчанию локально, не в CI)")
    parser.add_argument("--headless", action="store_true",
                        help="без окна (по умолчанию в CI)")
    parser.add_argument("--chromium", default=None,
                        help="путь к исполняемому файлу Chromium")
    args = parser.parse_args()
    sandbox = os.environ.get("PLAYWRIGHT_CHROMIUM_SANDBOX", "1") != "0"
    ci = os.environ.get("CI") == "1" or os.environ.get("GITHUB_ACTIONS") == "1"
    headless = True if ci else False
    if args.headed:
        headless = False
    if args.headless:
        headless = True
    if not headless and not os.environ.get("DISPLAY"):
        raise SystemExit("видимый браузер требует DISPLAY=:99 (или запустите с --headless)")
    print("ОКНО:", "headless" if headless else "видимое на DISPLAY=" + os.environ["DISPLAY"])

    page_override = source_page(args.module) if (args.source or args.module) else None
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

                def press_target(tag, kind, watch_id=None, attempts=14, touch=False):
                    """Выбрать точку и нажать без паузы; проверить цель в pointerdown.

                    Возвращает запись с фактической целью, действиями и раздельными
                    задержками: pointerdown → обработчик, действие → результат.
                    """
                    for n in range(attempts):
                        picked = page.evaluate(PICK, kind)
                        p = picked["pick"]
                        if not p:
                            page.wait_for_timeout(60)
                            continue
                        page.evaluate("(id) => window.__m13.watch(id)",
                                      watch_id or p["id"])
                        if touch:
                            cdp.send("Input.dispatchTouchEvent",
                                     {"type": "touchStart", "touchPoints": [
                                         {"x": p["cx"], "y": p["cy"], "id": 1}]})
                        else:
                            page.mouse.move(p["cx"], p["cy"])
                            page.mouse.down()
                        page.wait_for_timeout(PRESS_MS)
                        if touch:
                            cdp.send("Input.dispatchTouchEvent",
                                     {"type": "touchEnd", "touchPoints": []})
                        else:
                            page.mouse.up()
                        page.wait_for_timeout(280)
                        st = page.evaluate(STATE)
                        down = st["downs"][-1] if st["downs"] else None
                        matched = bool(down) and down["card"] == p["id"]
                        act = st["acts"][0] if st["acts"] else None
                        rec = {"kind": kind, "try": n, "picked": p, "down": down,
                               "match": matched, "acts": st["acts"],
                               "calls": st["calls"], "animating": st["animating"],
                               "pending": st["pending"],
                               "down_to_handler": (round(act["at"] - down["at"], 1)
                                                   if (matched and act and down) else None),
                               "act_to_visible": (round(st["arm"]["at"] - act["at"], 1)
                                                  if (act and st["arm"] and st["arm"]["at"])
                                                  else None)}
                        results["%s %s" % (tag, kind)] = rec
                        if matched:
                            return rec
                        page.wait_for_timeout(150)
                    results["%s %s" % (tag, kind)] = {"kind": kind, "match": False}
                    return None

                def check_after(tag, fin, extra_ids):
                    check(tag, not fin["animating"] and not fin["pending"],
                          "движение не завершилось: флаг %r, отложенная перерисовка %r"
                          % (fin["animating"], fin["pending"]))
                    check(tag, fin["cards"] == TRUCKS,
                          "после движения %d карточек вместо %d" % (fin["cards"], TRUCKS))
                    missing = [i for i in extra_ids if i not in fin["order"]]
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

                def check_hits(tag, fin):
                    hits = fin["hits"]
                    check(tag, hits["samples"] > 10,
                          "сэмплер попаданий не работал (%d кадров)" % hits["samples"])
                    check(tag, hits["other"] == 0,
                          "кнопки перекрыты НЕ летящей карточкой %d кадров: %r"
                          % (hits["other"], hits["firstOther"]))
                    check(tag, hits["gap"] == 0,
                          "центр кнопки %d кадров попадал в пустоту" % hits["gap"])

                def one_action(tag, rec, expect_id):
                    check(tag, rec is not None, "не удалось попасть в свою кнопку")
                    if not rec:
                        return
                    check(tag, rec["match"],
                          "pointerdown попал в %r вместо %r"
                          % (rec["down"] and rec["down"].get("card"), rec["picked"]["id"]))
                    ids = [a["id"] for a in rec["acts"]]
                    check(tag, len(rec["acts"]) == 1 and ids == [expect_id],
                          "действия %r вместо одного для %s" % (rec["acts"], expect_id))
                    check(tag, all(a["type"] == "arrive" for a in rec["acts"]),
                          "тип действия не arrive: %r" % rec["acts"])
                    calls = [c["id"] for c in rec["calls"]]
                    check(tag, calls and set(calls) == {expect_id},
                          "в очередь ушло %r вместо одной записи %s" % (rec["calls"], expect_id))
                    check(tag, rec["animating"],
                          "нажатие оборвало движение (флаг снят)")
                    check(tag, rec["down_to_handler"] is not None
                          and rec["down_to_handler"] <= HOLD_MS + 400,
                          "обработчик действия через %r мс после pointerdown"
                          % (rec["down_to_handler"],))

                # ===== S1: короткое перемещение + нажатие движущейся карточки =====
                info = scenario()
                results["S1 база"] = info
                check_limits("S1", info)
                start = page.evaluate(ARRIVE, "t2")
                results["S1 старт"] = start
                check("S1", start["animating"] and start["animFront"],
                      "короткое движение не началось: %r/%r"
                      % (start["animating"], start["animFront"]))
                page.wait_for_timeout(120)
                rec = press_target("S1", "moving")
                one_action("S1", rec, rec["picked"]["id"] if rec else "?")
                page.evaluate(SETTLE, 20000)
                page.wait_for_timeout(200)
                fin = page.evaluate(FINAL)
                results["S1 итог"] = fin
                check_after("S1", fin, ["t1", "t2"])
                check_hits("S1", fin)
                check("S1", "t2" in fin["arrived"],
                      "приезд второй машины не записан: %r" % (fin["arrived"][:4],))

                # ===== S2: длинное перемещение + нажатие движущейся карточки =====
                info = scenario()
                results["S2 база"] = info
                check_limits("S2", info)
                start = page.evaluate(ARRIVE, "t15")
                results["S2 старт"] = start
                check("S2", start["animating"] and start["animFront"],
                      "длинное движение не началось: %r/%r"
                      % (start["animating"], start["animFront"]))
                page.wait_for_timeout(120)
                rec = press_target("S2", "moving")
                one_action("S2", rec, rec["picked"]["id"] if rec else "?")
                page.evaluate(SETTLE, 30000)
                page.wait_for_timeout(200)
                fin = page.evaluate(FINAL)
                results["S2 итог"] = fin
                check_after("S2", fin, ["t15"])
                check_hits("S2", fin)
                check("S2", "t15" in fin["arrived"],
                      "приезд машины t15 не записан: %r" % (fin["arrived"][:4],))

                # ===== S3: касание по движущейся карточке (длинное) =====
                info = scenario()
                results["S3 база"] = info
                check_limits("S3", info)
                start = page.evaluate(ARRIVE, "t15")
                check("S3", start["animating"], "длинное движение не началось")
                page.wait_for_timeout(120)
                rec = press_target("S3", "moving", touch=True)
                one_action("S3", rec, rec["picked"]["id"] if rec else "?")
                if rec and rec["down"]:
                    check("S3", rec["down"]["type"] == "touch",
                          "нажатие пришло как %r, а не касание" % rec["down"]["type"])
                page.evaluate(SETTLE, 30000)
                page.wait_for_timeout(200)
                fin = page.evaluate(FINAL)
                results["S3 итог"] = fin
                check_after("S3", fin, ["t15"])

                # ===== S4: правка без смены порядка движение не запускает =====
                scenario()
                idle = page.evaluate("""() => {
                  state.logs.push({id:'idle_extra', truckId:'t1', volume:7,
                    timestamp: Date.now() - 500000, shiftId:'s'});
                  renderAll();
                  const cards = Array.prototype.slice.call(
                    document.querySelectorAll('#trucksLineList .truck-card[data-truck-id]'));
                  return {animating: !!window.__lineAnimating,
                    moved: cards.filter(function(c) {
                      return getComputedStyle(c).transform !== 'none'; }).length,
                    order: cards.map(function(c) { return c.dataset.truckId; }).slice(0, 3)};
                }""")
                results["S4"] = idle
                check("S4", not idle["animating"] and idle["moved"] == 0,
                      "правка без смены порядка запустила движение: %r/%r"
                      % (idle["animating"], idle["moved"]))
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
    for key in sorted(results):
        if key.startswith(("S1 ", "S2 ", "S3 ")) and key.split(" ")[-1] in ("moving",):
            print("  ", key, "=", json.dumps(results[key], ensure_ascii=False))
    if "S4" in results:
        print("   S4 =", results["S4"])
    for key in ("S1 итог", "S2 итог", "S3 итог"):
        if key not in results:
            continue
        v = results[key]
        print("  ", key, "=", {"cards": v["cards"], "order0": v["order"][:3],
                                "stale": v["stale"][:3], "animClasses": v["animClasses"][:3],
                                "tripsMax": v["tripsMax"], "holding": v["holding"],
                                "hits": v["hits"], "animating": v["animating"],
                                "pending": v["pending"]})
    print("   внешних запросов при загрузке:", len(results["external_boot"]))
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
