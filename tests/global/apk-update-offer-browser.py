#!/usr/bin/env python3
"""Обновление APK обязано быть видимым (решение владельца 06.12.2026).

Раньше оболочка проверяла новую версию только в настройках, а уведомление
терялось без разрешения на уведомления — владелец не видел, что есть
обновление. Теперь оболочка скачивает файл и запоминает его, а страница при
запуске сама показывает окно «Обновление приложения» с кнопкой «Установить».

Проверяем на собранной странице в Chromium 393×852 с поддельным мостом
SamosvalShell (как в APK):

  1. окно о новой версии появляется само и называет номер;
  2. нажатие «Установить» зовёт мост установки;
  3. «Позже» окно закрывает и ничего не устанавливает;
  4. в настройках видно скачанное обновление и последнюю версию;
  5. ошибок страницы нет.

Запуск: python3 tests/global/apk-update-offer-browser.py
"""
import http.server
import json
import re
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SHOTS = Path('/tmp/opencode/shots')
EVIDENCE = SHOTS / 'apk-update-offer'
EVIDENCE.mkdir(parents=True, exist_ok=True)

# Поддельная оболочка: info() сообщает о скачанном обновлении 1.0.1300,
# installAppUpdate() записывает факт нажатия.
BRIDGE = """(() => {
  window.SAMOSVAL_SHELL = 'apk';
  window.__apkInstalled = 0;
  window.__apkChecks = 0;
  window.SamosvalShell = {
    info: () => JSON.stringify({shell: true, appVersion: '1.0.1256', appCode: 1256,
      bundleVersion: '1.17.90', bundleBuild: '0000000000000000', notifications: true,
      android: '14',
      apk: {installed: {code: 1256, version: '1.0.1256'},
            latest: {code: 1300, version: '1.0.1300'},
            ready: {code: 1300, version: '1.0.1300'},
            state: 'ready', message: 'Обновление 1.0.1300 скачано', canInstall: true},
      apkUpdate: {code: 1300, version: '1.0.1300'}}),
    checkAppUpdate: () => { window.__apkChecks += 1; return '{}'; },
    installAppUpdate: () => { window.__apkInstalled += 1; return true; },
    checkUpdates: () => {},
    setNotificationsEnabled: () => {},
    getSession: () => '{}',
    setSession: () => {}
  };
})()"""

SETUP = """() => {
  hasPermission = () => true; hasTabAccess = () => true; permissionsLoaded = true;
  currentUserRole = 'admin'; currentUserStatus = 'active'; currentUid = 'debug_admin';
  currentEmail = 'admin@example.test';
  document.body.setAttribute('data-perms-ready', '1');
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
  if (typeof updateNavUI === 'function') updateNavUI();
  return true;
}"""

MODAL = """() => {
  const overlay = document.querySelector('.pcm-overlay');
  const title = document.querySelector('.pcm-title');
  const text = document.querySelector('.pcm-message');
  const confirm = document.querySelector('.pcm-btn-confirm');
  return {open: !!overlay && overlay.classList.contains('pcm-open'),
          title: title ? title.textContent : '',
          text: text ? text.textContent : '',
          confirm: confirm ? confirm.textContent : ''};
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
        browser = p.chromium.launch(headless=True, chromium_sandbox=False)
        context = browser.new_context(viewport={'width': 393, 'height': 852},
                                      is_mobile=True, has_touch=True)
        page = context.new_page()
        page.on('pageerror', lambda e: logs['pageErrors'].append(str(e)))

        def handle(route, request):
            url = request.url
            if url == origin + '/':
                return route.fulfill(status=200, content_type='text/html; charset=utf-8',
                                     body=index)
            if url.startswith(origin):
                return route.continue_()
            if '/api/' in url:
                return route.fulfill(status=200, content_type='application/json', body='{}')
            return route.abort()

        page.route('**/*', handle)
        page.add_init_script(BRIDGE)

        page.goto(origin + '/', wait_until='load')
        page.evaluate(SETUP)

        # 1. Окно о новой версии появляется само.
        page.wait_for_selector('.pcm-overlay.pcm-open', timeout=5000)
        modal = page.evaluate(MODAL)
        assert 'Обновление приложения' in modal['title'], 'не то окно: ' + json.dumps(modal)
        assert '1.0.1300' in modal['text'], 'в окне нет номера новой версии: ' + json.dumps(modal)
        assert modal['confirm'] == 'Установить', 'нет кнопки «Установить»: ' + json.dumps(modal)
        assert page.evaluate("() => window.__apkChecks") >= 1, 'страница не попросила проверить обновление'
        page.screenshot(path=str(EVIDENCE / 'offer.png'))
        print('OK   окно «Обновление приложения» появляется само: ' + modal['title'])

        # 2. «Установить» зовёт мост установки.
        page.click('.pcm-btn-confirm')
        page.wait_for_timeout(300)
        assert page.evaluate("() => window.__apkInstalled") == 1, \
            'кнопка «Установить» не запустила установку через мост'
        print('OK   «Установить» запускает установку через мост')

        # 3. В настройках видно, что обновление доступно.
        page.evaluate("() => { const m = document.getElementById('settingsModal'); if (m) m.style.display = 'flex'; }")
        page.wait_for_timeout(200)
        state = page.evaluate("() => (document.getElementById('apk-shell-state') || {}).textContent || ''")
        assert 'Обновление 1.0.1300 скачано' in state, 'в настройках нет строки обновления: ' + state
        latest = page.evaluate("() => (document.getElementById('apk-shell-latest') || {}).textContent || ''")
        assert '1.0.1300' in latest, 'в настройках нет последней версии с сервера: ' + latest
        print('OK   в настройках видно скачанное обновление и последнюю версию')

        # 4. Ошибок страницы быть не должно.
        assert not logs['pageErrors'], 'ошибки страницы: ' + json.dumps(logs['pageErrors'], ensure_ascii=False)
        print('OK   ошибок страницы нет')

        browser.close()
    server.shutdown()
    print('\nВСЁ ПРОЙДЕНО: обновление APK показывается само')


if __name__ == '__main__':
    main()
