#!/usr/bin/env python3
"""Не-участник смены видит спокойную шапку, а не «Ошибка загрузки: nas-shifts».

Замечание владельца 01.12.2026: при смене аккаунта на мастера или лопатаря
шапка показывала «Ошибка загрузки: nas-shifts», хотя связь была в порядке.
Причина: список открытых смен рабочего пространства видит каждый активный
человек, а содержимое смены читает только её участник — сервер отвечает
404 shift-not-visible. Клиент брал первую смену списка рабочей, читал её
снимок и записывал отказ как сбой связи.

Проверяем на собранной странице канала (не на копии кода):
  * store не делает чужую смену рабочей и не даёт в неё переключиться;
  * отказ по участию не попадает в общий индикатор синхронизации;
  * отказ по участию не выключает мост v2 целиком (раньше 404 считался
    признаком «сервер не знает маршрутов»);
  * шапка в этом состоянии не показывает «Ошибка загрузки»;
  * в окне диагностики причина читается словами, а не «[object Object]».

Chromium 393×852, собранная страница канала working-test.
"""
import http.server
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SHOTS = Path('/tmp/opencode/shots')

SETUP = """() => {
  hasPermission = () => true; hasTabAccess = () => true; permissionsLoaded = true;
  currentUserRole = 'master'; currentUserStatus = 'active'; currentUid = 'debug_master';
  document.body.setAttribute('data-perms-ready', '1');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  const header = document.getElementById('mainHeader');
  if (header) header.style.display = '';
  syncState.errors = {};
  return true;
}"""

# Смена открыта, но человек в неё не входит: именно это состояние было у
# мастера и лопатаря на живом стенде.
CHECK = """() => {
  const out = {};
  const store = WorkingTestShiftContexts.createShiftContextStore({
    uid: currentUid, workspaceId: WORKSPACE_ID, storage: null
  });
  const foreign = { shiftId: 'shift_foreign', state: 'active', objectName: 'Тест777',
                    workDate: '2026-12-01', shiftType: 'day', joinState: 'can-request' };
  store.replaceVisibleShifts([foreign]);
  out.activeAfterList = store.activeShiftId();
  out.canOpen = store.canOpenShift('shift_foreign');
  out.selectForeign = store.selectShift('shift_foreign');
  out.visibleCount = store.visibleShifts().length;

  const mine = { shiftId: 'shift_mine', state: 'active', objectName: 'Тест777',
                 workDate: '2026-12-01', shiftType: 'day', joinState: 'member' };
  store.replaceVisibleShifts([foreign, mine]);
  out.activeWithOwn = store.activeShiftId();

  // Отказ по участию приходит от сервера, когда снимок чужой смены всё же
  // запросили (например, человек только что вышел из смены).
  const fakeStore = { visibleShifts: () => [foreign], activeShiftId: () => null };
  syncState.errors = {};
  nasV2BridgeError(fakeStore, { code: 'shift-not-visible', status: 404 });
  nasV2BridgeError(fakeStore, { code: 'not-shift-member', status: 403 });
  out.errorsAfterRefusal = Object.keys(syncState.errors || {});
  out.v2Unsupported = nasV2Unsupported;

  const status = getSyncStatus();
  out.statusState = status.state;
  out.statusText = status.text;

  // Текст причины в диагностике: раньше было «[object Object]».
  reportSyncError('nas', { code: 'shift-not-visible', status: 404, details: { shiftId: 'shift_foreign' } });
  out.diagnosticCode = syncState.errors['nas'] && syncState.errors['nas'].code;
  out.diagnosticText = syncState.errors['nas'] && syncState.errors['nas'].message;
  syncState.errors = {};
  updateSyncUI();
  out.headerText = (document.getElementById('hdrStatusText') || {}).textContent || '';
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
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.goto(f'http://127.0.0.1:{server.server_port}/index-working-test.html',
                  wait_until='domcontentloaded')
        page.wait_for_timeout(1500)
        page.evaluate(SETUP)
        page.wait_for_timeout(300)
        data = page.evaluate(CHECK)
        page.screenshot(path=str(SHOTS / 'non-member-calm.png'),
                        clip={'x': 0, 'y': 0, 'width': 393, 'height': 120})

        print('состояние:', data)

        if data['activeAfterList'] is not None:
            failures.append('чужая смена стала рабочей: снимок вернёт 404 и покрасит шапку')
        if data['canOpen'] is not False:
            failures.append('store считает чужую смену доступной')
        if data['selectForeign'] is not False:
            failures.append('в чужую смену можно переключиться')
        if data['visibleCount'] != 1:
            failures.append('смена пропала из списка лобби: человек не сможет попроситься')
        if data['activeWithOwn'] != 'shift_mine':
            failures.append('своя смена не выбрана: ' + repr(data['activeWithOwn']))
        if data['errorsAfterRefusal']:
            failures.append('отказ по участию попал в индикатор: ' + repr(data['errorsAfterRefusal']))
        if data['v2Unsupported'] is not False:
            failures.append('отказ по участию выключил мост v2')
        if data['statusState'] == 'error':
            failures.append('шапка показывает ошибку загрузки: ' + data['statusText'])
        if 'Ошибка загрузки' in (data['statusText'] or ''):
            failures.append('в строке состояния «Ошибка загрузки»: ' + data['statusText'])
        if data['headerText'] and 'Ошибка' in data['headerText']:
            failures.append('в шапке висит ошибка: ' + data['headerText'])
        if 'не её участник' not in (data['diagnosticText'] or ''):
            failures.append('причина в диагностике не читается: ' + repr(data['diagnosticText']))
        if 'object Object' in (data['diagnosticText'] or ''):
            failures.append('в диагностике по-прежнему [object Object]')
        if errors:
            failures.append('ошибки страницы: ' + repr(errors[:2]))
        browser.close()
    server.shutdown()

    print('снимок:', SHOTS / 'non-member-calm.png')
    print('ИТОГ:', 'OK' if not failures else 'ОШИБКИ')
    for failure in failures:
        print(' -', failure)
    raise SystemExit(1 if failures else 0)


if __name__ == '__main__':
    main()
