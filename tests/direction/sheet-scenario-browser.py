#!/usr/bin/env python3
"""Сценарий листка по ходу смены: утро, переадресация, появление рейсов.

Проверяет ровно то, о чём просил владелец:
  * утром машины добавлены на линию без рейсов — все стоят в верхней таблице
    с пустыми клетками, как и раньше;
  * после переадресации («по месту» / другой объект) машина уходит из верхней
    таблицы в нижние строки, но только когда у неё появился такой рейс;
  * если у машины есть и обычные рейсы, и переадресованные — она печатается
    и сверху, и снизу;
  * номера рейсов настоящие (сквозные по машине), номера строк идут подряд.
"""
import http.server
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]

SETUP = """(() => {
  hasPermission=()=>true; hasTabAccess=()=>true;
  document.body.setAttribute('data-perms-ready','1');
  window.__directionMaterialName=()=>'Гранулят Пушкин';
  const overlay=document.getElementById('authOverlay'); if(overlay) overlay.style.display='none';
  const now=Date.now();
  state.shift={id:'s',objectId:'o',objectName:'Сетевая ул.',startDate:'29.11.2026'};
  state.trucks=[
    {id:'t1',brand:'Мерседес',number:'к670хм199',defaultVol:12,isGAI:false},
    {id:'t2',brand:'Мерседес',number:'о198хт38',defaultVol:12,isGAI:false},
    {id:'t3',brand:'Ивеко',number:'с560ан178',defaultVol:12,isGAI:false}
  ];
  state.logs=[];
  state.truckStatus={
    t1:{onLine:true,shiftId:'s',arriveStatus:'08:10',arriveTimestamp:now-3600000,cycleRevision:0,ttnRevision:0},
    t2:{onLine:true,shiftId:'s',arriveStatus:'08:20',arriveTimestamp:now-3500000,cycleRevision:0,ttnRevision:0},
    t3:{onLine:true,shiftId:'s',arriveStatus:'08:30',arriveTimestamp:now-3400000,cycleRevision:0,ttnRevision:0}
  };
  document.querySelectorAll('.container').forEach(x=>x.style.display='block');
  document.querySelectorAll('.tab-content').forEach(x=>x.classList.remove('active'));
  const tab=document.getElementById('tab-report');
  if(tab){tab.classList.add('active');tab.style.display='block';
    document.querySelectorAll('.tab-content').forEach(x=>{if(x!==tab)x.style.display='none';});}
  window.__trip=(id,truckId,h,m,volume,destination)=>{
    const ts=now-((12-h)*60+(60-m))*60000;
    state.logs.push({id,truckId,truckName:'',volume,
      timeStr:String(h).padStart(2,'0')+':'+String(m).padStart(2,'0'),
      timestamp:ts,shiftId:'s',createdBy:'Погорелов Данила',createdByEmail:'e',destination});
  };
  renderReport();
  return true;
})()"""

READ = """() => {
  const root=document.getElementById('paperReportContainer');
  const top=[...root.querySelectorAll('tbody tr:not(.paper-dir-divider):not(.paper-dir-row)')];
  const bottom=[...root.querySelectorAll('tbody tr.paper-dir-row')];
  return {
    topRows: top.map(tr=>({
      no: tr.children[0] ? tr.children[0].textContent.trim() : '',
      // Вся ячейка самосвала: марка, объём и госномер пластиной.
      truck: tr.children[1] ? tr.children[1].textContent.replace(/\\s+/g,' ') : '',
      volume: (tr.querySelector('.paper-truck-volume')||{}).textContent||''
    })),
    bottomRows: bottom.map(tr=>({
      truck: tr.children[1] ? tr.children[1].textContent.replace(/\\s+/g,' ') : '',
      label: (tr.querySelector('.paper-dir-label')||{}).textContent||'',
      trips: [...tr.querySelectorAll('.paper-trip-num')].map(x=>x.textContent.trim())
    })),
    dividers: root.querySelectorAll('tr.paper-dir-divider').length,
    header: [...root.querySelectorAll('.paper-direction-line')].map(x=>[
      (x.querySelector('.paper-dir-name')||{}).textContent||'',
      (x.querySelector('.paper-dir-vol')||{}).textContent||''
    ]),
    total: (root.querySelector('.paper-total-info')||{}).textContent||''
  };
}"""


def check(failures, name, actual, expected):
    if actual != expected:
        failures.append(f'{name}: получено {actual!r}, ожидалось {expected!r}')


def main():
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    failures = []
    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(headless=True, chromium_sandbox=False)
            try:
                context = browser.new_context(viewport={"width": 393, "height": 852},
                                              device_scale_factor=3, service_workers="block")
                page = context.new_page()
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.goto(f"http://127.0.0.1:{server.server_port}/index.html",
                          wait_until="domcontentloaded")
                page.wait_for_timeout(2500)
                page.evaluate(SETUP)
                page.wait_for_timeout(300)

                # 1. Утро: три машины на линии, рейсов нет — все три сверху.
                early = page.evaluate(READ)
                check(failures, "утро: строк сверху", len(early["topRows"]), 3)
                check(failures, "утро: номера строк", [r["no"] for r in early["topRows"]], ["1", "2", "3"])
                check(failures, "утро: нижних строк нет", len(early["bottomRows"]), 0)
                check(failures, "утро: разделителя нет", early["dividers"], 0)
                check(failures, "утро: шапки направлений нет", early["header"], [])
                check(failures, "утро: объём", early["total"], "Общий объём: 0 м³ · 0 рейсов")

                # 2. Переадресация t2 «по месту» на все следующие, первый рейс.
                page.evaluate("""() => {
                  __trip('l1','t1',9,10,23,{mode:'default'});
                  __trip('l2','t2',9,20,23,{mode:'local'});
                  renderReport();
                }""")
                page.wait_for_timeout(300)
                moved = page.evaluate(READ)
                check(failures, "переадресация: строк сверху", len(moved["topRows"]), 2)
                check(failures, "переадресация: номера подряд",
                      [r["no"] for r in moved["topRows"]], ["1", "2"])
                check(failures, "переадресация: кто остался сверху",
                      [r["truck"].split()[0] for r in moved["topRows"]], ["Мерседес", "Ивеко"])
                check(failures, "переадресация: нижняя строка одна", len(moved["bottomRows"]), 1)
                check(failures, "переадресация: направление внизу",
                      moved["bottomRows"][0]["label"], "По месту")
                check(failures, "переадресация: номер рейса внизу",
                      moved["bottomRows"][0]["trips"], ["1"])
                check(failures, "переадресация: разделитель один", moved["dividers"], 1)
                # Шапка разделяет каждую пару «материал + направление».
                # Общий объём материала по умолчанию виден в верхнем итоге.
                check(failures, "переадресация: шапка",
                      moved["header"], [["По умолчанию (Гранулят Пушкин)", "23 м³"], ["По месту", "23 м³"]])

                # 3. У t2 появляется обычный рейс — машина печатается и сверху, и снизу.
                page.evaluate("""() => {
                  __trip('l3','t2',9,40,23,{mode:'default'});
                  __trip('l4','t2',9,50,23,{mode:'local'});
                  renderReport();
                }""")
                page.wait_for_timeout(300)
                both = page.evaluate(READ)
                top_t2 = [r for r in both["topRows"] if "о198" in r["truck"]]
                check(failures, "и там и там: t2 сверху", len(top_t2), 1)
                if top_t2:
                    check(failures, "и там и там: объём t2 сверху только по обычным",
                          top_t2[0]["volume"], "23 м³ / 1 р")
                bottom_t2 = [r for r in both["bottomRows"] if "о198" in r["truck"]]
                check(failures, "и там и там: t2 снизу", len(bottom_t2), 1)
                if bottom_t2:
                    # Рейсы t2 по времени: 1 — «по месту», 2 — обычный, 3 — «по месту».
                    check(failures, "и там и там: номера рейсов t2 снизу",
                          bottom_t2[0]["trips"], ["1", "3"])
                check(failures, "и там и там: строк сверху", len(both["topRows"]), 3)
                check(failures, "и там и там: строка материала по умолчанию",
                      both["header"][0], ["По умолчанию (Гранулят Пушкин)", "46 м³"])
                check(failures, "и там и там: общий объём материала по умолчанию",
                      both["total"], "Общий объём: 92 м³ · 4 рейса")

                # 4. Повторная отрисовка не плодит строки и не теряет шапку.
                page.evaluate("() => { renderReport(); renderReport(); }")
                page.wait_for_timeout(300)
                again = page.evaluate(READ)
                check(failures, "повтор: нижних строк", len(again["bottomRows"]), len(both["bottomRows"]))
                check(failures, "повтор: разделителей", again["dividers"], 1)
                check(failures, "повтор: строк сверху", len(again["topRows"]), 3)

                # 5. Машина ушла вниз целиком, и листок декорируется повторно
                # без перерисовки ядра (так делает подпись материала из Табеля).
                # Строка t1 удалена, поэтому простой счёт по индексу сдвинулся бы
                # и t2 приняли бы за t1 — проверяем, что этого не происходит.
                page.evaluate("""() => {
                  state.logs = state.logs.filter(l => l.truckId !== 't1');
                  __trip('l9','t1',10,10,23,{mode:'local'});
                  renderReport();
                }""")
                page.wait_for_timeout(300)
                page.evaluate("""() => {
                  const root=document.getElementById('paperReportContainer');
                  decoratePaper(root, getLogs(), getActiveLineIds(), findTruck);
                  decoratePaper(root, getLogs(), getActiveLineIds(), findTruck);
                }""")
                page.wait_for_timeout(300)
                twice = page.evaluate(READ)
                check(failures, "двойная декорация: строк сверху", len(twice["topRows"]), 2)
                check(failures, "двойная декорация: номера строк",
                      [r["no"] for r in twice["topRows"]], ["1", "2"])
                check(failures, "двойная декорация: объём t2 не переехал",
                      [r["volume"] for r in twice["topRows"] if "о198" in r["truck"]],
                      ["23 м³ / 1 р"])
                # Внизу t1 и t2 («по месту»), у t3 рейсов нет — строки нет.
                check(failures, "двойная декорация: нижних строк", len(twice["bottomRows"]), 2)
                check(failures, "двойная декорация: разделителей", twice["dividers"], 1)
                check(failures, "двойная декорация: направления внизу",
                      sorted(r["label"] for r in twice["bottomRows"]),
                      ["По месту", "По месту"])

                if errors:
                    failures.append("pageerror: " + repr(errors[:3]))
            finally:
                browser.close()
    finally:
        server.shutdown()

    for problem in failures:
        print("ПРОВАЛ:", problem)
    print("ИТОГ:", "OK" if not failures else f"{len(failures)} провалов")
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
