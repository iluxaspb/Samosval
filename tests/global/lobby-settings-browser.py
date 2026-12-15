#!/usr/bin/env python3
"""Аудит 106, пункт 40: матрица настроек приветственного экрана.

Проверяется настоящий Chromium (только headless=True, chromium_sandbox=True,
без DISPLAY и WAYLAND_DISPLAY; окна и :99 запрещены). Режимы страницы:
  * --source (по умолчанию) — актуальные исходники working-test/source;
  * --from <каталог> — копия working-test/source для RED/контроля;
  * --built — собранная index-working-test.html как есть (без подмен) и её
    core.js, как у проверки №39: кандидат после штатной сборки.
Сборка и запись на диск не выполняются; приложение не подменяется.

Граница синтетики одна и узкая: `window.nasV2Shifts = () => ({ transport })`,
где transport — настоящий `WorkingTestV2Transport.createV2Transport({uid,
workspaceId, request})` из 41-v2-transport.js. `request` берёт options.method и
options.operation и делает fetch(path) в свой локальный HTTP-стенд; ответ
маршрута — вымышленный, но по клиентскому контракту (format, revision,
sections как карта роль → раздел → видно). 19-navigation, 41-v2-transport,
52-lobby-settings, подтверждение и сохранение не подменяются. Синтетический
version.json отдаётся с тем же build, что у открытой страницы: иначе страница
писала бы «Устанавливаю обновление…». Service worker заблокирован, не
регистрируется и не запускается.

Сценарий на двух ширинах (393×852 и 320×640) через настоящие клики:
  * «Админ» (#nav-admin) → «Лобби» ([data-admin-tab=lobby]) — штатный путь;
  * ровно один GET /api/v2/lobby/sections/admin, серверная матрица (не
    значения по умолчанию) реально отрисована: 8 разделов × 6 ролей,
    заблокированы 6 клеток админки, имена ролей читаемы (aria-label и размер);
  * на 320 снимается левый край таблицы с читаемыми именами ролей ДО сдвига
    таблицы вправо, затем правый край, затем кнопка сохранения обычной
    прокруткой доводится в видимую область;
  * включить одну клетку, «Сохранить», в окне подтверждения «Отмена»: POST
    нет, черновой выбор остаётся; окно снимается, когда карточка реально
    встала (класс pcm-ready и opacity:1, без отключения CSS);
  * перезагрузка страницы и повторная фикстура: ещё один GET, отменённое
    значение не сохранилось;
  * снова включить клетку, «Сохранить», «Сохранить»: ровно один POST с телом
    `{revision, sections}` строго из всех ключей без лишних (6 ролей × 8
    разделов, только bool), остальные клетки не изменились, экран показывает
    «Настройки сохранены.»;
  * открыть страницу заново после сохранения: GET ревизии 2 и восстановление
    всех 48 значений из ответа, без второго POST;
  * ноль ошибок страницы, консоли, сорванных запросов, ответов с ошибкой и
    внешних обращений; вымышленные данные ≤ 30 машин × 20 рейсов.

Стенд лобби-маршрута принимает строго GET (чтение) и POST (сохранение): любой
другой метод получает 405, матрицу не меняет, попадает в `unexpected_methods` и
роняет проверки «ровно один POST» и порядка методов. Ожидаемый порядок на каждой
ширине — GET, GET, POST, GET: первое открытие, повтор после перезагрузки,
сохранение, повторное открытие после сохранения.
В JSON пишутся действительные SHA источника/сборки, ошибки наблюдения и
счётчики запросов обеих ширин.

Наблюдение за вызовами внутренних функций CDP здесь НЕ выполняется — это
отдельный шаг тестировщика. Ограничение контракта (формат GET/POST серверного
кода этой ветки против клиента, отчёт qa40-contract-ad117781) в этом тесте не
доказывается и не обходится: успешный сценарий — строго клиентский формат.

Запуск:
  env -u DISPLAY -u WAYLAND_DISPLAY -u XAUTHORITY \\
    PATH=/home/iluxa/.hermes/tools/node-26.12.1-linux-x64/bin:$PATH \\
    PLAYWRIGHT_NODEJS_PATH=/home/iluxa/.hermes/tools/node-26.12.1-linux-x64/bin/node \\
    python3 tests/global/lobby-settings-browser.py --source --headless \\
    --json <файл> --shots <каталог>
Код возврата: 0 — все проверки прошли, 1 — есть провалы.
"""
import argparse
import hashlib
import http.server
import importlib.util
import json
import os
import re
import threading
import urllib.parse
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "working-test"
HARNESS = ROOT / "tests/backend-mode/working-test-backend-mode-browser.py"

# Матрица сервера-стенда: значения по умолчанию 52-lobby-settings.js плюс две
# отличимые клетки, чтобы отрисованная матрица доказывала именно GET, а не
# значения по умолчанию.
SECTIONS = ("games", "timesheet_history", "directories", "history",
            "settings", "admin", "online", "chat")
ROLES = ("admin", "senior_foreman", "foreman", "master", "lopater", "viewer")
ROLE_LABELS = ("Администратор", "Старший прораб", "Прораб", "Мастер",
               "Лопатёр", "Наблюдатель")


def seed_sections():
    matrix = {role: {section: True for section in SECTIONS} for role in ROLES}
    for role in ("senior_foreman", "foreman"):
        matrix[role]["admin"] = False
    for role in ("master", "lopater", "viewer"):
        matrix[role]["timesheet_history"] = False
        matrix[role]["directories"] = False
        matrix[role]["history"] = False
        matrix[role]["admin"] = False
    # Отличимые от значений по умолчанию клетки стенда.
    matrix["viewer"]["chat"] = False
    matrix["senior_foreman"]["games"] = False
    return matrix


def saved_sections():
    matrix = seed_sections()
    matrix["lopater"]["history"] = True
    return matrix


def cells_expected(matrix):
    return {"%s:%s" % (role, section): ("true" if matrix[role][section] else "false")
            for role in ROLES for section in SECTIONS}


def page_build(html):
    match = re.search(r'<meta name="working-test-build" content="([a-f0-9]{16})"', html)
    return match.group(1) if match else "0000000000000000"


def load_harness():
    spec = importlib.util.spec_from_file_location("p40_harness", HARNESS)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


FIXTURE_KEEP = r"""(() => {
  // Переменная потока изменений читается на старте: выключаем до загрузки
  // модулей, чтобы стенд не открывал посторонний поток.
  window.WORKING_TEST_CHANGE_FEED = false;
})();"""

# Штатная инициализация профиля и прав — как в проверке №39, плюс граница
# синтетического моста: один стабильный настоящий транспорт v2 и fetch строго
# в свой локальный стенд.
BRIDGE_JS = r"""async () => {
  const uid = currentUid;
  const workspaceId = typeof WORKSPACE_ID === 'string' ? WORKSPACE_ID : 'main_workspace';
  if (!window.__p40Log) window.__p40Log = [];
  const request = (path, options) => {
    const method = (options && options.method) || 'GET';
    const body = options && options.operation;
    const init = { method: method, headers: { 'content-type': 'application/json' }, credentials: 'omit' };
    if (body !== undefined) init.body = JSON.stringify(body);
    return fetch(path, init).then(async response => {
      const data = await response.json();
      window.__p40Log.push({
        method: method, path: String(path), status: response.status,
        body: body === undefined ? null : body
      });
      if (!response.ok) {
        const error = new Error('p40-local-http');
        error.status = response.status;
        error.serverCode = data && data.error && data.error.code ? data.error.code : 'http-' + response.status;
        error.serverDetails = data && data.error && data.error.details ? data.error.details : {};
        throw error;
      }
      return data;
    });
  };
  const transport = WorkingTestV2Transport.createV2Transport({
    uid: uid, workspaceId: workspaceId, store: null, request: request
  });
  const bridge = { transport: transport };
  window.__p40Bridge = bridge;
  window.nasV2Shifts = () => bridge;
  return {
    uid: uid,
    workspaceId: workspaceId,
    read: typeof transport.readLobbySectionsAdmin === 'function',
    save: typeof transport.saveLobbySections === 'function'
  };
}"""

MATRIX_STATE_JS = r"""() => {
  const mount = document.getElementById('lobbySettingsRoot');
  const card = document.querySelector('.pcm-card');
  const matrix = document.querySelector('.lobby-matrix');
  const scroll = document.querySelector('.lobby-settings-scroll');
  const save = document.querySelector('.lobby-settings-save');
  const toggle = document.querySelector('[data-role="lopater"][data-section="history"]');
  const cells = document.querySelectorAll('.lobby-perm');
  const locked = document.querySelectorAll('.lobby-perm.is-locked');
  const adminCell = document.querySelector('[data-role="admin"][data-section="admin"]');
  const distinctChat = document.querySelector('[data-role="viewer"][data-section="chat"]');
  const distinctGames = document.querySelector('[data-role="senior_foreman"][data-section="games"]');
  const status = document.querySelector('.lobby-settings-status');
  const errorText = document.querySelector('.lobby-settings-error');
  const headerStatus = document.getElementById('hdrStatusText');
  const root = document.documentElement;
  const box = matrix ? matrix.getBoundingClientRect() : null;
  const hit = matrix ? document.elementFromPoint(
    Math.min(window.innerWidth - 2, box.left + Math.min(20, box.width / 2)),
    Math.min(window.innerHeight - 2, box.top + Math.min(20, box.height / 2))) : null;
  const hitBox = save ? save.getBoundingClientRect() : null;
  return {
    mount: !!mount,
    matrix: !!matrix,
    cellCount: cells.length,
    lockedCount: locked.length,
    saveVisible: !!save && !!(save.offsetWidth || save.offsetHeight),
    saveText: save ? save.textContent : '',
    saveInViewport: !!hitBox && hitBox.top >= -0.5 && hitBox.bottom <= window.innerHeight + 0.5
      && hitBox.width > 0 && hitBox.height > 0,
    status: status ? status.textContent : '',
    error: errorText ? errorText.textContent : '',
    toggleExists: !!toggle,
    toggleChecked: toggle ? toggle.getAttribute('aria-checked') : null,
    toggleDisabled: toggle ? !!toggle.disabled : null,
    adminChecked: adminCell ? adminCell.getAttribute('aria-checked') : null,
    adminDisabled: adminCell ? !!adminCell.disabled : null,
    distinctChat: distinctChat ? distinctChat.getAttribute('aria-checked') : null,
    distinctGames: distinctGames ? distinctGames.getAttribute('aria-checked') : null,
    modal: !!card,
    modalReady: !!document.querySelector('.pcm-overlay.pcm-ready'),
    modalTitle: card ? card.querySelector('.pcm-title').textContent : '',
    modalMessage: card ? card.querySelector('.pcm-message').textContent : '',
    modalOpacity: card ? Number(getComputedStyle(card).opacity) : null,
    modalTransform: card ? getComputedStyle(card).transform : '',
    overflow: scroll ? { scroll: scroll.scrollWidth, client: scroll.clientWidth,
                         left: scroll.scrollLeft } : null,
    pageOverflow: root.scrollWidth - window.innerWidth,
    matrixVisible: !!(box && box.width > 0 && box.height > 0 && hit),
    headerStatus: headerStatus ? headerStatus.textContent : '',
    roleHeaders: Array.from(document.querySelectorAll('.lobby-matrix-role')).map(c => ({
      short: c.textContent.trim(), label: c.getAttribute('aria-label'),
      width: Math.round(c.getBoundingClientRect().width),
      height: Math.round(c.getBoundingClientRect().height)
    })),
    sectionLabels: Array.from(document.querySelectorAll('.lobby-matrix-section'))
      .map(c => c.textContent.trim()),
    width: window.innerWidth,
    log: window.__p40Log ? window.__p40Log.slice() : []
  };
}"""

CELLS_JS = r"""() => {
  const out = {};
  document.querySelectorAll('.lobby-perm').forEach(b => {
    out[b.dataset.role + ':' + b.dataset.section] = b.getAttribute('aria-checked');
  });
  return out;
}"""

TABLE_BOX_JS = r"""() => {
  const s = document.querySelector('.lobby-settings-scroll');
  const r = s.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}"""


def post_body_problem(body, expected):
    """Строгая сверка тела POST: ровно revision + sections, 6×8 bool, без лишних."""
    if not isinstance(body, dict):
        return "тело не объект: %r" % (body,)
    if set(body.keys()) != {"revision", "sections"}:
        return "ключи тела: %s" % sorted(body.keys())
    if body.get("revision") != 1:
        return "revision=%r" % (body.get("revision"),)
    sections = body.get("sections")
    if not isinstance(sections, dict):
        return "sections не объект"
    if set(sections.keys()) != set(ROLES):
        return "роли: %s" % sorted(sections.keys())
    for role in ROLES:
        row = sections.get(role)
        if not isinstance(row, dict):
            return "роль %s не объект" % role
        if set(row.keys()) != set(SECTIONS):
            return "разделы %s: %s" % (role, sorted(row.keys()))
        for section in SECTIONS:
            if not isinstance(row[section], bool):
                return "%s.%s не bool: %r" % (role, section, row[section])
    if sections != expected:
        diff = {r: {s: sections[r][s] for s in SECTIONS if sections[r][s] != expected[r][s]}
                for r in ROLES}
        diff = {r: v for r, v in diff.items() if v}
        return "значения: %s" % json.dumps(diff, ensure_ascii=False)
    return None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", action="store_true", help="актуальные исходники (по умолчанию)")
    parser.add_argument("--from", dest="from_dir", default=None,
                        help="каталог копии working-test/source (как --source)")
    parser.add_argument("--built", action="store_true", help="собранная страница без подмен")
    parser.add_argument("--headless", action="store_true", help="без окна (режим всегда headless=True)")
    parser.add_argument("--chromium", default=None, help="путь к исполняемому файлу Chromium")
    parser.add_argument("--shots", default=None, help="каталог для снимков экрана")
    parser.add_argument("--json", dest="json_path", default=None, help="путь для JSON-отчёта")
    args = parser.parse_args()

    if args.built and (args.source or args.from_dir):
        raise SystemExit("--built несовместим с --source/--from")
    if os.environ.get("DISPLAY") is not None or os.environ.get("WAYLAND_DISPLAY") is not None:
        raise SystemExit("запрещённые DISPLAY/WAYLAND_DISPLAY в окружении: окна и :99 запрещены")

    harness = load_harness()
    use_source = not args.built
    virtual_modules = {}
    if use_source:
        source_root, spec_path = harness.resolve_source(args.from_dir)
        page_html, digests, virtual_modules, origin_info = harness.source_page(source_root, spec_path)
        core_text = virtual_modules.get("core", "")
        mode_name = "source" if not args.from_dir else "from"
    else:
        source_root = None
        spec_path = APP / "modules.json"
        built_rel, built_core = harness.built_core_file()
        page_html = (ROOT / "index-working-test.html").read_text(encoding="utf-8")
        core_text = built_core.read_text(encoding="utf-8")
        digests = []
        origin_info = {
            "mode": "built",
            "page": "index-working-test.html",
            "page_sha256": hashlib.sha256(page_html.encode("utf-8")).hexdigest(),
            "page_bytes": len(page_html.encode("utf-8")),
            "core": built_rel,
            "core_sha256": hashlib.sha256(built_core.read_bytes()).hexdigest(),
            "substitution": False,
        }
        mode_name = "built"
    if "WorkingTestV2Transport" not in core_text or "createLobbySettings" not in core_text:
        raise SystemExit("в странице нет транспорта v2 или матрицы лобби")

    build = page_build(page_html)
    root_version = "0.0.0"
    try:
        root_version = json.loads((ROOT / "version.json").read_text()).get("version", root_version)
    except (OSError, ValueError):
        pass
    version_payload = {"version": root_version, "build": build}

    shots = Path(args.shots) if args.shots else None
    if shots:
        shots.mkdir(parents=True, exist_ok=True)
    if args.json_path:
        Path(args.json_path).parent.mkdir(parents=True, exist_ok=True)

    if use_source:
        print("РЕЖИМ: исходники %s; оболочка %s (sha256=%s); modules.json %s (sha256=%s)" % (
            source_root, origin_info["shell"], origin_info["shell_sha256"][:16],
            origin_info["modules_json"], origin_info["modules_json_sha256"][:16]))
        print("  страница sha256=%s; инвентарь %s; модулей %d; подставлено %d; build=%s" % (
            origin_info["page_sha256"][:16], origin_info["source_inventory_sha256"][:16],
            origin_info["modules_count"], len(digests), build))
    else:
        print("РЕЖИМ: собранная страница как есть (без подмен), core=%s sha256=%s; страница sha256=%s; build=%s" % (
            origin_info["core"], origin_info["core_sha256"][:16],
            origin_info["page_sha256"][:16], build))
    print("version.json: синтетический %s (service worker заблокирован)" % json.dumps(version_payload))
    print("ЗАПУСК: headless=True chromium_sandbox=True args=[] service_workers=block "
          "DISPLAY=%r WAYLAND_DISPLAY=%r" % (os.environ.get("DISPLAY"),
                                              os.environ.get("WAYLAND_DISPLAY")))

    lobby_state = {}
    observed = {"page_errors": [], "console_errors": [], "external_requests": [],
                "failed_requests": [], "bad_responses": [], "local_requests": [],
                "lobby_requests": [], "version_requests": [], "navigations": [],
                "max_trucks": 0, "max_trips": 0}
    results = []
    failures = []
    widths = {}

    def check(name, ok, message=""):
        results.append({"name": name, "ok": bool(ok), "message": "" if ok else message})
        if not ok:
            text = name + (": " + message if message else "")
            failures.append(text)
            print("  FAIL:", text, flush=True)
        else:
            print("  PASS:", name, flush=True)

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
            path, _, _query = self.path.partition("?")
            if path == harness.PAGE_PATH:
                body = page_html.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if use_source and path.startswith(harness.SOURCE_MODULE_PREFIX):
                name = path[len(harness.SOURCE_MODULE_PREFIX):]
                if name.endswith(".js"):
                    name = name[:-3]
                code = virtual_modules.get(name)
                if code is None:
                    self.send_error(404, "unknown source module")
                    return
                body = code.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/javascript; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if use_source and (path.startswith("/working-test/build/")
                               or path.startswith("/working-test/tabel/")):
                self.send_error(404, "old build blocked in source mode")
                return
            super().do_GET()

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = "http://127.0.0.1:%d" % server.server_port
    page_url = base_url + harness.PAGE_PATH

    def reset_lobby():
        lobby_state.clear()
        lobby_state.update({
            "revision": 1,
            "sections": seed_sections(),
            "gets": 0,
            "posts": 0,
            "posts_body": [],
            "get_revisions": [],
            "requests": [],
            "unexpected_methods": [],
        })

    def route_request(route_obj):
        url = route_obj.request.url
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme in ("data", "blob"):
            route_obj.continue_()
            return
        if parsed.scheme == "http" and parsed.hostname == "127.0.0.1" and parsed.port == server.server_port:
            if parsed.path == "/version.json":
                observed["version_requests"].append({"query": parsed.query})
                route_obj.fulfill(status=200, content_type="application/json",
                                  body=json.dumps(version_payload))
                return
            if parsed.path.startswith("/api/"):
                method = route_obj.request.method
                raw = route_obj.request.post_data or ""
                try:
                    body = json.loads(raw) if raw else None
                except ValueError:
                    body = None
                if parsed.path == "/api/v2/lobby/sections/admin":
                    # Метод сверяется строго: чтение — только GET, сохранение —
                    # только POST. Любой другой метод (PUT, PATCH, DELETE…)
                    # не считается сохранением, матрицу не меняет и роняет
                    # проверки „ровно один POST“ и порядка методов.
                    if method == "GET":
                        lobby_state["gets"] += 1
                        lobby_state["get_revisions"].append(lobby_state["revision"])
                        payload = {"format": "samosval-lobby-sections",
                                   "revision": lobby_state["revision"],
                                   "sections": lobby_state["sections"]}
                        status = 200
                    elif method == "POST":
                        lobby_state["posts"] += 1
                        lobby_state["posts_body"].append(body)
                        if (not isinstance(body, dict)
                                or body.get("revision") != lobby_state["revision"]
                                or not isinstance(body.get("sections"), dict)):
                            status = 409
                            payload = {"error": {"code": "revision-conflict",
                                                 "details": {"expectedRevision": lobby_state["revision"],
                                                             "actualRevision": lobby_state["revision"]}}}
                        else:
                            lobby_state["sections"] = body["sections"]
                            lobby_state["revision"] += 1
                            status = 200
                            payload = {"format": "samosval-lobby-sections",
                                       "revision": lobby_state["revision"],
                                       "sections": lobby_state["sections"]}
                    else:
                        lobby_state["unexpected_methods"].append(method)
                        status = 405
                        payload = {"error": {"code": "method-not-allowed",
                                             "details": {"allowed": ["GET", "POST"],
                                                         "got": method}}}
                    entry = {"method": method, "path": parsed.path, "body": body, "status": status}
                    lobby_state["requests"].append(entry)
                    observed["lobby_requests"].append(entry)
                    route_obj.fulfill(status=status, content_type="application/json",
                                      body=json.dumps(payload))
                    return
                payload = harness.api_payload(parsed.path)
                route_obj.fulfill(status=200, content_type="application/json",
                                  body=json.dumps(payload))
                return
            observed["local_requests"].append({"method": "GET", "path": parsed.path})
            route_obj.continue_()
            return
        observed["external_requests"].append(url)
        route_obj.abort()

    def attach(page, label):
        page.on("pageerror", lambda e: observed["page_errors"].append(
            {"page": label, "message": str(e)}))
        page.on("console", lambda m: observed["console_errors"].append(
            {"page": label, "text": m.text}) if m.type == "error" else None)
        page.on("requestfailed", lambda r: observed["failed_requests"].append(
            {"page": label, "url": r.url, "failure": r.failure}))
        page.on("response", lambda r: observed["bad_responses"].append(
            {"page": label, "url": r.url, "status": r.status}) if r.status >= 400 else None)

    def snap(page, name, clip=None):
        if not shots:
            return
        path = shots / name
        if clip:
            page.screenshot(path=str(path), full_page=False, clip=clip)
        else:
            page.screenshot(path=str(path), full_page=False)
        ok = path.is_file() and path.stat().st_size > 0
        check("снимок/%s" % name, ok, "файл не создан или пуст: %s" % path)
        if not ok:
            raise RuntimeError("снимок не записан или пуст: %s" % path)

    def wait_ready(page, width_label):
        page.goto(page_url, wait_until="domcontentloaded")
        page.wait_for_function(
            "() => typeof window.switchTab === 'function'"
            " && typeof window.WorkingTestV2Transport === 'object'"
            " && typeof window.WorkingTestLobbySettings === 'object'",
            timeout=15000)
        page.wait_for_load_state("load", timeout=10000)
        page.wait_for_timeout(250)

    def wait_confirmation_ready(page):
        # Карточка въезжает (transform 0.38s), окно становится pcm-ready по
        # transitionend. Ждём именно конца перехода и opacity:1 — CSS не трогаем.
        page.wait_for_function(
            "() => { const c = document.querySelector('.pcm-card');"
            " if (!c || !document.querySelector('.pcm-overlay.pcm-ready')) return false;"
            " const cs = getComputedStyle(c);"
            " const r = c.getBoundingClientRect();"
            " return Number(cs.opacity) >= 0.999 && r.width > 0 && r.height > 0"
            " && cs.transform.indexOf('0.88') === -1; }",
            timeout=5000)
        page.wait_for_timeout(60)

    def apply_fixture(page, width_label):
        out = page.evaluate(harness.FIXTURE_JS, {
            "uid": "p40_admin", "role": "admin", "status": "active",
            "provider": "ubuntu", "generation": 7,
        })
        observed["max_trucks"] = max(observed["max_trucks"], int(out.get("trucks") or 0))
        observed["max_trips"] = max(observed["max_trips"], int(out.get("trips") or 0))
        check("фикстура/%s/профиль-администратора-готов" % width_label,
              out.get("role") == "admin" and out.get("canAdmin", True) is not False
              and out.get("permsReady") == "1", repr(out))
        bridge = page.evaluate(BRIDGE_JS)
        check("фикстура/%s/настоящий-транспорт-v2-подключён" % width_label,
              bridge.get("read") is True and bridge.get("save") is True
              and bridge.get("uid") == "p40_admin", repr(bridge))
        return bridge

    def open_lobby_matrix(page, width_label, phase):
        page.locator("#nav-admin").wait_for(state="visible", timeout=5000)
        page.locator("#nav-admin").click()
        page.wait_for_function(
            "() => document.getElementById('tab-admin')?.classList.contains('active')",
            timeout=5000)
        page.locator('[data-admin-tab="lobby"]').wait_for(state="visible", timeout=5000)
        page.locator('[data-admin-tab="lobby"]').click()
        page.wait_for_function(
            "() => document.getElementById('admin-sub-lobby')?.classList.contains('active')",
            timeout=5000)
        page.locator('.lobby-matrix').wait_for(state="visible", timeout=5000)
        page.wait_for_function(
            "() => { const s = document.querySelector('.lobby-settings-status');"
            " return !!s && s.textContent !== 'Загружаем настройки…'; }",
            timeout=5000)
        page.wait_for_timeout(120)
        state = page.evaluate(MATRIX_STATE_JS)
        check("матрица/%s/%s-открыта-кликами" % (width_label, phase),
              state["mount"] and state["matrix"] and state["matrixVisible"]
              and state["cellCount"] == 48 and state["saveVisible"],
              repr({k: state[k] for k in ("mount", "matrix", "matrixVisible",
                                          "cellCount", "saveVisible")}))
        return state

    def click_toggle(page):
        page.locator('[data-role="lopater"][data-section="history"]').click()
        page.wait_for_timeout(80)

    def click_save(page):
        page.locator('.lobby-settings-save').click()
        page.locator('.pcm-card').wait_for(state="visible", timeout=5000)
        wait_confirmation_ready(page)
        return page.evaluate(MATRIX_STATE_JS)

    def scroll_to_save(page):
        page.locator('.lobby-settings-save').scroll_into_view_if_needed()
        page.wait_for_timeout(80)
        return page.evaluate(MATRIX_STATE_JS)

    def capture_matrix_frames(page, width, label, state):
        # Обычная прокрутка доводит кнопку сохранения в видимую область.
        revealed = scroll_to_save(page)
        check("узкий/%s/кнопка-сохранения-в-видимой-области" % label,
              revealed["saveInViewport"] is True, repr({
                  "saveInViewport": revealed["saveInViewport"]}))
        snap(page, "06-save-visible-%s.png" % width)
        page.evaluate("() => window.scrollTo(0, 0)")
        page.wait_for_timeout(60)
        if width == 320:
            # Левый край таблицы с читаемыми именами ролей ДО сдвига вправо.
            page.evaluate("() => { const s = document.querySelector('.lobby-settings-scroll');"
                          " if (s) s.scrollLeft = 0; }")
            page.wait_for_timeout(60)
            box = page.evaluate(TABLE_BOX_JS)
            clip = {"x": round(box["x"]), "y": round(box["y"]),
                    "width": min(180, round(box["w"])),
                    "height": min(170, round(box["h"]))}
            snap(page, "01b-labels-%s.png" % width, clip=clip)
            page.evaluate("() => { const s = document.querySelector('.lobby-settings-scroll');"
                          " if (s) s.scrollLeft = s.scrollWidth; }")
            page.wait_for_timeout(60)
            snap(page, "01c-right-%s.png" % width)
            page.evaluate("() => { const s = document.querySelector('.lobby-settings-scroll');"
                          " if (s) s.scrollLeft = 0; }")
            page.wait_for_timeout(60)

    def run_width(browser, width, height, label):
        reset_lobby()
        context = browser.new_context(
            viewport={"width": width, "height": height}, device_scale_factor=1,
            is_mobile=True, has_touch=True, service_workers="block",
        )
        context.route("**/*", route_request)
        context.add_init_script(FIXTURE_KEEP)
        page = context.new_page()
        attach(page, label)
        try:
            wait_ready(page, label)
            apply_fixture(page, label)
            state = open_lobby_matrix(page, label, "старт")
            check("матрица/%s/один-GET-и-серверные-значения" % label,
                  lobby_state["gets"] == 1 and state["distinctChat"] == "false"
                  and state["distinctGames"] == "false" and state["adminChecked"] == "true"
                  and state["adminDisabled"] is True and state["lockedCount"] == 6
                  and state["toggleChecked"] == "false", repr({
                      "gets": lobby_state["gets"], "distinctChat": state["distinctChat"],
                      "distinctGames": state["distinctGames"], "admin": state["adminChecked"],
                      "locked": state["lockedCount"], "toggle": state["toggleChecked"]}))
            check("матрица/%s/нет-разъезда-страницы" % label,
                  state["pageOverflow"] <= 1 and state["overflow"] is not None,
                  repr({"pageOverflow": state["pageOverflow"], "overflow": state["overflow"]}))
            check("матрица/%s/имена-ролей-читаемы" % label,
                  [h["label"] for h in state["roleHeaders"]] == list(ROLE_LABELS)
                  and all(h["width"] >= 40 and h["height"] >= 40 and h["short"]
                          for h in state["roleHeaders"]),
                  repr(state["roleHeaders"]))
            check("матрица/%s/нет-надписи-обновления" % label,
                  "Устанавливаю обновление" not in state["headerStatus"],
                  repr(state["headerStatus"]))
            snap(page, "01-matrix-%s.png" % width)
            capture_matrix_frames(page, width, label, state)

            click_toggle(page)
            state = page.evaluate(MATRIX_STATE_JS)
            check("матрица/%s/клетка-включена-и-черновик-один" % label,
                  state["toggleChecked"] == "true" and state["status"] == "Изменений: 1",
                  repr({"toggle": state["toggleChecked"], "status": state["status"]}))
            state = click_save(page)
            check("подтверждение/%s/окно-с-понятным-изменением" % label,
                  state["modal"] and state["modalReady"] and state["modalOpacity"] == 1
                  and "Сохранить настройки" in state["modalTitle"]
                  and "История: Лопатёр" in state["modalMessage"]
                  and "было скрыто, станет видно" in state["modalMessage"],
                  repr({"title": state["modalTitle"], "message": state["modalMessage"],
                        "ready": state["modalReady"], "opacity": state["modalOpacity"],
                        "transform": state["modalTransform"]}))
            snap(page, "02-confirm-%s.png" % width)
            page.locator('.pcm-btn-cancel').click()
            page.wait_for_function(
                "() => !document.querySelector('.pcm-overlay')", timeout=5000)
            page.wait_for_timeout(80)
            state = page.evaluate(MATRIX_STATE_JS)
            check("отмена/%s/ноль-POST-и-черновик-остался" % label,
                  lobby_state["posts"] == 0 and state["toggleChecked"] == "true"
                  and state["status"] == "Изменений: 1", repr({
                      "posts": lobby_state["posts"], "toggle": state["toggleChecked"],
                      "status": state["status"]}))
            snap(page, "03-after-cancel-%s.png" % width)

            # Уходим с раздела «Лобби» перед перезагрузкой: восстановление
            # последнего раздела не должно добавлять лишний GET.
            page.locator('[data-admin-tab="permissions"]').click()
            page.wait_for_function(
                "() => document.getElementById('admin-sub-permissions')?.classList.contains('active')",
                timeout=5000)
            page.wait_for_timeout(80)
            gets_before_reload = lobby_state["gets"]

            wait_ready(page, label)
            apply_fixture(page, label)
            state = open_lobby_matrix(page, label, "после-перезагрузки")
            check("перезагрузка/%s/ещё-один-GET-и-отмена-не-сохранилась" % label,
                  lobby_state["gets"] == gets_before_reload + 1 and lobby_state["posts"] == 0
                  and state["toggleChecked"] == "false"
                  and state["status"] == "", repr({
                      "gets": lobby_state["gets"], "before": gets_before_reload,
                      "posts": lobby_state["posts"], "toggle": state["toggleChecked"],
                      "status": state["status"]}))
            snap(page, "04-after-reload-%s.png" % width)

            # Сохранение: одна включённая клетка, подтверждение, ровно один POST.
            click_toggle(page)
            state = click_save(page)
            page.locator('.pcm-btn-confirm').click()
            # Ждём любой конечный исход: успех или текст ошибки. Успешный
            # сценарий всё равно проверяется отдельно строгим равенством ниже,
            # а сломанный кандидат доходит до точных проверок, а не падает по
            # таймауту в середине.
            page.wait_for_function(
                "() => { const s = document.querySelector('.lobby-settings-status');"
                " const e = document.querySelector('.lobby-settings-error');"
                " return (!!s && s.textContent === 'Настройки сохранены.')"
                " || (!!e && e.textContent.length > 0); }",
                timeout=5000)
            page.wait_for_timeout(80)
            state = page.evaluate(MATRIX_STATE_JS)
            posts = lobby_state["posts_body"]
            body = posts[0] if posts else {}
            problem = post_body_problem(body, saved_sections())
            check("сохранение/%s/ровно-один-POST-строго-по-ключам" % label,
                  lobby_state["posts"] == 1 and len(posts) == 1 and problem is None,
                  repr({"posts": lobby_state["posts"], "problem": problem,
                        "body": body if problem else "ok"}))
            check("сохранение/%s/экран-подтверждает-и-остальные-клетки-целы" % label,
                  state["status"] == "Настройки сохранены." and state["error"] == ""
                  and state["toggleChecked"] == "true" and lobby_state["revision"] == 2,
                  repr({"status": state["status"], "error": state["error"],
                        "toggle": state["toggleChecked"],
                        "revision": lobby_state["revision"]}))
            snap(page, "05-saved-%s.png" % width)

            # Открываем страницу заново после сохранения: GET ревизии 2 и
            # восстановление всех 48 значений из ответа, без второго POST.
            page.locator('[data-admin-tab="permissions"]').click()
            page.wait_for_function(
                "() => document.getElementById('admin-sub-permissions')?.classList.contains('active')",
                timeout=5000)
            page.wait_for_timeout(80)
            gets_before_reopen = lobby_state["gets"]
            wait_ready(page, label)
            apply_fixture(page, label)
            state = open_lobby_matrix(page, label, "после-сохранения")
            cells = page.evaluate(CELLS_JS)
            expected = cells_expected(saved_sections())
            mismatch = {k: {"got": cells.get(k), "want": v}
                        for k, v in expected.items() if cells.get(k) != v}
            check("повторное-открытие/%s/GET-ревизии-2-и-все-48-значений" % label,
                  lobby_state["gets"] == gets_before_reopen + 1
                  and lobby_state["get_revisions"]
                  and lobby_state["get_revisions"][-1] == 2
                  and len(cells) == 48 and not mismatch,
                  repr({"gets": lobby_state["gets"], "before": gets_before_reopen,
                        "revisions": lobby_state["get_revisions"],
                        "cells": len(cells), "mismatch": mismatch}))
            check("повторное-открытие/%s/без-второго-POST" % label,
                  lobby_state["posts"] == 1, repr({"posts": lobby_state["posts"]}))
            methods = [r["method"] for r in lobby_state["requests"]]
            check("порядок/%s/строго-GET-GET-POST-GET" % label,
                  methods == ["GET", "GET", "POST", "GET"]
                  and not lobby_state["unexpected_methods"],
                  repr({"methods": methods,
                        "unexpected": lobby_state["unexpected_methods"]}))
            snap(page, "05b-reopen-saved-%s.png" % width)
        finally:
            widths[label] = {
                "width": width, "height": height,
                "gets": lobby_state.get("gets", 0),
                "posts": lobby_state.get("posts", 0),
                "get_revisions": list(lobby_state.get("get_revisions", [])),
                "revision": lobby_state.get("revision"),
                "methods": [r["method"] for r in lobby_state.get("requests", [])],
                "unexpected_methods": list(lobby_state.get("unexpected_methods", [])),
                "requests": [dict(r) for r in lobby_state.get("requests", [])],
            }
            context.close()

    try:
        with sync_playwright() as play:
            launch_kwargs = {"headless": True, "chromium_sandbox": True}
            if args.chromium:
                launch_kwargs["executable_path"] = args.chromium
            browser = play.chromium.launch(**launch_kwargs)
            try:
                run_width(browser, 393, 852, "393")
                run_width(browser, 320, 640, "320")
            finally:
                browser.close()
    except Exception as exc:
        failures.append("сбой-выполнения: %r" % (exc,))
        results.append({"name": "сбой-выполнения", "ok": False, "message": repr(exc)})
        print("  FAIL: сбой-выполнения:", repr(exc), flush=True)
    finally:
        server.shutdown()

    check("наблюдение/нет-ошибок-страницы", len(observed["page_errors"]) == 0,
          repr(observed["page_errors"]))
    check("наблюдение/нет-ошибок-консоли", len(observed["console_errors"]) == 0,
          repr(observed["console_errors"]))
    check("наблюдение/нет-внешних-запросов", len(observed["external_requests"]) == 0,
          repr(observed["external_requests"]))
    check("наблюдение/нет-сорванных-запросов", len(observed["failed_requests"]) == 0,
          repr(observed["failed_requests"]))
    check("наблюдение/нет-ответов-с-ошибкой", len(observed["bad_responses"]) == 0,
          repr(observed["bad_responses"]))
    check("наблюдение/только-GET-и-POST-в-лобби",
          all(r["method"] in ("GET", "POST") for r in observed["lobby_requests"]),
          repr([{"method": r["method"], "status": r["status"]}
                for r in observed["lobby_requests"]]))
    check("наблюдение/вымышленные-данные-в-пределах",
          0 <= observed["max_trucks"] <= 30 and 0 <= observed["max_trips"] <= 20,
          repr({"trucks": observed["max_trucks"], "trips": observed["max_trips"]}))

    report = {
        "mode": mode_name,
        "source_root": str(source_root) if source_root else None,
        "page_path": harness.PAGE_PATH,
        "page_build": build,
        "version_json": version_payload,
        "headless": True,
        "chromium_sandbox": True,
        "service_workers": "block",
        "display": os.environ.get("DISPLAY"),
        "wayland_display": os.environ.get("WAYLAND_DISPLAY"),
        "origin": origin_info,
        "widths": widths,
        "lobby_requests": observed["lobby_requests"],
        "version_requests": observed["version_requests"],
        "errors": {
            "page": observed["page_errors"],
            "console": observed["console_errors"],
            "failed_requests": observed["failed_requests"],
            "bad_responses": observed["bad_responses"],
            "external_requests": observed["external_requests"],
        },
        "ok": len(failures) == 0,
        "failures": failures,
        "checks_total": len(results),
        "checks_failed": len([r for r in results if not r["ok"]]),
        "checks": results,
    }
    if args.json_path:
        Path(args.json_path).write_text(json.dumps(report, ensure_ascii=False, indent=2),
                                        encoding="utf-8")
    print("ИТОГ: проверок %d, провалов %d" % (len(results), len(failures)))
    for failure in failures:
        print("  -", failure)
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())