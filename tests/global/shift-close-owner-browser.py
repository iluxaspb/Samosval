#!/usr/bin/env python3
"""Жалобы №41–43 (04.12.2026): зависшая смена, сводка карточками, обводка статуса.

№41 — «есть смена, которая не закрывается… с ней ничего не сделать». Мастер был
      хозяином смены, смена висела в «закрывается», а кнопки закрытия были
      серыми: клиент требовал право матрицы close_shift, которого у мастера нет,
      хотя сервер закрытие хозяину разрешает. Проверяем на собранной странице:
      хозяин закрывает и отменяет закрытие, чужой — нет, администратор и
      старший прораб — да.
№42 — сводка жалоб: один список простых карточек по статусам, без разделов.
№43 — у статусов «в работе» и «на анализе» крутится обводка прогресса, а при
      «уменьшить движение» стоит на месте.
№45 — у «обдумывается» такая же обводка: это тоже рабочая стадия.

Chromium 393×852. Сеть подменена, настоящий сервер не нужен.
"""
import http.server
import re
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SHOTS = Path('/tmp/opencode/shots')

SHELL = (ROOT / 'working-test' / 'source' / 'shell.html').read_text(encoding='utf8')
RELEASE_VERSION = re.search(r'name="working-test-version"\s+content="([^"]+)"', SHELL).group(1)

# Права здесь не подменяем: проверяем настоящий гейт закрытия смены.
SETUP = """() => {
  document.body.setAttribute('data-perms-ready', '1');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  return true;
}"""

# Гейт закрытия и само управление сменой на собранной странице. Стор и
# транспорт — заглушки: проверяем решение «можно/нельзя», а не сеть.
GATE = """async () => {
  const saved = {
    state: globalThis.state, uid: currentUid, role: currentUserRole, status: currentUserStatus,
    cfg: permissionsConfig, loaded: permissionsLoaded
  };
  state = {shift: {id: 'shift_a', startedByUid: 'debug_master', state: 'closing'}};
  currentUserStatus = 'active'; permissionsLoaded = true;
  currentUserRole = 'master';
  permissionsConfig = {master: {tabs: ['line'], actions: ['action_arrive']}};
  currentUid = 'debug_master';
  const ownerMaster = canCloseShiftNow('shift_a');
  currentUid = 'someone_else';
  const plainMaster = canCloseShiftNow('shift_a');
  currentUid = 'admin_uid'; currentUserRole = 'admin';
  const admin = canCloseShiftNow('shift_a');
  currentUserRole = 'senior_foreman';
  const senior = canCloseShiftNow('shift_a');
  currentUserRole = 'foreman';
  permissionsConfig = {foreman: {tabs: [], actions: ['close_shift']}};
  currentUid = 'foreman_uid';
  const foreman = canCloseShiftNow('shift_a');

  const rows = [{shiftId: 'shift_a', state: 'closing', startedByUid: 'debug_master', objectName: 'Мастер тест'}];
  const calls = [];
  const store = {
    visibleShifts: () => rows,
    activeShiftId: () => null,
    context: () => ({snapshot: {shift: rows[0], members: [], logs: []}, revisions: {shift: 7}}),
    replaceVisibleShifts: () => {}
  };
  // Ответы транспорта как у сервера: подготовка закрытия выдаёт токен и
  // ревизии, завершение подтверждает закрытие. Рейсов в смене нет, поэтому
  // материал не запрашивается.
  const replies = {
    prepareClose: {ok: true, result: {phase: 'prepared', closeToken: 'token_1', shiftRevision: 8,
                                      archiveId: 'closed_shift_a', archiveRevision: 1}},
    finishClose: {ok: true, result: {phase: 'closed'}}
  };
  const transport = new Proxy({}, {get: (t, name) => (...args) => {
    calls.push(String(name));
    return replies[name] || {ok: true, result: {phase: 'closed'}};
  }});
  const make = (uid, role) => WorkingTestShiftManagement.createShiftManagement({
    transport, store, rights: () => ({close_shift: false}),
    currentUser: () => ({uid, role}),
    now: () => Date.now(), newOperationId: () => 'op_1'
  });
  const owner = make('debug_master', 'master');
  const stranger = make('other_uid', 'master');
  const adminMgmt = make('admin_uid', 'admin');
  const cancelled = await owner.cancelClose({shiftId: 'shift_a', operationId: 'op_cancel'});
  const closed = await owner.closeShift({shiftId: 'shift_a', operationId: 'op_close'});

  Object.assign(globalThis, {state: saved.state});
  currentUid = saved.uid; currentUserRole = saved.role; currentUserStatus = saved.status;
  permissionsConfig = saved.cfg; permissionsLoaded = saved.loaded;
  return {
    version: '%s',
    gate: {ownerMaster, plainMaster, admin, senior, foreman},
    management: {owner: owner.canClose('shift_a'), stranger: stranger.canClose('shift_a'),
                 admin: adminMgmt.canClose('shift_a')},
    cancelOk: cancelled.ok, closeOk: closed.ok, calls
  };
}""" % RELEASE_VERSION

# Сводка: карточки вперемешку, проверяем порядок и отсутствие разделов.
SUMMARY = """() => {
  const make = (number, status) => ({report_id: 'bug_' + String(number).padStart(32, '0'),
    number, status, message: 'Жалоба ' + number, category: 'bug', created_at: Date.now()});
  const reports = [make(1, 'released'), make(2, 'working'), make(3, 'new'),
                   make(4, 'ready'), make(5, 'checked'), make(6, 'analysis')];
  const host = document.createElement('div');
  host.id = 'qa-dashboard';
  host.style.padding = '12px';
  document.body.appendChild(host);
  host.innerHTML = SamosvalBugAdmin.dashboardHtml(reports, {}, {total: 6, archived: 0}, {admin: true});
  const cards = Array.from(host.querySelectorAll('.bug-dash-list .bug-admin-item')).map(card => [
    card.querySelector('.bug-admin-item__num').textContent.trim(),
    card.querySelector('.bug-admin-status').className.replace('bug-admin-status is-', '')
  ]);
  const ring = document.createElement('span');
  ring.className = 'bug-admin-status is-working';
  ring.textContent = 'в работе';
  const analysis = document.createElement('span');
  analysis.className = 'bug-admin-status is-analysis';
  analysis.textContent = 'на анализе';
  const mulling = document.createElement('span');
  mulling.className = 'bug-admin-status is-mulling';
  mulling.textContent = 'обдумывается';
  host.appendChild(ring);
  host.appendChild(analysis);
  host.appendChild(mulling);
  const style = getComputedStyle(ring, '::after');
  const analysisStyle = getComputedStyle(analysis, '::after');
  const mullingStyle = getComputedStyle(mulling, '::after');
  return {
    blocks: host.querySelectorAll('.bug-dash-block').length,
    cards,
    ringAnimation: style.animationName,
    ringGradient: /conic-gradient/.test(style.backgroundImage),
    analysisAnimation: analysisStyle.animationName,
    mullingAnimation: mullingStyle.animationName,
    mullingGradient: /conic-gradient/.test(mullingStyle.backgroundImage)
  };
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
        failed = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.on('requestfailed', lambda r: failed.append(r.url) if r.url.startswith(origin) else None)
        page.route('**/*', lambda route, request: route.continue_() if request.url.startswith(origin)
                   else route.abort())

        page.goto(origin + '/', wait_until='load')
        page.evaluate(SETUP)
        page.wait_for_timeout(500)

        # 1. №41: закрытие смены по правилу сервера.
        gate = page.evaluate(GATE)
        assert gate['version'] == RELEASE_VERSION, gate
        assert gate['gate'] == {'ownerMaster': True, 'plainMaster': False, 'admin': True,
                               'senior': True, 'foreman': True}, gate['gate']
        assert gate['management'] == {'owner': True, 'stranger': False, 'admin': True}, gate['management']
        assert gate['cancelOk'] is True and gate['closeOk'] is True, gate
        # Отмена — одна команда, закрытие — подготовка и завершение.
        assert gate['calls'] == ['cancelClose', 'prepareClose', 'finishClose'], gate['calls']
        print('OK   №41: хозяин-мастер закрывает и отменяет закрытие своей смены, '
              'чужой без права — нет, админ и старший прораб — да')

        # 2. №42 и №43: сводка карточками и обводка статуса.
        summary = page.evaluate(SUMMARY)
        assert summary['blocks'] == 0, 'секции-категории остались: %s' % summary['blocks']
        assert summary['cards'] == [['№4', 'ready'], ['№3', 'new'], ['№5', 'checked'],
                                    ['№2', 'working'], ['№6', 'analysis'], ['№1', 'released']], summary['cards']
        assert summary['ringAnimation'] == 'bug-status-spin', summary['ringAnimation']
        assert summary['ringGradient'] is True, 'обводка не градиент'
        assert summary['analysisAnimation'] == 'bug-status-spin', summary['analysisAnimation']
        assert summary['mullingAnimation'] == 'bug-status-spin', summary['mullingAnimation']
        assert summary['mullingGradient'] is True, 'у «обдумывается» обводка не градиент'
        page.screenshot(path=str(SHOTS / 'bug-summary-cards.png'), full_page=True)
        print('OK   №42: сводка — карточки по статусам без разделов; '
              '№43: у «в работе» и «на анализе» крутится обводка; '
              '№45: у «обдумывается» та же обводка')

        # 3. №43 и №45: «уменьшить движение» останавливает обводку.
        page.emulate_media(reduced_motion='reduce')
        page.wait_for_timeout(200)
        reduced = page.evaluate("""() => {
          const make = (status) => {
            const ring = document.createElement('span');
            ring.className = 'bug-admin-status is-' + status;
            ring.textContent = status;
            document.body.appendChild(ring);
            return getComputedStyle(ring, '::after').animationName;
          };
          return {working: make('working'), mulling: make('mulling')};
        }""")
        assert reduced['working'] == 'none', 'при уменьшенном движении обводка «в работе» всё ещё крутится: ' + reduced['working']
        assert reduced['mulling'] == 'none', 'при уменьшенном движении обводка «обдумывается» всё ещё крутится: ' + reduced['mulling']
        page.emulate_media(reduced_motion='no-preference')
        print('OK   №43/№45: при «уменьшить движение» обводка стоит на месте')

        assert not errors, 'pageerror: %s' % errors
        assert not failed, 'незагруженные файлы страницы: %s' % failed
        print('OK   runtime: ошибок страницы и неудачных запросов нет')
        browser.close()

    print('ИТОГ: OK — зависшая смена, сводка карточками и обводка статуса проверены в браузере 393×852')


if __name__ == '__main__':
    main()
