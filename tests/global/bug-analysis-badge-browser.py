#!/usr/bin/env python3
"""Админка жалоб: предварительный разбор виден в свёрнутом списке (05.12.2026).

Жалоба владельца: «на двух жалобах не включился автоматический разбор».
Разбор был включён и прошёл, но карточка в списке показывала только
«проверена» — состояние разбора читалось лишь в раскрытой карточке.

Проверяем собранную страницу в настоящем Chromium 393×852:

  1. Жалоба с готовым разбором показывает в свёрнутой карточке метку
     «разбор готов», жалоба с идущим разбором — «разбор идёт».
  2. В раскрытой карточке видна найденная причина разбора.
  3. Жалоба без разбора метки не получает.
  4. На 320 px нет горизонтальной прокрутки, ошибок страницы и неудачных
     запросов нет.

Сеть подменена: настоящий сервер и база не нужны.
"""
import http.server
import json
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SHOTS = Path('/tmp/opencode/shots')
EVIDENCE = SHOTS / 'bug-analysis-badge'
EVIDENCE.mkdir(parents=True, exist_ok=True)

REPORTS = [
    {
        'report_id': 'bug_00000000000000000000000000000068', 'number': 68,
        'status': 'checked', 'category': 'bug',
        'author_name': 'Илья Игоревич', 'author_role': 'admin',
        'screen': 'admin', 'screen_title': 'Админ',
        'message': 'В модальном окне жалобы миниатюра скриншота не открывается по клику',
        'version': '1.17.76', 'build': '19166b8c44d4f54a',
        'created_at': 1796470800000,
        'analysis_state': 'ready',
        'analysis_started_at': 1796471700000, 'analysis_at': 1796471940000,
        'analysis': {'cause': 'У миниатюры нет обработчика клика',
                     'plan': 'добавить открытие полноэкранного просмотра',
                     'files': ['working-test/source/features/bug-report.js:953-962'],
                     'confidence': 'high'},
    },
    {
        'report_id': 'bug_00000000000000000000000000000069', 'number': 69,
        'status': 'checked', 'category': 'bug',
        'author_name': 'Илья Игоревич', 'author_role': 'admin',
        'screen': 'admin', 'screen_title': 'Админ',
        'message': 'При редактировании жалобы поле ввода теряет фокус',
        'version': '1.17.76', 'build': '19166b8c44d4f54a',
        'created_at': 1796471400000,
        'analysis_state': 'running', 'analysis': None,
        'analysis_started_at': 1796473200000,
    },
    {
        'report_id': 'bug_00000000000000000000000000000070', 'number': 70,
        'status': 'checked', 'category': 'bug',
        'author_name': 'Илья Игоревич', 'author_role': 'admin',
        'screen': 'admin', 'screen_title': 'Админ',
        'message': 'Жалоба, которую ещё не разбирали',
        'version': '1.17.76', 'build': '19166b8c44d4f54a',
        'created_at': 1796472000000,
        'analysis_state': None, 'analysis': None,
    },
    {
        # Жалоба №71: работа уже идёт, а метка «разбор готов» осталась — она
        # не последняя стадия и не должна дышать.
        'report_id': 'bug_00000000000000000000000000000071', 'number': 71,
        'status': 'working', 'category': 'bug',
        'author_name': 'Илья Игоревич', 'author_role': 'admin',
        'screen': 'admin', 'screen_title': 'Админ',
        'message': 'Анимация статусов на карточке работает неправильно',
        'version': '1.17.77', 'build': '9ed3f03a4f32793d',
        'created_at': 1796472600000,
        'analysis_state': 'ready', 'analysis_at': 1796473000000,
        'analysis': {'cause': 'Анимация привязана только к статусу', 'plan': 'Считать последнюю стадию',
                     'files': ['working-test/source/features/bug-report-admin.js'], 'confidence': 'high'},
    },
]

LIST = {
    'format': 'samosval-bugs', 'version': 1, 'source': 'ubuntu',
    'worker': {'alive': True, 'lastRunAt': 1796472000000, 'note': None},
    'counts': {'new': 0, 'checking': 0, 'checked': 3, 'analysis': 0, 'working': 1,
               'ready': 0, 'released': 0, 'archived': 0},
    'categories': {'bug': 4, 'suggestion': 0, 'critical': 0, 'none': 0},
    'reports': REPORTS,
    'stats': {'total': 4, 'confirmed': 4, 'working': 1, 'waiting': 0, 'released': 0,
              'archived': 0, 'authors': [], 'fixers': []},
}

SERVICE = {'paused': False, 'pausedAt': None, 'pausedBy': None, 'note': None,
           'mode': '2.0', 'agentCap': 3, 'autoStart': 0, 'autoAnalysis': True}
RUN = {'ready': 0, 'paused': False, 'active': None, 'last': None}

SETUP = """() => {
  hasPermission = () => true; hasTabAccess = () => true; permissionsLoaded = true;
  currentUserRole = 'admin'; currentUserStatus = 'active'; currentUid = 'debug_admin';
  currentEmail = 'admin@example.test';
  document.body.setAttribute('data-perms-ready', '1');
  document.body.classList.remove('summary-viewer-on');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  const container = document.querySelector('.container');
  if (container) container.style.display = 'block';
  document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
  const line = document.getElementById('tab-line');
  if (line) line.classList.add('active');
  wtSessionUser = null;
  wtSession = {profile: {uid: 'debug_admin', email: 'admin@example.test', nickname: 'Админ',
                         role: 'admin', status: 'active', revision: 1, bugReport: true},
               accessToken: 'qa-token', refreshToken: '', expiresAt: Date.now() + 3600000};
  if (typeof updateNavUI === 'function') updateNavUI();
  return true;
}"""

OPEN = """() => {
  document.getElementById('authOverlay').style.display = 'none';
  document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
  document.getElementById('tab-admin').classList.add('active');
  switchAdminTab('bugs', document.querySelector('[onclick*="bugs"]'));
}"""

OVERFLOW = """() => {
  const doc = document.scrollingElement;
  if (doc.scrollWidth <= doc.clientWidth + 1) return null;
  return {scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth};
}"""


def main():
    logs = {'pageErrors': [], 'failed': [], 'badStatus': []}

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

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, chromium_sandbox=False)
        context = browser.new_context(viewport={'width': 393, 'height': 852},
                                      is_mobile=True, has_touch=True)
        page = context.new_page()
        page.on('pageerror', lambda e: logs['pageErrors'].append(str(e)))
        page.on('requestfailed', lambda r: logs['failed'].append(
            {'url': r.url, 'reason': r.failure if isinstance(r.failure, str)
             else (r.failure or {}).get('errorText')}))
        page.on('response', lambda r: logs['badStatus'].append(
            {'url': r.url, 'status': r.status}) if r.status >= 400 else None)

        def handle(route, request):
            if request.url.startswith(origin):
                return route.continue_()
            url = request.url
            if '/api/v1/bugs/service' in url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps(SERVICE))
            if '/api/v1/bugs/run' in url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps(RUN))
            if '/api/v1/bugs/quarantine' in url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'counts': {'quarantined': 0}, 'items': []}))
            if '/api/v1/bugs/plan' in url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'counts': {}, 'items': []}))
            if '/api/v1/bugs/batches' in url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'format': 'samosval-bug-batches', 'version': 1,
                                                      'pending': [], 'batches': []}))
            if '/api/v1/bugs/events' in url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'format': 'samosval-bug-events', 'version': 1,
                                                      'events': []}))
            if '/api/v1/bugs/releases/rollback' in url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'versions': [], 'pending': None}))
            if '/api/v1/bugs' in url and request.method == 'GET':
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps(LIST))
            return route.abort()

        page.route('**/*', handle)
        page.goto(origin + '/', wait_until='load')
        page.evaluate(SETUP)
        page.evaluate(OPEN)
        page.wait_for_selector('.bug-admin-item', state='attached', timeout=10000)
        page.wait_for_timeout(400)
        page.screenshot(path=str(EVIDENCE / 'list.png'))

        # 1. Метки в свёрнутом списке.
        ready = page.locator('.bug-admin-item').filter(has_text='миниатюра скриншота').first
        running = page.locator('.bug-admin-item').filter(has_text='теряет фокус').first
        plain = page.locator('.bug-admin-item').filter(has_text='ещё не разбирали').first
        ready_badge = ready.locator('.bug-admin-analysis')
        running_badge = running.locator('.bug-admin-analysis')
        assert ready_badge.count() == 1, 'у жалобы с готовым разбором нет метки'
        assert 'разбор готов' in ready_badge.inner_text(), 'метка готового разбора: ' + ready_badge.inner_text()
        assert ready_badge.is_visible(), 'метка готового разбора не видна'
        assert running_badge.count() == 1, 'у жалобы с идущим разбором нет метки'
        assert 'разбор идёт' in running_badge.inner_text(), 'метка идущего разбора: ' + running_badge.inner_text()
        assert plain.locator('.bug-admin-analysis').count() == 0, 'метка появилась без разбора'

        # 1а. Жалоба №71: анимация показывает последнюю стадию и только её.
        anim = page.evaluate("""() => {
            const pick = (card) => {
              const badge = card.querySelector('.bug-admin-analysis');
              const status = card.querySelector('.bug-admin-status');
              return {
                badge: badge ? badge.className : '',
                status: status ? status.className : '',
                badgeAfter: badge ? getComputedStyle(badge, '::after').animationName : '',
                badgeBefore: badge ? getComputedStyle(badge, '::before').animationName : '',
                statusBefore: status ? getComputedStyle(status, '::before').animationName : ''
              };
            };
            const cards = [...document.querySelectorAll('.bug-admin-item')];
            return {
              ready: pick(cards.find(el => el.textContent.includes('миниатюра скриншота'))),
              running: pick(cards.find(el => el.textContent.includes('теряет фокус'))),
              plain: pick(cards.find(el => el.textContent.includes('ещё не разбирали'))),
              working: pick(cards.find(el => el.textContent.includes('Анимация статусов')))
            };
        }""")
        assert 'bug-status-spin' in anim['running']['badgeAfter'], \
            'у идущего разбора метка не крутится: ' + json.dumps(anim['running'], ensure_ascii=False)
        assert 'bug-status-pulse' in anim['ready']['badgeBefore'], \
            'у готового разбора метка не дышит: ' + json.dumps(anim['ready'], ensure_ascii=False)
        assert 'is-settled' in anim['running']['status'], \
            '«проверена» дышит, пока идёт разбор: ' + json.dumps(anim['running'], ensure_ascii=False)
        assert 'is-settled' in anim['ready']['status'], \
            '«проверена» дышит, когда разбор готов: ' + json.dumps(anim['ready'], ensure_ascii=False)
        assert anim['running']['statusBefore'] == 'none' and anim['ready']['statusBefore'] == 'none', \
            'погашенный статус всё ещё пульсирует: ' + json.dumps(anim, ensure_ascii=False)
        assert 'is-settled' not in anim['plain']['status'], \
            'у жалобы без разбора статус погашен: ' + json.dumps(anim['plain'], ensure_ascii=False)
        assert 'bug-status-pulse' in anim['plain']['statusBefore'], \
            'у жалобы без разбора статус не дышит: ' + json.dumps(anim['plain'], ensure_ascii=False)
        # У жалобы в работе последняя стадия — сама работа, метка разбора молчит.
        assert 'is-settled' in anim['working']['badge'], \
            'у жалобы в работе метка разбора продолжает двигаться: ' + json.dumps(anim['working'], ensure_ascii=False)
        assert anim['working']['badgeBefore'] == 'none' and anim['working']['badgeAfter'] == 'none', \
            'у жалобы в работе две анимации сразу: ' + json.dumps(anim['working'], ensure_ascii=False)
        print('OK   №71: идёт разбор — крутится метка, готов — дышит метка, «проверена» молчит')

        # 1б. Строка «Разбор в фоне» в блоке запуска: видно, что причины уже
        #     ищутся, ещё до нажатия «Запустить работу».
        analysis_row = page.locator('.bug-pack__analysis')
        assert analysis_row.count() == 1, 'нет строки «Разбор в фоне» в блоке запуска'
        row_text = analysis_row.inner_text()
        assert 'Разбор в фоне' in row_text, 'строка разбора: ' + row_text
        assert 'идёт 1' in row_text, 'не видно идущего разбора: ' + row_text
        assert 'готов 1' in row_text, 'не видно готового разбора: ' + row_text

        # 2. В раскрытой карточке — подробный блок разбора.
        page.evaluate("""() => {
            const items = [...document.querySelectorAll('.bug-admin-item')];
            const card = items.find(el => el.textContent.includes('миниатюра скриншота'));
            const head = card && card.querySelector('.bug-admin-item__head');
            if (head) head.click();
        }""")
        page.wait_for_timeout(400)
        text = ready.inner_text()
        assert 'Разбор причины: готов' in text, \
            'в раскрытой карточке нет заголовка разбора: ' + text[:400]
        assert 'Что нашли: У миниатюры нет обработчика клика' in text, \
            'в раскрытой карточке нет причины разбора: ' + text[:400]
        assert 'План правки: добавить открытие полноэкранного просмотра' in text, \
            'в раскрытой карточке нет плана правки: ' + text[:400]
        assert 'Уверенность разбора: высокая' in text, \
            'в раскрытой карточке нет уверенности: ' + text[:400]
        page.screenshot(path=str(EVIDENCE / 'expanded.png'))

        # 3. Узкий экран: метки не ломают раскладку.
        page.set_viewport_size({'width': 320, 'height': 720})
        page.wait_for_timeout(300)
        overflow = page.evaluate(OVERFLOW)
        assert overflow is None, f'горизонтальная прокрутка на 320 px: {overflow}'
        page.screenshot(path=str(EVIDENCE / 'narrow.png'))

        assert not logs['pageErrors'], 'ошибки страницы: ' + json.dumps(logs['pageErrors'][:3], ensure_ascii=False)
        # Запросы к живому чат-API идут мимо перехвата (другой домен) и в этот
        # тест не входят — как в bug-mode-browser.py.
        real_failed = [r for r in logs['failed']
                       if r['url'].startswith(origin) or '/api/v1/bugs' in r['url']]
        assert not real_failed, 'неудачные запросы: ' + json.dumps(real_failed[:3], ensure_ascii=False)
        assert not logs['badStatus'], 'ответы с ошибкой: ' + json.dumps(logs['badStatus'][:3], ensure_ascii=False)
        browser.close()
    print('BUG_ANALYSIS_BADGE_OK')


if __name__ == '__main__':
    main()
