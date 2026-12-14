#!/usr/bin/env python3
"""Правка и удаление рейса при отказе войти в чужую смену (пункт 3 плана).

Решение владельца 01.12.2026: администратор в чужой смене только смотрит.
Первая же правка открывает окно «Войти в смену?». Если человек нажал
«Отмена», действие НЕ выполняется — и при этом не должно быть ложного успеха:
нельзя показывать «Рейс обновлен» или «Рейс удалён», закрывать окно правки и
терять введённый черновик. Рейс в журнале обязан остаться прежним, команда на
сервер не уходит, локальная очередь команд остаётся пустой.

Проверяется живая цепочка собранной страницы канала (index-working-test.html),
Chromium 393×852, только вымышленные данные:
  core/09-reports.js      — openEditLog / saveLogEdit / deleteLog;
  core/21-nas-runtime.js  — nasReportAction (строка 1027: outcome 'cancelled');
  features/fix-log-delete.js — переопределённый window.deleteLog.

Сценарии:
  1. исходные данные и пустая очередь;
  2. отмена правки: нет ложного успеха, окно и черновик на месте, данных не
     тронули, команды нет;
  3. отмена удаления: нет ложного успеха, рейс на месте, команды нет;
  4. настоящий успех правки после «Войти»: ровно одна команда report.update,
     правильное сообщение, окно закрыто;
  5. настоящий успех удаления: ровно одна команда report.delete, сообщение;
  6. ошибка 409 (окончательный отказ сервера): ошибка показана, успеха нет,
     черновик сохранён, локальная очередь очищена;
  7. ошибка 503 (временная): ошибка показана, успеха нет, команда осталась в
     локальной очереди с причиной, повтор отправляет ТУ ЖЕ команду (без дубля)
     и после успеха очередь очищается.

Сеть, настоящий API, БД, Firebase и секреты не используются: все внешние
запросы блокируются, транспорт сервера заменён счётчиком в памяти, чтение линии
после команды — заглушка (проверяется команда и сообщение, а не ответ чтения).

Запуск (в CI песочница Chromium включена, DISPLAY и /tmp/opencode не нужны):
    python3 tests/global/report-cancel-browser.py
    PLAYWRIGHT_CHROMIUM_SANDBOX=0 python3 tests/global/report-cancel-browser.py   # локально

Проверяется ВСЕГДА собранная страница — index-working-test.html того каталога, где
лежит этот файл. Необязательных режимов нет: любой неизвестный аргумент (в том
числе --source) отвергается с кодом 2, чтобы «проверка исходников» не оказалась
молча проверкой прежней сборки. Исходники проверяются так: копия репозитория во
временном каталоге, в ней python3 tools/build-working-test.py, затем этот же тест
из копии — печатается build id фактически открытой страницы.

Код возврата 0 — все проверки зелёные, 1 — есть провалы (на коде до исправления
пункта 3 проваливаются именно отмена правки и отмена удаления), 2 — неверные аргументы.
"""
import argparse
import http.server
import json
import os
import sys
import tempfile
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
# Снимки — во временный каталог; свой путь задаётся переменной окружения,
# чтобы проверка шла в CI без обязательного /tmp/opencode.
SHOTS = Path(os.environ.get('WORKING_TEST_SHOTS')
             or Path(tempfile.gettempdir()) / 'report-cancel-shots')


def parse_args(argv):
    parser = argparse.ArgumentParser(
        description='Отмена входа в смену при правке и удалении рейса '
                    '(собранная страница index-working-test.html).')
    args, unknown = parser.parse_known_args(argv)
    if unknown:
        parser.error(
            'неизвестный аргумент: ' + ' '.join(unknown) + '\n'
            'Режимов нет: проверяется только собранная страница этого каталога. '
            'Исходники проверяются во временной копии: скопируйте репозиторий, '
            'запустите там python3 tools/build-working-test.py и затем этот тест из копии.')
    return args

SETUP = """() => {
  hasPermission = () => true; hasTabAccess = () => true; permissionsLoaded = true;
  currentUserRole = 'admin'; currentUserStatus = 'active'; currentUid = 'debug_admin';
  document.body.setAttribute('data-perms-ready', '1');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';

  // Чужая смена: человек в ней не участник. Правило входа — настоящее,
  // из сборки (WorkingTestShiftContexts.needsJoin), транспорт — счётчик.
  const store = WorkingTestShiftContexts.createShiftContextStore({
    uid: 'debug_admin', workspaceId: 'main_workspace'
  });
  const foreignShift = {
    shiftId: 'shift_foreign', objectId: 'o1', objectName: 'Чужая смена',
    workDate: '2026-12-13', shiftType: 'day', state: 'active',
    ownerUid: 'master_owner', ownerName: 'Мастер', joinState: 'bypass',
    isMember: false, shiftRevision: 4
  };
  store.replaceVisibleShifts([foreignShift]);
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
  window.__joinCalls = [];
  window.nasV2Shifts = () => ({ store, transport: {
    addMember(input) {
      window.__joinCalls.push({ uid: input && input.uid, shiftId: input && input.shiftId });
      return Promise.resolve({ ok: true, result: {}, operationId: input.operationId });
    },
    removeMember() { return Promise.resolve({ ok: true }); },
    presenceHeartbeat() { return Promise.resolve({ ok: true }); },
    readShiftMemberRights() { return Promise.resolve({ ok: false }); }
  }});

  state.shift = { id: 'shift_foreign', objectId: 'o1', objectName: 'Чужая смена', startDate: '2026-12-13' };
  state.objects = [{ id: 'o1', name: 'Чужая смена' }];
  state.logs = [{
    id: 'log_1', truckId: 't1', truckName: 'Самосвал 1', volume: 10,
    timeStr: '10:00', timestamp: 1765616400000, comment: '',
    shiftId: 'shift_foreign', createdBy: 'debug_admin'
  }];
  state.truckStatus = {};
  state.restoredShifts = [];

  // Транспорт сервера: вместо сети — счётчик и управляемый исход. Живой
  // nasBusinessCommand при этом настоящий: он сам пишет локальную очередь.
  window.__submitCalls = [];
  window.__submitMode = { kind: 'ok' };
  nasRuntimeClient = {
    scope: 'test_scope', uid: 'debug_admin',
    submitReport(operation, options) {
      window.__submitCalls.push({
        operation: JSON.parse(JSON.stringify(operation)),
        scope: options && options.operationScope
      });
      const mode = window.__submitMode;
      if (mode.kind === 'ok') return Promise.resolve({ ok: true, result: {} });
      const error = new Error(mode.message || 'Ошибка сервера');
      error.status = mode.status || 0;
      return Promise.reject(error);
    },
    readLine() { return Promise.resolve({}); }
  };
  // Чтение линии, игры и материалы после команды — не предмет этой проверки:
  // они не должны ходить в сеть. Проверяются команда и сообщение.
  nasRefreshLine = async () => {};
  refreshNasGames = async () => {};
  refreshNasAuxiliary = async () => {};
  queueLineMaterialsSync = () => {};

  renderReport();
  return {
    required: window.shiftJoinRequired('shift_foreign'),
    nas: isNasRuntime(),
    editPermission: hasPermission('edit_logs'),
    saveLogEdit: typeof window.saveLogEdit,
    deleteLog: typeof window.deleteLog,
    nasReportAction: typeof window.nasReportAction
  };
}"""

SNAPSHOT = """() => {
  // Локальная очередь команд лежит в localStorage под служебным префиксом
  // страницы (оболочка стенда), поэтому значение читается по реальному ключу,
  // который вернул Object.keys, а не через getItem с префиксом.
  const readQueue = () => Object.keys(localStorage)
    .filter(key => key.indexOf('nas_commands') >= 0)
    .map(key => {
      const raw = localStorage[key] != null ? localStorage[key] : localStorage.getItem(key);
      try { return JSON.parse(raw) || []; } catch (_) { return []; }
    });
  const toast = document.getElementById('toast');
  return {
    toast: toast ? toast.textContent : '',
    toastError: toast ? toast.className.indexOf('error') >= 0 : false,
    editOpen: document.getElementById('editLogModal').classList.contains('open'),
    draft: {
      volume: document.getElementById('editLogVolume').value,
      time: document.getElementById('editLogTime').value,
      comment: document.getElementById('editLogComment').value
    },
    editingLogId: (typeof editingLogId === 'string' ? editingLogId : null),
    logs: JSON.parse(JSON.stringify(state.logs)),
    submits: window.__submitCalls.map(call => call.operation),
    joins: window.__joinCalls.length,
    member: !!((nasV2Shifts().store.visibleShifts()[0] || {}).isMember),
    queue: readQueue().reduce((sum, rows) => sum.concat(rows), []),
    joinOpen: !!document.querySelector('.pcm-overlay')
  };
}"""


def clear_toast(page):
    page.evaluate("""() => {
      const t = document.getElementById('toast');
      if (t) { t.className = 'toast'; t.innerHTML = ''; }
    }""")


def click_modal(page, selector):
    # Закрывается именно это окно: следом может сразу открыться следующее
    # (подтверждение удаления → вопрос о входе в смену).
    page.evaluate("""(sel) => {
      const button = document.querySelector(sel);
      window.__closingOverlay = button.closest('.pcm-overlay');
      button.click();
    }""", selector)
    page.wait_for_function(
        "() => !window.__closingOverlay || !document.body.contains(window.__closingOverlay)",
        timeout=5000)
    page.evaluate("() => { window.__closingOverlay = null; }")


def wait_modal(page, title=None):
    page.wait_for_selector('.pcm-overlay', state='attached', timeout=5000)
    if title:
        page.wait_for_function(
            "(expected) => { const t = document.querySelector('.pcm-title'); return !!t && t.textContent === expected; }",
            arg=title, timeout=5000)


def open_edit(page, volume, time_str, comment):
    page.evaluate("() => document.querySelector('#logsContainer .btn-edit').click()")
    page.evaluate(
        "([v, t, c]) => { document.getElementById('editLogVolume').value = v;"
        " document.getElementById('editLogTime').value = t;"
        " document.getElementById('editLogComment').value = c; }",
        [volume, time_str, comment])


def start_save(page):
    page.evaluate("() => { window.__reportPending = window.saveLogEdit(); }")


def start_delete(page):
    page.evaluate("() => { window.__reportPending = window.deleteLog('log_1'); }")


def wait_pending(page):
    page.evaluate("() => window.__reportPending")


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def log_message(self, *a):
        pass


def main():
    parse_args(sys.argv[1:])
    SHOTS.mkdir(parents=True, exist_ok=True)
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    failures = []
    with sync_playwright() as play:
        browser = play.chromium.launch(
            headless=True,
            chromium_sandbox=os.environ.get('PLAYWRIGHT_CHROMIUM_SANDBOX', '1') != '0')
        context = browser.new_context(viewport={'width': 393, 'height': 852},
                                      device_scale_factor=3, service_workers='block')
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e).split('\n')[0]))
        # Ни одного внешнего запроса: только локальная собранная страница.
        page.route('**/*', lambda route: route.continue_()
                   if '127.0.0.1' in route.request.url else route.abort())
        page.goto(f'http://127.0.0.1:{server.server_port}/index-working-test.html',
                  wait_until='domcontentloaded')
        page.wait_for_timeout(1500)
        # Какой именно код исполняется: сборка берётся из meta самой страницы,
        # чтобы прогон нельзя было принять за проверку другого артефакта.
        built = page.evaluate("""() => {
          const meta = document.querySelector('meta[name="working-test-build"]');
          return {build: meta ? meta.content : null, page: location.pathname};
        }""")
        print('каталог проверки:', ROOT)
        print('исполняемая сборка:', json.dumps(built, ensure_ascii=False))
        if not built['build']:
            failures.append('на странице нет meta working-test-build: сборка не опознана')
        setup = page.evaluate(SETUP)
        print('подготовка:', json.dumps(setup, ensure_ascii=False))
        if not setup['required']:
            failures.append('чужая смена не требует входа: правило смены не работает')
        if not setup['nas'] or not setup['editPermission']:
            failures.append('не подготовлены NAS-режим и право edit_logs')
        for name in ('saveLogEdit', 'deleteLog', 'nasReportAction'):
            if setup[name] != 'function':
                failures.append('нет обработчика ' + name + ': ' + repr(setup[name]))

        # 1. Исходные данные.
        clear_toast(page)
        start = page.evaluate(SNAPSHOT)
        print('исходно:', json.dumps(start, ensure_ascii=False))
        if len(start['logs']) != 1 or start['logs'][0]['volume'] != 10:
            failures.append('исходный журнал не тот: ' + repr(start['logs']))
        if start['submits'] or start['queue']:
            failures.append('до действий уже есть команды или очередь: ' +
                            repr([len(start['submits']), start['queue']]))
        if start['member']:
            failures.append('чужая смена сразу считается своей')

        # 2. Отмена правки.
        clear_toast(page)
        open_edit(page, '12', '11:30', 'черновик')
        start_save(page)
        wait_modal(page, 'Войти в смену?')
        join_labels = page.evaluate("""() => ({
          confirm: document.querySelector('.pcm-btn-confirm').textContent,
          cancel: document.querySelector('.pcm-btn-cancel').textContent
        })""")
        if join_labels != {'confirm': 'Войти', 'cancel': 'Отмена'}:
            failures.append('кнопки окна входа не «Войти»/«Отмена»: ' + repr(join_labels))
        click_modal(page, '.pcm-btn-cancel')
        wait_pending(page)
        page.wait_for_timeout(300)
        cancel_edit = page.evaluate(SNAPSHOT)
        print('отмена правки:', json.dumps(cancel_edit, ensure_ascii=False))
        page.screenshot(path=str(SHOTS / 'report-cancel-edit.png'),
                        clip={'x': 0, 'y': 0, 'width': 393, 'height': 620})

        if 'обновлен' in cancel_edit['toast'] or 'обновлён' in cancel_edit['toast']:
            failures.append('ложный успех правки при отмене: ' + repr(cancel_edit['toast']))
        if cancel_edit['toastError']:
            failures.append('отмена входа показана как ошибка: ' + repr(cancel_edit['toast']))
        if not cancel_edit['editOpen']:
            failures.append('окно правки закрылось, хотя вход в смену отменён')
        if cancel_edit['editingLogId'] != 'log_1':
            failures.append('правка потеряла выбранный рейс после отмены: ' +
                            repr(cancel_edit['editingLogId']))
        if cancel_edit['draft'] != {'volume': '12', 'time': '11:30', 'comment': 'черновик'}:
            failures.append('черновик правки потерян при отмене: ' + repr(cancel_edit['draft']))
        if cancel_edit['logs'][0]['volume'] != 10 or cancel_edit['logs'][0]['timeStr'] != '10:00':
            failures.append('данные рейса изменились без входа в смену: ' + repr(cancel_edit['logs']))
        if cancel_edit['submits']:
            failures.append('при отмене правки ушла команда на сервер: ' + repr(cancel_edit['submits']))
        if cancel_edit['queue']:
            failures.append('при отмене правки в локальной очереди появилась команда: ' +
                            repr(cancel_edit['queue']))
        if cancel_edit['joins']:
            failures.append('«Отмена» всё равно отправила вход в смену: ' + repr(cancel_edit['joins']))
        if cancel_edit['member']:
            failures.append('после отмены смена стала своей')

        # 3. Отмена удаления.
        clear_toast(page)
        start_delete(page)
        wait_modal(page, 'Подтверждение')
        click_modal(page, '.pcm-btn-confirm')
        wait_modal(page, 'Войти в смену?')
        click_modal(page, '.pcm-btn-cancel')
        wait_pending(page)
        page.wait_for_timeout(300)
        cancel_delete = page.evaluate(SNAPSHOT)
        print('отмена удаления:', json.dumps(cancel_delete, ensure_ascii=False))
        page.screenshot(path=str(SHOTS / 'report-cancel-delete.png'),
                        clip={'x': 0, 'y': 0, 'width': 393, 'height': 620})

        if 'удалён' in cancel_delete['toast'] or 'удален' in cancel_delete['toast']:
            failures.append('ложный успех удаления при отмене: ' + repr(cancel_delete['toast']))
        if cancel_delete['toastError']:
            failures.append('отмена входа при удалении показана как ошибка: ' +
                            repr(cancel_delete['toast']))
        if not any(log['id'] == 'log_1' for log in cancel_delete['logs']):
            failures.append('рейс исчез из журнала без входа в смену')
        if len(cancel_delete['submits']) != len(cancel_edit['submits']):
            failures.append('при отмене удаления ушла команда на сервер: ' +
                            repr(cancel_delete['submits']))
        if cancel_delete['queue']:
            failures.append('при отмене удаления в локальной очереди появилась команда: ' +
                            repr(cancel_delete['queue']))
        if cancel_delete['joins']:
            failures.append('«Отмена» удаления всё равно вошла в смену')

        # 4. Настоящая правка после «Войти». Окно открывается заново: после
        # отмены человек вправе попробовать ещё раз, и проверка не должна
        # зависеть от того, осталось ли окно открытым (это и есть дефект).
        clear_toast(page)
        open_edit(page, '15', '12:00', 'готово')
        start_save(page)
        wait_modal(page, 'Войти в смену?')
        click_modal(page, '.pcm-btn-confirm')
        wait_pending(page)
        page.wait_for_timeout(400)
        ok_edit = page.evaluate(SNAPSHOT)
        print('успешная правка:', json.dumps(ok_edit, ensure_ascii=False))
        page.screenshot(path=str(SHOTS / 'report-cancel-edit-ok.png'),
                        clip={'x': 0, 'y': 0, 'width': 393, 'height': 620})

        new_commands = ok_edit['submits'][len(cancel_edit['submits']):]
        if ok_edit['joins'] != 1:
            failures.append('вход в смену ушёл не один раз: ' + repr(ok_edit['joins']))
        if not ok_edit['member']:
            failures.append('после «Войти» смена не стала своей')
        if len(new_commands) != 1:
            failures.append('после входа ушло не ровно одно изменение рейса: ' + repr(new_commands))
        else:
            command = new_commands[0]
            if command.get('type') != 'report.update' or command.get('logId') != 'log_1':
                failures.append('команда правки не та: ' + repr(command))
            elif (command.get('data') or {}).get('volume') != 15 \
                    or (command.get('data') or {}).get('timeStr') != '12:00' \
                    or (command.get('data') or {}).get('comment') != 'готово':
                failures.append('в команду ушёл не тот черновик: ' + repr(command.get('data')))
        if ok_edit['toast'] != '✅ Рейс обновлен':
            failures.append('сообщение об успешной правке не то: ' + repr(ok_edit['toast']))
        if ok_edit['toastError']:
            failures.append('успешная правка показана как ошибка')
        if ok_edit['editOpen'] or ok_edit['editingLogId']:
            failures.append('после успешной правки окно не закрылось')
        if ok_edit['queue']:
            failures.append('после успешной правки команда осталась в очереди: ' + repr(ok_edit['queue']))
        if len(ok_edit['logs']) != 1:
            failures.append('правка создала вторую запись рейса: ' + repr(ok_edit['logs']))

        # 5. Настоящее удаление (уже участник смены).
        clear_toast(page)
        start_delete(page)
        wait_modal(page, 'Подтверждение')
        confirm_text = page.evaluate("""() => ({
          title: document.querySelector('.pcm-title').textContent,
          message: document.querySelector('.pcm-message').textContent
        })""")
        # Точный текст вопроса проверяет tests/global/report-delete-confirm-browser.py
        # (пункт 25): он называет машину, время и объём. Здесь важен сам факт
        # вопроса перед удалением и отмена, поэтому проверяется начало текста:
        # так смежная проверка не краснеет от смены формулировки и не остаётся
        # зашитой под старую сборку.
        if not confirm_text['message'].startswith('Удалить рейс'):
            failures.append('вопрос удаления не тот: ' + repr(confirm_text))
        click_modal(page, '.pcm-btn-confirm')
        wait_pending(page)
        page.wait_for_timeout(400)
        ok_delete = page.evaluate(SNAPSHOT)
        print('успешное удаление:', json.dumps(ok_delete, ensure_ascii=False))

        delete_commands = ok_delete['submits'][len(ok_edit['submits']):]
        if len(delete_commands) != 1 or delete_commands[0].get('type') != 'report.delete' \
                or delete_commands[0].get('logId') != 'log_1':
            failures.append('удаление ушло не одной командой report.delete: ' +
                            repr(delete_commands))
        if ok_delete['toast'] != '🗑 Рейс удалён: Самосвал 1 (+10 м³)':
            failures.append('сообщение об успешном удалении не то: ' + repr(ok_delete['toast']))
        if ok_delete['toastError']:
            failures.append('успешное удаление показано как ошибка')
        if ok_delete['queue']:
            failures.append('после удаления команда осталась в очереди: ' + repr(ok_delete['queue']))

        # 6. Окончательный отказ сервера (409): ошибка, черновик цел, очередь чиста.
        clear_toast(page)
        page.evaluate("() => { window.__submitMode = { kind: 'error', status: 409,"
                      " message: 'Рейс уже изменён' }; }")
        open_edit(page, '18', '13:00', 'ещё')
        start_save(page)
        wait_pending(page)
        page.wait_for_timeout(300)
        error_409 = page.evaluate(SNAPSHOT)
        print('ошибка 409:', json.dumps(error_409, ensure_ascii=False))

        if 'Рейс уже изменён' not in error_409['toast'] or not error_409['toastError']:
            failures.append('отказ 409 не показан ошибкой: ' + repr(error_409['toast']))
        if 'обновлен' in error_409['toast']:
            failures.append('отказ 409 показан как успех правки')
        if not error_409['editOpen'] or error_409['editingLogId'] != 'log_1':
            failures.append('после отказа 409 окно правки закрылось, черновик потерян')
        if error_409['draft'] != {'volume': '18', 'time': '13:00', 'comment': 'ещё'}:
            failures.append('после отказа 409 черновик не сохранён: ' + repr(error_409['draft']))
        if error_409['logs'][0]['volume'] != 10:
            failures.append('после отказа 409 данные рейса изменились')
        if error_409['queue']:
            failures.append('окончательный отказ 409 оставил команду в очереди: ' +
                            repr(error_409['queue']))

        # 7. Временная ошибка 503: команда ждёт в локальной очереди, повтор без дубля.
        clear_toast(page)
        page.evaluate("() => { window.__submitMode = { kind: 'error', status: 503,"
                      " message: 'Сервер недоступен' }; }")
        start_save(page)
        wait_pending(page)
        page.wait_for_timeout(300)
        error_503 = page.evaluate(SNAPSHOT)
        print('ошибка 503:', json.dumps(error_503, ensure_ascii=False))

        if 'Сервер недоступен' not in error_503['toast'] or not error_503['toastError']:
            failures.append('временная ошибка 503 не показана ошибкой: ' + repr(error_503['toast']))
        if 'обновлен' in error_503['toast']:
            failures.append('временная ошибка 503 показана как успех правки')
        if not error_503['editOpen'] or error_503['editingLogId'] != 'log_1':
            failures.append('после ошибки 503 окно правки закрылось, черновик потерян')
        if len(error_503['queue']) != 1:
            failures.append('временная ошибка 503 не сохранила команду в локальной очереди: ' +
                            repr(error_503['queue']))
        else:
            entry = error_503['queue'][0]
            if entry.get('slot') != 'report:log_1':
                failures.append('в очереди не тот адрес команды: ' + repr(entry.get('slot')))
            if (entry.get('lastError') or {}).get('status') != 503:
                failures.append('в очереди не записана причина 503: ' + repr(entry.get('lastError')))
            if entry.get('failed'):
                failures.append('временная ошибка 503 помечена окончательной')
        pending_operation_id = (error_503['queue'][0]['operation']['id']
                                if error_503['queue'] else None)

        clear_toast(page)
        page.evaluate("() => { window.__submitMode = { kind: 'ok' }; }")
        start_save(page)
        wait_pending(page)
        page.wait_for_timeout(400)
        retry = page.evaluate(SNAPSHOT)
        print('повтор из очереди:', json.dumps(retry, ensure_ascii=False))

        retry_commands = retry['submits'][len(error_503['submits']):]
        if len(retry_commands) != 1:
            failures.append('повтор отправил не одну команду: ' + repr(retry_commands))
        elif pending_operation_id and retry_commands[0].get('id') != pending_operation_id:
            failures.append('повтор создал новую команду вместо той же из очереди: ' +
                            repr([pending_operation_id, retry_commands[0].get('id')]))
        if retry['toast'] != '✅ Рейс обновлен':
            failures.append('после повтора нет сообщения об успехе: ' + repr(retry['toast']))
        if retry['queue']:
            failures.append('после успешного повтора команда осталась в очереди: ' +
                            repr(retry['queue']))
        if retry['editOpen'] or retry['editingLogId']:
            failures.append('после успешного повтора окно правки не закрылось')

        if errors:
            failures.append('ошибки страницы: ' + repr(errors[:3]))
        browser.close()
    server.shutdown()

    print('снимки:', SHOTS / 'report-cancel-edit.png',
          SHOTS / 'report-cancel-delete.png',
          SHOTS / 'report-cancel-edit-ok.png')
    print('ИТОГ:', 'OK' if not failures else 'ОШИБКИ')
    for failure in failures:
        print(' -', failure)
    raise SystemExit(1 if failures else 0)


if __name__ == '__main__':
    main()
