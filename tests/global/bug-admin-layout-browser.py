#!/usr/bin/env python3
"""Админка жалоб: компактная раскладка (жалоба №29, 04.12.2026).

Проверяем собранную страницу канала в настоящем Chromium 393×852. Владелец
просил:

  1. «Запустить работу» и квадратик Play/Пауза — одна строка; «Ход работы»
     над ними таймлайном (жалоба №77).
  2. Сводка стоит вплотную к этому блоку, а числа не повторяются трижды.
  3. «План на будущее» — обычная категория, отдельной кнопки-бара нет.
  4. «Показать все · N» у секций нет: полный список открывает заголовок.
  5. Панель выбора появляется только когда отмечена жалоба, и стоит одной
     строкой.

Сеть подменена: настоящий сервер не нужен.
"""
import http.server
import json
import re
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path('/home/iluxa/.local/share/opencode/worktree/83b6a4/testline-direction-material')
SHOTS = Path('/tmp/opencode/shots')
EVIDENCE = SHOTS / 'bug-admin-layout'
EVIDENCE.mkdir(parents=True, exist_ok=True)

SHELL = (ROOT / 'working-test' / 'source' / 'shell.html').read_text(encoding='utf8')
RELEASE_VERSION = re.search(r'name="working-test-version"\s+content="([^"]+)"', SHELL).group(1)


def report(letter, number, status, message, category='bug'):
    return {
        'report_id': 'bug_' + letter * 16, 'number': number, 'uid': 'debug_master',
        'author_name': 'Иван Петров', 'author_role': 'master',
        'screen': 'line', 'screen_title': 'Линия', 'kind': 'complaint',
        'message': message, 'expected': '',
        'tech': {'version': RELEASE_VERSION, 'build': '3ca9dec4d583a507', 'screen': 'line',
                 'role': 'master', 'console': [], 'net': []},
        'category': category, 'severity': 'medium', 'value_score': 3, 'reward_coins': 0,
        'diagnosis': {'verdict': 'confirmed', 'cause': 'причина', 'next_step': 'шаг'},
        'steps': [], 'notes': [], 'status': status,
        'created_at': 1796159000000, 'updated_at': 1796159100000,
    }


REPORTS = [
    report('a1', 5, 'ready', 'Кнопка режима таблицы не переключает вид'),
    report('b2', 4, 'released', 'Два состояния таблицы'),
    report('c3', 3, 'checked', 'Не видно имени второго участника', 'suggestion'),
    report('d4', 2, 'new', 'Сводка занимает много места'),
    report('e5', 1, 'working', 'Долго грузится табель'),
]

LIST = {
    'format': 'samosval-bugs', 'version': 1, 'source': 'ubuntu',
    'worker': {'alive': True, 'lastRunAt': 1796159000000, 'note': None},
    'counts': {'new': 1, 'checking': 0, 'checked': 1, 'analysis': 0, 'working': 1,
               'ready': 1, 'released': 1, 'archived': 0},
    'categories': {'bug': 3, 'suggestion': 1, 'critical': 0, 'none': 0},
    'reports': REPORTS,
    'stats': {'total': 5, 'confirmed': 3, 'working': 1, 'waiting': 1, 'released': 0,
              'awaitingRelease': 1, 'archived': 0, 'published': 4,
              # Жалоба №60: сервер по-прежнему присылает оба списка, но
              # показывать надо только авторов — «кто довёл до выпуска»
              # повторял тех же людей и те же числа.
              'authors': [{'name': 'Иван Петров', 'reports': 5, 'confirmed': 3, 'released': 4}],
              'fixers': [{'name': 'Иван Петров', 'released': 4, 'avgHours': 1.2}]},
}

SETUP = """() => {
  hasPermission = () => true; hasTabAccess = () => true; permissionsLoaded = true;
  currentUserRole = 'admin'; currentUserStatus = 'active'; currentUid = 'debug_admin';
  currentEmail = 'admin@example.test';
  document.body.setAttribute('data-perms-ready', '1');
  document.body.setAttribute('data-release-admin', '1');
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

GEOMETRY = """() => {
  const rect = sel => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width),
            h: Math.round(r.height), right: Math.round(r.right), bottom: Math.round(r.bottom)};
  };
  return {
    pack: rect('[data-bug-pack]'),
    run: rect('[data-bug-pack-start]'),
    timeline: rect('.bug-pack__timeline'),
    pause: rect('[data-bug-service-pause]'),
    summary: rect('[data-bug-summary]'),
    list: rect('[data-bug-dash-list]'),
    lastCard: (() => {
      const cards = document.querySelectorAll('[data-bug-dash-list] .bug-admin-item');
      const el = cards[cards.length - 1];
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {x: Math.round(r.x), y: Math.round(r.y), bottom: Math.round(r.bottom)};
    })(),
  };
}"""


def main():
    state = {'run': {'ready': 2, 'paused': False, 'active': None, 'last': None}}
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
        page.on('requestfailed', lambda r: logs['failed'].append(
            {'url': r.url, 'reason': (r.failure or {}).get('errorText')
             if isinstance(r.failure, dict) else r.failure}))

        def handle(route, request):
            url = request.url
            if url.startswith(origin):
                return route.continue_()
            if '/api/v1/bugs/run' in url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps(state['run']))
            if '/api/v1/bugs/quarantine' in url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'counts': {'quarantined': 0}, 'items': []}))
            if '/api/v1/bugs/plan' in url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'counts': {'planned': 2, 'working': 1},
                                                      'items': []}))
            if '/api/v1/bugs/batches' in url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'format': 'samosval-bug-batches',
                                                      'version': 1, 'pending': [], 'batches': []}))
            if '/api/v1/bugs/service' in url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'paused': False, 'pausedAt': None,
                                                      'pausedBy': None, 'note': None}))
            if '/api/v1/bugs/events' in url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'events': []}))
            if '/api/v1/bugs' in url and request.method == 'GET':
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps(LIST))
            return route.abort()

        page.route('**/*', handle)
        page.goto(origin + '/', wait_until='load')
        page.evaluate(SETUP)
        page.evaluate(OPEN)
        page.wait_for_selector('[data-bug-pack]', timeout=8000)
        page.wait_for_timeout(400)

        # 0. Жалобы №56 и №58 (05.12.2026): над списком жалоб нет заголовка
        # «👑 Админ-панель» — раздел и так открыт, а строка с отступом съедала
        # 26 px вверху экрана. Вкладки админки идут сразу под шапкой.
        heading = page.get_by_text('Админ-панель', exact=False).count()
        assert heading == 0, 'заголовок «Админ-панель» остался над списком жалоб'
        gap = page.evaluate("""() => {
          const header = document.getElementById('mainHeader').getBoundingClientRect();
          const tabs = document.querySelector('#tab-admin .admin-tabs').getBoundingClientRect();
          return {gap: Math.round(tabs.top - header.bottom), tabsTop: Math.round(tabs.top),
                  visible: tabs.height > 0};
        }""")
        assert gap['visible'], f'вкладки админки не отрисованы: {gap}'
        assert gap['gap'] <= 12, f'над вкладками админки пустая полоса {gap["gap"]} px'
        print(f'OK   над списком жалоб нет заголовка-пустышки: вкладки через {gap["gap"]} px после шапки')

        # 1. Запуск и квадратик паузы — одна строка; «Ход работы» — таймлайном
        # над ними (жалоба №77: бегущую строку и кнопку-действие убрали).
        geo = page.evaluate(GEOMETRY)
        (EVIDENCE / 'geometry.json').write_text(
            json.dumps(geo, ensure_ascii=False, indent=2), encoding='utf8')
        for name in ('run', 'pause'):
            assert geo[name], f'нет управления «{name}»'
        assert geo['run']['y'] == geo['pause']['y'], \
            f'запуск и пауза не в одну строку: {geo["run"]} {geo["pause"]}'
        assert geo['run']['x'] < geo['pause']['x'], geo
        assert geo['pause']['w'] >= 44 and geo['pause']['h'] >= 44, \
            f'квадратик меньше 44 px: {geo["pause"]}'
        assert geo['pause']['right'] <= 393, f'строка вылезает за экран: {geo}'
        assert geo['timeline'], 'нет таймлайна «Ход работы»'
        assert geo['timeline']['bottom'] <= geo['run']['y'], \
            f'таймлайн не над кнопками запуска: {geo["timeline"]} {geo["run"]}'
        print('OK   запуск и пауза в одну строку, «Ход работы» таймлайном над ними')
        print('     квадратик %d×%d' % (geo['pause']['w'], geo['pause']['h']))

        # 2. Жалоба №73 (05.12.2026): «Этот блок надо переместить вниз списка
        # жалоб, где последняя жалоба, ниже неё вот этот блок должен быть».
        # Сводка чисел стоит ПОД последней карточкой списка, а не над ним.
        assert geo['list'] and geo['lastCard'], 'список жалоб не отрисован'
        assert geo['list']['y'] > geo['pack']['bottom'], \
            f'список жалоб не под блоком запуска: {geo["list"]}'
        gap = geo['summary']['y'] - geo['lastCard']['bottom']
        assert 0 <= gap <= 24, \
            f'сводка не сразу под последней карточкой: зазор {gap} px'
        assert geo['summary']['y'] > geo['list']['y'], \
            f'сводка осталась выше списка: {geo["summary"]} / {geo["list"]}'
        print('OK   сводка под последней карточкой списка: зазор %d px' % gap)

        # 3. Числа — один блок, без второго блока плиток и без повторов.
        chips = page.locator('[data-bug-summary] .bug-dash-chip').all_inner_texts()
        assert len(chips) >= 9, f'в сводке мало чисел: {chips}'
        assert page.locator('.bug-admin-stats').count() == 0, 'второй блок плиток остался'
        assert page.locator('.bug-dash-counters').count() == 0, 'старый блок счётчиков остался'
        assert page.get_by_text('Показать все', exact=False).count() == 0, \
            'повторяющаяся ссылка «Показать все» осталась'
        print('OK   сводка: %d чисел в одном блоке, повторов нет' % len(chips))

        # 4. «План на будущее» — категория в сводке, отдельного бара нет.
        plan = page.locator('[data-bug-summary] [data-bug-category="plan"]')
        assert plan.count() == 1, 'категории плана нет в сводке'
        assert 'План на будущее' in plan.inner_text(), plan.inner_text()
        bars = page.locator('.bug-admin-bar [data-bug-plan-open]').count()
        assert bars == 0, 'отдельная кнопка-бар плана осталась'
        print('OK   «План на будущее» — категория в сводке, бара нет')

        # 4.1. Жалоба №60 (05.12.2026): рейтинг в сводке один. Второй —
        # «кто довёл до выпуска» — повторял тех же людей и те же числа.
        ratings = page.locator('.bug-admin-rating').all_inner_texts()
        assert len(ratings) == 1, f'рейтингов {len(ratings)}, а нужен один: {ratings}'
        assert 'Кто нашёл' in ratings[0], 'рейтинг авторов пропал: ' + ratings[0]
        assert 'Иван Петров' in ratings[0], 'в рейтинге нет автора: ' + ratings[0]
        assert page.get_by_text('Кто довёл до выпуска', exact=False).count() == 0, \
            'второй рейтинг-дубль остался'
        print('OK   рейтинг один: «Кто нашёл», повтора «Кто довёл до выпуска» нет')

        # 5. Панели выбора нет, пока ничего не отмечено.
        assert page.locator('[data-bug-bulk]').count() == 0, 'пустая панель выбора висит'
        page.screenshot(path=str(EVIDENCE / 'dashboard-compact.png'), full_page=True)

        # 6. Отметили жалобу — панель появилась одной строкой.
        page.check('[data-bug-select="%s"]' % REPORTS[0]['report_id'])
        page.wait_for_selector('[data-bug-bulk]', timeout=5000)
        bulk = page.locator('[data-bug-bulk]')
        assert 'Выбрано: 1' in bulk.inner_text(), bulk.inner_text()
        box = bulk.bounding_box()
        assert box['height'] <= 60, f'панель выбора выше одной строки: {box["height"]} px'
        for sel in ('[data-bug-bulk-run="release"]', '[data-bug-bulk-run="reject"]',
                    '[data-bug-bulk-run="rework"]', '[data-bug-select-clear]'):
            assert page.locator(sel).count() == 1, f'нет кнопки {sel}'
        page.screenshot(path=str(EVIDENCE / 'bulk-one-row.png'), full_page=True)
        print('OK   панель выбора: появилась с выбором, высота %d px' % box['height'])

        # 7. Сняли выбор — панель исчезла.
        page.click('[data-bug-select-clear]')
        page.wait_for_timeout(300)
        assert page.locator('[data-bug-bulk]').count() == 0, 'после снятия выбора панель осталась'
        print('OK   снятие выбора убирает панель')

        # 8. Жалоба №42 (04.12.2026): секций больше нет — полный список с
        # фильтрами открывает отдельная кнопка сводки.
        page.click('[data-dash-list]')
        page.wait_for_timeout(400)
        assert page.locator('.bug-admin-item').count() >= 1, 'полный список не открылся'
        print('OK   кнопка сводки открывает полный список')

        # 8. Жалоба №32 (04.12.2026): после обновления открыта та же вкладка.
        page.evaluate("() => switchTab('analytics', document.getElementById('nav-analytics'))")
        saved = page.evaluate("() => localStorage.getItem('wt-last-tab')")
        assert saved == 'analytics', saved
        page.reload(wait_until='load')
        page.evaluate(SETUP)
        page.wait_for_function(
            "() => document.getElementById('tab-analytics').classList.contains('active')",
            timeout=5000)
        print('OK   после обновления открыта та же вкладка «Аналитика»')

        assert not logs['pageErrors'], f'pageerror: {logs["pageErrors"]}'
        # Чужие разделы (чат, Firebase) здесь намеренно не замоканы: важно, что
        # все файлы самой страницы загрузились.
        local = [item for item in logs['failed'] if item['url'].startswith(origin)]
        assert not local, f'незагруженные файлы страницы: {local}'
        print('OK   runtime: ошибок страницы и неудачных запросов нет')
        browser.close()

    print('ИТОГ: OK — компактная админка жалоб проверена в браузере 393×852')


if __name__ == '__main__':
    main()
