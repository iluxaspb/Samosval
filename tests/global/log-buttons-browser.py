#!/usr/bin/env python3
"""Аудит 106, пункт 30: доступные кнопки правки и удаления в журнале рейсов.

Проверяется настоящий Chromium (только headless=True, без DISPLAY; окна
запрещены решением владельца 14.12 22:26) на вымышленных локальных данных:
  * в журнале у каждой доступной записи две различимые кнопки «Изменить рейс»
    и «Удалить рейс» с type="button", доступными именами, видимым смыслом,
    размером не меньше 44×44 CSS px и промежутком не меньше 8 px;
  * касание (физический CDP touch), Tab/Shift+Tab, Enter и пробел выбирают
    ровно нужную запись, в том числе у близкой пары A/B одной машины;
  * подтверждение удаления №25 сохраняется, отмена оставляет записи на месте;
  * без права edit_logs кнопок нет; в объединённом журнале у offlinePending
    кнопок нет (`core/09-reports.js:92`), а в журнале только восстановленных
    смен кнопки есть (`:20`, условие только canEditR);
  * длинные марка (150 слитных символов), комментарий, время, объём и
    направление mode:'object' не обрезаются и не дают горизонтальной прокрутки
    страницы на 320/360/393/430 px;
  * плавающий круг чата и нижнее меню остаются видимыми; в конце обычной
    вертикальной прокрутки обе кнопки последней записи доступны касанию без
    наложения на чат и меню;
  * ошибок страницы/консоли/модулей 0, внешних запросов 0, сорванных локальных 0.

Режимы:
  * --source (по умолчанию) — собранная страница, но core.js (по modules.json),
    features/pretty-confirm.js, fix-log-delete.js, direction-ui.js,
    confirm-bridge.js, chat-bubble.js и styles/style-04.css подставлены из
    актуальных исходников на свои места в каскаде;
  * --built — собранная страница как есть (без подмен);
  * --from <каталог> — копия working-test/source для RED (как --source);
  * --headless — без окна (режим по умолчанию; явный headless=True).

Запуск:
  env -u DISPLAY CI=true GITHUB_ACTIONS=true python3 tests/global/log-buttons-browser.py --source --headless --shots <каталог>
Код возврата: 0 — все проверки прошли, 1 — есть провалы.
"""
import argparse
import hashlib
import http.server
import json
import os
import re
import sys
import tempfile
import threading
import urllib.parse
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "working-test"
SOURCE = APP / "source"
PAGE_PATH = "/index-working-test.html"
# Стили модуля style-04: база и файлы владельцев, порядок склейки как в
# modules.json (аудит 106, №43). Читает style_module_sources.
FEATURE_MODULES = (
    "features/pretty-confirm.js",
    "features/fix-log-delete.js",
    "features/direction-ui.js",
    "features/confirm-bridge.js",
    "features/chat-bubble.js",
)

# Фикстура: вымышленные локальные данные, не больше 30 машин × 20 рейсов.
FIXTURE = r"""(() => {
  hasPermission=()=>true; hasTabAccess=()=>true; permissionsLoaded=true;
  currentUserRole='admin'; currentUserStatus='active'; currentUid='debug_admin'; currentEmail='e@test';
  document.body.setAttribute('data-perms-ready','1');
  document.body.classList.remove('kb-open');
  document.querySelectorAll('nav').forEach(x=>x.style.display='flex');
  const overlay=document.getElementById('authOverlay'); if(overlay) overlay.style.display='none';
  document.querySelectorAll('.container').forEach(x=>x.style.display='block');
  document.querySelectorAll('.tab-content').forEach(x=>x.classList.remove('active'));
  const tab=document.getElementById('tab-report');
  if(tab){tab.classList.add('active');tab.style.display='block';
    document.querySelectorAll('.tab-content').forEach(x=>{if(x!==tab)x.style.display='none';});}
  window.__submitCalls=[];
  nasRuntimeClient={scope:'test_scope',uid:'debug_admin',
    submitReport(operation,options){window.__submitCalls.push({operation:JSON.parse(JSON.stringify(operation)),scope:options&&options.operationScope});return Promise.resolve({ok:true,result:{}});},
    readLine(){return Promise.resolve({});}};
  nasRefreshLine=async()=>{}; refreshNasGames=async()=>{}; refreshNasAuxiliary=async()=>{}; queueLineMaterialsSync=()=>{};
  const longBrand=('Длиннаямаркабезпробелов'.repeat(10)).slice(0,150);
  const longComment=('Очень длинный комментарий к рейсу без пробелов '.repeat(2)+'слово'.repeat(30)+' конец').slice(0,220);
  const longLabel=('Объект назначения с очень длинным названием '.repeat(2)+'безпробелов'.repeat(12)).slice(0,170);
  window.__longBrand=longBrand; window.__longComment=longComment; window.__longLabel=longLabel;
  const ts=(h,m,s)=>new Date(2026,11,13,h,m,s).getTime();
  state.shift={id:'s',objectId:'o',objectName:'Объект',startDate:'13.12.2026'};
  state.objects=[{id:'o',name:'Объект'}];
  state.users=[]; state.truckStatus={};
  state.trucks=[
    {id:'t1',brand:'Мерседес',number:'а101вс777',defaultVol:10,isGAI:false},
    {id:'t2',brand:longBrand,number:'б202вс777',defaultVol:20,isGAI:false},
    {id:'t3',brand:'КамАЗ',number:'в303вс777',defaultVol:12,isGAI:false}
  ];
  state.truckStatus={
    t1:{onLine:true,shiftId:'s',cycleRevision:1,ttnRevision:0},
    t2:{onLine:true,shiftId:'s',cycleRevision:1,ttnRevision:0},
    t3:{onLine:false,shiftId:'rs1',cycleRevision:1,ttnRevision:0}
  };
  const baseLog=(id,truckId,truckName,volume,h,m,s,timeStr,author,email,extra)=>Object.assign({
    id,truckId,truckName,volume,timestamp:ts(h,m,s),shiftId:'s',timeStr,
    createdBy:author,createdByEmail:email,comment:'',destination:{mode:'default'},material:'',isGAI:false
  },extra||{});
  const activeLogs=[
    baseLog('log_b','t1','Мерседес а101вс777',10,10,0,47,'10:00','Оператор Два','two@example.test',{comment:'вторая запись'}),
    baseLog('log_a','t1','Мерседес а101вс777',10,10,0,12,'10:00','Оператор Один','one@example.test',{comment:'первая запись'}),
    baseLog('log_comment','t1','Мерседес а101вс777',11,9,30,0,'09:30','Оператор Один','one@example.test',{comment:longComment}),
    baseLog('log_direction','t1','Мерседес а101вс777',10,9,0,0,'09:00','Оператор Один','one@example.test',{destination:{mode:'object',label:longLabel}}),
    baseLog('log_long_brand','t2',longBrand+' б202вс777',20,8,30,0,'08:30','Оператор Два','two@example.test',{destination:{mode:'local'}}),
    baseLog('log_pending','t1','Мерседес а101вс777',10,8,0,0,'08:00','Оператор Один','one@example.test',{offlinePending:true})
  ];
  const restoredShift={id:'rs1',objectId:'o',objectName:'Склад',startDate:'12.12.2026'};
  const restoredBase=(id,volume,h,m,s,timeStr,author,email,extra)=>Object.assign({
    id,truckId:'t3',truckName:'КамАЗ в303вс777',volume,timestamp:ts(h,m,s),shiftId:'rs1',
    timeStr,createdBy:author,createdByEmail:email,comment:'',destination:{mode:'default'},material:'',isGAI:false
  },extra||{});
  const restoredLogs=[
    restoredBase('rlog_pending',12,8,0,0,'08:00','Оператор Три','three@example.test',{offlinePending:true}),
    restoredBase('rlog_a',12,9,0,12,'09:00','Оператор Три','three@example.test',{comment:'восстановленная первая',destination:{mode:'local'}}),
    restoredBase('rlog_b',12,9,0,47,'09:00','Оператор Четыре','four@example.test',{comment:'восстановленная вторая'})
  ];
  state.restoredShifts=[{shift:restoredShift,logs:restoredLogs}];
  offlineRemoteStatuses={t1:{onLine:true,shiftId:'s',cycleRevision:1,ttnRevision:0},
    t2:{onLine:true,shiftId:'s',cycleRevision:1,ttnRevision:0},
    t3:{onLine:false,shiftId:'rs1',cycleRevision:1,ttnRevision:0}};
  offlineRemoteLogs=[...activeLogs,...restoredLogs];
  offlineProjectState();
  let maxPerTruck=0;
  state.trucks.forEach(t=>{const n=activeLogs.filter(l=>l.truckId===t.id).length; if(n>maxPerTruck) maxPerTruck=n;});
  return {trucks:state.trucks.length, activeLogs:activeLogs.length, restoredLogs:restoredLogs.length,
    totalLogs:state.logs.length, maxPerTruck,
    pendingIds:state.logs.filter(l=>l.offlinePending).map(l=>l.id),
    restoredIdsInState:state.logs.filter(l=>l.shiftId==='rs1').map(l=>l.id),
    restoredDupes:['rlog_a','rlog_b','rlog_pending'].map(id=>state.logs.filter(l=>l.id===id).length),
    restoredShiftIds:restoredLogs.map(l=>l.id), activeIds:getLogs().map(l=>l.id),
    longBrand, longComment, longLabel};
})()"""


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
          % (rules_mode, rules_page.verify(html, "log-buttons")))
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


def check(failures, name, ok, message=""):
    if not ok:
        failures.append(name + (": " + message if message else ""))


def cdp_touch(cdp, kind, points):
    cdp.send("Input.dispatchTouchEvent", {"type": kind, "touchPoints": points})


def touch_point(x, y, ident=1):
    return {"x": x, "y": y, "id": ident, "radiusX": 4, "radiusY": 4, "force": 1}


def touch_tap(page, cdp, x, y, settle_ms=350):
    cdp_touch(cdp, "touchStart", [touch_point(x, y)])
    page.wait_for_timeout(40)
    cdp_touch(cdp, "touchEnd", [])
    page.wait_for_timeout(settle_ms)

BUTTON_INFO = r"""(payload) => {
  const logId = payload.id, action = payload.action;
  const fn = action === 'edit' ? 'openEditLog' : 'deleteLog';
  const cls = action === 'edit' ? 'btn-edit' : 'btn-del';
  const host = document.getElementById('logsContainer');
  if (!host) return {missing: true, reason: 'no-host'};
  const all = [...host.querySelectorAll('.' + cls)];
  const btn = all.find(b => b.getAttribute('onclick') === fn + "('" + logId + "')");
  if (!btn) return {missing: true, reason: 'no-button', count: all.length};
  const row = btn.closest('.log-item');
  const r = btn.getBoundingClientRect();
  const cs = getComputedStyle(btn);
  const rowR = row ? row.getBoundingClientRect() : null;
  const hit = (x, y) => {
    const el = document.elementFromPoint(x, y);
    return !!el && (el === btn || btn.contains(el));
  };
  const pts = [
    [r.left + r.width / 2, r.top + r.height / 2],
    [r.left + 3, r.top + 3], [r.right - 3, r.top + 3],
    [r.left + 3, r.bottom - 3], [r.right - 3, r.bottom - 3]
  ];
  return {
    missing: false, tag: btn.tagName, type: btn.getAttribute('type'),
    text: (btn.innerText || '').trim(), ariaLabel: btn.getAttribute('aria-label'),
    title: btn.getAttribute('title'), onclick: btn.getAttribute('onclick'),
    rect: {left: r.left, top: r.top, right: r.right, bottom: r.bottom,
           width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2},
    rowRect: rowR ? {left: rowR.left, top: rowR.top, right: rowR.right, bottom: rowR.bottom,
                     width: rowR.width, height: rowR.height} : null,
    rowIndex: row ? [...host.querySelectorAll('.log-item')].indexOf(row) : -1,
    color: cs.color, borderColor: cs.borderTopColor, backgroundColor: cs.backgroundColor,
    display: cs.display, visibility: cs.visibility,
    inViewport: r.left >= -0.5 && r.right <= innerWidth + 0.5 && r.top >= -0.5 && r.bottom <= innerHeight + 0.5,
    inRow: !!rowR && r.left >= rowR.left - 0.5 && r.right <= rowR.right + 0.5 && r.top >= rowR.top - 0.5 && r.bottom <= rowR.bottom + 0.5,
    hits: pts.map(p => hit(p[0], p[1])), hitCenter: hit(r.left + r.width / 2, r.top + r.height / 2)
  };
}"""

ROW_INFO = r"""(id) => {
  const host = document.getElementById('logsContainer');
  if (!host) return {missing: true};
  const rows = [...host.querySelectorAll('.log-item')];
  let row = rows.find(r => [...r.querySelectorAll('button')].some(b => {
    const oc = b.getAttribute('onclick') || '';
    return oc === "openEditLog('" + id + "')" || oc === "deleteLog('" + id + "')";
  }));
  if (!row) {
    // У ожидающей офлайн-записи кнопок нет — ищем строку по порядку журнала.
    const order = [...getLogs().map(l => l.id),
      ...((state.restoredShifts || []).flatMap(r => (r.logs || []).map(l => l.id)))];
    const idx = order.indexOf(id);
    if (idx >= 0 && rows[idx]) row = rows[idx];
  }
  if (!row) return {missing: true, rows: rows.length, texts: rows.map(r => (r.innerText || '').slice(0, 120))};
  const r = row.getBoundingClientRect();
  const btn = [...row.querySelectorAll('button')].map(b => ({
    cls: b.className, onclick: b.getAttribute('onclick'), type: b.getAttribute('type'),
    ariaLabel: b.getAttribute('aria-label'), text: (b.innerText || '').trim()}));
  return {missing: false, index: rows.indexOf(row), text: row.innerText, buttons: btn,
    rect: {left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height},
    rowOverflowX: row.scrollWidth > row.clientWidth + 1};
}"""

LAYOUT_INFO = r"""() => {
  const host = document.getElementById('logsContainer');
  const box = el => { const r = el.getBoundingClientRect();
    return {left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height}; };
  const items = host ? [...host.querySelectorAll('.log-item')].map((item, idx) => {
    const ir = box(item);
    const textBlocks = [...item.querySelectorAll('.log-info,.log-meta,.log-comment,.log-direction')].map(el => {
      const r = box(el); const cs = getComputedStyle(el);
      return {cls: String(el.className || ''), text: el.textContent || '', rect: r,
        scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
        scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
        overflowX: el.scrollWidth > el.clientWidth + 1,
        overflowY: el.scrollHeight > el.clientHeight + 1,
        overflowWrap: cs.overflowWrap, wordBreak: cs.wordBreak,
        inItem: r.left >= ir.left - 1 && r.right <= ir.right + 1};
    });
    const buttons = [...item.querySelectorAll('button')].map(b => {
      const r = box(b); const cs = getComputedStyle(b);
      return {cls: String(b.className || ''), onclick: b.getAttribute('onclick'), rect: r,
        ariaLabel: b.getAttribute('aria-label'), type: b.getAttribute('type'),
        display: cs.display, visibility: cs.visibility,
        inItem: r.left >= ir.left - 0.5 && r.right <= ir.right + 0.5 && r.top >= ir.top - 0.5 && r.bottom <= ir.bottom + 0.5,
        inViewportX: r.left >= -0.5 && r.right <= innerWidth + 0.5};
    });
    return {idx, rect: ir, text: item.innerText || '', textBlocks, buttons,
      itemOverflowX: item.scrollWidth > item.clientWidth + 1};
  }) : [];
  return {w: innerWidth, h: innerHeight,
    docScrollWidth: document.documentElement.scrollWidth,
    docClientWidth: document.documentElement.clientWidth,
    bodyScrollWidth: document.body.scrollWidth,
    hostExists: !!host,
    hostDisplay: host ? getComputedStyle(host).display : null,
    hostVisibility: host ? getComputedStyle(host).visibility : null,
    hostRects: host ? host.getClientRects().length : 0,
    hostRect: host ? box(host) : null,
    items, longBrand: window.__longBrand, longLabel: window.__longLabel, longComment: window.__longComment};
}"""

BUBBLE_NAV_INFO = r"""() => {
  const box = el => { const r = el.getBoundingClientRect();
    return {left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height}; };
  const b = document.getElementById('chatBubble');
  const nav = document.getElementById('bottomNav');
  const bcs = b ? getComputedStyle(b) : null;
  const ncs = nav ? getComputedStyle(nav) : null;
  const br = b ? box(b) : null;
  const nr = nav ? box(nav) : null;
  const hit = (el, x, y) => { const e = document.elementFromPoint(x, y); return !!e && !!el && (e === el || el.contains(e)); };
  return {w: innerWidth, h: innerHeight,
    bubble: b ? {exists: true, display: bcs.display, visibility: bcs.visibility, zIndex: bcs.zIndex,
      ariaLabel: b.getAttribute('aria-label'), rect: br,
      hitCenter: hit(b, br.left + br.width / 2, br.top + br.height / 2)} : {exists: false},
    nav: nav ? {exists: true, display: ncs.display, visibility: ncs.visibility, zIndex: ncs.zIndex,
      rect: nr, hitCenter: hit(nav, nr.left + nr.width / 2, nr.top + nr.height / 2)} : {exists: false}};
}"""

THEME_APPLY = r"""(themeId) => {
  const old = document.getElementById('p30-theme-probe');
  if (old) old.remove();
  const read = () => {
    const cs = getComputedStyle(document.documentElement);
    return {bg: cs.getPropertyValue('--bg').trim(), card: cs.getPropertyValue('--card').trim(),
      text: cs.getPropertyValue('--text').trim(), muted: cs.getPropertyValue('--muted').trim(),
      primary: cs.getPropertyValue('--primary').trim(), border: cs.getPropertyValue('--border').trim()};
  };
  const themes = (window.RoadShop && window.RoadShop.themes) || [];
  if (themeId === 'default') {
    return {theme: 'default', applied: true, got: read(), themes: themes.map(t => t.id)};
  }
  const t = themes.find(x => x.id === themeId);
  if (!t) return {theme: themeId, missing: true, themes: themes.map(x => x.id)};
  const st = document.createElement('style');
  st.id = 'p30-theme-probe';
  // Те же переменные, что ставит themeCSS() из features/road-shop-v1.js.
  st.textContent = ':root{--bg:' + t.bg + ';--card:' + t.card + ';--text:' + t.text +
    ';--muted:' + t.muted + ';--primary:' + t.primary + ';--border:' + t.border + '}';
  document.head.append(st);
  return {theme: themeId, applied: true, themes: themes.map(x => x.id),
    expected: {bg: t.bg, card: t.card, text: t.text, muted: t.muted, primary: t.primary, border: t.border},
    got: read()};
}"""

CONTRAST_INFO = r"""(payload) => {
  const logId = payload.id;
  const host = document.getElementById('logsContainer');
  const row = host ? [...host.querySelectorAll('.log-item')].find(r => [...r.querySelectorAll('button')].some(b => {
    const oc = b.getAttribute('onclick') || '';
    return oc === "openEditLog('" + logId + "')" || oc === "deleteLog('" + logId + "')";
  })) : null;
  if (!row) return {missing: true};
  const rowCs = getComputedStyle(row);
  const rootCs = getComputedStyle(document.documentElement);
  const out = {missing: false, cardBg: rowCs.backgroundColor,
    cardVar: rootCs.getPropertyValue('--card').trim(),
    textVar: rootCs.getPropertyValue('--text').trim(),
    probe: !!document.getElementById('p30-theme-probe'), buttons: {}};
  for (const kind of ['edit', 'del']) {
    const cls = kind === 'edit' ? 'btn-edit' : 'btn-del';
    const btn = [...row.querySelectorAll('.' + cls)].find(b =>
      (b.getAttribute('onclick') || '').startsWith(kind === 'edit' ? 'openEditLog' : 'deleteLog'));
    if (!btn) { out.buttons[kind] = {missing: true}; continue; }
    const cs = getComputedStyle(btn);
    out.buttons[kind] = {text: (btn.innerText || '').trim(), ariaLabel: btn.getAttribute('aria-label'),
      color: cs.color, backgroundColor: cs.backgroundColor, borderColor: cs.borderTopColor};
  }
  return out;
}"""

CSS_INFO = r"""() => {
  const has = sel => {
    const walk = rules => {
      for (const rule of rules) {
        if (rule.selectorText && rule.selectorText.includes(sel)) return true;
        if (rule.cssRules && walk(rule.cssRules)) return true;
      }
      return false;
    };
    for (const sheet of document.styleSheets) {
      try { if (walk(sheet.cssRules)) return true; } catch (_) {}
    }
    return false;
  };
  return {logActions: has('.log-actions'), logsContainerRule: has('#logsContainer'),
    bubble: has('#chatBubble'), fixDelete: window.__fixLogDeleteV1 === true,
    deleteHasNas: String(window.deleteLog).includes('nasReportAction'),
    deleteHasOld: String(window.deleteLog).includes('refs.logs.doc(id).delete'),
    editWrapped: !!(window.openEditLog && window.openEditLog.__directionWrapped)};
}"""

EDIT_FIELDS = r"""() => {
  const m = document.getElementById('editLogModal');
  const label = document.getElementById('editLogDestinationLabel');
  return {open: !!(m && m.classList.contains('open')),
    truck: (document.getElementById('editLogTruckInfo') || {}).innerText || '',
    volume: (document.getElementById('editLogVolume') || {}).value || '',
    time: (document.getElementById('editLogTime') || {}).value || '',
    comment: (document.getElementById('editLogComment') || {}).value || '',
    destLabel: label ? label.value : null};
}"""

DIALOG_INFO = r"""() => {
  const msg = document.querySelector('.pcm-message');
  return {overlay: !!document.querySelector('.pcm-overlay'),
    title: (document.querySelector('.pcm-title') || {}).textContent || '',
    message: msg ? msg.innerText : '',
    cancelLabel: (document.querySelector('.pcm-btn-cancel') || {}).textContent || '',
    confirmLabel: (document.querySelector('.pcm-btn-confirm') || {}).textContent || ''};
}"""


def button_info(page, log_id, action):
    return page.evaluate(BUTTON_INFO, {"id": log_id, "action": action})


def scroll_to_row(page, log_id, wait=220):
    page.evaluate("""(id) => {
      const host = document.getElementById('logsContainer');
      const rows = host ? [...host.querySelectorAll('.log-item')] : [];
      const row = rows.find(r => [...r.querySelectorAll('button')].some(b => {
        const oc = b.getAttribute('onclick') || '';
        return oc === "openEditLog('" + id + "')" || oc === "deleteLog('" + id + "')";
      }));
      if (!row) throw new Error('нет строки журнала для ' + id);
      row.scrollIntoView({block: 'center', behavior: 'instant'});
    }""", log_id)
    page.wait_for_timeout(wait)


def wait_modal(page, title="Подтверждение"):
    page.wait_for_selector('.pcm-overlay', state='attached', timeout=5000)
    if title:
        page.wait_for_function(
            "(expected) => { const t = document.querySelector('.pcm-title'); return !!t && t.textContent === expected; }",
            arg=title, timeout=5000)
    page.wait_for_function(
        "() => { const o = document.querySelector('.pcm-overlay');"
        " return !!o && o.classList.contains('pcm-ready'); }", timeout=8000)


def click_modal(page, selector):
    page.evaluate("""(sel) => {
      const button = document.querySelector(sel);
      window.__closingOverlay = button.closest('.pcm-overlay');
      button.click();
    }""", selector)
    page.wait_for_function(
        "() => !window.__closingOverlay || !document.body.contains(window.__closingOverlay)",
        timeout=5000)
    page.evaluate("() => { window.__closingOverlay = null; }")


def touch_open_edit(page, cdp, info):
    if not info or info.get("missing"):
        return {"open": False, "missing": True}
    touch_tap(page, cdp, info["rect"]["cx"], info["rect"]["cy"])
    page.wait_for_timeout(120)
    return page.evaluate(EDIT_FIELDS)


def touch_open_delete(page, cdp, info):
    if not info or info.get("missing"):
        return None
    touch_tap(page, cdp, info["rect"]["cx"], info["rect"]["cy"])
    try:
        page.wait_for_selector(".pcm-overlay", state="attached", timeout=1200)
        wait_modal(page, "Подтверждение")
    except Exception:
        return None
    return page.evaluate(DIALOG_INFO)


def gap_between(a, b):
    ra, rb = a["rect"], b["rect"]
    # Промежуток по той оси, по которой кнопки разнесены (обычно по горизонтали).
    h_overlap = min(ra["right"], rb["right"]) - max(ra["left"], rb["left"])
    v_overlap = min(ra["bottom"], rb["bottom"]) - max(ra["top"], rb["top"])
    if h_overlap > 0 and v_overlap <= 0:
        return max(rb["top"] - ra["bottom"], ra["top"] - rb["bottom"])
    if v_overlap > 0 and h_overlap <= 0:
        return max(rb["left"] - ra["right"], ra["left"] - rb["right"])
    if h_overlap > 0 and v_overlap > 0:
        return -min(h_overlap, v_overlap)
    # Разнесены по обеим осям — минимальный зазор.
    return max(max(rb["left"] - ra["right"], ra["left"] - rb["right"]),
               max(rb["top"] - ra["bottom"], ra["top"] - rb["bottom"]))


def check_pair(failures, label, edit, delete, require_hit=True):
    for kind, info in (("изменить", edit), ("удалить", delete)):
        tag = label + "/" + kind
        if not info or info.get("missing"):
            check(failures, tag + "/кнопка-есть", False, repr(info))
            continue
        check(failures, tag + "/тег-button", info["tag"] == "BUTTON", repr(info["tag"]))
        check(failures, tag + "/type-button", info["type"] == "button", repr(info["type"]))
        expected_word = "Изменить" if kind == "изменить" else "Удалить"
        check(failures, tag + "/видимый-смысл-слово", info["text"] == expected_word,
              "text=%r expected=%r" % (info["text"], expected_word))
        check(failures, tag + "/в-строке", info["inRow"] is True, repr(info["rowRect"]))
        check(failures, tag + "/в-окне", info["inViewport"] is True,
              "rect=%r" % (info["rect"],))
        check(failures, tag + "/размер-44", info["rect"]["width"] >= 44 - 0.5 and info["rect"]["height"] >= 44 - 0.5,
              "%.1f×%.1f" % (info["rect"]["width"], info["rect"]["height"]))
        if require_hit:
            check(failures, tag + "/hit-тест-центр-и-края", all(info["hits"]),
                  "hits=%r rect=%r" % (info["hits"], info["rect"]))
    if edit and delete and not edit.get("missing") and not delete.get("missing"):
        check(failures, label + "/доступное-имя-изменить", edit["ariaLabel"] == "Изменить рейс",
              repr(edit["ariaLabel"]))
        check(failures, label + "/доступное-имя-удалить", delete["ariaLabel"] == "Удалить рейс",
              repr(delete["ariaLabel"]))
        check(failures, label + "/имена-различимы",
              edit["ariaLabel"] != delete["ariaLabel"] and edit["text"] != delete["text"],
              "%r vs %r" % (edit["ariaLabel"], delete["ariaLabel"]))
        check(failures, label + "/визуально-различимы",
              (edit["color"] != delete["color"] or edit["borderColor"] != delete["borderColor"]),
              "color=%r/%r border=%r/%r" % (edit["color"], delete["color"],
                                            edit["borderColor"], delete["borderColor"]))
        check(failures, label + "/промежуток-8", gap_between(edit, delete) >= 8 - 0.5,
              "gap=%.2f edit=%r delete=%r" % (gap_between(edit, delete), edit["rect"], delete["rect"]))
        # Кнопки не пересекаются между собой.
        ra, rb = edit["rect"], delete["rect"]
        ov_x = min(ra["right"], rb["right"]) - max(ra["left"], rb["left"])
        ov_y = min(ra["bottom"], rb["bottom"]) - max(ra["top"], rb["top"])
        check(failures, label + "/кнопки-не-перекрываются", not (ov_x > 0.5 and ov_y > 0.5),
              "ov=%.1f×%.1f" % (ov_x, ov_y))


def overlap_rect(a, b):
    return (min(a["right"], b["right"]) - max(a["left"], b["left"]),
            min(a["bottom"], b["bottom"]) - max(a["top"], b["top"]))


def rect_intersects(a, b, eps=0.5):
    ox, oy = overlap_rect(a, b)
    return ox > eps and oy > eps


def parse_css_rgb(value):
    m = re.match(r"rgba?\(([^)]+)\)", (value or "").strip())
    if not m:
        raise ValueError("не цвет CSS: %r" % (value,))
    parts = [p.strip() for p in m.group(1).replace("/", ",").split(",")]
    r, g, b = (float(parts[i]) for i in range(3))
    a = float(parts[3]) if len(parts) > 3 else 1.0
    return (r, g, b, a)


def composite_rgba(fg, bg):
    r, g, b, a = fg
    return (a * r + (1 - a) * bg[0], a * g + (1 - a) * bg[1], a * b + (1 - a) * bg[2])


def rel_luminance(rgb):
    def lin(c):
        c = c / 255.0
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
    r, g, b = rgb[:3]
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)


def contrast_ratio(fg, bg):
    l1, l2 = rel_luminance(fg), rel_luminance(bg)
    hi, lo = max(l1, l2), min(l1, l2)
    return (hi + 0.05) / (lo + 0.05)


def hex_rgb(value):
    h = value.strip().lstrip("#")
    if len(h) == 3:
        h = "".join(ch * 2 for ch in h)
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def button_contrast(btn, card_bg_str):
    card = parse_css_rgb(card_bg_str)[:3]
    bg = parse_css_rgb(btn["backgroundColor"])
    eff_bg = composite_rgba(bg, card) if bg[3] < 1.0 else bg[:3]
    fg = parse_css_rgb(btn["color"])
    eff_fg = composite_rgba(fg, eff_bg) if fg[3] < 1.0 else fg[:3]
    return contrast_ratio(eff_fg, eff_bg), eff_fg, eff_bg


def snap(page, shots, name):
    if shots:
        page.screenshot(path=str(shots / name), full_page=False)


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--source", action="store_true", help="подставить исходники пункта (по умолчанию)")
    parser.add_argument("--built", action="store_true", help="собранная страница как есть")
    parser.add_argument("--from", dest="from_dir", default=None,
                        help="каталог копии working-test/source для RED (как --source, но из копии)")
    parser.add_argument("--headed", action="store_true", help="видимое окно (только DISPLAY=:99; не использовать)")
    parser.add_argument("--headless", action="store_true", help="без окна (режим по умолчанию)")
    parser.add_argument("--chromium", default=None, help="путь к исполняемому файлу Chromium")
    parser.add_argument("--shots", default=None, help="каталог для снимков запуска")
    args = parser.parse_args()

    if args.built and (args.source or args.from_dir):
        raise SystemExit("--built несовместим с --source/--from")
    use_source = not args.built
    # Решение владельца 14.12 22:26: окна не открываются; режим по умолчанию headless.
    headless = True
    if args.headed:
        headless = False
    if not headless and os.environ.get("DISPLAY") != ":99":
        raise SystemExit("видимое окно разрешено только на DISPLAY=:99")

    page_override, style_mode, digests = (None, None, [])
    if use_source:
        base = Path(args.from_dir) if args.from_dir else SOURCE
        page_override, style_mode, digests = source_page(args.from_dir)
        print("РЕЖИМ: исходники %s (core, %s, модуль style-04: %s)" % (
            base, ", ".join(FEATURE_MODULES),
            " + ".join(style_module_sources.files(base))))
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

    print("ЗАПУСК: headless=%s sandbox=True DISPLAY=%r" % (headless, os.environ.get("DISPLAY")))
    failures = []
    page_errors = []
    console_errors = []
    external_requests = []
    failed_local = []
    measured = {"mode": "built" if args.built else ("from:" + str(args.from_dir) if args.from_dir else "source"),
                "sources": digests, "style_mode": style_mode, "sandbox": True,
                "launch": {"headless": headless, "display": os.environ.get("DISPLAY")},
                "loopback": base_url,
                "limits": {"max_trucks": 30, "max_trips_per_truck": 20, "max_logs_per_line": 600}}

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
            # Песочница включена явно и всегда; окно не открывается.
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
                cdp = context.new_cdp_session(page)
                page.on("pageerror", lambda e: page_errors.append(str(e)))
                page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)

                def on_failed(req):
                    if not any(req.url == u for u in external_requests):
                        failed_local.append(req.url)
                page.on("requestfailed", on_failed)
                page.goto(page_url, wait_until="domcontentloaded")
                # Метку __directionWrapped оставляем только у openEditLog: её никто
                # не оборачивает повторно. renderReport же после direction-ui
                # намеренно оборачивает paper-viewer (§29, «указатель у края
                # листа»), и его метка __paperHintWrapped перекрывает верхнюю.
                # Поэтому обёртку direction-ui над renderReport ниже проверяем по
                # её наблюдаемому действию — переразметке направлений на каждом
                # рендере (decorateLogs), а не по статичной метке верхней функции.
                page.wait_for_function(
                    "() => typeof window.renderReport === 'function'"
                    " && typeof window.openEditLog === 'function'"
                    " && typeof window.deleteLog === 'function'"
                    " && window.__fixLogDeleteV1 === true"
                    " && window.openEditLog.__directionWrapped === true", timeout=15000)
                page.wait_for_timeout(500)
                css_info = page.evaluate(CSS_INFO)
                measured["modules"] = css_info
                check(failures, "модули/fix-log-delete", css_info["fixDelete"] is True, repr(css_info))
                check(failures, "модули/deleteLog-через-nasReportAction",
                      css_info["deleteHasNas"] is True and css_info["deleteHasOld"] is False,
                      repr(css_info))
                # Обёртку renderReport (direction-ui) проверяем ниже по эффекту;
                # здесь подтверждаем загрузку direction-ui стабильной меткой edit.
                check(failures, "модули/direction-ui-обёртка-openEditLog",
                      css_info["editWrapped"] is True,
                      repr(css_info))
                check(failures, "модули/стиль-журнала", css_info["logActions"] is True, repr(css_info))
                check(failures, "модули/стиль-чата", css_info["bubble"] is True, repr(css_info))

                fixture = page.evaluate(FIXTURE)
                fixture_brief = {k: v for k, v in fixture.items() if k not in ("longBrand", "longComment", "longLabel")}
                fixture_brief["longBrandLen"] = len(fixture["longBrand"])
                fixture_brief["longCommentLen"] = len(fixture["longComment"])
                fixture_brief["longLabelLen"] = len(fixture["longLabel"])
                print("ФИКСТУРА:", json.dumps(fixture_brief, ensure_ascii=False))
                measured["fixture"] = fixture_brief
                check(failures, "фикстура/машин", fixture["trucks"] <= 30, repr(fixture["trucks"]))
                check(failures, "фикстура/рейсов-на-машину", fixture["maxPerTruck"] <= 20, repr(fixture["maxPerTruck"]))
                check(failures, "фикстура/активных-рейсов", fixture["activeLogs"] <= 30 * 20, repr(fixture["activeLogs"]))
                check(failures, "фикстура/восстановленных-рейсов", fixture["restoredLogs"] <= 30 * 20, repr(fixture["restoredLogs"]))
                check(failures, "фикстура/длинная-марка-150", fixture["longBrand"] and len(fixture["longBrand"]) == 150,
                      repr(len(fixture["longBrand"])))
                check(failures, "фикстура/длинное-направление", bool(fixture["longLabel"]), repr(fixture["longLabel"]))
                check(failures, "фикстура/длинный-комментарий", len(fixture["longComment"]) >= 150,
                      repr(len(fixture["longComment"])))
                check(failures, "фикстура/ожидающие-офлайн",
                      sorted(fixture["pendingIds"]) == ["log_pending", "rlog_pending"], repr(fixture["pendingIds"]))
                check(failures, "фикстура/восстановленные-в-state.logs-без-дублей",
                      sorted(fixture["restoredIdsInState"]) == ["rlog_a", "rlog_b", "rlog_pending"]
                      and all(n == 1 for n in fixture["restoredDupes"]), repr(fixture["restoredDupes"]))
                check(failures, "фикстура/порядок-активных",
                      fixture["activeIds"] == ["log_b", "log_a", "log_comment", "log_direction",
                                               "log_long_brand", "log_pending"], repr(fixture["activeIds"]))
                check(failures, "фикстура/порядок-восстановленных",
                      fixture["restoredShiftIds"] == ["rlog_pending", "rlog_a", "rlog_b"],
                      repr(fixture["restoredShiftIds"]))

                page.evaluate("() => renderReport()")
                # Штатная иконка чата появляется после входа (интервал сверки 1 с).
                page.wait_for_function(
                    "() => { const b = document.getElementById('chatBubble');"
                    " if (!b) return false; const cs = getComputedStyle(b);"
                    " const r = b.getBoundingClientRect();"
                    " return cs.display !== 'none' && r.width > 0 && r.height > 0; }", timeout=7000)
                page.wait_for_timeout(250)

                bn0 = page.evaluate(BUBBLE_NAV_INFO)
                measured["chat_393"] = bn0
                b0, n0 = bn0["bubble"], bn0["nav"]
                check(failures, "чат-иконка/есть-и-видна",
                      b0.get("exists") is True and b0.get("display") != "none"
                      and b0.get("visibility") == "visible", repr(b0))
                check(failures, "чат-иконка/размер-и-позиция",
                      b0.get("exists") and abs(b0["rect"]["width"] - 48) <= 1
                      and abs(b0["rect"]["height"] - 48) <= 1
                      and abs(b0["rect"]["left"] - (393 - 52)) <= 1.5
                      and abs(b0["rect"]["top"] - (852 - 108)) <= 1.5,
                      repr(b0.get("rect")))
                check(failures, "чат-иконка/в-окне-и-не-замаскирована",
                      b0.get("exists") and b0["rect"]["left"] >= 0 and b0["rect"]["right"] <= 393
                      and b0["rect"]["top"] >= 0 and b0["rect"]["bottom"] <= 852
                      and b0.get("hitCenter") is True, repr(b0))
                check(failures, "нижнее-меню/есть-и-видно",
                      n0.get("exists") is True and n0.get("display") != "none"
                      and n0.get("visibility") == "visible", repr(n0))
                check(failures, "нижнее-меню/высота-56-у-нижнего-края",
                      n0.get("exists") and abs(n0["rect"]["height"] - 56) <= 2
                      and abs(n0["rect"]["bottom"] - 852) <= 1.5
                      and n0.get("hitCenter") is True, repr(n0.get("rect")))
                check(failures, "слои/чат-выше-меню",
                      b0.get("exists") and n0.get("exists")
                      and int(b0["zIndex"]) > int(n0["zIndex"]),
                      "bubble=%r nav=%r" % (b0.get("zIndex"), n0.get("zIndex")))

                # --- 1. Активная смена: доступные имена, размеры, касание A/B ---
                edit_role = page.locator("#logsContainer").get_by_role("button", name="Изменить рейс", exact=True).count()
                del_role = page.locator("#logsContainer").get_by_role("button", name="Удалить рейс", exact=True).count()
                check(failures, "роли/активный-журнал/изменить", edit_role == 7, repr(edit_role))
                check(failures, "роли/активный-журнал/удалить", del_role == 7, repr(del_role))
                measured["roles_merged"] = {"edit": edit_role, "delete": del_role}
                for lid in ("log_pending", "rlog_pending"):
                    row = page.evaluate(ROW_INFO, lid)
                    check(failures, "журнал/%s/офлайн-без-кнопок" % lid,
                          not row.get("missing") and len(row["buttons"]) == 0,
                          repr(row))
                    check(failures, "журнал/%s/подпись-офлайн" % lid,
                          not row.get("missing") and "офлайн" in row["text"], repr(row.get("text")))
                # Селекторы смежных проверок (onclick*="id") остаются рабочими.
                for lid in ("log_a", "log_b"):
                    row = page.evaluate(ROW_INFO, lid)
                    check(failures, "журнал/%s/селектор-удаления" % lid,
                          not row.get("missing")
                          and any(b["cls"] == "btn-del" and b["onclick"] == "deleteLog('%s')" % lid
                                  for b in row["buttons"]), repr(row))
                    check(failures, "журнал/%s/селектор-правки" % lid,
                          not row.get("missing")
                          and any(b["cls"] == "btn-edit" and b["onclick"] == "openEditLog('%s')" % lid
                                  for b in row["buttons"]), repr(row))

                pair_cases = [
                    ("log_a", "первая запись", "Оператор Один", "10:00:12"),
                    ("log_b", "вторая запись", "Оператор Два", "10:00:47"),
                ]
                for lid, comment, author, secs in pair_cases:
                    scroll_to_row(page, lid)
                    edit = button_info(page, lid, "edit")
                    delete = button_info(page, lid, "delete")
                    check_pair(failures, "журнал/%s" % lid, edit, delete, require_hit=True)
                    if edit.get("missing") or delete.get("missing"):
                        continue
                    fields = touch_open_edit(page, cdp, edit)
                    check(failures, "журнал/%s/касание-правка-открыла-запись" % lid,
                          fields["open"] and "Мерседес" in fields["truck"]
                          and fields["volume"] == "10" and fields["time"] == "10:00"
                          and fields["comment"] == comment, repr(fields))
                    if fields["open"]:
                        page.evaluate("() => closeEditLogModal()")
                        page.wait_for_timeout(180)

                    scroll_to_row(page, lid)
                    delete = button_info(page, lid, "delete")
                    dlg = touch_open_delete(page, cdp, delete)
                    if not dlg:
                        dlg = {"overlay": False, "title": "", "message": ""}
                    check(failures, "журнал/%s/касание-удаление-вопрос-№25" % lid,
                          dlg["title"] == "Подтверждение"
                          and "Удалить рейс из журнала?" in dlg["message"]
                          and "Мерседес а101вс777" in dlg["message"]
                          and secs in dlg["message"] and "10 м³" in dlg["message"]
                          and ("Внёс: " + author) in dlg["message"], repr(dlg))
                    check(failures, "журнал/%s/вопрос-различает-пару" % lid,
                          ("10:00:12" if lid == "log_a" else "10:00:47") in dlg["message"]
                          and ("Оператор Один" if lid == "log_a" else "Оператор Два") in dlg["message"],
                          repr(dlg["message"]))
                    if dlg["overlay"]:
                        click_modal(page, ".pcm-btn-cancel")
                        page.wait_for_timeout(160)
                    ids = page.evaluate("() => state.logs.map(l => l.id)")
                    calls = page.evaluate("() => window.__submitCalls.length")
                    check(failures, "журнал/%s/отмена-оставила-записи" % lid,
                          "log_a" in ids and "log_b" in ids and calls == 0,
                          "ids=%r calls=%r" % (ids, calls))

                # --- 2. Клавиатура: Tab/Shift+Tab, Enter, пробел, Escape ---
                page.evaluate("""(id) => {
                  const host = document.getElementById('logsContainer');
                  const rows = [...host.querySelectorAll('.log-item')];
                  const row = rows.find(r => [...r.querySelectorAll('.btn-edit')]
                    .some(b => b.getAttribute('onclick') === "openEditLog('" + id + "')"));
                  const btn = row && [...row.querySelectorAll('.btn-edit')]
                    .find(b => b.getAttribute('onclick') === "openEditLog('" + id + "')");
                  if (!btn) throw new Error('нет кнопки правки ' + id);
                  btn.scrollIntoView({block: 'center', behavior: 'instant'});
                  btn.focus();
                }""", "log_a")
                page.wait_for_timeout(150)
                page.keyboard.press("Tab")
                active = page.evaluate("() => ({cls: document.activeElement.className, oc: document.activeElement.getAttribute('onclick')})")
                check(failures, "клавиатура/Tab-на-удаление-той-же-записи",
                      "btn-del" in active["cls"] and active["oc"] == "deleteLog('log_a')", repr(active))
                page.keyboard.press("Shift+Tab")
                active = page.evaluate("() => ({cls: document.activeElement.className, oc: document.activeElement.getAttribute('onclick')})")
                check(failures, "клавиатура/Shift+Tab-на-правку",
                      "btn-edit" in active["cls"] and active["oc"] == "openEditLog('log_a')", repr(active))
                page.keyboard.press("Enter")
                page.wait_for_function(
                    "() => document.getElementById('editLogModal').classList.contains('open')", timeout=4000)
                fields = page.evaluate(EDIT_FIELDS)
                check(failures, "клавиатура/Enter-открыл-правку-A",
                      fields["open"] and fields["comment"] == "первая запись", repr(fields))
                page.evaluate("() => closeEditLogModal()")
                page.wait_for_timeout(180)
                page.evaluate("""() => {
                  const btn = [...document.querySelectorAll('#logsContainer .btn-del')]
                    .find(b => b.getAttribute('onclick') === "deleteLog('log_a')");
                  if (!btn) throw new Error('нет кнопки удаления log_a');
                  btn.scrollIntoView({block: 'center', behavior: 'instant'});
                  btn.focus();
                }""")
                page.wait_for_timeout(150)
                page.keyboard.press("Space")
                wait_modal(page, "Подтверждение")
                dlg = page.evaluate(DIALOG_INFO)
                check(failures, "клавиатура/пробел-открыл-удаление-A",
                      "10:00:12" in dlg["message"] and "Внёс: Оператор Один" in dlg["message"],
                      repr(dlg["message"]))
                page.keyboard.press("Escape")
                page.wait_for_function("() => !document.querySelector('.pcm-overlay')", timeout=4000)
                page.wait_for_timeout(200)
                ids = page.evaluate("() => state.logs.map(l => l.id)")
                calls = page.evaluate("() => window.__submitCalls.length")
                check(failures, "клавиатура/Escape-отменил-и-оставил-записи",
                      "log_a" in ids and "log_b" in ids and calls == 0,
                      "ids=%r calls=%r" % (ids, calls))

                # --- 3. Длинные данные: правка открывает именно свою запись ---
                long_cases = [
                    ("log_long_brand", {"truckHas": fixture["longBrand"], "volume": "20", "time": "08:30", "comment": ""}),
                    ("log_comment", {"truckHas": "Мерседес", "volume": "11", "time": "09:30", "comment": fixture["longComment"]}),
                    ("log_direction", {"truckHas": "Мерседес", "volume": "10", "time": "09:00", "comment": "", "dest": fixture["longLabel"]}),
                ]
                for lid, expect in long_cases:
                    scroll_to_row(page, lid)
                    edit = button_info(page, lid, "edit")
                    delete = button_info(page, lid, "delete")
                    check_pair(failures, "длинные/%s" % lid, edit, delete, require_hit=True)
                    if edit.get("missing"):
                        continue
                    fields = touch_open_edit(page, cdp, edit)
                    ok = (fields["open"] and expect["truckHas"] in fields["truck"]
                          and fields["volume"] == expect["volume"] and fields["time"] == expect["time"]
                          and fields["comment"] == expect["comment"])
                    if "dest" in expect:
                        ok = ok and fields["destLabel"] == expect["dest"]
                    check(failures, "длинные/%s/правка-своей-записи" % lid, ok, repr(fields))
                    if fields["open"]:
                        page.evaluate("() => closeEditLogModal()")
                        page.wait_for_timeout(180)
                # Длинная марка в вопросе удаления не обрезана и не ломает окно.
                scroll_to_row(page, "log_long_brand")
                delete = button_info(page, "log_long_brand", "delete")
                if not delete.get("missing"):
                    dlg = touch_open_delete(page, cdp, delete)
                    if not dlg:
                        dlg = {"overlay": False, "title": "", "message": ""}
                    check(failures, "длинные/марка-в-вопросе-удаления",
                          fixture["longBrand"] in dlg["message"] and "20 м³" in dlg["message"],
                          repr(dlg["message"][:200]))
                    if dlg["overlay"]:
                        click_modal(page, ".pcm-btn-cancel")
                        page.wait_for_timeout(160)

                # --- 4. Права и запрет offlinePending в объединённом журнале ---
                page.evaluate("""() => {
                  window.__origHasPermission = hasPermission;
                  hasPermission = (a) => a === 'edit_logs' ? false : window.__origHasPermission(a);
                  renderReport();
                }""")
                page.wait_for_timeout(280)
                cnt = page.evaluate("() => document.querySelectorAll('#logsContainer .btn-edit, #logsContainer .btn-del').length")
                edit_role0 = page.locator("#logsContainer").get_by_role("button", name="Изменить рейс", exact=True).count()
                del_role0 = page.locator("#logsContainer").get_by_role("button", name="Удалить рейс", exact=True).count()
                check(failures, "права/без-edit_logs-кнопок-нет",
                      cnt == 0 and edit_role0 == 0 and del_role0 == 0,
                      "buttons=%r roles=%r/%r" % (cnt, edit_role0, del_role0))
                page.evaluate("() => { hasPermission = window.__origHasPermission; renderReport(); }")
                page.wait_for_timeout(280)
                rows = page.evaluate("""() => [...document.querySelectorAll('#logsContainer .log-item')].map((r, i) => ({
                  i, text: r.innerText, buttons: r.querySelectorAll('.btn-edit, .btn-del').length,
                  offline: (r.innerText || '').includes('офлайн')}))""")
                check(failures, "права/после-возврата-кнопки-вернулись",
                      sum(1 for r in rows if r["buttons"] == 2) == 7, repr(rows))
                check(failures, "права/offlinePending-без-кнопок-в-объединённом",
                      all(r["buttons"] == 0 for r in rows if r["offline"])
                      and sum(1 for r in rows if r["offline"]) == 2, repr(rows))
                # --- 5. Журнал только восстановленных смен (:20) ---
                page.evaluate("() => { window.__activeShift = state.shift; state.shift = null; renderReport(); }")
                page.wait_for_timeout(320)
                rest_rows = page.evaluate("""() => [...document.querySelectorAll('#logsContainer .log-item')].map((r, i) => ({
                  i, text: r.innerText, buttons: r.querySelectorAll('.btn-edit, .btn-del').length,
                  offline: (r.innerText || '').includes('08:00'),
                  badges: r.querySelectorAll('.log-direction').length}))""")
                measured["restored_only_rows"] = rest_rows
                check(failures, "восстановленные/три-строки-и-кнопки-у-всех",
                      len(rest_rows) == 3 and all(r["buttons"] == 2 for r in rest_rows), repr(rest_rows))
                check(failures, "восстановленные/офлайн-строка-получает-кнопки-по-canEditR",
                      sum(1 for r in rest_rows if r["offline"]) == 1
                      and all(r["buttons"] == 2 for r in rest_rows if r["offline"]), repr(rest_rows))
                check(failures, "восстановленные/без-бейджа-направления",
                      all(r["badges"] == 0 for r in rest_rows), repr(rest_rows))
                edit_role_r = page.locator("#logsContainer").get_by_role("button", name="Изменить рейс", exact=True).count()
                del_role_r = page.locator("#logsContainer").get_by_role("button", name="Удалить рейс", exact=True).count()
                check(failures, "роли/восстановленный-журнал",
                      edit_role_r == 3 and del_role_r == 3, "%r/%r" % (edit_role_r, del_role_r))
                for lid, comment, author, secs in (
                    ("rlog_a", "восстановленная первая", "Оператор Три", "09:00:12"),
                    ("rlog_b", "восстановленная вторая", "Оператор Четыре", "09:00:47"),
                ):
                    scroll_to_row(page, lid)
                    edit = button_info(page, lid, "edit")
                    delete = button_info(page, lid, "delete")
                    check_pair(failures, "восстановленные/%s" % lid, edit, delete, require_hit=True)
                    if edit.get("missing") or delete.get("missing"):
                        continue
                    fields = touch_open_edit(page, cdp, edit)
                    check(failures, "восстановленные/%s/правка-своей-записи" % lid,
                          fields["open"] and "КамАЗ" in fields["truck"] and fields["volume"] == "12"
                          and fields["time"] == "09:00" and fields["comment"] == comment, repr(fields))
                    if fields["open"]:
                        page.evaluate("() => closeEditLogModal()")
                        page.wait_for_timeout(180)
                    scroll_to_row(page, lid)
                    delete = button_info(page, lid, "delete")
                    dlg = touch_open_delete(page, cdp, delete)
                    if not dlg:
                        dlg = {"overlay": False, "title": "", "message": ""}
                    check(failures, "восстановленные/%s/вопрос-удаления" % lid,
                          "Удалить рейс из журнала?" in dlg["message"]
                          and "КамАЗ в303вс777" in dlg["message"] and secs in dlg["message"]
                          and "12 м³" in dlg["message"] and ("Внёс: " + author) in dlg["message"],
                          repr(dlg))
                    if dlg["overlay"]:
                        click_modal(page, ".pcm-btn-cancel")
                        page.wait_for_timeout(160)
                    ids = page.evaluate("() => state.logs.map(l => l.id)")
                    calls = page.evaluate("() => window.__submitCalls.length")
                    check(failures, "восстановленные/%s/отмена-оставила" % lid,
                          "rlog_a" in ids and "rlog_b" in ids and "rlog_pending" in ids and calls == 0,
                          "ids=%r calls=%r" % (ids, calls))
                # Без edit_logs в журнале восстановленных смен кнопок тоже нет.
                page.evaluate("""() => {
                  hasPermission = (a) => a === 'edit_logs' ? false : window.__origHasPermission(a);
                  renderReport();
                }""")
                page.wait_for_timeout(280)
                cnt = page.evaluate("() => document.querySelectorAll('#logsContainer .btn-edit, #logsContainer .btn-del').length")
                check(failures, "восстановленные/без-edit_logs-кнопок-нет", cnt == 0, repr(cnt))
                page.evaluate("() => { hasPermission = window.__origHasPermission; state.shift = window.__activeShift; renderReport(); }")
                page.wait_for_timeout(320)
                badges = page.evaluate("() => [...document.querySelectorAll('#logsContainer .log-direction')].map(e => e.textContent)")
                measured["direction_badges"] = badges
                check(failures, "направление/активная-смена-бейдж-длинного-объекта",
                      any("→" in b and fixture["longLabel"] in b for b in badges), repr(badges))
                # direction-ui оборачивает renderReport, но top-level функцию
                # поверх неё оборачивает paper-viewer (§29), поэтому метки
                # __directionWrapped на верхней функции нет. Обёртку проверяем
                # по её единственному наблюдаемому действию: каждый вызов
                # renderReport заново расставляет направления (.log-direction,
                # decorateLogs). Убираем их и повторно рендерим — они обязаны
                # вернуться в прежнем количестве.
                wrap_before = page.evaluate("() => document.querySelectorAll('#logsContainer .log-direction').length")
                page.evaluate("""() => {
                  document.querySelectorAll('#logsContainer .log-direction').forEach(e => e.remove());
                  renderReport();
                }""")
                page.wait_for_timeout(360)
                wrap_after = page.evaluate("() => document.querySelectorAll('#logsContainer .log-direction').length")
                check(failures, "модули/direction-ui-обёртка-renderReport-переживает-рендер",
                      wrap_before > 0 and wrap_after == wrap_before,
                      "before=%r after=%r" % (wrap_before, wrap_after))
                restored_badges = page.evaluate("""() => {
                  const rows = [...document.querySelectorAll('#logsContainer .log-item')];
                  return rows.slice(-3).map(r => r.querySelectorAll('.log-direction').length);
                }""")
                check(failures, "направление/восстановленные-без-бейджа",
                      all(n == 0 for n in restored_badges), repr(restored_badges))

                # --- 6. Ширины 320/360/393/430: длинные данные и доступность ---
                key_rows = ("log_a", "log_b", "log_comment", "log_direction", "log_long_brand", "rlog_a", "rlog_b")
                for width in (320, 360, 393, 430):
                    page.set_viewport_size({"width": width, "height": 852})
                    page.evaluate("() => window.scrollTo({top: 0, behavior: 'instant'})")
                    page.wait_for_timeout(420)
                    bn = page.evaluate(BUBBLE_NAV_INFO)
                    measured["chat_%d" % width] = bn
                    b, n = bn["bubble"], bn["nav"]
                    bubble_pos_ok = (abs(b["rect"]["width"] - 48) <= 1
                                     and abs(b["rect"]["height"] - 48) <= 1
                                     and abs(b["rect"]["top"] - (852 - 108)) <= 1.5
                                     and b["rect"]["left"] >= 4 - 0.5
                                     and b["rect"]["right"] <= width - 4 + 0.5)
                    if width <= 393:
                        bubble_pos_ok = bubble_pos_ok and abs(b["rect"]["left"] - (width - 52)) <= 1.5
                    check(failures, "ширина/%d/чат-виден-и-на-месте" % width,
                          b.get("exists") and b.get("display") != "none"
                          and bubble_pos_ok and b.get("hitCenter") is True, repr(b))
                    check(failures, "ширина/%d/меню-видно-и-на-месте" % width,
                          n.get("exists") and n.get("display") != "none"
                          and abs(n["rect"]["height"] - 56) <= 2
                          and abs(n["rect"]["bottom"] - 852) <= 1.5, repr(n))
                    layout = page.evaluate(LAYOUT_INFO)
                    measured["layout_%d" % width] = {
                        "docScrollWidth": layout["docScrollWidth"], "docClientWidth": layout["docClientWidth"],
                        "bodyScrollWidth": layout["bodyScrollWidth"], "items": len(layout["items"]),
                        "hostDisplay": layout["hostDisplay"], "hostRects": layout["hostRects"],
                    }
                    check(failures, "ширина/%d/нет-горизонтальной-прокрутки" % width,
                          layout["docScrollWidth"] <= layout["docClientWidth"] + 1
                          and layout["bodyScrollWidth"] <= layout["docClientWidth"] + 1,
                          "doc=%r/%r body=%r" % (layout["docScrollWidth"], layout["docClientWidth"],
                                                 layout["bodyScrollWidth"]))
                    check(failures, "ширина/%d/журнал-виден" % width,
                          layout["hostExists"] and layout["hostDisplay"] != "none"
                          and layout["hostVisibility"] == "visible" and layout["hostRects"] > 0
                          and layout["hostRect"]["width"] > 0, repr({k: layout.get(k) for k in ("hostExists", "hostDisplay", "hostVisibility", "hostRects", "hostRect")}))
                    check(failures, "ширина/%d/строк-девять" % width,
                          len(layout["items"]) == 9, repr(len(layout["items"])))
                    found_long_brand = found_long_comment = found_long_direction = False
                    for item in layout["items"]:
                        ir = item["rect"]
                        check(failures, "ширина/%d/строка-%d/в-ширине" % (width, item["idx"]),
                              ir["left"] >= -0.5 and ir["right"] <= width + 0.5,
                              repr(ir))
                        check(failures, "ширина/%d/строка-%d/без-переполнения" % (width, item["idx"]),
                              not item["itemOverflowX"], "scrollWidth>clientWidth")
                        offline = "офлайн" in item["text"]
                        expected_buttons = 0 if offline else 2
                        check(failures, "ширина/%d/строка-%d/кнопок-%d" % (width, item["idx"], expected_buttons),
                              len(item["buttons"]) == expected_buttons,
                              "buttons=%r offline=%r" % (len(item["buttons"]), offline))
                        for tb in item["textBlocks"]:
                            cls = tb["cls"]
                            check(failures, "ширина/%d/строка-%d/текст-%s/в-строке" % (width, item["idx"], cls),
                                  tb["inItem"], "rect=%r item=%r" % (tb["rect"], ir))
                            if "log-direction" not in cls:
                                check(failures, "ширина/%d/строка-%d/текст-%s/без-обрезки" % (width, item["idx"], cls),
                                      not tb["overflowX"] and not tb["overflowY"],
                                      "scroll=%r×%r client=%r×%r" % (tb["scrollWidth"], tb["scrollHeight"],
                                                                     tb["clientWidth"], tb["clientHeight"]))
                            if "log-info" in cls and fixture["longBrand"] in tb["text"]:
                                found_long_brand = True
                                check(failures, "ширина/%d/длинная-марка-целиком" % width,
                                      fixture["longBrand"] in tb["text"] and not tb["overflowX"],
                                      "len=%r overflowX=%r" % (len(tb["text"]), tb["overflowX"]))
                            if "log-comment" in cls and fixture["longComment"] in tb["text"]:
                                found_long_comment = True
                            if "log-direction" in cls and fixture["longLabel"] in tb["text"] and "→" in tb["text"]:
                                found_long_direction = True
                        # Кнопки внутри строки, не перекрывают текст и друг друга.
                        btns = item["buttons"]
                        for b in btns:
                            check(failures, "ширина/%d/строка-%d/кнопка-в-строке-и-окне" % (width, item["idx"]),
                                  b["inItem"] and b["inViewportX"] and b["display"] != "none"
                                  and b["visibility"] != "hidden", repr(b))
                            check(failures, "ширина/%d/строка-%d/кнопка-44-type-button" % (width, item["idx"]),
                                  b["rect"]["width"] >= 44 - 0.5 and b["rect"]["height"] >= 44 - 0.5
                                  and b["type"] == "button"
                                  and b["ariaLabel"] in ("Изменить рейс", "Удалить рейс"),
                                  repr(b))
                            for tb in item["textBlocks"]:
                                check(failures, "ширина/%d/строка-%d/кнопка-не-перекрывает-%s" % (width, item["idx"], tb["cls"]),
                                      not rect_intersects(b["rect"], tb["rect"]),
                                      "btn=%r text=%r" % (b["rect"], tb["rect"]))
                        if len(btns) == 2:
                            be = [b for b in btns if "btn-edit" in b["cls"]]
                            bd = [b for b in btns if "btn-del" in b["cls"]]
                            check(failures, "ширина/%d/строка-%d/кнопки-различимы-и-gap" % (width, item["idx"]),
                                  len(be) == 1 and len(bd) == 1
                                  and be[0]["ariaLabel"] == "Изменить рейс"
                                  and bd[0]["ariaLabel"] == "Удалить рейс"
                                  and not rect_intersects(be[0]["rect"], bd[0]["rect"])
                                  and gap_between(be[0], bd[0]) >= 8 - 0.5,
                                  "gap=%.2f be=%r bd=%r" % (
                                      gap_between(be[0], bd[0]) if len(be) == 1 and len(bd) == 1 else -1,
                                      be[0]["rect"] if be else None, bd[0]["rect"] if bd else None))
                    check(failures, "ширина/%d/длинная-марка-есть" % width, found_long_brand, "")
                    check(failures, "ширина/%d/длинный-комментарий-есть" % width, found_long_comment, "")
                    check(failures, "ширина/%d/длинное-направление-есть" % width, found_long_direction, "")
                    edit_role_w = page.locator("#logsContainer").get_by_role("button", name="Изменить рейс", exact=True).count()
                    del_role_w = page.locator("#logsContainer").get_by_role("button", name="Удалить рейс", exact=True).count()
                    check(failures, "ширина/%d/роли-кнопок" % width,
                          edit_role_w == 7 and del_role_w == 7, "%r/%r" % (edit_role_w, del_role_w))
                    # Точный hit test и размеры ключевых записей на каждой ширине.
                    for lid in key_rows:
                        scroll_to_row(page, lid)
                        edit = button_info(page, lid, "edit")
                        delete = button_info(page, lid, "delete")
                        check_pair(failures, "ширина/%d/%s" % (width, lid), edit, delete, require_hit=True)
                    # Снимки: начало, длинная марка, низ.
                    page.evaluate("() => window.scrollTo({top: 0, behavior: 'instant'})")
                    page.wait_for_timeout(220)
                    snap(page, shots, "log-buttons-%d-top.png" % width)
                    scroll_to_row(page, "log_long_brand")
                    snap(page, shots, "log-buttons-%d-long.png" % width)
                    if width in (320, 393):
                        scroll_to_row(page, "log_direction")
                        snap(page, shots, "log-buttons-%d-direction.png" % width)
                        scroll_to_row(page, "log_comment")
                        snap(page, shots, "log-buttons-%d-comment.png" % width)
                    # Конец обычной вертикальной прокрутки: последняя запись rlog_b.
                    page.evaluate("() => window.scrollTo({top: document.documentElement.scrollHeight, behavior: 'instant'})")
                    page.wait_for_timeout(350)
                    bn_bottom = page.evaluate(BUBBLE_NAV_INFO)
                    bb, nn = bn_bottom["bubble"], bn_bottom["nav"]
                    check(failures, "ширина/%d/низ/чат-и-меню-видны" % width,
                          bb.get("exists") and bb.get("display") != "none"
                          and nn.get("exists") and nn.get("display") != "none"
                          and bb.get("hitCenter") is True, repr(bn_bottom))
                    last = page.evaluate(ROW_INFO, "rlog_b")
                    check(failures, "ширина/%d/низ/последняя-запись-rlog_b" % width,
                          not last.get("missing") and "восстановленная вторая" in last["text"], repr(last))
                    edit_last = button_info(page, "rlog_b", "edit")
                    del_last = button_info(page, "rlog_b", "delete")
                    check_pair(failures, "ширина/%d/низ/rlog_b" % width, edit_last, del_last, require_hit=True)
                    for kind, info in (("изменить", edit_last), ("удалить", del_last)):
                        if info.get("missing"):
                            continue
                        check(failures, "ширина/%d/низ/%s-в-окне-по-вертикали" % (width, kind),
                              info["rect"]["top"] >= 0 and info["rect"]["bottom"] <= 852,
                              repr(info["rect"]))
                        check(failures, "ширина/%d/низ/%s-не-наложена-на-чат" % (width, kind),
                              not rect_intersects(info["rect"], bb["rect"]),
                              "btn=%r bubble=%r" % (info["rect"], bb["rect"]))
                        check(failures, "ширина/%d/низ/%s-не-наложена-на-меню" % (width, kind),
                              not rect_intersects(info["rect"], nn["rect"]),
                              "btn=%r nav=%r" % (info["rect"], nn["rect"]))
                    snap(page, shots, "log-buttons-%d-bottom.png" % width)
                    # Касание последней записи: правка и вопрос удаления, отмена.
                    if not edit_last.get("missing"):
                        fields = touch_open_edit(page, cdp, edit_last)
                        check(failures, "ширина/%d/низ/касание-правка-последней" % width,
                              fields["open"] and "КамАЗ" in fields["truck"]
                              and fields["comment"] == "восстановленная вторая", repr(fields))
                        if fields["open"]:
                            page.evaluate("() => closeEditLogModal()")
                            page.wait_for_timeout(180)
                    if not del_last.get("missing"):
                        page.evaluate("() => window.scrollTo({top: document.documentElement.scrollHeight, behavior: 'instant'})")
                        page.wait_for_timeout(220)
                        del_last = button_info(page, "rlog_b", "delete")
                        dlg = touch_open_delete(page, cdp, del_last)
                        if not dlg:
                            dlg = {"overlay": False, "title": "", "message": ""}
                        check(failures, "ширина/%d/низ/касание-удаление-последней" % width,
                              "09:00:47" in dlg["message"] and "Внёс: Оператор Четыре" in dlg["message"]
                              and "12 м³" in dlg["message"], repr(dlg["message"]))
                        if dlg["overlay"]:
                            click_modal(page, ".pcm-btn-cancel")
                            page.wait_for_timeout(160)
                        ids = page.evaluate("() => state.logs.map(l => l.id)")
                        calls = page.evaluate("() => window.__submitCalls.length")
                        check(failures, "ширина/%d/низ/отмена-оставила-rlog_b" % width,
                              "rlog_b" in ids and calls == 0, "ids=%r calls=%r" % (ids, calls))

                # --- 8. Контраст подписей кнопок журнала в палитрах тем ---
                # Реальные CSS-переменные берутся из RoadShop.themes (features/road-shop-v1.js),
                # к фикстуре применяется только проверочный style; покупки и настройки не меняются.
                page.set_viewport_size({"width": 393, "height": 852})
                page.evaluate("() => window.scrollTo({top: 0, behavior: 'instant'})")
                page.wait_for_timeout(260)
                default_theme = page.evaluate(THEME_APPLY, "default")
                default_vars = default_theme.get("got") or {}
                check(failures, "темы/штатная-палитра-прочитана",
                      default_theme.get("applied") is True
                      and default_vars.get("card") == "#1e293b" and default_vars.get("text") == "#f8fafc",
                      repr(default_theme))
                check(failures, "темы/палитры-road-shop-доступны",
                      "granite" in (default_theme.get("themes") or [])
                      and "winter" in (default_theme.get("themes") or []),
                      repr(default_theme.get("themes")))
                expected_themes = {
                    "default": {"card": "#1e293b", "text": "#f8fafc", "primary": "#3b82f6"},
                    "granite": {"bg": "#1c2630", "card": "#2b3947", "text": "#eff6ff",
                                "muted": "#b8c8d8", "primary": "#366786", "border": "#6e879d"},
                    "winter": {"bg": "#edf7ff", "card": "#ffffff", "text": "#142f46",
                               "muted": "#4c6c84", "primary": "#246092", "border": "#abc9df"},
                }
                contrast_results = {}
                for theme_id, theme_title in (("default", "штатная"), ("granite", "granite"),
                                              ("winter", "winter")):
                    applied = default_theme if theme_id == "default" else page.evaluate(THEME_APPLY, theme_id)
                    page.wait_for_timeout(420)
                    check(failures, "темы/%s/палитра-применена" % theme_id,
                          applied.get("applied") is True and not applied.get("missing"),
                          repr(applied))
                    got = applied.get("got") or {}
                    exp = expected_themes[theme_id]
                    check(failures, "темы/%s/переменные-совпали-с-палитрой" % theme_id,
                          all(str(got.get(k, "")).lower() == v.lower() for k, v in exp.items()),
                          "got=%r expected=%r" % (got, exp))
                    if theme_id != "default":
                        check(failures, "темы/%s/переменные-из-road-shop" % theme_id,
                              all(str((applied.get("expected") or {}).get(k, "")).lower() == v.lower()
                                  for k, v in exp.items()),
                              repr(applied.get("expected")))
                    info = page.evaluate(CONTRAST_INFO, {"id": "log_a"})
                    check(failures, "темы/%s/карточка-и-кнопки-есть" % theme_id,
                          not info.get("missing") and not info["buttons"].get("edit", {}).get("missing")
                          and not info["buttons"].get("del", {}).get("missing"), repr(info))
                    if info.get("missing"):
                        continue
                    try:
                        card_rgb = parse_css_rgb(info["cardBg"])[:3]
                        card_ok = all(abs(card_rgb[i] - hex_rgb(exp["card"])[i]) <= 1 for i in range(3))
                    except ValueError:
                        card_ok = False
                    check(failures, "темы/%s/фон-карточки-совпал-с-палитрой" % theme_id,
                          card_ok and str(info.get("cardVar", "")).lower() == exp["card"].lower(),
                          "cardBg=%r cardVar=%r expected=%r" % (info.get("cardBg"), info.get("cardVar"), exp["card"]))
                    theme_measure = {"vars": got, "cardBg": info["cardBg"], "buttons": {}}
                    for kind, word in (("edit", "Изменить"), ("del", "Удалить")):
                        btn = info["buttons"].get(kind) or {}
                        if btn.get("missing"):
                            check(failures, "темы/%s/%s/кнопка-есть" % (theme_id, kind), False, repr(btn))
                            continue
                        ratio, eff_fg, eff_bg = button_contrast(btn, info["cardBg"])
                        border_ratio = contrast_ratio(parse_css_rgb(btn["borderColor"])[:3], card_rgb)
                        theme_measure["buttons"][kind] = {
                            "text": btn["text"], "ariaLabel": btn["ariaLabel"],
                            "color": btn["color"], "backgroundColor": btn["backgroundColor"],
                            "borderColor": btn["borderColor"], "effectiveFg": eff_fg, "effectiveBg": eff_bg,
                            "contrast": round(ratio, 2), "borderContrast": round(border_ratio, 2)}
                        check(failures, "темы/%s/%s/видимое-слово" % (theme_id, kind),
                              btn["text"] == word, repr(btn["text"]))
                        check(failures, "темы/%s/%s/контраст-4.5" % (theme_id, kind),
                              ratio >= 4.5, "%.2f:1 (%s на %s)" % (ratio, btn["color"], info["cardBg"]))
                        check(failures, "темы/%s/%s/рамка-контраст-3" % (theme_id, kind),
                              border_ratio >= 3.0, "%.2f:1 (%s на %s)" % (border_ratio, btn["borderColor"], info["cardBg"]))
                    # Подписи и рамки действий остаются различимыми и в теме.
                    be, bd = theme_measure["buttons"].get("edit"), theme_measure["buttons"].get("del")
                    check(failures, "темы/%s/действия-различимы" % theme_id,
                          bool(be and bd) and be["text"] != bd["text"]
                          and be["ariaLabel"] != bd["ariaLabel"]
                          and (be["color"] != bd["color"] or be["borderColor"] != bd["borderColor"]),
                          repr({"edit": be, "del": bd}))
                    contrast_results[theme_id] = theme_measure
                    if theme_id != "default":
                        scroll_to_row(page, "log_a")
                        snap(page, shots, "log-buttons-393-theme-%s.png" % theme_id)
                restored_theme = page.evaluate(THEME_APPLY, "default")
                page.wait_for_timeout(420)
                check(failures, "темы/штатная-палитра-восстановлена",
                      restored_theme.get("applied") is True and restored_theme.get("got") == default_vars,
                      "restored=%r default=%r" % (restored_theme.get("got"), default_vars))
                info_restored = page.evaluate(CONTRAST_INFO, {"id": "log_a"})
                check(failures, "темы/проверочный-стиль-снят",
                      info_restored.get("missing") is False and info_restored.get("probe") is False,
                      repr(info_restored))
                if not info_restored.get("missing"):
                    card_rgb = parse_css_rgb(info_restored["cardBg"])[:3]
                    for kind in ("edit", "del"):
                        btn = info_restored["buttons"].get(kind) or {}
                        ratio, _, _ = button_contrast(btn, info_restored["cardBg"])
                        border_ratio = contrast_ratio(parse_css_rgb(btn["borderColor"])[:3], card_rgb)
                        check(failures, "темы/после-восстановления/%s/контраст-4.5" % kind,
                              ratio >= 4.5, "%.2f:1" % ratio)
                        check(failures, "темы/после-восстановления/%s/рамка-контраст-3" % kind,
                              border_ratio >= 3.0, "%.2f:1" % border_ratio)
                measured["contrast"] = contrast_results

                # --- 9. Активная смена без восстановленных: последняя запись в конце прокрутки ---
                page.set_viewport_size({"width": 393, "height": 852})
                active_only = page.evaluate("""() => {
                  window.__p30Saved = {restoredShifts: state.restoredShifts, logs: state.logs.slice()};
                  state.restoredShifts = [];
                  state.logs = state.logs.filter(l => l.shiftId === 's' && !l.offlinePending);
                  renderReport();
                  return {active: getLogs().map(l => l.id),
                    rows: document.querySelectorAll('#logsContainer .log-item').length,
                    paddingBottom: getComputedStyle(document.getElementById('logsContainer')).paddingBottom};
                }""")
                page.wait_for_timeout(320)
                check(failures, "активная-без-восстановленных/состав-журнала",
                      active_only["active"] == ["log_b", "log_a", "log_comment", "log_direction",
                                                "log_long_brand"]
                      and active_only["rows"] == 5, repr(active_only))
                page.evaluate("() => window.scrollTo({top: document.documentElement.scrollHeight, behavior: 'instant'})")
                page.wait_for_timeout(350)
                bn_ao = page.evaluate(BUBBLE_NAV_INFO)
                ba, na = bn_ao["bubble"], bn_ao["nav"]
                check(failures, "активная-без-восстановленных/чат-и-меню-видны",
                      ba.get("exists") and ba.get("display") != "none" and ba.get("hitCenter") is True
                      and na.get("exists") and na.get("display") != "none", repr(bn_ao))
                last_ao = page.evaluate(ROW_INFO, "log_long_brand")
                check(failures, "активная-без-восстановленных/последняя-запись-с-кнопками",
                      not last_ao.get("missing") and fixture["longBrand"] in last_ao["text"]
                      and "08:30" in last_ao["text"], repr(last_ao))
                geo_ao = page.evaluate("""() => {
                  const box = el => {
                    if (!el) return null;
                    const r = el.getBoundingClientRect();
                    const cs = getComputedStyle(el);
                    return {left: r.left, top: r.top, right: r.right, bottom: r.bottom,
                      width: r.width, height: r.height, display: cs.display};
                  };
                  const host = document.getElementById('logsContainer');
                  const rows = host ? [...host.querySelectorAll('.log-item')] : [];
                  const last = rows[rows.length - 1];
                  return {scrollY: Math.round(scrollY),
                    maxScroll: Math.round(document.documentElement.scrollHeight - innerHeight),
                    lastRow: box(last), closeShift: box(document.getElementById('closeShiftBtn'))};
                }""")
                check(failures, "активная-без-восстановленных/прокрутка-до-конца",
                      geo_ao["maxScroll"] > 0 and abs(geo_ao["scrollY"] - geo_ao["maxScroll"]) <= 1,
                      "scrollY=%r maxScroll=%r" % (geo_ao["scrollY"], geo_ao["maxScroll"]))
                # Лишний 64px отступ под журналом не нужен: и без него последняя
                # строка выше кнопки «Закрыть смену», иконки чата и меню.
                check(failures, "активная-без-восстановленных/без-лишнего-отступа",
                      active_only["paddingBottom"] == "0px", repr(active_only["paddingBottom"]))
                check(failures, "активная-без-восстановленных/последняя-строка-выше-закрытия-смены",
                      geo_ao["closeShift"] and geo_ao["closeShift"]["display"] != "none"
                      and geo_ao["lastRow"] and geo_ao["lastRow"]["bottom"] <= geo_ao["closeShift"]["top"] - 0.5,
                      "row=%r close=%r" % (geo_ao["lastRow"], geo_ao["closeShift"]))
                edit_ao = button_info(page, "log_long_brand", "edit")
                del_ao = button_info(page, "log_long_brand", "delete")
                check_pair(failures, "активная-без-восстановленных/низ", edit_ao, del_ao, require_hit=True)
                gap_ao = None
                for kind, info in (("изменить", edit_ao), ("удалить", del_ao)):
                    if info.get("missing"):
                        continue
                    check(failures, "активная-без-восстановленных/низ/%s-в-окне" % kind,
                          info["rect"]["top"] >= 0 and info["rect"]["bottom"] <= 852, repr(info["rect"]))
                    check(failures, "активная-без-восстановленных/низ/%s-не-наложена-на-чат" % kind,
                          not rect_intersects(info["rect"], ba["rect"]),
                          "btn=%r bubble=%r" % (info["rect"], ba["rect"]))
                    check(failures, "активная-без-восстановленных/низ/%s-не-наложена-на-меню" % kind,
                          not rect_intersects(info["rect"], na["rect"]),
                          "btn=%r nav=%r" % (info["rect"], na["rect"]))
                    if not last_ao.get("missing"):
                        gap_ao = ba["rect"]["top"] - last_ao["rect"]["bottom"]
                measured["active_only_bottom"] = {
                    "rows": active_only["rows"], "paddingBottom": active_only["paddingBottom"],
                    "scrollY": geo_ao["scrollY"], "maxScroll": geo_ao["maxScroll"],
                    "rowRect": last_ao.get("rect"), "closeShift": geo_ao["closeShift"],
                    "bubble": ba.get("rect"), "nav": na.get("rect"),
                    "gapRowToBubble": gap_ao,
                    "gapRowToCloseShift": (geo_ao["closeShift"]["top"] - last_ao["rect"]["bottom"])
                    if geo_ao["closeShift"] and not last_ao.get("missing") else None}
                snap(page, shots, "log-buttons-393-active-only-bottom.png")
                if not edit_ao.get("missing"):
                    fields = touch_open_edit(page, cdp, edit_ao)
                    check(failures, "активная-без-восстановленных/низ/касание-правка",
                          fields["open"] and fixture["longBrand"] in fields["truck"]
                          and fields["volume"] == "20" and fields["time"] == "08:30", repr(fields))
                    if fields["open"]:
                        page.evaluate("() => closeEditLogModal()")
                        page.wait_for_timeout(180)
                if not del_ao.get("missing"):
                    page.evaluate("() => window.scrollTo({top: document.documentElement.scrollHeight, behavior: 'instant'})")
                    page.wait_for_timeout(220)
                    del_ao = button_info(page, "log_long_brand", "delete")
                    dlg = touch_open_delete(page, cdp, del_ao)
                    if not dlg:
                        dlg = {"overlay": False, "title": "", "message": ""}
                    check(failures, "активная-без-восстановленных/низ/касание-удаление",
                          "Удалить рейс из журнала?" in dlg["message"]
                          and fixture["longBrand"] in dlg["message"] and "20 м³" in dlg["message"],
                          repr(dlg["message"][:240]))
                    if dlg["overlay"]:
                        click_modal(page, ".pcm-btn-cancel")
                        page.wait_for_timeout(160)
                page.evaluate("""() => {
                  state.restoredShifts = window.__p30Saved.restoredShifts;
                  state.logs = window.__p30Saved.logs;
                  delete window.__p30Saved;
                  renderReport();
                }""")
                page.wait_for_timeout(320)
                restored_data = page.evaluate("""() => ({
                  active: getLogs().map(l => l.id),
                  restored: (state.restoredShifts[0].logs || []).map(l => l.id),
                  calls: window.__submitCalls.length})""")
                check(failures, "активная-без-восстановленных/данные-восстановлены",
                      restored_data["active"] == ["log_b", "log_a", "log_comment", "log_direction",
                                                  "log_long_brand", "log_pending"]
                      and restored_data["restored"] == ["rlog_pending", "rlog_a", "rlog_b"]
                      and restored_data["calls"] == 0, repr(restored_data))

                # --- 7. Данные не изменились и итоговые счётчики ---
                data_after = page.evaluate("""() => ({
                  active: getLogs().map(l => l.id),
                  restored: state.restoredShifts[0].logs.map(l => l.id),
                  stateIds: state.logs.map(l => l.id),
                  calls: window.__submitCalls.length,
                  shiftId: state.shift && state.shift.id})""")
                check(failures, "данные/не-изменились",
                      data_after["active"] == ["log_b", "log_a", "log_comment", "log_direction",
                                               "log_long_brand", "log_pending"]
                      and data_after["restored"] == ["rlog_pending", "rlog_a", "rlog_b"]
                      and data_after["shiftId"] == "s" and data_after["calls"] == 0,
                      repr(data_after))
                check(failures, "ошибки-страницы", not page_errors, repr(page_errors[:5]))
                check(failures, "ошибки-консоли", not console_errors, repr(console_errors[:5]))
                check(failures, "внешние-запросы", not external_requests, repr(external_requests[:5]))
                check(failures, "сорванные-локальные-запросы", not failed_local, repr(failed_local[:5]))
            finally:
                browser.close()
    finally:
        server.shutdown()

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
