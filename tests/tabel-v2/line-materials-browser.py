#!/usr/bin/env python3
"""Ручной ввод материала с Линии в Табеле: окно выбора и подсветка.

Chromium 393×852, собранная страница канала working-test. Смена и материал
готовятся через page.evaluate: в ячейке материала стоит origin:'line', как
после живого синка Линии. Проверяем окно «Цифра приходит с Линии», ручной
ввод с подсветкой tn-manual, что повторный синк цифру не меняет, и возврат
к цифре Линии.
"""
import datetime
import http.server
import threading
from pathlib import Path
from zoneinfo import ZoneInfo

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
TODAY = datetime.datetime.now(ZoneInfo("Europe/Moscow")).date().isoformat()

SETUP = """({today}) => {
  hasPermission = () => true;
  hasTabAccess = () => true;
  permissionsLoaded = true;
  currentUserRole = 'admin';
  currentUserStatus = 'active';
  // Канал working-test в обычной жизни работает только через Ubuntu. Для
  // локального прогона без сервера принудительно включаем локальный режим
  // (Firebase-ветка), иначе Табель не монтируется: «Сеанс Ubuntu не загружен».
  isNasRuntime = () => false;
  currentUid = 'qa';
  document.body.setAttribute('data-perms-ready','1');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  state.objects = [{id:'obj-line', name:'Объект Линии', startDate:today}];
  state.shift = {
    id: 'shift-line', objectId: 'obj-line', objectName: 'Объект Линии',
    startDate: today, workShift: 'day', isActive: true,
  };
  state.trucks = [{id:'t1', brand:'Мерседес', number:'к670хм199', defaultVol:12, isGAI:false}];
  state.truckStatus = {};
  state.logs = [];
  return true;
}"""

SYNC = """async ({today, volume}) => {
  const instance = globalThis.__tabelV2Instance;
  if (!instance) return {ok:false, error:'Табель не открыт'};
  return instance.syncLineMaterials({
    objectId: 'obj-line',
    date: today,
    kind: 'day',
    trips: [{volume, destination:{mode:'local'}, material:'Песок'}],
    labels: {material:'Песок', direction:'Объект Линии', local:'По месту'},
    sourceId: 'shift-line',
  });
}"""

FIND_CELL = """() => {
  const cells = [...document.querySelectorAll('.tn-grid [data-cell]')];
  const label = cells.find(td => td.textContent.trim().startsWith('Песок · м³ · По месту'));
  if (!label) return {error:'строка материала не найдена', labels:cells.slice(0,40).map(td=>td.textContent.trim())};
  const tr = label.closest('tr');
  const valueCell = [...tr.querySelectorAll('[data-cell]')]
    .find(td => td !== label && /^\\s*\\d+\\s*$/.test(td.textContent));
  if (!valueCell) return {error:'ячейка объёма не найдена'};
  return {key: valueCell.dataset.cell, text: valueCell.textContent.trim(),
          manual: valueCell.classList.contains('tn-manual')};
}"""

READ_CELL = """(key) => {
  const td = document.querySelector('.tn-grid td[data-cell="' + key + '"]');
  if (!td) return null;
  return {text: td.textContent.trim(), manual: td.classList.contains('tn-manual'),
          title: td.getAttribute('title') || ''};
}"""

ROW_MARK = """() => {
  const cells = [...document.querySelectorAll('.tn-grid [data-cell]')];
  const label = cells.find(td => td.textContent.trim().startsWith('Песок · м³ · По месту'));
  return label ? label.textContent : '';
}"""


def edit_cell(page, key, value):
    """Мобильный ввод: тап по ячейке, повторный тап — цифровая клавиатура."""
    cell = page.locator(f'.tn-grid td[data-cell="{key}"]')
    cell.click()
    cell.click()
    keypad = page.locator("dialog.tn-hours-dialog[open]")
    keypad.wait_for(timeout=10000)
    for digit in str(value):
        keypad.locator(f'[data-digit="{digit}"]').click()
    keypad.locator("button[type=submit]").click()


def open_table(page):
    page.locator('.tn-app [data-view="table"]').click()
    page.locator('.tn-grid').wait_for()


def refresh_table(page):
    page.locator('.tn-app [data-view="shift"]').click()
    open_table(page)


def main():
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    failures = []
    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(headless=True, chromium_sandbox=False)
            try:
                context = browser.new_context(
                    viewport={"width": 393, "height": 852},
                    device_scale_factor=3,
                    service_workers="block",
                )
                page = context.new_page()
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.goto(
                    f"http://127.0.0.1:{server.server_port}/index-working-test.html",
                    wait_until="domcontentloaded",
                )
                page.wait_for_timeout(1500)
                page.evaluate(SETUP, {"today": TODAY})
                page.evaluate("openTabelV2()")
                page.locator(".tn-app").wait_for(timeout=15000)
                page.wait_for_timeout(500)

                result = page.evaluate(SYNC, {"today": TODAY, "volume": 23})
                if not result.get("ok") or result.get("written") != 1:
                    failures.append("синк линии не записал материал: " + repr(result))

                open_table(page)
                page.wait_for_function(
                    """() => [...document.querySelectorAll('.tn-grid [data-cell]')]
                      .some(td => td.textContent.trim().startsWith('Песок · м³ · По месту'))""",
                    timeout=15000,
                )
                found = page.evaluate(FIND_CELL)
                if found.get("error"):
                    failures.append(found["error"] + ": " + repr(found.get("labels")))
                    raise SystemExit(report(failures, errors))
                key = found["key"]
                if found["text"] != "23":
                    failures.append("строка материала: ожидали 23, получили " + repr(found["text"]))
                if found["manual"]:
                    failures.append("ячейка линии сразу помечена ручной")

                # Ручная правка материала линии: окно выбора, «Оставить мой ввод».
                edit_cell(page, key, 77)
                dialog = page.locator('dialog.tn[open]:has-text("Цифра приходит с Линии")')
                dialog.wait_for(timeout=10000)
                if "Песок" not in dialog.inner_text():
                    failures.append("в окне нет имени материала: " + repr(dialog.inner_text()))
                dialog.locator('button:has-text("Оставить мой ввод")').click()
                dialog.wait_for(state="hidden")
                page.wait_for_function(
                    "() => !document.querySelector('dialog.tn-hours-dialog[open]')",
                    timeout=10000,
                )
                page.wait_for_function(
                    """(key) => {
                      const td = document.querySelector('.tn-grid td[data-cell="' + key + '"]');
                      return td && td.classList.contains('tn-manual');
                    }""",
                    arg=key,
                    timeout=10000,
                )
                cell = page.evaluate(READ_CELL, key)
                if cell["text"] != "77":
                    failures.append("ручной ввод не сохранился: " + repr(cell))
                if "Введено вручную" not in (cell["title"] or ""):
                    failures.append("нет подсказки о ручном вводе: " + repr(cell["title"]))
                if "✎" not in page.evaluate(ROW_MARK):
                    failures.append("в подписи строки нет значка ✎")

                # Повторный синк не перезаписывает ручную цифру.
                again = page.evaluate(SYNC, {"today": TODAY, "volume": 23})
                if not again.get("ok") or again.get("manual") != 1:
                    failures.append("повторный синк не увидел ручную ячейку: " + repr(again))
                refresh_table(page)
                cell = page.evaluate(READ_CELL, key)
                if cell is None or cell["text"] != "77" or not cell["manual"]:
                    failures.append("синк изменил ручную цифру: " + repr(cell))

                # «Брать с Линии»: правка отменяется, цифра и подсветка возвращаются.
                edit_cell(page, key, 55)
                dialog = page.locator('dialog.tn[open]:has-text("Цифра приходит с Линии")')
                dialog.wait_for(timeout=10000)
                dialog.locator('button:has-text("Брать с Линии")').click()
                dialog.wait_for(state="hidden")
                page.wait_for_function(
                    "() => !document.querySelector('dialog.tn-hours-dialog[open]')",
                    timeout=10000,
                )
                page.wait_for_timeout(300)
                refresh_table(page)
                cell = page.evaluate(READ_CELL, key)
                if cell is None or cell["text"] != "23" or cell["manual"]:
                    failures.append("возврат к линии не сработал: " + repr(cell))

                if errors:
                    failures.append("pageerror: " + repr(errors[:3]))
                try:
                    page.locator(".tn-app").screenshot(path="/tmp/opencode/line-manual.png")
                except Exception as shot:
                    print("снимок не сделан:", shot)
                context.close()
            finally:
                browser.close()
    finally:
        server.shutdown()
        server.server_close()

    return report(failures, [])


def report(failures, errors):
    for problem in failures:
        print("ПРОВАЛ:", problem)
    print("ИТОГ:", "OK" if not failures else f"{len(failures)} провалов")
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
