#!/usr/bin/env python3
"""Аудит 106, пункт 25: узнаваемое подтверждение удаления рейса.

Требование плана (этап 6, п.25): в подтверждении удаления показать машину,
время, объём и точное действие; проверить две похожие записи.

Дефект BASE: обе реализации удаления спрашивают ДО поиска записи и показывают
обезличенное «Удалить?» (core/09-reports.js:118) или «Удалить рейс?»
(features/fix-log-delete.js:50). Человек не видит, какой именно рейс удаляет,
а у двух похожих рейсов одной машины вопрос одинаковый.

Проверяется живая цепочка собранной страницы канала, Chromium 393×852:
  core/03-formatting.js       — общий текст подтверждения (deleteTripConfirmText);
  core/09-reports.js          — базовая deleteLog (страница без переопределения);
  core/21-nas-runtime.js      — nasReportAction и настоящий вход в чужую смену;
  features/fix-log-delete.js  — переопределённый window.deleteLog;
  features/pretty-confirm.js  — видимое окно и его кнопки.

Сценарии (данные вымышленные, не больше 30 машин × 20 рейсов):
  1  исходный журнал и пустая очередь команд;
  2  вопрос по рейсу A: «Удалить рейс из журнала?», машина, время с секундами
     (у A есть близкий рейс B той же машины, того же объёма и минуты), объём,
     автор и номер рейса этой машины за смену;
  3  «Назад» отменяет: ноль команд, обе записи на месте, нет ложного успеха;
  4  Escape отменяет так же;
  5  отказ войти в чужую смену: ноль команд, обе записи на месте;
  6  «Войти» + подтверждение: ровно одна команда report.delete с id выбранного
     рейса A, не соседнего B;
  7  рейс B: вопрос отличается от вопроса A (другая секунда), в нём свой автор;
  7б рейс I: та же машина, время и объём, что у A, и тот же автор — вопрос
     отличается номером рейса этой машины за смену;
  8  рейс C: та же минута и объём, но другая машина — в вопросе другая машина,
     а время без секунд: похожей записи у этой машины нет, точность не выдумана;
  9  рейс D: объём 0 печатается «0 м³», а не «неизвестен»;
  10 рейс E: дробный объём 12.5 м³ и длинные подписи — кнопки окна целиком
     в экране 393×852, горизонтальной прокрутки нет;
  10б предельно длинный текст (длинная марка, длинный автор, двойник записи):
     карточка и кнопки остаются в экране 393×852, горизонтальной прокрутки нет;
  10в время журнала поправлено вручную (timeStr «15:40», отметка 10:00): чужой
     час не подставляется, близкие записи различаются номером рейса;
  11 рейс F: нет времени и объёма — честно «время неизвестно»/«объём неизвестен»;
  12 рейс G: HTML в данных показывается текстом, в окне нет узлов img, нет XSS;
  13 список изменился во время диалога (выбранный рейс исчез, на его место встал
     соседний): подтверждение не удаляет соседа, ноль команд, ошибка «Рейс не найден»;
  14 запись изменили на месте, пока человек читал вопрос (было 10 м³, стало 14):
     команда не уходит, есть предупреждение «Рейс изменился… повторите», нет
     ложного успеха, запись на месте;
  14б то же при замене объекта новым с тем же id;
  14в/14г/14д сменились смена / машина / время записи — так же без команды;
  14е изменился ДРУГОЙ рейс — выбранный удаляется ровно одной командой с прежней
     версией;
  14ж список переупорядочили, запись не менялась — одна команда с прежней версией;
  14и осознанный повтор: человек открывает вопрос заново, видит 14 м³ и
     подтверждает — команда уходит именно с 14 м³;
  14к восстановленные архивные смены: их рейсы попадают в «похожие», номер
     рейса считается внутри своей смены, совпавшие записи разных смен
     различаются строкой «Смена: активная/восстановленная», а две одинаковые
     погрузки внутри одной смены — номером рейса; две восстановленные смены
     одного объекта в один день — порядковым номером в списке карточек;
  14л направление рейса входит в версию: неизменные local/object удаляются
     ровно одной командой, переход в default и правка названия объекта
     блокируются;
  15 отсутствующий id: ошибка «Рейс не найден», окна нет, команд нет;
  16 базовая deleteLog без переопределения (страница без fix-log-delete.js):
     тот же текст вопроса, та же команда по id; отсутствующий id — ошибка
     «Рейс не найден» без окна и без команд; изменение записи во время вопроса —
     так же без команды (в BASE база после вопроса молча ничего не делала);
  17 запись изменилась, пока открыт вопрос о входе в чужую смену: вход проходит,
     но удаления нет — версию проверяет само NAS-действие (второе ожидание);
  17б направление сменилось local -> default в том же втором ожидании: команды
     нет, предупреждение называет направление;
  18 ноль pageerror, ноль посторонних ошибок консоли, ноль неудачных и внешних
     запросов, предел 30×20 не нарушен.

Режимы:
  * `--source` (по умолчанию) — в ответ локального сервера подставляются оба
    актуальных модуля из working-test/source: core.js (собран из core/*.js по
    working-test/modules.json) и fix-log-delete.js. Сборка не выполняется;
  * `--from DIR` — те же модули из копии дерева (например, BASE) для
    воспроизведения RED без отката рабочего каталога;
  * `--built` — собранная страница index-working-test.html как есть (на коммите
    пункта ожидаемо красный: сборка ещё со старым текстом, пересбор отдельно);
  * `--headed` — видимое окно на DISPLAY=:99; в CI (CI/GITHUB_ACTIONS) — headless.

Запуск:
  PLAYWRIGHT_CHROMIUM_SANDBOX=0 DISPLAY=:99 python3 tests/global/report-delete-confirm-browser.py --source
  env -u DISPLAY CI=true GITHUB_ACTIONS=true python3 tests/global/report-delete-confirm-browser.py --source

Код возврата: 0 — всё зелёное, 1 — есть провалы, 2 — неверные аргументы.
"""
import argparse
import hashlib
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
PAGE = "/index-working-test.html"
BASE_PAGE = "/index-working-test-base.html"
MAX_TRUCKS = 30
MAX_TRIPS = 20

# Фикстура: 4 машины, 9 рейсов. A/B/H/I — одна машина, одна минута, один
# объём (проверка различимости); C — другая машина; D — ноль; E — дробь и
# длинные подписи; F — неполные данные; G — HTML в данных.
FIXTURE = """(() => {
  hasPermission=()=>true; hasTabAccess=()=>true; permissionsLoaded=true;
  currentUserRole='admin'; currentUserStatus='active'; currentUid='debug_admin';
  document.body.setAttribute('data-perms-ready','1');
  const overlay=document.getElementById('authOverlay'); if(overlay) overlay.style.display='none';

  // Чужая смена: человек в ней не участник. Правило входа — настоящее, из
  // сборки (WorkingTestShiftContexts.needsJoin), транспорт — счётчик в памяти.
  const store = WorkingTestShiftContexts.createShiftContextStore({
    uid: 'debug_admin', workspaceId: 'main_workspace'
  });
  const foreignShift = {
    shiftId: 'shift_foreign', objectId: 'o1', objectName: 'Чужая смена',
    workDate: '2026-12-14', shiftType: 'day', state: 'active',
    ownerUid: 'master_owner', ownerName: 'Мастер', joinState: 'bypass',
    isMember: false, shiftRevision: 4
  };
  store.replaceVisibleShifts([foreignShift]);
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

  state.shift = { id: 'shift_foreign', objectId: 'o1', objectName: 'Чужая смена', startDate: '2026-12-14' };
  state.objects = [{ id: 'o1', name: 'Чужая смена' }];
  state.truckStatus = {};
  state.restoredShifts = [];
  state.users = [];
  const ts=(h,m,s)=>new Date(2026,11,14,h,m,s).getTime();
  state.trucks = [
    {id:'t1', brand:'Мерседес', number:'к123хм199', defaultVol:10},
    {id:'t2', brand:'Вольво', number:'о456мн777', defaultVol:10},
    {id:'t3', brand:'Самосвал-длинномер-2', number:'т789ор750', defaultVol:12},
    {id:'t4', brand:'<img src=x onerror="window.__xss=1">', number:'', defaultVol:10}
  ];
  state.logs = [
    {id:'log_a', truckId:'t1', truckName:'Мерседес к123хм199', volume:10,
     timeStr:'10:00', timestamp:ts(10,0,12), shiftId:'shift_foreign',
     createdBy:'Оператор Один', createdByEmail:'one@example.test', comment:''},
    {id:'log_b', truckId:'t1', truckName:'Мерседес к123хм199', volume:10,
     timeStr:'10:00', timestamp:ts(10,0,47), shiftId:'shift_foreign',
     createdBy:'Оператор Два', createdByEmail:'two@example.test', comment:''},
    {id:'log_h', truckId:'t1', truckName:'Мерседес к123хм199', volume:10,
     timeStr:'10:00', timestamp:ts(10,0,12), shiftId:'shift_foreign',
     createdBy:'Оператор Три', createdByEmail:'three@example.test', comment:''},
    {id:'log_i', truckId:'t1', truckName:'Мерседес к123хм199', volume:10,
     timeStr:'10:00', timestamp:ts(10,0,12), shiftId:'shift_foreign',
     createdBy:'Оператор Один', createdByEmail:'one@example.test', comment:''},
    {id:'log_c', truckId:'t2', truckName:'Вольво о456мн777', volume:10,
     timeStr:'10:00', timestamp:ts(10,0,20), shiftId:'shift_foreign',
     createdBy:'Оператор Один', createdByEmail:'one@example.test', comment:''},
    {id:'log_d', truckId:'t1', truckName:'Мерседес к123хм199', volume:0,
     timeStr:'10:00', timestamp:ts(10,0,5), shiftId:'shift_foreign',
     createdBy:'Оператор Один', createdByEmail:'one@example.test', comment:''},
    {id:'log_e', truckId:'t3', truckName:'Самосвал-длинномер-2 т789ор750', volume:12.5,
     timeStr:'11:30', timestamp:ts(11,30,0), shiftId:'shift_foreign',
     createdBy:'Оператор Смены Очень Длинное Имя', createdByEmail:'long@example.test', comment:''},
    {id:'log_f', truckId:'t1', truckName:'Мерседес к123хм199', volume:undefined,
     timeStr:'', shiftId:'shift_foreign', createdBy:'', createdByEmail:'', comment:''},
    {id:'log_g', truckId:'t4', truckName:'<img src=x onerror="window.__xss=1">', volume:10,
     timeStr:'12:00', timestamp:ts(12,0,0), shiftId:'shift_foreign',
     createdBy:'Оператор Один', createdByEmail:'one@example.test', comment:''}
  ];

  // Транспорт сервера: вместо сети — счётчик и управляемый исход. Живой
  // nasBusinessCommand при этом настоящий: он сам пишет локальную очередь.
  window.__submitCalls = [];
  window.__submitMode = { kind: 'ok' };
  nasRuntimeClient = {
    scope: 'test_scope', uid: 'debug_admin',
    submitReport(operation, options) {
      window.__submitCalls.push({
        operation: JSON.parse(JSON.stringify(operation)),
        scope: options && options.operationScope
      });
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

  renderReport();
  return {
    required: window.shiftJoinRequired('shift_foreign'),
    nas: isNasRuntime(),
    editPermission: hasPermission('edit_logs'),
    deleteLog: typeof window.deleteLog,
    baseImpl: typeof window.deleteLog === 'function'
      && String(window.deleteLog).indexOf('refs.logs.doc(id).delete') >= 0
  };
})()"""

SNAPSHOT = """() => {
  const readQueue = () => Object.keys(localStorage)
    .filter(key => key.indexOf('nas_commands') >= 0)
    .map(key => {
      const raw = localStorage[key] != null ? localStorage[key] : localStorage.getItem(key);
      try { return JSON.parse(raw) || []; } catch (_) { return []; }
    });
  const toast = document.getElementById('toast');
  return {
    toast: toast ? toast.textContent : '',
    toastError: toast ? toast.className.indexOf('error') >= 0 : false,
    logs: JSON.parse(JSON.stringify(state.logs)),
    submits: window.__submitCalls.map(call => call.operation),
    joins: window.__joinCalls.length,
    member: !!((nasV2Shifts().store.visibleShifts()[0] || {}).isMember),
    queue: readQueue().reduce((sum, rows) => sum.concat(rows), []),
    dialogOpen: !!document.querySelector('.pcm-overlay'),
    xss: !!window.__xss
  };
}"""


def build_module(name, base_dir=None):
    spec = json.loads((APP / "modules.json").read_text())
    modules = {m["name"]: m for m in spec["modules"]}
    root = Path(base_dir) if base_dir else SOURCE
    return "".join((root / p).read_text() for p in modules[name]["sources"])


def sha(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()

def shots_dir(tag):
    """Снимки каждого режима — в своём подкаталоге.

    RED (--from), GREEN (--source) и --built раньше писали один и тот же файл:
    прогон по копии BASE затирал зелёное свидетельство, и ссылка в отчёте
    начинала показывать противоположное. Теперь имя каталога зависит от режима:
    снимки разных прогонов не перезаписывают друг друга.
    """
    path = Path(os.environ.get("WORKING_TEST_SHOTS", "/tmp/opencode/shots")) / tag
    path.mkdir(parents=True, exist_ok=True)
    return path


def make_handler(source_bodies=None):
    page_html = (ROOT / "index-working-test.html").read_text()
    tag = re.search(r'<script[^>]*src="\./working-test/build/[0-9a-f]+/fix-log-delete\.js"[^>]*></script>', page_html)
    if not tag:
        raise SystemExit("в index-working-test.html не найден тег fix-log-delete")
    base_html = page_html.replace(tag.group(0), "")

    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

        def send_text(self, body, content_type):
            data = body.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            path = self.path.split("?")[0]
            if path == BASE_PAGE:
                self.send_text(base_html, "text/html; charset=utf-8")
                return
            if source_bodies is not None:
                # Подменяются ВСЕ модули, которые участвуют в проверке, включая
                # окно подтверждения (pretty-confirm) и appConfirm
                # (confirm-bridge): иначе проверка меряла бы окно из старой
                # сборки и не увидела бы правок в нём.
                for name in ("core", "fix-log-delete", "pretty-confirm", "confirm-bridge"):
                    if path.endswith("/" + name + ".js"):
                        self.send_text(source_bodies[name],
                                       "application/javascript; charset=utf-8")
                        return
            super().do_GET()

    return Handler


def clear_toast(page):
    page.evaluate("""() => {
      const t = document.getElementById('toast');
      if (t) { t.className = 'toast'; t.innerHTML = ''; }
    }""")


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
            "(expected) => { const t = document.querySelector('.pcm-title'); return !!t && t.textContent === expected; }",
            arg=title, timeout=5000)
    # Окно видно только после въезда карточки (класс pcm-ready на подложке):
    # до этого innerText пуст и кнопки под pointer-events: none.
    page.wait_for_function(
        "() => { const o = document.querySelector('.pcm-overlay');"
        " return !!o && o.classList.contains('pcm-ready'); }", timeout=8000)


def dialog(page):
    return page.evaluate("""() => {
      const card = document.querySelector('.pcm-card');
      const msg = document.querySelector('.pcm-message');
      const actions = document.querySelector('.pcm-actions');
      const confirm = document.querySelector('.pcm-btn-confirm');
      const cancel = document.querySelector('.pcm-btn-cancel');
      const box = el => { if (!el) return null; const r = el.getBoundingClientRect();
        return {top:r.top,left:r.left,right:r.right,bottom:r.bottom,width:r.width,height:r.height}; };
      return {
        title: document.querySelector('.pcm-title').textContent,
        message: msg ? msg.innerText : '',
        html: msg ? msg.innerHTML : '',
        images: msg ? msg.querySelectorAll('img,b,i,script').length : 0,
        confirmLabel: confirm ? confirm.textContent : '',
        cancelLabel: cancel ? cancel.textContent : '',
        card: box(card), actions: box(actions),
        viewport: {width: innerWidth, height: innerHeight},
        overflowX: card ? card.scrollWidth - card.clientWidth : 0,
        docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth
      };
    }""")


def error_panel(page):
    """Текст видимого окна ошибки: showError для длинного текста показывает
    панель, а не короткий тост (core/18-line-ui.js: showErrorPanel)."""
    return page.evaluate("""() => {
      const panel = document.getElementById('errorPanel');
      if (!panel || !panel.classList.contains('open')) return '';
      const text = panel.querySelector('.error-panel-text');
      return text ? text.innerText : '';
    }""")


def close_error_panel(page):
    page.evaluate("""() => {
      const panel = document.getElementById('errorPanel');
      if (!panel || !panel.classList.contains('open')) return;
      const close = panel.querySelector('.error-panel-close');
      if (close) close.click();
    }""")
    page.wait_for_timeout(120)


def open_delete(page, log_id):
    page.evaluate("""(id) => {
      const button = document.querySelector('#logsContainer .btn-del[onclick*="' + id + '"]');
      if (!button) throw new Error('нет кнопки удаления рейса ' + id);
      button.click();
    }""", log_id)
    wait_modal(page, 'Подтверждение')


def start_delete(page, log_id):
    page.evaluate("(id) => { window.__deletePending = window.deleteLog(id); }", log_id)


def wait_pending(page):
    # Ожидание завершения deleteLog с жёстким пределом: если обещание не
    # завершилось за 6 с, это провал сценария, а не зависание всего прогона.
    return page.evaluate("""() => Promise.race([
      Promise.resolve(window.__deletePending).then(v => 'done'),
      new Promise(r => setTimeout(() => r('timeout'), 6000))
    ])""")


def submit_types(snapshot):
    return [call.get('type') for call in snapshot['submits']]


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--source", action="store_true",
                        help="подставить оба актуальных модуля из working-test/source (по умолчанию)")
    parser.add_argument("--built", action="store_true",
                        help="собранная страница как есть (на коммите пункта ожидаемо красный)")
    parser.add_argument("--headed", action="store_true", help="показать окно браузера")
    parser.add_argument("--headless", action="store_true", help="без окна")
    parser.add_argument("--chromium", default=None, help="путь к исполняемому файлу Chromium")
    parser.add_argument("--from", dest="from_dir", default=None,
                        help="каталог с core/* и features/fix-log-delete.js (копия BASE) "
                             "для воспроизведения RED без правки рабочего дерева")
    args = parser.parse_args()
    if args.source and args.built:
        raise SystemExit("--source и --built взаимоисключающие")
    shots_tag = ("built" if args.built else
                 "source" if not args.from_dir else
                 "from-" + re.sub(r"[^A-Za-z0-9_.-]+", "-", Path(args.from_dir).name or "copy"))
    SHOTS = shots_dir(shots_tag)
    print("СНИМКИ:", SHOTS)

    sandbox = os.environ.get("PLAYWRIGHT_CHROMIUM_SANDBOX", "1") != "0"
    ci = (os.environ.get("CI", "").lower() in ("1", "true")
          or os.environ.get("GITHUB_ACTIONS", "").lower() in ("1", "true"))
    headless = True if ci else False
    if args.headed:
        headless = False
    if args.headless:
        headless = True
    if not headless and not os.environ.get("DISPLAY"):
        raise SystemExit("видимый браузер требует DISPLAY=:99 (или запустите с --headless)")
    print("ОКНО:", "headless" if headless else "видимое на DISPLAY=" + os.environ["DISPLAY"])

    source_bodies = None
    if not args.built:
        source_dir = Path(args.from_dir) if args.from_dir else SOURCE
        source_bodies = {name: build_module(name, args.from_dir)
                         for name in ("core", "fix-log-delete", "pretty-confirm",
                                      "confirm-bridge")}
        print("РЕЖИМ: исходники", source_dir)
        for name, body in source_bodies.items():
            print("ИСХОДНИК %-14s SHA-256: %s (%d байт)"
                  % (name + ".js", sha(body), len(body.encode("utf-8"))))
    else:
        print("РЕЖИМ: собранная страница как есть", ROOT / "index-working-test.html")

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(source_bodies))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = "http://127.0.0.1:%d" % server.server_port

    failures = []
    external = []
    errors = []
    console_errors = []
    failed_requests = []
    allowed_console = {"Рейс не найден"}
    # Предупреждение об изменённой записи печатается в консоль через showError
    # (это ожидаемая ветка, а не сбой страницы).
    def is_allowed_console(text):
        return text in allowed_console or text.startswith("Рейс изменился")

    def check(name, ok, message):
        if not ok:
            failures.append(name + ": " + message)

    def new_page(context):
        page = context.new_page()
        page.on("pageerror", lambda e: errors.append(str(e).split("\n")[0]))
        page.on("console", lambda m: console_errors.append(m.text)
                if m.type == "error" and not is_allowed_console(m.text) else None)
        page.on("requestfailed", lambda r: failed_requests.append(r.url))

        def route(route_obj):
            url = route_obj.request.url
            if url.startswith(base_url) or url.startswith("data:") or url.startswith("blob:"):
                route_obj.continue_()
            else:
                external.append(url)
                route_obj.abort()

        page.route("**/*", route)
        return page

    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(executable_path=args.chromium, headless=headless,
                                           chromium_sandbox=sandbox)
            try:
                context = browser.new_context(viewport={"width": 393, "height": 852},
                                              device_scale_factor=3, is_mobile=True,
                                              has_touch=True, service_workers="block")

                # ===== Страница 1: живой deleteLog (fix-log-delete.js) =====
                page = new_page(context)
                page.goto(base_url + PAGE, wait_until="domcontentloaded")
                page.wait_for_timeout(1500)
                built = page.evaluate("""() => {
                  const meta = document.querySelector('meta[name="working-test-build"]');
                  return {build: meta ? meta.content : null, page: location.pathname};
                }""")
                print("сборка страницы:", json.dumps(built, ensure_ascii=False))
                check("сборка", bool(built["build"]), "нет meta working-test-build")
                setup = page.evaluate(FIXTURE)
                print("подготовка:", json.dumps(setup, ensure_ascii=False))
                check("смена", setup["required"], "чужая смена не требует входа")
                check("режим", setup["nas"] and setup["editPermission"], "нет NAS/права edit_logs")
                check("обработчик", setup["deleteLog"] == "function", repr(setup["deleteLog"]))
                check("переопределение", not setup["baseImpl"], "deleteLog не переопределён fix-log-delete")

                start = page.evaluate(SNAPSHOT)
                check("исходный журнал", len(start["logs"]) == 9, repr(len(start["logs"])))
                check("исходные команды", not start["submits"] and not start["queue"],
                      repr([len(start["submits"]), start["queue"]]))

                # 2. Вопрос по рейсу A.
                print("ШАГ 2", flush=True)
                clear_toast(page)
                open_delete(page, "log_a")
                dlg_a = dialog(page)
                print("вопрос A:", json.dumps(dlg_a, ensure_ascii=False))
                page.screenshot(path=str(SHOTS /
                                         "report-delete-confirm-a.png"),
                                clip={"x": 0, "y": 0, "width": 393, "height": 620})
                check("A: действие", dlg_a["message"].startswith("Удалить рейс из журнала?"),
                      repr(dlg_a["message"]))
                check("A: машина", "Мерседес к123хм199" in dlg_a["message"], repr(dlg_a["message"]))
                check("A: точное время", "10:00:12" in dlg_a["message"], repr(dlg_a["message"]))
                check("A: объём", "10 м³" in dlg_a["message"], repr(dlg_a["message"]))
                check("A: автор", "Внёс: Оператор Один" in dlg_a["message"], repr(dlg_a["message"]))
                check("A: номер рейса", "Рейс № 3 из 6 этой машины" in dlg_a["message"],
                      repr(dlg_a["message"]))
                check("A: без обещаний", "необрат" not in dlg_a["message"].lower(),
                      repr(dlg_a["message"]))
                check("A: кнопки", dlg_a["confirmLabel"] == "Подтвердить"
                      and dlg_a["cancelLabel"] == "Назад", repr([dlg_a["confirmLabel"],
                                                                 dlg_a["cancelLabel"]]))
                # Машина названа так же, как в журнале: марка и номер берутся из
                # тех же данных (findTruck), а не сочиняются отдельно.
                row_text = page.evaluate("""() => {
                  const button = document.querySelector('#logsContainer .btn-del[onclick*="log_a"]');
                  const item = button.closest('.log-item');
                  const info = item.querySelector('.log-info');
                  return info ? info.innerText : '';
                }""")
                check("A: машина как в журнале", "Мерседес к123хм199" in row_text,
                      repr(row_text))
                a_lines = dlg_a["message"].splitlines()
                check("A: марка и номер совпали с журналом",
                      len(a_lines) > 1 and a_lines[1].startswith("Мерседес к123хм199 · "),
                      repr(a_lines[1:2]))

                # 3. «Назад» отменяет.
                print("ШАГ 3", flush=True)
                click_modal(page, ".pcm-btn-cancel")
                page.wait_for_timeout(300)
                cancel_a = page.evaluate(SNAPSHOT)
                check("A: отмена без команд", not cancel_a["submits"], repr(cancel_a["submits"]))
                check("A: отмена без успеха", "удалён" not in cancel_a["toast"],
                      repr(cancel_a["toast"]))
                check("A: обе записи", {l["id"] for l in cancel_a["logs"]} >= {"log_a", "log_b"},
                      repr([l["id"] for l in cancel_a["logs"]]))

                # 7б. Рейс I: та же машина, время и объём, тот же автор, что у A.
                # Отличаться должен номером рейса этой машины за смену.
                print("ШАГ 7б", flush=True)
                clear_toast(page)
                open_delete(page, "log_i")
                dlg_i = dialog(page)
                print("вопрос I:", json.dumps(dlg_i, ensure_ascii=False))
                check("I: номер рейса", "Рейс № 5 из 6 этой машины" in dlg_i["message"],
                      repr(dlg_i["message"]))
                check("I: вопрос отличается от A", dlg_i["message"] != dlg_a["message"],
                      repr([dlg_a["message"], dlg_i["message"]]))
                click_modal(page, ".pcm-btn-cancel")


                # 4. Escape отменяет.
                print("ШАГ 4", flush=True)
                clear_toast(page)
                open_delete(page, "log_a")
                page.keyboard.press("Escape")
                page.wait_for_function("() => !document.querySelector('.pcm-overlay')", timeout=5000)
                page.wait_for_timeout(300)
                esc = page.evaluate(SNAPSHOT)
                check("Escape: без команд", not esc["submits"], repr(esc["submits"]))
                check("Escape: обе записи", {l["id"] for l in esc["logs"]} >= {"log_a", "log_b"},
                      repr([l["id"] for l in esc["logs"]]))

                # 5. Отказ войти в чужую смену.
                print("ШАГ 5", flush=True)
                clear_toast(page)
                open_delete(page, "log_a")
                click_modal(page, ".pcm-btn-confirm")
                wait_modal(page, "Войти в смену?")
                click_modal(page, ".pcm-btn-cancel")
                wait_pending(page)
                page.wait_for_timeout(300)
                nojoin = page.evaluate(SNAPSHOT)
                print("отказ войти:", json.dumps(nojoin, ensure_ascii=False))
                check("отказ входа: без команд", not nojoin["submits"], repr(nojoin["submits"]))
                check("отказ входа: без успеха", "удалён" not in nojoin["toast"],
                      repr(nojoin["toast"]))
                check("отказ входа: обе записи",
                      {l["id"] for l in nojoin["logs"]} >= {"log_a", "log_b"},
                      repr([l["id"] for l in nojoin["logs"]]))
                check("отказ входа: без очереди", not nojoin["queue"], repr(nojoin["queue"]))

                # 6. «Войти» и подтверждение: одна команда по id A.
                print("ШАГ 6", flush=True)
                clear_toast(page)
                open_delete(page, "log_a")
                click_modal(page, ".pcm-btn-confirm")
                wait_modal(page, "Войти в смену?")
                click_modal(page, ".pcm-btn-confirm")
                wait_pending(page)
                page.wait_for_timeout(500)
                ok_a = page.evaluate(SNAPSHOT)
                print("удаление A:", json.dumps(ok_a, ensure_ascii=False))
                check("A: вход", ok_a["joins"] == 1 and ok_a["member"],
                      repr([ok_a["joins"], ok_a["member"]]))
                check("A: одна команда", len(ok_a["submits"]) == 1, repr(ok_a["submits"]))
                if len(ok_a["submits"]) == 1:
                    cmd = ok_a["submits"][0]
                    check("A: тип команды", cmd.get("type") == "report.delete", repr(cmd))
                    check("A: id команды", cmd.get("logId") == "log_a", repr(cmd))
                    check("A: данные команды", (cmd.get("expected") or {}).get("volume") == 10,
                          repr(cmd.get("expected")))
                check("A: успех", "Рейс удалён" in ok_a["toast"], repr(ok_a["toast"]))
                check("A: не сосед", all(c.get("logId") != "log_b" for c in ok_a["submits"]),
                      repr(ok_a["submits"]))
                check("A: очередь пуста", not ok_a["queue"], repr(ok_a["queue"]))

                # 7. Рейс B: вопрос отличается от A.
                print("ШАГ 7", flush=True)
                clear_toast(page)
                open_delete(page, "log_b")
                dlg_b = dialog(page)
                print("вопрос B:", json.dumps(dlg_b, ensure_ascii=False))
                check("B: другое время", "10:00:47" in dlg_b["message"], repr(dlg_b["message"]))
                check("B: вопрос отличается", dlg_b["message"] != dlg_a["message"],
                      repr([dlg_a["message"], dlg_b["message"]]))
                check("B: автор", "Внёс: Оператор Два" in dlg_b["message"],
                      repr(dlg_b["message"]))
                click_modal(page, ".pcm-btn-cancel")

                # 8. Рейс C: та же минута и объём, другая машина.
                print("ШАГ 8", flush=True)
                clear_toast(page)
                open_delete(page, "log_c")
                dlg_c = dialog(page)
                print("вопрос C:", json.dumps(dlg_c, ensure_ascii=False))
                check("C: машина", "Вольво о456мн777" in dlg_c["message"], repr(dlg_c["message"]))
                check("C: минута без секунд", "10:00" in dlg_c["message"]
                      and "10:00:20" not in dlg_c["message"], repr(dlg_c["message"]))
                check("C: отличается от A", dlg_c["message"] != dlg_a["message"],
                      repr([dlg_a["message"], dlg_c["message"]]))
                click_modal(page, ".pcm-btn-confirm")
                wait_pending(page)
                page.wait_for_timeout(500)
                ok_c = page.evaluate(SNAPSHOT)
                check("C: одна команда", len(ok_c["submits"]) == 2, repr(ok_c["submits"]))
                if len(ok_c["submits"]) == 2:
                    check("C: id команды", ok_c["submits"][1].get("logId") == "log_c",
                          repr(ok_c["submits"][1]))

                # 9. Ноль.
                print("ШАГ 9", flush=True)
                clear_toast(page)
                open_delete(page, "log_d")
                dlg_d = dialog(page)
                check("D: ноль", "0 м³" in dlg_d["message"]
                      and "неизвестен" not in dlg_d["message"], repr(dlg_d["message"]))
                # Та же машина и та же минута, что у A, но другой объём: записи
                # различаются объёмом, и секунды не выдумываются (у D нет
                # двойника с тем же объёмом).
                check("D: отличается от A", dlg_d["message"] != dlg_a["message"],
                      repr([dlg_d["message"], dlg_a["message"]]))
                check("D: время без секунд", "10:00 ·" in dlg_d["message"],
                      repr(dlg_d["message"]))
                click_modal(page, ".pcm-btn-cancel")

                # 10. Дробный объём и длинные подписи — кнопки в экране.
                print("ШАГ 10", flush=True)
                clear_toast(page)
                open_delete(page, "log_e")
                dlg_e = dialog(page)
                print("вопрос E:", json.dumps(dlg_e, ensure_ascii=False))
                page.screenshot(path=str(SHOTS /
                                         "report-delete-confirm-long.png"),
                                clip={"x": 0, "y": 0, "width": 393, "height": 852})
                check("E: дробь", "12.5 м³" in dlg_e["message"], repr(dlg_e["message"]))
                check("E: машина", "Самосвал-длинномер-2 т789ор750" in dlg_e["message"],
                      repr(dlg_e["message"]))
                check("E: кнопки в экране", dlg_e["actions"] is not None
                      and dlg_e["actions"]["top"] >= 0
                      and dlg_e["actions"]["bottom"] <= dlg_e["viewport"]["height"]
                      and dlg_e["actions"]["left"] >= 0
                      and dlg_e["actions"]["right"] <= dlg_e["viewport"]["width"],
                      repr([dlg_e["actions"], dlg_e["viewport"]]))
                check("E: без горизонтальной прокрутки",
                      dlg_e["overflowX"] <= 0 and dlg_e["docOverflowX"] <= 0,
                      repr([dlg_e["overflowX"], dlg_e["docOverflowX"]]))
                click_modal(page, ".pcm-btn-cancel")

                # 10б. Предельно длинный текст (длинная марка, длинный автор):
                # кнопки обязаны остаться в экране 393×852, а не уехать под низ.
                print("ШАГ 10б", flush=True)
                clear_toast(page)
                page.evaluate("""() => {
                  state.trucks.push({id:'t5', brand:'Самосвал-длинномер-с-прицепом-транспортной-компании-Северо-Запад',
                    number:'у321рр178', defaultVol:20});
                  state.logs.push({id:'log_j', truckId:'t5',
                    truckName:'Самосвал-длинномер-с-прицепом-транспортной-компании-Северо-Запад у321рр178',
                    volume:20, timeStr:'13:15', timestamp:new Date(2026,11,14,13,15,3).getTime(),
                    shiftId:'shift_foreign', createdBy:'Оператор Смены Очень Длинное Имя Для Проверки',
                    createdByEmail:'very-long@example.test', comment:''});
                  state.logs.push({id:'log_j2', truckId:'t5',
                    truckName:'Самосвал-длинномер-с-прицепом-транспортной-компании-Северо-Запад у321рр178',
                    volume:20, timeStr:'13:15', timestamp:new Date(2026,11,14,13,15,3).getTime(),
                    shiftId:'shift_foreign', createdBy:'Оператор Смены Очень Длинное Имя Для Проверки',
                    createdByEmail:'very-long@example.test', comment:''});
                  renderReport();
                }""")
                open_delete(page, "log_j")
                dlg_j = dialog(page)
                print("вопрос J:", json.dumps(dlg_j, ensure_ascii=False))
                page.screenshot(path=str(SHOTS /
                                         "report-delete-confirm-very-long.png"),
                                clip={"x": 0, "y": 0, "width": 393, "height": 852})
                check("J: кнопки в экране", dlg_j["actions"] is not None
                      and dlg_j["actions"]["top"] >= 0
                      and dlg_j["actions"]["bottom"] <= dlg_j["viewport"]["height"]
                      and dlg_j["actions"]["left"] >= 0
                      and dlg_j["actions"]["right"] <= dlg_j["viewport"]["width"],
                      repr([dlg_j["actions"], dlg_j["viewport"]]))
                check("J: карточка в экране", dlg_j["card"] is not None
                      and dlg_j["card"]["top"] >= 0
                      and dlg_j["card"]["bottom"] <= dlg_j["viewport"]["height"],
                      repr([dlg_j["card"], dlg_j["viewport"]]))
                check("J: без горизонтальной прокрутки",
                      dlg_j["overflowX"] <= 0 and dlg_j["docOverflowX"] <= 0,
                      repr([dlg_j["overflowX"], dlg_j["docOverflowX"]]))
                click_modal(page, ".pcm-btn-cancel")
                page.evaluate("""() => {
                  state.logs = state.logs.filter(l => l.id !== 'log_j' && l.id !== 'log_j2');
                  state.trucks = state.trucks.filter(t => t.id !== 't5');
                  renderReport();
                }""")

                # 10в. Время журнала вручную поправлено: timeStr «15:40», а
                # отметка — 10:00. Показывать 10:00:12 нельзя (это другой час),
                # поэтому остаётся читаемый timeStr, а близкие записи различаются
                # номером рейса этой машины за смену.
                print("ШАГ 10в", flush=True)
                clear_toast(page)
                page.evaluate("""() => {
                  state.trucks.push({id:'t7', brand:'Маз', number:'е999ее199', defaultVol:10});
                  const base = {truckId:'t7', truckName:'Маз е999ее199', volume:10,
                    timeStr:'15:40', shiftId:'shift_foreign', createdBy:'Оператор Один',
                    createdByEmail:'one@example.test', comment:''};
                  state.logs.push(Object.assign({}, base, {id:'log_m1',
                    timestamp:new Date(2026,11,14,10,0,12).getTime()}));
                  state.logs.push(Object.assign({}, base, {id:'log_m2',
                    timestamp:new Date(2026,11,14,10,0,47).getTime()}));
                  renderReport();
                }""")
                open_delete(page, "log_m1")
                dlg_m1 = dialog(page)
                print("вопрос M1:", json.dumps(dlg_m1, ensure_ascii=False))
                check("M1: время журнала", "15:40" in dlg_m1["message"],
                      repr(dlg_m1["message"]))
                check("M1: чужого часа нет", "10:00" not in dlg_m1["message"],
                      repr(dlg_m1["message"]))
                check("M1: различитель", "Рейс № 1 из 2 этой машины" in dlg_m1["message"],
                      repr(dlg_m1["message"]))
                click_modal(page, ".pcm-btn-cancel")
                clear_toast(page)
                open_delete(page, "log_m2")
                dlg_m2 = dialog(page)
                print("вопрос M2:", json.dumps(dlg_m2, ensure_ascii=False))
                check("M2: время журнала", "15:40" in dlg_m2["message"],
                      repr(dlg_m2["message"]))
                check("M2: чужого часа нет", "10:00" not in dlg_m2["message"],
                      repr(dlg_m2["message"]))
                check("M2: отличается от M1", dlg_m2["message"] != dlg_m1["message"],
                      repr([dlg_m1["message"], dlg_m2["message"]]))
                click_modal(page, ".pcm-btn-cancel")
                page.evaluate("""() => {
                  state.logs = state.logs.filter(l => l.id !== 'log_m1' && l.id !== 'log_m2');
                  state.trucks = state.trucks.filter(t => t.id !== 't7');
                  renderReport();
                }""")

                # 11. Неполные данные.
                print("ШАГ 11", flush=True)
                clear_toast(page)
                open_delete(page, "log_f")
                dlg_f = dialog(page)
                check("F: время неизвестно", "время неизвестно" in dlg_f["message"],
                      repr(dlg_f["message"]))
                check("F: объём неизвестен", "объём неизвестен" in dlg_f["message"],
                      repr(dlg_f["message"]))
                check("F: не ноль", "0 м³" not in dlg_f["message"], repr(dlg_f["message"]))
                click_modal(page, ".pcm-btn-cancel")

                # 12. HTML в данных — текстом, без узлов и XSS.
                print("ШАГ 12", flush=True)
                clear_toast(page)
                open_delete(page, "log_g")
                dlg_g = dialog(page)
                print("вопрос G:", json.dumps(dlg_g, ensure_ascii=False))
                check("G: HTML текстом", "<img" in dlg_g["message"], repr(dlg_g["message"]))
                check("G: нет узлов", dlg_g["images"] == 0, repr(dlg_g["images"]))
                check("G: нет XSS", not page.evaluate("() => !!window.__xss"), "XSS сработал")
                click_modal(page, ".pcm-btn-cancel")

                # 13. Список изменился: выбранный рейс исчез, встал соседний.
                print("ШАГ 13", flush=True)
                clear_toast(page)
                open_delete(page, "log_b")
                page.evaluate("""() => {
                  state.logs = state.logs.filter(l => l.id !== 'log_b');
                  state.logs.unshift({id:'log_new', truckId:'t2', truckName:'Вольво о456мн777',
                    volume:10, timeStr:'10:00', timestamp:Date.now(), shiftId:'shift_foreign',
                    createdBy:'Оператор Один', createdByEmail:'one@example.test', comment:''});
                }""")
                before_race = page.evaluate(SNAPSHOT)
                click_modal(page, ".pcm-btn-confirm")
                wait_pending(page)
                page.wait_for_timeout(400)
                race = page.evaluate(SNAPSHOT)
                print("список изменился:", json.dumps(race, ensure_ascii=False))
                check("гонка: без команд", len(race["submits"]) == len(before_race["submits"]),
                      repr(race["submits"][len(before_race["submits"]):]))
                check("гонка: сосед на месте", any(l["id"] == "log_new" for l in race["logs"]),
                      repr([l["id"] for l in race["logs"]]))
                check("гонка: ошибка", "Рейс не найден" in race["toast"], repr(race["toast"]))

                # 13б. Готовим машину для проверок версии: свои рейсы, чтобы
                # изменения не задевали уже проверенные записи.
                page.evaluate("""() => {
                  state.trucks.push({id:'t6', brand:'Камаз', number:'н555кк777', defaultVol:10});
                  const add = (id, extra) => state.logs.push(Object.assign({
                    id, truckId:'t6', truckName:'Камаз н555кк777', volume:10,
                    timeStr:'14:00', timestamp:new Date(2026,11,14,14,0,10).getTime(),
                    shiftId:'shift_foreign', createdBy:'Оператор Один',
                    createdByEmail:'one@example.test', comment:''}, extra || {}));
                  add('log_k1'); add('log_k2'); add('log_k3'); add('log_k4');
                  add('log_k5'); add('log_k6'); add('log_k7'); add('log_k8');
                  renderReport();
                }""")

                # 14. Запись изменили на месте, пока человек читал вопрос.
                # Подтверждение относилось к показанной версии (10 м³), а в
                # списке уже 14 м³ — это другой факт. Команда не уходит, человек
                # получает понятное предупреждение проверить запись заново,
                # ложного успеха нет.
                print("ШАГ 14", flush=True)
                clear_toast(page)
                open_delete(page, "log_k1")
                shown_k1 = dialog(page)["message"]
                check("изменён: показано 10 м³", "10 м³" in shown_k1, repr(shown_k1))
                page.evaluate("""() => {
                  const log = state.logs.find(l => l.id === 'log_k1');
                  log.volume = 14;
                }""")
                before_edit = page.evaluate(SNAPSHOT)
                click_modal(page, ".pcm-btn-confirm")
                wait_pending(page)
                page.wait_for_timeout(500)
                edited = page.evaluate(SNAPSHOT)
                edited_panel = error_panel(page)
                new_cmds = edited["submits"][len(before_edit["submits"]):]
                print("рейс изменён на месте:", json.dumps(edited, ensure_ascii=False))
                print("окно ошибки:", repr(edited_panel))
                check("изменён: без команды", not new_cmds, repr(new_cmds))
                check("изменён: предупреждение", "Рейс изменился" in edited_panel
                      and "повторите" in edited_panel, repr(edited_panel))
                check("изменён: что изменилось", "объём" in edited_panel
                      and "10 м³" in edited_panel and "14 м³" in edited_panel,
                      repr(edited_panel))
                check("изменён: без успеха", "удалён" not in edited["toast"],
                      repr(edited["toast"]))
                check("изменён: запись на месте", any(l["id"] == "log_k1" and l["volume"] == 14
                                                     for l in edited["logs"]),
                      repr([l for l in edited["logs"] if l["id"] == "log_k1"]))
                panel_box = page.evaluate("""() => {
                  const panel = document.getElementById('errorPanel');
                  if (!panel) return null;
                  const r = panel.getBoundingClientRect();
                  return {top:r.top,left:r.left,right:r.right,bottom:r.bottom,
                          width:innerWidth,height:innerHeight};
                }""")
                page.screenshot(path=str(SHOTS /
                                         "report-delete-changed-panel.png"),
                                clip={"x": 0, "y": 0, "width": 393, "height": 852})
                check("изменён: окно ошибки в экране", panel_box is not None
                      and panel_box["top"] >= 0 and panel_box["left"] >= 0
                      and panel_box["bottom"] <= panel_box["height"]
                      and panel_box["right"] <= panel_box["width"], repr(panel_box))
                close_error_panel(page)

                # 14б. Запись заменили новым объектом с тем же id и другим объёмом.
                print("ШАГ 14б", flush=True)
                clear_toast(page)
                open_delete(page, "log_k2")
                page.evaluate("""() => {
                  state.logs = state.logs.map(l => l.id === 'log_k2'
                    ? Object.assign({}, l, {volume: 14}) : l);
                }""")
                before_replace = page.evaluate(SNAPSHOT)
                click_modal(page, ".pcm-btn-confirm")
                wait_pending(page)
                page.wait_for_timeout(500)
                replaced = page.evaluate(SNAPSHOT)
                replace_cmds = replaced["submits"][len(before_replace["submits"]):]
                replace_panel = error_panel(page)
                check("замена объекта: без команды", not replace_cmds, repr(replace_cmds))
                check("замена объекта: предупреждение",
                      "Рейс изменился" in replace_panel, repr(replace_panel))
                check("замена объекта: запись на месте",
                      any(l["id"] == "log_k2" for l in replaced["logs"]),
                      repr([l["id"] for l in replaced["logs"]]))
                close_error_panel(page)

                # 14в. У записи сменилась смена — удалять её этой командой нельзя.
                print("ШАГ 14в", flush=True)
                clear_toast(page)
                open_delete(page, "log_k3")
                page.evaluate("""() => {
                  const log = state.logs.find(l => l.id === 'log_k3');
                  log.shiftId = 'shift_other';
                }""")
                before_shift = page.evaluate(SNAPSHOT)
                click_modal(page, ".pcm-btn-confirm")
                wait_pending(page)
                page.wait_for_timeout(400)
                shift_changed = page.evaluate(SNAPSHOT)
                shift_cmds = shift_changed["submits"][len(before_shift["submits"]):]
                shift_panel = error_panel(page)
                check("смена изменилась: без команды", not shift_cmds, repr(shift_cmds))
                check("смена изменилась: предупреждение",
                      "Рейс изменился" in shift_panel and "смена" in shift_panel,
                      repr(shift_panel))
                close_error_panel(page)

                # 14г. У записи сменилась машина.
                print("ШАГ 14г", flush=True)
                clear_toast(page)
                open_delete(page, "log_k4")
                page.evaluate("""() => {
                  const log = state.logs.find(l => l.id === 'log_k4');
                  log.truckId = 't2';
                }""")
                before_truck = page.evaluate(SNAPSHOT)
                click_modal(page, ".pcm-btn-confirm")
                wait_pending(page)
                page.wait_for_timeout(400)
                truck_changed = page.evaluate(SNAPSHOT)
                truck_cmds = truck_changed["submits"][len(before_truck["submits"]):]
                truck_panel = error_panel(page)
                check("машина изменилась: без команды", not truck_cmds, repr(truck_cmds))
                check("машина изменилась: предупреждение",
                      "Рейс изменился" in truck_panel and "машина" in truck_panel,
                      repr(truck_panel))
                close_error_panel(page)

                # 14д. У записи сменилось время.
                print("ШАГ 14д", flush=True)
                clear_toast(page)
                open_delete(page, "log_k5")
                page.evaluate("""() => {
                  const log = state.logs.find(l => l.id === 'log_k5');
                  log.timeStr = '15:00';
                }""")
                before_time = page.evaluate(SNAPSHOT)
                click_modal(page, ".pcm-btn-confirm")
                wait_pending(page)
                page.wait_for_timeout(400)
                time_changed = page.evaluate(SNAPSHOT)
                time_cmds = time_changed["submits"][len(before_time["submits"]):]
                time_panel = error_panel(page)
                check("время изменилось: без команды", not time_cmds, repr(time_cmds))
                check("время изменилось: предупреждение",
                      "Рейс изменился" in time_panel and "время" in time_panel,
                      repr(time_panel))
                close_error_panel(page)

                # 14е. Изменился ДРУГОЙ рейс — выбранный удаляется как обычно.
                print("ШАГ 14е", flush=True)
                clear_toast(page)
                open_delete(page, "log_k6")
                page.evaluate("""() => {
                  const other = state.logs.find(l => l.id === 'log_k7');
                  other.volume = 17;
                }""")
                before_other = page.evaluate(SNAPSHOT)
                click_modal(page, ".pcm-btn-confirm")
                wait_pending(page)
                page.wait_for_timeout(500)
                other_changed = page.evaluate(SNAPSHOT)
                other_cmds = other_changed["submits"][len(before_other["submits"]):]
                print("другой рейс изменён:", json.dumps(other_cmds, ensure_ascii=False))
                check("другой рейс: одна команда", len(other_cmds) == 1, repr(other_cmds))
                if len(other_cmds) == 1:
                    check("другой рейс: id", other_cmds[0].get("logId") == "log_k6",
                          repr(other_cmds[0]))
                    check("другой рейс: версия",
                          (other_cmds[0].get("expected") or {}).get("volume") == 10,
                          repr(other_cmds[0].get("expected")))

                # 14ж. Список переупорядочили, сама запись не менялась — удаление
                # проходит с прежней версией.
                print("ШАГ 14ж", flush=True)
                clear_toast(page)
                open_delete(page, "log_k8")
                page.evaluate("() => { state.logs = state.logs.slice().reverse(); }")
                before_order = page.evaluate(SNAPSHOT)
                click_modal(page, ".pcm-btn-confirm")
                wait_pending(page)
                page.wait_for_timeout(500)
                reordered = page.evaluate(SNAPSHOT)
                order_cmds = reordered["submits"][len(before_order["submits"]):]
                print("перестановка:", json.dumps(order_cmds, ensure_ascii=False))
                check("перестановка: одна команда", len(order_cmds) == 1, repr(order_cmds))
                if len(order_cmds) == 1:
                    check("перестановка: id", order_cmds[0].get("logId") == "log_k8",
                          repr(order_cmds[0]))
                    check("перестановка: версия",
                          (order_cmds[0].get("expected") or {}).get("volume") == 10,
                          repr(order_cmds[0].get("expected")))

                # 14и. Осознанный повтор: после предупреждения человек открывает
                # вопрос заново, видит 14 м³ и подтверждает — тогда команда уходит
                # именно с 14 м³.
                print("ШАГ 14и", flush=True)
                clear_toast(page)
                open_delete(page, "log_k1")
                repeat_dlg = dialog(page)
                check("повтор: показано 14 м³", "14 м³" in repeat_dlg["message"],
                      repr(repeat_dlg["message"]))
                before_repeat = page.evaluate(SNAPSHOT)
                click_modal(page, ".pcm-btn-confirm")
                wait_pending(page)
                page.wait_for_timeout(500)
                repeated = page.evaluate(SNAPSHOT)
                repeat_cmds = repeated["submits"][len(before_repeat["submits"]):]
                print("осознанный повтор:", json.dumps(repeat_cmds, ensure_ascii=False))
                check("повтор: одна команда", len(repeat_cmds) == 1, repr(repeat_cmds))
                if len(repeat_cmds) == 1:
                    check("повтор: id", repeat_cmds[0].get("logId") == "log_k1",
                          repr(repeat_cmds[0]))
                    check("повтор: версия 14",
                          (repeat_cmds[0].get("expected") or {}).get("volume") == 14,
                          repr(repeat_cmds[0].get("expected")))

                # 14к. Восстановленные архивные смены. Журнал показывает их рейсы
                # (core/09-reports.js:86), но getLogs() фильтрует по активной
                # смене. Раньше такие записи не попадали в «похожие»: две погрузки
                # одной машины в одну минуту с тем же объёмом давали одинаковый
                # вопрос. Теперь «похожие» берутся из всего видимого журнала, номер
                # рейса считается внутри своей смены, а совпавшие записи разных
                # смен различаются строкой смены.
                print("ШАГ 14к", flush=True)
                page.evaluate("""() => {
                  state.trucks.push({id:'t8', brand:'Газ', number:'с111сс777', defaultVol:10});
                  const ts=(h,m,s)=>new Date(2026,11,14,h,m,s).getTime();
                  const mk=(id,shiftId,timeStr,secs)=>({id, truckId:'t8',
                    truckName:'Газ с111сс777', volume:10, timeStr, timestamp:ts(9,0,secs),
                    shiftId, createdBy:'Оператор Один', createdByEmail:'one@example.test',
                    comment:''});
                  const active=[mk('log_w1','shift_foreign','09:00',10)];
                  // r1: две одинаковые погрузки (w2 и w5) внутри одной смены —
                  // различаются номером рейса; плюс третья в другое время.
                  const r1=[mk('log_w2','shift_r1','09:00',10), mk('log_w3','shift_r1','11:00',20),
                            mk('log_w5','shift_r1','09:00',10)];
                  // r2 и r3: две восстановленные смены одного объекта в один день,
                  // без сведений о типе, с одинаковым номером и количеством рейсов
                  // (по одной погрузке) — различитель только порядок в списке карточек.
                  const r2=[mk('log_w4','shift_r2','09:00',10)];
                  const r3=[mk('log_w6','shift_r3','09:00',10)];
                  state.logs.push(...active,...r1,...r2,...r3);
                  state.restoredShifts.push(
                    {shift:{id:'shift_r1', objectId:'o1', objectName:'Чужая смена', startDate:'2026-12-13'}, logs:r1, provenance:null},
                    {shift:{id:'shift_r2', objectId:'o1', objectName:'Чужая смена', startDate:'2026-12-12'}, logs:r2, provenance:null},
                    {shift:{id:'shift_r3', objectId:'o1', objectName:'Чужая смена', startDate:'2026-12-12'}, logs:r3, provenance:null});
                  renderReport();
                }""")

                def read_question(rid):
                    clear_toast(page)
                    open_delete(page, rid)
                    message = dialog(page)["message"]
                    click_modal(page, ".pcm-btn-cancel")
                    clear_toast(page)
                    return message

                q_w1 = read_question("log_w1")
                q_w2 = read_question("log_w2")
                q_w5 = read_question("log_w5")
                q_w4 = read_question("log_w4")
                q_w6 = read_question("log_w6")
                q_w3 = read_question("log_w3")
                print("вопрос W1:", json.dumps(q_w1, ensure_ascii=False))
                print("вопрос W2:", json.dumps(q_w2, ensure_ascii=False))
                print("вопрос W5:", json.dumps(q_w5, ensure_ascii=False))
                print("вопрос W4:", json.dumps(q_w4, ensure_ascii=False))
                print("вопрос W6:", json.dumps(q_w6, ensure_ascii=False))
                check("W1: смена активная", "Смена: активная" in q_w1, repr(q_w1))
                check("W1: номер своей смены", "Рейс № 1 из 1 этой машины" in q_w1, repr(q_w1))
                check("W2: восстановленная", "Смена: восстановленная от 2026-12-13" in q_w2,
                      repr(q_w2))
                check("W2: номер внутри своей смены", "Рейс № 1 из 3 этой машины" in q_w2,
                      repr(q_w2))
                check("W2: простой случай без номера смены", "смена №" not in q_w2, repr(q_w2))
                check("W5: второй номер той же смены",
                      "Рейс № 2 из 3 этой машины" in q_w5, repr(q_w5))
                check("W2 и W5 различаются", q_w2 != q_w5, repr([q_w2, q_w5]))
                check("W4: другая восстановленная",
                      "Смена: восстановленная от 2026-12-12" in q_w4, repr(q_w4))
                check("W4: номер смены в списке",
                      "смена № 1 из 2" in q_w4, repr(q_w4))
                check("W6: номер смены в списке",
                      "смена № 2 из 2" in q_w6, repr(q_w6))
                check("W4 и W6 различаются", q_w4 != q_w6, repr([q_w4, q_w6]))
                check("W1 и W2 различаются", q_w1 != q_w2, repr([q_w1, q_w2]))
                check("W2 и W4 различаются", q_w2 != q_w4, repr([q_w2, q_w4]))
                check("W3: без двойника", "11:00" in q_w3 and "Внёс" not in q_w3, repr(q_w3))

                # 14л. Направление рейса входит в версию (server reportVersion):
                # неизменные local/object проходят ровно одной командой, а переход
                # в default и правка названия объекта блокируются. Старая сверка
                # теряла label и на повторном снимке считала local/default
                # одинаковыми, поэтому неизменённый local ложно блокировался, а
                # настоящая смена направления могла уйти на удаление.
                print("ШАГ 14л", flush=True)
                page.evaluate("""() => {
                  state.trucks.push({id:'t9', brand:'КамАЗ', number:'у222уу777', defaultVol:10});
                  const ts=(h,m,s)=>new Date(2026,11,14,h,m,s).getTime();
                  const mk=(id,destination)=>({id, truckId:'t9', truckName:'КамАЗ у222уу777',
                    volume:10, timeStr:'16:00', timestamp:ts(16,0,10),
                    shiftId:'shift_foreign', destination, createdBy:'Оператор Один',
                    createdByEmail:'one@example.test', comment:''});
                  state.logs.push(mk('log_v1',{mode:'local'}),
                    mk('log_v2',{mode:'object',label:'Площадка А'}),
                    mk('log_v3',{mode:'local'}),
                    mk('log_v4',{mode:'object',label:'Площадка А'}),
                    mk('log_v5',{mode:'local'}));
                  renderReport();
                }""")

                def run_dest_case(rid, mutate, expect_command, expected_dest, msg_part):
                    clear_toast(page)
                    open_delete(page, rid)
                    shown = dialog(page)["message"]
                    if mutate:
                        page.evaluate(mutate, rid)
                    before = page.evaluate(SNAPSHOT)
                    click_modal(page, ".pcm-btn-confirm")
                    wait_pending(page)
                    page.wait_for_timeout(400)
                    after = page.evaluate(SNAPSHOT)
                    panel = error_panel(page)
                    cmds = after["submits"][len(before["submits"]):]
                    print(rid, "команды:", json.dumps(cmds, ensure_ascii=False),
                          "окно:", repr(panel))
                    if expect_command:
                        check(rid + ": одна команда", len(cmds) == 1, repr(cmds))
                        if len(cmds) == 1:
                            dest = (cmds[0].get("expected") or {}).get("destination")
                            check(rid + ": направление", dest == expected_dest, repr(dest))
                        check(rid + ": без предупреждения", not panel, repr(panel))
                    else:
                        check(rid + ": без команды", not cmds, repr(cmds))
                        check(rid + ": предупреждение", bool(msg_part) and msg_part in panel,
                              repr(panel))
                        check(rid + ": без успеха", "удалён" not in after["toast"],
                              repr(after["toast"]))
                        close_error_panel(page)
                    return shown

                run_dest_case("log_v1", None, True, {"mode": "local"}, None)
                run_dest_case("log_v2", None, True,
                              {"mode": "object", "label": "Площадка А"}, None)
                run_dest_case(
                    "log_v3",
                    """(id) => { state.logs.find(l => l.id === id).destination = {mode:'default'}; }""",
                    False, None, "направление: было по месту, стало по умолчанию")
                run_dest_case(
                    "log_v4",
                    """(id) => { state.logs.find(l => l.id === id).destination =
                        {mode:'object', label:'Площадка Б'}; }""",
                    False, None,
                    "название объекта: было «Площадка А», стало «Площадка Б»")
                run_dest_case(
                    "log_v5",
                    """(id) => { const at = state.logs.findIndex(l => l.id === id);
                        state.logs[at] = Object.assign({}, state.logs[at]); }""",
                    True, {"mode": "local"}, None)

                # 15. Отсутствующий id.
                print("ШАГ 15", flush=True)
                clear_toast(page)
                before_missing = page.evaluate(SNAPSHOT)
                start_delete(page, "log_missing")
                wait_pending(page)
                page.wait_for_timeout(300)
                missing = page.evaluate(SNAPSHOT)
                check("нет записи: без окна", not missing["dialogOpen"], "окно открылось")
                check("нет записи: без команд",
                      len(missing["submits"]) == len(before_missing["submits"]),
                      repr(missing["submits"][len(before_missing["submits"]):]))
                check("нет записи: ошибка", "Рейс не найден" in missing["toast"],
                      repr(missing["toast"]))
                check("нет записи: без успеха", "удалён" not in missing["toast"],
                      repr(missing["toast"]))

                # ===== Страница 2: базовая deleteLog без переопределения =====
                base_page = new_page(context)
                base_page.goto(base_url + BASE_PAGE, wait_until="domcontentloaded")
                base_page.wait_for_timeout(1500)
                base_setup = base_page.evaluate(FIXTURE)
                print("база:", json.dumps(base_setup, ensure_ascii=False))
                check("база: обработчик", base_setup["deleteLog"] == "function",
                      repr(base_setup["deleteLog"]))
                check("база: это base", base_setup["baseImpl"], "deleteLog всё ещё переопределён")

                clear_toast(base_page)
                open_delete(base_page, "log_d")
                base_dlg = dialog(base_page)
                print("база, вопрос D:", json.dumps(base_dlg, ensure_ascii=False))
                check("база: действие", base_dlg["message"].startswith("Удалить рейс из журнала?"),
                      repr(base_dlg["message"]))
                check("база: тот же текст", base_dlg["message"] == dlg_d["message"],
                      repr([base_dlg["message"], dlg_d["message"]]))
                click_modal(base_page, ".pcm-btn-confirm")
                wait_modal(base_page, "Войти в смену?")
                click_modal(base_page, ".pcm-btn-confirm")
                base_page.evaluate("() => window.__deletePending")
                base_page.wait_for_timeout(500)
                base_ok = base_page.evaluate(SNAPSHOT)
                print("база, удаление D:", json.dumps(base_ok, ensure_ascii=False))
                check("база: одна команда", len(base_ok["submits"]) == 1, repr(base_ok["submits"]))
                if len(base_ok["submits"]) == 1:
                    check("база: id", base_ok["submits"][0].get("logId") == "log_d",
                          repr(base_ok["submits"][0]))
                check("база: без ложного успеха", "удалён" not in base_ok["toast"],
                      repr(base_ok["toast"]))

                # Отсутствие записи в базовой функции. Раньше (BASE) база
                # спрашивала «Удалить?», а потом молча ничего не делала: ни
                # ошибки, ни команды. Теперь, как и рабочая функция, она находит
                # запись до вопроса: окна нет, есть понятная ошибка «Рейс не
                # найден», команд нет, ложного успеха нет.
                clear_toast(base_page)
                before_base_missing = base_page.evaluate(SNAPSHOT)
                start_delete(base_page, "log_missing")
                wait_pending(base_page)
                base_page.wait_for_timeout(300)
                base_missing = base_page.evaluate(SNAPSHOT)
                print("база, нет записи:", json.dumps(base_missing, ensure_ascii=False))
                check("база нет записи: без окна", not base_missing["dialogOpen"],
                      "окно открылось без записи")
                check("база нет записи: без команд",
                      len(base_missing["submits"]) == len(before_base_missing["submits"]),
                      repr(base_missing["submits"][len(before_base_missing["submits"]):]))
                check("база нет записи: ошибка", "Рейс не найден" in base_missing["toast"],
                      repr(base_missing["toast"]))
                check("база нет записи: без успеха", "удалён" not in base_missing["toast"],
                      repr(base_missing["toast"]))

                # Изменение в базовой реализации: то же правило — показанную
                # версию не подменяют.
                clear_toast(base_page)
                open_delete(base_page, "log_c")
                base_shown = dialog(base_page)["message"]
                base_page.evaluate("""() => {
                  const log = state.logs.find(l => l.id === 'log_c');
                  log.volume = 14;
                }""")
                before_base_edit = base_page.evaluate(SNAPSHOT)
                click_modal(base_page, ".pcm-btn-confirm")
                wait_pending(base_page)
                base_page.wait_for_timeout(400)
                base_edited = base_page.evaluate(SNAPSHOT)
                base_edit_cmds = base_edited["submits"][len(before_base_edit["submits"]):]
                print("база, рейс изменён:", json.dumps(base_edit_cmds, ensure_ascii=False))
                base_edit_panel = error_panel(base_page)
                check("база изменён: показано 10 м³", "10 м³" in base_shown, repr(base_shown))
                check("база изменён: без команды", not base_edit_cmds, repr(base_edit_cmds))
                check("база изменён: предупреждение",
                      "Рейс изменился" in base_edit_panel, repr(base_edit_panel))
                close_error_panel(base_page)

                # ===== Страница 3: запись изменилась, пока открыт вопрос о входе
                # в чужую смену. Здесь работает только проверка в NAS-действии:
                # своя проверка deleteLog уже прошла, а вход в смену — второе
                # ожидание перед построением expected.
                race_page = new_page(context)
                race_page.goto(base_url + PAGE, wait_until="domcontentloaded")
                race_page.wait_for_timeout(1500)
                race_setup = race_page.evaluate(FIXTURE)
                check("гонка входа: чужая смена", race_setup["required"],
                      repr(race_setup))
                clear_toast(race_page)
                open_delete(race_page, "log_a")
                race_shown = dialog(race_page)["message"]
                check("гонка входа: показано 10 м³", "10 м³" in race_shown, repr(race_shown))
                click_modal(race_page, ".pcm-btn-confirm")
                wait_modal(race_page, "Войти в смену?")
                race_page.evaluate("""() => {
                  const log = state.logs.find(l => l.id === 'log_a');
                  log.volume = 14;
                }""")
                before_race_join = race_page.evaluate(SNAPSHOT)
                click_modal(race_page, ".pcm-btn-confirm")
                wait_pending(race_page)
                race_page.wait_for_timeout(500)
                race_join = race_page.evaluate(SNAPSHOT)
                race_join_cmds = race_join["submits"][len(before_race_join["submits"]):]
                print("гонка входа:", json.dumps(race_join_cmds, ensure_ascii=False))
                check("гонка входа: вошёл один раз", race_join["joins"] == 1
                      and race_join["member"], repr([race_join["joins"], race_join["member"]]))
                race_join_panel = error_panel(race_page)
                check("гонка входа: без команды", not race_join_cmds, repr(race_join_cmds))
                check("гонка входа: предупреждение",
                      "Рейс изменился" in race_join_panel, repr(race_join_panel))
                check("гонка входа: без успеха", "удалён" not in race_join["toast"],
                      repr(race_join["toast"]))
                check("гонка входа: запись на месте",
                      any(l["id"] == "log_a" for l in race_join["logs"]),
                      repr([l["id"] for l in race_join["logs"]]))

                # 17б. Направление изменилось, пока открыт вопрос о входе в чужую
                # смену (второе ожидание). Запись была local, стала default: по
                # старым снимкам оба значения сходились к default, и удаление
                # уходило по чужой версии. Теперь сверка видит смену направления.
                race2_page = new_page(context)
                race2_page.goto(base_url + PAGE, wait_until="domcontentloaded")
                race2_page.wait_for_timeout(1500)
                race2_page.evaluate(FIXTURE)
                race2_page.evaluate("""() => {
                  state.logs.find(l => l.id === 'log_a').destination = {mode:'local'};
                  renderReport();
                }""")
                clear_toast(race2_page)
                open_delete(race2_page, "log_a")
                race2_shown = dialog(race2_page)["message"]
                check("гонка направления: вопрос про рейс",
                      race2_shown.startswith("Удалить рейс из журнала?")
                      and "Мерседес к123хм199" in race2_shown, repr(race2_shown))
                before_race2 = race2_page.evaluate(SNAPSHOT)
                click_modal(race2_page, ".pcm-btn-confirm")
                race2_page.wait_for_timeout(250)
                # В рабочей версии окно входа появляется: запись ещё не менялась.
                # В BASE сверка ложно срабатывала сразу (снимок терял local), и
                # окна входа не было — это тоже провал, но ниже он виден по
                # отсутствию строки «направление» в предупреждении.
                race2_join = race2_page.evaluate("() => !!document.querySelector('.pcm-overlay')")
                if race2_join:
                    race2_page.evaluate("""() => {
                      state.logs.find(l => l.id === 'log_a').destination = {mode:'default'};
                    }""")
                    click_modal(race2_page, ".pcm-btn-confirm")
                    wait_pending(race2_page)
                    race2_page.wait_for_timeout(500)
                race2 = race2_page.evaluate(SNAPSHOT)
                race2_panel = error_panel(race2_page)
                race2_cmds = race2["submits"][len(before_race2["submits"]):]
                print("гонка направления:", json.dumps(race2_cmds, ensure_ascii=False),
                      repr(race2_panel))
                check("гонка направления: без команды", not race2_cmds, repr(race2_cmds))
                check("гонка направления: предупреждение",
                      "направление" in race2_panel
                      and "по месту" in race2_panel and "по умолчанию" in race2_panel,
                      repr(race2_panel))
                check("гонка направления: без успеха", "удалён" not in race2["toast"],
                      repr(race2["toast"]))
                check("гонка направления: запись на месте",
                      any(l["id"] == "log_a" for l in race2["logs"]),
                      repr([l["id"] for l in race2["logs"]]))

                # Предел 30×20.
                for name, snap in (("страница 1", missing), ("страница 2", base_missing),
                                   ("страница 3", race_join)):
                    per = {}
                    for log in snap["logs"]:
                        per[log["truckId"]] = per.get(log["truckId"], 0) + 1
                    check("предел " + name, len(per) <= MAX_TRUCKS
                          and max(per.values()) <= MAX_TRIPS, repr(per))

                if external:
                    failures.append("внешние запросы: " + repr(external[:5]))
                if failed_requests:
                    failures.append("неудачные запросы: " + repr(failed_requests[:5]))
                if console_errors:
                    failures.append("ошибки консоли: " + repr(console_errors[:5]))
                if errors:
                    failures.append("ошибки страницы: " + repr(errors[:5]))
            finally:
                browser.close()
    finally:
        server.shutdown()

    print("ИТОГ:", "OK" if not failures else "ОШИБКИ")
    for failure in failures:
        print(" -", failure)
    raise SystemExit(1 if failures else 0)


if __name__ == "__main__":
    main()
