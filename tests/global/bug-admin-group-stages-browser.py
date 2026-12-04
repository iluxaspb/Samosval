#!/usr/bin/env python3
"""Карточка группы не обещает кнопку, которую сервер отвергнет (жалоба №10).

Владелец: «Жалобу номер 5 запустить в работу, а у меня выскакивает сверху
ошибка, то, что жалоба в другом формате или что-то в другом… не даёт мне
жалобу запустить к исправлению».

Настоящая причина: у группы №5–№7 ведущая жалоба №5 уже «ждёт решения», а №6 и
№7 ещё «в работе». Карточка строила кнопки по одной ведущей жалобе и предлагала
«Доработать (3 жалобы)», а сервер применяет действие ко всей группе и честно
отказывает: «жалоба на другой стадии». Владелец упирается в тупик без выхода.

Проверяем собранную страницу канала в Chromium 393×852:
1) группа в разных стадиях — общих кнопок «Запустить/Выпустить/Доработать» нет,
   зато есть объяснение стадий и «Разделить»;
2) группа целиком «ждёт решения» — «Выпустить» и «Доработать» на месте;
3) группа целиком «проверена» — «Запустить» на месте.

Сеть подменена: настоящий сервер не нужен.
"""
import http.server
import json
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SHOTS = Path('/tmp/opencode/shots')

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


def member(number, status, message):
    return {'number': number, 'author_name': 'Илья Игоревич', 'message': message,
            'expected': '', 'category': 'bug', 'severity': 'medium', 'status': status,
            'notes': [], 'duplicate_of_number': None}


def report(number, status, message, members):
    return {'report_id': 'bug_%d' % number, 'number': number, 'status': status,
            'work_state': 'idle', 'message': message, 'created_at': '2026-12-02T03:00:00.000Z',
            'author_name': 'Илья Игоревич', 'author_role': 'admin', 'kind': 'bug',
            'category': 'bug', 'value_score': 3, 'notes': [], 'steps': [],
            'group': {'group_id': 'grp_stages', 'status': 'open', 'lead_number': 5,
                      'verdict': None, 'members': members}}


def bug_list(members, lead_status):
    message = 'В окне состояния «Люди онлайн» один человек в двух сменах считается дважды'
    reports = [report(m['number'], m['status'], m['message'], members) for m in members]
    reports[0]['status'] = lead_status
    reports[0]['message'] = message
    return {
        'format': 'samosval-bugs', 'version': 1, 'source': 'ubuntu',
        'worker': {'alive': True, 'lastRunAt': 1796159000000, 'note': None},
        'counts': {'new': 0, 'mulling': 0, 'checking': 0, 'checked': 0, 'analysis': 0,
                   'working': 0, 'ready': 1, 'released': 0, 'archive': 0},
        'categories': {'bug': 3, 'suggestion': 0, 'critical': 0, 'none': 0},
        'reports': reports,
        'stats': {'total': 3, 'confirmed': 3, 'working': 0, 'waiting': 1, 'released': 0,
                  'archived': 0, 'authors': [], 'fixers': []},
    }


MIXED = bug_list([
    member(5, 'ready', 'Люди онлайн считаются дважды'),
    member(6, 'working', 'В окне состояния пишется два человека'),
    member(7, 'working', 'В заголовке два человека, хотя я один'),
], 'ready')

ALL_READY = bug_list([
    member(5, 'ready', 'Люди онлайн считаются дважды'),
    member(6, 'ready', 'В окне состояния пишется два человека'),
    member(7, 'ready', 'В заголовке два человека, хотя я один'),
], 'ready')

ALL_CHECKED = bug_list([
    member(5, 'checked', 'Люди онлайн считаются дважды'),
    member(6, 'checked', 'В окне состояния пишется два человека'),
    member(7, 'checked', 'В заголовке два человека, хотя я один'),
], 'checked')

KINDS = ("() => Array.from(document.querySelectorAll('.bug-admin-actions [data-bug-action]'))"
         ".map(b => b.dataset.bugAction)")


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
    state = {'list': MIXED}

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, chromium_sandbox=False)
        context = browser.new_context(viewport={'width': 393, 'height': 852}, is_mobile=True, has_touch=True)
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))

        def handle(route, request):
            if request.url.startswith(origin):
                return route.continue_()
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
                return route.fulfill(status=200, content_type='application/json', body=json.dumps(state['list']))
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
        # Групповые карточки живут в полном списке, сводка открывается первой.
        page.wait_for_selector('[data-dash-list]')
        page.click('[data-dash-list]')
        page.wait_for_selector('.bug-admin-item__head')
        page.wait_for_timeout(300)
        page.click('[data-bug-toggle="bug_5"]')
        page.wait_for_selector('.bug-admin-actions')

        # 1. Разные стадии: ведущая «ждёт решения», №6 и №7 ещё «в работе».
        # Сервер такое действие отклонит целиком, поэтому кнопок быть не должно.
        kinds = page.evaluate(KINDS)
        for kind in ('launch', 'release', 'rework'):
            assert kind not in kinds, 'кнопка %s обещает то, что сервер отвергнет: %s' % (kind, kinds)
        assert 'split' in kinds, 'у группы должен остаться выход «Разделить»: %s' % kinds
        hint = page.inner_text('.bug-admin-hint')
        assert 'разных стадиях' in hint, 'нет объяснения стадий: %r' % hint
        assert '№5' in hint and '№6' in hint and '№7' in hint, 'в объяснении нет номеров: %r' % hint
        assert 'в работе' in hint and 'ждёт решения' in hint, 'в объяснении нет стадий: %r' % hint
        page.screenshot(path=str(SHOTS / 'bug-admin-group-stages.png'),
                        clip={'x': 0, 'y': 0, 'width': 393, 'height': 700})
        print('OK   группа в разных стадиях: общих кнопок нет, есть объяснение и «Разделить»')

        # 2. Все «ждёт решения» — главное решение владельца доступно.
        state['list'] = ALL_READY
        page.evaluate('() => SamosvalBugAdmin.refresh()')
        page.wait_for_timeout(600)
        if not page.evaluate("() => Boolean(document.querySelector('.bug-admin-actions'))"):
            page.click('[data-bug-toggle="bug_5"]')
            page.wait_for_selector('.bug-admin-actions')
        kinds = page.evaluate(KINDS)
        assert 'release' in kinds and 'rework' in kinds, 'у готовой группы нет решения: %s' % kinds
        assert page.evaluate("() => document.querySelectorAll('.bug-admin-hint').length") == 0, \
            'у группы в одной стадии лишнее объяснение'
        print('OK   группа целиком «ждёт решения»: «Выпустить» и «Доработать» на месте')

        # 3. Все «проверена» — можно запустить работу.
        state['list'] = ALL_CHECKED
        page.evaluate('() => SamosvalBugAdmin.refresh()')
        page.wait_for_timeout(600)
        if not page.evaluate("() => Boolean(document.querySelector('.bug-admin-actions'))"):
            page.click('[data-bug-toggle="bug_5"]')
            page.wait_for_selector('.bug-admin-actions')
        kinds = page.evaluate(KINDS)
        assert 'launch' in kinds, 'у проверенной группы нет «Запустить»: %s' % kinds
        assert 'release' not in kinds, 'выпускать нечего, а кнопка есть: %s' % kinds
        print('OK   группа целиком «проверена»: «Запустить» на месте')

        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth'), 'горизонтальная прокрутка'
        assert not errors, 'ошибки страницы: ' + '; '.join(errors[:3])
        print('ИТОГ: OK — кнопки группы совпадают с тем, что сервер действительно выполнит')
        browser.close()


if __name__ == '__main__':
    main()
