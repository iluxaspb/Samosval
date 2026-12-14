#!/usr/bin/env python3
"""Chromium-регрессия аудита 106, пункт 26: понятный экран «Линии» без смены.

Требование плана (этап 6, п.26): вкладка «Линия» без смены объясняет словами,
что смены нет и кто её открывает, и показывает только те действия, на которые
есть право. Если табель разрешён — видимый и работающий путь в действующий
табель через штатную навигацию. Матрица ролей сверяется с DEFAULT_PERMISSIONS.

Почему браузер: видимость блока, текст подсказки и реальное открытие табеля
живут только в настоящем DOM. Юнит-проверка матрицы прав — отдельный файл
working-test/source/core/line-empty-role.test.mjs.

Проверяется связь с настоящими обработчиками, а не только вид разметки:
  * тест НЕ вызывает проверяемый помощник syncLineEmptyState и НЕ вызывает
    renderLine напрямую. Роль меняется штатными applyRoleUI/updateNavUI и
    renderAll; renderAll сам планирует renderLine через scheduleRenderLine
    (core/04), тот сам решает вид экрана без смены;
  * переход «активная смена → пустая» и отзыв вкладки «Линия» идут через те же
    штатные обработчики, без сброса состояния из теста;
  * данные табеля подменены только на уровне источника (mock host/remote):
    openTabelV2, entry.mjs, workspace, store и проверка прав настоящие. Вид
    (view) берётся из permissionsLoaded && hasTabAccess('timesheet'), как в
    core/21-nas-runtime.js:1181, а не задаётся руками;
  * шаг «отказ без доступа к основному листу» идёт в ОТДЕЛЬНОМ браузерном
    контексте (чистое хранилище) и первым: рабочее открытие успевает записать
    конфиг объекта в IndexedDB, и на той же странице отказа уже не будет.
    Удалять базы из живого приложения бесполезно — оно тут же создаёт их снова
    (проверено: deleteDatabase возвращает успех, а база остаётся).

Что доказывается:
  S1  шесть штатных ролей (пять записей DEFAULT_PERMISSIONS + админ) без смены:
      видимый блок, подсказка, кнопки старта/табеля/заявки ровно по правам;
      нигде нет «Нажмите кнопку ниже» без кнопки старта. Видимость кнопок
      нижней панели сверяется по фактическому ALL_TABS из 00-config-state.js:
      для каждой вкладки с кнопкой видимость = hasTabAccess (admin — canAdmin);
      у «Чата» кнопки в панели нет по проекту (chat-layout.test.mjs:112) —
      это отмечается отдельно, отсутствующая кнопка не требуется;
  S2  роль без права старта, но с табелем (настройка вкладок роли): старта нет,
      «Открыть табель» есть. С выданным штатно sheetAccess открывается РАБОЧИЙ
      основной лист (вид «Смена», а не отказ workspace.mjs:238); без sheetAccess
      виден понятный отказ, а не пустой экран. «Создать заявку» открытием
      табеля не считается. На снимке проверяется видимый текст объяснения и
      обеих кнопок, их размеры и то, что они целиком в экране;
  S3  роль без старта и без табеля: ни одной кнопки, объяснение «прораб или
      мастер», ничего не обещано;
  S4  право старта работает как прежде: кнопка видна, окно старта открывается;
  S5  смена роли без renderAll (путь профиля из кеша, core/04): applyRoleUI
      сам обновляет подсказку, текст и обе кнопки табеля — устаревших нет;
  S6  права ещё не загружены (permissionsLoaded=false): нейтральное «Проверяю
      права доступа…», без кнопок и без ложного «нет доступа»;
  S7  активная смена: блок скрыт, карточки на месте, баннер «Режим просмотра»
      не показывается одновременно с блоком;
  S8  вкладка «Линия» недоступна роли: блок не показывается, навигация без неё;
  S9  отказ без права табеля (entry.mjs:20): видимый отказ «Нет доступа к
      табелю», табель не открыт, форма заявки его не подменяет; в этом шаге
      ровно одна ожидаемая ошибка консоли, в остальных шагах — ноль;
  S10 возврат из табеля: нижняя панель возвращает «Линию» и блок снова на месте;
  S11 ширины 393×852 и 320: нет горизонтальной прокрутки, подсказка на месте;
  S12 сырой журнал: ноль pageerror, ноль ошибок консоли (кроме ровно одной
      ожидаемой в S9, отделённой по границам шага без стирания журнала), ноль
      сорванных запросов и внешних обращений в обоих контекстах; предел
      30 машин × 20 рейсов не превышен (фикстура 2 × 1);
  S13 цепочка renderAll → scheduleRenderLine → renderLine без прямого рендера:
      активная смена → пустая, и смена роли, применённая без applyRoleUI, но с
      renderAll: экран без смены перерисовывает именно renderLine;
  S14 лобби настоящим путём из меню «Выйти в лобби» (show без renderAll):
      сразу после show() пустой блок скрыт и физически, и для клавиатуры —
      реальный цикл Tab не попадает в его кнопки; физическое нажатие «Линии»
      уводит из лобби и возвращает блок; повторный вход/выход не теряет
      кнопки и не даёт двойного действия; активная смена и роль без права
      «Линии» блок не показывают.

Данные вымышленные. Сеть: только локальный http-стенд, всё остальное
обрывается маршрутом. Источник данных табеля подменён локально (mock host с
mock remote) — это единственная подмена: сам openTabelV2, entry.mjs, workspace,
store, sheet-access и проверка прав настоящие. Права не подменяются.

Режимы:
  * --source (по умолчанию) — модуль core собран из актуальных исходников,
    anim-speeds подставлен из исходника, разметка блока взята из
    working-test/source/shell.html; файлы не пишутся, подмена живёт в памяти
    http-ответа;
  * --built — собранная страница как есть (на коммите пункта ожидаемо красный:
    в сборке ещё старая разметка и старое условие);
  * --negative-control=no-apply-sync — только для доказательства RED: в
    памяти ответа из core убирается вызов syncLineEmptyState из applyRoleUI.
    Приложение и файлы не меняются; стенд обязан упасть на S5/S6, иначе тест
    не проверяет интеграцию.

Снимки. Каждый прогон пишет в свой каталог:
  $WORKING_TEST_SHOTS (по умолчанию /tmp/opencode/shots) / <режим> / <запуск>.
Раньше все режимы писали один путь, и прогон --built затирал зелёные снимки
--source (найдено главным: S2-lopater-tabel.png стал пустой Линией). Поэтому
каталог зависит и от режима (source/built), и от запуска (время + pid), а
существующий каталог не переиспользуется: повтор не перезаписывает прежние
снимки. Снимки сохраняются с SHA-256 в measurements и печатаются в конце.

Песочница Chromium включается явно и всегда (chromium_sandbox=True): тест
рассчитан на штатный раннер и локальный стенд с разрешённой песочницей.
Отключать её нельзя — на этом стенде так проверять нечего.

Запуск (локально — видимое окно на :99, в CI — headless):
  DISPLAY=:99 python3 tests/global/line-empty-role-browser.py --source
  env -u DISPLAY CI=true GITHUB_ACTIONS=true python3 tests/global/line-empty-role-browser.py --source
  WORKING_TEST_SHOTS=/tmp/opencode/modernization-30x20/p26/evidence \
    python3 tests/global/line-empty-role-browser.py --source
Код возврата: 0 — все сценарии совпали, 1 — есть провалы.
"""
import argparse
import hashlib
import http.server
import json
import os
import re
import threading
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "working-test"
SOURCE = APP / "source"
PAGE_PATH = "/index-working-test.html"
ANIM_MODULE = "features/anim-speeds.js"
NEGATIVE_CONTROLS = ("no-apply-sync",)


def shots_root():
    """Корень снимков: WORKING_TEST_SHOTS или /tmp/opencode/shots (как в п.25)."""
    return Path(os.environ.get("WORKING_TEST_SHOTS", "/tmp/opencode/shots"))


def run_shots_dir(mode):
    """Свой каталог на КАЖДЫЙ запуск: <корень>/<режим>/<время>-p<pid>[-N].

    Каталог создаётся с exist_ok=False: если имя занято (тот же pid и секунда
    при повторе), берётся следующее. Поэтому повторный прогон не перезаписывает
    прежние снимки, даже если режим совпал.
    """
    base = shots_root() / mode
    base.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%dT%H%M%S")
    for attempt in range(100):
        name = "%s-p%d" % (stamp, os.getpid()) + ("" if attempt == 0 else "-%d" % (attempt + 1))
        path = base / name
        try:
            path.mkdir(parents=False, exist_ok=False)
            return path
        except FileExistsError:
            continue
    raise SystemExit("не удалось создать уникальный каталог снимков в " + str(base))

# Лимит плана: не больше 30 машин и 20 рейсов на машину. Здесь фикстура меньше
# предела: на экран без смены карточки не влияют, нужен только контроль.
TRUCKS = 2
TRIPS = 1

SETUP = """(() => {
  // Никакого hasPermission=()=>true: роли берутся из DEFAULT_PERMISSIONS и
  // проверяются настоящими hasPermission/hasTabAccess. showError НЕ
  // подменяется: отказ должен пройти штатный путь (console.error + видимый
  // toast/панель), иначе доказана только передача строки.
  document.getElementById('authOverlay').style.display = 'none';
  document.querySelectorAll('.container').forEach(x => { x.style.display = 'block'; });
  document.querySelector('nav').style.display = 'flex';
  document.getElementById('mainHeader').style.display = '';
  currentUserStatus = 'active';
  currentUid = 'u_role';
  permissionsLoaded = true;
  settings.cycleMinutes = 15;
  settings.holdArrive = 0.5; settings.holdLoad = 0.5; settings.holdTtn = 0.5;
  settings.holdNoReturn = 0.5; settings.holdVib = 0;
  offlinePendingForTruck = () => false;
  // Справочник объектов нужен живому openTabelV2 (иначе он ждёт сеть).
  state.objects = [{ id: 'site-a', name: 'Объект А', startDate: '2026-12-14' }];
  document.body.setAttribute('data-perms-ready', '1');
  return true;
})()"""

HELPER = """(() => {
  const q = id => document.getElementById(id);
  const vis = el => !!el && el.isConnected && getComputedStyle(el).display !== 'none'
    && el.getClientRects().length > 0;
  const flat = el => el ? (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim() : null;

  // Переход на «Линию» — только навигация теста; вид экрана и кнопки ставят
  // настоящие обработчики (applyRoleUI / renderLine), тест их не подправляет.
  function showLine() {
    document.querySelectorAll('.tab-content').forEach(x => {
      x.classList.remove('active'); x.style.display = 'none';
    });
    const tab = q('tab-line');
    tab.classList.add('active'); tab.style.display = 'block';
    document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
    const nav = q('nav-line'); if (nav) nav.classList.add('active');
    const lobby = q('lobbyScreen'); if (lobby) lobby.hidden = true;
  }

  function rect(id) {
    const el = q(id);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width),
             h: Math.round(r.height), vis: vis(el),
             label: (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim() };
  }

  function read() {
    const blockEl = q('startShiftContainer');
    return {
      block: vis(blockEl),
      // Видимый текст блока и геометрия кнопок: снимок обязан показывать
      // подсказку и обе разрешённые кнопки, а не только display в разметке.
      blockText: flat(blockEl),
      rects: {
        start: rect('startShiftBtn'),
        tabel: rect('lineOpenTabelBtn'),
        request: rect('tabelCreateRequestBtn')
      },
      start: vis(q('startShiftBtn')),
      tabel: vis(q('lineOpenTabelBtn')),
      request: vis(q('tabelCreateRequestBtn')),
      title: q('startShiftTitle') ? q('startShiftTitle').textContent : null,
      note: q('startShiftNote') ? q('startShiftNote').textContent : null,
      navTabel: vis(q('nav-tabel-v2')),
      navLine: vis(q('nav-line')),
      canStart: hasPermission('start_shift'),
      canTabel: hasTabAccess('timesheet'),
      lineAccess: hasTabAccess('line'),
      activeShift: vis(q('activeShiftContainer')),
      banner: vis(q('viewOnlyBanner')),
      lineActive: q('tab-line').classList.contains('active'),
      lobby: q('lobbyScreen') ? q('lobbyScreen').hidden === false : null,
      shift: !!state.shift
    };
  }

  // Роль ставится в те же переменные, что и профиль пользователя. Никаких
  // вызовов проверяемого помощника: вид экрана обновляют только applyRoleUI,
  // renderAll и renderLine.
  function setRole(name, opts) {
    opts = opts || {};
    permissionsLoaded = true;
    permissionsConfig = JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS));
    if (opts.tabs) {
      const prev = permissionsConfig[name] || { actions: opts.actions || [] };
      permissionsConfig[name] = { tabs: opts.tabs.slice(), actions: opts.actions || prev.actions };
    }
    currentUserRole = name; currentUserStatus = 'active';
    // Смену снимает только тест, который её и ставил: смена роли сама по
    // себе состояние смены не трогает (иначе проверка «роль сменилась при
    // активной смене» проверяла бы сброс, сделанный тестом).
    if (!opts.keepShift) {
      state.shift = null; state.trucks = []; state.logs = []; state.truckStatus = {};
    }
  }

  function role(name, opts) {
    setRole(name, opts);
    showLine();
    updateNavUI(); applyRoleUI(); renderAll();
    return true;
  }

  // Точная копия пути профиля из кеша (core/04-subscriptions.js:455):
  // роль меняется, renderAll НЕ вызывается.
  function roleOnly(name, opts) {
    setRole(name, opts);
    updateNavUI(); applyRoleUI();
    return true;
  }

  // Роль без вызова обработчиков: нужна только для S13, чтобы доказать, что
  // именно renderLine (через renderAll) сам приводит экран без смены в порядок.
  function roleNoApply(name, opts) { setRole(name, opts); return true; }

  function loading() {
    permissionsLoaded = false; permissionsConfig = {}; currentUserRole = 'viewer';
    state.shift = null;
    updateNavUI(); applyRoleUI();
    return true;
  }

  function shiftOn(role) {
    currentUserRole = role; currentUserStatus = 'active'; permissionsLoaded = true;
    permissionsConfig = JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS));
    state.shift = { id: 's1', objectId: 'o1', objectName: 'Объект', startDate: '14.12.2026' };
    state.trucks = [
      { id: 't1', brand: 'Мерседес', number: 'к100хм199', defaultVol: 12, isGAI: false },
      { id: 't2', brand: 'Камаз', number: 'м112ор178', defaultVol: 15, isGAI: false }
    ];
    state.logs = [{ id: 'l1', truckId: 't1', volume: 12, timestamp: Date.now(), shiftId: 's1' }];
    state.truckStatus = { t1: { onLine: true, shiftId: 's1' }, t2: { onLine: true, shiftId: 's1' } };
    showLine();
    updateNavUI(); applyRoleUI(); renderAll();
    return true;
  }

  // Смена закончилась: состояние снимается, дальше работает штатный renderAll.
  function clearShift() {
    state.shift = null; state.trucks = []; state.logs = []; state.truckStatus = {};
    renderAll();
    return true;
  }

  // Фактическая видимость кнопок нижней панели против прав. ALL_TABS читается
  // из настоящего исходника (00-config-state.js), а не из копии в тесте.
  function navState() {
    const nav = q('bottomNav');
    const out = { navVisible: vis(nav), tabs: {} };
    for (const tab of ALL_TABS) {
      const id = tab === 'timesheet' ? 'nav-tabel-v2' : 'nav-' + tab;
      const btn = q(id);
      out.tabs[tab] = {
        id: id, exists: !!btn, visible: vis(btn),
        allowed: tab === 'admin' ? canAdmin() : hasTabAccess(tab)
      };
    }
    return out;
  }

  // Минимальный источник данных табеля: только чтение записей. Это подмена
  // данных, не прав: view считает сам вызывающий код по правам.
  function makeRemote(records) {
    const map = new Map(records.map(([k, v]) => [k, { revision: 1, data: v }]));
    return {
      provider: 'ubuntu',
      async list(objectId) {
        return [...map.entries()].filter(([k]) => k.startsWith(objectId + '/'))
          .map(([k, v]) => [k, { revision: v.revision, data: v.data }]);
      },
      async read(key) {
        const v = map.get(key);
        return v ? { revision: v.revision, data: v.data } : { revision: 0, data: null };
      },
      async commit() { return { status: 'ok' }; },
      async history() { return []; },
      watch() { return () => {}; },
      setPollMs() { return true; }
    };
  }

  function host(opts) {
    opts = opts || {};
    // Как в core/21-nas-runtime.js:1181: вид табеля — это права, а не флаг теста.
    const view = opts.view === undefined
      ? (permissionsLoaded && hasTabAccess('timesheet')) : !!opts.view;
    const h = {
      session: () => ({
        projectId: 'qa-proj', workspaceId: 'qa-ws', uid: currentUid, name: 'QA',
        role: currentUserRole, active: currentUserStatus === 'active', view: view,
        edit: hasPermission('timesheet_edit'),
        objectId: state.shift ? state.shift.objectId : null,
        provider: 'ubuntu', runtimeId: 1,
        // Штатный формат области хранения NAS: [провайдер, база, пространство, uid].
        providerScope: JSON.stringify(['ubuntu', 'https://samosval-test.iluxa.pro', 'qa-ws', currentUid])
      }),
      objects: [{ id: 'site-a', name: 'Объект А', startDate: '2026-12-14' }],
      get shift() { return state.shift; },
      snapshot: () => ({ shift: state.shift, trucks: state.trucks, statuses: state.truckStatus,
                         logs: state.logs, audit: [], archive: [] }),
      workspace: { collection: () => ({ get: async () => ({ docs: [] }) }) },
      readCatalog: async () => ({ equipment: [], people: [] }),
      users: async () => [],
      registerPresenceLeave: () => () => {},
      createObject: async name => ({ id: 'site-new', name })
    };
    if (opts.sheetAccess) {
      // Доступ к основному листу выдан штатно: sheetAccess в конфигурации
      // объекта (sheet-access.mjs). Никаких изменений прав роли.
      h.remoteFactory = async () => {
        if (!h.__remote) {
          const D = await import(new URL('./working-test/tabel-v2/table-domain.mjs',
            document.baseURI).href);
          const cfg = D.config({ id: 'site-a', name: 'Объект А', startDate: '2026-12-14' });
          cfg.sheetAccess = { linked: opts.sheetAccess === 'uid'
            ? { users: { [currentUid]: true } }
            : { roles: { [currentUserRole]: true } } };
          h.__remote = makeRemote([['site-a/config', cfg]]);
        }
        return h.__remote;
      };
    }
    return h;
  }

  function stubHost(opts) { nasTabelHost = () => host(opts); }

  function tabel() {
    const app = document.querySelector('.tn-app');
    const main = app ? app.querySelector('main') : null;
    const mainText = flat(main);
    return {
      open: vis(app),
      mainText: mainText,
      refusal: !!mainText && /Нет доступа/.test(mainText),
      shiftContent: !!app && !!app.querySelector('[data-shift-content]'),
      views: app ? [...app.querySelectorAll('[data-view]')].map(e => (e.innerText || '').trim()) : [],
      lineActive: q('tab-line').classList.contains('active'),
      navTabelActive: q('nav-tabel-v2').classList.contains('active'),
      requestDialog: !!document.querySelector('dialog[open]'),
      instance: !!globalThis.__tabelV2Instance,
      objectId: globalThis.__tabelV2Instance ? globalThis.__tabelV2Instance.objectId() : null
    };
  }

  function toast() {
    const t = q('toast');
    return t ? { visible: t.classList.contains('show'), text: flat(t) } : null;
  }

  // Настоящий модуль лобби (50-lobby.js) с настоящим монтированием. Видимость
  // меняется его же show()/browseAway(), а не ручным hidden.
  function lobbyStart() {
    if (window.__wtLobby) return true;
    const api = WorkingTestLobby.createLobby({
      doc: document,
      mount: document.getElementById('lobbyScreen'),
      headerMount: document.getElementById('shiftHeaderLobby'),
      returnMount: document.getElementById('lobbyReturnBtn'),
      currentUser: () => ({ uid: currentUid, displayName: 'QA',
        role: currentUserRole, status: currentUserStatus }),
      hasPermission: a => hasPermission(a),
      autoShow: false,
      onReturn: () => {}
    });
    api.start();
    api.setShifts([{ id: 's1', name: 'Объект А', type: 'day',
      joinState: 'member', objectId: 'site-a' }]);
    return true;
  }

  window.__p26 = { role, roleOnly, roleNoApply, loading, shiftOn, clearShift,
    stubHost, read, navState, tabel, toast, showLine, lobbyStart };
  return true;
})()"""


def build_id():
    return json.loads((APP / "build-manifest.json").read_text())["version"]


def extract_element(html, marker):
    """Подстрока элемента, начинающегося с marker, до парного </div>."""
    start = html.find(marker)
    if start < 0:
        return None
    depth, i = 0, start
    while i < len(html):
        if html.startswith("<div", i):
            depth += 1
            i += 4
        elif html.startswith("</div>", i):
            depth -= 1
            i += 6
            if depth == 0:
                return html[start:i]
        else:
            i += 1
    return None


def source_page(negative=None):
    """index-working-test.html с актуальными исходниками затронутых модулей.

    Сборка не выполняется, файлы не пишутся: подмена живёт в памяти ответа.
    Подставляются ровно три вещи: разметка блока «Смена еще не начата»
    (shell.html), модуль core целиком из исходников (правка в
    core/04-subscriptions.js) и модуль anim-speeds (живой рендер экрана).

    negative='no-apply-sync' убирает из core в памяти вызов
    syncLineEmptyState из applyRoleUI — только для доказательства RED.
    """
    html = (ROOT / "index-working-test.html").read_text()
    bid = build_id()
    spec = json.loads((APP / "modules.json").read_text())

    core_tag = re.search(
        r'<script[^>]*src="\./working-test/build/[0-9a-f]+/core\.js"[^>]*></script>', html)
    if not core_tag:
        raise SystemExit("в index-working-test.html не найден тег модуля core")
    core_module = next((m for m in spec["modules"] if m["name"] == "core"), None)
    if not core_module or "sources" not in core_module:
        raise SystemExit("в modules.json модуль core собран не из sources")
    core_body = "".join((SOURCE / p).read_text() for p in core_module["sources"])
    if "</script" in core_body:
        raise SystemExit("в исходниках core есть '</script' — inline-подмена невозможна")

    if negative == "no-apply-sync":
        line = "    window.__wtSyncLineEmptyState?.();\n"
        if core_body.count(line) != 1:
            raise SystemExit("негативный контроль: ожидался ровно один вызов в applyRoleUI")
        core_body = core_body.replace(line, "")
        print("НЕГАТИВНЫЙ КОНТРОЛЬ: вызов syncLineEmptyState убран из applyRoleUI (только в памяти)")
    elif negative:
        raise SystemExit("неизвестный негативный контроль: " + negative)

    anim_tag = re.search(
        r'<script[^>]*src="\./working-test/build/[0-9a-f]+/anim-speeds\.js"[^>]*></script>', html)
    if not anim_tag:
        raise SystemExit("в index-working-test.html не найден тег модуля anim-speeds")
    anim_body = (SOURCE / ANIM_MODULE).read_text()
    if "</script" in anim_body:
        raise SystemExit("в features/anim-speeds.js есть '</script' — inline-подмена невозможна")

    marker = '<div id="startShiftContainer"'
    new_block = extract_element((SOURCE / "shell.html").read_text(), marker)
    if not new_block:
        raise SystemExit("в working-test/source/shell.html нет блока startShiftContainer")
    old_block = extract_element(html, marker)
    if not old_block:
        raise SystemExit("в index-working-test.html нет блока startShiftContainer")
    html = html.replace(old_block, new_block)

    stale = []
    built_core = APP / "build" / bid / "core.js"
    if built_core.exists():
        built = built_core.read_text()
        stale = [p for p in core_module["sources"] if (SOURCE / p).read_text() not in built]
    print("РЕЖИМ: --source, сборка", bid, "(core из исходников, anim-speeds inline, разметка из shell.html)")
    print("  отличаются от сборки:", ", ".join(stale) if stale else "нет")
    return (html.replace(core_tag.group(0), "<script>\n" + core_body + "\n</script>")
                .replace(anim_tag.group(0), "<script>\n" + anim_body + "\n</script>"))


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


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--source", action="store_true",
                        help="исходники затронутых модулей и разметки (режим по умолчанию)")
    parser.add_argument("--built", action="store_true",
                        help="собранная страница как есть (на коммите пункта ожидаемо красный)")
    parser.add_argument("--headed", action="store_true", help="показать окно браузера")
    parser.add_argument("--headless", action="store_true", help="без окна")
    parser.add_argument("--chromium", default=None, help="путь к исполняемому файлу Chromium")
    parser.add_argument("--json", default=None, help="куда сохранить измерения (JSON)")
    parser.add_argument("--negative-control", choices=NEGATIVE_CONTROLS, default=None,
                        help="RED-контроль цепочки: no-apply-sync (только с --source)")
    args = parser.parse_args()
    if args.source and args.built:
        raise SystemExit("--source и --built взаимоисключающие")
    if args.negative_control and args.built:
        raise SystemExit("негативный контроль возможен только с --source")

    # Песочница Chromium включена явно и всегда: стенд рассчитан на неё, и
    # «проверить без песочницы» здесь не является допустимым режимом.
    sandbox = True
    ci = (os.environ.get("CI", "").lower() in ("1", "true")
          or os.environ.get("GITHUB_ACTIONS", "").lower() in ("1", "true"))
    headless = True if ci else False
    if args.headed:
        headless = False
    if args.headless:
        headless = True
    if not headless and not os.environ.get("DISPLAY"):
        raise SystemExit("видимый браузер требует DISPLAY=:99 (или запустите с --headless)")
    mode = "built" if args.built else "source"
    if args.negative_control:
        mode += "-" + args.negative_control
    SHOTS = run_shots_dir(mode)
    print("ОКНО:", "headless" if headless else "видимое на DISPLAY=" + os.environ["DISPLAY"])
    print("РЕЖИМ:", mode, "| песочница Chromium: включена")
    print("СНИМКИ:", SHOTS)

    use_source = not args.built
    page_override = source_page(args.negative_control) if use_source else None
    if args.built:
        print("СБОРКА:", build_id(), "(собранная страница как есть)")
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(page_override))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = "http://127.0.0.1:%d" % server.server_port

    failures = []
    results = {}
    shots_sha = {}
    external = []
    errors = []
    console_errors = []
    failed_requests = []

    def check(name, ok, message):
        if not ok:
            failures.append(name + ": " + message)

    def shot(name, full_page=False, pg=None):
        path = SHOTS / name
        (pg or page).screenshot(path=str(path), full_page=full_page)
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        shots_sha[str(path)] = digest
        return path, digest

    def act(js, wait=450):
        """Штатное действие + ожидание расписания renderAll→renderLine."""
        page.evaluate(js)
        page.wait_for_timeout(wait)
        return page.evaluate("() => window.__p26.read()")

    def tab_cycle(pg, presses=60):
        """Реальный цикл Tab: какие элементы получают фокус (без Enter)."""
        focused = []
        for _ in range(presses):
            pg.keyboard.press("Tab")
            info = pg.evaluate("""() => {
                const el = document.activeElement;
                if (!el) return null;
                const block = document.getElementById('startShiftContainer');
                return { id: el.id || '', tag: el.tagName,
                         inBlock: !!(block && block.contains(el)),
                         text: (el.innerText || el.getAttribute('aria-label') || '')
                           .replace(/\\s+/g, ' ').trim().slice(0, 40) };
            }""")
            focused.append(info)
        return focused

    try:
        with sync_playwright() as play:
            browser = play.chromium.launch(executable_path=args.chromium, headless=headless,
                                           chromium_sandbox=sandbox)
            try:
                def open_page(errs, cons, failed):
                    """Свежий контекст = чистое хранилище табеля.

                    IndexedDB и адреса табеля переживают перезагрузку страницы,
                    поэтому «чистый лист» делается новым контекстом браузера, а
                    не удалением баз: живое приложение тут же создаёт их снова
                    (проверено: deleteDatabase возвращает успех, а база остаётся).
                    """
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
                    pg = context.new_page()
                    pg.on("pageerror", lambda e: errs.append(str(e)))
                    pg.on("console",
                          lambda m: cons.append(m.text) if m.type == "error" else None)
                    pg.on("requestfailed",
                          lambda r: failed.append("%s %s" % (r.url, r.failure)))
                    pg.goto(base_url + PAGE_PATH, wait_until="domcontentloaded")
                    pg.wait_for_timeout(2500)
                    pg.evaluate(SETUP)
                    pg.evaluate(HELPER)
                    return context, pg

                # ===== S2: отказ без доступа к основному листу =====
                # Отдельный контекст и ПЕРВЫЙ шаг: рабочий табель ниже пишет
                # конфиг объекта (с выданным sheetAccess) в хранилище, и на той
                # же странице отказ уже не наступит. Это штатный отказ
                # workspace.mjs:238 (view true, sheetAccess нет), а не entry.mjs:20.
                ref_external_start = len(external)
                ref_errors, ref_console, ref_failed = [], [], []
                ref_ctx, ref_page = open_page(ref_errors, ref_console, ref_failed)
                try:
                    ref_page.evaluate("""() => window.__p26.role('lopater',
                        {tabs:['line','report','chat','timesheet']})""")
                    ref_page.wait_for_timeout(450)
                    ref_page.evaluate("async () => { await window.__p26.stubHost({sheetAccess:null}); }")
                    ref_page.evaluate("() => document.getElementById('lineOpenTabelBtn').click()")
                    ref_page.wait_for_function("() => !!document.querySelector('.tn-app')",
                                               timeout=15000)
                    ref_page.wait_for_function("""() => {
                        const app = document.querySelector('.tn-app');
                        const main = app && app.querySelector('main');
                        return !!main && /Нет доступа/.test(main.innerText || '');
                    }""", timeout=20000)
                    t2b = ref_page.evaluate("() => window.__p26.tabel()")
                    results["S2.noSheetAccess"] = t2b
                    check("S2 отказ листа", t2b["refusal"] is True,
                          "без sheetAccess нет понятного отказа: %r" % t2b["mainText"])
                    check("S2 отказ листа", "основному листу" in (t2b["mainText"] or ""),
                          "отказ не про основной лист: %r" % t2b["mainText"])
                    check("S2 отказ листа", t2b["requestDialog"] is False,
                          "форма заявки подменила отказ листа")
                    check("S2 отказ листа", t2b["lineActive"] is False,
                          "вкладка «Линия» осталась активной под отказом табеля")
                    shot("S2-tabel-refusal.png", pg=ref_page)
                    check("S2 отказ листа", not ref_errors,
                          "pageerror в шаге отказа: %r" % ref_errors[:3])
                    check("S2 отказ листа", not ref_console,
                          "ошибки консоли в шаге отказа листа: %r" % ref_console[:3])
                    check("S2 отказ листа", not ref_failed,
                          "запросы шага отказа сорвались: %r" % ref_failed[:3])
                    ref_external = external[ref_external_start:]
                    check("S2 отказ листа", not ref_external,
                          "внешние обращения в шаге отказа листа: %r" % ref_external[:3])
                finally:
                    ref_ctx.close()

                # Сырой журнал не стираем: границы фаз считаем индексами.
                boot_start = len(external)
                context, page = open_page(errors, console_errors, failed_requests)
                external_boot = external[boot_start:]
                run_start = len(external)

                # ===== S1: шесть штатных ролей без смены =====
                expected = {
                    # роль: (старт, табель, заявка)
                    "senior_foreman": (True, True, True),
                    "foreman": (True, True, True),
                    "master": (True, False, False),
                    "lopater": (False, False, False),
                    "viewer": (False, False, False),
                    "admin": (True, True, True),
                }
                s1 = {}
                nav_seen = {}
                for role, exp in expected.items():
                    r = act("() => window.__p26.role(%r)" % role)
                    s1[role] = r
                    check("S1 " + role, r["block"] is True,
                          "блок без смены не виден: %r" % r)
                    check("S1 " + role, (r["start"], r["tabel"], r["request"]) == exp,
                          "кнопки %r вместо %r (права: старт=%r табель=%r)"
                          % ((r["start"], r["tabel"], r["request"]), exp,
                             r["canStart"], r["canTabel"]))
                    check("S1 " + role, r["start"] == r["canStart"],
                          "кнопка старта не совпала с hasPermission('start_shift')")
                    check("S1 " + role, r["tabel"] == r["canTabel"],
                          "кнопка табеля не совпала с hasTabAccess('timesheet')")
                    check("S1 " + role, "нажмите кнопку ниже" not in (r["note"] or "").lower(),
                          "осталась подсказка про отсутствующую кнопку: %r" % r["note"])
                    if not r["canStart"]:
                        check("S1 " + role, "прораб" in (r["note"] or ""),
                              "не сказано, кто открывает смену: %r" % r["note"])
                    check("S1 " + role, r["activeShift"] is False,
                          "при отсутствии смены показан блок активной смены")
                    # Фактическая видимость кнопок нижней панели по ALL_TABS.
                    nav = page.evaluate("() => window.__p26.navState()")
                    nav_seen[role] = nav
                    check("S1 " + role, nav["navVisible"] is True,
                          "нижняя панель не видна — сверять нечего: %r" % nav)
                    for tab, info in nav["tabs"].items():
                        if not info["exists"]:
                            # У «Чата» кнопки в панели нет по проекту: это не
                            # расхождение прав, а отсутствующий элемент.
                            check("S1 " + role, tab == "chat",
                                  "у вкладки %s нет кнопки %s" % (tab, info["id"]))
                            continue
                        check("S1 " + role, info["visible"] == info["allowed"],
                              "кнопка %s видна=%r, право=%r"
                              % (info["id"], info["visible"], info["allowed"]))
                    shot("S1-%s.png" % role)
                results["S1"] = s1
                results["S1.nav"] = nav_seen

                # ===== S2: табель без права старта (настройка вкладок роли) =====
                s2 = act("""() => window.__p26.role('lopater',
                    {tabs:['line','report','chat','timesheet']})""")
                results["S2"] = s2
                check("S2", s2["start"] is False, "у лопатера появилась кнопка старта")
                check("S2", s2["tabel"] is True, "нет пути в разрешённый табель")
                check("S2", s2["request"] is True, "нет штатной кнопки заявки при праве табеля")
                check("S2", s2["navTabel"] is True, "вкладка «Табель» не видна при праве")
                # Снимок обязан показывать сам текст и ОБЕ кнопки, а не только
                # вычисленный display: проверяем видимый текст блока, подписи
                # кнопок, их размеры и то, что они целиком внутри экрана 393×852.
                text2 = s2.get("blockText") or ""
                check("S2", "Смену открывает прораб или мастер" in text2,
                      "на экране нет объяснения, кто открывает смену: %r" % text2)
                check("S2", "Открыть табель" in text2,
                      "на экране нет подписи «Открыть табель»: %r" % text2)
                check("S2", "Создать заявку" in text2,
                      "на экране нет подписи «Создать заявку»: %r" % text2)
                check("S2", "Начать смену" not in text2,
                      "на экране осталась кнопка старта без права: %r" % text2)
                rects2 = s2.get("rects") or {}
                for key, label in (("tabel", "Открыть табель"), ("request", "Создать заявку")):
                    r = rects2.get(key)
                    check("S2", bool(r) and r["vis"], "кнопка «%s» не видна" % label)
                    if r:
                        check("S2", r["w"] >= 44 and r["h"] >= 44,
                              "кнопка «%s» меньше 44×44: %r" % (label, r))
                        check("S2", r["x"] >= 0 and r["y"] >= 0
                              and r["x"] + r["w"] <= 393 and r["y"] + r["h"] <= 852,
                              "кнопка «%s» выходит за экран 393×852: %r" % (label, r))
                        check("S2", label in (r["label"] or ""),
                              "подпись кнопки не та: %r" % (r["label"],))
                start2 = rects2.get("start")
                check("S2", not start2 or not start2["vis"],
                      "кнопка старта видна без права: %r" % (start2,))
                path2, sha2 = shot("S2-lopater-tabel.png")
                results["S2.shot"] = {"path": str(path2), "sha256": sha2,
                                      "bytes": path2.stat().st_size}
                check("S2", path2.stat().st_size > 10000,
                      "снимок подозрительно мал (пустой экран?): %d байт"
                      % path2.stat().st_size)

                # ===== S2: реальное открытие РАБОЧЕГО табеля =====
                # sheetAccess выдан штатно в конфигурации объекта; view — из
                # прав (permissionsLoaded && hasTabAccess('timesheet'), как
                # core/21-nas-runtime.js:1181), а не из флага теста.
                page.evaluate("async () => { await window.__p26.stubHost({sheetAccess:'role'}); }")
                clicked = page.evaluate("""() => {
                    const b = document.getElementById('lineOpenTabelBtn');
                    if (!b) return false;
                    b.click();
                    return true;
                }""")
                check("S2", clicked is True, "нет штатной кнопки «Открыть табель»")
                if clicked:
                    page.wait_for_function("() => !!document.querySelector('.tn-app')", timeout=15000)
                    # Ждём именно рабочий лист: отказ «Нет доступа к основному
                    # листу» не считается открытым табелем.
                    page.wait_for_function("""() => {
                        const app = document.querySelector('.tn-app');
                        const main = app && app.querySelector('main');
                        return !!main && !!app.querySelector('[data-shift-content]')
                          && !/Нет доступа/.test(main.innerText || '');
                    }""", timeout=20000)
                    page.wait_for_timeout(600)
                    t2 = page.evaluate("() => window.__p26.tabel()")
                    results["S2.open"] = t2
                    check("S2", t2["open"] is True, "табель не открылся по кнопке")
                    check("S2", t2["refusal"] is False,
                          "вместо рабочего листа отказ: %r" % t2["mainText"])
                    check("S2", t2["shiftContent"] is True,
                          "нет рабочего вида «Смена»: %r" % t2["mainText"])
                    check("S2", "Смена" in (t2["views"] or []) and "Таблица" in (t2["views"] or []),
                          "нет вкладок рабочего табеля: %r" % (t2["views"],))
                    check("S2", t2["instance"] is True, "табель не зарегистрирован как открытый")
                    check("S2", t2["objectId"] == "site-a",
                          "открыт не тот объект: %r" % t2["objectId"])
                    check("S2", t2["lineActive"] is False,
                          "вкладка «Линия» осталась активной под табелем")
                    check("S2", t2["navTabelActive"] is True, "«Табель» не подсвечен в панели")
                    check("S2", t2["requestDialog"] is False,
                          "вместо табеля открылась форма заявки")
                    shot("S2-tabel-open.png")

                # ===== S10: возврат из табеля =====
                page.evaluate("() => document.getElementById('nav-line').click()")
                page.wait_for_timeout(700)
                t10 = page.evaluate("() => window.__p26.tabel()")
                back = page.evaluate("() => window.__p26.read()")
                results["S10"] = {"tabel": t10, "back": back}
                check("S10", t10["open"] is False, "табель не закрылся по нижней панели")
                check("S10", back["lineActive"] is True, "«Линия» не вернулась после табеля")
                check("S10", back["block"] is True, "блок без смены не вернулся")
                check("S10", back["tabel"] is True, "пропал путь в табель после возврата")
                shot("S10-back.png")

                # ===== S3: без старта и без табеля =====
                s3 = act("() => window.__p26.role('viewer')")
                results["S3"] = s3
                check("S3", s3["block"] is True, "блок не виден — снова пустой экран")
                check("S3", not (s3["start"] or s3["tabel"] or s3["request"]),
                      "есть мёртвые кнопки: %r" % s3)
                check("S3", s3["navTabel"] is False, "вкладка табеля видна без права")
                check("S3", "прораб" in (s3["note"] or "") and "мастер" in (s3["note"] or ""),
                      "не объяснено, кто открывает смену: %r" % s3["note"])
                check("S3", s3["title"] == "Смена еще не начата",
                      "заголовок не про отсутствие смены: %r" % s3["title"])
                shot("S3-viewer.png")

                # ===== S4: право старта работает как прежде =====
                s4 = act("() => window.__p26.role('foreman')")
                results["S4"] = s4
                check("S4", s4["start"] is True, "у прораба нет кнопки старта")
                modal = page.evaluate("""() => {
                    document.getElementById('startShiftBtn').click();
                    const m = document.getElementById('startShiftModal');
                    const open = !!m && m.classList.contains('open');
                    if (m) m.classList.remove('open');
                    return open;
                }""")
                check("S4", modal is True, "окно старта смены не открылось по кнопке")

                # ===== S5: смена роли без renderAll (путь fromCache) =====
                page.evaluate("() => window.__p26.role('foreman')")
                page.wait_for_timeout(450)
                s5a = act("() => window.__p26.roleOnly('viewer')")
                s5b = act("() => window.__p26.roleOnly('foreman')")
                results["S5"] = {"toViewer": s5a, "toForeman": s5b}
                check("S5", s5a["start"] is False and s5a["tabel"] is False,
                      "после смены роли остались действия прежней роли: %r" % s5a)
                check("S5", s5a["request"] is False,
                      "после смены роли осталась кнопка заявки: %r" % s5a)
                check("S5", s5a["navTabel"] is False,
                      "после смены роли вкладка табеля осталась: %r" % s5a)
                check("S5", "нажмите кнопку ниже" not in (s5a["note"] or "").lower(),
                      "после смены роли осталась старая подсказка: %r" % s5a["note"])
                check("S5", "Открыть табель" not in (s5a["blockText"] or ""),
                      "в тексте осталась кнопка табеля прежней роли: %r" % s5a["blockText"])
                check("S5", s5a["title"] == "Смена еще не начата",
                      "после смены роли заголовок не обновился: %r" % s5a["title"])
                check("S5", s5b["start"] is True and s5b["tabel"] is True,
                      "возврат прав не вернул кнопки: %r" % s5b)
                check("S5", "Открыть табель" in (s5b["blockText"] or "")
                      and "Создать заявку" in (s5b["blockText"] or ""),
                      "у прораба нет обеих кнопок табеля: %r" % s5b["blockText"])

                # ===== S6: права ещё не загружены =====
                s6 = act("() => window.__p26.loading()")
                results["S6"] = s6
                check("S6", s6["block"] is True, "пока права грузятся, экран пуст")
                check("S6", not (s6["start"] or s6["tabel"] or s6["request"]),
                      "пока права грузятся, показаны кнопки: %r" % s6)
                check("S6", "Проверяю права" in (s6["title"] or ""),
                      "нет нейтрального ожидания: %r" % s6["title"])
                check("S6", "нет доступа" not in (s6["note"] or "").lower(),
                      "ложное «нет доступа» до загрузки прав: %r" % s6["note"])
                shot("S6-loading.png")

                # ===== S7: активная смена =====
                s7 = act("() => window.__p26.shiftOn('viewer')")
                results["S7"] = s7
                check("S7", s7["block"] is False, "блок без смены виден при активной смене")
                check("S7", s7["activeShift"] is True, "нет блока активной смены")
                check("S7", not (s7["block"] and s7["banner"]),
                      "два объяснения одновременно: блок и баннер")
                cards = page.evaluate("() => document.querySelectorAll('.truck-card').length")
                results["S7.cards"] = cards
                check("S7", cards == TRUCKS, "карточек %d вместо %d" % (cards, TRUCKS))

                # ===== S13: renderAll → scheduleRenderLine → renderLine =====
                # Активная смена → пустая: состояние снимает тест, рисует
                # штатный renderAll (renderLine вызывается расписанием core/04).
                s13a = act("() => window.__p26.clearShift()", wait=700)
                results["S13.activeToEmpty"] = s13a
                check("S13", s13a["block"] is True,
                      "после снятия смены блок не вернулся: %r" % s13a)
                check("S13", s13a["activeShift"] is False,
                      "блок активной смены остался после снятия: %r" % s13a)
                # Роль применена без applyRoleUI: экран обязан привести в
                # порядок именно renderLine (а не помощник из applyRoleUI).
                page.evaluate("() => window.__p26.roleNoApply('viewer')")
                page.evaluate("() => renderAll()")
                page.wait_for_timeout(700)
                s13b = page.evaluate("() => window.__p26.read()")
                results["S13.renderLineOnly"] = s13b
                check("S13 renderLine", s13b["start"] is False and s13b["tabel"] is False,
                      "renderLine не убрал действия без прав: %r" % s13b)
                check("S13 renderLine", s13b["title"] == "Смена еще не начата"
                      and "прораб" in (s13b["note"] or ""),
                      "renderLine не обновил текст без смены: %r" % s13b)
                page.evaluate("() => window.__p26.roleNoApply('foreman')")
                page.evaluate("() => renderAll()")
                page.wait_for_timeout(700)
                s13c = page.evaluate("() => window.__p26.read()")
                results["S13.renderLineOnlyForeman"] = s13c
                check("S13 renderLine", s13c["start"] is True and s13c["tabel"] is True,
                      "renderLine не вернул действия прораба: %r" % s13c)
                # Смена роли при активной смене через applyRoleUI: состояние
                # смены не сбрасывается, экран не ломается.
                page.evaluate("() => window.__p26.shiftOn('foreman')")
                page.wait_for_timeout(700)
                s13d = act("() => window.__p26.roleOnly('viewer', {keepShift: true})")
                results["S13.roleChangeWithShift"] = s13d
                check("S13 при смене", s13d["shift"] is True and s13d["activeShift"] is True,
                      "смена роли сбросила активную смену: %r" % s13d)
                check("S13 при смене", s13d["block"] is False,
                      "при активной смене показан блок без смены: %r" % s13d)
                page.evaluate("() => window.__p26.clearShift()")
                page.wait_for_timeout(700)

                # ===== S8: вкладка «Линия» недоступна роли =====
                s8 = act("""() => window.__p26.role('viewer',
                    {tabs:['report','chat'], actions:['view_card_stats']})""")
                results["S8"] = s8
                check("S8", s8["lineAccess"] is False, "линия осталась доступной роли")
                check("S8", s8["navLine"] is False, "вкладка «Линия» видна без права")
                check("S8", s8["block"] is False, "экран смены показан роли без линии")
                # Отзыв «Линии» через applyRoleUI без сброса состояния: роль
                # остаётся, смена (её нет) не трогается, блок и вкладка скрыты.
                s13e = act("() => window.__p26.roleOnly('viewer', {tabs:['report','chat']})")
                results["S13.lineRevoked"] = s13e
                check("S13 отзыв линии", s13e["block"] is False and s13e["navLine"] is False,
                      "applyRoleUI не скрыл линию после отзыва: %r" % s13e)
                check("S13 отзыв линии", s13e["shift"] is False,
                      "отзыв линии сбросил состояние смены: %r" % s13e)

                # ===== S14: лобби в обе стороны штатным путём =====
                # Настоящий путь из меню аккаунта: «Выйти в лобби»
                # (core/05-authentication.js:710–716) вызывает только
                # lobby.show(); lobby.render() — renderAll тест НЕ вызывает.
                page.evaluate("() => window.__p26.role('foreman')")
                page.wait_for_timeout(450)
                page.evaluate("() => window.__p26.lobbyStart()")
                page.click("#userBadgeLabel")
                page.wait_for_timeout(250)
                page.click("[data-account-action='open-lobby']")
                page.wait_for_timeout(400)
                s14a = page.evaluate("""() => ({
                    read: window.__p26.read(),
                    lobbyHidden: document.getElementById('lobbyScreen').hidden,
                    locked: document.getElementById('nav-line').classList.contains('is-lobby-locked'),
                    blockDisplay: document.getElementById('startShiftContainer').style.display,
                    blockRects: document.getElementById('startShiftContainer').getClientRects().length,
                    visibleButtons: ['startShiftBtn', 'lineOpenTabelBtn', 'tabelCreateRequestBtn']
                      .filter(id => { const b = document.getElementById(id);
                        return !!b && b.getClientRects().length > 0; })
                })""")
                results["S14.shown"] = s14a
                check("S14", s14a["read"]["lobby"] is True and s14a["lobbyHidden"] is False,
                      "лобби не открылось штатным «Выйти в лобби»")
                check("S14", s14a["locked"] is True,
                      "нижняя панель не погасила «Линию» в лобби")
                check("S14", s14a["read"]["block"] is False and s14a["blockRects"] == 0
                      and not s14a["visibleButtons"],
                      "пустой блок виден под лобби сразу после show(): %r" % s14a)
                # Реальный цикл Tab: скрытые кнопки блока не получают фокус.
                focused = tab_cycle(page)
                results["S14.tab"] = focused
                hidden_ids = ("startShiftBtn", "lineOpenTabelBtn", "tabelCreateRequestBtn")
                hit_hidden = [f for f in focused
                              if f and (f["id"] in hidden_ids or f["inBlock"])]
                check("S14", not hit_hidden,
                      "Tab дошёл до скрытых кнопок блока под лобби: %r" % hit_hidden[:3])
                check("S14", any(f and (f["id"] or f["text"]) for f in focused),
                      "цикл Tab не дал ни одного фокуса — проверка пустая")
                # Выход из лобби: физическое нажатие по координатам «Линии»
                # (aria-disabled не даёт обычному Playwright click считать её
                # активной, хотя физическое нажатие штатно уводит из лобби).
                box = page.evaluate("""() => { const n = document.getElementById('nav-line');
                    const r = n.getBoundingClientRect();
                    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }""")
                page.mouse.click(box["x"], box["y"])
                page.wait_for_timeout(700)
                s14c = page.evaluate("""() => ({
                    read: window.__p26.read(),
                    lobbyHidden: document.getElementById('lobbyScreen').hidden,
                    locked: document.getElementById('nav-line').classList.contains('is-lobby-locked'),
                    activeTabs: document.querySelectorAll('.tab-content.active').length,
                    activeNav: document.querySelectorAll('.nav-btn.active').length
                })""")
                results["S14.left"] = s14c
                check("S14", s14c["read"]["lobby"] is False and s14c["lobbyHidden"] is True,
                      "нажатие «Линии» не увело из лобби")
                check("S14", s14c["read"]["block"] is True
                      and s14c["read"]["tabel"] is True
                      and s14c["read"]["start"] is True,
                      "после выхода из лобби блок или кнопки потеряны: %r" % s14c)
                check("S14", s14c["locked"] is False,
                      "«Линия» осталась заблокированной")
                check("S14", s14c["activeTabs"] == 1 and s14c["activeNav"] == 1,
                      "двойное действие после выхода: %r" % s14c)
                shot("S14-line-from-lobby.png")
                # Повторный вход/выход: кнопки не теряются, действие одно.
                page.click("#userBadgeLabel")
                page.wait_for_timeout(250)
                page.click("[data-account-action='open-lobby']")
                page.wait_for_timeout(400)
                s14d = page.evaluate("""() => ({ read: window.__p26.read(),
                    lobbyHidden: document.getElementById('lobbyScreen').hidden })""")
                results["S14.reenter"] = s14d
                check("S14", s14d["read"]["lobby"] is True and s14d["read"]["block"] is False,
                      "повторный вход в лобби оставил блок видимым: %r" % s14d)
                page.mouse.click(box["x"], box["y"])
                page.wait_for_timeout(700)
                s14e = page.evaluate("""() => ({ read: window.__p26.read(),
                    activeTabs: document.querySelectorAll('.tab-content.active').length,
                    activeNav: document.querySelectorAll('.nav-btn.active').length })""")
                results["S14.releft"] = s14e
                check("S14", s14e["read"]["lobby"] is False
                      and s14e["read"]["block"] is True
                      and s14e["read"]["start"] is True
                      and s14e["read"]["tabel"] is True,
                      "повторный выход из лобби потерял блок/кнопки: %r" % s14e)
                check("S14", s14e["activeTabs"] == 1 and s14e["activeNav"] == 1,
                      "повторный выход дал двойное действие: %r" % s14e)
                # Активная смена под лобби: блок без смены не показывается.
                page.evaluate("() => window.__p26.shiftOn('foreman')")
                page.wait_for_timeout(500)
                page.evaluate("() => { window.__wtLobby.show(); window.__wtLobby.render(); }")
                page.wait_for_timeout(300)
                s14f = page.evaluate("""() => ({ read: window.__p26.read(),
                    lobbyHidden: document.getElementById('lobbyScreen').hidden })""")
                results["S14.shift"] = s14f
                check("S14", s14f["read"]["block"] is False,
                      "при активной смене под лобби виден блок без смены: %r" % s14f)
                page.evaluate("() => { window.__wtLobby.browseAway(); }")
                page.wait_for_timeout(500)
                s14g = page.evaluate("() => window.__p26.read()")
                results["S14.shiftOut"] = s14g
                check("S14", s14g["block"] is False and s14g["activeShift"] is True,
                      "выход из лобби при активной смене сломал экран смены: %r" % s14g)
                # Роль без доступа к «Линии»: ни лобби, ни выход не показывают блок.
                page.evaluate("() => window.__p26.clearShift()")
                page.wait_for_timeout(500)
                page.evaluate("""() => window.__p26.role('viewer', {tabs:['report','chat']})""")
                page.wait_for_timeout(450)
                page.evaluate("() => { window.__wtLobby.show(); window.__wtLobby.render(); }")
                page.wait_for_timeout(300)
                s14h = page.evaluate("""() => ({ read: window.__p26.read(),
                    lobbyHidden: document.getElementById('lobbyScreen').hidden })""")
                results["S14.noLine"] = s14h
                check("S14", s14h["read"]["block"] is False
                      and s14h["read"]["lineAccess"] is False,
                      "роли без права «Линии» показан блок: %r" % s14h)
                page.evaluate("() => { window.__wtLobby.browseAway(); }")
                page.wait_for_timeout(500)
                s14i = page.evaluate("() => window.__p26.read()")
                results["S14.noLineOut"] = s14i
                check("S14", s14i["block"] is False,
                      "после выхода из лобби роли без «Линии» показан блок: %r" % s14i)
                page.evaluate("() => { if (window.__wtLobby) { window.__wtLobby.destroy(); } }")
                page.wait_for_timeout(200)

                # ===== S9: отказ без права табеля (entry.mjs:20) =====
                # showError не подменяется: ожидаем ровно одну ошибку консоли —
                # её же сообщение — и видимый отказ, а не молчание.
                page.evaluate("() => window.__p26.role('viewer')")
                page.wait_for_timeout(450)
                page.evaluate("async () => { await window.__p26.stubHost({}); }")
                # Ожидаемый отказ отделяется по границам шага (индекс), журнал
                # не стирается: одноимённые ошибки до и после S9 остаются в
                # сыром журнале и валят S12.
                s9_console_start = len(console_errors)
                s9_errors_start = len(errors)
                s9_failed_start = len(failed_requests)
                opened9 = page.evaluate("() => openTabelV2(false)")
                toast9 = page.evaluate("() => window.__p26.toast()")
                t9 = page.evaluate("() => window.__p26.tabel()")
                s9_console = console_errors[s9_console_start:]
                s9_errors = errors[s9_errors_start:]
                s9_failed = failed_requests[s9_failed_start:]
                results["S9"] = {"opened": opened9, "toast": toast9,
                                 "tabel": t9, "console": list(s9_console),
                                 "pageerrors": list(s9_errors),
                                 "failed": list(s9_failed),
                                 "console_range": [s9_console_start, len(console_errors)],
                                 "pageerror_range": [s9_errors_start, len(errors)]}
                check("S9", opened9 is False, "табель открылся без права")
                check("S9", t9["open"] is False, "на экране остался табель без права")
                check("S9", t9["requestDialog"] is False,
                      "форма заявки подменила отказ")
                check("S9", bool(toast9) and toast9["visible"] is True,
                      "отказ не виден человеку: %r" % toast9)
                check("S9", "Нет доступа к табелю" in ((toast9 or {}).get("text") or ""),
                      "видимый отказ не про табель: %r" % toast9)
                check("S9", len(s9_console) == 1,
                      "ожидалась одна ошибка консоли в S9, получено %r" % (s9_console,))
                check("S9", len(s9_console) == 1
                      and s9_console[0] == "Нет доступа к табелю",
                      "ошибка консоли S9 не та: %r" % (s9_console,))
                check("S9", not s9_errors,
                      "pageerror в шаге S9: %r" % s9_errors[:3])
                check("S9", not s9_failed,
                      "сорванные запросы в шаге S9: %r" % s9_failed[:3])
                # Ожидаемая ошибка остаётся в сыром журнале; S12 отдельно
                # проверяет, что она ровно одна и находится именно в S9.
                expected_console_index = s9_console_start
                expected_console_text = s9_console[0] if len(s9_console) == 1 else None

                # ===== S11: ширины 393 и 320 =====
                page.evaluate("() => window.__p26.role('foreman')")
                page.wait_for_timeout(450)
                widths = {}
                for w, h in ((393, 852), (320, 740)):
                    page.set_viewport_size({"width": w, "height": h})
                    page.wait_for_timeout(250)
                    widths[w] = page.evaluate("""() => ({
                        overflow: document.documentElement.scrollWidth > window.innerWidth,
                        block: window.__p26.read().block,
                        start: window.__p26.read().start,
                        noteVisible: (() => { const n = document.getElementById('startShiftNote');
                            return !!n && n.getClientRects().length > 0; })()
                    })""")
                    shot("S11-%d.png" % w, full_page=True)
                results["S11"] = widths
                for w, r in widths.items():
                    check("S11 %d" % w, r["overflow"] is False, "горизонтальная прокрутка на %d px" % w)
                    check("S11 %d" % w, r["block"] is True, "блок не виден на %d px" % w)
                    check("S11 %d" % w, r["noteVisible"] is True, "подсказка не видна на %d px" % w)

                # ===== S12: чистота прогона по сырому журналу =====
                external_run = external[run_start:]
                results["external"] = list(external)
                results["external_refusal"] = list(ref_external)
                results["external_boot"] = list(external_boot)
                results["external_run"] = list(external_run)
                results["ref_pageerrors"] = list(ref_errors)
                results["ref_console_errors"] = list(ref_console)
                results["ref_failed_requests"] = list(ref_failed)
                results["pageerrors"] = list(errors)
                results["console_errors"] = list(console_errors)
                results["failed_requests"] = list(failed_requests)
                results["expected_s9_console"] = {
                    "index": expected_console_index, "text": expected_console_text,
                    "range": results["S9"]["console_range"]}
                check("S12", not external,
                      "внешние запросы: отказ %r, старт %r, прогон %r"
                      % (ref_external[:3], external_boot[:3], external_run[:3]))
                check("S12", not errors, "pageerror: %r" % errors[:3])
                check("S12", len(console_errors) == 1
                      and console_errors[0] == "Нет доступа к табелю"
                      and expected_console_index == 0
                      and expected_console_text == "Нет доступа к табелю",
                      "ошибки консоли сверх одной ожидаемой в S9: %r" % console_errors[:5])
                check("S12", not failed_requests,
                      "сорванные запросы: %r" % failed_requests[:3])
                check("S12", not ref_errors and not ref_console and not ref_failed
                      and not ref_external,
                      "отказ листа: журнал не пуст: %r %r %r %r"
                      % (ref_errors[:2], ref_console[:2], ref_failed[:2], ref_external[:2]))
            finally:
                browser.close()
    finally:
        server.shutdown()

    results["shots"] = shots_sha
    print(json.dumps({k: v for k, v in results.items() if k not in ("S1", "shots")},
                     ensure_ascii=False, indent=2)[:6000])
    print("СНИМКИ:", SHOTS)
    for path, digest in shots_sha.items():
        print("  %s  %s" % (digest, path))
    if failures:
        print("\nПРОВАЛЫ (%d):" % len(failures))
        for f in failures:
            print(" -", f)
        return 1
    print("\nPASS: экран без смены объясняет и не обещает; табель открывается рабочим листом "
          "по праву; матрица ролей и навигация совпали; смена роли без renderAll, лобби и "
          "отказ табеля проходят штатные обработчики")
    if args.json:
        Path(args.json).write_text(json.dumps(results, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
