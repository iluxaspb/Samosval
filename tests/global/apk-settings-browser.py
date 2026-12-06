#!/usr/bin/env python3
"""Раздел «Приложение» в настройках APK: проверка, установка, последняя версия.

Замечание владельца 06.12.2026: раздел был полностью нерабочим — обновление
не показывалось, нажатия ничего не делали. Теперь он обязан честно показывать:

  1. что установлено и что последнее на сервере;
  2. «Обновлений нет», когда ставить нечего, и кнопка установки выключена;
  3. ошибку проверки словами, а не молчание;
  4. «Проверить обновление» реально зовёт мост и показывает ход проверки;
  5. когда файл скачан — «Установить обновление» работает и зовёт мост;
  6. просьбу разрешить установку из этого источника, если система не разрешает;
  7. нажатие на уведомление о новой версии открывает раздел «Приложение».

Проверяем на собранной странице в Chromium 393×852 с поддельным мостом
SamosvalShell (как в APK).

Запуск: python3 tests/global/apk-settings-browser.py
"""
import http.server
import json
import re
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SHOTS = Path('/tmp/opencode/shots')
EVIDENCE = SHOTS / 'apk-settings'
EVIDENCE.mkdir(parents=True, exist_ok=True)

# Поддельная оболочка: состояние задаётся из теста через window.__mock.
BRIDGE = """(() => {
  window.SAMOSVAL_SHELL = 'apk';
  window.__mock = {
    installed: {code: 1257, version: '1.0.1257'},
    latest: {code: 1257, version: '1.0.1257'},
    ready: null,
    state: 'none',
    message: 'Установлена последняя версия',
    canInstall: true
  };
  window.__calls = {check: 0, install: 0};
  window.__installReply = null;
  window.SamosvalShell = {
    info: () => JSON.stringify({
      shell: true, appVersion: window.__mock.installed.version,
      appCode: window.__mock.installed.code,
      bundleVersion: '1.17.92', bundleBuild: '0000000000000000',
      notifications: true, android: '14', play: false,
      apk: {
        installed: window.__mock.installed,
        latest: window.__mock.latest,
        ready: window.__mock.ready,
        state: window.__mock.state,
        message: window.__mock.message,
        canInstall: window.__mock.canInstall
      },
      apkUpdate: window.__mock.ready || undefined
    }),
    appUpdateStatus: () => JSON.stringify(window.__mock),
    // Проверка идёт как в жизни: сначала «проверяю», через мгновение итог.
    // window.__checkPlan: 'none' (обновлений нет) или 'ready' (файл скачан).
    checkAppUpdate: () => {
      window.__calls.check += 1;
      window.__mock.state = 'checking';
      window.__mock.message = 'Проверяю обновление…';
      setTimeout(() => {
        if ((window.__checkPlan || 'none') === 'ready') {
          window.__mock.state = 'ready';
          window.__mock.message = 'Обновление 1.0.1258 скачано';
          window.__mock.latest = {code: 1258, version: '1.0.1258'};
          window.__mock.ready = {code: 1258, version: '1.0.1258'};
        } else {
          window.__mock.state = 'none';
          window.__mock.message = 'Установлена последняя версия';
        }
      }, 300);
      return JSON.stringify(window.__mock);
    },
    installAppUpdate: () => {
      window.__calls.install += 1;
      return JSON.stringify(window.__installReply || window.__mock);
    },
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


def text(page, element_id):
    return page.evaluate(
        "(id) => { const el = document.getElementById(id); return el ? el.textContent : ''; }",
        element_id)


def open_settings(page):
    # Настоящий путь владельца: шестерёнка → плитка «Приложение». Хаб
    # настроек переносит блок в свою панель, поэтому style.display мало.
    page.evaluate("() => { if (typeof openSettingsModal === 'function') openSettingsModal(); }")
    page.wait_for_timeout(300)
    page.click('[data-category="pwa"]')
    page.wait_for_timeout(300)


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
                return route.fulfill(status=200, content_type='text/html; charset=utf-8', body=index)
            if url.startswith(origin):
                return route.continue_()
            if '/api/' in url:
                return route.fulfill(status=200, content_type='application/json', body='{}')
            return route.abort()

        page.route('**/*', handle)
        page.add_init_script(BRIDGE)
        page.goto(origin + '/', wait_until='load')
        page.evaluate(SETUP)
        open_settings(page)

        # 1. Ничего ставить не нужно: видно установленное и последнее, кнопка
        #    установки выключена. Проверка при запуске сама заканчивается
        #    («проверяю» → «обновлений нет»), а не висит вечно.
        page.wait_for_function(
            "() => (document.getElementById('apk-shell-state')||{}).textContent.includes('Обновлений нет')",
            timeout=15000)
        installed = text(page, 'apk-shell-version')
        assert '1.0.1257' in installed, 'нет установленной версии: ' + installed
        assert '1.17.92' in installed, 'нет версии сайта: ' + installed
        assert 'Установлено приложение' in installed, 'нет понятной подписи версии: ' + installed
        latest = text(page, 'apk-shell-latest')
        assert '1.0.1257' in latest, 'нет последней версии с сервера: ' + latest
        state = text(page, 'apk-shell-state')
        assert 'Обновлений нет' in state, 'нет строки «обновлений нет»: ' + state
        assert page.is_disabled('#apk-app-update'), 'кнопка установки активна, хотя ставить нечего'
        # Строки версий обязаны быть ВИДИМЫ: владелец сверяет номер глазами.
        for element_id in ('apk-shell-version', 'apk-shell-latest'):
            visible = page.evaluate(
                "(id) => { const el = document.getElementById(id); if (!el) return false;"
                " const cs = getComputedStyle(el); const r = el.getBoundingClientRect();"
                " return cs.display !== 'none' && cs.visibility !== 'hidden' && r.height > 0; }",
                element_id)
            assert visible, 'строка ' + element_id + ' скрыта от владельца'
        page.screenshot(path=str(EVIDENCE / 'no-update.png'))
        print('OK   показаны установленная и последняя версии, установка выключена')

        # 2. Ошибка проверки видна словами, а не молчанием.
        page.evaluate("""() => {
          window.__mock.state = 'error';
          window.__mock.message = 'no protocol: /apk/samosval-test-1258.apk';
          window.__mock.latest = {code: 1258, version: '1.0.1258'};
          window.__mock.ready = null;
        }""")
        page.evaluate("() => window.TestPWA.render()")
        state = text(page, 'apk-shell-state')
        assert 'Не удалось проверить' in state, 'ошибка проверки не показана: ' + state
        assert 'no protocol' in state, 'в строке нет причины ошибки: ' + state
        assert page.is_disabled('#apk-app-update'), 'кнопка установки активна при ошибке'
        page.screenshot(path=str(EVIDENCE / 'error.png'))
        print('OK   ошибка проверки показана словами: ' + state[:60])

        # 3. «Проверить обновление» зовёт мост, показывает ход проверки и
        #    заканчивается результатом: файл скачан, установка доступна.
        page.evaluate("() => { window.__checkPlan = 'ready'; }")
        before = page.evaluate("() => window.__calls.check")
        page.click('#apk-check')
        page.wait_for_timeout(100)
        after = page.evaluate("() => window.__calls.check")
        assert after == before + 1, 'кнопка проверки не позвала мост'
        assert page.is_disabled('#apk-check'), 'кнопка проверки не заблокирована на время проверки'
        page.wait_for_function(
            "() => (document.getElementById('apk-shell-state')||{}).textContent.includes('скачано')",
            timeout=15000)
        # Когда файл скачан, окно о новой версии появляется само — это и есть
        # «уведомление внутри приложения». Закрываем его как владелец: «Позже».
        page.wait_for_selector('.pcm-overlay.pcm-open', timeout=5000)
        modal_text = page.evaluate("() => (document.querySelector('.pcm-message')||{}).textContent || ''")
        assert '1.0.1258' in modal_text, 'в окне нет номера новой версии: ' + modal_text
        page.click('.pcm-btn-cancel')
        page.wait_for_timeout(300)
        print('OK   «Проверить обновление» зовёт мост, показывает ход и окно о новой версии')

        # 4. Файл скачан — установка доступна и работает.
        state = text(page, 'apk-shell-state')
        assert 'Обновление 1.0.1258 скачано' in state, 'нет строки о скачанном обновлении: ' + state
        assert page.is_enabled('#apk-app-update'), 'кнопка установки выключена, хотя файл скачан'
        page.click('#apk-app-update')
        page.wait_for_timeout(200)
        assert page.evaluate("() => window.__calls.install") == 1, \
            'кнопка установки не позвала мост'
        page.screenshot(path=str(EVIDENCE / 'ready.png'))
        print('OK   скачанное обновление видно, «Установить обновление» зовёт мост')

        # 5. Система не разрешает установку — просьба разрешить видна.
        page.evaluate("""() => {
          window.__mock.state = 'permission';
          window.__mock.canInstall = false;
          window.__mock.message =
            'Разрешите установку приложений для «Самосвал Тест» и нажмите «Установить обновление» ещё раз';
        }""")
        page.click('#apk-app-update')
        page.wait_for_timeout(200)
        state = text(page, 'apk-shell-state')
        assert 'Разрешите установку приложений' in state, 'нет просьбы разрешить установку: ' + state
        print('OK   просьба разрешить установку из этого источника показана')

        # 6. Нажатие на уведомление «Доступна новая версия» открывает именно
        #    раздел «Приложение» с состоянием проверки.
        page.evaluate("() => { if (typeof closeSettingsModal === 'function') closeSettingsModal(); }")
        page.wait_for_timeout(200)
        page.evaluate("() => window.openAppUpdate()")
        page.wait_for_timeout(800)
        opened = page.evaluate("""() => ({
          category: (document.getElementById('settingsCategoryModal')||{}).className || '',
          heading: (document.getElementById('settingsCategoryHeading')||{}).textContent || '',
          state: (document.getElementById('apk-shell-state')||{}).textContent || ''
        })""")
        assert 'open' in opened['category'], 'раздел настроек не открылся: ' + json.dumps(opened, ensure_ascii=False)
        assert 'Приложение' in opened['heading'], 'открылся не раздел «Приложение»: ' + json.dumps(opened, ensure_ascii=False)
        assert opened['state'].strip(), 'в разделе нет состояния обновления'
        page.screenshot(path=str(EVIDENCE / 'from-notification.png'))
        print('OK   нажатие на уведомление открывает раздел «Приложение»')

        # 7. Ошибок страницы быть не должно.
        assert not logs['pageErrors'], 'ошибки страницы: ' + json.dumps(logs['pageErrors'], ensure_ascii=False)
        print('OK   ошибок страницы нет')

        browser.close()
    server.shutdown()
    print('\nВСЁ ПРОЙДЕНО: раздел «Приложение» работает и говорит правду')


if __name__ == '__main__':
    main()
