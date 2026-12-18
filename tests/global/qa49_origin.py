#!/usr/bin/env python3
"""№49: единственный loopback-origin с изоляцией страницы И service worker.

Назначение
----------
Один процесс на 127.0.0.1:<свободный порт> отдаёт ровно два проверенных
комплекта: 106 (qa-sw106/site) и 107 (qa48-build107-7aa2672e/delivery).
Через него идут ВСЕ запросы сценария: страница, её модули, установка
service worker и одна синтетическая команда линии (POST
/api/v1/line/operations). Настоящий NAS не используется: ответ считает
зеркало server/src/line-rules.mjs, а форму квитанции проверяет настоящий
клиент working-test/synology/session-client.mjs.

Почему http, а не https
-----------------------
Origin нужен только браузеру: http://127.0.0.1 — «потенциально доверенный»
origin, поэтому service worker и Cache Storage работают, а самодельного
сертификата нет вовсе (у Playwright ignore_https_errors не покрывает
service worker target — с самоподписанным https установка воркера могла бы
сорваться не по делу). Настоящий createNasClient требует https-адрес базы;
этот адрес остаётся прежним (nasApiBase()), а транспорт сценария заменяет
только сетевой слой: fetchImpl переписывает URL на этот loopback-origin.
Так проверяются настоящие заголовки, тело, проверка квитанции и повторы,
но ни один байт не уходит за пределы машины.

Что здесь можно (и нельзя) делать с проверенными комплектами
------------------------------------------------------------
Каталоги только читаются (open 'rb'). При старте SHA каждого файла из
манифеста сверяется с диском; расхождение — отказ стартовать, а не
«поправим на месте». Ни записи, ни перезаписи, ни удаления.

Как отличаются запросы страницы и service worker
------------------------------------------------
Chromium ставит Sec-Fetch-Dest и Service-Worker. У загрузки самого воркера
есть Service-Worker: script. У fetch() из воркера нет Referer, у fetch() со
страницы он есть. Это эвристика для учёта, а не граница безопасности:
граница — origin, запрет чужих Host и блокировка DNS на стороне браузера
(см. qa49_scenario.py). Если учёт не подтвердится, сценарий обязан
остановиться блокером, а не «наверное, сработало».

Обрыв (fault) бывает трёх видов и срабатывает ТОЛЬКО на запрос воркера
за одним выбранным файлом комплекта 107:
  http503       — 503 (сеть жива, файл недоступен);
  hash-mismatch — байты комплекта 106 под путём 107 (SHA не сойдётся);
  drop          — соединение закрыто без ответа (имитация полного обрыва).
Страница при этом продолжает получать файлы, поэтому «сломанное обновление»
не превращается в «сети нет».
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
import re
import socket
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# Предел сценария (qa-launch.md): не больше 30 машин × 20 рейсов. Здесь один
# самосвал и один рейс — меньше предела, sondern ровно столько, сколько нужно
# для одной синтетической команды.
MAX_TRUCKS = 1
MAX_TRIPS_PER_TRUCK = 1

PAGE_SUB_DESTS = frozenset({
    'script', 'style', 'image', 'font', 'manifest', 'worker', 'sharedworker',
    'audio', 'video', 'track', 'embed', 'object', 'frame', 'iframe',
})

CONTENT_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.ttf': 'font/ttf',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
}

# Нужны браузеру, но в манифест не входят: сам воркер и лёгкий номер версии.
SERVED_EXTRA = ('sw-working-test.js', 'version.json')

FAULT_HTTP503 = 'http503'
FAULT_HASH_MISMATCH = 'hash-mismatch'
FAULT_DROP = 'drop'
FAULT_KINDS = (FAULT_HTTP503, FAULT_HASH_MISMATCH, FAULT_DROP)

API_UNAVAILABLE = 'unavailable'
API_CONFIRMED = 'confirmed'
API_REJECTED = 'rejected'
API_BAD_RECEIPT = 'bad-receipt'
API_HTTP503 = 'http503'
API_MODES = (API_UNAVAILABLE, API_CONFIRMED, API_REJECTED, API_BAD_RECEIPT, API_HTTP503)

# Единственный путь, который ломается в сценарии. Сверяется selfcheck:
# он обязан быть в обоих манифестах и иметь РАЗНЫЙ SHA (иначе «обновление»
# ничего не меняет и обрыв бессмысленен).
FAULT_PATH = 'working-test/tabel-v2/material-transfer.mjs'

# Браузер иногда просит favicon сам. Его 404 — не утечка и не ошибка сборки;
# сценарий учитывает такие пути отдельно, а не прячет.
BROWSER_PROBES = frozenset({'favicon.ico', 'robots.txt'})


class ArtifactProblem(RuntimeError):
    """Проверенный комплект не совпал с манифестом — стартовать нельзя."""


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b''):
            digest.update(chunk)
    return digest.hexdigest()


def request_fingerprint(headers) -> dict:
    """Заголовки, по которым отличают запрос воркера от запроса страницы.

    Пишутся в журнал для каждого файла, чтобы отнесение можно было проверить
    по фактам, а не поверить эвристике. Значения не секретные: путь, режим,
    наличие Referer.
    """
    return {
        'dest': (headers.get('Sec-Fetch-Dest') or ''),
        'mode': (headers.get('Sec-Fetch-Mode') or ''),
        'site': (headers.get('Sec-Fetch-Site') or ''),
        'sw_header': (headers.get('Service-Worker') or ''),
        'cache_control': (headers.get('Cache-Control') or ''),
        'pragma': (headers.get('Pragma') or ''),
        'referer_present': bool(headers.get('Referer')),
    }


def classify(headers, method: str = 'GET') -> str:
    """Кто и зачем пришёл: навигация, подресурс, загрузка воркера, fetch.

    Значения: sw_script | page_nav | page_sub | sw_fetch | page_fetch | api |
    unknown. Только provenance == 'sw_fetch' имеет право получить fault,
    поэтому отнесение обязано быть доказанным, а не удобным.

    Признаки по убыванию надёжности:
    1. Service-Worker: script — браузер грузит сам файл воркера, это ни с чем
       не спутать;
    2. установка воркера делает fetch(url,{cache:'reload'}), и браузер шлёт
       Cache-Control/Pragma: no-cache; страница так файлы не просит;
    3. у fetch() со страницы есть Referer, у fetch() из воркера его нет.
    Сценарий дополнительно сверяет пункт 2 на установке 106: если запросы
    воркера не опознаны, он останавливается блокером ДО включения обрыва.
    """
    sw_header = (headers.get('Service-Worker') or '').strip()
    dest = (headers.get('Sec-Fetch-Dest') or '').strip()
    referer = headers.get('Referer') or ''
    cache_control = (headers.get('Cache-Control') or '').lower()
    pragma = (headers.get('Pragma') or '').lower()
    if sw_header == 'script':
        return 'sw_script'
    if dest == 'document':
        return 'page_nav'
    if dest in PAGE_SUB_DESTS:
        return 'page_sub'
    bypass = 'no-cache' in cache_control or 'no-cache' in pragma
    if dest == 'empty' and bypass:
        return 'sw_fetch'
    if dest == 'empty':
        return 'page_fetch' if referer else 'sw_fetch'
    return 'unknown'


class ArtifactSet:
    """Один проверенный комплект: каталог + манифест + SHA каждого файла."""

    def __init__(self, label: str, root: str, manifest: str):
        self.label = label
        self.root = os.path.realpath(root)
        self.manifest_path = os.path.realpath(manifest)
        with open(self.manifest_path, encoding='utf-8') as handle:
            data = json.load(handle)
        self.build = str(data.get('version') or '')
        self.channel = str(data.get('channel') or '')
        self.baseline_commit = str(data.get('baseline_commit') or '')
        self.sha = {}
        self.size = {}
        for record in data.get('assets') or []:
            url = str(record.get('url') or '')
            rel = url[2:] if url.startswith('./') else url.lstrip('/')
            if not rel or rel.startswith('..') or '..' in rel.split('/'):
                raise ArtifactProblem(f'{label}: непонятный url в манифесте: {url!r}')
            rel = urllib.parse.unquote(rel)
            full = os.path.join(self.root, *rel.split('/'))
            if not os.path.isfile(full):
                raise ArtifactProblem(f'{label}: в манифесте есть, на диске нет: {rel}')
            actual = sha256_file(full)
            if actual != record.get('sha256'):
                raise ArtifactProblem(
                    f'{label}: SHA не совпал у {rel}: {actual[:16]} != {str(record.get("sha256"))[:16]}')
            self.sha[rel] = actual
            self.size[rel] = os.path.getsize(full)
        # SHA дополнительных файлов считаем независимо. Они НЕ входят в
        # манифест и НЕ попадают в кэш service worker (состав кэша не меняем),
        # но сервер обязан знать их SHA для журнала и для проверки отданного
        # байта. Раньше сценарий брал site.sha['sw-working-test.js'] и
        # site.sha['version.json'], а этих ключей в манифесте нет — отсюда
        # были 500/503 на дополнительных файлах.
        self.served_sha = dict(self.sha)
        self.extra_sha = {}
        for rel in SERVED_EXTRA:
            full = os.path.join(self.root, *rel.split('/'))
            if not os.path.isfile(full):
                raise ArtifactProblem(f'{label}: нет обязательного файла {rel}')
            digest = sha256_file(full)
            self.served_sha[rel] = digest
            self.extra_sha[rel] = digest
        self.allow = frozenset(self.served_sha)

    def read(self, rel: str) -> bytes:
        if rel not in self.allow:
            raise KeyError(rel)
        full = os.path.join(self.root, *rel.split('/'))
        with open(full, 'rb') as handle:
            return handle.read()

    def version_json(self) -> dict:
        with open(os.path.join(self.root, 'version.json'), encoding='utf-8') as handle:
            return json.load(handle)

    def sw_version(self) -> str:
        text = self.read('sw-working-test.js').decode('utf-8')
        match = re.search(r"const VERSION = '([a-f0-9]{16})';", text)
        if not match:
            raise ArtifactProblem(f'{self.label}: в sw-working-test.js нет VERSION')
        return match.group(1)


# ---------------------------------------------------------------------------
# Зеркало правил сервера для одной команды 'load'.
# Источник истины — server/src/line-rules.mjs (applyLineOperation) и
# server/src/line-store.mjs (форма сохранённой квитанции). qa49_selfcheck.py
# сверяет это зеркало с настоящим модулем, а сценарий дополнительно сверяет
# фактический ответ на фактическую команду.
# ---------------------------------------------------------------------------

TZ_MOSCOW = datetime.timezone(datetime.timedelta(hours=3))
LINE_TYPES = ('arrive', 'load', 'ttn', 'reset', 'no-return', 'direction')
DESTINATION_MODES = ('default', 'local', 'object')
DIRECTION_SCOPES = ('trip', 'following', 'today')
DIRECTION_LABEL_MAX = 80
MATERIAL_NAME_MAX = 40


def moscow_hhmm(ts_ms: int) -> str:
    moment = datetime.datetime.fromtimestamp(ts_ms / 1000.0, tz=TZ_MOSCOW)
    return moment.strftime('%H:%M')


def normalize_destination(value):
    if value is None:
        return {'mode': 'default'}
    if not isinstance(value, dict) or isinstance(value, list):
        return None
    mode = value.get('mode')
    if mode not in DESTINATION_MODES:
        return None
    if mode != 'object':
        return {'mode': mode}
    label = value.get('label')
    if not isinstance(label, str):
        return None
    label = label.strip()
    return {'mode': 'object', 'label': label} if label and len(label) <= DIRECTION_LABEL_MAX else None


def normalize_material(value):
    if value is None:
        return ''
    if not isinstance(value, str):
        return None
    name = ' '.join(value.split())
    return name if len(name) <= MATERIAL_NAME_MAX else None


class InvalidOperation(ValueError):
    """Ответ 400, как у настоящего сервера: {error: код}."""


def validate_line_operation(op, now_ms=None) -> str | None:
    """Копия validateLineOperation из line-rules.mjs (сверяется selfcheck)."""
    now_ms = int(now_ms if now_ms is not None else time.time() * 1000)
    if not isinstance(op, dict) or isinstance(op, list):
        return 'invalid-operation'
    for key in ('id', 'shiftId', 'truckId'):
        value = op.get(key)
        if not isinstance(value, str) or not 1 <= len(value) <= 128 or not re.fullmatch(r'[A-Za-z0-9_-]+', value):
            return 'invalid-' + key
    if op.get('type') not in LINE_TYPES:
        return 'invalid-type'
    created = op.get('createdAt')
    if not isinstance(created, int) or isinstance(created, bool) or created <= 0 or created > now_ms + 300000:
        return 'invalid-createdAt'
    for key in ('expectedRevision', 'expectedTtnRevision', 'arrivalTimestamp', 'lastLoadTimestamp'):
        value = op.get(key)
        if not isinstance(value, int) or isinstance(value, bool) or value < 0:
            return 'invalid-' + key
    if not isinstance(op.get('wantArrived'), bool):
        return 'invalid-intent'
    if not isinstance(op.get('collect'), bool):
        return 'invalid-intent'
    cycle = op.get('cycleMinutes')
    if not isinstance(cycle, (int, float)) or isinstance(cycle, bool) or not 15 <= cycle <= 10080:
        return 'invalid-cycleMinutes'
    log_id = op.get('logId')
    if log_id is not None and (not isinstance(log_id, str) or len(log_id) > 512):
        return 'invalid-logId'
    if op.get('type') == 'direction':
        if op.get('direction') is None or normalize_destination(op.get('direction')) is None:
            return 'invalid-direction'
        if op.get('scope') not in DIRECTION_SCOPES:
            return 'invalid-scope'
        if op.get('material') is not None and normalize_material(op.get('material')) is None:
            return 'invalid-material'
    return None


def apply_load_operation(op, before, truck, actor, cycle_minutes=15) -> dict:
    """Правило 'load' и форма квитанции, которую сохраняет line-store.mjs.

    Возвращает ровно то, что настоящий сервер отдаёт маршрутом
    POST /api/v1/line/operations после записи в БД: saved = {outcome,
    reason, status, log} (line-store.mjs:108). Порядок проверок повторяет
    line-store.mjs:70-81 и line-rules.mjs:74-124 — сначала «машина не на
    линии», затем правило 'load'. Совпадение с настоящим кодом сверяет
    qa49_selfcheck.py на наборе случаев, а не «на глаз».
    """
    revision = int(before.get('cycleRevision') or 0)
    expected_revision = int(op.get('expectedRevision') or 0)
    arrival = int(before.get('arriveTimestamp') or 0)
    last_load = int(before.get('lastLoadTimestamp') or 0)
    gap = max(15.0, float(cycle_minutes or 15), float(op.get('cycleMinutes') or 15)) * 60000
    created = int(op.get('createdAt') or 0)

    def reject(reason):
        return {'outcome': 'rejected', 'reason': reason, 'status': before, 'log': None}

    # line-store.mjs:72-73 и line-rules.mjs:74 — одна и та же проверка.
    if truck.get('deleted') is True:
        return reject('truck-not-on-line')
    if not before.get('onLine') or before.get('shiftId') != op.get('shiftId'):
        return reject('truck-not-on-line')
    if before.get('noReturn') is True:
        return reject('truck-absent')
    if not before.get('arriveStatus') or revision != expected_revision:
        return reject('duplicate-or-arrival-changed')
    if arrival != int(op.get('arrivalTimestamp') or 0):
        return reject('duplicate-or-arrival-changed')
    if last_load and created - last_load < gap:
        return reject('cycle-time')
    if created < arrival:
        return reject('invalid-time-order')
    stamp = max(created, arrival + 1, last_load + 1)
    log_id = 'load_%s_%s_cycle_%d_%d' % (
        op.get('truckId'), op.get('shiftId'), expected_revision, int(op.get('arrivalTimestamp') or 0))
    if op.get('logId') and op.get('logId') != log_id:
        return reject('invalid-log-id')

    pending = before.get('pendingDirection')
    pending = pending if isinstance(pending, dict) else None
    plan = before.get('direction')
    plan = plan if isinstance(plan, dict) else None
    source = pending or plan
    destination = (normalize_destination(source) or {'mode': 'default'}) if source else {'mode': 'default'}
    material = (normalize_material(source.get('material')) or '') if source else ''

    log = {
        'id': log_id,
        'shiftId': op.get('shiftId'),
        'truckId': op.get('truckId'),
        'truckName': (str(truck.get('brand') or '') + ' ' + str(truck.get('number') or '')).strip(),
        'volume': 0 if truck.get('isGAI') else int(truck.get('defaultVol') or 0),
        'timeStr': moscow_hhmm(stamp),
        'timestamp': stamp,
        'arrivalTimestamp': arrival or None,
        'createdBy': actor.get('name'),
        'createdByEmail': actor.get('email'),
        'isGAI': bool(truck.get('isGAI')),
        'comment': '',
        'clientOperationId': op.get('id'),
        'destination': destination,
    }
    if material:
        log['material'] = material
    changes = {
        'lastLoadTimestamp': stamp,
        'lastLoadBy': actor.get('name'),
        'lastLoadLogId': log_id,
        'cycleRevision': revision + 1,
        'arriveStatus': None,
        'arriveTimestamp': None,
        'arriveBy': None,
        'loadedAfterArrive': True,
    }
    if before.get('pendingDirection'):
        changes['pendingDirection'] = None
    if before.get('ttnStatus') == 'pending':
        changes['ttnStatus'] = True
        changes['ttnLogId'] = log_id
    status = dict(before)
    status.update(changes)
    return {'outcome': 'confirmed', 'reason': None, 'status': status, 'log': log}


def nas_reply(mode: str, op, case) -> tuple[int, dict]:
    """Ответ имитатора NAS на POST /api/v1/line/operations.

    mode=confirmed/rejected считает формула правил; bad-receipt намеренно
    отдаёт «успех» неверной формы; http503 — отказ транспорта.
    """
    if mode == API_HTTP503:
        return 503, {'error': 'server-error'}
    if mode == API_UNAVAILABLE:
        # Честный отказ транспорта по умолчанию: до явной настройки случая
        # имитатор не выдаёт ложное подтверждение.
        return 503, {'error': 'qa49: nas unavailable'}
    if mode == API_BAD_RECEIPT:
        return 200, {'outcome': 'confirmed', 'status': 'ok'}
    before = case['before']
    truck = case['truck']
    actor = case['actor']
    problem = validate_line_operation(op)
    if problem:
        raise InvalidOperation(problem)
    if op.get('type') != 'load':
        raise InvalidOperation('unsupported-type-in-qa49')
    declared = op.get('beforeStatus') or {}
    for key in ('onLine', 'shiftId', 'cycleRevision', 'ttnRevision', 'arriveStatus', 'arriveTimestamp'):
        if key in declared and declared.get(key) != before.get(key):
            raise InvalidOperation('before-state-mismatch')
    if op.get('shiftId') != case['shiftId'] or op.get('truckId') != case['truckId']:
        raise InvalidOperation('unknown-shift-or-truck')
    if op.get('expectedRevision') != before.get('cycleRevision'):
        raise InvalidOperation('before-state-mismatch')
    receipt = apply_load_operation(op, before, truck, actor, case.get('cycleMinutes', 15))
    if mode == API_REJECTED:
        # Настоящий отказ по 'load' (line-rules.mjs:116-124): причина обязана
        # быть из того же набора, что выдаёт applyLineOperation.
        return 200, {'outcome': 'rejected', 'reason': 'duplicate-or-arrival-changed',
                     'status': before, 'log': None}
    return 200, receipt


# Ожидание активных соединений при остановке Origin: сколько секунд stop()
# даёт обработчикам завершиться после закрытия их сокетов.
STOP_DRAIN_SECONDS = 2.0


BACKGROUND_API_PATHS = ('/api/v1/auxiliary', '/api/v1/games')


def background_api_payload(path: str, workspace: str) -> dict:
    """Пустые вымышленные ответы фоновых чтений (0 машин, 0 записей).

    Формы сверены с настоящим session-client.mjs:
    readAuxiliary -> envelope('samosval-auxiliary') + ids(plugins/patches/audit/notifications);
    readGames -> envelope('samosval-games') + ids(records/adjustments) + head(gameRound,bank>=0) + record(players).
    workspaceId — из nas_case сценария, не константа.
    """
    common = {'version': 1, 'source': 'ubuntu', 'workspaceId': workspace}
    if path == '/api/v1/auxiliary':
        return dict(common, format='samosval-auxiliary',
                    plugins=[], patches=[], audit=[], notifications=[])
    return dict(common, format='samosval-games', records=[], adjustments=[],
                head={'gameRound': 0, 'bank': 0}, players={})



class Origin:
    """Loopback-origin + изоляция запросов страницы и воркера."""

    def __init__(self, sets: dict, log_path: str):
        self.sets = sets
        self.log_path = os.path.abspath(log_path)
        self.lock = threading.Lock()
        self.seq = 0
        self.records = []
        self.api_bodies = {}
        self.generation = sorted(sets)[0]
        self.mode = 'serve'          # serve | blackhole
        self.fault = None            # {'kind':..., 'path':..., 'source':106}
        self.api_mode = API_UNAVAILABLE
        self.nas_case = None
        self.httpd = None
        self.thread = None
        self.port = None
        # Барьер остановки: после stop() уже принятое keep-alive соединение
        # не должно отдавать содержимое. stopping гаснет только в start(),
        # граница stop фиксируется в журнале отдельной записью stop-begin,
        # active_conns/conn_state — учёт соединений и их состояние, conn_cond —
        # ожидание без опроса: idle-соединение можно закрыть, busy обязано
        # дописать ответ.
        self.stopping = False
        self.stop_state = None       # None | draining | failed | done
        self.stop_boundary = None
        self.drained = None
        self.conn_lock = threading.Condition()
        self.conn_cond = self.conn_lock
        self.active_conns = set()
        self.conn_state = {}

    # ---- учёт соединений --------------------------------------------------
    def _conn_add(self, conn):
        with self.conn_lock:
            self.active_conns.add(conn)
            self.conn_state[conn] = 'idle'
            self.conn_cond.notify_all()

    def _conn_drop(self, conn):
        with self.conn_lock:
            self.active_conns.discard(conn)
            self.conn_state.pop(conn, None)
            self.conn_cond.notify_all()

    def _conn_mark(self, conn, state):
        with self.conn_lock:
            if conn not in self.active_conns:
                return
            if self.conn_state.get(conn) == state:
                return
            self.conn_state[conn] = state
            self.conn_cond.notify_all()

    # ---- управление ------------------------------------------------------
    @property
    def origin(self) -> str:
        return 'http://127.0.0.1:%d' % self.port

    def use_generation(self, generation: int):
        if generation not in self.sets:
            raise KeyError(generation)
        with self.lock:
            self.generation = generation
            self._log(mode='control', action='generation', generation=generation)

    def use_fault(self, kind, path=None, source=None):
        if kind is not None and kind not in FAULT_KINDS:
            raise KeyError(kind)
        with self.lock:
            self.fault = None if kind is None else {'kind': kind, 'path': path, 'source': source}
            self._log(mode='control', action='fault', fault=self.fault)

    def begin_break(self, path=FAULT_PATH, kind=FAULT_HTTP503, source=106):
        """Смена комплекта и включение обрыва — одним действием под одним lock."""
        if kind not in FAULT_KINDS:
            raise KeyError(kind)
        with self.lock:
            self.generation = 107
            self.fault = {'kind': kind, 'path': path, 'source': source}
            self._log(mode='control', action='break', generation=107,
                      fault=self.fault)

    def end_break(self):
        with self.lock:
            self.fault = None
            self._log(mode='control', action='recover', generation=self.generation)

    def use_api(self, mode: str):
        if mode not in API_MODES:
            raise KeyError(mode)
        with self.lock:
            self.api_mode = mode
            self._log(mode='control', action='api', api=mode)

    def use_nas_case(self, case):
        with self.lock:
            self.nas_case = case
            self._log(mode='control', action='nas-case', case=case)

    def use_network(self, mode: str):
        if mode not in ('serve', 'blackhole'):
            raise KeyError(mode)
        with self.lock:
            self.mode = mode
            self._log(mode='control', action='network', network=mode)

    # ---- журнал ----------------------------------------------------------
    def _log(self, **fields):
        # Вызывается под lock либо из одного потока-обработчика.
        self.seq += 1
        record = {'seq': self.seq, 'ts': round(time.time(), 3)}
        record.update(fields)
        self.records.append(record)
        with open(self.log_path, 'a', encoding='utf-8') as handle:
            handle.write(json.dumps(record, ensure_ascii=False) + '\n')
        return record

    def snapshot(self) -> list:
        with self.lock:
            return list(self.records)

    def counts(self) -> dict:
        summary = {}
        for record in self.snapshot():
            key = record.get('provenance') or 'control'
            summary[key] = summary.get(key, 0) + 1
        return summary

    def api_records(self, path='/api/v1/line/operations') -> list:
        return [r for r in self.snapshot() if r.get('provenance') == 'api' and r.get('path') == path]

    def api_body(self, seq: int):
        with self.lock:
            return self.api_bodies.get(seq)

    def fault_hits(self, path=FAULT_PATH) -> list:
        return [r for r in self.snapshot() if r.get('fault') and r.get('path', '').lstrip('/') == path]

    def proxy_blocks(self) -> list:
        """Попытки уйти мимо своего origin: прокси, туннель, чужой адрес."""
        return [r for r in self.snapshot()
                if r.get('provenance') in ('proxy_external', 'proxy_connect')]

    @property
    def stopped(self) -> bool:
        """Остановлен — только успешно завершённая остановка, а не её начало."""
        return self.stop_state == 'done'

    # ---- жизненный цикл --------------------------------------------------
    def start(self) -> int:
        if self.stop_state == 'failed':
            with self.conn_lock:
                leftover = len(self.active_conns)
            raise RuntimeError(
                'origin: остановка не завершена, в учёте %d соединений' % leftover)
        outer = self
        self.stopping = False
        self.stop_state = None
        self.stop_boundary = None
        self.drained = None

        class Handler(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def log_message(self, fmt, *args):
                return

            def handle_one_request(self):
                # До чтения строки запроса соединение простаивает: в нём нет
                # недописанного ответа, поэтому остановка может его закрыть.
                outer._conn_mark(self.connection, 'idle')
                super().handle_one_request()
                if outer.stopping:
                    # Остановка началась, пока шёл этот запрос: ответ уже
                    # отдан полностью, следующего запроса не будет.
                    self.close_connection = True

            def parse_request(self):
                # Строка запроса прочитана: соединение занято обработкой,
                # stop() обязан дождаться этого ответа, а не рвать сокет.
                outer._conn_mark(self.connection, 'busy')
                return super().parse_request()

            def do_GET(self):
                self._handle('GET')

            def do_HEAD(self):
                self._handle('HEAD')

            def do_POST(self):
                self._handle('POST')

            def do_OPTIONS(self):
                self._handle('OPTIONS')

            def do_CONNECT(self):
                # Единственный порт работает и запрещающим прокси. Туннель
                # наружу запрещён: ни один байт не должен уйти с машины.
                target = self.path
                with outer.lock:
                    outer._log(method='CONNECT', raw_target=target,
                               host=self.headers.get('Host', ''),
                               path=urllib.parse.urlsplit(target).path or '',
                               provenance='proxy_connect', status=403,
                               blocked=True, reason='CONNECT tunnel forbidden')
                self._send(403, b'qa49 blocked: CONNECT tunnel forbidden\n')

            def _send(self, status, body=b'', content_type='text/plain; charset=utf-8', head_only=False):
                self.send_response(status)
                self.send_header('Content-Type', content_type)
                self.send_header('Content-Length', str(len(body)))
                self.send_header('Cache-Control', 'no-store')
                self.end_headers()
                if not head_only and body:
                    try:
                        self.wfile.write(body)
                    except (BrokenPipeError, ConnectionResetError):
                        self.close_connection = True

            def _json(self, status, payload, head_only=False):
                body = json.dumps(payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
                self._send(status, body, 'application/json; charset=utf-8', head_only=head_only)

            def _drop(self):
                self.close_connection = True
                try:
                    self.connection.shutdown(2)
                except OSError:
                    pass
                try:
                    self.connection.close()
                except OSError:
                    pass

            def _handle(self, method):
                if outer.stopping:
                    # Барьер остановки: после границы stop содержимое не
                    # отдаётся даже по уже принятому соединению. Внешний
                    # адрес остаётся именно отказом прокси: его учёт не
                    # подменяется записью «остановлено».
                    raw_target = self.path
                    parsed = urllib.parse.urlsplit(raw_target)
                    host = self.headers.get('Host', '')
                    origin_host = '127.0.0.1:%d' % outer.port
                    absolute = (raw_target.startswith('http://')
                                or raw_target.startswith('https://'))
                    if absolute and (parsed.scheme != 'http' or parsed.netloc != origin_host):
                        with outer.lock:
                            outer._log(method=method, raw_target=raw_target, host=host,
                                       path=urllib.parse.unquote(parsed.path or ''),
                                       provenance='proxy_external', proxy='absolute',
                                       status=403, blocked=True,
                                       reason='proxy external or non-loopback target',
                                       stop_boundary=outer.stop_boundary)
                        self.close_connection = True
                        return self._send(403, b'qa49 blocked: proxy external\n')
                    with outer.lock:
                        outer._log(method=method, raw_target=raw_target,
                                   host=host,
                                   path=urllib.parse.unquote(parsed.path or ''),
                                   provenance=classify(self.headers, method),
                                   status=503, blocked=True, reason='stopped',
                                   stop_boundary=outer.stop_boundary)
                    self.close_connection = True
                    return self._send(503, b'qa49 blocked: origin stopped\n')

                raw_target = self.path
                parsed = urllib.parse.urlsplit(raw_target)
                path = urllib.parse.unquote(parsed.path or '')
                host = self.headers.get('Host', '')
                provenance = classify(self.headers, method)
                fingerprint = request_fingerprint(self.headers)
                origin_host = '127.0.0.1:%d' % outer.port
                referer = self.headers.get('Referer', '')

                # Прокси-форма: браузер с --proxy-server присылает абсолютный
                # URL. Свой origin обслуживаем, любой другой адрес (включая
                # буквальный IP и чужое имя) — 403 без пересылки. Это третья
                # граница изоляции: она действует и на запросы service worker,
                # которые context.route не видит.
                absolute = raw_target.startswith('http://') or raw_target.startswith('https://')
                if absolute:
                    if parsed.scheme != 'http' or parsed.netloc != origin_host:
                        with outer.lock:
                            outer._log(method=method, raw_target=raw_target, host=host,
                                       path=path, provenance='proxy_external',
                                       proxy='absolute', status=403, blocked=True,
                                       reason='proxy external or non-loopback target')
                        return self._send(403, b'qa49 blocked: proxy external\n')
                    fingerprint = dict(fingerprint, proxy='absolute')
                    host = parsed.netloc
                else:
                    fingerprint = dict(fingerprint, proxy='origin-form')

                if path.startswith('/api/'):
                    return self._api(method, path, host, provenance, referer)

                if outer.mode == 'blackhole':
                    with outer.lock:
                        outer._log(method=method, raw_target=raw_target, host=host, path=path,
                                   provenance=provenance, **fingerprint,
                                   status='dropped', blocked=False, reason='blackhole')
                    return self._drop()

                if not path.startswith('/'):
                    with outer.lock:
                        outer._log(method=method, raw_target=raw_target, host=host, path=path,
                                   provenance=provenance, status=403, blocked=True, reason='bad path')
                    return self._send(403, b'qa49 blocked: bad path\n')

                if host and host != origin_host:
                    with outer.lock:
                        outer._log(method=method, raw_target=raw_target, host=host, path=path,
                                   provenance=provenance, status=421, blocked=True, reason='foreign host')
                    return self._send(421, b'qa49 blocked: foreign host\n')

                if method not in ('GET', 'HEAD'):
                    with outer.lock:
                        outer._log(method=method, raw_target=raw_target, host=host, path=path,
                                   provenance=provenance, status=405, blocked=True, reason='method')
                    return self._send(405, b'qa49 blocked: method not allowed\n')

                rel = path.lstrip('/')
                if '\\' in rel or '..' in rel.split('/'):
                    with outer.lock:
                        outer._log(method=method, raw_target=raw_target, host=host, path=path,
                                   provenance=provenance, status=403, blocked=True, reason='traversal')
                    return self._send(403, b'qa49 blocked: traversal\n')

                with outer.lock:
                    generation = outer.generation
                    fault = dict(outer.fault) if outer.fault else None
                    artifact = outer.sets[generation]
                if rel not in artifact.allow:
                    probe = rel in BROWSER_PROBES
                    with outer.lock:
                        outer._log(method=method, raw_target=raw_target, host=host, path=path,
                                   provenance=provenance, **fingerprint,
                                   generation=generation, status=404, blocked=False,
                                   browser_probe=probe, reason='not in allowlist')
                    return self._send(404, b'qa49: not in extracted allowlist\n')

                if fault and fault.get('path') == rel and provenance == 'sw_fetch' and generation == 107:
                    kind = fault['kind']
                    if kind == FAULT_DROP:
                        with outer.lock:
                            outer._log(method=method, path=path, host=host, provenance=provenance,
                                       **fingerprint, generation=generation,
                                       fault=kind, status='dropped', bytes=0)
                        return self._drop()
                    if kind == FAULT_HTTP503:
                        with outer.lock:
                            outer._log(method=method, path=path, host=host, provenance=provenance,
                                       **fingerprint, generation=generation,
                                       fault=kind, status=503, bytes=0)
                        return self._send(503, b'qa49 fault: selected resource unavailable\n',
                                          head_only=(method == 'HEAD'))
                    if kind == FAULT_HASH_MISMATCH:
                        source_generation = fault.get('source') or 106
                        with outer.lock:
                            source_artifact = outer.sets[source_generation]
                        data = source_artifact.read(rel)
                        expected = artifact.served_sha.get(rel) or ''
                        with outer.lock:
                            outer._log(method=method, path=path, host=host, provenance=provenance,
                                       **fingerprint, generation=generation,
                                       fault=kind, source_generation=source_generation, status=200,
                                       bytes=len(data), served_sha=sha256_bytes(data),
                                       expected_sha=expected, sha_matches=(sha256_bytes(data) == expected))
                        ext = os.path.splitext(rel)[1].lower()
                        return self._send(200, data, CONTENT_TYPES.get(ext, 'application/octet-stream'),
                                          head_only=(method == 'HEAD'))

                data = artifact.read(rel)
                ext = os.path.splitext(rel)[1].lower()
                with outer.lock:
                    outer._log(method=method, path=path, host=host, provenance=provenance,
                               **fingerprint, generation=generation,
                               status=200, bytes=len(data), sha256=sha256_bytes(data))
                return self._send(200, data, CONTENT_TYPES.get(ext, 'application/octet-stream'),
                                  head_only=(method == 'HEAD'))

            def _api(self, method, path, host, provenance, referer):
                length = int(self.headers.get('Content-Length') or 0)
                body = self.rfile.read(length) if length else b''
                authorization = self.headers.get('Authorization', '') or ''
                epoch_header = self.headers.get('X-Samosval-Epoch', '')
                generation_header = self.headers.get('X-Samosval-Generation', '')
                content_type = (self.headers.get('Content-Type') or '').lower()
                with outer.lock:
                    api_mode = outer.api_mode
                    case = outer.nas_case
                if path == '/api/v1/line/operations' and method == 'POST':
                    if not content_type.startswith('application/json'):
                        with outer.lock:
                            outer._log(method=method, path=path, provenance='api', api=api_mode,
                                       status=415, blocked=False, reason='content-type')
                        return self._json(415, {'error': 'unsupported-media-type'})
                    if not authorization.startswith('Bearer ') or len(authorization) <= 7:
                        with outer.lock:
                            outer._log(method=method, path=path, provenance='api', api=api_mode,
                                       status=401, blocked=False, reason='authorization')
                        return self._json(401, {'error': 'unauthorized'})
                    try:
                        op = json.loads(body.decode('utf-8'))
                    except (UnicodeDecodeError, json.JSONDecodeError):
                        with outer.lock:
                            outer._log(method=method, path=path, provenance='api', api=api_mode,
                                       status=400, blocked=False, reason='invalid-json')
                        return self._json(400, {'error': 'invalid-json'})
                    if case is None:
                        with outer.lock:
                            outer._log(method=method, path=path, provenance='api', api=api_mode,
                                       status=503, blocked=False, reason='nas-case-not-set')
                        return self._json(503, {'error': 'qa49: nas case is not configured'})
                    try:
                        status, payload = nas_reply(api_mode, op, case)
                    except InvalidOperation as error:
                        with outer.lock:
                            outer._log(method=method, path=path, provenance='api', api=api_mode,
                                       status=400, blocked=False, reason=str(error),
                                       operation_id=op.get('id') if isinstance(op, dict) else None)
                        return self._json(400, {'error': str(error)})
                    with outer.lock:
                        record = outer._log(
                            method=method, path=path, provenance='api', api=api_mode,
                            authorization=('bearer' if authorization.startswith('Bearer ') else 'none'),
                            epoch_header=epoch_header, generation_header=generation_header,
                            status=status, outcome=payload.get('outcome'),
                            operation_id=op.get('id'), operation_type=op.get('type'),
                            operation_shift=op.get('shiftId'), operation_truck=op.get('truckId'),
                            operation_scope=op.get('operationScope'), bytes=len(body))
                        outer.api_bodies[record['seq']] = {'op': op, 'case': case, 'reply': payload}
                    return self._json(status, payload)

                # Фоновые чтения (отдельная проверка №49): два пустых валидных
                # ответа строго на GET /api/v1/auxiliary и GET /api/v1/games
                # при API_CONFIRMED и workspaceId из nas_case. Прочие пути,
                # режимы и POST не меняются и попадают в честный отказ ниже.
                if (method == 'GET' and api_mode == API_CONFIRMED
                        and path in BACKGROUND_API_PATHS and case is not None):
                    workspace = case.get('workspaceId')
                    if isinstance(workspace, str) and workspace:
                        payload = background_api_payload(path, workspace)
                        body_len = len(json.dumps(payload, ensure_ascii=False,
                                                  separators=(',', ':')).encode('utf-8'))
                        with outer.lock:
                            outer._log(method=method, path=path, provenance='api',
                                       api=api_mode, status=200, blocked=False,
                                       workspace=workspace, bytes=body_len)
                        return self._json(200, payload)

                # Всё остальное на этом origin — не NAS сценария. Честный отказ,
                # чтобы приложение не приняло выдуманный ответ за настоящий.
                with outer.lock:
                    outer._log(method=method, path=path, provenance='api', api=api_mode,
                               status=503, blocked=False, reason='not-provided-by-qa49')
                return self._json(503, {'error': 'qa49: this api path is not imitated'})

        class Server(ThreadingHTTPServer):
            daemon_threads = True
            allow_reuse_address = True

            def handle_error(self, request, client_address):
                # Обрыв соединения клиентом — нормальная часть сценария.
                return

            def process_request(self, request, client_address):
                # Соединение учитывается ДО запуска потока-обработчика, чтобы
                # stop() видел его и не объявлял остановку завершённой раньше
                # времени.
                outer._conn_add(request)
                super().process_request(request, client_address)

            def shutdown_request(self, request):
                outer._conn_drop(request)
                super().shutdown_request(request)

        self.httpd = Server(('127.0.0.1', 0), Handler)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever,
                                       kwargs={'poll_interval': 0.1}, daemon=True)
        self.thread.start()
        with self.lock:
            self._log(mode='control', action='start', port=self.port,
                      origin=self.origin, generation=self.generation)
        return self.port

    def stop(self):
        if self.stop_state == 'done':
            # Успешная остановка уже завершена: ни новых записей, ни нового
            # ожидания, граница не переписывается.
            return
        if self.stop_state is None:
            if self.httpd is None:
                return
            # 1. Начало остановки: барьер и граница. Запись stop-begin сама
            #    несёт номер границы, поэтому журнал описывает её без догадок.
            self.stopping = True
            with self.lock:
                boundary = self.seq + 1
                self._log(mode='control', action='stop-begin', boundary=boundary,
                          port=self.port, origin=self.origin,
                          generation=self.generation)
            self.stop_boundary = boundary
            self.stop_state = 'draining'
            # 2. Слушатель закрывается: новых соединений не будет.
            self.httpd.shutdown()
            self.httpd.server_close()
        # 3. Ожидание обработчиков. Простаивающее соединение закрывается сразу:
        #    недописанного ответа в нём нет. Занятое не трогаем: его ответ ещё
        #    пишется, закрытие потеряло бы байты. Ожидание идёт по conn_cond,
        #    а не опросом по sleep.
        deadline = time.monotonic() + STOP_DRAIN_SECONDS
        closed = 0
        closing = set()
        drained = False
        while True:
            with self.conn_lock:
                idle = [c for c in self.active_conns
                        if self.conn_state.get(c, 'idle') != 'busy' and c not in closing]
                if not self.active_conns:
                    drained = True
                    break
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
            if idle:
                for conn in idle:
                    closing.add(conn)
                    try:
                        conn.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
                closed += len(idle)
            with self.conn_lock:
                self.conn_cond.wait(remaining)
        with self.conn_lock:
            leftover = len(self.active_conns)
        self.drained = {'boundary': self.stop_boundary, 'closed': closed,
                        'leftover': leftover, 'drained': drained and not leftover}
        with self.lock:
            if self.drained['drained']:
                self.stop_state = 'done'
                self.httpd = None
                self._log(mode='control', action='stop-done', **self.drained)
            else:
                # Остановка НЕ завершена: учёт не сбрасывается, сокеты занятых
                # соединений не рвутся, stopped остаётся false, start() после
                # такой ошибки запрещён, содержимое не выдаётся.
                self.stop_state = 'failed'
                self._log(mode='control', action='stop-failed', **self.drained)


def load_sets(fixtures_root: str) -> dict:
    """Оба проверенных комплекта. Пути — только из разрешённых фикстур."""
    root = os.path.abspath(fixtures_root)
    return {
        106: ArtifactSet('106', os.path.join(root, 'qa-sw106', 'site'),
                         os.path.join(root, 'qa-sw106', 'evidence', 'build-manifest.from-git.json')),
        107: ArtifactSet('107', os.path.join(root, 'qa48-build107-7aa2672e', 'delivery'),
                         os.path.join(root, 'qa48-build107-7aa2672e', 'delivery',
                                      'working-test', 'build-manifest.json')),
    }


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description='qa49 origin: сверка комплектов без запуска сценария')
    parser.add_argument('--fixtures', default='/tmp/opencode/modernization-30x20')
    args = parser.parse_args(argv)
    sets = load_sets(args.fixtures)
    for label, artifact in sets.items():
        print(f'{label}: {len(artifact.sha)} файлов, build {artifact.build}, '
              f'sw {artifact.sw_version()}, version.json {artifact.version_json()}')
        if artifact.sw_version() != artifact.build:
            print(f'{label}: VERSION воркера не совпал с манифестом')
            return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())