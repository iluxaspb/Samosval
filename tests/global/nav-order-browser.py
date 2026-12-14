#!/usr/bin/env python3
"""Аудит 106, пункт 32: нижнее меню — признак прокрутки и видимость выбранной вкладки.

Проверяется настоящий Chromium (только headless=True, без DISPLAY и WAYLAND_DISPLAY;
окна запрещены решением владельца 14.12 22:26) на вымышленных локальных данных:
  * в настоящем #bottomNav 8 статических кнопок из shell.html, нет #nav-chat и
    navChatBadge; меню остаётся скроллером;
  * старт без настройки (табель первым) и сброс через nav-sort.js (DEFAULT_ORDER
    без табеля, остальные кнопки в конец) различаются и оба показывают выбранный
    табель целиком;
  * switchTab(name, null) и переходы из лобби оставляют ровно одну подсветку для
    раздела с существующей доступной кнопкой; в чате своей кнопки нет;
  * отказ загрузки админки возвращает прежний раздел, а уход с админки во время
    загрузки не возвращает человека насильно; восстановление обычной вкладки
    через core/56-last-tab.js происходит только после data-perms-ready;
  * выбранная кнопка целиком внутри видимой полосы (допуск 0.5 px) после выбора,
    восстановления, смены порядка, размеров и появления/скрытия кнопок;
  * признак прокрутки справа виден при скрытой правой части, скрыт у правого края
    и без переполнения, не перекрывает текст и нажатия, не создаёт прокрутку;
  * намеренная ручная прокрутка не сбрасывается повторами прав и safeApply 700 мс;
  * ширина 320/360/393x852/430, узкий и широкий набор, без прав админа и с ними;
  * Tab, касание, колесо, нажатие по признаку и нативный свайп от края проверяются
    раздельно; высота 56 px; body.kb-open скрывает меню и признак, затем восстановление;
  * кнопка плагина вставляется перед «Архивом», переставляется в конец, активная
    вкладка не сбрасывается и не уходит за край, наблюдатели не зацикливаются;
  * ошибок страницы/консоли/модулей 0, внешних запросов 0, сорванных локальных 0.

Режимы:
  * --source (по умолчанию) — страница канала с актуальными core (modules.json),
    features/nav-sort.js и styles/style-04.css на своих местах;
  * --built — собранная страница как есть (без подмен);
  * --from <каталог> — копия working-test/source для RED (как --source);
  * --headless — без окна (режим по умолчанию; явный headless=True);
  * --shots <каталог> — снимки запуска.

Запуск:
  env -u DISPLAY -u WAYLAND_DISPLAY PATH=/home/iluxa/.hermes/tools/node-26.12.1-linux-x64/bin:$PATH \
    PLAYWRIGHT_NODEJS_PATH=/home/iluxa/.hermes/tools/node-26.12.1-linux-x64/bin/node \
    python3 tests/global/nav-order-browser.py --source --headless --shots <каталог>
Код возврата: 0 — все проверки прошли, 1 — есть провалы.
"""
import argparse
import hashlib
import http.server
import json
import os
import re
import tempfile
import threading
import urllib.parse
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "working-test"
SOURCE = APP / "source"
PAGE_PATH = "/index-working-test.html"
STYLE_FILE = "styles/style-04.css"
FEATURE_MODULES = ("features/nav-sort.js",)
STATIC_IDS = [
    "nav-tabel-v2", "nav-line", "nav-report", "nav-archive",
    "nav-trucks", "nav-analytics", "nav-admin", "nav-backup",
]
DEFAULT_ORDER_IDS = [
    "nav-line", "nav-report", "nav-archive", "nav-trucks",
    "nav-analytics", "nav-admin", "nav-backup",
]
ORDER_KEY = "wt_nav_order_v2"

FIXTURE = r"""({delay}) => {
  hasPermission = () => true;
  hasTabAccess = () => true;
  permissionsLoaded = true;
  currentUserRole = 'admin';
  currentUserStatus = 'active';
  currentUid = 'p32_user';
  currentEmail = 'p32@example.test';
  isNasRuntime = () => false;
  state.objects = [{id:'o', name:'Объект', startDate:'15.12.2026'}];
  state.shift = {id:'s', objectId:'o', objectName:'Объект', startDate:'15.12.2026',
    workShift:'day', isActive:true};
  state.trucks = [];
  state.logs = [];
  state.users = [];
  state.truckStatus = {};
  state.archive = [];
  state.restoredShifts = [];
  state.plugins = [];
  document.body.classList.remove('kb-open');
  const navEl = document.getElementById('bottomNav');
  if (navEl) navEl.style.display = 'flex';
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  for (const id of ['pendingScreen', 'disabledScreen']) {
    const el = document.getElementById(id);
    if (el) el.style.display = 'none';
  }
  const header = document.getElementById('mainHeader');
  if (header) header.style.display = 'block';
  document.querySelectorAll('.container').forEach(x => { x.style.display = 'block'; });
  if (!delay) {
    document.body.setAttribute('data-perms-ready', '1');
    if (typeof updateNavUI === 'function') updateNavUI();
  }
  return {
    buttons: [...document.querySelectorAll('#bottomNav .nav-btn')].map(b => b.id),
    hasNav: !!document.getElementById('bottomNav'),
    hasChat: !!document.getElementById('nav-chat'),
    hasBadge: !!document.getElementById('navChatBadge'),
    permsReady: document.body.getAttribute('data-perms-ready'),
  };
}"""

NAV_INFO = r"""() => {
  const nav = document.getElementById('bottomNav');
  if (!nav) return {exists: false};
  const nr = nav.getBoundingClientRect();
  const cs = getComputedStyle(nav);
  const buttons = [...nav.querySelectorAll('.nav-btn')].map(b => {
    const r = b.getBoundingClientRect();
    const bcs = getComputedStyle(b);
    const visible = bcs.display !== 'none' && bcs.visibility !== 'hidden'
      && r.width > 0 && r.height > 0 && !b.classList.contains('perm-blocked')
      && !b.classList.contains('hidden') && !b.hidden;
    return {id: b.id, active: b.classList.contains('active'), visible,
      left: r.left, right: r.right, top: r.top, bottom: r.bottom,
      width: r.width, height: r.height, display: bcs.display};
  });
  const active = buttons.filter(b => b.active);
  const hint = document.getElementById('navScrollHint');
  const hr = hint ? hint.getBoundingClientRect() : null;
  const hcs = hint ? getComputedStyle(hint) : null;
  const hintVisible = !!hint && !hint.hidden && hcs.display !== 'none'
    && hcs.visibility !== 'hidden' && parseFloat(hcs.opacity || '1') > 0
    && hr.width > 0 && hr.height > 0;
  return {
    exists: true, w: innerWidth, h: innerHeight,
    rect: {left: nr.left, right: nr.right, top: nr.top, bottom: nr.bottom,
      width: nr.width, height: nr.height},
    clientWidth: nav.clientWidth, scrollWidth: nav.scrollWidth, scrollLeft: nav.scrollLeft,
    maxScroll: Math.max(0, nav.scrollWidth - nav.clientWidth),
    visibleRight: nr.left + nav.clientWidth,
    overflow: nav.scrollWidth > nav.clientWidth + 1,
    hiddenRight: nav.scrollWidth > nav.clientWidth + 1
      && nav.scrollLeft + nav.clientWidth < nav.scrollWidth - 1,
    display: cs.display, visibility: cs.visibility,
    buttons, activeIds: active.map(b => b.id),
    hintExists: !!hint, hintVisible, hintHiddenAttr: hint ? hint.hidden : null,
    hintRect: hr ? {left: hr.left, right: hr.right, top: hr.top, bottom: hr.bottom,
      width: hr.width, height: hr.height} : null,
    hintDisplay: hcs ? hcs.display : null, hintVisibility: hcs ? hcs.visibility : null,
    bodyClass: document.body.className,
    scrollX: window.scrollX, scrollY: window.scrollY,
    docScrollWidth: document.documentElement.scrollWidth,
    docClientWidth: document.documentElement.clientWidth,
    activeTabs: [...document.querySelectorAll('.tab-content.active')].map(e => e.id),
    navTexts: [...nav.querySelectorAll('.nav-btn')].map(b => ({
      id: b.id, text: (b.querySelector('.nav-text') || {}).textContent || ''}))
  };
}"""

HINT_OVERLAP = r"""() => {
  const nav = document.getElementById('bottomNav');
  const hint = document.getElementById('navScrollHint');
  if (!nav || !hint || hint.hidden) return {noHint: true};
  const nr = nav.getBoundingClientRect();
  const bandRight = nr.left + nav.clientWidth;
  const bandLeft = nr.left;
  const hr = hint.getBoundingClientRect();
  const overlaps = [];
  const hits = [];
  for (const b of nav.querySelectorAll('.nav-btn')) {
    const br = b.getBoundingClientRect();
    const bcs = getComputedStyle(b);
    if (bcs.display === 'none' || br.width <= 0) continue;
    const bl = Math.max(br.left, bandLeft), brr = Math.min(br.right, bandRight);
    const bt = Math.max(br.top, nr.top), bb = Math.min(br.bottom, nr.bottom);
    if (brr > bl + 0.01 && bb > bt + 0.01) {
      const ix = Math.min(hr.right, brr) - Math.max(hr.left, bl);
      const iy = Math.min(hr.bottom, bb) - Math.max(hr.top, bt);
      if (ix > 0.01 && iy > 0.01) overlaps.push({id: b.id, type: 'button', ix, iy});
      const cx = (bl + brr) / 2, cy = (bt + bb) / 2;
      const el = document.elementFromPoint(cx, cy);
      hits.push({id: b.id, ok: !!el && (el === b || b.contains(el))});
    }
    for (const node of b.querySelectorAll('.nav-icon,.nav-text')) {
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const r of range.getClientRects()) {
        const rl = Math.max(r.left, bandLeft), rr = Math.min(r.right, bandRight);
        const rt = Math.max(r.top, nr.top), rb = Math.min(r.bottom, nr.bottom);
        if (rr <= rl + 0.01 || rb <= rt + 0.01) continue;
        const ix = Math.min(hr.right, rr) - Math.max(hr.left, rl);
        const iy = Math.min(hr.bottom, rb) - Math.max(hr.top, rt);
        if (ix > 0.01 && iy > 0.01)
          overlaps.push({id: b.id, type: 'text', text: node.textContent, ix, iy});
      }
    }
  }
  return {noHint: false, overlaps, hits, bandLeft, bandRight,
    hintRect: {left: hr.left, right: hr.right, top: hr.top, bottom: hr.bottom},
    navRect: {left: nr.left, right: nr.right, top: nr.top, bottom: nr.bottom},
    docScrollWidth: document.documentElement.scrollWidth,
    docClientWidth: document.documentElement.clientWidth};
}"""


def build_core_body(base_dir=None):
    spec = json.loads((APP / "modules.json").read_text())
    modules = {m["name"]: m for m in spec["modules"]}
    root = Path(base_dir) if base_dir else SOURCE
    return "".join((root / p).read_text(encoding="utf-8") for p in modules["core"]["sources"])


def source_page(base_dir=None):
    root = Path(base_dir) if base_dir else SOURCE
    html = (ROOT / "index-working-test.html").read_text(encoding="utf-8")
    digests = []

    def replace_script(tag_html, body, label):
        if "</script" in body.lower():
            raise SystemExit("в исходнике %s есть </script — inline-подмена невозможна" % label)
        return "<script>\n" + body + "\n</script>"

    tag = re.search(r'<script[^>]*src="\./working-test/build/[0-9a-f]+/core\.js"[^>]*></script>', html)
    if not tag:
        raise SystemExit("в index-working-test.html не найден тег модуля core")
    core_raw = build_core_body(base_dir).encode("utf-8")
    digests.append({"file": "core (modules.json)", "sha256": hashlib.sha256(core_raw).hexdigest(),
                    "bytes": len(core_raw)})
    html = html.replace(tag.group(0), replace_script(tag.group(0), core_raw.decode("utf-8"), "core"))

    for module in FEATURE_MODULES:
        name = module.rsplit("/", 1)[-1]
        tag = re.search(r'<script[^>]*src="\./working-test/build/[0-9a-f]+/%s"[^>]*></script>' % re.escape(name), html)
        if not tag:
            raise SystemExit("в index-working-test.html не найден тег модуля " + name)
        raw = (root / module).read_bytes()
        digests.append({"file": module, "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)})
        html = html.replace(tag.group(0), replace_script(tag.group(0), raw.decode("utf-8"), module))

    shell = (root / "shell.html").read_text(encoding="utf-8")
    shell_raw = shell.encode("utf-8")
    digests.append({"file": "shell.html (меню)", "sha256": hashlib.sha256(shell_raw).hexdigest(),
                    "bytes": len(shell_raw)})
    nav_re = re.compile(r'<nav id="bottomNav">[\s\S]*?</nav>(?:\s*<button id="navScrollHint"[\s\S]*?</button>)?')
    shell_nav = nav_re.search(shell)
    built_nav = nav_re.search(html)
    if not shell_nav or not built_nav:
        raise SystemExit("в shell.html или index-working-test.html не найден блок нижнего меню")
    html = html[:built_nav.start()] + shell_nav.group(0) + html[built_nav.end():]

    raw_css = (root / STYLE_FILE).read_bytes()
    css = raw_css.decode("utf-8")
    digests.append({"file": STYLE_FILE, "sha256": hashlib.sha256(raw_css).hexdigest(), "bytes": len(raw_css)})
    if "</style" in css.lower():
        raise SystemExit("в исходнике style-04.css есть </style — inline-подмена невозможна")
    first = html.find("<style")
    close = html.find("</style>", first)
    if first < 0 or close < 0:
        raise SystemExit("в index-working-test.html нет первого блока стилей")
    inner = html[html.find(">", first) + 1:close]
    if "@import" in inner and ".truck-phone-btn" in inner:
        mode = "содержимое первого блока"
        html = html[:html.find(">", first) + 1] + "\n" + css + "\n" + html[close:]
    else:
        mode = "сразу после первого блока"
        html = (html[:close + len("</style>")] + '\n  <style id="source-style-04">\n'
                + css + "\n  </style>" + html[close + len("</style>"):])
    return html, mode, digests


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


def check(failures, name, ok, message=""):
    if not ok:
        failures.append(name + (": " + message if message else ""))


def cdp_touch(cdp, kind, points):
    cdp.send("Input.dispatchTouchEvent", {"type": kind, "touchPoints": points})


def touch_point(x, y, ident=1):
    return {"x": x, "y": y, "id": ident, "radiusX": 4, "radiusY": 4, "force": 1}


def touch_tap(page, cdp, x, y, settle_ms=400):
    cdp_touch(cdp, "touchStart", [touch_point(x, y)])
    page.wait_for_timeout(40)
    cdp_touch(cdp, "touchEnd", [])
    page.wait_for_timeout(settle_ms)


def touch_swipe(page, cdp, x1, y1, x2, y2, steps=8, step_ms=20, settle_ms=400):
    cdp_touch(cdp, "touchStart", [touch_point(x1, y1)])
    for i in range(1, steps + 1):
        page.wait_for_timeout(step_ms)
        x = x1 + (x2 - x1) * i / steps
        y = y1 + (y2 - y1) * i / steps
        cdp_touch(cdp, "touchMove", [touch_point(x, y)])
    page.wait_for_timeout(30)
    cdp_touch(cdp, "touchEnd", [])
    page.wait_for_timeout(settle_ms)


def nav_info(page):
    return page.evaluate(NAV_INFO)


def btn_by_id(info, bid):
    for b in info.get("buttons", []):
        if b["id"] == bid:
            return b
    return None


def assert_active_visible(failures, label, info, expect_id):
    check(failures, label + "/одна-подсветка", info.get("activeIds") == [expect_id],
          "active=%r" % (info.get("activeIds"),))
    b = btn_by_id(info, expect_id)
    if not b:
        check(failures, label + "/кнопка-есть", False, "нет %s" % expect_id)
        return
    check(failures, label + "/кнопка-видима", b["visible"] is True, repr(b))
    check(failures, label + "/слева-в-полосе", b["left"] >= info["rect"]["left"] - 0.5,
          "btn.left=%.2f nav.left=%.2f" % (b["left"], info["rect"]["left"]))
    check(failures, label + "/справа-в-полосе", b["right"] <= info["visibleRight"] + 0.5,
          "btn.right=%.2f band.right=%.2f" % (b["right"], info["visibleRight"]))
    check(failures, label + "/верх-в-полосе", b["top"] >= info["rect"]["top"] - 0.5,
          "btn.top=%.2f nav.top=%.2f" % (b["top"], info["rect"]["top"]))
    check(failures, label + "/низ-в-полосе", b["bottom"] <= info["rect"]["bottom"] + 0.5,
          "btn.bottom=%.2f nav.bottom=%.2f" % (b["bottom"], info["rect"]["bottom"]))


def assert_hint(failures, label, info, expect_visible):
    check(failures, label + "/признак-в-DOM", info.get("hintExists") is True, repr(info.get("hintExists")))
    check(failures, label + "/признак-видимость", info.get("hintVisible") is expect_visible,
          "visible=%r hiddenAttr=%r display=%r rect=%r hiddenRight=%r overflow=%r" % (
              info.get("hintVisible"), info.get("hintHiddenAttr"), info.get("hintDisplay"),
              info.get("hintRect"), info.get("hiddenRight"), info.get("overflow")))
    if expect_visible and info.get("hintVisible"):
        check(failures, label + "/признак-высота", abs(info["hintRect"]["height"] - 56) <= 0.5,
              repr(info["hintRect"]))


def assert_hint_layout(failures, label, page):
    data = page.evaluate(HINT_OVERLAP)
    check(failures, label + "/признак-не-перекрывает", data.get("noHint") is False, repr(data))
    if data.get("noHint") is False:
        check(failures, label + "/перекрытий-нет", data.get("overlaps") == [],
              repr(data.get("overlaps")))
        check(failures, label + "/нажатия-доходят",
              all(h["ok"] for h in data.get("hits", [])), repr(data.get("hits")))
        check(failures, label + "/признак-справа-от-полосы",
              data["hintRect"]["left"] >= data["bandRight"] - 0.5,
              "hint.left=%.2f band.right=%.2f" % (data["hintRect"]["left"], data["bandRight"]))
        check(failures, label + "/документ-без-горизонтали",
              data["docScrollWidth"] <= data["docClientWidth"] + 1,
              "doc=%r/%r" % (data["docScrollWidth"], data["docClientWidth"]))


def open_page(page, url, delay_perms=False, wait_ms=450):
    page.goto(url, wait_until="domcontentloaded")
    page.wait_for_function(
        "() => typeof window.switchTab === 'function'"
        " && !!document.getElementById('bottomNav') && window.__navSortV2 === true",
        timeout=15000)
    res = page.evaluate(FIXTURE, {"delay": delay_perms})
    page.wait_for_timeout(wait_ms)
    return res


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--built", action="store_true", help="собранная страница без подмен")
    parser.add_argument("--source", action="store_true", help="актуальные исходники (режим по умолчанию)")
    parser.add_argument("--from", dest="from_dir", default=None,
                        help="каталог копии дерева для RED (как --source, но из копии)")
    parser.add_argument("--headed", action="store_true", help="видимое окно (только DISPLAY=:99; не использовать)")
    parser.add_argument("--headless", action="store_true", help="без окна (режим по умолчанию)")
    parser.add_argument("--chromium", default=None, help="путь к исполняемому файлу Chromium")
    parser.add_argument("--shots", default=None, help="каталог для снимков запуска")
    args = parser.parse_args()

    if args.built and (args.source or args.from_dir):
        raise SystemExit("--built несовместим с --source/--from")
    use_source = not args.built
    headless = True
    if args.headed:
        headless = False
    if not headless and os.environ.get("DISPLAY") != ":99":
        raise SystemExit("видимое окно разрешено только на DISPLAY=:99")
    if os.environ.get("DISPLAY") is not None or os.environ.get("WAYLAND_DISPLAY") is not None:
        raise SystemExit("запрещённые DISPLAY/WAYLAND_DISPLAY в окружении: окна и :99 запрещены")

    page_override, style_mode, digests = (None, None, [])
    if use_source:
        base = Path(args.from_dir) if args.from_dir else SOURCE
        page_override, style_mode, digests = source_page(args.from_dir)
        print("РЕЖИМ: исходники %s (core, %s, %s)" % (
            base, ", ".join(FEATURE_MODULES), STYLE_FILE))
        print("СТИЛИ: %s" % style_mode)
        for d in digests:
            print("  ИСТОЧНИК: %-34s sha256=%s  %d байт" % (d["file"], d["sha256"], d["bytes"]))
    else:
        print("РЕЖИМ: собранная страница как есть (без подмен)")

    shots = Path(args.shots) if args.shots else None
    if shots:
        shots.mkdir(parents=True, exist_ok=False)
    export_dir = shots if shots else Path(tempfile.mkdtemp(prefix="p32-nav-", dir="/tmp/opencode"))

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(page_override))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = "http://127.0.0.1:%d" % server.server_port
    page_url = base_url + PAGE_PATH + ("?src=1" if use_source else "")

    print("ЗАПУСК: headless=%s sandbox=True DISPLAY=%r WAYLAND_DISPLAY=%r" % (
        headless, os.environ.get("DISPLAY"), os.environ.get("WAYLAND_DISPLAY")))
    failures = []
    page_errors = []
    console_errors = []
    external_requests = []
    failed_local = []
    measured = {
        "mode": "built" if args.built else ("from:" + str(args.from_dir) if args.from_dir else "source"),
        "sources": digests, "style_mode": style_mode, "sandbox": True,
        "launch": {"headless": headless, "display": os.environ.get("DISPLAY"),
                   "wayland": os.environ.get("WAYLAND_DISPLAY")},
        "loopback": base_url, "limits": {"max_trucks": 30, "max_trips_per_truck": 20},
    }

    def route_request(route_obj):
        url = route_obj.request.url
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme in ("data", "blob"):
            route_obj.continue_()
            return
        if parsed.scheme == "http" and parsed.hostname == "127.0.0.1" and parsed.port == server.server_port:
            route_obj.continue_()
            return
        external_requests.append(url)
        route_obj.abort()

    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(executable_path=args.chromium, headless=headless,
                                           chromium_sandbox=True)
            try:
                context = browser.new_context(viewport={"width": 393, "height": 852},
                                              device_scale_factor=1, is_mobile=True,
                                              has_touch=True, service_workers="block")
                # Точный loopback до навигации; счётчики сквозные.
                context.route("**/*", route_request)
                page = context.new_page()
                page.on("pageerror", lambda e: page_errors.append(str(e)))
                page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)

                def on_failed(req):
                    if not any(req.url == u for u in external_requests):
                        failed_local.append(req.url)
                page.on("requestfailed", on_failed)
                cdp = context.new_cdp_session(page)

                def snap(name):
                    if shots:
                        page.screenshot(path=str(shots / name), full_page=False)

                # --- 1. Старт без настройки: меню, 8 кнопок, табель первым ---
                first = open_page(page, page_url, wait_ms=450)
                print("СТАРТ:", json.dumps(first, ensure_ascii=False))
                check(failures, "старт/меню-есть", first["hasNav"] is True)
                check(failures, "старт/8-кнопок-порядок", first["buttons"] == STATIC_IDS,
                      repr(first["buttons"]))
                check(failures, "старт/нет-nav-chat", first["hasChat"] is False)
                check(failures, "старт/нет-navChatBadge", first["hasBadge"] is False)
                info = nav_info(page)
                check(failures, "старт/высота-56", abs(info["rect"]["height"] - 56) <= 0.5,
                      repr(info["rect"]))
                check(failures, "старт/активная-линия", info["activeIds"] == ["nav-line"],
                      repr(info["activeIds"]))
                # Предзагрузка табеля на старте не переключает экран и подсветку.
                check(failures, "предзагрузка/подсветка-не-сменилась",
                      info["activeIds"] == ["nav-line"], repr(info["activeIds"]))
                check(failures, "предзагрузка/экран-линии",
                      "tab-line" in info["activeTabs"], repr(info["activeTabs"]))
                page.wait_for_timeout(700)
                pre = nav_info(page)
                check(failures, "предзагрузка/после-паузы-не-сменила-экран",
                      pre["activeIds"] == ["nav-line"] and "tab-line" in pre["activeTabs"],
                      "active=%r tabs=%r" % (pre["activeIds"], pre["activeTabs"]))
                snap("start-393.png")

                # --- 2. Ширины, переполнение, признак прокрутки, узкий/широкий набор ---
                for w in (320, 360, 393, 430):
                    page.set_viewport_size({"width": w, "height": 852})
                    page.wait_for_timeout(220)
                    info = nav_info(page)
                    measured["width_%d_admin" % w] = {
                        k: info[k] for k in ("w", "clientWidth", "scrollWidth", "scrollLeft",
                                             "overflow", "hiddenRight", "hintVisible", "rect")}
                    check(failures, "ширина-%d/меню-видно" % w,
                          info["exists"] and info["display"] != "none", repr(info["display"]))
                    check(failures, "ширина-%d/высота-56" % w,
                          abs(info["rect"]["height"] - 56) <= 0.5, repr(info["rect"]))
                    check(failures, "ширина-%d/переполнение" % w, info["overflow"] is True,
                          "sw=%r cw=%r" % (info["scrollWidth"], info["clientWidth"]))
                    check(failures, "ширина-%d/признак-виден-в-начале" % w,
                          info["hintVisible"] is True and info["hiddenRight"] is True,
                          "hint=%r hiddenRight=%r" % (info["hintVisible"], info["hiddenRight"]))
                    check(failures, "ширина-%d/документ-без-горизонтали" % w,
                          info["docScrollWidth"] <= info["docClientWidth"] + 1,
                          "doc=%r/%r" % (info["docScrollWidth"], info["docClientWidth"]))
                    assert_hint_layout(failures, "ширина-%d" % w, page)
                    # Колесо вправо и правый край: признак исчезает у края.
                    page.evaluate("() => { const n=document.getElementById('bottomNav');"
                                  " n.scrollLeft = Math.max(0, n.scrollWidth - n.clientWidth); }")
                    page.wait_for_timeout(160)
                    edge = nav_info(page)
                    check(failures, "ширина-%d/у-края-признак-скрыт" % w,
                          edge["hintVisible"] is False and edge["hiddenRight"] is False,
                          "hint=%r hiddenRight=%r" % (edge["hintVisible"], edge["hiddenRight"]))
                    # Середина: признак снова виден.
                    page.evaluate("() => { const n=document.getElementById('bottomNav');"
                                  " n.scrollLeft = Math.max(0, (n.scrollWidth - n.clientWidth) / 2); }")
                    page.wait_for_timeout(160)
                    mid = nav_info(page)
                    check(failures, "ширина-%d/в-середине-признак-виден" % w,
                          mid["hintVisible"] is True, repr(mid["hintVisible"]))
                    page.evaluate("() => { document.getElementById('bottomNav').scrollLeft = 0; }")
                    page.wait_for_timeout(120)

                # Узкий набор без прав администратора: переполнения нет, признака нет.
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(150)
                page.evaluate("() => { currentUserRole='operator'; hasTabAccess = t => t === 'line';"
                              " updateNavUI(); }")
                page.wait_for_timeout(220)
                narrow = nav_info(page)
                check(failures, "узкий-набор/без-переполнения",
                      narrow["scrollWidth"] <= narrow["clientWidth"] + 1,
                      "sw=%r cw=%r" % (narrow["scrollWidth"], narrow["clientWidth"]))
                check(failures, "узкий-набор/признак-скрыт", narrow["hintVisible"] is False,
                      repr(narrow["hintVisible"]))
                check(failures, "узкий-набор/скрытые-кнопки-не-показаны",
                      all(not b["visible"] for b in narrow["buttons"] if b["id"] not in ("nav-line",)),
                      repr([(b["id"], b["visible"]) for b in narrow["buttons"]]))
                snap("narrow-393.png")
                # Сверка рабочего updateNavUI(): timesheet → nav-tabel-v2,
                # admin → canAdmin(), остальные hasTabAccess; style.display и
                # perm-blocked. Активная «Линия» при этом скрыта по праву.
                page.evaluate("() => { currentUserRole='operator';"
                              " hasTabAccess = t => t === 'timesheet' || t === 'archive';"
                              " updateNavUI(); }")
                page.wait_for_timeout(220)
                mapping = page.evaluate("""() => {
                  const info = {};
                  for (const id of ['nav-tabel-v2','nav-line','nav-report','nav-archive','nav-admin','nav-backup']) {
                    const b = document.getElementById(id);
                    info[id] = {display: b.style.display, blocked: b.classList.contains('perm-blocked'),
                      visible: getComputedStyle(b).display !== 'none' && b.getBoundingClientRect().width > 0};
                  }
                  return info;
                }""")
                check(failures, "updateNavUI/timesheet-видна",
                      mapping["nav-tabel-v2"]["visible"] and mapping["nav-tabel-v2"]["display"] == ""
                      and not mapping["nav-tabel-v2"]["blocked"], repr(mapping["nav-tabel-v2"]))
                check(failures, "updateNavUI/архив-виден",
                      mapping["nav-archive"]["visible"] and not mapping["nav-archive"]["blocked"],
                      repr(mapping["nav-archive"]))
                check(failures, "updateNavUI/линия-скрыта-по-праву",
                      not mapping["nav-line"]["visible"] and mapping["nav-line"]["display"] == "none"
                      and mapping["nav-line"]["blocked"], repr(mapping["nav-line"]))
                check(failures, "updateNavUI/админ-скрыт-по-canAdmin",
                      not mapping["nav-admin"]["visible"] and mapping["nav-admin"]["display"] == "none"
                      and mapping["nav-admin"]["blocked"], repr(mapping["nav-admin"]))
                # Вернуть права администратора; активная линия остаётся видимой.
                page.evaluate("() => { currentUserRole='admin'; hasTabAccess = () => true;"
                              " updateNavUI(); }")
                page.wait_for_timeout(250)
                restored = nav_info(page)
                check(failures, "права/переполнение-вернулось", restored["overflow"] is True)
                check(failures, "права/признак-вернулся", restored["hintVisible"] is True)
                assert_active_visible(failures, "права/активная-линия", restored, "nav-line")

                # --- 3. switchTab(name, null): подсветка по имени, ровно одна ---
                for name in ("line", "report", "archive", "trucks", "analytics", "backup"):
                    page.evaluate("(n) => switchTab(n, null)", name)
                    page.wait_for_timeout(140)
                    inf = nav_info(page)
                    assert_active_visible(failures, "switchTab-null/%s" % name, inf, "nav-" + name)
                    check(failures, "switchTab-null/%s/экран" % name,
                          ("tab-" + name) in inf["activeTabs"], repr(inf["activeTabs"]))
                # Окно чата открывается поверх текущего экрана (features/chat.js
                # перехватывает switchTab('chat')): своей кнопки в меню нет, а
                # подсвечен остаётся раздел под окном — ровно одна кнопка.
                page.evaluate("() => switchTab('chat', null)")
                page.wait_for_timeout(180)
                chat_inf = nav_info(page)
                check(failures, "чат/своей-кнопки-нет",
                      "nav-chat" not in [b["id"] for b in chat_inf["buttons"]]
                      and all(b["id"] != "nav-chat" for b in chat_inf["buttons"]),
                      repr([b["id"] for b in chat_inf["buttons"]]))
                check(failures, "чат/одна-подсветка-раздела-под-окном",
                      chat_inf["activeIds"] == ["nav-backup"],
                      "active=%r" % (chat_inf["activeIds"],))
                check(failures, "чат/экрана-чат", "tab-chat" in chat_inf["activeTabs"],
                      repr(chat_inf["activeTabs"]))
                page.evaluate("() => { if (window.wtChatWindow) window.wtChatWindow.close(); }")
                page.wait_for_timeout(450)
                # Возврат в лобби гасит все кнопки — нормальный исход.
                page.evaluate("() => onLobbyReturn()")
                page.wait_for_timeout(100)
                lobby_inf = nav_info(page)
                check(failures, "лобби/возврат-гасит-подсветку", lobby_inf["activeIds"] == [],
                      repr(lobby_inf["activeIds"]))
                # Переходы из лобби через маршруты.
                page.evaluate("() => openLobbyRoute('directories')")
                page.wait_for_timeout(180)
                dir_inf = nav_info(page)
                assert_active_visible(failures, "лобби/справочники", dir_inf, "nav-archive")
                page.evaluate("() => openLobbyRoute('chat')")
                page.wait_for_timeout(180)
                lobby_chat = nav_info(page)
                check(failures, "лобби/чат-без-своей-кнопки",
                      "nav-chat" not in [b["id"] for b in lobby_chat["buttons"]]
                      and "tab-chat" in lobby_chat["activeTabs"],
                      "buttons=%r tabs=%r" % ([b["id"] for b in lobby_chat["buttons"]], lobby_chat["activeTabs"]))
                check(failures, "лобби/чат-подсветка-под-окном",
                      lobby_chat["activeIds"] == ["nav-archive"],
                      "active=%r" % (lobby_chat["activeIds"],))
                page.evaluate("() => { if (window.wtChatWindow) window.wtChatWindow.close(); }")
                page.wait_for_timeout(450)

                # --- 4. Первая/средняя/последняя, Tab и касание ---
                for name in ("line", "analytics", "backup"):
                    page.evaluate("(n) => switchTab(n, null)", name)
                    page.wait_for_timeout(160)
                    assert_active_visible(failures, "выбор/%s" % name, nav_info(page), "nav-" + name)
                page.evaluate("() => switchTab('line', null)")
                page.wait_for_timeout(150)
                page.focus("#nav-line")
                page.keyboard.press("Tab")
                page.wait_for_timeout(80)
                focused = page.evaluate("() => (document.activeElement || {}).id || ''")
                check(failures, "Tab/следующая-кнопка", focused == "nav-report", repr(focused))
                page.keyboard.press("Enter")
                page.wait_for_timeout(180)
                kb_inf = nav_info(page)
                assert_active_visible(failures, "Tab/Enter-выбор", kb_inf, "nav-report")
                # Касание по видимой кнопке.
                target = btn_by_id(kb_inf, "nav-archive")
                check(failures, "касание/кнопка-видна", bool(target and target["visible"]), repr(target))
                if target and target["visible"]:
                    cx = (max(target["left"], kb_inf["rect"]["left"])
                          + min(target["right"], kb_inf["visibleRight"])) / 2
                    cy = (target["top"] + target["bottom"]) / 2
                    touch_tap(page, cdp, cx, cy)
                    page.wait_for_timeout(150)
                    tap_inf = nav_info(page)
                    assert_active_visible(failures, "касание/выбор", tap_inf, "nav-archive")

                # --- 5. Ручная прокрутка не сбрасывается повторами прав и safeApply ---
                page.evaluate("() => switchTab('backup', null)")
                page.wait_for_timeout(180)
                assert_active_visible(failures, "ручная/выбор-последней", nav_info(page), "nav-backup")
                page.evaluate("() => { document.getElementById('bottomNav').scrollLeft = 0; }")
                page.wait_for_timeout(150)
                manual = nav_info(page)
                check(failures, "ручная/прокрутка-влево", manual["scrollLeft"] == 0,
                      repr(manual["scrollLeft"]))
                check(failures, "ручная/признак-виден-после-сдвига", manual["hintVisible"] is True)
                page.wait_for_timeout(1650)  # два периода safeApply 700 мс
                still = nav_info(page)
                check(failures, "ручная/safeApply-не-сбрасывает",
                      abs(still["scrollLeft"] - 0.0) <= 0.5,
                      "scrollLeft=%r" % still["scrollLeft"])
                page.evaluate("() => { updateNavUI(); updateNavUI(); }")
                page.wait_for_timeout(320)
                same_rights = nav_info(page)
                check(failures, "ручная/повтор-прав-не-сбрасывает",
                      abs(same_rights["scrollLeft"] - 0.0) <= 0.5,
                      "scrollLeft=%r" % same_rights["scrollLeft"])
                page.evaluate("() => { const n=document.getElementById('bottomNav');"
                              " n.scrollLeft = Math.max(0, (n.scrollWidth - n.clientWidth) / 2); }")
                page.wait_for_timeout(850)
                mid_manual = nav_info(page)
                check(failures, "ручная/середина-не-сбрасывается",
                      mid_manual["scrollLeft"] > 0, repr(mid_manual["scrollLeft"]))
                # Повторный выбор восстанавливает видимость.
                page.evaluate("() => switchTab('backup', null)")
                page.wait_for_timeout(180)
                assert_active_visible(failures, "ручная/повторный-выбор", nav_info(page), "nav-backup")

                # --- 6. Колесо, нажатие и нативный свайп: указатель и полоса ---
                page.evaluate("() => switchTab('line', null)")
                page.wait_for_timeout(180)
                page.evaluate("() => { document.getElementById('bottomNav').scrollLeft = 0; }")
                page.wait_for_timeout(120)
                hint_inf = nav_info(page)
                if hint_inf["hintVisible"] and hint_inf["hintRect"]:
                    hx = (hint_inf["hintRect"]["left"] + hint_inf["hintRect"]["right"]) / 2
                    hy = (hint_inf["hintRect"]["top"] + hint_inf["hintRect"]["bottom"]) / 2
                    before = nav_info(page)["scrollLeft"]
                    page.mouse.move(hx, hy)
                    page.mouse.wheel(60, 0)
                    page.wait_for_timeout(220)
                    after_wheel = nav_info(page)["scrollLeft"]
                    check(failures, "указатель/колесо-прокручивает", after_wheel > before + 0.5,
                          "было=%r стало=%r" % (before, after_wheel))
                    page.evaluate("() => { document.getElementById('bottomNav').scrollLeft = 0; }")
                    page.wait_for_timeout(140)
                    page.mouse.click(hx, hy)
                    page.wait_for_timeout(220)
                    after_click = nav_info(page)["scrollLeft"]
                    check(failures, "указатель/нажатие-прокручивает", after_click > 0.5,
                          "scrollLeft=%r" % after_click)
                    page.evaluate("() => { document.getElementById('bottomNav').scrollLeft = 0; }")
                    page.wait_for_timeout(140)
                    y0 = nav_info(page)["scrollY"]
                    touch_swipe(page, cdp, hx, hy, hx - 90, hy)
                    after_hint_swipe = nav_info(page)
                    check(failures, "указатель/свайп-прокручивает",
                          after_hint_swipe["scrollLeft"] > 0.5,
                          "scrollLeft=%r" % after_hint_swipe["scrollLeft"])
                    check(failures, "указатель/свайп-не-двигает-страницу",
                          abs(after_hint_swipe["scrollY"] - y0) <= 0.5,
                          "y=%r→%r" % (y0, after_hint_swipe["scrollY"]))
                else:
                    check(failures, "указатель/виден-для-жестов", False, repr(hint_inf))
                # Нативный свайп по самой полосе (отдельно от колеса/нажатия).
                page.evaluate("() => switchTab('line', null)")
                page.wait_for_timeout(160)
                page.evaluate("() => { document.getElementById('bottomNav').scrollLeft = 0; }")
                page.wait_for_timeout(140)
                ni = nav_info(page)
                x1 = min(ni["visibleRight"] - 30, ni["rect"]["left"] + 320)
                y1 = (ni["rect"]["top"] + ni["rect"]["bottom"]) / 2
                y_before_native = ni["scrollY"]
                touch_swipe(page, cdp, x1, y1, x1 - 140, y1, steps=10, step_ms=22)
                after_native = nav_info(page)
                check(failures, "полоса/нативный-свайп-прокручивает",
                      after_native["scrollLeft"] > 0.5,
                      "scrollLeft=%r" % after_native["scrollLeft"])
                check(failures, "полоса/свайп-не-двигает-страницу",
                      abs(after_native["scrollY"] - y_before_native) <= 0.5,
                      "y=%r→%r" % (y_before_native, after_native["scrollY"]))

                # --- 7. Сохранённый обратный порядок без табеля и сброс ---
                reverse = ["nav-backup", "nav-admin", "nav-analytics", "nav-trucks",
                           "nav-archive", "nav-report", "nav-line"]
                page.evaluate("(o) => localStorage.setItem('wt_nav_order_v2', JSON.stringify(o))", reverse)
                res = open_page(page, page_url, wait_ms=550)
                inf = nav_info(page)
                ids = [b["id"] for b in inf["buttons"]]
                check(failures, "обратный-порядок/DOM", ids[:7] == reverse and ids[-1] == "nav-tabel-v2",
                      repr(ids))
                check(failures, "обратный-порядок/табель-в-конце", ids[-1] == "nav-tabel-v2", repr(ids))
                # Выбранный табель виден и в старте без настройки, и в сохранённом списке без табеля.
                opened = page.evaluate("async () => await openTabelV2(false)")
                page.wait_for_timeout(250)
                check(failures, "табель/открылся-в-обратном-порядке", opened is True, repr(opened))
                tbl = nav_info(page)
                assert_active_visible(failures, "табель/обратный-порядок", tbl, "nav-tabel-v2")
                snap("reverse-tabel-393.png")
                page.evaluate("() => switchTab('line', null)")
                page.wait_for_timeout(160)
                assert_active_visible(failures, "обратный-порядок/линия", nav_info(page), "nav-line")
                # Сброс через настоящий UI настроек: активная «База» уезжает в конец.
                page.evaluate("() => switchTab('backup', null)")
                page.wait_for_timeout(160)
                assert_active_visible(failures, "сброс/до-сброса-база", nav_info(page), "nav-backup")
                page.evaluate("() => { if (typeof openSettingsModal === 'function') openSettingsModal(); }")
                page.wait_for_timeout(220)
                has_reset = page.evaluate("() => !!document.getElementById('nav-sort-reset')")
                check(failures, "сброс/кнопка-в-настройках", has_reset is True)
                if has_reset:
                    page.evaluate("() => document.getElementById('nav-sort-reset').click()")
                    page.wait_for_timeout(260)
                key_after = page.evaluate("() => localStorage.getItem('wt_nav_order_v2')")
                check(failures, "сброс/ключ-удалён", key_after is None, repr(key_after))
                reset_inf = nav_info(page)
                reset_ids = [b["id"] for b in reset_inf["buttons"]]
                check(failures, "сброс/порядок-по-умолчанию",
                      reset_ids[:7] == DEFAULT_ORDER_IDS and reset_ids[-1] == "nav-tabel-v2",
                      repr(reset_ids))
                assert_active_visible(failures, "сброс/активная-база-видна", reset_inf, "nav-backup")
                page.evaluate("async () => { await openTabelV2(false); }")
                page.wait_for_timeout(250)
                reset_tbl = nav_info(page)
                assert_active_visible(failures, "сброс/табель-виден", reset_tbl, "nav-tabel-v2")
                snap("reset-tabel-393.png")
                page.evaluate("() => switchTab('line', null)")
                page.wait_for_timeout(150)
                # Старт без настройки: табель первым и выбранный табель виден.
                page.evaluate("() => localStorage.removeItem('wt_nav_order_v2')")
                res = open_page(page, page_url, wait_ms=450)
                start_inf = nav_info(page)
                start_ids = [b["id"] for b in start_inf["buttons"]]
                check(failures, "старт-после-сброса/табель-первым", start_ids[0] == "nav-tabel-v2",
                      repr(start_ids))
                opened2 = page.evaluate("async () => await openTabelV2(false)")
                page.wait_for_timeout(250)
                check(failures, "табель/открылся-в-старте", opened2 is True, repr(opened2))
                assert_active_visible(failures, "табель/старт-первым", nav_info(page), "nav-tabel-v2")
                page.evaluate("() => switchTab('line', null)")
                page.wait_for_timeout(150)

                # --- 8. Кнопки плагинов: вставка перед архивом, перестановка в конец ---
                page.evaluate("(o) => localStorage.setItem('wt_nav_order_v2', JSON.stringify(o))",
                              DEFAULT_ORDER_IDS)
                open_page(page, page_url, wait_ms=550)
                page.evaluate("() => switchTab('backup', null)")
                page.wait_for_timeout(180)
                before_plugin = nav_info(page)
                assert_active_visible(failures, "плагин/до-вставки", before_plugin, "nav-backup")
                page.evaluate("""() => {
                  window.__p32Mutations = 0;
                  const nav = document.getElementById('bottomNav');
                  new MutationObserver(ms => { window.__p32Mutations += ms.length; })
                    .observe(nav, {childList: true});
                  const btn = document.createElement('button');
                  btn.className = 'nav-btn dynamic-nav-btn';
                  btn.id = 'nav-plugin-p32a';
                  btn.innerHTML = '<span class="nav-icon">🧩</span><span class="nav-text">Плагин A</span>';
                  btn.onclick = () => switchTab('plugin-p32a', btn);
                  const tab = document.createElement('div');
                  tab.className = 'tab-content'; tab.id = 'tab-plugin-p32a';
                  document.getElementById('plugin-tabs-container').appendChild(tab);
                  const archive = document.getElementById('nav-archive');
                  nav.insertBefore(btn, archive);
                }""")
                page.wait_for_timeout(260)
                plug = nav_info(page)
                plug_ids = [b["id"] for b in plug["buttons"]]
                check(failures, "плагин/переставлен-в-конец",
                      plug_ids[-1] == "nav-plugin-p32a", repr(plug_ids))
                check(failures, "плагин/активная-не-сброшена",
                      plug["activeIds"] == ["nav-backup"], repr(plug["activeIds"]))
                assert_active_visible(failures, "плагин/активная-видна", plug, "nav-backup")
                muts1 = page.evaluate("() => window.__p32Mutations")
                scroll1 = plug["scrollLeft"]
                page.wait_for_timeout(900)
                plug2 = nav_info(page)
                muts2 = page.evaluate("() => window.__p32Mutations")
                check(failures, "плагин/наблюдатели-не-зациклились", muts2 == muts1,
                      "было=%r стало=%r" % (muts1, muts2))
                check(failures, "плагин/safeApply-не-прыгает",
                      abs(plug2["scrollLeft"] - scroll1) <= 0.5,
                      "scrollLeft=%r→%r" % (scroll1, plug2["scrollLeft"]))
                assert_active_visible(failures, "плагин/после-паузы", plug2, "nav-backup")
                snap("plugin-393.png")

                # --- 9. Клавиатура: kb-open скрывает меню и признак, затем восстановление ---
                page.evaluate("() => switchTab('backup', null)")
                page.wait_for_timeout(160)
                page.evaluate("() => document.body.classList.add('kb-open')")
                page.wait_for_timeout(180)
                kb = nav_info(page)
                check(failures, "kb-open/меню-скрыто", kb["display"] == "none", repr(kb["display"]))
                check(failures, "kb-open/признак-скрыт", kb["hintVisible"] is False,
                      "hint=%r display=%r" % (kb["hintVisible"], kb["hintDisplay"]))
                # Пока полоса скрыта, выбор не должен считать нулевые размеры успехом.
                page.evaluate("() => switchTab('line', null)")
                page.wait_for_timeout(140)
                kb2 = nav_info(page)
                check(failures, "kb-open/выбор-при-скрытой-полосе", kb2["activeIds"] == ["nav-line"],
                      repr(kb2["activeIds"]))
                check(failures, "kb-open/меню-всё-ещё-скрыто", kb2["display"] == "none")
                page.evaluate("() => document.body.classList.remove('kb-open')")
                page.wait_for_timeout(260)
                after_kb = nav_info(page)
                check(failures, "kb-open/после-закрытия-меню-видно", after_kb["display"] != "none",
                      repr(after_kb["display"]))
                check(failures, "kb-open/после-закрытия-высота-56",
                      abs(after_kb["rect"]["height"] - 56) <= 0.5, repr(after_kb["rect"]))
                assert_active_visible(failures, "kb-open/восстановление-активной", after_kb, "nav-line")
                check(failures, "kb-open/после-закрытия-признак-виден",
                      after_kb["hintVisible"] is True and after_kb["hiddenRight"] is True,
                      "hint=%r hiddenRight=%r" % (after_kb["hintVisible"], after_kb["hiddenRight"]))

                # --- 10. Изменение размеров окна: активная остаётся видна ---
                page.evaluate("() => switchTab('backup', null)")
                page.wait_for_timeout(160)
                page.evaluate("() => { document.getElementById('bottomNav').scrollLeft = 0; }")
                page.wait_for_timeout(140)
                page.set_viewport_size({"width": 430, "height": 852})
                page.wait_for_timeout(260)
                resized = nav_info(page)
                assert_active_visible(failures, "resize/430-активная", resized, "nav-backup")
                check(failures, "resize/430-высота-56",
                      abs(resized["rect"]["height"] - 56) <= 0.5, repr(resized["rect"]))
                page.set_viewport_size({"width": 320, "height": 852})
                page.wait_for_timeout(260)
                resized2 = nav_info(page)
                assert_active_visible(failures, "resize/320-активная", resized2, "nav-backup")
                check(failures, "resize/320-высота-56",
                      abs(resized2["rect"]["height"] - 56) <= 0.5, repr(resized2["rect"]))
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(220)

                # --- 11. Отказ загрузки админки и уход с неё ---
                page.evaluate("() => switchTab('report', null)")
                page.wait_for_timeout(160)
                # Подраздел админки «Консоль», чтобы отказ загрузки группы не
                # поднимал заодно вкладку жалоб: проверяем именно путь switchTab.
                page.evaluate("() => localStorage.setItem('wt-last-admin-tab', 'console')")
                page.evaluate("""() => {
                  window.__p32LazyReject = null;
                  window.__wtLazy = { load: () => new Promise((resolve, reject) => {
                    window.__p32LazyReject = reject;
                  }) };
                }""")
                page.evaluate("() => switchTab('admin', null)")
                page.wait_for_timeout(120)
                admin_inf = nav_info(page)
                assert_active_visible(failures, "админка/во-время-загрузки", admin_inf, "nav-admin")
                err_before = len(console_errors)
                page.evaluate("() => window.__p32LazyReject(new Error('p32 synthetic load fail'))")
                page.wait_for_timeout(260)
                expected = "Админка не загрузилась. Нажмите вкладку ещё раз"
                new_errs = console_errors[err_before:]
                check(failures, "админка/отказ-сообщение-показано",
                      new_errs == [expected], repr(new_errs))
                del console_errors[err_before:]
                back_inf = nav_info(page)
                check(failures, "админка/отказ-возвращает-экран",
                      "tab-report" in back_inf["activeTabs"], repr(back_inf["activeTabs"]))
                assert_active_visible(failures, "админка/отказ-возвращает-подсветку",
                                      back_inf, "nav-report")
                # Уход с админки во время загрузки: отказ не возвращает насильно.
                page.evaluate("""() => {
                  window.__wtLazy = { load: () => new Promise((resolve, reject) => {
                    window.__p32LazyReject = reject;
                  }) };
                }""")
                page.evaluate("() => switchTab('admin', null)")
                page.wait_for_timeout(100)
                page.evaluate("() => switchTab('line', null)")
                page.wait_for_timeout(120)
                err_before = len(console_errors)
                page.evaluate("() => window.__p32LazyReject(new Error('p32 synthetic load fail 2'))")
                page.wait_for_timeout(260)
                new_errs = console_errors[err_before:]
                check(failures, "админка/уход-сообщение-показано",
                      new_errs == [expected], repr(new_errs))
                del console_errors[err_before:]
                stay_inf = nav_info(page)
                check(failures, "админка/уход-не-возвращён",
                      "tab-line" in stay_inf["activeTabs"], repr(stay_inf["activeTabs"]))
                assert_active_visible(failures, "админка/уход-подсветка-линии",
                                      stay_inf, "nav-line")
                page.evaluate("() => { delete window.__wtLazy; localStorage.removeItem('wt-last-admin-tab'); }")

                # --- 12. Восстановление обычной вкладки только после data-perms-ready ---
                page.evaluate("() => { localStorage.setItem('wt-last-tab', 'report'); }")
                open_page(page, page_url, delay_perms=True, wait_ms=420)
                before_perms = nav_info(page)
                check(failures, "last-tab/до-прав-линия",
                      "tab-line" in before_perms["activeTabs"] and before_perms["activeIds"] == ["nav-line"],
                      "tabs=%r active=%r" % (before_perms["activeTabs"], before_perms["activeIds"]))
                check(failures, "last-tab/до-прав-скрытая-кнопка-не-показана",
                      btn_by_id(before_perms, "nav-report")["visible"] is False,
                      repr(btn_by_id(before_perms, "nav-report")))
                page.evaluate("() => { document.body.setAttribute('data-perms-ready', '1'); updateNavUI(); }")
                page.wait_for_timeout(320)
                after_perms = nav_info(page)
                check(failures, "last-tab/после-прав-экран-сводка",
                      "tab-report" in after_perms["activeTabs"], repr(after_perms["activeTabs"]))
                assert_active_visible(failures, "last-tab/после-прав-подсветка",
                                      after_perms, "nav-report")
                last_tab_api = page.evaluate("""() => ({
                  tabs: window.WorkingTestLastTab.TABS,
                  chat: window.WorkingTestLastTab.pickTab('chat'),
                  tabel: window.WorkingTestLastTab.pickTab('tabel-v2'),
                  plugin: window.WorkingTestLastTab.pickTab('plugin-p32a')
                })""")
                check(failures, "last-tab/перечень-без-табеля-чата-плагинов",
                      "chat" not in last_tab_api["tabs"] and "tabel-v2" not in last_tab_api["tabs"]
                      and last_tab_api["chat"] == "" and last_tab_api["tabel"] == ""
                      and last_tab_api["plugin"] == "",
                      repr(last_tab_api))

                # --- 13. settingsOnly не подсвечивает табель, предзагрузка не меняет экран ---
                page.evaluate("() => { localStorage.removeItem('wt-last-tab'); }")
                open_page(page, page_url, wait_ms=450)
                page.evaluate("() => switchTab('line', null)")
                page.wait_for_timeout(140)
                before_settings = nav_info(page)
                settings_result = page.evaluate("async () => await openTabelV2(true)")
                page.wait_for_timeout(350)
                after_settings = nav_info(page)
                check(failures, "settingsOnly/возвращает-true", settings_result is True,
                      repr(settings_result))
                check(failures, "settingsOnly/подсветка-осталась-линия",
                      after_settings["activeIds"] == before_settings["activeIds"] == ["nav-line"],
                      "было=%r стало=%r" % (before_settings["activeIds"], after_settings["activeIds"]))
                check(failures, "settingsOnly/экран-линии-остался",
                      "tab-line" in after_settings["activeTabs"], repr(after_settings["activeTabs"]))
                page.evaluate("""() => {
                  document.querySelectorAll('dialog.tn[open]').forEach(d => { try { d.close(); } catch (_) {} });
                }""")
                page.wait_for_timeout(120)

                measured["final"] = nav_info(page)
                print("ЗАМЕРЫ:", json.dumps(measured, ensure_ascii=False))
                print("СЧЁТЧИКИ: page_errors=%d console_errors=%d external_requests=%d failed_local=%d" % (
                    len(page_errors), len(console_errors), len(external_requests), len(failed_local)))
                check(failures, "ошибки/страницы", len(page_errors) == 0, repr(page_errors[:3]))
                check(failures, "ошибки/консоли", len(console_errors) == 0, repr(console_errors[:3]))
                check(failures, "сеть/внешние-запросы", len(external_requests) == 0,
                      repr(external_requests[:3]))
                check(failures, "сеть/локальные-срывы", len(failed_local) == 0, repr(failed_local[:3]))
            finally:
                browser.close()
    finally:
        server.shutdown()

    print("ПРОВАЛОВ:", len(failures))
    for f in failures[:120]:
        print(" -", f)
    print("ИТОГ:", "OK" if not failures else "ОШИБКИ")
    raise SystemExit(1 if failures else 0)


if __name__ == "__main__":
    main()
