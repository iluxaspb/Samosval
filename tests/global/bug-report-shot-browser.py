#!/usr/bin/env python3
"""Скриншот и «Указать на объект» в окне жалобы (жалоба №52, 05.12.2026).

Владелец: при нажатии «Указать на объект» экран смещается чуть вправо и вниз,
правый и нижний край обрезаны — указать на скрытое нельзя.

Проверяем на собранной странице канала в Chromium 393×852:

1. Картинка для разметки совпадает с экраном: сравниваем её попиксельно с
   настоящим снимком вьюпорта. Сдвиг (лист A4), обрезка края и повторный
   запуск анимации вкладки (10 px вниз) дают большое расхождение.
2. То же на прокрученной странице: в снимок попадает видимый кусок, а не
   верх документа.
3. Штрих пальцем ложится туда, куда его провели.
4. «Готово» и «Скриншот» дают предпросмотр даже на «тяжёлом» экране (шумный
   фон): снимок не должен пропадать с ошибкой «Не удалось подготовить
   скриншот».
5. Ошибок страницы нет.

Сеть подменена: настоящий сервер не нужен.
"""
import base64
import http.server
import io
import json
import threading
from pathlib import Path

import numpy as np
from PIL import Image
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SHOTS = Path('/tmp/opencode/shots')
EVIDENCE = SHOTS / 'bug-shot'
EVIDENCE.mkdir(parents=True, exist_ok=True)

REPORT = {
    'report_id': 'bug_' + 'b2' * 16, 'number': 5, 'uid': 'debug_master',
    'author_name': 'Иван Петров', 'author_role': 'master',
    'screen': 'line', 'screen_title': 'Линия', 'kind': 'complaint',
    'message': 'Кнопка не нажимается', 'expected': '',
    'tech': {}, 'category': 'bug', 'severity': 'medium', 'value_score': 3,
    'reward_coins': 0, 'diagnosis': {'verdict': 'confirmed'},
    'steps': [], 'notes': [], 'status': 'checked',
    'created_at': 1796159000000, 'updated_at': 1796159100000,
}
LIST = {
    'format': 'samosval-bugs', 'version': 1, 'source': 'ubuntu',
    'worker': {'alive': True, 'lastRunAt': 1796159000000, 'note': None},
    'counts': {'new': 2, 'checking': 1, 'checked': 1, 'analysis': 1, 'working': 1,
               'ready': 1, 'released': 1, 'archived': 0},
    'categories': {'bug': 6, 'suggestion': 1, 'critical': 1, 'none': 0},
    'reports': [REPORT],
    'stats': {'total': 6, 'confirmed': 3, 'working': 1, 'waiting': 2,
              'released': 1, 'archived': 0, 'authors': [], 'fixers': []},
}

SETUP = """() => {
  hasPermission = () => true; hasTabAccess = () => true; permissionsLoaded = true;
  currentUserRole = 'admin'; currentUserStatus = 'active'; currentUid = 'debug_admin';
  document.body.setAttribute('data-perms-ready', '1');
  document.body.setAttribute('data-release-admin', '1');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  document.body.classList.remove('summary-viewer-on');
  const container = document.querySelector('.container');
  if (container) container.style.display = 'block';
  document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
  document.getElementById('tab-admin').classList.add('active');
  wtSessionUser = null;
  wtSession = {profile: {uid: 'debug_admin', email: 'admin@example.test', nickname: 'Админ', role: 'admin',
                         status: 'active', revision: 1, bugReport: true},
               accessToken: 'qa-token', refreshToken: '', expiresAt: Date.now() + 3600000};
  if (typeof updateNavUI === 'function') updateNavUI();
  return true;
}"""

OPEN = """() => {
  document.getElementById('authOverlay').style.display = 'none';
  document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
  document.getElementById('tab-admin').classList.add('active');
  switchAdminTab('bugs', document.querySelector('[onclick*="bugs"]'));
}"""

HIDE_DIALOG = """() => {
  const d = document.querySelector('.bug-report-dialog');
  if (d) d.style.visibility = 'hidden';
  return true;
}"""

SHOW_DIALOG = """() => {
  const d = document.querySelector('.bug-report-dialog');
  if (d) d.style.visibility = '';
  return true;
}"""

TALL = """() => {
  const d = document.createElement('div');
  d.id = 'tallProbe';
  d.style.cssText = 'height:1400px;background:linear-gradient(#123,#456,#789);';
  document.getElementById('tab-admin').append(d);
  return document.documentElement.scrollHeight;
}"""


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def do_GET(self):
        if self.path in ('/', '/index.html'):
            self.path = '/index-working-test.html'
        return super().do_GET()

    def log_message(self, *args):
        pass


def compare(shot_png: bytes, canvas_png: bytes):
    a = np.asarray(Image.open(io.BytesIO(shot_png)).convert('L'), dtype=float)
    b = np.asarray(Image.open(io.BytesIO(canvas_png)).convert('L'), dtype=float)
    if a.shape != b.shape:
        return None, None, 'размеры %s и %s' % (a.shape, b.shape)
    diff = np.abs(a - b)
    return diff.mean(), (diff > 60).mean(), 'размер %dx%d' % (a.shape[1], a.shape[0])


def main():
    logs = {'pageErrors': [], 'console': []}
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    origin = f'http://127.0.0.1:{server.server_port}'

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, chromium_sandbox=False)
        context = browser.new_context(viewport={'width': 393, 'height': 852},
                                      is_mobile=True, has_touch=True)
        page = context.new_page()
        page.on('pageerror', lambda e: logs['pageErrors'].append(str(e)))
        page.on('console', lambda m: logs['console'].append(m.type + ':' + m.text)
                if m.type == 'error' else None)

        def handle(route, request):
            if request.url.startswith(origin):
                return route.continue_()
            url = request.url
            if '/api/v1/bugs/quarantine' in url:
                body = {'counts': {'quarantined': 0}, 'items': []}
            elif '/api/v1/bugs/plan' in url:
                body = {'counts': {}, 'items': []}
            elif '/api/v1/bugs/batches' in url:
                body = {'batches': [], 'pending': []}
            elif '/api/v1/bugs/service' in url:
                body = {'paused': False, 'pausedAt': None, 'pausedBy': None, 'note': None}
            elif '/api/v1/bugs/run' in url:
                body = {'ready': 2, 'paused': False, 'active': None, 'last': None}
            elif '/api/v1/bugs/events' in url:
                body = {'events': []}
            elif '/api/v1/bugs/releases/rollback' in url:
                body = {'active': None, 'last': None}
            elif '/api/v1/bugs' in url:
                body = LIST
            else:
                body = {}
            return route.fulfill(status=200, content_type='application/json',
                                 body=json.dumps(body))

        page.route('**/*', handle)
        page.goto(origin + '/', wait_until='load')
        page.wait_for_timeout(800)
        page.evaluate(SETUP)
        page.evaluate(OPEN)
        page.wait_for_timeout(1200)

        page.click('#bugReportButton')
        page.wait_for_function("() => document.querySelector('.bug-report-dialog')?.open === true")
        page.fill('[data-bug-message]', 'Скриншот: проверка совпадения с экраном')
        page.wait_for_timeout(200)

        def canvas_from_annotate(label):
            """Открыть «Указать на объект» и забрать картинку разметки."""
            page.click('[data-bug-mark]')
            page.wait_for_selector('.bug-report-mark__canvas', timeout=20000)
            page.wait_for_timeout(700)
            info = page.evaluate("""() => {
              const c = document.querySelector('.bug-report-mark__canvas');
              return {w: c.width, h: c.height, vw: innerWidth, vh: innerHeight,
                      dataUrl: c.toDataURL('image/png')};
            }""")
            raw = base64.b64decode(info['dataUrl'].split(',', 1)[1])
            (EVIDENCE / (label + '.png')).write_bytes(raw)
            return info, raw

        def close_annotate():
            page.locator('.bug-report-mark__bar .btn-secondary').click()
            page.wait_for_timeout(150)

        def baseline():
            page.evaluate(HIDE_DIALOG)
            page.wait_for_timeout(200)
            png = page.screenshot()
            page.evaluate(SHOW_DIALOG)
            page.wait_for_timeout(150)
            return png

        # 1. Страница сверху: снимок совпадает с экраном.
        shot_png = baseline()
        (EVIDENCE / 'viewport.png').write_bytes(shot_png)
        info, canvas_png = canvas_from_annotate('canvas')
        assert info['w'] == info['vw'] and info['h'] == info['vh'], \
            'картинка не равна экрану: %dx%d против %dx%d' % (info['w'], info['h'], info['vw'], info['vh'])
        mean, bad, note = compare(shot_png, canvas_png)
        (EVIDENCE / 'diff.json').write_text(
            json.dumps({'mean': mean, 'badFraction': bad, 'note': note},
                       ensure_ascii=False, indent=2), encoding='utf8')
        assert mean is not None, 'размеры картинки и экрана разошлись: ' + note
        assert mean < 8 and bad < 0.02, \
            'снимок не совпадает с экраном (сдвиг вправо/вниз или обрезка): ' \
            'среднее расхождение %.1f, разных пикселей %.1f%%' % (mean, bad * 100)
        print('OK   страница сверху: снимок совпадает с экраном (%.1f, %.2f%% разных)'
              % (mean, bad * 100))

        # 2. Штрих ложится туда, куда провели: ищем красные пиксели около линии.
        box = page.locator('.bug-report-mark__canvas').bounding_box()
        scale = min(box['width'] / info['w'], box['height'] / info['h'])
        offset_x = box['x'] + (box['width'] - info['w'] * scale) / 2
        offset_y = box['y'] + (box['height'] - info['h'] * scale) / 2
        tx, ty = 40, int(info['h'] * 0.5)
        sx = offset_x + tx * scale
        sy = offset_y + ty * scale
        page.mouse.move(sx, sy)
        page.mouse.down()
        page.mouse.move(sx + 40, sy, steps=6)
        page.mouse.up()
        page.wait_for_timeout(250)
        stroke = page.evaluate("""([x, y]) => {
          const c = document.querySelector('.bug-report-mark__canvas');
          const ctx = c.getContext('2d');
          for (let dy = -8; dy <= 8; dy += 1) {
            for (let dx = -8; dx <= 40; dx += 1) {
              const d = ctx.getImageData(Math.round(x + dx), Math.round(y + dy), 1, 1).data;
              if (d[0] > 190 && d[1] < 110 && d[2] < 110) return [Math.round(x + dx), Math.round(y + dy)];
            }
          }
          return null;
        }""", [tx, ty])
        assert stroke, 'штрих не нарисован под пальцем'
        assert abs(stroke[0] - tx) <= 12 and abs(stroke[1] - ty) <= 12, \
            'штрих лёг не под пальцем: провели в (%d,%d), краска в %s' % (tx, ty, stroke)
        page.screenshot(path=str(EVIDENCE / 'mark-overlay.png'))
        print('OK   штрих под пальцем: провели в (%d,%d), краска в %s' % (tx, ty, stroke))

        # 3. «Готово» даёт предпросмотр обведённого снимка.
        page.locator('.bug-report-mark__bar .btn-quick').click()
        page.wait_for_timeout(4000)
        marked = page.evaluate("""() => {
          const box = document.querySelector('[data-bug-shot-preview]');
          const img = document.querySelector('[data-bug-shot-img]');
          return {hidden: box ? box.hidden : null,
                  src: img ? (img.src || '').slice(0, 24) : '',
                  len: img ? (img.src || '').length : 0,
                  note: (document.querySelector('[data-bug-shot-note]') || {}).textContent,
                  error: (document.querySelector('[data-bug-error]') || {}).textContent};
        }""")
        assert marked['hidden'] is False, 'нет предпросмотра после «Готово»: %s' % marked
        assert marked['src'].startswith('data:image/jpeg'), 'картинка не JPEG: %s' % marked['src']
        assert 'обведено' in (marked['note'] or ''), 'подпись снимка: %s' % marked['note']
        assert marked['len'] <= 18 * 1024, 'картинка больше лимита: %d' % marked['len']
        print('OK   «Готово»: предпросмотр обведённого снимка (%d символов)' % marked['len'])

        # 3.1. Жалоба №68: обведённый снимок тоже открывается на весь экран.
        page.click('[data-bug-shot-img]')
        page.wait_for_selector('.bug-report-shot-view', timeout=3000)
        full = page.evaluate("""() => {
          const img = document.querySelector('.bug-report-shot-view__image');
          const thumb = document.querySelector('[data-bug-shot-img]');
          return {same: Boolean(img) && Boolean(thumb) && img.src === thumb.src,
                  len: img ? img.src.length : 0,
                  width: img ? img.getBoundingClientRect().width : 0,
                  viewport: innerWidth};
        }""")
        assert full['same'] and full['len'] > 1000, 'просмотр обведённого снимка: %s' % full
        assert full['width'] > 100, 'снимок в просмотре слишком маленький: %s' % full
        page.screenshot(path=str(EVIDENCE / 'shot-view-marked.png'))
        page.keyboard.press('Escape')
        page.wait_for_timeout(200)
        assert page.locator('.bug-report-shot-view').count() == 0, 'Esc не закрыл просмотр снимка'
        print('OK   №68: обведённый снимок открывается на весь экран, Esc закрывает')

        # 4. Прокрученная страница: в снимок попадает видимый кусок.
        page.evaluate(TALL)
        page.evaluate("() => scrollTo(0, 300)")
        page.wait_for_timeout(400)
        scrolled_png = baseline()
        (EVIDENCE / 'viewport-scrolled.png').write_bytes(scrolled_png)
        info, canvas_png = canvas_from_annotate('canvas-scrolled')
        mean, bad, note = compare(scrolled_png, canvas_png)
        (EVIDENCE / 'diff-scrolled.json').write_text(
            json.dumps({'mean': mean, 'badFraction': bad, 'note': note},
                       ensure_ascii=False, indent=2), encoding='utf8')
        assert mean is not None, 'размеры картинки и экрана разошлись: ' + note
        assert mean < 8 and bad < 0.02, \
            'на прокрученной странице снимок показывает не то, что видно: ' \
            'среднее расхождение %.1f, разных пикселей %.1f%%' % (mean, bad * 100)
        print('OK   прокрученная страница: снимок показывает видимый кусок (%.1f, %.2f%%)'
              % (mean, bad * 100))
        close_annotate()
        page.evaluate("() => scrollTo(0, 0)")
        page.wait_for_timeout(200)

        # 5. «Тяжёлый» экран: шумный фон раздувает JPEG — снимок всё равно нужен.
        page.evaluate("""() => {
          const c = document.createElement('canvas');
          c.width = 200; c.height = 200;
          const ctx = c.getContext('2d');
          const img = ctx.createImageData(200, 200);
          for (let i = 0; i < img.data.length; i += 4) {
            img.data[i] = Math.random() * 255;
            img.data[i + 1] = Math.random() * 255;
            img.data[i + 2] = Math.random() * 255;
            img.data[i + 3] = 255;
          }
          ctx.putImageData(img, 0, 0);
          document.body.style.backgroundImage = 'url(' + c.toDataURL('image/png') + ')';
          document.body.style.backgroundSize = '200px 200px';
          return true;
        }""")
        page.click('[data-bug-shot-remove]')
        page.wait_for_timeout(150)
        page.click('[data-bug-shot]')
        page.wait_for_timeout(5000)
        heavy = page.evaluate("""() => {
          const box = document.querySelector('[data-bug-shot-preview]');
          const img = document.querySelector('[data-bug-shot-img]');
          return {hidden: box ? box.hidden : null,
                  len: img ? (img.src || '').length : 0,
                  note: (document.querySelector('[data-bug-shot-note]') || {}).textContent,
                  error: (document.querySelector('[data-bug-error]') || {}).textContent};
        }""")
        (EVIDENCE / 'heavy.json').write_text(json.dumps(heavy, ensure_ascii=False, indent=2), encoding='utf8')
        assert heavy['hidden'] is False, 'на шумном экране снимок пропал: %s' % heavy
        assert heavy['len'] <= 18 * 1024, 'снимок шумного экрана больше лимита: %d' % heavy['len']
        print('OK   шумный экран: снимок есть (%d символов, до лимита 18 КБ)' % heavy['len'])

        # 6. Ошибок страницы нет.
        (EVIDENCE / 'console.json').write_text(
            json.dumps(logs, ensure_ascii=False, indent=2), encoding='utf8')
        assert not logs['pageErrors'], 'ошибки страницы: ' + json.dumps(logs['pageErrors'], ensure_ascii=False)
        print('OK   runtime: ошибок страницы нет')
        context.close()
        browser.close()
    server.shutdown()
    print('ИТОГ: OK — снимок совпадает с экраном и на прокрученной странице, '
          'штрих под пальцем, тяжёлый экран не теряет картинку')


if __name__ == '__main__':
    main()
