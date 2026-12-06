#!/usr/bin/env python3
"""Браузерная проверка жалоб об ошибке (кнопка 🐞, договор docs/bug-report-20261201.md).

Проверяем собранную страницу канала (index-working-test.html) в Chromium
393×852: кнопка видна администратору, окно открывается маленьким и двигается
за заголовок (жалоба №12), жалоба уходит тем телом, которое ждёт сервер
(экран, версия, сборка, журнал), без сети жалоба ложится в очередь телефона, в
окне ошибки есть «Сообщить о проблеме», а раздел админки «🐞 Жалобы»
показывает состояние службы, счётчики, категорию, вердикт и шаги проверки.

Сеть подменена: настоящий сервер не нужен, все запросы к /api/v1/bugs
перехватываются. Снимки — /tmp/opencode/shots/.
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

# Версия берётся из оболочки, а не пишется в тесте: иначе каждый выпуск
# падал бы с «ожидли 1.17.11» там, где всё в порядке.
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

# Свежая жалоба и жалоба в работе: на сводке это отдельные секции, а в полном
# списке — обычные карточки. Нужны для массового выбора и частичного ответа.
NEW = dict(REPORT, report_id='bug_' + 'd4' * 16, number=9, status='new',
           message='Новая жалоба: не открывается журнал смены', category='bug',
           diagnosis=None, candidate=None, decision=None, work_state=None)
NEW2 = dict(NEW, report_id='bug_' + 'b8' * 16, number=8,
            message='Ещё одна новая жалоба: не видно смену')
WORKING = dict(REPORT, report_id='bug_' + 'e5' * 16, number=10, status='working',
               message='В работе: строка состояния перекрывает кнопки', category='bug',
               candidate=None, decision=None, work_state='running')
# Жалоба №17 (04.12.2026): исправление готово и выпущено в живой канал, но
# отметки о публикации нет — такая жалоба обязана быть видна в «Ждут выпуска»
# и попадать в верхнюю плашку, а не теряться.
RELEASED = dict(REPORT, report_id='bug_' + '9f' * 16, number=14, status='released',
                message='Исправлено: кнопка «Погрузка» больше не дублирует отметку',
                category='bug', candidate=None, decision=None, work_state='done')

QUARANTINE = {
    'counts': {'quarantined': 1, 'recovered': 1},
    'items': [
        {'reportId': 'bug_' + 'f6' * 16, 'number': 12, 'state': 'quarantined',
         'reason': 'пустое сообщение', 'source': 'auto',
         'originalMessage': 'шум без текста', 'repeat_count': 3},
        {'reportId': 'bug_' + 'a7' * 16, 'number': 13, 'state': 'recovered',
         'reason': 'ложное срабатывание', 'source': 'manual',
         'originalMessage': 'уже возвращено в работу', 'repeat_count': 1},
    ],
}

SERVICE_RUNNING = {'paused': False, 'pausedAt': None, 'pausedBy': None, 'note': None}
SERVICE_PAUSED = {'paused': True, 'pausedAt': 1796167200000, 'pausedBy': 'Админ', 'note': None}

LIST = {
    'format': 'samosval-bugs', 'version': 1, 'source': 'ubuntu',
    'worker': {'alive': True, 'lastRunAt': 1796159000000, 'note': None},
    'counts': {'new': 2, 'mulling': 0, 'checking': 0, 'checked': 0, 'analysis': 0, 'working': 1,
               'ready': 1, 'released': 1, 'archived': 1, 'archive': 1},
    'categories': {'bug': 6, 'suggestion': 3, 'critical': 2, 'none': 0},
    # Авторитетные счётчики Task 5: сводка берёт числа отсюда, а не считает
    # строки текущей страницы.
    'counters': {'unique': 6, 'human': 4, 'auto': 2, 'new': 2, 'quarantined': 1},
    'reports': [REPORT, NEW, NEW2, WORKING, RELEASED, ARCHIVED],
    'stats': {'total': 6, 'confirmed': 5, 'working': 1, 'waiting': 1, 'released': 2, 'archived': 1,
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
    # Состояние службы и массовых решений: ответы меняются по ходу прогона.
    state = {'service': dict(SERVICE_RUNNING), 'pause_fail': False,
             'bulk_calls': [], 'operations': []}

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, chromium_sandbox=False)
        context = browser.new_context(viewport={'width': 393, 'height': 852}, is_mobile=True, has_touch=True)
        page = context.new_page()
        errors = []
        failed = []
        bad_status = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.on('requestfailed', lambda r: failed.append(
            {'url': r.url, 'reason': r.failure}))
        page.on('response', lambda r: bad_status.append(
            {'url': r.url, 'status': r.status}) if r.status >= 400 else None)

        def handle(route, request):
            if request.url.startswith(origin):
                return route.continue_()
            if net['offline']:
                return route.abort('internetdisconnected')
            if '/api/v1/bugs/operations' in request.url:
                try:
                    state['operations'].append(json.loads(request.post_data or '{}'))
                except ValueError:
                    state['operations'].append({})
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'outcome': 'confirmed'}))
            if '/api/v1/bugs/bulk' in request.url and request.method == 'POST':
                body = json.loads(request.post_data or '{}')
                state['bulk_calls'].append(body)
                ids = list(body.get('reportIds') or [])
                if len(state['bulk_calls']) == 1 and len(ids) > 1:
                    accepted, rejected = ids[:1], ids[1:]
                    outcome = 'partial'
                else:
                    accepted, rejected = ids, []
                    outcome = 'done'
                results = ([{'reportId': i, 'outcome': 'accepted'} for i in accepted] +
                           [{'reportId': i, 'outcome': 'rejected', 'code': 'bug-report-wrong-status'}
                            for i in rejected])
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'outcome': outcome, 'accepted': accepted,
                                                      'rejected': rejected, 'results': results}))
            if '/api/v1/bugs/batches' in request.url and request.method == 'GET':
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'batches': [], 'pending': []}))
            if '/api/v1/bugs/quarantine' in request.url and request.method == 'GET':
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps(QUARANTINE))
            if '/api/v1/bugs/plan' in request.url and request.method == 'GET':
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'counts': {}, 'items': []}))
            if '/api/v1/bugs/service/pause' in request.url and request.method == 'POST':
                if state['pause_fail']:
                    return route.fulfill(status=500, content_type='application/json',
                                         body=json.dumps({'error': 'server-error'}))
                # Задержка заметно больше одного кадра: пока ответа нет, кнопка
                # обязана быть выключена и подписана «переключаю…». На 350 мс
                # под нагрузкой ответ успевал прийти до проверки, и тест падал
                # не на дефекте, а на гонке.
                time.sleep(1.2)
                state['service'] = dict(SERVICE_PAUSED)
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps(state['service']))
            if '/api/v1/bugs/service/play' in request.url and request.method == 'POST':
                state['service'] = dict(SERVICE_RUNNING)
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps(state['service']))
            if '/api/v1/bugs/service' in request.url and request.method == 'GET':
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps(state['service']))
            if '/api/v1/bugs' in request.url:
                if request.method == 'GET':
                    gets.append(request.url)
                    return route.fulfill(status=200, content_type='application/json', body=json.dumps(LIST))
                sent.append(json.loads(request.post_data or '{}'))
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'reportId': json.loads(request.post_data or '{}').get('reportId'),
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
        # Жалоба №47 (04.12.2026): галочки техданных больше нет — они уходят
        # всегда. Вместо неё «Скриншот» и «Указать на объект», а второй
        # «Отмены» внизу нет: окно закрывает верхняя «Закрыть».
        assert page.locator('[data-bug-tech]').count() == 0, 'галочка техданных осталась в окне'
        assert page.locator('[data-bug-shot]').is_visible(), 'нет кнопки «Скриншот»'
        assert page.locator('[data-bug-mark]').is_visible(), 'нет кнопки «Указать на объект»'
        assert page.locator('.bug-report-actions [data-bug-cancel]').count() == 0, \
            'внизу осталась вторая кнопка «Отмена»'
        # Жалоба №57 (05.12.2026): надпись «Закрыть» заменил красный квадрат-
        # крестик. Имя для чтения с экрана осталось прежним.
        close_btn = page.locator('.bug-report-head [data-bug-cancel]')
        assert close_btn.get_attribute('aria-label') == 'Закрыть', 'сверху нет кнопки «Закрыть»'
        assert close_btn.inner_text().strip() == '✕', 'закрытие не крестик: ' + close_btn.inner_text()
        close_box = close_btn.bounding_box()
        assert close_box['width'] <= 32 and close_box['height'] <= 32, \
            f'крестик слишком большой: {close_box["width"]}×{close_box["height"]}'
        # Кнопки снимка и разметки — маленькие значки в той же шапке.
        for sel, name in (('[data-bug-shot]', 'Скриншот'), ('[data-bug-mark]', 'Указать на объект')):
            icon = page.locator('.bug-report-head ' + sel)
            assert icon.count() == 1, f'{name}: кнопка не в шапке окна'
            assert icon.get_attribute('aria-label') == name, f'{name}: нет имени для чтения с экрана'
            box = icon.bounding_box()
            assert box['width'] <= 32 and box['height'] <= 32, \
                f'{name}: значок слишком большой {box["width"]}×{box["height"]}'
            assert len(icon.inner_text().strip()) <= 4, f'{name}: осталась надпись вместо значка'
        assert page.locator('.bug-report-shotbar').count() == 0, 'отдельный ряд кнопок снизу остался'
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

        # 1.0. Скриншот жалобы (жалобы №54 и №59, 05.12.2026). На экране
        # «Линия» в смене видна активная вкладка смены (.shift-tab.is-active), а
        # её фон — современный смешанный цвет (color-mix). html2canvas внутри
        # html2pdf такие цвета не разбирает и бросает весь снимок. Поэтому
        # «скриншот не снимается на всех экранах, кроме админки»: в админке
        # вкладка смены скрыта, и снимок проходил. Здесь ставим НАСТОЯЩИЙ
        # элемент с настоящим классом — иначе проверка ничего не ловит.
        bg = page.evaluate("""() => {
          const tabs = document.createElement('div');
          tabs.className = 'shift-tabs';
          tabs.style.cssText = 'display:flex;gap:6px;padding:6px;';
          tabs.innerHTML = '<button class="shift-tab is-active" style="padding:6px 10px">Ночная смена</button>';
          document.getElementById('tab-line').prepend(tabs);
          return getComputedStyle(tabs.firstChild).backgroundColor;
        }""")
        assert 'color(' in bg, 'вкладка смены перестала быть смешанным цветом: ' + bg
        page.click('[data-bug-shot]')
        page.wait_for_function("() => { const n = document.querySelector('[data-bug-shot-note]');"
                               " return n && n.textContent.trim() === 'снимок экрана'; }", timeout=30000)
        shot_src = page.evaluate("() => { const i = document.querySelector('[data-bug-shot-img]');"
                                 " return i ? String(i.getAttribute('src') || '') : ''; }")
        assert shot_src.startswith('data:image/jpeg;base64,'), \
            'снимок не получен: ' + shot_src[:80]
        assert len(shot_src) > 1000, 'снимок подозрительно пустой: ' + str(len(shot_src))
        preview = page.locator('[data-bug-shot-preview]')
        assert preview.is_visible(), 'предпросмотр снимка не показан'
        page.screenshot(path=str(SHOTS / 'bug-report-shot.png'))
        print(f'OK   скриншот жалобы на экране с color-mix: {len(shot_src)} символов, предпросмотр виден')

        # 1.0.1. Жалоба №68: нажатие на миниатюру открывает снимок на весь экран.
        page.click('[data-bug-shot-img]')
        page.wait_for_selector('.bug-report-shot-view', timeout=3000)
        view = page.evaluate("""() => {
          const img = document.querySelector('.bug-report-shot-view__image');
          const thumb = document.querySelector('[data-bug-shot-img]');
          return {shown: Boolean(img), same: Boolean(img) && Boolean(thumb) && img.src === thumb.src,
                  len: img ? img.src.length : 0};
        }""")
        assert view['shown'] and view['same'] and view['len'] > 1000, \
            'просмотр показывает не тот снимок: %s' % view
        page.screenshot(path=str(SHOTS / 'bug-report-shot-full.png'))
        page.click('.bug-report-shot-view__close')
        page.wait_for_timeout(200)
        assert page.locator('.bug-report-shot-view').count() == 0, 'просмотр не закрылся крестиком'
        print('OK   №68: миниатюра открывает снимок на весь экран и закрывается')

        # 1.1. Окно двигается за заголовок — чтобы, пока говоришь, видеть экран.
        # Тянем за заголовок: справа в шапке теперь значки, и нажатие на них
        # не должно двигать окно (жалоба №57).
        head = page.locator('.bug-report-title').bounding_box()
        page.mouse.move(head['x'] + 20, head['y'] + head['height'] / 2)
        page.mouse.down()
        page.mouse.move(head['x'] + 20, head['y'] + head['height'] / 2 + 120, steps=10)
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
        # Жалоба №79 (05.12.2026): кнопка называется «Сообщить о проблеме», в окне
        # есть подсказка, а кнопки стоят в один ряд (не разъезжаются по строкам).
        page.evaluate("() => showErrorPanel('Прибытие уже изменено другим оператором')")
        page.wait_for_selector('#errorPanel')
        assert page.locator('.error-panel-send').is_visible(), 'в окне ошибки нет «Сообщить о проблеме»'
        send_text = page.locator('.error-panel-send').inner_text()
        assert 'Сообщить о проблеме' in send_text, 'кнопка называется «Сообщить о проблеме»: ' + send_text
        hint = page.locator('.error-panel-hint')
        assert hint.is_visible(), 'в окне ошибки нет подсказки'
        assert 'Сообщить о проблеме' in hint.inner_text(), 'подсказка не называет кнопку: ' + hint.inner_text()
        actions = page.evaluate("() => { const a = document.querySelector('.error-panel-actions'); return getComputedStyle(a).flexWrap; }")
        assert actions == 'nowrap', 'кнопки окна разъезжаются по строкам: ' + actions
        page.screenshot(path=str(SHOTS / 'bug-report-error-panel.png'))
        before = len(sent)
        page.click('.error-panel-send')
        page.wait_for_function(f"() => {before} + 1 === {before + 1} && true")
        page.wait_for_timeout(500)
        assert len(sent) == before + 1, 'отчёт об ошибке не ушёл'
        assert sent[-1]['kind'] == 'error', sent[-1]['kind']
        assert 'Прибытие уже изменено' in sent[-1]['message'], sent[-1]['message']
        print('OK   «Сообщить о проблеме» отправляет сбой приложения (kind=error)')

        # 5. Админский раздел «Жалобы»: сначала сводка. Проверяем счётчики,
        # секции, шум и общую строку — это новая разметка дашборда.
        # Жалоба №33 (04.12.2026): при открытии «Админ» первым разделом идут
        # «Жалобы», и подраздел включается сам, без ручного вызова.
        page.evaluate("""() => {
          document.getElementById('authOverlay').style.display = 'none';
          switchTab('admin', document.getElementById('nav-admin'));
        }""")
        page.wait_for_selector('.bug-dashboard')
        first_tab = page.evaluate("""() => {
          const b = document.querySelector('.admin-tab-btn');
          return [b.textContent.trim(), b.classList.contains('active'), b.dataset.adminTab,
                  document.getElementById('admin-sub-bugs').classList.contains('active')];
        }""")
        assert first_tab == ['🐞 Жалобы', True, 'bugs', True], first_tab
        print('OK   «Админ» открывается на разделе «Жалобы»')
        page.evaluate("""() => {
          document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
          document.getElementById('tab-admin').classList.add('active');
          switchAdminTab('bugs', document.querySelector('[onclick*=\"bugs\"]'));
        }""")
        page.wait_for_selector('.bug-dashboard')
        page.wait_for_timeout(300)
        dash = page.locator('#bugAdminRoot').inner_text()
        assert 'Сводка жалоб' in dash, dash[:400]
        assert 'Проверка работает' in dash, 'нет состояния службы проверки: ' + dash[:400]
        assert 'Служба жалоб работает' in dash, 'нет состояния службы жалоб: ' + dash[:400]
        # Жалоба №29 (04.12.2026): числа сводки — один компактный блок чипов.
        counters = page.evaluate("""() => Array.from(document.querySelectorAll('.bug-dash-chips .bug-dash-chip'))
          .map(e => [e.querySelector('b').textContent.trim(), e.lastChild.textContent.trim()])""")
        assert counters[:4] == [['6', 'уникальных'], ['4', 'от людей'], ['2', 'авто'], ['2', 'новые']], counters
        # Жалоба №42 (04.12.2026): сводка — один список карточек без секций.
        # Карточки идут по ходу работы: решение → разбор → работа → выпуск.
        cards = page.evaluate("""() => Array.from(document.querySelectorAll('.bug-dash-list .bug-admin-item'))
          .map(e => [e.querySelector('.bug-admin-item__num').textContent.trim(),
                     e.querySelector('.bug-admin-status').className.replace('bug-admin-status is-', '')])""")
        assert cards == [['№7', 'ready'], ['№9', 'new'], ['№8', 'new'],
                         ['№10', 'working'], ['№14', 'released']], cards
        noise = page.evaluate("""() => {
          const box = document.querySelector('.bug-dash-noise');
          return {count: box.querySelector('.bug-dash-noise__count').textContent.trim(),
                  known: box.dataset.dashNoise};
        }""")
        assert noise == {'count': '1', 'known': '1'}, noise
        assert 'В работе сейчас: 5' in dash, 'нет строки «в работе сейчас»: ' + dash[-300:]
        # Жалоба №29 (04.12.2026): пустой панели выбора на экране нет — она
        # появляется только когда отмечена хоть одна жалоба (ниже, шаг 10).
        assert page.locator('[data-bug-bulk]').count() == 0, 'пустая панель выбора висит на экране'
        # Жалоба №17 (04.12.2026): ждущие выпуска видны сверху сводки, с одной
        # кнопкой выпуска. Жалоба №18: итерации, план и статистика — тоже здесь.
        alert = page.locator('.bug-release-alert')
        assert alert.count() == 1, 'нет верхней плашки «Ждут выпуска»'
        alert_text = alert.inner_text()
        assert 'Ждут выпуска: 2' in alert_text, alert_text
        assert alert.locator('[data-bug-release-all]').count() == 1, 'нет кнопки «Выпустить»'
        assert 'Выпустить · 1' in alert_text, alert_text
        assert page.locator('[data-bug-summary]').count() == 1, 'числа сводки — один блок'
        assert page.locator('.bug-dash-chips .bug-dash-chip').count() >= 9, 'все счётчики в одном блоке'
        assert page.locator('[data-bug-category="plan"]').count() == 1, 'план недоступен из сводки'
        # Жалобы №35, №38, №77: «Ход работы» живёт в верхнем блоке запуска
        # таймлайном последних событий, а не бегущей строкой и не ниже.
        live = page.locator('.bug-pack .bug-pack__timeline')
        assert live.count() == 1, 'таймлайна «Ход работы» нет в блоке запуска'
        assert 'Ход работы' in live.inner_text(), live.inner_text()
        assert page.locator('.bug-dash-live').count() == 0, 'строка хода работы дублируется ниже'
        # Жалоба №40 (04.12.2026): плитки сводки идут одной прокручиваемой строкой.
        chips_style = page.evaluate("""() => {
          const s = getComputedStyle(document.querySelector('.bug-dash-chips'));
          return [s.flexWrap, s.overflowX];
        }""")
        assert chips_style == ['nowrap', 'auto'], chips_style
        page.screenshot(path=str(SHOTS / 'bug-dashboard-summary.png'), full_page=True)
        print('OK   сводка: счётчики 6/4/2/2 в одном блоке, карточки 7/9/8/10/14 по статусам, '
              'шум 1, «в работе сейчас: 5», плашка «Ждут выпуска: 2» с кнопкой')

        # 5.0. Жалоба №18 (04.12.2026): «План на будущее» открывается прямо из
        # сводки, и возврат ведёт обратно в неё же, а не в старый список.
        page.click('[data-bug-category="plan"]')
        page.wait_for_selector('.bug-plan-card')
        assert 'ПЛАН НА БУДУЩЕЕ' in page.locator('.bug-plan-card').inner_text()
        page.click('[data-bug-plan-back]')
        page.wait_for_selector('.bug-dashboard')
        print('OK   «План на будущее» открывается из сводки и возвращает в неё')

        # 5.1. Жалобы №34, №36, №37, №39 (04.12.2026): карточка раскрывается
        # прямо в сводке. Метки категории и статуса — сверху карточки, чекбокс
        # выбора — внутри неё рядом с номером, техника — под «Подробнее».
        head = page.locator('[data-bug-toggle="%s"]' % REPORT['report_id'])
        assert head.count() == 1, 'карточки жалобы нет в сводке'
        parts = page.evaluate("""(id) => {
          const head = document.querySelector('[data-bug-toggle="' + id + '"]');
          const card = head.closest('.bug-admin-item');
          const top = card.querySelector('.bug-admin-item__top');
          return {head: (top ? top.innerText + ' ' : '') + head.innerText,
                  top: top ? top.innerText : '',
                  select: card.querySelectorAll('.bug-admin-item__top [data-bug-select]').length,
                  outer: card.querySelectorAll('.bug-dash-item--card').length};
        }""", REPORT['report_id'])
        assert '№7' in parts['head'], parts['head']
        assert 'ждёт решения' in parts['top'], parts['top']
        assert 'критическая ошибка' in parts['top'], 'нет метки категории в верхней полосе'
        assert parts['select'] == 1, 'чекбокс выбора не внутри карточки'
        assert parts['outer'] == 0, 'карточка всё ещё за внешней обёрткой выбора'
        head.click()
        page.wait_for_selector('.bug-admin-item__body')
        assert page.locator('.bug-dashboard').count() == 1, 'открылся второй экран вместо карточки'
        body = page.locator('.bug-admin-item__body').inner_text()
        assert 'Иван Петров' in body and 'Пётр Админов' in body, 'нет автора и пригласившего'
        assert 'Нажал «Погрузку»' in body, 'нет текста жалобы'
        assert body.index('Вердикт проверки') < body.index('Нажал «Погрузку»'), 'оригинал выше вердикта'
        assert page.locator('details.bug-admin-more > summary').inner_text() == 'Подробнее'
        print('OK   карточка раскрывается в сводке: метки сверху, чекбокс внутри, техника под «Подробнее»')
        # Полный список с фильтрами остаётся отдельной кнопкой.
        page.click('[data-dash-list]')
        page.wait_for_selector('[data-bug-category="critical"]')
        # Категории (решение владельца 02.12.2026): метка у записи, отдельный
        # ряд фильтров и запрос к серверу с выбранным фильтром.
        chips = page.evaluate("() => Array.from(document.querySelectorAll('[data-bug-category]'))"
                              ".map(e => e.dataset.bugCategory)")
        assert chips == ['all', 'bug', 'suggestion', 'critical', 'none', 'plan'], chips
        page.evaluate("() => document.querySelector('[data-bug-category=\"critical\"]').click()")
        page.wait_for_timeout(800)
        assert any('category=critical' in url for url in gets), gets[-3:]
        print('OK   полный список открывается кнопкой; категории: фильтр, category=critical')
        page.wait_for_timeout(300)
        # Жалоба №39 (04.12.2026): шаги и техника спрятаны под «Подробнее» —
        # раскрываем спойлер, как это сделает владелец.
        page.locator('details.bug-admin-more > summary').first.click()
        page.wait_for_timeout(100)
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
        # Ждём именно запрос архива, а не фиксированную паузу: под нагрузкой
        # 800 мс не хватало, и тест падал не на дефекте, а на гонке.
        for _ in range(25):
            if any('status=archive' in url for url in gets):
                break
            page.wait_for_timeout(200)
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

        # 9. Пауза службы: пока ответа нет, кнопка выключена и подписана
        # «переключаю…»; после ответа состояние берётся с сервера. Ошибка не
        # переключает видимое состояние.
        page.click('[data-bug-dashboard-back]')
        page.wait_for_selector('.bug-dashboard')
        page.wait_for_selector('[data-bug-service-pause]')
        page.click('[data-bug-service-pause]')
        # Пока ответа нет — кнопка выключена и подписана «переключаю…».
        # Подпись «переключаю…» и выключенная кнопка проверяются одним
        # ожиданием: иначе между двумя запросами ответ мока успевал прийти.
        page.wait_for_function("""() => {
          const box = document.querySelector('[data-bug-service]');
          const b = document.querySelector('[data-bug-service-pause]');
          return !!box && box.textContent.includes('переключаю') && !!b && b.disabled;
        }""", timeout=3000)
        page.wait_for_selector('[data-bug-service-play]', timeout=5000)
        assert 'остановлена' in page.locator('[data-bug-service]').inner_text(), 'пауза не показана'
        page.screenshot(path=str(SHOTS / 'bug-dashboard-paused.png'))
        page.click('[data-bug-service-play]')
        page.wait_for_selector('[data-bug-service-pause]', timeout=5000)
        assert 'работает' in page.locator('[data-bug-service]').inner_text(), 'после Play служба не работает'
        state['pause_fail'] = True
        page.click('[data-bug-service-pause]')
        page.wait_for_timeout(900)
        service_text = page.locator('[data-bug-service]').inner_text()
        assert 'работает' in service_text and 'остановлена' not in service_text, \
            'ошибка переключила видимое состояние: ' + service_text
        assert page.locator('[data-bug-service-play]').count() == 0, 'после ошибки появился Play'
        state['pause_fail'] = False
        page.evaluate("() => { const p = document.getElementById('errorPanel'); if (p) p.remove(); }")
        print('OK   пауза: кнопка блокируется, ошибка не переключает состояние, Play возвращает работу')

        # 10. Массовый выбор: «выбрать все» одно на весь список (жалоба №42),
        # выпущенные в работу не берутся, счётчик, «Отклонить» без причины не
        # отправляется, частичный результат и повтор только отклонённых.
        page.check('[data-bug-select-all="all"]')
        page.wait_for_function("() => document.querySelector('[data-bug-bulk-count]').textContent === 'Выбрано: 4'")
        assert page.is_checked('[data-bug-select="%s"]' % REPORT['report_id'])
        assert page.is_checked('[data-bug-select="%s"]' % NEW['report_id'])
        assert page.is_checked('[data-bug-select="%s"]' % WORKING['report_id'])
        assert page.locator('[data-bug-select="%s"]' % RELEASED['report_id']).count() == 0, \
            'у выпущенной жалобы чекбокса нет'
        page.click('[data-bug-select-clear]')
        page.check('[data-bug-select="%s"]' % REPORT['report_id'])
        page.check('[data-bug-select="%s"]' % NEW['report_id'])
        page.wait_for_function("() => document.querySelector('[data-bug-bulk-count]').textContent === 'Выбрано: 2'")
        page.click('[data-bug-bulk-run="reject"]')
        page.wait_for_selector('[data-bug-bulk-modal]')
        modal = page.locator('[data-bug-bulk-modal]').inner_text()
        assert 'Отклонить 2 жалобы' in modal, modal[:400]
        assert 'уйдут в архив' in modal, 'нет точного последствия: ' + modal[:400]
        assert not state['bulk_calls'], 'причина ещё не введена, а запрос уже ушёл'
        page.screenshot(path=str(SHOTS / 'bug-dashboard-bulk-reason.png'))
        page.click('[data-bug-bulk-reason-ok]')
        page.wait_for_selector('.bug-bulk-modal__error')
        assert 'Причина обязательна' in page.locator('.bug-bulk-modal__error').inner_text()
        assert not state['bulk_calls'], 'пустая причина отправила запрос'
        page.fill('[data-bug-bulk-reason]', 'не баг')
        page.click('[data-bug-bulk-reason-ok]')
        page.wait_for_selector('[data-bug-bulk-result]', timeout=5000)
        assert len(state['bulk_calls']) == 1, state['bulk_calls']
        first = state['bulk_calls'][0]
        assert first.get('type') == 'bug.reject', first
        assert first.get('note') == 'не баг', first
        assert set(first.get('reportIds') or []) == {REPORT['report_id'], NEW['report_id']}, first
        result = page.locator('[data-bug-bulk-result]').inner_text()
        assert 'Выполнено частично: принято 1, отклонено 1' in result, result[:400]
        retry = page.locator('[data-bug-bulk-retry]')
        assert retry.count() == 1 and '1' in retry.inner_text(), 'нет повтора только отклонённых'
        page.wait_for_function("() => document.querySelector('[data-bug-bulk-count]').textContent === 'Выбрано: 1'")
        assert page.is_checked('[data-bug-select="%s"]' % NEW['report_id']), 'отклонённая жалоба снята с выбора'
        assert not page.is_checked('[data-bug-select="%s"]' % REPORT['report_id']), 'принятая жалоба осталась выбрана'
        # Жалоба №83 (06.12.2026): итог стоит в верхнем блоке, над списком жалоб,
        # а не внутри панели выбора. Владелец просил уведомления о ходе работы
        # именно туда.
        place = page.evaluate("""() => {
          const r = document.querySelector('[data-bug-bulk-result]');
          const pack = document.querySelector('[data-bug-pack]');
          const card = document.querySelector('.bug-admin-item');
          const box = r && r.getBoundingClientRect();
          return {
            inPack: !!(r && pack && pack.contains(r)),
            beforeCard: !!(r && card && r.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING),
            inBulkBar: !!(r && r.closest('[data-bug-bulk]')),
            width: box ? Math.round(box.width) : 0,
          };
        }""")
        assert place['inPack'], 'итог не в верхнем блоке: %s' % place
        assert not place['inBulkBar'], 'итог остался в панели выбора: %s' % place
        assert place['beforeCard'], 'итог ниже списка жалоб: %s' % place
        assert place['width'] >= 300, 'итог сжался до нечитаемой полосы: %s' % place
        page.locator('[data-bug-pack]').screenshot(path=str(SHOTS / 'bug-83-bulk-result-top.png'))
        page.screenshot(path=str(SHOTS / 'bug-dashboard-bulk-result.png'), full_page=True)
        first_id = first.get('id')
        retry.click()
        page.wait_for_function("""() => {
          const r = document.querySelector('[data-bug-bulk-result]');
          return r && r.textContent.includes('Готово: принято 1');
        }""", timeout=5000)
        assert len(state['bulk_calls']) == 2, state['bulk_calls']
        second = state['bulk_calls'][1]
        assert second.get('reportIds') == [NEW['report_id']], second
        assert second.get('id') != first_id, 'повтор отправил тот же operationId'
        assert page.locator('[data-bug-bulk-retry]').count() == 0, 'повтор остался после успеха'
        print('OK   массовый выбор: секция, причина обязательна, частичный результат, повтор только отклонённых')

        # 11. Шум/карантин: причина, источник и повтор видны; вернуть запись
        # может только администратор.
        page.click('.bug-dash-noise__head')
        page.wait_for_timeout(200)
        noise_text = page.locator('.bug-dash-noise').inner_text()
        assert 'Причина: пустое сообщение' in noise_text, noise_text[:400]
        assert 'Источник: автоловля' in noise_text, noise_text[:400]
        assert 'Повтор: 3 раз' in noise_text, noise_text[:400]
        restores = page.locator('[data-bug-action="quarantineRestore"]')
        assert restores.count() == 1, 'кнопка возврата должна быть только у отсеянной записи'
        user_html = page.evaluate(
            "(q) => SamosvalBugAdmin.dashboardHtml([], {}, {}, {quarantine: q, admin: false})", QUARANTINE)
        assert 'quarantineRestore' not in user_html, 'не админу показан возврат из шума'
        admin_html = page.evaluate(
            "(q) => SamosvalBugAdmin.dashboardHtml([], {}, {}, {quarantine: q, admin: true})", QUARANTINE)
        assert 'quarantineRestore' in admin_html, 'админу не показан возврат из шума'
        state['operations'].clear()
        page.evaluate("() => { window.appConfirm = async () => true; }")
        restores.first.click()
        page.wait_for_timeout(900)
        recover = [op for op in state['operations'] if op.get('type') == 'bug.recover']
        assert recover and recover[0].get('reportId') == 'bug_' + 'f6' * 16, state['operations']
        page.screenshot(path=str(SHOTS / 'bug-dashboard-noise.png'), full_page=True)
        print('OK   шум: причина/источник/повтор видны, возврат только админу и уходит bug.recover')

        module_failures = [item for item in failed if item['url'].startswith(origin) and
                           ('.js' in item['url'] or '/working-test/build/' in item['url'])]
        module_bad = [item for item in bad_status if item['url'].startswith(origin) and
                      ('.js' in item['url'] or '/working-test/build/' in item['url'])]
        assert not module_failures, 'модули не загрузились: %s' % module_failures[:3]
        assert not module_bad, 'модули ответили ошибкой: %s' % module_bad[:3]
        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth'), 'горизонтальная прокрутка'
        assert not errors, errors
        browser.close()
    print('ИТОГ: OK — кнопка 🐞, окно ошибки и раздел «Жалобы» проверены в браузере')


if __name__ == '__main__':
    main()
