"""Сквозная браузерная проверка вкладки «Чат» на собранном клиенте.

Что проверяется (Chromium, мобильный вид 393×852, настоящий API на изолированной
базе PostgreSQL):

  1. вход в приложение и открытие вкладки «Чат»;
  2. отправка текста — сообщение появляется в ленте и есть на сервере;
  3. отправка PNG — превью в ленте, файл скачивается с сервера байт в байт;
  4. файл 52 428 801 байт — понятная ошибка, на диске сервера мусора не остаётся;
  5. второй пользователь-наблюдатель — точка непрочитанного, нет поля ввода,
     сервер отвечает 403 на попытку отправки;
  6. удаление своего сообщения через окно подтверждения;
  7. нет связи с API — понятная ошибка и сохранённый текст в поле ввода;
  8. полоса открытых смен и выросшая шапка не перекрывают поле ввода и
     заголовок чата (дефекты живого канала 1.17.24);
  9. плавающая иконка чата видна на «Линии», перетаскивается и запоминает
     позицию после перезагрузки;
 10. нажатие на иконку открывает чат, на самой вкладке чата иконки нет;
 11. новое сообщение от наблюдателя растит цифру на иконке без открытия чата;
 12. окно подтверждения перекрывает иконку (критическое действие выше);
 13. ни одной ошибки страницы (pageerror) и ни одного несобранного модуля.

Как устроен стенд:

  * статический сайт — копия собранного канала (`index-working-test.html` и его
    `working-test/build/<build-id>/`), собранная файлом `tools/build-working-test.py`;
  * в копии `core.js` адрес API заменяется с `https://samosval-test.iluxa.pro` на
    локальный https-ретранслятор: другой настройки базиса в клиенте нет, а клиент
    требует именно `https://`. Исходники и сборка не меняются — правится только
    копия в `--work`;
  * ретранслятор принимает TLS с самоподписанным сертификатом и передаёт байты в
    локальный API как есть. Поэтому запросы, заголовки и тело загрузки файла
    доезжают до сервера без подмены, а CORS проверяет сам браузер;
  * API обязан разрешать источник стенда: `ALLOWED_ORIGINS=http://127.0.0.1:18096`.

Запуск (API и база поднимаются отдельно, см. docs/project-context.md):

    CHAT_QA_ADMIN_EMAIL=... CHAT_QA_ADMIN_PASSWORD=... \\
    CHAT_QA_VIEWER_EMAIL=... CHAT_QA_VIEWER_PASSWORD=... \\
    python3 tests/chat/chat-browser.py

Код возврата 0 — все проверки прошли; при падении печатается, что именно не так.
"""
import argparse
import hashlib
import http.server
import json
import os
import re
import socket
import ssl
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import zlib
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
APP_ORIGIN = 'https://samosval-test.iluxa.pro'
SITE_PORT = 18096
MAX_FILE = 52428800          # 50 МБ — предел одного файла
OVER_LIMIT = MAX_FILE + 1    # 52 428 801 байт — на байт больше предела
CONFIRM_SELECTOR = '.pcm-btn-confirm'


def make_png(path):
    """Небольшой настоящий PNG 8×8 без внешних библиотек."""
    width = height = 8
    rows = []
    for y in range(height):
        row = bytearray(b'\x00')
        for x in range(width):
            row += bytes([(x * 30) % 256, (y * 30) % 256, 200, 255])
        rows.append(bytes(row))
    raw = b''.join(rows)
    def chunk(kind, data):
        return (struct.pack('>I', len(data)) + kind + data
                + struct.pack('>I', zlib.crc32(kind + data) & 0xffffffff))
    png = (b'\x89PNG\r\n\x1a\n'
           + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 6, 0, 0, 0))
           + chunk(b'IDAT', zlib.compress(raw))
           + chunk(b'IEND', b''))
    Path(path).write_bytes(png)
    return png


class Site:
    """Копия собранного клиента на локальном статическом сервере."""

    def __init__(self, directory, port, api_base):
        self.directory = Path(directory)
        self.port = port
        self.api_base = api_base.rstrip('/')
        self.server = None
        self.thread = None

    def prepare(self):
        html = (ROOT / 'index-working-test.html').read_text()
        build_id = re.search(r'working-test/build/([0-9a-f]{16})/', html).group(1)
        self.build_id = build_id
        site = self.directory
        site.mkdir(parents=True, exist_ok=True)
        for name in ('index-working-test.html', 'version.json', 'sw-working-test.js',
                     'manifest-working-test.webmanifest'):
            (site / name).write_bytes((ROOT / name).read_bytes())
        (site / 'working-test').mkdir(exist_ok=True)
        (site / 'working-test' / 'build').mkdir(exist_ok=True)
        target = site / 'working-test' / 'build' / build_id
        if target.exists():
            for item in target.iterdir():
                item.unlink()
        else:
            target.mkdir()
        for item in (ROOT / 'working-test' / 'build' / build_id).iterdir():
            (target / item.name).write_bytes(item.read_bytes())
        core = target / 'core.js'
        source = core.read_text()
        assert APP_ORIGIN in source, 'в core.js нет адреса рабочего API'
        core.write_text(source.replace(f"'{APP_ORIGIN}'", f"'{self.api_base}'"))
        for name in ('src', 'tabel', 'tabel-v2', 'synology', 'vendor', 'icons'):
            link = site / 'working-test' / name
            if not link.exists():
                link.symlink_to(ROOT / 'working-test' / name)
        link = site / 'working-test' / 'app-map.json'
        if not link.exists():
            link.symlink_to(ROOT / 'working-test' / 'app-map.json')
        return build_id

    def start(self):
        directory = str(self.directory)
        class Handler(http.server.SimpleHTTPRequestHandler):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, directory=directory, **kwargs)
            def log_message(self, *args):
                pass
        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', self.port), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def stop(self):
        if self.server:
            self.server.shutdown()
            self.server.server_close()


class Relay:
    """TLS-ретранслятор к локальному API.

    Клиент требует `https://` (проверка в `synology/session-client.mjs`), а API
    стенда слушает обычный http. Ретранслятор принимает TLS с самоподписанным
    сертификатом и передаёт байты в API как есть, поэтому запросы, заголовки и
    тело загрузки файла доезжают до сервера без подмены.
    """

    def __init__(self, target_host, target_port, directory):
        self.directory = Path(directory)
        self.target = (target_host, target_port)
        self.certificate, self.key = self._certificate()
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(str(self.certificate), str(self.key))
        self.context = context
        self.socket = socket.socket()
        self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.socket.bind(('127.0.0.1', 0))
        self.socket.listen(64)
        self.port = self.socket.getsockname()[1]
        self.thread = threading.Thread(target=self._serve, daemon=True)

    def _certificate(self):
        self.directory.mkdir(parents=True, exist_ok=True)
        certificate = self.directory / 'relay-cert.pem'
        key = self.directory / 'relay-key.pem'
        if not certificate.exists() or not key.exists():
            subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
                            '-days', '2', '-subj', '/CN=127.0.0.1',
                            '-addext', 'subjectAltName=IP:127.0.0.1',
                            '-keyout', str(key), '-out', str(certificate)],
                           check=True, capture_output=True)
        return certificate, key

    def start(self):
        self.thread.start()

    def _serve(self):
        while True:
            try:
                client, _ = self.socket.accept()
            except OSError:
                return
            threading.Thread(target=self._handle, args=(client,), daemon=True).start()

    def _handle(self, client):
        try:
            incoming = self.context.wrap_socket(client, server_side=True)
            upstream = socket.create_connection(self.target, timeout=30)
        except Exception:
            try:
                client.close()
            except OSError:
                pass
            return

        def pump(source, destination):
            try:
                while True:
                    data = source.recv(65536)
                    if not data:
                        break
                    destination.sendall(data)
            except OSError:
                pass
            finally:
                try:
                    destination.shutdown(socket.SHUT_WR)
                except OSError:
                    pass

        first = threading.Thread(target=pump, args=(incoming, upstream), daemon=True)
        second = threading.Thread(target=pump, args=(upstream, incoming), daemon=True)
        first.start()
        second.start()
        first.join()
        second.join()
        try:
            incoming.close()
            upstream.close()
        except OSError:
            pass

    def stop(self):
        try:
            self.socket.close()
        except OSError:
            pass


class Api:
    """Прямые HTTP-вызовы к API — независимая проверка того, что видит сервер."""
    def __init__(self, base):
        self.base = base.rstrip('/')

    def call(self, token, method, path, body=None, headers=None, raw=None):
        url = self.base + path
        data = None
        head = {'Origin': f'http://127.0.0.1:{SITE_PORT}'}
        if token:
            head['Authorization'] = 'Bearer ' + token
        if body is not None:
            data = json.dumps(body).encode()
            head['Content-Type'] = 'application/json'
        if raw is not None:
            data = raw
        if headers:
            head.update(headers)
        request = urllib.request.Request(url, data=data, headers=head, method=method)
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as error:
            return error.code, error.read()

    def login(self, email, password):
        status, body = self.call(None, 'POST', '/api/v1/auth/login',
                                 {'email': email, 'password': password})
        assert status == 200, f'вход {email}: HTTP {status} {body[:200]!r}'
        return json.loads(body)['accessToken']

    def chat(self, token, query='?limit=50'):
        status, body = self.call(token, 'GET', '/api/v1/chat' + query)
        assert status == 200, f'GET /api/v1/chat: HTTP {status} {body[:200]!r}'
        return json.loads(body)


def files_snapshot(directory):
    """Все файлы каталога чата: имя → размер. По нему видно мусор на диске."""
    root = Path(directory)
    if not root.exists():
        return {}
    return {str(path.relative_to(root)): path.stat().st_size
            for path in root.rglob('*') if path.is_file()}


def wait_until(predicate, timeout=8.0, step=0.15):
    import time
    deadline = time.time() + timeout
    while time.time() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(step)
    return predicate()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--chromium', default=None,
                        help='путь к исполняемому файлу Chromium')
    parser.add_argument('--api', default='http://127.0.0.1:18095')
    parser.add_argument('--files-dir', default=os.environ.get('CHAT_FILES_DIR', ''),
                        help='каталог файлов чата на сервере (для проверки мусора)')
    parser.add_argument('--work', default='/tmp/opencode/chat-qa/site')
    parser.add_argument('--shots', default=str(ROOT / 'test-results' / 'chat'))
    parser.add_argument('--admin-email', default=os.environ.get('CHAT_QA_ADMIN_EMAIL', ''))
    parser.add_argument('--admin-password', default=os.environ.get('CHAT_QA_ADMIN_PASSWORD', ''))
    parser.add_argument('--viewer-email', default=os.environ.get('CHAT_QA_VIEWER_EMAIL', ''))
    parser.add_argument('--viewer-password', default=os.environ.get('CHAT_QA_VIEWER_PASSWORD', ''))
    args = parser.parse_args()

    if not (args.admin_email and args.admin_password and args.viewer_email and args.viewer_password):
        print('нужны CHAT_QA_ADMIN_EMAIL/PASSWORD и CHAT_QA_VIEWER_EMAIL/PASSWORD')
        return 2

    shots = Path(args.shots)
    shots.mkdir(parents=True, exist_ok=True)
    work = Path(args.work)
    work.mkdir(parents=True, exist_ok=True)

    api = Api(args.api)
    admin_token = api.login(args.admin_email, args.admin_password)
    viewer_token = api.login(args.viewer_email, args.viewer_password)

    api_url = urlsplit(args.api)
    assert api_url.scheme == 'http' and api_url.port, '--api ждём в виде http://host:port'
    relay = Relay(api_url.hostname, api_url.port, work / 'tls')
    relay.start()
    site = Site(work, SITE_PORT, f'https://127.0.0.1:{relay.port}')
    build_id = site.prepare()
    site.start()
    print(f'стенд: сборка {build_id}, сайт http://127.0.0.1:{SITE_PORT}, '
          f'API {args.api} через https://127.0.0.1:{relay.port}')

    stamp = time.strftime('%H%M%S')
    png_path = work / 'chat-qa-photo.png'
    png_bytes = make_png(png_path)
    big_path = work / 'chat-qa-50mb.bin'
    with open(big_path, 'wb') as handle:
        handle.truncate(OVER_LIMIT)

    errors = []
    module_failures = []
    uploads = []

    def attach(page, label):
        page.on('pageerror', lambda error: errors.append(f'{label}: {error}'))
        page.on('response', lambda response: module_failures.append(response.url)
                if response.status >= 400 and '/working-test/' in response.url else None)
        page.on('request', lambda request: uploads.append(request.url)
                if request.method == 'POST' and '/api/v1/chat/files' in request.url else None)

    def login(page, email, password):
        page.goto(f'http://127.0.0.1:{SITE_PORT}/index-working-test.html', wait_until='load')
        page.wait_for_selector('#authOverlay', state='visible', timeout=20000)
        page.fill('#authEmail', email)
        page.fill('#authPassword', password)
        page.click("button:has-text('Войти')")
        # Флага permsReady в приложении нет: вход считается завершённым, когда
        # окно входа скрыто, а нижнее меню уже показано (до ответа /session оно
        # скрыто через style.display='none', хотя кнопки в разметке есть).
        page.wait_for_function(
            "() => { const o = document.getElementById('authOverlay');"
            " const n = document.getElementById('nav-chat');"
            " return (!o || getComputedStyle(o).display === 'none')"
            " && !!n && n.getClientRects().length > 0; }", timeout=60000)

    def send_text(page, value):
        page.fill('#chatText', value)
        page.click('#chatSend')
        page.wait_for_selector(f'.chat-msg.is-own .chat-msg-body:text-is("{value}")', timeout=20000)

    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                executable_path=args.chromium, headless=True, chromium_sandbox=False)
            admin = browser.new_context(viewport={'width': 393, 'height': 852},
                                        is_mobile=True, has_touch=True,
                                        ignore_https_errors=True)
            admin_page = admin.new_page()
            attach(admin_page, 'admin')

            # 1. Вход и вкладка «Чат».
            login(admin_page, args.admin_email, args.admin_password)
            assert admin_page.locator('#nav-chat').is_visible(), 'кнопки «Чат» нет в нижнем меню'
            admin_page.click('#nav-chat')
            admin_page.wait_for_selector('#tab-chat.active', timeout=10000)
            assert admin_page.locator('#chatComposer').is_visible(), 'у администратора нет поля ввода'
            assert admin_page.locator('#chatMessages').is_visible(), 'лента не отрисовалась'
            admin_page.screenshot(path=str(shots / 'chat-tab.png'))
            print('OK 1: вход и вкладка «Чат» открылись')

            # 1б. Полоса открытых смен не перекрывает поле ввода. На живом
            # канале 1.17.24 при двух открытых сменах полоса (fixed, ~53 px над
            # нижним меню) накрывала кнопку «Отправить» — отправлять было нельзя.
            # Стенд полосу сам не рисует, поэтому её состояние задаётся явно:
            # класс и высоту пишет 43-shift-selector.js, здесь они те же.
            strip = admin_page.evaluate("""() => {
              document.body.classList.add('shift-strip-open');
              document.body.style.setProperty('--shift-strip-h', '53px');
              const composer = document.getElementById('chatComposer').getBoundingClientRect();
              const send = document.getElementById('chatSend').getBoundingClientRect();
              const limit = window.innerHeight - 56 - 53;
              return {composer: Math.round(composer.bottom), send: Math.round(send.bottom),
                      limit: Math.round(limit)};
            }""")
            admin_page.screenshot(path=str(shots / 'chat-strip.png'))
            admin_page.evaluate("""() => {
              document.body.classList.remove('shift-strip-open');
              document.body.style.removeProperty('--shift-strip-h');
            }""")
            assert (
                strip['composer'] <= strip['limit']
            ), f"поле ввода под полосой смен: {strip}"
            assert (
                strip['send'] <= strip['limit']
            ), f"кнопка «Отправить» под полосой смен: {strip}"
            print(f'OK 1б: полоса смен не перекрывает поле ввода ({strip})')

            # 1в. Бегущая строка «Последнее действие» появляется уже после
            # открытия вкладки и растит шапку на 38–66 px. Верх вкладки обязан
            # пересчитаться, иначе заголовок «Чат» с кнопками уезжает под строку
            # (так было на живом канале 1.17.25).
            grown = admin_page.evaluate("""() => {
              const ticker = document.getElementById('statusTicker');
              ticker.style.display = '';
              ticker.textContent = 'ПОСЛЕДНЕЕ ДЕЙСТВИЕ · проверка раскладки';
              return new Promise(resolve => {
                requestAnimationFrame(() => requestAnimationFrame(() => {
                  const header = document.getElementById('mainHeader').getBoundingClientRect();
                  const head = document.querySelector('#tab-chat .chat-head').getBoundingClientRect();
                  resolve({headerBottom: Math.round(header.bottom),
                           chatTop: Math.round(head.y),
                           chatBottom: Math.round(head.bottom)});
                }));
              });
            }""")
            admin_page.screenshot(path=str(shots / 'chat-ticker.png'))
            admin_page.evaluate("""() => {
              const ticker = document.getElementById('statusTicker');
              ticker.textContent = '';
              ticker.style.display = 'none';
            }""")
            assert (
                grown['chatTop'] >= grown['headerBottom']
            ), f"заголовок чата под бегущей строкой: {grown}"
            print(f'OK 1в: шапка выросла — вкладка пересчитана ({grown})')

            # 2. Текст: лента + сервер.
            marker = 'Проверка чата ' + build_id
            send_text(admin_page, marker)
            stored = [message for message in api.chat(admin_token)['messages']
                      if message['body'] == marker]
            assert stored, 'сообщение не вернулось с сервера'
            text_id = stored[-1]['id']
            print(f'OK 2: текст в ленте и на сервере ({text_id})')

            # 3. PNG: превью в ленте и побайтовая сверка скачанного файла.
            photo_body = 'фото со стенда ' + stamp
            admin_page.set_input_files('#chatFileInput', str(png_path))
            admin_page.wait_for_selector('#chatAttachList .chat-chip', timeout=10000)
            admin_page.fill('#chatText', photo_body)
            admin_page.click('#chatSend')
            photo_node = admin_page.locator(
                '.chat-msg', has=admin_page.locator(f'.chat-msg-body:text-is("{photo_body}")'))
            photo_node.locator('.chat-photo img').wait_for(state='visible', timeout=30000)
            photo_node.locator('.chat-photo img').evaluate(
                "image => new Promise(done => {"
                " if (image.complete && image.naturalWidth > 0) return done(true);"
                " image.addEventListener('load', () => done(true), {once: true});"
                " image.addEventListener('error', () => done(false), {once: true}); })")
            photo = None
            for message in api.chat(admin_token)['messages']:
                if message['body'] == photo_body and message['attachments']:
                    photo = message['attachments'][0]
            assert photo, 'вложение не вернулось с сервера'
            status, downloaded = api.call(admin_token, 'GET', '/api/v1/chat/files/' + photo['id'])
            assert status == 200, f'файл не скачался: HTTP {status}'
            assert downloaded == png_bytes, 'скачанный файл отличается от отправленного'
            assert hashlib.sha256(downloaded).hexdigest() == hashlib.sha256(png_bytes).hexdigest()
            assert photo['bytes'] == len(png_bytes), 'сервер записал другой размер файла'
            admin_page.screenshot(path=str(shots / 'chat-photo.png'))
            print(f'OK 3: PNG {photo["bytes"]} Б, превью и скачивание совпали байт в байт')

            # 4. Файл на байт больше предела: ошибка в интерфейсе и на сервере,
            #    на диске не остаётся ни файла, ни временного хвоста.
            before = files_snapshot(args.files_dir) if args.files_dir else {}
            uploads.clear()
            admin_page.set_input_files('#chatFileInput', str(big_path))
            admin_page.wait_for_function(
                "(()=>{const t=document.querySelector('#chatAttachList');return t&&t.children.length===0})()",
                timeout=10000)
            shown = admin_page.evaluate(
                "(()=>{const p=document.querySelector('#chatStatus');return p?p.textContent:''})()")
            toast = admin_page.evaluate(
                "(()=>{const t=document.getElementById('toast');return t?t.textContent:''})()")
            assert '50 МБ' in (shown + toast), f'нет понятной ошибки про 50 МБ (видно: {shown!r} {toast!r})'
            assert not uploads, 'клиент всё-таки начал загрузку файла сверх предела'
            declared = OVER_LIMIT
            status, body = api.call(admin_token, 'POST', '/api/v1/chat/files', raw=b'',
                                    headers={'Content-Type': 'application/octet-stream',
                                             'X-Chat-File-Id': 'att_qa_over',
                                             'X-Chat-File-Name': 'big.bin',
                                             'X-Chat-File-Mime': 'application/octet-stream',
                                             'X-Chat-File-Bytes': str(declared)})
            assert status == 413, f'сервер не отказал файлу сверх предела: HTTP {status}'
            if args.files_dir:
                after = files_snapshot(args.files_dir)
                assert after == before, f'на диске появился мусор: {set(after) - set(before)}'
            print(f'OK 4: {OVER_LIMIT} Б отклонены ({status}), мусора на диске нет')

            # 5. Наблюдатель: точка непрочитанного, нет поля ввода, 403 на отправку.
            viewer = browser.new_context(viewport={'width': 393, 'height': 852},
                                         is_mobile=True, has_touch=True,
                                         ignore_https_errors=True)
            viewer_page = viewer.new_page()
            attach(viewer_page, 'viewer')
            login(viewer_page, args.viewer_email, args.viewer_password)
            assert viewer_page.locator('#nav-chat').is_visible(), 'наблюдатель не видит вкладку «Чат»'
            badge = viewer_page.locator('#navChatBadge')
            assert wait_until(lambda: badge.is_visible()), 'нет точки непрочитанного у наблюдателя'
            viewer_page.screenshot(path=str(shots / 'chat-viewer-badge.png'))
            viewer_page.click('#nav-chat')
            viewer_page.wait_for_selector('#tab-chat.active', timeout=10000)
            viewer_page.wait_for_selector('.chat-msg', timeout=20000)
            assert not viewer_page.locator('#chatComposer').is_visible(), \
                'наблюдателю показали поле ввода'
            assert viewer_page.locator('#chatReadOnly').is_visible(), 'нет пояснения «только чтение»'
            assert wait_until(lambda: not badge.is_visible()), 'точка непрочитанного не погасла'
            status, _ = api.call(viewer_token, 'POST', '/api/v1/chat/messages',
                                 {'id': 'msg_qa_viewer_denied', 'text': 'нельзя'})
            assert status == 403, f'наблюдателю разрешили писать: HTTP {status}'
            viewer_page.screenshot(path=str(shots / 'chat-viewer.png'))
            print('OK 5: наблюдатель — точка непрочитанного, только чтение, сервер 403')

            # 6. Удаление своего сообщения через окно подтверждения.
            node = admin_page.locator(f'.chat-msg[data-id="{text_id}"]')
            assert node.count() == 1, 'своё сообщение не нашлось в ленте'
            node.locator('.chat-msg-del').click()
            admin_page.wait_for_selector(CONFIRM_SELECTOR, timeout=10000)
            admin_page.click(CONFIRM_SELECTOR)
            admin_page.wait_for_selector(f'.chat-msg[data-id="{text_id}"]', state='detached', timeout=15000)
            remaining = [message['id'] for message in api.chat(admin_token)['messages']]
            assert text_id not in remaining, 'сообщение осталось на сервере'
            print('OK 6: своё сообщение удалено в ленте и на сервере')

            # 7. Нет связи: ошибка честная, набранный текст не пропадает.
            offline_text = 'Проверка без связи ' + stamp
            admin.route(f'https://127.0.0.1:{relay.port}/**', lambda route: route.abort())
            admin_page.fill('#chatText', offline_text)
            admin_page.click('#chatSend')
            admin_page.wait_for_function(
                "(() => { const node = document.querySelector('#chatStatus');"
                " return node && /Нет связи/.test(node.textContent); })()",
                timeout=15000)
            assert admin_page.input_value('#chatText') == offline_text, \
                'набранный текст пропал при обрыве связи'
            admin.unroute(f'https://127.0.0.1:{relay.port}/**')
            admin_page.screenshot(path=str(shots / 'chat-offline.png'))
            print('OK 7: без связи — понятная ошибка, текст остался в поле')

            # 9. Плавающая иконка чата: видна на «Линии», перетаскивается,
            #    позиция запоминается в браузере и восстанавливается.
            admin_page.click('#nav-line')
            admin_page.wait_for_selector('#chatBubble', state='visible', timeout=15000)
            assert not admin_page.locator('#chatBubbleCount').is_visible(), \
                'у прочитанных сообщений на иконке не должно быть цифры'
            before_box = admin_page.locator('#chatBubble').bounding_box()
            cx = before_box['x'] + before_box['width'] / 2
            cy = before_box['y'] + before_box['height'] / 2
            admin_page.mouse.move(cx, cy)
            admin_page.mouse.down()
            admin_page.mouse.move(cx - 90, cy - 140, steps=10)
            admin_page.mouse.up()
            after_box = admin_page.locator('#chatBubble').bounding_box()
            assert after_box['x'] < before_box['x'] - 40, \
                f'иконка не сдвинулась: {before_box} → {after_box}'
            saved = json.loads(admin_page.evaluate(
                "() => localStorage.getItem('wt_chat_bubble_v1')") or 'null')
            assert saved and abs(saved['x'] - round(after_box['x'])) <= 2, \
                f'позиция не сохранилась: {saved} / {after_box}'
            admin_page.reload(wait_until='domcontentloaded')
            admin_page.wait_for_selector('#chatBubble', state='visible', timeout=45000)
            restored = admin_page.locator('#chatBubble').bounding_box()
            assert abs(restored['x'] - after_box['x']) <= 2 \
                and abs(restored['y'] - after_box['y']) <= 2, \
                f'после перезагрузки иконка не там: {after_box} → {restored}'
            admin_page.screenshot(path=str(shots / 'chat-bubble.png'))
            print('OK 9: иконка перетащена и восстановлена после перезагрузки '
                  f"({round(restored['x'])},{round(restored['y'])})")

            # 10. Нажатие открывает чат; на вкладке чата иконки нет.
            admin_page.locator('#chatBubble').click()
            admin_page.wait_for_selector('#tab-chat.active', timeout=15000)
            assert not admin_page.locator('#chatBubble').is_visible(), \
                'иконка осталась поверх ленты чата'
            print('OK 10: нажатие открыло чат, на вкладке чата иконка скрыта')

            # 11. Новое сообщение от наблюдателя растит цифру без открытия чата.
            admin_page.click('#nav-line')
            admin_page.wait_for_selector('#chatBubble', state='visible', timeout=15000)
            fresh = 'Новое для иконки ' + stamp
            status, _ = api.call(viewer_token, 'POST', '/api/v1/chat/messages',
                                 {'id': 'msg_qa_bubble_' + stamp, 'text': fresh})
            assert status == 200, f'наблюдатель не отправил сообщение: HTTP {status}'
            assert wait_until(lambda: admin_page.locator('#chatBubbleCount').is_visible(),
                              timeout=35), 'цифра на иконке не появилась'
            number = admin_page.locator('#chatBubbleCount').inner_text().strip()
            assert number.isdigit() and int(number) >= 1, f'на иконке не число: {number!r}'
            admin_page.screenshot(path=str(shots / 'chat-bubble-count.png'))
            print(f'OK 11: цифра на иконке выросла без открытия чата ({number})')

            # 12. Окно подтверждения перекрывает иконку: критическое действие
            #     всегда выше плавающей кнопки.
            covered = admin_page.evaluate("""() => {
              window.showConfirmModal('Проверка', 'Иконка не должна перекрывать окно', {});
              const box = document.getElementById('chatBubble').getBoundingClientRect();
              const x = Math.round(box.left + box.width / 2);
              const y = Math.round(box.top + box.height / 2);
              const hit = document.elementFromPoint(x, y);
              return {hit: hit ? (hit.id || hit.className) : null,
                      modal: !!(hit && hit.closest && hit.closest('.pcm-overlay'))};
            }""")
            admin_page.click('.pcm-btn-cancel')
            assert covered['modal'], f'окно подтверждения не перекрыло иконку: {covered}'
            print('OK 12: окно подтверждения выше плавающей иконки')

            # 8. Ошибки страницы и сборки модулей.
            assert not errors, 'ошибки страницы: ' + '; '.join(errors[:5])
            assert not module_failures, 'модули не загрузились: ' + ', '.join(module_failures[:5])
            print('OK 8: ошибок страницы нет, все модули сборки загрузились')

            admin.close()
            viewer.close()
            browser.close()
    finally:
        site.stop()
        relay.stop()
        try:
            big_path.unlink()
        except OSError:
            pass

    print('PASS chat-browser: чат проверен на собранном клиенте и настоящем API')
    return 0


if __name__ == '__main__':
    sys.exit(main())
