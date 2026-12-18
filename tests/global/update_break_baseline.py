#!/usr/bin/env python3
"""№49: выпущенная версия 106 в памяти из локального git.

Что доказывает этот модуль
--------------------------
Ровно один факт: в локальной базе объектов git есть полный выпуск
``1.17.106`` (build ``e18b04055455bf0a``, канал ``working-1.17.106``) на
фиксированном коммите ``a50148887382a0bc4cb1d78840f05e872b18fa0f``: манифест
``working-test/build-manifest.json``, словарь 161 ресурса с совпадающими
SHA-256, ``version.json`` и ``sw-working-test.js`` — всего 163 файла. Всё
читается в память через ``git cat-file``, без checkout, без записи комплекта
на диск и без сети.

Что именно проверяется
----------------------
* Манифест: ровно поля ``version``, ``channel``, ``baseline_commit``,
  ``assets``; ``version`` равно build, ``channel`` — каналу 106,
  ``baseline_commit`` — 40 шестнадцатеричных знаков; ровно 161 ресурс.
* Пути однозначны: каждый URL начинается с ``./``, без ``..``, ``.``,
  пустых сегментов, ``?``, ``#``, ``%``, ``\\\\``, управляющих знаков и
  завершающего слеша; одинаковых путей нет; ресурс не может совпасть с
  ``version.json``, ``sw-working-test.js`` или самим манифестом.
* SHA-256 каждого ресурса считается по фактическим байтам из git, а не
  берётся из манифеста.
* ``version.json``: ровно ``version``/``build`` и точные значения.
* ``sw-working-test.js``: одно объявление ``VERSION`` (равно build), один
  ``PREFIX`` (``samosval-working-test-shell-``), один ``RECORDS``, чей список
  по порядку и содержимому совпадает с манифестом; COMPLETE-маркер собран из
  того же ``VERSION``.
* Дополнительные файлы: содержимое каталога ``working-test/build/<build>/``
  по списку дерева git обязано совпасть с ресурсами манифеста под этим
  префиксом — лишний или пропавший файл сборки отвергается. Остальные пути
  ``working-test`` — обычные файлы репозитория, они не входят в поставку.
  Маркер ``working-test/.complete-<build>`` — запись в Cache Storage, которую
  создаёт сам service worker при установке; файла в git нет, в 163 файла он
  не входит и здесь не требуется.

Чего модуль НЕ делает
---------------------
Не пишет ни файлов, ни комплекта, не делает checkout, не запускает сборку,
не читает сеть, не трогает рабочее дерево и не проверяет поведение страницы.
Если история неполная (объекта нет локально), это отказ, а не повод сходить
в сеть: ``GIT_NO_LAZY_FETCH=1``, ``GIT_NO_REPLACE_OBJECTS=1`` и
``-c protocol.allow=never``.

Режимы
------
``--self-test``       только подделки в памяти, git и диск не нужны;
                      запускается только отдельно;
``--check-baseline``  явная локальная сверка базы: фиксированный коммит в
                      локальной базе объектов git, без checkout и записи.

Несовместимые режимы, лишние и повторные флаги — код 2 без запуска проверок.

Запуск:
  PYTHONDONTWRITEBYTECODE=1 python3 -B tests/global/update_break_baseline.py --self-test
  PYTHONDONTWRITEBYTECODE=1 python3 -B tests/global/update_break_baseline.py --check-baseline [--root DIR] [--resources]

Коды возврата: 0 — выпуск целый (для ``--self-test`` — все контроли совпали),
1 — дефект, подмена или неполная история, 2 — аргументы или git недоступны.
"""
import contextlib
import hashlib
import io
import json
import os
import re
import subprocess
import sys

sys.dont_write_bytecode = True

COMMIT = 'a50148887382a0bc4cb1d78840f05e872b18fa0f'
VERSION = '1.17.106'
BUILD_ID = 'e18b04055455bf0a'
CHANNEL = 'working-1.17.106'
ASSET_COUNT = 161
RESOURCE_COUNT = 163
MANIFEST_PATH = 'working-test/build-manifest.json'
VERSION_PATH = 'version.json'
SW_PATH = 'sw-working-test.js'
SW_PREFIX = 'samosval-working-test-shell-'
BUILD_DIR = 'working-test/build/%s/' % BUILD_ID
MANIFEST_FIELDS = ('version', 'channel', 'baseline_commit', 'assets')
ASSET_FIELDS = ('url', 'sha256')
VERSION_FIELDS = ('version', 'build')
HEX40 = re.compile(r'^[0-9a-f]{40}$')
HEX64 = re.compile(r'^[0-9a-f]{64}$')
USAGE = 'нужно: --self-test | --check-baseline [--root DIR] [--resources]'
BLOB_LIMIT = 64 * 1024 * 1024
SW_ENV = {
    'GIT_NO_LAZY_FETCH': '1',
    'GIT_NO_REPLACE_OBJECTS': '1',
    'GIT_TERMINAL_PROMPT': '0',
    'GIT_OPTIONAL_LOCKS': '0',
    'GIT_ALLOW_PROTOCOL': '',
    'LC_ALL': 'C',
}


class MissingObject(Exception):
    """Объекта или пути нет в локальной базе — это отказ, а не сеть."""

    def __init__(self, path):
        Exception.__init__(self, 'нет объекта: %s' % path)
        self.path = path


def sha256_hex(data):
    return hashlib.sha256(data).hexdigest()


def decode_json(raw):
    """Строгий разбор JSON из байтов: только UTF-8 и без хвостов."""
    if not isinstance(raw, (bytes, bytearray)):
        return None, ['ожидались байты, получено %s' % type(raw).__name__]
    try:
        text = bytes(raw).decode('utf-8')
    except UnicodeDecodeError as error:
        return None, ['не UTF-8: %s' % error]
    try:
        return json.loads(text), []
    except ValueError as error:
        return None, ['не JSON: %s' % error]


def normalize_asset_url(value):
    """Путь ресурса без двусмысленностей.

    Возвращает ``(путь, None)`` или ``(None, причина)``. Ведущее ``./``
    обязательно: без него относительный и абсолютный адрес неразличимы.
    """
    if not isinstance(value, str) or not value:
        return None, 'URL ресурса не строка или пуст'
    if not value.startswith('./'):
        return None, 'URL ресурса без обязательного ./: %r' % value
    rest = value[2:]
    if not rest:
        return None, 'URL ресурса пуст после ./'
    if '\\' in rest:
        return None, 'обратный слеш в пути: %r' % value
    for mark in ('?', '#', '%'):
        if mark in rest:
            return None, 'неоднозначный знак %r в пути: %r' % (mark, value)
    for char in rest:
        if ord(char) < 0x20 or ord(char) == 0x7f:
            return None, 'управляющий знак в пути: %r' % value
    if rest.endswith('/'):
        return None, 'каталог вместо файла: %r' % value
    parts = rest.split('/')
    for part in parts:
        if part == '':
            return None, 'пустой сегмент пути: %r' % value
        if part in ('.', '..'):
            return None, 'сегмент %r в пути: %r' % (part, value)
    if rest in (VERSION_PATH, SW_PATH, MANIFEST_PATH):
        return None, 'ресурс совпал со служебным файлом: %r' % value
    return rest, None


def parse_version_json(raw, reasons):
    data, problems = decode_json(raw)
    if problems:
        reasons.extend('version.json: %s' % item for item in problems)
        return None
    if not isinstance(data, dict):
        reasons.append('version.json: не объект')
        return None
    if set(data) != set(VERSION_FIELDS):
        reasons.append('version.json: поля %r вместо %r'
                       % (sorted(data), list(VERSION_FIELDS)))
        return None
    if data.get('version') != VERSION:
        reasons.append('version.json: версия %r вместо %r'
                       % (data.get('version'), VERSION))
    if data.get('build') != BUILD_ID:
        reasons.append('version.json: build %r вместо %r'
                       % (data.get('build'), BUILD_ID))
    return data


def parse_manifest(raw, reasons):
    """Манифест и упорядоченный список ресурсов.

    Возвращает ``(meta, assets)``; ``assets`` — список ``(путь, sha256)``.
    """
    data, problems = decode_json(raw)
    if problems:
        reasons.extend('манифест: %s' % item for item in problems)
        return None, []
    if not isinstance(data, dict):
        reasons.append('манифест: не объект')
        return None, []
    if set(data) != set(MANIFEST_FIELDS):
        reasons.append('манифест: поля %r вместо %r'
                       % (sorted(data), list(MANIFEST_FIELDS)))
        return None, []
    meta = {'version': data.get('version'), 'channel': data.get('channel'),
            'baseline_commit': data.get('baseline_commit')}
    if meta['version'] != BUILD_ID:
        reasons.append('манифест: build %r вместо %r'
                       % (meta['version'], BUILD_ID))
    if meta['channel'] != CHANNEL:
        reasons.append('манифест: канал %r вместо %r'
                       % (meta['channel'], CHANNEL))
    baseline = meta['baseline_commit']
    if not isinstance(baseline, str) or not HEX40.match(baseline):
        reasons.append('манифест: baseline_commit не 40 hex: %r' % baseline)
    items = data.get('assets')
    if not isinstance(items, list):
        reasons.append('манифест: assets не список')
        return meta, []
    if len(items) != ASSET_COUNT:
        reasons.append('манифест: ресурсов %d вместо %d'
                       % (len(items), ASSET_COUNT))
    assets = []
    seen = {}
    for index, item in enumerate(items):
        label = 'манифест: ресурс №%d' % (index + 1)
        if not isinstance(item, dict):
            reasons.append('%s: не объект' % label)
            continue
        if set(item) != set(ASSET_FIELDS):
            reasons.append('%s: поля %r вместо %r'
                           % (label, sorted(item), list(ASSET_FIELDS)))
            continue
        path, problem = normalize_asset_url(item.get('url'))
        digest = item.get('sha256')
        if problem:
            reasons.append('%s: %s' % (label, problem))
            continue
        if not isinstance(digest, str) or not HEX64.match(digest):
            reasons.append('%s: sha256 не 64 hex: %r' % (label, digest))
            continue
        if path in seen:
            reasons.append('%s: путь повторён: %r (уже №%d)'
                           % (label, path, seen[path]))
            continue
        seen[path] = index + 1
        assets.append((path, digest))
    return meta, assets


def parse_service_worker(raw, manifest_assets, reasons):
    """VERSION, PREFIX, RECORDS и COMPLETE из sw-working-test.js — без JS."""
    if not isinstance(raw, (bytes, bytearray)):
        reasons.append('service worker: ожидались байты')
        return None
    try:
        text = bytes(raw).decode('utf-8')
    except UnicodeDecodeError as error:
        reasons.append('service worker: не UTF-8: %s' % error)
        return None
    versions = re.findall(r"const VERSION = '([^']*)';", text)
    prefixes = re.findall(r"const PREFIX = '([^']*)';", text)
    records = re.findall(r'const RECORDS = (\[.*?\]);', text, re.S)
    if len(versions) != 1:
        reasons.append('service worker: объявлений VERSION %d вместо 1'
                       % len(versions))
    elif versions[0] != BUILD_ID:
        reasons.append('service worker: VERSION %r вместо %r'
                       % (versions[0], BUILD_ID))
    if len(prefixes) != 1:
        reasons.append('service worker: объявлений PREFIX %d вместо 1'
                       % len(prefixes))
    elif prefixes[0] != SW_PREFIX:
        reasons.append('service worker: PREFIX %r вместо %r'
                       % (prefixes[0], SW_PREFIX))
    complete = re.findall(
        r"const COMPLETE = new URL\('([^']*)' \+ VERSION, BASE\)\.href;",
        text)
    if len(complete) != 1:
        reasons.append('service worker: COMPLETE-маркер не один (%d)'
                       % len(complete))
    elif complete[0] != 'working-test/.complete-':
        reasons.append('service worker: COMPLETE-путь %r' % complete[0])
    if len(records) != 1:
        reasons.append('service worker: объявлений RECORDS %d вместо 1'
                       % len(records))
        return None
    try:
        items = json.loads(records[0])
    except ValueError as error:
        reasons.append('service worker: RECORDS не JSON: %s' % error)
        return None
    if not isinstance(items, list):
        reasons.append('service worker: RECORDS не список')
        return None
    parsed = []
    seen = {}
    for index, item in enumerate(items):
        label = 'service worker: запись №%d' % (index + 1)
        if not isinstance(item, dict):
            reasons.append('%s: не объект' % label)
            continue
        if set(item) != set(ASSET_FIELDS):
            reasons.append('%s: поля %r вместо %r'
                           % (label, sorted(item), list(ASSET_FIELDS)))
            continue
        path, problem = normalize_asset_url(item.get('url'))
        digest = item.get('sha256')
        if problem:
            reasons.append('%s: %s' % (label, problem))
            continue
        if not isinstance(digest, str) or not HEX64.match(digest):
            reasons.append('%s: sha256 не 64 hex: %r' % (label, digest))
            continue
        if path in seen:
            reasons.append('%s: путь повторён: %r' % (label, path))
            continue
        seen[path] = index + 1
        parsed.append((path, digest))
    if len(items) != len(manifest_assets):
        reasons.append('service worker: записей %d вместо %d'
                       % (len(items), len(manifest_assets)))
    elif parsed != manifest_assets:
        for index, (left, right) in enumerate(zip(parsed, manifest_assets)):
            if left != right:
                reasons.append('service worker: запись №%d не совпала с '
                               'манифестом: %r' % (index + 1, left))
                break
    return {'version': versions[0] if len(versions) == 1 else None}


def legacy_presence_only(reader):
    """Прежняя (недостаточная) проверка: «три файла на месте — выпуск цел».

    Оставлена только как доказательство RED: подмена SHA, лишние файлы,
    двусмысленные пути и неполный состав ею принимаются как успех.
    """
    try:
        reader(MANIFEST_PATH)
        reader(VERSION_PATH)
        reader(SW_PATH)
    except MissingObject:
        return False
    return True


def verify_release(reader, tree_paths=None):
    """Сверка выпуска 106 по объектам, которые читает ``reader``.

    ``reader(path)`` возвращает байты или бросает ``MissingObject``.
    ``tree_paths`` — пути каталога сборки из списка дерева git (без ``./``);
    ``None`` означает, что контроль лишних файлов не проводился.
    """
    reasons = []
    verdict = {
        'ok': False,
        'version': VERSION,
        'build': BUILD_ID,
        'channel': CHANNEL,
        'commit': COMMIT,
        'assets': 0,
        'resources': {},
        'extras': {},
        'files': 0,
        'bytes': 0,
        'sw_sha256': None,
        'tree_checked': tree_paths is not None,
        'reasons': reasons,
    }

    def read(path):
        try:
            return reader(path)
        except MissingObject:
            reasons.append('нет объекта: %s' % path)
        except TypeError:
            reasons.append('не байты: %s' % path)
        except (OSError, RuntimeError) as error:
            reasons.append('не прочитан %s: %s' % (path, error))
        return None

    version_raw = read(VERSION_PATH)
    manifest_raw = read(MANIFEST_PATH)
    sw_raw = read(SW_PATH)
    if version_raw is not None:
        parse_version_json(version_raw, reasons)
    assets = []
    if manifest_raw is not None:
        _meta, assets = parse_manifest(manifest_raw, reasons)
    if sw_raw is not None:
        verdict['sw_sha256'] = sha256_hex(sw_raw)
    if sw_raw is not None and manifest_raw is not None:
        parse_service_worker(sw_raw, assets, reasons)

    for path, _digest in assets:
        if path.startswith('working-test/build/') \
                and not path.startswith(BUILD_DIR):
            reasons.append('ресурс чужой сборки: %s' % path)

    wanted = [path for path, _digest in assets] + [VERSION_PATH, SW_PATH]
    blobs = {}
    if hasattr(reader, 'read_many'):
        try:
            blobs.update(reader.read_many(wanted))
        except MissingObject:
            blobs = {}
        except (OSError, RuntimeError) as error:
            reasons.append('пакетное чтение не удалось: %s' % error)
            blobs = {}
    for path in wanted:
        if path in blobs:
            continue
        data = read(path)
        if data is not None:
            blobs[path] = data

    total_bytes = 0
    for path, digest in assets:
        data = blobs.get(path)
        if data is None:
            continue
        if not isinstance(data, (bytes, bytearray)):
            reasons.append('ресурс не байты: %s (%s)'
                           % (path, type(data).__name__))
            continue
        total_bytes += len(data)
        actual = sha256_hex(data)
        if actual != digest:
            reasons.append('SHA-256 не совпал: %s (%s вместо %s)'
                           % (path, actual, digest))
            continue
        verdict['resources'][path] = digest
    for path, key in ((VERSION_PATH, 'version'), (SW_PATH, 'sw')):
        data = blobs.get(path)
        if data is None:
            continue
        if not isinstance(data, (bytes, bytearray)):
            reasons.append('служебный файл не байты: %s (%s)'
                           % (path, type(data).__name__))
            continue
        total_bytes += len(data)
        verdict['extras'][path] = sha256_hex(data)

    if len(verdict['resources']) != ASSET_COUNT:
        reasons.append('проверено ресурсов %d вместо %d'
                       % (len(verdict['resources']), ASSET_COUNT))
    if len(verdict['extras']) != 2:
        reasons.append('служебных файлов проверено %d вместо 2'
                       % len(verdict['extras']))
    verdict['assets'] = len(verdict['resources'])
    verdict['files'] = len(verdict['resources']) + len(verdict['extras'])
    verdict['bytes'] = total_bytes
    if verdict['files'] != RESOURCE_COUNT:
        reasons.append('файлов выпуска %d вместо %d'
                       % (verdict['files'], RESOURCE_COUNT))

    if tree_paths is not None:
        listed = {path for path in _norm_tree(tree_paths)
                  if path.startswith(BUILD_DIR)}
        build_assets = {path for path in verdict['resources']
                        if path.startswith(BUILD_DIR)}
        for path in sorted(listed - build_assets):
            reasons.append('лишний файл в каталоге сборки: %s' % path)
        for path in sorted(build_assets - listed):
            reasons.append('нет в дереве: %s' % path)

    verdict['ok'] = not reasons
    return verdict


class FakeReader(object):
    """Подделка склада объектов: путь → байты, остальное — MissingObject."""

    def __init__(self, files):
        self.files = dict(files)

    def __call__(self, path):
        if path not in self.files:
            raise MissingObject(path)
        data = self.files[path]
        if not isinstance(data, bytes):
            raise TypeError('подделка отдала не байты: %s' % path)
        return data


class GitObjectReader(object):
    """Только чтение локальных объектов git: cat-file и ls-tree, без сети."""

    def __init__(self, root, commit=COMMIT):
        self.root = str(root)
        self.commit = commit
        self.env = dict(os.environ)
        for name in ('GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
                     'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES'):
            self.env.pop(name, None)
        self.env.update(SW_ENV)

    def _run(self, args, stdin=None):
        command = ['git', '-C', self.root, '-c', 'protocol.allow=never',
                   '-c', 'core.fsmonitor=false'] + args
        process = subprocess.run(command, input=stdin, env=self.env,
                                 stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE)
        if process.returncode != 0:
            raise RuntimeError(
                'git %s: код %d: %s' % (args[0], process.returncode,
                                        process.stderr.decode('utf-8',
                                                              'replace')
                                        .strip()))
        return process.stdout

    def kind(self, revision):
        return self._run(['cat-file', '-t', revision]).decode('ascii').strip()

    def has_commit(self):
        """Есть ли коммит локально; отсутствие — не ошибка git, а отказ."""
        command = ['git', '-C', self.root, '-c', 'protocol.allow=never',
                   '-c', 'core.fsmonitor=false', 'cat-file', '-e',
                   self.commit]
        process = subprocess.run(command, env=self.env,
                                 stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE)
        if process.returncode == 0:
            return True
        if process.returncode == 1:
            return False
        raise RuntimeError('git cat-file -e: код %d: %s'
                           % (process.returncode,
                              process.stderr.decode('utf-8', 'replace')
                              .strip()))

    def read_many(self, paths):
        """Один процесс ``cat-file --batch`` на все пути."""
        paths = list(paths)
        if not paths:
            return {}
        request = b''.join(('%s:%s\n' % (self.commit, path)).encode('utf-8')
                           for path in paths)
        output = self._run(['cat-file', '--batch'], stdin=request)
        result = {}
        offset = 0
        for path in paths:
            end = output.find(b'\n', offset)
            if end < 0:
                raise RuntimeError('cat-file: оборванный ответ для %r' % path)
            header = output[offset:end].decode('utf-8', 'replace')
            offset = end + 1
            fields = header.rsplit(' ', 2)
            if len(fields) == 2 and fields[1] == 'missing':
                raise MissingObject(path)
            if len(fields) != 3 or fields[1] != 'blob':
                raise RuntimeError('cat-file: неожиданный ответ для %r: %r'
                                   % (path, header))
            try:
                size = int(fields[2])
            except ValueError:
                raise RuntimeError('cat-file: размер не число для %r: %r'
                                   % (path, header))
            if size < 0 or size > BLOB_LIMIT:
                raise RuntimeError('cat-file: недопустимый размер %d для %r'
                                   % (size, path))
            if len(output) < offset + size + 1:
                raise RuntimeError('cat-file: не хватает байтов для %r' % path)
            result[path] = output[offset:offset + size]
            offset += size + 1
        return result

    def read(self, path):
        return self.read_many([path])[path]

    def __call__(self, path):
        return self.read(path)

    def build_tree(self):
        """Пути каталога сборки ровно этого build id из дерева коммита."""
        output = self._run(['ls-tree', '-r', '--name-only', '-z',
                            self.commit, '--', BUILD_DIR])
        return [item.decode('utf-8', 'strict')
                for item in output.split(b'\x00') if item]


def normalize_tree_path(value):
    if value.startswith('./'):
        return value[2:]
    return value


def _norm_tree(paths):
    return {normalize_tree_path(str(path)) for path in paths}


def _self_test():
    global GitObjectReader
    failures = 0
    total = 0

    def check(name, verdict, expected_ok, mention=None):
        nonlocal failures, total
        total += 1
        ok = bool(verdict.get('ok'))
        reasons = '; '.join(verdict.get('reasons') or []) or 'нет причин'
        if ok != expected_ok:
            failures += 1
            print('ПРОВАЛ  %s: ожидалось %s, получено %s (%s)'
                  % (name, 'pass' if expected_ok else 'fail',
                     'pass' if ok else 'fail', reasons))
            return False
        if mention and mention not in reasons:
            failures += 1
            print('ПРОВАЛ  %s: причина без «%s»: %s'
                  % (name, mention, reasons))
            return False
        print('ок      %s: %s' % (name, 'pass' if ok else 'fail'))
        return True

    files, manifest_bytes, sw_text, version_bytes = _fake_baseline()
    tree = [path[2:] for path in _fake_paths()
            if path[2:].startswith(BUILD_DIR)]
    baseline = FakeReader(_baseline_files(files, manifest_bytes, sw_text,
                                          version_bytes))
    verdict = verify_release(baseline, tree_paths=tree)
    check('целый выпуск 106', verdict, True)
    total += 1
    if len(verdict['resources']) != ASSET_COUNT:
        failures += 1
        print('ПРОВАЛ  словарь ресурсов: %d вместо %d'
              % (len(verdict['resources']), ASSET_COUNT))
    else:
        print('ок      словарь ресурсов: %d' % ASSET_COUNT)
    total += 1
    if verdict['files'] != RESOURCE_COUNT:
        failures += 1
        print('ПРОВАЛ  файлов выпуска: %d вместо %d'
              % (verdict['files'], RESOURCE_COUNT))
    else:
        print('ок      файлов выпуска: %d' % RESOURCE_COUNT)

    total += 1
    broken_files = _baseline_files(files, manifest_bytes, sw_text,
                                   version_bytes)
    broken_files[VERSION_PATH] = b'{"version":"1.17.106"}\n'
    if legacy_presence_only(FakeReader(broken_files)) is not True:
        failures += 1
        print('ПРОВАЛ  RED старой логики: наличие трёх файлов должно '
              'приниматься')
    else:
        print('ок      RED старой логики: наличие трёх файлов принимается '
              'как целый выпуск')

    for name, mutate, expected_ok, mention in _cases():
        case_files, case_manifest, case_sw, case_version = _fake_baseline()
        case_files, case_manifest, case_sw, case_version, case_tree = mutate(
            case_files, case_manifest, case_sw, case_version, tree)
        reader = FakeReader(_baseline_files(case_files, case_manifest,
                                            case_sw, case_version))
        check(name, verify_release(reader, tree_paths=case_tree),
              expected_ok, mention)

    for argv, expected_ok, expected_mode, expected_root, \
            expected_resources in _cli_cases():
        parsed = parse_args(argv)
        total += 1
        good = parsed.get('ok') == expected_ok
        if good and expected_ok:
            good = (parsed.get('mode') == expected_mode
                    and parsed.get('root') == expected_root
                    and parsed.get('resources') == expected_resources)
        if not good:
            failures += 1
            print('ПРОВАЛ  флаги %r: ожидалось ok=%s %r, получено %r'
                  % (' '.join(argv), expected_ok, expected_mode, parsed))
        else:
            print('ок      флаги %r' % (' '.join(argv),))

    original_reader = GitObjectReader

    class _NoGit(object):
        def __init__(self, root, commit=COMMIT):
            pass

        def has_commit(self):
            raise FileNotFoundError(2, 'No such file or directory', 'git')

    class _ForbiddenGit(object):
        def __init__(self, root, commit=COMMIT):
            raise AssertionError('проверка запущена до разбора флагов')

    GitObjectReader = _NoGit
    buffer = io.StringIO()
    try:
        with contextlib.redirect_stdout(buffer):
            code = main(['--check-baseline', '--root', '.'])
    finally:
        GitObjectReader = original_reader
    message = buffer.getvalue().strip()
    total += 1
    if code != 2 or 'git недоступен' not in message:
        failures += 1
        print('ПРОВАЛ  нет git в PATH: код %r, вывод %r'
              % (code, message))
    else:
        print('ок      нет git в PATH: код 2 без traceback')

    GitObjectReader = _ForbiddenGit
    buffer = io.StringIO()
    try:
        with contextlib.redirect_stdout(buffer):
            code = main(['--root', '--check-baseline', '.'])
    finally:
        GitObjectReader = original_reader
    message = buffer.getvalue().strip()
    total += 1
    if code != 2 or message != '--root без каталога или со флагом':
        failures += 1
        print('ПРОВАЛ  --root со флагом: код %r, вывод %r'
              % (code, message))
    else:
        print('ок      --root со флагом: код 2 без запуска проверки')

    print('контролей %d, провалов %d' % (total, failures))
    return 0 if failures == 0 else 1


def _fake_paths():
    paths = ['./index-working-test.html',
             './manifest-working-test.webmanifest',
             './working-test/app-map.json']
    paths += ['./%smod-%03d.js' % (BUILD_DIR, index) for index in range(5)]
    paths += ['./working-test/tabel-v2/file-%03d.mjs' % index
              for index in range(153)]
    return paths


def _fake_baseline():
    files = {}
    assets = []
    for index, url in enumerate(_fake_paths()):
        data = ('/* fake %d */\n' % index).encode('utf-8')
        files[url[2:]] = data
        assets.append({'url': url, 'sha256': sha256_hex(data)})
    manifest = {
        'version': BUILD_ID,
        'channel': CHANNEL,
        'baseline_commit': 'ff4e9a8c97526e557e6bb38607e606e88b4df2ee',
        'assets': assets,
    }
    manifest_bytes = (json.dumps(manifest, ensure_ascii=False, indent=2)
                      + '\n').encode('utf-8')
    records = json.dumps(assets, ensure_ascii=False,
                         separators=(',', ':')).encode('utf-8')
    sw_text = (b"/* fake sw */\n"
               b"'use strict';\n"
               b"const VERSION = '" + BUILD_ID.encode('ascii') + b"';\n"
               b"const PREFIX = '" + SW_PREFIX.encode('ascii') + b"';\n"
               b"const CACHE = PREFIX + VERSION;\n"
               b"const RECORDS = " + records + b";\n"
               b"const BASE = new URL('./', self.location.href);\n"
               b"const COMPLETE = new URL('working-test/.complete-' + "
               b"VERSION, BASE).href;\n")
    version_bytes = ('{"version":"%s","build":"%s"}\n'
                     % (VERSION, BUILD_ID)).encode('utf-8')
    return files, manifest_bytes, sw_text, version_bytes


def _baseline_files(files, manifest_bytes, sw_text, version_bytes):
    result = dict(files)
    result[MANIFEST_PATH] = manifest_bytes
    result[SW_PATH] = sw_text
    result[VERSION_PATH] = version_bytes
    return result


def _json_edit(raw, edit):
    data = json.loads(raw.decode('utf-8'))
    edit(data)
    return (json.dumps(data, ensure_ascii=False, indent=2) + '\n').encode(
        'utf-8')


def _asset_index(data, url):
    for index, item in enumerate(data['assets']):
        if item['url'] == url:
            return index
    raise KeyError(url)


def _cases():
    damage = 'working-test/tabel-v2/file-000.mjs'
    build_asset = './%smod-000.js' % BUILD_DIR

    def noop(files, manifest, sw, version, tree):
        return files, manifest, sw, version, tree

    def drop_blob(files, manifest, sw, version, tree):
        files.pop(damage)
        return files, manifest, sw, version, tree

    def tamper_blob(files, manifest, sw, version, tree):
        files[damage] = b'/* switched */\n'
        return files, manifest, sw, version, tree

    def wrong_manifest_build(files, manifest, sw, version, tree):
        manifest = _json_edit(manifest,
                              lambda data: data.update(version='0' * 16))
        return files, manifest, sw, version, tree

    def wrong_channel(files, manifest, sw, version, tree):
        manifest = _json_edit(manifest,
                              lambda data: data.update(channel='working-x'))
        return files, manifest, sw, version, tree

    def short_baseline(files, manifest, sw, version, tree):
        manifest = _json_edit(manifest,
                              lambda data: data.update(baseline_commit='ff4e'))
        return files, manifest, sw, version, tree

    def extra_manifest_field(files, manifest, sw, version, tree):
        manifest = _json_edit(manifest,
                              lambda data: data.update(note='лишнее'))
        return files, manifest, sw, version, tree

    def assets_not_list(files, manifest, sw, version, tree):
        manifest = _json_edit(manifest,
                              lambda data: data.update(assets={}))
        return files, manifest, sw, version, tree

    def missing_asset(files, manifest, sw, version, tree):
        def edit(data):
            data['assets'] = data['assets'][:-1]
        return files, _json_edit(manifest, edit), sw, version, tree

    def duplicate_asset(files, manifest, sw, version, tree):
        def edit(data):
            data['assets'][-1] = dict(data['assets'][0])
        return files, _json_edit(manifest, edit), sw, version, tree

    def asset_extra_field(files, manifest, sw, version, tree):
        def edit(data):
            data['assets'][0]['note'] = 'лишнее'
        return files, _json_edit(manifest, edit), sw, version, tree

    def asset_upper_sha(files, manifest, sw, version, tree):
        def edit(data):
            data['assets'][0]['sha256'] = data['assets'][0]['sha256'].upper()
        return files, _json_edit(manifest, edit), sw, version, tree

    def asset_short_sha(files, manifest, sw, version, tree):
        def edit(data):
            data['assets'][0]['sha256'] = data['assets'][0]['sha256'][:32]
        return files, _json_edit(manifest, edit), sw, version, tree

    def path_case(label, url):
        def mutate(files, manifest, sw, version, tree):
            def edit(data):
                data['assets'][0]['url'] = url
            return files, _json_edit(manifest, edit), sw, version, tree
        return ('путь: %s' % label, mutate, False, 'манифест: ресурс №1')

    def version_extra_field(files, manifest, sw, version, tree):
        version = b'{"version":"1.17.106","build":"' + \
            BUILD_ID.encode('ascii') + b'","note":1}\n'
        return files, manifest, sw, version, tree

    def version_wrong(files, manifest, sw, version, tree):
        version = b'{"version":"1.17.105","build":"' + \
            BUILD_ID.encode('ascii') + b'"}\n'
        return files, manifest, sw, version, tree

    def version_missing_key(files, manifest, sw, version, tree):
        version = b'{"version":"1.17.106"}\n'
        return files, manifest, sw, version, tree

    def sw_edit(old, new):
        def mutate(files, manifest, sw, version, tree):
            if old not in sw:
                raise AssertionError('нет фрагмента SW: %r' % old)
            return (files, manifest, sw.replace(old, new, 1), version, tree)
        return mutate

    def tree_extra(files, manifest, sw, version, tree):
        return (files, manifest, sw, version,
                tree + [BUILD_DIR + 'evil.js'])

    def tree_missing(files, manifest, sw, version, tree):
        return files, manifest, sw, version, tree[:-1]

    def tree_outside_ok(files, manifest, sw, version, tree):
        return (files, manifest, sw, version,
                tree + ['working-test/source/legacy.js'])

    def foreign_build_asset(files, manifest, sw, version, tree):
        def edit(data):
            data['assets'][-1]['url'] = ('./working-test/build/'
                                         '046f0bc4cd6c1aee/old.js')
        return files, _json_edit(manifest, edit), sw, version, tree

    def everything_missing(files, manifest, sw, version, tree):
        return {}, manifest, sw, version, tree

    def not_bytes(files, manifest, sw, version, tree):
        files[damage] = '/* text */'
        return files, manifest, sw, version, tree

    cases = [
        ('подмена байтов ресурса', tamper_blob, False, 'SHA-256'),
        ('нет ресурса в базе объектов', drop_blob, False, 'нет объекта'),
        ('чужая версия в манифесте', wrong_manifest_build, False, 'build'),
        ('чужой канал', wrong_channel, False, 'канал'),
        ('короткий baseline_commit', short_baseline, False,
         'baseline_commit'),
        ('лишнее поле манифеста', extra_manifest_field, False, 'поля'),
        ('assets не список', assets_not_list, False, 'assets'),
        ('160 ресурсов вместо 161', missing_asset, False, '161'),
        ('повтор пути в манифесте', duplicate_asset, False, 'повторён'),
        ('лишнее поле ресурса', asset_extra_field, False, 'поля'),
        ('sha256 заглавными', asset_upper_sha, False, 'sha256'),
        ('короткий sha256', asset_short_sha, False, 'sha256'),
        path_case('без ./', 'working-test/tabel-v2/file-000.mjs'),
        path_case('абсолютный', '/working-test/tabel-v2/file-000.mjs'),
        path_case('двойной слеш', './working-test//file.mjs'),
        path_case('сегмент ..', './working-test/../version.json'),
        path_case('сегмент .', './working-test/./file.mjs'),
        path_case('параметр', './working-test/file.mjs?x=1'),
        path_case('якорь', './working-test/file.mjs#x'),
        path_case('процент', './working-test/file%20.mjs'),
        path_case('конец слешем', './working-test/file.mjs/'),
        path_case('служебный version.json', './version.json'),
        path_case('служебный sw-working-test.js', './sw-working-test.js'),
        ('лишнее поле version.json', version_extra_field, False, 'поля'),
        ('чужая версия version.json', version_wrong, False, '1.17.106'),
        ('version.json без build', version_missing_key, False, 'поля'),
        ('SW: чужая VERSION',
         sw_edit(b"const VERSION = '" + BUILD_ID.encode('ascii') + b"';",
                 b"const VERSION = '0011223344556677';"), False, 'VERSION'),
        ('SW: чужой PREFIX',
         sw_edit(b"const PREFIX = '" + SW_PREFIX.encode('ascii') + b"';",
                 b"const PREFIX = 'old-';"), False, 'PREFIX'),
        ('SW: два RECORDS', sw_edit(b'const RECORDS = [',
                                    b'const RECORDS = [];\nconst RECORDS = ['),
         False, 'RECORDS'),
        ('SW: записи не совпали с манифестом',
         lambda files, manifest, sw, version, tree: (
             files, manifest,
             sw.replace(b'"sha256":"', b'"sha256":"0', 1), version, tree),
         False, 'не совпала'),
        ('SW: лишняя запись',
         sw_edit(b'];\nconst BASE',
                 b',{"url":"./working-test/x.js","sha256":"' + b'a' * 64 +
                 b'"}];\nconst BASE'), False, 'записей'),
        ('SW: чужой COMPLETE-путь',
         sw_edit(b"new URL('working-test/.complete-'",
                 b"new URL('wrong/.complete-'"), False, 'COMPLETE'),
        ('SW: нет COMPLETE-маркера',
         lambda files, manifest, sw, version, tree: (
             files, manifest,
             b'\n'.join(line for line in sw.split(b'\n')
                        if b'COMPLETE' not in line), version, tree),
         False, 'COMPLETE'),
        ('ресурс чужой сборки', foreign_build_asset, False, 'чужой сборки'),
        ('лишний файл сборки в дереве', tree_extra, False, 'лишний файл'),
        ('нет файла сборки в дереве', tree_missing, False, 'нет в дереве'),
        ('посторонний путь вне сборки не мешает', tree_outside_ok, True, None),
        ('пустая база объектов', everything_missing, False, 'нет объекта'),
        ('подделка отдала не байты', not_bytes, False, 'не байты'),
    ]
    return cases


def _cli_cases():
    """Постоянные регрессии разбора флагов: смешанные, лишние и повторные."""
    return [
        (['--root', '--check-baseline', '.'], False, None, None, False),
        (['--check-baseline', '--root'], False, None, None, False),
        (['--check-baseline', '--root', '--resources'], False, None, None,
         False),
        (['--check-baseline', '--root', ''], False, None, None, False),
        (['--check-baseline', '--root', '.', '--root', '/tmp'], False, None,
         None, False),
        (['--check-baseline', '--check-baseline'], False, None, None, False),
        (['--check-baseline', '--resources', '--resources'], False, None,
         None, False),
        (['--check-baseline', '--bogus'], False, None, None, False),
        (['--check-baseline', '.'], False, None, None, False),
        (['--resources'], False, None, None, False),
        ([], False, None, None, False),
        (['--self-test', '--check-baseline'], False, None, None, False),
        (['--check-baseline', '--self-test'], False, None, None, False),
        (['--self-test', '--root', '.'], False, None, None, False),
        (['--self-test', '--self-test'], False, None, None, False),
        (['--self-test'], True, 'self-test', None, False),
        (['--check-baseline'], True, 'check', None, False),
        (['--check-baseline', '--resources'], True, 'check', None, True),
        (['--root', '.', '--check-baseline'], True, 'check', '.', False),
        (['--check-baseline', '--resources', '--root', '/tmp/x'], True,
         'check', '/tmp/x', True),
    ]


def parse_args(argv):
    """Строгий разбор аргументов без побочных действий.

    Флаг не может быть значением ``--root``, режим ``--self-test`` не
    смешивается с другими флагами, повторы запрещены. Ошибка разбора — это
    отказ до любых проверок и до git.
    """
    argv = list(argv)
    if '--self-test' in argv:
        if len(argv) != 1:
            return {'ok': False,
                    'message': '--self-test запускается только отдельно, '
                               'без других флагов'}
        return {'ok': True, 'mode': 'self-test', 'root': None,
                'resources': False}
    mode = 0
    root = None
    resources = False
    index = 0
    while index < len(argv):
        argument = argv[index]
        if argument == '--check-baseline':
            mode += 1
            if mode > 1:
                return {'ok': False,
                        'message': '--check-baseline указан повторно'}
        elif argument == '--root':
            if root is not None:
                return {'ok': False, 'message': '--root указан повторно'}
            if index + 1 >= len(argv) or not argv[index + 1] \
                    or argv[index + 1].startswith('--'):
                return {'ok': False,
                        'message': '--root без каталога или со флагом'}
            index += 1
            root = argv[index]
        elif argument == '--resources':
            if resources:
                return {'ok': False,
                        'message': '--resources указан повторно'}
            resources = True
        else:
            return {'ok': False,
                    'message': 'лишний аргумент: %s' % argument}
        index += 1
    if mode != 1:
        return {'ok': False, 'message': USAGE}
    return {'ok': True, 'mode': 'check', 'root': root,
            'resources': resources}


def main(argv):
    parsed = parse_args(argv)
    if not parsed['ok']:
        print(parsed['message'])
        return 2
    if parsed['mode'] == 'self-test':
        return _self_test()
    root = parsed['root']
    if root is None:
        root = os.path.dirname(os.path.dirname(os.path.dirname(
            os.path.abspath(__file__))))
    show_resources = parsed['resources']
    reader = GitObjectReader(root)
    try:
        if not reader.has_commit():
            print('коммит %s не найден локально — история неполная'
                  % COMMIT)
            return 1
        verdict = verify_release(reader, tree_paths=reader.build_tree())
    except MissingObject as error:
        print('неполная локальная история: %s' % error)
        return 1
    except (OSError, RuntimeError) as error:
        print('git недоступен: %s' % error)
        return 2
    output = dict(verdict)
    if not show_resources:
        output.pop('resources', None)
        output.pop('extras', None)
    print(json.dumps(output, ensure_ascii=False, indent=2))
    return 0 if verdict['ok'] else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))