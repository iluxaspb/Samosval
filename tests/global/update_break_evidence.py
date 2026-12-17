#!/usr/bin/env python3
"""№49: автономная проверка фазы сетевого отказа при обновлении.

Что доказывает этот модуль
--------------------------
Только одну фазу журнала собственного origin-прокси: от разметки
``control break`` до ПЕРВОГО ``control recover``. Внутри этой фазы должен быть
непустой набор полных троек настоящих загрузок service worker
(``provenance='sw_fetch'``, ``method='GET'``, ``dest='empty'``), которые прошли
через локальный прокси (``proxy='absolute'``) за файлом ожидаемого поколения и
получили отказ ``HTTP 503``.

Функция намеренно НЕ судит:
  * завершение установки (сколько файлов скачано, активирован ли воркер);
  * сетевую чистоту прогона (стартовый CONNECT 403, внешние попытки);
  * поведение очереди, страницы и повторной доставки.

Это отдельные проверки. Здесь доказывается ровно сетевой отказ фазы.

Почему непустота обязательна
----------------------------
Прежнее правило R5 (``all(...)`` по списку попаданий) на пустом списке даёт
``True``: журнал без единой попытки проходил как «все обрывы — 503». Поэтому
новое правило требует непустой набор полных троек и отдельно отвергает
неполную тройку, успех того же файла в фазе и неправильный порядок разметки.
Старое правило оставлено в ``legacy_r5_accepts`` только для доказательства
дефекта; оно не влияет на вердикт.

Запуск:
  PYTHONDONTWRITEBYTECODE=1 python3 -B tests/global/update_break_evidence.py --self-test
  PYTHONDONTWRITEBYTECODE=1 python3 -B tests/global/update_break_evidence.py <журнал.jsonl> <путь>
  PYTHONDONTWRITEBYTECODE=1 python3 -B tests/global/update_break_evidence.py \
      --legacy-r5 <журнал.jsonl> <путь> [--generation N]

Коды возврата: 0 — фаза доказана (для ``--self-test`` — все контроли совпали),
1 — фаза не доказана, 2 — журнал не прочитан или аргументы неверны.
"""
import json
import sys

TRIPLE = 3
FAIL_STATUS = 503
SUCCESS_STATUS = 200
EVIDENCE_PROVENANCE = 'sw_fetch'
EVIDENCE_METHOD = 'GET'
EVIDENCE_DEST = 'empty'
EVIDENCE_PROXY = 'absolute'
COMPLETE_FIELDS = ('seq', 'provenance', 'method', 'path', 'dest', 'status',
                   'generation', 'proxy')


def normalize_path(value):
    """Путь журнала и ожидаемый путь сравниваются без ведущего слеша."""
    if not isinstance(value, str):
        return ''
    return value.strip().split('?', 1)[0].lstrip('/')


def path_of(record):
    if not isinstance(record, dict):
        return ''
    return normalize_path(record.get('path'))


def is_control(record):
    return isinstance(record, dict) and record.get('mode') == 'control'


def control_records(records, action):
    return [r for r in records if is_control(r) and r.get('action') == action]


def legacy_r5_accepts(records, expected_path, generation):
    """Прежнее правило R5: ``all`` по списку попаданий, без требования непустоты.

    Воспроизводит проверку R5 («все обрывы — 503 на запрос service worker
    комплекта 107»), где попадания отбирались по метке отказа ``fault`` и пути.
    На пустом списке возвращает ``True`` — это и есть дефект.
    """
    expected = normalize_path(expected_path)
    hits = [r for r in records
            if isinstance(r, dict) and r.get('fault') and path_of(r) == expected]
    return all(h.get('status') == FAIL_STATUS
               and h.get('provenance') == EVIDENCE_PROVENANCE
               and h.get('generation') == generation for h in hits)


def journal_reasons(records):
    """Форма журнала и монотонность ``seq``."""
    reasons = []
    previous = None
    for index, record in enumerate(records, 1):
        if not isinstance(record, dict):
            reasons.append('запись %d — не объект журнала' % index)
            continue
        seq = record.get('seq')
        if not isinstance(seq, int) or isinstance(seq, bool):
            reasons.append('запись %d без целого seq' % index)
            continue
        if previous is not None and seq <= previous:
            reasons.append('журнал вне порядка seq: %s после %s' % (seq, previous))
        previous = seq
    return reasons


def break_generation(records):
    """Поколение из единственной разметки обрыва; None при её отсутствии."""
    for record in control_records(records, 'break'):
        value = record.get('generation')
        if isinstance(value, int) and not isinstance(value, bool):
            return value
    return None


def evaluate_break_phase(records, expected_path, group=TRIPLE):
    """Вердикт фазы сетевого отказа: break → первый recover, непустые тройки.

    Чистая функция: журнал в памяти, без сети, диска и часов. Судит только
    сетевой отказ фазы; завершение установки и чистоту сети не оценивает.

    Возвращает {'ok', 'verdict', 'path', 'phase', 'attempts', 'triples',
    'reasons'}; причины перечисляются все, а не первая.
    """
    expected = normalize_path(expected_path)
    result = {'ok': False, 'verdict': 'fail', 'path': expected,
              'phase': None, 'attempts': [], 'triples': 0, 'reasons': []}
    reasons = result['reasons']

    if not expected:
        reasons.append('не задан ожидаемый путь файла')
        return result
    if not isinstance(group, int) or isinstance(group, bool) or group < 1:
        reasons.append('неверный размер тройки: %r' % (group,))
        return result
    if not isinstance(records, list):
        reasons.append('журнал не список записей')
        return result
    reasons.extend(journal_reasons(records))
    if reasons:
        return result

    breaks = control_records(records, 'break')
    recovers = control_records(records, 'recover')
    if not breaks:
        reasons.append('нет разметки обрыва (control break)')
        return result
    if len(breaks) > 1:
        reasons.append('обрыв размечен %d раза, фаза неоднозначна' % len(breaks))
        return result
    marker = breaks[0]
    generation = marker.get('generation')
    if not isinstance(generation, int) or isinstance(generation, bool):
        reasons.append('в разметке обрыва нет целого поколения')
        return result
    fault = marker.get('fault')
    if not isinstance(fault, dict):
        reasons.append('в разметке обрыва нет вида отказа')
    else:
        if fault.get('kind') != 'http503':
            reasons.append('вид отказа не http503: %r' % (fault.get('kind'),))
        if normalize_path(fault.get('path')) != expected:
            reasons.append('обрыв размечен на другой файл: %r'
                           % (fault.get('path'),))
    if not recovers:
        reasons.append('нет возврата сети (control recover)')
        return result
    first_recover = recovers[0].get('seq')
    if first_recover <= marker.get('seq'):
        reasons.append('некорректный порядок: recover %s не позже break %s'
                       % (first_recover, marker.get('seq')))
        return result
    if reasons:
        return result

    early = [r for r in records
             if r.get('seq') < marker.get('seq') and path_of(r) == expected
             and r.get('provenance') == EVIDENCE_PROVENANCE
             and r.get('status') == FAIL_STATUS]
    if early:
        reasons.append('некорректный порядок: отказ 503 до обрыва (seq %s)'
                       % ', '.join(str(r.get('seq')) for r in early[:3]))
        return result

    phase = [r for r in records
             if marker.get('seq') < r.get('seq') < first_recover]
    result['phase'] = {'breakSeq': marker.get('seq'),
                       'recoverSeq': first_recover,
                       'generation': generation,
                       'records': len(phase)}
    hits = []
    for record in phase:
        if path_of(record) != expected:
            continue
        seq = record.get('seq')
        status = record.get('status')
        worker_fetch = (record.get('provenance') == EVIDENCE_PROVENANCE
                        and record.get('method') == EVIDENCE_METHOD)
        if status == SUCCESS_STATUS:
            reasons.append('успех файла в фазе (seq %s, provenance=%r)'
                           % (seq, record.get('provenance')))
            continue
        if not worker_fetch:
            continue
        missing = [name for name in COMPLETE_FIELDS
                   if record.get(name) in (None, '')]
        if missing:
            reasons.append('неполная попытка в фазе (seq %s): нет %s'
                           % (seq, ', '.join(missing)))
            continue
        if not isinstance(status, int) or isinstance(status, bool):
            reasons.append('статус попытки не целое (seq %s): %r'
                           % (seq, status))
            continue
        if status != FAIL_STATUS:
            reasons.append('попытка в фазе не 503 (seq %s): %r' % (seq, status))
            continue
        if record.get('generation') != generation:
            reasons.append('попытка не за файлом %s (seq %s): поколение %r'
                           % (generation, seq, record.get('generation')))
            continue
        if record.get('proxy') != EVIDENCE_PROXY:
            reasons.append('попытка не через прокси (seq %s): %r'
                           % (seq, record.get('proxy')))
            continue
        if record.get('dest') != EVIDENCE_DEST:
            reasons.append('это не fetch воркера (seq %s): dest=%r'
                           % (seq, record.get('dest')))
            continue
        hits.append({'seq': seq, 'status': status,
                     'generation': record.get('generation'),
                     'proxy': record.get('proxy'), 'dest': record.get('dest')})

    result['attempts'] = hits
    result['triples'] = len(hits) // group
    if not hits:
        reasons.append('в фазе нет ни одной попытки отказа (%d записей)'
                       % len(phase))
        return result
    if len(hits) % group:
        reasons.append('неполная тройка: попыток %d, нужно кратно %d'
                       % (len(hits), group))
        return result
    if not reasons:
        result['ok'] = True
        result['verdict'] = 'pass'
    return result


def read_journal(path):
    """Только чтение: (записи, ошибка открытия, число неразобранных строк)."""
    try:
        with open(path, 'rb') as handle:
            raw = handle.read()
    except OSError as error:
        return None, 'журнал не открыт: %s' % error, 0
    records, broken = [], 0
    for line in raw.decode('utf-8', errors='replace').splitlines():
        if not line.strip():
            continue
        try:
            records.append(json.loads(line))
        except ValueError:
            broken += 1
    return records, None, broken


# --------------------------------------------------------------------------
# Самопроверка: только память, синтетические записи, никаких путей стенда.
# --------------------------------------------------------------------------
PATH = 'qa/example-update-file.mjs'
GENERATION = 3


def _hit(seq, status=FAIL_STATUS, provenance=EVIDENCE_PROVENANCE,
         method=EVIDENCE_METHOD, generation=GENERATION, proxy=EVIDENCE_PROXY,
         dest=EVIDENCE_DEST, path='/' + PATH):
    return {'seq': seq, 'method': method, 'path': path, 'provenance': provenance,
            'dest': dest, 'generation': generation, 'proxy': proxy,
            'status': status, 'host': '127.0.0.1:1',
            'fault': 'http503' if status == FAIL_STATUS else None}


def _break(seq, path=PATH, kind='http503', generation=GENERATION):
    record = {'seq': seq, 'mode': 'control', 'action': 'break'}
    if generation is not None:
        record['generation'] = generation
    if kind is not None:
        record['fault'] = {'kind': kind, 'path': path, 'source': GENERATION - 1}
    return record


def _recover(seq):
    return {'seq': seq, 'mode': 'control', 'action': 'recover',
            'generation': GENERATION}


def _correct(seq=10):
    return [_break(seq), _hit(seq + 1), _hit(seq + 2), _hit(seq + 3),
            _recover(seq + 4), _recover(seq + 20)]


def _cases():
    """(имя, записи, ожидаемый ok, обязательный фрагмент причины)."""
    late = [_break(10), _recover(11), _hit(12), _hit(13), _hit(14)]
    api = [_break(10),
           {'seq': 11, 'provenance': 'api', 'method': 'POST', 'path': '/' + PATH,
            'status': FAIL_STATUS, 'generation': GENERATION},
           {'seq': 12, 'provenance': 'api', 'method': 'POST', 'path': '/' + PATH,
            'status': FAIL_STATUS, 'generation': GENERATION},
           {'seq': 13, 'provenance': 'api', 'method': 'POST', 'path': '/' + PATH,
            'status': FAIL_STATUS, 'generation': GENERATION},
           _recover(14)]
    by_fields = [_break(10), _hit(11), _hit(12), _hit(13), _recover(14)]
    by_fields[2]['proxy'] = None
    two = [_break(10), _hit(11), _hit(12), _recover(13)]
    success = [_break(10), _hit(11), _hit(12), _hit(13),
               _hit(14, status=SUCCESS_STATUS), _recover(15)]
    reordered = [_recover(9), _break(10), _hit(11), _hit(12), _hit(13)]
    unmarked = [_hit(11), _hit(12), _hit(13)]
    double = [_break(9), _break(10), _hit(11), _hit(12), _hit(13), _recover(14)]
    foreign = [_break(10, generation=GENERATION + 1), _hit(11), _hit(12),
               _hit(13), _recover(14)]
    other_file = [_break(10, path='qa/other-file.mjs'), _hit(11), _hit(12),
                  _hit(13), _recover(14)]
    page = [_break(10), _hit(11, provenance='page_sub', dest='script'),
            _hit(12, provenance='page_sub', dest='script'),
            _hit(13, provenance='page_sub', dest='script'), _recover(14)]
    shuffled = [_break(10), _hit(13), _hit(12), _hit(11), _recover(14)]
    no_kind = [_break(10, kind=None), _hit(11), _hit(12), _hit(13), _recover(14)]
    before = [_hit(5, status=SUCCESS_STATUS), _break(10), _hit(11),
              _hit(12), _hit(13), _recover(14)]
    between = [_break(10), _recover(11), _hit(12), _hit(13), _hit(14),
               _recover(20)]
    return (
        ('пустой журнал: старое all давало ложный успех', [], False,
         'control break'),
        ('верные три попытки отказа в фазе', _correct(), True, ''),
        ('ложный API 503 вместо загрузки воркера', api, False,
         'нет ни одной попытки'),
        ('поздний отказ после первого recover', late, False,
         'нет ни одной попытки'),
        ('неполная тройка: две попытки', two, False, 'неполная тройка'),
        ('неполная запись: нет прокси', by_fields, False, 'proxy'),
        ('успех файла внутри фазы', success, False, 'успех файла в фазе'),
        ('recover раньше break', reordered, False, 'некорректный порядок'),
        ('нет разметки обрыва', unmarked, False, 'control break'),
        ('обрыв размечен дважды', double, False, 'размечен'),
        ('попытки за чужим поколением', foreign, False, 'не за файлом'),
        ('обрыв размечен на другой файл', other_file, False, 'другой файл'),
        ('запросы страницы вместо воркера', page, False, 'нет ни одной попытки'),
        ('seq вне порядка', shuffled, False, 'вне порядка seq'),
        ('нет вида отказа в разметке', no_kind, False, 'вида отказа'),
        ('успех до обрыва не мешает фазе', before, True, ''),
        ('повтор recover при завершении не закрывает фазу раньше', between,
         False, 'нет ни одной попытки'),
    )


def self_test():
    failures = 0
    total = 0
    for name, records, expected_ok, mention in _cases():
        total += 1
        verdict = evaluate_break_phase(records, PATH)
        ok = verdict['ok']
        reasons = '; '.join(verdict['reasons']) or 'нет причин'
        if ok != expected_ok:
            failures += 1
            print('ПРОВАЛ  %s: ожидалось %s, получено %s (%s)'
                  % (name, 'pass' if expected_ok else 'fail',
                     'pass' if ok else 'fail', reasons))
            continue
        if mention and mention not in reasons:
            failures += 1
            print('ПРОВАЛ  %s: причина без «%s»: %s' % (name, mention, reasons))
            continue
        print('ок      %s: %s, попыток %d'
              % (name, 'pass' if ok else 'fail',
                 len(verdict['attempts'])))

    total += 1
    if legacy_r5_accepts([], PATH, GENERATION) is not True:
        failures += 1
        print('ПРОВАЛ  RED старой логики: all на пустом списке должен давать True')
    else:
        print('ок      RED старой логики: all на пустом списке даёт ложный успех')

    print('контролей %d, провалов %d' % (total, failures))
    return 0 if failures == 0 else 1


def main(argv):
    argv = list(argv)
    if '--self-test' in argv:
        return self_test()
    legacy = '--legacy-r5' in argv
    if legacy:
        argv.remove('--legacy-r5')
    generation = None
    if '--generation' in argv:
        index = argv.index('--generation')
        try:
            generation = int(argv[index + 1])
        except (IndexError, ValueError):
            print('неверное значение --generation')
            return 2
        del argv[index:index + 2]
    if len(argv) != 2:
        print('нужно: <журнал.jsonl> <ожидаемый путь> (или --self-test)')
        return 2
    journal, expected = argv
    records, error, broken = read_journal(journal)
    if error:
        print(error)
        return 2
    if broken:
        print('строк не разобрано: %d — журнал неполный, фаза не доказана'
              % broken)
        return 1
    if legacy:
        value = generation if generation is not None else break_generation(records)
        if value is None:
            print('нет поколения для старого правила')
            return 2
        accepted = legacy_r5_accepts(records, expected, value)
        hits = [r for r in records if isinstance(r, dict) and r.get('fault')
                and path_of(r) == normalize_path(expected)]
        print(json.dumps({'rule': 'r5-all', 'accepted': accepted,
                          'generation': value, 'hits': len(hits)},
                         ensure_ascii=False, indent=2))
        return 0 if accepted else 1
    verdict = evaluate_break_phase(records, expected)
    print(json.dumps(verdict, ensure_ascii=False, indent=2))
    return 0 if verdict['ok'] else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))