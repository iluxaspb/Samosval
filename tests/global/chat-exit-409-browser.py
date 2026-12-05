#!/usr/bin/env python3
"""Браузерная проверка пяти жалоб от 04.12.2026 на собранной странице.

Что проверяется на настоящем Chromium в мобильном виде 393×852, без сервера и
базы (запросы к API подменены):

  1. жалоба №1: в шапке чата есть кнопка «Выход», она видна, не меньше 38 px и
     закрывает окно; в нижнем меню кнопки «Чат» и её значка больше нет;
  2. жалоба №1: нажатие на плавающую иконку открывает окно и оставляет его
     открытым (раньше анимация «появлялась и сразу сворачивалась»), а цикл
     «открыл — закрыл — открыл» повторяется без залипаний;
  3. жалоба №2: у главной кнопки .btn-primary есть свой фон из темы, а не
     прозрачный: белый текст читается;
  4. жалоба №5: удаление из корзины при ответе сервера archive-purge-blocked
     показывает причину по-русски, а не сырое «api-http-409»;
  5. runtime: ни одной ошибки страницы и ни одного несобранного модуля.

Старый дефект можно перепроверить на прежней сборке: --build 85b7a63298210085
(в ней ещё нет защиты от «эха» тапа, и проверка 2 обязана упасть).

Запуск: python3 tests/global/chat-exit-409-browser.py
"""
import argparse
import http.server
import json
import re
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SHOTS = Path('/tmp/opencode/shots')
EVIDENCE = SHOTS / 'chat-exit-verify'
EVIDENCE.mkdir(parents=True, exist_ok=True)

SETUP = """() => {
  hasPermission = () => true; hasTabAccess = () => true; permissionsLoaded = true;
  currentUserRole = 'admin'; currentUserStatus = 'active'; currentUid = 'debug_admin';
  currentEmail = 'admin@example.test';
  document.body.setAttribute('data-perms-ready', '1');
  document.body.classList.remove('summary-viewer-on');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  const container = document.querySelector('.container');
  if (container) container.style.display = 'block';
  document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
  const line = document.getElementById('tab-line');
  if (line) line.classList.add('active');
  wtSessionUser = null;
  wtSession = {profile: {uid: 'debug_admin', email: 'admin@example.test', nickname: 'Админ',
                         role: 'admin', status: 'active', revision: 1, bugReport: true},
               accessToken: 'qa-token', refreshToken: '', expiresAt: Date.now() + 3600000};
  window.appConfirm = () => Promise.resolve(true);
  if (typeof updateNavUI === 'function') updateNavUI();
  return true;
}"""

# Один тап по иконке так, как его делает палец: pointerdown/up и click по
# настоящим координатам. Именно здесь старый код закрывал окно «эхом» тапа.
TAP_BUBBLE = """() => {
  const node = document.getElementById('chatBubble');
  const r = node.getBoundingClientRect();
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  const opts = {bubbles: true, cancelable: true, clientX: x, clientY: y,
                pointerId: 1, pointerType: 'touch', isPrimary: true};
  node.dispatchEvent(new PointerEvent('pointerdown', opts));
  node.dispatchEvent(new PointerEvent('pointerup', opts));
  const hit = document.elementFromPoint(x, y);
  if (hit) hit.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true,
                                                      clientX: x, clientY: y, detail: 1}));
  return {x, y, hit: hit ? (hit.id || hit.className || hit.tagName) : null};
}"""

WINDOW_STATE = """() => {
  const win = document.getElementById('chatWindow');
  const tab = document.getElementById('tab-chat');
  const bubble = document.getElementById('chatBubble');
  const visible = el => !!el && !el.hidden && el.checkVisibility({checkOpacity: true, checkVisibilityCSS: true});
  return {
    window: visible(win),
    anim: win ? win.className : null,
    tab: !!tab && tab.classList.contains('active'),
    bubble: visible(bubble),
    body: document.body.classList.contains('chat-window-open'),
  };
}"""

BTN_PRIMARY = """() => {
  const btn = document.createElement('button');
  btn.className = 'btn btn-primary';
  btn.textContent = 'Запустить в работу';
  btn.style.position = 'fixed';
  btn.style.left = '12px';
  btn.style.top = '120px';
  document.body.appendChild(btn);
  const style = getComputedStyle(btn);
  const out = {background: style.backgroundColor, color: style.color};
  btn.remove();
  return out;
}"""

PURGE_409 = """async () => {
  const errors = [];
  window.__purgeErrors = errors;
  const realShowError = window.showError;
  window.showError = message => errors.push(String(message));
  window.requireEdit = () => true;
  window.appConfirm = () => Promise.resolve(true);
  window.isNasRuntime = () => true;
  window.refreshNasArchive = async () => {};
  window.nasArchiveAction = async () => {
    const error = new Error('api-http-409');
    error.serverCode = 'archive-purge-blocked';
    throw error;
  };
  state.trash = [{id: 'trash_1', revision: 3,
                  shift: {objectId: 'object_1', objectName: 'Невский проспект',
                          date: '23.11.2026'}}];
  try {
    await window.purgeFromTrash('trash_1');
  } finally {
    window.showError = realShowError;
  }
  return errors;
}"""


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--build', default='', help='id сборки для перепроверки старого дефекта')
    args = parser.parse_args()

    index = (ROOT / 'index-working-test.html').read_text()
    build = re.search(r'working-test/build/([0-9a-f]{16})/', index).group(1)
    if args.build:
        build = args.build
    assert (ROOT / 'working-test' / 'build' / build).is_dir(), 'нет сборки ' + build
    page_html = index.replace(re.search(r'working-test/build/([0-9a-f]{16})/', index).group(1), build)
    (EVIDENCE / 'index.html').write_text(page_html, encoding='utf-8')

    logs = {'pageErrors': [], 'failed': []}

    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    origin = f'http://127.0.0.1:{server.server_port}'

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, chromium_sandbox=False)
        context = browser.new_context(viewport={'width': 393, 'height': 852},
                                      is_mobile=True, has_touch=True)
        page = context.new_page()
        page.on('pageerror', lambda e: logs['pageErrors'].append(str(e)))
        page.on('requestfailed', lambda r: logs['failed'].append(
            {'url': r.url, 'reason': (r.failure or {}).get('errorText')
             if isinstance(r.failure, dict) else r.failure}))

        def handle(route, request):
            url = request.url
            if url == origin + '/':
                # Страница отдаётся из памяти: при --build подменяем id сборки,
                # не трогая ни собранный файл, ни репозиторий.
                return route.fulfill(status=200, content_type='text/html; charset=utf-8',
                                     body=page_html)
            if url.startswith(origin):
                return route.continue_()
            if '/api/v1/chat' in url:
                return route.fulfill(status=200, content_type='application/json',
                                     body=json.dumps({'unread': 0, 'messages': [], 'total': 0}))
            if '/api/' in url:
                return route.fulfill(status=200, content_type='application/json', body='{}')
            return route.abort()

        page.route('**/*', handle)

        page.goto(origin + '/', wait_until='load')
        page.evaluate(SETUP)
        page.wait_for_timeout(300)

        # 1. В нижнем меню чата нет, в шапке чата есть «Выход».
        nav = page.evaluate("""() => {
          const bar = document.getElementById('bottomNav');
          return {navChat: !!document.getElementById('nav-chat'),
                  badge: !!document.getElementById('navChatBadge'),
                  text: bar ? bar.innerText : ''};
        }""")
        assert nav['navChat'] is False, 'в нижнем меню всё ещё есть #nav-chat'
        assert nav['badge'] is False, 'в нижнем меню остался значок чата'
        assert 'Чат' not in nav['text'], 'в нижнем меню осталась подпись «Чат»: ' + nav['text']
        print('OK   нижнее меню: кнопки «Чат» и значка нет')

        close_box = page.evaluate("""() => {
          const btn = document.getElementById('chatClose');
          if (!btn) return null;
          return {text: btn.innerText.trim(), inHead: !!btn.closest('.chat-head'),
                  headActions: !!btn.closest('.chat-head-actions')};
        }""")
        assert close_box, 'в шапке чата нет кнопки #chatClose'
        assert close_box['text'] == 'Выход', 'на кнопке не «Выход»: ' + close_box['text']
        assert close_box['inHead'], 'кнопка «Выход» не в шапке чата'
        print('OK   в шапке чата есть кнопка «Выход»')

        # 2. Тап по иконке открывает окно и не сворачивает его сам.
        tap = page.evaluate(TAP_BUBBLE)
        page.wait_for_timeout(700)
        opened = page.evaluate(WINDOW_STATE)
        assert opened['window'], 'окно не открылось после тапа по иконке (hit=%s)' % tap['hit']
        assert opened['tab'], 'вкладка чата не помечена active'
        assert opened['body'], 'на body нет chat-window-open'
        page.wait_for_timeout(700)
        steady = page.evaluate(WINDOW_STATE)
        assert steady['window'], 'окно само свернулось через секунду (эхо тапа): ' + json.dumps(steady)
        page.screenshot(path=str(EVIDENCE / 'chat-open.png'))
        print('OK   тап по иконке: окно открыто и остаётся открытым')

        # 2а. Жалоба №64: иконка остаётся на виду и не накрыта окном. Окно
        # встаёт с той стороны от иконки, где больше места.
        layout = page.evaluate("""() => {
          const bubble = document.getElementById('chatBubble').getBoundingClientRect();
          const panel = document.getElementById('chatWindow').getBoundingClientRect();
          const cx = bubble.left + bubble.width / 2, cy = bubble.top + bubble.height / 2;
          const hit = document.elementFromPoint(cx, cy);
          const overlap = !(panel.right <= bubble.left || panel.left >= bubble.right ||
                            panel.bottom <= bubble.top || panel.top >= bubble.bottom);
          return {bubbleVisible: document.getElementById('chatBubble')
                    .checkVisibility({checkOpacity: true, checkVisibilityCSS: true}),
                  hit: hit ? (hit.id || hit.className || hit.tagName) : null,
                  overlap: overlap,
                  panel: {left: Math.round(panel.left), top: Math.round(panel.top),
                          right: Math.round(panel.right), bottom: Math.round(panel.bottom)},
                  bubble: {left: Math.round(bubble.left), top: Math.round(bubble.top)}};
        }""")
        assert layout['bubbleVisible'], 'иконка пропала в открытом окне'
        assert layout['hit'] == 'chatBubble', \
            'иконку перекрывает окно: в её центре ' + str(layout['hit'])
        assert not layout['overlap'], 'окно накрыло иконку: ' + json.dumps(layout)
        print('OK   иконка видна поверх окна и не накрыта: ' + json.dumps(layout['panel']))

        # 2б. Пока окно открыто, «Выход» виден, не перекрыт и не меньше 38 px.
        close_box = page.evaluate("""() => {
          const btn = document.getElementById('chatClose');
          const r = btn.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return {w: Math.round(r.width), h: Math.round(r.height),
                  visible: btn.checkVisibility({checkOpacity: true, checkVisibilityCSS: true}),
                  clickable: !!hit && (hit === btn || btn.contains(hit)),
                  inside: r.left >= 0 && r.top >= 0 && r.right <= innerWidth + 1};
        }""")
        assert close_box['visible'], 'кнопка «Выход» скрыта в открытом чате'
        assert close_box['clickable'], 'кнопку «Выход» перекрывает другой элемент'
        assert close_box['inside'], 'кнопка «Выход» вылезает за экран'
        assert close_box['h'] >= 38, 'кнопка «Выход» ниже 38 px: %d' % close_box['h']
        print('OK   кнопка «Выход» видна и нажимается: %d×%d' % (close_box['w'], close_box['h']))

        # 3. «Выход» закрывает окно и возвращает иконку.
        page.click('#chatClose')
        page.wait_for_timeout(500)
        closed = page.evaluate(WINDOW_STATE)
        assert not closed['window'], '«Выход» не закрыл окно: ' + json.dumps(closed)
        assert not closed['tab'], 'вкладка чата осталась active'
        assert closed['bubble'], 'плавающая иконка не вернулась'
        print('OK   «Выход»: окно свернулось, иконка на месте')

        # 4. Цикл «открыл — закрыл — открыл» повторяется.
        tap = page.evaluate(TAP_BUBBLE)
        page.wait_for_timeout(500)
        again = page.evaluate(WINDOW_STATE)
        assert again['window'], 'повторный тап не открыл окно (hit=%s)' % tap['hit']

        # 4б. Жалоба №64: второй тап по самой иконке закрывает чат и «убирает»
        # его обратно в иконку.
        tap = page.evaluate(TAP_BUBBLE)
        page.wait_for_timeout(500)
        tucked = page.evaluate(WINDOW_STATE)
        assert not tucked['window'], 'второй тап по иконке не закрыл окно: ' + json.dumps(tucked)
        assert tucked['bubble'], 'после второго тапа иконка пропала'
        print('OK   второй тап по иконке свернул чат обратно в неё')

        tap = page.evaluate(TAP_BUBBLE)
        page.wait_for_timeout(500)
        assert page.evaluate(WINDOW_STATE)['window'], 'третий тап не открыл окно'
        page.click('#chatClose')
        page.wait_for_timeout(500)
        assert not page.evaluate(WINDOW_STATE)['window'], 'повторный «Выход» не закрыл окно'
        print('OK   цикл «открыл — закрыл — открыл» без залипаний')

        # 4в. Жалоба №72 (05.12.2026): «При обновлении страницы открывается чат.
        # Такого быть не должно, потому что он был закрыт перед началом
        # обновления». Якорь #chat ставит push-уведомление — он одноразовый:
        # окно открывается один раз, якорь снимается, и reload чат не открывает.
        # Переход на тот же адрес с якорем — это переход внутри страницы, код
        # заново не загружается. Поэтому сначала ставим якорь, затем по-настоящему
        # перезагружаем страницу: именно так push открывает приложение, когда оно
        # было закрыто.
        page.goto(origin + '/#chat', wait_until='load')
        page.reload(wait_until='load')
        page.evaluate(SETUP)
        page.wait_for_timeout(1400)
        by_hash = page.evaluate(WINDOW_STATE)
        hash_after_open = page.evaluate("() => location.hash")
        assert by_hash['window'], 'якорь #chat не открыл окно: ' + json.dumps(by_hash)
        assert hash_after_open == '', 'якорь #chat остался в адресе: %r' % hash_after_open
        print('OK   #chat открыл окно один раз и снял якорь')

        page.click('#chatClose')
        page.wait_for_timeout(500)
        assert not page.evaluate(WINDOW_STATE)['window'], '«Выход» не закрыл окно после #chat'

        page.reload(wait_until='load')
        page.evaluate(SETUP)
        page.wait_for_timeout(1400)
        after_reload = page.evaluate(WINDOW_STATE)
        assert not after_reload['window'], \
            'после обновления страницы чат открылся сам: ' + json.dumps(after_reload)
        assert after_reload['bubble'], 'после обновления пропала плавающая иконка'
        assert page.evaluate("() => location.hash") == '', 'якорь #chat вернулся после reload'
        page.screenshot(path=str(EVIDENCE / 'chat-reload-closed.png'))
        print('OK   после reload закрытый чат остаётся закрытым, иконка на месте')

        # 5. Главная кнопка залита цветом действия.
        primary = page.evaluate(BTN_PRIMARY)
        assert primary['background'] not in ('rgba(0, 0, 0, 0)', 'transparent'), \
            '.btn-primary прозрачна: ' + json.dumps(primary)
        assert primary['color'] in ('rgb(255, 255, 255)', 'rgba(255, 255, 255, 1)'), \
            'текст .btn-primary не белый: ' + json.dumps(primary)
        print('OK   .btn-primary: фон %s, текст %s' % (primary['background'], primary['color']))

        # 6. 409 из корзины объяснён по-русски.
        errors = page.evaluate(PURGE_409)
        assert len(errors) == 1, 'показано не одно сообщение: ' + json.dumps(errors, ensure_ascii=False)
        message = errors[0]
        assert 'история ревизий' in message, 'причина не объяснена: ' + message
        assert '409' not in message and 'api-http' not in message, 'технический код в тексте: ' + message
        # Показываем этот же текст настоящим окном приложения — так его увидит
        # человек, и снимок доказывает не только строку в переменной.
        page.evaluate("(text) => window.showError(text)", message)
        page.wait_for_timeout(400)
        shown = page.evaluate("""() => {
          const node = document.getElementById('errorPanel')
            || document.querySelector('.pcm-card, .modal-content, .toast');
          return node ? node.innerText : document.body.innerText.slice(0, 400);
        }""")
        assert 'история ревизий' in shown, 'окно приложения не показало причину: ' + shown[:200]
        page.screenshot(path=str(EVIDENCE / 'trash-409.png'))
        print('OK   409 корзины: «%s»' % message)

        assert not logs['pageErrors'], 'ошибки страницы: ' + json.dumps(logs['pageErrors'], ensure_ascii=False)
        broken = [item for item in logs['failed'] if '/api/' not in item['url']]
        assert not broken, 'не загрузились файлы: ' + json.dumps(broken, ensure_ascii=False)
        print('OK   runtime: ошибок страницы и несобранных модулей нет')
        print('\nВСЕ ПРОВЕРКИ ПРОЙДЕНЫ (сборка %s)' % build)
        context.close()
        browser.close()
    server.shutdown()


if __name__ == '__main__':
    main()
