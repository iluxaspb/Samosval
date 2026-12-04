#!/usr/bin/env python3
"""Браузерная проверка ленты итераций в админке жалоб (план 2026-12-02, задача 3).

Набор проверок собран по навыку `ui-verification` (probes/*) и правилам
`ui-design` (Build, трек product-ui). Что измеряется и каким правилом:

  interaction-target-size      — заголовок итерации не меньше 44 px, цель 48 px
  interaction-focus-visible    — у заголовка виден индикатор фокуса (пиксельная дельта)
  interaction-keyboard-operable — до заголовка можно дойти Tab и раскрыть Enter/пробелом
  layout-long-content-safety   — нет горизонтальной прокрутки на 320 px и длинных именах
  states-no-empty-state        — пустой список итераций не рисует блок
  states-no-error-state        — упавший запрос итераций не ломает список жалоб
  interaction-target-size      — кнопки «Остановить»/«Добавить срочную» 48 px
  interaction-keyboard-operable — действия итерации нажимаются Enter и кликом
  dark-i18n-untested           — блок читается в обеих темах (контраст по токенам)
  runtime:*                    — ошибки страницы и неудачные запросы

Сеть подменена: настоящий сервер и база не нужны.
"""
import http.server
import json
import math
import threading
import time
from pathlib import Path

from PIL import Image, ImageChops
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SHOTS = Path('/tmp/opencode/shots')
EVIDENCE = SHOTS / 'bug-batch-verify'
EVIDENCE.mkdir(parents=True, exist_ok=True)

LONG_ELEMENT = ('строка состояния с переключателем вида таблицы и счётчиком '
                'опоздавших смен, который не помещается в одну строку на телефоне')

BATCHES = {
    'format': 'samosval-bug-batches', 'version': 1,
    # Готовые жалобы вне итерации: из них владелец выбирает «срочную» и
    # добавляет в открытую итерацию (план 2026-12-02, задача 5).
    'pending': [
        {'reportId': 'bug_' + 'b2' * 16, 'number': 14,
         'message': 'Не сохраняется смена при плохой связи',
         'element': 'кнопка сохранения', 'category': 'critical'},
        {'reportId': 'bug_' + 'c3' * 16, 'number': 13,
         'message': 'Просим тёмную тему в табеле',
         'element': 'табель', 'category': 'suggestion'},
    ],
    'batches': [
        {'batchId': 'bat_3', 'number': 3, 'status': 'cut',
         'slicedAt': 1796167200000, 'cancelUntil': 1796167380000,
         'startedAt': None, 'finishedAt': None,
         'reportCount': 3, 'taskCount': 2, 'agentCount': 0, 'note': None,
         'tasks': [
             {'key': 'grp_1', 'lead_number': 4, 'element': LONG_ELEMENT,
              'status': 'queued',
              'members': [{'number': 4, 'author_name': 'Иван', 'status': 'checked',
                           'category': 'bug', 'work_state': None},
                          {'number': 11, 'author_name': 'Пётр', 'status': 'checked',
                           'category': 'bug', 'work_state': None}]},
             {'key': None, 'lead_number': 12, 'element': 'Линия', 'status': 'running',
              'members': [{'number': 12, 'author_name': 'Анна', 'status': 'checked',
                           'category': 'suggestion', 'work_state': 'running'}]},
         ]},
        {'batchId': 'bat_2', 'number': 2, 'status': 'done',
         'slicedAt': 1796165400000, 'cancelUntil': None,
         'startedAt': 1796165460000, 'finishedAt': 1796166600000,
         'reportCount': 1, 'taskCount': 1, 'agentCount': 1, 'note': None,
         'tasks': [
             {'key': None, 'lead_number': 3, 'element': 'кнопка выхода из смены',
              'status': 'failed',
              'members': [{'number': 3, 'author_name': 'Иван', 'status': 'working',
                           'category': 'bug', 'work_state': 'failed'}]},
         ]},
    ],
}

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

# Светлая палитра для проверки «обе темы»: у канала working-test сейчас только
# тёмная тема, поэтому светлую подставляем теми же переменными. Если бы блок
# держал цвета жёстко, на белом фоне контраст развалился бы — это и ловим.
LIGHT_THEME = {
    '--bg': '#ffffff', '--card': '#f1f5f9', '--text': '#0f172a',
    '--muted': '#475569', '--border': '#cbd5e1', '--primary': '#1d4ed8',
    '--success': '#15803d', '--warning': '#b45309', '--danger': '#b91c1c',
}

SETUP = """() => {
  hasPermission = () => true; hasTabAccess = () => true; permissionsLoaded = true;
  currentUserRole = 'admin'; currentUserStatus = 'active'; currentUid = 'debug_admin';
  currentEmail = 'admin@example.test';
  document.body.setAttribute('data-perms-ready', '1');
  document.body.classList.remove('summary-viewer-on');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  // Контейнер приложения скрыт до входа: без этого админка есть в DOM, но не
  // имеет размеров, и любой замер цели нажатия вернёт 0×0.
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

# Проба target-size из навыка ui-verification: габарит и настоящая цель нажатия
# (проверка попадания в саму кнопку, а не в соседний слой).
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
    out.push({text: (el.innerText || '').slice(0, 40).replace(/\\s+/g, ' '),
              w: Math.round(r.width), h: Math.round(r.height), effective44: covered});
  }
  return out;
}"""

# Проба viewport-stress: горизонтальная прокрутка документа и её виновник.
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

# Обрезанный текст без многоточия и без ограничения строк — невидимая потеря.
CLIPPED = """() => [...document.querySelectorAll('.bug-admin-batch *')].filter((el) => {
  if (!el.firstChild || el.firstChild.nodeType !== Node.TEXT_NODE) return false;
  const s = getComputedStyle(el);
  const cut = el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1;
  const hidden = s.overflow === 'hidden' || s.overflowX === 'hidden' || s.overflowY === 'hidden';
  const affordance = s.textOverflow === 'ellipsis' || s.webkitLineClamp !== 'none';
  return cut && hidden && !affordance;
}).map((el) => ({text: el.innerText.slice(0, 60), cls: String(el.className)}))"""

# Контраст по вычисленным цветам: проверяем, что блок живёт на токенах темы.
CONTRAST = """() => {
  const parse = (value) => {
    const m = value.match(/rgba?\\(([^)]+)\\)/);
    if (!m) return null;
    const parts = m[1].split(',').map(Number);
    return parts.slice(0, 3);
  };
  const lum = (rgb) => {
    const [r, g, b] = rgb.map((v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => {
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  };
  const bgOf = (el) => {
    let node = el;
    while (node) {
      const c = parse(getComputedStyle(node).backgroundColor);
      if (c && getComputedStyle(node).backgroundColor !== 'rgba(0, 0, 0, 0)') return c;
      node = node.parentElement;
    }
    return parse(getComputedStyle(document.body).backgroundColor) || [255, 255, 255];
  };
  const pick = (sel) => document.querySelector(sel);
  const out = {};
  const title = pick('.bug-admin-batch__title');
  const numbers = pick('.bug-admin-batch__numbers');
  const status = pick('.bug-admin-batch__status');
  if (title) out.title = Math.round(ratio(parse(getComputedStyle(title).color), bgOf(title)) * 100) / 100;
  if (numbers) out.numbers = Math.round(ratio(parse(getComputedStyle(numbers).color), bgOf(numbers)) * 100) / 100;
  if (status) out.status = Math.round(ratio(parse(getComputedStyle(status).color), bgOf(status)) * 100) / 100;
  out.bodyBg = getComputedStyle(document.body).backgroundColor;
  out.textColor = title ? getComputedStyle(title).color : null;
  return out;
}"""


def diff_ratio(path_a, path_b):
    """Доля изменившихся пикселей между двумя снимками одного места."""
    a = Image.open(path_a).convert('RGB')
    b = Image.open(path_b).convert('RGB')
    if a.size != b.size:
        return 1.0
    diff = ImageChops.difference(a, b)
    changed = sum(1 for px in diff.getdata() if px != (0, 0, 0))
    total = a.size[0] * a.size[1]
    return changed / max(total, 1)


def main():
    state = {'batches': BATCHES, 'batches_status': 200, 'operations': []}
    logs = {'console': [], 'pageErrors': [], 'failed': [], 'badStatus': []}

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
        context = browser.new_context(viewport={'width': 393, 'height': 852},
                                      is_mobile=True, has_touch=True)
        page = context.new_page()
        page.on('console', lambda m: logs['console'].append(
            {'type': m.type, 'text': m.text}) if m.type in ('error', 'warning') else None)
        page.on('pageerror', lambda e: logs['pageErrors'].append(str(e)))
        page.on('requestfailed', lambda r: logs['failed'].append(
            {'url': r.url, 'reason': r.failure if isinstance(r.failure, str)
             else (r.failure or {}).get('errorText')}))
        page.on('response', lambda r: logs['badStatus'].append(
            {'url': r.url, 'status': r.status}) if r.status >= 400 else None)

        def handle(route, request):
            if request.url.startswith(origin):
                return route.continue_()
            # Действия итерации: запоминаем тело операции, чтобы проверить, что
            # админка отправила именно bug.batchCancel/bug.batchAdd.
            if '/api/v1/bugs/operations' in request.url and request.method == 'POST':
                try:
                    body = json.loads(request.post_data or '{}')
                except ValueError:
                    body = {}
                state['operations'].append(body)
                return route.fulfill(
                    status=200, content_type='application/json',
                    body=json.dumps({'outcome': 'confirmed', 'operationId': body.get('id'),
                                     'result': {'status': 'cancelled'}}))
            if '/api/v1/bugs/batches' in request.url and request.method == 'GET':
                if state['batches_status'] != 200:
                    return route.fulfill(status=state['batches_status'],
                                         content_type='application/json',
                                         body=json.dumps({'error': 'server-error'}))
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps(state['batches']))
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
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps(LIST))
            return route.abort()

        page.route('**/*', handle)

        def reload(wait_items=1):
            page.goto(origin + '/', wait_until='load')
            page.evaluate(SETUP)
            page.evaluate(OPEN)
            # Сводка открывается первой; полный список — её фильтр, там же
            # карточки жалоб и действия итерации.
            page.wait_for_selector('[data-dash-list]')
            page.click('[data-dash-list]')
            page.wait_for_function(
                "() => document.querySelectorAll('.bug-admin-item').length >= 1")
            page.wait_for_timeout(300)

        # 1. Лента нарисована: заголовок итерации, склейка и статусы по-русски.
        reload()
        page.wait_for_selector('.bug-admin-batch', timeout=5000)
        title = page.locator('.bug-admin-batch__title').first.inner_text()
        assert 'Итерация №3' in title, 'нет номера итерации: ' + title
        assert '→ 2\u00a0задачи' in title, 'нет числа задач: ' + title
        assert 'окно отмены' in title, 'статус итерации не по-русски: ' + title
        text = page.locator('#bugAdminRoot').inner_text()
        assert '№4 + №11' in text, 'не видно склейки двух жалоб: ' + text[:400]
        assert 'в очереди' in text and 'агент работает' in text, \
            'статусы задач не переведены: ' + text[:400]
        assert 'можно остановить до' in text, 'нет подписи окна отмены: ' + text[:400]
        print('OK   лента: заголовок, «№4 + №11», статусы по-русски, окно отмены')

        # 2. interaction-target-size: заголовок итерации — цель не меньше 48 px.
        targets = page.evaluate(TARGET_SIZE, '.bug-admin-batch__head')
        (EVIDENCE / 'target-size.json').write_text(
            json.dumps(targets, ensure_ascii=False, indent=2), encoding='utf8')
        assert targets, 'заголовок итерации не найден для замера'
        for t in targets:
            assert t['h'] >= 44, 'interaction-target-size: высота %d px < 44: %s' % (t['h'], t['text'])
            assert t['effective44'], 'interaction-target-size: цель нажатия уже 44 px: ' + t['text']
        assert all(t['h'] >= 48 for t in targets), \
            'interaction-target-size: цель 48 px не достигнута: ' + str(targets)
        print('OK   interaction-target-size: заголовки %s px, вся площадь нажимается'
              % sorted({t['h'] for t in targets}))

        # 3. interaction-focus-visible + interaction-keyboard-operable: до заголовка
        #    доходим настоящим Tab с соседнего элемента, а не программным focus():
        #    только клавиатурный переход даёт :focus-visible и видимую обводку.
        reload()
        # Отключённые кнопки в порядке Tab не участвуют, хотя селектор их
        # находит: без фильтра `disabled` соседний блок (например, кнопка
        # «Запустить в работу» без готовых жалоб) ломал переход по Tab.
        order = page.evaluate("""() => [...document.querySelectorAll(
            'a[href],button,input,select,textarea,[tabindex]')]
          .filter(el => el.tabIndex >= 0 && !el.disabled && el.getAttribute('aria-disabled') !== 'true'
            && el.checkVisibility({checkOpacity: true, checkVisibilityCSS: true}))
          .map(el => el.matches('.bug-admin-batch__head') ? 'HEAD' : el.tagName)""")
        index = order.index('HEAD')
        assert index > 0, 'interaction-keyboard-operable: заголовок не в порядке Tab'
        page.evaluate("""(i) => {
          const all = [...document.querySelectorAll(
            'a[href],button,input,select,textarea,[tabindex]')]
            .filter(el => el.tabIndex >= 0 && !el.disabled && el.getAttribute('aria-disabled') !== 'true'
              && el.checkVisibility({checkOpacity: true, checkVisibilityCSS: true}));
          all[i - 1].focus();
        }""", index)
        page.keyboard.press('Tab')
        assert page.evaluate(
            "() => document.activeElement.matches('.bug-admin-batch__head')"), \
            'interaction-keyboard-operable: Tab не привёл к заголовку итерации'
        focus_state = page.evaluate("""() => {
          const el = document.activeElement;
          const s = getComputedStyle(el);
          return {visible: el.matches(':focus-visible'),
                  outline: s.outlineStyle + ' ' + s.outlineWidth + ' ' + s.outlineColor};
        }""")
        assert focus_state['visible'], 'interaction-focus-visible: :focus-visible не сработал'
        assert focus_state['outline'].startswith('solid'), \
            'interaction-focus-visible: нет обводки фокуса: ' + str(focus_state)

        box = page.locator('.bug-admin-batch__head').first.bounding_box()
        clip = {'x': max(box['x'] - 6, 0), 'y': max(box['y'] - 6, 0),
                'width': box['width'] + 12, 'height': box['height'] + 12}
        page.screenshot(path=str(EVIDENCE / 'focus-on.png'), clip=clip)
        page.evaluate("() => document.activeElement.blur()")
        page.wait_for_timeout(100)
        page.screenshot(path=str(EVIDENCE / 'focus-off.png'), clip=clip)
        ratio = diff_ratio(str(EVIDENCE / 'focus-off.png'), str(EVIDENCE / 'focus-on.png'))
        assert ratio >= 0.02, \
            'interaction-focus-visible: обводка не видна на снимке (%.3f%% пикселей)' % (ratio * 100)
        print('OK   interaction-focus-visible: Tab даёт :focus-visible, обводка %s (%.1f%% пикселей)'
              % (focus_state['outline'], ratio * 100))

        # 4. interaction-keyboard-operable: Enter раскрывает свёрнутую итерацию.
        page.evaluate("""() => {
          const heads = [...document.querySelectorAll('.bug-admin-batch__head')];
          heads[1].focus();
        }""")
        before = page.locator('.bug-admin-batch__head').nth(1).get_attribute('aria-expanded')
        page.keyboard.press('Enter')
        page.wait_for_timeout(200)
        after = page.locator('.bug-admin-batch__head').nth(1).get_attribute('aria-expanded')
        assert before == 'false' and after == 'true', \
            'interaction-keyboard-operable: Enter не раскрыл итерацию (%s → %s)' % (before, after)
        assert 'сбой' in page.locator('#bugAdminRoot').inner_text(), \
            'сбой задачи не показан после раскрытия итерации'
        assert page.evaluate(
            "() => document.activeElement.matches('[data-batch-toggle]')"), \
            'interaction-focus-not-lost: после раскрытия фокус потерян'
        print('OK   interaction-keyboard-operable: Tab + Enter раскрывают итерацию, сбой виден, фокус на месте')

        # 5. layout-long-content-safety: 320 px и длинное имя элемента без прокрутки.
        page.set_viewport_size({'width': 320, 'height': 800})
        page.wait_for_timeout(250)
        overflow = page.evaluate(OVERFLOW)
        (EVIDENCE / 'overflow-320.json').write_text(
            json.dumps(overflow, ensure_ascii=False, indent=2), encoding='utf8')
        assert overflow is None, 'layout-long-content-safety: прокрутка на 320 px: ' + str(overflow)
        clipped = page.evaluate(CLIPPED)
        (EVIDENCE / 'clipped-320.json').write_text(
            json.dumps(clipped, ensure_ascii=False, indent=2), encoding='utf8')
        assert not clipped, 'layout-long-content-safety: текст обрезан без многоточия: ' + str(clipped)
        ellipsis = page.evaluate("""() => {
          const el = document.querySelector('.bug-admin-batch__element');
          if (!el) return null;
          const s = getComputedStyle(el);
          return {textOverflow: s.textOverflow, truncated: el.scrollWidth > el.clientWidth + 1,
                  title: el.getAttribute('title') || ''};
        }""")
        assert ellipsis and ellipsis['textOverflow'] == 'ellipsis', \
            'layout-long-content-safety: длинное имя не обрезается многоточием: ' + str(ellipsis)
        assert ellipsis['truncated'] and ellipsis['title'], \
            'layout-long-content-safety: полное имя недоступно (нет title): ' + str(ellipsis)
        page.screenshot(path=str(SHOTS / 'bug-batch-admin-320.png'), full_page=True)
        print('OK   layout-long-content-safety: 320 px без прокрутки, имя с многоточием и title')
        page.set_viewport_size({'width': 393, 'height': 852})
        page.wait_for_timeout(200)

        # 6. dark-i18n-untested: обе темы на одних токенах, контраст в норме.
        dark = page.evaluate(CONTRAST)
        page.evaluate("""(tokens) => {
          for (const [key, value] of Object.entries(tokens)) {
            document.documentElement.style.setProperty(key, value);
          }
        }""", LIGHT_THEME)
        page.wait_for_timeout(200)
        light = page.evaluate(CONTRAST)
        assert light['bodyBg'] != dark['bodyBg'], 'тёмная тема не применилась — замер недействителен'
        assert light['textColor'] != dark['textColor'], 'цвет текста не берётся из токенов темы'
        (EVIDENCE / 'contrast.json').write_text(
            json.dumps({'dark': dark, 'light': light}, ensure_ascii=False, indent=2), encoding='utf8')
        for name in ('title', 'numbers', 'status'):
            assert dark[name] >= 4.5, 'dark-i18n-untested: контраст %s в тёмной теме %.2f < 4.5' % (name, dark[name])
            assert light[name] >= 4.5, 'dark-i18n-untested: контраст %s в светлой теме %.2f < 4.5' % (name, light[name])
        page.screenshot(path=str(SHOTS / 'bug-batch-admin-light.png'), full_page=True)
        page.evaluate("""() => {
          for (const key of ['--bg','--card','--text','--muted','--border','--primary',
                             '--success','--warning','--danger']) {
            document.documentElement.style.removeProperty(key);
          }
        }""")
        page.wait_for_timeout(200)
        print('OK   dark-i18n-untested: обе темы на токенах, контраст %.1f / %.1f'
              % (dark['title'], light['title']))
        page.screenshot(path=str(SHOTS / 'bug-batch-admin.png'), full_page=True)

        # 7. states-no-empty-state: пустой список итераций ничего не рисует.
        state['batches'] = {'format': 'samosval-bug-batches', 'version': 1, 'batches': []}
        reload()
        page.wait_for_timeout(300)
        assert page.locator('.bug-admin-batches').count() == 0, \
            'states-no-empty-state: пустая лента занимает место'
        print('OK   states-no-empty-state: пустой список итераций не рисуется')

        # 8. states-no-error-state: упавший запрос итераций не ломает жалобы.
        state['batches_status'] = 500
        reload()
        page.wait_for_timeout(500)
        assert page.locator('.bug-admin-item').count() >= 1, \
            'states-no-error-state: из-за итераций пропал список жалоб'
        assert page.locator('.bug-admin-batches').count() == 0, \
            'states-no-error-state: при ошибке нарисована пустая лента'
        state['batches_status'] = 200
        state['batches'] = BATCHES
        print('OK   states-no-error-state: ошибка запроса итераций не ломает список жалоб')

        # 9. Действия итерации (план 2026-12-02, задача 5): у окна отмены есть
        #    «Остановить» и «Добавить срочную». Проверяем, что кнопки видны,
        #    не меньше 48 px и нажимаются — Enter для остановки (с
        #    подтверждением) и мышью для добавления готовой жалобы.
        state['operations'] = []
        reload()
        page.wait_for_selector('.bug-admin-batch.is-cut', timeout=5000)
        cut = page.locator('.bug-admin-batch.is-cut').first
        assert cut.locator('[data-batch-cancel]').count() == 1, \
            'у итерации в окне отмены нет кнопки «Остановить»'
        assert cut.locator('[data-batch-add]').count() == 1, \
            'у итерации в окне отмены нет кнопки «Добавить срочную»'
        assert 'Остановить' in cut.locator('[data-batch-cancel]').inner_text(), \
            'подпись остановки не по-русски'
        assert 'Добавить срочную' in cut.locator('[data-batch-add]').inner_text(), \
            'подпись добавления не по-русски'
        # У закрытой итерации этих кнопок быть не должно: пачку не дополняют.
        done = page.locator('.bug-admin-batch:not(.is-cut)').first
        assert done.locator('[data-batch-cancel], [data-batch-add]').count() == 0, \
            'у закрытой итерации показаны действия окна отмены'

        acts = page.evaluate(TARGET_SIZE, '.bug-admin-batch.is-cut .bug-admin-batch__act')
        (EVIDENCE / 'target-size-actions.json').write_text(
            json.dumps(acts, ensure_ascii=False, indent=2), encoding='utf8')
        assert len(acts) == 2, 'кнопок действий не две: ' + str(acts)
        for t in acts:
            assert t['h'] >= 48, \
                'interaction-target-size: высота кнопки %d px < 48: %s' % (t['h'], t['text'])
            assert t['effective44'], \
                'interaction-target-size: цель нажатия уже 48 px: ' + t['text']
        print('OK   interaction-target-size: действия итерации %s px, вся площадь нажимается'
              % sorted({t['h'] for t in acts}))

        def wait_operations(count, timeout=4000):
            end = time.time() + timeout / 1000.0
            while time.time() < end:
                if len(state['operations']) >= count:
                    return
                page.wait_for_timeout(50)
            raise AssertionError('операция не отправлена: ждали %d, есть %d'
                                 % (count, len(state['operations'])))

        # Подтверждение остановки: в настоящем приложении это окно, в пробе —
        # согласие. Так проверяется именно путь «подтвердил → операция».
        page.evaluate("() => { window.appConfirm = async () => true; }")
        cut.locator('[data-batch-cancel]').focus()
        page.keyboard.press('Enter')
        wait_operations(1)
        cancel_op = state['operations'][0]
        assert cancel_op.get('type') == 'bug.batchCancel', \
            'остановка отправила не bug.batchCancel: ' + str(cancel_op)
        assert cancel_op.get('batchId') == 'bat_3', \
            'остановка без идентификатора итерации: ' + str(cancel_op)
        print('OK   interaction-keyboard-operable: Enter на «Остановить» → подтверждение → bug.batchCancel')

        # Добавление срочной: клик открывает выбор готовых жалоб, выбранная
        # уходит операцией bug.batchAdd.
        page.wait_for_selector('[data-batch-add]', timeout=3000)
        page.locator('.bug-admin-batch.is-cut [data-batch-add]').first.click()
        page.wait_for_selector('[data-batch-pending]', timeout=3000)
        options = page.locator('[data-batch-pending] option').count()
        assert options >= 1, 'в списке готовых жалоб нет пунктов'
        page.select_option('[data-batch-pending]', 'bug_' + 'b2' * 16)
        add_acts = page.evaluate(TARGET_SIZE, '[data-batch-add-run]')
        assert add_acts and add_acts[0]['h'] >= 48, \
            'interaction-target-size: кнопка «Добавить» ниже 48 px: ' + str(add_acts)
        # Снимок действий: обе кнопки и открытый выбор готовой жалобы. Снимаем
        # до нажатия — после операции лента перерисуется и форма закроется.
        page.locator('.bug-admin-batch.is-cut').first.screenshot(
            path=str(SHOTS / 'bug-batch-actions.png'))
        page.locator('[data-batch-add-run]').first.click()
        wait_operations(2)
        add_op = state['operations'][1]
        assert add_op.get('type') == 'bug.batchAdd', \
            'добавление отправило не bug.batchAdd: ' + str(add_op)
        assert add_op.get('batchId') == 'bat_3' and add_op.get('reportId') == 'bug_' + 'b2' * 16, \
            'добавление без итерации или жалобы: ' + str(add_op)
        print('OK   действия итерации: клик «Добавить срочную» → выбор → bug.batchAdd')

        # 10. runtime: ошибки страницы и запросов. Отказы перехвата — свои же.
        (EVIDENCE / 'console.json').write_text(
            json.dumps(logs, ensure_ascii=False, indent=2), encoding='utf8')
        real_bad = [r for r in logs['badStatus'] if state['batches_status'] == 200
                    and '/api/v1/bugs/batches' not in r['url']]
        assert not logs['pageErrors'], 'runtime: ошибки страницы: ' + '; '.join(logs['pageErrors'][:3])
        assert not real_bad, 'runtime: ответы с ошибкой: ' + str(real_bad[:3])
        print('OK   runtime: ошибок страницы и неудачных запросов нет')

        print('ИТОГ: OK — лента итераций проверена в браузере 393×852 (ui-verification)')
        browser.close()


if __name__ == '__main__':
    main()
