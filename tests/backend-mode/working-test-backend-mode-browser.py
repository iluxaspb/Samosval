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
    setTestBackendModeLegacy; в режиме --source страница собирается в памяти из
    актуальной оболочки working-test/source/shell.html и modules.json (как
    build-working-test.py, без записи на диск и без старой сборки), в режиме
    --built проверяется реальный index-working-test.html и подключённый core.js
    без какой-либо подстановки;
  * наблюдение за вызовами идёт с самого начала загрузки страницы (до
    DOMContentLoaded) через точки останова CDP Debugger по телам функций;
    вызовы не подавляются, продукт не меняется;
  * getTestBackendMode() читает только локальное предпочтение профиля
    (wt_backend_mode:samosval-test:<pathname>:main_workspace:<uid>), а
    действующий сервер определяется isNasRuntime(): select отключён,
    значение ubuntu, онлайн S, офлайн О, роль без доступа не видит настройки;
  * старт до и после перезагрузки с отсутствующим, firebase, ubuntu,
    неподдерживаемым предпочтением (auto) и ошибкой чтения localStorage;
  * изоляция профилей А/Б/А и неизменность старых значений localStorage;
  * реальный путь администратора: штатные клики «Админ» (#nav-admin) →
    «Настройки» ([data-admin-tab=appsettings]) → раскрытие details при
    необходимости; фактическая видимость select, подписи и индикатора без
    подмены CSS; роль без доступа не видит и не открывает настройки;
  * вызов действующей setTestBackendMode(...) возвращает Promise с false,
    показывает ровно одно сообщение, не перезагружает страницу, не делает
    запросов смены сервера и не теряет локальную очередь действий;
  * ноль ошибок страницы, ошибок консоли, сорванных запросов и внешних
    обращений; вымышленные данные не превышают 30 машин × 20 рейсов;
    при запросе снимков сбой записи валит тест.

Режимы:
  * --source (по умолчанию) — актуальные исходники working-test/source;
  * --built — собранная index-working-test.html как есть (без подмен);
  * --from <каталог> — копия working-test/source для RED/контроля (как --source);
  * --headless — без окна (режим всегда headless=True; окна запрещены);
  * --chromium <путь> — исполняемый файл Chromium (по умолчанию браузер Playwright);
  * --shots <каталог> — снимки экрана запуска (сбой записи = провал);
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
SOURCE_MODULE_PREFIX = "/__p39_source__/"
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
OBS_TARGETS = (
    ("setTestBackendModeLegacy", "legacyCalls"),
    ("ensureWorkingAuthority", "ensureCalls"),
    ("pushAuthorityToServer", "pushCalls"),
    ("checkReserveReadiness", "reserveCalls"),
    ("decideSwitchPlan", "policyCalls"),
)
OBS_KEYS = tuple(key for _, key in OBS_TARGETS)
ALLOWED_FAKE_API_GET = frozenset((
    "/api/v1/chat", "/api/v1/bugs", "/api/v1/bugs/batches", "/api/v1/bugs/events",
    "/api/v1/bugs/plan", "/api/v1/bugs/service", "/api/v1/bugs/quarantine",
    "/api/v1/bugs/run", "/api/v1/bugs/releases/rollback",
))

API_LIST = {
    "format": "samosval-bugs", "version": 1, "source": "ubuntu",
    "worker": {"alive": True, "lastRunAt": 0, "note": None},
    "counts": {"new": 0, "checking": 0, "checked": 0, "analysis": 0, "working": 0,
               "ready": 0, "released": 0, "archived": 0},
    "categories": {"bug": 0, "suggestion": 0, "critical": 0, "none": 0},
    "reports": [],
    "stats": {"total": 0, "confirmed": 0, "working": 0, "waiting": 0,
              "released": 0, "archived": 0, "authors": [], "fixers": []},
}

STORAGE_ERROR_INIT = r"""(() => {
  const realGet = Storage.prototype.getItem;
  window.__p39RealGetItem = realGet;
  Storage.prototype.getItem = function (key) {
    if (String(key).includes('wt_backend_mode:')) throw new Error('p39-storage-read-error');
    return realGet.call(this, key);
  };
})();"""

DCL_INIT = r"""(() => {
  window.__p39DclSeen = false;
  window.addEventListener('DOMContentLoaded', () => { window.__p39DclSeen = true; }, { once: true });
})();"""

FIXTURE_JS = r"""({ uid, role, status, provider, generation }) => {
  currentUid = uid;
  currentEmail = uid + '@example.test';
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
  window.WorkingTestAuthority.runtimeProvider = provider;
  window.WorkingTestAuthority.generation = generation;
  window.nasApiBase = () => location.origin;
  // Настоящий путь сеанса NAS: профиль, права роли, готовность и экраны
  // выставляет штатный applyNasSession; роль и экраны — без подмены CSS.
  const permissions = role === 'admin'
    ? { tabs: ALL_TABS.slice(), actions: ALL_ACTIONS.slice() }
    : JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS[role] || { tabs: [], actions: [] }));
  const profile = {
    uid, email: currentEmail, nickname: 'П39', role, status, revision: 1
  };
  const session = {
    profile,
    identityReady: true,
    permissions,
    ownerRights: { tabs: [], actions: [] },
    authority: { provider, generation }
  };
  wtSessionUser = null;
  wtSession = {
    profile,
    accessToken: 'qa-token', refreshToken: '', expiresAt: Date.now() + 3600000
  };
  wtShowAuthScreens(status, profile);
  applyNasSession(session);
  updateSyncUI();
  return {
    uid, role, status,
    key: testBackendPreferenceKey(),
    pref: getTestBackendMode(),
    nas: isNasRuntime(),
    trucks: state.trucks.length,
    trips: state.logs.length,
    pending: typeof offlinePendingOps === 'function' ? offlinePendingOps().length : 0,
    prefix: window.WorkingTestStorage ? window.WorkingTestStorage.prefix : null,
    sessionProfile: wtSession && wtSession.profile ? wtSession.profile.role : null,
    permsReady: document.body.getAttribute('data-perms-ready')
  };
}"""

READ_STATE_JS = r"""() => {
  const select = document.getElementById('testBackendMode');
  const dot = document.getElementById('syncDot');
  const conn = document.getElementById('hdrConnBtn');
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
    canAdmin: canAdmin(),
    sync: st,
    indicator: ind,
    dotText: dot ? dot.textContent : null,
    dotClass: dot ? dot.className : null,
    dotProvider: dot ? dot.dataset.provider : null,
    dotAria: dot && dot.parentElement ? dot.parentElement.getAttribute('aria-label') : null,
    connState: conn ? conn.dataset.state : null,
    connAria: conn ? conn.getAttribute('aria-label') : null,
    connTitle: conn ? conn.title : null,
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
    }
  };
}"""

VISIBILITY_JS = r"""(selectors) => {
  const out = {};
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (!el) { out[sel] = {exists: false, visible: false}; continue; }
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const hiddenAncestor = !!el.closest('[hidden]');
    const inViewport = r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
    const visible = !!(el.getClientRects().length && cs.display !== 'none'
      && cs.visibility !== 'hidden' && cs.visibility !== 'collapse'
      && Number(cs.opacity) !== 0 && r.width > 0 && r.height > 0
      && !hiddenAncestor && inViewport);
    let hit = null;
    if (visible) {
      const h = document.elementFromPoint(
        Math.min(innerWidth - 1, Math.max(0, r.left + r.width / 2)),
        Math.min(innerHeight - 1, Math.max(0, r.top + Math.min(r.height / 2, 20))));
      hit = !!(h && (h === el || el.contains(h) || h.contains(el)));
    }
    out[sel] = {
      exists: true, visible, hiddenAttr: !!el.hidden, hiddenAncestor,
      display: cs.display, visibility: cs.visibility, opacity: cs.opacity,
      width: r.width, height: r.height, top: r.top, bottom: r.bottom,
      inViewport, hit, open: typeof el.open === 'boolean' ? el.open : null,
      disabled: typeof el.disabled === 'boolean' ? el.disabled : null,
      value: typeof el.value === 'string' ? el.value : null,
      text: (el.textContent || '').trim().slice(0, 160)
    };
  }
  return out;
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


def read_spec(spec_path=None):
    path = Path(spec_path) if spec_path else (APP / "modules.json")
    return json.loads(path.read_text(encoding="utf-8"))


def resolve_source(root_arg):
    """Корень исходников и его modules.json без подмешивания базового дерева."""
    if not root_arg:
        return SOURCE, APP / "modules.json"
    p = Path(root_arg).resolve()
    if (p / "shell.html").is_file():
        root = p
        spec_path = p / "modules.json"
        if not spec_path.is_file():
            spec_path = p.parent / "modules.json"
    elif (p / "source" / "shell.html").is_file():
        root = p / "source"
        spec_path = p / "modules.json"
    else:
        raise SystemExit(
            "в копии нет shell.html: %s (нужен <копия>/working-test/source "
            "или <копия> с source/shell.html и modules.json)" % p)
    if not spec_path.is_file():
        raise SystemExit(
            "в копии нет modules.json: %s (базовый modules.json не подмешивается)" % spec_path)
    return root, spec_path.resolve()


def source_inventory(root):
    files = []
    for path in sorted(Path(root).rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(root).as_posix()
        files.append({
            "path": rel,
            "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
            "bytes": path.stat().st_size,
        })
    digest = hashlib.sha256(
        "\n".join("%s:%s" % (item["path"], item["sha256"]) for item in files).encode("utf-8")
    ).hexdigest()
    return files, digest


def module_source_files(module):
    names = list(module.get("sources") or [])
    for part in module.get("parts") or []:
        src = part.get("source")
        if src and src not in names:
            names.append(src)
    return names


def module_body(module, root):
    if "parts" in module:
        out = []
        for part in module["parts"]:
            if "text" in part:
                out.append(part["text"])
            else:
                code = (root / part["source"]).read_text(encoding="utf-8")
                if part.get("sha256") == hashlib.sha256(code.encode("utf-8")).hexdigest():
                    out.append(part.get("original_literal", json.dumps(code, ensure_ascii=False)))
                else:
                    out.append(json.dumps(code, ensure_ascii=False))
        return "".join(out)
    return "".join((root / p).read_text(encoding="utf-8") for p in module.get("sources", []))


def source_page(root, spec_path):
    """Страница из актуальной оболочки shell.html и modules.json без сборки."""
    root = Path(root)
    spec_path = Path(spec_path)
    shell_path = root / "shell.html"
    if not shell_path.is_file():
        raise SystemExit("нет оболочки исходников: %s" % shell_path)
    if not spec_path.is_file():
        raise SystemExit("нет modules.json: %s" % spec_path)
    html = shell_path.read_text(encoding="utf-8")
    spec = read_spec(spec_path)
    digests = []
    virtual = {}
    missing = []
    style_modules = []
    script_modules = []
    lazy_modules = []
    for module in spec.get("modules", []):
        name = module.get("name")
        if not name:
            continue
        placeholder = "<!-- TEST-MODULE:%s -->" % name
        if html.count(placeholder) != 1:
            raise SystemExit("в shell.html ожидался ровно один маркер %s, найдено %d" % (
                placeholder, html.count(placeholder)))
        src_files = module_source_files(module)
        if not src_files or not all((root / p).is_file() for p in src_files):
            missing.append(name)
            continue
        attrs = module.get("attributes", "")
        if module.get("kind") == "style":
            code = module_body(module, root)
            if "</style" in code.lower():
                raise SystemExit("в стиле %s есть </style — inline-подмена невозможна" % name)
            tag = "<style%s>%s</style>" % (attrs, code)
            raw = code.encode("utf-8")
            digests.append({
                "file": name, "kind": "style", "attributes": attrs,
                "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw),
                "sources": list(src_files),
                "source_sha256": {p: hashlib.sha256((root / p).read_bytes()).hexdigest() for p in src_files},
            })
            style_modules.append(name)
            html = html.replace(placeholder, tag, 1)
        elif module.get("kind") == "script":
            code = module_body(module, root)
            raw = code.encode("utf-8")
            virtual[name] = code
            url = "./%s%s.js" % (SOURCE_MODULE_PREFIX.lstrip("/"), name)
            tag = "<script%s src=\"%s\"></script>" % (attrs, url)
            is_lazy = 'type="text/plain"' in attrs
            digests.append({
                "file": name, "kind": "script", "attributes": attrs,
                "lazy": is_lazy, "url": SOURCE_MODULE_PREFIX + name + ".js",
                "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw),
                "sources": list(src_files),
                "source_sha256": {p: hashlib.sha256((root / p).read_bytes()).hexdigest() for p in src_files},
            })
            script_modules.append(name)
            if is_lazy:
                lazy_modules.append(name)
            html = html.replace(placeholder, tag, 1)
    if missing:
        raise SystemExit("в исходниках отсутствуют модули: %s" % ", ".join(missing))
    leftover = re.findall(r"<!-- TEST-MODULE:([^ ]+) -->", html)
    if leftover:
        raise SystemExit("в shell.html остались необработанные маркеры: %s" % ", ".join(leftover))
    build_refs = sorted(set(re.findall(r'[^"\']*working-test/build/[0-9a-f]+/[^"\']*', html)))
    old_tabel_refs = sorted(set(re.findall(r'[^"\']*(?:tabel-plugin|working-test/tabel/)[^"\']*', html)))
    source_files, inventory_sha = source_inventory(root)
    origin = {
        "mode": "source",
        "shell": str(shell_path),
        "shell_sha256": hashlib.sha256(shell_path.read_bytes()).hexdigest(),
        "modules_json": str(spec_path),
        "modules_json_sha256": hashlib.sha256(spec_path.read_bytes()).hexdigest(),
        "modules_count": len(spec.get("modules", [])),
        "page_sha256": hashlib.sha256(html.encode("utf-8")).hexdigest(),
        "page_bytes": len(html.encode("utf-8")),
        "style_modules": style_modules,
        "script_modules": script_modules,
        "lazy_modules": lazy_modules,
        "build_refs": build_refs,
        "old_tabel_refs": old_tabel_refs,
        "source_root": str(root),
        "source_files_count": len(source_files),
        "source_inventory_sha256": inventory_sha,
        "source_files": source_files,
    }
    return html, digests, virtual, origin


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


def find_breakpoint(text, func_name):
    """Строка и столбец первого исполняемого оператора тела функции."""
    match = re.search(r"(?:async\s+)?function\s+%s\s*\(" % re.escape(func_name), text)
    if not match:
        return None
    brace = text.find("{", match.end())
    if brace < 0:
        return None
    lines = text.splitlines()
    start_line = text.count("\n", 0, brace)
    if start_line >= len(lines):
        return None
    for idx in range(start_line, len(lines)):
        line = lines[idx]
        if idx == start_line:
            after = line[line.find("{") + 1:]
            stripped = after.strip()
            if stripped and not stripped.startswith("//") and not stripped.startswith("/*"):
                return idx, len(line) - len(line.lstrip())
            continue
        stripped = line.strip()
        if not stripped or stripped.startswith("//") or stripped.startswith("/*") or stripped.startswith("*"):
            continue
        return idx, len(line) - len(line.lstrip())
    return None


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
    if use_source:
        source_root, spec_path = resolve_source(args.from_dir)
        if not (source_root / BACKEND_REL).is_file():
            raise SystemExit("нет файла исходника: %s" % (source_root / BACKEND_REL))
    else:
        source_root = None
        spec_path = APP / "modules.json"

    page_override = None
    virtual_modules = {}
    digests = []
    origin_info = {}
    built_rel = None
    built_core = None
    legacy_static_hits = []
    legacy_core_text = ""
    core_text = ""
    if use_source:
        page_override, digests, virtual_modules, origin_info = source_page(source_root, spec_path)
        core_text = virtual_modules.get("core", "")
        legacy_static_hits = scan_legacy_in_sources(source_root)
        legacy_core_text = (source_root / BACKEND_REL).read_text(encoding="utf-8")
        mode_label = "source" if not args.from_dir else "from:%s" % args.from_dir
        print("РЕЖИМ: исходники %s; оболочка %s (sha256=%s); modules.json %s (sha256=%s)" % (
            source_root, origin_info["shell"], origin_info["shell_sha256"],
            origin_info["modules_json"], origin_info["modules_json_sha256"]))
        print("  ИСТОЧНИКИ: файлов %d; инвентарь sha256=%s; модулей %d" % (
            origin_info["source_files_count"], origin_info["source_inventory_sha256"],
            origin_info["modules_count"]))
        print("  ИСТОЧНИКОВ подставлено: %d (стилей %d, скриптов %d, отложенных %d); страница sha256=%s" % (
            len(digests), len(origin_info["style_modules"]), len(origin_info["script_modules"]),
            len(origin_info["lazy_modules"]), origin_info["page_sha256"]))
        print("  ПРОИСХОЖДЕНИЕ: старых ссылок сборки=%s; старого табеля=%s; подмена базы=%s" % (
            origin_info["build_refs"] or "нет", origin_info["old_tabel_refs"] or "нет", "нет"))
        backend_sha = hashlib.sha256((source_root / BACKEND_REL).read_bytes()).hexdigest()
        print("  ИСХОДНИК %s sha256=%s" % (BACKEND_REL, backend_sha))
    else:
        built_rel, built_core = built_core_file()
        core_text = built_core.read_text(encoding="utf-8")
        legacy_core_text = core_text
        legacy_static_hits = [built_rel] if LEGACY_NAME in legacy_core_text else []
        mode_label = "built"
        built_page = ROOT / "index-working-test.html"
        origin_info = {
            "mode": "built",
            "page": "index-working-test.html",
            "page_sha256": hashlib.sha256(built_page.read_bytes()).hexdigest(),
            "core": built_rel,
            "core_sha256": hashlib.sha256(built_core.read_bytes()).hexdigest(),
            "substitution": False,
        }
        print("РЕЖИМ: собранная страница как есть (без подмен), core=%s sha256=%s; страница sha256=%s" % (
            built_rel, origin_info["core_sha256"][:16], origin_info["page_sha256"][:16]))

    shots = Path(args.shots) if args.shots else None
    if shots:
        shots.mkdir(parents=True, exist_ok=True)
    if args.json_path:
        Path(args.json_path).parent.mkdir(parents=True, exist_ok=True)

    blocked_old_requests = []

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
            if use_source and path.startswith(SOURCE_MODULE_PREFIX):
                name = path[len(SOURCE_MODULE_PREFIX):]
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
                blocked_old_requests.append(path)
                self.send_error(404, "old build blocked in source mode")
                return
            super().do_GET()

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = "http://127.0.0.1:%d" % server.server_port
    page_url = base_url + PAGE_PATH
    core_url = (base_url + SOURCE_MODULE_PREFIX + "core.js") if use_source else (base_url + "/" + built_rel)

    print("ЗАПУСК: headless=%s chromium_sandbox=True args=[] service_workers=block DISPLAY=%r WAYLAND_DISPLAY=%r" % (
        True, os.environ.get("DISPLAY"), os.environ.get("WAYLAND_DISPLAY")))

    observed = {
        "page_errors": [], "console_errors": [], "external_requests": [],
        "failed_requests": [], "bad_responses": [], "local_requests": [],
        "local_api_requests": [], "navigations": [], "call_maps": {},
        "source_modules_loaded": [], "blocked_old_requests": [],
        "max_trucks": 0, "max_trips": 0, "legacy_globals": [],
    }
    results = []
    failures = []
    page_states = {}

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
            if parsed.path.startswith(SOURCE_MODULE_PREFIX):
                observed["source_modules_loaded"].append(parsed.path)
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

    def instrument(context, page):
        """Наблюдение с начала загрузки: точки останова CDP по телам функций."""
        state = {
            "counts": {key: 0 for key in OBS_KEYS},
            "installed": [],
            "breakpoints": {},
            "hits": [],
            "armedBeforeGoto": True,
        }
        cdp = context.new_cdp_session(page)
        cdp.send("Debugger.enable")
        by_bp = {}
        for func_name, key in OBS_TARGETS:
            loc = find_breakpoint(core_text, func_name)
            if loc is None:
                continue
            line, col = loc
            res = cdp.send("Debugger.setBreakpointByUrl", {
                "lineNumber": line, "columnNumber": col, "url": core_url,
            })
            bp_id = res["breakpointId"]
            by_bp[bp_id] = key
            state["installed"].append(func_name)
            state["breakpoints"][func_name] = {
                "line": line, "column": col, "id": bp_id,
                "locations": len(res.get("locations") or []),
            }

        def on_paused(params):
            hit_ids = params.get("hitBreakpoints") or []
            keys = [by_bp[bp_id] for bp_id in hit_ids if bp_id in by_bp]
            try:
                if keys:
                    dcl_seen = None
                    ready_state = None
                    frames = params.get("callFrames") or []
                    frame_id = frames[0].get("callFrameId") if frames else None
                    if frame_id:
                        try:
                            ev = cdp.send("Debugger.evaluateOnCallFrame", {
                                "callFrameId": frame_id,
                                "expression": "({dcl: !!window.__p39DclSeen, ready: document.readyState})",
                                "returnByValue": True,
                            })
                            value = (ev.get("result") or {}).get("value") or {}
                            dcl_seen = value.get("dcl")
                            ready_state = value.get("ready")
                        except Exception:
                            pass
                    for key in keys:
                        state["counts"][key] += 1
                        state["hits"].append({
                            "key": key, "dclSeen": dcl_seen, "readyState": ready_state,
                        })
            finally:
                try:
                    cdp.send("Debugger.resume")
                except Exception:
                    pass

        cdp.on("Debugger.paused", on_paused)
        state["cdp"] = cdp
        page_states[id(page)] = state
        return state

    def counts_of(page):
        state = page_states.get(id(page))
        return dict(state["counts"]) if state else {}

    def obs_snapshot(page):
        state = page_states.get(id(page))
        if not state:
            return {"installed": [], "breakpoints": {}, "counts": {}, "hits": [],
                    "armedBeforeGoto": False,
                    **{key: 0 for key in OBS_KEYS}}
        counts = dict(state["counts"])
        return {
            "installed": list(state["installed"]),
            "breakpoints": dict(state["breakpoints"]),
            "hits": list(state["hits"]),
            "armedBeforeGoto": bool(state.get("armedBeforeGoto")),
            "counts": counts,
            **counts,
        }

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
        for script in [DCL_INIT] + list(init_scripts or []):
            context.add_init_script(script)
        page = context.new_page()
        attach(page, label)
        instrument(context, page)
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

    def read_visibility(page, selectors):
        return page.evaluate(VISIBILITY_JS, list(selectors))

    def collect_obs(page, label):
        obs = obs_snapshot(page)
        observed["call_maps"][label] = obs
        return obs

    def snap(page, name):
        """Снимок без принудительного CSS/open и без проглатывания ошибок записи."""
        if not shots:
            return True
        path = shots / name
        page.screenshot(path=str(path), full_page=False)
        ok = path.is_file() and path.stat().st_size > 0
        check("снимок/%s" % name, ok, "файл не создан или пуст: %s" % path)
        if not ok:
            raise RuntimeError("снимок не записан или пуст: %s" % path)
        return True

    def open_admin_settings(page, label):
        """Штатный путь: Админ -> Настройки -> раскрыть details кликом."""
        page.locator("#nav-admin").wait_for(state="visible", timeout=5000)
        page.locator("#nav-admin").click()
        page.wait_for_function(
            "() => document.getElementById('tab-admin')?.classList.contains('active')",
            timeout=5000)
        page.locator('[data-admin-tab="appsettings"]').wait_for(state="visible", timeout=5000)
        page.locator('[data-admin-tab="appsettings"]').click()
        page.wait_for_function(
            "() => document.getElementById('admin-sub-appsettings')?.classList.contains('active')",
            timeout=5000)
        page.wait_for_function(
            "() => document.getElementById('admin-backend-settings')?.hidden === false",
            timeout=5000)
        if not page.evaluate("() => !!document.getElementById('admin-backend-settings')?.open"):
            page.locator("#admin-backend-settings > summary").click()
        page.evaluate(
            "() => document.getElementById('admin-backend-settings')?.scrollIntoView({block: 'center'})")
        page.wait_for_timeout(150)
        vis = read_visibility(page, (
            "#nav-admin", "#tab-admin", "#admin-sub-appsettings", "#admin-backend-settings",
            "#testBackendMode", "#testBackendActual", "#testBackendModeNote",
            "#hdrConnBtn", "#syncDot",
        ))
        st = read_state(page)
        check("настройки/%s/админ-и-настройки-открыты-кликами" % label,
              st["role"] == "admin" and st["canAdmin"] is True
              and vis["#nav-admin"]["visible"] and vis["#tab-admin"]["visible"]
              and vis["#admin-sub-appsettings"]["visible"]
              and vis["#admin-backend-settings"]["visible"]
              and vis["#admin-backend-settings"]["open"] is True,
              repr({"role": st["role"], "canAdmin": st["canAdmin"], "vis": vis}))
        check("настройки/%s/select-подпись-и-индикатор-фактически-видны" % label,
              vis["#testBackendMode"]["visible"] and vis["#testBackendMode"]["hit"]
              and vis["#testBackendMode"]["disabled"] is True
              and vis["#testBackendMode"]["value"] == "ubuntu"
              and vis["#testBackendActual"]["visible"] and vis["#testBackendActual"]["hit"]
              and vis["#testBackendActual"]["text"] == "Ubuntu — сервер данных"
              and vis["#testBackendModeNote"]["visible"] and vis["#testBackendModeNote"]["hit"]
              and vis["#testBackendModeNote"]["text"] == NOTE_TEXT
              and vis["#hdrConnBtn"]["visible"] and vis["#hdrConnBtn"]["hit"]
              and st["connState"] == "ok"
              and "Ubuntu — сервер данных" in (st["connAria"] or "")
              and st["dotText"] == "S" and st["dotProvider"] == "ubuntu",
              repr({"vis": vis, "conn": [st["connState"], st["connAria"], st["connTitle"]],
                    "dot": st["dotText"], "actual": st["actual"], "note": st["note"]}))
        return vis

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

    def verify_pref_state(label, page, expected_pref, stored_value, error_mode=False,
                          expect_section_hidden=False):
        st = read_state(page)
        obs = obs_snapshot(page)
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
        check("%s/настройки-скрыты-атрибутом=%s" % (label, expect_section_hidden),
              st["sectionHidden"] is expect_section_hidden, repr(st["sectionHidden"]))
        check("%s/вызовов-старого-переключателя-нет" % label,
              obs.get("legacyCalls", 0) == 0 and obs.get("policyCalls", 0) == 0
              and obs.get("pushCalls", 0) == 0 and obs.get("reserveCalls", 0) == 0,
              repr({"counts": obs.get("counts"), "ensureAllowed": obs.get("ensureCalls")}))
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
                open_admin_settings(page, label + "/старт")
                snap(page, "01-admin-online-S.png")
                page.evaluate(
                    "() => { offlineServerUnreachable = true; offlineStatusSince = 0; updateSyncUI(); }")
                off = read_state(page)
                off_vis = read_visibility(page, (
                    "#testBackendActual", "#testBackendModeNote", "#hdrConnBtn", "#syncDot"))
                check("настройки/офлайн-О-и-локальная-очередь",
                      off["sync"]["state"] == "offline" and off["dotText"] == "О"
                      and off["dotProvider"] == "ubuntu"
                      and off["connState"] == "offline"
                      and "Ubuntu — локальная очередь" in (off["connAria"] or "")
                      and off["actual"] == "Ubuntu — локальная очередь"
                      and off_vis["#testBackendActual"]["visible"]
                      and off_vis["#testBackendActual"]["hit"]
                      and off_vis["#testBackendActual"]["text"] == "Ubuntu — локальная очередь"
                      and off_vis["#testBackendModeNote"]["visible"]
                      and off_vis["#hdrConnBtn"]["visible"] and off_vis["#hdrConnBtn"]["hit"],
                      repr({"sync": off["sync"], "dot": off["dotText"],
                            "conn": [off["connState"], off["connAria"]],
                            "actual": off["actual"], "vis": off_vis}))
                snap(page, "02-admin-offline-O.png")
                page.evaluate(
                    "() => { offlineServerUnreachable = false; offlineStatusSince = 0; updateSyncUI(); }")
            reload_ready(page)
            apply_fixture(page)
            collect_obs(page, label + "-reload")
            st2 = verify_pref_state(label + "/после-перезагрузки", page, expected_pref, stored_value, error_mode)
            if label == "предпочтение-отсутствует":
                check("отсутствие/глобальная-функция-не-объявлена-после-перезагрузки",
                      st2["legacyType"] == "undefined" and st2["legacyInWindow"] is False,
                      "typeof=%r inWindow=%r" % (st2["legacyType"], st2["legacyInWindow"]))
            if detailed:
                open_admin_settings(page, label + "/после-перезагрузки")
                snap(page, "04-after-reload-S.png")
        finally:
            context.close()

    def run_viewer_context(browser):
        context, page, fx = open_page(browser, "роль-наблюдатель", role="viewer", status="active")
        try:
            verify_pref_state("роль-наблюдатель/старт", page, "firebase", None,
                              expect_section_hidden=True)
            vis = read_visibility(page, (
                "#nav-admin", "#tab-admin", "#admin-sub-appsettings",
                "#admin-backend-settings", "#testBackendMode", "#testBackendActual",
                "#testBackendModeNote",
            ))
            check("настройки/роль-без-доступа-не-видит-настройки",
                  vis["#nav-admin"]["visible"] is False
                  and vis["#tab-admin"]["visible"] is False
                  and vis["#admin-backend-settings"]["visible"] is False
                  and vis["#testBackendMode"]["visible"] is False
                  and vis["#testBackendActual"]["visible"] is False
                  and vis["#testBackendModeNote"]["visible"] is False,
                  repr(vis))
            blocked = False
            try:
                page.locator("#nav-admin").click(timeout=900)
            except Exception:
                blocked = True
            still_closed = page.evaluate(
                "() => !document.getElementById('tab-admin')?.classList.contains('active')")
            check("настройки/роль-без-доступа-не-открывает-админку-кликом",
                  blocked is True and still_closed is True,
                  repr({"blocked": blocked, "stillClosed": still_closed}))
            snap(page, "03-viewer-hidden.png")
            reload_ready(page)
            apply_fixture(page, role="viewer", status="active")
            collect_obs(page, "роль-наблюдатель-reload")
            verify_pref_state("роль-наблюдатель/после-перезагрузки", page, "firebase", None,
                              expect_section_hidden=True)
            vis2 = read_visibility(page, (
                "#nav-admin", "#tab-admin", "#admin-backend-settings", "#testBackendMode",
            ))
            check("настройки/роль-без-доступа-после-перезагрузки-не-видит",
                  all(vis2[sel]["visible"] is False for sel in vis2), repr(vis2))
        finally:
            context.close()

    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(
                executable_path=args.chromium, headless=True, chromium_sandbox=True, args=[])
            try:
                # Статические проверки отсутствия по реальному пути исходника/сборки.
                core_sources = []
                for module in read_spec(spec_path).get("modules", []):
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
                    check("отсутствие/нет-имени-в-странице",
                          LEGACY_NAME not in page_override, "имя найдено в HTML страницы")
                    module_hits = [name for name, body in virtual_modules.items()
                                   if LEGACY_NAME in body]
                    check("отсутствие/нет-имени-в-подставленных-модулях",
                          len(module_hits) == 0, "найдено в модулях: %s" % ", ".join(module_hits))
                    check("источник/оболочка-shell-и-modules-json",
                          origin_info["shell_sha256"] == hashlib.sha256(
                              (source_root / "shell.html").read_bytes()).hexdigest()
                          and origin_info["modules_json_sha256"] == hashlib.sha256(
                              spec_path.read_bytes()).hexdigest()
                          and Path(origin_info["modules_json"]).resolve() == spec_path.resolve()
                          and Path(origin_info["source_root"]).resolve() == source_root.resolve()
                          and origin_info["build_refs"] == [] and origin_info["old_tabel_refs"] == []
                          and len(digests) == len(read_spec(spec_path).get("modules", []))
                          and origin_info["modules_count"] == len(digests)
                          and origin_info["source_files_count"] > 0
                          and len(origin_info["source_inventory_sha256"]) == 64
                          and len(origin_info["style_modules"]) > 0
                          and len(origin_info["script_modules"]) > 0,
                          repr({"origin": {k: v for k, v in origin_info.items() if k != "source_files"},
                                "digests": len(digests)}))
                else:
                    check("built/страница-и-исходники-без-подмены",
                          page_override is None and not virtual_modules
                          and origin_info.get("substitution") is False,
                          repr({"pageOverride": page_override is not None,
                                "virtual": list(virtual_modules)}))

                # Старт до и после перезагрузки: все состояния предпочтения.
                run_pref_context(browser, "предпочтение-отсутствует", None, "firebase", detailed=True)
                run_pref_context(browser, "предпочтение-firebase", "firebase", "firebase")
                run_pref_context(browser, "предпочтение-ubuntu", "ubuntu", "ubuntu")
                run_pref_context(browser, "предпочтение-неподдерживаемое", "auto", "firebase")
                run_pref_context(browser, "ошибка-чтения", "ubuntu", "firebase", error_mode=True)

                # Роль без доступа: настройки фактически не видны и не открываются.
                run_viewer_context(browser)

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
                    open_admin_settings(page, "действующий-вызов/до-вызова")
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
                        counts_before = counts_of(page)
                        out = page.evaluate(ACTIVE_CALL_JS, {
                            "mode": mode, "oldKey": OLD_KEY, "otherKey": OTHER_KEY})
                        counts_after = counts_of(page)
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
                              counts_after == counts_before
                              and counts_after.get("legacyCalls", 0) == 0
                              and counts_after.get("policyCalls", 0) == 0
                              and counts_after.get("pushCalls", 0) == 0
                              and counts_after.get("reserveCalls", 0) == 0,
                              repr({"before": counts_before, "after": counts_after}))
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
                    obs_after = collect_obs(page, "действующий-вызов-после")
                    installed = set(obs_after.get("installed") or [])
                    legacy_in_core = LEGACY_NAME in core_text
                    check("вызов/наблюдение-с-начала-старта-установлено",
                          obs_after.get("armedBeforeGoto") is True
                          and all(name in installed for name in (
                              "ensureWorkingAuthority", "pushAuthorityToServer",
                              "checkReserveReadiness", "decideSwitchPlan"))
                          and (("setTestBackendModeLegacy" in installed) == legacy_in_core)
                          and all(hit.get("dclSeen") is not None
                                  for hit in (obs_after.get("hits") or [])),
                          repr({"installed": sorted(installed),
                                "legacyInCore": legacy_in_core,
                                "armedBeforeGoto": obs_after.get("armedBeforeGoto"),
                                "hits": obs_after.get("hits")}))
                    after_vis = read_visibility(page, (
                        "#testBackendMode", "#testBackendActual", "#testBackendModeNote"))
                    after_state = read_state(page)
                    check("вызов/настройки-остаются-видны-после-вызова",
                          after_vis["#testBackendMode"]["visible"]
                          and after_vis["#testBackendMode"]["disabled"] is True
                          and after_vis["#testBackendMode"]["value"] == "ubuntu"
                          and after_vis["#testBackendActual"]["visible"]
                          and after_vis["#testBackendActual"]["text"] == after_state["indicator"]["label"]
                          and (after_state["actual"] or "").startswith("Ubuntu — ")
                          and after_vis["#testBackendModeNote"]["visible"],
                          repr({"vis": after_vis, "state": after_state["indicator"]}))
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
                           if r["method"] != "GET" or r["path"] not in ALLOWED_FAKE_API_GET]
                check("наблюдение/в-api-только-вымышленные-чтения",
                      len(api_bad) == 0, repr(api_bad))
                check("наблюдение/нет-команд-смены-сервера-в-api",
                      not any(r["path"].startswith(("/api/v1/authority", "/api/v1/session",
                                                     "/api/v1/line", "/api/v1/presence"))
                              for r in observed["local_api_requests"]),
                      repr(observed["local_api_requests"]))
                check("наблюдение/вымышленные-данные-в-пределах",
                      0 <= observed["max_trucks"] <= 30 and 0 <= observed["max_trips"] <= 20,
                      repr({"trucks": observed["max_trucks"], "trips": observed["max_trips"]}))
                if use_source:
                    old_reqs = [r for r in observed["local_requests"]
                                if r["path"].startswith(("/working-test/build/", "/working-test/tabel/"))]
                    check("источник/нет-запросов-старой-сборки-и-табеля",
                          len(blocked_old_requests) == 0 and len(old_reqs) == 0,
                          repr({"blocked": blocked_old_requests, "requests": old_reqs}))
                    check("источник/загружены-модули-из-modules-json",
                          (SOURCE_MODULE_PREFIX + "core.js") in observed["source_modules_loaded"],
                          repr(observed["source_modules_loaded"][:10]))
                else:
                    check("built/нет-подстановки-исходников-в-сети",
                          len(observed["source_modules_loaded"]) == 0,
                          repr(observed["source_modules_loaded"]))
            finally:
                browser.close()
    except Exception as exc:
        failures.append("сбой-выполнения: %r" % (exc,))
        results.append({"name": "сбой-выполнения", "ok": False, "message": repr(exc)})
        print("  FAIL: сбой-выполнения:", repr(exc), flush=True)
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
        "origin": origin_info,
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
        "missing_modules": [],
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
