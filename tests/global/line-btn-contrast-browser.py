#!/usr/bin/env python3
"""Chromium-регрессия аудита 106, пункт 22: контраст «Погрузка» и «Простой».

Требование плана (этап 6, п.22): контраст кнопок «Погрузка» (`.btn-quick`
на карточке линии) и «Простой» (`.btn-arrive.active-arrive`) не ниже 4,5:1
для обычного текста во всех ВКЛЮЧЁННЫХ состояниях.

Что именно проверяется (перевод требования в проверяемое поведение):

  S1 «Погрузка» включена (карточка «приехал»): обычное, `:active`
     (`opacity .92`), `.holding` (отпечаток удержания после полного
     заполнения `::after`) и `active+holding` — каждое ≥ 4,5. Для каждого
     замера проверяется, что измерено именно это состояние: попадание,
     `opacity`, класс `.holding` и ширина отпечатка.
  S2 «Простой» включён: текст таймера `.idle-timer` И подпись `.idle-label`
     (у неё своя `opacity .85`, поэтому контраст считается по накопленной
     прозрачности) в обычном, `:active`, `.holding` и `active+holding` — ≥ 4,5.
     `active+holding` меряется отдельно от `:active` и от `holding`.
  S3 «Ходка» с правом сброса таймера (`admin-can-hold`/`admin-holding`) —
     ДРУГАЯ кнопка и другое действие (`reset-hold.js`, `anim-speeds.js`).
     Пункт её не перекрашивает: проверяется, что CSS не изменился
     относительно BASE (цвет `#cbd5e1`, фон `#475569`, `opacity .6`,
     фиолетовый отпечаток `rgba(139,92,246,.6)` во всю высоту) и что
     индикатор удержания виден. Исходный контраст печатается как наблюдение,
     порог 4,5 к ней не применяется.
  S4 disabled «Погрузка»: контраст НЕ нормируется (WCAG исключает
     выключенные элементы), но печатается как факт. Проверяется запрет
     действия (`disabled`, `pointer-events:none`, `cursor:not-allowed`) и
     визуальное отличие (серый фон, `opacity .6`). Стиль disabled не менялся.
  S5 погашенная карточка (`.faded`): у машин без приезда «Погрузка»
     выключена, активного «Простоя» нет; кнопки действительно погашены
     (`opacity .35` + `grayscale`). Сторожевой сценарий.
  S6 регрессия: «Приехал» (`#000` на `--warning`), активные «ТТН забрана» и
     «больше не приедет» — ≥ 4,5 (не менялись).
  S7 размеры и шрифты `.btn-quick`, `.btn-arrive.active-arrive`,
     `.idle-timer`, `.idle-label` не изменились относительно BASE (числа
     сняты на BASE и записаны в константы). Защита от смешения с п.23.
  S8 ширины 320/360/393/430 при 30 машинах: нет горизонтальной прокрутки,
     карточки не наезжают друг на друга, `pageerror` = 0, запросов наружу = 0.
  S9 машина «приехал + больше не приедет» (`.arrived.faded`, «Погрузка» и
     «Простой» ВКЛЮЧЕНЫ): контраст обеих кнопок ≥ 4,5 в обычном, `:active`
     и `holding`. Это живой путь (`18-line-ui.js`: `faded = ttn || absent`,
     `arrived` — отдельно), а не искусственное сочетание.
  S10 регрессия вне карточки: общий `.btn-quick` используется в `shell.html`
     (вход, смена, Excel, «Добавить» и т.д.). У кнопок вне `.truck-card`
     цвет текста и отпечаток `::after` должны совпадать с BASE (белый текст,
     `rgba(0,0,0,.28)`), правка не должна красить всё приложение.

Как меряется контраст (раунд 1, F1 — исправлено). `getComputedStyle` не видит
ни отпечаток `::after` удержания, ни прозрачность, поэтому замер гибридный:

  * фон `bg` — самый частый цвет пикселей ВНУТРИ кнопки (снимок элемента,
    `deviceScaleFactor=1`, отступ 2 px от рамки). Это уже скомпонованный кадр:
    отпечаток, `opacity` кнопки и фон карточки учтены браузером;
  * текст считается по слоям, а не наложением на уже скомпонованный фон.
    При `opacity: α` на кнопке кадр строится так: `bg = α·B + (1-α)·P`,
    где `B` — фон кнопки, `P` — фон карточки под ней. Поэтому текст:
    `T = α·(β·C + (1-β)·B) + (1-α)·P`, где `C` — заявленный `color`,
    `β` — собственная `opacity` подписи (`.idle-label` → `.85`), `B`
    восстанавливается из `bg` и `P`: `B = (bg − (1-α)·P) / α`.
    `P` — вычисленный фон карточки (`.truck-card`), `α` — `opacity` кнопки.
    Прежняя версия накладывала текст на уже скомпонованный `bg` с той же `α`
    второй раз и завышала контраст там, где `opacity` стоит на самой кнопке
    (раунд 1, F1: «Ходка» 4,80 вместо 4,25). Теперь числа сходятся с ручным
    расчётом по слоям.
  * пиксельные экстремумы яркости печатаются как диагностика, в вердикт не
    идут: сглаживание краёв буквы даёт ложный провал.

Состояния ставятся так, как их ставит приложение: `holding` — классом
(`core/17-trip-actions.js`), `admin-holding` — настоящим pointerdown по кнопке
«Ходка» (`features/reset-hold.js`), `:active` — настоящим нажатием мыши.
На время снимка отключаются только переходы и анимации (инъекция
`transition/animation: none`); цвета, `opacity` и отпечаток не подменяются.

Режимы:
  * `--source` (по умолчанию, так запускает CI) — собранная страница
    `index-working-test.html`, но `features/anim-speeds.js` подставлен из
    исходника вместо тега сборки, а `styles/style-04.css` — на место первого
    блока стилей (тот же приём, что в `line-touch-targets-browser.py`:
    совпал побайтно — заменяется содержимое, иначе копия встаёт отдельным
    блоком сразу после первого). Сборка не выполняется, файлы не пишутся:
    подмена живёт только в ответе локального http-сервера.
  * `--built` — собранная страница как есть. На отстающей сборке режим
    честно красный (правка живёт в исходниках), это не повод запускать его в CI.
  * Окно браузера: вне CI — видимое на рабочем столе `:99` (правило сервера),
    в CI (`CI`/`GITHUB_ACTIONS` = `1`/`true`) — headless. `--headed`/`--headless`
    задают режим явно.
  * `--shots DIR` — снимки 393×852 для визуального прогона.

Предел сценария — 30 машин × 20 рейсов, данные вымышленные, стенд локальный
`127.0.0.1`.

Запуск:
  PLAYWRIGHT_CHROMIUM_SANDBOX=0 DISPLAY=:99 python3 tests/global/line-btn-contrast-browser.py --source
  env -u DISPLAY CI=true GITHUB_ACTIONS=true python3 tests/global/line-btn-contrast-browser.py --source
Код возврата: 0 — все сценарии совпали с ожиданием, 1 — есть провалы.
"""
import argparse
import http.server
import io
import json
import os
import re
import sys
import threading
from collections import Counter
from pathlib import Path

from PIL import Image
from playwright.sync_api import sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
import style_module_sources  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "working-test"
SOURCE = APP / "source"
PAGE_PATH = "/index-working-test.html"
# Стили модуля style-04: база и файлы владельцев, порядок склейки как в
# modules.json (аудит 106, №43). Читает style_module_sources.
SPEED_MODULE = "features/anim-speeds.js"

TRUCKS = 30
TRIPS = 20
WIDTHS = (320, 360, 393, 430)
MIN_TEXT = 4.5        # обычный текст (WCAG 1.4.3)
# Выключенные элементы WCAG 1.4.3 не нормирует, поэтому порога для disabled нет.
# Их контраст печатается как факт, а проверяются запрет действия и отличие вида.

# Контрольные числа BASE (сняты на коммите 637e9d8d до правки): высота/ширина
# кнопок и размеры шрифтов. Пункт 23 меняет размеры отдельно и осознанно —
# тогда обновляется именно эта таблица, а не порог контраста.
# Пункт 23 (14.12.2026): таймер 14 → 16, подпись 8 → 10, поэтому колонка
# «Ходка/Простой» на 393 px стала шире и «Погрузка» уже: 176 → 171, 52 → 57.
# Значения сняты на этом же тесте по исходникам; порог контраста 4,5 и
# проверки состояний не менялись.
SIZES_BASE = {
    "quick": {"w": 171, "h": 44, "font": "11px"},
    "idle": {"w": 57, "h": 44, "font": "11px"},
    "timer": {"font": "16px"},
    "label": {"font": "10px"},
}
# «Ходка» с правом сброса таймера на BASE: пункт её не трогает, эти значения
# должны остаться прежними (раунд 1, F2). Эффективный цвет — #cbd5e1 из
# `.truck-card .btn:disabled` (его !important побеждает `.admin-can-hold`).
HOLDKA_BASE = {
    "color": "rgb(203, 213, 225)",
    "background": "rgb(71, 85, 105)",
    "opacity": "0.6",
    "afterBg": "rgba(139, 92, 246, 0.6)",
    "afterTop": "0px",
}
# Кнопки вне карточки линии (shell.html) на BASE: белый текст и тёмный
# отпечаток из общего правила. Раунд 1, F4 — окраска не должна уходить наружу.
OUTSIDE_BASE = {"color": "rgb(255, 255, 255)", "afterBg": "rgba(0, 0, 0, 0.28)"}

# Фикстура: 30 машин, у двух по 20 рейсов (предел 30×20).
#   t1 — «приехал»: .btn-quick включена, .btn-arrive.active-arrive «Простой»;
#   t2 — «не приехал»: .btn-quick disabled, «Приехал»;
#   t3 — кулдаун ходки: «Ходка» disabled + admin-can-hold (право сброса);
#   t4 — «Больше не приедет»: .faded;
#   t5 — «ТТН забрал»: .faded + активная ТТН;
#   t6 — длинный бренд (узкая ширина 320);
#   t7 — «приехал + больше не приедет»: .arrived.faded с включёнными кнопками.
FIX = r"""(() => {
  try { localStorage.setItem('wt_anim_speeds_v1',
    JSON.stringify({overall:0.2,fill:0.2,shake:0.2,wave:0.2})); } catch(e) {}
  // Удержание сброса таймера — длинное: настоящий pointerdown в сценарии S3
  // не должен успеть выполнить сброс и открыть окно подтверждения.
  try { localStorage.setItem('working-test-settings',
    JSON.stringify({holdResetCycle: 60})); } catch(e) {}
  window.__permAll = ['edit_logs','view_truck_phone','call_truck_phone',
    'add_truck_phone','action_arrive','action_load','action_ttn','action_no_return',
    'view_card_stats','line_timer_reset'];
  window.__allowed = new Set(window.__permAll);
  hasPermission = a => window.__allowed.has(a);
  hasTabAccess = () => true; permissionsLoaded = true;
  currentUserStatus = 'active'; currentUid = 'u1'; currentEmail = 'e@test';
  document.body.setAttribute('data-perms-ready','1');
  const overlay = document.getElementById('authOverlay'); if (overlay) overlay.style.display='none';
  settings.cycleMinutes = 15;
  settings.holdArrive = 60; settings.holdLoad = 60; settings.holdTtn = 60;
  settings.holdNoReturn = 60; settings.holdVib = 0;
  isScrolling = false; touchStartY = 0; touchStartX = 0;
  state.shift = {id:'s',objectId:'o',objectName:'Объект',startDate:'13.12.2026'};
  const base = Date.now() - 30*24*3600000;
  state.trucks = []; state.logs = []; state.truckStatus = {};
  const longBrand = 'Мерседес-Бенц Актрос 1845 LS с прицепом и очень длинным названием';
  for (let n = 1; n <= 30; n++) {
    const id = 't' + n;
    state.trucks.push({id, brand: n === 6 ? longBrand : ('Мерседес ' + n),
      number: 'к' + String(100+n) + 'хм199', defaultVol: 12, isGAI: false});
    const trips = (n === 1 || n === 2) ? 20 : 0;
    for (let i = 0; i < trips; i++) {
      state.logs.push({id:'l'+n+'_'+i, truckId:id, volume:12,
        timestamp: base + n*60000 + i*1000, shiftId:'s'});
    }
    state.truckStatus[id] = {onLine:true, shiftId:'s', cycleRevision:1, ttnRevision:0};
  }
  // t1 «приехал»: включены «Погрузка» и «Простой».
  state.truckStatus.t1.arriveStatus = '10:20';
  state.truckStatus.t1.arriveTimestamp = Date.now() - 7*60000;
  // t3 кулдаун: последняя погрузка только что (цикл 15 мин).
  state.truckStatus.t3.lastLoadTimestamp = Date.now() - 60000;
  state.truckStatus.t4.noReturn = true;
  state.truckStatus.t4.noReturnAt = Date.now();
  state.truckStatus.t5.ttnStatus = true;
  // t7 «приехал + больше не приедет»: живой путь `.arrived.faded`, при этом
  // «Погрузка» и «Простой» ВКЛЮЧЕНЫ (раунд 1, F3).
  state.truckStatus.t7.arriveStatus = '10:30';
  state.truckStatus.t7.arriveTimestamp = Date.now() - 4*60000;
  state.truckStatus.t7.noReturn = true;
  state.truckStatus.t7.noReturnAt = Date.now();
  if (typeof resetTruckPhones === 'function') resetTruckPhones();
  offlinePendingForTruck = () => false;
  document.querySelectorAll('.container').forEach(x => x.style.display='block');
  document.querySelectorAll('.tab-content').forEach(x => x.classList.remove('active'));
  const tab = document.getElementById('tab-line');
  if (tab) { tab.classList.add('active'); tab.style.display='block';
    document.querySelectorAll('.tab-content').forEach(x => { if (x !== tab) x.style.display='none'; }); }
  window.__lineAnimating = false; window.__linePendingRender = false;
  window.renderLine();
  return true;
})()"""

# Замер одного элемента: геометрия, цвет текста и слои прозрачности для
# корректного контраста (раунд 1, F1), служебные признаки состояния.
MEASURE = r"""(sel) => {
  const el = document.querySelector(sel);
  if (!el) return null;
  const op = node => parseFloat(getComputedStyle(node).opacity || '1');
  const eff = node => {
    let o = 1;
    for (let n = node; n && n.nodeType === 1; n = n.parentElement) o *= op(n);
    return Math.round(o * 10000) / 10000;
  };
  const rgbOf = s => {
    const m = /rgba?\(([^)]+)\)/.exec(s);
    if (!m) return {rgb: [0, 0, 0], a: 1};
    const p = m[1].split(',').map(Number);
    return {rgb: [p[0], p[1], p[2]], a: p.length > 3 ? p[3] : 1};
  };
  const btn = el.closest('.btn') || el;
  // Подложка под кнопкой (P): ближайший предок с непрозрачным фоном, начиная
  // с родителя кнопки — саму кнопку пропускаем, она слой текста, а не подложка.
  const backdrop = (() => {
    for (let n = btn.parentElement; n && n.nodeType === 1; n = n.parentElement) {
      const b = rgbOf(getComputedStyle(n).backgroundColor);
      if (b.a >= 0.999) return b.rgb;
    }
    return rgbOf(getComputedStyle(document.body).backgroundColor).rgb;
  })();
  // own — собственная непрозрачность текста: у подписи это её opacity .85,
  // у самой кнопки — 1 (её opacity входит в group, а не в текст).
  const part = (node, isSelf) => {
    if (!node) return null;
    const cs = getComputedStyle(node);
    const c = rgbOf(cs.color);
    const ownOpacity = isSelf ? 1 : parseFloat(cs.opacity || '1');
    return {
      rgb: c.rgb,
      colorAlpha: c.a,
      own: Math.round(ownOpacity * c.a * 10000) / 10000,
      opacity: cs.opacity,
      fontSize: cs.fontSize
    };
  };
  const after = getComputedStyle(btn, '::after');
  const r = el.getBoundingClientRect();
  return {
    rect: {x: r.left, y: r.top, w: r.width, h: r.height},
    self: part(el, true),
    label: part(el.querySelector('.idle-label'), false),
    timer: part(el.querySelector('.idle-timer, .cooldown-timer'), false),
    disabled: btn.disabled === true,
    pointerEvents: getComputedStyle(btn).pointerEvents,
    cursor: getComputedStyle(btn).cursor,
    font: getComputedStyle(btn).fontSize,
    group: eff(btn),                 // α — прозрачность слоя кнопки
    filter: getComputedStyle(btn).filter,
    bg: getComputedStyle(btn).backgroundColor,
    color: getComputedStyle(btn).color,
    backdrop: backdrop,              // P — фон карточки под кнопкой
    after: {width: after.width, height: after.height,
            bg: after.backgroundColor, top: after.top},
    classes: btn.className
  };
}"""

# Габариты карточек в координатах документа — для проверки, что карточки не
# наезжают друг на друга на любой ширине.
CARDS = r"""() => {
  const list = document.getElementById('trucksLineList');
  const cards = [...list.querySelectorAll('.truck-card[data-truck-id]')];
  const sy = window.scrollY || document.documentElement.scrollTop || 0;
  return {
    count: cards.length,
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    boxes: cards.map(c => {
      const r = c.getBoundingClientRect();
      return {id: c.dataset.truckId,
        l: Math.round(r.left), r: Math.round(r.right),
        t: Math.round(r.top + sy), b: Math.round(r.bottom + sy)};
    })
  };
}"""

FREEZE_HEAD = ("*{transition:none !important;animation:none !important;"
               "-webkit-transition:none !important;}"
               # `*` не матчит псевдоэлементы, а отпечаток удержания живёт в
               # `::after` со своей transition: без этого правила снимок ловил
               # полосу шириной 0,17 px вместо итогового состояния «100%».
               "*::before,*::after{transition:none !important;animation:none !important;}")
# Ширина отпечатка задаётся сценарием, а не таймером:
#   EMPTY — момент нажатия: `:active` (opacity .92) при ещё не заполненном
#           отпечатке. Так состояние `:active` не слипается с `holding`;
#   FULL  — конец удержания: отпечаток во всю ширину.
# Приложение ставит `holding` уже на pointerdown (`core/17-trip-actions.js`),
# поэтому без явной ширины оба состояния выглядели бы одинаково.
FREEZE_EMPTY = FREEZE_HEAD + (".btn-quick.holding::after,.btn-arrive.holding::after,"
                              ".btn-arrive.admin-can-hold.admin-holding::after{"
                              "width:0% !important;transition:none !important;}")
FREEZE_FULL = FREEZE_HEAD + (".btn-quick.holding::after,.btn-arrive.holding::after,"
                             ".btn-arrive.admin-can-hold.admin-holding::after{"
                             "width:100% !important;transition:none !important;}")


def build_id():
    return json.loads((APP / "build-manifest.json").read_text())["version"]


def source_page():
    """Страница с anim-speeds.js и style-04.css из исходников (приём п.21).

    Подмена живёт только в ответе локального http-сервера: сборка не
    выполняется, файлы не пишутся. Модуль anim-speeds подставлен inline вместо
    тега сборки — иначе проверялась бы старая сборка, а правка пункта живёт в
    `working-test/source`. Стили: первый блок `<style>` — это style-04 из
    сборки (признак: `@import` и `.truck-phone-btn`), его содержимое
    заменяется исходником целиком. Так на странице ровно одна версия файла:
    если оставить старый блок рядом с новым, устаревшие правила сборки спорят
    с правкой по специфичности, и замер показывает погашенные кнопки, которых
    после пересборки уже не будет (раунд 1, F3: `.arrived.faded` мерился по
    старому `.faded .action-row > .btn-quick`). Если первый блок не похож на
    style-04, исходник встаёт отдельным блоком сразу после него.
    """
    html = (ROOT / "index-working-test.html").read_text()
    tag = re.search(
        r'<script[^>]*src="\./working-test/build/[0-9a-f]+/anim-speeds\.js"[^>]*></script>',
        html)
    if not tag:
        raise SystemExit("в index-working-test.html не найден тег модуля anim-speeds")
    body = (SOURCE / SPEED_MODULE).read_text()
    if "</script" in body:
        raise SystemExit("в исходнике anim-speeds есть '</script' — inline-подмена невозможна")
    html = html.replace(tag.group(0), "<script>\n" + body + "\n</script>")

    # Аудит 106, №43: style-04 — модуль из базы и файлов владельцев; стенд
    # берёт весь модуль, иначе правила владельцев не попадут на страницу.
    css = style_module_sources.read_text(SOURCE)
    if "</style" in css:
        raise SystemExit("в исходнике style-04.css есть '</style' — inline-подмена невозможна")
    first = html.find("<style")
    close = html.find("</style>", first)
    if first < 0 or close < 0:
        raise SystemExit("в index-working-test.html нет первого блока стилей")
    inner = html[html.find(">", first) + 1:close]
    if "@import" in inner and ".truck-phone-btn" in inner:
        # Первый блок — style-04 (возможно, отстающий от исходника): заменяем
        # содержимое, чтобы на странице не было двух версий одного файла.
        mode = "содержимое"
        html = html[:html.find(">", first) + 1] + "\n" + css + "\n" + html[close:]
    else:
        mode = "после первого блока"
        html = (html[:close + len("</style>")] + '\n  <style id="source-style-04">\n'
                + css + "\n  </style>" + html[close + len("</style>"):])
    print("РЕЖИМ: исходники anim-speeds + style-04, стили подставлены: %s (сборка %s)"
          % (mode, build_id()))
    return html, mode


def make_handler(page_override=None):
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

        def do_GET(self):
            path, _, query = self.path.partition("?")
            if page_override is not None and path == PAGE_PATH and "src=1" in query:
                data = page_override.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            super().do_GET()

    return Handler


# ---------------------------------------------------------------- контраст

def _lin(c):
    c = c / 255.0
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def luminance(rgb):
    r, g, b = (_lin(x) for x in rgb)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def contrast(a, b):
    la, lb = luminance(a), luminance(b)
    hi, lo = max(la, lb), min(la, lb)
    return (hi + 0.05) / (lo + 0.05)


def composite(fg, bg, alpha):
    return tuple(alpha * f + (1.0 - alpha) * b for f, b in zip(fg, bg))


def _pixels(buf):
    return list(Image.open(io.BytesIO(buf)).convert("RGB").getdata())


def bg_color(buf, inset=2):
    """Самый частый цвет ВНУТРИ кнопки — её фактический фон после отпечатка
    `::after`, прозрачности и фона карточки. Отступ 2 px от рамки, чтобы
    за фон не принималась рамка кнопки (раунд 1: «фон из области текста»)."""
    im = Image.open(io.BytesIO(buf)).convert("RGB")
    w, h = im.size
    box = (inset, inset, max(inset + 1, w - inset), max(inset + 1, h - inset))
    return Counter(im.crop(box).getdata()).most_common(1)[0][0]


def extremes(buf):
    px = _pixels(buf)
    return (max(px, key=luminance), min(px, key=luminance))


def purple(buf):
    """Насколько выражен фиолетовый индикатор: b − (r+g)/2, максимум по кадру."""
    return max(b - (r + g) / 2.0 for r, g, b in _pixels(buf))


def fmt(rgb):
    return "rgb(%d,%d,%d)" % tuple(round(x) for x in rgb)


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--source", action="store_true",
                        help="подставить anim-speeds и style-04 из исходников (по умолчанию)")
    parser.add_argument("--built", action="store_true",
                        help="собранная страница как есть (на отставшей сборке красная)")
    parser.add_argument("--headed", action="store_true",
                        help="показать окно браузера (по умолчанию локально, не в CI)")
    parser.add_argument("--headless", action="store_true", help="без окна (по умолчанию в CI)")
    parser.add_argument("--chromium", default=None, help="путь к исполняемому файлу Chromium")
    parser.add_argument("--shots", default=None, help="каталог для снимков 393×852")
    args = parser.parse_args()

    use_source = not args.built
    sandbox = os.environ.get("PLAYWRIGHT_CHROMIUM_SANDBOX", "1") != "0"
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
    if not use_source:
        print("РЕЖИМ: собранная страница как есть (сборка", build_id() + ")")

    shots = Path(args.shots) if args.shots else None
    if shots:
        shots.mkdir(parents=True, exist_ok=True)

    page_override, style_mode = source_page() if use_source else (None, None)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(page_override))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = "http://127.0.0.1:%d" % server.server_port
    page_url = base_url + PAGE_PATH + ("?src=1" if use_source else "")

    failures = []
    external = []
    measured = {}

    def check(name, ok, message):
        if not ok:
            failures.append(name + ": " + message)

    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(executable_path=args.chromium, headless=headless,
                                           chromium_sandbox=sandbox)
            try:
                # deviceScaleFactor=1: пиксель снимка = CSS-пиксель, цвет фона
                # не размывается даунскейлом.
                context = browser.new_context(viewport={"width": 393, "height": 852},
                                              device_scale_factor=1, is_mobile=True,
                                              has_touch=True, service_workers="block")

                def route(route_obj):
                    url = route_obj.request.url
                    if url.startswith(base_url) or url.startswith("data:") \
                            or url.startswith("blob:"):
                        route_obj.continue_()
                    else:
                        external.append(url)
                        route_obj.abort()

                context.route("**/*", route)
                page = context.new_page()
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.goto(page_url, wait_until="domcontentloaded")
                page.wait_for_timeout(2500)
                page.evaluate(FIX)
                page.wait_for_timeout(900)   # markCooldownButtons: 20/100/300/500/1500 мс
                external_boot = list(external)
                del external[:]

                if use_source:
                    order = page.evaluate(r"""() => {
                      const styles = [...document.head.querySelectorAll('style')];
                      const first = styles[0];
                      return {blocks: styles.length,
                        hasImport: !!first && first.textContent.includes('@import'),
                        hasPhone: !!first && first.textContent.includes('.truck-phone-btn'),
                        separate: !!document.getElementById('source-style-04'),
                        hasSpeed: !!first && first.textContent.includes('.anim-speeds')
                          || styles.some(s => s.textContent.includes('.truck-card .btn'))};
                    }""")
                    measured["styles"] = dict(order, mode=style_mode)
                    check("стили", order["hasImport"] and order["hasPhone"],
                          "первый блок стилей не содержит style-04 (@import=%r, .truck-phone-btn=%r)"
                          % (order["hasImport"], order["hasPhone"]))
                    check("стили", order["separate"] == (style_mode != "содержимое"),
                          "способ подстановки стилей не совпал с заявленным: %r" % (style_mode,))
                    check("стили", order["hasSpeed"],
                          "встроенный <style> модуля anim-speeds не найден — модуль не подставлен")

                page.evaluate("""(css) => {
                  const s = document.createElement('style');
                  s.id = 'p22-freeze'; s.textContent = css;
                  document.head.appendChild(s);
                }""", FREEZE_EMPTY)

                def freeze(mode):
                    """Переключить ширину отпечатка: 'empty' — момент нажатия,
                    'full' — конец удержания. Переходы уже отключены."""
                    page.evaluate("""(css) => {
                      const s = document.getElementById('p22-freeze');
                      if (s) s.textContent = css;
                    }""", FREEZE_EMPTY if mode == "empty" else FREEZE_FULL)
                    page.wait_for_timeout(40)

                def settle():
                    page.evaluate("""async () => {
                      const t0 = Date.now();
                      while (window.__lineAnimating && Date.now() - t0 < 9000) {
                        await new Promise(r => setTimeout(r, 50));
                      }
                      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                    }""")

                def clear_state(sel):
                    page.evaluate("""(sel) => {
                      const el = document.querySelector(sel);
                      if (!el) return;
                      el.classList.remove('holding', 'admin-holding');
                    }""", sel)

                def shot(sel, name=None):
                    loc = page.locator(sel)
                    loc.scroll_into_view_if_needed()
                    page.wait_for_timeout(60)
                    buf = loc.screenshot()
                    if shots and name:
                        (shots / (name + ".png")).write_bytes(buf)
                    return buf

                def press(sel):
                    box = page.locator(sel).bounding_box()
                    page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
                    page.mouse.down()

                def release():
                    page.mouse.up()
                    page.wait_for_timeout(80)

                def pair(sel, text_part):
                    """Контраст текстовой части к фону кнопки с учётом слоёв.

                    Раунд 1, F1: текст нельзя накладывать на уже скомпонованный
                    фон кнопки с той же прозрачностью второй раз. Кадр строится
                    как `bg = α·B + (1-α)·P`; текст `T = α·(β·C + (1-β)·B) +
                    (1-α)·P`. Здесь α — `group` кнопки, β — `own` подписи,
                    C — заявленный цвет, B восстанавливается из `bg` и P.
                    """
                    info = page.evaluate(MEASURE, sel)
                    buf = shot(sel)
                    bg = bg_color(buf)
                    part = info[text_part]
                    if part is None:
                        return None, info, buf
                    g = info["group"]
                    back = info["backdrop"]
                    if g >= 0.999:
                        btn_bg = bg
                    else:
                        btn_bg = tuple(min(255.0, max(0.0, (b - (1 - g) * p) / g))
                                       for b, p in zip(bg, back))
                    beta = part["own"]
                    text_local = composite(part["rgb"], btn_bg, beta)
                    txt = composite(text_local, back, g)
                    return {"ratio": contrast(txt, bg), "text": txt, "bg": bg,
                            "alpha": g, "beta": beta, "declared": part["rgb"],
                            "font": part["fontSize"], "btnBg": btn_bg,
                            "backdrop": back}, info, buf

                def say(name, res, extra=""):
                    if not res:
                        print("  %s: элемента нет" % name)
                        return
                    print("  %s: текст %s (заявлен %s, β %.2f) на фоне %s = %.2f:1 "
                          "(α %.2f)%s"
                          % (name, fmt(res["text"]), fmt(res["declared"]), res["beta"],
                             fmt(res["bg"]), res["ratio"], res["alpha"], extra))

                def after_frac(info):
                    """Заполнение отпечатка удержания: 0 — пусто, 1 — во всю ширину."""
                    try:
                        px = float(str(info["after"]["width"]).replace("px", ""))
                    except ValueError:
                        px = 0.0
                    return px / info["rect"]["w"] if info["rect"]["w"] else 0.0

                def check_state(prefix, info, group=None, holding=None, after=None):
                    """Проверить, что измерено именно заявленное состояние."""
                    if group is not None:
                        check(prefix + "/α", info and abs(info["group"] - group) < 0.01,
                              "прозрачность кнопки %.3f вместо %.2f"
                              % (info["group"] if info else -1, group))
                    if holding is not None:
                        has = info and ("holding" in info["classes"])
                        check(prefix + "/класс-holding", has == holding,
                              "класс holding = %r вместо %r" % (has, holding))
                    if after is not None:
                        f = after_frac(info) if info else 0.0
                        ok = f > 0.9 if after == "full" else f < 0.05
                        check(prefix + "/отпечаток", ok,
                              "отпечаток %.2f вместо «%s»" % (f, after))

                # ======================= S1/S2: ширины 320…430 ==================
                for width in WIDTHS:
                    page.set_viewport_size({"width": width, "height": 852})
                    page.wait_for_timeout(150)
                    settle()
                    quick = '.truck-card[data-truck-id="t1"] .btn-quick'
                    idle = '.truck-card[data-truck-id="t1"] .btn-arrive.active-arrive'

                    # --- S1 «Погрузка» ---
                    print("S1 «Погрузка», ширина %d:" % width)
                    freeze("empty")
                    clear_state(quick)
                    res, info, _ = pair(quick, "self")
                    say("обычное", res)
                    measured["S1/%d/normal" % width] = res and res["ratio"]
                    check("S1/%d/обычное" % width, res and res["ratio"] >= MIN_TEXT,
                          "контраст %.2f < %.1f" % (res["ratio"] if res else 0, MIN_TEXT))
                    check("S1/%d/обычное-включена" % width, info and not info["disabled"],
                          "кнопка «Погрузка» выключена — ошибка фикстуры")
                    check_state("S1/%d/обычное" % width, info, group=1.0,
                                holding=False, after="empty")

                    press(quick)
                    res, info, _ = pair(quick, "self")
                    say(":active", res)
                    measured["S1/%d/active" % width] = res and res["ratio"]
                    check("S1/%d/:active" % width, res and res["ratio"] >= MIN_TEXT,
                          "контраст %.2f < %.1f" % (res["ratio"] if res else 0, MIN_TEXT))
                    # Нажатие уже ставит .holding, но отпечаток пуст — это момент
                    # нажатия (:active, opacity .92), а не удержание.
                    check_state("S1/%d/:active" % width, info, group=0.92, after="empty")
                    release()

                    freeze("full")
                    clear_state(quick)
                    page.evaluate("""(sel) => {
                      const el = document.querySelector(sel);
                      el.style.setProperty('--hold-duration', '0s');
                      el.classList.add('holding');
                    }""", quick)
                    page.wait_for_timeout(120)
                    res, info, buf = pair(quick, "self")
                    hi, lo = extremes(buf)
                    say("holding", res, " (пиксели %s…%s)" % (fmt(hi), fmt(lo)))
                    measured["S1/%d/holding" % width] = res and res["ratio"]
                    check("S1/%d/holding" % width, res and res["ratio"] >= MIN_TEXT,
                          "контраст %.2f < %.1f" % (res["ratio"] if res else 0, MIN_TEXT))
                    check_state("S1/%d/holding" % width, info, group=1.0,
                                holding=True, after="full")

                    press(quick)
                    res, info, _ = pair(quick, "self")
                    say("active+holding", res)
                    measured["S1/%d/active-holding" % width] = res and res["ratio"]
                    check("S1/%d/active+holding" % width, res and res["ratio"] >= MIN_TEXT,
                          "контраст %.2f < %.1f" % (res["ratio"] if res else 0, MIN_TEXT))
                    check_state("S1/%d/active+holding" % width, info, group=0.92,
                                holding=True, after="full")
                    release()
                    clear_state(quick)
                    page.evaluate("(sel) => { document.querySelector(sel).style.removeProperty('--hold-duration'); }", quick)

                    # --- S2 «Простой» ---
                    print("S2 «Простой», ширина %d:" % width)
                    freeze("empty")
                    clear_state(idle)
                    for part, label in (("timer", "таймер"), ("label", "подпись")):
                        res, info, _ = pair(idle, part)
                        say(label, res)
                        key = "S2/%d/%s/normal" % (width, part)
                        measured[key] = res and res["ratio"]
                        check("S2/%d/%s/обычное" % (width, label), res and res["ratio"] >= MIN_TEXT,
                              "контраст %.2f < %.1f" % (res["ratio"] if res else 0, MIN_TEXT))
                    check("S2/%d/включён" % width, info and not info["disabled"],
                          "кнопка «Простой» выключена — ошибка фикстуры")
                    check_state("S2/%d/обычное" % width, info, group=1.0,
                                holding=False, after="empty")

                    press(idle)
                    for part, label in (("timer", "таймер :active"), ("label", "подпись :active")):
                        res, info, _ = pair(idle, part)
                        say(label, res)
                        key = "S2/%d/%s/active" % (width, part)
                        measured[key] = res and res["ratio"]
                        check("S2/%d/%s/:active" % (width, label), res and res["ratio"] >= MIN_TEXT,
                              "контраст %.2f < %.1f" % (res["ratio"] if res else 0, MIN_TEXT))
                    check_state("S2/%d/:active" % width, info, group=0.92, after="empty")
                    release()

                    freeze("full")
                    clear_state(idle)
                    page.evaluate("""(sel) => {
                      const el = document.querySelector(sel);
                      el.style.setProperty('--hold-duration', '0s');
                      el.classList.add('holding');
                    }""", idle)
                    page.wait_for_timeout(120)
                    for part, label in (("timer", "таймер holding"), ("label", "подпись holding")):
                        res, info, _ = pair(idle, part)
                        say(label, res)
                        key = "S2/%d/%s/holding" % (width, part)
                        measured[key] = res and res["ratio"]
                        check("S2/%d/%s/holding" % (width, label), res and res["ratio"] >= MIN_TEXT,
                              "контраст %.2f < %.1f" % (res["ratio"] if res else 0, MIN_TEXT))
                    check_state("S2/%d/holding" % width, info, group=1.0,
                                holding=True, after="full")

                    # :active + holding вместе (раунд 1, F6): таймер и подпись
                    # меряются отдельно, отпечаток заполнен, кнопка нажата.
                    press(idle)
                    for part, label in (("timer", "таймер active+holding"),
                                        ("label", "подпись active+holding")):
                        res, info, _ = pair(idle, part)
                        say(label, res)
                        key = "S2/%d/%s/active-holding" % (width, part)
                        measured[key] = res and res["ratio"]
                        check("S2/%d/%s/active+holding" % (width, label),
                              res and res["ratio"] >= MIN_TEXT,
                              "контраст %.2f < %.1f" % (res["ratio"] if res else 0, MIN_TEXT))
                    check_state("S2/%d/active+holding" % width, info, group=0.92,
                                holding=True, after="full")
                    release()
                    clear_state(idle)
                    page.evaluate("(sel) => { document.querySelector(sel).style.removeProperty('--hold-duration'); }", idle)

                    # Тестовые нажатия не должны выполнять бизнес-команды: у t1
                    # по-прежнему 20 рейсов и тот же статус приезда.
                    st1 = page.evaluate("""() => ({
                      logs: state.logs.filter(l => l.truckId === 't1').length,
                      arrive: (state.truckStatus.t1 || {}).arriveStatus || null})""")
                    check("S1/%d/без-команды" % width,
                          st1["logs"] == TRIPS and st1["arrive"] == "10:20",
                          "тестовое нажатие выполнило команду: %r" % (st1,))

                    # --- S4 disabled «Погрузка» (t2: не приехал) ---
                    dis = '.truck-card[data-truck-id="t2"] .btn-quick'
                    res, info, buf = pair(dis, "self")
                    print("S4 disabled «Погрузка», ширина %d:" % width)
                    say("disabled (факт, без нормы)", res,
                        " cursor=%s" % (info["cursor"] if info else "?"))
                    check("S4/%d/disabled" % width, info and info["disabled"],
                          "кнопка «Погрузка» у машины без приезда не выключена — ошибка фикстуры")
                    check("S4/%d/курсор" % width, info and info["cursor"] == "not-allowed",
                          "cursor = %r вместо not-allowed" % (info["cursor"] if info else None))
                    check("S4/%d/нажатие-запрещено" % width,
                          info and (info["pointerEvents"] == "none" or info["disabled"]),
                          "выключенная кнопка принимает нажатие (pointer-events=%r)"
                          % (info["pointerEvents"] if info else None))
                    sat = max(res["bg"]) - min(res["bg"]) if res else 0
                    check("S4/%d/серый" % width, sat <= 45,
                          "фон выключенной кнопки не серый: %s (разброс каналов %d)"
                          % (fmt(res["bg"]) if res else "?", sat))
                    check("S4/%d/приглушена" % width, info and abs(info["group"] - 0.6) < 0.01,
                          "прозрачность выключенной кнопки %.2f вместо 0.60"
                          % (info["group"] if info else -1))
                    measured["S4/%d/disabled" % width] = res and res["ratio"]

                    # --- S7 размеры (только на 393) ---
                    if width == 393:
                        q = page.evaluate(MEASURE, quick)
                        a = page.evaluate(MEASURE, idle)
                        got = {"quick": {"w": round(q["rect"]["w"]), "h": round(q["rect"]["h"]),
                                         "font": q["font"]},
                               "idle": {"w": round(a["rect"]["w"]), "h": round(a["rect"]["h"]),
                                        "font": a["font"]},
                               "timer": {"font": a["timer"]["fontSize"]},
                               "label": {"font": a["label"]["fontSize"]}}
                        measured["S7"] = got
                        print("S7 размеры BASE-контроль:", json.dumps(got, ensure_ascii=False))
                        for key in ("quick", "idle"):
                            for prop in ("h", "font"):
                                want = SIZES_BASE[key][prop]
                                check("S7/%s/%s" % (key, prop), want in (0, None) or got[key][prop] == want,
                                      "%s %s = %r вместо BASE %r"
                                      % (key, prop, got[key][prop], want))
                        check("S7/timer/font", got["timer"]["font"] == SIZES_BASE["timer"]["font"],
                              "таймер %r вместо BASE %r"
                              % (got["timer"]["font"], SIZES_BASE["timer"]["font"]))
                        check("S7/label/font", got["label"]["font"] == SIZES_BASE["label"]["font"],
                              "подпись %r вместо BASE %r"
                              % (got["label"]["font"], SIZES_BASE["label"]["font"]))
                        check("S7/quick/w", SIZES_BASE["quick"]["w"] in (0, got["quick"]["w"]),
                              "ширина «Погрузки» %d вместо BASE %d"
                              % (got["quick"]["w"], SIZES_BASE["quick"]["w"]))
                        check("S7/idle/w", SIZES_BASE["idle"]["w"] in (0, got["idle"]["w"]),
                              "ширина «Простоя» %d вместо BASE %d"
                              % (got["idle"]["w"], SIZES_BASE["idle"]["w"]))

                    # --- S8: карточки, прокрутка ---
                    data = page.evaluate(CARDS)
                    check("S8/%d/карточки" % width, data["count"] == TRUCKS,
                          "на линии %d карточек вместо %d (ошибка фикстуры)"
                          % (data["count"], TRUCKS))
                    check("S8/%d/прокрутка" % width, data["scrollWidth"] <= data["innerWidth"] + 1,
                          "горизонтальная прокрутка: scrollWidth %d > innerWidth %d"
                          % (data["scrollWidth"], data["innerWidth"]))
                    boxes = sorted(data["boxes"], key=lambda b: b["t"])
                    overlap = []
                    for i in range(len(boxes) - 1):
                        a, b = boxes[i], boxes[i + 1]
                        if b["t"] < a["b"] and min(a["r"], b["r"]) > max(a["l"], b["l"]):
                            overlap.append([a["id"], b["id"], a["b"] - b["t"]])
                    check("S8/%d/наложения" % width, not overlap,
                          "карточки наезжают друг на друга: %r" % (overlap[:3],))

                # ======================= S3 «Ходка» (не трогаем) ===============
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(150)
                settle()
                cooldown = '.truck-card[data-truck-id="t3"] .btn-arrive'
                freeze("empty")
                info = page.evaluate(MEASURE, cooldown)
                print("S3 «Ходка» admin-can-hold (пункт её не меняет):")
                check("S3/право", info and "admin-can-hold" in info["classes"],
                      "у кнопки «Ходка» нет admin-can-hold при праве line_timer_reset: %r"
                      % (info["classes"] if info else None))
                # Раунд 1, F2: это другая надпись и другое действие — весь CSS
                # должен совпадать с BASE, порог 4,5 к ней не применяется.
                check("S3/цвет", info and info["color"] == HOLDKA_BASE["color"],
                      "цвет «Ходки» %r вместо BASE %r"
                      % (info["color"] if info else None, HOLDKA_BASE["color"]))
                check("S3/фон", info and info["bg"] == HOLDKA_BASE["background"],
                      "фон «Ходки» %r вместо BASE %r"
                      % (info["bg"] if info else None, HOLDKA_BASE["background"]))
                check("S3/прозрачность",
                      info and abs(info["group"] - float(HOLDKA_BASE["opacity"])) < 0.001,
                      "opacity «Ходки» %.3f вместо BASE %s"
                      % (info["group"] if info else -1, HOLDKA_BASE["opacity"]))
                check("S3/отпечаток-фон", info and info["after"]["bg"] == HOLDKA_BASE["afterBg"],
                      "фон отпечатка %r вместо BASE %r"
                      % (info["after"]["bg"] if info else None, HOLDKA_BASE["afterBg"]))
                check("S3/отпечаток-верх", info and info["after"]["top"] == HOLDKA_BASE["afterTop"],
                      "отпечаток начинается с %r вместо BASE %r"
                      % (info["after"]["top"] if info else None, HOLDKA_BASE["afterTop"]))
                check("S3/отпечаток-пуст", info and after_frac(info) < 0.05,
                      "в покое отпечаток уже заполнен на %.2f" % (after_frac(info) if info else -1))
                for part, label in (("timer", "таймер"), ("label", "подпись")):
                    res, info, _ = pair(cooldown, part)
                    say(label + " — наблюдение, без нормы", res)
                    measured["S3/%s/idle" % part] = res and res["ratio"]

                # Настоящее удержание: pointerdown по кнопке ставит admin-holding
                # (reset-hold.js), таймер 60 с не успевает сбросить ходку.
                freeze("full")
                clear_state(cooldown)
                press(cooldown)
                page.wait_for_timeout(250)
                held = page.evaluate("""(sel) => {
                  const el = document.querySelector(sel);
                  const a = getComputedStyle(el, '::after');
                  return {cls: el.className, w: a.width, h: a.height,
                          bh: el.getBoundingClientRect().height};
                }""", cooldown)
                check("S3/удержание-класс", "admin-holding" in held["cls"],
                      "pointerdown не поставил admin-holding: %r" % (held["cls"],))
                print("S3 «Ходка» во время удержания (::after %s×%s):"
                      % (held["w"], held["h"]))
                try:
                    fill_h = float(str(held["h"]).replace("px", ""))
                except ValueError:
                    fill_h = 0.0
                check("S3/отпечаток-высота", abs(fill_h - held["bh"]) < 1.5,
                      "отпечаток высотой %.1f вместо высоты кнопки %.1f — это полоса, а не BASE-заливка"
                      % (fill_h, held["bh"]))
                for part, label in (("timer", "таймер"), ("label", "подпись")):
                    res, info, _ = pair(cooldown, part)
                    say(label + " в удержании — наблюдение", res)
                    measured["S3/%s/holding" % part] = res and res["ratio"]
                buf = shot(cooldown, "s3-admin-holding")
                pur = purple(buf)
                measured["S3/purple"] = round(pur, 1)
                print("  индикатор удержания: фиолетовость %.0f (виден при ≥ 40)" % pur)
                check("S3/индикатор", pur >= 40,
                      "фиолетовый индикатор удержания не виден (фиолетовость %.0f)" % pur)
                release()
                clear_state(cooldown)

                # ======================= S5 погашенная карточка ================
                print("S5 погашенная карточка (.faded):")
                for tid in ("t4", "t5"):
                    st = page.evaluate("""(id) => {
                      const card = document.querySelector('.truck-card[data-truck-id="' + id + '"]');
                      if (!card) return null;
                      const quick = card.querySelector('.btn-quick');
                      const arr = card.querySelector('.btn-arrive');
                      const eff = node => { let o = 1;
                        for (let n = node; n && n.nodeType === 1; n = n.parentElement) {
                          o *= parseFloat(getComputedStyle(n).opacity || '1'); } return o; };
                      return {faded: card.classList.contains('faded'),
                        quick: quick ? {disabled: quick.disabled, opacity: eff(quick),
                          filter: getComputedStyle(quick).filter} : null,
                        arrive: arr ? {cls: arr.className,
                          opacity: eff(arr), filter: getComputedStyle(arr).filter} : null};
                    }""", tid)
                    measured["S5/%s" % tid] = st
                    check("S5/%s/faded" % tid, st and st["faded"],
                          "карточка %s не погашена — ошибка фикстуры" % tid)
                    # Названные действия в погашенной карточке недоступны: у этих
                    # машин нет приезда, поэтому «Погрузка» выключена, а «Простой»
                    # не существует вовсе (вместо него «Приехал»).
                    check("S5/%s/погрузка-недоступна" % tid,
                          st and st["quick"] and st["quick"]["disabled"],
                          "в погашенной карточке «Погрузка» включена")
                    check("S5/%s/простоя-нет" % tid,
                          st and st["arrive"] and "active-arrive" not in st["arrive"]["cls"],
                          "в погашенной карточке есть активный «Простой»")
                    check("S5/%s/не-активна" % tid,
                          st and st["quick"] and st["quick"]["opacity"] <= 0.5
                          and "grayscale" in st["quick"]["filter"],
                          "«Погрузка» в погашенной карточке выглядит активной: opacity %.2f, filter %r"
                          % (st["quick"]["opacity"], st["quick"]["filter"]))
                    print("  %s: «Погрузка» disabled=%r, opacity=%.2f, filter=%s"
                          % (tid, st["quick"]["disabled"], st["quick"]["opacity"],
                             st["quick"]["filter"]))

                # ======================= S6 регрессия ==========================
                print("S6 регрессия:")
                arr = '.truck-card[data-truck-id="t2"] .btn-arrive'
                res, info, _ = pair(arr, "self")
                say("«Приехал»", res)
                measured["S6/arrive"] = res and res["ratio"]
                check("S6/приехал", res and res["ratio"] >= MIN_TEXT,
                      "контраст «Приехал» %.2f < %.1f" % (res["ratio"] if res else 0, MIN_TEXT))

                ttn = '.truck-card[data-truck-id="t5"] .btn-ttn.active-ttn'
                info = page.evaluate(MEASURE, ttn)
                buf = shot(ttn, "s6-active-ttn")
                bg = bg_color(buf)
                stroke = (255, 255, 255)   # цвет контура значка ТТН (core/35-line-icons.js)
                r_ttn = contrast(stroke, bg)
                print("  «ТТН забрана»: контур #fff на фоне %s = %.2f:1" % (fmt(bg), r_ttn))
                measured["S6/ttn"] = r_ttn
                check("S6/ттн", "active-ttn" in (info["classes"] if info else ""),
                      "у машины с ТТН нет активного состояния кнопки")
                check("S6/ттн-контраст", r_ttn >= MIN_TEXT,
                      "контраст значка ТТН %.2f < %.1f" % (r_ttn, MIN_TEXT))

                nr = '.truck-card[data-truck-id="t4"] .btn-no-return.active-no-return'
                info = page.evaluate(MEASURE, nr)
                buf = shot(nr, "s6-active-no-return")
                bg = bg_color(buf)
                hi, _ = extremes(buf)
                r_nr = contrast(hi, bg)   # самая светлая часть значка (кузов самосвала)
                print("  «больше не приедет»: светлая часть значка %s на фоне %s = %.2f:1"
                      % (fmt(hi), fmt(bg), r_nr))
                measured["S6/noReturn"] = r_nr
                check("S6/не-приедет", "active-no-return" in (info["classes"] if info else ""),
                      "у машины «больше не приедет» нет активного состояния кнопки")
                check("S6/не-приедет-контраст", r_nr >= MIN_TEXT,
                      "контраст значка «не приедет» %.2f < %.1f" % (r_nr, MIN_TEXT))

                # ============ S9 «приехал + больше не приедет» ==================
                # Живой путь `.arrived.faded`: «Погрузка» и «Простой» включены
                # (раунд 1, F3). Кнопки не должны быть погашены, контраст ≥ 4,5.
                print("S9 «приехал + больше не приедет» (.arrived.faded, кнопки включены):")
                t7card = '.truck-card[data-truck-id="t7"]'
                q7 = t7card + ' .btn-quick'
                i7 = t7card + ' .btn-arrive.active-arrive'
                page.set_viewport_size({"width": 393, "height": 852})
                page.locator(t7card).scroll_into_view_if_needed()
                page.wait_for_timeout(200)
                cls7 = page.evaluate("""(sel) => { const c = document.querySelector(sel);
                  return {cls: c.className, faded: c.classList.contains('faded'),
                          arrived: c.classList.contains('arrived')}; }""", t7card)
                measured["S9/card"] = cls7
                check("S9/карточка", cls7["faded"] and cls7["arrived"],
                      "карточка t7 не .arrived.faded — ошибка фикстуры: %r" % (cls7,))
                qi = page.evaluate(MEASURE, q7)
                ii = page.evaluate(MEASURE, i7)
                check("S9/погрузка-включена", qi and not qi["disabled"],
                      "в .arrived.faded «Погрузка» выключена — ошибка фикстуры")
                check("S9/простой-включён", ii and not ii["disabled"],
                      "в .arrived.faded «Простой» выключен — ошибка фикстуры")
                check("S9/погрузка-не-погашена",
                      qi and qi["group"] >= 0.999 and "grayscale" not in (qi["filter"] or ""),
                      "«Погрузка» в .arrived.faded погашена: opacity %.2f, filter %r"
                      % (qi["group"] if qi else -1, qi["filter"] if qi else None))
                check("S9/простой-не-погашен",
                      ii and ii["group"] >= 0.999 and "grayscale" not in (ii["filter"] or ""),
                      "«Простой» в .arrived.faded погашен: opacity %.2f, filter %r"
                      % (ii["group"] if ii else -1, ii["filter"] if ii else None))

                freeze("empty")
                clear_state(q7)
                res, _, _ = pair(q7, "self")
                say("погрузка", res)
                measured["S9/quick/normal"] = res and res["ratio"]
                check("S9/погрузка/обычное", res and res["ratio"] >= MIN_TEXT,
                      "контраст %.2f < %.1f" % (res["ratio"] if res else 0, MIN_TEXT))

                press(q7)
                res, info, _ = pair(q7, "self")
                say("погрузка :active", res)
                measured["S9/quick/active"] = res and res["ratio"]
                check("S9/погрузка/:active", res and res["ratio"] >= MIN_TEXT,
                      "контраст %.2f < %.1f" % (res["ratio"] if res else 0, MIN_TEXT))
                check_state("S9/погрузка/:active", info, group=0.92, after="empty")
                release()

                freeze("full")
                clear_state(q7)
                page.evaluate("""(sel) => {
                  const el = document.querySelector(sel);
                  el.style.setProperty('--hold-duration', '0s');
                  el.classList.add('holding');
                }""", q7)
                page.wait_for_timeout(120)
                res, info, _ = pair(q7, "self")
                say("погрузка holding", res)
                measured["S9/quick/holding"] = res and res["ratio"]
                check("S9/погрузка/holding", res and res["ratio"] >= MIN_TEXT,
                      "контраст %.2f < %.1f" % (res["ratio"] if res else 0, MIN_TEXT))
                check_state("S9/погрузка/holding", info, group=1.0,
                            holding=True, after="full")

                press(q7)
                res, info, _ = pair(q7, "self")
                say("погрузка active+holding", res)
                measured["S9/quick/active-holding"] = res and res["ratio"]
                check("S9/погрузка/active+holding", res and res["ratio"] >= MIN_TEXT,
                      "контраст %.2f < %.1f" % (res["ratio"] if res else 0, MIN_TEXT))
                check_state("S9/погрузка/active+holding", info, group=0.92,
                            holding=True, after="full")
                release()
                clear_state(q7)
                page.evaluate("(sel) => { document.querySelector(sel).style.removeProperty('--hold-duration'); }", q7)

                freeze("empty")
                clear_state(i7)
                for part, label in (("timer", "таймер"), ("label", "подпись")):
                    res, _, _ = pair(i7, part)
                    say("простой " + label, res)
                    measured["S9/idle/%s/normal" % part] = res and res["ratio"]
                    check("S9/простой/%s/обычное" % label, res and res["ratio"] >= MIN_TEXT,
                          "контраст %.2f < %.1f" % (res["ratio"] if res else 0, MIN_TEXT))

                press(i7)
                for part, label in (("timer", "таймер :active"), ("label", "подпись :active")):
                    res, info, _ = pair(i7, part)
                    say("простой " + label, res)
                    measured["S9/idle/%s/active" % part] = res and res["ratio"]
                    check("S9/простой/%s/:active" % label, res and res["ratio"] >= MIN_TEXT,
                          "контраст %.2f < %.1f" % (res["ratio"] if res else 0, MIN_TEXT))
                check_state("S9/простой/:active", info, group=0.92, after="empty")
                release()

                freeze("full")
                clear_state(i7)
                page.evaluate("""(sel) => {
                  const el = document.querySelector(sel);
                  el.style.setProperty('--hold-duration', '0s');
                  el.classList.add('holding');
                }""", i7)
                page.wait_for_timeout(120)
                for part, label in (("timer", "таймер holding"), ("label", "подпись holding")):
                    res, info, _ = pair(i7, part)
                    say("простой " + label, res)
                    measured["S9/idle/%s/holding" % part] = res and res["ratio"]
                    check("S9/простой/%s/holding" % label, res and res["ratio"] >= MIN_TEXT,
                          "контраст %.2f < %.1f" % (res["ratio"] if res else 0, MIN_TEXT))
                check_state("S9/простой/holding", info, group=1.0,
                            holding=True, after="full")

                press(i7)
                for part, label in (("timer", "таймер active+holding"),
                                    ("label", "подпись active+holding")):
                    res, info, _ = pair(i7, part)
                    say("простой " + label, res)
                    measured["S9/idle/%s/active-holding" % part] = res and res["ratio"]
                    check("S9/простой/%s/active+holding" % label,
                          res and res["ratio"] >= MIN_TEXT,
                          "контраст %.2f < %.1f" % (res["ratio"] if res else 0, MIN_TEXT))
                check_state("S9/простой/active+holding", info, group=0.92,
                            holding=True, after="full")
                release()
                clear_state(i7)
                page.evaluate("(sel) => { document.querySelector(sel).style.removeProperty('--hold-duration'); }", i7)

                # ============ S10 вне карточки: общий .btn-quick не тронут ======
                print("S10 общий .btn-quick вне карточки (shell.html):")
                outside = page.evaluate("""() => {
                  const ids = ['startShiftBtn', 'saveTruckBtn', 'saveObjectBtn',
                               'addUserBtn', 'chatSend'];
                  return ids.map(id => { const b = document.getElementById(id);
                    if (!b) return null;
                    return {id, cls: b.className,
                      color: getComputedStyle(b).color,
                      after: getComputedStyle(b, '::after').backgroundColor}; })
                    .filter(Boolean);
                }""")
                measured["S10"] = outside
                check("S10/найдены", len(outside) >= 2,
                      "не найдено кнопок вне карточки для сверки: %r" % (outside,))
                for o in outside:
                    check("S10/%s/цвет" % o["id"], o["color"] == OUTSIDE_BASE["color"],
                          "цвет %s = %r вместо BASE %r"
                          % (o["id"], o["color"], OUTSIDE_BASE["color"]))
                    check("S10/%s/отпечаток" % o["id"], o["after"] == OUTSIDE_BASE["afterBg"],
                          "отпечаток %s = %r вместо BASE %r"
                          % (o["id"], o["after"], OUTSIDE_BASE["afterBg"]))
                print("  сверено кнопок: %d — цвет и ::after как на BASE" % len(outside))

                # ======================= S8: ошибки и сеть =====================
                check("S8/pageerror", not errors, "ошибки страницы: %r" % (errors[:3],))
                check("S8/сеть", not external_boot and not external,
                      "запросы наружу: %r" % ((external_boot + external)[:3],))
            finally:
                browser.close()
    finally:
        server.shutdown()

    print()
    print("ИЗМЕРЕНО:", json.dumps(measured, ensure_ascii=False, default=str))
    print()
    if failures:
        print("ПРОВАЛ: %d" % len(failures))
        for f in failures:
            print("  -", f)
        return 1
    print("ИТОГ: OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
