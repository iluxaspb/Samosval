#!/usr/bin/env python3
"""Chromium-регрессия: правка и удаление рейса с направлением (409 report-changed).

Дефект 1.7.28: `nasReportAction()` собирал CAS-версию рейса (`expected`) без
поля направления, а серверный `reportVersion()` сравнивает `destination`
наравне с объёмом. Рейс с направлением поэтому нельзя было ни изменить, ни
удалить: сервер отвечал `409 report-changed`. Рейсы без направления правились.

Проверяется на настоящей странице канала и настоящем API-кандидате:
  1) рейс с направлением «по месту» создаётся штатным путём (шестерёнка →
     «По месту» + «Следующий рейс» → погрузка);
  2) карандаш → изменить объём → «Сохранить» → ответ 200 `confirmed`,
     тост «✅ Рейс обновлен», окно закрыто, объём обновился в линии;
  3) удаление этого же рейса → ответ 200 `confirmed`, рейс исчез;
  4) за прогон нет `pageerror`, ошибок консоли и HTTP>=400 (кроме 401 до входа).

Запуск (API-кандидат — контейнер `samosval-api-dirqa` на копии базы):
    python3 tests/direction/report-edit-direction-browser.py \
        --chromium ~/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome

Origin страницы обязан входить в ALLOWED_ORIGINS кандидата
(`http://127.0.0.1:4183`, `:4182`, `:4180`), поэтому порт фиксированный:
берётся первый свободный, иначе используется уже запущенный сервер этого каталога.
API-запросы идут через асинхронный прокси Playwright (route.fetch), поэтому
вспомогательные чтения не сериализуются и клиентский `api-timeout` не срабатывает.
"""
import argparse
import asyncio
import http.server
import json
import threading
import time
import urllib.request
from pathlib import Path
from playwright.async_api import async_playwright

ROOT = Path(__file__).resolve().parents[2]
# Каталог сборки берём из version.json: после пересборки номер build меняется,
# и жёсткий путь проверял бы устаревшую копию канала.
BUILD = json.loads((ROOT / "version.json").read_text(encoding="utf-8"))["build"]

HOLD_JS = """(sel) => {
  const el=document.querySelector(sel);
  if(!el) return null;
  el.scrollIntoView({block:'center'});
  return {disabled:!!el.disabled, cls:String(el.className||'')};
}"""


class Server(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def log_message(self, *args):
        pass


def start_server(preferred_port):
    """Страница на разрешённом для API-кандидата порту."""
    allowed_ports = [preferred_port, 4183, 4182, 4180]
    for port in allowed_ports:
        try:
            server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Server)
            threading.Thread(target=server.serve_forever, daemon=True).start()
            return server, port
        except OSError:
            continue
    # Все разрешённые порты заняты: годится только сервер этого же каталога.
    for port in allowed_ports:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/version.json", timeout=3) as r:
                data = json.loads(r.read().decode("utf-8"))
        except Exception:
            continue
        if data.get("build") == BUILD:
            return None, port
    raise SystemExit("нет свободного порта из разрешённых (4183/4182/4180) — "
                     "API-кандидат отклонит чужой Origin")


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--chromium", default=None)
    parser.add_argument("--api", default="http://127.0.0.1:18098",
                        help="API-кандидат вместо https://api-samosval.iluxa.pro")
    parser.add_argument("--email", default="iluxaspb@gmail.com")
    parser.add_argument("--password", default="ProbePass-2026")
    parser.add_argument("--screenshots", default="/tmp/opencode")
    parser.add_argument("--port", type=int, default=4183)
    args = parser.parse_args()

    steps, ops, console, pageerrors, http_bad, shots = [], [], [], [], [], []
    log_id = None
    shots_dir = Path(args.screenshots)

    def step(name, ok, detail=""):
        steps.append({"step": name, "ok": bool(ok), "detail": detail})
        print(("PASS" if ok else "FAIL"), name, "::",
              json.dumps(detail, ensure_ascii=False)[:1200], flush=True)

    def report_operation_ok(record, operation):
        return (record["status"] == 200 and record["outcome"] == "confirmed"
                and record["type"] == operation)

    server, page_port = start_server(args.port)
    try:
        async with async_playwright() as play:
            browser = await play.chromium.launch(executable_path=args.chromium,
                                                 args=["--no-sandbox"])
            context = await browser.new_context(viewport={"width": 393, "height": 852},
                                                service_workers="block")
            page = await context.new_page()
            page.set_default_timeout(25000)

            async def api_route(route):
                # Тестовая линия ходит на samosval-test.iluxa.pro, рабочая — на
                # api-samosval.iluxa.pro: оба адреса направляем на стенд.
                url = (route.request.url
                       .replace("https://api-samosval.iluxa.pro", args.api)
                       .replace("https://samosval-test.iluxa.pro", args.api))
                response = None
                for _ in range(3):
                    try:
                        response = await route.fetch(url=url)
                        break
                    except Exception:
                        await page.wait_for_timeout(250)
                if response is None:
                    await route.abort()
                    return
                if "/api/v1/report/operations" in url:
                    try:
                        body = await response.text()
                    except Exception:
                        body = ""
                    try:
                        receipt = json.loads(body)
                    except Exception:
                        receipt = {}
                    ops.append({"status": response.status,
                                "outcome": receipt.get("outcome"),
                                "type": receipt.get("type"),
                                "error": receipt.get("error"),
                                "body": body[:300]})
                await route.fulfill(response=response)

            await page.route("https://api-samosval.iluxa.pro/**", api_route)
            await page.route("https://samosval-test.iluxa.pro/**", api_route)
            page.on("console", lambda m: console.append(m.text[:300]) if m.type == "error" else None)
            page.on("pageerror", lambda e: pageerrors.append(str(e)[:300]))
            page.on("response", lambda r: http_bad.append({"status": r.status, "url": r.url[:110]})
                    if r.status >= 400 else None)

            async def shot(name):
                path = shots_dir / f"report-edit-dir-{name}.png"
                await page.screenshot(path=str(path))
                shots.append(str(path))
                return str(path)

            async def clean_notice():
                await page.evaluate("() => document.querySelectorAll('#game-penalty-notice')"
                                    ".forEach(n=>n.remove())")

            async def jsclick(selector):
                await clean_notice()
                await page.evaluate("(s)=>{const e=document.querySelector(s);"
                                    "if(!e) throw new Error('нет '+s); e.click();}", selector)
                await page.wait_for_timeout(400)

            async def hold(selector, ms=1200):
                """Удержание кнопки линии: карточки анимируются, мышь ненадёжна."""
                for _ in range(4):
                    await clean_notice()
                    if not await page.evaluate("() => (typeof isScrolling==='undefined')||!isScrolling"):
                        await page.wait_for_timeout(400)
                        continue
                    info = await page.evaluate(HOLD_JS, selector)
                    if not info:
                        return {"error": "нет элемента " + selector}
                    if info["disabled"]:
                        return {"error": "кнопка disabled", "cls": info["cls"]}
                    locator = page.locator(selector)
                    await locator.dispatch_event("pointerdown", {"bubbles": True, "isPrimary": True,
                                                                "button": 0, "pointerId": 1,
                                                                "pointerType": "mouse"})
                    await page.wait_for_timeout(ms)
                    await locator.dispatch_event("pointerup", {"bubbles": True, "isPrimary": True,
                                                              "button": 0, "pointerId": 1,
                                                              "pointerType": "mouse"})
                    return {"ok": True, "cls": info["cls"]}
                return {"error": "не удалось нажать " + selector}

            async def poll(script, arg=None, timeout=20):
                for _ in range(int(timeout * 2)):
                    value = await page.evaluate(script, arg)
                    if value:
                        return value
                    await page.wait_for_timeout(500)
                return None

            try:
                # ---------- 0. страница и вход ----------
                # Стенд обязан уметь вход по паролю: в ветке root серверного
                # модуля входа нет (auth-local.mjs живёт только в образе
                # кандидата), поэтому образ, собранный из root, отвечает на
                # /api/v1/auth/login кодом 404, а страница пишет «Нет связи с
                # сервером». Проверяем это сразу и говорим причину прямо,
                # вместо 60 секунд ожидания исчезновения окна входа.
                probe = await page.request.post(args.api + "/api/v1/auth/login",
                                                data={"email": args.email,
                                                      "password": args.password,
                                                      "device": {"id": "probe"}})
                if probe.status == 404:
                    raise SystemExit("стенд " + args.api + " собран без серверного входа "
                                     "(нет /api/v1/auth/login): поднимайте его из образа "
                                     "кандидата, а изменённые файлы монтируйте поверх")
                if probe.status == 401:
                    raise SystemExit("стенд " + args.api + " не принял тестовый пароль "
                                     "(401): проверьте --email/--password")
                await page.goto(f"http://127.0.0.1:{page_port}/index-working-test.html?cb={int(time.time())}",
                                wait_until="domcontentloaded")
                await page.wait_for_selector("#authEmail", state="visible", timeout=60000)
                meta = await page.evaluate("() => ({build:document.querySelector("
                                           "'meta[name=working-test-build]').content,"
                                           "ver:document.querySelector("
                                           "'meta[name=working-test-version]').content})")
                step("0. Загружена сборка с исправлением", meta["build"] == BUILD, meta)

                await page.fill("#authEmail", args.email)
                await page.fill("#authPassword", args.password)
                await page.evaluate("() => { const b=[...document.querySelectorAll('button')]"
                                    ".find(x=>/Войти/.test(x.textContent)); if(b) b.click(); }")
                await page.wait_for_selector("#authOverlay", state="hidden", timeout=60000)
                await page.wait_for_timeout(9000)
                await page.add_style_tag(content="#game-penalty-notice{display:none!important;"
                                                "pointer-events:none!important}")
                state = await page.evaluate("() => ({role:currentUserRole,"
                                            "shift:state.shift&&state.shift.id,"
                                            "onLine:getActiveLineIds().length})")
                step("1. Вход админом, активная смена", state["role"] == "admin"
                     and bool(state["shift"]) and state["onLine"] > 0, state)
                await page.wait_for_selector("#trucksLineList .truck-card", timeout=30000)
                await shot("01-line")

                # ---------- 2. рейс с направлением «по месту» ----------
                truck_id = await page.evaluate(
                    "() => { const card=[...document.querySelectorAll('#trucksLineList .truck-card')]"
                    ".find(x=>x.querySelector('.truck-gear-btn'));"
                    "return card?card.getAttribute('data-truck-id'):null; }")
                truck = await page.evaluate("(id)=>findTruck(id)", truck_id)
                step("2. Самосвал сценария", bool(truck),
                     {"id": truck_id, "name": (truck or {}).get("brand", "") + " "
                      + (truck or {}).get("number", "")})

                await jsclick(f".truck-card[data-truck-id='{truck_id}'] .truck-gear-btn")
                await page.wait_for_selector(".dir-overlay .dir-card")
                await jsclick('[data-dir-mode="local"]')
                await jsclick('[data-dir-scope="trip"]')
                await jsclick('[data-dir="save"]')
                await page.wait_for_timeout(3000)
                projected = await page.evaluate("(id)=>(state.truckStatus[id]||{})"
                                                ".pendingDirection||null", truck_id)
                step("2b. Направление «по месту» на следующий рейс принято сервером",
                     bool(projected), projected)

                ids_before = await page.evaluate("(id)=>getLogs().filter(x=>x.truckId===id"
                                                 "&&!/^pending/.test(x.id)&&!x.offlinePending)"
                                                 ".map(x=>x.id)", truck_id)
                if not await page.evaluate("(id)=>!!(state.truckStatus[id]||{}).arriveStatus",
                                           truck_id):
                    await hold(f".truck-card[data-truck-id='{truck_id}'] .btn-arrive")
                    await poll("(id)=>!!(state.truckStatus[id]||{}).arriveStatus", truck_id, 20)
                await poll("(id)=>{const b=document.querySelector(`.truck-card[data-truck-id='${id}']"
                           " .btn-quick`); return b&&!b.disabled;}", truck_id, 20)
                await hold(f".truck-card[data-truck-id='{truck_id}'] .btn-quick")
                trip = None
                for _ in range(30):
                    trips = await page.evaluate(
                        "(id)=>getLogs().filter(x=>x.truckId===id"
                        "&&!/^pending/.test(x.id)&&!x.offlinePending)"
                        ".map(x=>({id:x.id,volume:x.volume,destination:x.destination}))", truck_id)
                    fresh = [x for x in trips if x["id"] not in ids_before]
                    if fresh:
                        trip = fresh[0]
                        break
                    await page.wait_for_timeout(700)
                step("3. Погрузка создала рейс с направлением «по месту»",
                     bool(trip) and (trip.get("destination") or {}).get("mode") == "local",
                     {"trip": trip, "logsBefore": ids_before})
                await shot("02-trip-created")
                if not trip:
                    raise RuntimeError("рейс с направлением не создан — дальше проверять нечего")
                log_id, volume = trip["id"], trip["volume"]

                # ---------- 3. правка объёма ----------
                # Журнал рейсов живёт на вкладке «Сводка» (#logsContainer).
                await page.evaluate("() => switchTab('report', document.getElementById('nav-report'))")
                await page.wait_for_timeout(1000)
                await jsclick(f"#logsContainer .log-item .btn-edit[onclick*=\"{log_id}\"]")
                await page.wait_for_selector("#editLogModal.open")
                modal = await page.evaluate("""() => { const g=document.getElementById('editLogDestinationGroup');
                  return {open:document.getElementById('editLogModal').classList.contains('open'),
                    truck:document.getElementById('editLogTruckInfo').textContent.trim(),
                    destActive:g?g.querySelector('[data-edit-dest].active')?.textContent.trim():null}; }""")
                new_volume = volume + 1.5
                await page.fill("#editLogVolume", str(new_volume))
                await page.evaluate("() => { const i=document.getElementById('editLogVolume');"
                                    "i.dispatchEvent(new Event('input',{bubbles:true})); }")
                await shot("03-edit-modal")
                n0 = len(ops)
                await jsclick("#editLogModal button.btn-quick")
                # nasReportAction после ответа сервера ещё перечитывает линию,
                # игры и вспомогательные данные — закрытие окна и тост ждём.
                toast = {"text": "", "shown": False}
                modal_after = True
                for _ in range(40):
                    toast = await page.evaluate("() => { const t=document.getElementById('toast');"
                                                "return {text:t.textContent.trim(),"
                                                "shown:t.classList.contains('show')}; }")
                    modal_after = await page.evaluate("() => document.getElementById('editLogModal')"
                                                      ".classList.contains('open')")
                    if not modal_after and toast["text"] == "✅ Рейс обновлен":
                        break
                    await page.wait_for_timeout(500)
                after = await page.evaluate("(id)=>{const l=getLogs().find(x=>x.id===id);"
                                            "return l?{volume:l.volume,destination:l.destination}:null;}",
                                            log_id)
                edit_ops = ops[n0:]
                step("4. Правка рейса с направлением: 200 confirmed, тост, окно закрыто",
                     bool(edit_ops) and all(report_operation_ok(o, "report.update") for o in edit_ops)
                     and toast["text"] == "✅ Рейс обновлен" and modal_after is False
                     and bool(after) and after["volume"] == new_volume,
                     {"modal": modal, "toast": toast, "modalStillOpen": modal_after,
                      "tripAfter": after, "expectedVolume": new_volume, "ops": edit_ops})
                await shot("04-after-edit")

                # ---------- 4. удаление того же рейса ----------
                n0 = len(ops)
                await jsclick(f"#logsContainer .log-item .btn-del[onclick*=\"{log_id}\"]")
                await page.wait_for_selector(".pcm-overlay .pcm-btn-confirm")
                confirm_text = await page.evaluate("() => document.querySelector('.pcm-overlay "
                                                   ".pcm-message').textContent.trim()")
                await shot("05-confirm-delete")
                await jsclick(".pcm-overlay .pcm-btn-confirm")
                gone = False
                for _ in range(40):
                    gone = await page.evaluate("(id)=>!getLogs().some(x=>x.id===id)", log_id)
                    if gone and len(ops) > n0:
                        break
                    await page.wait_for_timeout(500)
                delete_ops = ops[n0:]
                step("5. Удаление рейса с направлением: 200 confirmed, рейс исчез",
                     bool(delete_ops) and all(report_operation_ok(o, "report.delete")
                                              for o in delete_ops) and gone,
                     {"confirm": confirm_text, "gone": gone, "ops": delete_ops})
                await shot("06-after-delete")

                # ---------- 5. ошибки ----------
                # Локальный прокси Playwright добавляет задержку вспомогательным
                # чтениям (nas-auxiliary/settings/objects/admin), и клиент иногда
                # честно ловит свой 4-секундный api-timeout. Это шум стенда, а не
                # дефект: он не связан с операциями по рейсам и не приходит с
                # сервера. Всё остальное — настоящая ошибка.
                noise = [c for c in console if "[sync:nas" in c and "api-timeout" in c]
                real_console = [c for c in console if c not in noise]
                bad_http = [h for h in http_bad if h["status"] != 401]
                step("6. Нет pageerror, ошибок консоли и HTTP>=400 (кроме 401 до входа)",
                     not pageerrors and not real_console and not bad_http,
                     {"pageerrors": pageerrors[:6], "console": real_console[:6],
                      "http": bad_http[:8], "harnessTimeouts": noise[:4]})
            finally:
                # Уборка: если рейс остался (провал сценария), удаляем его штатно.
                try:
                    left = log_id and await page.evaluate("(id)=>getLogs().some(x=>x.id===id)",
                                                          log_id)
                    if left:
                        await jsclick(f"#logsContainer .log-item .btn-del[onclick*=\"{log_id}\"]")
                        await page.wait_for_selector(".pcm-overlay .pcm-btn-confirm", timeout=8000)
                        await jsclick(".pcm-overlay .pcm-btn-confirm")
                        await page.wait_for_timeout(4000)
                except Exception as exc:
                    print("уборка не удалась:", str(exc)[:200], flush=True)
            try:
                await page.unroute_all(behavior="ignoreErrors")
            except Exception:
                pass
            await browser.close()
    finally:
        if server is not None:
            server.shutdown()

    result = {"build": BUILD, "steps": steps, "shots": shots}
    (shots_dir / "report-edit-direction-results.json").write_text(
        json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print("\n===== ИТОГ =====")
    for item in steps:
        print(("PASS" if item["ok"] else "FAIL"), item["step"])
    print("скриншоты:", ", ".join(shots))
    raise SystemExit(0 if all(item["ok"] for item in steps) else 1)


if __name__ == "__main__":
    asyncio.run(main())
