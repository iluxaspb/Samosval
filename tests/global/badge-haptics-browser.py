#!/usr/bin/env python3
"""Вибрация на бейдже пользователя в шапке (замечание владельца 01.12.2026).

Нажатие на имя пользователя открывает меню аккаунта, но импульса вибрации не
было: бейдж был обычным div, а модуль вибрации вешает импульс только на
кнопки и role="button". Здесь проверяем настоящими (доверенными) событиями
мыши, что нажатие на бейдж вызывает navigator.vibrate, как на остальных
кнопках, и что меню аккаунта по-прежнему открывается.

Chromium 393×852, собранная страница канала working-test.
"""
import http.server
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]

# Считаем вызовы вибрации: в headless-браузере navigator.vibrate может
# отсутствовать, поэтому подменяем его своим счётчиком.
STUB = """() => {
  window.__vibrations = [];
  try {
    Object.defineProperty(navigator, 'vibrate', {
      configurable: true,
      value: (ms) => { window.__vibrations.push(ms); return true; }
    });
  } catch (_) { navigator.vibrate = (ms) => { window.__vibrations.push(ms); return true; }; }
  hasPermission = () => true;
  hasTabAccess = () => true;
  permissionsLoaded = true;
  currentUserRole = 'admin';
  currentUserStatus = 'active';
  currentUid = 'qa';
  document.body.setAttribute('data-perms-ready','1');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  // Шапка появляется только после входа в смену — для проверки показываем её.
  const header = document.getElementById('mainHeader');
  if (header) header.style.display = '';
  return true;
}"""


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def log_message(self, *a):
        pass


def tap(page, selector):
    """Настоящее нажатие мышью: только доверенные события дают вибрацию."""
    box = page.locator(selector).bounding_box()
    page.mouse.move(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
    page.mouse.down()
    page.mouse.up()


def main():
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    failures = []
    with sync_playwright() as play:
        browser = play.chromium.launch(headless=True, chromium_sandbox=False)
        context = browser.new_context(viewport={'width': 393, 'height': 852},
                                      device_scale_factor=2, service_workers='block')
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.goto(f'http://127.0.0.1:{server.server_port}/index-working-test.html',
                  wait_until='domcontentloaded')
        page.wait_for_timeout(1500)
        page.evaluate(STUB)
        page.wait_for_timeout(300)

        # Бейдж должен быть объявлен кнопкой — по ней вибрация и работает.
        shape = page.evaluate("""() => {
          const b = document.getElementById('userBadgeLabel');
          return {role: b.getAttribute('role'), tabindex: b.getAttribute('tabindex'),
                  cursor: getComputedStyle(b).cursor};
        }""")
        print('бейдж:', shape)
        if shape['role'] != 'button':
            failures.append('бейдж не помечен role=button — вибрация не сработает')
        if shape['tabindex'] != '0':
            failures.append('бейдж недоступен с клавиатуры')

        # Контрольная кнопка: на ней вибрация была и раньше.
        tap(page, '.gear-btn')
        page.wait_for_timeout(400)
        gear_pulses = page.evaluate("() => window.__vibrations.length")
        page.evaluate("() => { if (typeof closeSettingsModal === 'function') closeSettingsModal(); }")
        page.wait_for_timeout(300)

        # Само нажатие на имя пользователя.
        page.evaluate("() => { window.__vibrations = []; }")
        tap(page, '#userBadgeLabel')
        page.wait_for_timeout(500)
        pulses = page.evaluate("() => window.__vibrations.slice()")
        menu = page.evaluate("() => !!document.getElementById('wtAccountMenu')")
        print('кнопка-шестерёнка дала импульсов:', gear_pulses)
        print('имя пользователя дало импульсы:', pulses, 'меню аккаунта:', menu)

        if gear_pulses < 1:
            failures.append('вибрация не работает даже на обычной кнопке — проверка недействительна')
        if not pulses:
            failures.append('нажатие на имя пользователя прошло без вибрации')
        if not menu:
            failures.append('меню аккаунта не открылось')

        # Клавиатура: Enter на бейдже тоже открывает меню.
        page.evaluate("() => { if (typeof wtCloseAccountMenu === 'function') wtCloseAccountMenu(); }")
        page.wait_for_timeout(250)
        page.evaluate("() => document.getElementById('userBadgeLabel').focus()")
        page.keyboard.press('Enter')
        page.wait_for_timeout(400)
        menu_by_key = page.evaluate("() => !!document.getElementById('wtAccountMenu')")
        print('меню по Enter:', menu_by_key)
        if not menu_by_key:
            failures.append('Enter на бейдже не открывает меню аккаунта')

        print('pageerror:', errors[:3])
        if errors:
            failures.append(f'ошибки страницы: {errors[:2]}')
        browser.close()
    server.shutdown()

    print('ИТОГ:', 'OK' if not failures else 'ОШИБКИ')
    for f in failures:
        print(' -', f)
    raise SystemExit(1 if failures else 0)


if __name__ == '__main__':
    main()
