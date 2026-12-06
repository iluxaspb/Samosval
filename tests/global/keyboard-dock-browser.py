#!/usr/bin/env python3
"""Нижнее меню и экранная клавиатура в APK (жалоба №89, 06.12.2026).

В Android WebView с `adjustResize` клавиатура уменьшает окно, и нижнее меню,
закреплённое внизу, поднималось вместе с ней: занята половина экрана, в таблице
видно три строки. В Chrome клавиатура страницу не уменьшает, поэтому там всё
было нормально.

Проверяем на собранной странице канала в Chromium 393×852:
1. Окно просело при поле в фокусе (так выглядит WebView) — на body появляется
   `kb-open`, меню скрыто, полноэкранный табель занимает низ экрана.
2. Клавиатура закрылась (окно вернулось, фокус ушёл) — меню снова видно.
3. Небольшая просадка без поля в фокусе (адресная строка) меню не прячет.

Снимки — /tmp/opencode/shots/.
"""
import http.server
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SHOTS = Path('/tmp/opencode/shots')


def main():
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(ROOT), **kwargs)

        def do_GET(self):
            if self.path in ('/', '/index.html'):
                self.path = '/index-working-test.html'
            return super().do_GET()

        def log_message(self, *args):
            pass

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    origin = f'http://127.0.0.1:{server.server_port}'
    SHOTS.mkdir(parents=True, exist_ok=True)

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, chromium_sandbox=False)
        context = browser.new_context(viewport={'width': 393, 'height': 852}, is_mobile=True, has_touch=True)
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.route('**/*', lambda r: r.continue_() if r.request.url.startswith(origin) else r.abort())
        page.goto(origin + '/', wait_until='load')
        page.wait_for_function("() => typeof window.WorkingTestKeyboardDock !== 'undefined'")

        # Поле ввода и «табель» для проверки: настоящий экран табеля требует
        # сервер, а правило клавиатуры от данных не зависит.
        page.evaluate("""() => {
          const input = document.createElement('input');
          input.id = 'qa-keyboard-input';
          input.style.cssText = 'position:fixed;top:0;left:0;z-index:20000';
          document.body.append(input);
          const tn = document.createElement('div');
          tn.className = 'tn-app';
          tn.id = 'qa-tn-app';
          document.body.append(tn);
          // WebView adjustResize: окно ниже обычного. visualViewport в
          // headless-браузере не уменьшается, поэтому проверяем второй признак.
          window.__qaHeight = 852;
          Object.defineProperty(window, 'innerHeight', {
            configurable: true,
            get: () => window.__qaHeight,
          });
        }""")

        def set_height(height):
            page.evaluate("(h) => { window.__qaHeight = h; window.dispatchEvent(new Event('resize')); }", height)

        # Обычное состояние меню на этом экране (у входа навигация скрыта
        # отдельным правилом — сравниваем именно с её исходным видом).
        baseline = page.evaluate("() => getComputedStyle(document.getElementById('bottomNav')).display")

        # 1. Клавиатура открыта: поле в фокусе, окно просело.
        page.focus('#qa-keyboard-input')
        set_height(390)
        assert page.evaluate("() => document.body.classList.contains('kb-open')"), 'клавиатура открыта — меню должно спрятаться'
        assert page.evaluate("() => getComputedStyle(document.getElementById('bottomNav')).display") == 'none', 'нижнее меню видно над клавиатурой'
        tn = page.evaluate("() => { const s = getComputedStyle(document.getElementById('qa-tn-app')); return {bottom: s.bottom, height: s.height}; }")
        assert tn['bottom'] == '0px', f'табель не занял низ экрана: {tn}'
        page.screenshot(path=str(SHOTS / 'keyboard-dock-open.png'))

        # 2. Клавиатура закрылась: окно вернулось, фокус ушёл.
        page.evaluate("() => document.getElementById('qa-keyboard-input').blur()")
        set_height(852)
        assert not page.evaluate("() => document.body.classList.contains('kb-open')"), 'меню не вернулось после закрытия клавиатуры'
        assert page.evaluate("() => getComputedStyle(document.getElementById('bottomNav')).display") == baseline, 'меню осталось скрытым'
        page.screenshot(path=str(SHOTS / 'keyboard-dock-closed.png'))

        # 3. Небольшая просадка (адресная строка) без поля в фокусе — не клавиатура.
        set_height(800)
        assert not page.evaluate("() => document.body.classList.contains('kb-open')"), 'адресная строка спрятала меню'
        set_height(852)

        assert not errors, f'ошибки страницы: {errors}'
        browser.close()
    print('ИТОГ: OK — меню прячется при клавиатуре и возвращается после неё')


if __name__ == '__main__':
    main()
