#!/usr/bin/env python3
"""Автообновление канала working-test: скачанная сборка включается сама.

Жалоба №13 (02.12.2026). После выпуска 1.17.23 владелец видел новый номер
версии, но старую строку обмена: страница приходит по сети (network-first),
а новый service worker оставался в waiting — браузер не активировал его сам,
и приложение продолжало отдавать старый офлайн-кэш. Теперь страница сама
просит ожидающий воркер включиться (WORKING_TEST_PWA_APPLY) и сама ищет
выпуск, пока приложение открыто.

Проверка в настоящем Chromium на собранной странице канала:
1. открываем сборку A и дожидаемся, что воркер управляет страницей;
2. подменяем сайт на сборку B (тот же код плюс метка в workspace.css,
   собранную тем же сборщиком);
3. ничего не нажимая и не перезагружая, ждём: страница обязана сама перейти
   на сборку B, а CSS из офлайн-кэша — содержать метку.

Метка ставится в CSS, потому что именно стили «залипали» у владельца.
"""
import argparse
import http.server
import json
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
MARKER = "auto-apply-regression-02-12-2026"
# Сколько ждём самостоятельного включения сборки. Проверка идёт каждые 5 с,
# установка воркера — несколько секунд; минута с запасом.
APPLY_TIMEOUT = 90.0

STATE = """async () => {
  const registration = await navigator.serviceWorker.getRegistration();
  const css = await (await fetch('./working-test/tabel-v2/workspace.css')).text();
  const meta = document.querySelector('meta[name="working-test-build"]');
  return {
    build: meta ? meta.content : '',
    controlled: !!navigator.serviceWorker.controller,
    waiting: registration && registration.waiting ? registration.waiting.state : null,
    cssMarker: css.indexOf(%s) !== -1,
  };
}""" % json.dumps(MARKER)


def prepare_new_build(workdir):
    """Собирает вторую сборку тем же сборщиком, добавляя метку в CSS."""
    new_root = workdir / 'new'
    new_root.mkdir()
    ignore = shutil.ignore_patterns('build')
    shutil.copytree(ROOT / 'working-test', new_root / 'working-test', ignore=ignore)
    shutil.copytree(ROOT / 'tools', new_root / 'tools', ignore=ignore)
    shutil.copy2(ROOT / 'manifest-working-test.webmanifest', new_root / 'manifest-working-test.webmanifest')
    css = new_root / 'working-test' / 'tabel-v2' / 'workspace.css'
    css.write_text(css.read_text(encoding='utf-8') + '\n/* %s */\n' % MARKER, encoding='utf-8')
    subprocess.run([sys.executable, 'tools/build-working-test.py'], cwd=new_root, check=True,
                   stdout=subprocess.DEVNULL)
    return new_root, json.loads((new_root / 'version.json').read_text(encoding='utf-8'))['build']


class Site:
    """Корень раздачи переключается на ходу: так имитируется выпуск."""

    root = ROOT


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--keep', action='store_true', help='не удалять временные сборки')
    args = parser.parse_args()

    old_build = json.loads((ROOT / 'version.json').read_text(encoding='utf-8'))['build']
    workdir = Path(tempfile.mkdtemp(prefix='samosval-auto-apply-'))
    failures = []
    try:
        new_root, new_build = prepare_new_build(workdir)
        if new_build == old_build:
            print('ОШИБКА: вторая сборка совпала с первой, проверка невозможна')
            return 1
        print('сборка A: %s, сборка B: %s' % (old_build, new_build))

        class Handler(http.server.SimpleHTTPRequestHandler):
            def __init__(self, *a, **kw):
                super().__init__(*a, directory=str(Site.root), **kw)

            def log_message(self, *a):
                pass

        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        url = 'http://127.0.0.1:%d/index-working-test.html' % server.server_port
        try:
            with sync_playwright() as play:
                browser = play.chromium.launch(headless=True, chromium_sandbox=False)
                try:
                    context = browser.new_context(
                        viewport={'width': 384, 'height': 783}, is_mobile=True,
                        has_touch=True, device_scale_factor=3)
                    page = context.new_page()
                    page.goto(url, wait_until='domcontentloaded')
                    # Ждём, пока воркер возьмёт страницу под управление.
                    deadline = time.monotonic() + 60
                    while time.monotonic() < deadline:
                        state = page.evaluate(STATE)
                        if state['controlled']:
                            break
                        page.wait_for_timeout(500)
                    if not state['controlled']:
                        failures.append('service worker не взял страницу под управление')
                        raise SystemExit(report(failures))
                    if state['build'] != old_build:
                        failures.append('страница открылась не со сборкой A: ' + repr(state['build']))
                    if state['cssMarker']:
                        failures.append('метка новой сборки попала в старую — проверка бессмысленна')

                    # Выпуск: сайт подменяется, страница остаётся открытой.
                    Site.root = new_root
                    started = time.monotonic()
                    switched = None
                    while time.monotonic() - started < APPLY_TIMEOUT:
                        state = page.evaluate(STATE)
                        if state['build'] == new_build and state['cssMarker'] and state['waiting'] is None:
                            switched = time.monotonic() - started
                            break
                        page.wait_for_timeout(1000)
                    if switched is None:
                        failures.append(
                            'приложение не включило выпущенную сборку само за %d с: %r'
                            % (APPLY_TIMEOUT, page.evaluate(STATE)))
                    else:
                        print('сборка включилась сама за %.1f с без действий пользователя' % switched)
                finally:
                    browser.close()
        finally:
            server.shutdown()
            server.server_close()
        return report(failures)
    finally:
        if args.keep:
            print('временные сборки: %s' % workdir)
        else:
            shutil.rmtree(workdir, ignore_errors=True)


def report(failures):
    if failures:
        print('ОШИБКА:')
        for item in failures:
            print(' - ' + item)
        return 1
    print('ОК: скачанная сборка включается сама, стили обновляются')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
