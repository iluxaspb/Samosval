#!/usr/bin/env python3
"""Админ в чужой смене не правит линию без входа (решение владельца 01.12.2026).

Жалоба владельца: «администратор без входа в смену по-прежнему может управлять
машинами, погрузкой, отгрузкой ТТН. Надо, чтобы он сначала вошёл в смену —
не исподтишка, всё должно быть прозрачно».

Проверяем на собранной странице (не на копии кода), Chromium 393×852:
  1) погрузка в чужой смене: команда НЕ уходит, появляется окно «Войти в смену?»;
  2) «Отмена» — команда всё равно не ушла, окно закрылось;
  3) добавление самосвала на линию в чужой смене — тоже окно, без команды;
  4) «Войти» — уходит ровно одна команда участия, и после неё правка проходит.

Старый снимок линии намеренно указывает на ДРУГУЮ смену: именно так у владельца
и получалось «правит без входа» — сверка шла со снимком, а не с выбранной
сменой полосы, и проверка молча пропускала действие.
"""
import http.server
import json
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path('/home/iluxa/.local/share/opencode/worktree/83b6a4/testline-direction-material')
SHOTS = Path('/tmp/opencode/shots')

SETUP = """() => {
  hasPermission = () => true; hasTabAccess = () => true; permissionsLoaded = true;
  currentUserRole = 'admin'; currentUserStatus = 'active'; currentUid = 'debug_admin';
  document.body.setAttribute('data-perms-ready', '1');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';

  const store = WorkingTestShiftContexts.createShiftContextStore({
    uid: 'debug_admin', workspaceId: 'main_workspace'
  });
  store.replaceVisibleShifts([{
    shiftId: 'shift_foreign', objectId: 'o1', objectName: 'Чужая смена',
    workDate: '2026-12-01', shiftType: 'day', state: 'active',
    ownerUid: 'master_owner', ownerName: 'Мастер', joinState: 'bypass',
    isMember: false, shiftRevision: 4
  }]);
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
  window.__calls = calls;
  window.nasV2Shifts = () => ({ store, transport: {
    addMember(i) { calls.push({kind:'addMember', uid:i.uid, shiftId:i.shiftId}); return Promise.resolve({ok:true,result:{},operationId:i.operationId}); },
    removeMember() { calls.push({kind:'removeMember'}); return Promise.resolve({ok:true}); },
    presenceHeartbeat() { return Promise.resolve({ok:true}); },
    readShiftMemberRights() { return Promise.resolve({ok:false}); },
    addTruck(i) { calls.push({kind:'addTruck', shiftId:i.shiftId, truckId:i.truckId}); return Promise.resolve({ok:true, result:{}}); },
    submitLine(i) { calls.push({kind:'submitLine'}); return Promise.resolve({outcome:'confirmed'}); },
    listShifts() { return Promise.resolve({ok:true, shifts:[]}); }
  }});

  // Кнопки линии подключаются по событию смен: без него __wtAddTruckToShift ещё
  // не существует (тот же приём, что в online-people-browser.py). Событие шлём
  // ДО подстановки данных: обработчик перерисовывает экран и чистит состояние.
  window.dispatchEvent(new Event('samosval-working-test-shifts'));

  state.shift = { id: 'shift_old', shiftId: 'shift_old', objectId: 'o-old',
                  objectName: 'Прежняя смена', isActive: true };
  state.trucks = [{ id: 'truck_1', brand: 'Камаз', number: '111', defaultVol: 10 }];
  state.truckStatus = { truck_1: { id: 'truck_1', shiftId: 'shift_foreign', onLine: true,
    arriveStatus: '10:00', arriveTimestamp: Date.now() - 3600000, cycleRevision: 1, ttnRevision: 0,
    lastLoadTimestamp: 0 } };
  state.logs = [];
  return {
    activeId: window.__wtActiveShiftId(),
    required: window.shiftJoinRequired('shift_foreign'),
    hasAddTruck: typeof window.__wtAddTruckToShift,
    intent: !!window.captureLineIntent('truck_1')
  };
}"""

LOAD = """async () => {
  const out = {};
  const pending = window.performLoad('truck_1');
  await new Promise(r => setTimeout(r, 500));
  out.result = await pending;
  const card = document.querySelector('.pcm-card');
  out.title = card ? card.querySelector('.pcm-title').textContent : '';
  out.confirm = card ? card.querySelector('.pcm-btn-confirm').textContent : '';
  out.cancel = card ? card.querySelector('.pcm-btn-cancel').textContent : '';
  out.callsAtAsk = window.__calls.map(c => c.kind);
  if (card) card.querySelector('.pcm-btn-cancel').click();
  await new Promise(r => setTimeout(r, 800));
  out.calls = window.__calls.map(c => c.kind);
  out.overlay = !!document.querySelector('.pcm-overlay');
  return out;
}"""

TRUCK = """async () => {
  const out = {};
  // Не ждём промис до ответа в окне: иначе клик по «Отмене» не случится.
  const pending = window.__wtAddTruckToShift('truck_1');
  await new Promise(r => setTimeout(r, 500));
  const card = document.querySelector('.pcm-card');
  out.title = card ? card.querySelector('.pcm-title').textContent : '';
  out.callsAtAsk = window.__calls.map(c => c.kind);
  if (card) card.querySelector('.pcm-btn-cancel').click();
  out.result = await pending;
  await new Promise(r => setTimeout(r, 800));
  out.calls = window.__calls.map(c => c.kind);
  out.overlay = !!document.querySelector('.pcm-overlay');
  return out;
}"""

JOIN = """async () => {
  const out = {};
  const pending = window.ensureShiftJoined('shift_foreign');
  await new Promise(r => setTimeout(r, 250));
  const confirm = document.querySelector('.pcm-btn-confirm');
  out.asked = !!confirm;
  if (confirm) confirm.click();
  out.joined = await pending;
  await new Promise(r => setTimeout(r, 500));
  out.calls = window.__calls.map(c => c.kind);
  out.required = window.shiftJoinRequired('shift_foreign');
  out.row = nasV2Shifts().store.visibleShifts()[0];
  return out;
}"""

AFTER_JOIN = """async () => {
  const out = {};
  const queued = await window.performLoad('truck_1');
  await new Promise(r => setTimeout(r, 600));
  out.queued = queued;
  out.overlay = !!document.querySelector('.pcm-overlay');
  out.calls = window.__calls.map(c => c.kind);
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
        setup = page.evaluate(SETUP)
        print('setup:', json.dumps(setup, ensure_ascii=False))
        page.wait_for_timeout(300)

        load = page.evaluate(LOAD)
        print('погрузка:', json.dumps(load, ensure_ascii=False))
        page.screenshot(path=str(SHOTS / 'admin-join-line.png'),
                        clip={'x': 0, 'y': 0, 'width': 393, 'height': 520})

        truck = page.evaluate(TRUCK)
        print('машина:', json.dumps(truck, ensure_ascii=False))

        joined = page.evaluate(JOIN)
        print('вход:', json.dumps(joined, ensure_ascii=False))

        after = page.evaluate(AFTER_JOIN)
        print('после входа:', json.dumps(after, ensure_ascii=False))

        if not setup['required']:
            failures.append('чужая смена не требует входа')
        if setup['activeId'] != 'shift_foreign':
            failures.append('смена работы берётся не из полосы: ' + repr(setup['activeId']))
        if setup['hasAddTruck'] != 'function':
            failures.append('кнопка добавления машины не подключена: ' + repr(setup['hasAddTruck']))
        if not setup['intent']:
            failures.append('намерение погрузки не собирается: состояние линии потеряно')

        if load['title'] != 'Войти в смену?':
            failures.append('погрузка не показала окно «Войти в смену?»: ' + repr(load['title']))
        if 'submitLine' in load['calls'] or load['result'].get('outcome') == 'queued':
            failures.append('погрузка прошла без входа: ' + repr([load['result'], load['calls']]))
        if load['overlay']:
            failures.append('окно не закрылось после «Отмены»')

        if truck['result'].get('ok') is True:
            failures.append('самосвал добавлен на линию без входа: ' + repr(truck['result']))
        if 'addTruck' in truck['calls']:
            failures.append('команда добавления машины ушла без входа: ' + repr(truck['calls']))
        if truck.get('title') != 'Войти в смену?':
            failures.append('добавление машины не показало окно входа: ' + repr(truck.get('title')))

        if joined['joined'] is not True:
            failures.append('«Войти» не вошло в смену: ' + repr(joined['joined']))
        if joined['calls'].count('addMember') != 1:
            failures.append('не ушла ровно одна команда участия: ' + repr(joined['calls']))
        if joined['required']:
            failures.append('после входа окно спрашивало бы снова')
        if joined['row'].get('isMember') is not True:
            failures.append('строка смены не стала своей')

        if after['queued'].get('outcome') != 'queued':
            failures.append('после входа погрузка не пошла: ' + repr(after['queued']))
        if after['overlay']:
            failures.append('после входа снова показали окно входа')

        if errors:
            failures.append('ошибки страницы: ' + repr(errors[:2]))
        browser.close()
    server.shutdown()

    print('снимок:', SHOTS / 'admin-join-line.png')
    print('ИТОГ:', 'OK' if not failures else 'ОШИБКИ')
    for failure in failures:
        print(' -', failure)
    raise SystemExit(1 if failures else 0)


if __name__ == '__main__':
    main()
