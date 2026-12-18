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
FIXTURE = REPO / "tests" / "global" / "fixtures" / "perf-renderline-1.17.107.json"

PAGE = "index-working-test.html"
MANIFEST = Path("working-test") / "build-manifest.json"
VERSION_JSON = "version.json"
SW = "sw-working-test.js"

VIEWPORT = "393x852@3"
SIZES = [{"label": "30x20", "n": 30, "m": 20}, {"label": "10x10", "n": 10, "m": 10}]
REPEATS = 5
DURATION_LIMIT_S = 480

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
      totalMs:t2-t0, cardsAfter:after.length,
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
    return {n:v.length, min:s[0], med:median(s), p90:q(0.9), max:s[s.length-1]};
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

# Пункт 12: метки «получено» и «видно». Отличия от tests/global/line-card-index-browser.py:
# delta не округляется, добавлены пересечение карточки с окном, принадлежность
# нужной машине и подтверждение видимого текста на экране (после прокрутки,
# если карточка оказалась ниже окна). Анимация — штатная.
VISIBLE = r"""(args) => {
  const {n, m, repeats} = args;
  const list = () => document.getElementById('trucksLineList');
  const cards = () => Array.from(list().querySelectorAll('.truck-card[data-truck-id]'));
  const now = () => performance.now();
  const sleep = ms => new Promise(r => setTimeout(r, ms));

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
  function tripTextOf(card){
    if(!card)return null;
    const t=card.querySelector('.info-trip');
    return t?t.textContent.trim():null;
  }
  function inViewport(rect){
    const vw=window.innerWidth, vh=window.innerHeight;
    return rect.width>0 && rect.height>0 && rect.bottom>0 && rect.right>0 &&
      rect.top<vh && rect.left<vw;
  }
  function geometry(id){
    const c=cardOf(id);
    if(!c)return {card:null};
    const r=c.getBoundingClientRect();
    const t=c.querySelector('.info-trip');
    const tr=t?t.getBoundingClientRect():null;
    return {card:{top:r.top,bottom:r.bottom,left:r.left,right:r.right,
        width:r.width,height:r.height},
      cardInView:inViewport(r),
      tripInView:tr?inViewport(tr):false,
      trip:tripTextOf(c), connected:c.isConnected, parent:c.parentElement===list(),
      id:c.dataset.truckId||null};
  }

  async function one(kind,n,m,r){
    setup(n,m-1);
    await settle(9000); await sleep(120);
    try {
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
      // Чужое событие: снимок уже спроецирован в state, дальше renderAll().
      state.logs.push({id:'lx'+r+'_'+otherId,truckId:otherId,volume:13,
        timestamp:Date.now(),shiftId:'s'});
      const receiveAt=now();
      let renderError=null;
      try { renderAll(); } catch(e) { renderError=String(e&&e.message); }
      const want=String(m)+'-й';
      const vis=await new Promise(resolve=>{
        let done=false;
        const finish=how=>{
          if(done)return; done=true;
          try { mo.disconnect(); } catch(e) {}
          clearTimeout(to);
          requestAnimationFrame(()=>requestAnimationFrame(()=>resolve({how,at:now()})));
        };
        const check=()=>{
          const c=cardOf(otherId);
          const trip=tripTextOf(c);
          if(c && trip && trip.split(' ')[0]===want && c.isConnected &&
             c.parentElement===list()) finish('mutation');
        };
        const mo=new MutationObserver(check);
        mo.observe(list(),{childList:true,subtree:true,characterData:true,attributes:true});
        const to=setTimeout(()=>finish('timeout'),12000);
        check();
      });
      const delta=vis.at-receiveAt;              // без округления
      const animatingAtVisible=!!window.__lineAnimating;
      const onScreen=geometry(otherId);
      const settled=await settle(15000);
      // Подтверждение на экране: если карточка не попала в окно, прокручиваем
      // её и проверяем видимый текст; это уже после метрики, не влияет на delta.
      let screen=geometry(otherId);
      let scrolled=false;
      if (!(screen.cardInView && screen.tripInView)) {
        const c=cardOf(otherId);
        if (c) c.scrollIntoView({block:'center', inline:'nearest'});
        await sleep(120);
        await new Promise(res=>requestAnimationFrame(()=>requestAnimationFrame(res)));
        scrolled=true;
        screen=geometry(otherId);
      }
      const perTruck={};
      state.logs.forEach(l=>{perTruck[l.truckId]=(perTruck[l.truckId]||0)+1;});
      const maxTrips=Math.max.apply(null,Object.values(perTruck));
      const ids=cards().map(c=>c.dataset.truckId);
      return {kind,n,m,repeat:r,arrivedId,otherId,animStarted,animRunning,
        tripsBefore,receiveAfterAnimStart:receiveAt-animStart,
        delta, how:vis.how, animatingAtVisible, renderError, settled,
        onScreenAtVisible:{cardInView:onScreen.cardInView,
          tripInView:onScreen.tripInView, id:onScreen.id,
          trip:onScreen.trip, connected:onScreen.connected,
          height:onScreen.card?onScreen.card.height:null},
        screenConfirmed:!!(screen.cardInView && screen.tripInView &&
          screen.id===otherId && screen.connected && screen.parent &&
          screen.trip && screen.trip.split(' ')[0]===want),
        screenScrolled:scrolled,
        screen:{cardInView:screen.cardInView, tripInView:screen.tripInView,
          id:screen.id, trip:screen.trip,
          height:screen.card?screen.card.height:null},
        finalTrip:tripTextOf(cardOf(otherId)),
        finalTrips:perTruck[otherId]||0, maxTripsAnyTruck:maxTrips,
        cards:ids.length, unique:new Set(ids).size===ids.length,
        size:{label:n+'x'+m,n,m}};
    } finally {
      // ничего не подменяем: стенд штатный
    }
  }

  return (async () => {
    const shortRuns=[], longRuns=[];
    for (let r=0;r<repeats;r++) shortRuns.push(await one('short',n,m,r));
    for (let r=0;r<repeats;r++) longRuns.push(await one('long',n,m,r));
    return {short:shortRuns, long:longRuns};
  })();
}"""

# Обязательный сценарий задачи 50 (вариант A): правка объёма СУЩЕСТВУЮЩЕГО
# рейса, применённая через renderAll() во время чужой анимации. Метрика
# T_visible − T_receive без округления. Дополнительно сохраняется идентичность
# узлов: заменены могут быть только правящаяся и анимируемая карточки (FLIP
# штатно меняет узел анимируемой), остальные обязаны остаться теми же
# элементами, иначе «обновление карточки» окажется пересборкой списка.
VISIBLE_EDIT = r"""(args) => {
  const {n, m, repeats} = args;
  const list = () => document.getElementById('trucksLineList');
  const cards = () => Array.from(list().querySelectorAll('.truck-card[data-truck-id]'));
  const now = () => performance.now();
  const sleep = ms => new Promise(r => setTimeout(r, ms));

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
  function tripTextOf(card){
    if(!card)return null;
    const t=card.querySelector('.info-trip');
    return t?t.textContent.trim():null;
  }
  function inViewport(rect){
    const vw=window.innerWidth, vh=window.innerHeight;
    return rect.width>0 && rect.height>0 && rect.bottom>0 && rect.right>0 &&
      rect.top<vh && rect.left<vw;
  }
  function geometry(id){
    const c=cardOf(id);
    if(!c)return {card:null};
    const r=c.getBoundingClientRect();
    const t=c.querySelector('.info-trip');
    const tr=t?t.getBoundingClientRect():null;
    return {card:{top:r.top,bottom:r.bottom,left:r.left,right:r.right,
        width:r.width,height:r.height},
      cardInView:inViewport(r),
      tripInView:tr?inViewport(tr):false,
      trip:tripTextOf(c), connected:c.isConnected, parent:c.parentElement===list(),
      id:c.dataset.truckId||null};
  }

  async function one(kind,n,m,r){
    setup(n,m);
    await settle(9000); await sleep(120);
    // Приезжает последняя машина (её карточка гарантированно меняет порядок,
    // иначе штатная анимация не запускается). Объём правится у ДРУГОЙ машины:
    // short — соседняя, long — вторая сверху, то есть далеко от анимации.
    const arrivedId = 't'+n;
    const editId = kind==='short' ? 't'+(n-1) : 't2';
    const beforeCards = cards();
    const beforeById = new Map(beforeCards.map(c=>[c.dataset.truckId, c]));
    const textBefore = tripTextOf(cardOf(editId));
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
    const ownLogs=state.logs.filter(l=>l.truckId===editId);
    const target=ownLogs[ownLogs.length-1];
    const volumeBefore=target?target.volume:null;
    if (target) target.volume = (Number(target.volume)||0) + 1;   // тот же рейс, новый объём
    const receiveAt=now();
    let renderError=null;
    try { renderAll(); } catch(e) { renderError=String(e&&e.message); }
    const vis=await new Promise(resolve=>{
      let done=false;
      const finish=how=>{
        if(done)return; done=true;
        try { mo.disconnect(); } catch(e) {}
        clearTimeout(to);
        requestAnimationFrame(()=>requestAnimationFrame(()=>resolve({how,at:now()})));
      };
      const check=()=>{
        const c=cardOf(editId);
        const txt=tripTextOf(c);
        if(c && txt && textBefore!==null && txt!==textBefore &&
           c.isConnected && c.parentElement===list()) finish('mutation');
      };
      const mo=new MutationObserver(check);
      mo.observe(list(),{childList:true,subtree:true,characterData:true,attributes:true});
      const to=setTimeout(()=>finish('timeout'),12000);
      check();
    });
    const delta=vis.at-receiveAt;               // без округления
    const animatingAtVisible=!!window.__lineAnimating;
    const onScreen=geometry(editId);
    const settled=await settle(15000);
    // Идентичность узлов: пересборки списка быть не должно. Заменены могут быть
    // только две карточки — изменённая и анимируемая (FLIP штатно меняет её
    // узел, как и в сценарии перестановки); все остальные остаются теми же.
    const replacedIds=[];
    beforeById.forEach((el,id)=>{ if(!el.isConnected) replacedIds.push(id); });
    let unchangedKept=0;
    beforeById.forEach((el,id)=>{
      if(id!==editId && id!==arrivedId && el.isConnected) unchangedKept++;
    });
    let screen=geometry(editId);
    let scrolled=false;
    if (!(screen.cardInView && screen.tripInView)) {
      const c=cardOf(editId);
      if (c) c.scrollIntoView({block:'center', inline:'nearest'});
      await sleep(120);
      await new Promise(res=>requestAnimationFrame(()=>requestAnimationFrame(res)));
      scrolled=true;
      screen=geometry(editId);
    }
    const perTruck={};
    state.logs.forEach(l=>{perTruck[l.truckId]=(perTruck[l.truckId]||0)+1;});
    const maxTrips=Math.max.apply(null,Object.values(perTruck));
    const ids=cards().map(c=>c.dataset.truckId);
    const textAfter=tripTextOf(cardOf(editId));
    return {kind,n,m,repeat:r,arrivedId,editId,
      volumeBefore, volumeAfter: target?target.volume:null,
      textBefore, textAfter, textChanged: !!(textAfter && textAfter!==textBefore),
      animStarted,animRunning,receiveAfterAnimStart:receiveAt-animStart,
      visibleAfterAnimStart:vis.at-animStart,
      delta, how:vis.how, animatingAtVisible, renderError, settled,
      onScreenAtVisible:{cardInView:onScreen.cardInView, tripInView:onScreen.tripInView,
        id:onScreen.id, trip:onScreen.trip, connected:onScreen.connected,
        height:onScreen.card?onScreen.card.height:null},
      screenConfirmed:!!(screen.cardInView && screen.tripInView &&
        screen.id===editId && screen.connected && screen.parent &&
        screen.trip && screen.trip===textAfter),
      screenScrolled:scrolled,
      screen:{cardInView:screen.cardInView, tripInView:screen.tripInView,
        id:screen.id, trip:screen.trip,
        height:screen.card?screen.card.height:null},
      replacedIds, replacedCards:replacedIds.length,
      unchangedKept, expectedUnchanged:n-2,
      finalTrips:perTruck[editId]||0, maxTripsAnyTruck:maxTrips,
      cards:ids.length, unique:new Set(ids).size===ids.length,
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
                for s in SIZES:
                    raw = page.evaluate(
                        VISIBLE, {"n": s["n"], "m": s["m"], "repeats": repeats})
                    visible[s["label"]] = {
                        "short": {"runs": raw["short"]},
                        "long": {"runs": raw["long"]},
                    }
                    raw_edit = page.evaluate(
                        VISIBLE_EDIT, {"n": s["n"], "m": s["m"], "repeats": repeats})
                    visible_edit[s["label"]] = {
                        "short": {"runs": raw_edit["short"]},
                        "long": {"runs": raw_edit["long"]},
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
            st = _stats(values) if values else None
            # Отчётные stats не должны расходиться с сырыми прогонами.
            reported = (same_node or {}).get("sync") or {}
            if st and _finite(reported.get("median")) and _finite(reported.get("p90")):
                add("stats_consistency_%s" % label,
                    abs(reported["median"] - st["median"]) < 1e-9
                    and abs(reported["p90"] - st["p90"]) < 1e-9,
                    "stats в отчёте med/p90=%r/%r, по сырым=%r/%r"
                    % (reported.get("median"), reported.get("p90"),
                       st["median"], st["p90"]))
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

        # Диагностические сценарии обязаны присутствовать и быть числовыми.
        diagnostics = {
            "contentChange": ("syncMs", "totalMs"),
            "reorder": ("syncMs", "lockHeldMs", "secondCallMs"),
            "schedule": ("latencyMs", "renderSyncMs"),
            "duringLock": ("scheduleLatencyMs",),
            "burst": ("innerRenderCalls", "generations"),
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
            for idx, run in enumerate(runs):
                where = "%s_%s_%d" % (key, label, idx)
                evidence_ok = size_evidence(run, where, label, n, m) and evidence_ok
                for field in fields:
                    number(run, field, where)
            add("size_evidence_%s_%s" % (key, label), evidence_ok,
                "в каждом прогоне %s/%s должно быть доказательство размера"
                % (key, label))

    # --- Видимое обновление во время движения (пункт 12) ----------------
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
                size_evidence(run, where, label, n, m)
                v = number(run, "delta", where)
                if v is not None:
                    values.append(v)
                add("anim_started_%s" % where, run.get("animStarted") is True,
                    "анимация события А не началась: animStarted=%r" % (run.get("animStarted"),))
                add("anim_running_%s" % where, run.get("animRunning") is True,
                    "анимация не шла к приходу события Б: animRunning=%r"
                    % (run.get("animRunning"),))
                add("anim_visible_%s" % where, run.get("animatingAtVisible") is True,
                    "событие стало видно после конца анимации: animatingAtVisible=%r"
                    % (run.get("animatingAtVisible"),))
                recv = run.get("receiveAfterAnimStart")
                add("receive_window_%s" % where, _finite(recv) and 100 <= recv <= 800,
                    "событие Б пришло через %r мс после старта анимации" % (recv,))
                add("trips_before_%s" % where, run.get("tripsBefore") == m - 1,
                    "до события Б у машины %r рейсов, ожидалось %d"
                    % (run.get("tripsBefore"), m - 1))
                add("visible_how_%s" % where, run.get("how") == "mutation",
                    "новый текст не появился в DOM: how=%r" % (run.get("how"),))
                screen = run.get("screen") or {}
                add("screen_confirmed_%s" % where, run.get("screenConfirmed") is True,
                    "видимый текст не подтверждён на экране: screenConfirmed=%r"
                    % (run.get("screenConfirmed"),))
                add("screen_machine_%s" % where, screen.get("id") == run.get("otherId"),
                    "на экране машина %r вместо %r" % (screen.get("id"), run.get("otherId")))
                trip = screen.get("trip") or ""
                add("screen_trip_%s" % where, isinstance(trip, str) and trip.split(" ")[0] == "%d-й" % m,
                    "на экране текст %r вместо «%d-й …»" % (trip, m))
                add("screen_in_view_%s" % where,
                    screen.get("cardInView") is True and screen.get("tripInView") is True,
                    "карточка/текст не в окне: %r" % (screen,))
                add("final_trips_%s" % where,
                    run.get("finalTrips") == m and _finite(run.get("maxTripsAnyTruck"))
                    and run["maxTripsAnyTruck"] <= 20 and run.get("cards") == n
                    and run.get("unique") is True,
                    "после анимации: рейсов %r, максимум %r, карточек %r, unique=%r"
                    % (run.get("finalTrips"), run.get("maxTripsAnyTruck"),
                       run.get("cards"), run.get("unique")))
                add("render_error_%s" % where, run.get("renderError") is None,
                    "ошибка пути снимка: %r" % (run.get("renderError"),))
                add("on_screen_recorded_%s" % where,
                    isinstance(run.get("onScreenAtVisible"), dict)
                    and "cardInView" in run["onScreenAtVisible"]
                    and "tripInView" in run["onScreenAtVisible"],
                    "не записано пересечение карточки с окном в момент видимости")
            st = _stats(values) if values else None
            if st is None:
                add("visible_%s_values" % where0, False,
                    "нет числовых значений delta для медианы и p90")
            else:
                lim = BASE["visible_limit_ms"]
                add("visible_%s_median" % where0, st["median"] <= lim,
                    "медиана видимости %.6f мс > %.1f мс" % (st["median"], lim))
                add("visible_%s_p90" % where0, st["p90"] <= lim,
                    "p90 видимости %.6f мс > %.1f мс (максимум %.6f)"
                    % (st["p90"], lim, st["max"]))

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
                size_evidence(run, where, label, n, m)
                v = number(run, "delta", where)
                if v is not None:
                    values.append(v)
                add("edit_anim_%s" % where,
                    run.get("animStarted") is True and run.get("animRunning") is True
                    and run.get("animatingAtVisible") is True,
                    "анимация не шла в нужные моменты: %r/%r/%r"
                    % (run.get("animStarted"), run.get("animRunning"),
                       run.get("animatingAtVisible")))
                recv = run.get("receiveAfterAnimStart")
                add("edit_receive_window_%s" % where, _finite(recv) and 100 <= recv <= 800,
                    "правка пришла через %r мс после старта анимации" % (recv,))
                add("edit_volume_%s" % where,
                    _finite(run.get("volumeBefore")) and _finite(run.get("volumeAfter"))
                    and run["volumeAfter"] > run["volumeBefore"],
                    "объём рейса не изменился: %r → %r"
                    % (run.get("volumeBefore"), run.get("volumeAfter")))
                add("edit_text_changed_%s" % where, run.get("textChanged") is True,
                    "текст карточки не изменился: %r → %r"
                    % (run.get("textBefore"), run.get("textAfter")))
                add("edit_how_%s" % where, run.get("how") == "mutation",
                    "новый текст не появился в DOM: how=%r" % (run.get("how"),))
                add("edit_trips_%s" % where, run.get("finalTrips") == m,
                    "у машины %r рейсов, ожидалось %d" % (run.get("finalTrips"), m))
                add("edit_max_trips_%s" % where,
                    _finite(run.get("maxTripsAnyTruck")) and run["maxTripsAnyTruck"] <= 20,
                    "максимум рейсов у машины %r" % (run.get("maxTripsAnyTruck"),))
                add("edit_cards_%s" % where,
                    run.get("cards") == n and run.get("unique") is True,
                    "карточек %r, unique=%r" % (run.get("cards"), run.get("unique")))
                # Остальные карточки обязаны остаться теми же элементами:
                # замена допустима только у изменённой.
                replaced = run.get("replacedIds")
                add("edit_identity_%s" % where,
                    run.get("unchangedKept") == n - 2
                    and isinstance(replaced, list)
                    and all(x in (run.get("editId"), run.get("arrivedId")) for x in replaced),
                    "сохранено %r из %d карточек (не считая правящейся и анимируемой), "
                    "заменены %r (правится %r, приезжает %r)"
                    % (run.get("unchangedKept"), n - 2, replaced,
                       run.get("editId"), run.get("arrivedId")))
                add("edit_screen_%s" % where, run.get("screenConfirmed") is True,
                    "видимый текст правки не подтверждён на экране: %r" % (run.get("screen"),))
                screen = run.get("screen") or {}
                add("edit_screen_machine_%s" % where, screen.get("id") == run.get("editId"),
                    "на экране машина %r вместо %r" % (screen.get("id"), run.get("editId")))
                add("edit_render_error_%s" % where, run.get("renderError") is None,
                    "ошибка пути снимка: %r" % (run.get("renderError"),))
            st = _stats(values) if values else None
            if st is None:
                add("edit_%s_values" % where0, False,
                    "нет числовых значений delta для медианы и p90")
            else:
                lim = BASE["visible_limit_ms"]
                add("edit_%s_median" % where0, st["median"] <= lim,
                    "медиана видимости правки %.6f мс > %.1f мс" % (st["median"], lim))
                add("edit_%s_p90" % where0, st["p90"] <= lim,
                    "p90 видимости правки %.6f мс > %.1f мс (максимум %.6f)"
                    % (st["p90"], lim, st["max"]))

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

    ok = all(chk["ok"] for chk in checks)
    return ok, checks


# ---------------------------------------------------------------------------
# Самопроверка приёмки (в памяти, без браузера и без сети)
# ---------------------------------------------------------------------------
def _load_fixture():
    if not FIXTURE.exists():
        raise SystemExit("нет образца отчёта: %s" % FIXTURE)
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


def _corruptions(sample):
    """(имя, ожидание, отчёт) — ожидание 'fail' или 'pass'."""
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

    cases.append(("valid", "pass", copy.deepcopy(sample)))

    # Малые превышения каждого порога — ровно за пределом, без округления.
    for size in ("10x10", "30x20"):
        lim_med = BASE["median_limit"][size]
        lim_p90 = BASE["p90_limit"][size]
        # Медиана: все пять значений за пределом.
        r = copy.deepcopy(sample)
        for run in r["measurements"]["sameData"][size]["runs"]:
            run["syncMs"] = lim_med + 0.0001
        cases.append(("median_%s_above" % size, "fail", r))
        # p90: только два верхних значения за пределом (при 5 повторах p90 —
        # четвёртое значение, медиана при этом остаётся ниже предела).
        r = copy.deepcopy(sample)
        runs = r["measurements"]["sameData"][size]["runs"]
        for run in runs[-2:]:
            run["syncMs"] = lim_p90 + 0.0001
        cases.append(("p90_%s_above" % size, "fail", r))

    # Видимое обновление: медиана и p90 отдельно.
    for size in ("10x10", "30x20"):
        for kind in ("short", "long"):
            r = copy.deepcopy(sample)
            for run in r["visible"][size][kind]["runs"]:
                run["delta"] = BASE["visible_limit_ms"] + 0.1
            cases.append(("visible_median_%s_%s_above" % (size, kind), "fail", r))
            r = copy.deepcopy(sample)
            runs = r["visible"][size][kind]["runs"]
            for run in runs[-2:]:
                run["delta"] = BASE["visible_limit_ms"] + 0.1
            cases.append(("visible_p90_%s_%s_above" % (size, kind), "fail", r))

    # Пропущенные данные и сценарии.
    cases.append(("missing_scenario", "fail",
                  drop(["measurements", "sameData", "10x10"])))
    cases.append(("missing_visible_kind", "fail",
                  drop(["visible", "30x20", "long"])))
    cases.append(("missing_edit_kind", "fail",
                  drop(["visibleEdit", "30x20", "long"])))
    cases.append(("missing_run", "fail", mutate(["measurements", "sameData", "30x20", "runs"],
                                                sample["measurements"]["sameData"]["30x20"]["runs"][:4])))
    cases.append(("empty_runs", "fail", mutate(["measurements", "sameData", "10x10", "runs"], [])))

    # Нечисловые данные.
    cases.append(("non_numeric_string", "fail",
                  mutate(["measurements", "sameData", "10x10", "runs", 0, "syncMs"], "4,6")))
    cases.append(("non_numeric_none", "fail",
                  mutate(["measurements", "sameData", "30x20", "runs", 0, "syncMs"], None)))
    cases.append(("non_numeric_bool", "fail",
                  mutate(["measurements", "sameData", "10x10", "runs", 1, "syncMs"], True)))
    cases.append(("visible_non_numeric", "fail",
                  mutate(["visible", "10x10", "short", "runs", 0, "delta"], "n/a")))

    # Нарушенный размер и предел (только метаданные, данные не создаются).
    cases.append(("size_violation_machines", "fail",
                  mutate(["limitsProof", "observedMaxMachines"], 31)))
    cases.append(("size_violation_trips", "fail",
                  mutate(["limitsProof", "observedMaxTripsAnyTruck"], 21)))
    cases.append(("limit_flag_false", "fail",
                  mutate(["limitsProof", "allWithinLimit"], False)))
    cases.append(("run_size_mismatch", "fail",
                  mutate(["measurements", "sameData", "30x20", "runs", 0, "size", "n"], 31)))
    cases.append(("scenario_trips_over_limit", "fail",
                  mutate(["limitsProof", "scenarioMatrix", 0, "tripsPerTruck"], 21)))

    # Неверная версия / build / канал.
    cases.append(("wrong_version", "fail", mutate(["result_meta", "version"], "1.17.106")))
    cases.append(("wrong_build", "fail", mutate(["result_meta", "build"], "e18b04055455bf0a")))
    cases.append(("wrong_channel", "fail", mutate(["result_meta", "channel"], "working-1.17.106")))
    cases.append(("wrong_page_meta", "fail",
                  mutate(["result_meta", "page", "meta_build"], "0000000000000000")))

    # Анимация не шла / текст не подтверждён на экране — замер недостоверен.
    cases.append(("animation_not_running", "fail",
                  mutate(["visible", "10x10", "short", "runs", 0, "animRunning"], False)))
    cases.append(("animation_not_visible_at_event", "fail",
                  mutate(["visible", "30x20", "long", "runs", 0, "animatingAtVisible"], False)))
    cases.append(("screen_not_confirmed", "fail",
                  mutate(["visible", "10x10", "short", "runs", 0, "screenConfirmed"], False)))
    cases.append(("screen_wrong_machine", "fail",
                  mutate(["visible", "10x10", "short", "runs", 0, "screen", "id"], "t9")))
    cases.append(("trip_visible_timeout", "fail",
                  mutate(["visible", "30x20", "long", "runs", 0, "how"], "timeout")))

    # Ошибки страницы и внешние запросы — отказ.
    cases.append(("pageerror", "fail",
                  mutate(["network", "pageerrors"], [{"error": "boom"}])))
    cases.append(("external_request", "fail",
                  mutate(["network", "externalCount"], 1)))
    cases.append(("module_http_error", "fail",
                  mutate(["network", "httpErrors"], [{"url": "x", "status": 503}])))

    # Повтор без изменений не должен заменять карточки.
    cases.append(("same_data_replaced_cards", "fail",
                  mutate(["measurements", "sameData", "30x20", "runs", 0, "replaced"], 30)))

    # Правка объёма существующего рейса (вариант A): порог и доказательства.
    for size in ("10x10", "30x20"):
        for kind in ("short", "long"):
            r = copy.deepcopy(sample)
            for run in r["visibleEdit"][size][kind]["runs"]:
                run["delta"] = BASE["visible_limit_ms"] + 0.1
            cases.append(("edit_median_%s_%s_above" % (size, kind), "fail", r))
            r = copy.deepcopy(sample)
            for run in r["visibleEdit"][size][kind]["runs"][-2:]:
                run["delta"] = BASE["visible_limit_ms"] + 0.1
            cases.append(("edit_p90_%s_%s_above" % (size, kind), "fail", r))
    cases.append(("edit_text_not_changed", "fail",
                  mutate(["visibleEdit", "10x10", "short", "runs", 0, "textChanged"], False)))
    cases.append(("edit_volume_same", "fail",
                  mutate(["visibleEdit", "30x20", "long", "runs", 0, "volumeAfter"], 12)))
    # Пересборка списка: заменены чужие карточки, а не только изменённая.
    cases.append(("edit_rebuilt_list", "fail",
                  mutate(["visibleEdit", "30x20", "short", "runs", 0, "replacedIds"], ["t1", "t2"])))
    cases.append(("edit_kept_less", "fail",
                  mutate(["visibleEdit", "10x10", "long", "runs", 0, "unchangedKept"], 5)))
    cases.append(("edit_screen_wrong_machine", "fail",
                  mutate(["visibleEdit", "10x10", "short", "runs", 0, "screen", "id"], "t7")))
    cases.append(("edit_non_numeric", "fail",
                  mutate(["visibleEdit", "30x20", "short", "runs", 0, "delta"], "n/a")))
    cases.append(("edit_anim_not_running", "fail",
                  mutate(["visibleEdit", "10x10", "long", "runs", 0, "animRunning"], False)))

    return cases


def self_test():
    """Структурная самопроверка приёмки. Только чтение образца и временные файлы."""
    sample = _load_fixture()
    expect = {
        "version": sample["result_meta"]["version"],
        "build": sample["result_meta"]["build"],
        "channel": sample["result_meta"]["channel"],
    }
    ok_all = True
    total = 0
    with tempfile.TemporaryDirectory(prefix="perf-renderline-selftest-") as tmp:
        for name, want, report in _corruptions(sample):
            total += 1
            path = Path(tmp) / ("%s.json" % name)
            path.write_text(json.dumps(report, ensure_ascii=False), encoding="utf-8")
            argv = [sys.executable, "-B", str(Path(__file__).resolve()),
                    "--report", str(path), "--expect-version", expect["version"],
                    "--expect-build", expect["build"], "--expect-channel", expect["channel"]]
            import subprocess
            proc = subprocess.run(argv, capture_output=True, text=True, timeout=120)
            got = "pass" if proc.returncode == 0 else "fail"
            good = got == want
            if not good:
                ok_all = False
            print("%-4s %-34s ожидание=%s получено=%s код=%d"
                  % ("OK" if good else "RED", name, want, got, proc.returncode))
            if not good:
                tail = (proc.stdout or "") + (proc.stderr or "")
                print("     " + tail.strip().replace("\n", "\n     ")[:1500])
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
        print("ГЕЙТ НЕ ПОДКЛЮЧЁН: отказ при регрессии ещё не проверен (RED-этап)")
        return 0
    for chk in checks:
        if not chk["ok"]:
            print("ПРОВАЛ [%s]: %s" % (chk["id"], chk["detail"]))
    print("ИТОГ ПРИЁМКИ: %s (%d проверок)" % ("OK" if ok else "ОТКАЗ", len(checks)))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())