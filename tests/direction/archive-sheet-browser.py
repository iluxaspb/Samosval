#!/usr/bin/env python3
"""Архивный листок = листок сводки: направления, материалы и отметка «Д».

Владелец, 29.11.2026: «лист архива должен быть ровно таким, как лист смены,
которую закрываем», и «у самосвалов, у которых не забрали ТТН, — дубликат:
большая Д в графе сразу после последнего рейса и маленькая красная Д у номера».

Проверяет:
  * архивный листок строится тем же кодом (buildReportHTML + decoratePaper),
    поэтому шапка направлений, верхняя таблица и нижние строки совпадают
    с живым листком при одинаковых рейсах;
  * у машины без забранной ТТН стоит большая «Д» в клетке сразу после
    последнего рейса и маленькая «Д» у номера;
  * у машины с забранной ТТН отметки нет, последний рейс обведён;
  * данные берутся из записи архива, а не из живой смены (имена и рейсы
    на момент закрытия).
"""
import http.server
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]

# Смена 29.11.2026, «Сетевая ул.»: три самосвала, «по месту» 69 м³ и
# материал по умолчанию 207 м³, плюс две машины ГАИ без отметок.
SETUP = """(() => {
  hasPermission=()=>true; hasTabAccess=()=>true;
  document.body.setAttribute('data-perms-ready','1');
  window.__directionMaterialName=()=>'Гранулят Пушкин';
  // Название материала архива читается из настроек его объекта, а не из
  // текущей смены; в тесте объект 'o' отдаёт то же имя.
  window.directionMaterialLabelFor=()=>Promise.resolve('Гранулят Пушкин');
  const overlay=document.getElementById('authOverlay'); if(overlay) overlay.style.display='none';
  const now=Date.now();
  state.shift={id:'s',objectId:'o',objectName:'Сетевая ул.',startDate:'29.11.2026'};
  state.trucks=[
    {id:'t1',brand:'Мерседес',number:'к670хм199',defaultVol:23,isGAI:false},
    {id:'t2',brand:'Ивеко',number:'с560ан178',defaultVol:23,isGAI:false},
    {id:'t3',brand:'Мерседес',number:'о198хт98',defaultVol:23,isGAI:false},
    {id:'g1',brand:'Ман',number:'у513ер198',defaultVol:0,isGAI:true},
    {id:'g2',brand:'Хово',number:'а927кс778',defaultVol:0,isGAI:true}
  ];
  state.logs=[];
  state.truckStatus={
    t1:{onLine:true,shiftId:'s',arriveStatus:'08:10',arriveTimestamp:now-3600000,cycleRevision:0,ttnRevision:0,noReturn:true},
    t2:{onLine:true,shiftId:'s',arriveStatus:'08:20',arriveTimestamp:now-3500000,cycleRevision:0,ttnRevision:0,ttnStatus:true},
    t3:{onLine:true,shiftId:'s',arriveStatus:'08:30',arriveTimestamp:now-3400000,cycleRevision:0,ttnRevision:0,ttnStatus:true},
    g1:{onLine:true,shiftId:'s',isGAI:true,arriveStatus:'08:40',arriveTimestamp:now-3300000},
    g2:{onLine:true,shiftId:'s',isGAI:true,arriveStatus:'08:50',arriveTimestamp:now-3200000}
  };
  document.querySelectorAll('.container').forEach(x=>x.style.display='block');
  document.querySelectorAll('.tab-content').forEach(x=>x.classList.remove('active'));
  const tab=document.getElementById('tab-report');
  if(tab){tab.classList.add('active');tab.style.display='block';
    document.querySelectorAll('.tab-content').forEach(x=>{if(x!==tab)x.style.display='none';});}
  window.__trip=(id,truckId,h,m,volume,destination,isGAI,material)=>{
    const ts=now-((12-h)*60+(60-m))*60000;
    state.logs.push({id,truckId,truckName:'',volume,
      timeStr:String(h).padStart(2,'0')+':'+String(m).padStart(2,'0'),
      timestamp:ts,shiftId:'s',createdBy:'Погорелов Данила',createdByEmail:'e',destination,
      material:material||'',isGAI:!!isGAI});
  };
  // Рейсы как в закрытой смене: t1 — три «по месту» с песком и один обычный,
  // t2 и t3 — обычные, ГАИ — свои.
  __trip('l1','t1',9,52,23,{mode:'local'},false,'Песок');
  __trip('l2','t1',11,10,23,{mode:'local'},false,'Песок');
  __trip('l3','t1',14,36,23,{mode:'local'},false,'Песок');
  __trip('l4','t1',17,7,23,{mode:'default'});
  __trip('l5','t2',10,5,23,{mode:'default'});
  __trip('l6','t2',12,20,23,{mode:'default'});
  __trip('l7','t2',14,0,23,{mode:'default'});
  __trip('l8','t2',16,10,23,{mode:'default'});
  __trip('l9','t3',10,40,23,{mode:'default'});
  __trip('l10','t3',13,15,23,{mode:'default'});
  __trip('l11','t3',15,5,23,{mode:'default'});
  __trip('l12','t3',17,30,23,{mode:'default'});
  __trip('g1','g1',11,0,0,{mode:'default'},true);
  __trip('g2','g2',12,0,0,{mode:'default'},true);
  // Запись архива — снимок на момент закрытия: свои имена машин, рейсы и ТТН.
  window.__archiveRecord={
    id:'a1',objectId:'o',objectName:'Сетевая ул.',date:'29.11.2026',
    activeLineIds:['t1','t2','t3','g1','g2'],
    logs:state.logs.map(l=>({...l,truckName:(state.trucks.find(t=>t.id===l.truckId)||{}).brand+' '+((state.trucks.find(t=>t.id===l.truckId)||{}).number||'')})),
    ttnStatus:{t2:true,t3:true}
  };
  state.archive=[__archiveRecord];
  renderReport();
  return true;
})()"""

# Снимок листка: шапка направлений, верхние строки, нижние строки, отметки «Д».
READ = """(sel) => {
  const root=document.querySelector(sel);
  if(!root) return null;
  const top=[...root.querySelectorAll('tbody tr:not(.paper-dir-divider):not(.paper-dir-row)')];
  const bottom=[...root.querySelectorAll('tbody tr.paper-dir-row')];
  return {
    header: [...root.querySelectorAll('.paper-direction-line')].map(x=>[
      (x.querySelector('.paper-dir-name')||{}).textContent||'',
      (x.querySelector('.paper-dir-vol')||{}).textContent||''
    ]),
    total: (root.querySelector('.paper-total-info')||{}).textContent.replace(/\\s+/g,' ').trim(),
    topRows: top.map(tr=>({
      no: tr.children[0] ? tr.children[0].textContent.trim() : '',
      truck: tr.children[1] ? tr.children[1].textContent.replace(/\\s+/g,' ').trim() : '',
      badge: tr.querySelectorAll('.paper-absent-badge').length,
      marks: [...tr.querySelectorAll('.paper-absent-mark')].map(m=>({
        text: m.textContent.trim(),
        overlay: m.classList.contains('overlay'),
        cell: m.closest('td') ? [...m.closest('td').parentElement.children].indexOf(m.closest('td')) : -1
      })),
      circles: tr.querySelectorAll('.hand-drawn-circle').length,
      lastTripCell: [...tr.children].reduce((last, cell, i) =>
        cell.querySelector('.paper-trip-num') ? i : last, -1)
    })),
    bottomRows: bottom.map(tr=>({
      truck: tr.children[1] ? tr.children[1].textContent.replace(/\\s+/g,' ').trim() : '',
      label: (tr.querySelector('.paper-dir-label')||{}).textContent||'',
      trips: [...tr.querySelectorAll('.paper-trip-num')].map(x=>x.textContent.trim())
    })),
    dividers: root.querySelectorAll('tr.paper-dir-divider').length,
    frozen: !!root.querySelector('[data-frozen-archive]')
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
                page.goto(f"http://127.0.0.1:{server.server_port}/index-working-test.html",
                          wait_until="domcontentloaded")
                page.wait_for_timeout(2500)
                page.evaluate(SETUP)
                page.wait_for_timeout(400)

                live = page.evaluate(READ, "#paperReportContainer")
                if live is None:
                    failures.append("живой листок не найден")
                    raise SystemExit(1)

                # Открываем архивный листок из записи архива.
                page.evaluate("() => openArchiveModal('a1')")
                page.wait_for_timeout(600)
                archive = page.evaluate(READ, "#modalArchiveBody")
                if archive is None:
                    failures.append("архивный листок не найден")
                    raise SystemExit(1)

                # 1. Архив повторяет живой листок: направления, строки, итоги.
                check(failures, "шапка направлений = живая", archive["header"], live["header"])
                check(failures, "итог = живой", archive["total"], live["total"])
                check(failures, "строк сверху", len(archive["topRows"]), len(live["topRows"]))
                check(failures, "нижних строк", len(archive["bottomRows"]), len(live["bottomRows"]))
                check(failures, "разделителей", archive["dividers"], live["dividers"])
                check(failures, "архив помечен как замороженный (PNG не перерисует)", archive["frozen"], True)
                # В шапке три строки: материалы по всем рейсам (гранулят 207,
                # песок 69) и уехавшее «По месту».
                check(failures, "шапка: три строки", len(archive["header"]), 3)
                check(failures, "шапка: материал по умолчанию",
                      archive["header"][0] if archive["header"] else None,
                      ["По умолчанию (Гранулят Пушкин)", "207 м³"])
                check(failures, "шапка: материал «Песок» по всем рейсам",
                      archive["header"][1] if len(archive["header"]) > 1 else None,
                      ["Песок", "69 м³"])
                check(failures, "шапка: направление «По месту»",
                      archive["header"][2] if len(archive["header"]) > 2 else None, ["По месту", "69 м³"])
                # «Общий объём» — только рейсы верхней таблицы: 207 м³, 9 рейсов.
                # Рейсы «по месту» (69 м³) в него не входят, иначе было бы 276.
                check(failures, "архив: общий объём без «по месту»", archive["total"],
                      "Общий объём: 207 м³ · 9 рейсов")
                check(failures, "нижние строки не пусты", bool(archive["bottomRows"]), True)

                # 2. Большая «Д» стоит в клетке сразу после последнего рейса.
                t1 = [r for r in archive["topRows"] if "к670" in r["truck"]]
                check(failures, "архив: t1 сверху", len(t1), 1)
                if t1:
                    check(failures, "архив: у t1 большая Д", [m["text"] for m in t1[0]["marks"]], ["Д"])
                    check(failures, "архив: Д не поверх клетки",
                          [m["overlay"] for m in t1[0]["marks"]], [False])
                    # Клетка 0 — «№», 1 — самосвал, 2.. — восемь колонок рейсов.
                    # У t1 остался один обычный рейс; Д должна стоять ровно в
                    # следующей клетке за последним рейсом.
                    check(failures, "архив: Д сразу после последнего рейса",
                          [m["cell"] for m in t1[0]["marks"]], [t1[0]["lastTripCell"] + 1])
                    check(failures, "архив: у t1 маленькая Д у номера", t1[0]["badge"], 1)
                    check(failures, "архив: у t1 нет обводки (ТТН не забрана)",
                          t1[0]["circles"], 0)

                # 3. У машины с забранной ТТН отметок нет, последний рейс обведён.
                t2 = [r for r in archive["topRows"] if "с560" in r["truck"]]
                check(failures, "архив: t2 сверху", len(t2), 1)
                if t2:
                    check(failures, "архив: у t2 нет Д", t2[0]["marks"], [])
                    check(failures, "архив: у t2 нет бейджа", t2[0]["badge"], 0)
                    check(failures, "архив: у t2 последний рейс обведён", t2[0]["circles"], 1)

                # 4. Живой листок ставит ту же отметку по своему флагу
                #    «больше не приедет» — схема одна и та же.
                live_t1 = [r for r in live["topRows"] if "к670" in r["truck"]]
                check(failures, "живой листок: у t1 большая Д",
                      [m["text"] for r in live_t1 for m in r["marks"]], ["Д"])
                check(failures, "живой листок: у t1 маленькая Д",
                      [r["badge"] for r in live_t1], [1])

                # 5. Переключение на лист ГАИ в архиве работает и не ломает листок.
                page.evaluate("() => toggleArchiveReportType()")
                page.wait_for_timeout(400)
                gai = page.evaluate(READ, "#modalArchiveBody")
                if gai is None:
                    failures.append("архивный листок ГАИ не найден")
                else:
                    check(failures, "архив ГАИ: строк", len(gai["topRows"]), 2)
                    check(failures, "архив ГАИ: шапки направлений нет", gai["header"], [])
                    check(failures, "архив ГАИ: отметок Д нет",
                          [m["text"] for r in gai["topRows"] for m in r["marks"]], [])
                    check(failures, "архив ГАИ: бейджей Д нет",
                          [r["badge"] for r in gai["topRows"]], [0, 0])
                page.evaluate("() => toggleArchiveReportType()")
                page.wait_for_timeout(300)
                back = page.evaluate(READ, "#modalArchiveBody")
                if back:
                    check(failures, "возврат на обычный лист", back["header"], archive["header"])

                # 6. Архив показывает снимок, а не живую смену: убираем рейс
                #    из живой смены — архивный листок не меняется.
                page.evaluate("""() => {
                  state.logs = state.logs.filter(l => l.id !== 'l4');
                  renderReport();
                  openArchiveModal('a1');
                }""")
                page.wait_for_timeout(400)
                frozen = page.evaluate(READ, "#modalArchiveBody")
                if frozen:
                    check(failures, "архив не зависит от живой смены",
                          frozen["total"], archive["total"])
                    check(failures, "архив: отметки Д сохранены",
                          [m["text"] for r in frozen["topRows"] for m in r["marks"]], ["Д"])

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
