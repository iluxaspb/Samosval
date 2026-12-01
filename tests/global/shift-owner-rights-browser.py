#!/usr/bin/env python3
"""Хозяин смены: настройка набора у админа и шестерёнка на своём чипе.

Решения владельца 01.12.2026 (пункты 1–3 блокнота):
  * «Хозяин смены» — не роль пользователя, а набор прав, который действует
    только в смене, которой человек ведёт. Поэтому в списке ролей он стоит
    отдельной группой «В смене» и с отдельной подписью;
  * три права хозяин делает только сам и никому не передаёт — в матрице они
    под замком, чтобы админ не искал, почему галочка «не сохраняется»;
  * отдельная галочка «Хозяин может отбирать права»;
  * на своём чипе смены есть шестерёнка, на чужой смене её нет.

Проверяем на собранной странице канала (не на копии кода), Chromium 393×852.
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
  initialized = true;
  document.body.setAttribute('data-perms-ready', '1');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  return { ready: true };
}"""

MATRIX = """() => {
  const out = {};
  currentUid = 'debug_admin'; currentUserRole = 'admin'; currentUserStatus = 'active';
  permissionsLoaded = true; initialized = true;
  permissionsConfig = Object.assign({}, permissionsConfig, {
    shift_owner: {
      tabs: ['line', 'archive', 'report', 'analytics'],
      actions: ['action_load', 'action_ttn', 'manage_shift_members'],
      switches: ['shift_owner_revoke'],
      revision: 1
    }
  });
  switchAdminTab('permissions');
  const sel = document.getElementById('permRoleSelect');
  const option = [...sel.options].find(o => o.value === 'shift_owner');
  out.hasOption = !!option;
  out.optionLabel = option ? option.textContent : '';
  out.optionGroup = option && option.parentElement ? option.parentElement.label : '';
  sel.value = 'shift_owner';
  renderPermissionsMatrix();
  const cont = document.getElementById('permissionsMatrixContainer');
  const lock = cont.querySelector('input[data-type="action"][value="manage_shift_members"]');
  out.lockPresent = !!lock;
  out.lockChecked = !!(lock && lock.checked);
  out.lockDisabled = !!(lock && lock.disabled);
  out.lockMark = !!(lock && lock.parentElement && lock.parentElement.textContent.includes('только хозяин'));
  const revoke = cont.querySelector('input[data-type="action"][value="shift_owner_revoke"]');
  out.revokePresent = !!revoke;
  out.revokeChecked = !!(revoke && revoke.checked);
  const note = cont.querySelector('p');
  out.note = note ? note.textContent : '';
  return out;
}"""

GEAR = """() => {
  const out = {};
  const mount = document.createElement('div');
  mount.id = 'testShiftStrip';
  document.body.appendChild(mount);
  const rows = [
    { shiftId: 's_own', objectName: 'Мой объект', state: 'active', ownerUid: 'me' },
    { shiftId: 's_foreign', objectName: 'Чужой объект', state: 'active', ownerUid: 'other' },
    { shiftId: 's_closing', objectName: 'Закрывается', state: 'closing', ownerUid: 'me' }
  ];
  const store = { visibleShifts: () => rows, activeShiftId: () => 's_own' };
  const selector = WorkingTestShiftSelector.createShiftSelector({
    store, doc: document, mount, legacyState: {},
    onSwitch: () => {}, select: () => {},
    lastActionAt: () => 0, seenAt: () => 0, markSeen: () => {}, offline: () => false,
    canManage: (id) => {
      const row = rows.find(x => x.shiftId === id);
      if (!row) return false;
      const owner = row.ownerUid || '';
      const closing = row.state === 'closing' || row.closing === true;
      return owner === 'me' && !closing;
    },
    onManage: (id) => { window.__managedShift = id; }
  });
  selector.render();
  const tabs = [...mount.querySelectorAll('.shift-tab')];
  out.tabs = tabs.length;
  out.gears = mount.querySelectorAll('.shift-tab-gear').length;
  const own = tabs.find(t => t.dataset.shiftId === 's_own');
  const foreign = tabs.find(t => t.dataset.shiftId === 's_foreign');
  const closing = tabs.find(t => t.dataset.shiftId === 's_closing');
  out.gearOnOwn = !!(own && own.querySelector('.shift-tab-gear'));
  out.gearOnForeign = !!(foreign && foreign.querySelector('.shift-tab-gear'));
  out.gearOnClosing = !!(closing && closing.querySelector('.shift-tab-gear'));
  const gear = own && own.querySelector('.shift-tab-gear');
  if (gear) gear.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  out.clicked = window.__managedShift || null;
  selector.destroy();
  mount.remove();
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

        matrix = page.evaluate(MATRIX)
        print('матрица:', matrix)
        page.screenshot(path=str(SHOTS / 'shift-owner-matrix.png'))
        gear = page.evaluate(GEAR)
        print('шестерёнка:', gear)

        if not matrix['hasOption']:
            failures.append('в списке ролей нет «Хозяин смены»')
        if 'Хозяин смены' not in matrix['optionLabel']:
            failures.append('подпись пункта не «Хозяин смены»: ' + repr(matrix['optionLabel']))
        if matrix['optionGroup'] != 'В смене':
            failures.append('пункт не в отдельной группе «В смене»: ' + repr(matrix['optionGroup']))
        if not matrix['lockPresent'] or not matrix['lockChecked'] or not matrix['lockDisabled']:
            failures.append('право «добавлять/убирать людей» не под замком: ' + repr(matrix))
        if not matrix['lockMark']:
            failures.append('рядом с замком нет подписи «только хозяин»')
        if not matrix['revokePresent'] or not matrix['revokeChecked']:
            failures.append('нет галочки «Хозяин может отбирать права»: ' + repr(matrix))
        if 'Действуют только в смене' not in matrix['note']:
            failures.append('нет подписи «права только в своей смене»: ' + repr(matrix['note']))

        if gear['tabs'] != 3:
            failures.append('полоса смен собрала не три чипа: ' + repr(gear['tabs']))
        if not gear['gearOnOwn']:
            failures.append('на своём чипе нет шестерёнки')
        if gear['gearOnForeign']:
            failures.append('шестерёнка есть на чужой смене')
        if gear['gearOnClosing']:
            failures.append('шестерёнка есть на закрывающейся смене')
        if gear['gears'] != 1:
            failures.append('шестерёнок не одна: ' + repr(gear['gears']))
        if gear['clicked'] != 's_own':
            failures.append('тап по шестерёнке не открыл управление своей сменой: ' + repr(gear['clicked']))

        if errors:
            failures.append('ошибки страницы: ' + repr(errors[:2]))
        browser.close()
    server.shutdown()

    print('снимок:', SHOTS / 'shift-owner-matrix.png')
    print('ИТОГ:', 'OK' if not failures else 'ОШИБКИ')
    for failure in failures:
        print(' -', failure)
    raise SystemExit(1 if failures else 0)


if __name__ == '__main__':
    main()
