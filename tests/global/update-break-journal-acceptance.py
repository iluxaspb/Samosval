#!/usr/bin/env python3
"""№49: приёмочная проверка журнала обрыва обновления.

Тонкий слой над ``update_break_evidence.py``: JSONL здесь не разбирается,
анализатор не меняется, своих правил фазы нет. Проверяются ровно три условия
приёмки:

1. отрицательный журнал (ни одной попытки отказа) отклонён новой логикой,
   но принят прежним ``legacy_r5_accepts`` (``all`` на пустом списке);
2. положительный журнал принят новой логикой;
3. тот же положительный журнал с предыдущим поколением отклонён.

Дополнительный положительный журнал (``--extra``) проверяется тем же правилом,
что и основной: он обязан быть принят.

Запуск:
  PYTHONDONTWRITEBYTECODE=1 python3 -B \
      tests/global/update-break-journal-acceptance.py --self-test
  PYTHONDONTWRITEBYTECODE=1 python3 -B \
      tests/global/update-break-journal-acceptance.py \
      --negative <отрицательный.jsonl> --positive <положительный.jsonl> \
      [--extra <ещё один положительный.jsonl>] \
      --path <путь файла> --generation N

Коды возврата: 0 — все условия выполнены, 1 — условие нарушено,
2 — журнал не прочитан, строки не разобраны или аргументы неверны.
В вывод попадают только вердикты, числа попаданий и причины анализатора;
идентификаторы операций, адреса с учётными данными и секреты не печатаются.
"""
import json
import sys

from update_break_evidence import (evaluate_break_phase, legacy_r5_accepts,
                                   read_journal)

FAIL_STATUS = 503
SUCCESS_STATUS = 200


def previous_generation(generation):
    """Поколение до проверяемого: для 107 это 106."""
    return generation - 1


def check_negative(records, expected_path, generation):
    """Отрицательный журнал: новая логика отклоняет, старое all() принимает."""
    new = evaluate_break_phase(records, expected_path, generation=generation)
    old = legacy_r5_accepts(records, expected_path, generation)
    return [
        {'name': 'отрицательный отклонён новой логикой',
         'ok': not new['ok'],
         'detail': 'вердикт %s, попыток %d' % (new['verdict'],
                                               len(new['attempts']))},
        {'name': 'отрицательный принят прежним all()',
         'ok': old is True,
         'detail': 'старое правило: %s' % old},
    ]


def check_positive(records, expected_path, generation, label='положительный'):
    """Положительный журнал принят, а с предыдущим поколением — отклонён."""
    new = evaluate_break_phase(records, expected_path, generation=generation)
    older = evaluate_break_phase(records, expected_path,
                                 generation=previous_generation(generation))
    phase = new.get('phase') or {}
    return [
        {'name': '%s принят новой логикой' % label,
         'ok': new['ok'],
         'detail': 'вердикт %s, поколение %r, троек %d'
                   % (new['verdict'], phase.get('generation'),
                      new['triples'])},
        {'name': '%s отклонён с предыдущим поколением' % label,
         'ok': not older['ok'],
         'detail': 'поколение %d: %s'
                   % (previous_generation(generation), older['verdict'])},
    ]


def acceptance_checks(negative, positive, extra, expected_path, generation):
    """Все условия приёмки по готовым записям журналов, без диска и сети."""
    checks = check_negative(negative, expected_path, generation)
    checks += check_positive(positive, expected_path, generation)
    if extra is not None:
        checks += check_positive(extra, expected_path, generation,
                                 label='дополнительный положительный')
    return checks


# --------------------------------------------------------------------------
# Самопроверка: только память, синтетические записи, никаких путей стенда.
# --------------------------------------------------------------------------
PATH = 'qa/example-update-file.mjs'
GENERATION = 107
PORT = 1
HOST = '127.0.0.1:%d' % PORT
ORIGIN = 'http://%s' % HOST


def _hit(seq, generation=GENERATION, status=FAIL_STATUS):
    return {'seq': seq, 'provenance': 'sw_fetch', 'method': 'GET',
            'path': '/' + PATH, 'dest': 'empty', 'status': status,
            'generation': generation, 'proxy': 'absolute',
            'fault': 'http503' if status == FAIL_STATUS else None,
            'bytes': 0, 'host': HOST}


def _journal(generation=GENERATION, hits=3, status=FAIL_STATUS):
    records = [
        {'seq': 1, 'mode': 'control', 'action': 'start', 'port': PORT,
         'origin': ORIGIN, 'generation': generation},
        {'seq': 2, 'mode': 'control', 'action': 'break',
         'generation': generation,
         'fault': {'kind': 'http503', 'path': PATH,
                   'source': generation - 1}},
    ]
    for index in range(hits):
        records.append(_hit(3 + index, generation=generation, status=status))
    records.append({'seq': 3 + hits, 'mode': 'control', 'action': 'recover',
                    'generation': generation})
    return records


def _failed_legacy():
    """Попадание с меткой отказа, но с успешным ответом: старое all() — False."""
    records = _journal(status=SUCCESS_STATUS)
    records[2]['fault'] = 'http503'
    return records


def _cases():
    """(имя, отрицательный, положительный, дополнительный, ожидаемо провалов)."""
    empty = _journal(hits=0)
    good = _journal()
    other = _journal(generation=GENERATION - 1)
    return (
        ('верные три условия', empty, good, None, 0),
        ('отрицательный принимается новой логикой', good, good, None, 1),
        ('старое all() отклоняет отрицательный', _failed_legacy(), good, None, 1),
        ('положительный отклонён новой логикой', empty, empty, None, 1),
        ('положительный другого поколения', empty, other, None, 2),
        ('дополнительный положительный отклонён', empty, good, empty, 1),
        ('дополнительный положительный принят', empty, good, good, 0),
    )


def self_test():
    failures = 0
    total = 0
    for name, negative, positive, extra, expected in _cases():
        total += 1
        checks = acceptance_checks(negative, positive, extra, PATH, GENERATION)
        wrong = [check for check in checks if not check['ok']]
        if len(wrong) != expected:
            failures += 1
            print('ПРОВАЛ  %s: ожидалось провалов %d, получено %d: %s'
                  % (name, expected, len(wrong),
                     '; '.join(check['name'] for check in wrong) or 'нет'))
            continue
        print('ок      %s: проверок %d, провалов %d'
              % (name, len(checks), len(wrong)))
    print('контролей %d, провалов %d' % (total, failures))
    return 0 if failures == 0 else 1


def parse_args(argv):
    options = {'negative': None, 'positive': None, 'extra': None,
               'path': None, 'generation': None}
    names = {'--negative': 'negative', '--positive': 'positive',
             '--extra': 'extra', '--path': 'path',
             '--generation': 'generation'}
    argv = list(argv)
    while argv:
        name = argv.pop(0)
        if name not in names:
            return None, 'неизвестный аргумент: %s' % name
        if not argv:
            return None, 'у %s нет значения' % name
        options[names[name]] = argv.pop(0)
    return options, None


def load(path, label):
    """Только чтение готового журнала; ошибки открытия и разбора — код 2."""
    records, error, broken = read_journal(path)
    if error:
        return None, '%s: %s' % (label, error)
    if broken:
        return None, '%s: строк не разобрано %d — журнал неполный' % (label,
                                                                      broken)
    return records, None


def main(argv):
    argv = list(argv)
    if '--self-test' in argv:
        return self_test()
    options, error = parse_args(argv)
    if error:
        print(error)
        return 2
    for key in ('negative', 'positive', 'path'):
        if not options[key]:
            print('нужно: --negative, --positive, --path, --generation '
                  '(или --self-test)')
            return 2
    try:
        generation = int(options['generation'])
    except (TypeError, ValueError):
        print('неверное значение --generation')
        return 2
    records = {}
    for key, label in (('negative', 'отрицательный'),
                       ('positive', 'положительный'),
                       ('extra', 'дополнительный')):
        if not options[key]:
            records[key] = None
            continue
        loaded, error = load(options[key], label + ' журнал')
        if error:
            print(error)
            return 2
        records[key] = loaded
    checks = acceptance_checks(records['negative'], records['positive'],
                               records['extra'], options['path'], generation)
    ok = all(check['ok'] for check in checks)
    print(json.dumps({'ok': ok, 'path': options['path'],
                      'generation': generation,
                      'previousGeneration': previous_generation(generation),
                      'checks': checks}, ensure_ascii=False, indent=2))
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))