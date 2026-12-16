#!/usr/bin/env python3
"""Аудит 106, пункт 29: указатель дополнительных рейсов у правого края листа.

Требование плана (этап 7, п.29): указатель дополнительных рейсов виден,
пока справа за краем листа остаются реальные рейсы; исчезает на правом краю
и при отсутствии переполнения (в том числе когда прокрутить можно только
пустой хвост или осталась широкая шапка «Нет смены»). Указатель живёт в
зарезервированном жёлобе справа от листа, не перекрывает текст и не
увеличивает scrollWidth, не попадает в клон листа, просмотрщик и PNG, не
плодит копии и наблюдатели при перерисовках и восстановлении архива.
Касание по указателю открывает просмотрщик, горизонтальный свайп от него
прокручивает нужный лист (без открытия просмотрщика), вертикальный жест
не перехватывается, колесо прокручивает лист.

Фикстура (вымышленные локальные данные, предел 30 машин × 20 рейсов на линию):
  * 30 машин × 20 рейсов: t1..t29 обычные, t30 — ГАИ; t2 и t29 целиком «по месту»
    (печатаются в нижних строках направлений);
  * архив a1 — те же 30×20 на 13.12.2026, a2 — 1×1 на 12.12.2026;
  * отдельные сценарии: 1×1 (все рейсы видны, прокручивается пустой хвост),
    только маркеры (точка прибытия, «Д», ожидающая ТТН) без рейсов,
    крайний рейс (№20) только в нижней строке направления с пропуском в верхней,
    переход заполненной сводки в «Нет смены» с оставшейся широкой шапкой.

Проверяется в настоящем Chromium (только headless; окна не открываются):
  * видимость указателя сверяется с независимой геометрией реальных рейсов
    (`.paper-trip-num`): есть ли ячейка рейса правее видимого края обёртки
    (допуск 1 CSS px), а не с числом рейсов или числом непустых ячеек;
  * на 320/360/393×852/430 и планшете 1024×768: начало/середина/правый край/
    возврат, реальная видимость в жёлобе вне обёртки, hit test по указателю,
    доступность последней ячейки, отсутствие роста scrollWidth, пересечение с
    реальными текстовыми фрагментами (Range) и читаемость итога;
  * физический touch-ввод через CDP (не DOM-события, не mouse): свайп от
    центра указателя и от листа рядом на сводке/архиве 320 и 393, нажатие без
    движения, колесо, вертикальный жест, отмена и завершение жеста, смена
    листа во время жеста, архив 320 (итог и крайний рейс №20);
  * перерисовки (3 раза), смена вкладки, изменение ширины, независимость
    сводки/ГАИ/архива, восстановление позиции архива и запоздалое название
    материала, смена типа/даты архива, «Нет смены», разные длины листа;
  * один указатель на обёртку, нет накопления копий и ошибок;
  * указатель не внутри `.paper-report-container`, отсутствует в просмотрщике,
    настоящая выгрузка PNG сводки и архива повторяется с тем же SHA-256;
  * ошибок страницы/консоли/модулей 0, внешних запросов 0, сорванных локальных 0.

Режимы:
  * --source (по умолчанию) — собранная страница, но core.js (по modules.json),
    features/paper-viewer.js, features/direction-ui.js и styles/style-04.css
    подставлены из актуальных исходников на свои места в каскаде;
  * --built — собранная страница как есть (без подмен);
  * --from <каталог> — копия дерева для RED (как --source, но из копии);
  * --headless — без окна (режим по умолчанию; явный headless=True);
  * --headed — видимое окно только DISPLAY=:99 (в текущем задании не используется).

Запуск:
  env -u DISPLAY CI=true GITHUB_ACTIONS=true python3 tests/global/paper-scroll-hint-browser.py --source --headless --shots <уникальный_каталог>
Код возврата: 0 — все проверки прошли, 1 — есть провалы.
"""
import argparse
import hashlib
import http.server
import json
import os
import re
import struct
import sys
import tempfile
import threading
import time
import urllib.parse
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "working-test"
SOURCE = APP / "source"
PAGE_PATH = "/index-working-test.html"
# Стили модуля style-04: база и файлы владельцев, порядок склейки как в
# modules.json (аудит 106, №43). Читает style_module_sources.
FEATURE_MODULES = ("features/paper-viewer.js", "features/direction-ui.js")

# Фикстура: ровно предел 30 машин × 20 рейсов. Данные вымышленные.
FIXTURE = r"""(() => {
  hasPermission=()=>true; hasTabAccess=()=>true; permissionsLoaded=true;
  currentUserRole='admin'; currentUserStatus='active'; currentUid='debug_admin'; currentEmail='e@test';
  document.body.setAttribute('data-perms-ready','1');
  window.__directionMaterialName=()=>'Гранулят Пушкин';
  window.__materialDeferred = new Promise(res => { window.__materialResolve = () => res('Гранулят Пушкин'); });
  window.directionMaterialLabelFor=()=>window.__materialDeferred;
  const overlay=document.getElementById('authOverlay'); if(overlay) overlay.style.display='none';
  document.querySelectorAll('.container').forEach(x=>x.style.display='block');
  document.querySelectorAll('.tab-content').forEach(x=>x.classList.remove('active'));
  const tab=document.getElementById('tab-report');
  if(tab){tab.classList.add('active');tab.style.display='block';
    document.querySelectorAll('.tab-content').forEach(x=>{if(x!==tab)x.style.display='none';});}
  const now=Date.UTC(2026,11,13,6,0,0);
  state.shift={id:'s',objectId:'o',objectName:'Сетевая ул.',startDate:'13.12.2026'};
  state.trucks=[]; state.logs=[]; state.truckStatus={};
  const longBrand='Мерседес-Бенц Актрос';
  for(let n=1;n<=30;n++){
    const id='t'+n, isGAI=(n===30);
    const brand = n===1 ? longBrand : ('Мерседес '+n);
    const number = 'а'+String(100+n)+'вс777';
    state.trucks.push({id,brand,number,defaultVol:30,isGAI});
    state.truckStatus[id]={onLine:true,shiftId:'s',cycleRevision:1,ttnRevision:0};
    const moved = !isGAI && (n===2 || n===29);
    for(let i=0;i<20;i++){
      state.logs.push({id:'l'+n+'_'+i,truckId:id,truckName:brand+' '+number,volume:30,
        timestamp:now+n*60000+i*1000,shiftId:'s',
        timeStr:'12:'+String(i).padStart(2,'0'),createdBy:'Иван',createdByEmail:'e@test',
        destination:moved?{mode:'local'}:{mode:'default'},material:moved?'Песок':'',isGAI});
    }
  }
  const logsSnapshot=state.logs.map(l=>({...l}));
  state.archive=[
    {id:'a1',objectId:'o',objectName:'Сетевая ул.',date:'13.12.2026',
     activeLineIds:state.trucks.map(t=>t.id),logs:logsSnapshot,
     ttnStatus:Object.fromEntries(state.trucks.map(t=>[t.id,true]))},
    {id:'a2',objectId:'o',objectName:'Другой объект',date:'12.12.2026',
     activeLineIds:['t1'],logs:[{id:'la2_0',truckId:'t1',
       truckName:'Мерседес-Бенц Актрос а101вс777',volume:30,timeStr:'09:00',
       timestamp:now-3600000,shiftId:'old',createdBy:'Иван',createdByEmail:'e@test',
       destination:{mode:'default'},material:'',isGAI:false}],
     ttnStatus:{t1:true}}
  ];
  window.__p29Base = {
    shift: {...state.shift},
    trucks: state.trucks.map(t=>({...t})),
    logs: state.logs.map(l=>({...l})),
    truckStatus: JSON.parse(JSON.stringify(state.truckStatus))
  };
  window.__p29Digest = JSON.stringify(state.logs.map(l=>[l.id,l.truckId,l.volume,l.timeStr,
    l.destination&&l.destination.mode,l.material,l.isGAI]))
    + '|' + JSON.stringify(state.trucks.map(t=>[t.id,t.brand,t.number,t.isGAI]));
  renderReport();
  return {trucks:state.trucks.length, logs:state.logs.length,
    maxPerTruck:Math.max(...state.trucks.map(t=>state.logs.filter(l=>l.truckId===t.id).length)),
    archiveTrucks:state.archive.map(a=>new Set(a.logs.map(l=>l.truckId)).size),
    archiveLogs:state.archive.map(a=>a.logs.length),
    digest:window.__p29Digest};
})()"""

RESTORE_BASE = r"""() => {
  state.shift = {...window.__p29Base.shift};
  state.trucks = window.__p29Base.trucks.map(t=>({...t}));
  state.logs = window.__p29Base.logs.map(l=>({...l}));
  state.truckStatus = JSON.parse(JSON.stringify(window.__p29Base.truckStatus));
  renderReport();
}"""

# Независимый оракул видимости: реальные рейсы — это только ячейки с
# .paper-trip-num; указатель должен быть виден тогда и только тогда, когда
# хотя бы одна такая ячейка выступает правее видимого края обёртки (>1 CSS px).
ORACLE = r"""(sel) => {
  const wrapper = document.querySelector(sel);
  if (!wrapper) return {missing: true};
  const rectOf = el => { const r = el.getBoundingClientRect();
    return {l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height}; };
  const wr = wrapper.getBoundingClientRect();
  const wcs = getComputedStyle(wrapper);
  const borderL = parseFloat(wcs.borderLeftWidth) || 0;
  const borderR = parseFloat(wcs.borderRightWidth) || 0;
  const visibleLeft = wr.left + borderL;
  const visibleRight = wr.right - borderR;
  const wrapperVisible = wrapper.getClientRects().length > 0
    && wcs.display !== 'none' && wcs.visibility !== 'hidden'
    && wr.width > 0 && wr.height > 0 && wrapper.clientWidth > 0;
  const host = wrapper.parentElement;
  const hostHints = host ? [...host.children].filter(n => n.hasAttribute && n.hasAttribute('data-paper-more')) : [];
  const wrapperHints = [...wrapper.children].filter(n => n.hasAttribute && n.hasAttribute('data-paper-more'));
  const hints = hostHints.concat(wrapperHints);
  const hint = hints[0] || null;
  let hintVisible = false, hintRect = null, hintCss = null, hintHit = null;
  if (hint) {
    const cs = getComputedStyle(hint);
    const r = hint.getBoundingClientRect();
    hintRect = rectOf(hint);
    hintCss = {display: cs.display, visibility: cs.visibility, opacity: cs.opacity,
      pointerEvents: cs.pointerEvents, hidden: hint.hidden};
    hintVisible = !hint.hidden && hint.getClientRects().length > 0
      && cs.display !== 'none' && cs.visibility !== 'hidden'
      && parseFloat(cs.opacity) > 0.5 && r.width > 0 && r.height > 0;
    if (hintVisible) {
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      if (cx >= 0 && cx <= innerWidth && cy >= 0 && cy <= innerHeight) {
        const hit = document.elementFromPoint(cx, cy);
        hintHit = {tag: hit ? hit.tagName + '.' + String(hit.className || '').slice(0, 40) : null,
          isHint: !!(hit && (hit === hint || hint.contains(hit))),
          inWrapper: !!(hit && (hit === wrapper || wrapper.contains(hit))),
          inSheet: !!(hit && hit.closest && hit.closest('.paper-table, .paper-report-container'))};
      }
    }
  }
  const cells = [...wrapper.querySelectorAll('.paper-table tbody .paper-trip-num')]
    .map(n => n.closest('td,th')).filter(Boolean);
  const rects = cells.map(c => {
    const rr = c.getBoundingClientRect();
    const n = c.querySelector('.paper-trip-num');
    return {r: rr, text: (n && n.textContent || '').trim()};
  });
  let maxRight = -Infinity, lastCell = null;
  for (const c of rects) {
    if (c.r.right > maxRight) {
      maxRight = c.r.right;
      lastCell = {text: c.text, rect: {l: c.r.left, t: c.r.top, r: c.r.right, b: c.r.bottom, w: c.r.width, h: c.r.height}};
    }
  }
  const overflow = wrapper.scrollWidth > wrapper.clientWidth + 1;
  const expectedVisible = wrapperVisible && cells.length > 0 && maxRight > visibleRight + 1;
  const allTripsInsideX = cells.length > 0 && rects.every(c =>
    c.r.left >= visibleLeft - 0.5 && c.r.right <= visibleRight + 1);
  const lastTripInsideX = !!(lastCell && lastCell.rect.l >= visibleLeft - 0.5
    && lastCell.rect.r <= visibleRight + 1);
  const hr = host ? host.getBoundingClientRect() : null;
  const hintInGutter = !!(hint && hintRect && hintVisible && hr
    && hintRect.l >= wr.right - 0.5 && hintRect.r <= hr.right + 0.5
    && hintRect.t >= wr.top - 0.5 && hintRect.b <= wr.bottom + 0.5);
  const hintOutsideWrapper = !!(hint && hintRect && hintVisible
    && (hintRect.r <= wr.left + 0.5 || hintRect.l >= wr.right - 0.5
        || hintRect.b <= wr.top + 0.5 || hintRect.t >= wr.bottom - 0.5));
  const hintInWrapperBox = !!(hint && hintRect && hintVisible
    && hintRect.l >= wr.left - 1 && hintRect.r <= wr.right + 1
    && hintRect.t >= wr.top - 1 && hintRect.b <= wr.bottom + 1);
  const hintInViewport = !!(hint && hintRect && hintVisible
    && hintRect.r > 0 && hintRect.l < innerWidth && hintRect.b > 0 && hintRect.t < innerHeight);
  const hintFullyInViewport = !!(hint && hintRect && hintVisible
    && hintRect.l >= -0.5 && hintRect.r <= innerWidth + 0.5
    && hintRect.t >= -0.5 && hintRect.b <= innerHeight + 0.5);
  let hintClipped = false;
  if (hint && hintRect) {
    let p = hint.parentElement;
    while (p && p !== document.documentElement) {
      const cs = getComputedStyle(p);
      if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible') {
        const pr = p.getBoundingClientRect();
        if (hintRect.l < pr.left - 1 || hintRect.r > pr.right + 1
            || hintRect.t < pr.top - 1 || hintRect.b > pr.bottom + 1) { hintClipped = true; break; }
      }
      p = p.parentElement;
    }
  }
  // Пересечение с реальным текстом листа: прямоугольники непустых текстовых
  // фрагментов (Range) в видимой области содержимого, а не весь контейнер.
  const container = wrapper.querySelector('.paper-report-container');
  const overlapFragments = [];
  const totalRects = [];
  let totalOverlap = 0;
  if (container) {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const text = (node.nodeValue || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const inTotal = !!(node.parentElement && node.parentElement.closest
        && node.parentElement.closest('.paper-total-info'));
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const r of range.getClientRects()) {
        if (r.width <= 0.5 || r.height <= 0.5) continue;
        if (inTotal) totalRects.push({l: r.left, t: r.top, r: r.right, b: r.bottom});
        const vl = Math.max(r.left, visibleLeft, 0);
        const vr = Math.min(r.right, visibleRight, innerWidth);
        const vt = Math.max(r.top, wr.top, 0);
        const vb = Math.min(r.bottom, wr.bottom, innerHeight);
        if (vr - vl <= 0.5 || vb - vt <= 0.5) continue;
        if (hintVisible && hintRect) {
          const ox = Math.min(vr, hintRect.r) - Math.max(vl, hintRect.l);
          const oy = Math.min(vb, hintRect.b) - Math.max(vt, hintRect.t);
          if (ox > 0.5 && oy > 0.5) {
            overlapFragments.push({text: text.slice(0, 70), ox: Math.round(ox * 10) / 10,
              oy: Math.round(oy * 10) / 10});
            if (inTotal) totalOverlap++;
          }
        }
      }
    }
  }
  const totalInfo = container ? container.querySelector('.paper-total-info') : null;
  const totalFullyVisible = !!(totalInfo && totalRects.length > 0 && totalOverlap === 0
    && totalRects.every(r => r.l >= visibleLeft - 1 && r.r <= visibleRight + 1
      && r.t >= -0.5 && r.b <= innerHeight + 0.5));
  return {
    wrapperVisible, wrapperRect: rectOf(wrapper),
    wrapperCss: {display: wcs.display, visibility: wcs.visibility,
      borderRightWidth: borderR, overflowX: wcs.overflowX},
    visibleLeft, visibleRight,
    scrollWidth: wrapper.scrollWidth, clientWidth: wrapper.clientWidth,
    scrollLeft: wrapper.scrollLeft, maxScroll: Math.max(0, wrapper.scrollWidth - wrapper.clientWidth),
    overflow, tripCells: cells.length,
    maxTripRight: cells.length ? maxRight : null,
    lastTrip: lastCell, allTripsInsideX, lastTripInsideX,
    expectedVisible, hintVisible, hintRect, hintCss, hintHit,
    hintInGutter, hintOutsideWrapper, hintInWrapperBox, hintInViewport, hintFullyInViewport, hintClipped,
    hostPaddingRight: host ? getComputedStyle(host).paddingRight : null,
    hintOverlapsCount: overlapFragments.length,
    hintOverlaps: overlapFragments.slice(0, 6),
    totalFullyVisible, totalOverlap, totalRectsCount: totalRects.length,
    hintCount: hostHints.length,
    hintInHost: !!(hint && host && hint.parentElement === host),
    hintInsideWrapper: wrapperHints.length > 0,
    hintInsideContainer: !!wrapper.querySelector('.paper-report-container [data-paper-more]'),
    totalHintCount: document.querySelectorAll('[data-paper-more]').length,
    wrapperCount: document.querySelectorAll('.paper-scroll-wrapper').length,
    pageErrors: 0
  };
}"""

SCROLL_TO = r"""({sel, frac}) => {
  const w = document.querySelector(sel);
  if (!w) return null;
  w.scrollLeft = Math.round((w.scrollWidth - w.clientWidth) * frac);
  const r = w.getBoundingClientRect();
  const top = r.top + window.scrollY;
  window.scrollTo(0, Math.max(0, top - 70));
  return {scrollLeft: w.scrollLeft, maxScroll: Math.max(0, w.scrollWidth - w.clientWidth)};
}"""

LAST_TRIP_HIT = r"""(sel) => {
  const w = document.querySelector(sel);
  if (!w) return null;
  const nums = [...w.querySelectorAll('.paper-table tbody .paper-trip-num')];
  const node = nums.find(n => (n.textContent || '').trim() === '20') || nums[nums.length - 1];
  if (!node) return null;
  const cell = node.closest('td,th');
  if (!cell) return null;
  const before = w.scrollLeft;
  cell.scrollIntoView({block: 'center', inline: 'nearest'});
  const r = cell.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  const wr = w.getBoundingClientRect();
  const cs = getComputedStyle(w);
  const visibleLeft = wr.left + (parseFloat(cs.borderLeftWidth) || 0);
  const visibleRight = wr.right - (parseFloat(cs.borderRightWidth) || 0);
  return {text: (node.textContent || '').trim(),
    rect: {l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height},
    wrapperRect: {l: wr.left, t: wr.top, r: wr.right, b: wr.bottom},
    visibleLeft, visibleRight,
    insideX: r.left >= visibleLeft - 0.5 && r.right <= visibleRight + 1,
    hitIsCell: !!(hit && (hit === cell || cell.contains(hit))),
    hitTag: hit ? hit.tagName + '.' + String(hit.className || '').slice(0, 30) : null,
    scrollLeftBefore: before, scrollLeftAfter: w.scrollLeft};
}"""

SCROLL_WIDTH_TOGGLE = r"""(sel) => {
  const w = document.querySelector(sel);
  const host = w ? w.parentElement : null;
  const hint = host ? [...host.children].find(n => n.hasAttribute && n.hasAttribute('data-paper-more'))
    : (w ? [...w.children].find(n => n.hasAttribute && n.hasAttribute('data-paper-more')) : null);
  if (!w || !hint) return {missing: true};
  const cont = w.querySelector('.paper-report-container');
  const cr0 = cont ? cont.getBoundingClientRect() : null;
  const wasHidden = hint.hidden;
  hint.hidden = true;
  const hiddenWidth = w.scrollWidth, hiddenClient = w.clientWidth;
  const crHidden = cont ? cont.getBoundingClientRect() : null;
  hint.hidden = false;
  const visibleWidth = w.scrollWidth, visibleClient = w.clientWidth;
  const crVisible = cont ? cont.getBoundingClientRect() : null;
  hint.hidden = wasHidden;
  const sameRect = (a, b) => !!a && !!b && Math.abs(a.left - b.left) < 0.01
    && Math.abs(a.top - b.top) < 0.01 && Math.abs(a.width - b.width) < 0.01;
  return {hiddenWidth, visibleWidth, hiddenClient, visibleClient,
    equal: hiddenWidth === visibleWidth && hiddenClient === visibleClient,
    noShift: sameRect(cr0, crHidden) && sameRect(cr0, crVisible)};
}"""

VIEWER_INFO = r"""() => {
  const d = document.querySelector('#summary-sheet-dialog, #archive-sheet-dialog');
  if (!d) return null;
  const hints = d.querySelectorAll('[data-paper-more], .paper-more-hint');
  return {dialogId: d.id, dialogOpen: d.open, hintCount: hints.length,
    wrappers: d.querySelectorAll('.paper-scroll-wrapper').length,
    hasHint: !!d.querySelector('[data-paper-more]')};
}"""

ARCHIVE_SCROLL = r"""() => {
  const w = document.querySelector('#modalArchiveBody .paper-scroll-wrapper');
  if (!w) return null;
  const host = w.parentElement;
  const hint = host ? [...host.children].find(n => n.hasAttribute && n.hasAttribute('data-paper-more'))
    : [...w.children].find(n => n.hasAttribute && n.hasAttribute('data-paper-more'));
  const wr = w.getBoundingClientRect();
  const cs = getComputedStyle(w);
  const visibleRight = wr.right - (parseFloat(cs.borderRightWidth) || 0);
  const cells = [...w.querySelectorAll('.paper-table tbody .paper-trip-num')]
    .map(n => n.closest('td,th')).filter(Boolean);
  const maxRight = cells.length ? Math.max(...cells.map(c => c.getBoundingClientRect().right)) : null;
  return {left: w.scrollLeft, max: Math.max(0, w.scrollWidth - w.clientWidth),
    overflow: w.scrollWidth > w.clientWidth + 1,
    title: (document.getElementById('modalArchiveTitle') || {}).textContent || '',
    material: (w.textContent || '').includes('Гранулят Пушкин'),
    total: (w.textContent || '').includes('Общий объ') || (w.textContent || '').includes('Рейсов ГАИ'),
    gai: !!(w.textContent || '').includes('(ГАИ)'),
    hintCount: host ? [...host.children].filter(n => n.hasAttribute && n.hasAttribute('data-paper-more')).length : 0,
    expectedVisible: !!(cells.length && maxRight > visibleRight + 1),
    hintVisible: !!(hint && !hint.hidden && hint.getClientRects().length > 0),
    tripCells: cells.length};
}"""

EXPORT_INFO = r"""() => ({captured: window.__lastSave || null})"""


# Аудит 106, №41: страница с общими правилами материала. Помощник лежит в
# tests/global — этот каталог уже входит в фильтр paths приёмки, поэтому
# одиночная правка помощника запускает те же девять сценариев. При запуске
# скриптом каталог уже первый в sys.path, но importlib по пути его не
# добавляет, поэтому каталог сценария добавляется явно.
sys.path.insert(0, str(Path(__file__).resolve().parent))
import material_rules_page as rules_page  # noqa: E402
import style_module_sources  # noqa: E402


def build_core_body(base_dir=None):
    spec = json.loads((APP / "modules.json").read_text())
    modules = {m["name"]: m for m in spec["modules"]}
    root = Path(base_dir) if base_dir else SOURCE
    return "".join((root / p).read_text(encoding="utf-8") for p in modules["core"]["sources"])


def source_page(base_dir=None):
    """Страница канала с актуальными исходниками пункта на своих местах."""
    root = Path(base_dir) if base_dir else SOURCE
    html = (ROOT / "index-working-test.html").read_text(encoding="utf-8")
    html, rules_mode = rules_page.ensure(html, root, ROOT)
    digests = []

    def replace_script(tag_html, body, label):
        if "</script" in body.lower():
            raise SystemExit("в исходнике %s есть </script — inline-подмена невозможна" % label)
        return "<script>\n" + body + "\n</script>"

    tag = re.search(r'<script[^>]*src="\./working-test/build/[0-9a-f]+/core\.js"[^>]*></script>', html)
    if not tag:
        raise SystemExit("в index-working-test.html не найден тег модуля core")
    core_raw = build_core_body(base_dir).encode("utf-8")
    digests.append({"file": "core (modules.json)", "sha256": hashlib.sha256(core_raw).hexdigest(),
                    "bytes": len(core_raw)})
    html = html.replace(tag.group(0), replace_script(tag.group(0), core_raw.decode("utf-8"), "core"))

    for module in FEATURE_MODULES:
        name = module.rsplit("/", 1)[-1]
        tag = re.search(r'<script[^>]*src="\./working-test/build/[0-9a-f]+/%s"[^>]*></script>' % re.escape(name), html)
        if not tag:
            raise SystemExit("в index-working-test.html не найден тег модуля " + name)
        raw = (root / module).read_bytes()
        digests.append({"file": module, "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)})
        html = html.replace(tag.group(0), replace_script(tag.group(0), raw.decode("utf-8"), module))

    # Аудит 106, №43: style-04 — модуль из базы и файлов владельцев.
    # Стенд берёт весь модуль, иначе правила владельцев не попадут на страницу.
    css_parts = style_module_sources.parts(root)
    raw_css = b"".join(raw for _, raw in css_parts)
    css = raw_css.decode("utf-8")
    for rel, raw in css_parts:
        digests.append({"file": rel, "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)})
    if "</style" in css.lower():
        raise SystemExit("в исходнике style-04.css есть </style — inline-подмена невозможна")
    first = html.find("<style")
    close = html.find("</style>", first)
    if first < 0 or close < 0:
        raise SystemExit("в index-working-test.html нет первого блока стилей")
    inner = html[html.find(">", first) + 1:close]
    if "@import" in inner and ".truck-phone-btn" in inner:
        mode = "содержимое первого блока"
        html = html[:html.find(">", first) + 1] + "\n" + css + "\n" + html[close:]
    else:
        mode = "сразу после первого блока"
        html = (html[:close + len("</style>")] + '\n  <style id="source-style-04">\n'
                + css + "\n  </style>" + html[close + len("</style>"):])
    print("ПРАВИЛА МАТЕРИАЛА: %s, %s"
          % (rules_mode, rules_page.verify(html, "paper-scroll-hint")))
    return html, mode, digests


def make_handler(page_override=None):
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

        def do_GET(self):
            path, _, query = self.path.partition("?")
            if page_override is not None and path == PAGE_PATH and "src=1" in query:
                body = page_override.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            super().do_GET()

    return Handler


def png_size(data):
    if len(data) < 24 or data[:8] != b"\x89PNG\r\n\x1a\n":
        return None
    return struct.unpack(">II", data[16:24])


def check(failures, name, ok, message=""):
    if not ok:
        failures.append(name + (": " + message if message else ""))


def oracle(page, sel):
    return page.evaluate(ORACLE, sel)


def scroll_to(page, sel, frac, wait=180):
    page.evaluate(SCROLL_TO, {"sel": sel, "frac": frac})
    page.wait_for_timeout(wait)


def cdp_touch(cdp, kind, points):
    cdp.send("Input.dispatchTouchEvent", {"type": kind, "touchPoints": points})


def touch_point(x, y, ident=1):
    return {"x": x, "y": y, "id": ident, "radiusX": 4, "radiusY": 4, "force": 1}


def touch_swipe(page, cdp, start_x, start_y, delta_x, delta_y=0, steps=12,
                hold_ms=16, settle_ms=450):
    """Физический свайп через браузерный ввод CDP (не DOM TouchEvent, не мышь)."""
    cdp_touch(cdp, "touchStart", [touch_point(start_x, start_y)])
    for i in range(1, steps + 1):
        cdp_touch(cdp, "touchMove", [touch_point(start_x + delta_x * i / steps,
                                                  start_y + delta_y * i / steps)])
        page.wait_for_timeout(hold_ms)
    cdp_touch(cdp, "touchEnd", [])
    page.wait_for_timeout(settle_ms)


def touch_tap(page, cdp, x, y, settle_ms=350):
    cdp_touch(cdp, "touchStart", [touch_point(x, y)])
    page.wait_for_timeout(40)
    cdp_touch(cdp, "touchEnd", [])
    page.wait_for_timeout(settle_ms)


def touch_point_info(page, x, y):
    return page.evaluate("""({x, y}) => {
      const el = document.elementFromPoint(x, y);
      const hint = el && el.closest ? el.closest('[data-paper-more]') : null;
      const wrap = el && el.closest ? el.closest('.paper-scroll-wrapper') : null;
      const cont = el && el.closest ? el.closest('.paper-report-container') : null;
      return {tag: el ? el.tagName + '.' + String(el.className || '').slice(0, 40) : null,
        isHint: !!hint, inWrapper: !!wrap, inContainer: !!cont,
        touchAction: el ? getComputedStyle(el).touchAction : null};
    }""", {"x": x, "y": y})


def viewer_state(page, dialog_id):
    return page.evaluate("""(id) => {
      const all = [...document.querySelectorAll('dialog.paper-sheet-dialog')];
      const d = document.querySelector('#' + id);
      return {open: !!(d && d.open), id: d ? d.id : null, count: all.length,
        dialogs: all.map(x => ({id: x.id, open: x.open}))};
    }""", dialog_id)


def assert_hint(failures, label, data, expect_visible=None, require_hit=False,
                require_in_viewport=False):
    """Общие проверки указателя против независимого оракула геометрии."""
    if not data or data.get("missing"):
        failures.append(label + ": обёртка не найдена")
        return
    check(failures, label + "/один-указатель", data["hintCount"] == 1,
          "hintCount=%r" % (data["hintCount"],))
    check(failures, label + "/указатель-в-хосте", data.get("hintInHost") is True,
          repr(data.get("hintInHost")))
    check(failures, label + "/не-в-обёртке", data.get("hintInsideWrapper") is False,
          repr(data.get("hintInsideWrapper")))
    check(failures, label + "/не-в-листе", data.get("hintInsideContainer") is False,
          repr(data.get("hintInsideContainer")))
    check(failures, label + "/видимость-по-геометрии",
          data["hintVisible"] == data["expectedVisible"],
          "hintVisible=%r expected=%r tripCells=%r maxTripRight=%r wrapper=%r scroll=%r/%r" % (
              data["hintVisible"], data["expectedVisible"], data.get("tripCells"),
              data.get("maxTripRight"), data.get("wrapperRect"),
              data.get("scrollLeft"), data.get("maxScroll")))
    if expect_visible is not None:
        check(failures, label + "/ожидание-видимости",
              data["hintVisible"] == bool(expect_visible),
              "hintVisible=%r ожидалось=%r" % (data["hintVisible"], expect_visible))
    if data["hintVisible"]:
        css = data.get("hintCss") or {}
        check(failures, label + "/доступен-для-касания",
              css.get("pointerEvents") == "auto", repr(css))
        check(failures, label + "/в-жёлобе-вне-обёртки",
              data.get("hintInGutter") is True and data.get("hintOutsideWrapper") is True,
              "hintRect=%r wrapperRect=%r hostPadding=%r" % (
                  data.get("hintRect"), data.get("wrapperRect"), data.get("hostPaddingRight")))
        check(failures, label + "/не-перекрывает-текст",
              data.get("hintOverlapsCount") == 0,
              "пересечений=%r %r" % (data.get("hintOverlapsCount"), data.get("hintOverlaps")))
        if require_in_viewport:
            check(failures, label + "/в-окне", data.get("hintFullyInViewport") is True,
                  "hintRect=%r" % (data.get("hintRect"),))
        check(failures, label + "/не-замаскирован", data.get("hintClipped") is False,
              "hintRect=%r" % (data.get("hintRect"),))
        if require_hit:
            hit = data.get("hintHit")
            check(failures, label + "/hit-тест-указатель-не-замаскирован",
                  hit is not None and hit.get("isHint") is True,
                  repr(hit))
    else:
        check(failures, label + "/скрыт-реально",
              data["hintVisible"] is False, repr(data.get("hintCss")))


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--source", action="store_true", help="подставить исходники пункта (по умолчанию)")
    parser.add_argument("--built", action="store_true", help="собранная страница как есть")
    parser.add_argument("--from", dest="from_dir", default=None,
                        help="каталог копии дерева для RED (как --source, но из копии)")
    parser.add_argument("--headed", action="store_true", help="видимое окно (только DISPLAY=:99; не использовать)")
    parser.add_argument("--headless", action="store_true", help="без окна (режим по умолчанию)")
    parser.add_argument("--chromium", default=None, help="путь к исполняемому файлу Chromium")
    parser.add_argument("--shots", default=None, help="каталог для снимков запуска")
    args = parser.parse_args()

    if args.built and (args.source or args.from_dir):
        raise SystemExit("--built несовместим с --source/--from")
    use_source = not args.built
    # По решению владельца 14.12 22:26 окна не открываются: режим по умолчанию
    # headless. Видимое окно возможно только явным --headed и только на :99.
    headless = True
    if args.headed:
        headless = False
    if not headless and os.environ.get("DISPLAY") != ":99":
        raise SystemExit("видимое окно разрешено только на DISPLAY=:99")

    page_override, style_mode, digests = (None, None, [])
    if use_source:
        base = Path(args.from_dir) if args.from_dir else SOURCE
        page_override, style_mode, digests = source_page(args.from_dir)
        print("РЕЖИМ: исходники %s (core, %s, модуль style-04: %s)" % (
            base, ", ".join(FEATURE_MODULES),
            " + ".join(style_module_sources.files(SOURCE))))
        print("СТИЛИ: %s" % style_mode)
        for d in digests:
            print("  ИСТОЧНИК: %-34s sha256=%s  %d байт" % (d["file"], d["sha256"], d["bytes"]))
    else:
        print("РЕЖИМ: собранная страница как есть (без подмен)")

    shots = Path(args.shots) if args.shots else None
    if shots:
        shots.mkdir(parents=True, exist_ok=False)
    export_dir = shots if shots else Path(tempfile.mkdtemp(prefix="p29-export-", dir="/tmp/opencode"))

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(page_override))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = "http://127.0.0.1:%d" % server.server_port
    page_url = base_url + PAGE_PATH + ("?src=1" if use_source else "")

    print("ЗАПУСК: headless=%s sandbox=True DISPLAY=%r" % (headless, os.environ.get("DISPLAY")))
    failures = []
    page_errors = []
    console_errors = []
    external_requests = []
    failed_local = []
    downloads_log = []
    measured = {"mode": "built" if args.built else ("from:" + str(args.from_dir) if args.from_dir else "source"),
                "sources": digests, "style_mode": style_mode, "sandbox": True,
                "launch": {"headless": headless, "display": os.environ.get("DISPLAY")},
                "loopback": base_url, "limits": {"max_trucks": 30, "max_trips_per_truck": 20}}

    def route_request(route_obj):
        url = route_obj.request.url
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme in ("data", "blob"):
            route_obj.continue_()
            return
        if parsed.scheme == "http" and parsed.hostname == "127.0.0.1" and parsed.port == server.server_port:
            route_obj.continue_()
            return
        external_requests.append(url)
        route_obj.abort()

    SUMMARY = "#paperReportWrapper .paper-scroll-wrapper"
    GAI = "#gaiReportWrapper .paper-scroll-wrapper"
    ARCHIVE = "#modalArchiveBody .paper-scroll-wrapper"

    try:
        with sync_playwright() as play:
            # Песочница включена явно и всегда; окно не открывается.
            browser = play.chromium.launch(executable_path=args.chromium, headless=headless,
                                           chromium_sandbox=True)
            try:
                context = browser.new_context(viewport={"width": 393, "height": 852},
                                              device_scale_factor=1, is_mobile=True,
                                              has_touch=True, service_workers="block",
                                              accept_downloads=True)
                # Фильтр точного loopback до навигации; счётчики сквозные.
                context.route("**/*", route_request)
                page = context.new_page()
                page.on("pageerror", lambda e: page_errors.append(str(e)))
                page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)

                def on_failed(req):
                    if not any(req.url == u for u in external_requests):
                        failed_local.append(req.url)
                page.on("requestfailed", on_failed)
                page.goto(page_url, wait_until="domcontentloaded")
                page.wait_for_function(
                    "() => typeof window.renderReport === 'function'"
                    " && typeof window.openArchiveModal === 'function'"
                    " && window.__paperSheetViewerInstalled === true", timeout=15000)
                page.wait_for_timeout(500)
                measured["modules"] = page.evaluate(
                    "() => ({paperViewerInstalled: window.__paperSheetViewerInstalled === true,"
                    " viewerStyle: !!document.getElementById('shared-paper-viewer-style'),"
                    " hasHintStyle: [...document.styleSheets].some(s => {try { return [...s.cssRules].some(r => (r.selectorText||'').includes('paper-more-hint')); } catch(_) { return false; }})})")

                fixture = page.evaluate(FIXTURE)
                print("ФИКСТУРА:", json.dumps(fixture, ensure_ascii=False))
                check(failures, "фикстура/машин", fixture["trucks"] <= 30, repr(fixture["trucks"]))
                check(failures, "фикстура/рейсов-на-машину", fixture["maxPerTruck"] <= 20,
                      repr(fixture["maxPerTruck"]))
                check(failures, "фикстура/всего-рейсов", fixture["logs"] <= 30 * 20, repr(fixture["logs"]))
                check(failures, "фикстура/архив-машин", all(n <= 30 for n in fixture["archiveTrucks"]),
                      repr(fixture["archiveTrucks"]))
                check(failures, "фикстура/архив-рейсов", all(n <= 30 * 20 for n in fixture["archiveLogs"]),
                      repr(fixture["archiveLogs"]))
                page.wait_for_timeout(400)

                def snap(name):
                    if shots:
                        page.screenshot(path=str(shots / name), full_page=False)

                # --- 1. Сводка 393×852: начало, середина, правый край, возврат ---
                scroll_to(page, SUMMARY, 0)
                d0 = oracle(page, SUMMARY)
                measured["summary_393_left"] = {k: d0.get(k) for k in
                    ("scrollWidth", "clientWidth", "maxScroll", "overflow", "tripCells",
                     "maxTripRight", "expectedVisible", "hintVisible", "hintCount",
                     "totalHintCount", "wrapperCount", "hintRect", "wrapperRect",
                     "hostPaddingRight", "hintOverlapsCount", "totalFullyVisible")}
                check(failures, "сводка/393/переполнение", d0["overflow"] is True,
                      "scrollWidth=%r clientWidth=%r" % (d0["scrollWidth"], d0["clientWidth"]))
                check(failures, "сводка/393/в-начале-есть-рейсы-за-краем",
                      d0["expectedVisible"] is True, repr(d0["expectedVisible"]))
                assert_hint(failures, "сводка/393/начало", d0, expect_visible=True, require_hit=True, require_in_viewport=True)
                snap("summary-left-393.png")

                # Указатель не увеличивает scrollWidth обёртки.
                sw = page.evaluate(SCROLL_WIDTH_TOGGLE, SUMMARY)
                check(failures, "сводка/393/scrollWidth-без-роста",
                      sw.get("equal") is True, repr(sw))
                check(failures, "сводка/393/показ-указателя-без-сдвига",
                      sw.get("noShift") is True, repr(sw))

                # Настоящее колесо над указателем прокручивает лист (жест не перехвачен).
                if d0.get("hintRect"):
                    hx = d0["hintRect"]["l"] + d0["hintRect"]["w"] / 2
                    hy = d0["hintRect"]["t"] + d0["hintRect"]["h"] / 2
                    before_wheel = page.evaluate("() => document.querySelector('%s').scrollLeft" % SUMMARY)
                    page.mouse.move(hx, hy)
                    page.mouse.wheel(60, 0)
                    page.wait_for_timeout(200)
                    after_wheel = page.evaluate("() => document.querySelector('%s').scrollLeft" % SUMMARY)
                    check(failures, "сводка/393/колесо-над-указателем-прокручивает",
                          after_wheel > before_wheel,
                          "было=%r стало=%r" % (before_wheel, after_wheel))
                    scroll_to(page, SUMMARY, 0)

                scroll_to(page, SUMMARY, 0.5)
                dm = oracle(page, SUMMARY)
                measured["summary_393_mid"] = {k: dm.get(k) for k in
                    ("scrollLeft", "maxScroll", "expectedVisible", "hintVisible")}
                check(failures, "сводка/393/в-середине-виден",
                      dm["expectedVisible"] is True, repr(dm.get("scrollLeft")))
                assert_hint(failures, "сводка/393/середина", dm, expect_visible=True, require_hit=True)
                snap("summary-mid-393.png")

                scroll_to(page, SUMMARY, 1)
                dr = oracle(page, SUMMARY)
                measured["summary_393_right"] = {k: dr.get(k) for k in
                    ("scrollLeft", "maxScroll", "overflow", "expectedVisible", "hintVisible",
                     "lastTripInsideX", "lastTrip")}
                check(failures, "сводка/393/на-правом-краю-скрыт",
                      dr["scrollLeft"] >= dr["maxScroll"] - 1 and dr["expectedVisible"] is False
                      and dr["hintVisible"] is False, repr(dr.get("scrollLeft")))
                assert_hint(failures, "сводка/393/правый-край", dr, expect_visible=False)
                check(failures, "сводка/393/последний-рейс-внутри-на-краю",
                      dr["lastTripInsideX"] is True, repr(dr.get("lastTrip")))
                hit20 = page.evaluate(LAST_TRIP_HIT, SUMMARY)
                check(failures, "сводка/393/последняя-ячейка-доступна",
                      hit20 and hit20["text"] == "20" and hit20["insideX"] and hit20["hitIsCell"],
                      repr(hit20))
                snap("summary-right-393.png")

                scroll_to(page, SUMMARY, 0)
                dback = oracle(page, SUMMARY)
                assert_hint(failures, "сводка/393/возврат-влево", dback, expect_visible=True)
                snap("summary-left-return-393.png")

                # Не мерить все ячейки заново на каждом скролле: при прокрутке
                # JS не вызывает getBoundingClientRect сотни раз.
                page.evaluate("""() => {
                  window.__origRect = Element.prototype.getBoundingClientRect;
                  window.__rectCalls = 0;
                  Element.prototype.getBoundingClientRect = function() {
                    window.__rectCalls++; return window.__origRect.apply(this, arguments);
                  };
                }""")
                page.evaluate("() => { document.querySelector('%s').scrollLeft = 120; }" % SUMMARY)
                page.wait_for_timeout(150)
                page.evaluate("() => { document.querySelector('%s').scrollLeft = 240; }" % SUMMARY)
                page.wait_for_timeout(150)
                rect_calls = page.evaluate("""() => {
                  const c = window.__rectCalls;
                  Element.prototype.getBoundingClientRect = window.__origRect;
                  return c;
                }""")
                measured["scroll_rect_calls"] = {"calls": rect_calls, "tripCells": d0["tripCells"]}
                check(failures, "сводка/393/скролл-не-перемеряет-все-ячейки",
                      d0["tripCells"] > 500 and rect_calls < 30,
                      "calls=%r tripCells=%r" % (rect_calls, d0["tripCells"]))
                scroll_to(page, SUMMARY, 0)

                # --- 2. Смена вкладки и три повторные отрисовки ---
                page.evaluate("() => switchTab('line', document.getElementById('nav-line'))")
                page.wait_for_timeout(250)
                page.evaluate("() => switchTab('report', document.getElementById('nav-report'))")
                page.wait_for_timeout(350)
                dt = oracle(page, SUMMARY)
                check(failures, "сводка/смена-вкладки",
                      dt["hintVisible"] == dt["expectedVisible"] and dt["hintCount"] == 1,
                      "visible=%r expected=%r count=%r" % (dt.get("hintVisible"), dt.get("expectedVisible"), dt.get("hintCount")))
                scroll_to(page, SUMMARY, 1)
                dt_r = oracle(page, SUMMARY)
                assert_hint(failures, "сводка/после-смены-вкладки-край", dt_r, expect_visible=False)
                scroll_to(page, SUMMARY, 0)
                dt_l = oracle(page, SUMMARY)
                assert_hint(failures, "сводка/после-смены-вкладки-начало", dt_l, expect_visible=True)

                for i in range(3):
                    page.evaluate("() => renderReport()")
                    page.wait_for_timeout(160)
                    dr3 = oracle(page, SUMMARY)
                    assert_hint(failures, "сводка/перерисовка-%d" % (i + 1), dr3, expect_visible=True)
                    check(failures, "сводка/перерисовка-%d/один-в-документе" % (i + 1),
                          dr3["totalHintCount"] == dr3["wrapperCount"],
                          "hints=%r wrappers=%r" % (dr3["totalHintCount"], dr3["wrapperCount"]))
                snap("summary-three-renders.png")

                # --- 3. Изменение ширины окна ---
                scroll_to(page, SUMMARY, 1)
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(150)
                scroll_to(page, SUMMARY, 1)
                dw0 = oracle(page, SUMMARY)
                assert_hint(failures, "ширина/393-край", dw0, expect_visible=False)
                page.set_viewport_size({"width": 320, "height": 852})
                page.wait_for_timeout(300)
                dw1 = oracle(page, SUMMARY)
                measured["resize_393_to_320"] = {k: dw1.get(k) for k in
                    ("scrollWidth", "clientWidth", "scrollLeft", "maxScroll", "expectedVisible", "hintVisible")}
                assert_hint(failures, "ширина/393→320", dw1)
                page.set_viewport_size({"width": 430, "height": 852})
                page.wait_for_timeout(300)
                dw2 = oracle(page, SUMMARY)
                assert_hint(failures, "ширина/320→430", dw2)
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(250)
                scroll_to(page, SUMMARY, 0)

                # --- 4. Ширины 320/360/393/430 ---
                for width in (320, 360, 393, 430):
                    page.set_viewport_size({"width": width, "height": 852})
                    page.wait_for_timeout(250)
                    scroll_to(page, SUMMARY, 0)
                    dl = oracle(page, SUMMARY)
                    assert_hint(failures, "ширина/%d/начало" % width, dl, expect_visible=True, require_hit=True, require_in_viewport=True)
                    check(failures, "ширина/%d/переполнение" % width, dl["overflow"] is True,
                          repr(dl.get("scrollWidth")))
                    check(failures, "ширина/%d/итог-читается" % width,
                          dl["totalFullyVisible"] is True and dl["hintOverlapsCount"] == 0,
                          "total=%r overlap=%r rects=%r" % (dl.get("totalFullyVisible"),
                          dl.get("hintOverlaps"), dl.get("totalRectsCount")))
                    if width in (320, 430):
                        snap("summary-left-%d.png" % width)
                    scroll_to(page, SUMMARY, 1)
                    drr = oracle(page, SUMMARY)
                    assert_hint(failures, "ширина/%d/правый-край" % width, drr, expect_visible=False)
                    check(failures, "ширина/%d/последняя-ячейка-внутри" % width,
                          drr["lastTripInsideX"] is True, repr(drr.get("lastTrip")))
                    scroll_to(page, SUMMARY, 0)
                    dl2 = oracle(page, SUMMARY)
                    assert_hint(failures, "ширина/%d/возврат" % width, dl2, expect_visible=True)

                # --- 4b. Длинное название объекта: обычная и ГАИ, 320 и 393 ---
                page.evaluate("""() => {
                  state.shift = {...state.shift,
                    objectName:'Строительство развязки «Северный обход», участок 3'};
                  renderReport();
                }""")
                page.wait_for_timeout(300)
                measured["long_object"] = {}
                for width in (320, 393):
                    page.set_viewport_size({"width": width, "height": 852})
                    page.wait_for_timeout(250)
                    scroll_to(page, SUMMARY, 0)
                    dlng = oracle(page, SUMMARY)
                    measured["long_object"]["summary_%d" % width] = {k: dlng.get(k) for k in
                        ("scrollWidth", "clientWidth", "visibleRight", "hintRect",
                         "hintOverlapsCount", "totalFullyVisible", "hintInGutter")}
                    assert_hint(failures, "длинный-объект/сводка/%d/начало" % width, dlng,
                                expect_visible=True, require_hit=True, require_in_viewport=True)
                    check(failures, "длинный-объект/сводка/%d/итог-читается" % width,
                          dlng["totalFullyVisible"] is True and dlng["hintOverlapsCount"] == 0,
                          "total=%r overlap=%r" % (dlng.get("totalFullyVisible"), dlng.get("hintOverlaps")))
                    if width == 320:
                        snap("summary-long-object-320.png")
                    scroll_to(page, SUMMARY, 0.5)
                    assert_hint(failures, "длинный-объект/сводка/%d/середина" % width,
                                oracle(page, SUMMARY), expect_visible=True)
                    scroll_to(page, SUMMARY, 1)
                    assert_hint(failures, "длинный-объект/сводка/%d/край" % width,
                                oracle(page, SUMMARY), expect_visible=False)
                    scroll_to(page, SUMMARY, 0)
                page.evaluate("() => toggleReportType()")
                page.wait_for_timeout(400)
                for width in (320, 393):
                    page.set_viewport_size({"width": width, "height": 852})
                    page.wait_for_timeout(250)
                    scroll_to(page, GAI, 0)
                    dgl = oracle(page, GAI)
                    measured["long_object"]["gai_%d" % width] = {k: dgl.get(k) for k in
                        ("scrollWidth", "clientWidth", "visibleRight", "hintRect",
                         "hintOverlapsCount", "totalFullyVisible", "hintInGutter")}
                    assert_hint(failures, "длинный-объект/гаи/%d/начало" % width, dgl,
                                expect_visible=dgl["expectedVisible"], require_hit=True, require_in_viewport=True)
                    check(failures, "длинный-объект/гаи/%d/итог-читается" % width,
                          dgl["totalFullyVisible"] is True and dgl["hintOverlapsCount"] == 0,
                          "total=%r overlap=%r" % (dgl.get("totalFullyVisible"), dgl.get("hintOverlaps")))
                    if dgl["overflow"]:
                        scroll_to(page, GAI, 0.5)
                        assert_hint(failures, "длинный-объект/гаи/%d/середина" % width,
                                    oracle(page, GAI), expect_visible=True)
                        scroll_to(page, GAI, 1)
                        assert_hint(failures, "длинный-объект/гаи/%d/край" % width,
                                    oracle(page, GAI), expect_visible=False)
                        scroll_to(page, GAI, 0)
                    if width == 320:
                        snap("gai-long-object-320.png")
                page.evaluate("() => toggleReportType()")
                page.wait_for_timeout(400)
                page.evaluate(RESTORE_BASE)
                page.wait_for_timeout(300)
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(200)
                scroll_to(page, SUMMARY, 0)

                # --- 5. Планшет 1024×768: 30×20 всё ещё прокручивается ---
                page.set_viewport_size({"width": 1024, "height": 768})
                page.wait_for_timeout(300)
                scroll_to(page, SUMMARY, 0)
                tabl = oracle(page, SUMMARY)
                measured["tablet_30x20"] = {k: tabl.get(k) for k in
                    ("scrollWidth", "clientWidth", "overflow", "expectedVisible", "hintVisible")}
                check(failures, "планшет/30×20/переполнение", tabl["overflow"] is True,
                      "scrollWidth=%r clientWidth=%r" % (tabl["scrollWidth"], tabl["clientWidth"]))
                assert_hint(failures, "планшет/30×20/начало", tabl, expect_visible=True, require_hit=True, require_in_viewport=True)
                snap("summary-tablet-left.png")
                scroll_to(page, SUMMARY, 1)
                tabl_r = oracle(page, SUMMARY)
                assert_hint(failures, "планшет/30×20/край", tabl_r, expect_visible=False)
                scroll_to(page, SUMMARY, 0)

                # --- 6. Случай 1×1: все рейсы видны, прокручивается пустой хвост ---
                page.evaluate("""() => {
                  state.trucks=[{id:'t1',brand:'Мерседес-Бенц Актрос',number:'а101вс777',defaultVol:30,isGAI:false}];
                  state.logs=[{id:'solo',truckId:'t1',truckName:'Мерседес-Бенц Актрос а101вс777',volume:30,
                    timestamp:Date.UTC(2026,11,13,6,0,0),shiftId:'s',timeStr:'12:00',createdBy:'Иван',
                    createdByEmail:'e@test',destination:{mode:'default'},material:'',isGAI:false}];
                  state.truckStatus={t1:{onLine:true,shiftId:'s',ttnStatus:true,ttnLogId:'solo'}};
                  renderReport();
                }""")
                page.wait_for_timeout(300)
                measured["solo_1x1"] = {}
                for width, height in ((320, 852), (360, 852), (393, 852), (430, 852), (1024, 768)):
                    page.set_viewport_size({"width": width, "height": height})
                    page.wait_for_timeout(250)
                    scroll_to(page, SUMMARY, 0)
                    ds = oracle(page, SUMMARY)
                    measured["solo_1x1"]["%d" % width] = {k: ds.get(k) for k in
                        ("scrollWidth", "clientWidth", "overflow", "scrollLeft", "maxScroll",
                         "tripCells", "allTripsInsideX", "expectedVisible", "hintVisible")}
                    if width < 1024:
                        check(failures, "1×1/%d/пустой-хвост-прокручивается" % width,
                              ds["overflow"] is True and ds["maxScroll"] > 0, repr(ds.get("maxScroll")))
                    else:
                        check(failures, "1×1/1024/без-переполнения",
                              ds["overflow"] is False and ds["maxScroll"] == 0,
                              "scrollWidth=%r clientWidth=%r" % (ds["scrollWidth"], ds["clientWidth"]))
                    check(failures, "1×1/%d/все-рейсы-видны" % width,
                          ds["tripCells"] == 1 and ds["allTripsInsideX"] is True,
                          "cells=%r last=%r" % (ds.get("tripCells"), ds.get("lastTrip")))
                    assert_hint(failures, "1×1/%d/начало" % width, ds, expect_visible=False)
                    if width == 393:
                        snap("summary-1x1-empty-tail.png")
                    if ds["overflow"]:
                        scroll_to(page, SUMMARY, 1)
                        ds_r = oracle(page, SUMMARY)
                        assert_hint(failures, "1×1/%d/пустой-хвост-край" % width, ds_r, expect_visible=False)
                        scroll_to(page, SUMMARY, 0)

                # Восстановить базовую фикстуру.
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(200)
                page.evaluate(RESTORE_BASE)
                page.wait_for_timeout(300)
                scroll_to(page, SUMMARY, 0)

                # --- 7. Только маркеры (точка прибытия, «Д», ожидающая ТТН), без рейсов ---
                page.evaluate("""() => {
                  state.trucks=[
                    {id:'m1',brand:'Мерседес 1',number:'а101вс777',defaultVol:30,isGAI:false},
                    {id:'m2',brand:'Мерседес 2',number:'а102вс777',defaultVol:30,isGAI:false},
                    {id:'m3',brand:'Мерседес 3',number:'а103вс777',defaultVol:30,isGAI:false}
                  ];
                  state.logs=[];
                  state.truckStatus={
                    m1:{onLine:true,shiftId:'s',arriveStatus:'14:30',arriveBy:'Иван',ttnStatus:'pending'},
                    m2:{onLine:true,shiftId:'s',noReturn:true},
                    m3:{onLine:true,shiftId:'s',ttnStatus:'pending'}
                  };
                  renderReport();
                }""")
                page.wait_for_timeout(300)
                dmk = oracle(page, SUMMARY)
                measured["markers_only"] = {k: dmk.get(k) for k in
                    ("scrollWidth", "clientWidth", "overflow", "tripCells", "expectedVisible", "hintVisible")}
                check(failures, "маркеры/без-рейсов", dmk["tripCells"] == 0, repr(dmk.get("tripCells")))
                check(failures, "маркеры/таблица-всё-равно-широкая", dmk["overflow"] is True,
                      "scrollWidth=%r clientWidth=%r" % (dmk["scrollWidth"], dmk["clientWidth"]))
                assert_hint(failures, "маркеры/скрыт", dmk, expect_visible=False)
                snap("summary-markers-only.png")
                page.evaluate(RESTORE_BASE)
                page.wait_for_timeout(300)

                # --- 8. Крайний рейс только в нижней строке направления (с пропуском) ---
                page.evaluate("""() => {
                  const now=Date.UTC(2026,11,13,6,0,0);
                  state.trucks=[{id:'td',brand:'Мерседес-Бенц Актрос',number:'а101вс777',defaultVol:30,isGAI:false}];
                  state.truckStatus={td:{onLine:true,shiftId:'s',ttnStatus:true}};
                  state.logs=[];
                  for(let i=0;i<20;i++){
                    const departed=(i===4 || i===19);
                    state.logs.push({id:'ld_'+i,truckId:'td',truckName:'Мерседес-Бенц Актрос а101вс777',
                      volume:30,timestamp:now+i*60000,shiftId:'s',timeStr:'12:'+String(i).padStart(2,'0'),
                      createdBy:'Иван',createdByEmail:'e@test',
                      destination:departed?{mode:'local'}:{mode:'default'},material:departed?'Песок':'',isGAI:false});
                  }
                  renderReport();
                }""")
                page.wait_for_timeout(400)
                ddir = oracle(page, SUMMARY)
                measured["direction_extreme"] = {k: ddir.get(k) for k in
                    ("scrollWidth", "clientWidth", "overflow", "tripCells", "expectedVisible", "hintVisible")}
                check(failures, "направление/20-рейсов-и-крайний-внизу",
                      ddir["tripCells"] == 20 and ddir["overflow"] is True,
                      "cells=%r overflow=%r" % (ddir.get("tripCells"), ddir.get("overflow")))
                assert_hint(failures, "направление/начало", ddir, expect_visible=True)
                # Геометрия: колонка 19 (верхняя строка) уже видна, колонка 20
                # (только нижняя строка направления) ещё за краем — указатель виден.
                edge = page.evaluate("""() => {
                  const w=document.querySelector('%s');
                  const nums=[...w.querySelectorAll('.paper-table tbody .paper-trip-num')];
                  const cell19=nums.find(n=>(n.textContent||'').trim()==='19')?.closest('td');
                  const cell20=nums.find(n=>(n.textContent||'').trim()==='20')?.closest('td');
                  const dirRow=nums.find(n=>(n.textContent||'').trim()==='20')?.closest('tr');
                  if(!cell19||!cell20) return {missing:true};
                  const wr=w.getBoundingClientRect();
                  const c19=cell19.getBoundingClientRect(), c20=cell20.getBoundingClientRect();
                  const c20Content=c20.right-wr.left+w.scrollLeft;
                  const c19Content=c19.right-wr.left+w.scrollLeft;
                  const maxScroll=Math.max(0, w.scrollWidth - w.clientWidth);
                  const target=Math.max(0, Math.min(maxScroll - 5, Math.round(c20Content - w.clientWidth) - 5));
                  w.scrollLeft=target;
                  const wr2=w.getBoundingClientRect();
                  const r19=cell19.getBoundingClientRect(), r20=cell20.getBoundingClientRect();
                  return {target, scrollLeft:w.scrollLeft, colWidth:c20Content-c19Content,
                    c19Visible: r19.right <= wr2.right + 1, c20Beyond: r20.right > wr2.right + 1,
                    dirRow: !!dirRow && dirRow.classList.contains('paper-dir-row'),
                    dirRowTexts: dirRow ? [...dirRow.querySelectorAll('.paper-trip-num')].map(n=>n.textContent.trim()) : [],
                    topRowHas20: [...w.querySelectorAll('.paper-table tbody tr:not(.paper-dir-row) .paper-trip-num')].some(n=>n.textContent.trim()==='20')};
                }""" % SUMMARY)
                page.wait_for_timeout(200)
                ddir2 = oracle(page, SUMMARY)
                measured["direction_extreme"]["edge"] = edge
                check(failures, "направление/крайний-рейс-только-внизу",
                      edge.get("dirRow") is True and edge.get("topRowHas20") is False
                      and "20" in edge.get("dirRowTexts", []), repr(edge))
                check(failures, "направление/19-видна-20-за-краем",
                      edge.get("c19Visible") is True and edge.get("c20Beyond") is True, repr(edge))
                assert_hint(failures, "направление/крайний-в-нижней-строке-за-краем",
                            ddir2, expect_visible=True)
                snap("summary-direction-extreme.png")
                scroll_to(page, SUMMARY, 1)
                ddir_r = oracle(page, SUMMARY)
                assert_hint(failures, "направление/правый-край", ddir_r, expect_visible=False)
                scroll_to(page, SUMMARY, 0)
                assert_hint(failures, "направление/возврат", oracle(page, SUMMARY), expect_visible=True)

                # --- 9. Заполненная сводка → «Нет смены» (шапка остаётся широкой) ---
                page.evaluate(RESTORE_BASE)
                page.wait_for_timeout(300)
                scroll_to(page, SUMMARY, 0)
                d_pre = oracle(page, SUMMARY)
                assert_hint(failures, "нет-смены/до", d_pre, expect_visible=True)
                page.evaluate("() => { state.shift = null; renderReport(); }")
                page.wait_for_timeout(300)
                d_none = oracle(page, SUMMARY)
                empty_info = page.evaluate("""() => ({
                  body: (document.getElementById('matrixTableBody')?.textContent||'').trim(),
                  headCols: document.querySelectorAll('#matrixTableHeadRow th').length,
                  gaiBody: (document.getElementById('gaiTableBody')?.textContent||'').trim()
                })""")
                measured["no_shift"] = {k: d_none.get(k) for k in
                    ("scrollWidth", "clientWidth", "overflow", "tripCells", "expectedVisible", "hintVisible")}
                measured["no_shift"]["dom"] = empty_info
                check(failures, "нет-смены/тело-нет-смены", "Нет смены" in empty_info["body"],
                      repr(empty_info["body"]))
                check(failures, "нет-смены/широкая-шапка-осталась", empty_info["headCols"] >= 10,
                      repr(empty_info["headCols"]))
                check(failures, "нет-смены/шапка-всё-ещё-шире-экрана", d_none["overflow"] is True,
                      "scrollWidth=%r clientWidth=%r" % (d_none["scrollWidth"], d_none["clientWidth"]))
                check(failures, "нет-смены/рейсов-в-теле-нет", d_none["tripCells"] == 0,
                      repr(d_none.get("tripCells")))
                assert_hint(failures, "нет-смены/указатель-исчез", d_none, expect_visible=False)
                snap("summary-no-shift.png")
                page.evaluate(RESTORE_BASE)
                page.wait_for_timeout(300)
                scroll_to(page, SUMMARY, 0)
                assert_hint(failures, "нет-смены/возврат-смены", oracle(page, SUMMARY), expect_visible=True)

                # --- 10. Архив: жизнь, восстановление позиции, материал, ГАИ, дата ---
                page.evaluate("() => openArchiveModal('a1')")
                page.wait_for_timeout(500)
                scroll_to(page, ARCHIVE, 0)
                da0 = oracle(page, ARCHIVE)
                measured["archive_a1_left"] = {k: da0.get(k) for k in
                    ("scrollWidth", "clientWidth", "overflow", "tripCells", "expectedVisible",
                     "hintVisible", "hintCount", "totalHintCount", "wrapperCount",
                     "hintRect", "wrapperRect", "hostPaddingRight", "hintOverlapsCount",
                     "totalFullyVisible")}
                check(failures, "архив/a1/переполнение", da0["overflow"] is True,
                      "scrollWidth=%r clientWidth=%r" % (da0["scrollWidth"], da0["clientWidth"]))
                assert_hint(failures, "архив/a1/начало", da0, expect_visible=True, require_hit=True, require_in_viewport=True)
                check(failures, "архив/a1/итог-читается",
                      da0["totalFullyVisible"] is True and da0["hintOverlapsCount"] == 0,
                      "total=%r overlap=%r rects=%r" % (da0.get("totalFullyVisible"),
                      da0.get("hintOverlaps"), da0.get("totalRectsCount")))
                snap("archive-left-393.png")
                # Касание по координатам указателя в архиве тоже открывает
                # просмотрщик; указателя в просмотрщике нет.
                arch_hint = da0.get("hintRect")
                if arch_hint:
                    ax = arch_hint["l"] + arch_hint["w"] / 2
                    ay = arch_hint["t"] + arch_hint["h"] / 2
                    page.touchscreen.tap(ax, ay)
                    page.wait_for_function("() => !!document.querySelector('#archive-sheet-dialog')", timeout=5000)
                    page.wait_for_timeout(300)
                    tap_arch = page.evaluate(VIEWER_INFO)
                    measured["tap_viewer_archive"] = tap_arch
                    check(failures, "просмотрщик/касание-по-указателю-архива",
                          tap_arch is not None and tap_arch.get("dialogId") == "archive-sheet-dialog"
                          and tap_arch["dialogOpen"] is True and tap_arch["hintCount"] == 0
                          and tap_arch["wrappers"] == 0, repr(tap_arch))
                    page.keyboard.press("Escape")
                    page.wait_for_function("() => !document.querySelector('#archive-sheet-dialog')", timeout=5000)
                    page.wait_for_timeout(250)
                    scroll_to(page, ARCHIVE, 0)
                # Просмотр архива открывается щелчком по .paper-report-container
                # (не по всей обёртке), указателя в просмотрщике нет.
                page.locator("#modalArchiveBody .paper-report-container").click(position={"x": 80, "y": 60})
                page.wait_for_function("() => !!document.querySelector('#archive-sheet-dialog')", timeout=5000)
                page.wait_for_timeout(350)
                viewer_arch = page.evaluate(VIEWER_INFO)
                measured["archive_viewer"] = viewer_arch
                check(failures, "просмотрщик/архив-по-контейнеру-без-указателя",
                      viewer_arch is not None and viewer_arch.get("dialogId") == "archive-sheet-dialog"
                      and viewer_arch["dialogOpen"] is True and viewer_arch["hintCount"] == 0
                      and viewer_arch["wrappers"] == 0, repr(viewer_arch))
                page.keyboard.press("Escape")
                page.wait_for_function("() => !document.querySelector('#archive-sheet-dialog')", timeout=5000)
                page.wait_for_timeout(250)
                scroll_to(page, ARCHIVE, 0)
                scroll_to(page, ARCHIVE, 0.5)
                dam = oracle(page, ARCHIVE)
                assert_hint(failures, "архив/a1/середина", dam, expect_visible=True, require_hit=True)
                scroll_to(page, ARCHIVE, 1)
                dar = oracle(page, ARCHIVE)
                assert_hint(failures, "архив/a1/правый-край", dar, expect_visible=False)
                snap("archive-right-393.png")

                # Повторный показ того же листа на правом краю: позиция
                # сохраняется, указатель скрыт и соответствует позиции.
                before_arch = page.evaluate(ARCHIVE_SCROLL)
                page.evaluate("() => openArchiveModal('a1')")
                page.wait_for_timeout(350)
                after_arch = page.evaluate(ARCHIVE_SCROLL)
                da_rep = oracle(page, ARCHIVE)
                measured["archive_rerender_right"] = {"before": before_arch, "after": after_arch}
                check(failures, "архив/повтор-сохраняет-позицию-на-краю",
                      after_arch and before_arch and abs(after_arch["left"] - before_arch["left"]) <= 1
                      and after_arch["left"] > 0, "было=%r стало=%r" % (before_arch, after_arch))
                assert_hint(failures, "архив/повтор-на-краю-скрыт", da_rep, expect_visible=False)
                check(failures, "архив/повтор-один-указатель",
                      da_rep["hintCount"] == 1 and da_rep["totalHintCount"] == da_rep["wrapperCount"],
                      "hint=%r total=%r wrappers=%r" % (da_rep["hintCount"], da_rep["totalHintCount"], da_rep["wrapperCount"]))

                # Середина + запоздалое название материала: перерисовка
                # сохраняет позицию, указатель снова виден по реальной геометрии.
                scroll_to(page, ARCHIVE, 0.5)
                mid_before = page.evaluate(ARCHIVE_SCROLL)
                page.evaluate("() => { if (window.__materialResolve) window.__materialResolve(); }")
                page.wait_for_timeout(500)
                mid_after = page.evaluate(ARCHIVE_SCROLL)
                da_mat = oracle(page, ARCHIVE)
                measured["archive_material"] = {"before": mid_before, "after": mid_after}
                check(failures, "архив/материал-сохраняет-позицию",
                      mid_after and mid_before and abs(mid_after["left"] - mid_before["left"]) <= 1
                      and mid_after["left"] > 0, "было=%r стало=%r" % (mid_before, mid_after))
                check(failures, "архив/материал-применился",
                      mid_after and mid_after["material"] is True, repr(mid_after))
                assert_hint(failures, "архив/после-материала", da_mat, expect_visible=True)
                check(failures, "архив/после-перерисовки-один",
                      da_mat["hintCount"] == 1 and da_mat["totalHintCount"] == da_mat["wrapperCount"],
                      "hint=%r total=%r wrappers=%r" % (da_mat["hintCount"], da_mat["totalHintCount"], da_mat["wrapperCount"]))

                # Смена типа листа: прокрутка сбрасывается, указатель по новой геометрии.
                page.evaluate("() => toggleArchiveReportType()")
                page.wait_for_timeout(400)
                da_gai = oracle(page, ARCHIVE)
                gai_info = page.evaluate(ARCHIVE_SCROLL)
                measured["archive_gai"] = {k: gai_info.get(k) for k in
                    ("left", "max", "overflow", "gai", "expectedVisible", "hintVisible", "tripCells")} if gai_info else None
                check(failures, "архив/гаи-сброс-позиции",
                      gai_info and gai_info["left"] == 0 and gai_info["gai"] is True
                      and gai_info["overflow"] is True, repr(gai_info))
                assert_hint(failures, "архив/гаи-начало", da_gai)
                if da_gai["overflow"]:
                    scroll_to(page, ARCHIVE, 1)
                    da_gai_r = oracle(page, ARCHIVE)
                    assert_hint(failures, "архив/гаи-край", da_gai_r, expect_visible=False)
                page.evaluate("() => toggleArchiveReportType()")
                page.wait_for_timeout(400)
                back_info = page.evaluate(ARCHIVE_SCROLL)
                da_back = oracle(page, ARCHIVE)
                check(failures, "архив/возврат-типа-сброс",
                      back_info and back_info["left"] == 0 and back_info["gai"] is False
                      and back_info["overflow"] is True, repr(back_info))
                assert_hint(failures, "архив/возврат-типа-начало", da_back, expect_visible=True)

                # Другая дата a2 1×1: все рейсы видны, прокручивается пустой хвост.
                page.evaluate("() => openArchiveModal('a2')")
                page.wait_for_timeout(400)
                da_a2 = oracle(page, ARCHIVE)
                a2_info = page.evaluate(ARCHIVE_SCROLL)
                measured["archive_a2"] = {k: a2_info.get(k) for k in
                    ("left", "max", "overflow", "expectedVisible", "hintVisible", "tripCells")} if a2_info else None
                check(failures, "архив/a2/пустой-хвост-переполнение",
                      a2_info and a2_info["left"] == 0 and a2_info["overflow"] is True
                      and a2_info["tripCells"] == 1, repr(a2_info))
                assert_hint(failures, "архив/a2/все-рейсы-видны-скрыт", da_a2, expect_visible=False)
                snap("archive-a2-empty-tail.png")
                scroll_to(page, ARCHIVE, 1)
                assert_hint(failures, "архив/a2/пустой-хвост-край", oracle(page, ARCHIVE), expect_visible=False)

                # Закрытие архива: скрытая обёртка не показывает указатель.
                page.evaluate("() => closeArchiveModal()")
                page.wait_for_timeout(300)
                da_closed = oracle(page, ARCHIVE)
                assert_hint(failures, "архив/закрыт-скрыт", da_closed, expect_visible=False)
                # Повторное открытие a1: снова виден в начале.
                page.evaluate("() => openArchiveModal('a1')")
                page.wait_for_timeout(400)
                scroll_to(page, ARCHIVE, 0)
                da_reopen = oracle(page, ARCHIVE)
                assert_hint(failures, "архив/повторное-открытие", da_reopen, expect_visible=True, require_in_viewport=True)
                page.evaluate("() => closeArchiveModal()")
                page.wait_for_timeout(250)

                # --- 11. Независимость нескольких листов (сводка/ГАИ/архив) ---
                page.evaluate(RESTORE_BASE)
                page.wait_for_timeout(300)
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(200)
                scroll_to(page, SUMMARY, 0)
                assert_hint(failures, "листы/сводка-до", oracle(page, SUMMARY), expect_visible=True)
                page.evaluate("() => toggleReportType()")
                page.wait_for_timeout(400)
                g0 = oracle(page, GAI)
                s_hidden = oracle(page, SUMMARY)
                measured["gai_live"] = {k: g0.get(k) for k in
                    ("scrollWidth", "clientWidth", "overflow", "tripCells", "expectedVisible",
                     "hintVisible", "wrapperVisible")}
                check(failures, "листы/гаи-виден-а-сводка-скрыта",
                      g0["wrapperVisible"] is True and s_hidden["wrapperVisible"] is False,
                      "gai=%r summary=%r" % (g0.get("wrapperVisible"), s_hidden.get("wrapperVisible")))
                assert_hint(failures, "листы/гаи-начало", g0, require_in_viewport=True)
                check(failures, "листы/гаи-итог-читается",
                      g0["totalFullyVisible"] is True and g0["hintOverlapsCount"] == 0,
                      "total=%r overlap=%r" % (g0.get("totalFullyVisible"), g0.get("hintOverlaps")))
                assert_hint(failures, "листы/сводка-скрыта-вкладкой", s_hidden, expect_visible=False)
                if g0["overflow"]:
                    scroll_to(page, GAI, 1)
                    g_r = oracle(page, GAI)
                    assert_hint(failures, "листы/гаи-край", g_r, expect_visible=False)
                    scroll_to(page, GAI, 0)
                snap("gai-left-393.png")
                page.evaluate("() => toggleReportType()")
                page.wait_for_timeout(400)
                s_after = oracle(page, SUMMARY)
                g_hidden = oracle(page, GAI)
                assert_hint(failures, "листы/сводка-после-гаи", s_after, expect_visible=True)
                assert_hint(failures, "листы/гаи-скрыт", g_hidden, expect_visible=False)
                scroll_to(page, SUMMARY, 0.5)
                page.evaluate("() => openArchiveModal('a1')")
                page.wait_for_timeout(450)
                scroll_to(page, ARCHIVE, 1)
                assert_hint(failures, "листы/архив-край", oracle(page, ARCHIVE), expect_visible=False)
                page.evaluate("() => closeArchiveModal()")
                page.wait_for_timeout(250)
                s_mid = oracle(page, SUMMARY)
                assert_hint(failures, "листы/сводка-независима-от-архива", s_mid, expect_visible=True)

                # --- 12. Указатель не в клоне/просмотрщике/PNG ---
                page.evaluate(RESTORE_BASE)
                page.wait_for_timeout(300)
                scroll_to(page, SUMMARY, 0)
                struct = page.evaluate("""() => {
                  const w=document.querySelector('%s');
                  const host=w.parentElement;
                  const hint=[...host.children].find(n=>n.hasAttribute&&n.hasAttribute('data-paper-more'));
                  const cont=w.querySelector('.paper-report-container');
                  return {hintInContainer: !!cont.querySelector('[data-paper-more], .paper-more-hint'),
                    hintInWrapper: !!w.querySelector('[data-paper-more], .paper-more-hint'),
                    hintParentIsHost: !!(hint && hint.parentElement===host),
                    hintInsideTable: !!(w.querySelector('.paper-table [data-paper-more]'))};
                }""" % SUMMARY)
                check(failures, "клон/структура-указателя",
                      struct["hintInContainer"] is False and struct["hintInWrapper"] is False
                      and struct["hintParentIsHost"] is True
                      and struct["hintInsideTable"] is False, repr(struct))
                # Касание по координатам указателя открывает просмотрщик (не заперто).
                s0 = oracle(page, SUMMARY)
                if s0.get("hintRect"):
                    hx0 = s0["hintRect"]["l"] + s0["hintRect"]["w"] / 2
                    hy0 = s0["hintRect"]["t"] + s0["hintRect"]["h"] / 2
                    page.touchscreen.tap(hx0, hy0)
                    page.wait_for_function("() => !!document.querySelector('#summary-sheet-dialog')", timeout=5000)
                    page.wait_for_timeout(300)
                    tap_viewer = page.evaluate(VIEWER_INFO)
                    measured["tap_viewer"] = tap_viewer
                    check(failures, "просмотрщик/касание-по-указателю",
                          tap_viewer is not None and tap_viewer["dialogOpen"] is True
                          and tap_viewer["hintCount"] == 0, repr(tap_viewer))
                    page.keyboard.press("Escape")
                    page.wait_for_function("() => !document.querySelector('#summary-sheet-dialog')", timeout=5000)
                    page.wait_for_timeout(200)
                    scroll_to(page, SUMMARY, 0)
                # Открыть просмотрщик щелчком по листу (левее указателя).
                page.locator(SUMMARY).click(position={"x": 80, "y": 60})
                page.wait_for_function("() => !!document.querySelector('#summary-sheet-dialog')", timeout=5000)
                page.wait_for_timeout(350)
                viewer = page.evaluate(VIEWER_INFO)
                measured["viewer"] = viewer
                check(failures, "просмотрщик/открыт-без-указателя",
                      viewer is not None and viewer["dialogOpen"] is True and viewer["hintCount"] == 0
                      and viewer["wrappers"] == 0, repr(viewer))
                snap("viewer-without-hint.png")
                page.keyboard.press("Escape")
                page.wait_for_function("() => !document.querySelector('#summary-sheet-dialog')", timeout=5000)
                page.wait_for_timeout(200)

                # Настоящая выгрузка PNG сводки: повтор даёт тот же SHA-256.
                def export_summary(tag):
                    page.evaluate("() => { window.__downloads = []; }")
                    with page.expect_download(timeout=90000) as dl_info:
                        page.evaluate("() => { exportCurrentReportPNG('regular'); }")
                    dl = dl_info.value
                    target = export_dir / ("export-summary-%s.png" % tag)
                    dl.save_as(str(target))
                    raw = target.read_bytes()
                    info = {"name": dl.suggested_filename, "size": len(raw),
                            "sha256": hashlib.sha256(raw).hexdigest(),
                            "dimensions": png_size(raw), "path": str(target)}
                    downloads_log.append({"kind": "summary", "tag": tag, **info})
                    return info

                exp1 = export_summary("green" if use_source else "built")
                exp2 = export_summary("repeat")
                check(failures, "png/сводка-повтор-тот-же-sha",
                      exp1["sha256"] == exp2["sha256"] and exp1["dimensions"] == exp2["dimensions"]
                      and exp1["size"] > 1000, "%r vs %r" % (exp1, exp2))

                # Настоящая выгрузка PNG архива: перехват blob в __saveBlobFile.
                page.evaluate("() => openArchiveModal('a1')")
                page.wait_for_timeout(450)
                page.evaluate("""() => {
                  window.__lastSave = null;
                  window.__saveBlobFile = async (blob, name) => {
                    const buf = await blob.arrayBuffer();
                    const digest = await crypto.subtle.digest('SHA-256', buf);
                    window.__lastSave = {name, size: blob.size, type: blob.type,
                      sha256: [...new Uint8Array(digest)].map(x => x.toString(16).padStart(2, '0')).join('')};
                    return {ok: true};
                  };
                }""")
                page.evaluate("() => exportArchivePNG()")
                page.wait_for_function("() => !!window.__lastSave", timeout=90000)
                arch1 = page.evaluate(EXPORT_INFO)["captured"]
                downloads_log.append({"kind": "archive", "tag": "green" if use_source else "built", **arch1})
                check(failures, "png/архив-выгружен",
                      arch1 and arch1["size"] > 1000 and arch1["type"] == "image/png", repr(arch1))
                page.evaluate("() => { window.__lastSave = null; exportArchivePNG(); }")
                page.wait_for_function("() => !!window.__lastSave", timeout=90000)
                arch2 = page.evaluate(EXPORT_INFO)["captured"]
                check(failures, "png/архив-повтор-тот-же-sha",
                      arch1 and arch2 and arch1["sha256"] == arch2["sha256"]
                      and arch1["size"] == arch2["size"], "%r vs %r" % (arch1, arch2))
                # Указатель не должен попадать в PNG: выгрузка с видимым
                # указателем и с принудительно скрытым даёт тот же SHA-256.
                page.evaluate("""() => {
                  const w = document.querySelector('#modalArchiveBody .paper-scroll-wrapper');
                  const host = w && w.parentElement;
                  const hint = host && [...host.children].find(n => n.hasAttribute && n.hasAttribute('data-paper-more'));
                  if (hint) hint.style.display = 'none';
                  window.__lastSave = null; exportArchivePNG();
                }""")
                page.wait_for_function("() => !!window.__lastSave", timeout=90000)
                arch_hidden = page.evaluate(EXPORT_INFO)["captured"]
                page.evaluate("""() => {
                  const w = document.querySelector('#modalArchiveBody .paper-scroll-wrapper');
                  const host = w && w.parentElement;
                  const hint = host && [...host.children].find(n => n.hasAttribute && n.hasAttribute('data-paper-more'));
                  if (hint) hint.style.display = '';
                }""")
                downloads_log.append({"kind": "archive", "tag": "hint-hidden", **arch_hidden})
                check(failures, "png/архив-без-указателя-тот-же-sha",
                      arch1 and arch_hidden and arch1["sha256"] == arch_hidden["sha256"]
                      and arch1["size"] == arch_hidden["size"], "%r vs %r" % (arch1, arch_hidden))
                # Архив прокручен вправо: указатель скрыт, выгрузка та же.
                scroll_to(page, ARCHIVE, 1)
                assert_hint(failures, "png/архив-на-краю-скрыт", oracle(page, ARCHIVE), expect_visible=False)
                page.evaluate("() => { window.__lastSave = null; exportArchivePNG(); }")
                page.wait_for_function("() => !!window.__lastSave", timeout=90000)
                arch3 = page.evaluate(EXPORT_INFO)["captured"]
                downloads_log.append({"kind": "archive", "tag": "scrolled", **arch3})
                check(failures, "png/архив-прокручен-тот-же-sha",
                      arch1 and arch3 and arch1["sha256"] == arch3["sha256"]
                      and arch1["size"] == arch3["size"], "%r vs %r" % (arch1, arch3))
                page.evaluate("() => closeArchiveModal()")
                page.wait_for_timeout(250)

                # --- 13. Touch: свайп от указателя/листа, тап, колесо, жесты ---
                page.evaluate(RESTORE_BASE)
                page.wait_for_timeout(300)
                page.evaluate("() => closeArchiveModal()")
                page.wait_for_timeout(150)
                cdp = context.new_cdp_session(page)
                measured["touch"] = {}

                def close_dialog(dialog_id):
                    page.keyboard.press("Escape")
                    page.wait_for_function(
                        "(id) => !document.querySelector('#' + id)", arg=dialog_id, timeout=5000)
                    page.wait_for_timeout(200)

                def touch_case(kind, sel, width, dialog_id, other_sel):
                    page.set_viewport_size({"width": width, "height": 852})
                    page.wait_for_timeout(250)
                    scroll_to(page, sel, 0)
                    scroll_to(page, other_sel, 0) if other_sel != sel else None
                    d = oracle(page, sel)
                    hint = d.get("hintRect")
                    wr = d.get("wrapperRect")
                    rec = {"kind": kind, "width": width, "before": d.get("scrollLeft"),
                           "oracle": {k: d.get(k) for k in
                             ("scrollWidth", "clientWidth", "overflow", "maxScroll",
                              "expectedVisible", "hintVisible", "hintRect", "wrapperRect",
                              "totalFullyVisible", "hintOverlapsCount", "hostPaddingRight")}}
                    if not hint or not wr:
                        failures.append("touch/%s/%d: нет указателя или обёртки" % (kind, width))
                        measured["touch"]["%s_%d" % (kind, width)] = rec
                        return
                    hx = hint["l"] + hint["w"] / 2
                    hy = hint["t"] + hint["h"] / 2
                    rec["arrow_point"] = touch_point_info(page, hx, hy)
                    # Свайп влево от центра стрелки: лист едет вправо, просмотрщик закрыт.
                    touch_swipe(page, cdp, hx, hy, -110, 0)
                    rec["after_arrow_swipe"] = page.evaluate(
                        "(sel) => document.querySelector(sel).scrollLeft", sel)
                    rec["other_after_arrow_swipe"] = page.evaluate(
                        "(sel) => document.querySelector(sel).scrollLeft", other_sel)
                    rec["viewer_after_arrow_swipe"] = viewer_state(page, dialog_id)
                    check(failures, "touch/%s/%d/свайп-от-стрелки-прокручивает" % (kind, width),
                          rec["after_arrow_swipe"] > rec["before"] + 1,
                          "до=%r после=%r" % (rec["before"], rec["after_arrow_swipe"]))
                    check(failures, "touch/%s/%d/свайп-от-стрелки-чужой-лист-не-двигает" % (kind, width),
                          rec["other_after_arrow_swipe"] == 0,
                          repr(rec["other_after_arrow_swipe"]))
                    check(failures, "touch/%s/%d/свайп-от-стрелки-без-просмотрщика" % (kind, width),
                          rec["viewer_after_arrow_swipe"]["open"] is False
                          and rec["viewer_after_arrow_swipe"]["count"] == 0,
                          repr(rec["viewer_after_arrow_swipe"]))
                    if rec["viewer_after_arrow_swipe"]["open"]:
                        close_dialog(dialog_id)
                    scroll_to(page, sel, 0)

                    # Тот же свайп с листа рядом (внутри обёртки) работает как раньше.
                    sx = wr["r"] - 40
                    rec["sheet_point"] = touch_point_info(page, sx, hy)
                    touch_swipe(page, cdp, sx, hy, -110, 0)
                    rec["after_sheet_swipe"] = page.evaluate(
                        "(sel) => document.querySelector(sel).scrollLeft", sel)
                    rec["viewer_after_sheet_swipe"] = viewer_state(page, dialog_id)
                    check(failures, "touch/%s/%d/свайп-с-листа-прокручивает" % (kind, width),
                          rec["after_sheet_swipe"] > rec["before"] + 1,
                          "до=%r после=%r" % (rec["before"], rec["after_sheet_swipe"]))
                    check(failures, "touch/%s/%d/свайп-с-листа-без-просмотрщика" % (kind, width),
                          rec["viewer_after_sheet_swipe"]["open"] is False,
                          repr(rec["viewer_after_sheet_swipe"]))
                    if rec["viewer_after_sheet_swipe"]["open"]:
                        close_dialog(dialog_id)
                    scroll_to(page, sel, 0)

                    # Колесо над стрелкой по-прежнему прокручивает лист.
                    cdp.send("Input.dispatchMouseEvent", {
                        "type": "mouseWheel", "x": hx, "y": hy,
                        "deltaX": 60, "deltaY": 0})
                    page.wait_for_timeout(250)
                    rec["after_wheel_on_arrow"] = page.evaluate(
                        "(sel) => document.querySelector(sel).scrollLeft", sel)
                    rec["viewer_after_wheel"] = viewer_state(page, dialog_id)
                    check(failures, "touch/%s/%d/колесо-по-стрелке-прокручивает" % (kind, width),
                          rec["after_wheel_on_arrow"] > rec["before"] + 1,
                          "до=%r после=%r" % (rec["before"], rec["after_wheel_on_arrow"]))
                    check(failures, "touch/%s/%d/колесо-без-просмотрщика" % (kind, width),
                          rec["viewer_after_wheel"]["open"] is False,
                          repr(rec["viewer_after_wheel"]))
                    if rec["viewer_after_wheel"]["open"]:
                        close_dialog(dialog_id)
                    scroll_to(page, sel, 0)

                    # Нажатие без движения в той же точке открывает ровно один просмотрщик.
                    touch_tap(page, cdp, hx, hy)
                    rec["after_tap"] = viewer_state(page, dialog_id)
                    check(failures, "touch/%s/%d/тап-по-стрелке-открывает-один-просмотрщик" % (kind, width),
                          rec["after_tap"]["open"] is True and rec["after_tap"]["id"] == dialog_id
                          and rec["after_tap"]["count"] == 1,
                          repr(rec["after_tap"]))
                    if rec["after_tap"]["open"]:
                        close_dialog(dialog_id)
                    scroll_to(page, sel, 0)
                    measured["touch"]["%s_%d" % (kind, width)] = rec
                    check(failures, "touch/%s/%d/точка-старта-указатель" % (kind, width),
                          rec["arrow_point"]["isHint"] is True, repr(rec["arrow_point"]))
                    check(failures, "touch/%s/%d/точка-старта-лист" % (kind, width),
                          rec["sheet_point"]["inWrapper"] is True
                          and rec["sheet_point"]["isHint"] is False, repr(rec["sheet_point"]))

                for width in (320, 393):
                    page.set_viewport_size({"width": width, "height": 852})
                    page.wait_for_timeout(200)
                    page.evaluate(RESTORE_BASE)
                    page.wait_for_timeout(300)
                    touch_case("сводка", SUMMARY, width, "summary-sheet-dialog", GAI)
                    page.evaluate("() => openArchiveModal('a1')")
                    page.wait_for_timeout(500)
                    touch_case("архив", ARCHIVE, width, "archive-sheet-dialog", SUMMARY)
                    page.evaluate("() => closeArchiveModal()")
                    page.wait_for_timeout(250)

                # Вертикальный свайп от стрелки не перехватывается: страница едет
                # вниз, лист вбок не двигается, просмотрщик не открыт.
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(200)
                page.evaluate(RESTORE_BASE)
                page.wait_for_timeout(300)
                scroll_to(page, SUMMARY, 0)
                page.evaluate("() => window.scrollTo(0, 0)")
                page.wait_for_timeout(150)
                dv = oracle(page, SUMMARY)
                hv = dv["hintRect"]
                hx_v = hv["l"] + hv["w"] / 2
                hy_v = hv["t"] + hv["h"] / 2
                y_before = page.evaluate("() => window.scrollY")
                touch_swipe(page, cdp, hx_v, hy_v, 0, -110, steps=12, hold_ms=16, settle_ms=450)
                vert = {
                    "before": {"scrollY": y_before, "scrollLeft": 0},
                    "after": {"scrollY": page.evaluate("() => window.scrollY"),
                              "scrollLeft": page.evaluate(
                                  "(sel) => document.querySelector(sel).scrollLeft", SUMMARY)},
                    "viewer": viewer_state(page, "summary-sheet-dialog"),
                }
                measured["touch_vertical"] = vert
                check(failures, "touch/вертикальный-свайп-прокручивает-страницу",
                      vert["after"]["scrollY"] > vert["before"]["scrollY"] + 10,
                      repr(vert))
                check(failures, "touch/вертикальный-свайп-не-двигает-лист-вбок",
                      vert["after"]["scrollLeft"] == 0, repr(vert))
                check(failures, "touch/вертикальный-свайп-без-просмотрщика",
                      vert["viewer"]["open"] is False, repr(vert["viewer"]))
                if vert["viewer"]["open"]:
                    close_dialog("summary-sheet-dialog")
                page.evaluate("() => window.scrollTo(0, 0)")
                scroll_to(page, SUMMARY, 0)

                # Отмена жеста (touchCancel): нет зависшего состояния, тап и свайп работают.
                dc = oracle(page, SUMMARY)
                hc = dc["hintRect"]
                hx_c = hc["l"] + hc["w"] / 2
                hy_c = hc["t"] + hc["h"] / 2
                cdp_touch(cdp, "touchStart", [touch_point(hx_c, hy_c)])
                for i in range(1, 5):
                    cdp_touch(cdp, "touchMove", [touch_point(hx_c - 25 * i / 4, hy_c)])
                    page.wait_for_timeout(16)
                cdp_touch(cdp, "touchCancel", [])
                page.wait_for_timeout(350)
                cancel_rec = {
                    "scrollLeft": page.evaluate(
                        "(sel) => document.querySelector(sel).scrollLeft", SUMMARY),
                    "viewer": viewer_state(page, "summary-sheet-dialog"),
                }
                check(failures, "touch/отмена-жеста-без-просмотрщика",
                      cancel_rec["viewer"]["open"] is False, repr(cancel_rec))
                scroll_to(page, SUMMARY, 0)
                touch_tap(page, cdp, hx_c, hy_c)
                cancel_rec["after_tap"] = viewer_state(page, "summary-sheet-dialog")
                check(failures, "touch/после-отмены-тап-открывает-просмотрщик",
                      cancel_rec["after_tap"]["open"] is True
                      and cancel_rec["after_tap"]["id"] == "summary-sheet-dialog"
                      and cancel_rec["after_tap"]["count"] == 1,
                      repr(cancel_rec["after_tap"]))
                if cancel_rec["after_tap"]["open"]:
                    close_dialog("summary-sheet-dialog")
                scroll_to(page, SUMMARY, 0)
                dc2 = oracle(page, SUMMARY)
                touch_swipe(page, cdp, dc2["hintRect"]["l"] + 13,
                            dc2["hintRect"]["t"] + 13, -90, 0)
                cancel_rec["after_swipe"] = page.evaluate(
                    "(sel) => document.querySelector(sel).scrollLeft", SUMMARY)
                check(failures, "touch/после-отмены-свайп-прокручивает",
                      cancel_rec["after_swipe"] > 1, repr(cancel_rec))
                measured["touch_cancel"] = cancel_rec
                scroll_to(page, SUMMARY, 0)

                # Смена листа во время жеста: отпускание не застревает, новый лист работает.
                ds = oracle(page, SUMMARY)
                hs = ds["hintRect"]
                hx_s = hs["l"] + hs["w"] / 2
                hy_s = hs["t"] + hs["h"] / 2
                cdp_touch(cdp, "touchStart", [touch_point(hx_s, hy_s)])
                for i in range(1, 5):
                    cdp_touch(cdp, "touchMove", [touch_point(hx_s - 40 * i / 4, hy_s)])
                    page.wait_for_timeout(16)
                page.evaluate("() => toggleReportType()")
                page.wait_for_timeout(350)
                cdp_touch(cdp, "touchEnd", [])
                page.wait_for_timeout(350)
                switch_rec = {
                    "gai_scroll": page.evaluate(
                        "(sel) => document.querySelector(sel).scrollLeft", GAI),
                    "viewer": viewer_state(page, "summary-sheet-dialog"),
                }
                check(failures, "touch/смена-листа-в-жесте-без-просмотрщика",
                      switch_rec["viewer"]["open"] is False
                      and switch_rec["viewer"]["count"] == 0, repr(switch_rec))
                dg = oracle(page, GAI)
                check(failures, "touch/смена-листа-указатель-нового-листа-виден",
                      dg["hintVisible"] is True, repr(dg.get("hintVisible")))
                gh = dg["hintRect"]
                gx = gh["l"] + gh["w"] / 2
                gy = gh["t"] + gh["h"] / 2
                touch_swipe(page, cdp, gx, gy, -100, 0)
                switch_rec["gai_after_swipe"] = page.evaluate(
                    "(sel) => document.querySelector(sel).scrollLeft", GAI)
                check(failures, "touch/смена-листа-свайп-нового-листа-прокручивает",
                      switch_rec["gai_after_swipe"] > 1, repr(switch_rec))
                scroll_to(page, GAI, 0)
                touch_tap(page, cdp, gx, gy)
                switch_rec["gai_after_tap"] = viewer_state(page, "summary-sheet-dialog")
                check(failures, "touch/смена-листа-тап-нового-листа-открывает-один-просмотрщик",
                      switch_rec["gai_after_tap"]["open"] is True
                      and switch_rec["gai_after_tap"]["id"] == "summary-sheet-dialog"
                      and switch_rec["gai_after_tap"]["count"] == 1,
                      repr(switch_rec["gai_after_tap"]))
                if switch_rec["gai_after_tap"]["open"]:
                    close_dialog("summary-sheet-dialog")
                measured["touch_sheet_switch"] = switch_rec
                page.evaluate("() => toggleReportType()")
                page.wait_for_timeout(400)
                page.evaluate(RESTORE_BASE)
                page.wait_for_timeout(300)

                # Архив 320: итог читается полностью, крайний рейс 20 доступен.
                page.set_viewport_size({"width": 320, "height": 852})
                page.wait_for_timeout(250)
                page.evaluate("() => openArchiveModal('a1')")
                page.wait_for_timeout(500)
                scroll_to(page, ARCHIVE, 0)
                da320 = oracle(page, ARCHIVE)
                measured["archive_320_left"] = {k: da320.get(k) for k in
                    ("scrollWidth", "clientWidth", "scrollLeft", "maxScroll", "overflow",
                     "tripCells", "expectedVisible", "hintVisible", "hintRect", "wrapperRect",
                     "hintInGutter", "hintOutsideWrapper", "hintOverlapsCount",
                     "totalFullyVisible", "totalOverlap", "totalRectsCount")}
                check(failures, "архив/320/переполнение", da320["overflow"] is True,
                      "scrollWidth=%r clientWidth=%r" % (da320["scrollWidth"], da320["clientWidth"]))
                check(failures, "архив/320/итог-читается",
                      da320["totalFullyVisible"] is True and da320["totalOverlap"] == 0
                      and da320["hintOverlapsCount"] == 0,
                      "total=%r overlap=%r" % (da320.get("totalFullyVisible"),
                      da320.get("hintOverlaps")))
                assert_hint(failures, "архив/320/начало", da320, expect_visible=True,
                            require_hit=True, require_in_viewport=True)
                snap("archive-left-320.png")
                scroll_to(page, ARCHIVE, 1)
                da320r = oracle(page, ARCHIVE)
                hit20 = page.evaluate(LAST_TRIP_HIT, ARCHIVE)
                measured["archive_320_right"] = {
                    **{k: da320r.get(k) for k in
                       ("scrollLeft", "maxScroll", "expectedVisible", "hintVisible",
                        "lastTrip", "lastTripInsideX")},
                    "hit20": hit20}
                check(failures, "архив/320/правый-край-скрыт",
                      da320r["scrollLeft"] >= da320r["maxScroll"] - 1
                      and da320r["expectedVisible"] is False
                      and da320r["hintVisible"] is False, repr(da320r.get("scrollLeft")))
                check(failures, "архив/320/крайний-рейс-20-внутри",
                      da320r["lastTripInsideX"] is True, repr(da320r.get("lastTrip")))
                check(failures, "архив/320/крайняя-ячейка-20-доступна",
                      hit20 and hit20.get("text") == "20" and hit20.get("insideX") is True
                      and hit20.get("hitIsCell") is True, repr(hit20))
                snap("archive-right-320.png")
                page.evaluate("() => closeArchiveModal()")
                page.wait_for_timeout(250)
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(200)
                page.evaluate(RESTORE_BASE)
                page.wait_for_timeout(300)

                # --- 13. Данные не изменились и итоговые счётчики ---
                data_after = page.evaluate("""() => ({
                  digest: JSON.stringify(state.logs.map(l=>[l.id,l.truckId,l.volume,l.timeStr,
                    l.destination&&l.destination.mode,l.material,l.isGAI]))
                    + '|' + JSON.stringify(state.trucks.map(t=>[t.id,t.brand,t.number,t.isGAI])),
                  trucks: state.trucks.length, logs: state.logs.length})""")
                check(failures, "данные/не-изменены",
                      data_after["digest"] == fixture["digest"] and data_after["trucks"] == 30
                      and data_after["logs"] == 600, repr({k: v for k, v in data_after.items() if k != "digest"}))
                check(failures, "ошибки-страницы", not page_errors, repr(page_errors[:5]))
                check(failures, "ошибки-консоли", not console_errors, repr(console_errors[:5]))
                check(failures, "внешние-запросы", not external_requests, repr(external_requests[:5]))
                check(failures, "сорванные-локальные-запросы", not failed_local, repr(failed_local[:5]))
            finally:
                browser.close()
    finally:
        server.shutdown()

    measured["downloads"] = downloads_log
    measured["counters"] = {"page_errors": len(page_errors), "console_errors": len(console_errors),
                            "external_requests": len(external_requests),
                            "failed_local": len(failed_local)}
    print("ИЗМЕРЕНИЯ:", json.dumps(measured, ensure_ascii=False, indent=2))
    for problem in failures:
        print("ПРОВАЛ:", problem)
    print("ИТОГ:", "OK" if not failures else "%d провалов" % len(failures))
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
