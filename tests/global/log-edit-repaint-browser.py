#!/usr/bin/env python3
"""Chromium-регрессия аудита 106, пункт 17: UI обновляется по результату операции.

Требование плана: `features/fix-log-delete.js` — обновлять UI по результату
удаления/правки рейса. Успех — ровно один проход обновления; отмена окна
«Войти в смену?», отказ и ошибка — ноль; через 100/400/600 мс после операции
никаких дополнительных перерисовок. Раньше файл безусловно ставил
`setTimeout(forceRenderAll, 100)` и `setTimeout(forceRenderAll, 400)` после
любого `saveLogEdit`, а `renderReport` — ещё и `setTimeout(refreshOverlayIfOpen,
30)`: получалось три лишних полных перерисовки после каждого сохранения и
ложное обновление 📄 Листа после отмены.

Что измеряется на живой странице (Chromium 393×852):
  B0 — подготовка: страница открыта, обработчики на месте, обёртка
       `direction-ui` над `saveLogEdit` сохранена, overlay 📄 Лист открыт;
  B1 — отмена удаления в окне входа: 0 перерисовок, 0 обновлений overlay,
       нет тоста, через 700 мс по-прежнему 0;
  B2 — настоящее удаление после «Войти»: ровно один проход (report/line/
       header/analytics по 1), overlay ровно 1, тост один, через 700 мс
       счётчики не выросли;
  B3 — настоящая правка: один `renderReport`, overlay 1, окно закрыто,
       тост «✅ Рейс обновлен», через 700 мс без прироста;
  B4 — отказ сервера 409 при правке: 0 перерисовок и 0 overlay, ошибка
       показана, черновик цел, через 700 мс 0;
  B5 — отказ сервера 409 при удалении: 0 перерисовок, рейс на месте, ошибка;
  B6 — 0 `pageerror`, 0 ошибок консоли, 0 внешних запросов.

Сборка НЕ выполняется и файлы не пишутся: `core` собирается из `modules.json`
в порядке исходников, `fix-log-delete.js` берётся из исходника, и подмена
живёт только в ответе локального http-сервера (pattern пункта 16).

Режимы:
  * по умолчанию — текущие исходники;
  * `--from DIR` — `core/*` и `features/fix-log-delete.js` из каталога DIR
    (копии BASE через `git show`), чтобы получить RED на неизменённом коде.

Окно: локально видимое на `DISPLAY=:99` (правило сервера), в CI headless.
Песочница Chromium включена везде, кроме локального стенда
(`PLAYWRIGHT_CHROMIUM_SANDBOX=0`).

Запуск:
  DISPLAY=:99 PLAYWRIGHT_CHROMIUM_SANDBOX=0 python3 tests/global/log-edit-repaint-browser.py
Код возврата: 0 — все сценарии совпали, 1 — есть провалы.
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
SETTLE_MS = 700          # проверка «через 100/400/600 мс ничего не дорисовалось»
COUNTERS = ("report", "line", "header", "analytics", "overlay")

SETUP = """() => {
  hasPermission = () => true; hasTabAccess = () => true; permissionsLoaded = true;
  currentUserRole = 'admin'; currentUserStatus = 'active'; currentUid = 'debug_admin';
  document.body.setAttribute('data-perms-ready', '1');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';

  // Чужая смена: правило входа настоящее, транспорт — счётчик в памяти.
  const store = WorkingTestShiftContexts.createShiftContextStore({
    uid: 'debug_admin', workspaceId: 'main_workspace'
  });
  store.replaceVisibleShifts([{
    shiftId: 'shift_foreign', objectId: 'o1', objectName: 'Чужая смена',
    workDate: '2026-12-13', shiftType: 'day', state: 'active',
    ownerUid: 'master_owner', ownerName: 'Мастер', joinState: 'bypass',
    isMember: false, shiftRevision: 4
  }]);
  const generation = store.beginRequest({ shiftId: 'shift_foreign', requestKind: 'snapshot' });
  store.applySnapshot({
    generation,
    snapshot: {
      shiftId: 'shift_foreign', workspaceId: 'main_workspace',
      shift: { shiftId: 'shift_foreign', state: 'active', objectId: 'o1',
               objectName: 'Чужая смена', ownerUid: 'master_owner' },
      revisions: { shift: 4 }, members: [{ uid: 'master_owner', revision: 2 }]
    }
  });
  window.__joinCalls = [];
  window.nasV2Shifts = () => ({ store, transport: {
    addMember(input) {
      window.__joinCalls.push({ uid: input && input.uid, shiftId: input && input.shiftId });
      return Promise.resolve({ ok: true, result: {}, operationId: input.operationId });
    },
    removeMember() { return Promise.resolve({ ok: true }); },
    presenceHeartbeat() { return Promise.resolve({ ok: true }); },
    readShiftMemberRights() { return Promise.resolve({ ok: false }); }
  }});

  state.shift = { id: 'shift_foreign', objectId: 'o1', objectName: 'Чужая смена', startDate: '2026-12-13' };
  state.objects = [{ id: 'o1', name: 'Чужая смена' }];
  state.logs = [{
    id: 'log_1', truckId: 't1', truckName: 'Самосвал 1', volume: 10,
    timeStr: '10:00', timestamp: 1765616400000, comment: '',
    shiftId: 'shift_foreign', createdBy: 'debug_admin'
  }, {
    id: 'log_2', truckId: 't1', truckName: 'Самосвал 1', volume: 5,
    timeStr: '09:00', timestamp: 1765612800000, comment: '',
    shiftId: 'shift_foreign', createdBy: 'debug_admin'
  }];
  state.truckStatus = {};
  state.restoredShifts = [];

  window.__submitCalls = [];
  window.__submitMode = { kind: 'ok' };
  nasRuntimeClient = {
    scope: 'test_scope', uid: 'debug_admin',
    submitReport(operation, options) {
      window.__submitCalls.push({ operation: JSON.parse(JSON.stringify(operation)) });
      const mode = window.__submitMode;
      if (mode.kind === 'ok') return Promise.resolve({ ok: true, result: {} });
      const error = new Error(mode.message || 'Ошибка сервера');
      error.status = mode.status || 0;
      return Promise.reject(error);
    },
    readLine() { return Promise.resolve({}); }
  };
  nasRefreshLine = async () => {};
  refreshNasGames = async () => {};
  refreshNasAuxiliary = async () => {};
  queueLineMaterialsSync = () => {};

  // Счётчики настоящих вызовов. Считаются все проходы, которые делает
  // fix-log-delete: renderReport (он же рисует журнал), renderLine,
  // renderHeaderStats, renderAnalytics и перестройка 📄 Листа.
  window.__counts = { report: 0, line: 0, header: 0, analytics: 0, overlay: 0 };
  const wrap = (name, key) => {
    const original = window[name];
    if (typeof original !== 'function') return;
    window[name] = function () {
      window.__counts[key] += 1;
      return original.apply(this, arguments);
    };
  };
  wrap('renderReport', 'report');
  wrap('renderLine', 'line');
  wrap('renderHeaderStats', 'header');
  wrap('renderAnalytics', 'analytics');

  // Открытый overlay 📄 Лист: без него ветка обновления overlay не работает.
  // Элемента в текущей оболочке нет, поэтому он создаётся здесь как в живом
  // предпросмотре листа.
  let overlayEl = document.getElementById('report-viewer-overlay');
  if (!overlayEl) {
    overlayEl = document.createElement('div');
    overlayEl.id = 'report-viewer-overlay';
    overlayEl.innerHTML = '<div class="paper-report-container">'
      + '<span class="paper-object-name">Объект</span></div>';
    document.body.appendChild(overlayEl);
  }

  // Overlay считается по ФАКТИЧЕСКОЙ записи в лист: перехватывается innerHTML
  // самого .paper-report-container. buildReportHTML() сюда не годится — его
  // зовут и другие места (paper-viewer, PNG), и счётчик показывал бы не
  // обновление overlay, а любую сборку HTML.
  const paperEl = overlayEl.querySelector('.paper-report-container');
  let paperHtml = paperEl.innerHTML;
  Object.defineProperty(paperEl, 'innerHTML', {
    configurable: true,
    get() { return paperHtml; },
    set(value) { window.__counts.overlay += 1; paperHtml = value; }
  });

  renderReport();
  window.__counts = { report: 0, line: 0, header: 0, analytics: 0, overlay: 0 };
  return {
    nas: isNasRuntime(),
    required: window.shiftJoinRequired('shift_foreign'),
    handlers: {
      saveLogEdit: typeof window.saveLogEdit,
      deleteLog: typeof window.deleteLog,
      nasReportAction: typeof window.nasReportAction
    },
    directionWrapped: !!window.saveLogEdit && !!window.saveLogEdit.__directionWrapped,
    overlay: !!document.querySelector('#report-viewer-overlay .paper-report-container')
  };
}"""

SNAPSHOT = """() => ({
  counts: JSON.parse(JSON.stringify(window.__counts)),
  toast: (document.getElementById('toast') || {}).textContent || '',
  toastError: !!document.getElementById('toast')
    && document.getElementById('toast').className.indexOf('error') >= 0,
  editOpen: document.getElementById('editLogModal').classList.contains('open'),
  draft: {
    volume: document.getElementById('editLogVolume').value,
    time: document.getElementById('editLogTime').value,
    comment: document.getElementById('editLogComment').value
  },
  logs: JSON.parse(JSON.stringify(state.logs)),
  submits: window.__submitCalls.map(call => call.operation.type),
  joins: window.__joinCalls.length,
  overlayHTML: (document.querySelector('#report-viewer-overlay .paper-report-container')
    || {}).innerHTML || ''
})"""


def pick(rel, base_dir):
    if base_dir:
        candidate = Path(base_dir) / rel
        if candidate.is_file():
            return candidate.read_text()
    return (SOURCE / rel).read_text()


def build_id():
    html = (ROOT / "index-working-test.html").read_text()
    match = re.search(r'working-test/build/([0-9a-f]+)/core\.js', html)
    return match.group(1) if match else "?"


def source_page(base_dir=None):
    """core из modules.json + fix-log-delete из исходника, без сборки."""
    html = (ROOT / "index-working-test.html").read_text()
    core_tag = re.search(
        r'<script[^>]*src="\./working-test/build/[0-9a-f]+/core\.js"[^>]*></script>', html)
    fix_tag = re.search(
        r'<script[^>]*src="\./working-test/build/[0-9a-f]+/fix-log-delete\.js"[^>]*></script>', html)
    if not core_tag or not fix_tag:
        raise SystemExit("в index-working-test.html не найдены теги core/fix-log-delete")
    spec = json.loads((APP / "modules.json").read_text())
    core = next((m for m in spec["modules"] if m["name"] == "core"), None)
    if not core or "sources" not in core:
        raise SystemExit("в modules.json модуль core собран не из sources")
    core_body = "".join(pick(rel, base_dir) for rel in core["sources"])
    fix_body = pick("features/fix-log-delete.js", base_dir)
    for body in (core_body, fix_body):
        if "</script" in body:
            raise SystemExit("в исходниках есть '</script' — inline-подмена невозможна")
    print("РЕЖИМ: исходники" + (" из " + str(base_dir) if base_dir else ""),
          "(сборка", build_id() + ")")
    return (html.replace(core_tag.group(0), "<script>\n" + core_body + "\n</script>")
                .replace(fix_tag.group(0), "<script>\n" + fix_body + "\n</script>"))


def make_handler(page_override):
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

        def do_GET(self):
            if self.path.split("?")[0] == PAGE_PATH:
                body = page_override.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            super().do_GET()

    return Handler


def click_modal(page, selector):
    page.evaluate("""(sel) => {
      const button = document.querySelector(sel);
      window.__closingOverlay = button.closest('.pcm-overlay');
      button.click();
    }""", selector)
    page.wait_for_function(
        "() => !window.__closingOverlay || !document.body.contains(window.__closingOverlay)",
        timeout=5000)
    page.evaluate("() => { window.__closingOverlay = null; }")


def wait_modal(page, title=None):
    page.wait_for_selector('.pcm-overlay', state='attached', timeout=5000)
    if title:
        page.wait_for_function(
            "(expected) => { const t = document.querySelector('.pcm-title');"
            " return !!t && t.textContent === expected; }",
            arg=title, timeout=5000)


def clear_toast(page):
    page.evaluate("""() => {
      const t = document.getElementById('toast');
      if (t) { t.className = 'toast'; t.innerHTML = ''; }
    }""")


def reset_counts(page):
    """Обнулить счётчики и погасить отложенные вызовы прошлого шага.

    Подготовка сама зовёт renderReport(), а прежний код ставил от него
    setTimeout(..., 30). Без этой паузы такой «хвост» прилетал бы в замер
    следующего сценария и приписывался операции, которой он не принадлежит.
    """
    page.evaluate("() => { window.__counts = {report:0,line:0,header:0,analytics:0,overlay:0}; }")
    page.wait_for_timeout(80)
    page.evaluate("() => { window.__counts = {report:0,line:0,header:0,analytics:0,overlay:0}; }")


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--from", dest="from_dir", default=None,
                        help="каталог с core/* и features/fix-log-delete.js (копии BASE)")
    parser.add_argument("--headed", action="store_true")
    parser.add_argument("--headless", action="store_true")
    parser.add_argument("--json", default=None)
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
        raise SystemExit("видимый браузер требует DISPLAY=:99 (или --headless)")
    print("ОКНО:", "headless" if headless else "видимое на DISPLAY=" + os.environ["DISPLAY"])

    server = http.server.ThreadingHTTPServer(
        ("127.0.0.1", 0), make_handler(source_page(args.from_dir)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = "http://127.0.0.1:%d" % server.server_port

    failures, results = [], {}
    external, page_errors, console_errors = [], [], []

    def check(name, ok, message):
        if not ok:
            failures.append(name + ": " + message)

    with sync_playwright() as play:
        browser = play.chromium.launch(headless=headless, chromium_sandbox=sandbox)
        context = browser.new_context(viewport={"width": 393, "height": 852},
                                      device_scale_factor=3, service_workers="block")
        page = context.new_page()
        page.on("pageerror", lambda e: page_errors.append(str(e).split("\n")[0]))
        page.on("console", lambda m: console_errors.append(m.text)
                if m.type == "error" else None)

        def route_handler(route):
            url = route.request.url
            if "127.0.0.1" in url:
                route.continue_()
            else:
                external.append(url)
                route.abort()

        page.route("**/*", route_handler)
        page.goto(base_url + PAGE_PATH, wait_until="domcontentloaded")
        page.wait_for_timeout(1200)

        meta = page.evaluate("""() => {
          const m = document.querySelector('meta[name="working-test-build"]');
          return {build: m ? m.content : null, page: location.pathname};
        }""")
        print("исполняемая сборка:", json.dumps(meta, ensure_ascii=False))
        check("B0", bool(meta["build"]), "на странице нет meta working-test-build")

        setup = page.evaluate(SETUP)
        print("подготовка:", json.dumps(setup, ensure_ascii=False))
        check("B0", setup["nas"], "не включён NAS-режим")
        check("B0", setup["required"], "чужая смена не требует входа")
        for name, kind in setup["handlers"].items():
            check("B0", kind == "function", "нет обработчика " + name + ": " + repr(kind))
        check("B0", setup["directionWrapped"],
              "обёртка direction-ui над saveLogEdit потеряна")
        check("B0", setup["overlay"], "overlay 📄 Листа не открылся")

        def snapshot(name):
            data = page.evaluate(SNAPSHOT)
            results[name] = data
            print(name + ":", json.dumps(data, ensure_ascii=False))
            return data

        def counts(data):
            return data["counts"]

        def check_quiet(name, before, what):
            """После операции — замеры примерно на 100/400/600 мс, роста нет.

            Раньше здесь стоял один снимок без ожидания, и проверка «нет лишних
            перерисовок после операции» была пустой: отложенные setTimeout
            успевали сработать уже после снимка. Теперь между замерами есть
            настоящие паузы, поэтому висящий таймер виден.
            """
            samples = []
            for wait in (120, 280, 200):
                page.wait_for_timeout(wait)
                samples.append(page.evaluate(SNAPSHOT)["counts"])
            for index, counts_now in enumerate(samples):
                check(name, counts_now == before,
                      what + ": лишняя перерисовка на замере "
                      + str(index + 1) + " (≈100/400/600 мс): "
                      + json.dumps({"было": before, "стало": counts_now},
                                   ensure_ascii=False))

        # B1. Отмена удаления в окне входа: ноль перерисовок и ноль overlay.
        clear_toast(page)
        reset_counts(page)
        page.evaluate("() => { window.__deletePending = window.deleteLog('log_1'); }")
        wait_modal(page, "Подтверждение")
        click_modal(page, ".pcm-btn-confirm")
        wait_modal(page, "Войти в смену?")
        click_modal(page, ".pcm-btn-cancel")
        page.evaluate("() => window.__deletePending")
        page.wait_for_timeout(120)
        cancel_delete = snapshot("B1 отмена удаления")
        zero = {key: 0 for key in COUNTERS}
        check("B1", counts(cancel_delete) == zero,
              "отмена удаления перерисовала UI: " + json.dumps(counts(cancel_delete)))
        check("B1", cancel_delete["toast"] == "",
              "отмена удаления дала тост: " + repr(cancel_delete["toast"]))
        check("B1", any(log["id"] == "log_1" for log in cancel_delete["logs"]),
              "рейс исчез без входа в смену")
        check_quiet("B1", counts(cancel_delete), "отмена удаления")

        # B2. Настоящее удаление: ровно один проход.
        # Сначала вход в смену отдельным шагом: сам вход по правилу ядра делает
        # renderAll (это не работа fix-log-delete), поэтому его счётчики
        # отбрасываются, и удаление ниже измеряется уже как участник смены.
        page.evaluate("() => { window.__deletePending = window.deleteLog('log_2'); }")
        wait_modal(page, "Подтверждение")
        click_modal(page, ".pcm-btn-confirm")
        wait_modal(page, "Войти в смену?")
        click_modal(page, ".pcm-btn-confirm")
        page.evaluate("() => window.__deletePending")
        page.wait_for_timeout(150)
        joined = snapshot("B2 вход в смену (не измеряется)")
        check("B2", joined["joins"] == 1, "вход в смену ушёл не один раз: " + repr(joined["joins"]))
        check("B2", joined["submits"] == ["report.delete"],
              "после входа ушла не одна команда удаления: " + repr(joined["submits"]))

        clear_toast(page)
        reset_counts(page)
        page.evaluate("() => { window.__deletePending = window.deleteLog('log_1'); }")
        wait_modal(page, "Подтверждение")
        click_modal(page, ".pcm-btn-confirm")
        page.evaluate("() => window.__deletePending")
        page.wait_for_timeout(150)
        ok_delete = snapshot("B2 успешное удаление")
        expected = {"report": 1, "line": 1, "header": 1, "analytics": 1, "overlay": 1}
        check("B2", counts(ok_delete) == expected,
              "успешное удаление дало не один проход: " + json.dumps(counts(ok_delete))
              + " вместо " + json.dumps(expected))
        check("B2", "удалён" in ok_delete["toast"],
              "нет сообщения об удалении: " + repr(ok_delete["toast"]))
        check("B2", "paper-header" in ok_delete["overlayHTML"],
              "overlay 📄 Листа не перестроен после удаления")
        check_quiet("B2", counts(ok_delete), "успешное удаление")

        # B3. Настоящая правка (участник смены уже есть): один renderReport.
        clear_toast(page)
        reset_counts(page)
        page.evaluate("() => document.querySelector('#logsContainer .btn-edit').click()")
        page.evaluate("""() => {
          document.getElementById('editLogVolume').value = '15';
          document.getElementById('editLogTime').value = '12:00';
          document.getElementById('editLogComment').value = 'готово';
        }""")
        page.evaluate("() => { window.__savePending = window.saveLogEdit(); }")
        page.evaluate("() => window.__savePending")
        page.wait_for_timeout(150)
        ok_edit = snapshot("B3 успешная правка")
        expected = {"report": 1, "line": 0, "header": 0, "analytics": 0, "overlay": 1}
        check("B3", counts(ok_edit) == expected,
              "успешная правка дала не один refresh: " + json.dumps(counts(ok_edit))
              + " вместо " + json.dumps(expected))
        check("B3", ok_edit["toast"] == "✅ Рейс обновлен",
              "сообщение об успешной правке не то: " + repr(ok_edit["toast"]))
        check("B3", not ok_edit["editOpen"], "окно правки не закрылось после успеха")
        check_quiet("B3", counts(ok_edit), "успешная правка")

        # B4. Отказ 409 при правке: ноль перерисовок, черновик цел.
        clear_toast(page)
        reset_counts(page)
        page.evaluate("() => { window.__submitMode = { kind: 'error', status: 409,"
                      " message: 'Рейс уже изменён' }; }")
        page.evaluate("() => document.querySelector('#logsContainer .btn-edit').click()")
        page.evaluate("""() => {
          document.getElementById('editLogVolume').value = '18';
          document.getElementById('editLogTime').value = '13:00';
          document.getElementById('editLogComment').value = 'ещё';
        }""")
        page.evaluate("() => { window.__savePending = window.saveLogEdit(); }")
        page.evaluate("() => window.__savePending")
        page.wait_for_timeout(150)
        fail_edit = snapshot("B4 отказ 409 правки")
        check("B4", counts(fail_edit) == zero,
              "отказ 409 перерисовал UI: " + json.dumps(counts(fail_edit)))
        check("B4", "Рейс уже изменён" in fail_edit["toast"] and fail_edit["toastError"],
              "отказ 409 не показан ошибкой: " + repr(fail_edit["toast"]))
        check("B4", fail_edit["editOpen"]
              and fail_edit["draft"] == {"volume": "18", "time": "13:00", "comment": "ещё"},
              "после отказа 409 окно/черновик потеряны: " + json.dumps(fail_edit["draft"]))
        check_quiet("B4", counts(fail_edit), "отказ 409 правки")
        page.evaluate("() => { closeEditLogModal(); window.__submitMode = { kind: 'ok' }; }")

        # B5. Отказ 409 при удалении: ноль перерисовок, рейс на месте.
        clear_toast(page)
        reset_counts(page)
        page.evaluate("() => { window.__submitMode = { kind: 'error', status: 409,"
                      " message: 'Рейс уже изменён' }; }")
        page.evaluate("() => { window.__deletePending = window.deleteLog('log_1'); }")
        wait_modal(page, "Подтверждение")
        click_modal(page, ".pcm-btn-confirm")
        page.evaluate("() => window.__deletePending")
        page.wait_for_timeout(150)
        fail_delete = snapshot("B5 отказ 409 удаления")
        check("B5", counts(fail_delete) == zero,
              "отказ 409 удаления перерисовал UI: " + json.dumps(counts(fail_delete)))
        check("B5", "Рейс уже изменён" in fail_delete["toast"] and fail_delete["toastError"],
              "отказ 409 удаления не показан ошибкой: " + repr(fail_delete["toast"]))
        check("B5", any(log["id"] == "log_1" for log in fail_delete["logs"]),
              "рейс исчез из журнала при отказе сервера")
        check_quiet("B5", counts(fail_delete), "отказ 409 удаления")

        # B6. Страница, сеть и консоль.
        check("B6", not page_errors, "ошибки страницы: " + repr(page_errors[:3]))
        # Ошибки 409 печатает сама showError в консоль — это часть проверяемого
        # сценария отказа, а не дефект страницы. Всё остальное — дефект.
        unexpected = [text for text in console_errors
                      if "Рейс уже изменён" not in text]
        check("B6", not unexpected, "ошибки консоли: " + repr(unexpected[:3]))
        check("B6", not external, "внешние запросы: " + repr(external[:3]))
        browser.close()
    server.shutdown()

    if args.json:
        Path(args.json).write_text(json.dumps(results, ensure_ascii=False, indent=2))
    print("ИТОГ:", "OK" if not failures else "ОШИБКИ")
    for failure in failures:
        print(" -", failure)
    raise SystemExit(1 if failures else 0)


if __name__ == "__main__":
    main()
