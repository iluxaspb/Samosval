#!/usr/bin/env python3
"""Пересобрать рабочую линию (production) из текущего дерева без изменения кода.

Скрипт не компилирует модули: он пересобирает «печать» выпуска — номер версии,
каталог сборки, историю изменений, манифест с SHA-256 и service worker — по
файлам, которые уже лежат в репозитории. Нужен, когда меняется файл вне
`working-test/build/` (например `working-test/src/storage.js`) и кэш service
worker обязан обновиться.

Использование:
  python3 tools/build-production.py --version 1.7.26 \
      --title "Короткое название" --item "Что изменилось" --item "Ещё одно"

Идентификатор сборки — sha256 по содержимому всех ресурсов комплекта (плюс номер
версии), первые 16 hex. Он же попадает в имя каталога, meta, манифест, SW и
version.json, поэтому кэш клиента обновляется ровно тогда, когда меняются файлы.
"""
import argparse
import hashlib
import json
import re
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BUILD = ROOT / 'working-test' / 'build'
MANIFEST = ROOT / 'working-test' / 'build-manifest.json'
INDEX = ROOT / 'index.html'
SW = ROOT / 'sw-working-test.js'
VERSION = ROOT / 'version.json'


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def asset_paths(build_dir):
    """Список ресурсов комплекта: как в текущем манифесте, но с новым build."""
    old = json.loads(MANIFEST.read_text(encoding='utf-8'))
    urls, seen = [], set()
    for item in old['assets']:
        url = item['url']
        url = re.sub(r'^\./working-test/build/[a-f0-9]{16}/', './working-test/build/' + build_dir + '/', url)
        if url in seen:
            raise SystemExit('дубликат ресурса: ' + url)
        seen.add(url)
        urls.append(url)
    return urls


def history_entry(version, date, title, items):
    payload = {
        'version': version,
        'date': date,
        'title': title,
        'items': list(items),
    }
    return json.dumps(payload, ensure_ascii=False, separators=(',', ':'))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--version', required=True)
    ap.add_argument('--date', required=True)
    ap.add_argument('--title', required=True)
    ap.add_argument('--item', action='append', default=[])
    # Пересборка того же номера: версия ещё не опубликована, но её сборка
    # исправлена (например, не хватало CSS-правил). История не дублируется.
    ap.add_argument('--rebuild-same-version', action='store_true')
    args = ap.parse_args()
    if not re.fullmatch(r'\d+\.\d+\.\d+', args.version):
        raise SystemExit('версия должна быть вида 1.7.26')
    if not args.item:
        raise SystemExit('нужен хотя бы один --item: история изменений без записи не выпускается')

    html = INDEX.read_text(encoding='utf-8')
    old_build = re.search(r'<meta name="working-test-build" content="([a-f0-9]{16})">', html).group(1)
    old_version = re.search(r'<meta name="working-test-version" content="([^"]+)">', html).group(1)
    same = old_version == args.version
    if same and not args.rebuild_same_version:
        raise SystemExit('версия уже выпущена: ' + args.version)

    # 1. Новый каталог сборки: копия текущей с обновлённой историей выпусков.
    staging = BUILD / (old_build + '-next')
    if staging.exists():
        shutil.rmtree(staging)
    shutil.copytree(BUILD / old_build, staging)
    history = (staging / 'release-history.js').read_text(encoding='utf-8')
    marker = 'const releases=['
    if history.count(marker) != 1:
        raise SystemExit('release-history.js: не найден единственный список releases')
    if same:
        # Запись этого выпуска уже стоит первой — обновляем её текст, не плодя дубль.
        # Границы записи ищем по балансу фигурных скобок и строк: запись содержит
        # и русские кавычки, и вложенные массивы.
        start = history.index(marker) + len(marker)
        depth, in_str, esc = 0, False, False
        end = None
        for i in range(start, len(history)):
            ch = history[i]
            if in_str:
                if esc:
                    esc = False
                elif ch == '\\':
                    esc = True
                elif ch == '"':
                    in_str = False
                continue
            if ch == '"':
                in_str = True
            elif ch == '{':
                depth += 1
            elif ch == '}':
                depth -= 1
                if depth == 0:
                    end = i + 1
                    break
        if end is None:
            raise SystemExit('release-history.js: не удалось разобрать первую запись выпуска')
        history = history[:start] + history_entry(args.version, args.date, args.title, args.item) + history[end:]
    else:
        history = history.replace(marker, marker + history_entry(args.version, args.date, args.title, args.item) + ',', 1)
    (staging / 'release-history.js').write_text(history, encoding='utf-8')
    release = (staging / 'working-test-release.js').read_text(encoding='utf-8')
    release = re.sub(r"version:'[^']*'", "version:'" + args.version + "'", release, count=1)
    release = re.sub(r"label:'[^']*'", "label:'Рабочая версия " + args.version + "'", release, count=1)
    (staging / 'working-test-release.js').write_text(release, encoding='utf-8')

    # 2. Идентификатор сборки — по содержимому комплекта.
    material = [args.version.encode()]
    for path in sorted(staging.glob('*.js')):
        material.append(path.name.encode() + b'\0' + path.read_bytes())
    for url in asset_paths(old_build):
        if url.startswith('./working-test/build/'):
            continue
        path = ROOT / url[2:]
        material.append(url.encode() + b'\0' + path.read_bytes())
    new_build = hashlib.sha256(b'\0'.join(material)).hexdigest()[:16]
    final = BUILD / new_build
    if final.exists():
        shutil.rmtree(final)
    staging.rename(final)

    # 3. Страница: номер версии, meta, пути к ресурсам сборки.
    html = html.replace('./working-test/build/' + old_build + '/', './working-test/build/' + new_build + '/')
    html = html.replace('content="' + old_build + '"', 'content="' + new_build + '"')
    html = html.replace('Версия: ' + old_version, 'Версия: ' + args.version)
    html = re.sub(r'<meta name="working-test-version" content="[^"]+">',
                  '<meta name="working-test-version" content="' + args.version + '">', html, count=1)
    INDEX.write_text(html, encoding='utf-8')

    # 4. Манифест и service worker: те же ресурсы, новые SHA и номер сборки.
    urls = asset_paths(new_build)
    records = [{'url': url, 'sha256': sha256(ROOT / url[2:])} for url in urls]
    manifest = json.loads(MANIFEST.read_text(encoding='utf-8'))
    manifest['version'] = new_build
    manifest['channel'] = 'production-' + args.version
    manifest['assets'] = records
    MANIFEST.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    sw = SW.read_text(encoding='utf-8')
    sw = re.sub(r"^const VERSION = '[^']+';", "const VERSION = '" + new_build + "';", sw, count=1, flags=re.M)
    sw = re.sub(r'^const RECORDS = .*;$',
                lambda m: 'const RECORDS = ' + json.dumps(records, ensure_ascii=False, separators=(',', ':')) + ';',
                sw, count=1, flags=re.M)
    SW.write_text(sw, encoding='utf-8')
    VERSION.write_text(json.dumps({'version': args.version, 'build': new_build},
                                  ensure_ascii=False, separators=(',', ':')) + '\n', encoding='utf-8')

    print(json.dumps({'version': args.version, 'build': new_build, 'assets': len(records),
                      'replaced': old_build}, ensure_ascii=False))


if __name__ == '__main__':
    main()
