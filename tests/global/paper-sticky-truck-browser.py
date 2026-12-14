#!/usr/bin/env python3
"""Аудит 106, пункт 28: машина видна при прокрутке сводки до последнего рейса.

Требование плана (этап 7, п.28): на узком экране лист сводки/ГАИ/архива
прокручивается вбок; при прокрутке к последнему рейсу столбцы «№» и
«Самосвал» остаются на месте, госномер и название машины видны одновременно
с последним рейсом той же строки, шапка не отстаёт, столбцы не просвечивают,
не перекрывают друг друга и не блокируют прокрутку. Разделители направлений
(colspan) не становятся липкими. В просмотрщике лист целиком по-прежнему
показывает машину и последний рейс вместе, масштаб и перемещение сохранены;
выгрузка PNG не меняется. В живом архиве горизонтальная позиция того же
открытого листа сохраняется при повторном показе и запоздалом названии
материала, но не переносится на другую дату или тип листа.

Фикстура (вымышленные данные, предел 30 машин × 20 рейсов на линию):
  * 30 машин, у каждой ровно 20 рейсов; t30 — ГАИ;
  * t1 — длинная марка «Мерседес-Бенц Актрос» и знак А123ВС777;
  * t2 и t29 — все рейсы «по месту» (Песок), поэтому они печатаются в
    нижних строках направлений, по 20 рейсов каждая;
  * a1 — архивная запись на 13.12.2026 с теми же 30×20 рейсами;
  * a2 — другая дата (12.12.2026), 1 машина × 1 рейс.

Проверяется в настоящем Chromium:
  * сводка (обычная), сводка ГАИ, архив (обычный и ГАИ) на 393×852:
    переполнение есть; при scrollLeft = 0, середине и максимуме шапка и
    ячейки №/самосвала целиком внутри обёртки, видны по вертикали (строка
    предварительно прокручена в окно), непрозрачны, с рамками, hit test
    попадает в них, шапка выровнена с телом; на максимуме последний рейс
    той же строки виден справа от липких столбцов и не перекрыт;
    разделители colspan не липкие; прокрутка влево возвращает вид;
  * 320/360/393/430 и планшет 1024×768: ширины, крайние строки, длинная
    марка; на планшете переполнения нет и липкие столбцы не смещают лист;
  * живой архив: повторный openArchiveModal('a1') и запоздалое название
    материала сохраняют scrollLeft того же листа; смена типа листа и даты
    прокрутку не переносит;
  * просмотрщик: лист целиком показывает машину и последний рейс вместе,
    масштаб/перемещение/закрытие работают;
  * настоящая выгрузка PNG (сводка и архив): размер, SHA-256, повтор даёт
    тот же SHA-256, ширина не зависит от масштаба просмотрщика;
  * ошибок страницы/модулей 0, внешних запросов 0 (фильтр точного loopback
    установлен до навигации), счётчики сквозные.

Режимы:
  * --source (по умолчанию) — собранная страница, но core.js (из
    working-test/modules.json), features/paper-viewer.js,
    features/direction-ui.js и styles/style-04.css подставлены из актуальных
    исходников на свои места в каскаде; сборка не выполняется;
  * --built — собранная страница как есть (без подмен);
  * --headed/--headless — видимое окно только DISPLAY=:99, в CI headless.

Запуск:
  DISPLAY=:99 python3 tests/global/paper-sticky-truck-browser.py --source
  env -u DISPLAY CI=true GITHUB_ACTIONS=true python3 tests/global/paper-sticky-truck-browser.py --source
Код возврата: 0 — все проверки прошли, 1 — есть провалы.
"""
import argparse
import hashlib
import http.server
import json
import os
import re
import struct
import threading
import time
import urllib.parse
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "working-test"
SOURCE = APP / "source"
PAGE_PATH = "/index-working-test.html"
STYLE_FILE = "styles/style-04.css"
# Модули, которые меняют результат пункта и подставляются в --source на их
# собственные теги сборки (порядок загрузки и каскад не меняются).
FEATURE_MODULES = ("features/paper-viewer.js", "features/direction-ui.js")

# Фикстура: ровно предел 30 машин × 20 рейсов. Данные вымышленные.
FIXTURE = r"""(() => {
  hasPermission=()=>true; hasTabAccess=()=>true; permissionsLoaded=true;
  currentUserRole='admin'; currentUserStatus='active'; currentUid='debug_admin'; currentEmail='e@test';
  document.body.setAttribute('data-perms-ready','1');
  window.__directionMaterialName=()=>'Гранулят Пушкин';
  window.__materialDeferred = new Promise(res => { window.__materialResolve = () => res('Гранулят Пушкин'); });
  window.directionMaterialLabelFor=()=>window.__materialDeferred;
  const overlay=document.getElementById('authOverlay'); if(overlay) overlay.style.display='none';
  document.querySelectorAll('.container').forEach(x=>x.style.display='block');
  document.querySelectorAll('.tab-content').forEach(x=>x.classList.remove('active'));
  const tab=document.getElementById('tab-report');
  if(tab){tab.classList.add('active');tab.style.display='block';
    document.querySelectorAll('.tab-content').forEach(x=>{if(x!==tab)x.style.display='none';});}
  const now=Date.UTC(2026,11,13,6,0,0);
  state.shift={id:'s',objectId:'o',objectName:'Сетевая ул.',startDate:'13.12.2026'};
  state.trucks=[]; state.logs=[]; state.truckStatus={};
  const longBrand='Мерседес-Бенц Актрос';
  for(let n=1;n<=30;n++){
    const id='t'+n, isGAI=(n===30);
    const brand = n===1 ? longBrand : ('Мерседес '+n);
    const number = 'а'+String(100+n)+'вс777';
    state.trucks.push({id,brand,number,defaultVol:30,isGAI});
    state.truckStatus[id]={onLine:true,shiftId:'s',cycleRevision:1,ttnRevision:0};
    const moved = !isGAI && (n===2 || n===29);
    for(let i=0;i<20;i++){
      state.logs.push({id:'l'+n+'_'+i,truckId:id,truckName:brand+' '+number,volume:30,
        timestamp:now+n*60000+i*1000,shiftId:'s',
        timeStr:'12:'+String(i).padStart(2,'0'),createdBy:'Иван',createdByEmail:'e@test',
        destination:moved?{mode:'local'}:{mode:'default'},material:moved?'Песок':'',isGAI});
    }
  }
  const logsSnapshot=state.logs.map(l=>({...l}));
  window.__p28Fixture={trucks:state.trucks,logs:state.logs,truckStatus:state.truckStatus};
  state.archive=[
    {id:'a1',objectId:'o',objectName:'Сетевая ул.',date:'13.12.2026',
     activeLineIds:state.trucks.map(t=>t.id),logs:logsSnapshot,
     ttnStatus:Object.fromEntries(state.trucks.map(t=>[t.id,true]))},
    {id:'a2',objectId:'o',objectName:'Другой объект',date:'12.12.2026',
     activeLineIds:['t1'],logs:[{id:'la2_0',truckId:'t1',
       truckName:'Мерседес-Бенц Актрос а101вс777',volume:30,timeStr:'09:00',
       timestamp:now-3600000,shiftId:'old',createdBy:'Иван',createdByEmail:'e@test',
       destination:{mode:'default'},material:'',isGAI:false}],
     ttnStatus:{t1:true}}
  ];
  renderReport();
  return {trucks:state.trucks.length, logs:state.logs.length,
    maxPerTruck:Math.max(...state.trucks.map(t=>state.logs.filter(l=>l.truckId===t.id).length)),
    archiveTrucks:state.archive.map(a=>new Set(a.logs.map(l=>l.truckId)).size),
    archiveLogs:state.archive.map(a=>a.logs.length)};
})()"""

# Полная геометрия листа при заданных долях прокрутки. Каждая строка сначала
# прокручивается в видимую часть по вертикали, и только потом меряются
# прямоугольники, непрозрачность, рамки и настоящий hit test.
INSPECT = r"""(opts) => {
  const wrapper = document.querySelector(opts.wrapper);
  if (!wrapper) return {missing: true};
  const alpha = color => {
    const m = String(color || '').match(/rgba?\(([^)]+)\)/);
    if (!m) return 0;
    const parts = m[1].split(',').map(x => parseFloat(x));
    return parts.length > 3 ? parts[3] : 1;
  };
  const rectOf = el => { const r = el.getBoundingClientRect();
    return {l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height}; };
  const box = el => { const r = rectOf(el), cs = getComputedStyle(el);
    return {rect: r, position: cs.position, bg: cs.backgroundColor,
      bgAlpha: alpha(cs.backgroundColor), zIndex: cs.zIndex,
      borderW: ['borderTopWidth','borderRightWidth','borderBottomWidth','borderLeftWidth']
        .map(k => parseFloat(cs[k]) || 0),
      borderS: ['borderTopStyle','borderRightStyle','borderBottomStyle','borderLeftStyle']
        .map(k => cs[k]),
      text: (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 120)}; };
  const hitInfo = el => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const hitTd = hit ? hit.closest('td,th') : null;
    return {hitSelf: !!(hit && (hit === el || el.contains(hit))),
      hitInsideTd: hitTd === el, hitTag: hit ? hit.tagName + '.' + (hit.className || '') : null};
  };
  const centerVertically = row => {
    const chain = [];
    for (let p = row.parentElement; p; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && p.scrollHeight > p.clientHeight + 1) chain.push(p);
    }
    for (const p of chain) {
      const pr = p.getBoundingClientRect(), rr = row.getBoundingClientRect();
      p.scrollTop += (rr.top + rr.height / 2) - (pr.top + pr.height / 2);
    }
    const rr = row.getBoundingClientRect();
    const se = document.scrollingElement || document.documentElement;
    if (se && se.scrollHeight > se.clientHeight + 1) {
      window.scrollBy(0, (rr.top + rr.height / 2) - window.innerHeight / 2);
    }
  };
  const scrollAncestorsTop = node => {
    for (let p = node.parentElement; p; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (cs.overflowY === 'auto' || cs.overflowY === 'scroll') p.scrollTop = 0;
    }
    window.scrollTo(0, 0);
  };
  const table = wrapper.querySelector('.paper-table');
  if (!table) return {missingTable: true};
  const headerRow = table.querySelector('thead tr');
  const topRows = [...table.querySelectorAll('tbody tr')]
    .filter(tr => !tr.classList.contains('paper-dir-divider') && !tr.classList.contains('paper-dir-row'));
  const dirRows = [...table.querySelectorAll('tbody tr.paper-dir-row')];
  const dividerRows = [...table.querySelectorAll('tbody tr.paper-dir-divider')];
  const rowRefs = [];
  if (topRows.length) {
    rowRefs.push(['top-first', topRows[0]]);
    if (topRows.length > 2) rowRefs.push(['top-middle', topRows[Math.floor(topRows.length / 2)]]);
    if (topRows.length > 1) rowRefs.push(['top-last', topRows[topRows.length - 1]]);
  }
  dirRows.forEach((row, i) => rowRefs.push(['dir-' + i, row]));
  const container = wrapper.querySelector('.paper-report-container');
  const res = {
    scrollWidth: wrapper.scrollWidth, clientWidth: wrapper.clientWidth,
    maxScroll: Math.max(0, wrapper.scrollWidth - wrapper.clientWidth),
    overflow: wrapper.scrollWidth > wrapper.clientWidth + 1,
    zoom: container ? getComputedStyle(container).zoom : null,
    counts: {topRows: topRows.length, dirRows: dirRows.length, dividers: dividerRows.length,
      tripColumns: [...table.querySelectorAll('thead th')].length - 2,
      totalRows: topRows.length + dirRows.length},
    dividers: dividerRows.map(tr => { const td = tr.querySelector('td');
      return {colspan: td ? td.colSpan : 0, position: td ? getComputedStyle(td).position : null,
        width: td ? td.getBoundingClientRect().width : 0, tableWidth: table.getBoundingClientRect().width}; }),
    positions: []
  };
  for (const frac of (opts.fractions || [0, 0.5, 1])) {
    const target = Math.max(0, Math.round(res.maxScroll * frac));
    wrapper.scrollLeft = target;
    const actual = wrapper.scrollLeft;
    scrollAncestorsTop(wrapper);
    const header = {cells: [...headerRow.children].slice(0, 2).map((th, i) => {
      const b = box(th); return {...b, ...hitInfo(th), insideX: b.rect.l >= wrapper.getBoundingClientRect().left - 0.5 && b.rect.r <= wrapper.getBoundingClientRect().right + 0.5,
        insideY: b.rect.t >= -0.5 && b.rect.b <= window.innerHeight + 0.5}; })};
    const rows = [];
    for (const [label, row] of rowRefs) {
      centerVertically(row);
      const wr = wrapper.getBoundingClientRect();
      const cell0 = row.children[0];
      const truck = row.querySelector('td.truck-cell');
      if (!cell0 || !truck) { rows.push({label, missingCells: true}); continue; }
      const m0 = box(cell0), mt = box(truck);
      for (const m of [m0, mt]) {
        m.insideX = m.rect.l >= wr.left - 0.5 && m.rect.r <= wr.right + 0.5;
        m.insideY = m.rect.t >= -0.5 && m.rect.b <= window.innerHeight + 0.5;
        Object.assign(m, hitInfo(m === m0 ? cell0 : truck));
      }
      const tripNums = [...row.querySelectorAll('.paper-trip-num')];
      let lastTrip = null;
      if (tripNums.length) {
        const lastNum = tripNums[tripNums.length - 1];
        const ltd = lastNum.closest('td');
        const ml = box(ltd);
        ml.insideX = ml.rect.l >= wr.left - 0.5 && ml.rect.r <= wr.right + 0.5;
        ml.insideY = ml.rect.t >= -0.5 && ml.rect.b <= window.innerHeight + 0.5;
        Object.assign(ml, hitInfo(ltd));
        const hit = document.elementFromPoint(ml.rect.l + ml.rect.w / 2, ml.rect.t + ml.rect.h / 2);
        lastTrip = {...ml, tripText: lastNum.textContent.trim(),
          rightOfTruck: ml.rect.l >= mt.rect.r - 0.5,
          hitIsLastTd: !!(hit && hit.closest('td') === ltd)};
      }
      const brand = row.querySelector('.paper-truck-brand');
      const plate = row.querySelector('.ru-plate');
      const brandInfo = brand ? (() => { const b = box(brand); b.insideTruck = b.rect.l >= mt.rect.l - 1 && b.rect.r <= mt.rect.r + 1
          && b.rect.t >= mt.rect.t - 1 && b.rect.b <= mt.rect.b + 1;
        b.noClip = brand.scrollWidth <= brand.clientWidth + 1;
        return b; })() : null;
      const plateInfo = plate ? (() => { const b = box(plate); b.insideTruck = b.rect.l >= mt.rect.l - 1 && b.rect.r <= mt.rect.r + 1
          && b.rect.t >= mt.rect.t - 1 && b.rect.b <= mt.rect.b + 1;
        Object.assign(b, hitInfo(plate));
        return b; })() : null;
      const noClip = cell0.scrollWidth <= cell0.clientWidth + 1;
      rows.push({label, cell0: m0, truck: mt, lastTrip, brand: brandInfo, plate: plateInfo,
        rowRect: rectOf(row), noText: (cell0.textContent || '').trim(), noClip,
        truckText: (truck.textContent || '').trim().replace(/\s+/g, ' ')});
    }
    res.positions.push({frac, target, actual, header, rows});
  }
  wrapper.scrollLeft = 0;
  res.returnedLeft = wrapper.scrollLeft;
  res.scrollWidthAfter = wrapper.scrollWidth;
  wrapper.scrollBy({left: 60, behavior: 'instant'});
  res.scrollByWorks = wrapper.scrollLeft > 0;
  wrapper.scrollLeft = 0;
  return res;
}"""

# Проверка прокрутки колесом/жестом: положение действительно меняется.
WHEEL_PROBE = r"""() => {
  const wrapper = document.querySelector('#paperReportWrapper .paper-scroll-wrapper');
  const r = wrapper.getBoundingClientRect();
  return {x: r.left + r.width / 2, y: Math.max(10, r.top + 30), before: wrapper.scrollLeft};
}"""

ARCHIVE_SCROLL = r"""() => {
  const w = document.querySelector('#modalArchiveBody .paper-scroll-wrapper');
  if (!w) return null;
  return {left: w.scrollLeft, max: Math.max(0, w.scrollWidth - w.clientWidth),
    overflow: w.scrollWidth > w.clientWidth + 1,
    wrapper: !!w, material: [...document.querySelectorAll('#modalArchiveBody .paper-direction-line')]
      .map(x => (x.textContent || '').replace(/\s+/g, ' ').trim()).join(' | '),
    title: (document.getElementById('modalArchiveTitle') || {}).textContent || ''};
}"""

VIEWER_INFO = r"""() => {
  const dlg = document.querySelector('#summary-sheet-dialog');
  if (!dlg) return null;
  const stage = dlg.querySelector('.sheet-stage');
  const page = dlg.querySelector('.sheet-page');
  const sr = stage.getBoundingClientRect(), pr = page.getBoundingClientRect();
  const truck = page.querySelector('tbody tr td.truck-cell');
  const firstTrip = page.querySelector('tbody tr .paper-trip-num');
  const trips = [...page.querySelectorAll('tbody tr:first-child .paper-trip-num')];
  const lastTrip = trips.length ? trips[trips.length - 1].closest('td') : null;
  const tr = truck ? truck.getBoundingClientRect() : null;
  const lr = lastTrip ? lastTrip.getBoundingClientRect() : null;
  const inside = r => !!r && r.left >= sr.left - 1 && r.right <= sr.right + 1 && r.top >= sr.top - 1 && r.bottom <= sr.bottom + 1;
  return {
    scaleLabel: (dlg.querySelector('.sheet-scale') || {}).textContent || '',
    transform: page.style.transform,
    pageRect: {l: pr.left, t: pr.top, r: pr.right, b: pr.bottom, w: pr.width, h: pr.height},
    stageRect: {l: sr.left, t: sr.top, r: sr.right, b: sr.bottom, w: sr.width, h: sr.height},
    truckText: truck ? truck.textContent.replace(/\s+/g, ' ').trim() : '',
    lastTripText: lastTrip ? lastTrip.textContent.replace(/\s+/g, ' ').trim() : '',
    truckInside: inside(tr), lastTripInside: inside(lr),
    truckRect: tr ? {l: tr.left, t: tr.top, r: tr.right, b: tr.bottom} : null,
    lastTripRect: lr ? {l: lr.left, t: lr.top, r: lr.right, b: lr.bottom} : null,
    truckPosition: truck ? getComputedStyle(truck).position : null,
    bodyOverflow: document.body.style.overflow,
    scrollWrappersInViewer: page.querySelectorAll('.paper-scroll-wrapper').length,
    tripsInRow: trips.length
  };
}"""

EXPORT_INFO = r"""() => ({
  captured: window.__lastSave || null,
  blobUrls: window.__blobUrlCount || 0
})"""


def build_core_body(base_dir=None):
    spec = json.loads((APP / "modules.json").read_text())
    modules = {m["name"]: m for m in spec["modules"]}
    root = Path(base_dir) if base_dir else SOURCE
    return "".join((root / p).read_text(encoding="utf-8") for p in modules["core"]["sources"])


def source_page(base_dir=None):
    """Страница канала с актуальными исходниками пункта на своих местах."""
    root = Path(base_dir) if base_dir else SOURCE
    html = (ROOT / "index-working-test.html").read_text(encoding="utf-8")
    digests = []

    def replace_script(tag_html, body, label):
        if "</script" in body.lower():
            raise SystemExit("в исходнике %s есть </script — inline-подмена невозможна" % label)
        return "<script>\n" + body + "\n</script>"

    # core.js — конкатенация core/*.js по modules.json, как в сборке.
    tag = re.search(r'<script[^>]*src="\./working-test/build/[0-9a-f]+/core\.js"[^>]*></script>', html)
    if not tag:
        raise SystemExit("в index-working-test.html не найден тег модуля core")
    core_raw = build_core_body(base_dir).encode("utf-8")
    digests.append({"file": "core (modules.json)", "sha256": hashlib.sha256(core_raw).hexdigest(),
                    "bytes": len(core_raw)})
    html = html.replace(tag.group(0), replace_script(tag.group(0), core_raw.decode("utf-8"), "core"))

    for module in FEATURE_MODULES:
        name = module.rsplit("/", 1)[-1]
        tag = re.search(r'<script[^>]*src="\./working-test/build/[0-9a-f]+/%s"[^>]*></script>' % re.escape(name), html)
        if not tag:
            raise SystemExit("в index-working-test.html не найден тег модуля " + name)
        raw = (root / module).read_bytes()
        digests.append({"file": module, "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)})
        html = html.replace(tag.group(0), replace_script(tag.group(0), raw.decode("utf-8"), module))

    raw_css = (root / STYLE_FILE).read_bytes()
    css = raw_css.decode("utf-8")
    digests.append({"file": STYLE_FILE, "sha256": hashlib.sha256(raw_css).hexdigest(), "bytes": len(raw_css)})
    if "</style" in css.lower():
        raise SystemExit("в исходнике style-04.css есть </style — inline-подмена невозможна")
    first = html.find("<style")
    close = html.find("</style>", first)
    if first < 0 or close < 0:
        raise SystemExit("в index-working-test.html нет первого блока стилей")
    inner = html[html.find(">", first) + 1:close]
    if "@import" in inner and ".truck-phone-btn" in inner:
        mode = "содержимое первого блока"
        html = html[:html.find(">", first) + 1] + "\n" + css + "\n" + html[close:]
    else:
        mode = "сразу после первого блока"
        html = (html[:close + len("</style>")] + '\n  <style id="source-style-04">\n'
                + css + "\n  </style>" + html[close + len("</style>"):])
    return html, mode, digests


def make_handler(page_override=None):
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

        def do_GET(self):
            path, _, query = self.path.partition("?")
            if page_override is not None and path == PAGE_PATH and "src=1" in query:
                body = page_override.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            super().do_GET()

    return Handler


def png_size(data):
    if len(data) < 24 or data[:8] != b"\x89PNG\r\n\x1a\n":
        return None
    w, h = struct.unpack(">II", data[16:24])
    return w, h


def check(failures, name, ok, message=""):
    if not ok:
        failures.append(name + (": " + message if message else ""))


def inspect_surface(failures, prefix, data, fractions=(0, 0.5, 1), expect_overflow=True,
                    require_last_trip_at_right=True, expect_trips=20,
                    expect_last_trip_text="20"):
    if not data or data.get("missing"):
        failures.append(prefix + ": нет .paper-scroll-wrapper")
        return
    if data.get("missingTable"):
        failures.append(prefix + ": нет .paper-table")
        return
    check(failures, prefix + "/overflow", data["overflow"] == expect_overflow,
          "overflow=%r scrollWidth=%r clientWidth=%r" % (data["overflow"], data["scrollWidth"], data["clientWidth"]))
    if expect_overflow:
        check(failures, prefix + "/maxScroll", data["maxScroll"] > 0, "maxScroll=%r" % data["maxScroll"])
    else:
        check(failures, prefix + "/no-overflow", data["scrollWidth"] <= data["clientWidth"] + 1,
              "scrollWidth=%r clientWidth=%r" % (data["scrollWidth"], data["clientWidth"]))
    check(failures, prefix + "/trip-columns", data["counts"]["tripColumns"] == expect_trips,
          "колонок рейсов %r" % data["counts"]["tripColumns"])
    for div in data["dividers"]:
        check(failures, prefix + "/divider-not-sticky", div["position"] != "sticky" and div["colspan"] >= 2,
              "position=%r colspan=%r" % (div["position"], div["colspan"]))
    check(failures, prefix + "/returned-left", data["returnedLeft"] == 0, "scrollLeft=%r" % data["returnedLeft"])
    if expect_overflow:
        check(failures, prefix + "/scrollBy", data["scrollByWorks"], "scrollBy не изменил scrollLeft")
    else:
        check(failures, prefix + "/scrollBy-stays-zero", not data["scrollByWorks"],
              "scrollLeft изменился без переполнения")
    check(failures, prefix + "/scrollWidth-stable", data["scrollWidthAfter"] == data["scrollWidth"],
          "до %r после %r" % (data["scrollWidth"], data["scrollWidthAfter"]))

    for pos in data["positions"]:
        frac = pos["frac"]
        tag = "%s/@%s" % (prefix, frac)
        if expect_overflow:
            check(failures, tag + "/scroll-position", abs(pos["actual"] - pos["target"]) <= 1,
                  "target=%r actual=%r" % (pos["target"], pos["actual"]))
        for i, th in enumerate(pos["header"]["cells"]):
            label = tag + "/header-%d" % i
            check(failures, label + "/insideX", th["insideX"], "rect=%r" % (th["rect"],))
            check(failures, label + "/insideY", th["insideY"], "rect=%r" % (th["rect"],))
            check(failures, label + "/hit", th["hitSelf"], "hit=%r" % (th["hitTag"],))
            check(failures, label + "/opaque", th["bgAlpha"] >= 0.99, "bg=%r" % (th["bg"],))
            check(failures, label + "/border", all(w > 0 for w in th["borderW"]) and
                  all(s not in ("none", "hidden") for s in th["borderS"]),
                  "w=%r s=%r" % (th["borderW"], th["borderS"]))
            if expect_overflow:
                check(failures, label + "/sticky", th["position"] == "sticky", "position=%r" % (th["position"],))
        rows = pos["rows"]
        if not rows:
            failures.append(tag + ": нет строк для проверки")
            continue
        first_row = rows[0]
        if not first_row.get("missingCells"):
            for hi, key in enumerate(("cell0", "truck")):
                hth = pos["header"]["cells"][hi]
                check(failures, tag + "/header-aligned-%d" % hi,
                      abs(hth["rect"]["l"] - first_row[key]["rect"]["l"]) <= 1.5,
                      "th.l=%r td.l=%r" % (hth["rect"]["l"], first_row[key]["rect"]["l"]))
        for row in rows:
            label = tag + "/" + row["label"]
            if row.get("missingCells"):
                failures.append(label + ": нет ячеек №/самосвала")
                continue
            m0, mt = row["cell0"], row["truck"]
            for nm, m in (("no", m0), ("truck", mt)):
                check(failures, label + "/" + nm + "/insideX", m["insideX"], "rect=%r" % (m["rect"],))
                check(failures, label + "/" + nm + "/insideY", m["insideY"], "rect=%r" % (m["rect"],))
                check(failures, label + "/" + nm + "/hit", m["hitSelf"], "hit=%r" % (m["hitTag"],))
                check(failures, label + "/" + nm + "/opaque", m["bgAlpha"] >= 0.99, "bg=%r" % (m["bg"],))
                check(failures, label + "/" + nm + "/border", all(w > 0 for w in m["borderW"]) and
                      all(s not in ("none", "hidden") for s in m["borderS"]),
                      "w=%r s=%r" % (m["borderW"], m["borderS"]))
                if expect_overflow:
                    check(failures, label + "/" + nm + "/sticky", m["position"] == "sticky",
                          "position=%r" % (m["position"],))
            check(failures, label + "/no-text-clip", row.get("noClip") is True,
                  "номер %r обрезан в ячейке" % (row.get("noText"),))
            check(failures, label + "/columns-no-overlap", m0["rect"]["r"] <= mt["rect"]["l"] + 0.5,
                  "no.r=%r truck.l=%r" % (m0["rect"]["r"], mt["rect"]["l"]))
            check(failures, label + "/truck-text", len(row["truckText"]) > 0, "пустой текст машины")
            if row.get("brand"):
                check(failures, label + "/brand-inside", row["brand"]["insideTruck"],
                      "brand=%r truck=%r" % (row["brand"]["rect"], mt["rect"]))
                check(failures, label + "/brand-no-clip", row["brand"]["noClip"],
                      "brand %r" % (row["brand"],))
            if row.get("plate"):
                check(failures, label + "/plate-inside", row["plate"]["insideTruck"],
                      "plate=%r truck=%r" % (row["plate"]["rect"], mt["rect"]))
                check(failures, label + "/plate-hit", row["plate"]["hitSelf"],
                      "hit=%r" % (row["plate"]["hitTag"],))
            if require_last_trip_at_right and frac == (1 if expect_overflow else 0):
                lt = row.get("lastTrip")
                if not lt:
                    failures.append(label + ": нет последнего рейса")
                else:
                    check(failures, label + "/last-trip-insideX", lt["insideX"], "rect=%r" % (lt["rect"],))
                    check(failures, label + "/last-trip-insideY", lt["insideY"], "rect=%r" % (lt["rect"],))
                    check(failures, label + "/last-trip-right-of-truck", lt["rightOfTruck"],
                          "last.l=%r truck.r=%r" % (lt["rect"]["l"], mt["rect"]["r"]))
                    check(failures, label + "/last-trip-hit", lt["hitIsLastTd"],
                          "hit=%r" % (lt["hitTag"],))
                    check(failures, label + "/last-trip-text", lt["tripText"] == expect_last_trip_text,
                          "tripText=%r" % (lt["tripText"],))


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--source", action="store_true", help="подставить исходники пункта (по умолчанию)")
    parser.add_argument("--built", action="store_true", help="собранная страница как есть")
    parser.add_argument("--from", dest="from_dir", default=None,
                        help="каталог копии дерева для RED (как --source, но из копии)")
    parser.add_argument("--headed", action="store_true", help="видимое окно (только DISPLAY=:99)")
    parser.add_argument("--headless", action="store_true", help="без окна (в CI по умолчанию)")
    parser.add_argument("--chromium", default=None, help="путь к исполняемому файлу Chromium")
    parser.add_argument("--shots", default=None, help="каталог для снимков запуска")
    args = parser.parse_args()

    if args.built and (args.source or args.from_dir):
        raise SystemExit("--built несовместим с --source/--from")
    use_source = not args.built
    ci = (os.environ.get("CI", "").lower() in ("1", "true")
          or os.environ.get("GITHUB_ACTIONS", "").lower() in ("1", "true"))
    headless = True if ci else False
    if args.headed:
        headless = False
    if args.headless:
        headless = True
    if not headless and os.environ.get("DISPLAY") != ":99":
        raise SystemExit("видимое окно разрешено только на DISPLAY=:99")

    page_override, style_mode, digests = (None, None, [])
    if use_source:
        base = Path(args.from_dir) if args.from_dir else SOURCE
        page_override, style_mode, digests = source_page(args.from_dir)
        print("РЕЖИМ: исходники %s (core, %s, %s)" % (
            base, ", ".join(FEATURE_MODULES), STYLE_FILE))
        print("СТИЛИ: %s" % style_mode)
        for d in digests:
            print("  ИСТОЧНИК: %-34s sha256=%s  %d байт" % (d["file"], d["sha256"], d["bytes"]))
    else:
        print("РЕЖИМ: собранная страница как есть (без подмен)")

    shots = Path(args.shots) if args.shots else None
    if shots:
        shots.mkdir(parents=True, exist_ok=False)

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(page_override))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = "http://127.0.0.1:%d" % server.server_port
    page_url = base_url + PAGE_PATH + ("?src=1" if use_source else "")

    failures = []
    page_errors = []
    console_errors = []
    external_requests = []
    failed_local = []
    downloads_log = []
    measured = {"mode": "built" if args.built else ("from:" + str(args.from_dir) if args.from_dir else "source"),
                "sources": digests, "style_mode": style_mode, "sandbox": True,
                "loopback": base_url, "limits": {"max_trucks": 30, "max_trips_per_truck": 20}}

    def route_request(route_obj):
        url = route_obj.request.url
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme in ("data", "blob"):
            route_obj.continue_()
            return
        if parsed.scheme == "http" and parsed.hostname == "127.0.0.1" and parsed.port == server.server_port:
            route_obj.continue_()
            return
        external_requests.append(url)
        route_obj.abort()

    try:
        with sync_playwright() as play:
            # Песочница включена явно и всегда; окно только :99 или headless в CI.
            browser = play.chromium.launch(executable_path=args.chromium, headless=headless,
                                           chromium_sandbox=True)
            try:
                context = browser.new_context(viewport={"width": 393, "height": 852},
                                              device_scale_factor=1, is_mobile=True,
                                              has_touch=True, service_workers="block",
                                              accept_downloads=True)
                # Фильтр точного loopback до навигации; счётчики сквозные.
                context.route("**/*", route_request)
                page = context.new_page()
                page.on("pageerror", lambda e: page_errors.append(str(e)))
                page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)

                def on_failed(req):
                    if not any(req.url == u for u in external_requests):
                        failed_local.append(req.url)
                page.on("requestfailed", on_failed)
                page.goto(page_url, wait_until="domcontentloaded")
                page.wait_for_function(
                    "() => typeof window.renderReport === 'function'"
                    " && typeof window.openArchiveModal === 'function'"
                    " && window.__paperSheetViewerInstalled === true", timeout=15000)
                page.wait_for_timeout(500)

                fixture = page.evaluate(FIXTURE)
                print("ФИКСТУРА:", json.dumps(fixture, ensure_ascii=False))
                check(failures, "фикстура/машин", fixture["trucks"] <= 30, repr(fixture["trucks"]))
                check(failures, "фикстура/рейсов-на-машину", fixture["maxPerTruck"] <= 20,
                      repr(fixture["maxPerTruck"]))
                check(failures, "фикстура/всего-рейсов", fixture["logs"] <= 30 * 20, repr(fixture["logs"]))
                check(failures, "фикстура/архив-машин", all(n <= 30 for n in fixture["archiveTrucks"]),
                      repr(fixture["archiveTrucks"]))
                check(failures, "фикстура/архив-рейсов", all(n <= 30 * 20 for n in fixture["archiveLogs"]),
                      repr(fixture["archiveLogs"]))
                page.wait_for_timeout(400)

                # --- Сводка обычная 393×852 ---
                data = page.evaluate(INSPECT, {"wrapper": "#paperReportWrapper .paper-scroll-wrapper",
                                               "fractions": [0, 0.5, 1]})
                measured["summary_regular"] = {k: data.get(k) for k in
                    ("scrollWidth", "clientWidth", "maxScroll", "overflow", "zoom", "counts", "dividers")}
                inspect_surface(failures, "сводка", data, expect_overflow=True)
                if data.get("counts"):
                    check(failures, "сводка/строк-направлений", data["counts"]["dirRows"] == 2,
                          "dirRows=%r" % data["counts"]["dirRows"])
                    check(failures, "сводка/строк-всего", data["counts"]["totalRows"] == 29,
                          "totalRows=%r" % data["counts"]["totalRows"])
                # Длинная марка в первой строке: госномер и название видны вместе с рейсом 20.
                if data.get("positions"):
                    right = data["positions"][-1]
                    first = next((r for r in right["rows"] if r["label"] == "top-first"), None)
                    if first and first.get("brand") and first.get("plate"):
                        check(failures, "сводка/длинная-марка",
                              "Мерседес-Бенц Актрос" in first["brand"]["text"],
                              repr(first["brand"]["text"]))
                        check(failures, "сводка/знак-длинной-марки",
                              "а101вс777" in first["plate"]["text"].lower().replace(" ", ""),
                              repr(first["plate"]["text"]))
                    else:
                        failures.append("сводка: нет строки с длинной маркой/знаком")

                # Реальная прокрутка колесом: липкие столбцы не блокируют её.
                probe = page.evaluate(WHEEL_PROBE)
                page.mouse.move(probe["x"], probe["y"])
                page.mouse.wheel(120, 0)
                page.wait_for_timeout(200)
                after_wheel = page.evaluate(
                    "() => document.querySelector('#paperReportWrapper .paper-scroll-wrapper').scrollLeft")
                check(failures, "сводка/колесо-прокрутка", after_wheel > 0,
                      "scrollLeft после wheel=%r" % after_wheel)
                page.evaluate("() => { document.querySelector('#paperReportWrapper .paper-scroll-wrapper').scrollLeft = 0; }")

                # --- Сводка ГАИ ---
                page.evaluate("() => { showGAITable = true; renderReport(); }")
                page.wait_for_timeout(300)
                gai = page.evaluate(INSPECT, {"wrapper": "#gaiReportWrapper .paper-scroll-wrapper",
                                              "fractions": [0, 0.5, 1]})
                measured["summary_gai"] = {k: gai.get(k) for k in
                    ("scrollWidth", "clientWidth", "maxScroll", "overflow", "zoom", "counts", "dividers")}
                inspect_surface(failures, "гаи", gai, expect_overflow=True)
                if gai.get("counts"):
                    check(failures, "гаи/строк", gai["counts"]["totalRows"] == 1,
                          "totalRows=%r" % gai["counts"]["totalRows"])
                page.evaluate("() => { showGAITable = false; renderReport(); }")
                page.wait_for_timeout(300)

                # --- Ширины 320/360/393/430 и планшет (без переполнения) ---
                for width, height in ((320, 568), (360, 640), (393, 852), (430, 932)):
                    page.set_viewport_size({"width": width, "height": height})
                    page.wait_for_timeout(150)
                    wdata = page.evaluate(INSPECT, {"wrapper": "#paperReportWrapper .paper-scroll-wrapper",
                                                    "fractions": [0, 0.5, 1]})
                    check(failures, "ширина-%d/overflow" % width, wdata.get("overflow") is True,
                          "overflow=%r" % wdata.get("overflow"))
                    if wdata.get("overflow"):
                        inspect_surface(failures, "ширина-%d" % width, wdata, expect_overflow=True)
                    doc_overflow = page.evaluate(
                        "() => document.documentElement.scrollWidth - document.documentElement.clientWidth")
                    check(failures, "ширина-%d/страница-без-горизонтали" % width, doc_overflow <= 1,
                          "overflow=%r" % doc_overflow)

                # Планшет 1024×768: страница ограничена колонкой 600 px,
                # поэтому лист всё ещё шире обёртки; проверяем ту же геометрию.
                page.set_viewport_size({"width": 1024, "height": 768})
                page.wait_for_timeout(200)
                tdata = page.evaluate(INSPECT, {"wrapper": "#paperReportWrapper .paper-scroll-wrapper",
                                                "fractions": [0, 0.5, 1]})
                measured["tablet"] = {k: tdata.get(k) for k in
                    ("scrollWidth", "clientWidth", "maxScroll", "overflow", "counts")}
                inspect_surface(failures, "планшет", tdata, expect_overflow=True)
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(200)

                # --- Случай без переполнения: планшет 1024×768, одна машина, один рейс ---
                page.set_viewport_size({"width": 1024, "height": 768})
                page.wait_for_timeout(150)
                page.evaluate("""() => {
                  state.trucks=[{id:'t1',brand:'Мерседес-Бенц Актрос',number:'а101вс777',defaultVol:30,isGAI:false}];
                  state.logs=[{id:'solo',truckId:'t1',truckName:'Мерседес-Бенц Актрос а101вс777',volume:30,
                    timestamp:Date.UTC(2026,11,13,6,0,0),shiftId:'s',timeStr:'12:00',createdBy:'Иван',
                    createdByEmail:'e@test',destination:{mode:'default'},material:'',isGAI:false}];
                  state.truckStatus={t1:{onLine:true,shiftId:'s',ttnStatus:true,ttnLogId:'solo'}};
                  renderReport();
                }""")
                page.wait_for_timeout(300)
                solo = page.evaluate(INSPECT, {"wrapper": "#paperReportWrapper .paper-scroll-wrapper",
                                               "fractions": [0]})
                measured["no_overflow"] = {k: solo.get(k) for k in
                    ("scrollWidth", "clientWidth", "maxScroll", "overflow", "zoom", "counts")}
                inspect_surface(failures, "без-переполнения", solo, fractions=(0,),
                                expect_overflow=False, require_last_trip_at_right=True,
                                expect_trips=8, expect_last_trip_text="1")
                if solo.get("counts"):
                    check(failures, "без-переполнения/строк", solo["counts"]["totalRows"] == 1,
                          "totalRows=%r" % solo["counts"]["totalRows"])
                page.evaluate("""() => {
                  state.trucks=window.__p28Fixture.trucks;
                  state.logs=window.__p28Fixture.logs;
                  state.truckStatus=window.__p28Fixture.truckStatus;
                  renderReport();
                }""")
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(300)

                # --- Архив: обычный лист и ГАИ ---
                page.evaluate("() => openArchiveModal('a1')")
                page.wait_for_timeout(400)
                arch = page.evaluate(INSPECT, {"wrapper": "#modalArchiveBody .paper-scroll-wrapper",
                                               "fractions": [0, 0.5, 1]})
                measured["archive_regular"] = {k: arch.get(k) for k in
                    ("scrollWidth", "clientWidth", "maxScroll", "overflow", "zoom", "counts", "dividers")}
                inspect_surface(failures, "архив", arch, expect_overflow=True)
                if arch.get("zoom") is not None:
                    check(failures, "архив/zoom", abs(float(arch["zoom"]) - 0.65) < 0.01,
                          "zoom=%r" % arch["zoom"])
                if arch.get("positions"):
                    right = arch["positions"][-1]
                    first = next((r for r in right["rows"] if r["label"] == "top-first"), None)
                    if first and first.get("brand") and first.get("plate"):
                        check(failures, "архив/длинная-марка",
                              "Мерседес-Бенц Актрос" in first["brand"]["text"],
                              repr(first["brand"]["text"]))
                    else:
                        failures.append("архив: нет строки с длинной маркой/знаком")

                # Живой архив: прокрутка к максимуму, затем повторный показ того же листа.
                page.evaluate("""() => {
                  const w = document.querySelector('#modalArchiveBody .paper-scroll-wrapper');
                  w.scrollLeft = w.scrollWidth - w.clientWidth;
                }""")
                page.wait_for_timeout(150)
                before = page.evaluate(ARCHIVE_SCROLL)
                check(failures, "архив/до-повтора-прокручен", before and before["left"] > 0,
                      repr(before))
                page.evaluate("() => openArchiveModal('a1')")
                page.wait_for_timeout(250)
                after_same = page.evaluate(ARCHIVE_SCROLL)
                check(failures, "архив/повтор-сохраняет-позицию",
                      after_same and abs(after_same["left"] - before["left"]) <= 1,
                      "было=%r стало=%r" % (before and before["left"], after_same and after_same["left"]))

                # Запоздалое название материала: перерисовка того же листа не сбрасывает позицию.
                page.evaluate("() => { if (window.__materialResolve) window.__materialResolve(); }")
                page.wait_for_timeout(400)
                after_material = page.evaluate(ARCHIVE_SCROLL)
                check(failures, "архив/запоздлый-материал-сохраняет-позицию",
                      after_material and abs(after_material["left"] - before["left"]) <= 1,
                      "было=%r стало=%r" % (before and before["left"], after_material and after_material["left"]))
                check(failures, "архив/название-материала-применилось",
                      after_material and "Гранулят Пушкин" in after_material["material"],
                      repr(after_material and after_material["material"]))
                # Липкие столбцы работают после перерисовки на сохранённой позиции.
                arch_after = page.evaluate(INSPECT, {"wrapper": "#modalArchiveBody .paper-scroll-wrapper",
                                                     "fractions": [1]})
                if arch_after.get("positions"):
                    row = arch_after["positions"][0]["rows"][0]
                    check(failures, "архив/после-перерисовки-липкий",
                          row.get("truck") and row["truck"]["insideX"] and row["truck"]["hitSelf"],
                          "truck=%r" % (row.get("truck"),))

                # Смена типа листа не переносит прокрутку.
                page.evaluate("() => toggleArchiveReportType()")
                page.wait_for_timeout(350)
                gai_arch = page.evaluate(INSPECT, {"wrapper": "#modalArchiveBody .paper-scroll-wrapper",
                                                   "fractions": [0, 0.5, 1]})
                inspect_surface(failures, "архив-гаи", gai_arch, expect_overflow=True)
                check(failures, "архив/гаи-сброс-позиции",
                      page.evaluate(ARCHIVE_SCROLL)["left"] == 0,
                      repr(page.evaluate(ARCHIVE_SCROLL)))
                page.evaluate("""() => {
                  const w = document.querySelector('#modalArchiveBody .paper-scroll-wrapper');
                  w.scrollLeft = Math.round((w.scrollWidth - w.clientWidth) / 2);
                }""")
                page.wait_for_timeout(100)
                gai_mid = page.evaluate(ARCHIVE_SCROLL)
                page.evaluate("() => toggleArchiveReportType()")
                page.wait_for_timeout(350)
                back_regular = page.evaluate(ARCHIVE_SCROLL)
                check(failures, "архив/возврат-типа-сброс-позиции",
                      back_regular and back_regular["left"] == 0,
                      "gai_mid=%r regular=%r" % (gai_mid, back_regular))

                # Другая дата не получает чужую прокрутку.
                page.evaluate("""() => {
                  const w = document.querySelector('#modalArchiveBody .paper-scroll-wrapper');
                  w.scrollLeft = w.scrollWidth - w.clientWidth;
                }""")
                page.wait_for_timeout(100)
                a1_scrolled = page.evaluate(ARCHIVE_SCROLL)
                page.evaluate("() => openArchiveModal('a2')")
                page.wait_for_timeout(350)
                a2_state = page.evaluate(ARCHIVE_SCROLL)
                check(failures, "архив/другая-дата-сброс-позиции",
                      a2_state and a2_state["left"] == 0,
                      "a1=%r a2=%r" % (a1_scrolled and a1_scrolled["left"], a2_state))
                check(failures, "архив/другая-дата-заголовок",
                      a2_state and "12.12.2026" in a2_state["title"], repr(a2_state and a2_state["title"]))
                page.evaluate("() => openArchiveModal('a1')")
                page.wait_for_timeout(350)
                back_a1 = page.evaluate(ARCHIVE_SCROLL)
                check(failures, "архив/возврат-даты-сброс-позиции",
                      back_a1 and back_a1["left"] == 0, repr(back_a1))
                page.evaluate("() => closeArchiveModal()")
                page.wait_for_timeout(250)

                # --- Просмотрщик: лист целиком, масштаб и перемещение ---
                page.evaluate("""() => {
                  const w = document.querySelector('#paperReportWrapper .paper-scroll-wrapper');
                  w.scrollLeft = 0;
                  w.scrollIntoView({block: 'center'});
                }""")
                page.wait_for_timeout(150)
                page.locator("#paperReportWrapper .paper-scroll-wrapper").click(position={"x": 80, "y": 60})
                page.wait_for_function("() => !!document.querySelector('#summary-sheet-dialog')", timeout=5000)
                page.wait_for_timeout(400)
                viewer = page.evaluate(VIEWER_INFO)
                measured["viewer"] = viewer
                check(failures, "просмотрщик/открыт", viewer is not None, "нет диалога")
                if viewer:
                    check(failures, "просмотрщик/лист-целиком",
                          viewer["truckInside"] and viewer["lastTripInside"],
                          "truck=%r last=%r stage=%r" % (viewer["truckRect"], viewer["lastTripRect"], viewer["stageRect"]))
                    check(failures, "просмотрщик/машина-и-рейс-вместе",
                          "Мерседес-Бенц Актрос" in viewer["truckText"] and "20" in viewer["lastTripText"],
                          "truck=%r trip=%r" % (viewer["truckText"], viewer["lastTripText"]))
                    check(failures, "просмотрщик/не-скролл-обёртка",
                          viewer["scrollWrappersInViewer"] == 0,
                          "wrappers=%r" % viewer["scrollWrappersInViewer"])
                    check(failures, "просмотрщик/без-экранной-фиксации",
                          viewer["truckPosition"] != "sticky", repr(viewer["truckPosition"]))
                    check(failures, "просмотрщик/тело-скрыто-при-открытии",
                          viewer["bodyOverflow"] == "hidden", repr(viewer["bodyOverflow"]))
                    check(failures, "просмотрщик/масштаб-листа-целиком",
                          viewer["scaleLabel"] and viewer["scaleLabel"].endswith("%")
                          and float(viewer["scaleLabel"].rstrip("%")) <= 100,
                          repr(viewer["scaleLabel"]))
                    # Масштаб + и колесо, затем «Лист целиком» возвращает исходный.
                    fit_label = viewer["scaleLabel"]
                    fit_transform = viewer["transform"]
                    page.locator("#summary-sheet-dialog button[data-action='in']").click()
                    page.wait_for_timeout(150)
                    zoomed = page.evaluate(VIEWER_INFO)
                    check(failures, "просмотрщик/увеличение",
                          zoomed and zoomed["scaleLabel"] != fit_label,
                          "было=%r стало=%r" % (fit_label, zoomed and zoomed["scaleLabel"]))
                    # Перемещение листа перетаскиванием.
                    stage_box = page.locator("#summary-sheet-dialog .sheet-stage").bounding_box()
                    cx, cy = stage_box["x"] + stage_box["width"] / 2, stage_box["y"] + stage_box["height"] / 2
                    before_drag = page.evaluate(VIEWER_INFO)["transform"]
                    page.mouse.move(cx, cy)
                    page.mouse.down()
                    page.mouse.move(cx + 40, cy + 30, steps=5)
                    page.mouse.up()
                    page.wait_for_timeout(150)
                    after_drag = page.evaluate(VIEWER_INFO)["transform"]
                    check(failures, "просмотрщик/перемещение", after_drag != before_drag,
                          "было=%r стало=%r" % (before_drag, after_drag))
                    page.locator("#summary-sheet-dialog button[data-action='fit']").click()
                    page.wait_for_timeout(200)
                    refit = page.evaluate(VIEWER_INFO)
                    check(failures, "просмотрщик/лист-целиком-возврат",
                          refit and refit["scaleLabel"] == fit_label and refit["transform"] == fit_transform,
                          "fit=%r/%r сейчас=%r/%r" % (fit_label, fit_transform,
                                                      refit and refit["scaleLabel"], refit and refit["transform"]))
                    page.keyboard.press("Escape")
                    page.wait_for_function("() => !document.querySelector('#summary-sheet-dialog')", timeout=5000)
                    page.wait_for_timeout(150)
                    body_after = page.evaluate("() => document.body.style.overflow")
                    check(failures, "просмотрщик/закрытие-восстановило-скролл", body_after == "",
                          repr(body_after))

                # --- Настоящая выгрузка PNG: сводка и архив ---
                def export_summary(tag):
                    page.evaluate("""() => {
                      window.__downloads = [];
                      if (!window.__origSave) window.__origSave = window.__saveBlobFile;
                    }""")
                    # Сводка сохраняется штатной ссылкой-скачиванием.
                    with page.expect_download(timeout=90000) as dl_info:
                        page.evaluate("() => { exportCurrentReportPNG('regular'); }")
                    dl = dl_info.value
                    name = dl.suggested_filename
                    target = (shots / ("export-%s.png" % tag)) if shots else Path("/tmp/opencode/p28-export-%s.png" % tag)
                    dl.save_as(str(target))
                    raw = target.read_bytes()
                    info = {"name": name, "size": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
                            "dimensions": png_size(raw), "path": str(target)}
                    downloads_log.append({"kind": "summary", "tag": tag, **info})
                    return info

                # Первая выгрузка сводки (детерминированные входные данные).
                exp_summary = export_summary("summary")
                # Просмотрщик с увеличенным масштабом не меняет выгрузку.
                page.locator("#paperReportWrapper .paper-scroll-wrapper").click(position={"x": 80, "y": 60})
                page.wait_for_function("() => !!document.querySelector('#summary-sheet-dialog')", timeout=5000)
                page.wait_for_timeout(300)
                page.locator("#summary-sheet-dialog button[data-action='in']").click()
                page.wait_for_timeout(150)
                page.keyboard.press("Escape")
                page.wait_for_function("() => !document.querySelector('#summary-sheet-dialog')", timeout=5000)
                page.wait_for_timeout(150)
                exp_summary2 = export_summary("summary-after-zoom")
                check(failures, "выгрузка/сводка-ширина-не-зависит-от-масштаба",
                      exp_summary["dimensions"] == exp_summary2["dimensions"],
                      "%r vs %r" % (exp_summary["dimensions"], exp_summary2["dimensions"]))
                check(failures, "выгрузка/сводка-повтор-тот-же-sha",
                      exp_summary["sha256"] == exp_summary2["sha256"],
                      "%s vs %s" % (exp_summary["sha256"], exp_summary2["sha256"]))

                # Архивная выгрузка: перехватываем blob в window.__saveBlobFile
                # (штатный путь paper-viewer) и считаем SHA-256 локально.
                page.evaluate("() => openArchiveModal('a1')")
                page.wait_for_timeout(400)
                page.evaluate("""() => {
                  window.__lastSave = null;
                  window.__saveBlobFile = async (blob, name) => {
                    const buf = await blob.arrayBuffer();
                    const digest = await crypto.subtle.digest('SHA-256', buf);
                    window.__lastSave = {name, size: blob.size, type: blob.type,
                      sha256: [...new Uint8Array(digest)].map(x => x.toString(16).padStart(2, '0')).join('')};
                    return {ok: true};
                  };
                }""")
                page.evaluate("() => exportArchivePNG()")
                page.wait_for_function("() => !!window.__lastSave", timeout=90000)
                arch_export = page.evaluate(EXPORT_INFO)["captured"]
                downloads_log.append({"kind": "archive", "tag": "archive", **arch_export})
                check(failures, "выгрузка/архив-png", arch_export and arch_export["size"] > 1000
                      and arch_export["type"] == "image/png", repr(arch_export))
                # Повтор архивной выгрузки даёт тот же SHA-256.
                page.evaluate("() => { window.__lastSave = null; exportArchivePNG(); }")
                page.wait_for_function("() => !!window.__lastSave", timeout=90000)
                arch_export2 = page.evaluate(EXPORT_INFO)["captured"]
                check(failures, "выгрузка/архив-повтор-тот-же-sha",
                      arch_export and arch_export2 and arch_export["sha256"] == arch_export2["sha256"],
                      "%r vs %r" % (arch_export and arch_export.get("sha256"), arch_export2 and arch_export2.get("sha256")))
                # Архив, прокрученный вправо: липкие столбцы не попадают в PNG
                # и не меняют выгрузку (клонирование сбрасывает scrollLeft).
                page.evaluate("""() => {
                  const w = document.querySelector('#modalArchiveBody .paper-scroll-wrapper');
                  w.scrollLeft = w.scrollWidth - w.clientWidth;
                  window.__lastSave = null;
                  exportArchivePNG();
                }""")
                page.wait_for_function("() => !!window.__lastSave", timeout=90000)
                arch_export3 = page.evaluate(EXPORT_INFO)["captured"]
                downloads_log.append({"kind": "archive", "tag": "archive-scrolled", **arch_export3})
                check(failures, "выгрузка/архив-прокручен-тот-же-sha",
                      arch_export and arch_export3 and arch_export["sha256"] == arch_export3["sha256"]
                      and arch_export["size"] == arch_export3["size"],
                      "%r vs %r" % (arch_export and arch_export.get("sha256"), arch_export3 and arch_export3.get("sha256")))
                page.evaluate("() => closeArchiveModal()")
                page.wait_for_timeout(200)

                # --- Снимки до/после для визуальной сверки ---
                if shots:
                    def snap(name):
                        page.screenshot(path=str(shots / name), full_page=False)
                    page.set_viewport_size({"width": 393, "height": 852})
                    page.wait_for_timeout(150)
                    for frac, tag in ((0, "left"), (0.5, "mid"), (1, "right")):
                        page.evaluate("""(frac) => {
                          const w = document.querySelector('#paperReportWrapper .paper-scroll-wrapper');
                          w.scrollLeft = Math.round((w.scrollWidth - w.clientWidth) * frac);
                          w.scrollIntoView({block: 'start'});
                        }""", frac)
                        page.wait_for_timeout(150)
                        snap("summary-%s.png" % tag)
                    page.evaluate("() => openArchiveModal('a1')")
                    page.wait_for_timeout(300)
                    for frac, tag in ((0, "left"), (1, "right")):
                        page.evaluate("""(frac) => {
                          const w = document.querySelector('#modalArchiveBody .paper-scroll-wrapper');
                          w.scrollLeft = Math.round((w.scrollWidth - w.clientWidth) * frac);
                        }""", frac)
                        page.wait_for_timeout(150)
                        snap("archive-%s.png" % tag)
                    page.evaluate("() => closeArchiveModal()")
                    page.wait_for_timeout(150)
                    page.evaluate("""() => {
                      const w = document.querySelector('#paperReportWrapper .paper-scroll-wrapper');
                      w.scrollLeft = 0; w.scrollIntoView({block: 'center'});
                    }""")
                    page.wait_for_timeout(150)
                    page.locator("#paperReportWrapper .paper-scroll-wrapper").click(position={"x": 80, "y": 60})
                    page.wait_for_function("() => !!document.querySelector('#summary-sheet-dialog')", timeout=5000)
                    page.wait_for_timeout(350)
                    snap("viewer-fit.png")
                    page.keyboard.press("Escape")
                    page.wait_for_timeout(150)

                check(failures, "ошибки-страницы", not page_errors, repr(page_errors[:5]))
                check(failures, "ошибки-консоли", not console_errors, repr(console_errors[:5]))
                check(failures, "внешние-запросы", not external_requests, repr(external_requests[:5]))
                check(failures, "сорванные-локальные-запросы", not failed_local, repr(failed_local[:5]))
            finally:
                browser.close()
    finally:
        server.shutdown()

    measured["downloads"] = downloads_log
    measured["counters"] = {"page_errors": len(page_errors), "console_errors": len(console_errors),
                            "external_requests": len(external_requests),
                            "failed_local": len(failed_local)}
    print("ИЗМЕРЕНИЯ:", json.dumps(measured, ensure_ascii=False, indent=2))
    for problem in failures:
        print("ПРОВАЛ:", problem)
    print("ИТОГ:", "OK" if not failures else "%d провалов" % len(failures))
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
