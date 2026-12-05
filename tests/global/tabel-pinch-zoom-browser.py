#!/usr/bin/env python3
"""Масштаб таблицы двумя пальцами (жалоба №61, 05.12.2026).

Владелец просил: на странице «Таблица» масштаб должен меняться и жестом двух
пальцев, а не только выбором 70%/100% в шапке. При этом увеличиваться должна
сама таблица с данными, а не вся страница.

Проверяем на собранной странице канала в Chromium 393×852 с эмуляцией касаний:
два пальца разводятся внутри `.tn-grid-scroll` — шрифт таблицы растёт, страница
не масштабируется; один палец по-прежнему прокручивает таблицу, а тап по ячейке
после жеста выбирает ячейку (жест не «съедает» обычные касания).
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
}"""

# Таблица монтируется напрямую из канала working-test: именно её видит владелец.
# Хост заглушён — здесь важны жест, геометрия и масштаб, а не данные объекта.
MOUNT = """async () => {
  const base = document.baseURI;
  const D = await import(new URL('./working-test/tabel-v2/table-domain.mjs', base).href);
  const { mount } = await import(new URL('./working-test/tabel-v2/grid.mjs', base).href);
  const object = { id: 'site', name: 'Объект' }, config = D.config(object);
  config.start = D.today(); config.tableMode = 'full';
  const records = { 'site/sheet:one': { revision: 1, data: { name: 'Лист', rows: 12, cols: 5,
    cells: { A1: { raw: 'Данные' }, B2: { raw: '2' } }, widths: {}, heights: {} } } };
  document.body.innerHTML = '<link rel="stylesheet" href="./working-test/tabel-v2/workspace.css">' +
    '<section class="tn tn-app"><main></main></section>';
  const root = document.querySelector('section'), host = root.querySelector('main');
  const s = { object, root, config: () => config, days: () => [], require: () => {}, sheetManager: () => true,
    sheetVisible: (id) => id === 'one', remote: false,
    host: { session: () => ({ uid: 'qa', name: 'QA', role: 'admin' }),
            workspace: { collection: () => ({ doc: () => ({}) }) } },
    key: (suffix) => 'site/' + suffix,
    store: { get: (k) => structuredClone(records[k] || { revision: 0, data: null }),
             list: (prefix) => Object.entries(records).filter(([key]) => key.startsWith(prefix))
               .map(([key, v]) => ({ key, ...structuredClone(v) })) } };
  window.grid = await mount(s, host); window.s = s;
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
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.route('**/*', lambda r: r.continue_() if r.request.url.startswith(origin) else r.abort())
        page.goto(origin + '/', wait_until='load')
        page.evaluate(SETUP)
        page.evaluate(MOUNT)
        page.wait_for_function("() => { const a = document.querySelector('.tn-app'); return !!a && !a.hidden; }")
        page.wait_for_selector('.tn-grid-scroll')

        # 0. Браузеру запрещено масштабировать страницу внутри таблицы: иначе
        #    жест уходит в зум всего экрана, а таблица остаётся прежней.
        touch_action = page.evaluate(
            "() => getComputedStyle(document.querySelector('.tn-grid-scroll')).touchAction")
        assert 'pinch-zoom' not in touch_action, \
            'внутри таблицы браузеру разрешён зум страницы: touch-action=' + touch_action
        print(f'OK   внутри таблицы зум страницы выключен: touch-action={touch_action}')

        def grid_state():
            return page.evaluate("""() => {
              const t = document.querySelector('table.tn-grid');
              const s = document.querySelector('[data-zoom]');
              return {font: parseFloat(getComputedStyle(t).fontSize), width: t.getBoundingClientRect().width,
                      select: s ? s.value : null, pageScale: window.visualViewport ? window.visualViewport.scale : 1,
                      scrollWidth: document.documentElement.scrollWidth, innerWidth: innerWidth};
            }""")

        before = grid_state()
        assert before['font'] > 0, 'таблица не отрисована'

        cdp = context.new_cdp_session(page)
        box = page.locator('.tn-grid-scroll').bounding_box()
        cx, cy = box['x'] + box['width'] / 2, box['y'] + box['height'] / 2

        def pinch(spread):
            """Два пальца врозь на spread пикселей от центра таблицы."""
            page.evaluate("() => { window.__pinchEvents = 0;"
                          " document.querySelector('.tn-grid-scroll').addEventListener('touchmove',"
                          " () => { window.__pinchEvents += 1; }, {passive: true}); }")
            cdp.send('Input.dispatchTouchEvent', {
                'type': 'touchStart',
                'touchPoints': [{'x': cx - 30, 'y': cy, 'id': 1}, {'x': cx + 30, 'y': cy, 'id': 2}]})
            for step in range(1, 11):
                offset = 30 + (spread - 30) * step / 10
                cdp.send('Input.dispatchTouchEvent', {
                    'type': 'touchMove',
                    'touchPoints': [{'x': cx - offset, 'y': cy, 'id': 1},
                                    {'x': cx + offset, 'y': cy, 'id': 2}]})
            cdp.send('Input.dispatchTouchEvent', {'type': 'touchEnd', 'touchPoints': []})
            page.wait_for_timeout(400)

        # 1. Разводим пальцы — таблица крупнее, страница на месте.
        pinch(150)
        after = grid_state()
        assert after['font'] > before['font'] * 1.15, \
            f'жест двумя пальцами не увеличил таблицу: было {before["font"]}, стало {after["font"]}'
        assert after['width'] > before['width'] * 1.15, \
            f'таблица не выросла по ширине: было {round(before["width"])}, стало {round(after["width"])}'
        assert after['pageScale'] == before['pageScale'], \
            f'жест увеличил всю страницу: масштаб {before["pageScale"]} → {after["pageScale"]}'
        assert after['scrollWidth'] <= after['innerWidth'], 'после жеста появилась горизонтальная прокрутка страницы'
        print(f'OK   два пальца увеличили только таблицу: шрифт {before["font"]} → {after["font"]} px,'
              f' страница осталась {after["pageScale"]}×')
        page.screenshot(path=str(SHOTS / 'tabel-pinch-zoom.png'))

        # 2. Сводим пальцы — таблица снова мельче.
        grown = grid_state()
        pinch(8)
        shrunk = grid_state()
        assert shrunk['font'] < grown['font'] * 0.9, \
            f'сведение пальцев не уменьшило таблицу: было {grown["font"]}, стало {shrunk["font"]}'
        print(f'OK   сведение пальцев уменьшило таблицу: {grown["font"]} → {shrunk["font"]} px')

        # 3. Масштаб из шапки остаётся рабочим и показывает фактический размер.
        page.select_option('[data-zoom]', '1')
        page.wait_for_timeout(300)
        full = grid_state()
        assert abs(full['font'] - 12) < 0.5, f'выбор 100% в шапке не сработал: шрифт {full["font"]}'
        assert full['select'] == '1', 'в шапке не отмечен выбранный масштаб'
        print(f'OK   масштаб из шапки: 100% → шрифт {full["font"]} px, в списке отмечено {full["select"]}')

        # 4. Один палец по-прежнему прокручивает таблицу, а не меняет масштаб.
        font_before_swipe = full['font']
        page.evaluate("() => { const e = document.querySelector('.tn-grid-scroll');"
                      " e.scrollLeft = 0; e.scrollTop = 0; }")
        page.wait_for_timeout(100)
        scroll_before = page.evaluate("() => { const e = document.querySelector('.tn-grid-scroll');"
                                      " return {x: e.scrollLeft, y: e.scrollTop}; }")
        cdp.send('Input.dispatchTouchEvent', {'type': 'touchStart',
                                              'touchPoints': [{'x': box['x'] + box['width'] - 40,
                                                               'y': box['y'] + box['height'] - 60, 'id': 1}]})
        for step in range(1, 9):
            cdp.send('Input.dispatchTouchEvent', {
                'type': 'touchMove',
                'touchPoints': [{'x': box['x'] + box['width'] - 40 - step * 20,
                                 'y': box['y'] + box['height'] - 60 - step * 20, 'id': 1}]})
        cdp.send('Input.dispatchTouchEvent', {'type': 'touchEnd', 'touchPoints': []})
        page.wait_for_timeout(400)
        scroll_after = page.evaluate("() => { const e = document.querySelector('.tn-grid-scroll');"
                                     " return {x: e.scrollLeft, y: e.scrollTop}; }")
        assert scroll_after['x'] > scroll_before['x'], 'один палец больше не прокручивает таблицу'
        assert abs(grid_state()['font'] - font_before_swipe) < 0.5, 'один палец изменил масштаб'
        print(f'OK   один палец прокручивает таблицу: {scroll_before} → {scroll_after}, масштаб не тронут')

        # 5. После жеста тап по ячейке снова выбирает ячейку.
        cell = page.evaluate("""() => {
          const td = document.querySelector('td[data-cell="B2"]');
          if (!td) return null;
          const r = td.getBoundingClientRect();
          return [r.x + r.width / 2, r.y + r.height / 2];
        }""")
        assert cell, 'ячейка B2 не отрисована'
        cdp.send('Input.dispatchTouchEvent', {'type': 'touchStart',
                                              'touchPoints': [{'x': cell[0], 'y': cell[1], 'id': 1}]})
        cdp.send('Input.dispatchTouchEvent', {'type': 'touchEnd', 'touchPoints': []})
        page.wait_for_timeout(400)
        picked = page.evaluate("() => document.querySelector('[data-range]').value")
        assert picked == 'B2', f'после жеста тап по ячейке не работает: выбрано {picked}'
        print(f'OK   после жеста тап по ячейке выбирает её: {picked}')

        assert not errors, errors
        browser.close()
    print('ИТОГ: OK — масштаб таблицы меняется двумя пальцами, страница не увеличивается,'
          ' прокрутка и тап работают')


if __name__ == '__main__':
    main()
