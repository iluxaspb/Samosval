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

Что измеряется (предел сценария 30 машин × 20 рейсов):
  * J1 — один тик таймера `markOfflineCards` на 30 карточках: ровно ОДНО
    чтение ключа журнала (BASE — 30). Счётчик стоит на настоящем
    `Storage.prototype.getItem` и считает только ключ журнала.
  * J2 — одна мутация списка (карточка добавлена/убрана): одно чтение на
    обход (BASE — по числу карточек).
  * J4–J7 — отметки `offline-pending` появляются, не мигают при повторе и
    снимаются на НУЖНОЙ машине: добавление записи ≤1,2 с, повтор без мигания,
    снятие ожидания ≤1,2 с, запись чужой смены не даёт класса.
  * Пустой и нечитаемый журнал (контракт п.9): пусто — ноль отметок; нечитаемо
    — отмечены все машины, исходные байты не перезаписаны, счётчик даёт
    сентинел.
  * Скрытие и добавление карточки, 1 машина из 30, `getLogs()` по-прежнему
    подмешивает локальную неподтверждённую погрузку.
  * 0 `pageerror`, внешние запросы заблокированы и записаны, `machines ≤ 30`,
    `maxTrips ≤ 20`.

Режимы:
  * по умолчанию — текущие исходники (`core` пересобран из `modules.json`,
    `offline-feedback` взят из исходника). Сборка НЕ выполняется: подмена
    живёт только в ответе локального http-сервера, файлы не пишутся.
  * `--from DIR` — взять `core/15-shifts.js` и `features/offline-feedback.js`
    из каталога DIR (например, копии BASE через `git show`), чтобы получить
    RED на неизменённом продукте.

Окно: локально — видимое на `DISPLAY=:99` (правило сервера), в CI
(`CI`/`GITHUB_ACTIONS` = `1`/`true`) — headless. Песочница Chromium включена
везде, кроме локального стенда (`PLAYWRIGHT_CHROMIUM_SANDBOX=0`).

Запуск:
  DISPLAY=:99 PLAYWRIGHT_CHROMIUM_SANDBOX=0 python3 tests/global/offline-journal-single-read-browser.py
  DISPLAY=:99 PLAYWRIGHT_CHROMIUM_SANDBOX=0 python3 tests/global/offline-journal-single-read-browser.py --from /tmp/opencode/modernization-30x20/task-16-logs/base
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
SETTLE_MS = 1200        # таймер обхода — раз в секунду, допуск 1,2 с
TICK_BURST_MS = 4000    # ожидание тика таймера в измерителе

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
  const base=Date.now()-30*24*3600000;
  for(let n=1;n<=30;n++){
    state.trucks.push({id:'t'+n,brand:'Мерседес '+n,number:'к'+String(100+n)+'хм199',
      defaultVol:12,isGAI:n===2});
    for(let i=0;i<20;i++){
      state.logs.push({id:'l'+n+'_'+i,truckId:'t'+n,volume:12,isGAI:n===2,
        timestamp:base+n*60000+i*1000,shiftId:'s'});
    }
    state.truckStatus['t'+n]={onLine:true,shiftId:'s',cycleRevision:1,ttnRevision:0};
  }
  // Журнал: 20 ожидающих погрузок на t1..t20 своей смены. Пишем напрямую в
  // localStorage: цель — не проверить запись (это п.9), а чтение.
  const ops=[];
  for(let i=1;i<=20;i++) ops.push({id:'op'+i,truckId:'t'+i,shiftId:'s',
    status:'pending',type:'load',volume:12,createdAt:i,actor:'Админ',email:'a@b'});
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
INSTRUMENT = """(() => {
  if(window.__jr&&window.__jr.installed)return true;
  const self={
    key:offlineJournalKey(), installed:true, waiting:false, pass:0, total:0,
    timer:0, resolve:null,
    done(){
      if(!this.waiting)return;
      this.waiting=false; clearTimeout(this.timer);
      const out={pass:this.pass,total:this.total};
      this.pass=0; this.total=0;
      const resolve=this.resolve; this.resolve=null;
      if(resolve)resolve(out);
    },
    burst(timeout){
      const me=this;
      return new Promise(resolve=>{
        me.pass=0; me.total=0; me.waiting=true; me.resolve=resolve;
        me.timer=setTimeout(()=>me.done(), timeout||4000);
      });
    }
  };
  const proto=Storage.prototype, orig=proto.getItem;
  proto.getItem=function(k){
    const value=orig.apply(this,arguments);
    if(k===self.key&&self.waiting){
      self.total++;
      let stack='';
      try{stack=new Error().stack||'';}catch(e){}
      if(stack.indexOf('markOfflineCards')>=0)self.pass++;
      clearTimeout(self.timer);
      self.timer=setTimeout(()=>self.done(),120);
    }
    return value;
  };
  window.__jr=self;
  return true;
})()"""

PROBE = """(() => {
  const cards=Array.from(document.querySelectorAll('.truck-card[data-truck-id]'));
  const list=document.getElementById('trucksLineList');
  const inList=new Set(list?Array.from(list.querySelectorAll('.truck-card[data-truck-id]')):[]);
  const flags={};
  cards.forEach(c=>{flags[c.dataset.truckId]=c.classList.contains('offline-pending');});
  const per={};
  (state.logs||[]).forEach(l=>{per[l.truckId]=(per[l.truckId]||0)+1;});
  const maxTrips=Object.keys(per).reduce((m,k)=>Math.max(m,per[k]),0);
  const machines=Object.keys(state.truckStatus||{})
    .filter(id=>state.truckStatus[id]&&state.truckStatus[id].onLine===true).length;
  const key=offlineJournalKey();
  return {count:cards.length,listCount:inList.size,flags,key,
    outside:cards.filter(c=>!inList.has(c)).map(c=>c.dataset.truckId),
    limits:{machines,maxTrips,logs:(state.logs||[]).length},
    journal:localStorage.getItem(key)};
})()"""


def build_id():
    return json.loads((APP / "build-manifest.json").read_text())["version"]


def pick(rel, base_dir):
    """Исходник из DIR (копия BASE) или текущий."""
    if base_dir:
        candidate = Path(base_dir) / rel
        if candidate.is_file():
            return candidate.read_text()
    return (SOURCE / rel).read_text()


def source_page(base_dir=None):
    """Страница, где core и offline-feedback собраны из исходников.

    Сборка не выполняется и файлы не пишутся: подмена живёт только в ответе
    локального http-сервера.
    """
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
        return page.evaluate(PROBE)

    def ids(numbers):
        return ["t%d" % n for n in numbers]

    def wait_flags(page, expected_ids, timeout=SETTLE_MS):
        """Ждём, пока набор отмеченных машин совпадёт с ожиданием."""
        waited = 0
        while waited <= timeout:
            p = probe(page)
            got = sorted(k for k, v in p["flags"].items() if v)
            if got == sorted(expected_ids):
                return True, waited
            page.wait_for_timeout(50)
            waited += 50
        return False, waited

    def write_journal(page, ops):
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
                page.evaluate(FIX)
                page.wait_for_timeout(300)
                if page.evaluate(INSTRUMENT) is not True:
                    raise SystemExit("измеритель не установился")
                external_boot = list(external)
                del external[:]

                # ===== S0: линия, предел сценария, стартовые отметки =====
                ok, waited = wait_flags(page, ids(range(1, PENDING + 1)))
                s0 = probe(page)
                results["S0"] = {"count": s0["count"], "listCount": s0["listCount"],
                                 "limits": s0["limits"], "key": s0["key"],
                                 "outside": s0["outside"], "settled": ok,
                                 "waitedMs": waited,
                                 "flagged": sorted(k for k, v in s0["flags"].items() if v)}
                check("S0", s0["count"] == TRUCKS,
                      "на линии %d карточек вместо %d" % (s0["count"], TRUCKS))
                check("S0", s0["limits"]["machines"] <= TRUCKS
                      and s0["limits"]["maxTrips"] <= TRIPS,
                      "сценарий вышел за предел 30×20: %r" % s0["limits"])
                check("S0", ok, "стартовые отметки не совпали с журналом: %r"
                      % results["S0"]["flagged"][:6])

                # ===== S1 (J1): один тик таймера — одно чтение журнала =====
                tick = burst(page)
                results["S1"] = {"readsPerTick": tick["pass"], "totalReads": tick["total"]}
                check("S1", tick["pass"] == 1,
                      "один тик markOfflineCards на %d карточках прочитал журнал "
                      "%d раз вместо одного" % (TRUCKS, tick["pass"]))

                # ===== S2 (J2): одна мутация списка — одно чтение на обход =====
                page.evaluate("""() => {
                  const list=document.getElementById('trucksLineList');
                  const card=document.createElement('div');
                  card.className='truck-card'; card.dataset.truckId='t99';
                  list.appendChild(card);
                }""")
                mutation = burst(page)
                results["S2"] = {"readsPerMutation": mutation["pass"],
                                 "totalReads": mutation["total"]}
                check("S2", mutation["pass"] == 1,
                      "одна мутация списка (%d карточек) прочитала журнал %d раз "
                      "вместо одного" % (TRUCKS + 1, mutation["pass"]))
                page.evaluate("""() => {
                  const list=document.getElementById('trucksLineList');
                  const card=Array.from(list.children)
                    .find(c=>c.dataset&&c.dataset.truckId==='t99');
                  if(card)list.removeChild(card);
                }""")
                page.wait_for_timeout(250)

                # ===== S3 (J4): добавление записи — класс на нужной машине =====
                ops = [{"id": "op%d" % i, "truckId": "t%d" % i, "shiftId": "s",
                        "status": "pending", "type": "load", "volume": 12,
                        "createdAt": i, "actor": "Админ", "email": "a@b"}
                       for i in range(1, PENDING + 1)]
                ops.append({"id": "new5", "truckId": "t25", "shiftId": "s",
                            "status": "pending", "type": "load", "volume": 15,
                            "createdAt": 100, "actor": "Админ", "email": "a@b"})
                write_journal(page, ops)
                ok, waited = wait_class(page, "t25", True)
                results["S3"] = {"appeared": ok, "waitedMs": waited}
                check("S3", ok, "после добавления записи класс не появился на t25 за %d мс" % waited)
                p = probe(page)
                flagged = sorted(k for k, v in p["flags"].items() if v)
                check("S3", flagged == sorted(ids(range(1, PENDING + 1)) + ["t25"]),
                      "добавление отметило не те машины: %r" % flagged[:6])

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
                write_journal(page, ops[:-1])
                ok, waited = wait_class(page, "t25", False)
                results["S5"] = {"cleared": ok, "waitedMs": waited}
                check("S5", ok, "после снятия ожидания класс на t25 не снят за %d мс" % waited)

                # ===== S6 (J7): запись чужой смены не даёт класс =====
                foreign = ops + [{"id": "other", "truckId": "t28", "shiftId": "other",
                                  "status": "pending", "type": "load", "volume": 12,
                                  "createdAt": 200, "actor": "Админ", "email": "a@b"}]
                write_journal(page, foreign)
                page.wait_for_timeout(SETTLE_MS)
                p = probe(page)
                results["S6"] = {"t28": p["flags"].get("t28")}
                check("S6", p["flags"].get("t28") is False,
                      "запись чужой смены отметила машину t28")

                # ===== S7: пустой журнал — ноль отметок, одно чтение =====
                # Идёт ДО нечитаемого: на BASE «нечитаемая» отметка залипает до
                # следующего стороннего чтения, и пустой журнал после неё был бы
                # ложным провалом не по критерию п.16.
                page.evaluate("() => localStorage.removeItem(offlineJournalKey())")
                empty_cleared, empty_waited = wait_flags(page, [])
                p = probe(page)
                flagged = [k for k, v in p["flags"].items() if v]
                empty = burst(page)
                results["S7"] = {"flagged": len(flagged), "cleared": empty_cleared,
                                 "waitedMs": empty_waited,
                                 "readsPerTick": empty["pass"],
                                 "totalReads": empty["total"],
                                 "count": page.evaluate("() => offlinePendingCount()")}
                check("S7", not flagged,
                      "пустой журнал оставил отметки: %r" % flagged[:6])
                check("S7", empty["pass"] == 1,
                      "пустой журнал читается %d раз за тик вместо одного" % empty["pass"])
                check("S7", results["S7"]["count"] == 0,
                      "пустой журнал не должен давать сентинел: %r" % results["S7"]["count"])

                # ===== S8 (J9): нечитаемый журнал — отмечены все, байты целы =====
                before = len(console_errors)
                bad = '{"pending":[]}'
                page.evaluate("(raw) => localStorage.setItem(offlineJournalKey(), raw)", bad)
                all_flagged, all_waited = wait_flags(page, ids(range(1, TRUCKS + 1)))
                p = probe(page)
                flagged = [k for k, v in p["flags"].items() if v]
                new_errors = console_errors[before:]
                results["S8"] = {"flagged": len(flagged), "missing": sorted(
                                     k for k, v in p["flags"].items() if not v),
                                 "waitedMs": all_waited,
                                 "bytesIntact": p["journal"] == bad,
                                 "newConsoleErrors": new_errors[:3],
                                 "count": page.evaluate("() => offlinePendingCount()")}
                check("S8", all_flagged and len(flagged) == TRUCKS,
                      "нечитаемый журнал отметил %d машин из %d — ошибка чтения "
                      "превратилась в «пусто»: %r"
                      % (len(flagged), TRUCKS, results["S8"]["missing"][:6]))
                check("S8", p["journal"] == bad,
                      "исходные байты нечитаемого журнала перезаписаны")
                check("S8", results["S8"]["count"] >= 1,
                      "счётчик нечитаемого журнала не даёт сентинел: %r"
                      % results["S8"]["count"])
                check("S8", all("JSON" in e or "Unexpected" in e for e in new_errors),
                      "нечитаемый журнал дал посторонние ошибки консоли: %r" % new_errors[:3])
                # Ожидаемые ошибки разбора JSON (сам продукт их и печатает) не
                # считаем дефектом страницы; остальные ошибки консоли — дефект.
                del console_errors[before:]

                # ===== S9 (J8): getLogs подмешивает локальную погрузку =====
                write_journal(page, ops[:PENDING])
                page.wait_for_timeout(200)
                s9 = page.evaluate("""() => {
                  const logs=getLogs();
                  const local=logs.filter(l=>l.offlinePending);
                  const one=local.find(l=>l.offlineOperationId==='op3');
                  return {total:logs.length,local:local.length,
                    one:one?{id:one.id,truckId:one.truckId,volume:one.volume}:null};
                }""")
                results["S9"] = s9
                check("S9", s9["local"] == PENDING,
                      "getLogs подмешал %d локальных погрузок вместо %d"
                      % (s9["local"], PENDING))
                check("S9", s9["one"] and s9["one"]["id"] == "pending_op3"
                      and s9["one"]["truckId"] == "t3" and s9["one"]["volume"] == 12,
                      "локальная погрузка в отчётах потеряла id/машину/объём: %r"
                      % (s9["one"],))

                # ===== S10: скрытие и добавление карточки =====
                page.evaluate("""() => {
                  const list=document.getElementById('trucksLineList');
                  const card=Array.from(list.children)
                    .find(c=>c.dataset&&c.dataset.truckId==='t7');
                  if(card)card.remove();
                }""")
                hidden = burst(page)
                hidden_probe = probe(page)
                results["S10"] = {"hiddenReads": hidden["pass"],
                                  "hiddenTotalReads": hidden["total"],
                                  "hiddenCount": hidden_probe["count"]}
                check("S10", hidden_probe["count"] == TRUCKS - 1,
                      "скрытие карточки не убрало её из списка: %d" % hidden_probe["count"])
                check("S10", hidden["pass"] == 1,
                      "обход после скрытия карточки прочитал журнал %d раз" % hidden["pass"])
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
                limits = page.evaluate("""() => {
                  const per={};
                  (state.logs||[]).forEach(l=>{per[l.truckId]=(per[l.truckId]||0)+1;});
                  return {maxTrips:Object.keys(per).reduce((m,k)=>Math.max(m,per[k]),0),
                    machines:Object.keys(state.truckStatus||{})
                      .filter(id=>state.truckStatus[id]&&state.truckStatus[id].onLine===true).length};
                }""")
                results["S12"] = {"limits": limits}
                check("S12", limits["machines"] <= TRUCKS and limits["maxTrips"] <= TRIPS,
                      "после сценариев предел 30×20 нарушен: %r" % limits)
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
        "trucks": TRUCKS,
        "trips": TRIPS,
        "pending": PENDING,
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
    print(json.dumps({k: v for k, v in results.items() if k in ("S1", "S2")},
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
