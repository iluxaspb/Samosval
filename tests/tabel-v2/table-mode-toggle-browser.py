#!/usr/bin/env python3
"""Переключатель «только числа / полный вид» в строке импорта, экспорта и PDF.

Жалоба №4: владельцу нужен переключатель режима таблицы на той же строчке,
где «Импорт Excel», «Экспорт Excel» и «Поделиться PDF».

Chromium на собранной странице канала working-test. Проверяем: кнопка стоит
рядом с тремя кнопками обмена, режим переключается в обе стороны, выбор
сохраняется после перезагрузки, а на узком экране 393 px все четыре кнопки
остаются в одной строке без горизонтальной прокрутки (жалоба №11: раньше
переключатель уезжал на отдельную строку и занимал её целиком).

Жалоба №13: то же самое повторялось на телефонах 412–430 px и при крупном
системном шрифте — строка обмена переносилась, и «Вид: числа» оказывалась
одна на всю строку. Поэтому теперь проверяются несколько ширин и увеличенный
шрифт: строка обмена обязана оставаться в один ряд всегда.
"""
import datetime
import http.server
import threading
from pathlib import Path
from zoneinfo import ZoneInfo

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
TODAY = datetime.datetime.now(ZoneInfo("Europe/Moscow")).date().isoformat()

SETUP = """({today}) => {
  hasPermission = () => true;
  hasTabAccess = () => true;
  permissionsLoaded = true;
  currentUserRole = 'admin';
  currentUserStatus = 'active';
  // Канал working-test в обычной жизни работает через Ubuntu. Для прогона
  // без сервера включаем локальный режим, иначе Табель не смонтируется.
  isNasRuntime = () => false;
  currentUid = 'qa';
  document.body.setAttribute('data-perms-ready','1');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  state.objects = [{id:'obj-line', name:'Объект Линии', startDate:today}];
  state.shift = {
    id: 'shift-line', objectId: 'obj-line', objectName: 'Объект Линии',
    startDate: today, workShift: 'day', isActive: true,
  };
  state.trucks = [];
  state.truckStatus = {};
  state.logs = [];
  return true;
}"""

MODE = """() => {
  const tools = document.querySelector('.tn-transfer-tools');
  const button = tools?.querySelector('[data-action="table-mode"]');
  const main = document.querySelector('.tn-app main');
  const dock = document.querySelector('.tn-input-dock');
  return {
    inTools: !!button,
    pressed: button?.getAttribute('aria-pressed') ?? null,
    label: button?.textContent.trim() ?? null,
    visible: !!button && button.offsetParent !== null,
    simple: !!main && main.classList.contains('tn-simple-table'),
    dockHidden: dock ? dock.hidden : null,
    labels: tools ? [...tools.querySelectorAll('button')].map(b => b.textContent.trim()) : [],
    tops: tools ? [...tools.querySelectorAll('button')].map(b => Math.round(b.getBoundingClientRect().top)) : null,
    buttonRight: button ? button.getBoundingClientRect().right : null,
  };
}"""


def one_row(state):
    """Все кнопки строки обмена на одной высоте — значит, в один ряд."""
    tops = state.get("tops")
    if not tops or len(tops) != 4:
        return False, f"в строке обмена {len(tops or [])} кнопок вместо 4"
    if len(set(tops)) != 1:
        return False, f"строка обмена переносится, верх кнопок: {tops}"
    return True, ""


def open_table(page):
    page.locator('.tn-app [data-view="table"]').click()
    page.locator('.tn-grid').wait_for()


def start(page):
    page.evaluate(SETUP, {"today": TODAY})
    page.evaluate("openTabelV2()")
    page.locator(".tn-app").wait_for(timeout=15000)
    page.wait_for_timeout(400)
    open_table(page)


def main():
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    failures = []
    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(headless=True, chromium_sandbox=False)
            try:
                context = browser.new_context(
                    viewport={"width": 1060, "height": 850}, service_workers="block"
                )
                page = context.new_page()
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.goto(
                    f"http://127.0.0.1:{server.server_port}/index-working-test.html",
                    wait_until="domcontentloaded",
                )
                page.wait_for_timeout(1200)
                start(page)

                state = page.evaluate(MODE)
                if not state["inTools"]:
                    failures.append(
                        "в строке импорта/экспорта/PDF нет кнопки режима: "
                        + repr(state["labels"])
                    )
                    raise SystemExit(report(failures, errors))
                for label in ("Импорт Excel", "Экспорт Excel", "Поделиться PDF"):
                    if label not in state["labels"]:
                        failures.append(f"пропала кнопка «{label}»: " + repr(state["labels"]))
                ok, why = one_row(state)
                if not ok:
                    failures.append("на широком экране " + why + ": " + repr(state["tops"]))

                # По умолчанию таблица в режиме «только числа».
                if state["pressed"] != "true" or not state["simple"] or state["dockHidden"] is not True:
                    failures.append("стартовый режим не «только числа»: " + repr(state))
                if state["label"] != "Вид: числа":
                    failures.append("надпись кнопки не называет режим: " + repr(state["label"]))

                # Переключение в полный вид.
                page.locator('.tn-transfer-tools [data-action="table-mode"]').click()
                page.wait_for_function(
                    """() => !document.querySelector('.tn-app main')?.classList.contains('tn-simple-table')""",
                    timeout=10000,
                )
                full = page.evaluate(MODE)
                if full["pressed"] != "false" or full["simple"] or full["dockHidden"] is not False:
                    failures.append("переключение в полный вид не сработало: " + repr(full))
                if full["label"] != "Вид: полный":
                    failures.append("надпись в полном виде: " + repr(full["label"]))

                # Выбор сохраняется после перезагрузки страницы.
                page.reload(wait_until="domcontentloaded")
                page.wait_for_timeout(1200)
                start(page)
                after = page.evaluate(MODE)
                if after["pressed"] != "false" or after["simple"]:
                    failures.append("полный вид не сохранился после перезагрузки: " + repr(after))

                # И обратно в «только числа».
                page.locator('.tn-transfer-tools [data-action="table-mode"]').click()
                page.wait_for_function(
                    """() => document.querySelector('.tn-app main')?.classList.contains('tn-simple-table')""",
                    timeout=10000,
                )
                back = page.evaluate(MODE)
                if back["pressed"] != "true" or not back["simple"] or back["dockHidden"] is not True:
                    failures.append("возврат в «только числа» не сработал: " + repr(back))

                page.reload(wait_until="domcontentloaded")
                page.wait_for_timeout(1200)
                start(page)
                restored = page.evaluate(MODE)
                if restored["pressed"] != "true" or not restored["simple"]:
                    failures.append("«только числа» не сохранились после перезагрузки: " + repr(restored))

                if errors:
                    failures.append("pageerror: " + repr(errors[:3]))
                context.close()

                # Узкие экраны: строка обмена не переносится, страница не уезжает вбок.
                # Жалоба №13 (02.12.2026): на телефоне 412–430 px и при крупном
                # системном шрифте «Вид: числа» уезжала на отдельную строку —
                # поэтому проверяем несколько ширин и увеличенный шрифт.
                for width, font, label in (
                    (360, None, "360 px"),
                    (393, None, "393 px"),
                    (412, None, "412 px"),
                    (430, None, "430 px"),
                    # Увеличенный системный шрифт Android (масштаб 1.15):
                    # ровно тот случай, когда строка обмена перестала
                    # помещаться и «Вид: числа» уехала вниз.
                    (393, "12.65px", "393 px с крупным шрифтом"),
                    (412, "13.8px", "412 px с крупным шрифтом"),
                    (320, None, "320 px"),
                ):
                    narrow = browser.new_context(
                        viewport={"width": width, "height": 852},
                        device_scale_factor=3,
                        service_workers="block",
                    )
                    phone = narrow.new_page()
                    phone_errors = []
                    phone.on("pageerror", lambda e: phone_errors.append(str(e)))
                    phone.goto(
                        f"http://127.0.0.1:{server.server_port}/index-working-test.html",
                        wait_until="domcontentloaded",
                    )
                    phone.wait_for_timeout(1200)
                    start(phone)
                    if font:
                        # Крупный шрифт — как у телефона с увеличенным размером
                        # текста: именно так сумма кнопок переставала помещаться.
                        phone.add_style_tag(
                            content=".tn-transfer-tools button{font-size:%s !important}" % font
                        )
                        phone.wait_for_timeout(200)
                    phone_state = phone.evaluate(MODE)
                    if not phone_state["inTools"] or not phone_state["visible"]:
                        failures.append(
                            f"на узком экране {label} переключатель не виден: "
                            + repr(phone_state)
                        )
                    ok, why = one_row(phone_state)
                    if not ok:
                        failures.append(
                            f"на узком экране {label} " + why + ": "
                            + repr(phone_state["tops"])
                        )
                    overflow = phone.evaluate(
                        "() => document.documentElement.scrollWidth - document.documentElement.clientWidth"
                    )
                    if overflow > 1:
                        failures.append(
                            f"на узком экране {label} горизонтальная прокрутка: {overflow}px"
                        )
                    if phone_state["buttonRight"] and phone_state["buttonRight"] > width + 1:
                        failures.append(
                            f"переключатель выходит за экран {label}: "
                            + repr(phone_state["buttonRight"])
                        )
                    # Подписи кнопок должны читаться целиком: ужимаем строку
                    # отступами и шрифтом, а не многоточием.
                    if phone.evaluate(
                        """() => [...document.querySelectorAll('.tn-transfer-tools button')]
                              .some(b => b.scrollWidth > b.clientWidth + 1)"""
                    ):
                        failures.append(f"на экране {label} подписи кнопок обрезаны многоточием")
                    if phone_errors:
                        failures.append(
                            f"pageerror на узком экране {label}: " + repr(phone_errors[:3])
                        )
                    try:
                        phone.locator(".tn-transfer-tools").screenshot(
                            path=f"/tmp/opencode/table-mode-toggle-{width}{'-big' if font else ''}.png"
                        )
                    except Exception as shot:
                        print("снимок не сделан:", shot)
                    narrow.close()
            finally:
                browser.close()
    finally:
        server.shutdown()
        server.server_close()

    return report(failures, [])


def report(failures, errors):
    for problem in failures:
        print("ПРОВАЛ:", problem)
    print("ИТОГ:", "OK" if not failures else f"{len(failures)} провалов")
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
