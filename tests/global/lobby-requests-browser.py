#!/usr/bin/env python3
"""Лобби: одна карточка заявки, заявки в «Кто онлайн», мастер открывает смену.

Замечания владельца 01.12.2026 по тестовой линии:
  1) мастер ждёт одобрения — под карточкой смены появлялся второй блок
     «Мои заявки» с той же сменой и «Отозвать»; нужна одна карточка;
  2) красная цифра на значке связи открывала лист «Кто сейчас онлайн», где
     заявок не было и одобрить их было нечем; нужны заявки сверху листа;
  3) мастер в лобби выбирал объект и «Дневная» — смена не открывалась, потому
     что приложение шло старым маршрутом start (одна смена на всё
     пространство), а параллельные смены создаёт маршрут v2.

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
  document.body.setAttribute('data-perms-ready', '1');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  syncState.errors = {};
  return true;
}"""

# ---------- 1. лобби: одна карточка ожидания ----------

LOBBY = """() => {
  const out = {};
  const mount = document.createElement('div');
  mount.id = 'probeLobbyMount';
  const headerMount = document.createElement('div');
  const popupMount = document.createElement('div');
  document.body.appendChild(mount);
  document.body.appendChild(headerMount);
  document.body.appendChild(popupMount);
  const calls = { command: [] };
  const shift = { shiftId: 'shift_a', state: 'active', objectId: 'o1',
                  objectName: 'Тестовая смена', shiftType: 'day',
                  workDate: '2026-12-01', joinState: 'pending', membersCount: 2 };
  const lobby = WorkingTestLobby.createLobby({
    doc: document, mount, headerMount, popupMount,
    transport: {
      command(settings) { calls.command.push(settings); return Promise.resolve({ ok: true, result: {} }); },
      listShifts() { return Promise.resolve({ ok: true, items: [shift] }); }
    },
    journal: { enqueue() { return { ok: true }; } },
    now: () => Date.now(),
    online: () => true,
    currentUser: () => ({ uid: 'debug_admin', displayName: 'Админ', role: 'admin' }),
    confirm: () => Promise.resolve(true),
    notify: () => {},
    activeShiftId: () => null,
    canChat: () => true
  });
  window.__probeLobby = lobby;
  window.__probeCalls = calls;
  lobby.setShifts([shift]);
  const screen = lobby.render();
  out.cards = screen.querySelectorAll('.lobby-shift').length;
  out.myRequestsBlock = screen.querySelectorAll('.lobby-my-requests').length;
  out.requestCards = screen.querySelectorAll('.lobby-request').length;
  const shiftBtn = screen.querySelector('.lobby-btn-shift');
  out.shiftLabel = shiftBtn ? shiftBtn.textContent : '';
  out.shiftDisabled = shiftBtn ? shiftBtn.disabled : null;
  const withdraw = screen.querySelector('.lobby-btn-withdraw');
  out.withdrawLabel = withdraw ? withdraw.textContent : '';
  out.withdrawInCard = !!(withdraw && withdraw.closest('.lobby-shift'));

  // Заявка в мою смену: красная цифра на значке связи и список для листа.
  lobby.setIncoming([{ uid: 'u2', displayName: 'Пётр', targetRole: 'master',
                       shiftId: 'shift_a', shift: shift, canDecide: true }]);
  const badge = document.querySelector('#hdrConnBtn .lobby-header-badge');
  out.badge = badge ? badge.textContent : '';
  out.incoming = lobby.state().incoming.length;
  return out;
}"""

WITHDRAW = """async () => {
  const lobby = window.__probeLobby;
  const screen = lobby.render();
  const withdraw = screen.querySelector('.lobby-btn-withdraw');
  await withdraw.click();
  await new Promise(resolve => setTimeout(resolve, 50));
  const after = lobby.render();
  const btn = after.querySelector('.lobby-btn-shift');
  return {
    commands: window.__probeCalls.command.map(item => item.method + ' ' + item.path),
    requests: lobby.state().myRequests.length,
    label: btn ? btn.textContent : '',
    withdrawLeft: after.querySelectorAll('.lobby-btn-withdraw').length
  };
}"""

# ---------- 2. заявки сверху листа «Кто онлайн» ----------

ONLINE = """async () => {
  const out = {};
  const lobby = window.__probeLobby;
  lobby.setIncoming([
    { uid: 'u2', displayName: 'Пётр', targetRole: 'master', shiftId: 'shift_a',
      shift: { objectName: 'Тестовая смена' }, canDecide: true },
    { uid: 'u4', displayName: 'Сергей', targetRole: 'lopater', shiftId: 'shift_a',
      shift: { objectName: 'Тестовая смена' }, canDecide: false }
  ]);
  const mount = document.getElementById('onlineSheet');
  const screen = WorkingTestOnline.createOnlineScreen({
    doc: document, mount,
    transport: {
      readPresenceOverview() {
        return Promise.resolve({ ok: true, overview: {
          format: 'samosval-presence-overview', version: 1, readAt: Date.now(),
          shifts: [{ shiftId: 'shift_a', objectName: 'Тестовая смена', shiftKind: 'day',
                     workDate: '2026-12-01', online: 1,
                     members: [{ uid: 'u2', name: 'Пётр', role: 'master', online: true, lastSeenAt: Date.now() }] }],
          outside: [] } });
      },
      presenceHeartbeat() { return Promise.resolve({ ok: true }); }
    },
    now: () => Date.now(),
    requests: () => lobby.state().incoming,
    onDecide: (row, decision) => decision === 'approve'
      ? lobby.approve(row)
      : lobby.reject(row, decision === 'reject-shift' ? 'shift' : 'now'),
    onCount: () => {},
    onDiagnostics: () => {}
  });
  window.__probeOnline = screen;
  screen.open();
  await screen.refresh();
  const body = mount.querySelector('.online-body');
  const block = body ? body.querySelector('.online-requests') : null;
  out.blockFirst = !!(block && body.children[0] === block);
  out.title = block ? block.querySelector('.online-requests-title').textContent : '';
  out.names = block ? Array.from(block.querySelectorAll('.online-request-name')).map(n => n.textContent) : [];
  out.approve = block ? Array.from(block.querySelectorAll('[data-action="approve"]')).map(n => n.textContent) : [];
  out.reject = block ? Array.from(block.querySelectorAll('[data-action="reject-now"]')).map(n => n.textContent) : [];
  out.rejectShift = block ? Array.from(block.querySelectorAll('[data-action="reject-shift"]')).map(n => n.textContent) : [];
  out.rows = block ? block.querySelectorAll('.online-request').length : 0;
  out.groups = mount.querySelectorAll('.online-group').length;
  out.error = !!mount.querySelector('.online-error');
  return out;
}"""

APPROVE = """async () => {
  const screen = window.__probeOnline;
  const lobby = window.__probeLobby;
  const before = window.__probeCalls.command.length;
  const btn = document.querySelector('#onlineSheet [data-action="approve"]');
  btn.click();
  await new Promise(resolve => setTimeout(resolve, 120));
  const block = document.querySelector('#onlineSheet .online-requests');
  return {
    commands: window.__probeCalls.command.slice(before).map(item => item.method + ' ' + item.path),
    incoming: lobby.state().incoming.length,
    rows: block ? block.querySelectorAll('.online-request').length : 0,
    blockGone: !block
  };
}"""

# ---------- 2.1 живой счёт онлайна в значке связи ----------

COUNT = """async () => {
  const out = {};
  const mount = document.createElement('div');
  mount.hidden = true;
  document.body.appendChild(mount);
  const screen = WorkingTestOnline.createOnlineScreen({
    doc: document, mount,
    transport: {
      readPresenceOverview() {
        return Promise.resolve({ ok: true, overview: {
          format: 'samosval-presence-overview', version: 1, readAt: Date.now(),
          shifts: [{ shiftId: 'shift_a', objectName: 'Тестовая смена', shiftKind: 'day',
                     workDate: '2026-12-01', online: 2,
                     members: [
                       { uid: 'u1', name: 'Иван', role: 'foreman', online: true, lastSeenAt: Date.now() },
                       { uid: 'u2', name: 'Пётр', role: 'master', online: true, lastSeenAt: Date.now() }
                     ] }],
          outside: [] } });
      },
      presenceHeartbeat() { return Promise.resolve({ ok: true }); }
    },
    now: () => Date.now(),
    onCount: total => window.__wtSetHeaderOnlineCount(total)
  });
  window.__probeCountScreen = screen;
  screen.startWatch();
  await new Promise(resolve => setTimeout(resolve, 150));
  const node = document.getElementById('hdrOnlineCount');
  out.text = node.textContent;
  out.hidden = node.hidden;
  out.open = screen.isOpen();
  out.panel = mount.querySelectorAll('.online-panel').length;
  screen.stopWatch();
  return out;
}"""

# ---------- 3. мастер открывает свою смену ----------

START = """async () => {
  const out = {};
  const created = [];
  let oldPath = 0;
  const savedCreate = window.__wtCreateShiftV2;
  const savedBusiness = window.nasBusinessCommand;
  const savedPerms = permissionsLoaded;
  window.__wtCreateShiftV2 = input => { created.push(input); return Promise.resolve({ ok: true, result: { shift: { shiftId: 'shift_new' } } }); };
  window.nasBusinessCommand = () => { oldPath += 1; return Promise.resolve({ ok: true }); };
  permissionsLoaded = false; // табель в проверке не нужен
  out.v2On = nasV2ShiftsEnabled();
  try {
    await startShiftWithObject('Тестовая смена', 'o1', 'day');
  } finally {
    permissionsLoaded = savedPerms;
    window.nasBusinessCommand = savedBusiness;
    if (savedCreate) window.__wtCreateShiftV2 = savedCreate; else delete window.__wtCreateShiftV2;
  }
  out.created = created;
  out.oldPath = oldPath;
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

        lobby = page.evaluate(LOBBY)
        print('лобби:', lobby)
        withdraw = page.evaluate(WITHDRAW)
        print('отзыв:', withdraw)
        page.evaluate("() => { window.__probeLobby.setShifts([{shiftId:'shift_a',state:'active',objectId:'o1',objectName:'Тестовая смена',shiftType:'day',workDate:'2026-12-01',joinState:'pending',membersCount:2}]); window.__probeLobby.render(); }")
        page.evaluate("() => { document.getElementById('probeLobbyMount').style.cssText='position:fixed;left:0;top:0;width:393px;z-index:10000;background:var(--bg);padding:8px'; }")
        page.screenshot(path=str(SHOTS / 'lobby-one-card.png'),
                        clip={'x': 0, 'y': 0, 'width': 393, 'height': 300})

        online = page.evaluate(ONLINE)
        print('лист онлайн:', online)
        page.wait_for_timeout(200)
        page.screenshot(path=str(SHOTS / 'online-requests.png'),
                        clip={'x': 0, 'y': 0, 'width': 393, 'height': 852})
        approved = page.evaluate(APPROVE)
        print('одобрение:', approved)

        count = page.evaluate(COUNT)
        print('счёт онлайна:', count)

        start = page.evaluate(START)
        print('открытие смены:', start)

        if lobby['cards'] != 1:
            failures.append('карточек смены не одна: ' + repr(lobby['cards']))
        if lobby['myRequestsBlock'] != 0:
            failures.append('блок «Мои заявки» всё ещё рисуется')
        if lobby['requestCards'] != 0:
            failures.append('вторая карточка той же смены осталась')
        if lobby['shiftLabel'] != 'Ждём одобрения' or lobby['shiftDisabled'] is not True:
            failures.append('состояние ожидания не в карточке: ' + repr([lobby['shiftLabel'], lobby['shiftDisabled']]))
        if lobby['withdrawLabel'] != 'Отозвать' or not lobby['withdrawInCard']:
            failures.append('кнопка «Отозвать» не в карточке смены')
        if lobby['badge'] != '1':
            failures.append('красная цифра заявок не появилась: ' + repr(lobby['badge']))
        if withdraw['commands'] != ['DELETE /api/v2/shifts/shift_a/join-requests']:
            failures.append('отзыв ушёл не той командой: ' + repr(withdraw['commands']))
        if withdraw['label'] != 'Присоединиться' or withdraw['withdrawLeft'] != 0:
            failures.append('после отзыва карточка не вернулась к «Присоединиться»')

        if not online['blockFirst']:
            failures.append('заявки не сверху листа «Кто онлайн»')
        if online['title'] != 'Заявки в мои смены':
            failures.append('заголовок блока заявок: ' + repr(online['title']))
        if online['names'] != ['Пётр', 'Сергей']:
            failures.append('имена в заявках: ' + repr(online['names']))
        if online['approve'] != ['Одобрить'] or online['reject'] != ['Отклонить'] or online['rejectShift'] != ['Отклонить на эту смену']:
            failures.append('кнопки решения в листе: ' + repr([online['approve'], online['reject'], online['rejectShift']]))
        if online['rows'] != 2:
            failures.append('строк заявок в листе: ' + repr(online['rows']))
        if online['error'] or online['groups'] < 1:
            failures.append('список людей не показался: ' + repr([online['error'], online['groups']]))
        if approved['commands'] != ['POST /api/v2/shifts/shift_a/join-requests/u2/approve']:
            failures.append('одобрение из листа ушло не той командой: ' + repr(approved['commands']))
        if approved['incoming'] != 1 or approved['rows'] != 1:
            failures.append('после одобрения список не обновился: ' + repr([approved['incoming'], approved['rows']]))

        if count['text'] != '2' or count['hidden']:
            failures.append('значок связи не показал число онлайн без нажатия: ' + repr(count))
        if count['open'] or count['panel']:
            failures.append('лист открывался ради счёта: ' + repr([count['open'], count['panel']]))

        if not start['v2On']:
            failures.append('на собранной странице v2-смены выключены: мастер не сможет открыть смену')
        if len(start['created']) != 1:
            failures.append('смена не создана маршрутом v2: ' + repr(start['created']))
        else:
            input = start['created'][0]
            if input.get('shiftType') != 'day' or input.get('objectId') != 'o1':
                failures.append('в v2 ушёл не тот объект или тип: ' + repr(input))
            if not isinstance(input.get('workDate'), str) or len(input['workDate']) != 10:
                failures.append('дата смены не в формате сервера: ' + repr(input.get('workDate')))
        if start['oldPath'] != 0:
            failures.append('старый маршрут start всё ещё вызывается: ' + repr(start['oldPath']))

        if errors:
            failures.append('ошибки страницы: ' + repr(errors[:2]))
        browser.close()
    server.shutdown()

    print('снимки:', SHOTS / 'lobby-one-card.png', SHOTS / 'online-requests.png')
    print('ИТОГ:', 'OK' if not failures else 'ОШИБКИ')
    for failure in failures:
        print(' -', failure)
    raise SystemExit(1 if failures else 0)


if __name__ == '__main__':
    main()
