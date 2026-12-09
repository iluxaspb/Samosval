#!/usr/bin/env python3
"""Автосбор ошибок под управлением Play/Stop, бейдж 🐞 и переход в «Жалобы».

Решение владельца 04.12.2026 (договор §1.2): отдельных галочек нет — пока
служба жалоб работает (Play), автоматический сбор ошибок включён; на Stop
(пауза) он выключается вместе с автопроверкой. Проверяем на собранной странице
канала в Chromium 393×852:

1. Ошибка JS при Play создаёт авто-жалобу с пометкой `[авто]`; autoReport
   отвечает `sent` и пишет отпечаток в память телефона.
2. Повтор той же ошибки не создаёт вторую жалобу, другая ошибка — создаёт.
   Запрос 5xx создаёт жалобу, 404 — нет (это отказ по правилам, не сбой).
3. На Stop сервер отвечает 503 `bug-service-paused`: авто-жалоба не уходит,
   в очередь не копится; после Play сбор снова работает.
4. У администратора на кнопке 🐞 число задач в работе и новых жалоб, а в окне
   жалобы есть кнопка «Жалобы» и она ведёт в раздел админки.

Снимки — /tmp/opencode/shots/.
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
  document.body.setAttribute('data-perms-ready', '1');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  document.body.classList.remove('summary-viewer-on');
  const container = document.querySelector('.container');
  if (container) container.style.display = 'block';
  wtSessionUser = null;
  wtSession = {profile: {uid: 'debug_admin', email: 'a@b.c', nickname: 'Админ', role: 'admin',
                         status: 'active', revision: 1, bugReport: true},
               accessToken: 'qa-token', refreshToken: '', expiresAt: Date.now() + 3600000};
  // Токен для запросов бейджа и авто-жалоб: Firebase в этом прогоне нет.
  window.wtAuthUser = () => ({getIdToken: async () => 'qa-token'});
  if (typeof updateNavUI === 'function') updateNavUI();
}"""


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

    posted = []          # тела POST /api/v1/bugs
    api_calls = []       # какие GET-адреса спросил бейдж
    service = {'paused': False}

    def api(route):
        request = route.request
        url = request.url
        cors = {'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Headers': 'Authorization, Content-Type',
                'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'}
        if request.method == 'OPTIONS':
            route.fulfill(status=204, headers=cors)
            return
        if request.method == 'POST' and '/api/v1/bugs' in url:
            if service['paused']:
                route.fulfill(status=503, headers={**cors, 'Content-Type': 'application/json'},
                              body=json.dumps({'error': 'bug-service-paused'}))
                return
            posted.append(json.loads(request.post_data or '{}'))
            body = {'number': 100 + len(posted), 'duplicate': False}
            route.fulfill(status=200, headers={**cors, 'Content-Type': 'application/json'},
                          body=json.dumps(body))
            return
        api_calls.append(url)
        if '/api/v1/bugs/batches' in url:
            body = {'batches': [
                {'batchId': 'bat_2', 'number': 2, 'status': 'running', 'tasks': []},
                {'batchId': 'bat_1', 'number': 1, 'status': 'cut', 'tasks': []},
                {'batchId': 'bat_0', 'number': 0, 'status': 'done', 'tasks': []}
            ]}
        else:
            body = {'counts': {'new': 1}, 'reports': []}
        route.fulfill(status=200, headers={**cors, 'Content-Type': 'application/json'},
                      body=json.dumps(body))

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, chromium_sandbox=False)
        context = browser.new_context(viewport={'width': 393, 'height': 852}, is_mobile=True, has_touch=True)
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.route('**/*', lambda r: r.continue_() if r.request.url.startswith(origin) else r.abort())
        page.route('**/api/v1/bugs**', api)
        page.goto(origin + '/', wait_until='load')
        page.evaluate(SETUP)
        page.wait_for_function("() => !document.getElementById('bugReportButton').hidden")

        # 1. Бейдж администратора: 2 задачи в работе + 1 новая жалоба = 3.
        page.wait_for_function(
            "() => (document.querySelector('.bug-report-fab-badge') || {}).textContent === '3'",
            timeout=10000)
        title = page.evaluate("() => document.getElementById('bugReportButton').title")
        assert 'в работе 2 задачи' in title, title
        assert 'новых жалоб 1' in title, title
        assert any('/batches' in u for u in api_calls), 'бейдж не спросил итерации'
        assert any('status=all' in u for u in api_calls), 'бейдж не спросил счётчики жалоб'
        page.screenshot(path=str(SHOTS / 'bug-auto-badge.png'))
        print('OK   бейдж 🐞: 3 = 2 задачи в работе + 1 новая жалоба')

        # 2. Ошибка JS при Play создаёт авто-жалобу с пометкой [авто].
        page.evaluate("""() => window.dispatchEvent(new ErrorEvent('error', {
            message: 'QA автоловля: тестовый сбой', filename: 'qa-app.js', lineno: 7 }))""")
        page.wait_for_timeout(900)
        assert len(posted) == 1, f'ошибка JS не создала авто-жалобу: {posted}'
        assert posted[0].get('kind') == 'error', posted[0]
        assert posted[0].get('message', '').startswith('[авто] js:'), posted[0].get('message')
        sent = page.evaluate("""() => SamosvalBugReport.autoReport('js', 'Uncaught TypeError: x is undefined')""")
        assert sent == {'status': 'sent'}, sent
        assert len(posted) == 2, posted
        marks = page.evaluate("() => localStorage.getItem('samsval.bugReports.auto.v1')")
        assert marks and marks != '{}', 'авто-жалоба не записала отпечаток: %r' % marks
        print('OK   ошибка JS при Play создаёт авто-жалобу [авто], отпечаток записан')

        # 3. Повтор той же ошибки не создаёт вторую, другая ошибка — создаёт.
        page.evaluate("""() => window.dispatchEvent(new ErrorEvent('error', {
            message: 'QA автоловля: тестовый сбой', filename: 'qa-app.js', lineno: 7 }))""")
        page.wait_for_timeout(700)
        assert len(posted) == 2, f'повтор той же ошибки создал вторую жалобу: {posted}'
        page.evaluate("""() => window.dispatchEvent(new ErrorEvent('error', {
            message: 'QA автоловля: другой сбой', filename: 'qa-app.js', lineno: 9 }))""")
        page.wait_for_timeout(900)
        assert len(posted) == 3, f'другая ошибка не создала жалобу: {posted}'
        print('OK   повтор не дублируется, другая ошибка создаёт жалобу')

        # 4. Запрос 5xx создаёт жалобу, 404 — нет: отказ по правилам не сбой.
        page.evaluate("() => window.__wtLogRequest({method: 'GET', path: '/api/v1/qa', status: 500, ms: 12})")
        page.wait_for_timeout(900)
        assert len(posted) == 4, f'5xx не создал авто-жалобу: {posted}'
        assert posted[3].get('message', '').startswith('[авто] net:'), posted[3].get('message')
        page.evaluate("() => window.__wtLogRequest({method: 'GET', path: '/api/v1/qa4', status: 404, ms: 5})")
        page.wait_for_timeout(700)
        assert len(posted) == 4, f'404 создал авто-жалобу: {posted}'
        print('OK   5xx создаёт авто-жалобу, 404 — нет')

        # 4b. Жалоба №100: два мгновенных обрыва одного адреса в разные моменты
        # (так выглядит пробуждение телефона с ещё не поднятой сетью) — не сбой
        # адреса, жалобы нет. Третий отказ подряд — устойчивая недоступность.
        page.evaluate("""() => window.__wtLogRequest({method: 'GET',
            path: '/api/v1/tabel/records', status: 0, ms: 18, code: 'api-unreachable',
            at: Date.now() - 6000})""")
        page.wait_for_timeout(600)
        page.evaluate("""() => window.__wtLogRequest({method: 'GET',
            path: '/api/v1/tabel/records', status: 0, ms: 15, code: 'api-unreachable',
            at: Date.now()})""")
        page.wait_for_timeout(700)
        assert len(posted) == 4, f'пара мгновенных обрывов создала авто-жалобу: {posted}'
        page.evaluate("""() => window.__wtLogRequest({method: 'GET',
            path: '/api/v1/tabel/records', status: 0, ms: 17, code: 'api-unreachable',
            at: Date.now() + 6000})""")
        page.wait_for_timeout(900)
        assert len(posted) == 5, f'третий обрыв подряд не создал авто-жалобу: {posted}'
        assert posted[4].get('message', '').startswith('[авто] net: GET /api/v1/tabel/records'), posted[4]
        print('OK   пара обрывов молчит, третий отказ подряд создаёт авто-жалобу')

        # 5. Stop: сервер отвечает 503, авто-жалоба не уходит и не копится.
        service['paused'] = True
        page.evaluate("""() => window.dispatchEvent(new ErrorEvent('error', {
            message: 'QA пауза: сбой при остановке', filename: 'qa-app.js', lineno: 11 }))""")
        page.wait_for_timeout(900)
        assert len(posted) == 5, f'на паузе ушла авто-жалоба: {posted}'
        paused = page.evaluate("""() => SamosvalBugReport.autoReport('js', 'Uncaught TypeError: paused-case')""")
        assert paused == {'status': 'not_sent', 'reason': 'bug-service-paused'}, paused
        queue = page.evaluate("() => localStorage.getItem('samsval.bugReports.queue.v1')")
        assert queue in (None, '[]'), 'на паузе авто-жалоба попала в очередь: %r' % queue
        print('OK   Stop: авто-жалоба не уходит и не копится (bug-service-paused)')

        # 6. Play: сбор снова работает.
        service['paused'] = False
        page.evaluate("""() => window.dispatchEvent(new ErrorEvent('error', {
            message: 'QA после Play: новый сбой', filename: 'qa-app.js', lineno: 13 }))""")
        page.wait_for_timeout(900)
        assert len(posted) == 6, f'после Play авто-жалоба не ушла: {posted}'
        print('OK   Play: автоматический сбор снова работает')

        # 7. Окно жалобы: у администратора есть «Жалобы» и она ведёт в админку.
        page.click('#bugReportButton')
        page.wait_for_function("() => document.querySelector('.bug-report-dialog').open === true")
        assert page.locator('[data-bug-admin]').is_visible(), 'кнопка «Жалобы» не видна администратору'
        page.screenshot(path=str(SHOTS / 'bug-auto-dialog-admin.png'))
        page.click('[data-bug-admin]')
        page.wait_for_function("() => document.getElementById('tab-admin').classList.contains('active')")
        print('OK   «Жалобы» из окна ведёт в раздел админки')

        assert not page.evaluate('() => document.documentElement.scrollWidth > innerWidth'), 'горизонтальная прокрутка'
        assert not errors, errors
        browser.close()
    server.shutdown()


if __name__ == '__main__':
    main()
