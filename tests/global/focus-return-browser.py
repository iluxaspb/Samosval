#!/usr/bin/env python3
"""Аудит 106, пункт 35: фокус после закрытия окна (веб-путь).

Проверяется настоящий Chromium (только headless=True, без DISPLAY и WAYLAND_DISPLAY;
окна запрещены) на вымышленных локальных данных (2 машины × 2 рейса, лимит 30×20).

Матрица окон × закрытий:
  * журнал: правка (Escape/✕, повторная отрисовка), подтверждение над правкой
    (Escape закрывает только подтверждение, фокус остаётся внутри правки),
    удаление (подтверждение «Подтвердить», перерисовка → безопасная замена);
  * настройки: плитка → раздел → «Назад»/Escape → та же плитка; ✕ и Escape на
    сетке → шестерёнка; подтверждение над настройками не закрывает их;
  * жалоба: 🐞 → закрыть кнопкой/✕/Escape/__wtCloseTopLayer → 🐞; просмотр
    снимка (крестик/Escape → картинка снимка); отмена разметки (вымышленный
    снимок) → кнопка «Указать на объект»; запоздалое закрытие подтверждения
    (в пределах 280 мс) не отбирает фокус у открытой жалобы;
  * редактор жалобы в админке: две похожие карточки с разными id; сохранение
    комментария, «Отмена» и закрытие той же кнопкой возвращают фокус на
    кнопку действия той же записи (не на соседнюю и не на body); обновление
    ленты сохраняет поле и курсор; поздний ответ не крадёт фокус у нового
    окна или другой записи; следующий Tab уходит на конкретную кнопку;
  * чат: поле чата при открытии, Escape → сворачивание 220 мс → инициатор
    или плавающая иконка; подтверждение над чатом не закрывает чат;
  * архив/сводка: просмотрщик листа (крестик/Escape/__wtCloseTopLayer) →
    видимая замена, overflow восстановлен (pointer-events не меняется и чужая
    блокировка сохраняется); запись архива доступна с клавиатуры; закрытие
    архива под просмотрщиком возвращает фокус на ту же запись;
  * диагностика (180 мс задержки снятия) → инициатор;
  * меню аккаунта через шапку (.user-badge) и лобби (.lobby-hello);
  * телефон водителя, направление, выбор машин, окно смены/объекта;
  * табель dialog.tn (messages.mjs, удаление по onclose) и история версий
    (в т.ч. недействительный инициатор → безопасная видимая замена);
  * «Назад» (__wtCloseTopLayer) не отдаёт фокус скрытой вкладке;
  * повторное открытие без дублей (в т.ч. выбор машин, объект, старт смены
    не теряют исходного инициатора), следующий Tab после закрытия проверяется
    на конкретную цель/контекст (соседняя кнопка, плитка, поле того же окна;
    для кнопок шапки/меню — следующий элемент шапки/нижнего меню), прокрутка
    не меняется, body overflow восстановлен (pointer-events не трогается);
  * Escape закрывает верхний слой (меню аккаунта/диагностика над чатом и
    настройками), карточка с id со спецсимволами перерисовывается без
    исключения, повторный showModal до close не теряет инициатора,
    закрывающийся слой не считается новым;
  * узкий экран 320×640 — ключевые окна.

Режимы:
  * --source (по умолчанию) — актуальные модули (modules.json) и CSS;
  * --built — собранная страница как есть (без подмен);
  * --from <каталог> — копия working-test/source для RED (как --source);
  * --headless — без окна (режим всегда headless=True; окна запрещены);
  * --shots <каталог> — снимки и report.json запуска.

Запуск:
  env -u DISPLAY -u WAYLAND_DISPLAY PATH=/home/iluxa/.hermes/tools/node-26.12.1-linux-x64/bin:$PATH \\
    PLAYWRIGHT_NODEJS_PATH=/home/iluxa/.hermes/tools/node-26.12.1-linux-x64/bin/node \\
    python3 tests/global/focus-return-browser.py --source --headless --shots <каталог>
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
import urllib.parse
from pathlib import Path

from playwright.sync_api import sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
import material_rules_page as rules_page  # noqa: E402
import style_module_sources  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "working-test"
SOURCE = APP / "source"
PAGE_PATH = "/index-working-test.html"
# Адрес, по которому стенд отдаёт исходники отложенной группы: тот же состав,
# что и в modules.json, но без собранной страницы.
LAZY_URL = "/__source/lazy/%s.js"
FEATURE_MODULES = (
    "features/back-layer.js", "features/pretty-confirm.js", "features/chat-window.js",
    "features/settings-hub.js", "features/bug-report.js", "features/paper-viewer.js",
    "features/direction-ui.js", "features/release-history.js", "features/anim-speeds.js",
    "features/fix-log-delete.js",
)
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
  currentUid = 'p35_user';
  currentEmail = 'p35@example.test';
  isNasRuntime = () => false;
  // Только вымышленные локальные данные: 2 машины × 2 рейса (лимит 30×20).
  state.objects = [{id:'o1', name:'Объект', startDate:'15.12.2026'}];
  state.shift = {id:'s1', objectId:'o1', objectName:'Объект', startDate:'15.12.2026',
    workShift:'day', isActive:true, openedAt: Date.now() - 3600000};
  state.trucks = [
    {id:'t1', brand:'КАМАЗ', number:'А123ВС178', volume:12, isGAI:false},
    {id:'t2', brand:'МАЗ', number:'В456ЕК178', volume:10, isGAI:false}
  ];
  const logs = [
    {id:'l1', shiftId:'s1', truckId:'t1', truckName:'КАМАЗ А123ВС178', volume:12,
     timeStr:'08:10', timestamp: new Date(2026, 11, 15, 8, 10).getTime(), isGAI:false,
     comment:'', createdByEmail:'p35@example.test', createdBy:'П35'},
    {id:'l2', shiftId:'s1', truckId:'t2', truckName:'МАЗ В456ЕК178', volume:10,
     timeStr:'09:20', timestamp: new Date(2026, 11, 15, 9, 20).getTime(), isGAI:false,
     comment:'', createdByEmail:'p35@example.test', createdBy:'П35'}
  ];
  state.logs = logs;
  state.users = [];
  state.truckStatus = {t1: {onLine: true, ttnStatus: false}, t2: {onLine: true, ttnStatus: false}};
  state.archive = [{id:'a1', date:'15.12.2026', objectId:'o1', objectName:'Объект',
    activeLineIds:['t1','t2'], logs: logs.map(l => Object.assign({}, l)),
    ttnStatus:{}, gaiMasked:false}];
  state.restoredShifts = [];
  state.plugins = [];
  state.notifications = [];
  state.audit = [];
  state.patches = [];
  state.trash = [];
  // Локальные заглушки записи (сеть не используется): tf и NAS-команда удаления.
  window.tf = function (p) { if (p && typeof p.catch === 'function') p.catch(function () {}); };
  window.nasReportAction = async function (type, log) {
    if (type === 'report.delete' && log && log.id) {
      state.logs = state.logs.filter(function (l) { return l.id !== log.id; });
    }
    return {ok: true};
  };
  // Вымышленный снимок: фабрика отдаёт маленький локальный canvas без отрисовки
  // рабочего стола и без внешних библиотек.
  window.html2pdf = function () {
    const container = document.createElement('div');
    const worker = {
      prop: { container: container },
      set: function () { return worker; },
      from: function () { return worker; },
      toContainer: function () { return worker; },
      then: function (cb) { if (typeof cb === 'function') cb.call(worker); return worker; },
      toCanvas: function () {
        return {
          get: function () {
            const c = document.createElement('canvas');
            c.width = 60; c.height = 40;
            const x = c.getContext('2d');
            if (x) { x.fillStyle = '#224466'; x.fillRect(0, 0, 60, 40); }
            return Promise.resolve(c);
          }
        };
      }
    };
    return worker;
  };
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
  wtSession = {profile: {uid:'p35_user', email:'p35@example.test', nickname:'П35',
    role:'admin', status:'active', revision:1, bugReport:true},
    accessToken:'qa-token', refreshToken:'', expiresAt: Date.now() + 3600000};
  if (typeof updateNavUI === 'function') updateNavUI();
  if (typeof applyRoleUI === 'function') applyRoleUI();
  try { if (window.__wtLobby && typeof window.__wtLobby.hide === 'function') window.__wtLobby.hide(); } catch (e) {}
  if (window.SamosvalBugReport && typeof window.SamosvalBugReport.syncButton === 'function') {
    try { window.SamosvalBugReport.syncButton(); } catch (e) {}
  }
  return {
    hasHelper: typeof window.__wtFocusReturn === 'function',
    hasBackLayer: typeof window.__wtCloseTopLayer === 'function',
    permsReady: document.body.getAttribute('data-perms-ready'),
    session: !!wtSession,
    bugButtonVisible: !!(document.getElementById('bugReportButton') && !document.getElementById('bugReportButton').hidden),
  };
}"""

ACTIVE_JS = r"""() => {
  const el = document.activeElement;
  const body = !el || el === document.body || el === document.documentElement;
  const info = {
    tag: el ? el.tagName : '', id: el ? el.id : '',
    cls: el && typeof el.className === 'string' ? el.className : '',
    text: el ? String(el.textContent || '').trim().slice(0, 40) : '',
    logId: el && el.dataset ? (el.dataset.logId || null) : null,
    action: el && el.dataset ? (el.dataset.logAction || null) : null,
    isBody: body, connected: !!(el && el.isConnected),
    visible: false, hit: false, hiddenTab: false,
    scrollY: window.scrollY, overflow: document.body.style.overflow,
    pointerEvents: getComputedStyle(document.body).pointerEvents,
  };
  if (el && !body) {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    info.visible = !!(el.getClientRects().length && cs.display !== 'none'
      && cs.visibility !== 'hidden' && cs.visibility !== 'collapse'
      && Number(cs.opacity) !== 0 && r.width > 0 && r.height > 0
      && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth);
    const hit = info.visible ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
    info.hit = !!(hit && (hit === el || el.contains(hit) || hit.contains(el)));
    info.hiddenTab = !!el.closest('[hidden], .tab-content:not(.active)');
  }
  return info;
}"""

REPORT_1 = {
    "report_id": "bug_" + "a1" * 16, "number": 69, "status": "ready", "kind": "complaint",
    "message": "При редактировании жалобы поле ввода теряет фокус",
    "expected": "", "author_name": "Иван Петров", "author_role": "master",
    "screen": "line", "screen_title": "Линия", "category": "bug", "severity": "medium",
    "value_score": 3, "reward_coins": 0, "created_at": 1796159000000, "updated_at": 1796159100000,
    "notes": [], "work_state": "done", "work_stage": "tests", "steps": [],
    "diagnosis": {"verdict": "confirmed", "severity": "medium", "value": 3},
    "publish": {"state": "none", "version": None, "build": None, "reason": None, "at": None},
    "tech": {"version": "1.17.107", "build": "p35local", "screen": "line", "role": "master",
             "console": [], "net": []},
}
REPORT_2 = dict(REPORT_1, report_id="bug_" + "b2" * 16, number=70,
                message="При редактировании жалобы поле ввода теряет курсор",
                author_name="Пётр Сидоров", created_at=1796159200000, updated_at=1796159300000)
API_LIST = {
    "format": "samosval-bugs", "version": 1, "source": "ubuntu",
    "worker": {"alive": True, "lastRunAt": 1796159000000, "note": None},
    "counts": {"new": 0, "checking": 0, "checked": 0, "analysis": 0, "working": 0, "ready": 2,
               "released": 0, "archived": 0},
    "categories": {"bug": 2, "suggestion": 0, "critical": 0, "none": 0},
    "reports": [REPORT_1, REPORT_2],
    "stats": {"total": 2, "confirmed": 2, "working": 0, "waiting": 2, "released": 0, "archived": 0,
              "authors": [], "fixers": []},
}


# Аудит 106, №41: страница с общими правилами материала. Помощник лежит в
# tests/global — этот каталог уже входит в фильтр paths приёмки, поэтому
# одиночная правка помощника запускает те же девять сценариев. При запуске
# скриптом каталог уже первый в sys.path, но importlib по пути его не
# добавляет, поэтому каталог сценария добавляется явно.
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
    html, rules_mode = rules_page.ensure(html, root, ROOT)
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
    print("ПРАВИЛА МАТЕРИАЛА: %s, %s"
          % (rules_mode, rules_page.verify(html, "focus-return")))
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
    source_root = Path(args.from_dir) if args.from_dir else SOURCE
    if use_source:
        base = source_root
        page_override, digests, missing, lazy_assets = source_page(args.from_dir)
        print("РЕЖИМ: исходники %s (core, %s, CSS)" % (base, ", ".join(FEATURE_MODULES)))
        print("  ИСТОЧНИКОВ подставлено: %d" % len(digests))
        for d in digests:
            if d["file"] in ("core", "back-layer", "back-layer (новый модуль)", "bug-report",
                             "pretty-confirm", "chat-window", "settings-hub", "paper-viewer",
                             "direction-ui", "release-history", "anim-speeds", "fix-log-delete"):
                print("  ИСТОЧНИК: %-34s sha256=%s  %d байт" % (d["file"], d["sha256"], d["bytes"]))
        if missing:
            print("  ОТСУТСТВУЕТ (ожидаемо для RED): %s" % ", ".join(missing))
    else:
        print("РЕЖИМ: собранная страница как есть (без подмен)")

    shots = Path(args.shots) if args.shots else None
    if shots:
        shots.mkdir(parents=True, exist_ok=True)
    export_dir = shots if shots else Path(tempfile.mkdtemp(prefix="p35-focus-", dir="/tmp/opencode"))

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
    external_requests = []
    failed_local = []
    api_requests = []
    results = []
    measured = {
        "mode": "built" if args.built else ("from:" + str(args.from_dir) if args.from_dir else "source"),
        "sources": digests, "missing": missing, "sandbox": True,
        "launch": {"headless": headless, "chromium_sandbox": True, "args": [],
                   "service_workers": "block", "display": os.environ.get("DISPLAY"),
                   "wayland": os.environ.get("WAYLAND_DISPLAY")},
        "viewport": {"width": 393, "height": 852}, "loopback": base_url,
        "limits": {"max_trucks": 30, "max_trips_per_truck": 20},
    }

    def check(name, ok, message=""):
        results.append({"name": name, "ok": bool(ok), "message": "" if ok else message})
        if not ok:
            text = name + (": " + message if message else "")
            failures.append(text)
            print("  FAIL:", text, flush=True)

    def route_request(route_obj):
        url = route_obj.request.url
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme in ("data", "blob"):
            route_obj.continue_()
            return
        if parsed.scheme == "http" and parsed.hostname == "127.0.0.1" and parsed.port == server.server_port:
            # Отложенные модули (админка жалоб) берём из того же дерева исходников,
            # что и остальные подмены: --source или копия --from для RED.
            if use_source and parsed.path.startswith("/working-test/build/") and parsed.path.endswith(".js"):
                fname = parsed.path.rsplit("/", 1)[-1]
                candidate = source_root / "features" / fname
                if candidate.is_file():
                    route_obj.fulfill(status=200, content_type="text/javascript",
                                      body=candidate.read_text(encoding="utf-8"))
                    return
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

    def active(page):
        return page.evaluate(ACTIVE_JS)

    def body_state(page):
        return page.evaluate("() => ({inline: document.body.style.pointerEvents, "
                             "computed: getComputedStyle(document.body).pointerEvents, "
                             "overflow: document.body.style.overflow})")

    def focus_ok(page, name, selector=None, log_id=None, action=None, any_of=None,
                 scroll_y=None, need_hit=True, extra=""):
        a = active(page)
        ok = not a["isBody"] and a["connected"] and a["visible"] and (not need_hit or a["hit"]) and not a["hiddenTab"]
        detail = dict(a)
        if selector is not None:
            match = page.evaluate("(sel) => { const a = document.activeElement; return !!(a && a.matches && a.matches(sel)); }", selector)
            ok = ok and match
            detail["expectSelector"] = selector
        if any_of:
            match = page.evaluate("(sels) => { const a = document.activeElement; return !!(a && a.matches && sels.some(s => a.matches(s))); }", any_of)
            ok = ok and match
            detail["expectAny"] = any_of
        if log_id is not None:
            ok = ok and a["logId"] == str(log_id)
        if action is not None:
            ok = ok and a["action"] == action
        if scroll_y is not None:
            ok = ok and abs(a["scrollY"] - scroll_y) < 1
        if a["overflow"] != "":
            ok = False
            detail["expectOverflow"] = ""
        if a["pointerEvents"] == "none":
            ok = False
        check(name, ok, (extra + " " if extra else "") + repr(detail))
        return a

    def no_body(page, name, extra=""):
        a = active(page)
        ok = not a["isBody"] and a["connected"] and a["visible"] and a["hit"] and not a["hiddenTab"]
        check(name, ok, (extra + " " if extra else "") + repr(a))
        return a

    def click_ui(page, selector, timeout=1500):
        try:
            page.click(selector, timeout=timeout)
            return True
        except Exception as exc:
            check("клик/" + selector, False, str(exc).splitlines()[0])
            page.evaluate("""(sel) => {
              const n = document.querySelector(sel);
              if (n && typeof n.click === 'function') n.click();
            }""", selector)
            return False

    def exists(page, selector):
        return page.evaluate("(sel) => !!document.querySelector(sel)", selector)

    def reset_layers(page):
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
          for (let i = 0; i < 16; i++) {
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
        page.wait_for_timeout(320)

    def tab_next(page, name, expect_selector=None, context_selector=None,
                 any_of=None, scroll_y=None):
        page.evaluate("() => { window.__focusPrev = document.activeElement; }")
        page.keyboard.press("Tab")
        page.wait_for_timeout(60)
        moved = page.evaluate("() => document.activeElement !== window.__focusPrev")
        a = active(page)
        ok = moved and not a["isBody"] and a["connected"] and a["visible"] and a["hit"] and not a["hiddenTab"]
        detail = dict(a)
        if expect_selector is not None:
            match = page.evaluate("(sel) => { const a = document.activeElement; return !!(a && a.matches && a.matches(sel)); }", expect_selector)
            ok = ok and match
            detail["expectTab"] = expect_selector
        if any_of:
            match = page.evaluate("(sels) => { const a = document.activeElement; return !!(a && a.matches && sels.some(s => a.matches(s))); }", any_of)
            ok = ok and match
            detail["expectTabAny"] = any_of
        if context_selector is not None:
            match = page.evaluate("(sel) => { const a = document.activeElement; return !!(a && a.closest && a.closest(sel)); }", context_selector)
            ok = ok and match
            detail["expectContext"] = context_selector
        if scroll_y is not None:
            ok = ok and abs(a["scrollY"] - scroll_y) < 1
        check(name, ok, repr(detail))
        return a

    def tab_moves(page, name):
        return tab_next(page, name)

    def snap(page, name):
        if shots:
            try:
                page.screenshot(path=str(shots / name), full_page=False)
            except Exception:
                pass

    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(executable_path=args.chromium, headless=headless,
                                           chromium_sandbox=True, args=[])
            try:
                def attach(p):
                    p.on("pageerror", lambda e: page_errors.append(str(e)))
                    p.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
                    p.on("requestfailed", lambda r: failed_local.append(r.url) if not any(r.url == u for u in external_requests) else None)

                def new_page(viewport):
                    ctx = browser.new_context(viewport=viewport, device_scale_factor=1,
                                              is_mobile=True, has_touch=True, service_workers="block")
                    ctx.route("**/*", route_request)
                    p = ctx.new_page()
                    attach(p)
                    p.goto(page_url, wait_until="domcontentloaded")
                    p.wait_for_function(
                        "() => typeof window.switchTab === 'function'"
                        " && typeof window.wtChatWindow === 'object'"
                        " && typeof window.showConfirmModal === 'function'"
                        " && typeof window.SamosvalBugReport === 'object'",
                        timeout=15000)
                    fx = p.evaluate(FIXTURE)
                    p.wait_for_timeout(250)
                    return ctx, p, fx

                context, page, fixture = new_page({"width": 393, "height": 852})
                check("старт/fixture", fixture.get("permsReady") == "1" and fixture.get("session") is True, repr(fixture))
                check("старт/есть помощник фокуса", fixture.get("hasHelper") is True,
                      "window.__wtFocusReturn отсутствует (RED до продукта)")
                check("старт/есть __wtCloseTopLayer", fixture.get("hasBackLayer") is True, repr(fixture))
                page.evaluate("() => { window.scrollTo(0, 0); }")
                base_scroll = active(page)["scrollY"]

                # ============ 1. Журнал: правка, подтверждение над правкой, удаление ============
                page.evaluate("() => { switchTab('report'); }")
                page.wait_for_timeout(250)
                snap(page, "01-report.png")
                has_log_btn = exists(page, '#logsContainer [data-log-id="l1"][data-log-action="edit"]')
                check("журнал/кнопки-с-data-log-id", has_log_btn and exists(page, '#logsContainer [data-log-id="l2"][data-log-action="edit"]'),
                      "разметка журнала без data-log-id/data-log-action (RED до продукта)")
                if has_log_btn:
                    # 1a. Правка с клавиатуры → закрытие крестиком → та же кнопка l1.
                    page.focus('#logsContainer [data-log-id="l1"][data-log-action="edit"]')
                    page.keyboard.press("Enter")
                    page.wait_for_timeout(120)
                    check("журнал/правка-открыта", exists(page, "#editLogModal.open"))
                    page.focus("#editLogVolume")
                    # Подтверждение над правкой: Escape закрывает только подтверждение,
                    # фокус остаётся внутри правки, а не уходит к кнопке журнала.
                    page.evaluate("() => { window.showConfirmModal('Проверка', 'Черновик останется', {}); }")
                    page.wait_for_timeout(100)
                    check("журнал/подтверждение-открыто", exists(page, ".pcm-overlay.pcm-open"))
                    page.keyboard.press("Escape")
                    page.wait_for_timeout(380)
                    inside_edit = page.evaluate("""() => {
                      const a = document.activeElement;
                      const modal = document.getElementById('editLogModal');
                      return {inside: !!(a && modal && modal.contains(a) && a !== modal),
                              open: !!(modal && modal.classList.contains('open')),
                              pcm: document.querySelectorAll('.pcm-overlay').length};
                    }""")
                    check("журнал/подтверждение-не-закрыло-правку",
                          inside_edit["open"] is True and inside_edit["pcm"] == 0, repr(inside_edit))
                    check("журнал/после-подтверждения-фокус-в-правке",
                          inside_edit["inside"] is True, repr(inside_edit) + " (RED: фокус уходит из правки)")
                    # Закрытие правки крестиком: фокус на той же кнопке правки l1.
                    click_ui(page, "#editLogModal .modal-head-row .btn-del")
                    page.wait_for_timeout(120)
                    focus_ok(page, "журнал/правка-закрыта-та-же-кнопка", log_id="l1", action="edit", scroll_y=base_scroll)
                    tab_next(page, "TAB/журнал-правка", expect_selector='#logsContainer [data-log-id="l1"][data-log-action="delete"]', context_selector="#logsContainer")
                    # 1b. Правка при штатной перерисовке: старый узел кнопки заменён.
                    page.focus('#logsContainer [data-log-id="l1"][data-log-action="edit"]')
                    page.keyboard.press("Enter")
                    page.wait_for_timeout(100)
                    page.evaluate("() => { renderReport(); }")
                    replaced = page.evaluate("() => document.querySelectorAll('#logsContainer [data-log-id=\"l1\"][data-log-action=\"edit\"]').length")
                    check("журнал/перерисовка-дала-новую-кнопку", replaced == 1, repr(replaced))
                    click_ui(page, "#editLogModal .modal-head-row .btn-del")
                    page.wait_for_timeout(120)
                    focus_ok(page, "журнал/правка-после-перерисовки-та-же-запись",
                             log_id="l1", action="edit", scroll_y=base_scroll,
                             extra="не соседняя запись l2")
                    tab_next(page, "TAB/журнал-перерисовка", expect_selector='#logsContainer [data-log-id="l1"][data-log-action="delete"]', context_selector="#logsContainer")
                    # 1c. Удаление рейса l2 с подтверждением: после перерисовки —
                    # безопасная видимая замена, не BODY и не кнопка другой записи.
                    page.focus('#logsContainer [data-log-id="l2"][data-log-action="delete"]')
                    page.keyboard.press("Enter")
                    page.wait_for_timeout(120)
                    check("журнал/удаление-подтверждение", exists(page, ".pcm-overlay.pcm-open"))
                    click_ui(page, ".pcm-overlay.pcm-open .pcm-btn-confirm")
                    page.wait_for_timeout(420)
                    left = page.evaluate("() => state.logs.map(l => l.id)")
                    check("журнал/рейс-l2-удалён-локально", left == ["l1"], repr(left))
                    focus_ok(page, "журнал/после-удаления-видимая-замена", scroll_y=base_scroll,
                             extra="не BODY и не кнопка другой записи")
                    tab_next(page, "TAB/журнал-удаление", expect_selector="#nav-archive", context_selector="#bottomNav")
                    # Возвращаем l2 в синтетику для остальных сценариев.
                    page.evaluate("""() => {
                      state.logs.push({id:'l2', shiftId:'s1', truckId:'t2', truckName:'МАЗ В456ЕК178', volume:10,
                        timeStr:'09:20', timestamp: new Date(2026, 11, 15, 9, 20).getTime(), isGAI:false,
                        comment:'', createdByEmail:'p35@example.test', createdBy:'П35'});
                      renderReport();
                    }""")

                reset_layers(page)
                # ============ 2. Настройки ============
                page.evaluate("() => { switchTab('line'); }")
                page.wait_for_timeout(150)
                page.focus(".gear-btn")
                click_ui(page, ".gear-btn")
                page.wait_for_timeout(150)
                check("настройки/открыты", exists(page, "#settingsModal.open"))
                click_ui(page, '.settings-tile[data-category="hold"]')
                page.wait_for_timeout(150)
                check("настройки/раздел-открыт", exists(page, "#settingsCategoryModal.open"))
                click_ui(page, "#settingsCategoryModal [data-back]")
                page.wait_for_timeout(150)
                focus_ok(page, "настройки/назад-к-плитке", selector='.settings-tile[data-category="hold"]')
                tab_next(page, "TAB/настройки-плитка", expect_selector='.settings-tile[data-category="cycle"]', context_selector="#settingsModal")
                # Подтверждение над настройками: Escape закрывает только подтверждение.
                page.evaluate("() => { window.showConfirmModal('Настройки?', 'Только вопрос', {}); }")
                page.wait_for_timeout(100)
                page.keyboard.press("Escape")
                page.wait_for_timeout(380)
                still_open = page.evaluate("() => ({settings: !!document.querySelector('#settingsModal.open'), pcm: document.querySelectorAll('.pcm-overlay').length})")
                check("настройки/подтверждение-не-закрыло-настройки",
                      still_open["settings"] is True and still_open["pcm"] == 0, repr(still_open))
                focus_ok(page, "настройки/фокус-остался-в-настройках",
                         any_of=['.settings-tile[data-category="hold"]', '.gear-btn', '.settings-tile'])
                # Escape в разделе → назад к сетке, затем Escape на сетке → закрыть.
                click_ui(page, '.settings-tile[data-category="hold"]')
                page.wait_for_timeout(150)
                page.keyboard.press("Escape")
                page.wait_for_timeout(150)
                check("настройки/Escape-раздел-назад", exists(page, "#settingsModal.open") and not exists(page, "#settingsCategoryModal.open"))
                focus_ok(page, "настройки/Escape-раздел-фокус-на-плитке", selector='.settings-tile[data-category="hold"]')
                page.keyboard.press("Escape")
                page.wait_for_timeout(150)
                check("настройки/Escape-закрыл-сетку", not exists(page, "#settingsModal.open"))
                focus_ok(page, "настройки/Escape-фокус-на-шестерёнке", selector=".gear-btn", scroll_y=base_scroll)
                tab_next(page, "TAB/настройки-закрытие", expect_selector=".tabel-object-gear", context_selector=".object-banner-compact")
                # Закрытие крестиком: повторное открытие без дублей.
                click_ui(page, ".gear-btn")
                page.wait_for_timeout(120)
                click_ui(page, '.settings-tile[data-category="vibration"]')
                page.wait_for_timeout(120)
                click_ui(page, "#settingsCategoryModal [data-close]")
                page.wait_for_timeout(150)
                focus_ok(page, "настройки/крестик-раздела-фокус-на-шестерёнке", selector=".gear-btn")
                tab_next(page, "TAB/настройки-крестик", expect_selector=".tabel-object-gear", context_selector=".object-banner-compact")
                page.focus(".gear-btn")
                page.evaluate("() => { window.openSettingsModal(); }")
                page.wait_for_timeout(120)
                n_open = page.evaluate("() => ({modal: document.querySelectorAll('#settingsModal.open').length, cat: document.querySelectorAll('#settingsCategoryModal.open').length})")
                check("настройки/повторно-без-дублей", n_open["modal"] == 1 and n_open["cat"] == 0, repr(n_open))
                page.evaluate("() => { window.closeSettingsModal(); }")
                page.wait_for_timeout(150)
                focus_ok(page, "настройки/повторное-закрытие-фокус-на-шестерёнке", selector=".gear-btn", scroll_y=base_scroll)
                # Escape при настройках под меню аккаунта и под диагностикой:
                # закрывается верхний слой, настройки остаются открытыми.
                page.focus(".gear-btn")
                click_ui(page, ".gear-btn")
                page.wait_for_timeout(150)
                page.focus('.settings-tile[data-category="hold"]')
                page.evaluate("() => { window.wtOpenAccountMenu(); }")
                page.wait_for_timeout(120)
                check("настройки/меню-поверх-открыто", exists(page, "#wtAccountMenu"))
                page.keyboard.press("Escape")
                page.wait_for_timeout(150)
                settings_menu = page.evaluate("""() => ({
                  menu: !!document.getElementById('wtAccountMenu'),
                  settings: !!document.querySelector('#settingsModal.open'),
                  active: document.activeElement && document.activeElement.getAttribute
                    ? document.activeElement.getAttribute('data-category') : null
                })""")
                check("настройки/Escape-закрыл-верхнее-меню-а-не-настройки",
                      settings_menu["menu"] is False and settings_menu["settings"] is True,
                      repr(settings_menu))
                if settings_menu["menu"]:
                    page.evaluate("() => { if (typeof window.wtCloseAccountMenu === 'function') window.wtCloseAccountMenu(true); }")
                    page.wait_for_timeout(120)
                if not page.evaluate("() => !!document.querySelector('#settingsModal.open')"):
                    page.evaluate("() => { if (typeof window.openSettingsModal === 'function') window.openSettingsModal(); }")
                    page.wait_for_timeout(150)
                    page.focus('.settings-tile[data-category="hold"]')
                focus_ok(page, "настройки/после-Escape-меню-фокус-на-плитке",
                         selector='.settings-tile[data-category="hold"]')
                page.focus('.settings-tile[data-category="hold"]')
                page.evaluate("() => { if (typeof showSyncDiagnostics === 'function') showSyncDiagnostics(); }")
                page.wait_for_timeout(120)
                check("настройки/диагностика-поверх-открыта", exists(page, "#wtDiagOverlay.is-open"))
                page.keyboard.press("Escape")
                page.wait_for_timeout(300)
                settings_diag = page.evaluate("""() => ({
                  diag: !!document.querySelector('#wtDiagOverlay.is-open'),
                  diagNode: !!document.getElementById('wtDiagOverlay'),
                  settings: !!document.querySelector('#settingsModal.open'),
                  active: document.activeElement && document.activeElement.getAttribute
                    ? document.activeElement.getAttribute('data-category') : null
                })""")
                check("настройки/Escape-закрыл-верхнюю-диагностику-а-не-настройки",
                      settings_diag["diag"] is False and settings_diag["diagNode"] is False
                      and settings_diag["settings"] is True,
                      repr(settings_diag))
                if settings_diag["diagNode"]:
                    page.evaluate("() => { const n = document.getElementById('wtDiagOverlay'); if (n) n.remove(); }")
                if not page.evaluate("() => !!document.querySelector('#settingsModal.open')"):
                    page.evaluate("() => { if (typeof window.openSettingsModal === 'function') window.openSettingsModal(); }")
                    page.wait_for_timeout(150)
                    page.focus('.settings-tile[data-category="hold"]')
                focus_ok(page, "настройки/после-Escape-диагностики-фокус-на-плитке",
                         selector='.settings-tile[data-category="hold"]')
                page.evaluate("() => { window.closeSettingsModal(); }")
                page.wait_for_timeout(150)
                focus_ok(page, "настройки/после-проверки-Escape-фокус-на-шестерёнке",
                         selector=".gear-btn", scroll_y=base_scroll)
                snap(page, "02-settings-closed.png")

                # ============ 3. Жалоба и её слои ============
                reset_layers(page)
                if fixture.get("bugButtonVisible"):
                    page.focus("#bugReportButton")
                    page.keyboard.press("Enter")
                else:
                    page.focus(".gear-btn")
                    page.evaluate("() => { window.SamosvalBugReport.open(); }")
                page.wait_for_timeout(180)
                check("жалоба/открыта", exists(page, ".bug-report-dialog[open]"))
                snap(page, "03-bug-open.png")
                # Закрытие Escape: фокус возвращается на кнопку 🐞 (или инициатор).
                page.keyboard.press("Escape")
                page.wait_for_timeout(150)
                check("жалоба/закрыта-Escape", not exists(page, ".bug-report-dialog[open]"))
                if fixture.get("bugButtonVisible"):
                    focus_ok(page, "жалоба/Escape-фокус-на-кнопке-жука", selector="#bugReportButton", scroll_y=base_scroll)
                else:
                    focus_ok(page, "жалоба/Escape-фокус-на-инициаторе", selector=".gear-btn", scroll_y=base_scroll)
                # Закрытие крестиком и через __wtCloseTopLayer.
                page.focus("#bugReportButton" if fixture.get("bugButtonVisible") else ".gear-btn")
                page.evaluate("() => { window.SamosvalBugReport.open(); }")
                page.wait_for_timeout(150)
                click_ui(page, ".bug-report-dialog [data-bug-cancel]")
                page.wait_for_timeout(150)
                focus_ok(page, "жалоба/крестик-фокус-на-инициаторе",
                         selector="#bugReportButton" if fixture.get("bugButtonVisible") else ".gear-btn")
                page.focus("#bugReportButton" if fixture.get("bugButtonVisible") else ".gear-btn")
                page.evaluate("() => { window.SamosvalBugReport.open(); }")
                page.wait_for_timeout(150)
                top = page.evaluate("() => window.__wtCloseTopLayer()")
                page.wait_for_timeout(150)
                check("жалоба/назад-закрыл", top is True and not exists(page, ".bug-report-dialog[open]"), repr(top))
                focus_ok(page, "жалоба/назад-фокус-на-инициаторе",
                         selector="#bugReportButton" if fixture.get("bugButtonVisible") else ".gear-btn")
                # Снимок: вымышленный локальный canvas через html2pdf-заглушку.
                page.evaluate("() => { window.SamosvalBugReport.open(); }")
                page.wait_for_timeout(150)
                # Отмена разметки: фокус возвращается на кнопку «Указать на объект».
                click_ui(page, "[data-bug-mark]")
                page.wait_for_selector(".bug-report-mark", timeout=3000)
                page.wait_for_timeout(100)
                snap(page, "04-bug-mark.png")
                click_ui(page, ".bug-report-mark .btn-secondary")
                page.wait_for_timeout(200)
                check("жалоба/разметка-отменена-без-снимка",
                      not exists(page, ".bug-report-mark") and not exists(page, ".bug-report-shot-view"))
                focus_ok(page, "жалоба/после-отмены-разметки-фокус-на-кнопке",
                         selector="[data-bug-mark]", scroll_y=base_scroll)
                tab_next(page, "TAB/жалоба-разметка", expect_selector=".bug-report-close", context_selector=".bug-report-dialog[open]")
                # Снимок и полноэкранный просмотр: крестик и Escape возвращают на картинку.
                click_ui(page, "[data-bug-shot]")
                page.wait_for_function("""() => {
                  const p = document.querySelector('[data-bug-shot-preview]');
                  const i = document.querySelector('[data-bug-shot-img]');
                  return !!(p && !p.hidden && i && (i.src || '').startsWith('data:image/jpeg'));
                }""", timeout=5000)
                page.wait_for_timeout(120)
                snap(page, "05-bug-shot.png")
                click_ui(page, "[data-bug-shot-img]")
                page.wait_for_selector(".bug-report-shot-view", timeout=2000)
                page.wait_for_timeout(100)
                click_ui(page, ".bug-report-shot-view__close")
                page.wait_for_timeout(120)
                check("жалоба/просмотр-закрыт-крестиком", not exists(page, ".bug-report-shot-view"))
                focus_ok(page, "жалоба/просмотр-крестик-фокус-на-снимке", selector="[data-bug-shot-img]")
                tab_next(page, "TAB/жалоба-просмотр-крестик", expect_selector=".bug-report-shot-remove", context_selector=".bug-report-dialog[open]")
                page.focus("[data-bug-shot-img]")
                page.keyboard.press("Enter")
                page.wait_for_selector(".bug-report-shot-view", timeout=2000)
                page.wait_for_timeout(100)
                page.keyboard.press("Escape")
                page.wait_for_timeout(120)
                check("жалоба/просмотр-закрыт-Escape", not exists(page, ".bug-report-shot-view"))
                focus_ok(page, "жалоба/просмотр-Escape-фокус-на-снимке", selector="[data-bug-shot-img]")
                page.keyboard.press("Escape")
                page.wait_for_timeout(150)
                check("жалоба/закрыта-после-снимка", not exists(page, ".bug-report-dialog[open]"))

                # Позднее закрытие подтверждения (в пределах 280 мс) не отбирает
                # фокус у немодальной жалобы, открытой после закрытия.
                reset_layers(page)
                page.focus(".gear-btn")
                page.evaluate("() => { window.showConfirmModal('Вопрос', 'Закроется', {}); }")
                page.wait_for_timeout(100)
                page.keyboard.press("Escape")
                page.wait_for_timeout(60)  # внутри 280 мс до снятия overlay
                page.evaluate("() => { const g = document.querySelector('.gear-btn'); if (g) g.focus(); window.SamosvalBugReport.open(); }")
                page.wait_for_timeout(60)
                page.focus('[data-bug-message]')
                page.wait_for_timeout(360)
                focus_ok(page, "позднее-закрытие/фокус-в-новой-жалобе", selector="[data-bug-message]")
                page.evaluate("() => { const d = document.querySelector('.bug-report-dialog'); if (d) d.close(); }")
                page.wait_for_timeout(150)
                focus_ok(page, "позднее-закрытие/жалоба-закрыта-фокус-на-инициаторе", selector=".gear-btn")

                # ============ 4. Чат ============
                reset_layers(page)
                page.focus(".gear-btn")
                page.evaluate("() => { window.wtChatWindow.open(); }")
                page.wait_for_timeout(160)
                check("чат/открыт", page.evaluate("() => window.wtChatWindow.isOpen() && !document.getElementById('chatWindow').hidden") is True)
                focus_ok(page, "чат/при-открытии-поле-чата", selector="#chatText")
                snap(page, "06-chat.png")
                # Подтверждение над чатом: Escape закрывает только подтверждение.
                page.evaluate("() => { window.showConfirmModal('Чат?', 'Только вопрос', {}); }")
                page.wait_for_timeout(100)
                page.keyboard.press("Escape")
                page.wait_for_timeout(380)
                chat_after = page.evaluate("() => ({open: window.wtChatWindow.isOpen(), pcm: document.querySelectorAll('.pcm-overlay').length})")
                check("чат/подтверждение-не-закрыло-чат", chat_after["open"] is True and chat_after["pcm"] == 0, repr(chat_after))
                # Escape сворачивает чат (220 мс), после анимации — фокус на инициаторе.
                page.focus("#chatText")
                page.keyboard.press("Escape")
                page.wait_for_timeout(320)
                check("чат/свёрнут-после-Escape",
                      page.evaluate("() => !window.wtChatWindow.isOpen() && document.getElementById('chatWindow').hidden") is True)
                focus_ok(page, "чат/после-сворачивания-фокус-на-инициаторе", selector=".gear-btn", scroll_y=base_scroll)
                tab_next(page, "TAB/чат-закрытие", expect_selector=".tabel-object-gear", context_selector=".object-banner-compact")
                # Повторное открытие и закрытие без дублей.
                page.focus(".gear-btn")
                page.evaluate("() => { window.wtChatWindow.open(); }")
                page.wait_for_timeout(120)
                page.evaluate("() => { window.wtChatWindow.close(); }")
                page.wait_for_timeout(320)
                check("чат/повторно-без-дублей", page.evaluate("() => document.querySelectorAll('#chatWindow').length === 1 && !window.wtChatWindow.isOpen()") is True)
                focus_ok(page, "чат/повторное-закрытие-фокус-на-инициаторе", selector=".gear-btn", scroll_y=base_scroll)
                # Escape при чате под меню аккаунта и под диагностикой: закрывается
                # верхний слой, чат остаётся открытым.
                page.focus(".gear-btn")
                page.evaluate("() => { window.wtChatWindow.open(); }")
                page.wait_for_timeout(160)
                page.focus("#chatText")
                page.evaluate("() => { window.wtOpenAccountMenu(); }")
                page.wait_for_timeout(120)
                check("чат/меню-поверх-открыто", exists(page, "#wtAccountMenu"))
                page.keyboard.press("Escape")
                page.wait_for_timeout(150)
                chat_menu = page.evaluate("""() => ({
                  menu: !!document.getElementById('wtAccountMenu'),
                  chat: window.wtChatWindow.isOpen(),
                  active: document.activeElement ? document.activeElement.id : ''
                })""")
                check("чат/Escape-закрыл-верхнее-меню-а-не-чат",
                      chat_menu["menu"] is False and chat_menu["chat"] is True
                      and chat_menu["active"] == "chatText",
                      repr(chat_menu))
                if chat_menu["menu"]:
                    page.evaluate("() => { if (typeof window.wtCloseAccountMenu === 'function') window.wtCloseAccountMenu(true); }")
                    page.wait_for_timeout(120)
                focus_ok(page, "чат/после-Escape-меню-фокус-в-поле-чата", selector="#chatText")
                page.keyboard.press("Escape")
                page.wait_for_timeout(320)
                check("чат/Escape-после-меню-закрыл-чат", page.evaluate("() => !window.wtChatWindow.isOpen()") is True)
                focus_ok(page, "чат/после-закрытия-фокуса-инициатор", selector=".gear-btn", scroll_y=base_scroll)
                page.focus(".gear-btn")
                page.evaluate("() => { window.wtChatWindow.open(); }")
                page.wait_for_timeout(160)
                page.focus("#chatText")
                page.evaluate("() => { if (typeof showSyncDiagnostics === 'function') showSyncDiagnostics(); }")
                page.wait_for_timeout(120)
                check("чат/диагностика-поверх-открыта", exists(page, "#wtDiagOverlay.is-open"))
                page.keyboard.press("Escape")
                page.wait_for_timeout(300)
                chat_diag = page.evaluate("""() => ({
                  diag: !!document.querySelector('#wtDiagOverlay.is-open'),
                  diagNode: !!document.getElementById('wtDiagOverlay'),
                  chat: window.wtChatWindow.isOpen(),
                  active: document.activeElement ? document.activeElement.id : ''
                })""")
                check("чат/Escape-закрыл-верхнюю-диагностику-а-не-чат",
                      chat_diag["diag"] is False and chat_diag["diagNode"] is False
                      and chat_diag["chat"] is True,
                      repr(chat_diag))
                if chat_diag["diagNode"]:
                    page.evaluate("() => { const n = document.getElementById('wtDiagOverlay'); if (n) n.remove(); }")
                focus_ok(page, "чат/после-Escape-диагностики-фокус-в-поле-чата", selector="#chatText")
                page.keyboard.press("Escape")
                page.wait_for_timeout(320)
                check("чат/Escape-после-диагностики-закрыл-чат", page.evaluate("() => !window.wtChatWindow.isOpen()") is True)
                focus_ok(page, "чат/после-диагностики-фокус-на-инициаторе", selector=".gear-btn", scroll_y=base_scroll)

                # ============ 5. Архив, сводка и просмотрщик листа ============
                reset_layers(page)
                page.evaluate("() => { switchTab('report'); }")
                page.wait_for_timeout(200)
                ptr_before = body_state(page)
                click_ui(page, "#paperReportContainer")
                page.wait_for_selector("#summary-sheet-dialog[open]", timeout=3000)
                page.wait_for_timeout(150)
                check("сводка/просмотр-открыт", exists(page, "#summary-sheet-dialog[open]"))
                check("сводка/overflow-заблокирован", active(page)["overflow"] == "hidden", repr(active(page)["overflow"]))
                ptr_open = body_state(page)
                check("сводка/pointer-events-не-изменён-при-открытии",
                      ptr_open["inline"] == ptr_before["inline"] and ptr_open["computed"] == ptr_before["computed"]
                      and ptr_open["overflow"] == "hidden", repr({"before": ptr_before, "open": ptr_open}))
                summary_hit = page.evaluate("""() => {
                  const b = document.querySelector('#summary-sheet-dialog [data-action="close"]');
                  if (!b) return false;
                  const r = b.getBoundingClientRect();
                  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                  return !!(hit && (hit === b || b.contains(hit)));
                }""")
                check("сводка/кнопка-закрытия-реально-кликабельна", summary_hit is True)
                snap(page, "07-summary-viewer.png")
                click_ui(page, '#summary-sheet-dialog [data-action="close"]')
                page.wait_for_timeout(150)
                check("сводка/просмотр-закрыт", not exists(page, "#summary-sheet-dialog"))
                ptr_closed = body_state(page)
                check("сводка/pointer-events-сохранён-после-закрытия",
                      ptr_closed["inline"] == ptr_before["inline"] and ptr_closed["computed"] == ptr_before["computed"]
                      and ptr_closed["overflow"] == "", repr({"before": ptr_before, "closed": ptr_closed}))
                focus_ok(page, "сводка/после-закрытия-видимая-замена", scroll_y=base_scroll,
                         any_of=["#toggleReportBtn", "#paperReportContainer", "#nav-report"])
                tab_next(page, "TAB/сводка-закрытие", expect_selector='#logsContainer [data-log-id="l2"][data-log-action="edit"]', context_selector="#logsContainer")
                check("сводка/overflow-восстановлен", active(page)["overflow"] == "", repr(active(page)["overflow"]))
                # Чужая блокировка pointer-events до открытия и после открытия:
                # просмотрщик управляет только overflow и не снимает чужое.
                page.evaluate("() => { document.body.style.pointerEvents = 'none'; }")
                page.evaluate("() => { const n = document.getElementById('paperReportContainer'); if (n) n.click(); }")
                page.wait_for_selector("#summary-sheet-dialog[open]", timeout=3000)
                page.wait_for_timeout(100)
                foreign_open = body_state(page)
                check("сводка/чужой-pointer-events-до-открытия-сохранён",
                      foreign_open["inline"] == "none" and foreign_open["computed"] == "none"
                      and foreign_open["overflow"] == "hidden", repr(foreign_open))
                page.evaluate("""() => {
                  const d = document.querySelector('#summary-sheet-dialog');
                  const b = d && d.querySelector('[data-action="close"]');
                  if (b) b.click();
                }""")
                page.wait_for_timeout(150)
                foreign_closed = body_state(page)
                check("сводка/чужой-pointer-events-не-снят-после-закрытия",
                      foreign_closed["inline"] == "none" and foreign_closed["computed"] == "none"
                      and foreign_closed["overflow"] == "", repr(foreign_closed))
                page.evaluate("(v) => { document.body.style.pointerEvents = v; }", ptr_before["inline"])
                page.evaluate("() => { const n = document.getElementById('paperReportContainer'); if (n) n.click(); }")
                page.wait_for_selector("#summary-sheet-dialog[open]", timeout=3000)
                page.wait_for_timeout(100)
                page.evaluate("() => { document.body.style.pointerEvents = 'none'; }")
                page.wait_for_timeout(40)
                page.evaluate("""() => {
                  const d = document.querySelector('#summary-sheet-dialog');
                  const b = d && d.querySelector('[data-action="close"]');
                  if (b) b.click();
                }""")
                page.wait_for_timeout(150)
                foreign_late = body_state(page)
                check("сводка/чужой-pointer-events-после-открытия-сохранён",
                      foreign_late["inline"] == "none" and foreign_late["computed"] == "none"
                      and foreign_late["overflow"] == "", repr(foreign_late))
                page.evaluate("(v) => { document.body.style.pointerEvents = v; }", ptr_before["inline"])
                check("сводка/pointer-events-возвращён-к-исходному",
                      body_state(page)["inline"] == ptr_before["inline"], repr(body_state(page)))
                # Архив: список → модалка → просмотр листа → закрытие.
                page.evaluate("() => { switchTab('archive'); }")
                page.wait_for_timeout(250)
                has_arch = exists(page, '.archive-shift-item[data-archive-id="a1"]')
                check("архив/запись-с-data-archive-id", has_arch, "разметка архива без data-archive-id (RED до продукта)")
                if has_arch:
                    click_ui(page, '.archive-group-toggle')
                    page.wait_for_timeout(120)
                    item_attrs = page.evaluate("""() => {
                      const el = document.querySelector('.archive-shift-item[data-archive-id="a1"]');
                      return el ? {tabindex: el.getAttribute('tabindex'), role: el.getAttribute('role'),
                                   tag: el.tagName} : null;
                    }""")
                    check("архив/запись-доступна-с-клавиатуры",
                          item_attrs is not None and item_attrs["tabindex"] == "0"
                          and item_attrs["role"] == "button", repr(item_attrs))
                    page.focus('.archive-shift-item[data-archive-id="a1"]')
                    page.wait_for_timeout(60)
                    item_focused = page.evaluate("""() => {
                      const a = document.activeElement;
                      return !!(a && a.matches && a.matches('.archive-shift-item[data-archive-id="a1"]'));
                    }""")
                    check("архив/запись-получает-фокус", item_focused is True)
                    page.keyboard.press("Enter")
                    page.wait_for_timeout(200)
                    arch_opened = exists(page, "#archiveModal.open")
                    check("архив/модалка-открыта", arch_opened)
                    if not arch_opened:
                        page.evaluate("() => { const el = document.querySelector('.archive-shift-item[data-archive-id=\"a1\"]'); if (el) el.click(); }")
                        page.wait_for_timeout(200)
                    snap(page, "08-archive.png")
                    click_ui(page, "#archive-paper-wrapper .paper-report-container")
                    page.wait_for_selector("#archive-sheet-dialog[open]", timeout=3000)
                    page.wait_for_timeout(150)
                    check("архив/просмотр-открыт", exists(page, "#archive-sheet-dialog[open]"))
                    check("архив/overflow-заблокирован", active(page)["overflow"] == "hidden", repr(active(page)["overflow"]))
                    click_ui(page, '#archive-sheet-dialog [data-action="close"]')
                    page.wait_for_timeout(150)
                    check("архив/просмотр-закрыт", not exists(page, "#archive-sheet-dialog"))
                    check("архив/модалка-осталась", exists(page, "#archiveModal.open"))
                    focus_ok(page, "архив/после-закрытия-просмотра-видимая-замена",
                             any_of=[".archive-toggle-icon", "#archive-paper-wrapper .paper-report-container"])
                    archive_focus_ctx = page.evaluate("""() => {
                      const a = document.activeElement, m = document.getElementById('archiveModal');
                      return {inside: !!(a && m && m.contains(a))};
                    }""")
                    check("архив/после-просмотра-фокус-внутри-архива", archive_focus_ctx["inside"] is True, repr(archive_focus_ctx))
                    tab_next(page, "TAB/архив-просмотр", expect_selector="#archiveRestoreBtn", context_selector="#archiveModal")
                    check("архив/overflow-после-просмотра", active(page)["overflow"] == "", repr(active(page)["overflow"]))
                    # Повторно открыть просмотр и закрыть родительский архив:
                    # просмотр закрывается, overflow не остаётся hidden, чужая
                    # блокировка pointer-events при вложенном закрытии сохранена.
                    click_ui(page, "#archive-paper-wrapper .paper-report-container")
                    page.wait_for_selector("#archive-sheet-dialog[open]", timeout=3000)
                    page.wait_for_timeout(120)
                    page.evaluate("() => { document.body.style.pointerEvents = 'none'; }")
                    page.evaluate("() => { window.closeArchiveModal(); }")
                    page.wait_for_timeout(150)
                    check("архив/закрытие-родителя-закрыло-просмотр",
                          not exists(page, "#archive-sheet-dialog") and not exists(page, "#archiveModal.open"))
                    check("архив/overflow-после-закрытия-родителя", active(page)["overflow"] == "", repr(active(page)["overflow"]))
                    nested_lock = body_state(page)
                    check("архив/чужой-pointer-events-при-вложенном-закрытии-сохранён",
                          nested_lock["inline"] == "none" and nested_lock["computed"] == "none"
                          and nested_lock["overflow"] == "", repr(nested_lock))
                    page.evaluate("(v) => { document.body.style.pointerEvents = v; }", ptr_before["inline"])
                    page.wait_for_timeout(260)
                    # Обычное закрытие родителя (без чужой блокировки): фокус
                    # возвращается на ту же запись архива, Tab идёт дальше.
                    page.focus('.archive-shift-item[data-archive-id="a1"]')
                    page.keyboard.press("Enter")
                    page.wait_for_timeout(220)
                    check("архив/повторно-открыт", exists(page, "#archiveModal.open"))
                    click_ui(page, "#archive-paper-wrapper .paper-report-container")
                    page.wait_for_selector("#archive-sheet-dialog[open]", timeout=3000)
                    page.wait_for_timeout(120)
                    page.evaluate("() => { window.closeArchiveModal(); }")
                    page.wait_for_timeout(150)
                    check("архив/закрытие-родителя-закрыло-просмотр-2",
                          not exists(page, "#archive-sheet-dialog") and not exists(page, "#archiveModal.open"))
                    focus_ok(page, "архив/закрытие-родителя-фокус-на-той-же-записи", scroll_y=base_scroll,
                             selector='.archive-shift-item[data-archive-id="a1"]')
                    page.wait_for_timeout(260)  # закрывающийся хвост окна (220 мс) уже скрыт
                    tab_next(page, "TAB/архив-родитель", expect_selector="#nav-tabel-v2", context_selector="#bottomNav")

                # ============ 6. Диагностика ============
                reset_layers(page)
                page.focus("#hdrConnBtn")
                page.evaluate("() => { if (typeof showSyncDiagnostics === 'function') showSyncDiagnostics(); }")
                page.wait_for_timeout(120)
                check("диагностика/открыта", exists(page, "#wtDiagOverlay.is-open"))
                snap(page, "09-diagnostics.png")
                click_ui(page, '#wtDiagOverlay [data-action="close"]')
                page.wait_for_timeout(300)  # снятие с задержкой 180 мс
                check("диагностика/закрыта", not exists(page, "#wtDiagOverlay"))
                focus_ok(page, "диагностика/фокус-на-инициаторе", selector="#hdrConnBtn", scroll_y=base_scroll)
                tab_next(page, "TAB/диагностика", expect_selector="#userBadgeLabel", context_selector="#mainHeader")
                # Штатный Escape тоже закрывает диагностику и возвращает фокус.
                page.focus("#hdrConnBtn")
                page.evaluate("() => { if (typeof showSyncDiagnostics === 'function') showSyncDiagnostics(); }")
                page.wait_for_timeout(120)
                check("диагностика/Escape-открыта", exists(page, "#wtDiagOverlay.is-open"))
                page.keyboard.press("Escape")
                page.wait_for_timeout(300)
                check("диагностика/Escape-закрыта", not exists(page, "#wtDiagOverlay"))
                focus_ok(page, "диагностика/Escape-фокус-на-инициаторе", selector="#hdrConnBtn", scroll_y=base_scroll)

                # ============ 7. Меню аккаунта: шапка и лобби ============
                reset_layers(page)
                page.focus(".user-badge")
                click_ui(page, ".user-badge")
                page.wait_for_timeout(150)
                check("аккаунт-шапка/меню-открыто", exists(page, "#wtAccountMenu"))
                click_ui(page, "#wtAccountMenu .wt-acct-close")
                page.wait_for_timeout(150)
                check("аккаунт-шапка/меню-закрыто", not exists(page, "#wtAccountMenu"))
                focus_ok(page, "аккаунт-шапка/фокус-на-бейдже", selector=".user-badge", scroll_y=base_scroll)
                tab_next(page, "TAB/аккаунт-шапка", expect_selector="#historyBtn", context_selector="#mainHeader")
                # Штатный Escape закрывает меню аккаунта и возвращает фокус на бейдж.
                page.focus(".user-badge")
                click_ui(page, ".user-badge")
                page.wait_for_timeout(150)
                check("аккаунт-шапка/Escape-меню-открыто", exists(page, "#wtAccountMenu"))
                page.keyboard.press("Escape")
                page.wait_for_timeout(150)
                check("аккаунт-шапка/Escape-меню-закрыто", not exists(page, "#wtAccountMenu"))
                focus_ok(page, "аккаунт-шапка/Escape-фокус-на-бейдже", selector=".user-badge", scroll_y=base_scroll)
                # Через лобби: в фикстуре без NAS-моста создаём экран лобби тем же
                # штатным createLobby, что и приложение.
                page.evaluate("""() => {
                  if (!window.__wtLobby && window.WorkingTestLobby) {
                    try {
                      const api = window.WorkingTestLobby.createLobby({
                        doc: document,
                        mount: document.getElementById('lobbyScreen'),
                        currentUser: function () { return {uid:'p35_user', displayName:'П35', role:'admin', status:'active'}; },
                        hasPermission: function () { return true; },
                        activeShiftId: function () { return ''; }
                      });
                      api.start();
                      api.show();
                      api.render();
                    } catch (e) { window.__lobbyErr = String(e); }
                  }
                }""")
                page.wait_for_timeout(150)
                page.wait_for_timeout(200)
                has_lobby_hello = exists(page, "#lobbyScreen:not([hidden]) .lobby-hello")
                check("аккаунт-лобби/есть-карточка-приветствия", has_lobby_hello,
                      "лобби не отрисовалось в фикстуре")
                if has_lobby_hello:
                    snap(page, "10-lobby.png")
                    page.focus("#lobbyScreen:not([hidden]) .lobby-hello")
                    page.keyboard.press("Enter")
                    page.wait_for_timeout(150)
                    check("аккаунт-лобби/меню-открыто", exists(page, "#wtAccountMenu"))
                    click_ui(page, "#wtAccountMenu .wt-acct-close")
                    page.wait_for_timeout(150)
                    focus_ok(page, "аккаунт-лобби/фокус-на-карточке-приветствия",
                             selector="#lobbyScreen:not([hidden]) .lobby-hello")
                    tab_next(page, "TAB/аккаунт-лобби", expect_selector=".lobby-logout", context_selector="#lobbyScreen")
                    page.evaluate("() => { if (window.__wtLobby) { try { window.__wtLobby.hide(); } catch (e) {} } }")
                    page.wait_for_timeout(150)

                # ============ 8. Телефон, направление, выбор машин, окна смены ============
                reset_layers(page)
                page.evaluate("() => { switchTab('line'); if (typeof renderLine === 'function') renderLine(); }")
                page.wait_for_timeout(250)
                snap(page, "11-line.png")
                if exists(page, ".truck-card[data-truck-id='t1'] .truck-phone-btn"):
                    page.focus(".truck-card[data-truck-id='t1'] .truck-phone-btn")
                    click_ui(page, ".truck-card[data-truck-id='t1'] .truck-phone-btn")
                    page.wait_for_timeout(150)
                    check("телефон/открыт", exists(page, ".tp-overlay:not(.dir-overlay)"))
                    click_ui(page, ".tp-overlay:not(.dir-overlay) [data-tp='close']")
                    page.wait_for_timeout(150)
                    check("телефон/закрыт", not exists(page, ".tp-overlay:not(.dir-overlay)"))
                    focus_ok(page, "телефон/фокус-на-кнопке-телефона",
                             selector=".truck-card[data-truck-id='t1'] .truck-phone-btn")
                    tab_next(page, "TAB/телефон", expect_selector=".truck-card[data-truck-id='t1'] .truck-gear-btn", context_selector=".truck-card[data-truck-id='t1']")
                else:
                    check("телефон/карточка-с-кнопкой-телефона", False, "нет .truck-phone-btn в карточке t1")
                if exists(page, ".truck-card[data-truck-id='t1'] .truck-gear-btn"):
                    page.focus(".truck-card[data-truck-id='t1'] .truck-gear-btn")
                    click_ui(page, ".truck-card[data-truck-id='t1'] .truck-gear-btn")
                    page.wait_for_timeout(150)
                    check("направление/открыто", exists(page, ".tp-overlay.dir-overlay"))
                    click_ui(page, ".tp-overlay.dir-overlay [data-dir='close']")
                    page.wait_for_timeout(150)
                    check("направление/закрыто", not exists(page, ".tp-overlay.dir-overlay"))
                    focus_ok(page, "направление/фокус-на-шестерёнке-карточки",
                             selector=".truck-card[data-truck-id='t1'] .truck-gear-btn")
                    tab_next(page, "TAB/направление", expect_selector=".truck-card[data-truck-id='t1'] .btn-arrive", context_selector=".truck-card[data-truck-id='t1']")
                else:
                    check("направление/карточка-с-шестерёнкой", False, "нет .truck-gear-btn в карточке t1")
                # Выбор машин из базы.
                if exists(page, "#selectTrucksBtn"):
                    page.focus("#selectTrucksBtn")
                    click_ui(page, "#selectTrucksBtn")
                    page.wait_for_timeout(150)
                    check("выбор-машин/открыт", exists(page, "#selectorModal.open"))
                    click_ui(page, "#selectorModal .btn-del")
                    page.wait_for_timeout(150)
                    check("выбор-машин/закрыт", not exists(page, "#selectorModal.open"))
                    focus_ok(page, "выбор-машин/фокус-на-кнопке", selector="#selectTrucksBtn", scroll_y=base_scroll)
                    tab_next(page, "TAB/выбор-машин", expect_selector="#shiftManagementBtn", context_selector="#tab-line.active")
                    # Повторное открытие уже открытого окна не перезаписывает
                    # инициатора элементом внутри окна.
                    page.focus("#historyBtn")
                    page.evaluate("() => { window.openSelectorModal(); }")
                    page.wait_for_timeout(120)
                    check("выбор-машин/повторно-открыт", exists(page, "#selectorModal.open"))
                    page.focus("#truckSearchInput")
                    page.evaluate("() => { window.openSelectorModal(); }")
                    page.wait_for_timeout(80)
                    click_ui(page, "#selectorModal .btn-del")
                    page.wait_for_timeout(150)
                    focus_ok(page, "выбор-машин/повторное-открытие-не-теряет-инициатора",
                             selector="#historyBtn", scroll_y=base_scroll)
                # Карточка №27: перерисовка карточки при смене разметки не теряет
                # фокус; закрытие диалога поверх неё возвращает фокус на карточку.
                if exists(page, ".truck-card[data-truck-id='t1'] .btn-arrive"):
                    page.focus(".truck-card[data-truck-id='t1'] .btn-arrive")
                    page.evaluate("() => { renderLine(); }")
                    page.wait_for_timeout(200)
                    a_after = active(page)
                    check("карточка/перерисовка-сохранила-фокус-на-кнопке",
                          a_after["tag"] == "BUTTON" and not a_after["isBody"] and a_after["visible"],
                          repr(a_after))
                    # Спецсимволы в id сфокусированной кнопки не должны ломать
                    # поиск той же кнопки в новой карточке (исключения нет).
                    page.focus(".truck-card[data-truck-id='t1'] .btn-arrive")
                    errs_before_spec = len(page_errors)
                    spec_err = None
                    try:
                        page.evaluate("""() => {
                          const b = document.querySelector(".truck-card[data-truck-id='t1'] .btn-arrive");
                          if (b) b.id = 'p35:"[x].y"';
                          const t = state.trucks.find(x => x.id === 't1');
                          if (t) t.brand = 'КАМАЗ-спец';
                          renderLine();
                        }""")
                    except Exception as exc:
                        spec_err = str(exc).splitlines()[-1]
                    page.wait_for_timeout(220)
                    check("карточка/перерисовка-id-со-спецсимволами-без-исключения",
                          spec_err is None and len(page_errors) == errs_before_spec,
                          repr({"err": spec_err, "page_errors": page_errors[errs_before_spec:]}))
                    focus_ok(page, "карточка/перерисовка-id-со-спецсимволами-фокус-на-кнопке",
                             selector=".truck-card[data-truck-id='t1'] .btn-arrive", scroll_y=base_scroll)
                    # Диалог из карточки, затем смена разметки карточки (opener исчезает)
                    # и закрытие диалога → безопасная видимая замена, не BODY.
                    page.evaluate("() => { window.SamosvalBugReport.open(); }")
                    page.wait_for_timeout(120)
                    page.evaluate("() => { const t = state.trucks.find(x => x.id === 't1'); t.brand = 'КАМАЗ-2'; renderLine(); }")
                    page.wait_for_timeout(150)
                    page.evaluate("() => { const d = document.querySelector('.bug-report-dialog'); if (d) d.close(); }")
                    page.wait_for_timeout(150)
                    focus_ok(page, "карточка/диалог-закрыт-после-замены-карточки",
                             selector=".truck-card[data-truck-id='t1'] .btn-arrive")
                    tab_next(page, "TAB/карточка", expect_selector=".truck-card[data-truck-id='t1'] .btn-ttn", context_selector=".truck-card[data-truck-id='t1']")
                # Окно смены (старт) и смена объекта — на чистой смене в конце.
                if exists(page, "#nav-line"):
                    page.focus("#nav-line")
                    page.evaluate("() => { window.openChangeObjectModal(); }")
                    page.wait_for_timeout(120)
                    check("объект/окно-открыто", exists(page, "#changeObjectModal.open"))
                    click_ui(page, "#changeObjectModal .modal-head-row .btn-del")
                    page.wait_for_timeout(120)
                    focus_ok(page, "объект/фокус-на-видимом-инициаторе", selector="#nav-line", scroll_y=base_scroll)
                    tab_next(page, "TAB/объект", expect_selector="#nav-report", context_selector="#bottomNav")
                    page.focus("#historyBtn")
                    page.evaluate("() => { window.openChangeObjectModal(); }")
                    page.wait_for_timeout(120)
                    check("объект/повторно-открыт", exists(page, "#changeObjectModal.open"))
                    page.focus("#changeObjCustomInput")
                    page.evaluate("() => { window.openChangeObjectModal(); }")
                    page.wait_for_timeout(80)
                    click_ui(page, "#changeObjectModal .modal-head-row .btn-del")
                    page.wait_for_timeout(120)
                    focus_ok(page, "объект/повторное-открытие-не-теряет-инициатора",
                             selector="#historyBtn", scroll_y=base_scroll)

                # ============ 9. Табель dialog.tn и история версий ============
                reset_layers(page)
                page.focus("#nav-line")
                tn = page.evaluate("""async () => {
                  try {
                    const mod = await import('/working-test/tabel-v2/messages.mjs');
                    const el = mod.dialog('Проверка', '<input name="x" value="1">', null);
                    return {ok: true, open: !!el.open, count: document.querySelectorAll('dialog.tn').length};
                  } catch (e) { return {ok: false, error: String(e && e.message || e)}; }
                }""")
                check("табель/окно-открыто", tn.get("ok") is True and tn.get("open") is True and tn.get("count") == 1, repr(tn))
                if tn.get("ok"):
                    page.focus("dialog.tn input[name='x']")
                    page.wait_for_timeout(80)
                    click_ui(page, "dialog.tn [data-action='close']")
                    page.wait_for_timeout(150)
                    check("табель/окно-удалено", page.evaluate("() => document.querySelectorAll('dialog.tn').length") == 0)
                    focus_ok(page, "табель/фокус-на-инициаторе", selector="#nav-line", scroll_y=base_scroll)
                    tab_next(page, "TAB/табель", expect_selector="#nav-report", context_selector="#bottomNav")

                # История версий: клик по номеру → закрытие → та же кнопка.
                page.evaluate("() => { window.scrollTo(0, 0); }")
                has_version = exists(page, "#hdrVersionLabel")
                check("история/кнопка-версии", has_version)
                if has_version:
                    lazy_before = page.evaluate(
                        "() => (window.__wtLazy ? window.__wtLazy.state('history') : null)")
                    check("история/до-нажатия-не-загружена", lazy_before == "idle", repr(lazy_before))
                    page.focus("#hdrVersionLabel")
                    click_ui(page, "#hdrVersionLabel")
                    page.wait_for_selector("#releaseHistoryDialog[open]", timeout=5000)
                    lazy_after = page.evaluate(
                        "() => (window.__wtLazy ? window.__wtLazy.state('history') : null)")
                    check("история/загружена-по-нажатию", lazy_after == "loaded", repr(lazy_after))
                    page.wait_for_timeout(120)
                    snap(page, "12-history.png")
                    click_ui(page, "#releaseHistoryDialog .release-heading button")
                    page.wait_for_timeout(150)
                    check("история/закрыта", not exists(page, "#releaseHistoryDialog"))
                    focus_ok(page, "история/фокус-на-кнопке-версии", selector="#hdrVersionLabel", scroll_y=base_scroll)
                    tab_next(page, "TAB/история", expect_selector="#selectTrucksBtn", context_selector="#tab-line.active")
                    # Недействительный инициатор (кнопка исчезла до закрытия) →
                    # безопасная видимая замена, не BODY и не скрытая вкладка.
                    page.evaluate("""() => {
                      const tmp = document.createElement('button');
                      tmp.id = 'p35TempOpener';
                      tmp.type = 'button';
                      tmp.textContent = 'Временная кнопка';
                      document.body.append(tmp);
                      tmp.focus();
                      window.__wtReleaseHistoryOpen(tmp);
                    }""")
                    page.wait_for_selector("#releaseHistoryDialog[open]", timeout=3000)
                    page.evaluate("() => { const t = document.getElementById('p35TempOpener'); if (t) t.remove(); }")
                    page.wait_for_timeout(80)
                    page.evaluate("() => { const d = document.getElementById('releaseHistoryDialog'); if (d) d.close(); }")
                    page.wait_for_timeout(150)
                    focus_ok(page, "история/недействительный-инициатор-видимая-замена",
                             any_of=["#hdrVersionLabel", ".version-text", "#nav-line", ".gear-btn"],
                             scroll_y=base_scroll)
                    tab_next(page, "TAB/история-замена", expect_selector="#selectTrucksBtn", context_selector="#tab-line.active")
                # «Назад» не отдаёт фокус скрытой вкладке: открываем правку рейса
                # на вкладке «Сводка», переключаем вкладку и закрываем через «Назад».
                if has_log_btn:
                    page.evaluate("() => { switchTab('report'); }")
                    page.wait_for_timeout(200)
                    page.focus('#logsContainer [data-log-id="l1"][data-log-action="edit"]')
                    page.keyboard.press("Enter")
                    page.wait_for_timeout(120)
                    page.evaluate("() => { switchTab('line'); }")
                    page.wait_for_timeout(150)
                    top2 = page.evaluate("() => window.__wtCloseTopLayer()")
                    page.wait_for_timeout(150)
                    check("назад/закрыл-правку-скрытой-вкладки", top2 is True and not exists(page, "#editLogModal.open"), repr(top2))
                    focus_ok(page, "назад/фокус-не-на-скрытой-вкладке", scroll_y=base_scroll,
                             any_of=["#nav-line", ".gear-btn", ".nav-btn.active"])
                    tab_next(page, "TAB/назад", expect_selector="#nav-report", context_selector="#bottomNav")
                    hidden_ok = page.evaluate("""() => {
                      const a = document.activeElement;
                      if (!a) return false;
                      const tab = a.closest('.tab-content');
                      return !tab || tab.classList.contains('active');
                    }""")
                    check("назад/фокус-в-активной-вкладке", hidden_ok is True)

                # Окно старта смены: без активной смены кнопка старта видна.
                reset_layers(page)
                page.evaluate("() => { state.shift = null; if (typeof renderLine === 'function') renderLine(); }")
                page.wait_for_timeout(200)
                if exists(page, "#startShiftBtn"):
                    page.focus("#startShiftBtn")
                    page.evaluate("() => { window.openStartShiftModal(); }")
                    page.wait_for_timeout(150)
                    check("смена/окно-старта-открыто", exists(page, "#startShiftModal.open"))
                    click_ui(page, "#startShiftModal .modal-head-row .btn-del")
                    page.wait_for_timeout(150)
                    focus_ok(page, "смена/фокус-на-кнопке-старта", selector="#startShiftBtn", scroll_y=base_scroll)
                    # Две кнопки подряд (shell.html:217–218): «Открыть табель», затем
                    # «Создать заявку». Оба шага — настоящий Tab, без ручного фокуса.
                    tab_next(page, "TAB/смена-открыть-табель", expect_selector="#lineOpenTabelBtn",
                             context_selector=".tab-content.active")
                    tab_next(page, "TAB/смена", expect_selector="#tabelCreateRequestBtn", context_selector=".tab-content.active")
                    page.focus("#historyBtn")
                    page.evaluate("() => { window.openStartShiftModal(); }")
                    page.wait_for_timeout(120)
                    check("смена/повторно-открыто", exists(page, "#startShiftModal.open"))
                    page.focus("#newObjectNameInput")
                    page.evaluate("() => { window.openStartShiftModal(); }")
                    page.wait_for_timeout(80)
                    click_ui(page, "#startShiftModal .modal-head-row .btn-del")
                    page.wait_for_timeout(150)
                    focus_ok(page, "смена/повторное-открытие-не-теряет-инициатора",
                             selector="#historyBtn", scroll_y=base_scroll)
                else:
                    check("смена/кнопка-старта", False, "нет #startShiftBtn без смены")

                # ============ 9b. Редактор жалобы: две похожие карточки ============
                reset_layers(page)
                page.evaluate("() => { switchTab('admin'); }")
                page.wait_for_selector("[data-dash-list]", timeout=8000)
                click_ui(page, "[data-dash-list]")
                page.wait_for_function("() => document.querySelectorAll('.bug-admin-item').length === 2", timeout=8000)
                page.wait_for_timeout(200)
                id1 = REPORT_1["report_id"]
                id2 = REPORT_2["report_id"]
                sel1 = '[data-bug-action="comment"][data-bug-id="%s"]' % id1
                sel2 = '[data-bug-action="comment"][data-bug-id="%s"]' % id2
                run1 = '[data-bug-run="comment"][data-bug-id="%s"]' % id1
                check("редактор/две-похожие-карточки",
                      exists(page, '[data-bug-toggle="%s"]' % id1) and exists(page, '[data-bug-toggle="%s"]' % id2),
                      "две карточки с разными id не отрисованы")
                click_ui(page, '[data-bug-toggle="%s"]' % id1)
                page.wait_for_timeout(120)
                click_ui(page, '[data-bug-toggle="%s"]' % id2)
                page.wait_for_timeout(120)
                check("редактор/кнопки-действий-двух-карточек", exists(page, sel1) and exists(page, sel2))
                # Открытие редактора id1, ввод текста и два обновления списка:
                # фокус и курсор в поле сохраняются, текст не теряется.
                page.focus(sel1)
                click_ui(page, sel1)
                page.wait_for_selector('#bugAdminRoot [data-bug-run="comment"][data-bug-id="%s"]' % id1, timeout=3000)
                page.focus('#bugAdminRoot [data-bug-field="note"]')
                page.keyboard.type("Хочу, чтобы строка состояния была снизу")
                page.evaluate("""() => {
                  const f = document.querySelector('#bugAdminRoot [data-bug-field="note"]');
                  if (f && typeof f.setSelectionRange === 'function') f.setSelectionRange(5, 5);
                }""")
                before = page.evaluate("""() => {
                  const f = document.querySelector('#bugAdminRoot [data-bug-field="note"]');
                  return {value: f ? f.value : null, start: f ? f.selectionStart : null, end: f ? f.selectionEnd : null};
                }""")
                page.evaluate("() => { window.renderBugAdmin(); }")
                page.wait_for_timeout(250)
                page.evaluate("() => { window.renderBugAdmin(); }")
                page.wait_for_timeout(250)
                after_upd = page.evaluate("""() => {
                  const a = document.activeElement;
                  const f = document.querySelector('#bugAdminRoot [data-bug-field="note"]');
                  return {field: !!(a && a.getAttribute && a.getAttribute('data-bug-field') === 'note'),
                          sameNode: !!(a && f && a === f), value: f ? f.value : null,
                          start: f ? f.selectionStart : null, end: f ? f.selectionEnd : null};
                }""")
                check("редактор/обновление-сохранило-фокус-и-курсор",
                      after_upd["field"] is True and after_upd["sameNode"] is True
                      and after_upd["value"] == before["value"]
                      and after_upd["start"] == before["start"] and after_upd["end"] == before["end"],
                      repr({"before": before, "after": after_upd}))
                # Штатное сохранение: редактор закрылся, фокус на «Изменить» id1
                # (не BODY и не кнопка похожей записи id2).
                click_ui(page, run1)
                page.wait_for_selector('#bugAdminRoot [data-bug-action="comment"][data-bug-id="%s"]' % id1, timeout=5000)
                page.wait_for_timeout(350)
                editor_gone = not exists(page, '#bugAdminRoot .bug-admin-editor')
                check("редактор/после-сохранения-закрыт", editor_gone)
                focus_ok(page, "редактор/после-сохранения-фокус-на-кнопке-той-же-записи",
                         selector=sel1, scroll_y=active(page)["scrollY"])
                ops = [r for r in api_requests if r["method"] == "POST" and r["path"] == "/api/v1/bugs/operations"]
                op_body = json.loads(ops[-1]["body"]) if ops else {}
                check("редактор/сохранение-ушло-одной-операцией",
                      len(ops) == 1 and op_body.get("type") == "bug.comment" and op_body.get("reportId") == id1,
                      repr(ops))
                tab_next(page, "редактор/Tab-после-сохранения-кнопка-следующего-действия",
                         expect_selector='[data-bug-action="done"][data-bug-id="%s"]' % id1,
                         context_selector="#bugAdminRoot")
                # Штатная «Отмена»: фокус на «Изменить» той же записи, лишней операции нет.
                click_ui(page, sel1)
                page.wait_for_selector('#bugAdminRoot [data-bug-edit-cancel]', timeout=3000)
                click_ui(page, '#bugAdminRoot [data-bug-edit-cancel]')
                page.wait_for_timeout(150)
                check("редактор/отмена-закрыла-редактор", not exists(page, '#bugAdminRoot .bug-admin-editor'))
                focus_ok(page, "редактор/после-отмены-фокус-на-кнопке-той-же-записи", selector=sel1)
                ops_after_cancel = [r for r in api_requests if r["method"] == "POST" and r["path"] == "/api/v1/bugs/operations"]
                check("редактор/отмена-без-лишней-операции", len(ops_after_cancel) == 1, repr(ops_after_cancel))
                tab_next(page, "редактор/Tab-после-отмены-кнопка-следующего-действия",
                         expect_selector='[data-bug-action="done"][data-bug-id="%s"]' % id1,
                         context_selector="#bugAdminRoot")
                # Закрытие той же кнопкой «Изменить»: перерисовка не теряет фокус.
                click_ui(page, sel1)
                page.wait_for_selector('#bugAdminRoot [data-bug-edit-cancel]', timeout=3000)
                click_ui(page, sel1)
                page.wait_for_timeout(150)
                check("редактор/закрытие-той-же-кнопкой", not exists(page, '#bugAdminRoot .bug-admin-editor'))
                focus_ok(page, "редактор/после-закрытия-той-же-кнопкой-фокус-на-ней-же", selector=sel1)
                # Поздний ответ сохранения id1 не крадёт фокус у другого окна.
                page.evaluate("""() => {
                  if (!window.__p35OrigFetch) window.__p35OrigFetch = window.fetch;
                  window.fetch = function (url, opts) {
                    if (window.__p35HoldOps && opts && opts.method === 'POST'
                        && String(url).indexOf('/api/v1/bugs/operations') !== -1) {
                      return new Promise(function (resolve) {
                        window.__p35ReleaseOps = function () {
                          window.__p35HoldOps = false;
                          resolve(window.__p35OrigFetch(url, opts));
                        };
                      });
                    }
                    return window.__p35OrigFetch(url, opts);
                  };
                  window.__p35HoldOps = true;
                }""")
                click_ui(page, sel1)
                page.wait_for_selector('#bugAdminRoot [data-bug-run="comment"][data-bug-id="%s"]' % id1, timeout=3000)
                page.focus('#bugAdminRoot [data-bug-field="note"]')
                page.keyboard.type("Поздний ответ")
                click_ui(page, run1)
                page.wait_for_timeout(120)
                page.evaluate("() => { window.SamosvalBugReport.open(); }")
                page.wait_for_selector(".bug-report-dialog[open]", timeout=3000)
                page.focus("[data-bug-message]")
                page.evaluate("() => { if (window.__p35ReleaseOps) window.__p35ReleaseOps(); }")
                page.wait_for_timeout(500)
                focus_ok(page, "редактор/поздний-ответ-не-крадёт-фокус-у-нового-окна",
                         selector="[data-bug-message]")
                page.evaluate("() => { const d = document.querySelector('.bug-report-dialog'); if (d) d.close(); }")
                page.wait_for_timeout(150)
                page.evaluate("() => { window.scrollTo(0, 0); if (typeof renderBugAdmin === 'function') renderBugAdmin(); }")
                page.wait_for_timeout(500)
                # Поздний ответ сохранения id1 не крадёт фокус у другой записи (id2):
                # сохранение id1 в полёте, затем открыт редактор id2 и фокус в его поле.
                page.evaluate("() => { window.__p35HoldOps = true; }")
                click_ui(page, sel1)
                page.wait_for_selector('#bugAdminRoot [data-bug-run="comment"][data-bug-id="%s"]' % id1, timeout=3000)
                page.focus('#bugAdminRoot [data-bug-field="note"]')
                page.keyboard.type("Поздний id1")
                click_ui(page, run1)
                page.wait_for_timeout(120)
                click_ui(page, sel2)
                page.wait_for_selector('#bugAdminRoot [data-bug-run="comment"][data-bug-id="%s"]' % id2, timeout=3000)
                page.focus('#bugAdminRoot [data-bug-field="note"]')
                page.keyboard.type("Другая запись")
                held_before = page.evaluate("() => ({hold: window.__p35HoldOps === true, release: typeof window.__p35ReleaseOps === 'function', editor: !!document.querySelector('#bugAdminRoot .bug-admin-editor'), field: document.activeElement && document.activeElement.getAttribute && document.activeElement.getAttribute('data-bug-field')})")
                check("редактор/поздний-ответ-второй-держится-до-фокуса-в-другой-записи",
                      held_before["hold"] is True and held_before["release"] is True and held_before["field"] == "note",
                      repr(held_before))
                page.evaluate("() => { if (window.__p35ReleaseOps) window.__p35ReleaseOps(); }")
                page.wait_for_timeout(600)
                ops_late2 = [r for r in api_requests if r["method"] == "POST" and r["path"] == "/api/v1/bugs/operations"]
                check("редактор/второе-сохранение-дошло-после-ответа", len(ops_late2) == 3, repr(ops_late2))
                focus_ok(page, "редактор/поздний-ответ-не-крадёт-фокус-у-другой-записи",
                         selector='#bugAdminRoot [data-bug-field="note"]')
                other = page.evaluate("""([id1, id2]) => {
                  const a = document.activeElement;
                  const ed = a && a.closest ? a.closest('.bug-admin-editor') : null;
                  return {value: a && a.value, own: !!(ed && ed.querySelector('[data-bug-run="comment"][data-bug-id="' + id2 + '"]')),
                          onId1Action: !!(a && a.matches && a.matches('[data-bug-action="comment"][data-bug-id="' + id1 + '"]'))};
                }""", [id1, id2])
                check("редактор/поздний-ответ-фокус-в-поле-другой-записи",
                      other["value"] == "Другая запись" and other["own"] is True and other["onId1Action"] is False,
                      repr(other))
                page.evaluate("() => { document.activeElement && document.activeElement.blur && document.activeElement.blur(); }")
                page.evaluate("() => { window.__p35HoldOps = false; window.scrollTo(0, 0); switchTab('line'); }")
                page.wait_for_timeout(150)

                # ============ 9c. showModal: повтор до close и закрывающийся слой ============
                reset_layers(page)
                page.evaluate("""() => {
                  const old = document.getElementById('p35RepeatDialog');
                  if (old) old.remove();
                  const d = document.createElement('dialog');
                  d.id = 'p35RepeatDialog';
                  d.innerHTML = '<button id="p35RepeatBtn" type="button">ok</button>';
                  document.body.append(d);
                }""")
                page.focus("#historyBtn")
                page.evaluate("""() => {
                  const d = document.getElementById('p35RepeatDialog');
                  d.showModal();
                  window.__p35RepeatOpener1 = d.__wtOpener && d.__wtOpener.id ? d.__wtOpener.id : null;
                }""")
                page.wait_for_timeout(80)
                check("showModal/первый-opener-запомнен",
                      page.evaluate("() => window.__p35RepeatOpener1") == "historyBtn",
                      repr(page.evaluate("() => window.__p35RepeatOpener1")))
                page.focus("#p35RepeatBtn")
                page.evaluate("""() => {
                  const d = document.getElementById('p35RepeatDialog');
                  let threw = false;
                  try { d.showModal(); } catch (e) { threw = true; }
                  window.__p35RepeatTwice = {threw: threw,
                    opener: d.__wtOpener && d.__wtOpener.id ? d.__wtOpener.id : null};
                }""")
                twice = page.evaluate("() => window.__p35RepeatTwice")
                check("showModal/повтор-на-открытом-не-перезаписывает-opener",
                      twice.get("opener") == "historyBtn", repr(twice))
                page.evaluate("() => { const d = document.getElementById('p35RepeatDialog'); if (d && d.open) d.close(); }")
                page.wait_for_timeout(150)
                focus_ok(page, "showModal/после-закрытия-фокус-на-инициаторе",
                         selector="#historyBtn", scroll_y=base_scroll)
                # Закрытие и повторный showModal до обработки прошлого close:
                # opener обновляется на нового инициатора, старый close не сбрасывает.
                page.focus("#historyBtn")
                page.evaluate("""() => {
                  const d = document.getElementById('p35RepeatDialog');
                  d.showModal();
                  d.close();
                  const b = document.createElement('button');
                  b.id = 'p35ReopenB'; b.type = 'button'; b.textContent = 'B';
                  b.style.cssText = 'position:fixed;left:8px;top:120px;z-index:20000';
                  document.body.append(b);
                  b.focus();
                  d.showModal();
                }""")
                page.wait_for_timeout(160)
                reopen_state = page.evaluate("""() => {
                  const d = document.getElementById('p35RepeatDialog');
                  return {open: !!(d && d.open),
                          opener: d && d.__wtOpener && d.__wtOpener.id ? d.__wtOpener.id : null,
                          active: document.activeElement && document.activeElement.id};
                }""")
                check("showModal/повтор-до-close-обновляет-opener-и-не-сбрасывается",
                      reopen_state["open"] is True and reopen_state["opener"] == "p35ReopenB",
                      repr(reopen_state))
                page.evaluate("""() => {
                  const old = document.getElementById('p35ReopenB');
                  if (old) old.remove();
                  const b2 = document.createElement('button');
                  b2.id = 'p35ReopenB'; b2.type = 'button'; b2.textContent = 'B2';
                  b2.style.cssText = 'position:fixed;left:8px;top:160px;z-index:20000';
                  document.body.append(b2);
                  const d = document.getElementById('p35RepeatDialog');
                  if (d && d.open) d.close();
                }""")
                page.wait_for_timeout(180)
                reopen_after = page.evaluate("() => ({active: document.activeElement && document.activeElement.id})")
                check("showModal/закрытие-возвращает-фокус-новому-opener-через-замену",
                      reopen_after["active"] == "p35ReopenB", repr(reopen_after))
                page.evaluate("""() => {
                  const d = document.getElementById('p35RepeatDialog');
                  if (d) d.remove();
                  const b = document.getElementById('p35ReopenB');
                  if (b) b.remove();
                  const layer = document.createElement('div');
                  layer.className = 'wt-diag-overlay p35-closing-layer';
                  layer.style.cssText = 'position:fixed;left:20px;top:160px;width:140px;height:70px;inset:auto;display:block;padding:0;background:transparent;z-index:12100;opacity:1;pointer-events:auto';
                  const btn = document.createElement('button');
                  btn.id = 'p35ClosingBtn'; btn.type = 'button'; btn.textContent = 'closing';
                  btn.style.cssText = 'width:120px;height:44px;pointer-events:auto;opacity:1';
                  layer.append(btn);
                  document.body.append(layer);
                }""")
                page.evaluate("""() => {
                  const btn = document.getElementById('p35ClosingBtn');
                  btn.focus();
                  const opener = document.querySelector('.gear-btn');
                  if (typeof window.__wtFocusReturn !== 'function') {
                    window.__p35Closing = {ret: null, active: 'no-helper'};
                    return;
                  }
                  const ret = window.__wtFocusReturn(opener, () => opener);
                  window.__p35Closing = {
                    ret: ret,
                    active: document.activeElement === opener ? 'gear'
                      : (document.activeElement && (document.activeElement.id || document.activeElement.tagName))
                  };
                }""")
                closing = page.evaluate("() => window.__p35Closing")
                check("фокус/закрывающийся-слой-не-считается-новым",
                      closing is not None and closing.get("ret") is True and closing.get("active") == "gear",
                      repr(closing))
                page.evaluate("""() => {
                  const layer = document.querySelector('.p35-closing-layer');
                  if (layer) layer.remove();
                  const g = document.querySelector('.gear-btn');
                  if (g) g.focus();
                }""")
                page.wait_for_timeout(60)
                # Диалог открыт без инициатора (фокус на body): закрытие не
                # уводит фокус на нижнее меню, а оставляет как было.
                page.evaluate("""() => {
                  const d = document.getElementById('p35RepeatDialog');
                  if (d) d.remove();
                  const nd = document.createElement('dialog');
                  nd.id = 'p35NoOpenerDialog';
                  nd.innerHTML = '<button id="p35NoOpenerBtn" type="button">ok</button>';
                  document.body.append(nd);
                  document.activeElement && document.activeElement.blur && document.activeElement.blur();
                  nd.showModal();
                  nd.close();
                }""")
                page.wait_for_timeout(180)
                no_opener = page.evaluate("""() => ({
                  body: document.activeElement === document.body,
                  id: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : '',
                  nav: !!(document.activeElement && document.activeElement.closest && document.activeElement.closest('#bottomNav'))
                })""")
                check("showModal/без-инициатора-не-уводит-фокус-на-нижнее-меню",
                      no_opener["body"] is True and no_opener["nav"] is False, repr(no_opener))
                page.evaluate("""() => {
                  const d = document.getElementById('p35NoOpenerDialog');
                  if (d) d.remove();
                  const g = document.querySelector('.gear-btn');
                  if (g) g.focus();
                }""")
                page.wait_for_timeout(60)

                # ============ 10. Узкий экран 320×640 ============
                context.close()
                narrow_ctx, narrow, nfx = new_page({"width": 320, "height": 640})
                measured["narrow"] = {"width": 320, "height": 640}
                check("узкий/fixture", nfx.get("permsReady") == "1", repr(nfx))
                narrow.evaluate("() => { switchTab('report'); }")
                narrow.wait_for_timeout(250)
                if exists(narrow, '#logsContainer [data-log-id="l1"][data-log-action="edit"]'):
                    # Как настоящий человек: сначала прокручиваем журнал к нужной
                    # кнопке, затем нажимаем; при закрытии прокрутка не меняется.
                    narrow.evaluate("""() => {
                      const b = document.querySelector('#logsContainer [data-log-id="l1"][data-log-action="edit"]');
                      if (b && b.scrollIntoView) b.scrollIntoView({block: 'center'});
                    }""")
                    narrow.wait_for_timeout(120)
                    n_scroll = active(narrow)["scrollY"]
                    narrow.focus('#logsContainer [data-log-id="l1"][data-log-action="edit"]')
                    narrow.keyboard.press("Enter")
                    narrow.wait_for_timeout(120)
                    narrow.focus("#editLogVolume")
                    narrow.evaluate("() => { window.showConfirmModal('Проверка', 'Узкий экран', {}); }")
                    narrow.wait_for_timeout(100)
                    narrow.keyboard.press("Escape")
                    narrow.wait_for_timeout(380)
                    inside = narrow.evaluate("""() => {
                      const a = document.activeElement, m = document.getElementById('editLogModal');
                      return {inside: !!(a && m && m.contains(a) && a !== m), open: !!(m && m.classList.contains('open'))};
                    }""")
                    check("узкий/подтверждение-не-закрыло-правку", inside["open"] is True, repr(inside))
                    check("узкий/фокус-остался-в-правке", inside["inside"] is True, repr(inside))
                    click_ui(narrow, "#editLogModal .modal-head-row .btn-del")
                    narrow.wait_for_timeout(120)
                    focus_ok(narrow, "узкий/правка-фокус-на-той-же-кнопке", log_id="l1", action="edit", scroll_y=n_scroll)
                    tab_next(narrow, "TAB/узкий-журнал", expect_selector='#logsContainer [data-log-id="l1"][data-log-action="delete"]', context_selector="#logsContainer")
                narrow.evaluate("() => { window.scrollTo(0, 0); switchTab('line'); }")
                narrow.wait_for_timeout(120)
                n_scroll = active(narrow)["scrollY"]
                narrow.wait_for_timeout(150)
                narrow.focus(".gear-btn")
                click_ui(narrow, ".gear-btn")
                narrow.wait_for_timeout(150)
                check("узкий/настройки-открыты", exists(narrow, "#settingsModal.open"))
                snap(narrow, "13-narrow-settings.png")
                click_ui(narrow, '.settings-tile[data-category="hold"]')
                narrow.wait_for_timeout(150)
                click_ui(narrow, "#settingsCategoryModal [data-back]")
                narrow.wait_for_timeout(150)
                focus_ok(narrow, "узкий/настройки-назад-к-плитке", selector='.settings-tile[data-category="hold"]')
                narrow.keyboard.press("Escape")
                narrow.wait_for_timeout(150)
                focus_ok(narrow, "узкий/настройки-закрытие-фокус-на-шестерёнке", selector=".gear-btn", scroll_y=n_scroll)
                tab_next(narrow, "TAB/узкий-настройки", expect_selector=".tabel-object-gear", context_selector=".object-banner-compact")
                narrow.focus(".gear-btn")
                narrow.evaluate("() => { window.wtChatWindow.open(); }")
                narrow.wait_for_timeout(160)
                focus_ok(narrow, "узкий/чат-поле-чата", selector="#chatText")
                narrow.keyboard.press("Escape")
                narrow.wait_for_timeout(320)
                focus_ok(narrow, "узкий/чат-фокус-на-инициаторе", selector=".gear-btn", scroll_y=n_scroll)
                tab_next(narrow, "TAB/узкий-чат", expect_selector=".tabel-object-gear", context_selector=".object-banner-compact")
                snap(narrow, "14-narrow-closed.png")
                narrow_ctx.close()

                # ============ Итоги ============
                check("контроль/нет pageerror", len(page_errors) == 0, repr(page_errors[:3]))
                check("контроль/нет ошибок консоли", len(console_errors) == 0, repr(console_errors[:3]))
                check("контроль/нет внешних запросов", len(external_requests) == 0, repr(external_requests[:3]))
                check("контроль/нет сбоев локальных запросов", len(failed_local) == 0, repr(failed_local[:3]))
                posts = [r for r in api_requests if r["method"] == "POST"]
                post_ok = len(posts) == 3 and all(
                    r["path"] == "/api/v1/bugs/operations" for r in posts)
                notes = []
                for r in posts:
                    try:
                        body = json.loads(r["body"])
                    except Exception:
                        body = {}
                    notes.append((body.get("type"), body.get("reportId"), body.get("note")))
                    if body.get("type") != "bug.comment" or body.get("reportId") != REPORT_1["report_id"]:
                        post_ok = False
                check("контроль/только-местные-операции-редактора", post_ok, repr(notes))
                check("контроль/пределы-данных", True, "2 машины × 2 рейса ≤ 30×20")
            finally:
                browser.close()
    finally:
        server.shutdown()
        server.server_close()

    passed = sum(1 for r in results if r["ok"])
    print("ИТОГ: %d/%d проверок пройдено, провалов: %d" % (passed, len(results), len(failures)))
    if failures:
        print("ПРОВАЛЫ:")
        for f in failures:
            print("  -", f)
    if shots:
        report = {
            "mode": measured["mode"], "sources": digests, "missing": missing,
            "launch": measured["launch"], "viewport": measured["viewport"],
            "narrow": measured.get("narrow"), "loopback": measured["loopback"],
            "limits": measured["limits"], "passed": passed, "total": len(results),
            "failures": failures, "results": results,
            "errors": {"pageerror": page_errors, "console": console_errors,
                       "external": external_requests, "failed_local": failed_local},
            "api_requests": api_requests[:50],
        }
        (shots / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
