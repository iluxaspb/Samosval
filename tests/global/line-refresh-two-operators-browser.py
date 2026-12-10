#!/usr/bin/env python3
"""Chromium-регрессия по жалобе №101 (10.12.2026): два оператора в смене.

Владелец: «Когда работают два разных оператора, во всплывающем уведомлении
действия показываются сразу, а карточки самосвалов не обновляются вообще».

Причина была в одностороннем замке расписания перерисовки линии
(`scheduleRenderLine` в core/04): флаг `renderLinePending` снимался только после
успешного `renderLine()`. Одна ошибка внутри перерисовки (карточки собираются
через `innerHTML`, затем идёт анимация сдвига) оставляла замок поднятым навсегда,
и дальше каждое чужое действие молча отбрасывалось. Проверяем на собранной
странице 393×852:
  1) сбой перерисовки не запирает расписание: следующее событие снова доходит
     до карточек (в разметке появляется рейс другого оператора);
  2) ошибка перерисовки пишется в журнал один раз, а не на каждое событие;
  3) без сбоя чужое действие обновляет карточку (контроль: сценарий вообще
     способен показать обновление);
  4) ошибок страницы нет.
"""
import http.server
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]

FIX = """(() => {
  hasPermission=()=>true; hasTabAccess=()=>true; permissionsLoaded=true;
  document.body.setAttribute('data-perms-ready','1');
  const overlay=document.getElementById('authOverlay'); if(overlay) overlay.style.display='none';
  state.shift={id:'s',objectId:'o',objectName:'Объект',startDate:'10.12.2026'};
  state.trucks=[{id:'t1',brand:'Мерседес',number:'к670хм199',defaultVol:12,isGAI:false}];
  state.logs=[];
  state.truckStatus={t1:{onLine:true,shiftId:'s',cycleRevision:1,ttnRevision:0}};
  document.querySelectorAll('.container').forEach(x=>x.style.display='block');
  document.querySelectorAll('.tab-content').forEach(x=>x.classList.remove('active'));
  const tab=document.getElementById('tab-line');
  if(tab){tab.classList.add('active');tab.style.display='block';
    document.querySelectorAll('.tab-content').forEach(x=>{if(x!==tab)x.style.display='none';});}
  renderLine();
  return true;
})()"""

# Сбой перерисовки: подменяем renderLine на «падающий» один раз, затем
# возвращаем рабочий. Между событиями меняем данные так, как это делает
# действие второго оператора (появляется рейс и статус «приехал»).
RUN = """async () => {
  const out = {logged:0, before:'', afterFail:'', afterForeign:'', control:''};
  const card = () => document.querySelector('.truck-card[data-truck-id="t1"]');
  const summary = () => {
    const el = card() && card().querySelector('.info-trip');
    return el ? el.textContent.replace(/\\s+/g,' ').trim() : '';
  };
  const errors = [];
  const origError = console.error;
  console.error = (...args) => { if (String(args[0]).includes('перерисовка карточек')) out.logged++; origError.apply(console, args); };

  out.before = summary();
  const good = window.renderLine;
  // 1. Один сбой перерисовки.
  window.renderLine = function () { throw new Error('сбой перерисовки (жалоба №101)'); };
  window.scheduleRenderLine();
  await new Promise(r => setTimeout(r, 200));
  window.renderLine = good;
  out.afterFail = summary();

  // 2. Чужое действие после сбоя: у машины появился рейс.
  state.logs = [{id:'l1',truckId:'t1',volume:12,timestamp:Date.now(),shiftId:'s'}];
  window.scheduleRenderLine();
  await new Promise(r => setTimeout(r, 250));
  out.afterForeign = summary();

  // 3. Контроль: ещё одно чужое действие обновляет карточку и без сбоя.
  state.truckStatus.t1 = {...state.truckStatus.t1, arriveStatus:'12:00', arriveTimestamp:Date.now()};
  window.scheduleRenderLine();
  await new Promise(r => setTimeout(r, 250));
  out.control = card() ? card().className : '';

  console.error = origError;
  out.errors = errors;
  return out;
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
                result = page.evaluate(RUN)

                if result["before"] != "Нет рейсов · 0 м³":
                    failures.append("до сбоя карточка не в исходном виде: " + repr(result["before"]))
                if result["logged"] != 1:
                    failures.append("ошибка перерисовки записана в журнал "
                                    + str(result["logged"]) + " раз вместо одного")
                if result["afterForeign"] != "1-й рейс · 12 м³":
                    failures.append("после сбоя чужое действие не дошло до карточек: "
                                    + repr(result["afterForeign"]))
                if "arrived" not in (result["control"] or ""):
                    failures.append("контрольное обновление без сбоя не применилось: "
                                    + repr(result["control"]))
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
