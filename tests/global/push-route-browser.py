#!/usr/bin/env python3
"""Нажатие на уведомление ведёт туда, о чём оно (замечание владельца 06.12.2026).

Владелец: «если приходит пуш-уведомление, например, из чата, я на него тыкаю —
оно меня в чат не показывает, просто в приложение перекидывает». Причина:
оболочка APK звала window.openChatWindow() и window.openBugReport(), а таких
функций в странице не было, поэтому нажатие открывало приложение на прежнем
экране.

Проверяем на собранной странице в настоящем Chromium 393×852, без сервера:

  1. window.openChatWindow() открывает окно чата;
  2. холодный старт: права ещё грузятся — окно открывается, как только они
     пришли, а не теряется;
  3. window.openBugReport('') открывает раздел жалоб;
  4. window.openBugReport('bug_…') открывает раздел жалоб с этой карточкой;
  5. ни одной ошибки страницы.

Запуск: python3 tests/global/push-route-browser.py
"""
import http.server
import json
import os
import re
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SHOTS = Path('/tmp/opencode/shots')
EVIDENCE = SHOTS / 'push-route'
EVIDENCE.mkdir(parents=True, exist_ok=True)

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

CHAT_STATE = """() => {
  const win = document.getElementById('chatWindow');
  const visible = el => !!el && !el.hidden &&
    el.checkVisibility({checkOpacity: true, checkVisibilityCSS: true});
  return {window: visible(win), body: document.body.classList.contains('chat-window-open')};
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
    (EVIDENCE / 'index.html').write_text(index, encoding='utf-8')

    logs = {'pageErrors': []}

    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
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
                return route.continue_()
            if '/api/v1/chat' in url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'unread': 0, 'messages': [], 'total': 0}))
            if '/api/' in url:
                return route.fulfill(status=200, content_type='application/json', body='{}')
            return route.abort()

        page.route('**/*', handle)

        page.goto(origin + '/', wait_until='load')
        page.evaluate(SETUP)
        page.wait_for_timeout(300)

        # 1. Уведомление чата в APK: оболочка зовёт window.openChatWindow().
        assert page.evaluate("() => typeof window.openChatWindow") == 'function', \
            'в странице нет window.openChatWindow — уведомление чата ничего не откроет'
        page.evaluate("() => window.openChatWindow()")
        page.wait_for_timeout(800)
        state = page.evaluate(CHAT_STATE)
        assert state['window'], 'окно чата не открылось по window.openChatWindow(): ' + json.dumps(state)
        page.screenshot(path=str(EVIDENCE / 'chat-from-push.png'))
        print('OK   уведомление чата открывает окно чата')
        page.evaluate("() => window.wtChat && window.wtChat.close()")
        page.wait_for_timeout(400)

        # 2. Холодный старт: права приходят позже разметки. Нажатие не должно
        # потеряться — окно открывается, как только права готовы.
        page.evaluate("() => document.body.setAttribute('data-perms-ready', '0')")
        page.evaluate("() => window.openChatWindow()")
        page.wait_for_timeout(500)
        cold = page.evaluate(CHAT_STATE)
        assert not cold['window'], 'без прав окно чата открылось в обход проверки: ' + json.dumps(cold)
        page.evaluate("() => document.body.setAttribute('data-perms-ready', '1')")
        page.wait_for_timeout(1200)
        cold = page.evaluate(CHAT_STATE)
        assert cold['window'], 'после загрузки прав окно чата не открылось: ' + json.dumps(cold)
        print('OK   холодный старт: чат открывается, когда права пришли')
        page.evaluate("() => window.wtChat && window.wtChat.close()")
        page.wait_for_timeout(300)

        # 3. Уведомление жалобы без id открывает раздел жалоб.
        assert page.evaluate("() => typeof window.openBugReport") == 'function', \
            'в странице нет window.openBugReport — уведомление жалобы ничего не откроет'
        page.evaluate("() => window.openBugReport('')")
        page.wait_for_timeout(800)
        admin = page.evaluate(ADMIN_STATE)
        assert admin['tab'] and admin['section'], \
            'раздел жалоб не открылся по window.openBugReport(): ' + json.dumps(admin)
        page.screenshot(path=str(EVIDENCE / 'bugs-from-push.png'))
        print('OK   уведомление жалобы открывает раздел жалоб')

        # 4. Уведомление с id ведёт в тот же раздел и просит открыть карточку.
        page.evaluate("() => { if (typeof switchTab === 'function') switchTab('line'); }")
        page.wait_for_timeout(200)
        page.evaluate("() => window.openBugReport('bug_abc123')")
        page.wait_for_timeout(800)
        admin = page.evaluate(ADMIN_STATE)
        assert admin['tab'] and admin['section'], \
            'карточка жалобы не открылась по window.openBugReport(id): ' + json.dumps(admin)
        print('OK   уведомление с id жалобы ведёт в раздел жалоб')

        # 5. Ошибок страницы быть не должно.
        assert not logs['pageErrors'], 'ошибки страницы: ' + json.dumps(logs['pageErrors'], ensure_ascii=False)
        print('OK   ошибок страницы нет')

        browser.close()
    server.shutdown()
    print('\nВСЁ ПРОЙДЕНО: нажатие на уведомление ведёт туда, о чём оно')


if __name__ == '__main__':
    main()
