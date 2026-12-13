#!/usr/bin/env python3
"""Chromium-регрессия аудита 106, пункт 2: отмена удержания кнопок линии.

Аудит 106, п.2: удержание кнопок карточки («Приехал», «Погрузка», ТТН,
«Больше не приедет») должно отменяться, если жест прерван, а не выполняться
после него.
Проверяем в Chromium 393×852 на локальном http-сервере, без внешней сети и без
API: действия подменены счётчиком, данные — фиктивные (2 машины, 20 и 0 рейсов;
предел сценария — 30 машин по 20 рейсов).

Что проверяется по коду приложения:
  * working-test/source/core/17-trip-actions.js — startHold/cancelHold,
    holdTimer, holdPointerId, holdButton; второй палец распознаётся по
    PointerEvent.isPrimary === false, поэтому между событиями состояние не
    хранится; document-перехват pointerdown/pointerup/pointercancel/
    lostpointercapture/pointerleave
    (pointerleave — только для мыши и только при реальном уходе с кнопки);
  * core/17 — document touchstart/touchmove (отмена при прокрутке > 10 px);
  * core/18-line-ui.js — document pointerdown/pointerup/pointercancel/
    lostpointercapture для заморозки перерисовки линии;
  * working-test/source/features/anim-speeds.js — активная разметка карточки
    (свои onpointerdown/onpointerup с теми же startXHold/cancelHold), поэтому
    проверяются реально отрисованные кнопки, а не только исходники core.

Режимы:
  * по умолчанию — собранная страница index-working-test.html как есть
    (то, что реально отдаётся тестовой линии);
  * --source — та же страница, но модули подставлены из текущих исходников:
    core (17-trip-actions.js, 18-line-ui.js) и features/anim-speeds.js, который
    рисует активную разметку карточки с обработчиками удержания. Сборка при
    этом НЕ выполняется, файлы не пишутся: подмена живёт только в памяти
    http-ответа. Нужен, чтобы проверить правку до сборки (до исправления M-3
    подменялся только core, и правки anim-speeds тест не видел).

Сценарии:
  1) штатное одиночное удержание 800 мс — ровно одно действие (контроль);
  2) раннее отпускание 150 мс — действий нет (контроль);
  3) pointercancel (реальный touchCancel браузера) — действий нет;
  4) lostpointercapture (браузер снял захват указателя) — действий нет;
  5) уход указателя с кнопки (мышь: нажали, увели, отпустили мимо) — нет;
  6) второй указатель: два касания, оба отпущены раньше срока — нет;
  7) два пальца, придержанные дольше срока, — нет действия, и следующее
     обычное касание снова работает;
  8) указатель ходит внутри кнопки по её значкам и подписям (pointerleave от
     дочерних элементов) — удержание не срывается, действие ровно одно;
  9) отмена вибрации: после прерывания серия импульсов удержания прекращается;
 10) все четыре активные кнопки карточки (anim-speeds: «Приехал», «Погрузка»,
     ТТН, «Больше не приедет»): каждая отменяется по pointercancel, и следующий
     жест после отмены снова работает (не блокируется). Если кнопка неожиданно
     выключена, это провал, а не тихий пропуск;
 11) прокрутка: сдвиг пальца больше 10 px отменяет удержание.

Запуск (headless, окно и DISPLAY не нужны; файлы тест не пишет):
  python3 tests/global/hold-cancel-browser.py                  # собранная линия
  python3 tests/global/hold-cancel-browser.py --source         # исходники
  PLAYWRIGHT_CHROMIUM_SANDBOX=0 python3 … --source             # локально, без песочницы
В CI песочница Chromium включена; при необходимости путь к браузеру задаётся
аргументом --chromium.
Код возврата: 0 — все сценарии совпали с ожиданием, 1 — есть провалы.
"""
import argparse
import http.server
import json
import os
import re
import subprocess
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "working-test"
SOURCE = APP / "source"
PAGE_PATH = "/index-working-test.html"
HOLD_MODULES = ("core/17-trip-actions.js", "core/18-line-ui.js")
ANIM_MODULE = "features/anim-speeds.js"


def anim_body(bid, built_anim_path):
    """Тело модуля anim-speeds для --source: текущий исходник, а если сборка
    отличается — точечная подмена в собранном файле (старый текст из HEAD)."""
    new = (SOURCE / ANIM_MODULE).read_text()
    if built_anim_path.exists():
        built = built_anim_path.read_text()
        old = git_head_text("working-test/source/" + ANIM_MODULE)
        if old is not None and old in built:
            body = built.replace(old, new)
            print("  anim-speeds: точечная подмена в собранном модуле")
            return body
        if new in built:
            print("  anim-speeds: сборка уже совпадает с исходником")
            return built
        print("  anim-speeds: сборка расходится с исходником, взят исходник целиком")
    if "</script" in new:
        raise SystemExit("в features/anim-speeds.js есть '</script' — "
                         "inline-подмена невозможна")
    return new

HOLD_MS = 500          # settings.holdArrive по умолчанию, 0.5 с
WAIT_AFTER_MS = 900    # заведомо дольше удержания
EARLY_MS = 150         # раннее отпускание

# Фиктивная линия: 2 машины, у первой 20 рейсов (предел — 30×20), у второй 0.
FIX = """(() => {
  hasPermission=()=>true; hasTabAccess=()=>true; permissionsLoaded=true;
  document.body.setAttribute('data-perms-ready','1');
  const overlay=document.getElementById('authOverlay'); if(overlay) overlay.style.display='none';
  settings.holdArrive=0.5; settings.holdLoad=0.5; settings.holdTtn=0.5;
  settings.holdNoReturn=0.5; settings.holdVib=0;
  isScrolling=false; touchStartY=0; touchStartX=0;
  state.shift={id:'s',objectId:'o',objectName:'Объект',startDate:'13.12.2026'};
  state.trucks=[
    {id:'t1',brand:'Мерседес',number:'к670хм199',defaultVol:12,isGAI:false},
    {id:'t2',brand:'Камаз',number:'м112ор178',defaultVol:15,isGAI:false}
  ];
  const now=Date.now();
  state.logs=[];
  for(let i=0;i<20;i++) state.logs.push({id:'l1_'+i,truckId:'t1',volume:12,
    timestamp:now-(20-i)*25*60000,shiftId:'s'});
  state.truckStatus={
    t1:{onLine:true,shiftId:'s',cycleRevision:1,ttnRevision:0},
    t2:{onLine:true,shiftId:'s',cycleRevision:1,ttnRevision:0}
  };
  document.querySelectorAll('.container').forEach(x=>x.style.display='block');
  document.querySelectorAll('.tab-content').forEach(x=>x.classList.remove('active'));
  const tab=document.getElementById('tab-line');
  if(tab){tab.classList.add('active');tab.style.display='block';
    document.querySelectorAll('.tab-content').forEach(x=>{if(x!==tab)x.style.display='none';});}
  renderLine();
  return true;
})()"""

# Машина уже «Приехала»: тогда активна и кнопка «Погрузка» (btn-quick).
ARRIVED = """(() => {
  state.truckStatus.t1.arriveStatus=true; state.truckStatus.t1.arriveTimestamp=Date.now();
  state.truckStatus.t1.lastLoadTimestamp=0;
  renderLine(); return true;
})()"""

# Инструментовка: подменяем только исполнение действия (фейк-счётчик), ставим
# датчик вибрации и свои слушатели-датчики, чтобы видеть, какие события пришли.
INSTRUMENT = """(() => {
  if (typeof window.executeAction !== 'function') return 'executeAction не найден';
  window.__holdProbe = window.__holdProbe || {actions: [], events: [], vib: []};
  window.__holdProbe.actions = [];
  window.__holdProbe.events = [];
  window.__holdProbe.vib = [];
  window.executeAction = (type, id) => {
    window.__holdProbe.actions.push({type, id, at: Date.now()});
  };
  if (!window.__holdProbe.vibWired) {
    window.__holdProbe.vibWired = true;
    // navigator.vibrate в headless ничего не делает, поэтому считаем вызовы.
    const orig = navigator.vibrate ? navigator.vibrate.bind(navigator) : null;
    navigator.vibrate = (pattern) => {
      window.__holdProbe.vib.push({pattern, at: Date.now()});
      if (orig) return orig(pattern);
      return true;
    };
  }
  if (!window.__holdProbe.listening) {
    window.__holdProbe.listening = true;
    ['pointerdown','pointercancel','lostpointercapture','pointerleave'].forEach(n =>
      document.addEventListener(n, e => {
        const b = document.querySelector('.truck-card[data-truck-id="t1"] .btn-arrive');
        window.__holdProbe.events.push(
          {name: n, cls: (e.target && e.target.className && e.target.className.baseVal !== undefined
                          ? e.target.className.baseVal : (e.target && e.target.className)) || '',
           pointerId: e.pointerId, at: Date.now(),
           inBtn: !!(b && e.target && b.contains(e.target))});
      }, true));
  }
  return 'ok';
})()"""

PROBE = """(() => ({
  actions: (window.__holdProbe && window.__holdProbe.actions) || [],
  events: (window.__holdProbe && window.__holdProbe.events) || [],
  vib: (window.__holdProbe && window.__holdProbe.vib) || []
}))()"""

BUTTON = """(sel) => {
  const b=document.querySelector('.truck-card[data-truck-id="t1"] '+sel);
  if(!b) return null;
  const r=b.getBoundingClientRect();
  return {x: r.left + r.width/2, y: r.top + r.height/2,
          left: r.left, top: r.top, width: r.width, height: r.height,
          children: b.querySelectorAll('*').length,
          disabled: b.disabled === true,
          wired: (b.getAttribute('onpointerdown')||'') +
                 '|' + (b.getAttribute('onpointerup')||'')};
}"""


def build_id():
    return json.loads((APP / "build-manifest.json").read_text())["version"]


def git_head_text(rel):
    """Текст файла из HEAD: он и лежит в собранном модуле сборки."""
    try:
        out = subprocess.run(["git", "-C", str(ROOT), "show", "HEAD:" + rel],
                             capture_output=True, text=True, check=True)
        return out.stdout
    except (OSError, subprocess.CalledProcessError):
        return None


def source_page():
    """index-working-test.html, в котором модуль core собран с текущими
    исходниками двух файлов удержания, а модуль anim-speeds взят из текущего
    features/anim-speeds.js. В памяти, без сборки и без записи файлов.

    Почему подменяются оба модуля (дефект M-3 аудита 106): активную разметку
    карточки с обработчиками удержания рисует именно anim-speeds, а не core.
    Пока --source подменял только core, тест проверял удержание на устаревшей
    сборке anim-speeds и не видел правок этого файла.

    Основной путь — точечная подмена исходников внутри собранных core.js и
    anim-speeds.js (старый текст берётся из HEAD, именно он и попал в сборку):
    остальные файлы модулей остаются ровно такими, какие отдаёт сборка. Если
    точечная подмена невозможна, модуль пересобирается из всех текущих
    исходников, и тогда тест печатает, какие ещё файлы отличаются от сборки."""
    html = (ROOT / "index-working-test.html").read_text()
    tag = re.search(
        r'<script[^>]*src="\./working-test/build/[0-9a-f]+/core\.js"[^>]*></script>',
        html)
    if not tag:
        raise SystemExit("в index-working-test.html не найден тег модуля core")
    anim_tag = re.search(
        r'<script[^>]*src="\./working-test/build/[0-9a-f]+/anim-speeds\.js"[^>]*></script>',
        html)
    if not anim_tag:
        raise SystemExit("в index-working-test.html не найден тег модуля anim-speeds")
    bid = build_id()
    built_path = APP / "build" / bid / "core.js"
    built_anim_path = APP / "build" / bid / "anim-speeds.js"

    if built_path.exists():
        built = built_path.read_text()
        body, done, surgical = built, [], True
        for rel in HOLD_MODULES:
            new = (SOURCE / rel).read_text()
            old = git_head_text("working-test/source/" + rel)
            if old is not None and old in body:
                body = body.replace(old, new)
                done.append(rel)
            elif new in body:
                done.append(rel)          # сборка уже совпадает с исходником
            else:
                surgical = False
                break
        if surgical:
            if "</script" in body:
                raise SystemExit("в исходниках core есть '</script' — inline-подмена невозможна")
            print("РЕЖИМ: --source, сборка", bid, "(точечная подмена в собранном core.js)")
            print("  из исходников взяты:", done)
            return (html.replace(tag.group(0), "<script>\n" + body + "\n</script>")
                        .replace(anim_tag.group(0),
                                 "<script>\n" + anim_body(bid, built_anim_path)
                                 + "\n</script>"))

    # Резервный путь: модуль core из всех текущих исходников.
    spec = json.loads((APP / "modules.json").read_text())
    module = next((m for m in spec["modules"] if m["name"] == "core"), None)
    if not module or "sources" not in module:
        raise SystemExit("в modules.json модуль core собран не из sources")
    body = "".join((SOURCE / p).read_text() for p in module["sources"])
    if "</script" in body:
        raise SystemExit("в исходниках core есть '</script' — inline-подмена невозможна")
    print("РЕЖИМ: --source, сборка", bid, "(модуль core пересобран из исходников)")
    if built_path.exists():
        built = built_path.read_text()
        stale = [p for p in module["sources"] if (SOURCE / p).read_text() not in built]
        print("  отличаются от сборки:", stale or "нет")
    return (html.replace(tag.group(0), "<script>\n" + body + "\n</script>")
                .replace(anim_tag.group(0),
                         "<script>\n" + anim_body(bid, built_anim_path) + "\n</script>"))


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


SETTLE = """(sel) => {
  const b=document.querySelector('.truck-card[data-truck-id="t1"] '+(sel||'.btn-arrive'));
  if(!b) return null;
  const r=b.getBoundingClientRect();
  return [r.left, r.top, r.width, r.height];
}"""


def wait_settled(page, sel=".btn-arrive", timeout_ms=6000):
    """Ждём конца входной анимации карточки (FLIP/arrive): иначе кнопка едет
    под неподвижным курсором, и pointerleave срабатывает по-настоящему."""
    previous, stable, waited = None, 0, 0
    while waited < timeout_ms:
        current = page.evaluate(SETTLE, sel)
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


def touch(cdp, kind, points):
    cdp.send("Input.dispatchTouchEvent", {"type": kind, "touchPoints": points})


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--source", action="store_true",
                        help="подставить модуль core из исходников (без сборки)")
    parser.add_argument("--chromium", default=None,
                        help="путь к исполняемому файлу Chromium (по умолчанию — из Playwright)")
    args = parser.parse_args()
    sandbox = os.environ.get("PLAYWRIGHT_CHROMIUM_SANDBOX", "1") != "0"

    page_override = source_page() if args.source else None
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(page_override))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    failures, results = [], {}
    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(executable_path=args.chromium, headless=True,
                                           chromium_sandbox=sandbox)
            try:
                context = browser.new_context(viewport={"width": 393, "height": 852},
                                              device_scale_factor=3, is_mobile=True,
                                              has_touch=True, service_workers="block")
                page = context.new_page()
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.goto(f"http://127.0.0.1:{server.server_port}{PAGE_PATH}",
                          wait_until="domcontentloaded")
                page.wait_for_timeout(2500)
                page.evaluate(FIX)
                page.wait_for_timeout(400)
                if page.evaluate(INSTRUMENT) != "ok":
                    raise AssertionError("инструментовка не удалась: "
                                         + str(page.evaluate(INSTRUMENT)))
                cdp = context.new_cdp_session(page)

                def reset(arrived=False):
                    page.evaluate(FIX)
                    if arrived:
                        page.evaluate(ARRIVED)
                    page.evaluate(INSTRUMENT)
                    results.setdefault("settled", [])
                    settled = wait_settled(page)
                    if not settled:
                        results["settled"].append("анимация карточки не успокоилась")
                    page.wait_for_timeout(100)

                def probe():
                    return page.evaluate(PROBE)

                def button(sel=".btn-arrive"):
                    box = page.evaluate(BUTTON, sel)
                    if not box:
                        raise AssertionError("кнопка " + sel + " не отрисована")
                    return box

                def center(sel=".btn-arrive"):
                    box = button(sel)
                    if "Hold" not in box["wired"] or "cancelHold" not in box["wired"]:
                        raise AssertionError("кнопка " + sel + " без фактических "
                                             "обработчиков удержания: " + repr(box["wired"]))
                    return box["x"], box["y"]

                # 1. Штатное одиночное удержание: ровно одно действие.
                reset()
                x, y = center()
                touch(cdp, "touchStart", [{"x": x, "y": y, "id": 1}])
                page.wait_for_timeout(800)
                touch(cdp, "touchEnd", [])
                page.wait_for_timeout(200)
                p = probe()
                results["normal"] = len(p["actions"])
                if results["normal"] != 1:
                    failures.append("штатное удержание 800 мс дало "
                                    + str(results["normal"]) + " действий вместо одного")

                # 2. Раннее отпускание: действия быть не должно (контроль).
                reset()
                x, y = center()
                touch(cdp, "touchStart", [{"x": x, "y": y, "id": 1}])
                page.wait_for_timeout(EARLY_MS)
                touch(cdp, "touchEnd", [])
                page.wait_for_timeout(WAIT_AFTER_MS)
                p = probe()
                results["early"] = len(p["actions"])
                if results["early"] != 0:
                    failures.append("раннее отпускание 150 мс всё равно выполнило действие "
                                    + str(results["early"]) + " раз")

                # 3. pointercancel: браузер отменил касание (жест/система).
                reset()
                x, y = center()
                touch(cdp, "touchStart", [{"x": x, "y": y, "id": 1}])
                page.wait_for_timeout(EARLY_MS)
                touch(cdp, "touchCancel", [])
                page.wait_for_timeout(WAIT_AFTER_MS)
                p = probe()
                results["cancel_actions"] = len(p["actions"])
                results["cancel_events"] = [e["name"] for e in p["events"]]
                if "pointercancel" not in results["cancel_events"]:
                    failures.append("сценарий pointercancel: браузер не прислал pointercancel, "
                                    "проверка недостоверна")
                if results["cancel_actions"] != 0:
                    failures.append("после pointercancel удержание не отменено: действие "
                                    "выполнилось " + str(results["cancel_actions"]) + " раз")

                # 4. lostpointercapture: браузер снимает захват указателя
                #    (жест отдан системе). Ставим захват штатным API и снимаем
                #    его — приложение обязано прекратить удержание, иначе
                #    действие выполнится без пальца на кнопке.
                reset()
                x, y = center()
                page.mouse.move(x, y)
                page.mouse.down()
                page.wait_for_timeout(EARLY_MS)
                released = page.evaluate("""() => {
                  const b=document.querySelector('.truck-card[data-truck-id="t1"] .btn-arrive');
                  const down=window.__holdProbe.events.filter(e=>e.name==='pointerdown');
                  const pid=down.length?down[down.length-1].pointerId:null;
                  if(!b||pid==null) return null;
                  b.setPointerCapture(pid); return pid;
                }""")
                # Захват вступает в силу перед следующим событием указателя.
                page.mouse.move(x + 1, y)
                page.wait_for_timeout(80)
                page.evaluate("""(pid) => {
                  const b=document.querySelector('.truck-card[data-truck-id="t1"] .btn-arrive');
                  if(b && pid!=null && b.hasPointerCapture(pid)) b.releasePointerCapture(pid);
                }""", released)
                page.mouse.move(x + 2, y)
                page.wait_for_timeout(WAIT_AFTER_MS)
                p = probe()
                results["lostcapture_actions"] = len(p["actions"])
                results["lostcapture_events"] = [e["name"] for e in p["events"]]
                results["lostcapture_released"] = released
                page.mouse.up()
                if "lostpointercapture" not in results["lostcapture_events"]:
                    failures.append("сценарий lostpointercapture: браузер не прислал событие, "
                                    "проверка недостоверна (release=" + repr(released) + ")")
                if results["lostcapture_actions"] != 0:
                    failures.append("после lostpointercapture удержание не отменено: действие "
                                    "выполнилось " + str(results["lostcapture_actions"]) + " раз")

                # 5. Уход указателя с кнопки: нажали, увели, отпустили мимо.
                reset()
                x, y = center()
                page.mouse.move(x, y)
                page.mouse.down()
                page.wait_for_timeout(100)
                page.mouse.move(10, 780, steps=8)
                page.mouse.up()
                page.wait_for_timeout(WAIT_AFTER_MS)
                p = probe()
                results["leave_actions"] = len(p["actions"])
                results["leave_events"] = [e["name"] for e in p["events"]]
                if results["leave_actions"] != 0:
                    failures.append("после ухода указателя с кнопки удержание не отменено: "
                                    "действие выполнилось " + str(results["leave_actions"]) + " раз")

                # 6. Второй указатель: два касания кнопки, оба отпущены раньше
                #    срока — ни одного действия.
                reset()
                x, y = center()
                touch(cdp, "touchStart", [
                    {"x": x - 8, "y": y, "id": 1},
                    {"x": x + 8, "y": y, "id": 2},
                ])
                page.wait_for_timeout(EARLY_MS)
                touch(cdp, "touchEnd", [])
                page.wait_for_timeout(WAIT_AFTER_MS)
                p = probe()
                results["second_actions"] = len(p["actions"])
                if results["second_actions"] != 0:
                    failures.append("второй указатель: после отпускания обоих касаний "
                                    "осталось действие " + str(results["second_actions"]) + " раз")

                # 7. Два пальца на кнопке, придержанные дольше срока: действия
                #    быть не должно, и следующее обычное касание работает.
                reset()
                x, y = center()
                touch(cdp, "touchStart", [
                    {"x": x - 8, "y": y, "id": 1},
                    {"x": x + 8, "y": y, "id": 2},
                ])
                page.wait_for_timeout(800)
                held = len(probe()["actions"])
                touch(cdp, "touchEnd", [])
                page.wait_for_timeout(WAIT_AFTER_MS)
                p = probe()
                results["two_fingers_held"] = {"while_held": held,
                                               "after_release": len(p["actions"])}
                if held != 0 or len(p["actions"]) != 0:
                    failures.append("два пальца, придержанные 800 мс, дали действие: "
                                    + str(held) + " пока держали, "
                                    + str(len(p["actions"])) + " после отпускания")
                x, y = center()
                touch(cdp, "touchStart", [{"x": x, "y": y, "id": 1}])
                page.wait_for_timeout(800)
                touch(cdp, "touchEnd", [])
                page.wait_for_timeout(200)
                after = len(probe()["actions"])
                results["two_fingers_next"] = after
                if after != 1:
                    failures.append("после двух пальцев обычное удержание дало "
                                    + str(after) + " действий вместо одного")

                # 8. Указатель ходит внутри кнопки по её значкам и подписям:
                #    pointerleave от дочерних элементов не должен срывать
                #    удержание. Кнопка «Приехал» уже нажата — у неё две подписи.
                #    reset() ждёт конца входной анимации карточки: пока карточка
                #    едет, кнопка уходит из-под курсора и pointerleave законен.
                reset(arrived=True)
                box = button(".btn-arrive")
                if box["children"] < 1:
                    failures.append("сценарий «уход по дочерним элементам»: у кнопки "
                                    "нет дочерних элементов, проверка недостоверна")
                else:
                    x = box["left"] + box["width"] / 2
                    y_mid = box["top"] + box["height"] * 0.7
                    y_top = box["top"] + box["height"] * 0.3
                    page.mouse.move(x, y_mid)
                    page.mouse.down()
                    page.wait_for_timeout(EARLY_MS)
                    page.mouse.move(x, y_top, steps=6)
                    page.mouse.move(x + 2, y_mid, steps=6)
                    page.wait_for_timeout(700)
                    page.mouse.up()
                    page.wait_for_timeout(200)
                    p = probe()
                    inner = [e["name"] for e in p["events"]
                             if e["name"] == "pointerleave" and e["inBtn"]]
                    results["inside_button"] = {"actions": len(p["actions"]),
                                                "inner_leaves": len(inner)}
                    if not inner:
                        failures.append("сценарий «уход по дочерним элементам»: "
                                        "pointerleave от детей кнопки не приходил, "
                                        "проверка недостоверна")
                    if len(p["actions"]) != 1:
                        failures.append("уход указателя по дочерним элементам кнопки сломал "
                                        "удержание: " + str(len(p["actions"]))
                                        + " действий вместо одного")

                # 9. Отмена вибрации: серия импульсов удержания (каждые 120 мс)
                #    должна прекратиться сразу после прерывания жеста.
                reset()
                page.evaluate("() => { settings.holdVib=25; settings.hapticArrive=true;"
                              " settings.hapticHold=true; }")
                x, y = center()
                touch(cdp, "touchStart", [{"x": x, "y": y, "id": 1}])
                page.wait_for_timeout(EARLY_MS)
                before = len(probe()["vib"])
                touch(cdp, "touchCancel", [])
                page.wait_for_timeout(120)
                after_cancel = len(probe()["vib"])
                page.wait_for_timeout(500)
                final = probe()
                results["vib_before_cancel"] = before
                results["vib_after_cancel"] = after_cancel
                results["vib_final"] = len(final["vib"])
                results["vib_actions"] = len(final["actions"])
                if before < 1:
                    failures.append("отмена вибрации: удержание вообще не вибрировало, "
                                    "проверка недостоверна")
                if results["vib_final"] > results["vib_after_cancel"]:
                    failures.append("после прерывания удержания вибрация продолжилась: "
                                    + str(results["vib_after_cancel"]) + " → "
                                    + str(results["vib_final"]) + " импульсов")
                if results["vib_actions"] != 0:
                    failures.append("после прерывания удержания всё равно выполнилось действие")

                # 10. Все четыре активные кнопки карточки (разметка
                #    anim-speeds): «Приехал», «Погрузка», ТТН, «Больше не
                #    приедет». Каждая отменяется по pointercancel, и следующий
                #    жест после отмены снова работает (отмена не блокирует
                #    удержание). Кнопка, неожиданно оказавшаяся выключенной, —
                #    провал: молча пропускать нельзя, иначе покрытие тихо
                #    сокращается до трёх кнопок из четырёх.
                results["buttons"] = {}
                for sel, arrived in ((".btn-arrive", False), (".btn-quick", True),
                                     (".btn-ttn", False), (".btn-no-return", False)):
                    reset(arrived=arrived)
                    box = button(sel)
                    results["buttons"][sel] = {"wired": box["wired"],
                                               "disabled": box["disabled"]}
                    if box["disabled"]:
                        failures.append("кнопка " + sel + " выключена на активной фикстуре: "
                                        "проверить отмену удержания невозможно")
                        continue
                    if "Hold" not in box["wired"] or "cancelHold" not in box["wired"]:
                        failures.append("кнопка " + sel + " без обработчиков удержания: "
                                        + repr(box["wired"]))
                        continue
                    results["buttons"][sel]["checked"] = True
                    x, y = box["x"], box["y"]
                    touch(cdp, "touchStart", [{"x": x, "y": y, "id": 1}])
                    page.wait_for_timeout(EARLY_MS)
                    touch(cdp, "touchCancel", [])
                    page.wait_for_timeout(WAIT_AFTER_MS)
                    cancelled = len(probe()["actions"])
                    results["buttons"][sel]["cancelled_actions"] = cancelled
                    if cancelled != 0:
                        failures.append("кнопка " + sel + " после pointercancel всё равно "
                                        "выполнила действие " + str(cancelled) + " раз")
                    # Последующий жест после отмены: штатное удержание работает.
                    x, y = center(sel)
                    touch(cdp, "touchStart", [{"x": x, "y": y, "id": 1}])
                    page.wait_for_timeout(800)
                    touch(cdp, "touchEnd", [])
                    page.wait_for_timeout(200)
                    after = len(probe()["actions"])
                    results["buttons"][sel]["after_cancel_actions"] = after
                    if after != 1:
                        failures.append("кнопка " + sel + ": после отмены следующий жест дал "
                                        + str(after) + " действий вместо одного")

                # 11. Прокрутка: сдвиг пальца больше 10 px отменяет удержание.
                reset()
                x, y = center()
                touch(cdp, "touchStart", [{"x": x, "y": y, "id": 1}])
                page.wait_for_timeout(120)
                for dy in (6, 14, 26):
                    touch(cdp, "touchMove", [{"x": x, "y": y + dy, "id": 1}])
                    page.wait_for_timeout(60)
                touch(cdp, "touchEnd", [])
                page.wait_for_timeout(WAIT_AFTER_MS)
                p = probe()
                results["scroll_actions"] = len(p["actions"])
                if results["scroll_actions"] != 0:
                    failures.append("прокрутка: после сдвига пальца удержание не отменено, "
                                    "действие выполнилось " + str(results["scroll_actions"]) + " раз")

                if errors:
                    failures.append("pageerror: " + repr(errors[:3]))
            finally:
                browser.close()
    finally:
        server.shutdown()

    for problem in failures:
        print("ПРОВАЛ:", problem)
    print("ИТОГ:", "OK" if not failures else f"{len(failures)} провалов (RED)")
    for k in sorted(results):
        print("  ", k, "=", results[k])
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
