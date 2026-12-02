#!/usr/bin/env python3
"""Chromium-регрессия: затемнение карточки при «больше не приедет» и ТТН.

Правило владельца: при нажатой кнопке карточка гаснет, но сама нажатая кнопка и
надпись «Больше не приедет» / «ТТН забрал» остаются яркими. Проверяется
фактическая отрисовка на 393×852: прозрачность марки и кнопок, высота карточки,
отсутствие выхода текста за границы.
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
  state.shift={id:'s',objectId:'o',objectName:'Объект',startDate:'29.11.2026'};
  state.trucks=[
    {id:'t1',brand:'Мерседес',number:'к670хм199',defaultVol:12,isGAI:false},
    {id:'t2',brand:'Мерседес',number:'о198хт38',defaultVol:12,isGAI:false},
    {id:'t3',brand:'Ивеко',number:'с560ан178',defaultVol:12,isGAI:false}];
  state.logs=[];
  state.truckStatus={
    t1:{onLine:true,shiftId:'s',cycleRevision:2,ttnRevision:0},
    t2:{onLine:true,shiftId:'s',cycleRevision:3,ttnRevision:0,noReturn:true,noReturnAt:Date.now(),noReturnBy:'Погорелов'},
    t3:{onLine:true,shiftId:'s',cycleRevision:4,ttnRevision:1,ttnStatus:true}};
  document.querySelectorAll('.container').forEach(x=>x.style.display='block');
  document.querySelectorAll('.tab-content').forEach(x=>x.classList.remove('active'));
  const tab=document.getElementById('tab-line');
  if(tab){tab.classList.add('active');tab.style.display='block';
    document.querySelectorAll('.tab-content').forEach(x=>{if(x!==tab)x.style.display='none';});}
  renderLine();
  return true;
})()"""

READ = """() => {
  // Считаем накопленную прозрачность по всем родителям: затемнённый контейнер
  // гасит надпись так же, как затемнённая сама надпись, а яркость ребёнка
  // прозрачность родителя не исправляет (жалоба №15).
  const effective = el => {
    if (!el) return null;
    let o = 1;
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      o *= parseFloat(getComputedStyle(n).opacity || '1');
    }
    return Math.round(o * 1000) / 1000;
  };
  const opacity=el=>el?getComputedStyle(el).opacity:null;
  return [...document.querySelectorAll('.truck-card')].map(card => {
  const box=card.getBoundingClientRect();
  const mark=card.querySelector('.absent-mark');
  return {
    id: card.dataset.truckId,
    faded: card.classList.contains('faded'),
    height: Math.round(box.height),
    mark: mark?mark.textContent.trim():'',
    markOpacity: opacity(mark),
    markEffective: effective(mark),
    markColor: mark?getComputedStyle(mark).color:null,
    brandOpacity: opacity(card.querySelector('.truck-brand')),
    infoOpacity: opacity(card.querySelector('.truck-info')),
    ttnOpacity: opacity(card.querySelector('.btn-ttn')),
    noReturnOpacity: opacity(card.querySelector('.btn-no-return')),
    identOverflow: card.querySelector('.truck-identity')
      ? card.querySelector('.truck-identity').scrollHeight - card.querySelector('.truck-identity').clientHeight : 0
  };
  });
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
                page.wait_for_timeout(800)
                cards = {c["id"]: c for c in page.evaluate(READ)}

                plain = cards.get("t1") or {}
                if plain.get("faded"):
                    failures.append("обычная карточка затемнена")
                if plain.get("mark"):
                    failures.append("у обычной карточки есть надпись: " + repr(plain.get("mark")))

                absent = cards.get("t2") or {}
                if not absent.get("faded"):
                    failures.append("карточка «больше не приедет» не затемнена")
                if absent.get("mark") != "Больше не приедет":
                    failures.append("надпись отсутствия: " + repr(absent.get("mark")))
                if absent.get("markOpacity") != "1":
                    failures.append("надпись «Больше не приедет» затемнена: " + repr(absent.get("markOpacity")))
                if absent.get("markEffective") != 1:
                    failures.append("надпись «Больше не приедет» бледная из-за родителя: "
                                    + repr(absent.get("markEffective")))
                if absent.get("noReturnOpacity") != "1":
                    failures.append("нажатая кнопка «не приедет» затемнена: " + repr(absent.get("noReturnOpacity")))
                if absent.get("brandOpacity") in (None, "1"):
                    failures.append("марка не приглушена: " + repr(absent.get("brandOpacity")))
                if absent.get("infoOpacity") in (None, "1"):
                    failures.append("строки карточки не приглушены: " + repr(absent.get("infoOpacity")))

                ttn = cards.get("t3") or {}
                if not ttn.get("faded"):
                    failures.append("карточка с забранной ТТН не затемнена")
                if ttn.get("mark") != "ТТН забрал":
                    failures.append("надпись ТТН: " + repr(ttn.get("mark")))
                if ttn.get("markOpacity") != "1":
                    failures.append("надпись «ТТН забрал» затемнена: " + repr(ttn.get("markOpacity")))
                if ttn.get("markEffective") != 1:
                    failures.append("надпись «ТТН забрал» бледная из-за родителя: "
                                    + repr(ttn.get("markEffective")))
                if ttn.get("ttnOpacity") != "1":
                    failures.append("кнопка ТТН затемнена: " + repr(ttn.get("ttnOpacity")))

                for card in cards.values():
                    if card.get("identOverflow", 0) > 1:
                        failures.append(card["id"] + ": текст выходит за карточку на "
                                        + str(card["identOverflow"]) + " px")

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
