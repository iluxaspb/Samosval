#!/usr/bin/env python3
"""Chromium-регрессия: предупреждение при смене материала с охватом «Все за сегодня».

Проверяется на настоящей странице канала, 393×852 (решение владельца 30.11.2026):
  1) у самосвала уже есть рейс, выбран охват «Все за сегодня» → при сохранении
     появляется предупреждение со списком рейсов и строками «Материал»/«Направление»;
  2) «Отмена» ничего не сохраняет и не закрывает окно настройки;
  3) «Да, изменить все» сохраняет одну команду direction с охватом today;
  4) у машины без рейсов предупреждения нет.
"""
import http.server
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
  state.trucks=[
    {id:'t1',brand:'Мерседес',number:'к670хм199',defaultVol:12,isGAI:false},
    {id:'t2',brand:'КАМАЗ',number:'е456кх178',defaultVol:12,isGAI:false}
  ];
  const now=Date.now();
  state.logs=[
    {id:'l1',truckId:'t1',truckName:'Мерседес',volume:12,timeStr:'09:40',
     timestamp:now-5400000,shiftId:'s',createdBy:'П',createdByEmail:'e',
     destination:{mode:'object',label:'Восток'},material:'Гранулят'},
    {id:'l2',truckId:'t1',truckName:'Мерседес',volume:12,timeStr:'10:25',
     timestamp:now-3600000,shiftId:'s',createdBy:'П',createdByEmail:'e',
     destination:{mode:'object',label:'Восток'},material:'Гранулят'}
  ];
  state.truckStatus={
    t1:{onLine:true,shiftId:'s',cycleRevision:2,ttnRevision:0},
    t2:{onLine:true,shiftId:'s',cycleRevision:0,ttnRevision:0}
  };
  offlineRemoteStatuses={t1:{...state.truckStatus.t1},t2:{...state.truckStatus.t2}};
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

WARN = """() => {
  const card=document.querySelector('.pcm-overlay .pcm-card');
  if(!card) return {missing:true};
  return {
    title:(card.querySelector('.pcm-title')||{}).textContent||'',
    text:(card.querySelector('.pcm-message')||{}).textContent||'',
    trips:[...card.querySelectorAll('.dir-change-trips li')].map(x=>x.textContent.trim()),
    confirm:(card.querySelector('.pcm-btn-confirm')||{}).textContent||'',
    cancel:(card.querySelector('.pcm-btn-cancel')||{}).textContent||''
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
                page.goto(f"http://127.0.0.1:{server.server_port}/index-working-test.html",
                          wait_until="domcontentloaded")
                page.wait_for_timeout(2500)
                page.evaluate(FIX)
                page.wait_for_timeout(500)

                # --- Машина с рейсами: предупреждение и «Отмена» ---
                page.locator('.truck-card[data-truck-id="t1"] .truck-gear-btn').click()
                page.wait_for_timeout(400)
                page.locator('.dir-overlay [data-dir="add-material"]').click()
                page.wait_for_timeout(200)
                page.fill('.dir-overlay [data-dir="material"]', 'Обочина')
                page.locator('.dir-overlay [data-dir-scope="today"]').click()
                page.wait_for_timeout(200)
                page.locator('.dir-overlay [data-dir="save"]').click()
                page.wait_for_timeout(500)

                warn = page.evaluate(WARN)
                if warn.get("missing"):
                    failures.append("нет предупреждения при охвате «Все за сегодня»")
                else:
                    if warn["title"] != "Изменить уже сделанные рейсы?":
                        failures.append("заголовок: " + repr(warn["title"]))
                    if len(warn["trips"]) != 2:
                        failures.append("в списке не два рейса: " + repr(warn["trips"]))
                    for needle in ("1-й рейс", "2-й рейс", "Гранулят", "Восток"):
                        if needle not in " ".join(warn["trips"]):
                            failures.append("в списке рейсов нет " + needle + ": " + repr(warn["trips"]))
                    if "Материал:" not in warn["text"] or "Направление:" not in warn["text"]:
                        failures.append("нет строк материала и направления")
                    if "Вы точно уверены" not in warn["text"]:
                        failures.append("нет вопроса «Вы точно уверены»")
                    if warn["confirm"] != "Да, изменить все":
                        failures.append("подпись подтверждения: " + repr(warn["confirm"]))
                    if warn["cancel"] != "Отмена":
                        failures.append("подпись отмены: " + repr(warn["cancel"]))

                page.locator('.pcm-overlay .pcm-btn-cancel').click()
                page.wait_for_timeout(500)
                if not page.evaluate("() => !!document.querySelector('.dir-overlay')"):
                    failures.append("после «Отмены» окно настройки закрылось")
                journal = page.evaluate("() => offlineJournalRead()")
                if [op for op in journal if op.get("type") == "direction"]:
                    failures.append("после «Отмены» команда направления всё равно записалась")

                # --- Повторное сохранение и подтверждение ---
                page.locator('.dir-overlay [data-dir="save"]').click()
                page.wait_for_timeout(500)
                if page.evaluate(WARN).get("missing"):
                    failures.append("при повторном сохранении нет предупреждения")
                page.locator('.pcm-overlay .pcm-btn-confirm').click()
                page.wait_for_timeout(800)
                journal = page.evaluate("() => offlineJournalRead()")
                ops = [op for op in journal if op.get("type") == "direction"]
                if len(ops) != 1:
                    failures.append("после подтверждения не одна команда направления: " + repr(len(ops)))
                else:
                    if ops[0].get("material") != "Обочина":
                        failures.append("материал не ушёл: " + repr(ops[0].get("material")))
                    if ops[0].get("scope") != "today":
                        failures.append("охват не ушёл: " + repr(ops[0].get("scope")))
                if not page.evaluate("() => !document.querySelector('.dir-overlay')"):
                    failures.append("окно настройки не закрылось после подтверждения")

                # --- Машина без рейсов: предупреждения нет ---
                page.locator('.truck-card[data-truck-id="t2"] .truck-gear-btn').click()
                page.wait_for_timeout(400)
                page.locator('.dir-overlay [data-dir-scope="today"]').click()
                page.wait_for_timeout(200)
                page.locator('.dir-overlay [data-dir="save"]').click()
                page.wait_for_timeout(600)
                if not page.evaluate(WARN).get("missing"):
                    failures.append("предупреждение показано машине без рейсов")
                if not page.evaluate("() => !document.querySelector('.dir-overlay')"):
                    failures.append("у машины без рейсов окно не закрылось после сохранения")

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
