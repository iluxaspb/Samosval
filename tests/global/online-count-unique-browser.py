#!/usr/bin/env python3
"""Значок «Люди онлайн»: один человек в двух сменах считается один раз.

Жалоба №5 (02.12.2026, администратор): администратор состоит в двух открытых
сменах, других людей в сети нет — в кружочке связи рисовалось «2». Причина:
общее число складывалось из счётчиков групп-смен, а не из уникальных людей.
Жалоба №6 (02.12.2026, экран «Сводка», сборка 5ec4d083): то же самое — значок
показывал двоих, хотя в сети один человек.

Проверяем на собранной странице канала (не на копии кода), Chromium 393×852:
  1) фон отдаёт в значок связи одно человека, а не двух;
  2) подпись значка (aria-label) говорит то же число;
  3) лист «Кто сейчас онлайн» по-прежнему показывает человека в каждой его
     смене, и счётчик внутри группы остаётся посменным — правку не перепутали
     со «скрыть лишние строки»;
  4) на экране «Сводка» (откуда пришла жалоба №6) значок показывает того же
     одного человека;
  5) ошибок страницы нет.
"""
import http.server
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SHOTS = Path('/tmp/opencode/shots')

SETUP = """() => {
  hasPermission = () => true; hasTabAccess = () => true; permissionsLoaded = true;
  currentUserRole = 'admin'; currentUserStatus = 'active'; currentUid = 'admin_1';
  initialized = true;
  document.body.setAttribute('data-perms-ready', '1');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  syncState.errors = {};
  return true;
}"""

# Один и тот же человек онлайн в двух открытых сменах; в «Объекте 2» рядом с
# ним мастер, который не в сети.
COUNT = """async () => {
  const out = {};
  const overview = () => ({
    format: 'samosval-presence-overview', version: 1, readAt: Date.now(),
    shifts: [
      {
        shiftId: 'shift_a', objectName: 'Сетевая ул.', shiftKind: 'day', workDate: '2026-12-01',
        online: 1, ownerUid: 'admin_1', ownerName: 'Илья',
        members: [{ uid: 'admin_1', name: 'Илья', role: 'admin', online: true, lastSeenAt: Date.now() }]
      },
      {
        shiftId: 'shift_b', objectName: 'Объект 2', shiftKind: 'night', workDate: '2026-12-01',
        online: 1, ownerUid: 'admin_1', ownerName: 'Илья',
        members: [
          { uid: 'admin_1', name: 'Илья', role: 'admin', online: true, lastSeenAt: Date.now() },
          { uid: 'master_1', name: 'Пётр С.', role: 'master', online: false, lastSeenAt: Date.now() - 3600000 }
        ]
      }
    ],
    outside: []
  });
  const mount = document.createElement('div');
  mount.id = 'onlineCountMount';
  mount.hidden = true;
  document.body.appendChild(mount);
  const screen = WorkingTestOnline.createOnlineScreen({
    doc: document, mount,
    transport: {
      readPresenceOverview() { return Promise.resolve({ ok: true, overview: overview() }); },
      readShiftMemberRights() {
        return Promise.resolve({ ok: true, ownerUid: 'admin_1', ownerName: 'Илья',
                                 canManage: true, canRevoke: true, actions: [], members: [] });
      },
      presenceHeartbeat() { return Promise.resolve({ ok: true }); }
    },
    now: () => Date.now(),
    me: () => ({ uid: 'admin_1', role: 'admin', name: 'Илья' }),
    onCount: total => window.__wtSetHeaderOnlineCount(total)
  });
  window.__probeCountScreen = screen;
  screen.startWatch();
  await new Promise(resolve => setTimeout(resolve, 200));
  const badge = document.getElementById('hdrOnlineCount');
  const conn = document.getElementById('hdrConnBtn');
  out.badge = badge ? badge.textContent : null;
  out.badgeHidden = badge ? badge.hidden : null;
  out.aria = conn ? conn.getAttribute('aria-label') : null;
  // Тот же ответ через открытый лист: число наружу обязано совпадать.
  screen.open();
  await new Promise(resolve => setTimeout(resolve, 300));
  out.badgeAfterOpen = badge ? badge.textContent : null;
  const sheet = mount.querySelector('.online-sheet');
  out.groups = sheet ? [...sheet.querySelectorAll('.online-group-title')].map(node => node.textContent) : [];
  out.chips = sheet ? [...sheet.querySelectorAll('.online-chip')].map(node => node.textContent) : [];
  out.rows = sheet ? [...sheet.querySelectorAll('.online-person-name')].map(node => node.textContent) : [];
  out.onlineRows = sheet ? [...sheet.querySelectorAll('.online-person.is-online')].length : -1;
  screen.close();
  // Жалоба №6 пришла с экрана «Сводка»: значок в шапке — общий, и на этом
  // экране он обязан показывать то же число людей, а не смен.
  try { switchTab('report', document.getElementById('nav-report')); } catch (error) { out.tabError = String(error); }
  await new Promise(resolve => setTimeout(resolve, 300));
  out.badgeOnReport = badge ? badge.textContent : null;
  out.activeTab = document.querySelector('.nav-btn.active')
    ? document.querySelector('.nav-btn.active').textContent.trim() : null;
  screen.stopWatch();
  return out;
}"""


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def log_message(self, *a):
        pass


def main():
    SHOTS.mkdir(parents=True, exist_ok=True)
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    failures = []
    with sync_playwright() as play:
        browser = play.chromium.launch(headless=True, chromium_sandbox=False)
        context = browser.new_context(viewport={'width': 393, 'height': 852},
                                      device_scale_factor=3, service_workers='block')
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e).split('\n')[0]))
        page.goto(f'http://127.0.0.1:{server.server_port}/index-working-test.html',
                  wait_until='domcontentloaded')
        page.wait_for_timeout(1500)
        page.evaluate(SETUP)
        page.wait_for_timeout(300)

        result = page.evaluate(COUNT)
        print('счёт онлайна:', result)
        page.screenshot(path=str(SHOTS / 'online-count-unique.png'),
                        clip={'x': 0, 'y': 0, 'width': 393, 'height': 220})
        if result['badge'] != '1':
            failures.append('значок связи показал не одного человека: ' + repr(result['badge']))
        if result['badgeHidden'] is not False:
            failures.append('значок с числом скрыт: ' + repr(result['badgeHidden']))
        if not result['aria'] or 'Кто онлайн: 1.' not in result['aria']:
            failures.append('подпись значка не про одного человека: ' + repr(result['aria']))
        if result['badgeAfterOpen'] != '1':
            failures.append('открытый лист сбил число в значке: ' + repr(result['badgeAfterOpen']))
        if result['chips'] != ['1 онлайн', '1 онлайн']:
            failures.append('счётчик внутри группы смены изменился: ' + repr(result['chips']))
        if result['groups'] != ['Сетевая ул. · День · 01.12', 'Объект 2 · Ночь · 01.12']:
            failures.append('группы смен не на месте: ' + repr(result['groups']))
        if result['rows'] != ['Илья', 'Илья', 'Пётр С.']:
            failures.append('людей в списке стало меньше: ' + repr(result['rows']))
        if result['onlineRows'] != 2:
            failures.append('строк «онлайн» в листе не две: ' + repr(result['onlineRows']))
        if result.get('tabError'):
            failures.append('вкладка «Сводка» не открылась: ' + repr(result['tabError']))
        if result['badgeOnReport'] != '1':
            failures.append('на «Сводке» значок показал не одного человека: '
                            + repr(result['badgeOnReport']))
        if 'Сводка' not in (result['activeTab'] or ''):
            failures.append('экран «Сводка» не открылся: ' + repr(result['activeTab']))
        if errors:
            failures.append('ошибки страницы: ' + repr(errors[:3]))
        browser.close()
    server.shutdown()

    print('снимок:', SHOTS / 'online-count-unique.png')
    print('ИТОГ:', 'OK' if not failures else 'ОШИБКИ')
    for failure in failures:
        print(' -', failure)
    raise SystemExit(1 if failures else 0)


if __name__ == '__main__':
    main()
