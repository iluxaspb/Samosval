#!/usr/bin/env python3
"""Аудит 106, №37 FIX1: автономные стили офлайн-экспорта PNG/PDF.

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


def make_handler(page_override=None, root=None):
    serve_root = Path(root) if root else ROOT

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
  return true;
}"""


def check(failures, name, ok, message=""):
    if not ok:
        text = name + (": " + message if message else "")
        failures.append(text)
        print("  FAIL:", text, flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--built", action="store_true", help="собранная страница без подмен")
    parser.add_argument("--source", action="store_true", help="актуальные исходники (режим по умолчанию)")
    parser.add_argument("--from", dest="from_dir", default=None,
                        help="каталог копии working-test/source для RED (как --source)")
    parser.add_argument("--root", default=None,
                        help="корень собранной страницы для --built")
    parser.add_argument("--headless", action="store_true", help="без окна (режим всегда headless=True)")
    parser.add_argument("--chromium", default=None, help="путь к исполняемому файлу Chromium")
    parser.add_argument("--json", default=None, help="файл отчёта JSON")
    args = parser.parse_args()

    if args.built and (args.source or args.from_dir):
        raise SystemExit("--built несовместим с --source/--from")
    if os.environ.get("DISPLAY") is not None or os.environ.get("WAYLAND_DISPLAY") is not None:
        raise SystemExit("запрещённые DISPLAY/WAYLAND_DISPLAY в окружении: окна и :99 запрещены")
    use_source = not args.built

    page_override = None
    digests = []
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
    else:
        serve_root = Path(args.root).resolve() if args.root else ROOT
        if not (serve_root / "index-working-test.html").is_file():
            raise SystemExit("нет index-working-test.html в " + str(serve_root))
        print("РЕЖИМ: собранная страница как есть: %s" % serve_root)

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(page_override, serve_root))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    origin = "http://127.0.0.1:%d" % server.server_port
    page_url = origin + PAGE_PATH + ("?src=1" if use_source else "")

    failures = []
    page_errors = []
    console_errors = []
    external_requests = []
    child_requests = []
    failed_local = []
    html2pdf_requests = []
    all_requests = []
    report = {
        "mode": "built" if args.built else ("from:" + str(args.from_dir) if args.from_dir else "source"),
        "sources": digests,
        "root": str(serve_root),
        "launch": {"headless": True, "chromium_sandbox": True, "args": [],
                   "service_workers": "block", "viewport": {"width": 393, "height": 852}},
        "loopback": origin,
    }

    def route_request(route_obj):
        req = route_obj.request
        url = req.url
        parsed = urllib.parse.urlparse(url)
        all_requests.append({"url": url, "resource_type": req.resource_type})
        if parsed.scheme in ("data", "blob"):
            route_obj.continue_()
            return
        if parsed.scheme == "http" and parsed.hostname == "127.0.0.1" and parsed.port == server.server_port:
            if "/vendor/html2pdf-0.10.1.bundle.min.js" in parsed.path:
                html2pdf_requests.append(url)
            if parsed.path.startswith("/api/") or parsed.path == "/version.json":
                route_obj.fulfill(status=200, content_type="application/json",
                                  body=json.dumps(api_payload(parsed.path)))
                return
            try:
                is_main = req.frame is not None and req.frame.parent_frame is None
            except Exception:
                is_main = False
            if not is_main:
                child_requests.append({"url": url, "resource_type": req.resource_type})
                route_obj.abort("blockedbyclient")
                return
            route_obj.continue_()
            return
        external_requests.append(url)
        route_obj.abort()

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
                page = context.new_page()
                page.on("pageerror", lambda e: page_errors.append(str(e)))
                page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)

                def on_failed(req):
                    if any(c["url"] == req.url for c in child_requests):
                        return
                    if req.url in external_requests:
                        return
                    failed_local.append(req.url)

                page.on("requestfailed", on_failed)
                page.goto(page_url, wait_until="domcontentloaded", timeout=30000)
                page.wait_for_function(
                    "() => typeof window.__wtLazy === 'object' && window.__wtLazy"
                    " && typeof window.__wtLazy.load === 'function'"
                    " && typeof window.switchTab === 'function'",
                    timeout=20000)
                page.evaluate("""async () => {
                  if (document.fonts && document.fonts.load) {
                    await Promise.all([
                      document.fonts.load('400 24px Caveat'),
                      document.fonts.load('700 24px Caveat'),
                      document.fonts.ready
                    ]);
                  }
                }""")
                page.wait_for_function(
                    "() => document.fonts && document.fonts.check('400 24px Caveat')"
                    " && document.fonts.check('700 24px Caveat')", timeout=15000)
                page.evaluate(EXPORT_HELPERS)
                page.evaluate("() => window.__wtFix1.makeHost()")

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
                      len([u for u in html2pdf_requests if "html2pdf" in u]) == 0,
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

                # --- 5. Параллельные выгрузки ---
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
                # Так устроены все четыре реальные выгрузки (лист, архив, просмотр
                # листа, снимок жалобы): toContainer создаёт overlay и копию узла
                # раньше, чем вызывается toCanvas. Чужой onclone (как в жалобе)
                # обязан отработать вместе с подготовкой автономных стилей.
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

                # --- 5в. Штатный путь при ошибке load('export') и доступном html2pdf ---
                # bug-report.js:358: ошибка ленивой загрузки не останавливает
                # снимок, если window.html2pdf уже есть. Автономная подготовка
                # обязана работать и здесь, а ошибка загрузки — не теряться.
                load_fail = page.evaluate("""async () => {
                  window.__wtFix1.cloneInfo = [];
                  const originalLoad = window.__wtLazy.load;
                  window.__wtLazy.load = function () {
                    return Promise.reject(new Error('synthetic lazy load failure'));
                  };
                  let loadError = null;
                  try {
                    await window.__wtLazy.load('export');
                  } catch (e) { loadError = String(e && e.message || e); }
                  let result = null, thrown = null;
                  try {
                    const factory = window.html2pdf;
                    if (typeof factory !== 'function') throw new Error('html2pdf недоступен');
                    const probe = window.__wtFix1.cloneProbe();
                    result = await window.__wtFix1.exportOne('canvas', probe);
                  } catch (e) { thrown = String(e && e.message || e); }
                  window.__wtLazy.load = originalLoad;
                  return {loadError, thrown, result,
                          clones: window.__wtFix1.cloneInfo || [],
                          state: window.__wtFix1.parentState()};
                }""")
                check(failures, "ошибка-загрузки/ошибка-не-потеряна", load_fail["loadError"] == "synthetic lazy load failure",
                      repr(load_fail["loadError"]))
                check(failures, "ошибка-загрузки/выгрузка-продолжена", load_fail["thrown"] is None
                      and load_fail["result"] and load_fail["result"].get("ok") is True
                      and load_fail["result"].get("w", 0) > 0, repr(load_fail))
                check(failures, "ошибка-загрузки/клон-автономен", len(load_fail["clones"]) == 1
                      and load_fail["clones"][0].get("caveatImport") == 0
                      and load_fail["clones"][0].get("wsStyle") is True
                      and load_fail["clones"][0].get("wsLink") is False
                      and load_fail["clones"][0].get("dataFontFaces", 0) >= 2,
                      repr(load_fail["clones"]))
                check(failures, "ошибка-загрузки/страница-цела", load_fail["state"]["wsStyle"] is True
                      and load_fail["state"]["wsLink"] is False
                      and load_fail["state"]["wsMedia"] == "screen"
                      and load_fail["state"]["wsIndex"] == late["idx"]
                      and load_fail["state"]["iframes"] == 0
                      and load_fail["state"]["overlays"] == 0, repr(load_fail["state"]))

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
                check(failures, "итог/html2pdf-скачан-один-раз",
                      len(html2pdf_requests) == 1, repr(html2pdf_requests))
                check(failures, "итог/нет-дочерних-запросов", len(child_requests) == 0,
                      repr(child_requests[:10]))
                check(failures, "итог/нет-внешних-запросов", len(external_requests) == 0,
                      repr(external_requests[:10]))
                check(failures, "итог/нет-pageerror", len(page_errors) == 0, repr(page_errors))
                check(failures, "итог/нет-ошибок-консоли", len(console_errors) == 0,
                      repr(console_errors[:10]))
                check(failures, "итог/нет-сорванных-локальных", len(failed_local) == 0,
                      repr(failed_local[:10]))
                # --- 7. Сбой подготовки шрифта на чистой странице и повтор ---
                page2 = context.new_page()
                page2_errors = []
                page2.on("pageerror", lambda e: page2_errors.append(str(e)))
                page2.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
                page2.goto(page_url, wait_until="domcontentloaded", timeout=30000)
                page2.wait_for_function(
                    "() => typeof window.__wtLazy === 'object' && window.__wtLazy"
                    " && typeof window.__wtLazy.load === 'function'"
                    " && typeof window.switchTab === 'function'",
                    timeout=20000)
                page2.evaluate("""async () => {
                  if (document.fonts && document.fonts.load) {
                    await Promise.all([
                      document.fonts.load('400 24px Caveat'),
                      document.fonts.load('700 24px Caveat'),
                      document.fonts.ready
                    ]);
                  }
                }""")
                page2.wait_for_function(
                    "() => document.fonts && document.fonts.check('400 24px Caveat')"
                    " && document.fonts.check('700 24px Caveat')", timeout=15000)
                page2.evaluate(EXPORT_HELPERS)
                page2.evaluate("() => window.__wtFix1.makeHost()")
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
                check(failures, "сбой-шрифта/нет-ошибок-страницы", len(page2_errors) == 0,
                      repr(page2_errors))
                page2.close()

                report["final"] = final
                report["results"] = {
                    "baseline": baseline, "late": late["state"],
                    "lazy": lazy, "first": first, "three": {k: three[k] for k in ("canvas", "img", "pdf", "state")},
                    "clones": three["clones"], "parallel": parallel,
                    "chain": chain, "load_fail": load_fail, "font_fail": font_fail,
                    "error_retry": error_retry,
                }
            finally:
                browser.close()
    finally:
        server.shutdown()
        server.server_close()

    report.update({
        "checks_failed": failures,
        "page_errors": page_errors,
        "console_errors": console_errors,
        "external_requests": external_requests,
        "child_requests": child_requests,
        "failed_local": failed_local,
        "html2pdf_requests": html2pdf_requests,
        "requests_total": len(all_requests),
        "ok": len(failures) == 0,
    })
    if args.json:
        Path(args.json).parent.mkdir(parents=True, exist_ok=True)
        Path(args.json).write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({k: report[k] for k in (
        "mode", "ok", "checks_failed", "page_errors", "console_errors",
        "external_requests", "child_requests", "failed_local", "html2pdf_requests",
        "requests_total")}, ensure_ascii=False, indent=2))
    return 0 if not failures else 1


if __name__ == "__main__":
    sys.exit(main())
