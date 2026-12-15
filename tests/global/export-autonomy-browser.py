#!/usr/bin/env python3
"""Аудит 106, №37 FIX1/FIX2: автономные стили офлайн-экспорта PNG/PDF.

Проверяется настоящий Chromium (только headless=True, без DISPLAY и
WAYLAND_DISPLAY; окна запрещены) на вымышленной локальной странице и
настоящей локальной библиотеке html2pdf. Сервер только 127.0.0.1; до
навигации в контексте разрешён только точный локальный origin, внешние
запросы блокируются и учитываются. Запросы из дочернего документа
(iframe.html2canvas-container) блокируются и учитываются: именно в нём
старый код повторно тянул @import caveat.css и link[data-tabel-v2-css]
workspace.css, потому что about:blank iframe не управляется service worker.

Что доказывается:
  * html2pdf не загружен на старте и поднимается настоящим
    __wtLazy.load('export');
  * .toCanvas(), .toImg() и outputPdf('datauristring') проходят без единого
    запроса из дочернего документа и без ошибок консоли/страницы;
  * в клоне html2canvas нет @import caveat.css и link[data-tabel-v2-css];
    оба начертания Caveat (400 и 700) доступны и загружены из data-URL;
    media, позиция и [data-tabel-v2-css] у стиля workspace сохранены;
  * позднее появление workspace.css (после первой выгрузки, при уже
    загруженном html2pdf) и повторные выгрузки работают так же;
  * параллельные выгрузки не портят друг друга; ошибка выгрузки
    восстанавливает основную страницу, следующий повтор успешен;
  * после выгрузок нет лишних iframe/overlay/временных стилей, каскад и
    видимость основной страницы прежние, html2pdf повторно не скачивается;
  * 0 внешних запросов, 0 ошибок страницы/консоли, 0 сорванных локальных
    запросов (кроме заблокированных дочерних, которых в GREEN нет).

Режимы (не смешиваются):
  * --source (по умолчанию) — актуальные исходники working-test/source,
    страница собирается в памяти из shell.html и modules.json, без сборки;
  * --from <каталог> — копия working-test/source для RED (как --source);
  * --built --root <каталог> — собранная страница как есть (без подмен).

Запуск:
  env -u DISPLAY -u WAYLAND_DISPLAY -u XAUTHORITY \
    PATH=/home/iluxa/.hermes/tools/node-26.12.1-linux-x64/bin:$PATH \
    python3 tests/global/export-autonomy-browser.py --source --json report.json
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
import time
import urllib.parse
from html.parser import HTMLParser
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "working-test"
SOURCE = APP / "source"
PAGE_PATH = "/index-working-test.html"
API_LIST = {
    "format": "samosval-bugs", "version": 1, "source": "ubuntu",
    "worker": {"alive": True, "lastRunAt": None, "note": None},
    "counts": {}, "categories": {}, "reports": [], "stats": {},
}


def api_payload(path):
    if path == "/api/v1/chat":
        return {"messages": [], "unread": 0, "pushPublicKey": "", "pushDead": False}
    if path == "/api/v1/bugs":
        return API_LIST
    if path == "/api/v1/bugs/batches":
        return {"batches": [], "pending": []}
    if path == "/api/v1/bugs/events":
        return {"format": "samosval-bug-events", "version": 1, "events": []}
    if path == "/api/v1/bugs/plan":
        return {"counts": {}, "items": []}
    if path == "/api/v1/bugs/service":
        return {"paused": False, "pausedAt": None, "pausedBy": None, "note": None}
    if path == "/api/v1/bugs/quarantine":
        return {"counts": {"quarantined": 0}, "items": []}
    if path == "/api/v1/bugs/run":
        return {"active": None, "next": None, "ready": 0, "last": None, "paused": False}
    if path == "/api/v1/bugs/releases/rollback":
        return {"active": None, "last": None}
    if path == "/version.json":
        return {"version": "1.17.107", "build": "0000000000000000"}
    return {"ok": True}


def module_body(module, src_dir):
    if "parts" in module:
        out = []
        for part in module["parts"]:
            if "text" in part:
                out.append(part["text"])
            else:
                out.append((src_dir / part["source"]).read_text(encoding="utf-8"))
        return "".join(out)
    return "".join((src_dir / p).read_text(encoding="utf-8") for p in module["sources"])


def source_page(src_dir):
    """Собрать страницу в памяти из shell.html и modules.json (без сборки)."""
    src_dir = Path(src_dir)
    html = (src_dir / "shell.html").read_text(encoding="utf-8")
    spec = json.loads((APP / "modules.json").read_text(encoding="utf-8"))
    digests = []
    for module in spec.get("modules", []):
        name = module["name"]
        body = module_body(module, src_dir)
        raw = body.encode("utf-8")
        digests.append({"name": name, "kind": module["kind"],
                        "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)})
        attrs = module.get("attributes", "")
        if module["kind"] == "style":
            if "</style" in body.lower():
                raise SystemExit("в %s есть </style" % name)
            tag = "<style" + attrs + ">" + body + "</style>"
        else:
            if "data-wt-lazy" in attrs:
                # Ленивые группы в тесте не открываются; тег-заглушка с
                # настоящим исходником на случай, если группа понадобится.
                first = module["sources"][0]
                tag = '<script' + attrs + ' src="./working-test/source/' + first + '"></script>'
            else:
                if "</script" in body.lower():
                    raise SystemExit("в %s есть </script" % name)
                tag = "<script" + attrs + ">" + body + "</script>"
        marker = "<!-- TEST-MODULE:" + name + " -->"
        if marker not in html:
            raise SystemExit("в shell.html нет метки " + marker)
        html = html.replace(marker, tag, 1)
    if re.search(r"<!-- TEST-MODULE:", html):
        raise SystemExit("остались незаменённые метки TEST-MODULE")
    return html, digests


class _LazyScriptParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.tags = []

    def handle_starttag(self, tag, attrs):
        if tag != "script":
            return
        data = {k.lower(): (v or "") for k, v in attrs}
        if "data-wt-lazy" in data:
            self.tags.append(data)

    handle_startendtag = handle_starttag


def extract_lazy_script_src(html, group):
    """Точный src тега-заглушки data-wt-lazy=<group> в реально отдаваемой странице."""
    parser = _LazyScriptParser()
    parser.feed(html)
    found = [t for t in parser.tags if t.get("data-wt-lazy") == group]
    if len(found) != 1:
        raise SystemExit("ожидался ровно один тег data-wt-lazy=%r, найдено %d" % (group, len(found)))
    tag = found[0]
    if tag.get("type") != "text/plain":
        raise SystemExit("тег data-wt-lazy=%r не заглушка text/plain: %r" % (group, tag.get("type")))
    src = tag.get("src", "")
    if not src:
        raise SystemExit("у тега data-wt-lazy=%r нет src" % group)
    return src


def lazy_module_spec(group):
    spec = json.loads((APP / "modules.json").read_text(encoding="utf-8"))
    pat = re.compile(r'(?<![-\w])data-wt-lazy="' + re.escape(group) + r'"')
    found = [m for m in spec.get("modules", [])
             if m.get("kind") == "script" and pat.search(m.get("attributes", ""))]
    if len(found) != 1:
        raise SystemExit("в modules.json ожидался один модуль data-wt-lazy=%r, найдено %d"
                         % (group, len(found)))
    return found[0]


def src_to_path(src):
    if not src.startswith("./"):
        raise SystemExit("ссылка на ресурс должна начинаться с ./: " + src)
    return "/" + src[2:]


def make_handler(page_override=None, root=None, from_base=None):
    serve_root = Path(root) if root else ROOT
    from_base = Path(from_base).resolve() if from_base else None

    def mapped_file(path):
        if from_base is None:
            return None
        if path.startswith("/working-test/source/"):
            candidate = from_base / path[len("/working-test/source/"):]
            if candidate.is_file():
                return candidate
        if path.startswith("/working-test/tabel-v2/"):
            candidate = from_base.parent / "tabel-v2" / path[len("/working-test/tabel-v2/"):]
            if candidate.is_file():
                return candidate
        return None

    class Handler(http.server.SimpleHTTPRequestHandler):
        extensions_map = {
            **http.server.SimpleHTTPRequestHandler.extensions_map,
            ".js": "text/javascript", ".mjs": "text/javascript",
            ".css": "text/css", ".json": "application/json",
            ".html": "text/html; charset=utf-8", ".svg": "image/svg+xml",
            ".webmanifest": "application/manifest+json", ".ttf": "font/ttf",
        }

        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(serve_root), **kw)

        def log_message(self, *a):
            pass

        def end_headers(self):
            self.send_header("Cache-Control", "no-store")
            super().end_headers()

        def do_GET(self):
            path, _, query = self.path.partition("?")
            mapped = mapped_file(path)
            if mapped is not None:
                body = mapped.read_bytes()
                self.send_response(200)
                ctype = "text/javascript; charset=utf-8" if path.endswith((".js", ".mjs")) else "text/css; charset=utf-8"
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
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


EXPORT_HELPERS = r"""() => {
  window.__wtFix1 = {};
  window.__wtFix1.makeHost = () => {
    let host = document.getElementById('wt-export-probe');
    if (host) host.remove();
    host = document.createElement('div');
    host.id = 'wt-export-probe';
    host.style.cssText = 'position:fixed;left:-10000px;top:0;width:600px;background:#fff;color:#000;padding:8px;';
    host.innerHTML =
      '<div><span id="wt-probe-400" style="display:inline-block;font-family:Caveat;font-weight:400;font-size:24px;line-height:30px;">Проба 400</span></div>' +
      '<div><span id="wt-probe-700" style="display:inline-block;font-family:Caveat;font-weight:700;font-size:24px;line-height:30px;">Проба 700</span></div>' +
      '<div><span id="wt-probe-fallback" style="display:inline-block;font-family:sans-serif;font-weight:400;font-size:24px;line-height:30px;">Проба 400</span></div>' +
      '<div id="wt-probe-ws" class="tn" style="font-size:14px;">Стиль табеля</div>';
    document.body.append(host);
    return host;
  };
  window.__wtFix1.parentState = () => {
    const host = document.getElementById('wt-export-probe');
    const wsLink = document.querySelector('link[data-tabel-v2-css]');
    const wsStyle = document.querySelector('style[data-tabel-v2-css]');
    const ws = wsStyle || wsLink;
    const styles = Array.from(document.querySelectorAll('style'));
    let caveatImport = 0;
    let caveatFontFaces = 0;
    let caveatDataFaces = 0;
    let caveatImportText = null;
    for (const st of styles) {
      let rules = [];
      try { rules = Array.from(st.sheet ? st.sheet.cssRules : []); } catch (_) {}
      for (const r of rules) {
        if (r.type === 3 && /caveat\.css/i.test(r.href || '')) {
          caveatImport += 1;
          if (!caveatImportText) caveatImportText = String(r.cssText || '').slice(0, 120);
        }
        if (r.type === 5) {
          const txt = String(r.cssText || '');
          if (/Caveat/i.test(txt)) {
            caveatFontFaces += 1;
            if (/url\(["']?data:/i.test(txt)) caveatDataFaces += 1;
          }
        }
      }
    }
    const wsProbe = host ? host.querySelector('#wt-probe-ws') : null;
    const wsCs = wsProbe ? getComputedStyle(wsProbe) : null;
    let wsRules = 0;
    let wsRuleCount = 0;
    let wsMediaRules = 0;
    const wsSheet = wsStyle ? wsStyle.sheet : (wsLink ? wsLink.sheet : null);
    if (wsSheet) {
      try {
        const rs = Array.from(wsSheet.cssRules || []);
        wsRuleCount = rs.length;
        wsMediaRules = rs.filter(r => r.type === 4).length;
      } catch (_) {}
    }
    if (wsStyle) wsRules = wsStyle.textContent.length;
    else if (wsLink && wsLink.sheet) {
      try { wsRules = wsLink.sheet.cssRules.length; } catch (_) { wsRules = 0; }
    }
    const headSheets = Array.from(document.head.children).filter(el =>
      el.tagName === 'STYLE' || (el.tagName === 'LINK' && /stylesheet/i.test(el.getAttribute('rel') || '')));
    return {
      html2pdf: typeof window.html2pdf,
      lazyState: window.__wtLazy ? window.__wtLazy.state('export') : null,
      wsLink: !!wsLink,
      wsStyle: !!wsStyle,
      wsMedia: ws ? ws.getAttribute('media') : null,
      wsIndex: ws ? Array.from(document.head.children).indexOf(ws) : -1,
      wsOrder: ws ? headSheets.indexOf(ws) : -1,
      wsRules: wsRules,
      wsRuleCount: wsRuleCount,
      wsMediaRules: wsMediaRules,
      wsFontFamily: wsCs ? wsCs.fontFamily : null,
      wsColorScheme: wsCs ? wsCs.colorScheme : null,
      wsColor: wsCs ? wsCs.color : null,
      wsVisibility: wsCs ? wsCs.visibility : null,
      wsDisplay: wsCs ? wsCs.display : null,
      caveatImport: caveatImport,
      caveatImportText: caveatImportText,
      caveatFontFaces: caveatFontFaces,
      caveatDataFaces: caveatDataFaces,
      styleCount: styles.length,
      sheetCount: document.styleSheets.length,
      iframes: document.querySelectorAll('iframe.html2canvas-container').length,
      overlays: document.querySelectorAll('.html2pdf__overlay').length,
      dialogs: document.querySelectorAll('dialog.tn').length,
      tempStyles: document.querySelectorAll('style[data-wt-export-autonomy]').length,
      probe400Width: host ? host.querySelector('#wt-probe-400').getBoundingClientRect().width : null,
      probe700Width: host ? host.querySelector('#wt-probe-700').getBoundingClientRect().width : null,
      fallbackWidth: host ? host.querySelector('#wt-probe-fallback').getBoundingClientRect().width : null,
      font400: document.fonts ? document.fonts.check('400 24px Caveat') : null,
      font700: document.fonts ? document.fonts.check('700 24px Caveat') : null,
      faces: document.fonts ? Array.from(document.fonts).filter(f => /Caveat/i.test(f.family))
        .map(f => ({family: f.family, weight: f.weight, status: f.status})) : [],
    };
  };
  window.__wtFix1.options = (extra) => {
    const W = Math.max(window.innerWidth, 600);
    const H = Math.max(window.innerHeight, 200);
    const opts = {
      margin: 0,
      html2canvas: {
        scale: 1, logging: false, backgroundColor: '#ffffff',
        width: 600, height: 200, windowWidth: W, windowHeight: H
      },
      jsPDF: { unit: 'px', format: 'a4' }
    };
    if (extra) opts.html2canvas = Object.assign(opts.html2canvas, extra);
    return opts;
  };
  window.__wtFix1.exportOne = async (kind, extra) => {
    const host = document.getElementById('wt-export-probe');
    const opts = window.__wtFix1.options(extra);
    if (kind === 'canvas') {
      const c = await window.html2pdf().set(opts).from(host).toCanvas().get('canvas');
      return {ok: true, w: c.width, h: c.height, data: c.toDataURL('image/png').length};
    }
    if (kind === 'img') {
      const img = await window.html2pdf().set(opts).from(host).toImg().get('img');
      return {ok: true, w: img.width, h: img.height, len: String(img.src).length};
    }
    if (kind === 'pdf') {
      const pdf = String(await window.html2pdf().set(opts).from(host).outputPdf('datauristring'));
      return {ok: true, head: pdf.slice(0, 30), len: pdf.length};
    }
    throw new Error('unknown kind ' + kind);
  };
  window.__wtFix1.cloneProbe = () => {
    if (!window.__wtFix1.cloneInfo) window.__wtFix1.cloneInfo = [];
    return {
      onclone: function (doc) {
        try {
          const styles = Array.from(doc.querySelectorAll('style'));
          let caveatImport = 0;
          let caveatFontFaces = [];
          let dataFontFaces = 0;
          for (const st of styles) {
            let rules = [];
            try { rules = Array.from(st.sheet ? st.sheet.cssRules : []); } catch (_) {}
            for (const r of rules) {
              if (r.type === 3 && /caveat\.css/i.test(r.href || '')) caveatImport += 1;
              if (r.type === 5) {
                const txt = r.cssText || '';
                if (/Caveat/i.test(txt)) {
                  caveatFontFaces.push(txt.slice(0, 160));
                  if (/url\(["']?data:/i.test(txt)) dataFontFaces += 1;
                }
              }
            }
          }
          const wsStyle = doc.querySelector('style[data-tabel-v2-css]');
          const wsLink = doc.querySelector('link[data-tabel-v2-css]');
          const wsEl = wsStyle || wsLink;
          const wsIdx = wsEl ? Array.from(doc.head.children).indexOf(wsEl) : -1;
          const headSheets = Array.from(doc.head.children).filter(el =>
            el.tagName === 'STYLE' || (el.tagName === 'LINK' && /stylesheet/i.test(el.getAttribute('rel') || '')));
          const wsOrder = wsEl ? headSheets.indexOf(wsEl) : -1;
          const faces = doc.fonts ? Array.from(doc.fonts).filter(f => /Caveat/i.test(f.family))
            .map(f => ({family: f.family, weight: f.weight, status: f.status})) : [];
          const font400 = doc.fonts ? doc.fonts.check('400 24px Caveat') : null;
          const font700 = doc.fonts ? doc.fonts.check('700 24px Caveat') : null;
          const probe = doc.getElementById('wt-export-probe');
          const p400 = probe ? probe.querySelector('#wt-probe-400') : null;
          const p700 = probe ? probe.querySelector('#wt-probe-700') : null;
          const pFallback = probe ? probe.querySelector('#wt-probe-fallback') : null;
          const pWs = probe ? probe.querySelector('#wt-probe-ws') : null;
          const wsCs = pWs && pWs.ownerDocument.defaultView ? pWs.ownerDocument.defaultView.getComputedStyle(pWs) : null;
          const entry = {
            wsStyle: !!wsStyle,
            wsLink: !!wsLink,
            wsMedia: wsStyle ? wsStyle.getAttribute('media') : null,
            wsIndex: wsIdx,
            wsOrder: wsOrder,
            wsRulesText: wsStyle ? wsStyle.textContent.length : 0,
            wsRuleCount: wsStyle && wsStyle.sheet
              ? (() => { try { return wsStyle.sheet.cssRules.length; } catch (_) { return 0; } })() : 0,
            wsMediaRules: wsStyle && wsStyle.sheet
              ? (() => { try { return Array.from(wsStyle.sheet.cssRules).filter(r => r.type === 4).length; } catch (_) { return 0; } })() : 0,
            wsFontFamily: wsCs ? wsCs.fontFamily : null,
            wsColorScheme: wsCs ? wsCs.colorScheme : null,
            wsColor: wsCs ? wsCs.color : null,
            wsVisibility: wsCs ? wsCs.visibility : null,
            wsDisplay: wsCs ? wsCs.display : null,
            caveatImport: caveatImport,
            caveatFontFaces: caveatFontFaces.length,
            dataFontFaces: dataFontFaces,
            faces: faces,
            font400: font400,
            font700: font700,
            probe400Width: p400 ? p400.getBoundingClientRect().width : null,
            probe700Width: p700 ? p700.getBoundingClientRect().width : null,
            fallbackWidth: pFallback ? pFallback.getBoundingClientRect().width : null,
          };
          window.__wtFix1.cloneInfo.push(entry);
          // Чужой onclone (как в bug-report.js) обязан остаться рабочим:
          // добавляем свой стиль в клон и убеждаемся, что он там есть.
          const own = doc.createElement('style');
          own.textContent = '*,*::before,*::after{animation:none!important;transition:none!important}';
          (doc.head || doc.documentElement).appendChild(own);
          entry.hasOwnStyle = Array.from(doc.querySelectorAll('style'))
            .some(s => /animation:none/.test(s.textContent || ''));
        } catch (e) {
          window.__wtFix1.cloneInfo.push({error: String(e && e.message || e)});
        }
      }
    };
  };
  window.__wtFix1.makeSheet = () => ({
    name: 'Смена',
    rows: 4, cols: 3,
    widths: {0: 120, 1: 120, 2: 120},
    heights: {0: 30, 1: 27, 2: 27, 3: 27},
    merges: [],
    cells: {
      A1: {raw: 'Наименование'}, B1: {raw: 'План'}, C1: {raw: 'Факт'},
      A2: {raw: 'Самосвал 1'}, B2: {raw: '10'}, C2: {raw: '8', style: {fontWeight: '700'}},
      A3: {raw: 'Самосвал 2'}, B3: {raw: '12'}, C3: {raw: '=B3*2'}
    }
  });
  window.__wtFix1.installLazyEventLog = () => {
    if (window.__wtFix1.__lazyLogInstalled) return true;
    window.__wtFix1.__lazyLogInstalled = true;
    window.__wtFix1.lazyEvents = [];
    document.addEventListener('wt-lazy-loaded', function (e) {
      window.__wtFix1.lazyEvents.push({type: 'loaded', group: e && e.detail && e.detail.group});
    });
    document.addEventListener('wt-lazy-failed', function (e) {
      const err = e && e.detail && e.detail.error;
      window.__wtFix1.lazyEvents.push({
        type: 'failed',
        group: e && e.detail && e.detail.group,
        error: String(err && err.message || err || '')
      });
    });
    return true;
  };
  window.__wtFix1.lazyEventsFor = (group) => (window.__wtFix1.lazyEvents || []).filter(e => e.group === group);
  window.__wtFix1.scriptTagsFor = (src) => {
    const all = Array.from(document.querySelectorAll('script[src]'))
      .filter(s => s.getAttribute('src') === src);
    return {
      total: all.length,
      placeholders: all.filter(s => s.type === 'text/plain').length,
      real: all.filter(s => s.type !== 'text/plain').length,
      done: all.filter(s => s.type === 'text/plain' && s.getAttribute('data-wt-lazy-done') === '1').length
    };
  };
  window.__wtFix1.addWorkspaceLink = async () => {
    let l = document.querySelector('link[data-tabel-v2-css]');
    if (!l) {
      l = document.createElement('link');
      l.rel = 'stylesheet';
      l.href = new URL('./working-test/tabel-v2/workspace.css', document.baseURI).href;
      l.dataset.tabelV2Css = '';
      document.head.append(l);
    }
    l.media = 'screen';
    await new Promise((resolve, reject) => {
      const started = Date.now();
      const tick = () => {
        try {
          if (l.sheet && l.sheet.cssRules && l.sheet.cssRules.length) return resolve(true);
        } catch (_) {}
        if (Date.now() - started > 5000) return reject(new Error('workspace.css не загрузился'));
        setTimeout(tick, 25);
      };
      tick();
    });
    let rules = 0;
    try { rules = l.sheet.cssRules.length; } catch (_) {}
    return {wsLink: !!document.querySelector('link[data-tabel-v2-css]'), rules: rules};
  };
  window.__wtFix1.lazySuccessProbe = async (group, src) => {
    const before = window.__wtFix1.scriptTagsFor(src);
    const eventsBefore = window.__wtFix1.lazyEventsFor(group).length;
    const a = window.__wtLazy.load(group);
    const b = window.__wtLazy.load(group);
    const sameWhileLoading = a === b;
    const results = await Promise.all([a, b]);
    const c = window.__wtLazy.load(group);
    const sameAfterLoaded = c === a;
    const results3 = await Promise.all([a, b, c]);
    return {
      sameWhileLoading: sameWhileLoading,
      sameAfterLoaded: sameAfterLoaded,
      results: results3,
      state: window.__wtLazy.state(group),
      tagsBefore: before,
      tags: window.__wtFix1.scriptTagsFor(src),
      events: window.__wtFix1.lazyEventsFor(group).slice(eventsBefore),
      html2pdf: typeof window.html2pdf,
      wrapped: !!(window.html2pdf && window.html2pdf.Worker
        && window.html2pdf.Worker.prototype.toCanvas
        && window.html2pdf.Worker.prototype.toCanvas.__wtExportAutonomy)
    };
  };
  window.__wtFix1.lazyFailProbe = async (group, src) => {
    const eventsBefore = window.__wtFix1.lazyEventsFor(group).length;
    const a = window.__wtLazy.load(group);
    const b = window.__wtLazy.load(group);
    const sameWhileLoading = a === b;
    const settle = p => p.then(
      v => ({ok: true, value: v}),
      e => ({ok: false, error: String(e && e.message || e)})
    );
    const settled = await Promise.all([settle(a), settle(b)]);
    return {
      sameWhileLoading: sameWhileLoading,
      settled: settled,
      state: window.__wtLazy.state(group),
      tags: window.__wtFix1.scriptTagsFor(src),
      events: window.__wtFix1.lazyEventsFor(group).slice(eventsBefore)
    };
  };
  window.__wtFix1.lazyRetryProbe = async (group, src) => {
    const eventsBefore = window.__wtFix1.lazyEventsFor(group).length;
    const p = window.__wtLazy.load(group);
    const value = await p;
    const again = window.__wtLazy.load(group);
    return {
      value: value,
      sameRetry: again === p,
      state: window.__wtLazy.state(group),
      tags: window.__wtFix1.scriptTagsFor(src),
      events: window.__wtFix1.lazyEventsFor(group).slice(eventsBefore)
    };
  };
  window.__wtFix1.preloadHtml2pdf = async () => {
    const src = new URL('./working-test/vendor/html2pdf-0.10.1.bundle.min.js', document.baseURI).href;
    await new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = () => resolve(true);
      s.onerror = () => reject(new Error('не удалось предзагрузить html2pdf'));
      document.head.append(s);
    });
    return {
      html2pdf: typeof window.html2pdf,
      wrapped: !!(window.html2pdf && window.html2pdf.Worker
        && window.html2pdf.Worker.prototype.toCanvas
        && window.html2pdf.Worker.prototype.toCanvas.__wtExportAutonomy)
    };
  };
  window.__wtFix1.loadFailProbe = async () => {
    window.__wtFix1.cloneInfo = [];
    let loadError = null;
    try {
      await window.__wtLazy.load('export');
    } catch (e) {
      loadError = String(e && e.message || e);
    }
    const stateAfterFail = window.__wtFix1.parentState();
    const wrappedAfterFail = !!(window.html2pdf && window.html2pdf.Worker
      && window.html2pdf.Worker.prototype.toCanvas
      && window.html2pdf.Worker.prototype.toCanvas.__wtExportAutonomy);
    let thrown = null;
    let result = null;
    try {
      const probe = window.__wtFix1.cloneProbe();
      result = await window.__wtFix1.exportOne('canvas', probe);
    } catch (e) {
      thrown = String(e && e.message || e);
    }
    return {
      loadError: loadError,
      wrappedAfterFail: wrappedAfterFail,
      stateAfterFail: stateAfterFail,
      thrown: thrown,
      result: result,
      clones: window.__wtFix1.cloneInfo || [],
      state: window.__wtFix1.parentState(),
      events: window.__wtFix1.lazyEventsFor('export')
    };
  };
  window.__wtFix1.runPreparePdf = async () => {
    const mod = await import(new URL('./working-test/tabel-v2/pdf-transfer.mjs', document.baseURI).href);
    await mod.preparePdf(window.__wtFix1.makeSheet());
    const dialogs = Array.from(document.querySelectorAll('dialog.tn'))
      .filter(d => d.querySelector('[data-pdf-status]'));
    const el = dialogs[dialogs.length - 1] || null;
    return {
      found: !!el,
      status: el ? el.querySelector('[data-pdf-status]').textContent : null,
      download: !!(el && el.querySelector('[data-action=download-pdf]')),
      share: !!(el && el.querySelector('[data-action=share-pdf]')),
      dialogs: dialogs.length,
      lazyState: window.__wtLazy ? window.__wtLazy.state('export') : null,
      lazyEvents: (window.__wtFix1.lazyEvents || []).slice(),
      html2pdf: typeof window.html2pdf,
      wrapped: !!(window.html2pdf && window.html2pdf.Worker
        && window.html2pdf.Worker.prototype.toCanvas
        && window.html2pdf.Worker.prototype.toCanvas.__wtExportAutonomy),
      state: window.__wtFix1.parentState()
    };
  };
  window.__wtFix1.clickPdfDownload = async () => {
    const dialogs = Array.from(document.querySelectorAll('dialog.tn'))
      .filter(d => d.querySelector('[data-pdf-status]'));
    const el = dialogs[dialogs.length - 1];
    const btn = el && el.querySelector('[data-action=download-pdf]');
    if (!btn) throw new Error('нет кнопки скачивания PDF');
    let captured = null;
    let anchorName = null;
    const origCreate = URL.createObjectURL;
    const origClick = HTMLAnchorElement.prototype.click;
    URL.createObjectURL = function (blob) {
      captured = blob;
      return origCreate.call(URL, blob);
    };
    HTMLAnchorElement.prototype.click = function () {
      if (this.download) anchorName = this.download;
      return undefined;
    };
    try {
      btn.click();
    } finally {
      URL.createObjectURL = origCreate;
      HTMLAnchorElement.prototype.click = origClick;
    }
    let head = null;
    let size = 0;
    let type = null;
    let error = null;
    if (captured) {
      try {
        type = captured.type;
        size = captured.size;
        const buf = await captured.slice(0, 8).arrayBuffer();
        head = new TextDecoder().decode(new Uint8Array(buf));
      } catch (e) {
        error = String(e && e.message || e);
      }
    }
    return {captured: !!captured, name: anchorName, type: type, size: size, head: head, error: error};
  };
  window.__wtFix1.closeDialogs = () => {
    document.querySelectorAll('dialog.tn').forEach(d => {
      try { d.close(); } catch (_) {}
      if (d.parentNode) d.parentNode.removeChild(d);
    });
    return document.querySelectorAll('dialog.tn').length;
  };
  window.__wtFix1.sharedOptionsProbe = () => {
    const host = document.getElementById('wt-export-probe');
    const h2c = {
      scale: 1, logging: false, backgroundColor: '#ffffff',
      width: 600, height: 200,
      windowWidth: Math.max(window.innerWidth, 600),
      windowHeight: Math.max(window.innerHeight, 200)
    };
    const shared = {margin: 0, html2canvas: h2c, jsPDF: {unit: 'px', format: 'a4'}};
    const calls = [];
    const userOnclone = function () {
      calls.push({
        selfIsCtx: this === window.__wtFix1.sharedCtx,
        argCount: arguments.length,
        hasExtra: arguments[1] === 'probe-extra',
        hasDoc: !!(arguments[0] && arguments[0].querySelectorAll),
        h2cFlag: h2c.__wtExportAutonomyWrapped === true,
        fnFlag: !!(h2c.onclone && h2c.onclone.__wtExportAutonomyWrapped)
      });
      return 'user-onclone-result';
    };
    h2c.onclone = userOnclone;
    window.__wtFix1.shared = {host, h2c, shared, calls, userOnclone};
    return true;
  };
  window.__wtFix1.exportWithShared = async () => {
    const s = window.__wtFix1.shared;
    const first = await window.html2pdf().set(s.shared).from(s.host).toCanvas().get('canvas');
    const callsAfterFirst = s.calls.length;
    const oncloneAfterFirst = s.h2c.onclone;
    const h2cFlagAfterFirst = s.h2c.__wtExportAutonomyWrapped === true;
    const second = await window.html2pdf().set(s.shared).from(s.host).toCanvas().get('canvas');
    const callsAfterSecond = s.calls.length;
    const oncloneAfterSecond = s.h2c.onclone;
    return {
      w1: first.width, h1: first.height, w2: second.width, h2: second.height,
      callsAfterFirst: callsAfterFirst, callsAfterSecond: callsAfterSecond,
      calls: s.calls.slice(),
      sameOnclone: oncloneAfterFirst === oncloneAfterSecond,
      h2cFlagAfterFirst: h2cFlagAfterFirst,
      h2cFlag: s.h2c.__wtExportAutonomyWrapped === true,
      fnFlag: !!(s.h2c.onclone && s.h2c.onclone.__wtExportAutonomyWrapped),
      onclone: s.h2c.onclone
    };
  };
  window.__wtFix1.callWrappedOnclone = async () => {
    const s = window.__wtFix1.shared;
    const ctx = {probeContext: true};
    window.__wtFix1.sharedCtx = ctx;
    const doc = document.implementation.createHTMLDocument('probe-clone');
    const ret = await s.h2c.onclone.call(ctx, doc, 'probe-extra');
    return {ret: ret, last: s.calls[s.calls.length - 1], calls: s.calls.slice()};
  };
  return true;
}"""


def check(failures, name, ok, message=""):
    if not ok:
        text = name + (": " + message if message else "")
        failures.append(text)
        print("  FAIL:", text, flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--built", action="store_true", help="собранная страница без подмен (только поставка через --root)")
    parser.add_argument("--source", action="store_true", help="актуальные исходники (режим по умолчанию)")
    parser.add_argument("--from", dest="from_dir", default=None,
                        help="каталог копии working-test/source для RED (как --source); соседний tabel-v2/pdf-transfer.mjs тоже берётся из копии")
    parser.add_argument("--root", default=None,
                        help="корень собранной страницы для --built (только поставка, не рабочее дерево)")
    parser.add_argument("--headless", action="store_true", help="без окна (режим всегда headless=True)")
    parser.add_argument("--chromium", default=None, help="путь к исполняемому файлу Chromium")
    parser.add_argument("--json", default=None, help="файл отчёта JSON")
    parser.add_argument("--control-page2-error", action="store_true",
                        help="только отрицательный контроль: задать сбой на второй странице (ожидается отказ)")
    args = parser.parse_args()

    if args.built and (args.source or args.from_dir):
        raise SystemExit("--built несовместим с --source/--from")
    if args.built and not args.root:
        raise SystemExit("--built требует --root с каталогом поставки")
    if os.environ.get("DISPLAY") is not None or os.environ.get("WAYLAND_DISPLAY") is not None:
        raise SystemExit("запрещённые DISPLAY/WAYLAND_DISPLAY в окружении: окна и :99 запрещены")
    use_source = not args.built

    page_override = None
    digests = []
    base = None
    from_base = None
    manifest_assets = None
    if use_source:
        base = Path(args.from_dir).resolve() if args.from_dir else SOURCE
        if not (base / "shell.html").is_file():
            raise SystemExit("нет shell.html в " + str(base))
        page_override, digests = source_page(base)
        print("РЕЖИМ: исходники %s (собрано в памяти: %d модулей)" % (base, len(digests)))
        for d in digests:
            if d["name"] in ("core", "style-04", "direction-ui", "paper-viewer", "bug-report"):
                print("  ИСТОЧНИК: %-14s sha256=%s %d байт" % (d["name"], d["sha256"], d["bytes"]))
        serve_root = ROOT
        from_base = base
        if args.from_dir:
            pdf_transfer_path = base.parent / "tabel-v2" / "pdf-transfer.mjs"
        else:
            pdf_transfer_path = APP / "tabel-v2" / "pdf-transfer.mjs"
    else:
        serve_root = Path(args.root).resolve()
        if serve_root == ROOT:
            raise SystemExit("--built на рабочем дереве запрещён: укажите поставку через --root")
        if not (serve_root / "index-working-test.html").is_file():
            raise SystemExit("нет index-working-test.html в " + str(serve_root))
        print("РЕЖИМ: собранная страница как есть: %s" % serve_root)
        pdf_transfer_path = serve_root / "working-test" / "tabel-v2" / "pdf-transfer.mjs"

    if not pdf_transfer_path.is_file():
        raise SystemExit("нет pdf-transfer.mjs: " + str(pdf_transfer_path))
    pdf_transfer_bytes = pdf_transfer_path.read_bytes()
    pdf_transfer_sha = hashlib.sha256(pdf_transfer_bytes).hexdigest()
    print("PDF-TRANSFER: %s sha256=%s %d байт" % (pdf_transfer_path, pdf_transfer_sha, len(pdf_transfer_bytes)))

    # Точные ссылки текущего режима берутся из реально отдаваемой страницы:
    # без вшитого build, подмены модуля и поиска по части имени.
    served_html = (page_override if use_source
                   else (serve_root / "index-working-test.html").read_text(encoding="utf-8"))
    hist_src = extract_lazy_script_src(served_html, "history")
    exp_src = extract_lazy_script_src(served_html, "export")
    hist_mod = lazy_module_spec("history")
    if use_source:
        sources = hist_mod.get("sources") or []
        if "parts" in hist_mod or len(sources) != 1:
            raise SystemExit("модуль history в modules.json должен иметь один исходник")
        expected_hist_src = "./working-test/source/" + sources[0]
        if hist_src != expected_hist_src:
            raise SystemExit("ссылка history %r не совпала с modules.json %r"
                             % (hist_src, expected_hist_src))
        hist_file = (base if args.from_dir else SOURCE) / sources[0]
        if not hist_file.is_file():
            raise SystemExit("нет исходника history: " + str(hist_file))
        exp_file = serve_root / exp_src[2:] if exp_src.startswith("./") else None
        if exp_file is None or not exp_file.is_file():
            raise SystemExit("нет файла export по ссылке страницы: " + exp_src)
        hist_source_note = "modules.json и реальный тег страницы"
    else:
        version = json.loads((serve_root / "version.json").read_text(encoding="utf-8"))
        build_id = version.get("build")
        if not isinstance(build_id, str) or not re.fullmatch(r"[0-9a-f]{16}", build_id):
            raise SystemExit("неверный build в version.json: %r" % (build_id,))
        expected_hist_src = "./working-test/build/%s/%s.js" % (build_id, hist_mod["name"])
        if hist_src != expected_hist_src:
            raise SystemExit("ссылка history %r не совпала с ожидаемой для build %s: %r"
                             % (hist_src, build_id, expected_hist_src))
        manifest = json.loads(
            (serve_root / "working-test" / "build-manifest.json").read_text(encoding="utf-8"))
        manifest_assets = manifest.get("assets", [])

        def manifest_file(url):
            found = [a for a in manifest_assets if a.get("url") == url]
            if len(found) != 1:
                raise SystemExit("в манифесте %d записей для %s" % (len(found), url))
            if not url.startswith("./"):
                raise SystemExit("ссылка манифеста должна начинаться с ./: " + url)
            fp = serve_root / url[2:]
            if not fp.is_file():
                raise SystemExit("нет файла по манифесту: " + str(fp))
            digest = hashlib.sha256(fp.read_bytes()).hexdigest()
            if digest != found[0].get("sha256"):
                raise SystemExit("SHA %s не совпал с манифестом: %s != %s"
                                 % (url, digest, found[0].get("sha256")))
            return fp

        hist_file = manifest_file(hist_src)
        exp_file = manifest_file(exp_src)
        pdf_url = "./working-test/tabel-v2/pdf-transfer.mjs"
        pdf_assets = [a for a in manifest_assets if a.get("url") == pdf_url]
        if len(pdf_assets) != 1 or pdf_assets[0].get("sha256") != pdf_transfer_sha:
            raise SystemExit("pdf-transfer.mjs поставки не совпал с манифестом: %s"
                             % pdf_transfer_path)
        hist_source_note = "build-manifest.json и реальный тег страницы"
    hist_bytes = hist_file.read_bytes()
    hist_sha = hashlib.sha256(hist_bytes).hexdigest()
    exp_bytes = exp_file.read_bytes()
    exp_sha = hashlib.sha256(exp_bytes).hexdigest()
    print("HISTORY: %s src=%s sha256=%s %d байт (%s)"
          % (hist_file, hist_src, hist_sha, len(hist_bytes), hist_source_note))
    print("EXPORT-SCRIPT: %s src=%s sha256=%s %d байт"
          % (exp_file, exp_src, exp_sha, len(exp_bytes)))

    server = http.server.ThreadingHTTPServer(
        ("127.0.0.1", 0), make_handler(page_override, serve_root, from_base))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    origin = "http://127.0.0.1:%d" % server.server_port
    page_url = origin + PAGE_PATH + ("?src=1" if use_source else "")

    failures = []
    page_errors = []
    console_errors = []
    request_failed_raw = []
    external_requests = []
    child_requests = []
    html2pdf_requests = []
    all_requests = []
    injected_aborts = []
    page_names = {}
    fail_state = {"path": None, "remaining": 0}
    report = {
        "mode": "built" if args.built else ("from:" + str(args.from_dir) if args.from_dir else "source"),
        "sources": digests,
        "root": str(serve_root),
        "history": {
            "src": hist_src,
            "path": str(hist_file),
            "sha256": hist_sha,
            "bytes": len(hist_bytes),
            "verified_against": hist_source_note,
        },
        "export_script": {
            "src": exp_src,
            "path": str(exp_file),
            "sha256": exp_sha,
            "bytes": len(exp_bytes),
        },
        "pdf_transfer": {
            "path": str(pdf_transfer_path),
            "sha256": pdf_transfer_sha,
            "bytes": len(pdf_transfer_bytes),
        },
        "launch": {"headless": True, "chromium_sandbox": True, "args": [],
                   "service_workers": "block", "viewport": {"width": 393, "height": 852}},
        "loopback": origin,
        "control_page2_error": bool(args.control_page2_error),
    }

    def label_for(req):
        try:
            pg = req.frame.page if req.frame is not None else None
        except Exception:
            pg = None
        return page_names.get(pg, "?")

    def route_request(route_obj):
        req = route_obj.request
        url = req.url
        parsed = urllib.parse.urlparse(url)
        label = label_for(req)
        all_requests.append({"page": label, "url": url, "resource_type": req.resource_type})
        if parsed.scheme in ("data", "blob"):
            route_obj.continue_()
            return
        if parsed.scheme == "http" and parsed.hostname == "127.0.0.1" and parsed.port == server.server_port:
            # Дочерние запросы проверяются ДО разрешения API/версии: iframe
            # html2canvas не должен получать ответы даже на /api/ или version.json.
            try:
                is_main = req.frame is not None and req.frame.parent_frame is None
            except Exception:
                is_main = False
            if not is_main:
                child_requests.append({"page": label, "url": url, "resource_type": req.resource_type})
                route_obj.abort("blockedbyclient")
                return
            if "/vendor/html2pdf-0.10.1.bundle.min.js" in parsed.path:
                html2pdf_requests.append({"page": label, "url": url})
            if fail_state["remaining"] > 0 and fail_state["path"] and parsed.path == fail_state["path"]:
                fail_state["remaining"] -= 1
                injected_aborts.append({"page": label, "url": url,
                                        "path": fail_state["path"],
                                        "errorText": "net::ERR_FAILED"})
                route_obj.abort("failed")
                return
            if parsed.path.startswith("/api/") or parsed.path == "/version.json":
                route_obj.fulfill(status=200, content_type="application/json",
                                  body=json.dumps(api_payload(parsed.path)))
                return
            route_obj.continue_()
            return
        external_requests.append({"page": label, "url": url})
        route_obj.abort()

    def arm_fail(path):
        fail_state["path"] = path
        fail_state["remaining"] = 1

    def disarm_fail():
        fail_state["path"] = None
        fail_state["remaining"] = 0

    def html2pdf_count(page_name):
        return len([r for r in html2pdf_requests if r["page"] == page_name])

    def attach_page_events(pg, name):
        pg.on("pageerror", lambda e, n=name: page_errors.append({"page": n, "message": str(e)}))

        def on_console(m, n=name):
            if m.type != "error":
                return
            loc = {}
            try:
                loc = dict(m.location or {})
            except Exception:
                loc = {}
            console_errors.append({"page": n, "type": m.type, "text": m.text, "location": loc})

        pg.on("console", on_console)

        def on_failed(req, n=name):
            err = ""
            try:
                err = req.failure or ""
            except Exception:
                pass
            request_failed_raw.append({
                "page": n, "url": req.url, "errorText": err,
                "resource_type": req.resource_type
            })

        pg.on("requestfailed", on_failed)

    def new_page(name):
        pg = context.new_page()
        page_names[pg] = name
        attach_page_events(pg, name)
        return pg

    def open_page(name, with_host=True):
        pg = new_page(name)
        pg.goto(page_url, wait_until="domcontentloaded", timeout=30000)
        pg.wait_for_function(
            "() => typeof window.__wtLazy === 'object' && window.__wtLazy"
            " && typeof window.__wtLazy.load === 'function'"
            " && typeof window.switchTab === 'function'",
            timeout=20000)
        pg.evaluate("""async () => {
          if (document.fonts && document.fonts.load) {
            await Promise.all([
              document.fonts.load('400 24px Caveat'),
              document.fonts.load('700 24px Caveat'),
              document.fonts.ready
            ]);
          }
        }""")
        pg.wait_for_function(
            "() => document.fonts && document.fonts.check('400 24px Caveat')"
            " && document.fonts.check('700 24px Caveat')", timeout=15000)
        pg.evaluate(EXPORT_HELPERS)
        pg.evaluate("() => { window.__wtFix1.installLazyEventLog(); %s }" % (
            "window.__wtFix1.makeHost();" if with_host else ""))
        return pg

    def check_pdf_ready(label, info, dl, expect_lazy=True):
        check(failures, label + "/диалог-готов",
              info["found"] is True and info["status"] == "PDF готов"
              and info["download"] is True and info["share"] is True,
              repr({k: info.get(k) for k in ("found", "status", "download", "share", "dialogs")}))
        check(failures, label + "/реальный-pdf",
              dl["captured"] is True and dl["type"] == "application/pdf"
              and dl["size"] > 1000 and str(dl["head"] or "").startswith("%PDF-")
              and dl["name"] == "Смена.pdf", repr(dl))
        if expect_lazy:
            check(failures, label + "/ленивый-export",
                  info["lazyState"] == "loaded" and info["html2pdf"] == "function"
                  and info["wrapped"] is True,
                  repr({k: info.get(k) for k in ("lazyState", "html2pdf", "wrapped")}))
            loaded = [e for e in info["lazyEvents"] if e.get("group") == "export" and e.get("type") == "loaded"]
            check(failures, label + "/событие-wt-lazy-loaded", len(loaded) == 1,
                  repr(info["lazyEvents"]))
        else:
            check(failures, label + "/автономия-фолбэка",
                  info["html2pdf"] == "function" and info["wrapped"] is True,
                  repr({k: info.get(k) for k in ("html2pdf", "wrapped", "lazyState")}))
        st = info["state"]
        check(failures, label + "/страница-подготовлена-и-цела",
              st["wsStyle"] is True and st["wsLink"] is False
              and st["wsMedia"] == "screen" and st["wsRules"] > 0
              and st["wsRuleCount"] >= 300 and st["wsMediaRules"] > 0
              and st["caveatImport"] == 0 and st["caveatDataFaces"] >= 2
              and st["tempStyles"] == 0 and st["iframes"] == 0 and st["overlays"] == 0,
              repr(st))

    def check_png_after(label, png, state_before):
        check(failures, label + "/png-успешен",
              png["r"].get("ok") is True and png["r"].get("w", 0) > 0
              and png["r"].get("h", 0) > 0, repr(png["r"]))
        check(failures, label + "/png-клон-автономен",
              len(png["clones"]) == 1
              and png["clones"][0].get("caveatImport") == 0
              and png["clones"][0].get("wsStyle") is True
              and png["clones"][0].get("wsLink") is False
              and png["clones"][0].get("dataFontFaces", 0) >= 2
              and png["clones"][0].get("hasOwnStyle") is True,
              repr(png["clones"]))
        check(failures, label + "/png-страница-цела",
              png["state"]["wsStyle"] is True and png["state"]["wsLink"] is False
              and png["state"]["wsMedia"] == "screen"
              and png["state"]["caveatImport"] == 0
              and png["state"]["tempStyles"] == 0
              and png["state"]["iframes"] == 0
              and png["state"]["overlays"] == 0, repr(png["state"]))

    try:
        with sync_playwright() as play:
            clean_env = {k: v for k, v in os.environ.items()
                         if k not in ("DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY")}
            browser = play.chromium.launch(executable_path=args.chromium, headless=True,
                                           chromium_sandbox=True, args=[], env=clean_env)
            try:
                context = browser.new_context(viewport={"width": 393, "height": 852},
                                              device_scale_factor=1, service_workers="block")
                context.route("**/*", route_request)

                # ============ Основная страница FIX1 ============
                page = open_page("page1")
                # Ждём штатную фоновую предзагрузку workspace.css, затем
                # убираем ссылку, чтобы проверить её позднее появление.
                page.wait_for_function(
                    "() => { const l = document.querySelector('link[data-tabel-v2-css]');"
                    " return !!(l && l.sheet && l.sheet.cssRules && l.sheet.cssRules.length); }",
                    timeout=8000)
                early = page.evaluate("""() => {
                  const l = document.querySelector('link[data-tabel-v2-css]');
                  const info = window.__wtFix1.parentState();
                  l.remove();
                  return {info, linkCount: document.querySelectorAll('link[data-tabel-v2-css]').length};
                }""")
                check(failures, "старт/html2pdf-не-загружен", early["info"]["html2pdf"] == "undefined",
                      repr(early["info"]["html2pdf"]))
                check(failures, "старт/ленивый-экспорт-ждёт", early["info"]["lazyState"] in ("idle", None),
                      repr(early["info"]["lazyState"]))
                check(failures, "старт/workspace-был-в-каскаде", early["info"]["wsLink"] is True
                      and early["info"]["wsRules"] > 0, repr(early["info"]))
                check(failures, "старт/caveat-@import-на-месте", early["info"]["caveatImport"] >= 1,
                      repr(early["info"]["caveatImportText"]))
                check(failures, "старт/html2pdf-не-скачан",
                      len([u for u in html2pdf_requests if "html2pdf" in u["url"]]) == 0,
                      repr(html2pdf_requests))

                # --- 1. Настоящая отложенная загрузка export ---
                lazy = page.evaluate("""async () => {
                  const before = typeof window.html2pdf;
                  await window.__wtLazy.load('export');
                  return {before, after: typeof window.html2pdf, state: window.__wtLazy.state('export')};
                }""")
                check(failures, "ленивая-загрузка/до", lazy["before"] == "undefined", repr(lazy))
                check(failures, "ленивая-загрузка/после", lazy["after"] == "function"
                      and lazy["state"] == "loaded", repr(lazy))

                # --- 2. Первая выгрузка без workspace.css (только @import) ---
                baseline = page.evaluate("() => window.__wtFix1.parentState()")
                first = page.evaluate("""async () => {
                  const probe = window.__wtFix1.cloneProbe();
                  const r = await window.__wtFix1.exportOne('canvas', probe);
                  return {r, clones: window.__wtFix1.cloneInfo || [], state: window.__wtFix1.parentState()};
                }""")
                check(failures, "без-workspace/canvas", first["r"].get("ok") is True
                      and first["r"].get("w", 0) > 0 and first["r"].get("h", 0) > 0, repr(first["r"]))
                check(failures, "без-workspace/клон-без-@import",
                      len(first["clones"]) == 1 and first["clones"][0].get("caveatImport") == 0
                      and first["clones"][0].get("dataFontFaces", 0) >= 2
                      and first["clones"][0].get("wsStyle") is False
                      and first["clones"][0].get("wsLink") is False, repr(first["clones"]))
                check(failures, "без-workspace/страница-подготовлена-и-цела",
                      first["state"]["caveatImport"] == 0
                      and first["state"]["caveatDataFaces"] >= 2
                      and first["state"]["wsLink"] is False
                      and first["state"]["wsStyle"] is False
                      and first["state"]["tempStyles"] == 0
                      and first["state"]["iframes"] == 0
                      and first["state"]["overlays"] == 0
                      and first["state"]["font400"] is True and first["state"]["font700"] is True
                      and abs(first["state"]["probe400Width"] - baseline["probe400Width"]) < 0.01
                      and abs(first["state"]["probe700Width"] - baseline["probe700Width"]) < 0.01
                      and first["state"]["probe400Width"] != first["state"]["fallbackWidth"],
                      repr(first["state"]) + " baseline=" + repr(baseline))

                # --- 3. Позднее появление workspace.css и выгрузка сразу,
                # без ожидания загрузки link: стили должны успеть стать
                # автономными к моменту клонирования, media и место в
                # каскаде сохраняются, дочерних запросов нет. ---
                late = page.evaluate("""async () => {
                  window.__wtFix1.cloneInfo = [];
                  const l = document.createElement('link');
                  l.rel = 'stylesheet';
                  l.href = new URL('./working-test/tabel-v2/workspace.css', document.baseURI).href;
                  l.dataset.tabelV2Css = '';
                  l.media = 'screen';
                  document.head.append(l);
                  const idx = Array.from(document.head.children).indexOf(l);
                  const probe = window.__wtFix1.cloneProbe();
                  const r = await window.__wtFix1.exportOne('canvas', probe);
                  return {r, clones: window.__wtFix1.cloneInfo || [],
                          state: window.__wtFix1.parentState(), idx};
                }""")
                check(failures, "поздний-workspace/сразу-выгрузка-успешна",
                      late["r"].get("ok") is True and late["r"].get("w", 0) > 0,
                      repr(late["r"]))
                check(failures, "поздний-workspace/страница-подготовлена-и-цела",
                      late["state"]["wsLink"] is False and late["state"]["wsStyle"] is True
                      and late["state"]["wsIndex"] == late["idx"]
                      and late["state"]["wsRules"] > 0
                      and late["state"]["wsRuleCount"] >= 300
                      and late["state"]["wsMediaRules"] > 0
                      and late["state"]["wsMedia"] == "screen"
                      and str(late["state"]["wsFontFamily"]).startswith("Arial")
                      and late["state"]["caveatImport"] == 0
                      and late["state"]["caveatDataFaces"] >= 2
                      and late["state"]["tempStyles"] == 0
                      and late["state"]["iframes"] == 0
                      and late["state"]["overlays"] == 0, repr(late["state"]))
                check(failures, "поздний-workspace/клон-автономен",
                      len(late["clones"]) == 1
                      and late["clones"][0].get("caveatImport") == 0
                      and late["clones"][0].get("wsStyle") is True
                      and late["clones"][0].get("wsLink") is False
                      and late["clones"][0].get("wsMedia") == "screen"
                      and late["clones"][0].get("wsOrder") == late["state"]["wsOrder"]
                      and late["clones"][0].get("wsRuleCount", 0) >= late["state"]["wsRuleCount"]
                      and late["clones"][0].get("dataFontFaces", 0) >= 2,
                      repr(late["clones"]))

                # --- 4. Три штатных вызова при уже загруженном html2pdf ---
                three = page.evaluate("""async () => {
                  window.__wtFix1.cloneInfo = [];
                  const out = {};
                  for (const kind of ['canvas', 'img', 'pdf']) {
                    const probe = window.__wtFix1.cloneProbe();
                    out[kind] = await window.__wtFix1.exportOne(kind, probe);
                  }
                  out.clones = window.__wtFix1.cloneInfo || [];
                  out.state = window.__wtFix1.parentState();
                  return out;
                }""")
                check(failures, "три-вызова/canvas", three["canvas"].get("ok") is True
                      and three["canvas"].get("w", 0) > 0, repr(three["canvas"]))
                check(failures, "три-вызова/img", three["img"].get("ok") is True
                      and three["img"].get("w", 0) > 0 and three["img"].get("len", 0) > 1000,
                      repr(three["img"]))
                check(failures, "три-вызова/pdf", three["pdf"].get("ok") is True
                      and str(three["pdf"].get("head", "")).startswith("data:application/pdf")
                      and three["pdf"].get("len", 0) > 1000, repr(three["pdf"]))
                check(failures, "три-вызова/клон-проверен", len(three["clones"]) == 3,
                      repr(three["clones"]))
                for i, cl in enumerate(three["clones"]):
                    check(failures, "клон[%d]/нет-@import" % i, cl.get("caveatImport") == 0, repr(cl))
                    check(failures, "клон[%d]/нет-link-workspace" % i,
                          cl.get("wsStyle") is True and cl.get("wsLink") is False, repr(cl))
                    check(failures, "клон[%d]/media-и-позиция" % i,
                          cl.get("wsMedia") == "screen"
                          and cl.get("wsOrder") == late["state"]["wsOrder"], repr(cl))
                    check(failures, "клон[%d]/Caveat-оба-начертания" % i,
                          cl.get("caveatFontFaces", 0) >= 2 and cl.get("dataFontFaces", 0) >= 2
                          and cl.get("font400") is True and cl.get("font700") is True
                          and sorted(set(f.get("weight") for f in cl.get("faces", []))) == ["400", "700"]
                          and len(cl.get("faces", [])) >= 2
                          and all(f.get("status") == "loaded" for f in cl.get("faces", [])),
                          repr(cl))
                    check(failures, "клон[%d]/ширина-текста-как-на-странице" % i,
                          cl.get("probe400Width") is not None
                          and abs(cl["probe400Width"] - late["state"]["probe400Width"]) < 0.5
                          and cl.get("probe700Width") is not None
                          and abs(cl["probe700Width"] - late["state"]["probe700Width"]) < 0.5
                          and cl.get("fallbackWidth") is not None
                          and abs(cl["probe400Width"] - cl["fallbackWidth"]) > 1,
                          repr({k: cl.get(k) for k in ("probe400Width", "probe700Width", "fallbackWidth")})
                          + " page=" + repr({k: late["state"][k] for k in ("probe400Width", "probe700Width", "fallbackWidth")}))
                    check(failures, "клон[%d]/каскад-workspace" % i,
                          str(cl.get("wsFontFamily")).startswith("Arial")
                          and cl.get("wsRuleCount", 0) >= late["state"]["wsRuleCount"]
                          and cl.get("wsMediaRules", 0) >= late["state"]["wsMediaRules"]
                          and cl.get("wsColor") == late["state"]["wsColor"]
                          and cl.get("wsVisibility") == "visible"
                          and cl.get("wsDisplay") == late["state"]["wsDisplay"], repr(cl))
                    check(failures, "клон[%d]/чужой-onclone-работает" % i,
                          cl.get("hasOwnStyle") is True, repr(cl))
                check(failures, "три-вызова/страница-подготовлена-и-цела",
                      three["state"]["wsStyle"] is True and three["state"]["wsLink"] is False
                      and three["state"]["wsMedia"] == "screen"
                      and three["state"]["wsIndex"] == late["idx"]
                      and three["state"]["wsRules"] > 0
                      and three["state"]["wsRuleCount"] == late["state"]["wsRuleCount"]
                      and three["state"]["wsMediaRules"] == late["state"]["wsMediaRules"]
                      and three["state"]["wsColor"] == late["state"]["wsColor"]
                      and three["state"]["wsVisibility"] == "visible"
                      and three["state"]["caveatImport"] == 0
                      and three["state"]["caveatDataFaces"] >= 2
                      and three["state"]["tempStyles"] == 0
                      and three["state"]["iframes"] == 0
                      and three["state"]["overlays"] == 0, repr(three["state"]))
                check(failures, "три-вызова/видимость-и-шрифты-страницы",
                      str(three["state"]["wsFontFamily"]).startswith("Arial")
                      and three["state"]["font400"] is True and three["state"]["font700"] is True
                      and abs(three["state"]["probe400Width"] - late["state"]["probe400Width"]) < 0.01
                      and abs(three["state"]["probe700Width"] - late["state"]["probe700Width"]) < 0.01,
                      repr(three["state"]))

                # --- 5. Параллельные выгрузки (после готовых стилей) ---
                parallel = page.evaluate("""async () => {
                  const [a, b] = await Promise.all([
                    window.__wtFix1.exportOne('canvas'),
                    window.__wtFix1.exportOne('img')
                  ]);
                  return {a, b, state: window.__wtFix1.parentState()};
                }""")
                check(failures, "параллельно/обе-успешны",
                      parallel["a"].get("ok") is True and parallel["a"].get("w", 0) > 0
                      and parallel["b"].get("ok") is True and parallel["b"].get("len", 0) > 1000,
                      repr(parallel))
                check(failures, "параллельно/страница-подготовлена-и-цела",
                      parallel["state"]["wsStyle"] is True and parallel["state"]["wsLink"] is False
                      and parallel["state"]["wsMedia"] == "screen"
                      and parallel["state"]["wsIndex"] == late["idx"]
                      and parallel["state"]["caveatImport"] == 0
                      and parallel["state"]["tempStyles"] == 0
                      and parallel["state"]["iframes"] == 0
                      and parallel["state"]["overlays"] == 0, repr(parallel["state"]))

                # --- 5б. Штатная цепочка вызовов: from -> toContainer -> then -> toCanvas ---
                chain = page.evaluate("""async () => {
                  window.__wtFix1.cloneInfo = [];
                  const host = document.getElementById('wt-export-probe');
                  const opts = window.__wtFix1.options(window.__wtFix1.cloneProbe());
                  const worker = window.html2pdf().set(opts).from(host).toContainer().then(function () {
                    this.prop.container.style.width = '600px';
                    this.prop.container.style.maxWidth = 'none';
                  });
                  const canvas = await worker.toCanvas().get('canvas');
                  return {w: canvas.width, h: canvas.height,
                          clones: window.__wtFix1.cloneInfo || [],
                          state: window.__wtFix1.parentState()};
                }""")
                check(failures, "реальная-цепочка/canvas",
                      chain["w"] > 0 and chain["h"] > 0, repr(chain))
                check(failures, "реальная-цепочка/клон-и-чужой-onclone",
                      len(chain["clones"]) == 1
                      and chain["clones"][0].get("caveatImport") == 0
                      and chain["clones"][0].get("wsStyle") is True
                      and chain["clones"][0].get("wsLink") is False
                      and chain["clones"][0].get("wsMedia") == "screen"
                      and chain["clones"][0].get("wsOrder") == late["state"]["wsOrder"]
                      and chain["clones"][0].get("wsRuleCount", 0) >= late["state"]["wsRuleCount"]
                      and chain["clones"][0].get("wsMediaRules", 0) >= late["state"]["wsMediaRules"]
                      and chain["clones"][0].get("wsColor") == late["state"]["wsColor"]
                      and chain["clones"][0].get("wsVisibility") == "visible"
                      and chain["clones"][0].get("dataFontFaces", 0) >= 2
                      and chain["clones"][0].get("hasOwnStyle") is True,
                      repr(chain["clones"]))
                check(failures, "реальная-цепочка/страница-цела",
                      chain["state"]["wsStyle"] is True and chain["state"]["wsLink"] is False
                      and chain["state"]["wsMedia"] == "screen"
                      and chain["state"]["wsIndex"] == late["idx"]
                      and chain["state"]["tempStyles"] == 0
                      and chain["state"]["iframes"] == 0
                      and chain["state"]["overlays"] == 0, repr(chain["state"]))

                # --- 6. Ошибка выгрузки и повтор без порчи страницы ---
                error_retry = page.evaluate("""async () => {
                  let failed = null;
                  try {
                    await window.__wtFix1.exportOne('canvas', {
                      onclone: function () { throw new Error('synthetic onclone failure'); }
                    });
                  } catch (e) { failed = String(e && e.message || e); }
                  const afterError = window.__wtFix1.parentState();
                  const retry = await window.__wtFix1.exportOne('canvas');
                  return {failed, afterError, retry, state: window.__wtFix1.parentState()};
                }""")
                check(failures, "ошибка/вызов-отклонён", error_retry["failed"] is not None
                      and "synthetic onclone failure" in error_retry["failed"], repr(error_retry["failed"]))
                check(failures, "ошибка/страница-восстановлена",
                      error_retry["afterError"]["wsStyle"] is True
                      and error_retry["afterError"]["wsLink"] is False
                      and error_retry["afterError"]["wsMedia"] == "screen"
                      and error_retry["afterError"]["wsIndex"] == late["idx"]
                      and error_retry["afterError"]["caveatImport"] == 0
                      and error_retry["afterError"]["tempStyles"] == 0
                      and error_retry["afterError"]["iframes"] == 0
                      and error_retry["afterError"]["overlays"] == 0, repr(error_retry["afterError"]))
                check(failures, "повтор/успешен", error_retry["retry"].get("ok") is True
                      and error_retry["retry"].get("w", 0) > 0, repr(error_retry["retry"]))
                check(failures, "повтор/страница-восстановлена",
                      error_retry["state"]["wsStyle"] is True
                      and error_retry["state"]["wsLink"] is False
                      and error_retry["state"]["wsMedia"] == "screen"
                      and error_retry["state"]["wsIndex"] == late["idx"]
                      and error_retry["state"]["caveatImport"] == 0
                      and error_retry["state"]["tempStyles"] == 0
                      and error_retry["state"]["iframes"] == 0
                      and error_retry["state"]["overlays"] == 0, repr(error_retry["state"]))
                final = page.evaluate("() => window.__wtFix1.parentState()")
                check(failures, "page1/html2pdf-скачан-один-раз",
                      html2pdf_count("page1") == 1, repr(html2pdf_requests))

                # ============ FIX2: параллельная выгрузка ПЕРВОЙ, до готовых стилей ============
                par = open_page("page_parallel")
                ensure_ws_par = par.evaluate("() => window.__wtFix1.addWorkspaceLink()")
                check(failures, "параллельно-до-стилей/workspace-загружен",
                      ensure_ws_par["wsLink"] is True and ensure_ws_par["rules"] > 0, repr(ensure_ws_par))
                par_pre = par.evaluate("""async () => {
                  await window.__wtLazy.load('export');
                  return {
                    html2pdf: typeof window.html2pdf,
                    lazyState: window.__wtLazy.state('export'),
                    state: window.__wtFix1.parentState(),
                    events: window.__wtFix1.lazyEventsFor('export')
                  };
                }""")
                check(failures, "параллельно-до-стилей/стили-ещё-не-готовы",
                      par_pre["html2pdf"] == "function" and par_pre["lazyState"] == "loaded"
                      and par_pre["state"]["wsLink"] is True
                      and par_pre["state"]["wsStyle"] is False
                      and par_pre["state"]["caveatImport"] >= 1
                      and len([e for e in par_pre["events"] if e.get("type") == "loaded"]) == 1,
                      repr(par_pre))
                par_run = par.evaluate("""async () => {
                  window.__wtFix1.cloneInfo = [];
                  const p1 = window.__wtFix1.cloneProbe();
                  const p2 = window.__wtFix1.cloneProbe();
                  const [a, b] = await Promise.all([
                    window.__wtFix1.exportOne('canvas', p1),
                    window.__wtFix1.exportOne('img', p2)
                  ]);
                  return {a, b, clones: window.__wtFix1.cloneInfo || [],
                          state: window.__wtFix1.parentState()};
                }""")
                check(failures, "параллельно-до-стилей/обе-успешны",
                      par_run["a"].get("ok") is True and par_run["a"].get("w", 0) > 0
                      and par_run["b"].get("ok") is True and par_run["b"].get("len", 0) > 1000,
                      repr({k: par_run[k] for k in ("a", "b")}))
                check(failures, "параллельно-до-стилей/оба-клона-автономны",
                      len(par_run["clones"]) == 2
                      and all(cl.get("caveatImport") == 0
                              and cl.get("wsStyle") is True
                              and cl.get("wsLink") is False
                              and cl.get("dataFontFaces", 0) >= 2
                              and cl.get("hasOwnStyle") is True
                              for cl in par_run["clones"]),
                      repr(par_run["clones"]))
                check(failures, "параллельно-до-стилей/страница-подготовлена-и-цела",
                      par_run["state"]["wsStyle"] is True and par_run["state"]["wsLink"] is False
                      and par_run["state"]["wsMedia"] == "screen"
                      and par_run["state"]["caveatImport"] == 0
                      and par_run["state"]["tempStyles"] == 0
                      and par_run["state"]["iframes"] == 0
                      and par_run["state"]["overlays"] == 0, repr(par_run["state"]))
                check(failures, "параллельно-до-стилей/html2pdf-один-раз",
                      html2pdf_count("page_parallel") == 1, repr(html2pdf_requests))
                par.close()

                # ============ FIX2: Minor — общие опции и чужой onclone ============
                shared = page.evaluate("""async () => {
                  window.__wtFix1.sharedOptionsProbe();
                  const exported = await window.__wtFix1.exportWithShared();
                  const called = await window.__wtFix1.callWrappedOnclone();
                  return {exported, called, state: window.__wtFix1.parentState()};
                }""")
                sh = shared["exported"]
                check(failures, "общие-опции/два-вызова-успешны",
                      sh["w1"] > 0 and sh["h1"] > 0 and sh["w2"] > 0 and sh["h2"] > 0, repr(sh))
                check(failures, "общие-опции/чужой-onclone-не-вложен",
                      sh["callsAfterFirst"] == 1 and sh["callsAfterSecond"] == 2
                      and len(sh["calls"]) == 2
                      and sh["sameOnclone"] is True
                      and sh["h2cFlagAfterFirst"] is True and sh["h2cFlag"] is True,
                      repr({k: sh[k] for k in ("callsAfterFirst", "callsAfterSecond",
                                               "sameOnclone", "h2cFlagAfterFirst", "h2cFlag", "calls")}))
                check(failures, "общие-опции/один-вызов-на-выгрузку",
                      all(c["argCount"] == 1 and c["hasDoc"] is True and c["h2cFlag"] is True
                          and c["fnFlag"] is True for c in sh["calls"]),
                      repr(sh["calls"]))
                cl_called = shared["called"]
                check(failures, "чужой-onclone/контекст-и-аргументы",
                      cl_called["ret"] == "user-onclone-result"
                      and cl_called["last"]["selfIsCtx"] is True
                      and cl_called["last"]["argCount"] == 2
                      and cl_called["last"]["hasExtra"] is True
                      and cl_called["last"]["hasDoc"] is True,
                      repr(cl_called))
                check(failures, "общие-опции/страница-цела",
                      shared["state"]["wsStyle"] is True and shared["state"]["wsLink"] is False
                      and shared["state"]["caveatImport"] == 0
                      and shared["state"]["iframes"] == 0
                      and shared["state"]["overlays"] == 0, repr(shared["state"]))

                # ============ FIX2: I1 — настоящий preparePdf на чистой странице с workspace.css ============
                pdfp = open_page("page_pdf")
                ws_pdf = pdfp.evaluate("() => window.__wtFix1.addWorkspaceLink()")
                pdf_pre = pdfp.evaluate("""() => ({
                  html2pdf: typeof window.html2pdf,
                  lazyState: window.__wtLazy.state('export'),
                  state: window.__wtFix1.parentState(),
                  events: window.__wtFix1.lazyEventsFor('export')
                })""")
                check(failures, "pdf-первый/старт-чистый",
                      pdf_pre["html2pdf"] == "undefined" and pdf_pre["lazyState"] in ("idle", None)
                      and pdf_pre["state"]["wsLink"] is True
                      and pdf_pre["state"]["caveatImport"] >= 1
                      and len(pdf_pre["events"]) == 0
                      and ws_pdf["rules"] > 0, repr(pdf_pre) + " ws=" + repr(ws_pdf))
                pdf1 = pdfp.evaluate("() => window.__wtFix1.runPreparePdf()")
                dl1 = pdfp.evaluate("async () => await window.__wtFix1.clickPdfDownload()")
                check(failures, "pdf-первый/html2pdf-один-запрос",
                      html2pdf_count("page_pdf") == 1, repr(html2pdf_requests))
                check_pdf_ready("pdf-первый", pdf1, dl1, expect_lazy=True)
                closed1 = pdfp.evaluate("() => window.__wtFix1.closeDialogs()")
                check(failures, "pdf-первый/диалог-закрыт", closed1 == 0, repr(closed1))

                pdf2 = pdfp.evaluate("() => window.__wtFix1.runPreparePdf()")
                dl2 = pdfp.evaluate("async () => await window.__wtFix1.clickPdfDownload()")
                check(failures, "pdf-повтор/без-повторной-загрузки",
                      html2pdf_count("page_pdf") == 1, repr(html2pdf_requests))
                check_pdf_ready("pdf-повтор", pdf2, dl2, expect_lazy=True)
                check(failures, "pdf-повтор/событие-загрузки-одно",
                      len([e for e in pdf2["lazyEvents"] if e.get("group") == "export"
                           and e.get("type") == "loaded"]) == 1, repr(pdf2["lazyEvents"]))
                pdfp.evaluate("() => window.__wtFix1.closeDialogs()")

                png_after_pdf = pdfp.evaluate("""async () => {
                  window.__wtFix1.cloneInfo = [];
                  const probe = window.__wtFix1.cloneProbe();
                  const r = await window.__wtFix1.exportOne('canvas', probe);
                  return {r, clones: window.__wtFix1.cloneInfo || [],
                          state: window.__wtFix1.parentState()};
                }""")
                check_png_after("pdf-потом-png", png_after_pdf, pdf2["state"])
                check(failures, "pdf-потом-png/без-повторной-загрузки",
                      html2pdf_count("page_pdf") == 1, repr(html2pdf_requests))
                pdfp.close()

                # --- Обратный порядок: PNG (через __wtLazy) -> PDF ---
                rev = open_page("page_pdf_reverse")
                ws_rev = rev.evaluate("() => window.__wtFix1.addWorkspaceLink()")
                rev_pre = rev.evaluate("""() => ({
                  html2pdf: typeof window.html2pdf,
                  lazyState: window.__wtLazy.state('export'),
                  state: window.__wtFix1.parentState()
                })""")
                check(failures, "обратный-порядок/старт-чистый",
                      rev_pre["html2pdf"] == "undefined" and rev_pre["lazyState"] in ("idle", None)
                      and rev_pre["state"]["wsLink"] is True
                      and rev_pre["state"]["caveatImport"] >= 1 and ws_rev["rules"] > 0,
                      repr(rev_pre) + " ws=" + repr(ws_rev))
                rev_lazy = rev.evaluate("""async () => {
                  const before = typeof window.html2pdf;
                  await window.__wtLazy.load('export');
                  return {
                    before, after: typeof window.html2pdf,
                    state: window.__wtLazy.state('export'),
                    events: window.__wtFix1.lazyEventsFor('export'),
                    wrapped: !!(window.html2pdf && window.html2pdf.Worker
                      && window.html2pdf.Worker.prototype.toCanvas
                      && window.html2pdf.Worker.prototype.toCanvas.__wtExportAutonomy)
                  };
                }""")
                check(failures, "обратный-порядок/png-загружает-export",
                      rev_lazy["before"] == "undefined" and rev_lazy["after"] == "function"
                      and rev_lazy["state"] == "loaded" and rev_lazy["wrapped"] is True
                      and len([e for e in rev_lazy["events"] if e.get("type") == "loaded"]) == 1,
                      repr(rev_lazy))
                rev_png = rev.evaluate("""async () => {
                  window.__wtFix1.cloneInfo = [];
                  const probe = window.__wtFix1.cloneProbe();
                  const r = await window.__wtFix1.exportOne('canvas', probe);
                  return {r, clones: window.__wtFix1.cloneInfo || [],
                          state: window.__wtFix1.parentState()};
                }""")
                check_png_after("обратный-порядок", rev_png, rev_pre["state"])
                rev_pdf = rev.evaluate("() => window.__wtFix1.runPreparePdf()")
                rev_dl = rev.evaluate("async () => await window.__wtFix1.clickPdfDownload()")
                check_pdf_ready("обратный-порядок/pdf", rev_pdf, rev_dl, expect_lazy=True)
                check(failures, "обратный-порядок/pdf-без-повторной-загрузки",
                      html2pdf_count("page_pdf_reverse") == 1, repr(html2pdf_requests))
                check(failures, "обратный-порядок/событие-загрузки-одно",
                      len([e for e in rev_pdf["lazyEvents"] if e.get("group") == "export"
                           and e.get("type") == "loaded"]) == 1, repr(rev_pdf["lazyEvents"]))
                rev.evaluate("() => window.__wtFix1.closeDialogs()")
                rev.close()

                # --- Табель без __wtLazy (автономный фолбэк) ---
                fb = open_page("page_pdf_fallback")
                ws_fb = fb.evaluate("() => window.__wtFix1.addWorkspaceLink()")
                fb_del = fb.evaluate("""() => {
                  delete window.__wtLazy;
                  return {lazy: typeof window.__wtLazy, html2pdf: typeof window.html2pdf,
                          state: window.__wtFix1.parentState()};
                }""")
                check(failures, "pdf-без-загрузчика/старт-чистый",
                      fb_del["lazy"] == "undefined" and fb_del["html2pdf"] == "undefined"
                      and fb_del["state"]["wsLink"] is True
                      and fb_del["state"]["caveatImport"] >= 1 and ws_fb["rules"] > 0,
                      repr(fb_del) + " ws=" + repr(ws_fb))
                fb_pdf = fb.evaluate("() => window.__wtFix1.runPreparePdf()")
                fb_dl = fb.evaluate("async () => await window.__wtFix1.clickPdfDownload()")
                check(failures, "pdf-без-загрузчика/html2pdf-один-запрос",
                      html2pdf_count("page_pdf_fallback") == 1, repr(html2pdf_requests))
                check_pdf_ready("pdf-без-загрузчика", fb_pdf, fb_dl, expect_lazy=False)
                fb.evaluate("() => window.__wtFix1.closeDialogs()")
                fb_pdf2 = fb.evaluate("() => window.__wtFix1.runPreparePdf()")
                fb_dl2 = fb.evaluate("async () => await window.__wtFix1.clickPdfDownload()")
                check_pdf_ready("pdf-без-загрузчика/повтор", fb_pdf2, fb_dl2, expect_lazy=False)
                check(failures, "pdf-без-загрузчика/без-повторной-загрузки",
                      html2pdf_count("page_pdf_fallback") == 1, repr(html2pdf_requests))
                fb.evaluate("() => window.__wtFix1.closeDialogs()")
                fb_png = fb.evaluate("""async () => {
                  window.__wtFix1.cloneInfo = [];
                  const probe = window.__wtFix1.cloneProbe();
                  const r = await window.__wtFix1.exportOne('canvas', probe);
                  return {r, clones: window.__wtFix1.cloneInfo || [],
                          state: window.__wtFix1.parentState()};
                }""")
                check_png_after("pdf-без-загрузчика/png", fb_png, fb_pdf2["state"])
                check(failures, "pdf-без-загрузчика/png-без-загрузки",
                      html2pdf_count("page_pdf_fallback") == 1, repr(html2pdf_requests))
                fb.close()

                # ============ FIX2: контракт __wtLazy.load (shell.html:769–789) ============
                con = open_page("page_contract")
                hist_ok = con.evaluate(
                    "([g, s]) => window.__wtFix1.lazySuccessProbe(g, s)", ["history", hist_src])
                check(failures, "контракт-history/один-объект-promise",
                      hist_ok["sameWhileLoading"] is True and hist_ok["sameAfterLoaded"] is True,
                      repr({k: hist_ok[k] for k in ("sameWhileLoading", "sameAfterLoaded", "results")}))
                check(failures, "контракт-history/загружено-один-комплект-тегов-и-событие",
                      hist_ok["results"] == [True, True, True]
                      and hist_ok["state"] == "loaded"
                      and hist_ok["tagsBefore"] == {"total": 1, "placeholders": 1, "real": 0, "done": 0}
                      and hist_ok["tags"] == {"total": 2, "placeholders": 1, "real": 1, "done": 1}
                      and len(hist_ok["events"]) == 1
                      and hist_ok["events"][0] == {"type": "loaded", "group": "history"},
                      repr({k: hist_ok[k] for k in ("results", "state", "tagsBefore", "tags", "events")}))
                exp_ok = con.evaluate(
                    "([g, s]) => window.__wtFix1.lazySuccessProbe(g, s)", ["export", exp_src])
                check(failures, "контракт-export/один-объект-promise",
                      exp_ok["sameWhileLoading"] is True and exp_ok["sameAfterLoaded"] is True,
                      repr({k: exp_ok[k] for k in ("sameWhileLoading", "sameAfterLoaded", "results")}))
                check(failures, "контракт-export/загружено-один-комплект-тегов-и-событие",
                      exp_ok["results"] == [True, True, True]
                      and exp_ok["state"] == "loaded"
                      and exp_ok["tagsBefore"] == {"total": 1, "placeholders": 1, "real": 0, "done": 0}
                      and exp_ok["tags"] == {"total": 2, "placeholders": 1, "real": 1, "done": 1}
                      and len(exp_ok["events"]) == 1
                      and exp_ok["events"][0] == {"type": "loaded", "group": "export"}
                      and exp_ok["html2pdf"] == "function" and exp_ok["wrapped"] is True,
                      repr({k: exp_ok[k] for k in ("results", "state", "tagsBefore", "tags", "events", "html2pdf", "wrapped")}))
                check(failures, "контракт-export/html2pdf-один-раз",
                      html2pdf_count("page_contract") == 1, repr(html2pdf_requests))
                con.close()

                # --- настоящий отказ загрузчика и повтор (history, export) ---
                cf = open_page("page_contract_fail")
                arm_fail(src_to_path(hist_src))
                hf = cf.evaluate(
                    "([g, s]) => window.__wtFix1.lazyFailProbe(g, s)", ["history", hist_src])
                disarm_fail()
                check(failures, "отказ-history/один-объект-promise-при-отказе",
                      hf["sameWhileLoading"] is True, repr(hf["sameWhileLoading"]))
                check(failures, "отказ-history/настоящая-ошибка-и-состояние",
                      len(hf["settled"]) == 2
                      and all(s["ok"] is False and "Не загрузился" in s["error"] for s in hf["settled"])
                      and hf["state"] == "failed"
                      and hf["tags"] == {"total": 1, "placeholders": 1, "real": 0, "done": 0}
                      and len(hf["events"]) == 1
                      and hf["events"][0]["type"] == "failed"
                      and hf["events"][0]["group"] == "history"
                      and hf["events"][0]["error"] != "",
                      repr(hf))
                hr = cf.evaluate(
                    "([g, s]) => window.__wtFix1.lazyRetryProbe(g, s)", ["history", hist_src])
                check(failures, "отказ-history/повтор-успешен-и-контракт-сохранён",
                      hr["value"] is True and hr["sameRetry"] is True
                      and hr["state"] == "loaded"
                      and hr["tags"] == {"total": 2, "placeholders": 1, "real": 1, "done": 1}
                      and hr["events"] == [{"type": "loaded", "group": "history"}],
                      repr(hr))
                arm_fail(src_to_path(exp_src))
                ef = cf.evaluate(
                    "([g, s]) => window.__wtFix1.lazyFailProbe(g, s)", ["export", exp_src])
                disarm_fail()
                check(failures, "отказ-export/один-объект-promise-при-отказе",
                      ef["sameWhileLoading"] is True, repr(ef["sameWhileLoading"]))
                check(failures, "отказ-export/настоящая-ошибка-и-состояние",
                      len(ef["settled"]) == 2
                      and all(s["ok"] is False and "Не загрузился" in s["error"] for s in ef["settled"])
                      and ef["state"] == "failed"
                      and ef["tags"] == {"total": 1, "placeholders": 1, "real": 0, "done": 0}
                      and len(ef["events"]) == 1
                      and ef["events"][0]["type"] == "failed"
                      and ef["events"][0]["group"] == "export"
                      and ef["events"][0]["error"] != "",
                      repr(ef))
                er = cf.evaluate(
                    "([g, s]) => window.__wtFix1.lazyRetryProbe(g, s)", ["export", exp_src])
                check(failures, "отказ-export/повтор-успешен-и-контракт-сохранён",
                      er["value"] is True and er["sameRetry"] is True
                      and er["state"] == "loaded"
                      and er["tags"] == {"total": 2, "placeholders": 1, "real": 1, "done": 1}
                      and er["events"] == [{"type": "loaded", "group": "export"}]
                      and html2pdf_count("page_contract_fail") == 2,
                      repr(er) + " html2pdf=" + repr(html2pdf_requests))
                cf.close()

                # --- Штатный путь bug-report.js:358 при уже имеющемся html2pdf:
                # настоящий отказ load('export'), без подмены загрузчика. ---
                lf = open_page("page_loadfail")
                ws_lf = lf.evaluate("() => window.__wtFix1.addWorkspaceLink()")
                pre = lf.evaluate("() => window.__wtFix1.preloadHtml2pdf()")
                check(failures, "ошибка-загрузки/html2pdf-уже-есть",
                      pre["html2pdf"] == "function" and pre["wrapped"] is False
                      and ws_lf["wsLink"] is True and ws_lf["rules"] > 0, repr(pre) + " ws=" + repr(ws_lf))
                arm_fail(src_to_path(exp_src))
                load_fail = lf.evaluate("() => window.__wtFix1.loadFailProbe()")
                disarm_fail()
                check(failures, "ошибка-загрузки/настоящая-ошибка-не-потеряна",
                      "Не загрузился" in str(load_fail["loadError"])
                      and load_fail["wrappedAfterFail"] is True,
                      repr({k: load_fail[k] for k in ("loadError", "wrappedAfterFail")}))
                check(failures, "ошибка-загрузки/выгрузка-продолжена",
                      load_fail["thrown"] is None and load_fail["result"]
                      and load_fail["result"].get("ok") is True
                      and load_fail["result"].get("w", 0) > 0, repr(load_fail))
                check(failures, "ошибка-загрузки/клон-автономен", len(load_fail["clones"]) == 1
                      and load_fail["clones"][0].get("caveatImport") == 0
                      and load_fail["clones"][0].get("wsStyle") is True
                      and load_fail["clones"][0].get("wsLink") is False
                      and load_fail["clones"][0].get("dataFontFaces", 0) >= 2
                      and load_fail["clones"][0].get("hasOwnStyle") is True,
                      repr(load_fail["clones"]))
                check(failures, "ошибка-загрузки/страница-цела", load_fail["state"]["wsStyle"] is True
                      and load_fail["state"]["wsLink"] is False
                      and load_fail["state"]["wsMedia"] == "screen"
                      and load_fail["state"]["caveatImport"] == 0
                      and load_fail["state"]["tempStyles"] == 0
                      and load_fail["state"]["iframes"] == 0
                      and load_fail["state"]["overlays"] == 0, repr(load_fail["state"]))
                lf_events = load_fail["events"]
                check(failures, "ошибка-загрузки/событие-отказа-и-два-запроса",
                      len(lf_events) == 1
                      and lf_events[0].get("type") == "failed"
                      and lf_events[0].get("group") == "export"
                      and lf_events[0].get("error") != ""
                      and html2pdf_count("page_loadfail") == 2,
                      repr(lf_events) + " html2pdf=" + repr(html2pdf_requests))
                lf.close()

                # ============ Страница 2: сбой подготовки шрифта и повтор ============
                page2 = open_page("page2")
                page2.evaluate("async () => { await window.__wtLazy.load('export'); }")
                font_fail = page2.evaluate("""async () => {
                  const realFetch = window.fetch.bind(window);
                  let failedOnce = false;
                  window.fetch = function (url, opts) {
                    if (!failedOnce && /caveat-0\\.ttf/i.test(String(url))) {
                      failedOnce = true;
                      return Promise.reject(new Error('synthetic font fetch failure'));
                    }
                    return realFetch(url, opts);
                  };
                  let firstError = null;
                  try {
                    await window.__wtFix1.exportOne('canvas');
                  } catch (e) { firstError = String(e && e.message || e); }
                  const afterError = window.__wtFix1.parentState();
                  window.fetch = realFetch;
                  window.__wtFix1.cloneInfo = [];
                  const probe = window.__wtFix1.cloneProbe();
                  const retry = await window.__wtFix1.exportOne('canvas', probe);
                  return {failedOnce, firstError, afterError, retry,
                          clones: window.__wtFix1.cloneInfo || [],
                          state: window.__wtFix1.parentState()};
                }""")
                check(failures, "сбой-шрифта/ошибка-видна",
                      font_fail["failedOnce"] is True and font_fail["firstError"] is not None
                      and "synthetic font fetch failure" in font_fail["firstError"],
                      repr({k: font_fail[k] for k in ("failedOnce", "firstError")}))
                check(failures, "сбой-шрифта/страница-не-испорчена",
                      font_fail["afterError"]["caveatImport"] >= 1
                      and font_fail["afterError"]["wsStyle"] is False
                      and font_fail["afterError"]["iframes"] == 0
                      and font_fail["afterError"]["overlays"] == 0
                      and font_fail["afterError"]["tempStyles"] == 0, repr(font_fail["afterError"]))
                check(failures, "сбой-шрифта/повтор-успешен",
                      font_fail["retry"].get("ok") is True and font_fail["retry"].get("w", 0) > 0
                      and font_fail["state"]["caveatImport"] == 0
                      and font_fail["state"]["caveatDataFaces"] >= 2
                      and font_fail["state"]["wsStyle"] is True
                      and font_fail["state"]["wsLink"] is False
                      and font_fail["state"]["iframes"] == 0
                      and font_fail["state"]["overlays"] == 0, repr(font_fail))
                check(failures, "сбой-шрифта/клон-автономен",
                      len(font_fail["clones"]) == 1
                      and font_fail["clones"][0].get("caveatImport") == 0
                      and font_fail["clones"][0].get("dataFontFaces", 0) >= 2
                      and font_fail["clones"][0].get("wsStyle") is True
                      and font_fail["clones"][0].get("wsLink") is False,
                      repr(font_fail["clones"]))
                check(failures, "сбой-шрифта/нет-ошибок-страницы",
                      len([e for e in page_errors if e["page"] == "page2"]) == 0,
                      repr([e for e in page_errors if e["page"] == "page2"]))
                if args.control_page2_error:
                    # Отрицательный контроль: сбой на второй странице после её
                    # собственных проверок обязан попасть в общую сводку.
                    page2.evaluate("""() => {
                      console.error('control page2 console failure');
                      setTimeout(() => { throw new Error('control page2 page error'); }, 0);
                    }""")
                    page2.wait_for_timeout(150)
                page2.close()

                # ============ Сводные проверки ПОСЛЕ всех сценариев и страниц ============
                expected_failed_pool = []
                for c in child_requests:
                    expected_failed_pool.append({
                        "page": c["page"], "url": c["url"],
                        "errorText": "net::ERR_BLOCKED_BY_CLIENT"})
                for e in external_requests:
                    expected_failed_pool.append({
                        "page": e["page"], "url": e["url"],
                        "errorText": "net::ERR_FAILED"})
                for a in injected_aborts:
                    expected_failed_pool.append({
                        "page": a["page"], "url": a["url"],
                        "errorText": a["errorText"]})
                pool = list(expected_failed_pool)
                unexpected_failed = []
                for ev in request_failed_raw:
                    matched = None
                    for i, x in enumerate(pool):
                        if (x["page"] == ev["page"] and x["url"] == ev["url"]
                                and str(ev.get("errorText", "")).startswith(x["errorText"])):
                            matched = i
                            break
                    if matched is None:
                        unexpected_failed.append(ev)
                    else:
                        pool.pop(matched)
                expected_aborts_unmatched = pool
                # Консоль сопоставляется с заданными отказами попарно: страница,
                # точный адрес и тип ожидаемой сетевой ошибки; каждый отказ
                # расходуется один раз, лишняя запись становится неожиданной.
                console_pool = []
                for x in expected_failed_pool:
                    console_pool.append({
                        "page": x["page"], "url": x["url"],
                        "errorText": x["errorText"],
                        "textPrefix": "Failed to load resource: " + x["errorText"],
                    })
                expected_console = []
                unexpected_console = []
                console_pairs = []
                for c in console_errors:
                    loc = c.get("location") or {}
                    matched = None
                    for i, x in enumerate(console_pool):
                        if (c.get("page") == x["page"] and loc.get("url") == x["url"]
                                and c.get("type") == "error"
                                and str(c.get("text", "")).startswith(x["textPrefix"])):
                            matched = i
                            break
                    if matched is None:
                        unexpected_console.append(c)
                    else:
                        x = console_pool.pop(matched)
                        expected_console.append(c)
                        console_pairs.append({
                            "page": c["page"], "url": loc.get("url"),
                            "errorText": x["errorText"], "text": c.get("text"),
                        })
                expected_console_unmatched = console_pool

                check(failures, "итог/нет-дочерних-запросов", len(child_requests) == 0,
                      repr(child_requests[:10]))
                check(failures, "итог/нет-внешних-запросов", len(external_requests) == 0,
                      repr(external_requests[:10]))
                check(failures, "итог/нет-pageerror-на-всех-страницах", len(page_errors) == 0,
                      repr(page_errors))
                check(failures, "итог/нет-неожиданных-ошибок-консоли", len(unexpected_console) == 0,
                      repr(unexpected_console[:10]))
                check(failures, "итог/консоль-заданных-отказов-попарно",
                      len(expected_console_unmatched) == 0
                      and len(console_pairs) == len(expected_failed_pool),
                      repr({"pairs": console_pairs, "unmatched": expected_console_unmatched}))
                check(failures, "итог/нет-неожиданных-сорванных-локальных", len(unexpected_failed) == 0,
                      repr(unexpected_failed[:10]))
                check(failures, "итог/все-заданные-отказы-видны",
                      len(injected_aborts) == 3 and len(expected_aborts_unmatched) == 0
                      and len(expected_console_unmatched) == 0
                      and len(console_pairs) == len(expected_failed_pool),
                      repr({"injected": injected_aborts, "unmatched": expected_aborts_unmatched,
                            "console_pairs": console_pairs,
                            "console_unmatched": expected_console_unmatched,
                            "raw_failed": request_failed_raw}))
                counters_ok = (len(page_errors) == 0 and len(unexpected_console) == 0
                               and len(unexpected_failed) == 0 and len(external_requests) == 0
                               and len(child_requests) == 0 and len(expected_aborts_unmatched) == 0
                               and len(expected_console_unmatched) == 0)
                report["final"] = final
                report["results"] = {
                    "baseline": baseline, "late": late["state"],
                    "lazy": lazy, "first": first,
                    "three": {k: three[k] for k in ("canvas", "img", "pdf", "state")},
                    "clones": three["clones"], "parallel": parallel,
                    "chain": chain, "error_retry": error_retry,
                    "parallel_before_styles": par_run,
                    "shared_options": shared,
                    "pdf_first": {"info": pdf1, "download": dl1, "retry": pdf2, "png": png_after_pdf},
                    "pdf_reverse": {"lazy": rev_lazy, "png": rev_png, "pdf": rev_pdf, "download": rev_dl},
                    "pdf_fallback": {"info": fb_pdf, "download": fb_dl, "retry": fb_pdf2, "png": fb_png},
                    "contract": {"history": hist_ok, "export": exp_ok},
                    "contract_fail": {"history_fail": hf, "history_retry": hr,
                                      "export_fail": ef, "export_retry": er},
                    "load_fail": load_fail, "font_fail": font_fail,
                }
            finally:
                browser.close()
    finally:
        server.shutdown()
        server.server_close()

    ok = (not failures and not page_errors and not unexpected_console
          and not external_requests and not child_requests and not unexpected_failed
          and not expected_aborts_unmatched and not expected_console_unmatched)
    report.update({
        "checks_failed": failures,
        "page_errors": page_errors,
        "console_errors": unexpected_console,
        "console_errors_expected": expected_console,
        "console_errors_raw": console_errors,
        "console_pairs": console_pairs,
        "expected_console_unmatched": expected_console_unmatched,
        "request_failed_raw": request_failed_raw,
        "failed_local": unexpected_failed,
        "injected_aborts": injected_aborts,
        "expected_aborts_unmatched": expected_aborts_unmatched,
        "external_requests": external_requests,
        "child_requests": child_requests,
        "html2pdf_requests": html2pdf_requests,
        "requests_total": len(all_requests),
        "ok": ok,
    })
    if args.json:
        Path(args.json).parent.mkdir(parents=True, exist_ok=True)
        Path(args.json).write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({k: report[k] for k in (
        "mode", "ok", "checks_failed", "page_errors", "console_errors",
        "console_errors_expected", "console_errors_raw", "console_pairs",
        "expected_console_unmatched",
        "request_failed_raw", "injected_aborts", "expected_aborts_unmatched",
        "external_requests", "child_requests", "failed_local", "html2pdf_requests",
        "requests_total")}, ensure_ascii=False, indent=2))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
