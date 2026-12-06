#!/usr/bin/env python3
"""Браузерная проверка: сайт тестового канала со своего сервера работает.

Мобильный вид 393x852, Chromium. Проверяем то, что легко сломать при переезде
статики: страница открывается, скрипты грузятся без ошибок, service worker
регистрируется и подтверждает офлайн-комплект, version.json читается по сети
без кэша, второй запуск без сети открывается из офлайн-копии.

Запуск: python3 tests/android/site-browser.py [--url URL] [--shots DIR]
"""
import argparse
import json
import os
import sys
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

DEFAULT_URL = "https://samosval-test.iluxa.pro/index-working-test.html"

PROBE = """async () => {
    const out = {};
    out.title = document.title;
    out.build = document.querySelector('meta[name="working-test-build"]')?.content || '';
    out.version = document.querySelector('meta[name="working-test-version"]')?.content || '';
    out.controlled = !!navigator.serviceWorker?.controller;
    const regs = await (navigator.serviceWorker?.getRegistrations?.() || []);
    out.swRegistrations = regs.length;
    out.swState = regs[0]?.active?.state || regs[0]?.installing?.state || '';
    try {
        const r = await fetch('./version.json?cb=' + Date.now(), {cache: 'no-store'});
        out.versionJson = r.ok ? await r.json() : {error: r.status};
    } catch (e) { out.versionJson = {error: String(e)}; }
    const keys = await caches.keys();
    out.shellCaches = keys.filter(k => k.startsWith('samosval-working-test-shell-'));
    out.shellCacheFiles = out.shellCaches.length
        ? (await (await caches.open(out.shellCaches[0])).keys()).length : 0;
    const overlay = document.getElementById('authOverlay');
    out.authOverlay = overlay ? getComputedStyle(overlay).display : 'нет';
    out.bodyText = (document.body.innerText || '').slice(0, 140);
    return out;
}"""

OFFLINE_PROBE = """() => ({
    title: document.title,
    build: document.querySelector('meta[name="working-test-build"]')?.content || '',
    controlled: !!navigator.serviceWorker?.controller,
    bodyText: (document.body.innerText || '').slice(0, 140)
})"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default=DEFAULT_URL)
    # Адрес, по которому реально идём. По умолчанию 127.0.0.1: сервер стоит на
    # этой же машине, а выход на свой публичный адрес через роутер (hairpin)
    # здесь нестабилен и к делу не относится — телефон пойдёт по интернету.
    ap.add_argument("--map", default="127.0.0.1", help="куда направить домен (пусто — как в DNS)")
    ap.add_argument("--shots", default="/tmp/opencode/shots/android")
    args = ap.parse_args()
    args_map = args.map

    shots = Path(args.shots)
    shots.mkdir(parents=True, exist_ok=True)
    errors, failed = [], []

    with sync_playwright() as pw:
        # --no-proxy-server: на сервере в окружении стоит HTTPS_PROXY (выход в
        # интернет), и Chromium по умолчанию идёт через него. Телефон ходит
        # напрямую, поэтому и проверять надо напрямую — иначе замеряем прокси,
        # а не сайт (проверено 06.12.2026: через прокси 16-80 с на запрос,
        # напрямую 0,04 с).
        # На сервере в окружении стоит HTTPS_PROXY (выход в интернет). Chromium
        # читает эти переменные сам и при этом игнорирует --no-proxy-server,
        # поэтому переменные убираем из окружения браузера: телефон ходит
        # напрямую, значит и проверять надо напрямую (проверено 06.12.2026).
        browser_env = {k: v for k, v in os.environ.items() if "proxy" not in k.lower()}
        launch_args = ["--no-sandbox", "--no-proxy-server"]
        if args_map:
            host = urlparse(args.url).hostname
            launch_args.append(f"--host-resolver-rules=MAP {host} {args_map}")
        browser = pw.chromium.launch(args=launch_args, env=browser_env)
        ctx = browser.new_context(
            viewport={"width": 393, "height": 852},
            device_scale_factor=2,
            is_mobile=True,
            has_touch=True,
            user_agent=("Mozilla/5.0 (Linux; Android 13; SM-A536B) AppleWebKit/537.36 "
                        "(KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"),
        )
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("requestfailed", lambda r: failed.append(f"{r.url} {r.failure}"))

        page.goto(args.url, wait_until="load", timeout=90000)
        # Первый запуск скачивает весь комплект (7 МБ) и проверяет SHA-256.
        # Воркер начинает управлять страницей только после перезагрузки,
        # поэтому: ждём активации, перезагружаемся онлайн, и уже потом
        # проверяем офлайн — как это делает человек.
        page.wait_for_timeout(3000)
        # Комплект — 7 МБ и 160 файлов, по 4 за раз. Со своего же сервера
        # через внешний адрес это занимает до двух минут, поэтому ждём
        # активации с запасом, а не «на глазок».
        try:
            page.wait_for_function(
                "async () => { const r = await navigator.serviceWorker.getRegistrations();"
                " return r.some(x => x.active && x.active.state === 'activated'); }",
                timeout=300000,
            )
        except Exception as exc:
            print(f"воркер не активировался: {str(exc).splitlines()[0]}", file=sys.stderr)
        page.reload(wait_until="load", timeout=90000)
        page.wait_for_timeout(4000)
        info = page.evaluate(PROBE)
        page.screenshot(path=str(shots / "site-login.png"), full_page=False)

        ctx.set_offline(True)
        try:
            page.reload(wait_until="load", timeout=60000)
            page.wait_for_timeout(3000)
            offline = page.evaluate(OFFLINE_PROBE)
            page.screenshot(path=str(shots / "site-offline.png"), full_page=False)
        except Exception as exc:
            offline = {"error": str(exc).splitlines()[0]}
        ctx.set_offline(False)
        browser.close()

    report = {"url": args.url, "online": info, "offline": offline,
              "pageerrors": errors, "failedRequests": failed}
    print(json.dumps(report, ensure_ascii=False, indent=2))

    problems = []
    if errors:
        problems.append(f"ошибки страницы: {errors[:3]}")
    if not info["swRegistrations"]:
        problems.append("service worker не зарегистрирован")
    if not info["versionJson"].get("build"):
        problems.append("version.json не прочитан")
    if not info["shellCaches"]:
        problems.append("офлайн-кэш не создан")
    if offline.get("error"):
        problems.append(f"офлайн-запуск не удался: {offline['error']}")
    elif offline.get("build") != info["build"]:
        problems.append(f"офлайн открылась другая сборка: {offline.get('build')} != {info['build']}")
    if problems:
        print("\nПРОБЛЕМЫ:", *problems, sep="\n  ", file=sys.stderr)
        return 1
    print("\nOK: страница, service worker, version.json и офлайн-копия работают")
    return 0


if __name__ == "__main__":
    sys.exit(main())
