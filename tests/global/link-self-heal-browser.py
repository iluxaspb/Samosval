#!/usr/bin/env python3
"""Chromium-регрессия: «Работа локально» не залипает, когда сервер отвечает.

Жалоба №97 (07.12.2026): «После обновления APK-приложение не выходит из
автономного режима и не подключается автоматически к серверам... связь есть,
Wi-Fi, всё нормально, а по факту связи нет, локальный режим пишет».

Причина: Android WebView иногда отдаёт navigator.onLine === false, хотя
запросы к серверу проходят. Приложение верило подсказке как приговору, и
плашка «Работа локально» держалась даже после успешного ответа сервера.

Проверяем на настоящей собранной странице (393×852): принудительно ставим
navigator.onLine = false и смотрим getSyncStatus:
  - сервер только что ответил → не «Работа локально»;
  - сервер недоступен → «Работа локально» (реальный офлайн не скрываем);
  - давно не отвечал → «Работа локально» (подсказке верим).

Запуск: python3 tests/global/link-self-heal-browser.py [index-working-test.html]
"""
import http.server
import sys
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
PAGE = sys.argv[1] if len(sys.argv) > 1 else "index-working-test.html"

# Принудительно «нет сети» на уровне браузера, как это делает WebView после
# обновления оболочки. Скрипт ставится до загрузки страницы.
OFFLINE = """
Object.defineProperty(Navigator.prototype, 'onLine', {
  configurable: true,
  get() { return false; },
});
"""

PROBE = """() => {
  const run = (unreachable, lastSuccessAt) => {
    offlineServerUnreachable = unreachable;
    offlineStatusSince = 0;
    syncState.lastSuccessAt = lastSuccessAt;
    return getSyncStatus();
  };
  const now = Date.now();
  return {
    onLine: navigator.onLine,
    recent: run(false, now - 5000),
    forced: run(true, now - 5000),
    stale: run(false, 0),
  };
}"""


def main():
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    problems = []
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(args=["--no-sandbox"])
            context = browser.new_context(viewport={"width": 393, "height": 852})
            context.add_init_script(OFFLINE)
            page = context.new_page()
            page.on("pageerror", lambda e: problems.append(f"ошибка страницы: {e}"))
            page.goto(f"http://127.0.0.1:{port}/{PAGE}", wait_until="load")
            page.wait_for_function(
                "() => typeof getSyncStatus === 'function' && typeof syncState === 'object'"
                " && typeof offlineServerUnreachable !== 'undefined'",
                timeout=20000,
            )

            result = page.evaluate(PROBE)
            if result["onLine"] is not False:
                problems.append("не удалось включить «нет сети»: navigator.onLine не false")
            if result["recent"]["state"] == "offline":
                problems.append("сервер ответил 5 с назад, а плашка всё равно «Работа локально»")
            if "Работа локально" in result["recent"]["text"]:
                problems.append("текст «Работа локально» показан при свежем ответе сервера")
            if result["forced"]["state"] != "offline":
                problems.append("сервер недоступен, но реальный офлайн не показан")
            if result["stale"]["state"] != "offline":
                problems.append("сервер молчит давно, но подсказке «нет сети» не поверили")

            page.screenshot(path="/tmp/opencode/shots/link-self-heal-browser.png", full_page=True)
            browser.close()
    finally:
        server.shutdown()

    if problems:
        for problem in problems:
            print(f"[ОШИБКА] {problem}")
        return 1
    print("[OK] «Работа локально»: свежий ответ сервера снимает плашку, реальный офлайн остаётся")
    return 0


if __name__ == "__main__":
    sys.exit(main())
