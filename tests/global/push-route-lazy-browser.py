#!/usr/bin/env python3
"""Пуш-жалоба открывает карточку, хотя админка грузится отложенно.

Регрессия №19: после перевода bug-report-admin в группу «admin» имя
window.openBugReport появлялось только после открытия вкладки. Нажатие на
уведомление в APK звало это имя раньше — вызов молча терялся.

Проверяем на собранной странице в Chromium 393×852:
  1. до загрузки админки window.openBugReport уже существует;
  2. два быстрых нажатия дают одну загрузку группы и одно открытие раздела;
  3. id жалобы доходит до карточки (она раскрыта);
  4. при отказе загрузки видна причина, вкладка не открыта, имя остаётся;
  5. повтор после отказа поднимает группу и открывает карточку.

Запуск: python3 tests/global/push-route-lazy-browser.py
"""
import http.server
import json
import os
import re
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
REPORT_ID = 'bug_abc123'

SETUP = """() => {
  hasPermission = () => true; hasTabAccess = () => true; permissionsLoaded = true;
  currentUserRole = 'admin'; currentUserStatus = 'active'; currentUid = 'debug_admin';
  currentEmail = 'admin@example.test';
  document.body.setAttribute('data-perms-ready', '1');
  document.body.classList.remove('summary-viewer-on');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  const container = document.querySelector('.container');
  if (container) container.style.display = 'block';
  document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
  const line = document.getElementById('tab-line');
  if (line) line.classList.add('active');
  wtSessionUser = null;
  wtSession = {profile: {uid: 'debug_admin', email: 'admin@example.test', nickname: 'Админ',
                         role: 'admin', status: 'active', revision: 1, bugReport: true},
               accessToken: 'qa-token', refreshToken: '', expiresAt: Date.now() + 3600000};
  window.appConfirm = () => Promise.resolve(true);
  if (typeof updateNavUI === 'function') updateNavUI();
  return true;
}"""

ADMIN_STATE = """() => {
  const admin = document.getElementById('tab-admin');
  const section = document.getElementById('admin-sub-bugs');
  return {tab: !!admin && admin.classList.contains('active'),
          section: !!section && section.classList.contains('active')};
}"""


def main():
    index = (ROOT / 'index-working-test.html').read_text()
    build = re.search(r'working-test/build/([0-9a-f]{16})/', index).group(1)
    assert (ROOT / 'working-test' / 'build' / build).is_dir(), 'нет сборки ' + build

    fail_admin = {'value': False}
    admin_requests = []
    logs = {'pageErrors': []}

    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

        def handle_error(self, *a):
            pass

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    origin = f'http://127.0.0.1:{server.server_port}'

    with sync_playwright() as p:
        # channel='chromium' — полный Chromium в новом headless: только он
        # отдаёт chrome://sandbox, по которому проверяем песочницу до приложения.
        print('ЗАПУСК: headless=True chromium_sandbox=True channel=chromium '
              'DISPLAY=%r WAYLAND_DISPLAY=%r'
              % (os.environ.get('DISPLAY'), os.environ.get('WAYLAND_DISPLAY')))
        browser = p.chromium.launch(headless=True, chromium_sandbox=True,
                                    channel='chromium')
        context = browser.new_context(viewport={'width': 393, 'height': 852},
                                      is_mobile=True, has_touch=True)
        page = context.new_page()
        page.on('pageerror', lambda e: logs['pageErrors'].append(str(e)))
        page.on('request', lambda r: admin_requests.append(r.url)
                if r.url.endswith('/bug-report-admin.js') else None)

        # Песочница Chrome включена: проверяем chrome://sandbox до приложения.
        # Маршруты ниже перехватывают всё, кроме страницы приложения, поэтому
        # проверка идёт раньше page.route().
        page.goto('chrome://sandbox', wait_until='load')
        sandbox = page.evaluate("() => document.body.innerText")
        assert 'You are adequately sandboxed' in sandbox \
            and 'not adequately sandboxed' not in sandbox, \
            'Chrome без песочницы: ' + ' '.join(sandbox.split())[:200]
        print('OK   chrome://sandbox: песочница включена')

        def handle(route, request):
            url = request.url
            if url == origin + '/':
                return route.fulfill(status=200, content_type='text/html; charset=utf-8',
                                     body=index)
            if url.startswith(origin):
                if url.endswith('/bug-report-admin.js') and fail_admin['value']:
                    return route.abort()
                return route.continue_()
            if '/api/v1/bugs?' in url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'reports': [{
                                         'reportId': REPORT_ID, 'status': 'new',
                                         'message': 'Проверка перехода из уведомления',
                                         'created_at': '2026-12-18T20:00:00+03:00'
                                     }, {
                                         'reportId': 'bug_second', 'status': 'new',
                                         'message': 'Вторая жалоба',
                                         'created_at': '2026-12-18T20:01:00+03:00'
                                     }], 'counts': {}, 'categories': {}, 'stats': {}}))
            if '/api/' in url:
                return route.fulfill(status=200, content_type='application/json', body='{}')
            return route.abort()

        page.route('**/*', handle)

        # 1. Холодный старт: stub есть, группа ещё не исполнена.
        page.goto(origin + '/', wait_until='load')
        page.evaluate(SETUP)
        page.wait_for_timeout(300)
        assert page.evaluate("() => window.__wtLazy.state('admin')") != 'loaded', \
            'админка загрузилась на старте'
        assert page.evaluate("() => typeof window.openBugReport") == 'function', \
            'до загрузки админки нет window.openBugReport — пуш ничего не откроет'

        page.evaluate("""() => {
          window.__adminSwitches = 0;
          const original = window.switchTab;
          window.switchTab = function (name, btn) {
            if (name === 'admin') window.__adminSwitches++;
            return original.apply(this, arguments);
          };
        }""")

        # 2-3. Два нажатия подряд: одна загрузка, одно открытие, id доходит.
        page.evaluate(f"() => {{ window.openBugReport('{REPORT_ID}'); window.openBugReport('{REPORT_ID}'); }}")
        page.wait_for_function("() => window.__wtLazy.ready('admin')", timeout=15000)
        page.wait_for_selector(f'[data-bug-toggle="{REPORT_ID}"][aria-expanded="true"]',
                               timeout=10000)
        state = page.evaluate(ADMIN_STATE)
        assert state['tab'] and state['section'], 'раздел жалоб не открылся: ' + json.dumps(state)
        assert len(admin_requests) == 1, \
            f'два нажатия дали {len(admin_requests)} загрузки админки вместо одной'
        switches = page.evaluate("() => window.__adminSwitches")
        assert switches == 1, f'раздел открылся {switches} раз вместо одного'
        print('OK   холодный старт: одно нажатие/повтор — одна загрузка и одна карточка')

        # 4. Виртуальное время: пока права не готовы, два нажатия с разными id
        # и разнесёнными таймерами дают одно ожидание. Первый таймер запускает
        # быструю загрузку, второй не должен вызвать lazy.load ещё раз.
        # Новый контекст: без восстановления прежней вкладки из localStorage.
        page = browser.new_context(viewport={'width': 393, 'height': 852},
                                   is_mobile=True, has_touch=True).new_page()
        page.on('pageerror', lambda e: logs['pageErrors'].append(str(e)))
        page.on('request', lambda r: admin_requests.append(r.url)
                if r.url.endswith('/bug-report-admin.js') else None)
        page.route('**/*', handle)
        page.goto(origin + '/', wait_until='load')
        page.evaluate(SETUP)
        page.clock.install()
        page.evaluate("""() => {
          permissionsLoaded = false;
          window.__loads = 0;
          window.__opened = [];
          window.__wtLazy.load = function (group) {
            if (group === 'admin') {
              window.__loads++;
              window.openBugReport = function (id) { window.__opened.push(String(id || '')); };
            }
            return Promise.resolve(true);
          };
        }""")
        page.evaluate(f"() => window.openBugReport('{REPORT_ID}')")
        page.clock.fast_forward(100)
        page.evaluate("() => window.openBugReport('bug_second')")
        page.clock.fast_forward(100)
        page.evaluate("() => { permissionsLoaded = true; }")
        page.clock.fast_forward(50)
        page.wait_for_timeout(20)
        page.clock.fast_forward(100)
        page.wait_for_timeout(20)
        page.clock.fast_forward(250)
        page.wait_for_timeout(20)
        loads = page.evaluate("() => window.__loads")
        opened = page.evaluate("() => window.__opened")
        assert loads == 1, f'два ожидания вызвали lazy.load {loads} раз вместо одного'
        assert opened == ['bug_second'], f'открылась не последняя жалоба: {opened}'
        print('OK   ожидание прав одно: старый id не вызывает lazy.load повторно')

        # 5. Истечение ожидания: причина видна, загрузки нет.
        page = browser.new_context(viewport={'width': 393, 'height': 852},
                                   is_mobile=True, has_touch=True).new_page()
        page.on('pageerror', lambda e: logs['pageErrors'].append(str(e)))
        page.route('**/*', handle)
        page.goto(origin + '/', wait_until='load')
        page.evaluate(SETUP)
        page.clock.install()
        page.evaluate("""() => {
          permissionsLoaded = false;
          window.__loads = 0;
          const original = window.__wtLazy.load;
          window.__wtLazy.load = function (group) {
            if (group === 'admin') window.__loads++;
            return original.apply(this, arguments);
          };
          window.openBugReport('bug_timeout');
        }""")
        page.clock.run_for(61000)
        text = page.evaluate("() => document.body.innerText")
        assert 'Права не загрузились. Откройте уведомление ещё раз' in text, \
            'истечение ожидания прав прошло молча'
        assert page.evaluate("() => window.__loads") == 0, \
            'без прав всё равно загрузилась админка'
        print('OK   истечение ожидания прав говорит причину и не грузит админку')

        # 5-6. Отказ загрузки: причина видна, повтор поднимает группу.
        fail_admin['value'] = True
        page.goto(origin + '/', wait_until='load')
        page.evaluate(SETUP)
        page.wait_for_timeout(300)
        page.evaluate("() => window.openBugReport('bug_retry')")
        page.wait_for_function("() => document.body.innerText.includes('Жалобы не загрузились')",
                               timeout=10000)
        failed = page.evaluate(ADMIN_STATE)
        assert not failed['tab'], 'при отказе загрузки вкладка всё равно открылась'
        assert page.evaluate("() => typeof window.openBugReport") == 'function', \
            'после отказа пропало имя window.openBugReport'
        fail_admin['value'] = False
        page.evaluate("() => window.openBugReport('bug_retry')")
        page.wait_for_function("() => window.__wtLazy.ready('admin')", timeout=15000)
        page.wait_for_timeout(600)
        retried = page.evaluate(ADMIN_STATE)
        assert retried['tab'] and retried['section'], \
            'повтор после отказа не открыл раздел жалоб: ' + json.dumps(retried)
        print('OK   отказ загрузки показывает причину, повтор открывает раздел')

        assert not logs['pageErrors'], 'ошибки страницы: ' + json.dumps(logs['pageErrors'],
                                                                       ensure_ascii=False)
        browser.close()
    server.shutdown()
    print('\nВСЁ ПРОЙДЕНО: пуш-жалоба работает при отложенной админке')


if __name__ == '__main__':
    main()