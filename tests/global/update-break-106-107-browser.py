#!/usr/bin/env python3
"""№49: прерванное обновление PWA 106→107 и одна команда линии через NAS-имитатор.

Что делает сценарий (ничего не запускается само по себе)
-------------------------------------------------------
1. Поднимает единственный loopback-origin (qa49_origin.py) и отдаёт комплект
   106, собранный из git-коммита a5014888 (release 1.17.106). Комплект 107 —
   проверяемый checkout. Ни один из них здесь не собирается.
2. Открывает index-working-test.html в Chromium (393×852), ждёт, пока
   настоящий sw-working-test.js установит ВСЕ 161 файл, сверит SHA каждого
   файла в Cache Storage с манифестом и подтвердит активный контроллер.
3. Ломает обновление: сервер начинает отдавать комплект 107, но ровно один
   файл (working-test/tabel-v2/material-transfer.mjs) на запрос service
   worker отвечает 503. Настоящий autoUpdate сам вызывает registration.update(),
   воркер 107 трижды пробует файл, удаляет свою неполную копию и не
   активируется. Проверяется: контроллер и кэш 106 целы, 107 не появился,
   страница работает, в NAS ничего не ушло.
4. Лечит: обрыв снят, autoUpdate вызывается снова. Воркер 107 скачивает
   123 файла, SHA сходится, skipWaiting/activate/clients.claim перезагружают
   страницу; проверяются номер сборки, контроллер, полный кэш 107 и то, что
   ни один файл не был подменён. Это одновременно положительный контроль:
   без обрыва обновление действительно устанавливается.
5. Отправляет одну синтетическую команду «погрузка» через настоящий
   replayNasOfflineJournal и настоящий createNasClient. База URL остаётся
   прежней (nasApiBase()), но fetchImpl ведёт только на loopback-имитатор
   NAS. Квитанцию проверяет настоящий receipt() из session-client.mjs,
   решение считает зеркало line-rules.mjs. Проверяются: одна отправка,
   сохранённый журнал, форма квитанции, обновлённое состояние линии и
   отсутствие второй отправки.
6. Отрицательные контроли:
   а) NAS отвечает 200 «успехом» неверной формы — настоящий receipt() его
      отвергает, ложного успеха нет, проекция откатывается; фактическое
      поведение (запись rejected, повтора нет) записывается как наблюдение;
   а2) NAS отвечает 503 — действие остаётся pending, назначена пауза;
   б) navigator.onLine === false — повтор не отправляется;
   в) установка 107 без обрыва (пункт 4) — доказательство, что поломка
      в пункте 3 была настоящей причиной отказа.
7. Сводит изоляцию: все запросы страницы вне своего origin перехвачены и
   оборваны (route), все имена вне 127.0.0.1 не разрешаются
   (--host-resolver-rules=MAP * ~NOTFOUND), сервер не увидел ни одного
   чужого Host, а каждый запрос воркера учтён.
   R4: старт браузера и приложение учитываются раздельно по границе seq,
   зафиксированной ДО browser.new_context. До границы допускаются 0 или
   ровно один подтверждённый blocked CONNECT 403; после границы, повтор,
   тот же адрес дважды или иной вид запроса фатальны. Общий вердикт сетевой
   чистоты строгий и код возврата ненулевой при любом блоке, даже на старте
   (4 — поведение собрано при одном допущенном стартовом CONNECT). Итог
   сверяется с журналом на диске после закрытия браузера.

Запуск в обязательном workflow working-test-browser-acceptance.yml,
задача update-break-106-107, без сборки и без сети:

    python3 -u tests/global/update-break-106-107-browser.py \
        --root106 "$RUNNER_TEMP/kit106" \
        --manifest106 "$RUNNER_TEMP/kit106/working-test/build-manifest.json" \
        --root107 "$GITHUB_WORKSPACE" \
        --manifest107 "$GITHUB_WORKSPACE/working-test/build-manifest.json" \
        --expect-build106 e18b04055455bf0a \
        --expect-build107 "<сборка версии из version.json>" \
        --out "$RUNNER_TEMP/update-break"

Что из локального стенда сюда намеренно НЕ перенесено
----------------------------------------------------
* NetLog (`--log-net-log`, файл netlog.json с заголовками) — диагностический
  артефакт локального разбора. Сетевую чистоту по-прежнему решают журнал
  origin и правила qa49_netphase.py, включая стартовый CONNECT 403.
* Модуль gpu_browser и утверждение «RADV GFX1150» — зависимость видеокарты
  локального сервера; в CI видеокарты нет. Строка отрисовки записывается, но
  модель не утверждается.
* Каталоги /tmp/opencode/..., каталоги qa-sw106 и qa48-* и любые личные пути:
  комплекты передаются аргументами и сверяются по манифесту, SHA и сборке.

Сценарий не пишет ничего вне своего каталога: журнал запросов и итог
кладутся в ./run (или --out). Комплекты 106/107 открываются только на
чтение.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
import time
import traceback
import urllib.parse

from qa49_origin import (
    API_BAD_RECEIPT,
    API_CONFIRMED,
    API_HTTP503,
    API_UNAVAILABLE,
    FAULT_HTTP503,
    FAULT_PATH,
    ArtifactSet,
    Origin,
)

# R4: раздельный учёт старта браузера и приложения по seq (см. qa49_netphase.py).
import qa49_netphase as netphase

VIEWPORT = {'width': 393, 'height': 852}
DEVICE_SCALE_FACTOR = 3
MAX_EXTERNAL_LOG = 200
PAGE_DOCUMENT_PATH = '/index-working-test.html'
# Сборка 106 выпущена на a5014888; приёмка не принимает другую.
BUILD_106 = 'e18b04055455bf0a'
# Сборка с прежним дефектом: как поставка она не принимается.
OLD_BUILD = 'c3bb9118f4f6e033'

# Изоляция на уровне браузера: ни одно имя, кроме буквального 127.0.0.1, не
# разрешается. Это второй барьер после context.route и единственный, который
# действует и на запросы service worker (route их не перехватывает).
# --disable-features в командной строке Chromium действует последним: свой
# список здесь затирает такой же список Playwright, а не дополняет его.
# Именно это дало 19 попыток выйти наружу в прогоне R1 (clients2.google.com,
# www.google.com, www.gstatic.com, content-autofill.googleapis.com): у
# Playwright эти обращения отключены функциями NetworkTimeServiceQuerying,
# AimEnabled, PreconnectToSearch и OptimizationHints, а наш короткий список
# их снимал. Поэтому здесь полный список: ровно те функции, что отключает
# установленный Playwright (selfcheck сверяет это с его драйвером), плюс наши.
PLAYWRIGHT_DISABLED_FEATURES = (
    'AvoidUnnecessaryBeforeUnloadCheckSync',   # как в chromiumSwitches Playwright
    'DestroyProfileOnBrowserClose',
    'HttpsUpgrades',
    'HttpsFirstBalancedModeAutoEnable',
    'LensOverlay',
    'MediaRouter',
    'PaintHolding',
    'ThirdPartyStoragePartitioning',
    'AvoidCorsURLLoaderRestartOnRedirect',
    'TcpPortRandomizationWin',
    'OptimizationHints',                        # подсказки не скачиваются
    'NetworkTimeServiceQuerying',               # clients2.google.com/time
    'AimEnabled',                               # запросы AI Mode к www.google.com
    'PreconnectToSearch',                       # preconnect к www.google.com
    'msForceBrowserSignIn',
    'msEdgeUpdateLaunchServicesPreferredVersion',
)
EXTRA_DISABLED_FEATURES = (
    'Translate',
    'DialMediaRouteProvider',
    'AutofillServerCommunication',              # content-autofill.googleapis.com
)
DISABLED_FEATURES = PLAYWRIGHT_DISABLED_FEATURES + EXTRA_DISABLED_FEATURES

BROWSER_ARGS_BASE = [
    # Своих серверов, обновлений и фоновых обращений нет: всё лишнее выключено.
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-domain-reliability',
    '--disable-sync',
    '--disable-quic',
    '--no-first-run',
    '--no-default-browser-check',
    '--metrics-recording-only',
    '--disable-features=' + ','.join(DISABLED_FEATURES),
]
# Изоляция тремя границами, и все три стоят ДО первой навигации:
#   1) context.route обрывает всё вне своего origin (страница, модули);
#   2) --proxy-server гонит HTTP через единственный локальный порт, который
#      обслуживает только свой origin, а на любой другой адрес — буквальный IP,
#      чужое имя, CONNECT — отвечает 403 (это единственная граница, которую
#      видит и service worker);
#   3) --host-resolver-rules не даёт разрешить чужие имена даже напрямую.
PROXY_BYPASS = '--proxy-bypass-list=<-loopback>'
HOST_RULES = '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'

JS_WAIT_SW = r"""
async (arg) => {
  if (!('serviceWorker' in navigator)) return {error: 'no-service-worker'};
  const registration = await navigator.serviceWorker.getRegistration(arg.scope);
  if (!registration) return {ready: false, reason: 'no-registration'};
  let reply = null;
  if (registration.active) {
    reply = await new Promise(resolve => {
      const channel = new MessageChannel();
      const timer = setTimeout(() => resolve(null), 3000);
      channel.port1.onmessage = event => { clearTimeout(timer); resolve(event.data); };
      try { registration.active.postMessage({type: 'WORKING_TEST_PWA_STATUS'}, [channel.port2]); }
      catch (_) { clearTimeout(timer); resolve(null); }
    });
  }
  const keys = await caches.keys();
  return {
    ready: !!(registration.active && reply && reply.complete === true &&
              reply.version === arg.build && keys.indexOf(arg.cache) !== -1 &&
              navigator.serviceWorker.controller),
    controller: !!navigator.serviceWorker.controller,
    active: registration.active ? registration.active.scriptURL : null,
    installing: !!registration.installing,
    waiting: !!registration.waiting,
    reply: reply,
    keys: keys
  };
}
"""

JS_SW_STATE = r"""
async (arg) => {
  const registration = await navigator.serviceWorker.getRegistration(arg.scope);
  if (!registration) return {registration: false};
  const status = async worker => {
    if (!worker) return null;
    return await new Promise(resolve => {
      const channel = new MessageChannel();
      const timer = setTimeout(() => resolve(null), 3000);
      channel.port1.onmessage = event => { clearTimeout(timer); resolve(event.data); };
      try { worker.postMessage({type: 'WORKING_TEST_PWA_STATUS'}, [channel.port2]); }
      catch (_) { clearTimeout(timer); resolve(null); }
    });
  };
  return {
    registration: true,
    controller: !!navigator.serviceWorker.controller,
    activeScript: registration.active ? registration.active.scriptURL : null,
    installing: !!registration.installing,
    waiting: !!registration.waiting,
    active: await status(registration.active),
    waitingStatus: await status(registration.waiting),
    cacheKeys: await caches.keys()
  };
}
"""

JS_VERIFY_CACHE = r"""
async (arg) => {
  if (arg.cacheNames.indexOf(arg.cache) === -1) return {present: false, cache: arg.cache};
  const cache = await caches.open(arg.cache);
  const requests = await cache.keys();
  const present = new Map(requests.map(request => [new URL(request.url).pathname, request]));
  const expected = new Set(arg.records.map(record => record[0]));
  const missing = [], mismatch = [], extra = [];
  for (const [path, sha] of arg.records) {
    const request = present.get(path);
    if (!request) { missing.push(path); continue; }
    const response = await cache.match(request);
    const buffer = await response.arrayBuffer();
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buffer)),
      byte => byte.toString(16).padStart(2, '0')).join('');
    if (digest !== sha) mismatch.push([path, digest, sha]);
  }
  for (const path of present.keys()) {
    if (!expected.has(path) && path !== arg.marker) extra.push(path);
  }
  return {present: true, cache: arg.cache, count: requests.length, missing: missing,
          mismatch: mismatch, extra: extra, marker: present.has(arg.marker)};
}
"""

JS_STATE = r"""
(arg) => {
  const problems = [];
  const remember = (label, error) => problems.push(label + ': ' + String((error && error.message) || error));
  // Две заглушки — только для стражей интерфейса, не относящихся к доставке
  // команды: окно «Войти в смену?» и выбранная смена полосы. Обе возвращают
  // то же, что вернули бы при обычной смене без второго участника.
  try { window.shiftJoinRequired = () => false; } catch (error) { remember('shiftJoinRequired', error); }
  try { window.__wtActiveShiftId = () => 's'; } catch (error) { remember('__wtActiveShiftId', error); }
  currentUid = 'u1';
  currentEmail = 'qa49@test';
  currentUserNickname = 'QA 49';
  currentUserStatus = 'active';
  permissionsLoaded = true;
  state.shift = {id: 's', objectId: 'o1', objectName: 'Объект QA49', startDate: '17.12.2026'};
  state.objects = [{id: 'o1', name: 'Объект QA49'}];
  state.trucks = [{id: 't1', brand: 'КАМАЗ', number: 'А001АА77', defaultVol: 12, isGAI: false}];
  state.logs = [];
  state.restoredShifts = [];
  // Снимок сервера, поверх которого считается проекция (как после обычного
  // серверного снимка линии). lastLoadTimestamp — 30 минут назад, поэтому
  // правило ходки (не чаще 15 минут) погрузку не блокирует.
  const before = {onLine: true, shiftId: 's', arriveStatus: '09:00',
    arriveTimestamp: arg.arriveTimestamp, lastLoadTimestamp: arg.lastLoadTimestamp,
    cycleRevision: 5, ttnRevision: 1, loadedAfterArrive: false};
  state.truckStatus = {t1: Object.assign({}, before)};
  offlineRemoteStatuses = {t1: Object.assign({}, before)};
  offlineRemoteLogs = [];
  offlineServerRetryAt = 0;
  offlineServerRetryDelay = 0;
  offlineServerUnreachable = false;
  settings.cycleMinutes = 15;
  // Очистка журнала — только для подготовленного контроля. После перезагрузки
  // очередь обязана уцелеть, поэтому там вызывается clearJournal:false.
  if (arg.clearJournal !== false) {
    try { localStorage.removeItem(offlineJournalKey()); } catch (error) { remember('journal-key', error); }
  }
  // Проекция и перерисовка — настоящие функции приложения. Их ошибка не должна
  // всплыть позже как «сервер отверг команду», поэтому она возвращается сразу.
  try { offlineProjectState(); refreshLineViews(); } catch (error) { remember('render', error); }
  try { window.__qa49Requests = []; } catch (_) {}
  return {problems: problems, scope: nasStorageScope(), key: offlineJournalKey(),
          status: state.truckStatus.t1, journal: offlineJournalRead().length,
          userName: getUserName(), online: navigator.onLine};
}
"""

JS_CLIENT = r"""
async (arg) => {
  const module = await import(new URL('./working-test/synology/session-client.mjs', document.baseURI).href);
  const client = module.createNasClient({
    baseUrl: arg.baseUrl,
    workspaceId: arg.workspaceId,
    getUser: () => ({uid: arg.uid, getIdToken: async () => arg.token}),
    fetchImpl: (url, init) => {
      const parsed = new URL(url);
      return fetch(arg.transport + parsed.pathname + parsed.search, init);
    }
  });
  nasRuntimeClient = client;
  const previous = window.__wtLogRequest;
  window.__qa49Requests = [];
  window.__wtLogRequest = entry => {
    try { if (typeof previous === 'function') previous(entry); } catch (_) {}
    window.__qa49Requests.push(entry);
  };
  return {scope: client.scope, uid: client.uid, nasScope: nasStorageScope(),
          same: client.scope === nasStorageScope(), baseUrl: arg.baseUrl};
}
"""

JS_ENQUEUE = r"""
() => {
  const before = state.truckStatus.t1;
  const ok = offlineQueueAction('load', 't1', {shiftId: 's', status: before});
  const journal = offlineJournalRead();
  const op = journal[journal.length - 1] || null;
  return {
    ok: !!ok,
    op: op ? {id: op.id, type: op.type, status: op.status, operationScope: op.operationScope,
              expectedRevision: op.expectedRevision, expectedTtnRevision: op.expectedTtnRevision,
              arrivalTimestamp: op.arrivalTimestamp, logId: op.logId,
              cycleMinutes: op.cycleMinutes, uid: op.uid, workspaceId: op.workspaceId,
              protocolVersion: op.protocolVersion, createdAt: op.createdAt} : null,
    journal: journal.map(item => ({id: item.id, status: item.status}))
  };
}
"""

JS_AFTER = r"""
() => {
  const status = state.truckStatus.t1 || {};
  const journal = offlineJournalRead();
  return {
    cycleRevision: status.cycleRevision,
    arriveStatus: status.arriveStatus,
    lastLoadLogId: status.lastLoadLogId,
    lastLoadTimestamp: status.lastLoadTimestamp,
    logs: (state.logs || []).map(log => log.id),
    journal: journal.map(item => ({id: item.id, status: item.status, result: item.result,
                                    saved: !!item.savedResult})),
    pending: journal.filter(item => item.status === 'pending').length,
    backoff: offlineServerRetryAt,
    unreachable: offlineServerUnreachable,
    clientLogs: (window.__qa49Requests || []).slice(-8)
  };
}
"""

JS_SET_FUTURE_RETRY = r"""
() => { offlineServerRetryAt = Date.now() + 3600000; return offlineServerRetryAt; }
"""

JS_RESET_RETRY = r"""
() => { offlineServerRetryAt = 0; offlineServerRetryDelay = 0; offlineServerUnreachable = false; return true; }
"""

JS_REPLAY = r"""
() => { void replayNasOfflineJournal(); return true; }
"""

JS_RESUME = r"""
(arg) => {
  // Журнал штатных событий страницы: он доказывает, что обновление запустил
  // возврат сети или возврат вкладки, а не вызов внутренней функции.
  window.__qa49Events = window.__qa49Events || [];
  const remember = type => window.__qa49Events.push({
    type: type, at: Date.now(), online: navigator.onLine, hidden: document.hidden
  });
  if (!window.__qa49EventHooked) {
    window.__qa49EventHooked = true;
    for (const name of ['online', 'offline', 'focus', 'pageshow'])
      window.addEventListener(name, () => remember(name), true);
    document.addEventListener('visibilitychange', () => remember('visibilitychange'), true);
  }
  const type = (arg && arg.event) || 'online';
  if (type === 'visibilitychange') document.dispatchEvent(new Event(type));
  else window.dispatchEvent(new Event(type));
  return {ok: true, type: type, online: navigator.onLine, hidden: document.hidden,
          events: window.__qa49Events.slice()};
}
"""

JS_EVENTS = r"""
() => (window.__qa49Events || []).slice()
"""

JS_WAITING = r"""
async (arg) => {
  const registration = await navigator.serviceWorker.getRegistration(arg.scope);
  return {
    registration: !!registration,
    installing: !!(registration && registration.installing),
    waiting: !!(registration && registration.waiting),
    active: registration && registration.active ? registration.active.scriptURL : null,
    controller: !!navigator.serviceWorker.controller
  };
}
"""

JS_JOURNAL_ONE = r"""
(id) => {
  const journal = offlineJournalRead();
  return {
    total: journal.length,
    pending: journal.filter(item => item.status === 'pending').length,
    ids: journal.map(item => item.id),
    mine: journal.filter(item => item.id === id).map(item => ({
      id: item.id, status: item.status, result: item.result,
      saved: !!item.savedResult, createdAt: item.createdAt
    }))
  };
}
"""

JS_OFFLINE_READ = r"""
async (arg) => {
  const address = new URL(arg.path, location.href);
  const response = await fetch(address.href);
  const buffer = await response.arrayBuffer();
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buffer)),
    byte => byte.toString(16).padStart(2, '0')).join('');
  const cache = await caches.open(arg.cache);
  const cached = await cache.match(address.href);
  let cachedDigest = null;
  if (cached) {
    const bytes = await cached.arrayBuffer();
    cachedDigest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
      byte => byte.toString(16).padStart(2, '0')).join('');
  }
  return {ok: response.ok, status: response.status, sha: digest,
          cached: !!cached, cachedSha: cachedDigest};
}
"""

JS_PAGE_FACTS = r"""
() => {
  const meta = document.querySelector('meta[name="working-test-build"]');
  return {
    readyState: document.readyState,
    timeOrigin: (typeof performance.timeOrigin === 'number' ? performance.timeOrigin : null),
    url: location.origin + location.pathname,
    build: meta ? meta.content : '',
    release: (window.WORKING_TEST_RELEASE && window.WORKING_TEST_RELEASE.version) || '',
    hasRelease: !!(window.WORKING_TEST_RELEASE && window.WORKING_TEST_RELEASE.version),
    hasReportTab: !!document.getElementById('tab-report'),
    controller: !!navigator.serviceWorker.controller,
    online: navigator.onLine
  };
}
"""

# Диагностика №49: пассивные метки документа. Ничего не ждёт и не меняет:
# только время создания документа, готовность, наличие версии и сборка.
# Адрес — без параметров, чтобы не сохранять ничего лишнего.
JS_DIAG = r"""
() => {
  const meta = document.querySelector('meta[name="working-test-build"]');
  const release = window.WORKING_TEST_RELEASE;
  return {
    timeOrigin: (typeof performance.timeOrigin === 'number' ? performance.timeOrigin : null),
    readyState: document.readyState,
    hasRelease: !!(release && release.version),
    releaseVersion: (release && release.version) || '',
    build: meta ? meta.content : '',
    path: location.origin + location.pathname,
    controller: !!navigator.serviceWorker.controller,
    online: navigator.onLine
  };
}
"""


class ScenarioFailure(RuntimeError):
    pass


# ----------------------------------------------------------------------
# Диагностика №49: наблюдатель жизненного цикла КОНКРЕТНОГО объекта
# service worker. Только наблюдение: сценарий, обрыв, таймауты, origin и
# защита не меняются. Библиотека — qa49_sw_lifecycle.js, она же проверена
# node --test на синтетических событиях; здесь лежит её точная копия.
# ----------------------------------------------------------------------
JS_LIFECYCLE_LIB = r"""/* Диагностический наблюдатель жизненного цикла воркера для пункта 49.
 *
 * Назначение: доказать провал установки по состоянию КОНКРЕТНОГО объекта
 * ServiceWorker (сравнение по объекту, а не по scriptURL), а не по косвенным
 * признакам «нет waiting / нет кэша». Ставится ДО включения обрыва.
 *
 * Файл — обычный скрипт без модулей: его текст можно целиком отдать в
 * page.evaluate (window.QA49Lifecycle) и он же импортируется в тесте через vm.
 * Сеть, таймеры, DOM, caches и любые внешние вызовы не используются: время
 * приходит снаружи (now), ключи кэша — параметр вердикта.
 *
 * Ответственность ограничена: наблюдение, отметки и вердикт. Ничего не
 * останавливает, не чистит и не меняет в сценарии, origin, сети и защите.
 */
(function (root) {
  'use strict';

  var TRANSIENT = ['installed', 'activating', 'activated'];
  var FINAL_BAD = 'redundant';

  function createLifecycle(options) {
    var opts = options || {};
    var registration = opts.registration || null;
    var scope = String(opts.scope || '');
    var now = typeof opts.now === 'function' ? opts.now : function () { return Date.now(); };

    var objects = [];          // порядок появления объектов
    var byWorker = new Map();  // объект воркера -> запись (идентичность, не URL)
    var chronology = [];       // события и отметки в одном порядке
    var marks = [];
    var errors = [];
    var carried = { objects: [], chronology: [], marks: [] };
    var attached = false;
    var attachedAt = null;
    var baseActive = null;
    var objSeq = 0;
    var sawUpdatefound = false;
    // Счётчик updatefound, на которых слот installing был уже пуст: объект
    // установки не пойман. Такое событие нельзя выдать за отсутствие повтора.
    var unobservedUpdatefound = 0;
    // Токены объектов воркера: один и тот же объект — один токен. По URL
    // версию не различить (у 106 и 107 один адрес скрипта), а по токену
    // видно смену контроллера между двумя снимками. Берётся синхронно.
    var workerTokens = new WeakMap();
    var tokenSeq = 0;
    var controllerChanges = 0;

    function identity(worker) {
      if (!worker) return null;
      var token = workerTokens.get(worker);
      if (!token) {
        tokenSeq += 1;
        token = 'sw' + tokenSeq;
        workerTokens.set(worker, token);
      }
      return token;
    }

    function push(type, extra) {
      var event = { type: type, at: now() };
      if (extra) for (var key in extra) if (Object.prototype.hasOwnProperty.call(extra, key)) event[key] = extra[key];
      chronology.push(event);
      return event;
    }

    function safe(read, label) {
      try {
        return read();
      } catch (error) {
        errors.push(label + ': ' + String((error && error.message) || error));
        return undefined;
      }
    }

    function slot(name) {
      if (!registration) return null;
      return safe(function () { return registration[name] || null; }, name);
    }

    function describe(worker) {
      if (!worker) return null;
      var record = byWorker.get(worker);
      return {
        objId: record ? record.objId : null,
        token: identity(worker),
        url: String(safe(function () { return worker.scriptURL; }, 'scriptURL') || '')
      };
    }

    function adopt(worker, source) {
      if (!worker) return null;
      if (byWorker.has(worker)) return byWorker.get(worker);
      objSeq += 1;
      var entry = {
        objId: 'w' + objSeq,
        url: String(safe(function () { return worker.scriptURL; }, 'scriptURL') || ''),
        source: source || 'updatefound',
        states: [],
        worker: worker
      };
      byWorker.set(worker, entry);
      objects.push(entry);
      push('adopt', { objId: entry.objId, url: entry.url, source: entry.source });
      try {
        worker.addEventListener('statechange', function () { record(worker, 'statechange'); });
      } catch (error) {
        errors.push('statechange: ' + String((error && error.message) || error));
      }
      // Начальное состояние фиксируется сразу: слот installing может опустеть.
      if (safe(function () { return worker.state; }, 'state') !== undefined) record(worker, 'initial');
      return entry;
    }

    function record(worker, source) {
      var entry = byWorker.get(worker);
      if (!entry) return null;
      var state = String(safe(function () { return worker.state; }, 'state') || '');
      var sample = {
        state: state,
        at: now(),
        source: source || 'statechange',
        slotInstalling: slot('installing') === worker,
        slotWaiting: slot('waiting') === worker,
        slotActive: slot('active') === worker
      };
      if (entry.states.length && entry.states[entry.states.length - 1].state === state) return entry;
      entry.states.push(sample);
      push('state', { objId: entry.objId, url: entry.url, state: state, source: sample.source });
      return entry;
    }

    function attach() {
      if (attached) return api;
      if (!registration) {
        errors.push('attach: нет registration');
        return api;
      }
      attached = true;
      attachedAt = now();
      baseActive = slot('active');
      push('attach', { scope: scope, activeObjId: baseActive ? describe(baseActive).objId : null,
                       activeUrl: baseActive ? describe(baseActive).url : '' });
      if (baseActive) push('active-at-attach', {
        activeUrl: describe(baseActive).url, sameAsCandidate: false,
        note: 'старый active запоминается по объекту и в список кандидатов не входит' });
      try {
        registration.addEventListener('updatefound', function () {
          sawUpdatefound = true;
          // Захват синхронный: если слот очистится сразу после рассылки, объект уже наш.
          var worker = slot('installing');
          push('updatefound', { installing: !!worker });
          if (!worker) {
            // Событие было, объекта нет: наблюдение потеряно. Считаем каждое
            // такое событие, чтобы несколько потерь не слились в одну.
            unobservedUpdatefound += 1;
            return;
          }
          var entry = adopt(worker, 'updatefound');
          if (entry) record(worker, 'updatefound');
        });
      } catch (error) {
        errors.push('updatefound-listener: ' + String((error && error.message) || error));
      }
      try {
        navigator.serviceWorker.addEventListener('controllerchange', function () {
          controllerChanges += 1;
          push('controllerchange', { controller: !!navigator.serviceWorker.controller,
                                     token: identity(navigator.serviceWorker.controller) });
        });
      } catch (error) {
        errors.push('controllerchange-listener: ' + String((error && error.message) || error));
      }
      var pending = slot('installing');
      if (pending) adopt(pending, 'installing-at-attach');
      return api;
    }

    function mark(name, extra) {
      var event = push('mark', { name: String(name || '') });
      if (extra) for (var key in extra) if (Object.prototype.hasOwnProperty.call(extra, key)) event[key] = extra[key];
      marks.push({ name: event.name, at: event.at, objId: event.objId || null });
      return event.at;
    }

    function copyStates(entry) {
      return entry.states.map(function (s) { return { state: s.state, at: s.at, source: s.source }; });
    }

    function serialize() {
      return JSON.stringify({
        scope: scope,
        chronology: chronology.slice(),
        marks: marks.slice(),
        objects: objects.map(function (entry) {
          return { objId: entry.objId, url: entry.url, source: entry.source, states: copyStates(entry) };
        })
      });
    }

    function restore(serialized) {
      if (!serialized) return api;
      var data = null;
      try {
        data = typeof serialized === 'string' ? JSON.parse(serialized) : serialized;
      } catch (error) {
        errors.push('restore: ' + String((error && error.message) || error));
        return api;
      }
      var previous = {
        objects: (data.objects || []).slice(),
        chronology: (data.chronology || []).slice(),
        marks: (data.marks || []).slice()
      };
      carried = previous;
      // Порядок ленты при переносе: события прошлого сеанса, затем РОВНО ОДНА
      // граница сеансов, затем события текущего. Граница раньше попадала в
      // текущую ленту дважды и вставала в её конец — порядок «до/после
      // перезагрузки» съезжал.
      var boundary = { type: 'session-boundary', at: now(),
                       carriedMarks: previous.marks.length,
                       carriedObjects: previous.objects.length };
      chronology = previous.chronology.concat([boundary]).concat(chronology);
      marks = previous.marks.concat(marks);
      return api;
    }

    function snapshot() {
      var active = slot('active');
      var waiting = slot('waiting');
      var installing = slot('installing');
      return {
        attached: attached,
        attachedAt: attachedAt,
        scope: scope,
        sawUpdatefound: sawUpdatefound,
        unobservedUpdatefound: unobservedUpdatefound,
        controllerChanges: controllerChanges,
        active: describe(active),
        waiting: waiting ? describe(waiting) : null,
        installing: installing ? describe(installing) : null,
        sameUrlCounts: objects.reduce(function (acc, entry) {
          acc[entry.url] = (acc[entry.url] || 0) + 1;
          return acc;
        }, {}),
        objects: objects.map(function (entry) {
          return { objId: entry.objId, url: entry.url, source: entry.source, states: copyStates(entry) };
        }),
        marks: marks.slice(),
        chronology: chronology.slice(),
        carried: carried,
        errors: errors.slice()
      };
    }

    function findTarget(targetObjId) {
      if (targetObjId) {
        for (var i = 0; i < objects.length; i++) if (objects[i].objId === targetObjId) return objects[i];
        return null;
      }
      // Без явной цели — ПЕРВЫЙ объект, у которого было состояние installing.
      // Повтор с тем же scriptURL целью не становится: подмены «последним» нет,
      // а при отсутствии такого объекта цели нет вообще (успех невозможен).
      for (var j = 0; j < objects.length; j++) {
        var seen = objects[j].states;
        for (var s = 0; s < seen.length; s++) if (seen[s].state === 'installing') return objects[j];
      }
      return null;
    }

    function verdict(input) {
      var arg = input || {};
      var reasons = [];
      if (!attached) reasons.push('listener-attached-after-break');
      else if (!sawUpdatefound) {
        reasons.push('listener-attached-after-break');
        reasons.push('no-updatefound-observed');
      }
      if (!baseActive && !errors.length) reasons.push('no-active-at-attach');
      var target = findTarget(arg.targetObjId);
      if (!target) reasons.push('no-installing-object-observed');
      if (target) {
        var states = target.states.map(function (s) { return s.state; });
        if (states.indexOf('installing') === -1) reasons.push('no-installing-state');
        for (var i = 0; i < states.length; i++) {
          if (TRANSIENT.indexOf(states[i]) !== -1) { reasons.push('transient-state-' + states[i]); break; }
        }
        if (states[states.length - 1] !== FINAL_BAD) reasons.push('no-final-redundant');
      }
      var active = slot('active');
      if (baseActive && active !== baseActive) reasons.push('active-replaced');
      if (target && active === target.worker) reasons.push('candidate-is-active');
      if (slot('waiting')) reasons.push('waiting-present');
      var keys = arg.cacheKeys;
      if (!Array.isArray(keys)) reasons.push('cache-not-measured');
      else if (arg.incompleteCache && keys.indexOf(arg.incompleteCache) !== -1) reasons.push('incomplete-cache-present');
      if (errors.length && !target) reasons.push('slots-unreadable');
      var unique = [];
      for (var r = 0; r < reasons.length; r++) if (unique.indexOf(reasons[r]) === -1) unique.push(reasons[r]);
      return {
        ok: unique.length === 0,
        reasons: unique,
        targetObjId: target ? target.objId : null,
        chronology: chronology.slice(),
        objects: objects.map(function (entry) {
          return { objId: entry.objId, url: entry.url, source: entry.source, states: copyStates(entry) };
        }),
        marks: marks.slice(),
        errors: errors.slice()
      };
    }

    var api = {
      attach: attach,
      mark: mark,
      identity: identity,
      snapshot: snapshot,
      verdict: verdict,
      serialize: serialize,
      restore: restore
    };
    return api;
  }

  var exported = { createLifecycle: createLifecycle };
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
  if (root) root.QA49Lifecycle = exported;
})(typeof globalThis !== 'undefined' ? globalThis : this);"""

# Установка наблюдателя: библиотека + привязка к текущей регистрации по
# области видимости. Ставится ДО обрыва, поэтому события до обрыва
# отделяются от событий установки по метке break.
JS_LIFECYCLE_ATTACH = ('(async () => {\n' + JS_LIFECYCLE_LIB + '\n' + r"""
  const scope = __QA49_SCOPE__;
  const registration = await navigator.serviceWorker.getRegistration(scope);
  if (!registration) return {attached: false, reason: 'no-registration'};
  const now = () => Math.round(performance.timeOrigin + performance.now());
  globalThis.__qa49Lifecycle = QA49Lifecycle.createLifecycle({
    registration: registration, scope: scope, now: now});
  __qa49Lifecycle.attach();
  const snap = __qa49Lifecycle.snapshot();
  return {attached: snap.attached, scope: scope, active: snap.active,
          waiting: snap.waiting, installing: snap.installing,
          sawUpdatefound: snap.sawUpdatefound};
})()""")

JS_LIFECYCLE_MARK = r"""(name) => __qa49Lifecycle.mark(name)"""
JS_LIFECYCLE_SNAPSHOT = r"""() => __qa49Lifecycle.snapshot()"""
JS_LIFECYCLE_SERIALIZE = r"""() => __qa49Lifecycle.serialize()"""
JS_LIFECYCLE_RESTORE = r"""(state) => {
  __qa49Lifecycle.restore(state);
  return __qa49Lifecycle.snapshot();
}"""
JS_LIFECYCLE_VERDICT = r"""async (arg) => {
  const keys = await caches.keys();
  return __qa49Lifecycle.verdict({cacheKeys: keys, incompleteCache: arg.cache,
                                  targetObjId: arg.target});
}"""

# Ожидание redundant ИМЕННО зафиксированной цели при прежних условиях:
# installing/waiting нет, неполного кэша 107 нет. Таймаут задаёт сценарий.
JS_LIFECYCLE_WAIT_REDUNDANT = r"""async (arg) => {
  const registration = await navigator.serviceWorker.getRegistration(arg.scope);
  if (!registration) return false;
  if (registration.installing || registration.waiting) return false;
  const keys = await caches.keys();
  if (arg.cache107 && keys.indexOf(arg.cache107) !== -1) return false;
  const snap = __qa49Lifecycle.snapshot();
  const entry = (snap.objects || []).filter((o) => o.objId === arg.objId)[0];
  if (!entry) return false;
  const states = (entry.states || []).map((s) => s.state);
  return states.length > 0 && states[states.length - 1] === 'redundant';
}"""

# №84: снимок ПОВТОРНОЙ установки в текущем документе (после перезагрузки во
# время обрыва). Берутся только объекты ЭТОГО наблюдателя (snapshot.objects),
# объекты из прежнего документа (carried) целью не считаются. Собираются ВСЕ
# объекты попытки по порядку появления: новый объект не должен спрятаться за
# прежним, уже дошедшим до redundant. Дополнительно снимаются слоты регистрации,
# неполный кэш 107, активный воркер и очередь с тем же id. Ничего не меняет: ни
# приложение, ни обрыв, ни origin, ни защиту.
JS_REPEAT_COLLECT = r"""
  const registration = await navigator.serviceWorker.getRegistration(arg.scope);
  const lifecycle = (globalThis.__qa49Lifecycle && __qa49Lifecycle.snapshot)
    ? globalThis.__qa49Lifecycle : null;
  const snap = lifecycle ? lifecycle.snapshot() : null;
  const objects = (snap && snap.objects) || [];
  const attempts = objects.filter((o) => o.source === 'updatefound'
    || o.source === 'installing-at-attach').map((o) => {
      const seen = (o.states || []).map((s) => s.state);
      return {objId: o.objId, source: o.source, states: seen,
              lastState: seen.length ? seen[seen.length - 1] : null};
    });
  const newest = attempts.length ? attempts[attempts.length - 1] : null;
  // Сколько updatefound пришло без пойманного объекта. null — наблюдатель
  // старой формы: тогда потеря выводится из sawUpdatefound без объектов.
  const unobserved = (snap && typeof snap.unobservedUpdatefound === 'number')
    ? snap.unobservedUpdatefound : null;
  // Идентичность контроллера и активного воркера — СИНХРОННО, без опроса
  // сообщением: снимок перед снятием берётся под conn_lock origin. Токен
  // объекта даёт наблюдатель, URL — только запасной признак: у 106 и 107
  // адрес скрипта одинаков, и по нему смену версии не увидеть.
  const controllerWorker = navigator.serviceWorker.controller;
  const activeWorker = registration && registration.active;
  const ident = (worker) => {
    if (!worker) return null;
    try {
      if (lifecycle && typeof lifecycle.identity === 'function') {
        return lifecycle.identity(worker);
      }
    } catch (error) { /* ниже — запасной признак по URL */ }
    return String(worker.scriptURL || '');
  };
  const controllerIdentity = ident(controllerWorker);
  const activeIdentity = ident(activeWorker);
  const controllerChanges = (snap && typeof snap.controllerChanges === 'number')
    ? snap.controllerChanges : null;
  const keys = await caches.keys();
  let pending = null;
  try {
    const journal = offlineJournalRead();
    pending = {pending: journal.filter((item) => item.status === 'pending').length,
               ids: journal.filter((item) => item.status === 'pending').map((item) => item.id)};
  } catch (error) {
    pending = {error: String((error && error.message) || error)};
  }
"""

JS_REPEAT_INSTALL_STATE = ('async (arg) => {' + JS_REPEAT_COLLECT + r"""
  const status = async (worker) => {
    if (!worker) return null;
    return await new Promise((resolve) => {
      const channel = new MessageChannel();
      const timer = setTimeout(() => resolve(null), 3000);
      channel.port1.onmessage = (event) => { clearTimeout(timer); resolve(event.data); };
      try { worker.postMessage({type: 'WORKING_TEST_PWA_STATUS'}, [channel.port2]); }
      catch (_) { clearTimeout(timer); resolve(null); }
    });
  };
  const reply = await status(registration && registration.active);
  return {
    registration: !!registration,
    attached: !!(snap && snap.attached),
    sawUpdatefound: !!(snap && snap.sawUpdatefound),
    updatefoundUnobserved: unobserved,
    attempt: newest ? {objId: newest.objId, source: newest.source,
                       states: newest.states} : null,
    attempts: attempts,
    lastState: newest ? newest.lastState : null,
    installing: !!(registration && registration.installing),
    waiting: !!(registration && registration.waiting),
    cache107: keys.indexOf(arg.cache107) !== -1,
    controller: !!navigator.serviceWorker.controller,
    controllerIdentity: controllerIdentity,
    activeIdentity: activeIdentity,
    controllerChanges: controllerChanges,
    activeVersion: (reply && typeof reply.version === 'string') ? reply.version : null,
    activeComplete: !!reply && reply.complete === true,
    pending: pending
  };
}""")

# Лёгкий снимок перед снятием обрыва: те же слоты, объекты и кэш, но БЕЗ
# опроса воркера сообщением. Опрос ждёт ответа до трёх секунд, а снимок
# берётся под conn_lock origin; держать этот lock три секунды нельзя.
JS_REPEAT_QUICK_STATE = ('async (arg) => {' + JS_REPEAT_COLLECT + r"""
  return {
    registration: !!registration,
    attached: !!(snap && snap.attached),
    sawUpdatefound: !!(snap && snap.sawUpdatefound),
    updatefoundUnobserved: unobserved,
    attempt: newest ? {objId: newest.objId, source: newest.source,
                       states: newest.states} : null,
    attempts: attempts,
    lastState: newest ? newest.lastState : null,
    installing: !!(registration && registration.installing),
    waiting: !!(registration && registration.waiting),
    cache107: keys.indexOf(arg.cache107) !== -1,
    controller: !!navigator.serviceWorker.controller,
    controllerIdentity: controllerIdentity,
    activeIdentity: activeIdentity,
    controllerChanges: controllerChanges,
    pending: pending
  };
}""")


def js_lifecycle_attach(scope: str) -> str:
    """Текст установки наблюдателя для конкретной области видимости."""
    return JS_LIFECYCLE_ATTACH.replace('__QA49_SCOPE__', json.dumps(scope))


def lifecycle_attach(page, scope):
    return page.evaluate(js_lifecycle_attach(scope))


def lifecycle_mark(page, name):
    """Отметка на общей ленте наблюдателя; возвращает время в миллисекундах."""
    return page.evaluate(JS_LIFECYCLE_MARK, name)


def lifecycle_snapshot(page):
    return page.evaluate(JS_LIFECYCLE_SNAPSHOT)


def lifecycle_serialize(page):
    return page.evaluate(JS_LIFECYCLE_SERIALIZE)


def lifecycle_restore(page, state):
    return page.evaluate(JS_LIFECYCLE_RESTORE, state)


def lifecycle_verdict(page, cache, target=None):
    """Вердикт по конкретному объекту: что на самом деле случилось с воркером."""
    return page.evaluate(JS_LIFECYCLE_VERDICT, {'cache': cache, 'target': target})


def lifecycle_capture(page, result, label):
    """Кладёт хронологию в итог; при исключении сохраняет причину, а не молчит."""
    try:
        snapshot = lifecycle_snapshot(page)
    except Exception as error:
        snapshot = {'error': str(error)}
    result.setdefault('lifecycle', {})[label] = snapshot
    return snapshot


def document_diag(page, result, label):
    """Пассивная метка документа: различает повторную навигацию и версию."""
    try:
        data = page.evaluate(JS_DIAG)
    except Exception as error:
        data = {'error': str(error).splitlines()[0][:200]}
    result.setdefault('documentDiag', []).append({'at': label, 'data': data})
    return data


def lifecycle_target(snapshot, boundary_at):
    """Первый объект updatefound с installing, начавшийся после метки обрыва.

    Идентификатор фиксируется один раз и дальше не подменяется повтором с тем
    же scriptURL. Ранние (до обрыва) события целью не становятся; если такого
    объекта нет, цели нет — успех без цели запрещён.
    """
    for entry in (snapshot.get('objects') or []):
        if entry.get('source') != 'updatefound':
            continue
        states = entry.get('states') or []
        if not states or states[0].get('state') != 'installing':
            continue
        at = states[0].get('at')
        if boundary_at is not None and at is not None and at < boundary_at:
            continue
        return entry.get('objId')
    return None


def lifecycle_partition(snapshot, break_at):
    """Делит состояния конкретных объектов на «до обрыва» и «после»."""
    before, after = [], []
    for entry in (snapshot.get('objects') or []):
        for sample in (entry.get('states') or []):
            row = {'objId': entry.get('objId'), 'state': sample.get('state'),
                   'at': sample.get('at')}
            at = sample.get('at')
            if break_at is None or at is None or at < break_at:
                before.append(row)
            else:
                after.append(row)
    marks = snapshot.get('marks') or []

    def is_before(mark):
        at = mark.get('at')
        # Метка самого обрыва стоит на границе и относится к «до», иначе
        # разделение «до/после» съезжает на одну отметку.
        return break_at is None or at is None or at <= break_at

    return {'breakAt': break_at, 'statesBefore': before, 'statesAfter': after,
            'marksBefore': [m.get('name') for m in marks if is_before(m)],
            'marksAfter': [m.get('name') for m in marks if not is_before(m)]}


class Checks:
    def __init__(self):
        self.rows = []
        self.failed = 0

    def check(self, condition, name, detail=''):
        ok = bool(condition)
        self.rows.append({'ok': ok, 'name': name, 'detail': detail})
        if not ok:
            self.failed += 1
        print(('  ok   ' if ok else '  FAIL ') + name + ((' — ' + str(detail)) if (detail and not ok) else ''))
        return ok

    def fatal(self, condition, name, detail=''):
        if not self.check(condition, name, detail):
            raise ScenarioFailure(name + (': ' + str(detail) if detail else ''))

    def summary(self):
        return {'total': len(self.rows), 'failed': self.failed,
                'rows': self.rows}


def now() -> str:
    return time.strftime('%H:%M:%S')


def wait_for(checks: Checks, page, expression, timeout, description, arg=None,
             deadline=None):
    shared_deadline = deadline is not None
    if shared_deadline:
        # Ожидания жизненного цикла: общий абсолютный дедлайн по монотонным
        # часам, как в Origin.stop(). Внутри дедлайн не обновляется.
        clock = time.monotonic
        def bounded_pause(max_ms):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return
            page.wait_for_timeout(max(0.0, min(float(max_ms), remaining * 1000.0)))
    else:
        # Все прочие вызовы: прежнее поведение по стенным часам.
        deadline = time.time() + timeout
        clock = time.time
    last_error = None
    while clock() < deadline:
        try:
            value = page.evaluate(expression, arg) if arg is not None else page.evaluate(expression)
        except Exception as error:  # context destroyed by the expected reload
            last_error = error
            if 'Execution context was destroyed' in str(error) or 'Target closed' in str(error):
                if shared_deadline:
                    bounded_pause(200.0)
                else:
                    time.sleep(0.2)
                continue
            raise
        # JS_WAIT_SW возвращает объект ВСЕГДА, в том числе {ready:false, reply:null}.
        # Раньше проверялось только «значение истинно», любой такой объект
        # принимался за готовность, и следующая строка падала на None.get.
        ready = bool(value) and (not isinstance(value, dict) or value.get('ready') is True)
        if ready:
            # Результат после истечения общего дедлайна не принимается.
            if not shared_deadline or clock() < deadline:
                return value
            break
        if shared_deadline:
            bounded_pause(150.0)
        else:
            time.sleep(0.15)
    raise ScenarioFailure(f'не дождались: {description}'
                          + (f' (последняя ошибка: {last_error})' if last_error else ''))


def repeat_attempts(state) -> list:
    """Все объекты установки ЭТОГО документа, от старых к новым.

    Сценарий снимает их списком, а не первым: у перезагрузки во время обрыва
    попыток может быть несколько (прежняя дошла до redundant, новая только
    началась). Прежний снимок одного объекта ``attempt`` поддерживается, чтобы
    решение можно было проверить на кадре старой формы. Объекты прежнего
    документа (carried) сюда не попадают: они лежат отдельно.
    """
    rows = state.get('attempts')
    if isinstance(rows, list):
        return rows
    single = state.get('attempt')
    if single:
        return [{'objId': single.get('objId'), 'source': single.get('source'),
                 'states': single.get('states') or [],
                 'lastState': state.get('lastState')}]
    return []


class RepeatWatch:
    """Память наблюдения за объектами установки между снимками одной фазы.

    Объекты текущего документа в наблюдателе только добавляются. Если прежде
    виденный объект исчез из снимка, наблюдение потеряно: ждать redundant
    больше не у чего, а «попытки не было» утверждать нельзя — это отказ.
    """

    def __init__(self):
        self.seen = {}

    def observe(self, state) -> list:
        """Запоминает объекты снимка и возвращает исчезнувшие id."""
        current = {row.get('objId'): row for row in repeat_attempts(state)}
        vanished = sorted(str(obj) for obj in self.seen if obj not in current)
        self.seen.update(current)
        return vanished


def repeat_install_decision(state, build, op_id, watch=None):
    """Решение по одному снимку повторной установки после перезагрузки (№84).

    Возвращает {'action': ..., 'reasons': [...]}:
      'fail'    — доказанный отказ, ожидание не поможет: нет регистрации,
                  потеряно наблюдение (в том числе updatefound без пойманного
                  объекта и исчезнувший из снимка объект), пропала очередь с
                  тем же id, ушёл контроллер или активным стал другой воркер,
                  появился ожидающий воркер;
      'normal'  — попытки нет, updatefound не было и неполного кэша 107 нет:
                  штатный путь;
      'settled' — ВСЕ объекты установки этого документа дошли до redundant,
                  слоты пусты, кэша 107 нет, активен прежний полный 106,
                  очередь с тем же id цела;
      'wait'    — установка или уборка ещё идёт: ждать до общего срока.
    Зависание в 'wait' до срока — отказ в вызывающем цикле, а не успех.

    Потеря наблюдения — всегда отказ, даже при чистом кэше 107 и даже если
    прежде виденный объект уже дошёл до redundant: ложный успех запрещён.
    """
    if not state.get('registration'):
        return {'action': 'fail', 'reasons': ['no-registration']}
    if not state.get('attached'):
        return {'action': 'fail', 'reasons': ['observation-lost']}
    pending = state.get('pending') or {}
    if (pending.get('error') or pending.get('pending') != 1
            or pending.get('ids') != [op_id]):
        return {'action': 'fail', 'reasons': ['queue-lost']}
    if not state.get('controller'):
        return {'action': 'fail', 'reasons': ['controller-lost']}
    version = state.get('activeVersion')
    if version is not None and version != build:
        return {'action': 'fail', 'reasons': ['controller-changed']}
    active_ok = version == build and state.get('activeComplete') is True
    if state.get('waiting'):
        return {'action': 'fail', 'reasons': ['waiting-present']}
    attempts = repeat_attempts(state)
    vanished = watch.observe(state) if watch is not None else []
    if vanished:
        return {'action': 'fail', 'reasons': ['object-vanished'],
                'vanished': vanished}
    unobserved = state.get('updatefoundUnobserved')
    if unobserved is None:
        unobserved = 1 if (state.get('sawUpdatefound') and not attempts) else 0
    if unobserved:
        return {'action': 'fail', 'reasons': ['updatefound-unobserved'],
                'unobserved': unobserved}
    cache = bool(state.get('cache107'))
    installing = bool(state.get('installing'))
    reasons = []
    if not active_ok:
        reasons.append('active-not-confirmed')
    if installing:
        reasons.append('installing')
    if cache:
        reasons.append('incomplete-cache-present')
    if not attempts:
        if reasons:
            if installing:
                reasons[reasons.index('installing')] = 'unobserved-install'
            return {'action': 'wait', 'reasons': reasons}
        return {'action': 'normal', 'reasons': []}
    newest = attempts[-1]
    if newest.get('lastState') != 'redundant':
        reasons.insert(0, 'awaiting-redundant')
    older_active = [row.get('objId') for row in attempts[:-1]
                    if row.get('lastState') != 'redundant']
    if older_active:
        reasons.append('older-attempt-active')
    if reasons:
        return {'action': 'wait', 'reasons': reasons}
    return {'action': 'settled', 'reasons': []}


REPEAT_RESOLVED = ('normal', 'settled')


def await_repeat_install(page, result, label, scope, cache107, build, op_id, deadline,
                         watch=None):
    """Разрешить повторную установку текущего документа до общего срока.

    При наличии установки ждёт redundant ВСЕХ объектов этого документа
    (updatefound или installing-at-attach, но не carried), а не первого.
    Без попытки и кэша 107 — штатный путь без ожидания. Отказ при зависании,
    потере наблюдения (updatefound без объекта или исчезнувший объект),
    остатке кэша, waiting, смене контроллера или потере очереди. Дедлайн
    монотонный и общий на все вызовы этой фазы: он не обновляется внутри.
    Память наблюдения ``watch`` можно передать снаружи, чтобы потеря объекта
    между ожиданием и снятием обрыва тоже была видна.
    """
    if watch is None:
        watch = RepeatWatch()
    while True:
        state = page.evaluate(JS_REPEAT_INSTALL_STATE,
                              {'scope': scope, 'cache107': cache107})
        decision = repeat_install_decision(state, build, op_id, watch)
        result.setdefault('repeatInstall', {})[label] = {'decision': decision, 'state': state}
        if decision['action'] in REPEAT_RESOLVED:
            print(f'  ..   повторная установка [{label}]: {decision["action"]}')
            return decision['action'], state
        if decision['action'] == 'fail':
            raise ScenarioFailure('повторная установка [' + label + ']: '
                                  + ', '.join(decision['reasons']))
        if time.monotonic() >= deadline:
            raise ScenarioFailure('повторная установка [' + label + '] не '
                                  'разрешилась до срока: '
                                  + ', '.join(decision['reasons']))
        page.wait_for_timeout(100)


def merge_active(quick: dict, full: dict) -> dict:
    """Лёгкий снимок перед снятием + доказательство активного воркера.

    В лёгком снимке нет версии и полноты активного воркера намеренно: их
    добывает только опрос сообщением, который может ждать до трёх секунд.
    Берутся они из полного снимка, снятого непосредственно перед этим, а все
    изменчивые поля (слоты, объекты установки, кэш, очередь) — из свежего.

    Но брать версию из прежнего снимка можно только если между снимками
    контроллер и активный воркер остались ТЕМИ ЖЕ объектами. Иначе «активен
    полный 106» опиралось бы на устаревшие данные: контроллер уже сменился на
    другой воркер. Поэтому оба снимка несут токен объекта контроллера и
    активного воркера (наблюдатель страницы, синхронно, без опроса
    сообщением) и счётчик смены контроллера; любое расхождение — отказ.
    """
    if bool(quick.get('controller')) != bool(full.get('controller')):
        raise ScenarioFailure('контроллер есть только в одном из снимков: '
                              'полный=%r, свежий=%r'
                              % (bool(full.get('controller')),
                                 bool(quick.get('controller'))))
    for field, name in (('controllerIdentity', 'объект контроллера'),
                        ('activeIdentity', 'объект активного воркера'),
                        ('controllerChanges', 'счётчик смены контроллера')):
        if quick.get(field) != full.get(field):
            raise ScenarioFailure('между полным и быстрым снимком сменился %s '
                                  '(%s: %r -> %r)'
                                  % (name, field, full.get(field),
                                     quick.get(field)))
    merged = dict(quick)
    version = full.get('activeVersion')
    complete = full.get('activeComplete')
    merged['activeVersion'] = version
    merged['activeComplete'] = complete
    merged['active'] = {'version': version, 'complete': complete}
    return merged


BUSY_WAIT_SECONDS = 0.05


def settle_before_recover(page, result, origin, label, scope, cache107, build,
                          op_id, deadline):
    """Довести повторную установку до конца и снять обрыв без busy-соединений.

    Порядок:
      1. Ждём разрешения установки на ОБЩЕМ монотонном сроке (том же, что у
         проверок после перезагрузки): redundant всех текущих объектов, а без
         попытки и без кэша 107 — штатный путь.
      2. Под ``conn_lock`` origin проверяем, что занятых соединений нет, и
         снимаем лёгкий снимок НЕПОСРЕДСТВЕННО перед снятием обрыва:
         installing=False, кэша 107 нет, ожидающего нет, в очереди тот же id,
         активен полный 106, все объекты установки сняты.
      3. ``origin.end_break()`` вызывается в том же удержании ``conn_lock``.
         Обработчик origin отмечает соединение busy под этим же lock ДО
         чтения fault, поэтому новый запрос не проскочит между снимком и
         снятием, а запрос, уже прочитавший fault, обязан дописать ответ до
         записи recover. Иначе после recover оставался бы записанный 503.
         Порядок блокировок здесь один: conn_lock -> lock (его берёт
         end_break). Обратного порядка в qa49_origin нет: _conn_mark держит
         conn_lock коротко и не берёт lock.
    """
    started = time.monotonic()
    watch = RepeatWatch()
    while True:
        action, full_state = await_repeat_install(page, result, label, scope,
                                                  cache107, build, op_id, deadline,
                                                  watch=watch)
        decision = None
        with origin.conn_lock:
            busy = [conn for conn in origin.active_conns
                    if origin.conn_state.get(conn, 'idle') == 'busy']
            if busy:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise ScenarioFailure('перед снятием обрыва занятых '
                                          'соединений: %d' % len(busy))
                origin.conn_cond.wait(min(remaining, BUSY_WAIT_SECONDS))
                continue
            quick = page.evaluate(JS_REPEAT_QUICK_STATE,
                                  {'scope': scope, 'cache107': cache107})
            merged = merge_active(quick, full_state)
            decision = repeat_install_decision(merged, build, op_id, watch)
            result.setdefault('repeatInstall', {})[label + 'AtBreak'] = {
                'decision': decision, 'state': merged}
            if decision['action'] in REPEAT_RESOLVED:
                result['stateBeforeRecover'] = merged
                origin.end_break()
                result['recoverBarrier'] = {
                    'busy': 0, 'connections': len(origin.active_conns),
                    'controllerIdentity': merged.get('controllerIdentity'),
                    'activeIdentity': merged.get('activeIdentity'),
                    'controllerChanges': merged.get('controllerChanges'),
                    'waitedMs': round((time.monotonic() - started) * 1000.0)}
                print(f'  ..   установка перед снятием [{label}]: '
                      f'{decision["action"]}')
                return decision['action'], merged
        if time.monotonic() >= deadline:
            raise ScenarioFailure('перед снятием обрыва состояние не '
                                  'подтвердилось: '
                                  + ', '.join(decision['reasons']))
        page.wait_for_timeout(50)


def manifest_records(artifact, origin: str):
    """[(pathname, sha256)] для сверки Cache Storage с манифестом."""
    return [('/' + rel, sha) for rel, sha in artifact.sha.items()]


def cache_name(build: str) -> str:
    return 'samosval-working-test-shell-' + build


def marker_path(build: str) -> str:
    return '/working-test/.complete-' + build


def document_marker_problem(fresh_document, where):
    """Маркер документа: True — новый, False — прежний, None — не измерялся.

    None обязателен: без фактического измерения нельзя выдать смену документа
    за доказанную.
    """
    if fresh_document is True:
        return None
    if fresh_document is None:
        return '%s: маркер документа не измерялся — смена не доказана' % where
    return '%s: остался прежний документ' % where


def document_switch_proof(records, *, page_path, initial_generation, initial_sha,
                          target_generation, target_build, target_sha,
                          recover_boundary, offline_boundary, fresh_document,
                          controller_build, page_url, expected_url):
    """Доказательство смены главного документа после recover и до offline.

    Одних URL, контроллера и сетевого HTML 107 same-origin недостаточно:
    они не отличают новый документ от прежнего с обновлённым содержимым.
    Поэтому обязателен независимый маркер, поставленный ДО снятия обрыва и
    исчезнувший после recover (fresh_document is True). Окно доказательства
    задаётся только динамическими границами (recover_boundary, offline_boundary);
    жёстких номеров записей нет. Установочный запрос воркера (mode=cors) не
    засчитывается. Дополнительно требуются: первичная навигация 106, сетевой
    HTML 107 same-origin с верным SHA, активный контроллер 107 и тот же адрес.
    """
    problems = []
    marker = document_marker_problem(fresh_document, 'recover')
    if marker:
        problems.append(marker)
    initial = [r for r in records
               if r.get('provenance') == 'page_nav'
               and r.get('path') == page_path
               and r.get('generation') == initial_generation
               and r.get('status') == 200
               and r.get('dest') == 'document'
               and r.get('mode') == 'navigate'
               and r.get('proxy') == 'absolute'
               and r.get('sha256') == initial_sha]
    if not initial:
        problems.append('нет первичной page_nav %s (%s)' % (initial_generation, page_path))
    network_html = [r for r in records
                    if r.get('provenance') == 'sw_fetch'
                    and r.get('path') == page_path
                    and r.get('generation') == target_generation
                    and r.get('status') == 200
                    and r.get('mode') == 'same-origin'
                    and r.get('sha256') == target_sha
                    and recover_boundary < r.get('seq', 0) <= offline_boundary]
    if not network_html:
        problems.append('в окне recover..offline нет сетевого HTML %s same-origin '
                        'с SHA %s' % (target_generation, str(target_sha)[:16]))
    if controller_build != target_build:
        problems.append('контроллер %r, а не %r' % (controller_build, target_build))
    if page_url != expected_url:
        problems.append('адрес страницы %r, а не %r' % (page_url, expected_url))
    return {'ok': not problems, 'problems': problems,
            'initialNav': [r.get('seq') for r in initial],
            'networkHtml': [r.get('seq') for r in network_html],
            'freshDocument': fresh_document,
            'controller': controller_build, 'url': page_url}


def offline_navigation_proof(records, *, page_path, page_url, expected_url, build,
                             target_build, controller, cache_ok, origin_stopped,
                             offline_boundary, fresh_document):
    """Офлайн: отдельная новая навигация по тому же адресу и прежним SHA.

    Origin уже остановлен, поэтому доказательство не опирается на его ответ.
    Нужны: новый документ после перезагрузки (свой маркер, независимый от
    recover), тот же адрес, сборка 107, активный контроллер, полный кэш 107 и
    ни одной выдачи HTML после офлайн-границы.
    """
    problems = []
    marker = document_marker_problem(fresh_document, 'offline')
    if marker:
        problems.append(marker)
    if page_url != expected_url:
        problems.append('адрес офлайн-страницы %r, а не %r' % (page_url, expected_url))
    if build != target_build:
        problems.append('офлайн-страница объявляет %r, а не %r' % (build, target_build))
    if controller is not True:
        problems.append('офлайн-страница не управляется service worker')
    if not cache_ok:
        problems.append('кэш 107 неполон или SHA не сходится')
    if not origin_stopped:
        problems.append('origin не остановлен: офлайн-доказательство недействительно')
    served = [r for r in records
              if r.get('seq', 0) > offline_boundary
              and r.get('path') == page_path
              and r.get('status') == 200]
    if served:
        problems.append('после офлайн-границы origin выдал HTML: %s'
                        % [r.get('seq') for r in served])
    return {'ok': not problems, 'problems': problems, 'url': page_url,
            'freshDocument': fresh_document}



def install_browser_launcher():
    """Штатный Chromium Playwright; локальные GPU-модули не используются."""

    def launch(play, headless, chromium_sandbox, args, executable_path=None):
        options = {'headless': headless, 'chromium_sandbox': chromium_sandbox,
                   'args': args}
        if executable_path:
            options['executable_path'] = executable_path
        return play.chromium.launch(**options)

    def renderer_of(page):
        # Строка отрисовки пишется в итог для доказательства, что страница
        # живая. Модель видеокарты здесь не утверждается: в CI её нет.
        try:
            text = page.evaluate(
                "() => { const c = document.createElement('canvas');"
                " const gl = c.getContext('webgl') || c.getContext('experimental-webgl');"
                " if (!gl) { return 'no-webgl-context'; }"
                " const ext = gl.getExtension('WEBGL_debug_renderer_info');"
                " return ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL))"
                " : 'renderer-hidden'; }")
        except Exception as error:  # noqa: BLE001 — строка нужна и при сбое
            return 'renderer-unavailable: ' + str(error)
        return str(text)

    return launch, renderer_of


def load_ci_sets(options) -> dict:
    """Два комплекта из аргументов: сборки ожидаемые, разные, не прежняя.

    Каталоги только читаются: ArtifactSet сверяет манифест с байтами файлов
    на диске и падает при любом расхождении. Ничего не собирается.
    """
    if options.expect_build106 != BUILD_106:
        raise ScenarioFailure('комплект 106 ждётся только сборки %s, получено %s'
                              % (BUILD_106, options.expect_build106))
    pairs = (('106', options.root106, options.manifest106),
             ('107', options.root107, options.manifest107))
    for label, root, manifest in pairs:
        if not os.path.isdir(root):
            raise ScenarioFailure('нет каталога комплекта %s: %s' % (label, root))
        if not os.path.isfile(manifest):
            raise ScenarioFailure('нет манифеста комплекта %s: %s' % (label, manifest))
    sets = {106: ArtifactSet('106', options.root106, options.manifest106),
            107: ArtifactSet('107', options.root107, options.manifest107)}
    expected = {106: options.expect_build106, 107: options.expect_build107}
    for label, artifact in sets.items():
        if artifact.build != expected[label]:
            raise ScenarioFailure('комплект %s: сборка %s не совпала с ожидаемой %s'
                                  % (label, artifact.build, expected[label]))
        if artifact.build == OLD_BUILD:
            raise ScenarioFailure('комплект %s — прежняя сборка %s с дефектом'
                                  % (label, OLD_BUILD))
        if artifact.sw_version() != artifact.build:
            raise ScenarioFailure('комплект %s: VERSION воркера не равен сборке %s'
                                  % (label, artifact.build))
        if artifact.version_json().get('build') != artifact.build:
            raise ScenarioFailure('комплект %s: version.json не равен сборке %s'
                                  % (label, artifact.build))
        if not artifact.channel.startswith('working-'):
            raise ScenarioFailure('комплект %s: неожиданный канал %r'
                                  % (label, artifact.channel))
    if sets[106].build == sets[107].build:
        raise ScenarioFailure('комплекты совпали по сборке %s: это не обновление'
                              % sets[106].build)
    return sets


HERE = os.path.dirname(os.path.abspath(__file__))


def unique_out_dir(options) -> str:
    """Только новый уникальный каталог: существующий не перезаписывается."""
    if options.out:
        out = os.path.abspath(options.out)
    else:
        out = os.path.join(tempfile.gettempdir(),
                           'update-break-run-' + time.strftime('%Y%m%d-%H%M%S') + '-' + str(os.getpid()))
    try:
        os.makedirs(out, exist_ok=False)
    except FileExistsError:
        raise ScenarioFailure('каталог итога уже существует: ' + out)
    return out


API_LINE_PATH = '/api/v1/line/operations'
API_GAMES_PATH = '/api/v1/games'
CONSOLE_CONTROL_KINDS = ('bad-receipt', 'line-503')
CONSOLE_PHASES = {'bad-receipt': ('online-106',),
                  'line-503': ('online-106', 'break')}


def positive_int(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def console_record(message, phase: dict, boundary_seq: int, origin: str) -> dict:
    """Одна ошибка консоли с полями для строгой привязки, без обрезания.

    URL берётся только из location(); при пустом адресе он остаётся пустым —
    по тексту ничего не догадываемся. Граница seq — только порядок события.
    """
    location = {}
    try:
        location = message.location or {}
    except Exception:
        location = {}
    url = location.get('url')
    return {
        'phase': phase.get('name'),
        'at': round(time.time(), 3),
        'url': url if isinstance(url, str) else '',
        'line': location.get('lineNumber'),
        'column': location.get('columnNumber'),
        'seqBoundary': int(boundary_seq),
        'control': phase.get('control'),
        'opId': phase.get('opId'),
        'window': phase.get('window'),
        'windowStartSeq': phase.get('windowStart'),
        'type': message.type,
        'text': message.text,
    }


def strict_console_check(records, api_records, origin: str, windows=None) -> dict:
    """Строгая привязка ошибок консоли к попыткам журнала.

    Каждая попытка — отдельный целый положительный seq; каждая пара
    failed-load + replay получает свой seq, не больше обеих границ, и
    засчитывается один раз. URL failed-load 503 — ровно origin+API_LINE_PATH.
    Ранние сообщения окна берут ID из подтверждённой привязки windows, без
    догадок. auxiliary/games, чужой или неизвестный путь, неверная фаза,
    дубли, пропуск и лишние сообщения — красные.
    """
    prefix = origin.rstrip('/') + '/'
    base = origin.rstrip('/')
    windows = windows or {}
    problems, allowed = [], []

    def fail(item, why, **extra):
        entry = {'why': why}
        if item is not None:
            entry['record'] = item
        entry.update(extra)
        problems.append(entry)

    attempts = []
    seen_attempt_seq = set()
    for record in api_records or []:
        if not isinstance(record, dict) or record.get('provenance') != 'api':
            continue
        if record.get('method') != 'POST' or record.get('path') != API_LINE_PATH:
            continue
        status, mode = record.get('status'), record.get('api')
        if status == 200 and mode == 'bad-receipt':
            kind = 'bad-receipt'
        elif status == 503:
            kind = 'line-503'
        else:
            continue
        operation_id, seq = record.get('operation_id'), record.get('seq')
        if not isinstance(operation_id, str) or not operation_id:
            fail(None, 'попытка без operation_id', seq=seq, status=status)
            continue
        if not positive_int(seq):
            fail(None, 'некорректный seq попытки', opId=operation_id, status=status)
            continue
        if seq in seen_attempt_seq:
            fail(None, 'seq попытки повторяется', seq=seq, opId=operation_id)
            continue
        seen_attempt_seq.add(seq)
        attempts.append({'kind': kind, 'op': operation_id, 'seq': seq,
                         'status': status})

    if not attempts:
        fail(None, 'нет подтверждённых попыток в журнале')

    counted = [{'failed': 0, 'replay': 0, 'receipt': 0} for _ in attempts]
    seen_message = set()
    required = ('phase', 'at', 'url', 'seqBoundary', 'control', 'opId',
                'window', 'windowStartSeq', 'type', 'text')

    for item in records or []:
        if not isinstance(item, dict):
            fail(item, 'запись не объект')
            continue
        missing = [key for key in required if key not in item]
        if missing:
            fail(item, 'нет полей: ' + ','.join(missing))
            continue
        text = item['text'] if isinstance(item['text'], str) else ''
        if item['type'] != 'error':
            fail(item, 'тип не error')
            continue
        if not text.strip():
            fail(item, 'пустой текст')
            continue
        url = item['url'] if isinstance(item['url'], str) else ''
        if not url.startswith(prefix):
            fail(item, 'чужой или пустой адрес источника')
            continue
        path = url[len(base):]
        lowered = text.lower()
        if ('auxiliary' in path or path == API_GAMES_PATH
                or path.startswith(API_GAMES_PATH + '/')
                or 'auxiliary' in lowered or 'nas-games' in lowered):
            fail(item, 'auxiliary/games 503 не разрешается')
            continue
        control = item['control']
        if control not in CONSOLE_CONTROL_KINDS:
            fail(item, 'неизвестный контроль')
            continue
        if item['phase'] not in CONSOLE_PHASES[control]:
            fail(item, 'неверная фаза контроля')
            continue
        boundary = item['seqBoundary']
        if not positive_int(boundary):
            fail(item, 'некорректная граница seq')
            continue
        start = item['windowStartSeq']
        if not positive_int(start):
            fail(item, 'нет начала окна контроля')
            continue
        operation_id = item['opId']
        if operation_id is None:
            window = item['window']
            slot = windows.get(window) if positive_int(window) else None
            if not isinstance(slot, dict):
                fail(item, 'нет подтверждённой привязки окна')
                continue
            if slot.get('control') != control:
                fail(item, 'окно другого контроля')
                continue
            operation_id = slot.get('opId')
            if not isinstance(operation_id, str) or not operation_id:
                fail(item, 'окно без возвращённого ID')
                continue
        if not isinstance(operation_id, str) or not operation_id:
            fail(item, 'нет opId')
            continue
        candidates = [index for index, attempt in enumerate(attempts)
                      if attempt['kind'] == control and attempt['op'] == operation_id
                      and start <= attempt['seq'] <= boundary]
        if not candidates:
            fail(item, 'граница seq раньше запроса контроля')
            continue
        anchor = max(candidates, key=lambda index: attempts[index]['seq'])
        if control == 'bad-receipt':
            if path == API_LINE_PATH:
                fail(item, 'неизвестный путь для сообщения')
                continue
            if not ('invalid-api-response' in text and 'invalid-envelope' in text
                    and 'HTTP 200' in text and 'replayNasOfflineJournal' in text):
                fail(item, 'сообщение не соответствует контролю')
                continue
            kind = 'receipt'
        elif path == API_LINE_PATH:
            if not text.startswith(
                    'Failed to load resource: the server responded with a status of 503'):
                fail(item, 'сообщение не соответствует контролю')
                continue
            kind = 'failed'
        elif path.startswith('/api/'):
            fail(item, 'неизвестный путь API')
            continue
        elif 'NasClientError: api-http-503' in text and 'replayNasOfflineJournal' in text:
            kind = 'replay'
        else:
            fail(item, 'сообщение не соответствует контролю')
            continue
        fingerprint = (kind, boundary, text)
        if fingerprint in seen_message:
            fail(item, 'повторный зачёт по тому же seq')
            continue
        seen_message.add(fingerprint)
        counted[anchor][kind] += 1
        allowed.append(item)

    for index, attempt in enumerate(attempts):
        got = counted[index]
        if attempt['kind'] == 'bad-receipt':
            if got['receipt'] != 1:
                fail(None, 'не совпало число сообщений контроля',
                     opId=attempt['op'], seq=attempt['seq'],
                     expected={'receipt': 1}, got=dict(got))
        elif got['failed'] != 1 or got['replay'] != 1:
            fail(None, 'не совпало число сообщений контроля',
                 opId=attempt['op'], seq=attempt['seq'],
                 expected={'failed': 1, 'replay': 1}, got=dict(got))

    return {'ok': not problems, 'allowed': allowed, 'problems': problems,
            'attempts': attempts}


def fault_hit_problem(hit: dict) -> str:
    """Причина, по которой запись обрыва не подходит под критерии 1886–1897."""
    if hit.get('status') != 503:
        return 'status=%r' % (hit.get('status'),)
    if hit.get('provenance') != 'sw_fetch':
        return 'provenance=%r' % (hit.get('provenance'),)
    if hit.get('generation') != 107:
        return 'generation=%r' % (hit.get('generation'),)
    if hit.get('dest') != 'empty':
        return 'dest=%r' % (hit.get('dest'),)
    if hit.get('proxy') != 'absolute':
        return 'proxy=%r' % (hit.get('proxy'),)
    return ''


def fault_hits_problem(hits, boundary: int) -> list:
    """Нарушения среди ВСЕХ обрывов до снятия, включая поздние попытки.

    Снимок ранних обрывов видит только записи, накопленные к тому моменту, а
    проверка после снятия смотрит строго после границы. Обрыв, случившийся
    между ними, не проверялся ничем. Здесь те же критерии применяются ко
    всем записям до настоящей границы снятия (seq записи control/recover),
    а счёт кругов по 3 — ко всему набору: поздний неполный круг тоже нарушение.
    """
    alive = [hit for hit in hits if (hit.get('seq') or 0) <= boundary]
    problems = []
    if not (len(alive) >= 3 and len(alive) % 3 == 0):
        problems.append(('count', len(alive)))
    for hit in alive:
        reason = fault_hit_problem(hit)
        if reason:
            problems.append((hit.get('seq'), reason))
    return problems


def recover_boundary_from(records) -> int:
    """Граница снятия РАБОЧЕГО обрыва — первая запись recover после break.

    Значение читается уже после ``origin.end_break()``: запись пишется под
    тем же lock, что убирает обрыв. Поэтому любая попытка обрыва до снятия
    имеет seq меньше этой границы, а после снятия обрыва новых попыток быть
    не может. Прочитанное заранее ``origin.seq`` такой гарантии не даёт:
    между чтением и удалением оставалась щель.

    ``recover[-1]`` границей быть не может: на полном журнале последняя
    запись — служебная. Стенд снимает обрыв ещё раз в уборке, уже после
    ``control/stop-done`` (реальный журнал: рабочий recover 406, stop-done 550,
    служебный recover 551). Служебная граница сдвинула бы окно «до снятия»
    вправо и спрятала бы записанный после recover обрыв. Поэтому берётся
    ПЕРВАЯ запись снятия после последней записи ``control/break`` и только до
    начала остановки стенда; записей до остановки может быть несколько —
    рабочая всё равно первая.
    """
    control = [row for row in records if row.get('mode') == 'control']
    stop_seq = [row.get('seq') for row in control
                if row.get('action') in ('stop-begin', 'stop-done')
                and row.get('seq') is not None]
    stop_at = min(stop_seq) if stop_seq else None

    def before_stop(row):
        return stop_at is None or (row.get('seq') or 0) < stop_at

    recovers = [row for row in control
                if row.get('action') == 'recover' and before_stop(row)
                and row.get('seq') is not None]
    if not recovers:
        raise ScenarioFailure('в журнале нет записи снятия РАБОЧЕГО обрыва '
                              '(control/recover до остановки стенда)')
    breaks = [row.get('seq') for row in control
              if row.get('action') == 'break' and before_stop(row)
              and row.get('seq') is not None]
    if breaks:
        recovers = [row for row in recovers if row['seq'] > breaks[-1]]
        if not recovers:
            raise ScenarioFailure('обрыв не снят: после control/break нет '
                                  'control/recover')
    return recovers[0]['seq']


def run(options) -> int:
    # Пустые переменные дисплея тоже запрещены: проверяем только наличие
    # имени, а не его значение.
    for name in ('DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY'):
        if name in os.environ:
            raise ScenarioFailure('переменная ' + name + ' не должна быть задана вовсе (даже пустой)')

    sets = load_ci_sets(options)
    site = sets[106]
    delivery = sets[107]
    out_dir = unique_out_dir(options)
    log_path = os.path.join(out_dir, 'update-break-requests.jsonl')
    with open(log_path, 'x', encoding='utf-8'):
        pass
    origin = Origin(sets, log_path)
    origin.use_generation(106)
    origin.use_api(API_HTTP503)
    port = origin.start()
    base = origin.origin
    print(f'[{now()}] origin {base}: 106 build {site.build}, 107 build {delivery.build}')

    checks = Checks()
    phase = {'name': 'online-106', 'control': None, 'opId': None,
             'window': None, 'windowStart': None}
    # Граница «старт | приложение». Ноль — безопасное значение по умолчанию:
    # если прогон остановится до new_context, любая внешняя запись попадёт в
    # приложение и станет фатальной, а не «допущенной на старте».
    startup_boundary = 0
    result = {
        'startedAt': time.strftime('%Y-%m-%dT%H:%M:%S%z'),
        'origin': base,
        'fixtures': {'106': site.build, '107': delivery.build},
        'extraSha': {'106': dict(site.extra_sha), '107': dict(delivery.extra_sha)},
        'viewport': VIEWPORT,
        'checks': None,
        'externalRequests': [],
        'proxyBlocks': [],
        'pageErrors': [],
        'consoleErrors': [],
        'api': [],
        'queue': {},
        'files': {'requests': log_path, 'result': os.path.join(out_dir, 'update-break-result.json')},
    }
    external_requests = []
    page_requests = []
    page_errors = []
    console_errors = []
    console_windows = {}

    def route_handler(route):
        url = route.request.url
        if (url.startswith(base + '/') or url.startswith(('data:', 'about:'))
                or url.startswith(('chrome://', 'chrome-extension://', 'devtools://'))):
            route.continue_()
            return
        if len(external_requests) < MAX_EXTERNAL_LOG:
            external_requests.append({'url': url, 'method': route.request.method,
                                      'resourceType': route.request.resource_type,
                                      'phase': phase['name'], 'at': round(time.time(), 3)})
        route.abort('blockedbyclient')

    playwright = None
    browser = None
    context = None
    # Наблюдатель жизненного цикла может понадобиться уже в обработчике
    # исключения, поэтому страница инициализируется до try.
    page = None
    try:
        from playwright.sync_api import sync_playwright
        launch, renderer_of = install_browser_launcher()
        playwright = sync_playwright().start()
        proxy_args = [
            f'--proxy-server=http://127.0.0.1:{port}',
            PROXY_BYPASS,
            HOST_RULES,
        ]
        args = proxy_args + BROWSER_ARGS_BASE
        # NetLog здесь намеренно не включается: это диагностический артефакт
        # локального разбора, который пишет значения заголовков. Второй барьер
        # сети (журнал origin для CONNECT и внешних записей) остаётся и
        # оценивается теми же правилами qa49_netphase.py.
        # Никаких отключающих песочницу или изоляцию аргументов.
        checks.fatal(not any(a.startswith('--no-sandbox') or a.startswith('--disable-web-security')
                             for a in args),
                     'в аргументах браузера нет отключающих песочницу или безопасность')
        browser = launch(playwright, headless=True, chromium_sandbox=True, args=args,
                         executable_path=options.chromium)
        # Граница учёта фиксируется ДО создания тестового контекста: всё, что
        # прокси успел записать раньше, — старт браузера, всё после — работа
        # приложения и его воркера. Один стартовый blocked CONNECT 403 до
        # границы допускается для сбора доказательств поведения (общий вердикт
        # сетевой чистоты при этом остаётся красным, код 4).
        startup_boundary = netphase.ledger_mark(origin)
        print(f'[{now()}] граница старт|приложение: seq {startup_boundary}')
        # Изоляция ставится ДО первой навигации: и route, и прокси, и правила имён.
        context = browser.new_context(
            viewport=VIEWPORT,
            device_scale_factor=DEVICE_SCALE_FACTOR,
            locale='ru-RU',
            timezone_id='Europe/Moscow',
            service_workers='allow',
        )
        context.route('**/*', route_handler)
        checks.check(context is not None and port > 0, 'изоляция установлена до навигации',
                     {'port': port, 'args': proxy_args})
        result['browserArgs'] = args
        result['headless'] = True
        result['chromiumSandbox'] = True
        result['browserExecutable'] = options.chromium or browser.version
        result['browserChannel'] = 'chromium'
        result['browserVersion'] = browser.version

        # Реальная песочница: отдельная служебная страница Chrome.
        sandbox_page = context.new_page()
        try:
            sandbox_page.goto('chrome://sandbox', wait_until='domcontentloaded', timeout=30000)
            sandbox_page.wait_for_timeout(500)
            sandbox_text = sandbox_page.inner_text('body') if sandbox_page.query_selector('body') else ''
        except Exception as error:
            sandbox_text = ''
            sandbox_problem = str(error)
        else:
            sandbox_problem = ''
        sandbox_page.close()
        result['sandbox'] = {'url': 'chrome://sandbox', 'text': sandbox_text[:2000],
                             'problem': sandbox_problem}
        checks.fatal(bool(sandbox_text) and 'sandbox' in sandbox_text.lower()
                     and not sandbox_problem,
                     'chrome://sandbox показывает включённую песочницу',
                     sandbox_problem or sandbox_text[:200])

        probe = context.new_page()
        renderer = renderer_of(probe)
        probe.close()
        print(f'[{now()}] WebGL renderer: {renderer}')
        result['renderer'] = renderer
        # Локальное правило «только Radeon RADV GFX1150» — требование сервера
        # владельца, а не поведения приложения, и в CI видеокарты нет.
        # Проверка остаётся содержательной: строку даёт настоящая страница,
        # а не заглушка отказа.
        checks.fatal(isinstance(renderer, str) and renderer.strip() != ''
                     and not renderer.startswith('renderer-unavailable:')
                     and renderer != 'no-webgl-context',
                     'страница сообщает настоящую строку отрисовки', renderer)

        page = context.new_page()
        page.on('pageerror', lambda error: page_errors.append(
            {'phase': phase['name'], 'text': str(error)}))
        page.on('console', lambda message: console_errors.append(
            console_record(message, phase, origin.seq, origin.origin))
                if message.type == 'error' else None)
        page.on('request', lambda request: page_requests.append({
            'method': request.method,
            'path': urllib.parse.urlsplit(request.url).path,
            'resourceType': request.resource_type,
            'phase': phase['name'],
        }))

        # ------------------------------------------------------------------
        # 1. Комплект 106: настоящий service worker, активный контроллер,
        #    полный кэш и SHA каждого файла.
        # ------------------------------------------------------------------
        print(f'[{now()}] 106: открываю приложение')
        page.goto(base + PAGE_DOCUMENT_PATH, wait_until='domcontentloaded', timeout=90000)
        wait_for(checks, page, '() => !!(window.TestPWA && window.TestPWA.snapshot)', 30,
                 'pwa.js выполнился')
        facts = page.evaluate(JS_PAGE_FACTS)
        checks.check(facts['build'] == site.build, 'страница 106 объявляет сборку ' + site.build,
                     facts.get('build'))
        state = wait_for(checks, page, JS_WAIT_SW,
                         options.timeout, 'service worker 106 активирован и кэш полон',
                         {'scope': base + '/', 'build': site.build, 'cache': cache_name(site.build)})
        checks.check((state.get('reply') or {}).get('version') == site.build,
                     'активный воркер отвечает версией 106', state.get('reply'))
        checks.check(state.get('controller'), 'страница управляется service worker')
        checks.check(state.get('waiting') is not True, 'после установки 106 нет ожидающего воркера')

        cache_106 = page.evaluate(JS_VERIFY_CACHE, {
            'cache': cache_name(site.build),
            'cacheNames': state['keys'],
            'records': manifest_records(site, base),
            'marker': marker_path(site.build),
        })
        checks.check(cache_106.get('present'), 'кэш 106 существует')
        checks.check(cache_106.get('count') == len(site.sha) + 1,
                     'в кэше 106 ровно %d файлов и маркер' % len(site.sha), cache_106.get('count'))
        checks.check(not cache_106.get('missing'), 'в кэше 106 нет пропусков', cache_106.get('missing'))
        checks.check(not cache_106.get('mismatch'), 'SHA всех файлов кэша 106 сходится',
                     cache_106.get('mismatch'))
        checks.check(not cache_106.get('extra'), 'в кэше 106 нет лишних записей', cache_106.get('extra'))
        checks.check(cache_106.get('marker'), 'маркер полной установки 106 на месте')

        # Дополнительные файлы: SHA считается независимо, в кэше их нет.
        served_all = origin.snapshot()
        sw_scripts = [r for r in served_all if r.get('provenance') == 'sw_script']
        checks.check(any(r.get('sha256') == site.extra_sha['sw-working-test.js'] for r in sw_scripts),
                     'браузер скачал именно sw-working-test.js комплекта 106 (SHA дополнительного файла)')
        version_106 = [r for r in served_all
                       if r.get('path') == '/version.json'
                       and r.get('sha256') == site.extra_sha['version.json']]
        checks.check(bool(version_106), 'version.json комплекта 106 отдан с независимым SHA')
        cache_paths_106 = set(site.sha)
        checks.fatal('sw-working-test.js' not in cache_paths_106
                     and 'version.json' not in cache_paths_106,
                     'состав кэша 106 не включает дополнительные файлы')

        # ------------------------------------------------------------------
        # 1a. Доказательство отнесения и прокси ДО включения обрыва.
        # ------------------------------------------------------------------
        install_served = [r for r in served_all
                          if r.get('provenance') == 'sw_fetch' and r.get('generation') == 106
                          and r.get('status') == 200]
        install_paths = {str(r.get('path', '')).lstrip('/') for r in install_served}
        checks.fatal(len(install_served) >= len(site.sha),
                     'запросы установки 106 опознаны как запросы service worker',
                     {'sw_fetch': len(install_served), 'records': len(site.sha)})
        checks.fatal(install_paths >= set(site.sha),
                     'воркер просил все файлы манифеста 106',
                     sorted(set(site.sha) - install_paths)[:5])
        page_fault_requests = [r for r in page_requests if r['path'] == '/' + FAULT_PATH]
        checks.fatal(not page_fault_requests,
                     'страница сама не запрашивала файл, который будет ломаться',
                     page_fault_requests[:3])
        proxied = [r for r in served_all if r.get('proxy')]
        checks.fatal(proxied and all(r.get('proxy') == 'absolute' for r in proxied),
                     'все запросы комплекта 106 прошли через локальный запрещающий прокси',
                     [r.get('proxy') for r in proxied[:5]])
        checks.fatal(any(r.get('provenance') == 'page_nav' and r.get('proxy') == 'absolute'
                         for r in proxied),
                     'первая навигация страницы прошла через прокси')
        # Сеть до обрыва: старт браузера учтён отдельно от приложения по
        # границе startup_boundary. Допустимы 0 или ровно один подтверждённый
        # blocked CONNECT 403 ДО границы. Любой другой вид, повтор, тот же
        # адрес дважды, а также любой запрос после границы фатальны.
        net_before_break = netphase.evaluate(origin.snapshot(), startup_boundary,
                                             external_requests, final=False)
        result['netBeforeBreak'] = net_before_break
        if net_before_break['netVerdict'] == 'startup-artifact':
            print(f'[{now()}] ВНИМАНИЕ: до границы seq {startup_boundary} остался '
                  f'один допущенный blocked CONNECT 403 '
                  f'{net_before_break["startup"]["addresses"]}; общий вердикт '
                  'сетевой чистоты красный, код возврата ненулевой (4)')
        checks.fatal(net_before_break['admitted'],
                     'сеть до обрыва: внешние попытки только 0 или 1 допущенный '
                     'blocked CONNECT 403 до границы seq %s' % startup_boundary,
                     net_before_break['reasons'] or net_before_break['startup']['items']
                     or net_before_break['app']['items'] or external_requests[:3])
        checks.fatal(not external_requests, 'до обрыва нет перехваченных внешних запросов',
                     external_requests[:3])
        result['install'] = {
            'sw_fetch': len(install_served),
            'paths': len(install_paths),
            'pageRequests': len(page_requests),
        }

        # ------------------------------------------------------------------
        # 2. Отрицательные контроли очереди (до основной команды).
        # ------------------------------------------------------------------
        print(f'[{now()}] готовлю состояние линии для синтетической команды')
        seed = {'arriveTimestamp': 1000,
                'lastLoadTimestamp': int(time.time() // 60) * 60000 - 1800000}
        seeded = page.evaluate(JS_STATE, seed)
        checks.fatal(not seeded.get('problems'),
                     'состояние линии подготовлено без ошибок проекции и перерисовки',
                     seeded.get('problems'))
        checks.check(seeded.get('journal') == 0, 'журнал действий пуст перед опытом',
                     seeded.get('journal'))
        checks.check(seeded.get('status', {}).get('cycleRevision') == 5,
                     'снимок линии подготовлен с ревизией 5', seeded.get('status'))
        facts = page.evaluate(JS_PAGE_FACTS)
        checks.check(facts['online'] is True, 'браузер считает сеть доступной')
        workspace = page.evaluate('() => WORKSPACE_ID')
        base_url = page.evaluate('() => nasApiBase()')
        client = page.evaluate(JS_CLIENT, {
            'baseUrl': base_url,
            'workspaceId': workspace,
            'uid': 'u1',
            'token': 'qa49-token',
            'transport': base,
        })
        checks.check(client.get('same'), 'scope настоящего клиента совпал с журналом', client)
        checks.check(client.get('uid') == 'u1', 'клиент привязан к текущему uid', client.get('uid'))

        case = {
            'shiftId': 's',
            'workspaceId': workspace,
            'truckId': 't1',
            'cycleMinutes': 15,
            'truck': {'brand': 'КАМАЗ', 'number': 'А001АА77', 'defaultVol': 12, 'isGAI': False},
            'actor': {'name': 'QA 49', 'email': 'qa49@test'},
            'before': {'onLine': True, 'shiftId': 's', 'arriveStatus': '09:00',
                       'arriveTimestamp': 1000, 'lastLoadTimestamp': seed['lastLoadTimestamp'],
                       'cycleRevision': 5, 'ttnRevision': 1,
                       'loadedAfterArrive': False},
        }
        origin.use_nas_case(case)

        # (а) «успех» неверной формы не должен стать успехом.
        print(f'[{now()}] контроль А: NAS отвечает 200 с неверной квитанцией')
        origin.use_api(API_BAD_RECEIPT)
        page.evaluate(JS_STATE, seed)
        phase.update(control='bad-receipt', opId=None, window=1,
                     windowStart=origin.seq)
        bad = page.evaluate(JS_ENQUEUE)
        checks.check(bad.get('ok') and bad.get('op'), 'действие для контроля А встало в очередь', bad)
        bad_id = bad['op']['id'] if bad.get('op') else None
        wait_for(checks, page, r"""
        () => {
          const journal = offlineJournalRead();
          return journal.length > 0 && journal.every(item => item.status !== 'pending');
        }
        """, options.timeout, 'настоящий повтор обработал неверную квитанцию')
        after_bad = page.evaluate(JS_AFTER)
        bad_entry = next((item for item in after_bad.get('journal', [])
                          if item.get('id') == bad_id), {})
        checks.check(after_bad.get('pending') == 0,
                     'после неверной квитанции в очереди нет pending', after_bad.get('journal'))
        checks.check(bad_entry.get('status') == 'rejected'
                     and bad_entry.get('result') == 'invalid-api-response',
                     'неверная квитанция не стала успехом: запись rejected, причина invalid-api-response',
                     bad_entry)
        checks.check(bad_entry.get('saved') is False,
                     'неверная квитанция не записана как savedResult', bad_entry)
        checks.check(after_bad.get('cycleRevision') == 5 and not after_bad.get('logs'),
                     'локальная проекция откатилась к ревизии 5 без рейса',
                     {'cycleRevision': after_bad.get('cycleRevision'), 'logs': after_bad.get('logs')})
        bad_requests = [r for r in origin.api_records() if r.get('operation_id') == bad_id]
        checks.check(len(bad_requests) == 1 and bad_requests[0].get('api') == API_BAD_RECEIPT,
                     'контроль А: ровно один запрос и один неверный ответ', len(bad_requests))
        checks.check(bad_requests and bad_requests[0].get('outcome') == 'confirmed',
                     'контроль А: сервер действительно ответил «успехом»')
        if (bad_id and len(bad_requests) == 1
                and bad_requests[0].get('outcome') == 'confirmed'):
            console_windows[1] = {'control': 'bad-receipt', 'opId': bad_id}
            phase['opId'] = bad_id
        result.setdefault('observations', []).append(
            'битая квитанция 200 (outcome=confirmed без status) отвергнута настоящим receipt(), '
            'но код invalid-api-response попал под правило постоянного отказа: запись помечена '
            'rejected и не повторяется, хотя исход на сервере неизвестен')
        page.evaluate(JS_RESET_RETRY)
        page.evaluate(JS_STATE, seed)
        phase.update(control=None, opId=None, window=None, windowStart=None)

        # (а2) сбой транспорта (503) — действие остаётся в очереди и ждёт.
        print(f'[{now()}] контроль А2: NAS отвечает 503')
        origin.use_api(API_HTTP503)
        phase.update(control='line-503', opId=None, window=2,
                     windowStart=origin.seq)
        down = page.evaluate(JS_ENQUEUE)
        checks.check(down.get('ok') and down.get('op'), 'действие для контроля А2 встало в очередь', down)
        down_id = down['op']['id'] if down.get('op') else None
        wait_for(checks, page, r"""
        (arg) => {
          const journal = offlineJournalRead();
          return journal.some(item => item.id === arg.id && item.status === 'pending') &&
                 !!(offlineServerRetryAt > Date.now());
        }
        """, options.timeout, 'после 503 действие осталось pending и назначена пауза',
                     {'id': down_id})
        after_down = page.evaluate(JS_AFTER)
        checks.check(after_down.get('pending') == 1, 'после 503 действие ждёт повтора',
                     after_down.get('pending'))
        checks.check(after_down.get('unreachable') is True,
                     '503 распознан как недоступность сервера', after_down.get('unreachable'))
        checks.check(after_down.get('cycleRevision') == 6,
                     'после 503 проекция осталась оптимистичной (ревизия 6)',
                     after_down.get('cycleRevision'))
        down_requests = [r for r in origin.api_records() if r.get('operation_id') == down_id]
        checks.check(len(down_requests) == 1 and down_requests[0].get('status') == 503,
                     'контроль А2: ровно один запрос и ответ 503', down_requests)
        if down_id and len(down_requests) == 1 and down_requests[0].get('status') == 503:
            console_windows[2] = {'control': 'line-503', 'opId': down_id}
            phase['opId'] = down_id
        page.evaluate(JS_RESET_RETRY)
        page.evaluate(JS_STATE, seed)
        phase.update(control=None, opId=None, window=None, windowStart=None)

        # (б) нет сети — повтора нет.
        print(f'[{now()}] контроль Б: navigator.onLine = false')
        origin.use_api(API_CONFIRMED)
        page.evaluate(JS_SET_FUTURE_RETRY)
        offline = page.evaluate(JS_ENQUEUE)
        checks.check(offline.get('ok') and offline.get('op'),
                     'действие для контроля Б сохранено без отправки', offline)
        offline_id = offline['op']['id'] if offline.get('op') else None
        checks.check(not [r for r in origin.api_records() if r.get('operation_id') == offline_id],
                     'контроль Б: пока стоит пауза, запроса нет')
        context.set_offline(True)
        page.wait_for_timeout(400)
        page.evaluate(JS_RESET_RETRY)
        page.evaluate(JS_REPLAY)
        page.wait_for_timeout(1200)
        checks.check(not [r for r in origin.api_records() if r.get('operation_id') == offline_id],
                     'контроль Б: офлайн-повтор не отправил команду')
        checks.check(page.evaluate(JS_AFTER).get('pending') == 1,
                     'контроль Б: действие осталось в очереди')
        page.evaluate(JS_STATE, seed)
        context.set_offline(False)
        page.wait_for_timeout(800)
        checks.check(not [r for r in origin.api_records() if r.get('operation_id') == offline_id],
                     'контроль Б: возвращение сети не отправило очищенную команду')

        # ------------------------------------------------------------------
        # 3. Очередь с постоянным id ДО обрыва. Команда встаёт в журнал и
        #    не отправляется: пауза повтора ещё в силе.
        # ------------------------------------------------------------------
        print(f'[{now()}] основная команда: ставлю в очередь до обрыва')
        origin.use_api(API_UNAVAILABLE)
        page.evaluate(JS_STATE, seed)
        page.evaluate(JS_SET_FUTURE_RETRY)
        enqueued = page.evaluate(JS_ENQUEUE)
        checks.fatal(enqueued.get('ok') and enqueued.get('op'),
                     'команда встала в журнал до обрыва', enqueued)
        op = enqueued.get('op') or {}
        op_id = op.get('id')
        checks.fatal(bool(op_id), 'у команды есть id, он протоколируется до обрыва', op_id)
        checks.check(op.get('type') == 'load', 'журнал хранит тип load', op.get('type'))
        checks.check(op.get('operationScope') == client.get('scope'),
                     'журнал хранит scope настоящего клиента', op.get('operationScope'))
        checks.check(op.get('expectedRevision') == 5, 'команда помечена expectedRevision 5',
                     op.get('expectedRevision'))
        checks.check(op.get('logId') == 'load_t1_s_cycle_5_1000',
                     'logId совпадает с формулой сервера', op.get('logId'))
        queue_before = page.evaluate(JS_JOURNAL_ONE, op_id)
        checks.fatal(queue_before.get('pending') == 1
                     and [row.get('id') for row in queue_before.get('mine', [])] == [op_id],
                     'до обрыва очередь содержит ту же запись pending', queue_before)
        checks.fatal(not [r for r in origin.api_records() if r.get('operation_id') == op_id],
                     'до обрыва реальной отправки команды не было',
                     [r.get('status') for r in origin.api_records() if r.get('operation_id') == op_id])
        result['queue']['beforeBreak'] = queue_before

        # ------------------------------------------------------------------
        # 4. Обрыв обновления: комплект 107, один файл отвечает 503 только
        #    на запрос воркера. Запуск — штатным событием online.
        # ------------------------------------------------------------------
        print(f'[{now()}] 107: включаю обрыв {FAULT_PATH} (503) и возвращаю сеть событием online')
        origin.use_api(API_HTTP503)
        phase.update(control='line-503', opId=op_id, window=3,
                     windowStart=origin.seq)
        console_windows[3] = {'control': 'line-503', 'opId': op_id}
        # Наблюдатель ставится ДО обрыва. Сначала проверяется сам attach, и
        # только затем ставятся отметки: пустой attach не выглядит успехом.
        lifecycle_attached_before = lifecycle_attach(page, base + '/')
        result['lifecycle'] = {'attached': lifecycle_attached_before}
        checks.check((lifecycle_attached_before or {}).get('attached') is True,
                     'наблюдатель жизненного цикла поставлен до обрыва',
                     lifecycle_attached_before)
        lifecycle_mark(page, 'before-break')
        origin.begin_break()
        # Метка обрыва — ПОСЛЕ фактического begin_break и ДО штатного online:
        # события до неё в цель установки не засчитываются.
        break_at = lifecycle_mark(page, 'break')
        result['lifecycle']['breakAt'] = break_at
        phase['name'] = 'break'
        events = page.evaluate(JS_RESUME, {'event': 'online'})
        checks.check(any(e.get('type') == 'online' for e in events.get('events', [])),
                     'страница получила штатное событие online', events.get('events'))
        result['eventsBreak'] = events.get('events')
        lifecycle_mark(page, 'after-break')

        deadline = time.time() + options.timeout
        while time.time() < deadline:
            hits = origin.fault_hits(FAULT_PATH)
            if len(hits) >= 3 and len(hits) % 3 == 0:
                break
            page.wait_for_timeout(100)
        lifecycle_mark(page, 'after-fault-attempts')
        # Цель фиксируется один раз: первый объект updatefound с installing,
        # чьи события начались после метки обрыва. Повтор её не подменяет.
        lifecycle_target_snapshot = lifecycle_snapshot(page)
        lifecycle_target_id = lifecycle_target(lifecycle_target_snapshot, break_at)
        result['lifecycle']['targetObjId'] = lifecycle_target_id
        result['lifecycle']['targetObjects'] = lifecycle_target_snapshot.get('objects')
        checks.check(lifecycle_target_id is not None,
                     'первый объект installing после обрыва зафиксирован явно',
                     (lifecycle_target_snapshot.get('objects') or [])[:2])
        hits = origin.fault_hits(FAULT_PATH)
        checks.check(len(hits) >= 3 and len(hits) % 3 == 0,
                     'воркер 107 исчерпал все попытки сломанного файла (круги по 3)',
                     len(hits))
        checks.check(all(h.get('status') == 503 and h.get('provenance') == 'sw_fetch'
                         and h.get('generation') == 107 for h in hits),
                     'все обрывы — 503 на запрос service worker комплекта 107', hits[:3])
        checks.check(all(h.get('dest') == 'empty' for h in hits),
                     'обрыв бил по fetch() воркера, а не по подресурсу страницы',
                     [(h.get('dest'), h.get('referer_present')) for h in hits[:3]])
        checks.check(all(h.get('proxy') == 'absolute' for h in hits),
                     'запросы установки 107 тоже прошли через локальный прокси',
                     [h.get('proxy') for h in hits[:3]])

        lifecycle_mark(page, 'before-wait-for')
        # Общий монотонный дедлайн на два ожидания (снятие установки и
        # redundant цели): не больше прежнего options.timeout суммарно.
        lifecycle_deadline = time.monotonic() + options.timeout
        wait_for(checks, page, r"""
        async (arg) => {
          const registration = await navigator.serviceWorker.getRegistration(arg.scope);
          if (!registration) return false;
          const keys = await caches.keys();
          return !registration.installing && !registration.waiting &&
                 keys.indexOf(arg.cache107) === -1;
        }
        """, max(0.0, lifecycle_deadline - time.monotonic()),
                     'неудачный воркер 107 снят, его кэш удалён',
                     {'scope': base + '/', 'cache107': cache_name(delivery.build)},
                     deadline=lifecycle_deadline)
        # Вердикт по конкретному объекту ДО recover: доказательство берётся
        # из состояний самого воркера, а не из «нет waiting / нет кэша».
        lifecycle_mark(page, 'after-wait-for')
        # Ждём redundant именно этой цели: прежние условия (нет installing и
        # waiting, неполного кэша 107 нет) сохраняются; общий дедлайн тот же.
        if lifecycle_target_id is not None:
            lifecycle_wait = wait_for(
                checks, page, JS_LIFECYCLE_WAIT_REDUNDANT,
                max(0.0, lifecycle_deadline - time.monotonic()),
                'первый объект установки 107 дошёл до redundant при прежних условиях',
                {'scope': base + '/', 'cache107': cache_name(delivery.build),
                 'objId': lifecycle_target_id},
                deadline=lifecycle_deadline)
            result['lifecycle']['waitRedundant'] = lifecycle_wait
        lifecycle_snapshot_before = lifecycle_capture(page, result, 'beforeRecover')
        partition = lifecycle_partition(lifecycle_snapshot_before, break_at)
        result['lifecycle']['partition'] = partition
        checks.check(not partition.get('statesBefore')
                     and [row.get('state') for row in partition.get('statesAfter') or []][:1]
                     == ['installing'],
                     'события до обрыва отделены от событий после', partition)
        # Успех без цели запрещён: при отсутствии цели вердикт даже не
        # считается «по последнему объекту», а сразу отрицательный.
        if lifecycle_target_id is None:
            lifecycle_verdict_before = {'ok': False, 'targetObjId': None,
                                        'reasons': ['no-target-object'],
                                        'objects': [], 'marks': [], 'chronology': [],
                                        'errors': []}
        else:
            lifecycle_verdict_before = lifecycle_verdict(page, cache_name(delivery.build),
                                                         lifecycle_target_id)
        result['lifecycle']['verdictBeforeRecover'] = lifecycle_verdict_before
        lifecycle_reasons = lifecycle_verdict_before.get('reasons') or []
        checks.check(lifecycle_verdict_before.get('ok') is True,
                     'конкретный объект установки 107: installing → redundant',
                     lifecycle_reasons)
        checks.check(not [r for r in lifecycle_reasons if r.startswith('transient-state-')],
                     'у объекта установки нет installed/activating/activated',
                     lifecycle_reasons)
        checks.check(not [r for r in lifecycle_reasons
                          if r in ('active-replaced', 'candidate-is-active', 'waiting-present')],
                     'старый active — тот же объект, ожидающего воркера нет',
                     lifecycle_reasons)
        checks.check(not [r for r in lifecycle_reasons
                          if r in ('incomplete-cache-present', 'cache-not-measured')],
                     'неполного кэша 107 нет (ключи кэша измерены)',
                     lifecycle_reasons)

        broken = page.evaluate(JS_SW_STATE, {'scope': base + '/'})
        checks.check(broken.get('activeScript') and broken.get('controller'),
                     'контроллер остался на месте после обрыва', broken.get('activeScript'))
        checks.check(broken.get('waiting') is False,
                     'после обрыва нет ожидающего воркера', broken.get('waiting'))
        checks.check((broken.get('active') or {}).get('version') == site.build,
                     'активный воркер по-прежнему 106', broken.get('active'))
        checks.check((broken.get('active') or {}).get('complete') is True,
                     'активный воркер 106 подтверждает полный кэш', broken.get('active'))
        checks.check(cache_name(delivery.build) not in broken.get('cacheKeys', []),
                     'неполный кэш 107 удалён воркером')
        facts = page.evaluate(JS_PAGE_FACTS)
        checks.check(facts['hasReportTab'], 'страница работает во время обрыва', facts.get('build'))

        # Очередь пережила обрыв: тот же id, по-прежнему pending; возможные
        # обращения к NAS получили только отказ транспорта 503.
        queue_break = page.evaluate(JS_JOURNAL_ONE, op_id)
        checks.fatal(queue_break.get('pending') == 1
                     and [row.get('id') for row in queue_break.get('mine', [])] == [op_id]
                     and queue_break.get('mine', [{}])[0].get('status') == 'pending',
                     'во время обрыва очередь хранит ту же запись pending', queue_break)
        api_break = [r for r in origin.api_records() if r.get('operation_id') == op_id]
        checks.fatal(all(r.get('status') == 503 for r in api_break),
                     'во время обрыва NAS не подтверждал команду (только 503)',
                     [r.get('status') for r in api_break])
        result['queue']['duringBreak'] = queue_break
        result['queue']['apiAttemptsDuringBreak'] = len(api_break)

        # ------------------------------------------------------------------
        # 4a. Перезагрузка во время обрыва: очередь с тем же id, контроллер
        #     106, ожидающего воркера нет.
        # ------------------------------------------------------------------
        lifecycle_mark(page, 'before-reload')
        lifecycle_carried = lifecycle_serialize(page)
        result['lifecycle']['carriedBeforeReload'] = lifecycle_carried
        print(f'[{now()}] перезагрузка во время обрыва')
        page.reload(wait_until='domcontentloaded', timeout=90000)
        wait_for(checks, page, '() => !!(window.TestPWA && window.TestPWA.snapshot)', 30,
                 'pwa.js выполнился после перезагрузки во время обрыва')
        # После перезагрузки библиотека в странице новая: сначала ставим
        # наблюдатель заново и проверяем сам attach, и только затем возвращаем
        # прежнюю хронологию и ставим отметки.
        lifecycle_attached_after = lifecycle_attach(page, base + '/')
        result['lifecycle']['attachedAfterReload'] = lifecycle_attached_after
        checks.check((lifecycle_attached_after or {}).get('attached') is True,
                     'наблюдатель поставлен заново после перезагрузки',
                     lifecycle_attached_after)
        lifecycle_restore(page, lifecycle_carried)
        lifecycle_mark(page, 'after-reload')
        lifecycle_after = lifecycle_capture(page, result, 'afterReload')
        lifecycle_marks = [m.get('name') for m in lifecycle_after.get('marks') or []]
        checks.check(all(name in lifecycle_marks for name in ('before-reload', 'after-reload')),
                     'отметки before/after reload сохранены', lifecycle_marks)
        lifecycle_carried_states = [[s.get('state') for s in (row.get('states') or [])]
                                    for row in (lifecycle_after.get('carried') or {})
                                    .get('objects') or []]
        checks.check(any(states[:1] == ['installing'] and 'redundant' in states
                         for states in lifecycle_carried_states),
                     'хронология пережила перезагрузку', lifecycle_carried_states)
        seeded_reload = page.evaluate(JS_STATE, dict(seed, clearJournal=False))
        checks.check(not seeded_reload.get('problems'),
                     'состояние после перезагрузки без ошибок', seeded_reload.get('problems'))
        checks.check(seeded_reload.get('journal') == 1,
                     'после перезагрузки журнал не очищен (1 запись)', seeded_reload.get('journal'))
        queue_reload = page.evaluate(JS_JOURNAL_ONE, op_id)
        checks.fatal(queue_reload.get('pending') == 1
                     and [row.get('id') for row in queue_reload.get('mine', [])] == [op_id],
                     'после перезагрузки в очереди тот же id pending', queue_reload)
        # №84: перезагрузка штатно запускает checkForUpdates, и при отдаче
        # комплекта 107 поверх активного 106 в новом документе может начаться
        # повторная установка. Снимок сразу после reload мог попасть ровно в
        # этот короткий миг: кэш 107 ещё не убран, установка уже идёт. Ждём
        # redundant ИМЕННО текущего объекта установки (updatefound или
        # installing-at-attach, но не carried) на общем монотонном дедлайне.
        # Без попытки и без кэша 107 — штатный путь без ожидания.
        repeat_deadline = time.monotonic() + options.timeout
        repeat_action, repeat_state = await_repeat_install(
            page, result, 'afterReload', base + '/',
            cache_name(delivery.build), site.build, op_id, repeat_deadline)
        result['repeatInstall']['afterReloadAction'] = repeat_action
        # Три проверки ниже используют ТОТ ЖЕ снимок, что и решение об
        # установке. Между решением и отдельным повторным снимком была бы
        # щель, в которую могла бы пролезть только что начавшаяся повторная
        # установка: здесь этой щели нет.
        reload_state = {
            'active': {'version': repeat_state.get('activeVersion'),
                       'complete': repeat_state.get('activeComplete')},
            'installing': repeat_state.get('installing'),
            'waiting': repeat_state.get('waiting'),
            'cacheKeys': ([cache_name(delivery.build)]
                          if repeat_state.get('cache107') else []),
        }
        checks.check((reload_state.get('active') or {}).get('version') == site.build,
                     'после перезагрузки активен воркер 106', reload_state.get('active'))
        checks.check(reload_state.get('waiting') is False,
                     'после перезагрузки нет ожидающего воркера', reload_state.get('waiting'))
        checks.check(cache_name(delivery.build) not in reload_state.get('cacheKeys', []),
                     'после перезагрузки неполного кэша 107 нет', reload_state.get('cacheKeys'))
        result['queue']['afterReloadDuringBreak'] = queue_reload

        # ------------------------------------------------------------------
        # 5. Восстановление: обрыв снят. Возврат вкладки (visibilitychange)
        #    и штатный старт ставят 107 целиком. Очередь та же.
        # ------------------------------------------------------------------
        print(f'[{now()}] 107: снимаю обрыв; восстановление штатным событиями')
        # Независимый маркер recover-документа ставится ДО снятия обрыва:
        # URL, контроллер и сетевой HTML сами по себе не отличают новый
        # документ от прежнего. Исчезновение маркера после recover — признак
        # именно новой навигации, без ручной перезагрузки.
        recover_mark = page.evaluate(
            '() => { window.__qa49RecoverDocument = "before-recover"; '
            'return window.__qa49RecoverDocument; }')
        checks.fatal(recover_mark == 'before-recover',
                     'маркер recover-документа выставлен до снятия обрыва', recover_mark)
        # r5: перед новой навигацией сохраняем сериализованную хронологию
        # наблюдателя; после reload его нужно ставить заново в новом документе.
        lifecycle_carried_recover = lifecycle_serialize(page)
        result['lifecycle']['carriedBeforeRecoverReload'] = lifecycle_carried_recover
        # Перед снятием обрыва состояние перепроверяется заново: активный
        # воркер — полный 106, ожидающего воркера нет, в очереди по-прежнему
        # тот же id pending. Иначе recover снял бы обрыв при уже изменившемся
        # состоянии, и поздние проверки мерили бы не то.
        pre_recover_queue = page.evaluate(JS_JOURNAL_ONE, op_id)
        result['queue']['beforeRecover'] = pre_recover_queue
        checks.fatal(pre_recover_queue.get('pending') == 1
                     and [row.get('id') for row in pre_recover_queue.get('mine', [])] == [op_id],
                     'перед снятием обрыва в очереди тот же id pending', pre_recover_queue)
        # Ревью P2: раньше здесь проверялись только активный воркер и очередь,
        # а идущая повторная установка с неполным кэшем 107 не проверялась —
        # обрыв могли снять посреди неё. Ждём её завершения на ТОМ ЖЕ общем
        # сроке, затем снимаем лёгкий снимок непосредственно перед снятием, а
        # сам end_break() выполняем под conn_lock origin, чтобы ни один запрос
        # не прочитал fault до снятия и не записал 503 после recover.
        settle_action, pre_recover_state = settle_before_recover(
            page, result, origin, 'beforeRecover', base + '/',
            cache_name(delivery.build), site.build, op_id, repeat_deadline)
        checks.fatal(settle_action in REPEAT_RESOLVED,
                     'перед снятием обрыва установка разрешилась', settle_action)
        checks.fatal((pre_recover_state.get('active') or {}).get('version') == site.build
                     and (pre_recover_state.get('active') or {}).get('complete') is True
                     and pre_recover_state.get('waiting') is False,
                     'перед снятием обрыва активен полный 106 и нет ожидающего',
                     pre_recover_state.get('active'))
        checks.fatal(pre_recover_state.get('installing') is False,
                     'перед снятием обрыва повторная установка не идёт',
                     pre_recover_state.get('installing'))
        checks.fatal(pre_recover_state.get('cache107') is False,
                     'перед снятием обрыва неполного кэша 107 нет',
                     pre_recover_state.get('cache107'))
        checks.fatal((pre_recover_state.get('pending') or {}).get('ids') == [op_id],
                     'перед снятием обрыва в очереди тот же id (свежий снимок)',
                     pre_recover_state.get('pending'))
        # Граница снятия берётся из РЕАЛЬНОЙ записи recover под lock, а не из
        # заранее прочитанного origin.seq: между чтением и удалением обрыва
        # была щель, и поздняя попытка могла не попасть ни в один набор.
        recover_boundary = recover_boundary_from(origin.snapshot())
        result['recoverBoundary'] = recover_boundary
        # Поздние попытки обрыва до настоящей границы снятия проверяются теми
        # же критериями, что и ранние; счёт кругов по 3 — ко всему набору.
        hits_until_break = [hit for hit in origin.fault_hits(FAULT_PATH)
                            if (hit.get('seq') or 0) <= recover_boundary]
        late_fault_problems = fault_hits_problem(hits_until_break, recover_boundary)
        checks.check(not late_fault_problems,
                     'все обрывы до снятия, включая поздние попытки, — прежние критерии',
                     late_fault_problems[:3])
        checks.check([h.get('seq') for h in hits_until_break[:len(hits)]]
                     == [h.get('seq') for h in hits],
                     'ранние обрывы вошли в общий набор без подмены',
                     ([h.get('seq') for h in hits],
                      [h.get('seq') for h in hits_until_break[:len(hits)]]))
        origin.use_api(API_CONFIRMED)
        phase['name'] = 'recover'
        phase.update(control=None, opId=None, window=None, windowStart=None)
        events = page.evaluate(JS_RESUME, {'event': 'visibilitychange'})
        checks.check(any(e.get('type') == 'visibilitychange' for e in events.get('events', [])),
                     'страница получила штатное событие visibilitychange', events.get('events'))
        result['eventsRecover'] = events.get('events')
        document_diag(page, result, 'before-first-wait-107')
        wait_for(checks, page, r"""
        (arg) => {
          const meta = document.querySelector('meta[name="working-test-build"]');
          return !!meta && meta.content === arg.build && document.readyState === 'complete';
        }
        """, options.timeout * 2, 'страница перезагрузилась на сборку 107',
                     {'build': delivery.build})
        state_107 = wait_for(checks, page, JS_WAIT_SW, options.timeout * 2,
                             'service worker 107 активирован и кэш полон',
                             {'scope': base + '/', 'build': delivery.build,
                              'cache': cache_name(delivery.build)})
        # Маркер исчезает только вместе с документом. Ждём ограниченное время:
        # таймаут не выдаётся ни за смену, ни за её отсутствие.
        marker_deadline = time.time() + options.timeout
        recover_fresh = False
        while time.time() < marker_deadline:
            try:
                marker_gone = page.evaluate(
                    '() => window.__qa49RecoverDocument === undefined')
            except Exception:  # контекст мог смениться прямо во время reload
                marker_gone = False
            if marker_gone:
                recover_fresh = True
                break
            page.wait_for_timeout(100)
        checks.check(recover_fresh,
                     'после recover главный документ новый: маркер recover-документа исчез')
        # r5: recover-перезагрузка создала новый документ, поэтому наблюдатель
        # ставится заново ровно один раз, затем возвращается прежняя хронология
        # и ставится отметка. Итоговый снимок будет доступен обработчику отказа.
        document_diag(page, result, 'before-observer-install')
        lifecycle_attached_recover = lifecycle_attach(page, base + '/')
        result['lifecycle']['attachedAfterRecoverReload'] = lifecycle_attached_recover
        checks.check((lifecycle_attached_recover or {}).get('attached') is True,
                     'наблюдатель поставлен заново после recover-перезагрузки',
                     lifecycle_attached_recover)
        lifecycle_restore(page, lifecycle_carried_recover)
        lifecycle_mark(page, 'after-recover-reload')
        result['lifecycle']['afterRecoverReload'] = lifecycle_capture(
            page, result, 'afterRecoverReload')
        document_diag(page, result, 'after-observer-install')
        # Факты снимаются уже с нового документа: адрес, сборка и контроллер
        # понадобятся после offline, когда origin уже остановлен.
        facts = page.evaluate(JS_PAGE_FACTS)
        recover_document = {'url': facts.get('url'),
                            'controller': (state_107.get('reply') or {}).get('version'),
                            'fresh': recover_fresh}
        checks.check(facts['build'] == delivery.build, 'страница объявляет сборку 107', facts.get('build'))
        checks.check(facts['release'] == delivery.version_json()['version'],
                     'страница объявляет версию 1.17.107', facts.get('release'))
        checks.check((state_107.get('reply') or {}).get('version') == delivery.build,
                     'активный воркер 107 подтверждает версию', state_107.get('reply'))
        checks.check((state_107.get('reply') or {}).get('complete') is True,
                     'активный воркер 107 подтверждает полный кэш', state_107.get('reply'))
        checks.check(state_107.get('waiting') is not True,
                     'после активации 107 ожидающего воркера нет')

        cache_107 = page.evaluate(JS_VERIFY_CACHE, {
            'cache': cache_name(delivery.build),
            'cacheNames': state_107['keys'],
            'records': manifest_records(delivery, base),
            'marker': marker_path(delivery.build),
        })
        checks.check(cache_107.get('present'), 'кэш 107 существует')
        checks.check(cache_107.get('count') == len(delivery.sha) + 1,
                     'в кэше 107 ровно %d файлов и маркер' % len(delivery.sha), cache_107.get('count'))
        checks.check(not cache_107.get('missing'), 'в кэше 107 нет пропусков', cache_107.get('missing'))
        checks.check(not cache_107.get('mismatch'), 'SHA всех файлов кэша 107 сходится',
                     cache_107.get('mismatch'))
        checks.check(not cache_107.get('extra'), 'в кэше 107 нет лишних записей', cache_107.get('extra'))
        checks.check(cache_107.get('marker'), 'маркер полной установки 107 на месте')
        checks.check(cache_name(site.build) in state_107.get('keys', []),
                     'старый кэш 106 не стёрт обновлением')
        checks.fatal(site.sha[FAULT_PATH] != delivery.sha[FAULT_PATH],
                     'SHA изменённого ресурса отличается у 106 и 107',
                     (site.sha[FAULT_PATH][:16], delivery.sha[FAULT_PATH][:16]))
        document_diag(page, result, 'after-cache-107-verify')
        by_path = {}
        for record in origin.snapshot():
            if (record.get('provenance') == 'sw_fetch' and record.get('generation') == 107
                    and record.get('status') == 200):
                by_path.setdefault(record.get('path', '').lstrip('/'), record)
        checks.check(len(by_path) >= len(delivery.sha),
                     'воркер 107 получил все файлы комплекта', len(by_path))
        bad_served = [path for path, record in by_path.items()
                      if record.get('sha256') != delivery.served_sha.get(path)]
        checks.check(not bad_served, 'сервер не отдал воркеру 107 ни одного чужого файла',
                     bad_served[:5])
        checks.check(FAULT_PATH in by_path and by_path[FAULT_PATH].get('status') == 200
                     and by_path[FAULT_PATH].get('sha256') == delivery.sha[FAULT_PATH],
                     'изменённый ресурс при восстановлении скачан успешно и с верным SHA')
        hits_after = [r for r in origin.fault_hits(FAULT_PATH) if r.get('seq', 0) > recover_boundary]
        checks.check(not hits_after, 'после снятия обрыва новых 503 нет', len(hits_after))

        # 5a. Те же id в очереди после восстановления, до доставки.
        seeded_107 = page.evaluate(JS_STATE, dict(seed, clearJournal=False))
        checks.check(not seeded_107.get('problems'), 'состояние 107 подготовлено без ошибок',
                     seeded_107.get('problems'))
        queue_after_update = page.evaluate(JS_JOURNAL_ONE, op_id)
        checks.fatal(queue_after_update.get('pending') == 1
                     and [row.get('id') for row in queue_after_update.get('mine', [])] == [op_id],
                     'после обновления в очереди тот же id pending', queue_after_update)
        result['queue']['afterUpdate'] = queue_after_update

        # ------------------------------------------------------------------
        # 6. Доставка при восстановлении: настоящий клиент, штатное событие
        #    возврата вкладки. Ровно одна подтверждённая доставка.
        # ------------------------------------------------------------------
        print(f'[{now()}] доставка: настоящий клиент и штатный возврат вкладки')
        facts = page.evaluate(JS_PAGE_FACTS)
        workspace = page.evaluate('() => WORKSPACE_ID')
        base_url = page.evaluate('() => nasApiBase()')
        client = page.evaluate(JS_CLIENT, {
            'baseUrl': base_url,
            'workspaceId': workspace,
            'uid': 'u1',
            'token': 'qa49-token',
            'transport': base,
        })
        checks.fatal(client.get('same'), 'scope настоящего клиента после обновления совпал', client)
        origin.use_api(API_CONFIRMED)
        events = page.evaluate(JS_RESUME, {'event': 'visibilitychange'})
        checks.check(any(e.get('type') == 'visibilitychange' for e in events.get('events', [])),
                     'страница получила событие возврата вкладки для доставки')
        wait_for(checks, page, r"""
        (arg) => {
          const status = state.truckStatus.t1 || {};
          const journal = offlineJournalRead();
          const mine = journal.find(item => item.id === arg.id);
          return status.cycleRevision === 6 && status.lastLoadLogId === arg.logId &&
                 (!mine || mine.status !== 'pending');
        }
        """, options.timeout, 'команда принята, состояние линии обновлено',
                     {'id': op_id, 'logId': 'load_t1_s_cycle_5_1000'})
        page.wait_for_timeout(300)
        after = page.evaluate(JS_AFTER)
        records = [r for r in origin.api_records() if r.get('operation_id') == op_id]
        confirmed = [r for r in records if r.get('status') == 200 and r.get('outcome') == 'confirmed']
        checks.check(len(confirmed) == 1,
                     'основная команда подтверждена ровно один раз', [r.get('status') for r in records])
        record = confirmed[0] if confirmed else {}
        checks.check(record.get('operation_scope') == client.get('scope'),
                     'на провод ушёл тот же scope', record.get('operation_scope'))
        checks.check(record.get('authorization') == 'bearer'
                     and record.get('epoch_header') == '0'
                     and record.get('generation_header') == '0',
                     'запрос настоящего клиента: Bearer, epoch 0, generation 0', record)
        body = origin.api_body(record.get('seq')) if record else None
        sent = (body or {}).get('op') or {}
        checks.check(sent.get('id') == op_id and sent.get('type') == 'load',
                     'тело запроса — та же команда журнала с тем же id', sent.get('id'))
        checks.check(sent.get('createdAt') == op.get('createdAt')
                     and sent.get('beforeStatus') == case['before'],
                     'на провод ушло ровно сохранённое намерение, а не пересобранное',
                     {'createdAt': sent.get('createdAt'), 'journal': op.get('createdAt')})
        result['commandEnvelope'] = bool(sent.get('commandEnvelope'))
        reply = (body or {}).get('reply') or {}
        checks.check(reply.get('outcome') == 'confirmed' and isinstance(reply.get('status'), dict),
                     'квитанция подтверждения имеет форму настоящего NAS', reply.get('outcome'))
        checks.check(reply.get('status', {}).get('cycleRevision') == 6,
                     'квитанция двигает cycleRevision на 6',
                     reply.get('status', {}).get('cycleRevision'))
        checks.check(reply.get('status', {}).get('lastLoadLogId') == 'load_t1_s_cycle_5_1000',
                     'квитанция фиксирует lastLoadLogId')
        checks.check(reply.get('status', {}).get('arriveStatus') is None,
                     'квитанция снимает прибытие после погрузки',
                     reply.get('status', {}).get('arriveStatus'))
        log = reply.get('log') or {}
        checks.check(log.get('id') == 'load_t1_s_cycle_5_1000'
                     and log.get('clientOperationId') == op_id,
                     'рейс квитанции связан с командой', log.get('id'))
        checks.check(log.get('arrivalTimestamp') == 1000,
                     'рейс сохранил arrivalTimestamp', log.get('arrivalTimestamp'))
        checks.check(log.get('destination') == {'mode': 'default'},
                     'рейс получил направление по умолчанию', log.get('destination'))
        checks.check(after.get('cycleRevision') == 6
                     and after.get('lastLoadLogId') == 'load_t1_s_cycle_5_1000',
                     'приложение приняло квитанцию и обновило линию', after)
        checks.check('load_t1_s_cycle_5_1000' in (after.get('logs') or []),
                     'рейс появился в списке рейсов смены', after.get('logs'))
        checks.check(after.get('pending') == 0, 'в журнале не осталось pending',
                     after.get('journal'))
        client_logs = after.get('clientLogs') or []
        checks.check(any(item.get('path') == '/api/v1/line/operations'
                         and item.get('status') == 200 for item in client_logs),
                     'журнал настоящего клиента записал ответ 200', client_logs)
        result['queue']['afterDelivery'] = page.evaluate(JS_JOURNAL_ONE, op_id)

        # Повторный возврат вкладки и повторная сеть не шлют второй раз.
        page.evaluate(JS_RESUME, {'event': 'online'})
        page.wait_for_timeout(1500)
        confirmed_again = [r for r in origin.api_records()
                           if r.get('operation_id') == op_id and r.get('status') == 200
                           and r.get('outcome') == 'confirmed']
        checks.check(len(confirmed_again) == 1,
                     'повторное событие возврата сети не отправило команду второй раз',
                     len(confirmed_again))
        checks.check(page.evaluate(JS_JOURNAL_ONE, op_id).get('pending') == 0,
                     'после доставки в журнале нет pending')

        # ------------------------------------------------------------------
        # 7. Остановка origin и работа только из кэша 107.
        # ------------------------------------------------------------------
        print(f'[{now()}] останавливаю origin: проверяю офлайн-чтение и каждый SHA')
        phase['name'] = 'offline'
        offline_boundary = origin.seq
        print(f'[{now()}] офлайн-граница: seq {offline_boundary}; дальше origin не обслуживает')
        origin.stop()
        frozen = len(origin.snapshot())
        checks.fatal(origin.stopped, 'origin остановлен перед офлайн-проверкой')
        # Отдельный маркер офлайн-документа, независимый от recover-маркера.
        offline_mark = page.evaluate(
            '() => { window.__qa49OfflineDocument = "before-offline"; '
            'return window.__qa49OfflineDocument; }')
        checks.fatal(offline_mark == 'before-offline',
                     'маркер офлайн-документа выставлен до перезагрузки', offline_mark)
        result['offlineOnline'] = {'beforeOffline': page.evaluate('() => navigator.onLine')}
        checks.fatal(result['offlineOnline']['beforeOffline'] is True,
                     'до офлайна navigator.onLine === true',
                     result['offlineOnline']['beforeOffline'])
        context.set_offline(True)
        result['offlineOnline']['afterOffline'] = page.evaluate('() => navigator.onLine')
        checks.fatal(result['offlineOnline']['afterOffline'] is False,
                     'после set_offline(True) до перезагрузки navigator.onLine === false',
                     result['offlineOnline']['afterOffline'])
        # №49 r2: снимок ДО второго reload; сбой не скрывает сетевой отказ.
        _second_carried = None
        _second_errors = result.setdefault('lifecycle', {}).setdefault('secondReloadErrors', [])
        try:
            lifecycle_mark(page, 'before-second-reload')
            _second_carried = lifecycle_serialize(page)
            if isinstance(_second_carried, str) and _second_carried:
                result.setdefault('lifecycle', {})['beforeSecondReload'] = _second_carried
                checks.check(True, 'снимок наблюдателя до второго reload получен')
            else:
                _second_errors.append('before: пустой снимок')
                checks.check(False, 'снимок наблюдателя до второго reload получен',
                             'пустой снимок')
        except Exception as _second_error:
            _second_errors.append('before: ' + str(_second_error))
            checks.check(False, 'снимок наблюдателя до второго reload получен',
                         'before: ' + str(_second_error))
        page.reload(wait_until='domcontentloaded', timeout=90000)
        result['offlineOnline']['afterReload'] = page.evaluate('() => navigator.onLine')
        checks.fatal(result['offlineOnline']['afterReload'] is False,
                     'после перезагрузки на новом офлайн-документе navigator.onLine === false',
                     result['offlineOnline']['afterReload'])
        wait_for(checks, page, '() => !!(window.TestPWA && window.TestPWA.snapshot)', 30,
                 'страница 107 открылась без сети')
        # №49 r2: ровно один attach в новом документе + restore + снимок после.
        try:
            _second_attach = lifecycle_attach(page, base + '/')
            result.setdefault('lifecycle', {})['attachedAfterSecondReload'] = _second_attach
            if isinstance(_second_attach, dict) and _second_attach.get('attached') is True:
                checks.check(True, 'наблюдатель поставлен в новом документе после второго reload')
            else:
                _second_errors.append('attach: ' + str(_second_attach))
                checks.check(False, 'наблюдатель поставлен в новом документе после второго reload',
                             _second_attach)
        except Exception as _second_error:
            _second_errors.append('attach: ' + str(_second_error))
            checks.check(False, 'наблюдатель поставлен в новом документе после второго reload',
                         'attach: ' + str(_second_error))
        if _second_carried:
            try:
                _second_restored = lifecycle_restore(page, _second_carried)
                _second_restore_ok = (isinstance(_second_restored, dict)
                                      and not _second_restored.get('errors'))
                if _second_restore_ok:
                    checks.check(True, 'прежние отметки и граница перенесены после второго reload')
                else:
                    _second_errors.append('restore: ' + str((_second_restored or {}).get('errors')))
                    checks.check(False, 'прежние отметки и граница перенесены после второго reload',
                                 (_second_restored or {}).get('errors'))
            except Exception as _second_error:
                _second_errors.append('restore: ' + str(_second_error))
                checks.check(False, 'прежние отметки и граница перенесены после второго reload',
                             'restore: ' + str(_second_error))
        try:
            lifecycle_mark(page, 'after-second-reload')
            _second_snapshot = lifecycle_capture(page, result, 'afterSecondReload')
            _second_capture_ok = (isinstance(_second_snapshot, dict)
                                  and 'error' not in _second_snapshot
                                  and _second_snapshot.get('attached') is True)
            if _second_capture_ok:
                checks.check(True, 'снимок наблюдателя после второго reload получен')
            else:
                _second_errors.append('capture: ' + str((_second_snapshot or {}).get('error')))
                checks.check(False, 'снимок наблюдателя после второго reload получен',
                             (_second_snapshot or {}).get('error'))
        except Exception as _second_error:
            _second_errors.append('capture: ' + str(_second_error))
            checks.check(False, 'снимок наблюдателя после второго reload получен',
                         'capture: ' + str(_second_error))
        facts = page.evaluate(JS_PAGE_FACTS)
        checks.check(facts['build'] == delivery.build,
                     'офлайн-страница объявляет сборку 107', facts.get('build'))
        checks.check(facts['controller'], 'офлайн-страница управляется service worker')
        cache_offline = page.evaluate(JS_VERIFY_CACHE, {
            'cache': cache_name(delivery.build),
            'cacheNames': [cache_name(delivery.build)],
            'records': manifest_records(delivery, base),
            'marker': marker_path(delivery.build),
        })
        checks.check(not cache_offline.get('missing') and not cache_offline.get('mismatch')
                     and not cache_offline.get('extra') and cache_offline.get('marker'),
                     'после остановки origin каждый SHA кэша 107 сходится',
                     {k: cache_offline.get(k) for k in ('missing', 'mismatch', 'extra', 'marker')})
        offline_read = page.evaluate(JS_OFFLINE_READ, {
            'path': FAULT_PATH,
            'cache': cache_name(delivery.build),
        })
        checks.check(offline_read.get('ok') and offline_read.get('sha') == delivery.sha[FAULT_PATH],
                     'изменённый ресурс офлайн читается с SHA комплекта 107', offline_read)
        checks.check(offline_read.get('cached') and offline_read.get('cachedSha') == delivery.sha[FAULT_PATH],
                     'копия изменённого ресурса в кэше 107 имеет SHA комплекта 107', offline_read)
        checks.fatal(offline_read.get('sha') != site.sha[FAULT_PATH],
                     'офлайн-чтение отдало изменённый ресурс, а не старый 106',
                     (offline_read.get('sha', '')[:16], site.sha[FAULT_PATH][:16]))
        checks.check(len(origin.snapshot()) == frozen,
                     'после остановки origin новых запросов в журнале нет',
                     len(origin.snapshot()) - frozen)
        state_offline = page.evaluate(JS_WAITING, {'scope': base + '/'})
        checks.check(state_offline.get('waiting') is False,
                     'офлайн: ожидающего воркера нет', state_offline)
        # Отдельная новая навигация: тот же адрес и SHA комплекта 107, но
        # документ новый (свой маркер), а origin уже остановлен и HTML не выдаёт.
        offline_fresh = page.evaluate('() => window.__qa49OfflineDocument === undefined')
        offline_proof = offline_navigation_proof(
            origin.snapshot(),
            page_path=PAGE_DOCUMENT_PATH,
            page_url=facts.get('url'),
            expected_url=base + PAGE_DOCUMENT_PATH,
            build=facts.get('build'),
            target_build=delivery.build,
            controller=facts.get('controller'),
            cache_ok=(not cache_offline.get('missing')
                      and not cache_offline.get('mismatch')
                      and not cache_offline.get('extra')
                      and cache_offline.get('marker')),
            origin_stopped=origin.stopped,
            offline_boundary=offline_boundary,
            fresh_document=offline_fresh)
        checks.check(offline_proof['ok'],
                     'офлайн: новая навигация по тому же адресу и SHA 107 без выдачи origin',
                     offline_proof['problems'])
        result['offline'] = {'read': offline_read, 'cache': cache_offline,
                             'recordsAtStop': frozen, 'navigation': offline_proof,
                             'freshDocument': offline_fresh}

        # ------------------------------------------------------------------
        # 8. Изоляция и посторонние ошибки — фатально.
        # ------------------------------------------------------------------
        records_all = origin.snapshot()
        counts = origin.counts()
        result['provenance'] = counts
        print(f'[{now()}] изоляция: {counts}; перехвачено извне: {len(external_requests)}')
        checks.fatal(counts.get('sw_script', 0) >= 2,
                     'сервер учёл загрузку воркера 106 и 107', counts.get('sw_script'))
        checks.fatal(counts.get('sw_fetch', 0) >= len(site.sha) + len(delivery.sha),
                     'сервер учёл запросы воркера за всеми файлами обоих комплектов',
                     counts.get('sw_fetch'))
        nav_proof = document_switch_proof(
            records_all,
            page_path=PAGE_DOCUMENT_PATH,
            initial_generation=106,
            initial_sha=site.sha['index-working-test.html'],
            target_generation=107,
            target_build=delivery.build,
            target_sha=delivery.sha['index-working-test.html'],
            recover_boundary=recover_boundary,
            offline_boundary=offline_boundary,
            fresh_document=recover_document.get('fresh'),
            controller_build=recover_document.get('controller'),
            page_url=recover_document.get('url'),
            expected_url=base + PAGE_DOCUMENT_PATH)
        result['documentSwitch'] = nav_proof
        checks.fatal(nav_proof['ok'],
                     'главный документ сменился после recover и до offline '
                     '(маркер recover-документа, сетевой HTML 107 same-origin, '
                     'контроллер 107, тот же адрес)',
                     nav_proof['problems'] or nav_proof['networkHtml'])
        core_records = [r for r in records_all if r.get('provenance') in
                        ('page_nav', 'page_sub', 'page_fetch', 'sw_fetch', 'sw_script')]
        checks.fatal(core_records and all(r.get('proxy') == 'absolute' for r in core_records),
                     'каждый файловый запрос страницы и воркера прошёл через локальный прокси',
                     [r.get('proxy') for r in core_records if r.get('proxy') != 'absolute'][:3])
        # Строгий вердикт сети по всей длине прогона, с явным делением:
        # допущенные записи старта (не больше одной) не считаются нарушением
        # приложения, но остаются в итоговом proxyBlocks и в вердикте чистоты.
        # Это промежуточный разбор ДО закрытия браузера: сверки журнала с
        # диском ещё нет, поэтому final=False (контракт qa49_netphase). Итоговый
        # вердикт ниже всегда считается с final=True и сверенным журналом.
        net_final = netphase.evaluate(origin.snapshot(), startup_boundary,
                                      external_requests, final=False)
        admitted_sequences = {r.get('seq') for r in net_final['admittedRecords']}
        blocked = [r for r in records_all if r.get('blocked')
                   and r.get('seq') not in admitted_sequences]
        checks.fatal(not blocked, 'сервер не принял ни одного чужого Host/метода/прокси '
                     '(кроме допущенного старта до границы)',
                     blocked[:3])
        foreign = [r for r in records_all
                   if r.get('host') and r.get('host') != '127.0.0.1:%d' % port
                   and not r.get('blocked')]
        checks.fatal(not foreign, 'все обслуженные запросы адресованы 127.0.0.1:%d' % port,
                     foreign[:3])
        checks.fatal(net_final['admitted'],
                     'внешние попытки: 0 или один допущенный CONNECT 403 до границы, '
                     'после границы — ни одной',
                     net_final['reasons'] or net_final['startup']['items'][:3]
                     or net_final['app']['items'][:3])
        checks.fatal(not external_requests,
                     'перехват страницы не увидел ни одного внешнего запроса',
                     external_requests[:3])
        checks.fatal(all('127.0.0.1' not in urllib.parse.urlsplit(item['url']).netloc
                         for item in external_requests),
                     'свой loopback не попадал под запрет')
        known = set(site.allow) | set(delivery.allow)
        off_allow = [r for r in records_all
                     if r.get('status') in (200, 503, 'dropped')
                     and r.get('path', '').lstrip('/') not in known
                     and r.get('provenance') != 'api']
        checks.fatal(not off_allow, 'ни один файл вне разрешённых комплектов не отдан',
                     off_allow[:3])
        result['externalRequests'] = external_requests
        result['proxyBlocks'] = origin.proxy_blocks()
        result['pageRequests'] = len(page_requests)

        stray_page_errors = list(page_errors)
        checks.fatal(not stray_page_errors, 'в прогоне нет ошибок страницы (pageerror)',
                     stray_page_errors[:5])
        console_control = strict_console_check(console_errors, records_all,
                                               origin.origin, console_windows)
        result['consoleControl'] = console_control
        result['consoleWindows'] = console_windows
        result['allowedConsole'] = console_control['allowed']
        checks.fatal(console_control['ok'],
                     'ошибки консоли только по явным контролям bad-receipt и line-503',
                     console_control['problems'])

        # ------------------------------------------------------------------
        # 9. Итог.
        # ------------------------------------------------------------------
        result['checks'] = checks.summary()
        result['api'] = [r for r in records_all if r.get('provenance') == 'api']
        result['pageErrors'] = page_errors
        result['consoleErrors'] = console_errors
        result['finishedAt'] = time.strftime('%Y-%m-%dT%H:%M:%S%z')
        code = 0 if checks.failed == 0 else 1

    except ScenarioFailure as error:
        print(f'[{now()}] СТОП: {error}')
        result['checks'] = checks.summary()
        if page is not None:
            lifecycle_capture(page, result, 'onScenarioFailure')
        result['blocker'] = str(error)
        result['pageErrors'] = page_errors
        result['consoleErrors'] = console_errors
        result['externalRequests'] = external_requests
        result['api'] = [r for r in origin.snapshot() if r.get('provenance') == 'api']
        code = 2
    except Exception:
        traceback.print_exc()
        result['checks'] = checks.summary()
        if page is not None:
            lifecycle_capture(page, result, 'onException')
        result['blocker'] = traceback.format_exc()
        result['pageErrors'] = page_errors
        result['consoleErrors'] = console_errors
        result['externalRequests'] = external_requests
        code = 3
    finally:
        try:
            origin.end_break()
        except Exception:
            pass
        try:
            if context is not None:
                context.close()
        except Exception:
            pass
        try:
            if browser is not None:
                browser.close()
        except Exception:
            pass
        try:
            if playwright is not None:
                playwright.stop()
        except Exception:
            pass
        origin.stop()

    # ----------------------------------------------------------------------
    # 9a. Консоль и ошибки страницы разбираются на ПОЛНОМ списке уже после
    #     закрытия браузера. Раньше вердикт считался до close(), поэтому
    #     сообщения, пришедшие во время закрытия (включая поздние pageerror),
    #     в него не попадали, а при остановке на сетевой проверке результат
    #     вообще выходил без consoleWindows и consoleControl. Окна берутся
    #     только фактически зарегистрированные сценарием: восстановленных по
    #     журналу окон здесь нет. Коды 2 и 3 не подменяются: поздняя ошибка
    #     делает прогон красным (код 1), но не выдаёт отказ за сетевой.
    # ----------------------------------------------------------------------
    records_after = origin.snapshot()
    console_control = strict_console_check(console_errors, records_after,
                                           origin.origin, console_windows)
    result['consoleWindows'] = dict(console_windows)
    result['consoleControl'] = console_control
    result['allowedConsole'] = console_control['allowed']
    result['pageErrors'] = list(page_errors)
    result['consoleErrors'] = list(console_errors)
    checks.check(not page_errors,
                 'после закрытия: все ошибки страницы (pageerror) сохранены и разобраны',
                 list(page_errors)[:5])
    checks.check(console_control['ok'],
                 'после закрытия: консоль разобрана на полном списке сообщений',
                 console_control['problems'])
    result['checks'] = checks.summary()
    if code not in (2, 3):
        code = 0 if checks.failed == 0 else 1

    # ----------------------------------------------------------------------
    # 10. Итог ПОСЛЕ закрытия браузера и остановки origin: журнал с диска
    #     сверяется с памятью запись в запись, и только затем считаются
    #     раздельные вердикты — сетевой чистоты и поведения. Код возврата
    #     ненулевой при любом блоке, даже допущенном на старте.
    # ----------------------------------------------------------------------
    memory_records = origin.snapshot()
    disk_records, journal_problem, journal_sha = netphase.read_journal(log_path)
    reconciled = netphase.reconcile(memory_records, disk_records, journal_problem)
    reconciled['sha256'] = journal_sha
    final_net = netphase.evaluate(memory_records, startup_boundary,
                                  external_requests, journal=reconciled)
    verdict = netphase.settle(final_net, checks.failed, code)
    result['startupBoundary'] = startup_boundary
    result['journal'] = {'path': log_path, 'lines': len(disk_records),
                         'sha256': journal_sha, 'reconciled': reconciled['same'],
                         'detail': reconciled.get('detail', '')}
    result['proxyBlocks'] = verdict['proxyBlocks']
    result['netVerdict'] = verdict['netVerdict']
    result['behaviourVerdict'] = verdict['behaviourVerdict']
    result['evidenceCollected'] = verdict['evidenceCollected']
    result['exitCode'] = verdict['exitCode']
    result['net'] = final_net
    if verdict['reasons']:
        result['settleBlocker'] = verdict['reasons']
    print(f'[{now()}] вердикт сети: {verdict["netVerdict"]}; поведение: '
          f'{verdict["behaviourVerdict"]}; внешних записей: '
          f'{len(verdict["proxyBlocks"])}; код {verdict["exitCode"]}')
    try:
        with open(os.path.join(out_dir, 'update-break-result.json'), 'x', encoding='utf-8') as handle:
            json.dump(result, handle, ensure_ascii=False, indent=2)
    except Exception:
        traceback.print_exc()
        code = 3
    print(f'[{now()}] журнал: {log_path}')
    print(f'[{now()}] итог: {os.path.join(out_dir, "update-break-result.json")}')
    if code == 3:
        return 3
    return verdict['exitCode']


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description='№49: реальный обрыв обновления working-test 106→107 в Chromium')
    parser.add_argument('--root106', required=True,
                        help='каталог комплекта 106 из git a5014888')
    parser.add_argument('--manifest106', required=True,
                        help='его working-test/build-manifest.json')
    parser.add_argument('--root107', required=True,
                        help='каталог проверяемого checkout')
    parser.add_argument('--manifest107', required=True,
                        help='его working-test/build-manifest.json')
    parser.add_argument('--expect-build106', required=True,
                        help='ожидаемая сборка 106 (только e18b04055455bf0a)')
    parser.add_argument('--expect-build107', required=True,
                        help='ожидаемая сборка 107 из version.json')
    parser.add_argument('--chromium', default=None,
                        help='необязательный путь к Chromium; по умолчанию штатный Playwright')
    parser.add_argument('--out', default=None,
                        help='новый уникальный каталог итога; по умолчанию run-<время>-<pid>')
    parser.add_argument('--timeout', type=float, default=120.0,
                        help='общий предел ожиданий, секунды')
    options = parser.parse_args(argv)
    return run(options)


if __name__ == '__main__':
    raise SystemExit(main())