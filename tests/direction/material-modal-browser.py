#!/usr/bin/env python3
"""Chromium-регрессия: окно шестерёнки — материал, направление, охват.

Проверяется на настоящей странице канала, 393×852:
  1) в окне есть материал по умолчанию с названием из Табеля, направление и охват;
  2) «+ Материал» открывает поле, введённое название уходит в команду;
  3) сохранение кладёт в журнал одну команду direction с направлением, материалом
     и охватом;
  4) окно компактное: помещается на экран телефона, чипы и кнопки не ниже 34 px.
"""
import http.server
import json
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]

FIX = """(() => {
  hasPermission=()=>true; hasTabAccess=()=>true; permissionsLoaded=true;
  currentUid='u1'; currentEmail='e@test';
  document.body.setAttribute('data-perms-ready','1');
  window.__directionMaterialName=()=>'Пушкин АБЗ-1';
  const overlay=document.getElementById('authOverlay'); if(overlay) overlay.style.display='none';
  state.shift={id:'s',objectId:'o',objectName:'Объект',startDate:'29.11.2026'};
  state.trucks=[{id:'t1',brand:'Мерседес',number:'к670хм199',defaultVol:12,isGAI:false}];
  state.logs=[{id:'l1',truckId:'t1',truckName:'Мерседес',volume:12,timeStr:'10:00',
    timestamp:Date.now()-3600000,shiftId:'s',createdBy:'П',createdByEmail:'e',
    destination:{mode:'default'},material:'Обочина'}];
  state.truckStatus={t1:{onLine:true,shiftId:'s',cycleRevision:2,ttnRevision:0}};
  offlineRemoteStatuses={t1:{...state.truckStatus.t1}};
  offlineRemoteLogs=[...state.logs];
  localStorage.removeItem(offlineJournalKey());
  document.querySelectorAll('.container').forEach(x=>x.style.display='block');
  document.querySelectorAll('.tab-content').forEach(x=>x.classList.remove('active'));
  const tab=document.getElementById('tab-line');
  if(tab){tab.classList.add('active');tab.style.display='block';
    document.querySelectorAll('.tab-content').forEach(x=>{if(x!==tab)x.style.display='none';});}
  renderLine();
  return true;
})()"""

MEASURE = """() => {
  const card=document.querySelector('.dir-overlay .dir-card');
  if(!card) return {missing:true};
  const box=card.getBoundingClientRect();
  const chip=card.querySelector('.dir-chip');
  return {
    cardHeight: Math.round(box.height),
    viewportHeight: window.innerHeight,
    scrolls: card.scrollHeight > card.clientHeight + 1,
    chipHeight: chip ? Math.round(chip.getBoundingClientRect().height) : 0,
    chipTexts: [...card.querySelectorAll('.dir-chip')].map(c=>c.textContent.trim()),
    actionHeights: [...card.querySelectorAll('.dir-actions .btn')].map(b=>Math.round(b.getBoundingClientRect().height)),
    titles: [...card.querySelectorAll('.dir-section-title')].map(t=>t.textContent.trim()),
    subtitle: (card.querySelector('.tp-sub')||{}).textContent||''
  };
}"""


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
                context = browser.new_context(viewport={"width": 393, "height": 852},
                                              device_scale_factor=3, service_workers="block")
                page = context.new_page()
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.goto(f"http://127.0.0.1:{server.server_port}/index.html",
                          wait_until="domcontentloaded")
                page.wait_for_timeout(2500)
                page.evaluate(FIX)
                page.wait_for_timeout(500)
                page.locator('.truck-card[data-truck-id="t1"] .truck-gear-btn').click()
                page.wait_for_timeout(400)
                view = page.evaluate(MEASURE)
                if view.get("missing"):
                    failures.append("окно шестерёнки не открылось")
                else:
                    if view["titles"] != ["Материал", "Направление", "Охват"]:
                        failures.append("разделы окна: " + repr(view["titles"]))
                    if "По умолчанию (Пушкин АБЗ-1)" not in view["chipTexts"]:
                        failures.append("нет материала по умолчанию: " + repr(view["chipTexts"]))
                    if "Обочина" not in view["chipTexts"]:
                        failures.append("нет материала рейса: " + repr(view["chipTexts"]))
                    if "Все следующие" not in view["chipTexts"]:
                        failures.append("нет охвата «Все следующие»: " + repr(view["chipTexts"]))
                    # У машины нет плана: материал рейса не равен плану, поэтому
                    # «сейчас» — материал по умолчанию без повтора направления.
                    if view["subtitle"] != "Мерседес к670хм199 · сейчас: По умолчанию (Пушкин АБЗ-1)":
                        failures.append("подзаголовок окна: " + repr(view["subtitle"]))
                    if view["cardHeight"] > view["viewportHeight"] - 16:
                        failures.append("окно выше экрана: " + repr(view["cardHeight"]))
                    if view["scrolls"]:
                        failures.append("окно прокручивается в обычном состоянии")
                    if view["chipHeight"] < 34:
                        failures.append("чип ниже 34 px: " + repr(view["chipHeight"]))
                    if any(h < 38 for h in view["actionHeights"]):
                        failures.append("кнопка ниже 38 px: " + repr(view["actionHeights"]))

                # «+ Материал» → ввод названия → сохранение.
                page.locator('.dir-overlay [data-dir="add-material"]').click()
                page.wait_for_timeout(200)
                page.fill('.dir-overlay [data-dir="material"]', 'Песок карьерный')
                page.locator('.dir-overlay [data-dir-mode="object"]').click()
                page.wait_for_timeout(200)
                page.fill('.dir-overlay [data-dir="label"]', 'Новгородский пр.')
                page.locator('.dir-overlay [data-dir-scope="today"]').click()
                page.wait_for_timeout(200)
                filled = page.evaluate(MEASURE)
                if filled["cardHeight"] > filled["viewportHeight"] - 16:
                    failures.append("заполненное окно выше экрана: " + repr(filled["cardHeight"]))
                page.locator('.dir-overlay [data-dir="save"]').click()
                page.wait_for_timeout(500)
                # Охват «Все за сегодня» и уже сделанный рейс → сначала предупреждение
                # со списком рейсов, окно настройки не закрывается.
                warn = page.evaluate("""() => {
                  const card=document.querySelector('.pcm-overlay .pcm-card');
                  if(!card) return {missing:true};
                  return {
                    title:(card.querySelector('.pcm-title')||{}).textContent||'',
                    text:(card.querySelector('.pcm-message')||{}).textContent||'',
                    trips:[...card.querySelectorAll('.dir-warn-trip')].map(x=>x.textContent.trim()),
                    confirm:(card.querySelector('.pcm-btn-confirm')||{}).textContent||''
                  };
                }""")
                if warn.get("missing"):
                    failures.append("нет предупреждения о смене у уже сделанных рейсов")
                else:
                    if warn["title"] != "Изменить уже сделанные рейсы?":
                        failures.append("заголовок предупреждения: " + repr(warn["title"]))
                    if len(warn["trips"]) != 1:
                        failures.append("в предупреждении не один рейс: " + repr(warn["trips"]))
                    if "Материал:" not in warn["text"] or "Направление:" not in warn["text"]:
                        failures.append("в предупреждении нет материала и направления")
                    if "Вы точно уверены" not in warn["text"]:
                        failures.append("нет вопроса «Вы точно уверены»")
                    if warn["confirm"] != "Да, изменить все":
                        failures.append("подпись подтверждения: " + repr(warn["confirm"]))
                if not page.evaluate("() => !!document.querySelector('.dir-overlay')"):
                    failures.append("окно настройки закрылось до подтверждения")
                page.locator('.pcm-overlay .pcm-btn-confirm').click()
                page.wait_for_timeout(700)
                journal = page.evaluate("() => offlineJournalRead()")
                ops = [op for op in journal if op.get("type") == "direction"]
                if len(ops) != 1:
                    failures.append("в журнале не одна команда направления: " + repr(len(ops)))
                else:
                    op = ops[0]
                    if op.get("material") != "Песок карьерный":
                        failures.append("материал не ушёл: " + repr(op.get("material")))
                    if (op.get("direction") or {}).get("label") != "Новгородский пр.":
                        failures.append("направление не ушло: " + repr(op.get("direction")))
                    if op.get("scope") != "today":
                        failures.append("охват не ушёл: " + repr(op.get("scope")))
                    if not page.evaluate("() => !document.querySelector('.dir-overlay')"):
                        failures.append("окно не закрылось после сохранения")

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
