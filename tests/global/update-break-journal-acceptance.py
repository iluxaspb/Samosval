#!/usr/bin/env python3
"""№49: приёмочная проверка журнала обрыва обновления.

Тонкий слой над ``update_break_evidence.py``: JSONL здесь не разбирается,
анализатор не меняется, своих правил фазы нет. Проверяются ровно три условия
приёмки:

1. отрицательный журнал отклонён новой логикой строго как «в фазе нет ни одной
   попытки»: единственная причина анализатора, ноль попыток и троек,
   корректная разметка фазы, прежнее ``all()`` принимает и попаданий в журнале
   нет. Пустой журнал, журнал без обрыва или без recover, чужое поколение,
   ответ не 503 и чужой ``fault`` отрицательными не считаются;
2. положительный журнал принят новой логикой;
3. тот же положительный журнал с предыдущим поколением отклонён.

Дополнительный положительный журнал (``--extra``) проверяется тем же правилом,
что и основной: он обязан быть принят. В выводе — только вердикты, числа и
безопасные ярлыки причин (``no_attempts``, ``missing_break``, ...); сырых
``reasons`` анализатора с полями журнала в выводе нет.

Запуск:
  PYTHONDONTWRITEBYTECODE=1 python3 -B \
      tests/global/update-break-journal-acceptance.py --self-test
  PYTHONDONTWRITEBYTECODE=1 python3 -B \
      tests/global/update-break-journal-acceptance.py \
      --negative <отрицательный.jsonl> --positive <положительный.jsonl> \
      [--extra <ещё один положительный.jsonl>] \
      --path <путь файла> --generation N

``--self-test`` не принимает других аргументов, каждая опция задаётся один раз.
Коды возврата: 0 — все условия выполнены, 1 — условие нарушено, 2 — аргументы
неверны или журнал не прочитан, неполон, пуст.
"""
import json
import sys

from update_break_evidence import (evaluate_break_phase, is_int,
                                   legacy_r5_accepts, normalize_path, path_of,
                                   read_journal)

FAIL_STATUS = 503
SUCCESS_STATUS = 200
UNKNOWN_CATEGORY = 'unknown'
# Безопасные ярлыки причин: журнал в них не попадает, только вид отказа.
REASON_CATEGORIES = (
    ('в фазе нет ни одной попытки', 'no_attempts'),
    ('нет разметки обрыва', 'missing_break'),
    ('обрыв размечен на другой файл', 'break_fault'),
    ('обрыв размечен', 'multiple_breaks'),
    ('нет возврата сети', 'missing_recover'),
    ('некорректный порядок: recover', 'bad_order'),
    ('некорректный порядок: отказ', 'attempt_early'),
    ('в разметке обрыва нет целого поколения', 'generation_missing'),
    ('в разметке обрыва нет вида отказа', 'break_fault'),
    ('вид отказа не http503', 'break_fault'),
    ('явное поколение', 'generation_mismatch'),
    ('неполная попытка в фазе', 'attempt_incomplete'),
    ('статус попытки', 'attempt_status'),
    ('попытка в фазе не 503', 'attempt_status'),
    ('поколение попытки', 'attempt_generation'),
    ('попытка не за файлом', 'attempt_generation'),
    ('попытка не через прокси', 'attempt_proxy'),
    ('это не fetch воркера', 'attempt_dest'),
    ('чужой fault в попытке', 'attempt_fault'),
    ('bytes не целый 0', 'attempt_bytes'),
    ('host попытки', 'attempt_host'),
    ('успех файла в фазе', 'attempt_success'),
    ('неполная тройка', 'partial_triple'),
    ('origin и port control start', 'control_start'),
    ('control start', 'control_start'),
    ('журнал вне порядка seq', 'journal_order'),
    ('запись ', 'journal_record'),
    ('размер группы', 'bad_input'),
    ('журнал не список', 'bad_input'),
    ('не задан ожидаемый путь', 'bad_input'),
)


def previous_generation(generation):
    """Поколение до проверяемого: для 107 это 106."""
    return generation - 1


def reason_category(reason):
    """Безопасный ярлык причины анализатора вместо её текста с полями."""
    if isinstance(reason, str):
        for prefix, category in REASON_CATEGORIES:
            if reason.startswith(prefix):
                return category
    return UNKNOWN_CATEGORY


def negative_verdict(records, expected_path, generation):
    """Строгий контракт отрицательного журнала.

    Отрицательный журнал — это ровно случай «в фазе нет ни одной попытки»:
    единственная причина анализатора, ноль попыток и троек, корректная
    разметка фазы, прежнее ``all()`` принимает и попаданий в журнале нет.
    Любой другой отказ анализатора (нет обрыва, нет recover, чужое
    поколение, ответ 502, чужой fault) отрицательным не считается:
    иначе пустой или испорченный журнал давал бы ложный успех.
    """
    verdict = evaluate_break_phase(records, expected_path, generation=generation)
    phase = verdict.get('phase') or {}
    categories = [reason_category(reason) for reason in verdict['reasons']]
    problems = []
    if verdict['ok']:
        problems.append('журнал принят новой логикой')
    if len(categories) != 1:
        problems.append('причин не одна: %d' % len(categories))
    if categories != ['no_attempts']:
        problems.append('причина не «нет попыток»: %s'
                        % (', '.join(categories) or 'причин нет'))
    if verdict['attempts']:
        problems.append('попыток не ноль: %d' % len(verdict['attempts']))
    if verdict['triples']:
        problems.append('троек не ноль: %d' % verdict['triples'])
    if not isinstance(verdict.get('phase'), dict):
        problems.append('нет разметки фазы')
    else:
        break_seq = phase.get('breakSeq')
        recover_seq = phase.get('recoverSeq')
        if not (is_int(break_seq) and is_int(recover_seq)
                and break_seq < recover_seq):
            problems.append('разметка фазы некорректна')
        if phase.get('generation') != generation:
            problems.append('поколение фазы не ожидаемое')
        if not phase.get('host'):
            problems.append('в разметке фазы нет host')
    if legacy_r5_accepts(records, expected_path, generation) is not True:
        problems.append('прежнее all() отклоняет журнал')
    hits = [record for record in records
            if isinstance(record, dict) and record.get('fault')
            and path_of(record) == normalize_path(expected_path)]
    if hits:
        problems.append('попаданий не ноль: %d' % len(hits))
    return {'ok': not problems, 'categories': categories,
            'problems': problems}


def check_negative(records, expected_path, generation):
    """Отрицательный журнал: новая логика отклоняет, старое all() принимает."""
    verdict = negative_verdict(records, expected_path, generation)
    detail = 'категория %s' % (', '.join(verdict['categories'])
                               or 'причин нет')
    if not verdict['ok']:
        detail += '; ' + '; '.join(verdict['problems'])
    old = legacy_r5_accepts(records, expected_path, generation)
    return [
        {'name': 'отрицательный отклонён новой логикой',
         'ok': verdict['ok'],
         'categories': verdict['categories'],
         'detail': detail},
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
    only_start = _journal()[:1]
    no_recover = _journal()[:-1]
    foreign_fault = _journal()
    foreign_fault[2]['fault'] = 'dropped'
    labeled_502 = _journal(status=502)
    for index in range(2, 5):
        labeled_502[index]['fault'] = 'http503'
    return (
        ('верные три условия', empty, good, None, 0),
        ('отрицательный принимается новой логикой', good, good, None, 1),
        ('старое all() отклоняет отрицательный', _failed_legacy(), good, None, 2),
        ('пустой журнал не отрицательный', [], good, None, 1),
        ('только control start не отрицательный', only_start, good, None, 1),
        ('без control recover не отрицательный', no_recover, good, None, 1),
        ('чужое поколение не отрицательный', other, good, None, 2),
        ('ответ 502 с меткой отказа не отрицательный', labeled_502, good, None, 2),
        ('ответ 502 без метки не отрицательный', _journal(status=502), good,
         None, 1),
        ('чужой fault не отрицательный', foreign_fault, good, None, 1),
        ('положительный отклонён новой логикой', empty, empty, None, 1),
        ('положительный другого поколения', empty, other, None, 2),
        ('дополнительный положительный отклонён', empty, good, empty, 1),
        ('дополнительный положительный принят', empty, good, good, 0),
    )


def _strict_negative(records, generation=GENERATION):
    for check in check_negative(records, PATH, generation):
        if check['name'].startswith('отрицательный отклонён'):
            return check
    raise AssertionError('нет проверки строгого отрицательного')


def _strict_cases():
    """(имя, записи, ожидаемо принят, ожидаемая категория причины)."""
    return (
        ('верный отрицательный', _journal(hits=0), True, 'no_attempts'),
        ('пустой журнал', [], False, 'missing_break'),
        ('только control start', _journal()[:1], False, 'missing_break'),
        ('без control recover', _journal()[:-1], False, 'missing_recover'),
        ('чужое поколение', _journal(generation=GENERATION - 1), False,
         'generation_mismatch'),
        ('успешный ответ вместо отказа', _journal(status=SUCCESS_STATUS), False,
         'attempt_success'),
    )


def _memory_loader(table):
    """Подмена чтения журнала для самопроверки: пути — ключи словаря."""
    def load_from(path, label):
        if path not in table:
            return None, '%s: журнал не открыт' % label
        return table[path], None
    return load_from


def _category_cases():
    """(имя, текст причины анализатора, ожидаемый безопасный ярлык)."""
    return (
        ('обрыв на другой файл', 'обрыв размечен на другой файл: %r'
         % 'qa/other-file.mjs', 'break_fault'),
        ('несколько обрывов', 'обрыв размечен 2 раза, фаза неоднозначна',
         'multiple_breaks'),
        ('origin и port старта расходятся',
         'origin и port control start расходятся: %r != %r'
         % ('http://127.0.0.1:2', 1), 'control_start'),
        ('неизвестная причина', 'такой причины анализатор не выдаёт',
         'unknown'),
    )


def _cli_cases():
    """(имя, argv, журналы в памяти, ожидаемый код возврата)."""
    good = _journal()
    empty = _journal(hits=0)
    table = {'N': empty, 'P': good, 'E': empty}
    base = ['--negative', 'N', '--positive', 'P', '--path', PATH,
            '--generation', str(GENERATION)]
    return (
        ('все три условия выполнены', base, table, 0),
        ('дополнительный положительный принят',
         base + ['--extra', 'P'], table, 0),
        ('дополнительный положительный отклонён',
         base + ['--extra', 'N'], table, 1),
        ('отрицательный принят новой логикой',
         ['--negative', 'P', '--positive', 'P', '--path', PATH,
          '--generation', str(GENERATION)], table, 1),
        ('пустой журнал — код 2',
         ['--negative', 'EMPTY', '--positive', 'P', '--path', PATH,
          '--generation', str(GENERATION)], dict(table, EMPTY=[]), 2),
        ('журнал не открыт — код 2',
         ['--negative', 'MISSING', '--positive', 'P', '--path', PATH,
          '--generation', str(GENERATION)], table, 2),
        ('--self-test вместе с аргументами — код 2',
         ['--self-test'] + base, table, 2),
        ('повтор одиночной опции — код 2',
         ['--negative', 'N', '--negative', 'P', '--positive', 'P',
          '--path', PATH, '--generation', str(GENERATION)], table, 2),
        ('неизвестный аргумент — код 2', base + ['--bogus'], table, 2),
        ('нет положительного журнала — код 2',
         ['--negative', 'N', '--path', PATH, '--generation',
          str(GENERATION)], table, 2),
        ('поколение не число — код 2',
         ['--negative', 'N', '--positive', 'P', '--path', PATH,
          '--generation', 'сто'], table, 2),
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

    for name, records, expected_ok, category in _strict_cases():
        total += 1
        check = _strict_negative(records)
        detail = check.get('detail') or ''
        if check['ok'] != expected_ok:
            failures += 1
            print('ПРОВАЛ  %s: ожидалось %s, получено %s (%s)'
                  % (name, 'принят' if expected_ok else 'отклонён',
                     'принят' if check['ok'] else 'отклонён', detail))
            continue
        if category not in detail:
            failures += 1
            print('ПРОВАЛ  %s: в причине нет категории «%s»: %s'
                  % (name, category, detail))
            continue
        if 'seq' in detail or 'qa/' in detail:
            failures += 1
            print('ПРОВАЛ  %s: в причине поля журнала: %s' % (name, detail))
            continue
        print('ок      %s: %s, причина «%s»'
              % (name, 'принят' if check['ok'] else 'отклонён', category))

    for name, argv, table, expected in _cli_cases():
        total += 1
        code, _ = run(argv, _memory_loader(table))
        if code != expected:
            failures += 1
            print('ПРОВАЛ  %s: ожидался код %d, получен %d'
                  % (name, expected, code))
            continue
        print('ок      %s: код %d' % (name, code))

    for name, reason, expected in _category_cases():
        total += 1
        category = reason_category(reason)
        if category != expected:
            failures += 1
            print('ПРОВАЛ  %s: ожидался ярлык «%s», получен «%s»'
                  % (name, expected, category))
            continue
        print('ок      %s: ярлык «%s»' % (name, category))

    print('контролей %d, провалов %d' % (total, failures))
    return 0 if failures == 0 else 1


def parse_args(argv):
    options = {'negative': None, 'positive': None, 'extra': None,
               'path': None, 'generation': None}
    names = {'--negative': 'negative', '--positive': 'positive',
             '--extra': 'extra', '--path': 'path',
             '--generation': 'generation'}
    argv = list(argv)
    seen = set()
    while argv:
        name = argv.pop(0)
        if name not in names:
            return None, 'неизвестный аргумент: %s' % name
        if name in seen:
            return None, 'повтор опции: %s' % name
        seen.add(name)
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


def run(argv, loader=load):
    """Код возврата и сводка; журналы берутся через ``loader``.

    Коды: 0 — все условия выполнены, 1 — условие нарушено, 2 — аргументы
    неверны или журнал не прочитан, неполон, пуст.
    """
    argv = list(argv)
    if '--self-test' in argv:
        if len(argv) > 1:
            return 2, {'error': '--self-test не принимает аргументов'}
        return self_test(), None
    options, error = parse_args(argv)
    if error:
        return 2, {'error': error}
    for key in ('negative', 'positive', 'path', 'generation'):
        if options[key] is None or options[key] == '':
            return 2, {'error': 'нужно: --negative, --positive, --path, '
                               '--generation (или --self-test)'}
    try:
        generation = int(options['generation'])
    except (TypeError, ValueError):
        return 2, {'error': 'неверное значение --generation'}
    records = {}
    for key, label in (('negative', 'отрицательный'),
                       ('positive', 'положительный'),
                       ('extra', 'дополнительный')):
        if not options[key]:
            records[key] = None
            continue
        loaded, error = loader(options[key], label + ' журнал')
        if error:
            return 2, {'error': error}
        if not loaded:
            return 2, {'error': label + ' журнал пуст'}
        records[key] = loaded
    checks = acceptance_checks(records['negative'], records['positive'],
                               records['extra'], options['path'], generation)
    ok = all(check['ok'] for check in checks)
    summary = {'ok': ok, 'path': options['path'],
               'generation': generation,
               'previousGeneration': previous_generation(generation),
               'checks': checks}
    return (0 if ok else 1), summary


def main(argv):
    code, summary = run(argv)
    if not summary:
        return code
    if summary.get('error'):
        print(summary['error'])
        return code
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return code


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))