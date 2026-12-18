#!/usr/bin/env python3
"""Chromium-регрессия аудита 106, пункт 27: клавиатура на «Линии» с удержанием.

Требование плана (этап 6, п.27): Tab, Enter, пробел и отмена основных действий
с клавиатуры. Защита от случайной записи сохраняется: Enter/пробел на кнопке —
это то же удержание, что и касание, со штатным временем `settings.hold*`;
короткое нажатие ничего не пишет, полное удержание выполняет ровно одно
действие. Автоповтор ОС не второе намерение: `repeat` игнорируется и не
отменяет удержание.

Что проверяется в настоящем Chromium (393×852, локальный http-сервер, без
внешней сети и без API; команды считаются на границе очереди — двойник
`offlineQueueAction` только пишет счётчик и возвращает true):

  S1  фикстура и подмена --source: 4 машины (предел 30×20), у t2 включены все
      четыре основные кнопки, у t1/t3 есть выключенные; сверяется, что страница
      реально получила текущие исходники core, anim-speeds, pretty-confirm,
      confirm-bridge и стили style-04.
  S2  Tab/Shift+Tab доводят до каждой из четырёх кнопок t2, фокус виден
      (`:focus-visible`, обводка ≥2 px, контраст ≥3:1, пиксельная разница
      кадров до/после), не попадает на скрытые/выключенные/перекрытые цели.
  S3  Enter и пробел на каждой кнопке: короткое нажатие ≤150 мс ничего не
      пишет; полное удержание 0.5 с — ровно одно действие своего типа;
      keyup и синтетический click не дублируют; настоящий click от клавиши
      подавлен (preventDefault).
  S4  автоповтор ОС (`autoRepeat`): не запускает второй таймер, не отменяет
      удержание, не даёт второго действия после срабатывания.
  S5  отмена до срока: keyup, Escape, Tab-уход, blur, потеря окна, удаление
      карточки; после каждой отмены следующее полное удержание работает.
  S6  таймер/индикатор/вибрация не зависают: серия импульсов идёт во время
      удержания и прекращается после отмены/срабатывания.
  S7  смешанный ввод: keydown → pointerdown на другую кнопку и pointerdown →
      keydown; .holding не остаётся на первой кнопке, действия не дублируются.
  S8  выключенные и запрещённые правами кнопки не получают фокус и ничего не
      делают; ожидаемый отказ по праву даёт ровно один console.error (точная
      дельта шага); hs<=0 — действие один раз без таймера, автоповтор не дублирует.
  S9  защита цепочки подтверждения: удержание клавиши на кнопке с подсказкой
      «Не истекло время» и открытое во время удержания appConfirm не
      подтверждаются той же удерживаемой клавишей (repeat/keyup), свежий Enter
      после отпускания работает.
  S10 изменение другой машины от второго оператора (`scheduleRenderLine`) во
      время удержания видно после отмены и после полного удержания без нового
      жеста и без вызова flush из теста; 400-мс защита касания не сокращена.
  S11 смена контекста: выбранная смена полосы уже B, state.shift ещё A, машина
      с тем же id — на границе очереди нет команды до и после keyup (и при
      смене полосы во время удержания, и при смене после срабатывания).
  S12 редактирование текста и прокрутка вне кнопок не сломаны.
  S13 (I1) после настоящего жеста прокрутки касанием (>10 px) и его
      завершения touchend/touchcancel клавиатура снова работает без нового
      касания и сброса фикстуры: короткое нажатие не пишет, полное Enter и
      пробел — один раз, hs<=0 — один раз; активная прокрутка по-прежнему
      блокирует запись, прерывает удержание и не оставляет таймера/вибрации;
      отпускание одного из нескольких пальцев не считается концом жеста.

Окно браузера: локально — видимое на рабочем столе `:99` (правило сервера),
в CI (`CI`/`GITHUB_ACTIONS`) — headless. Флаги `--headed`/`--headless` задают
режим явно. Песочница Chromium включена явно и всегда (`chromium_sandbox=True`).

Режимы:
  * --source (по умолчанию) — index-working-test.html, в котором core собран
    из всех текущих исходников core/*.js (как tools/build-working-test.py),
    features/anim-speeds.js, pretty-confirm.js, confirm-bridge.js взяты из
    текущих исходников, а styles/style-04.css подставлен на место первого
    блока стилей. Сборка не выполняется, файлы не пишутся.
  * --built — собранная страница как есть (без подмен). На отстающей сборке
    честно красный; не доказательство новых функций.

Запуск:
  DISPLAY=:99 python3 tests/global/line-keyboard-hold-browser.py --source --shots /tmp/opencode/shots/kb-hold-green
  env -u DISPLAY CI=true GITHUB_ACTIONS=true python3 tests/global/line-keyboard-hold-browser.py --source
Каталог снимков: к переданному --shots (или временному) добавляется уникальный
подкаталог запуска `run-<время>-p<pid>`, поэтому RED/GREEN/CI/--built и
повторные прогоны не затирают снимки друг друга.
Код возврата: 0 — все сценарии совпали с ожиданием, 1 — есть провалы.
"""
import argparse
import http.server
import json
import os
import re
import sys
import tempfile
import time
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
import style_module_sources  # noqa: E402

try:
    from PIL import Image, ImageChops
except Exception:  # pragma: no cover - PIL есть в окружении Playwright
    Image = None
    ImageChops = None

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "working-test"
SOURCE = APP / "source"
PAGE_PATH = "/index-working-test.html"
# Стили модуля style-04: база и файлы владельцев, порядок склейки как в
# modules.json (аудит 106, №43). Читает style_module_sources.
SOURCE_FEATURES = (
    "features/anim-speeds.js",
    "features/pretty-confirm.js",
    "features/confirm-bridge.js",
)

HOLD_MS = 500          # settings.holdArrive/Load/Ttn/NoReturn = 0.5 с
SHORT_MS = 120         # короткое нажатие <= 150 мс
AFTER_MS = 900         # заведомо дольше удержания
MIN_OUTLINE = 2        # видимая обводка фокуса, px
MIN_DIFF = 0.005       # доля изменившихся пикселей кадра до/после фокуса

TRUCKS = 4
TRIPS = 20             # предел сценария 30 машин × 20 рейсов

MAIN_BUTTONS = (
    ("arrive", ".btn-arrive", "arrive"),
    ("load", ".btn-quick", "load"),
    ("ttn", ".btn-ttn", "ttn"),
    ("no-return", ".btn-no-return", "no-return"),
)


def build_id():
    return json.loads((APP / "build-manifest.json").read_text())["version"]


def core_bundle():
    """core.js из всех текущих исходников — как собирает tools/build-working-test.py."""
    spec = json.loads((APP / "modules.json").read_text())
    for module in spec["modules"]:
        if module["name"] == "core":
            return "".join((SOURCE / p).read_text() for p in module["sources"]), list(module["sources"])
    raise SystemExit("в modules.json нет модуля core")


def source_page():
    """Страница канала с текущими исходниками затронутых и смежных модулей.

    Подмена живёт только в ответе локального http-сервера: сборка не
    выполняется, файлы не пишутся. core пересобирается из всех текущих
    исходников (сборка канала отстаёт от HEAD), anim-speeds/pretty-confirm/
    confirm-bridge — из текущих файлов, style-04 — на место первого блока
    стилей (или отдельным блоком сразу после него, чтобы не менять каскад).
    """
    html = (ROOT / "index-working-test.html").read_text()
    bid = build_id()
    substituted = []

    def inline_script(name, body, marker):
        nonlocal html
        if "</script" in body:
            raise SystemExit("в исходнике %s есть '</script' — inline-подмена невозможна" % name)
        tag = re.search(
            r'<script[^>]*src="\./working-test/build/[0-9a-f]+/' + re.escape(name) + r'"[^>]*></script>',
            html)
        if not tag:
            raise SystemExit("в index-working-test.html не найден тег модуля " + name)
        if marker not in body:
            raise SystemExit("в исходнике %s нет ожидаемой метки %r" % (name, marker))
        html = html.replace(tag.group(0), "<script>\n" + body + "\n</script>", 1)
        substituted.append(name)

    core_body, core_sources = core_bundle()
    if "function runLineAction(" not in core_body or "window.__lineHoldActive" not in core_body:
        raise SystemExit("собранный core из исходников не содержит ожидаемых функций линии")
    inline_script("core.js", core_body, "function startHold(")
    for rel in SOURCE_FEATURES:
        body = (SOURCE / rel).read_text()
        inline_script(Path(rel).name, body, "function" if rel.endswith("anim-speeds.js") else "window.")
    if not any("LIVE_LOAD_TS" in (SOURCE / rel).read_text() for rel in SOURCE_FEATURES
               if rel.endswith("anim-speeds.js")):
        raise SystemExit("текущий anim-speeds.js не содержит LIVE_LOAD_TS")

    # Аудит 106, №43: style-04 — модуль из базы и файлов владельцев; стенд
    # берёт весь модуль, иначе правила владельцев не попадут на страницу.
    css = style_module_sources.read_text(SOURCE)
    if "</style" in css:
        raise SystemExit("в исходнике style-04.css есть '</style' — inline-подмена невозможна")
    first = html.find("<style")
    close = html.find("</style>", first)
    if first < 0 or close < 0:
        raise SystemExit("в index-working-test.html нет первого блока стилей")
    tag_end = html.find(">", first) + 1
    inner = html[tag_end:close]
    if inner.strip() == css.strip():
        # Тот же блок: содержимое уже равно исходнику, поэтому ставим метку на
        # него самого, а не заводим второй блок с тем же CSS.
        mode = "содержимое"
        open_tag = html[first:tag_end]
        if 'id="source-style-04"' not in open_tag:
            open_tag = open_tag[:-1].rstrip() + ' id="source-style-04">'
        html = html[:first] + open_tag + "\n" + css + "\n" + html[close:]
    else:
        mode = "после первого блока"
        html = (html[:close + len("</style>")] + '\n  <style id="source-style-04">\n'
                + css + "\n  </style>" + html[close + len("</style>"):])
    if html.count(css) != 1:
        raise SystemExit("style-04 из исходника попал в ответ страницы %d раз вместо одного"
                         % html.count(css))
    if html.count('id="source-style-04"') != 1:
        raise SystemExit("метка source-style-04 в ответе страницы не одна")
    print("РЕЖИМ: --source, сборка %s (подмена в памяти, без сборки)" % bid)
    print("  core.js: пересобран из %d исходников, включая core/17-trip-actions.js и core/18-line-ui.js"
          % len(core_sources))
    print("  из текущих исходников взяты:", ", ".join(substituted))
    print("  styles/style-04.css: стили подставлены: %s" % mode)
    return html, mode, substituted, core_sources


def make_handler(page_override=None):
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

        def do_GET(self):
            path = self.path.split("?")[0]
            if page_override is not None and path == PAGE_PATH:
                body = page_override.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            super().do_GET()

    return Handler


# Фикстура: 4 машины (предел 30×20 — у t1 20 рейсов).
#   t1 — «Приехал» включён, «Погрузка» выключена (машина не приехала);
#   t2 — приехала, lastLoad=0: включены ВСЕ четыре основные кнопки;
#   t3 — «больше не приедет» + ТТН: служебные кнопки выключены;
#   t4 — приехала и в кулдауне ходки: «Приехал/Ходка» выключена.
# Команды не меняют состояние: offlineQueueAction подменён счётчиком.
FIX = r"""(() => {
  try { localStorage.setItem('wt_anim_speeds_v1',
    JSON.stringify({overall:0.2,fill:0.2,shake:0.2,wave:0.2})); } catch(e) {}
  window.__allowed = new Set(['edit_logs','view_truck_phone','call_truck_phone',
    'add_truck_phone','action_arrive','action_load','action_ttn','action_no_return',
    'view_card_stats']);
  hasPermission = a => window.__allowed.has(a);
  hasTabAccess = () => true; permissionsLoaded = true;
  currentUserStatus = 'active'; currentUid = 'u27';
  currentEmail = 'operator27@example.test';
  document.body.setAttribute('data-perms-ready','1');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  document.querySelectorAll('.container').forEach(x => x.style.display = 'block');
  document.querySelectorAll('.tab-content').forEach(x => x.classList.remove('active'));
  const tab = document.getElementById('tab-line');
  if (tab) { tab.classList.add('active'); tab.style.display = 'block';
    document.querySelectorAll('.tab-content').forEach(x => { if (x !== tab) x.style.display = 'none'; }); }
  settings.cycleMinutes = 15;
  settings.holdArrive = 0.5; settings.holdLoad = 0.5;
  settings.holdTtn = 0.5; settings.holdNoReturn = 0.5;
  settings.holdVib = 25; settings.hapticHold = true;
  settings.hapticArrive = true; settings.hapticLoad = true; settings.hapticTtn = true;
  isScrolling = false; touchStartY = 0; touchStartX = 0;
  if (window.__origNasV2Shifts) window.nasV2Shifts = window.__origNasV2Shifts;
  else window.__origNasV2Shifts = window.nasV2Shifts;
  state.shift = {id:'A', objectId:'o', objectName:'Объект', startDate:'13.12.2026'};
  const now = Date.now();
  state.trucks = [
    {id:'t1', brand:'Мерседес 1', number:'к101хм199', defaultVol:12, isGAI:false},
    {id:'t2', brand:'Мерседес 2', number:'к102хм199', defaultVol:12, isGAI:false},
    {id:'t3', brand:'Мерседес 3', number:'к103хм199', defaultVol:12, isGAI:false},
    {id:'t4', brand:'Мерседес 4', number:'к104хм199', defaultVol:12, isGAI:false}
  ];
  const base = now - 30 * 24 * 3600000;
  state.logs = [];
  for (let i = 0; i < 20; i++) state.logs.push({id:'l1_' + i, truckId:'t1',
    volume:12, timestamp:base + i * 1000, shiftId:'A'});
  state.truckStatus = {
    t1: {onLine:true, shiftId:'A', cycleRevision:1, ttnRevision:0},
    t2: {onLine:true, shiftId:'A', cycleRevision:1, ttnRevision:0,
      arriveStatus:'09:00', arriveTimestamp:now, lastLoadTimestamp:0},
    t3: {onLine:true, shiftId:'A', cycleRevision:1, ttnRevision:0,
      noReturn:true, ttnStatus:true},
    t4: {onLine:true, shiftId:'A', cycleRevision:1, ttnRevision:0,
      arriveStatus:'09:05', arriveTimestamp:now, lastLoadTimestamp:now}
  };
  try { if (typeof cancelHold === 'function') cancelHold(document.querySelector('.holding')); } catch(e) {}
  document.querySelectorAll('.holding').forEach(x => x.classList.remove('holding'));
  if (typeof closeEditLogModal === 'function') { try { closeEditLogModal(); } catch(e) {} }
  document.querySelectorAll('.pcm-overlay').forEach(x => x.remove());
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  const list = document.getElementById('trucksLineList');
  if (list) list.innerHTML = '';
  window.__lineAnimating = false; window.__linePendingRender = false;
  if (typeof renderLine === 'function') renderLine();
  return true;
})()"""

# Приборы: счётчики на границе очереди и исполнения, вибрация, журнал клавиш
# и кликов. Ничего не обнуляется между шагами, кроме массивов одного прогона
# (это счётчики сценария, не ошибки страницы).
INSTRUMENT = r"""(() => {
  window.__kb = window.__kb || {queue:[], exec:[], vib:[], keys:[], clicks:[]};
  if (!window.__kbWired) {
    window.__kbWired = true;
    offlineQueueAction = function(type, id, intent) {
      window.__kb.queue.push({type:type, id:id, shiftId:intent && intent.shiftId,
        at:performance.now()});
      if (typeof window.__kbOnQueue === 'function') {
        const fn = window.__kbOnQueue;
        window.__kbOnQueue = null;
        fn(type, id, intent);
      }
      return true;
    };
    const origExec = executeAction;
    executeAction = function(type, id) {
      window.__kb.exec.push({type:type, id:id, at:performance.now()});
      return origExec.apply(this, arguments);
    };
    const origVib = navigator.vibrate ? navigator.vibrate.bind(navigator) : null;
    navigator.vibrate = function(pattern) {
      window.__kb.vib.push({pattern:pattern, at:performance.now()});
      if (origVib) { try { return origVib(pattern); } catch(e) {} }
      return true;
    };
    const where = e => {
      const b = e.target && e.target.closest ? e.target.closest('.truck-card .btn') : null;
      return {card: b ? (b.closest('.truck-card').dataset.truckId || null) : null,
        cls: b ? String(b.className || '') : ''};
    };
    document.addEventListener('keydown', e => {
      if (!e.target || !e.target.closest || !e.target.closest('.truck-card')) return;
      window.__kb.keys.push(Object.assign({type:'keydown', key:e.key,
        repeat:!!e.repeat, prevented:e.defaultPrevented, at:performance.now()}, where(e)));
    }, false);
    document.addEventListener('keyup', e => {
      if (!e.target || !e.target.closest || !e.target.closest('.truck-card')) return;
      window.__kb.keys.push(Object.assign({type:'keyup', key:e.key,
        repeat:!!e.repeat, prevented:e.defaultPrevented, at:performance.now()}, where(e)));
    }, false);
    document.addEventListener('click', e => {
      const b = e.target && e.target.closest ? e.target.closest('.truck-card .btn') : null;
      if (!b) return;
      window.__kb.clicks.push({card:b.closest('.truck-card').dataset.truckId || null,
        cls:String(b.className || ''), at:performance.now()});
    }, true);
  }
  window.__kb.queue.length = 0; window.__kb.exec.length = 0;
  window.__kb.vib.length = 0; window.__kb.keys.length = 0; window.__kb.clicks.length = 0;
  window.__kbOnQueue = null;
  return 'ok';
})()"""

INFO = r"""() => {
  const a = document.activeElement;
  if (!a || a === document.body) return {body:true};
  const r = a.getBoundingClientRect();
  const cs = getComputedStyle(a);
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  const hit = (cx >= 0 && cy >= 0 && cx < innerWidth && cy < innerHeight)
    ? document.elementFromPoint(cx, cy) : null;
  const card = a.closest && a.closest('.truck-card');
  return {
    body:false, tag:a.tagName, cls:String(a.className || ''), id:a.id || '',
    card:card ? card.dataset.truckId : null,
    disabled:!!a.disabled,
    visible:!!(a.checkVisibility ? a.checkVisibility({checkOpacity:true, checkVisibilityCSS:true})
      : (r.width > 0 && r.height > 0)),
    w:r.width, h:r.height,
    inViewport: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth,
    hit: !!(hit && (hit === a || a.contains(hit) || hit.contains(a))),
    outlineStyle:cs.outlineStyle, outlineWidth:cs.outlineWidth,
    outlineColor:cs.outlineColor, bg:cs.backgroundColor,
    cardBg: card ? getComputedStyle(card).backgroundColor : null,
    focusVisible: a.matches ? a.matches(':focus-visible') : false,
    tabIndex:a.tabIndex
  };
}"""


def parse_rgb(text):
    m = re.search(r"rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?\s*\)", text or "")
    if not m:
        return None
    r, g, b = (int(m.group(1)), int(m.group(2)), int(m.group(3)))
    a = float(m.group(4)) if m.group(4) is not None else 1.0
    return r, g, b, a


def luminance(rgb):
    def channel(c):
        c = c / 255.0
        return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4
    return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2])


def contrast_ratio(a, b):
    la, lb = luminance(a), luminance(b)
    hi, lo = max(la, lb), min(la, lb)
    return (hi + 0.05) / (lo + 0.05)


def diff_ratio(img_a, img_b):
    if img_a.size != img_b.size:
        return 1.0
    diff = ImageChops.difference(img_a, img_b)
    px = diff.load()
    w, h = diff.size
    changed = 0
    for y in range(h):
        for x in range(w):
            r, g, b = px[x, y]
            if max(r, g, b) > 12:
                changed += 1
    return changed / float(w * h) if w and h else 0.0


def capture_button(page, selector, path=None):
    from io import BytesIO
    box = page.evaluate("""(sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      el.scrollIntoView({block:'center'});
      const r = el.getBoundingClientRect();
      return {x:r.left, y:r.top, w:r.width, h:r.height};
    }""", selector)
    if not box:
        return None
    page.wait_for_timeout(80)
    box = page.evaluate("""(sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {x:r.left, y:r.top, w:r.width, h:r.height};
    }""", selector)
    raw = page.screenshot()
    if Image is None:
        return None
    im = Image.open(BytesIO(raw)).convert("RGB")
    vw = page.viewport_size["width"] if page.viewport_size else 393
    scale = im.width / float(vw) if vw else 1.0
    pad = 10
    left = max(0, int((box["x"] - pad) * scale))
    top = max(0, int((box["y"] - pad) * scale))
    right = min(im.width, int((box["x"] + box["w"] + pad) * scale))
    bottom = min(im.height, int((box["y"] + box["h"] + pad) * scale))
    crop = im.crop((left, top, right, bottom))
    if path:
        crop.save(str(path))
    return crop


def cdp_repeat(cdp, key):
    if key == "Space":
        cdp.send("Input.dispatchKeyEvent", {
            "type": "keyDown", "key": " ", "code": "Space",
            "windowsVirtualKeyCode": 32, "nativeVirtualKeyCode": 32, "autoRepeat": True})
    else:
        cdp.send("Input.dispatchKeyEvent", {
            "type": "keyDown", "key": "Enter", "code": "Enter",
            "windowsVirtualKeyCode": 13, "nativeVirtualKeyCode": 13, "autoRepeat": True})


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--source", action="store_true",
                        help="подставить текущие исходники (по умолчанию)")
    parser.add_argument("--built", action="store_true",
                        help="собранная страница как есть (без подмен)")
    parser.add_argument("--headed", action="store_true",
                        help="показать окно браузера (по умолчанию локально, не в CI)")
    parser.add_argument("--headless", action="store_true", help="без окна (по умолчанию в CI)")
    parser.add_argument("--chromium", default=None,
                        help="путь к исполняемому файлу Chromium (по умолчанию — из Playwright)")
    parser.add_argument("--shots", default=None,
                        help="каталог для снимков видимого фокуса (уникальный на запуск)")
    args = parser.parse_args()
    if args.source and args.built:
        raise SystemExit("нельзя одновременно --source и --built")

    use_source = not args.built
    ci = (os.environ.get("CI", "").lower() in ("1", "true")
          or os.environ.get("GITHUB_ACTIONS", "").lower() in ("1", "true"))
    headless = True if ci else False
    if args.headed:
        headless = False
    if args.headless:
        headless = True
    if not headless and not os.environ.get("DISPLAY"):
        raise SystemExit("видимый браузер требует DISPLAY=:99 (или запустите с --headless)")
    print("ОКНО:", "headless" if headless else "видимое на DISPLAY=" + os.environ["DISPLAY"])
    print("ПЕСОЧНИЦА CHROMIUM: включена (chromium_sandbox=True)")
    if use_source:
        page_override, style_mode, substituted, core_sources = source_page()
    else:
        page_override, style_mode, substituted, core_sources = None, None, [], []
        print("РЕЖИМ: собранная страница как есть (сборка %s, без подмен)" % build_id())

    shots_base = Path(args.shots) if args.shots else Path(tempfile.mkdtemp(prefix="line-kb-hold-"))
    shots_base.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    n = 0
    while True:
        shots = shots_base / ("run-%s-p%d%s" % (stamp, os.getpid(), "" if n == 0 else "-%d" % n))
        try:
            shots.mkdir(parents=False, exist_ok=False)
            break
        except FileExistsError:
            n += 1

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(page_override))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = "http://127.0.0.1:%d" % server.server_port
    page_url = base_url + PAGE_PATH

    failures = []
    results = {}
    errors = []            # pageerror — копится весь прогон, не обнуляется
    console_errors = []    # console.error — копится весь прогон
    external = []          # запросы наружу — копится весь прогон
    bad_responses = []     # ответы >=400 на свои ресурсы
    failed_requests = []   # оборванные запросы к своим ресурсам

    def check(name, ok, message):
        if not ok:
            failures.append(name + ": " + message)

    def counts():
        return {"pageerror": len(errors), "console": len(console_errors),
                "external": len(external), "bad": len(bad_responses),
                "failed": len(failed_requests)}

    def check_delta(name, before, allow_console=0, console_substr=None):
        after = counts()
        check(name, after["pageerror"] == before["pageerror"],
              "pageerror на шаге: %r" % (errors[before["pageerror"]:][:3],))
        check(name, after["external"] == before["external"],
              "запрос наружу на шаге: %r" % (external[before["external"]:][:3],))
        check(name, after["bad"] == before["bad"],
              "ответ >=400 на шаге: %r" % (bad_responses[before["bad"]:][:3],))
        check(name, after["failed"] == before["failed"],
              "оборванный запрос на шаге: %r" % (failed_requests[before["failed"]:][:3],))
        delta_console = after["console"] - before["console"]
        check(name, delta_console == allow_console,
              "ошибок консоли на шаге %d вместо %d: %r"
              % (delta_console, allow_console, console_errors[before["console"]:][:3]))
        if allow_console and console_substr:
            new = console_errors[before["console"]:after["console"]]
            check(name, all(console_substr in m for m in new),
                  "неожиданный текст ошибки консоли: %r" % (new[:3],))
        return after

    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(executable_path=args.chromium, headless=headless,
                                           chromium_sandbox=True)
            try:
                context = browser.new_context(viewport={"width": 393, "height": 852},
                                              device_scale_factor=2, is_mobile=True,
                                              has_touch=True, service_workers="block")

                def route(route_obj):
                    url = route_obj.request.url
                    if url.startswith(base_url) or url.startswith("data:") \
                            or url.startswith("blob:"):
                        route_obj.continue_()
                    else:
                        external.append(url)
                        route_obj.abort()

                # Запрет внешней сети ставится до первой навигации.
                context.route("**/*", route)

                page = context.new_page()
                page.on("pageerror", lambda e: errors.append(str(e)))

                def on_console(msg):
                    if msg.type == "error":
                        console_errors.append(msg.text)

                def on_response(resp):
                    req = resp.request
                    if req.url.startswith(base_url) and resp.status >= 400:
                        bad_responses.append("%d %s" % (resp.status, req.url))

                def on_failed(req):
                    if req.url.startswith(base_url):
                        failed_requests.append(req.url)

                page.on("console", on_console)
                page.on("response", on_response)
                page.on("requestfailed", on_failed)

                page.goto(page_url, wait_until="domcontentloaded")
                page.wait_for_timeout(2500)

                cdp = context.new_cdp_session(page)
                boot_counts = counts()

                def settle():
                    page.evaluate("""async () => {
                      const t0 = Date.now();
                      while (window.__lineAnimating && Date.now() - t0 < 9000) {
                        await new Promise(r => setTimeout(r, 50));
                      }
                      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                    }""")
                    page.wait_for_timeout(100)

                def reset():
                    page.evaluate(FIX)
                    page.evaluate(INSTRUMENT)
                    page.wait_for_timeout(80)
                    settle()
                    # Очистка долга отложенной перерисовки от прошлого сценария
                    # (проверочные шаги S10 flush сами не вызывают).
                    page.evaluate("() => { if (typeof window.__lineFlushDeferred === 'function') window.__lineFlushDeferred(); }")
                    page.wait_for_timeout(160)
                    page.evaluate(INSTRUMENT)
                    page.wait_for_timeout(40)

                def probe():
                    return page.evaluate("""() => ({
                      queue: window.__kb.queue.map(q => ({type:q.type, id:q.id, shiftId:q.shiftId})),
                      exec: window.__kb.exec.map(q => ({type:q.type, id:q.id})),
                      vib: window.__kb.vib.length,
                      keys: window.__kb.keys.map(k => ({type:k.type, key:k.key, repeat:k.repeat,
                        prevented:k.prevented, cls:k.cls, card:k.card})),
                      clicks: window.__kb.clicks.length,
                      holding: [...document.querySelectorAll('.holding')].map(b => ({
                        card: b.closest('.truck-card') ? b.closest('.truck-card').dataset.truckId : null,
                        cls: String(b.className || '')}))
                    })""")

                def tab_to(selector, max_tabs=120):
                    page.evaluate("""() => {
                      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
                      document.body.focus(); window.scrollTo(0, 0);
                    }""")
                    page.wait_for_timeout(40)
                    for i in range(max_tabs):
                        page.keyboard.press("Tab")
                        page.wait_for_timeout(25)
                        ok = page.evaluate("""(sel) => {
                          const a = document.activeElement;
                          return !!(a && a.matches && a.matches(sel));
                        }""", selector)
                        if ok:
                            return i + 1
                    return 0

                # ===== S1: фикстура и подмена исходников =====
                reset()
                s1 = page.evaluate("""() => {
                  const card = id => document.querySelector('.truck-card[data-truck-id="' + id + '"]');
                  const btn = (id, cls) => {
                    const el = card(id) && card(id).querySelector(cls);
                    return el ? {disabled:!!el.disabled,
                      kd:el.getAttribute('onkeydown') || '', ku:el.getAttribute('onkeyup') || '',
                      bl:el.getAttribute('onblur') || '',
                      pd:el.getAttribute('onpointerdown') || '', pu:el.getAttribute('onpointerup') || ''} : null;
                  };
                  const inline = [...document.scripts].filter(s => !s.src);
                  const has = marker => inline.some(s => s.textContent.includes(marker));
                  const styles = [...document.head.querySelectorAll('style')];
                  const sourceStyle = document.getElementById('source-style-04');
                  const styleText = sourceStyle ? sourceStyle.textContent
                    : (styles[0] ? styles[0].textContent : '');
                  return {
                    cards: document.querySelectorAll('.truck-card[data-truck-id]').length,
                    trucks: state.trucks.length,
                    maxTrips: Math.max(...state.trucks.map(t => state.logs.filter(l => l.truckId === t.id).length)),
                    t2: {arrive:btn('t2','.btn-arrive'), quick:btn('t2','.btn-quick'),
                         ttn:btn('t2','.btn-ttn'), noReturn:btn('t2','.btn-no-return')},
                    t1Quick:btn('t1','.btn-quick'),
                    t3Ttn:btn('t3','.btn-ttn'), t3NoReturn:btn('t3','.btn-no-return'),
                    t4Arrive:btn('t4','.btn-arrive'),
                    hasRunLineAction: has('function runLineAction('),
                    hasLiveLoadTs: has('LIVE_LOAD_TS'),
                    hasLineHoldActive: has('window.__lineHoldActive'),
                    styleSource: !!sourceStyle,
                    styleHasAdminHold: styleText.includes('.btn-arrive.admin-can-hold'),
                    styleHasFocusRule: styleText.includes('.truck-card .action-row .btn:focus-visible')
                  };
                }""")
                results["S1"] = s1
                check("S1", s1["cards"] == TRUCKS and s1["trucks"] == TRUCKS,
                      "карточек %r из %r машин" % (s1["cards"], s1["trucks"]))
                check("S1", s1["maxTrips"] <= TRIPS,
                      "рейсов у машины %r больше предела %r" % (s1["maxTrips"], TRIPS))
                t2 = s1["t2"]
                for key in ("arrive", "quick", "ttn", "noReturn"):
                    check("S1", t2[key] and not t2[key]["disabled"],
                          "кнопка t2.%s не включена: %r" % (key, t2[key]))
                    check("S1", t2[key] and "start" in t2[key]["pd"] and "cancelHold" in t2[key]["pu"],
                          "кнопка t2.%s без штатных обработчиков касания: %r" % (key, t2[key]))
                check("S1", s1["t1Quick"] and s1["t1Quick"]["disabled"],
                      "у t1 «Погрузка» должна быть выключена")
                check("S1", s1["t3Ttn"] and s1["t3Ttn"]["disabled"],
                      "у t3 ТТН должна быть выключена")
                check("S1", s1["t3NoReturn"] and s1["t3NoReturn"]["disabled"],
                      "у t3 «больше не приедет» должна быть выключена")
                check("S1", s1["t4Arrive"] and s1["t4Arrive"]["disabled"],
                      "у t4 «Ходка» в кулдауне должна быть выключена")
                if use_source:
                    check("S1", s1["hasRunLineAction"] and s1["hasLineHoldActive"],
                          "страница не получила текущий core из исходников (runLineAction=%r, lineHold=%r)"
                          % (s1["hasRunLineAction"], s1["hasLineHoldActive"]))
                    check("S1", s1["hasLiveLoadTs"],
                          "страница не получила текущий anim-speeds (нет LIVE_LOAD_TS)")
                    check("S1", s1["styleSource"] and s1["styleHasAdminHold"],
                          "страница не получила текущий style-04 (sourceStyle=%r, adminHold=%r)"
                          % (s1["styleSource"], s1["styleHasAdminHold"]))
                    check("S1", style_mode in ("содержимое", "после первого блока"),
                          "неизвестный способ подмены стилей: %r" % (style_mode,))
                results["S1source"] = {"mode": "source" if use_source else "built",
                    "build": build_id(), "substituted": substituted,
                    "coreSources": len(core_sources), "styleMode": style_mode}
                check_delta("S1", boot_counts)
                print("S1: фикстура ok, карточек %d, max рейсов %d, подмена %r, focus-rule=%r"
                      % (s1["cards"], s1["maxTrips"], substituted, s1["styleHasFocusRule"]))

                # ===== S2: Tab/Shift+Tab и видимый фокус =====
                before = counts()
                reset()
                page.evaluate("""() => {
                  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
                  document.body.focus(); window.scrollTo(0, 0);
                }""")
                page.wait_for_timeout(60)
                stops = []
                seen = set()
                for i in range(120):
                    page.keyboard.press("Tab")
                    page.wait_for_timeout(25)
                    info = page.evaluate(INFO)
                    if info.get("body"):
                        break
                    sig = (info.get("tag"), info.get("card"), info.get("cls"), info.get("id"))
                    stops.append(info)
                    if sig in seen:
                        break
                    seen.add(sig)
                    if len(seen) > 80:
                        break
                results["S2stops"] = stops
                check("S2", len(stops) >= 4, "Tab не прошёл по органам линии: остановок %d" % len(stops))
                t2_main = {}
                for info in stops:
                    if info.get("card") == "t2":
                        for name, cls, _ in MAIN_BUTTONS:
                            if cls.lstrip(".") in (info.get("cls") or "").split():
                                t2_main[name] = info
                    check("S2", not info.get("disabled"),
                          "Tab попал на выключенную кнопку: %r" % (info,))
                    if info.get("card"):
                        check("S2", info.get("visible") and info.get("inViewport") and info.get("hit"),
                              "Tab попал на скрытую/перекрытую/заэкранную цель: %r" % (info,))
                for name, cls, _ in MAIN_BUTTONS:
                    check("S2", name in t2_main,
                          "Tab не довёл до основной кнопки t2 %s" % name)
                for card_id, cls, label in (("t1", ".btn-quick", "t1 Погрузка"),
                                            ("t3", ".btn-ttn", "t3 ТТН"),
                                            ("t3", ".btn-no-return", "t3 больше не приедет"),
                                            ("t4", ".btn-arrive", "t4 Ходка")):
                    hit = [s for s in stops if s.get("card") == card_id
                           and cls.lstrip(".") in (s.get("cls") or "").split()]
                    check("S2", not hit, "Tab попал на выключенную кнопку %s: %r" % (label, hit[:1]))

                # Shift+Tab назад по четырём кнопкам t2.
                reset()
                n = tab_to('.truck-card[data-truck-id="t2"] .btn-no-return')
                check("S2", n > 0, "Tab не дошёл до t2 «больше не приедет» для обратного хода")
                back = []
                for _ in range(3):
                    page.keyboard.press("Shift+Tab")
                    page.wait_for_timeout(30)
                    back.append(page.evaluate(INFO))
                back_classes = [b.get("cls") or "" for b in back]
                check("S2", len(back_classes) == 3
                      and "btn-ttn" in back_classes[0].split()
                      and "btn-quick" in back_classes[1].split()
                      and "btn-arrive" in back_classes[2].split(),
                      "Shift+Tab вернул не те кнопки: %r" % (back_classes,))
                for b in back:
                    check("S2", b.get("visible") and b.get("hit") and not b.get("disabled"),
                          "Shift+Tab привёл к недоступной цели: %r" % (b,))

                # Видимый фокус каждой кнопки: пиксельная разница и обводка.
                focus_results = {}
                for name, cls, _ in MAIN_BUTTONS:
                    reset()
                    sel = '.truck-card[data-truck-id="t2"] ' + cls
                    page.evaluate("""(sel) => {
                      const el = document.querySelector(sel);
                      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
                      document.body.focus();
                      if (el) el.scrollIntoView({block:'center'});
                    }""", sel)
                    page.wait_for_timeout(80)
                    before_img = capture_button(page, sel, shots / ("focus-%s-before.png" % name))
                    n = tab_to(sel)
                    check("S2", n > 0, "Tab не дошёл до кнопки t2 %s для снимка фокуса" % name)
                    if n == 0:
                        continue
                    page.evaluate("""(sel) => {
                      const el = document.querySelector(sel);
                      if (el) el.scrollIntoView({block:'center'});
                    }""", sel)
                    page.wait_for_timeout(100)
                    after_img = capture_button(page, sel, shots / ("focus-%s.png" % name))
                    info = page.evaluate(INFO)
                    ratio = diff_ratio(before_img, after_img) if (before_img and after_img) else 0.0
                    oc = parse_rgb(info.get("outlineColor"))
                    bg = parse_rgb(info.get("cardBg")) or parse_rgb(info.get("bg"))
                    cr = contrast_ratio(oc[:3], bg[:3]) if (oc and bg and oc[3] > 0 and bg[3] > 0) else 0.0
                    ow = 0.0
                    try:
                        ow = float((info.get("outlineWidth") or "0px").replace("px", ""))
                    except ValueError:
                        ow = 0.0
                    focus_results[name] = dict(info, diff=round(ratio, 4), contrast=round(cr, 2),
                                               outline_px=ow)
                    check("S2", info.get("focusVisible") is True,
                          "%s: кнопка в фокусе, но :focus-visible не сработал: %r" % (name, info))
                    check("S2", info.get("outlineStyle") not in ("none", "auto", "")
                          and ow >= MIN_OUTLINE,
                          "%s: обводка фокуса не видна (style=%r width=%r)"
                          % (name, info.get("outlineStyle"), info.get("outlineWidth")))
                    check("S2", cr >= 3.0,
                          "%s: контраст обводки фокуса %.2f < 3:1 (цвет %r, фон %r)"
                          % (name, cr, info.get("outlineColor"), info.get("cardBg")))
                    check("S2", ratio >= MIN_DIFF,
                          "%s: кадр до/после фокуса почти не изменился: %.4f" % (name, ratio))
                results["S2focus"] = focus_results
                check_delta("S2", before)
                print("S2: остановок Tab %d, Shift+Tab %r; фокус: %s"
                      % (len(stops), back_classes,
                         {k: (v.get("outlineStyle"), v.get("outlineWidth"), v.get("contrast"), v.get("diff"))
                          for k, v in focus_results.items()}))

                # ===== S3: короткое нажатие и полное удержание каждой кнопки =====
                before = counts()
                s3 = {}
                for name, cls, action_type in MAIN_BUTTONS:
                    sel = '.truck-card[data-truck-id="t2"] ' + cls
                    for key_label, key_pw in (("Enter", "Enter"), ("Space", "Space")):
                        reset()
                        n = tab_to(sel)
                        check("S3", n > 0, "Tab не дошёл до t2 %s (%s)" % (name, key_label))
                        if n == 0:
                            continue
                        p0 = probe()
                        page.keyboard.down(key_pw)
                        page.wait_for_timeout(SHORT_MS)
                        page.keyboard.up(key_pw)
                        page.wait_for_timeout(AFTER_MS)
                        p1 = probe()
                        short_delta = len(p1["queue"]) - len(p0["queue"])
                        check("S3", short_delta == 0,
                              "%s/%s: короткое нажатие %d мс записало %d команд: %r"
                              % (name, key_label, SHORT_MS, short_delta, p1["queue"]))
                        page.keyboard.down(key_pw)
                        page.wait_for_timeout(HOLD_MS + 160)
                        p2 = probe()
                        full_delta = len(p2["queue"]) - len(p1["queue"])
                        check("S3", full_delta == 1,
                              "%s/%s: полное удержание дало %d команд вместо 1: %r"
                              % (name, key_label, full_delta, p2["queue"]))
                        if full_delta == 1:
                            q = p2["queue"][-1]
                            check("S3", q["type"] == action_type and q["id"] == "t2",
                                  "%s/%s: команда не та: %r (ждали %s/t2)"
                                  % (name, key_label, q, action_type))
                        check("S3", not p2["holding"],
                              "%s/%s: после срабатывания остался .holding: %r"
                              % (name, key_label, p2["holding"]))
                        page.keyboard.up(key_pw)
                        page.wait_for_timeout(150)
                        p3 = probe()
                        check("S3", len(p3["queue"]) == len(p2["queue"]),
                              "%s/%s: keyup добавил команду (%d → %d)"
                              % (name, key_label, len(p2["queue"]), len(p3["queue"])))
                        check("S3", p3["clicks"] == 0,
                              "%s/%s: настоящий клик от клавиши не подавлен: %r"
                              % (name, key_label, p3["clicks"]))
                        kd = [k for k in p3["keys"] if k["type"] == "keydown"
                              and k["card"] == "t2" and cls.lstrip(".") in (k["cls"] or "").split()]
                        check("S3", kd and all(k["prevented"] for k in kd),
                              "%s/%s: keydown не отменил штатный click: %r"
                              % (name, key_label, kd[:2]))
                        page.evaluate("(sel) => document.querySelector(sel).click()", sel)
                        page.wait_for_timeout(120)
                        p4 = probe()
                        check("S3", len(p4["queue"]) == len(p3["queue"]),
                              "%s/%s: синтетический click добавил команду (%d → %d)"
                              % (name, key_label, len(p3["queue"]), len(p4["queue"])))
                        s3["%s/%s" % (name, key_label)] = {
                            "short": short_delta, "full": full_delta,
                            "queue": p2["queue"], "clicksAfterKeys": p3["clicks"]}
                results["S3"] = s3
                check_delta("S3", before)
                print("S3: %s" % {k: (v["short"], v["full"], [q["type"] for q in v["queue"]])
                                  for k, v in s3.items()})

                # ===== S4: автоповтор ОС во время и после срабатывания =====
                before = counts()
                s4 = {}
                for name, cls, action_type, key_pw, cdp_key in (
                        ("arrive", ".btn-arrive", "arrive", "Enter", "Enter"),
                        ("load", ".btn-quick", "load", "Space", "Space")):
                    reset()
                    sel = '.truck-card[data-truck-id="t2"] ' + cls
                    n = tab_to(sel)
                    check("S4", n > 0, "Tab не дошёл до t2 %s для автоповтора" % name)
                    if n == 0:
                        continue
                    page.keyboard.down(key_pw)
                    page.wait_for_timeout(100)
                    cdp_repeat(cdp, cdp_key)
                    page.wait_for_timeout(80)
                    cdp_repeat(cdp, cdp_key)
                    page.wait_for_timeout(120)
                    mid = probe()
                    check("S4", len(mid["queue"]) == 0,
                          "%s: автоповтор до срока выполнил команду: %r" % (name, mid["queue"]))
                    check("S4", len(mid["holding"]) == 1,
                          "%s: автоповтор снял .holding (удержание отменено): %r"
                          % (name, mid["holding"]))
                    page.wait_for_timeout(280)
                    fired = probe()
                    check("S4", len(fired["queue"]) == 1,
                          "%s: после автоповтора полное удержание не сработало за 0.5 с "
                          "(таймер перезапущен/отменён?): %r" % (name, fired["queue"]))
                    if fired["queue"]:
                        check("S4", fired["queue"][0]["type"] == action_type,
                              "%s: неверный тип команды при автоповторе: %r"
                              % (name, fired["queue"][0]))
                    check("S4", not fired["holding"],
                          "%s: после срабатывания остался .holding: %r" % (name, fired["holding"]))
                    cdp_repeat(cdp, cdp_key)
                    page.wait_for_timeout(70)
                    cdp_repeat(cdp, cdp_key)
                    page.wait_for_timeout(120)
                    after = probe()
                    check("S4", len(after["queue"]) == 1,
                          "%s: автоповтор после срабатывания дал дубль: %r" % (name, after["queue"]))
                    page.keyboard.up(key_pw)
                    page.wait_for_timeout(150)
                    end = probe()
                    check("S4", len(end["queue"]) == 1,
                          "%s: keyup после автоповтора дал дубль: %r" % (name, end["queue"]))
                    repeats = [k for k in end["keys"] if k["type"] == "keydown" and k["repeat"]]
                    check("S4", len(repeats) >= 2,
                          "%s: браузер не прислал repeat=true — проверка недостоверна: %r"
                          % (name, end["keys"]))
                    s4[name] = {"queue": end["queue"], "repeats": len(repeats)}
                results["S4"] = s4
                check_delta("S4", before)
                print("S4: %s" % s4)

                # ===== S5: отмена до срока и повтор после отмены =====
                before = counts()
                s5 = {}
                sel_arrive = '.truck-card[data-truck-id="t2"] .btn-arrive'

                def cancel_case(label, action):
                    reset()
                    n = tab_to(sel_arrive)
                    check("S5", n > 0, "%s: Tab не дошёл до «Приехал»" % label)
                    if n == 0:
                        return
                    page.keyboard.down("Enter")
                    page.wait_for_timeout(120)
                    mid = probe()
                    check("S5", len(mid["holding"]) == 1,
                          "%s: удержание не началось (.holding нет)" % label)
                    action()
                    page.wait_for_timeout(150)
                    p1 = probe()
                    check("S5", not p1["holding"],
                          "%s: после отмены остался .holding: %r" % (label, p1["holding"]))
                    page.wait_for_timeout(HOLD_MS)
                    page.keyboard.up("Enter")
                    page.wait_for_timeout(150)
                    p2 = probe()
                    check("S5", len(p2["queue"]) == 0 and len(p2["exec"]) == 0,
                          "%s: после отмены действие всё равно выполнено: queue=%r exec=%r"
                          % (label, p2["queue"], p2["exec"]))
                    # Повтор после отмены: обычное полное удержание снова работает.
                    reset()
                    n2 = tab_to(sel_arrive)
                    if n2 == 0:
                        check("S5", False, "%s: повтор — Tab не дошёл до «Приехал»" % label)
                        return
                    page.keyboard.down("Enter")
                    page.wait_for_timeout(HOLD_MS + 160)
                    page.keyboard.up("Enter")
                    page.wait_for_timeout(150)
                    p3 = probe()
                    check("S5", len(p3["queue"]) == 1 and p3["queue"][0]["type"] == "arrive",
                          "%s: после отмены следующее удержание не сработало: %r"
                          % (label, p3["queue"]))
                    s5[label] = {"cancelQueue": p2["queue"], "retryQueue": p3["queue"]}

                cancel_case("keyup", lambda: page.keyboard.up("Enter"))
                # keyup-кейс отпустил клавишу сам; лишний up ниже безвреден.
                cancel_case("Escape", lambda: page.keyboard.press("Escape"))
                cancel_case("Tab-уход", lambda: page.keyboard.press("Tab"))
                cancel_case("blur кнопки",
                            lambda: page.evaluate("() => document.activeElement && document.activeElement.blur()"))
                cancel_case("потеря окна (window blur)",
                            lambda: page.evaluate("() => window.dispatchEvent(new Event('blur'))"))

                def remove_card():
                    page.evaluate("""() => {
                      state.trucks = state.trucks.filter(t => t.id !== 't2');
                      delete state.truckStatus.t2;
                      window.renderLine();
                    }""")
                    page.wait_for_timeout(80)
                    gone = page.evaluate("() => !document.querySelector('.truck-card[data-truck-id=\"t2\"]')")
                    check("S5", gone, "удаление карточки: карточка t2 осталась в DOM")

                cancel_case("удаление карточки", remove_card)
                results["S5"] = s5
                check_delta("S5", before)
                print("S5: %s" % {k: (len(v["cancelQueue"]), len(v["retryQueue"]))
                                  for k, v in s5.items()})

                # ===== S6: таймер/индикатор/вибрация не зависают =====
                before = counts()
                reset()
                n = tab_to(sel_arrive)
                check("S6", n > 0, "Tab не дошёл до «Приехал» для вибрации")
                page.keyboard.down("Enter")
                page.wait_for_timeout(300)
                during = probe()
                check("S6", len(during["holding"]) == 1 and "holding" in during["holding"][0]["cls"],
                      "S6: индикатор удержания (.holding) не показан: %r" % (during["holding"],))
                check("S6", during["vib"] >= 2,
                      "S6: серия вибрации удержания не идёт: импульсов %d" % during["vib"])
                check("S6", len(during["queue"]) == 0,
                      "S6: до срока уже есть команда: %r" % (during["queue"],))
                page.keyboard.up("Enter")
                page.wait_for_timeout(80)
                canceled = probe()
                page.wait_for_timeout(360)
                later = probe()
                check("S6", canceled["vib"] == later["vib"],
                      "S6: вибрация продолжается после отмены: %d → %d"
                      % (canceled["vib"], later["vib"]))
                check("S6", not later["holding"] and len(later["queue"]) == 0,
                      "S6: после отмены остался индикатор/команда: %r / %r"
                      % (later["holding"], later["queue"]))
                reset()
                tab_to(sel_arrive)
                page.keyboard.down("Enter")
                page.wait_for_timeout(HOLD_MS + 180)
                fired = probe()
                check("S6", len(fired["queue"]) == 1,
                      "S6: полное удержание не сработало: %r" % (fired["queue"],))
                check("S6", not fired["holding"],
                      "S6: индикатор остался после срабатывания: %r" % (fired["holding"],))
                page.wait_for_timeout(360)
                after_fire = probe()
                check("S6", after_fire["vib"] == fired["vib"],
                      "S6: вибрация продолжается после срабатывания: %d → %d"
                      % (fired["vib"], after_fire["vib"]))
                page.keyboard.up("Enter")
                results["S6"] = {"duringVib": during["vib"], "afterCancelVib": later["vib"],
                                 "afterFireVib": after_fire["vib"], "queue": fired["queue"]}
                check_delta("S6", before)
                print("S6: импульсов во время %d, после отмены %d, после срабатывания %d"
                      % (during["vib"], later["vib"], after_fire["vib"]))

                # ===== S7: смешанный ввод =====
                before = counts()
                s7 = {}
                # A. keydown на «Приехал» → pointerdown (мышь) на «Погрузка».
                reset()
                sel_quick = '.truck-card[data-truck-id="t2"] .btn-quick'
                n = tab_to(sel_arrive)
                check("S7", n > 0, "S7A: Tab не дошёл до «Приехал»")
                page.keyboard.down("Enter")
                page.wait_for_timeout(120)
                check("S7", len(probe()["holding"]) == 1, "S7A: клавиатурное удержание не началось")
                box = page.evaluate("""(sel) => {
                  const b = document.querySelector(sel); if (!b) return null;
                  const r = b.getBoundingClientRect();
                  return {x:r.left + r.width/2, y:r.top + r.height/2};
                }""", sel_quick)
                if box:
                    page.mouse.move(box["x"], box["y"])
                    page.mouse.down()
                    page.wait_for_timeout(80)
                    mid = probe()
                    on_arrive = [h for h in mid["holding"] if "btn-arrive" in h["cls"]]
                    check("S7", not on_arrive,
                          "S7A: после pointerdown на другой кнопке .holding остался на первой: %r"
                          % (mid["holding"],))
                    page.wait_for_timeout(HOLD_MS + 120)
                    p2 = probe()
                    check("S7", len(p2["queue"]) == 1 and p2["queue"][0]["type"] == "load",
                          "S7A: смешанный ввод дал не одну «Погрузку»: %r" % (p2["queue"],))
                    page.mouse.up()
                    page.wait_for_timeout(100)
                    page.keyboard.up("Enter")
                    page.wait_for_timeout(150)
                    p3 = probe()
                    check("S7", len(p3["queue"]) == 1 and not p3["holding"],
                          "S7A: после отпускания остался дубль/.holding: %r / %r"
                          % (p3["queue"], p3["holding"]))
                    s7["A"] = {"queue": p3["queue"], "holdingMid": mid["holding"]}
                else:
                    check("S7", False, "S7A: кнопка «Погрузка» не найдена")
                # B. pointerdown на «Погрузка» (без переноса фокуса) → keydown Enter на «Приехал».
                reset()
                n = tab_to(sel_arrive)
                check("S7", n > 0, "S7B: Tab не дошёл до «Приехал»")
                started = page.evaluate("""(sel) => {
                  const b = document.querySelector(sel); if (!b) return false;
                  const r = b.getBoundingClientRect();
                  b.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true, cancelable:true,
                    pointerId:7, pointerType:'mouse', isPrimary:true,
                    clientX:r.left + r.width/2, clientY:r.top + r.height/2}));
                  return true;
                }""", sel_quick)
                check("S7", started, "S7B: кнопка «Погрузка» не найдена")
                page.wait_for_timeout(100)
                mid = probe()
                on_quick = [h for h in mid["holding"] if "btn-quick" in h["cls"]]
                check("S7", len(on_quick) == 1,
                      "S7B: pointerdown на «Погрузка» не начал удержание: %r" % (mid["holding"],))
                page.keyboard.down("Enter")
                page.wait_for_timeout(80)
                mid2 = probe()
                on_arrive = [h for h in mid2["holding"] if "btn-arrive" in h["cls"]]
                check("S7", not on_arrive,
                      "S7B: вторая клавиша завела второе удержание: %r" % (mid2["holding"],))
                page.wait_for_timeout(HOLD_MS + 100)
                p2 = probe()
                check("S7", len(p2["queue"]) == 1 and p2["queue"][0]["type"] == "load",
                      "S7B: обратный смешанный ввод дал не одну «Погрузку»: %r" % (p2["queue"],))
                page.evaluate("""(sel) => {
                  const b = document.querySelector(sel);
                  if (b) b.dispatchEvent(new PointerEvent('pointerup', {bubbles:true,
                    pointerId:7, pointerType:'mouse', isPrimary:true}));
                }""", sel_quick)
                page.keyboard.up("Enter")
                page.wait_for_timeout(150)
                p3 = probe()
                check("S7", len(p3["queue"]) == 1 and not p3["holding"],
                      "S7B: после отпускания дубль/.holding: %r / %r"
                      % (p3["queue"], p3["holding"]))
                s7["B"] = {"queue": p3["queue"]}
                # C. Вторая самостоятельная клавиша при удержании не даёт дубля.
                reset()
                tab_to(sel_arrive)
                page.keyboard.down("Enter")
                page.wait_for_timeout(100)
                page.keyboard.down("Space")
                page.wait_for_timeout(HOLD_MS + 160)
                page.keyboard.up("Space")
                page.keyboard.up("Enter")
                page.wait_for_timeout(150)
                p4 = probe()
                check("S7", len(p4["queue"]) <= 1 and not p4["holding"],
                      "S7C: две клавиши дали дубль или оставили .holding: %r / %r"
                      % (p4["queue"], p4["holding"]))
                s7["C"] = {"queue": p4["queue"]}
                results["S7"] = s7
                check_delta("S7", before)
                print("S7: %s" % {k: [q["type"] for q in v["queue"]] for k, v in s7.items()})

                # ===== S8: disabled, отказ по праву, hs<=0 =====
                before = counts()
                s8 = {}
                reset()
                # У выключенных кнопок нет клавиатурных обработчиков; событие keydown
                # на них ничего не делает.
                attrs = page.evaluate("""() => {
                  const q = (id, cls) => {
                    const b = document.querySelector('.truck-card[data-truck-id="' + id + '"] ' + cls);
                    return b ? {disabled:!!b.disabled, kd:b.getAttribute('onkeydown') || '',
                                ku:b.getAttribute('onkeyup') || '', bl:b.getAttribute('onblur') || ''} : null;
                  };
                  return {t1Quick:q('t1','.btn-quick'), t3Ttn:q('t3','.btn-ttn'),
                          t3No:q('t3','.btn-no-return'), t4Arrive:q('t4','.btn-arrive')};
                }""")
                for label, a in attrs.items():
                    check("S8", a and a["disabled"] and not a["kd"] and not a["ku"] and not a["bl"],
                          "%s: выключенная кнопка получила клавиатурные обработчики: %r"
                          % (label, a))
                page.evaluate("""() => {
                  for (const sel of ['.truck-card[data-truck-id="t1"] .btn-quick',
                                     '.truck-card[data-truck-id="t3"] .btn-ttn',
                                     '.truck-card[data-truck-id="t3"] .btn-no-return',
                                     '.truck-card[data-truck-id="t4"] .btn-arrive']) {
                    const b = document.querySelector(sel);
                    if (!b) continue;
                    b.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', code:'Enter',
                      bubbles:true, cancelable:true}));
                    b.dispatchEvent(new KeyboardEvent('keyup', {key:'Enter', code:'Enter',
                      bubbles:true, cancelable:true}));
                  }
                }""")
                page.wait_for_timeout(HOLD_MS + 160)
                p = probe()
                check("S8", len(p["queue"]) == 0 and not p["holding"],
                      "S8: выключенные кнопки выполнили действие: %r / %r"
                      % (p["queue"], p["holding"]))
                # Право снято: кнопка выключена, обработчиков нет.
                page.evaluate("""() => { window.__allowed.delete('action_load'); window.renderLine(); }""")
                page.wait_for_timeout(100)
                settle()
                page.evaluate("""() => {
                  const b = document.querySelector('.truck-card[data-truck-id="t2"] .btn-quick');
                  if (b) {
                    b.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', code:'Enter',
                      bubbles:true, cancelable:true}));
                    b.dispatchEvent(new KeyboardEvent('keyup', {key:'Enter', code:'Enter',
                      bubbles:true, cancelable:true}));
                  }
                }""")
                page.wait_for_timeout(HOLD_MS + 160)
                p = probe()
                check("S8", len(p["queue"]) == 0, "S8: кнопка без права выполнила команду: %r"
                      % (p["queue"],))
                page.evaluate("""() => { window.__allowed.add('action_load'); window.renderLine(); }""")
                page.wait_for_timeout(100)
                settle()
                # Ожидаемый отказ: прямой вызов удержания без права даёт ровно один
                # console.error («Нет прав»), без pageerror/сети/команды.
                page.evaluate("() => { window.__allowed.delete('action_arrive'); }")
                before_refusal = counts()
                refusal = page.evaluate("""() => {
                  const b = document.querySelector('.truck-card[data-truck-id="t2"] .btn-arrive');
                  const ev = {type:'keydown', key:'Enter', currentTarget:b, preventDefault(){}};
                  if (typeof window.startArriveHold !== 'function') return 'no-fn';
                  window.startArriveHold(ev, 't2');
                  return 'ok';
                }""")
                check("S8", refusal == "ok", "S8: startArriveHold недоступна: %r" % (refusal,))
                page.wait_for_timeout(120)
                check_delta("S8refusal", before_refusal, allow_console=1, console_substr="Нет прав")
                p = probe()
                check("S8", len(p["queue"]) == 0 and not p["holding"] and len(p["exec"]) == 0,
                      "S8: отказ по праву выполнил действие: %r" % (p,))
                page.evaluate("""() => { window.__allowed.add('action_arrive'); window.renderLine(); }""")
                page.wait_for_timeout(100)
                settle()

                # hs<=0: штатное действие без удержания, один раз; repeat не дублирует.
                reset()
                page.evaluate("() => { settings.holdArrive = 0; }")
                n = tab_to(sel_arrive)
                check("S8", n > 0, "S8 hs<=0: Tab не дошёл до «Приехал»")
                page.keyboard.down("Enter")
                page.wait_for_timeout(100)
                p = probe()
                check("S8", len(p["queue"]) == 1 and p["queue"][0]["type"] == "arrive"
                      and len(p["exec"]) == 1 and not p["holding"],
                      "S8 hs=0: действие не выполнено один раз без таймера/.holding: %r / %r / %r"
                      % (p["queue"], p["exec"], p["holding"]))
                cdp_repeat(cdp, "Enter")
                page.wait_for_timeout(70)
                cdp_repeat(cdp, "Enter")
                page.wait_for_timeout(150)
                p2 = probe()
                check("S8", len(p2["queue"]) == 1,
                      "S8 hs=0: автоповтор дал дубль: %r" % (p2["queue"],))
                page.keyboard.up("Enter")
                page.wait_for_timeout(450)
                p3 = probe()
                check("S8", len(p3["queue"]) == 1,
                      "S8 hs=0: после keyup/паузы появился дубль: %r" % (p3["queue"],))
                s8["hs0"] = {"queue": p3["queue"], "repeats": len([k for k in p3["keys"]
                                                                  if k["type"] == "keydown" and k["repeat"]])}
                check("S8", s8["hs0"]["repeats"] >= 2,
                      "S8 hs=0: repeat=true не доставлен — проверка недостоверна")

                reset()
                page.evaluate("() => { settings.holdLoad = -1; }")
                n = tab_to(sel_quick)
                check("S8", n > 0, "S8 hs<0: Tab не дошёл до «Погрузка»")
                page.keyboard.down("Space")
                page.wait_for_timeout(100)
                p = probe()
                check("S8", len(p["queue"]) == 1 and p["queue"][0]["type"] == "load"
                      and len(p["exec"]) == 1 and not p["holding"],
                      "S8 hs=-1: действие не выполнено один раз без таймера/.holding: %r"
                      % (p,))
                cdp_repeat(cdp, "Space")
                page.wait_for_timeout(80)
                cdp_repeat(cdp, "Space")
                page.wait_for_timeout(120)
                p2 = probe()
                check("S8", len(p2["queue"]) == 1,
                      "S8 hs=-1: автоповтор дал дубль: %r" % (p2["queue"],))
                page.keyboard.up("Space")
                page.wait_for_timeout(150)
                s8["hsNeg"] = {"queue": probe()["queue"]}

                # Короткое нажатие без записи — только для положительного порога.
                reset()
                n = tab_to(sel_arrive)
                page.keyboard.down("Enter")
                page.wait_for_timeout(SHORT_MS)
                page.keyboard.up("Enter")
                page.wait_for_timeout(AFTER_MS)
                p = probe()
                check("S8", len(p["queue"]) == 0,
                      "S8: при положительном пороге короткое нажатие записало команду: %r"
                      % (p["queue"],))
                s8["positiveShort"] = {"queue": p["queue"]}
                results["S8"] = s8
                check_delta("S8", before, allow_console=1, console_substr="Нет прав")
                print("S8: hs0=%r hsNeg=%r" % (s8.get("hs0"), s8.get("hsNeg")))

                # ===== S9: защита открывающегося подтверждения от той же клавиши =====
                before = counts()
                reset()
                page.evaluate("""() => {
                  window.__kbConfirm = {state:'none', result:null, openedAt:0, clicks:0};
                  window.__pcmClickCount = 0;
                  document.addEventListener('click', e => {
                    if (e.target && e.target.closest && e.target.closest('.pcm-btn-confirm')) {
                      window.__pcmClickCount++;
                    }
                  }, true);
                  window.__kbOnQueue = function() {
                    window.__kbConfirm.openedAt = performance.now();
                    const p = window.showConfirmModal('Подтвердить действие?',
                      'Проверка защиты от удерживаемой клавиши', {confirmLabel:'Подтвердить', cancelLabel:'Отмена'});
                    window.__kbConfirm.state = 'open';
                    p.then(v => { window.__kbConfirm.state = 'done'; window.__kbConfirm.result = v; });
                  };
                }""")
                n = tab_to(sel_arrive)
                check("S9", n > 0, "S9: Tab не дошёл до «Приехал»")
                page.keyboard.down("Enter")
                page.wait_for_timeout(HOLD_MS + 120)
                opened = page.evaluate("""() => {
                  const o = document.querySelector('.pcm-overlay');
                  const card = document.querySelector('.pcm-card');
                  return {overlay:!!o, ready:!!(o && o.classList.contains('pcm-ready')),
                    confirm:!!document.querySelector('.pcm-btn-confirm'),
                    focus:document.activeElement ? String(document.activeElement.className || '') : '',
                    confirmState: window.__kbConfirm.state,
                    result: window.__kbConfirm.result,
                    queue: window.__kb.queue.length};
                }""")
                check("S9", opened["overlay"] and opened["confirm"],
                      "S9: подтверждение не открылось после действия: %r" % (opened,))
                check("S9", opened["queue"] == 1,
                      "S9: действие не встало в очередь ровно один раз: %r" % (opened,))
                # Ждём готовности окна (карточка въехала ~0.38 с) и шлём
                # автоповтор удерживаемой клавиши — он не должен подтвердить.
                page.wait_for_timeout(550)
                for _ in range(3):
                    cdp_repeat(cdp, "Enter")
                    page.wait_for_timeout(90)
                held = page.evaluate("""() => ({
                  overlay:!!document.querySelector('.pcm-overlay'),
                  state:window.__kbConfirm.state, result:window.__kbConfirm.result,
                  clicks:window.__pcmClickCount, queue:window.__kb.queue.length})""")
                check("S9", held["overlay"] and held["state"] == "open" and held["result"] is None,
                      "S9: автоповтор удерживаемой клавиши подтвердил окно: %r" % (held,))
                check("S9", held["clicks"] == 0,
                      "S9: кнопка «Подтвердить» нажата автоповтором: %r" % (held,))
                check("S9", held["queue"] == 1,
                      "S9: автоповтор после срабатывания дал дубль действия: %r" % (held,))
                # Отпускание той же клавиши тоже не подтверждает окно.
                page.keyboard.up("Enter")
                page.wait_for_timeout(200)
                released = page.evaluate("""() => ({
                  overlay:!!document.querySelector('.pcm-overlay'),
                  state:window.__kbConfirm.state, result:window.__kbConfirm.result,
                  clicks:window.__pcmClickCount})""")
                check("S9", released["overlay"] and released["state"] == "open"
                      and released["result"] is None and released["clicks"] == 0,
                      "S9: keyup удерживаемой клавиши подтвердил окно: %r" % (released,))
                # Свежий Enter после отпускания (окно готово, фокус на кнопке) работает.
                page.keyboard.press("Enter")
                page.wait_for_timeout(500)
                done = page.evaluate("""() => ({
                  overlay:!!document.querySelector('.pcm-overlay'),
                  state:window.__kbConfirm.state, result:window.__kbConfirm.result,
                  clicks:window.__pcmClickCount})""")
                check("S9", done["state"] == "done" and done["result"] is True and done["clicks"] == 1
                      and not done["overlay"],
                      "S9: свежий Enter не подтвердил окно: %r" % (done,))
                # Escape отменяет открытое подтверждение штатно.
                reset()
                page.evaluate("""() => {
                  window.__kbConfirm = {state:'none', result:null, openedAt:0};
                  window.__kbOnQueue = function() {
                    const p = window.showConfirmModal('Отмена?', 'Проверка Escape',
                      {confirmLabel:'Подтвердить', cancelLabel:'Отмена'});
                    window.__kbConfirm.state = 'open';
                    p.then(v => { window.__kbConfirm.state = 'done'; window.__kbConfirm.result = v; });
                  };
                }""")
                n = tab_to(sel_arrive)
                page.keyboard.down("Enter")
                page.wait_for_timeout(HOLD_MS + 700)
                page.keyboard.up("Enter")
                page.wait_for_timeout(120)
                page.keyboard.press("Escape")
                page.wait_for_timeout(500)
                esc = page.evaluate("""() => ({
                  overlay:!!document.querySelector('.pcm-overlay'),
                  state:window.__kbConfirm.state, result:window.__kbConfirm.result,
                  queue:window.__kb.queue.length})""")
                check("S9", esc["state"] == "done" and esc["result"] is False
                      and not esc["overlay"] and esc["queue"] == 1,
                      "S9: Escape не отменил подтверждение: %r" % (esc,))
                results["S9"] = {"held": held, "released": released, "done": done, "escape": esc}
                check_delta("S9", before)
                print("S9: удержание не подтвердило окно, свежий Enter — %r, Escape — %r"
                      % (done.get("result"), esc.get("result")))

                # ===== S10: чужое изменение во время удержания =====
                before = counts()
                s10 = {}

                def wait_card_text(truck_id, needle, timeout_ms=1800):
                    page.evaluate("""([id, text, ms]) => new Promise(resolve => {
                      const card = () => document.querySelector('.truck-card[data-truck-id="' + id + '"]');
                      const t0 = Date.now();
                      const tick = () => {
                        const c = card();
                        if (c && c.textContent.includes(text)) return resolve(true);
                        if (Date.now() - t0 >= ms) return resolve(false);
                        setTimeout(tick, 40);
                      };
                      tick();
                    })""", [truck_id, needle, timeout_ms])

                def card_text(truck_id):
                    return page.evaluate("""(id) => {
                      const c = document.querySelector('.truck-card[data-truck-id="' + id + '"]');
                      return c ? c.textContent : '';
                    }""", truck_id)

                # A. Отмена удержания (Escape): отложенная чужая перерисовка
                # доходит сама, без нового жеста и без вызова flush из теста.
                reset()
                n = tab_to(sel_arrive)
                check("S10", n > 0, "S10A: Tab не дошёл до «Приехал»")
                page.keyboard.down("Enter")
                page.wait_for_timeout(120)
                page.evaluate("""() => {
                  state.trucks[0].brand = 'Мерседес 1 ЧУЖОЙ';
                  window.scheduleRenderLine();
                }""")
                page.wait_for_timeout(280)
                during_text = card_text("t1")
                check("S10", "Мерседес 1 ЧУЖОЙ" not in during_text,
                      "S10A: карточка пересобралась прямо во время удержания: %r"
                      % (during_text[:120],))
                page.keyboard.press("Escape")
                page.wait_for_timeout(80)
                # Никаких новых жестов и никакого __lineFlushDeferred из теста:
                # ждём только автоматического обновления карточек.
                page.wait_for_function("""() => {
                  const c = document.querySelector('.truck-card[data-truck-id="t1"]');
                  return !!(c && c.textContent.includes('Мерседес 1 ЧУЖОЙ'));
                }""", timeout=2500)
                after_cancel = card_text("t1")
                active_after_cancel = page.evaluate("() => window.__lineHoldActive()")
                check("S10", "Мерседес 1 ЧУЖОЙ" in after_cancel,
                      "S10A: после отмены клавиатурного удержания чужая перерисовка не пришла: %r"
                      % (after_cancel[:120],))
                check("S10", active_after_cancel is False,
                      "S10A: после отмены __lineHoldActive() остался true")
                page.keyboard.up("Enter")
                page.wait_for_timeout(120)
                s10["cancel"] = {"shown": "Мерседес 1 ЧУЖОЙ" in after_cancel,
                                 "active": active_after_cancel}

                # B. Полное удержание: после срабатывания отложенная перерисовка
                # тоже доходит сама, пока клавиша ещё зажата.
                reset()
                n = tab_to(sel_arrive)
                check("S10", n > 0, "S10B: Tab не дошёл до «Приехал»")
                page.keyboard.down("Enter")
                page.wait_for_timeout(120)
                page.evaluate("""() => {
                  state.trucks[0].brand = 'Мерседес 1 ПОЛНЫЙ';
                  window.scheduleRenderLine();
                }""")
                page.wait_for_timeout(280)
                during_text = card_text("t1")
                check("S10", "Мерседес 1 ПОЛНЫЙ" not in during_text,
                      "S10B: карточка пересобралась прямо во время удержания: %r"
                      % (during_text[:120],))
                page.wait_for_function("""() => {
                  const c = document.querySelector('.truck-card[data-truck-id="t1"]');
                  return !!(c && c.textContent.includes('Мерседес 1 ПОЛНЫЙ'));
                }""", timeout=2500)
                after_fire = card_text("t1")
                p = probe()
                check("S10", "Мерседес 1 ПОЛНЫЙ" in after_fire,
                      "S10B: после полного удержания чужая перерисовка не пришла: %r"
                      % (after_fire[:120],))
                check("S10", len(p["queue"]) == 1 and p["queue"][0]["type"] == "arrive",
                      "S10B: полное удержание не дало ровно одно действие: %r" % (p["queue"],))
                page.keyboard.up("Enter")
                page.wait_for_timeout(150)
                s10["full"] = {"shown": "Мерседес 1 ПОЛНЫЙ" in after_fire, "queue": p["queue"]}

                # C. Защита 400 мс для касания не сокращена: после pointerup
                # удержание ещё активно, чужая перерисовка ждёт грейс и потом
                # доходит сама.
                reset()
                page.evaluate("""() => {
                  const list = document.getElementById('trucksLineList');
                  const r = list.getBoundingClientRect();
                  const opts = {bubbles:true, cancelable:true, pointerId:11, pointerType:'touch',
                    isPrimary:true, clientX:r.left + 20, clientY:r.top + 20};
                  list.dispatchEvent(new PointerEvent('pointerdown', opts));
                  list.dispatchEvent(new PointerEvent('pointerup', opts));
                }""")
                page.wait_for_timeout(150)
                grace_mid = page.evaluate("() => window.__lineHoldActive()")
                page.evaluate("""() => {
                  state.trucks[0].brand = 'Мерседес 1 ГРЕЙС';
                  window.scheduleRenderLine();
                }""")
                page.wait_for_timeout(120)
                grace_text = card_text("t1")
                check("S10", grace_mid is True,
                      "S10C: через 150 мс после pointerup защита касания уже снята")
                check("S10", "Мерседес 1 ГРЕЙС" not in grace_text,
                      "S10C: перерисовка прошла внутри 400-мс грейса: %r" % (grace_text[:120],))
                page.wait_for_function("""() => {
                  const c = document.querySelector('.truck-card[data-truck-id="t1"]');
                  return !!(c && c.textContent.includes('Мерседес 1 ГРЕЙС'));
                }""", timeout=2500)
                grace_after = card_text("t1")
                grace_active = page.evaluate("() => window.__lineHoldActive()")
                check("S10", "Мерседес 1 ГРЕЙС" in grace_after and grace_active is False,
                      "S10C: после грейса касания перерисовка не пришла: %r / active=%r"
                      % (grace_after[:120], grace_active))
                s10["grace"] = {"midActive": grace_mid, "shown": "Мерседес 1 ГРЕЙС" in grace_after,
                                "afterActive": grace_active}
                results["S10"] = s10
                check_delta("S10", before)
                print("S10: отмена=%r полное=%r грейс=%r"
                      % (s10["cancel"], s10["full"], s10["grace"]))

                # ===== S11: смена контекста (смена полосы) =====
                before = counts()
                s11 = {}

                def set_strip_shift(shift_id):
                    page.evaluate("""(id) => {
                      if (id === null) {
                        if (window.__origNasV2Shifts) window.nasV2Shifts = window.__origNasV2Shifts;
                        else window.nasV2Shifts = function(){ return null; };
                      } else {
                        window.nasV2Shifts = () => ({store: {activeShiftId: () => id}});
                      }
                    }""", shift_id)

                # A. Удержание начато в смене A; до срабатывания выбранная смена
                # полосы стала B (state.shift ещё A, машина с тем же id).
                reset()
                set_strip_shift("A")
                ctx0 = page.evaluate("() => ({active: window.__wtActiveShiftId(), state: state.shift.id})")
                check("S11", ctx0["active"] == "A" and ctx0["state"] == "A",
                      "S11A: исходный контекст не A/A: %r" % (ctx0,))
                n = tab_to(sel_arrive)
                check("S11", n > 0, "S11A: Tab не дошёл до «Приехал»")
                page.keyboard.down("Enter")
                page.wait_for_timeout(120)
                check("S11", len(probe()["holding"]) == 1, "S11A: удержание не началось")
                set_strip_shift("B")
                ctx1 = page.evaluate("() => ({active: window.__wtActiveShiftId(), state: state.shift.id})")
                check("S11", ctx1["active"] == "B" and ctx1["state"] == "A",
                      "S11A: контекст не B/A: %r" % (ctx1,))
                page.wait_for_timeout(HOLD_MS + 180)
                before_up = probe()
                check("S11", len(before_up["queue"]) == 0 and len(before_up["exec"]) == 0,
                      "S11A: удержание выполнило действие в уже другой смене B (до keyup): %r / %r"
                      % (before_up["queue"], before_up["exec"]))
                check("S11", not before_up["holding"],
                      "S11A: после отмены из-за смены остался .holding: %r" % (before_up["holding"],))
                page.keyboard.up("Enter")
                page.wait_for_timeout(160)
                after_up = probe()
                check("S11", len(after_up["queue"]) == 0 and len(after_up["exec"]) == 0,
                      "S11A: после keyup появилась команда в чужой смене: %r" % (after_up["queue"],))
                s11["changedMidHold"] = {"beforeKeyup": before_up["queue"],
                                         "afterKeyup": after_up["queue"]}

                # B. Выбранная смена полосы уже B, state.shift ещё A, машина
                # t2 с тем же id (снимок t2 принадлежит A). Удержание и
                # отпускание не должны поставить команду.
                reset()
                set_strip_shift("B")
                ctx2 = page.evaluate("""() => ({active: window.__wtActiveShiftId(),
                  state: state.shift.id, statusShift: state.truckStatus.t2.shiftId,
                  intent: window.captureLineIntent ? window.captureLineIntent('t2') : null})""")
                check("S11", ctx2["active"] == "B" and ctx2["state"] == "A",
                      "S11B: контекст не B/A: %r" % (ctx2,))
                n = tab_to(sel_arrive)
                check("S11", n > 0, "S11B: Tab не дошёл до «Приехал»")
                page.keyboard.down("Enter")
                page.wait_for_timeout(100)
                mid = probe()
                check("S11", not mid["holding"],
                      "S11B: удержание началось в чужом контексте смены: %r" % (mid["holding"],))
                page.wait_for_timeout(HOLD_MS + 180)
                before_up = probe()
                check("S11", len(before_up["queue"]) == 0 and len(before_up["exec"]) == 0,
                      "S11B: команда поставлена в смену B при снимке A (до keyup): %r / %r"
                      % (before_up["queue"], before_up["exec"]))
                page.keyboard.up("Enter")
                page.wait_for_timeout(160)
                after_up = probe()
                check("S11", len(after_up["queue"]) == 0 and len(after_up["exec"]) == 0,
                      "S11B: после keyup команда появилась: %r" % (after_up["queue"],))
                s11["stripAhead"] = {"beforeKeyup": before_up["queue"], "afterKeyup": after_up["queue"]}

                # C. После возврата контекста A удержание снова работает штатно.
                reset()
                n = tab_to(sel_arrive)
                check("S11", n > 0, "S11C: Tab не дошёл до «Приехал»")
                page.keyboard.down("Enter")
                page.wait_for_timeout(HOLD_MS + 160)
                page.keyboard.up("Enter")
                page.wait_for_timeout(150)
                p = probe()
                check("S11", len(p["queue"]) == 1 and p["queue"][0]["type"] == "arrive",
                      "S11C: в своей смене A удержание не сработало: %r" % (p["queue"],))
                s11["backToA"] = p["queue"]
                results["S11"] = s11
                check_delta("S11", before)
                print("S11: %r" % s11)

                # ===== S12: обычный ввод текста и прокрутка вне кнопок =====
                before = counts()
                reset()
                page.evaluate("""() => {
                  const input = document.createElement('input');
                  input.type = 'text'; input.id = '__kbTextInput';
                  input.style.cssText = 'position:relative;display:block;width:240px;margin:8px;font-size:16px;';
                  const host = document.getElementById('trucksLineList') || document.body;
                  host.parentNode.insertBefore(input, host);
                  window.__kbTextInput = input;
                }""")
                page.evaluate("() => window.__kbTextInput.focus()")
                page.keyboard.type("Погрузка 12 т")
                typed = page.evaluate("() => window.__kbTextInput.value")
                check("S12", typed == "Погрузка 12 т",
                      "S12: в поле ввода набрался не тот текст: %r" % (typed,))
                p = probe()
                check("S12", len(p["queue"]) == 0 and not p["holding"],
                      "S12: набор текста вне кнопок вызвал действие/удержание: %r" % (p,))
                # Enter и пробел в поле не запускают действия линии.
                page.keyboard.press("Enter")
                page.keyboard.press("Space")
                page.wait_for_timeout(200)
                typed2 = page.evaluate("() => window.__kbTextInput.value")
                check("S12", typed2 == "Погрузка 12 т ",
                      "S12: пробел в поле ввода не сработал: %r" % (typed2,))
                page.evaluate("() => window.__kbTextInput.remove()")
                # Прокрутка колесом вне кнопки: страница листается, действий нет.
                page.evaluate("""() => {
                  const filler = document.createElement('div');
                  filler.id = '__kbFiller'; filler.style.height = '1200px';
                  document.body.appendChild(filler);
                  window.scrollTo(0, 0);
                }""")
                page.wait_for_timeout(60)
                page.mouse.move(380, 500)
                page.mouse.wheel(0, 420)
                page.wait_for_timeout(250)
                scroll_y = page.evaluate("() => window.scrollY")
                check("S12", scroll_y > 50, "S12: страница не прокрутилась колесом: scrollY=%r" % (scroll_y,))
                p = probe()
                check("S12", len(p["queue"]) == 0 and not p["holding"],
                      "S12: прокрутка вызвала действие/удержание: %r" % (p,))
                page.evaluate("() => { const f = document.getElementById('__kbFiller'); if (f) f.remove(); window.scrollTo(0, 0); }")
                results["S12"] = {"typed": typed, "typed2": typed2, "scrollY": scroll_y}
                check_delta("S12", before)
                print("S12: текст %r, прокрутка %r" % (typed2, scroll_y))

                # ===== S13 (I1): клавиатура после завершённого жеста прокрутки =====
                # Настоящий доверенный жест прокрутки через CDP Input.dispatchTouchEvent:
                # touchStart в неинтерактивной области → touchMove >10 px → touchEnd/
                # touchCancel. После завершения жеста НЕ делаем reset(), НЕ зовём
                # touchstart и НЕ подменяем isScrolling вручную — только Tab и клавиши.
                before = counts()
                s13 = {}
                s13_sel = '.truck-card[data-truck-id="t2"] .btn-arrive'

                def s13_wire():
                    page.evaluate("""() => {
                      if (!window.__s13Wired) {
                        window.__s13Wired = true;
                        window.__s13Touch = [];
                        for (const type of ['touchstart','touchmove','touchend','touchcancel']) {
                          document.addEventListener(type, e => {
                            const t = e.touches && e.touches[0];
                            window.__s13Touch.push({type, isTrusted:!!e.isTrusted,
                              touches:e.touches ? e.touches.length : 0,
                              changed:e.changedTouches ? e.changedTouches.length : 0,
                              y: t ? t.clientY : null});
                          }, true);
                        }
                      }
                      window.__s13Touch.length = 0;
                    }""")

                def s13_gesture(end_kind="touchEnd"):
                    """Настоящий жест прокрутки касанием: сдвиг пальца на 80 px."""
                    s13_wire()
                    page.evaluate("() => window.scrollTo(0, 0)")
                    page.wait_for_timeout(60)
                    y0 = page.evaluate("() => window.scrollY")
                    cdp.send("Input.dispatchTouchEvent", {
                        "type": "touchStart", "touchPoints": [
                            {"x": 200, "y": 110, "id": 1, "radiusX": 2, "radiusY": 2, "force": 1}]})
                    page.wait_for_timeout(50)
                    for ty in (90, 60, 30):
                        cdp.send("Input.dispatchTouchEvent", {
                            "type": "touchMove", "touchPoints": [
                                {"x": 200, "y": ty, "id": 1, "radiusX": 2, "radiusY": 2, "force": 1}]})
                        page.wait_for_timeout(50)
                    if end_kind == "touchCancel":
                        cdp.send("Input.dispatchTouchEvent", {"type": "touchCancel", "touchPoints": []})
                    else:
                        cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
                    page.wait_for_timeout(350)
                    ev = page.evaluate("() => window.__s13Touch.slice()")
                    y1 = page.evaluate("() => window.scrollY")
                    cnt = {t: sum(1 for e in ev if e["type"] == t)
                           for t in ("touchstart", "touchmove", "touchend", "touchcancel")}
                    info = {"events": ev, "counts": cnt,
                            "allTrusted": bool(ev) and all(e["isTrusted"] for e in ev),
                            "scrollY0": y0, "scrollY1": y1,
                            "scrollDelta": y1 - y0,
                            "isScrolling": page.evaluate("() => isScrolling")}
                    check("S13", cnt["touchstart"] >= 1 and cnt["touchmove"] >= 1
                          and cnt["touchend" if end_kind == "touchEnd" else "touchcancel"] >= 1
                          and info["allTrusted"],
                          "жест не дал доверенных touch-событий (%s): %r"
                          % (end_kind, cnt))
                    check("S13", info["scrollDelta"] > 10,
                          "жест не прокрутил страницу больше 10 px: scrollY %r→%r"
                          % (y0, y1))
                    return info

                def s13_tab_to(selector, max_tabs=120):
                    """Tab до кнопки без blur(), scrollTo() и reset()."""
                    seen = []
                    for i in range(max_tabs):
                        page.keyboard.press("Tab")
                        page.wait_for_timeout(25)
                        info = page.evaluate(INFO)
                        seen.append({"card": info.get("card"), "cls": info.get("cls"),
                                     "id": info.get("id"), "tag": info.get("tag")})
                        ok = page.evaluate("""(sel) => {
                          const a = document.activeElement;
                          return !!(a && a.matches && a.matches(sel));
                        }""", selector)
                        if ok:
                            return i + 1, seen
                    return 0, seen

                def s13_state():
                    p = probe()
                    return {
                        "queue": p["queue"], "exec": p["exec"], "vib": p["vib"],
                        "clicks": p["clicks"], "keys": p["keys"], "holding": p["holding"],
                        "focus": page.evaluate(INFO),
                        "isScrolling": page.evaluate("() => isScrolling"),
                        "lineHoldActive": page.evaluate("() => window.__lineHoldActive()"),
                        "scrollY": page.evaluate("() => window.scrollY"),
                    }

                def s13_focus_ready(label):
                    n, stops = s13_tab_to(s13_sel)
                    info = page.evaluate(INFO)
                    cls_tokens = (info.get("cls") or "").split()
                    check("S13", n > 0 and info.get("card") == "t2" and "btn-arrive" in cls_tokens,
                          "%s: Tab не дошёл до t2 .btn-arrive: n=%r focus=%r stops=%r"
                          % (label, n, info, stops[-6:]))
                    if n > 0:
                        check("S13", info.get("focusVisible") and info.get("hit")
                              and info.get("outlineStyle") == "solid"
                              and float((info.get("outlineWidth") or "0").replace("px", "")) >= MIN_OUTLINE,
                              "%s: фокус на кнопке не виден: %r" % (label, info))
                    return n, info, stops

                def s13_key_hold(label, key_pw, key_cdp, action_type, hs_zero=False):
                    """Короткое (если порог > 0) и полное удержание клавишей после жеста."""
                    reset()
                    if hs_zero:
                        page.evaluate("() => { settings.holdArrive = 0; }")
                    g = s13_gesture("touchEnd")
                    n, info, stops = s13_focus_ready(label)
                    if n == 0:
                        return {"gesture": g, "focus": info}
                    p0 = s13_state()
                    if hs_zero:
                        page.keyboard.down(key_pw)
                        page.wait_for_timeout(80)
                        p1 = s13_state()
                        cdp_repeat(cdp, key_cdp)
                        page.wait_for_timeout(80)
                        cdp_repeat(cdp, key_cdp)
                        page.wait_for_timeout(80)
                        p2 = s13_state()
                        page.keyboard.up(key_pw)
                        page.wait_for_timeout(150)
                        p3 = s13_state()
                        check("S13", len(p1["queue"]) - len(p0["queue"]) == 1,
                              "%s: hs<=0 не выполнил действие сразу один раз: %r"
                              % (label, p1["queue"]))
                        if p1["queue"]:
                            q = p1["queue"][-1]
                            check("S13", q["type"] == action_type and q["id"] == "t2",
                                  "%s: hs<=0 не та команда: %r" % (label, q))
                        check("S13", not p1["holding"],
                              "%s: hs<=0 показал .holding: %r" % (label, p1["holding"]))
                        # Вибрация самого действия при hs<=0 допустима (один вызов),
                        # но серии удержания быть не должно: после действия она не растёт.
                        check("S13", p2["vib"] == p1["vib"] and p3["vib"] == p1["vib"],
                              "%s: hs<=0 завёл серию вибрации удержания: vib %r→%r→%r"
                              % (label, p1["vib"], p2["vib"], p3["vib"]))
                        check("S13", len(p2["queue"]) == 1 and len(p3["queue"]) == 1,
                              "%s: автоповтор/keyup при hs<=0 дали дубль: %r / %r"
                              % (label, p2["queue"], p3["queue"]))
                        check("S13", p3["clicks"] == 0,
                              "%s: hs<=0 настоящий клик не подавлен: %r" % (label, p3["clicks"]))
                        return {"gesture": g, "focus": info, "hsZero": True,
                                "queue": p3["queue"], "clicks": p3["clicks"],
                                "scrollY": p3["scrollY"]}
                    # Короткое нажатие 120 мс при положительном пороге — без записи.
                    page.keyboard.down(key_pw)
                    page.wait_for_timeout(SHORT_MS)
                    page.keyboard.up(key_pw)
                    page.wait_for_timeout(AFTER_MS)
                    p1 = s13_state()
                    check("S13", len(p1["queue"]) == len(p0["queue"]) and not p1["holding"],
                          "%s: короткое нажатие после жеста записало/удержало: queue=%r holding=%r"
                          % (label, p1["queue"], p1["holding"]))
                    # Полное удержание — ровно одна команда своего типа.
                    page.keyboard.down(key_pw)
                    page.wait_for_timeout(HOLD_MS + 160)
                    p2 = s13_state()
                    delta = len(p2["queue"]) - len(p1["queue"])
                    check("S13", delta == 1,
                          "%s: полное удержание после жеста дало %d команд вместо 1: %r"
                          % (label, delta, p2["queue"]))
                    if delta == 1:
                        q = p2["queue"][-1]
                        check("S13", q["type"] == action_type and q["id"] == "t2",
                              "%s: команда не та: %r (ждали %s/t2)" % (label, q, action_type))
                    check("S13", not p2["holding"] and p2["lineHoldActive"] is False,
                          "%s: после срабатывания остался .holding/заморозка: %r / %r"
                          % (label, p2["holding"], p2["lineHoldActive"]))
                    page.keyboard.up(key_pw)
                    page.wait_for_timeout(150)
                    p3 = s13_state()
                    check("S13", len(p3["queue"]) == len(p2["queue"]),
                          "%s: keyup добавил команду (%d → %d)"
                          % (label, len(p2["queue"]), len(p3["queue"])))
                    check("S13", p3["clicks"] == 0,
                          "%s: настоящий клик от клавиши не подавлен: %r" % (label, p3["clicks"]))
                    kd = [k for k in p3["keys"] if k["type"] == "keydown"
                          and k["card"] == "t2" and "btn-arrive" in (k["cls"] or "").split()
                          and k["key"] == ("Enter" if key_pw == "Enter" else " ")]
                    check("S13", kd and all(k["prevented"] for k in kd),
                          "%s: keydown не отменил штатный click: %r" % (label, kd[:2]))
                    return {"gesture": g, "focus": info, "tabs": n,
                            "queue": p3["queue"], "clicks": p3["clicks"],
                            "scrollY": p3["scrollY"]}

                # S13A/B/C: touchend + Enter / пробел (короткое и полное), hs<=0.
                s13["enter"] = s13_key_hold("S13 touchend+Enter", "Enter", "Enter", "arrive")
                s13["space"] = s13_key_hold("S13 touchend+Space", "Space", "Space", "arrive")
                s13["hs0enter"] = s13_key_hold("S13 touchend+hs0+Enter", "Enter", "Enter", "arrive", hs_zero=True)
                s13["hs0space"] = s13_key_hold("S13 touchend+hs0+Space", "Space", "Space", "arrive", hs_zero=True)
                # S13D: touchcancel тоже завершает жест — Enter и пробел работают.
                s13["cancel"] = {}
                for key_label, key_pw, key_cdp in (("Enter", "Enter", "Enter"), ("Space", "Space", "Space")):
                    reset()
                    g = s13_gesture("touchCancel")
                    n, info, stops = s13_focus_ready("S13 touchcancel+%s" % key_label)
                    if n == 0:
                        s13["cancel"][key_label] = {"gesture": g, "focus": info}
                        continue
                    p0 = s13_state()
                    page.keyboard.down(key_pw)
                    page.wait_for_timeout(SHORT_MS)
                    page.keyboard.up(key_pw)
                    page.wait_for_timeout(AFTER_MS)
                    p1 = s13_state()
                    check("S13", len(p1["queue"]) == len(p0["queue"]) and not p1["holding"],
                          "S13 touchcancel+%s: короткое нажатие записало: %r"
                          % (key_label, p1["queue"]))
                    page.keyboard.down(key_pw)
                    page.wait_for_timeout(HOLD_MS + 160)
                    p2 = s13_state()
                    check("S13", len(p2["queue"]) - len(p1["queue"]) == 1
                          and p2["queue"][-1]["type"] == "arrive",
                          "S13 touchcancel+%s: полное удержание не дало одну arrive: %r"
                          % (key_label, p2["queue"]))
                    page.keyboard.up(key_pw)
                    page.wait_for_timeout(150)
                    p3 = s13_state()
                    check("S13", len(p3["queue"]) == 1 and p3["clicks"] == 0,
                          "S13 touchcancel+%s: keyup/click дали дубль: %r / %r"
                          % (key_label, p3["queue"], p3["clicks"]))
                    s13["cancel"][key_label] = {"gesture": g, "focus": info, "tabs": n,
                                                "queue": p3["queue"]}
                reset()
                g = s13_gesture("touchCancel")
                page.evaluate("() => { settings.holdArrive = 0; }")
                n, info, stops = s13_focus_ready("S13 touchcancel+hs0")
                if n > 0:
                    p0 = s13_state()
                    page.keyboard.down("Enter")
                    page.wait_for_timeout(80)
                    p1 = s13_state()
                    cdp_repeat(cdp, "Enter")
                    page.wait_for_timeout(80)
                    page.keyboard.up("Enter")
                    page.wait_for_timeout(150)
                    p2 = s13_state()
                    check("S13", len(p1["queue"]) - len(p0["queue"]) == 1
                          and len(p2["queue"]) == 1 and not p1["holding"],
                          "S13 touchcancel+hs0: не ровно одно действие без .holding: %r / %r"
                          % (p1["queue"], p2["queue"]))
                    s13["cancelHs0"] = {"gesture": g, "queue": p2["queue"]}
                else:
                    s13["cancelHs0"] = {"gesture": g, "focus": info}

                # S13E: активная прокрутка (палец ещё на экране) по-прежнему блокирует
                # клавиатурное удержание; после touchend — снова работает.
                reset()
                s13_wire()
                page.evaluate("() => window.scrollTo(0, 0)")
                page.wait_for_timeout(60)
                y0 = page.evaluate("() => window.scrollY")
                cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [
                    {"x": 200, "y": 110, "id": 1, "radiusX": 2, "radiusY": 2, "force": 1}]})
                page.wait_for_timeout(50)
                for ty in (90, 60, 30):
                    cdp.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [
                        {"x": 200, "y": ty, "id": 1, "radiusX": 2, "radiusY": 2, "force": 1}]})
                    page.wait_for_timeout(50)
                page.wait_for_timeout(100)
                y_mid = page.evaluate("() => window.scrollY")
                check("S13", y_mid - y0 > 10,
                      "S13 активная прокрутка: страница не сдвинулась: %r→%r" % (y0, y_mid))
                n, info, stops = s13_focus_ready("S13 активная прокрутка")
                p_active0 = s13_state()
                page.keyboard.down("Enter")
                page.wait_for_timeout(HOLD_MS + 160)
                p_active1 = s13_state()
                check("S13", len(p_active1["queue"]) == 0 and not p_active1["holding"],
                      "S13 активная прокрутка: удержание записало команду/показало .holding: %r / %r"
                      % (p_active1["queue"], p_active1["holding"]))
                page.keyboard.up("Enter")
                page.wait_for_timeout(120)
                cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
                page.wait_for_timeout(350)
                p_after_end = s13_state()
                check("S13", p_after_end["queue"] == [] and p_after_end["holding"] == [],
                      "S13 активная прокрутка: после touchend появилась запись без клавиши: %r"
                      % (p_after_end,))
                # Без reset и нового touchstart: та же кнопка в фокусе, полное Enter работает.
                if page.evaluate("""() => !(document.activeElement && document.activeElement.matches
                      && document.activeElement.matches('.truck-card[data-truck-id="t2"] .btn-arrive'))"""):
                    s13_tab_to(s13_sel)
                page.keyboard.down("Enter")
                page.wait_for_timeout(HOLD_MS + 160)
                p_active2 = s13_state()
                page.keyboard.up("Enter")
                page.wait_for_timeout(150)
                check("S13", len(p_active2["queue"]) == 1 and p_active2["queue"][0]["type"] == "arrive",
                      "S13 активная прокрутка: после завершения жеста Enter не сработал: %r"
                      % (p_active2["queue"],))
                s13["activeScroll"] = {
                    "scrollDelta": y_mid - y0, "duringQueue": p_active1["queue"],
                    "duringHolding": p_active1["holding"], "afterEndQueue": p_active2["queue"],
                    "tabs": n}

                # S13F: активная прокрутка прерывает уже идущее клавиатурное удержание,
                # таймер и вибрация не зависают.
                reset()
                n, stops = s13_tab_to(s13_sel)
                check("S13", n > 0, "S13 прерывание удержания: Tab не дошёл до кнопки")
                page.keyboard.down("Enter")
                page.wait_for_timeout(140)
                p_hold = s13_state()
                check("S13", len(p_hold["holding"]) == 1 and p_hold["vib"] >= 1,
                      "S13 прерывание: удержание не началось/не вибрирует: %r vib=%r"
                      % (p_hold["holding"], p_hold["vib"]))
                s13_wire()
                cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [
                    {"x": 200, "y": 110, "id": 1, "radiusX": 2, "radiusY": 2, "force": 1}]})
                page.wait_for_timeout(40)
                for ty in (90, 60, 30):
                    cdp.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [
                        {"x": 200, "y": ty, "id": 1, "radiusX": 2, "radiusY": 2, "force": 1}]})
                    page.wait_for_timeout(40)
                page.wait_for_timeout(120)
                p_cut = s13_state()
                check("S13", not p_cut["holding"],
                      "S13 прерывание: активная прокрутка не сняла .holding: %r" % (p_cut["holding"],))
                vib_cut = p_cut["vib"]
                page.wait_for_timeout(520)
                p_wait = s13_state()
                check("S13", len(p_wait["queue"]) == 0 and len(p_wait["exec"]) == 0,
                      "S13 прерывание: после прокрутки таймер всё равно выполнил действие: %r / %r"
                      % (p_wait["queue"], p_wait["exec"]))
                check("S13", p_wait["vib"] == vib_cut,
                      "S13 прерывание: серия вибрации продолжилась после отмены: %r→%r"
                      % (vib_cut, p_wait["vib"]))
                page.keyboard.up("Enter")
                page.wait_for_timeout(100)
                cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
                page.wait_for_timeout(350)
                p_cut_end = s13_state()
                check("S13", p_cut_end["queue"] == [] and p_cut_end["vib"] == vib_cut,
                      "S13 прерывание: keyup/touchend дали запись или вибрацию: %r vib %r→%r"
                      % (p_cut_end["queue"], vib_cut, p_cut_end["vib"]))
                if page.evaluate("""() => !(document.activeElement && document.activeElement.matches
                      && document.activeElement.matches('.truck-card[data-truck-id="t2"] .btn-arrive'))"""):
                    s13_tab_to(s13_sel)
                page.keyboard.down("Enter")
                page.wait_for_timeout(HOLD_MS + 160)
                p_cut_retry = s13_state()
                page.keyboard.up("Enter")
                page.wait_for_timeout(150)
                check("S13", len(p_cut_retry["queue"]) == 1,
                      "S13 прерывание: повторное удержание после жеста не сработало: %r"
                      % (p_cut_retry["queue"],))
                s13["interrupt"] = {"holdingBefore": len(p_hold["holding"]),
                                    "vibBefore": p_hold["vib"], "vibCut": vib_cut,
                                    "vibAfterWait": p_wait["vib"],
                                    "retryQueue": p_cut_retry["queue"]}

                # S13G: отпускание одного из нескольких пальцев — не конец жеста.
                reset()
                s13_wire()
                page.evaluate("() => window.scrollTo(0, 0)")
                page.wait_for_timeout(60)
                y0 = page.evaluate("() => window.scrollY")
                cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [
                    {"x": 200, "y": 110, "id": 1, "radiusX": 2, "radiusY": 2, "force": 1},
                    {"x": 220, "y": 300, "id": 2, "radiusX": 2, "radiusY": 2, "force": 1}]})
                page.wait_for_timeout(50)
                cdp.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [
                    {"x": 200, "y": 30, "id": 1, "radiusX": 2, "radiusY": 2, "force": 1},
                    {"x": 220, "y": 300, "id": 2, "radiusX": 2, "radiusY": 2, "force": 1}]})
                page.wait_for_timeout(80)
                y1 = page.evaluate("() => window.scrollY")
                check("S13", y1 - y0 > 10,
                      "S13 два пальца: жест не прокрутил страницу: %r→%r" % (y0, y1))
                # Отпускаем первый палец, второй остаётся на экране.
                cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": [
                    {"x": 220, "y": 300, "id": 2, "radiusX": 2, "radiusY": 2, "force": 1}]})
                page.wait_for_timeout(200)
                ev_partial = page.evaluate("() => window.__s13Touch.slice()")
                last_end = [e for e in ev_partial if e["type"] == "touchend"][-1:]
                check("S13", last_end and last_end[0]["touches"] == 1,
                      "S13 два пальца: отпускание одного не оставило второй палец: %r"
                      % (last_end,))
                n, info, stops = s13_focus_ready("S13 два пальца (один остался)")
                p_one = s13_state()
                page.keyboard.down("Enter")
                page.wait_for_timeout(HOLD_MS + 160)
                p_one_after = s13_state()
                page.keyboard.up("Enter")
                page.wait_for_timeout(120)
                check("S13", len(p_one_after["queue"]) == 0 and not p_one_after["holding"],
                      "S13 два пальца: при оставшемся пальце клавиша записала: %r"
                      % (p_one_after["queue"],))
                cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
                page.wait_for_timeout(350)
                ev_all = page.evaluate("() => window.__s13Touch.slice()")
                last_end_all = [e for e in ev_all if e["type"] == "touchend"][-1:]
                check("S13", last_end_all and last_end_all[0]["touches"] == 0,
                      "S13 два пальца: последний touchend не обнулил touches: %r"
                      % (last_end_all,))
                if page.evaluate("""() => !(document.activeElement && document.activeElement.matches
                      && document.activeElement.matches('.truck-card[data-truck-id="t2"] .btn-arrive'))"""):
                    s13_tab_to(s13_sel)
                page.keyboard.down("Enter")
                page.wait_for_timeout(HOLD_MS + 160)
                p_all_after = s13_state()
                page.keyboard.up("Enter")
                page.wait_for_timeout(150)
                check("S13", len(p_all_after["queue"]) == 1,
                      "S13 два пальца: после отпускания всех пальцев Enter не сработал: %r"
                      % (p_all_after["queue"],))
                s13["twoFingers"] = {"scrollDelta": y1 - y0,
                                     "partialTouches": last_end[0]["touches"] if last_end else None,
                                     "queueWithOneFinger": p_one_after["queue"],
                                     "queueAfterAllLifted": p_all_after["queue"]}

                results["S13"] = s13
                check_delta("S13", before)
                g13 = s13.get("enter", {}).get("gesture") or {}
                f13 = s13.get("enter", {}).get("focus") or {}
                print("S13: жест=%r фокус=%r"
                      % ({"counts": g13.get("counts"),
                          "allTrusted": g13.get("allTrusted"),
                          "scrollY0": g13.get("scrollY0"),
                          "scrollY1": g13.get("scrollY1"),
                          "scrollDelta": g13.get("scrollDelta"),
                          "isScrollingПослеЖеста": g13.get("isScrolling")},
                         {"card": f13.get("card"), "cls": f13.get("cls"),
                          "focusVisible": f13.get("focusVisible"),
                          "outlineStyle": f13.get("outlineStyle"),
                          "outlineWidth": f13.get("outlineWidth")}))
                print("S13: enter=%r space=%r hs0=%r cancel=%r active=%r interrupt=%r two=%r"
                      % (s13.get("enter", {}).get("queue"),
                         s13.get("space", {}).get("queue"),
                         s13.get("hs0enter", {}).get("queue"),
                         {k: v.get("queue") for k, v in s13.get("cancel", {}).items()},
                         s13.get("activeScroll"),
                         s13.get("interrupt"),
                         s13.get("twoFingers")))

                # ===== Итог прогона =====
                final_counts = counts()
                print("СЧЁТЧИКИ ЗА ВЕСЬ ПРОГОН: pageerror=%d console=%d external=%d bad=%d failed=%d"
                      % (final_counts["pageerror"], final_counts["console"],
                         final_counts["external"], final_counts["bad"], final_counts["failed"]))
                if errors:
                    print("  pageerror:", errors[:5])
                if console_errors:
                    print("  console.error:", console_errors[:5])
                if external:
                    print("  внешние запросы:", external[:5])
                if bad_responses:
                    print("  ответы >=400:", bad_responses[:5])
                if failed_requests:
                    print("  оборванные запросы:", failed_requests[:5])
                check("ИТОГ", final_counts["pageerror"] == 0,
                      "за прогон были pageerror: %r" % (errors[:3],))
                check("ИТОГ", final_counts["external"] == 0,
                      "за прогон были запросы наружу: %r" % (external[:3],))
                check("ИТОГ", final_counts["bad"] == 0,
                      "за прогон были ответы >=400: %r" % (bad_responses[:3],))
                check("ИТОГ", final_counts["failed"] == 0,
                      "за прогон были оборванные запросы: %r" % (failed_requests[:3],))
                # Ожидаемая одна ошибка консоли — отказ по праву в S8.
                check("ИТОГ", final_counts["console"] == 1
                      and all("Нет прав" in m for m in console_errors),
                      "неожиданные ошибки консоли за прогон: %r" % (console_errors[:5],))
                print("СНИМКИ ФОКУСА:", shots)
                print("РЕЖИМ ПОДМЕНЫ:", "source" if use_source else "built",
                      "build=%s" % build_id(),
                      "substituted=%r" % (substituted,),
                      "coreSources=%d" % len(core_sources),
                      "styleMode=%r" % (style_mode,))
            finally:
                browser.close()
    except Exception as exc:  # noqa: BLE001
        failures.append("ИСКЛЮЧЕНИЕ: %r" % (exc,))
        import traceback
        traceback.print_exc()
    finally:
        server.shutdown()
        server.server_close()

    if failures:
        print("\nПРОВАЛЫ (%d):" % len(failures))
        for item in failures:
            print("  - " + item)
        raise SystemExit(1)
    print("\nВСЕ СЦЕНАРИИ ПРОЙДЕНЫ: S1–S13 (клавиатура и удержание на «Линии»)")
    raise SystemExit(0)


if __name__ == "__main__":
    main()
