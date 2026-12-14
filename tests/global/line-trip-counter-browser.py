#!/usr/bin/env python3
"""Chromium-регрессия аудита 106, пункт 24: счётчик рейсов на карточке «Линии».

Требование плана (этап 6, п.24): `features/anim-speeds.js` — проверить 1, 2, 5,
11 и 20 рейсов в счётчике. Число рейсов уже верно (п.15), неверно слово после
числа: строка — порядковое числительное («N-й»), а порядковое в русском требует
именительного падежа единственного числа — «2-й рейс», «5-й рейс», «11-й рейс»,
«20-й рейс». Ноль остаётся «Нет рейсов».

Зачем браузер, если есть `line-trip-counter.test.mjs`: юнит-тест доказывает
только функцию. Что карточка действительно печатает её результат в
`.info-row.info-trip`, видно лишь в настоящем DOM после отрисовки.

Сценарии:
  S1  у каждой машины {id, n, v, text}; ожидание строится из n и v, а не из
      зашитых 12 м³ (t1 — 0, t2 — 1, t3 — 2, t4 — 5, t5 — 11, t6 — 20).
  S2  ГАИ (t7, 20 рейсов) — ровно «20-й рейс», без «м³».
  S3  пустая машина (t1) — ровно «Нет рейсов · 0 м³».
  S4  живое обновление: t2 (было 1) и t1 (было 0) получают по рейсу 12 м³,
      после renderLine() — «2-й рейс · 24 м³» и «1-й рейс · 12 м³».
  S5  регулярное выражение §4.4 по всем карточкам с n ≥ 1: нет «рейса»/
      «рейсов», строка целиком вида «N-й рейс[ · V м³]».
  S6  ширины 320 и 393: горизонтальной прокрутки нет, строка на месте, текст
      прежний (обрезка и типографика — критерий п.23, здесь только текст).
  S7  0 pageerror, 0 ошибок консоли, 0 неудачных запросов, 0 внешних запросов,
      предел 30 машин × 20 рейсов не нарушен.

Фикстура: 7 машин, 59 рейсов по 12 м³ — вымышленные данные, предел 30×20.

Режимы:
  * по умолчанию — модуль `anim-speeds` подставлен из исходника (`--source`);
    сборка не выполняется: подмена живёт только в ответе локального сервера;
  * `--built` — собранная страница как есть (на коммите пункта ожидаемо
    красный: в сборке ещё старый formatReis, пересбор — отдельный шаг);
  * `--headed` — видимое окно на `DISPLAY=:99` (правило сервера);
    при `CI`/`GITHUB_ACTIONS` = 1/true — headless.

Запуск:
  PLAYWRIGHT_CHROMIUM_SANDBOX=0 DISPLAY=:99 python3 tests/global/line-trip-counter-browser.py --source
  env -u DISPLAY CI=true GITHUB_ACTIONS=true python3 tests/global/line-trip-counter-browser.py --source
Код возврата: 0 — все сценарии совпали, 1 — есть провалы.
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
PAGE_PATH = "/index-working-test.html"
ANIM_MODULE = "features/anim-speeds.js"

TRUCKS = 7
MAX_TRUCKS = 30
MAX_TRIPS = 20
WIDTHS = (320, 393)

# Фикстура: 0, 1, 2, 5, 11, 20 рейсов по 12 м³; t7 — ГАИ с 20 рейсами.
FIX = """(() => {
  try { localStorage.setItem('wt_anim_speeds_v1',
    JSON.stringify({overall:0.2,fill:0.2,shake:0.2,wave:0.2})); } catch(e) {}
  hasPermission=()=>true; hasTabAccess=()=>true; permissionsLoaded=true;
  document.body.setAttribute('data-perms-ready','1');
  const overlay=document.getElementById('authOverlay'); if(overlay) overlay.style.display='none';
  settings.cycleMinutes=15;
  settings.holdArrive=0.5; settings.holdLoad=0.5; settings.holdTtn=0.5;
  settings.holdNoReturn=0.5; settings.holdVib=0;
  isScrolling=false; touchStartY=0; touchStartX=0;
  state.shift={id:'s',objectId:'o',objectName:'Объект',startDate:'14.12.2026'};
  const base=Date.now()-30*24*3600000;
  const plan=[['t1',0],['t2',1],['t3',2],['t4',5],['t5',11],['t6',20],['t7',20]];
  state.trucks=[]; state.logs=[]; state.truckStatus={};
  plan.forEach(([id,count],idx)=>{
    const gai=id==='t7';
    state.trucks.push({id,brand:'Мерседес '+(idx+1),number:'к'+String(100+idx)+'хм199',
      defaultVol:12,isGAI:gai});
    for(let i=0;i<count;i++){
      state.logs.push({id:'l'+id+'_'+i,truckId:id,volume:12,isGAI:gai,
        timestamp:base+idx*60000+i*1000,shiftId:'s'});
    }
    state.truckStatus[id]={onLine:true,shiftId:'s',cycleRevision:1,ttnRevision:0};
  });
  offlinePendingForTruck=()=>false;
  document.querySelectorAll('.container').forEach(x=>x.style.display='block');
  document.querySelectorAll('.tab-content').forEach(x=>x.classList.remove('active'));
  const tab=document.getElementById('tab-line');
  if(tab){tab.classList.add('active');tab.style.display='block';
    document.querySelectorAll('.tab-content').forEach(x=>{if(x!==tab)x.style.display='none';});}
  window.__lineAnimating=false; window.__linePendingRender=false;
  window.renderLine();
  return true;
})()"""

HELPER = """(() => {
  const list=()=>document.getElementById('trucksLineList');
  const isCard=n=>!!(n&&n.nodeType===1&&n.classList&&n.classList.contains('truck-card'));
  const cards=()=>Array.from(list().children).filter(isCard);
  const sleep=ms=>new Promise(r=>setTimeout(r,ms));

  const probe={
    cards,
    ids(){return cards().map(c=>c.dataset.truckId);},
    row(id){
      const c=cards().find(x=>x.dataset.truckId===id);
      return c?(c.querySelector('.info-row.info-trip')||null):null;
    },
    tripText(id){
      const row=probe.row(id);
      return row?row.textContent.replace(/\\s+/g,' ').trim():null;
    },
    limits(){
      const per={};
      (state.logs||[]).forEach(l=>{per[l.truckId]=(per[l.truckId]||0)+1;});
      const maxTrips=Object.keys(per).reduce((m,k)=>Math.max(m,per[k]),0);
      const machines=Object.keys(state.truckStatus||{})
        .filter(id=>state.truckStatus[id]&&state.truckStatus[id].onLine===true).length;
      return {machines,maxTrips,logs:(state.logs||[]).length};
    },
    async settle(){
      const t0=Date.now();
      while(window.__lineAnimating){
        if(Date.now()-t0>9000)return false;
        await sleep(50);
      }
      return true;
    },
    // Итоги по фактическим записям смены — ожидание текста строится из них.
    reference(){
      const logs=(state.logs||[]).filter(l=>l.shiftId===state.shift.id);
      const per={};
      logs.forEach(l=>{
        const s=per[l.truckId]||(per[l.truckId]={n:0,v:0});
        s.n++; s.v+=l.volume;
      });
      return per;
    },
    // Одна запись на машину: id, число рейсов, сумма м³, ГАИ, текст строки.
    read(){
      const ref=probe.reference();
      return cards().map(c=>{
        const id=c.dataset.truckId;
        const s=ref[id]||{n:0,v:0};
        const truck=(state.trucks||[]).find(t=>t.id===id)||{};
        return {id,n:s.n,v:s.v,gai:!!truck.isGAI,text:probe.tripText(id),
          hasRow:!!probe.row(id)};
      });
    },
    // Добавить рейс машине: та же форма записи, что у фикстуры.
    addTrip(id,volume){
      const last=(state.logs||[]).reduce((m,l)=>Math.max(m,Number(l.timestamp)||0),0);
      state.logs.push({id:'add_'+id+'_'+state.logs.length,truckId:id,
        volume:volume,isGAI:id==='t7',timestamp:last+1000,shiftId:'s'});
      return true;
    }
  };
  window.__lt24=probe;
  return true;
})()"""


def build_id():
    return json.loads((APP / "build-manifest.json").read_text())["version"]


def source_page(module_path=None):
    """Страница с модулем anim-speeds из исходника (или из указанного файла).

    Сборка не выполняется, файлы не пишутся: подмена живёт только в ответе
    локального http-сервера. Модуль состоит из одного файла — подмена точная.
    """
    html = (ROOT / "index-working-test.html").read_text()
    tag = re.search(
        r'<script[^>]*src="\./working-test/build/[0-9a-f]+/anim-speeds\.js"[^>]*></script>',
        html)
    if not tag:
        raise SystemExit("в index-working-test.html не найден тег модуля anim-speeds")
    path = Path(module_path) if module_path else (SOURCE / ANIM_MODULE)
    body = path.read_text()
    if "</script" in body:
        raise SystemExit("в исходнике anim-speeds есть '</script' — inline-подмена невозможна")
    # Отпечаток подставленного файла: по логу видно, ЧТО именно проверялось
    # (урок п.23 — RED и GREEN должны различаться ревизией источника).
    digest = hashlib.sha256(body.encode("utf-8")).hexdigest()
    print("РЕЖИМ: модуль", path, "(сборка", build_id() + ")")
    print("ИСХОДНИК SHA-256:", digest, "(%d байт)" % len(body.encode("utf-8")))
    return html.replace(tag.group(0), "<script>\n" + body + "\n</script>")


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


def fmt_num(value):
    """Сумма м³ так, как её печатает продукт: целое без «.0»."""
    f = float(value)
    if f.is_integer():
        return str(int(f))
    return ("%g" % f)


def expected_text(n, volume, gai):
    head = "Нет рейсов" if n == 0 else "%d-й рейс" % n
    if gai:
        return head
    return "%s · %s м³" % (head, fmt_num(volume))


TRIP_RE = re.compile(r"^\d+-й рейс( · \d+(?:[.,]\d+)? м³)?$")


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--source", action="store_true",
                        help="модуль anim-speeds из исходника (режим по умолчанию)")
    parser.add_argument("--built", action="store_true",
                        help="собранная страница как есть (на коммите пункта ожидаемо красный)")
    parser.add_argument("--module", default=None,
                        help="файл модуля anim-speeds для подмены (например, копия из BASE)")
    parser.add_argument("--headed", action="store_true", help="показать окно браузера")
    parser.add_argument("--headless", action="store_true", help="без окна")
    parser.add_argument("--chromium", default=None, help="путь к исполняемому файлу Chromium")
    parser.add_argument("--json", default=None, help="куда сохранить измерения (JSON)")
    args = parser.parse_args()
    if args.source and args.built:
        raise SystemExit("--source и --built взаимоисключающие")
    if args.built and args.module:
        raise SystemExit("--built и --module взаимоисключающие: --module сам подменяет модуль")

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

    use_source = not args.built
    page_override = source_page(args.module) if (use_source or args.module) else None
    if args.built:
        print("РЕЖИМ: собранная страница как есть (сборка", build_id() + ")")
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(page_override))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = "http://127.0.0.1:%d" % server.server_port

    failures = []
    results = {}
    external = []
    errors = []
    console_errors = []
    failed_requests = []

    def check(name, ok, message):
        if not ok:
            failures.append(name + ": " + message)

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
                page.evaluate(FIX)
                page.evaluate(HELPER)
                page.evaluate("() => window.__lt24.settle()")
                external_boot = list(external)
                del external[:]

                # ===== S1: текст счётчика у каждой машины =====
                s1 = page.evaluate("() => window.__lt24.read()")
                results["S1"] = s1
                print("S1 счётчик рейсов:")
                for row in s1:
                    exp = expected_text(row["n"], row["v"], row["gai"])
                    print("  %-3s n=%-2d v=%-4s %-4s «%s»"
                          % (row["id"], row["n"], fmt_num(row["v"]),
                             "ГАИ" if row["gai"] else "", row["text"]))
                    check("S1/%s" % row["id"],
                          row["hasRow"] and row["text"] == exp,
                          "«%s» вместо «%s»" % (row["text"], exp))
                check("S1", len(s1) == TRUCKS,
                      "на линии %d карточек вместо %d" % (len(s1), TRUCKS))

                # ===== S2: ГАИ без объёма =====
                s2 = next((r for r in s1 if r["id"] == "t7"), None)
                results["S2"] = s2
                check("S2", s2 is not None and s2["text"] == "20-й рейс",
                      "у ГАИ «%s» вместо «20-й рейс»" % (s2["text"] if s2 else None))
                check("S2", s2 is not None and "м³" not in (s2["text"] or ""),
                      "у ГАИ печатается объём: «%s»" % (s2["text"] if s2 else None))

                # ===== S3: пустая машина =====
                s3 = next((r for r in s1 if r["id"] == "t1"), None)
                results["S3"] = s3
                check("S3", s3 is not None and s3["text"] == "Нет рейсов · 0 м³",
                      "у пустой машины «%s» вместо «Нет рейсов · 0 м³»"
                      % (s3["text"] if s3 else None))

                # ===== S4: живое обновление =====
                s4 = page.evaluate("""async () => {
                  await window.__lt24.settle();
                  window.__lt24.addTrip('t2',12);
                  window.__lt24.addTrip('t1',12);
                  window.renderLine();
                  await window.__lt24.settle();
                  return {t2:window.__lt24.tripText('t2'),
                          t1:window.__lt24.tripText('t1'),
                          rows:window.__lt24.read()};
                }""")
                results["S4"] = s4
                check("S4", s4["t2"] == "2-й рейс · 24 м³",
                      "после добавления рейса t2: «%s» вместо «2-й рейс · 24 м³»"
                      % s4["t2"])
                check("S4", s4["t1"] == "1-й рейс · 12 м³",
                      "после добавления рейса t1: «%s» вместо «1-й рейс · 12 м³»"
                      % s4["t1"])
                print("S4 живое обновление: t1 «%s», t2 «%s»" % (s4["t1"], s4["t2"]))

                # ===== S5: форма строки у всех карточек с n ≥ 1 =====
                rows5 = s4["rows"]
                bad5 = []
                for row in rows5:
                    if row["n"] < 1:
                        continue
                    text = row["text"] or ""
                    if not TRIP_RE.match(text):
                        bad5.append("%s: «%s» не по форме «N-й рейс[ · V м³]»"
                                    % (row["id"], text))
                    if "рейса" in text or "рейсов" in text:
                        bad5.append("%s: в строке «%s» осталось «рейса»/«рейсов»"
                                    % (row["id"], text))
                results["S5"] = {"checked": len([r for r in rows5 if r["n"] >= 1]),
                                 "bad": bad5}
                check("S5", not bad5, "строки не по форме: %r" % bad5[:4])

                # ===== S6: ширины 320 и 393 =====
                for width in WIDTHS:
                    page.set_viewport_size({"width": width, "height": 852})
                    page.wait_for_timeout(200)
                    page.evaluate("() => window.__lt24.settle()")
                    s6 = page.evaluate("""() => ({
                      scrollWidth: document.documentElement.scrollWidth,
                      innerWidth: window.innerWidth,
                      rows: window.__lt24.read()
                    })""")
                    results["S6/%d" % width] = {
                        "scrollWidth": s6["scrollWidth"],
                        "innerWidth": s6["innerWidth"],
                        "rows": s6["rows"],
                    }
                    print("S6 ширина %d: scrollWidth %d ≤ innerWidth %d"
                          % (width, s6["scrollWidth"], s6["innerWidth"]))
                    check("S6/%d/scroll" % width,
                          s6["scrollWidth"] <= s6["innerWidth"],
                          "горизонтальная прокрутка: %d > %d"
                          % (s6["scrollWidth"], s6["innerWidth"]))
                    by_id = {r["id"]: r for r in s6["rows"]}
                    for row in rows5:
                        now = by_id.get(row["id"])
                        check("S6/%d/%s/строка" % (width, row["id"]),
                              now is not None and now["hasRow"],
                              "строка счётчика пропала на ширине %d" % width)
                        check("S6/%d/%s/текст" % (width, row["id"]),
                              now is not None and now["text"] == row["text"],
                              "текст на ширине %d: «%s» вместо «%s»"
                              % (width, now["text"] if now else None, row["text"]))

                # ===== S7: ошибки, сеть, предел =====
                s7 = page.evaluate("() => window.__lt24.limits()")
                results["S7"] = s7
                check("S7", s7["machines"] <= MAX_TRUCKS and s7["maxTrips"] <= MAX_TRIPS,
                      "сценарий вышел за предел 30×20: %r" % s7)
                check("S7", not errors, "ошибки страницы: %r" % errors[:3])
                check("S7", not console_errors, "ошибки консоли: %r" % console_errors[:3])
                check("S7", not failed_requests,
                      "неудачные/незагруженные запросы: %r" % failed_requests[:3])
                check("S7", not external_boot and not external,
                      "внешние запросы: %r" % (external_boot + external)[:3])
            finally:
                browser.close()
    finally:
        server.shutdown()

    payload = {
        "build": build_id(),
        "mode": "built" if args.built else ("module:" + str(args.module) if args.module else "source"),
        "page": PAGE_PATH,
        "viewport": "393x852@3",
        "display": os.environ.get("DISPLAY"),
        "headless": headless,
        "blockedExternal": (external_boot + external)[:5],
        "pageErrors": errors[:5],
        "consoleErrors": console_errors[:5],
        "failedRequests": failed_requests[:5],
        "failures": failures,
        "results": results,
    }
    if args.json:
        Path(args.json).write_text(json.dumps(payload, ensure_ascii=False, indent=1))
        print("ИЗМЕРЕНИЯ:", args.json)
    if failures:
        print("\nПРОВАЛЫ (%d):" % len(failures))
        for f in failures:
            print(" -", f)
        print("ПРОВАЛ: счётчик рейсов напечатан неверно")
        return 1
    print("\nИТОГ: OK — счётчик рейсов «N-й рейс», ноль «Нет рейсов»")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
