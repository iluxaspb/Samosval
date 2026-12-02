#!/usr/bin/env python3
"""Браузерная проверка жалоб об ошибке (кнопка 🐞, договор docs/bug-report-20261201.md).

Проверяем собранную страницу канала (index-working-test.html) в Chromium
393×852: кнопка видна администратору, окно открывается маленьким и двигается
за заголовок (жалоба №12), жалоба уходит тем телом, которое ждёт сервер
(экран, версия, сборка, журнал), без сети жалоба ложится в очередь телефона, в
окне ошибки есть «Отправить разработчику», а раздел админки «🐞 Жалобы»
показывает состояние службы, счётчики, категорию, вердикт и шаги проверки.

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
# падал бы с «ожидли 1.17.11» там, где всё в порядке.
SHELL = (ROOT / 'working-test' / 'source' / 'shell.html').read_text(encoding='utf8')
RELEASE_VERSION = re.search(r'name="working-test-version"\s+content="([^"]+)"', SHELL).group(1)

# Экраны, которые принимает настоящий сервер (server/src/bug-rules.mjs, SCREENS).
# Подмена сервера ниже отвечает на незнакомый экран 400 invalid-bug-report — как
# и настоящий: жалоба с вкладки вне этого списка не уходила вовсе (жалоба №17,
# «Чат»). Список читаем из кода, а не пишем в тесте, чтобы он не разъезжался.
RULES = (ROOT / 'server' / 'src' / 'bug-rules.mjs').read_text(encoding='utf8')
SERVER_SCREENS = re.findall(r"'([a-z]+)'", re.search(r'SCREENS=Object\.freeze\(\[([^\]]*)\]\)', RULES).group(1))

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
  // Сеанс: без него жалоба уходит в очередь как «нужен вход». Подпись
  // проверяется настоящим сервером, здесь достаточно непустого токена.
  wtSessionUser = null;
  wtSession = {profile: {uid: 'debug_admin', email: 'admin@example.test', nickname: 'Админ', role: 'admin',
                         status: 'active', revision: 1, bugReport: true},
               accessToken: 'qa-token', refreshToken: '', expiresAt: Date.now() + 3600000};
  // Кнопку показывает updateNavUI (02-permissions.js) — без него модуль
  // жалоб не узнает, что права уже загружены.
  if (typeof updateNavUI === 'function') updateNavUI();
  return true;
}"""

REPORT = {
    'report_id': 'bug_0123456789abcdef0123456789abcdef',
    'number': 7,
    'uid': 'debug_master',
    'author_name': 'Иван Петров',
    'author_role': 'master',
    'referrer_uid': 'debug_admin',
    'referrer_name': 'Пётр Админов',
    'screen': 'line',
    'screen_title': 'Линия',
    'kind': 'complaint',
    'message': 'Нажал «Погрузку» — пишет, что уже отмечено',
    'expected': 'Погрузка проходит',
    'tech': {'version': RELEASE_VERSION, 'build': '3ca9dec4d583a507', 'screen': 'line', 'role': 'master',
             'console': [{'t': '22:41', 's': 'error', 'x': 'Ошибка загрузки: nas-shifts'}],
             'net': [{'m': 'POST', 'p': '/api/v1/line/operations', 's': 409, 'ms': 420}]},
    'status': 'ready', 'category': 'critical', 'severity': 'high', 'value_score': 4, 'reward_coins': 0,
    'work_state': 'done', 'work_note': 'исправление готово, ждёт решения владельца',
    'candidate': {'summary': 'Повторная погрузка больше не проходит', 'files': ['core/18-line-ui.js'],
                  'tests': ['line-hold-freeze.test.mjs: зелёный'], 'checks': ['сборка: ок'],
                  'version': '1.17.13', 'build': '0fa28ff7a82ddc17'},
    'decision': {'type': 'bug.launch', 'byName': 'Илья Игоревич', 'at': '2026-12-02T01:40:00Z', 'note': ''},
    'diagnosis': {'verdict': 'confirmed', 'severity': 'high', 'value': 4,
                  'cause': 'Погрузка уже отмечена другим оператором',
                  'next_step': 'Проверить блокировку повторной погрузки',
                  'understanding': {'element': 'presence-online-counter', 'name': 'Счётчик «Люди онлайн»',
                                    'essence': 'счётчик считает сессии, а не людей', 'confidence': 0.8}},
    'steps': [{'stage': 'версия', 'detail': 'совпадает с version.json', 'ok': True},
              {'stage': 'сборка', 'detail': 'каталог и SHA-256 совпали', 'ok': True},
              {'stage': 'нейросеть', 'detail': 'вердикт «подтверждается»', 'ok': True}],
    'created_at': 1796159000000, 'updated_at': 1796159100000
}

ARCHIVED = dict(REPORT, report_id='bug_' + 'c3' * 16, number=11, status='archived',
                message='Старая жалоба, которую уже закрыли', category='bug',
                archived_at=1796150000000, archived_by_name='Илья Игоревич',
                archived_reason='done', archive_note='сделано в 1.17.12', candidate=None, decision=None)

LIST = {
    'format': 'samosval-bugs', 'version': 1, 'source': 'ubuntu',
    'worker': {'alive': True, 'lastRunAt': 1796159000000, 'note': None},
    'counts': {'new': 2, 'checking': 1, 'checked': 3, 'analysis': 0, 'working': 1, 'ready': 1,
               'released': 4, 'archived': 2},
    'categories': {'bug': 6, 'suggestion': 3, 'critical': 2, 'none': 0},
    'reports': [REPORT, ARCHIVED],
    'stats': {'total': 11, 'confirmed': 7, 'working': 1, 'waiting': 1, 'released': 4, 'archived': 2,
              'authors': [{'uid': 'debug_master', 'name': 'Иван Петров', 'reports': 5, 'confirmed': 4, 'released': 3}],
              'fixers': [{'uid': 'debug_admin', 'name': 'Пётр Админов', 'released': 4, 'avgHours': 2.5}]}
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
    # Какие списки запрашивала админка — по ним проверяем фильтр категорий.
    gets = []
    # Перехват маршрутов отвечает даже при выключенной сети, поэтому «нет
    # связи» изображаем сами: запрос к API рвём, как это делает браузер.
    net = {'offline': False}

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, chromium_sandbox=False)
        context = browser.new_context(viewport={'width': 393, 'height': 852}, is_mobile=True, has_touch=True)
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))

        def handle(route, request):
            if request.url.startswith(origin):
                return route.continue_()
            if '/api/v1/bugs/operations' in request.url:
                return route.fulfill(status=200, content_type='application/json', body=json.dumps({'outcome': 'confirmed'}))
            if net['offline']:
                return route.abort('internetdisconnected')
            if '/api/v1/bugs' in request.url:
                if request.method == 'GET':
                    gets.append(request.url)
                    return route.fulfill(status=200, content_type='application/json', body=json.dumps(LIST))
                payload = json.loads(request.post_data or '{}')
                if payload.get('screen') not in SERVER_SCREENS:
                    return route.fulfill(status=400, content_type='application/json',
                                         body=json.dumps({'error': 'invalid-bug-report'}))
                sent.append(payload)
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'reportId': payload.get('reportId'),
                                                      'number': 12, 'status': 'new', 'duplicate': False}))
            return route.abort()

        page.route('**/*', handle)
        page.goto(origin + '/', wait_until='load')
        page.evaluate(SETUP)
        page.wait_for_function("() => !document.getElementById('bugReportButton').hidden")

        # 1. Кнопка 🐞 видна администратору и открывает окно. Жалоба №12:
        # окно маленькое, в одну строку, без поля «Что вы ожидали?», с
        # «Закрыть» сверху и «Отмена»/«Отправить» внизу.
        page.click('#bugReportButton')
        page.wait_for_selector('.bug-report-form')
        assert page.locator('[data-bug-message]').is_visible(), 'поле «Что не так?» не видно'
        assert page.locator('[data-bug-expected]').count() == 0, 'поле «Что вы ожидали?» осталось в окне'
        assert page.locator('[data-bug-tech]').is_checked(), 'галочка техданных не включена по умолчанию'
        assert page.locator('.bug-report-head [data-bug-cancel]').inner_text().strip() == 'Закрыть', \
            'сверху нет кнопки «Закрыть»'
        assert page.locator('.bug-report-actions [data-bug-send]').inner_text().strip() == 'Отправить', \
            'внизу нет кнопки «Отправить»'
        # Окно не модальное: экран за ним виден и живой, а не затемнён.
        assert not page.evaluate("() => document.querySelector('.bug-report-dialog').matches(':modal')"), \
            'окно модальное — экран затемнён и не виден'
        dialog_box = page.locator('.bug-report-dialog').bounding_box()
        assert dialog_box['width'] <= 360, f'окно слишком широкое: {dialog_box["width"]}'
        assert dialog_box['height'] <= 240, f'окно слишком высокое: {dialog_box["height"]}'
        page.screenshot(path=str(SHOTS / 'bug-report-dialog.png'))
        print(f'OK   кнопка 🐞 открывает маленькое окно {round(dialog_box["width"])}×'
              f'{round(dialog_box["height"])}: одна строка, чекбокс, «Закрыть» сверху')

        # 1.1. Окно двигается за заголовок — чтобы, пока говоришь, видеть экран.
        head = page.locator('.bug-report-head').bounding_box()
        page.mouse.move(head['x'] + 40, head['y'] + head['height'] / 2)
        page.mouse.down()
        page.mouse.move(head['x'] + 40, head['y'] + head['height'] / 2 + 120, steps=10)
        page.mouse.up()
        moved = page.locator('.bug-report-dialog').bounding_box()
        assert moved['y'] - dialog_box['y'] > 80, \
            f'окно не сдвинулось за заголовок: было y={round(dialog_box["y"])}, стало y={round(moved["y"])}'
        assert abs(moved['x'] - dialog_box['x']) < 2, 'окно уехало вбок при движении вниз'
        assert abs(moved['width'] - dialog_box['width']) < 2, 'окно изменило ширину при перетаскивании'
        page.screenshot(path=str(SHOTS / 'bug-report-dialog-moved.png'))
        print(f'OK   окно двигается за заголовок: y {round(dialog_box["y"])} → {round(moved["y"])}')

        # 2. Отправка: тело жалобы такое, какого ждёт сервер.
        page.fill('[data-bug-message]', 'Не сохраняется погрузка на линии')
        page.click('[data-bug-send]')
        # Ждём, пока окно закроется: отправка асинхронная, и без ожидания
        # следующее открытие наткнулось бы на ещё идущую отправку.
        page.wait_for_function("() => document.querySelector('.bug-report-dialog').open === false")
        assert sent, 'жалоба не ушла'
        body = sent[-1]
        assert body['reportId'].startswith('bug_') and len(body['reportId']) == 36, body['reportId']
        assert body['kind'] == 'complaint'
        assert body['screen'] == 'line', body['screen']
        assert body['message'] == 'Не сохраняется погрузка на линии'
        # Поля «Что вы ожидали?» в окне больше нет: договор с сервером оставляет
        # поле, поэтому оно уходит пустым.
        assert body['expected'] == '', body['expected']
        tech = body['tech']
        assert tech['version'] == RELEASE_VERSION, tech.get('version')
        assert tech['build'] and len(tech['build']) == 16, tech.get('build')
        assert tech['channel'] == 'working-test'
        assert isinstance(tech['console'], list) and isinstance(tech['net'], list)
        print(f'OK   жалоба уходит с экраном, версией {RELEASE_VERSION}, сборкой и журналом')

        # 2.1. Жалоба №17 (1.17.30): с экрана «Чат» жалоба не отправлялась — сервер
        # отвечал 400 invalid-bug-report («Проверьте текст сообщения»), потому что
        # экрана chat не было в его списке SCREENS. Экран берётся из id вкладки,
        # поэтому проверяем отправку с каждой вкладки, где живёт кнопка 🐞.
        tabs = page.evaluate("() => Array.from(document.querySelectorAll('.tab-content'))"
                             ".map(t => t.id.replace(/^tab-/, ''))")
        assert 'chat' in tabs, tabs
        # Плавающая иконка чата стоит по умолчанию в правом нижнем углу — ровно
        # над кнопкой 🐞 (48 px против 44 px, z-index 10070 против 10060), и
        # перехватывает нажатие. Это отдельное оформление, а не эта жалоба:
        # уводим иконку пальцем, как это делает человек, и проверяем отправку.
        bubble = page.locator('#chatBubble').bounding_box()
        if bubble:
            page.mouse.move(bubble['x'] + 24, bubble['y'] + 24)
            page.mouse.down()
            page.mouse.move(60, 300, steps=8)
            page.mouse.up()
            page.wait_for_timeout(200)
        for tab in tabs:
            page.evaluate("""(tab) => {
              document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
              document.getElementById('tab-' + tab).classList.add('active');
            }""", tab)
            before = len(sent)
            page.click('#bugReportButton')
            page.wait_for_function("() => document.querySelector('.bug-report-dialog').open === true")
            page.fill('[data-bug-message]', f'Жалоба с экрана {tab}: кнопка 🐞 не отправляет')
            page.click('[data-bug-send]')
            page.wait_for_function("() => document.querySelector('.bug-report-dialog').open === false")
            assert len(sent) == before + 1, f'жалоба с экрана {tab} не ушла'
            body = sent[-1]
            assert body['screen'] in SERVER_SCREENS, \
                f'экран {body["screen"]} сервер не принимает (400 invalid-bug-report)'
            if tab == 'chat':
                assert body['screen'] == 'chat', body['screen']
        print(f'OK   жалоба уходит со всех вкладок ({", ".join(tabs)}), включая «Чат»')
        page.evaluate("""() => {
          document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
          document.getElementById('tab-line').classList.add('active');
        }""")

        # 3. Без сети жалоба ждёт в телефоне.
        context.set_offline(True)
        net['offline'] = True
        page.wait_for_function("() => navigator.onLine === false")
        before = len(sent)
        page.click('#bugReportButton')
        page.wait_for_function("() => document.querySelector('.bug-report-dialog').open === true")
        page.fill('[data-bug-message]', 'Офлайн жалоба про линию')
        page.click('[data-bug-send]')
        page.wait_for_function("() => JSON.parse(localStorage.getItem('samsval.bugReports.queue.v1') || '[]').length === 1")
        queue = page.evaluate("() => JSON.parse(localStorage.getItem('samsval.bugReports.queue.v1') || '[]')")
        assert queue[0]['message'] == 'Офлайн жалоба про линию', queue
        assert len(sent) == before, 'без сети жалоба не должна уходить'
        assert queue[0]['reportId'].startswith('bug_'), 'у отложенной жалобы должен быть свой номер'
        print('OK   без сети жалоба осталась в очереди телефона')
        context.set_offline(False)
        net['offline'] = False
        page.evaluate("() => window.dispatchEvent(new Event('online'))")
        page.wait_for_function("() => JSON.parse(localStorage.getItem('samsval.bugReports.queue.v1') || '[]').length === 0")
        assert sent[-1]['message'] == 'Офлайн жалоба про линию', sent[-1]
        assert sent[-1]['reportId'] == queue[0]['reportId'], 'из очереди ушла не та жалоба'
        print('OK   при восстановлении связи очередь ушла сама')

        # 4. Кнопка в окне ошибки.
        page.evaluate("() => showErrorPanel('Прибытие уже изменено другим оператором')")
        page.wait_for_selector('#errorPanel')
        assert page.locator('.error-panel-send').is_visible(), 'в окне ошибки нет «Отправить разработчику»'
        page.screenshot(path=str(SHOTS / 'bug-report-error-panel.png'))
        before = len(sent)
        page.click('.error-panel-send')
        page.wait_for_function(f"() => {before} + 1 === {before + 1} && true")
        page.wait_for_timeout(500)
        assert len(sent) == before + 1, 'отчёт об ошибке не ушёл'
        assert sent[-1]['kind'] == 'error', sent[-1]['kind']
        assert 'Прибытие уже изменено' in sent[-1]['message'], sent[-1]['message']
        print('OK   «Отправить разработчику» отправляет сбой приложения (kind=error)')

        # 5. Админский раздел «Жалобы».
        # Вкладку «Админ» открываем напрямую: лобби в этом прогоне не начато, и
        # switchTab('admin') честно отказывает. Проверяем сам раздел жалоб.
        page.evaluate("""() => {
          document.getElementById('authOverlay').style.display = 'none';
          document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
          document.getElementById('tab-admin').classList.add('active');
          switchAdminTab('bugs', document.querySelector('[onclick*=\"bugs\"]'));
        }""")
        page.wait_for_function("() => document.querySelectorAll('.bug-admin-item').length === 2")
        page.wait_for_timeout(300)
        page.evaluate("() => document.querySelector('.bug-admin-item__head').click()")
        text = page.locator('#bugAdminRoot').inner_text()
        assert 'Проверка работает' in text, text[:300]
        assert 'Иван Петров' in text and 'Пётр Админов' in text, 'нет автора и пригласившего'
        assert 'Нажал «Погрузку»' in text, 'нет текста жалобы'
        assert 'подтверждается' in text, 'нет вердикта'
        # Категории (решение владельца 02.12.2026): метка у записи, отдельный
        # ряд фильтров и запрос к серверу с выбранным фильтром.
        assert 'критическая ошибка' in text, 'нет метки категории'
        chips = page.evaluate("() => Array.from(document.querySelectorAll('[data-bug-category]'))"
                              ".map(e => e.dataset.bugCategory)")
        assert chips == ['all', 'bug', 'suggestion', 'critical', 'none'], chips
        page.evaluate("() => document.querySelector('[data-bug-category=\"critical\"]').click()")
        page.wait_for_timeout(800)
        assert any('category=critical' in url for url in gets), gets[-3:]
        print('OK   категории: метка у жалобы, ряд фильтров, запрос с category=critical')
        page.wait_for_timeout(300)
        details = page.locator('#bugAdminRoot').inner_text()
        assert 'версия' in details and 'нейросеть' in details, 'нет шагов проверки'
        assert 'Проверить блокировку' in details, 'нет следующего шага'
        # Понимание по карте приложения (решение владельца 02.12.2026): элемент,
        # суть и уверенность разбора видны в карточке.
        assert 'Счётчик «Люди онлайн»' in details, 'нет элемента приложения'
        assert 'счётчик считает сессии' in details, 'нет сути проблемы'
        assert 'Уверенность разбора: 80%' in details, 'нет уверенности разбора'
        page.screenshot(path=str(SHOTS / 'bug-report-admin.png'), full_page=True)
        badge = page.evaluate("() => { const b = document.getElementById('navAdminBadge'); return b ? [b.style.display, b.textContent] : null; }")
        assert badge and badge[0] == 'block' and int(badge[1]) >= 2, badge
        print('OK   раздел «Жалобы»: служба, автор, вердикт, шаги, значок админа')

        # 6. Путь работы (решение владельца 02.12.2026): вердикт проверяющего
        # сверху, что подготовлено, решение владельца и кнопки по стадии.
        card = page.locator('#bugAdminRoot').inner_text()
        assert 'Вердикт проверки' in card, 'нет блока вердикта'
        assert 'Что подготовлено' in card, 'нет блока «что подготовлено»'
        assert 'Повторная погрузка больше не проходит' in card, 'нет итога работы'
        assert '1.17.13' in card, 'нет версии подготовленного исправления'
        assert 'Решение:' in card and 'Запустить' in card, card[:400]
        # Монет больше нет.
        assert 'монет' not in card.lower(), 'в админке остались монеты'
        buttons = page.evaluate("() => Array.from(document.querySelectorAll('[data-bug-action]'))"
                                ".map(e => e.dataset.bugAction)")
        assert 'release' in buttons and 'rework' in buttons, buttons
        assert 'launch' not in buttons, 'готовую жалобу нельзя «Запустить» заново'
        print(f'OK   путь работы: вердикт, подготовленное, решение и кнопки {buttons}')

        # 7. «Выпустить» спрашивает подтверждение и уходит операцией bug.release.
        ops = []
        page.on('request', lambda r: ops.append(json.loads(r.post_data or '{}'))
                if '/api/v1/bugs/operations' in r.url else None)
        page.evaluate("() => { window.appConfirm = async () => true; }")
        page.evaluate("() => document.querySelector('[data-bug-action=\"release\"]').click()")
        page.wait_for_function("() => true")
        page.wait_for_timeout(800)
        assert ops and ops[-1].get('type') == 'bug.release', ops
        assert ops[-1].get('reportId') == REPORT['report_id'], ops[-1]
        assert str(ops[-1].get('id', '')).startswith('bugop_'), ops[-1]
        print('OK   «Выпустить» уходит операцией bug.release с номером нажатия')

        # 8. Архив: отдельный пункт списка со счётчиком, закрытая жалоба и
        # кнопка «Вернуть».
        page.select_option('[data-bug-filter-select]', 'archive')
        page.wait_for_timeout(800)
        assert any('status=archive' in url for url in gets), gets[-3:]
        archived = page.locator('#bugAdminRoot').inner_text()
        assert 'Архив' in archived, 'нет пункта архива'
        # Раскрываем именно закрытую жалобу: у неё в заголовке её текст.
        page.locator('.bug-admin-item__head', has_text='Старая жалоба').click()
        page.wait_for_timeout(300)
        archived_card = page.locator('#bugAdminRoot').inner_text()
        assert 'вернуть можно' in archived_card, archived_card[:400]
        assert 'сделано в 1.17.12' in archived_card, 'нет замечания при закрытии'
        # Кнопка «Вернуть» есть только у закрытой жалобы — ровно одна на список,
        # даже если рядом в списке лежит открытая.
        restore = page.evaluate("() => Array.from(document.querySelectorAll('[data-bug-action=\"restore\"]')).length")
        assert restore == 1, restore
        page.screenshot(path=str(SHOTS / 'bug-report-archive.png'), full_page=True)
        print('OK   архив: отдельный пункт со счётчиком, закрытая жалоба и кнопка «Вернуть»')

        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth'), 'горизонтальная прокрутка'
        assert not errors, errors
        browser.close()
    print('ИТОГ: OK — кнопка 🐞, окно ошибки и раздел «Жалобы» проверены в браузере')


if __name__ == '__main__':
    main()
