#!/usr/bin/env python3
"""Браузерная проверка экрана «Поделиться приложением» (54-share-app.js).

Решение владельца 01.12.2026: в админке отдельная вкладка со ссылками на
рабочую, тестовую версии и приложение печати бланков, с QR-кодами.

Проверяется на настоящей странице канала, 393×852, без service worker:
три карточки, правильные адреса, кнопки, открытие QR-кода с ненулевым
canvas, отсутствие горизонтальной прокрутки и ошибок страницы. Снимки —
тёмная и светлая тема — сохраняются в /tmp/opencode/shots/.

Имя страницы — первый аргумент (по умолчанию index-working-test.html).
"""
import http.server
import sys
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
PAGE = sys.argv[1] if len(sys.argv) > 1 else "index-working-test.html"
MODULE = ROOT / "working-test/source/core/54-share-app.js"
SHOTS = Path("/tmp/opencode/shots")

EXPECTED = [
    ("Рабочая версия", "https://iluxaspb.github.io/Samosval/"),
    ("Тестовая версия", "https://iluxaspb.github.io/samosval-working-test/"),
    ("Печать бланков", "https://iluxaspb.github.io/wincor-printer/"),
]

SHOW_SCREEN = """() => {
  document.body.setAttribute('data-perms-ready', '1');
  document.body.setAttribute('data-release-admin', '1');
  document.body.classList.remove('summary-viewer-on');
  const container = document.querySelector('.container');
  if (container) container.style.display = 'block';
  const auth = document.getElementById('authOverlay');
  if (auth) auth.style.display = 'none';
  document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
  let tab = document.getElementById('tab-admin');
  if (!tab) {
    tab = document.createElement('div');
    tab.id = 'tab-admin';
    tab.className = 'tab-content';
    (container || document.body).append(tab);
  }
  tab.classList.remove('perm-blocked');
  tab.classList.add('active');
  let section = document.getElementById('admin-sub-share');
  if (!section) {
    section = document.createElement('div');
    section.id = 'admin-sub-share';
    section.className = 'admin-section';
    section.innerHTML = '<div id="shareAppRoot"></div>';
    tab.append(section);
  }
  document.querySelectorAll('.admin-section').forEach(s => s.classList.remove('active'));
  section.classList.add('active');
  return window.renderShareAppAdmin();
}"""

LIGHT_THEME = """() => {
  const vars = {
    '--bg': '#f8fafc', '--card': '#ffffff', '--text': '#0f172a',
    '--muted': '#475569', '--border': '#cbd5e1', '--primary': '#2563eb',
    '--success': '#16a34a'
  };
  for (const [name, value] of Object.entries(vars)) {
    document.documentElement.style.setProperty(name, value);
  }
}"""

DARK_THEME = """() => {
  for (const name of ['--bg', '--card', '--text', '--muted', '--border',
                      '--primary', '--success']) {
    document.documentElement.style.removeProperty(name);
  }
}"""


def main():
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    SHOTS.mkdir(parents=True, exist_ok=True)
    failures = []
    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(headless=True, chromium_sandbox=False)
            try:
                context = browser.new_context(
                    viewport={"width": 393, "height": 852},
                    device_scale_factor=3,
                    service_workers="block",
                )
                page = context.new_page()
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.goto(f"http://127.0.0.1:{server.server_port}/{PAGE}",
                          wait_until="domcontentloaded")
                page.wait_for_timeout(2500)

                page.add_script_tag(path=str(MODULE))
                rendered = page.evaluate(SHOW_SCREEN)
                if not rendered:
                    failures.append("renderShareAppAdmin() не нарисовал экран")
                page.wait_for_timeout(300)

                data = page.evaluate("""() => {
                  const cards = [...document.querySelectorAll('.share-card')];
                  return {
                    count: cards.length,
                    titles: cards.map(c => c.querySelector('.share-card__title')?.textContent || ''),
                    links: cards.map(c => c.querySelector('.share-card__link')?.getAttribute('href') || ''),
                    linkText: cards.map(c => c.querySelector('.share-card__link')?.textContent || ''),
                    buttons: cards.map(c => [...c.querySelectorAll('button')].map(b => b.textContent.trim())),
                    linkSelect: cards.map(c => {
                      const s = getComputedStyle(c.querySelector('.share-card__link'));
                      return s.userSelect || s.webkitUserSelect;
                    }),
                    smallButtons: cards.flatMap(c => [...c.querySelectorAll('button')])
                      .filter(b => b.getBoundingClientRect().height < 44).length
                  };
                }""")
                if data["count"] != 3:
                    failures.append(f"карточек {data['count']}, ожидали 3")
                for index, (title, url) in enumerate(EXPECTED):
                    if index >= data["count"]:
                        break
                    if data["titles"][index] != title:
                        failures.append(f"карточка {index + 1}: заголовок {data['titles'][index]!r}, ожидали {title!r}")
                    if data["links"][index] != url:
                        failures.append(f"карточка {index + 1}: ссылка {data['links'][index]!r}, ожидали {url!r}")
                    if data["linkText"][index] != url:
                        failures.append(f"карточка {index + 1}: текст адреса {data['linkText'][index]!r}")
                    if data["linkSelect"][index] != "text":
                        failures.append(f"карточка {index + 1}: адрес не выделяется ({data['linkSelect'][index]})")
                    for label in ("Открыть", "Скопировать", "QR-код", "Отправить"):
                        if label not in data["buttons"][index]:
                            failures.append(f"карточка {index + 1}: нет кнопки «{label}»")
                if data["smallButtons"]:
                    failures.append(f"кнопок ниже 44 px: {data['smallButtons']}")

                # Открываем QR-код первой карточки.
                page.locator('.share-card').first.locator('button', has_text="QR-код").click()
                page.wait_for_timeout(400)
                qr = page.evaluate("""() => {
                  const box = document.querySelector('.share-card .share-card__qr');
                  const canvas = box?.querySelector('canvas');
                  if (!canvas) return {missing: true};
                  const ctx = canvas.getContext('2d');
                  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
                  let dark = 0;
                  for (let i = 0; i < pixels.length; i += 4) {
                    if (pixels[i] < 64 && pixels[i + 1] < 64 && pixels[i + 2] < 64) dark++;
                  }
                  return {
                    missing: false,
                    open: box.classList.contains('is-open'),
                    width: canvas.width,
                    height: canvas.height,
                    visible: canvas.getBoundingClientRect().width > 0,
                    dark
                  };
                }""")
                if qr.get("missing"):
                    failures.append("после нажатия «QR-код» canvas не появился")
                else:
                    if not qr["open"]:
                        failures.append("блок QR-кода не открылся")
                    if qr["width"] < 100 or qr["height"] < 100:
                        failures.append(f"canvas слишком маленький: {qr['width']}×{qr['height']}")
                    if not qr["visible"]:
                        failures.append("canvas не виден на странице")
                    if qr["dark"] < 50:
                        failures.append(f"на canvas нет тёмных модулей (dark={qr['dark']})")

                overflow = page.evaluate("""() => {
                  const section = document.getElementById('admin-sub-share');
                  const app = section.querySelector('.share-app');
                  const result = [];
                  for (const el of [section, app, document.documentElement]) {
                    if (!el) continue;
                    result.push({id: el.id || el.className, scroll: el.scrollWidth, client: el.clientWidth});
                  }
                  return result;
                }""")
                for item in overflow:
                    if item["scroll"] > item["client"] + 1:
                        failures.append(f"горизонтальная прокрутка у {item['id']}: "
                                        f"{item['scroll']} > {item['client']}")

                page.evaluate(DARK_THEME)
                page.wait_for_timeout(200)
                dark_path = SHOTS / "share-dark.png"
                page.locator('#admin-sub-share').screenshot(path=str(dark_path))
                page.evaluate(LIGHT_THEME)
                page.wait_for_timeout(200)
                light_path = SHOTS / "share-light.png"
                page.locator('#admin-sub-share').screenshot(path=str(light_path))

                if errors:
                    failures.append("pageerror: " + repr(errors[:3]))

                print("Снимки:", dark_path, light_path)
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
