#!/usr/bin/env python3
"""Chromium-проверка компактной шапки: ≤ 74 px на телефоне 393×852.

Решение владельца 01.12.2026: шапка в нулевую строку 16 px и две по 28 px:
  0) номер версии закреплён слева, правее бегущей строкой — состояние связи;
  1) связь и «Кто онлайн» одним значком, имя пользователя, дальше монеты, игры
     и настройки — в этом порядке;
  2) дата, значок дня/ночи, адрес объекта с настройкой линии, самосвалы,
     объём, рейсы.

Почему страница собирается на месте, а не открывается собранная: собранный
index-working-test.html несёт шапку и CSS прошлого build id, а живые модули
(монеты, аркада) при загрузке прячут свои значки до входа в аккаунт. Здесь
берётся ровно та разметка шапки, что уйдёт в следующую сборку, плюс значки
игровых модулей в том порядке, в каком их ставит код, и подключаются
настоящие CSS-файлы. Замер честный и не требует сборки.

Проверяется:
  * высота #mainHeader ≤ 74 px в тёмной и светлой теме;
  * у строк шапки нет горизонтальной прокрутки (scrollWidth);
  * порядок первой строки: связь → человек → монеты → игры → настройки;
  * все кнопки первой строки одной высоты 28 px;
  * адрес объекта не сжат до нечитаемого;
  * снимки шапки: /tmp/opencode/shots/header-new-{dark,light}.png.

Запуск: python3 tests/global/header-compact-browser.py
"""
import re
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
import style_module_sources  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
SHOTS = Path("/tmp/opencode/shots")
MAX_HEIGHT = 74

# Тёмная тема — переменные style-04.css. Светлая — те же имена с обычными для
# светлого фона значениями (как в светлых темах магазина), чтобы проверить
# читаемость шапки, а не только тёмный вариант.
LIGHT_VARS = (
    ":root{--bg:#f1f5f9;--card:#ffffff;--text:#0f172a;--muted:#64748b;"
    "--primary:#2563eb;--success:#15803d;--emerald:#059669;--warning:#b45309;"
    "--danger:#dc2626;--border:#cbd5e1;}"
)

# Значки игровых модулей и группа отмены стоят в первой строке между распоркой
# и настройками. Разметка совпадает с той, что создают game-coins-v2.js,
# road-arcade-ui.js и undo-redo.js.
GAME_NODES = """
  <div id="undoRedoGroup"><button id="historyBtn" class="undo-redo-btn" type="button">📜</button></div>
  <button id="game-wallet" type="button" aria-label="Монеты и рейтинг пользователей">🪙 1 234</button>
  <button id="arcade-entry" type="button" title="Мини-игры и рейтинг выигрышей"
          aria-label="Мини-игры и рейтинг выигрышей">🎮</button>
"""

# Данные рабочего экрана: объект, смена, цифры линии и число людей онлайн —
# ровно то, что шапка показывает в реальной работе.
FILL = """() => {
  document.getElementById('headerObject').textContent = 'Объект: Тест777';
  document.getElementById('shiftDate').textContent = '01.12';
  const kind = document.getElementById('shiftKind');
  kind.hidden = false;
  kind.textContent = '☀️';
  document.getElementById('activeLineCount').textContent = '3 маш.';
  document.getElementById('totalTrips').textContent = '12';
  document.getElementById('totalVolume').textContent = '86 м³';
  document.getElementById('userBadgeLabel').innerHTML = '👤 Пётр И. <span class="role-chip admin">👑 АДМИН</span>';

  // Состояние связи и число людей онлайн — на объединённом значке.
  const conn = document.getElementById('hdrConnBtn');
  conn.dataset.state = 'ok';
  const count = document.getElementById('hdrOnlineCount');
  count.hidden = false;
  count.textContent = '4';

  // Кружок заявок рисует renderHeader() в 50-lobby.js поверх значка связи.
  const badge = document.createElement('span');
  badge.className = 'lobby-header-badge';
  badge.textContent = '2';
  badge.title = 'Заявки в мои смены';
  badge.setAttribute('aria-label', 'Заявок: 2');
  conn.appendChild(badge);

  // Сообщение нулевой строки: проверяем, что бегущая строка не сдвигает шапку.
  const status = document.getElementById('hdrStatusRow');
  status.dataset.state = 'error';
  document.getElementById('hdrStatusText').textContent =
    'Ошибка загрузки: nas-settings, nas-games · нажмите для подробностей';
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
  const topRow = document.querySelector('.top-row');
  // Порядок — визуальный (слева направо): модули вставляют значки когда
  // захотят, а место в строке задаёт CSS.
  const order = topRow ? Array.from(topRow.children)
    .filter(el => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0)
    .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)
    .map(el => el.id || el.className.split(' ')[0]) : [];
  const iconHeights = topRow ? Array.from(topRow.children)
    .filter(el => ['BUTTON', 'DIV'].includes(el.tagName) && el.id !== 'undoRedoGroup')
    .map(el => Math.round(el.getBoundingClientRect().height * 10) / 10) : [];
  return {
    header: box(document.getElementById('mainHeader')),
    statusRow: box(document.getElementById('hdrStatusRow')),
    statusTop: Math.round(document.getElementById('hdrStatusRow').getBoundingClientRect().top),
    lineBottom: Math.round(document.querySelector('.hdr-line-row').getBoundingClientRect().bottom),
    topRow: box(topRow),
    lineRow: box(document.querySelector('.hdr-line-row')),
    object: box(document.getElementById('headerObject')),
    gear: box(document.querySelector('.tabel-object-gear')),
    gearColor: (() => { const g = document.querySelector('.tabel-object-gear');
      return g ? getComputedStyle(g).color : null; })(),
    objectColor: (() => { const o = document.getElementById('headerObject');
      return o ? getComputedStyle(o).color : null; })(),
    connRadius: (() => { const c = document.getElementById('hdrConnBtn');
      return c ? getComputedStyle(c).borderRadius : null; })(),
    statusCursor: (() => { const r = document.getElementById('hdrStatusRow');
      return r ? getComputedStyle(r).cursor : null; })(),
    statusClickable: (() => { const r = document.getElementById('hdrStatusRow');
      return r ? (!!r.getAttribute('onclick') || r.getAttribute('role') === 'button') : null; })(),
    gapToGear: (() => { const o = document.getElementById('headerObject');
      const g = document.querySelector('.tabel-object-gear');
      return o && g ? Math.round(g.getBoundingClientRect().left - o.getBoundingClientRect().right) : null; })(),
    wallet: box(document.getElementById('game-wallet')),
    order: order,
    iconHeights: iconHeights,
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


def page_html():
    """Шапка с значками игровых модулей в том порядке, в каком их ставит код."""
    markup = header_markup()
    # Монеты и игры встают перед настройками, после распорки.
    markup = markup.replace('<button class="gear-btn"', GAME_NODES + '<button class="gear-btn"', 1)
    return (
        '<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8">'
        '<meta name="working-test-version" content="1.17.0"></head><body>'
        + markup
        + '<div class="container"></div></body></html>'
    )


def main():
    SHOTS.mkdir(parents=True, exist_ok=True)
    failures = []
    shots = []
    with sync_playwright() as play:
        browser = play.chromium.launch(headless=True, chromium_sandbox=False)
        try:
            context = browser.new_context(viewport={"width": 393, "height": 852},
                                          device_scale_factor=3, service_workers="block")
            page = context.new_page()
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.set_content(page_html(), wait_until="domcontentloaded")
            # Аудит 106, №43: style-04 — модуль из базы и файлов владельцев,
            # порядок склейки тот же, что в modules.json.
            source_dir = ROOT / "working-test" / "source"
            for css in style_module_sources.files(source_dir):
                page.add_style_tag(path=str(source_dir / css))
            for css in ("working-test/source/styles/style-05.css",
                        "working-test/source/styles/game-coins-style.css",
                        "working-test/source/styles/road-arcade-style.css"):
                page.add_style_tag(path=str(ROOT / css))
            page.evaluate(FILL)
            page.wait_for_timeout(300)

            for theme in ("dark", "light"):
                if theme == "light":
                    page.add_style_tag(content=LIGHT_VARS)
                    page.wait_for_timeout(200)
                data = page.evaluate(MEASURE)
                header = data["header"]
                print(f"[{theme}] шапка {header['height']} px; "
                      f"status {data['statusRow']['height']} px "
                      f"({data['statusRow']['scrollWidth']}/{data['statusRow']['clientWidth']}); "
                      f"top-row {data['topRow']['height']} px "
                      f"({data['topRow']['scrollWidth']}/{data['topRow']['clientWidth']}); "
                      f"line {data['lineRow']['height']} px "
                      f"({data['lineRow']['scrollWidth']}/{data['lineRow']['clientWidth']}); "
                      f"объект {data['object']['width']} px (зазор до ⚙ "
                      f"{data['gapToGear']} px); монеты {data['wallet']['width']} px; "
                      f"порядок {data['order']}")
                if header["height"] > MAX_HEIGHT:
                    failures.append(f"[{theme}] шапка {header['height']} px > {MAX_HEIGHT} px")
                for name in ("statusRow", "topRow", "lineRow"):
                    row = data[name]
                    if row is None:
                        failures.append(f"[{theme}] не найдена строка {name}")
                    elif row["overflow"] > 1:
                        failures.append(f"[{theme}] {name} вылезает за 393 px: "
                                        f"scrollWidth {row['scrollWidth']} > "
                                        f"clientWidth {row['clientWidth']}")
                # Строка состояния только показывает состояние: нажатия на
                # ней нет (решение владельца 01.12.2026).
                if data["statusClickable"] or data["statusCursor"] == "pointer":
                    failures.append(f"[{theme}] строка состояния выглядит нажимаемой")
                # Строка состояния — последняя в шапке (решение владельца
                # 01.12.2026): она ниже строки линии.
                if data["statusTop"] < data["lineBottom"] - 1:
                    failures.append(f"[{theme}] строка состояния выше строки линии: "
                                    f"{data['statusTop']} < {data['lineBottom']}")
                if abs(data["statusRow"]["height"] - 16) > 0.6:
                    failures.append(f"[{theme}] нулевая строка {data['statusRow']['height']} px вместо 16")
                # Адрес объекта не обрезается: шестерёнка стоит вплотную к
                # нему, а не растягивает адрес до края строки.
                if data["object"]["overflow"] > 1:
                    failures.append(f"[{theme}] адрес объекта обрезан: "
                                    f"scrollWidth {data['object']['scrollWidth']} > "
                                    f"clientWidth {data['object']['clientWidth']}")
                # Шестерёнка настройки линии: того же цвета, что адрес, и
                # вплотную к нему (решение владельца 01.12.2026).
                if data["gearColor"] != data["objectColor"]:
                    failures.append(f"[{theme}] шестерёнка {data['gearColor']} не того же "
                                    f"цвета, что адрес {data['objectColor']}")
                if data["gapToGear"] is None or data["gapToGear"] > 8:
                    failures.append(f"[{theme}] шестерёнка далеко от адреса: "
                                    f"{data['gapToGear']} px")
                # Значок связи и онлайна — круг, а не квадрат.
                if data["connRadius"] not in ("50%", "14px"):
                    failures.append(f"[{theme}] значок связи не круглый: "
                                    f"border-radius {data['connRadius']}")
                # Порядок первой строки — решение владельца 01.12.2026:
                # связь и онлайн, человек, дальше монеты, игры, настройки.
                # «Всё что хочешь» — свободное место и история действий.
                expected = ['hdrConnBtn', 'userBadgeLabel', 'undoRedoGroup',
                            'game-wallet', 'arcade-entry', 'gear-btn']
                known = [name for name in data["order"] if name in expected]
                if known != expected:
                    failures.append(f"[{theme}] порядок первой строки: {known}")
                # Все значки строки одного размера: 28 px.
                for height in data["iconHeights"]:
                    if abs(height - 28) > 0.6:
                        failures.append(f"[{theme}] значок первой строки {height} px вместо 28")
                if data["docOverflow"] > 1:
                    failures.append(f"[{theme}] страница прокручивается по горизонтали: "
                                    f"+{data['docOverflow']} px")
                shot = SHOTS / f"header-new-{theme}.png"
                page.screenshot(path=str(shot),
                                clip={"x": 0, "y": 0, "width": 393, "height": 300})
                shots.append(shot)

            if errors:
                failures.append("pageerror: " + repr(errors[:3]))
        finally:
            browser.close()

    for problem in failures:
        print("ПРОВАЛ:", problem)
    for shot in shots:
        print("снимок:", shot)
    print("ИТОГ:", "OK" if not failures else f"{len(failures)} провалов")
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
