#!/usr/bin/env python3
"""Прозрачность в админке жалоб (решение владельца 02.12.2026).

Проверяем собранную страницу канала в Chromium 393×852: карточка показывает
шаги работы по жалобе и честное состояние выпуска. Главное, что здесь
защищается: нажатие «Выпустить» само по себе НЕ означает «выпущено» —
публикацию выполняет служба, и до её успеха карточка обязана говорить
«запрошен / ждёт / выпускается».

Сеть подменена: настоящий сервер не нужен.
"""
import http.server
import json
import re
import threading
import time
from datetime import datetime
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

BASE = {
    'uid': 'debug_master', 'author_name': 'Иван Петров', 'author_role': 'master',
    'screen': 'line', 'screen_title': 'Линия', 'kind': 'complaint',
    'expected': '', 'tech': {'version': RELEASE_VERSION, 'build': '3ca9dec4d583a507', 'screen': 'line',
                             'role': 'master', 'console': [], 'net': []},
    'category': 'bug', 'severity': 'medium', 'value_score': 3, 'reward_coins': 0,
    'diagnosis': {'verdict': 'confirmed', 'severity': 'medium', 'value': 3,
                  'cause': 'Кнопка смотрит не на тот режим', 'next_step': 'Поправить условие'},
    'steps': [{'stage': 'версия', 'detail': 'совпадает', 'ok': True}],
    'created_at': 1796159000000, 'updated_at': 1796159100000,
}

# Ждёт решения: работа закончена, шаг — «тесты».
READY = dict(BASE, report_id='bug_' + 'a1' * 16, number=5, status='ready',
             message='Кнопка режима таблицы не переключает вид',
             # Комментарий владельца (миграция 047): карточка обязана его показать.
             notes=[{'at': '2026-12-02T03:10:00Z', 'by': 'Илья Игоревич',
                     'text': 'Хочу, чтобы строка состояния была снизу, а не сверху'}],
             work_state='done', work_note='исправление готово, ждёт решения владельца',
             work_stage='tests', publish={'state': 'none', 'version': None, 'build': None,
                                          'reason': None, 'at': None},
             candidate={'summary': 'Режим таблицы переключается сразу', 'files': ['tabel-v2/grid.mjs'],
                        'tests': ['205/205'], 'checks': ['сборка: ок'], 'version': RELEASE_VERSION,
                        'build': '500672ba25e5b45d'},
             decision={'type': 'bug.launch', 'byName': 'Илья Игоревич', 'at': '2026-12-02T01:40:00Z', 'note': ''})

# Выпуск запрошен и ждёт другую работу — карточка НЕ имеет права писать «выпущено».
WAITING = dict(BASE, report_id='bug_' + 'b2' * 16, number=4, status='released',
               message='Два состояния таблицы: только числа и полный вид',
               work_state='done', work_note='исправление готово',
               work_stage='verify',
               publish={'state': 'waiting', 'version': None, 'build': None, 'reason': '№2',
                        'at': 1796169540000},
               decision={'type': 'bug.release', 'byName': 'Илья Игоревич', 'at': '2026-12-02T00:39:32Z', 'note': ''})

# Публикация прошла — здесь «выпущено» правда.
DONE = dict(BASE, report_id='bug_' + 'c3' * 16, number=3, status='released',
            message='Строка состояния табеля мешает',
            work_state='done', work_note='выпущено 1.17.14', work_stage='publish',
            publish={'state': 'done', 'version': '1.17.14', 'build': '500672ba25e5b45d',
                     'reason': None, 'at': 1796169600000},
            decision={'type': 'bug.release', 'byName': 'Илья Игоревич', 'at': '2026-12-02T00:39:32Z', 'note': ''})

# Работа упала — причина видна словами.
FAILED = dict(BASE, report_id='bug_' + 'd4' * 16, number=2, status='working',
              message='Не удалось войти в смену',
              work_state='failed', work_note='не запустилось: таймаут',
              work_stage='edit', publish={'state': 'none', 'version': None, 'build': None,
                                          'reason': None, 'at': None},
              decision={'type': 'bug.launch', 'byName': 'Илья Игоревич', 'at': '2026-12-02T01:40:00Z', 'note': ''})

# Публикация упала: у жалобы есть кнопка «Повторить выпуск» (задача 5, шаг 4).
PUBLISH_FAILED = dict(BASE, report_id='bug_' + 'e5' * 16, number=6, status='released',
                      message='Проверка красная: выпуск не прошёл',
                      work_state='done', work_note='выпуск не удался',
                      work_stage='publish',
                      publish={'state': 'failed', 'version': None, 'build': None,
                               'reason': 'проверка красная', 'at': 1796170000000},
                      decision={'type': 'bug.release', 'byName': 'Илья Игоревич',
                                'at': '2026-12-02T02:00:00Z', 'note': ''})

# Отправлена в работу по одной карточке, но сессия ещё не поднялась (жалоба №55).
LAUNCH_WAITING = dict(BASE, report_id='bug_' + 'f6' * 16, number=1, status='working',
                      message='Не даёт сделать скриншот',
                      work_state='idle', work_note=None,
                      publish={'state': 'none', 'version': None, 'build': None,
                               'reason': None, 'at': None},
                      decision={'type': 'bug.launch', 'byName': 'Илья Игоревич',
                                'at': '2026-12-04T22:51:59Z', 'note': ''})

# Лента «Ход работы»: три события, свежее — сверху.
EVENTS = {
    'format': 'samosval-bug-events', 'version': 1,
    'events': [
        {'id': 1, 'reportId': 'bug_' + 'b2' * 16, 'reportNumber': 4,
         'reportTitle': 'Два состояния таблицы', 'kind': 'launch', 'stage': None,
         'title': 'Владелец запустил работу', 'detail': '№4', 'actorName': 'Илья Игоревич',
         'at': 1796169000000},
        {'id': 2, 'reportId': 'bug_' + 'b2' * 16, 'reportNumber': 4,
         'reportTitle': 'Два состояния таблицы', 'kind': 'stage', 'stage': 'tests',
         'title': 'Шаг: тесты', 'detail': None, 'actorName': None, 'at': 1796169300000},
        {'id': 3, 'reportId': 'bug_' + 'b2' * 16, 'reportNumber': 4,
         'reportTitle': 'Два состояния таблицы', 'kind': 'released', 'stage': 'publish',
         'title': 'Выпущено: №4', 'detail': '1.17.14 · сборка 500672ba25e5b45d',
         'actorName': None, 'at': 1796169600000},
    ],
}

LIST = {
    'format': 'samosval-bugs', 'version': 1, 'source': 'ubuntu',
    'worker': {'alive': True, 'lastRunAt': 1796159000000, 'note': None},
    'counts': {'new': 0, 'checking': 0, 'checked': 0, 'analysis': 0, 'working': 2, 'ready': 1,
               'released': 3, 'archived': 0},
    'categories': {'bug': 5, 'suggestion': 0, 'critical': 0, 'none': 0},
    'reports': [LAUNCH_WAITING, WAITING, READY, DONE, FAILED, PUBLISH_FAILED],
    'stats': {'total': 6, 'confirmed': 6, 'working': 2, 'waiting': 1, 'released': 3, 'archived': 0,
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

        # Собираем то, что админка реально отправила на сервер: так проверяется
        # «Повторить выпуск» — нажатие обязано уйти операцией bug.release.
        operations = []
        list_gets = []

        def handle(route, request):
            if request.url.startswith(origin):
                return route.continue_()
            if '/api/v1/bugs/events' in request.url and request.method == 'GET':
                return route.fulfill(status=200, content_type='application/json', body=json.dumps(EVENTS))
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
        page.wait_for_function("() => document.querySelectorAll('.bug-admin-item').length === 6")
        page.wait_for_timeout(400)

        # Каждая проверка начинается с чистой страницы: так в разделе открыта
        # ровно одна карточка и текст читается без чужих строк.
        def reload():
            page.goto(origin + '/', wait_until='load')
            page.evaluate(SETUP)
            page.evaluate("""() => {
              document.getElementById('authOverlay').style.display = 'none';
              document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
              document.getElementById('tab-admin').classList.add('active');
              switchAdminTab('bugs', document.querySelector('[onclick*=\"bugs\"]'));
            }""")
            page.wait_for_selector('[data-dash-list]')
            page.click('[data-dash-list]')
            page.wait_for_function("() => document.querySelectorAll('.bug-admin-item').length === 6")
            page.wait_for_timeout(300)

        def open_card(text):
            reload()
            page.evaluate("""(needle) => {
              for (const head of document.querySelectorAll('.bug-admin-item__head')) {
                if (head.textContent.includes(needle)) { head.click(); return true; }
              }
              return false;
            }""", text)
            page.wait_for_timeout(350)
            return page.locator('#bugAdminRoot').inner_text()

        # 1. Выпуск ждёт: честная надпись, никакого «выпущено».
        text = open_card('Два состояния таблицы')
        assert 'выпуск ждёт' in text, 'нет честного статуса «выпуск ждёт»: ' + text[:400]
        assert 'Выпуск ждёт: идёт работа по №2' in text, 'нет причины ожидания с номером: ' + text[:500]
        assert 'Выпущено ' not in text, 'карточка врёт «Выпущено», хотя публикации не было: ' + text[:500]
        assert page.locator('#bugAdminRoot [data-bug-retry-release]').count() == 0, \
            'кнопка «Повторить выпуск» висит там, где выпуск не падал'
        print('OK   выпуск в ожидании: «ждёт работу по №2», слова «Выпущено» нет')

        # 2. Шаги работы видны, текущий шаг — «проверка».
        stages = page.evaluate("""() => Array.from(document.querySelectorAll('.bug-admin-item__body .bug-admin-stage'))
                                   .map(e => [e.textContent.trim(), e.classList.contains('is-now')])""")
        assert stages, 'полоска шагов не отрисована'
        now = [name for name, is_now in stages if is_now]
        assert now == ['● проверка'], now
        print('OK   шаги работы: текущий — «проверка», остальные помечены')

        # 3. Публикация прошла: версия и сборка на месте.
        text = open_card('Строка состояния табеля')
        assert 'Выпущено 1.17.14 · сборка 500672ba25e5b45d' in text, 'нет версии и сборки: ' + text[:500]
        print('OK   выпущено: версия и сборка показаны')

        # 4. Сбой виден словами, а не пустой карточкой.
        text = open_card('Не удалось войти в смену')
        assert 'Работа остановилась: не запустилось: таймаут' in text, 'нет причины сбоя: ' + text[:500]
        print('OK   сбой работы: причина видна в карточке')

        # 5. Ждёт решения: шаг «тесты» и подсказка про решение.
        text = open_card('Кнопка режима таблицы')
        assert 'Готово, ждёт вашего решения' in text, 'нет подсказки о решении: ' + text[:500]
        stages = page.evaluate("""() => Array.from(document.querySelectorAll('.bug-admin-item__body .bug-admin-stage'))
                                   .filter(e => e.classList.contains('is-now')).map(e => e.textContent.trim())""")
        assert stages == ['● тесты'], stages
        print('OK   готово: шаг «тесты», подсказка «ждёт вашего решения»')

        # 6. Выпуск упал: причина словами и кнопка «Повторить выпуск».
        text = open_card('Проверка красная')
        assert 'Выпуск не удался: проверка красная' in text, 'нет причины сбоя выпуска: ' + text[:500]
        retry = page.locator('#bugAdminRoot [data-bug-retry-release]')
        assert retry.count() == 1, 'нет кнопки «Повторить выпуск» у упавшего выпуска'
        assert 'Повторить выпуск' in retry.inner_text(), retry.inner_text()
        operations.clear()
        retry.click()
        page.wait_for_selector('.pcm-btn-confirm', timeout=5000)
        page.click('.pcm-btn-confirm')
        deadline = time.monotonic() + 5
        while not operations and time.monotonic() < deadline:
            page.wait_for_timeout(100)
        assert operations, 'нажатие «Повторить выпуск» не отправило операцию'
        sent = operations[0]
        assert sent.get('type') == 'bug.release', sent
        assert sent.get('reportId') == PUBLISH_FAILED['report_id'], sent
        assert str(sent.get('id', '')).startswith('bugop_'), 'у операции нет id: ' + str(sent)
        print('OK   повтор выпуска: кнопка есть, уходит операция bug.release')

        # 7. Экран «Ход работы»: лента событий, фильтры и возврат назад.
        reload()
        page.click('#bugAdminRoot [data-bug-events-open]')
        page.wait_for_function("() => document.querySelectorAll('.bug-event').length === 3")
        rows = page.evaluate("""() => Array.from(document.querySelectorAll('.bug-event')).map(e => ({
            time: ((e.querySelector('.bug-event__time') || {}).textContent || '').trim(),
            title: ((e.querySelector('.bug-event__title') || {}).textContent || '').trim()}))""")
        titles = [row['title'] for row in rows]
        assert titles == ['Выпущено: №4', 'Шаг: тесты', 'Владелец запустил работу'], titles
        assert all(re.fullmatch(r'\d{2}:\d{2}', row['time']) for row in rows), rows
        newest = datetime.fromtimestamp(EVENTS['events'][2]['at'] / 1000).strftime('%H:%M')
        assert rows[0]['time'] == newest, (rows[0]['time'], newest)
        page.click('#bugAdminRoot [data-bug-events-filter="error"]')
        page.wait_for_timeout(250)
        assert page.evaluate("() => document.querySelectorAll('.bug-event').length") == 0, \
            'фильтр «только ошибки» показал события выпуска'
        assert 'Пока событий нет' in page.locator('#bugAdminRoot').inner_text(), \
            page.locator('#bugAdminRoot').inner_text()[:400]
        page.click('#bugAdminRoot [data-bug-events-filter="release"]')
        page.wait_for_timeout(250)
        assert page.evaluate("() => document.querySelectorAll('.bug-event').length") == 1, \
            'фильтр «только выпуски» должен оставить одно событие'
        page.click('#bugAdminRoot [data-bug-events-back]')
        page.wait_for_function("() => document.querySelectorAll('.bug-admin-item').length === 6")
        print('OK   «Ход работы»: три события, время ЧЧ:ММ, фильтры и «Назад»')

        # 8. Автообновление раз в 5 секунд, а не раз в 15.
        reload()
        before = len(list_gets)
        page.wait_for_timeout(6500)
        assert len(list_gets) - before >= 1, \
            'список не обновился за 6,5 секунды — опрос не 5-секундный: +%d' % (len(list_gets) - before)
        print('OK   автообновление: список перезапрашивается раз в 5 секунд')

        # 9. Скрытая вкладка молчит, возврат на неё грузит сразу.
        page.evaluate("""() => {
          Object.defineProperty(document, 'hidden', {configurable: true, get: () => true});
          document.dispatchEvent(new Event('visibilitychange'));
        }""")
        page.wait_for_timeout(300)
        before = len(list_gets)
        page.wait_for_timeout(6000)
        assert len(list_gets) == before, 'скрытая вкладка продолжает опрашивать сервер'
        page.evaluate("""() => {
          Object.defineProperty(document, 'hidden', {configurable: true, get: () => false});
          document.dispatchEvent(new Event('visibilitychange'));
        }""")
        page.wait_for_timeout(900)
        assert len(list_gets) > before, 'возврат на вкладку не загрузил список сразу'
        print('OK   скрытая вкладка молчит, возврат на вкладку грузит сразу')

        # 10. «💬 Изменить»: комментарий владельца виден и уходит операцией.
        text = open_card('Кнопка режима таблицы')
        assert 'Хочу, чтобы строка состояния была снизу, а не сверху' in text, \
            'сохранённый комментарий владельца не показан: ' + text[:600]
        assert 'Илья Игоревич' in text, 'у комментария нет автора: ' + text[:600]
        comment_button = page.locator('#bugAdminRoot [data-bug-action="comment"]')
        assert comment_button.count() >= 1, 'нет кнопки «💬 Изменить»'
        assert 'Изменить' in comment_button.first.inner_text(), comment_button.first.inner_text()
        operations.clear()
        comment_button.first.click()
        page.wait_for_selector('#bugAdminRoot [data-bug-field="note"]', timeout=3000)
        page.fill('#bugAdminRoot [data-bug-field="note"]', 'Хочу, чтобы строка состояния была снизу')
        page.click('#bugAdminRoot [data-bug-run="comment"]')
        deadline = time.monotonic() + 5
        while not operations and time.monotonic() < deadline:
            page.wait_for_timeout(100)
        assert operations, '«Изменить» не отправило операцию'
        sent = operations[0]
        assert sent.get('type') == 'bug.comment', sent
        assert sent.get('note') == 'Хочу, чтобы строка состояния была снизу', sent
        assert sent.get('reportId') == READY['report_id'], sent
        print('OK   «💬 Изменить»: комментарий показан и уходит операцией bug.comment')

        # 11. Задача отправлена в работу, но сессии ещё нет: карточка обязана
        # сказать об ожидании, а не молчать (жалоба №55, задача 54).
        text = open_card('Не даёт сделать скриншот')
        assert 'Ждёт запуска работы' in text, 'карточка молчит о том, что работы ещё нет: ' + text[:500]
        assert 'Идёт работа в OpenCode' not in text, 'работы нет, а карточка пишет «идёт работа»: ' + text[:500]
        print('OK   ждёт запуска: карточка прямо говорит, что служба ещё не взяла задачу')

        page.screenshot(path=str(SHOTS / 'bug-admin-transparency.png'), full_page=True)

        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'горизонтальная прокрутка 393×852'
        assert not errors, 'ошибки страницы: ' + '; '.join(errors[:3])
        print('ИТОГ: OK — шаги работы, честный выпуск, лента и автообновление проверены в браузере')
        browser.close()


if __name__ == '__main__':
    main()
