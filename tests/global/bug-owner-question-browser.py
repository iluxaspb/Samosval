#!/usr/bin/env python3
"""Вопрос службы владельцу виден в карточке жалобы и отвечается из админки.

Жалоба №14 (решение владельца 02.12.2026): служба разбора спрашивала владельца
через окно-опросник OpenCode. Владельца может не быть в OpenCode — задача
повисала. Теперь вопрос приходит комментарием в карточку жалобы, а ответ
владелец пишет там же кнопкой «💬 Изменить».

Проверяем на собранной странице канала в Chromium 393×852:

1. У жалобы, которая ждёт решения, сверху карточки есть блок «Нужно ваше
   решение» с самим вопросом и подсказкой, как ответить.
2. У обычной жалобы в работе такого блока нет (это не «ждёт решения»).
3. Ответ владельца уходит операцией bug.comment по этой жалобе — то есть
   регулируется из админки, а не из OpenCode.
4. Ошибок страницы нет.

Снимки — /tmp/opencode/shots/.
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

ADMIN_JS = (ROOT / 'working-test' / 'source' / 'features' / 'bug-report-admin.js').read_text(encoding='utf8')
ADMIN_CSS = (ROOT / 'working-test' / 'source' / 'styles' / 'bug-report.css').read_text(encoding='utf8')
SHELL = (ROOT / 'working-test' / 'source' / 'shell.html').read_text(encoding='utf8')
RELEASE_VERSION = re.search(r'name="working-test-version"\s+content="([^"]+)"', SHELL).group(1)

ADMIN_JS_URL = re.compile(r'/working-test/build/[0-9a-f]+/bug-report-admin\.js(\?|$)')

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
  wtSessionUser = null;
  wtSession = {profile: {uid: 'debug_admin', email: 'admin@example.test', nickname: 'Админ', role: 'admin',
                         status: 'active', revision: 1, bugReport: true},
               accessToken: 'qa-token', refreshToken: '', expiresAt: Date.now() + 3600000};
  if (typeof updateNavUI === 'function') updateNavUI();
  return true;
}"""

OPEN_ADMIN = """() => {
  document.getElementById('authOverlay').style.display = 'none';
  document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
  document.getElementById('tab-admin').classList.add('active');
  switchAdminTab('bugs', document.querySelector('[onclick*="bugs"]'));
}"""

BASE = {
    'uid': 'debug_master', 'author_name': 'Илья Игоревич', 'author_role': 'admin',
    'screen': 'admin', 'screen_title': 'Админ', 'kind': 'error',
    'expected': '', 'tech': {'version': RELEASE_VERSION, 'build': 'd94fbd50891ee6a3', 'screen': 'admin',
                             'role': 'admin', 'console': [], 'net': []},
    'category': 'bug', 'severity': 'medium', 'value_score': 3, 'reward_coins': 0,
    'diagnosis': {'verdict': 'likely', 'severity': 'medium', 'value': 3,
                  'cause': 'Закрытие смены упирается в 409 tabel-not-ready',
                  'next_step': 'Восстановить включатель табеля из квитанций'},
    'steps': [{'stage': 'версия', 'detail': 'совпадает', 'ok': True}],
    'updated_at': 1796159100000,
}

QUESTION = 'Нужно ваше решение: Табель на канале отключён. Что делаем с базой? (варианты: Восстановить из квитанций; Обновить с NAS)'

WAITING_ID = 'bug_' + 'd4' * 16
WORKING_ID = 'bug_' + 'e5' * 16

# Жалоба №14 в том виде, в каком её видит владелец: служба ждёт её решения.
WAITING = dict(BASE, report_id=WAITING_ID, number=14, status='ready', created_at=1796153000000,
               message='Не удалось завершить закрытие (закрытие на сервере): Материал пока не готов',
               work_state='idle', work_note='ждёт решения владельца',
               notes=[{'at': '2026-12-02T19:28:03.993Z', 'by': 'Служба', 'text': QUESTION}])

# Обычная жалоба в работе: вопроса нет, блок не показывается.
WORKING = dict(BASE, report_id=WORKING_ID, number=15, status='working', created_at=1796154000000,
               message='С экрана чата отчёт о багах не отправляется', work_state='running',
               work_note='работает', notes=[])

LIST = {
    'format': 'samosval-bugs', 'version': 1, 'source': 'ubuntu',
    'worker': {'alive': True, 'lastRunAt': 1796159000000, 'note': None},
    'counts': {'new': 0, 'checking': 0, 'checked': 0, 'analysis': 0, 'working': 1, 'ready': 1,
               'released': 0, 'archived': 0},
    'categories': {'bug': 2, 'suggestion': 0, 'critical': 0, 'none': 0},
    'reports': [WAITING, WORKING],
    'stats': {'total': 2, 'confirmed': 1, 'working': 1, 'waiting': 1, 'released': 0, 'archived': 0,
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

        def handle(route, request):
            if ADMIN_JS_URL.search(request.url):
                return route.fulfill(status=200, content_type='application/javascript', body=ADMIN_JS)
            if request.url.startswith(origin):
                return route.continue_()
            if '/api/v1/bugs/operations' in request.url and request.method == 'POST':
                try:
                    operations.append(json.loads(request.post_data or '{}'))
                except ValueError:
                    operations.append({})
                return route.fulfill(status=200, content_type='application/json', body=json.dumps({'ok': True}))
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
            if '/api/v1/bugs' in request.url and request.method == 'GET':
                return route.fulfill(status=200, content_type='application/json', body=json.dumps(LIST))
            return route.abort()

        page.route('**/*', handle)

        page.goto(origin + '/', wait_until='load')
        page.add_style_tag(content=ADMIN_CSS)
        page.evaluate(SETUP)
        page.evaluate(OPEN_ADMIN)
        page.wait_for_selector('[data-dash-list]')
        page.click('[data-dash-list]')
        page.wait_for_function("() => document.querySelectorAll('.bug-admin-item').length >= 2")
        page.wait_for_timeout(300)

        def open_card(needle):
            found = page.evaluate("""(text) => {
              for (const head of document.querySelectorAll('.bug-admin-item__head')) {
                if (head.textContent.includes(text)) { head.click(); return true; }
              }
              return false;
            }""", needle)
            assert found, 'карточка с текстом «' + needle + '» не найдена'
            page.wait_for_timeout(350)

        # 1. Жалоба, которая ждёт решения: блок вопроса сверху и сам вопрос.
        open_card('Материал пока не готов')
        block = page.evaluate("""() => {
          const item = Array.from(document.querySelectorAll('.bug-admin-item'))
            .find(el => el.textContent.includes('Материал пока не готов'));
          if (!item) return null;
          const box = item.querySelector('.bug-admin-question');
          if (!box) return null;
          return {
            title: (box.querySelector('.bug-admin-question__title') || {}).textContent || '',
            text: (box.querySelector('.bug-admin-question__text') || {}).textContent || '',
            hint: (box.querySelector('.bug-admin-question__hint') || {}).textContent || '',
            first: item.querySelector('.bug-admin-item__body').firstElementChild.className,
          };
        }""")
        assert block, 'у жалобы, которая ждёт решения, нет блока «Нужно ваше решение»'
        assert 'Нужно ваше решение' in block['title'], block['title']
        assert 'Табель на канале отключён' in block['text'], block['text']
        assert 'Изменить' in block['hint'], block['hint']
        assert 'bug-admin-question' in block['first'], 'блок вопроса не первый в карточке: ' + block['first']
        page.screenshot(path=str(SHOTS / 'bug-owner-question.png'))
        print('OK   жалоба, ждущая решения: блок «Нужно ваше решение» сверху, вопрос и подсказка на месте')

        # 2. Обычная жалоба в работе: блока вопроса нет.
        open_card('отчёт о багах не отправляется')
        extra = page.evaluate("""() => {
          const item = Array.from(document.querySelectorAll('.bug-admin-item'))
            .find(el => el.textContent.includes('отчёт о багах не отправляется'));
          return item ? item.querySelectorAll('.bug-admin-question').length : -1;
        }""")
        assert extra == 0, f'у жалобы в работе появился блок вопроса ({extra})'
        print('OK   жалоба в работе: блока «Нужно ваше решение» нет')

        # 3. Ответ владельца уходит операцией bug.comment по этой жалобе.
        # Кнопку ищем внутри самой карточки: у соседней жалобы она такая же,
        # и «первая на странице» может оказаться чужой (ошибка этой проверки).
        card = page.locator('.bug-admin-item', has_text='Материал пока не готов')
        if not card.locator('.bug-admin-question').count():
            open_card('Материал пока не готов')
        button = card.locator('[data-bug-action="comment"]').first
        assert button.count() >= 1, 'нет кнопки «💬 Изменить» у жалобы, ждущей решения'
        button.click()
        page.wait_for_timeout(250)
        card.locator('[data-bug-field="note"]').fill('Восстановить из квитанций')
        card.locator('[data-bug-run="comment"]').click()
        deadline = time.monotonic() + 5
        while not operations and time.monotonic() < deadline:
            page.wait_for_timeout(100)
        comments = [op for op in operations if op.get('type') == 'bug.comment']
        assert comments, 'ответ владельца не ушёл операцией bug.comment: ' + repr(operations)
        assert comments[0].get('reportId') == WAITING_ID, comments[0]
        assert 'Восстановить из квитанций' in json.dumps(comments[0], ensure_ascii=False), comments[0]
        print('OK   ответ владельца ушёл из админки операцией bug.comment по жалобе №14')

        # 4. Ошибок страницы нет.
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'горизонтальная прокрутка 393×852'
        assert not errors, 'ошибки страницы: ' + repr(errors)
        print('OK   ошибок страницы нет')

        browser.close()


if __name__ == '__main__':
    main()
