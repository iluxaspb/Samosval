#!/usr/bin/env python3
"""Публикация собранной тестовой линии в iluxaspb/samosval-working-test.

Использование: python3 tools/publish-working-test.py SRC DST VERSION BUILD

SRC — каталог собранной линии (там index-working-test.html, version.json,
working-test/build-manifest.json и working-test/build/<BUILD>/),
DST — клон канала, VERSION и BUILD — ожидаемые значения для сверки.
"""
import json
import shutil
import subprocess
import sys
from pathlib import Path

MAP = {
    # app-map.json входит в build-manifest.json, но лежит вне каталога сборки:
    # без него живая сверка хешей даёт расхождение (выпуск 1.17.32, урок №138).
    'working-test/app-map.json': ['working-test/app-map.json'],
    'index-working-test.html': ['index.html', 'index-working-test.html'],
    'sw-working-test.js': ['sw-working-test.js'],
    'manifest-working-test.webmanifest': ['manifest.webmanifest', 'manifest-working-test.webmanifest'],
    'version.json': ['version.json'],
    'working-test/build-manifest.json': ['working-test/build-manifest.json'],
}
# Каталоги, которые приложение импортирует по адресу во время работы.
# tabel-v2/tabel/vendor забывались, поэтому правки Табеля не доезжали до
# канала (выпуск 1.17.55, жалоба №19).
DIRS = ['working-test/src', 'working-test/icons', 'working-test/synology',
        'working-test/tabel-v2', 'working-test/tabel', 'working-test/vendor']


def run(cmd, cwd):
    result = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True)
    if result.returncode != 0:
        print('ОШИБКА:', ' '.join(cmd))
        print(result.stdout[-2000:])
        print(result.stderr[-2000:])
        raise SystemExit(1)
    return result.stdout


def main():
    src = Path(sys.argv[1]).resolve()
    dst = Path(sys.argv[2]).resolve()
    version = sys.argv[3]
    build = sys.argv[4]

    local_version = json.loads((src / 'version.json').read_text())
    if local_version.get('version') != version or local_version.get('build') != build:
        raise SystemExit('версия/сборка в источнике не совпадает: %r' % (local_version,))
    build_dir = src / 'working-test/build' / build
    if not build_dir.is_dir():
        raise SystemExit('нет каталога сборки: %s' % build_dir)

    # Канал — одноразовый клон: его содержимое целиком воспроизводится из
    # сборки. Если клон отстал от origin (прошлый выпуск шёл из другого клона),
    # push отклоняется как non-fast-forward, и выпуск падает уже после зелёных
    # проверок (выпуск 1.17.76). Поэтому перед копированием подтягиваем
    # свежий origin/main; отставший локальный коммит — это недопубликованный
    # прошлый заход, его безопасно отбросить.
    subprocess.run(['git', 'fetch', 'origin', 'main'], cwd=dst, check=True)
    behind = subprocess.run(['git', 'rev-list', '--count', 'HEAD..origin/main'],
                            cwd=dst, capture_output=True, text=True).stdout.strip()
    if behind and behind != '0':
        print('канал отстал от origin/main на %s коммит(ов) — подтягиваю origin/main' % behind)
        subprocess.run(['git', 'reset', '--hard', 'origin/main'], cwd=dst, check=True)

    for name, targets in MAP.items():
        source = src / name
        if not source.exists():
            raise SystemExit('нет файла: %s' % source)
        for target in targets:
            dest = dst / target
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, dest)

    target_build = dst / 'working-test/build' / build
    if target_build.exists():
        shutil.rmtree(target_build)
    shutil.copytree(build_dir, target_build)

    for directory in DIRS:
        source = src / directory
        if not source.is_dir():
            continue
        subprocess.run(['rsync', '-a', str(source) + '/', str(dst / directory) + '/'], check=True)

    run(['git', 'add', '-A'], dst)
    status = run(['git', 'status', '--porcelain'], dst)
    if not status.strip():
        print('изменений нет: канал уже совпадает')
        return
    message = 'Тестовая %s — build %s' % (version, build)
    run(['git', 'commit', '-m', message], dst)
    run(['git', 'push', 'origin', 'main'], dst)
    print('опубликовано:', message)
    print(status[:2000])


if __name__ == '__main__':
    main()
