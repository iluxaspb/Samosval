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
      запросов 0, предел 30×20 до и после каждого сценария.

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
FIX = """({n, m, shake}) => {
  try { localStorage.setItem('wt_anim_speeds_v1',
    JSON.stringify({overall:1, fill:1, shake:shake, wave:1})); } catch(e) {}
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

# Машина уже «Приехала»: активна кнопка «Погрузка» (btn-quick).
ARRIVE_ONE = """(id) => {
  const st = state.truckStatus[id] || {};
  state.truckStatus[id] = Object.assign({}, st, {arriveStatus:'09:00',
    arriveBy:'Оператор', arriveTimestamp:Date.now(), lastLoadTimestamp:0});
  window.__cardJustArrived = null; window.__cardJustLoaded = null;
  window.renderLine();
  return true;
}"""

# Измерительная обвязка. `executeAction` — момент конца удержания,
# `offlineQueueAction` — граница локальной записи (синхронный двойник без
# журнала/сети/сервера). Наблюдатель тряски ставится отдельно на карточку.
PROBE = """() => {
  window.__h14 = window.__h14 || {q: [], ex: [], downs: [], shakes: [], errors: [],
    ptr: null, shakeMo: null};
  const now = () => +performance.now().toFixed(2);
  if (!window.__h14Wired) {
    window.__h14Wired = true;
    const origExec = executeAction;
    executeAction = function(type, id) {
      window.__h14.ex.push({type: type, id: id, at: now()});
      return origExec.apply(this, arguments);
    };
    offlineQueueAction = function(type, id, intent) {
      window.__h14.q.push({type: type, id: id, at: now(),
        shiftId: intent && intent.shiftId});
      return true;  // двойник локальной записи: ни журнала, ни сети, ни сервера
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
  }
  return true;
}"""

RESET_PROBE = """() => {
  const p = window.__h14;
  p.q.length = 0; p.ex.length = 0; p.downs.length = 0; p.shakes.length = 0;
  p.errors.length = 0; p.ptr = null;
  if (p.shakeMo) { p.shakeMo.disconnect(); p.shakeMo = null; }
  return true;
}"""

OBSERVE_SHAKE = """(id) => {
  const p = window.__h14;
  const card = document.querySelector('.truck-card[data-truck-id="' + id + '"]');
  if (!card) return false;
  const now = () => +performance.now().toFixed(2);
  const push = () => p.shakes.push({at: now(),
    shaking: card.classList.contains('shaking'),
    dur: card.style.getPropertyValue('--shake-dur') || ''});
  push();
  const mo = new MutationObserver(push);
  mo.observe(card, {attributes: true, attributeFilter: ['class', 'style']});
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
  const perTruck = {};
  state.logs.forEach(l => { perTruck[l.truckId] = (perTruck[l.truckId] || 0) + 1; });
  const trips = Object.keys(perTruck).map(k => perTruck[k]);
  return {q: window.__h14.q.slice(), ex: window.__h14.ex.slice(),
    ptr: window.__h14.ptr, shakes: window.__h14.shakes.slice(),
    downs: window.__h14.downs.slice(), errors: window.__h14.errors.slice(),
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
                page.on("pageerror", lambda e: errors.append(str(e)))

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

                def prepare(tag, shake, sel, arrived=False):
                    info = page.evaluate(FIX, {"n": TRUCKS, "m": TRIPS,
                                               "shake": shake})
                    if arrived:
                        page.evaluate(ARRIVE_ONE, "t1")
                    page.evaluate(RESET_PROBE)
                    limits(tag + " предел", info)
                    if not wait_settled(page, sel):
                        failures.append(tag + ": карточка не успокоилась, "
                                             "замер недостоверен")
                    page.wait_for_timeout(80)
                    page.evaluate(RESET_PROBE)
                    if page.evaluate(OBSERVE_SHAKE, "t1") is not True:
                        failures.append(tag + ": карточка t1 не найдена для "
                                             "наблюдения тряски")

                def button(tag, sel):
                    box = page.evaluate(BUTTON, {"id": "t1", "sel": sel})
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

                def measure(tag, shake, sel, expect_type, arrived=False):
                    """Одно удержание: 0 до дедлайна, ровно одна команда, замер."""
                    prepare(tag, shake, sel, arrived)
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

                # A1/A4/A8 — «Приехал», обычный темп тряски.
                measure("A1 приехал shake=1", 1, ".btn-arrive", "arrive")
                # A2 — «Приехал», тряска в 4 раза длиннее.
                measure("A2 приехал shake=4", 4, ".btn-arrive", "arrive")
                # A8 — «Приехал», тряска выключена ползунком (0 → минимум 0.2).
                measure("A8 приехал shake=0", 0, ".btn-arrive", "arrive")
                # A9 — «Погрузка» (машина уже приехала).
                measure("A9 погрузка", 1, ".btn-quick", "load", arrived=True)
                # A9 — ТТН.
                measure("A9 ттн", 1, ".btn-ttn", "ttn")
                # A9 — «Больше не приедет»: обёртки с тряской нет.
                measure("A9 не приедет", 1, ".btn-no-return", "no-return")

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
