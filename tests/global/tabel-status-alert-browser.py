#!/usr/bin/env python3
"""Живая проверка строки состояния табеля (жалоба владельца 02.12.2026).

Строка «Убунту подключён · очередь пуста · локально 0 · конфликты 0» убрана из
низа. При порядке её нет вовсе; настоящая проблема показывается строкой 14 px в
самом верху экрана. Проверяем на настоящей странице в Chromium 393×852.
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
  const container = document.querySelector('.container');
  if (container) container.style.display = 'block';
  wtSessionUser = null;
  wtSession = {profile: {uid: 'debug_admin', email: 'a@b.c', nickname: 'Админ', role: 'admin',
                         status: 'active', revision: 1, bugReport: true},
               accessToken: 'qa-token', refreshToken: '', expiresAt: Date.now() + 3600000};
  if (typeof updateNavUI === 'function') updateNavUI();
}"""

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
        page.evaluate(MOUNT)
        page.wait_for_selector('.tn-app', timeout=15000)

        # 1. При порядке строки нет вовсе.
        hidden = page.evaluate("() => { const a = document.querySelector('.tn-app [data-status]');"
                               " return a ? {hidden: a.hidden, text: a.textContent.trim(),"
                               " box: a.getBoundingClientRect().height} : null; }")
        assert hidden and hidden['hidden'] is True, f'строка состояния не скрыта: {hidden}'
        assert hidden['text'] == '', f'при порядке остался текст: {hidden["text"]!r}'
        assert hidden['box'] == 0, f'скрытая строка занимает {hidden["box"]} px'
        print('OK   при порядке строки нет и она не занимает места')

        # 2. Внизу табеля текста статуса не осталось.
        footer_text = page.evaluate("() => { const f = document.querySelector('.tn-app > .tn-status');"
                                    " return f ? f.innerText.trim() : null; }")
        assert 'очередь' not in (footer_text or ''), f'внизу осталась строка: {footer_text!r}'
        print(f'OK   внизу только кнопки: {footer_text!r}')

        page.screenshot(path=str(SHOTS / 'tabel-status-clean.png'))

        # 3. Как выглядит настоящая проблема: строку включаем руками — сама
        # логика «когда показывать» проверена юнит-тестом (9/9).
        page.evaluate("""() => {
          const a = document.querySelector('.tn-app [data-status]');
          a.textContent = 'Ошибка отправки · Убунту: сервер вернул 500';
          a.hidden = false; a.classList.add('is-error');
        }""")
        info = page.evaluate("""() => {
          const a = document.querySelector('.tn-app [data-status]');
          const header = document.querySelector('.tn-app > .tn-header');
          const r = a.getBoundingClientRect(); const h = header.getBoundingClientRect();
          return {top: r.top, height: r.height, font: getComputedStyle(a).fontSize,
                  beforeHeader: r.top < h.top, appTop: document.querySelector('.tn-app').getBoundingClientRect().top};
        }""")
        assert info['height'] > 0, 'строка проблемы не показалась'
        assert info['font'] == '14px', f'шрифт строки {info["font"]}, ожидался 14px'
        assert info['beforeHeader'], 'строка стоит не над шапкой'
        assert abs(info['top'] - info['appTop']) < 2, f'строка не в самом верху: {info}'
        print(f'OK   проблема показана строкой {info["font"]} в самом верху (y={info["top"]:.0f})')
        page.screenshot(path=str(SHOTS / 'tabel-status-problem.png'))

        assert not errors, f'ошибки страницы: {errors[:3]}'
        print('ИТОГ: OK')
        browser.close()
    server.shutdown()


if __name__ == '__main__':
    main()
