#!/usr/bin/env python3
"""Собрать боевой образ API с журналом изменений наложением на текущий боевой образ.

Боевой образ собран не из этого репозитория (см. server/prod-overlay/README.md),
поэтому журнал ставится поверх: новый файл `change-feed.mjs` и патч `index.mjs`,
который содержит только добавления. Сборка падает, если патч не накладывается,
чтобы не выпустить неполную версию.

Использование:
  python3 tools/build-prod-api-image.py --tag samosval-working-test:prod-1.7.37-changefeed
"""
import argparse
import shutil
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OVERLAY = ROOT / 'server' / 'prod-overlay'
DEFAULT_BASE = 'samosval-working-test:prod-1.7.30-material'


def run(cmd, **kwargs):
    kwargs.setdefault('check', True)
    return subprocess.run(cmd, capture_output=True, text=True, **kwargs)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--base', default=DEFAULT_BASE, help='боевой образ-основа')
    ap.add_argument('--tag', required=True, help='тег нового образа')
    args = ap.parse_args()

    work = Path(tempfile.mkdtemp(prefix='prod-api-image-', dir='/tmp/opencode'))
    try:
        # 1. Исходники боевого образа как есть.
        cid = run(['docker', 'create', args.base, 'true']).stdout.strip()
        try:
            run(['docker', 'cp', cid + ':/app/src', str(work / 'src')])
        finally:
            run(['docker', 'rm', cid])

        # 2. Модуль журнала и патч маршрутов.
        shutil.copy2(OVERLAY / 'change-feed.mjs', work / 'src' / 'change-feed.mjs')
        index = work / 'src' / 'index.mjs'
        baseline = work / 'index.baseline.mjs'
        shutil.copy2(index, baseline)
        patched = run(['patch', '-p0', '-i', str(OVERLAY / 'change-feed.patch'), str(index)],
                      cwd=str(work))
        print(patched.stdout.strip())

        # 3. Патч обязан быть только добавлениями: удалённых строк быть не должно.
        diff = run(['diff', '-u', str(baseline), str(index)], check=False)
        if diff.returncode not in (0, 1):
            raise SystemExit('не удалось сверить патч')
        removed = [line for line in diff.stdout.splitlines()
                   if line.startswith('-') and not line.startswith('---')]
        if removed:
            raise SystemExit('патч удаляет строки боевого index.mjs:\n' + '\n'.join(removed[:10]))

        # 4. Синтаксис до сборки.
        run(['docker', 'run', '--rm', '-v', str(work / 'src') + ':/s:ro', 'node:22-alpine',
             'node', '--check', '/s/index.mjs'])
        run(['docker', 'run', '--rm', '-v', str(work / 'src') + ':/s:ro', 'node:22-alpine',
             'node', '--check', '/s/change-feed.mjs'])

        # 5. Образ: базовый + два файла.
        (work / 'Dockerfile').write_text(
            f'FROM {args.base}\n'
            'COPY src/change-feed.mjs /app/src/change-feed.mjs\n'
            'COPY src/index.mjs /app/src/index.mjs\n',
            encoding='utf-8')
        built = run(['docker', 'build', '-q', '-t', args.tag, str(work)])
        print('образ собран:', built.stdout.strip())
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == '__main__':
    main()
