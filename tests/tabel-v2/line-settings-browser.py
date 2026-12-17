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
import tempfile
import threading
from pathlib import Path
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

from playwright.sync_api import sync_playwright
from gpu_browser import launch, renderer_of

# Корень — текущий репозиторий по расположению теста (tests/tabel-v2/...):
# проверяется испытуемая версия, чужое дерево не открывается.
ROOT = Path(__file__).resolve().parents[2]
# Снимки — в собственный уникальный подкаталог: прежние прогоны не перезаписываются.
SHOTS_ROOT = Path('/tmp/opencode/shots')
TODAY = datetime.datetime.now(ZoneInfo('Europe/Moscow')).date().isoformat()

PAGE = '/index-working-test.html'
ENTRY = '/working-test/tabel-v2/entry.mjs'
DEAD_LINE = '/test-app/'
SOFTWARE_RENDERERS = ('swiftshader', 'llvmpipe', 'softpipe', 'swrast', 'lavapipe')

# Видеокарта: Radeon 890M через RADV. Другая строка рендерера — отказ.
REQUIRED_RENDERER = ('radv', 'gfx1150')

# Песочница: chrome://sandbox печатает заголовок «Sandbox Status» при любом
# состоянии, поэтому подтверждением считается только явная положительная
# строка и реальные слои с «Yes». Отрицание — отдельный отказ.
POSITIVE_SANDBOX_LINE = 'You are adequately sandboxed.'
REQUIRED_SANDBOX = ('PID namespaces', 'Seccomp-BPF sandbox')
NEGATIVE_SANDBOX_HINTS = ('not adequately sandboxed', 'sandbox is disabled',
                          'sandboxing is disabled', 'sandbox is not enabled',
                          'sandbox disabled')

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
    """Предел синтетических данных: 30 машин × 20 рейсов на линию.

    Отсутствие числа (пустой стенд, -1) — тоже нарушение: без фактических
    чисел предел проверить нельзя. Проверяются только скаляры, массивы не
    создаются.
    """
    problems = []
    for key, limit, label in (('trucks', LIMIT_TRUCKS, 'машин'),
                              ('logs', LIMIT_LOGS, 'рейсов')):
        value = counts.get(key)
        valid = isinstance(value, int) and not isinstance(value, bool)
        if not valid or value < 0 or value > limit:
            problems.append('%s %r, предел %d' % (label, value, limit))
    return problems


def renderer_status(renderer):
    """Подтверждение видеокарты: Radeon RADV GFX1150, не программный рендерер."""
    low = (renderer or '').lower()
    if not low or any(hint in low for hint in SOFTWARE_RENDERERS):
        return {'ok': False, 'reason': 'отрисовка не на видеокарте: %r' % (renderer,)}
    missing = [token for token in REQUIRED_RENDERER if token not in low]
    if missing:
        return {'ok': False,
                'reason': 'не Radeon RADV GFX1150 (нет %s): %s'
                          % (', '.join(missing), renderer)}
    return {'ok': True, 'reason': renderer}


def sandbox_status(text):
    """Разбор chrome://sandbox: заголовок «Sandbox Status» есть всегда.

    Подтверждением считается только строка «You are adequately sandboxed.»
    и реальные слои с ответом «Yes». Пустой ответ, один заголовок или явное
    отрицание — неподтверждённая песочница, а не успех.
    """
    if not isinstance(text, str):
        return {'ok': False, 'reason': 'нет текста статуса песочницы', 'markers': []}
    low = text.lower()
    for hint in NEGATIVE_SANDBOX_HINTS:
        if hint in low:
            return {'ok': False, 'reason': 'песочница отрицает защиту: %s' % hint,
                    'markers': []}
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if not lines:
        return {'ok': False, 'reason': 'пустой ответ chrome://sandbox', 'markers': []}
    markers = [marker for marker in REQUIRED_SANDBOX
               if any(line == marker + '\tYes' for line in lines)]
    problems = []
    if POSITIVE_SANDBOX_LINE not in lines:
        problems.append('нет строки «%s»' % POSITIVE_SANDBOX_LINE)
    missing = [marker for marker in REQUIRED_SANDBOX if marker not in markers]
    if missing:
        problems.append('не подтверждены слои: %s' % ', '.join(missing))
    if problems:
        return {'ok': False, 'reason': '; '.join(problems), 'markers': markers}
    return {'ok': True, 'reason': POSITIVE_SANDBOX_LINE, 'markers': markers}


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
    SHOTS_ROOT.mkdir(parents=True, exist_ok=True)
    shots = Path(tempfile.mkdtemp(prefix='line-settings-', dir=str(SHOTS_ROOT)))
    print('Снимки:', shots)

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
                    probe.goto('chrome://sandbox')
                    probe.wait_for_timeout(400)
                    sandbox_text = probe.evaluate('() => document.body.innerText')
                finally:
                    probe.close()
                gpu = renderer_status(renderer)
                sandbox = sandbox_status(sandbox_text)
                print('Песочница:', sandbox['reason'])
                if not gpu['ok'] or not sandbox['ok']:
                    # Отказ до сценария: страницу не открываем, табель не трогаем.
                    print('ОТКАЗ ДО СЦЕНАРИЯ: видеокарта — %s; песочница — %s'
                          % (gpu['reason'], sandbox['reason']))
                    raise SystemExit(2)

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
                page.screenshot(path=str(shots / 'gear-settings.png'))
                print('после нажатия ⚙:', state)

                if state['dialog'] != 'Настройки объекта':
                    failures.append('окно настроек не открылось: %s' % (state['dialog'],))
                if state['tabelVisible']:
                    failures.append('табель открылся и виден — должен остаться скрытым')
                if state['navActive'] and state['navActive'] != ['line']:
                    failures.append('подсветилась чужая вкладка: %s' % (state['navActive'],))
                if not state['lineTabActive']:
                    failures.append('вкладка «Линия» погасла')
                print('данные стенда: машин %r, рейсов %r (предел %d×%d)'
                      % (state['trucks'], state['logs'], LIMIT_TRUCKS, LIMIT_LOGS))
                failures.extend('данные стенда: %s' % p for p in check_limits(state))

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
                page.screenshot(path=str(shots / 'gear-settings-tabel.png'))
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
