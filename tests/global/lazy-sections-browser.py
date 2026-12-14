#!/usr/bin/env python3
"""Chromium-проверка отложенной загрузки четырёх групп (пункт 19 плана).

Проверяется на настоящей собранной странице канала (index-working-test.html,
локальный HTTP, локальные вымышленные данные, без внешней сети):

  1. Холодный старт: до открытия разделов страница НЕ запрашивает и НЕ
     исполняет модули групп «история», «игры», «админка», «экспорт».
     Замер: запросы, байты по сети и по файлам, время до DOMContentLoaded и
     до первого действия.
  2. История: номер версии на старте — кнопка без данных; первое открытие
     двойным нажатием даёт один запрос и одно окно; повтор мышью и с
     клавиатуры (Enter) второго запроса не делает.
  3. Права: матрица ролей существующими функциями (canViewReleaseHistory,
     canAdmin) — роль без права не открывает раздел и ничего не грузит.
  4. Игры: кнопка 🎮 на старте есть, но скрыта без доступа; у активного
     пользователя видна, награды начисляются до открытия игр, касание по
     кнопке загружает группу один раз, экран появляется, повтор — без повторов.
  5. Админка: роль без права админа не грузит и не открывает раздел (полная
     матрица ролей); вход администратора сам группу НЕ поднимает — значок
     новых жалоб берёт один короткий ответ с заголовком Authorization Bearer,
     а группа грузится только при открытии защищённой вкладки; повторного
     запроса нет; снятие роли во время загрузки закрывает вкладку, возвращает
     прежний раздел и показывает отказ.
  6. Экспорт: html2pdf не запрашивается на старте; после загрузки группы
     window.html2pdf — функция, библиотека реально рисует узел в canvas,
     повторная загрузка второй запрос не делает; время первого открытия
     считается от вызова.
  7. Офлайн, два разных случая: (а) история уже загружалась страницей —
     после перезагрузки без сети открывается из кэша; (б) игры страница не
     запрашивала ни разу — их положил в кэш service worker при установке,
     и без сети они тоже открываются. Это «уже закэшировано», а не «работает
     офлайн с первого раза».
  8. Ошибки страницы (pageerror) и ошибки загрузки своих ресурсов — отказ.
  9. Отказ посреди группы: если файл группы не загрузился, повтор не
     скачивает и не исполняет уже загруженные файлы второй раз (иначе
     появляются вторые окна, настройки и слушатели).
  10. Отказ загрузки админки: человек видит причину (а не пустой раздел), а
     повторное открытие раздела поднимает группу и не скачивает уже
     исполненные файлы второй раз.
  11. Отказ по правам во время загрузки админки возвращает только раздел,
     разрешённый действующей роли: мастеру — «Линию» (у него нет «Базы»),
     старшему прорабу — прежнюю «Базу», причём повторное нажатие по «Админ»
     не затирает запомненный раздел. Сообщение об отказе одно на действие,
     хотя у общего промиса группы несколько обработчиков.
  12. Уход с админки во время загрузки и забывание прежнего раздела: если
     человек выбрал «Линию», пока группа ещё грузилась, отказ загрузки не
     возвращает его на прежний раздел и не перезаписывает сохранённый; а
     после успешного открытия запомненный раздел забывается, поэтому
     следующее снятие роли возвращает «Линию», а не давнюю «Базу».

Запуск:
  python3 tests/global/lazy-sections-browser.py [--root КАТАЛОГ] [--page ФАЙЛ]
      [--json ОТЧЁТ.json]

По умолчанию берётся корень репозитория и index-working-test.html из него.
Для замера на копии сборки укажите --root на каталог этой копии.
"""
import argparse
import gzip
import http.server
import json
import sys
import threading
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]

# Группы и файлы, по которым видно, что группа действительно загружена.
# road-shop-v1 в группу не входит: от него зависит показанный баланс монет
# (game-coins-v2 вычитает покупки через window.RoadShop), поэтому он остаётся
# на старте.
GROUPS = {
    "history": ["release-history.js"],
    "games": [
        "road-arcade-ui.js",
        "road-arcade-runtime.js",
        "road-arcade-core.js",
        "road-arcade-sound.js",
        "road-jokes-v1.js",
        "road-season-effects-v1.js",
    ],
    "admin": ["bug-report-admin.js", "bug-events-view.js"],
    "export": ["html2pdf-0.10.1.bundle.min.js"],
}

# Сколько тегов-заглушек должно стоять в странице: 9 записей modules.json
# (история 1, игры 6, админка 2) плюс тег экспорта из shell.html — всего 10.
LAZY_TAGS = {"history": 1, "games": 6, "admin": 2, "export": 1}

# Публичные признаки «группа исполнена». Одинаково верны и для страницы,
# собранной до пункта 19 (группа грузится сразу), и после него.
READY = {
    "history": "typeof window.WORKING_TEST_RELEASES === 'object' && window.WORKING_TEST_RELEASES !== null",
    "games": "!!document.getElementById('arcade-dialog')",
    "admin": "typeof window.renderBugAdmin === 'function'",
    "export": "typeof window.html2pdf === 'function'",
}

# Что должно появиться на экране после открытия группы.
APPEARED = {
    "history": "!!document.getElementById('releaseHistoryDialog') && document.getElementById('releaseHistoryDialog').open",
    "games": "!!document.getElementById('arcade-dialog')",
    "admin": "!!document.getElementById('admin-sub-bugs')",
    "export": "typeof window.html2pdf === 'function'",
}

JS = "() => {%s}"

# Вход в роль теми же переменными, которыми пользуется приложение после
# ответа сервера: роль, статус, готовность прав и uid. Ничего не подменяем.
SET_ROLE = """
(role) => {
  currentUserRole = role;
  currentUserStatus = 'active';
  currentUid = 'local-check-user';
  permissionsLoaded = true;
  document.body.setAttribute('data-perms-ready', '1');
  // Экраны входа и ожидания закрываем, шапку показываем — так выглядит
  // страница у вошедшего человека, и кнопки в шапке имеют настоящий размер.
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  for (const id of ['pendingScreen', 'disabledScreen']) {
    const screen = document.getElementById(id);
    if (screen) screen.style.display = 'none';
  }
  document.getElementById('mainHeader').style.display = 'block';
  if (typeof window.__gameConfigChanged === 'function') window.__gameConfigChanged();
  if (typeof window.__gameAccessChanged === 'function') window.__gameAccessChanged();
  applyRoleUI();
  if (typeof window.__wtArcadeSync === 'function') window.__wtArcadeSync();
}
"""


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript",
        ".mjs": "text/javascript",
        ".json": "application/json",
        ".webmanifest": "application/manifest+json",
        ".html": "text/html; charset=utf-8",
        ".svg": "image/svg+xml",
        ".ttf": "font/ttf",
        ".css": "text/css",
    }

    def __init__(self, *a, root=None, **kw):
        super().__init__(*a, directory=str(root), **kw)

    def log_message(self, *a):
        pass

    def end_headers(self):
        # Офлайн-проверка не должна получать ответы из HTTP-кэша браузера:
        # иначе «офлайн работает» ничего не доказывает про service worker.
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


def start_server(root):
    server = http.server.ThreadingHTTPServer(
        ("127.0.0.1", 0), lambda *a, **kw: Handler(*a, root=root, **kw)
    )
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def file_bytes(root, url_path):
    """Размер файла на диске и его gzip-размер: сжатые/несжатые байты отдельно."""
    rel = url_path.split("?")[0].lstrip("/")
    path = (root / rel).resolve()
    try:
        if not path.is_file() or not path.is_relative_to(root.resolve()):
            return 0, 0
        raw = path.read_bytes()
        return len(raw), len(gzip.compress(raw, 6))
    except OSError:
        return 0, 0


def group_bytes(files, needles):
    raw = gz = 0
    for item in files:
        if any(needle in item["url"] for needle in needles):
            raw += item["raw"]
            gz += item["gzip"]
    return raw, gz


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", default=str(ROOT))
    parser.add_argument("--page", default="index-working-test.html")
    parser.add_argument("--json", default="")
    parser.add_argument("--timeout", type=int, default=45000)
    args = parser.parse_args()

    root = Path(args.root).resolve()
    page_name = args.page
    if not (root / page_name).is_file():
        print(f"[ОШИБКА] нет страницы {root / page_name}")
        return 1

    server = start_server(root)
    port = server.server_address[1]
    base = f"http://127.0.0.1:{port}/"

    problems = []
    report = {"root": str(root), "page": page_name, "groups": {}, "cold": {}, "offline": {}}
    for group in GROUPS:
        report["groups"][group] = {}

    def problem(text):
        problems.append(text)

    def stage(text):
        """Маркер этапа: с PYTHONUNBUFFERED видно, где прогон стоит сейчас."""
        print(f"[ЭТАП {time.strftime('%H:%M:%S')}] {text}", flush=True)

    def count(name):
        return len([u for u in requests if name in u])

    def wait_appeared(page, group, timeout=15000):
        started = time.monotonic()
        page.wait_for_function(JS % f"return ({APPEARED[group]});", timeout=timeout)
        return round((time.monotonic() - started) * 1000)

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(args=["--no-sandbox"])

            # ---------- 1. холодный старт ----------
            stage("1. холодный старт: страница открыта")
            ctx = browser.new_context(
                viewport={"width": 393, "height": 852},
                is_mobile=True,
                has_touch=True,
            )
            page = ctx.new_page()
            page.set_default_timeout(args.timeout)
            requests = []
            failures = []
            page.on("request", lambda r: requests.append(r.url))
            # Внешние адреса (Firebase, уведомления) в этой проверке не участвуют:
            # считается только своя страница.
            page.on(
                "requestfailed",
                lambda r: failures.append(f"{r.url}: {r.failure}")
                if r.url.startswith(base) else None,
            )
            page.on("pageerror", lambda e: problem(f"ошибка страницы: {e}"))

            started = time.monotonic()
            page.goto(base + page_name, wait_until="load", timeout=args.timeout)
            page.wait_for_function(
                JS % "return typeof switchTab === 'function' && typeof state === 'object';",
                timeout=args.timeout,
            )
            # Дать странице доработать после загрузки: значок версии, шапка,
            # первый опрос — ровно то, что происходит у человека до действий.
            page.wait_for_timeout(1500)
            cold_elapsed = time.monotonic() - started

            timing = page.evaluate(
                "() => { const n = performance.getEntriesByType('navigation')[0] || {};"
                " return {dcl: Math.round(n.domContentLoadedEventEnd || 0),"
                " load: Math.round(n.loadEventEnd || 0),"
                " now: Math.round(performance.now())}; }"
            )
            cold = page.evaluate(
                "() => ({"
                " version: (document.querySelector('#hdrVersionLabel') || {}).tagName || '',"
                " versionText: (document.querySelector('#hdrVersionLabel') || {}).textContent || '',"
                " versionDisabled: (document.querySelector('#hdrVersionLabel') || {}).disabled === true,"
                " arcade: !!document.getElementById('arcade-entry'),"
                " arcadeHidden: (document.getElementById('arcade-entry') || {}).hidden === true,"
                " wallet: !!document.getElementById('game-wallet'),"
                " gameAdmin: !!document.getElementById('game-admin'),"
                " ranking: !!document.getElementById('game-ranking'),"
                " historyDialog: !!document.getElementById('releaseHistoryDialog'),"
                " coinsEngine: typeof window.__gameCoinsOpen === 'function',"
                " adminBadge: !!document.getElementById('navAdminBadge')"
                "})"
            )

            for group, needles in GROUPS.items():
                hits = sorted({u.rsplit("/", 1)[-1] for u in requests
                               if any(n in u for n in needles)})
                ready = page.evaluate(JS % f"return ({READY[group]});")
                report["groups"][group].update({"cold_requests": hits, "cold_ready": ready})
                if hits:
                    problem(f"{group}: до открытия раздела уже запрошены файлы группы: "
                            + ", ".join(hits))
                if ready:
                    problem(f"{group}: группа исполнена до открытия раздела")

            # Разметка: все отложенные теги на месте и их ровно столько, сколько
            # ждёт проверка (9 записей modules.json плюс тег экспорта).
            tags = page.evaluate(
                "() => { const all = Array.from(document.querySelectorAll("
                "'script[type=\"text/plain\"][data-wt-lazy]')); const by = {};"
                " for (const tag of all) { const group = tag.getAttribute('data-wt-lazy');"
                " by[group] = (by[group] || 0) + 1; }"
                " return {total: all.length, by}; }"
            )
            report["lazy_tags"] = tags
            if tags["total"] != sum(LAZY_TAGS.values()):
                problem(f"разметка: тегов-заглушек {tags['total']} вместо "
                        f"{sum(LAZY_TAGS.values())}")
            for group, expected in LAZY_TAGS.items():
                if tags["by"].get(group) != expected:
                    problem(f"разметка: у группы {group} {tags['by'].get(group)} тегов "
                            f"вместо {expected}")

            if cold["historyDialog"]:
                problem("история: окно истории уже создано на старте")
            if not cold["coinsEngine"]:
                problem("игры: монеты/награды не работают на старте "
                        "(кошелёк и начисления должны быть живыми)")
            if cold["version"] != "BUTTON":
                problem(f"история: номер версии на старте не кнопка, а {cold['version'] or 'нет'}")
            if not cold["versionDisabled"]:
                problem("права: без входа номер версии на старте не отключён")
            if not cold["arcade"]:
                problem("игры: кнопки 🎮 нет в шапке на старте")
            if not cold["arcadeHidden"]:
                problem("права: без входа кнопка 🎮 видна (доступ ещё не подтверждён)")

            # Замер холодного старта: все запросы страницы, байты и время.
            total_raw = total_gz = 0
            by_file = []
            for url in dict.fromkeys(requests):
                path = url[len(base) - 1:] if url.startswith(base) else url
                raw, gz = file_bytes(root, path)
                total_raw += raw
                total_gz += gz
                by_file.append({"url": path, "raw": raw, "gzip": gz})
            report["cold"] = {
                "wall_ms": round(cold_elapsed * 1000),
                "dcl_ms": timing["dcl"],
                "load_ms": timing["load"],
                "requests": len(requests),
                "bytes_raw": total_raw,
                "bytes_gzip": total_gz,
                "files": by_file,
                "dom": cold,
            }
            for group, needles in GROUPS.items():
                raw, gz = group_bytes(by_file, needles)
                report["groups"][group].update({"cold_bytes_raw": raw, "cold_bytes_gzip": gz})
            print(
                f"[ЗАМЕР] холодный старт: {len(requests)} запросов, "
                f"{total_raw} Б (файлы), {total_gz} Б (gzip), "
                f"DCL {timing['dcl']} мс, load {timing['load']} мс, "
                f"стена {round(cold_elapsed * 1000)} мс",
                flush=True
            )
            for group in GROUPS:
                data = report["groups"][group]
                print(
                    f"[ЗАМЕР] {group}: на старте запросов "
                    f"{len(data['cold_requests'])}, файлы группы "
                    f"{data['cold_bytes_raw']} Б "
                    f"({data['cold_bytes_gzip']} Б gzip)",
                    flush=True
                )

            # ---------- 1б. холодный старт администратора ----------
            stage("1б. холодный старт администратора")
            # Уточнение контроллера 14.12: вход администратора не должен
            # поднимать всю группу «админка» (243 КБ) ради значка новых жалоб.
            # Значок берёт один короткий ответ; токен и адрес API — локальная
            # подмена, настоящая сеть не используется.
            try:
                admin_ctx = browser.new_context(
                    viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True
                )
                admin_page = admin_ctx.new_page()
                admin_page.set_default_timeout(args.timeout)
                admin_requests = []
                admin_page.on("request", lambda r: admin_requests.append(r.url))
                admin_page.on("pageerror",
                              lambda e: problem(f"админ, ошибка страницы: {e}"))
                # Заглушка ответа значка. Проверяется не только адрес, но и
                # заголовок: без «Authorization: Bearer …» сервер ответил бы
                # 401, и счётчик нельзя было бы считать проверенным.
                badge_auth = []

                def bugs_route(route):
                    headers = {k.lower(): v for k, v in route.request.headers.items()}
                    badge_auth.append(headers.get("authorization", ""))
                    route.fulfill(
                        status=200, content_type="application/json",
                        body=json.dumps({"counts": {"new": 4}, "reports": []}),
                    )

                admin_page.route(lambda url: "/api/v1/bugs" in url, bugs_route)
                admin_page.goto(base + page_name, wait_until="load", timeout=args.timeout)
                admin_page.wait_for_function(
                    JS % "return typeof switchTab === 'function' && typeof state === 'object';",
                    timeout=args.timeout,
                )
                # Сеанс входа: тот же пользователь, что и в SET_ROLE, с токеном.
                admin_page.evaluate(
                    "() => { window.wtAuthUser = () => ({getIdToken: async () => 'local-token'}); }"
                )
                admin_page.evaluate(SET_ROLE, "admin")
                admin_page.wait_for_function(
                    "() => (document.getElementById('navAdminBadge') || {}).textContent === '4'",
                    timeout=10000,
                )
                admin_hits = sorted({u.rsplit("/", 1)[-1] for u in admin_requests
                                     if any(n in u for n in GROUPS["admin"])})
                admin_ready = admin_page.evaluate(JS % f"return ({READY['admin']});")
                report["admin_cold"] = {
                    "requests": len(admin_requests),
                    "admin_hits": admin_hits,
                    "admin_ready": admin_ready,
                    "badge": "4",
                }
                print(f"[ЗАМЕР] админ после входа: {len(admin_requests)} запросов, "
                      f"файлов группы админки {len(admin_hits)}", flush=True)
                if admin_hits:
                    problem("админ: вход администратора загрузил группу «админка»: "
                            + ", ".join(admin_hits))
                if admin_ready:
                    problem("админ: группа «админка» исполнена ещё до открытия вкладки")
                report["admin_cold"]["badge_auth"] = badge_auth[:3]
                if not badge_auth:
                    problem("админ: значок не сделал ни одного запроса к /api/v1/bugs")
                elif any(value != "Bearer local-token" for value in badge_auth):
                    problem("админ: запрос значка без заголовка Authorization Bearer: "
                            + repr(badge_auth[:3]))
                # Права снимают ВО ВРЕМЯ загрузки группы: вкладка не должна
                # остаться открытой. Проверка стоит на свежей странице, где
                # группа ещё не загружена, иначе гонки нет вовсе. Отдельный
                # блок: на прежней сборке он обязан сработать, даже если
                # значок новых жалоб ещё не умеет узкий запрос.
                try:
                    role_ctx = browser.new_context(
                        viewport={"width": 393, "height": 852}, is_mobile=True,
                        has_touch=True,
                    )
                    role_page = role_ctx.new_page()
                    role_page.set_default_timeout(args.timeout)
                    role_page.on("pageerror",
                                 lambda e: problem(f"смена роли, ошибка страницы: {e}"))
                    role_page.goto(base + page_name, wait_until="load", timeout=args.timeout)
                    role_page.wait_for_function(
                        JS % "return typeof switchTab === 'function'"
                             " && typeof state === 'object';",
                        timeout=args.timeout,
                    )
                    role_before = role_page.evaluate(
                        "() => ({tabs: [...document.querySelectorAll('.tab-content.active')]"
                        "  .map(e => e.id),"
                        "  nav: [...document.querySelectorAll('.nav-btn.active')].map(e => e.id)})"
                    )
                    role_page.evaluate(SET_ROLE, "admin")
                    # Открытие и снятие роли — одним куском, пока группа грузится.
                    role_page.evaluate(
                        "() => { switchTab('admin', document.getElementById('nav-admin'));"
                        " currentUserRole = 'viewer'; }"
                    )
                    role_page.wait_for_timeout(1500)
                    role_after = role_page.evaluate(
                        "() => { const t = document.getElementById('tab-admin');"
                        " const err = document.getElementById('toast') || {};"
                        " return {active: !!t && t.classList.contains('active'),"
                        "  navActive: (document.getElementById('nav-admin') || {})"
                        "   .classList.contains('active') === true,"
                        "  tabs: [...document.querySelectorAll('.tab-content.active')]"
                        "   .map(e => e.id),"
                        "  nav: [...document.querySelectorAll('.nav-btn.active')].map(e => e.id),"
                        "  toast: String(err.textContent || '')}; }"
                    )
                    report["admin_cold"]["role_during_load"] = role_after
                    report["admin_cold"]["role_before"] = role_before
                    if role_after["active"] or role_after["navActive"]:
                        problem("права: снятая во время загрузки роль оставила админку "
                                f"открытой: {role_after}")
                    # Круг 2 ревью: после отказа человек не должен остаться на
                    # пустом экране — возвращается раздел, открытый до нажатия
                    # (на свежей странице это «Линия»).
                    expected_tabs = role_before["tabs"] or ["tab-line"]
                    if role_after["tabs"] != expected_tabs:
                        problem("права: после отказа открыт не прежний раздел: "
                                f"{role_after['tabs']} вместо {expected_tabs}")
                    if not role_after["nav"]:
                        problem("права: после отказа в меню нет активной кнопки: "
                                f"{role_after}")
                    if "Только админ" not in role_after["toast"]:
                        problem("права: снятая во время загрузки роль не получила отказа: "
                                f"{role_after}")
                    role_ctx.close()
                except Exception as error:  # noqa: BLE001
                    problem(f"права: смена роли во время загрузки не проверена: {error}")
                # Права снимают во время ответа: чужой счётчик не показываем.
                # Заглушка fetch обязана дождаться, пока загрузка реально дойдёт
                # до запроса: `refresh()` сначала ждёт токен, поэтому `release`
                # появляется только в следующем такте. Без ожидания промис не
                # разрешается никогда, и `await` в странице висит вечно —
                # ровно это остановило прогон 14.12 в 01:47.
                stale = admin_page.evaluate(
                    "async () => {"
                    " const original = window.fetch;"
                    " let release = null;"
                    " window.fetch = () => new Promise(r => { release = r; });"
                    " const waiting = window.__wtAdminBadge.refresh();"
                    " const startedAt = performance.now();"
                    " while (!release && performance.now() - startedAt < 2000)"
                    "  await new Promise(r => setTimeout(r, 20));"
                    " const reached = !!release;"
                    " currentUserRole = 'viewer';"
                    " if (release) release({ok: true, json: async () => ({counts: {new: 9}})});"
                    " const accepted = await Promise.race([waiting,"
                    "  new Promise(r => setTimeout(() => r('timeout'), 3000))]);"
                    " window.fetch = original;"
                    " const text = document.getElementById('navAdminBadge').textContent;"
                    " currentUserRole = 'admin';"
                    " if (typeof applyRoleUI === 'function') applyRoleUI();"
                    " return {reached: reached, accepted: accepted, text: text};"
                    "}"
                )
                report["admin_cold"]["stale"] = stale
                if not stale["reached"]:
                    problem(f"админ: значок не сделал ни одного запроса: {stale}")
                if stale["accepted"] is not False or stale["text"] == "9":
                    problem(f"админ: ответ после смены роли принят или показан: {stale}")
                # Открытие вкладки: время считается от нажатия, а не от входа.
                admin_page.evaluate("() => { window.__adminOpenAt = performance.now(); }")
                admin_page.evaluate(
                    "() => switchTab('admin', document.getElementById('nav-admin'))"
                )
                admin_page.wait_for_function(JS % f"return ({READY['admin']});", timeout=25000)
                admin_open_ms = admin_page.evaluate(
                    "() => Math.round(performance.now() - window.__adminOpenAt)"
                )
                admin_loads = len([u for u in admin_requests if "bug-report-admin.js" in u])
                admin_page.evaluate("() => switchAdminTab('bugs', null)")
                admin_page.wait_for_timeout(600)
                admin_loads_again = len(
                    [u for u in admin_requests if "bug-report-admin.js" in u]
                )
                report["admin_cold"].update(
                    {"first_open_ms": admin_open_ms, "loads": admin_loads,
                     "loads_again": admin_loads_again}
                )
                if admin_loads != 1 or admin_loads_again != 1:
                    problem(f"админ: модуль запрошен {admin_loads_again} раз(а) "
                            f"вместо одного")
                if admin_page.evaluate(
                    "() => document.querySelectorAll('#test-bug-report-admin').length"
                ) != 1:
                    problem("админ: после загрузки в документе два тега с одним id")
                admin_ctx.close()
            except Exception as error:  # noqa: BLE001
                problem(f"админ: холодный старт администратора не проверен: {error}")

            # ---------- 1в. отказ загрузки админки: сообщение и повтор ----------
            stage("1в. отказ загрузки админки: сообщение и повтор")
            # Круг 2 ревью: отказ группы был молчаливым, и раздел оставался
            # пустым. Теперь человек видит причину, а повторное открытие
            # раздела пробует загрузку снова и не скачивает уже исполненные
            # файлы группы второй раз.
            try:
                fail_ctx = browser.new_context(
                    viewport={"width": 393, "height": 852}, is_mobile=True,
                    has_touch=True, service_workers="block",
                )
                fail_page = fail_ctx.new_page()
                fail_page.set_default_timeout(args.timeout)
                fail_requests = []
                fail_page.on("request", lambda r: fail_requests.append(r.url))
                fail_page.on("pageerror",
                             lambda e: problem(f"отказ админки, ошибка страницы: {e}"))
                broken = {"on": True}
                fail_page.route(
                    "**/bug-report-admin.js",
                    lambda route: route.abort() if broken["on"] else route.continue_(),
                )
                fail_page.goto(base + page_name, wait_until="load", timeout=args.timeout)
                fail_page.wait_for_function(
                    JS % "return typeof switchTab === 'function' && typeof state === 'object';",
                    timeout=args.timeout,
                )
                fail_page.evaluate(SET_ROLE, "admin")
                # Первый отказ приходит через открытие вкладки (switchTab).
                fail_page.evaluate(
                    "() => switchTab('admin', document.getElementById('nav-admin'))"
                )
                fail_page.wait_for_function(
                    "() => window.__wtLazy.state('admin') === 'failed'", timeout=20000
                )
                fail_page.wait_for_timeout(300)
                first = fail_page.evaluate(
                    "() => ({toast: String((document.getElementById('toast') || {})"
                    "  .textContent || ''),"
                    " state: window.__wtLazy.state('admin'),"
                    " tabActive: (document.getElementById('tab-admin') || {})"
                    "  .classList.contains('active') === true,"
                    " tabs: [...document.querySelectorAll('.tab-content.active')]"
                    "  .map(e => e.id),"
                    " module: typeof window.renderBugAdmin === 'function'})"
                )
                # Второй отказ — через подраздел «Жалобы» (switchAdminTab):
                # тот же путь, которым раздел открывается после входа.
                fail_page.evaluate("() => switchAdminTab('bugs', null)")
                fail_page.wait_for_timeout(600)
                second = fail_page.evaluate(
                    "() => ({toast: String((document.getElementById('toast') || {})"
                    "  .textContent || ''),"
                    " state: window.__wtLazy.state('admin')})"
                )
                # Сеть в порядке: повтор должен поднять группу целиком.
                broken["on"] = False
                fail_page.evaluate("() => switchAdminTab('bugs', null)")
                fail_page.wait_for_function(JS % f"return ({READY['admin']});", timeout=25000)
                fail_page.wait_for_timeout(300)
                third = fail_page.evaluate(
                    "() => ({state: window.__wtLazy.state('admin'),"
                    " module: typeof window.renderBugAdmin === 'function',"
                    " section: !!document.getElementById('admin-sub-bugs'),"
                    " tag: document.querySelectorAll('#test-bug-report-admin').length})"
                )
                fail_counts = {
                    name: len([u for u in fail_requests if name in u])
                    for name in ("bug-report-admin.js", "bug-events-view.js")
                }
                report["admin_fail"] = {"first": first, "second": second,
                                        "third": third, "requests": fail_counts}
                if "не загрузил" not in first["toast"]:
                    problem(f"отказ админки: нет сообщения о причине: {first}")
                if first["tabActive"]:
                    problem(f"отказ админки: пустой раздел остался открытым: {first}")
                if not first["tabs"]:
                    problem(f"отказ админки: после отказа ни один раздел не открыт: {first}")
                if first["module"]:
                    problem(f"отказ админки: модуль исполнен, хотя файл не загрузился: {first}")
                if "не загрузились" not in second["toast"]:
                    problem(f"отказ админки: подраздел «Жалобы» промолчал: {second}")
                if third["state"] != "loaded" or not third["module"] or third["tag"] != 1:
                    problem(f"отказ админки: повтор не поднял раздел: {third}")
                if not third["section"]:
                    problem("отказ админки: после повтора нет раздела жалоб")
                if fail_counts["bug-events-view.js"] != 1:
                    problem("отказ админки: повтор скачал лишний файл группы: "
                            f"{fail_counts}")
                fail_ctx.close()
            except Exception as error:  # noqa: BLE001
                problem(f"отказ админки: проверка не выполнена: {error}")

            # ---------- 1г. отказ по правам: возвращается только разрешённый раздел ----------
            stage("1г. отказ по правам: возвращается только разрешённый раздел")
            # Круг 3 ревью: при отказе админки возвращался раздел, открытый до
            # нажатия, без проверки прав. Мастер, потерявший роль во время
            # загрузки группы, получал назад «Базу» (trucks), которой у него нет.
            # Проверяется настоящая матрица ролей: у мастера «Базы» нет —
            # возвращается «Линия»; у старшего прораба «База» есть — она и
            # возвращается, а повторное нажатие по «Админ» не затирает прежний
            # раздел. Сообщение об отказе должно быть одно на действие, хотя
            # обработчиков у общего промиса группы несколько.
            READ_STATE = (
                "() => ({"
                " tabs: [...document.querySelectorAll('.tab-content.active')].map(e => e.id),"
                " nav: [...document.querySelectorAll('.nav-btn.active')].map(e => e.id),"
                " toast: String((document.getElementById('toast') || {}).textContent || ''),"
                " saved: (() => { try { return localStorage.getItem('wt-last-tab') || ''; }"
                "  catch (error) { return ''; } })()})"
            )
            WAIT_DENIED = (
                "() => (document.getElementById('tab-admin') || {})"
                " .classList.contains('active') !== true"
                " && String((document.getElementById('toast') || {}).textContent || '')"
                "  .indexOf('Только админ') >= 0"
            )
            WAIT_OPEN = (
                "() => (document.getElementById('tab-%s') || {})"
                " .classList.contains('active') === true"
            )
            try:
                perm_ctx = browser.new_context(
                    viewport={"width": 393, "height": 852}, is_mobile=True,
                    has_touch=True, service_workers="block",
                )
                perm_page = perm_ctx.new_page()
                perm_page.set_default_timeout(args.timeout)
                perm_errors = []
                perm_page.on(
                    "console",
                    lambda message: perm_errors.append(message.text)
                    if message.type == "error" else None,
                )
                perm_page.on("pageerror",
                             lambda e: problem(f"права и раздел, ошибка страницы: {e}"))
                perm_page.goto(base + page_name, wait_until="load", timeout=args.timeout)
                perm_page.wait_for_function(
                    JS % "return typeof switchTab === 'function' && typeof state === 'object';",
                    timeout=args.timeout,
                )
                # (а) «База» разрешена прорабу, но не мастеру.
                perm_page.evaluate(SET_ROLE, "foreman")
                perm_page.evaluate(
                    "() => switchTab('trucks', document.getElementById('nav-trucks'))"
                )
                perm_page.wait_for_function(WAIT_OPEN % "trucks", timeout=10000)
                perm_page.evaluate(
                    "() => { currentUserRole = 'admin';"
                    " switchTab('admin', document.getElementById('nav-admin'));"
                    " currentUserRole = 'master'; }"
                )
                perm_page.wait_for_function(WAIT_DENIED, timeout=20000)
                perm_page.wait_for_timeout(200)
                master_after = perm_page.evaluate(READ_STATE)
                # (б) Повтор по «Админ» во время загрузки не затирает прежний
                # раздел: у старшего прораба «База» разрешена, значит именно
                # она и должна вернуться.
                perm_page.evaluate(SET_ROLE, "foreman")
                perm_page.evaluate(
                    "() => switchTab('trucks', document.getElementById('nav-trucks'))"
                )
                perm_page.wait_for_function(WAIT_OPEN % "trucks", timeout=10000)
                perm_page.evaluate(
                    "() => { currentUserRole = 'admin';"
                    " const nav = document.getElementById('nav-admin');"
                    " switchTab('admin', nav); switchTab('admin', nav);"
                    " currentUserRole = 'senior_foreman'; }"
                )
                perm_page.wait_for_function(WAIT_DENIED, timeout=20000)
                perm_page.wait_for_timeout(200)
                repeat_after = perm_page.evaluate(READ_STATE)
                denials = len([text for text in perm_errors if "Только админ" in text])
                report["admin_restore"] = {"master": master_after,
                                           "senior_foreman": repeat_after,
                                           "denials": denials}
                if master_after["tabs"] != ["tab-line"] or master_after["nav"] != ["nav-line"]:
                    problem("права: после отказа мастеру вернули запрещённый раздел: "
                            f"{master_after}")
                if master_after["saved"] != "line":
                    problem("права: после отказа сохранён запрещённый раздел: "
                            f"{master_after['saved']!r}")
                if repeat_after["tabs"] != ["tab-trucks"]:
                    problem("права: повторное нажатие по «Админ» затерло прежний "
                            f"раздел: {repeat_after['tabs']} вместо ['tab-trucks']")
                if denials != 2:
                    problem(f"права: сообщений об отказе {denials} вместо двух "
                            "(по одному на действие)")
                perm_ctx.close()
            except Exception as error:  # noqa: BLE001
                problem(f"права: возврат раздела после отказа не проверен: {error}")

            # ---------- 1д. человек ушёл с админки до отказа загрузки ----------
            stage("1д. человек ушёл с админки до отказа загрузки")
            # Круг 4 ревью. Пока группа админки грузится, человек может выбрать
            # другой раздел. Отказ загрузки не должен возвращать его назад и
            # перезаписывать сохранённый раздел: он сам решил, куда идти.
            # Раньше обработчик отказа звал восстановление без проверки, что
            # админка ещё открыта, и уводил с «Линии» на прежнюю «Базу».
            WAIT_LOAD_FAILED = (
                "() => window.__wtLazy.state('admin') === 'failed'"
                " && String((document.getElementById('toast') || {}).textContent || '')"
                "  .indexOf('не загрузил') >= 0"
            )
            race_ctx = None
            try:
                race_ctx = browser.new_context(
                    viewport={"width": 393, "height": 852}, is_mobile=True,
                    has_touch=True, service_workers="block",
                )
                race_page = race_ctx.new_page()
                race_page.set_default_timeout(args.timeout)
                race_page.on("pageerror",
                             lambda e: problem(f"уход с админки, ошибка страницы: {e}"))
                # Запрос группы держим незавершённым, чтобы уйти на «Линию»
                # ДО отказа, а не гонять таймеры наугад.
                held = {"route": None}
                race_page.route(
                    "**/bug-report-admin.js",
                    lambda route: held.update(route=route),
                )
                race_page.goto(base + page_name, wait_until="load", timeout=args.timeout)
                race_page.wait_for_function(
                    JS % "return typeof switchTab === 'function' && typeof state === 'object';",
                    timeout=args.timeout,
                )
                # Прежний раздел — «База»: администратору она разрешена, поэтому
                # без защиты отказ вернул бы именно её, а не выбранную «Линию».
                race_page.evaluate(SET_ROLE, "admin")
                race_page.evaluate(
                    "() => switchTab('trucks', document.getElementById('nav-trucks'))"
                )
                race_page.wait_for_function(WAIT_OPEN % "trucks", timeout=10000)
                race_page.evaluate(
                    "() => switchTab('admin', document.getElementById('nav-admin'))"
                )
                # Ждём, пока запрос группы реально дойдёт до заглушки.
                deadline = time.monotonic() + 10
                while held["route"] is None and time.monotonic() < deadline:
                    race_page.wait_for_timeout(50)
                race_page.evaluate(
                    "() => switchTab('line', document.getElementById('nav-line'))"
                )
                race_page.wait_for_function(WAIT_OPEN % "line", timeout=10000)
                if held["route"] is None:
                    problem("уход с админки: запрос группы не дошёл до заглушки")
                else:
                    held["route"].abort()
                race_page.wait_for_function(WAIT_LOAD_FAILED, timeout=20000)
                race_page.wait_for_timeout(300)
                race_after = race_page.evaluate(READ_STATE)
                report["admin_race"] = race_after
                if race_after["tabs"] != ["tab-line"] or race_after["nav"] != ["nav-line"]:
                    problem("уход с админки: отказ вернул прежний раздел: "
                            f"{race_after}")
                if race_after["saved"] != "line":
                    problem("уход с админки: отказ перезаписал сохранённый раздел: "
                            f"{race_after['saved']!r}")
            except Exception as error:  # noqa: BLE001
                problem(f"уход с админки: проверка не выполнена: {error}")
            finally:
                if race_ctx is not None:
                    race_ctx.close()

            # ---------- 1е. успешная загрузка забывает прежний раздел ----------
            stage("1е. успешная загрузка забывает прежний раздел")
            # Круг 4 ревью. После успешного открытия админки запомненный раздел
            # надо забыть. Иначе следующее снятие роли вернёт раздел, открытый
            # когда-то раньше, а не тот, что был перед повторным нажатием.
            forget_ctx = None
            try:
                forget_ctx = browser.new_context(
                    viewport={"width": 393, "height": 852}, is_mobile=True,
                    has_touch=True, service_workers="block",
                )
                forget_page = forget_ctx.new_page()
                forget_page.set_default_timeout(args.timeout)
                forget_page.on("pageerror",
                               lambda e: problem(f"забывание раздела, ошибка страницы: {e}"))
                forget_page.goto(base + page_name, wait_until="load", timeout=args.timeout)
                forget_page.wait_for_function(
                    JS % "return typeof switchTab === 'function' && typeof state === 'object';",
                    timeout=args.timeout,
                )
                forget_page.evaluate(SET_ROLE, "admin")
                forget_page.evaluate(
                    "() => switchTab('trucks', document.getElementById('nav-trucks'))"
                )
                forget_page.wait_for_function(WAIT_OPEN % "trucks", timeout=10000)
                # Первое открытие админки — успешное.
                forget_page.evaluate(
                    "() => switchTab('admin', document.getElementById('nav-admin'))"
                )
                forget_page.wait_for_function(JS % f"return ({READY['admin']});", timeout=25000)
                forget_page.wait_for_timeout(300)
                forget_page.evaluate(
                    "() => switchTab('line', document.getElementById('nav-line'))"
                )
                forget_page.wait_for_function(WAIT_OPEN % "line", timeout=10000)
                # Повторное открытие, но роль снимаем в том же такте: отказ
                # обязан вернуть «Линию» (раздел перед ЭТИМ нажатием), а не
                # «Базу» из самого первого открытия.
                forget_page.evaluate(
                    "() => { switchTab('admin', document.getElementById('nav-admin'));"
                    " currentUserRole = 'foreman'; }"
                )
                forget_page.wait_for_function(WAIT_DENIED, timeout=20000)
                forget_page.wait_for_timeout(200)
                forget_after = forget_page.evaluate(READ_STATE)
                report["admin_forget"] = forget_after
                if forget_after["tabs"] != ["tab-line"] or forget_after["nav"] != ["nav-line"]:
                    problem("забывание раздела: отказ вернул давний раздел: "
                            f"{forget_after}")
                if forget_after["saved"] != "line":
                    problem("забывание раздела: сохранён давний раздел: "
                            f"{forget_after['saved']!r}")
            except Exception as error:  # noqa: BLE001
                problem(f"забывание раздела: проверка не выполнена: {error}")
            finally:
                if forget_ctx is not None:
                    forget_ctx.close()

            # ---------- 2. матрица ролей для истории ----------
            stage("2. матрица ролей для истории")
            role_expect = {
                "admin": True,
                "foreman": True,
                "senior_foreman": True,
                "master": False,
                "observer": False,
                "viewer": False,
            }
            role_results = {}
            history_first = history_repeat = None
            history_ms = keyboard_ms = None
            try:
                for role, allowed in role_expect.items():
                    page.evaluate(SET_ROLE, role)
                    page.wait_for_timeout(120)
                    disabled = page.evaluate(
                        "() => document.querySelector('#mainHeader .version-text').disabled"
                    )
                    # Кнопка версии есть и на экране входа: право одно, поэтому
                    # оба состояния обязаны совпадать.
                    auth_disabled = page.evaluate(
                        "() => { const b = document.getElementById('authVersionText');"
                        " return b ? b.disabled : null; }"
                    )
                    role_results[role] = {"history_disabled": disabled,
                                          "auth_disabled": auth_disabled}
                    if auth_disabled is None:
                        problem("права: кнопки версии на экране входа нет")
                    elif auth_disabled != disabled:
                        problem(f"права: роль {role} — кнопки версии расходятся: "
                                f"шапка {disabled}, экран входа {auth_disabled}")
                    if disabled == allowed:
                        problem(f"права: роль {role} — кнопка версии "
                                f"{'отключена' if disabled else 'доступна'}, ожидалось "
                                f"{'доступна' if allowed else 'отключена'}")
                    if not allowed:
                        before = count("release-history.js")
                        page.evaluate(
                            "() => { const b = document.querySelector('#mainHeader .version-text');"
                            " if (!b.disabled) b.click(); }"
                        )
                        page.wait_for_timeout(400)
                        if count("release-history.js") != before:
                            problem(f"права: роль {role} без права всё равно запросила историю")
                        if page.evaluate("() => !!document.getElementById('releaseHistoryDialog')"):
                            problem(f"права: роль {role} без права всё равно открыла историю")

                # Доступный раздел: первое открытие двойным нажатием.
                page.evaluate(SET_ROLE, "foreman")
                page.wait_for_function(
                    JS % "return !!document.querySelector('#mainHeader .version-text')"
                          " && !document.querySelector('#mainHeader .version-text').disabled;",
                    timeout=5000,
                )
                page.evaluate(
                    "() => { const b = document.querySelector('#hdrVersionLabel');"
                    " b.click(); b.click(); }"
                )
                history_ms = wait_appeared(page, "history")
                page.wait_for_function(JS % f"return ({READY['history']});", timeout=15000)
                history_first = count("release-history.js")
                page.evaluate("() => document.getElementById('releaseHistoryDialog').close()")
                # Окно удаляется по событию close: ждём, иначе следующий клик
                # попадёт в ещё существующее окно и ничего не откроет.
                page.wait_for_function(
                    "() => !document.getElementById('releaseHistoryDialog')", timeout=5000
                )

                # Повтор мышью.
                page.evaluate("() => document.querySelector('#hdrVersionLabel').click()")
                wait_appeared(page, "history", 10000)
                page.evaluate("() => document.getElementById('releaseHistoryDialog').close()")
                page.wait_for_function(
                    "() => !document.getElementById('releaseHistoryDialog')", timeout=5000
                )

                # Повтор с клавиатуры: кнопка в фокусе, Enter.
                page.evaluate("() => document.querySelector('#hdrVersionLabel').focus()")
                page.keyboard.press("Enter")
                keyboard_ms = wait_appeared(page, "history", 10000)
                history_repeat = count("release-history.js")
                dialogs = page.evaluate(
                    "() => document.querySelectorAll('#releaseHistoryDialog').length"
                )
                report["groups"]["history"].update(
                    {"loads": history_repeat, "first_loads": history_first,
                     "dialogs": dialogs, "roles": role_results,
                     "first_open_ms": history_ms, "keyboard_open_ms": keyboard_ms}
                )
                if history_first != 1 or history_repeat != 1:
                    problem(f"история: файл запрошен {history_repeat} раз(а) вместо одного")
                if dialogs != 1:
                    problem(f"история: окон истории {dialogs} вместо одного")
            except Exception as error:  # noqa: BLE001 — отчёт важнее типа ошибки
                problem(f"история: проверка не выполнена: {error}")
            page.evaluate("() => { const d = document.getElementById('releaseHistoryDialog'); if (d) d.close(); }")

            # ---------- 3. игры: видимость, награды до открытия, касание, повтор ----------
            stage("3. игры: видимость, награда, касание, повтор")
            # Игры не привязаны к роли: их показывает флаг arcade_enabled (в т.ч.
            # наблюдателям — так записано в настройках). Проверяем, что кнопка
            # видна активному пользователю и исчезает, когда игры выключены.
            try:
                page.evaluate(SET_ROLE, "observer")
                page.wait_for_timeout(150)
                observer_visible = not page.evaluate(
                    "() => document.getElementById('arcade-entry').hidden"
                )
                page.evaluate(
                    "() => { appConfig.testReviewFlags = "
                    "{...(appConfig.testReviewFlags || {}), arcade_enabled: false};"
                    " window.dispatchEvent(new Event('review-flags-changed'));"
                    " window.__wtArcadeSync(); }"
                )
                page.wait_for_timeout(150)
                flag_off_hidden = page.evaluate(
                    "() => document.getElementById('arcade-entry').hidden"
                )
                page.evaluate(
                    "() => { appConfig.testReviewFlags = "
                    "{...(appConfig.testReviewFlags || {}), arcade_enabled: true};"
                    " window.dispatchEvent(new Event('review-flags-changed'));"
                    " window.__wtArcadeSync(); }"
                )
                page.evaluate(SET_ROLE, "foreman")
                page.wait_for_function(
                    JS % "return document.getElementById('arcade-entry')"
                          " && !document.getElementById('arcade-entry').hidden;",
                    timeout=5000,
                )

                # Награда до открытия игр: кошелёк живой, монеты начисляются,
                # а группа игр при этом не загружена.
                # Снимок экономики, как после ответа сервера: без него кошелёк
                # показывает «…» и награду не к чему прибавлять. Сначала ждём
                # настоящее число, потом начисляем и ждём прибавку.
                reward = page.evaluate(
                    "async () => {"
                    " appConfig.gameRewardSchedule = [{effectiveAt: Date.now() - 60000,"
                    " load: 5, arrive: 0, ttn: 0}];"
                    " nasGameReady = true;"
                    " nasGameSnapshot = {records: [], adjustments: [],"
                    " head: {gameRound: 0, bank: 0, actors: {}},"
                    " players: {local_check_user: {uid: 'local_check_user', net: 0}}};"
                    " const wallet = document.getElementById('game-wallet');"
                    # Карточка самосвала с кнопкой погрузки: монетка летит от
                    # кнопки в кошелёк, как в настоящем интерфейсе. Без неё
                    # анимация не запускается и число не меняется.
                    " let card = document.querySelector('.truck-card[data-truck-id=\"t1\"]');"
                    " if (!card) { card = document.createElement('div');"
                    "  card.className = 'truck-card'; card.dataset.truckId = 't1';"
                    "  card.style.cssText = 'position:fixed;left:10px;top:300px;width:200px;height:120px';"
                    "  const button = document.createElement('button');"
                    "  button.className = 'btn-quick';"
                    "  button.style.cssText = 'position:absolute;left:10px;top:10px;width:90px;height:44px';"
                    "  const icon = document.createElement('span');"
                    "  icon.className = 'game-button-coin'; icon.textContent = '🪙';"
                    "  button.appendChild(icon); card.appendChild(button); document.body.appendChild(card); }"
                    " const digits = () => Number((wallet.textContent.match(/\\d+/g) || []).join('')) || 0;"
                    " const ready = Date.now();"
                    " while (!/\\d/.test(wallet.textContent) && Date.now() - ready < 4000)"
                    " await new Promise(r => setTimeout(r, 100));"
                    " const before = wallet.textContent, beforeN = digits();"
                    " window.__gameCoinQueued({type: 'load', truckId: 't1', createdAt: Date.now()});"
                    " const queued = Date.now();"
                    " while (digits() < beforeN + 5 && Date.now() - queued < 5000)"
                    " await new Promise(r => setTimeout(r, 100));"
                    " const rect = wallet.getBoundingClientRect();"
                    " return {before: before, beforeN: beforeN, after: wallet.textContent,"
                    " afterN: digits(), hidden: wallet.hidden,"
                    " walletSize: [rect.width, rect.height],"
                    " games: !!document.getElementById('arcade-dialog')};"
                    "}"
                )
                if reward["hidden"]:
                    problem("игры: кошелёк скрыт у активного пользователя")
                if reward.get("afterN", 0) < reward.get("beforeN", 0) + 5:
                    problem(f"игры: награда +5 до открытия игр не начислилась: {reward}")
                if reward["games"]:
                    problem("игры: экран игр появился до нажатия (награда не должна его грузить)")

                # Двойное быстрое касание по 🎮: одна загрузка, один экран.
                page.tap("#arcade-entry")
                games_ms = wait_appeared(page, "games", 25000)
                page.wait_for_function(JS % f"return ({READY['games']});", timeout=25000)
                game_loads = count("road-arcade-ui.js")
                page.evaluate(
                    "() => { const d = document.getElementById('arcade-dialog');"
                    " if (d && d.open) d.close(); }"
                )
                page.wait_for_timeout(200)
                page.evaluate("() => document.getElementById('arcade-entry').click()")
                page.wait_for_timeout(600)
                game_loads_again = count("road-arcade-ui.js")
                arcade_dialogs = page.evaluate(
                    "() => document.querySelectorAll('#arcade-dialog').length"
                )
                # После загрузки группы видимостью кнопки 🎮 ведёт сам модуль
                # игр: кнопка не должна пропасть и не должна раздвоиться.
                arcade_after_load = page.evaluate(
                    "() => { const b = document.getElementById('arcade-entry');"
                    " return {hidden: b ? b.hidden === true : null,"
                    " count: document.querySelectorAll('#arcade-entry').length}; }"
                )
                wallet_after = page.evaluate(
                    "() => document.getElementById('game-wallet').textContent"
                )
                report["groups"]["games"].update(
                    {"loads": game_loads_again, "first_loads": game_loads,
                     "dialogs": arcade_dialogs, "observer_visible": observer_visible,
                     "flag_off_hidden": flag_off_hidden, "reward": reward,
                     "arcade_after_load": arcade_after_load,
                     "wallet_after": wallet_after, "first_open_ms": games_ms}
                )
                if not observer_visible:
                    problem("права: наблюдателю не видна кнопка 🎮 при включённых играх")
                if not flag_off_hidden:
                    problem("права: при выключенных играх кнопка 🎮 осталась видимой")
                if arcade_after_load["hidden"] is not False or arcade_after_load["count"] != 1:
                    problem(f"игры: после загрузки кнопка 🎮 пропала или раздвоилась: "
                            f"{arcade_after_load}")
                if game_loads != 1 or game_loads_again != 1:
                    problem(f"игры: модуль запрошен {game_loads_again} раз(а) вместо одного")
                if arcade_dialogs != 1:
                    problem(f"игры: экранов игр {arcade_dialogs} вместо одного")
                if wallet_after != reward["after"]:
                    problem(f"игры: после открытия игр баланс изменился сам: "
                            f"{reward['after']} → {wallet_after}")
            except Exception as error:  # noqa: BLE001
                problem(f"игры: проверка не выполнена: {error}")

            # ---------- 4. админка: полная матрица ролей, значок, открытие ----------
            stage("4. админка: роли, значок, открытие")
            try:
                # Все роли матрицы прав: право админа только у admin.
                admin_role_results = {}
                for role in ("foreman", "senior_foreman", "master", "observer", "viewer"):
                    page.evaluate(SET_ROLE, role)
                    page.wait_for_timeout(120)
                    before = count("bug-report-admin.js")
                    page.evaluate(
                        "() => switchTab('admin', document.getElementById('nav-admin'))"
                    )
                    page.wait_for_timeout(400)
                    loaded = count("bug-report-admin.js") - before
                    active = page.evaluate(
                        "() => { const t = document.getElementById('tab-admin');"
                        " return !!t && t.classList.contains('active'); }"
                    )
                    admin_role_results[role] = {"loads": loaded, "section": active}
                    if loaded or active:
                        problem(f"права: роль {role} без права админа загрузила "
                                f"({loaded}) или открыла админку ({active})")
                # Администратор: вход сам группу не поднимает, открытие — да.
                page.evaluate(SET_ROLE, "admin")
                page.wait_for_timeout(400)
                lazy_before_open = count("bug-report-admin.js") == 0
                page.evaluate("() => { window.__adminOpenAt = performance.now(); }")
                page.evaluate(
                    "() => switchTab('admin', document.getElementById('nav-admin'))"
                )
                page.wait_for_function(JS % f"return ({READY['admin']});", timeout=25000)
                admin_ms = page.evaluate(
                    "() => Math.round(performance.now() - window.__adminOpenAt)"
                )
                admin_loads = count("bug-report-admin.js")
                page.evaluate("() => switchTab('line', null)")
                page.evaluate("() => switchAdminTab('bugs', null)")
                page.wait_for_timeout(600)
                admin_loads_again = count("bug-report-admin.js")
                report["groups"]["admin"].update(
                    {"loads": admin_loads_again, "first_loads": admin_loads,
                     "roles": admin_role_results,
                     "lazy_before_open": lazy_before_open,
                     "first_open_ms": admin_ms}
                )
                if not lazy_before_open:
                    problem("админка: вход администратора поднял группу до открытия вкладки")
                if admin_loads != 1 or admin_loads_again != 1:
                    problem(f"админка: модуль запрошен {admin_loads_again} раз(а) вместо одного")
                if page.evaluate(
                    "() => document.querySelectorAll('#test-bug-report-admin').length"
                ) != 1:
                    problem("админка: после загрузки в документе два тега с одним id")
            except Exception as error:  # noqa: BLE001
                problem(f"админка: проверка не выполнена: {error}")

            # ---------- 5. экспорт: загрузка по требованию и реальная работа ----------
            stage("5. экспорт: загрузка и отрисовка")
            try:
                page.evaluate("() => { window.__exportAt = performance.now(); }")
                page.evaluate("() => window.__wtLazy.load('export')")
                page.wait_for_function(JS % f"return ({READY['export']});", timeout=25000)
                export_ms = page.evaluate(
                    "() => Math.round(performance.now() - window.__exportAt)"
                )
                export_loads = count("html2pdf-0.10.1")
                page.evaluate("() => window.__wtLazy.load('export')")
                page.wait_for_timeout(300)
                export_loads_again = count("html2pdf-0.10.1")
                # Настройки те же, что у продукта (08-png-export.js): явные
                # width/height/windowWidth/windowHeight, иначе html2canvas
                # возвращает пустой холст. Проверяем холст, картинку и PDF.
                rendered = page.evaluate(
                    "async () => { const d = document.createElement('div');"
                    " d.textContent = 'локальный тест экспорта';"
                    " d.style.cssText = 'position:fixed;left:-9999px;width:600px;height:200px;"
                    "background:#fff;color:#000;font:16px sans-serif';"
                    " document.body.append(d);"
                    " const W = Math.max(window.innerWidth, 600);"
                    " const H = Math.max(window.innerHeight, 200);"
                    " const options = {margin: 0, html2canvas: {scale: 1, logging: false,"
                    " backgroundColor: '#ffffff', width: 600, height: 200,"
                    " windowWidth: W, windowHeight: H},"
                    " jsPDF: {unit: 'px', format: 'a4'}};"
                    " try {"
                    "  const canvas = await window.html2pdf().set(options).from(d)"
                    "   .toCanvas().get('canvas');"
                    "  const img = await window.html2pdf().set(options).from(d)"
                    "   .toImg().get('img');"
                    "  const pdf = String(await window.html2pdf().set(options).from(d)"
                    "   .outputPdf('datauristring'));"
                    "  return {w: canvas.width, h: canvas.height,"
                    "   imgW: img.width, imgH: img.height, imgLen: String(img.src).length,"
                    "   pdfHead: pdf.slice(0, 30), pdfLen: pdf.length};"
                    " } catch (error) {"
                    "  return {error: String(error && error.message || error)};"
                    " } finally { d.remove(); } }"
                )
                report["groups"]["export"].update(
                    {"loads": export_loads_again, "first_loads": export_loads,
                     "first_open_ms": export_ms, "render": rendered}
                )
                if export_loads != 1 or export_loads_again != 1:
                    problem(f"экспорт: библиотека запрошена {export_loads_again} раз(а) вместо одного")
                if not rendered or rendered.get("error"):
                    problem(f"экспорт: html2pdf не смог нарисовать узел: {rendered}")
                elif (rendered.get("w"), rendered.get("h")) != (600, 200):
                    problem(f"экспорт: холст не совпал с узлом 600×200: {rendered}")
                elif rendered.get("imgLen", 0) < 500:
                    problem(f"экспорт: картинка пустая: {rendered}")
                elif not str(rendered.get("pdfHead", "")).startswith("data:application/pdf"):
                    problem(f"экспорт: PDF не собран: {rendered}")
            except Exception as error:  # noqa: BLE001
                problem(f"экспорт: проверка не выполнена: {error}")

            ctx.close()

            # ---------- 5б. отказ посреди группы и повтор без двойного запуска ----------
            stage("5б. отказ посреди группы и повтор")
            # Уточнение контроллера 14.12: если файл группы не загрузился, повтор
            # не должен заново скачивать и исполнять уже загруженные файлы —
            # иначе модули создают вторые окна, настройки и слушатели.
            try:
                retry_ctx = browser.new_context(
                    viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True,
                    service_workers="block",
                )
                retry_page = retry_ctx.new_page()
                retry_page.set_default_timeout(args.timeout)
                retry_requests = []
                retry_page.on("request", lambda r: retry_requests.append(r.url))
                retry_page.on("pageerror",
                              lambda e: problem(f"повтор, ошибка страницы: {e}"))
                broken = {"on": True}
                retry_page.route(
                    "**/road-arcade-sound.js",
                    lambda route: route.abort() if broken["on"] else route.continue_(),
                )
                retry_page.goto(base + page_name, wait_until="load", timeout=args.timeout)
                retry_page.wait_for_function(
                    JS % "return typeof switchTab === 'function' && typeof state === 'object';",
                    timeout=args.timeout,
                )
                retry_page.evaluate(SET_ROLE, "foreman")
                retry_page.evaluate(
                    "() => { window.__lazyFirst = 'wait'; window.__wtLazy.load('games')"
                    " .then(() => { window.__lazyFirst = 'ok'; },"
                    "  error => { window.__lazyFirst = String(error); }); }"
                )
                retry_page.wait_for_function(
                    "() => window.__lazyFirst !== 'wait'", timeout=20000
                )
                first = retry_page.evaluate(
                    "() => ({state: window.__wtLazy.state('games'),"
                    " result: window.__lazyFirst, ready: window.__wtLazy.ready('games')})"
                )
                if first["result"] == "ok" or first["state"] != "failed":
                    problem(f"повтор: отказ группы не зафиксирован: {first}")
                first_counts = {
                    name: len([u for u in retry_requests if name in u])
                    for name in ("road-jokes-v1.js", "road-season-effects-v1.js",
                                 "road-arcade-sound.js")
                }
                # Сеть в порядке: повтор должен добрать только остаток группы.
                broken["on"] = False
                retry_page.evaluate(
                    "() => { window.__lazySecond = 'wait'; window.__wtLazy.load('games')"
                    " .then(() => { window.__lazySecond = 'ok'; },"
                    "  error => { window.__lazySecond = String(error); }); }"
                )
                retry_page.wait_for_function(
                    "() => window.__lazySecond !== 'wait'", timeout=25000
                )
                second = retry_page.evaluate(
                    "() => ({state: window.__wtLazy.state('games'),"
                    " result: window.__lazySecond, ready: window.__wtLazy.ready('games'),"
                    " jokes: document.querySelectorAll('#road-joke-toast').length,"
                    " jokeSettings: document.querySelectorAll('#road-jokes-choice').length,"
                    " season: document.querySelectorAll('#road-season-enabled').length,"
                    " soundTag: document.querySelectorAll('#road-arcade-sound').length,"
                    " cores: [typeof window.__roadJokesCore,"
                    "  typeof window.__seasonEffectsCore].join('/')})"
                )
                after_counts = {name: len([u for u in retry_requests if name in u])
                                for name in first_counts}
                report["retry"] = {"first": first, "second": second,
                                   "requests_first": first_counts,
                                   "requests_after": after_counts}
                if second["result"] != "ok" or not second["ready"]:
                    problem(f"повтор: остаток группы не загрузился: {second}")
                if after_counts["road-jokes-v1.js"] != 1:
                    problem(f"повтор: уже исполненный файл группы запрошен снова: "
                            f"{after_counts}")
                if after_counts["road-season-effects-v1.js"] != 1:
                    problem(f"повтор: уже исполненный файл группы запрошен снова: "
                            f"{after_counts}")
                # Индикаторы двойного исполнения: то, что модуль создаёт при
                # загрузке. Слой сезона (#road-season-layer) появляется только
                # при отрисовке, поэтому его здесь нет; вместо него — галочка
                # настроек сезона и сами ядра модулей.
                for key, label in (("jokes", "#road-joke-toast"),
                                   ("jokeSettings", "#road-jokes-choice"),
                                   ("season", "#road-season-enabled"),
                                   ("soundTag", "#road-arcade-sound")):
                    if second[key] != 1:
                        problem(f"повтор: элементов {label} {second[key]} вместо одного "
                                f"(модуль выполнился дважды)")
                if second["cores"] != "object/object":
                    problem(f"повтор: ядра модулей группы не на месте: {second['cores']}")
                retry_ctx.close()
            except Exception as error:  # noqa: BLE001
                problem(f"повтор: проверка не выполнена: {error}")

            # ---------- 6. планшет и широкий экран: шапка та же, группы не грузятся ----------
            stage("6. планшет и десктоп")
            for name, viewport in (("tablet", {"width": 820, "height": 1180}),
                                   ("desktop", {"width": 1280, "height": 800})):
                try:
                    wide_ctx = browser.new_context(viewport=viewport)
                    wide_page = wide_ctx.new_page()
                    wide_page.set_default_timeout(args.timeout)
                    wide_requests = []
                    wide_page.on("request", lambda r: wide_requests.append(r.url))
                    wide_page.on("pageerror",
                                 lambda e, n=name: problem(f"{n}, ошибка страницы: {e}"))
                    wide_page.goto(base + page_name, wait_until="load", timeout=args.timeout)
                    wide_page.wait_for_function(
                        JS % "return typeof switchTab === 'function';", timeout=args.timeout
                    )
                    wide_page.wait_for_timeout(1000)
                    wide = wide_page.evaluate(
                        "() => ({"
                        " version: !!document.querySelector('#mainHeader .version-text'),"
                        " arcade: !!document.getElementById('arcade-entry'),"
                        " arcadeHidden: (document.getElementById('arcade-entry') || {}).hidden === true"
                        "})"
                    )
                    hits = sorted({u.rsplit("/", 1)[-1] for u in wide_requests
                                   if any(n in u for group in GROUPS.values() for n in group)})
                    report[name] = {"dom": wide, "cold_requests": hits}
                    if not wide["version"] or not wide["arcade"]:
                        problem(f"{name}: в шапке нет номера версии или кнопки 🎮")
                    if hits:
                        problem(f"{name}: до открытия разделов запрошены файлы групп: "
                                + ", ".join(hits))
                    wide_ctx.close()
                except Exception as error:  # noqa: BLE001
                    problem(f"{name}: проверка не выполнена: {error}")

            # ---------- 7. офлайн: два разных случая ----------
            stage("7. офлайн: два случая")
            try:
                ctx2 = browser.new_context(
                    viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True
                )
                page2 = ctx2.new_page()
                page2.set_default_timeout(args.timeout)
                offline_errors = []
                page2.on("pageerror", lambda e: offline_errors.append(str(e)))
                page2.goto(base + page_name, wait_until="load", timeout=args.timeout)
                page2.wait_for_function(
                    "async () => { if (!('serviceWorker' in navigator)) return false;"
                    " const r = await navigator.serviceWorker.getRegistration();"
                    " return !!(r && r.active); }",
                    timeout=args.timeout,
                )
                page2.wait_for_function(
                    "async () => { const keys = await caches.keys(); return keys.length > 0; }",
                    timeout=args.timeout,
                )
                page2.wait_for_timeout(2000)
                cached = page2.evaluate(
                    "async () => { const keys = await caches.keys(); let n = 0;"
                    " for (const k of keys) { const c = await caches.open(k);"
                    " n += (await c.keys()).length; } return {keys: keys.length, entries: n}; }"
                )
                # (а) история уже загружалась страницей — теперь без сети.
                page2.evaluate(SET_ROLE, "foreman")
                page2.evaluate("() => document.querySelector('#hdrVersionLabel').click()")
                wait_appeared(page2, "history")
                page2.evaluate(
                    "() => document.getElementById('releaseHistoryDialog').close()"
                )
                ctx2.set_offline(True)
                page2.reload(wait_until="load", timeout=args.timeout)
                page2.wait_for_function(
                    JS % "return typeof switchTab === 'function';", timeout=args.timeout
                )
                page2.evaluate(SET_ROLE, "foreman")
                page2.evaluate("() => document.querySelector('#hdrVersionLabel').click()")
                offline_history = False
                try:
                    wait_appeared(page2, "history")
                    offline_history = True
                except Exception as error:  # noqa: BLE001
                    problem(f"офлайн: загруженная ранее история не открылась без сети: {error}")
                # (б) игры страница ни разу не запрашивала — их положил в кэш
                # service worker при установке. Это не «работает офлайн с первого
                # раза», а «уже закэшировано».
                page2.evaluate(
                    "() => { const d = document.getElementById('releaseHistoryDialog');"
                    " if (d) d.close(); }"
                )
                page2.wait_for_function(
                    "() => !document.getElementById('releaseHistoryDialog')", timeout=5000
                )
                offline_games = False
                try:
                    page2.tap("#arcade-entry")
                    wait_appeared(page2, "games", 20000)
                    offline_games = True
                except Exception as error:  # noqa: BLE001
                    problem(f"офлайн: игры из кэша воркера не открылись без сети: {error}")
                report["offline"] = {
                    "cache": cached,
                    "history_opened": offline_history,
                    "games_opened_from_worker_cache": offline_games,
                    "errors": offline_errors,
                }
                if offline_errors:
                    problem(f"офлайн: ошибки страницы: {offline_errors[:3]}")
                ctx2.close()
            except Exception as error:  # noqa: BLE001
                problem(f"офлайн: проверка не выполнена: {error}")

            browser.close()
    finally:
        server.shutdown()

    if failures:
        problem(f"не загрузились свои ресурсы: {failures[:5]}")
    report["problems"] = problems
    if args.json:
        Path(args.json).parent.mkdir(parents=True, exist_ok=True)
        Path(args.json).write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")

    if problems:
        for text in problems:
            print(f"[ОШИБКА] {text}")
        return 1
    print("[OK] отложенные группы: до открытия не грузятся, права держат, "
          "повтор и офлайн работают")
    return 0


if __name__ == "__main__":
    sys.exit(main())
