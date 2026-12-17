#!/usr/bin/env python3
"""Кнопка «Настройки линии» (⚙ в шапке) открывает только настройки объекта.

Замечание владельца 01.12.2026: раньше шестерёнка вместе с окном настроек
выводила на экран сам Табель и подсвечивала его вкладку внизу — человек,
пришедший за настройками линии, оказывался внутри табеля. Здесь проверяем
обратное: окно «Настройки объекта» открыто, табель не виден, внизу горит
«Линия». И что сам табель по своей кнопке по-прежнему открывается.

Проверяется действующая страница канала working-test
(`index-working-test.html`) из корня ТЕКУЩЕГО репозитория — корень берётся по
расположению самого теста, а не из чужого worktree.

Изоляция (qa-launch.md): свой HTTP только на точном loopback-origin
`http://127.0.0.1:<порт>`; остальные адреса блокируются ДО навигации и
учитываются. Chromium строго headless с ЯВНО включённой песочницей
(`chromium_sandbox=True`), без DISPLAY/WAYLAND_DISPLAY/XAUTHORITY; отрисовка
на видеокарте Radeon 890M через `gpu_browser` (программный SwiftShader — отказ).
Service workers блокируются. Ошибки страницы, консоли, отказы запросов и
неудачные ответы собираются с начала и попадают в журнал.

Запуск (локально, без DISPLAY):
  PYTHONDONTWRITEBYTECODE=1 python3 tests/tabel-v2/line-settings-browser.py
"""
import datetime
import http.server
import threading
from pathlib import Path
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

from playwright.sync_api import sync_playwright
from gpu_browser import launch, renderer_of

# Корень — текущий репозиторий по расположению теста (tests/tabel-v2/...):
# проверяется испытуемая версия, чужое дерево не открывается.
ROOT = Path(__file__).resolve().parents[2]
SHOTS = Path('/tmp/opencode/shots')
TODAY = datetime.datetime.now(ZoneInfo('Europe/Moscow')).date().isoformat()

PAGE = '/index-working-test.html'
ENTRY = '/working-test/tabel-v2/entry.mjs'
DEAD_LINE = '/test-app/'
SOFTWARE_RENDERERS = ('swiftshader', 'llvmpipe', 'softpipe', 'swrast', 'lavapipe')

# Синтетические данные стенда: предел 30 машин × 20 рейсов на линию.
LIMIT_TRUCKS, LIMIT_LOGS = 30, 20

SETUP = """({today}) => {
  hasPermission = () => true;
  hasTabAccess = () => true;
  permissionsLoaded = true;
  currentUserRole = 'admin';
  currentUserStatus = 'active';
  isNasRuntime = () => false;
  currentUid = 'qa';
  document.body.setAttribute('data-perms-ready','1');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  state.objects = [{id:'obj-line', name:'Объект Линии', startDate:today}];
  state.shift = { id:'shift-line', objectId:'obj-line', objectName:'Объект Линии',
    startDate: today, workShift:'day', isActive: true };
  return true;
}"""

READ = """() => {
  const tabel = document.querySelector('.tn-app');
  const dialog = document.querySelector('dialog.tn[open]');
  const navActive = [...document.querySelectorAll('.nav-btn.active')]
    .map(b => (b.id || '').replace('nav-', '') || b.textContent.trim());
  return {
    dialog: dialog ? dialog.querySelector('header b').textContent.trim() : null,
    tabelMounted: !!tabel,
    tabelVisible: tabel ? tabel.getBoundingClientRect().height > 50 : false,
    navActive,
    lineTabActive: !!document.querySelector('#tab-line.active'),
    trucks: Array.isArray(state.trucks) ? state.trucks.length : -1,
    logs: Array.isArray(state.logs) ? state.logs.length : -1,
  };
}"""


def same_origin(url, origin):
    """Совпадение схемы, хоста И порта — имя хоста без порта не годится."""
    a, b = urlsplit(url), urlsplit(origin)
    return (a.scheme, a.hostname, a.port) == (b.scheme, b.hostname, b.port)


def check_limits(counts):
    """Предел синтетических данных: 30 машин × 20 рейсов на линию."""
    problems = []
    trucks, logs = counts.get('trucks'), counts.get('logs')
    if not isinstance(trucks, int) or trucks < 0 or trucks > LIMIT_TRUCKS:
        problems.append('машин %r, предел %d' % (trucks, LIMIT_TRUCKS))
    if not isinstance(logs, int) or logs < 0 or logs > LIMIT_LOGS:
        problems.append('рейсов %r, предел %d' % (logs, LIMIT_LOGS))
    return problems


def classify_requests(journal, origin):
    """Сводка загрузок: вход табеля, мёртвая линия, неудачные ответы."""
    own = urlsplit(origin)
    entry_loads, dead, failed = 0, [], []
    for item in journal:
        url = urlsplit(item['url'])
        if (url.scheme, url.hostname, url.port) != (own.scheme, own.hostname, own.port):
            continue  # чужие адреса блокируются до отправки, учёт — в blocked
        if url.path == '/favicon.ico':
            continue
        ok = (not item['failure'] and isinstance(item['status'], int)
              and 200 <= item['status'] < 400)
        if not ok:
            failed.append('%s → status %s, %s' %
                          (url.path, item['status'], item['failure'] or '—'))
            continue
        if url.path == ENTRY:
            entry_loads += 1
        if url.path.startswith(DEAD_LINE):
            dead.append(url.path)
    return {'entry_loads': entry_loads, 'dead': dead, 'failed': failed}


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def log_message(self, *a):
        pass


def main():
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    origin = 'http://127.0.0.1:%d' % server.server_port
    SHOTS.mkdir(parents=True, exist_ok=True)

    failures = []
    blocked = []
    journal = []
    page_errors = []
    console_errors = []
    try:
        with sync_playwright() as play:
            # Явные headless и песочница; видеокарта обязательна (gpu_browser
            # сам проверяет рендерер в строгом режиме и при SwiftShader падает).
            browser = launch(play, headless=True, chromium_sandbox=True)
            try:
                probe = browser.new_page()
                try:
                    renderer = renderer_of(probe)
                    print('Chromium:', browser.version, '| WebGL:', renderer)
                    if any(hint in renderer.lower() for hint in SOFTWARE_RENDERERS):
                        failures.append('отрисовка программная, не Radeon: %s' % renderer)
                    probe.goto('chrome://sandbox')
                    sandbox_text = probe.evaluate('() => document.body.innerText')
                    if 'Sandbox' not in sandbox_text:
                        failures.append('Chromium без песочницы: %s' % sandbox_text[:120])
                    print('Песочница:', sandbox_text.splitlines()[0])
                finally:
                    probe.close()

                context = browser.new_context(viewport={'width': 393, 'height': 852},
                                              device_scale_factor=2,
                                              service_workers='block')
                page = context.new_page()

                def on_request(request):
                    journal.append({'url': request.url, 'status': None, 'failure': None})

                def on_response(response):
                    for item in journal:
                        if item['url'] == response.url and item['status'] is None:
                            item['status'] = response.status
                            break

                def on_failed(request):
                    for item in journal:
                        if item['url'] == request.url and item['status'] is None:
                            item['failure'] = request.failure or 'запрос не выполнен'
                            break

                page.on('request', on_request)
                page.on('response', on_response)
                page.on('requestfailed', on_failed)
                page.on('pageerror', lambda e: page_errors.append(str(e)))
                page.on('console',
                        lambda m: console_errors.append(m.text) if m.type == 'error' else None)

                # До навигации: пропускается только точный origin стенда (с портом),
                # остальное блокируется и попадает в журнал как отказ.
                def guard(route):
                    if same_origin(route.request.url, origin):
                        route.continue_()
                    else:
                        blocked.append(route.request.url)
                        route.abort()

                context.route('**/*', guard)

                page.goto(origin + PAGE, wait_until='domcontentloaded')
                page.wait_for_function(
                    "() => typeof state === 'object' && typeof isNasRuntime === 'function'",
                    timeout=15000)
                page.evaluate(SETUP, {'today': TODAY})
                page.wait_for_timeout(300)

                page.evaluate("() => document.querySelector('.tabel-object-gear').click()")
                page.wait_for_timeout(2500)
                state = page.evaluate(READ)
                page.screenshot(path=str(SHOTS / 'gear-settings.png'))
                print('после нажатия ⚙:', state)

                if state['dialog'] != 'Настройки объекта':
                    failures.append('окно настроек не открылось: %s' % (state['dialog'],))
                if state['tabelVisible']:
                    failures.append('табель открылся и виден — должен остаться скрытым')
                if state['navActive'] and state['navActive'] != ['line']:
                    failures.append('подсветилась чужая вкладка: %s' % (state['navActive'],))
                if not state['lineTabActive']:
                    failures.append('вкладка «Линия» погасла')
                failures.extend('данные стенда: %s' % p for p in check_limits(state))
                if state['trucks'] < 0 or state['logs'] < 0:
                    failures.append('синтетические данные стенда не созданы')

                # Закрываем окно — человек остаётся на линии, табель не всплывает.
                page.evaluate(
                    "() => { const d = document.querySelector('dialog.tn[open]'); if (d) d.close(); }")
                page.wait_for_timeout(800)
                after = page.evaluate(READ)
                print('после закрытия окна:', after)
                if after['tabelVisible']:
                    failures.append('после закрытия окна табель остался на экране')
                if not after['lineTabActive']:
                    failures.append('после закрытия окна вкладка «Линия» не активна')

                # Табель по своей кнопке по-прежнему открывается.
                page.evaluate("() => document.getElementById('nav-tabel-v2').click()")
                page.wait_for_timeout(2500)
                opened = page.evaluate(READ)
                page.screenshot(path=str(SHOTS / 'gear-settings-tabel.png'))
                print('после кнопки «Табель»:', opened)
                if not opened['tabelVisible']:
                    failures.append('табель не открылся по своей кнопке')
                if 'tabel-v2' not in opened['navActive']:
                    failures.append('кнопка «Табель» не подсветилась')

                # Возврат на линию и повторное ⚙ — снова только настройки.
                page.evaluate("() => document.getElementById('nav-line').click()")
                page.wait_for_timeout(800)
                page.evaluate("() => document.querySelector('.tabel-object-gear').click()")
                page.wait_for_timeout(2000)
                again = page.evaluate(READ)
                print('повторное ⚙:', again)
                if again['dialog'] != 'Настройки объекта':
                    failures.append('повторно окно настроек не открылось')
                if again['tabelVisible']:
                    failures.append('повторно открылся табель')
                if again['navActive'] != ['line']:
                    failures.append('повторно подсветилась чужая вкладка: %s'
                                    % (again['navActive'],))
            finally:
                browser.close()
    finally:
        server.shutdown()

    # Источник действующего табеля: ровно один вход entry.mjs из рабочей линии
    # и ни одной загрузки мёртвой линии test-app.
    audit = classify_requests(journal, origin)
    print('Запросов: %d, из них заблокировано: %d' % (len(journal), len(blocked)))
    print('Вход табеля entry.mjs: %d, загрузок test-app: %d, неудачных ответов: %d'
          % (audit['entry_loads'], len(audit['dead']), len(audit['failed'])))

    if blocked:
        failures.append('заблокированные обращения за пределы стенда: %s' % blocked[:3])
    if audit['entry_loads'] != 1:
        failures.append('entry.mjs должен загрузиться ровно один раз, загружен %d'
                        % audit['entry_loads'])
    if audit['dead']:
        failures.append('загрузка мёртвой линии test-app: %s' % audit['dead'][:3])
    if audit['failed']:
        failures.append('неудачные локальные ответы: %s' % audit['failed'][:3])
    if page_errors:
        failures.append('ошибки страницы: %s' % page_errors[:2])
    if console_errors:
        failures.append('ошибки консоли: %s' % console_errors[:2])

    print('ИТОГ:', 'OK' if not failures else 'ОШИБКИ')
    for f in failures:
        print(' -', f)
    raise SystemExit(1 if failures else 0)


if __name__ == '__main__':
    main()
