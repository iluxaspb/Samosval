#!/usr/bin/env python3
"""Chromium-проверка компактной шапки рабочей версии: ≤ 80 px на 393×852.

Решение владельца 01.12.2026: шапка не должна съедать четверть экрана. Здесь
проверяется именно собранная рабочая страница `index.html` (в рабочей ветке нет
исходников `working-test/source`, правка живёт в `index.html` и в собранном
`working-test/build/<build>/core.js`).

Проверяется:
  * высота #mainHeader ≤ 80 px в тёмной и светлой теме;
  * .top-row 46 px и .hdr-stats-row 28 px, у обеих строк нет горизонтальной
    прокрутки (scrollWidth == clientWidth);
  * дата смены видна целиком (ширина ≥ 40 px) — иначе flex сжимает её до «…»;
  * в шапке нет старых растягивающих блоков (.header-main-row, .stats-bar-compact);
  * нет pageerror;
  * снимки шапки: /tmp/opencode/shots/prod-header-{dark,light}.png.

Запуск: python3 tests/global/header-compact-production-browser.py [index.html]
"""
import http.server
import sys
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
PAGE = sys.argv[1] if len(sys.argv) > 1 else "index.html"
SHOTS = Path("/tmp/opencode/shots")
MAX_HEIGHT = 80
MIN_DATE_WIDTH = 40

LIGHT_VARS = (
    ":root{--bg:#f1f5f9;--card:#ffffff;--text:#0f172a;--muted:#64748b;"
    "--primary:#2563eb;--success:#15803d;--emerald:#059669;--warning:#b45309;"
    "--danger:#dc2626;--border:#cbd5e1;}"
)

FILL = """() => {
  const header = document.getElementById('mainHeader');
  header.style.display = '';
  ['authOverlay', 'pendingScreen', 'disabledScreen'].forEach(id => {
    const node = document.getElementById(id);
    if (node) node.style.display = 'none';
  });
  document.querySelectorAll('.modal, .pcm-overlay, .online-sheet-mount')
    .forEach(el => { el.style.display = 'none'; });

  document.getElementById('headerObject').textContent = 'Объект: Сетевая ул.';
  document.getElementById('shiftDate').textContent = 'Смена от 01.12.2026';
  document.getElementById('activeLineCount').textContent = '12 маш.';
  document.getElementById('totalTrips').textContent = '34';
  document.getElementById('totalVolume').textContent = '276 м³';
  document.getElementById('userBadgeLabel').textContent = '👤 Прораб Пётр Иванович';
  return true;
}"""

MEASURE = """() => {
  const box = (el) => {
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    return {
      height: Math.round(rect.height * 10) / 10,
      width: Math.round(rect.width * 10) / 10,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    };
  };
  return {
    header: box(document.getElementById('mainHeader')),
    topRow: box(document.querySelector('#mainHeader .top-row')),
    statsRow: box(document.querySelector('#mainHeader .hdr-stats-row')),
    date: box(document.getElementById('shiftDate')),
    version: box(document.querySelector('#mainHeader .version-text')),
    oldBlocks: document.querySelectorAll(
      '#mainHeader .header-main-row, #mainHeader .stats-bar-compact, #mainHeader .stat-item').length,
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
}"""


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def log_message(self, *args):
        pass


def check(theme, data, errors):
    problems = []
    header = data["header"]
    if header is None:
        return ["шапка не найдена"]
    if header["height"] > MAX_HEIGHT:
        problems.append(f"{theme}: шапка {header['height']} px > {MAX_HEIGHT}")
    for name, row in (("top-row", data["topRow"]), ("hdr-stats-row", data["statsRow"])):
        if row is None:
            problems.append(f"{theme}: нет строки {name}")
            continue
        if row["scrollWidth"] > row["clientWidth"] + 1:
            problems.append(f"{theme}: {name} переполнена {row['scrollWidth']} > {row['clientWidth']}")
    date = data["date"]
    if date is None or date["width"] < MIN_DATE_WIDTH:
        problems.append(f"{theme}: дата смены сжата до {date['width'] if date else '—'} px")
    if data["version"] is None:
        problems.append(f"{theme}: версия в шапке не видна")
    if data["oldBlocks"]:
        problems.append(f"{theme}: остались старые блоки шапки ({data['oldBlocks']})")
    if data["docOverflow"] > 1:
        problems.append(f"{theme}: горизонтальная прокрутка страницы {data['docOverflow']} px")
    if errors:
        problems.append(f"{theme}: pageerror {errors[:2]}")
    return problems


def main():
    SHOTS.mkdir(parents=True, exist_ok=True)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_port}/{PAGE}"
    failures = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, chromium_sandbox=False)
        for theme in ("dark", "light"):
            context = browser.new_context(
                viewport={"width": 393, "height": 852},
                device_scale_factor=2,
                service_workers="block",
                color_scheme=theme,
            )
            page = context.new_page()
            errors = []
            page.on("pageerror", lambda exc: errors.append(str(exc)))
            page.goto(url, wait_until="domcontentloaded")
            page.wait_for_timeout(2500)
            if theme == "light":
                page.add_style_tag(content=LIGHT_VARS)
            page.evaluate(FILL)
            page.wait_for_timeout(300)
            data = page.evaluate(MEASURE)
            print(
                f"[{theme}] шапка {data['header']['height']} px; "
                f"top-row {data['topRow']['height']} px "
                f"({data['topRow']['scrollWidth']}/{data['topRow']['clientWidth']}); "
                f"stats {data['statsRow']['height']} px "
                f"({data['statsRow']['scrollWidth']}/{data['statsRow']['clientWidth']}); "
                f"дата {data['date']['width']} px; версия {data['version']['width']} px"
            )
            page.screenshot(
                path=str(SHOTS / f"prod-header-{theme}.png"),
                clip={"x": 0, "y": 0, "width": 393, "height": 140},
            )
            failures += check(theme, data, errors)
            context.close()
        browser.close()
    server.shutdown()
    print("снимки: " + ", ".join(str(SHOTS / f"prod-header-{t}.png") for t in ("dark", "light")))
    if failures:
        for item in failures:
            print("ПРОБЛЕМА: " + item)
        print("ИТОГ: FAIL")
        return 1
    print("ИТОГ: OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
