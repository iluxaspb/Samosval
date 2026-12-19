#!/usr/bin/env python3
"""№49: самопроверка переноса браузерного обрыва 106→107 (только в памяти).

Что проверяется без браузера
----------------------------
1. Шлюз ``update-break-kits.py`` на подделках комплекта 106: исправная
   подделка принимается, а испорченная (чужая сборка, чужой ``VERSION``
   воркера, чужой build id страницы, неверное число ресурсов, путь без ``./``,
   повтор пути, нет файла) — отклоняется с ненулевым кодом.
2. Загрузчик комплектов ``load_ci_sets`` перенесённого сценария на подделках:
   правильная пара принимается, а прежняя сборка ``c3bb9118f4f6e033``, равные
   сборки, чужое ожидание, чужой канал и подменённый байт — отклоняются.
   Никакой браузер, сервер и сеть для этого не нужны.
3. Файлы переноса не ослаблены: ``qa49_origin.py`` и ``qa49_netphase.py``
   совпадают по SHA-256 с проверенными, в сценарии нет ``--no-sandbox``,
   ``--disable-gpu``, ``gpu_browser``, NetLog, личных путей и каталогов
   ``/tmp/opencode``; остались строгая проверка консоли, песочница,
   сверка журнала с диском и коды возврата ``qa49_netphase``.
4. Обязательный workflow действительно запускает этот сценарий: задача
   ``update-break-106-107`` есть и не зависит от ``browser-acceptance``, берёт
   106 через ``git archive a5014888…``, не собирает комплекты, не отключает
   песочницу и не выгружает диагностические артефакты; строка 60 не тронута.
5. Безопасная диагностика отказа: ``update-break-diagnostics.py`` на подделках
   итога различает запуск, песочницу, фазу сети, сверку журнала, провал
   проверок и ненулевой итог; печатает только закрытый словарь и счётчики,
   никогда — сырые строки, и всегда возвращает 0. Порядковый номер первого
   провала берётся из фактического списка проверок числом, без имён и данных;
   при отсутствии списка, повреждённой структуре или расхождении с числом
   провалов печатается 0 — «номер не установлен либо провалов нет».

Коды возврата: 0 — все контроли прошли, 1 — есть провал, 2 — аргументы.
Скрипт ничего не пишет в репозиторий: подделки живут во временном каталоге,
который удаляется вместе с ним же.
"""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import importlib.util
import io
import json
import os
import re
import sys
import tempfile
import threading
import time
import types

HERE = os.path.dirname(os.path.abspath(__file__))
ORIGIN_SHA = 'c3b53f6a762306edfefdf28893907e2aeb54c78844bb4692129073221d6dcabc'
NETPHASE_SHA = 'd22ea5f73a8a12793b60aecc7b1a58bc44d67f13df0f788f109f1962510543f9'
BUILD_106 = 'e18b04055455bf0a'
BUILD_107 = 'b28aa8235380ffac'
OLD_BUILD = 'c3bb9118f4f6e033'
# Снятые с проверки сборки: в поставке их уже нет, как ожидание они не
# принимаются ни шлюзом, ни загрузчиком сценария. PREV_BUILD — кандидат
# аудита 106, RETIRED_BUILD — поставка, снятая после №40.
PREV_BUILD = 'a3c9d90fd513cbe9'
RETIRED_BUILD = '53c27032366bb3e3'
COMMIT = 'a50148887382a0bc4cb1d78840f05e872b18fa0f'
SELFTEST_LINE = '        run: python3 -B tests/global/update_break_evidence.py --self-test'


class Controls:
    def __init__(self):
        self.total = 0
        self.failed = 0

    def check(self, ok, name, detail=''):
        self.total += 1
        if not ok:
            self.failed += 1
        print(('  ok   ' if ok else '  FAIL ') + name
              + ((' — ' + str(detail)) if (detail and not ok) else ''))
        return bool(ok)


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for block in iter(lambda: handle.read(65536), b''):
            digest.update(block)
    return digest.hexdigest()


def write_kit(root, build, channel, version='1.17.107', asset_data=b'export const x = 1;\n',
              sw_version=None, index_build=None, assets_count=None, asset_url='./working-test/app.js',
              duplicate=False, asset_sha=None):
    """Поддельный комплект на диске. Возвращает каталог."""
    os.makedirs(os.path.join(root, 'working-test'), exist_ok=True)
    asset_bytes = asset_data
    if asset_sha == 'wrong':
        asset_sha = '0' * 64
    elif asset_sha is None:
        asset_sha = hashlib.sha256(asset_bytes).hexdigest()
    with open(os.path.join(root, 'version.json'), 'w', encoding='utf-8') as handle:
        json.dump({'version': version, 'build': build}, handle)
    with open(os.path.join(root, 'working-test', 'app.js'), 'wb') as handle:
        handle.write(asset_bytes)
    records = [{'url': asset_url, 'sha256': asset_sha}]
    if duplicate:
        records.append({'url': asset_url, 'sha256': asset_sha})
    if assets_count is not None:
        while len(records) < assets_count:
            name = 'p%d.js' % len(records)
            payload = ('export const p%d = 1;\n' % len(records)).encode()
            with open(os.path.join(root, 'working-test', name), 'wb') as handle:
                handle.write(payload)
            records.append({'url': './working-test/' + name,
                            'sha256': hashlib.sha256(payload).hexdigest()})
    manifest = {
        'version': build,
        'channel': channel,
        'baseline_commit': 'a' * 40,
        'assets': records,
    }
    with open(os.path.join(root, 'working-test', 'build-manifest.json'), 'w',
              encoding='utf-8') as handle:
        json.dump(manifest, handle)
    sw_build = sw_version or build
    with open(os.path.join(root, 'sw-working-test.js'), 'w', encoding='utf-8') as handle:
        handle.write("const VERSION = '%s';\nconst PREFIX = 'p-';\nconst RECORDS = [];\n"
                     % sw_build)
    page_build = index_build or build
    with open(os.path.join(root, 'index-working-test.html'), 'w', encoding='utf-8') as handle:
        handle.write('<meta name="working-test-build" content="%s">\n'
                     '<script type="module" src="./working-test/build/%s/core.js"></script>\n'
                     % (page_build, page_build))
    return root


def run_kits(module, root):
    """check_kit() шлюза для комплекта 106, без подпроцесса."""
    return module.check_kit(root, BUILD_106, '1.17.106', 'working-1.17.106', 161)


def load_module(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module



def code_only(text):
    """Исполняемый код без комментариев и докстроки модуля."""
    import ast
    import io
    import tokenize
    tree = ast.parse(text)
    doc = ast.get_docstring(tree, clean=False)
    if doc:
        node = tree.body[0]
        lines = text.split('\n')
        for index in range(node.lineno - 1, node.end_lineno):
            lines[index] = ''
        text = '\n'.join(lines)
    out = []
    for token in tokenize.generate_tokens(io.StringIO(text).readline):
        if token.type in (tokenize.COMMENT, tokenize.NL, tokenize.NEWLINE):
            continue
        out.append(token.string)
    return '\n'.join(out)


def options(root106, root107, expect106=BUILD_106, expect107=None):
    return types.SimpleNamespace(
        root106=root106,
        manifest106=os.path.join(root106, 'working-test', 'build-manifest.json'),
        root107=root107,
        manifest107=os.path.join(root107, 'working-test', 'build-manifest.json'),
        expect_build106=expect106,
        expect_build107=expect107,
    )


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description='№49: самопроверка обрыва 106→107 (в памяти)')
    parser.add_argument('--repo-root', default=os.path.dirname(os.path.dirname(HERE)),
                        help='корень репозитория (по умолчанию два уровня выше tests/global)')
    args = parser.parse_args(argv)
    repo = os.path.abspath(args.repo_root)
    scenario_path = os.path.join(HERE, 'update-break-106-107-browser.py')
    workflow_path = os.path.join(repo, '.github', 'workflows',
                                 'working-test-browser-acceptance.yml')
    controls = Controls()

    for path in (scenario_path, workflow_path,
                 os.path.join(HERE, 'update-break-kits.py'),
                 os.path.join(HERE, 'qa49_origin.py'),
                 os.path.join(HERE, 'qa49_netphase.py')):
        if not os.path.isfile(path):
            print('нет файла: ' + path)
            return 2

    kits = load_module(os.path.join(HERE, 'update-break-kits.py'), 'ub_kits')
    scenario = load_module(scenario_path, 'ub_scenario')

    print('0. Привязка независимого ожидания к поставке в репозитории')
    # Ожидание сборки объявлено в шлюзе (BUILD_HISTORY) и НЕ читается из
    # проверяемого артефакта. Здесь оно сверяется с настоящей поставкой этого
    # checkout: версия берётся из version.json (её объявляет собранная
    # страница), а сборка — из независимого списка по этой версии. Поэтому
    # штатная следующая версия проходит проверку без правки этих строк:
    # достаточно новой записи в BUILD_HISTORY. Жёстко закреплены только
    # проверенные 106 и 107, а отсутствие записи для версии поставки обязано
    # быть отказом, а не пропуском.
    with open(os.path.join(repo, 'version.json'), encoding='utf-8') as handle:
        delivery = json.load(handle)
    delivery_version = str(delivery.get('version') or '')
    delivery_build = str(delivery.get('build') or '')
    declared = kits.declared_build(delivery_version)
    controls.check(kits.declared_build('1.17.106') == BUILD_106,
                   'жёстко закреплена сборка 106',
                   (kits.declared_build('1.17.106'), BUILD_106))
    controls.check(kits.declared_build('1.17.107') == BUILD_107,
                   'жёстко закреплена сборка 107',
                   (kits.declared_build('1.17.107'), BUILD_107))
    controls.check(BUILD_107 not in (PREV_BUILD, OLD_BUILD, RETIRED_BUILD),
                   'закреплённая 107 не равна ни одной снятой сборке',
                   (BUILD_107, PREV_BUILD, OLD_BUILD, RETIRED_BUILD))
    controls.check(declared is not None,
                   'для версии поставки %s объявлено независимое ожидание'
                   % delivery_version,
                   'допишите строку в BUILD_HISTORY')
    controls.check(declared == delivery_build,
                   'поставка собрана объявленной сборкой, а не той, что записана в ней',
                   (declared, delivery_build))
    controls.check(bool(delivery_build) and delivery_build not in kits.REFUSED_BUILDS,
                   'сборка поставки не снята и не содержит прежнего дефекта',
                   delivery_build)
    expected = declared or delivery_build
    real_problems = (kits.check_kit(repo, declared) if declared
                     else ['ожидание для версии %s не объявлено' % delivery_version])
    controls.check(declared is not None and real_problems == [],
                   'настоящая поставка проходит шлюз по объявленному ожиданию',
                   real_problems[:3])
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        code = kits.main(['--print-build107', '--kit107', repo])
    controls.check(code == 0 and out.getvalue().strip() == expected,
                   '--print-build107 печатает объявленное ожидание, а не сборку '
                   'из version.json', (code, out.getvalue().strip(), expected))
    controls.check(kits.check_kit(repo, PREV_BUILD) != [],
                   'снятый кандидат как ожидание не принимается', PREV_BUILD)
    controls.check(kits.check_kit(repo, RETIRED_BUILD) != [],
                   'снятая после №40 сборка как ожидание не принимается',
                   RETIRED_BUILD)
    controls.check(set(kits.REFUSED_BUILDS) == {OLD_BUILD, PREV_BUILD,
                                                RETIRED_BUILD},
                   'шлюз отказывает всем трём недопустимым сборкам',
                   sorted(kits.REFUSED_BUILDS))
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        code = kits.main(['--kit107', repo, '--expect-build107', PREV_BUILD])
    controls.check(code == 1 and 'не принимается' in out.getvalue(),
                   'снятый кандидат отвергнут прямым отказом, а не совпадением',
                   (code, out.getvalue().strip()[:120]))
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        code = kits.main(['--kit107', repo, '--expect-build107', RETIRED_BUILD])
    controls.check(code == 1 and 'не принимается' in out.getvalue(),
                   'снятая после №40 сборка отвергнута прямым отказом',
                   (code, out.getvalue().strip()[:120]))
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        code = kits.main(['--kit107', repo, '--expect-build107', OLD_BUILD])
    controls.check(code == 1 and 'не принимается' in out.getvalue(),
                   'сборка с дефектом отвергнута прямым отказом, а не совпадением',
                   (code, out.getvalue().strip()[:120]))
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        code = kits.main(['--print-build107', '--kit107', repo,
                          '--expect-build107', PREV_BUILD])
    controls.check(code == 1 and out.getvalue().strip() != PREV_BUILD,
                   'снятый кандидат не печатается как ожидание',
                   (code, out.getvalue().strip()))

    print('0a. Мутации настоящей поставки отвергаются')
    with open(os.path.join(HERE, 'update-break-kits.py'), encoding='utf-8') as handle:
        gate_code = handle.read()
    controls.check('REFUSED_BUILDS' in gate_code and PREV_BUILD in gate_code
                   and RETIRED_BUILD in gate_code,
                   'шлюз сам объявляет обе снятые сборки недопустимыми')

    real = {}
    for rel_path in ('version.json', 'working-test/build-manifest.json',
                     'sw-working-test.js', 'index-working-test.html'):
        with open(os.path.join(repo, rel_path), encoding='utf-8') as handle:
            real[rel_path] = handle.read()

    # Канал в манифесте выводится из версии поставки, поэтому и здесь он не
    # записан числом: иначе мутация канала перестала бы ловиться на 108.
    channel = 'working-' + delivery_version
    with tempfile.TemporaryDirectory(prefix='ub-mut-') as mut_root:
        counter = [0]

        def put_kit(changes):
            """Копия настоящей поставки с подменой; None — подменять нечего."""
            records = dict(real)
            for rel_path, (old, new) in changes.items():
                if old not in records[rel_path]:
                    return None
                records[rel_path] = records[rel_path].replace(old, new)
            root = os.path.join(mut_root, 'm%d' % counter[0])
            counter[0] += 1
            os.makedirs(os.path.join(root, 'working-test'), exist_ok=True)
            for rel_path, text in records.items():
                with open(os.path.join(root, rel_path), 'w', encoding='utf-8') as handle:
                    handle.write(text)
            return root

        intact = put_kit({})
        controls.check(intact is not None and kits.check_kit(intact, expected) == [],
                       'копия настоящей поставки без подмен принимается',
                       kits.check_kit(intact, expected)[:3] if intact else None)
        mutations = [
            ('снятый кандидат в version.json',
             {'version.json': (delivery_build, PREV_BUILD)}),
            ('сборка с дефектом в version.json',
             {'version.json': (delivery_build, OLD_BUILD)}),
            ('снятая после №40 сборка в version.json',
             {'version.json': (delivery_build, RETIRED_BUILD)}),
            ('снятый кандидат в манифесте',
             {'working-test/build-manifest.json': (delivery_build, PREV_BUILD)}),
            ('снятый кандидат в воркере',
             {'sw-working-test.js': (delivery_build, PREV_BUILD)}),
            ('чужая сборка только в VERSION воркера',
             {'sw-working-test.js': ("const VERSION = '%s'" % delivery_build,
                                     "const VERSION = '1111111111111111'")}),
            ('снятый кандидат в meta страницы',
             {'index-working-test.html': (delivery_build, PREV_BUILD)}),
            ('чужая сборка только в meta страницы',
             {'index-working-test.html': ('content="%s"' % delivery_build,
                                          'content="1111111111111111"')}),
            ('чужая сборка в ссылке страницы',
             {'index-working-test.html':
              ('working-test/build/' + delivery_build,
               'working-test/build/' + OLD_BUILD)}),
            ('чужой канал в манифесте',
             {'working-test/build-manifest.json':
              (channel, 'prod-' + delivery_version)}),
            ('версия не совпадает с каналом',
             {'version.json': (delivery_version, '9.9.998')}),
        ]
        for name, changes in mutations:
            root = put_kit(changes)
            if root is None:
                controls.check(False, 'отклонена подмена: ' + name,
                               'подмена не собрана: в поставке нет ожидаемого текста')
                continue
            problems = kits.check_kit(root, expected)
            controls.check(bool(problems), 'отклонена подмена: ' + name, problems[:3])

        # Отсутствие записи — отказ, а не молчаливый пропуск: версия настоящей
        # поставки подменяется на незаведённую, всё остальное остаётся её же.
        unregistered = put_kit({'version.json': (delivery_version, '9.9.999'),
                               'working-test/build-manifest.json':
                               (channel, 'working-9.9.999')})
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = kits.main(['--kit107', unregistered]) if unregistered else None
        controls.check(code == 1 and 'не задано' in out.getvalue(),
                       'незаведённая версия поставки отвергнута с указанием, что дописать',
                       (code, out.getvalue().strip()[:120]))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = (kits.main(['--print-build107', '--kit107', unregistered])
                    if unregistered else None)
        controls.check(code == 1 and 'не задано' in out.getvalue()
                       and not re.fullmatch(r'[0-9a-f]{16}', out.getvalue().strip()),
                       'ожидание незаведённой версии не печатается',
                       (code, out.getvalue().strip()[:120]))

    print('1. Шлюз комплекта 106 на подделках')
    with tempfile.TemporaryDirectory(prefix='ub-kits-') as tmp:
        good = write_kit(os.path.join(tmp, 'good106'), BUILD_106, 'working-1.17.106',
                         version='1.17.106', assets_count=161)
        controls.check(run_kits(kits, good) == [], 'исправная подделка 106 принята')

        cases = [
            ('чужая сборка version.json',
             dict(build=OLD_BUILD, channel='working-1.17.106', version='1.17.106')),
            ('чужой VERSION воркера',
             dict(build=BUILD_106, channel='working-1.17.106', version='1.17.106',
                  sw_version='ffffffffffffffff')),
            ('чужой build id страницы',
             dict(build=BUILD_106, channel='working-1.17.106', version='1.17.106',
                  index_build='1111111111111111')),
            ('неверное число ресурсов',
             dict(build=BUILD_106, channel='working-1.17.106', version='1.17.106',
                  assets_count=160)),
            ('путь без ./',
             dict(build=BUILD_106, channel='working-1.17.106', version='1.17.106',
                  assets_count=161, asset_url='working-test/app.js')),
            ('повтор пути',
             dict(build=BUILD_106, channel='working-1.17.106', version='1.17.106',
                  assets_count=161, duplicate=True)),
            ('чужой канал',
             dict(build=BUILD_106, channel='prod-1.17.106', version='1.17.106',
                  assets_count=161)),
        ]
        for index, (name, kwargs) in enumerate(cases):
            root = write_kit(os.path.join(tmp, 'bad%d' % index), **kwargs)
            controls.check(run_kits(kits, root) != [], 'отклонена подделка: ' + name)

        missing = os.path.join(tmp, 'missing')
        os.makedirs(missing, exist_ok=True)
        controls.check(run_kits(kits, missing) != [], 'отклонён пустой каталог комплекта')

        print('1a. Шлюз кандидата 107 на подделках')
        good107 = write_kit(os.path.join(tmp, 'good107'), BUILD_107, 'working-1.17.107')
        controls.check(kits.check_kit(good107, BUILD_107) == [],
                       'исправная подделка 107 принята')
        old107 = write_kit(os.path.join(tmp, 'old107'), OLD_BUILD, 'working-1.17.107')
        controls.check(kits.check_kit(old107, OLD_BUILD) == [] and
                       kits.check_kit(good107, OLD_BUILD) != [],
                       'чужое ожидание 107 отклонено')
        controls.check(kits.check_kit(good107, '2222222222333344') != [],
                       'несовпадение сборки 107 отклонено')
        chan107 = write_kit(os.path.join(tmp, 'chan107'), BUILD_107, 'prod-1.17.107')
        controls.check(kits.check_kit(chan107, BUILD_107) != [],
                       'чужой канал 107 отклонён')
        prev107 = write_kit(os.path.join(tmp, 'prev107'), PREV_BUILD, 'working-1.17.107')
        controls.check(kits.check_kit(prev107, BUILD_107) != [],
                       'снятый кандидат под видом 107 отклонён',
                       kits.check_kit(prev107, BUILD_107)[:2])
        retired107 = write_kit(os.path.join(tmp, 'retired107'), RETIRED_BUILD,
                               'working-1.17.107')
        controls.check(kits.check_kit(retired107, BUILD_107) != [],
                       'снятая после №40 сборка под видом 107 отклонена',
                       kits.check_kit(retired107, BUILD_107)[:2])

    print('2. Загрузчик комплектов сценария на подделках')
    with tempfile.TemporaryDirectory(prefix='ub-load-') as tmp:
        kit106 = write_kit(os.path.join(tmp, 'k106'), BUILD_106, 'working-1.17.106',
                           version='1.17.106', assets_count=161)
        kit107 = write_kit(os.path.join(tmp, 'k107'), BUILD_107, 'working-1.17.107',
                           version='1.17.107')
        sets = scenario.load_ci_sets(options(kit106, kit107, expect107=BUILD_107))
        controls.check(sets[106].build == BUILD_106 and sets[107].build == BUILD_107,
                       'правильная пара принята и сборки сверены')

        def refused(name, **kwargs):
            expect106 = kwargs.pop('expect106', BUILD_106)
            expect107 = kwargs.pop('expect107', BUILD_107)
            try:
                scenario.load_ci_sets(options(kit106, kit107, expect106, expect107))
            except Exception as error:  # noqa: BLE001 — ждём отказ с причиной
                controls.check(str(error) != '', 'отклонено: ' + name, error)
            else:
                controls.check(False, 'отклонено: ' + name, 'отказа не было')

        refused('прежняя сборка 107', expect107=OLD_BUILD)
        refused('снятый кандидат 107', expect107=PREV_BUILD)
        refused('чужое ожидание 106', expect106='ffffffffffffffff')
        refused('несовпадение ожидания 107', expect107='2222222222333344')

        equal = write_kit(os.path.join(tmp, 'equal'), BUILD_106, 'working-1.17.107',
                          version='1.17.107')
        try:
            scenario.load_ci_sets(options(kit106, equal, expect107=BUILD_106))
        except Exception as error:  # noqa: BLE001
            controls.check('не обновление' in str(error), 'отклонены равные сборки', error)
        else:
            controls.check(False, 'отклонены равные сборки', 'отказа не было')

        tampered = write_kit(os.path.join(tmp, 'tampered'), BUILD_107, 'working-1.17.107')
        with open(os.path.join(tampered, 'working-test', 'app.js'), 'ab') as handle:
            handle.write(b'// tampered\n')
        try:
            scenario.load_ci_sets(options(kit106, tampered, expect107=BUILD_107))
        except Exception as error:  # noqa: BLE001
            controls.check('SHA' in str(error), 'отклонён подменённый байт', error)
        else:
            controls.check(False, 'отклонён подменённый байт', 'отказа не было')

        # Независимое ожидание сборки: список BUILD_HISTORY, а не сам артефакт.
        controls.check(kits.declared_build('1.17.107') == BUILD_107,
                       'для 1.17.107 объявлено независимое ожидание ' + BUILD_107,
                       kits.declared_build('1.17.107'))
        controls.check(kits.declared_build('1.17.999') is None,
                       'для незаведённой версии ожидания нет')
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = kits.main(['--kit107', kit107, '--print-build107'])
        controls.check(code == 0 and out.getvalue().strip() == BUILD_107,
                       '--print-build107 печатает независимое ожидание',
                       (code, out.getvalue().strip()))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = kits.main(['--kit107', kit107])
        controls.check(code == 0 and 'независимое ожидание' in out.getvalue(),
                       'комплект 107 принят по независимому ожиданию без аргумента',
                       (code, out.getvalue()[-80:]))
        liar = write_kit(os.path.join(tmp, 'liar107'), 'ffffffffffffffff', 'working-1.17.107')
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = kits.main(['--kit107', liar])
        controls.check(code == 1, 'подделка 107 не сверяется сама с собой', code)
        unknown = write_kit(os.path.join(tmp, 'unknown107'), BUILD_107, 'working-1.17.999',
                            version='1.17.999')
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = kits.main(['--kit107', unknown])
        controls.check(code == 1 and 'не задано' in out.getvalue(),
                       'незаведённая версия 107 отклонена с указанием, что дописать')

        bad_channel = write_kit(os.path.join(tmp, 'channel'), BUILD_107, 'prod-1.17.107')
        try:
            scenario.load_ci_sets(options(kit106, bad_channel, expect107=BUILD_107))
        except Exception as error:  # noqa: BLE001
            controls.check('канал' in str(error), 'отклонён чужой канал 107', error)
        else:
            controls.check(False, 'отклонён чужой канал 107', 'отказа не было')

    print('3. Файлы переноса не ослаблены')
    with open(scenario_path, encoding='utf-8') as handle:
        text = handle.read()
    scenario_path_text = text
    # Смотрим только исполняемый код: шапка модуля объясняет, что именно не
    # перенесено, и упоминание запрещённого там — это документация, а не
    # использование. Комментарии и докстрока поэтому исключены.
    code = code_only(text)
    for bad, why in (('--disable-gpu', 'нет отключения видеокарты'),
                     ('swiftshader', 'нет программной отрисовки'),
                     ('gpu_browser', 'нет локального GPU-модуля'),
                     ('netlog', 'нет диагностического NetLog'),
                     ('/tmp/opencode', 'нет каталогов /tmp/opencode'),
                     ('/home/', 'нет личных путей'),
                     ('channel=', 'нет частного канала браузера')):
        controls.check(bad not in code.lower(), why,
                       [line for line in code.split('\n') if bad in line.lower()][:2])
    controls.check(code.count('--no-sandbox') == 1
                   and re.search(r"startswith\('--no-sandbox'\)", text) is not None,
                   'нет отключения песочницы (единственное упоминание — запрет)')
    controls.check('chromium_sandbox=True' in text, 'песочница Chromium включена')
    controls.check("sandbox_page.goto('chrome://sandbox'" in text,
                   'песочница подтверждается страницей chrome://sandbox')
    controls.check(text.count('strict_console_check(') >= 3,
                   'строгая проверка консоли осталась и вызывается')
    controls.check('netphase.reconcile(' in text and 'netphase.settle(' in text,
                   'сверка журнала с диском и коды возврата сохранены')
    controls.check('load_ci_sets(options)' in text and 'load_sets' not in text.replace(
        'load_ci_sets', ''),
                   'комплекты берутся только из аргументов')
    controls.check("for name in ('DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY')" in text,
                   'дисплеи по-прежнему запрещены')
    controls.check("'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'" in text,
                   'правила имён сохранены')
    with open(os.path.join(HERE, 'update-break-kits.py'), encoding='utf-8') as handle:
        extra_code = code_only(handle.read())
    controls.check('/tmp/opencode' not in extra_code and 'qa-sw106' not in extra_code
                   and 'qa48-' not in extra_code and '/home/' not in extra_code,
                   'update-break-kits.py: нет частных путей комплектов')
    # Неизменяемый qa49_origin.py содержит личные пути по умолчанию. Проверяем
    # не их отсутствие, а недостижимость: все они лежат внутри load_sets() и
    # main(), которые сценарий не вызывает (загрузчик подменён).
    import ast
    with open(os.path.join(HERE, 'qa49_origin.py'), encoding='utf-8') as handle:
        origin_text = handle.read()
    tree = ast.parse(origin_text)
    allowed = set()
    for node in tree.body:
        if isinstance(node, ast.FunctionDef) and node.name in ('load_sets', 'main'):
            allowed.update(range(node.lineno, node.end_lineno + 1))
    first = tree.body[0]
    if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant):
        # Докстрока — документация, а не вызов: пути в ней не исполняются.
        allowed.update(range(first.lineno, first.end_lineno + 1))
    private_lines = [number for number, line in enumerate(origin_text.split('\n'), start=1)
                     if '/tmp/opencode' in line or 'qa-sw106' in line or 'qa48-' in line]
    controls.check(bool(private_lines) and set(private_lines) <= allowed
                   and 'load_sets' not in code_only(scenario_path_text),
                   'частные пути origin недостижимы: только его load_sets()/main()',
                   private_lines)
    for name, expected in (('qa49_origin.py', ORIGIN_SHA), ('qa49_netphase.py', NETPHASE_SHA)):
        actual = sha256_file(os.path.join(HERE, name))
        controls.check(actual == expected, name + ' совпадает по SHA-256 байт-в-байт',
                       actual)

    print('4. Обязательный workflow')
    with open(workflow_path, encoding='utf-8') as handle:
        lines = handle.read().split('\n')
    numbered = {number: line for number, line in enumerate(lines, start=1)}
    controls.check(numbered.get(60) == SELFTEST_LINE, 'строка 60 не изменена',
                   numbered.get(60))
    workflow = '\n'.join(lines)
    controls.check(re.search(r'^  update-break-106-107:\s*$', workflow, re.M) is not None,
                   'задача update-break-106-107 обязательна')
    controls.check(re.search(r'^  browser-acceptance:\s*$', workflow, re.M) is not None,
                   'задача browser-acceptance тоже остаётся обязательной')
    block = workflow.split('\n  update-break-106-107:', 1)
    block = block[1] if len(block) == 2 else ''
    order = [block.find(name) for name in
             ('Self-test of the ported scenario', 'Install Playwright')]
    checks = [
        ('needs:' not in block and 'browser-acceptance' not in block,
         'задача не зависит от browser-acceptance'),
        ('Candidate identity and old build refusal' in block,
         'у задачи своё опознание кандидата'),
        ('fetch-depth: 0' in block, 'история выгружается полностью'),
        (order[0] >= 0 and order[1] > order[0],
         'самопроверка идёт до установки Playwright', order),
        ("json.load(open(\"version.json\"))" not in block
         and '--print-build107' in block,
         'ожидание 107 не читается из самого version.json'),
        ('BUILD_HISTORY' in open(os.path.join(HERE, 'update-break-kits.py'),
                                 encoding='utf-8').read(),
         'независимый список ожиданий объявлен в шлюзе'),
        ('timeout-minutes:' in block, 'у задачи есть свой предел времени'),
        ('update-break-106-107-browser.py' in block, 'запускается перенесённый сценарий'),
        ('update-break-kits.py' in block, 'комплект 106 проверяется шлюзом'),
        ('update-break-106-107-selftest.py' in block, 'самопроверка входит в workflow'),
        ('tests/global/update_break_evidence.py --self-test' in workflow,
         'прежняя самопроверка анализатора на месте'),
        ('git archive ' + COMMIT in block, 'комплект 106 берётся из git a5014888'),
        ('--expect-build106 e18b04055455bf0a' in block, 'сборка 106 закреплена'),
        ('--chromium' in block, 'браузер передаётся явным путём Playwright'),
        ('playwright install --with-deps chromium' in block,
         'Chromium ставится штатно с песочницей'),
        ('runner.temp' in block, 'итог и комплект живут во временном каталоге раннера'),
        ('--no-sandbox' not in block, 'песочница в задаче не отключена'),
        ('netlog' not in block.lower(), 'диагностический NetLog не выгружается'),
        ('/home/' not in block and '/tmp/opencode' not in block,
         'в задаче нет личных путей'),
        ('if: always()' in block, 'доказательства выгружаются и при провале'),
        ('id: update-break-run' in block, 'у шага обрыва есть id для исхода'),
        ('update-break-diagnostics.py' in block,
         'на отказ печатается безопасная диагностика'),
        ('steps.update-break-run.outcome' in block,
         'диагностика знает исход шага обрыва'),
        ('continue-on-error' not in block,
         'код возврата шага обрыва не подменён'),
    ]
    for item in checks:
        name = item[1]
        controls.check(item[0], name, item[2] if len(item) > 2 else '')
    controls.check('workflow_dispatch:' in workflow and 'push:' in workflow,
                   'обязательный триггер push сохранён')
    # Диагностика стоит после шага обрыва, ничего не запускает и не меняет итог.
    positions = [block.find(name) for name in
                 ('Real update break 106 to 107', 'Update break diagnosis',
                  'Upload evidence')]
    controls.check(all(value >= 0 for value in positions)
                   and positions[0] < positions[1] < positions[2],
                   'диагностика идёт сразу после обрыва и до выгрузки', positions)
    diag = block.split('Update break diagnosis', 1)
    diag = diag[1] if len(diag) == 2 else ''
    diag = diag.split('Upload evidence', 1)[0]
    controls.check('--root106' not in diag and 'update-break-106-107-browser.py' not in diag,
                   'диагностика не запускает сценарий заново')
    controls.check('::' not in diag and 'echo' not in diag,
                   'аннотацию печатает только скрипт, без самодельного echo')
    # Отказ 155420115694: после failed checkout шаг обрыва пропущен, файла
    # tests/global/update-break-diagnostics.py в рабочем каталоге ещё нет,
    # поэтому безусловная диагностика падала на отсутствующем файле. Шаг
    # обязан запускаться при фактическом запуске шага обрыва (успех и провал)
    # и не запускаться при skipped.
    diag_if = ''
    for line in diag.splitlines():
        if line.strip().startswith('if:'):
            diag_if = line.strip()
            break
    controls.check(bool(diag_if) and 'always()' not in diag_if,
                   'диагностика не запускается безусловно', diag_if)
    controls.check("steps.update-break-run.outcome == 'success'" in diag_if
                   and "steps.update-break-run.outcome == 'failure'" in diag_if,
                   'диагностика запускается при успехе и при провале шага', diag_if)

    print('5. Безопасная диагностика отказа на подделках')
    diag_module = load_module(os.path.join(HERE, 'update-break-diagnostics.py'),
                              'ub_diag')
    good_result = {
        'exitCode': 0,
        'netVerdict': 'clean',
        'sandbox': {'problem': '', 'text': 'sandboxed', 'url': ''},
        'checks': {'rows': [{'name': 'a'}, {'name': 'b'}], 'failed': 0},
        'consoleControl': {'attempts': [1, 2, 3]},
        'queue': {'apiAttemptsDuringBreak': 5},
        'journal': {'reconciled': True},
        'net': {'external': []},
    }

    def diag_line(payload, outcome='failure'):
        target = os.path.join(tmpdir, diag_module.RESULT_NAME)
        diag_line.counter += 1
        if os.path.isfile(target):
            os.remove(target)
        if payload is not None:
            with open(target, 'w', encoding='utf-8') as handle:
                if isinstance(payload, str):
                    handle.write(payload)
                else:
                    json.dump(payload, handle)
        return diag_module.format_line(diag_module.diagnose(tmpdir, outcome))

    diag_line.counter = 0
    tmpdir = tempfile.mkdtemp(prefix='ub-diag-')
    try:
        cases = [
            ('успех опознан как ok', good_result, 'success', 'phase=ok', 'kind=none'),
            ('каталог есть, итога нет — упал на старте', None, 'failure',
             'phase=launch', 'kind=started-no-result'),
            ('нечитаемый итог', '{не json', 'failure', 'phase=no-evidence',
             'kind=unreadable'),
            ('не объект', '[1,2,3]', 'failure', 'phase=no-evidence', 'kind=unreadable'),
        ]
        broken = []
        for key, value in (('sandbox', None), ('sandbox', {'problem': 'нет'}),
                           ('sandbox', {'problem': '', 'text': 'no'})):
            copy = json.loads(json.dumps(good_result))
            copy[key] = value
            broken.append(copy)
        for item in broken:
            cases.append(('песочница не подтверждена', item, 'failure', 'phase=sandbox',
                          'kind=sandbox-not-confirmed'))
        netblock = json.loads(json.dumps(good_result))
        netblock.update(netVerdict='dirty', net={'external': [], 'admitted': False})
        cases.append(('сеть: вход не пропущен', netblock, 'failure', 'phase=network',
                      'kind=startup-block'))
        netout = json.loads(json.dumps(good_result))
        netout.update(netVerdict='dirty', net={'external': ['x'], 'admitted': True})
        cases.append(('сеть: внешние записи', netout, 'failure', 'phase=network',
                      'kind=external'))
        journal = json.loads(json.dumps(good_result))
        journal['journal'] = {'reconciled': False}
        cases.append(('журнал не сошёлся', journal, 'failure', 'phase=journal',
                      'kind=journal-mismatch'))
        failed = json.loads(json.dumps(good_result))
        failed['checks']['failed'] = 2
        cases.append(('провал проверок', failed, 'failure', 'phase=checks',
                      'kind=check-failed'))
        none = json.loads(json.dumps(good_result))
        none['checks'] = {'rows': [], 'failed': 0}
        cases.append(('проверок нет', none, 'failure', 'phase=checks', 'kind=no-checks'))
        nonzero = json.loads(json.dumps(good_result))
        nonzero['exitCode'] = 2
        cases.append(('ненулевой код сценария', nonzero, 'failure', 'phase=verdict',
                      'kind=nonzero-exit'))
        for name, payload, outcome, phase, kind in cases:
            line = diag_line(payload, outcome)
            controls.check(phase in line and kind in line, name, line)

        # Отказ запуска различается по каталогу: его нет — сценарий не
        # стартовал (например, ошибка аргументов, код 2 до записи итога);
        # каталог есть, итога нет — стартовал и умер на старте.
        empty_dir = tempfile.mkdtemp(prefix='ub-diag-empty-')
        try:
            line = diag_module.format_line(diag_module.diagnose(empty_dir, 'failure'))
            controls.check('phase=launch' in line and 'kind=started-no-result' in line,
                           'каталог есть, итога нет — упал на старте', line)
        finally:
            os.rmdir(empty_dir)
        line = diag_module.format_line(
            diag_module.diagnose(os.path.join(tmpdir, 'nope'), 'failure'))
        controls.check('phase=launch' in line and 'kind=no-result' in line,
                       'каталога нет — сценарий не запускался', line)

        line = diag_line(good_result, 'success')
        controls.check(line.startswith('::notice::') and line.count('\n') == 0,
                       'успех печатается notice одной строкой', line)
        bad = diag_line(None, 'failure')
        controls.check(bad.startswith('::error::'), 'отказ печатается error', bad)

        # Сырые данные не выходят наружу: ни URL, ни путей, ни SHA, ни текстов,
        # ни имён проверок, ни неизвестных значений.
        leak = json.loads(json.dumps(good_result))
        leak.update(netVerdict='evil https://secret.example/token',
                    exitCode=0)
        leak['sandbox'] = {'problem': '', 'text': 'sandboxed',
                           'url': 'https://secret.example/?q=1'}
        leak['checks'] = {'rows': [{'name': '/home/iluxa/secret'}], 'failed': 1}
        line = diag_line(leak, 'failure')
        for fragment in ('secret', 'http', '/home', 'evil', 'iluxa'):
            controls.check(fragment not in line, 'нет утечки %r в аннотации' % fragment,
                           line)
        controls.check('net=unknown' in line, 'неизвестный вердикт стал unknown', line)
        controls.check('checks=1/1 ' in line, 'счётчики печатаются целыми', line)

        # Счётчики не доверяют чужим типам и не падают на них.
        odd = json.loads(json.dumps(good_result))
        odd['checks'] = {'rows': 'пять', 'failed': True}
        odd['consoleControl'] = {'attempts': 7}
        odd['queue'] = {'apiAttemptsDuringBreak': 'много'}
        odd['journal'] = {'reconciled': 'да'}
        odd['net'] = {'external': 'x'}
        line = diag_line(odd, 'failure')
        controls.check('checks=0/0' in line and 'attempts=0' in line
                       and 'apiAttempts=0' in line and 'external=0' in line
                       and 'journal=different' in line,
                       'чужие типы не считаются и не роняют диагностику', line)

        # Порядковый номер первого провала (отказ 155425794008): из
        # фактического списка проверок берётся ровно число позиции, без имён,
        # путей и содержимого строк. Список — недоверенный ввод.
        print('5a. Порядковый номер первого провала')
        ordered = json.loads(json.dumps(good_result))
        ordered['checks'] = {'rows': [{'ok': True, 'name': '/home/iluxa/a'},
                                      {'ok': True, 'name': '/home/iluxa/b'},
                                      {'ok': False, 'name': '/home/iluxa/secret3'},
                                      {'ok': True, 'name': '/home/iluxa/c'}],
                             'failed': 1}
        line = diag_line(ordered, 'failure')
        controls.check('checks=4/1 first=3 ' in line,
                       'первый провал назван порядковым номером', line)
        for fragment in ('secret3', '/home', 'iluxa'):
            controls.check(fragment not in line,
                           'в номере провала нет данных %r' % fragment, line)

        # Ноль означает «номер не установлен либо провалов нет». Выдумывать
        # позицию нельзя: без списка, при повреждённой структуре и при
        # несовпадении суммы явных ``ok is False`` со счётчиком провалов
        # печатается только 0.
        without_rows = json.loads(json.dumps(good_result))
        without_rows['checks'] = {'failed': 2}
        line = diag_line(without_rows, 'failure')
        controls.check('checks=0/2 first=0 ' in line,
                       'без списка проверок номер не устанавливается', line)

        cleaned = json.loads(json.dumps(good_result))
        cleaned['checks'] = {'rows': [{'ok': True}], 'failed': 0}
        line = diag_line(cleaned, 'success')
        controls.check('first=0' in line, 'без провалов номер равен нулю', line)

        untrusted_rows = json.loads(json.dumps(good_result))
        untrusted_rows['checks'] = {'rows': [{'ok': True}, 'строка', 17,
                                             {'ok': 'да'}], 'failed': 1}
        line = diag_line(untrusted_rows, 'failure')
        controls.check('first=0 ' in line and 'строка' not in line,
                       'повреждённая строка списка: номер не устанавливается, '
                       'данные не печатаются', line)

        wrong_shape = json.loads(json.dumps(good_result))
        wrong_shape['checks'] = {'rows': {'ok': True}, 'failed': 3}
        line = diag_line(wrong_shape, 'failure')
        controls.check('first=0 ' in line and 'phase=checks' in line,
                       'непригодная форма списка: номер не устанавливается', line)

        lying_rows = json.loads(json.dumps(good_result))
        lying_rows['checks'] = {'rows': [{'ok': True}, {'ok': True}], 'failed': 1}
        line = diag_line(lying_rows, 'failure')
        controls.check('first=0 ' in line,
                       'явных провалов меньше счётчика: номер не устанавливается', line)

        extra_rows = json.loads(json.dumps(good_result))
        extra_rows['checks'] = {'rows': [{'ok': False}, {'ok': False}], 'failed': 1}
        line = diag_line(extra_rows, 'failure')
        controls.check('first=0 ' in line,
                       'явных провалов больше счётчика: номер не устанавливается', line)

        # Сверка с локальным отчётом прогона: 159 проверок, все пройдены.
        # Строка 151 искусственно помечена провалом в памяти, файл не меняется.
        report = json.loads(json.dumps(good_result))
        report['checks'] = {'rows': [{'ok': True, 'name': 'n%d' % index}
                                     for index in range(1, 160)], 'failed': 0}
        report['checks']['rows'][150]['ok'] = False
        report['checks']['failed'] = 1
        line = diag_line(report, 'failure')
        controls.check('checks=159/1 first=151 ' in line,
                       'в отчёте на 159 проверок провал строки 151 даёт first=151', line)
        controls.check('n151' not in line and 'ok' not in line,
                       'позиция провала не раскрывает строку отчёта', line)

        # Код возврата диагностики всегда 0, даже при отсутствии каталога.
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = diag_module.main(['--out', os.path.join(tmpdir, 'nope'),
                                     '--outcome', 'failure'])
        controls.check(code == 0 and out.getvalue().startswith('::error::'),
                       'отсутствие каталога итога: код 0 и понятная аннотация',
                       out.getvalue().strip())
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = diag_module.main(['--out', tmpdir, '--outcome', 'чужое'])
        controls.check(code == 0 and 'outcome=unknown' in out.getvalue(),
                       'неизвестный исход стал unknown и код 0', out.getvalue().strip())
    finally:
        import shutil
        shutil.rmtree(tmpdir, ignore_errors=True)

    print('6. Поздние обрывы до снятия проверяются прежними критериями')
    # Пробел строки 1885: снимок hits берётся сразу после попыток воркера, а
    # строка 2160 смотрит строго после break_boundary. Попытка обрыва между
    # снимком и снятием не проверялась ничем. Форма строки взята из реального
    # журнала прогона (seq 296, 315, 342): те же поля и значения.
    def fault_row(seq, **change):
        row = {'seq': seq, 'ts': 1797625840.0 + (seq or 0), 'method': 'GET',
               'path': 'working-test/tabel-v2/material-transfer.mjs',
               'host': '127.0.0.1:39029', 'provenance': 'sw_fetch',
               'dest': 'empty', 'mode': 'cors', 'site': 'same-origin',
               'sw_header': '', 'cache_control': 'no-cache', 'pragma': 'no-cache',
               'referer_present': True, 'proxy': 'absolute', 'generation': 107,
               'fault': 'http503', 'status': 503, 'bytes': 0}
        row.update(change)
        return row

    verify = getattr(scenario, 'fault_hits_problem', None)
    controls.check(callable(verify),
                   'сценарий проверяет все обрывы до снятия, а не только ранние',
                   verify)
    if not callable(verify):
        def verify(hits, boundary):
            return [('нет проверки', 0)]
    early_hits = [fault_row(296), fault_row(315), fault_row(342)]
    controls.check(verify(early_hits, 406) == [],
                   'положительный контроль: исправный круг ранних обрывов принят',
                   verify(early_hits, 406))

    # Полный поздний круг: счёт по 3 сходится, значит поймать обязан
    # построчный критерий, а не счётчик.
    late_hits = early_hits + [fault_row(360), fault_row(375), fault_row(380)]
    controls.check(verify(late_hits, 406) == [],
                   'положительный контроль: полный поздний круг до снятия принят',
                   verify(late_hits, 406))
    for name, change, expected in (
            ('чужой dest', {'dest': 'document'}, "dest='document'"),
            ('чужой proxy', {'proxy': 'direct'}, "proxy='direct'"),
            ('ответ 500', {'status': 500}, 'status=500'),
            ('комплект 106', {'generation': 106}, 'generation=106'),
            ('не запрос воркера', {'provenance': 'page_sub'},
             "provenance='page_sub'")):
        spoiled = [fault_row(360), fault_row(375), fault_row(380, **change)]
        problems = verify(early_hits + spoiled, 406)
        controls.check(problems == [(380, expected)],
                       'отрицательный контроль: поздняя попытка %s отклонена' % name,
                       problems)

    # Запись строго после снятия — не дело этой проверки: её разбирает
    # строка 2160, отдельный контроль. Смешивать границы нельзя.
    after = early_hits + [fault_row(360), fault_row(375), fault_row(380)] + [
        fault_row(420, dest='document', proxy='direct')]
    controls.check(verify(after, 406) == [],
                   'записи после снятия обрыва этой проверкой не считаются',
                   verify(after, 406))

    # Неполный поздний круг — тоже нарушение: воркер обязан исчерпать все три.
    controls.check([row[0] for row in verify(early_hits + [fault_row(360)], 406)]
                   == ['count'],
                   'неполный поздний круг отклонён по счёту',
                   verify(early_hits + [fault_row(360)], 406))
    controls.check(verify([], 406) == [('count', 0)],
                   'пустой набор обрывов не выдаётся за успех',
                   verify([], 406))
    controls.check(verify([fault_row(None)], 406) != [],
                   'запись без seq не теряется молча',
                   verify([fault_row(None)], 406))

    # Граница берётся из РЕАЛЬНОЙ записи recover, а не из заранее
    # прочитанного seq: между чтением и снятием обрыва могла возникнуть
    # поздняя попытка. Проверяется на синтетическом журнале.
    boundary_of = getattr(scenario, 'recover_boundary_from', None)
    controls.check(callable(boundary_of),
                   'сценарий вычисляет границу по записи снятия обрыва',
                   boundary_of)
    if callable(boundary_of):
        journal_rows = [fault_row(400),
                        {'seq': 406, 'mode': 'control', 'action': 'recover',
                         'generation': 107},
                        {'seq': 410, 'provenance': 'sw_fetch'}]
        controls.check(boundary_of(journal_rows) == 406,
                       'граница — seq записи recover, а не прочитанное заранее',
                       boundary_of(journal_rows))
        before = [row for row in journal_rows
                  if (row.get('seq') or 0) <= boundary_of(journal_rows)
                  and row.get('fault')]
        controls.check([row['seq'] for row in before] == [400],
                       'запись после настоящей границы в набор «до снятия» не входит',
                       before)
        try:
            boundary_of([fault_row(400)])
            missing = False
        except Exception:
            missing = True
        controls.check(missing,
                       'отсутствие записи recover не выдаётся за границу',
                       missing)

    # Проверка должна стоять у настоящей границы снятия обрыва: сначала
    # end_break(), затем seq реальной записи recover, и только потом сверка
    # накопленного набора. code_only() отдаёт поток токенов — сравнивается
    # сжатый код.
    scenario_code = ''.join(code_only(scenario_path_text).split())
    order = [scenario_code.find(item) for item in
             ('origin.end_break()',
              'recover_boundary=recover_boundary_from(origin.snapshot())',
              'fault_hits_problem(hits_until_break,recover_boundary)')]
    controls.check(all(position >= 0 for position in order)
                   and order[0] < order[1] < order[2],
                   'в сценарии общий набор обрывов сверяется на настоящей границе',
                   order)

    print('7. Повторная установка после перезагрузки не выдаётся за чистый путь')
    decide = getattr(scenario, 'repeat_install_decision', None)
    wait_fn = getattr(scenario, 'await_repeat_install', None)
    controls.check(callable(decide),
                   'сценарий различает повторную установку и чистый путь', decide)
    controls.check(callable(wait_fn),
                   'сценарий ждёт завершения повторной установки', wait_fn)
    build, op = BUILD_106, 'op_1'
    cache107 = 'samosval-working-test-shell-' + BUILD_107

    def attempt_state(last, installing, cache, **extra):
        states = ['installing'] + ([last] if last != 'installing' else [])
        row = {'registration': True, 'attached': True, 'sawUpdatefound': True,
               'attempt': {'objId': 'w1', 'source': 'updatefound',
                           'states': [{'state': name} for name in states]},
               'lastState': last, 'installing': installing, 'waiting': False,
               'cache107': cache, 'controller': True,
               'activeVersion': build, 'activeComplete': True,
               'pending': {'pending': 1, 'ids': [op]}}
        row.update(extra)
        return row

    if callable(decide):
        # Кадр из реального прогона: сразу после перезагрузки уже идёт
        # повторная установка и неполный кэш 107 на месте. Старая проверка
        # «кэша 107 нет» на этом кадре упала бы.
        transient = attempt_state('installing', True, True)
        controls.check(transient['cache107'] is True,
                       'в кадре гонки неполный кэш 107 действительно виден')
        controls.check(decide(transient, build, op)['action'] == 'wait',
                       'идёт повторная установка — не выдаём за чистый путь',
                       decide(transient, build, op))

        settled = attempt_state('redundant', False, False)
        normal = attempt_state('installing', False, False, attempt=None,
                               lastState=None, sawUpdatefound=False)
        controls.check(decide(settled, build, op)['action'] == 'settled',
                       'redundant без кэша 107 при полном 106 — установка снята',
                       decide(settled, build, op))
        controls.check(decide(normal, build, op)['action'] == 'normal',
                       'без попытки и без кэша 107 — штатный путь',
                       decide(normal, build, op))

        for name, change, expected in (
                ('ожидающий воркер', {'waiting': True}, 'waiting-present'),
                ('контроллер ушёл', {'controller': False}, 'controller-lost'),
                ('активен уже 107', {'activeVersion': BUILD_107}, 'controller-changed'),
                ('потеряна очередь', {'pending': {'pending': 1, 'ids': ['op_2']}},
                 'queue-lost'),
                ('потеряно наблюдение', {'attached': False}, 'observation-lost'),
                ('нет регистрации', {'registration': False}, 'no-registration')):
            got = decide(attempt_state('installing', True, True, **change), build, op)
            controls.check(got['action'] == 'fail' and expected in got['reasons'],
                           'отказ при состоянии «%s»' % name, got)

        # Здесь updatefound НЕ было: идёт установка, которую наблюдатель ещё
        # не связал с объектом. Это живой процесс, поэтому ожидание, а не
        # отказ. Потерю наблюдения (updatefound без объекта) проверяет
        # раздел 11: там решение обязано быть отказом.
        unobserved = attempt_state('installing', True, False, attempt=None,
                                   lastState=None, sawUpdatefound=False)
        controls.check(decide(unobserved, build, op)['action'] == 'wait',
                       'незамеченная установка без кэша — ожидание, а не чистый путь',
                       decide(unobserved, build, op))
        leftover = attempt_state('installing', False, True, attempt=None,
                                 lastState=None, sawUpdatefound=False)
        controls.check(decide(leftover, build, op)['action'] == 'wait',
                       'остаток кэша 107 без объекта установки не выдан за чистый путь',
                       decide(leftover, build, op))

    if callable(wait_fn):
        def settled_state():
            return {'registration': True, 'attached': True, 'sawUpdatefound': True,
                    'attempt': {'objId': 'w1', 'source': 'updatefound',
                                'states': [{'state': 'installing'},
                                           {'state': 'redundant'}]},
                    'lastState': 'redundant', 'installing': False, 'waiting': False,
                    'cache107': False, 'controller': True,
                    'activeVersion': build, 'activeComplete': True,
                    'pending': {'pending': 1, 'ids': [op]}}

        def transient_state():
            return {'registration': True, 'attached': True, 'sawUpdatefound': True,
                    'attempt': {'objId': 'w1', 'source': 'updatefound',
                                'states': [{'state': 'installing'}]},
                    'lastState': 'installing', 'installing': True, 'waiting': False,
                    'cache107': True, 'controller': True,
                    'activeVersion': build, 'activeComplete': True,
                    'pending': {'pending': 1, 'ids': [op]}}

        class FakePage:
            def __init__(self, states):
                self.states = list(states)
                self.calls = 0

            def evaluate(self, script, arg):
                self.calls += 1
                return self.states[min(self.calls - 1, len(self.states) - 1)]

            def wait_for_timeout(self, ms):
                return None

        final = settled_state()
        fake = FakePage([transient_state(), transient_state(), final])
        action, state = wait_fn(fake, {}, 'unit', 'scope', cache107, build, op,
                                time.monotonic() + 5)
        controls.check(action == 'settled' and state is final and fake.calls == 3,
                       'ожидание снимает установку до redundant и чистит кэш',
                       (action, fake.calls))

        fake = FakePage([transient_state()])
        try:
            wait_fn(fake, {}, 'hang', 'scope', cache107, build, op,
                    time.monotonic() - 1)
            hung = False
        except Exception:
            hung = True
        controls.check(hung, 'зависшая установка — отказ по сроку, а не успех', hung)

    print('8. Несколько объектов установки и updatefound без объекта')
    # Ревью P2: наблюдатель ловит объект в обработчике updatefound, но если
    # слот installing к моменту рассылки уже опустел, объект не наш. Раньше
    # такой кадр давал «попытки нет» (normal) — то есть чистый путь без
    # доказательства. И выбор [0] из нескольких объектов мог скрыть новый
    # объект за прежним, уже дошедшим до redundant.
    fresh = {'registration': True, 'attached': True, 'waiting': False,
             'controller': True, 'installing': False, 'cache107': False,
             'activeVersion': BUILD_106, 'activeComplete': True,
             'pending': {'pending': 1, 'ids': ['op_1']}}

    def frame(**change):
        row = dict(fresh)
        row.update(change)
        return row

    if callable(decide):
        got = decide(frame(sawUpdatefound=True, attempt=None, lastState=None),
                     BUILD_106, 'op_1')
        controls.check(got['action'] == 'fail',
                       'updatefound без объекта не выдан за чистый путь', got)
        controls.check('updatefound-unobserved' in got['reasons'],
                       'потеря наблюдения названа причиной отказа', got)

        newest = frame(sawUpdatefound=True, attempt={'objId': 'w1',
                                                     'source': 'updatefound'},
                       lastState='redundant',
                       attempts=[{'objId': 'w1', 'source': 'updatefound',
                                  'lastState': 'redundant'},
                                 {'objId': 'w2', 'source': 'updatefound',
                                  'lastState': 'installing'}])
        got = decide(newest, BUILD_106, 'op_1')
        controls.check(got['action'] == 'wait'
                       and 'awaiting-redundant' in got['reasons'],
                       'новый объект установки не скрыт за первым', got)

        both = frame(sawUpdatefound=True,
                     attempt={'objId': 'w2', 'source': 'updatefound'},
                     lastState='redundant',
                     attempts=[{'objId': 'w1', 'source': 'updatefound',
                                'lastState': 'redundant'},
                               {'objId': 'w2', 'source': 'updatefound',
                                'lastState': 'redundant'}])
        got = decide(both, BUILD_106, 'op_1')
        controls.check(got['action'] == 'settled',
                       'оба объекта установки дошли до redundant — установка снята',
                       got)

        older = frame(sawUpdatefound=True,
                      attempt={'objId': 'w2', 'source': 'updatefound'},
                      lastState='redundant',
                      attempts=[{'objId': 'w1', 'source': 'updatefound',
                                 'lastState': 'installing'},
                                {'objId': 'w2', 'source': 'updatefound',
                                 'lastState': 'redundant'}])
        got = decide(older, BUILD_106, 'op_1')
        controls.check(got['action'] == 'wait'
                       and 'older-attempt-active' in got['reasons'],
                       'незавершённый прежний объект тоже держит ожидание', got)

    print('9. Снятие обрыва не оставляет 503 после recover')
    # Ревью P1: обработчик читает fault под lock, а пишет ответ позже. Между
    # чтением и записью end_break() мог обнулить обрыв, и уже принятый запрос
    # всё равно записал бы 503 после recover. Барьер — busy-соединения origin:
    # end_break() выполняется под тем же conn_lock, которым обработчик
    # отмечает соединение busy.
    settle = getattr(scenario, 'settle_before_recover', None)
    controls.check(callable(settle),
                   'сценарий снимает обрыв только без busy-соединений', settle)
    source_text = open(scenario_path, encoding='utf-8').read()
    controls.check('origin.conn_lock' in source_text
                   and 'origin.conn_cond.wait' in source_text,
                   'барьер опирается на учёт соединений origin', None)

    class FakeOrigin:
        """Origin с теми же conn_lock/conn_cond, что в qa49_origin."""

        def __init__(self):
            self.conn_lock = threading.Condition()
            self.conn_cond = self.conn_lock
            self.active_conns = set()
            self.conn_state = {}
            self.order = []
            self.busy_at_break = None
            self.breaks = 0

        def mark(self, conn, state):
            with self.conn_lock:
                self.conn_state[conn] = state
                self.conn_cond.notify_all()

        def end_break(self):
            # qa49_origin держит conn_lock как Condition (внутри RLock),
            # поэтому владение проверяется её же методом _is_owned.
            held = bool(self.conn_lock._is_owned())
            self.order.append('recover' if held else 'recover-without-lock')
            self.busy_at_break = len([conn for conn in self.active_conns
                                      if self.conn_state.get(conn) == 'busy'])
            self.breaks += 1

    def full_frame(**change):
        row = {'registration': True, 'attached': True, 'sawUpdatefound': True,
               'attempt': {'objId': 'w1', 'source': 'updatefound'},
               'attempts': [{'objId': 'w1', 'source': 'updatefound',
                             'lastState': 'redundant'}],
               'lastState': 'redundant', 'installing': False, 'waiting': False,
               'cache107': False, 'controller': True,
               'controllerIdentity': 'sw1', 'activeIdentity': 'sw1',
               'controllerChanges': 0,
               'activeVersion': BUILD_106, 'activeComplete': True,
               'pending': {'pending': 1, 'ids': ['op_1']}}
        row.update(change)
        return row

    def quick_of(row):
        cut = dict(row)
        cut.pop('activeVersion', None)
        cut.pop('activeComplete', None)
        return cut

    class SettlePage:
        """Кадры сценария: полный снимок (с опросом воркера) и лёгкий."""

        def __init__(self, frames):
            self.frames = list(frames)
            self.index = 0

        def _frame(self):
            row = self.frames[min(self.index, len(self.frames) - 1)]
            self.index += 1
            return row

        def evaluate(self, script, arg):
            row = self._frame()
            return row if 'WORKING_TEST_PWA_STATUS' in script else quick_of(row)

        def wait_for_timeout(self, ms):
            return None

    if callable(settle):
        origin = FakeOrigin()
        origin.active_conns.add('c1')
        origin.conn_state['c1'] = 'busy'

        def request():
            # Запрос уже прочитал fault: его ответ обязан быть записан
            # раньше, чем обрыв снимается.
            time.sleep(0.06)
            origin.order.append('503')
            origin.mark('c1', 'idle')

        thread = threading.Thread(target=request)
        thread.start()
        rows = {}
        action, state = settle(SettlePage([full_frame()]), rows, origin,
                               'unit', 'scope', cache107, BUILD_106, 'op_1',
                               time.monotonic() + 5)
        thread.join(5)
        controls.check(origin.order == ['503', 'recover'],
                       'запрос с уже прочитанным обрывом дописан до recover',
                       origin.order)
        controls.check(origin.busy_at_break == 0,
                       'в миг recover ни одно соединение не занято',
                       origin.busy_at_break)
        controls.check(origin.breaks == 1,
                       'обрыв снимается ровно один раз', origin.breaks)
        controls.check(action == 'settled' and (rows.get('stateBeforeRecover')
                                                or {}).get('installing') is False,
                       'барьер не меняет решение об установке', action)

        origin = FakeOrigin()
        origin.active_conns.add('c2')
        origin.conn_state['c2'] = 'busy'
        try:
            settle(SettlePage([full_frame()]), {}, origin, 'late', 'scope',
                   cache107, BUILD_106, 'op_1', time.monotonic() - 1)
            timed_out = False
        except Exception:
            timed_out = True
        controls.check(timed_out and origin.breaks == 0,
                       'занятое соединение по сроку — отказ без снятия обрыва',
                       (timed_out, origin.breaks))

    print('10. Перед снятием обрыва установка завершена и снимок свежий')
    controls.check(callable(settle),
                   'перед снятием обрыва сценарий ждёт завершения установки',
                   settle)
    controls.check('перед снятием обрыва повторная установка не идёт' in source_text,
                   'перед снятием обрыва проверено installing=False')
    controls.check('перед снятием обрыва неполного кэша 107 нет' in source_text,
                   'перед снятием обрыва проверено отсутствие кэша 107')
    if callable(settle):
        not_ready = full_frame(installing=True, cache107=True,
                               attempt={'objId': 'w1', 'source': 'updatefound'},
                               lastState='installing',
                               attempts=[{'objId': 'w1', 'source': 'updatefound',
                                          'lastState': 'installing'}])
        origin = FakeOrigin()
        rows = {}
        action, state = settle(SettlePage([not_ready, not_ready, full_frame()]),
                               rows, origin, 'pre', 'scope', cache107,
                               BUILD_106, 'op_1', time.monotonic() + 5)
        controls.check(origin.breaks == 1 and action == 'settled',
                       'обрыв снят после завершения повторной установки',
                       (action, origin.breaks))
        controls.check(state.get('installing') is False
                       and state.get('cache107') is False,
                       'снимок перед снятием: установка не идёт и кэша 107 нет',
                       state)
        controls.check((rows.get('stateBeforeRecover') or {}).get('installing') is False
                       and (rows.get('stateBeforeRecover') or {}).get('cache107') is False,
                       'в итог записан снимок непосредственно перед снятием')

        origin = FakeOrigin()
        second = full_frame(installing=True, cache107=True,
                            attempt={'objId': 'w2', 'source': 'updatefound'},
                            lastState='installing',
                            attempts=[{'objId': 'w1', 'source': 'updatefound',
                                       'lastState': 'redundant'},
                                      {'objId': 'w2', 'source': 'updatefound',
                                       'lastState': 'installing'}])
        both_done = full_frame(attempt={'objId': 'w2', 'source': 'updatefound'},
                               lastState='redundant',
                               attempts=[{'objId': 'w1', 'source': 'updatefound',
                                          'lastState': 'redundant'},
                                         {'objId': 'w2', 'source': 'updatefound',
                                          'lastState': 'redundant'}])
        page = SettlePage([full_frame(), second, both_done])
        rows = {}
        action, state = settle(page, rows, origin, 'fresh', 'scope', cache107,
                               BUILD_106, 'op_1', time.monotonic() + 5)
        controls.check(origin.breaks == 1 and page.index >= 4,
                       'начавшаяся установка не пропущена свежим снимком',
                       (origin.breaks, page.index))
        controls.check((rows.get('stateBeforeRecover') or {}).get('installing') is False,
                       'снятие ждёт, пока свежий снимок снова станет чистым')

    print('11. Потеря наблюдения — отказ, а не ложный успех')
    # Ruling: settled-unobserved давал ложный успех. Если updatefound был, а
    # объект не пойман (или прежде виденный объект исчез из снимка), ожидать
    # redundant не у чего и утверждать «попытки не было» нельзя. Обязателен
    # отказ — на обоих путях: в ожидании установки и перед снятием обрыва.
    controls.check('settled-unobserved'
                   not in (getattr(scenario, 'REPEAT_RESOLVED', ()) or ()),
                   'ложный успех «установка не наблюдалась» убран из разрешённых')
    controls.check('unobservedUpdatefound' in source_text,
                   'наблюдатель считает updatefound без пойманного объекта')
    controls.check('(snap && snap.objects) || []' in source_text,
                   'снимок берёт только объекты текущего документа, не carried')
    watch_cls = getattr(scenario, 'RepeatWatch', None)
    controls.check(callable(watch_cls),
                   'сценарий помнит наблюдённые объекты между снимками',
                   watch_cls)

    if callable(decide):
        got = decide(frame(sawUpdatefound=True, attempt=None, lastState=None,
                           updatefoundUnobserved=1), BUILD_106, 'op_1')
        controls.check(got['action'] == 'fail'
                       and 'updatefound-unobserved' in got['reasons'],
                       'updatefound без объекта — отказ даже при чистом кэше', got)
        got = decide(frame(sawUpdatefound=True,
                           attempt={'objId': 'w1', 'source': 'updatefound'},
                           lastState='redundant',
                           attempts=[{'objId': 'w1', 'source': 'updatefound',
                                      'lastState': 'redundant'}],
                           updatefoundUnobserved=2), BUILD_106, 'op_1')
        controls.check(got['action'] == 'fail'
                       and 'updatefound-unobserved' in got['reasons'],
                       'несколько событий без объекта — отказ, старый redundant не спасает',
                       got)
        got = decide(frame(sawUpdatefound=False, attempt=None, lastState=None),
                     BUILD_106, 'op_1')
        controls.check(got['action'] == 'normal',
                       'нормальное отсутствие повтора остаётся штатным путём', got)

    if callable(watch_cls) and callable(decide):
        watch = watch_cls()
        first = frame(sawUpdatefound=True,
                      attempt={'objId': 'w1', 'source': 'updatefound'},
                      lastState='installing',
                      attempts=[{'objId': 'w1', 'source': 'updatefound',
                                 'lastState': 'installing'}])
        decide(first, BUILD_106, 'op_1', watch)
        gone = frame(sawUpdatefound=True,
                     attempt={'objId': 'w2', 'source': 'updatefound'},
                     lastState='redundant',
                     attempts=[{'objId': 'w2', 'source': 'updatefound',
                                'lastState': 'redundant'}])
        got = decide(gone, BUILD_106, 'op_1', watch)
        controls.check(got['action'] == 'fail'
                       and 'object-vanished' in got['reasons'],
                       'исчезнувший незавершённый объект — отказ', got)

    if callable(wait_fn):
        lost = frame(sawUpdatefound=True, attempt=None, lastState=None,
                     updatefoundUnobserved=1)
        try:
            wait_fn(SettlePage([lost]), {}, 'lost', 'scope', cache107,
                    BUILD_106, 'op_1', time.monotonic() + 5)
            raised = False
        except Exception:
            raised = True
        controls.check(raised,
                       'ожидание установки: updatefound без объекта — отказ', raised)

        vanish = SettlePage([frame(sawUpdatefound=True,
                                   attempt={'objId': 'w1', 'source': 'updatefound'},
                                   lastState='installing',
                                   attempts=[{'objId': 'w1', 'source': 'updatefound',
                                              'lastState': 'installing'}]),
                             frame(sawUpdatefound=True,
                                   attempt={'objId': 'w2', 'source': 'updatefound'},
                                   lastState='redundant',
                                   attempts=[{'objId': 'w2', 'source': 'updatefound',
                                              'lastState': 'redundant'}])])
        try:
            wait_fn(vanish, {}, 'vanish', 'scope', cache107, BUILD_106, 'op_1',
                    time.monotonic() + 5)
            raised = False
        except Exception:
            raised = True
        controls.check(raised,
                       'ожидание установки: объект исчез из снимка — отказ', raised)

    if callable(settle):
        origin = FakeOrigin()
        page = SettlePage([full_frame(),
                           full_frame(updatefoundUnobserved=1, attempt=None,
                                      lastState=None, attempts=[])])
        try:
            settle(page, {}, origin, 'lost', 'scope', cache107, BUILD_106, 'op_1',
                   time.monotonic() + 5)
            raised = False
        except Exception:
            raised = True
        controls.check(raised and origin.breaks == 0,
                       'перед снятием: updatefound без объекта — отказ без снятия',
                       (raised, origin.breaks))

        origin = FakeOrigin()
        page = SettlePage([full_frame(),
                           full_frame(sawUpdatefound=True, attempt=None,
                                      lastState=None, attempts=[])])
        try:
            settle(page, {}, origin, 'gone', 'scope', cache107, BUILD_106, 'op_1',
                   time.monotonic() + 5)
            raised = False
        except Exception:
            raised = True
        controls.check(raised and origin.breaks == 0,
                       'перед снятием: объект пропал из свежего снимка — отказ',
                       (raised, origin.breaks))

        origin = FakeOrigin()
        page = SettlePage([full_frame(sawUpdatefound=False, attempt=None,
                                      lastState=None, attempts=[])])
        action, _ = settle(page, {}, origin, 'plain', 'scope', cache107,
                           BUILD_106, 'op_1', time.monotonic() + 5)
        controls.check(action == 'normal' and origin.breaks == 1,
                       'без повтора обрыв снимается штатно', (action, origin.breaks))

    print('12. Граница снятия обрыва — первая рабочая запись, а не служебная')
    # Ревью P3: recover[-1] на полном журнале берёт служебную запись, которую
    # стенд пишет уже после control/stop-done. Границей рабочего обрыва должна
    # быть первая запись снятия ПОСЛЕ control/break и до остановки стенда.
    boundary_of = getattr(scenario, 'recover_boundary_from', None)
    controls.check(callable(boundary_of),
                   'сценарий выводит границу снятия из журнала', boundary_of)

    def control_rows(rows):
        return [{'mode': 'control', 'action': action, 'seq': seq}
                for seq, action in rows]

    # Реальный журнал прогона 84-fix2/run1: рабочий обрыв снят записью 406, а
    # после control/stop-done 550 стенд пишет ещё одну служебную recover 551.
    run1_control = [(1, 'generation'), (2, 'api'), (3, 'start'),
                    (239, 'nas-case'), (240, 'api'), (242, 'api'), (244, 'api'),
                    (248, 'api'), (249, 'api'), (250, 'break'),
                    (406, 'recover'), (407, 'api'), (538, 'api'),
                    (549, 'stop-begin'), (550, 'stop-done'), (551, 'recover')]
    # Реальный журнал прогона 2026-12-19-14c1aeeb: до остановки две записи
    # снятия (498 сразу после обрыва и 551 поздняя) — границей считается первая.
    late_control = [(1, 'generation'), (2, 'api'), (3, 'start'),
                    (239, 'nas-case'), (240, 'api'), (242, 'api'), (244, 'api'),
                    (248, 'api'), (249, 'api'), (250, 'break'),
                    (498, 'recover'), (499, 'api'), (551, 'recover'),
                    (552, 'stop-begin'), (553, 'stop-done')]

    if callable(boundary_of):
        got = boundary_of(control_rows(run1_control))
        controls.check(got == 406,
                       'служебная recover после stop-done не становится границей', got)
        got = boundary_of(control_rows(late_control))
        controls.check(got == 498,
                       'из двух записей до остановки границей считается первая рабочая', got)
        got = boundary_of(control_rows(run1_control[:11]))
        controls.check(got == 406, 'журнал с одной записью снятия даёт её же', got)
        got = boundary_of(control_rows([(1, 'start'), (250, 'break'),
                                        (1810, 'recover')]))
        controls.check(got == 1810, 'граница находится и без остановки стенда', got)

        service_only = control_rows([(3, 'start'), (250, 'break'),
                                     (549, 'stop-begin'), (550, 'stop-done'),
                                     (551, 'recover')])
        try:
            got = boundary_of(service_only)
            raised = False
        except Exception:
            raised = True
        controls.check(raised,
                       'без рабочей записи снятия — отказ, а не служебная граница', got)

        try:
            boundary_of(control_rows([(3, 'start'), (250, 'break')]))
            raised = False
        except Exception:
            raised = True
        controls.check(raised, 'без записи снятия обрыва — отказ', raised)

        try:
            boundary_of(control_rows([(3, 'start'), (250, 'break'),
                                      (549, 'stop-begin'), (550, 'stop-done')]))
            raised = False
        except Exception:
            raised = True
        controls.check(raised,
                       'после stop-done записей снятия нет — отказ, а не пустая граница',
                       raised)

    controls.check("result['recoverBoundary']" in source_text,
                   'граница рабочего обрыва сохраняется в итог прогона')

    print('13. Полный и быстрый снимок — один и тот же контроллер')
    # Ревью P3: merge_active брал activeVersion/activeComplete из полного
    # снимка и не проверял, что между снимками не сменился контроллер. Тогда
    # решение «активен полный 106» опиралось бы на устаревшие данные.
    merge = getattr(scenario, 'merge_active', None)
    controls.check(callable(merge),
                   'слияние снимков проверяет идентичность контроллера', merge)
    quick_js = getattr(scenario, 'JS_REPEAT_QUICK_STATE', '')
    full_js = getattr(scenario, 'JS_REPEAT_INSTALL_STATE', '')
    controls.check('WORKING_TEST_PWA_STATUS' not in quick_js,
                   'быстрый снимок не опрашивает воркер под блокировкой')
    controls.check('controllerIdentity' in quick_js
                   and 'activeIdentity' in quick_js
                   and 'controllerIdentity' in full_js
                   and 'activeIdentity' in full_js,
                   'идентичность контроллера берётся синхронно в обоих снимках')
    controls.check('controllerchange' in getattr(scenario, 'JS_LIFECYCLE_LIB', ''),
                   'наблюдатель считает смену контроллера')
    controls.check('identity' in getattr(scenario, 'JS_LIFECYCLE_LIB', ''),
                   'наблюдатель даёт токен объекта воркера, а не только URL')

    def full_snap(**change):
        row = {'controller': True, 'controllerIdentity': 'sw1',
               'activeIdentity': 'sw1', 'controllerChanges': 0,
               'activeVersion': BUILD_106, 'activeComplete': True}
        row.update(change)
        return row

    def quick_snap(**change):
        row = {'controller': True, 'controllerIdentity': 'sw1',
               'activeIdentity': 'sw1', 'controllerChanges': 0}
        row.update(change)
        return row

    if callable(merge):
        merged = merge(quick_snap(), full_snap())
        controls.check(merged.get('activeVersion') == BUILD_106
                       and merged.get('activeComplete') is True
                       and merged.get('activeIdentity') == 'sw1',
                       'снимки одного контроллера сливаются без потери доказательства',
                       merged)

        for name, change in (('смена контроллера между снимками — отказ',
                              {'controllerIdentity': 'sw2'}),
                             ('смена активного воркера между снимками — отказ',
                              {'activeIdentity': 'sw2'}),
                             ('счётчик смены контроллера расходится — отказ',
                              {'controllerChanges': 1}),
                             ('потеря контроллера между снимками — отказ',
                              {'controller': False})):
            try:
                merge(quick_snap(**change), full_snap())
                raised = False
            except Exception:
                raised = True
            controls.check(raised, name, change)

        # Прежние кадры без полей идентичности не должны ломать слияние: оба
        # снимка не знают идентичности (None), проверять нечего.
        old_quick = {'controller': True}
        old_full = {'controller': True, 'activeVersion': BUILD_106,
                    'activeComplete': True}
        merged = merge(old_quick, old_full)
        controls.check(merged.get('activeVersion') == BUILD_106,
                       'кадр старой формы сливается по прежнему правилу', merged)

    if callable(settle):
        class RacePage:
            """Полный и быстрый снимки расходятся: контроллер сменился."""

            def __init__(self, full, quick):
                self.full = full
                self.quick = quick

            def evaluate(self, script, arg):
                row = self.full if 'WORKING_TEST_PWA_STATUS' in script else self.quick
                return dict(row)

            def wait_for_timeout(self, ms):
                return None

        changed = quick_of(full_frame())
        changed['controllerIdentity'] = 'sw7'
        origin = FakeOrigin()
        try:
            settle(RacePage(full_frame(), changed), {}, origin, 'race', 'scope',
                   cache107, BUILD_106, 'op_1', time.monotonic() + 5)
            raised = False
        except Exception:
            raised = True
        controls.check(raised and origin.breaks == 0,
                       'смена контроллера перед снятием — отказ без снятия обрыва',
                       (raised, origin.breaks))

        origin = FakeOrigin()
        rows = {}
        page = SettlePage([full_frame(), full_frame()])
        action, _ = settle(page, rows, origin, 'proof', 'scope', cache107,
                           BUILD_106, 'op_1', time.monotonic() + 5)
        barrier = rows.get('recoverBarrier') or {}
        controls.check(action in ('normal', 'settled')
                       and barrier.get('controllerIdentity') == 'sw1'
                       and barrier.get('activeIdentity') == 'sw1',
                       'в итог записана идентичность контроллера на снятии',
                       (action, barrier.get('controllerIdentity'),
                        barrier.get('activeIdentity')))

    print('контролей %d, провалов %d' % (controls.total, controls.failed))
    return 0 if controls.failed == 0 else 1


if __name__ == '__main__':
    raise SystemExit(main())