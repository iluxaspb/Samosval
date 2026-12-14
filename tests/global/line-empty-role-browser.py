#!/usr/bin/env python3
"""Chromium-регрессия аудита 106, пункт 26: понятный экран «Линии» без смены.

Требование плана (этап 6, п.26): вкладка «Линия» без смены объясняет словами,
что смены нет и кто её открывает, и показывает только те действия, на которые
есть право. Если табель разрешён — видимый и работающий путь в действующий
табель через штатную навигацию. Матрица ролей сверяется с DEFAULT_PERMISSIONS.

Почему браузер: видимость блока, текст подсказки и реальное открытие табеля
живут только в настоящем DOM. Юнит-проверка матрицы прав — отдельный файл
working-test/source/core/line-empty-role.test.mjs.

Что доказывается:
  S1  шесть штатных ролей (пять записей DEFAULT_PERMISSIONS + админ) без смены:
      видимый блок, подсказка, кнопки старта/табеля/заявки ровно по правам;
      нигде нет «Нажмите кнопку ниже» без кнопки старта;
  S2  роль без права старта, но с табелем (настройка вкладок роли): старта нет,
      «Открыть табель» есть и табель реально открывается; «Создать заявку»
      открытием табеля не считается. На снимке проверяется ВИДИМЫЙ текст
      объяснения и обеих кнопок, их размеры и то, что они целиком в экране,
      а не только вычисленный display;
  S3  роль без старта и без табеля: ни одной кнопки, объяснение «прораб или
      мастер», ничего не обещано;
  S4  право старта работает как прежде: кнопка видна, окно старта открывается;
  S5  смена роли без renderAll (путь профиля из кеша, core/04:455): подсказка и
      действия обновляются сразу, устаревшей кнопки не остаётся;
  S6  права ещё не загружены (permissionsLoaded=false): нейтральное «Проверяю
      права доступа…», без кнопок и без ложного «нет доступа»;
  S7  активная смена: блок скрыт, карточки на месте, баннер «Режим просмотра»
      не показывается одновременно с блоком;
  S8  вкладка «Линия» недоступна роли: блок не показывается, навигация без неё;
  S9  отказ табеля читаемый: при view=false показывается «Нет доступа к табелю»
      (штатный отказ entry.mjs:20, логика не менялась);
  S10 возврат из табеля: нижняя панель возвращает «Линию» и блок снова на месте;
  S11 ширины 393×852 и 320: нет горизонтальной прокрутки, подсказка на месте;
  S12 ноль pageerror, ноль ошибок консоли, ноль внешних запросов; предел
      30 машин × 20 рейсов не превышен (фикстура 2 машины × 1 рейс).

Данные вымышленные. Сеть: только локальный http-стенд, всё остальное
обрывается маршрутом. Источник данных табеля подменён локально (mock host) —
это единственная подмена: сам openTabelV2, entry.mjs и монтирование табеля
настоящие.

Режимы:
  * --source (по умолчанию) — модуль core собран из актуальных исходников,
    anim-speeds подставлен из исходника, разметка блока взята из
    working-test/source/shell.html; файлы не пишутся, подмена живёт в памяти
    http-ответа;
  * --built — собранная страница как есть (на коммите пункта ожидаемо красный:
    в сборке ещё старая разметка и старое условие).

Снимки. Каждый прогон пишет в свой каталог:
  $WORKING_TEST_SHOTS (по умолчанию /tmp/opencode/shots) / <режим> / <запуск>.
Раньше все режимы писали один путь, и прогон --built затирал зелёные снимки
--source (найдено главным: S2-lopater-tabel.png стал пустой Линией). Поэтому
каталог зависит и от режима (source/built), и от запуска (время + pid), а
существующий каталог не переиспользуется: повтор не перезаписывает прежние
снимки. Снимки сохраняются с SHA-256 в measurements и печатаются в конце.

Песочница Chromium включается явно и всегда (chromium_sandbox=True): тест
рассчитан на штатный раннер и локальный стенд с разрешённой песочницей.
Отключать её нельзя — на этом стенде так проверять нечего.

Запуск (локально — видимое окно на :99, в CI — headless):
  DISPLAY=:99 python3 tests/global/line-empty-role-browser.py --source
  env -u DISPLAY CI=true GITHUB_ACTIONS=true python3 tests/global/line-empty-role-browser.py --source
  WORKING_TEST_SHOTS=/tmp/opencode/modernization-30x20/p26/evidence \
    python3 tests/global/line-empty-role-browser.py --source
Код возврата: 0 — все сценарии совпали, 1 — есть провалы.
"""
import argparse
import hashlib
import http.server
import json
import os
import re
import threading
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "working-test"
SOURCE = APP / "source"
PAGE_PATH = "/index-working-test.html"
ANIM_MODULE = "features/anim-speeds.js"


def shots_root():
    """Корень снимков: WORKING_TEST_SHOTS или /tmp/opencode/shots (как в п.25)."""
    return Path(os.environ.get("WORKING_TEST_SHOTS", "/tmp/opencode/shots"))


def run_shots_dir(mode):
    """Свой каталог на КАЖДЫЙ запуск: <корень>/<режим>/<время>-p<pid>[-N].

    Каталог создаётся с exist_ok=False: если имя занято (тот же pid и секунда
    при повторе), берётся следующее. Поэтому повторный прогон не перезаписывает
    прежние снимки, даже если режим совпал.
    """
    base = shots_root() / mode
    base.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%dT%H%M%S")
    for attempt in range(100):
        name = "%s-p%d" % (stamp, os.getpid()) + ("" if attempt == 0 else "-%d" % (attempt + 1))
        path = base / name
        try:
            path.mkdir(parents=False, exist_ok=False)
            return path
        except FileExistsError:
            continue
    raise SystemExit("не удалось создать уникальный каталог снимков в " + str(base))

# Лимит плана: не больше 30 машин и 20 рейсов на машину. Здесь фикстура меньше
# предела: на экран без смены карточки не влияют, нужен только контроль.
TRUCKS = 2
TRIPS = 1

SETUP = """(() => {
  // Никакого hasPermission=()=>true: роли берутся из DEFAULT_PERMISSIONS и
  // проверяются настоящими hasPermission/hasTabAccess.
  document.getElementById('authOverlay').style.display = 'none';
  document.querySelectorAll('.container').forEach(x => { x.style.display = 'block'; });
  document.querySelector('nav').style.display = 'flex';
  document.getElementById('mainHeader').style.display = '';
  currentUserStatus = 'active';
  currentUid = 'u_role';
  permissionsLoaded = true;
  settings.cycleMinutes = 15;
  settings.holdArrive = 0.5; settings.holdLoad = 0.5; settings.holdTtn = 0.5;
  settings.holdNoReturn = 0.5; settings.holdVib = 0;
  offlinePendingForTruck = () => false;
  // Справочник объектов нужен живому openTabelV2 (иначе он ждёт сеть).
  state.objects = [{ id: 'site-a', name: 'Объект А', startDate: '2026-12-14' }];
  document.body.setAttribute('data-perms-ready', '1');
  window.__p26errors = [];
  window.__p26showError = showError;
  showError = m => { window.__p26errors.push(String(m)); };
  return true;
})()"""

HELPER = """(() => {
  const q = id => document.getElementById(id);
  const vis = el => !!el && el.isConnected && getComputedStyle(el).display !== 'none'
    && el.getClientRects().length > 0;

  function showLine() {
    document.querySelectorAll('.tab-content').forEach(x => {
      x.classList.remove('active'); x.style.display = 'none';
    });
    const tab = q('tab-line');
    tab.classList.add('active'); tab.style.display = 'block';
    document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
    const nav = q('nav-line'); if (nav) nav.classList.add('active');
    const lobby = q('lobbyScreen'); if (lobby) lobby.hidden = true;
  }

  function read() {
    const rect = id => {
      const el = q(id);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width),
               h: Math.round(r.height), vis: vis(el),
               label: (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim() };
    };
    const blockEl = q('startShiftContainer');
    return {
      block: vis(blockEl),
      // Видимый текст блока и геометрия кнопок: снимок обязан показывать
      // подсказку и обе разрешённые кнопки, а не только display в разметке.
      blockText: blockEl ? (blockEl.innerText || '').replace(/\\s+/g, ' ').trim() : null,
      rects: {
        start: rect('startShiftBtn'),
        tabel: rect('lineOpenTabelBtn'),
        request: rect('tabelCreateRequestBtn')
      },
      start: vis(q('startShiftBtn')),
      tabel: vis(q('lineOpenTabelBtn')),
      request: vis(q('tabelCreateRequestBtn')),
      title: q('startShiftTitle') ? q('startShiftTitle').textContent : null,
      note: q('startShiftNote') ? q('startShiftNote').textContent : null,
      navTabel: vis(q('nav-tabel-v2')),
      navLine: vis(q('nav-line')),
      canStart: hasPermission('start_shift'),
      canTabel: hasTabAccess('timesheet'),
      lineAccess: hasTabAccess('line'),
      activeShift: vis(q('activeShiftContainer')),
      banner: vis(q('viewOnlyBanner')),
      lineActive: q('tab-line').classList.contains('active'),
      kind: window.__p26kind || null
    };
  }

  function sync() { window.__p26kind = window.__wtSyncLineEmptyState?.(); }

  function role(name, opts) {
    opts = opts || {};
    permissionsLoaded = true;
    permissionsConfig = JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS));
    if (opts.tabs) {
      const prev = permissionsConfig[name] || { actions: opts.actions || [] };
      permissionsConfig[name] = { tabs: opts.tabs.slice(), actions: opts.actions || prev.actions };
    }
    currentUserRole = name; currentUserStatus = 'active';
    state.shift = null; state.trucks = []; state.logs = []; state.truckStatus = {};
    showLine();
    updateNavUI(); applyRoleUI(); renderAll(); window.renderLine(); sync();
    return read();
  }

  // Точная копия пути профиля из кеша (core/04-subscriptions.js:455):
  // роль меняется, renderAll НЕ вызывается.
  function roleOnly(name, opts) {
    opts = opts || {};
    permissionsLoaded = true;
    permissionsConfig = JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS));
    if (opts.tabs) {
      const prev = permissionsConfig[name] || { actions: opts.actions || [] };
      permissionsConfig[name] = { tabs: opts.tabs.slice(), actions: opts.actions || prev.actions };
    }
    currentUserRole = name; currentUserStatus = 'active';
    state.shift = null;
    updateNavUI(); applyRoleUI(); sync();
    return read();
  }

  function loading() {
    permissionsLoaded = false; permissionsConfig = {}; currentUserRole = 'viewer';
    state.shift = null;
    updateNavUI(); applyRoleUI(); sync();
    return read();
  }

  function shiftOn(role) {
    currentUserRole = role; currentUserStatus = 'active'; permissionsLoaded = true;
    permissionsConfig = JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS));
    state.shift = { id: 's1', objectId: 'o1', objectName: 'Объект', startDate: '14.12.2026' };
    state.trucks = [
      { id: 't1', brand: 'Мерседес', number: 'к100хм199', defaultVol: 12, isGAI: false },
      { id: 't2', brand: 'Камаз', number: 'м112ор178', defaultVol: 15, isGAI: false }
    ];
    state.logs = [{ id: 'l1', truckId: 't1', volume: 12, timestamp: Date.now(), shiftId: 's1' }];
    state.truckStatus = { t1: { onLine: true, shiftId: 's1' }, t2: { onLine: true, shiftId: 's1' } };
    showLine();
    updateNavUI(); applyRoleUI(); renderAll(); window.renderLine(); sync();
    return read();
  }

  // Единственная подмена — источник данных табеля. Сам openTabelV2, entry.mjs
  // и монтирование настоящие.
  function host(view) {
    return {
      session: () => ({
        projectId: 'qa-proj', workspaceId: 'qa-ws', uid: currentUid, name: 'QA',
        role: currentUserRole, active: true, view: view !== false,
        edit: false, objectId: null, provider: 'ubuntu', runtimeId: 1,
        // Штатный формат области хранения NAS: [провайдер, база, пространство, uid].
        providerScope: JSON.stringify(['ubuntu', 'https://samosval-test.iluxa.pro', 'qa-ws', currentUid])
      }),
      objects: [{ id: 'site-a', name: 'Объект А', startDate: '2026-12-14' }],
      shift: null,
      snapshot: () => ({ shift: null, trucks: [], statuses: {}, logs: [], audit: [], archive: [] }),
      workspace: { collection: () => ({ get: async () => ({ docs: [] }) }) },
      readCatalog: async () => ({ equipment: [], people: [] }),
      users: async () => [],
      registerPresenceLeave: () => () => {},
      createObject: async name => ({ id: 'site-new', name })
    };
  }

  function stubHost(view) { nasTabelHost = () => host(view); }

  function tabel() {
    const app = document.querySelector('.tn-app');
    return {
      open: !!app && app.getClientRects().length > 0,
      lineActive: q('tab-line').classList.contains('active'),
      navTabelActive: q('nav-tabel-v2').classList.contains('active'),
      requestDialog: !!document.querySelector('dialog[open]'),
      errors: window.__p26errors.slice()
    };
  }

  window.__p26 = { role, roleOnly, loading, shiftOn, stubHost, read, tabel, sync, showLine };
  return true;
})()"""


def build_id():
    return json.loads((APP / "build-manifest.json").read_text())["version"]


def extract_element(html, marker):
    """Подстрока элемента, начинающегося с marker, до парного </div>."""
    start = html.find(marker)
    if start < 0:
        return None
    depth, i = 0, start
    while i < len(html):
        if html.startswith("<div", i):
            depth += 1
            i += 4
        elif html.startswith("</div>", i):
            depth -= 1
            i += 6
            if depth == 0:
                return html[start:i]
        else:
            i += 1
    return None


def source_page():
    """index-working-test.html с актуальными исходниками затронутых модулей.

    Сборка не выполняется, файлы не пишутся: подмена живёт в памяти ответа.
    Подставляются ровно три вещи: разметка блока «Смена еще не начата»
    (shell.html), модуль core целиком из исходников (правка в
    core/04-subscriptions.js) и модуль anim-speeds (живой рендер экрана).
    """
    html = (ROOT / "index-working-test.html").read_text()
    bid = build_id()
    spec = json.loads((APP / "modules.json").read_text())

    core_tag = re.search(
        r'<script[^>]*src="\./working-test/build/[0-9a-f]+/core\.js"[^>]*></script>', html)
    if not core_tag:
        raise SystemExit("в index-working-test.html не найден тег модуля core")
    core_module = next((m for m in spec["modules"] if m["name"] == "core"), None)
    if not core_module or "sources" not in core_module:
        raise SystemExit("в modules.json модуль core собран не из sources")
    core_body = "".join((SOURCE / p).read_text() for p in core_module["sources"])
    if "</script" in core_body:
        raise SystemExit("в исходниках core есть '</script' — inline-подмена невозможна")

    anim_tag = re.search(
        r'<script[^>]*src="\./working-test/build/[0-9a-f]+/anim-speeds\.js"[^>]*></script>', html)
    if not anim_tag:
        raise SystemExit("в index-working-test.html не найден тег модуля anim-speeds")
    anim_body = (SOURCE / ANIM_MODULE).read_text()
    if "</script" in anim_body:
        raise SystemExit("в features/anim-speeds.js есть '</script' — inline-подмена невозможна")

    marker = '<div id="startShiftContainer"'
    new_block = extract_element((SOURCE / "shell.html").read_text(), marker)
    if not new_block:
        raise SystemExit("в working-test/source/shell.html нет блока startShiftContainer")
    old_block = extract_element(html, marker)
    if not old_block:
        raise SystemExit("в index-working-test.html нет блока startShiftContainer")
    html = html.replace(old_block, new_block)

    stale = []
    built_core = APP / "build" / bid / "core.js"
    if built_core.exists():
        built = built_core.read_text()
        stale = [p for p in core_module["sources"] if (SOURCE / p).read_text() not in built]
    print("РЕЖИМ: --source, сборка", bid, "(core из исходников, anim-speeds inline, разметка из shell.html)")
    print("  отличаются от сборки:", ", ".join(stale) if stale else "нет")
    return (html.replace(core_tag.group(0), "<script>\n" + core_body + "\n</script>")
                .replace(anim_tag.group(0), "<script>\n" + anim_body + "\n</script>"))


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
                        help="исходники затронутых модулей и разметки (режим по умолчанию)")
    parser.add_argument("--built", action="store_true",
                        help="собранная страница как есть (на коммите пункта ожидаемо красный)")
    parser.add_argument("--headed", action="store_true", help="показать окно браузера")
    parser.add_argument("--headless", action="store_true", help="без окна")
    parser.add_argument("--chromium", default=None, help="путь к исполняемому файлу Chromium")
    parser.add_argument("--json", default=None, help="куда сохранить измерения (JSON)")
    args = parser.parse_args()
    if args.source and args.built:
        raise SystemExit("--source и --built взаимоисключающие")

    # Песочница Chromium включена явно и всегда: стенд рассчитан на неё, и
    # «проверить без песочницы» здесь не является допустимым режимом.
    sandbox = True
    ci = (os.environ.get("CI", "").lower() in ("1", "true")
          or os.environ.get("GITHUB_ACTIONS", "").lower() in ("1", "true"))
    headless = True if ci else False
    if args.headed:
        headless = False
    if args.headless:
        headless = True
    if not headless and not os.environ.get("DISPLAY"):
        raise SystemExit("видимый браузер требует DISPLAY=:99 (или запустите с --headless)")
    mode = "built" if args.built else "source"
    SHOTS = run_shots_dir(mode)
    print("ОКНО:", "headless" if headless else "видимое на DISPLAY=" + os.environ["DISPLAY"])
    print("РЕЖИМ:", mode, "| песочница Chromium: включена")
    print("СНИМКИ:", SHOTS)

    use_source = not args.built
    page_override = source_page() if use_source else None
    if args.built:
        print("СБОРКА:", build_id(), "(собранная страница как есть)")
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(page_override))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = "http://127.0.0.1:%d" % server.server_port

    failures = []
    results = {}
    shots_sha = {}
    external = []
    errors = []
    console_errors = []
    failed_requests = []

    def check(name, ok, message):
        if not ok:
            failures.append(name + ": " + message)

    def shot(name, full_page=False):
        path = SHOTS / name
        page.screenshot(path=str(path), full_page=full_page)
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        shots_sha[str(path)] = digest
        return path, digest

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
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.on("console",
                        lambda m: console_errors.append(m.text) if m.type == "error" else None)
                page.on("requestfailed",
                        lambda r: failed_requests.append("%s %s" % (r.url, r.failure)))
                page.goto(base_url + PAGE_PATH, wait_until="domcontentloaded")
                page.wait_for_timeout(2500)
                page.evaluate(SETUP)
                page.evaluate(HELPER)
                external_boot = list(external)
                del external[:]

                # ===== S1: шесть штатных ролей без смены =====
                expected = {
                    # роль: (старт, табель, заявка)
                    "senior_foreman": (True, True, True),
                    "foreman": (True, True, True),
                    "master": (True, False, False),
                    "lopater": (False, False, False),
                    "viewer": (False, False, False),
                    "admin": (True, True, True),
                }
                s1 = {}
                for role, exp in expected.items():
                    r = page.evaluate("r => window.__p26.role(r)", role)
                    s1[role] = r
                    check("S1 " + role, r["block"] is True,
                          "блок без смены не виден: %r" % r)
                    check("S1 " + role, (r["start"], r["tabel"], r["request"]) == exp,
                          "кнопки %r вместо %r (права: старт=%r табель=%r)"
                          % ((r["start"], r["tabel"], r["request"]), exp,
                             r["canStart"], r["canTabel"]))
                    check("S1 " + role, r["start"] == r["canStart"],
                          "кнопка старта не совпала с hasPermission('start_shift')")
                    check("S1 " + role, r["tabel"] == r["canTabel"],
                          "кнопка табеля не совпала с hasTabAccess('timesheet')")
                    check("S1 " + role, "нажмите кнопку ниже" not in (r["note"] or "").lower(),
                          "осталась подсказка про отсутствующую кнопку: %r" % r["note"])
                    if not r["canStart"]:
                        check("S1 " + role, "прораб" in (r["note"] or ""),
                              "не сказано, кто открывает смену: %r" % r["note"])
                    check("S1 " + role, r["activeShift"] is False,
                          "при отсутствии смены показан блок активной смены")
                    shot("S1-%s.png" % role)
                results["S1"] = s1

                # ===== S2: табель без права старта (настройка вкладок роли) =====
                s2 = page.evaluate("""() => window.__p26.role('lopater',
                    {tabs:['line','report','chat','timesheet']})""")
                results["S2"] = s2
                check("S2", s2["start"] is False, "у лопатера появилась кнопка старта")
                check("S2", s2["tabel"] is True, "нет пути в разрешённый табель")
                check("S2", s2["request"] is True, "нет штатной кнопки заявки при праве табеля")
                check("S2", s2["navTabel"] is True, "вкладка «Табель» не видна при праве")
                # Снимок обязан показывать сам текст и ОБЕ кнопки, а не только
                # вычисленный display: проверяем видимый текст блока, подписи
                # кнопок, их размеры и то, что они целиком внутри экрана 393×852.
                text2 = s2.get("blockText") or ""
                check("S2", "Смену открывает прораб или мастер" in text2,
                      "на экране нет объяснения, кто открывает смену: %r" % text2)
                check("S2", "Открыть табель" in text2,
                      "на экране нет подписи «Открыть табель»: %r" % text2)
                check("S2", "Создать заявку" in text2,
                      "на экране нет подписи «Создать заявку»: %r" % text2)
                check("S2", "Начать смену" not in text2,
                      "на экране осталась кнопка старта без права: %r" % text2)
                rects2 = s2.get("rects") or {}
                for key, label in (("tabel", "Открыть табель"), ("request", "Создать заявку")):
                    r = rects2.get(key)
                    check("S2", bool(r) and r["vis"], "кнопка «%s» не видна" % label)
                    if r:
                        check("S2", r["w"] >= 44 and r["h"] >= 44,
                              "кнопка «%s» меньше 44×44: %r" % (label, r))
                        check("S2", r["x"] >= 0 and r["y"] >= 0
                              and r["x"] + r["w"] <= 393 and r["y"] + r["h"] <= 852,
                              "кнопка «%s» выходит за экран 393×852: %r" % (label, r))
                        check("S2", label in (r["label"] or ""),
                              "подпись кнопки не та: %r" % (r["label"],))
                start2 = rects2.get("start")
                check("S2", not start2 or not start2["vis"],
                      "кнопка старта видна без права: %r" % (start2,))
                path2, sha2 = shot("S2-lopater-tabel.png")
                results["S2.shot"] = {"path": str(path2), "sha256": sha2,
                                      "bytes": path2.stat().st_size}
                check("S2", path2.stat().st_size > 10000,
                      "снимок подозрительно мал (пустой экран?): %d байт"
                      % path2.stat().st_size)

                # реальное открытие табеля штатной кнопкой
                page.evaluate("() => window.__p26.stubHost(true)")
                clicked = page.evaluate("""() => {
                    const b = document.getElementById('lineOpenTabelBtn');
                    if (!b) return false;
                    b.click();
                    return true;
                }""")
                check("S2", clicked is True, "нет штатной кнопки «Открыть табель»")
                if clicked:
                    page.wait_for_function("() => !!document.querySelector('.tn-app')", timeout=15000)
                    page.wait_for_timeout(600)
                    t2 = page.evaluate("() => window.__p26.tabel()")
                    results["S2.open"] = t2
                    check("S2", t2["open"] is True, "табель не открылся по кнопке")
                    check("S2", t2["lineActive"] is False, "вкладка «Линия» осталась активной под табелем")
                    check("S2", t2["navTabelActive"] is True, "«Табель» не подсвечен в панели")
                    check("S2", t2["requestDialog"] is False,
                          "вместо табеля открылась форма заявки")
                    shot("S2-tabel-open.png")

                # ===== S10: возврат из табеля =====
                page.evaluate("() => document.getElementById('nav-line').click()")
                page.wait_for_timeout(700)
                t10 = page.evaluate("() => window.__p26.tabel()")
                back = page.evaluate("() => window.__p26.read()")
                results["S10"] = {"tabel": t10, "back": back}
                check("S10", t10["open"] is False, "табель не закрылся по нижней панели")
                check("S10", back["lineActive"] is True, "«Линия» не вернулась после табеля")
                check("S10", back["block"] is True, "блок без смены не вернулся")
                check("S10", back["tabel"] is True, "пропал путь в табель после возврата")
                shot("S10-back.png")

                # ===== S3: без старта и без табеля =====
                s3 = page.evaluate("() => window.__p26.role('viewer')")
                results["S3"] = s3
                check("S3", s3["block"] is True, "блок не виден — снова пустой экран")
                check("S3", not (s3["start"] or s3["tabel"] or s3["request"]),
                      "есть мёртвые кнопки: %r" % s3)
                check("S3", s3["navTabel"] is False, "вкладка табеля видна без права")
                check("S3", "прораб" in (s3["note"] or "") and "мастер" in (s3["note"] or ""),
                      "не объяснено, кто открывает смену: %r" % s3["note"])
                check("S3", s3["title"] == "Смена еще не начата",
                      "заголовок не про отсутствие смены: %r" % s3["title"])
                shot("S3-viewer.png")

                # ===== S4: право старта работает как прежде =====
                s4 = page.evaluate("() => window.__p26.role('foreman')")
                results["S4"] = s4
                check("S4", s4["start"] is True, "у прораба нет кнопки старта")
                modal = page.evaluate("""() => {
                    document.getElementById('startShiftBtn').click();
                    const m = document.getElementById('startShiftModal');
                    const open = !!m && m.classList.contains('open');
                    if (m) m.classList.remove('open');
                    return open;
                }""")
                check("S4", modal is True, "окно старта смены не открылось по кнопке")

                # ===== S5: смена роли без renderAll (путь fromCache) =====
                page.evaluate("() => window.__p26.role('foreman')")
                s5a = page.evaluate("() => window.__p26.roleOnly('viewer')")
                s5b = page.evaluate("() => window.__p26.roleOnly('foreman')")
                results["S5"] = {"toViewer": s5a, "toForeman": s5b}
                check("S5", s5a["start"] is False and s5a["tabel"] is False,
                      "после смены роли остались действия прежней роли: %r" % s5a)
                check("S5", "нажмите кнопку ниже" not in (s5a["note"] or "").lower(),
                      "после смены роли осталась старая подсказка: %r" % s5a["note"])
                check("S5", s5a["title"] == "Смена еще не начата",
                      "после смены роли заголовок не обновился: %r" % s5a["title"])
                check("S5", s5b["start"] is True, "возврат права старта не показал кнопку")

                # ===== S6: права ещё не загружены =====
                s6 = page.evaluate("() => window.__p26.loading()")
                results["S6"] = s6
                check("S6", s6["block"] is True, "пока права грузятся, экран пуст")
                check("S6", not (s6["start"] or s6["tabel"] or s6["request"]),
                      "пока права грузятся, показаны кнопки: %r" % s6)
                check("S6", "Проверяю права" in (s6["title"] or ""),
                      "нет нейтрального ожидания: %r" % s6["title"])
                check("S6", "нет доступа" not in (s6["note"] or "").lower(),
                      "ложное «нет доступа» до загрузки прав: %r" % s6["note"])
                shot("S6-loading.png")

                # ===== S7: активная смена =====
                s7 = page.evaluate("() => window.__p26.shiftOn('viewer')")
                results["S7"] = s7
                check("S7", s7["block"] is False, "блок без смены виден при активной смене")
                check("S7", s7["activeShift"] is True, "нет блока активной смены")
                check("S7", not (s7["block"] and s7["banner"]),
                      "два объяснения одновременно: блок и баннер")
                cards = page.evaluate("() => document.querySelectorAll('.truck-card').length")
                results["S7.cards"] = cards
                check("S7", cards == TRUCKS, "карточек %d вместо %d" % (cards, TRUCKS))

                # ===== S8: вкладка «Линия» недоступна роли =====
                s8 = page.evaluate("""() => window.__p26.role('viewer',
                    {tabs:['report','chat'], actions:['view_card_stats']})""")
                results["S8"] = s8
                check("S8", s8["lineAccess"] is False, "линия осталась доступной роли")
                check("S8", s8["navLine"] is False, "вкладка «Линия» видна без права")
                check("S8", s8["block"] is False, "экран смены показан роли без линии")

                # ===== S9: отказ табеля читаемый (entry.mjs:20, логика не менялась) =====
                page.evaluate("() => window.__p26.role('foreman')")
                page.evaluate("() => window.__p26.stubHost(false)")
                denial = page.evaluate("() => openTabelV2(false).then(() => window.__p26errors.slice())")
                results["S9"] = denial
                check("S9", any("доступ" in m.lower() for m in denial),
                      "отказ табеля без понятного сообщения: %r" % denial)

                # ===== S11: ширины 393 и 320 =====
                page.evaluate("() => window.__p26.role('foreman')")
                widths = {}
                for w, h in ((393, 852), (320, 740)):
                    page.set_viewport_size({"width": w, "height": h})
                    page.wait_for_timeout(150)
                    widths[w] = page.evaluate("""() => ({
                        overflow: document.documentElement.scrollWidth > window.innerWidth,
                        block: window.__p26.read().block,
                        start: window.__p26.read().start,
                        noteVisible: (() => { const n = document.getElementById('startShiftNote');
                            return !!n && n.getClientRects().length > 0; })()
                    })""")
                    shot("S11-%d.png" % w, full_page=True)
                results["S11"] = widths
                for w, r in widths.items():
                    check("S11 %d" % w, r["overflow"] is False, "горизонтальная прокрутка на %d px" % w)
                    check("S11 %d" % w, r["block"] is True, "блок не виден на %d px" % w)
                    check("S11 %d" % w, r["noteVisible"] is True, "подсказка не видна на %d px" % w)

                # ===== S12: чистота прогона =====
                results["external_boot"] = external_boot
                results["external_run"] = list(external)
                results["pageerrors"] = errors
                results["console_errors"] = console_errors
                results["failed_requests"] = failed_requests
                check("S12", not external_boot and not external,
                      "внешние запросы: %r %r" % (external_boot[:3], external[:3]))
                check("S12", not errors, "pageerror: %r" % errors[:3])
                check("S12", not console_errors, "ошибки консоли: %r" % console_errors[:3])
            finally:
                browser.close()
    finally:
        server.shutdown()

    results["shots"] = shots_sha
    print(json.dumps({k: v for k, v in results.items() if k not in ("S1", "shots")},
                     ensure_ascii=False, indent=2)[:6000])
    print("СНИМКИ:", SHOTS)
    for path, digest in shots_sha.items():
        print("  %s  %s" % (digest, path))
    if failures:
        print("\nПРОВАЛЫ (%d):" % len(failures))
        for f in failures:
            print(" -", f)
        return 1
    print("\nPASS: экран без смены объясняет и не обещает; табель открывается по праву; "
          "матрица ролей совпала; смена роли без renderAll не оставляет старых кнопок")
    if args.json:
        Path(args.json).write_text(json.dumps(results, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
