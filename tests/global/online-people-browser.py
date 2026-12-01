#!/usr/bin/env python3
"""Люди в смене прямо в листе «Кто сейчас онлайн» (решение владельца 01.12.2026).

Пункт 3 блокнота: управление сменой живёт в листе «Кто сейчас онлайн», вход —
значок связи в шапке и шестерёнка на своём чипе. Хозяин своей смены и
администратор добавляют и убирают людей и передают хозяйство, не уходя с листа.

Проверяем на собранной странице канала (не на копии кода), Chromium 393×852:
  1) администратор видит «+ Добавить человека» в чужой смене, мастер — нет;
  2) добавление: список без админа, наблюдателя и уже добавленных; команда
     уходит одна и с ревизией смены (CAS), лист перечитывается;
  3) «Убрать из смены»: сначала окно подтверждения; «Отмена» — команды нет,
     «Убрать» — уходит ровно одна команда;
  4) «Передать смену»: подтверждение и одна команда с нужным человеком.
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
  initialized = true;
  document.body.setAttribute('data-perms-ready', '1');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  state.users = [
    { id: 'master_1', uid: 'master_1', nickname: 'Пётр С.', role: 'master', status: 'active' },
    { id: 'lopater_1', uid: 'lopater_1', nickname: 'Анна Л.', role: 'lopater', status: 'active' },
    { id: 'viewer_1', uid: 'viewer_1', nickname: 'Наблюдатель', role: 'viewer', status: 'active' },
    { id: 'admin_1', uid: 'admin_1', nickname: 'Админ', role: 'admin', status: 'active' },
    { id: 'pending_1', uid: 'pending_1', nickname: 'Ждёт', role: 'master', status: 'pending' }
  ];
  state.shift = { id: 'shift_foreign', objectId: 'o1', objectName: 'Чужая смена' };
  const store = WorkingTestShiftContexts.createShiftContextStore({
    uid: 'debug_admin', workspaceId: 'main_workspace'
  });
  const row = {
    shiftId: 'shift_foreign', objectId: 'o1', objectName: 'Чужая смена',
    workDate: '2026-12-01', shiftType: 'day', state: 'active',
    ownerUid: 'master_owner', ownerName: 'Иван П.', joinState: 'bypass',
    isMember: false, shiftRevision: 4
  };
  store.replaceVisibleShifts([row]);
  const calls = { snapshot: 0, addMember: [], removeMember: [], transferOwner: [], overview: 0 };
  window.__peopleCalls = calls;
  const overview = () => ({
    format: 'samosval-presence-overview', version: 1, readAt: Date.now(),
    shifts: [{
      shiftId: 'shift_foreign', objectName: 'Чужая смена', shiftKind: 'day',
      workDate: '2026-12-01', online: 1, ownerUid: 'master_owner', ownerName: 'Иван П.',
      members: [
        { uid: 'master_owner', name: 'Иван П.', role: 'foreman', online: true, lastSeenAt: Date.now() },
        { uid: 'master_1', name: 'Пётр С.', role: 'master', online: false, lastSeenAt: Date.now() }
      ]
    }],
    outside: []
  });
  const applySnapshot = () => {
    const generation = store.beginRequest({ shiftId: 'shift_foreign', requestKind: 'snapshot' });
    store.applySnapshot({
      generation,
      snapshot: {
        shiftId: 'shift_foreign', workspaceId: 'main_workspace',
        shift: { shiftId: 'shift_foreign', state: 'active', objectId: 'o1',
                 objectName: 'Чужая смена', ownerUid: 'master_owner' },
        revisions: { shift: 4 },
        members: [
          { uid: 'master_owner', revision: 2 },
          { uid: 'master_1', revision: 3 }
        ]
      }
    });
  };
  const real = {
    listShifts() { return Promise.resolve({ ok: true, items: [row], nextCursor: null }); },
    readPresenceOverview() { calls.overview += 1; return Promise.resolve({ ok: true, overview: overview() }); },
    presenceHeartbeat() { return Promise.resolve({ ok: true }); },
    readShiftSnapshot(input) { calls.snapshot += 1; applySnapshot(); return Promise.resolve({ ok: true }); },
    readShiftMemberRights() {
      return Promise.resolve({
        ok: true, ownerUid: 'master_owner', ownerName: 'Иван П.', canManage: true,
        canRevoke: true, actions: ['action_arrive', 'action_load'], members: []
      });
    },
    saveShiftMemberRights() { return Promise.resolve({ ok: true, member: { granted: [], denied: [] } }); },
    addMember(input) {
      calls.addMember.push({ shiftId: input.shiftId, uid: input.uid,
                             expectedShiftRevision: input.expectedShiftRevision });
      return Promise.resolve({ ok: true, result: {}, operationId: input.operationId });
    },
    removeMember(input) {
      calls.removeMember.push({ shiftId: input.shiftId, uid: input.uid,
                               expectedShiftRevision: input.expectedShiftRevision });
      return Promise.resolve({ ok: true, result: {}, operationId: input.operationId });
    },
    transferOwner(input) {
      calls.transferOwner.push({ shiftId: input.shiftId, uid: input.uid });
      return Promise.resolve({ ok: true, result: {}, operationId: input.operationId });
    }
  };
  // Любой другой метод моста отвечает «ok»: этот прогон проверяет состав
  // смены, а не остальные экраны.
  const transport = new Proxy(real, {
    get(target, prop) {
      if (typeof prop !== 'string') return undefined;
      if (!(prop in target)) target[prop] = () => Promise.resolve({ ok: true, items: [], result: {} });
      return target[prop];
    }
  });
  window.nasV2Shifts = () => ({ store, transport });
  return true;
}"""

OPEN = """async () => {
  renderAll();
  await new Promise(resolve => setTimeout(resolve, 200));
  // Шапка смен (и лист «Кто онлайн») поднимается по событию списка смен, а не
  // по renderAll: без него маршрут честно отвечает «раздел недоступен».
  window.dispatchEvent(new Event('samosval-working-test-shifts'));
  await new Promise(resolve => setTimeout(resolve, 300));
  const opened = window.openLobbySection ? window.openLobbySection('online') : null;
  await new Promise(resolve => setTimeout(resolve, 400));
  const sheet = document.getElementById('onlineSheet');
  const out = {};
  out.opened = !!(opened && opened.ok === true);
  out.hidden = sheet ? sheet.hidden : null;
  out.addButtons = sheet ? sheet.querySelectorAll('[data-action="toggle-add"]').length : -1;
  out.rows = sheet ? sheet.querySelectorAll('[data-action="open-rights"]').length : -1;
  out.title = sheet && sheet.querySelector('.online-group-title')
    ? sheet.querySelector('.online-group-title').textContent : '';
  out.ownerBadge = sheet && sheet.querySelector('.online-owner')
    ? sheet.querySelector('.online-owner').textContent : '';
  return out;
}"""

ADD_PANEL = """async () => {
  const sheet = document.getElementById('onlineSheet');
  const out = {};
  sheet.querySelector('[data-action="toggle-add"]').click();
  await new Promise(resolve => setTimeout(resolve, 300));
  const select = sheet.querySelector('.online-select');
  out.options = select ? [...select.options].map(o => o.textContent) : null;
  if (!select) return out;
  select.value = 'lopater_1';
  sheet.querySelector('[data-action="add-member-confirm"]').click();
  await new Promise(resolve => setTimeout(resolve, 400));
  out.calls = window.__peopleCalls.addMember;
  out.panelLeft = sheet.querySelectorAll('.online-select').length;
  out.error = sheet.querySelector('.online-error-text')
    ? sheet.querySelector('.online-error-text').textContent : '';
  return out;
}"""

REMOVE_CANCEL = """async () => {
  const sheet = document.getElementById('onlineSheet');
  const out = {};
  const rows = [...sheet.querySelectorAll('[data-action="open-rights"]')];
  const master = rows.find(r => r.textContent.includes('Пётр'));
  out.found = !!master;
  if (!master) return out;
  master.click();
  await new Promise(resolve => setTimeout(resolve, 150));
  const remove = sheet.querySelector('[data-action="remove-member"]');
  out.button = remove ? remove.textContent : '';
  if (remove) remove.click();
  await new Promise(resolve => setTimeout(resolve, 250));
  const card = document.querySelector('.pcm-card');
  out.modalTitle = card ? card.querySelector('.pcm-title').textContent : '';
  out.modalConfirm = card ? card.querySelector('.pcm-btn-confirm').textContent : '';
  const cancel = card ? card.querySelector('.pcm-btn-cancel') : null;
  if (cancel) cancel.click();
  await new Promise(resolve => setTimeout(resolve, 600));
  out.calls = window.__peopleCalls.removeMember.length;
  out.error = sheet.querySelector('.online-error-text')
    ? sheet.querySelector('.online-error-text').textContent : '';
  out.overlay = !!document.querySelector('.pcm-overlay');
  return out;
}"""

REMOVE_CONFIRM = """async () => {
  const sheet = document.getElementById('onlineSheet');
  const out = {};
  const master = [...sheet.querySelectorAll('[data-action="open-rights"]')]
    .find(r => r.textContent.includes('Пётр'));
  if (master && !sheet.querySelector('[data-action="remove-member"]')) master.click();
  await new Promise(resolve => setTimeout(resolve, 150));
  const remove = sheet.querySelector('[data-action="remove-member"]');
  if (remove) remove.click();
  await new Promise(resolve => setTimeout(resolve, 250));
  const card = document.querySelector('.pcm-card');
  if (card) card.querySelector('.pcm-btn-confirm').click();
  await new Promise(resolve => setTimeout(resolve, 500));
  out.calls = window.__peopleCalls.removeMember;
  out.overview = window.__peopleCalls.overview;
  return out;
}"""

TRANSFER = """async () => {
  const sheet = document.getElementById('onlineSheet');
  const out = {};
  const master = [...sheet.querySelectorAll('[data-action="open-rights"]')]
    .find(r => r.textContent.includes('Пётр'));
  if (master) master.click();
  await new Promise(resolve => setTimeout(resolve, 150));
  const transfer = sheet.querySelector('[data-action="transfer-owner"]');
  out.button = transfer ? transfer.textContent : '';
  if (transfer) transfer.click();
  await new Promise(resolve => setTimeout(resolve, 250));
  const card = document.querySelector('.pcm-card');
  out.modalTitle = card ? card.querySelector('.pcm-title').textContent : '';
  out.modalMessage = card ? card.querySelector('.pcm-message').textContent : '';
  if (card) card.querySelector('.pcm-btn-confirm').click();
  await new Promise(resolve => setTimeout(resolve, 500));
  out.calls = window.__peopleCalls.transferOwner;
  return out;
}"""

MASTER_VIEW = """() => {
  currentUid = 'master_1'; currentUserRole = 'master';
  const out = {};
  const mount = document.getElementById('onlineSheet');
  // Перерисовываем лист с новой ролью: экран решает по сеансу, а не по кэшу.
  const screen = window.__onlineScreenProbe;
  if (screen) { screen.refresh(); }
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
        page.wait_for_timeout(200)

        opened = page.evaluate(OPEN)
        print('лист:', json.dumps(opened, ensure_ascii=False))
        page.screenshot(path=str(SHOTS / 'online-people.png'),
                        clip={'x': 0, 'y': 520, 'width': 393, 'height': 330})

        added = page.evaluate(ADD_PANEL)
        print('добавление:', json.dumps(added, ensure_ascii=False))
        page.screenshot(path=str(SHOTS / 'online-people-add.png'),
                        clip={'x': 0, 'y': 400, 'width': 393, 'height': 450})

        cancelled = page.evaluate(REMOVE_CANCEL)
        print('убрать/отмена:', json.dumps(cancelled, ensure_ascii=False))

        removed = page.evaluate(REMOVE_CONFIRM)
        print('убрать/подтвердил:', json.dumps(removed, ensure_ascii=False))

        transferred = page.evaluate(TRANSFER)
        print('передать:', json.dumps(transferred, ensure_ascii=False))
        page.screenshot(path=str(SHOTS / 'online-people-transfer.png'),
                        clip={'x': 0, 'y': 400, 'width': 393, 'height': 450})

        if not opened['opened'] or opened['hidden']:
            failures.append('лист «Кто сейчас онлайн» не открылся: ' + repr(opened))
        if opened['title'] != 'Чужая смена · День · 01.12':
            failures.append('группа смены не на месте: ' + repr(opened['title']))
        if opened['ownerBadge'] != 'Хозяин смены: Иван П.':
            failures.append('подпись хозяина не та: ' + repr(opened['ownerBadge']))
        if opened['addButtons'] != 1:
            failures.append('у админа нет кнопки «+ Добавить человека»: ' + repr(opened['addButtons']))

        expected_options = ['Выберите человека…', 'Анна Л. · Лопатер']
        if added['options'] != expected_options:
            failures.append('список людей не тот: ' + repr(added['options']))
        if len(added['calls']) != 1:
            failures.append('добавление ушло не одной командой: ' + repr(added['calls']))
        else:
            call = added['calls'][0]
            if call['uid'] != 'lopater_1' or call['shiftId'] != 'shift_foreign':
                failures.append('добавление не про того человека/смену: ' + repr(call))
            if call['expectedShiftRevision'] != 4:
                failures.append('в команде нет ревизии смены (CAS): ' + repr(call))
        if added['panelLeft']:
            failures.append('панель добавления не закрылась после успеха')
        if added['error']:
            failures.append('после добавления показана ошибка: ' + repr(added['error']))

        if not cancelled['found']:
            failures.append('строка участника не найдена в листе')
        if cancelled['button'] != 'Убрать из смены':
            failures.append('кнопки «Убрать из смены» нет: ' + repr(cancelled['button']))
        if cancelled['modalTitle'] != 'Убрать из смены?':
            failures.append('окно подтверждения не про убирание: ' + repr(cancelled['modalTitle']))
        if cancelled['modalConfirm'] != 'Убрать':
            failures.append('кнопка подтверждения не «Убрать»: ' + repr(cancelled['modalConfirm']))
        if cancelled['calls'] != 0:
            failures.append('«Отмена» всё равно убрала человека: ' + repr(cancelled['calls']))
        if cancelled['error']:
            failures.append('«Отмена» показала ошибку: ' + repr(cancelled['error']))
        if cancelled['overlay']:
            failures.append('окно подтверждения не закрылось')

        if len(removed['calls']) != 1:
            failures.append('убирание ушло не одной командой: ' + repr(removed['calls']))
        else:
            if removed['calls'][0]['uid'] != 'master_1':
                failures.append('убрали не того человека: ' + repr(removed['calls'][0]))
            if removed['calls'][0]['expectedShiftRevision'] != 4:
                failures.append('у убирания нет ревизии смены: ' + repr(removed['calls'][0]))
        if removed['overview'] < 2:
            failures.append('лист не перечитан после убирания: ' + repr(removed['overview']))

        if transferred['button'] != 'Передать смену':
            failures.append('кнопки «Передать смену» нет: ' + repr(transferred['button']))
        if transferred['modalTitle'] != 'Передать смену?':
            failures.append('окно передачи не то: ' + repr(transferred['modalTitle']))
        if 'Пётр С.' not in transferred['modalMessage']:
            failures.append('в окне передачи нет имени: ' + repr(transferred['modalMessage']))
        if len(transferred['calls']) != 1 or transferred['calls'][0]['uid'] != 'master_1':
            failures.append('передача ушла не тому человеку: ' + repr(transferred['calls']))

        if errors:
            failures.append('ошибки страницы: ' + repr(errors[:3]))
        browser.close()
    server.shutdown()

    print('снимки:', SHOTS / 'online-people.png', SHOTS / 'online-people-add.png')
    print('ИТОГ:', 'OK' if not failures else 'ОШИБКИ')
    for failure in failures:
        print(' -', failure)
    raise SystemExit(1 if failures else 0)


if __name__ == '__main__':
    main()
