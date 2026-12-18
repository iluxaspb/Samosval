#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Контракт разделения браузерной приёмки на параллельные обязательные части.

Причина. Прогон 155473638065 (GitHub Actions) превысил подтверждённый предел
25 минут: 46 браузерных запусков стояли в одном шаге одной задачи
`browser-acceptance`. Их разделили на параллельные части, а итоговая задача
осталась прежней и по-прежнему обязательной.

Что стережёт эта проверка (только чтение файла workflow, без браузера, сети,
БД и /proc):

1. Все 46 браузерных команд с аргументами на месте, в прежнем порядке, без
   потерь и без дублей. Список заморожен ниже дословно, поэтому незаметно
   выпавшая или переписанная команда сразу краснеет.
2. Отдельная небраузерная команда шага (`source-back-layer-single-inline.py`)
   тоже осталась ровно одна.
3. Итоговая задача `browser-acceptance` ждёт все части (`needs`) и требует
   успех каждой (`needs.<часть>.result == 'success'`), поэтому ошибка одной
   части делает приёмку красной, а не пропускает её.
4. Каждая часть: предел 25 минут, полная история checkout, Python 3.12, тот же
   пин Playwright с Pillow, песочница Chromium включена, `trap` с номером
   строки и кодом возврата на месте, `continue-on-error` нет.
5. Чтение прав `contents: read`, строка 60 файла (самопроверка анализатора
   обрыва) не сдвинута и не переписана, общий артефакт прежнего имени
   `working-test-browser-acceptance` выгружается только итоговой задачей, то
   есть только после успеха всех частей.
6. PNG-задача `save-failure-png` по-прежнему зависит от `browser-acceptance`
   и падает, если та не завершилась успехом: снимок не появляется раньше
   полной зелёной приёмки.

Запуск:
    python3 -B tests/global/working-test-browser-split-contract.py
    python3 -B tests/global/working-test-browser-split-contract.py --self-test

`--self-test` берёт настоящий файл и портит его копии в памяти: убирает
команду, дублирует её, меняет аргумент, удаляет часть, снимает требование
успеха части, снимает `needs`, увеличивает таймаут, убирает `trap`, включает
`--no-sandbox`, сдвигает строку 60, ослабляет отказ PNG. Каждая порча обязана
дать ровно свою ошибку — значит проверка умеет краснеть, а не согласна со
всем подряд.

Код возврата: 0 — контракт цел, 1 — есть расхождение.
"""

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ROOT / '.github' / 'workflows' / 'working-test-browser-acceptance.yml'

SELFTEST_LINE = '        run: python3 -B tests/global/update_break_evidence.py --self-test'

PARTS = [
    'browser-acceptance-part-a',
    'browser-acceptance-part-b',
    'browser-acceptance-part-c',
    'browser-acceptance-part-d',
    'browser-acceptance-part-e',
]

# Заморожено дословно по состоянию до разделения: команда, файл и аргументы.
BROWSER = [
    'python3 -u tests/pwa/push-badge-browser.py',
    'python3 -u tests/tabel-v2/active-address-browser.py --chromium "$BROWSER_PATH"',
    'python3 -u tests/tabel-v2/material-roster-browser.py --chromium "$BROWSER_PATH"',
    'python3 -u tests/tabel-v2/weekend-browser.py --chromium "$BROWSER_PATH"',
    'python3 -u tests/tabel-v2/formula-guide-browser.py --chromium "$BROWSER_PATH"',
    'python3 -u tests/backend-mode/browser.py --chromium "$BROWSER_PATH"',
    'python3 -u tests/backend-mode/working-test-backend-mode-browser.py --headless',
    'python3 -u tests/global/bug-admin-transparency-browser.py',
    'python3 -u tests/global/keyboard-dock-browser.py',
    'python3 -u tests/global/push-route-browser.py',
    'python3 -u tests/global/push-route-lazy-browser.py',
    'python3 -u tests/global/apk-update-offer-browser.py',
    'python3 -u tests/global/apk-settings-browser.py',
    'python3 -u tests/global/tabel-pinch-zoom-browser.py',
    'python3 -u tests/global/arcade-sound-browser.py',
    'python3 -u tests/global/archive-trash-browser.py',
    'python3 -u tests/global/link-self-heal-browser.py',
    'python3 -u tests/global/line-refresh-two-operators-browser.py',
    'python3 -u tests/global/confirm-enter-browser.py',
    'python3 -u tests/global/hold-cancel-browser.py',
    'python3 -u tests/global/hold-cancel-browser.py --source',
    'python3 -u tests/global/hold-action-immediate-browser.py --source',
    'python3 -u tests/global/line-motion-no-block-browser.py --source',
    'python3 -u tests/global/report-cancel-browser.py',
    'python3 -u tests/global/report-delete-confirm-browser.py --source',
    'python3 -u tests/global/line-card-index-browser.py --source',
    'python3 -u tests/global/line-stats-single-pass-browser.py',
    'python3 -u tests/global/line-stats-single-pass-browser.py --source',
    'python3 -u tests/global/line-trip-counter-browser.py --source',
    'python3 -u tests/global/line-touch-targets-browser.py --source',
    'python3 -u tests/direction/material-modal-browser.py --source',
    'python3 -u tests/global/line-btn-contrast-browser.py --source',
    'python3 -u tests/global/line-caption-size-browser.py --source',
    'python3 -u tests/global/line-empty-role-browser.py --source',
    'python3 -u tests/global/line-keyboard-hold-browser.py --source --shots "/tmp/opencode/shots/line-keyboard-hold-ci-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"',
    'python3 -u tests/direction/report-edit-material-browser.py --source',
    'python3 -u tests/global/paper-sticky-truck-browser.py --source --shots "/tmp/opencode/shots/paper-sticky-truck-ci-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"',
    'python3 -u tests/global/paper-scroll-hint-browser.py --source --shots "/tmp/opencode/shots/paper-scroll-hint-ci-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"',
    'python3 -u tests/global/log-buttons-browser.py --source --shots "/tmp/opencode/shots/log-buttons-ci-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"',
    'python3 -u tests/global/paper-viewer-zoom-restore-browser.py --source --shots "/tmp/opencode/shots/paper-viewer-zoom-restore-ci-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"',
    'python3 -u tests/global/nav-order-browser.py --source --shots "/tmp/opencode/shots/nav-order-ci-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"',
    'python3 -u tests/global/back-layer-browser.py --source --headless --shots "/tmp/opencode/shots/back-layer-ci-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"',
    'python3 -u tests/global/export-autonomy-browser.py --source --headless',
    'python3 -u tests/global/login-enter-browser.py --source --headless --shots "/tmp/opencode/shots/login-enter-ci-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"',
    'python3 -u tests/global/focus-return-browser.py --source --headless --shots "/tmp/opencode/shots/focus-return-ci-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"',
    'python3 -u tests/global/lobby-settings-browser.py --source --headless --json "/tmp/opencode/shots/lobby-settings-ci-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}.json" --shots "/tmp/opencode/shots/lobby-settings-ci-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"',
]

HELPER = 'python3 -B tests/global/source-back-layer-single-inline.py'
CONTRACT_STEP = 'python3 -B tests/global/working-test-browser-split-contract.py'
TRAP = "trap '__rc=$?; __ln=${BASH_LINENO[0]:-0}; case \"$__ln\" in 0|\"\") __ln=$LINENO;; esac; echo \"::error::Chromium acceptance: сбой на строке run-секции $__ln, код $__rc\"; exit \"$__rc\"' ERR"

# Сколько браузерных команд в каждой части: 10 + 11 + 10 + 8 + 7 = 46.
PART_SIZES = [10, 11, 10, 8, 7]


def jobs_of(text):
    """Задачи workflow: имя -> строки задачи. Порядок сохраняется."""
    lines = text.split('\n')
    start = None
    for index, line in enumerate(lines):
        if line.rstrip() == 'jobs:':
            start = index
            break
    if start is None:
        return {}, []
    order = []
    body = {}
    current = None
    for line in lines[start + 1:]:
        match = re.match(r'^  (\S+):\s*$', line)
        if match:
            current = match.group(1)
            order.append(current)
            body[current] = []
            continue
        if current is not None:
            body[current].append(line)
    return body, order


def commands_of(lines):
    """Все команды python3 из run-блоков задачи, в порядке файла."""
    found = []
    index = 0
    while index < len(lines):
        line = lines[index]
        if re.match(r'^        run:\s*\|\s*$', line):
            index += 1
            while index < len(lines):
                inner = lines[index]
                if inner.strip() == '' or inner.startswith('          '):
                    text = inner.strip()
                    if text.startswith('python3 '):
                        found.append(text)
                    index += 1
                    continue
                break
            continue
        match = re.match(r'^        run: (python3 .*)$', line)
        if match:
            found.append(match.group(1).strip())
        index += 1
    return found


def browser_commands(lines):
    return [c for c in commands_of(lines) if c.startswith('python3 -u ')]


def job_needs(lines):
    for line in lines:
        match = re.match(r'^    needs:\s*(.+)$', line)
        if match:
            return [item.strip() for item in match.group(1).strip('[]').split(',') if item.strip()]
    return []


def job_condition(lines):
    for line in lines:
        match = re.match(r'^    if:\s*(.+)$', line)
        if match:
            return match.group(1)
    return ''


def job_value(lines, key):
    for line in lines:
        match = re.match(r'^    ' + re.escape(key) + r':\s*(.+)$', line)
        if match:
            return match.group(1).strip()
    return ''


def analyze(text):
    """Список расхождений контракта. Пустой список — контракт цел."""
    problems = []
    lines = text.split('\n')
    numbered = {number: line for number, line in enumerate(lines, start=1)}

    if numbered.get(60) != SELFTEST_LINE:
        problems.append('строка 60: самопроверка анализатора обрыва сдвинута или переписана: %r' % numbered.get(60))

    if 'permissions:\n  contents: read' not in text:
        problems.append('права: не найден ровный блок permissions: contents: read')

    body, order = jobs_of(text)
    if not order:
        return problems + ['workflow: раздел jobs не разобран']

    if 'browser-acceptance' not in body:
        problems.append('нет итоговой задачи browser-acceptance')

    for name in PARTS:
        if name not in body:
            problems.append('нет части приёмки: %s' % name)

    # 1-2. Команды частей: ровно замороженный список, без потерь и дублей.
    # Вне частей браузерные запуски других задач (save-failure-png, обрыв
    # обновления) живут по-прежнему и в этот список не входят.
    all_browser = []
    for name in PARTS:
        all_browser.extend(browser_commands(body.get(name, [])))
    if len(all_browser) != len(set(all_browser)):
        seen = set()
        dupes = sorted({c for c in all_browser if c in seen or seen.add(c)})
        problems.append('задвоилась браузерная команда: %s' % '; '.join(dupes))
    missing = [c for c in BROWSER if c not in all_browser]
    extra = [c for c in all_browser if c not in BROWSER]
    if missing:
        problems.append('пропала браузерная команда (%d): %s' % (len(missing), '; '.join(missing[:3])))
    if extra:
        problems.append('появилась незамороженная браузерная команда (%d): %s' % (len(extra), '; '.join(extra[:3])))
    if all_browser != BROWSER:
        problems.append('порядок или аргументы браузерных команд изменились: %d команд в файле, заморожено %d'
                        % (len(all_browser), len(BROWSER)))

    helpers = [c for name in order for c in commands_of(body[name]) if c == HELPER]
    if len(helpers) != 1:
        problems.append('небраузерная команда %s должна встречаться ровно один раз, а встречается %d'
                        % (HELPER, len(helpers)))
    elif 'browser-acceptance-part-e' in body and HELPER not in commands_of(body['browser-acceptance-part-e']):
        problems.append('небраузерная команда %s должна оставаться перед back-layer в части e' % HELPER)

    # 3. Итоговая задача ждёт все части и требует успех каждой.
    if 'browser-acceptance' in body:
        gate = body['browser-acceptance']
        needs = job_needs(gate)
        if sorted(needs) != sorted(PARTS):
            problems.append('итоговая browser-acceptance не ждёт все части: needs=%r' % (needs,))
        condition = job_condition(gate)
        if '!cancelled()' not in condition:
            problems.append('итоговая browser-acceptance не запускается при отмене-ожидании: нет !cancelled()')
        for part in PARTS:
            if ("needs.%s.result == 'success'" % part) not in condition:
                problems.append('итоговая browser-acceptance не учитывает ошибку части: %s' % part)
        if browser_commands(gate) and [c for c in browser_commands(gate) if c in BROWSER]:
            problems.append('в итоговой задаче остались браузерные запуски, они должны жить в частях')
        if 'python3 -u tests/global/material_rules_page_test.py' not in commands_of(gate):
            problems.append('в итоговой задаче пропала проверка помощника страниц (не ослаблять)')
        if CONTRACT_STEP not in commands_of(gate):
            problems.append('итоговая задача не запускает собственный контракт разделения')
        if job_value(gate, 'runs-on') != 'ubuntu-22.04':
            problems.append('итоговая задача потеряла раннер ubuntu-22.04: %r' % job_value(gate, 'runs-on'))
        if job_value(gate, 'timeout-minutes') != '25':
            problems.append('таймаут итоговой задачи не 25 минут: %r' % job_value(gate, 'timeout-minutes'))

    # 4. Части: предел, зависимости, песочница, код возврата.
    position = 0
    for name, size in zip(PARTS, PART_SIZES):
        if name not in body:
            continue
        part = body[name]
        text_part = '\n'.join(part)
        expected = BROWSER[position:position + size]
        position += size
        if browser_commands(part) != expected:
            problems.append('%s: запускает не свои команды или в другом порядке' % name)
        if job_value(part, 'timeout-minutes') != '25':
            problems.append('%s: таймаут не 25 минут: %r' % (name, job_value(part, 'timeout-minutes')))
        if job_value(part, 'runs-on') != 'ubuntu-22.04':
            problems.append('%s: раннер не ubuntu-22.04: %r' % (name, job_value(part, 'runs-on')))
        if 'actions/checkout@v4' not in text_part or 'fetch-depth: 0' not in text_part:
            problems.append('%s: нет checkout с полной историей' % name)
        if 'python-version: \'3.12\'' not in text_part:
            problems.append('%s: нет Python 3.12' % name)
        if 'playwright==1.56.0 Pillow' not in text_part:
            problems.append('%s: пин Playwright с Pillow изменился' % name)
        if 'playwright install --with-deps chromium' not in text_part:
            problems.append('%s: Chromium ставится не штатно' % name)
        if TRAP not in text_part:
            problems.append('%s: нет trap с номером строки и кодом возврата' % name)
        if 'BROWSER_PATH=$(python3 -c' not in text_part or 'test -x "$BROWSER_PATH"' not in text_part:
            problems.append('%s: путь Chromium не проверяется' % name)
        if '--no-sandbox' in text_part:
            problems.append('%s: песочница отключена' % name)
        if 'continue-on-error' in text_part:
            problems.append('%s: код возврата подменён continue-on-error' % name)
    if '--no-sandbox' in text:
        problems.append('песочница отключена где-то в файле workflow')

    # 5. Артефакты: прежнее имя только у итоговой задачи, у частей свои имена.
    names = [line.strip() for line in lines if line.strip().startswith('name: working-test-browser-acceptance')]
    if names.count('name: working-test-browser-acceptance') != 1:
        problems.append('имя артефакта working-test-browser-acceptance должно встречаться ровно один раз, а встречается %d'
                        % names.count('name: working-test-browser-acceptance'))
    elif 'browser-acceptance' in body:
        merged = [line for line in body['browser-acceptance'] if line.strip() == 'name: working-test-browser-acceptance']
        if len(merged) != 1:
            problems.append('прежний артефакт выгружает не итоговая задача')
    for part, folder in (('browser-acceptance-part-a', '/tmp/opencode/shots/push-badge-browser.png'),
                         ('browser-acceptance-part-e', '/tmp/opencode/shots/lobby-settings-ci-*')):
        if part not in body:
            continue
        text_part = '\n'.join(body[part])
        if folder not in text_part:
            problems.append('%s: доказательства не выгружаются (%s)' % (part, folder))
    for name in ('save-failure-png', 'update-break-106-107'):
        if name in body:
            own = commands_of(body[name])
            if not any(c.startswith('python3 ') and '-browser.py' in c for c in own):
                problems.append('%s: потерян собственный браузерный запуск' % name)

    # 6. PNG-задача по-прежнему только после успеха итоговой приёмки.
    if 'save-failure-png' not in body:
        problems.append('нет задачи save-failure-png')
    else:
        png = body['save-failure-png']
        if job_needs(png) != ['browser-acceptance']:
            problems.append('save-failure-png зависит не от browser-acceptance: %r' % (job_needs(png),))
        if "needs.browser-acceptance.result != 'success'" not in '\n'.join(png):
            problems.append('save-failure-png не отказывает при неуспехе приёмки')

    return problems


def run_self_test(text):
    """Порчи копий настоящего файла: каждая обязана дать свою ошибку."""
    def mutate(old, new, marker):
        broken = text.replace(old, new, 1)
        if broken == text:
            return ('порча не применилась: %s' % marker, False)
        found = analyze(broken)
        hit = any(marker in item for item in found)
        return ('%s -> %s' % (marker, found[0] if found else 'проблем нет'), hit)

    first = BROWSER[0]
    last = BROWSER[-1]
    checks = [
        mutate('          ' + first + '\n', '', 'пропала браузерная команда'),
        mutate('          ' + first + '\n', '          ' + first + '\n          ' + first + '\n', 'задвоилась'),
        mutate('          ' + BROWSER[30] + '\n', '          ' + BROWSER[30].replace(' --source', '') + '\n', 'порядок или аргументы'),
        mutate('  browser-acceptance-part-c:\n', '  browser-acceptance-part-x:\n', 'нет части приёмки'),
        mutate(" && needs.browser-acceptance-part-c.result == 'success'", '', 'не учитывает ошибку части'),
        mutate('    needs: [' , '    ignore-needs: [', 'не ждёт все части'),
        mutate('  browser-acceptance-part-b:\n    runs-on: ubuntu-22.04\n    timeout-minutes: 25',
               '  browser-acceptance-part-b:\n    runs-on: ubuntu-22.04\n    timeout-minutes: 26', 'таймаут не 25 минут'),
        mutate('          ' + TRAP + '\n', '', 'нет trap'),
        mutate('          ' + BROWSER[15] + '\n', '          ' + BROWSER[15] + ' --no-sandbox\n', 'песочница отключена'),
        mutate(SELFTEST_LINE, SELFTEST_LINE + ' --fast', 'строка 60'),
        mutate("needs.browser-acceptance.result != 'success'", "needs.browser-acceptance.result == 'failure'", 'не отказывает при неуспехе'),
        mutate('          ' + last + '\n', '', 'пропала браузерная команда'),
        mutate('          ' + HELPER + '\n', '', 'небраузерная команда'),
    ]
    ok = True
    for name, hit in checks:
        print(('  ok   ' if hit else '  FAIL ') + name)
        ok = ok and hit
    return ok


def main(argv):
    try:
        text = WORKFLOW.read_text(encoding='utf-8')
    except OSError as error:
        print('ОШИБКА: файл workflow не читается: %s' % error)
        return 1
    problems = analyze(text)
    print('Файл: %s' % WORKFLOW)
    print('Браузерных команд: заморожено %d' % len(BROWSER))
    if '--self-test' in argv:
        print('Порчи копий в памяти:')
        if not run_self_test(text):
            print('ИТОГ: проверка не краснеет на порчах')
            return 1
    for item in problems:
        print('  ПРОБЛЕМА: %s' % item)
    if problems:
        print('ИТОГ: контракт разделения нарушен (%d)' % len(problems))
        return 1
    print('ИТОГ: OK')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))