#!/usr/bin/env python3
"""Проверка режима оболочки на настоящем комплекте (без телефона).

Оболочка APK отдаёт файлы комплекта с домена канала и подмешивает в HTML
`window.SAMOSVAL_SHELL='apk'`. Здесь мы делаем то же самое в Chromium: поднимаем
локальный сервер над каталогом комплекта, подставляем флаг и проверяем, что
страница открывается, service worker НЕ регистрируется (иначе два механизма
офлайна конфликтовали бы), ошибок нет и блок «Приложение на телефоне» на месте.

Запуск: python3 tests/android/shell-mode.py [--dir DIR] [--shots DIR]
"""
import argparse
import json
import os
import sys
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *args):  # noqa: D102 - без шума в выводе
        pass


def serve(directory: Path) -> tuple[ThreadingHTTPServer, str]:
    handler = partial(QuietHandler, directory=str(directory))
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_address[1]}"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", default=str(ROOT / "android/app/src/main/assets/www"),
                    help="каталог комплекта (по умолчанию — вшитый в APK)")
    ap.add_argument("--shots", default="/tmp/opencode/shots/android")
    args = ap.parse_args()

    bundle = Path(args.dir)
    if not (bundle / "index-working-test.html").is_file():
        print(f"нет комплекта: {bundle}", file=sys.stderr)
        return 1
    shots = Path(args.shots)
    shots.mkdir(parents=True, exist_ok=True)

    server, base = serve(bundle)
    errors, failed = [], []
    try:
        with sync_playwright() as pw:
            browser_env = {k: v for k, v in os.environ.items() if "proxy" not in k.lower()}
            browser = pw.chromium.launch(args=["--no-sandbox", "--no-proxy-server"], env=browser_env)
            ctx = browser.new_context(viewport={"width": 393, "height": 852},
                                      device_scale_factor=2, is_mobile=True, has_touch=True)
            page = ctx.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on("requestfailed", lambda r: failed.append(f"{r.url} {r.failure}"))
            # Оболочка подмешивает флаг в HTML — повторяем это до загрузки страницы.
            page.add_init_script("window.SAMOSVAL_SHELL='apk';")
            page.goto(f"{base}/index-working-test.html", wait_until="load", timeout=60000)
            page.wait_for_timeout(4000)
            info = page.evaluate("""async () => {
                const regs = await navigator.serviceWorker?.getRegistrations?.() || [];
                return {
                    flag: window.SAMOSVAL_SHELL || '',
                    build: document.querySelector('meta[name="working-test-build"]')?.content || '',
                    version: document.querySelector('meta[name="working-test-version"]')?.content || '',
                    swRegistrations: regs.length,
                    shellGroup: !!document.getElementById('test-pwa-settings'),
                    shellVersionText: document.getElementById('apk-shell-version')?.textContent || '',
                    bodyText: (document.body.innerText || '').slice(0, 120)
                };
            }""")
            # Экран настроек доступен только администратору, поэтому блок проверяем
            # по факту его создания в DOM (pwa.js добавляет его сразу).
            page.screenshot(path=str(shots / "shell-mode.png"), full_page=False)
            browser.close()
    finally:
        server.shutdown()

    report = {"bundle": str(bundle), "url": base, "probe": info,
              "pageerrors": errors, "failedRequests": failed}
    print(json.dumps(report, ensure_ascii=False, indent=2))

    problems = []
    if info["flag"] != "apk":
        problems.append("флаг оболочки не применился")
    if info["swRegistrations"]:
        problems.append(f"в режиме оболочки зарегистрирован service worker ({info['swRegistrations']})")
    if errors:
        problems.append(f"ошибки страницы: {errors[:3]}")
    if not info["build"] or not info["version"]:
        problems.append("на странице нет номера версии/сборки")
    if not info["shellGroup"]:
        problems.append("нет блока «Приложение на телефоне» — режим оболочки не включился")
    if problems:
        print("\nПРОБЛЕМЫ:", *problems, sep="\n  ", file=sys.stderr)
        return 1
    print("\nOK: комплекс открывается в режиме оболочки, service worker не регистрируется")
    return 0


if __name__ == "__main__":
    sys.exit(main())
