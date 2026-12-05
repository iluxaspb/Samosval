#!/usr/bin/env python3
"""Админка жалоб: переключатель «Жалобы 2.0 / 1.0» (решение владельца 05.12.2026).

Проверяем собранную страницу канала в настоящем Chromium 393×852:

  1. Настройки спрятаны за значком-шестерёнкой в верхнем углу блока: до
     нажатия окна нет, после нажатия открывается отдельное модальное окно,
     в нём видны режим, число задач, автозапуск и галочка разбора.
  2. Режим приходит с сервера: 2.0 активен, рядом число задач и порог автозапуска.
  3. Переключение на 1.0 уходит одним запросом {"mode":"1.0"}, настройки 2.0
     прячутся, активной становится кнопка 1.0.
  4. Смена числа задач уходит запросом {"agentCap": N}.
  5. Галочка «Автоматический разбор выключен» уходит запросом {"autoAnalysis":false}.
  6. Постоянная настройка «выпускать тестовую версию сразу» (жалоба №75):
     включение уходит запросом {"autoRelease":true}, а кнопка запуска сразу
     говорит «Запустить и выпустить».
  7. На 320 px нет горизонтальной прокрутки, ошибок страницы и неудачных
     запросов нет.

Сеть подменена: настоящий сервер и база не нужны. Откат на 1.0 — настройка
сервера, поэтому проверяется именно запрос, а не выпуск новой версии.
"""
import http.server
import json
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SHOTS = Path('/tmp/opencode/shots')
EVIDENCE = SHOTS / 'bug-mode'
EVIDENCE.mkdir(parents=True, exist_ok=True)

LIST = {
    'format': 'samosval-bugs', 'version': 1, 'source': 'ubuntu',
    'worker': {'alive': True, 'lastRunAt': 1796159000000, 'note': None},
    'counts': {'new': 0, 'checking': 0, 'checked': 0, 'analysis': 0, 'working': 0,
               'ready': 0, 'released': 0, 'archived': 0},
    'categories': {'bug': 0, 'suggestion': 0, 'critical': 0, 'none': 0},
    'reports': [],
    'stats': {'total': 0, 'confirmed': 0, 'working': 0, 'waiting': 0, 'released': 0,
              'archived': 0, 'authors': [], 'fixers': []},
}

RUN = {'ready': 3, 'paused': False, 'active': None, 'last': None}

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
  if (typeof updateNavUI === 'function') updateNavUI();
  return true;
}"""

OPEN = """() => {
  document.getElementById('authOverlay').style.display = 'none';
  document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
  document.getElementById('tab-admin').classList.add('active');
  switchAdminTab('bugs', document.querySelector('[onclick*="bugs"]'));
}"""

OVERFLOW = """() => {
  const doc = document.scrollingElement;
  if (doc.scrollWidth <= doc.clientWidth + 1) return null;
  return {scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth};
}"""


def main():
    state = {
        'service': {'paused': False, 'pausedAt': None, 'pausedBy': None, 'note': None,
                    'mode': '2.0', 'agentCap': 3, 'autoStart': 5, 'autoAnalysis': True,
                    'autoRelease': False},
        'posts': [],
    }
    logs = {'pageErrors': [], 'failed': [], 'badStatus': []}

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

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, chromium_sandbox=False)
        context = browser.new_context(viewport={'width': 393, 'height': 852},
                                      is_mobile=True, has_touch=True)
        page = context.new_page()
        page.on('pageerror', lambda e: logs['pageErrors'].append(str(e)))
        page.on('requestfailed', lambda r: logs['failed'].append(
            {'url': r.url, 'reason': r.failure if isinstance(r.failure, str)
             else (r.failure or {}).get('errorText')}))
        page.on('response', lambda r: logs['badStatus'].append(
            {'url': r.url, 'status': r.status}) if r.status >= 400 else None)

        def handle(route, request):
            if request.url.startswith(origin):
                return route.continue_()
            if '/api/v1/bugs/service/mode' in request.url and request.method == 'POST':
                try:
                    body = json.loads(request.post_data or '{}')
                except ValueError:
                    body = {}
                state['posts'].append(body)
                if 'mode' in body:
                    state['service']['mode'] = body['mode']
                if 'agentCap' in body:
                    state['service']['agentCap'] = body['agentCap']
                if 'autoStart' in body:
                    state['service']['autoStart'] = body['autoStart']
                if 'autoAnalysis' in body:
                    state['service']['autoAnalysis'] = body['autoAnalysis']
                if 'autoRelease' in body:
                    state['service']['autoRelease'] = body['autoRelease']
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps(state['service']))
            if '/api/v1/bugs/service' in request.url and request.method == 'POST':
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps(state['service']))
            if '/api/v1/bugs/service' in request.url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps(state['service']))
            if '/api/v1/bugs/run' in request.url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps(RUN))
            if '/api/v1/bugs/quarantine' in request.url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'counts': {'quarantined': 0}, 'items': []}))
            if '/api/v1/bugs/plan' in request.url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'counts': {}, 'items': []}))
            if '/api/v1/bugs/batches' in request.url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'format': 'samosval-bug-batches', 'version': 1,
                                                      'pending': [], 'batches': []}))
            if '/api/v1/bugs' in request.url and request.method == 'GET':
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps(LIST))
            return route.abort()

        page.route('**/*', handle)

        def reload():
            page.goto(origin + '/', wait_until='load')
            page.evaluate(SETUP)
            page.evaluate(OPEN)
            page.wait_for_selector('[data-bug-settings-open]', timeout=8000)
            page.wait_for_timeout(250)

        # 1. Настройки за шестерёнкой: до нажатия окна нет, после — отдельное
        #    модальное окно с настройками (жалоба №66).
        reload()
        assert page.locator('#bugSettingsDialog').count() == 0, 'окно настроек есть без нажатия'
        assert page.locator('[data-bug-mode]').count() == 0, 'режим виден без нажатия шестерёнки'
        # Шестерёнка стоит в шапке блока (верхний угол), а не в ряду кнопок.
        gear_in_head = page.evaluate("""() => {
            const gear = document.querySelector('[data-bug-settings-open]');
            const head = gear && gear.closest('.bug-pack__head');
            const actions = gear && gear.closest('.bug-pack__actions');
            return { inHead: Boolean(head), inActions: Boolean(actions) };
        }""")
        assert gear_in_head['inHead'] and not gear_in_head['inActions'], \
            'шестерёнка не в верхнем углу блока: ' + json.dumps(gear_in_head, ensure_ascii=False)
        page.click('[data-bug-settings-open]')
        page.wait_for_selector('#bugSettingsDialog[open]', timeout=8000)
        page.wait_for_selector('[data-bug-mode]', state='visible', timeout=8000)
        # Жалоба №70: окно открывается по центру экрана, а не в левом верхнем углу.
        box = page.locator('#bugSettingsDialog').bounding_box()
        vw = page.viewport_size['width']
        vh = page.viewport_size['height']
        assert box, 'окно настроек без размеров'
        assert abs(box['x'] + box['width'] / 2 - vw / 2) <= 20, \
            'окно не по центру по горизонтали: ' + json.dumps(box, ensure_ascii=False)
        assert abs(box['y'] + box['height'] / 2 - vh / 2) <= 20, \
            'окно не по центру по вертикали: ' + json.dumps(box, ensure_ascii=False)
        print('OK   №70: окно настроек по центру экрана (%.0f×%.0f)' % (box['width'], box['height']))
        assert page.locator('#bugSettingsDialog .bug-settings-body').is_visible(), \
            'шестерёнка не открыла окно настроек'
        assert page.locator('[data-bug-autoanalysis-set]').is_visible(), 'галочки разбора нет в настройках'
        page.locator('#bugSettingsDialog').screenshot(path=str(EVIDENCE / 'settings-open.png'))
        print('OK   шестерёнка в верхнем углу: настройки открываются отдельным окном')

        # 2. Режим с сервера: 2.0 активен, рядом число задач и автозапуск.
        assert page.locator('[data-bug-mode]').get_attribute('data-bug-mode') == '2.0', \
            'режим 2.0 не пришёл с сервера'
        active = page.locator('.bug-pack__mode-btn.is-active')
        assert active.get_attribute('data-bug-mode-set') == '2.0', 'активна не кнопка 2.0'
        assert page.locator('[data-bug-cap-set]').input_value() == '3', 'кап не из ответа сервера'
        assert page.locator('[data-bug-autostart-set]').input_value() == '5', 'автозапуск не из ответа'
        page.locator('#bugSettingsDialog').screenshot(path=str(EVIDENCE / 'mode-v2.png'))
        print('OK   режим 2.0: активна кнопка 2.0, задач 3, автозапуск 5')

        # 3. Переключение на 1.0: один запрос, настройки прячутся.
        before = len(state['posts'])
        page.click('[data-bug-mode-set="1.0"]')
        page.wait_for_function("() => document.querySelector('[data-bug-mode]')"
                               "&& document.querySelector('[data-bug-mode]').dataset.bugMode === '1.0'",
                               timeout=8000)
        assert state['posts'][before:] == [{'mode': '1.0'}], \
            'переключение отправило не то тело: ' + json.dumps(state['posts'][before:], ensure_ascii=False)
        assert page.locator('[data-bug-cap-set]').count() == 0, 'в режиме 1.0 настройки 2.0 не нужны'
        assert page.locator('[data-bug-autostart-set]').count() == 0, 'в 1.0 нет автозапуска'
        active = page.locator('.bug-pack__mode-btn.is-active')
        assert active.get_attribute('data-bug-mode-set') == '1.0', 'активна не кнопка 1.0'
        page.locator('#bugSettingsDialog').screenshot(path=str(EVIDENCE / 'mode-v1.png'))
        print('OK   откат на 1.0: тело {"mode":"1.0"}, настройки 2.0 спрятаны')

        # 4. Возврат на 2.0 и смена числа задач: один запрос {"agentCap": 4}.
        page.click('[data-bug-mode-set="2.0"]')
        page.wait_for_selector('[data-bug-cap-set]', timeout=8000)
        before = len(state['posts'])
        page.select_option('[data-bug-cap-set]', '4')
        page.wait_for_function("() => { const s = document.querySelector('[data-bug-cap-set]');"
                               "return s && s.value === '4'; }", timeout=8000)
        page.wait_for_timeout(300)
        assert state['posts'][before:] == [{'agentCap': 4}], \
            'смена капа отправила не то тело: ' + json.dumps(state['posts'][before:], ensure_ascii=False)
        print('OK   смена задач: тело {"agentCap": 4}')

        # 5. Галочка разбора: включён → выключен, один запрос.
        before = len(state['posts'])
        page.click('[data-bug-autoanalysis-set]')
        page.wait_for_function("() => { const c = document.querySelector('[data-bug-autoanalysis-set]');"
                               "return c && c.checked === true; }", timeout=8000)
        page.wait_for_timeout(300)
        assert state['posts'][before:] == [{'autoAnalysis': False}], \
            'галочка разбора отправила не то тело: ' + json.dumps(state['posts'][before:], ensure_ascii=False)
        print('OK   разбор: тело {"autoAnalysis":false}')

        # 5b. Постоянная настройка выпуска (жалоба №75): включение — один
        #     запрос, и подпись кнопки запуска сразу говорит о выпуске.
        assert page.locator('[data-bug-autorelease-set]').is_visible(), 'настройки выпуска нет'
        assert page.locator('[data-bug-autorelease-set]').is_checked() is False, 'выпуск включён по умолчанию'
        before = len(state['posts'])
        page.click('[data-bug-autorelease-set]')
        page.wait_for_function("() => { const c = document.querySelector('[data-bug-autorelease-set]');"
                               "return c && c.checked === true; }", timeout=8000)
        page.wait_for_timeout(300)
        assert state['posts'][before:] == [{'autoRelease': True}], \
            'настройка выпуска отправила не то тело: ' + json.dumps(state['posts'][before:], ensure_ascii=False)
        print('OK   выпуск: тело {"autoRelease":true}')

        # 6. Мобильная ширина 320 px: нет горизонтальной прокрутки.
        #    Сначала закрываем окно настроек — проверяем саму страницу.
        page.click('#bugSettingsDialog .release-heading button')
        page.wait_for_selector('#bugSettingsDialog', state='detached', timeout=8000)
        # Включённая настройка видна на самой кнопке запуска (жалоба №75).
        run_text = page.locator('.bug-pack__run').inner_text()
        assert 'Запустить и выпустить' in run_text, 'кнопка не говорит о выпуске: ' + run_text
        page.locator('[data-bug-pack]').first.screenshot(path=str(EVIDENCE / 'run-release-393.png'))
        print('OK   кнопка запуска: «' + ' '.join(run_text.split()) + '»')
        page.set_viewport_size({'width': 320, 'height': 852})
        page.wait_for_timeout(200)
        page.locator('[data-bug-pack]').first.screenshot(path=str(EVIDENCE / 'run-release-320.png'))
        page.wait_for_timeout(200)
        overflow = page.evaluate(OVERFLOW)
        assert overflow is None, 'layout-long-content-safety: горизонтальная прокрутка ' + json.dumps(overflow)
        print('OK   layout-long-content-safety: на 320 px прокрутки нет')

        # 7. Ошибок страницы и неудачных запросов нет. Запросы к живому
        #    чат-API идут мимо перехвата (другой домен) и в этот тест не входят.
        real_failed = [r for r in logs['failed']
                       if r['url'].startswith(origin) or '/api/v1/bugs' in r['url']]
        assert not logs['pageErrors'], 'ошибки страницы: ' + json.dumps(logs['pageErrors'], ensure_ascii=False)
        assert not real_failed, 'неудачные запросы: ' + json.dumps(real_failed, ensure_ascii=False)
        assert not logs['badStatus'], 'ответы с ошибкой: ' + json.dumps(logs['badStatus'], ensure_ascii=False)
        print('OK   runtime: ошибок страницы и неудачных запросов нет')

        (EVIDENCE / 'state.json').write_text(json.dumps(
            {'service': state['service'], 'posts': state['posts']}, ensure_ascii=False, indent=2),
            encoding='utf8')
        context.close()
        browser.close()

    server.shutdown()
    print('ИТОГ: OK — настройки за шестерёнкой и разбор проверены в браузере 393×852')


if __name__ == '__main__':
    main()
