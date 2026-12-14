#!/usr/bin/env python3
"""Chromium-регрессия аудита 106, пункт 16: одно чтение офлайн-журнала на обход.

Требование плана: `features/offline-feedback.js`, `core/15-shifts.js` — одно
чтение журнала на обход смены; сравнить отметки при добавлении, повторе и
снятии ожидания.

Почему браузер, а не только `node --test`: здесь настоящий `setInterval`
(тик раз в секунду), настоящий `MutationObserver` на списке карточек и
настоящие классы `offline-pending` в DOM. Node-тест
(`offline-journal-single-read.test.mjs`) держит форму решения и точный счёт
чтений на снимке; здесь тот же критерий проверяется на живом приложении.

Что измеряется (предел сценария 30 машин × 20 видимых рейсов на машину,
включая ожидающие погрузки в `getLogs()`):
  * J1 — один тик таймера `markOfflineCards` на 30 карточках: ровно ОДНО
    чтение ключа журнала (BASE — 30). Счётчик стоит на настоящем
    `Storage.prototype.getItem` и считает только ключ журнала.
  * J2 — одна мутация списка (перестановка существующей карточки, без 31-й):
    одно чтение на обход (BASE — по числу карточек). Измеритель включается до
    мутации в том же вызове, а чтение обязано прийти в окне наблюдателя, а не
    от следующего тика таймера.
  * J4–J7 — отметки `offline-pending` появляются, не мигают при повторе и
    снимаются на НУЖНОЙ машине: добавление записи ≤1,2 с, повтор без мигания,
    снятие ожидания ≤1,2 с, запись чужой смены не даёт класса.
  * Пустой и нечитаемый журнал (контракт п.9): пусто — ноль отметок; нечитаемо
    — отмечены все машины, исходные байты не перезаписаны, счётчик даёт
    сентинел, лишних ошибок консоли нет (не-массив — валидный JSON, продукт
    его не печатает в console.error).
  * Скрытие и добавление карточки, 1 машина из 30, `getLogs()` по-прежнему
    подмешивает локальную неподтверждённую погрузку.
  * 0 `pageerror`, 0 ошибок консоли за весь тест, внешние запросы
    заблокированы и записаны, машин ≤ 30, рейсов на машину ≤ 20 по
    фактическому `getLogs()`, а не только по `state.logs`.

Лимит 30×20 соблюдается и в самой фикстуре: машинам t1..t20 и t25, у которых
появляются ожидающие погрузки, заранее оставлено место — 19 сохранённых рейсов
плюс не больше одной ожидающей. Размеры по каждой машине и смене проверяются
до наполнения и до каждой записи журнала; отрицательный контроль старого
плана (600 сохранённых + 20 ожидающих = 620, 21 на машину) считается только
по агрегированным числам до установки стенда.

Режимы:
  * по умолчанию — текущие исходники (`core` пересобран из `modules.json`,
    `offline-feedback` взят из исходника). Сборка НЕ выполняется: подмена
    живёт только в ответе локального http-сервера, файлы не пишутся.
  * `--from DIR` — взять `core/15-shifts.js` и `features/offline-feedback.js`
    из каталога DIR (например, копии BASE через `git show`), чтобы получить
    RED на неизменённом продукте. Оба обязательных файла в DIR должны быть:
    молча подставлять текущий вместо BASE запрещено.

Окно: локально — видимое на `DISPLAY=:99` (правило сервера), в CI
(`CI`/`GITHUB_ACTIONS` = `1`/`true`) — headless. Песочница Chromium включена
всегда; отключать её (`PLAYWRIGHT_CHROMIUM_SANDBOX=0`) нельзя.

Запуск:
  DISPLAY=:99 python3 tests/global/offline-journal-single-read-browser.py
  DISPLAY=:99 python3 tests/global/offline-journal-single-read-browser.py --from /tmp/opencode/modernization-30x20/task-16-logs/base
Код возврата: 0 — все сценарии совпали с ожиданием, 1 — есть провалы.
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
TRUCKS = 30
TRIPS = 20
PENDING = 20            # ожидающих погрузок в журнале: t1..t20
EXTRA_PENDING_TRUCK = 25  # ещё одна ожидающая погрузка появляется в S3
RESERVED_PENDING = tuple(range(1, PENDING + 1)) + (EXTRA_PENDING_TRUCK,)
SETTLE_MS = 1200        # таймер обхода — раз в секунду, допуск 1,2 с
TICK_BURST_MS = 4000    # ожидание тика таймера в измерителе
MUTATION_BURST_MS = 250  # окно мутации короче периода таймера (1 с)
MUTATION_WINDOW_MS = 100  # чтение от MutationObserver приходит в микрозадаче
FROM_REQUIRED = ("core/15-shifts.js", "features/offline-feedback.js")


def saved_trips(n):
    """Сохранённых рейсов на машину: место под ожидающую загрузку оставлено."""
    return TRIPS - 1 if n in RESERVED_PENDING else TRIPS


def saved_map():
    return {"t%d" % n: saved_trips(n) for n in range(1, TRUCKS + 1)}


SAVED = saved_map()
SAVED_TOTAL = sum(SAVED.values())


def base_pending_ops():
    return [{"id": "op%d" % i, "truckId": "t%d" % i, "shiftId": "s",
             "status": "pending", "type": "load", "volume": 12,
             "createdAt": i, "actor": "Админ", "email": "a@b"}
            for i in range(1, PENDING + 1)]


def limits_summary(saved, ops, dom_cards):
    """Агрегированные размеры по каждой машине и смене (без DOM-данных)."""
    per = {}
    saved_total = 0
    for t, c in saved.items():
        per.setdefault("s", {})[t] = per.setdefault("s", {}).get(t, 0) + c
        saved_total += c
    pending_total = 0
    for op in ops:
        if op.get("status") != "pending":
            continue
        pending_total += 1
        sh = op.get("shiftId") or "s"
        t = op.get("truckId")
        per.setdefault(sh, {})[t] = per.setdefault(sh, {}).get(t, 0) + 1
    violations = []
    for sh, trucks in per.items():
        if len(trucks) > TRUCKS:
            violations.append("смена %s: машин %d > %d" % (sh, len(trucks), TRUCKS))
        for t, c in trucks.items():
            if c > TRIPS:
                violations.append("смена %s машина %s: рейсов %d > %d"
                                  % (sh, t, c, TRIPS))
    if dom_cards > TRUCKS:
        violations.append("карточек в DOM %d > %d" % (dom_cards, TRUCKS))
    max_trips = max((c for trucks in per.values() for c in trucks.values()), default=0)
    return {"machines": len(per.get("s", {})), "savedLogs": saved_total,
            "pending": pending_total, "visibleTotal": saved_total + pending_total,
            "maxTripsPerMachine": max_trips, "domCards": dom_cards,
            "violations": violations}


def require_limits(label, saved, ops, dom_cards):
    summary = limits_summary(saved, ops, dom_cards)
    if summary["violations"]:
        raise SystemExit("лимит 30×20 нарушен до записи (%s): %s"
                         % (label, "; ".join(summary["violations"])))
    return summary


def limits_block(st):
    gl = st["getLogs"]
    return {"machines": st["machines"], "maxTrips": gl["maxTrips"],
            "getLogsTotal": gl["total"], "pending": gl["pending"],
            "stateLogs": st["stateLogs"], "domCards": st["domCards"],
            "over": gl["over"]}


FIX = """(() => {
  try{localStorage.clear();}catch(e){}
  currentUid='u1';
  // Игровые монеты не должны читать журнал в окне замера.
  currentUserStatus='';
  hasPermission=()=>true; hasTabAccess=()=>true; permissionsLoaded=true;
  document.body.setAttribute('data-perms-ready','1');
  const overlay=document.getElementById('authOverlay'); if(overlay) overlay.style.display='none';
  settings.cycleMinutes=15;
  settings.holdArrive=0.5; settings.holdLoad=0.5; settings.holdTtn=0.5;
  settings.holdNoReturn=0.5; settings.holdVib=0;
  isScrolling=false; touchStartY=0; touchStartX=0;
  state.shift={id:'s',objectId:'o',objectName:'Объект',startDate:'13.12.2026'};
  state.trucks=[]; state.logs=[]; state.truckStatus={};
  const saved=__SAVED__;
  const base=Date.now()-30*24*3600000;
  for(let n=1;n<=30;n++){
    state.trucks.push({id:'t'+n,brand:'Мерседес '+n,number:'к'+String(100+n)+'хм199',
      defaultVol:12,isGAI:n===2});
    for(let i=0;i<saved['t'+n];i++){
      state.logs.push({id:'l'+n+'_'+i,truckId:'t'+n,volume:12,isGAI:n===2,
        timestamp:base+n*60000+i*1000,shiftId:'s'});
    }
    state.truckStatus['t'+n]={onLine:true,shiftId:'s',cycleRevision:1,ttnRevision:0};
  }
  // Журнал: 20 ожидающих погрузок на t1..t20 своей смены. Пишем напрямую в
  // localStorage: цель — не проверить запись (это п.9), а чтение.
  const ops=__OPS__;
  localStorage.setItem(offlineJournalKey(),JSON.stringify(ops));
  window.__lineAnimating=false; window.__linePendingRender=false;
  document.querySelectorAll('.container').forEach(x=>x.style.display='block');
  document.querySelectorAll('.tab-content').forEach(x=>x.classList.remove('active'));
  const tab=document.getElementById('tab-line');
  if(tab){tab.classList.add('active');tab.style.display='block';
    document.querySelectorAll('.tab-content').forEach(x=>{if(x!==tab)x.style.display='none';});}
  renderLine();
  return true;
})()"""

# Измеритель: счётчик настоящих чтений ключа журнала + «всплеск».
# Всплеск — все чтения одной синхронной работы (тик таймера или пакет мутаций):
# между чтениями одного прохода нет пауз, поэтому 120 мс тишины закрывают замер.
# Чтения делятся по месту вызова: `pass` — только из обхода карточек
# (`markOfflineCards`), `total` — все чтения ключа за окно. Индикатор связи
# (`getSyncStatus`) тоже читает счётчик очереди, но к обходу карточек он
# отношения не имеет, поэтому критерий п.16 считается по `pass`.
# Для мутации измеритель запускается ДО изменения DOM в том же вызове и
# запоминает момент мутации: чтение в окне `MUTATION_WINDOW_MS` — это
# срабатывание MutationObserver, а не следующий тик таймера (1 с).
INSTRUMENT = """(() => {
  if(window.__jr&&window.__jr.installed)return true;
  const self={
    key:offlineJournalKey(), installed:true, waiting:false, pass:0, total:0,
    timer:0, resolve:null, reads:[], mutationAt:0, burstAt:0, lastPassAt:0,
    done(){
      if(!this.waiting)return;
      this.waiting=false; clearTimeout(this.timer);
      const out={pass:this.pass,total:this.total,reads:this.reads.slice()};
      this.pass=0; this.total=0; this.reads=[];
      const resolve=this.resolve; this.resolve=null;
      if(resolve)resolve(out);
    },
    burst(timeout){
      const me=this;
      return new Promise(resolve=>{
        me.pass=0; me.total=0; me.reads=[]; me.mutationAt=0;
        me.burstAt=performance.now(); me.waiting=true; me.resolve=resolve;
        me.timer=setTimeout(()=>me.done(), timeout||4000);
      });
    }
  };
  const proto=Storage.prototype, orig=proto.getItem;
  proto.getItem=function(k){
    const value=orig.apply(this,arguments);
    if(k===self.key){
      const now=performance.now();
      let stack='';
      try{stack=new Error().stack||'';}catch(e){}
      const fromPass=stack.indexOf('markOfflineCards')>=0;
      if(fromPass)self.lastPassAt=now;
      if(self.waiting){
        self.total++;
        if(fromPass){
          self.pass++;
          self.reads.push({passAt:now,
            sinceMutation:self.mutationAt?now-self.mutationAt:null,
            sinceBurst:now-self.burstAt});
        }
        clearTimeout(self.timer);
        self.timer=setTimeout(()=>self.done(),120);
      }
    }
    return value;
  };
  window.__jr=self;
  return true;
})()"""

# Только DOM и отметки: без чтения журнала и без getLogs(), чтобы опрос
# ожидания (особенно S8) не менял наблюдаемое состояние продукта.
DOM_PROBE = """(() => {
  const cards=Array.from(document.querySelectorAll('.truck-card[data-truck-id]'));
  const list=document.getElementById('trucksLineList');
  const inList=new Set(list?Array.from(list.querySelectorAll('.truck-card[data-truck-id]')):[]);
  const flags={};
  cards.forEach(c=>{flags[c.dataset.truckId]=c.classList.contains('offline-pending');});
  const key=offlineJournalKey();
  return {count:cards.length,listCount:inList.size,flags,key,
    outside:cards.filter(c=>!inList.has(c)).map(c=>c.dataset.truckId)};
})()"""

# Агрегированные размеры через фактический getLogs() (с ожидающими текущей
# смены), а не только state.logs. Вызывается только в шагах вне измерителя.
STATS_PROBE = """(() => {
  const logs=getLogs();
  const per={};
  let pending=0;
  logs.forEach(l=>{
    per[l.truckId]=(per[l.truckId]||0)+1;
    if(l.offlinePending)pending++;
  });
  const counts=Object.values(per);
  const maxTrips=counts.length?Math.max(...counts):0;
  const over=Object.keys(per).filter(t=>per[t]>__TRIPS__)
    .map(t=>({truckId:t,trips:per[t]}));
  const machines=Object.keys(state.truckStatus||{})
    .filter(id=>state.truckStatus[id]&&state.truckStatus[id].onLine===true).length;
  const cards=document.querySelectorAll('.truck-card[data-truck-id]').length;
  const listCards=document.querySelectorAll('#trucksLineList .truck-card[data-truck-id]').length;
  return {getLogs:{total:logs.length,maxTrips,pending,
      trucksWithTrips:Object.keys(per).length,over},
    stateLogs:(state.logs||[]).length,machines,domCards:cards,listCards,
    shiftId:(state.shift&&state.shift.id)||null};
})()""".replace("__TRIPS__", str(TRIPS))


def build_id():
    return json.loads((APP / "build-manifest.json").read_text())["version"]


def pick(rel, base_dir):
    """Исходник из DIR (копия BASE) или текущий."""
    if base_dir:
        candidate = Path(base_dir) / rel
        if candidate.is_file():
            return candidate.read_text()
        if rel in FROM_REQUIRED:
            raise SystemExit(
                "в --from %s нет обязательного файла %s — текущий вместо BASE не подставляем"
                % (base_dir, rel))
    return (SOURCE / rel).read_text()


def source_page(base_dir=None):
    """Страница, где core и offline-feedback собраны из исходников.

    Сборка не выполняется и файлы не пишутся: подмена живёт только в ответе
    локального http-сервера.
    """
    if base_dir:
        for rel in FROM_REQUIRED:
            if not (Path(base_dir) / rel).is_file():
                raise SystemExit(
                    "в --from %s нет обязательного файла %s — текущий вместо BASE не подставляем"
                    % (base_dir, rel))
    html = (ROOT / "index-working-test.html").read_text()
    core_tag = re.search(
        r'<script[^>]*src="\./working-test/build/[0-9a-f]+/core\.js"[^>]*></script>',
        html)
    if not core_tag:
        raise SystemExit("в index-working-test.html не найден тег модуля core")
    fb_tag = re.search(
        r'<script[^>]*src="\./working-test/build/[0-9a-f]+/offline-feedback\.js"[^>]*></script>',
        html)
    if not fb_tag:
        raise SystemExit("в index-working-test.html не найден тег offline-feedback")
    spec = json.loads((APP / "modules.json").read_text())
    core = next((m for m in spec["modules"] if m["name"] == "core"), None)
    if not core or "sources" not in core:
        raise SystemExit("в modules.json модуль core собран не из sources")
    core_body = "".join(pick(rel, base_dir) for rel in core["sources"])
    fb_body = pick("features/offline-feedback.js", base_dir)
    for body in (core_body, fb_body):
        if "</script" in body:
            raise SystemExit("в исходниках есть '</script' — inline-подмена невозможна")
    print("РЕЖИМ: исходники" + (" из " + str(base_dir) if base_dir else ""),
          "(сборка", build_id() + ")")
    return (html.replace(core_tag.group(0), "<script>\n" + core_body + "\n</script>")
                .replace(fb_tag.group(0), "<script>\n" + fb_body + "\n</script>"))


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
    parser.add_argument("--from", dest="from_dir", default=None,
                        help="каталог с core/15-shifts.js и features/offline-feedback.js "
                             "(например, копии BASE)")
    parser.add_argument("--headed", action="store_true", help="показать окно браузера")
    parser.add_argument("--headless", action="store_true", help="без окна")
    parser.add_argument("--chromium", default=None, help="путь к исполняемому файлу Chromium")
    parser.add_argument("--json", default=None, help="куда сохранить измерения (JSON)")
    args = parser.parse_args()

    # Лимит 30×20 проверяется ДО создания линии — только агрегированные числа.
    s0_ops = base_pending_ops()
    s0_plan = require_limits("S0-план", SAVED, s0_ops, TRUCKS)
    old_saved = {"t%d" % n: TRIPS for n in range(1, TRUCKS + 1)}
    old_plan = limits_summary(old_saved, s0_ops, TRUCKS)
    if not old_plan["violations"]:
        raise SystemExit("отрицательный контроль лимитов не поймал старый план")
    limit_control = {
        "oldPlan": {k: old_plan[k] for k in
                    ("machines", "savedLogs", "pending", "visibleTotal",
                     "maxTripsPerMachine", "domCards")},
        "oldViolations": len(old_plan["violations"]),
        "oldViolationSample": old_plan["violations"][:2],
        "newPlan": {k: s0_plan[k] for k in
                    ("machines", "savedLogs", "pending", "visibleTotal",
                     "maxTripsPerMachine", "domCards")},
        "reservedTrucks": sorted(RESERVED_PENDING),
    }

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
    print("ПЕСОЧНИЦА Chromium:", "включена" if sandbox else "ВЫКЛЮЧЕНА")
    print("ЛИМИТЫ: старый план", json.dumps(limit_control["oldPlan"], ensure_ascii=False),
          "нарушений", limit_control["oldViolations"],
          "| новый план", json.dumps(limit_control["newPlan"], ensure_ascii=False))

    fix_js = (FIX.replace("__SAVED__", json.dumps(SAVED, ensure_ascii=False))
                 .replace("__OPS__", json.dumps(s0_ops, ensure_ascii=False)))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0),
                                             make_handler(source_page(args.from_dir)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = "http://127.0.0.1:%d" % server.server_port

    failures, results = [], {}
    external = []
    page_errors, console_errors, failed_requests = [], [], []

    def check(name, ok, message):
        if not ok:
            failures.append(name + ": " + message)

    def burst(page, timeout=TICK_BURST_MS):
        """Один «всплеск» чтений журнала: pass — из обхода карточек, total — все."""
        return page.evaluate("(t) => window.__jr.burst(t)", timeout)

    def probe(page):
        return page.evaluate(DOM_PROBE)

    def stats(page):
        return page.evaluate(STATS_PROBE)

    def ids(numbers):
        return ["t%d" % n for n in numbers]

    def wait_flags(page, expected_ids, timeout=SETTLE_MS):
        """Ждём, пока набор отмеченных машин совпадёт с ожиданием (только DOM)."""
        waited = 0
        while waited <= timeout:
            p = probe(page)
            got = sorted(k for k, v in p["flags"].items() if v)
            if got == sorted(expected_ids):
                return True, waited
            page.wait_for_timeout(50)
            waited += 50
        return False, waited

    def write_journal(page, ops, label):
        require_limits(label, SAVED, ops, TRUCKS)
        page.evaluate("(items) => localStorage.setItem(offlineJournalKey(), JSON.stringify(items))",
                      ops)

    def wait_class(page, truck, expected, timeout=SETTLE_MS):
        """Ждём появления/снятия класса на карточке (таймер обхода — 1 с)."""
        waited = 0
        while waited <= timeout:
            p = probe(page)
            if p["flags"].get(truck) is expected:
                return True, waited
            page.wait_for_timeout(50)
            waited += 50
        return False, waited

    def wait_fresh_tick(page, timeout=1600):
        """Дождаться только что прошедшего тика, чтобы следующий был через ~1 с."""
        prev = page.evaluate("() => window.__jr.lastPassAt")
        waited = 0
        while waited < timeout:
            page.wait_for_timeout(20)
            waited += 20
            cur = page.evaluate("() => window.__jr.lastPassAt")
            if cur != prev:
                return True, waited
        return False, waited

    def mutation_metrics(m):
        in_window = [r for r in m.get("reads", [])
                     if r.get("sinceMutation") is not None
                     and r["sinceMutation"] <= MUTATION_WINDOW_MS]
        return {"mutationReads": len(in_window),
                "sinceMutationMs": (round(in_window[0]["sinceMutation"], 1)
                                    if in_window else None)}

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
                page.on("pageerror", lambda e: page_errors.append(str(e)))
                page.on("console",
                        lambda m: console_errors.append(m.text) if m.type == "error" else None)
                page.on("requestfailed",
                        lambda r: failed_requests.append("%s %s" % (r.url, r.failure)))
                page.goto(base_url + PAGE_PATH, wait_until="domcontentloaded")
                page.wait_for_timeout(2500)
                page.evaluate(fix_js)
                page.wait_for_timeout(300)
                if page.evaluate(INSTRUMENT) is not True:
                    raise SystemExit("измеритель не установился")
                external_boot = list(external)
                del external[:]

                # ===== S0: линия, предел сценария, стартовые отметки =====
                ok, waited = wait_flags(page, ids(range(1, PENDING + 1)))
                s0_dom = probe(page)
                s0 = stats(page)
                results["S0"] = {"count": s0_dom["count"], "listCount": s0_dom["listCount"],
                                 "limits": limits_block(s0), "key": s0_dom["key"],
                                 "outside": s0_dom["outside"], "settled": ok,
                                 "waitedMs": waited,
                                 "flagged": sorted(k for k, v in s0_dom["flags"].items() if v)}
                check("S0", s0_dom["count"] == TRUCKS,
                      "на линии %d карточек вместо %d" % (s0_dom["count"], TRUCKS))
                check("S0", s0["machines"] <= TRUCKS
                      and s0["getLogs"]["maxTrips"] <= TRIPS
                      and not s0["getLogs"]["over"],
                      "сценарий вышел за предел 30×20 по getLogs: %r" % limits_block(s0))
                check("S0", s0["getLogs"]["total"] == SAVED_TOTAL + PENDING
                      and s0["getLogs"]["pending"] == PENDING
                      and s0["stateLogs"] == SAVED_TOTAL
                      and s0["domCards"] == TRUCKS,
                      "стартовые размеры не совпали с планом: %r" % limits_block(s0))
                check("S0", ok, "стартовые отметки не совпали с журналом: %r"
                      % results["S0"]["flagged"][:6])

                # ===== S1 (J1): один тик таймера — одно чтение журнала =====
                tick = burst(page)
                results["S1"] = {"readsPerTick": tick["pass"], "totalReads": tick["total"]}
                check("S1", tick["pass"] == 1,
                      "один тик markOfflineCards на %d карточках прочитал журнал "
                      "%d раз вместо одного" % (TRUCKS, tick["pass"]))

                # ===== S2 (J2): перестановка существующей карточки — одно чтение =====
                synced, sync_waited = wait_fresh_tick(page)
                mutation = page.evaluate("""(timeout) => {
                  const jr=window.__jr;
                  const list=document.getElementById('trucksLineList');
                  const ids=()=>Array.from(list.children)
                    .filter(c=>c.dataset&&c.dataset.truckId)
                    .map(c=>c.dataset.truckId);
                  const before=ids();
                  const promise=jr.burst(timeout);
                  jr.mutationAt=performance.now();
                  const cards=Array.from(list.children)
                    .filter(c=>c.dataset&&c.dataset.truckId);
                  const moved=cards[cards.length-1];
                  list.insertBefore(moved, list.firstChild);
                  const after=ids();
                  return promise.then(r=>({...r,before,after,moved:moved.dataset.truckId}));
                }""", MUTATION_BURST_MS)
                mm = mutation_metrics(mutation)
                results["S2"] = {"readsPerMutation": mutation["pass"],
                                 "totalReads": mutation["total"],
                                 "mutationReads": mm["mutationReads"],
                                 "sinceMutationMs": mm["sinceMutationMs"],
                                 "orderChanged": mutation["before"] != mutation["after"],
                                 "cardsBefore": len(mutation["before"]),
                                 "cardsAfter": len(mutation["after"]),
                                 "moved": mutation["moved"],
                                 "tickSynced": synced, "tickSyncMs": sync_waited}
                check("S2", synced,
                      "не дождались свежего тика таймера перед мутацией за %d мс" % sync_waited)
                check("S2", mutation["before"] != mutation["after"]
                      and len(mutation["before"]) == TRUCKS
                      and len(mutation["after"]) == TRUCKS
                      and mutation["moved"] in mutation["before"]
                      and "t99" not in mutation["after"],
                      "мутация не переставила существующую карточку: %r -> %r"
                      % (mutation["before"][:3], mutation["after"][:3]))
                check("S2", mutation["pass"] == 1,
                      "одна мутация списка (%d карточек) прочитала журнал %d раз "
                      "вместо одного" % (TRUCKS, mutation["pass"]))
                check("S2", mm["mutationReads"] == 1,
                      "чтение на мутации не подтверждено как срабатывание MutationObserver "
                      "в окне %d мс: %r" % (MUTATION_WINDOW_MS, mm))

                # ===== S3 (J4): добавление записи — класс на нужной машине =====
                ops = base_pending_ops()
                ops.append({"id": "new5", "truckId": "t25", "shiftId": "s",
                            "status": "pending", "type": "load", "volume": 15,
                            "createdAt": 100, "actor": "Админ", "email": "a@b"})
                write_journal(page, ops, "S3")
                ok, waited = wait_class(page, "t25", True)
                s3_dom = probe(page)
                s3 = stats(page)
                flagged = sorted(k for k, v in s3_dom["flags"].items() if v)
                results["S3"] = {"appeared": ok, "waitedMs": waited, "flagged": flagged,
                                 "limits": limits_block(s3)}
                check("S3", ok, "после добавления записи класс не появился на t25 за %d мс" % waited)
                check("S3", flagged == sorted(ids(range(1, PENDING + 1)) + ["t25"]),
                      "добавление отметило не те машины: %r" % flagged[:6])
                check("S3", s3["getLogs"]["total"] == SAVED_TOTAL + PENDING + 1
                      and s3["getLogs"]["pending"] == PENDING + 1
                      and s3["getLogs"]["maxTrips"] <= TRIPS
                      and not s3["getLogs"]["over"]
                      and s3["domCards"] == TRUCKS,
                      "S3 вышел за предел или не сошёлся с getLogs: %r" % limits_block(s3))

                # ===== S4 (J5): повтор — класс не мигает =====
                flicker = []
                for _ in range(30):  # 1,5 с при таймере 1 с
                    p = probe(page)
                    if p["flags"].get("t25") is not True:
                        flicker.append(True)
                    page.wait_for_timeout(50)
                results["S4"] = {"flicker": len(flicker)}
                check("S4", not flicker,
                      "при повторе класс на t25 пропадал %d раз — отметка мигает" % len(flicker))

                # ===== S5 (J6): снятие ожидания — класс снят =====
                write_journal(page, ops[:-1], "S5")
                ok, waited = wait_class(page, "t25", False)
                results["S5"] = {"cleared": ok, "waitedMs": waited}
                check("S5", ok, "после снятия ожидания класс на t25 не снят за %d мс" % waited)

                # ===== S6 (J7): запись чужой смены не даёт класс =====
                foreign = ops + [{"id": "other", "truckId": "t28", "shiftId": "other",
                                  "status": "pending", "type": "load", "volume": 12,
                                  "createdAt": 200, "actor": "Админ", "email": "a@b"}]
                write_journal(page, foreign, "S6")
                page.wait_for_timeout(SETTLE_MS)
                p = probe(page)
                s6 = stats(page)
                results["S6"] = {"t28": p["flags"].get("t28"),
                                 "limits": limits_block(s6)}
                check("S6", p["flags"].get("t28") is False,
                      "запись чужой смены отметила машину t28")
                check("S6", s6["getLogs"]["pending"] == PENDING + 1
                      and s6["getLogs"]["total"] == SAVED_TOTAL + PENDING + 1
                      and s6["getLogs"]["maxTrips"] <= TRIPS
                      and not s6["getLogs"]["over"],
                      "чужая смена смешалась с текущей или превышен предел: %r"
                      % limits_block(s6))

                # ===== S7: пустой журнал — ноль отметок, одно чтение =====
                # Идёт ДО нечитаемого: на BASE «нечитаемая» отметка залипает до
                # следующего стороннего чтения, и пустой журнал после неё был бы
                # ложным провалом не по критерию п.16.
                page.evaluate("() => localStorage.removeItem(offlineJournalKey())")
                empty_cleared, empty_waited = wait_flags(page, [])
                p = probe(page)
                flagged = [k for k, v in p["flags"].items() if v]
                empty = burst(page)
                count_empty = page.evaluate("() => offlinePendingCount()")
                s7 = stats(page)
                results["S7"] = {"flagged": len(flagged), "cleared": empty_cleared,
                                 "waitedMs": empty_waited,
                                 "readsPerTick": empty["pass"],
                                 "totalReads": empty["total"],
                                 "count": count_empty,
                                 "limits": limits_block(s7)}
                check("S7", not flagged,
                      "пустой журнал оставил отметки: %r" % flagged[:6])
                check("S7", empty["pass"] == 1,
                      "пустой журнал читается %d раз за тик вместо одного" % empty["pass"])
                check("S7", count_empty == 0,
                      "пустой журнал не должен давать сентинел: %r" % count_empty)
                check("S7", s7["getLogs"]["total"] == SAVED_TOTAL
                      and s7["getLogs"]["pending"] == 0
                      and s7["getLogs"]["maxTrips"] <= TRIPS
                      and not s7["getLogs"]["over"],
                      "пустой журнал: размеры getLogs не сошлись: %r" % limits_block(s7))

                # ===== S8 (J9): нечитаемый журнал — отмечены все, байты целы =====
                before = len(console_errors)
                bad = '{"pending":[]}'  # валидный JSON, но не массив (15-shifts.js:369)
                page.evaluate("(raw) => localStorage.setItem(offlineJournalKey(), raw)", bad)
                # Опрос ждёт только DOM-отметки: getLogs() здесь не зовём, чтобы
                # раннее чтение не меняло наблюдаемое состояние ошибки.
                all_flagged, all_waited = wait_flags(page, ids(range(1, TRUCKS + 1)))
                p = probe(page)
                raw = page.evaluate("""() => ({
                  journal: localStorage.getItem(offlineJournalKey()),
                  count: offlinePendingCount(),
                  unreadable: offlineJournalUnreadable(),
                  errorText: offlineJournalReadErrorText()
                })""")
                new_errors = console_errors[before:]
                flagged = [k for k, v in p["flags"].items() if v]
                results["S8"] = {"flagged": len(flagged), "missing": sorted(
                                     k for k, v in p["flags"].items() if not v),
                                 "waitedMs": all_waited,
                                 "bytesIntact": raw["journal"] == bad,
                                 "rawJournal": raw["journal"],
                                 "newConsoleErrors": new_errors,
                                 "count": raw["count"],
                                 "unreadable": raw["unreadable"],
                                 "errorTextPresent": bool(raw["errorText"])}
                check("S8", all_flagged and len(flagged) == TRUCKS,
                      "нечитаемый журнал отметил %d машин из %d — ошибка чтения "
                      "превратилась в «пусто»: %r"
                      % (len(flagged), TRUCKS, results["S8"]["missing"][:6]))
                check("S8", raw["journal"] == bad,
                      "исходные байты нечитаемого журнала перезаписаны")
                check("S8", raw["count"] == 1 and raw["unreadable"] is True,
                      "сырые значения нечитаемого журнала не сошлись: count=%r unreadable=%r"
                      % (raw["count"], raw["unreadable"]))
                check("S8", not new_errors,
                      "нечитаемый журнал (не массив) дал ошибки консоли: %r" % new_errors[:3])
                # Ошибки НЕ удаляем: S12 требует ноль ошибок консоли за весь тест.

                # ===== S9 (J8): getLogs подмешивает локальную погрузку =====
                write_journal(page, ops[:PENDING], "S9")
                page.wait_for_timeout(200)
                s9 = page.evaluate("""() => {
                  const logs=getLogs();
                  const local=logs.filter(l=>l.offlinePending);
                  const one=local.find(l=>l.offlineOperationId==='op3');
                  return {total:logs.length,local:local.length,
                    one:one?{id:one.id,truckId:one.truckId,volume:one.volume}:null};
                }""")
                s9_stats = stats(page)
                results["S9"] = {**s9, "limits": limits_block(s9_stats)}
                check("S9", s9["local"] == PENDING,
                      "getLogs подмешал %d локальных погрузок вместо %d"
                      % (s9["local"], PENDING))
                check("S9", s9["one"] and s9["one"]["id"] == "pending_op3"
                      and s9["one"]["truckId"] == "t3" and s9["one"]["volume"] == 12,
                      "локальная погрузка в отчётах потеряла id/машину/объём: %r"
                      % (s9["one"],))
                check("S9", s9["total"] == SAVED_TOTAL + PENDING
                      and s9_stats["getLogs"]["pending"] == PENDING
                      and s9_stats["getLogs"]["maxTrips"] <= TRIPS
                      and not s9_stats["getLogs"]["over"]
                      and s9_stats["domCards"] == TRUCKS,
                      "S9 размеры getLogs не сошлись с пределом: %r" % limits_block(s9_stats))

                # ===== S10: скрытие и добавление карточки =====
                synced10, sync_waited10 = wait_fresh_tick(page)
                hidden_mut = page.evaluate("""(timeout) => {
                  const jr=window.__jr;
                  const list=document.getElementById('trucksLineList');
                  const ids=()=>Array.from(list.children)
                    .filter(c=>c.dataset&&c.dataset.truckId)
                    .map(c=>c.dataset.truckId);
                  const before=ids();
                  const promise=jr.burst(timeout);
                  jr.mutationAt=performance.now();
                  const card=Array.from(list.children)
                    .find(c=>c.dataset&&c.dataset.truckId==='t7');
                  if(card)card.remove();
                  const after=ids();
                  return promise.then(r=>({...r,before,after,
                    removed:card?'t7':null}));
                }""", MUTATION_BURST_MS)
                hm = mutation_metrics(hidden_mut)
                hidden_probe = probe(page)
                results["S10"] = {"hiddenReads": hidden_mut["pass"],
                                  "hiddenTotalReads": hidden_mut["total"],
                                  "mutationReads": hm["mutationReads"],
                                  "sinceMutationMs": hm["sinceMutationMs"],
                                  "hiddenCount": hidden_probe["count"],
                                  "removed": hidden_mut["removed"],
                                  "cardsBefore": len(hidden_mut["before"]),
                                  "cardsAfter": len(hidden_mut["after"]),
                                  "tickSynced": synced10,
                                  "tickSyncMs": sync_waited10}
                check("S10", synced10,
                      "не дождались свежего тика таймера перед скрытием за %d мс"
                      % sync_waited10)
                check("S10", hidden_mut["removed"] == "t7"
                      and len(hidden_mut["before"]) == TRUCKS
                      and len(hidden_mut["after"]) == TRUCKS - 1,
                      "скрытие карточки не убрало t7 из списка: %r -> %r"
                      % (hidden_mut["before"][:3], hidden_mut["after"][:3]))
                check("S10", hidden_probe["count"] == TRUCKS - 1,
                      "скрытие карточки не убрало её из списка: %d" % hidden_probe["count"])
                check("S10", hidden_mut["pass"] == 1,
                      "обход после скрытия карточки прочитал журнал %d раз" % hidden_mut["pass"])
                check("S10", hm["mutationReads"] == 1,
                      "чтение после скрытия не подтверждено как срабатывание "
                      "MutationObserver в окне %d мс: %r" % (MUTATION_WINDOW_MS, hm))
                page.evaluate("() => renderLine()")
                ok, waited = wait_class(page, "t7", True)
                p = probe(page)
                results["S10"].update({"restored": ok, "waitedMs": waited,
                                       "restoredCount": p["count"]})
                check("S10", p["count"] == TRUCKS,
                      "после renderLine карточек %d вместо %d" % (p["count"], TRUCKS))
                check("S10", ok, "добавленная заново карточка t7 не получила отметку за %d мс"
                      % waited)

                # ===== S11: одна машина из 30 =====
                page.evaluate("""() => {
                  const list=document.getElementById('trucksLineList');
                  Array.from(list.children).forEach(c=>{
                    if(c.dataset&&c.dataset.truckId&&c.dataset.truckId!=='t3')c.remove();
                  });
                }""")
                page.wait_for_timeout(250)
                one = probe(page)
                one_burst = burst(page)
                results["S11"] = {"count": one["count"], "listCount": one["listCount"],
                                  "readsPerTick": one_burst["pass"],
                                  "totalReads": one_burst["total"],
                                  "t3": one["flags"].get("t3")}
                check("S11", one["count"] == 1,
                      "осталось %d карточек вместо одной" % one["count"])
                check("S11", one_burst["pass"] == 1,
                      "обход одной карточки прочитал журнал %d раз" % one_burst["pass"])
                check("S11", one["flags"].get("t3") is True,
                      "единственная машина t3 потеряла отметку ожидания")

                # ===== S12: ошибки, сеть, предел =====
                s12 = stats(page)
                dom12 = probe(page)
                results["S12"] = {"limits": limits_block(s12),
                                  "domCards": dom12["count"],
                                  "machines": s12["machines"],
                                  "stateLogs": s12["stateLogs"]}
                check("S12", s12["machines"] <= TRUCKS
                      and s12["getLogs"]["maxTrips"] <= TRIPS
                      and not s12["getLogs"]["over"],
                      "после сценариев предел 30×20 нарушен по getLogs: %r"
                      % limits_block(s12))
                check("S12", s12["getLogs"]["total"] == SAVED_TOTAL + PENDING
                      and s12["getLogs"]["pending"] == PENDING
                      and s12["stateLogs"] == SAVED_TOTAL,
                      "S12 размеры getLogs не сошлись: %r" % limits_block(s12))
                # S11 оставил 1 карточку в DOM, но на линии по-прежнему 30 машин.
                check("S12", dom12["count"] == 1 and s12["machines"] == TRUCKS,
                      "S12 перепутал DOM и линию: карточек %d, машин %d"
                      % (dom12["count"], s12["machines"]))
                check("S12", not page_errors, "ошибки страницы: %r" % page_errors[:3])
                check("S12", not console_errors, "ошибки консоли: %r" % console_errors[:3])
                check("S12", not failed_requests,
                      "неудачные/незагруженные запросы: %r" % failed_requests[:3])
                check("S12", not external_boot and not external,
                      "внешние запросы: %r" % (external_boot + external)[:3])
            finally:
                browser.close()
    finally:
        server.shutdown()

    payload = {
        "build": build_id(),
        "mode": "sources" + (" from " + args.from_dir if args.from_dir else ""),
        "page": PAGE_PATH,
        "viewport": "393x852@3",
        "display": os.environ.get("DISPLAY"),
        "headless": headless,
        "sandbox": sandbox,
        "trucks": TRUCKS,
        "trips": TRIPS,
        "pending": PENDING,
        "limitControl": limit_control,
        "blockedExternal": (external_boot + external)[:5],
        "pageErrors": page_errors[:5],
        "consoleErrors": console_errors[:5],
        "failedRequests": failed_requests[:5],
        "failures": failures,
        "results": results,
    }
    if args.json:
        Path(args.json).write_text(json.dumps(payload, ensure_ascii=False, indent=1))
        print("ИЗМЕРЕНИЯ:", args.json)
    print(json.dumps({k: v for k, v in results.items() if k in ("S1", "S2", "S12")},
                     ensure_ascii=False))
    if failures:
        print("\nПРОВАЛЫ (%d):" % len(failures))
        for f in failures:
            print(" -", f)
        return 1
    print("\nВСЁ СОВПАЛО: обход смены читает журнал один раз, отметки на нужных машинах")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
