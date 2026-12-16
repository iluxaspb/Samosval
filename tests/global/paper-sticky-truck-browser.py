#!/usr/bin/env python3
"""Аудит 106, пункт 28: машина видна при прокрутке сводки до последнего рейса.

Требование плана (этап 7, п.28): на узком экране лист сводки/ГАИ/архива
прокручивается вбок; при прокрутке к последнему рейсу столбцы «№» и
«Самосвал» остаются на месте, госномер и название машины видны одновременно
с последним рейсом той же строки, шапка не отстаёт, столбцы не просвечивают,
не перекрывают друг друга и не блокируют прокрутку. Разделители направлений
(colspan) не становятся липкими. В просмотрщике лист целиком по-прежнему
показывает машину и последний рейс вместе, масштаб и перемещение сохранены;
выгрузка PNG не меняется. В живом архиве горизонтальная позиция того же
открытого листа сохраняется при повторном показе и запоздалом названии
материала, но не переносится на другую дату или тип листа.

Фикстура (вымышленные данные, предел 30 машин × 20 рейсов на линию):
  * 30 машин, у каждой ровно 20 рейсов; t30 — ГАИ;
  * t1 — длинная марка «Мерседес-Бенц Актрос» и знак А123ВС777;
  * t2 и t29 — все рейсы «по месту» (Песок), поэтому они печатаются в
    нижних строках направлений, по 20 рейсов каждая;
  * a1 — архивная запись на 13.12.2026 с теми же 30×20 рейсами;
  * a2 — другая дата (12.12.2026), 1 машина × 1 рейс.

Проверяется в настоящем Chromium:
  * сводка (обычная), сводка ГАИ, архив (обычный и ГАИ) на 393×852:
    переполнение есть; при scrollLeft = 0, середине и максимуме шапка и
    ячейки №/самосвала целиком внутри обёртки, видны по вертикали (строка
    предварительно прокручена в окно), непрозрачны, с рамками, hit test
    попадает в них, шапка выровнена с телом; на максимуме последний рейс
    той же строки виден справа от липких столбцов и не перекрыт;
    разделители colspan не липкие; прокрутка влево возвращает вид;
  * 320/360/393/430 и планшет 1024×768: ширины, крайние строки, длинная
    марка; на планшете переполнения нет и липкие столбцы не смещают лист;
  * живой архив: повторный openArchiveModal('a1') и запоздалое название
    материала сохраняют scrollLeft того же листа; смена типа листа и даты
    прокрутку не переносит;
  * просмотрщик: лист целиком показывает машину и последний рейс вместе,
    масштаб/перемещение/закрытие работают;
  * настоящая выгрузка PNG (сводка и архив): размер, SHA-256, повтор даёт
    тот же SHA-256, ширина не зависит от масштаба просмотрщика;
  * ошибок страницы/модулей 0, внешних запросов 0 (фильтр точного loopback
    установлен до навигации), счётчики сквозные.

Режимы:
  * --source (по умолчанию) — собранная страница, но core.js (из
    working-test/modules.json), features/paper-viewer.js,
    features/direction-ui.js и styles/style-04.css подставлены из актуальных
    исходников на свои места в каскаде; сборка не выполняется;
  * --built — собранная страница как есть (без подмен);
  * --headed/--headless — видимое окно только DISPLAY=:99, в CI headless.

Запуск:
  DISPLAY=:99 python3 tests/global/paper-sticky-truck-browser.py --source
  env -u DISPLAY CI=true GITHUB_ACTIONS=true python3 tests/global/paper-sticky-truck-browser.py --source
Код возврата: 0 — все проверки прошли, 1 — есть провалы.
"""
import argparse
import hashlib
import http.server
import io
import json
import math
import os
import re
import struct
import sys
import threading
import time
import urllib.parse
from pathlib import Path

from PIL import Image
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "working-test"
SOURCE = APP / "source"
PAGE_PATH = "/index-working-test.html"
# Стили модуля style-04: база и файлы владельцев, порядок склейки как в
# modules.json (аудит 106, №43). Читает style_module_sources.
# Модули, которые меняют результат пункта и подставляются в --source на их
# собственные теги сборки (порядок загрузки и каскад не меняются).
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
  // По №23: слитная марка ровно 20 символов без пробелов.
  const solidBrand='МЕРСЕДЕСБЕНЦАКТРОСМП';
  // Предел сервера (control-rules.mjs:15): марка до 150 символов. В форме
  // shell.html maxlength нет, поэтому такой пример законный. Проверяется
  // отдельным сценарием «широкая марка», чтобы не искажать остальные замеры.
  window.__p28HugeBrand='САМОСВАЛ'.repeat(18)+'АБВГДЕ';
  for(let n=1;n<=30;n++){
    const id='t'+n, isGAI=(n===30);
    const brand = n===1 ? longBrand : n===3 ? solidBrand : ('Мерседес '+n);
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
  window.__p28Fixture={trucks:state.trucks,logs:state.logs,truckStatus:state.truckStatus};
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
  renderReport();
  return {trucks:state.trucks.length, logs:state.logs.length,
    maxPerTruck:Math.max(...state.trucks.map(t=>state.logs.filter(l=>l.truckId===t.id).length)),
    archiveTrucks:state.archive.map(a=>new Set(a.logs.map(l=>l.truckId)).size),
    archiveLogs:state.archive.map(a=>a.logs.length),
    brandLens:[longBrand.length, solidBrand.length, window.__p28HugeBrand.length]};
})()"""

# Полная геометрия листа при заданных долях прокрутки. Каждая строка сначала
# прокручивается в видимую часть по вертикали, и только потом меряются
# прямоугольники, непрозрачность, рамки и настоящий hit test.
INSPECT = r"""(opts) => {
  const wrapper = document.querySelector(opts.wrapper);
  if (!wrapper) return {missing: true};
  const alpha = color => {
    const m = String(color || '').match(/rgba?\(([^)]+)\)/);
    if (!m) return 0;
    const parts = m[1].split(',').map(x => parseFloat(x));
    return parts.length > 3 ? parts[3] : 1;
  };
  const rectOf = el => { const r = el.getBoundingClientRect();
    return {l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height}; };
  const box = el => { const r = rectOf(el), cs = getComputedStyle(el);
    return {rect: r, position: cs.position, bg: cs.backgroundColor,
      bgAlpha: alpha(cs.backgroundColor), zIndex: cs.zIndex,
      borderW: ['borderTopWidth','borderRightWidth','borderBottomWidth','borderLeftWidth']
        .map(k => parseFloat(cs[k]) || 0),
      borderS: ['borderTopStyle','borderRightStyle','borderBottomStyle','borderLeftStyle']
        .map(k => cs[k]),
      text: (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 120)}; };
  const hitInfo = el => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const hitTd = hit ? hit.closest('td,th') : null;
    return {hitSelf: !!(hit && (hit === el || el.contains(hit))),
      hitInsideTd: hitTd === el, hitTag: hit ? hit.tagName + '.' + (hit.className || '') : null};
  };
  const centerVertically = row => {
    const chain = [];
    for (let p = row.parentElement; p; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && p.scrollHeight > p.clientHeight + 1) chain.push(p);
    }
    for (const p of chain) {
      const pr = p.getBoundingClientRect(), rr = row.getBoundingClientRect();
      p.scrollTop += (rr.top + rr.height / 2) - (pr.top + pr.height / 2);
    }
    const rr = row.getBoundingClientRect();
    const se = document.scrollingElement || document.documentElement;
    if (se && se.scrollHeight > se.clientHeight + 1) {
      window.scrollBy(0, (rr.top + rr.height / 2) - window.innerHeight / 2);
    }
  };
  const scrollAncestorsTop = node => {
    for (let p = node.parentElement; p; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (cs.overflowY === 'auto' || cs.overflowY === 'scroll') p.scrollTop = 0;
    }
    window.scrollTo(0, 0);
  };
  const table = wrapper.querySelector('.paper-table');
  if (!table) return {missingTable: true};
  const headerRow = table.querySelector('thead tr');
  const topRows = [...table.querySelectorAll('tbody tr')]
    .filter(tr => !tr.classList.contains('paper-dir-divider') && !tr.classList.contains('paper-dir-row'));
  const dirRows = [...table.querySelectorAll('tbody tr.paper-dir-row')];
  const dividerRows = [...table.querySelectorAll('tbody tr.paper-dir-divider')];
  const brandRow = marker => topRows.find(tr => {
    const b = tr.querySelector('.paper-truck-brand');
    return b && (b.textContent || '').trim().indexOf(marker) === 0;
  });
  const rowRefs = [];
  if (topRows.length) {
    rowRefs.push(['top-first', topRows[0]]);
    if (topRows.length > 2) rowRefs.push(['top-middle', topRows[Math.floor(topRows.length / 2)]]);
    if (topRows.length > 1) rowRefs.push(['top-last', topRows[topRows.length - 1]]);
  }
  const solidRow = brandRow('МЕРСЕДЕСБЕНЦАКТРОС');
  if (solidRow) rowRefs.push(['solid-brand', solidRow]);
  const hugeRow = brandRow('САМОСВАЛСАМОСВАЛ');
  if (hugeRow) rowRefs.push(['huge-brand', hugeRow]);
  dirRows.forEach((row, i) => rowRefs.push(['dir-' + i, row]));
  const container = wrapper.querySelector('.paper-report-container');
  const res = {
    scrollWidth: wrapper.scrollWidth, clientWidth: wrapper.clientWidth,
    maxScroll: Math.max(0, wrapper.scrollWidth - wrapper.clientWidth),
    overflow: wrapper.scrollWidth > wrapper.clientWidth + 1,
    zoom: container ? getComputedStyle(container).zoom : null,
    counts: {topRows: topRows.length, dirRows: dirRows.length, dividers: dividerRows.length,
      tripColumns: [...table.querySelectorAll('thead th')].length - 2,
      totalRows: topRows.length + dirRows.length},
    dividers: dividerRows.map(tr => { const td = tr.querySelector('td');
      return {colspan: td ? td.colSpan : 0, position: td ? getComputedStyle(td).position : null,
        width: td ? td.getBoundingClientRect().width : 0, tableWidth: table.getBoundingClientRect().width}; }),
    positions: []
  };
  for (const frac of (opts.fractions || [0, 0.5, 1])) {
    const target = Math.max(0, Math.round(res.maxScroll * frac));
    wrapper.scrollLeft = target;
    const actual = wrapper.scrollLeft;
    scrollAncestorsTop(wrapper);
    const header = {cells: [...headerRow.children].slice(0, 2).map((th, i) => {
      const b = box(th); return {...b, ...hitInfo(th), insideX: b.rect.l >= wrapper.getBoundingClientRect().left - 0.5 && b.rect.r <= wrapper.getBoundingClientRect().right + 0.5,
        insideY: b.rect.t >= -0.5 && b.rect.b <= window.innerHeight + 0.5}; })};
    const rows = [];
    for (const [label, row] of rowRefs) {
      centerVertically(row);
      const wr = wrapper.getBoundingClientRect();
      const cell0 = row.children[0];
      const truck = row.querySelector('td.truck-cell');
      if (!cell0 || !truck) { rows.push({label, missingCells: true}); continue; }
      const m0 = box(cell0), mt = box(truck);
      for (const m of [m0, mt]) {
        m.insideX = m.rect.l >= wr.left - 0.5 && m.rect.r <= wr.right + 0.5;
        m.insideY = m.rect.t >= -0.5 && m.rect.b <= window.innerHeight + 0.5;
        Object.assign(m, hitInfo(m === m0 ? cell0 : truck));
      }
      const tripNums = [...row.querySelectorAll('.paper-trip-num')];
      let lastTrip = null;
      if (tripNums.length) {
        const lastNum = tripNums[tripNums.length - 1];
        const ltd = lastNum.closest('td');
        const ml = box(ltd);
        ml.insideX = ml.rect.l >= wr.left - 0.5 && ml.rect.r <= wr.right + 0.5;
        ml.insideY = ml.rect.t >= -0.5 && ml.rect.b <= window.innerHeight + 0.5;
        Object.assign(ml, hitInfo(ltd));
        const hit = document.elementFromPoint(ml.rect.l + ml.rect.w / 2, ml.rect.t + ml.rect.h / 2);
        lastTrip = {...ml, tripText: lastNum.textContent.trim(),
          rightOfTruck: ml.rect.l >= mt.rect.r - 0.5,
          hitIsLastTd: !!(hit && hit.closest('td') === ltd)};
      }
      const brand = row.querySelector('.paper-truck-brand');
      const plate = row.querySelector('.ru-plate');
      const brandInfo = brand ? (() => { const b = box(brand); b.insideTruck = b.rect.l >= mt.rect.l - 1 && b.rect.r <= mt.rect.r + 1
          && b.rect.t >= mt.rect.t - 1 && b.rect.b <= mt.rect.b + 1;
        b.noClip = brand.scrollWidth <= brand.clientWidth + 1;
        b.noHeightClip = brand.scrollHeight <= brand.clientHeight + 1;
        b.textLen = (brand.textContent || '').trim().length;
        return b; })() : null;
      const plateInfo = plate ? (() => { const b = box(plate); b.insideTruck = b.rect.l >= mt.rect.l - 1 && b.rect.r <= mt.rect.r + 1
          && b.rect.t >= mt.rect.t - 1 && b.rect.b <= mt.rect.b + 1;
        Object.assign(b, hitInfo(plate));
        return b; })() : null;
      const noClip = cell0.scrollWidth <= cell0.clientWidth + 1;
      rows.push({label, cell0: m0, truck: mt, lastTrip, brand: brandInfo, plate: plateInfo,
        rowRect: rectOf(row), noText: (cell0.textContent || '').trim(), noClip,
        truckText: (truck.textContent || '').trim().replace(/\s+/g, ' ')});
    }
    res.positions.push({frac, target, actual, header, rows});
  }
  wrapper.scrollLeft = 0;
  res.returnedLeft = wrapper.scrollLeft;
  res.scrollWidthAfter = wrapper.scrollWidth;
  wrapper.scrollBy({left: 60, behavior: 'instant'});
  res.scrollByWorks = wrapper.scrollLeft > 0;
  wrapper.scrollLeft = 0;
  return res;
}"""

# Позиция для попиксельной проверки отрисованных границ: скролл на долю,
# нужная строка (или шапка) в видимой части окна и прямоугольники в координатах
# страницы. Никаких жёстких координат: всё берётся из актуальной геометрии.
PIXEL_POS = r"""(opts) => {
  const wrapper = document.querySelector(opts.wrapper);
  if (!wrapper) return {missing: true};
  const table = wrapper.querySelector('.paper-table');
  if (!table) return {missingTable: true};
  const rectOf = el => { const r = el.getBoundingClientRect();
    return {l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height}; };
  const centerVertically = row => {
    const chain = [];
    for (let p = row.parentElement; p; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && p.scrollHeight > p.clientHeight + 1) chain.push(p);
    }
    for (const p of chain) {
      const pr = p.getBoundingClientRect(), rr = row.getBoundingClientRect();
      p.scrollTop += (rr.top + rr.height / 2) - (pr.top + pr.height / 2);
    }
    const rr = row.getBoundingClientRect();
    const se = document.scrollingElement || document.documentElement;
    if (se && se.scrollHeight > se.clientHeight + 1) {
      window.scrollBy(0, (rr.top + rr.height / 2) - window.innerHeight / 2);
    }
  };
  const scrollAncestorsTop = node => {
    for (let p = node.parentElement; p; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (cs.overflowY === 'auto' || cs.overflowY === 'scroll') p.scrollTop = 0;
    }
    window.scrollTo(0, 0);
  };
  const headerRow = table.querySelector('thead tr');
  const topRows = [...table.querySelectorAll('tbody tr')]
    .filter(tr => !tr.classList.contains('paper-dir-divider') && !tr.classList.contains('paper-dir-row'));
  const dirRows = [...table.querySelectorAll('tbody tr.paper-dir-row')];
  const brandRow = marker => topRows.find(tr => {
    const b = tr.querySelector('.paper-truck-brand');
    return b && (b.textContent || '').trim().indexOf(marker) === 0;
  });
  const max = Math.max(0, wrapper.scrollWidth - wrapper.clientWidth);
  wrapper.scrollLeft = Math.round(max * opts.frac);
  let cells, rowRect;
  if (opts.row === 'header') {
    scrollAncestorsTop(wrapper);
    const hr = headerRow.getBoundingClientRect();
    if (hr.top < 0 || hr.bottom > window.innerHeight) window.scrollBy(0, hr.top - 80);
    cells = [...headerRow.children].slice(0, 3);
    rowRect = rectOf(headerRow);
  } else {
    let row = null;
    if (opts.row === 'top-first') row = topRows[0];
    else if (opts.row === 'top-middle') row = topRows[Math.floor(topRows.length / 2)];
    else if (opts.row === 'top-last') row = topRows[topRows.length - 1];
    else if (opts.row === 'solid-brand') row = brandRow('МЕРСЕДЕСБЕНЦАКТРОС');
    else if (opts.row === 'huge-brand') row = brandRow('САМОСВАЛСАМОСВАЛ');
    else if (/^dir-(\d+)$/.test(opts.row)) row = dirRows[Number(opts.row.split('-')[1])];
    if (!row) return {missingRow: opts.row};
    centerVertically(row);
    const truck = row.querySelector('td.truck-cell');
    cells = [row.children[0], truck, truck ? truck.nextElementSibling : null].filter(Boolean);
    rowRect = rectOf(row);
  }
  const wr = rectOf(wrapper);
  const cellRects = cells.map(rectOf);
  const top = Math.min(rowRect.t, ...cellRects.map(c => c.t));
  const bottom = Math.max(rowRect.b, ...cellRects.map(c => c.b));
  const clip = {
    x: Math.max(0, Math.floor(wr.l)),
    y: Math.max(0, Math.floor(top - 4)),
    r: Math.min(window.innerWidth, Math.ceil(wr.r)),
    b: Math.min(window.innerHeight, Math.ceil(bottom + 4))
  };
  return {wrapper: wr, row: rowRect, cells: cellRects, scrollLeft: wrapper.scrollLeft, max,
    clip: {x: clip.x, y: clip.y, width: Math.max(0, clip.r - clip.x), height: Math.max(0, clip.b - clip.y)}};
}"""

# Проверка прокрутки колесом/жестом: положение действительно меняется.
WHEEL_PROBE = r"""() => {
  const wrapper = document.querySelector('#paperReportWrapper .paper-scroll-wrapper');
  const r = wrapper.getBoundingClientRect();
  return {x: r.left + r.width / 2, y: Math.max(10, r.top + 30), before: wrapper.scrollLeft};
}"""

ARCHIVE_SCROLL = r"""() => {
  const w = document.querySelector('#modalArchiveBody .paper-scroll-wrapper');
  if (!w) return null;
  const total = document.querySelector('#modalArchiveBody .paper-total-info');
  return {left: w.scrollLeft, max: Math.max(0, w.scrollWidth - w.clientWidth),
    scrollWidth: w.scrollWidth, clientWidth: w.clientWidth,
    overflow: w.scrollWidth > w.clientWidth + 1,
    gai: typeof viewingArchiveGAITable !== 'undefined' ? !!viewingArchiveGAITable : null,
    total: total ? (total.textContent || '').replace(/\s+/g, ' ').trim() : '',
    wrapper: !!w, material: [...document.querySelectorAll('#modalArchiveBody .paper-direction-line')]
      .map(x => (x.textContent || '').replace(/\s+/g, ' ').trim()).join(' | '),
    title: (document.getElementById('modalArchiveTitle') || {}).textContent || ''};
}"""

VIEWER_INFO = r"""() => {
  const dlg = document.querySelector('#summary-sheet-dialog');
  if (!dlg) return null;
  const stage = dlg.querySelector('.sheet-stage');
  const page = dlg.querySelector('.sheet-page');
  const sr = stage.getBoundingClientRect(), pr = page.getBoundingClientRect();
  const truck = page.querySelector('tbody tr td.truck-cell');
  const firstTrip = page.querySelector('tbody tr .paper-trip-num');
  const trips = [...page.querySelectorAll('tbody tr:first-child .paper-trip-num')];
  const lastTrip = trips.length ? trips[trips.length - 1].closest('td') : null;
  const tr = truck ? truck.getBoundingClientRect() : null;
  const lr = lastTrip ? lastTrip.getBoundingClientRect() : null;
  const inside = r => !!r && r.left >= sr.left - 1 && r.right <= sr.right + 1 && r.top >= sr.top - 1 && r.bottom <= sr.bottom + 1;
  return {
    scaleLabel: (dlg.querySelector('.sheet-scale') || {}).textContent || '',
    transform: page.style.transform,
    pageRect: {l: pr.left, t: pr.top, r: pr.right, b: pr.bottom, w: pr.width, h: pr.height},
    stageRect: {l: sr.left, t: sr.top, r: sr.right, b: sr.bottom, w: sr.width, h: sr.height},
    truckText: truck ? truck.textContent.replace(/\s+/g, ' ').trim() : '',
    lastTripText: lastTrip ? lastTrip.textContent.replace(/\s+/g, ' ').trim() : '',
    truckInside: inside(tr), lastTripInside: inside(lr),
    truckRect: tr ? {l: tr.left, t: tr.top, r: tr.right, b: tr.bottom} : null,
    lastTripRect: lr ? {l: lr.left, t: lr.top, r: lr.right, b: lr.bottom} : null,
    truckPosition: truck ? getComputedStyle(truck).position : null,
    bodyOverflow: document.body.style.overflow,
    scrollWrappersInViewer: page.querySelectorAll('.paper-scroll-wrapper').length,
    tripsInRow: trips.length
  };
}"""

EXPORT_INFO = r"""() => ({
  captured: window.__lastSave || null,
  blobUrls: window.__blobUrlCount || 0
})"""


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

    # core.js — конкатенация core/*.js по modules.json, как в сборке.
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
          % (rules_mode, rules_page.verify(html, "paper-sticky-truck")))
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
    w, h = struct.unpack(">II", data[16:24])
    return w, h


def check(failures, name, ok, message=""):
    if not ok:
        failures.append(name + (": " + message if message else ""))


def _neutral_dark(px, limit=210, spread=28):
    return max(px) < limit and (max(px) - min(px)) <= spread


def _magenta(px):
    """Пиксель с пурпурным оттенком: метка текста колонок рейсов в пробе утечки."""
    return px[0] - px[1] > 40 and px[2] - px[1] > 40


# Проба утечки: текст колонок рейсов временно пурпурный. Синий цвет законен и
# у номера в столбце «№», и у объёма в столбце машины, поэтому «синие пиксели»
# не отличить от собственного текста; пурпурного же в закреплённых столбцах
# быть не может. Класс вешается на обёртку только на время замера.
BLEED_PROBE_CSS = (
    ".p28-bleed-probe tbody td:not(:first-child):not(.truck-cell),"
    ".p28-bleed-probe tbody td:not(:first-child):not(.truck-cell) *,"
    ".p28-bleed-probe thead th:nth-child(n+3) { color: #ff00ff !important; }"
    # Собственный текст закреплённых столбцов на время пробы прозрачен:
    # иначе субпиксельное сглаживание синих букв само даёт пурпурные края.
    ".p28-bleed-probe tbody td:first-child,"
    ".p28-bleed-probe tbody td.truck-cell,"
    ".p28-bleed-probe tbody td:first-child *,"
    ".p28-bleed-probe tbody td.truck-cell * { color: transparent !important; }"
)


def analyze_boundary_image(img, geom, boundary_x, y0, y1, clip_x, clip_y):
    """Доля строк с тёмной нейтральной линией у границы."""
    px = img.load()
    w, h = img.size
    bx_f = boundary_x - clip_x
    b0 = int(math.floor(bx_f))
    dark_hits = 0
    total = 0
    for y in range(max(0, y0), min(h, y1)):
        total += 1
        found = False
        for x in range(b0 - 2, b0 + 2):
            if 0 <= x < w and _neutral_dark(px[x, y]):
                found = True
        if found:
            dark_hits += 1
    return dark_hits / total if total else 0.0


def count_magenta(img, x0, x1, y0, y1):
    """Число пурпурных пикселей в прямоугольнике (координаты обрезанного снимка)."""
    px = img.load()
    w, h = img.size
    hits = 0
    for y in range(max(0, y0), min(h, y1)):
        for x in range(max(0, x0), min(w, x1)):
            if _magenta(px[x, y]):
                hits += 1
    return hits


def wait_two_raf(page):
    """Ждёт два кадра отрисовки, не меняя прокрутку и данные."""
    page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r())))")


def check_rendered_borders(page, failures, prefix, wrapper, rows, fractions, shots=None, shot_tag=None):
    """Попиксельная проверка отрисованных вертикальных границ №|самосвал и самосвал|рейсы."""
    for frac in fractions:
        for row_label in rows:
            tag = "%s/граница-пиксели/@%s/%s" % (prefix, frac, row_label)
            geom = page.evaluate(PIXEL_POS, {"wrapper": wrapper, "frac": frac, "row": row_label})
            if not geom or geom.get("missing") or geom.get("missingTable"):
                failures.append(tag + ": нет обёртки/таблицы")
                continue
            if geom.get("missingRow"):
                failures.append(tag + ": не найдена строка")
                continue
            clip = geom["clip"]
            if clip["width"] < 20 or clip["height"] < 6:
                failures.append(tag + ": слишком маленький фрагмент %r" % (clip,))
                continue
            if geom["max"] > 0 and frac > 0:
                target = round(geom["max"] * frac)
                check(failures, tag + "/прокрутка", abs(geom["scrollLeft"] - target) <= 1,
                      "scrollLeft=%r target=%r" % (geom["scrollLeft"], target))
            # Снимок всего видимого окна и обрезка по геометрии в координатах
            # окна (getBoundingClientRect), без догадок о системе координат clip.
            wait_two_raf(page)
            full = Image.open(io.BytesIO(page.screenshot())).convert("RGB")
            img = full.crop((clip["x"], clip["y"],
                             clip["x"] + clip["width"], clip["y"] + clip["height"]))
            if shots is not None and shot_tag and frac == 1 and row_label in ("top-first", "solid-brand", "huge-brand"):
                img.save(str(shots / ("%s-%s-%s.png" % (shot_tag, row_label, str(frac).replace(".", "_")))))
            cells = geom["cells"]
            if len(cells) < 3:
                failures.append(tag + ": нет трёх клеток (№, самосвал, рейс)")
                continue
            y0 = int(round(geom["row"]["t"] - clip["y"])) + 3
            y1 = int(round(geom["row"]["b"] - clip["y"])) - 3
            if y1 - y0 < 2:
                failures.append(tag + ": строка слишком низкая для проверки (%r)" % (geom["row"]["h"],))
                continue
            for bi, bname in ((0, "№|самосвал"), (1, "самосвал|рейсы")):
                bx = cells[bi]["r"]
                frac_dark = analyze_boundary_image(img, geom, bx, y0, y1, clip["x"], clip["y"])
                check(failures, tag + "/" + bname + "-линия",
                      frac_dark >= 0.95,
                      "доля тёмных строк %.2f, x=%.1f, клип=%r, строка=%r, прокрутка=%r"
                      % (frac_dark, bx, clip, geom.get("row"), geom.get("scrollLeft")))
            # Проба утечки: в закреплённых столбцах (№ и самосвал, левее второй
            # границы) пурпурных пикселей быть не должно; в колонках рейсов
            # справа от границы они обязаны быть — иначе проба не сработала.
            page.evaluate("(sel) => { const w = document.querySelector(sel);"
                          " if (w) w.classList.add('p28-bleed-probe'); }", wrapper)
            wait_two_raf(page)
            probe_full = Image.open(io.BytesIO(page.screenshot())).convert("RGB")
            page.evaluate("(sel) => { const w = document.querySelector(sel);"
                          " if (w) w.classList.remove('p28-bleed-probe'); }", wrapper)
            probe_img = probe_full.crop((clip["x"], clip["y"],
                                         clip["x"] + clip["width"], clip["y"] + clip["height"]))
            sticky_x0 = int(math.floor(cells[0]["l"] - clip["x"]))
            sticky_x1 = int(math.floor(cells[1]["r"] - clip["x"])) - 2
            trip_x0 = int(math.floor(cells[1]["r"] - clip["x"])) + 2
            leak = count_magenta(probe_img, sticky_x0, sticky_x1, y0, y1)
            probe_hits = count_magenta(probe_img, trip_x0, clip["width"], y0, y1)
            check(failures, tag + "/без-просвета", leak == 0,
                  "пурпурных пикселей чужого текста в закреплённых столбцах: %d" % leak)
            check(failures, tag + "/проба-красит-рейсы", probe_hits > 0,
                  "проба не окрасила колонки рейсов (x=%d..%d)" % (trip_x0, clip["width"]))


def reset_mobile_scale(page):
    """Сбрасывает масштаб мобильной страницы после set_viewport_size.

    В is_mobile-контексте Chromium иногда оставляет увеличенный layout viewport
    (innerWidth больше ширины экрана) после смены размера окна. Сброс масштаба
    штатным способом возвращает страницу к ширине экрана.
    """
    page.set_viewport_size({"width": 1, "height": 1})
    page.wait_for_timeout(50)
    page.evaluate("() => { window.scrollTo(0, 0); }")
    page.wait_for_timeout(50)


def row_widths(data, label="solid-brand"):
    """Ширины закреплённой ячейки машины и последнего рейса на максимуме прокрутки."""
    if not data or not data.get("positions"):
        return None
    right = data["positions"][-1]
    row = next((r for r in right.get("rows", []) if r.get("label") == label), None)
    if not row or not row.get("truck") or not row.get("lastTrip"):
        return None
    tr = row["truck"]["rect"]
    lt = row["lastTrip"]["rect"]
    out = {"truck": {"l": tr["l"], "r": tr["r"], "w": tr["w"]},
           "lastTrip": {"l": lt["l"], "r": lt["r"], "w": lt["w"]},
           "scrollLeft": right.get("actual"), "maxScroll": data.get("maxScroll"),
           "scrollWidth": data.get("scrollWidth"), "clientWidth": data.get("clientWidth")}
    if row.get("brand"):
        br = row["brand"]["rect"]
        out["brand"] = {"w": br["w"], "h": br["h"], "lines_h": br["h"]}
    if row.get("plate"):
        pr = row["plate"]["rect"]
        out["plate"] = {"l": pr["l"], "r": pr["r"], "w": pr["w"], "h": pr["h"]}
    return out


def inspect_surface(failures, prefix, data, fractions=(0, 0.5, 1), expect_overflow=True,
                    require_last_trip_at_right=True, expect_trips=20,
                    expect_last_trip_text="20"):
    if not data or data.get("missing"):
        failures.append(prefix + ": нет .paper-scroll-wrapper")
        return
    if data.get("missingTable"):
        failures.append(prefix + ": нет .paper-table")
        return
    check(failures, prefix + "/overflow", data["overflow"] == expect_overflow,
          "overflow=%r scrollWidth=%r clientWidth=%r" % (data["overflow"], data["scrollWidth"], data["clientWidth"]))
    if expect_overflow:
        check(failures, prefix + "/maxScroll", data["maxScroll"] > 0, "maxScroll=%r" % data["maxScroll"])
    else:
        check(failures, prefix + "/no-overflow", data["scrollWidth"] <= data["clientWidth"] + 1,
              "scrollWidth=%r clientWidth=%r" % (data["scrollWidth"], data["clientWidth"]))
    check(failures, prefix + "/trip-columns", data["counts"]["tripColumns"] == expect_trips,
          "колонок рейсов %r" % data["counts"]["tripColumns"])
    for div in data["dividers"]:
        check(failures, prefix + "/divider-not-sticky", div["position"] != "sticky" and div["colspan"] >= 2,
              "position=%r colspan=%r" % (div["position"], div["colspan"]))
    check(failures, prefix + "/returned-left", data["returnedLeft"] == 0, "scrollLeft=%r" % data["returnedLeft"])
    if expect_overflow:
        check(failures, prefix + "/scrollBy", data["scrollByWorks"], "scrollBy не изменил scrollLeft")
    else:
        check(failures, prefix + "/scrollBy-stays-zero", not data["scrollByWorks"],
              "scrollLeft изменился без переполнения")
    check(failures, prefix + "/scrollWidth-stable", data["scrollWidthAfter"] == data["scrollWidth"],
          "до %r после %r" % (data["scrollWidth"], data["scrollWidthAfter"]))

    for pos in data["positions"]:
        frac = pos["frac"]
        tag = "%s/@%s" % (prefix, frac)
        if expect_overflow:
            check(failures, tag + "/scroll-position", abs(pos["actual"] - pos["target"]) <= 1,
                  "target=%r actual=%r" % (pos["target"], pos["actual"]))
        for i, th in enumerate(pos["header"]["cells"]):
            label = tag + "/header-%d" % i
            check(failures, label + "/insideX", th["insideX"], "rect=%r" % (th["rect"],))
            check(failures, label + "/insideY", th["insideY"], "rect=%r" % (th["rect"],))
            check(failures, label + "/hit", th["hitSelf"], "hit=%r" % (th["hitTag"],))
            check(failures, label + "/opaque", th["bgAlpha"] >= 0.99, "bg=%r" % (th["bg"],))
            # Рамки в separate-режиме рисует сама клетка: у первой шапки все
            # четыре стороны, у второй — верх/право/низ (слева границу рисует
            # правая рамка первой клетки). Отрисовку проверяет PIXEL_POS.
            sides = (0, 1, 2, 3) if i == 0 else (0, 1, 2)
            check(failures, label + "/border",
                  all(th["borderW"][k] > 0 for k in sides)
                  and all(th["borderS"][k] not in ("none", "hidden") for k in sides),
                  "w=%r s=%r" % (th["borderW"], th["borderS"]))
            if expect_overflow:
                check(failures, label + "/sticky", th["position"] == "sticky", "position=%r" % (th["position"],))
        rows = pos["rows"]
        if not rows:
            failures.append(tag + ": нет строк для проверки")
            continue
        first_row = rows[0]
        if not first_row.get("missingCells"):
            for hi, key in enumerate(("cell0", "truck")):
                hth = pos["header"]["cells"][hi]
                check(failures, tag + "/header-aligned-%d" % hi,
                      abs(hth["rect"]["l"] - first_row[key]["rect"]["l"]) <= 1.5,
                      "th.l=%r td.l=%r" % (hth["rect"]["l"], first_row[key]["rect"]["l"]))
        for row in rows:
            label = tag + "/" + row["label"]
            if row.get("missingCells"):
                failures.append(label + ": нет ячеек №/самосвала")
                continue
            m0, mt = row["cell0"], row["truck"]
            for nm, m in (("no", m0), ("truck", mt)):
                check(failures, label + "/" + nm + "/insideX", m["insideX"], "rect=%r" % (m["rect"],))
                check(failures, label + "/" + nm + "/insideY", m["insideY"], "rect=%r" % (m["rect"],))
                check(failures, label + "/" + nm + "/hit", m["hitSelf"], "hit=%r" % (m["hitTag"],))
                check(failures, label + "/" + nm + "/opaque", m["bgAlpha"] >= 0.99, "bg=%r" % (m["bg"],))
                sides = (1, 2, 3) if nm == "no" else (1, 2)
                check(failures, label + "/" + nm + "/border",
                      all(m["borderW"][k] > 0 for k in sides)
                      and all(m["borderS"][k] not in ("none", "hidden") for k in sides),
                      "w=%r s=%r" % (m["borderW"], m["borderS"]))
                if expect_overflow:
                    check(failures, label + "/" + nm + "/sticky", m["position"] == "sticky",
                          "position=%r" % (m["position"],))
            check(failures, label + "/no-text-clip", row.get("noClip") is True,
                  "номер %r обрезан в ячейке" % (row.get("noText"),))
            check(failures, label + "/columns-no-overlap", m0["rect"]["r"] <= mt["rect"]["l"] + 0.5,
                  "no.r=%r truck.l=%r" % (m0["rect"]["r"], mt["rect"]["l"]))
            check(failures, label + "/truck-text", len(row["truckText"]) > 0, "пустой текст машины")
            if row.get("brand"):
                check(failures, label + "/brand-inside", row["brand"]["insideTruck"],
                      "brand=%r truck=%r" % (row["brand"]["rect"], mt["rect"]))
                check(failures, label + "/brand-no-clip", row["brand"]["noClip"],
                      "brand %r" % (row["brand"],))
                check(failures, label + "/brand-no-height-clip", row["brand"].get("noHeightClip") is True,
                      "brand %r" % (row["brand"],))
            if row.get("plate"):
                check(failures, label + "/plate-inside", row["plate"]["insideTruck"],
                      "plate=%r truck=%r" % (row["plate"]["rect"], mt["rect"]))
                check(failures, label + "/plate-hit", row["plate"]["hitSelf"],
                      "hit=%r" % (row["plate"]["hitTag"],))
            if require_last_trip_at_right and frac == (1 if expect_overflow else 0):
                lt = row.get("lastTrip")
                if not lt:
                    failures.append(label + ": нет последнего рейса")
                else:
                    check(failures, label + "/last-trip-insideX", lt["insideX"], "rect=%r" % (lt["rect"],))
                    check(failures, label + "/last-trip-insideY", lt["insideY"], "rect=%r" % (lt["rect"],))
                    check(failures, label + "/last-trip-right-of-truck", lt["rightOfTruck"],
                          "last.l=%r truck.r=%r" % (lt["rect"]["l"], mt["rect"]["r"]))
                    check(failures, label + "/last-trip-hit", lt["hitIsLastTd"],
                          "hit=%r" % (lt["hitTag"],))
                    check(failures, label + "/last-trip-text", lt["tripText"] == expect_last_trip_text,
                          "tripText=%r" % (lt["tripText"],))


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--source", action="store_true", help="подставить исходники пункта (по умолчанию)")
    parser.add_argument("--built", action="store_true", help="собранная страница как есть")
    parser.add_argument("--from", dest="from_dir", default=None,
                        help="каталог копии дерева для RED (как --source, но из копии)")
    parser.add_argument("--headed", action="store_true", help="видимое окно (только DISPLAY=:99)")
    parser.add_argument("--headless", action="store_true", help="без окна (в CI по умолчанию)")
    parser.add_argument("--chromium", default=None, help="путь к исполняемому файлу Chromium")
    parser.add_argument("--shots", default=None, help="каталог для снимков запуска")
    args = parser.parse_args()

    if args.built and (args.source or args.from_dir):
        raise SystemExit("--built несовместим с --source/--from")
    use_source = not args.built
    ci = (os.environ.get("CI", "").lower() in ("1", "true")
          or os.environ.get("GITHUB_ACTIONS", "").lower() in ("1", "true"))
    headless = True if ci else False
    if args.headed:
        headless = False
    if args.headless:
        headless = True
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

    try:
        with sync_playwright() as play:
            # Песочница включена явно и всегда; окно только :99 или headless в CI.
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

                fixture = page.evaluate(FIXTURE)
                page.evaluate("""(css) => {
                  const s = document.createElement('style');
                  s.id = 'p28BleedProbe';
                  s.textContent = css;
                  document.head.appendChild(s);
                }""", BLEED_PROBE_CSS)
                print("ФИКСТУРА:", json.dumps(fixture, ensure_ascii=False))
                check(failures, "фикстура/машин", fixture["trucks"] <= 30, repr(fixture["trucks"]))
                check(failures, "фикстура/рейсов-на-машину", fixture["maxPerTruck"] <= 20,
                      repr(fixture["maxPerTruck"]))
                check(failures, "фикстура/всего-рейсов", fixture["logs"] <= 30 * 20, repr(fixture["logs"]))
                check(failures, "фикстура/архив-машин", all(n <= 30 for n in fixture["archiveTrucks"]),
                      repr(fixture["archiveTrucks"]))
                check(failures, "фикстура/архив-рейсов", all(n <= 30 * 20 for n in fixture["archiveLogs"]),
                      repr(fixture["archiveLogs"]))
                check(failures, "фикстура/марки-20-20-150", fixture.get("brandLens") == [20, 20, 150],
                      repr(fixture.get("brandLens")))
                page.wait_for_timeout(400)

                # --- Сводка обычная 393×852 ---
                data = page.evaluate(INSPECT, {"wrapper": "#paperReportWrapper .paper-scroll-wrapper",
                                               "fractions": [0, 0.5, 1]})
                measured["summary_regular"] = {k: data.get(k) for k in
                    ("scrollWidth", "clientWidth", "maxScroll", "overflow", "zoom", "counts", "dividers")}
                inspect_surface(failures, "сводка", data, expect_overflow=True)
                measured["summary_regular_widths"] = row_widths(data)
                if data.get("counts"):
                    check(failures, "сводка/строк-направлений", data["counts"]["dirRows"] == 2,
                          "dirRows=%r" % data["counts"]["dirRows"])
                    check(failures, "сводка/строк-всего", data["counts"]["totalRows"] == 29,
                          "totalRows=%r" % data["counts"]["totalRows"])
                # Длинная марка в первой строке: госномер и название видны вместе с рейсом 20.
                if data.get("positions"):
                    right = data["positions"][-1]
                    first = next((r for r in right["rows"] if r["label"] == "top-first"), None)
                    if first and first.get("brand") and first.get("plate"):
                        check(failures, "сводка/длинная-марка",
                              "Мерседес-Бенц Актрос" in first["brand"]["text"],
                              repr(first["brand"]["text"]))
                        check(failures, "сводка/знак-длинной-марки",
                              "а101вс777" in first["plate"]["text"].lower().replace(" ", ""),
                              repr(first["plate"]["text"]))
                    else:
                        failures.append("сводка: нет строки с длинной маркой/знаком")

                # Отрисованные границы (пиксели, не computed border): №|самосвал
                # и самосвал|рейсы на начале, середине и краю, в шапке и строках.
                check_rendered_borders(page, failures, "сводка", "#paperReportWrapper .paper-scroll-wrapper",
                                       ("header", "top-first", "top-middle", "top-last",
                                        "solid-brand", "dir-0"),
                                       (0, 0.5, 1), shots=shots, shot_tag="граница-сводка")

                # Реальная прокрутка колесом: липкие столбцы не блокируют её.
                probe = page.evaluate(WHEEL_PROBE)
                page.mouse.move(probe["x"], probe["y"])
                page.mouse.wheel(120, 0)
                page.wait_for_timeout(200)
                after_wheel = page.evaluate(
                    "() => document.querySelector('#paperReportWrapper .paper-scroll-wrapper').scrollLeft")
                check(failures, "сводка/колесо-прокрутка", after_wheel > 0,
                      "scrollLeft после wheel=%r" % after_wheel)
                page.evaluate("() => { document.querySelector('#paperReportWrapper .paper-scroll-wrapper').scrollLeft = 0; }")

                # --- Сводка ГАИ ---
                page.evaluate("() => { showGAITable = true; renderReport(); }")
                page.wait_for_timeout(300)
                gai = page.evaluate(INSPECT, {"wrapper": "#gaiReportWrapper .paper-scroll-wrapper",
                                              "fractions": [0, 0.5, 1]})
                measured["summary_gai"] = {k: gai.get(k) for k in
                    ("scrollWidth", "clientWidth", "maxScroll", "overflow", "zoom", "counts", "dividers")}
                inspect_surface(failures, "гаи", gai, expect_overflow=True)
                if gai.get("counts"):
                    check(failures, "гаи/строк", gai["counts"]["totalRows"] == 1,
                          "totalRows=%r" % gai["counts"]["totalRows"])
                check_rendered_borders(page, failures, "гаи", "#gaiReportWrapper .paper-scroll-wrapper",
                                       ("header", "top-first"), (0, 0.5, 1))
                page.evaluate("() => { showGAITable = false; renderReport(); }")
                page.wait_for_timeout(300)

                # --- Ширины 320/360/393/430 и планшет (без переполнения) ---
                for width, height in ((320, 568), (360, 640), (393, 852), (430, 932)):
                    page.set_viewport_size({"width": width, "height": height})
                    page.wait_for_timeout(150)
                    wdata = page.evaluate(INSPECT, {"wrapper": "#paperReportWrapper .paper-scroll-wrapper",
                                                    "fractions": [0, 0.5, 1]})
                    check(failures, "ширина-%d/overflow" % width, wdata.get("overflow") is True,
                          "overflow=%r" % wdata.get("overflow"))
                    if wdata.get("overflow"):
                        inspect_surface(failures, "ширина-%d" % width, wdata, expect_overflow=True)
                    doc_overflow = page.evaluate(
                        "() => document.documentElement.scrollWidth - document.documentElement.clientWidth")
                    check(failures, "ширина-%d/страница-без-горизонтали" % width, doc_overflow <= 1,
                          "overflow=%r" % doc_overflow)
                    if width == 320:
                        check_rendered_borders(page, failures, "ширина-320",
                                               "#paperReportWrapper .paper-scroll-wrapper",
                                               ("header", "top-first", "solid-brand"),
                                               (0, 1))
                        if shots:
                            page.evaluate("""() => {
                              const w = document.querySelector('#paperReportWrapper .paper-scroll-wrapper');
                              w.scrollLeft = w.scrollWidth - w.clientWidth;
                              w.scrollIntoView({block: 'start'});
                            }""")
                            page.wait_for_timeout(150)
                            page.screenshot(path=str(shots / "summary-320-right.png"), full_page=False)
                            page.evaluate("() => { document.querySelector('#paperReportWrapper .paper-scroll-wrapper').scrollLeft = 0; }")

                # --- Архив на 320: узкий экран и широкая марка (замечание о ширине) ---
                page.set_viewport_size({"width": 320, "height": 568})
                page.wait_for_timeout(150)
                page.evaluate("() => openArchiveModal('a1')")
                page.wait_for_timeout(400)
                arch320 = page.evaluate(INSPECT, {"wrapper": "#modalArchiveBody .paper-scroll-wrapper",
                                                  "fractions": [0, 0.5, 1]})
                measured["archive_320"] = {k: arch320.get(k) for k in
                    ("scrollWidth", "clientWidth", "maxScroll", "overflow", "zoom", "counts")}
                inspect_surface(failures, "архив-320", arch320, expect_overflow=True)
                measured["archive_320_widths"] = row_widths(arch320)
                check_rendered_borders(page, failures, "архив-320",
                                       "#modalArchiveBody .paper-scroll-wrapper",
                                       ("header", "top-first", "solid-brand"),
                                       (0, 1), shots=shots, shot_tag="граница-архив-320")
                if shots:
                    page.evaluate("""() => {
                      const w = document.querySelector('#modalArchiveBody .paper-scroll-wrapper');
                      w.scrollLeft = w.scrollWidth - w.clientWidth;
                    }""")
                    page.wait_for_timeout(150)
                    page.screenshot(path=str(shots / "archive-320-right.png"), full_page=False)
                page.evaluate("() => closeArchiveModal()")
                page.wait_for_timeout(200)

                # --- Риск ширины: законная марка 150 символов (предел сервера) ---
                # В форме shell.html maxlength нет. Такая марка не должна
                # раздувать закреплённую ячейку, закрывать 20-й рейс или
                # вытеснять госномер; перенос разрешён, обрезка — нет.
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(200)
                # Живой журнал рейсов ниже листа — не часть п.28: с законной
                # маркой в 150 символов его строки сами раздвигают страницу и
                # в мобильном окне Chromium растягивает область раскладки
                # (innerWidth 1572 при экране 393), искажая замеры листа.
                # Прячем журнал на время сценария и возвращаем после.
                page.evaluate("""() => {
                  const huge = window.__p28HugeBrand;
                  const logs = document.getElementById('logsContainer');
                  if (logs) { logs.dataset.p28Display = logs.style.display; logs.style.display = 'none'; }
                  state.trucks.find(t => t.id === 't4').brand = huge;
                  state.logs.forEach(l => { if (l.truckId === 't4') l.truckName = huge + ' а104вс777'; });
                  // Архив печатает сохранённое имя из записи смены.
                  state.archive.forEach(a => a.logs.forEach(l => {
                    if (l.truckId === 't4') l.truckName = huge + ' а104вс777';
                  }));
                  renderReport();
                }""")
                page.wait_for_timeout(300)
                for width, height in ((393, 852), (320, 568)):
                    page.set_viewport_size({"width": width, "height": height})
                    page.wait_for_timeout(200)
                    hdata = page.evaluate(INSPECT, {"wrapper": "#paperReportWrapper .paper-scroll-wrapper",
                                                    "fractions": [0, 0.5, 1]})
                    measured["huge_brand_%d" % width] = {k: hdata.get(k) for k in
                        ("scrollWidth", "clientWidth", "maxScroll", "overflow", "zoom", "counts")}
                    inspect_surface(failures, "марка-150/%d" % width, hdata, expect_overflow=True)
                    measured["huge_brand_%d_widths" % width] = row_widths(hdata, "huge-brand")
                    hdoc_info = page.evaluate("""() => {
                      const out = [];
                      for (const el of document.querySelectorAll('body *')) {
                        const r = el.getBoundingClientRect();
                        if (r.width > 0 && (r.right > window.innerWidth + 2 || r.left < -2)) {
                          out.push([el.tagName + '.' + String(el.className || '').slice(0, 30),
                            Math.round(r.left), Math.round(r.right), Math.round(r.width)]);
                        }
                      }
                      const wr = document.querySelector('#paperReportWrapper .paper-scroll-wrapper');
                      const wrr = wr ? wr.getBoundingClientRect() : null;
                      const res = {overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
                        inner: [window.innerWidth, window.innerHeight],
                        doc: [document.documentElement.scrollWidth, document.documentElement.clientWidth],
                        wrapper: wrr ? [wrr.left, wrr.right, wrr.width] : null,
                        wide: out.slice(0, 12)};
                      return res;
                    }""")
                    measured["huge_brand_%d_doc" % width] = hdoc_info
                    hdoc = hdoc_info["overflow"]
                    wr = hdoc_info.get("wrapper")
                    check(failures, "марка-150/%d/страница-без-горизонтали" % width,
                          hdoc <= 1 and bool(wr) and wr[1] <= hdoc_info["inner"][0] + 1,
                          "overflow=%r info=%r" % (hdoc, hdoc_info))
                    if hdata.get("positions"):
                        right = hdata["positions"][-1]
                        row = next((r for r in right["rows"] if r["label"] == "huge-brand"), None)
                        if row and row.get("brand") and row.get("plate") and row.get("truck"):
                            check(failures, "марка-150/%d/видна-целиком" % width,
                                  row["brand"]["noClip"] and row["brand"].get("noHeightClip")
                                  and row["brand"]["insideTruck"]
                                  and row["brand"].get("textLen", 0) >= 150,
                                  "brand=%r" % (row["brand"],))
                            check(failures, "марка-150/%d/ячейка-не-закрывает-рейс" % width,
                                  row["truck"]["rect"]["r"] < row["lastTrip"]["rect"]["l"]
                                  and row["truck"]["rect"]["w"] <= 260,
                                  "truck.r=%r w=%r last.l=%r" % (row["truck"]["rect"]["r"],
                                                                 row["truck"]["rect"]["w"],
                                                                 row["lastTrip"]["rect"]["l"]))
                            check(failures, "марка-150/%d/знак-не-вытеснен" % width,
                                  row["plate"]["insideTruck"] and row["plate"]["hitSelf"],
                                  "plate=%r" % (row["plate"],))
                        else:
                            failures.append("марка-150/%d: нет строки с широкой маркой" % width)
                    check_rendered_borders(page, failures, "марка-150/%d" % width,
                                           "#paperReportWrapper .paper-scroll-wrapper",
                                           ("header", "huge-brand", "top-first"), (0, 1),
                                           shots=shots if width == 320 else None,
                                           shot_tag="граница-марка-150")
                    if shots and width == 320:
                        page.evaluate("""() => {
                          const w = document.querySelector('#paperReportWrapper .paper-scroll-wrapper');
                          w.scrollLeft = w.scrollWidth - w.clientWidth;
                          w.scrollIntoView({block: 'start'});
                        }""")
                        page.wait_for_timeout(150)
                        page.screenshot(path=str(shots / "summary-320-huge-right.png"), full_page=False)
                        page.evaluate("() => { document.querySelector('#paperReportWrapper .paper-scroll-wrapper').scrollLeft = 0; }")
                # Архив с широкой маркой на 393.
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(150)
                page.evaluate("() => openArchiveModal('a1')")
                page.wait_for_timeout(400)
                harch = page.evaluate(INSPECT, {"wrapper": "#modalArchiveBody .paper-scroll-wrapper",
                                                "fractions": [0, 0.5, 1]})
                measured["huge_brand_archive"] = {k: harch.get(k) for k in
                    ("scrollWidth", "clientWidth", "maxScroll", "overflow", "zoom", "counts")}
                inspect_surface(failures, "марка-150/архив", harch, expect_overflow=True)
                measured["huge_brand_archive_widths"] = row_widths(harch, "huge-brand")
                if harch.get("positions"):
                    right = harch["positions"][-1]
                    row = next((r for r in right["rows"] if r["label"] == "huge-brand"), None)
                    if row and row.get("brand") and row.get("truck") and row.get("lastTrip"):
                        check(failures, "марка-150/архив/видна-целиком",
                              row["brand"]["noClip"] and row["brand"].get("noHeightClip")
                              and row["brand"]["insideTruck"],
                              "brand=%r" % (row["brand"],))
                        check(failures, "марка-150/архив/ячейка-не-закрывает-рейс",
                              row["truck"]["rect"]["r"] < row["lastTrip"]["rect"]["l"]
                              and row["truck"]["rect"]["w"] <= 260,
                              "truck.r=%r w=%r last.l=%r" % (row["truck"]["rect"]["r"],
                                                             row["truck"]["rect"]["w"],
                                                             row["lastTrip"]["rect"]["l"]))
                    else:
                        failures.append("марка-150/архив: нет строки с широкой маркой")
                check_rendered_borders(page, failures, "марка-150/архив",
                                       "#modalArchiveBody .paper-scroll-wrapper",
                                       ("header", "huge-brand"), (0, 1),
                                       shots=shots, shot_tag="граница-марка-150-архив")
                page.evaluate("() => closeArchiveModal()")
                page.wait_for_timeout(200)
                page.evaluate("""() => {
                  state.trucks.find(t => t.id === 't4').brand = 'Мерседес 4';
                  state.logs.forEach(l => { if (l.truckId === 't4') l.truckName = 'Мерседес 4 а104вс777'; });
                  state.archive.forEach(a => a.logs.forEach(l => {
                    if (l.truckId === 't4') l.truckName = 'Мерседес 4 а104вс777';
                  }));
                  const logs = document.getElementById('logsContainer');
                  if (logs) { logs.style.display = logs.dataset.p28Display || ''; delete logs.dataset.p28Display; }
                  renderReport();
                }""")
                page.wait_for_timeout(300)
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(200)

                # Планшет 1024×768: страница ограничена колонкой 600 px,
                # поэтому лист всё ещё шире обёртки; проверяем ту же геометрию.
                page.set_viewport_size({"width": 1024, "height": 768})
                page.wait_for_timeout(200)
                tdata = page.evaluate(INSPECT, {"wrapper": "#paperReportWrapper .paper-scroll-wrapper",
                                                "fractions": [0, 0.5, 1]})
                measured["tablet"] = {k: tdata.get(k) for k in
                    ("scrollWidth", "clientWidth", "maxScroll", "overflow", "counts")}
                inspect_surface(failures, "планшет", tdata, expect_overflow=True)
                reset_mobile_scale(page)
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(200)
                check(failures, "сброс-масштаба/ширина-окна",
                      page.evaluate("() => [window.innerWidth, document.documentElement.clientWidth]")[1] <= 393,
                      repr(page.evaluate("() => [window.innerWidth, document.documentElement.clientWidth]")))

                # --- Случай без переполнения: планшет 1024×768, одна машина, один рейс ---
                reset_mobile_scale(page)
                page.set_viewport_size({"width": 1024, "height": 768})
                page.wait_for_timeout(150)
                page.evaluate("""() => {
                  state.trucks=[{id:'t1',brand:'Мерседес-Бенц Актрос',number:'а101вс777',defaultVol:30,isGAI:false}];
                  state.logs=[{id:'solo',truckId:'t1',truckName:'Мерседес-Бенц Актрос а101вс777',volume:30,
                    timestamp:Date.UTC(2026,11,13,6,0,0),shiftId:'s',timeStr:'12:00',createdBy:'Иван',
                    createdByEmail:'e@test',destination:{mode:'default'},material:'',isGAI:false}];
                  state.truckStatus={t1:{onLine:true,shiftId:'s',ttnStatus:true,ttnLogId:'solo'}};
                  renderReport();
                }""")
                page.wait_for_timeout(300)
                solo = page.evaluate(INSPECT, {"wrapper": "#paperReportWrapper .paper-scroll-wrapper",
                                               "fractions": [0]})
                measured["no_overflow"] = {k: solo.get(k) for k in
                    ("scrollWidth", "clientWidth", "maxScroll", "overflow", "zoom", "counts")}
                inspect_surface(failures, "без-переполнения", solo, fractions=(0,),
                                expect_overflow=False, require_last_trip_at_right=True,
                                expect_trips=8, expect_last_trip_text="1")
                if solo.get("counts"):
                    check(failures, "без-переполнения/строк", solo["counts"]["totalRows"] == 1,
                          "totalRows=%r" % solo["counts"]["totalRows"])
                page.evaluate("""() => {
                  state.trucks=window.__p28Fixture.trucks;
                  state.logs=window.__p28Fixture.logs;
                  state.truckStatus=window.__p28Fixture.truckStatus;
                  renderReport();
                }""")
                page.set_viewport_size({"width": 393, "height": 852})
                page.wait_for_timeout(300)

                # --- Архив: обычный лист и ГАИ ---
                page.evaluate("() => openArchiveModal('a1')")
                page.wait_for_timeout(400)
                arch = page.evaluate(INSPECT, {"wrapper": "#modalArchiveBody .paper-scroll-wrapper",
                                               "fractions": [0, 0.5, 1]})
                measured["archive_regular"] = {k: arch.get(k) for k in
                    ("scrollWidth", "clientWidth", "maxScroll", "overflow", "zoom", "counts", "dividers")}
                inspect_surface(failures, "архив", arch, expect_overflow=True)
                if arch.get("zoom") is not None:
                    check(failures, "архив/zoom", abs(float(arch["zoom"]) - 0.65) < 0.01,
                          "zoom=%r" % arch["zoom"])
                if arch.get("positions"):
                    right = arch["positions"][-1]
                    first = next((r for r in right["rows"] if r["label"] == "top-first"), None)
                    if first and first.get("brand") and first.get("plate"):
                        check(failures, "архив/длинная-марка",
                              "Мерседес-Бенц Актрос" in first["brand"]["text"],
                              repr(first["brand"]["text"]))
                    else:
                        failures.append("архив: нет строки с длинной маркой/знаком")
                check_rendered_borders(page, failures, "архив", "#modalArchiveBody .paper-scroll-wrapper",
                                       ("header", "top-first", "top-middle", "top-last",
                                        "solid-brand", "dir-0"),
                                       (0, 0.5, 1), shots=shots, shot_tag="граница-архив")

                # Живой архив: прокрутка к максимуму, затем повторный показ того же листа.
                page.evaluate("""() => {
                  const w = document.querySelector('#modalArchiveBody .paper-scroll-wrapper');
                  w.scrollLeft = w.scrollWidth - w.clientWidth;
                }""")
                page.wait_for_timeout(150)
                before = page.evaluate(ARCHIVE_SCROLL)
                check(failures, "архив/до-повтора-прокручен",
                      before and before["left"] > 0 and before["overflow"] and before["max"] > 0,
                      repr(before))
                page.evaluate("() => openArchiveModal('a1')")
                page.wait_for_timeout(250)
                after_same = page.evaluate(ARCHIVE_SCROLL)
                check(failures, "архив/повтор-сохраняет-позицию",
                      after_same and abs(after_same["left"] - before["left"]) <= 1
                      and after_same["overflow"] and after_same["gai"] is False,
                      "было=%r стало=%r" % (before and before["left"], after_same and after_same["left"]))

                # Запоздалое название материала: перерисовка того же листа не сбрасывает позицию.
                page.evaluate("() => { if (window.__materialResolve) window.__materialResolve(); }")
                page.wait_for_timeout(400)
                after_material = page.evaluate(ARCHIVE_SCROLL)
                check(failures, "архив/запоздлый-материал-сохраняет-позицию",
                      after_material and abs(after_material["left"] - before["left"]) <= 1,
                      "было=%r стало=%r" % (before and before["left"], after_material and after_material["left"]))
                check(failures, "архив/название-материала-применилось",
                      after_material and "Гранулят Пушкин" in after_material["material"],
                      repr(after_material and after_material["material"]))
                # Липкие столбцы работают после перерисовки на сохранённой позиции.
                arch_after = page.evaluate(INSPECT, {"wrapper": "#modalArchiveBody .paper-scroll-wrapper",
                                                     "fractions": [1]})
                if arch_after.get("positions"):
                    row = arch_after["positions"][0]["rows"][0]
                    check(failures, "архив/после-перерисовки-липкий",
                          row.get("truck") and row["truck"]["insideX"] and row["truck"]["hitSelf"],
                          "truck=%r" % (row.get("truck"),))

                # Смена типа листа не переносит прокрутку. Позицию меряем сразу
                # после переключения, до INSPECT: сам INSPECT обнуляет scrollLeft.
                page.evaluate("""() => {
                  const w = document.querySelector('#modalArchiveBody .paper-scroll-wrapper');
                  w.scrollLeft = w.scrollWidth - w.clientWidth;
                }""")
                page.wait_for_timeout(100)
                regular_before = page.evaluate(ARCHIVE_SCROLL)
                check(failures, "архив/до-смены-типа-прокручен",
                      regular_before and regular_before["left"] > 0 and regular_before["overflow"]
                      and regular_before["max"] > 0 and regular_before["gai"] is False
                      and "Общий объ" in regular_before["total"],
                      repr(regular_before))
                page.evaluate("() => toggleArchiveReportType()")
                page.wait_for_timeout(350)
                gai_after_toggle = page.evaluate(ARCHIVE_SCROLL)
                check(failures, "архив/гаи-сброс-позиции",
                      gai_after_toggle and gai_after_toggle["left"] == 0
                      and gai_after_toggle["overflow"] and gai_after_toggle["max"] > 0
                      and gai_after_toggle["gai"] is True
                      and "ГАИ" in gai_after_toggle["total"]
                      and "13.12.2026" in gai_after_toggle["title"],
                      "до=%r после=%r" % (regular_before, gai_after_toggle))
                gai_arch = page.evaluate(INSPECT, {"wrapper": "#modalArchiveBody .paper-scroll-wrapper",
                                                   "fractions": [0, 0.5, 1]})
                inspect_surface(failures, "архив-гаи", gai_arch, expect_overflow=True)
                check_rendered_borders(page, failures, "архив-гаи",
                                       "#modalArchiveBody .paper-scroll-wrapper",
                                       ("header", "top-first"), (0, 0.5, 1))
                page.evaluate("""() => {
                  const w = document.querySelector('#modalArchiveBody .paper-scroll-wrapper');
                  w.scrollLeft = Math.round((w.scrollWidth - w.clientWidth) / 2);
                }""")
                page.wait_for_timeout(100)
                gai_mid = page.evaluate(ARCHIVE_SCROLL)
                check(failures, "архив/до-возврата-типа-прокручен",
                      gai_mid and gai_mid["left"] > 0 and gai_mid["overflow"]
                      and gai_mid["gai"] is True, repr(gai_mid))
                page.evaluate("() => toggleArchiveReportType()")
                page.wait_for_timeout(350)
                back_regular = page.evaluate(ARCHIVE_SCROLL)
                check(failures, "архив/возврат-типа-сброс-позиции",
                      back_regular and back_regular["left"] == 0 and back_regular["overflow"]
                      and back_regular["max"] > 0 and back_regular["gai"] is False
                      and "Общий объ" in back_regular["total"],
                      "gai_mid=%r regular=%r" % (gai_mid, back_regular))

                # Другая дата не получает чужую прокрутку; и на ней есть
                # переполнение, поэтому ноль — не вынужденный.
                page.evaluate("""() => {
                  const w = document.querySelector('#modalArchiveBody .paper-scroll-wrapper');
                  w.scrollLeft = w.scrollWidth - w.clientWidth;
                }""")
                page.wait_for_timeout(100)
                a1_scrolled = page.evaluate(ARCHIVE_SCROLL)
                check(failures, "архив/до-смены-даты-прокручен",
                      a1_scrolled and a1_scrolled["left"] > 0 and a1_scrolled["overflow"]
                      and a1_scrolled["max"] > 0 and a1_scrolled["gai"] is False
                      and "13.12.2026" in a1_scrolled["title"], repr(a1_scrolled))
                page.evaluate("() => openArchiveModal('a2')")
                page.wait_for_timeout(350)
                a2_state = page.evaluate(ARCHIVE_SCROLL)
                check(failures, "архив/другая-дата-сброс-позиции",
                      a2_state and a2_state["left"] == 0 and a2_state["overflow"]
                      and a2_state["max"] > 0 and a2_state["gai"] is False,
                      "a1=%r a2=%r" % (a1_scrolled and a1_scrolled["left"], a2_state))
                check(failures, "архив/другая-дата-заголовок",
                      a2_state and "12.12.2026" in a2_state["title"], repr(a2_state and a2_state["title"]))
                page.evaluate("""() => {
                  const w = document.querySelector('#modalArchiveBody .paper-scroll-wrapper');
                  w.scrollLeft = w.scrollWidth - w.clientWidth;
                }""")
                page.wait_for_timeout(100)
                a2_scrolled = page.evaluate(ARCHIVE_SCROLL)
                check(failures, "архив/другая-дата-прокручивается",
                      a2_scrolled and a2_scrolled["left"] > 0, repr(a2_scrolled))
                page.evaluate("() => openArchiveModal('a1')")
                page.wait_for_timeout(350)
                back_a1 = page.evaluate(ARCHIVE_SCROLL)
                check(failures, "архив/возврат-даты-сброс-позиции",
                      back_a1 and back_a1["left"] == 0 and back_a1["overflow"]
                      and back_a1["max"] > 0 and "13.12.2026" in back_a1["title"],
                      repr(back_a1))
                page.evaluate("() => closeArchiveModal()")
                page.wait_for_timeout(250)

                # --- Просмотрщик: лист целиком, масштаб и перемещение ---
                page.evaluate("""() => {
                  const w = document.querySelector('#paperReportWrapper .paper-scroll-wrapper');
                  w.scrollLeft = 0;
                  w.scrollIntoView({block: 'center'});
                }""")
                page.wait_for_timeout(150)
                page.locator("#paperReportWrapper .paper-scroll-wrapper").click(position={"x": 80, "y": 60})
                page.wait_for_function("() => !!document.querySelector('#summary-sheet-dialog')", timeout=5000)
                page.wait_for_timeout(400)
                viewer = page.evaluate(VIEWER_INFO)
                measured["viewer"] = viewer
                check(failures, "просмотрщик/открыт", viewer is not None, "нет диалога")
                if viewer:
                    check(failures, "просмотрщик/лист-целиком",
                          viewer["truckInside"] and viewer["lastTripInside"],
                          "truck=%r last=%r stage=%r" % (viewer["truckRect"], viewer["lastTripRect"], viewer["stageRect"]))
                    check(failures, "просмотрщик/машина-и-рейс-вместе",
                          "Мерседес-Бенц Актрос" in viewer["truckText"] and "20" in viewer["lastTripText"],
                          "truck=%r trip=%r" % (viewer["truckText"], viewer["lastTripText"]))
                    check(failures, "просмотрщик/не-скролл-обёртка",
                          viewer["scrollWrappersInViewer"] == 0,
                          "wrappers=%r" % viewer["scrollWrappersInViewer"])
                    check(failures, "просмотрщик/без-экранной-фиксации",
                          viewer["truckPosition"] != "sticky", repr(viewer["truckPosition"]))
                    check(failures, "просмотрщик/тело-скрыто-при-открытии",
                          viewer["bodyOverflow"] == "hidden", repr(viewer["bodyOverflow"]))
                    check(failures, "просмотрщик/масштаб-листа-целиком",
                          viewer["scaleLabel"] and viewer["scaleLabel"].endswith("%")
                          and float(viewer["scaleLabel"].rstrip("%")) <= 100,
                          repr(viewer["scaleLabel"]))
                    # Масштаб + и колесо, затем «Лист целиком» возвращает исходный.
                    fit_label = viewer["scaleLabel"]
                    fit_transform = viewer["transform"]
                    # Кнопка «+»: настоящий hit test в её центре и щелчок мышью
                    # без автопрокрутки страницы (она сама была бы дефектом).
                    plus = page.evaluate("""() => {
                      const b = document.querySelector('#summary-sheet-dialog button[data-action="in"]');
                      if (!b) return null;
                      const r = b.getBoundingClientRect();
                      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
                      const hit = document.elementFromPoint(cx, cy);
                      return {cx, cy, w: r.width, h: r.height,
                        hit: !!(hit && (hit === b || b.contains(hit))),
                        inView: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight};
                    }""")
                    check(failures, "просмотрщик/кнопка-плюс-видима",
                          plus and plus["hit"] and plus["inView"] and plus["w"] >= 44 and plus["h"] >= 44,
                          repr(plus))
                    if plus and plus["hit"]:
                        page.mouse.click(plus["cx"], plus["cy"])
                    page.wait_for_timeout(150)
                    zoomed = page.evaluate(VIEWER_INFO)
                    check(failures, "просмотрщик/увеличение",
                          zoomed and zoomed["scaleLabel"] != fit_label,
                          "было=%r стало=%r" % (fit_label, zoomed and zoomed["scaleLabel"]))
                    # Перемещение листа перетаскиванием.
                    stage_box = page.locator("#summary-sheet-dialog .sheet-stage").bounding_box()
                    cx, cy = stage_box["x"] + stage_box["width"] / 2, stage_box["y"] + stage_box["height"] / 2
                    before_drag = page.evaluate(VIEWER_INFO)["transform"]
                    page.mouse.move(cx, cy)
                    page.mouse.down()
                    page.mouse.move(cx + 40, cy + 30, steps=5)
                    page.mouse.up()
                    page.wait_for_timeout(150)
                    after_drag = page.evaluate(VIEWER_INFO)["transform"]
                    check(failures, "просмотрщик/перемещение", after_drag != before_drag,
                          "было=%r стало=%r" % (before_drag, after_drag))
                    fit_btn = page.evaluate("""() => {
                      const b = document.querySelector('#summary-sheet-dialog button[data-action="fit"]');
                      if (!b) return null;
                      const r = b.getBoundingClientRect();
                      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
                      const hit = document.elementFromPoint(cx, cy);
                      return {cx, cy, hit: !!(hit && (hit === b || b.contains(hit))),
                        inView: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight};
                    }""")
                    check(failures, "просмотрщик/кнопка-лист-целиком-видима",
                          fit_btn and fit_btn["hit"] and fit_btn["inView"], repr(fit_btn))
                    if fit_btn and fit_btn["hit"]:
                        page.mouse.click(fit_btn["cx"], fit_btn["cy"])
                    page.wait_for_timeout(200)
                    refit = page.evaluate(VIEWER_INFO)
                    check(failures, "просмотрщик/лист-целиком-возврат",
                          refit and refit["scaleLabel"] == fit_label and refit["transform"] == fit_transform,
                          "fit=%r/%r сейчас=%r/%r" % (fit_label, fit_transform,
                                                      refit and refit["scaleLabel"], refit and refit["transform"]))
                    page.keyboard.press("Escape")
                    page.wait_for_function("() => !document.querySelector('#summary-sheet-dialog')", timeout=5000)
                    page.wait_for_timeout(150)
                    body_after = page.evaluate("() => document.body.style.overflow")
                    check(failures, "просмотрщик/закрытие-восстановило-скролл", body_after == "",
                          repr(body_after))

                # --- Настоящая выгрузка PNG: сводка и архив ---
                def export_summary(tag):
                    page.evaluate("""() => {
                      window.__downloads = [];
                      if (!window.__origSave) window.__origSave = window.__saveBlobFile;
                    }""")
                    # Сводка сохраняется штатной ссылкой-скачиванием.
                    with page.expect_download(timeout=90000) as dl_info:
                        page.evaluate("() => { exportCurrentReportPNG('regular'); }")
                    dl = dl_info.value
                    name = dl.suggested_filename
                    target = (shots / ("export-%s.png" % tag)) if shots else Path("/tmp/opencode/p28-export-%s.png" % tag)
                    dl.save_as(str(target))
                    raw = target.read_bytes()
                    info = {"name": name, "size": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
                            "dimensions": png_size(raw), "path": str(target)}
                    downloads_log.append({"kind": "summary", "tag": tag, **info})
                    return info

                # Первая выгрузка сводки (детерминированные входные данные).
                exp_summary = export_summary("summary")
                # Просмотрщик с увеличенным масштабом не меняет выгрузку.
                page.locator("#paperReportWrapper .paper-scroll-wrapper").click(position={"x": 80, "y": 60})
                page.wait_for_function("() => !!document.querySelector('#summary-sheet-dialog')", timeout=5000)
                page.wait_for_timeout(300)
                plus2 = page.evaluate("""() => {
                  const b = document.querySelector('#summary-sheet-dialog button[data-action="in"]');
                  if (!b) return null;
                  const r = b.getBoundingClientRect();
                  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
                  const hit = document.elementFromPoint(cx, cy);
                  return {cx, cy, hit: !!(hit && (hit === b || b.contains(hit))),
                    inView: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight};
                }""")
                check(failures, "выгрузка/кнопка-плюс-видима",
                      plus2 and plus2["hit"] and plus2["inView"], repr(plus2))
                if plus2 and plus2["hit"]:
                    page.mouse.click(plus2["cx"], plus2["cy"])
                page.wait_for_timeout(150)
                page.keyboard.press("Escape")
                page.wait_for_function("() => !document.querySelector('#summary-sheet-dialog')", timeout=5000)
                page.wait_for_timeout(150)
                exp_summary2 = export_summary("summary-after-zoom")
                check(failures, "выгрузка/сводка-ширина-не-зависит-от-масштаба",
                      exp_summary["dimensions"] == exp_summary2["dimensions"],
                      "%r vs %r" % (exp_summary["dimensions"], exp_summary2["dimensions"]))
                check(failures, "выгрузка/сводка-повтор-тот-же-sha",
                      exp_summary["sha256"] == exp_summary2["sha256"],
                      "%s vs %s" % (exp_summary["sha256"], exp_summary2["sha256"]))

                # Архивная выгрузка: перехватываем blob в window.__saveBlobFile
                # (штатный путь paper-viewer) и считаем SHA-256 локально.
                page.evaluate("() => openArchiveModal('a1')")
                page.wait_for_timeout(400)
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
                arch_export = page.evaluate(EXPORT_INFO)["captured"]
                downloads_log.append({"kind": "archive", "tag": "archive", **arch_export})
                check(failures, "выгрузка/архив-png", arch_export and arch_export["size"] > 1000
                      and arch_export["type"] == "image/png", repr(arch_export))
                # Повтор архивной выгрузки даёт тот же SHA-256.
                page.evaluate("() => { window.__lastSave = null; exportArchivePNG(); }")
                page.wait_for_function("() => !!window.__lastSave", timeout=90000)
                arch_export2 = page.evaluate(EXPORT_INFO)["captured"]
                check(failures, "выгрузка/архив-повтор-тот-же-sha",
                      arch_export and arch_export2 and arch_export["sha256"] == arch_export2["sha256"],
                      "%r vs %r" % (arch_export and arch_export.get("sha256"), arch_export2 and arch_export2.get("sha256")))
                # Архив, прокрученный вправо: липкие столбцы не попадают в PNG
                # и не меняют выгрузку (клонирование сбрасывает scrollLeft).
                page.evaluate("""() => {
                  const w = document.querySelector('#modalArchiveBody .paper-scroll-wrapper');
                  w.scrollLeft = w.scrollWidth - w.clientWidth;
                  window.__lastSave = null;
                  exportArchivePNG();
                }""")
                page.wait_for_function("() => !!window.__lastSave", timeout=90000)
                arch_export3 = page.evaluate(EXPORT_INFO)["captured"]
                downloads_log.append({"kind": "archive", "tag": "archive-scrolled", **arch_export3})
                check(failures, "выгрузка/архив-прокручен-тот-же-sha",
                      arch_export and arch_export3 and arch_export["sha256"] == arch_export3["sha256"]
                      and arch_export["size"] == arch_export3["size"],
                      "%r vs %r" % (arch_export and arch_export.get("sha256"), arch_export3 and arch_export3.get("sha256")))
                page.evaluate("() => closeArchiveModal()")
                page.wait_for_timeout(200)

                # --- Снимки до/после для визуальной сверки ---
                if shots:
                    def snap(name):
                        page.screenshot(path=str(shots / name), full_page=False)
                    page.set_viewport_size({"width": 393, "height": 852})
                    page.wait_for_timeout(150)
                    for frac, tag in ((0, "left"), (0.5, "mid"), (1, "right")):
                        page.evaluate("""(frac) => {
                          const w = document.querySelector('#paperReportWrapper .paper-scroll-wrapper');
                          w.scrollLeft = Math.round((w.scrollWidth - w.clientWidth) * frac);
                          w.scrollIntoView({block: 'start'});
                        }""", frac)
                        page.wait_for_timeout(150)
                        snap("summary-%s.png" % tag)
                    page.evaluate("() => openArchiveModal('a1')")
                    page.wait_for_timeout(300)
                    for frac, tag in ((0, "left"), (1, "right")):
                        page.evaluate("""(frac) => {
                          const w = document.querySelector('#modalArchiveBody .paper-scroll-wrapper');
                          w.scrollLeft = Math.round((w.scrollWidth - w.clientWidth) * frac);
                        }""", frac)
                        page.wait_for_timeout(150)
                        snap("archive-%s.png" % tag)
                    page.evaluate("() => closeArchiveModal()")
                    page.wait_for_timeout(150)
                    page.evaluate("""() => {
                      const w = document.querySelector('#paperReportWrapper .paper-scroll-wrapper');
                      w.scrollLeft = 0; w.scrollIntoView({block: 'center'});
                    }""")
                    page.wait_for_timeout(150)
                    page.locator("#paperReportWrapper .paper-scroll-wrapper").click(position={"x": 80, "y": 60})
                    page.wait_for_function("() => !!document.querySelector('#summary-sheet-dialog')", timeout=5000)
                    page.wait_for_timeout(350)
                    snap("viewer-fit.png")
                    page.keyboard.press("Escape")
                    page.wait_for_timeout(150)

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
