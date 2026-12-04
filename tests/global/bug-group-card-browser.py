#!/usr/bin/env python3
"""Карточка группы жалоб в админке (задача 6 плана docs/superpowers/plans/2026-12-02-bug-groups.md).

Склейка похожих жалоб в одну задачу (решение владельца 02.12.2026): владелец
видит ОДНУ карточку «№2 · вместе с №4, №5» вместо трёх отдельных, один общий
вердикт группы и кнопки, которые честно действуют на всю группу — «Запустить
(3 жалобы)». Плюс «Разделить» с подтверждением: машина иногда ошибается, и
отменить её ошибку владелец должен уметь сам.

Проверяем в Chromium 393×852 файл `working-test/source/features/bug-report-admin.js`
(сборка копирует его дословно, поэтому подменяем им ответ на модуль сборки:
тест проверяет исходник, а не устаревший build) и `styles/bug-report.css`.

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

ADMIN_JS = (ROOT / 'working-test' / 'source' / 'features' / 'bug-report-admin.js').read_text(encoding='utf8')
ADMIN_CSS = (ROOT / 'working-test' / 'source' / 'styles' / 'bug-report.css').read_text(encoding='utf8')

SHELL = (ROOT / 'working-test' / 'source' / 'shell.html').read_text(encoding='utf8')
RELEASE_VERSION = re.search(r'name="working-test-version"\s+content="([^"]+)"', SHELL).group(1)

# Модуль админки грузится из working-test/build/<hash>/ — подменяем его исходником.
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
    'uid': 'debug_master', 'author_name': 'Илья', 'author_role': 'master',
    'screen': 'line', 'screen_title': 'Линия', 'kind': 'complaint',
    'expected': '', 'tech': {'version': RELEASE_VERSION, 'build': '3ca9dec4d583a507', 'screen': 'line',
                             'role': 'master', 'console': [], 'net': []},
    'category': 'bug', 'severity': 'medium', 'value_score': 3, 'reward_coins': 0,
    'diagnosis': {'verdict': 'confirmed', 'severity': 'medium', 'value': 3,
                  'cause': 'Обработчик режима смотрит не на то состояние',
                  'next_step': 'Поправить переключатель'},
    'steps': [{'stage': 'версия', 'detail': 'совпадает', 'ok': True}],
    'updated_at': 1796159100000,
}

GROUP_STEPS = [{'stage': 'версия', 'detail': 'совпадает', 'ok': True},
               {'stage': 'склейка', 'detail': 'вместе с №4, №5', 'ok': True}]

GROUP_ID = 'grp_' + 'f1' * 16
LEAD_ID = 'bug_' + 'a1' * 16
FOUR_ID = 'bug_' + 'b2' * 16
FIVE_ID = 'bug_' + 'c3' * 16
SOLO_ID = 'bug_' + 'd4' * 16

# Один общий вердикт на группу (задача 4): категория, важность, причина, что
# делать и краткий вывод. Его и обязана показать карточка.
GROUP_VERDICT = {
    'category': 'bug', 'severity': 'high',
    'cause': 'Обработчик режима смотрит не на то состояние',
    'next_step': 'Править переключатель режима в один проход',
    'summary': 'Три сигнала об одном режиме таблицы на экране «Линия»',
    'at': 1796159200000,
}

MEMBERS = [
    {'number': 2, 'author_name': 'Илья', 'message': 'Таблица не переключает полный вид',
     'expected': 'Полный вид сразу', 'status': 'checked', 'category': 'bug', 'severity': 'medium',
     'duplicate_of_number': None},
    {'number': 4, 'author_name': 'Пётр', 'message': 'Жму вид таблицы — вид остаётся тот же',
     'expected': '', 'status': 'checked', 'category': 'bug', 'severity': 'medium',
     'duplicate_of_number': None},
    {'number': 5, 'author_name': 'Семён', 'message': 'Таблица не переключает полный вид',
     'expected': '', 'status': 'checked', 'category': 'bug', 'severity': 'medium',
     'duplicate_of_number': 2},
]

GROUP = {'group_id': GROUP_ID, 'status': 'open', 'lead_number': 2, 'verdict': GROUP_VERDICT,
         'members': MEMBERS}

# Ведущая — самая старая жалоба: её номер и текст показывает карточка.
LEAD = dict(BASE, report_id=LEAD_ID, number=2, status='checked', created_at=1796150000000,
            message='Таблица не переключает полный вид', expected='Полный вид сразу',
            author_name='Илья', steps=GROUP_STEPS, group=dict(GROUP))

# №4 — тот же текст и та же причина: отдельный вердикт показывать не нужно.
FOUR = dict(BASE, report_id=FOUR_ID, number=4, status='checked', created_at=1796152000000,
            author_name='Пётр', message='Жму вид таблицы — вид остаётся тот же',
            steps=GROUP_STEPS, group=dict(GROUP))

# №5 — дубль ведущей (почти дословный текст) и отдельный вывод проверки:
# причина отличается от общей, поэтому её видно отдельным блоком.
FIVE = dict(BASE, report_id=FIVE_ID, number=5, status='checked', created_at=1796154000000,
            author_name='Семён', message='Таблица не переключает полный вид',
            diagnosis={'verdict': 'confirmed', 'severity': 'medium', 'value': 3,
                       'cause': 'Состояние вида теряется при перерисовке строк',
                       'next_step': 'Проверить перерисовку'},
            steps=GROUP_STEPS, group=dict(GROUP))

# Одиночная жалоба: поля group нет вовсе — карточка обязана выглядеть как раньше.
SOLO = dict(BASE, report_id=SOLO_ID, number=9, status='checked', created_at=1796159000000,
            author_name='Марина', message='Не открывается журнал смены',
            expected='Журнал открыт')

LIST = {
    'format': 'samosval-bugs', 'version': 1, 'source': 'ubuntu',
    'worker': {'alive': True, 'lastRunAt': 1796159000000, 'note': None},
    'counts': {'new': 0, 'checking': 0, 'checked': 4, 'analysis': 0, 'working': 0, 'ready': 0,
               'released': 0, 'archived': 0},
    'categories': {'bug': 4, 'suggestion': 0, 'critical': 0, 'none': 0},
    # Порядок как на сервере: свежие сверху. Ведущая группы — самая старая,
    # поэтому она идёт последней: карточка всё равно должна остаться одна.
    'reports': [SOLO, FIVE, FOUR, LEAD],
    'stats': {'total': 4, 'confirmed': 4, 'working': 0, 'waiting': 0, 'released': 0, 'archived': 0,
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
            # Модуль админки и стили берём из исходников: тест проверяет правку,
            # а не собранную раньше копию.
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
            page.wait_for_function("() => document.querySelectorAll('.bug-admin-item').length === 2")
            page.wait_for_timeout(300)

        def open_card(needle):
            reload()
            found = page.evaluate("""(text) => {
              for (const head of document.querySelectorAll('.bug-admin-item__head')) {
                if (head.textContent.includes(text)) { head.click(); return true; }
              }
              return false;
            }""", needle)
            assert found, 'карточка с текстом «' + needle + '» не найдена'
            page.wait_for_timeout(350)
            return page.locator('#bugAdminRoot').inner_text()

        reload()

        # 1. Три жалобы одной группы — одна карточка, и в шапке честно видно состав.
        # Жалобы №36–37 (04.12.2026): номер и метки стоят в верхней полосе
        # карточки, поэтому шапку читаем вместе с ней.
        heads = page.evaluate("""() => Array.from(document.querySelectorAll('.bug-admin-item'))
                                             .map(item => {
                                               const top = item.querySelector('.bug-admin-item__top');
                                               const head = item.querySelector('.bug-admin-item__head');
                                               return ((top ? top.textContent : '') + ' ' +
                                                       (head ? head.textContent : ''))
                                                 .replace(/\\s+/g, ' ').trim();
                                             })""")
        group_head = next((line for line in heads if 'вместе с' in line), '')
        assert group_head, 'ни одна шапка не помечена группой: ' + repr(heads)
        assert '№2' in group_head, 'шапка группы обязана вестись ведущей №2: ' + group_head
        assert re.search(r'вместе\s+с\s+№4,\s*№5', group_head), 'нет состава группы в шапке: ' + group_head
        assert not any('вместе с' in line for line in heads if line != group_head), \
            'вторые карточки группы не склеились в одну: ' + repr(heads)
        print('OK   одна карточка на группу: «№2 · вместе с №4, №5», №4 и №5 отдельными карточками не висят')

        # 2. Внутри — тексты всех участников, дубль подписан, общий вердикт один.
        open_card('вместе с')
        group_card = page.evaluate("""() => {
          for (const item of document.querySelectorAll('.bug-admin-item')) {
            const head = item.querySelector('.bug-admin-item__head');
            if (head && head.textContent.includes('вместе с')) {
              const body = item.querySelector('.bug-admin-item__body');
              return body ? body.innerText : '';
            }
          }
          return '';
        }""")
        assert group_card, 'карточка группы не раскрылась'
        for needle, why in [
            ('Таблица не переключает полный вид', 'нет текста участников'),
            ('Жму вид таблицы — вид остаётся тот же', 'нет текста №4'),
            ('Пётр', 'нет автора №4'),
            ('Семён', 'нет автора №5'),
            ('Ожидал', 'нет строки «ожидал» у ведущей'),
            ('дубль №2 · Илья', 'дубль не подписан именем автора ведущей: ' + group_card[:400]),
        ]:
            assert needle in group_card, why + ': ' + group_card[:400]
        assert 'Общий вердикт группы' in group_card, 'нет одного общего вердикта: ' + group_card[:400]
        assert 'Три сигнала об одном режиме таблицы' in group_card, 'нет краткого вывода группы'
        assert 'важность: высокая' in group_card, 'нет важности общего вердикта'
        assert 'Править переключатель режима в один проход' in group_card, 'нет «что делать» общего вердикта'
        print('OK   внутри карточки — тексты всех участников, дубль подписан, один общий вердикт')

        # 3. Отдельные вердикты показываем только там, где они правда отличаются.
        assert 'Вердикт по №5' in group_card, 'отличный вердикт №5 не показан: ' + group_card[:400]
        assert 'Состояние вида теряется при перерисовке строк' in group_card, 'нет причины вердикта №5'
        assert 'Вердикт по №4' not in group_card, 'совпадающий вердикт №4 показан лишним блоком'
        assert 'Вердикт по №2' not in group_card, 'совпадающий вердикт ведущей показан лишним блоком'
        page.screenshot(path=str(SHOTS / 'bug-group-card-open.png'), full_page=True)
        print('OK   отдельные вердикты: показан только тот, что отличается от общего')

        # 4. Кнопки действуют на всю группу — подпись честная.
        labels = page.evaluate("""() => Array.from(document.querySelectorAll('.bug-admin-item [data-bug-action]'))
                                             .map(e => e.textContent.trim())""")
        for label in ['На анализ (3 жалобы)', 'Запустить (3 жалобы)', '✓ Сделано (3 жалобы)', '✕ Отменить жалобу (3 жалобы)']:
            assert label in labels, 'нет подписи группы на кнопке «' + label + '»: ' + repr(labels)
        assert 'Разделить' in labels, 'у группы нет кнопки «Разделить»: ' + repr(labels)
        print('OK   кнопки группы: «(3 жалобы)» на запуске, анализе, закрытии и отказе')

        # 5. «Разделить» спрашивает, что произойдёт, и отправляет bug.split ведущей.
        operations.clear()
        page.evaluate("""() => {
          for (const button of document.querySelectorAll('[data-bug-action="split"]')) {
            if (button.closest('.bug-admin-item').textContent.includes('вместе с')) { button.click(); return; }
          }
        }""")
        page.wait_for_selector('.pcm-btn-confirm', timeout=5000)
        modal = page.locator('.pcm-modal, .pcm-card, body').first.inner_text()
        assert 'станут отдельными задачами' in modal, 'в подтверждении нет честного текста: ' + modal[:400]
        assert '№2' in modal and '№4' in modal and '№5' in modal, 'в подтверждении нет номеров жалоб: ' + modal[:400]
        page.click('.pcm-btn-confirm')
        deadline = time.monotonic() + 5
        while not operations and time.monotonic() < deadline:
            page.wait_for_timeout(100)
        assert operations, 'нажатие «Разделить» не отправило операцию'
        sent = operations[0]
        assert sent.get('type') == 'bug.split', sent
        assert sent.get('reportId') == LEAD_ID, 'split обязан идти ведущей: ' + str(sent)
        assert str(sent.get('id', '')).startswith('bugop_'), 'у операции нет id: ' + str(sent)
        print('OK   «Разделить»: подтверждение с номерами, уходит операция bug.split')

        # 6. Одиночная жалоба без поля group — выглядит и работает как раньше.
        text = open_card('Не открывается журнал смены')
        solo_card = page.evaluate("""() => {
          for (const item of document.querySelectorAll('.bug-admin-item')) {
            const head = item.querySelector('.bug-admin-item__head');
            if (head && !head.textContent.includes('вместе с')) {
              const body = item.querySelector('.bug-admin-item__body');
              return body ? body.innerText : '';
            }
          }
          return '';
        }""")
        assert solo_card, 'карточка одиночной жалобы не раскрылась'
        assert 'вместе с' not in solo_card, 'одиночная жалоба получила подпись группы'
        assert 'Общий вердикт группы' not in solo_card, 'у одиночной жалобы появился вердикт группы'
        assert 'Вердикт проверки' in solo_card, 'исчез прежний блок вердикта: ' + solo_card[:400]
        assert 'Разделить' not in solo_card, 'кнопка «Разделить» появилась у одиночной жалобы'
        solo_labels = page.evaluate("""() => {
          for (const item of document.querySelectorAll('.bug-admin-item')) {
            const head = item.querySelector('.bug-admin-item__head');
            if (head && !head.textContent.includes('вместе с')) {
              return Array.from(item.querySelectorAll('[data-bug-action]')).map(e => e.textContent.trim());
            }
          }
          return [];
        }""")
        assert 'Запустить' in solo_labels, 'одиночная жалоба потеряла прежнюю кнопку: ' + repr(solo_labels)
        assert not any('(' in label for label in solo_labels), \
            'одиночной жалобе приписали счётчик группы: ' + repr(solo_labels)
        print('OK   одиночная жалоба: прежние подписи, «Разделить» нет, вердикт как раньше')

        page.screenshot(path=str(SHOTS / 'bug-group-card.png'), full_page=True)

        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'горизонтальная прокрутка 393×852'
        assert not errors, 'ошибки страницы: ' + '; '.join(errors[:3])
        print('ИТОГ: OK — карточка группы, общий вердикт, кнопки на всю группу и «Разделить» проверены в браузере')
        browser.close()


if __name__ == '__main__':
    main()
