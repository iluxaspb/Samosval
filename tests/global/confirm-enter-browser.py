#!/usr/bin/env python3
"""Chromium-регрессия: Enter в окне подтверждения нажимает ту кнопку, что в фокусе.

Жалоба аудита 1.17.106 (13.12.2026): в окне `appConfirm` («Подтверждение»,
кнопки «Назад» и «Подтвердить») фокус ставится на «Подтвердить»; Shift+Tab
переносит его на «Назад», но Enter всё равно возвращал `true` — то есть
отмена превращалась в подтверждение. Опаснее всего там, где `appConfirm`
закрывает удаление: рейс, бэкап, смену.

Правило, которое проверяет этот прогон:
  * Enter и пробел нажимают ИМЕННО ту кнопку, которая в фокусе;
  * пока карточка въезжает и при автоповторе клавиши Enter и пробел ничего
    не подтверждают (удержанная клавиша с прошлого экрана не срабатывает);
  * Escape — всегда отмена;
  * явный клик и тап по кнопке дают её собственный ответ;
  * Tab и Shift+Tab не выпускают фокус из окна, даже если кнопка одна;
  * если фокус программно оказался на элементе фона, Enter и пробел перехватываются
    и фокус возвращается в окно — фон не нажимается за спиной подтверждения;
  * после закрытия фокус возвращается инициатору и не отбирается у
    следующего открытого окна;
  * `enterConfirms:false` запрещает Enter на «Подтвердить»;
  * окно APK (`focus:'cancel'`, «Установить»/«Позже») на Enter отвечает
    отменой;
  * каждое нажатие — не больше одного клика по кнопке, без двойного вызова.

Проверяется собранная страница канала (`index-working-test.html`): по
умолчанию берутся файлы сборки, как их видит пользователь. Ключ `--source`
подменяет `pretty-confirm.js` и `confirm-bridge.js` содержимым исходников
`working-test/source/features/` — для локального прогона до сборки.
Сеть наружу заблокирована, БД и секреты не нужны, `/tmp/opencode` и
`DISPLAY` не требуются: прогон идёт без окна, скриншот — только по `--shot`.

Песочница Chromium включается по умолчанию (как в CI). На хосте с
`apparmor_restrict_unprivileged_userns=1` локальный прогон делается с
`PLAYWRIGHT_CHROMIUM_SANDBOX=0`.

Запуск:
  python3 tests/global/confirm-enter-browser.py                    # сборка
  python3 tests/global/confirm-enter-browser.py --source           # исходники
  PLAYWRIGHT_CHROMIUM_SANDBOX=0 python3 … --source --shot /tmp/opencode/shots/confirm-enter.png
"""
import argparse
import http.server
import json
import os
import re
import sys
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_PAGE = "index-working-test.html"
SHOT = None
# Сколько раз загружался документ. Выход заканчивается перезагрузкой, поэтому
# лишняя загрузка = лишний выход.
DOCS = {"n": 0}
# Что именно отдано странице по ключу --source: путь → тело ответа. Нужно,
# чтобы доказать, что прогон шёл на изменённых исходниках, а не на сборке.
SERVED = {}


def core_bundle():
    """core.js из исходников — ровно так же, как его собирает
    tools/build-working-test.py: склейка core/*.js по порядку modules.json."""
    spec = json.loads((ROOT / "working-test" / "modules.json").read_text(encoding="utf8"))
    for module in spec["modules"]:
        if module["name"] != "core":
            continue
        return "".join((ROOT / "working-test" / "source" / part).read_text(encoding="utf8")
                       for part in module["sources"])
    raise SystemExit("в modules.json нет модуля core")


# Подмена адресов сборки исходниками — только по ключу --source.
SOURCES = {
    re.compile(r"/working-test/build/[0-9a-f]+/pretty-confirm\.js(\?|$)"):
        lambda: (ROOT / "working-test/source/features/pretty-confirm.js").read_text(encoding="utf8"),
    re.compile(r"/working-test/build/[0-9a-f]+/confirm-bridge\.js(\?|$)"):
        lambda: (ROOT / "working-test/source/features/confirm-bridge.js").read_text(encoding="utf8"),
    # Выход и экраны доступа живут в core.js (05-authentication.js внутри).
    re.compile(r"/working-test/build/[0-9a-f]+/core\.js(\?|$)"):
        lambda: core_bundle(),
}

# Открыть окно и запомнить ответ обещания. opts=None → настоящий appConfirm.
OPEN = """(opts) => {
  window.__res = 'PENDING'; window.__settled = false; window.__resolves = 0;
  const p = opts ? window.showConfirmModal('Тест', 'Тест', opts) : window.appConfirm('Тест');
  p.then(v => { window.__res = v; window.__settled = true; window.__resolves++; })
   .catch(e => { window.__res = 'ERR:' + e.message; window.__settled = true; window.__resolves++; });
}"""

# Быстрый Enter ДО таймера фокуса (он срабатывает через 100 мс): нажатие
# уходит в body, ни одна кнопка окна ещё не в фокусе.
OPEN_THEN_FAST_ENTER = """() => {
  window.__res = 'PENDING'; window.__settled = false; window.__resolves = 0;
  window.appConfirm('Тест').then(v => { window.__res = v; window.__settled = true; window.__resolves++; })
    .catch(e => { window.__res = 'ERR:' + e.message; window.__settled = true; window.__resolves++; });
  document.body.dispatchEvent(new KeyboardEvent('keydown',
    {key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true}));
}"""

ACTIVE = """() => {
  const a = document.activeElement;
  if (!a) return null;
  return {tag: a.tagName, text: (a.textContent || '').trim().slice(0, 24),
          cls: a.className || '', id: a.id || '',
          inCard: !!(a.closest && a.closest('.pcm-card'))};
}"""

# Экран ограничения доступа. Приложение показывает его при статусе disabled;
# без сервера состояние включается вручную — та же разметка, стили и слои,
# что видит пользователь (z-index 2147483646 из game-coins-style.css).
SHOW_RESTRICTED = """() => {
  const d = document.getElementById('disabledScreen');
  const auth = document.getElementById('authOverlay');
  if (auth) auth.style.display = 'none';
  document.getElementById('mainHeader').style.display = 'none';
  document.querySelector('.container').style.display = 'none';
  document.querySelector('nav').style.display = 'none';
  d.style.display = 'flex';
}"""

HIDE_RESTRICTED = """() => {
  document.getElementById('disabledScreen').style.display = 'none';
  document.getElementById('mainHeader').style.display = '';
  document.querySelector('.container').style.display = '';
  document.querySelector('nav').style.display = 'flex';
}"""

# Фактическое попадание: верхний элемент в центре кнопки — она сама.
HIT = """(sel) => {
  const el = document.querySelector(sel);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height) return {hit: false, top: 'zero-size'};
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  const top = document.elementFromPoint(x, y);
  return {x: x, y: y, hit: !!(top && (top === el || el.contains(top))),
          top: top ? (top.id || top.className || top.tagName) : null};
}"""

# Счётчик кликов по кнопкам окна: ловит двойной вызов (обработчик клавиши
# плюс собственная активация кнопки браузером).
WATCH_CLICKS = """() => {
  window.__clicks = 0;
  document.addEventListener('click', e => {
    const btn = e.target && e.target.closest && e.target.closest('.pcm-btn');
    if (btn) window.__clicks++;
  }, true);
}"""

# Штатный обработчик опроса сеанса: applyNasSession (21-nas-runtime.js) —
# именно его вызывает NAS-рантайм при GET /api/v1/session. Данные вымышленные,
# экраны переключает сам код приложения, DOM вручную не прячем.
APPLY_SESSION = """(status) => {
  window.applyNasSession({
    identityReady: true,
    profile: {uid: 'uid-qa-fiction', status: status, role: 'admin', deleted: false, nickname: 'QA Fiction'},
    permissions: status === 'active'
      ? {tabs: ['line'], actions: ['view_header']}
      : {tabs: [], actions: []},
    authority: {provider: 'ubuntu', generation: 1},
  });
}"""

# Смена статуса ровно в фазе гонки открытия (Important 1): первый кадр окна
# уже прошёл (pcm-open есть), готовности карточки ещё нет (pcm-ready нет).
# Проверку фазы и саму смену делаем в одном такте, чтобы не полагаться на
# задержки: если смена пришла уже после готовности, это не гонка — провал.
def switch_before_ready(page, status, checker, name):
    try:
        page.wait_for_selector(".pcm-overlay.pcm-open", timeout=2000)
    except Exception:
        checker.fail(f"{name} — окно не показало первый кадр (.pcm-open) за 2 с")
        return
    phase = page.evaluate("""(s) => {
      const before = !!document.querySelector('.pcm-overlay.pcm-ready');
      window.applyNasSession({
        identityReady: true,
        profile: {uid: 'uid-qa-fiction', status: s, role: 'admin', deleted: false, nickname: 'QA Fiction'},
        permissions: s === 'active'
          ? {tabs: ['line'], actions: ['view_header']}
          : {tabs: [], actions: []},
        authority: {provider: 'ubuntu', generation: 1},
      });
      const after = !!document.querySelector('.pcm-overlay.pcm-ready');
      return {before: before, after: after};
    }""", status)
    if phase["before"] or phase["after"]:
        checker.fail(f"{name} — смена статуса пришла не до готовности окна: {phase!r}")

# Состояние экрана и фокуса после смены статуса.
STATUS_STATE = """() => {
  const ov = document.querySelector('.pcm-overlay');
  const a = document.activeElement;
  const vis = el => !!el && getComputedStyle(el).display !== 'none'
    && getComputedStyle(el).visibility !== 'hidden' && el.getClientRects().length > 0;
  return {
    overlayInDom: !!ov,
    overlayVisible: vis(ov),
    overlays: document.querySelectorAll('.pcm-overlay').length,
    disabledDisplay: getComputedStyle(document.getElementById('disabledScreen')).display,
    pendingDisplay: getComputedStyle(document.getElementById('pendingScreen')).display,
    activeTag: a ? a.tagName : null,
    activeCls: a ? (a.className || '') : '',
    activeInCard: !!(a && a.closest && a.closest('.pcm-card')),
    activeVisible: vis(a),
    activeIsControl: !!a && (['BUTTON','A','INPUT','SELECT','TEXTAREA'].includes(a.tagName)
                             || (a.hasAttribute && a.hasAttribute('tabindex'))),
  };
}"""


class Checker:
    def __init__(self, page):
        self.page = page
        self.failures = []

    def fail(self, text):
        self.failures.append(text)

    def open(self, opts=None, wait_ready=True):
        self.page.evaluate(OPEN, opts)
        self.page.wait_for_selector(".pcm-overlay", timeout=5000)
        if wait_ready:
            # Ждём собственный сигнал окна «карточка встала», а не таймаут.
            try:
                self.page.wait_for_selector(".pcm-overlay.pcm-ready", timeout=3000)
            except Exception:
                self.fail("окно не сообщило о готовности (.pcm-ready) за 3 с")
            self.page.wait_for_timeout(50)
        self.page.evaluate("() => { window.__clicks = 0; }")

    def settled(self, ms=4000):
        try:
            self.page.wait_for_function("() => window.__settled === true", timeout=ms)
        except Exception:
            return "NOT-SETTLED"
        return self.page.evaluate("() => window.__res")

    def open_after(self):
        """Дождаться, пока окно уберётся из DOM, чтобы сценарии не мешали друг другу."""
        try:
            self.page.wait_for_function("() => !document.querySelector('.pcm-overlay')", timeout=3000)
        except Exception:
            pass

    def ready(self, timeout=3000):
        """Дождаться сигнала «карточка встала»; без него — провал, а не падение."""
        try:
            self.page.wait_for_selector(".pcm-overlay.pcm-ready", timeout=timeout)
            return True
        except Exception:
            self.fail("окно не сообщило о готовности (.pcm-ready)")
            return False

    def tap_hit(self, name, selector):
        """Коснуться центра кнопки, если она реально сверху; иначе — провал."""
        hit = self.page.evaluate(HIT, selector)
        if not hit or not hit.get("hit"):
            self.fail(f"{name}: кнопка не попадает под касание — {hit!r}")
            return False
        self.page.touchscreen.tap(hit["x"], hit["y"])
        return True

    def close_overlays(self):
        """Убрать застрявшие окна между сценариями (без выхода из аккаунта)."""
        self.page.evaluate("""() => {
          if (typeof window.__closeActiveConfirmation === 'function') {
            window.__closeActiveConfirmation(false);
          }
        }""")
        self.page.wait_for_timeout(400)

    def active(self):
        return self.page.evaluate(ACTIVE)

    def clicks(self):
        return self.page.evaluate("() => window.__clicks")

    def resolves(self):
        return self.page.evaluate("() => window.__resolves")

    def expect(self, name, actual, expected):
        if actual != expected:
            self.fail(f"{name}: получено {actual!r}, ожидалось {expected!r}")

    def expect_cancel(self, name, result, max_clicks=1):
        """Отмена: ответ false, не больше одного нажатия, ровно один ответ промиса."""
        self.expect(name + " — ответ", result, False)
        if self.clicks() > max_clicks:
            self.fail(f"{name} — двойное нажатие: кликов {self.clicks()}")
        self.expect(name + " — ответов промиса", self.resolves(), 1)

    def expect_confirm(self, name, result, max_clicks=1):
        self.expect(name + " — ответ", result, True)
        if self.clicks() > max_clicks:
            self.fail(f"{name} — двойное нажатие: кликов {self.clicks()}")
        self.expect(name + " — ответов промиса", self.resolves(), 1)


def run(page, checker):
    # A. Настоящий appConfirm: фокус по умолчанию на «Подтвердить»,
    #    Shift+Tab → «Назад», Enter обязан отменить. Это и есть жалоба.
    checker.open()
    focused = checker.active()
    if not focused or "pcm-btn-confirm" not in (focused["cls"] or ""):
        checker.fail(f"A — фокус по умолчанию не на «Подтвердить»: {focused!r}")
    if SHOT:
        SHOT.parent.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=str(SHOT))
    page.keyboard.press("Shift+Tab")
    focused = checker.active()
    if not focused or "pcm-btn-cancel" not in (focused["cls"] or ""):
        checker.fail(f"A — Shift+Tab не перевёл фокус на «Назад»: {focused!r}")
    page.keyboard.press("Enter")
    checker.expect_cancel("A. Enter на «Назад»", checker.settled())
    checker.open_after()

    # B. Явный клик по «Назад».
    checker.open()
    page.click(".pcm-overlay .pcm-btn-cancel")
    checker.expect_cancel("B. клик по «Назад»", checker.settled())
    checker.expect("B — ровно одно нажатие", checker.clicks(), 1)
    checker.open_after()

    # C. Явный тап по «Назад».
    checker.open()
    box = page.locator(".pcm-overlay .pcm-btn-cancel").bounding_box()
    page.touchscreen.tap(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
    checker.expect_cancel("C. тап по «Назад»", checker.settled())
    checker.expect("C — ровно одно нажатие", checker.clicks(), 1)
    checker.open_after()

    # D. Явное подтверждение: Enter на кнопке «Подтвердить».
    checker.open()
    page.keyboard.press("Enter")
    checker.expect_confirm("D. Enter на «Подтвердить»", checker.settled())
    checker.open_after()

    # D2. Явное подтверждение кликом по «Подтвердить».
    checker.open()
    page.click(".pcm-overlay .pcm-btn-confirm")
    checker.expect_confirm("D2. клик по «Подтвердить»", checker.settled())
    checker.expect("D2 — ровно одно нажатие", checker.clicks(), 1)
    checker.open_after()

    # E. Escape — отмена.
    checker.open()
    page.keyboard.press("Escape")
    checker.expect_cancel("E. Escape", checker.settled())
    checker.open_after()

    # F. Пробел на «Назад» (фокус переведён Shift+Tab) — отмена, один клик.
    checker.open()
    page.keyboard.press("Shift+Tab")
    focused = checker.active()
    if not focused or "pcm-btn-cancel" not in (focused["cls"] or ""):
        checker.fail(f"F — перед пробелом фокус не на «Назад»: {focused!r}")
    page.keyboard.press("Space")
    checker.expect_cancel("F. пробел на «Назад»", checker.settled())
    checker.open_after()

    # G. Пробел на «Подтвердить» — подтверждение, один клик.
    checker.open()
    page.keyboard.press("Space")
    checker.expect_confirm("G. пробел на «Подтвердить»", checker.settled())
    checker.open_after()

    # H. enterConfirms:false, фокус на «Отмена»: Enter не подтверждает.
    checker.open({"enterConfirms": False, "focus": "cancel"})
    focused = checker.active()
    if not focused or "pcm-btn-cancel" not in (focused["cls"] or ""):
        checker.fail(f"H — фокус не на «Отмена»: {focused!r}")
    page.keyboard.press("Enter")
    checker.expect_cancel("H. Enter на «Отмена» (enterConfirms:false)", checker.settled())
    checker.open_after()

    # H2. enterConfirms:false и фокус на «Подтвердить» (Tab от «Отмена»):
    #     Enter по-прежнему не подтверждает опасное действие.
    checker.open({"enterConfirms": False, "focus": "cancel"})
    page.keyboard.press("Tab")
    focused = checker.active()
    if not focused or "pcm-btn-confirm" not in (focused["cls"] or ""):
        checker.fail(f"H2 — Tab не перевёл фокус на «Подтвердить»: {focused!r}")
    page.keyboard.press("Enter")
    page.wait_for_timeout(600)
    checker.expect("H2. Enter на «Подтвердить» (enterConfirms:false)", checker.settled(ms=1), "NOT-SETTLED")
    if not page.evaluate("() => !!document.querySelector('.pcm-overlay')"):
        checker.fail("H2 — окно закрылось от Enter при enterConfirms:false")
    page.keyboard.press("Escape")
    checker.expect_cancel("H2. Escape после запрета Enter", checker.settled(), max_clicks=0)
    checker.open_after()

    # I. enterConfirms:false: Enter мимо кнопки (фокус на карточке) не подтверждает.
    checker.open({"enterConfirms": False, "focus": "cancel"})
    page.evaluate("() => { if (document.activeElement) document.activeElement.blur(); }")
    page.keyboard.press("Enter")
    page.wait_for_timeout(600)
    checker.expect("I. Enter без фокуса в окне", checker.settled(ms=1), "NOT-SETTLED")
    page.keyboard.press("Escape")
    checker.expect_cancel("I. Escape после Enter без фокуса", checker.settled(), max_clicks=0)
    checker.open_after()

    # J. Быстрый Enter ДО таймера фокуса: подтверждать нельзя, окно открыто.
    page.evaluate(OPEN_THEN_FAST_ENTER)
    page.wait_for_selector(".pcm-overlay", timeout=5000)
    page.wait_for_timeout(600)
    checker.expect("J. быстрый Enter до фокуса", checker.settled(ms=1), "NOT-SETTLED")
    if not page.evaluate("() => !!document.querySelector('.pcm-overlay')"):
        checker.fail("J — окно закрылось от быстрого Enter")
    page.wait_for_timeout(200)  # фокус уже стоит на «Подтвердить»
    checker.ready()
    page.evaluate("() => { window.__clicks = 0; }")
    page.keyboard.press("Enter")
    checker.expect_confirm("J. Enter после фокуса", checker.settled())
    checker.open_after()

    # K. Enter без фокуса внутри окна (фокус снят) — не подтверждает.
    checker.open()
    page.evaluate("() => { if (document.activeElement) document.activeElement.blur(); }")
    page.keyboard.press("Enter")
    page.wait_for_timeout(600)
    checker.expect("K. Enter без фокуса в окне", checker.settled(ms=1), "NOT-SETTLED")
    page.keyboard.press("Escape")
    checker.expect_cancel("K. Escape после Enter без фокуса", checker.settled(), max_clicks=0)
    checker.open_after()

    # L. appNotice: одна кнопка «Понятно», Enter на ней закрывает окно.
    page.evaluate("""() => {
      window.__res = 'PENDING'; window.__settled = false; window.__resolves = 0;
      window.appNotice('Тест').then(v => { window.__res = v; window.__settled = true; window.__resolves++; });
    }""")
    checker.ready()
    page.evaluate("() => { window.__clicks = 0; }")
    page.keyboard.press("Enter")
    checker.expect_confirm("L. appNotice, Enter на «Понятно»", checker.settled())
    checker.open_after()

    # M. Tab и Shift+Tab не выпускают фокус из карточки: из «Отмена» Shift+Tab
    #    раньше сразу попадал на кнопку входа на фоне.
    checker.open()
    page.keyboard.press("Tab")
    focused = checker.active()
    if not focused or "pcm-btn-cancel" not in (focused["cls"] or "") or not focused["inCard"]:
        checker.fail(f"M — Tab с «Подтвердить» ушёл из окна: {focused!r}")
    page.keyboard.press("Tab")
    focused = checker.active()
    if not focused or "pcm-btn-confirm" not in (focused["cls"] or ""):
        checker.fail(f"M — Tab с «Назад» не замкнулся на «Подтвердить»: {focused!r}")
    page.keyboard.press("Shift+Tab")
    focused = checker.active()
    if not focused or "pcm-btn-cancel" not in (focused["cls"] or "") or not focused["inCard"]:
        checker.fail(f"M — Shift+Tab с «Назад» ушёл из окна: {focused!r}")
    page.keyboard.press("Shift+Tab")
    focused = checker.active()
    if not focused or "pcm-btn-confirm" not in (focused["cls"] or ""):
        checker.fail(f"M — Shift+Tab не замкнулся на «Подтвердить»: {focused!r}")
    page.keyboard.press("Escape")
    checker.expect_cancel("M. Escape после обхода Tab", checker.settled(), max_clicks=0)
    checker.open_after()

    # N. Одна кнопка (appNotice): Tab и Shift+Tab остаются на ней, а не уходят
    #    в фон.
    page.evaluate("""() => {
      window.__res = 'PENDING'; window.__settled = false; window.__resolves = 0;
      window.appNotice('Тест').then(v => { window.__res = v; window.__settled = true; window.__resolves++; });
    }""")
    checker.ready()
    page.keyboard.press("Tab")
    focused = checker.active()
    if not focused or not focused["inCard"]:
        checker.fail(f"N — Tab ушёл из окна с одной кнопкой: {focused!r}")
    page.keyboard.press("Shift+Tab")
    focused = checker.active()
    if not focused or not focused["inCard"]:
        checker.fail(f"N — Shift+Tab ушёл из окна с одной кнопкой: {focused!r}")
    page.keyboard.press("Escape")
    page.wait_for_function("() => window.__settled === true", timeout=4000)
    if page.evaluate("() => window.__res") is not False:
        checker.fail("N — Escape не отменил окно с одной кнопкой")
    checker.open_after()

    # O. После закрытия фокус возвращается инициатору, а не остаётся на body.
    page.evaluate("""() => {
      let b = document.getElementById('__opener');
      if (!b) {
        b = document.createElement('button'); b.id = '__opener'; b.textContent = 'ОТКРЫТЬ';
        b.style.cssText = 'position:fixed;left:0;top:0;z-index:99999';
        document.body.appendChild(b);
      }
      b.focus();
    }""")
    before = checker.active()
    if not before or before.get("id") != "__opener":
        checker.fail(f"O — не удалось поставить фокус на инициатора: {before!r}")
    checker.open()
    page.keyboard.press("Escape")
    checker.expect_cancel("O. Escape в окне от инициатора", checker.settled(), max_clicks=0)
    checker.open_after()
    page.wait_for_timeout(100)
    after = checker.active()
    if not after or after.get("id") != "__opener":
        checker.fail(f"O — фокус не вернулся инициатору: {after!r}")

    # P. Настоящее нажатие Enter примерно на 150 мс: карточка ещё въезжает,
    #    подтверждать нельзя; после готовности то же нажатие подтверждает.
    checker.open(wait_ready=False)
    page.wait_for_timeout(150)
    if page.evaluate("() => !!document.querySelector('.pcm-overlay.pcm-ready')"):
        checker.fail("P — окно стало готовым раньше 150 мс, проверка анимации не удалась")
    page.keyboard.press("Enter")
    page.wait_for_timeout(300)
    checker.expect("P. Enter на ~150 мс (карточка въезжает)", checker.settled(ms=1), "NOT-SETTLED")
    if not page.evaluate("() => !!document.querySelector('.pcm-overlay')"):
        checker.fail("P — окно закрылось от Enter в анимации")
    checker.ready()
    page.evaluate("() => { window.__clicks = 0; }")
    page.keyboard.press("Enter")
    checker.expect_confirm("P. Enter после готовности", checker.settled())
    checker.open_after()

    # Q. Пробел в анимации тоже не нажимает кнопку, а после готовности — нажимает.
    checker.open(wait_ready=False)
    page.wait_for_timeout(150)
    page.keyboard.press("Space")
    page.wait_for_timeout(300)
    checker.expect("Q. пробел на ~150 мс (карточка въезжает)", checker.settled(ms=1), "NOT-SETTLED")
    checker.ready()
    page.evaluate("() => { window.__clicks = 0; }")
    page.keyboard.press("Space")
    checker.expect_confirm("Q. пробел после готовности", checker.settled())
    checker.open_after()

    # R. Клавиша, удержанная с прошлого экрана (и её автоповтор), не подтверждает
    #    ни в анимации, ни сразу после неё; свежее нажатие — подтверждает.
    checker.open(wait_ready=False)
    page.keyboard.down("Enter")
    page.keyboard.down("Enter")
    checker.ready()
    page.wait_for_timeout(150)
    page.keyboard.up("Enter")
    page.wait_for_timeout(300)
    checker.expect("R. удержанный Enter через анимацию", checker.settled(ms=1), "NOT-SETTLED")
    page.evaluate("() => { window.__clicks = 0; }")
    page.keyboard.press("Enter")
    checker.expect_confirm("R. свежий Enter после готовности", checker.settled())
    checker.open_after()

    # S. Цепочка окон: закрытие первого не отбирает фокус у второго.
    page.evaluate("""() => {
      const b = document.getElementById('__opener'); if (b) b.focus();
      window.__firstRes = 'PENDING';
      window.appConfirm('Первый').then(v => { window.__firstRes = v; });
    }""")
    checker.ready()
    page.evaluate("""() => {
      window.__secondRes = 'PENDING'; window.__secondSettled = false;
      window.appConfirm('Второй').then(v => { window.__secondRes = v; window.__secondSettled = true; });
    }""")
    checker.ready()
    page.wait_for_timeout(400)  # первое окно убирается через 280 мс
    state = page.evaluate("""() => {
      const a = document.activeElement;
      return {inCard: !!(a && a.closest && a.closest('.pcm-card')),
              id: (a && a.id) || '',
              overlays: document.querySelectorAll('.pcm-overlay').length};
    }""")
    if not state["inCard"]:
        checker.fail(f"S — после закрытия первого окна фокус ушёл из второго: {state!r}")
    if state["overlays"] != 1:
        checker.fail(f"S — окон на экране {state['overlays']}, ожидалось одно")
    page.keyboard.press("Escape")
    page.wait_for_function("() => window.__secondSettled === true", timeout=5000)
    if page.evaluate("() => window.__secondRes") is not False:
        checker.fail("S — Escape не отменил второе окно")
    if page.evaluate("() => window.__firstRes") is not False:
        checker.fail("S — первое окно закрылось не отменой")
    checker.open_after()

    # T. Опасное окно APK: focus:'cancel', Enter = «Позже», явный клик =
    #    «Установить».
    apk = {"focus": "cancel", "confirmLabel": "Установить", "cancelLabel": "Позже"}
    checker.open(apk)
    focused = checker.active()
    if not focused or "pcm-btn-cancel" not in (focused["cls"] or ""):
        checker.fail(f"T — фокус не на «Позже»: {focused!r}")
    page.keyboard.press("Enter")
    checker.expect_cancel("T. Enter в окне APK = «Позже»", checker.settled())
    checker.open_after()
    checker.open(apk)
    page.click(".pcm-overlay .pcm-btn-confirm")
    checker.expect_confirm("T2. клик по «Установить»", checker.settled())
    checker.open_after()


    # Общая фоновая кнопка со счётчиком кликов: окно открыто, а фокус
    # программно оказался на ней. Так бывает после внешнего focus() и до
    # первого кадра окна.
    page.evaluate("""() => {
      let b = document.getElementById('__bg');
      if (!b) {
        b = document.createElement('button');
        b.id = '__bg';
        b.textContent = 'ФОН';
        b.style.cssText = 'position:fixed;left:0;top:40px;z-index:99998';
        b.addEventListener('click', () => { window.__bgClicks = (window.__bgClicks || 0) + 1; });
        document.body.appendChild(b);
      }
      window.__bgClicks = 0;
    }""")

    # U. После готовности окна фокус уведён на кнопку фона: настоящие Enter и
    #    пробел не должны нажимать её за спиной открытого подтверждения.
    checker.open()
    page.evaluate("() => { document.getElementById('__bg').focus(); }")
    focused = checker.active()
    if not focused or focused.get("id") != "__bg":
        checker.fail(f"U — фокус не на фоновой кнопке: {focused!r}")
    page.keyboard.press("Enter")
    page.wait_for_timeout(300)
    checker.expect("U. Enter на фоновой кнопке — кликов фона",
                   page.evaluate("() => window.__bgClicks"), 0)
    checker.expect("U. Enter на фоновой кнопке — ответ окна", checker.settled(ms=1), "NOT-SETTLED")
    if not page.evaluate("() => !!document.querySelector('.pcm-overlay')"):
        checker.fail("U — окно закрылось от Enter на фоне")

    # верхний регистр: фокус снова на фоне, пробел тоже не нажимает фон
    page.evaluate("() => { document.getElementById('__bg').focus(); }")
    page.keyboard.press("Space")
    page.wait_for_timeout(300)
    checker.expect("U. пробел на фоновой кнопке — кликов фона",
                   page.evaluate("() => window.__bgClicks"), 0)
    checker.expect("U. пробел на фоновой кнопке — ответ окна", checker.settled(ms=1), "NOT-SETTLED")
    if not page.evaluate("() => !!document.querySelector('.pcm-overlay')"):
        checker.fail("U — окно закрылось от пробела на фоне")

    # После перехвата фокус снова в окне и Enter подтверждает как обычно.
    focused = checker.active()
    if not focused or not focused["inCard"]:
        checker.fail(f"U — после перехвата фокус не вернулся в окно: {focused!r}")
    page.evaluate("() => { window.__clicks = 0; }")
    page.keyboard.press("Enter")
    checker.expect_confirm("U. Enter после возврата фокуса в окно", checker.settled())
    checker.open_after()

    # V. Фоновая кнопка в фокусе в самый момент открытия (до первого кадра):
    #    Enter в это время обязан быть перехвачен, а не активировать фон.
    page.evaluate("""() => {
      window.__bgClicks = 0;
      window.__clicks = 0;
      const bg = document.getElementById('__bg');
      bg.focus();
      window.__res = 'PENDING'; window.__settled = false; window.__resolves = 0;
      window.appConfirm('Тест').then(v => { window.__res = v; window.__settled = true; window.__resolves++; });
      const ev = new KeyboardEvent('keydown',
        {key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true});
      window.__prevented = !document.activeElement.dispatchEvent(ev);
    }""")
    page.wait_for_selector(".pcm-overlay", timeout=5000)
    page.wait_for_timeout(300)
    checker.expect("V. Enter до первого кадра — перехвачен", page.evaluate("() => window.__prevented"), True)
    checker.expect("V. Enter до первого кадра — кликов фона",
                   page.evaluate("() => window.__bgClicks"), 0)
    checker.expect("V. Enter до первого кадра — ответ окна", checker.settled(ms=1), "NOT-SETTLED")
    if not page.evaluate("() => !!document.querySelector('.pcm-overlay')"):
        checker.fail("V — окно закрылось от Enter до первого кадра")
    page.keyboard.press("Escape")
    checker.expect_cancel("V. Escape после Enter до кадра", checker.settled(), max_clicks=0)
    checker.open_after()

    # === Экран ограничения доступа: штатный вопрос выхода ===================
    # Y. Постороннее окно не поднимается над ограничением, а клавиатура на
    #    фоне не подтверждает ничего за спиной экрана.
    page.evaluate(SHOW_RESTRICTED)
    page.evaluate("""() => {
      window.__bgRes = 'PENDING';
      window.appConfirm('Посторонний вопрос').then(v => { window.__bgRes = v; });
    }""")
    page.wait_for_timeout(700)
    hit = page.evaluate(HIT, ".pcm-overlay .pcm-btn-confirm")
    if not hit or hit["hit"]:
        checker.fail(f"Y — постороннее окно оказалось поверх ограничения: {hit!r}")
    page.evaluate("() => document.getElementById('__bg').focus()")
    page.keyboard.press("Enter")
    page.wait_for_timeout(300)
    checker.expect("Y. Enter на фоне при ограничении — ответ постороннего окна",
                   page.evaluate("() => window.__bgRes"), "PENDING")
    checker.expect("Y. Enter на фоне при ограничении — загрузок страницы", DOCS["n"], 1)
    page.keyboard.press("Space")
    page.wait_for_timeout(300)
    checker.expect("Y. пробел на фоне при ограничении — ответ постороннего окна",
                   page.evaluate("() => window.__bgRes"), "PENDING")
    checker.expect("Y. пробел на фоне при ограничении — загрузок страницы", DOCS["n"], 1)
    page.keyboard.press("Escape")
    page.wait_for_timeout(400)
    checker.expect("Y. Escape закрыл постороннее окно отменой",
                   page.evaluate("() => window.__bgRes"), False)
    checker.open_after()

    # W. Выход с экрана ограничения: вопрос виден, обе кнопки реально
    #    нажимаются; «Назад» оставляет ограничение и не выходит.
    page.wait_for_timeout(100)
    box = page.locator("#disabledScreen .btn").bounding_box()
    page.touchscreen.tap(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
    page.wait_for_selector(".pcm-overlay", timeout=5000)
    checker.ready()
    for sel, label in ((".pcm-overlay .pcm-btn-cancel", "«Назад»"),
                       (".pcm-overlay .pcm-btn-confirm", "«Подтвердить»")):
        hit = page.evaluate(HIT, sel)
        if not hit or not hit["hit"]:
            checker.fail(f"W — {label} не попадает под касание: {hit!r}")
    state = page.evaluate("""() => {
      const t = document.getElementById('disabledStatusTitle');
      const r = t ? t.getBoundingClientRect() : {width: 0, height: 0};
      return {display: getComputedStyle(document.getElementById('disabledScreen')).display,
              titleVisible: r.width > 0 && r.height > 0,
              overlays: document.querySelectorAll('.pcm-overlay').length};
    }""")
    if state["display"] == "none" or not state["titleVisible"]:
        checker.fail(f"W — ограничение пропало при открытом вопросе: {state!r}")
    if state["overlays"] != 1:
        checker.fail(f"W — окон на экране {state['overlays']}, ожидалось одно")
    checker.tap_hit("W. «Назад»", ".pcm-overlay .pcm-btn-cancel")
    page.wait_for_timeout(600)
    checker.expect("W. «Назад» — вопрос закрыт",
                   page.evaluate("() => document.querySelectorAll('.pcm-overlay').length"), 0)
    checker.expect("W. «Назад» — загрузок страницы (выхода нет)", DOCS["n"], 1)
    checker.expect("W. «Назад» — ограничение на месте",
                   page.evaluate("() => getComputedStyle(document.getElementById('disabledScreen')).display"),
                   "flex")

    checker.close_overlays()
    # W2. Экран ожидания подтверждения: вопрос тоже виден, обе кнопки
    #     нажимаются, «Назад» оставляет экран.
    page.evaluate("""() => {
      document.getElementById('disabledScreen').style.display = 'none';
      document.getElementById('authOverlay').style.display = 'none';
      document.getElementById('pendingScreen').style.display = 'flex';
    }""")
    page.wait_for_timeout(100)
    box = page.locator("#pendingScreen .btn").bounding_box()
    page.touchscreen.tap(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
    page.wait_for_selector(".pcm-overlay", timeout=5000)
    checker.ready()
    for sel, label in ((".pcm-overlay .pcm-btn-cancel", "«Назад»"),
                       (".pcm-overlay .pcm-btn-confirm", "«Подтвердить»")):
        hit = page.evaluate(HIT, sel)
        if not hit or not hit["hit"]:
            checker.fail(f"W2 — {label} не попадает под касание: {hit!r}")
    checker.tap_hit("W2. «Назад»", ".pcm-overlay .pcm-btn-cancel")
    page.wait_for_timeout(600)
    checker.expect("W2. «Назад» — вопрос закрыт",
                   page.evaluate("() => document.querySelectorAll('.pcm-overlay').length"), 0)
    checker.expect("W2. «Назад» — экран ожидания на месте",
                   page.evaluate("() => getComputedStyle(document.getElementById('pendingScreen')).display"),
                   "flex")
    checker.expect("W2. «Назад» — загрузок страницы (выхода нет)", DOCS["n"], 1)
    page.evaluate("() => { document.getElementById('pendingScreen').style.display = 'none'; }")

    checker.close_overlays()
    # W3. Обычный выход без ограничения: тот же вопрос, кнопки нажимаются,
    #     «Назад» не выходит.
    page.evaluate("() => { window.handleLogout(); }")
    page.wait_for_selector(".pcm-overlay", timeout=5000)
    checker.ready()
    for sel, label in ((".pcm-overlay .pcm-btn-cancel", "«Назад»"),
                       (".pcm-overlay .pcm-btn-confirm", "«Подтвердить»")):
        hit = page.evaluate(HIT, sel)
        if not hit or not hit["hit"]:
            checker.fail(f"W3 — {label} не попадает под касание: {hit!r}")
    checker.tap_hit("W3. «Назад»", ".pcm-overlay .pcm-btn-cancel")
    page.wait_for_timeout(600)
    checker.expect("W3. «Назад» — вопрос закрыт",
                   page.evaluate("() => document.querySelectorAll('.pcm-overlay').length"), 0)
    checker.expect("W3. «Назад» — загрузок страницы (выхода нет)", DOCS["n"], 1)

    # === Смена статуса при открытом вопросе (приёмка п.1, A1/B) ============
    # Путь штатный: applyNasSession — обработчик опроса GET /api/v1/session
    # (21-nas-runtime.js). Ни функции приложения, ни DOM вручную не подменяем:
    # экраны переключает сам applyNasSession, вопрос открыт обычным appConfirm.
    # Если смена скрывает или перекрывает вопрос, старое подтверждение обязано
    # завершиться отменой, не перехватывая Tab и не исполняя действие. Видимый
    # вопрос (A2) и повторный тот же статус не трогаются.

    checker.close_overlays()  # убрать остатки прошлого вопроса
    # Z1 = A1: вопрос открыт в рабочем интерфейсе, статус → «ограничен».
    page.evaluate(APPLY_SESSION, "active")
    page.wait_for_timeout(150)
    page.evaluate("""() => {
      window.__res = 'PENDING'; window.__settled = false; window.__resolves = 0;
      window.appConfirm('Вопрос о выходе').then(v => { window.__res = v; window.__settled = true; window.__resolves++; });
    }""")
    checker.ready()
    page.evaluate(APPLY_SESSION, "disabled")
    page.wait_for_timeout(500)  # 280 мс на уборку окна
    checker.expect("Z1. A1: вопрос завершён отменой при ограничении",
                   checker.settled(), False)
    checker.expect("Z1. A1: окон в DOM после смены",
                   page.evaluate("() => document.querySelectorAll('.pcm-overlay').length"), 0)
    page.keyboard.press("Enter")
    page.wait_for_timeout(300)
    checker.expect("Z1. A1: Enter не исполняет выход", DOCS["n"], 1)
    checker.expect("Z1. A1: ответ остался отменой", page.evaluate("() => window.__res"), False)
    page.keyboard.press("Tab")
    page.wait_for_timeout(200)
    st = page.evaluate(STATUS_STATE)
    if st["activeInCard"]:
        checker.fail(f"Z1. A1 — Tab всё ещё в скрытом окне: {st!r}")
    if not st["activeIsControl"] or not st["activeVisible"]:
        checker.fail(f"Z1. A1 — после Tab фокус не на видимом управлении: {st!r}")
    checker.open_after()

    # Z1b: новый вопрос после отмены открывается штатной кнопкой ограничения;
    # повторный тот же статус (следующий опрос) не закрывает его.
    box = page.locator("#disabledScreen .btn").bounding_box()
    page.touchscreen.tap(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
    page.wait_for_selector(".pcm-overlay", timeout=5000)
    checker.ready()
    hit = page.evaluate(HIT, ".pcm-overlay .pcm-btn-confirm")
    if not hit or not hit["hit"]:
        checker.fail(f"Z1b — новый вопрос не попадает под касание: {hit!r}")
    page.evaluate(APPLY_SESSION, "disabled")  # тот же статус, следующий опрос
    page.wait_for_timeout(300)
    st = page.evaluate(STATUS_STATE)
    if not st["overlayInDom"] or not st["overlayVisible"]:
        checker.fail(f"Z1b — повторный тот же статус закрыл видимый вопрос: {st!r}")
    page.keyboard.press("Escape")
    page.wait_for_timeout(500)
    checker.expect("Z1b. Escape закрыл новый вопрос",
                   page.evaluate("() => document.querySelectorAll('.pcm-overlay').length"), 0)
    checker.open_after()

    checker.close_overlays()  # убрать остатки прошлого вопроса
    # Z2 = B: вопрос открыт на экране ограничения (окно внутри него, как его
    # открывает handleLogout), статус → «активен»; экран с окном прячется.
    page.evaluate(APPLY_SESSION, "disabled")
    page.wait_for_timeout(150)
    page.evaluate("() => { void window.handleLogout(); }")
    page.wait_for_selector(".pcm-overlay", timeout=5000)
    checker.ready()
    parent = page.evaluate(
        "() => document.querySelector('.pcm-overlay')?.parentElement?.id || ''")
    if parent != "disabledScreen":
        checker.fail(f"Z2. B — окно не внутри экрана ограничения: {parent!r}")
    page.evaluate(APPLY_SESSION, "active")
    page.wait_for_timeout(500)
    checker.expect("Z2. B: вопрос завершён отменой при возврате доступа",
                   page.evaluate("() => document.querySelectorAll('.pcm-overlay').length"), 0)
    page.keyboard.press("Enter")
    page.wait_for_timeout(300)
    checker.expect("Z2. B: Enter не исполняет выход", DOCS["n"], 1)
    page.keyboard.press("Tab")
    page.wait_for_timeout(200)
    st = page.evaluate(STATUS_STATE)
    if st["activeInCard"]:
        checker.fail(f"Z2. B — Tab всё ещё в скрытом окне: {st!r}")
    if not st["activeIsControl"] or not st["activeVisible"]:
        checker.fail(f"Z2. B — после Tab фокус не на видимом управлении: {st!r}")
    checker.open_after()

    checker.close_overlays()  # убрать остатки прошлого вопроса
    # Z3 = A2: вопрос открыт, статус → «ожидает подтверждения». Вопрос виден
    # над экраном заявки (слои 10090 против 999) — договор не меняем, он
    # остаётся и работает; повторный опрос его тоже не трогает.
    page.evaluate(APPLY_SESSION, "active")
    page.wait_for_timeout(150)
    page.evaluate("""() => {
      window.__res = 'PENDING'; window.__settled = false; window.__resolves = 0;
      window.appConfirm('Вопрос о выходе').then(v => { window.__res = v; window.__settled = true; window.__resolves++; });
    }""")
    checker.ready()
    page.evaluate(APPLY_SESSION, "pending")
    page.wait_for_timeout(300)
    page.evaluate(APPLY_SESSION, "pending")  # следующий опрос с тем же статусом
    page.wait_for_timeout(300)
    st = page.evaluate(STATUS_STATE)
    if not st["overlayInDom"] or not st["overlayVisible"]:
        checker.fail(f"Z3. A2 — видимый вопрос пропал при переходе в ожидание: {st!r}")
    if page.evaluate("() => window.__settled") is not False:
        checker.fail("Z3. A2 — видимый вопрос не должен был завершиться при переходе в ожидание")
    hit = page.evaluate(HIT, ".pcm-overlay .pcm-btn-confirm")
    if not hit or not hit["hit"]:
        checker.fail(f"Z3. A2 — «Подтвердить» не попадает под касание: {hit!r}")
    page.evaluate("() => { window.__clicks = 0; }")
    page.keyboard.press("Enter")
    checker.expect_confirm("Z3. A2: Enter на видимом вопросе подтверждает", checker.settled())
    checker.open_after()

    checker.close_overlays()  # убрать остатки прошлого вопроса
    # Z4: вопрос из ожидания, но вложен в экран ожидания (контейнер скрывается
    # при возврате доступа) — завершается отменой, Tab не перехвачен.
    page.evaluate(APPLY_SESSION, "pending")
    page.wait_for_timeout(150)
    page.evaluate("""() => {
      window.__res = 'PENDING'; window.__settled = false; window.__resolves = 0;
      window.appConfirm('Вопрос', {container: document.getElementById('pendingScreen')})
        .then(v => { window.__res = v; window.__settled = true; window.__resolves++; });
    }""")
    checker.ready()
    page.evaluate(APPLY_SESSION, "active")
    page.wait_for_timeout(500)
    checker.expect("Z4. из ожидания: вопрос завершён отменой при скрытии контейнера",
                   checker.settled(), False)
    checker.expect("Z4. из ожидания: окон в DOM после смены",
                   page.evaluate("() => document.querySelectorAll('.pcm-overlay').length"), 0)
    page.keyboard.press("Tab")
    page.wait_for_timeout(200)
    st = page.evaluate(STATUS_STATE)
    if st["activeInCard"]:
        checker.fail(f"Z4 — Tab всё ещё в скрытом окне: {st!r}")
    if not st["activeIsControl"] or not st["activeVisible"]:
        checker.fail(f"Z4 — после Tab фокус не на видимом управлении: {st!r}")
    checker.open_after()

    checker.close_overlays()  # убрать остатки прошлого вопроса
    # Z5: вопрос на экране ограничения, статус → «ожидает подтверждения»;
    # экран с окном прячется — завершение отменой, Tab не перехвачен.
    page.evaluate(APPLY_SESSION, "disabled")
    page.wait_for_timeout(150)
    page.evaluate("""() => {
      window.__res = 'PENDING'; window.__settled = false; window.__resolves = 0;
      window.appConfirm('Вопрос', {container: document.getElementById('disabledScreen')})
        .then(v => { window.__res = v; window.__settled = true; window.__resolves++; });
    }""")
    checker.ready()
    page.evaluate(APPLY_SESSION, "pending")
    page.wait_for_timeout(500)
    checker.expect("Z5. в ожидание: вопрос завершён отменой при скрытии контейнера",
                   checker.settled(), False)
    checker.expect("Z5. в ожидание: окон в DOM после смены",
                   page.evaluate("() => document.querySelectorAll('.pcm-overlay').length"), 0)
    page.keyboard.press("Tab")
    page.wait_for_timeout(200)
    st = page.evaluate(STATUS_STATE)
    if st["activeInCard"]:
        checker.fail(f"Z5 — Tab всё ещё в скрытом окне: {st!r}")
    if not st["activeIsControl"] or not st["activeVisible"]:
        checker.fail(f"Z5 — после Tab фокус не на видимом управлении: {st!r}")
    checker.open_after()

    # Z6: инициатор вопроса после смены статуса оказался под экраном
    # ограничения (кнопка осталась в разметке, но её не видно). Фокус не должен
    # уезжать в невидимое место: Tab обязан начинать путь с видимого управления.
    checker.close_overlays()
    page.evaluate(APPLY_SESSION, "active")
    page.wait_for_timeout(150)
    page.evaluate("""() => {
      let b = document.getElementById('__opener_hidden');
      if (!b) {
        b = document.createElement('button');
        b.id = '__opener_hidden'; b.textContent = 'ОТКРЫТЬ';
        b.style.cssText = 'position:fixed;left:8px;top:8px';
        document.body.appendChild(b);
      }
      b.focus();
    }""")
    if page.evaluate("() => document.activeElement && document.activeElement.id") != "__opener_hidden":
        checker.fail("Z6 — не удалось поставить фокус на инициатора")
    page.evaluate("""() => {
      window.__res = 'PENDING'; window.__settled = false; window.__resolves = 0;
      window.appConfirm('Вопрос').then(v => { window.__res = v; window.__settled = true; window.__resolves++; });
    }""")
    checker.ready()
    page.evaluate(APPLY_SESSION, "disabled")
    page.wait_for_timeout(600)
    checker.expect("Z6. вопрос завершён отменой, когда его инициатора накрыли",
                   checker.settled(), False)
    focused = page.evaluate("""() => {
      const a = document.activeElement;
      const vis = el => !!el && getComputedStyle(el).display !== 'none'
        && getComputedStyle(el).visibility !== 'hidden' && el.getClientRects().length > 0;
      const r = a && a.getBoundingClientRect ? a.getBoundingClientRect() : null;
      const hit = r && r.width ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
      return {id: (a && a.id) || '', tag: a ? a.tagName : null, visible: vis(a),
              covered: !!(hit && a !== hit && !a.contains(hit) && !hit.contains(a))};
    }""")
    if focused["id"] == "__opener_hidden":
        checker.fail(f"Z6 — фокус отдан невидимому инициатору: {focused!r}")
    if focused["tag"] not in (None, "BODY") and (not focused["visible"] or focused["covered"]):
        checker.fail(f"Z6 — фокус на невидимом элементе: {focused!r}")
    page.keyboard.press("Tab")
    page.wait_for_timeout(200)
    st = page.evaluate(STATUS_STATE)
    if not st["activeIsControl"] or not st["activeVisible"]:
        checker.fail(f"Z6 — Tab не дошёл до видимого управления: {st!r}")
    checker.open_after()

    # === Гонка открытия: смена статуса в первые ~0,4 с (Important 1) ========
    # Окно уже показало первый кадр (pcm-open), но карточка ещё въезжает
    # (pcm-ready нет). Смена статуса приходит именно в это окно. На исходном
    # коде перепроверка уходила по !ready, markReady видел окно уже скрытым,
    # wasVisible оставался false — невидимый вопрос держал Tab и оставался
    # PENDING. После правки видимое в первом кадре окно завершается отменой.
    checker.close_overlays()
    # Z7 = A1 в гонке: вопрос в рабочем интерфейсе, статус → «ограничен».
    page.evaluate(APPLY_SESSION, "active")
    page.wait_for_timeout(150)
    page.evaluate("""() => {
      window.__res = 'PENDING'; window.__settled = false; window.__resolves = 0;
      window.appConfirm('Вопрос о выходе').then(v => { window.__res = v; window.__settled = true; window.__resolves++; });
    }""")
    page.wait_for_selector(".pcm-overlay", timeout=5000)
    switch_before_ready(page, "disabled", checker, "Z7. A1 в гонке")
    page.wait_for_timeout(700)  # готовность (0,42 с) + уборка (0,28 с)
    checker.expect("Z7. A1 в гонке: вопрос завершён отменой", checker.settled(), False)
    checker.expect("Z7. A1 в гонке: окон в DOM после смены",
                   page.evaluate("() => document.querySelectorAll('.pcm-overlay').length"), 0)
    page.keyboard.press("Enter")
    page.wait_for_timeout(300)
    checker.expect("Z7. A1 в гонке: Enter не исполняет выход", DOCS["n"], 1)
    checker.expect("Z7. A1 в гонке: ответ остался отменой",
                   page.evaluate("() => window.__res"), False)
    page.keyboard.press("Tab")
    page.wait_for_timeout(200)
    st = page.evaluate(STATUS_STATE)
    if st["activeInCard"]:
        checker.fail(f"Z7. A1 в гонке — Tab всё ещё в скрытом окне: {st!r}")
    if not st["activeIsControl"] or not st["activeVisible"]:
        checker.fail(f"Z7. A1 в гонке — после Tab фокус не на видимом управлении: {st!r}")
    checker.open_after()

    checker.close_overlays()
    # Z7B = B в гонке: вопрос открыт на экране ограничения (окно внутри него,
    # как его открывает handleLogout), доступ возвращается до готовности окна.
    page.evaluate(APPLY_SESSION, "disabled")
    page.wait_for_timeout(150)
    page.evaluate("() => { void window.handleLogout(); }")
    page.wait_for_selector(".pcm-overlay", timeout=5000)
    parent = page.evaluate(
        "() => document.querySelector('.pcm-overlay')?.parentElement?.id || ''")
    if parent != "disabledScreen":
        checker.fail(f"Z7B — окно не внутри экрана ограничения: {parent!r}")
    switch_before_ready(page, "active", checker, "Z7B. B в гонке")
    page.wait_for_timeout(700)
    checker.expect("Z7B. B в гонке: вопрос завершён отменой при возврате доступа",
                   page.evaluate("() => document.querySelectorAll('.pcm-overlay').length"), 0)
    page.keyboard.press("Enter")
    page.wait_for_timeout(300)
    checker.expect("Z7B. B в гонке: Enter не исполняет выход", DOCS["n"], 1)
    page.keyboard.press("Tab")
    page.wait_for_timeout(200)
    st = page.evaluate(STATUS_STATE)
    if st["activeInCard"]:
        checker.fail(f"Z7B — Tab всё ещё в скрытом окне: {st!r}")
    if not st["activeIsControl"] or not st["activeVisible"]:
        checker.fail(f"Z7B — после Tab фокус не на видимом управлении: {st!r}")
    checker.open_after()

    # Z7C: смена приходит одновременно с открытием, до первого кадра. Окно ещё
    # ни разу не было на виду (pcm-open не наступил), поэтому оно ведёт себя как
    # посторонний вопрос над ограничением (Y): остаётся скрытым, клавиша его не
    # подтверждает и не уводит со страницы, Escape отменяет. Это страховка от
    # разрушающего действия, а не отдельное закрытие по отмене.
    checker.close_overlays()
    page.evaluate(APPLY_SESSION, "active")
    page.wait_for_timeout(150)
    page.evaluate("""() => {
      window.__res = 'PENDING'; window.__settled = false; window.__resolves = 0;
      window.appConfirm('Вопрос о выходе').then(v => { window.__res = v; window.__settled = true; window.__resolves++; });
      window.applyNasSession({identityReady:true,
        profile:{uid:'uid-qa-fiction',status:'disabled',role:'admin',deleted:false,nickname:'QA Fiction'},
        permissions:{tabs:[],actions:[]},authority:{provider:'ubuntu',generation:1}});
    }""")
    page.wait_for_selector(".pcm-overlay", timeout=5000)
    page.wait_for_timeout(700)
    checker.expect("Z7C. до первого кадра: Enter не подтверждает невидимый вопрос",
                   page.evaluate("() => window.__res"), "PENDING")
    page.keyboard.press("Enter")
    page.wait_for_timeout(300)
    checker.expect("Z7C. до первого кадра: Enter не уводит со страницы", DOCS["n"], 1)
    checker.expect("Z7C. до первого кадра: ответ остался PENDING",
                   page.evaluate("() => window.__res"), "PENDING")
    page.keyboard.press("Escape")
    page.wait_for_timeout(500)
    checker.expect("Z7C. до первого кадра: Escape отменяет",
                   page.evaluate("() => window.__res"), False)
    checker.open_after()

    checker.close_overlays()
    # X. Повтор: подтверждение выхода выполняет ровно один выход.
    page.evaluate("() => { document.getElementById('pendingScreen').style.display = 'none'; }")
    page.evaluate(SHOW_RESTRICTED)
    page.wait_for_timeout(100)
    box = page.locator("#disabledScreen .btn").bounding_box()
    page.touchscreen.tap(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
    page.wait_for_selector(".pcm-overlay", timeout=5000)
    checker.ready()
    checker.tap_hit("X. «Подтвердить»", ".pcm-overlay .pcm-btn-confirm")
    try:
        page.wait_for_function("() => document.body && document.body.dataset.afterExit === '1'",
                               timeout=10000)
        exited = True
    except Exception:
        exited = False
    if not exited:
        checker.fail("X — подтверждение не выполнило выход")
    else:
        page.wait_for_timeout(500)
        checker.expect("X. подтверждение — выходов ровно один (одна перезагрузка)",
                       DOCS["n"], 2)




def main():
    global SHOT
    parser = argparse.ArgumentParser(
        description="Chromium: Enter в окне подтверждения нажимает кнопку в фокусе")
    parser.add_argument("page", nargs="?", default=DEFAULT_PAGE,
                        help="страница канала (по умолчанию index-working-test.html)")
    parser.add_argument("--source", action="store_true",
                        help="подменить pretty-confirm.js, confirm-bridge.js и core.js "
                             "исходниками working-test/source (прогон до сборки)")
    parser.add_argument("--chromium", default=os.environ.get("PLAYWRIGHT_CHROMIUM"),
                        help="путь к Chromium (по умолчанию PLAYWRIGHT_CHROMIUM или встроенный)")
    parser.add_argument("--shot", default=None,
                        help="куда сохранить скриншот открытого окна (по умолчанию не снимать)")
    parser.add_argument("--headed", action="store_true",
                        help="показать окно браузера (нужен DISPLAY; в CI не используется)")
    args = parser.parse_args()
    SHOT = Path(args.shot) if args.shot else None
    DOCS["n"] = 0
    sandbox = os.environ.get("PLAYWRIGHT_CHROMIUM_SANDBOX", "1") != "0"

    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    base = f"http://127.0.0.1:{port}"
    threading.Thread(target=server.serve_forever, daemon=True).start()

    failures, errors, blocked = [], [], []
    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(executable_path=args.chromium,
                                           headless=not args.headed,
                                           chromium_sandbox=sandbox)
            try:
                context = browser.new_context(viewport={"width": 393, "height": 852},
                                              has_touch=True, is_mobile=True,
                                              service_workers="block")
                page = context.new_page()
                page.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
                page.on("console", lambda m: errors.append("console: " + m.text)
                        if m.type == "error" else None)

                # Выход перезагружает страницу. Второй документ отдаём пустой
                # страницей с меткой: так видно, что выход состоялся ровно
                # один раз, и нет сетевых ошибок перезагрузки без сервера.
                def route(r):
                    url = r.request.url
                    if r.request.resource_type == "document":
                        DOCS["n"] += 1
                        if DOCS["n"] > 1:
                            r.fulfill(status=200, content_type="text/html",
                                      body='<!doctype html><body data-after-exit="1"></body>')
                            return
                    if url.startswith(base) or url.startswith(("data:", "blob:")):
                        path = url[len(base):] if url.startswith(base) else ""
                        if args.source:
                            for pattern, source in SOURCES.items():
                                if pattern.search(path):
                                    body = source()
                                    SERVED[path.split("?")[0]] = body
                                    r.fulfill(status=200,
                                              content_type="application/javascript",
                                              body=body)
                                    return
                        r.continue_()
                    else:
                        blocked.append(url)
                        r.abort()

                context.route("**/*", route)
                page.goto(f"{base}/{args.page}", wait_until="domcontentloaded", timeout=60000)
                page.wait_for_function("() => typeof window.appConfirm === 'function'", timeout=30000)
                if args.source:
                    # --source обязан грузить именно изменённые исходники.
                    # Сверяем отданные странице тела с локальными файлами.
                    served_core = [b for p, b in SERVED.items() if p.endswith("/core.js")]
                    served_confirm = [b for p, b in SERVED.items()
                                      if p.endswith("/pretty-confirm.js")]
                    local_core = core_bundle()
                    local_confirm = next(src for pat, src in SOURCES.items()
                                         if "pretty-confirm" in pat.pattern)()
                    if not served_core or served_core[-1] != local_core:
                        failures.append("--source: core.js отдан не из исходников "
                                        "(изменённый core не загружен)")
                    if not served_confirm or served_confirm[-1] != local_confirm:
                        failures.append("--source: pretty-confirm.js отдан не из исходников")
                    if not failures:
                        print("[OK] (исходники) страница получила core.js и "
                              "pretty-confirm.js из working-test/source")
                page.evaluate(WATCH_CLICKS)

                checker = Checker(page)
                run(page, checker)
                failures.extend(checker.failures)

            finally:
                browser.close()
    finally:
        server.shutdown()

    if errors:
        failures.append("ошибки страницы/консоли: " + repr(errors[:3]))

    where = "исходники" if args.source else "сборка"
    for problem in failures:
        print("[ОШИБКА] " + problem)
    if failures:
        print(f"ИТОГ ({where}): {len(failures)} провалов")
        return 1
    print(f"[OK] ({where}) Enter и пробел нажимают кнопку в фокусе; Escape отменяет; "
          "быстрый Enter до фокуса ничего не подтверждает")
    return 0


if __name__ == "__main__":
    sys.exit(main())
