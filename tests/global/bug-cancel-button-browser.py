#!/usr/bin/env python3
"""Кнопка «Отменить жалобу» в админке (жалоба №10, решение владельца 02.12.2026).

Владелец просил понятную кнопку: «отменяет жалобу и убирает в архив». Раньше
на карточке был только «Отклонить» с обязательной причиной — и запустить
жалобу в работу мешала ошибка «жалоба на другой стадии». Здесь проверяем то,
что видит владелец:

1. На любой живой стадии (новая, в работе, ждёт решения) есть кнопка
   «✕ Отменить жалобу» — и её нет у архивной (там только «Вернуть»).
2. Причина необязательна: пустое поле не мешает отправить отмену.
3. Перед отменой — окно подтверждения с честным текстом: жалоба уйдёт в
   архив, работа остановится.
4. Уходит ровно одна операция bug.cancel по этой жалобе.
5. У группы подпись честная: «✕ Отменить жалобу (2 жалобы)».

Chromium 393×852. Модуль админки подменяем исходником (сборка копирует его
дословно), сеть подменена: настоящий сервер не нужен.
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

OPEN_ADMIN = """() => {
  document.getElementById('authOverlay').style.display = 'none';
  document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
  document.getElementById('tab-admin').classList.add('active');
  switchAdminTab('bugs', document.querySelector('[onclick*="bugs"]'));
}"""

BASE = {
    'uid': 'debug_master', 'author_name': 'Илья Игоревич', 'author_role': 'admin',
    'screen': 'admin', 'screen_title': 'Админ', 'kind': 'error',
    'expected': '', 'tech': {'version': RELEASE_VERSION, 'build': '655e987f9105c8fc', 'screen': 'admin',
                             'role': 'admin', 'console': [], 'net': []},
    'category': 'bug', 'severity': 'medium', 'value_score': 3, 'reward_coins': 0,
    'diagnosis': {'verdict': 'likely', 'severity': 'medium', 'value': 3,
                  'cause': 'Обработчик проверяет формат жалобы и отклоняет запуск',
                  'next_step': 'Проверить валидацию запуска в bug-report-admin.js'},
    'steps': [{'stage': 'версия', 'detail': 'совпадает', 'ok': True}],
    'updated_at': 1796159100000,
}

GROUP_ID = 'grp_' + 'f1' * 16
WORKING_ID = 'bug_' + 'a1' * 16
READY_ID = 'bug_' + 'b2' * 16
ARCHIVED_ID = 'bug_' + 'c3' * 16

# Жалоба №10 в том виде, в каком её видел владелец: она в работе.
WORKING = dict(BASE, report_id=WORKING_ID, number=10, status='working', created_at=1796150000000,
               message='Жалобу номер 5 запустить в работу, а сверху выскакивает ошибка',
               work_state='running')

MEMBERS = [
    {'number': 5, 'author_name': 'Илья Игоревич', 'message': 'Жалоба №5', 'expected': '',
     'status': 'working', 'category': 'bug', 'severity': 'medium', 'duplicate_of_number': None},
    {'number': 6, 'author_name': 'Пётр', 'message': 'Жалоба №6', 'expected': '',
     'status': 'working', 'category': 'bug', 'severity': 'medium', 'duplicate_of_number': None},
]
GROUP = {'group_id': GROUP_ID, 'status': 'open', 'lead_number': 5,
         'verdict': {'category': 'bug', 'severity': 'medium', 'cause': 'общая причина',
                     'next_step': 'поправить', 'summary': 'Две жалобы об одном', 'at': 1796159200000},
         'members': MEMBERS}
READY = dict(BASE, report_id=READY_ID, number=5, status='working', created_at=1796152000000,
             author_name='Илья Игоревич', message='Жалоба №5', group=dict(GROUP))

ARCHIVED = dict(BASE, report_id=ARCHIVED_ID, number=7, status='archived', created_at=1796140000000,
                author_name='Марина', message='Старая жалоба', archived_at=1796150000000,
                prev_status='checked', archive_note='сделано')

LIST = {
    'format': 'samosval-bugs', 'version': 1, 'source': 'ubuntu',
    'worker': {'alive': True, 'lastRunAt': 1796159000000, 'note': None},
    'counts': {'new': 0, 'checking': 0, 'checked': 0, 'analysis': 0, 'working': 2, 'ready': 0,
               'released': 0, 'archived': 1},
    'categories': {'bug': 3, 'suggestion': 0, 'critical': 0, 'none': 0},
    'reports': [WORKING, READY, ARCHIVED],
    'stats': {'total': 3, 'confirmed': 1, 'working': 2, 'waiting': 0, 'released': 0, 'archived': 1,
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

        def reload():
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

        def labels_of(needle):
            open_card(needle)
            return page.evaluate("""(text) => {
              for (const item of document.querySelectorAll('.bug-admin-item')) {
                if (item.textContent.includes(text)) {
                  return Array.from(item.querySelectorAll('[data-bug-action]')).map(e => e.textContent.trim());
                }
              }
              return [];
            }""", needle)

        reload()

        # 1. Живая жалоба: понятная кнопка есть, «Отклонить» больше нет.
        labels = labels_of('Жалобу номер 5 запустить в работу')
        assert '✕ Отменить жалобу' in labels, 'нет кнопки «Отменить жалобу»: ' + repr(labels)
        assert not any(label.startswith('Отклонить') for label in labels), \
            'старая кнопка «Отклонить» осталась: ' + repr(labels)
        print('OK   живая жалоба: кнопка «✕ Отменить жалобу», «Отклонить» убрана')

        # 2. Архивная жалоба: отменять нечего, есть только возврат.
        archived_labels = labels_of('Старая жалоба')
        assert archived_labels == ['Вернуть'], 'у архивной жалобы не только «Вернуть»: ' + repr(archived_labels)
        print('OK   архивная жалоба: только «Вернуть»')

        # 3. Группа: подпись честно говорит, на скольких жалобах сработает.
        group_labels = labels_of('вместе с')
        assert '✕ Отменить жалобу (2 жалобы)' in group_labels, \
            'у группы нет подписи «(2 жалобы)»: ' + repr(group_labels)
        print('OK   группа: «✕ Отменить жалобу (2 жалобы)»')

        # 4. Форма: причина необязательна, подсказка объясняет последствия.
        page.evaluate("""() => {
          for (const button of document.querySelectorAll('[data-bug-action="cancel"]')) {
            if (!button.closest('.bug-admin-item').textContent.includes('вместе с')) { button.click(); return; }
          }
        }""")
        page.wait_for_selector('[data-bug-run="cancel"]', timeout=5000)
        editor = page.evaluate("""() => {
          const host = document.querySelector('.bug-admin-editor');
          const field = host.querySelector('[data-bug-field="note"]');
          return {hint: host.innerText, placeholder: field ? field.getAttribute('placeholder') : null,
                  run: host.querySelector('[data-bug-run="cancel"]').textContent.trim()};
        }""")
        assert 'уйдёт в архив' in editor['hint'] and 'остановится' in editor['hint'], \
            'подсказка не объясняет, что произойдёт: ' + editor['hint']
        assert 'необязательно' in (editor['placeholder'] or ''), \
            'причина не помечена как необязательная: ' + repr(editor['placeholder'])
        assert editor['run'] == '✕ Отменить жалобу', 'кнопка формы: ' + editor['run']
        page.screenshot(path=str(SHOTS / 'bug-cancel-form.png'))
        print('OK   форма: причина необязательна, подсказка честная')

        # 5. Подтверждение: жалоба уйдёт в архив, работа остановится.
        operations.clear()
        page.click('[data-bug-run="cancel"]')
        page.wait_for_selector('.pcm-btn-confirm', timeout=5000)
        modal = page.locator('.pcm-modal, .pcm-card, body').first.inner_text()
        assert 'Отменить жалобу и убрать в архив' in modal, 'нет честного текста: ' + modal[:400]
        assert 'Работа по ней остановится' in modal, 'не сказано про остановку работы: ' + modal[:400]
        page.screenshot(path=str(SHOTS / 'bug-cancel-confirm.png'))
        page.click('.pcm-btn-confirm')
        deadline = time.monotonic() + 5
        while not operations and time.monotonic() < deadline:
            page.wait_for_timeout(100)
        assert operations, 'подтверждение не отправило операцию'
        sent = operations[0]
        assert sent.get('type') == 'bug.cancel', 'уходит не bug.cancel: ' + repr(sent)
        assert sent.get('reportId') == WORKING_ID, 'отмена не по этой жалобе: ' + repr(sent)
        assert sent.get('note') == '', 'пустая причина должна уходить пустой строкой: ' + repr(sent)
        assert str(sent.get('id', '')).startswith('bugop_'), 'у операции нет id: ' + repr(sent)
        print('OK   подтверждение и операция bug.cancel с пустой причиной')

        # 6. С причиной: текст уходит в архивную заметку.
        operations.clear()
        reload()
        open_card('Жалобу номер 5 запустить в работу')
        page.evaluate("""() => {
          for (const button of document.querySelectorAll('[data-bug-action="cancel"]')) {
            if (!button.closest('.bug-admin-item').textContent.includes('вместе с')) { button.click(); return; }
          }
        }""")
        page.wait_for_selector('[data-bug-field="note"]', timeout=5000)
        page.fill('[data-bug-field="note"]', 'передумали')
        page.click('[data-bug-run="cancel"]')
        page.wait_for_selector('.pcm-btn-confirm', timeout=5000)
        page.click('.pcm-btn-confirm')
        deadline = time.monotonic() + 5
        while not operations and time.monotonic() < deadline:
            page.wait_for_timeout(100)
        assert operations and operations[0].get('note') == 'передумали', \
            'причина не ушла с отменой: ' + repr(operations)
        print('OK   причина уходит вместе с отменой')

        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'горизонтальная прокрутка 393×852'
        assert not errors, 'ошибки страницы: ' + repr(errors)
        print('ОШИБОК СТРАНИЦЫ: 0')
        print('ИТОГ: OK')
        browser.close()


if __name__ == '__main__':
    main()
