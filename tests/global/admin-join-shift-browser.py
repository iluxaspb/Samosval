#!/usr/bin/env python3
"""Админ в чужой смене: смотрит всё, но меняет только после «Войти в смену».

Решение владельца 01.12.2026: «Если администратор зашёл в смену, хозяином
которой он не является, он в этой смене не показывается онлайн и не имеет права
вносить правки. Ему всё видно. При первой попытке отметить погрузку или ещё
что-то должно высветиться модальное окно «Войти в смену?» — «да», «нет». Если
«да», админ вошёл в смену и может полноценно в ней участвовать».

Проверяем на собранной странице канала (не на копии кода), Chromium 393×852:
  1) чужая смена: правило входа срабатывает, окно именно «Войти в смену?»;
  2) «Отмена» — ничего не отправили, в смену не вошли, повторного окна нет;
  3) «Войти» — уходит команда участия, строка смены становится своей, и окно
     больше не спрашивает (действие можно повторять без вопросов).
"""
import http.server
import json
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
  // Мост смен подменяем своим: настоящий store из сборки + подставной
  // транспорт, который считает команды участия. Так проверяется живая логика
  // правила, а не заглушка вместо неё.
  const store = WorkingTestShiftContexts.createShiftContextStore({
    uid: 'debug_admin', workspaceId: 'main_workspace'
  });
  store.replaceVisibleShifts([{
    shiftId: 'shift_foreign', objectId: 'o1', objectName: 'Чужая смена',
    workDate: '2026-12-01', shiftType: 'day', state: 'active',
    ownerUid: 'master_owner', ownerName: 'Мастер', joinState: 'bypass',
    isMember: false, shiftRevision: 4
  }]);
  // Ревизия смены нужна команде участия: кладём честный снимок в контекст.
  const generation = store.beginRequest({ shiftId: 'shift_foreign', requestKind: 'snapshot' });
  store.applySnapshot({
    generation,
    snapshot: {
      shiftId: 'shift_foreign', workspaceId: 'main_workspace',
      shift: { shiftId: 'shift_foreign', state: 'active', objectId: 'o1',
               objectName: 'Чужая смена', ownerUid: 'master_owner' },
      revisions: { shift: 4 }, members: [{ uid: 'master_owner', revision: 2 }]
    }
  });
  const calls = [];
  window.__joinCalls = calls;
  const transport = {
    addMember(input) {
      calls.push({ kind: 'addMember', input });
      return Promise.resolve({ ok: true, result: {}, operationId: input.operationId });
    },
    removeMember(input) { calls.push({ kind: 'removeMember', input }); return Promise.resolve({ ok: true }); },
    presenceHeartbeat() { return Promise.resolve({ ok: true }); },
    readShiftMemberRights() { return Promise.resolve({ ok: false }); }
  };
  window.nasV2Shifts = () => ({ store, transport });
  state.shift = { id: 'shift_foreign', objectId: 'o1', objectName: 'Чужая смена' };
  return true;
}"""

# 1. Правило входа и текст окна.
ASK = """() => {
  const out = {};
  out.required = window.shiftJoinRequired('shift_foreign');
  out.ownShift = (() => {
    const rows = nasV2Shifts().store.visibleShifts();
    return rows.length;
  })();
  const pending = window.ensureShiftJoined('shift_foreign');
  const card = document.querySelector('.pcm-card');
  out.title = card ? card.querySelector('.pcm-title').textContent : '';
  out.message = card ? card.querySelector('.pcm-message').textContent : '';
  out.confirm = card ? card.querySelector('.pcm-btn-confirm').textContent : '';
  out.cancel = card ? card.querySelector('.pcm-btn-cancel').textContent : '';
  window.__joinPending = pending;
  return out;
}"""

CANCEL = """async () => {
  const out = {};
  document.querySelector('.pcm-btn-cancel').click();
  out.joined = await window.__joinPending;
  out.calls = window.__joinCalls.length;
  out.required = window.shiftJoinRequired('shift_foreign');
  out.overlay = !!document.querySelector('.pcm-overlay');
  return out;
}"""

JOIN = """async () => {
  const out = {};
  const pending = window.ensureShiftJoined('shift_foreign');
  document.querySelector('.pcm-btn-confirm').click();
  out.joined = await pending;
  out.calls = window.__joinCalls.map(c => ({ kind: c.kind, uid: c.input && c.input.uid, shiftId: c.input && c.input.shiftId }));
  out.required = window.shiftJoinRequired('shift_foreign');
  out.row = nasV2Shifts().store.visibleShifts()[0];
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

        ask = page.evaluate(ASK)
        print('окно входа:', json.dumps(ask, ensure_ascii=False))
        page.wait_for_timeout(400)
        page.screenshot(path=str(SHOTS / 'admin-join-shift.png'),
                        clip={'x': 0, 'y': 0, 'width': 393, 'height': 520})

        cancel = page.evaluate(CANCEL)
        print('отмена:', json.dumps(cancel, ensure_ascii=False))

        joined = page.evaluate(JOIN)
        print('вход:', json.dumps(joined, ensure_ascii=False))

        if not ask['required']:
            failures.append('чужая смена не требует входа: админ смог бы править без участия')
        if ask['title'] != 'Войти в смену?':
            failures.append('окно называется не «Войти в смену?»: ' + repr(ask['title']))
        if ask['confirm'] != 'Войти' or ask['cancel'] != 'Отмена':
            failures.append('кнопки окна не «Войти»/«Отмена»: ' + repr([ask['confirm'], ask['cancel']]))

        if cancel['joined'] is not False:
            failures.append('«Отмена» всё равно вошла в смену: ' + repr(cancel['joined']))
        if cancel['calls'] != 0:
            failures.append('«Отмена» отправила команду участия: ' + repr(cancel['calls']))
        if not cancel['required']:
            failures.append('после «Отмены» смена перестала требовать вход')
        if cancel['overlay']:
            failures.append('окно не закрылось после «Отмены»')

        if joined['joined'] is not True:
            failures.append('«Войти» не вошло в смену: ' + repr(joined['joined']))
        if len(joined['calls']) != 1 or joined['calls'][0]['kind'] != 'addMember':
            failures.append('не ушла ровно одна команда участия: ' + repr(joined['calls']))
        else:
            if joined['calls'][0]['uid'] != 'debug_admin':
                failures.append('команда участия не про самого админа: ' + repr(joined['calls'][0]))
            if joined['calls'][0]['shiftId'] != 'shift_foreign':
                failures.append('команда участия ушла не в ту смену: ' + repr(joined['calls'][0]))
        if joined['required']:
            failures.append('после входа окно спрашивало бы снова')
        if joined['row'].get('isMember') is not True:
            failures.append('строка смены не стала своей: ' + repr(joined['row'].get('isMember')))

        if errors:
            failures.append('ошибки страницы: ' + repr(errors[:2]))
        browser.close()
    server.shutdown()

    print('снимок:', SHOTS / 'admin-join-shift.png')
    print('ИТОГ:', 'OK' if not failures else 'ОШИБКИ')
    for failure in failures:
        print(' -', failure)
    raise SystemExit(1 if failures else 0)


if __name__ == '__main__':
    main()
