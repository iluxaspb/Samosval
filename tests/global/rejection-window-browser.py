#!/usr/bin/env python3
"""Отказ «уже сделал другой оператор»: одно окно вместо трёх.

Замечание владельца 01.12.2026: двое нажали «Приехал», у второго вышло окно
«Прибытие уже изменено другим оператором». После «Окей» сверху ещё висела
бегущая строка «не подтверждено действий: 1 · нажмите индикатор для
подробностей» — и не пропадала, пока не зайдёшь в «Онлайн» → «Диагностика» и
не пролистаешь вниз. Там выходило второе окно «Неподтверждённые изменения» с
зелёной надписью «все изменения подтверждены сервером». Три экрана на одну
ошибку.

Проверяем на собранной странице канала (не на копии кода), Chromium 393×852:
  1) в окне отказа есть «Понятно» и «Подробнее»;
  2) «Подробнее» раскрывается в этом же окне (самосвал, действие, кто сделал);
  3) любая кнопка = «прочитал»: строка в шапке гаснет сразу, ошибка не
     возвращается после перезагрузки;
  4) второго окна после диагностики нет;
  5) окно одно, без нажатия мимо и без таймера.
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
  return { ready: true };
}"""

# ---------- 1. отказ: журнал, окно, подробности, прочтение ----------

CONFLICT = """async () => {
  const out = {};
  // Страница после загрузки может сама сбросить вход, поэтому состояние
  // ставим прямо перед проверкой, а не один раз в SETUP.
  currentUid = 'debug_admin'; currentUserRole = 'admin'; currentUserStatus = 'active';
  permissionsLoaded = true; initialized = true;
  ['profile', 'permissions', 'trucks', 'status', 'shift'].forEach(k => {
    syncState.everConnected[k] = true; syncState.fromCache[k] = false;
  });
  const op = {
    id: 'op_conflict_1', shiftId: 'shift_a', truckId: 'truck_1',
    truckName: '123 · Вольво', type: 'arrive',
    status: 'rejected', result: 'arrival-changed',
    createdAt: Date.now() - 60000, resolvedAt: Date.now() - 50000
  };
  state.truckStatus = state.truckStatus || {};
  state.truckStatus.truck_1 = {
    arriveStatus: true, arriveTimestamp: Date.now() - 40000, arriveBy: 'Иван П.',
    cycleRevision: 2
  };
  offlineJournalWrite([op]);
  updateSyncUI();

  const statusText = document.getElementById('hdrStatusText');
  const statusRow = document.getElementById('hdrStatusRow');
  out.headerBefore = statusText ? statusText.textContent : '';
  out.marqueeBefore = !!(statusRow && statusRow.classList.contains('is-marquee'));

  offlineRejectionPanel(op, 'arrival-changed');
  await new Promise(resolve => setTimeout(resolve, 60));

  const panel = document.getElementById('errorPanel');
  out.panels = document.querySelectorAll('#errorPanel').length;
  out.open = !!(panel && panel.classList.contains('open'));
  out.text = panel ? panel.querySelector('.error-panel-text').textContent : '';
  const more = panel ? panel.querySelector('.error-panel-more') : null;
  const details = panel ? panel.querySelector('.error-panel-details') : null;
  out.moreLabel = more ? more.textContent : '';
  out.moreVisible = !!(more && !more.hidden);
  out.detailsHiddenBefore = !!(details && details.hidden);

  // «Подробнее» — раскрывается здесь же, окно не закрывается, ошибка уже снята.
  more.click();
  await new Promise(resolve => setTimeout(resolve, 60));
  out.detailsHiddenAfter = !!(details && details.hidden);
  out.detailsText = details ? details.textContent : '';
  out.openAfterMore = !!(panel && panel.classList.contains('open'));
  out.headerAfterMore = statusText ? statusText.textContent : '';
  out.marqueeAfterMore = !!(statusRow && statusRow.classList.contains('is-marquee'));

  // «Прочитал» = отказа больше нет в журнале: просмотренные отказы чистит
  // компакция offlineJournalWrite, чтобы они не всплывали после перезагрузки.
  out.leftInJournal = offlineJournalRead().filter(x => x.id === 'op_conflict_1').length;
  out.unreviewedLeft = offlineUnreviewedFailures().length;

  // Клик мимо окна и по самому окну ничего не закрывает.
  panel.click();
  document.body.click();
  await new Promise(resolve => setTimeout(resolve, 40));
  out.openAfterStrayClicks = !!(panel && panel.classList.contains('open'));

  return out;
}"""

CLOSE = """async () => {
  const out = {};
  const panel = document.getElementById('errorPanel');
  panel.querySelector('.error-panel-close').click();
  await new Promise(resolve => setTimeout(resolve, 60));
  out.open = !!(panel && panel.classList.contains('open'));
  const statusText = document.getElementById('hdrStatusText');
  out.headerAfterClose = statusText ? statusText.textContent : '';
  out.marqueeAfterClose = !!(document.getElementById('hdrStatusRow') || {}).classList
    && document.getElementById('hdrStatusRow').classList.contains('is-marquee');
  // Ошибка не возвращается после перезагрузки: запись помечена просмотренной.
  out.journal = offlineJournalRead().map(x => ({ id: x.id, status: x.status, reviewed: !!x.reviewed }));
  return out;
}"""

# ---------- 2. второй отказ подряд снимается тем же окном ----------

DOUBLE = """async () => {
  const out = {};
  // Страница после загрузки может сама сбросить вход, поэтому состояние
  // ставим прямо перед проверкой, а не один раз в SETUP.
  currentUid = 'debug_admin'; currentUserRole = 'admin'; currentUserStatus = 'active';
  permissionsLoaded = true; initialized = true;
  ['profile', 'permissions', 'trucks', 'status', 'shift'].forEach(k => {
    syncState.everConnected[k] = true; syncState.fromCache[k] = false;
  });
  const make = (id, truck) => ({
    id, shiftId: 'shift_a', truckId: truck, truckName: truck + ' · Вольво',
    type: 'load', status: 'rejected', result: 'arrival-changed',
    createdAt: Date.now(), resolvedAt: Date.now()
  });
  offlineJournalWrite([make('op_a', 'truck_1'), make('op_b', 'truck_2')]);
  updateSyncUI();
  out.headerBefore = document.getElementById('hdrStatusText').textContent;
  offlineRejectionPanel(make('op_a', 'truck_1'), 'arrival-changed');
  offlineRejectionPanel(make('op_b', 'truck_2'), 'arrival-changed');
  await new Promise(resolve => setTimeout(resolve, 60));
  out.panels = document.querySelectorAll('#errorPanel').length;
  document.querySelector('#errorPanel .error-panel-close').click();
  await new Promise(resolve => setTimeout(resolve, 60));
  out.headerAfter = document.getElementById('hdrStatusText').textContent;
  out.journal = offlineJournalRead().map(x => ({ id: x.id, reviewed: !!x.reviewed }));
  return out;
}"""

# ---------- 3. диагностика не открывает второе окно ----------

DIAGNOSTICS = """async () => {
  const out = {};
  // Страница после загрузки может сама сбросить вход, поэтому состояние
  // ставим прямо перед проверкой, а не один раз в SETUP.
  currentUid = 'debug_admin'; currentUserRole = 'admin'; currentUserStatus = 'active';
  permissionsLoaded = true; initialized = true;
  ['profile', 'permissions', 'trucks', 'status', 'shift'].forEach(k => {
    syncState.everConnected[k] = true; syncState.fromCache[k] = false;
  });
  const op = {
    id: 'op_diag', shiftId: 'shift_a', truckId: 'truck_1', truckName: '123 · Вольво',
    type: 'arrive', status: 'rejected', result: 'arrival-changed',
    createdAt: Date.now(), resolvedAt: Date.now()
  };
  offlineJournalWrite([op]);
  updateSyncUI();
  showSyncDiagnostics();
  await new Promise(resolve => setTimeout(resolve, 120));
  out.unsyncedPanel = !!document.getElementById('wt-unsynced-panel');
  out.diagnostics = !!document.querySelector('.wt-diag-overlay');
  const saved = offlineJournalRead().find(x => x.id === 'op_diag');
  out.reviewedByDiagnostics = !!(saved && saved.reviewed);
  const close = document.querySelector('.wt-diag-x') || document.querySelector('.wt-diag-close');
  if (close) close.click();
  await new Promise(resolve => setTimeout(resolve, 300));
  out.diagnosticsClosed = !document.getElementById('wtDiagOverlay');
  localStorage.removeItem(offlineJournalKey());
  updateSyncUI();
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

        conflict = page.evaluate(CONFLICT)
        print('отказ:', conflict)
        page.screenshot(path=str(SHOTS / 'rejection-details.png'))
        closed = page.evaluate(CLOSE)
        print('закрытие:', closed)
        page.screenshot(path=str(SHOTS / 'rejection-header-after.png'),
                        clip={'x': 0, 'y': 0, 'width': 393, 'height': 200})
        double = page.evaluate(DOUBLE)
        print('два отказа:', double)
        diagnostics = page.evaluate(DIAGNOSTICS)
        print('диагностика:', diagnostics)

        if conflict['panels'] != 1:
            failures.append('окон отказа не одно: ' + repr(conflict['panels']))
        if not conflict['open']:
            failures.append('окно отказа не открылось')
        if 'Прибытие уже изменено другим оператором' not in conflict['text']:
            failures.append('в окне нет понятного текста отказа: ' + repr(conflict['text']))
        if conflict['headerBefore'] != 'Не подтверждено действий: 1':
            failures.append('строка в шапке не короткая: ' + repr(conflict['headerBefore']))
        if conflict['marqueeBefore']:
            failures.append('короткая строка всё ещё едет бегущей строкой')
        if conflict['moreLabel'] != 'Подробнее' or not conflict['moreVisible']:
            failures.append('нет кнопки «Подробнее»: ' + repr([conflict['moreLabel'], conflict['moreVisible']]))
        if not conflict['detailsHiddenBefore']:
            failures.append('подробности показаны сразу, а должны раскрываться кнопкой')
        if conflict['detailsHiddenAfter']:
            failures.append('«Подробнее» не раскрыло подробности')
        if 'Самосвал: 123 · Вольво' not in conflict['detailsText']:
            failures.append('в подробностях нет самосвала: ' + repr(conflict['detailsText']))
        if 'Сделал: Иван П.' not in conflict['detailsText']:
            failures.append('в подробностях нет того, кто уже сделал')
        if 'рейс не добавлен' not in conflict['detailsText']:
            failures.append('в подробностях не сказано, что стало с рейсом')
        if not conflict['openAfterMore']:
            failures.append('«Подробнее» закрыло окно, а должно раскрывать внутри')
        if conflict['headerAfterMore'] != '':
            failures.append('после прочтения строка в шапке осталась: ' + repr(conflict['headerAfterMore']))
        if conflict['marqueeAfterMore']:
            failures.append('после прочтения бегущая строка осталась')
        if conflict['leftInJournal'] != 0 or conflict['unreviewedLeft'] != 0:
            failures.append('отказ остался непросмотренным: ' + repr([conflict['leftInJournal'], conflict['unreviewedLeft']]))
        if not conflict['openAfterStrayClicks']:
            failures.append('окно закрылось от клика мимо или по самому окну')

        if closed['open']:
            failures.append('«Понятно» не закрыло окно')
        if closed['headerAfterClose'] != '' or closed['marqueeAfterClose']:
            failures.append('после закрытия в шапке осталась строка: ' + repr(closed['headerAfterClose']))
        if closed['journal'] != []:
            failures.append('после прочтения отказ остался в журнале: ' + repr(closed['journal']))

        if double['panels'] != 1:
            failures.append('два отказа подряд создали два окна: ' + repr(double['panels']))
        if double['headerAfter'] != '':
            failures.append('после двух отказов строка в шапке осталась: ' + repr(double['headerAfter']))
        if double['journal'] != []:
            failures.append('второй отказ остался непросмотренным: ' + repr(double['journal']))

        if diagnostics['unsyncedPanel']:
            failures.append('диагностика открыла второе окно «Неподтверждённые изменения»')
        if not diagnostics['diagnostics']:
            failures.append('окно диагностики не открылось')
        if not diagnostics['diagnosticsClosed']:
            failures.append('окно диагностики не закрылось')

        if errors:
            failures.append('ошибки страницы: ' + repr(errors[:2]))
        browser.close()
    server.shutdown()

    print('снимки:', SHOTS / 'rejection-details.png', SHOTS / 'rejection-header-after.png')
    print('ИТОГ:', 'OK' if not failures else 'ОШИБКИ')
    for failure in failures:
        print(' -', failure)
    raise SystemExit(1 if failures else 0)


if __name__ == '__main__':
    main()
