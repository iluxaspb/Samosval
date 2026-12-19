#!/usr/bin/env python3
"""№49: шлюзы комплектов до браузерного прогона обрыва обновления.

Два режима, оба только читают каталог и ничего не собирают.

``--kit106``  Комплект 106 обязан быть выпуском ``1.17.106`` со сборкой
              ``e18b04055455bf0a`` канала ``working-1.17.106``, взятым из
              git-коммита ``a50148887382a0bc4cb1d78840f05e872b18fa0f`` как
              есть: ``version.json``, ``working-test/build-manifest.json``,
              ``sw-working-test.js`` и ``index-working-test.html`` согласованы
              между собой, ресурсов ровно 161, пути однозначны.
``--kit107``  Проверяемый checkout: сборка совпадает с независимым
              ожиданием ``BUILD_HISTORY`` по версии (а не с самим
              ``version.json``), канал равен ``working-<версия>``, ``VERSION``
              воркера и build id страницы равны сборке. Прежняя сборка
              ``c3bb9118f4f6e033`` с дефектом, снятый кандидат
              ``a3c9d90fd513cbe9`` и снятая после №40 сборка
              ``53c27032366bb3e3`` не принимаются как ожидание ни из
              ``BUILD_HISTORY``, ни из ``--expect-build107``.

SHA каждого файла здесь не пересчитывается: это делает ``ArtifactSet`` внутри
сценария и падает при любом расхождении. Шлюз ловит рассогласование опознания
раньше установки Chromium и объясняет причину.

Коды возврата: 0 — комплекты приняты, 1 — не приняты, 2 — аргументы неверны.
"""
from __future__ import annotations

import argparse
import json
import os
import re

BUILD_106 = 'e18b04055455bf0a'
VERSION_106 = '1.17.106'
CHANNEL_106 = 'working-1.17.106'
COMMIT_106 = 'a50148887382a0bc4cb1d78840f05e872b18fa0f'
ASSETS_106 = 161
OLD_BUILD = 'c3bb9118f4f6e033'
PREV_BUILD = 'a3c9d90fd513cbe9'
RETIRED_BUILD = '53c27032366bb3e3'
# Независимое ожидание сборки по версии. Заполняется при выпуске вручную, а
# НЕ читается из проверяемой поставки: иначе сборка сверялась бы сама с собой.
# Строка 1.17.107 — поставка после №40: сборка b28aa8235380ffac от источника
# ce70c8da, перенесённая в f97b2013. Новая версия добавляет сюда одну строку в
# том же коммите, что и version.json; без строки шлюз отказывает с прямым
# указанием, что дописать, и молча ничего не принимает.
BUILD_HISTORY = {
    '1.17.106': BUILD_106,
    '1.17.107': 'b28aa8235380ffac',
}
# Сборки, которые как ожидание не принимаются вовсе. Отказ явный и не зависит
# от содержимого проверяемого каталога: снятый с проверки кандидат не должен
# вернуться в BUILD_HISTORY или в --expect-build107 по недосмотру.
REFUSED_BUILDS = {
    OLD_BUILD: 'прежняя сборка с дефектом',
    PREV_BUILD: 'снятый кандидат аудита 106',
    RETIRED_BUILD: 'сборка, снятая после №40',
}
HEX40 = re.compile(r'^[0-9a-f]{40}$')
HEX64 = re.compile(r'^[0-9a-f]{64}$')
BUILD_LINK = re.compile(r'working-test/build/([0-9a-f]{16})/[A-Za-z0-9._-]+')


def check_kit(root, expect_build, expect_version=None, expect_channel=None,
              expect_assets=None):
    """Все нарушения комплекта; пустой список — комплект принят."""
    problems = []
    if not os.path.isdir(root):
        return ['нет каталога комплекта: %s' % root]
    if os.path.islink(root):
        return ['каталог комплекта — символическая ссылка: %s' % root]
    version_path = os.path.join(root, 'version.json')
    manifest_path = os.path.join(root, 'working-test', 'build-manifest.json')
    sw_path = os.path.join(root, 'sw-working-test.js')
    index_path = os.path.join(root, 'index-working-test.html')
    for path in (version_path, manifest_path, sw_path, index_path):
        if not os.path.isfile(path):
            problems.append('нет обязательного файла: %s' % path)
    if problems:
        return problems

    with open(version_path, encoding='utf-8') as handle:
        try:
            version = json.load(handle)
        except ValueError as error:
            return ['version.json не разобран: %s' % error]
    if sorted(version) != ['build', 'version']:
        problems.append('version.json: лишние или недостающие поля %r' % sorted(version))
    if version.get('build') != expect_build:
        problems.append('version.json: сборка %r, ждём %r'
                        % (version.get('build'), expect_build))
    if expect_version is not None and version.get('version') != expect_version:
        problems.append('version.json: версия %r, ждём %r'
                        % (version.get('version'), expect_version))

    with open(manifest_path, encoding='utf-8') as handle:
        try:
            manifest = json.load(handle)
        except ValueError as error:
            problems.append('манифест не разобран: %s' % error)
            manifest = {}
    if manifest.get('version') != expect_build:
        problems.append('манифест: сборка %r, ждём %r'
                        % (manifest.get('version'), expect_build))
    if expect_channel is not None and manifest.get('channel') != expect_channel:
        problems.append('манифест: канал %r, ждём %r'
                        % (manifest.get('channel'), expect_channel))
    elif expect_channel is None and version.get('version') is not None:
        wanted = 'working-' + str(version.get('version'))
        if manifest.get('channel') != wanted:
            problems.append('манифест: канал %r, ждём %r'
                            % (manifest.get('channel'), wanted))
    if not HEX40.match(str(manifest.get('baseline_commit') or '')):
        problems.append('манифест: baseline_commit не 40 шестнадцатеричных знаков')
    assets = manifest.get('assets')
    if not isinstance(assets, list):
        problems.append('манифест: ресурсы не список')
        assets = []
    elif expect_assets is not None and len(assets) != expect_assets:
        problems.append('манифест: ресурсов %d, ждём %d' % (len(assets), expect_assets))
    elif not assets:
        problems.append('манифест: пустой список ресурсов')
    seen = set()
    for record in assets:
        url = str((record or {}).get('url') or '')
        digest = str((record or {}).get('sha256') or '')
        if not url.startswith('./'):
            problems.append('манифест: url без ./ — %r' % url)
            continue
        rel = url[2:]
        parts = rel.split('/')
        if (not rel or '..' in parts or '.' in parts or '' in parts
                or rel.endswith('/') or '?' in rel or '#' in rel or '%' in rel):
            problems.append('манифест: неоднозначный путь %r' % url)
            continue
        if rel in seen:
            problems.append('манифест: путь повторяется %r' % rel)
        seen.add(rel)
        if not HEX64.match(digest):
            problems.append('манифест: sha256 не 64 знака у %r' % rel)

    with open(sw_path, encoding='utf-8') as handle:
        sw_text = handle.read()
    versions = re.findall(r"const VERSION = '([a-f0-9]{16})';", sw_text)
    if len(versions) != 1:
        problems.append('воркер: объявлений VERSION %d, ждём ровно одно' % len(versions))
    elif versions[0] != expect_build:
        problems.append('воркер: VERSION %r, ждём %r' % (versions[0], expect_build))
    if sw_text.count('const PREFIX = ') != 1:
        problems.append('воркер: объявлений PREFIX не одно')
    if sw_text.count('const RECORDS = ') != 1:
        problems.append('воркер: объявлений RECORDS не одно')

    with open(index_path, encoding='utf-8') as handle:
        index_text = handle.read()
    meta = re.search(r'<meta\s+name="working-test-build"\s+content="([^"]*)"', index_text)
    if not meta:
        problems.append('страница: нет meta working-test-build')
    elif meta.group(1) != expect_build:
        problems.append('страница: build id %r, ждём %r' % (meta.group(1), expect_build))
    linked = set(BUILD_LINK.findall(index_text))
    if not linked:
        problems.append('страница: нет ссылок на каталог сборки')
    elif linked != {expect_build}:
        problems.append('страница: ссылки на чужие сборки %r' % sorted(linked))
    return problems


def declared_build(version):
    """Независимое ожидание сборки для версии; None — строка не заведена."""
    return BUILD_HISTORY.get(str(version))


def checkout_version(root):
    with open(os.path.join(root, 'version.json'), encoding='utf-8') as handle:
        return str(json.load(handle).get('version'))


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description='№49: шлюзы комплектов 106 и 107')
    parser.add_argument('--kit106', default=None, help='каталог комплекта 106 из git a5014888')
    parser.add_argument('--kit107', default=None, help='каталог проверяемого checkout')
    parser.add_argument('--expect-build106', default=BUILD_106,
                        help='ожидаемая сборка 106 (по умолчанию %s)' % BUILD_106)
    parser.add_argument('--expect-build107', default=None,
                        help='ожидаемая сборка 107; без флага берётся из BUILD_HISTORY по версии')
    parser.add_argument('--print-build107', action='store_true',
                        help='только напечатать независимое ожидание сборки для checkout')
    args = parser.parse_args(argv)
    if not args.kit106 and not args.kit107:
        print('нужен хотя бы один из --kit106 / --kit107')
        return 2

    if args.print_build107:
        if not args.kit107:
            print('для --print-build107 нужен --kit107')
            return 2
        version = checkout_version(args.kit107)
        declared = args.expect_build107 or declared_build(version)
        if not declared:
            print('независимое ожидание сборки для версии %s не задано: допишите '
                  'строку в BUILD_HISTORY (tests/global/update-break-kits.py)'
                  % version)
            return 1
        reason = REFUSED_BUILDS.get(declared)
        if reason:
            print('сборка %s как ожидание не принимается — %s' % (declared, reason))
            return 1
        print(declared)
        return 0

    failures = 0
    if args.kit106:
        if args.expect_build106 != BUILD_106:
            print('106 принимается только сборкой %s, получено %r'
                  % (BUILD_106, args.expect_build106))
            return 2
        problems = check_kit(args.kit106, BUILD_106, VERSION_106, CHANNEL_106, ASSETS_106)
        for problem in problems:
            print('106 ОШИБКА: ' + problem)
        if problems:
            failures += len(problems)
        else:
            print('комплект 106: %s / %s / %s, ресурсов %d, коммит %s'
                  % (VERSION_106, BUILD_106, CHANNEL_106, ASSETS_106, COMMIT_106))
    if args.kit107:
        version = checkout_version(args.kit107)
        expected = args.expect_build107 or declared_build(version)
        if not expected:
            print('107: независимое ожидание сборки для версии %s не задано — '
                  'допишите строку в BUILD_HISTORY (tests/global/update-break-kits.py)'
                  % version)
            return 1
        if args.expect_build107:
            print('107: ожидание задано аргументом %s' % expected)
        else:
            print('107: независимое ожидание для версии %s — %s' % (version, expected))
        refused = REFUSED_BUILDS.get(expected)
        if refused:
            print('107: сборка %s как ожидание не принимается — %s'
                  % (expected, refused))
            failures += 1
        else:
            problems = check_kit(args.kit107, expected)
            for problem in problems:
                print('107 ОШИБКА: ' + problem)
            if problems:
                failures += len(problems)
            else:
                print('комплект 107: сборка %s, версия %s, канал рабочий'
                      % (expected, version))
    if failures:
        print('комплекты не приняты, нарушений %d' % failures)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())