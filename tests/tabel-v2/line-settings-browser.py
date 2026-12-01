#!/usr/bin/env python3
"""Кнопка «Настройки линии» (⚙ в шапке) открывает только настройки объекта.

Замечание владельца 01.12.2026: раньше шестерёнка вместе с окном настроек
выводила на экран сам Табель и подсвечивала его вкладку внизу — человек,
пришедший за настройками линии, оказывался внутри табеля. Здесь проверяем
обратное: окно «Настройки объекта» открыто, табель не виден, внизу горит
«Линия». И что сам табель по своей кнопке по-прежнему открывается.

Chromium 393×852, собранная страница канала working-test.
"""
import datetime
import http.server
import threading
from pathlib import Path
from zoneinfo import ZoneInfo

from playwright.sync_api import sync_playwright


import datetime
import http.server
import threading
from pathlib import Path
from zoneinfo import ZoneInfo

from playwright.sync_api import sync_playwright

ROOT = Path('/home/iluxa/.local/share/opencode/worktree/83b6a4/testline-direction-material')
SHOTS = Path('/tmp/opencode/shots')
TODAY = datetime.datetime.now(ZoneInfo('Europe/Moscow')).date().isoformat()

SETUP = """({today}) => {
  hasPermission = () => true;
  hasTabAccess = () => true;
  permissionsLoaded = true;
  currentUserRole = 'admin';
  currentUserStatus = 'active';
  isNasRuntime = () => false;
  currentUid = 'qa';
  document.body.setAttribute('data-perms-ready','1');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  state.objects = [{id:'obj-line', name:'Объект Линии', startDate:today}];
  state.shift = { id:'shift-line', objectId:'obj-line', objectName:'Объект Линии',
    startDate: today, workShift:'day', isActive: true };
  return true;
}"""

READ = """() => {
  const tabel = document.querySelector('.tn-app');
  const dialog = document.querySelector('dialog.tn[open]');
  const navActive = [...document.querySelectorAll('.nav-btn.active')]
    .map(b => (b.id || '').replace('nav-', '') || b.textContent.trim());
  return {
    dialog: dialog ? dialog.querySelector('header b').textContent.trim() : null,
    tabelMounted: !!tabel,
    tabelVisible: tabel ? tabel.getBoundingClientRect().height > 50 : false,
    navActive,
    lineTabActive: !!document.querySelector('#tab-line.active'),
  };
}"""


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def log_message(self, *a):
        pass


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
        page.evaluate(SETUP, {'today': TODAY})
        page.wait_for_timeout(300)

        page.evaluate("() => document.querySelector('.tabel-object-gear').click()")
        page.wait_for_timeout(2500)
        state = page.evaluate(READ)
        page.screenshot(path=str(SHOTS / 'gear-settings.png'))
        print('после нажатия ⚙:', state)

        if state['dialog'] != 'Настройки объекта':
            failures.append(f'окно настроек не открылось: {state["dialog"]}')
        if state['tabelVisible']:
            failures.append('табель открылся и виден — должен остаться скрытым')
        if state['navActive'] and state['navActive'] != ['line']:
            failures.append(f'подсветилась чужая вкладка: {state["navActive"]}')
        if not state['lineTabActive']:
            failures.append('вкладка «Линия» погасла')

        # Закрываем окно — человек остаётся на линии, табель не всплывает.
        page.evaluate("() => { const d = document.querySelector('dialog.tn[open]'); if (d) d.close(); }")
        page.wait_for_timeout(800)
        after = page.evaluate(READ)
        print('после закрытия окна:', after)
        if after['tabelVisible']:
            failures.append('после закрытия окна табель остался на экране')
        if not after['lineTabActive']:
            failures.append('после закрытия окна вкладка «Линия» не активна')

        # Табель по своей кнопке по-прежнему открывается.
        page.evaluate("() => document.getElementById('nav-tabel-v2').click()")
        page.wait_for_timeout(2500)
        opened = page.evaluate(READ)
        print('после кнопки «Табель»:', opened)
        if not opened['tabelVisible']:
            failures.append('табель не открылся по своей кнопке')
        if 'tabel-v2' not in opened['navActive']:
            failures.append('кнопка «Табель» не подсветилась')

        # Возврат на линию и повторное ⚙ — снова только настройки.
        page.evaluate("() => document.getElementById('nav-line').click()")
        page.wait_for_timeout(800)
        page.evaluate("() => document.querySelector('.tabel-object-gear').click()")
        page.wait_for_timeout(2000)
        again = page.evaluate(READ)
        print('повторное ⚙:', again)
        if again['dialog'] != 'Настройки объекта':
            failures.append('повторно окно настроек не открылось')
        if again['tabelVisible']:
            failures.append('повторно открылся табель')
        if again['navActive'] != ['line']:
            failures.append(f'повторно подсветилась чужая вкладка: {again["navActive"]}')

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
