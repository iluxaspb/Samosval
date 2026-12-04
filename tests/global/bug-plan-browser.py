#!/usr/bin/env python3
"""Браузерная проверка «Плана на будущее» (договор, раздел 9).

Проверяем собранную страницу канала (index-working-test.html) в Chromium
393×852: в окне 🐞 есть галочка «Это не жалоба, а план на будущее», при её
включении окно становится планом (заголовок и подсказка поля), отправка уходит
видом `kind='plan'` без журнала и запросов, а в админке кнопка «План на
будущее · N» открывает одну растущую карточку: пункты с номерами, подпись
«экран · просили · сколько сообщений», «Приступить» у свободного пункта,
«в работе · №14» у идущего и свёрнутый хвост «Сделано и убрано». Нажатие
«Приступить» отправляет операцию `plan.start` с номером пункта.

Сеть подменена: настоящий сервер не нужен, все запросы к /api/v1/bugs
перехватываются. Снимки — /tmp/opencode/shots/.
"""
import http.server
import json
import re
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SHOTS = Path('/tmp/opencode/shots')

# Версия берётся из оболочки, а не пишется в тесте: иначе каждый выпуск
# падал бы с «ожидали 1.17.34» там, где всё в порядке.
SHELL = (ROOT / 'working-test' / 'source' / 'shell.html').read_text(encoding='utf8')
RELEASE_VERSION = re.search(r'name="working-test-version"\s+content="([^"]+)"', SHELL).group(1)

SETUP = """() => {
  hasPermission = () => true; hasTabAccess = () => true; permissionsLoaded = true;
  currentUserRole = 'admin'; currentUserStatus = 'active'; currentUid = 'debug_admin';
  currentEmail = 'admin@example.test';
  document.body.setAttribute('data-perms-ready', '1');
  document.body.setAttribute('data-release-admin', '1');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  // Страница приложения: без этого контейнер скрыт режимом просмотра сводки.
  document.body.classList.remove('summary-viewer-on');
  const container = document.querySelector('.container');
  if (container) container.style.display = 'block';
  document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
  const line = document.getElementById('tab-line');
  if (line) line.classList.add('active');
  // Сеанс: без него сообщение уходит в очередь как «нужен вход».
  wtSessionUser = null;
  wtSession = {profile: {uid: 'debug_admin', email: 'admin@example.test', nickname: 'Админ', role: 'admin',
                         status: 'active', revision: 1, bugReport: true},
               accessToken: 'qa-token', refreshToken: '', expiresAt: Date.now() + 3600000};
  if (typeof updateNavUI === 'function') updateNavUI();
  return true;
}"""

PLAN_ONE = 'plan_' + '1' * 32
PLAN_TWO = 'plan_' + '2' * 32
PLAN_THREE = 'plan_' + '3' * 32
PLAN_FOUR = 'plan_' + '4' * 32

# План — один растущий список: два живых пункта (свободный и уже в работе),
# сделанный и убранный. Источники только пополняются, поэтому у первого
# пункта три сообщения от двух человек.
PLAN = {
    'format': 'samosval-bugs-plan', 'version': 1,
    'counts': {'planned': 1, 'working': 1, 'done': 1, 'dropped': 1},
    'items': [
        {'item_id': PLAN_ONE, 'number': 1, 'title': 'Липкая шапка в табеле',
         'detail': 'Шапка должна оставаться на месте при прокрутке таблицы',
         'screen': 'tabel', 'status': 'planned', 'task_report_id': None,
         'task_number': None, 'task_status': None,
         'sources': [
             {'report_id': 'bug_' + 'a' * 32, 'number': 3, 'uid': 'debug_master',
              'author_name': 'Илья', 'text': 'Хочу липкую шапку в табеле',
              'at': 1796159000000},
             {'report_id': 'bug_' + 'b' * 32, 'number': 4, 'uid': 'debug_master2',
              'author_name': 'Пётр', 'text': 'Шапка уезжает при прокрутке',
              'at': 1796159100000},
             {'report_id': 'bug_' + 'c' * 32, 'number': 5, 'uid': 'debug_master',
              'author_name': 'Илья', 'text': 'И чтобы не сворачивалась',
              'at': 1796159200000},
         ],
         'created_at': 1796159000000, 'updated_at': 1796159200000},
        {'item_id': PLAN_TWO, 'number': 2, 'title': 'Печать листка сразу после закрытия смены',
         'detail': '', 'screen': 'line', 'status': 'working',
         'task_report_id': 'bug_' + 'f' * 32, 'task_number': 14, 'task_status': 'working',
         'sources': [{'report_id': 'bug_' + 'd' * 32, 'number': 6, 'uid': 'debug_master',
                      'author_name': 'Илья', 'text': 'Печатать листок сразу после смены',
                      'at': 1796159300000}],
         'created_at': 1796159300000, 'updated_at': 1796159400000},
        {'item_id': PLAN_THREE, 'number': 3, 'title': 'Своя иконка на iPhone',
         'detail': '', 'screen': 'line', 'status': 'done', 'task_report_id': None,
         'task_number': 9, 'task_status': 'released', 'sources': [],
         'created_at': 1796158000000, 'updated_at': 1796158500000},
        {'item_id': PLAN_FOUR, 'number': 4, 'title': 'Тёмная тема в архиве',
         'detail': '', 'screen': 'archive', 'status': 'dropped', 'task_report_id': None,
         'task_number': None, 'task_status': None, 'sources': [],
         'created_at': 1796157000000, 'updated_at': 1796157500000},
    ]
}

LIST = {
    'format': 'samosval-bugs', 'version': 1, 'source': 'ubuntu',
    'worker': {'alive': True, 'lastRunAt': 1796159000000, 'note': None},
    'counts': {'new': 0, 'mulling': 0, 'checking': 0, 'checked': 0, 'analysis': 0,
               'working': 0, 'ready': 0, 'released': 0, 'archive': 0},
    'categories': {'bug': 0, 'suggestion': 0, 'critical': 0, 'none': 0},
    'reports': [],
    'stats': {'total': 0, 'confirmed': 0, 'working': 0, 'waiting': 0, 'released': 0,
              'archived': 0, 'authors': [], 'fixers': []},
}


def main():
    # Раздаём собранную страницу и её файлы из корня репозитория: модули лежат
    # в working-test/build/<сборка>/ и грузятся отдельными запросами.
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
    sent = []
    operations = []
    plan_gets = []
    gets = []

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, chromium_sandbox=False)
        context = browser.new_context(viewport={'width': 393, 'height': 852}, is_mobile=True, has_touch=True)
        page = context.new_page()
        errors = []
        # Ошибки загрузки модулей собираем так же, как соседние прогоны:
        # pageerror, оборванный запрос и ответ с кодом >= 400.
        failed = []
        bad_status = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.on('requestfailed', lambda r: failed.append(
            {'url': r.url, 'reason': r.failure if isinstance(r.failure, str)
             else (r.failure or {}).get('errorText')}))
        page.on('response', lambda r: bad_status.append(
            {'url': r.url, 'status': r.status}) if r.status >= 400 else None)

        def handle(route, request):
            if request.url.startswith(origin):
                return route.continue_()
            # Операции — первыми: plan.start приходит сюда же, что и действия
            # над жалобами.
            if '/api/v1/bugs/operations' in request.url:
                body = json.loads(request.post_data or '{}')
                operations.append(body)
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'outcome': 'confirmed',
                                                      'operationId': body.get('id'),
                                                      'result': {'itemId': body.get('itemId'),
                                                                 'status': 'working'}}))
            # План — своим маршрутом, раньше общего списка жалоб: адрес
            # /api/v1/bugs/plan тоже содержит /api/v1/bugs.
            if '/api/v1/bugs/plan' in request.url and request.method == 'GET':
                plan_gets.append(request.url)
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps(PLAN))
            if '/api/v1/bugs/batches' in request.url and request.method == 'GET':
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'batches': [], 'pending': []}))
            if '/api/v1/bugs/quarantine' in request.url and request.method == 'GET':
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'counts': {'quarantined': 0}, 'items': []}))
            if '/api/v1/bugs/service' in request.url and request.method == 'GET':
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'paused': False, 'pausedAt': None,
                                                      'pausedBy': None, 'note': None}))
            if '/api/v1/bugs' in request.url:
                if request.method == 'GET':
                    gets.append(request.url)
                    return route.fulfill(status=200, content_type='application/json',
                                         body=json.dumps(LIST))
                body = json.loads(request.post_data or '{}')
                sent.append(body)
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'reportId': body.get('reportId'),
                                                      'number': 7, 'status': 'new',
                                                      'duplicate': False}))
            return route.abort()

        page.route('**/*', handle)
        page.goto(origin + '/', wait_until='load')
        page.evaluate(SETUP)
        page.wait_for_function("() => !document.getElementById('bugReportButton').hidden")

        # 1. Окно 🐞: галочка плана на месте, при включении окно становится
        # планом, при снятии — снова жалобой.
        page.click('#bugReportButton')
        page.wait_for_selector('.bug-report-form')
        plan_box = page.locator('[data-bug-plan]')
        assert plan_box.is_visible(), 'в окне 🐞 нет галочки плана'
        label = page.locator('label.bug-report-tech', has=plan_box).inner_text()
        assert 'Это не жалоба, а план на будущее' in label, label
        title = page.locator('[data-bug-title]')
        message = page.locator('[data-bug-message]')
        assert title.inner_text().strip() == '🐞 Сообщить об ошибке', title.inner_text()
        assert message.get_attribute('placeholder') == 'Что вы делали и что пошло не так', \
            message.get_attribute('placeholder')
        plan_box.check()
        assert title.inner_text().strip() == '💡 План на будущее', title.inner_text()
        assert message.get_attribute('placeholder') == 'Что хочу сделать и зачем', \
            message.get_attribute('placeholder')
        page.screenshot(path=str(SHOTS / 'bug-plan-dialog.png'))
        plan_box.uncheck()
        assert title.inner_text().strip() == '🐞 Сообщить об ошибке', 'без галочки заголовок не вернулся'
        assert message.get_attribute('placeholder') == 'Что вы делали и что пошло не так', \
            'без галочки подсказка поля не вернулась'
        print('OK   галочка плана: «💡 План на будущее» и «Что хочу сделать и зачем», снятие возвращает жалобу')

        # 2. Отправка с галочкой: вид plan, без журнала и запросов в техданных.
        plan_box.check()
        page.fill('[data-bug-message]', 'Хочу липкую шапку в табеле')
        page.click('[data-bug-send]')
        page.wait_for_function("() => document.querySelector('.bug-report-dialog').open === false")
        assert sent, 'план не ушёл'
        body = sent[-1]
        assert body['kind'] == 'plan', body.get('kind')
        assert body['message'] == 'Хочу липкую шапку в табеле', body.get('message')
        assert body['reportId'].startswith('bug_') and len(body['reportId']) == 36, body['reportId']
        tech = body['tech']
        assert tech.get('version') == RELEASE_VERSION, tech.get('version')
        assert tech.get('build') and len(tech['build']) == 16, tech.get('build')
        assert tech.get('channel') == 'working-test', tech.get('channel')
        assert tech.get('console') == [], 'у плана не должно быть журнала: %s' % tech.get('console')
        assert tech.get('net') == [], 'у плана не должно быть запросов: %s' % tech.get('net')
        print('OK   план уходит телом kind=plan, версия %s, без журнала и запросов' % RELEASE_VERSION)

        # 3. Админка: отдельная кнопка «План на будущее · N» и одна карточка.
        page.evaluate("""() => {
          document.getElementById('authOverlay').style.display = 'none';
          document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
          document.getElementById('tab-admin').classList.add('active');
          switchAdminTab('bugs', document.querySelector('[onclick*="bugs"]'));
        }""")
        # «План на будущее» — отдельная карточка в полном списке жалоб.
        page.wait_for_selector('[data-dash-list]')
        page.click('[data-dash-list]')
        page.wait_for_selector('[data-bug-category="plan"]')
        page.wait_for_timeout(300)
        chip = page.locator('[data-bug-category="plan"]')
        assert chip.inner_text().strip() == 'План на будущее · 2', chip.inner_text()
        chip.click()
        page.wait_for_selector('.bug-plan-card')
        page.wait_for_timeout(300)
        card = page.locator('.bug-plan-card').inner_text()
        assert 'ПЛАН НА БУДУЩЕЕ' in card, card[:300]
        assert 'всего 4 · в работе 1 · сделано 1' in card, card[:300]
        assert '1.' in card and '2.' in card, 'пункты не пронумерованы'
        assert 'Липкая шапка в табеле' in card, 'нет первого пункта'
        assert 'экран: Табель' in card, 'нет экрана пункта'
        assert 'просили: Илья, Пётр' in card, 'нет авторов исходных сообщений'
        assert '3 сообщения' in card, 'нет числа влившихся сообщений'
        assert 'Приступить' in card, 'у свободного пункта нет кнопки «Приступить»'
        assert 'в работе · №14' in card, 'у идущего пункта нет номера задачи'
        assert 'Сделано и убрано (2)' in card, 'нет свёрнутого хвоста сделанного и убранного'
        starts = page.evaluate("() => Array.from(document.querySelectorAll('[data-bug-plan-start]'))"
                              ".map(e => e.dataset.bugPlanStart)")
        assert starts == [PLAN_ONE], starts
        page.screenshot(path=str(SHOTS / 'bug-plan-admin.png'), full_page=True)
        print('OK   карточка плана: пункты 1–2, экран/авторы/сообщения, «Приступить» и «в работе · №14», хвост «Сделано и убрано (2)»')

        # 4. Пункт разворачивается: полный текст и все исходные сообщения.
        page.click('[data-bug-plan-toggle="%s"]' % PLAN_ONE)
        page.wait_for_timeout(200)
        expanded = page.locator('.bug-plan-item.is-planned').inner_text()
        assert 'Шапка должна оставаться на месте при прокрутке таблицы' in expanded, 'нет полного текста пункта'
        assert 'Хочу липкую шапку в табеле' in expanded and 'И чтобы не сворачивалась' in expanded, \
            'нет исходных сообщений пункта'
        page.screenshot(path=str(SHOTS / 'bug-plan-item-open.png'),
                        clip={'x': 0, 'y': 0, 'width': 393, 'height': 852})
        print('OK   пункт разворачивается: полный текст и все исходные сообщения на месте')

        # 5. «Приступить» отправляет операцию plan.start с номером пункта.
        page.evaluate("() => { window.appConfirm = async () => true; }")
        page.click('[data-bug-plan-start="%s"]' % PLAN_ONE)
        page.wait_for_timeout(800)
        assert operations, 'операция «Приступить» не ушла'
        operation = operations[-1]
        assert operation.get('type') == 'plan.start', operation
        assert operation.get('itemId') == PLAN_ONE, operation
        assert str(operation.get('id', '')).startswith('bugop_'), operation
        assert any('/api/v1/bugs/plan' in url for url in plan_gets), 'план не перечитан после «Приступить»'
        print('OK   «Приступить» уходит операцией plan.start с itemId, план перечитывается')

        # 6. Экран не едет по горизонтали, ошибок страницы и загрузки модулей нет.
        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth'), 'горизонтальная прокрутка'
        module_failures = [item for item in failed
                           if item['url'].startswith(origin) and
                           ('.js' in item['url'] or '/working-test/build/' in item['url'])]
        module_bad = [item for item in bad_status
                      if item['url'].startswith(origin) and
                      ('.js' in item['url'] or '/working-test/build/' in item['url'])]
        assert not errors, 'ошибки страницы: ' + '; '.join(errors[:3])
        assert not module_failures, 'модули не загрузились: %s' % module_failures[:3]
        assert not module_bad, 'модули ответили ошибкой: %s' % module_bad[:3]
        print('OK   pageerror 0, ошибок загрузки модулей 0')
        browser.close()
    print('ИТОГ: OK — галочка плана, вид plan, карточка плана и «Приступить» проверены в браузере')


if __name__ == '__main__':
    main()
