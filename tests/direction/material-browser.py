#!/usr/bin/env python3
"""Материал рейса в листке сводки: шапка, строки, плашки.

Проверяет настоящую отрисовку листка в браузере: материал по умолчанию,
добавленный материал и направление. База Табеля создаётся только в профиле
браузера теста, ничего не публикуется.
"""
import http.server
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]

SEED = """() => new Promise((ok, no) => {
  const open = indexedDB.open('samosval_tabel_v2_v1_test_scope', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('state');
  open.onerror = () => no(open.error);
  open.onsuccess = () => {
    const db = open.result;
    const tx = db.transaction('state', 'readwrite');
    tx.objectStore('state').put({records: {
      'o/config': {revision: 3, data: {
        currentMaterial: 'Пушкин АБЗ-1',
        lineDestination: 'Пушкин',
        destinations: ['Пушкин', 'Сетевая ул.']
      }}
    }, jobs: [], history: []}, 'main');
    tx.oncomplete = () => { db.close(); ok(true); };
    tx.onerror = () => no(tx.error);
  };
})"""

SETUP = """(() => {
  hasPermission=()=>true; hasTabAccess=()=>true;
  document.body.setAttribute('data-perms-ready','1');
  const overlay=document.getElementById('authOverlay'); if(overlay) overlay.style.display='none';
  state.shift={id:'s',objectId:'o',objectName:'Сетевая ул.',startDate:'29.11.2026'};
  state.trucks=[
    {id:'t1',brand:'Мерседес',number:'к670хм199',defaultVol:12,isGAI:false},
    {id:'t2',brand:'Ивеко',number:'с560ан178',defaultVol:12,isGAI:false}];
  const now=Date.now();
  state.logs=[
    {id:'l1',truckId:'t1',truckName:'',volume:23,timeStr:'09:10',timestamp:now-7200000,
     shiftId:'s',createdBy:'П',createdByEmail:'e',destination:{mode:'default'}},
    {id:'l2',truckId:'t1',truckName:'',volume:23,timeStr:'10:10',timestamp:now-5400000,
     shiftId:'s',createdBy:'П',createdByEmail:'e',destination:{mode:'default'}},
    {id:'l3',truckId:'t2',truckName:'',volume:18,timeStr:'09:40',timestamp:now-6300000,
     shiftId:'s',createdBy:'П',createdByEmail:'e',destination:{mode:'default'},material:'Обочина'},
    {id:'l4',truckId:'t2',truckName:'',volume:18,timeStr:'10:40',timestamp:now-4500000,
     shiftId:'s',createdBy:'П',createdByEmail:'e',destination:{mode:'local'}},
    {id:'l5',truckId:'t1',truckName:'',volume:23,timeStr:'11:40',timestamp:now-3600000,
     shiftId:'s',createdBy:'П',createdByEmail:'e',destination:{mode:'object',label:'Карьер'},material:'Песок'}];
  state.truckStatus={
    t1:{onLine:true,shiftId:'s',arriveStatus:'08:10',arriveTimestamp:now-9000000,cycleRevision:5,ttnRevision:0},
    t2:{onLine:true,shiftId:'s',arriveStatus:'08:20',arriveTimestamp:now-8800000,cycleRevision:4,ttnRevision:0}};
  const wrapper=document.getElementById('paperReportWrapper');
  if(wrapper)wrapper.style.display='block';
  document.querySelectorAll('.tab-content').forEach(x=>x.classList.remove('active'));
  const tab=document.getElementById('tab-report');
  if(tab){tab.classList.add('active');tab.style.display='block';
    document.querySelectorAll('.tab-content').forEach(x=>{if(x!==tab)x.style.display='none';});}
  renderReport();
  return true;
})()"""

READ = """() => {
  const root=document.getElementById('paperReportContainer');
  const lines=[...root.querySelectorAll('.paper-direction-line')].map(l=>({
    name:(l.querySelector('.paper-dir-name')||{}).textContent,
    volume:(l.querySelector('.paper-dir-vol')||{}).textContent,
    material:l.classList.contains('is-material')
  }));
  const total=(root.querySelector('.paper-total-info')||{}).textContent||'';
  const plates=[...root.querySelectorAll('.paper-dir-label')].map(x=>x.textContent);
  const rows=[...root.querySelectorAll('tr.paper-dir-row')].map(r=>r.textContent.replace(/\\s+/g,' ').trim());
  return {lines, total: total.replace(/\\s+/g,' ').trim(), plates, rows};
}"""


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
                page.wait_for_timeout(2000)
                page.evaluate(SEED)
                page.reload(wait_until="domcontentloaded")
                page.wait_for_timeout(2000)
                page.evaluate(SETUP)
                page.wait_for_timeout(1500)
                data = page.evaluate(READ)
                names = [line["name"] for line in data["lines"]]
                volumes = [line["volume"] for line in data["lines"]]

                # Шапка: сначала материалы рейсов верхней таблицы (направление
                # по умолчанию), затем направления. Материал по умолчанию
                # (гранулят) — 23+23 = 46 м³ из рейсов по умолчанию; «Обочина»
                # тоже рейс по умолчанию — отдельной строкой. Песок ушёл на
                # объект, поэтому печатается строкой направления «Карьер».
                if names[:2] != ["По умолчанию (Пушкин АБЗ-1 Пушкин)", "Обочина"]:
                    failures.append("порядок материалов в шапке: " + repr(names))
                if volumes[:2] != ["46 м³", "18 м³"]:
                    failures.append("объёмы материалов: " + repr(volumes))
                if "По месту" not in names or "Карьер" not in names:
                    failures.append("направления в шапке потеряны: " + repr(names))
                # «Общий объём» — все рейсы смены: 23+23+18+18+23 = 105 м³, 5 рейсов.
                if "105 м³" not in data["total"] or "5 рейсов" not in data["total"]:
                    failures.append("общий объём не по всем рейсам смены: " + repr(data["total"]))
                # Нижние плашки: материал рядом с направлением.
                if not any("Обочина" in p for p in data["plates"]):
                    failures.append("в плашках нет материала: " + repr(data["plates"]))
                # Направление по умолчанию в плашке не печатается: там только материал.
                if any("По умолчанию" in p for p in data["plates"]):
                    failures.append("в плашке лишнее «По умолчанию»: " + repr(data["plates"]))
                # Счётчик рейсов в нижних строках не должен быть пустым.
                if any("undefined" in r for r in data["rows"]):
                    failures.append("в нижней строке пустой счётчик рейсов: " + repr(data["rows"]))
                if not any("Карьер" in p and "Песок" in p for p in data["plates"]):
                    failures.append("в плашке нет материала и направления: " + repr(data["plates"]))
                if not any("По месту" in r for r in data["rows"]):
                    failures.append("рейс «по месту» не ушёл в нижнюю часть: " + repr(data["rows"]))
                if errors:
                    failures.append("pageerror: " + repr(errors[:3]))
                try:
                    page.locator('#paperReportContainer').screenshot(path='/tmp/opencode/sheet-material.png')
                except Exception as shot:
                    print('снимок листка не сделан:', shot)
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
