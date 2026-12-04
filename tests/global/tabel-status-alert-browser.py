#!/usr/bin/env python3
"""Живая проверка строки состояния табеля (жалоба №3, 02.12.2026).

Требование владельца: нижней строки «Убунту подключён · очередь пуста · локально 0
· конфликты 0» нет совсем; состояние показывается одной строкой 14 px в самом
верху табеля, текст в ней бежит, как на вкладке «Линия».

Жалоба №19 (04.12.2026): кнопок «↻» и «Конфликты» в шапке больше нет. Конфликт
показывается сам модальным окном с читаемой таблицей различий и кнопкой «Позже».
Проверяем на настоящей странице в Chromium 393×852.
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

# Настоящий конфликт: модуль табеля получает состояние с одной неразрешённой
# записью. Кнопки в шапке нет, поэтому окно обязано открыться само.
CONFLICT = """async () => {
  const m = await import(new URL('./working-test/tabel-v2/conflict-view.mjs', document.baseURI).href);
  const now = Date.now();
  const s = {
    store: {
      closed: false,
      state: {jobs: [{id: 'qa-conflict', key: 'qa-object/day:1', status: 'conflict',
        before: {data: {note: 'до правок'}},
        remote: {data: {note: 'версия сервера'}, authorName: 'Сервер', time: now - 1000},
        data: {note: 'моя версия'}, author: {name: 'Я'}, time: now}]},
      get: () => ({data: {}}),
      listeners: new Set(),
    },
    host: {data: () => ({objects: [{id: 'qa-object', name: 'Объект QA'}]})},
    root: document.querySelector('.tn-app'),
  };
  window.__qaConflictUI = m.autoConflicts(s);
}"""

# Длинная проблема — ровно та, что владелец видел на пол-экрана. Теперь она
# обязана уместиться в одну строку 14 px и бежать.
LONG_PROBLEM = ('Ошибка отправки · Убунту: сервер вернул 500 · Нет сети — данные '
                'сохраняются на устройстве · Ждёт отправки: 12 · Конфликтов: 2')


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

        # 1. Нижней панели с текстом статуса больше нет вовсе.
        footer = page.evaluate("() => { const f = document.querySelector('.tn-app > .tn-status');"
                               " return f ? f.innerText.trim() : null; }")
        assert footer is None, f'нижняя панель осталась: {footer!r}'
        print('OK   нижней строки состояния нет')

        # 2. Кнопок «↻» и «Конфликты» в шапке больше нет (жалоба №19).
        header = page.evaluate("""() => {
          const h = document.querySelector('.tn-app > .tn-header');
          if (!h) return null;
          return {sync: !!h.querySelector('[data-action="sync"]'),
                  conflicts: !!h.querySelector('[data-action="conflicts"]')};
        }""")
        assert header is not None, 'в табеле нет шапки'
        assert not header['sync'], 'в шапке осталась кнопка синхронизации'
        assert not header['conflicts'], 'в шапке осталась кнопка «Конфликты»'
        print('OK   в шапке нет кнопок «↻» и «Конфликты»')

        # 2б. Конфликт показывается сам: читаемая таблица различий и «Позже».
        page.evaluate(CONFLICT)
        page.wait_for_selector('dialog.tn-conflict-dialog[open]', timeout=5000)
        text = page.evaluate("() => document.querySelector('dialog.tn-conflict-dialog[open]').innerText")
        assert 'Примечание' in text, f'в окне нет различий: {text[:200]!r}'
        assert 'версия сервера' in text and 'моя версия' in text, f'окно не показывает обе версии: {text[:200]!r}'
        defer = page.evaluate("() => document.querySelector('dialog.tn-conflict-dialog[open] footer [data-action=close]').textContent.trim()")
        assert defer == 'Позже', f'кнопка отложить называется {defer!r}'
        page.screenshot(path=str(SHOTS / 'tabel-conflict-auto.png'))
        page.locator('dialog.tn-conflict-dialog[open] footer [data-action=close]').click()
        page.wait_for_selector('dialog.tn-conflict-dialog', state='detached', timeout=5000)
        page.evaluate("() => window.__qaConflictUI?.dispose()")
        print('OK   конфликт открывается сам, различия читаются, «Позже» откладывает')

        # 3. При порядке строки нет и места она не занимает.
        clean = page.evaluate("() => { const a = document.querySelector('.tn-app [data-status]');"
                              " return a ? {hidden: a.hidden, box: a.getBoundingClientRect().height} : null; }")
        assert clean and clean['hidden'] is True, f'строка состояния не скрыта: {clean}'
        assert clean['box'] == 0, f'скрытая строка занимает {clean["box"]} px'
        print('OK   при порядке строки нет и она не занимает места')
        page.screenshot(path=str(SHOTS / 'tabel-status-clean.png'))

        # 4. Настоящая проблема: одна строка 14 px в самом верху, текст бежит.
        page.evaluate("""(text) => {
          const a = document.querySelector('.tn-app [data-status]');
          a.hidden = false;
          a.classList.add('is-error', 'is-marquee');
          a.innerHTML = '<span class="tn-status-track"><span class="tn-status-move">' +
            '<span class="tn-status-text"></span><span class="tn-status-text" aria-hidden="true"></span>' +
            '</span></span>';
          a.querySelectorAll('.tn-status-text').forEach(node => { node.textContent = text; });
        }""", LONG_PROBLEM)
        info = page.evaluate("""() => {
          const a = document.querySelector('.tn-app [data-status]');
          const header = document.querySelector('.tn-app > .tn-header');
          const move = a.querySelector('.tn-status-move');
          const r = a.getBoundingClientRect(); const h = header.getBoundingClientRect();
          const style = getComputedStyle(a);
          return {top: r.top, height: r.height, appTop: document.querySelector('.tn-app').getBoundingClientRect().top,
                  beforeHeader: r.top < h.top, font: style.fontSize, overflow: style.overflow,
                  nowrap: style.whiteSpace, scrollHeight: a.scrollHeight,
                  animation: getComputedStyle(move).animationName};
        }""")
        assert info['height'] > 0, 'строка проблемы не показалась'
        assert abs(info['height'] - 14) <= 1, f'высота строки {info["height"]} px, ожидалось 14 px'
        assert info['font'] == '11px', f'шрифт строки {info["font"]}, ожидался 11px'
        assert info['overflow'] == 'hidden' and info['nowrap'] == 'nowrap', f'текст не в одну строку: {info}'
        assert info['scrollHeight'] <= 16, f'строка выросла до {info["scrollHeight"]} px — это не одна строка'
        assert info['beforeHeader'], 'строка стоит не над шапкой'
        assert abs(info['top'] - info['appTop']) < 2, f'строка не в самом верху: {info}'
        assert info['animation'] != 'none', f'текст не бежит: animation={info["animation"]}'
        print(f'OK   проблема — одна строка 14 px, шрифт {info["font"]}, текст бежит ({info["animation"]})')
        page.screenshot(path=str(SHOTS / 'tabel-status-problem.png'))

        assert not errors, f'ошибки страницы: {errors[:3]}'
        print('ИТОГ: OK')
        browser.close()
    server.shutdown()


if __name__ == '__main__':
    main()
