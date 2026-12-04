#!/usr/bin/env python3
"""Фильтр статусов в админке жалоб — один компактный список (жалоба №9).

Владелец: «сортировка (Все, Новое, Вдумываются, Проверяется, Проверено, На
анализе, В работе, Ждёт решения) занимает слишком много места и выглядит
неаккуратно». Десять кнопок статусов на телефоне 393×852 занимали четыре
строки (154 px) и вместе с категориями съедали почти четверть экрана до первой
жалобы.

Проверяем собранную страницу канала в Chromium 393×852: статус выбирается
одним списком, счётчики стоят в подписях пунктов, ряда кнопок больше нет,
выбор уходит в запрос один раз и остаётся выбранным после перерисовки.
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

LIST = {
    'format': 'samosval-bugs', 'version': 1, 'source': 'ubuntu',
    'worker': {'alive': True, 'lastRunAt': 1796159000000, 'note': None},
    'counts': {'new': 1, 'mulling': 0, 'checking': 1, 'checked': 0, 'analysis': 2,
               'working': 0, 'ready': 1, 'released': 0, 'archive': 3},
    'categories': {'bug': 2, 'suggestion': 2, 'critical': 1, 'none': 0},
    'reports': [],
    'stats': {'total': 5, 'confirmed': 2, 'working': 0, 'waiting': 1, 'released': 0,
              'archived': 3, 'authors': [], 'fixers': []},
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
        errors, gets = [], []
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
                gets.append(request.url)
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
        # Сводка открывается первой; компактный фильтр статусов — в полном списке.
        page.wait_for_selector('[data-dash-list]')
        page.click('[data-dash-list]')
        page.wait_for_selector('.bug-admin-select')
        page.wait_for_timeout(400)

        # 1. Один список вместо ряда кнопок: все статусы и архив — пункты.
        chips = page.evaluate("() => document.querySelectorAll('[data-bug-filter]').length")
        assert chips == 0, 'ряд кнопок-статусов остался: %s' % chips
        selects = page.evaluate("() => document.querySelectorAll('[data-bug-filter-select]').length")
        assert selects == 1, 'список статусов должен быть один: %s' % selects
        options = page.evaluate("() => Array.from(document.querySelectorAll('[data-bug-filter-select] option'))"
                                ".map(o => [o.value, o.textContent.trim()])")
        assert [value for value, _ in options] == ['all', 'new', 'mulling', 'checking', 'checked',
                                                   'analysis', 'working', 'ready', 'released', 'archive'], options
        assert options[0][1] == 'Все · 5', options[0]
        assert options[5][1] == 'на анализе · 2', options[5]
        assert options[9][1] == 'Архив · 3', options[9]
        print('OK   один список: %d пунктов со счётчиками, кнопок-статусов нет' % len(options))

        # 2. Место: до правки десять кнопок занимали 154 px (четыре строки).
        size = page.evaluate("""() => {
          const row = document.querySelector('.bug-admin-filter').getBoundingClientRect();
          const select = document.querySelector('.bug-admin-select').getBoundingClientRect();
          const categories = document.querySelector('.bug-admin-categories').getBoundingClientRect();
          return {row: Math.round(row.height), select: Math.round(select.height),
                  categories: Math.round(categories.height)};
        }""")
        assert size['select'] <= 44, 'список выше одной строки: %s px' % size['select']
        assert size['row'] <= 44, 'ряд статуса выше одной строки: %s px' % size['row']
        # Категорий стало шесть (добавился «План на будущее»), на 393 px они
        # честно занимают три строки. Порог — высота прежнего ряда из десяти
        # кнопок-статусов (154 px): блок фильтров не должен стать выше него.
        assert size['row'] + size['categories'] <= 154, size
        print('OK   место: статус %d px в одну строку, с категориями %d px'
              % (size['row'], size['row'] + size['categories']))

        # 3. Выбор уходит в запрос один раз и остаётся выбранным после перерисовки.
        gets.clear()
        page.select_option('[data-bug-filter-select]', 'analysis')
        page.wait_for_timeout(800)
        analysis = [url for url in gets if 'status=analysis' in url]
        assert len(analysis) == 1, 'выбор статуса ушёл %d раз(а): %s' % (len(analysis), gets)
        state = page.evaluate("""() => {
          const select = document.querySelector('[data-bug-filter-select]');
          return {value: select.value, text: select.options[select.selectedIndex].textContent.trim()};
        }""")
        assert state['value'] == 'analysis' and state['text'] == 'на анализе · 2', state
        print('OK   выбор «на анализе» ушёл одним запросом и остался в списке')

        # 4. Экран не едет по горизонтали, ошибок страницы нет.
        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth'), 'горизонтальная прокрутка'
        page.screenshot(path=str(SHOTS / 'bug-admin-filter-compact.png'),
                        clip={'x': 0, 'y': 0, 'width': 393, 'height': 520})
        assert not errors, 'ошибки страницы: ' + '; '.join(errors[:3])
        print('ИТОГ: OK — статус в админке жалоб выбирается одним компактным списком')
        browser.close()


if __name__ == '__main__':
    main()
