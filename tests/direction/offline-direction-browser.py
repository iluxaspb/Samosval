#!/usr/bin/env python3
"""Chromium-регрессия: офлайн-очередь и тикер для действия «направление».

Три риска, которые нельзя проверить чистыми функциями:
  1) локальная проекция направления обязана двигать cycleRevision так же, как
     сервер, иначе следующая погрузка уходит со старым expectedRevision и
     сервер отвергает её по CAS («не ломать following load»);
  2) тикер не должен подписывать направление как «Снял прибытие»;
  3) постоянный отказ сервера (403 «нет права» / 400 «не принято») обязан
     помечать операцию отклонённой с понятным текстом, а не оставлять её
     вечно в очереди.

Запуск: python3 tests/direction/offline-direction-browser.py --chromium <chrome>
"""
import argparse
import http.server
import json
import threading
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
# Каталог сборки берём из version.json: после пересборки номер build меняется,
# и жёсткий путь проверял бы устаревшую копию канала.
DEFAULT_BUILD = ROOT / "working-test" / "build" / json.loads(
    (ROOT / "version.json").read_text(encoding="utf-8"))["build"]

FIX = """(() => {
  hasPermission=()=>true; hasTabAccess=()=>true;
  currentUid='u1'; currentEmail='e@test';
  state.shift={id:'s',objectId:'o',objectName:'Объект Пушкин',startDate:'29.11.2026'};
  state.trucks=[{id:'t1',brand:'КАМАЗ',number:'А001АА77',defaultVol:12,isGAI:false}];
  state.logs=[];
  state.truckStatus={t1:{onLine:true,shiftId:'s',arriveStatus:'09:00',
    arriveTimestamp:Date.now()-3600000,lastLoadTimestamp:Date.now()-1800000,cycleRevision:5,ttnRevision:1}};
  // База локальной проекции: снимок сервера, поверх которого считаются
  // неподтверждённые действия (как после обычного серверного снимка).
  offlineRemoteStatuses={t1:{...state.truckStatus.t1}};
  offlineRemoteLogs=[];
  localStorage.removeItem(offlineJournalKey());
  settings.cycleMinutes=15;
  document.querySelectorAll('.container').forEach(x=>x.style.display='block');
  document.querySelectorAll('.tab-content').forEach(x=>x.classList.remove('active'));
  const tab=document.getElementById('tab-report'); if(tab) tab.classList.add('active');
  return true;
})()"""

# 1. Проекция: план смены, разовый рейс и погрузка после плана.
PROJECTION = """(() => {
  const before={onLine:true,shiftId:'s',cycleRevision:5,ttnRevision:1,arriveStatus:'09:00',
    arriveTimestamp:1000,lastLoadTimestamp:0};
  const following=offlineProjection(before,{type:'direction',shiftId:'s',truckId:'t1',
    createdAt:Date.now(),scope:'following',direction:{mode:'local'},material:' Обочина ',actor:'Прораб'});
  const trip=offlineProjection(before,{type:'direction',shiftId:'s',truckId:'t1',
    createdAt:Date.now(),scope:'trip',direction:{mode:'object',label:'Ямбург'},material:'Песок',actor:'Прораб'});
  const load=offlineProjection(trip.status,{type:'load',shiftId:'s',truckId:'t1',
    createdAt:Date.now()+1,expectedRevision:6,actor:'Прораб',volume:12,truckName:'КАМАЗ'});
  const plain=offlineProjection(before,{type:'direction',shiftId:'s',truckId:'t1',
    createdAt:Date.now(),scope:'following',direction:{mode:'local'},material:'',actor:'Прораб'});
  const emptyLoad=offlineProjection(plain.status,{type:'load',shiftId:'s',truckId:'t1',
    createdAt:Date.now()+1,expectedRevision:6,actor:'Прораб',volume:12,truckName:'КАМАЗ'});
  return {
    followingRevision: following.status.cycleRevision,
    followingMode: following.status.direction && following.status.direction.mode,
    followingMaterial: following.status.direction && following.status.direction.material,
    followingPending: following.status.pendingDirection === null,
    tripRevision: trip.status.cycleRevision,
    tripPending: trip.status.pendingDirection && trip.status.pendingDirection.label,
    tripMaterial: trip.status.pendingDirection && trip.status.pendingDirection.material,
    tripPlan: trip.status.direction || null,
    loadRevision: load.status.cycleRevision,
    loadDestination: load.log && load.log.destination,
    loadMaterial: load.log && load.log.material,
    loadPendingCleared: load.status.pendingDirection === null,
    emptyLoadMaterial: emptyLoad.log && ('material' in emptyLoad.log ? emptyLoad.log.material : null)
  };
})()"""

# 4. «Все за сегодня» переписывает уже записанные рейсы вместе с материалом.
TODAY = """(() => {
  const before={onLine:true,shiftId:'s',cycleRevision:5,ttnRevision:0,arriveStatus:null,
    arriveTimestamp:null,lastLoadTimestamp:null,loadedAfterArrive:false};
  offlineRemoteLogs=[
    {id:'a',truckId:'t1',shiftId:'s',volume:12,timestamp:1,timeStr:'09:00',destination:{mode:'default'}},
    {id:'b',truckId:'t1',shiftId:'s',volume:12,timestamp:2,timeStr:'10:00',destination:{mode:'local'},material:'Песок'}];
  const today=offlineProjection(before,{type:'direction',shiftId:'s',truckId:'t1',
    createdAt:Date.now(),scope:'today',direction:{mode:'local'},material:'Обочина',actor:'Прораб'});
  const cleared=offlineProjection(before,{type:'direction',shiftId:'s',truckId:'t1',
    createdAt:Date.now(),scope:'today',direction:{mode:'default'},material:'',actor:'Прораб'});
  return {
    logs: (today.logs||[]).map(l=>({id:l.id,material:l.material||'',mode:l.destination&&l.destination.mode})),
    cleared: (cleared.logs||[]).map(l=>({id:l.id,material:l.material||'',mode:l.destination&&l.destination.mode}))
  };
})()"""

# 2. Сквозная цепочка: направление в журнале → проекция → следующая погрузка.
CHAIN = """(() => {
  const items=offlineJournalRead().filter(x=>x.id!=='dir1');
  items.push({id:'dir1',type:'direction',shiftId:'s',truckId:'t1',createdAt:Date.now(),
    expectedRevision:5,expectedTtnRevision:1,arrivalTimestamp:Date.now()-3600000,lastLoadTimestamp:Date.now()-1800000,
    wantArrived:false,collect:false,cycleMinutes:15,direction:{mode:'local'},scope:'following',
    actor:'Прораб',email:'e',status:'pending'});
  offlineJournalWrite(items);
  offlineProjectState();
  const afterDirection=Number((state.truckStatus.t1||{}).cycleRevision||0);
  const plannedMode=(state.truckStatus.t1||{}).direction && state.truckStatus.t1.direction.mode;
  const ticker=(offlineLocalTicker()||{}).html||'';
  const queued=offlineQueueAction('load','t1',{shiftId:'s',status:state.truckStatus.t1});
  const last=offlineJournalRead().slice(-1)[0]||{};
  return {afterDirection, plannedMode, queued:!!queued, loadExpectedRevision:last.expectedRevision,
    loadType:last.type, ticker};
})()"""

# 3. Постоянный отказ сервера: 403 и 400 не должны оставаться в очереди.
def refusal_script(code, status):
    return """(async () => {
  const items=offlineJournalRead().filter(x=>x.id!=='refuse1');
  items.push({id:'refuse1',type:'direction',shiftId:'s',truckId:'t1',createdAt:Date.now(),
    expectedRevision:5,expectedTtnRevision:1,arrivalTimestamp:0,lastLoadTimestamp:0,
    wantArrived:false,collect:false,cycleMinutes:15,direction:{mode:'local'},scope:'following',
    actor:'Прораб',email:'e',status:'pending'});
  offlineJournalWrite(items);
  const failure=Object.assign(new Error('%s'),{code:'%s',status:%d,retryable:false,uncertain:false});
  nasRuntimeClient={uid:'u1',scope:'test-scope',submitLine:async()=>{throw failure;}};
  currentUid='u1'; currentUserStatus='active'; permissionsLoaded=true;
  nasAuthority.provider='ubuntu';
  await replayNasOfflineJournal();
  const saved=offlineJournalRead().find(x=>x.id==='refuse1')||{};
  return {status:saved.status, result:saved.result,
    label:offlineReasonLabel(saved.result||''),
    pending:offlinePendingOps().some(x=>x.id==='refuse1')};
})()""" % (code, code, status)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--chromium", default=None)
    parser.add_argument("--build", default=str(DEFAULT_BUILD))
    args = parser.parse_args()
    build = Path(args.build).resolve()
    core_source = (build / "core.js").read_text(encoding="utf-8")
    direction_source = (build / "direction-ui.js").read_text(encoding="utf-8")

    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *args):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    failures = []
    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(executable_path=args.chromium, headless=True,
                                           chromium_sandbox=False)
            try:
                context = browser.new_context(viewport={"width": 393, "height": 852},
                                              device_scale_factor=3, service_workers="block")
                page = context.new_page()
                page.route("**/core.js", lambda route: route.fulfill(
                    status=200, content_type="application/javascript", body=core_source))
                page.route("**/direction-ui.js", lambda route: route.fulfill(
                    status=200, content_type="application/javascript", body=direction_source))
                page.goto(f"http://127.0.0.1:{server.server_port}/index-working-test.html",
                          wait_until="domcontentloaded")
                page.wait_for_timeout(2500)
                page.evaluate(FIX)

                projection = page.evaluate(PROJECTION)
                if projection["followingRevision"] != 6:
                    failures.append("план смены не двигает cycleRevision: "
                                    + repr(projection["followingRevision"]))
                if projection["followingMode"] != "local":
                    failures.append("план смены не записан в статус: "
                                    + repr(projection["followingMode"]))
                if not projection["followingPending"]:
                    failures.append("план смены обязан снимать разовое направление")
                if projection["tripRevision"] != 6:
                    failures.append("разовый рейс не двигает cycleRevision: "
                                    + repr(projection["tripRevision"]))
                if projection["tripPending"] != "Ямбург":
                    failures.append("разовое направление не записано: "
                                    + repr(projection["tripPending"]))
                if projection["tripPlan"] is not None:
                    failures.append("разовый рейс не должен менять план смены")
                if projection["loadRevision"] != 7:
                    failures.append("погрузка после направления не сдвинула ревизию: "
                                    + repr(projection["loadRevision"]))
                destination = projection["loadDestination"] or {}
                if destination.get("mode") != "object" or destination.get("label") != "Ямбург":
                    failures.append("погрузка не получила разовое направление: "
                                    + repr(destination))
                if not projection["loadPendingCleared"]:
                    failures.append("погрузка обязана снимать разовое направление")
                if projection["followingMaterial"] != "Обочина":
                    failures.append("план смены не сохранил материал: "
                                    + repr(projection["followingMaterial"]))
                if projection["tripMaterial"] != "Песок":
                    failures.append("разовый рейс не сохранил материал: "
                                    + repr(projection["tripMaterial"]))
                if projection["loadMaterial"] != "Песок":
                    failures.append("погрузка не получила материал разового рейса: "
                                    + repr(projection["loadMaterial"]))
                if projection["emptyLoadMaterial"] is not None:
                    failures.append("рейс без своего материала не должен писать поле: "
                                    + repr(projection["emptyLoadMaterial"]))

                today = page.evaluate(TODAY)
                if today["logs"] != [{"id": "a", "material": "Обочина", "mode": "local"},
                                     {"id": "b", "material": "Обочина", "mode": "local"}]:
                    failures.append("«все за сегодня» не переписало рейсы: " + repr(today["logs"]))
                if today["cleared"] != [{"id": "a", "material": "", "mode": "default"},
                                        {"id": "b", "material": "", "mode": "default"}]:
                    failures.append("«все за сегодня» не очистило материал: " + repr(today["cleared"]))

                chain = page.evaluate(CHAIN)
                if chain["afterDirection"] != 6:
                    failures.append("проекция из журнала не сдвинула ревизию: "
                                    + repr(chain["afterDirection"]))
                if chain["plannedMode"] != "local":
                    failures.append("проекция из журнала не записала план: "
                                    + repr(chain["plannedMode"]))
                if not chain["queued"] or chain["loadType"] != "load":
                    failures.append("следующая погрузка не встала в очередь")
                if chain["loadExpectedRevision"] != 6:
                    failures.append("следующая погрузка уйдёт со старой ревизией: "
                                    + repr(chain["loadExpectedRevision"]))
                ticker = chain["ticker"]
                if "🧭 Направление" not in ticker:
                    failures.append("тикер не подписал направление: " + repr(ticker))
                if "Снял прибытие" in ticker or "Снято прибытие" in ticker:
                    failures.append("тикер показывает «Снял прибытие» для направления: "
                                    + repr(ticker))

                for code, status in (("api-http-403", 403), ("api-http-400", 400)):
                    refused = page.evaluate(refusal_script(code, status))
                    if refused["status"] != "rejected":
                        failures.append(code + ": операция осталась в очереди ("
                                        + repr(refused["status"]) + ")")
                    if refused["pending"]:
                        failures.append(code + ": операция осталась pending")
                    if not refused["result"]:
                        failures.append(code + ": не записана причина отказа")
                    label = refused["label"] or ""
                    if not label or label.startswith("Ошибка:"):
                        failures.append(code + ": непонятный текст ошибки: " + repr(label))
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
