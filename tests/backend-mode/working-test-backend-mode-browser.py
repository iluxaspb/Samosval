#!/usr/bin/env python3
"""Аудит 106, пункт 39: отсутствие старого переключателя сервера в рабочей линии.

Проверяется настоящий Chromium (только headless=True, chromium_sandbox=True,
без DISPLAY и WAYLAND_DISPLAY; окна запрещены) на локальных вымышленных данных.
Сеть только к местному http-стенду 127.0.0.1; все остальные запросы
обрываются и учитываются. Реальные API, БД, секреты, сборка и окна не
используются.

Что доказывается:
  * в исходниках рабочей линии (working-test/source, путь core/20-backend-mode.js
    из modules.json) и на исполняемой странице нет объявления и вызовов
    setTestBackendModeLegacy; в режиме --built проверяется реальный core.js
    из подключённого build-каталога страницы;
  * getTestBackendMode() читает только локальное предпочтение профиля
    (wt_backend_mode:samosval-test:<pathname>:main_workspace:<uid>), а
    действующий сервер определяется isNasRuntime(): select отключён,
    значение ubuntu, онлайн S, офлайн О, роль без доступа не видит настройки;
  * старт до и после перезагрузки с отсутствующим, firebase, ubuntu,
    неподдерживаемым предпочтением (auto) и ошибкой чтения localStorage;
  * изоляция профилей А/Б/А и неизменность старых значений localStorage;
  * вызов действующей setTestBackendMode(...) возвращает Promise с false,
    показывает ровно одно сообщение, не перезагружает страницу, не делает
    запросов смены сервера и не теряет локальную очередь действий;
  * ноль ошибок страницы, ошибок консоли, сорванных запросов и внешних
    обращений; вымышленные данные не превышают 30 машин × 20 рейсов.

Режимы:
  * --source (по умолчанию) — актуальные исходники working-test/source;
  * --built — собранная index-working-test.html как есть (без подмен);
  * --from <каталог> — копия working-test/source для RED/контроля (как --source);
  * --headless — без окна (режим всегда headless=True; окна запрещены);
  * --chromium <путь> — исполняемый файл Chromium (по умолчанию браузер Playwright);
  * --shots <каталог> — снимки экрана запуска;
  * --json <путь> — сохранить подробный отчёт запуска.

Запуск:
  env -u DISPLAY -u WAYLAND_DISPLAY -u XAUTHORITY \\
    PATH=/home/iluxa/.hermes/tools/node-26.12.1-linux-x64/bin:$PATH \\
    PLAYWRIGHT_NODEJS_PATH=/home/iluxa/.hermes/tools/node-26.12.1-linux-x64/bin/node \\
    python3 tests/backend-mode/working-test-backend-mode-browser.py --source --headless \\
    --json <файл> --shots <каталог>
Код возврата: 0 — все проверки прошли, 1 — есть провалы.
"""
import argparse
import hashlib
import http.server
import json
import os
import re
import threading
import urllib.parse
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "working-test"
SOURCE = APP / "source"
PAGE_PATH = "/index-working-test.html"
BACKEND_REL = "core/20-backend-mode.js"
LEGACY_NAME = "setTestBackendModeLegacy"
TOAST_MESSAGE = "Сервер данных один — Ubuntu. Firebase используется только для входа."
NOTE_TEXT = ("Данные обслуживает Ubuntu — единственный сервер. Firebase используется "
             "только для входа пользователей. Переключение режимов отключено.")
EXPECTED_KEY = "wt_backend_mode:samosval-test:/index-working-test.html:main_workspace:{uid}"
OLD_KEY = "samosval-working-test-backend-mode"
OTHER_UID = "p39_user_b"
OTHER_KEY = EXPECTED_KEY.format(uid=OTHER_UID)
PHYSICAL_PREFIX = "wt_" + urllib.parse.quote(PAGE_PATH, safe="") + ":"

OBS_INIT = r"""(() => {
  const obs = window.__p39Obs = {
    wrapped: false, wrappedNames: [], legacySeen: false, legacyCalls: 0,
    policyCalls: 0, ensureCalls: 0, pushCalls: 0, reserveCalls: 0
  };
  const wrapFn = (name, key) => {
    const orig = window[name];
    if (typeof orig !== 'function') return;
    window[name] = function () { obs[key]++; return orig.apply(this, arguments); };
    obs.wrappedNames.push(name);
  };
  const wrap = () => {
    if (obs.wrapped) return;
    obs.wrapped = true;
    if (typeof window.setTestBackendModeLegacy === 'function') {
      obs.legacySeen = true;
      wrapFn('setTestBackendModeLegacy', 'legacyCalls');
    }
    wrapFn('ensureWorkingAuthority', 'ensureCalls');
    wrapFn('pushAuthorityToServer', 'pushCalls');
    wrapFn('checkReserveReadiness', 'reserveCalls');
    const policy = window.WorkingTestSwitchPolicy;
    if (policy && typeof policy.decideSwitchPlan === 'function') {
      const orig = policy.decideSwitchPlan;
      policy.decideSwitchPlan = function () { obs.policyCalls++; return orig.apply(this, arguments); };
      obs.wrappedNames.push('WorkingTestSwitchPolicy.decideSwitchPlan');
    }
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wrap, { once: true, capture: true });
  } else {
    wrap();
  }
})();"""

STORAGE_ERROR_INIT = r"""(() => {
  const realGet = Storage.prototype.getItem;
  window.__p39RealGetItem = realGet;
  Storage.prototype.getItem = function (key) {
    if (String(key).includes('wt_backend_mode:')) throw new Error('p39-storage-read-error');
    return realGet.call(this, key);
  };
})();"""

FIXTURE_JS = r"""({ uid, role, status, provider, generation }) => {
  currentUid = uid;
  currentEmail = uid + '@example.test';
  currentUserRole = role;
  currentUserStatus = status;
  permissionsLoaded = true;
  initialized = true;
  pendingOps = 0;
  syncState = {
    fromCache: {},
    everConnected: { profile: true, permissions: true, trucks: true, status: true, shift: true },
    docCount: {}, pendingWrites: {}, lastSuccessAt: 0, errors: {}
  };
  offlineServerUnreachable = false;
  offlineStatusSince = 0;
  state = {
    trucks: [], objects: [], logs: [], truckStatus: {}, shift: null,
    restoredShifts: [], archive: [], trash: [], audit: [], notifications: [],
    users: [], requests: [], plugins: [], patches: []
  };
  wtSessionUser = null;
  wtSession = {
    profile: { uid, email: currentEmail, nickname: 'П39', role, status, revision: 1 },
    accessToken: 'qa-token', refreshToken: '', expiresAt: Date.now() + 3600000
  };
  window.WorkingTestAuthority.runtimeProvider = provider;
  window.WorkingTestAuthority.generation = generation;
  document.body.classList.remove('kb-open');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  for (const id of ['pendingScreen', 'disabledScreen']) {
    const el = document.getElementById(id);
    if (el) el.style.display = 'none';
  }
  const header = document.getElementById('mainHeader');
  if (header) header.style.display = '';
  document.querySelectorAll('.container').forEach(x => { x.style.display = ''; });
  const nav = document.querySelector('nav');
  if (nav) nav.style.display = 'flex';
  window.nasApiBase = () => location.origin;
  document.body.removeAttribute('data-perms-ready');
  document.body.setAttribute('data-release-admin', '1');
  updateSyncUI();
  return {
    uid, role, status,
    key: testBackendPreferenceKey(),
    pref: getTestBackendMode(),
    nas: isNasRuntime(),
    trucks: state.trucks.length,
    trips: state.logs.length,
    pending: typeof offlinePendingOps === 'function' ? offlinePendingOps().length : 0,
    prefix: window.WorkingTestStorage ? window.WorkingTestStorage.prefix : null
  };
}"""

READ_STATE_JS = r"""() => {
  const select = document.getElementById('testBackendMode');
  const dot = document.getElementById('syncDot');
  const section = document.getElementById('admin-backend-settings');
  const st = getSyncStatus();
  const ind = getTestBackendIndicator(st);
  return {
    uid: currentUid,
    role: currentUserRole,
    status: currentUserStatus,
    key: testBackendPreferenceKey(),
    pref: getTestBackendMode(),
    nas: isNasRuntime(),
    sync: st,
    indicator: ind,
    dotText: dot ? dot.textContent : null,
    dotClass: dot ? dot.className : null,
    dotProvider: dot ? dot.dataset.provider : null,
    dotAria: dot && dot.parentElement ? dot.parentElement.getAttribute('aria-label') : null,
    actual: document.getElementById('testBackendActual')?.textContent ?? null,
    note: document.getElementById('testBackendModeNote')?.textContent ?? null,
    sectionHidden: section ? section.hidden : null,
    selectValue: select ? select.value : null,
    selectDisabled: select ? select.disabled : null,
    options: select ? Array.from(select.options).map(o => o.value) : [],
    legacyType: typeof window.setTestBackendModeLegacy,
    legacyInWindow: 'setTestBackendModeLegacy' in window,
    authority: {
      runtimeProvider: window.WorkingTestAuthority?.runtimeProvider ?? null,
      generation: window.WorkingTestAuthority?.generation ?? null,
      ready: window.WorkingTestAuthority?.ready ?? null
    },
    obs: window.__p39Obs ? JSON.parse(JSON.stringify(window.__p39Obs)) : null
  };
}"""

ACTIVE_CALL_JS = r"""async ({ mode, oldKey, otherKey }) => {
  const keysToWatch = [testBackendPreferenceKey(), oldKey, otherKey];
  try { const jk = offlineJournalKey(); if (jk) keysToWatch.push(jk); } catch (_) {}
  const snapStorage = () => {
    const out = {};
    for (const k of keysToWatch) {
      try { out[k] = localStorage.getItem(k); }
      catch (e) { out[k] = '__error__:' + (e && e.message || e); }
    }
    return out;
  };
  const t = document.getElementById('toast');
  t.className = 'toast';
  t.innerHTML = '';
  const toastLog = [];
  const mo = new MutationObserver(() => { toastLog.push(t.innerHTML); });
  mo.observe(t, { childList: true, subtree: true, characterData: true });
  window.__p39Marker = 'p39-marker-' + mode + '-' + Date.now();
  const markerBefore = window.__p39Marker;
  const snapshot = () => ({
    key: testBackendPreferenceKey(),
    pref: getTestBackendMode(),
    storage: snapStorage(),
    authority: JSON.parse(JSON.stringify(window.WorkingTestAuthority)),
    obs: JSON.parse(JSON.stringify(window.__p39Obs || {})),
    pending: typeof offlinePendingOps === 'function' ? offlinePendingOps().length : null,
    ids: typeof offlinePendingOps === 'function' ? offlinePendingOps().map(x => x.id) : null,
    selectDisabled: document.getElementById('testBackendMode')?.disabled,
    selectValue: document.getElementById('testBackendMode')?.value,
    note: document.getElementById('testBackendModeNote')?.textContent,
    hidden: document.getElementById('admin-backend-settings')?.hidden,
    marker: window.__p39Marker
  });
  const before = snapshot();
  const p = window.setTestBackendMode(mode);
  const isPromise = !!p && typeof p.then === 'function';
  const result = await p;
  await new Promise(r => setTimeout(r, 900));
  mo.disconnect();
  const after = snapshot();
  return {
    mode, isPromise, result, toastLog, toastText: t.innerHTML, toastClass: t.className,
    markerBefore, errorPanelOpen: !!document.querySelector('.error-panel.open'),
    before, after
  };
}"""


def read_spec():
    return json.loads((APP / "modules.json").read_text(encoding="utf-8"))


def source_page(base_dir=None):
    """Страница index-working-test.html с подстановкой актуальных исходников."""
    root = Path(base_dir) if base_dir else SOURCE
    html = (ROOT / "index-working-test.html").read_text(encoding="utf-8")
    spec = read_spec()
    digests = []
    missing = []
    for module in spec.get("modules", []):
        name = module.get("name")
        sources = module.get("sources") or []
        if module.get("kind") != "script" or not name:
            continue
        tag = re.search(
            r'<script[^>]*src="\./working-test/build/[0-9a-f]+/%s\.js"[^>]*></script>' % re.escape(name),
            html,
        )
        if not tag:
            continue
        if not all((root / p).is_file() for p in sources):
            missing.append(name)
            continue
        body = "".join((root / p).read_text(encoding="utf-8") for p in sources)
        if "</script" in body.lower():
            raise SystemExit("в исходнике модуля %s есть </script — inline-подмена невозможна" % name)
        raw = body.encode("utf-8")
        digests.append({
            "file": name,
            "sha256": hashlib.sha256(raw).hexdigest(),
            "bytes": len(raw),
            "sources": list(sources),
            "source_sha256": {
                p: hashlib.sha256((root / p).read_bytes()).hexdigest() for p in sources
            },
        })
        open_tag = tag.group(0)[:tag.group(0).lower().rfind("</script")].rstrip()
        if open_tag.endswith(">"):
            open_tag = open_tag[:-1].rstrip()
        open_tag = re.sub(r'\s+src="[^"]*"', "", open_tag).rstrip()
        html = html.replace(tag.group(0), open_tag + ">\n" + body + "\n</script>", 1)
    leftover = re.findall(
        r'<script[^>]*src="\./working-test/build/[0-9a-f]+/([^"]+)\.js"[^>]*></script>', html
    )
    if leftover:
        raise SystemExit("в странице остались неподставленные скрипты сборки: %s" % ", ".join(leftover))
    return html, digests, missing


def api_payload(path):
    if path == "/api/v1/chat":
        return {"messages": [], "unread": 0, "pushPublicKey": "", "pushDead": False}
    if path == "/api/v1/bugs":
        return {"counts": {"new": 0}, "items": [], "reports": []}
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
    return {"ok": True}


def scan_legacy_in_sources(root):
    hits = []
    for path in sorted(Path(root).rglob("*")):
        if not path.is_file() or path.suffix not in (".js", ".mjs", ".html", ".json"):
            continue
        if path.name.endswith(".test.mjs"):
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue
        if LEGACY_NAME in text:
            hits.append(str(path.relative_to(root)))
    return hits


def built_core_file():
    html = (ROOT / "index-working-test.html").read_text(encoding="utf-8")
    match = re.search(
        r'<script[^>]*src="\./(working-test/build/[0-9a-f]+/core\.js)"[^>]*></script>', html
    )
    if not match:
        raise SystemExit("в index-working-test.html не найден подключённый core.js сборки")
    rel = match.group(1)
    path = (ROOT / rel).resolve()
    if not path.is_file() or ROOT.resolve() not in path.parents:
        raise SystemExit("файл сборки core.js не найден внутри дерева: %s" % rel)
    return rel, path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--built", action="store_true", help="собранная страница без подмен")
    parser.add_argument("--source", action="store_true", help="актуальные исходники (режим по умолчанию)")
    parser.add_argument("--from", dest="from_dir", default=None,
                        help="каталог копии working-test/source для RED/контроля (как --source)")
    parser.add_argument("--headless", action="store_true", help="без окна (режим всегда headless=True)")
    parser.add_argument("--chromium", default=None, help="путь к исполняемому файлу Chromium")
    parser.add_argument("--shots", default=None, help="каталог для снимков экрана")
    parser.add_argument("--json", dest="json_path", default=None, help="путь для JSON-отчёта")
    args = parser.parse_args()

    if args.built and (args.source or args.from_dir):
        raise SystemExit("--built несовместим с --source/--from")
    if os.environ.get("DISPLAY") is not None or os.environ.get("WAYLAND_DISPLAY") is not None:
        raise SystemExit("запрещённые DISPLAY/WAYLAND_DISPLAY в окружении: окна и :99 запрещены")

    use_source = not args.built
    source_root = Path(args.from_dir) if args.from_dir else SOURCE
    if use_source and not (source_root / BACKEND_REL).is_file():
        raise SystemExit("нет файла исходника: %s" % (source_root / BACKEND_REL))

    page_override = None
    digests = []
    missing = []
    built_rel = None
    built_core = None
    legacy_static_hits = []
    legacy_core_text = ""
    if use_source:
        page_override, digests, missing = source_page(args.from_dir)
        legacy_static_hits = scan_legacy_in_sources(source_root)
        legacy_core_text = (source_root / BACKEND_REL).read_text(encoding="utf-8")
        mode_label = "source" if not args.from_dir else "from:%s" % args.from_dir
        print("РЕЖИМ: исходники %s (core/20-backend-mode.js из %s)" % (source_root, APP / "modules.json"))
        print("  ИСТОЧНИКОВ подставлено: %d; отсутствует: %s" % (len(digests), ", ".join(missing) or "нет"))
        backend_sha = hashlib.sha256((source_root / BACKEND_REL).read_bytes()).hexdigest()
        print("  ИСХОДНИК %s sha256=%s" % (BACKEND_REL, backend_sha))
    else:
        built_rel, built_core = built_core_file()
        legacy_core_text = built_core.read_text(encoding="utf-8")
        legacy_static_hits = [built_rel] if LEGACY_NAME in legacy_core_text else []
        mode_label = "built"
        print("РЕЖИМ: собранная страница как есть (без подмен), core=%s" % built_rel)

    shots = Path(args.shots) if args.shots else None
    if shots:
        shots.mkdir(parents=True, exist_ok=True)
    if args.json_path:
        Path(args.json_path).parent.mkdir(parents=True, exist_ok=True)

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
            if page_override is not None and path == PAGE_PATH:
                body = page_override.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            super().do_GET()

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = "http://127.0.0.1:%d" % server.server_port
    page_url = base_url + PAGE_PATH

    print("ЗАПУСК: headless=%s chromium_sandbox=True args=[] service_workers=block DISPLAY=%r WAYLAND_DISPLAY=%r" % (
        True, os.environ.get("DISPLAY"), os.environ.get("WAYLAND_DISPLAY")))

    observed = {
        "page_errors": [], "console_errors": [], "external_requests": [],
        "failed_requests": [], "bad_responses": [], "local_requests": [],
        "local_api_requests": [], "navigations": [], "call_maps": {},
        "max_trucks": 0, "max_trips": 0, "legacy_globals": [],
    }
    results = []
    failures = []

    def check(name, ok, message=""):
        results.append({"name": name, "ok": bool(ok), "message": "" if ok else message})
        if not ok:
            text = name + (": " + message if message else "")
            failures.append(text)
            print("  FAIL:", text, flush=True)
        else:
            print("  PASS:", name, flush=True)

    def route_request(route_obj):
        url = route_obj.request.url
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme in ("data", "blob"):
            route_obj.continue_()
            return
        if parsed.scheme == "http" and parsed.hostname == "127.0.0.1" and parsed.port == server.server_port:
            if parsed.path.startswith("/api/"):
                try:
                    body = route_obj.request.post_data or ""
                except Exception:
                    body = ""
                observed["local_api_requests"].append({
                    "method": route_obj.request.method, "path": parsed.path,
                    "query": parsed.query, "body": body[:500],
                })
                route_obj.fulfill(
                    status=200, content_type="application/json",
                    body=json.dumps(api_payload(parsed.path)))
                return
            observed["local_requests"].append({
                "method": route_obj.request.method, "path": parsed.path, "query": parsed.query,
            })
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
        page.on("framenavigated", lambda f: observed["navigations"].append(
            {"page": label, "url": f.url}) if f.parent_frame is None else None)

    def physical_key(logical):
        return PHYSICAL_PREFIX + logical

    def storage_state(prefs=None):
        entries = []
        for uid, value in (prefs or {}).items():
            entries.append({"name": physical_key(EXPECTED_KEY.format(uid=uid)), "value": value})
        if not entries:
            return None
        return {"cookies": [], "origins": [{"origin": base_url, "localStorage": entries}]}

    def new_context(browser, label, prefs=None, init_scripts=None):
        context = browser.new_context(
            viewport={"width": 393, "height": 852}, device_scale_factor=1,
            is_mobile=True, has_touch=True, service_workers="block",
            storage_state=storage_state(prefs),
        )
        context.route("**/*", route_request)
        for script in (OBS_INIT, *(init_scripts or [])):
            context.add_init_script(script)
        page = context.new_page()
        attach(page, label)
        return context, page

    def wait_ready(page):
        page.goto(page_url, wait_until="domcontentloaded")
        page.wait_for_function(
            "() => typeof window.switchTab === 'function'"
            " && typeof window.setTestBackendMode === 'function'"
            " && typeof window.getTestBackendMode === 'function'"
            " && typeof window.isNasRuntime === 'function'"
            " && typeof window.updateSyncUI === 'function'",
            timeout=15000)
        page.wait_for_load_state("load", timeout=10000)
        page.wait_for_timeout(100)

    def apply_fixture(page, uid="p39_admin", role="admin", status="active",
                      provider="ubuntu", generation=7):
        out = page.evaluate(FIXTURE_JS, {
            "uid": uid, "role": role, "status": status,
            "provider": provider, "generation": generation,
        })
        observed["max_trucks"] = max(observed["max_trucks"], int(out.get("trucks") or 0))
        observed["max_trips"] = max(observed["max_trips"], int(out.get("trips") or 0))
        return out

    def read_state(page):
        return page.evaluate(READ_STATE_JS)

    def collect_obs(page, label):
        obs = page.evaluate("() => window.__p39Obs ? JSON.parse(JSON.stringify(window.__p39Obs)) : null")
        observed["call_maps"][label] = obs
        return obs

    def snap(page, name):
        if not shots:
            return
        try:
            page.evaluate(
                """() => {
                  let style = document.getElementById('p39-shot-style');
                  if (!style) {
                    style = document.createElement('style');
                    style.id = 'p39-shot-style';
                    document.head.appendChild(style);
                  }
                  style.textContent = 'body:not([data-perms-ready="1"]) .tab-content{display:none!important}'
                    + 'body:not([data-perms-ready="1"]) #tab-admin{display:block!important}'
                    + 'body:not([data-perms-ready="1"]) #admin-sub-appsettings{display:block!important}'
                    + '#tab-admin{display:block!important}'
                    + '.admin-section{display:none!important}'
                    + '#admin-sub-appsettings{display:block!important}';
                  const sec = document.getElementById('admin-backend-settings');
                  if (sec && !sec.hidden) {
                    sec.open = true;
                    sec.scrollIntoView({ block: 'center' });
                  }
                }"""
            )
            page.wait_for_timeout(50)
            page.screenshot(path=str(shots / name), full_page=False)
            page.evaluate(
                "() => { const s = document.getElementById('p39-shot-style'); if (s) s.remove(); }")
        except Exception as exc:
            print("  снимок не снят:", name, exc, flush=True)

    def open_page(browser, label, prefs=None, init_scripts=None, **fixture_kwargs):
        context, page = new_context(browser, label, prefs=prefs, init_scripts=init_scripts)
        wait_ready(page)
        fx = apply_fixture(page, **fixture_kwargs)
        collect_obs(page, label)
        return context, page, fx

    def reload_ready(page):
        page.reload(wait_until="domcontentloaded")
        page.wait_for_function(
            "() => typeof window.switchTab === 'function'"
            " && typeof window.setTestBackendMode === 'function'"
            " && typeof window.getTestBackendMode === 'function'"
            " && typeof window.isNasRuntime === 'function'"
            " && typeof window.updateSyncUI === 'function'",
            timeout=15000)
        page.wait_for_load_state("load", timeout=10000)
        page.wait_for_timeout(100)

    def read_raw_pref(page, error_mode):
        key = EXPECTED_KEY.format(uid="p39_admin")
        if error_mode:
            return page.evaluate(
                "([k]) => window.__p39RealGetItem.call(localStorage, k)", [physical_key(key)])
        return page.evaluate("([k]) => localStorage.getItem(k)", [key])

    def verify_pref_state(label, page, expected_pref, stored_value, error_mode=False):
        st = read_state(page)
        observed["legacy_globals"].append({
            "label": label, "typeof": st["legacyType"], "in_window": st["legacyInWindow"],
        })
        check("%s/локальное-предпочтение=%s" % (label, expected_pref),
              st["pref"] == expected_pref, repr(st["pref"]))
        check("%s/действующий-сервер-ubuntu" % label,
              st["nas"] is True and st["sync"]["state"] == "ok"
              and st["indicator"]["provider"] == "ubuntu"
              and st["indicator"]["letter"] == "S",
              repr({"nas": st["nas"], "sync": st["sync"], "ind": st["indicator"]}))
        check("%s/select-отключён-ubuntu" % label,
              st["selectDisabled"] is True and st["selectValue"] == "ubuntu"
              and st["options"] == ["ubuntu"],
              repr({"disabled": st["selectDisabled"], "value": st["selectValue"],
                    "options": st["options"]}))
        check("%s/подпись-и-индикатор-S" % label,
              st["note"] == NOTE_TEXT and st["actual"] == "Ubuntu — сервер данных"
              and st["dotText"] == "S" and st["dotProvider"] == "ubuntu",
              repr({"note": st["note"], "actual": st["actual"], "dot": st["dotText"]}))
        check("%s/настройки-админа-видны" % label,
              st["sectionHidden"] is False, repr(st["sectionHidden"]))
        check("%s/вызовов-старого-переключателя-нет" % label,
              bool(st["obs"]) and all(st["obs"].get(k, 0) == 0 for k in (
                  "legacyCalls", "policyCalls", "ensureCalls", "pushCalls", "reserveCalls")),
              repr(st["obs"]))
        raw = read_raw_pref(page, error_mode)
        check("%s/сохранённое-значение-не-изменено" % label,
              raw == stored_value, "ожидалось %r, получено %r" % (stored_value, raw))
        if error_mode:
            probe = page.evaluate(
                "() => { localStorage.setItem('p39_probe', 'ok'); return localStorage.getItem('p39_probe'); }")
            check("%s/ошибка-чтения-только-для-предпочтения" % label,
                  probe == "ok", repr(probe))
        return st

    def run_pref_context(browser, label, stored_value, expected_pref, detailed=False, error_mode=False):
        prefs = None if stored_value is None else {"p39_admin": stored_value}
        init_scripts = [STORAGE_ERROR_INIT] if error_mode else None
        context, page, fx = open_page(browser, label, prefs=prefs, init_scripts=init_scripts)
        try:
            check("%s/префикс-хранилища" % label,
                  fx.get("prefix") == PHYSICAL_PREFIX, repr(fx.get("prefix")))
            st = verify_pref_state(label + "/старт", page, expected_pref, stored_value, error_mode)
            if label == "предпочтение-отсутствует":
                check("отсутствие/глобальная-функция-не-объявлена-старт",
                      st["legacyType"] == "undefined" and st["legacyInWindow"] is False,
                      "typeof=%r inWindow=%r" % (st["legacyType"], st["legacyInWindow"]))
            if detailed:
                snap(page, "01-admin-online-S.png")
                page.evaluate(
                    "() => { offlineServerUnreachable = true; offlineStatusSince = 0; updateSyncUI(); }")
                off = read_state(page)
                check("настройки/офлайн-О-и-локальная-очередь",
                      off["sync"]["state"] == "offline" and off["dotText"] == "О"
                      and off["dotProvider"] == "ubuntu"
                      and off["actual"] == "Ubuntu — локальная очередь",
                      repr({"sync": off["sync"], "dot": off["dotText"], "actual": off["actual"]}))
                snap(page, "02-admin-offline-O.png")
                page.evaluate(
                    "() => { offlineServerUnreachable = false; offlineStatusSince = 0; updateSyncUI(); }")
                viewer_fx = apply_fixture(page, role="viewer", status="active")
                viewer = read_state(page)
                check("настройки/роль-без-доступа-не-видит-настройки",
                      viewer["sectionHidden"] is True and viewer["pref"] == "firebase"
                      and viewer["nas"] is True,
                      repr({"hidden": viewer["sectionHidden"], "pref": viewer["pref"],
                            "role": viewer["role"]}))
                snap(page, "03-viewer-hidden.png")
                apply_fixture(page, role="admin", status="active")
                admin_again = read_state(page)
                check("настройки/админ-снова-видит-настройки",
                      admin_again["sectionHidden"] is False, repr(admin_again["sectionHidden"]))
            reload_ready(page)
            fx2 = apply_fixture(page)
            collect_obs(page, label + "-reload")
            st2 = verify_pref_state(label + "/после-перезагрузки", page, expected_pref, stored_value, error_mode)
            if label == "предпочтение-отсутствует":
                check("отсутствие/глобальная-функция-не-объявлена-после-перезагрузки",
                      st2["legacyType"] == "undefined" and st2["legacyInWindow"] is False,
                      "typeof=%r inWindow=%r" % (st2["legacyType"], st2["legacyInWindow"]))
            if detailed:
                snap(page, "04-after-reload-S.png")
        finally:
            context.close()

    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(
                executable_path=args.chromium, headless=True, chromium_sandbox=True, args=[])
            try:
                # Статические проверки отсутствия по реальному пути исходника/сборки.
                core_sources = []
                for module in read_spec().get("modules", []):
                    if module.get("name") == "core":
                        core_sources = module.get("sources") or []
                real_path_ok = (source_root / BACKEND_REL).is_file() if use_source else built_core.is_file()
                check("отсутствие/реальный-путь-исходника",
                      real_path_ok and (not use_source or BACKEND_REL in core_sources),
                      "путь=%s; в modules.json core=%s" % (
                          BACKEND_REL if use_source else built_rel, BACKEND_REL in core_sources))
                check("отсутствие/нет-имени-в-продуктовых-файлах",
                      len(legacy_static_hits) == 0,
                      "найдено: %s" % ", ".join(legacy_static_hits))
                if use_source:
                    check("отсутствие/нет-имени-в-подставленной-странице",
                          LEGACY_NAME not in page_override, "имя найдено в HTML страницы")

                # Старт до и после перезагрузки: все состояния предпочтения.
                run_pref_context(browser, "предпочтение-отсутствует", None, "firebase", detailed=True)
                run_pref_context(browser, "предпочтение-firebase", "firebase", "firebase")
                run_pref_context(browser, "предпочтение-ubuntu", "ubuntu", "ubuntu")
                run_pref_context(browser, "предпочтение-неподдерживаемое", "auto", "firebase")
                run_pref_context(browser, "ошибка-чтения", "ubuntu", "firebase", error_mode=True)

                # Изоляция профилей А/Б/А и неизменность старых значений.
                context, page, fx = open_page(
                    browser, "профили-АБА",
                    prefs={"p39_admin": "ubuntu", OTHER_UID: "firebase"})
                try:
                    page.evaluate("([k, v]) => localStorage.setItem(k, v)", [OLD_KEY, "auto"])
                    a1 = read_state(page)
                    check("профили/А-своё-предпочтение",
                          a1["key"] == EXPECTED_KEY.format(uid="p39_admin")
                          and a1["pref"] == "ubuntu" and a1["nas"] is True,
                          repr({"key": a1["key"], "pref": a1["pref"], "nas": a1["nas"]}))
                    apply_fixture(page, uid=OTHER_UID, role="admin", status="active")
                    b = read_state(page)
                    check("профили/Б-своё-предпочтение",
                          b["key"] == OTHER_KEY and b["pref"] == "firebase",
                          repr({"key": b["key"], "pref": b["pref"]}))
                    apply_fixture(page, uid="p39_user_c", role="viewer", status="active")
                    c = read_state(page)
                    check("профили/В-без-ключа-даёт-firebase",
                          c["key"] == EXPECTED_KEY.format(uid="p39_user_c")
                          and c["pref"] == "firebase",
                          repr({"key": c["key"], "pref": c["pref"]}))
                    apply_fixture(page, uid="p39_admin", role="admin", status="active")
                    a2 = read_state(page)
                    check("профили/А-после-Б-и-В-прежнее-предпочтение",
                          a2["key"] == EXPECTED_KEY.format(uid="p39_admin")
                          and a2["pref"] == "ubuntu",
                          repr({"key": a2["key"], "pref": a2["pref"]}))
                    page.evaluate("() => { currentUid = ''; }")
                    no_uid = page.evaluate(
                        "() => ({ key: testBackendPreferenceKey(), pref: getTestBackendMode() })")
                    check("профили/без-uid-ключа-нет-и-firebase",
                          no_uid["key"] is None and no_uid["pref"] == "firebase",
                          repr(no_uid))
                    old = page.evaluate("([k]) => localStorage.getItem(k)", [OLD_KEY])
                    other = page.evaluate("([k]) => localStorage.getItem(k)", [OTHER_KEY])
                    check("профили/старые-значения-не-изменены",
                          old == "auto" and other == "firebase",
                          repr({"old": old, "other": other}))
                    collect_obs(page, "профили-АБА")
                finally:
                    context.close()

                # Действующий setTestBackendMode: false, одно сообщение, без
                # перезагрузки, без команд сервера, очередь и значения целы.
                context, page, fx = open_page(
                    browser, "действующий-вызов",
                    prefs={"p39_admin": "ubuntu", OTHER_UID: "firebase"})
                try:
                    page.evaluate("([k, v]) => localStorage.setItem(k, v)", [OLD_KEY, "auto"])
                    seed = page.evaluate(
                        """() => {
                          const ops = [
                            {id: 'p39-op-1', shiftId: 'p39-shift-1', truckId: 'p39-truck-1',
                             status: 'pending', type: 'report.load', createdAt: 1797000000001},
                            {id: 'p39-op-2', shiftId: 'p39-shift-1', truckId: 'p39-truck-2',
                             status: 'pending', type: 'report.arrive', createdAt: 1797000000002}
                          ];
                          offlineJournalWrite(ops);
                          updateSyncUI();
                          const jk = offlineJournalKey();
                          return {
                            key: jk, pending: offlinePendingOps().length,
                            ids: offlinePendingOps().map(x => x.id),
                            raw: localStorage.getItem(jk),
                            sync: getSyncStatus(),
                            dot: document.getElementById('syncDot')?.textContent,
                            indicator: getTestBackendIndicator(getSyncStatus())
                          };
                        }"""
                    )
                    check("вызов/очередь-из-2-действий-до-вызова",
                          seed["pending"] == 2 and seed["ids"] == ["p39-op-1", "p39-op-2"]
                          and seed["sync"]["state"] == "syncing" and seed["dot"] == "!"
                          and seed["indicator"]["provider"] == "ubuntu",
                          repr(seed))
                    # Даём тихому счётчику чата (раз в 20 с) сделать первый
                    # локальный вымышленный запрос до замера вызова.
                    page.wait_for_timeout(1300)
                    collect_obs(page, "действующий-вызов-до")
                    before_nav = len(observed["navigations"])
                    before_req = len(observed["local_requests"])
                    before_api = len(observed["local_api_requests"])
                    before_ext = len(observed["external_requests"])
                    for mode in ("firebase", "ubuntu", "auto", "firebase"):
                        out = page.evaluate(ACTIVE_CALL_JS, {
                            "mode": mode, "oldKey": OLD_KEY, "otherKey": OTHER_KEY})
                        check("вызов/%s/Promise-и-false" % mode,
                              out["isPromise"] is True and out["result"] is False,
                              repr({"isPromise": out["isPromise"], "result": out["result"]}))
                        check("вызов/%s/ровно-одно-сообщение" % mode,
                              len(out["toastLog"]) == 1
                              and out["toastLog"][0] == TOAST_MESSAGE
                              and out["toastText"] == TOAST_MESSAGE
                              and "show" in out["toastClass"],
                              repr({"log": out["toastLog"], "text": out["toastText"],
                                    "class": out["toastClass"]}))
                        check("вызов/%s/без-перезагрузки-и-окна-ошибки" % mode,
                              out["markerBefore"] == out["after"]["marker"]
                              and out["errorPanelOpen"] is False
                              and len(observed["navigations"]) == before_nav,
                              repr({"marker": out["markerBefore"],
                                    "afterMarker": out["after"]["marker"],
                                    "errorPanel": out["errorPanelOpen"],
                                    "nav": observed["navigations"][before_nav:]}))
                        b, a = out["before"], out["after"]
                        check("вызов/%s/состояние-и-очередь-не-изменились" % mode,
                              b["storage"] == a["storage"] and b["authority"] == a["authority"]
                              and b["pending"] == 2 and a["pending"] == 2
                              and b["ids"] == a["ids"] == ["p39-op-1", "p39-op-2"]
                              and a["selectDisabled"] is True and a["selectValue"] == "ubuntu"
                              and a["note"] == NOTE_TEXT and a["hidden"] is False
                              and a["pref"] == "ubuntu"
                              and b["key"] == a["key"] == EXPECTED_KEY.format(uid="p39_admin"),
                              repr({"storageBefore": b["storage"], "storageAfter": a["storage"],
                                    "pending": [b["pending"], a["pending"]],
                                    "ids": [b["ids"], a["ids"]],
                                    "select": [a["selectDisabled"], a["selectValue"]],
                                    "pref": a["pref"], "authority": [b["authority"], a["authority"]]}))
                        check("вызов/%s/нет-команд-смены-сервера" % mode,
                              a["obs"] == b["obs"] and all(
                                  a["obs"].get(k, 0) == 0 for k in (
                                      "legacyCalls", "policyCalls", "ensureCalls",
                                      "pushCalls", "reserveCalls")),
                              repr({"before": b["obs"], "after": a["obs"]}))
                        new_req = observed["local_requests"][before_req:]
                        bad_req = [r for r in new_req if r["path"] not in ("/version.json",)]
                        new_api = observed["local_api_requests"][before_api:]
                        check("вызов/%s/нет-команд-и-внешних-запросов" % mode,
                              len(bad_req) == 0 and len(new_api) == 0
                              and len(observed["external_requests"]) == before_ext,
                              repr({"badStatic": bad_req, "newApi": new_api,
                                    "external": observed["external_requests"][before_ext:]}))
                    final = page.evaluate(
                        """() => {
                          const jk = offlineJournalKey();
                          return {
                            queueKey: jk,
                            queueRaw: localStorage.getItem(jk),
                            pending: offlinePendingOps().length,
                            ids: offlinePendingOps().map(x => x.id),
                            oldKey: localStorage.getItem('samosval-working-test-backend-mode'),
                            otherKey: localStorage.getItem(%r),
                            pref: getTestBackendMode(),
                            prefKey: testBackendPreferenceKey()
                          };
                        }""" % OTHER_KEY
                    )
                    check("вызов/очередь-и-старые-ключи-сохранены-после-всех-вызовов",
                          final["queueRaw"] == seed["raw"]
                          and final["pending"] == 2
                          and final["ids"] == ["p39-op-1", "p39-op-2"]
                          and final["oldKey"] == "auto" and final["otherKey"] == "firebase"
                          and final["pref"] == "ubuntu"
                          and final["prefKey"] == EXPECTED_KEY.format(uid="p39_admin"),
                          repr(final))
                    check("вызов/спи-обёртки-установлены",
                          bool(fx) and all(
                              name in (read_state(page)["obs"] or {}).get("wrappedNames", [])
                              for name in ("ensureWorkingAuthority", "pushAuthorityToServer",
                                           "checkReserveReadiness",
                                           "WorkingTestSwitchPolicy.decideSwitchPlan")),
                          repr(read_state(page)["obs"]))
                    collect_obs(page, "действующий-вызов-после")
                    snap(page, "05-after-active-call.png")
                finally:
                    context.close()

                # Итоговая гигиена наблюдения.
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
                api_bad = [r for r in observed["local_api_requests"]
                           if r["method"] != "GET" or r["path"] != "/api/v1/chat"]
                check("наблюдение/в-api-только-вымышленный-чат",
                      len(api_bad) == 0, repr(api_bad))
                check("наблюдение/нет-команд-смены-сервера-в-api",
                      not any(r["path"].startswith(("/api/v1/authority", "/api/v1/session",
                                                     "/api/v1/line", "/api/v1/presence"))
                              for r in observed["local_api_requests"]),
                      repr(observed["local_api_requests"]))
                check("наблюдение/вымышленные-данные-в-пределах",
                      0 <= observed["max_trucks"] <= 30 and 0 <= observed["max_trips"] <= 20,
                      repr({"trucks": observed["max_trucks"], "trips": observed["max_trips"]}))
            finally:
                browser.close()
    finally:
        server.shutdown()

    absence_checks = [r for r in results if r["name"].startswith("отсутствие/")]
    absence_ok = len(absence_checks) > 0 and all(r["ok"] for r in absence_checks)
    legacy_global = next((x for x in observed["legacy_globals"] if x["label"].endswith("/старт")), None)
    report = {
        "mode": mode_label,
        "source_root": str(source_root) if use_source else None,
        "page_path": PAGE_PATH,
        "headless": True,
        "chromium_sandbox": True,
        "service_workers": "block",
        "display": os.environ.get("DISPLAY"),
        "wayland_display": os.environ.get("WAYLAND_DISPLAY"),
        "absence": {
            "ok": absence_ok,
            "checked_file": BACKEND_REL if use_source else built_rel,
            "checked_file_sha256": hashlib.sha256(legacy_core_text.encode("utf-8")).hexdigest(),
            "static_hits": legacy_static_hits,
            "source_contains": LEGACY_NAME in legacy_core_text,
            "global_type": legacy_global["typeof"] if legacy_global else None,
            "global_in_window": legacy_global["in_window"] if legacy_global else None,
            "legacy_globals": observed["legacy_globals"],
        },
        "ok": len(failures) == 0,
        "failures": failures,
        "checks_total": len(results),
        "checks_failed": len([r for r in results if not r["ok"]]),
        "checks": results,
        "observed": observed,
        "digests": digests,
        "missing_modules": missing,
        "built_core": built_rel,
    }
    if args.json_path:
        Path(args.json_path).write_text(
            json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("ИТОГ: режим=%s проверок=%d провалов=%d отсутствие=%s ok=%s" % (
        mode_label, len(results), len(failures),
        "OK" if absence_ok else "FAIL", report["ok"]), flush=True)
    if failures:
        print("ПРОВАЛЫ:")
        for item in failures:
            print("  -", item)
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
