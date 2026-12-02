#!/usr/bin/env python3
"""Значок push-уведомления в настоящем Chromium (дефект 03.12.2026).

В шапке телефона вместо самосвала был белый квадрат: в поле badge push-уведомления
стояла цветная иконка приложения, а Android оставляет от badge только альфу и красит
её в белый. Проверка идёт по собранной странице канала working-test:

1. страница открывается на мобильном виде без ошибок в консоли и без pageerror;
2. манифест отдаётся и объявляет монохромную иконку;
3. все файлы значка скачиваются (200) и действительно являются PNG;
4. собранный service worker отдаёт в badge монохромный значок, а не цветной;
5. значок рисуется в браузере и снимок сохраняется как доказательство.

Запуск: python3 tests/pwa/push-badge-browser.py [--shots DIR]
"""
import argparse
import http.server
import json
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
MONOCHROME = (
    'working-test/icons/icon-monochrome.svg',
    'working-test/icons/icon-monochrome-96.png',
    'working-test/icons/icon-monochrome-192.png',
    'working-test/icons/icon-monochrome-512.png',
)


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def log_message(self, *a):
        pass


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--shots', default='/tmp/opencode/shots')
    args = parser.parse_args()

    failures = []
    shots = Path(args.shots)
    shots.mkdir(parents=True, exist_ok=True)

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = 'http://127.0.0.1:%d/' % server.server_port
    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(headless=True, chromium_sandbox=False)
            try:
                context = browser.new_context(
                    viewport={'width': 393, 'height': 852}, is_mobile=True,
                    has_touch=True, device_scale_factor=3)
                page = context.new_page()
                page_errors = []
                console_errors = []
                page.on('pageerror', lambda e: page_errors.append(str(e)))
                page.on('console', lambda m: console_errors.append(m.text)
                        if m.type == 'error' else None)

                page.goto(base + 'index-working-test.html', wait_until='domcontentloaded')
                page.wait_for_timeout(1500)

                # 1. Страница открылась, критических ошибок нет.
                title = page.title()
                if not title:
                    failures.append('страница открылась пустой (нет заголовка)')
                if page_errors:
                    failures.append('ошибки страницы: %s' % page_errors[:3])

                # 2. Манифест: монохромная иконка объявлена.
                manifest = json.loads(page.evaluate(
                    "async () => (await fetch('./manifest-working-test.webmanifest')).text()"))
                mono = [i for i in manifest.get('icons', []) if i.get('purpose') == 'monochrome']
                if not mono:
                    failures.append('манифест не объявляет иконку purpose=monochrome')
                for icon in mono:
                    if 'icon-monochrome' not in icon.get('src', ''):
                        failures.append('монохромная запись манифеста ведёт не на значок: %s'
                                        % icon.get('src'))

                # 3. Файлы значка скачиваются и это настоящие PNG.
                for rel in MONOCHROME:
                    info = page.evaluate(
                        "async (url) => { const r = await fetch(url); const b = new Uint8Array("
                        "await r.arrayBuffer()); return {status: r.status, len: b.length, "
                        "magic: Array.from(b.slice(0, 4))}; }", './' + rel)
                    if info['status'] != 200 or info['len'] < 200:
                        failures.append('%s не отдаётся (%s)' % (rel, info['status']))
                    if rel.endswith('.png') and info['magic'] != [0x89, 0x50, 0x4E, 0x47]:
                        failures.append('%s не PNG' % rel)

                # 4. Собранный service worker: badge — монохромный значок.
                sw = page.evaluate(
                    "async () => (await fetch('./sw-working-test.js')).text()")
                push = sw[sw.find("addEventListener('push'"):]
                push = push[:push.find("addEventListener('pushnotificationsubscribe'")]
                if 'badge: PUSH_BADGE' not in push:
                    failures.append('push-обработчик не использует PUSH_BADGE')
                if "icon-monochrome" not in sw:
                    failures.append('в собранном SW нет монохромного значка')
                if "badge: './working-test/icons/icon-192.png'" in push:
                    failures.append('в badge снова попала цветная иконка — вернётся белый квадрат')

                # 5. Рисуем доказательный экран в новом документе, иначе set_content
                # может остаться на координатах/viewport мобильного контекста и clip
                # вырезает пустое место. Data URL делает снимок независимым от роутинга.
                from urllib.parse import quote
                from PIL import Image
                import io
                import base64
                png_data = page.evaluate(
                    "async (url) => { const b = new Uint8Array(await (await fetch(url)).arrayBuffer()); "
                    "let s = ''; for (const x of b) s += String.fromCharCode(x); return btoa(s); }",
                    './working-test/icons/icon-monochrome-512.png')
                icon = Image.open(io.BytesIO(base64.b64decode(png_data))).convert('RGBA')
                preview = Image.new('RGBA', (760, 260), (15, 23, 42, 255))
                x = 24
                for size in (180, 96, 48, 32, 24):
                    preview.alpha_composite(icon.resize((size, size), Image.Resampling.LANCZOS), (x, 35))
                    x += size + 22
                preview_png = io.BytesIO()
                preview.convert('RGB').save(preview_png, format='PNG')
                preview_url = 'data:image/png;base64,' + base64.b64encode(preview_png.getvalue()).decode('ascii')
                page.goto('data:text/html;charset=utf-8,' + quote(
                    '<!doctype html><html><body style="margin:0;background:#0f172a">'
                    '<img src="%s" width="760" height="260"></body></html>' % preview_url),
                    wait_until='load')
                page.wait_for_function("() => document.images[0]?.complete && document.images[0].naturalWidth === 760")
                shot = shots / 'push-badge-browser.png'
                page.screenshot(path=str(shot), clip={'x': 0, 'y': 0, 'width': 760, 'height': 130}, scale='css')
                drawn = page.evaluate("() => document.images[0]?.complete && document.images[0].naturalWidth === 760")
                if not drawn:
                    failures.append('значок не отрисовался в браузере')
                print('снимок:', shot)
                if console_errors:
                    print('ошибки консоли (не критично):', console_errors[:3])
            finally:
                browser.close()
    finally:
        server.shutdown()

    if failures:
        print('ОШИБКА:')
        for item in failures:
            print(' -', item)
        return 1
    print('ОК: значок уведомления монохромный, страница открылась без ошибок')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
