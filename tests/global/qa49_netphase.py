#!/usr/bin/env python3
"""№49, R4: раздельный учёт старта браузера и приложения.

Зачем
-----
В прогоне R2 (каталог qa49-sw-r2-fbd8f122) браузер сам, ещё до создания
контекста и до любой навигации, инициировал CONNECT на www.gstatic.com:443,
локальный запрещающий прокси ответил 403. Правило R2 «любой proxy_connect или
proxy_external фатален» рубило прогон на этом стартовом запросе: итоговый код 2,
доказательства поведения не собраны, а сохранённого proxyBlocks в ветке
остановки нет вовсе.

Что здесь
---------
Чистый модуль без браузера, сервера и сети. Он делит журнал Origin по явной
границе seq, зафиксированной ДО создания тестового browser.new_context:

    startup — seq <= boundary (жизнь браузера до контекста сценария);
    app     — seq >  boundary (всё, что делает приложение и его service worker).

Правила вердикта (строгие, ослаблений нет):

1. Продолжать сбор доказательств поведения можно только при 0 или ровно одном
   подтверждённом blocked CONNECT 403 ДО границы. Подтверждённый — это запись
   provenance='proxy_connect', method='CONNECT', status=403, blocked=True.
2. Фатально всё остальное: любой второй такой запрос, повтор того же адреса,
   другой адрес, иной вид запроса (proxy_external, GET), CONNECT с иным
   статусом или без blocked=True, ЛЮБАЯ внешняя попытка после границы (в том
   числе тот же адрес) и любой перехват context.route.
3. Общий вердикт сетевой чистоты строгий: 'clean' — только при полном
   отсутствии внешних попыток. Один допущенный стартовый CONNECT даёт
   'startup-artifact': поведение собирается, но код возврата ненулевой (4).
   Фатал даёт 'dirty' и код 2. 'clean' с красным поведением даёт код 1.
4. Итог считается по журналу, СВЕРЕННОМУ С ДИСКОМ после закрытия браузера:
   память Origin и файл qa49-requests.jsonl обязаны совпасть запись в запись.

Коды возврата: 0 — чисто и поведение зелёное; 1 — чисто, поведение красное;
2 — фатал сети или ранняя остановка прогона; 3 — внутренняя ошибка сценария;
4 — поведение собрано, но старт оставил один допущенный CONNECT 403.
"""
from __future__ import annotations

import hashlib
import json

EXTERNAL_PROVENANCE = ('proxy_connect', 'proxy_external')


def is_external(record) -> bool:
    """Запись журнала о попытке уйти мимо своего origin."""
    return record.get('provenance') in EXTERNAL_PROVENANCE


def ledger_mark(origin) -> int:
    """Последний seq журнала: граница «старт | приложение».

    Берётся под замком Origin через публичный snapshot(), без новых членов
    имитатора. Вызывается ДО browser.new_context.
    """
    records = origin.snapshot()
    if not records:
        return 0
    return int(records[-1].get('seq') or 0)


def segment_of(record, boundary):
    """'startup' до границы включительно, 'app' после неё."""
    seq = record.get('seq')
    if not isinstance(seq, int) or boundary is None:
        return 'unknown'
    return 'startup' if seq <= boundary else 'app'


def admitted_form(record) -> bool:
    """Единственная допустимая на старте форма: blocked CONNECT 403."""
    return (record.get('provenance') == 'proxy_connect'
            and record.get('method') == 'CONNECT'
            and record.get('status') == 403
            and record.get('blocked') is True)


def address_of(record) -> str:
    return str(record.get('raw_target') or record.get('host') or '')


def summarize(external, boundary) -> dict:
    def block(segment_name):
        own = [r for r in external if segment_of(r, boundary) == segment_name]
        good = [r for r in own if admitted_form(r)]
        return {
            'count': len(good),
            'items': [dict(r) for r in good],
            'addresses': [address_of(r) for r in good],
            'other': len(own) - len(good),
        }
    return {'startup': block('startup'), 'app': block('app')}


def evaluate(records, boundary, external_requests=(), journal=None, final=True) -> dict:
    """Разбор журнала по границе и причины фатала. Ничего не запускает.

    final=False — промежуточный разбор (до закрытия браузера): сверки с диском
    ещё нет, и её отсутствие не считается нарушением. Итоговый вердикт всегда
    считается только с final=True и сверенным журналом.
    """
    external = [r for r in records if is_external(r)]
    reasons = []

    if boundary is None:
        reasons.append('граница старта не зафиксирована до browser.new_context')

    for record in external:
        segment = segment_of(record, boundary)
        where = 'seq %s' % record.get('seq')
        if segment == 'app':
            reasons.append('после границы (%s): %s %s status=%s'
                           % (where, record.get('provenance'), address_of(record),
                              record.get('status')))
        elif segment == 'unknown':
            reasons.append('неизвестный сегмент (%s): %s' % (where, record))
        elif not admitted_form(record):
            reasons.append('старт: не blocked CONNECT 403 (%s): provenance=%s method=%s '
                           'status=%s blocked=%s'
                           % (where, record.get('provenance'), record.get('method'),
                              record.get('status'), record.get('blocked')))

    summary = summarize(external, boundary)
    startup = summary['startup']
    app = summary['app']
    limit = startup['count']
    if limit > 1:
        reasons.append('старт: допускается только один CONNECT 403, получено %d' % limit)
        seen = {}
        for address in startup['addresses']:
            seen[address] = seen.get(address, 0) + 1
        for address, count in sorted(seen.items()):
            if count > 1:
                reasons.append('старт: повтор адреса %s (%d)' % (address, count))

    if external_requests:
        first = external_requests[0] if isinstance(external_requests[0], dict) else {}
        reasons.append('перехвачено context.route: %d (первый: %s)'
                       % (len(external_requests), first.get('url', '')))

    if final:
        if journal is None:
            reasons.append('журнал не сверен с диском после закрытия браузера')
        elif not journal.get('same'):
            reasons.append('журнал на диске не совпал с памятью: '
                           + str(journal.get('detail') or 'без подробностей'))

    admitted = not reasons
    if reasons:
        verdict = 'dirty'
    elif limit == 1:
        verdict = 'startup-artifact'
    else:
        verdict = 'clean'
    return {
        'boundary': boundary,
        'startup': startup,
        'app': app,
        'intercepted': list(external_requests),
        'external': [dict(r) for r in external],
        'admittedRecords': [dict(r) for r in startup['items']],
        'journal': journal,
        'reasons': reasons,
        'admitted': admitted,
        'netVerdict': verdict,
    }


def canonical(record) -> str:
    return json.dumps(record, sort_keys=True, ensure_ascii=False, default=str)


def reconcile(memory_records, disk_records, journal_problem=None) -> dict:
    """Сверка памяти Origin с файлом журнала: запись в запись."""
    base = {'same': False, 'detail': '', 'lines': len(disk_records),
            'memoryLines': len(memory_records)}
    if journal_problem:
        return dict(base, detail=str(journal_problem))
    if len(memory_records) != len(disk_records):
        return dict(base, detail='строк в памяти %d, на диске %d'
                    % (len(memory_records), len(disk_records)))
    for index, (left, right) in enumerate(zip(memory_records, disk_records), 1):
        if canonical(left) != canonical(right):
            return dict(base, detail='запись %d (seq %s) не совпала'
                        % (index, left.get('seq')))
    return dict(base, same=True)


def read_journal(path):
    """Только чтение: [(records, проблема, sha256 файла)]."""
    try:
        with open(path, 'rb') as handle:
            raw = handle.read()
        digest = hashlib.sha256(raw).hexdigest()
    except OSError as error:
        return [], 'журнал не открыт: ' + str(error), None
    records, broken = [], 0
    for line in raw.decode('utf-8', errors='replace').splitlines():
        if not line.strip():
            continue
        try:
            records.append(json.loads(line))
        except ValueError:
            broken += 1
    problem = ('строк не разобрано: %d' % broken) if broken else None
    return records, problem, digest


def settle(evaluated, checks_failed, base_code) -> dict:
    """Итоговые вердикты: сетевая чистота отдельно, поведение отдельно."""
    reasons = list(evaluated['reasons'])
    journal = evaluated.get('journal') or {}
    journal_bad = not journal.get('same')
    fatal = bool(reasons) or journal_bad
    net_verdict = 'dirty' if fatal else evaluated['netVerdict']
    if base_code in (2, 3) or fatal:
        behaviour = 'not-collected'
    else:
        behaviour = 'fail' if checks_failed else 'pass'
    if base_code == 3:
        code = 3
    elif fatal:
        code = 2
    elif base_code == 2:
        code = 2
    elif net_verdict != 'clean':
        code = 4
    else:
        code = 0 if checks_failed == 0 else 1
    return {
        'netVerdict': net_verdict,
        'behaviourVerdict': behaviour,
        'evidenceCollected': behaviour != 'not-collected' and evaluated['admitted'],
        'exitCode': code,
        'fatal': fatal,
        'reasons': reasons,
        'proxyBlocks': [dict(r) for r in evaluated['external']],
    }