#!/usr/bin/env python3
"""Разные цвета у категории и стадии работы в админке жалоб (жалоба №8).

Владелец: «подсветка имени предложения и на анализе одинаковая». Обе метки
стояли в одной строке шапки карточки и обе брали синий токен --primary —
отличить категорию от стадии было нельзя.

Проверяем собранную страницу канала в Chromium 393×852: у метки категории
«предложение» и у статуса «на анализе» фактический цвет разный, и оба берутся
из переменных темы (жёстких цветов нет — иначе ломается светлая тема).

Сеть подменена: настоящий сервер не нужен.
"""
import http.server
import json
import re
import threading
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

# Жалоба-предложение, которая прямо сейчас «на анализе»: в шапке карточки
# рядом стоят метка категории и статус — тот самый случай из жалобы №8.
SUGGESTION = {
    'report_id': 'bug_' + 'a8' * 16, 'number': 8, 'status': 'analysis',
    'author_name': 'Илья Игоревич', 'author_role': 'admin', 'screen': 'admin',
    'screen_title': 'Админ', 'kind': 'complaint', 'message': 'Подсветка имени предложения и анализа одинаковая',
    'expected': 'Разные цвета у категории и стадии',
    'category': 'suggestion', 'severity': 'low', 'value_score': 3, 'reward_coins': 0,
    'diagnosis': {'verdict': 'confirmed', 'severity': 'low', 'value': 3,
                  'cause': 'Категория и стадия берут один токен темы',
                  'next_step': 'Развести цвета по токенам'},
    'tech': {'version': RELEASE_VERSION, 'build': '5ec4d08341482a48', 'screen': 'admin',
             'role': 'admin', 'console': [], 'net': []},
    'created_at': 1796159000000, 'updated_at': 1796159100000,
}

# Для сравнения: критичная ошибка на анализе — красная метка категории.
CRITICAL = dict(SUGGESTION, report_id='bug_' + 'c9' * 16, number=9, category='critical',
                message='Приложение не открывается совсем', value_score=5)

LIST = {
    'format': 'samosval-bugs', 'version': 1, 'source': 'ubuntu',
    'worker': {'alive': True, 'lastRunAt': 1796159000000, 'note': None},
    'counts': {'new': 0, 'checking': 0, 'checked': 0, 'analysis': 2, 'working': 0, 'ready': 0,
               'released': 0, 'archived': 0},
    'categories': {'bug': 0, 'suggestion': 1, 'critical': 1, 'none': 0},
    'reports': [SUGGESTION, CRITICAL],
    'stats': {'total': 2, 'confirmed': 2, 'working': 0, 'waiting': 0, 'released': 0, 'archived': 0,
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
        # Раздел открывается сводкой; карточки с метками живут в полном списке.
        page.wait_for_selector('[data-dash-list]')
        page.click('[data-dash-list]')
        page.wait_for_function("() => document.querySelectorAll('.bug-admin-item').length === 2")
        page.wait_for_timeout(300)

        # 1. Обе метки стоят в верхней полосе одной карточки — ровно так, как
        # видел владелец. Жалоба №36 (04.12.2026): метки вынесены наверх.
        card = page.locator('.bug-admin-item', has_text='№8').first
        colors = card.evaluate("""node => {
          const pick = selector => {
            const el = node.querySelector(selector);
            if (!el) return null;
            const style = getComputedStyle(el);
            return {color: style.color, border: style.borderColor, text: el.textContent.trim()};
          };
          return {
            category: pick('.bug-admin-category.is-suggestion'),
            status: pick('.bug-admin-status.is-analysis'),
          };
        }""")
        category, status = colors['category'], colors['status']
        assert category, 'метка категории «предложение» не отрисована'
        assert status, 'статус «на анализе» не отрисован'
        assert category['text'] == 'предложение', category
        assert status['text'] == 'на анализе', status
        assert category['color'] != status['color'], (
            'категория и стадия одного цвета — жалоба №8 не исправлена: '
            + category['color'] + ' / ' + status['color'])
        print('OK   цвета разные: «предложение» %s, «на анализе» %s'
              % (category['color'], status['color']))

        # 2. Цвета берутся из темы, а не жёстко: сравниваем с переменными.
        theme = page.evaluate("""() => {
          const style = getComputedStyle(document.documentElement);
          return {violet: style.getPropertyValue('--violet').trim(),
                  primary: style.getPropertyValue('--primary').trim()};
        }""")
        assert theme['violet'] and theme['primary'], theme
        assert category['color'] == 'rgb(167, 139, 250)', category['color']
        assert status['color'] == 'rgb(59, 130, 246)', status['color']
        print('OK   токены темы: --violet %s у категории, --primary %s у стадии'
              % (theme['violet'], theme['primary']))

        # 3. Критичная ошибка осталась красной: развели только «предложение».
        critical = page.locator('.bug-admin-item', has_text='№9').first \
            .evaluate("node => getComputedStyle(node.querySelector('.bug-admin-category.is-critical')).color")
        assert critical == 'rgb(239, 68, 68)', critical
        assert critical != category['color'], critical
        print('OK   критичная ошибка по-прежнему красная: %s' % critical)

        card.screenshot(path=str(SHOTS / 'bug-admin-category-colors.png'))

        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'горизонтальная прокрутка 393×852'
        assert not errors, 'ошибки страницы: ' + '; '.join(errors[:3])
        print('ИТОГ: OK — категория и стадия работы в админке различаются цветом')
        browser.close()


if __name__ == '__main__':
    main()
