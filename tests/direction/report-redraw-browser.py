#!/usr/bin/env python3
"""Chromium-регрессия: повторная отрисовка сводки не ломает шапку листка.

Дефект 1.7.28: модуль направления заменял `.paper-total-info.innerHTML` и вместе
с текстом удалял живой узел `#paperTotalVolume`, в который ядро (`core.js`)
пишет объём. Второй `renderReport()` падал на присваивании в `null`
(`Cannot set properties of null`), поэтому сводка перестаёт обновляться.

Проверяется на настоящем DOM и настоящем `core.js` из канала:
  1) две последовательные отрисовки сводки — без ошибок страницы, узел объёма
     на месте и ровно один;
  2) рост числа рейсов между отрисовками — объём и число рейсов обновляются,
     разбивка по направлениям не дублируется;
  3) пустой листок (нет рейсов) — без ошибок, «0 м³ · 0 рейсов»;
  4) после пустого листка сводка снова рисуется с рейсами (идемпотентность).

Запуск (модуль и ядро берутся из указанной сборки, index.html не правится):
    python3 tests/direction/report-redraw-browser.py --chromium <chrome>
Негативная проверка (старый дефектный модуль из текущей страницы):
    python3 tests/direction/report-redraw-browser.py --chromium <chrome> --no-patch
    — ожидается падение «Cannot set properties of null» уже на второй отрисовке.
"""
import argparse
import http.server
import json
import threading
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
# Каталог сборки берём из version.json: после пересборки номер build меняется,
# и жёсткий путь проверял бы устаревшую копию канала.
DEFAULT_BUILD = ROOT / "working-test" / "build" / json.loads(
    (ROOT / "version.json").read_text(encoding="utf-8"))["build"]

# Начальное состояние смены: две машины, три рейса, у двух рейсов направление.
FIX = """(() => {
  hasPermission=()=>true; hasTabAccess=()=>true;
  document.body.setAttribute('data-perms-ready','1');
  const overlay=document.getElementById('authOverlay'); if(overlay) overlay.style.display='none';
  state.shift={id:'s',objectId:'o',objectName:'Объект Пушкин',startDate:'29.11.2026'};
  state.trucks=[
    {id:'t1',brand:'КАМАЗ',number:'А001АА77',defaultVol:12,isGAI:false},
    {id:'t2',brand:'VOLVO',number:'В002ВВ77',defaultVol:12,isGAI:false}
  ];
  window.__dirLogs=[
    {id:'l1',truckId:'t1',truckName:'КАМАЗ',volume:12,timeStr:'10:00',timestamp:Date.now()-7200000,shiftId:'s',createdBy:'П',createdByEmail:'e',destination:{mode:'default'}},
    {id:'l2',truckId:'t1',truckName:'КАМАЗ',volume:12,timeStr:'11:00',timestamp:Date.now()-3600000,shiftId:'s',createdBy:'П',createdByEmail:'e',destination:{mode:'local'}},
    {id:'l3',truckId:'t2',truckName:'VOLVO',volume:8,timeStr:'12:00',timestamp:Date.now()-1800000,shiftId:'s',createdBy:'П',createdByEmail:'e',destination:{mode:'object',label:'Новгородский пр.'}}
  ];
  state.logs=window.__dirLogs.slice();
  state.truckStatus={
    t1:{onLine:true,shiftId:'s',arriveStatus:'09:00',arriveTimestamp:Date.now()-9000000,cycleRevision:2,ttnRevision:0},
    t2:{onLine:true,shiftId:'s',arriveStatus:'09:30',arriveTimestamp:Date.now()-8000000,cycleRevision:1,ttnRevision:0}
  };
  document.querySelectorAll('.container').forEach(x=>x.style.display='block');
  document.querySelectorAll('.tab-content').forEach(x=>x.classList.remove('active'));
  const tab=document.getElementById('tab-report');
  if(tab){tab.classList.add('active');tab.style.display='block';
    document.querySelectorAll('.tab-content').forEach(x=>{if(x!==tab)x.style.display='none';});}
  try { renderReport(); } catch (e) { /* дефектный модуль может упасть уже здесь */ }
  return true;
})()"""

# Добавить обычный рейс самосвалу t1 (направление по умолчанию) и перерисовать
# сводку: «Общий объём» — все рейсы смены, поэтому он растёт вместе с рейсом.
GROW = """
  const next=window.__dirLogs.length+1;
  window.__dirLogs.push({id:'l'+next,truckId:'t1',truckName:'КАМАЗ',volume:12,timeStr:'13:00',
    timestamp:Date.now()-600000,shiftId:'s',createdBy:'П',createdByEmail:'e',destination:{mode:'default'}});
  state.logs=window.__dirLogs.slice();
  renderReport();
"""

EMPTY = """
  window.__dirLogs=state.logs.slice();
  state.logs=[];
  renderReport();
"""

RESTORE = """
  state.logs=window.__dirLogs.slice();
  renderReport();
"""

# Слепок шапки листка: сколько живых узлов объёма и счётчиков, что написано.
SHEET = """() => {
  const root=document.getElementById('paperReportContainer');
  const info=root.querySelector('.paper-total-info');
  const dir=root.querySelector('.paper-direction-totals');
  return {
    totalInfo: info?info.textContent.replace(/\\s+/g,' ').trim():null,
    volumeNodes: document.querySelectorAll('#paperTotalVolume').length,
    volumeText: (document.getElementById('paperTotalVolume')||{}).textContent||null,
    countNodes: root.querySelectorAll('.paper-trip-count').length,
    dirBlocks: root.querySelectorAll('.paper-direction-totals').length,
    dirLines: dir?[...dir.children].map(x=>[
      (x.querySelector('.paper-dir-name')||{}).textContent||'',
      (x.querySelector('.paper-dir-vol')||{}).textContent||''
    ]):[],
    groups: root.querySelectorAll('tr.paper-dir-row').length,
    dividers: root.querySelectorAll('tr.paper-dir-divider').length,
    rows: root.querySelectorAll('.paper-table tbody tr').length
  };
}"""


def draw(page, body):
    """Выполнить отрисовку сводки на странице и вернуть текст ошибки или None.

    Падение внутри страницы (например, «Cannot set properties of null») не должно
    обрывать прогон: негативный режим обязан показать его как провал проверки.
    """
    script = ("() => { try { " + body + "\nreturn null; } "
              "catch (error) { return String((error && error.message) || error); } }")
    try:
        return page.evaluate(script)
    except Exception as exc:  # страница целиком недоступна
        return str(exc)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--chromium", default=None)
    parser.add_argument("--build", default=str(DEFAULT_BUILD),
                        help="каталог сборки, из которой берутся core.js и direction-ui.js")
    parser.add_argument("--no-patch", action="store_true",
                        help="не подменять модули: проверять то, что грузит index.html")
    args = parser.parse_args()

    build = Path(args.build).resolve()
    core_source = (build / "core.js").read_text(encoding="utf-8")
    direction_source = (build / "direction-ui.js").read_text(encoding="utf-8")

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
            browser = play.chromium.launch(executable_path=args.chromium, headless=True,
                                           chromium_sandbox=False)
            try:
                context = browser.new_context(viewport={"width": 393, "height": 852},
                                              device_scale_factor=3, service_workers="block")
                page = context.new_page()
                if not args.no_patch:
                    def serve(route):
                        route.fulfill(status=200, content_type="application/javascript",
                                      body=direction_source)
                    page.route("**/direction-ui.js", serve)
                    page.route("**/core.js", lambda route: route.fulfill(
                        status=200, content_type="application/javascript", body=core_source))
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.goto(f"http://127.0.0.1:{server.server_port}/index-working-test.html",
                          wait_until="domcontentloaded")
                page.wait_for_timeout(2500)

                page.evaluate(FIX)
                page.wait_for_timeout(300)
                first = page.evaluate(SHEET)
                if first["volumeNodes"] != 1:
                    failures.append("после первой отрисовки узлов #paperTotalVolume: "
                                    + str(first["volumeNodes"]))
                if first["totalInfo"] != "Общий объём: 32 м³ · 3 рейса":
                    failures.append("шапка после первой отрисовки: " + str(first["totalInfo"]))
                if len(first["dirLines"]) != 3:
                    failures.append("в шапке не три направления: " + repr(first["dirLines"]))
                if first["groups"] != 2:
                    failures.append("нижних строк не две: " + str(first["groups"]))

                # 2. Вторая отрисовка — здесь прежняя версия падала в core.js.
                draw_error = draw(page, "renderReport();")
                page.wait_for_timeout(200)
                if draw_error:
                    failures.append("вторая отрисовка упала: " + draw_error)
                second = page.evaluate(SHEET)
                if errors:
                    failures.append("pageerror на повторной отрисовке: " + repr(errors[:3]))
                if second["volumeNodes"] != 1:
                    failures.append("после второй отрисовки узлов #paperTotalVolume: "
                                    + str(second["volumeNodes"]))
                if second["totalInfo"] != first["totalInfo"]:
                    failures.append("шапка изменилась без новых данных: "
                                    + str(second["totalInfo"]))
                if second["dirBlocks"] != 1 or second["countNodes"] != 1:
                    failures.append("разбивка задублировалась: блоков "
                                    + str(second["dirBlocks"]) + ", счётчиков "
                                    + str(second["countNodes"]))
                if second["volumeText"] != "32 м³":
                    failures.append("объём в живом узле: " + str(second["volumeText"]))

                # 3. Рост числа рейсов в верхней таблице: 3 → 4, объём 32 → 44.
                draw_error = draw(page, GROW)
                page.wait_for_timeout(200)
                if draw_error:
                    failures.append("отрисовка после роста рейсов упала: " + draw_error)
                grown = page.evaluate(SHEET)
                if errors:
                    failures.append("pageerror после добавления рейса: " + repr(errors[:3]))
                if grown["totalInfo"] != "Общий объём: 44 м³ · 4 рейса":
                    failures.append("шапка после роста рейсов: " + str(grown["totalInfo"]))
                if grown["volumeText"] != "44 м³":
                    failures.append("объём после роста рейсов: " + str(grown["volumeText"]))
                if grown["dirBlocks"] != 1 or grown["countNodes"] != 1:
                    failures.append("разбивка задублировалась после роста: блоков "
                                    + str(grown["dirBlocks"]) + ", счётчиков "
                                    + str(grown["countNodes"]))
                if ["По месту", "12 м³"] not in grown["dirLines"]:
                    failures.append("«по месту» не пересчитано: " + repr(grown["dirLines"]))
                if grown["groups"] != 2 or grown["dividers"] != 1:
                    failures.append("нижние строки не пересобраны: строк "
                                    + str(grown["groups"]) + ", разделителей "
                                    + str(grown["dividers"]))

                # 4. Пустой листок: рейсов нет.
                draw_error = draw(page, EMPTY)
                page.wait_for_timeout(200)
                if draw_error:
                    failures.append("отрисовка пустого листка упала: " + draw_error)
                empty = page.evaluate(SHEET)
                if errors:
                    failures.append("pageerror на пустом листке: " + repr(errors[:3]))
                if empty["volumeNodes"] != 1:
                    failures.append("на пустом листке узлов #paperTotalVolume: "
                                    + str(empty["volumeNodes"]))
                if empty["totalInfo"] != "Общий объём: 0 м³ · 0 рейсов":
                    failures.append("шапка пустого листка: " + str(empty["totalInfo"]))
                if empty["dirBlocks"] != 0 or empty["groups"] != 0 or empty["dividers"] != 0:
                    failures.append("на пустом листке осталась разбивка по направлениям")

                # 5. Снова с рейсами: декорация обязана восстановиться.
                draw_error = draw(page, RESTORE)
                page.wait_for_timeout(200)
                if draw_error:
                    failures.append("отрисовка после возврата рейсов упала: " + draw_error)
                back = page.evaluate(SHEET)
                if errors:
                    failures.append("pageerror после возврата рейсов: " + repr(errors[:3]))
                if back["totalInfo"] != "Общий объём: 44 м³ · 4 рейса":
                    failures.append("шапка после возврата рейсов: " + str(back["totalInfo"]))
                if back["dirBlocks"] != 1 or back["groups"] != 2:
                    failures.append("разбивка не восстановилась: блоков "
                                    + str(back["dirBlocks"]) + ", групп " + str(back["groups"]))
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
