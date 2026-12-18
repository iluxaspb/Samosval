#!/usr/bin/env python3
"""№49: безопасная диагностика отказа шага реального обрыва обновления.

Зачем
-----
Шаг `Real update break 106 to 107` может упасть до того, как GitHub покажет
какие-либо логи или артефакты. В этом случае видно только аннотацию, и по ней
надо различить: браузер не запустился, песочница не подтвердилась, сломалась
сеть, не сошёлся журнал, провалились проверки или сценарий вернул ненулевой
итог.

Что печатается
--------------
Ровно одна строка GitHub-аннотации из ЗАКРЫТОГО словаря:

    ::error::update-break: phase=<...> outcome=<...> checks=<n>/<n> first=<n>
    attempts=<n> apiAttempts=<n> external=<n> journal=<...> net=<...> kind=<...>

``first`` — порядковый номер первого провала в фактическом списке проверок
(1 — первая). Имён и содержимого строк проверок в аннотации нет: только число.
``0`` означает «номер не установлен либо провалов нет»: без списка, при
повреждённой структуре строк и при несовпадении числа явных ``ok is False``
со счётчиком провалов позиция не называется, а не угадывается.

Допустимые значения ``phase``: ``launch``, ``sandbox``, ``network``,
``journal``, ``checks``, ``verdict``, ``ok``, ``no-evidence``.
``kind``: ``no-result`` (каталога итога нет — сценарий не запускался),
``started-no-result`` (каталог есть, итога нет — упал на старте),
``unreadable``, ``no-checks``, ``sandbox-not-confirmed``, ``external``,
``startup-block``, ``journal-mismatch``, ``check-failed``, ``nonzero-exit``,
``none``.
``journal``: ``reconciled``, ``different``, ``absent``.
``net``: ``clean``, ``startup-artifact``, ``dirty``, ``unknown``.

Ничего сырого не выводится: ни URL, ни текстов ошибок, ни SHA, ни путей, ни
имён проверок, ни значений полей. Числа берутся только как целые счётчики.
Сырые строки из итога никогда не печатаются — любое неизвестное значение
превращается в ``unknown``.

Коды возврата: всегда 0. Диагностика не имеет права подменять итог прогона:
она не меняет код возврата шага обрыва, сценария и origin.
"""
from __future__ import annotations

import argparse
import json
import os

RESULT_NAME = 'update-break-result.json'
PHASES = ('launch', 'sandbox', 'network', 'journal', 'checks', 'verdict', 'ok',
          'no-evidence')
KINDS = ('no-result', 'started-no-result', 'unreadable', 'no-checks',
         'sandbox-not-confirmed', 'external', 'startup-block', 'journal-mismatch',
         'check-failed', 'nonzero-exit', 'none')
OUTCOMES = ('success', 'failure', 'cancelled', 'skipped')


def _int(value) -> int:
    """Целое без исключений: всё, что не int, — ноль."""
    return value if isinstance(value, int) and not isinstance(value, bool) else 0


def _count(value) -> int:
    return len(value) if isinstance(value, (list, dict)) else 0


def _token(value, allowed, default='unknown') -> str:
    return value if isinstance(value, str) and value in allowed else default


def _first_failure(rows, failed: int) -> int:
    """Порядковый номер первого провала. Только число, без имён и данных.

    ``0`` означает «номер не установлен либо провалов нет». Список проверок —
    недоверенный ввод, поэтому позиция выдаётся только тогда, когда структура
    цела (список словарей с булевым ``ok``) и число явных ``ok is False``
    совпадает со счётчиком провалов раннера. Иначе ``0``: лучше не назвать
    позицию, чем назвать неверную.
    """
    if failed <= 0 or not isinstance(rows, list):
        return 0
    first = 0
    explicit = 0
    for index, row in enumerate(rows, start=1):
        if not isinstance(row, dict) or not isinstance(row.get('ok'), bool):
            return 0
        if row['ok'] is False:
            explicit += 1
            first = first or index
    return first if explicit == failed else 0


def diagnose(out_dir: str, outcome: str) -> dict:
    """Сводка только из закрытых значений и счётчиков."""
    report = {'outcome': _token(outcome, OUTCOMES),
              'phase': 'launch', 'kind': 'no-result',
              'checks': 0, 'failed': 0, 'first': 0, 'attempts': 0, 'api': 0, 'external': 0,
              'journal': 'absent', 'net': 'unknown'}
    path = os.path.join(out_dir, RESULT_NAME) if out_dir else ''
    if not path or not os.path.isfile(path):
        if out_dir and os.path.isdir(out_dir):
            # Каталог итога уже создан, а итога нет: сценарий стартовал и умер
            # до записи. Это другой класс, чем «не запускался вовсе».
            report['kind'] = 'started-no-result'
        return report
    try:
        with open(path, encoding='utf-8') as handle:
            result = json.load(handle)
    except (OSError, ValueError):
        report.update(phase='no-evidence', kind='unreadable')
        return report
    if not isinstance(result, dict):
        report.update(phase='no-evidence', kind='unreadable')
        return report

    checks = result.get('checks') if isinstance(result.get('checks'), dict) else {}
    rows = checks.get('rows')
    report['checks'] = _count(rows)
    report['failed'] = _int(checks.get('failed'))
    report['first'] = _first_failure(rows, report['failed'])
    console = result.get('consoleControl')
    report['attempts'] = _count(console.get('attempts')) if isinstance(console, dict) else 0
    queue = result.get('queue')
    report['api'] = _int(queue.get('apiAttemptsDuringBreak')) if isinstance(queue, dict) else 0
    net = result.get('net') if isinstance(result.get('net'), dict) else {}
    report['external'] = _count(net.get('external'))
    journal = result.get('journal') if isinstance(result.get('journal'), dict) else {}
    if 'reconciled' in journal:
        report['journal'] = 'reconciled' if journal.get('reconciled') is True else 'different'
    report['net'] = _token(result.get('netVerdict'),
                           ('clean', 'startup-artifact', 'dirty', 'unknown'))
    exit_code = _int(result.get('exitCode'))
    sandbox = result.get('sandbox') if isinstance(result.get('sandbox'), dict) else None
    sandbox_ok = (isinstance(sandbox, dict) and not sandbox.get('problem')
                  and 'sandbox' in str(sandbox.get('text') or '').lower())

    if sandbox is None or not sandbox_ok:
        report.update(phase='sandbox', kind='sandbox-not-confirmed')
    elif report['net'] == 'dirty':
        report.update(phase='network',
                      kind='startup-block' if net.get('admitted') is False else 'external')
    elif report['journal'] == 'different':
        report.update(phase='journal', kind='journal-mismatch')
    elif report['failed'] > 0:
        report.update(phase='checks', kind='check-failed')
    elif report['checks'] == 0:
        report.update(phase='checks', kind='no-checks')
    elif exit_code != 0 or report['outcome'] == 'failure':
        report.update(phase='verdict', kind='nonzero-exit')
    else:
        report.update(phase='ok', kind='none')
    return report


def format_line(report: dict) -> str:
    level = 'notice' if report['phase'] == 'ok' else 'error'
    return ('::%s::update-break: phase=%s outcome=%s checks=%d/%d first=%d '
            'attempts=%d apiAttempts=%d external=%d journal=%s net=%s kind=%s'
            % (level, report['phase'], report['outcome'], report['checks'],
               report['failed'], report['first'], report['attempts'], report['api'],
               report['external'], report['journal'], report['net'], report['kind']))


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description='№49: безопасная диагностика отказа обрыва')
    parser.add_argument('--out', default='', help='каталог итога прогона')
    parser.add_argument('--outcome', default='failure',
                        help='success | failure | cancelled | skipped (steps.<id>.outcome)')
    args = parser.parse_args(argv)
    try:
        line = format_line(diagnose(args.out, args.outcome))
    except Exception:  # noqa: BLE001 — диагностика не имеет права падать
        line = ('::error::update-break: phase=no-evidence outcome=%s checks=0/0 '
                'first=0 attempts=0 apiAttempts=0 external=0 journal=absent '
                'net=unknown kind=unreadable' % _token(args.outcome, OUTCOMES))
    print(line)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())