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
  5. Админка: роль без права админа не грузит и не открывает раздел; у
     администратора группа поднимается после прав (значок жалоб), вкладка
     открывается, повторного запроса нет.
  6. Экспорт: html2pdf не запрашивается на старте; после загрузки группы
     window.html2pdf — функция, библиотека реально рисует узел в canvas,
     повторная загрузка второй запрос не делает.
  7. Офлайн, два разных случая: (а) история уже загружалась страницей —
     после перезагрузки без сети открывается из кэша; (б) игры страница не
     запрашивала ни разу — их положил в кэш service worker при установке,
     и без сети они тоже открываются. Это «уже закэшировано», а не «работает
     офлайн с первого раза».
  8. Ошибки страницы (pageerror) и ошибки загрузки своих ресурсов — отказ.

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
            ctx = browser.new_context(
                viewport={"width": 393, "height": 852},
                is_mobile=True,
                has_touch=True,
            )
            page = ctx.new_page()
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
                f"стена {round(cold_elapsed * 1000)} мс"
            )
            for group in GROUPS:
                data = report["groups"][group]
                print(
                    f"[ЗАМЕР] {group}: на старте запросов "
                    f"{len(data['cold_requests'])}, файлы группы "
                    f"{data['cold_bytes_raw']} Б "
                    f"({data['cold_bytes_gzip']} Б gzip)"
                )

            # ---------- 2. матрица ролей для истории ----------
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
                    role_results[role] = {"history_disabled": disabled}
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
                wallet_after = page.evaluate(
                    "() => document.getElementById('game-wallet').textContent"
                )
                report["groups"]["games"].update(
                    {"loads": game_loads_again, "first_loads": game_loads,
                     "dialogs": arcade_dialogs, "observer_visible": observer_visible,
                     "flag_off_hidden": flag_off_hidden, "reward": reward,
                     "wallet_after": wallet_after, "first_open_ms": games_ms}
                )
                if not observer_visible:
                    problem("права: наблюдателю не видна кнопка 🎮 при включённых играх")
                if not flag_off_hidden:
                    problem("права: при выключенных играх кнопка 🎮 осталась видимой")
                if game_loads != 1 or game_loads_again != 1:
                    problem(f"игры: модуль запрошен {game_loads_again} раз(а) вместо одного")
                if arcade_dialogs != 1:
                    problem(f"игры: экранов игр {arcade_dialogs} вместо одного")
                if wallet_after != reward["after"]:
                    problem(f"игры: после открытия игр баланс изменился сам: "
                            f"{reward['after']} → {wallet_after}")
            except Exception as error:  # noqa: BLE001
                problem(f"игры: проверка не выполнена: {error}")

            # ---------- 4. админка: права, значок, открытие, повтор ----------
            try:
                page.evaluate(SET_ROLE, "foreman")
                before = count("bug-report-admin.js")
                page.evaluate("() => switchTab('admin', null)")
                page.wait_for_timeout(600)
                foreman_admin_loads = count("bug-report-admin.js") - before
                foreman_admin_visible = page.evaluate(
                    "() => { const t = document.getElementById('tab-admin');"
                    " return !!t && t.classList.contains('active'); }"
                )
                page.evaluate(SET_ROLE, "admin")
                admin_started = time.monotonic()
                page.wait_for_function(JS % f"return ({READY['admin']});", timeout=25000)
                admin_ms = round((time.monotonic() - admin_started) * 1000)
                admin_loads = count("bug-report-admin.js")
                page.evaluate("() => switchTab('admin', null)")
                wait_appeared(page, "admin", 10000)
                page.evaluate("() => switchTab('line', null)")
                page.evaluate("() => switchAdminTab('bugs', null)")
                page.wait_for_timeout(600)
                admin_loads_again = count("bug-report-admin.js")
                report["groups"]["admin"].update(
                    {"loads": admin_loads_again, "first_loads": admin_loads,
                     "foreman_loads": foreman_admin_loads,
                     "foreman_section": foreman_admin_visible,
                     "first_open_ms": admin_ms}
                )
                if foreman_admin_loads != 0 or foreman_admin_visible:
                    problem("права: прораб без права админа загрузил или открыл админку")
                if admin_loads != 1 or admin_loads_again != 1:
                    problem(f"админка: модуль запрошен {admin_loads_again} раз(а) вместо одного")
            except Exception as error:  # noqa: BLE001
                problem(f"админка: проверка не выполнена: {error}")

            # ---------- 5. экспорт: загрузка по требованию и реальная работа ----------
            try:
                page.evaluate("() => window.__wtLazy.load('export')")
                page.wait_for_function(JS % f"return ({READY['export']});", timeout=25000)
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
                     "render": rendered}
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

            # ---------- 6. планшет и широкий экран: шапка та же, группы не грузятся ----------
            for name, viewport in (("tablet", {"width": 820, "height": 1180}),
                                   ("desktop", {"width": 1280, "height": 800})):
                try:
                    wide_ctx = browser.new_context(viewport=viewport)
                    wide_page = wide_ctx.new_page()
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
            try:
                ctx2 = browser.new_context(
                    viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True
                )
                page2 = ctx2.new_page()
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
