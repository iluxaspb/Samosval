#!/usr/bin/env python3
"""Поле «Изменить» не теряет фокус и текст при автообновлении (жалоба №69).

Владелец: «окно постоянно обновляется с каким-то промежутком, из-за чего я не
могу ввести текст в поле ввода, так как меня постоянно выбрасывает».

Админка жалоб перерисовывает список раз в 5 секунд. Проверяем в настоящем
Chromium 393×852 собранную страницу канала: открываем «💬 Изменить», печатаем,
переживаем больше двух тиков опроса — текст и фокус обязаны остаться на месте,
а сохранение — уйти операцией bug.comment с этим текстом.

Сеть подменена: настоящий сервер не нужен.
"""
import http.server
import json
import re
import threading
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SHOTS = Path('/tmp/opencode/shots')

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
  document.body.classList.remove('summary-viewer-on');
  const container = document.querySelector('.container');
  if (container) container.style.display = 'block';
  document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
  const line = document.getElementById('tab-line');
  if (line) line.classList.add('active');
  wtSessionUser = null;
  wtSession = {profile: {uid: 'debug_admin', email: 'admin@example.test', nickname: 'Админ', role: 'admin',
                         status: 'active', revision: 1, bugReport: true},
               accessToken: 'qa-token', refreshToken: '', expiresAt: Date.now() + 3600000};
  if (typeof updateNavUI === 'function') updateNavUI();
  return true;
}"""

REPORT = {
    'uid': 'debug_master', 'author_name': 'Иван Петров', 'author_role': 'master',
    'screen': 'line', 'screen_title': 'Линия', 'kind': 'complaint',
    'report_id': 'bug_' + 'a1' * 16, 'number': 69, 'status': 'ready',
    'message': 'При редактировании жалобы поле ввода теряет фокус',
    'expected': '', 'tech': {'version': RELEASE_VERSION, 'build': '3ca9dec4d583a507', 'screen': 'line',
                             'role': 'master', 'console': [], 'net': []},
    'category': 'bug', 'severity': 'medium', 'value_score': 3, 'reward_coins': 0,
    'diagnosis': {'verdict': 'confirmed', 'severity': 'medium', 'value': 3,
                  'cause': 'Список перерисовывается и стирает поле', 'next_step': 'Хранить черновик'},
    'steps': [{'stage': 'версия', 'detail': 'совпадает', 'ok': True}],
    'created_at': 1796159000000, 'updated_at': 1796159100000,
    'notes': [],
    'work_state': 'done', 'work_note': 'исправление готово, ждёт решения владельца',
    'work_stage': 'tests', 'publish': {'state': 'none', 'version': None, 'build': None,
                                       'reason': None, 'at': None},
    'candidate': {'summary': 'Поле помнит текст', 'files': ['bug-report-admin.js'],
                  'tests': ['1/1'], 'checks': ['сборка: ок'], 'version': RELEASE_VERSION,
                  'build': '500672ba25e5b45d'},
    'decision': {'type': 'bug.launch', 'byName': 'Илья Игоревич', 'at': '2026-12-02T01:40:00Z', 'note': ''},
}

LIST = {
    'format': 'samosval-bugs', 'version': 1, 'source': 'ubuntu',
    'worker': {'alive': True, 'lastRunAt': 1796159000000, 'note': None},
    'counts': {'new': 0, 'checking': 0, 'checked': 0, 'analysis': 0, 'working': 0, 'ready': 1,
               'released': 0, 'archived': 0},
    'categories': {'bug': 1, 'suggestion': 0, 'critical': 0, 'none': 0},
    'reports': [REPORT],
    'stats': {'total': 1, 'confirmed': 1, 'working': 0, 'waiting': 1, 'released': 0, 'archived': 0,
              'authors': [], 'fixers': []},
}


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
        operations = []
        list_gets = []

        def handle(route, request):
            if request.url.startswith(origin):
                return route.continue_()
            if '/api/v1/bugs/events' in request.url and request.method == 'GET':
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'format': 'samosval-bug-events', 'version': 1, 'events': []}))
            if '/api/v1/bugs/batches' in request.url and request.method == 'GET':
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'batches': [], 'pending': []}))
            if '/api/v1/bugs/quarantine' in request.url and request.method == 'GET':
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'counts': {'quarantined': 0}, 'items': []}))
            if '/api/v1/bugs/plan' in request.url and request.method == 'GET':
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'counts': {}, 'items': []}))
            if '/api/v1/bugs/service' in request.url and request.method == 'GET':
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'paused': False, 'pausedAt': None,
                                                      'pausedBy': None, 'note': None}))
            if '/api/v1/bugs/operations' in request.url and request.method == 'POST':
                try:
                    operations.append(json.loads(request.post_data or '{}'))
                except ValueError:
                    operations.append({})
                return route.fulfill(status=200, content_type='application/json', body=json.dumps({'ok': True}))
            if '/api/v1/bugs' in request.url and request.method == 'GET':
                list_gets.append(time.monotonic())
                return route.fulfill(status=200, content_type='application/json', body=json.dumps(LIST))
            return route.abort()

        page.route('**/*', handle)
        page.goto(origin + '/', wait_until='load')
        page.evaluate(SETUP)
        page.evaluate("""() => {
          document.getElementById('authOverlay').style.display = 'none';
          document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
          document.getElementById('tab-admin').classList.add('active');
          switchAdminTab('bugs', document.querySelector('[onclick*="bugs"]'));
        }""")
        page.wait_for_selector('[data-dash-list]')
        page.click('[data-dash-list]')
        page.wait_for_function("() => document.querySelectorAll('.bug-admin-item').length === 1")
        page.wait_for_timeout(400)

        page.click('.bug-admin-item__head')
        page.wait_for_selector('#bugAdminRoot [data-bug-action="comment"]')
        page.click('#bugAdminRoot [data-bug-action="comment"]')
        field = page.locator('#bugAdminRoot [data-bug-field="note"]')
        field.wait_for(state='visible')

        typed = 'Хочу, чтобы строка состояния была снизу'
        field.click()
        field.type(typed, delay=25)
        # Переживаем два тика автообновления (5 с каждый) — именно здесь раньше
        # поле пересоздавалось пустым и фокус уходил.
        page.wait_for_timeout(6500)

        value = field.input_value()
        assert value == typed, f'текст пропал после автообновления: {value!r}'
        focused = page.evaluate("""() => {
          const el = document.activeElement;
          return el && el.getAttribute && el.getAttribute('data-bug-field');
        }""")
        assert focused == 'note', f'фокус ушёл из поля после автообновления: {focused!r}'
        caret = page.evaluate("""() => {
          const el = document.querySelector('#bugAdminRoot [data-bug-field="note"]');
          return el ? [el.selectionStart, el.selectionEnd] : null;
        }""")
        assert caret and caret[0] == len(typed), f'курсор не на конце текста: {caret}'
        assert len(list_gets) >= 2, 'опрос не успел перерисовать список — проверка не о том'
        print('OK   после двух автообновлений текст, фокус и курсор на месте')

        page.screenshot(path=str(SHOTS / 'bug-admin-editor-focus.png'))

        page.click('#bugAdminRoot [data-bug-run="comment"]')
        deadline = time.monotonic() + 5
        while not operations and time.monotonic() < deadline:
            page.wait_for_timeout(100)
        assert operations, 'сохранение не отправило операцию'
        sent = operations[0]
        assert sent.get('type') == 'bug.comment', sent
        assert sent.get('note') == typed, sent
        assert sent.get('reportId') == REPORT['report_id'], sent
        print('OK   сохранение ушло операцией bug.comment с набранным текстом')

        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'горизонтальная прокрутка 393×852'
        assert not errors, 'ошибки страницы: ' + '; '.join(errors[:3])
        print('ИТОГ: OK — поле «Изменить» переживает автообновление и сохраняет текст')
        browser.close()


if __name__ == '__main__':
    main()
