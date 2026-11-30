#!/usr/bin/env python3
"""Chromium-регрессия: сброс таймера ходки доступен мастеру по праву.

Решение владельца 30.11.2026: сброс таймера ходки разрешает право
line_timer_reset (мастер, прораб, старший прораб), а не роль администратора.
Проверяется на настоящей странице канала, 393×852:
  1) у мастера кнопка «Ходка» в кулдауне получает класс admin-can-hold;
  2) долгое удержание показывает подтверждение «Сбросить таймер ходки?»;
  3) после подтверждения в журнал уходит одна команда reset;
  4) без права сброса удержание ничего не делает.
"""
import http.server
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]

FIX = """(() => {
  // Мастер: право сброса есть, роль не администратор.
  currentUserRole='master'; currentUserStatus='active';
  hasTabAccess=()=>true; permissionsLoaded=true;
  hasPermission=(a)=>a==='line_timer_reset'||a==='action_arrive'||a==='view_card_stats';
  currentUid='u1'; currentEmail='e@test';
  document.body.setAttribute('data-perms-ready','1');
  const overlay=document.getElementById('authOverlay'); if(overlay) overlay.style.display='none';
  settings.cycleMinutes=15;
  state.shift={id:'s',objectId:'o',objectName:'Объект',startDate:'30.11.2026'};
  state.trucks=[{id:'t1',brand:'Мерседес',number:'к670хм199',defaultVol:12,isGAI:false}];
  state.logs=[{id:'l1',truckId:'t1',truckName:'Мерседес',volume:12,timeStr:'10:00',
    timestamp:Date.now()-120000,shiftId:'s',createdBy:'П',createdByEmail:'e',
    destination:{mode:'default'},material:'Обочина'}];
  state.truckStatus={t1:{onLine:true,shiftId:'s',arriveStatus:true,
    arriveTimestamp:Date.now()-300000,lastLoadTimestamp:Date.now()-60000,
    cycleRevision:2,ttnRevision:0}};
  offlineRemoteStatuses={t1:{...state.truckStatus.t1}};
  offlineRemoteLogs=[...state.logs];
  localStorage.removeItem(offlineJournalKey());
  localStorage.setItem('working-test-settings-test347', JSON.stringify({holdResetCycle:0.3}));
  document.querySelectorAll('.container').forEach(x=>x.style.display='block');
  document.querySelectorAll('.tab-content').forEach(x=>x.classList.remove('active'));
  const tab=document.getElementById('tab-line');
  if(tab){tab.classList.add('active');tab.style.display='block';
    document.querySelectorAll('.tab-content').forEach(x=>{if(x!==tab)x.style.display='none';});}
  renderLine();
  return true;
})()"""


def hold_button(page, truck_id):
    page.evaluate("""(id) => {
      const btn=document.querySelector('.truck-card[data-truck-id="'+id+'"] .btn-arrive');
      if(!btn) return false;
      const ev=new PointerEvent('pointerdown',{pointerType:'touch',pointerId:7,bubbles:true,cancelable:true});
      btn.dispatchEvent(ev);
      return true;
    }""", truck_id)


def release_button(page):
    page.evaluate("""() => {
      document.dispatchEvent(new PointerEvent('pointerup',{pointerType:'touch',pointerId:7,bubbles:true,cancelable:true}));
    }""")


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
                page.wait_for_timeout(800)

                if not page.evaluate("() => !!document.querySelector('.truck-card[data-truck-id=\"t1\"] .btn-arrive.admin-can-hold')"):
                    failures.append("мастер не видит удержание: у кнопки «Ходка» нет admin-can-hold")

                hold_button(page, 't1')
                page.wait_for_timeout(700)
                modal = page.evaluate("""() => {
                  const card=document.querySelector('.pcm-overlay .pcm-card');
                  if(!card) return {missing:true};
                  return {title:(card.querySelector('.pcm-title')||{}).textContent||'',
                          confirm:(card.querySelector('.pcm-btn-confirm')||{}).textContent||''};
                }""")
                if modal.get("missing"):
                    failures.append("долгое удержание не показало подтверждение сброса")
                else:
                    if modal["title"] != "Сбросить таймер ходки?":
                        failures.append("заголовок подтверждения: " + repr(modal["title"]))
                    if "сбросить" not in modal["confirm"].lower():
                        failures.append("подпись подтверждения: " + repr(modal["confirm"]))
                    page.locator('.pcm-overlay .pcm-btn-confirm').click()
                release_button(page)
                page.wait_for_timeout(800)
                journal = page.evaluate("() => offlineJournalRead()")
                resets = [op for op in journal if op.get("type") == "reset"]
                if len(resets) != 1:
                    failures.append("в журнале не одна команда reset: " + repr(len(resets)))
                elif resets[0].get("truckId") != "t1":
                    failures.append("reset ушёл не по той машине: " + repr(resets[0].get("truckId")))

                # --- Без права сброса удержание ничего не делает ---
                page.evaluate("""() => {
                  hasPermission=(a)=>a==='action_arrive'||a==='view_card_stats';
                  renderLine();
                }""")
                page.wait_for_timeout(800)
                if page.evaluate("() => !!document.querySelector('.truck-card[data-truck-id=\"t1\"] .btn-arrive.admin-can-hold')"):
                    failures.append("без права сброса кнопка всё равно помечена admin-can-hold")
                page.evaluate("() => { localStorage.removeItem(offlineJournalKey()); }")
                hold_button(page, 't1')
                page.wait_for_timeout(700)
                if not page.evaluate("() => !document.querySelector('.pcm-overlay .pcm-card')"):
                    failures.append("без права сброса показано подтверждение")
                release_button(page)
                page.wait_for_timeout(400)
                journal = page.evaluate("() => offlineJournalRead()")
                if [op for op in journal if op.get("type") == "reset"]:
                    failures.append("без права сброса команда reset всё равно записалась")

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
