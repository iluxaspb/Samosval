#!/usr/bin/env python3
"""Аудит 106, пункт 34: вход с клавиатуры, ожидание и доступное сообщение.

Проверяется настоящий Chromium (только headless=True, без DISPLAY и
WAYLAND_DISPLAY; окна запрещены) на синтетической локальной форме входа.
Сервер только местный (127.0.0.1), все остальные запросы обрываются и
учитываются; реальные учётные данные, БД, сеть и сборка не используются.

Что доказывается:
  * Enter в поле пароля и в поле почты вызывает тот же обработчик, что кнопка
    «Войти»: ровно один POST /api/v1/auth/login с введёнными значениями;
  * Enter не срабатывает в блоке восстановления (#wtRecoveryBlock),
    на кнопке «Регистрация» (она запускает регистрацию, не вход), при
    составном символе (isComposing/keyCode 229) и вне полей входа;
  * у полей есть доступные имена (связанные label), порядок Tab:
    почта → пароль → «Войти» → «Регистрация»;
  * пустые поля — прежний русский текст «Укажите почту и пароль.» и 0 отправок;
  * пока местный ответ удерживается, кнопка «Войти» недоступна (disabled и
    aria-busy), видна подпись ожидания и сообщение «⏳ Вход...» вне кнопки;
    повторный клик и Enter во время ожидания дают ровно один запрос (защита
    wtAuthBusy существовала и до правки — проверяется отдельным контролем);
  * после ответа (ошибка сервера, обрыв связи, успех, ожидание одобрения)
    состояние ожидания снимается, кнопка снова доступна и подписана «Войти»;
  * ошибка сервера берётся из WT_AUTH_ERRORS («Неверная почта или пароль.»),
    сетевой обрыв — «Нет связи с сервером Ubuntu. Проверьте интернет и
    повторите.»; #authError объявляется (role="alert"/aria-live="assertive")
    и связан с полями через aria-describedby; повтор после ошибки работает;
  * пароль очищается только при успехе; ошибка его сохраняет;
  * успешный вход скрывает окно входа, ожидание одобрения показывает
    #pendingScreen; форма регистрации (тексты, занятость, одна отправка)
    не сломана;
  * разметка совместима с прежними селекторами
    #authOverlay button[onclick="handleLogin()"] и #registerBtn;
  * экран входа не сломан на 320/360/393×852/430: нет горизонтальной
    прокрутки, карточка и поля в экране, кнопки не перекрыты;
  * 0 pageerror, 0 ошибок консоли/модулей, 0 внешних запросов и 0 лишних
    сорванных локальных запросов.

Режимы:
  * --source (по умолчанию) — страница собирается в памяти из shell.html и
    актуальных исходников modules.json (CSS и скрипты inline);
  * --built — собранная страница как есть (без подмен);
  * --headless — без окна (режим всегда headless=True; окна запрещены);
  * --shots <каталог> — снимки без данных и report.json запуска.

Запуск:
  env -u DISPLAY -u WAYLAND_DISPLAY PATH=/home/iluxa/.hermes/tools/node-26.12.1-linux-x64/bin:$PATH \
    PLAYWRIGHT_NODEJS_PATH=/home/iluxa/.hermes/tools/node-26.12.1-linux-x64/bin/node \
    python3 tests/global/login-enter-browser.py --source --headless --shots <каталог>
Код возврата: 0 — все проверки прошли, 1 — есть провалы.
"""
import argparse
import hashlib
import http.server
import json
import os
import threading
import time
import urllib.parse
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "working-test"
SOURCE = APP / "source"
PAGE_PATH = "/index-working-test.html"
AUTH_PATHS = ("/api/v1/auth/login", "/api/v1/auth/register")
TEST_EMAIL = "p34-form@example.test"
TEST_PASSWORD = "local-form-pass-34"
TEST_RESET_PASSWORD = "local-reset-pass-34"
WIDTHS = ((320, 852), (360, 852), (393, 852), (430, 852))
NAS_STUB_MODULE = (
    "export class NasClientError extends Error {}\n"
    "export function createNasClient() {\n"
    "  const base = {\n"
    "    uid: 'p34_user',\n"
    "    workspaceId: 'main_workspace',\n"
    "    subscribeLine: () => () => {},\n"
    "    writeAuthorityPresence: () => Promise.resolve({outcome: 'confirmed', phones: 1}),\n"
    "    probe: () => new Promise(() => {})\n"
    "  };\n"
    "  return new Proxy(base, {\n"
    "    get(target, prop) {\n"
    "      if (prop in target) return target[prop];\n"
    "      if (prop === 'requestV2') return undefined;\n"
    "      return () => new Promise(() => {});\n"
    "    }\n"
    "  });\n"
    "}\n"
)


def sha_text(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def source_page():
    """shell.html с актуальными исходниками modules.json (без записи файлов)."""
    html = (SOURCE / "shell.html").read_text(encoding="utf-8")
    spec = json.loads((APP / "modules.json").read_text(encoding="utf-8"))
    digests = []
    for module in spec.get("modules", []):
        if "parts" in module:
            raise SystemExit("modules.json содержит parts — личная подмена не поддерживает")
        name = module.get("name")
        if not name:
            raise SystemExit("в modules.json модуль без имени")
        code = "".join((SOURCE / p).read_text(encoding="utf-8") for p in module.get("sources", []))
        attrs = module.get("attributes", "")
        if module.get("kind") == "style":
            if "</style" in code.lower():
                raise SystemExit("в %s есть </style — inline-подмена невозможна" % name)
            tag = "<style%s>\n%s\n</style>" % (attrs, code)
        elif module.get("kind") == "script":
            if "</script" in code.lower():
                raise SystemExit("в %s есть </script — inline-подмена невозможна" % name)
            tag = "<script%s>\n%s\n</script>" % (attrs, code)
        else:
            raise SystemExit("неизвестный вид модуля: %r" % module.get("kind"))
        placeholder = "<!-- TEST-MODULE:%s -->" % name
        if html.count(placeholder) != 1:
            raise SystemExit("в shell.html ожидался ровно один %s" % placeholder)
        html = html.replace(placeholder, tag)
        raw = code.encode("utf-8")
        digests.append({"name": name, "sha256": hashlib.sha256(raw).hexdigest(),
                        "bytes": len(raw), "sources": list(module.get("sources", []))})
    shell_sha = hashlib.sha256((SOURCE / "shell.html").read_bytes()).hexdigest()
    auth_path = SOURCE / "core" / "05-authentication.js"
    auth_sha = hashlib.sha256(auth_path.read_bytes()).hexdigest()
    return html, digests, shell_sha, auth_sha


def make_handler(page_override=None):
    class Handler(http.server.SimpleHTTPRequestHandler):
        extensions_map = {
            **http.server.SimpleHTTPRequestHandler.extensions_map,
            ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
            ".json": "application/json", ".html": "text/html; charset=utf-8",
            ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json",
        }

        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

        def do_GET(self):
            path, _, query = self.path.partition("?")
            if page_override is not None and path == PAGE_PATH and "src=1" in query:
                body = page_override.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            super().do_GET()

    return Handler


def check(failures, name, ok, message=""):
    if not ok:
        text = name + (": " + message if message else "")
        failures.append(text)
        print("  FAIL:", text, flush=True)


def wait_until(page, predicate, timeout_ms=2500, step_ms=40):
    deadline = time.time() + timeout_ms / 1000.0
    while True:
        value = predicate()
        if value:
            return value
        if time.time() >= deadline:
            return value
        page.wait_for_timeout(step_ms)


class AuthRun:
    def __init__(self, browser, base_url, page_url, failures, shots):
        self.browser = browser
        self.base_url = base_url
        self.origin = base_url
        self.port = urllib.parse.urlsplit(base_url).port
        self.page_url = page_url
        self.failures = failures
        self.shots = shots
        self.page_errors = []
        self.console_errors = []
        self.expected_console = []
        self.external_requests = []
        self.failed_local = []
        self.expected_failed = []
        self.api_requests = []
        self.auth_requests = []
        self.bad_auth = []
        self.contexts = []
        self.label_seq = 0

    def check(self, name, ok, message=""):
        check(self.failures, name, ok, message)

    def _fulfill_auth(self, route_obj, plan, kind, record):
        mode = plan.get(kind, "error")
        body = record.get("body") if isinstance(record.get("body"), dict) else {}
        email = body.get("email") if isinstance(body.get("email"), str) else TEST_EMAIL
        if mode == "error":
            code = plan.get(kind + "_code", "invalid-credentials")
            status = 401 if code == "invalid-credentials" else 400
            route_obj.fulfill(status=status, content_type="application/json",
                              body=json.dumps({"error": code}))
        elif mode == "network":
            route_obj.abort("failed")
        elif mode == "success":
            profile = {"uid": "p34_user", "email": email, "nickname": "Проверка 34",
                       "role": "admin", "status": "active", "revision": 1}
            route_obj.fulfill(status=200, content_type="application/json", body=json.dumps({
                "profile": profile,
                "accessToken": "local-access-token-34",
                "refreshToken": "local-refresh-token-34",
                "expiresAt": int(time.time() * 1000) + 3600000,
            }))
        elif mode in ("pending", "register-pending"):
            profile = {"uid": "p34_pending", "email": email, "nickname": "Ожидание 34",
                       "role": "viewer", "status": "pending", "revision": 1}
            route_obj.fulfill(status=200, content_type="application/json",
                              body=json.dumps({"pending": True, "profile": profile}))
        else:
            route_obj.fulfill(status=500, content_type="application/json",
                              body=json.dumps({"error": "server-error"}))

    def release_held(self, cs):
        held = cs["held"]
        cs["held"] = []
        for item in held:
            self._fulfill_auth(item["route"], cs["plan"], item["kind"], item["record"])

    def new_page(self, width, height):
        self.label_seq += 1
        label = "ctx%d-%dx%d" % (self.label_seq, width, height)
        context = self.browser.new_context(
            viewport={"width": width, "height": height},
            device_scale_factor=1, is_mobile=True, has_touch=True,
            service_workers="block")
        self.contexts.append(context)
        cs = {
            "label": label,
            "plan": {"login": "error", "register": "register-pending",
                     "hold_login": False, "hold_register": False},
            "auth_requests": [], "held": [], "bad_auth": [],
        }
        port = self.port

        def route_all(route_obj):
            req = route_obj.request
            url = req.url
            parts = urllib.parse.urlsplit(url)
            if parts.scheme in ("data", "blob"):
                route_obj.continue_()
                return
            own = (parts.scheme == "http" and parts.hostname == "127.0.0.1"
                   and parts.port == port)
            if not own:
                self.external_requests.append({"label": label, "url": url[:200],
                                               "method": req.method})
                route_obj.abort("blockedbyclient")
                return
            path = parts.path
            method = req.method
            if (method == "GET" and parts.query == ""
                    and path == "/working-test/synology/session-client.mjs"):
                # После успешного входа приложение поднимает NAS-рантайм.
                # Настоящий клиент требует https и внешний сервер, которых в
                # локальной проверке формы нет; заглушка отдаётся только на
                # точный GET этого модуля и не меняет ни вход, ни его запрос.
                route_obj.fulfill(status=200, content_type="text/javascript",
                                  body=NAS_STUB_MODULE)
                return
            if path in AUTH_PATHS:
                if method != "POST":
                    self.bad_auth.append({"label": label, "method": method, "path": path})
                    route_obj.fulfill(status=405, content_type="application/json",
                                      body=json.dumps({"error": "method-not-allowed"}))
                    return
                try:
                    payload = json.loads(req.post_data or "{}")
                except Exception:
                    payload = None
                record = {"method": method, "path": path, "query": parts.query,
                          "body": payload}
                cs["auth_requests"].append(record)
                self.auth_requests.append({"label": label, "method": method,
                                           "path": path, "query": parts.query})
                kind = "login" if path.endswith("/login") else "register"
                if cs["plan"].get("hold_" + kind):
                    cs["held"].append({"route": route_obj, "record": record, "kind": kind})
                    return
                self._fulfill_auth(route_obj, cs["plan"], kind, record)
                return
            if path.startswith("/api/") or path == "/version.json":
                self.api_requests.append({"label": label, "method": method, "path": path})
                if path == "/version.json":
                    body = json.dumps({"version": "1.17.107", "build": "0000000000000000"})
                else:
                    body = '{"ok":true}'
                route_obj.fulfill(status=200, content_type="application/json", body=body)
                return
            route_obj.continue_()

        context.route("**/*", route_all)
        page = context.new_page()

        def on_console(msg):
            if msg.type != "error":
                return
            text = msg.text
            # Ожидаемой считается только ошибка ресурса на намеренный отказ
            # местной заглушки: точный свой origin, точный путь входа или
            # регистрации, заданный сценарием метод/режим и статус. Всё
            # остальное (модули, прочие адреса, не тот статус) — ошибка.
            loc = (msg.location or {}).get("url") or ""
            lp = urllib.parse.urlsplit(loc)
            own_loc = (lp.scheme == "http" and lp.hostname == "127.0.0.1"
                       and lp.port == port)
            kind = None
            if lp.path == "/api/v1/auth/login":
                kind = "login"
            elif lp.path == "/api/v1/auth/register":
                kind = "register"
            expected = False
            if own_loc and kind:
                mode = cs["plan"].get(kind)
                if mode == "error":
                    code = cs["plan"].get(kind + "_code", "invalid-credentials")
                    status = 401 if code == "invalid-credentials" else 400
                    expected = ("Failed to load resource: the server responded with "
                                "a status of %d" % status) in text
                elif mode == "network":
                    expected = "Failed to load resource: net::ERR_FAILED" in text
            if expected:
                self.expected_console.append({"label": label, "path": lp.path,
                                              "text": text[:300]})
            else:
                self.console_errors.append({"label": label, "url": loc[:200],
                                            "text": text[:300]})

        def on_failed(req):
            parts = urllib.parse.urlsplit(req.url)
            if parts.path in AUTH_PATHS:
                kind = "login" if parts.path.endswith("/login") else "register"
                if cs["plan"].get(kind) == "network":
                    self.expected_failed.append({"label": label, "method": req.method,
                                                 "path": parts.path})
                    return
            self.failed_local.append({"label": label, "url": req.url[:200],
                                      "method": req.method})

        page.on("pageerror", lambda e: self.page_errors.append(
            {"label": label, "text": str(e)[:300]}))
        page.on("console", on_console)
        page.on("requestfailed", on_failed)
        page.goto(self.page_url, wait_until="domcontentloaded")
        page.wait_for_function(
            "() => typeof window.handleLogin === 'function'"
            " && typeof window.wtShowPasswordRecovery === 'function'"
            " && !!document.getElementById('authOverlay')"
            " && getComputedStyle(document.getElementById('authOverlay')).display !== 'none'",
            timeout=15000)
        base = page.evaluate("""() => {
          window.nasApiBase = () => location.origin;
          return typeof wtAuthBase === 'function' ? wtAuthBase() : null;
        }""")
        self.check("старт/%s/местный API" % label, base == self.origin,
                   "wtAuthBase()=%r, ожидался %r" % (base, self.origin))
        page.wait_for_timeout(120)
        return context, page, cs

    def state(self, page):
        return page.evaluate("""() => {
          const btn = document.querySelector('#authOverlay button[onclick="handleLogin()"]');
          const reg = document.getElementById('registerBtn');
          const err = document.getElementById('authError');
          const email = document.getElementById('authEmail');
          const pass = document.getElementById('authPassword');
          const overlay = document.getElementById('authOverlay');
          const pending = document.getElementById('pendingScreen');
          const active = document.activeElement;
          const vis = el => {
            if (!el) return false;
            const cs = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return cs.display !== 'none' && cs.visibility !== 'hidden'
              && r.width > 0 && r.height > 0;
          };
          const rect = el => {
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return {x: r.x, y: r.y, w: r.width, h: r.height, left: r.left, top: r.top,
                    right: r.right, bottom: r.bottom};
          };
          return {
            url: location.href,
            innerWidth: window.innerWidth,
            scrollWidth: document.documentElement.scrollWidth,
            overlayDisplay: overlay ? getComputedStyle(overlay).display : null,
            overlayVisible: vis(overlay),
            pendingDisplay: pending ? getComputedStyle(pending).display : null,
            pendingText: (document.getElementById('registrationStatusText') || {}).textContent || '',
            btnPresent: !!btn,
            btnText: btn ? btn.textContent.trim() : null,
            btnDisabled: btn ? btn.disabled === true : null,
            btnAriaDisabled: btn ? btn.getAttribute('aria-disabled') : null,
            btnAriaBusy: btn ? btn.getAttribute('aria-busy') : null,
            btnRect: rect(btn),
            regPresent: !!reg,
            regText: reg ? reg.textContent.trim() : null,
            regDisabled: reg ? reg.disabled === true : null,
            regRect: rect(reg),
            errPresent: !!err,
            errText: err ? err.textContent : null,
            errRole: err ? err.getAttribute('role') : null,
            errAriaLive: err ? err.getAttribute('aria-live') : null,
            errVisible: vis(err),
            errRect: rect(err),
            errInsideButton: !!(err && btn && btn.contains(err)),
            emailPresent: !!email,
            emailLabel: email ? (email.getAttribute('aria-label') || '') : '',
            emailLabels: email ? [...(email.labels || [])].map(l => l.textContent.trim()) : [],
            emailDescribedby: email ? (email.getAttribute('aria-describedby') || '') : '',
            emailRect: rect(email),
            emailEmpty: email ? email.value === '' : null,
            passPresent: !!pass,
            passLabel: pass ? (pass.getAttribute('aria-label') || '') : '',
            passLabels: pass ? [...(pass.labels || [])].map(l => l.textContent.trim()) : [],
            passDescribedby: pass ? (pass.getAttribute('aria-describedby') || '') : '',
            passRect: rect(pass),
            passEmpty: pass ? pass.value === '' : null,
            activeId: active ? active.id : null,
            activeTag: active ? active.tagName : null,
            activeOnclick: active && active.getAttribute ? active.getAttribute('onclick') : null,
            cardRect: rect(document.querySelector('#authOverlay .auth-card')),
            titleRect: rect(document.querySelector('#authOverlay .auth-title')),
          };
        }""")

    def accessible_error(self, st):
        return st.get("errRole") == "alert" or st.get("errAriaLive") == "assertive"

    def busy_shown(self, st):
        disabled = st.get("btnDisabled") is True or st.get("btnAriaDisabled") == "true"
        busy = st.get("btnAriaBusy") == "true"
        label_changed = st.get("btnText") not in (None, "Войти")
        status_wait = "Вход" in (st.get("errText") or "")
        return disabled and (busy or label_changed) and status_wait

    def busy_cleared(self, st):
        return (st.get("btnDisabled") is not True
                and st.get("btnAriaDisabled") != "true"
                and st.get("btnAriaBusy") != "true"
                and st.get("btnText") == "Войти")

    def snap(self, page, name):
        if self.shots:
            page.screenshot(path=str(self.shots / name), full_page=False)

    def body_matches(self, record, expected_email, expected_password):
        body = record.get("body")
        return (isinstance(body, dict) and body.get("email") == expected_email
                and body.get("password") == expected_password
                and isinstance(body.get("device"), dict))

    def fill(self, page, email, password):
        page.locator("#authEmail").fill(email)
        page.locator("#authPassword").fill(password)

    def login_btn(self, page):
        return page.locator('#authOverlay button[onclick="handleLogin()"]')


def scenario_start(run):
    ctx, page, cs = run.new_page(393, 852)
    st = run.state(page)
    run.check("A/окно входа видно", st["overlayVisible"] and st["overlayDisplay"] == "flex",
              "display=%r" % st["overlayDisplay"])
    run.check("A/селектор кнопки Войти сохранён", st["btnPresent"] and st["btnText"] == "Войти")
    run.check("A/кнопка Регистрация сохранена", st["regPresent"] and st["regText"] == "Регистрация")
    run.check("A/поля и область ошибки на месте",
              st["emailPresent"] and st["passPresent"] and st["errPresent"])
    run.check("A/имя поля почты доступно",
              any("Email" in x for x in st["emailLabels"]) or "Email" in st["emailLabel"],
              "labels=%r aria-label=%r" % (st["emailLabels"], st["emailLabel"]))
    run.check("A/имя поля пароля доступно",
              any("Пароль" in x for x in st["passLabels"]) or "Пароль" in st["passLabel"],
              "labels=%r aria-label=%r" % (st["passLabels"], st["passLabel"]))
    run.check("A/ошибка объявляется", run.accessible_error(st),
              "role=%r aria-live=%r" % (st["errRole"], st["errAriaLive"]))
    run.check("A/поля связаны с сообщением",
              "authError" in st["emailDescribedby"] and "authError" in st["passDescribedby"],
              "email=%r pass=%r" % (st["emailDescribedby"], st["passDescribedby"]))
    # Порядок Tab: почта → пароль → «Войти» → «Регистрация».
    page.locator("#authEmail").focus()
    order = []
    for _ in range(3):
        page.keyboard.press("Tab")
        st2 = run.state(page)
        order.append((st2["activeId"], st2["activeTag"], st2["activeOnclick"]))
    run.check("A/Tab: почта→пароль→Войти→Регистрация",
              order[0][0] == "authPassword"
              and order[1][2] == "handleLogin()"
              and order[2][0] == "registerBtn",
              "порядок=%r" % (order,))
    run.check("A/адрес без данных", st["url"] == run.page_url, st["url"])
    run.snap(page, "01-auth-start-393x852.png")
    ctx.close()


def scenario_empty(run):
    ctx, page, cs = run.new_page(393, 852)
    page.locator("#authPassword").focus()
    page.keyboard.press("Enter")
    page.wait_for_timeout(150)
    st = run.state(page)
    run.check("B/Enter с пустыми полями: 0 запросов", len(cs["auth_requests"]) == 0,
              "запросов=%d" % len(cs["auth_requests"]))
    run.check("B/Enter с пустыми полями: текст",
              st["errText"] == "Укажите почту и пароль.", "текст=%r" % st["errText"])
    run.check("B/Enter с пустыми полями: сообщение объявлено и видно",
              st["errVisible"] and run.accessible_error(st))
    run.check("B/Enter с пустыми полями: кнопка активна", run.busy_cleared(st),
              "disabled=%r aria-busy=%r text=%r" % (
                  st["btnDisabled"], st["btnAriaBusy"], st["btnText"]))
    run.login_btn(page).click()
    page.wait_for_timeout(120)
    st = run.state(page)
    run.check("B/клик с пустыми полями: 0 запросов и тот же текст",
              len(cs["auth_requests"]) == 0 and st["errText"] == "Укажите почту и пароль.",
              "запросов=%d текст=%r" % (len(cs["auth_requests"]), st["errText"]))
    run.snap(page, "02-auth-empty-error.png")
    ctx.close()


def scenario_enter_password(run):
    ctx, page, cs = run.new_page(393, 852)
    cs["plan"]["login"] = "error"
    run.fill(page, TEST_EMAIL, TEST_PASSWORD)
    page.locator("#authPassword").focus()
    page.keyboard.press("Enter")
    wait_until(page, lambda: len(cs["auth_requests"]) >= 1, timeout_ms=1200)
    wait_until(page, lambda: run.state(page)["errText"] == "Неверная почта или пароль.",
               timeout_ms=1500)
    st = run.state(page)
    req = cs["auth_requests"][0] if cs["auth_requests"] else None
    run.check("C/Enter в пароле: ровно один POST входа",
              len(cs["auth_requests"]) == 1 and req is not None
              and req["method"] == "POST" and req["path"] == "/api/v1/auth/login"
              and req["query"] == "",
              "запросов=%d" % len(cs["auth_requests"]))
    run.check("C/Enter в пароле: переданы введённые значения",
              req is not None and run.body_matches(req, TEST_EMAIL, TEST_PASSWORD),
              "состав запроса не совпал")
    run.check("C/Enter в пароле: ошибка из WT_AUTH_ERRORS",
              st["errText"] == "Неверная почта или пароль.", "текст=%r" % st["errText"])
    run.check("C/Enter в пароле: ошибка объявлена и видна",
              st["errVisible"] and run.accessible_error(st),
              "role=%r aria-live=%r" % (st["errRole"], st["errAriaLive"]))
    run.check("C/Enter в пароле: ожидание снято, кнопка снова активна",
              run.busy_cleared(st), "disabled=%r aria-busy=%r text=%r" % (
                  st["btnDisabled"], st["btnAriaBusy"], st["btnText"]))
    run.check("C/ошибка сохраняет пароль", st["passEmpty"] is False)
    run.check("C/окно входа осталось, адрес без данных",
              st["overlayVisible"] and st["url"] == run.page_url)
    # Повтор после ошибки тем же путём, что и кнопка «Войти»: тот же запрос и исход.
    first = dict(req) if req else None
    run.login_btn(page).click()
    wait_until(page, lambda: len(cs["auth_requests"]) >= 2, timeout_ms=1200)
    wait_until(page, lambda: run.busy_cleared(run.state(page)), timeout_ms=1500)
    st2 = run.state(page)
    second = cs["auth_requests"][1] if len(cs["auth_requests"]) > 1 else None
    run.check("C/повтор после ошибки: второй запрос",
              len(cs["auth_requests"]) == 2 and second is not None,
              "запросов=%d" % len(cs["auth_requests"]))
    run.check("C/кнопка «Войти» ведёт в тот же обработчик",
              first is not None and second is not None
              and first["method"] == second["method"] == "POST"
              and first["path"] == second["path"] == "/api/v1/auth/login"
              and first["body"] == second["body"],
              "запросы различаются")
    run.check("C/после повтора снова ошибка и снятое ожидание",
              st2["errText"] == "Неверная почта или пароль." and run.busy_cleared(st2),
              "текст=%r" % st2["errText"])
    ctx.close()


def scenario_enter_email(run):
    ctx, page, cs = run.new_page(393, 852)
    cs["plan"]["login"] = "error"
    run.fill(page, TEST_EMAIL, TEST_PASSWORD)
    page.locator("#authEmail").focus()
    page.keyboard.press("Enter")
    wait_until(page, lambda: len(cs["auth_requests"]) >= 1, timeout_ms=1200)
    wait_until(page, lambda: run.state(page)["errText"] == "Неверная почта или пароль.",
               timeout_ms=1500)
    st = run.state(page)
    req = cs["auth_requests"][0] if cs["auth_requests"] else None
    run.check("D/Enter в почте: ровно один POST входа",
              len(cs["auth_requests"]) == 1 and req is not None
              and req["method"] == "POST" and req["path"] == "/api/v1/auth/login",
              "запросов=%d" % len(cs["auth_requests"]))
    run.check("D/Enter в почте: значения совпали",
              req is not None and run.body_matches(req, TEST_EMAIL, TEST_PASSWORD),
              "состав запроса не совпал")
    run.check("D/Enter в почте: ошибка, снятое ожидание, пароль на месте",
              st["errText"] == "Неверная почта или пароль."
              and run.busy_cleared(st) and st["passEmpty"] is False,
              "текст=%r disabled=%r" % (st["errText"], st["btnDisabled"]))
    run.check("D/Enter в почте: адрес не изменился", st["url"] == run.page_url)
    ctx.close()


def scenario_busy_click_control(run):
    ctx, page, cs = run.new_page(393, 852)
    cs["plan"]["login"] = "error"
    cs["plan"]["hold_login"] = True
    run.fill(page, TEST_EMAIL, TEST_PASSWORD)
    run.login_btn(page).click()
    wait_until(page, lambda: len(cs["held"]) >= 1, timeout_ms=1500)
    held_ok = len(cs["held"]) == 1 and len(cs["auth_requests"]) == 1
    run.check("E1/клик «Войти»: запрос удержан", held_ok,
              "запросов=%d удержано=%d" % (len(cs["auth_requests"]), len(cs["held"])))
    # Контроль существующей защиты wtAuthBusy: прямой вызов handleLogin().
    # Клик по disabled-кнопке не доходит до обработчика и сам по себе
    # защиту wtAuthBusy не доказывает, поэтому вызываем обработчик напрямую.
    page.evaluate("""() => {
      if (typeof window.handleLogin === 'function') {
        window.handleLogin();
        window.handleLogin();
      }
    }""")
    page.wait_for_timeout(100)
    run.check("E1/контроль wtAuthBusy: повторные вызовы handleLogin() во время запроса дают один запрос",
              len(cs["auth_requests"]) == 1 and len(cs["held"]) == 1,
              "запросов=%d удержано=%d" % (len(cs["auth_requests"]), len(cs["held"])))
    st = run.state(page)
    run.check("E1/во время запроса кнопка недоступна и занята",
              run.busy_shown(st),
              "disabled=%r aria-disabled=%r aria-busy=%r text=%r err=%r" % (
                  st["btnDisabled"], st["btnAriaDisabled"], st["btnAriaBusy"],
                  st["btnText"], st["errText"]))
    run.check("E1/ожидание видно вне кнопки",
              st["errVisible"] and not st["errInsideButton"]
              and "Вход" in (st["errText"] or ""),
              "err=%r inside=%r" % (st["errText"], st["errInsideButton"]))
    run.release_held(cs)
    wait_until(page, lambda: run.state(page)["errText"] == "Неверная почта или пароль.",
               timeout_ms=1800)
    st = run.state(page)
    run.check("E1/после ответа ожидание снято и кнопка снова «Войти»",
              run.busy_cleared(st) and st["errText"] == "Неверная почта или пароль.",
              "disabled=%r aria-busy=%r text=%r err=%r" % (
                  st["btnDisabled"], st["btnAriaBusy"], st["btnText"], st["errText"]))
    run.check("E1/после ошибки пароль сохранён", st["passEmpty"] is False)
    run.check("E1/после ответа запрос всё ещё один", len(cs["auth_requests"]) == 1)
    ctx.close()


def scenario_busy_enter(run):
    ctx, page, cs = run.new_page(393, 852)
    cs["plan"]["login"] = "error"
    cs["plan"]["hold_login"] = True
    run.fill(page, TEST_EMAIL, TEST_PASSWORD)
    page.locator("#authPassword").focus()
    page.keyboard.press("Enter")
    wait_until(page, lambda: len(cs["held"]) >= 1, timeout_ms=900)
    if len(cs["held"]) != 1:
        run.check("E2/Enter во время запроса: запрос отправлен", False,
                  "запросов=%d удержано=%d" % (len(cs["auth_requests"]), len(cs["held"])))
        ctx.close()
        return
    run.check("E2/Enter отправляет один запрос", len(cs["auth_requests"]) == 1)
    page.keyboard.press("Enter")
    page.locator("#authEmail").focus()
    page.keyboard.press("Enter")
    page.evaluate("""() => {
      if (typeof window.handleLogin === 'function') {
        window.handleLogin();
        window.handleLogin();
      }
    }""")
    page.wait_for_timeout(120)
    run.check("E2/повтор Enter и прямые вызовы handleLogin() во время запроса не дают второй запрос",
              len(cs["auth_requests"]) == 1 and len(cs["held"]) == 1,
              "запросов=%d удержано=%d" % (len(cs["auth_requests"]), len(cs["held"])))
    st = run.state(page)
    run.check("E2/во время запроса видны занятость и подпись ожидания",
              run.busy_shown(st),
              "disabled=%r aria-busy=%r text=%r err=%r" % (
                  st["btnDisabled"], st["btnAriaBusy"], st["btnText"], st["errText"]))
    run.release_held(cs)
    wait_until(page, lambda: run.state(page)["errText"] == "Неверная почта или пароль.",
               timeout_ms=1800)
    st = run.state(page)
    run.check("E2/после ответа ожидание снято", run.busy_cleared(st),
              "disabled=%r aria-busy=%r text=%r" % (
                  st["btnDisabled"], st["btnAriaBusy"], st["btnText"]))
    ctx.close()


def scenario_network(run):
    ctx, page, cs = run.new_page(393, 852)
    cs["plan"]["login"] = "network"
    run.fill(page, TEST_EMAIL, TEST_PASSWORD)
    page.locator("#authPassword").focus()
    page.keyboard.press("Enter")
    wait_until(page, lambda: "Нет связи с сервером Ubuntu" in (run.state(page)["errText"] or ""),
               timeout_ms=1500)
    st = run.state(page)
    run.check("F/обрыв связи: один запрос входа",
              len(cs["auth_requests"]) == 1
              and cs["auth_requests"][0]["path"] == "/api/v1/auth/login",
              "запросов=%d" % len(cs["auth_requests"]))
    run.check("F/обрыв связи: понятный текст",
              st["errText"] == "Нет связи с сервером Ubuntu. Проверьте интернет и повторите.",
              "текст=%r" % st["errText"])
    run.check("F/обрыв связи: сообщение объявлено и видно",
              st["errVisible"] and run.accessible_error(st))
    run.check("F/обрыв связи: без зависания, кнопка активна",
              run.busy_cleared(st) and st["overlayVisible"] and st["passEmpty"] is False,
              "disabled=%r aria-busy=%r text=%r" % (
                  st["btnDisabled"], st["btnAriaBusy"], st["btnText"]))
    ctx.close()


def scenario_success(run):
    ctx, page, cs = run.new_page(393, 852)
    cs["plan"]["login"] = "success"
    run.fill(page, TEST_EMAIL, TEST_PASSWORD)
    page.locator("#authPassword").focus()
    page.keyboard.press("Enter")
    wait_until(page, lambda: run.state(page)["overlayDisplay"] == "none", timeout_ms=1800)
    page.wait_for_timeout(150)
    st = run.state(page)
    run.check("G/успех: один запрос входа",
              len(cs["auth_requests"]) == 1
              and cs["auth_requests"][0]["path"] == "/api/v1/auth/login",
              "запросов=%d" % len(cs["auth_requests"]))
    run.check("G/успех: окно входа скрыто", st["overlayDisplay"] == "none",
              "display=%r" % st["overlayDisplay"])
    run.check("G/успех: пароль очищен, ожидание снято",
              st["passEmpty"] is True and run.busy_cleared(st),
              "passEmpty=%r disabled=%r text=%r" % (
                  st["passEmpty"], st["btnDisabled"], st["btnText"]))
    run.check("G/успех: сообщение об ошибке очищено",
              (st["errText"] or "") == "", "текст=%r" % st["errText"])
    run.check("G/успех: адрес не изменился", st["url"] == run.page_url)
    ctx.close()


def scenario_pending(run):
    ctx, page, cs = run.new_page(393, 852)
    cs["plan"]["login"] = "pending"
    run.fill(page, TEST_EMAIL, TEST_PASSWORD)
    page.locator("#authPassword").focus()
    page.keyboard.press("Enter")
    wait_until(page, lambda: run.state(page)["pendingDisplay"] == "flex"
               and run.state(page)["overlayDisplay"] == "none", timeout_ms=1800)
    st = run.state(page)
    run.check("G2/ожидание одобрения: один запрос входа",
              len(cs["auth_requests"]) == 1
              and cs["auth_requests"][0]["path"] == "/api/v1/auth/login",
              "запросов=%d" % len(cs["auth_requests"]))
    run.check("G2/ожидание одобрения: экран ожидания показан, вход скрыт",
              st["pendingDisplay"] == "flex" and st["overlayDisplay"] == "none",
              "pending=%r overlay=%r" % (st["pendingDisplay"], st["overlayDisplay"]))
    run.check("G2/ожидание одобрения: пароль очищен, ожидание снято",
              st["passEmpty"] is True and run.busy_cleared(st),
              "passEmpty=%r disabled=%r text=%r" % (
                  st["passEmpty"], st["btnDisabled"], st["btnText"]))
    run.check("G2/ожидание одобрения: текст на экране",
              "ожидает подтверждения" in st["pendingText"],
              "текст=%r" % st["pendingText"])
    ctx.close()


def scenario_register(run):
    # Пустая заявка — прежний текст и 0 запросов.
    ctx, page, cs = run.new_page(393, 852)
    page.locator("#registerBtn").click()
    page.wait_for_timeout(120)
    st = run.state(page)
    run.check("H1/регистрация с пустыми полями: 0 запросов и прежний текст",
              len(cs["auth_requests"]) == 0
              and st["errText"] == "Введите e-mail и пароль.",
              "запросов=%d текст=%r" % (len(cs["auth_requests"]), st["errText"]))
    run.fill(page, TEST_EMAIL, "short")
    page.locator("#registerBtn").click()
    page.wait_for_timeout(120)
    st = run.state(page)
    run.check("H2/регистрация: короткий пароль — прежний текст и 0 запросов",
              len(cs["auth_requests"]) == 0
              and st["errText"] == "Пароль должен быть не короче 8 символов.",
              "запросов=%d текст=%r" % (len(cs["auth_requests"]), st["errText"]))
    ctx.close()

    # Занятость и одна отправка регистрации (существующее поведение).
    ctx, page, cs = run.new_page(393, 852)
    cs["plan"]["register"] = "register-pending"
    cs["plan"]["hold_register"] = True
    run.fill(page, TEST_EMAIL, TEST_PASSWORD)
    page.locator("#registerBtn").click()
    wait_until(page, lambda: len(cs["held"]) >= 1, timeout_ms=1500)
    st = run.state(page)
    regs = [r for r in cs["auth_requests"] if r["path"] == "/api/v1/auth/register"]
    logins = [r for r in cs["auth_requests"] if r["path"] == "/api/v1/auth/login"]
    run.check("H3/регистрация: один POST /register, входа нет",
              len(regs) == 1 and len(logins) == 0
              and run.body_matches(regs[0], TEST_EMAIL, TEST_PASSWORD),
              "register=%d login=%d" % (len(regs), len(logins)))
    page.evaluate("""() => {
      const b = document.getElementById('registerBtn');
      if (b) { b.click(); b.click(); }
    }""")
    page.wait_for_timeout(100)
    regs2 = [r for r in cs["auth_requests"] if r["path"] == "/api/v1/auth/register"]
    run.check("H3/регистрация: повторный клик не даёт второй заявки",
              len(regs2) == 1, "register=%d" % len(regs2))
    run.check("H3/регистрация: кнопка занята и статус виден",
              st["regDisabled"] is True and "Создаём заявку" in (st["errText"] or ""),
              "disabled=%r err=%r" % (st["regDisabled"], st["errText"]))
    run.release_held(cs)
    wait_until(page, lambda: run.state(page)["pendingDisplay"] == "flex", timeout_ms=1800)
    st = run.state(page)
    run.check("H3/регистрация: ожидание одобрения, кнопка снова активна, пароль очищен",
              st["pendingDisplay"] == "flex" and st["overlayDisplay"] == "none"
              and st["regDisabled"] is False and st["passEmpty"] is True
              and len([r for r in cs["auth_requests"] if r["path"] == "/api/v1/auth/login"]) == 0,
              "pending=%r overlay=%r regDisabled=%r passEmpty=%r" % (
                  st["pendingDisplay"], st["overlayDisplay"], st["regDisabled"],
                  st["passEmpty"]))
    ctx.close()

    # Enter на кнопке «Регистрация» запускает регистрацию, а не вход.
    ctx, page, cs = run.new_page(393, 852)
    cs["plan"]["register"] = "register-pending"
    run.fill(page, TEST_EMAIL, TEST_PASSWORD)
    page.locator("#registerBtn").focus()
    page.keyboard.press("Enter")
    wait_until(page, lambda: len(cs["auth_requests"]) >= 1, timeout_ms=1200)
    wait_until(page, lambda: run.state(page)["pendingDisplay"] == "flex", timeout_ms=1500)
    st = run.state(page)
    regs = [r for r in cs["auth_requests"] if r["path"] == "/api/v1/auth/register"]
    logins = [r for r in cs["auth_requests"] if r["path"] == "/api/v1/auth/login"]
    run.check("H4/Enter на «Регистрация»: заявка, а не вход",
              len(regs) == 1 and len(logins) == 0,
              "register=%d login=%d" % (len(regs), len(logins)))
    run.check("H4/Enter на «Регистрация»: экран ожидания",
              st["pendingDisplay"] == "flex" and st["overlayDisplay"] == "none",
              "pending=%r overlay=%r" % (st["pendingDisplay"], st["overlayDisplay"]))
    ctx.close()


def scenario_recovery(run):
    ctx, page, cs = run.new_page(393, 852)
    page.evaluate("() => window.wtShowPasswordRecovery()")
    page.wait_for_timeout(100)
    vis = page.evaluate("""() => {
      const block = document.getElementById('wtRecoveryBlock');
      const pass = document.getElementById('wtResetPassword');
      const token = document.getElementById('wtResetToken');
      return {
        block: !!block && getComputedStyle(block).display !== 'none',
        inCard: !!(block && block.closest('#authOverlay .auth-card')),
        pass: !!pass && pass.offsetParent !== null,
        token: !!token && token.offsetParent !== null,
      };
    }""")
    run.check("I/блок восстановления открыт внутри .auth-card",
              all(vis.values()), repr(vis))
    run.fill(page, TEST_EMAIL, TEST_PASSWORD)
    page.locator("#wtResetPassword").fill(TEST_RESET_PASSWORD)
    page.locator("#wtResetPassword").focus()
    page.keyboard.press("Enter")
    page.wait_for_timeout(120)
    page.locator("#wtResetToken").fill("000000")
    page.locator("#wtResetToken").focus()
    page.keyboard.press("Enter")
    page.wait_for_timeout(120)
    page.evaluate("""() => {
      const card = document.querySelector('#authOverlay .auth-card');
      if (card) card.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', bubbles: true, cancelable: true
      }));
    }""")
    page.wait_for_timeout(120)
    run.check("I/Enter в блоке восстановления не вызывает вход",
              len(cs["auth_requests"]) == 0,
              "запросов=%d" % len(cs["auth_requests"]))
    cs["plan"]["login"] = "error"
    page.locator("#authPassword").focus()
    page.keyboard.press("Enter")
    wait_until(page, lambda: len(cs["auth_requests"]) >= 1, timeout_ms=1200)
    run.check("I/Enter в поле входа работает и при открытом восстановлении",
              len(cs["auth_requests"]) == 1
              and cs["auth_requests"][0]["path"] == "/api/v1/auth/login",
              "запросов=%d" % len(cs["auth_requests"]))
    ctx.close()


def scenario_composition(run):
    ctx, page, cs = run.new_page(393, 852)
    cs["plan"]["login"] = "error"
    run.fill(page, TEST_EMAIL, TEST_PASSWORD)
    page.locator("#authPassword").focus()
    page.evaluate("""() => {
      const p = document.getElementById('authPassword');
      p.focus();
      p.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', bubbles: true, cancelable: true, isComposing: true
      }));
      const ev = new KeyboardEvent('keydown', {
        key: 'Enter', bubbles: true, cancelable: true
      });
      Object.defineProperty(ev, 'keyCode', { get: () => 229 });
      p.dispatchEvent(ev);
      const title = document.querySelector('#authOverlay .auth-title');
      if (title) title.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', bubbles: true, cancelable: true
      }));
    }""")
    page.wait_for_timeout(150)
    run.check("J/составной символ и Enter вне полей не отправляют вход",
              len(cs["auth_requests"]) == 0,
              "запросов=%d" % len(cs["auth_requests"]))
    page.locator("#authPassword").focus()
    page.keyboard.press("Enter")
    wait_until(page, lambda: len(cs["auth_requests"]) >= 1, timeout_ms=1200)
    run.check("J/обычный Enter после составного срабатывает",
              len(cs["auth_requests"]) == 1
              and cs["auth_requests"][0]["path"] == "/api/v1/auth/login",
              "запросов=%d" % len(cs["auth_requests"]))
    ctx.close()


def scenario_hold_repeat(run):
    """Удержание Enter: keydown → быстрый отказ → repeat keydown без keyup → keyup.

    Автоповтор удерживаемой клавиши (event.repeat=true) не должен запускать
    вход повторно, даже если местный ответ уже успел быстро отказать и
    wtAuthBusy снова снят. Новое отдельное нажатие после keyup работает.
    """
    for field_id, tag in (("authEmail", "почта"), ("authPassword", "пароль")):
        ctx, page, cs = run.new_page(393, 852)
        cs["plan"]["login"] = "error"
        run.fill(page, TEST_EMAIL, TEST_PASSWORD)

        def dispatch(kind, repeat):
            page.evaluate("""({id, kind, repeat}) => {
              const el = document.getElementById(id);
              if (!el) return;
              el.focus();
              const ev = new KeyboardEvent(kind, {
                key: 'Enter', code: 'Enter', repeat: !!repeat,
                bubbles: true, cancelable: true
              });
              if (kind === 'keydown') {
                Object.defineProperty(ev, 'keyCode', { get: () => 13 });
                Object.defineProperty(ev, 'which', { get: () => 13 });
              }
              el.dispatchEvent(ev);
            }""", {"id": field_id, "kind": kind, "repeat": repeat})

        dispatch("keydown", False)
        wait_until(page, lambda: len(cs["auth_requests"]) >= 1
                   and run.state(page)["errText"] == "Неверная почта или пароль.",
                   timeout_ms=1500)
        first = len(cs["auth_requests"])
        run.check("L/%s: keydown Enter дал один быстрый отказ" % tag,
                  first == 1 and run.busy_cleared(run.state(page)),
                  "запросов=%d" % first)
        # Автоповтор удерживаемой клавиши без keyup после уже полученного отказа.
        dispatch("keydown", True)
        page.wait_for_timeout(150)
        st_repeat = run.state(page)
        run.check("L/%s: repeat keydown без keyup не даёт второй отправки" % tag,
                  len(cs["auth_requests"]) == 1 and run.busy_cleared(st_repeat),
                  "запросов=%d текст=%r disabled=%r" % (
                      len(cs["auth_requests"]), st_repeat["errText"],
                      st_repeat["btnDisabled"]))
        dispatch("keyup", True)
        page.wait_for_timeout(60)
        # Новое отдельное нажатие после отпускания клавиши снова работает.
        dispatch("keydown", False)
        wait_until(page, lambda: len(cs["auth_requests"]) >= 2, timeout_ms=1500)
        page.wait_for_timeout(100)
        st_new = run.state(page)
        run.check("L/%s: новое нажатие после keyup отправляет второй запрос" % tag,
                  len(cs["auth_requests"]) == 2
                  and cs["auth_requests"][1]["path"] == "/api/v1/auth/login"
                  and st_new["errText"] == "Неверная почта или пароль."
                  and run.busy_cleared(st_new),
                  "запросов=%d текст=%r disabled=%r" % (
                      len(cs["auth_requests"]), st_new["errText"],
                      st_new["btnDisabled"]))
        ctx.close()


def scenario_widths(run):
    for width, height in WIDTHS:
        tag = "%dx%d" % (width, height)
        ctx, page, cs = run.new_page(width, height)
        st = run.state(page)
        run.snap(page, "01-auth-empty-%s.png" % tag)
        run.check("K/%s: окно входа видно" % tag, st["overlayVisible"])
        run.check("K/%s: нет горизонтальной прокрутки" % tag,
                  st["scrollWidth"] <= st["innerWidth"],
                  "scrollWidth=%r innerWidth=%r" % (st["scrollWidth"], st["innerWidth"]))
        card = st["cardRect"]
        run.check("K/%s: карточка в экране" % tag,
                  bool(card) and card["left"] >= -0.5 and card["right"] <= width + 0.5
                  and card["w"] > 0 and card["h"] > 0,
                  "card=%r" % (card,))
        for key in ("emailRect", "passRect", "btnRect", "regRect", "errRect"):
            r = st.get(key)
            run.check("K/%s: %s видим и в экране" % (tag, key),
                      bool(r) and r["w"] > 0 and r["left"] >= -0.5 and r["right"] <= width + 0.5,
                      "%r" % (r,))
        if st["btnRect"] and st["regRect"]:
            run.check("K/%s: кнопки не перекрываются" % tag,
                      st["btnRect"]["right"] <= st["regRect"]["left"] + 0.5,
                      "btn=%r reg=%r" % (st["btnRect"], st["regRect"]))
        # Ошибка входа через кнопку «Войти» (без Enter) — проверка раскладки текста.
        run.fill(page, TEST_EMAIL, TEST_PASSWORD)
        run.login_btn(page).click()
        wait_until(page, lambda: run.state(page)["errText"] == "Неверная почта или пароль.",
                   timeout_ms=1500)
        page.locator("#authEmail").fill("")
        page.locator("#authPassword").fill("")
        page.wait_for_timeout(80)
        st = run.state(page)
        run.snap(page, "02-auth-error-%s.png" % tag)
        run.check("K/%s: ошибка видна, раскладка не сломана" % tag,
                  st["errText"] == "Неверная почта или пароль." and st["errVisible"]
                  and st["scrollWidth"] <= st["innerWidth"]
                  and st["cardRect"]["right"] <= width + 0.5,
                  "текст=%r scrollWidth=%r" % (st["errText"], st["scrollWidth"]))
        # Успешный вход скрывает окно входа на каждой ширине.
        cs["plan"]["login"] = "success"
        run.fill(page, TEST_EMAIL, TEST_PASSWORD)
        run.login_btn(page).click()
        wait_until(page, lambda: run.state(page)["overlayDisplay"] == "none",
                   timeout_ms=1800)
        st = run.state(page)
        run.check("K/%s: успешный вход скрывает окно" % tag,
                  st["overlayDisplay"] == "none" and st["passEmpty"] is True
                  and run.busy_cleared(st),
                  "overlay=%r passEmpty=%r disabled=%r" % (
                      st["overlayDisplay"], st["passEmpty"], st["btnDisabled"]))
        ctx.close()


def main():
    parser = argparse.ArgumentParser(description="Аудит 106, п.34: вход с клавиатуры")
    parser.add_argument("--built", action="store_true", help="собранная страница без подмен")
    parser.add_argument("--source", action="store_true", help="актуальные исходники (по умолчанию)")
    parser.add_argument("--headless", action="store_true", help="без окна (режим всегда headless=True)")
    parser.add_argument("--chromium", default=None, help="путь к исполняемому файлу Chromium")
    parser.add_argument("--shots", default=None, help="каталог для снимков и report.json")
    args = parser.parse_args()
    if args.built and args.source:
        raise SystemExit("--built несовместим с --source")
    if os.environ.get("DISPLAY") is not None or os.environ.get("WAYLAND_DISPLAY") is not None:
        raise SystemExit("запрещённые DISPLAY/WAYLAND_DISPLAY в окружении: окна и :99 запрещены")
    headless = True
    use_source = not args.built
    page_override = None
    digests, shell_sha, auth_sha = [], None, None
    if use_source:
        page_override, digests, shell_sha, auth_sha = source_page()
        print("РЕЖИМ: исходники %s (shell.html + modules.json)" % SOURCE)
        print("  ИСТОЧНИКОВ подставлено: %d" % len(digests))
        print("  ИСТОЧНИК: shell.html sha256=%s" % shell_sha)
        print("  ИСТОЧНИК: core/05-authentication.js sha256=%s" % auth_sha)
        core = next((d for d in digests if d["name"] == "core"), None)
        if core:
            print("  ИСТОЧНИК: core (склейка) sha256=%s  %d байт" % (core["sha256"], core["bytes"]))
    else:
        print("РЕЖИМ: собранная страница как есть (без подмен)")

    shots = Path(args.shots) if args.shots else None
    if shots:
        shots.mkdir(parents=True, exist_ok=True)

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(page_override))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = "http://127.0.0.1:%d" % server.server_port
    page_url = base_url + PAGE_PATH + ("?src=1" if use_source else "")
    print("ЗАПУСК: headless=%s sandbox=True args=[] DISPLAY=%r WAYLAND_DISPLAY=%r" % (
        headless, os.environ.get("DISPLAY"), os.environ.get("WAYLAND_DISPLAY")))
    failures = []
    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(executable_path=args.chromium, headless=headless,
                                           chromium_sandbox=True, args=[])
            try:
                run = AuthRun(browser, base_url, page_url, failures, shots)
                scenario_start(run)
                scenario_empty(run)
                scenario_enter_password(run)
                scenario_enter_email(run)
                scenario_busy_click_control(run)
                scenario_busy_enter(run)
                scenario_network(run)
                scenario_success(run)
                scenario_pending(run)
                scenario_register(run)
                scenario_recovery(run)
                scenario_composition(run)
                scenario_hold_repeat(run)
                scenario_widths(run)
                # Итоговые счётчики и отчёт.
                check(failures, "ошибки страницы (pageerror): 0", len(run.page_errors) == 0,
                      "%d: %r" % (len(run.page_errors), run.page_errors[:3]))
                check(failures, "ошибки консоли/модулей: 0", len(run.console_errors) == 0,
                      "%d: %r" % (len(run.console_errors), run.console_errors[:3]))
                check(failures, "внешние запросы: 0", len(run.external_requests) == 0,
                      "%d: %r" % (len(run.external_requests), run.external_requests[:3]))
                check(failures, "неожиданные сорванные локальные запросы: 0",
                      len(run.failed_local) == 0,
                      "%d: %r" % (len(run.failed_local), run.failed_local[:3]))
                check(failures, "неверные методы/пути входа: 0", len(run.bad_auth) == 0,
                      "%r" % (run.bad_auth[:3],))
                counts = {
                    "page_errors": len(run.page_errors),
                    "console_errors": len(run.console_errors),
                    "console_errors_expected": len(run.expected_console),
                    "external_requests": len(run.external_requests),
                    "failed_local": len(run.failed_local),
                    "expected_failed": len(run.expected_failed),
                    "auth_requests": len(run.auth_requests),
                    "api_requests": len(run.api_requests),
                    "contexts": len(run.contexts),
                }
                report = {
                    "mode": "built" if args.built else "source",
                    "sources": digests,
                    "shell_sha256": shell_sha,
                    "auth_sha256": auth_sha,
                    "launch": {"headless": headless, "chromium_sandbox": True, "args": [],
                               "service_workers": "block",
                               "display": os.environ.get("DISPLAY"),
                               "wayland": os.environ.get("WAYLAND_DISPLAY")},
                    "loopback": base_url,
                    "viewports": [{"width": w, "height": h} for w, h in WIDTHS],
                    "limits": {"max_trucks": 30, "max_trips_per_truck": 20},
                    "counts": counts,
                    "auth_request_meta": run.auth_requests,
                    "failures": failures,
                }
                if shots:
                    (shots / "report.json").write_text(
                        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
                print("СЧЁТЧИКИ: %s" % json.dumps(counts, ensure_ascii=False))
            finally:
                browser.close()
    finally:
        server.shutdown()
        server.server_close()
    if failures:
        print("ИТОГ: провалов %d" % len(failures))
        raise SystemExit(1)
    print("ИТОГ: OK проверок с ошибками: 0")


if __name__ == "__main__":
    main()
