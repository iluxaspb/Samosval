#!/usr/bin/env python3
"""Аудит 106, пункт 31: «Лист целиком» и возврат к прежнему ручному масштабу.

Требование плана (этап 7, п.31): в просмотрщике листа сводки и архива есть
одно понятное действие возврата к последнему ручному масштабу после «Лист
целиком» (fit). Исходное открытие просмотрщика уже является fit; при
отсутствии ручного масштаба действие сохраняет исходное состояние открытия.
Значения разных листов и повторных открытий не смешиваются. Сохранённое
ручное значение возвращается точно и только в допустимом диапазоне
[min..4]; если после увеличения окна сохранённый масштаб стал ниже текущего
минимума fit, ограничение zoom не нарушается — показывается текущий fit, а
сохранённое значение остаётся для возврата после сужения окна. Fit обновляется
при изменении размера окна и при позднем изменении размера самого листа
(загрузка шрифта), эти события не затирают сохранённый ручной масштаб.

Фикстура (вымышленные локальные данные, предел 30 машин × 20 рейсов на
каждую линию в любой момент):
  * 30 машин × 20 рейсов: t1..t29 обычные, t30 — ГАИ;
  * t1 — длинная марка «Мерседес-Бенц Актрос» и знак а101вс777;
  * a1 — архив на 13.12.2026 с теми же 30×20 рейсами;
  * a2 — архив на 12.12.2026, 1 машина × 1 рейс (крайний малый лист).

Проверяется в настоящем Chromium (только headless; окна не открываются):
  * RED на прежнем коде: после ручного масштаба (кнопки +/−, колесо,
    двухпальцевый жест) и ухода в «Лист целиком» вернуть прежний масштаб
    одним действием невозможно; измеряются реальный transform (DOMMatrix) и
    подпись .sheet-scale, а не округлённый процент;
  * сводка и архив: разные ручные масштабы, крайние значения min и 400%,
    повторный fit, двойное нажатие (<300 мс), колесо, двухпальцевый жест CDP,
    перемещение листа, ограничения положения и масштаба, точное совпадение
    transform fit с первым открытием;
  * отсутствие ручного масштаба сохраняет исходный fit; разные листы и
    повторные открытия не смешивают сохранённые значения;
  * resize окна: fit пересчитывается, ручной масштаб в допустимом диапазоне
    сохраняется; границы min обновляются и в ручном режиме — из fit и из
    ручного режима при увеличении окна (новый min выше ручного) показывается
    текущий fit, ручное значение не теряется и возвращается после сужения;
    после сужения в ручном режиме можно уменьшить до нового min, а не до
    старого; отдельно проверяется возврат из fit после увеличения окна;
  * позднее изменение размера самого листа без изменения окна: (а) настоящая
    поздняя загрузка местных шрифтов working-test/vendor/caveat-0.ttf и
    caveat-1.ttf (сервер придерживает файлы, пока открыт просмотрщик):
    проверяется, что шрифт реально загрузился (document.fonts.check и статусы
    FontFace, изменились метрики canvas), размер листа изменился, stage тот же,
    fit пересчитан; (б) в ручном режиме изменение листа обновляет границы min,
    не сбрасывая допустимый ручной масштаб, и позволяет уменьшить до нового
    min; отдельно проверяется, что существующий обработчик document.fonts.ready
    при открытии не приписан новому эффекту; (в) искусственное изменение
    width/height остаётся отдельной проверкой пересчёта fit;
  * 320/360/393×852/430 и планшет 1024×768: вся панель достижима без
    перекрытия и обрезки, кнопки не меньше 44×44, заголовок «Сводка» и
    подписи кнопок видны целиком (реальная видимость текста через Range и
    отсутствие обрезки, не только textContent), «Вернуть масштаб» — понятный
    текст, без одиноких кнопок в строке: на узких две строки (заголовок,
    масштаб с +/− и закрыть; «Лист целиком» и «Вернуть масштаб»), на широких
    одна; подпись не перекрывает кнопки, высота панели не меняется от fit к
    100% и 400% и при переносе нет зацикливания resize/fit;
  * действие доступно с клавиатуры (Tab + Enter/Space); Escape, крестик,
    закрытие архива и повторное открытие работают; прокрутка архива того же
    листа при повторном показе/запоздлом материале сохраняется; снимок
    просмотрщика не зависит от последующих изменений живых данных;
  * настоящая выгрузка PNG сводки и архива до и после действий просмотрщика:
    размер, SHA-256, повтор, номера машин и крайний рейс в листе, лист не
    зависит от масштаба, не содержит указатель №29, не обрезан;
  * ошибок страницы/консоли/модулей 0, внешних запросов 0, сорванных
    локальных 0; счётчики сквозные без обнуления.

Режимы:
  * --source (по умолчанию) — собранная страница, но core.js (по
    modules.json), features/paper-viewer.js, features/direction-ui.js и
    styles/style-04.css подставлены из актуальных исходников на свои места;
  * --built — собранная страница как есть (без подмен);
  * --from <каталог> — копия дерева для RED (как --source, но из копии);
  * --headless — режим по умолчанию и единственный (headless=True); окна,
    :99 и DISPLAY запрещены.

Запуск:
  env -u DISPLAY CI=true GITHUB_ACTIONS=true python3 tests/global/paper-viewer-zoom-restore-browser.py --source --headless --shots <уникальный_каталог>
Код возврата: 0 — все проверки прошли, 1 — есть провалы.
"""
import argparse
import hashlib
import http.server
import json
import os
import re
import struct
import sys
import tempfile
import threading
import time
import urllib.parse
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "working-test"
SOURCE = APP / "source"
PAGE_PATH = "/index-working-test.html"
# Стили модуля style-04: база и файлы владельцев, порядок склейки как в
# modules.json (аудит 106, №43). Читает style_module_sources.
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
  window.__p31Digest = JSON.stringify(state.logs.map(l=>[l.id,l.truckId,l.volume,l.timeStr,
    l.destination&&l.destination.mode,l.material,l.isGAI]))
    + '|' + JSON.stringify(state.trucks.map(t=>[t.id,t.brand,t.number,t.isGAI]));
  renderReport();
  return {trucks:state.trucks.length, logs:state.logs.length,
    maxPerTruck:Math.max(...state.trucks.map(t=>state.logs.filter(l=>l.truckId===t.id).length)),
    archiveTrucks:state.archive.map(a=>new Set(a.logs.map(l=>l.truckId)).size),
    archiveLogs:state.archive.map(a=>a.logs.length),
    digest:window.__p31Digest};
})()"""

VIEWER_INFO = r"""(id) => {
  const dlg = document.getElementById(id) || document.querySelector('dialog.paper-sheet-dialog[open]');
  if (!dlg) return {open:false};
  const tools = dlg.querySelector('.sheet-tools');
  const stage = dlg.querySelector('.sheet-stage');
  const page = dlg.querySelector('.sheet-page');
  const label = dlg.querySelector('.sheet-scale');
  if (!tools || !stage || !page) return {open: !!dlg.open, id: dlg.id, broken: true};
  const cs = getComputedStyle(page);
  const m = new DOMMatrixReadOnly(cs.transform === 'none' ? 'matrix(1,0,0,1,0,0)' : cs.transform);
  const sr = stage.getBoundingClientRect(), pr = page.getBoundingClientRect();
  const tr = tools.getBoundingClientRect();
  const pageW = page.offsetWidth, pageH = page.offsetHeight;
  const fitMin = pageW > 0 && pageH > 0
    ? Math.max(.02, Math.min(1, (stage.clientWidth-24)/pageW, (stage.clientHeight-24)/pageH))
    : null;
  function textVisible(el) {
    const r = el.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(el);
    const rects = [...range.getClientRects()];
    const inside = rects.length > 0 && rects.every(x => x.left >= r.left - 0.5
      && x.right <= r.right + 0.5 && x.top >= r.top - 0.5 && x.bottom <= r.bottom + 0.5);
    const inView = rects.length > 0 && rects.every(x => x.left >= -0.5
      && x.right <= window.innerWidth + 0.5 && x.top >= -0.5 && x.bottom <= window.innerHeight + 0.5);
    const cs = getComputedStyle(el);
    return {text: (el.textContent || '').trim(),
      rect: {l:r.left,t:r.top,r:r.right,b:r.bottom,w:r.width,h:r.height},
      clientW: el.clientWidth, scrollW: el.scrollWidth,
      clientH: el.clientHeight, scrollH: el.scrollHeight,
      noClip: el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1,
      textInside: inside, textInView: inView, rects: rects.length,
      overflow: cs.overflow, textOverflow: cs.textOverflow, whiteSpace: cs.whiteSpace};
  }
  const titleEl = tools.querySelector('.sheet-title') || tools.querySelector('strong');
  const titleInfo = titleEl ? textVisible(titleEl) : null;
  const buttons = [...dlg.querySelectorAll('.sheet-tools button')].map(b => {
    const r = b.getBoundingClientRect();
    const cx = r.left + r.width/2, cy = r.top + r.height/2;
    const hit = document.elementFromPoint(cx, cy);
    return {action: b.dataset.action || null, text: (b.textContent||'').trim(),
      aria: b.getAttribute('aria-label') || '', title: b.getAttribute('title') || '',
      disabled: !!b.disabled, type: b.getAttribute('type'),
      rect: {l:r.left,t:r.top,r:r.right,b:r.bottom,w:r.width,h:r.height},
      textVisible: textVisible(b),
      inView: r.left >= -0.5 && r.top >= -0.5 && r.right <= window.innerWidth + 0.5
        && r.bottom <= window.innerHeight + 0.5,
      hit: !!(hit && (hit === b || b.contains(hit))),
      focusable: b.tabIndex >= 0 && !b.disabled && r.width > 0 && r.height > 0
        && getComputedStyle(b).display !== 'none' && getComputedStyle(b).visibility !== 'hidden'};
  });
  const lr = label ? label.getBoundingClientRect() : null;
  const margins = {l: pr.left - sr.left, t: pr.top - sr.top,
    r: sr.right - pr.right, b: sr.bottom - pr.bottom};
  const scale = m.a;
  const text = (page.textContent || '').replace(/\s+/g, ' ').trim();
  const flat = text.toLowerCase().replace(/\s+/g, '');
  return {
    open: !!dlg.open, id: dlg.id,
    scale, label: label ? label.textContent : null,
    transform: page.style.transform,
    matrix: {a:m.a,b:m.b,c:m.c,d:m.d,e:m.e,f:m.f},
    x: m.e, y: m.f,
    stage: {l:sr.left,t:sr.top,r:sr.right,b:sr.bottom,w:sr.width,h:sr.height},
    page: {l:pr.left,t:pr.top,r:pr.right,b:pr.bottom,w:pr.width,h:pr.height},
    pageW, pageH, fitMin,
    margins, minMargin: Math.min(margins.l, margins.t, margins.r, margins.b),
    wholeVisible: pr.left >= sr.left - 0.5 && pr.right <= sr.right + 0.5
      && pr.top >= sr.top - 0.5 && pr.bottom <= sr.bottom + 0.5,
    panel: {l:tr.left,t:tr.top,r:tr.right,b:tr.bottom,w:tr.width,h:tr.height},
    title: titleInfo,
    panelHeight: tr.height, panelScrollWidth: tools.scrollWidth,
    panelClientWidth: tools.clientWidth, stageHeight: sr.height,
    buttons,
    restore: buttons.find(b => b.action === 'restore') || null,
    fit: buttons.find(b => b.action === 'fit') || null,
    scaleRect: lr ? {l:lr.left,t:lr.top,r:lr.right,b:lr.bottom,w:lr.width,h:lr.height} : null,
    labelFits: lr ? (lr.left >= -0.5 && lr.right <= window.innerWidth + 0.5
      && lr.top >= -0.5 && lr.bottom <= window.innerHeight + 0.5) : false,
    hintsInViewer: dlg.querySelectorAll('[data-paper-more]').length,
    wrappersInViewer: dlg.querySelectorAll('.paper-scroll-wrapper').length,
    text: text.slice(0, 600),
    hasBrand: text.includes('Мерседес-Бенц Актрос'),
    hasPlate: flat.includes('а101вс777'),
    hasTrip20: [...page.querySelectorAll('.paper-trip-num')].some(x => x.textContent.trim() === '20'),
    bodyOverflow: document.body.style.overflow,
    viewport: {w: window.innerWidth, h: window.innerHeight},
    dialogs: [...document.querySelectorAll('dialog.paper-sheet-dialog')].map(x => ({id:x.id, open:x.open}))
  };
}"""

ARCHIVE_INFO = r"""() => {
  const body = document.getElementById('modalArchiveBody');
  const w = body && body.querySelector('.paper-scroll-wrapper');
  const host = document.getElementById('archive-paper-wrapper');
  const paper = body && body.querySelector('.paper-report-container');
  const text = paper ? (paper.textContent || '').replace(/\s+/g, ' ').trim() : '';
  const hint = host ? [...host.children].find(n => n.hasAttribute && n.hasAttribute('data-paper-more')) : null;
  return {open: !!(document.getElementById('archiveModal') || {}).classList &&
      document.getElementById('archiveModal').classList.contains('open'),
    hasWrapper: !!w, left: w ? w.scrollLeft : 0,
    max: w ? Math.max(0, w.scrollWidth - w.clientWidth) : 0,
    hint: !!hint, hintVisible: !!(hint && !hint.hidden && hint.getClientRects().length > 0),
    material: text.includes('Гранулят Пушкин'),
    hasBrand: text.includes('Мерседес-Бенц Актрос'),
    hasPlate: text.toLowerCase().replace(/\s+/g, '').includes('а101вс777'),
    hasPlate29: text.toLowerCase().replace(/\s+/g, '').includes('а129вс777'),
    hasTrip20: [...(paper ? paper.querySelectorAll('.paper-trip-num') : [])]
      .some(x => x.textContent.trim() === '20'),
    hasTotal580: text.includes('580') || text.includes('Общий объём'),
    title: (document.getElementById('modalArchiveTitle') || {}).textContent || ''};
}"""

FONT_INFO = r"""() => {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  ctx.font = '700 24px Caveat';
  const wCaveat = ctx.measureText('0123456789 Рейсы').width;
  ctx.font = '700 24px monospace';
  const wMono = ctx.measureText('0123456789 Рейсы').width;
  const faces = [...document.fonts].map(f => ({family: f.family, weight: f.weight, status: f.status}));
  const title = document.querySelector('.paper-report-title');
  return {check700: document.fonts.check('700 18px Caveat'),
    check400: document.fonts.check('400 18px Caveat'),
    status: document.fonts.status, faces, wCaveat, wMono,
    titleFont: title ? getComputedStyle(title).fontFamily : null};
}"""

EXPORT_MEASURE = r"""(sel) => {
  const c = document.querySelector(sel);
  if (!c) return null;
  const table = c.querySelector('.paper-table');
  const rect = c.getBoundingClientRect();
  const width = Math.ceil(Math.max(1, c.scrollWidth, rect.width,
    table ? table.getBoundingClientRect().right - rect.left + 12 : 0));
  const height = Math.ceil(Math.max(1, c.scrollHeight, rect.height));
  const scale = Math.min(2, Math.sqrt(16000000/(width*height)), 8192/width, 8192/height);
  return {width, height, scale, expectW: Math.ceil(width*scale), expectH: Math.ceil(height*scale)};
}"""


# Аудит 106, №41: страница с общими правилами материала. Помощник лежит в
# tests/global — этот каталог уже входит в фильтр paths приёмки, поэтому
# одиночная правка помощника запускает те же девять сценариев. При запуске
# скриптом каталог уже первый в sys.path, но importlib по пути его не
# добавляет, поэтому каталог сценария добавляется явно.
sys.path.insert(0, str(Path(__file__).resolve().parent))
import material_rules_page as rules_page  # noqa: E402
import style_module_sources  # noqa: E402


def build_core_body(base_dir=None):
    spec = json.loads((APP / "modules.json").read_text())
    modules = {m["name"]: m for m in spec["modules"]}
    root = Path(base_dir) if base_dir else SOURCE
    return "".join((root / p).read_text(encoding="utf-8") for p in modules["core"]["sources"])


def source_page(base_dir=None):
    """Страница канала с актуальными исходниками пункта на своих местах."""
    root = Path(base_dir) if base_dir else SOURCE
    html = (ROOT / "index-working-test.html").read_text(encoding="utf-8")
    html, rules_mode = rules_page.ensure(html, root, ROOT)
    digests = []

    def replace_script(tag_html, body, label):
        if "</script" in body.lower():
            raise SystemExit("в исходнике %s есть </script — inline-подмена невозможна" % label)
        return "<script>\n" + body + "\n</script>"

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

    # Аудит 106, №43: style-04 — модуль из базы и файлов владельцев.
    # Стенд берёт весь модуль, иначе правила владельцев не попадут на страницу.
    css_parts = style_module_sources.parts(root)
    raw_css = b"".join(raw for _, raw in css_parts)
    css = raw_css.decode("utf-8")
    for rel, raw in css_parts:
        digests.append({"file": rel, "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)})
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
    print("ПРАВИЛА МАТЕРИАЛА: %s, %s"
          % (rules_mode, rules_page.verify(html, "paper-viewer-zoom-restore")))
    return html, mode, digests


FONT_PATHS = ("/working-test/vendor/caveat-0.ttf", "/working-test/vendor/caveat-1.ttf")


def make_handler(page_override=None, font_state=None):
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

        def do_GET(self):
            path, _, query = self.path.partition("?")
            if font_state is not None and path in FONT_PATHS:
                font_state["requests"].append(path)
                if font_state.get("defer"):
                    ev = font_state.get("event")
                    if ev is not None:
                        ev.wait(timeout=60)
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
    return struct.unpack(">II", data[16:24])


def check(failures, name, ok, message=""):
    if not ok:
        failures.append(name + (": " + message if message else ""))


def get_state(page, dialog_id):
    return page.evaluate(VIEWER_INFO, dialog_id)


def close_dialog(page, dialog_id):
    if page.evaluate("(id) => !!document.getElementById(id)", dialog_id):
        page.keyboard.press("Escape")
        page.wait_for_function("(id) => !document.getElementById(id)", arg=dialog_id, timeout=5000)
        page.wait_for_timeout(180)


def open_summary_viewer(page):
    page.locator("#paperReportWrapper .paper-scroll-wrapper").click(position={"x": 80, "y": 60})
    page.wait_for_function(
        "() => { const d = document.querySelector('#summary-sheet-dialog');"
        " return !!(d && d.open); }", timeout=5000)
    page.wait_for_timeout(280)


def open_archive(page, archive_id):
    page.evaluate("(id) => openArchiveModal(id)", archive_id)
    page.wait_for_timeout(420)


def open_archive_viewer(page, archive_id):
    open_archive(page, archive_id)
    page.locator("#modalArchiveBody .paper-report-container").click(position={"x": 80, "y": 60})
    page.wait_for_function(
        "() => { const d = document.querySelector('#archive-sheet-dialog');"
        " return !!(d && d.open); }", timeout=5000)
    page.wait_for_timeout(280)


def click_action(page, dialog_id, action):
    info = page.evaluate("""({id, action}) => {
      const d = document.getElementById(id);
      if (!d) return null;
      const b = d.querySelector('.sheet-tools button[data-action="' + action + '"]');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      return {cx, cy, w: r.width, h: r.height, disabled: !!b.disabled,
        hit: !!(hit && (hit === b || b.contains(hit)))};
    }""", {"id": dialog_id, "action": action})
    if not info or info["w"] <= 0 or info["h"] <= 0 or not info["hit"]:
        return False
    page.mouse.click(info["cx"], info["cy"])
    page.wait_for_timeout(180)
    return True


def js_pct(scale):
    return "%d%%" % int(scale * 100 + 0.5)


def assert_fit(failures, label, st, require_margin=True):
    if not st or not st.get("open") or st.get("broken"):
        check(failures, label + "/просмотрщик-открыт", False, repr(st and st.get("open")))
        return
    check(failures, label + "/лист-целиком-виден",
          st["wholeVisible"] is True,
          "page=%r stage=%r" % (st.get("page"), st.get("stage")))
    if require_margin:
        check(failures, label + "/отступ-не-меньше-8",
              st["minMargin"] >= 7.5,
              "margins=%r" % (st.get("margins"),))
    check(failures, label + "/масштаб-равен-fit",
          st["fitMin"] is not None and abs(st["scale"] - st["fitMin"]) <= 1e-4,
          "scale=%.8f fitMin=%.8f" % (st.get("scale") or 0, st.get("fitMin") or 0))
    check(failures, label + "/подпись-соответствует-масштабу",
          st.get("label") == js_pct(st["scale"]),
          "label=%r scale=%.8f" % (st.get("label"), st.get("scale") or 0))
    check(failures, label + "/подпись-в-окне", st.get("labelFits") is True,
          repr(st.get("scaleRect")))


def assert_toolbar(failures, label, st, restore_enabled=None):
    if not st or not st.get("open") or st.get("broken"):
        check(failures, label + "/панель-просмотрщика", False, repr(st and st.get("open")))
        return
    buttons = st.get("buttons") or []
    by_action = {b["action"]: b for b in buttons}
    for action in ("out", "in", "fit", "close"):
        b = by_action.get(action)
        check(failures, label + "/кнопка-%s-есть" % action, b is not None)
        if not b:
            continue
        check(failures, label + "/кнопка-%s-видна-и-доступна" % action,
              b["inView"] and b["hit"] and b["type"] == "button",
              repr({k: b.get(k) for k in ("inView", "hit", "type", "rect")}))
        check(failures, label + "/кнопка-%s-размер" % action,
              b["rect"]["w"] >= 43.5 and b["rect"]["h"] >= 43.5, repr(b["rect"]))
    restore = by_action.get("restore")
    check(failures, label + "/кнопка-возврата-есть", restore is not None,
          "кнопки=%r" % ([b["action"] for b in buttons],))
    if restore:
        name_text = (restore.get("aria") or "") + " " + (restore.get("text") or "") + " " + (restore.get("title") or "")
        check(failures, label + "/возврат-понятное-имя",
              bool(re.search(r"масштаб", name_text, re.I))
              and bool(re.search(r"прежн|верн|назад", name_text, re.I)), repr(name_text))
        tv = restore.get("textVisible") or {}
        check(failures, label + "/возврат-понятный-видимый-текст",
              bool(re.search(r"вернуть\s+масштаб", restore.get("text") or "", re.I))
              and tv.get("noClip") is True and tv.get("textInside") is True
              and tv.get("textInView") is True,
              repr({"text": restore.get("text"), "visible": tv}))
        check(failures, label + "/возврат-виден-и-доступен",
              restore["inView"] and restore["hit"] and restore["type"] == "button",
              repr({k: restore.get(k) for k in ("inView", "hit", "type", "disabled", "rect")}))
        check(failures, label + "/возврат-размер",
              restore["rect"]["w"] >= 43.5 and restore["rect"]["h"] >= 43.5, repr(restore["rect"]))
        if restore_enabled is True:
            check(failures, label + "/возврат-включён",
                  restore["disabled"] is False and restore["focusable"] is True, repr(restore))
    # Заголовок «Сводка» и подписи кнопок видны целиком (реальная видимость текста).
    title = st.get("title") or {}
    check(failures, label + "/заголовок-сводка-виден-целиком",
          title.get("text") == "Сводка" and title.get("noClip") is True
          and title.get("textInside") is True and title.get("textInView") is True
          and title.get("rect", {}).get("w", 0) > 20 and title.get("rects", 0) > 0,
          repr(title))
    clipped = []
    for b in buttons:
        tv = b.get("textVisible") or {}
        if not (tv.get("noClip") is True and tv.get("textInside") is True and tv.get("textInView") is True):
            clipped.append((b.get("action"), b.get("text"), tv))
    check(failures, label + "/подписи-кнопок-видны-целиком", not clipped, repr(clipped))
    # Строки панели: без одиноких кнопок, «Лист целиком» и «Вернуть масштаб» в одной строке.
    row_groups = []
    for b in sorted(buttons, key=lambda x: x["rect"]["t"]):
        placed = False
        for grp in row_groups:
            if abs(grp[0]["rect"]["t"] - b["rect"]["t"]) <= 2.0:
                grp.append(b)
                placed = True
                break
        if not placed:
            row_groups.append([b])
    lone_rows = [[x["action"] for x in grp] for grp in row_groups if len(grp) < 2]
    check(failures, label + "/нет-одиноких-кнопок-в-строке", not lone_rows, repr(lone_rows))
    vw_panel = (st.get("viewport") or {}).get("w", 393)
    expected_rows = 2 if vw_panel <= 720 else 1
    check(failures, label + "/число-строк-панели",
          len(row_groups) == expected_rows,
          "строк=%d ожидалось=%d ряды=%r" % (
              len(row_groups), expected_rows,
              [[x["action"] for x in grp] for grp in row_groups]))
    if restore and by_action.get("fit"):
        check(failures, label + "/fit-и-возврат-в-одной-строке",
              abs(restore["rect"]["t"] - by_action["fit"]["rect"]["t"]) <= 2.0,
              "fit=%r restore=%r" % (by_action["fit"]["rect"], restore["rect"]))
    if by_action.get("close") and (by_action.get("out") or by_action.get("in")):
        close_ok = any(
            abs(by_action["close"]["rect"]["t"] - by_action[a]["rect"]["t"]) <= 2.0
            for a in ("out", "in") if by_action.get(a))
        check(failures, label + "/крестик-в-строке-с-масштабом", close_ok,
              "close=%r out=%r" % (by_action["close"]["rect"], (by_action.get("out") or {}).get("rect")))
    # Раскладка: на узких две строки (заголовок, масштаб и крестик; затем
    # «Лист целиком» и «Вернуть масштаб»), на широких всё в одну строку.
    if title.get("rect") and by_action.get("out") and by_action.get("close") and by_action.get("fit"):
        tr = title["rect"]
        out_r = by_action["out"]["rect"]
        close_r = by_action["close"]["rect"]
        fit_r = by_action["fit"]["rect"]
        title_cy = (tr["t"] + tr["b"]) / 2
        out_cy = (out_r["t"] + out_r["b"]) / 2
        close_cy = (close_r["t"] + close_r["b"]) / 2
        if vw_panel <= 720:
            row1_bottom = max(tr["b"], out_r["b"], close_r["b"])
            check(failures, label + "/узко-заголовок-и-крестик-в-первой-строке",
                  abs(title_cy - out_cy) <= 2.0 and abs(close_cy - out_cy) <= 2.0,
                  "title=%r out=%r close=%r" % (tr, out_r, close_r))
            check(failures, label + "/узко-лист-и-возврат-во-второй-строке",
                  fit_r["t"] >= row1_bottom - 0.5
                  and (restore is None or restore["rect"]["t"] >= row1_bottom - 0.5),
                  "fit=%r restore=%r row1_bottom=%.1f" % (
                      fit_r, (restore or {}).get("rect"), row1_bottom))
        else:
            check(failures, label + "/широко-всё-в-одной-строке",
                  abs(title_cy - out_cy) <= 2.0 and abs(close_cy - out_cy) <= 2.0
                  and abs(fit_r["t"] - out_r["t"]) <= 2.0
                  and (restore is None or abs(restore["rect"]["t"] - out_r["t"]) <= 2.0),
                  "title=%r out=%r fit=%r close=%r restore=%r" % (
                      tr, out_r, fit_r, close_r, (restore or {}).get("rect")))
    # Панель целиком в окне, без перекрытий и обрезки.
    panel = st.get("panel") or {}
    vp = st.get("viewport") or {"w": 393, "h": 852}
    check(failures, label + "/панель-в-окне",
          panel.get("l", -1) >= -0.5 and panel.get("t", -1) >= -0.5
          and panel.get("r", 99999) <= vp["w"] + 0.5
          and panel.get("b", 99999) <= vp["h"] + 0.5,
          "panel=%r viewport=%r" % (panel, vp))
    check(failures, label + "/панель-без-горизонтального-выхода",
          st["panelScrollWidth"] <= st["panelClientWidth"] + 1,
          "scroll=%r client=%r" % (st.get("panelScrollWidth"), st.get("panelClientWidth")))
    # Кнопки и подпись не перекрывают друг друга.
    rects = [(b["action"], b["rect"]) for b in buttons if b["action"]]
    if title.get("rect"):
        rects.append(("title", title["rect"]))
    scale_rect = st.get("scaleRect")
    if scale_rect:
        rects.append(("scale", scale_rect))
    overlaps = []
    for i in range(len(rects)):
        for j in range(i + 1, len(rects)):
            a_name, a = rects[i]
            b_name, b = rects[j]
            ox = min(a["r"], b["r"]) - max(a["l"], b["l"])
            oy = min(a["b"], b["b"]) - max(a["t"], b["t"])
            if ox > 0.5 and oy > 0.5:
                overlaps.append((a_name, b_name, round(ox, 1), round(oy, 1)))
    check(failures, label + "/кнопки-и-подпись-без-перекрытия", not overlaps, repr(overlaps))
    check(failures, label + "/подпись-видна", st.get("labelFits") is True and bool(st.get("label")),
          "label=%r rect=%r" % (st.get("label"), scale_rect))
    check(failures, label + "/вся-панель-в-окне",
          all(b["inView"] for b in buttons) and bool(scale_rect)
          and scale_rect["l"] >= -0.5 and scale_rect["r"] <= vp["w"] + 0.5
          and scale_rect["t"] >= -0.5 and scale_rect["b"] <= vp["h"] + 0.5,
          "buttons=%r scale=%r panel=%r" % (
              [b["inView"] for b in buttons], scale_rect, panel))


def assert_scale_exact(failures, label, st, expected, expected_label=None):
    if not st or not st.get("open"):
        check(failures, label + "/состояние", False, "нет просмотрщика")
        return
    check(failures, label + "/точный-масштаб",
          abs(st["scale"] - expected) <= 1e-6,
          "scale=%.10f ожидалось=%.10f" % (st.get("scale", 0), expected))
    if expected_label is None:
        expected_label = js_pct(expected)
    check(failures, label + "/подпись-соответствует",
          st.get("label") == expected_label,
          "label=%r ожидалось=%r scale=%.10f" % (st.get("label"), expected_label, st.get("scale", 0)))


def assert_position_limits(failures, label, st):
    if not st or not st.get("open"):
        return
    w = st["pageW"] * st["scale"]
    h = st["pageH"] * st["scale"]
    sw, sh = st["stage"]["w"], st["stage"]["h"]
    x, y = st["x"], st["y"]
    if w <= sw:
        exp_x_ok = abs(x - (sw - w) / 2) <= 1.0
    else:
        exp_x_ok = x <= 0.5 and x >= sw - w - 0.5
    if h <= sh:
        exp_y_ok = abs(y - (sh - h) / 2) <= 1.0
    else:
        exp_y_ok = y <= 0.5 and y >= sh - h - 0.5
    check(failures, label + "/ограничение-положения",
          exp_x_ok and exp_y_ok,
          "x=%.2f y=%.2f w=%.2f h=%.2f stage=%.1fx%.1f" % (x, y, w, h, sw, sh))
    check(failures, label + "/ограничение-масштаба",
          st["scale"] >= (st["fitMin"] or 0) - 1e-5 and st["scale"] <= 4 + 1e-6,
          "scale=%.8f fitMin=%.8f" % (st.get("scale", 0), st.get("fitMin") or 0))


def start_style_watch(page, dialog_id):
    page.evaluate("""(id) => {
      window.__styleMutations = 0;
      if (window.__styleMO) window.__styleMO.disconnect();
      const dlg = document.getElementById(id);
      const pageEl = dlg && dlg.querySelector('.sheet-page');
      if (!pageEl) return;
      window.__styleMO = new MutationObserver(list => { window.__styleMutations += list.length; });
      window.__styleMO.observe(pageEl, {attributes: true, attributeFilter: ['style']});
    }""", dialog_id)


def count_style_watch(page, reset=True):
    return page.evaluate("""(reset) => {
      const n = window.__styleMutations || 0;
      if (reset) window.__styleMutations = 0;
      return n;
    }""", reset)


def touch_point(x, y, ident=1):
    return {"x": x, "y": y, "id": ident, "radiusX": 4, "radiusY": 4, "force": 1}


def cdp_touch(cdp, kind, points):
    cdp.send("Input.dispatchTouchEvent", {"type": kind, "touchPoints": points})


def touch_double_tap(page, cdp, x, y):
    cdp_touch(cdp, "touchStart", [touch_point(x, y)])
    page.wait_for_timeout(25)
    cdp_touch(cdp, "touchEnd", [])
    page.wait_for_timeout(60)
    cdp_touch(cdp, "touchStart", [touch_point(x, y)])
    page.wait_for_timeout(25)
    cdp_touch(cdp, "touchEnd", [])
    page.wait_for_timeout(380)


def touch_pinch(page, cdp, cx, cy, start_gap, end_gap, steps=8):
    cdp_touch(cdp, "touchStart", [touch_point(cx - start_gap / 2, cy, 1),
                                  touch_point(cx + start_gap / 2, cy, 2)])
    page.wait_for_timeout(20)
    for i in range(1, steps + 1):
        gap = start_gap + (end_gap - start_gap) * i / steps
        cdp_touch(cdp, "touchMove", [touch_point(cx - gap / 2, cy, 1),
                                     touch_point(cx + gap / 2, cy, 2)])
        page.wait_for_timeout(16)
    cdp_touch(cdp, "touchEnd", [])
    page.wait_for_timeout(420)


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--source", action="store_true", help="подставить исходники пункта (по умолчанию)")
    parser.add_argument("--built", action="store_true", help="собранная страница как есть")
    parser.add_argument("--from", dest="from_dir", default=None,
                        help="каталог копии дерева для RED (как --source, но из копии)")
    parser.add_argument("--headless", action="store_true", help="без окна (единственный режим)")
    parser.add_argument("--chromium", default=None, help="путь к исполняемому файлу Chromium")
    parser.add_argument("--shots", default=None, help="каталог для снимков запуска")
    args = parser.parse_args()

    if os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"):
        raise SystemExit("окна запрещены: запускайте с env -u DISPLAY -u WAYLAND_DISPLAY")
    if args.built and (args.source or args.from_dir):
        raise SystemExit("--built несовместим с --source/--from")
    use_source = not args.built
    headless = True

    page_override, style_mode, digests = (None, None, [])
    if use_source:
        base = Path(args.from_dir) if args.from_dir else SOURCE
        page_override, style_mode, digests = source_page(args.from_dir)
        print("РЕЖИМ: исходники %s (core, %s, модуль style-04: %s)" % (
            base, ", ".join(FEATURE_MODULES),
            " + ".join(style_module_sources.files(SOURCE))))
        print("СТИЛИ: %s" % style_mode)
        for d in digests:
            print("  ИСТОЧНИК: %-34s sha256=%s  %d байт" % (d["file"], d["sha256"], d["bytes"]))
    else:
        print("РЕЖИМ: собранная страница как есть (без подмен)")

    shots = Path(args.shots) if args.shots else None
    if shots:
        shots.mkdir(parents=True, exist_ok=False)
    export_dir = shots if shots else Path(tempfile.mkdtemp(prefix="p31-export-", dir="/tmp/opencode"))

    font_state = {"defer": False, "event": threading.Event(), "requests": []}
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0),
                                             make_handler(page_override, font_state))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = "http://127.0.0.1:%d" % server.server_port
    page_url = base_url + PAGE_PATH + ("?src=1" if use_source else "")

    print("ЗАПУСК: headless=%s sandbox=True DISPLAY=%r WAYLAND=%r" % (
        headless, os.environ.get("DISPLAY"), os.environ.get("WAYLAND_DISPLAY")))
    failures = []
    page_errors = []
    console_errors = []
    external_requests = []
    failed_local = []
    downloads_log = []
    measured = {"mode": "built" if args.built else ("from:" + str(args.from_dir) if args.from_dir else "source"),
                "sources": digests, "style_mode": style_mode, "sandbox": True,
                "launch": {"headless": headless, "display": os.environ.get("DISPLAY")},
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
            browser = play.chromium.launch(executable_path=args.chromium, headless=headless,
                                           chromium_sandbox=True)
            try:
                context = browser.new_context(viewport={"width": 393, "height": 852},
                                              device_scale_factor=1, is_mobile=True,
                                              has_touch=True, service_workers="block",
                                              accept_downloads=True)
                context.route("**/*", route_request)
                page = context.new_page()
                page.on("pageerror", lambda e: page_errors.append(str(e)))
                page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)

                def on_failed(req):
                    if not any(req.url == u for u in external_requests):
                        failed_local.append(req.url)

                def on_response(resp):
                    if resp.status >= 400:
                        parsed = urllib.parse.urlparse(resp.url)
                        if parsed.hostname == "127.0.0.1" and parsed.port == server.server_port:
                            failed_local.append("HTTP %d %s" % (resp.status, resp.url))

                page.on("requestfailed", on_failed)
                page.on("response", on_response)
                page.goto(page_url, wait_until="domcontentloaded")
                page.wait_for_function(
                    "() => typeof window.renderReport === 'function'"
                    " && typeof window.openArchiveModal === 'function'"
                    " && window.__paperSheetViewerInstalled === true", timeout=15000)
                page.wait_for_timeout(500)
                measured["modules"] = page.evaluate(
                    "() => ({paperViewerInstalled: window.__paperSheetViewerInstalled === true,"
                    " viewerStyle: !!document.getElementById('shared-paper-viewer-style'),"
                    " hasRestoreCss: [...document.styleSheets].some(s => {try { return [...s.cssRules].some(r =>"
                    " (r.selectorText||'').includes('sheet-scale')); } catch(_) { return false; }})})")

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
                page.evaluate("() => { if (typeof window.__materialResolve === 'function') window.__materialResolve(); }")
                page.wait_for_timeout(400)

                def snap(name):
                    if shots:
                        page.screenshot(path=str(shots / name), full_page=False)

                # --- 1. Настоящая выгрузка PNG сводки ДО действий просмотрщика ---
                summary_text = page.evaluate(
                    "() => (document.querySelector('#paperReportContainer')?.textContent || '')"
                    ".replace(/\\s+/g, ' ').trim()")
                summary_flat = re.sub(r"\s+", "", summary_text).lower()
                check(failures, "png/сводка-номера-и-крайний-рейс-в-листе",
                      "Мерседес-Бенц Актрос" in summary_text
                      and "а101вс777" in summary_flat and "а129вс777" in summary_flat
                      and "20" in summary_text,
                      summary_text[:200])
                summary_measure = page.evaluate(EXPORT_MEASURE, "#paperReportContainer")

                def export_summary(tag):
                    page.evaluate("() => { window.__downloads = []; }")
                    with page.expect_download(timeout=120000) as dl_info:
                        page.evaluate("() => { exportCurrentReportPNG('regular'); }")
                    dl = dl_info.value
                    target = export_dir / ("export-summary-%s.png" % tag)
                    dl.save_as(str(target))
                    raw = target.read_bytes()
                    info = {"name": dl.suggested_filename, "size": len(raw),
                            "sha256": hashlib.sha256(raw).hexdigest(),
                            "dimensions": png_size(raw), "path": str(target),
                            "measure": summary_measure}
                    downloads_log.append({"kind": "summary", "tag": tag, **info})
                    return info

                exp_sum_before = export_summary("before-viewer")
                check(failures, "png/сводка-до-выгружена",
                      exp_sum_before["size"] > 1000 and exp_sum_before["dimensions"] is not None,
                      repr({k: v for k, v in exp_sum_before.items() if k != "path"}))
                if summary_measure and exp_sum_before["dimensions"]:
                    pw, ph = exp_sum_before["dimensions"]
                    check(failures, "png/сводка-не-обрезана-по-размеру",
                          pw >= summary_measure["expectW"] * 0.95
                          and ph >= summary_measure["expectH"] * 0.95,
                          "png=%rx%r ожидалось≈%rx%r" % (
                              pw, ph, summary_measure["expectW"], summary_measure["expectH"]))

                # --- 2. Сводка 393×852: исходный fit, отсутствие ручного масштаба ---
                open_summary_viewer(page)
                st0 = get_state(page, "summary-sheet-dialog")
                measured["summary_initial"] = {k: st0.get(k) for k in
                    ("scale", "label", "transform", "fitMin", "minMargin", "panelHeight",
                     "stageHeight", "stage", "page", "buttons")}
                assert_fit(failures, "сводка/открытие", st0)
                assert_toolbar(failures, "сводка/открытие", st0)
                check(failures, "сводка/нет-указателя-и-обёртки-в-просмотрщике",
                      st0.get("hintsInViewer") == 0 and st0.get("wrappersInViewer") == 0
                      and st0.get("bodyOverflow") == "hidden",
                      "hints=%r wrappers=%r body=%r" % (
                          st0.get("hintsInViewer"), st0.get("wrappersInViewer"), st0.get("bodyOverflow")))
                check(failures, "сводка/снимок-содержит-машину-и-рейс",
                      st0.get("hasBrand") and st0.get("hasPlate") and st0.get("hasTrip20"),
                      st0.get("text", "")[:160])
                snap("summary-open-393.png")

                # Без ручного масштаба возврат сохраняет исходное состояние открытия.
                restore0 = st0.get("restore")
                if restore0 and not restore0.get("disabled"):
                    click_action(page, "summary-sheet-dialog", "restore")
                else:
                    page.evaluate("""() => {
                      const b = document.querySelector('#summary-sheet-dialog button[data-action="restore"]');
                      if (b) b.click();
                    }""")
                    page.wait_for_timeout(120)
                st0b = get_state(page, "summary-sheet-dialog")
                check(failures, "сводка/без-ручного-масштаба-состояние-открытия-сохранено",
                      st0b.get("open") and abs(st0b["scale"] - st0["scale"]) <= 1e-9
                      and st0b.get("label") == st0.get("label")
                      and st0b.get("transform") == st0.get("transform"),
                      "было=%r/%r стало=%r/%r" % (
                          st0.get("label"), st0.get("transform"),
                          st0b.get("label"), st0b.get("transform")))
                assert_fit(failures, "сводка/без-ручного-масштаба-fit", st0b)

                fit_transform0 = st0["transform"]
                fit_scale0 = st0["scale"]
                fit_label0 = st0["label"]
                panel_h0 = st0["panelHeight"]
                stage_h0 = st0["stageHeight"]

                # --- 3. Ручные масштабы +/−, разные значения, повторный fit ---
                check(failures, "сводка/кнопка-плюс-нажата",
                      click_action(page, "summary-sheet-dialog", "in"))
                st_in1 = get_state(page, "summary-sheet-dialog")
                exp_in1 = min(4.0, fit_scale0 * 1.3)
                assert_scale_exact(failures, "сводка/плюс-1", st_in1, exp_in1)
                assert_position_limits(failures, "сводка/плюс-1", st_in1)
                assert_toolbar(failures, "сводка/после-плюс-1", st_in1, restore_enabled=True)
                check(failures, "сводка/панель-не-выросла-после-ручного-масштаба",
                      abs(st_in1["panelHeight"] - panel_h0) <= 0.5
                      and abs(st_in1["stageHeight"] - stage_h0) <= 0.5,
                      "панель %r→%r stage %r→%r" % (
                          panel_h0, st_in1.get("panelHeight"), stage_h0, st_in1.get("stageHeight")))
                manual_1 = st_in1["scale"]
                manual_label_1 = st_in1["label"]

                check(failures, "сводка/кнопка-плюс-2-нажата",
                      click_action(page, "summary-sheet-dialog", "in"))
                st_in2 = get_state(page, "summary-sheet-dialog")
                exp_in2 = min(4.0, manual_1 * 1.3)
                assert_scale_exact(failures, "сводка/плюс-2", st_in2, exp_in2)
                manual_2 = st_in2["scale"]
                assert_position_limits(failures, "сводка/плюс-2", st_in2)

                check(failures, "сводка/кнопка-минус-нажата",
                      click_action(page, "summary-sheet-dialog", "out"))
                st_out = get_state(page, "summary-sheet-dialog")
                exp_out = max(st_out.get("fitMin") or 0.02, manual_2 / 1.3)
                assert_scale_exact(failures, "сводка/минус", st_out, exp_out)
                manual_3 = st_out["scale"]

                # Fit возвращает точный исходный transform и не стирает ручной масштаб.
                check(failures, "сводка/кнопка-fit-нажата",
                      click_action(page, "summary-sheet-dialog", "fit"))
                st_fit1 = get_state(page, "summary-sheet-dialog")
                assert_fit(failures, "сводка/fit-после-ручного", st_fit1)
                check(failures, "сводка/fit-точный-исходный-transform",
                      st_fit1.get("transform") == fit_transform0
                      and st_fit1.get("label") == fit_label0,
                      "открытие=%r/%r fit=%r/%r" % (
                          fit_label0, fit_transform0, st_fit1.get("label"), st_fit1.get("transform")))
                check(failures, "сводка/после-fit-кнопка-возврата-включена",
                      (st_fit1.get("restore") or {}).get("disabled") is False,
                      repr(st_fit1.get("restore")))

                check(failures, "сводка/кнопка-возврата-нажата",
                      click_action(page, "summary-sheet-dialog", "restore"))
                st_r1 = get_state(page, "summary-sheet-dialog")
                assert_scale_exact(failures, "сводка/возврат-после-fit", st_r1, manual_3)
                assert_position_limits(failures, "сводка/возврат-после-fit", st_r1)
                snap("summary-restored-393.png")

                # Повторный fit и возврат — тот же ручной масштаб.
                click_action(page, "summary-sheet-dialog", "fit")
                st_fit2 = get_state(page, "summary-sheet-dialog")
                assert_fit(failures, "сводка/fit-повторный", st_fit2)
                check(failures, "сводка/повторный-fit-тот-же-transform",
                      st_fit2.get("transform") == fit_transform0, repr(st_fit2.get("transform")))
                click_action(page, "summary-sheet-dialog", "restore")
                st_r2 = get_state(page, "summary-sheet-dialog")
                assert_scale_exact(failures, "сводка/возврат-повторный", st_r2, manual_3)

                # Клавиатура: Tab до кнопки возврата и Enter.
                click_action(page, "summary-sheet-dialog", "fit")
                page.wait_for_timeout(100)
                reached = False
                for _ in range(16):
                    page.keyboard.press("Tab")
                    page.wait_for_timeout(40)
                    act = page.evaluate(
                        "() => (document.activeElement && document.activeElement.dataset)"
                        " ? document.activeElement.dataset.action || null : null")
                    if act == "restore":
                        reached = True
                        break
                check(failures, "сводка/возврат-достижим-клавишей-Tab", reached)
                if reached:
                    page.keyboard.press("Enter")
                    page.wait_for_timeout(180)
                    st_kb = get_state(page, "summary-sheet-dialog")
                    assert_scale_exact(failures, "сводка/возврат-Enter", st_kb, manual_3)
                    # Повтор fit + Space.
                    click_action(page, "summary-sheet-dialog", "fit")
                    page.evaluate("""() => {
                      const b = document.querySelector('#summary-sheet-dialog button[data-action="restore"]');
                      if (b) b.focus();
                    }""")
                    page.keyboard.press("Space")
                    page.wait_for_timeout(180)
                    st_kb2 = get_state(page, "summary-sheet-dialog")
                    assert_scale_exact(failures, "сводка/возврат-пробел", st_kb2, manual_3)

                # --- 4. Колесо мыши ---
                click_action(page, "summary-sheet-dialog", "fit")
                stage_box = page.locator("#summary-sheet-dialog .sheet-stage").bounding_box()
                cx = stage_box["x"] + stage_box["width"] * 0.42
                cy = stage_box["y"] + stage_box["height"] * 0.55
                page.mouse.move(cx, cy)
                page.mouse.wheel(0, -240)
                page.wait_for_timeout(250)
                st_wheel = get_state(page, "summary-sheet-dialog")
                wheel_scale = st_wheel["scale"]
                check(failures, "сводка/колесо-изменило-масштаб",
                      wheel_scale > fit_scale0 + 1e-4,
                      "было=%.8f стало=%.8f" % (fit_scale0, wheel_scale))
                check(failures, "сводка/колесо-подпись",
                      st_wheel.get("label") == js_pct(wheel_scale),
                      "label=%r scale=%.8f" % (st_wheel.get("label"), wheel_scale))
                assert_position_limits(failures, "сводка/колесо", st_wheel)
                click_action(page, "summary-sheet-dialog", "fit")
                st_wf = get_state(page, "summary-sheet-dialog")
                assert_fit(failures, "сводка/fit-после-колеса", st_wf)
                click_action(page, "summary-sheet-dialog", "restore")
                st_wr = get_state(page, "summary-sheet-dialog")
                assert_scale_exact(failures, "сводка/возврат-колеса", st_wr, wheel_scale)

                # --- 5. Двойное нажатие (<300 мс) возвращает fit, сохранённый не теряется ---
                click_action(page, "summary-sheet-dialog", "fit")
                cdp = context.new_cdp_session(page)
                sb = page.locator("#summary-sheet-dialog .sheet-stage").bounding_box()
                tap_x = sb["x"] + sb["width"] / 2
                tap_y = sb["y"] + sb["height"] / 2
                # Сначала ручной масштаб, затем двойное касание.
                click_action(page, "summary-sheet-dialog", "in")
                st_before_dt = get_state(page, "summary-sheet-dialog")
                dt_scale = st_before_dt["scale"]
                touch_double_tap(page, cdp, tap_x, tap_y)
                st_dt = get_state(page, "summary-sheet-dialog")
                assert_fit(failures, "сводка/двойное-нажатие-fit", st_dt)
                check(failures, "сводка/двойное-нажатие-точный-fit",
                      st_dt.get("transform") == fit_transform0, repr(st_dt.get("transform")))
                click_action(page, "summary-sheet-dialog", "restore")
                st_dtr = get_state(page, "summary-sheet-dialog")
                assert_scale_exact(failures, "сводка/возврат-после-двойного-нажатия", st_dtr, dt_scale)

                # --- 6. Двухпальцевый жест (CDP touch) ---
                click_action(page, "summary-sheet-dialog", "fit")
                sb = page.locator("#summary-sheet-dialog .sheet-stage").bounding_box()
                pcx = sb["x"] + sb["width"] / 2
                pcy = sb["y"] + sb["height"] / 2
                before_pinch = get_state(page, "summary-sheet-dialog")["scale"]
                touch_pinch(page, cdp, pcx, pcy, 70, 130)
                st_pinch = get_state(page, "summary-sheet-dialog")
                pinch_scale = st_pinch["scale"]
                check(failures, "сводка/жест-двух-пальцев-изменил-масштаб",
                      pinch_scale > before_pinch + 1e-4 and pinch_scale <= 4 + 1e-6,
                      "было=%.8f стало=%.8f" % (before_pinch, pinch_scale))
                assert_position_limits(failures, "сводка/жест", st_pinch)
                click_action(page, "summary-sheet-dialog", "fit")
                assert_fit(failures, "сводка/fit-после-жеста",
                           get_state(page, "summary-sheet-dialog"))
                click_action(page, "summary-sheet-dialog", "restore")
                st_pr = get_state(page, "summary-sheet-dialog")
                assert_scale_exact(failures, "сводка/возврат-после-жеста", st_pr, pinch_scale)

                # --- 7. Перемещение листа: масштаб не меняется, fit/возврат работают ---
                drag_before = get_state(page, "summary-sheet-dialog")
                sb = page.locator("#summary-sheet-dialog .sheet-stage").bounding_box()
                dcx = sb["x"] + sb["width"] / 2
                dcy = sb["y"] + sb["height"] / 2
                page.mouse.move(dcx, dcy)
                page.mouse.down()
                page.mouse.move(dcx + 45, dcy + 35, steps=6)
                page.mouse.up()
                page.wait_for_timeout(180)
                drag_after = get_state(page, "summary-sheet-dialog")
                check(failures, "сводка/перемещение-не-меняет-масштаб",
                      abs(drag_after["scale"] - drag_before["scale"]) <= 1e-9
                      and drag_after.get("transform") != drag_before.get("transform"),
                      "масштаб %r→%r transform %r→%r" % (
                          drag_before.get("scale"), drag_after.get("scale"),
                          drag_before.get("transform"), drag_after.get("transform")))
                assert_position_limits(failures, "сводка/после-перемещения", drag_after)
                click_action(page, "summary-sheet-dialog", "fit")
                assert_fit(failures, "сводка/fit-после-перемещения",
                           get_state(page, "summary-sheet-dialog"))
                click_action(page, "summary-sheet-dialog", "restore")
                assert_scale_exact(failures, "сводка/возврат-после-перемещения",
                                   get_state(page, "summary-sheet-dialog"), drag_before["scale"])

                # --- 8. Крайние значения: 400% и минимум ---
                click_action(page, "summary-sheet-dialog", "fit")
                for _ in range(20):
                    st_tmp = get_state(page, "summary-sheet-dialog")
                    if st_tmp["scale"] >= 4 - 1e-6:
                        break
                    click_action(page, "summary-sheet-dialog", "in")
                st_max = get_state(page, "summary-sheet-dialog")
                check(failures, "сводка/предел-400",
                      abs(st_max["scale"] - 4) <= 1e-6 and st_max.get("label") == "400%",
                      "scale=%.8f label=%r" % (st_max.get("scale", 0), st_max.get("label")))
                assert_position_limits(failures, "сводка/предел-400", st_max)
                click_action(page, "summary-sheet-dialog", "fit")
                assert_fit(failures, "сводка/fit-после-400",
                           get_state(page, "summary-sheet-dialog"))
                click_action(page, "summary-sheet-dialog", "restore")
                assert_scale_exact(failures, "сводка/возврат-400",
                                   get_state(page, "summary-sheet-dialog"), 4.0, "400%")

                # Масштаб у нижней границы (многократный «−» упирается в fit).
                click_action(page, "summary-sheet-dialog", "fit")
                for _ in range(12):
                    click_action(page, "summary-sheet-dialog", "out")
                st_min = get_state(page, "summary-sheet-dialog")
                min_scale = st_min["scale"]
                assert_position_limits(failures, "сводка/минимум", st_min)
                click_action(page, "summary-sheet-dialog", "fit")
                assert_fit(failures, "сводка/fit-после-минимума",
                           get_state(page, "summary-sheet-dialog"))
                click_action(page, "summary-sheet-dialog", "restore")
                st_minr = get_state(page, "summary-sheet-dialog")
                assert_scale_exact(failures, "сводка/возврат-минимума", st_minr, min_scale)

                # --- 9. Снимок не зависит от последующих изменений живых данных ---
                click_action(page, "summary-sheet-dialog", "fit")
                snap_before = get_state(page, "summary-sheet-dialog")
                page.evaluate("""() => {
                  state.trucks[0].brand = 'ИЗМЕНЕНО ПОСЛЕ ОТКРЫТИЯ';
                  state.logs[0].timeStr = '23:59';
                  renderReport();
                }""")
                page.wait_for_timeout(300)
                snap_after = get_state(page, "summary-sheet-dialog")
                check(failures, "сводка/снимок-независим-от-новых-данных",
                      snap_after.get("open")
                      and snap_after.get("text") == snap_before.get("text")
                      and "ИЗМЕНЕНО ПОСЛЕ ОТКРЫТИЯ" not in snap_after.get("text", "")
                      and "23:59" not in snap_after.get("text", "")
                      and snap_after.get("transform") == snap_before.get("transform")
                      and abs(snap_after["scale"] - snap_before["scale"]) <= 1e-9,
                      "до=%r после=%r" % (snap_before.get("text", "")[:100],
                                          snap_after.get("text", "")[:100]))
                page.evaluate("""() => {
                  state.trucks[0].brand = 'Мерседес-Бенц Актрос';
                  state.logs[0].timeStr = '12:00';
                  renderReport();
                }""")
                page.wait_for_timeout(200)

                # --- 10. Позднее изменение размера листа без изменения окна ---
                click_action(page, "summary-sheet-dialog", "fit")
                click_action(page, "summary-sheet-dialog", "in")
                st_font_manual = get_state(page, "summary-sheet-dialog")
                font_manual = st_font_manual["scale"]
                click_action(page, "summary-sheet-dialog", "fit")
                st_font_fit = get_state(page, "summary-sheet-dialog")
                stage_before = dict(st_font_fit["stage"])
                page_before = {"w": st_font_fit["pageW"], "h": st_font_fit["pageH"]}
                start_style_watch(page, "summary-sheet-dialog")
                page.evaluate("""() => {
                  const dlg = document.getElementById('summary-sheet-dialog');
                  const pageEl = dlg.querySelector('.sheet-page');
                  const paper = pageEl.querySelector('.paper-report-container');
                  paper.style.boxSizing = 'content-box';
                  paper.style.width = (pageEl.offsetWidth + 320) + 'px';
                  paper.style.height = (pageEl.offsetHeight + 420) + 'px';
                }""")
                page.wait_for_timeout(500)
                st_font = get_state(page, "summary-sheet-dialog")
                measured["font_page_size"] = {
                    "stage_before": stage_before, "stage_after": st_font.get("stage"),
                    "page_before": page_before,
                    "page_after": {"w": st_font.get("pageW"), "h": st_font.get("pageH")},
                    "fit_before": st_font_fit.get("fitMin"), "fit_after": st_font.get("fitMin"),
                    "manual": font_manual, "scale_after": st_font.get("scale")}
                check(failures, "шрифт/лист-изменился-без-окна",
                      st_font.get("pageW", 0) > page_before["w"] + 100
                      and st_font.get("pageH", 0) > page_before["h"] + 100
                      and st_font["stage"]["w"] == stage_before["w"]
                      and st_font["stage"]["h"] == stage_before["h"]
                      and st_font["stage"]["t"] == stage_before["t"],
                      "page %r→%r stage %r→%r" % (
                          page_before, {"w": st_font.get("pageW"), "h": st_font.get("pageH")},
                          stage_before, st_font.get("stage")))
                assert_fit(failures, "шрифт/fit-по-новому-листу", st_font)
                check(failures, "шрифт/fit-пересчитан",
                      st_font.get("fitMin") is not None
                      and st_font["fitMin"] < st_font_fit["fitMin"] - 1e-4,
                      "было=%.8f стало=%.8f" % (
                          st_font_fit.get("fitMin") or 0, st_font.get("fitMin") or 0))
                font_mut = count_style_watch(page, reset=True)
                check(failures, "шрифт/событие-не-зациклилось",
                      font_mut <= 2,
                      "изменений стиля после ожидания=%r" % font_mut)
                click_action(page, "summary-sheet-dialog", "restore")
                st_font_r = get_state(page, "summary-sheet-dialog")
                assert_scale_exact(failures, "шрифт/сохранённый-масштаб-не-потерян",
                                   st_font_r, font_manual)
                # Возврат листа к исходному размеру при ручном масштабе: масштаб не меняется.
                page.evaluate("""() => {
                  const dlg = document.getElementById('summary-sheet-dialog');
                  const paper = dlg.querySelector('.sheet-page .paper-report-container');
                  paper.style.width = '';
                  paper.style.height = '';
                  paper.style.boxSizing = '';
                }""")
                page.wait_for_timeout(400)
                st_font_back = get_state(page, "summary-sheet-dialog")
                check(failures, "шрифт/обратное-изменение-при-ручном-не-сбивает-масштаб",
                      abs(st_font_back["scale"] - font_manual) <= 1e-6,
                      "scale=%.8f ожидалось=%.8f" % (
                          st_font_back.get("scale", 0), font_manual))
                click_action(page, "summary-sheet-dialog", "fit")
                st_font_fit2 = get_state(page, "summary-sheet-dialog")
                assert_fit(failures, "шрифт/fit-после-возврата-размера", st_font_fit2)
                click_action(page, "summary-sheet-dialog", "restore")
                assert_scale_exact(failures, "шрифт/возврат-после-восстановления-листа",
                                   get_state(page, "summary-sheet-dialog"), font_manual)
                # Границы min обновляются и при изменении самого листа в ручном
                # режиме: допустимый ручной масштаб не сбрасывается, а уменьшить
                # можно до нового min, а не до старого.
                click_action(page, "summary-sheet-dialog", "fit")
                click_action(page, "summary-sheet-dialog", "in")
                st_b1 = get_state(page, "summary-sheet-dialog")
                manual_b = st_b1["scale"]
                old_fit_b = st_b1["fitMin"]
                page.evaluate("""() => {
                  const dlg = document.getElementById('summary-sheet-dialog');
                  const pageEl = dlg.querySelector('.sheet-page');
                  const paper = pageEl.querySelector('.paper-report-container');
                  paper.style.boxSizing = 'content-box';
                  paper.style.width = (pageEl.offsetWidth + 320) + 'px';
                  paper.style.height = (pageEl.offsetHeight + 420) + 'px';
                }""")
                page.wait_for_timeout(500)
                st_b2 = get_state(page, "summary-sheet-dialog")
                new_fit_b = st_b2.get("fitMin")
                measured["font_page_size"]["manual_bounds"] = {
                    "manual": manual_b, "old_fit": old_fit_b,
                    "new_fit": new_fit_b, "scale_after_grow": st_b2.get("scale")}
                check(failures, "шрифт/ручной-в-допустимом-диапазоне-не-сброшен",
                      abs(st_b2["scale"] - manual_b) <= 1e-6,
                      "scale=%.8f ожидалось=%.8f" % (st_b2.get("scale", 0), manual_b))
                check(failures, "шрифт/min-уменьшился-при-росте-листа",
                      new_fit_b is not None and new_fit_b < old_fit_b - 1e-4,
                      "было=%.8f стало=%.8f" % (old_fit_b or 0, new_fit_b or 0))
                for _ in range(10):
                    cur = get_state(page, "summary-sheet-dialog")
                    if cur["scale"] <= new_fit_b + 1e-6:
                        break
                    click_action(page, "summary-sheet-dialog", "out")
                st_b3 = get_state(page, "summary-sheet-dialog")
                check(failures, "шрифт/уменьшение-до-нового-min-а-не-старого",
                      abs(st_b3["scale"] - new_fit_b) <= 1e-4
                      and st_b3["scale"] < old_fit_b - 1e-4,
                      "scale=%.8f new_fit=%.8f old_fit=%.8f" % (
                          st_b3.get("scale", 0), new_fit_b or 0, old_fit_b or 0))
                assert_position_limits(failures, "шрифт/уменьшение-до-нового-min", st_b3)
                page.evaluate("""() => {
                  const dlg = document.getElementById('summary-sheet-dialog');
                  const paper = dlg.querySelector('.sheet-page .paper-report-container');
                  paper.style.width = '';
                  paper.style.height = '';
                  paper.style.boxSizing = '';
                }""")
                page.wait_for_timeout(450)
                st_b4 = get_state(page, "summary-sheet-dialog")
                assert_fit(failures, "шрифт/после-сжатия-листа-ниже-нового-min-показан-fit", st_b4)
                click_action(page, "summary-sheet-dialog", "fit")

                # --- 11. resize окна: fit пересчитывается, ручной масштаб сохраняется ---
                click_action(page, "summary-sheet-dialog", "fit")
                click_action(page, "summary-sheet-dialog", "in")
                st_rs_manual = get_state(page, "summary-sheet-dialog")
                resize_manual = st_rs_manual["scale"]
                click_action(page, "summary-sheet-dialog", "fit")
                fit_small = get_state(page, "summary-sheet-dialog")
                page.set_viewport_size({"width": 430, "height": 900})
                page.wait_for_timeout(450)
                fit_wide = get_state(page, "summary-sheet-dialog")
                check(failures, "resize/fit-обновился-по-новому-окну",
                      abs(fit_wide["scale"] - fit_small["scale"]) > 1e-4
                      and fit_wide["stage"]["w"] != fit_small["stage"]["w"],
                      "было=%.8f стало=%.8f" % (fit_small["scale"], fit_wide["scale"]))
                assert_fit(failures, "resize/fit-после-увеличения", fit_wide)
                click_action(page, "summary-sheet-dialog", "restore")
                st_rs_r = get_state(page, "summary-sheet-dialog")
                assert_scale_exact(failures, "resize/возврат-ручного-после-увеличения",
                                   st_rs_r, resize_manual)
                # В ручном режиме resize не сбрасывает масштаб.
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(450)
                st_rs_m = get_state(page, "summary-sheet-dialog")
                check(failures, "resize/ручной-масштаб-сохранён",
                      abs(st_rs_m["scale"] - resize_manual) <= 1e-6,
                      "scale=%.8f ожидалось=%.8f" % (st_rs_m.get("scale", 0), resize_manual))
                assert_position_limits(failures, "resize/ручной", st_rs_m)
                click_action(page, "summary-sheet-dialog", "fit")
                st_rs_f = get_state(page, "summary-sheet-dialog")
                assert_fit(failures, "resize/fit-обратно-393", st_rs_f)
                check(failures, "resize/fit-обратно-точный-transform",
                      st_rs_f.get("transform") == fit_transform0, repr(st_rs_f.get("transform")))
                click_action(page, "summary-sheet-dialog", "restore")
                assert_scale_exact(failures, "resize/возврат-обратно-393",
                                   get_state(page, "summary-sheet-dialog"), resize_manual)

                # --- 12. Увеличение окна: прежний масштаб ниже нового минимума ---
                close_dialog(page, "summary-sheet-dialog")
                page.set_viewport_size({"width": 320, "height": 852})
                page.wait_for_timeout(300)
                open_summary_viewer(page)
                st_small = get_state(page, "summary-sheet-dialog")
                assert_fit(failures, "окно/320-fit", st_small)
                click_action(page, "summary-sheet-dialog", "in")
                st_small_manual = get_state(page, "summary-sheet-dialog")
                saved_small = st_small_manual["scale"]
                click_action(page, "summary-sheet-dialog", "fit")
                assert_fit(failures, "окно/320-fit-после-ручного",
                           get_state(page, "summary-sheet-dialog"))
                page.set_viewport_size({"width": 1024, "height": 1600})
                page.wait_for_timeout(550)
                st_big = get_state(page, "summary-sheet-dialog")
                big_fit = st_big.get("fitMin")
                measured["below_min"] = {
                    "saved_small": saved_small, "big_fit": big_fit,
                    "scale_after_resize": st_big.get("scale"),
                    "stage": st_big.get("stage")}
                check(failures, "окно/увеличение-минимум-выше-сохранённого",
                      big_fit is not None and big_fit > saved_small + 1e-4,
                      "saved=%.8f big_fit=%.8f" % (saved_small, big_fit or 0))
                assert_fit(failures, "окно/большое-fit", st_big)
                click_action(page, "summary-sheet-dialog", "restore")
                st_big_r = get_state(page, "summary-sheet-dialog")
                check(failures, "окно/ниже-минимума-показан-текущий-fit",
                      abs(st_big_r["scale"] - big_fit) <= 1e-4
                      and st_big_r["wholeVisible"] is True
                      and st_big_r["minMargin"] >= 7.5
                      and st_big_r.get("label") == js_pct(big_fit),
                      "scale=%.8f big_fit=%.8f label=%r" % (
                          st_big_r.get("scale", 0), big_fit or 0, st_big_r.get("label")))
                check(failures, "окно/ограничение-zoom-не-нарушено",
                      st_big_r["scale"] >= big_fit - 1e-5 and st_big_r["scale"] <= 4 + 1e-6,
                      "scale=%.8f big_fit=%.8f" % (st_big_r.get("scale", 0), big_fit or 0))
                # Сужаем окно обратно: сохранённое значение возвращается точно.
                page.set_viewport_size({"width": 320, "height": 852})
                page.wait_for_timeout(500)
                st_back = get_state(page, "summary-sheet-dialog")
                assert_fit(failures, "окно/обратное-сужение-fit", st_back)
                click_action(page, "summary-sheet-dialog", "restore")
                st_back_r = get_state(page, "summary-sheet-dialog")
                assert_scale_exact(failures, "окно/после-сужения-возврат-сохранённого",
                                   st_back_r, saved_small)
                close_dialog(page, "summary-sheet-dialog")
                # 12б. Из ручного режима 320 + → 1024×1600 без fit: новый min выше
                # ручного, показывается текущий fit, сохранённое не теряется и
                # возвращается после сужения окна.
                page.set_viewport_size({"width": 320, "height": 852})
                page.wait_for_timeout(300)
                open_summary_viewer(page)
                st_m0 = get_state(page, "summary-sheet-dialog")
                assert_fit(failures, "окно/ручной-320-fit", st_m0)
                click_action(page, "summary-sheet-dialog", "in")
                st_m1 = get_state(page, "summary-sheet-dialog")
                manual_320 = st_m1["scale"]
                assert_scale_exact(failures, "окно/ручной-320-плюс", st_m1,
                                   min(4.0, st_m0["scale"] * 1.3))
                page.set_viewport_size({"width": 1024, "height": 1600})
                page.wait_for_timeout(600)
                st_m2 = get_state(page, "summary-sheet-dialog")
                big_fit2 = st_m2.get("fitMin")
                measured["min_resize"] = {
                    "manual_320": manual_320, "big_fit": big_fit2,
                    "scale_after_manual_widen": st_m2.get("scale")}
                check(failures, "окно/ручной-после-увеличения-новый-min-выше",
                      big_fit2 is not None and big_fit2 > manual_320 + 1e-4,
                      "manual=%.8f big_fit=%.8f" % (manual_320, big_fit2 or 0))
                assert_fit(failures, "окно/ручной-после-увеличения-показан-fit", st_m2)
                page.set_viewport_size({"width": 320, "height": 852})
                page.wait_for_timeout(550)
                st_m3 = get_state(page, "summary-sheet-dialog")
                assert_fit(failures, "окно/ручной-после-сужения-fit", st_m3)
                click_action(page, "summary-sheet-dialog", "restore")
                st_m4 = get_state(page, "summary-sheet-dialog")
                assert_scale_exact(failures, "окно/ручной-после-сужения-возврат-сохранённого",
                                   st_m4, manual_320)
                # 12в. Наоборот: из ручного режима на широком окне сужаем до 320;
                # ручной масштаб в допустимом диапазоне не сбрасывается, а «−»
                # уменьшает до нового min, а не до старого широкого.
                close_dialog(page, "summary-sheet-dialog")
                page.set_viewport_size({"width": 1024, "height": 1600})
                page.wait_for_timeout(350)
                open_summary_viewer(page)
                st_w0 = get_state(page, "summary-sheet-dialog")
                assert_fit(failures, "окно/широкий-открытие", st_w0)
                click_action(page, "summary-sheet-dialog", "in")
                st_w1 = get_state(page, "summary-sheet-dialog")
                manual_wide = st_w1["scale"]
                wide_fit = st_w0["fitMin"]
                page.set_viewport_size({"width": 320, "height": 852})
                page.wait_for_timeout(600)
                st_w2 = get_state(page, "summary-sheet-dialog")
                narrow_fit = st_w2.get("fitMin")
                measured["min_resize"].update({
                    "manual_wide": manual_wide, "wide_fit": wide_fit,
                    "narrow_fit": narrow_fit, "scale_after_manual_narrow": st_w2.get("scale")})
                check(failures, "окно/сужение-ручной-не-сброшен",
                      abs(st_w2["scale"] - manual_wide) <= 1e-6,
                      "scale=%.8f ожидалось=%.8f" % (st_w2.get("scale", 0), manual_wide))
                check(failures, "окно/сужение-новый-min-ниже-широкого",
                      narrow_fit is not None and narrow_fit < wide_fit - 1e-4,
                      "wide=%.8f narrow=%.8f" % (wide_fit or 0, narrow_fit or 0))
                for _ in range(25):
                    cur = get_state(page, "summary-sheet-dialog")
                    if cur["scale"] <= narrow_fit + 1e-6:
                        break
                    click_action(page, "summary-sheet-dialog", "out")
                st_w3 = get_state(page, "summary-sheet-dialog")
                measured["min_resize"]["scale_after_out_to_min"] = st_w3.get("scale")
                check(failures, "окно/сужение-уменьшение-до-нового-min-а-не-старого",
                      abs(st_w3["scale"] - narrow_fit) <= 1e-4
                      and st_w3["scale"] < wide_fit - 1e-4,
                      "scale=%.8f narrow_fit=%.8f wide_fit=%.8f" % (
                          st_w3.get("scale", 0), narrow_fit or 0, wide_fit or 0))
                assert_position_limits(failures, "окно/сужение-min", st_w3)
                close_dialog(page, "summary-sheet-dialog")
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(300)

                # --- 12г. Настоящая поздняя загрузка местных шрифтов Caveat ---
                # Новый контекст (свой кеш) с придержанными сервером
                # working-test/vendor/caveat-0.ttf и caveat-1.ttf: шрифт реально
                # загружается поздно, лист меняет размер, stage остаётся тем же.
                def run_font_phase(phase):
                    font_state["defer"] = True
                    font_state["event"] = threading.Event()
                    font_state["requests"].clear()
                    fctx = browser.new_context(viewport={"width": 393, "height": 852},
                                               device_scale_factor=1, is_mobile=True,
                                               has_touch=True, service_workers="block",
                                               accept_downloads=True)
                    out = {}
                    try:
                        fctx.route("**/*", route_request)
                        fpage = fctx.new_page()
                        fpage.on("pageerror",
                                 lambda e: page_errors.append("font/%s: %s" % (phase, e)))
                        fpage.on("console",
                                 lambda m: console_errors.append("font/%s: %s" % (phase, m.text))
                                 if m.type == "error" else None)

                        def f_failed(req):
                            if not any(req.url == u for u in external_requests):
                                failed_local.append("font/%s: %s" % (phase, req.url))

                        def f_response(resp):
                            if resp.status >= 400:
                                parsed = urllib.parse.urlparse(resp.url)
                                if (parsed.hostname == "127.0.0.1"
                                        and parsed.port == server.server_port):
                                    failed_local.append(
                                        "font/%s: HTTP %d %s" % (phase, resp.status, resp.url))

                        fpage.on("requestfailed", f_failed)
                        fpage.on("response", f_response)
                        fpage.goto(page_url, wait_until="domcontentloaded")
                        fpage.wait_for_function(
                            "() => typeof window.renderReport === 'function'"
                            " && typeof window.openArchiveModal === 'function'"
                            " && window.__paperSheetViewerInstalled === true", timeout=15000)
                        fpage.wait_for_timeout(450)
                        fpage.evaluate(FIXTURE)
                        fpage.wait_for_timeout(250)
                        deadline = time.time() + 20
                        while (time.time() < deadline
                               and not all(p in font_state["requests"] for p in FONT_PATHS)):
                            time.sleep(0.05)
                        out["requests"] = list(font_state["requests"])
                        out["font_before"] = fpage.evaluate(FONT_INFO)
                        fpage.locator("#paperReportWrapper .paper-scroll-wrapper").click(
                            position={"x": 80, "y": 60})
                        fpage.wait_for_function(
                            "() => { const d = document.querySelector('#summary-sheet-dialog');"
                            " return !!(d && d.open); }", timeout=5000)
                        fpage.wait_for_timeout(280)
                        out["open"] = fpage.evaluate(VIEWER_INFO, "summary-sheet-dialog")
                        assert_fit(failures, "шрифт-настоящий/%s/открытие-до-шрифта" % phase,
                                   out["open"])
                        out["stage_before"] = dict(out["open"]["stage"])
                        out["page_before"] = {"w": out["open"]["pageW"],
                                              "h": out["open"]["pageH"]}
                        out["fit_before"] = out["open"]["fitMin"]
                        # Высокий допустимый ручной масштаб: после загрузки шрифта
                        # новый min не выше 1, поэтому ручной остаётся в диапазоне.
                        for _ in range(7):
                            click_action(fpage, "summary-sheet-dialog", "in")
                        out["manual"] = fpage.evaluate(VIEWER_INFO, "summary-sheet-dialog")["scale"]
                        if phase == "fit":
                            click_action(fpage, "summary-sheet-dialog", "fit")
                        start_style_watch(fpage, "summary-sheet-dialog")
                        font_state["event"].set()
                        fpage.wait_for_function(
                            "() => document.fonts.check('700 18px Caveat')"
                            " && document.fonts.check('400 18px Caveat')", timeout=30000)
                        fpage.wait_for_function(
                            "(old) => { const d = document.querySelector('#summary-sheet-dialog');"
                            " if (!d) return false; const p = d.querySelector('.sheet-page');"
                            " return p.offsetWidth !== old.w || p.offsetHeight !== old.h; }",
                            arg=out["page_before"], timeout=15000)
                        fpage.wait_for_timeout(650)
                        out["font_after"] = fpage.evaluate(FONT_INFO)
                        out["after"] = fpage.evaluate(VIEWER_INFO, "summary-sheet-dialog")
                        out["style_mut"] = count_style_watch(fpage, reset=True)
                        st = out["after"]
                        font_ok = (
                            out["font_before"].get("check700") is False
                            and out["font_after"].get("check700") is True
                            and out["font_after"].get("check400") is True
                            and any(f.get("family", "").strip("'\"") == "Caveat"
                                    and f.get("weight") == "700" and f.get("status") == "loaded"
                                    for f in out["font_after"].get("faces", []))
                            and any(f.get("family", "").strip("'\"") == "Caveat"
                                    and f.get("weight") == "400" and f.get("status") == "loaded"
                                    for f in out["font_after"].get("faces", []))
                            and abs(out["font_after"].get("wCaveat", 0)
                                    - out["font_before"].get("wCaveat", 0)) > 0.5)
                        check(failures, "шрифт-настоящий/%s/шрифт-реально-загружен" % phase,
                              font_ok,
                              "до=%r после=%r" % (
                                  {k: out["font_before"].get(k) for k in
                                   ("check700", "check400", "status", "wCaveat", "wMono", "faces")},
                                  {k: out["font_after"].get(k) for k in
                                   ("check700", "check400", "status", "wCaveat", "wMono", "faces")}))
                        check(failures, "шрифт-настоящий/%s/лист-изменился-stage-тот-же" % phase,
                              (st["pageW"] != out["page_before"]["w"]
                               or st["pageH"] != out["page_before"]["h"])
                              and st["stage"]["w"] == out["stage_before"]["w"]
                              and st["stage"]["h"] == out["stage_before"]["h"]
                              and st["stage"]["t"] == out["stage_before"]["t"],
                              "page %r→%r stage %r→%r" % (
                                  out["page_before"], {"w": st["pageW"], "h": st["pageH"]},
                                  out["stage_before"], st["stage"]))
                        check(failures, "шрифт-настоящий/%s/без-зацикливания" % phase,
                              out["style_mut"] <= 2, "изменений=%r" % out["style_mut"])
                        if phase == "fit":
                            assert_fit(failures, "шрифт-настоящий/fit/новый-fit", st)
                            check(failures, "шрифт-настоящий/fit/fit-пересчитан-по-листу",
                                  st["fitMin"] is not None
                                  and abs(st["fitMin"] - out["fit_before"]) > 1e-4
                                  and abs(st["scale"] - st["fitMin"]) <= 1e-4,
                                  "было=%.8f стало=%.8f scale=%.8f" % (
                                      out["fit_before"] or 0, st["fitMin"] or 0, st["scale"]))
                            click_action(fpage, "summary-sheet-dialog", "restore")
                            out["restored"] = fpage.evaluate(VIEWER_INFO, "summary-sheet-dialog")
                            assert_scale_exact(failures,
                                               "шрифт-настоящий/fit/ручной-не-потерян",
                                               out["restored"], out["manual"])
                        else:
                            check(failures,
                                  "шрифт-настоящий/ручной/в-допустимом-диапазоне-не-сброшен",
                                  abs(st["scale"] - out["manual"]) <= 1e-6,
                                  "scale=%.8f ожидалось=%.8f" % (st.get("scale", 0),
                                                                 out["manual"]))
                            assert_position_limits(failures, "шрифт-настоящий/ручной", st)
                            new_fit = st.get("fitMin")
                            check(failures, "шрифт-настоящий/ручной/min-изменился-по-листу",
                                  new_fit is not None
                                  and abs(new_fit - out["fit_before"]) > 1e-4,
                                  "было=%.8f стало=%.8f" % (
                                      out["fit_before"] or 0, new_fit or 0))
                            for _ in range(30):
                                cur = fpage.evaluate(VIEWER_INFO, "summary-sheet-dialog")
                                if cur["scale"] <= new_fit + 1e-6:
                                    break
                                click_action(fpage, "summary-sheet-dialog", "out")
                            out["at_min"] = fpage.evaluate(VIEWER_INFO, "summary-sheet-dialog")
                            check(failures,
                                  "шрифт-настоящий/ручной/уменьшение-до-нового-min",
                                  abs(out["at_min"]["scale"] - new_fit) <= 1e-4,
                                  "scale=%.8f new_fit=%.8f old_fit=%.8f" % (
                                      out["at_min"].get("scale", 0), new_fit or 0,
                                      out["fit_before"] or 0))
                            assert_position_limits(failures,
                                                   "шрифт-настоящий/ручной/min", out["at_min"])
                    finally:
                        font_state["event"].set()
                        fctx.close()
                    font_state["defer"] = False
                    return out

                fr_fit = run_font_phase("fit")
                fr_man = run_font_phase("manual")

                def fr_summary(o):
                    after = o.get("after", {})
                    fb = o.get("font_before") or {}
                    fa = o.get("font_after") or {}
                    return {
                        "requests": o.get("requests"),
                        "font_before": {k: fb.get(k) for k in
                                        ("check700", "check400", "status", "wCaveat", "wMono")},
                        "font_after": {k: fa.get(k) for k in
                                       ("check700", "check400", "status", "wCaveat", "wMono")},
                        "faces_after": [f for f in fa.get("faces", [])
                                        if "Caveat" in f.get("family", "")],
                        "stage_before": o.get("stage_before"),
                        "stage_after": after.get("stage"),
                        "page_before": o.get("page_before"),
                        "page_after": {"w": after.get("pageW"), "h": after.get("pageH")},
                        "fit_before": o.get("fit_before"), "fit_after": after.get("fitMin"),
                        "scale_after": after.get("scale"), "manual": o.get("manual"),
                        "restored": (o.get("restored") or {}).get("scale"),
                        "at_min": (o.get("at_min") or {}).get("scale"),
                        "style_mut": o.get("style_mut")}

                measured["font_real"] = {"fit": fr_summary(fr_fit),
                                         "manual": fr_summary(fr_man)}

                # --- 13. Выгрузка PNG сводки ПОСЛЕ действий просмотрщика ---
                exp_sum_after = export_summary("after-viewer")
                check(failures, "png/сводка-после-совпала-байт-в-байт",
                      exp_sum_before["sha256"] == exp_sum_after["sha256"]
                      and exp_sum_before["size"] == exp_sum_after["size"]
                      and exp_sum_before["dimensions"] == exp_sum_after["dimensions"],
                      "до=%r после=%r" % (
                          {k: exp_sum_before[k] for k in ("size", "sha256", "dimensions")},
                          {k: exp_sum_after[k] for k in ("size", "sha256", "dimensions")}))

                # --- 14. Архив: 30×20, выгрузка до/после, просмотрщик, прокрутка ---
                open_archive(page, "a1")
                arch_info0 = page.evaluate(ARCHIVE_INFO)
                check(failures, "архив/номера-машин-и-крайний-рейс-в-листе",
                      arch_info0.get("hasBrand") and arch_info0.get("hasPlate")
                      and arch_info0.get("hasPlate29") and arch_info0.get("hasTrip20"),
                      repr({k: arch_info0.get(k) for k in
                            ("hasBrand", "hasPlate", "hasPlate29", "hasTrip20", "title")}))
                arch_measure = page.evaluate(EXPORT_MEASURE, "#modalArchiveBody .paper-report-container")
                page.evaluate("""() => {
                  if (!window.__origSaveBlobFile) window.__origSaveBlobFile = window.__saveBlobFile;
                  window.__lastSave = null;
                  window.__saveBlobFile = async (blob, name) => {
                    const buf = await blob.arrayBuffer();
                    const digest = await crypto.subtle.digest('SHA-256', buf);
                    const dv = new DataView(buf);
                    const dims = buf.byteLength >= 24 && dv.getUint32(0) === 0x89504e47
                      ? [dv.getUint32(16), dv.getUint32(20)] : null;
                    window.__lastSave = {name, size: blob.size, type: blob.type,
                      sha256: [...new Uint8Array(digest)].map(x => x.toString(16).padStart(2, '0')).join(''),
                      dimensions: dims};
                    return {ok: true};
                  };
                }""")

                def export_archive(tag):
                    page.evaluate("() => { window.__lastSave = null; exportArchivePNG(); }")
                    page.wait_for_function("() => !!window.__lastSave", timeout=120000)
                    page.wait_for_timeout(120)
                    info = page.evaluate("() => window.__lastSave")
                    info = {"tag": tag, **info}
                    downloads_log.append({"kind": "archive", **info})
                    return info

                arch_before = export_archive("before-viewer")
                check(failures, "png/архив-до-выгружен",
                      arch_before.get("size", 0) > 1000 and arch_before.get("type") == "image/png"
                      and arch_before.get("dimensions") is not None,
                      repr(arch_before))
                if arch_measure and arch_before.get("dimensions"):
                    aw, ah = arch_before["dimensions"]
                    check(failures, "png/архив-не-обрезан-по-размеру",
                          aw >= arch_measure["expectW"] * 0.95
                          and ah >= arch_measure["expectH"] * 0.95,
                          "png=%rx%r ожидалось≈%rx%r" % (
                              aw, ah, arch_measure["expectW"], arch_measure["expectH"]))

                # Прокрутка того же листа сохраняется при повторном показе и материале.
                page.evaluate("""() => {
                  const w = document.querySelector('#modalArchiveBody .paper-scroll-wrapper');
                  if (w) w.scrollLeft = Math.min(220, Math.max(0, w.scrollWidth - w.clientWidth));
                }""")
                page.wait_for_timeout(150)
                scrolled = page.evaluate(ARCHIVE_INFO)
                page.evaluate("() => openArchiveModal('a1')")
                page.wait_for_timeout(300)
                same_reopen = page.evaluate(ARCHIVE_INFO)
                page.evaluate("() => window.__materialResolve()")
                page.wait_for_timeout(400)
                late_material = page.evaluate(ARCHIVE_INFO)
                check(failures, "архив/прокрутка-сохранена-при-повторе-и-материале",
                      scrolled.get("max", 0) > 0 and scrolled.get("left", 0) > 0
                      and abs(same_reopen.get("left", 0) - scrolled.get("left", 0)) <= 1
                      and abs(late_material.get("left", 0) - scrolled.get("left", 0)) <= 1
                      and late_material.get("material") is True,
                      "исходно=%r повтор=%r материал=%r left=%r/%r/%r" % (
                          scrolled.get("left"), same_reopen.get("left"),
                          late_material.get("material"), scrolled.get("left", 0),
                          same_reopen.get("left", 0), late_material.get("left", 0)))
                page.evaluate("""() => {
                  const w = document.querySelector('#modalArchiveBody .paper-scroll-wrapper');
                  if (w) w.scrollLeft = 0;
                }""")
                page.wait_for_timeout(120)

                # Просмотрщик архива: fit, ручной масштаб, fit, возврат.
                page.locator("#modalArchiveBody .paper-report-container").click(position={"x": 80, "y": 60})
                page.wait_for_function(
                    "() => { const d = document.querySelector('#archive-sheet-dialog');"
                    " return !!(d && d.open); }", timeout=5000)
                page.wait_for_timeout(280)
                ast0 = get_state(page, "archive-sheet-dialog")
                assert_fit(failures, "архив/открытие", ast0)
                assert_toolbar(failures, "архив/открытие", ast0)
                check(failures, "архив/нет-указателя-и-обёртки-в-просмотрщике",
                      ast0.get("hintsInViewer") == 0 and ast0.get("wrappersInViewer") == 0,
                      "hints=%r wrappers=%r" % (
                          ast0.get("hintsInViewer"), ast0.get("wrappersInViewer")))
                check(failures, "архив/снимок-содержит-машину-и-рейс",
                      ast0.get("hasBrand") and ast0.get("hasPlate") and ast0.get("hasTrip20"),
                      ast0.get("text", "")[:160])
                arch_fit_transform = ast0["transform"]
                snap("archive-open-393.png")
                check(failures, "архив/кнопка-плюс-нажата",
                      click_action(page, "archive-sheet-dialog", "in"))
                ast1 = get_state(page, "archive-sheet-dialog")
                arch_manual = ast1["scale"]
                assert_scale_exact(failures, "архив/плюс", ast1, min(4.0, ast0["scale"] * 1.3))
                check(failures, "архив/возврат-включён-после-ручного",
                      (ast1.get("restore") or {}).get("disabled") is False,
                      repr(ast1.get("restore")))
                check(failures, "архив/кнопка-fit-нажата",
                      click_action(page, "archive-sheet-dialog", "fit"))
                astf = get_state(page, "archive-sheet-dialog")
                assert_fit(failures, "архив/fit-после-ручного", astf)
                check(failures, "архив/fit-точный-исходный-transform",
                      astf.get("transform") == arch_fit_transform,
                      "открытие=%r fit=%r" % (arch_fit_transform, astf.get("transform")))
                check(failures, "архив/кнопка-возврата-нажата",
                      click_action(page, "archive-sheet-dialog", "restore"))
                astr = get_state(page, "archive-sheet-dialog")
                assert_scale_exact(failures, "архив/возврат-после-fit", astr, arch_manual)
                assert_position_limits(failures, "архив/возврат", astr)
                snap("archive-restored-393.png")
                # Крестик закрывает просмотрщик, архив остаётся открытым.
                check(failures, "архив/кнопка-крестик-нажата",
                      click_action(page, "archive-sheet-dialog", "close"))
                page.wait_for_function(
                    "() => !document.querySelector('#archive-sheet-dialog')", timeout=5000)
                page.wait_for_timeout(200)
                check(failures, "архив/крестик-закрыл-просмотрщик-архив-открыт",
                      page.evaluate("() => document.getElementById('archiveModal').classList.contains('open')")
                      and page.evaluate("() => document.body.style.overflow") == "",
                      "overflow=%r" % page.evaluate("() => document.body.style.overflow"))

                # Выгрузка архива после действий просмотрщика — тот же SHA.
                arch_after = export_archive("after-viewer")
                check(failures, "png/архив-после-совпал-байт-в-байт",
                      arch_before.get("sha256") == arch_after.get("sha256")
                      and arch_before.get("size") == arch_after.get("size")
                      and arch_before.get("dimensions") == arch_after.get("dimensions"),
                      "до=%r после=%r" % (
                          {k: arch_before.get(k) for k in ("size", "sha256", "dimensions")},
                          {k: arch_after.get(k) for k in ("size", "sha256", "dimensions")}))
                # Указатель №29 вне листа: скрытый указатель даёт тот же PNG.
                page.evaluate("""() => {
                  const w = document.querySelector('#modalArchiveBody .paper-scroll-wrapper');
                  const host = w && w.parentElement;
                  const hint = host && [...host.children].find(n => n.hasAttribute && n.hasAttribute('data-paper-more'));
                  if (hint) hint.style.display = 'none';
                }""")
                arch_hidden = export_archive("hint-hidden")
                page.evaluate("""() => {
                  const w = document.querySelector('#modalArchiveBody .paper-scroll-wrapper');
                  const host = w && w.parentElement;
                  const hint = host && [...host.children].find(n => n.hasAttribute && n.hasAttribute('data-paper-more'));
                  if (hint) hint.style.display = '';
                }""")
                check(failures, "png/архив-без-указателя-тот-же-sha",
                      arch_before.get("sha256") == arch_hidden.get("sha256")
                      and arch_before.get("size") == arch_hidden.get("size"),
                      "до=%r скрыт=%r" % (
                          {k: arch_before.get(k) for k in ("size", "sha256")},
                          {k: arch_hidden.get(k) for k in ("size", "sha256")}))

                # Закрытие архива при открытом просмотрщике закрывает и его; повтор открытия свежий.
                open_archive_viewer(page, "a1")
                reopen_st = get_state(page, "archive-sheet-dialog")
                check(failures, "архив/повторно-открыт-свежий-fit",
                      reopen_st.get("restore") is not None
                      and abs(reopen_st["scale"] - reopen_st["fitMin"]) <= 1e-4,
                      "scale=%.8f fit=%.8f restore=%r" % (
                          reopen_st.get("scale", 0), reopen_st.get("fitMin") or 0,
                          reopen_st.get("restore")))
                click_action(page, "archive-sheet-dialog", "in")
                arch_reopen_manual = get_state(page, "archive-sheet-dialog")["scale"]
                page.evaluate("() => closeArchiveModal()")
                page.wait_for_timeout(350)
                check(failures, "архив/закрытие-архива-закрыло-просмотрщик",
                      not page.evaluate("() => !!document.querySelector('#archive-sheet-dialog')")
                      and page.evaluate("() => document.body.style.overflow") == "",
                      "dialog=%r overflow=%r" % (
                          page.evaluate("() => !!document.querySelector('#archive-sheet-dialog')"),
                          page.evaluate("() => document.body.style.overflow")))
                open_archive_viewer(page, "a1")
                arch_fresh = get_state(page, "archive-sheet-dialog")
                check(failures, "архив/повторное-открытие-не-смешало-масштаб",
                      abs(arch_fresh["scale"] - arch_fresh["fitMin"]) <= 1e-4
                      and arch_fresh.get("restore") is not None,
                      "scale=%.8f fit=%.8f restore=%r (прежний ручной %.8f)" % (
                          arch_fresh.get("scale", 0), arch_fresh.get("fitMin") or 0,
                          arch_fresh.get("restore"), arch_reopen_manual))
                if arch_fresh.get("restore"):
                    click_action(page, "archive-sheet-dialog", "restore")
                    arch_fresh2 = get_state(page, "archive-sheet-dialog")
                    check(failures, "архив/повторное-открытие-возврат-без-ручного-оставляет-fit",
                          abs(arch_fresh2["scale"] - arch_fresh["scale"]) <= 1e-9
                          and arch_fresh2.get("transform") == arch_fresh.get("transform"),
                          "до=%r после=%r" % (arch_fresh.get("transform"), arch_fresh2.get("transform")))
                assert_fit(failures, "архив/повторное-открытие-fit", arch_fresh)
                close_dialog(page, "archive-sheet-dialog")
                page.evaluate("() => closeArchiveModal()")
                page.wait_for_timeout(200)

                # --- 15. Крайний малый лист: архив a2 (1×1) ---
                open_archive_viewer(page, "a2")
                a2_0 = get_state(page, "archive-sheet-dialog")
                assert_fit(failures, "архив/a2-открытие", a2_0)
                assert_toolbar(failures, "архив/a2-открытие", a2_0)
                click_action(page, "archive-sheet-dialog", "in")
                a2_1 = get_state(page, "archive-sheet-dialog")
                a2_manual = a2_1["scale"]
                assert_scale_exact(failures, "архив/a2-плюс", a2_1, min(4.0, a2_0["scale"] * 1.3))
                click_action(page, "archive-sheet-dialog", "fit")
                a2_f = get_state(page, "archive-sheet-dialog")
                assert_fit(failures, "архив/a2-fit", a2_f)
                check(failures, "архив/a2-fit-точный-transform",
                      a2_f.get("transform") == a2_0.get("transform"), repr(a2_f.get("transform")))
                click_action(page, "archive-sheet-dialog", "restore")
                a2_r = get_state(page, "archive-sheet-dialog")
                assert_scale_exact(failures, "архив/a2-возврат", a2_r, a2_manual)
                close_dialog(page, "archive-sheet-dialog")
                page.evaluate("() => closeArchiveModal()")
                page.wait_for_timeout(200)

                # --- 16. Разные листы не смешивают сохранённый масштаб ---
                open_summary_viewer(page)
                s_mix0 = get_state(page, "summary-sheet-dialog")
                assert_fit(failures, "смешивание/сводка-открытие", s_mix0)
                click_action(page, "summary-sheet-dialog", "in")
                s_mix_manual = get_state(page, "summary-sheet-dialog")["scale"]
                click_action(page, "summary-sheet-dialog", "fit")
                close_dialog(page, "summary-sheet-dialog")
                open_archive_viewer(page, "a1")
                a_mix0 = get_state(page, "archive-sheet-dialog")
                assert_fit(failures, "смешивание/архив-открытие", a_mix0)
                check(failures, "смешивание/архив-не-получил-масштаб-сводки",
                      a_mix0.get("restore") is not None
                      and abs(a_mix0["scale"] - s_mix_manual) > 1e-4,
                      "сводка=%r архив=%r restore=%r" % (
                          s_mix_manual, a_mix0.get("scale"), a_mix0.get("restore")))
                # Попытка возврата без ручного масштаба оставляет fit.
                page.evaluate("""() => {
                  const b = document.querySelector('#archive-sheet-dialog button[data-action="restore"]');
                  if (b) b.click();
                }""")
                page.wait_for_timeout(150)
                a_mix_noop = get_state(page, "archive-sheet-dialog")
                check(failures, "смешивание/возврат-без-ручного-оставляет-fit",
                      abs(a_mix_noop["scale"] - a_mix0["scale"]) <= 1e-9
                      and a_mix_noop.get("transform") == a_mix0.get("transform"),
                      "до=%r после=%r" % (a_mix0.get("transform"), a_mix_noop.get("transform")))
                click_action(page, "archive-sheet-dialog", "in")
                a_mix_manual = get_state(page, "archive-sheet-dialog")["scale"]
                click_action(page, "archive-sheet-dialog", "fit")
                click_action(page, "archive-sheet-dialog", "restore")
                assert_scale_exact(failures, "смешивание/архив-свой-масштаб",
                                   get_state(page, "archive-sheet-dialog"), a_mix_manual)
                close_dialog(page, "archive-sheet-dialog")
                page.evaluate("() => closeArchiveModal()")
                page.wait_for_timeout(200)

                # --- 17. Ширины: 320/360/393×852/430 и планшет 1024×768 ---
                widths = [(320, 852), (360, 852), (393, 852), (430, 852), (1024, 768)]
                measured["widths"] = {}
                for width, height in widths:
                    page.set_viewport_size({"width": width, "height": height})
                    page.wait_for_timeout(320)
                    open_summary_viewer(page)
                    ws = get_state(page, "summary-sheet-dialog")
                    tag = "%dx%d" % (width, height)
                    assert_fit(failures, "ширина/%s/открытие" % tag, ws)
                    assert_toolbar(failures, "ширина/%s/открытие" % tag, ws)
                    panel_fit = ws.get("panelHeight")
                    label_fit = ws.get("scaleRect", {}).get("w") if ws.get("scaleRect") else None
                    # Ручной масштаб и возврат на этой ширине.
                    check(failures, "ширина/%s/плюс-нажат" % tag,
                          click_action(page, "summary-sheet-dialog", "in"))
                    ws1 = get_state(page, "summary-sheet-dialog")
                    wm = ws1["scale"]
                    assert_scale_exact(failures, "ширина/%s/плюс" % tag, ws1,
                                       min(4.0, ws["scale"] * 1.3))
                    assert_toolbar(failures, "ширина/%s/после-ручного" % tag, ws1,
                                   restore_enabled=True)
                    check(failures, "ширина/%s/высота-панели-стабильна-после-ручного" % tag,
                          abs(ws1["panelHeight"] - panel_fit) <= 0.5,
                          "%r→%r" % (panel_fit, ws1.get("panelHeight")))
                    click_action(page, "summary-sheet-dialog", "fit")
                    wsf = get_state(page, "summary-sheet-dialog")
                    assert_fit(failures, "ширина/%s/fit" % tag, wsf)
                    check(failures, "ширина/%s/высота-панели-стабильна-после-fit" % tag,
                          abs(wsf["panelHeight"] - panel_fit) <= 0.5,
                          "%r→%r" % (panel_fit, wsf.get("panelHeight")))
                    click_action(page, "summary-sheet-dialog", "restore")
                    wsr = get_state(page, "summary-sheet-dialog")
                    assert_scale_exact(failures, "ширина/%s/возврат" % tag, wsr, wm)
                    # Подпись 9% → 100% → 400% не меняет ширину и высоту панели.
                    label_probe = page.evaluate("""() => {
                      const dlg = document.getElementById('summary-sheet-dialog');
                      const label = dlg.querySelector('.sheet-scale');
                      const tools = dlg.querySelector('.sheet-tools');
                      const orig = label.textContent;
                      const out = {};
                      for (const t of ['9%', '100%', '400%']) {
                        label.textContent = t;
                        const lr = label.getBoundingClientRect();
                        const tr = tools.getBoundingClientRect();
                        out[t] = {w: lr.width, h: lr.height, panelH: tr.height,
                          panelScroll: tools.scrollWidth, panelClient: tools.clientWidth};
                      }
                      label.textContent = orig;
                      return out;
                    }""")
                    widths_ok = (abs(label_probe["100%"]["w"] - label_probe["400%"]["w"]) <= 0.5
                                 and abs(label_probe["9%"]["panelH"] - label_probe["100%"]["panelH"]) <= 0.5
                                 and abs(label_probe["100%"]["panelH"] - label_probe["400%"]["panelH"]) <= 0.5
                                 and label_probe["400%"]["panelScroll"] <= label_probe["400%"]["panelClient"] + 1)
                    check(failures, "ширина/%s/подпись-9-100-400-не-ломает-панель" % tag,
                          widths_ok, repr(label_probe))
                    measured["widths"][tag] = {
                        "fit_scale": ws.get("scale"), "fit_label": ws.get("label"),
                        "fit_margin": ws.get("minMargin"), "panel_h": panel_fit,
                        "label_w_fit": label_fit, "manual": wm,
                        "restore_disabled": (wsr.get("restore") or {}).get("disabled"),
                        "label_probe": label_probe,
                        "title": ws.get("title"),
                        "buttons": {b["action"]: {
                            "text": b.get("text"),
                            "visible": bool((b.get("textVisible") or {}).get("noClip")
                                            and (b.get("textVisible") or {}).get("textInside")
                                            and (b.get("textVisible") or {}).get("textInView")),
                            "rect": b.get("rect")} for b in ws.get("buttons") or []},
                        "stage": ws.get("stage")}
                    snap("width-%s.png" % tag)
                    # На 320 и 393: 100% и 400% — та же высота панели, без зацикливания.
                    if width in (320, 393):
                        start_style_watch(page, "summary-sheet-dialog")
                        panel_heights = [wsf.get("panelHeight")]
                        for _ in range(24):
                            cur = get_state(page, "summary-sheet-dialog")
                            if cur["scale"] >= 4 - 1e-6:
                                break
                            click_action(page, "summary-sheet-dialog", "in")
                            nowst = get_state(page, "summary-sheet-dialog")
                            panel_heights.append(nowst.get("panelHeight"))
                        check(failures, "ширина/%s/высота-панели-при-100-и-400" % tag,
                              all(abs(h - panel_fit) <= 0.5 for h in panel_heights),
                              "панель=%r базово=%r" % (panel_heights, panel_fit))
                        maxst = get_state(page, "summary-sheet-dialog")
                        check(failures, "ширина/%s/400-высота-панели" % tag,
                              maxst.get("label") == "400%"
                              and abs(maxst["panelHeight"] - panel_fit) <= 0.5,
                              "label=%r panel=%r→%r" % (
                                  maxst.get("label"), panel_fit, maxst.get("panelHeight")))
                        count_style_watch(page, reset=True)
                        click_action(page, "summary-sheet-dialog", "fit")
                        page.wait_for_timeout(450)
                        width_mut = count_style_watch(page, reset=True)
                        check(failures, "ширина/%s/fit-без-зацикливания" % tag,
                              width_mut <= 2,
                              "изменений стиля после ожидания=%r" % width_mut)
                        assert_fit(failures, "ширина/%s/fit-после-400" % tag,
                                   get_state(page, "summary-sheet-dialog"))
                    close_dialog(page, "summary-sheet-dialog")
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(300)

                # Восстановить штатный __saveBlobFile после локальной имитации.
                page.evaluate("""() => {
                  if (window.__origSaveBlobFile) window.__saveBlobFile = window.__origSaveBlobFile;
                }""")

                # --- 18. Данные не изменились и итоговые счётчики ---
                data_after = page.evaluate("""() => ({
                  digest: JSON.stringify(state.logs.map(l=>[l.id,l.truckId,l.volume,l.timeStr,
                    l.destination&&l.destination.mode,l.material,l.isGAI]))
                    + '|' + JSON.stringify(state.trucks.map(t=>[t.id,t.brand,t.number,t.isGAI])),
                  trucks: state.trucks.length, logs: state.logs.length})""")
                check(failures, "данные/не-изменены",
                      data_after["digest"] == fixture["digest"] and data_after["trucks"] == 30
                      and data_after["logs"] == 600,
                      repr({k: v for k, v in data_after.items() if k != "digest"}))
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
