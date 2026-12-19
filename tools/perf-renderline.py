#!/usr/bin/env python3
"""Замер «Линии» 10×10 и 30×20 перед выпуском тестовой линии + отказ при регрессии.

Пункт 50 плана модернизации. Что делает:

1. Измеряет НАСТОЯЩУЮ собранную страницу канала `index-working-test.html`
   (а не источник и не чужую сборку): сверяет meta версии/build страницы,
   `version.json`, `working-test/build-manifest.json` и SHA-256 всех ресурсов
   манифеста, а также версию `sw-working-test.js`. Подпись отчёта берётся из
   фактических файлов, а не из констант этого скрипта.
2. Прогоняет 5 повторов на каждом размере, сырые длительности сохраняются без
   округления; медиана и p90 считаются по исходной методике 1.17.106
   (`floor(0.9*(n-1))`, при пяти повторах — четвёртое значение, не пятое).
3. Дополнительно измеряет видимое обновление во время движения (пункт 12):
   событие другого оператора приходит во время штатной анимации, метрика —
   T_visible − T_receive, без округления, отдельно короткое и длинное
   перемещение в каждом размере. Проверяется, что анимация действительно шла,
   что обновился DOM и что обновлённый текст реально попал в окно и
   принадлежит нужной машине.
4. Обязательный сценарий «правка объёма существующего рейса» (вариант A):
   другой оператор правит объём уже записанного рейса, и это применяется
   через `renderAll()` внутри чужой анимации. Метрика та же
   T_visible − T_receive, отдельно короткое и длинное перемещение в каждом
   размере. Дополнительно сохраняется идентичность узлов: заменены могут быть
   только две карточки — правящаяся и анимируемая (FLIP штатно меняет её узел),
   остальные обязаны остаться теми же элементами, а текст правки обязан быть
   виден на экране у той же машины.
5. Сверяет результат с базой 1.17.106 (a5014888, build e18b04055455bf0a) и
   возвращает НЕНУЛЕВОЙ код при превышении любого порога, при отсутствующих или
   нечисловых данных, при нарушенном размере/пределе 30×20, при пропущенном
   сценарии, при неверной версии/build/канале и при ошибках страницы или
   внешних запросах.

Запуск (обязателен перед выпуском; в обязательный CI тяжёлый замер не входит):

    env -u DISPLAY -u WAYLAND_DISPLAY -u XAUTHORITY \
      python3 -u tools/perf-renderline.py --out /tmp/opencode/modernization-30x20/audit106-p50

Проверка уже сохранённого отчёта без браузера (команда подключения):

    python3 -B tools/perf-renderline.py --report report.json

Структурная самопроверка приёмки в памяти (её гоняет обязательный workflow):

    python3 -B tools/perf-renderline.py --self-test

Безопасность: Chromium только headless=True с chromium_sandbox=True и без
DISPLAY/WAYLAND_DISPLAY/XAUTHORITY; отрисовка на видеокарте через gpu_browser
(очередь Radeon); сеть — только собственный loopback-origin, всё внешнее
обрывается и учитывается; служебные воркеры заблокированы; данные только
вымышленные; лимит 30 машин × 20 рейсов у одной машины проверяется до
генерации данных и в каждом прогоне.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import math
import os
import re
import signal
import sys
import tempfile
import threading
import time
import traceback
import urllib.parse
from datetime import datetime, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
OUT_DEFAULT = Path("/tmp/opencode/modernization-30x20/audit106-p50")
FIXTURES = REPO / "tests" / "global" / "fixtures"


def _fixture_path():
    """Образец самопроверки: отчёт именно текущей поставки, если он есть.

    Сначала ищется файл под текущую версию, иначе берётся самый новый образец:
    самопроверка проверяет ПРАВИЛА гейта, а личность и SHA всё равно берутся
    из файлов поставки (см. _normalized), поэтому устаревший образец её не
    «сломает». Свежесть и совпадение с текущей сборкой проверяет отдельно
    tools/verify-working-test.py.
    """
    try:
        version = json.loads((REPO / "version.json").read_text(encoding="utf-8")).get("version")
    except Exception:
        version = None
    if isinstance(version, str) and version:
        exact = FIXTURES / ("perf-renderline-%s.json" % version)
        if exact.is_file():
            return exact
    found = sorted(FIXTURES.glob("perf-renderline-*.json"))
    return found[-1] if found else FIXTURES / ("perf-renderline-%s.json" % (version or "sample"))

PAGE = "index-working-test.html"
MANIFEST = Path("working-test") / "build-manifest.json"
VERSION_JSON = "version.json"
SW = "sw-working-test.js"

VIEWPORT = "393x852@3"
SIZES = [{"label": "30x20", "n": 30, "m": 20}, {"label": "10x10", "n": 10, "m": 10}]
REPEATS = 5
DURATION_LIMIT_S = 480
# Срок годности отчёта: он подтверждает конкретную сборку, а не «линию вообще».
# Дольше квартала отчёт не считается свежим — нужен новый замер того же Radeon.
REPORT_MAX_AGE_DAYS = 90
# Нижняя граница числа проверок: если циклы молча пропущены (нет прогонов),
# гейт обязан отказать, а не вернуть «OK» с пустым или куцым списком.
MIN_GATE_CHECKS = 200

# Пороги закреплены ДО замера кандидата по исходному замеру 1.17.106
# (/tmp/opencode/modernization-30x20/result.json). Допуск медианы — один
# наблюдённый разброс от медианы до p90, поэтому предел медианы совпадает с
# базовым p90. Округление в расчёт не переносится: сравнение по сырым числам.
BASE = {
    "commit": "a5014888",
    "version": "1.17.106",
    "build": "e18b04055455bf0a",
    "channel": "working-1.17.106",
    "source": "/tmp/opencode/modernization-30x20/result.json",
    "syncd": {
        "10x10": {"median": 4.6, "p90": 5.8},
        "30x20": {"median": 11.5, "p90": 12.5},
    },
    "median_tolerance": "один наблюдённый разброс median→p90 (предел = базовый p90)",
    "median_limit": {"10x10": 5.8, "30x20": 12.5},
    "p90_limit": {"10x10": 5.8, "30x20": 12.5},
    "visible_limit_ms": 300.0,
    "note": ("Пороги заданы по исходному замеру 106 и сохраняются независимо от "
             "контрольного повтора и результата кандидата."),
}

SCENARIO_KEYS = ("sameData", "contentChange", "reorder", "schedule", "duringLock", "burst")


class RunTimeout(RuntimeError):
    pass


def _alarm(_signum, _frame):
    raise RunTimeout("duration limit %ss exceeded" % DURATION_LIMIT_S)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def preflight_matrix():
    rows = []
    for s in SIZES:
        rows.append({"label": s["label"], "machines": s["n"], "tripsPerTruck": s["m"],
                     "totalTrips": s["n"] * s["m"],
                     "withinLimit": s["n"] <= 30 and s["m"] <= 20})
    if not all(r["withinLimit"] for r in rows):
        raise SystemExit("Сценарий превышает лимит 30 машин / 20 рейсов: %r" % rows)
    return rows


def actual_identity(root: Path = REPO):
    """Фактическая личность собранной страницы: meta, версия, манифест, SHA."""
    page = root / PAGE
    manifest_path = root / MANIFEST
    if not page.exists() or not manifest_path.exists():
        raise SystemExit("нет собранной страницы или манифеста: %s" % page)
    html = page.read_text(encoding="utf-8")
    meta_v = re.search(r'<meta name="working-test-version" content="([^"]+)"', html)
    meta_b = re.search(r'<meta name="working-test-build" content="([^"]+)"', html)
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    ver = json.loads((root / VERSION_JSON).read_text(encoding="utf-8"))
    sw_text = (root / SW).read_text(encoding="utf-8")
    sw_v = re.search(r"const VERSION = '([^']+)'", sw_text)
    assets = manifest.get("assets") or []
    verified = 0
    mismatches = []
    missing = []
    for item in assets:
        rel = item.get("url", "").lstrip("./")
        fp = root / rel
        if not fp.exists():
            missing.append(rel)
            continue
        digest = sha256_file(fp)
        if digest != item.get("sha256"):
            mismatches.append({"path": rel, "expected": item.get("sha256"), "actual": digest})
        else:
            verified += 1
    ident = {
        "version": ver.get("version"),
        "build": ver.get("build"),
        "channel": manifest.get("channel"),
        "built_from_commit": manifest.get("baseline_commit"),
        "page": {
            "path": PAGE,
            "sha256": sha256_file(page),
            "meta_version": meta_v.group(1) if meta_v else None,
            "meta_build": meta_b.group(1) if meta_b else None,
        },
        "manifest": {
            "path": str(MANIFEST),
            "sha256": sha256_file(manifest_path),
            "version": manifest.get("version"),
            "channel": manifest.get("channel"),
            "assets_total": len(assets),
            "assets_verified": verified,
            "missing": missing,
            "mismatches": mismatches,
        },
        "version_json": ver,
        "sw": {"path": SW, "sha256": sha256_file(root / SW),
               "version": sw_v.group(1) if sw_v else None},
        "git": git_head(),
    }
    return ident


def git_head():
    try:
        import subprocess
        out = subprocess.run(["git", "rev-parse", "HEAD"], cwd=str(REPO),
                             capture_output=True, text=True, timeout=20)
        if out.returncode == 0:
            return out.stdout.strip()
    except Exception:
        pass
    return None


def identity_problems(ident, expected):
    problems = []
    if ident["version"] != expected["version"]:
        problems.append("version.json version=%r, ожидалось %r" % (ident["version"], expected["version"]))
    if ident["build"] != expected["build"]:
        problems.append("version.json build=%r, ожидалось %r" % (ident["build"], expected["build"]))
    if ident["channel"] != expected["channel"]:
        problems.append("channel=%r, ожидалось %r" % (ident["channel"], expected["channel"]))
    if ident["page"]["meta_version"] != expected["version"]:
        problems.append("meta version страницы=%r, ожидалось %r"
                        % (ident["page"]["meta_version"], expected["version"]))
    if ident["page"]["meta_build"] != expected["build"]:
        problems.append("meta build страницы=%r, ожидалось %r"
                        % (ident["page"]["meta_build"], expected["build"]))
    if ident["manifest"]["version"] != expected["build"]:
        problems.append("манифест version=%r, ожидалось %r"
                        % (ident["manifest"]["version"], expected["build"]))
    if ident["manifest"]["channel"] != expected["channel"]:
        problems.append("манифест channel=%r, ожидалось %r"
                        % (ident["manifest"]["channel"], expected["channel"]))
    if ident["sw"]["version"] != expected["build"]:
        problems.append("sw VERSION=%r, ожидалось %r"
                        % (ident["sw"]["version"], expected["build"]))
    if ident["manifest"]["assets_total"] <= 0:
        problems.append("в манифесте нет ресурсов")
    if ident["manifest"]["assets_verified"] != ident["manifest"]["assets_total"]:
        problems.append("SHA ресурсов: подтверждено %d из %d, отсутствуют %r, не совпали %r"
                        % (ident["manifest"]["assets_verified"], ident["manifest"]["assets_total"],
                           ident["manifest"]["missing"][:5], ident["manifest"]["mismatches"][:5]))
    return problems


# ---------------------------------------------------------------------------
# JS стенда. SETUP и RUN перенесены из проверенного замера 1.17.106 без
# изменения методики: те же сценарии, их порядок, сброс без FLIP-анимации,
# принудительный layout, счётчик вызовов renderLine. Отличие только в записи:
# длительности не округляются, добавлены доказательства размера в каждом
# прогоне.
# ---------------------------------------------------------------------------
SETUP = """(args) => {
  const {trucks, logsPerTruck} = args;
  hasPermission=()=>true; hasTabAccess=()=>true; permissionsLoaded=true;
  document.body.setAttribute('data-perms-ready','1');
  const overlay=document.getElementById('authOverlay'); if(overlay) overlay.style.display='none';
  state.shift={id:'s',objectId:'o',objectName:'Объект',startDate:'10.12.2026'};
  state.trucks=[]; state.truckStatus={}; state.logs=[];
  for (let i=1;i<=trucks;i++) {
    const id='t'+i;
    state.trucks.push({id,brand:'Марка'+i,number:'к'+String(600+i)+'хм199',defaultVol:12,isGAI:false});
    state.truckStatus[id]={onLine:true,shiftId:'s',cycleRevision:1,ttnRevision:0};
    for (let j=0;j<logsPerTruck;j++) {
      state.logs.push({id:'l'+i+'_'+j,truckId:id,volume:12,
        timestamp:1000000+i*1000+j*10,shiftId:'s'});
    }
  }
  document.querySelectorAll('.container').forEach(x=>x.style.display='block');
  document.querySelectorAll('.tab-content').forEach(x=>x.classList.remove('active'));
  const tab=document.getElementById('tab-line');
  if(tab){tab.classList.add('active');tab.style.display='block';
    document.querySelectorAll('.tab-content').forEach(x=>{if(x!==tab)x.style.display='none';});}
  window.__lineAnimating=false; window.__linePendingRender=false;
  renderLine();
  return {cards:document.querySelectorAll('#trucksLineList .truck-card[data-truck-id]').length};
}"""

RUN = r"""(args) => {
  const {repeats, sizes} = args;
  const list = () => document.getElementById('trucksLineList');
  const cards = () => Array.from(list().querySelectorAll('.truck-card[data-truck-id]'));
  const now = () => performance.now();
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // Лимит сценария: не больше 30 машин и не больше 20 рейсов у одной машины.
  function assertLimit(n, m, tag) {
    if (!(n <= 30)) throw new Error('машин > 30: ' + n + ' (' + tag + ')');
    if (!(m <= 20)) throw new Error('рейсов у одной > 20: ' + m + ' (' + tag + ')');
  }
  function actualLimits() {
    const per = {};
    state.logs.forEach(l => { per[l.truckId] = (per[l.truckId] || 0) + 1; });
    const vals = Object.values(per);
    const maxTrips = vals.length ? Math.max.apply(null, vals) : 0;
    return {machines: state.trucks.length, totalLogs: state.logs.length,
      maxTripsAnyTruck: maxTrips,
      withinLimit: state.trucks.length <= 30 && maxTrips <= 20};
  }

  function makeData(n, m) {
    assertLimit(n, m, 'makeData');
    state.shift={id:'s',objectId:'o',objectName:'Объект',startDate:'10.12.2026'};
    state.trucks=[]; state.truckStatus={}; state.logs=[];
    for (let i=1;i<=n;i++) {
      const id='t'+i;
      state.trucks.push({id,brand:'Марка'+i,number:'к'+String(600+i)+'хм199',defaultVol:12,isGAI:false});
      state.truckStatus[id]={onLine:true,shiftId:'s',cycleRevision:1,ttnRevision:0};
      for (let j=0;j<m;j++) {
        state.logs.push({id:'l'+i+'_'+j,truckId:id,volume:12,
          timestamp:1000000+i*1000+j*10,shiftId:'s'});
      }
    }
  }

  async function settle(maxMs=18000) {
    const t0 = now();
    for (let i=0;i<2000;i++) {
      if (!window.__lineAnimating && !window.__linePendingRender) { await sleep(20); return true; }
      if (now() - t0 > maxMs) return false;
      await sleep(20);
    }
    return false;
  }

  // Сброс без FLIP-анимации: чистим список, чтобы oldP был пуст.
  async function reset(n, m) {
    makeData(n, m);
    window.__lineAnimating=false; window.__linePendingRender=false;
    window.__cardJustLoaded=null; window.__cardJustArrived=null;
    list().innerHTML='';
    window.renderLine();
    await sleep(60);
    return actualLimits();
  }

  function measure(kind) {
    const before = cards();
    const obs = new MutationObserver(()=>{});
    obs.observe(list(), {childList:true, subtree:true});
    const t0 = now();
    window.renderLine();
    const t1 = now();
    void list().offsetHeight; void document.body.offsetHeight; // принудительный layout
    const t2 = now();
    const recs = obs.takeRecords(); obs.disconnect();
    const after = cards();
    let added=0, removed=0;
    recs.forEach(r => { added += r.addedNodes.length; removed += r.removedNodes.length; });
    const stillConnected = before.filter(el => el.isConnected).length;
    return {kind, syncMs:t1-t0, layoutMs:t2-t1,
      totalMs:t2-t0, cardsAfter:after.length, limits:actualLimits(),
      oldStillConnected:stillConnected, replaced:before.length-stillConnected,
      mutationRecords:recs.length, addedNodes:added, removedNodes:removed,
      animatingAfter:!!window.__lineAnimating, pendingAfter:!!window.__linePendingRender};
  }

  function measureContentChange() {
    state.logs[0] = {...state.logs[0], volume: state.logs[0].volume === 12 ? 15 : 12};
    return measure('content-change-no-reorder');
  }

  let renderCalls = 0;
  const realRenderLine = window.renderLine;
  window.renderLine = function () { renderCalls++; return realRenderLine.apply(this, arguments); };

  function watchCards() {
    const s = {batches:0, added:0, removed:0, generations:0};
    let snapshot = new Set(cards());
    const obs = new MutationObserver(recs => {
      s.batches++;
      recs.forEach(r => { s.added += r.addedNodes.length; s.removed += r.removedNodes.length; });
      const fresh = new Set(cards());
      let same = fresh.size === snapshot.size;
      if (same) for (const el of fresh) if (!snapshot.has(el)) { same=false; break; }
      if (!same) { s.generations++; snapshot = fresh; }
    });
    obs.observe(list(), {childList:true, subtree:true});
    return {state:s, stop(){obs.disconnect();}};
  }

  // Двигаем среднюю машину в конец, НЕ добавляя рейс: правим timestamp первого
  // рейса. Число рейсов у машины не меняется (<=20).
  function moveTruckToEnd(n) {
    const mid = 't' + Math.max(1, Math.round(n/2));
    let maxTs = 0;
    state.logs.forEach(l => { if ((l.timestamp||0) > maxTs) maxTs = l.timestamp||0; });
    const firstOfMid = state.logs.find(l => l.truckId === mid);
    if (firstOfMid) firstOfMid.timestamp = maxTs + 1000;
    state.truckStatus[mid] = {...state.truckStatus[mid], lastLoadTimestamp: Date.now()};
    window.__cardJustLoaded = {id: mid, time: Date.now()};
    window.__cardJustArrived = null;
    return mid;
  }

  async function measureReorder(n) {
    const mid = moveTruckToEnd(n);
    const watch = watchCards();
    const longTasks=[]; let lto=null;
    try { lto = new PerformanceObserver(l => l.getEntries().forEach(e => longTasks.push(e.duration))); lto.observe({entryTypes:['longtask']}); } catch(_) {}
    const before = cards();
    const callsBefore = renderCalls;
    const t0 = now();
    window.renderLine();
    const t1 = now();
    const animatingNow = !!window.__lineAnimating;
    const t2 = now();
    window.renderLine();
    const t3 = now();
    const earlyReturn = {ms:t3-t2, animating:!!window.__lineAnimating,
      pending:!!window.__linePendingRender};
    let lockMs = null;
    for (let i=0;i<1200;i++) { await sleep(20); if (!window.__lineAnimating) { lockMs=now()-t0; break; } }
    await sleep(150);
    watch.stop();
    if (lto) { try { lto.disconnect(); } catch(_) {} }
    const after = cards();
    const stillConnected = before.filter(el => el.isConnected).length;
    return {kind:'reorder-one-truck(load)', syncMs:t1-t0, animatingNow,
      secondCallMs:earlyReturn.ms, secondCallPending:earlyReturn.pending,
      lockHeldMs:lockMs, replacedDuringWholeSequence:before.length-stillConnected,
      innerRenderCalls:renderCalls-callsBefore,
      batches:watch.state.batches, generations:watch.state.generations,
      addedNodes:watch.state.added, removedNodes:watch.state.removed,
      cardsAfter:after.length, longTasksMs:longTasks, pendingCleared:!window.__linePendingRender,
      limits: actualLimits()};
  }

  async function measureDuringLock(n, m) {
    await reset(n, m);
    const mid = moveTruckToEnd(n);
    window.renderLine();
    const animatingAtStart = !!window.__lineAnimating;
    const lockStart = now();
    await sleep(300);
    const other = state.logs.find(l => l.truckId !== mid);
    if (other) other.volume = other.volume === 12 ? 14 : 12;
    const watch = watchCards();
    const t0 = now();
    window.scheduleRenderLine();
    let appliedAt = null;
    for (let i=0;i<1200;i++) { await sleep(20); if (watch.state.generations > 0) { appliedAt=now(); break; } }
    watch.stop();
    await settle();
    return {kind:'action-during-animation', animatingAtStart,
      scheduleLatencyMs: appliedAt ? (appliedAt-t0) : null,
      lockAgeAtActionMs: t0-lockStart, applied: appliedAt!==null,
      limits: actualLimits()};
  }

  async function measureSchedule() {
    state.logs[0] = {...state.logs[0], volume: state.logs[0].volume === 12 ? 13 : 12};
    const before = cards();
    let t0 = now(), renderedAt = null, renderSync = null;
    const orig = window.renderLine;
    window.renderLine = function(){ const a=now(); const r=orig.apply(this,arguments); renderSync=now()-a; renderedAt=now(); return r; };
    const done = new Promise(res => {
      const obs = new MutationObserver(() => { obs.disconnect(); res(true); });
      obs.observe(list(), {childList:true});
      setTimeout(()=>{obs.disconnect(); res(false);}, 3000);
    });
    t0 = now();
    window.scheduleRenderLine();
    const ok = await done;
    window.renderLine = orig;
    const after = cards();
    const stillConnected = before.filter(el => el.isConnected).length;
    return {kind:'scheduleRenderLine', fired:ok,
      latencyMs: renderedAt ? (renderedAt-t0) : null,
      renderSyncMs: renderSync, replaced:before.length-stillConnected, cardsAfter:after.length,
      limits: actualLimits()};
  }

  async function measureBurst(n, m) {
    await reset(n, m);
    const callsBefore = renderCalls;
    const watch = watchCards();
    const t0 = now();
    for (let i=0;i<10;i++) window.scheduleRenderLine();
    await sleep(400);
    watch.stop();
    return {kind:'burst-10-scheduled', innerRenderCalls:renderCalls-callsBefore,
      generations:watch.state.generations, elapsedMs:now()-t0, limits: actualLimits()};
  }

  function median(sorted){ const n=sorted.length; return n%2? sorted[(n-1)/2] : (sorted[n/2-1]+sorted[n/2])/2; }
  function stats(arr, key) {
    const v = arr.map(x => x[key]).filter(x => typeof x === 'number');
    if (!v.length) return null;
    const s = v.slice().sort((a,b)=>a-b);
    const q = p => s[Math.min(s.length-1, Math.floor(p*(s.length-1)))];
    return {n:v.length, min:s[0], median:median(s), p90:q(0.9), max:s[s.length-1]};
  }

  return (async () => {
    const out = {repeats, sizes};
    await reset(10, 10); measure('warmup');  // тёплый прогон

    out.sameData = {}; out.contentChange = {}; out.reorder = {};
    out.schedule = {}; out.duringLock = {}; out.burst = {};
    for (const sz of sizes) {
      const n=sz.n, m=sz.m, key=sz.label;
      assertLimit(n, m, 'scenario ' + key);
      await reset(n, m);
      const same=[], content=[], reorder=[], sched=[], during=[], burst=[];
      for (let i=0;i<repeats;i++) {
        same.push(measure('same-data'));
        content.push(measureContentChange());
        state.logs[0] = {...state.logs[0], volume: 12};
        await reset(n, m);
        reorder.push(await measureReorder(n));
        await settle();
        during.push(await measureDuringLock(n, m));
        await settle();
        sched.push(await measureSchedule());
        await settle();
        burst.push(await measureBurst(n, m));
        await settle();
        await reset(n, m);
      }
      const tag = r => ({...r, size:{label:key, n, m}});
      out.sameData[key] = {runs:same.map(tag), sync:stats(same,'syncMs'), layout:stats(same,'layoutMs'), total:stats(same,'totalMs')};
      out.contentChange[key] = {runs:content.map(tag), sync:stats(content,'syncMs'), layout:stats(content,'layoutMs'), total:stats(content,'totalMs')};
      out.reorder[key] = {runs:reorder.map(tag), sync:stats(reorder,'syncMs'), lock:stats(reorder,'lockHeldMs'), second:stats(reorder,'secondCallMs')};
      out.duringLock[key] = {runs:during.map(tag), latency:stats(during,'scheduleLatencyMs')};
      out.schedule[key] = {runs:sched.map(tag), latency:stats(sched,'latencyMs'), sync:stats(sched,'renderSyncMs')};
      out.burst[key] = {runs:burst.map(tag)};
    }
    out.finalCards = cards().length;
    out.domNodes = document.getElementsByTagName('*').length;
    out.lineListNodes = list().getElementsByTagName('*').length;
    out.animating = !!window.__lineAnimating;
    out.finalLimits = actualLimits();
    return out;
  })();
}"""

# Пункт 12 и вариант A: настоящий момент видимости изменённого текста.
#
# Что было не так (P1, ревью 647c5105): метрика заканчивалась на появлении
# текста в DOM, а «подтверждение на экране» делалось ПОСЛЕ замера, с прокруткой
# карточки в окно. В результате первые прогоны каждой клетки (4 из 40) были
# offscreen в момент видимости, но всё равно засчитывались: поздняя прокрутка
# шла в зачёт. Теперь наоборот:
#   * позиция пользователя готовится ДО старта анимации: карточка ставится в
#     окно и проверяется теми же признаками, что и в момент видимости;
#   * после приёма события прокрутка запрещена: любое прокручивание в этот
#     момент — провал, а не повод прокрутить и засчитать;
#   * момент видимости — первый кадр, в котором изменённый текст нужной машины
#     целиком в окне, не перекрыт (elementFromPoint по точкам .info-trip) и
#     реально отрисован (checkVisibility: display/visibility/opacity), и это
#     подтверждено следующим кадром; задержка считается до него, без округления;
#   * отдельно сохраняется момент появления текста в DOM (domDelta), чтобы
#     отрисовку и DOM не смешивать;
#   * проверяется сам изменённый текст (номер рейса и сумма объёма), а не
#     «какой-нибудь новый текст».
JS_COMMON = r"""  const list = () => document.getElementById('trucksLineList');
  const cards = () => Array.from(list().querySelectorAll('.truck-card[data-truck-id]'));
  const now = () => performance.now();
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const raf = () => new Promise(r => requestAnimationFrame(r));
  // Предел 30×20 по фактическому состоянию сцены — для КАЖДОГО прогона.
  function actualLimits(){
    const per={};
    state.logs.forEach(function(l){per[l.truckId]=(per[l.truckId]||0)+1;});
    const vals=Object.values(per);
    const maxTrips=vals.length?Math.max.apply(null,vals):0;
    return {machines:state.trucks.length,totalLogs:state.logs.length,
      maxTripsAnyTruck:maxTrips,
      withinLimit: state.trucks.length<=30 && maxTrips<=20};
  }

  function setup(n, m) {
    try { localStorage.setItem('wt_anim_speeds_v1',
      JSON.stringify({overall:1, fill:1, shake:1, wave:1})); } catch(e) {}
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
    for (let i=1;i<=n;i++) {
      const id='t'+i;
      state.trucks.push({id,brand:'Мерседес '+i,number:'к'+String(100+i)+'хм199',
        defaultVol:12,isGAI:false});
      for (let j=0;j<m;j++) {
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
    // Сколько раз САМ измеритель прокручивал страницу. Прокрутка приложения
    // считается отдельно: это поведение продукта, а не действие измерителя.
    window.__measurerScrolls=0;
    list().innerHTML='';
    window.renderLine();
    return {cards:cards().length, logs:state.logs.length};
  }

  async function settle(maxMs){
    const t0=now();
    while(now()-t0<maxMs){
      if(!window.__lineAnimating&&!window.__linePendingRender){await sleep(60);return true;}
      await sleep(20);
    }
    return false;
  }

  function cardOf(id){
    return list().querySelector('.truck-card[data-truck-id="'+id+'"]');
  }
  function tripElOf(card){
    return card ? card.querySelector('.info-trip') : null;
  }
  function tripTextOf(card){
    const t=tripElOf(card);
    return t?t.textContent.trim():null;
  }
  function tripSum(text){
    const hit=/(\d+)\s*м³/.exec(text||'');
    return hit?Number(hit[1]):null;
  }
  function rectInfo(r){
    return {top:r.top,bottom:r.bottom,left:r.left,right:r.right,
      width:r.width,height:r.height};
  }
  function fullyInViewport(r){
    const vw=window.innerWidth, vh=window.innerHeight;
    return r.width>0 && r.height>0 && r.top>=0 && r.left>=0 &&
      r.bottom<=vh && r.right<=vw;
  }
  function partlyInViewport(r){
    const vw=window.innerWidth, vh=window.innerHeight;
    return r.width>0 && r.height>0 && r.bottom>0 && r.right>0 &&
      r.top<vh && r.left<vw;
  }
  // Отрисован ли элемент по CSS, а не только присутствует в DOM.
  function cssVisible(el){
    if (!el || !el.isConnected) return false;
    try {
      if (typeof el.checkVisibility === 'function') {
        return el.checkVisibility({contentVisibilityAuto:true, opacityProperty:true,
          visibilityProperty:true}) === true;
      }
    } catch(e) {
      try {
        return el.checkVisibility({checkOpacity:true, checkVisibilityCSS:true}) === true;
      } catch(e2) {}
    }
    let node=el;
    while (node && node.nodeType===1) {
      const cs=getComputedStyle(node);
      if (cs.display==='none') return false;
      if (cs.visibility==='hidden' || cs.visibility==='collapse') return false;
      const op=parseFloat(cs.opacity);
      if (!isNaN(op) && op<=0.01) return false;
      node=node.parentElement;
    }
    return true;
  }
  // Перекрытие: точки внутри .info-trip обязаны попадать в сам текст или его
  // потомков. Панель, модальное окно, чужая карточка поверх — провал.
  function hitTest(trip){
    if (!trip) return {ok:false, points:0, total:0, coveredBy:'no-trip'};
    const r=trip.getBoundingClientRect();
    if (r.width<4 || r.height<4) return {ok:false, points:0, total:0, coveredBy:'zero-size'};
    const xs=[0.15,0.5,0.85], ys=[0.3,0.7];
    let okPoints=0, total=0, coveredBy=null;
    for (let i=0;i<xs.length;i++) for (let j=0;j<ys.length;j++) {
      total++;
      const x=Math.min(window.innerWidth-1, Math.max(1, r.left + r.width*xs[i]));
      const y=Math.min(window.innerHeight-1, Math.max(1, r.top + r.height*ys[j]));
      const el=document.elementFromPoint(x,y);
      if (el && (el===trip || trip.contains(el))) okPoints++;
      else if (!coveredBy) {
        coveredBy = el ? (el.tagName + (el.id?'#'+el.id:'')
          + (typeof el.className==='string'&&el.className?'.'+el.className.split(' ')[0]:'')) : 'null';
      }
    }
    return {ok: okPoints===total && total>0, points:okPoints, total:total, coveredBy:coveredBy};
  }
  function measure(id, wantText){
    const card=cardOf(id);
    const trip=tripElOf(card);
    if (!card || !trip) return {ok:false, id:id, text:null, reason:'node-missing'};
    const text=trip.textContent.trim();
    const r=trip.getBoundingClientRect();
    const hit=hitTest(trip);
    const vis=cssVisible(trip);
    const textMatches = typeof wantText==='function' ? !!wantText(text)
      : (typeof wantText==='string' ? text===wantText : text.length>0);
    const full=fullyInViewport(r);
    return {ok: textMatches && full && hit.ok && vis,
      id:card.dataset.truckId||null, text:text, textMatches:textMatches,
      fullyInViewport:full, partlyInViewport:partlyInViewport(r),
      hitTest:hit.ok, hitPoints:hit.points, hitTotal:hit.total,
      coveredBy:hit.coveredBy, cssVisible:vis, rect:rectInfo(r)};
  }
  // Наблюдатель прокрутки. Считает все события (факт о поведении страницы) и
  // запоминает время и цель, чтобы отличить прокрутку приложения от прокрутки
  // самого измерителя.
  function scrollWatch(){
    const state={count:0, times:[], targets:{}};
    const onScroll=function(e){
      state.count++;
      if (state.times.length<400) state.times.push(now());
      const t=e&&e.target;
      const key=(t===document)?'document':(t&&t.id?'#'+t.id:
        (t&&t.tagName?t.tagName.toLowerCase():'unknown'));
      state.targets[key]=(state.targets[key]||0)+1;
    };
    window.addEventListener('scroll', onScroll, {capture:true, passive:true});
    document.addEventListener('scroll', onScroll, {capture:true, passive:true});
    return {state:state, stop:function(){
      window.removeEventListener('scroll', onScroll, {capture:true});
      document.removeEventListener('scroll', onScroll, {capture:true});
    }};
  }
  // Позиция пользователя готовится ДО старта: карточка ставится в окно и
  // проверяется заранее. Возвращается, была ли прокрутка и её число.
  async function prepareTarget(id){
    // Позиция пользователя готовится ДО начала измерения и доводится до конца:
    // плавная прокрутка страницы занимает сотни миллисекунд, и проверять окно
    // сразу после вызова нельзя — карточка ещё в пути.
    const watch=scrollWatch();
    let check=measure(id, null);
    let scrolled=false;
    if (!check.ok) {
      const c=cardOf(id);
      if (c && typeof c.scrollIntoView==='function') {
        c.scrollIntoView({block:'center', inline:'nearest'});
        window.__measurerScrolls=(window.__measurerScrolls|0)+1;
        scrolled=true;
        // Плавная прокрутка идёт сама; частые замеры в цикле её «съедают»
        // (каждый кадр — дорогая раскладка), поэтому сначала даём ей доехать.
        await sleep(900); await raf();
        const t0=now();
        while (!check.ok && now()-t0<1500) {
          await sleep(120);
          check=measure(id, null);
        }
        await sleep(80); await raf();
      }
      check=measure(id, null);
    }
    watch.stop();
    return {ok:check.ok===true, scrolled:scrolled,
      scrollsBefore:watch.state.count, scrollY:window.scrollY,
      measurerScrolls:window.__measurerScrolls|0, check:check};
  }
  // Первый кадр, где изменённый текст нужной машины целиком в окне, не
  // перекрыт и отрисован, подтверждённый следующим кадром. Момент — на
  // подтверждающем кадре: к этому времени кадр с новым текстом уже отрисован.
  function waitVisible(id, textBefore, wantText, deadlineMs){
    return new Promise(function(resolve){
      const t0=now();
      let domAt=null, domText=null, frames=0, streak=0, done=false;
      const mo=new MutationObserver(function(){
        const t=tripTextOf(cardOf(id));
        if (domAt===null && t!==null && t!==textBefore) { domAt=now(); domText=t; }
      });
      mo.observe(list(),{childList:true,subtree:true,characterData:true,attributes:true});
      function finish(ok, how, check){
        if (done) return; done=true;
        mo.disconnect();
        resolve({ok:ok, how:how, at:now(), frames:frames,
          domAt:domAt, domText:domText, check:check||measure(id, wantText)});
      }
      function tick(){
        if (done) return;
        frames++;
        const cur=tripTextOf(cardOf(id));
        if (domAt===null && cur!==null && cur!==textBefore) { domAt=now(); domText=cur; }
        const check=measure(id, wantText);
        if (check.ok) {
          streak++;
          if (streak>=2) { finish(true, 'visible-frame', check); return; }
        } else {
          streak=0;
        }
        if (now()-t0>deadlineMs) { finish(false, 'timeout', check); return; }
        requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
    });
  }
"""

# Пункт 12 (штатное событие второго оператора во время анимации приезда).
VISIBLE = r"""(args) => {
  const {n, m, repeats} = args;
""" + JS_COMMON + r"""
  async function one(kind,n,m,r){
    setup(n,m-1);
    await settle(9000); await sleep(120);
    const arrivedId = kind==='short' ? 't2' : 't'+Math.max(2,Math.round(n/2));
    const otherId = kind==='short' ? 't3' : 't'+Math.min(n,Math.round(n/2)+5);
    const expectedSum = 12*(m-1)+13;
    const want = function(t){
      return t.split(' ')[0]===String(m)+'-й' && tripSum(t)===expectedSum;
    };
    const textBefore = tripTextOf(cardOf(otherId));
    const prepared = await prepareTarget(otherId);
    const tripsBefore = state.logs.filter(function(l){return l.truckId===otherId;}).length;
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
    const scrolls=scrollWatch();
    // Чужое событие: рейс, внесённый вторым оператором ЗАДНИМ ЧИСЛОМ (штатный
    // случай). Время рейса раньше последнего у этой машины, поэтому ключ
    // сортировки линии не меняется: карточка остаётся на своём месте, и
    // измеряется именно момент появления изменённого текста, а не пересортировка
    // (свежий рейс увёл бы машину в конец линии и за пределы экрана).
    const ownMax=state.logs.filter(function(l){return l.truckId===otherId;})
      .reduce(function(a,l){return Math.max(a,Number(l.timestamp)||0);},0);
    state.logs.push({id:'lx'+r+'_'+otherId,truckId:otherId,volume:13,
      timestamp:ownMax-500,shiftId:'s'});
    const receiveAt=now();
    let renderError=null;
    try { renderAll(); } catch(e) { renderError=String(e&&e.message); }
    const vis=await waitVisible(otherId, textBefore, want, 3000);
    const scrollsDuring=scrolls.state.count; scrolls.stop();
    // Прокрутки самого измерителя после приёма события: обязаны быть нулём.
    const measurerScrollsDuring=(window.__measurerScrolls|0)
      -((prepared&&prepared.measurerScrolls)||0);
    const delta=vis.at-receiveAt;                // без округления
    const domDelta=vis.domAt===null?null:vis.domAt-receiveAt;
    const animatingAtVisible=!!window.__lineAnimating;
    const settled=await settle(15000);
    const final=measure(otherId, want);          // только диагностика
    const perTruck={};
    state.logs.forEach(function(l){perTruck[l.truckId]=(perTruck[l.truckId]||0)+1;});
    const maxTrips=Math.max.apply(null,Object.values(perTruck));
    const ids=cards().map(function(c){return c.dataset.truckId;});
    const v=vis.check||{};
    return {kind,n,m,repeat:r,arrivedId,otherId,textBefore:textBefore,
      expectedSum:expectedSum, tripsBefore:tripsBefore,
      animStarted:animStarted,animRunning:animRunning,
      receiveAfterAnimStart:receiveAt-animStart,
      visibleAfterAnimStart:vis.at-animStart,
      delta:delta, domDelta:domDelta, domAt:vis.domAt, domText:vis.domText,
      how:vis.how, frames:vis.frames, animatingAtVisible:animatingAtVisible,
      renderError:renderError, settled:settled,
      prepared:prepared, scrollsDuring:scrollsDuring,
      measurerScrollsDuring:measurerScrollsDuring,
      scrollTargets:scrolls.state.targets,
      visibleAt:{at:vis.at, id:v.id||null, text:v.text||null,
        textMatches:v.textMatches===true, fullyInViewport:v.fullyInViewport===true,
        partlyInViewport:v.partlyInViewport===true, hitTest:v.hitTest===true,
        hitPoints:v.hitPoints, hitTotal:v.hitTotal, coveredBy:v.coveredBy||null,
        cssVisible:v.cssVisible===true, rect:v.rect||null,
        animating:animatingAtVisible, scrollsDuring:scrollsDuring,
        measurerScrollsDuring:measurerScrollsDuring,
        appScrolls:scrollsDuring},
      final:{text:final.text||null, ok:final.ok===true,
        fullyInViewport:final.fullyInViewport===true},
      finalTrip:tripTextOf(cardOf(otherId)),
      finalTrips:perTruck[otherId]||0, maxTripsAnyTruck:maxTrips,
      cards:ids.length, unique:new Set(ids).size===ids.length,
      limits:actualLimits(),
      size:{label:n+'x'+m,n,m}};
  }

  return (async () => {
    const shortRuns=[], longRuns=[];
    for (let r=0;r<repeats;r++) shortRuns.push(await one('short',n,m,r));
    for (let r=0;r<repeats;r++) longRuns.push(await one('long',n,m,r));
    return {short:shortRuns, long:longRuns};
  })();
}"""

# Вариант A: правка объёма существующего рейса внутри чужой анимации.
# Приезжает последняя машина (порядок гарантированно меняется, FLIP идёт),
# объём правится у ДРУГОЙ машины: short — соседняя, long — вторая сверху.
VISIBLE_EDIT = r"""(args) => {
  const {n, m, repeats} = args;
""" + JS_COMMON + r"""
  async function one(kind,n,m,r){
    setup(n,m);
    await settle(9000); await sleep(120);
    const arrivedId = 't'+n;
    const editId = kind==='short' ? 't'+(n-1) : 't2';
    const textBefore = tripTextOf(cardOf(editId));
    const prepared = await prepareTarget(editId);
    const beforeCards = cards();
    const beforeById = new Map(beforeCards.map(function(c){return [c.dataset.truckId,c];}));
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
    const ownLogs=state.logs.filter(function(l){return l.truckId===editId;});
    const target=ownLogs[ownLogs.length-1];
    const tripVolumeBefore=target?target.volume:null;
    if (target) target.volume = (Number(target.volume)||0) + 1;   // тот же рейс
    const tripVolumeAfter = target ? target.volume : null;
    const expectedSum = state.logs.filter(function(l){return l.truckId===editId;})
      .reduce(function(a,l){return a+(Number(l.volume)||0);},0);
    const want = function(t){
      return t.split(' ')[0]===String(m)+'-й' && tripSum(t)===expectedSum;
    };
    const scrolls=scrollWatch();
    const receiveAt=now();
    let renderError=null;
    try { renderAll(); } catch(e) { renderError=String(e&&e.message); }
    const vis=await waitVisible(editId, textBefore, want, 3000);
    const scrollsDuring=scrolls.state.count; scrolls.stop();
    // Прокрутки самого измерителя после приёма события: обязаны быть нулём.
    const measurerScrollsDuring=(window.__measurerScrolls|0)
      -((prepared&&prepared.measurerScrolls)||0);
    const delta=vis.at-receiveAt;                // без округления
    const domDelta=vis.domAt===null?null:vis.domAt-receiveAt;
    const animatingAtVisible=!!window.__lineAnimating;
    const settled=await settle(15000);
    // Идентичность узлов: пересборки списка быть не должно. Заменены могут быть
    // только две карточки — изменённая и анимируемая (FLIP штатно меняет её
    // узел); все остальные остаются теми же элементами.
    const replacedIds=[];
    beforeById.forEach(function(el,id){ if(!el.isConnected) replacedIds.push(id); });
    let unchangedKept=0;
    beforeById.forEach(function(el,id){
      if(id!==editId && id!==arrivedId && el.isConnected) unchangedKept++;
    });
    const final=measure(editId, want);           // только диагностика
    const perTruck={};
    state.logs.forEach(function(l){perTruck[l.truckId]=(perTruck[l.truckId]||0)+1;});
    const maxTrips=Math.max.apply(null,Object.values(perTruck));
    const ids=cards().map(function(c){return c.dataset.truckId;});
    const v=vis.check||{};
    const textAfter=tripTextOf(cardOf(editId));
    return {kind,n,m,repeat:r,arrivedId,editId,
      tripVolumeBefore:tripVolumeBefore, tripVolumeAfter:tripVolumeAfter,
      expectedSum:expectedSum, textBefore:textBefore, textAfter:textAfter,
      textChanged: !!(textAfter && textAfter!==textBefore),
      animStarted:animStarted,animRunning:animRunning,
      receiveAfterAnimStart:receiveAt-animStart,
      visibleAfterAnimStart:vis.at-animStart,
      delta:delta, domDelta:domDelta, domAt:vis.domAt, domText:vis.domText,
      how:vis.how, frames:vis.frames, animatingAtVisible:animatingAtVisible,
      renderError:renderError, settled:settled,
      prepared:prepared, scrollsDuring:scrollsDuring,
      measurerScrollsDuring:measurerScrollsDuring,
      scrollTargets:scrolls.state.targets,
      visibleAt:{at:vis.at, id:v.id||null, text:v.text||null,
        textMatches:v.textMatches===true, fullyInViewport:v.fullyInViewport===true,
        partlyInViewport:v.partlyInViewport===true, hitTest:v.hitTest===true,
        hitPoints:v.hitPoints, hitTotal:v.hitTotal, coveredBy:v.coveredBy||null,
        cssVisible:v.cssVisible===true, rect:v.rect||null,
        animating:animatingAtVisible, scrollsDuring:scrollsDuring,
        measurerScrollsDuring:measurerScrollsDuring,
        appScrolls:scrollsDuring},
      final:{text:final.text||null, ok:final.ok===true,
        fullyInViewport:final.fullyInViewport===true},
      replacedIds:replacedIds, replacedCards:replacedIds.length,
      unchangedKept:unchangedKept, expectedUnchanged:n-2,
      finalTrips:perTruck[editId]||0, maxTripsAnyTruck:maxTrips,
      cards:ids.length, unique:new Set(ids).size===ids.length,
      limits:actualLimits(),
      size:{label:n+'x'+m,n,m}};
  }

  return (async () => {
    const shortRuns=[], longRuns=[];
    for (let r=0;r<repeats;r++) shortRuns.push(await one('short',n,m,r));
    for (let r=0;r<repeats;r++) longRuns.push(await one('long',n,m,r));
    return {short:shortRuns, long:longRuns};
  })();
}"""

class SiteServer:
    """Только собственный loopback и только файлы сборки (allowlist манифеста)."""

    def __init__(self, root: Path, allowed: set):
        self.root = root
        self.allowed = allowed
        self.log = []

    def start(self):
        outer = self

        class Handler(SimpleHTTPRequestHandler):
            def __init__(self, *a, **kw):
                super().__init__(*a, directory=str(outer.root), **kw)

            def log_message(self, *a):
                pass

            def do_GET(self):
                path = urllib.parse.urlsplit(self.path).path
                rel = urllib.parse.unquote(path.lstrip("/"))
                outer.log.append(rel)
                if rel not in outer.allowed:
                    self.send_error(404, "not in allowlist")
                    return
                super().do_GET()

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.httpd.server_address[1]
        self.origin = "http://127.0.0.1:%d" % self.port
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        return self.port

    def stop(self):
        try:
            self.httpd.shutdown()
        except Exception:
            pass


def allowed_paths(root: Path):
    allowed = {PAGE, VERSION_JSON, SW}
    manifest = json.loads((root / MANIFEST).read_text(encoding="utf-8"))
    for item in manifest.get("assets", []):
        allowed.add(item.get("url", "").lstrip("./"))
    return allowed


def append_jsonl(path: Path, rec):
    with open(path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(rec, ensure_ascii=False) + "\n")


def measure(out_dir: Path, repeats: int, expect: dict):
    out_dir.mkdir(parents=True, exist_ok=True)
    ev = out_dir / "evidence"
    ev.mkdir(exist_ok=True)
    for name in ("route-log.jsonl", "console.jsonl", "pageerrors.jsonl",
                 "http-errors.jsonl", "requestfailed.jsonl"):
        p = ev / name
        if p.exists():
            p.unlink()

    for key in ("DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY"):
        if key in os.environ:
            raise SystemExit("%s должен отсутствовать: замер только headless" % key)

    matrix = preflight_matrix()
    ident = actual_identity(REPO)
    problems = identity_problems(ident, expect)
    if problems:
        raise SystemExit("личность сборки не совпала: " + "; ".join(problems))

    srv = SiteServer(REPO, allowed_paths(REPO))
    srv.start()
    base = srv.origin + "/"
    blocked, page_errors, console_errors, http_errors, request_failed = [], [], [], [], []
    console_all = []
    route = {"n": 0}
    data = None
    visible = None
    visible_edit = None
    goto_status = None
    renderer = None
    browser_version = None
    timeout_error = None
    elapsed = None

    def on_route(route_obj, request):
        url = request.url
        route["n"] += 1
        rec = {"seq": route["n"], "ts": time.time(), "url": url,
               "method": request.method, "resource_type": request.resource_type}
        if url == srv.origin or url.startswith(srv.origin + "/"):
            rec["action"] = "continue"
            append_jsonl(ev / "route-log.jsonl", rec)
            route_obj.continue_()
        else:
            rec["action"] = "abort-external"
            blocked.append(url)
            append_jsonl(ev / "route-log.jsonl", rec)
            route_obj.abort("blockedbyclient")

    signal.signal(signal.SIGALRM, _alarm)
    t_start = time.time()
    signal.alarm(DURATION_LIMIT_S)
    try:
        from playwright.sync_api import sync_playwright

        import importlib.metadata as md
        pw_version = md.version("playwright")
        try:
            from gpu_browser import launch as gpu_launch, renderer_of
        except Exception as exc:  # pragma: no cover - среда без gpu_browser
            raise SystemExit("нет gpu_browser: %s" % exc)

        extra_args = [
            "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
            "--disable-background-networking",
            "--no-first-run",
            "--no-default-browser-check",
        ]
        assert not any(a.startswith("--no-sandbox") for a in extra_args)
        with sync_playwright() as play:
            browser = gpu_launch(play, headless=True, chromium_sandbox=True,
                                 executable_path=play.chromium.executable_path,
                                 channel=None, args=extra_args)
            try:
                browser_version = browser.version
                probe = browser.new_page()
                try:
                    renderer = renderer_of(probe)
                finally:
                    probe.close()
                context = browser.new_context(viewport={"width": 393, "height": 852},
                                              device_scale_factor=3, is_mobile=True,
                                              has_touch=True, service_workers="block")
                context.route("**/*", on_route)
                page = context.new_page()
                page.set_default_timeout(30000)

                def on_console(msg):
                    rec = {"ts": time.time(), "type": msg.type, "text": msg.text}
                    console_all.append(rec)
                    append_jsonl(ev / "console.jsonl", rec)
                    if msg.type == "error":
                        console_errors.append(rec)

                def on_pageerror(err):
                    rec = {"ts": time.time(), "error": str(err)}
                    page_errors.append(rec)
                    append_jsonl(ev / "pageerrors.jsonl", rec)

                def on_response(resp):
                    if resp.status >= 400:
                        rec = {"ts": time.time(), "url": resp.url, "status": resp.status,
                               "request_method": resp.request.method}
                        http_errors.append(rec)
                        append_jsonl(ev / "http-errors.jsonl", rec)

                def on_failed(request):
                    rec = {"ts": time.time(), "url": request.url,
                           "failure": request.failure}
                    request_failed.append(rec)
                    append_jsonl(ev / "requestfailed.jsonl", rec)

                page.on("console", on_console)
                page.on("pageerror", on_pageerror)
                page.on("response", on_response)
                page.on("requestfailed", on_failed)
                resp = page.goto(base + PAGE, wait_until="domcontentloaded", timeout=30000)
                goto_status = resp.status if resp else None
                page.wait_for_timeout(2500)
                setup = page.evaluate(SETUP, {"trucks": 10, "logsPerTruck": 10})
                page.wait_for_timeout(300)
                data = page.evaluate(RUN, {"repeats": repeats, "sizes": SIZES})
                data["setup"] = setup
                visible = {}
                visible_edit = {}
                def cell(raw_runs):
                    vals = [r.get("delta") for r in raw_runs
                            if _finite(r.get("delta"))]
                    return {"runs": raw_runs,
                            "deltaStats": _stats(vals) if vals else None}

                for s in SIZES:
                    raw = page.evaluate(
                        VISIBLE, {"n": s["n"], "m": s["m"], "repeats": repeats})
                    visible[s["label"]] = {
                        "short": cell(raw["short"]),
                        "long": cell(raw["long"]),
                    }
                    raw_edit = page.evaluate(
                        VISIBLE_EDIT, {"n": s["n"], "m": s["m"], "repeats": repeats})
                    visible_edit[s["label"]] = {
                        "short": cell(raw_edit["short"]),
                        "long": cell(raw_edit["long"]),
                    }
            finally:
                browser.close()
    except RunTimeout as exc:
        timeout_error = str(exc)
    except SystemExit:
        raise
    except Exception as exc:
        timeout_error = "%s: %s" % (type(exc).__name__, exc)
        traceback.print_exc()
    finally:
        signal.alarm(0)
        elapsed = time.time() - t_start
        srv.stop()

    if data is None or visible is None or visible_edit is None:
        return {
            "schema": "perf-renderline/1",
            "ok": False,
            "error": timeout_error,
            "elapsedSec": elapsed,
            "identity": ident,
            "network": {"external": blocked[:50], "externalCount": len(blocked),
                        "pageerrors": page_errors[:50], "consoleErrors": console_errors[:50],
                        "httpErrors": http_errors[:50], "requestFailed": request_failed[:50]},
            "gate": {"ok": False, "implemented": True,
                     "failures": ["замер не завершён: %s" % timeout_error]},
        }, ev

    # Доказательство предела из фактического состояния каждого прогона.
    limit_rows = []
    for key in SCENARIO_KEYS:
        for s in SIZES:
            for run in data[key][s["label"]]["runs"]:
                lim = run.get("limits")
                if lim:
                    limit_rows.append(lim)
    limit_rows.append(data["finalLimits"])
    all_within = all(r["withinLimit"] for r in limit_rows)
    max_machines = max(r["machines"] for r in limit_rows)
    max_trips = max(r["maxTripsAnyTruck"] for r in limit_rows)

    report = {
        "schema": "perf-renderline/1",
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "tool_sha256": sha256_file(Path(__file__).resolve()),
        "base": BASE,
        "expected": expect,
        "result_meta": ident,
        "environment": {
            "viewport": VIEWPORT,
            "headless": True,
            "chromium_sandbox": True,
            "display": None,
            "renderer": renderer,
            "playwright": pw_version,
            "browser": browser_version,
            "gotoStatus": goto_status,
            "durationLimitS": DURATION_LIMIT_S,
            "elapsedSec": elapsed,
        },
        "repeats": repeats,
        "sizes": SIZES,
        "limitsProof": {
            "rule": "<=30 машин на линию, <=20 рейсов у одной машины в любой момент",
            "scenarioMatrix": matrix,
            "observedMaxMachines": max_machines,
            "observedMaxTripsAnyTruck": max_trips,
            "allWithinLimit": all_within,
        },
        "measurements": {k: data[k] for k in SCENARIO_KEYS},
        "visible": visible,
        "visibleEdit": visible_edit,
        "final": {"cards": data["finalCards"], "domNodes": data["domNodes"],
                  "lineListNodes": data["lineListNodes"],
                  "animating": data["animating"], "limits": data["finalLimits"]},
        "network": {
            "external": blocked[:100], "externalCount": len(blocked),
            "pageerrors": page_errors[:100], "consoleErrors": console_errors[:100],
            "consoleAll": console_all[:200],
            "httpErrors": http_errors[:100], "requestFailed": request_failed[:100],
            "routeRequests": route["n"],
        },
    }
    return report, ev


# ---------------------------------------------------------------------------
# Приёмка (гейт)
# ---------------------------------------------------------------------------
def _finite(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def trip_sum(text):
    """Сумма объёма из текста «N-й … M м³»: число перед «м³» или None."""
    hit = re.search(r"(\d+)\s*м³", text if isinstance(text, str) else "")
    return int(hit.group(1)) if hit else None


def _stats(values):
    s = sorted(values)
    n = len(s)
    if n == 0:
        return None
    med = s[n // 2] if n % 2 else (s[n // 2 - 1] + s[n // 2]) / 2
    p90 = s[min(n - 1, int(0.9 * (n - 1)))]
    return {"n": n, "min": s[0], "median": med, "p90": p90, "max": s[-1]}


def gate_report(report, expected):
    """Возвращает (ok, checks). Все сравнения — по сырым числам, без округления."""
    checks = []

    def add(cid, ok, detail=""):
        checks.append({"id": cid, "ok": bool(ok), "detail": detail})
        return bool(ok)

    # --- Схема отчёта и закреплённая база -------------------------------
    add("schema", report.get("schema") == "perf-renderline/1",
        "schema=%r" % report.get("schema"))
    add("base_locked", report.get("base") == BASE,
        "база отчёта отличается от закреплённой 1.17.106 (пороги нельзя менять)")

    meta = report.get("result_meta") or {}
    page = meta.get("page") or {}
    manifest = meta.get("manifest") or {}
    sw = meta.get("sw") or {}
    exp_v, exp_b, exp_c = (expected.get("version"), expected.get("build"),
                           expected.get("channel"))
    add("identity_expected", all([exp_v, exp_b, exp_c]),
        "не задано ожидание version/build/channel: %r" % (expected,))
    rep_exp = report.get("expected") or {}
    add("report_expected",
        rep_exp.get("version") == exp_v and rep_exp.get("build") == exp_b
        and rep_exp.get("channel") == exp_c,
        "отчёт снят с ожиданием %r, проверяем %r/%r/%r"
        % (rep_exp, exp_v, exp_b, exp_c))
    add("identity_version", meta.get("version") == exp_v,
        "version=%r, ожидалось %r" % (meta.get("version"), exp_v))
    add("identity_build", meta.get("build") == exp_b,
        "build=%r, ожидалось %r" % (meta.get("build"), exp_b))
    add("identity_channel", meta.get("channel") == exp_c,
        "channel=%r, ожидалось %r" % (meta.get("channel"), exp_c))
    add("identity_page_meta",
        page.get("meta_version") == meta.get("version") and page.get("meta_build") == meta.get("build"),
        "meta страницы=%r/%r, отчёт=%r/%r"
        % (page.get("meta_version"), page.get("meta_build"),
           meta.get("version"), meta.get("build")))
    add("identity_page_sha", isinstance(page.get("sha256"), str) and len(page.get("sha256")) == 64,
        "SHA страницы=%r" % (page.get("sha256"),))
    add("identity_manifest",
        manifest.get("version") == meta.get("build") and manifest.get("channel") == meta.get("channel"),
        "манифест=%r/%r" % (manifest.get("version"), manifest.get("channel")))
    add("identity_assets",
        isinstance(manifest.get("assets_total"), int) and manifest.get("assets_total") > 0
        and manifest.get("assets_total") == manifest.get("assets_verified")
        and not manifest.get("missing") and not manifest.get("mismatches"),
        "ресурсы: %r из %r, missing=%r, mismatches=%r"
        % (manifest.get("assets_verified"), manifest.get("assets_total"),
           (manifest.get("missing") or [])[:3], (manifest.get("mismatches") or [])[:3]))
    add("identity_sw", sw.get("version") == meta.get("build"),
        "sw VERSION=%r" % (sw.get("version"),))

    # --- Отчёт сверяется с файлами поставки и не просрочен ---------------
    # Требование ревью: SHA страницы и самого измерителя сверяются с файлами,
    # ожидание — с ТЕКУЩИМИ version/build/channel, а не с тем, что заявлено в
    # отчёте. Иначе можно предъявить чужой или старый отчёт.
    def current_files():
        page_path = REPO / PAGE
        manifest_path = REPO / MANIFEST
        ver = json.loads((REPO / VERSION_JSON).read_text(encoding="utf-8"))
        man = json.loads(manifest_path.read_text(encoding="utf-8"))
        html = page_path.read_text(encoding="utf-8")
        meta_v = re.search(r'<meta name="working-test-version" content="([^"]+)"', html)
        meta_b = re.search(r'<meta name="working-test-build" content="([^"]+)"', html)
        return {
            "version": ver.get("version"),
            "build": ver.get("build"),
            "channel": man.get("channel"),
            "page_sha256": sha256_file(page_path),
            "manifest_sha256": sha256_file(manifest_path),
            "page_meta_version": meta_v.group(1) if meta_v else None,
            "page_meta_build": meta_b.group(1) if meta_b else None,
            "tool_sha256": sha256_file(Path(__file__).resolve()),
        }

    try:
        files = current_files()
    except Exception as exc:  # нет файлов поставки — сравнивать не с чем
        files = None
        add("delivery_files", False, "не читаются файлы поставки: %s" % exc)
    if files is not None:
        add("expected_is_current",
            exp_v == files["version"] and exp_b == files["build"]
            and exp_c == files["channel"],
            "ожидание %r/%r/%r, текущая поставка %r/%r/%r — проверять можно "
            "только её" % (exp_v, exp_b, exp_c, files["version"],
                           files["build"], files["channel"]))
        add("page_sha_file",
            isinstance(page.get("sha256"), str)
            and page["sha256"] == files["page_sha256"],
            "SHA страницы в отчёте %r, у файла %r"
            % (page.get("sha256"), files["page_sha256"]))
        add("page_meta_file",
            page.get("meta_version") == files["page_meta_version"]
            and page.get("meta_build") == files["page_meta_build"],
            "meta страницы в отчёте %r/%r, у файла %r/%r"
            % (page.get("meta_version"), page.get("meta_build"),
               files["page_meta_version"], files["page_meta_build"]))
        add("manifest_sha_file",
            isinstance(manifest.get("sha256"), str)
            and manifest["sha256"] == files["manifest_sha256"],
            "SHA манифеста в отчёте %r, у файла %r"
            % (manifest.get("sha256"), files["manifest_sha256"]))
        add("tool_sha_file",
            isinstance(report.get("tool_sha256"), str)
            and report["tool_sha256"] == files["tool_sha256"],
            "SHA измерителя в отчёте %r, у файла %r — отчёт снят другим кодом"
            % (report.get("tool_sha256"), files["tool_sha256"]))
        # Срок годности: отчёт подтверждает именно эту сборку и не старше
        # REPORT_MAX_AGE_DAYS. Просроченный отчёт — отказ, даже если числа в нём
        # красивые: они уже не про текущую поставку и не про сегодняшнюю машину.
        generated = report.get("generated_at")
        gen_ts = None
        if isinstance(generated, str):
            try:
                gen_ts = datetime.fromisoformat(generated.replace("Z", "+00:00"))
                if gen_ts.tzinfo is None:
                    gen_ts = gen_ts.replace(tzinfo=timezone.utc)
            except ValueError:
                gen_ts = None
        add("report_time", gen_ts is not None, "generated_at=%r" % (generated,))
        if gen_ts is not None:
            age = (datetime.now(timezone.utc) - gen_ts).total_seconds() / 86400.0
            add("report_not_future", age >= -1.0 / 24.0,
                "отчёт датирован будущим: %r" % (generated,))
            add("report_fresh", 0 <= age <= REPORT_MAX_AGE_DAYS,
                "отчёту %.1f сут, предел %d — нужен новый замер этой же сборки"
                % (age, REPORT_MAX_AGE_DAYS))

    # --- Условия запуска ------------------------------------------------
    env = report.get("environment") or {}
    add("env_viewport", env.get("viewport") == VIEWPORT, "viewport=%r" % (env.get("viewport"),))
    add("env_headless", env.get("headless") is True, "headless=%r" % (env.get("headless"),))
    add("env_sandbox", env.get("chromium_sandbox") is True,
        "chromium_sandbox=%r" % (env.get("chromium_sandbox"),))
    add("env_display", env.get("display") in (None, ""),
        "display=%r (окна запрещены)" % (env.get("display"),))
    renderer = env.get("renderer") or ""
    low = renderer.lower() if isinstance(renderer, str) else ""
    software = [h for h in ("swiftshader", "llvmpipe", "softpipe", "swrast", "lavapipe") if h in low]
    add("env_renderer", bool(low) and not software and ("radv" in low or "amd" in low),
        "renderer=%r%s" % (renderer, ("; программная отрисовка: %r" % software) if software else ""))

    repeats = report.get("repeats")
    add("repeats", isinstance(repeats, int) and not isinstance(repeats, bool) and repeats >= REPEATS,
        "repeats=%r, нужно не меньше %d" % (repeats, REPEATS))

    # --- Лимит 30×20 ----------------------------------------------------
    lp = report.get("limitsProof") or {}
    matrix = lp.get("scenarioMatrix") or []
    add("limits_flag", lp.get("allWithinLimit") is True,
        "allWithinLimit=%r" % (lp.get("allWithinLimit"),))
    add("limits_machines", _finite(lp.get("observedMaxMachines")) and lp["observedMaxMachines"] <= 30,
        "observedMaxMachines=%r" % (lp.get("observedMaxMachines"),))
    add("limits_trips", _finite(lp.get("observedMaxTripsAnyTruck"))
        and lp["observedMaxTripsAnyTruck"] <= 20,
        "observedMaxTripsAnyTruck=%r" % (lp.get("observedMaxTripsAnyTruck"),))
    rows = {row.get("label"): row for row in matrix if isinstance(row, dict)}
    for s in SIZES:
        row = rows.get(s["label"])
        add("limits_matrix_%s" % s["label"],
            bool(row) and row.get("machines") == s["n"] and row.get("tripsPerTruck") == s["m"]
            and row.get("withinLimit") is True,
            "строка матрицы %s: %r" % (s["label"], row))
    for idx, row in enumerate(matrix):
        if not isinstance(row, dict):
            add("limits_matrix_row_%d" % idx, False, "строка матрицы не объект: %r" % (row,))
            continue
        n, m = row.get("machines"), row.get("tripsPerTruck")
        add("limits_matrix_row_%d" % idx,
            _finite(n) and _finite(m) and n <= 30 and m <= 20 and row.get("withinLimit") is True,
            "строка матрицы %r" % (row,))

    # --- Замеры ---------------------------------------------------------
    measurements = report.get("measurements") or {}

    def runs_of(node, where):
        if not isinstance(node, dict):
            add("missing_%s" % where, False, "нет узла %s" % where)
            return None
        runs = node.get("runs")
        if not isinstance(runs, list):
            add("missing_%s" % where, False, "нет списка прогонов %s" % where)
            return None
        return runs

    def size_evidence(run, where, label, n, m):
        size = (run or {}).get("size") if isinstance(run, dict) else None
        ok = (isinstance(size, dict) and size.get("label") == label
              and size.get("n") == n and size.get("m") == m
              and n <= 30 and m <= 20)
        if not ok:
            add("size_evidence_%s" % where, False,
                "доказательство размера %s: %r" % (where, size))
        return ok

    def number(run, key, where):
        value = (run or {}).get(key) if isinstance(run, dict) else None
        if not _finite(value):
            add("non_numeric_%s_%s" % (where, key), False,
                "%s.%s=%r — не число" % (where, key, value))
            return None
        return float(value)

    def run_limit(run, where, n, m):
        """Предел 30×20 проверяется по фактическому состоянию КАЖДОГО повтора.

        Не только по итоговой сводке: 21-й рейс у машины или 31-я машина
        в любом отдельном прогоне — отказ, даже если сводка «красивая».
        """
        lim = (run or {}).get("limits") if isinstance(run, dict) else None
        ok = (isinstance(lim, dict) and lim.get("withinLimit") is True
              and _finite(lim.get("machines")) and lim["machines"] == n
              and _finite(lim.get("maxTripsAnyTruck")) and lim["maxTripsAnyTruck"] == m
              and m <= 20 and n <= 30)
        add("run_limit_%s" % where, ok,
            "предел прогона %r, ожидалось машин %d и рейсов %d (не больше 30/20)"
            % (lim, n, m))
        return ok

    def stats_block(values, node, where, key):
        """Медиана и p90 обязаны быть в отчёте и совпадать с сырыми значениями."""
        st = _stats(values) if values else None
        reported = (node or {}).get(key) if isinstance(node, dict) else None
        if not isinstance(reported, dict):
            add("stats_%s_%s_present" % (where, key), False,
                "в отчёте нет блока %s: медиана и p90 не подтверждены сырыми" % key)
            return st
        names = ("n", "min", "median", "p90", "max")
        ok = st is not None and all(
            _finite(reported.get(k)) and abs(reported.get(k) - st[k]) < 1e-9
            for k in names)
        add("stats_%s_%s_consistent" % (where, key), ok,
            "отчётные %s=%r, по сырым=%r" % (key, reported, st))
        return st

    for s in SIZES:
        label, n, m = s["label"], s["n"], s["m"]

        same_node = measurements.get("sameData", {}).get(label)
        runs = runs_of(same_node, "sameData_%s" % label)
        if runs is not None:
            add("runs_sameData_%s" % label, len(runs) >= REPEATS,
                "прогонов %d, нужно не меньше %d" % (len(runs), REPEATS))
            values = []
            evidence_ok = True
            for idx, run in enumerate(runs):
                where = "sameData_%s_%d" % (label, idx)
                evidence_ok = size_evidence(run, where, label, n, m) and evidence_ok
                run_limit(run, where, n, m)
                v = number(run, "syncMs", where)
                if v is not None:
                    values.append(v)
                if not isinstance(run, dict) or run.get("cardsAfter") != n:
                    add("cards_%s" % where, False,
                        "карточек после повтора %r вместо %d"
                        % ((run or {}).get("cardsAfter"), n))
                if not isinstance(run, dict) or run.get("replaced") != 0:
                    add("repeat_replaced_%s" % where, False,
                        "повтор без изменений заменил карточки: replaced=%r"
                        % ((run or {}).get("replaced"),))
                if not isinstance(run, dict) or run.get("oldStillConnected") != n:
                    add("repeat_kept_%s" % where, False,
                        "повтор сохранил по идентичности %r узлов из %d"
                        % ((run or {}).get("oldStillConnected"), n))
            add("size_evidence_sameData_%s" % label, evidence_ok,
                "в каждом прогоне должно быть доказательство размера %s" % label)
            # Отчётные stats обязаны быть и совпадать с сырыми прогонами.
            st = stats_block(values, same_node, label, "sync")
            if st is None:
                add("sameData_%s_values" % label, False,
                    "нет числовых значений syncMs для медианы и p90")
            else:
                lim_med = BASE["median_limit"][label]
                lim_p90 = BASE["p90_limit"][label]
                add("sameData_%s_median" % label, st["median"] <= lim_med,
                    "медиана sync %.6f мс > предела %.6f мс (база %.1f, разброс %.1f)"
                    % (st["median"], lim_med, BASE["syncd"][label]["median"],
                       BASE["syncd"][label]["p90"] - BASE["syncd"][label]["median"]))
                add("sameData_%s_p90" % label, st["p90"] <= lim_p90,
                    "p90 sync %.6f мс > предела %.6f мс" % (st["p90"], lim_p90))

        # Диагностические сценарии обязаны присутствовать, быть числовыми,
        # укладываться в предел 30×20 в каждом повторе, а сохранённая
        # статистика — совпадать с сырыми значениями (median/p90 не выдуманы).
        diagnostics = {
            "contentChange": (("syncMs", "sync"), ("totalMs", "total")),
            "reorder": (("syncMs", "sync"), ("lockHeldMs", "lock"),
                        ("secondCallMs", "second")),
            "schedule": (("latencyMs", "latency"), ("renderSyncMs", "sync")),
            "duringLock": (("scheduleLatencyMs", "latency"),),
            "burst": (("innerRenderCalls", None), ("generations", None)),
        }
        for key, fields in diagnostics.items():
            node = measurements.get(key, {}).get(label) if isinstance(measurements.get(key), dict) else None
            runs = runs_of(node, "%s_%s" % (key, label))
            if runs is None:
                continue
            add("runs_%s_%s" % (key, label), len(runs) >= REPEATS,
                "прогонов %d, нужно не меньше %d" % (len(runs), REPEATS))
            if not runs:
                continue
            evidence_ok = True
            values = {field: [] for field, _stat in fields}
            for idx, run in enumerate(runs):
                where = "%s_%s_%d" % (key, label, idx)
                evidence_ok = size_evidence(run, where, label, n, m) and evidence_ok
                run_limit(run, where, n, m)
                for field, _stat in fields:
                    v = number(run, field, where)
                    if v is not None:
                        values[field].append(v)
            add("size_evidence_%s_%s" % (key, label), evidence_ok,
                "в каждом повторе %s/%s должно быть доказательство размера"
                % (key, label))
            for field, stat in fields:
                if stat:
                    stats_block(values[field], node, "%s_%s" % (key, label), stat)

# --- Видимое обновление во время движения (пункт 12) ----------------
    # P1 (ревью 647c5105): засчитывается ТОЛЬКО настоящий кадр, в котором
    # изменённый текст нужной машины целиком в окне, не перекрыт и отрисован.
    # Поздняя прокрутка после приёма события не засчитывается — она сама провал.
    limit_vis = BASE["visible_limit_ms"]

    def visibility_run(run, where, label, n, m, expect_id, expect_sum):
        """Проверки одного прогона видимости. Возвращает delta или None."""
        size_evidence(run, where, label, n, m)
        run_limit(run, where, n, m)
        legacy = run.get("onScreenAtVisible")
        if isinstance(legacy, dict):
            # Отчёт старого формата сам признаётся, что в момент видимости
            # карточка была вне окна. Такой замер недействителен, даже если
            # после замера её прокрутили и «подтвердили».
            add("legacy_offscreen_%s" % where,
                legacy.get("cardInView") is True and legacy.get("tripInView") is True,
                "в момент видимости карточка/текст были вне окна: %r" % (legacy,))
        prep = run.get("prepared")
        if not isinstance(prep, dict):
            add("prepared_missing_%s" % where, False,
                "нет блока prepared: позиция пользователя не готовилась до старта")
        else:
            pchk = prep.get("check") or {}
            add("prepared_ok_%s" % where, prep.get("ok") is True,
                "позиция не подготовлена до старта: %r" % (pchk,))
            add("prepared_scrolls_%s" % where,
                isinstance(prep.get("scrollsBefore"), int)
                and not isinstance(prep.get("scrollsBefore"), bool)
                and prep["scrollsBefore"] >= 0,
                "scrollsBefore=%r" % (prep.get("scrollsBefore"),))
            add("prepared_view_%s" % where,
                pchk.get("fullyInViewport") is True and pchk.get("hitTest") is True
                and pchk.get("cssVisible") is True,
                "до старта карточка не была видна целиком: %r" % (pchk,))

        vat = run.get("visibleAt")
        if not isinstance(vat, dict):
            add("visible_at_missing_%s" % where, False,
                "нет visibleAt: настоящий момент видимости не зафиксирован")
            vat = {}
        else:
            add("visible_at_view_%s" % where, vat.get("fullyInViewport") is True,
                "текст не был виден целиком в момент видимости: rect=%r, частично=%r"
                % (vat.get("rect"), vat.get("partlyInViewport")))
            add("visible_at_hit_%s" % where, vat.get("hitTest") is True,
                "текст перекрыт: %r (%r из %r точек)"
                % (vat.get("coveredBy"), vat.get("hitPoints"), vat.get("hitTotal")))
            add("visible_at_css_%s" % where, vat.get("cssVisible") is True,
                "текст не отрисован по CSS (display/visibility/opacity)")
            add("visible_at_machine_%s" % where, vat.get("id") == expect_id,
                "в момент видимости карточка %r вместо %r"
                % (vat.get("id"), expect_id))
            add("visible_at_text_%s" % where,
                vat.get("textMatches") is True and isinstance(vat.get("text"), str)
                and _finite(trip_sum(vat.get("text")))
                and trip_sum(vat["text"]) == expect_sum,
                "изменённый текст %r, ожидалась сумма объёма %r"
                % (vat.get("text"), expect_sum))
            mv = vat.get("measurerScrollsDuring")
            add("visible_at_scroll_%s" % where,
                isinstance(mv, int) and not isinstance(mv, bool) and mv == 0,
                "измеритель прокручивал страницу во время ожидания: %r "
                "(прокрутки приложения: %r)"
                % (mv, vat.get("appScrolls")))
            add("visible_at_anim_%s" % where, vat.get("animating") is True,
                "анимация не шла в момент видимости")
        mv = run.get("measurerScrollsDuring")
        add("scrolls_during_%s" % where,
            isinstance(mv, int) and not isinstance(mv, bool) and mv == 0,
            "измеритель прокручивал страницу после приёма события: %r "
            "(прокрутки приложения: %r)"
            % (mv, run.get("scrollsDuring")))
        add("how_%s" % where, run.get("how") == "visible-frame",
            "момент видимости не найден: how=%r" % (run.get("how"),))
        add("frames_%s" % where, _finite(run.get("frames")) and run["frames"] >= 2,
            "подтверждающих кадров %r, нужно не меньше 2" % (run.get("frames"),))
        add("render_error_%s" % where, run.get("renderError") is None,
            "ошибка пути снимка: %r" % (run.get("renderError"),))
        delta = number(run, "delta", where)
        dom = number(run, "domDelta", where)
        if delta is not None and dom is not None:
            add("order_%s" % where, 0 <= dom <= delta + 1e-9,
                "появление в DOM %r позже видимости %r" % (dom, delta))
        return delta

    visible = report.get("visible") or {}
    for s in SIZES:
        label, n, m = s["label"], s["n"], s["m"]
        for kind in ("short", "long"):
            node = (visible.get(label) or {}).get(kind)
            where0 = "visible_%s_%s" % (label, kind)
            runs = runs_of(node, where0)
            if runs is None:
                continue
            add("runs_%s" % where0, len(runs) >= REPEATS,
                "прогонов %d, нужно не меньше %d" % (len(runs), REPEATS))
            values = []
            for idx, run in enumerate(runs):
                where = "%s_%d" % (where0, idx)
                if not isinstance(run, dict):
                    add("shape_%s" % where, False, "прогон не объект: %r" % (run,))
                    continue
                add("anim_started_%s" % where, run.get("animStarted") is True,
                    "анимация события А не началась: animStarted=%r"
                    % (run.get("animStarted"),))
                add("anim_running_%s" % where, run.get("animRunning") is True,
                    "анимация не шла к приходу события Б: animRunning=%r"
                    % (run.get("animRunning"),))
                recv = run.get("receiveAfterAnimStart")
                add("receive_window_%s" % where, _finite(recv) and 100 <= recv <= 800,
                    "событие Б пришло через %r мс после старта анимации" % (recv,))
                add("trips_before_%s" % where, run.get("tripsBefore") == m - 1,
                    "до события Б у машины %r рейсов, ожидалось %d"
                    % (run.get("tripsBefore"), m - 1))
                expected_sum = run.get("expectedSum")
                add("expected_sum_%s" % where,
                    _finite(expected_sum) and expected_sum == 12 * (m - 1) + 13,
                    "ожидаемая сумма объёма %r, по данным %d"
                    % (expected_sum, 12 * (m - 1) + 13))
                d = visibility_run(run, where, label, n, m,
                                   run.get("otherId"), expected_sum)
                if d is not None:
                    values.append(d)
                add("final_trips_%s" % where,
                    run.get("finalTrips") == m and _finite(run.get("maxTripsAnyTruck"))
                    and run["maxTripsAnyTruck"] <= 20 and run.get("cards") == n
                    and run.get("unique") is True,
                    "после анимации: рейсов %r, максимум %r, карточек %r, unique=%r"
                    % (run.get("finalTrips"), run.get("maxTripsAnyTruck"),
                       run.get("cards"), run.get("unique")))
            stats_block(values, node, where0, "deltaStats")
            st = _stats(values) if values else None
            if st is None:
                add("%s_values" % where0, False,
                    "нет числовых значений delta для медианы и p90")
            else:
                add("%s_median" % where0, st["median"] <= limit_vis,
                    "медиана видимости %.6f мс > %.1f мс" % (st["median"], limit_vis))
                add("%s_p90" % where0, st["p90"] <= limit_vis,
                    "p90 видимости %.6f мс > %.1f мс (максимум %.6f)"
                    % (st["p90"], limit_vis, st["max"]))

    # --- Правка существующего рейса во время анимации (вариант A) --------
    visible_edit = report.get("visibleEdit") or {}
    for s in SIZES:
        label, n, m = s["label"], s["n"], s["m"]
        for kind in ("short", "long"):
            node = (visible_edit.get(label) or {}).get(kind)
            where0 = "edit_%s_%s" % (label, kind)
            runs = runs_of(node, where0)
            if runs is None:
                continue
            add("runs_%s" % where0, len(runs) >= REPEATS,
                "прогонов %d, нужно не меньше %d" % (len(runs), REPEATS))
            values = []
            for idx, run in enumerate(runs):
                where = "%s_%d" % (where0, idx)
                if not isinstance(run, dict):
                    add("shape_%s" % where, False, "прогон не объект: %r" % (run,))
                    continue
                add("edit_anim_%s" % where,
                    run.get("animStarted") is True and run.get("animRunning") is True,
                    "анимация не шла в нужные моменты: %r/%r"
                    % (run.get("animStarted"), run.get("animRunning")))
                recv = run.get("receiveAfterAnimStart")
                add("edit_receive_window_%s" % where, _finite(recv) and 100 <= recv <= 800,
                    "правка пришла через %r мс после старта анимации" % (recv,))
                add("edit_volume_%s" % where,
                    _finite(run.get("tripVolumeBefore"))
                    and _finite(run.get("tripVolumeAfter"))
                    and run["tripVolumeAfter"] > run["tripVolumeBefore"],
                    "объём рейса не изменился: %r → %r"
                    % (run.get("tripVolumeBefore"), run.get("tripVolumeAfter")))
                add("edit_text_changed_%s" % where, run.get("textChanged") is True,
                    "текст карточки не изменился: %r → %r"
                    % (run.get("textBefore"), run.get("textAfter")))
                expected_sum = run.get("expectedSum")
                add("edit_expected_sum_%s" % where,
                    _finite(expected_sum) and _finite(run.get("tripVolumeBefore"))
                    and expected_sum == 12 * m + (run["tripVolumeAfter"] - 12),
                    "ожидаемая сумма объёма %r при рейсе %r"
                    % (expected_sum, run.get("tripVolumeAfter")))
                d = visibility_run(run, where, label, n, m,
                                   run.get("editId"), expected_sum)
                if d is not None:
                    values.append(d)
                add("edit_trips_%s" % where, run.get("finalTrips") == m,
                    "у машины %r рейсов, ожидалось %d"
                    % (run.get("finalTrips"), m))
                add("edit_max_trips_%s" % where,
                    _finite(run.get("maxTripsAnyTruck"))
                    and run["maxTripsAnyTruck"] <= 20,
                    "максимум рейсов у машины %r" % (run.get("maxTripsAnyTruck"),))
                add("edit_cards_%s" % where,
                    run.get("cards") == n and run.get("unique") is True,
                    "карточек %r, unique=%r" % (run.get("cards"), run.get("unique")))
                # Пересборки списка быть не должно: заменены только правящаяся и
                # анимируемая карточки, остальные n-2 — те же элементы.
                replaced = run.get("replacedIds")
                add("edit_identity_%s" % where,
                    run.get("unchangedKept") == n - 2
                    and isinstance(replaced, list)
                    and all(x in (run.get("editId"), run.get("arrivedId"))
                            for x in replaced),
                    "сохранено %r из %d карточек (не считая правящейся и "
                    "анимируемой), заменены %r (правится %r, приезжает %r)"
                    % (run.get("unchangedKept"), n - 2, replaced,
                       run.get("editId"), run.get("arrivedId")))
            stats_block(values, node, where0, "deltaStats")
            st = _stats(values) if values else None
            if st is None:
                add("%s_values" % where0, False,
                    "нет числовых значений delta для медианы и p90")
            else:
                add("%s_median" % where0, st["median"] <= limit_vis,
                    "медиана видимости правки %.6f мс > %.1f мс"
                    % (st["median"], limit_vis))
                add("%s_p90" % where0, st["p90"] <= limit_vis,
                    "p90 видимости правки %.6f мс > %.1f мс (максимум %.6f)"
                    % (st["p90"], limit_vis, st["max"]))

    # --- Ошибки страницы, модулей и внешние запросы ----------------------
    net = report.get("network") or {}
    add("net_external", net.get("externalCount") == 0 and not net.get("external"),
        "внешних запросов %r: %r" % (net.get("externalCount"), (net.get("external") or [])[:5]))
    add("net_pageerrors", not net.get("pageerrors"),
        "ошибки страницы: %r" % ((net.get("pageerrors") or [])[:3],))
    add("net_console", not net.get("consoleErrors"),
        "ошибки консоли: %r" % ((net.get("consoleErrors") or [])[:3],))
    add("net_http", not net.get("httpErrors"),
        "HTTP>=400: %r" % ((net.get("httpErrors") or [])[:3],))
    add("net_failed", not net.get("requestFailed"),
        "оборванные/неудачные запросы: %r" % ((net.get("requestFailed") or [])[:3],))

    final = report.get("final") or {}
    fin_limits = final.get("limits") or {}
    add("final_limits", fin_limits.get("withinLimit") is True,
        "итоговый предел: %r" % (fin_limits,))
    add("final_animating", final.get("animating") is False,
        "после замера остался замок анимации: %r" % (final.get("animating"),))

    # Подключение гейта: пустой или куцый список проверок — отказ, а не «OK».
    # Если данные не разобраны и циклы молча пропущены, «все проверки прошли»
    # означало бы «проверок не было».
    add("gate_wiring", len(checks) >= MIN_GATE_CHECKS,
        "проверок %d, минимум %d: гейт не подключён или проверки пропущены"
        % (len(checks), MIN_GATE_CHECKS))
    ok = all(chk["ok"] for chk in checks)
    return ok, checks


# ---------------------------------------------------------------------------
# Самопроверка приёмки (в памяти, без браузера и без сети)
# ---------------------------------------------------------------------------
def _load_fixture():
    path = _fixture_path()
    if not path.exists():
        raise SystemExit("нет образца отчёта: %s" % path)
    return json.loads(path.read_text(encoding="utf-8"))


def _delivery_expect():
    """Ожидание для самопроверки — из ФАЙЛОВ поставки, а не из образца."""
    ver = json.loads((REPO / VERSION_JSON).read_text(encoding="utf-8"))
    man = json.loads((REPO / MANIFEST).read_text(encoding="utf-8"))
    return {"version": ver.get("version"), "build": ver.get("build"),
            "channel": man.get("channel")}


def _normalized(sample):
    """Образец приводится к текущим файлам поставки.

    Смысл: самопроверка не «верит» подписи внутри образца. Идентичность и SHA
    берутся из фактических файлов, поэтому отрицательные контроли проверяют
    именно правила гейта, а не совпадение с образцом. Числа (сырые прогоны и
    статистика) остаются из образца — их подделать файлами нельзя.
    """
    r = copy.deepcopy(sample)
    r["result_meta"] = actual_identity(REPO)
    r["tool_sha256"] = sha256_file(Path(__file__).resolve())
    r["generated_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    r["expected"] = _delivery_expect()
    return r


def _corruptions(sample):
    """Случаи самопроверки: (имя, ожидание, отчёт, id проверки).

    Ожидание 'pass' или 'fail'. Для 'fail' id — та проверка, которая обязана
    покраснеть: иначе отрицательный контроль может «сработать» по чужой
    причине и ничего не докажет.
    """
    cases = []

    def mutate(path, value):
        r = copy.deepcopy(sample)
        node = r
        for key in path[:-1]:
            node = node[key]
        node[path[-1]] = value
        return r

    def drop(path):
        r = copy.deepcopy(sample)
        node = r
        for key in path[:-1]:
            node = node[key]
        del node[path[-1]]
        return r

    def resync(r, size):
        """Пересчитать сохранённую статистику sameData по сырым значениям."""
        node = r["measurements"]["sameData"][size]
        vals = [run["syncMs"] for run in node["runs"] if _finite(run.get("syncMs"))]
        node["sync"] = _stats(vals) if vals else None

    def resync_delta(r, block, size, kind):
        node = r[block][size][kind]
        vals = [run["delta"] for run in node["runs"] if _finite(run.get("delta"))]
        node["deltaStats"] = _stats(vals) if vals else None

    cases.append(("valid", "pass", copy.deepcopy(sample), None))

    # --- Пороги медианы и p90 для повтора без изменений ------------------
    # Значения меняются на 0,0001 выше предела: округление не спасает.
    for size in ("10x10", "30x20"):
        lim_med = BASE["median_limit"][size]
        lim_p90 = BASE["p90_limit"][size]
        r = copy.deepcopy(sample)
        for run in r["measurements"]["sameData"][size]["runs"]:
            run["syncMs"] = lim_med + 0.0001
        resync(r, size)
        cases.append(("median_%s_above" % size, "fail", r,
                      "sameData_%s_median" % size))
        r = copy.deepcopy(sample)
        runs = r["measurements"]["sameData"][size]["runs"]
        for run in runs[-2:]:
            run["syncMs"] = lim_p90 + 0.0001
        resync(r, size)
        cases.append(("p90_%s_above" % size, "fail", r,
                      "sameData_%s_p90" % size))

    # --- Сохранённая статистика обязана совпадать с сырыми ---------------
    cases.append(("stats_median_lie", "fail",
                  mutate(["measurements", "sameData", "10x10", "sync", "median"], 0.01),
                  "stats_10x10_sync_consistent"))
    cases.append(("stats_p90_lie", "fail",
                  mutate(["measurements", "sameData", "30x20", "sync", "p90"], 0.01),
                  "stats_30x20_sync_consistent"))
    cases.append(("stats_missing", "fail",
                  drop(["measurements", "sameData", "10x10", "sync"]),
                  "stats_10x10_sync_present"))
    cases.append(("stats_run_n_lie", "fail",
                  mutate(["measurements", "contentChange", "30x20", "sync", "n"], 4),
                  "stats_contentChange_30x20_sync_consistent"))
    cases.append(("stats_visible_missing", "fail",
                  drop(["visible", "10x10", "short", "deltaStats"]),
                  "stats_visible_10x10_short_deltaStats_present"))
    cases.append(("stats_edit_lie", "fail",
                  mutate(["visibleEdit", "30x20", "long", "deltaStats", "median"], 0.01),
                  "stats_edit_30x20_long_deltaStats_consistent"))

    # --- Видимое обновление: медиана и p90 отдельно ----------------------
    for size in ("10x10", "30x20"):
        for kind in ("short", "long"):
            r = copy.deepcopy(sample)
            for run in r["visible"][size][kind]["runs"]:
                run["delta"] = BASE["visible_limit_ms"] + 0.1
            resync_delta(r, "visible", size, kind)
            cases.append(("visible_median_%s_%s_above" % (size, kind), "fail", r,
                          "visible_%s_%s_median" % (size, kind)))
            r = copy.deepcopy(sample)
            runs = r["visible"][size][kind]["runs"]
            for run in runs[-2:]:
                run["delta"] = BASE["visible_limit_ms"] + 0.1
            resync_delta(r, "visible", size, kind)
            cases.append(("visible_p90_%s_%s_above" % (size, kind), "fail", r,
                          "visible_%s_%s_p90" % (size, kind)))

    # --- Пропущенные данные и сценарии -----------------------------------
    cases.append(("missing_scenario", "fail",
                  drop(["measurements", "sameData", "10x10"]),
                  "missing_sameData_10x10"))
    cases.append(("missing_visible_kind", "fail",
                  drop(["visible", "30x20", "long"]),
                  "missing_visible_30x20_long"))
    cases.append(("missing_edit_kind", "fail",
                  drop(["visibleEdit", "30x20", "long"]),
                  "missing_edit_30x20_long"))
    cases.append(("missing_run", "fail",
                  mutate(["measurements", "sameData", "30x20", "runs"],
                         sample["measurements"]["sameData"]["30x20"]["runs"][:4]),
                  "runs_sameData_30x20"))
    cases.append(("empty_runs", "fail",
                  mutate(["measurements", "sameData", "10x10", "runs"], []),
                  "runs_sameData_10x10"))
    cases.append(("empty_report", "fail", {"schema": "perf-renderline/1",
                                           "base": BASE}, "gate_wiring"))

    # --- Нечисловые данные ------------------------------------------------
    cases.append(("non_numeric_string", "fail",
                  mutate(["measurements", "sameData", "10x10", "runs", 0, "syncMs"], "4,6"),
                  "non_numeric_sameData_10x10_0_syncMs"))
    cases.append(("non_numeric_none", "fail",
                  mutate(["measurements", "sameData", "30x20", "runs", 0, "syncMs"], None),
                  "non_numeric_sameData_30x20_0_syncMs"))
    cases.append(("non_numeric_bool", "fail",
                  mutate(["measurements", "sameData", "10x10", "runs", 1, "syncMs"], True),
                  "non_numeric_sameData_10x10_1_syncMs"))
    cases.append(("visible_non_numeric", "fail",
                  mutate(["visible", "10x10", "short", "runs", 0, "delta"], "n/a"),
                  "non_numeric_visible_10x10_short_0_delta"))

    # --- Предел 30×20: сводка и КАЖДЫЙ повтор (включая 21-й рейс) --------
    cases.append(("size_violation_machines", "fail",
                  mutate(["limitsProof", "observedMaxMachines"], 31),
                  "limits_machines"))
    cases.append(("size_violation_trips", "fail",
                  mutate(["limitsProof", "observedMaxTripsAnyTruck"], 21),
                  "limits_trips"))
    cases.append(("limit_flag_false", "fail",
                  mutate(["limitsProof", "allWithinLimit"], False),
                  "limits_flag"))
    cases.append(("run_size_mismatch", "fail",
                  mutate(["measurements", "sameData", "30x20", "runs", 0, "size", "n"], 31),
                  "size_evidence_sameData_30x20_0"))
    cases.append(("run_limit_trips_21", "fail",
                  mutate(["measurements", "sameData", "10x10", "runs", 0,
                          "limits", "maxTripsAnyTruck"], 21),
                  "run_limit_sameData_10x10_0"))
    cases.append(("run_limit_machines_31", "fail",
                  mutate(["measurements", "burst", "30x20", "runs", 2,
                          "limits", "machines"], 31),
                  "run_limit_burst_30x20_2"))
    cases.append(("run_limit_not_within", "fail",
                  mutate(["measurements", "reorder", "10x10", "runs", 1,
                          "limits", "withinLimit"], False),
                  "run_limit_reorder_10x10_1"))
    cases.append(("run_limit_missing", "fail",
                  drop(["measurements", "duringLock", "10x10", "runs", 0, "limits"]),
                  "run_limit_duringLock_10x10_0"))
    cases.append(("visible_run_trips_21", "fail",
                  mutate(["visible", "30x20", "long", "runs", 3,
                          "limits", "maxTripsAnyTruck"], 21),
                  "run_limit_visible_30x20_long_3"))
    cases.append(("scenario_trips_over_limit", "fail",
                  mutate(["limitsProof", "scenarioMatrix", 0, "tripsPerTruck"], 21),
                  "limits_matrix_30x20"))

    # --- Неверная версия / build / канал / подпись -----------------------
    cases.append(("wrong_version", "fail",
                  mutate(["result_meta", "version"], "1.17.106"), "identity_version"))
    cases.append(("wrong_build", "fail",
                  mutate(["result_meta", "build"], "e18b04055455bf0a"), "identity_build"))
    cases.append(("wrong_channel", "fail",
                  mutate(["result_meta", "channel"], "working-1.17.106"), "identity_channel"))
    cases.append(("wrong_page_meta", "fail",
                  mutate(["result_meta", "page", "meta_build"], "0" * 16),
                  "identity_page_meta"))
    cases.append(("report_expected_lie", "fail",
                  mutate(["expected", "build"], "e18b04055455bf0a"), "report_expected"))
    cases.append(("page_sha_lie", "fail",
                  mutate(["result_meta", "page", "sha256"], "0" * 64), "page_sha_file"))
    cases.append(("manifest_sha_lie", "fail",
                  mutate(["result_meta", "manifest", "sha256"], "0" * 64),
                  "manifest_sha_file"))
    cases.append(("tool_sha_lie", "fail",
                  mutate(["tool_sha256"], "0" * 64), "tool_sha_file"))
    # Ожидание, не совпадающее с текущей поставкой (чужой build в аргументах),
    # обязано отказать: проверять можно только ту сборку, что лежит на диске.
    cases.append(("expect_wrong_build", "fail", copy.deepcopy(sample),
                  "expected_is_current", ["--expect-build", "e18b04055455bf0a"]))

    # --- Срок годности отчёта ---------------------------------------------
    cases.append(("report_old", "fail",
                  mutate(["generated_at"], "2020-01-01T00:00:00+00:00"),
                  "report_fresh"))
    cases.append(("report_future", "fail",
                  mutate(["generated_at"], "2099-01-01T00:00:00+00:00"),
                  "report_not_future"))
    cases.append(("report_no_time", "fail",
                  drop(["generated_at"]), "report_time"))

    # --- Настоящий момент видимости (P1): ложный зачёт недопустим ---------
    for size in ("10x10", "30x20"):
        for kind in ("short", "long"):
            base_where = "visible_%s_%s_0" % (size, kind)
            node = ["visible", size, kind, "runs", 0]
            cases.append(("offscreen_at_visible_%s_%s" % (size, kind), "fail",
                          mutate(node + ["visibleAt", "fullyInViewport"], False),
                          "visible_at_view_%s" % base_where))
            cases.append(("covered_at_visible_%s_%s" % (size, kind), "fail",
                          mutate(node + ["visibleAt", "hitTest"], False),
                          "visible_at_hit_%s" % base_where))
            cases.append(("prepared_missing_%s_%s" % (size, kind), "fail",
                          drop(node + ["prepared"]), "prepared_missing_%s" % base_where))
            cases.append(("prepared_not_visible_%s_%s" % (size, kind), "fail",
                          mutate(node + ["prepared", "ok"], False),
                          "prepared_ok_%s" % base_where))

    node = ["visible", "10x10", "short", "runs", 0]
    cases.append(("visible_at_missing", "fail", drop(node + ["visibleAt"]),
                  "visible_at_missing_visible_10x10_short_0"))
    cases.append(("visible_at_css_hidden", "fail",
                  mutate(node + ["visibleAt", "cssVisible"], False),
                  "visible_at_css_visible_10x10_short_0"))
    cases.append(("visible_at_wrong_machine", "fail",
                  mutate(node + ["visibleAt", "id"], "t9"),
                  "visible_at_machine_visible_10x10_short_0"))
    cases.append(("visible_at_wrong_text", "fail",
                  mutate(node + ["visibleAt", "text"], "9-й рейс · 5 м³"),
                  "visible_at_text_visible_10x10_short_0"))
    cases.append(("visible_scrolled_for_credit", "fail",
                  mutate(node + ["measurerScrollsDuring"], 1),
                  "scrolls_during_visible_10x10_short_0"))
    cases.append(("visible_scrolled_at_moment", "fail",
                  mutate(node + ["visibleAt", "measurerScrollsDuring"], 1),
                  "visible_at_scroll_visible_10x10_short_0"))
    cases.append(("visible_scrolls_no_field", "fail",
                  drop(node + ["measurerScrollsDuring"]),
                  "scrolls_during_visible_10x10_short_0"))
    cases.append(("visible_scrolls_moment_no_field", "fail",
                  drop(node + ["visibleAt", "measurerScrollsDuring"]),
                  "visible_at_scroll_visible_10x10_short_0"))
    cases.append(("visible_scrolls_not_number", "fail",
                  mutate(node + ["measurerScrollsDuring"], "0"),
                  "scrolls_during_visible_10x10_short_0"))
    # Отчёт старого формата сам признаётся, что карточка была вне окна в момент
    # видимости: зачёт после поздней прокрутки недопустим.
    cases.append(("legacy_offscreen_claimed", "fail",
                  mutate(node + ["onScreenAtVisible"],
                         {"cardInView": False, "tripInView": False,
                          "id": "t3", "trip": "10-й рейс · 121 м³"}),
                  "legacy_offscreen_visible_10x10_short_0"))
    cases.append(("visible_dom_after_visible", "fail",
                  mutate(node + ["domDelta"], 500.0), "order_visible_10x10_short_0"))
    cases.append(("visible_no_frames", "fail",
                  mutate(node + ["frames"], 1), "frames_visible_10x10_short_0"))
    cases.append(("animation_not_running", "fail",
                  mutate(node + ["animRunning"], False),
                  "anim_running_visible_10x10_short_0"))
    cases.append(("animation_not_at_event", "fail",
                  mutate(["visible", "30x20", "long", "runs", 0, "visibleAt", "animating"], False),
                  "visible_at_anim_visible_30x20_long_0"))
    cases.append(("trip_visible_timeout", "fail",
                  mutate(["visible", "30x20", "long", "runs", 0, "how"], "timeout"),
                  "how_visible_30x20_long_0"))
    cases.append(("render_error", "fail",
                  mutate(node + ["renderError"], "boom"),
                  "render_error_visible_10x10_short_0"))
    cases.append(("final_trips_wrong", "fail",
                  mutate(node + ["finalTrips"], 3),
                  "final_trips_visible_10x10_short_0"))

    # --- Вариант A: правка объёма существующего рейса ---------------------
    for size in ("10x10", "30x20"):
        for kind in ("short", "long"):
            r = copy.deepcopy(sample)
            for run in r["visibleEdit"][size][kind]["runs"]:
                run["delta"] = BASE["visible_limit_ms"] + 0.1
            resync_delta(r, "visibleEdit", size, kind)
            cases.append(("edit_median_%s_%s_above" % (size, kind), "fail", r,
                          "edit_%s_%s_median" % (size, kind)))
            r = copy.deepcopy(sample)
            runs = r["visibleEdit"][size][kind]["runs"]
            for run in runs[-2:]:
                run["delta"] = BASE["visible_limit_ms"] + 0.1
            resync_delta(r, "visibleEdit", size, kind)
            cases.append(("edit_p90_%s_%s_above" % (size, kind), "fail", r,
                          "edit_%s_%s_p90" % (size, kind)))
    cases.append(("edit_text_not_changed", "fail",
                  mutate(["visibleEdit", "10x10", "short", "runs", 0, "textChanged"], False),
                  "edit_text_changed_edit_10x10_short_0"))
    cases.append(("edit_volume_same", "fail",
                  mutate(["visibleEdit", "30x20", "long", "runs", 0, "tripVolumeAfter"],
                         sample["visibleEdit"]["30x20"]["long"]["runs"][0]["tripVolumeBefore"]),
                  "edit_volume_edit_30x20_long_0"))
    cases.append(("edit_rebuilt_list", "fail",
                  mutate(["visibleEdit", "30x20", "short", "runs", 0, "replacedIds"],
                         ["t1", "t2"]),
                  "edit_identity_edit_30x20_short_0"))
    cases.append(("edit_kept_less", "fail",
                  mutate(["visibleEdit", "10x10", "long", "runs", 0, "unchangedKept"], 5),
                  "edit_identity_edit_10x10_long_0"))
    cases.append(("edit_offscreen_at_visible", "fail",
                  mutate(["visibleEdit", "10x10", "short", "runs", 0,
                          "visibleAt", "fullyInViewport"], False),
                  "visible_at_view_edit_10x10_short_0"))
    cases.append(("edit_wrong_machine_at_visible", "fail",
                  mutate(["visibleEdit", "10x10", "short", "runs", 0,
                          "visibleAt", "id"], "t7"),
                  "visible_at_machine_edit_10x10_short_0"))
    cases.append(("edit_no_visible_at", "fail",
                  drop(["visibleEdit", "30x20", "short", "runs", 0, "visibleAt"]),
                  "visible_at_missing_edit_30x20_short_0"))
    cases.append(("edit_non_numeric", "fail",
                  mutate(["visibleEdit", "30x20", "short", "runs", 0, "delta"], "n/a"),
                  "non_numeric_edit_30x20_short_0_delta"))
    cases.append(("edit_anim_not_running", "fail",
                  mutate(["visibleEdit", "10x10", "long", "runs", 0, "animRunning"], False),
                  "edit_anim_edit_10x10_long_0"))

    # --- Ошибки страницы и внешние запросы --------------------------------
    cases.append(("pageerror", "fail",
                  mutate(["network", "pageerrors"], [{"error": "boom"}]),
                  "net_pageerrors"))
    cases.append(("external_request", "fail",
                  mutate(["network", "externalCount"], 1), "net_external"))
    cases.append(("module_http_error", "fail",
                  mutate(["network", "httpErrors"], [{"url": "x", "status": 503}]),
                  "net_http"))

    # --- Повтор без изменений не должен заменять карточки -----------------
    cases.append(("same_data_replaced_cards", "fail",
                  mutate(["measurements", "sameData", "30x20", "runs", 0, "replaced"], 30),
                  "repeat_replaced_sameData_30x20_0"))

    return cases


def self_test():
    """Самопроверка приёмки: подключение гейта и отрицательные контроли.

    Ожидание (version/build/channel) берётся из файлов поставки, образец
    приводится к ним же. Поэтому «зелёный» результат не может получиться из
    того, что гейт поверил подписи внутри образца.
    """
    sample = _normalized(_load_fixture())
    expect = _delivery_expect()
    ok_all = True
    total = 0
    with tempfile.TemporaryDirectory(prefix="perf-renderline-selftest-") as tmp:
        cases = _corruptions(sample)
        if not cases:
            print("САМОПРОВЕРКА НЕ ПОДКЛЮЧЕНА: список случаев пуст")
            return 1
        for case in cases:
            name, want, report, check_id = case[:4]
            extra = list(case[4]) if len(case) > 4 else []
            total += 1
            path = Path(tmp) / ("%s.json" % name)
            path.write_text(json.dumps(report, ensure_ascii=False), encoding="utf-8")
            argv = [sys.executable, "-B", str(Path(__file__).resolve()),
                    "--report", str(path),
                    "--expect-version", expect["version"],
                    "--expect-build", expect["build"],
                    "--expect-channel", expect["channel"]] + extra
            import subprocess
            proc = subprocess.run(argv, capture_output=True, text=True, timeout=120)
            out = proc.stdout or ""
            got = "pass" if proc.returncode == 0 else "fail"
            good = got == want
            why = ""
            if good and want == "pass":
                hit = re.search(r"ИТОГ ПРИЁМКИ: OK \((\d+) проверок\)", out)
                good = bool(hit) and int(hit.group(1)) >= MIN_GATE_CHECKS
                if not good:
                    why = "нет содержательного списка проверок (минимум %d)" % MIN_GATE_CHECKS
            elif good and want == "fail":
                good = ("ПРОВАЛ [%s]" % check_id) in out
                if not good:
                    why = "отказ по чужой причине, нужна проверка %s" % check_id
            if not good:
                ok_all = False
            print("%-4s %-38s ожидание=%s получено=%s код=%d%s"
                  % ("OK" if good else "RED", name, want, got, proc.returncode,
                     ("  " + why) if why else ""))
            if not good:
                tail = out + (proc.stderr or "")
                print("     " + tail.strip().replace("\n", "\n     ")[:1500])
    if total == 0:
        print("САМОПРОВЕРКА НЕ ПОДКЛЮЧЕНА: ни одного случая не выполнено")
        return 1
    print("ИТОГ САМОПРОВЕРКИ: %s (%d случаев)"
          % ("OK" if ok_all else "RED", total))
    return 0 if ok_all else 1


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", default=str(OUT_DEFAULT),
                        help="каталог отчёта и журналов (по умолчанию %s)" % OUT_DEFAULT)
    parser.add_argument("--repeats", type=int, default=REPEATS,
                        help="повторов на размер (не меньше 5)")
    parser.add_argument("--report", default=None,
                        help="проверить готовый отчёт без браузера")
    parser.add_argument("--self-test", action="store_true",
                        help="структурная самопроверка приёмки в памяти")
    parser.add_argument("--expect-version", default=None)
    parser.add_argument("--expect-build", default=None)
    parser.add_argument("--expect-channel", default=None)
    args = parser.parse_args(argv)

    if args.self_test:
        return self_test()

    if args.report:
        path = Path(args.report)
        report = json.loads(path.read_text(encoding="utf-8"))
        if args.expect_version or args.expect_build or args.expect_channel:
            expect = {"version": args.expect_version, "build": args.expect_build,
                      "channel": args.expect_channel}
        else:
            manifest = json.loads((REPO / MANIFEST).read_text(encoding="utf-8"))
            ver = json.loads((REPO / VERSION_JSON).read_text(encoding="utf-8"))
            expect = {"version": ver.get("version"), "build": ver.get("build"),
                      "channel": manifest.get("channel")}
        ok, checks = gate_report(report, expect)
        if not checks:
            print("ГЕЙТ НЕ ПОДКЛЮЧЁН: список проверок пуст — отказ")
            return 1
        for chk in checks:
            if not chk["ok"]:
                print("ПРОВАЛ [%s]: %s" % (chk["id"], chk["detail"]))
        print("ИТОГ ПРИЁМКИ: %s (%d проверок)"
              % ("OK" if ok else "ОТКАЗ", len(checks)))
        return 0 if ok else 1

    if args.repeats < REPEATS:
        raise SystemExit("нужно не меньше %d повторов" % REPEATS)

    manifest = json.loads((REPO / MANIFEST).read_text(encoding="utf-8"))
    ver = json.loads((REPO / VERSION_JSON).read_text(encoding="utf-8"))
    expect = {
        "version": args.expect_version or ver.get("version"),
        "build": args.expect_build or ver.get("build"),
        "channel": args.expect_channel or manifest.get("channel"),
    }

    out_dir = Path(args.out)
    report, ev = measure(out_dir, args.repeats, expect)
    (out_dir / "result.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    ok, checks = gate_report(report, expect)
    report["gate"] = {"ok": ok, "implemented": bool(checks), "checks": checks}
    (out_dir / "result.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    print("Отчёт:", out_dir / "result.json")
    print("Личность:", report["result_meta"]["version"],
          report["result_meta"]["build"], report["result_meta"]["channel"])
    if not checks:
        print("ГЕЙТ НЕ ПОДКЛЮЧЁН: список проверок пуст — отказ")
        return 1
    for chk in checks:
        if not chk["ok"]:
            print("ПРОВАЛ [%s]: %s" % (chk["id"], chk["detail"]))
    print("ИТОГ ПРИЁМКИ: %s (%d проверок)" % ("OK" if ok else "ОТКАЗ", len(checks)))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())