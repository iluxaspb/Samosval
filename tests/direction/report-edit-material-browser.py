#!/usr/bin/env python3
"""Chromium-регрессия: материал рейса в окне «Редактировать рейс».

Проверяется без сервера, на настоящей странице канала:
  1) в окне правки есть материал рейса и те же подписи, что в шестерёнке
     («По умолчанию (<материал смены>)», «По месту», «Другой объект»);
  2) сохранение отправляет в report.update и направление, и материал;
  3) CAS-версия рейса (expected) содержит материал — иначе сервер ответит
     409 report-changed на рейс с материалом;
  4) «+ Материал» открывает поле ввода и отправляет введённое название;
  5) аудит 106, п.21: органы окна правки рейса — чипы и поля ввода — не ниже
     44 px, а поле «Другой объект» после прокрутки целиком видно, держит фокус
     и принимает ввод.

Режимы (как у соседних браузерных проверок):
  * --source (по умолчанию; этот режим запускает workflow
    `working-test-browser-acceptance.yml` — в CI сборки нет) — страница канала,
    но модуль `features/direction-ui.js` подставлен из текущего исходника, а
    `styles/style-04.css` — на место первого блока стилей (сборки нет).
  * --built — собранная страница как есть; это локальный обязательный гейт
    после штатной сборки кандидата (вместе с `tools/verify-working-test.py`).
    До пересборки режим честно красный: порог 44 px есть только в исходниках.
"""
import argparse
import http.server
import json
import re
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "working-test"
SOURCE = APP / "source"
PAGE_PATH = "/index-working-test.html"


def source_page():
    """Страница с direction-ui и style-04 из исходников (без сборки).

    Стили: если первый блок `<style>` побайтно совпадает со
    `styles/style-04.css`, заменяется его содержимое в том же месте; иначе копия
    вставляется сразу после первого блока. В конец `<head>` не вставляем — там
    копия перебила бы по порядку более поздние правила (цвет номера версии).
    """
    html = (ROOT / "index-working-test.html").read_text()
    tag = re.search(
        r'<script[^>]*src="\./working-test/build/[0-9a-f]+/direction-ui\.js"[^>]*></script>',
        html)
    if not tag:
        raise SystemExit("в index-working-test.html не найден тег модуля direction-ui")
    body = (SOURCE / "features/direction-ui.js").read_text()
    if "</script" in body:
        raise SystemExit("в исходнике direction-ui есть '</script' — inline-подмена невозможна")
    html = html.replace(tag.group(0), "<script>\n" + body + "\n</script>")

    css = (SOURCE / "styles/style-04.css").read_text()
    if "</style" in css:
        raise SystemExit("в исходнике style-04.css есть '</style' — inline-подмена невозможна")
    first = html.find("<style")
    close = html.find("</style>", first)
    if first < 0 or close < 0:
        raise SystemExit("в index-working-test.html нет первого блока стилей")
    inner = html[html.find(">", first) + 1:close]
    if inner.strip() == css.strip():
        return html[:html.find(">", first) + 1] + "\n" + css + "\n" + html[close:]
    return (html[:close + len("</style>")] + '\n  <style id="source-style-04">\n'
            + css + "\n  </style>" + html[close + len("</style>"):])

FIX = """(() => {
  hasPermission=()=>true; hasTabAccess=()=>true; permissionsLoaded=true;
  document.body.setAttribute('data-perms-ready','1');
  window.__directionMaterialName=()=>'Пушкин АБЗ-1';
  const overlay=document.getElementById('authOverlay'); if(overlay) overlay.style.display='none';
  state.shift={id:'s',objectId:'o',objectName:'Объект',startDate:'29.11.2026'};
  state.trucks=[{id:'t1',brand:'КАМАЗ',number:'А001АА77',defaultVol:12,isGAI:false}];
  state.logs=[
    {id:'l1',truckId:'t1',truckName:'КАМАЗ А001АА77',volume:12,timeStr:'10:00',
     timestamp:Date.now()-3600000,shiftId:'s',createdBy:'П',createdByEmail:'e',
     comment:'',destination:{mode:'local'},material:'Обочина'},
    {id:'l2',truckId:'t1',truckName:'КАМАЗ А001АА77',volume:12,timeStr:'11:00',
     timestamp:Date.now()-1800000,shiftId:'s',createdBy:'П',createdByEmail:'e',
     comment:'',destination:{mode:'default'}}
  ];
  state.truckStatus={t1:{onLine:true,shiftId:'s',arriveStatus:'09:00',
    arriveTimestamp:Date.now()-7200000,cycleRevision:2,ttnRevision:0}};
  window.__sent=[];
  window.nasBusinessCommand=async(kind,id,payload)=>{window.__sent.push({kind,id,payload});return {outcome:'confirmed'};};
  window.nasRefreshLine=async()=>{};
  window.refreshNasGames=async()=>{};
  window.refreshNasAuxiliary=async()=>{};
  return true;
})()"""

READ = """() => {
  const group=document.getElementById('editLogDirectionGroup');
  if(!group) return {missing:true};
  const card=document.querySelector('#editLogModal .modal-content');
  const body=card&&card.querySelector('.modal-body');
  const heights=sel=>[...group.querySelectorAll(sel)].filter(el=>el.getClientRects().length)
    .map(el=>Math.round(el.getBoundingClientRect().height));
  return {
    labels: [...group.querySelectorAll('[data-edit-material], [data-edit-dest]')].map(b=>b.textContent.trim()),
    activeMaterial: (group.querySelector('[data-edit-material].active')||{}).textContent||null,
    activeDest: (group.querySelector('[data-edit-dest].active')||{}).textContent||null,
    materialValue: (group.querySelector('#editLogMaterial')||{}).value||'',
    materialHidden: !!(group.querySelector('#editLogMaterial')||{}).hidden,
    destHidden: !!(group.querySelector('#editLogDestinationLabel')||{}).hidden,
    chipHeight: (group.querySelector('.dir-chip')||{getBoundingClientRect:()=>({height:0})}).getBoundingClientRect().height,
    chips: heights('.dir-chip'),
    inputs: heights('.dir-label-input'),
    cardHeight: card?Math.round(card.getBoundingClientRect().height):0,
    viewportHeight: window.innerHeight,
    bodyClient: body?Math.round(body.clientHeight):0,
    bodyScroll: body?Math.round(body.scrollHeight):0
  };
}"""

# Поле «Другой объект»: состояние внутри прокручиваемого `.modal-body`. Замер
# только читает геометрию и `scrollTop`; прокрутку выполняет сам диалог при
# раскрытии поля (разрешено владельцем), тест проверяет результат сразу.
OBJECT_STATE = """() => {
  const card=document.querySelector('#editLogModal .modal-content');
  const body=card&&card.querySelector('.modal-body');
  const el=document.getElementById('editLogDestinationLabel');
  if(!body||!el) return {missing:true};
  const br=body.getBoundingClientRect(), r=el.getBoundingClientRect();
  return {scrollTop:Math.round(body.scrollTop),
    scrollMax:Math.round(body.scrollHeight-body.clientHeight),
    bodyClient:Math.round(body.clientHeight), bodyScroll:Math.round(body.scrollHeight),
    fullyVisible: r.top>=br.top-1 && r.bottom<=br.bottom+1,
    visibleHeight: Math.max(0, Math.round(Math.min(r.bottom,br.bottom)-Math.max(r.top,br.top))),
    fieldHeight: Math.round(r.height),
    fieldTop:Math.round(r.top), fieldBottom:Math.round(r.bottom),
    bodyTop:Math.round(br.top), bodyBottom:Math.round(br.bottom),
    bodyX:Math.round(br.left+br.width/2), bodyY:Math.round(br.top+br.height/2)};
}"""


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--source", action="store_true",
                        help="подставить direction-ui и style-04 из исходников (по умолчанию)")
    parser.add_argument("--built", action="store_true",
                        help="собранная страница как есть")
    args = parser.parse_args()
    override = None if args.built else source_page()

    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

        def do_GET(self):
            path, _, query = self.path.partition("?")
            if override is not None and path == PAGE_PATH and "src=1" in query:
                body = override.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            super().do_GET()

    page_url = PAGE_PATH
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    failures = []
    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(headless=True, chromium_sandbox=False)
            try:
                context = browser.new_context(viewport={"width": 393, "height": 852},
                                              device_scale_factor=3, service_workers="block")
                page = context.new_page()
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.goto(f"http://127.0.0.1:{server.server_port}{PAGE_PATH}"
                          + ("" if override is None else "?src=1"),
                          wait_until="domcontentloaded")
                page.wait_for_timeout(2500)
                page.evaluate(FIX)
                page.evaluate("() => openEditLog('l1')")
                page.wait_for_timeout(400)
                view = page.evaluate(READ)
                if view.get("missing"):
                    failures.append("в окне правки нет полей материала и направления")
                else:
                    if "По умолчанию (Пушкин АБЗ-1)" not in view["labels"]:
                        failures.append("нет подписи материала по умолчанию: " + repr(view["labels"]))
                    if "Обочина" not in view["labels"]:
                        failures.append("нет материала рейса в списке: " + repr(view["labels"]))
                    if view["activeMaterial"] != "Обочина":
                        failures.append("материал рейса не выбран: " + repr(view["activeMaterial"]))
                    if view["activeDest"] != "По месту":
                        failures.append("направление рейса не выбрано: " + repr(view["activeDest"]))
                    if not view["materialHidden"]:
                        failures.append("поле материала показано без «+ Материал»")
                    # Аудит 106, п.21: органы окна правки рейса — от 44 px.
                    # Порог поднят с 32: раньше он пропускал чип 36 px.
                    if not view["chips"] or min(view["chips"]) < 44:
                        failures.append("чип окна правки ниже 44 px: " + repr(view["chips"]))
                    if view["inputs"]:
                        failures.append("скрытые поля ввода посчитаны видимыми: "
                                        + repr(view["inputs"]))

                # 1. Сохранение объёма не должно терять материал и направление.
                page.fill("#editLogVolume", "18")
                page.evaluate("() => saveLogEdit()")
                page.wait_for_timeout(600)
                sent = page.evaluate("() => window.__sent")
                if len(sent) != 1:
                    failures.append("правка рейса не отправила команду: " + repr(sent))
                else:
                    payload = sent[0]["payload"]
                    if sent[0]["kind"] != "report":
                        failures.append("не report-команда: " + repr(sent[0]["kind"]))
                    data = payload.get("data") or {}
                    if data.get("volume") != 18:
                        failures.append("объём не ушёл: " + repr(data.get("volume")))
                    if (data.get("material") or "") != "Обочина":
                        failures.append("материал рейса не ушёл: " + repr(data.get("material")))
                    if (data.get("destination") or {}).get("mode") != "local":
                        failures.append("направление рейса не ушло: " + repr(data.get("destination")))
                    expected = payload.get("expected") or {}
                    if expected.get("material") != "Обочина":
                        failures.append("CAS-версия без материала: " + repr(expected.get("material")))
                    if (expected.get("destination") or {}).get("mode") != "local":
                        failures.append("CAS-версия без направления: " + repr(expected.get("destination")))

                # 2. «+ Материал» открывает поле и отправляет введённое название.
                page.evaluate("() => { window.__sent=[]; openEditLog('l1'); }")
                page.wait_for_timeout(300)
                page.locator('#editLogDirectionGroup [data-edit="add-material"]').click()
                page.wait_for_timeout(200)
                page.fill("#editLogMaterial", "Песок карьерный")
                page.evaluate("() => saveLogEdit()")
                page.wait_for_timeout(600)
                sent = page.evaluate("() => window.__sent")
                if not sent:
                    failures.append("введённый материал не отправлен")
                elif (sent[0]["payload"].get("data") or {}).get("material") != "Песок карьерный":
                    failures.append("введённый материал потерян: "
                                    + repr((sent[0]["payload"].get("data") or {}).get("material")))

                # 3. Материал по умолчанию — пустая строка, а не название.
                page.evaluate("() => { window.__sent=[]; openEditLog('l2'); }")
                page.wait_for_timeout(300)
                page.locator('#editLogDirectionGroup [data-edit-material=""]').click()
                page.wait_for_timeout(200)
                page.evaluate("() => saveLogEdit()")
                page.wait_for_timeout(600)
                sent = page.evaluate("() => window.__sent")
                if not sent:
                    failures.append("сохранение без материала не отправилось")
                elif (sent[0]["payload"].get("data") or {}).get("material") != "":
                    failures.append("материал по умолчанию ушёл не пустым: "
                                    + repr((sent[0]["payload"].get("data") or {}).get("material")))

                # 4. Аудит 106, п.21: реальное окно правки рейса — поля ввода
                # от 44 px, а выбранное «Другой объект» сразу оказывается
                # целиком в видимой части прокручиваемого тела окна (автопрокрутка
                # по разрешению владельца). Проверка на невысоком экране 393×640,
                # где поле без прокрутки не помещается. Рост окна пишется
                # фактическими scrollHeight/clientHeight/scrollTop.
                page.set_viewport_size({"width": 393, "height": 640})
                page.wait_for_timeout(150)
                page.evaluate("() => { window.__sent=[]; openEditLog('l1'); }")
                page.wait_for_timeout(300)
                before = page.evaluate(OBJECT_STATE)
                page.locator('#editLogDirectionGroup [data-edit="add-material"]').click()
                page.wait_for_timeout(150)
                page.locator('#editLogDirectionGroup [data-edit-dest="object"]').click()
                page.wait_for_timeout(200)
                expanded = page.evaluate(READ)
                if expanded.get("missing"):
                    failures.append("после раскрытия окно правки потеряло поля")
                else:
                    if len(expanded["inputs"]) < 2 or min(expanded["inputs"]) < 44:
                        failures.append("поле ввода окна правки ниже 44 px: "
                                        + repr(expanded["inputs"]))
                    if expanded["destHidden"]:
                        failures.append("«Другой объект» не раскрыл поле названия объекта")
                    if expanded["cardHeight"] > expanded["viewportHeight"] - 16:
                        failures.append("окно правки выше экрана: %r при %r"
                                        % (expanded["cardHeight"], expanded["viewportHeight"]))
                # Сразу после выбора, без всякой ручной прокрутки: поле должно
                # быть видно целиком, а окно — само подкрутиться вниз.
                field = page.evaluate(OBJECT_STATE)
                if field.get("missing"):
                    failures.append("поле «Другой объект» не найдено после раскрытия")
                else:
                    if not field["fullyVisible"]:
                        failures.append("после выбора «Другой объект» поле не видно целиком "
                                        "без ручной прокрутки: поле %r..%r, окно %r..%r, "
                                        "видно %r из %r px, прокрутка %r из %r"
                                        % (field["fieldTop"], field["fieldBottom"],
                                           field["bodyTop"], field["bodyBottom"],
                                           field["visibleHeight"], field["fieldHeight"],
                                           field["scrollTop"], field["scrollMax"]))
                    if field["scrollMax"] > 0 and field["scrollTop"] <= 0:
                        failures.append("автопрокрутка не сработала: поле было за краем "
                                        "(scrollMax %r), scrollTop остался %r"
                                        % (field["scrollMax"], field["scrollTop"]))
                    if not before.get("missing") and field["scrollTop"] < before["scrollTop"]:
                        failures.append("автопрокрутка увела окно вверх: было %r, стало %r"
                                        % (before["scrollTop"], field["scrollTop"]))
                # Ввод — как у человека: щелчок по полю и набор с клавиатуры.
                page.click("#editLogDestinationLabel")
                page.keyboard.type("Новгородский пр.")
                page.wait_for_timeout(150)
                typed = page.evaluate("() => ({value: document.getElementById('editLogDestinationLabel').value,"
                                      " focused: document.activeElement && document.activeElement.id})")
                if typed["value"] != "Новгородский пр.":
                    failures.append("поле «Другой объект» не приняло ввод: " + repr(typed))
                if typed["focused"] != "editLogDestinationLabel":
                    failures.append("после щелчка по полю «Другой объект» фокус ушёл: " + repr(typed))
                print("ОКНО ПРАВКИ: %r px (экран %r), тело %r/%r, чипы %r, поля %r, "
                      "автопрокрутка scrollTop %r→%r из %r, поле целиком видно %r (%r из %r px)"
                      % (expanded.get("cardHeight"), expanded.get("viewportHeight"),
                         expanded.get("bodyClient"), expanded.get("bodyScroll"),
                         expanded.get("chips"), expanded.get("inputs"),
                         before.get("scrollTop"), field.get("scrollTop"),
                         field.get("scrollMax"), field.get("fullyVisible"),
                         field.get("visibleHeight"), field.get("fieldHeight")))
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(120)

                if errors:
                    failures.append("pageerror: " + repr(errors[:3]))
            finally:
                browser.close()
    finally:
        server.shutdown()

    for problem in failures:
        print("ПРОВАЛ:", problem)
    print("ИТОГ:", "OK" if not failures else f"{len(failures)} провалов")
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
