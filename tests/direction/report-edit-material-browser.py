#!/usr/bin/env python3
"""Chromium-регрессия: материал рейса в окне «Редактировать рейс».

Проверяется без сервера, на настоящей странице канала:
  1) в окне правки есть материал рейса и те же подписи, что в шестерёнке
     («По умолчанию (<материал смены>)», «По месту», «Другой объект»);
  2) сохранение отправляет в report.update и направление, и материал;
  3) CAS-версия рейса (expected) содержит материал — иначе сервер ответит
     409 report-changed на рейс с материалом;
  4) «+ Материал» открывает поле ввода и отправляет введённое название.
"""
import http.server
import json
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]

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
  return {
    labels: [...group.querySelectorAll('[data-edit-material], [data-edit-dest]')].map(b=>b.textContent.trim()),
    activeMaterial: (group.querySelector('[data-edit-material].active')||{}).textContent||null,
    activeDest: (group.querySelector('[data-edit-dest].active')||{}).textContent||null,
    materialValue: (group.querySelector('#editLogMaterial')||{}).value||'',
    materialHidden: !!(group.querySelector('#editLogMaterial')||{}).hidden,
    destHidden: !!(group.querySelector('#editLogDestinationLabel')||{}).hidden,
    chipHeight: (group.querySelector('.dir-chip')||{getBoundingClientRect:()=>({height:0})}).getBoundingClientRect().height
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
                    if view["chipHeight"] < 32:
                        failures.append("чип слишком низкий для пальца: " + repr(view["chipHeight"]))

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
