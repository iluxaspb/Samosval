#!/usr/bin/env python3
"""Chromium-проверка журнала консоли админки (решение владельца 01.12.2026).

Проверяет на настоящей странице канала (393×852, service_workers="block"):
  * запись console.error и запись запроса к серверу (__wtLogRequest) видны
    в #consoleView;
  * после location.reload() журнал поднимается из localStorage — запись
    «проверка» остаётся на месте;
  * кнопка «Отправить» (consoleShare) не роняет страницу и показывает тост.

Сборка не пересобирается: тест подставляет в отдаваемые страницы текущие
исходники консоли (core/00-config-state.js и блок кнопок из shell.html),
поэтому проверяется новый код, а не устаревший build id.

Запуск: python3 tests/global/console-log-browser.py
"""
import http.server
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
PAGE = "index-working-test.html"
SHOTS = Path("/tmp/opencode/shots")

CONSOLE_START = "  // ВСТРОЕННАЯ КОНСОЛЬ ОТЛАДКИ"
CONSOLE_END = "  const FORCED_ADMIN_EMAIL"


def console_block(text):
    start = text.find(CONSOLE_START)
    end = text.find(CONSOLE_END, start)
    if start < 0 or end < 0:
        raise SystemExit("не найден блок консоли в исходнике")
    return text[start:end]


SOURCE = (ROOT / "working-test/source/core/00-config-state.js").read_text()
SHELL = (ROOT / "working-test/source/shell.html").read_text()
NEW_BLOCK = console_block(SOURCE)


def console_markup(html):
    start = html.find('<div class="console-actions">')
    end = html.find('<div id="consoleView"', start)
    if start < 0 or end < 0:
        raise SystemExit("не найден блок консоли в разметке")
    return html[start:end]


NEW_MARKUP = console_markup(SHELL)

LIGHT_THEME = """
:root { --bg: #f1f5f9; --card: #ffffff; --text: #0f172a; --muted: #475569;
        --primary: #2563eb; --border: #cbd5e1; }
"""

# Вкладка «Админ» скрыта до готовности прав (body[data-perms-ready="1"]).
# Для проверки консоли открываем её напрямую.
SHOW_CONSOLE = """() => {
  document.body.setAttribute('data-perms-ready', '1');
  const container = document.querySelector('.container');
  if (container) container.style.display = '';
  ['pendingScreen', 'disabledScreen', 'authOverlay'].forEach(id => {
    const screen = document.getElementById(id);
    if (screen) screen.style.display = 'none';
  });
  document.getElementById('tab-admin').classList.add('active');
  switchAdminTab('console');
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
    notes = []
    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(headless=True, chromium_sandbox=False)
            try:
                context = browser.new_context(viewport={"width": 393, "height": 852},
                                              device_scale_factor=3, service_workers="block")
                page = context.new_page()
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))

                def patch_core(route):
                    response = route.fetch()
                    body = response.text()
                    old = console_block(body)
                    route.fulfill(response=response,
                                  body=body.replace(old, NEW_BLOCK, 1))

                def patch_page(route):
                    response = route.fetch()
                    body = response.text()
                    route.fulfill(response=response,
                                  body=body.replace(console_markup(body), NEW_MARKUP, 1))

                page.route("**/working-test/build/*/core.js", patch_core)
                page.route("**/" + PAGE, patch_page)

                page.goto(f"http://127.0.0.1:{server.server_port}/{PAGE}",
                          wait_until="domcontentloaded")
                page.wait_for_timeout(2500)

                page.evaluate(SHOW_CONSOLE)
                page.evaluate("console.error('проверка')")
                page.evaluate("__wtLogRequest({method:'GET', path:'/api/v2/shifts?shiftId=7',"
                              " status:200, ms:120})")
                page.wait_for_timeout(300)
                text = page.inner_text("#consoleView")
                if "проверка" not in text:
                    failures.append("запись console.error не попала в #consoleView")
                if "/api/v2/shifts" not in text:
                    failures.append("запрос к серверу не попал в #consoleView")
                if "120 мс" not in text:
                    failures.append("в записи запроса нет длительности")
                if "shiftId=7" in text:
                    failures.append("в журнал попал query запроса")

                SHOTS.mkdir(parents=True, exist_ok=True)
                page.screenshot(path=str(SHOTS / "console-dark.png"))

                page.evaluate("location.reload()")
                page.wait_for_load_state("domcontentloaded")
                page.wait_for_timeout(2500)
                page.evaluate(SHOW_CONSOLE)
                page.wait_for_timeout(300)
                after = page.inner_text("#consoleView")
                if "проверка" not in after:
                    failures.append("после перезагрузки запись «проверка» пропала")
                if "/api/v2/shifts" not in after:
                    failures.append("после перезагрузки запись запроса пропала")

                # Светлая тема: приложение пока одно (тёмное), поэтому для
                # снимка подставляем светлые переменные — видно, что журнал
                # читается и на светлом фоне.
                page.add_style_tag(content=LIGHT_THEME)
                page.wait_for_timeout(200)
                page.screenshot(path=str(SHOTS / "console-light.png"))
                page.reload(wait_until="domcontentloaded")
                page.wait_for_timeout(2500)
                page.evaluate(SHOW_CONSOLE)
                page.wait_for_timeout(300)

                share_button = page.locator('button[onclick="consoleShare()"]')
                if share_button.count() == 1:
                    share_button.click()
                else:
                    notes.append("кнопки «Отправить» нет в разметке — вызван consoleShare()")
                    page.evaluate("void consoleShare()")
                page.wait_for_timeout(600)
                toast = page.evaluate("""() => {
                  const t = document.getElementById('toast');
                  if (!t) return null;
                  return {shown: t.classList.contains('show'), text: t.textContent};
                }""")
                if not toast or not toast["shown"]:
                    failures.append("после «Отправить» не показан тост")
                elif "Журнал" not in toast["text"] and "отправить" not in toast["text"]:
                    failures.append("тост после «Отправить» непонятный: " + repr(toast["text"]))

                if errors:
                    failures.append("pageerror: " + repr(errors[:3]))
            finally:
                browser.close()
    finally:
        server.shutdown()

    for problem in failures:
        print("ПРОВАЛ:", problem)
    for note in notes:
        print("ЗАМЕТКА:", note)
    print("Снимки:", SHOTS / "console-dark.png", SHOTS / "console-light.png")
    print("ИТОГ:", "OK" if not failures else f"{len(failures)} провалов")
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
