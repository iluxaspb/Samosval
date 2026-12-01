#!/usr/bin/env python3
"""Кнопка 🐞 поверх табеля (жалоба владельца 02.12.2026).

Табель — отдельный полноэкранный слой `.tn-app` со своей строкой состояния и
вкладками. Он вставляется в страницу позже кнопки, поэтому закрывал её целиком:
в табеле кнопки «сообщить об ошибке» не было.

Проверяем на собранной странице канала в Chromium 393×852: класс `tabel-open`
появляется вместе со слоем табеля, кнопка лежит выше слоя и не закрывает
переключатели табеля, окно жалобы открывается нажатием именно в табеле.
Снимки — /tmp/opencode/shots/.
"""
import http.server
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
  if (typeof updateNavUI === 'function') updateNavUI();
}"""

# Табель открывается через свой entry.mjs; хост заглушён — в этом прогоне важна
# геометрия слоёв, а не данные.
MOUNT = """async () => {
  const entry = await import(new URL('./working-test/tabel-v2/entry.mjs', document.baseURI).href);
  const host = {
    session: () => ({projectId: 'qa', workspaceId: 'main_workspace', uid: 'debug_admin', name: 'Админ',
                     role: 'admin', active: true, view: true, edit: true, tabelTabs: [], objectId: 'qa-object'}),
    workspace: {collection: () => ({get: async () => ({docs: []})})},
    refs: {}, users: async () => [], snapshot: () => ({})
  };
  await entry.open(host).catch(() => {});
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

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, chromium_sandbox=False)
        context = browser.new_context(viewport={'width': 393, 'height': 852}, is_mobile=True, has_touch=True)
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.route('**/*', lambda r: r.continue_() if r.request.url.startswith(origin) else r.abort())
        page.goto(origin + '/', wait_until='load')
        page.evaluate(SETUP)
        page.wait_for_function("() => !document.getElementById('bugReportButton').hidden")

        def box(selector):
            return page.evaluate(
                "(s) => { const e = document.querySelector(s); if (!e) return null;"
                " const r = e.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; }", selector)

        # 1. До табеля: кнопка над нижним меню.
        fab = box('#bugReportButton')
        assert fab and fab[2] > 0, 'кнопка 🐞 не видна на «Линии»'
        assert not page.evaluate("() => document.body.classList.contains('tabel-open')"), \
            'класс tabel-open появился без табеля'
        print(f'OK   без табеля кнопка на месте: y={round(fab[1])} h={round(fab[3])}')

        # 2. Открываем табель: слой появляется, класс ставится.
        page.evaluate(MOUNT)
        page.wait_for_function("() => { const a = document.querySelector('.tn-app'); return !!a && !a.hidden; }")
        page.wait_for_function("() => document.body.classList.contains('tabel-open')")
        print('OK   табель открыт, body.tabel-open проставлен наблюдателем')

        # 3. Кнопка выше слоя табеля и не перекрывает его переключатели.
        fab = box('#bugReportButton')
        app = box('.tn-app')
        assert app and app[3] > 0, 'слой табеля не отрисован'
        z_fab = page.evaluate("() => Number(getComputedStyle(document.getElementById('bugReportButton')).zIndex)")
        z_app = page.evaluate("() => Number(getComputedStyle(document.querySelector('.tn-app')).zIndex)")
        assert z_fab > z_app, f'слой кнопки {z_fab} не выше табеля {z_app}'
        center = page.evaluate(
            "() => { const r = document.getElementById('bugReportButton').getBoundingClientRect();"
            " const e = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);"
            " return e ? e.id : null; }")
        assert center == 'bugReportButton', f'над табелем в точке кнопки лежит {center}'
        print(f'OK   в табеле кнопка видна: z {z_fab} > {z_app}, верхний элемент — сама кнопка')

        nav = box('.tn-app > nav')
        status = box('.tn-app > .tn-status')
        for name, rect in (('вкладки табеля', nav), ('строка состояния', status)):
            if not rect or rect[2] == 0:
                continue
            overlap = fab[1] < rect[1] + rect[3] and fab[1] + fab[3] > rect[1]
            assert not overlap, f'кнопка перекрывает {name}: кнопка y={round(fab[1])}..{round(fab[1] + fab[3])}, {name} y={round(rect[1])}..{round(rect[1] + rect[3])}'
        page.screenshot(path=str(SHOTS / 'bug-report-fab-over-tabel.png'))
        print('OK   кнопка не закрывает вкладки и строку состояния табеля')

        # 4. Нажатие в табеле открывает окно жалобы.
        page.click('#bugReportButton')
        page.wait_for_function("() => document.querySelector('.bug-report-dialog').open === true")
        assert page.locator('[data-bug-message]').is_visible(), 'в табеле окно жалобы не показалось'
        page.screenshot(path=str(SHOTS / 'bug-report-dialog-in-tabel.png'))
        print('OK   в табеле окно жалобы открывается')

        # 5. Табель закрыли — кнопка вернулась на прежнее место.
        page.evaluate("() => document.querySelector('.bug-report-dialog').close()")
        page.evaluate("() => { const a = document.querySelector('.tn-app'); a.hidden = true; }")
        page.wait_for_function("() => !document.body.classList.contains('tabel-open')")
        back = box('#bugReportButton')
        assert abs(back[1] - fab[1]) > 20, f'после закрытия табеля кнопка не вернулась: было y={round(fab[1])}, стало y={round(back[1])}'
        print(f'OK   табель закрыт, кнопка снова ниже: y={round(back[1])}')

        assert not page.evaluate('() => document.documentElement.scrollWidth > innerWidth'), 'горизонтальная прокрутка'
        assert not errors, errors
        browser.close()
    print('ИТОГ: OK — кнопка 🐞 видна и работает в табеле, слои и геометрия совпадают')


if __name__ == '__main__':
    main()
