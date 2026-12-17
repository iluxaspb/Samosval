#!/usr/bin/env python3
"""№49: автономная проверка фазы сетевого отказа при обновлении.

Что доказывает этот модуль
--------------------------
Только одну фазу журнала собственного origin-прокси: от разметки
``control break`` до ПЕРВОГО ``control recover``. Внутри этой фазы должен быть
непустой набор полных троек настоящих загрузок service worker
(``provenance='sw_fetch'``, ``method='GET'``, ``dest='empty'``), которые прошли
через локальный прокси (``proxy='absolute'``) за файлом ожидаемого поколения и
получили отказ ``HTTP 503`` с меткой ``fault='http503'`` и ``bytes`` строго
целым нулём. ``host`` попаданий сверяется с единственной разметкой
``control start`` до обрыва: origin и port обязаны совпасть, адрес — только
127.0.0.1. Поколение должно быть целым и в разметке, и в каждом попадании, а
явно заданное ``--generation`` — совпасть с разметкой.

Тройки считаются внутри отрезка установки: загрузка ``sw_script`` нужного
поколения закрывает отрезок, поэтому 1+2 попадания по разные стороны от неё не
склеиваются в тройку. Размер тройки строго 3. Времени здесь нет: отметки ``ts``
не читаются, эвристик по времени нет. Идентификатора установки в журнале тоже
нет, поэтому число попаданий доказывает только количество ответов 503, а
принадлежность их одной установке — лишь в пределах отрезка между двумя
загрузками воркера.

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
EVIDENCE_FAULT = 'http503'
EVIDENCE_BYTES = 0
LOOPBACK_HOST = '127.0.0.1'
WORKER_SCRIPT_PROVENANCE = 'sw_script'
COMPLETE_FIELDS = ('seq', 'provenance', 'method', 'path', 'dest', 'status',
                   'generation', 'proxy', 'fault', 'bytes', 'host')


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


def is_int(value):
    """Целое число без подмены bool и без дробных значений вида 107.0."""
    return isinstance(value, int) and not isinstance(value, bool)


def origin_parts(origin):
    """('127.0.0.1', 34199) из 'http://127.0.0.1:34199'; иначе (None, None)."""
    if not isinstance(origin, str):
        return None, None
    text = origin.strip()
    if not text.startswith('http://') or '/' in text[len('http://'):]:
        return None, None
    host, sep, port = text[len('http://'):].rpartition(':')
    if not sep or not host or not port.isdigit():
        return None, None
    return host, int(port)


def install_host(records, limit_seq, reasons):
    """host единственной разметки control start до обрыва: только 127.0.0.1.

    По этому host сверяются попадания фазы. Второй start или чужой адрес —
    отказ: иначе 503 с чужого стенда прошёл бы как отказ нужного origin.
    """
    starts = [r for r in records
              if is_control(r) and r.get('action') == 'start'
              and r.get('seq') < limit_seq]
    if len(starts) != 1:
        reasons.append('control start до обрыва не один: %d' % len(starts))
        return None
    start = starts[0]
    host, port = origin_parts(start.get('origin'))
    if host is None:
        reasons.append('control start без разбираемого origin: %r'
                       % (start.get('origin'),))
        return None
    if start.get('port') != port:
        reasons.append('origin и port control start расходятся: %r != %r'
                       % (start.get('origin'), start.get('port')))
        return None
    if host != LOOPBACK_HOST:
        reasons.append('control start не на 127.0.0.1: %r' % (host,))
        return None
    return '%s:%d' % (host, port)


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


def evaluate_break_phase(records, expected_path, group=TRIPLE, generation=None):
    """Вердикт фазы сетевого отказа: break → первый recover, непустые тройки.

    Чистая функция: журнал в памяти, без сети, диска и часов. Судит только
    сетевой отказ фазы; завершение установки и чистоту сети не оценивает.

    Требования к попаданию: полная запись ``sw_fetch GET`` за ожидаемым файлом,
    ``dest='empty'``, ``proxy='absolute'``, ``fault='http503'``, ``bytes`` —
    строго целый 0, поколение — целое из разметки обрыва (и из явного
    ``generation``, если он задан), ``host`` — из единственной разметки
    ``control start`` до обрыва (только 127.0.0.1). Тройки считаются внутри
    отрезка установки: новый ``sw_script`` нужного поколения начинает новый
    отрезок, и неполные тройки по разные стороны от него не склеиваются.

    Времени здесь нет: отметки ``ts`` не читаются. Идентификатора установки в
    журнале тоже нет, поэтому число попаданий доказывает только количество
    ответов 503, а принадлежность их одной установке — лишь в пределах отрезка
    между двумя загрузками воркера.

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
    if not is_int(group) or group != TRIPLE:
        reasons.append('размер группы строго %d, получено %r'
                       % (TRIPLE, group))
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
    marker_generation = marker.get('generation')
    if not is_int(marker_generation):
        reasons.append('в разметке обрыва нет целого поколения: %r'
                       % (marker_generation,))
        return result
    fault = marker.get('fault')
    if not isinstance(fault, dict):
        reasons.append('в разметке обрыва нет вида отказа')
    else:
        if fault.get('kind') != EVIDENCE_FAULT:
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
    host = install_host(records, marker.get('seq'), reasons)
    if generation is not None:
        if not is_int(generation):
            reasons.append('явное поколение не целое: %r' % (generation,))
        elif generation != marker_generation:
            reasons.append('явное поколение %s не совпало с разметкой %s'
                           % (generation, marker_generation))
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
                       'generation': marker_generation,
                       'host': host,
                       'records': len(phase),
                       'segments': []}
    segments = [[]]
    for record in phase:
        if (record.get('provenance') == WORKER_SCRIPT_PROVENANCE
                and record.get('generation') == marker_generation):
            segments.append([])
            continue
        if path_of(record) != expected:
            continue
        seq = record.get('seq')
        status = record.get('status')
        if status == SUCCESS_STATUS:
            reasons.append('успех файла в фазе (seq %s, provenance=%r)'
                           % (seq, record.get('provenance')))
            continue
        if not (record.get('provenance') == EVIDENCE_PROVENANCE
                and record.get('method') == EVIDENCE_METHOD):
            continue
        missing = [name for name in COMPLETE_FIELDS
                   if record.get(name) in (None, '')]
        if missing:
            reasons.append('неполная попытка в фазе (seq %s): нет %s'
                           % (seq, ', '.join(missing)))
            continue
        if not is_int(status):
            reasons.append('статус попытки не целое (seq %s): %r'
                           % (seq, status))
            continue
        if status != FAIL_STATUS:
            reasons.append('попытка в фазе не 503 (seq %s): %r' % (seq, status))
            continue
        hit_generation = record.get('generation')
        if not is_int(hit_generation):
            reasons.append('поколение попытки не целое (seq %s): %r'
                           % (seq, hit_generation))
            continue
        if hit_generation != marker_generation:
            reasons.append('попытка не за файлом %s (seq %s): поколение %r'
                           % (marker_generation, seq, hit_generation))
            continue
        if record.get('proxy') != EVIDENCE_PROXY:
            reasons.append('попытка не через прокси (seq %s): %r'
                           % (seq, record.get('proxy')))
            continue
        if record.get('dest') != EVIDENCE_DEST:
            reasons.append('это не fetch воркера (seq %s): dest=%r'
                           % (seq, record.get('dest')))
            continue
        if record.get('fault') != EVIDENCE_FAULT:
            reasons.append('чужой fault в попытке (seq %s): %r'
                           % (seq, record.get('fault')))
            continue
        size = record.get('bytes')
        if not is_int(size) or size != EVIDENCE_BYTES:
            reasons.append('bytes не целый 0 (seq %s): %r' % (seq, size))
            continue
        if record.get('host') != host:
            reasons.append('host попытки не из control start (seq %s): %r'
                           % (seq, record.get('host')))
            continue
        segments[-1].append({'seq': seq, 'status': status,
                             'generation': hit_generation,
                             'proxy': record.get('proxy'),
                             'dest': record.get('dest'),
                             'fault': record.get('fault'),
                             'bytes': size, 'host': record.get('host')})

    hits = [hit for segment in segments for hit in segment]
    result['attempts'] = hits
    result['phase']['segments'] = [len(segment) for segment in segments]
    result['triples'] = sum(len(segment) // TRIPLE for segment in segments
                            if segment)
    if not hits:
        reasons.append('в фазе нет ни одной попытки отказа (%d записей)'
                       % len(phase))
        return result
    for segment in segments:
        if segment and len(segment) % TRIPLE:
            reasons.append('неполная тройка в отрезке установки (seq %s): '
                           'попыток %d'
                           % (', '.join(str(hit['seq']) for hit in segment[:3]),
                              len(segment)))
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
PORT = 1
HOST = '127.0.0.1:%d' % PORT
ORIGIN = 'http://%s' % HOST


def _hit(seq, status=FAIL_STATUS, provenance=EVIDENCE_PROVENANCE,
         method=EVIDENCE_METHOD, generation=GENERATION, proxy=EVIDENCE_PROXY,
         dest=EVIDENCE_DEST, path='/' + PATH, fault=EVIDENCE_FAULT,
         size=EVIDENCE_BYTES, host=HOST):
    return {'seq': seq, 'method': method, 'path': path, 'provenance': provenance,
            'dest': dest, 'generation': generation, 'proxy': proxy,
            'status': status, 'host': host, 'bytes': size,
            'fault': fault if status == FAIL_STATUS else None}


def _hit_without(seq, name):
    record = _hit(seq)
    del record[name]
    return record


def _start(seq, port=PORT, origin=None, generation=GENERATION):
    return {'seq': seq, 'mode': 'control', 'action': 'start', 'port': port,
            'origin': ORIGIN if origin is None else origin,
            'generation': generation}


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


def _script(seq, generation=GENERATION):
    return {'seq': seq, 'method': 'GET', 'path': '/sw-working-test.js',
            'provenance': 'sw_script', 'dest': 'serviceworker',
            'generation': generation, 'proxy': 'absolute', 'status': 200}


def _with_start(records, seq=2):
    return [_start(seq)] + list(records)


def _correct(seq=10):
    return [_start(seq - 8), _break(seq), _hit(seq + 1), _hit(seq + 2),
            _hit(seq + 3), _recover(seq + 4), _recover(seq + 20)]


def _cases():
    """(имя, записи, ожидаемый ok, обязательный фрагмент причины)."""
    late = _with_start([_break(10), _recover(11), _hit(12), _hit(13),
                        _hit(14)])
    api = _with_start([_break(10),
                       {'seq': 11, 'provenance': 'api', 'method': 'POST',
                        'path': '/' + PATH, 'status': FAIL_STATUS,
                        'generation': GENERATION},
                       {'seq': 12, 'provenance': 'api', 'method': 'POST',
                        'path': '/' + PATH, 'status': FAIL_STATUS,
                        'generation': GENERATION},
                       {'seq': 13, 'provenance': 'api', 'method': 'POST',
                        'path': '/' + PATH, 'status': FAIL_STATUS,
                        'generation': GENERATION},
                       _recover(14)])
    by_fields = [_break(10), _hit(11), _hit(12), _hit(13), _recover(14)]
    by_fields[2]['proxy'] = None
    by_fields = _with_start(by_fields)
    two = _with_start([_break(10), _hit(11), _hit(12), _recover(13)])
    success = _with_start([_break(10), _hit(11), _hit(12), _hit(13),
                           _hit(14, status=SUCCESS_STATUS), _recover(15)])
    reordered = _with_start([_recover(9), _break(10), _hit(11), _hit(12),
                             _hit(13)])
    unmarked = _with_start([_hit(11), _hit(12), _hit(13)])
    double = _with_start([_break(9), _break(10), _hit(11), _hit(12), _hit(13),
                          _recover(14)])
    foreign = _with_start([_break(10, generation=GENERATION + 1), _hit(11),
                           _hit(12), _hit(13), _recover(14)])
    other_file = _with_start([_break(10, path='qa/other-file.mjs'), _hit(11),
                              _hit(12), _hit(13), _recover(14)])
    page = _with_start([_break(10),
                        _hit(11, provenance='page_sub', dest='script'),
                        _hit(12, provenance='page_sub', dest='script'),
                        _hit(13, provenance='page_sub', dest='script'),
                        _recover(14)])
    shuffled = _with_start([_break(10), _hit(13), _hit(12), _hit(11),
                            _recover(14)])
    no_kind = _with_start([_break(10, kind=None), _hit(11), _hit(12), _hit(13),
                           _recover(14)])
    before = _with_start([_hit(5, status=SUCCESS_STATUS), _break(10), _hit(11),
                          _hit(12), _hit(13), _recover(14)])
    between = _with_start([_break(10), _recover(11), _hit(12), _hit(13),
                           _hit(14), _recover(20)])
    no_fault = _with_start([_break(10), _hit_without(11, 'fault'), _hit(12),
                            _hit(13), _recover(14)])
    other_fault = _with_start([_break(10), _hit(11, fault='dropped'), _hit(12),
                               _hit(13), _recover(14)])
    nonzero_bytes = _with_start([_break(10), _hit(11, size=12), _hit(12),
                                 _hit(13), _recover(14)])
    string_bytes = _with_start([_break(10), _hit(11, size='0'), _hit(12),
                                _hit(13), _recover(14)])
    alien_host = _with_start([_break(10), _hit(11, host='127.0.0.1:2'),
                              _hit(12), _hit(13), _recover(14)])
    no_start = [_break(10), _hit(11), _hit(12), _hit(13), _recover(14)]
    two_starts = [_start(2), _start(3), _break(10), _hit(11), _hit(12),
                  _hit(13), _recover(14)]
    alien_origin = [_start(2, origin='http://localhost:1'), _break(10),
                    _hit(11), _hit(12), _hit(13), _recover(14)]
    split_origin = [_start(2, origin='http://127.0.0.1:2'), _break(10),
                    _hit(11), _hit(12), _hit(13), _recover(14)]
    glue = [_start(2), _break(10), _hit(11), _script(12), _hit(13), _hit(14),
            _recover(15)]
    two_installs = [_start(2), _break(10), _hit(11), _hit(12), _hit(13),
                    _script(14), _hit(15), _hit(16), _hit(17), _recover(18)]
    float_hit = [_start(2), _break(10),
                 _hit(11, generation=float(GENERATION)), _hit(12), _hit(13),
                 _recover(14)]
    float_marker = [_start(2), _break(10, generation=float(GENERATION)),
                    _hit(11), _hit(12), _hit(13), _recover(14)]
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
        ('попадание без метки отказа', no_fault, False, 'fault'),
        ('чужой вид отказа в попадании', other_fault, False, 'fault'),
        ('ненулевые bytes', nonzero_bytes, False, 'bytes'),
        ('bytes строкой', string_bytes, False, 'bytes'),
        ('чужой host попадания', alien_host, False, 'host'),
        ('нет control start', no_start, False, 'control start'),
        ('два control start', two_starts, False, 'control start'),
        ('start не на 127.0.0.1', alien_origin, False, '127.0.0.1'),
        ('origin и port расходятся', split_origin, False, 'origin'),
        ('нельзя склеить 1+2 в тройку', glue, False, 'неполная тройка'),
        ('полные тройки двух установок', two_installs, True, ''),
        ('дробное поколение попадания', float_hit, False, 'поколен'),
        ('дробное поколение в разметке', float_marker, False, 'поколен'),
        ('размер группы не 3', _correct(), False, 'размер группы',
         {'group': 4}),
        ('явное поколение не совпало', _correct(), False, 'явное поколение',
         {'generation': GENERATION + 1}),
    )


def self_test():
    failures = 0
    total = 0
    for case in _cases():
        name, records, expected_ok, mention = case[:4]
        options = case[4] if len(case) > 4 else {}
        total += 1
        verdict = evaluate_break_phase(records, PATH, **options)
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
    verdict = evaluate_break_phase(records, expected, generation=generation)
    print(json.dumps(verdict, ensure_ascii=False, indent=2))
    return 0 if verdict['ok'] else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))