#!/usr/bin/env python3
"""Chromium-проверка компактной шапки: ≤ 80 px на телефоне 393×852.

Решение владельца 01.12.2026: прежняя шапка занимала 203 px и съедала
полстраницы. Новая — две плотные строки: 46 px (связь, возврат в лобби,
объект, человек, настройки) и 28 px (цифры линии, действия по смене, версия).

Почему страница собирается на месте: собранный index-working-test.html несёт
шапку и CSS прошлого build id. Проверяем исходники, которые уйдут в следующую
сборку, — берём разметку шапки из working-test/source/shell.html и подключаем
working-test/source/styles/style-04.css и style-05.css поверх страницы. Так
замер честный и не требует сборки.

Проверяется:
  * высота #mainHeader ≤ 80 px в тёмной и светлой теме;
  * у .top-row и .hdr-stats-row нет горизонтальной прокрутки (scrollWidth);
  * нет pageerror;
  * снимки шапки: /tmp/opencode/shots/header-new-{dark,light}.png.

Запуск: python3 tests/global/header-compact-browser.py [index-working-test.html]
"""
import http.server
import re
import sys
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
PAGE = sys.argv[1] if len(sys.argv) > 1 else "index-working-test.html"
SHOTS = Path("/tmp/opencode/shots")
MAX_HEIGHT = 80

# Тёмная тема — переменные style-04.css. Светлая — те же имена с обычными для
# светлого фона значениями (как в светлых темах магазина), чтобы проверить
# читаемость шапки, а не только тёмный вариант.
LIGHT_VARS = (
    ":root{--bg:#f1f5f9;--card:#ffffff;--text:#0f172a;--muted:#64748b;"
    "--primary:#2563eb;--success:#15803d;--emerald:#059669;--warning:#b45309;"
    "--danger:#dc2626;--border:#cbd5e1;}"
)

# Данные рабочего экрана: объект, смена, цифры линии и кнопки смены/онлайн —
# ровно то, что шапка показывает в реальной работе.
FILL = """() => {
  const header = document.getElementById('mainHeader');
  header.style.display = '';
  const container = document.querySelector('.container');
  if (container) container.style.display = '';
  const nav = document.querySelector('nav');
  if (nav) nav.style.display = 'flex';
  // Экран входа и модалки закрывают шапку затемнением: для замера и снимка
  // именно шапки они не нужны (в приложении их снимает вход в аккаунт).
  ['authOverlay', 'lobbyScreen', 'pendingScreen', 'disabledScreen'].forEach(id => {
    const node = document.getElementById(id);
    if (node) node.style.display = 'none';
  });
  document.querySelectorAll('.modal, .pcm-overlay, .online-sheet-mount')
    .forEach(el => { el.style.display = 'none'; });

  document.getElementById('headerObject').textContent = 'Объект: Тест777';
  document.getElementById('shiftDate').textContent = '01.12.2026, день';
  document.getElementById('activeLineCount').textContent = '3 маш.';
  document.getElementById('totalTrips').textContent = '12';
  document.getElementById('totalVolume').textContent = '86 м³';
  document.getElementById('userBadgeLabel').textContent = '👤 Прораб Пётр Иванович';

  // Разметка та же, что рисует renderHeader() в 50-lobby.js.
  const box = document.getElementById('shiftHeaderLobby');
  box.hidden = false;
  box.innerHTML = '';
  const icon = (cls, glyph, label, action) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = cls;
    button.textContent = glyph;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.dataset.action = action;
    return button;
  };
  box.appendChild(icon('hdr-icon lobby-header-change', '🔄', 'Сменить смену', 'change'));
  const online = icon('hdr-icon lobby-header-online', '👥', 'Кто онлайн', 'online');
  box.appendChild(online);
  const badge = document.createElement('span');
  badge.className = 'lobby-header-badge';
  badge.textContent = '2';
  badge.title = 'Заявки в мои смены';
  badge.setAttribute('aria-label', 'Заявок: 2');
  online.appendChild(badge);
  return true;
}"""

MEASURE = """() => {
  const box = (el) => {
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    return {
      height: Math.round(rect.height * 10) / 10,
      width: Math.round(rect.width * 10) / 10,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      overflow: el.scrollWidth - el.clientWidth,
    };
  };
  return {
    header: box(document.getElementById('mainHeader')),
    topRow: box(document.querySelector('.top-row')),
    statsRow: box(document.querySelector('.hdr-stats-row')),
    date: box(document.getElementById('shiftDate')),
    version: box(document.querySelector('#mainHeader .version-text')),
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
}"""


def header_markup():
    """Разметка шапки из исходника — та, что уйдёт в следующую сборку."""
    shell = (ROOT / "working-test/source/shell.html").read_text(encoding="utf-8")
    match = re.search(r'<header id="mainHeader">.*?</header>', shell, re.S)
    if not match:
        raise SystemExit("в working-test/source/shell.html не найдена разметка шапки")
    return match.group(0)


def main():
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    SHOTS.mkdir(parents=True, exist_ok=True)
    failures = []
    shots = []
    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(headless=True, chromium_sandbox=False)
            try:
                context = browser.new_context(viewport={"width": 393, "height": 852},
                                              device_scale_factor=3, service_workers="block")
                page = context.new_page()
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.goto(f"http://127.0.0.1:{server.server_port}/{PAGE}",
                          wait_until="domcontentloaded")
                page.wait_for_timeout(2500)

                # Исходная шапка и исходные стили — то, что проверяем.
                page.evaluate("""(markup) => {
                  const old = document.getElementById('mainHeader');
                  const holder = document.createElement('div');
                  holder.innerHTML = markup;
                  old.replaceWith(holder.firstElementChild);
                }""", header_markup())
                for css in ("working-test/source/styles/style-04.css",
                            "working-test/source/styles/style-05.css",
                            "working-test/source/styles/game-coins-style.css"):
                    page.add_style_tag(path=str(ROOT / css))
                page.wait_for_timeout(300)
                page.evaluate(FILL)
                page.wait_for_timeout(300)

                for theme in ("dark", "light"):
                    if theme == "light":
                        page.add_style_tag(content=LIGHT_VARS)
                        page.wait_for_timeout(200)
                    data = page.evaluate(MEASURE)
                    header = data["header"]
                    print(f"[{theme}] шапка {header['height']} px; "
                          f"top-row {data['topRow']['height']} px "
                          f"({data['topRow']['scrollWidth']}/{data['topRow']['clientWidth']}); "
                          f"stats {data['statsRow']['height']} px "
                          f"({data['statsRow']['scrollWidth']}/{data['statsRow']['clientWidth']}); "
                          f"дата {data['date']['width']} px; версия {data['version']['width']} px")
                    if header["height"] > MAX_HEIGHT:
                        failures.append(f"[{theme}] шапка {header['height']} px > {MAX_HEIGHT} px")
                    for name in ("topRow", "statsRow"):
                        row = data[name]
                        if row is None:
                            failures.append(f"[{theme}] не найдена строка {name}")
                        elif row["overflow"] > 1:
                            failures.append(f"[{theme}] {name} вылезает за 393 px: "
                                            f"scrollWidth {row['scrollWidth']} > "
                                            f"clientWidth {row['clientWidth']}")
                    # Дата смены должна остаться узнаваемой, а не превратиться
                    # в «0…»: при полном наборе она сжимается первой.
                    if data["date"]["width"] < 40:
                        failures.append(f"[{theme}] дата смены сжата до "
                                        f"{data['date']['width']} px — не читается")
                    if data["version"]["width"] < 40:
                        failures.append(f"[{theme}] версия сжата до {data['version']['width']} px")
                    if data["docOverflow"] > 1:
                        failures.append(f"[{theme}] страница прокручивается по горизонтали: "
                                        f"+{data['docOverflow']} px")
                    shot = SHOTS / f"header-new-{theme}.png"
                    page.screenshot(path=str(shot),
                                    clip={"x": 0, "y": 0, "width": 393, "height": 260})
                    shots.append(shot)

                if errors:
                    failures.append("pageerror: " + repr(errors[:3]))
            finally:
                browser.close()
    finally:
        server.shutdown()

    for problem in failures:
        print("ПРОВАЛ:", problem)
    for shot in shots:
        print("снимок:", shot)
    print("ИТОГ:", "OK" if not failures else f"{len(failures)} провалов")
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
