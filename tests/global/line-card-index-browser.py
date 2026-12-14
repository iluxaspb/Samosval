#!/usr/bin/env python3
"""Chromium-регрессия аудита 106, пункт 10: индекс карточек «Линии» по id.

Требование плана (этап 4, п.10): `features/anim-speeds.js` держит индекс
карточек по идентификатору машины. При правке одной машины меняется только её
карточка, остальные `.truck-card` остаются теми же DOM-узлами.

Почему браузер, а не `node --test`: идентичность узлов, `offsetTop`, порядок
DOM и декораторы-наблюдатели проверяются только в настоящем DOM. Самодельный
шим DOM не даёт ни layout, ни честных мутаций.

Что измеряется (предел сценария — 30 машин × 20 рейсов, 600 рейсов):
  * сколько верхнеуровневых `.truck-card` заменено (старый узел ушёл, пришёл
    другой), сколько узлов сохранено по идентичности (`node === before.get(id)`);
  * сколько прямых детей `#trucksLineList` добавлено/удалено/перемещено —
    внутренние `subtree`-мутации декораторов заменой карточек НЕ считаются
    (наблюдатель стоит только на `childList` самого списка);
  * порядок `data-truck-id`, уникальность id, единственный родитель;
  * синхронная часть правки одной карточки (мс);
  * декорации после правки: `truck-gear-btn`, `truck-mini-row`,
    `game-button-coin`, `offline-pending`, `admin-can-hold`;
  * ноль `pageerror` и ноль запросов наружу.

Сценарии:
  S1  правка одной машины (`lastLoadTimestamp`) — меняется только её карточка;
  S2  повтор без изменений — только замер (граница с п.11, НЕ критерий п.10);
  S3  машина ушла с линии — исчез ровно её узел;
  S4  машина вернулась — добавился ровно один новый узел;
  S5  перестановка — те же узлы переехали, порядок верный;
  S6  один узел на id, один родитель (после S1–S5);
  S7  пустая линия → заглушка «Нет машин» → машины вернулись без остатков;
  S8  сбой вставки внутри отрисовки, затем обычная отрисовка — без дублей,
      замок анимации снят;
  S9  после правки живы декораторы (шестерёнка, трубка, монетка, офлайн-метка,
      метка удержания сброса таймера).

Пункт 11 (повтор без изменений ничего не трогает и не теряет фокус):
  P1  повтор с теми же данными при фокусе на кнопке «Приехал»: все 30 карточек
      те же узлы, прямых childList-мутаций списка 0, фокус на том же
      подключённом узле, порядок/родитель прежние;
  P2  правка одной машины, затем сразу повтор: правка меняет ≤1 карточку,
      повтор — снова 0 (ключ обновился после реальной отрисовки);
  P3  смена смены и возврат: ключ инвалидируется, карточки реально
      перерисовываются под новые данные, затем повтор снова 0;
  P4  пустая линия дважды: заглушка «Нет машин» не переписывается;
  P5  после пропуска живы декораторы (шестерёнка, монетка, офлайн-метка,
      метка удержания) и таймеры тикают без отрисовки;
  P6  ключ описывает все поля разметки: изменение марки, ТТН (включая
      третье состояние 'pending'), «больше не приедет», приезда, числа
      рейсов и телефона перестраивает карточку.

Критерий п.11: `replaced 0`, `addedOnly 0`, `gone 0`, `structural 0`,
`records 0`, `focusKept true`, порядок и родитель прежние.

Пункт 12 (поступление данных отделено от анимации; второе событие видно за
≤300 мс с момента получения). Раздел R1–R4:
  * R1/R2 — 30×20, R3/R4 — контроль 10×10; R1/R3 «короткое» движение (карточка
    рядом с началом списка), R2/R4 «длинное» (середина списка). По 5 повторов.
  * Два синтетических оператора: А нажимает «Приехал» (своё действие, прямой
    `renderLine`), Б присылает чужой снимок с новым рейсом другой машины
    (путь снимка: state → `renderAll` → `scheduleRenderLine`). Это не живой
    API-сценарий: данные вымышленные, сеть наружу оборвана.
  * T_receive — `performance.now()` сразу после приёма снимка в `state` и до
    `renderAll` (метка ставится в прикладном коде измерения).
  * T_visible — `MutationObserver` по `#trucksLineList` увидел карточку с новым
    числом рейсов, у карточки непустая раскладка (`getBoundingClientRect`),
    затем ДВА `requestAnimationFrame` (кадр отрисован).
  * Критерий: медиана и p90 (T_visible − T_receive) ≤ 300 мс при идущей
    анимации (`__lineAnimating` поднят в момент видимости), событие не
    потеряно после окончания анимации, лимит ≤30 машин × ≤20 рейсов.
  * На прежнем коде (BASE) событие ждёт конца анимации: 3.5–7.4 с — RED.
  * R5 — путь со стендовым хуком «мягкой пружины» (`features/line-motion-test.js`):
    во время анимации он выходит сразу, иначе чистит список перед базовым
    рендером. Реальный хук в этой сборке не устанавливается (нужен прежний
    патч 1.0.0/1.1.0-test), поэтому поведение смоделировано обёрткой. Этот путь
    НЕ доказывает 300 мс — на BASE он даёт ~90 мс, то есть выглядит зелёным;
    он проверяет только, что с хуком событие не теряется и данные верны.

Режимы:
  * по умолчанию — собранная страница `index-working-test.html` как есть;
  * --source — та же страница, но модуль `anim-speeds` подставлен из текущего
    исходника `working-test/source/features/anim-speeds.js` (сборка не
    выполняется, файлы не пишутся: подмена живёт только в памяти http-ответа).
    Модуль состоит из одного файла, поэтому подмена точная.

Окно браузера: на сервере окно важнее скорости, поэтому локально браузер
запускается ВИДИМЫМ на рабочем столе `:99` (правило сервера: программы с окном
открываются на `:99`). В CI (`CI`/`GITHUB_ACTIONS` = `1` или `true` — GitHub
Actions ставит именно `true`) окна нет — там headless. Флаги `--headed` и
`--headless` задают режим явно. Песочница Chromium включена везде, кроме
локального изолированного стенда (`PLAYWRIGHT_CHROMIUM_SANDBOX=0`); в CI
переменная не задаётся.

Запуск (в CI песочница включена, локально — PLAYWRIGHT_CHROMIUM_SANDBOX=0):
  DISPLAY=:99 PLAYWRIGHT_CHROMIUM_SANDBOX=0 python3 tests/global/line-card-index-browser.py
  DISPLAY=:99 PLAYWRIGHT_CHROMIUM_SANDBOX=0 python3 tests/global/line-card-index-browser.py --source
  env -u DISPLAY CI=true GITHUB_ACTIONS=true python3 tests/global/line-card-index-browser.py --source
Код возврата: 0 — все сценарии совпали с ожиданием, 1 — есть провалы.
"""
import argparse
import hashlib
import http.server
import json
import os
import re
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "working-test"
SOURCE = APP / "source"
PAGE_PATH = "/index-working-test.html"
ANIM_MODULE = "features/anim-speeds.js"

TRUCKS = 30
TRIPS = 20
MAX_TRUCKS = 30
MAX_TRIPS = 20
R12_REPEATS = 5  # пункт 12: минимум 5 повторов для медианы и p90

# Фикстура: 30 машин по 20 рейсов (600), у каждой своя метка времени, поэтому
# порядок линии предсказуем: t1 … t30 (сортировка по времени последнего рейса).
FIX = """(() => {
  try { localStorage.setItem('wt_anim_speeds_v1',
    JSON.stringify({overall:0.2,fill:0.2,shake:0.2,wave:0.2})); } catch(e) {}
  hasPermission=()=>true; hasTabAccess=()=>true; permissionsLoaded=true;
  document.body.setAttribute('data-perms-ready','1');
  const overlay=document.getElementById('authOverlay'); if(overlay) overlay.style.display='none';
  settings.cycleMinutes=15;
  settings.holdArrive=0.5; settings.holdLoad=0.5; settings.holdTtn=0.5;
  settings.holdNoReturn=0.5; settings.holdVib=0;
  isScrolling=false; touchStartY=0; touchStartX=0;
  state.shift={id:'s',objectId:'o',objectName:'Объект',startDate:'13.12.2026'};
  const base=Date.now()-30*24*3600000;
  state.trucks=[]; state.logs=[]; state.truckStatus={};
  for(let n=1;n<=30;n++){
    state.trucks.push({id:'t'+n,brand:'Мерседес '+n,number:'к'+String(100+n)+'хм199',
      defaultVol:12,isGAI:false});
    for(let i=0;i<20;i++){
      state.logs.push({id:'l'+n+'_'+i,truckId:'t'+n,volume:12,
        timestamp:base+n*60000+i*1000,shiftId:'s'});
    }
    state.truckStatus['t'+n]={onLine:true,shiftId:'s',cycleRevision:1,ttnRevision:0};
  }
  offlinePendingForTruck=()=>false;
  document.querySelectorAll('.container').forEach(x=>x.style.display='block');
  document.querySelectorAll('.tab-content').forEach(x=>x.classList.remove('active'));
  const tab=document.getElementById('tab-line');
  if(tab){tab.classList.add('active');tab.style.display='block';
    document.querySelectorAll('.tab-content').forEach(x=>{if(x!==tab)x.style.display='none';});}
  window.renderLine();
  return true;
})()"""

# Пункт 11, уточнение приёмки: P6 проверяет добавление рейса к t1, поэтому
# только для P6 t1 начинается с 19 рейсов (остальные машины — по 20).
# S1–S9 и P1–P5 по-прежнему работают на FIX (30×20). Это не ослабление
# сценария: добавление остаётся настоящей новой записью, а не правкой старой,
# и после +1 выходит ровно предел 20, а не запрещённый 21-й рейс.
FIX_P6 = FIX.replace(
    "for(let i=0;i<20;i++){",
    "for(let i=0;i<(n===1?19:20);i++){")
if FIX_P6 == FIX or FIX_P6.count("n===1?19:20") != 1:
    raise SystemExit("не удалось подготовить FIX_P6: шаблон 20 рейсов не найден ровно один раз")


class LineLimitError(ValueError):
    """Нарушение предела плана: не больше 30 машин и 20 рейсов на машину."""


def validate_counts(truck_ids, per_truck, planned_truck=None, context=""):
    """Чистая числовая проверка состава линии ДО записи/генерации данных.

    Проверяет не общую сумму, а число машин и рейсы КАЖДОЙ машины, включая
    планируемую вставку (она считается в копии и не меняет входные словари).
    """
    ids = [t["id"] if isinstance(t, dict) else t for t in truck_ids]
    if len(ids) > MAX_TRUCKS:
        raise LineLimitError("%s: машин на линии %d > %d" % (context, len(ids), MAX_TRUCKS))
    if len(set(ids)) != len(ids):
        raise LineLimitError("%s: повторяется идентификатор машины" % context)
    known = set(ids)
    counts = {}
    for tid, n in per_truck.items():
        if tid not in known:
            raise LineLimitError("%s: записи для машины %r вне линии" % (context, tid))
        if not isinstance(n, int) or isinstance(n, bool) or n < 0:
            raise LineLimitError("%s: неверное число рейсов у %r: %r" % (context, tid, n))
        counts[tid] = n
        if n > MAX_TRIPS:
            raise LineLimitError("%s: у %s %d рейсов > %d" % (context, tid, n, MAX_TRIPS))
    for tid in ids:
        counts.setdefault(tid, 0)
    if planned_truck is not None:
        if planned_truck not in known:
            raise LineLimitError("%s: планируемая запись для машины %r вне линии"
                                 % (context, planned_truck))
        before = counts[planned_truck]
        after = before + 1
        if after > MAX_TRIPS:
            raise LineLimitError(
                "%s: у %s %d → %d рейсов > %d; планируемая вставка остановлена ДО записи"
                % (context, planned_truck, before, after, MAX_TRIPS))
        counts_after = dict(counts)
        counts_after[planned_truck] = after
    else:
        before = after = None
        counts_after = dict(counts)
    for tid, n in counts_after.items():
        if n > MAX_TRIPS:
            raise LineLimitError("%s: после планируемой вставки у %s %d рейсов > %d"
                                 % (context, tid, n, MAX_TRIPS))
    return {
        "context": context,
        "trucks": len(ids),
        "trips_before": sum(counts.values()),
        "trips_after": sum(counts_after.values()),
        "max_trips_before": max(counts.values()) if counts else 0,
        "max_trips_after": max(counts_after.values()) if counts_after else 0,
        "target": planned_truck,
        "target_before": before,
        "target_after": after,
        "per_truck_after": counts_after,
    }


def validate_line_limits(truck_ids, logs, planned_trip=None, line_id="s", context=""):
    """Числовая проверка реального состава записей линии ДО вставки.

    Считаются все записи линии, независимо от статуса: подтверждённые,
    ожидающие/офлайн (status/offlinePending), а также записи других окон той же
    линии. Чужая смена/линия отбрасывается только при явной фильтрации по
    line_id. Входные списки не изменяются.
    """
    ids = [t["id"] if isinstance(t, dict) else t for t in truck_ids]
    known = set(ids)
    per = {}
    records = 0
    pending_records = 0
    for idx, rec in enumerate(logs):
        if not isinstance(rec, dict):
            raise LineLimitError("%s: запись #%d не является объектом" % (context, idx))
        rec_line = rec.get("lineId", rec.get("shiftId", line_id)) or line_id
        if rec_line != line_id:
            continue
        tid = rec.get("truckId")
        if not tid:
            raise LineLimitError("%s: запись #%d без truckId" % (context, idx))
        if tid not in known:
            raise LineLimitError("%s: запись #%d ссылается на машину %r вне линии"
                                 % (context, idx, tid))
        per[tid] = per.get(tid, 0) + 1
        records += 1
        if rec.get("offlinePending") or rec.get("offline") or rec.get("status") == "pending":
            pending_records += 1
    planned_truck = None
    if planned_trip is not None:
        if not isinstance(planned_trip, dict):
            raise LineLimitError("%s: планируемая запись не является объектом" % context)
        planned_line = planned_trip.get("lineId", planned_trip.get("shiftId", line_id)) or line_id
        if planned_line != line_id:
            raise LineLimitError("%s: планируемая запись не для линии %s" % (context, line_id))
        planned_truck = planned_trip.get("truckId")
        if not planned_truck:
            raise LineLimitError("%s: планируемая запись без truckId" % context)
        if planned_truck not in known:
            raise LineLimitError("%s: планируемая запись для машины %r вне линии"
                                 % (context, planned_truck))
    result = validate_counts(ids, per, planned_truck=planned_truck, context=context)
    result.update({
        "line": line_id,
        "records": records,
        "pending_records": pending_records,
        "logs_unchanged": len(logs),
    })
    return result


def preflight_fixture(context, trips_for):
    """Проверить входные числа фикстуры ДО генерации данных в браузере."""
    ids = ["t%d" % n for n in range(1, TRUCKS + 1)]
    counts = {tid: trips_for(n) for n, tid in enumerate(ids, start=1)}
    info = validate_counts(ids, counts, context=context)
    print("ПРЕДЕЛЫ (до генерации): %s — машин %d, рейсов %d, максимум на машину %d (≤ %d×%d)"
          % (context, info["trucks"], info["trips_before"],
             info["max_trips_before"], MAX_TRUCKS, MAX_TRIPS))
    return info


def numeric_limit_selftest():
    """Чисто числовой негативный контроль: превышение планируется, но не пишется."""
    ids30 = ["t%d" % n for n in range(1, MAX_TRUCKS + 1)]
    counts20 = {tid: MAX_TRIPS for tid in ids30}
    snapshot = dict(counts20)
    passed = 0

    # 1. Старое намерение P6 на BASE 751389b0: t1 уже имеет 20, +1 даёт 21.
    try:
        validate_counts(ids30, counts20, planned_truck="t1",
                        context="старое намерение P6 (751389b0)")
    except LineLimitError as exc:
        refused_old = str(exc)
    else:
        raise AssertionError("числовой контроль пропустил старое намерение P6 (20→21)")
    if counts20 != snapshot:
        raise AssertionError("планирование изменило входные данные")
    print("ЧИСЛОВОЙ КОНТРОЛЬ: отказ ДО записи —", refused_old)
    passed += 1

    # 2. Штатный P6: t1 = 19, планируемая вставка даёт ровно 20 и разрешена.
    counts19 = dict(counts20)
    counts19["t1"] = 19
    before19 = dict(counts19)
    ok = validate_counts(ids30, counts19, planned_truck="t1", context="P6 19→20")
    if not (ok["target_before"] == 19 and ok["target_after"] == 20
            and ok["max_trips_after"] == 20 and counts19 == before19):
        raise AssertionError("штатная вставка P6 посчитана неверно: %r" % (ok,))
    print("ЧИСЛОВОЙ КОНТРОЛЬ: P6 t1 19→20 разрешено, машин %d, максимум %d, данные не изменены"
          % (ok["trucks"], ok["max_trips_after"]))
    passed += 1

    # 3. Общая сумма 600 не спасает: t1=21, t2=19 всё равно отказ по каждой машине.
    counts_bad = dict(counts20)
    counts_bad["t1"] = 21
    counts_bad["t2"] = 19
    if sum(counts_bad.values()) != MAX_TRUCKS * MAX_TRIPS:
        raise AssertionError("контрольная сумма должна остаться 600")
    try:
        validate_counts(ids30, counts_bad, context="t1=21, t2=19 при сумме 600")
    except LineLimitError as exc:
        print("ЧИСЛОВОЙ КОНТРОЛЬ: сумма 600 не маскирует превышение —", exc)
    else:
        raise AssertionError("проверка общей суммы пропустила t1=21")
    passed += 1

    # 4. Больше 30 машин — отказ до создания линии.
    ids31 = ["t%d" % n for n in range(1, MAX_TRUCKS + 2)]
    try:
        validate_counts(ids31, {tid: 0 for tid in ids31}, context="31 машина")
    except LineLimitError as exc:
        print("ЧИСЛОВОЙ КОНТРОЛЬ: 31 машина —", exc)
    else:
        raise AssertionError("пропущено превышение числа машин")
    passed += 1

    # 5. Офлайн/ожидающие записи считаются наравне с подтверждёнными; вставка не пишется.
    offline_logs = [
        {"id": "p%d" % i, "truckId": "t1", "shiftId": "s",
         "status": "pending", "offlinePending": True} for i in range(MAX_TRIPS)
    ] + [
        {"id": "l%d" % i, "truckId": "t2", "shiftId": "s"} for i in range(MAX_TRIPS)
    ]
    logs_snapshot = [dict(row) for row in offline_logs]
    try:
        validate_line_limits(ids30, offline_logs,
                             planned_trip={"truckId": "t1", "shiftId": "s"},
                             context="офлайн-запись t1 20→21")
    except LineLimitError as exc:
        print("ЧИСЛОВОЙ КОНТРОЛЬ: офлайн/ожидающие записи учтены —", exc)
    else:
        raise AssertionError("офлайн-запись не учтена в пределе")
    if offline_logs != logs_snapshot:
        raise AssertionError("негативный контроль изменил список записей")
    passed += 1

    # 6. Параллельные окна: оба планируют +1 от 19; первое получает 20, второе — отказ.
    shared = dict(counts20)
    shared["t1"] = 19
    first = validate_counts(ids30, shared, planned_truck="t1", context="окно А 19→20")
    shared_after_first = dict(shared)
    shared_after_first["t1"] = first["target_after"]
    try:
        validate_counts(ids30, shared_after_first, planned_truck="t1",
                        context="окно Б 20→21")
    except LineLimitError as exc:
        print("ЧИСЛОВОЙ КОНТРОЛЬ: параллельное окно получило отказ —", exc)
    else:
        raise AssertionError("параллельное окно пропустило 21-й рейс")
    if shared_after_first["t1"] != 20:
        raise AssertionError("после первого окна должно быть 20")
    passed += 1

    # 7. Линии считаются раздельно: чужая линия не маскирует предел своей.
    two_lines = ([{"id": "s1_%d" % i, "truckId": "t1", "shiftId": "s"}
                  for i in range(19)]
                 + [{"id": "s2_%d" % i, "truckId": "t1", "shiftId": "s2"}
                    for i in range(MAX_TRIPS)])
    snapshot_two = [dict(row) for row in two_lines]
    ok_s = validate_line_limits(ids30, two_lines,
                                planned_trip={"truckId": "t1", "shiftId": "s"},
                                line_id="s", context="линия s 19→20")
    if ok_s["target_after"] != 20 or ok_s["records"] != 19:
        raise AssertionError("линия s посчитана неверно: %r" % (ok_s,))
    try:
        validate_line_limits(ids30, two_lines,
                             planned_trip={"truckId": "t1", "shiftId": "s2"},
                             line_id="s2", context="линия s2 20→21")
    except LineLimitError as exc:
        print("ЧИСЛОВОЙ КОНТРОЛЬ: предел своей линии не зависит от соседней —", exc)
    else:
        raise AssertionError("предел линии s2 пропустил 21-й рейс")
    if two_lines != snapshot_two:
        raise AssertionError("проверка линий изменила записи")
    passed += 1

    print("ЧИСЛОВОЙ КОНТРОЛЬ ПРЕДЕЛОВ: %d/%d OK; данные приложения не создавались" % (passed, passed))


def preflight_fixture_p6():
    return preflight_fixture("P6 FIX t1=19", lambda n: 19 if n == 1 else 20)


def preflight_r12(kind, n, m):
    ids = ["t%d" % i for i in range(1, n + 1)]
    counts = {tid: m - 1 for tid in ids}
    other_idx = 3 if kind == "short" else min(n, n // 2 + 5)
    info = validate_counts(ids, counts, planned_truck="t%d" % other_idx,
                           context="R12 %s-%dx%d (setup n×(m−1), +1 к t%d)"
                           % (kind, n, m, other_idx))
    print("ПРЕДЕЛЫ (до генерации): R12 %s-%dx%d — машин %d, до %d, после +1 максимум %d"
          % (kind, n, m, info["trucks"], info["max_trips_before"],
             info["max_trips_after"]))
    return info


# Измерительная обвязка. Наблюдатель стоит на childList самого списка, поэтому
# внутренние мутации декораторов (subtree) в счёт замен карточек не попадают.
HELPER = """(() => {
  const list=()=>document.getElementById('trucksLineList');
  const isCard=n=>!!(n&&n.nodeType===1&&n.classList&&n.classList.contains('truck-card'));
  const cards=()=>Array.from(list().children).filter(isCard);
  const sleep=ms=>new Promise(r=>setTimeout(r,ms));
  const probe={
    cards,
    ids(){return cards().map(c=>c.dataset.truckId);},
    snap(){const m=new Map();cards().forEach(c=>m.set(c.dataset.truckId,c));return m;},
    stray(){return Array.from(list().children).filter(n=>!isCard(n))
      .map(n=>n.className||n.nodeName);},
    decor(id){
      const c=cards().find(x=>x.dataset.truckId===id);
      if(!c)return null;
      return {gear:!!c.querySelector('.truck-gear-btn'),
        miniRow:!!c.querySelector('.truck-mini-row'),
        direction:!!c.querySelector('.truck-direction'),
        coin:c.querySelectorAll('.game-button-coin').length,
        offline:c.classList.contains('offline-pending'),
        canHold:!!c.querySelector('.btn-arrive.admin-can-hold'),
        cls:c.className};
    },
    decorAll(){const m={};cards().forEach(c=>{const id=c.dataset.truckId;
      m[id]={gear:!!c.querySelector('.truck-gear-btn'),
        miniRow:!!c.querySelector('.truck-mini-row'),
        coin:c.querySelectorAll('.game-button-coin').length,
        offline:c.classList.contains('offline-pending'),
        canHold:!!c.querySelector('.btn-arrive.admin-can-hold')};});return m;},
    settle(){
      return new Promise(resolve=>{
        const t0=Date.now();
        const tick=()=>{
          if(!window.__lineAnimating)return resolve(true);
          if(Date.now()-t0>9000)return resolve(false);
          setTimeout(tick,50);
        };
        tick();
      });
    },
    async render(){
      await probe.settle();
      const before=probe.snap(), beforeIds=probe.ids();
      const added=[], removed=[];
      let records=0;
      const mo=new MutationObserver(recs=>{
        records+=recs.length;
        for(const r of recs){
          if(r.type!=='childList')continue;
          r.addedNodes.forEach(n=>{if(isCard(n))added.push(n);});
          r.removedNodes.forEach(n=>{if(isCard(n))removed.push(n);});
        }
      });
      mo.observe(list(),{childList:true});
      const t0=performance.now();
      window.renderLine();
      const sync=performance.now()-t0;
      await sleep(0);
      mo.disconnect();
      const after=probe.snap(), afterIds=probe.ids();
      const addedSet=new Set(added), removedSet=new Set(removed);
      const addedOnly=added.filter(n=>!removedSet.has(n));
      const removedOnly=removed.filter(n=>!addedSet.has(n));
      const moved=added.filter(n=>removedSet.has(n));
      const replaced=[];
      after.forEach((node,id)=>{const old=before.get(id);if(old&&old!==node)replaced.push(id);});
      const gone=beforeIds.filter(id=>!after.has(id));
      const fresh=afterIds.filter(id=>!before.has(id));
      const kept=afterIds.filter(id=>before.has(id)&&before.get(id)===after.get(id));
      return {sync:Math.round(sync*100)/100, beforeIds, afterIds, replaced, gone, fresh,
        kept:kept.length, addedOnly:addedOnly.map(n=>n.dataset&&n.dataset.truckId),
        removedOnly:removedOnly.map(n=>n.dataset&&n.dataset.truckId),
        moved:moved.length, records, count:afterIds.length,
        unique:new Set(afterIds).size===afterIds.length,
        parents:Array.from(after.values()).every(n=>n.parentElement===list()),
        stray:probe.stray(), html:list().innerHTML.length,
        animating:!!window.__lineAnimating};
    },
    async settleNow(){return probe.settle();},
    // Пункт 11: один синхронный повтор без изменения данных с замером identity,
    // прямых childList-мутаций списка и фокуса. Наблюдатель только на самом
    // списке (без subtree), записи снимаются сразу после renderLine.
    async noopMeasure(focusId){
      await probe.settle();
      const l=list();
      const before=probe.snap(), beforeIds=probe.ids();
      let focused=null, focusWasInside=false;
      if(focusId){
        const card=probe.cards().find(c=>c.dataset.truckId===focusId);
        const btn=card&&(card.querySelector('.btn-arrive')||card.querySelector('.btn'));
        if(btn){btn.focus();focused=document.activeElement;
          focusWasInside=!!focused&&l.contains(focused);}
      }
      const mo=new MutationObserver(()=>{});
      mo.observe(l,{childList:true});
      const t0=performance.now();
      window.renderLine();
      const sync=performance.now()-t0;
      const recs=mo.takeRecords();
      mo.disconnect();
      const structural=[];
      recs.forEach(r=>{if(r.type!=='childList')return;
        const push=n=>{if(n.nodeType===1&&(n.matches?.('.truck-card[data-truck-id]')
          ||n.classList?.contains('form-card')))
          structural.push((n.dataset&&n.dataset.truckId)||n.className);};
        r.addedNodes.forEach(push);r.removedNodes.forEach(push);});
      const after=probe.snap(), afterIds=probe.ids();
      const replaced=[], addedOnly=[], gone=[];
      after.forEach((n,id)=>{const o=before.get(id);if(o&&o!==n)replaced.push(id);});
      afterIds.forEach(id=>{if(!before.has(id))addedOnly.push(id);});
      beforeIds.forEach(id=>{if(!after.has(id))gone.push(id);});
      const kept=afterIds.filter(id=>before.has(id)&&before.get(id)===after.get(id)).length;
      const focusKept=focused?(focusWasInside
        ?(document.activeElement===focused&&focused.isConnected)
        :document.activeElement===focused):null;
      return {sync:Math.round(sync*100)/100,count:afterIds.length,kept,replaced,
        addedOnly,gone,structural,records:recs.length,
        orderSame:JSON.stringify(beforeIds)===JSON.stringify(afterIds),
        focusRequested:!!focused,focusKept,
        focusedConnected:focused?focused.isConnected:null,
        activeIsBody:document.activeElement===document.body,
        parents:Array.from(after.values()).every(n=>n.parentElement===l),
        stray:probe.stray(),animating:!!window.__lineAnimating};
    }
  };
  window.__lt=probe;
  return true;
})()"""

# Пункт 12: раздельные метки «получено» и «видно» + два синтетических
# оператора. Всё считается в одной странице, без перезагрузок между метками.
# Фикстура: n машин по (m-1) рейсов, чужое событие добавляет ровно один рейс
# другой машине — после него у неё m рейсов, то есть лимит 20 не превышен.
HELPER12 = """(() => {
  const list=()=>document.getElementById('trucksLineList');
  const cards=()=>Array.from(list().querySelectorAll('.truck-card[data-truck-id]'));
  const now=()=>performance.now();
  const sleep=ms=>new Promise(r=>setTimeout(r,ms));

  function setup(n,m){
    // Анимация — штатная, не отключена: общий темп 1 (T.ARRIVE 3.5 с).
    try{localStorage.setItem('wt_anim_speeds_v1',
      JSON.stringify({overall:1,fill:1,shake:1,wave:1}));}catch(e){}
    hasPermission=()=>true; hasTabAccess=()=>true; permissionsLoaded=true;
    document.body.setAttribute('data-perms-ready','1');
    const overlay=document.getElementById('authOverlay'); if(overlay)overlay.style.display='none';
    settings.cycleMinutes=15;
    settings.holdArrive=0.5; settings.holdLoad=0.5; settings.holdTtn=0.5;
    settings.holdNoReturn=0.5; settings.holdVib=0;
    isScrolling=false; touchStartY=0; touchStartX=0;
    state.shift={id:'s',objectId:'o',objectName:'Объект',startDate:'13.12.2026'};
    const base=Date.now()-30*24*3600000;
    state.trucks=[]; state.logs=[]; state.truckStatus={};
    for(let i=1;i<=n;i++){
      const id='t'+i;
      state.trucks.push({id,brand:'Мерседес '+i,number:'к'+String(100+i)+'хм199',
        defaultVol:12,isGAI:false});
      for(let j=0;j<m;j++){
        state.logs.push({id:'l'+i+'_'+j,truckId:id,volume:12,
          timestamp:base+i*60000+j*1000,shiftId:'s'});
      }
      state.truckStatus[id]={onLine:true,shiftId:'s',cycleRevision:1,ttnRevision:0};
    }
    offlinePendingForTruck=()=>false;
    document.querySelectorAll('.container').forEach(x=>x.style.display='block');
    document.querySelectorAll('.tab-content').forEach(x=>x.classList.remove('active'));
    const tab=document.getElementById('tab-line');
    if(tab){tab.classList.add('active');tab.style.display='block';
      document.querySelectorAll('.tab-content').forEach(x=>{if(x!==tab)x.style.display='none';});}
    window.__lineAnimating=false; window.__linePendingRender=false;
    window.__cardJustLoaded=null; window.__cardJustArrived=null;
    list().innerHTML='';
    window.renderLine();
    return {cards:cards().length,logs:state.logs.length};
  }

  async function settle(maxMs){
    const t0=now();
    while(now()-t0<maxMs){
      if(!window.__lineAnimating&&!window.__linePendingRender){await sleep(60);return true;}
      await sleep(20);
    }
    return false;
  }

  function tripText(id){
    const c=list().querySelector('.truck-card[data-truck-id="'+id+'"]');
    if(!c)return null;
    const t=c.querySelector('.info-trip');
    const r=c.getBoundingClientRect();
    return {trip:t?t.textContent.trim():null,height:r.height,
      connected:!!c.isConnected,parent:c.parentElement===list()};
  }

  // Один прогон: событие А (приезд) запускает штатную анимацию, событие Б
  // (чужой снимок) приходит во время неё. Метки: receive — сразу после
  // приёма в state и до renderAll; visible — после мутации DOM и двух кадров.
  // hook=true моделирует стендовый хук «мягкой пружины» (features/line-motion-test.js):
  // во время анимации он выходит сразу, иначе чистит список перед базовым
  // рендером. Реальный хук в этой сборке не устанавливается (нужен прежний
  // патч 1.0.0/1.1.0-test), поэтому путь проверяется обёрткой.
  async function one(kind,n,m,r,hook){
    setup(n,m-1);
    await settle(9000); await sleep(120);
    const origRender=window.renderLine;
    if(hook){
      window.renderLine=function(){
        if(window.__lineAnimating)return origRender.apply(this,arguments);
        const c=document.getElementById('trucksLineList');
        if(!c)return origRender.apply(this,arguments);
        c.replaceChildren();
        return origRender.apply(this,arguments);
      };
    }
    try{
    const arrivedId = kind==='short' ? 't2' : 't'+Math.max(2,Math.round(n/2));
    const otherId = kind==='short' ? 't3' : 't'+Math.min(n,Math.round(n/2)+5);
    const st=state.truckStatus[arrivedId]||{};
    state.truckStatus[arrivedId]={...st,arriveStatus:'09:00',arriveBy:'Оператор А',
      arriveTimestamp:Date.now()};
    window.__cardJustArrived={id:arrivedId,time:Date.now()};
    window.__cardJustLoaded=null;
    const animStart=now();
    window.renderLine();
    const animStarted=!!window.__lineAnimating;
    await sleep(200);
    const animRunning=!!window.__lineAnimating;
    const tripsBefore=state.logs.filter(l=>l.truckId===otherId).length;
    // Чужое событие: снимок уже спроецирован в state, дальше renderAll() —
    // это путь acceptNasLineSnapshot (запись state, затем renderAll).
    state.logs.push({id:'lx'+r+'_'+otherId,truckId:otherId,volume:13,
      timestamp:Date.now(),shiftId:'s'});
    const receiveAt=now();
    let renderError=null;
    try{renderAll();}catch(e){renderError=String(e&&e.message);}
    const want=String(m)+'-й';
    const vis=await new Promise(resolve=>{
      let done=false;
      const finish=how=>{
        if(done)return; done=true;
        try{mo.disconnect();}catch(e){}
        clearTimeout(to);
        requestAnimationFrame(()=>requestAnimationFrame(()=>resolve({how,at:now()})));
      };
      const check=()=>{
        const s=tripText(otherId);
        if(s&&s.trip&&s.trip.split(' ')[0]===want&&s.height>0&&s.connected&&s.parent)finish('mutation');
      };
      const mo=new MutationObserver(check);
      mo.observe(list(),{childList:true,subtree:true,characterData:true,attributes:true});
      const to=setTimeout(()=>finish('timeout'),12000);
      check();
    });
    const delta=vis.at-receiveAt;
    const animatingAtVisible=!!window.__lineAnimating;
    const settled=await settle(15000);
    const final=tripText(otherId);
    const perTruck={};
    state.logs.forEach(l=>{perTruck[l.truckId]=(perTruck[l.truckId]||0)+1;});
    const maxTrips=Math.max.apply(null,Object.values(perTruck));
    const ids=cards().map(c=>c.dataset.truckId);
    return {kind,n,m,repeat:r,arrivedId,otherId,animStarted,animRunning,
      tripsBefore,receiveAfterAnimStart:+(receiveAt-animStart).toFixed(0),
      delta:+delta.toFixed(1),how:vis.how,animatingAtVisible,renderError,settled,
      finalTrip:final?final.trip:null,finalHeight:final?final.height:null,
      finalTrips:perTruck[otherId]||0,maxTripsAnyTruck:maxTrips,
      cards:ids.length,top:ids[0]||null,
      unique:new Set(ids).size===ids.length};
    } finally {
      if(hook) window.renderLine=origRender;
    }
  }

  async function run(kind,n,m,repeats,hook){
    const out=[];
    for(let r=0;r<repeats;r++)out.push(await one(kind,n,m,r,!!hook));
    return out;
  }

  window.__lt12={run,setup,settle,tripText,cards};
  return true;
})()"""


def build_id():
    return json.loads((APP / "build-manifest.json").read_text())["version"]


def source_page(module_path=None):
    """index-working-test.html с модулем anim-speeds из исходника или из файла.

    Сборка не выполняется, файлы не пишутся: подмена живёт только в ответе
    локального http-сервера. Модуль состоит из одного файла, поэтому подмена
    точная (никаких «соседних» файлов модуля нет).

    --module PATH позволяет прогнать сценарий на произвольной копии модуля
    (например, на версии из BASE через `git show`), не трогая рабочий исходник.
    """
    html = (ROOT / "index-working-test.html").read_text()
    tag = re.search(
        r'<script[^>]*src="\./working-test/build/[0-9a-f]+/anim-speeds\.js"[^>]*></script>',
        html)
    if not tag:
        raise SystemExit("в index-working-test.html не найден тег модуля anim-speeds")
    if html.count(tag.group(0)) != 1:
        raise SystemExit("в index-working-test.html найдено несколько тегов anim-speeds — подмена неоднозначна")
    path = Path(module_path) if module_path else (SOURCE / ANIM_MODULE)
    body = path.read_text()
    if "</script" in body:
        raise SystemExit("в исходнике anim-speeds есть '</script' — inline-подмена невозможна")
    digest = hashlib.sha256(body.encode("utf-8")).hexdigest()
    print("РЕЖИМ: модуль", path, "(сборка", build_id() + ")")
    print("ИСХОДНИК SHA-256:", digest, "(%d байт)" % len(body.encode("utf-8")))
    return html.replace(tag.group(0), "<script>\n" + body + "\n</script>")


def make_handler(page_override=None):
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

        def do_GET(self):
            if page_override is not None and self.path.split("?")[0] == PAGE_PATH:
                body = page_override.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            super().do_GET()

    return Handler


def stats12(values):
    """Медиана, p90, минимум и максимум — тем же способом, что в замере BASE."""
    s = sorted(values)
    n = len(s)
    if not n:
        return None
    med = s[n // 2] if n % 2 else (s[n // 2 - 1] + s[n // 2]) / 2
    p90 = s[min(n - 1, int(0.9 * (n - 1)))]
    return {"n": n, "median": round(med, 1), "p90": round(p90, 1),
            "min": round(s[0], 1), "max": round(s[-1], 1)}


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--source", action="store_true",
                        help="подставить модуль anim-speeds из исходника (без сборки)")
    parser.add_argument("--module", default=None,
                        help="файл модуля anim-speeds для подмены (например, копия из BASE)")
    parser.add_argument("--headed", action="store_true",
                        help="показать окно браузера (по умолчанию локально, не в CI)")
    parser.add_argument("--headless", action="store_true",
                        help="без окна (по умолчанию в CI)")
    parser.add_argument("--chromium", default=None,
                        help="путь к исполняемому файлу Chromium (по умолчанию — из Playwright)")
    args = parser.parse_args()
    sandbox = os.environ.get("PLAYWRIGHT_CHROMIUM_SANDBOX", "1") != "0"
    # Окно: в CI его нет, локально оно обязано быть на видимом рабочем столе.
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

    # RED и предполётная числовая проверка: только входные числа, без браузера
    # и без создания данных приложения. Старое намерение P6 (20→21) обязано
    # получить отказ ДО записи; штатные составы (FIX 30×20, P6 30×(t1=19),
    # R12 30×20 и 10×10) укладываются в предел 30×20.
    numeric_limit_selftest()
    preflight_fixture("FIX S1–S9/P1–P5", lambda n: TRIPS)
    preflight_fixture_p6()
    for kind, n, m in (("short", 30, 20), ("long", 30, 20),
                       ("short", 10, 10), ("long", 10, 10)):
        preflight_r12(kind, n, m)

    page_override = source_page(args.module) if (args.source or args.module) else None
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(page_override))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = "http://127.0.0.1:%d" % server.server_port

    failures = []
    results = {}
    external = []
    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(executable_path=args.chromium, headless=headless,
                                           chromium_sandbox=sandbox)
            try:
                context = browser.new_context(viewport={"width": 393, "height": 852},
                                              device_scale_factor=3, is_mobile=True,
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
                page.goto(base_url + PAGE_PATH, wait_until="domcontentloaded")
                page.wait_for_timeout(2500)
                page.evaluate(FIX)
                page.evaluate(HELPER)
                page.evaluate("() => window.__lt.settleNow()")
                external_boot = list(external)
                del external[:]

                def check(name, ok, message):
                    if not ok:
                        failures.append(name + ": " + message)

                def check_noop(name, r):
                    """Критерий п.11: повтор ничего не меняет и не теряет фокус."""
                    check(name, r["count"] == TRUCKS and r["kept"] == TRUCKS,
                          "повтор потерял карточки: %d, сохранено по identity %d из %d"
                          % (r["count"], r["kept"], TRUCKS))
                    check(name, not r["replaced"],
                          "повтор заменил карточки: %r" % r["replaced"][:5])
                    check(name, not r["addedOnly"] and not r["gone"],
                          "повтор добавил/удалил узлы: %r / %r"
                          % (r["addedOnly"][:5], r["gone"][:5]))
                    check(name, not r["structural"],
                          "прямые childList-мутации списка: %d (%r)"
                          % (len(r["structural"]), r["structural"][:5]))
                    check(name, r["records"] == 0,
                          "наблюдатель списка записал %d мутаций" % r["records"])
                    check(name, r["orderSame"] and r["parents"] and not r["stray"],
                          "после повтора порядок/родитель/посторонние узлы: %r %r %r"
                          % (r["orderSame"], r["parents"], r["stray"]))
                    check(name, r["focusKept"] is True,
                          "повтор потерял фокус: запрошен=%r, сохранён=%r, "
                          "узел подключён=%r, activeElement=body=%r"
                          % (r["focusRequested"], r["focusKept"],
                             r["focusedConnected"], r["activeIsBody"]))
                    check(name, r["animating"] is False,
                          "повтор поднял замок анимации")

                base = page.evaluate("() => ({count: window.__lt.cards().length, "
                                     "ids: window.__lt.ids(), stray: window.__lt.stray(), "
                                     "trips: state.logs.length})")
                results["base"] = base
                check("база", base["count"] == TRUCKS,
                      "на линии %d карточек вместо %d" % (base["count"], TRUCKS))
                check("база", base["trips"] == TRUCKS * TRIPS,
                      "рейсов %d вместо %d (предел 30×20)"
                      % (base["trips"], TRUCKS * TRIPS))
                if base["ids"] != ["t%d" % n for n in range(1, TRUCKS + 1)]:
                    failures.append("база: порядок карточек не t1…t30: " + repr(base["ids"]))

                # ===== S1: правка одной машины =====
                s1 = page.evaluate("""async () => {
                  state.truckStatus.t17.lastLoadTimestamp = Date.now();
                  return window.__lt.render();
                }""")
                results["S1"] = s1
                check("S1", s1["count"] == TRUCKS,
                      "после правки %d карточек вместо %d" % (s1["count"], TRUCKS))
                check("S1", len(s1["replaced"]) <= 1,
                      "заменено карточек %d (допустимо ≤1): %r"
                      % (len(s1["replaced"]), s1["replaced"][:5]))
                check("S1", len(s1["removedOnly"]) <= 1 and len(s1["addedOnly"]) <= 1,
                      "удалено/добавлено узлов %d/%d (допустимо ≤1)"
                      % (len(s1["removedOnly"]), len(s1["addedOnly"])))
                check("S1", s1["kept"] >= TRUCKS - 1,
                      "сохранено по идентичности %d карточек из %d" % (s1["kept"], TRUCKS))
                check("S1", s1["afterIds"] == s1["beforeIds"],
                      "порядок изменился без причины: %r → %r"
                      % (s1["beforeIds"], s1["afterIds"]))
                check("S1", s1["unique"] and s1["parents"],
                      "нарушен инвариант «один узел на id / один родитель»")
                check("S1", not s1["stray"], "в списке остались посторонние узлы: %r" % s1["stray"])
                check("S1", s1["sync"] <= 14.8,
                      "синхронная часть правки %.2f мс (порог 14.8 мс)" % s1["sync"])
                check("S1", s1["animating"] is False,
                      "правка содержимого подняла замок анимации (дёргание всех карточек)")

                # ===== S2: повтор без изменений — только замер (граница п.11) =====
                s2 = page.evaluate("() => window.__lt.render()")
                results["S2"] = s2
                check("S2", s2["count"] == TRUCKS and s2["unique"],
                      "повтор без изменений потерял карточки: %d, unique=%r"
                      % (s2["count"], s2["unique"]))

                # ===== S3: машина ушла с линии =====
                s3 = page.evaluate("""async () => {
                  state.truckStatus.t5.onLine = false;
                  return window.__lt.render();
                }""")
                results["S3"] = s3
                check("S3", s3["count"] == TRUCKS - 1,
                      "после снятия машины %d карточек вместо %d"
                      % (s3["count"], TRUCKS - 1))
                check("S3", s3["gone"] == ["t5"], "исчезли не те карточки: %r" % s3["gone"])
                check("S3", len(s3["replaced"]) == 0,
                      "вместе с одной машиной заменены карточки: %r" % s3["replaced"][:5])
                check("S3", len(s3["removedOnly"]) == 1 and not s3["addedOnly"],
                      "удалено/добавлено узлов %d/%d (ожидалось 1/0)"
                      % (len(s3["removedOnly"]), len(s3["addedOnly"])))
                check("S3", s3["afterIds"] == [i for i in s3["beforeIds"] if i != "t5"],
                      "порядок оставшихся карточек изменился")

                # ===== S4: машина вернулась =====
                s4 = page.evaluate("""async () => {
                  state.truckStatus.t5.onLine = true;
                  return window.__lt.render();
                }""")
                results["S4"] = s4
                check("S4", s4["count"] == TRUCKS,
                      "после возврата %d карточек вместо %d" % (s4["count"], TRUCKS))
                check("S4", s4["fresh"] == ["t5"],
                      "новых узлов не один: %r" % s4["fresh"])
                check("S4", len(s4["replaced"]) == 0,
                      "вернувшаяся машина пересоздала чужие карточки: %r" % s4["replaced"][:5])
                check("S4", len(s4["addedOnly"]) == 1,
                      "добавлено узлов %d вместо одного" % len(s4["addedOnly"]))
                check("S4", s4["afterIds"] == s4["beforeIds"][:4] + ["t5"] + s4["beforeIds"][4:],
                      "вернувшаяся машина встала не на своё место: %r" % s4["afterIds"])

                # ===== S5: перестановка =====
                s5 = page.evaluate("""async () => {
                  const stamp = Date.now() + 60000;
                  state.logs.filter(l => l.truckId === 't17').forEach((l, i) => {
                    l.timestamp = stamp + i;
                  });
                  return window.__lt.render();
                }""")
                results["S5"] = s5
                expected5 = ["t%d" % n for n in range(1, 17)] \
                    + ["t%d" % n for n in range(18, 31)] + ["t17"]
                check("S5", s5["afterIds"] == expected5,
                      "порядок после перестановки неверный: %r" % s5["afterIds"])
                # В S5 меняются только метки времени рейсов: это порядок и живые
                # значения, но не разметка карточки. Значит, пересоздавать нельзя
                # ни одну карточку — ни переехавшую, ни соседние.
                check("S5", len(s5["replaced"]) == 0,
                      "перестановка пересоздала карточки: %r" % s5["replaced"][:5])
                check("S5", s5["moved"] > 0, "узлы не переехали (moved=0)")
                check("S5", len(s5["addedOnly"]) == 0 and len(s5["removedOnly"]) == 0,
                      "при перестановке добавлено/удалено узлов %d/%d"
                      % (len(s5["addedOnly"]), len(s5["removedOnly"])))
                check("S5", s5["kept"] == TRUCKS,
                      "после перестановки сохранено %d узлов из %d" % (s5["kept"], TRUCKS))

                # ===== S6: один узел на id, один родитель =====
                s6 = page.evaluate("""() => {
                  const ids = window.__lt.ids();
                  return {ids, unique: new Set(ids).size === ids.length,
                    count: ids.length,
                    parents: window.__lt.cards().every(c =>
                      c.parentElement === document.getElementById('trucksLineList')),
                    stray: window.__lt.stray()};
                }""")
                results["S6"] = s6
                check("S6", s6["unique"], "на один id несколько узлов: %r" % s6["ids"])
                check("S6", s6["count"] == TRUCKS, "карточек %d вместо %d" % (s6["count"], TRUCKS))
                check("S6", s6["parents"], "у карточки не тот родитель")
                check("S6", not s6["stray"], "посторонние узлы в списке: %r" % s6["stray"])

                # ===== S7: пустая линия и возврат =====
                s7a = page.evaluate("""async () => {
                  Object.keys(state.truckStatus).forEach(id => { state.truckStatus[id].onLine = false; });
                  const r = await window.__lt.render();
                  return {...r, stray: window.__lt.stray(),
                    text: (document.getElementById('trucksLineList').textContent || '').trim()};
                }""")
                results["S7_off"] = s7a
                check("S7", s7a["count"] == 0,
                      "при пустой линии остались карточки: %d" % s7a["count"])
                check("S7", any("form-card" in s for s in s7a["stray"]),
                      "нет заглушки «Нет машин»: %r" % s7a["stray"])
                check("S7", "Нет машин" in s7a["text"],
                      "заглушка без текста: %r" % s7a["text"][:60])
                s7b = page.evaluate("""async () => {
                  Object.keys(state.truckStatus).forEach(id => { state.truckStatus[id].onLine = true; });
                  const r = await window.__lt.render();
                  return {...r, stray: window.__lt.stray()};
                }""")
                results["S7_on"] = s7b
                check("S7", s7b["count"] == TRUCKS,
                      "после возврата %d карточек вместо %d" % (s7b["count"], TRUCKS))
                check("S7", s7b["unique"] and s7b["parents"],
                      "после возврата нарушен инвариант «один узел на id / один родитель»")
                check("S7", not s7b["stray"],
                      "после возврата остались следы заглушки: %r" % s7b["stray"])

                # ===== S8: сбой вставки внутри отрисовки =====
                s8 = page.evaluate("""async () => {
                  const list = document.getElementById('trucksLineList');
                  const stamp = Date.now() + 120000;
                  state.logs.filter(l => l.truckId === 't1').forEach((l, i) => {
                    l.timestamp = stamp + i;
                  });
                  let thrown = false, error = null;
                  const boom = () => {
                    if (!thrown) { thrown = true; throw new Error('искусственный сбой вставки'); }
                  };
                  list.insertBefore = boom;
                  list.appendChild = boom;
                  try { window.renderLine(); } catch (e) { error = String(e && e.message); }
                  delete list.insertBefore;
                  delete list.appendChild;
                  await window.__lt.settleNow();
                  const mid = {ids: window.__lt.ids(), stray: window.__lt.stray()};
                  const after = await window.__lt.render();
                  // Анимация после обычной отрисовки могла ещё идти: ждём её
                  // конца, иначе «замок поднят» — это просто идущая анимация.
                  const settled = await window.__lt.settleNow();
                  after.animating = !!window.__lineAnimating;
                  after.settled = settled;
                  return {thrown, error, mid, after};
                }""")
                results["S8"] = s8
                check("S8", s8["thrown"] and s8["error"],
                      "сбой вставки не сработал — проверка недостоверна: %r" % s8["error"])
                check("S8", s8["after"]["count"] == TRUCKS,
                      "после сбоя и обычной отрисовки %d карточек вместо %d"
                      % (s8["after"]["count"], TRUCKS))
                check("S8", s8["after"]["unique"] and s8["after"]["parents"],
                      "после сбоя появились дубли или чужой родитель")
                check("S8", not s8["after"]["stray"],
                      "после сбоя в списке посторонние узлы: %r" % s8["after"]["stray"])
                check("S8", s8["after"]["animating"] is False,
                      "после сбоя замок анимации остался поднятым")

                # ===== S9: декораторы живы после правки =====
                page.evaluate(FIX)
                page.evaluate(HELPER)
                s9 = page.evaluate("""async () => {
                  offlinePendingForTruck = id => id === 't17';
                  state.truckStatus.t17.lastLoadTimestamp = Date.now();
                  window.renderLine();
                  await window.__lt.settleNow();
                  await new Promise(r => setTimeout(r, 700));
                  const before = window.__lt.decorAll();
                  const edit = window.__lt.render();
                  const r = await edit;
                  await new Promise(r2 => setTimeout(r2, 700));
                  const after = window.__lt.decorAll();
                  const lost = {};
                  Object.keys(before).forEach(id => {
                    if (!after[id]) { lost[id] = 'карточка исчезла'; return; }
                    ['gear', 'miniRow'].forEach(k => {
                      if (before[id][k] && !after[id][k]) lost[id] = 'потерян ' + k;
                    });
                    ['offline', 'canHold'].forEach(k => {
                      if (before[id][k] && !after[id][k]) lost[id] = 'потерян ' + k;
                    });
                    if (before[id].coin > 0 && after[id].coin < before[id].coin) {
                      lost[id] = 'потеряна монетка';
                    }
                  });
                  return {replaced: r.replaced, kept: r.kept,
                    before17: before['t17'], after17: after['t17'],
                    gears: Object.keys(after).filter(id => after[id].gear).length,
                    coins: Object.keys(after).reduce((s, id) => s + after[id].coin, 0),
                    lost};
                }""")
                results["S9"] = s9
                check("S9", s9["after17"] and s9["after17"]["gear"],
                      "у правленой карточки нет шестерёнки направления")
                check("S9", s9["after17"] and s9["after17"]["miniRow"],
                      "у правленой карточки нет общей строки со значками")
                check("S9", s9["after17"] and s9["after17"]["canHold"],
                      "у правленой карточки пропала метка удержания сброса таймера")
                check("S9", s9["after17"] and s9["after17"]["offline"],
                      "у правленой карточки пропала метка офлайн-ожидания")
                check("S9", s9["gears"] == TRUCKS,
                      "шестерёнка есть у %d карточек из %d" % (s9["gears"], TRUCKS))
                check("S9", not s9["lost"],
                      "после правки потеряны декорации: %r" % s9["lost"])
                check("S9", len(s9["replaced"]) <= 1,
                      "при правке заменено карточек %d (допустимо ≤1)" % len(s9["replaced"]))

                # ===== Пункт 11: повтор без изменений =====
                page.evaluate(FIX)
                page.evaluate(HELPER)
                page.evaluate("() => window.__lt.settleNow()")

                # P1: повтор с теми же данными, фокус на кнопке «Приехал» t17.
                # Дополнительно считаем обращения к функциям разметки: повтор без
                # изменений не должен даже собирать HTML карточек (ключ данных
                # сравнивается до сборки). Это наблюдаемое следствие раннего выхода.
                p1 = page.evaluate("""async () => {
                  const wrap = name => {
                    const orig = window[name];
                    if (typeof orig !== 'function' || orig.__counted) return;
                    const w = function () { window.__markupCalls++; return orig.apply(this, arguments); };
                    w.__counted = true;
                    window[name] = w;
                  };
                  window.__markupCalls = 0;
                  wrap('escapeHtml'); wrap('formatLoadAge'); wrap('truckPhoneIcon');
                  const r = await window.__lt.noopMeasure('t17');
                  r.markupCalls = window.__markupCalls;
                  return r;
                }""")
                results["P1"] = p1
                check_noop("P1", p1)
                check("P1", p1["markupCalls"] == 0,
                      "повтор без изменений заново собирал разметку карточек: "
                      "%d обращений к escapeHtml/formatLoadAge/truckPhoneIcon"
                      % p1["markupCalls"])

                # P2: правка одной машины, затем сразу повтор.
                p2 = page.evaluate("""async () => {
                  state.truckStatus.t17.lastLoadTimestamp = Date.now();
                  const changed = await window.__lt.render();
                  const again = await window.__lt.noopMeasure('t10');
                  return {changed, again};
                }""")
                results["P2"] = p2
                check("P2", len(p2["changed"]["replaced"]) <= 1,
                      "правка заменила карточек %d (допустимо ≤1)"
                      % len(p2["changed"]["replaced"]))
                check("P2", p2["changed"]["kept"] >= TRUCKS - 1,
                      "правка сохранила %d узлов из %d"
                      % (p2["changed"]["kept"], TRUCKS))
                check_noop("P2", p2["again"])

                # P3: смена смены и возврат — ключ обязан инвалидироваться.
                p3 = page.evaluate("""async () => {
                  state.shift.id = 's2';
                  const moved = await window.__lt.render();
                  const card1 = document.querySelector(
                    '.truck-card[data-truck-id="t1"] .info-trip');
                  const textNew = card1 ? card1.textContent.trim() : null;
                  state.shift.id = 's';
                  const back = await window.__lt.render();
                  const card2 = document.querySelector(
                    '.truck-card[data-truck-id="t1"] .info-trip');
                  const textBack = card2 ? card2.textContent.trim() : null;
                  const again = await window.__lt.noopMeasure('t10');
                  return {moved, textNew, back, textBack, again};
                }""")
                results["P3"] = p3
                check("P3", p3["textNew"] is not None and "Нет рейсов" in p3["textNew"],
                      "после смены смены карточка не обновилась: %r" % p3["textNew"])
                check("P3", p3["textBack"] is not None and "20-й рейс" in p3["textBack"],
                      "после возврата смены карточка не обновилась: %r" % p3["textBack"])
                check("P3", p3["back"]["count"] == TRUCKS,
                      "после возврата смены карточек %d вместо %d"
                      % (p3["back"]["count"], TRUCKS))
                check_noop("P3", p3["again"])

                # P4: пустая линия дважды — заглушка не переписывается.
                p4 = page.evaluate("""async () => {
                  Object.keys(state.truckStatus).forEach(id => {
                    state.truckStatus[id].onLine = false;
                  });
                  await window.__lt.settleNow();
                  window.renderLine();
                  const stub1 = document.querySelector('#trucksLineList .form-card');
                  window.renderLine();
                  const stub2 = document.querySelector('#trucksLineList .form-card');
                  const stray = window.__lt.stray();
                  const text = stub2 ? stub2.textContent.trim() : null;
                  Object.keys(state.truckStatus).forEach(id => {
                    state.truckStatus[id].onLine = true;
                  });
                  const back = await window.__lt.render();
                  return {sameStub: !!stub1 && stub1 === stub2, stray, text, back};
                }""")
                results["P4"] = p4
                check("P4", p4["text"] and "Нет машин" in p4["text"],
                      "заглушка без текста: %r" % p4["text"])
                check("P4", p4["sameStub"],
                      "повтор на пустой линии переписал заглушку «Нет машин»")
                check("P4", p4["back"]["count"] == TRUCKS and not p4["back"]["stray"],
                      "после возврата машин %d карточек, посторонние: %r"
                      % (p4["back"]["count"], p4["back"]["stray"]))

                # P5: после пропуска живы декораторы и таймеры тикают без отрисовки.
                p5 = page.evaluate("""async () => {
                  offlinePendingForTruck = id => id === 't17';
                  window.renderLine();
                  await window.__lt.settleNow();
                  await new Promise(r => setTimeout(r, 1200));
                  const decorBefore = window.__lt.decorAll();
                  const cd = () => {
                    const el = document.querySelector(
                      '.truck-card[data-truck-id="t17"] .cooldown-timer');
                    return el ? el.textContent : null;
                  };
                  const cooldownBefore = cd();
                  const r = await window.__lt.noopMeasure('t10');
                  const decorAfter = window.__lt.decorAll();
                  const lost = {};
                  Object.keys(decorBefore).forEach(id => {
                    const a = decorAfter[id];
                    if (!a) { lost[id] = 'карточка исчезла'; return; }
                    ['gear', 'miniRow', 'offline', 'canHold'].forEach(k => {
                      if (decorBefore[id][k] && !a[k]) lost[id] = 'потерян ' + k;
                    });
                    if (decorBefore[id].coin > 0 && a.coin < decorBefore[id].coin) {
                      lost[id] = 'потеряна монетка';
                    }
                  });
                  const coins = m => Object.keys(m).reduce((s, id) => s + m[id].coin, 0);
                  await new Promise(r2 => setTimeout(r2, 1300));
                  const cooldownAfter = cd();
                  return {r, lost, coinsBefore: coins(decorBefore),
                    coinsAfter: coins(decorAfter),
                    gears: Object.keys(decorAfter).filter(id => decorAfter[id].gear).length,
                    offline17: !!(decorAfter['t17'] && decorAfter['t17'].offline),
                    cooldownBefore, cooldownAfter};
                }""")
                results["P5"] = p5
                check_noop("P5", p5["r"])
                check("P5", not p5["lost"],
                      "после пропуска потеряны декорации: %r" % p5["lost"])
                check("P5", p5["gears"] == TRUCKS,
                      "шестерёнка есть у %d карточек из %d" % (p5["gears"], TRUCKS))
                check("P5", p5["coinsAfter"] == p5["coinsBefore"],
                      "монетки после пропуска: было %d, стало %d"
                      % (p5["coinsBefore"], p5["coinsAfter"]))
                check("P5", p5["offline17"],
                      "у t17 пропала офлайн-метка после пропуска")
                check("P5", p5["cooldownBefore"] and p5["cooldownAfter"]
                      and p5["cooldownBefore"] != p5["cooldownAfter"],
                      "таймер ходки не тикает без отрисовки: %r → %r"
                      % (p5["cooldownBefore"], p5["cooldownAfter"]))

                # P6: только для P6 t1 начинается с 19 рейсов (остальные 29 —
                # по 20), поэтому добавление нового рейса даёт ровно предел 20,
                # а не запрещённый 21-й. S1–S9 и P1–P5 уже прошли на FIX 30×20.
                page.evaluate("() => window.__lt.settleNow()")
                page.evaluate(FIX_P6)
                page.evaluate(HELPER)
                page.evaluate("() => window.__lt.settleNow()")
                p6_pre = page.evaluate("""() => {
                  const logs = getLogs();
                  const per = {};
                  logs.forEach(l => { per[l.truckId] = (per[l.truckId] || 0) + 1; });
                  const t1 = document.querySelector(
                    '.truck-card[data-truck-id="t1"] .info-trip');
                  const firstB = t1 && t1.querySelector('b');
                  return {active: getActiveLineIds().length, records: logs.length,
                    t1: per['t1'] || 0,
                    max: Math.max.apply(null, Object.values(per)),
                    per,
                    tripText: t1 ? t1.textContent.replace(/\\s+/g, ' ').trim() : null,
                    firstB: firstB ? firstB.textContent.trim() : null};
                }""")
                results["P6_pre"] = p6_pre
                check("P6 подготовка", p6_pre["active"] == TRUCKS,
                      "перед P6 на линии %d машин вместо %d"
                      % (p6_pre["active"], TRUCKS))
                check("P6 подготовка", p6_pre["records"] == TRUCKS * TRIPS - 1,
                      "перед P6 записей %d вместо %d (t1=19, остальные по 20)"
                      % (p6_pre["records"], TRUCKS * TRIPS - 1))
                check("P6 подготовка", p6_pre["t1"] == 19,
                      "перед P6 у t1 %d рейсов вместо 19" % p6_pre["t1"])
                check("P6 подготовка", p6_pre["max"] <= MAX_TRIPS,
                      "перед P6 максимум рейсов на машину %d > %d"
                      % (p6_pre["max"], MAX_TRIPS))
                check("P6 подготовка",
                      p6_pre["firstB"] == "19-й рейс"
                      and p6_pre["tripText"] == "19-й рейс · 228 м³",
                      "перед P6 подпись t1 не «19-й рейс · 228 м³»: %r / %r"
                      % (p6_pre["firstB"], p6_pre["tripText"]))

                # P6: ключ описывает все поля разметки — каждое изменение
                # обязано перестроить карточку (иначе ранний выход оставит старое).
                p6 = page.evaluate("""async () => {
                  const list = document.getElementById('trucksLineList');
                  const card = () => list.querySelector('.truck-card[data-truck-id="t1"]');
                  const out = [];
                  const step = async (name, mutate, verify) => {
                    await window.__lt.settleNow();
                    const before = card();
                    mutate();
                    await window.__lt.render();
                    await window.__lt.settleNow();
                    const after = card();
                    const d = verify(after);
                    const detail = (d && typeof d === 'object') ? d : null;
                    out.push({name, replaced: !!before && !!after && after !== before,
                      verify: !!(d === true || (detail && detail.ok)), detail});
                  };
                  // Третье состояние ТТН: 'pending' (офлайн-проекция
                  // core/16-offline-replay.js:203,645 — «отметка ещё не
                  // подтверждена сервером»). В разметке это не то же самое,
                  // что null: кнопка ТТН уже активна, подпись «ТТН забрана»,
                  // а «Больше не приедет» заблокирована (buildCard использует
                  // ttn как truthy). Ключ обязан различать три состояния.
                  await step('ttnPending',
                    () => { state.truckStatus.t1.ttnStatus = 'pending'; },
                    n => {
                      if (!n) return {ok: false};
                      const ttn = n.querySelector('.btn-ttn');
                      const noRet = n.querySelector('.btn-no-return');
                      const d = {
                        active: !!(ttn && ttn.classList.contains('active-ttn')),
                        aria: !!ttn && ttn.getAttribute('aria-label') === 'ТТН забрана',
                        noReturnDisabled: !!noRet && noRet.disabled === true,
                        ttnEnabled: !!ttn && ttn.disabled === false,
                        // 'pending' — не «ТТН забрана» окончательно: карточка
                        // не гаснет (faded требует ttnStatus === true).
                        notFaded: !n.classList.contains('faded')
                      };
                      d.ok = d.active && d.aria && d.noReturnDisabled
                        && d.ttnEnabled && d.notFaded;
                      return d;
                    });
                  await step('brand',
                    () => { state.trucks.find(t => t.id === 't1').brand = 'КАМАЗ-Проверка'; },
                    n => n && n.querySelector('.truck-brand')
                      && n.querySelector('.truck-brand').textContent.includes('КАМАЗ-Проверка'));
                  await step('ttn',
                    () => { state.truckStatus.t1.ttnStatus = true; },
                    n => n && n.classList.contains('faded')
                      && !!n.querySelector('.btn-ttn.active-ttn'));
                  await step('noReturn',
                    () => { state.truckStatus.t1.noReturn = true; },
                    n => n && n.classList.contains('faded') && !!n.querySelector('.absent-mark'));
                  await step('arrive',
                    () => { state.truckStatus.t1.arriveStatus = '09:41';
                      state.truckStatus.t1.arriveBy = 'Проверка';
                      state.truckStatus.t1.arriveTimestamp = Date.now(); },
                    n => n && n.querySelector('.card-arrival-author')
                      && n.querySelector('.card-arrival-author').textContent.includes('Проверка'));
                  // Шаг trip — добавление НОВОГО рейса к t1. Сначала проверяем
                  // реальный состав линии и подпись «19-й рейс» ДО push, считаем
                  // пределы каждой машины с учётом планируемой вставки и только
                  // затем пишем. После +1 подпись обязана стать ровно «20-й рейс»
                  // в первом <b> .info-trip (не подстрока объёма) и «20-й рейс ·
                  // … м³» целиком для обычной машины.
                  await window.__lt.settleNow();
                  const tripBeforeCard = card();
                  const tripBeforeNode = tripBeforeCard
                    && tripBeforeCard.querySelector('.info-trip');
                  const tripBeforeFirstB = tripBeforeNode
                    && tripBeforeNode.querySelector('b');
                  const tripBeforeFirst = tripBeforeFirstB
                    ? tripBeforeFirstB.textContent.trim() : null;
                  const tripBeforeText = tripBeforeNode
                    ? tripBeforeNode.textContent.replace(/\\s+/g, ' ').trim() : null;
                  const activeIds = getActiveLineIds();
                  const activeSet = new Set(activeIds);
                  const logsBefore = getLogs();
                  const perBefore = {};
                  logsBefore.forEach(l => {
                    perBefore[l.truckId] = (perBefore[l.truckId] || 0) + 1;
                  });
                  const t1LogsBefore = logsBefore.filter(l => l.truckId === 't1');
                  const volBefore = t1LogsBefore.reduce(
                    (s, l) => s + (Number(l.volume) || 0), 0);
                  const planned = {id: 'l1_extra', truckId: 't1', volume: 7,
                    timestamp: Date.now() + 500000, shiftId: 's'};
                  const plannedPer = Object.assign({}, perBefore);
                  plannedPer[planned.truckId] = (plannedPer[planned.truckId] || 0) + 1;
                  const outside = Object.keys(perBefore).filter(id => !activeSet.has(id));
                  const maxBefore = Math.max(0, ...Object.values(perBefore));
                  const maxPlanned = Math.max(0, ...Object.values(plannedPer));
                  const expectedBefore = '19-й рейс · ' + volBefore + ' м³';
                  const expectedAfter = '20-й рейс · ' + (volBefore + 7) + ' м³';
                  const precheck = {
                    activeTrucks: activeIds.length,
                    trucksOk: activeIds.length <= 30,
                    recordsBefore: logsBefore.length,
                    outsideRecords: outside,
                    recordsOnLine: outside.length === 0,
                    t1Before: perBefore['t1'] || 0,
                    t1Exact: (perBefore['t1'] || 0) === 19,
                    perTruckBefore: perBefore,
                    maxBefore,
                    limitsBeforeOk: Object.values(perBefore).every(n => n <= 20),
                    plannedTruck: planned.truckId,
                    plannedShiftOk: planned.shiftId === state.shift.id,
                    plannedIdNew: !logsBefore.some(l => l.id === planned.id),
                    t1After: plannedPer['t1'],
                    maxAfter: maxPlanned,
                    limitsAfterOk: Object.values(plannedPer).every(n => n <= 20),
                    labelBeforeFirst: tripBeforeFirst,
                    labelBeforeText: tripBeforeText,
                    labelBeforeOk: tripBeforeFirst === '19-й рейс'
                      && tripBeforeText === expectedBefore
                  };
                  const allowed = precheck.trucksOk && precheck.recordsOnLine
                    && precheck.t1Exact && precheck.limitsBeforeOk
                    && precheck.plannedShiftOk && precheck.plannedIdNew
                    && precheck.limitsAfterOk && precheck.labelBeforeOk;
                  if (allowed) {
                    state.logs.push(planned);
                    await window.__lt.render();
                    await window.__lt.settleNow();
                  }
                  const tripAfterCard = allowed ? card() : tripBeforeCard;
                  const tripAfterNode = tripAfterCard
                    && tripAfterCard.querySelector('.info-trip');
                  const tripAfterFirstB = tripAfterNode
                    && tripAfterNode.querySelector('b');
                  const tripAfterFirst = tripAfterFirstB
                    ? tripAfterFirstB.textContent.trim() : null;
                  const tripAfterText = tripAfterNode
                    ? tripAfterNode.textContent.replace(/\\s+/g, ' ').trim() : null;
                  const logsAfter = getLogs();
                  const perAfter = {};
                  logsAfter.forEach(l => {
                    perAfter[l.truckId] = (perAfter[l.truckId] || 0) + 1;
                  });
                  const maxAfter = Math.max(0, ...Object.values(perAfter));
                  const tripDetail = {
                    ok: allowed && !!tripAfterCard && tripAfterCard !== tripBeforeCard
                      && tripAfterFirst === '20-й рейс'
                      && tripAfterText === expectedAfter
                      && (perAfter['t1'] || 0) === 20
                      && maxAfter <= 20
                      && logsAfter.length === logsBefore.length + 1,
                    added: allowed,
                    limits: {maxTrucks: 30, maxTrips: 20},
                    before: {trucks: activeIds.length, records: logsBefore.length,
                      t1: precheck.t1Before, max: maxBefore,
                      label: tripBeforeText, firstB: tripBeforeFirst},
                    planned: {truck: planned.truckId, t1After: plannedPer['t1'],
                      maxAfter: maxPlanned, withinLimit: precheck.limitsAfterOk},
                    after: {trucks: activeIds.length, records: logsAfter.length,
                      t1: perAfter['t1'] || 0, max: maxAfter,
                      label: tripAfterText, firstB: tripAfterFirst},
                    perTruckBefore: perBefore,
                    perTruckAfter: perAfter,
                    precheck
                  };
                  out.push({name: 'trip',
                    replaced: !!tripBeforeCard && !!tripAfterCard
                      && tripAfterCard !== tripBeforeCard,
                    verify: !!tripDetail.ok, detail: tripDetail});
                  await step('phone',
                    () => { truckPhoneRows.set('t1',
                      {phone: '+79990001122', driverName: 'Тест'}); },
                    n => n && !!n.querySelector('.truck-phone-btn.tp-has-phone'));
                  return out;
                }""")
                results["P6"] = p6
                for item in p6:
                    check("P6", item["replaced"],
                          "изменение «%s» не перестроило карточку (устаревший ключ)"
                          % item["name"])
                    check("P6", item["verify"],
                          "изменение «%s» не отразилось в разметке" % item["name"])

                # ===== Пункт 12: данные не ждут анимацию =====
                # Событие Б (чужой снимок) приходит через 200 мс после старта
                # штатной анимации события А. Метрика — T_visible − T_receive,
                # а не длительность движения: движение (totalDur) не трогаем.
                page.evaluate(HELPER12)
                r12 = {}
                for kind, n, m in (("short", 30, 20), ("long", 30, 20),
                                   ("short", 10, 10), ("long", 10, 10)):
                    key = "%s-%dx%d" % (kind, n, m)
                    r12[key] = page.evaluate(
                        "async (a) => window.__lt12.run(a.kind, a.n, a.m, a.repeats)",
                        {"kind": kind, "n": n, "m": m, "repeats": R12_REPEATS})
                    results["R12_" + key] = r12[key]
                    runs = r12[key]
                    deltas = [r["delta"] for r in runs if r["how"] == "mutation"]
                    st = stats12(deltas)
                    check("R12 " + key, len(runs) == R12_REPEATS,
                          "прогонов %d вместо %d" % (len(runs), R12_REPEATS))
                    check("R12 " + key,
                          all(r["animStarted"] and r["animRunning"] for r in runs),
                          "анимация события А не шла — замер недостоверен: %r"
                          % [(r["animStarted"], r["animRunning"]) for r in runs])
                    check("R12 " + key,
                          all(100 <= r["receiveAfterAnimStart"] <= 800 for r in runs),
                          "событие Б пришло не во время анимации: %r"
                          % [r["receiveAfterAnimStart"] for r in runs])
                    check("R12 " + key,
                          all(r["tripsBefore"] == m - 1 for r in runs),
                          "до события Б у машины не %d рейсов: %r"
                          % (m - 1, [r["tripsBefore"] for r in runs]))
                    check("R12 " + key, st is not None and st["n"] == R12_REPEATS,
                          "второе событие не появилось в DOM за 12 с: %r"
                          % [r["how"] for r in runs])
                    if st:
                        check("R12 " + key, st["p90"] <= 300,
                              "p90 видимости %.1f мс > 300 мс (медиана %.1f, max %.1f)"
                              % (st["p90"], st["median"], st["max"]))
                        check("R12 " + key, st["median"] <= 300,
                              "медиана видимости %.1f мс > 300 мс" % st["median"])
                    check("R12 " + key,
                          all(r["animatingAtVisible"] for r in runs),
                          "событие стало видно уже после конца анимации: %r"
                          % [r["animatingAtVisible"] for r in runs])
                    check("R12 " + key,
                          all(r["renderError"] is None for r in runs),
                          "ошибка пути снимка: %r" % [r["renderError"] for r in runs])
                    check("R12 " + key, all(r["settled"] for r in runs),
                          "анимация не завершилась: %r" % [r["settled"] for r in runs])
                    check("R12 " + key,
                          all(r["finalTrips"] == m and r["maxTripsAnyTruck"] <= 20
                              and r["cards"] == n and r["unique"] for r in runs),
                          "после анимации событие потеряно или нарушен лимит: %r"
                          % [(r["finalTrips"], r["maxTripsAnyTruck"], r["cards"],
                              r["unique"]) for r in runs])
                    check("R12 " + key,
                          all(r["top"] == r["arrivedId"] for r in runs),
                          "порядок по данным не применён: %r"
                          % [(r["top"], r["arrivedId"]) for r in runs])
                    check("R12 " + key,
                          all(r["finalTrip"] and r["finalTrip"].split(" ")[0]
                              == "%d-й" % m for r in runs),
                          "в карточке не новый рейс: %r"
                          % [r["finalTrip"] for r in runs])

                # R5: путь «со стендовым хуком» (features/line-motion-test.js).
                # Хук во время анимации выходит сразу, а вне её чистит список
                # перед базовым рендером — то есть legacy-анимацию он обходит,
                # и `__lineAnimating` не поднимается. Такой прогон НЕ является
                # доказательством 300 мс (мерить нечего), но обязан не терять
                # событие и сохранять верные данные.
                r5 = page.evaluate(
                    "async (a) => window.__lt12.run(a.kind, a.n, a.m, 1, true)",
                    {"kind": "short", "n": 30, "m": 20})
                results["R12_hook-30x20"] = r5
                h = r5[0]
                check("R12 hook", h["animStarted"] is False and h["animRunning"] is False,
                      "стендовый хук не обошёл анимацию — сценарий не тот: %r/%r"
                      % (h["animStarted"], h["animRunning"]))
                check("R12 hook",
                      h["finalTrips"] == 20 and h["maxTripsAnyTruck"] <= 20
                      and h["cards"] == 30 and h["unique"],
                      "с хуком событие потеряно или нарушен лимит: %r"
                      % [(h["finalTrips"], h["maxTripsAnyTruck"], h["cards"],
                          h["unique"])])
                check("R12 hook", h["top"] == h["arrivedId"],
                      "с хуком порядок по данным не применён: %r → %r"
                      % (h["top"], h["arrivedId"]))
                check("R12 hook",
                      h["finalTrip"] and h["finalTrip"].split(" ")[0] == "20-й",
                      "с хуком в карточке не новый рейс: %r" % h["finalTrip"])
                check("R12 hook", h["renderError"] is None and h["settled"],
                      "с хуком ошибка пути снимка или незавершённое состояние: %r/%r"
                      % (h["renderError"], h["settled"]))

                page.wait_for_timeout(200)
                if errors:
                    failures.append("pageerror: " + repr(errors[:3]))
                if external:
                    failures.append("запросы наружу: " + repr(external[:5]))
            finally:
                browser.close()
    finally:
        server.shutdown()

    results["external_boot"] = external_boot
    results["external_scenarios"] = []
    for problem in failures:
        print("ПРОВАЛ:", problem)
    print("ИТОГ:", "OK" if not failures else "%d провалов (RED)" % len(failures))
    for key in ("base", "S1", "S2", "S3", "S4", "S5", "S6", "S7_off", "S7_on", "S8", "S9"):
        if key not in results:
            continue
        value = results[key]
        if key == "S8":
            print("   S8 =", {"thrown": value["thrown"], "error": value["error"],
                              "after": {k: value["after"][k] for k in
                                        ("count", "replaced", "kept", "unique", "animating")}})
            continue
        if not isinstance(value, dict):
            print("  ", key, "=", value)
            continue
        short = {k: value[k] for k in
                 ("count", "kept", "replaced", "gone", "fresh", "moved", "records",
                  "addedOnly", "removedOnly", "sync", "unique", "animating")
                 if k in value}
        if "replaced" in short and isinstance(short["replaced"], list):
            short["replaced"] = len(short["replaced"])
        if "gone" in short and isinstance(short["gone"], list):
            short["gone"] = len(short["gone"])
        if "fresh" in short and isinstance(short["fresh"], list):
            short["fresh"] = len(short["fresh"])
        if "addedOnly" in short:
            short["addedOnly"] = len(short["addedOnly"])
        if "removedOnly" in short:
            short["removedOnly"] = len(short["removedOnly"])
        print("  ", key, "=", short)
    print("   внешних запросов при загрузке:", len(results["external_boot"]))
    def short_noop(r):
        return {k: (len(r[k]) if isinstance(r.get(k), list) else r[k]) for k in
                ("count", "kept", "replaced", "addedOnly", "gone", "structural",
                 "records", "focusKept", "sync") if k in r}
    for key in ("P1", "P2", "P3", "P4", "P5"):
        if key not in results:
            continue
        v = results[key]
        if key == "P1":
            print("   P1 =", dict(short_noop(v), markupCalls=v.get("markupCalls")))
        elif key == "P2":
            print("   P2 changed =", short_noop(v["changed"]))
            print("   P2 no-op   =", short_noop(v["again"]))
        elif key == "P3":
            print("   P3 =", {"textNew": v["textNew"], "textBack": v["textBack"],
                              "back": {k: v["back"][k] for k in ("count", "stray")}})
            print("   P3 no-op =", short_noop(v["again"]))
        elif key == "P4":
            print("   P4 =", {"sameStub": v["sameStub"], "text": v["text"],
                              "stray": v["stray"],
                              "back": {k: v["back"][k] for k in ("count", "stray")}})
        elif key == "P5":
            print("   P5 no-op =", short_noop(v["r"]))
            print("   P5 =", {"lost": v["lost"], "gears": v["gears"],
                              "coinsBefore": v["coinsBefore"], "coinsAfter": v["coinsAfter"],
                              "offline17": v["offline17"],
                              "cooldown": [v["cooldownBefore"], v["cooldownAfter"]]})
    if "P6_pre" in results:
        v = results["P6_pre"]
        print("   P6 подготовка =", {k: v[k] for k in
                                      ("active", "records", "t1", "max",
                                       "tripText", "firstB")})
    if "P6" in results:
        print("   P6 =", [(item["name"], item["replaced"], item["verify"])
                          for item in results["P6"]])
        for item in results["P6"]:
            if item.get("detail"):
                print("      %s detail = %r" % (item["name"], item["detail"]))
    for key in sorted(k for k in results if k.startswith("R12_")):
        runs = results[key]
        deltas = [r["delta"] for r in runs if r["how"] == "mutation"]
        st = stats12(deltas)
        print("  ", key, "=", {
            "delta": st,
            "how": [r["how"] for r in runs],
            "animStarted": [r["animStarted"] for r in runs],
            "animatingAtVisible": [r["animatingAtVisible"] for r in runs],
            "receiveAfterAnimStart": [r["receiveAfterAnimStart"] for r in runs],
            "finalTrips": [r["finalTrips"] for r in runs],
            "maxTrips": [r["maxTripsAnyTruck"] for r in runs],
            "top": [r["top"] for r in runs]})
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
