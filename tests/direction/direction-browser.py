#!/usr/bin/env python3
"""Chromium smoke: направление материала в шапке листка и в PNG.

Проверяет то, что не видно юнит-тестам:
  * общая шапка листка показывает объём и число рейсов одной строкой,
    а разбивка по направлениям не повторяет счётчик;
  * «уехавшие» рейсы переезжают в нижние строки таблицы: разделитель,
    номер рейса в своей клетке, направление под госномером;
  * выгрузка PNG получает уже размеченный узел листка через реальный hook
    html2pdf.Worker.prototype.from (core.js не правится). Библиотека отложена
    до первого экспорта (пункт 19 плана), поэтому хук проверяется после
    загрузки группы «экспорт», а не по таймеру на старте.
"""
import argparse
import http.server
import threading
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]

FIX = """(() => {
  hasPermission=()=>true; hasTabAccess=()=>true;
  document.body.setAttribute('data-perms-ready','1');
  window.__directionMaterialName=()=>'Гранулят Пушкин';
  state.shift={id:'s',objectId:'o',objectName:'Объект Пушкин',startDate:'29.11.2026'};
  state.trucks=[
    {id:'t1',brand:'КАМАЗ',number:'А001АА77',defaultVol:12,isGAI:false},
    {id:'t2',brand:'VOLVO',number:'В002ВВ77',defaultVol:12,isGAI:false}
  ];
  state.logs=[
    {id:'l1',truckId:'t1',truckName:'КАМАЗ',volume:12,timeStr:'10:00',timestamp:Date.now()-7200000,shiftId:'s',createdBy:'П',createdByEmail:'e',destination:{mode:'default'}},
    {id:'l2',truckId:'t1',truckName:'КАМАЗ',volume:12,timeStr:'11:00',timestamp:Date.now()-3600000,shiftId:'s',createdBy:'П',createdByEmail:'e',destination:{mode:'local'}},
    {id:'l3',truckId:'t2',truckName:'VOLVO',volume:8,timeStr:'12:00',timestamp:Date.now()-1800000,shiftId:'s',createdBy:'П',createdByEmail:'e',destination:{mode:'object',label:'Новгородский пр.'}}
  ];
  state.truckStatus={
    t1:{onLine:true,shiftId:'s',arriveStatus:'09:00',arriveTimestamp:Date.now()-9000000,cycleRevision:2,ttnRevision:0},
    t2:{onLine:true,shiftId:'s',arriveStatus:'09:30',arriveTimestamp:Date.now()-8000000,cycleRevision:1,ttnRevision:0}
  };
  document.querySelectorAll('.container').forEach(x=>x.style.display='block');
  document.querySelectorAll('.tab-content').forEach(x=>x.classList.remove('active'));
  const tab=document.getElementById('tab-report');
  if(tab){tab.classList.add('active');tab.style.display='block';document.querySelectorAll('.tab-content').forEach(x=>{if(x!==tab)x.style.display='none';});}
  renderReport();
  return true;
})()"""

SHEET = """() => {
  const root=document.getElementById('paperReportContainer');
  const info=root.querySelector('.paper-total-info');
  const dir=root.querySelector('.paper-direction-totals');
  return {
    totalInfo: info?info.textContent.trim():null,
    dirLines: dir?[...dir.children].map(x=>[
      (x.querySelector('.paper-dir-name')||{}).textContent||'',
      (x.querySelector('.paper-dir-vol')||{}).textContent||''
    ]):[],
    countWordsInDir: dir?(dir.textContent.match(/рейс/g)||[]).length:0,
    dividers: root.querySelectorAll('tr.paper-dir-divider').length,
    sectionRows: root.querySelectorAll('tr.paper-dir-row').length,
    sectionLabels: [...root.querySelectorAll('tr.paper-dir-row .paper-dir-label')].map(x=>x.textContent.trim()),
    sectionTrips: [...root.querySelectorAll('tr.paper-dir-row .paper-trip-num')].map(x=>x.textContent.trim()),
    // Цветовая маркировка: цвет названия в шапке и цвет плашки снизу — один и тот же.
    headerColors: dir?[...dir.children].map(x=>({
      name: (x.querySelector('.paper-dir-name')||{}).textContent||'',
      color: getComputedStyle(x.querySelector('.paper-dir-name')).color
    })):[],
    sectionColors: [...root.querySelectorAll('tr.paper-dir-row')].map(tr=>({
      name: (tr.querySelector('.paper-dir-label')||{}).textContent||'',
      color: getComputedStyle(tr.querySelector('.paper-dir-label')).borderLeftColor
    })),
    matrixRows: root.querySelectorAll('tbody tr:not(.paper-dir-divider):not(.paper-dir-row)').length
  };
}"""

PROBE = """() => {
  window.__from=[]; window.__err=[];
  const showErr=window.showError; window.showError=(m)=>{window.__err.push(String(m));};
  const lib=window.html2pdf;
  if(!lib || !lib.Worker || !lib.Worker.prototype || typeof lib.Worker.prototype.from!=='function'){
    window.__err.push('html2pdf.Worker.prototype.from недоступен');
    return false;
  }
  const proto=lib.Worker.prototype, original=proto.from;
  proto.from=function(src){
    const result=original.apply(this,arguments);
    const node=src&&src.querySelector?src:null;
    window.__from.push({
      hasDir:!!(node&&node.querySelector('.paper-direction-totals')),
      hasSection:!!(node&&node.querySelector('tr.paper-dir-row')),
      hasDivider:!!(node&&node.querySelector('tr.paper-dir-divider')),
      total:node?((node.querySelector('.paper-total-info')||{}).textContent||null):null
    });
    return result;
  };
  return true;
}"""


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--chromium", default=None)
    parser.add_argument("--build", default=None,
                        help="каталог сборки: core.js и direction-ui.js берутся из него, "
                             "а не из index.html (проверка правленого модуля)")
    args = parser.parse_args()
    build = Path(args.build).resolve() if args.build else None

    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *args):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    failures = []
    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(executable_path=args.chromium, headless=True, chromium_sandbox=False)
            try:
                context = browser.new_context(viewport={"width": 393, "height": 852},
                                              device_scale_factor=3, service_workers="block",
                                              accept_downloads=True)
                page = context.new_page()
                if build:
                    page.route("**/core.js", lambda route: route.fulfill(
                        status=200, content_type="application/javascript",
                        body=(build / "core.js").read_text(encoding="utf-8")))
                    page.route("**/direction-ui.js", lambda route: route.fulfill(
                        status=200, content_type="application/javascript",
                        body=(build / "direction-ui.js").read_text(encoding="utf-8")))
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.goto(f"http://127.0.0.1:{server.server_port}/index-working-test.html", wait_until="domcontentloaded")
                page.wait_for_timeout(2500)
                # Пункт 19 плана: html2pdf грузится по требованию. На старте
                # библиотеки в странице нет — это отложенность, а не потеря
                # хука. Хук ставится на прототип Worker сразу после загрузки
                # группы «экспорт» (событие wt-lazy-loaded), поэтому проверка
                # хука идёт после первого требования экспорта.
                lazy = page.evaluate(
                    "() => ({lazy: !!(window.__wtLazy && typeof window.__wtLazy.load === 'function'),"
                    " loaded: typeof window.html2pdf === 'function',"
                    " state: window.__wtLazy ? window.__wtLazy.state('export') : 'none'})")
                if not lazy["lazy"]:
                    failures.append("нет загрузчика отложенных групп (window.__wtLazy)")
                if lazy["loaded"] or lazy["state"] == "loaded":
                    failures.append("html2pdf загружен до первого экспорта: отложенность потеряна")
                if lazy["lazy"]:
                    page.evaluate("async () => { await window.__wtLazy.load('export'); return true; }")
                    page.wait_for_function(
                        "() => !!(window.html2pdf && window.html2pdf.Worker"
                        " && window.html2pdf.Worker.prototype.from.__directionWrapped)",
                        timeout=15000)
                page.evaluate(FIX)
                page.wait_for_timeout(400)

                sheet = page.evaluate(SHEET)
                if sheet["totalInfo"] != "Общий объём: 32 м³ · 3 рейса":
                    failures.append("шапка листка: " + str(sheet["totalInfo"]))
                if sheet["countWordsInDir"] != 0:
                    failures.append("счётчик рейсов дублируется в разбивке")
                if len(sheet["dirLines"]) != 3:
                    failures.append("в шапке не три направления: " + repr(sheet["dirLines"]))
                # Строка материала по умолчанию — только рейсы верхней таблицы
                # (12 м³). Рейсы «по месту» и на объект идут строками направлений.
                if sheet["dirLines"][0] != ["По умолчанию (Гранулят Пушкин)", "12 м³"]:
                    failures.append("строка материала по умолчанию в шапке: " + repr(sheet["dirLines"][:1]))
                if sheet["dividers"] != 1:
                    failures.append("разделителей нижней части не один: " + str(sheet["dividers"]))
                if sheet["sectionRows"] != 2:
                    failures.append("нижних строк не две: " + str(sheet["sectionRows"]))
                if sheet["sectionLabels"] != ["По месту", "Новгородский пр."]:
                    failures.append("направления нижних строк: " + repr(sheet["sectionLabels"]))
                if sheet["sectionTrips"] != ["2", "1"]:
                    failures.append("номера рейсов нижних строк: " + repr(sheet["sectionTrips"]))
                header_colors = {item["name"]: item["color"] for item in sheet["headerColors"]}
                for item in sheet["sectionColors"]:
                    if header_colors.get(item["name"]) != item["color"]:
                        failures.append("цвет направления в шапке и внизу разный: "
                                        + item["name"] + " " + repr(header_colors.get(item["name"]))
                                        + " / " + repr(item["color"]))
                if len({item["color"] for item in sheet["sectionColors"]}) != 2:
                    failures.append("направления покрашены не разными цветами: "
                                    + repr(sheet["sectionColors"]))
                # t1 имеет рейс «как все» — остаётся сверху; t2 уехал целиком и
                # из верхней таблицы уходит.
                if sheet["matrixRows"] != 1:
                    failures.append("в верхней таблице осталось не одна строка: " + str(sheet["matrixRows"]))

                probed = page.evaluate(PROBE)
                if not probed:
                    failures.append("проверка PNG не установлена: html2pdf недоступен")
                page.evaluate(
                    "() => { const p = exportCurrentReportPNG('regular');"
                    " if (p && typeof p.catch === 'function')"
                    "  p.catch(error => window.__err.push(String(error && error.message || error))); }"
                )
                page.wait_for_timeout(12000)
                png = page.evaluate("() => ({from: window.__from, err: window.__err})")
                if png["err"]:
                    failures.append("ошибка PNG: " + repr(png["err"]))
                if not png["from"]:
                    failures.append("PNG не дошёл до html2pdf.from")
                else:
                    node = png["from"][0]
                    if not node["hasDir"]:
                        failures.append("в PNG нет разбивки по направлениям")
                    if not node["hasSection"]:
                        failures.append("в PNG нет нижних строк направлений")
                    if not node["hasDivider"]:
                        failures.append("в PNG нет разделителя нижней части")
                    if node["total"] != "Общий объём: 32 м³ · 3 рейса":
                        failures.append("шапка PNG: " + str(node["total"]))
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
