#!/usr/bin/env python3
"""Жалоба №85: возврат APK из фона не должен превращать приложение в «нет связи».

Страница и служба фоновых уведомлений APK продлевают один и тот же сеанс.
Раньше 401 от /auth/refresh молча проглатывался, и страница вечно слала
отозванный токен. Здесь настоящий Chromium 393×852 исполняет тот самый файл
working-test/source/core/05-authentication.js, который уходит в сборку:

  A. оболочка APK продлила сеанс в фоне — страница берёт её пару без сети;
  B. продление ответило 401 — сеанс очищается, виден вход «Сеанс истёк»;
  C. сеть недоступна — сеанс сохраняется, работа продолжается офлайн.

Запуск: python3 tests/global/session-refresh-browser.py
"""
import http.server
import json
import os
import threading
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
PROFILE = {"uid": "uid-85", "nickname": "Илья", "role": "admin", "status": "active", "deleted": False}

FIXTURE = """<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  body{margin:0;font:16px system-ui}
  #authOverlay{display:none;position:fixed;inset:0;align-items:center;justify-content:center;background:#0f172a}
  #authOverlay .auth-card{width:320px;padding:16px;background:#fff;border-radius:12px}
  #pendingScreen,#disabledScreen{display:none}
</style>
<body>
<div id="authOverlay"><div class="auth-card">
  <div id="authError"></div>
  <input id="authEmail">
</div></div>
<div id="pendingScreen"><div id="registrationStatusText"></div></div>
<div id="disabledScreen"><div id="disabledStatusTitle"></div><div id="disabledStatusText"></div></div>
<header id="mainHeader">шапка</header>
<nav>меню</nav>
<div class="container">работа</div>
<script>
  // Сеть подменена: настоящих запросов нет, все вызовы видны тесту.
  window.__requests = [];
  window.__shellCalls = [];
  if (window.__shellSession === undefined) window.__shellSession = null;
  window.__fetchMode = 'ok';
  const WORKING_TEST_UBUNTU_API_BASE = 'https://api.test';
  const canAdmin = () => false;
  const reportSyncError = () => {};
  // В сборке эту функцию определяет модуль подписок; здесь она нужна, чтобы
  // автовход страницы отработал так же, как в приложении.
  function wtApplyAuthUser() {}
  window.SamosvalShell = {
    getSession: () => (window.__shellSession === null ? '{}' : JSON.stringify(window.__shellSession)),
    setSession: json => { window.__shellCalls.push(['set', json]); },
    clearSession: () => { window.__shellCalls.push(['clear']); },
  };
  window.fetch = async (url, options) => {
    const headers = (options && options.headers) || {};
    window.__requests.push({ url: String(url), auth: headers.Authorization || '' });
    if (window.__fetchMode === 'offline') throw new TypeError('Failed to fetch');
    if (window.__fetchMode === '401') {
      return { ok: false, status: 401, json: async () => ({ error: 'invalid-session' }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        profile: __PROFILE__,
        accessToken: 'fresh-access',
        refreshToken: 'fresh-refresh',
        expiresAt: Date.now() + 15 * 60 * 1000,
      }),
    };
  };
</script>
<script src="/working-test/source/core/05-authentication.js"></script>
</body>
""".replace("__PROFILE__", json.dumps(PROFILE, ensure_ascii=False))


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def do_GET(self):
        if self.path in ("/", "/index.html"):
            body = FIXTURE.encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

    def log_message(self, *a):
        pass


def seed(page, shell):
    data = json.dumps({"profile": json.dumps(PROFILE, ensure_ascii=False), "shell": shell}, ensure_ascii=False)
    page.add_init_script(
        script="""(data => {
            localStorage.setItem('wt_user_profile', data.profile);
            window.__shellSession = data.shell;
        })(%s);"""
        % data
    )


def open_page(browser, url, shell, mode):
    context = browser.new_context(viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True)
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    seed(page, shell)
    page.goto(url, wait_until="load")
    # Автовход без токенов сразу показывает экран входа; дожидаемся его, чтобы
    # сценарии ниже не пересекались с этой фоновой регистрацией обработчика.
    page.wait_for_function("wtResumeStarted === true")
    page.evaluate("mode => { window.__fetchMode = mode; }", mode)
    page.evaluate("document.getElementById('authOverlay').style.display = 'none'")
    return context, page, errors


# Срок действия в будущем: фоновый таймер продления не вмешивается в проверку,
# а getIdToken(true) всё равно продлевает сеанс принудительно.
STORE_SESSION = """profile => wtStoreSession({ profile, accessToken: 'old-access',
    refreshToken: 'old-refresh', expiresAt: Date.now() + 5 * 60 * 1000 })"""


def main():
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_port}/"
    chromium = os.environ.get("PLAYWRIGHT_CHROMIUM")
    sandbox = os.environ.get("PLAYWRIGHT_CHROMIUM_SANDBOX", "1") != "0"
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=chromium, headless=True, chromium_sandbox=sandbox)

            # A. Служба уведомлений продлила сеанс в фоне: пара свежее страницы.
            shell = {
                "accessToken": "shell-access",
                "refreshToken": "shell-refresh",
                "expiresAt": int(time.time() * 1000) + 10 * 60 * 1000,
                "uid": PROFILE["uid"],
            }
            context, page, errors = open_page(browser, url, shell, "401")
            page.evaluate(STORE_SESSION, PROFILE)
            token = page.evaluate("wtAuthUser().getIdToken(true)")
            assert token == "shell-access", token
            assert page.evaluate("window.__requests.length") == 0, page.evaluate("JSON.stringify(window.__requests)")
            assert page.evaluate("localStorage.getItem('wt_access_token')") == "shell-access"
            assert page.evaluate("localStorage.getItem('wt_refresh_token')") == "shell-refresh"
            assert page.evaluate("getComputedStyle(document.getElementById('authOverlay')).display") == "none"
            assert not errors, errors
            context.close()

            # B. Продление ответило 401: сеанс кончился, нужен понятный вход.
            context, page, errors = open_page(browser, url, None, "401")
            page.evaluate(STORE_SESSION, PROFILE)
            token = page.evaluate("wtAuthUser().getIdToken(true)")
            assert token == "", "мёртвый токен не должен уходить в запросы"
            assert page.evaluate("getComputedStyle(document.getElementById('authOverlay')).display") == "flex"
            assert page.evaluate("localStorage.getItem('wt_refresh_token')") is None
            assert "Сеанс истёк" in page.locator("#authError").inner_text()
            assert page.evaluate("wtAuthUser()") is None
            assert not errors, errors
            context.close()

            # C. Сети нет: это офлайн, а не выход. Сеанс остаётся.
            context, page, errors = open_page(browser, url, None, "offline")
            page.evaluate(STORE_SESSION, PROFILE)
            token = page.evaluate("wtAuthUser().getIdToken(true)")
            assert token == "old-access", token
            assert page.evaluate("localStorage.getItem('wt_refresh_token')") == "old-refresh"
            assert page.evaluate("getComputedStyle(document.getElementById('authOverlay')).display") == "none"
            assert not errors, errors
            context.close()

            browser.close()
    finally:
        server.shutdown()
    print("PASS browser: №85 — пара оболочки APK принимается без сети, 401 даёт понятный вход, офлайн сохраняет сеанс")


if __name__ == "__main__":
    main()
