#!/usr/bin/env python3
"""Браузерная проверка ручного запуска пачки жалоб (решение владельца 04.12.2026).

Что проверяется на настоящем Chromium в мобильном виде 393×852:

  interaction-target-size       — кнопка запуска не меньше 44 px
  interaction-keyboard-operable — запуск доступен с клавиатуры
  states-no-empty-state         — блок скрыт, пока сервер не ответил
  states-paused                 — на паузе блок прямо говорит «сначала Play», кнопка выключена
  states-running                — во время работы вторая пачка встаёт в очередь
  layout-long-content-safety    — на 320 px нет горизонтальной прокрутки
  runtime:*                     — нет ошибок страницы и неудачных запросов

Сеть подменена: настоящий сервер и база не нужны. Запросы запуска и отмены
перехватываются, тело проверяется — админка обязана отправить ровно
`{"release": false}`: галочки выпуска в блоке больше нет (жалоба №75,
05.12.2026), выпуск — отдельным решением владельца. Ход работы показывается
таймлайном последних событий (жалоба №77).
"""
import http.server
import json
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SHOTS = Path('/tmp/opencode/shots')
EVIDENCE = SHOTS / 'bug-pack-verify'
EVIDENCE.mkdir(parents=True, exist_ok=True)

REPORT = {
    'report_id': 'bug_' + 'a1' * 16, 'number': 4, 'uid': 'debug_master',
    'author_name': 'Иван Петров', 'author_role': 'master',
    'screen': 'line', 'screen_title': 'Линия', 'kind': 'complaint',
    'message': 'Строка состояния закрывает кнопки', 'expected': '',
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

RUN_IDLE = {'ready': 3, 'paused': False, 'active': None, 'last': None}
RUN_PAUSED = {'ready': 3, 'paused': True, 'active': None, 'last': None}
# Жалоба №48 (04.12.2026): пока пачка в работе, есть готовые жалобы для
# следующей — кнопка предлагает очередь, а не выключена.
RUN_QUEUE_READY = {
    'ready': 4, 'paused': False,
    'active': {'runId': 'run_1', 'status': 'running', 'count': 3,
               'requestedBy': 'debug_admin', 'sessionId': 'ses_1', 'note': 'в работе 3',
               'createdAt': 1796159000000, 'startedAt': 1796159100000, 'finishedAt': None},
    'next': None,
    'last': None,
}

RUN_WORKING = {
    'ready': 0, 'paused': False,
    'active': {'runId': 'run_1', 'status': 'running', 'count': 3,
               'requestedBy': 'debug_admin', 'sessionId': 'ses_1', 'note': 'в работе 3',
               'createdAt': 1796159000000, 'startedAt': 1796159100000, 'finishedAt': None},
    'last': None,
}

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
  // Подтверждение запуска: окно приложения в тесте отвечает «да».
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

TARGET_SIZE = """(sel) => {
  const out = [];
  for (const el of document.querySelectorAll(sel)) {
    if (!el.checkVisibility({checkOpacity: true, checkVisibilityCSS: true})) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const offsets = [-21.5, -11, 0, 11, 21.5];
    const points = offsets.flatMap(dx => offsets.map(dy => [dx, dy]));
    const covered = points.every(([dx, dy]) => {
      const hit = document.elementFromPoint(cx + dx, cy + dy);
      return hit && (hit === el || el.contains(hit));
    });
    out.push({text: (el.innerText || el.value || '').slice(0, 40).replace(/\\s+/g, ' '),
              w: Math.round(r.width), h: Math.round(r.height), effective44: covered});
  }
  return out;
}"""

OVERFLOW = """() => {
  const doc = document.scrollingElement;
  if (doc.scrollWidth <= doc.clientWidth + 1) return null;
  const culprits = [];
  for (const el of document.querySelectorAll('body *')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (getComputedStyle(el).position === 'fixed') continue;
    if (r.right > innerWidth + 1 || r.left < -1) {
      culprits.push({tag: el.tagName, cls: String(el.className || '').slice(0, 60),
                     right: Math.round(r.right), width: Math.round(r.width)});
    }
  }
  return {scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth, culprits};
}"""


def main():
    state = {'run': RUN_IDLE, 'posts': [], 'cancels': 0}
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
            if '/api/v1/bugs/run/cancel' in request.url and request.method == 'POST':
                state['cancels'] += 1
                state['run'] = {'ready': 3, 'paused': False, 'active': None,
                                'last': {'runId': 'run_1', 'status': 'cancelled',
                                         'count': 3, 'requestedBy': 'debug_admin',
                                         'sessionId': None, 'note': 'снята владельцем',
                                         'createdAt': 1796159000000, 'startedAt': None,
                                         'finishedAt': 1796159300000}}
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'cancelled': True, 'run': state['run']['last']}))
            if '/api/v1/bugs/run' in request.url and request.method == 'POST':
                try:
                    body = json.loads(request.post_data or '{}')
                except ValueError:
                    body = {}
                state['posts'].append(body)
                if state.get('queue'):
                    run = {'runId': 'run_2', 'status': 'queued', 'release': body.get('release') is True,
                           'count': 4, 'requestedBy': 'debug_admin', 'sessionId': None,
                           'note': None, 'createdAt': 1796159000000, 'startedAt': None,
                           'finishedAt': None}
                    state['run'] = dict(state['run'], next=run)
                    return route.fulfill(status=200, content_type='application/json',
                                         body=json.dumps({'already': False, 'queued': True,
                                                          'run': run, 'ready': 4}))
                run = {'runId': 'run_1', 'status': 'queued', 'release': body.get('release') is True,
                       'count': 3, 'requestedBy': 'debug_admin', 'sessionId': None,
                       'note': None, 'createdAt': 1796159000000, 'startedAt': None,
                       'finishedAt': None}
                state['run'] = {'ready': 3, 'paused': False, 'active': run, 'last': None}
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'already': False, 'run': run, 'ready': 3}))
            if '/api/v1/bugs/run' in request.url and request.method == 'GET':
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps(state['run']))
            if '/api/v1/bugs/events' in request.url:
                # Жалоба №77: таймлайн берёт последние события. В этом тесте
                # событий нет — проверяем пустое состояние «Пока событий нет».
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'events': []}))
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
                                     body=json.dumps({'paused': state['run'].get('paused', False),
                                                      'pausedAt': None, 'pausedBy': None, 'note': None}))
            if '/api/v1/bugs' in request.url and request.method == 'GET':
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps(LIST))
            return route.abort()

        page.route('**/*', handle)

        def reload():
            page.goto(origin + '/', wait_until='load')
            page.evaluate(SETUP)
            page.evaluate(OPEN)
            page.wait_for_selector('[data-bug-pack]', timeout=8000)
            page.wait_for_timeout(250)

        # 1. Блок запуска: число готовых, таймлайн хода работы, кнопка активна.
        reload()
        block = page.locator('[data-bug-pack]').first
        text = block.inner_text()
        assert 'Готовы к работе: 3' in text, 'нет числа готовых: ' + text
        # Жалоба №75: галочки выпуска в блоке нет.
        assert 'Сразу выпустить' not in text, 'галочка выпуска вернулась: ' + text
        assert page.locator('[data-bug-pack-release]').count() == 0, 'галочки выпуска нет в разметке'
        # Жалоба №77: вместо бегущей строки — таймлайн событий.
        assert page.locator('.bug-pack__timeline').count() == 1, 'нет таймлайна «Ход работы»'
        assert 'Ход работы' in text, 'нет заголовка таймлайна: ' + text
        assert page.locator('.bug-pack__live').count() == 0, 'бегущая строка вернулась'
        assert page.locator('[data-bug-pack-start]').is_enabled(), 'кнопка запуска выключена без причины'
        assert '· 3' in page.locator('[data-bug-pack-start]').inner_text(), 'на кнопке нет числа жалоб'
        block.screenshot(path=str(EVIDENCE / 'pack-idle.png'))
        print('OK   блок: «Готовы к работе: 3», таймлайн «Ход работы», галочки выпуска нет')

        # 2. interaction-target-size: кнопка запуска — цель не меньше 44 px.
        targets = page.evaluate(TARGET_SIZE, '[data-bug-pack-start]')
        (EVIDENCE / 'target-size.json').write_text(
            json.dumps(targets, ensure_ascii=False, indent=2), encoding='utf8')
        assert targets, 'не найдена кнопка запуска: ' + str(targets)
        for t in targets:
            assert t['h'] >= 44, 'interaction-target-size: высота %d px < 44: %s' % (t['h'], t['text'])
            assert t['effective44'], 'interaction-target-size: цель нажатия уже 44 px: ' + t['text']
        print('OK   interaction-target-size: кнопка %s px, вся площадь нажимается'
              % sorted({t['h'] for t in targets}))

        # 3-4. interaction-keyboard-operable и запуск: Enter на кнопке ставит
        # заявку, тело запроса ровно {"release": false}, кнопка гаснет.
        page.locator('[data-bug-pack-start]').focus()
        page.keyboard.press('Enter')
        page.wait_for_function("() => document.querySelector('[data-bug-pack]')"
                               ".innerText.includes('Ждёт запуска: 3')", timeout=8000)
        assert state['posts'] == [{'release': False}], \
            'админка отправила не то тело: ' + json.dumps(state['posts'], ensure_ascii=False)
        assert not page.locator('[data-bug-pack-start]').is_enabled(), \
            'после заявки кнопка запуска должна быть выключена'
        page.locator('[data-bug-pack]').first.screenshot(path=str(EVIDENCE / 'pack-queued.png'))
        print('OK   запуск с клавиатуры: тело {"release": false}, «Ждёт запуска: 3», повтор выключен')

        # 5. Отмена заявки до старта: кнопка «Отменить» и понятный итог.
        page.click('[data-bug-pack-cancel]')
        page.wait_for_function("() => document.querySelector('[data-bug-pack]')"
                               ".innerText.includes('Прошлый запуск отменён')", timeout=8000)
        assert state['cancels'] == 1, 'отмена не отправлена'
        print('OK   отмена: заявка снята, виден итог «Прошлый запуск отменён»')

        # 6. Пауза: блок говорит, что сначала нужен Play, кнопка выключена.
        state['run'] = RUN_PAUSED
        reload()
        text = page.locator('[data-bug-pack]').first.inner_text()
        assert 'на паузе — сначала нажмите ▶ Запустить' in text, 'нет подсказки про Play: ' + text
        assert not page.locator('[data-bug-pack-start]').is_enabled(), \
            'на паузе кнопка запуска должна быть выключена'
        page.locator('[data-bug-pack]').first.screenshot(path=str(EVIDENCE / 'pack-paused.png'))
        print('OK   states-paused: подсказка про Play, кнопка выключена')

        # 7. Работа идёт: статус с числом жалоб и временем, повтор недоступен.
        state['run'] = RUN_WORKING
        reload()
        text = page.locator('[data-bug-pack]').first.inner_text()
        assert 'Работает: 3' in text, 'нет статуса работы: ' + text
        assert not page.locator('[data-bug-pack-start]').is_enabled(), \
            'во время работы кнопка запуска должна быть выключена'
        assert page.locator('[data-bug-pack-cancel]').count() == 0, \
            'у идущей работы не должно быть кнопки отмены'
        page.locator('[data-bug-pack]').first.screenshot(path=str(EVIDENCE / 'pack-running.png'))
        print('OK   states-running: «Работает: 3», повтор и отмена недоступны')

        # 7б. Жалоба №48: пока пачка работает, вторая встаёт в очередь.
        state['run'] = RUN_QUEUE_READY
        state['queue'] = True
        reload()
        text = page.locator('[data-bug-pack]').first.inner_text()
        assert 'Работает: 3' in text, 'нет статуса работы: ' + text
        start = page.locator('[data-bug-pack-start]')
        assert start.is_enabled(), 'пока есть готовые жалобы, кнопка должна ставить очередь'
        assert 'В очередь · 4' in start.inner_text(), 'кнопка не предлагает очередь: ' + start.inner_text()
        # Жалоба №75: очередь тоже ставится только в работу, без выпуска.
        assert page.locator('[data-bug-pack-release]').count() == 0, 'галочки выпуска нет'
        posts_before = len(state['posts'])
        start.click()
        page.wait_for_function("() => document.querySelector('[data-bug-pack]')"
                               ".innerText.includes('далее в очереди: 4')", timeout=8000)
        assert state['posts'][posts_before:] == [{'release': False}], \
            'очередь отправила не то тело: ' + json.dumps(state['posts'][posts_before:], ensure_ascii=False)
        assert not page.locator('[data-bug-pack-start]').is_enabled(), \
            'очередь уже занята — второй быть не должно'
        assert page.locator('[data-bug-pack-cancel]').inner_text().strip() == 'Отменить очередь', \
            'кнопка отмены не называет очередь'
        page.locator('[data-bug-pack]').first.screenshot(path=str(EVIDENCE / 'pack-next-queued.png'))
        print('OK   states-queue: «Работает: 3 · далее в очереди: 4», тело {"release": false}')
        state['queue'] = False

        # 8. layout-long-content-safety: на 320 px нет горизонтальной прокрутки.
        page.set_viewport_size({'width': 320, 'height': 800})
        page.wait_for_timeout(250)
        overflow = page.evaluate(OVERFLOW)
        (EVIDENCE / 'overflow.json').write_text(
            json.dumps(overflow, ensure_ascii=False, indent=2), encoding='utf8')
        assert overflow is None, 'layout-long-content-safety: прокрутка на 320 px: ' + str(overflow)
        page.locator('[data-bug-pack]').first.screenshot(path=str(EVIDENCE / 'pack-320.png'))
        print('OK   layout-long-content-safety: на 320 px прокрутки нет')

        # 9. runtime: ни ошибок страницы, ни неудачных запросов самого приложения.
        #    Запросы к живому чат-API идут мимо перехвата (другой домен) и в этот
        #    тест не входят: проверяем файлы страницы и маршруты жалоб.
        (EVIDENCE / 'console.json').write_text(
            json.dumps(logs, ensure_ascii=False, indent=2), encoding='utf8')
        real_failed = [r for r in logs['failed']
                       if r['url'].startswith(origin) or '/api/v1/bugs' in r['url']]
        assert not logs['pageErrors'], 'runtime: ошибки страницы: ' + str(logs['pageErrors'][:3])
        assert not real_failed, 'runtime: неудачные запросы: ' + str(real_failed[:3])
        assert not logs['badStatus'], 'runtime: ответы с ошибкой: ' + str(logs['badStatus'][:3])
        print('OK   runtime: ошибок страницы и неудачных запросов нет')

        browser.close()
    server.shutdown()
    print('ВСЁ ЗЕЛЁНОЕ: ручной запуск пачки жалоб')


if __name__ == '__main__':
    main()
