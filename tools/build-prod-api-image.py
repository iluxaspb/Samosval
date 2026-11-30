#!/usr/bin/env python3
"""Собрать боевой образ API с журналом изменений и кэшем снимков.

Боевой образ собран не из этого репозитория (см. server/prod-overlay/README.md),
поэтому правки ставятся поверх: новые файлы (`change-feed.mjs`,
`snapshot-cache.mjs`) и патчи, которые в боевом коде меняют только те строки,
что перечислены в `server/prod-overlay/replaced-lines.txt`. Любое другое
удаление — повод остановить сборку, чтобы не выпустить неполную версию.

Использование:
  python3 tools/build-prod-api-image.py --tag samosval-working-test:prod-1.7.38-changefeed
"""
import argparse
import shutil
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OVERLAY = ROOT / 'server' / 'prod-overlay'
DEFAULT_BASE = 'samosval-working-test:prod-1.7.30-material'

# Новые файлы, которых в боевом образе нет вовсе.
NEW_FILES = ['change-feed.mjs', 'snapshot-cache.mjs']
# Патчи существующих файлов: имя патча = имя файла в /app/src.
PATCHES = ['index.mjs', 'game-store.mjs', 'service-command.mjs', 'auxiliary-store.mjs', 'line-store.mjs']


def run(cmd, **kwargs):
    kwargs.setdefault('check', True)
    return subprocess.run(cmd, capture_output=True, text=True, **kwargs)


def replaced_lines():
    path = OVERLAY / 'replaced-lines.txt'
    lines = set()
    for line in path.read_text(encoding='utf-8').splitlines():
        text = line.strip()
        if not text or text.startswith('#'):
            continue
        lines.add(text)
    return lines


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--base', default=DEFAULT_BASE, help='боевой образ-основа')
    ap.add_argument('--tag', required=True, help='тег нового образа')
    args = ap.parse_args()

    allowed = replaced_lines()
    work = Path(tempfile.mkdtemp(prefix='prod-api-image-', dir='/tmp/opencode'))
    try:
        # 1. Исходники боевого образа как есть.
        cid = run(['docker', 'create', args.base, 'true']).stdout.strip()
        try:
            run(['docker', 'cp', cid + ':/app/src', str(work / 'src')])
        finally:
            run(['docker', 'rm', cid])

        # 2. Новые файлы.
        for name in NEW_FILES:
            shutil.copy2(OVERLAY / name, work / 'src' / name)

        # 3. Патчи существующих файлов.
        for name in PATCHES:
            target = work / 'src' / name
            baseline = work / ('baseline-' + name)
            shutil.copy2(target, baseline)
            patched = run(['patch', '-p0', '-i', str(OVERLAY / (name.replace('.mjs', '.patch'))),
                           str(target)], cwd=str(work))
            print(patched.stdout.strip())

            diff = run(['diff', '-u', str(baseline), str(target)], check=False)
            if diff.returncode not in (0, 1):
                raise SystemExit('не удалось сверить патч ' + name)
            removed = [line[1:].strip() for line in diff.stdout.splitlines()
                       if line.startswith('-') and not line.startswith('---')]
            unexpected = [line for line in removed if line not in allowed]
            if unexpected:
                raise SystemExit('патч %s удаляет строки боевого кода вне списка:\n%s'
                                 % (name, '\n'.join(unexpected[:10])))

        # 4. Синтаксис до сборки.
        for name in ['index.mjs'] + NEW_FILES + [n for n in PATCHES if n != 'index.mjs']:
            run(['docker', 'run', '--rm', '-v', str(work / 'src') + ':/s:ro', 'node:22-alpine',
                 'node', '--check', '/s/' + name])

        # 5. Образ: базовый + новые файлы + патченные.
        lines = [f'FROM {args.base}']
        for name in NEW_FILES + PATCHES:
            lines.append(f'COPY src/{name} /app/src/{name}')
        (work / 'Dockerfile').write_text('\n'.join(lines) + '\n', encoding='utf-8')
        built = run(['docker', 'build', '-q', '-t', args.tag, str(work)])
        print('образ собран:', built.stdout.strip())
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == '__main__':
    main()
