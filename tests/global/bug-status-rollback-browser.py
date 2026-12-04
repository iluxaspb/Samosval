#!/usr/bin/env python3
"""Статусы жалоб и «Прошлые версии» в админке (жалобы №47–50, 04.12.2026).

Проверяем то, что видит владелец, на собранной странице канала:

1. Статус «обдумывается» нейтрального цвета темы, а не фиолетового, как метка
   предложения (жалоба №47).
2. Рабочие статусы (проверяется, разбор, в работе, обдумывается) крутят ободок,
   а статусы, ждущие шага владельца (новая, проверена, ждёт выпуска), плавно
   пульсируют (жалоба №49).
3. При включённом «уменьшить движение» обе анимации выключены.
4. Внизу сводки есть кнопка «Прошлые версии»; окно показывает историю и кнопку
   «Вернуть», откат подтверждается и уходит одной заявкой с версией (жалоба №50).

Chromium 393×852. Сеть подменена: настоящий сервер и база не нужны.
"""
import http.server
import json
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SHOTS = Path('/tmp/opencode/shots')
EVIDENCE = SHOTS / 'bug-status-rollback'
EVIDENCE.mkdir(parents=True, exist_ok=True)

REPORT = {
    'report_id': 'bug_' + 'b2' * 16, 'number': 5, 'uid': 'debug_master',
    'author_name': 'Иван Петров', 'author_role': 'master',
    'screen': 'line', 'screen_title': 'Линия', 'kind': 'complaint',
    'message': 'Кнопка не нажимается', 'expected': '',
    'tech': {}, 'category': 'bug', 'severity': 'medium', 'value_score': 3,
    'reward_coins': 0, 'diagnosis': {'verdict': 'confirmed'},
    'steps': [], 'notes': [], 'status': 'checked',
    'created_at': 1796159000000, 'updated_at': 1796159100000,
}

LIST = {
    'format': 'samosval-bugs', 'version': 1, 'source': 'ubuntu',
    'worker': {'alive': True, 'lastRunAt': 1796159000000, 'note': None},
    'counts': {'new': 0, 'checking': 0, 'checked': 1, 'analysis': 0, 'working': 0,
               'ready': 0, 'released': 0, 'archived': 0},
    'categories': {'bug': 1, 'suggestion': 0, 'critical': 0, 'none': 0},
    'reports': [REPORT],
    'stats': {'total': 1, 'confirmed': 1, 'working': 0, 'waiting': 0, 'released': 0,
              'archived': 0, 'authors': [], 'fixers': []},
}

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
  wtSession = {profile: {uid: 'debug_admin', email: 'admin@example.test', nickname: 'Админ',
                         role: 'admin', status: 'active', revision: 1, bugReport: true},
               accessToken: 'qa-token', refreshToken: '', expiresAt: Date.now() + 3600000};
  // Подтверждение отката: окно приложения в тесте отвечает «да».
  window.appConfirm = () => Promise.resolve(true);
  if (typeof updateNavUI === 'function') updateNavUI();
  return true;
}"""

OPEN = """() => {
  document.getElementById('authOverlay').style.display = 'none';
  document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
  document.getElementById('tab-admin').classList.add('active');
  switchAdminTab('bugs', document.querySelector('[onclick*="bugs"]'));
}"""

# Пробы статусов: цвет «обдумывается» против метки предложения и цвета темы.
CHIPS = """() => {
  const host = document.createElement('div');
  host.id = 'statusProbe';
  host.style.position = 'fixed';
  host.style.left = '-9999px';
  host.innerHTML = [
    '<span class="bug-admin-status is-mulling" data-p="mulling">обдумывается</span>',
    '<span class="bug-admin-status is-working" data-p="working">в работе</span>',
    '<span class="bug-admin-status is-checking" data-p="checking">проверяется</span>',
    '<span class="bug-admin-status is-analysis" data-p="analysis">разбор</span>',
    '<span class="bug-admin-status is-new" data-p="new">новая</span>',
    '<span class="bug-admin-status is-checked" data-p="checked">проверена</span>',
    '<span class="bug-admin-status is-ready" data-p="ready">ждёт выпуска</span>',
    '<span class="bug-admin-cat is-suggestion" data-p="suggestion">предложение</span>',
    '<span id="textProbe" style="color: var(--text)">тема</span>',
  ].join('');
  document.body.append(host);
  const out = {};
  for (const el of host.querySelectorAll('[data-p]')) {
    const cs = getComputedStyle(el);
    out[el.dataset.p] = {
      color: cs.color,
      after: getComputedStyle(el, '::after').animationName,
      before: getComputedStyle(el, '::before').animationName,
    };
  }
  out.text = getComputedStyle(document.getElementById('textProbe')).color;
  host.remove();
  return out;
}"""


def main():
    state = {'rollbacks': [], 'state': {'active': None, 'last': None}}
    logs = {'pageErrors': [], 'failed': []}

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
        page.on('requestfailed', lambda r: logs['failed'].append(r.url))

        def handle(route, request):
            if request.url.startswith(origin):
                return route.continue_()
            if '/api/v1/bugs/releases/rollback' in request.url:
                if request.method == 'POST':
                    body = json.loads(request.post_data or '{}')
                    state['rollbacks'].append(body)
                    return route.fulfill(status=200, content_type='application/json',
                                         body=json.dumps({'already': False, 'request': {
                                             'requestId': 'rbk_1', 'status': 'queued',
                                             'version': body.get('version'), 'build': '',
                                             'note': None, 'requestedBy': 'debug_admin',
                                             'createdAt': 1796159000000, 'startedAt': None,
                                             'finishedAt': None}}))
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps(state['state']))
            if '/api/v1/bugs/run' in request.url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'ready': 0, 'paused': False,
                                                      'active': None, 'last': None}))
            if '/api/v1/bugs/quarantine' in request.url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'counts': {'quarantined': 0}, 'items': []}))
            if '/api/v1/bugs/plan' in request.url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'counts': {}, 'items': []}))
            if '/api/v1/bugs/batches' in request.url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'format': 'samosval-bug-batches', 'version': 1,
                                                      'pending': [], 'batches': []}))
            if '/api/v1/bugs/service' in request.url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'paused': False, 'pausedAt': None,
                                                      'pausedBy': None, 'note': None}))
            if '/api/v1/bugs/events' in request.url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'events': []}))
            if '/api/v1/bugs' in request.url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps(LIST))
            return route.abort()

        page.route('**/*', handle)
        page.goto(origin + '/', wait_until='load')
        page.evaluate(SETUP)
        page.evaluate(OPEN)
        page.wait_for_selector('[data-bug-pack]', timeout=8000)
        page.wait_for_timeout(300)

        # 1. Цвет статуса «обдумывается» (жалоба №47).
        chips = page.evaluate(CHIPS)
        (EVIDENCE / 'status-chips.json').write_text(
            json.dumps(chips, ensure_ascii=False, indent=2), encoding='utf8')
        assert chips['mulling']['color'] == chips['text'], \
            '«обдумывается» не цвета темы: %s против %s' % (chips['mulling']['color'], chips['text'])
        assert chips['mulling']['color'] != chips['suggestion']['color'], \
            '«обдумывается» всё ещё фиолетовый, как «предложение»: ' + chips['mulling']['color']
        print('OK   цвет: «обдумывается» %s — как текст темы, а не «предложение»'
              % chips['mulling']['color'])

        # 2. Рабочие статусы крутят ободок, статусы-шаги пульсируют (жалоба №49).
        for name in ('checking', 'analysis', 'working', 'mulling'):
            assert chips[name]['after'] == 'bug-status-spin', \
                'рабочий статус %s не крутится: %r' % (name, chips[name]['after'])
        for name in ('new', 'checked', 'ready'):
            assert chips[name]['before'] == 'bug-status-pulse', \
                'статус-шаг %s не пульсирует: %r' % (name, chips[name]['before'])
        print('OK   движение: рабочие статусы крутят ободок, статусы-шаги плавно пульсируют')

        # 3. «Уменьшить движение» выключает обе анимации.
        calm = browser.new_context(viewport={'width': 393, 'height': 852},
                                   is_mobile=True, has_touch=True, reduced_motion='reduce')
        calm_page = calm.new_page()
        calm_page.route('**/*', handle)
        calm_page.goto(origin + '/', wait_until='load')
        calm_page.evaluate(SETUP)
        calm_chips = calm_page.evaluate(CHIPS)
        (EVIDENCE / 'status-chips-reduced.json').write_text(
            json.dumps(calm_chips, ensure_ascii=False, indent=2), encoding='utf8')
        for name, chip in calm_chips.items():
            if not isinstance(chip, dict):
                continue
            assert chip['after'] in ('none', ''), \
                'при «уменьшить движение» %s всё ещё крутится: %r' % (name, chip['after'])
            assert chip['before'] in ('none', ''), \
                'при «уменьшить движение» %s всё ещё пульсирует: %r' % (name, chip['before'])
        calm.close()
        print('OK   «уменьшить движение»: обе анимации выключены')

        # 4. «Прошлые версии» внизу сводки и окно с историей (жалоба №50).
        button = page.locator('[data-bug-rollback-open]')
        assert button.count() == 1, 'нет кнопки «Прошлые версии»'
        assert 'Прошлые версии' in button.inner_text(), 'подпись кнопки: ' + button.inner_text()
        bottom = page.evaluate("""() => {
          const btn = document.querySelector('[data-bug-rollback-open]');
          const footer = document.querySelector('.bug-dashboard__footer');
          return {below: Boolean(footer) && btn.getBoundingClientRect().top > footer.getBoundingClientRect().top,
                  visible: btn.checkVisibility({checkOpacity: true, checkVisibilityCSS: true})};
        }""")
        assert bottom['visible'], 'кнопка «Прошлые версии» не видна'
        assert bottom['below'], 'кнопка «Прошлые версии» не внизу сводки'
        page.locator('[data-bug-rollback]').screenshot(path=str(EVIDENCE / 'rollback-button.png'))
        print('OK   кнопка «Прошлые версии» стоит внизу сводки')

        button.click()
        page.wait_for_selector('#bugRollbackDialog[open]', timeout=5000)
        dialog_text = page.locator('#bugRollbackDialog').inner_text()
        assert 'Прошлые версии' in dialog_text, 'нет заголовка окна: ' + dialog_text[:200]
        assert 'сейчас' in dialog_text, 'текущая версия не отмечена'
        assert 'без нейросети' in dialog_text, 'нет честной подсказки про откат'
        backs = page.locator('#bugRollbackDialog [data-bug-rollback-version]')
        assert backs.count() >= 1, 'в окне нет кнопки «Вернуть»'
        target = backs.first.get_attribute('data-bug-rollback-version')
        assert page.locator('#bugRollbackDialog').screenshot(
            path=str(EVIDENCE / 'rollback-dialog.png')) is not None
        print('OK   окно: история версий, «сейчас» у текущей, кнопки «Вернуть»')

        # 5. Откат подтверждается и уходит одной заявкой с версией.
        backs.first.click()
        page.wait_for_function(
            "() => document.querySelector('#bugRollbackDialog') === null", timeout=8000)
        page.wait_for_timeout(200)
        assert state['rollbacks'] == [{'version': target}], \
            'откат отправил не то тело: ' + json.dumps(state['rollbacks'], ensure_ascii=False)
        print('OK   откат на %s: подтверждение, тело {"version": "%s"}' % (target, target))

        # 6. runtime: ошибок страницы нет.
        (EVIDENCE / 'console.json').write_text(
            json.dumps(logs, ensure_ascii=False, indent=2), encoding='utf8')
        assert not logs['pageErrors'], 'ошибки страницы: ' + json.dumps(logs['pageErrors'], ensure_ascii=False)
        print('OK   runtime: ошибок страницы нет')

        context.close()
        browser.close()
    server.shutdown()
    print('ИТОГ: OK — статусы, движение и «Прошлые версии» проверены в браузере')


if __name__ == '__main__':
    main()
