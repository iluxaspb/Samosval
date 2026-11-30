#!/usr/bin/env python3
"""Chromium-регрессия: кнопки приложения не выделяют текст при долгом удержании.

Решение владельца 30.11.2026: длинное нажатие на кнопку не должно выделять
текст и показывать меню копирования — ни на обычной кнопке, ни в модальном
окне подтверждения (например, при сбросе таймера ходки).

Проверяется на настоящей странице канала, 393×852. Имя страницы — первый
аргумент (по умолчанию index.html; тестовая линия передаёт
index-working-test.html).
"""
import http.server
import sys
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
PAGE = sys.argv[1] if len(sys.argv) > 1 else "index.html"

CHECK = """() => {
  const cs = (el) => {
    const s = getComputedStyle(el);
    return s.userSelect || s.webkitUserSelect;
  };
  const nodes = [...document.querySelectorAll(
    'button, .btn, [class*="btn"], [role="button"], [onclick], input[type="button"], input[type="submit"]')];
  const bad = [];
  nodes.slice(0, 200).forEach(el => {
    const value = cs(el);
    if (value !== 'none') {
      bad.push({tag: el.tagName, cls: String(el.className || '').slice(0, 40), userSelect: value});
    }
  });
  return {total: nodes.length, bad: bad.slice(0, 10)};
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
                page.goto(f"http://127.0.0.1:{server.server_port}/{PAGE}",
                          wait_until="domcontentloaded")
                page.wait_for_timeout(2500)

                data = page.evaluate(CHECK)
                if data["total"] < 1:
                    failures.append("на странице не найдено кнопок для проверки")
                for item in data["bad"]:
                    failures.append("элемент выделяет текст: "
                                    + f"{item['tag']}.{item['cls']} user-select={item['userSelect']}")

                # Кнопки модального окна подтверждения (showConfirmModal).
                # Функция возвращает Promise — не ждём его в evaluate, иначе
                # прогон зависает до нажатия кнопки.
                page.evaluate("""() => {
                  void window.showConfirmModal('Проверка', 'Текст <b>проверки</b>');
                }""")
                page.wait_for_timeout(400)
                pcm = page.evaluate("""() => {
                  const btn=document.querySelector('.pcm-overlay .pcm-btn-confirm');
                  const cancel=document.querySelector('.pcm-overlay .pcm-btn-cancel');
                  if(!btn||!cancel) return {missing:true};
                  const cs=(el)=>{const s=getComputedStyle(el);return s.userSelect||s.webkitUserSelect;};
                  return {confirm: cs(btn), cancel: cs(cancel),
                          title: document.querySelector('.pcm-title').textContent};
                }""")
                if pcm.get("missing"):
                    failures.append("кнопка окна подтверждения не найдена")
                else:
                    if pcm["confirm"] != "none":
                        failures.append("кнопка подтверждения выделяет текст: "
                                        + repr(pcm["confirm"]))
                    if pcm["cancel"] != "none":
                        failures.append("кнопка отмены выделяет текст: "
                                        + repr(pcm["cancel"]))
                    page.locator('.pcm-overlay .pcm-btn-cancel').click()
                    page.wait_for_timeout(300)

                if not page.evaluate("() => !document.querySelector('.pcm-overlay')"):
                    failures.append("окно подтверждения не закрылось")

                if errors:
                    failures.append("pageerror: " + repr(errors[:3]))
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
