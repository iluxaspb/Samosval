#!/usr/bin/env python3
"""Аудит 106, пункт 33: «Назад» закрывает ровно верхний слой (веб-путь).

Проверяется настоящий Chromium (только headless=True, без DISPLAY и WAYLAND_DISPLAY;
окна запрещены) на вымышленных локальных данных. Оболочка Android вызывает
window.__wtCloseTopLayer(); здесь проверяется веб-функция и штатные пути закрытия:
  * пустой стек — false; верхний слой закрывается один раз и возвращает true;
  * подтверждение pretty-confirm закрывается только отменой (__closeActiveConfirmation(false)),
    не согласием; черновик под ним сохраняется;
  * два последовательных подтверждения: старый узел без pcm-open не принимается
    за активный, новый не пропускается;
  * чат сворачивается 220 мс: повторное нажатие в это время не закрывает его дважды
    и поглощается, новое окно поверх закрывающегося чата закрывается первым;
    после анимации стек снова пуст;
  * быстрый повтор (два вызова подряд во время сворачивания/затухания/закрытия
    подтверждения) поглощается и не закрывает нижний слой и не выходит из приложения;
  * жалоба: вложенный просмотр снимка закрывается крестиком и снимает keydown-слушатель,
    разметка закрывается только «Отменой» (без ложной ошибки и без снимка),
    настоящий сбой подготовки по-прежнему показывает ошибку; родительская жалоба
    остаётся открытой и не отправляется;
  * .bug-bulk-modal (z 10080) закрывается только штатной отменой «Назад» (не согласием)
    и не трогает жалобу под ним; .error-panel.open (z 10100) закрывается кнопкой
    «Понятно» штатно, нижние слои остаются, повтор во время затухания поглощается;
  * просмотрщик листа (нативный dialog showModal) над архивом закрывается штатной
    кнопкой, архив остаётся открытым; следующий вызов закрывает архив;
  * настройки: раздел возвращает к сетке разделов (свой back()), затем закрывается
    подменённый closeSettingsModal;
  * обычное меню аккаунта #wtAccountMenu закрывается крестиком без выхода/смены профиля;
  * статические .modal.open (accountModal, pluginEditModal, shiftManagementModal)
    и динамические окна (телефон, направление) закрываются штатными путями;
  * онлайн-лист и окно диагностики (z 12100, задержка снятия 180 мс): закрывается
    только верхнее, закрывающееся не считается активным;
  * действующий dialog.tn табеля (messages.mjs) закрывается без отправки формы
    и удаляется штатным onclose;
  * жалоба и чат в реально достижимом порядке (по фактическому верхнему хиту);
  * 0 pageerror, 0 неожиданных ошибок консоли/модулей, 0 внешних запросов,
    0 POST жалобы/операций; ни один слой не скрыт прямым изменением DOM.

Режимы:
  * --source (по умолчанию) — актуальные модули (modules.json) и CSS;
  * --built — собранная страница как есть (без подмен);
  * --from <каталог> — копия working-test/source для RED (как --source);
  * --headless — без окна (режим всегда headless=True; окна запрещены);
  * --shots <каталог> — снимки и report.json запуска.

Запуск:
  env -u DISPLAY -u WAYLAND_DISPLAY PATH=/home/iluxa/.hermes/tools/node-26.12.1-linux-x64/bin:$PATH \
    PLAYWRIGHT_NODEJS_PATH=/home/iluxa/.hermes/tools/node-26.12.1-linux-x64/bin/node \
    python3 tests/global/back-layer-browser.py --source --headless --shots <каталог>
Код возврата: 0 — все проверки прошли, 1 — есть провалы.
"""
import argparse
import hashlib
import http.server
import json
import os
import re
import sys
import tempfile
import threading
import time
import urllib.parse
from pathlib import Path

from playwright.sync_api import sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
import style_module_sources  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "working-test"
SOURCE = APP / "source"
PAGE_PATH = "/index-working-test.html"
# Адрес, по которому стенд отдаёт исходники отложенной группы: тот же состав,
# что и в modules.json, но без собранной страницы.
LAZY_URL = "/__source/lazy/%s.js"
FEATURE_MODULES = ("features/back-layer.js",)
# Аудит 106, №43: style-04 — модуль из базы и файлов владельцев, порядок
# склейки тот же, что в modules.json. Остальные стили — как раньше.
# Состав модуля считается по фактическому дереву (source_page(root)), а не
# глобально: при --from старая монолитная база не смешивается с владельцами.
OTHER_STYLE_FILES = (
    "styles/style-05.css", "styles/bug-report.css",
    "styles/chat.css", "styles/game-coins-style.css",
)

FIXTURE = r"""() => {
  window.nasApiBase = () => location.origin;
  hasPermission = () => true;
  hasTabAccess = () => true;
  permissionsLoaded = true;
  currentUserRole = 'admin';
  currentUserStatus = 'active';
  currentUid = 'p33_user';
  currentEmail = 'p33@example.test';
  isNasRuntime = () => false;
  state.objects = [{id:'o1', name:'Объект', startDate:'15.12.2026'}];
  state.shift = {id:'s1', objectId:'o1', objectName:'Объект', startDate:'15.12.2026',
    workShift:'day', isActive:true, openedAt: Date.now() - 3600000};
  state.trucks = [{id:'t1', brand:'КАМАЗ', number:'А123ВС178', volume:12, isGAI:false}];
  state.logs = [];
  state.users = [];
  state.truckStatus = {t1: {onLine: true}};
  state.archive = [{id:'a1', date:'15.12.2026', objectId:'o1', objectName:'Объект',
    activeLineIds:['t1'], logs:[], ttnStatus:{}, gaiMasked:false}];
  state.restoredShifts = [];
  state.plugins = [];
  state.notifications = [];
  state.audit = [];
  state.patches = [];
  state.trash = [];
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
  document.body.setAttribute('data-perms-ready', '1');
  document.body.setAttribute('data-release-admin', '1');
  wtSessionUser = null;
  wtSession = {profile: {uid:'p33_user', email:'p33@example.test', nickname:'П33',
    role:'admin', status:'active', revision:1, bugReport:true},
    accessToken:'qa-token', refreshToken:'', expiresAt: Date.now() + 3600000};
  if (typeof updateNavUI === 'function') updateNavUI();
  // Продукт включает кнопку версии в applyRoleUI (04-subscriptions). Без этого
  // шага заглушка осталась бы disabled после фикстуры, и штатное нажатие на
  // номер версии не сработало бы ни у теста, ни у человека.
  if (typeof applyRoleUI === 'function') applyRoleUI();
  return {
    hasBackLayer: typeof window.__wtCloseTopLayer === 'function',
    permsReady: document.body.getAttribute('data-perms-ready'),
    session: !!wtSession,
  };
}"""

API_LIST = {
    "format": "samosval-bugs", "version": 1, "source": "ubuntu",
    "worker": {"alive": True, "lastRunAt": None, "note": None},
    "counts": {}, "categories": {}, "reports": [], "stats": {},
}


def read_spec(root):
    path = (Path(root) / "modules.json") if (Path(root) / "modules.json").is_file() else (APP / "modules.json")
    return json.loads(path.read_text(encoding="utf-8"))


def lazy_tag_with_src(tag_html, url):
    """Оставить заглушку как есть (type, id, data-wt-lazy, место), дать рабочий src.

    Раньше ленивый тег подменялся тем же text/plain с телом и без src: браузер
    такое не исполняет, а загрузчик по нажатию создаёт скрипт с element.src,
    которого уже нет, — группа не грузилась вовсе (аудит 106).
    """
    open_tag = tag_html[:tag_html.lower().rfind("</script")].rstrip()
    if open_tag.endswith(">"):
        open_tag = open_tag[:-1].rstrip()
    open_tag = re.sub(r'\s+src="[^"]*"', "", open_tag).rstrip()
    return open_tag + ' src="%s"></script>' % url


def source_page(base_dir=None):
    root = Path(base_dir) if base_dir else SOURCE
    html = (ROOT / "index-working-test.html").read_text(encoding="utf-8")
    spec = read_spec(root)
    digests = []
    missing = []
    # Тела отложенных групп стенд отдаёт по своим адресам: страница остаётся
    # размеченной заглушками, а грузятся они только по запросу из загрузчика.
    lazy_assets = {}

    def inline_script(tag_html, body, label):
        if "</script" in body.lower():
            raise SystemExit("в исходнике %s есть </script — inline-подмена невозможна" % label)
        open_tag = tag_html[:tag_html.lower().rfind("</script")].rstrip()
        if open_tag.endswith(">"):
            open_tag = open_tag[:-1].rstrip()
        open_tag = re.sub(r'\s+src="[^"]*"', "", open_tag).rstrip()
        return open_tag + ">\n" + body + "\n</script>"

    back_layer_body = None
    for module in spec.get("modules", []):
        name = module.get("name")
        sources = module.get("sources") or []
        if module.get("kind") != "script" or not name:
            continue
        if name == "back-layer":
            # Модуль подставляется inline. В собранной странице его тег уже
            # есть — подменяем на месте, иначе на странице две копии: внешняя
            # из сборки и inline из исходника (аудит 106). В старой собранной
            # странице тега может не быть: тогда блок добавляется в конец.
            if all((root / p).is_file() for p in sources):
                back_layer_body = "".join((root / p).read_text(encoding="utf-8") for p in sources)
                raw = back_layer_body.encode("utf-8")
                digests.append({"file": "back-layer (новый модуль)", "sha256": hashlib.sha256(raw).hexdigest(),
                                "bytes": len(raw)})
                built_tag = re.search(
                    r'<script[^>]*src="\./working-test/build/[0-9a-f]+/back-layer\.js"[^>]*></script>', html)
                if built_tag:
                    html = html.replace(built_tag.group(0),
                                        inline_script(built_tag.group(0), back_layer_body, name), 1)
                    back_layer_body = None
            else:
                missing.append("features/back-layer.js")
            continue
        tag = re.search(r'<script[^>]*src="\./working-test/build/[0-9a-f]+/%s\.js"[^>]*></script>' % re.escape(name), html)
        if not tag:
            continue
        if not all((root / p).is_file() for p in sources):
            missing.append(name)
            continue
        body = "".join((root / p).read_text(encoding="utf-8") for p in sources)
        raw = body.encode("utf-8")
        digests.append({"file": name, "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)})
        if "data-wt-lazy" in (module.get("attributes") or ""):
            url = LAZY_URL % name
            lazy_assets[url] = body
            html = html.replace(tag.group(0), lazy_tag_with_src(tag.group(0), url), 1)
            continue
        html = html.replace(tag.group(0), inline_script(tag.group(0), body, name), 1)

    if back_layer_body is not None:
        if "</script" in back_layer_body.lower():
            raise SystemExit("в features/back-layer.js есть </script — inline-подмена невозможна")
        tag = '<script id="test-back-layer">\n' + back_layer_body + "\n</script>\n"
        if "</body>" in html:
            html = html.replace("</body>", tag + "</body>", 1)
        else:
            html += tag

    css_blocks = []
    # Порядок блоков — это каскад: берём упорядоченный кортеж помощника как
    # есть и дописываем остальные стили после него (раунд 2/5, set() терял порядок).
    module_files = style_module_sources.files(root)
    for rel in module_files + OTHER_STYLE_FILES:
        p = root / rel
        if not p.is_file():
            if rel in module_files:
                missing.append(rel)
                continue
            p = SOURCE / rel
        if not p.is_file():
            missing.append(rel)
            continue
        css = p.read_text(encoding="utf-8")
        if "</style" in css.lower():
            raise SystemExit("в %s есть </style — inline-подмена невозможна" % rel)
        raw = css.encode("utf-8")
        digests.append({"file": rel, "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)})
        css_blocks.append('<style data-source-style="%s">\n%s\n</style>' % (rel, css))
    if css_blocks:
        if "</head>" in html:
            html = html.replace("</head>", "\n".join(css_blocks) + "\n</head>", 1)
        else:
            html = "\n".join(css_blocks) + "\n" + html
    return html, digests, missing, lazy_assets


def make_handler(page_override=None, lazy_assets=None):
    class Handler(http.server.SimpleHTTPRequestHandler):
        extensions_map = {
            **http.server.SimpleHTTPRequestHandler.extensions_map,
            ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
            ".json": "application/json", ".html": "text/html; charset=utf-8",
            ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json",
        }

        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

        def do_GET(self):
            path, _, query = self.path.partition("?")
            if lazy_assets and path in lazy_assets:
                body = lazy_assets[path].encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/javascript; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)
                return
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
        text = name + (": " + message if message else "")
        failures.append(text)
        print("  FAIL:", text, flush=True)


def api_payload(path):
    if path == "/api/v1/chat":
        return {"messages": [], "unread": 0, "pushPublicKey": "", "pushDead": False}
    if path == "/api/v1/bugs":
        return API_LIST
    if path == "/api/v1/bugs/batches":
        return {"batches": [], "pending": []}
    if path == "/api/v1/bugs/events":
        return {"format": "samosval-bug-events", "version": 1, "events": []}
    if path == "/api/v1/bugs/plan":
        return {"counts": {}, "items": []}
    if path == "/api/v1/bugs/service":
        return {"paused": False, "pausedAt": None, "pausedBy": None, "note": None}
    if path == "/api/v1/bugs/quarantine":
        return {"counts": {"quarantined": 0}, "items": []}
    if path == "/api/v1/bugs/run":
        return {"active": None, "next": None, "ready": 0, "last": None, "paused": False}
    if path == "/api/v1/bugs/releases/rollback":
        return {"active": None, "last": None}
    if path == "/version.json":
        return {"version": "1.17.107"}
    return {"ok": True}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--built", action="store_true", help="собранная страница без подмен")
    parser.add_argument("--source", action="store_true", help="актуальные исходники (режим по умолчанию)")
    parser.add_argument("--from", dest="from_dir", default=None,
                        help="каталог копии дерева для RED (как --source, но из копии)")
    parser.add_argument("--headless", action="store_true", help="без окна (режим всегда headless=True)")
    parser.add_argument("--chromium", default=None, help="путь к исполняемому файлу Chromium")
    parser.add_argument("--shots", default=None, help="каталог для снимков и report.json")
    args = parser.parse_args()

    if args.built and (args.source or args.from_dir):
        raise SystemExit("--built несовместим с --source/--from")
    use_source = not args.built
    headless = True
    if os.environ.get("DISPLAY") is not None or os.environ.get("WAYLAND_DISPLAY") is not None:
        raise SystemExit("запрещённые DISPLAY/WAYLAND_DISPLAY в окружении: окна и :99 запрещены")

    page_override, digests, missing, lazy_assets = (None, [], [], {})
    if use_source:
        base = Path(args.from_dir) if args.from_dir else SOURCE
        page_override, digests, missing, lazy_assets = source_page(args.from_dir)
        print("РЕЖИМ: исходники %s (core, %s, CSS)" % (base, ", ".join(FEATURE_MODULES)))
        print("  ИСТОЧНИКОВ подставлено: %d" % len(digests))
        for d in digests:
            if d["file"] in ("back-layer", "back-layer (новый модуль)", "bug-report", "pretty-confirm", "chat-window", "settings-hub"):
                print("  ИСТОЧНИК: %-34s sha256=%s  %d байт" % (d["file"], d["sha256"], d["bytes"]))
        if missing:
            print("  ОТСУТСТВУЕТ (ожидаемо для RED): %s" % ", ".join(missing))
    else:
        print("РЕЖИМ: собранная страница как есть (без подмен)")

    shots = Path(args.shots) if args.shots else None
    if shots:
        shots.mkdir(parents=True, exist_ok=True)
    export_dir = shots if shots else Path(tempfile.mkdtemp(prefix="p33-back-", dir="/tmp/opencode"))

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0),
                                            make_handler(page_override, lazy_assets))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = "http://127.0.0.1:%d" % server.server_port
    page_url = base_url + PAGE_PATH + ("?src=1" if use_source else "")

    print("ЗАПУСК: headless=%s sandbox=True args=[] DISPLAY=%r WAYLAND_DISPLAY=%r" % (
        headless, os.environ.get("DISPLAY"), os.environ.get("WAYLAND_DISPLAY")))
    failures = []
    page_errors = []
    console_errors = []
    expected_console_errors = []
    external_requests = []
    failed_local = []
    api_requests = []
    measured = {
        "mode": "built" if args.built else ("from:" + str(args.from_dir) if args.from_dir else "source"),
        "sources": digests, "missing": missing, "sandbox": True,
        "launch": {"headless": headless, "chromium_sandbox": True, "args": [],
                   "service_workers": "block", "display": os.environ.get("DISPLAY"),
                   "wayland": os.environ.get("WAYLAND_DISPLAY")},
        "viewport": {"width": 393, "height": 852}, "loopback": base_url,
        "limits": {"max_trucks": 30, "max_trips_per_truck": 20},
    }
    expect_failure_console = {"on": False}

    def route_request(route_obj):
        url = route_obj.request.url
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme in ("data", "blob"):
            route_obj.continue_()
            return
        if parsed.scheme == "http" and parsed.hostname == "127.0.0.1" and parsed.port == server.server_port:
            if parsed.path.startswith("/api/") or parsed.path == "/version.json":
                try:
                    body = route_obj.request.post_data or ""
                except Exception:
                    body = ""
                api_requests.append({"method": route_obj.request.method, "path": parsed.path,
                                     "query": parsed.query, "body": body[:500]})
                route_obj.fulfill(status=200, content_type="application/json",
                                  body=json.dumps(api_payload(parsed.path)))
                return
            route_obj.continue_()
            return
        external_requests.append(url)
        route_obj.abort()

    def top(page):
        return page.evaluate("() => typeof window.__wtCloseTopLayer === 'function' ? window.__wtCloseTopLayer() : null")

    def close_top(page, label, expect=True):
        value = top(page)
        check(failures, label + "/результат", value is expect, "получено %r" % (value,))
        if expect and value is not True:
            # RED-диагностика: после зафиксированного провала снимаем зависшее
            # подтверждение штатной отменой, чтобы следующие сценарии не
            # упирались в перекрытый клик. В GREEN сюда не попадаем.
            page.evaluate("""() => {
              if (document.querySelector('.pcm-overlay.pcm-open')
                  && typeof window.__closeActiveConfirmation === 'function') {
                window.__closeActiveConfirmation(false);
              }
            }""")
            page.wait_for_timeout(350)
        return value

    def click_ui(page, selector, timeout=2500):
        # Настоящий клик мышью/пальцем. В RED перекрытый слой может не дать
        # кликнуть: фиксируем провал и продолжаем сценарий штатным DOM-кликом,
        # чтобы собрать полный список FAIL без таймаута. В GREEN сюда не попадаем.
        try:
            page.click(selector, timeout=timeout)
            return True
        except Exception as exc:
            check(failures, "клик/" + selector, False, str(exc).splitlines()[0])
            page.evaluate("""(sel) => {
              const n = document.querySelector(sel);
              if (n && typeof n.click === 'function') n.click();
            }""", selector)
            return False

    def reset_layers(page):
        # Начало сценария с чистого листа. В GREEN здесь всё уже закрыто;
        # в RED это позволяет собрать полный список провалов без таймаутов
        # клика по перекрытой кнопке. Все закрытия — штатные (отмена, не согласие).
        page.evaluate("""() => {
          const click = (sel, scope) => {
            const n = (scope || document).querySelector(sel);
            if (n && typeof n.click === 'function') { n.click(); return true; }
            return false;
          };
          const cancel = () => {
            if (document.querySelector('.pcm-overlay.pcm-open')
                && typeof window.__closeActiveConfirmation === 'function') {
              window.__closeActiveConfirmation(false);
            }
          };
          for (let i = 0; i < 12; i++) {
            cancel();
            if (click('.bug-report-mark .btn-secondary')) continue;
            if (click('.bug-report-shot-view__close')) continue;
            if (document.querySelector('.bug-bulk-modal') && click('.bug-bulk-modal [data-bug-bulk-reason-cancel]')) continue;
            if (document.querySelector('.error-panel.open') && click('.error-panel-close')) continue;
            const bug = document.querySelector('.bug-report-dialog[open]');
            if (bug && click('[data-bug-cancel]', bug)) continue;
            if (document.querySelector('#wtDiagOverlay.is-open') && click('#wtDiagOverlay [data-action="close"]')) continue;
            if (document.querySelector('#wtAccountMenu') && click('.wt-acct-close')) continue;
            if (document.querySelector('#settingsCategoryModal.modal.open') && click('#settingsCategoryModal [data-back]')) continue;
            if (document.querySelector('#settingsModal.modal.open')) {
              if (typeof window.closeSettingsModal === 'function') { window.closeSettingsModal(); continue; }
              if (click('#settingsModal .btn-del')) continue;
            }
            if (document.querySelector('.tp-overlay.dir-overlay') && click('.tp-overlay.dir-overlay [data-dir="close"]')) continue;
            if (document.querySelector('.tp-overlay:not(.dir-overlay)') && click('.tp-overlay:not(.dir-overlay) [data-tp="close"]')) continue;
            const online = document.getElementById('onlineSheet');
            if (online && !online.hidden && click('.online-close', online)) continue;
            const modal = document.querySelector('.modal.open');
            if (modal && click('.btn-del', modal)) continue;
            if (document.querySelector('#chatWindow') && window.wtChatWindow
                && window.wtChatWindow.isOpen()) { window.wtChatWindow.close(); continue; }
            const dialog = document.querySelector('dialog[open]');
            if (dialog) {
              const btn = dialog.querySelector('.sheet-tools [data-action="close"], [data-action="close"], .release-heading button, .arcade-close');
              if (btn && typeof btn.click === 'function') { btn.click(); continue; }
              if (typeof dialog.close === 'function') { dialog.close(); continue; }
            }
            break;
          }
        }""")
        page.wait_for_timeout(300)

    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(executable_path=args.chromium, headless=headless,
                                           chromium_sandbox=True, args=[])
            try:
                context = browser.new_context(viewport={"width": 393, "height": 852},
                                              device_scale_factor=1, is_mobile=True,
                                              has_touch=True, service_workers="block")
                context.route("**/*", route_request)
                def on_console(msg):
                    if msg.type != "error":
                        return
                    text = msg.text
                    if expect_failure_console["on"] and "Не удалось подготовить скриншот" in text:
                        expected_console_errors.append(text)
                    else:
                        console_errors.append(text)

                def on_failed(req):
                    if not any(req.url == u for u in external_requests):
                        failed_local.append(req.url)

                def attach(p):
                    p.on("pageerror", lambda e: page_errors.append(str(e)))
                    p.on("console", on_console)
                    p.on("requestfailed", on_failed)

                page = context.new_page()
                attach(page)

                def snap(name):
                    if shots:
                        page.screenshot(path=str(shots / name), full_page=False)

                def state(js):
                    return page.evaluate(js)

                # --- 0. Старт и пустой стек ---
                page.goto(page_url, wait_until="domcontentloaded")
                page.wait_for_function(
                    "() => typeof window.switchTab === 'function'"
                    " && typeof window.wtChatWindow === 'object'"
                    " && typeof window.showConfirmModal === 'function'"
                    " && typeof window.SamosvalBugReport === 'object'",
                    timeout=15000)
                fixture = page.evaluate(FIXTURE)
                page.wait_for_timeout(300)
                check(failures, "старт/fixture", fixture.get("permsReady") == "1" and fixture.get("session") is True,
                      repr(fixture))
                check(failures, "старт/есть __wtCloseTopLayer", fixture.get("hasBackLayer") is True,
                      "window.__wtCloseTopLayer отсутствует (RED до продукта)")
                close_top(page, "пустой-стек", False)
                snap("01-empty.png")

                # --- 1. Подтверждение над черновиком правки ---
                page.evaluate("() => { window.SamosvalBugReport.open(); }")
                page.wait_for_timeout(250)
                page.evaluate("() => { const t = document.querySelector('[data-bug-message]'); t.value = 'Черновик правки'; }")
                page.evaluate("""() => {
                  window.__p33Results = {};
                  window.showConfirmModal('Вопрос над правкой', '<b>Черновик останется.</b>', {})
                    .then(v => { window.__p33Results.q1 = v; });
                }""")
                page.wait_for_timeout(80)
                c = state("""() => ({
                  open: document.querySelectorAll('.pcm-overlay.pcm-open').length,
                  all: document.querySelectorAll('.pcm-overlay').length,
                  activeFn: typeof window.__closeActiveConfirmation,
                  title: (document.querySelector('.pcm-overlay.pcm-open .pcm-title') || {}).textContent || '',
                  bugOpen: !!document.querySelector('.bug-report-dialog[open]'),
                })""")
                check(failures, "подтверждение/открыто", c["open"] == 1 and c["title"] == "Вопрос над правкой", repr(c))
                check(failures, "подтверждение/жалоба-под-ним", c["bugOpen"] is True, repr(c))
                snap("02-confirm-over-draft.png")
                close_top(page, "подтверждение/верх", True)
                c = state("""() => ({
                  pcmOpen: document.querySelectorAll('.pcm-overlay.pcm-open').length,
                  all: document.querySelectorAll('.pcm-overlay').length,
                  activeFn: window.__closeActiveConfirmation,
                })""")
                check(failures, "подтверждение/сразу-без-pcm-open", c["pcmOpen"] == 0, repr(c))
                page.wait_for_timeout(340)
                r = state("""() => ({
                  all: document.querySelectorAll('.pcm-overlay').length,
                  activeFn: window.__closeActiveConfirmation,
                  q1: window.__p33Results.q1,
                  draft: (document.querySelector('[data-bug-message]') || {}).value || '',
                  bugOpen: !!document.querySelector('.bug-report-dialog[open]'),
                })""")
                check(failures, "подтверждение/отмена-не-согласие", r["q1"] is False, repr(r))
                check(failures, "подтверждение/удалено", r["all"] == 0 and r["activeFn"] is None, repr(r))
                check(failures, "подтверждение/черновик-сохранён", r["draft"] == "Черновик правки", repr(r))
                check(failures, "подтверждение/жалоба-осталась", r["bugOpen"] is True, repr(r))

                # Закрываем жалобу, открытую для черновика: под ней больше слоёв нет.
                close_top(page, "жалоба/закрытие-после-черновика", True)
                page.wait_for_timeout(80)
                check(failures, "жалоба/закрыта-штатно",
                      state("() => !document.querySelector('.bug-report-dialog[open]')") is True)

                reset_layers(page)
                # --- 2. Два последовательных вопроса ---
                page.evaluate("""() => {
                  window.__p33Results = {};
                  window.showConfirmModal('Первый', 'Один', {}).then(v => { window.__p33Results.first = v; });
                }""")
                page.wait_for_timeout(50)
                page.evaluate("""() => {
                  window.showConfirmModal('Второй', 'Два', {}).then(v => { window.__p33Results.second = v; });
                }""")
                page.wait_for_timeout(80)
                s = state("""() => ({
                  all: document.querySelectorAll('.pcm-overlay').length,
                  active: document.querySelectorAll('.pcm-overlay.pcm-open').length,
                  activeTitle: (document.querySelector('.pcm-overlay.pcm-open .pcm-title') || {}).textContent || '',
                  stale: Array.from(document.querySelectorAll('.pcm-overlay:not(.pcm-open) .pcm-title')).map(n => n.textContent),
                })""")
                check(failures, "два-вопроса/старый-узел-ещё-в-DOM", s["all"] == 2 and s["stale"] == ["Первый"], repr(s))
                check(failures, "два-вопроса/активен-новый", s["active"] == 1 and s["activeTitle"] == "Второй", repr(s))
                close_top(page, "два-вопроса/новый-закрыт", True)
                # Старый узел без pcm-open уже закрывается (280 мс до удаления):
                # нажатие поглощается, а не уходит в историю/выход и не отменяет
                # новый вопрос повторно.
                close_top(page, "два-вопроса/старый-хвост-поглощает", True)
                page.wait_for_timeout(340)
                r2 = state("""() => ({
                  all: document.querySelectorAll('.pcm-overlay').length,
                  first: window.__p33Results.first,
                  second: window.__p33Results.second,
                })""")
                check(failures, "два-вопроса/оба-отменены", r2["all"] == 0 and r2["first"] is False and r2["second"] is False,
                      repr(r2))
                close_top(page, "два-вопроса/пусто-после", False)

                reset_layers(page)
                # --- 3. Чат: сворачивание 220 мс и новое окно поверх ---
                page.evaluate("() => { window.wtChatWindow.open(); }")
                page.wait_for_timeout(120)
                ch = state("""() => ({
                  isOpen: window.wtChatWindow.isOpen(),
                  hidden: document.getElementById('chatWindow').hidden,
                  out: document.getElementById('chatWindow').classList.contains('chat-window-out'),
                })""")
                check(failures, "чат/открыт", ch["isOpen"] is True and ch["hidden"] is False, repr(ch))
                snap("03-chat.png")
                close_top(page, "чат/верх", True)
                ch2 = state("""() => ({
                  isOpen: window.wtChatWindow.isOpen(),
                  hidden: document.getElementById('chatWindow').hidden,
                  out: document.getElementById('chatWindow').classList.contains('chat-window-out'),
                })""")
                check(failures, "чат/сворачивается-220мс", ch2["isOpen"] is True and ch2["hidden"] is False and ch2["out"] is True,
                      repr(ch2))
                # Повтор во время сворачивания поглощается: иначе false в Android
                # означает историю/выход из приложения, пока окно ещё на экране.
                close_top(page, "чат/повтор-во-время-сворачивания-поглощён", True)
                page.wait_for_timeout(280)
                ch3 = state("""() => ({
                  isOpen: window.wtChatWindow.isOpen(),
                  hidden: document.getElementById('chatWindow').hidden,
                  out: document.getElementById('chatWindow').classList.contains('chat-window-out'),
                })""")
                check(failures, "чат/свернулся", ch3["isOpen"] is False and ch3["hidden"] is True and ch3["out"] is False, repr(ch3))
                # После анимации стек снова пуст: повтор работает штатно.
                close_top(page, "чат/пусто-после-сворачивания", False)

                # Новое окно поверх сворачивающегося чата: закрывается именно оно.
                page.evaluate("() => { window.wtChatWindow.open(); }")
                page.wait_for_timeout(100)
                close_top(page, "чат-новое-окно/чат-сворачивается", True)
                page.evaluate("""() => {
                  window.__p33Results = {};
                  window.showConfirmModal('Новое окно', 'Поверх чата', {}).then(v => { window.__p33Results.overChat = v; });
                }""")
                page.wait_for_timeout(80)
                close_top(page, "чат-новое-окно/новое-закрыто", True)
                page.wait_for_timeout(340)
                r3 = state("""() => ({
                  overChat: window.__p33Results.overChat,
                  chatOpen: window.wtChatWindow.isOpen(),
                  chatHidden: document.getElementById('chatWindow').hidden,
                  pcm: document.querySelectorAll('.pcm-overlay').length,
                })""")
                check(failures, "чат-новое-окно/подтверждение-отменено-чат-свёрнут",
                      r3["overChat"] is False and r3["chatOpen"] is False and r3["chatHidden"] is True and r3["pcm"] == 0,
                      repr(r3))

                reset_layers(page)
                # --- 3b. Быстрый повтор Назад: два вызова подряд во время анимации ---
                page.evaluate("() => { window.SamosvalBugReport.open(); }")
                page.wait_for_timeout(120)
                page.evaluate("() => { window.wtChatWindow.open(); }")
                page.wait_for_timeout(120)
                rapid = state("""() => {
                  const first = window.__wtCloseTopLayer();
                  const second = window.__wtCloseTopLayer();
                  return {first, second,
                          chatOut: document.getElementById('chatWindow').classList.contains('chat-window-out'),
                          bugOpen: !!document.querySelector('.bug-report-dialog[open]')};
                }""")
                check(failures, "быстрый-повтор/оба-вызова-поглощены-без-выхода",
                      rapid["first"] is True and rapid["second"] is True and rapid["bugOpen"] is True
                      and rapid["chatOut"] is True, repr(rapid))
                page.wait_for_timeout(280)
                r3b = state("""() => ({
                  chatOpen: window.wtChatWindow.isOpen(),
                  chatHidden: document.getElementById('chatWindow').hidden,
                  bugOpen: !!document.querySelector('.bug-report-dialog[open]'),
                })""")
                check(failures, "быстрый-повтор/чат-свёрнут-жалоба-жива",
                      r3b["chatOpen"] is False and r3b["chatHidden"] is True and r3b["bugOpen"] is True, repr(r3b))
                close_top(page, "быстрый-повтор/следующее-нажатие-закрывает-жалобу", True)
                page.wait_for_timeout(100)
                check(failures, "быстрый-повтор/жалоба-закрыта-после-анимации",
                      state("() => !document.querySelector('.bug-report-dialog[open]')") is True)
                close_top(page, "быстрый-повтор/пусто-после", False)

                reset_layers(page)
                # --- 4. Жалоба и чат в реально достижимом порядке ---
                # Сначала открываем жалобу, затем впервые чат: панель чата встаёт в body позже.
                page.evaluate("() => { window.SamosvalBugReport.open(); }")
                page.wait_for_timeout(120)
                page.evaluate("() => { window.wtChatWindow.open(); }")
                page.wait_for_timeout(120)
                order1 = state("""() => {
                  const b = document.querySelector('.bug-report-dialog');
                  const c = document.getElementById('chatWindow');
                  const br = b.getBoundingClientRect(), cr = c.getBoundingClientRect();
                  const x = Math.max(br.left, cr.left) + 8;
                  const y = Math.max(br.top, cr.top) + 8;
                  const hits = document.elementsFromPoint(x, y).map(e => e.id || e.className || e.tagName);
                  return {bugOpen: b.open, chatOpen: window.wtChatWindow.isOpen(), hits: hits.slice(0, 6),
                          chatAfterBug: !!(b.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING)};
                }""")
                check(failures, "порядок-жалоба-чат/чат-выше", order1["chatAfterBug"] is True, repr(order1))
                close_top(page, "порядок-жалоба-чат/чат-закрыт", True)
                page.wait_for_timeout(280)
                r4 = state("""() => ({
                  chatOpen: window.wtChatWindow.isOpen(),
                  chatHidden: document.getElementById('chatWindow').hidden,
                  bugOpen: !!document.querySelector('.bug-report-dialog[open]'),
                })""")
                check(failures, "порядок-жалоба-чат/жалоба-осталась", r4["chatOpen"] is False and r4["bugOpen"] is True,
                      repr(r4))
                # Чат создан в DOM после окна жалобы, поэтому он остаётся выше:
                # после его закрытия жалоба всё ещё открыта.
                page.evaluate("() => { window.wtChatWindow.open(); }")
                page.wait_for_timeout(120)
                order2 = state("""() => {
                  const b = document.querySelector('.bug-report-dialog');
                  const c = document.getElementById('chatWindow');
                  return {chatAfterBug: !!(b.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING)};
                }""")
                check(failures, "порядок-чат-жалоба/чат-выше-по-порядку-DOM", order2["chatAfterBug"] is True, repr(order2))
                close_top(page, "порядок-чат-жалоба/чат-закрыт", True)
                page.wait_for_timeout(280)
                r5 = state("""() => ({
                  chatOpen: window.wtChatWindow.isOpen(),
                  bugOpen: !!document.querySelector('.bug-report-dialog[open]'),
                })""")
                check(failures, "порядок-чат-жалоба/жалоба-осталась", r5["chatOpen"] is False and r5["bugOpen"] is True, repr(r5))
                close_top(page, "порядок-чат-жалоба/жалоба-закрыта", True)
                page.wait_for_timeout(80)
                check(failures, "порядок-чат-жалоба/всё-закрыто",
                      state("() => !document.querySelector('.bug-report-dialog[open]') && !window.wtChatWindow.isOpen()") is True)

                # Свежая страница: сначала открыт чат, затем жалоба — жалоба
                # добавлена в DOM позже и перекрывает чат; закрывается она первой.
                page2 = context.new_page()
                attach(page2)
                page2.goto(page_url, wait_until="domcontentloaded")
                page2.wait_for_function(
                    "() => typeof window.switchTab === 'function'"
                    " && typeof window.wtChatWindow === 'object'"
                    " && typeof window.showConfirmModal === 'function'"
                    " && typeof window.SamosvalBugReport === 'object'",
                    timeout=15000)
                page2.evaluate(FIXTURE)
                page2.wait_for_timeout(200)
                page2.evaluate("() => { window.wtChatWindow.open(); }")
                page2.wait_for_timeout(120)
                page2.evaluate("() => { window.SamosvalBugReport.open(); }")
                page2.wait_for_timeout(150)
                order3 = page2.evaluate("""() => {
                  const b = document.querySelector('.bug-report-dialog');
                  const c = document.getElementById('chatWindow');
                  return {chatAfterBug: !!(b.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING),
                          bugOpen: !!(b && b.open), chatOpen: window.wtChatWindow.isOpen()};
                }""")
                check(failures, "свежая/жалоба-выше-чата",
                      order3["chatAfterBug"] is False and order3["bugOpen"] is True and order3["chatOpen"] is True,
                      repr(order3))
                close_top(page2, "свежая/жалоба-закрыта-первой", True)
                page2.wait_for_timeout(80)
                r5b = page2.evaluate("""() => ({
                  bugOpen: !!document.querySelector('.bug-report-dialog[open]'),
                  chatOpen: window.wtChatWindow.isOpen(),
                })""")
                check(failures, "свежая/чат-остался", r5b["bugOpen"] is False and r5b["chatOpen"] is True, repr(r5b))
                close_top(page2, "свежая/чат-закрыт", True)
                page2.wait_for_timeout(280)
                check(failures, "свежая/чат-свёрнут",
                      page2.evaluate("() => !window.wtChatWindow.isOpen() && document.getElementById('chatWindow').hidden") is True)
                page2.close()

                reset_layers(page)
                # --- 5. Вложенные слои жалобы ---
                page.evaluate("() => { window.SamosvalBugReport.open(); }")
                page.wait_for_timeout(150)
                page.evaluate("() => { document.querySelector('[data-bug-message]').value = 'Черновик жалобы'; }")
                click_ui(page, '[data-bug-shot]')
                page.wait_for_function("""() => {
                  const p = document.querySelector('[data-bug-shot-preview]');
                  const i = document.querySelector('[data-bug-shot-img]');
                  return !!(p && !p.hidden && i && (i.src || '').startsWith('data:image/jpeg'));
                }""", timeout=20000)
                page.wait_for_timeout(120)
                snap("04-bug-shot.png")
                # Счётчики keydown-слушателей документа.
                page.evaluate("""() => {
                  window.__p33Keydown = {added: 0, removed: 0, active: new Set()};
                  const add = document.addEventListener.bind(document);
                  const rem = document.removeEventListener.bind(document);
                  document.addEventListener = function(type, fn, opts) {
                    if (type === 'keydown') { window.__p33Keydown.added++; window.__p33Keydown.active.add(fn); }
                    return add(type, fn, opts);
                  };
                  document.removeEventListener = function(type, fn, opts) {
                    if (type === 'keydown') { window.__p33Keydown.removed++; window.__p33Keydown.active.delete(fn); }
                    return rem(type, fn, opts);
                  };
                }""")
                click_ui(page, '[data-bug-shot-img]')
                page.wait_for_selector('.bug-report-shot-view', timeout=3000)
                page.wait_for_timeout(120)
                snap("05-bug-shot-view.png")
                close_top(page, "жалоба/просмотр-снимка-верх", True)
                page.wait_for_timeout(100)
                r6 = state("""() => ({
                  view: document.querySelectorAll('.bug-report-shot-view').length,
                  dialogOpen: !!document.querySelector('.bug-report-dialog[open]'),
                  previewHidden: document.querySelector('[data-bug-shot-preview]').hidden,
                  keydownActive: window.__p33Keydown.active.size,
                  keydownRemoved: window.__p33Keydown.removed,
                })""")
                check(failures, "жалоба/просмотр-закрыт-крестиком-слушатель-снят",
                      r6["view"] == 0 and r6["dialogOpen"] is True and r6["previewHidden"] is False
                      and r6["keydownActive"] == 0 and r6["keydownRemoved"] >= 2, repr(r6))

                # Убираем снимок и проверяем штатную отмену разметки.
                click_ui(page, '[data-bug-shot-remove]')
                page.wait_for_timeout(80)
                check(failures, "жалоба/снимок-убран",
                      state("() => document.querySelector('[data-bug-shot-preview]').hidden") is True)
                click_ui(page, '[data-bug-mark]')
                page.wait_for_selector('.bug-report-mark', timeout=20000)
                page.wait_for_timeout(150)
                mark = state("""() => {
                  const m = document.querySelector('.bug-report-mark');
                  return {buttons: Array.from(m.querySelectorAll('button')).map(b => b.textContent.trim()),
                          dialogOpen: !!document.querySelector('.bug-report-dialog[open]')};
                }""")
                check(failures, "разметка/кнопки-отмена-и-готово", mark["buttons"] == ["Отмена", "Готово"], repr(mark))
                close_top(page, "разметка/верх-отмена", True)
                page.wait_for_timeout(180)
                r7 = state("""() => ({
                  mark: document.querySelectorAll('.bug-report-mark').length,
                  dialogOpen: !!document.querySelector('.bug-report-dialog[open]'),
                  previewHidden: document.querySelector('[data-bug-shot-preview]').hidden,
                  shotLen: (document.querySelector('[data-bug-shot-img]') || {}).src || '',
                  toast: (document.getElementById('toast') || {}).textContent || '',
                  toastClass: (document.getElementById('toast') || {}).className || '',
                  errorPanel: !!document.querySelector('#errorPanel.open'),
                })""")
                check(failures, "разметка/отмена-без-ошибки-и-без-снимка",
                      r7["mark"] == 0 and r7["dialogOpen"] is True and r7["previewHidden"] is True
                      and r7["shotLen"] == "" and "Не удалось подготовить скриншот" not in r7["toast"]
                      and r7["errorPanel"] is False, repr(r7))

                # Настоящий сбой подготовки: toDataURL бросает ошибку.
                click_ui(page, '[data-bug-mark]')
                page.wait_for_selector('.bug-report-mark', timeout=20000)
                page.wait_for_timeout(120)
                page.evaluate("""() => {
                  window.__p33OrigToDataURL = HTMLCanvasElement.prototype.toDataURL;
                  HTMLCanvasElement.prototype.toDataURL = function() { throw new Error('synthetic-toDataURL'); };
                }""")
                expect_failure_console["on"] = True
                click_ui(page, '.bug-report-mark .btn-quick')
                page.wait_for_function("() => !document.querySelector('.bug-report-mark')", timeout=5000)
                page.wait_for_timeout(200)
                expect_failure_console["on"] = False
                page.evaluate("""() => {
                  if (window.__p33OrigToDataURL) HTMLCanvasElement.prototype.toDataURL = window.__p33OrigToDataURL;
                }""")
                r8 = state("""() => ({
                  mark: document.querySelectorAll('.bug-report-mark').length,
                  dialogOpen: !!document.querySelector('.bug-report-dialog[open]'),
                  previewHidden: document.querySelector('[data-bug-shot-preview]').hidden,
                  toast: (document.getElementById('toast') || {}).textContent || '',
                  errorPanel: (document.querySelector('#errorPanel') || {}).textContent || '',
                })""")
                check(failures, "разметка/настоящий-сбой-не-скрыт",
                      r8["mark"] == 0 and r8["dialogOpen"] is True and r8["previewHidden"] is True
                      and ("Не удалось подготовить скриншот" in (r8["toast"] + " " + r8["errorPanel"])),
                      repr(r8))
                check(failures, "разметка/настоящий-сбой-в-консоли", len(expected_console_errors) == 1,
                      repr(expected_console_errors))
                close_top(page, "жалоба/закрытие-после-разметки", True)
                page.wait_for_timeout(100)
                check(failures, "жалоба/закрыта-после-разметки",
                      state("() => !document.querySelector('.bug-report-dialog[open]')") is True)

                reset_layers(page)
                # --- 6. Просмотрщик листа над архивом ---
                page.evaluate("() => { openArchiveModal('a1'); }")
                page.wait_for_timeout(280)
                ar = state("""() => ({
                  open: document.getElementById('archiveModal').classList.contains('open'),
                  paper: !!document.querySelector('#archive-paper-wrapper .paper-report-container'),
                })""")
                check(failures, "архив/открыт-со-листом", ar["open"] is True and ar["paper"] is True, repr(ar))
                click_ui(page, '#archive-paper-wrapper .paper-report-container')
                page.wait_for_selector('#archive-sheet-dialog[open]', timeout=3000)
                page.wait_for_timeout(150)
                snap("06-paper-viewer.png")
                pv = state("""() => {
                  const d = document.getElementById('archive-sheet-dialog');
                  return {open: !!d && d.open, modal: !!d && d.matches(':modal'),
                          archiveOpen: document.getElementById('archiveModal').classList.contains('open')};
                }""")
                check(failures, "просмотрщик/нативный-top-layer-над-архивом",
                      pv["open"] is True and pv["modal"] is True and pv["archiveOpen"] is True, repr(pv))
                close_top(page, "просмотрщик/закрыт-штатной-кнопкой", True)
                page.wait_for_timeout(150)
                r9 = state("""() => ({
                  dialog: !!document.getElementById('archive-sheet-dialog'),
                  archiveOpen: document.getElementById('archiveModal').classList.contains('open'),
                })""")
                check(failures, "просмотрщик/снят-архив-остался", r9["dialog"] is False and r9["archiveOpen"] is True, repr(r9))
                close_top(page, "архив/закрыт-после-просмотрщика", True)
                page.wait_for_timeout(150)
                check(failures, "архив/закрыт",
                      state("() => !document.getElementById('archiveModal').classList.contains('open')") is True)

                reset_layers(page)
                # --- 7. Настройки: свой back() и подменённый closeSettingsModal ---
                page.evaluate("() => { openSettingsModal(); }")
                page.wait_for_timeout(280)
                st = state("""() => ({
                  main: document.getElementById('settingsModal').classList.contains('open'),
                  cat: document.getElementById('settingsCategoryModal').classList.contains('open'),
                })""")
                check(failures, "настройки/главное-окно", st["main"] is True and st["cat"] is False, repr(st))
                click_ui(page, '.settings-tile[data-category="hold"]')
                page.wait_for_timeout(120)
                st2 = state("""() => ({
                  main: document.getElementById('settingsModal').classList.contains('open'),
                  cat: document.getElementById('settingsCategoryModal').classList.contains('open'),
                })""")
                check(failures, "настройки/раздел-открыт", st2["main"] is False and st2["cat"] is True, repr(st2))
                snap("07-settings-category.png")
                close_top(page, "настройки/раздел-назад-к-сетке", True)
                page.wait_for_timeout(120)
                st3 = state("""() => ({
                  main: document.getElementById('settingsModal').classList.contains('open'),
                  cat: document.getElementById('settingsCategoryModal').classList.contains('open'),
                })""")
                check(failures, "настройки/вернулись-к-сетке", st3["main"] is True and st3["cat"] is False, repr(st3))
                # Категория ещё 220 мс затухает поверх сетки: быстрый повтор
                # поглощается, а после анимации следующее нажатие закрывает сетку.
                page.wait_for_timeout(280)
                close_top(page, "настройки/главное-закрыто", True)
                page.wait_for_timeout(120)
                st4 = state("""() => ({
                  main: document.getElementById('settingsModal').classList.contains('open'),
                  cat: document.getElementById('settingsCategoryModal').classList.contains('open'),
                })""")
                check(failures, "настройки/всё-закрыто", st4["main"] is False and st4["cat"] is False, repr(st4))

                reset_layers(page)
                # --- 7b. История версий: нативный showModal поверх всего ---
                # Модуль истории отложен (пункт 19): на старте в странице только
                # заглушка text/plain с src на исходники. Открывать нужно штатным
                # путём — нажатием на номер версии, а не вызовом из теста.
                lazy_before = state("""() => ({
                  state: window.__wtLazy ? window.__wtLazy.state('history') : null,
                  dialog: !!document.getElementById('releaseHistoryDialog'),
                })""")
                check(failures, "история/до-нажатия-не-загружена",
                      lazy_before["state"] == "idle" and lazy_before["dialog"] is False, repr(lazy_before))
                click_ui(page, '#hdrVersionLabel')
                page.wait_for_selector('#releaseHistoryDialog[open]', timeout=5000)
                lazy_after = state("() => (window.__wtLazy ? window.__wtLazy.state('history') : null)")
                check(failures, "история/загружена-по-нажатию", lazy_after == "loaded", repr(lazy_after))
                page.wait_for_timeout(120)
                snap("07b-release-history.png")
                rh = state("""() => {
                  const d = document.getElementById('releaseHistoryDialog');
                  return {open: !!d && d.open, modal: !!d && d.matches(':modal'),
                          className: d ? d.className : ''};
                }""")
                check(failures, "история/нативный-диалог-открыт",
                      rh["open"] is True and rh["modal"] is True and "release-dialog" in rh["className"], repr(rh))
                close_top(page, "история/закрыта", True)
                page.wait_for_timeout(150)
                rh2 = state("""() => ({
                  dialog: !!document.getElementById('releaseHistoryDialog'),
                  openDialogs: document.querySelectorAll('dialog[open]').length,
                })""")
                check(failures, "история/удалена-штатным-close",
                      rh2["dialog"] is False and rh2["openDialogs"] == 0, repr(rh2))
                close_top(page, "история/пусто-после", False)

                reset_layers(page)
                # --- 8. Меню аккаунта: без выхода и смены профиля ---
                page.evaluate("""() => {
                  window.__p33SessionBefore = JSON.stringify(wtSession);
                  window.__p33AuthCalls = 0;
                  const orig = window.applyNasSession;
                  window.__p33OrigApply = orig;
                  if (typeof orig === 'function') {
                    window.applyNasSession = function() { window.__p33AuthCalls++; return orig.apply(this, arguments); };
                  }
                  handleUserBadgeClick();
                }""")
                page.wait_for_selector('#wtAccountMenu', timeout=3000)
                page.wait_for_timeout(120)
                snap("08-account-menu.png")
                am = state("""() => ({
                  exists: !!document.getElementById('wtAccountMenu'),
                  sheet: !!document.querySelector('#wtAccountMenu .wt-acct-sheet[role="dialog"]'),
                  close: !!document.querySelector('#wtAccountMenu .wt-acct-close'),
                  authDisplay: getComputedStyle(document.getElementById('authOverlay')).display,
                })""")
                check(failures, "меню-аккаунта/открыто-штатно",
                      am["exists"] and am["sheet"] and am["close"] and am["authDisplay"] == "none", repr(am))
                close_top(page, "меню-аккаунта/верх", True)
                page.wait_for_timeout(100)
                am2 = state("""() => ({
                  exists: !!document.getElementById('wtAccountMenu'),
                  sessionSame: JSON.stringify(wtSession) === window.__p33SessionBefore,
                  authCalls: window.__p33AuthCalls,
                  authDisplay: getComputedStyle(document.getElementById('authOverlay')).display,
                  hash: location.hash,
                  path: location.pathname,
                })""")
                check(failures, "меню-аккаунта/закрыто-без-выхода-и-смены",
                      am2["exists"] is False and am2["sessionSame"] is True and am2["authCalls"] == 0
                      and am2["authDisplay"] == "none", repr(am2))
                page.evaluate("""() => {
                  if (window.__p33OrigApply) window.applyNasSession = window.__p33OrigApply;
                }""")

                reset_layers(page)
                # --- 9. Статические .modal.open: accountModal/pluginEditModal/shiftManagementModal ---
                page.evaluate("() => { window.openDebugAccounts(); }")
                page.wait_for_timeout(260)
                check(failures, "accountModal/открыт",
                      state("() => document.getElementById('accountModal').classList.contains('open')") is True)
                close_top(page, "accountModal/закрыт", True)
                page.wait_for_timeout(100)
                check(failures, "accountModal/снят",
                      state("() => !document.getElementById('accountModal').classList.contains('open')") is True)

                page.evaluate("() => { openPluginModal(''); }")
                page.wait_for_timeout(260)
                check(failures, "pluginEditModal/открыт",
                      state("() => document.getElementById('pluginEditModal').classList.contains('open')") is True)
                close_top(page, "pluginEditModal/закрыт", True)
                page.wait_for_timeout(100)
                check(failures, "pluginEditModal/снят",
                      state("() => !document.getElementById('pluginEditModal').classList.contains('open')") is True)

                page.evaluate("() => { window.openShiftManagement(); }")
                page.wait_for_timeout(260)
                check(failures, "shiftManagementModal/открыт",
                      state("() => document.getElementById('shiftManagementModal').classList.contains('open')") is True)
                close_top(page, "shiftManagementModal/закрыт", True)
                page.wait_for_timeout(100)
                check(failures, "shiftManagementModal/снят",
                      state("() => !document.getElementById('shiftManagementModal').classList.contains('open')") is True)

                reset_layers(page)
                # --- 10. Динамические окна: телефон и направление ---
                page.evaluate("() => { openTruckPhoneModal('t1'); }")
                page.wait_for_timeout(120)
                tp = state("""() => ({
                  phone: document.querySelectorAll('.tp-overlay:not(.dir-overlay)').length,
                  closeBtn: !!document.querySelector('.tp-overlay:not(.dir-overlay) [data-tp="close"]'),
                })""")
                check(failures, "телефон/открыт", tp["phone"] == 1 and tp["closeBtn"] is True, repr(tp))
                close_top(page, "телефон/закрыт-удалением", True)
                page.wait_for_timeout(100)
                check(failures, "телефон/снят",
                      state("() => document.querySelectorAll('.tp-overlay:not(.dir-overlay)').length === 0") is True)

                page.evaluate("() => { openDirectionModal('t1'); }")
                page.wait_for_timeout(120)
                dr = state("""() => ({
                  dir: document.querySelectorAll('.tp-overlay.dir-overlay').length,
                  closeBtn: !!document.querySelector('.tp-overlay.dir-overlay [data-dir="close"]'),
                })""")
                check(failures, "направление/открыто", dr["dir"] == 1 and dr["closeBtn"] is True, repr(dr))
                close_top(page, "направление/закрыто-удалением", True)
                page.wait_for_timeout(100)
                check(failures, "направление/снято",
                      state("() => document.querySelectorAll('.tp-overlay.dir-overlay').length === 0") is True)

                reset_layers(page)
                # --- 11. Онлайн-лист и диагностика (z 12100, задержка 180 мс) ---
                page.evaluate("""() => {
                  window.__p33Online = WorkingTestOnline.createOnlineScreen({
                    doc: document,
                    mount: document.getElementById('onlineSheet'),
                    transport: {
                      readPresenceOverview: () => Promise.resolve({ok: false, code: 'synthetic'}),
                      presenceHeartbeat: () => Promise.resolve({ok: false}),
                      readShiftMemberRights: () => Promise.resolve({ok: false}),
                      saveShiftMemberRights: () => Promise.resolve({ok: false}),
                    },
                    now: () => Date.now(),
                    onDiagnostics: () => showSyncDiagnostics(),
                    requests: () => [],
                    me: () => ({uid: 'p33_user', role: 'admin', name: 'П33'}),
                    onCount: () => {},
                  });
                  window.__p33Online.open();
                }""")
                page.wait_for_timeout(180)
                on = state("""() => {
                  const m = document.getElementById('onlineSheet');
                  return {hidden: m.hidden, closeBtn: !!m.querySelector('.online-close'),
                          diagBtn: !!m.querySelector('.online-diag')};
                }""")
                check(failures, "онлайн/лист-открыт", on["hidden"] is False and on["closeBtn"] and on["diagBtn"], repr(on))
                click_ui(page, '#onlineSheet .online-diag')
                page.wait_for_selector('#wtDiagOverlay.is-open', timeout=3000)
                page.wait_for_timeout(240)
                snap("09-diagnostics-over-online.png")
                dg = state("""() => {
                  const o = document.getElementById('wtDiagOverlay');
                  const cs = getComputedStyle(o);
                  return {open: o.classList.contains('is-open'), opacity: parseFloat(cs.opacity || '1'),
                          onlineHidden: document.getElementById('onlineSheet').hidden};
                }""")
                check(failures, "диагностика/открыта-над-онлайн",
                      dg["open"] is True and dg["opacity"] > 0.9 and dg["onlineHidden"] is False, repr(dg))
                close_top(page, "диагностика/верх", True)
                dg2 = state("""() => {
                  const o = document.getElementById('wtDiagOverlay');
                  return {inDom: !!o, isOpen: !!(o && o.classList.contains('is-open')),
                          onlineHidden: document.getElementById('onlineSheet').hidden};
                }""")
                check(failures, "диагностика/сразу-без-is-open-онлайн-жив",
                      dg2["inDom"] is True and dg2["isOpen"] is False and dg2["onlineHidden"] is False, repr(dg2))
                # Закрывающийся overlay ещё 180 мс в DOM: повтор поглощается и не
                # выходит из приложения, онлайн-лист остаётся открытым.
                close_top(page, "диагностика/повтор-во-время-снятия-поглощён", True)
                check(failures, "диагностика/повтор-онлайн-жив",
                      state("() => document.getElementById('onlineSheet').hidden === false") is True)
                page.wait_for_timeout(240)
                check(failures, "диагностика/снята-через-180мс",
                      state("() => !document.getElementById('wtDiagOverlay')") is True)
                check(failures, "онлайн/остался-открыт",
                      state("() => document.getElementById('onlineSheet').hidden === false") is True)
                # Закрывающаяся диагностика 180 мс поглощает повтор; после её
                # исчезновения следующее нажатие закрывает онлайн.
                click_ui(page, '#onlineSheet .online-diag')
                page.wait_for_selector('#wtDiagOverlay.is-open', timeout=3000)
                page.wait_for_timeout(220)
                close_top(page, "диагностика-повтор/диагностика-закрыта", True)
                page.wait_for_timeout(240)
                close_top(page, "диагностика-повтор/следом-онлайн", True)
                page.wait_for_timeout(240)
                r10 = state("""() => ({
                  onlineHidden: document.getElementById('onlineSheet').hidden,
                  diag: !!document.getElementById('wtDiagOverlay'),
                })""")
                check(failures, "диагностика-повтор/онлайн-закрыт-диагностика-снята",
                      r10["onlineHidden"] is True and r10["diag"] is False, repr(r10))
                # Новое окно поверх закрывающейся диагностики: закрывается новое, онлайн остаётся.
                page.evaluate("() => { window.__p33Online.open(); }")
                page.wait_for_timeout(120)
                click_ui(page, '#onlineSheet .online-diag')
                page.wait_for_selector('#wtDiagOverlay.is-open', timeout=3000)
                page.wait_for_timeout(220)
                close_top(page, "диагностика-новое/диагностика-закрыта", True)
                page.evaluate("""() => {
                  window.__p33Results = {};
                  window.showConfirmModal('Новое поверх диагностики', 'Ок', {})
                    .then(v => { window.__p33Results.overDiag = v; });
                }""")
                page.wait_for_timeout(80)
                close_top(page, "диагностика-новое/подтверждение-закрыто", True)
                page.wait_for_timeout(340)
                r11 = state("""() => ({
                  overDiag: window.__p33Results.overDiag,
                  onlineHidden: document.getElementById('onlineSheet').hidden,
                  diag: !!document.getElementById('wtDiagOverlay'),
                })""")
                check(failures, "диагностика-новое/подтверждение-отменено-онлайн-жив",
                      r11["overDiag"] is False and r11["onlineHidden"] is False and r11["diag"] is False, repr(r11))
                close_top(page, "онлайн/закрыт-после-диагностики", True)
                page.wait_for_timeout(100)
                check(failures, "онлайн/закрыт",
                      state("() => document.getElementById('onlineSheet').hidden === true") is True)

                reset_layers(page)
                # --- 11b. Верхние слои админки и ошибки: .bug-bulk-modal и .error-panel.open ---
                # Синтетическая разметка точно по bug-report-admin.js:429–440;
                # штатная отмена убирает окно (как paint()), согласие
                # «Отклонить и закрыть» не нажимается и не отправляет запрос.
                page.evaluate("() => { window.SamosvalBugReport.open(); }")
                page.wait_for_timeout(150)
                page.evaluate("""() => {
                  window.__p33BulkCancelled = 0;
                  window.__p33BulkSubmitted = 0;
                  const modal = document.createElement('div');
                  modal.className = 'bug-bulk-modal';
                  modal.setAttribute('data-bug-bulk-modal', '');
                  modal.innerHTML = '<div class="bug-bulk-modal__card" role="dialog" aria-modal="true" aria-labelledby="bugBulkReasonTitle">'
                    + '<h3 id="bugBulkReasonTitle">Отклонить 1 жалобу</h3>'
                    + '<p class="bug-bulk-modal__text">Синтетическая проверка причины</p>'
                    + '<label class="bug-bulk-modal__label" for="bugBulkReason">Причина (обязательно)</label>'
                    + '<textarea id="bugBulkReason" class="bug-bulk-modal__reason" data-bug-bulk-reason rows="3"></textarea>'
                    + '<div class="bug-bulk-modal__actions">'
                    + '<button type="button" class="btn btn-secondary btn-small" data-bug-bulk-reason-cancel="1">Назад</button>'
                    + '<button type="button" class="btn btn-danger btn-small" data-bug-bulk-reason-ok="1">Отклонить и закрыть</button>'
                    + '</div></div>';
                  modal.querySelector('[data-bug-bulk-reason-cancel]').addEventListener('click', () => {
                    window.__p33BulkCancelled++;
                    modal.remove();
                  });
                  modal.querySelector('[data-bug-bulk-reason-ok]').addEventListener('click', () => {
                    window.__p33BulkSubmitted++;
                  });
                  document.body.appendChild(modal);
                }""")
                page.wait_for_timeout(120)
                bm = state("""() => {
                  const m = document.querySelector('.bug-bulk-modal');
                  const r = m.getBoundingClientRect();
                  const cs = getComputedStyle(m);
                  return {exists: !!m, z: cs.zIndex, shown: r.width > 0 && r.height > 0,
                          cancel: !!m.querySelector('[data-bug-bulk-reason-cancel]'),
                          bugOpen: !!document.querySelector('.bug-report-dialog[open]')};
                }""")
                check(failures, "bulk/открыт-над-жалобой",
                      bm["exists"] and bm["z"] == "10080" and bm["shown"] and bm["cancel"] and bm["bugOpen"], repr(bm))
                snap("09b-bug-bulk-modal.png")
                # Ошибка (z 10100) выше окна причины (z 10080) и выше жалобы.
                page.evaluate("() => { showErrorPanel('⚠️ Синтетическая ошибка для проверки кнопки «Понятно»', {}); }")
                page.wait_for_selector('#errorPanel.open', timeout=3000)
                page.wait_for_timeout(320)
                ep = state("""() => {
                  const p = document.getElementById('errorPanel');
                  const r = p.getBoundingClientRect();
                  const cs = getComputedStyle(p);
                  return {open: p.classList.contains('open'), z: cs.zIndex, opacity: parseFloat(cs.opacity || '1'),
                          shown: r.width > 0 && r.height > 0,
                          close: !!p.querySelector('.error-panel-close'),
                          closeText: (p.querySelector('.error-panel-close') || {}).textContent || ''};
                }""")
                check(failures, "ошибка/открыта-выше-всех",
                      ep["open"] and ep["z"] == "10100" and ep["opacity"] > 0.9 and ep["shown"]
                      and ep["close"] and ep["closeText"].strip() == "Понятно", repr(ep))
                snap("09c-error-over-bulk.png")
                close_top(page, "ошибка/верх-закрыта-штатной-кнопкой", True)
                page.wait_for_timeout(120)
                r13 = state("""() => ({
                  open: !!document.querySelector('#errorPanel.open'),
                  bulk: !!document.querySelector('.bug-bulk-modal'),
                  bugOpen: !!document.querySelector('.bug-report-dialog[open]'),
                })""")
                check(failures, "ошибка/нижние-слои-не-тронуты",
                      r13["open"] is False and r13["bulk"] is True and r13["bugOpen"] is True, repr(r13))
                # Закрывающаяся панель ошибки ещё исчезает 250 мс: повтор поглощается.
                close_top(page, "ошибка/повтор-во-время-скрытия-поглощён", True)
                page.wait_for_timeout(320)
                close_top(page, "bulk/верх-закрыт-отменой", True)
                page.wait_for_timeout(120)
                r14 = state("""() => ({
                  bulk: !!document.querySelector('.bug-bulk-modal'),
                  cancelled: window.__p33BulkCancelled,
                  submitted: window.__p33BulkSubmitted,
                  bugOpen: !!document.querySelector('.bug-report-dialog[open]'),
                })""")
                check(failures, "bulk/отмена-не-согласие-жалоба-осталась",
                      r14["bulk"] is False and r14["cancelled"] == 1 and r14["submitted"] == 0
                      and r14["bugOpen"] is True, repr(r14))
                close_top(page, "bulk/жалоба-закрыта-после-bulk", True)
                page.wait_for_timeout(100)
                check(failures, "bulk/жалоба-снята",
                      state("() => !document.querySelector('.bug-report-dialog[open]')") is True)
                close_top(page, "bulk/пусто-после", False)

                reset_layers(page)
                # --- 12. Действующий dialog.tn табеля (messages.mjs) ---
                tn = page.evaluate("""async () => {
                  const mod = await import('/working-test/tabel-v2/messages.mjs');
                  window.__p33Submitted = false;
                  window.__p33Tn = mod.dialog('Синтетическая правка', '<label>Объём<input name="volume" value="12"></label>',
                    async () => { window.__p33Submitted = true; });
                  const d = document.querySelector('dialog.tn[open]');
                  return {exists: !!d, modal: !!d && d.matches(':modal'),
                          closeBtn: !!(d && d.querySelector('[data-action="close"]')),
                          form: !!(d && d.querySelector('form'))};
                }""")
                check(failures, "табель-dialog/открыт-нативно",
                      tn["exists"] and tn["modal"] and tn["closeBtn"] and tn["form"], repr(tn))
                page.wait_for_timeout(120)
                snap("10-tabel-dialog.png")
                page.evaluate("() => { const i = document.querySelector('dialog.tn[open] input[name=volume]'); if (i) i.value = '99'; }")
                close_top(page, "табель-dialog/верх", True)
                page.wait_for_timeout(120)
                r12 = state("""() => ({
                  dialogs: document.querySelectorAll('dialog.tn').length,
                  submitted: window.__p33Submitted,
                  activeTab: (document.querySelector('.tab-content.active') || {}).id || '',
                })""")
                check(failures, "табель-dialog/закрыт-без-отправки-и-удалён",
                      r12["dialogs"] == 0 and r12["submitted"] is False, repr(r12))

                # --- 13. Итог: пустой стек и счётчики ---
                close_top(page, "итог/пустой-стек", False)
                snap("11-final.png")

                bug_posts = [r for r in api_requests if r["method"] == "POST" and r["path"].startswith("/api/v1/bugs")]
                auth_posts = [r for r in api_requests if r["method"] == "POST" and r["path"].startswith("/api/v1/auth")]
                check(failures, "сеть/нет-POST-жалобы", len(bug_posts) == 0, json.dumps(bug_posts, ensure_ascii=False))
                check(failures, "сеть/нет-POST-авторизации", len(auth_posts) == 0, json.dumps(auth_posts, ensure_ascii=False))
                check(failures, "ошибки/pageerror", len(page_errors) == 0, repr(page_errors))
                check(failures, "ошибки/консоль-неожиданные", len(console_errors) == 0, repr(console_errors))
                check(failures, "ошибки/внешние-запросы", len(external_requests) == 0, repr(external_requests))
                check(failures, "ошибки/сорванные-локальные", len(failed_local) == 0, repr(failed_local))
                check(failures, "ошибки/ожидаемый-сбой-разметки", len(expected_console_errors) == 1,
                      repr(expected_console_errors))

                report = {
                    "measured": measured,
                    "checks_passed": True,
                    "failures": list(failures),
                    "counts": {
                        "page_errors": len(page_errors),
                        "console_errors_unexpected": len(console_errors),
                        "console_errors_expected": len(expected_console_errors),
                        "external_requests": len(external_requests),
                        "failed_local": len(failed_local),
                        "api_requests": len(api_requests),
                        "bug_posts": len(bug_posts),
                    },
                    "details": {
                        "page_errors": page_errors,
                        "console_errors": console_errors,
                        "expected_console_errors": expected_console_errors,
                        "external_requests": external_requests,
                        "failed_local": failed_local,
                        "api_requests": api_requests,
                    },
                }
                (export_dir / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n",
                                                         encoding="utf-8")
                print("ИТОГ:", "OK" if not failures else "ОШИБКА", "проверок с ошибками:", len(failures))
                for f in failures[:20]:
                    print("  FAIL:", f)
                print("СЧЁТЧИКИ:", json.dumps(report["counts"], ensure_ascii=False))
                context.close()
                browser.close()
            finally:
                browser.close()
    finally:
        server.shutdown()

    if failures:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
