#!/usr/bin/env python3
"""Проверка реального JUnit XML от JVM-тестов Android-оболочки.

Зачем: шаг CI запускает `:app:testDirectDebugUnitTest`, но сам Gradle не
доказывает, что нужный сценарий действительно выполнился. Пустой каталог
отчётов, пропущенный набор, `skipped`, `failures`, `errors` и обрезанный
файл (в нём меньше `<testcase>`, чем объявлено в `tests=`) одинаково
выглядят как «зелёный» выход. Здесь это отдельная обязательная проверка.

Требования:
  * есть хотя бы один отчёт и в нём есть тесты (не пусто);
  * у каждого набора обязательны целые счётчики `tests`, `skipped`, `failures`,
    `errors`; `tests` совпадает с числом прямых `<testcase>` — отчёт полный,
    а объявленные счётчики совпадают с числом отмеченных тестов;
  * ни в одном наборе нет `skipped`/`failures`/`errors`, у самих тестов нет
    дочерних `<failure>`, `<error>`, `<skipped>`;
  * ровно один раз пройден сценарий обрыва загрузки `BundlePlanTest`
    «обрыв загрузки не переключает комплект» по точному имени и классу
    и именно в своём наборе (тест с этим classname в чужом наборе — отказ);
  * в наборе `BundlePlanTest` не меньше 45 разных непустых имён тестов
    этого класса: один тест обрыва вместо всего набора — не доказательство.

Общее число тестов намеренно не фиксируется: 45 — минимум, набор растёт
от задачи к задаче.
"""
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

BUNDLE_SUITE = "pro.iluxa.samosvaltest.BundlePlanTest"
ABORT_TEST = "обрыв загрузки не переключает комплект"
MIN_BUNDLE_TESTS = 45


def _as_int(value, where, problems):
    try:
        return int(value)
    except (TypeError, ValueError):
        problems.append(f"{where}: нечисловое значение tests={value!r}")
        return None


SUITE_COUNTERS = ("tests", "skipped", "failures", "errors")


def _counter(suite, field, where, problems):
    """Счётчик набора обязателен и должен быть целым числом."""
    raw = suite.get(field)
    if raw is None:
        problems.append(f"{where}: нет обязательного счётчика {field}")
        return None
    return _as_int(raw, f"{where} {field}", problems)


def validate(sources):
    """sources: {имя: текст XML}. Возвращает (problems, total_testcases)."""
    problems = []
    total = 0
    bundle_suite_seen = False
    abort_cases = []

    for name in sorted(sources):
        try:
            root = ET.fromstring(sources[name])
        except ET.ParseError as exc:
            problems.append(f"{name}: XML не разобран ({exc}) — отчёт обрезан?")
            continue

        if root.tag == "testsuite":
            suites = [root]
        elif root.tag == "testsuites":
            suites = [child for child in root if child.tag == "testsuite"]
            if not suites:
                problems.append(f"{name}: в <testsuites> нет ни одного набора")
                continue
        else:
            problems.append(f"{name}: корень {root.tag!r} не является JUnit-отчётом")
            continue

        for index, suite in enumerate(suites):
            where = f"{name}[{index}] {suite.get('name', '?')}"
            # Счётчики набора: все четыре обязательны, иначе набор неполный.
            counters = {
                field: _counter(suite, field, where, problems)
                for field in SUITE_COUNTERS
            }
            # Тесты набора — только его прямые <testcase>, без вложенных наборов.
            cases = [child for child in suite if child.tag == "testcase"]
            declared = counters["tests"]
            if declared is not None:
                if declared != len(cases):
                    problems.append(
                        f"{where}: объявлено tests={declared}, а <testcase> {len(cases)} — отчёт неполный"
                    )
                if declared == 0:
                    problems.append(f"{where}: пустой набор, тесты не выполнялись")
                total += len(cases)
            for field in ("failures", "errors", "skipped"):
                value = counters[field]
                if value:
                    problems.append(f"{where}: {field}={value} — есть непройденные тесты")
            failed = [case for case in cases if case.find("failure") is not None]
            errored = [case for case in cases if case.find("error") is not None]
            missed = [case for case in cases if case.find("skipped") is not None]
            for field, verb, actual in (
                ("failures", "упал", failed),
                ("errors", "с ошибкой", errored),
                ("skipped", "пропущен", missed),
            ):
                if actual:
                    names = ", ".join(f"«{case.get('name')}»" for case in actual)
                    problems.append(f"{where}: тест {names} {verb}")
                if counters[field] is not None and counters[field] != len(actual):
                    problems.append(
                        f"{where}: счётчик {field}={counters[field]}, "
                        f"а отмечено {len(actual)} — отчёт неполный"
                    )
            is_bundle = suite.get("name") == BUNDLE_SUITE
            if is_bundle:
                bundle_suite_seen = True
                own = [case for case in cases if case.get("classname") == BUNDLE_SUITE]
                foreign = [case for case in cases if case.get("classname") != BUNDLE_SUITE]
                for case in foreign:
                    problems.append(
                        f"{where}: тест «{case.get('name')}» с чужим классом "
                        f"{case.get('classname')!r} внутри набора {BUNDLE_SUITE}"
                    )
                names = [(case.get("name") or "").strip() for case in own]
                if "" in names:
                    problems.append(f"{where}: у теста этого класса пустое имя")
                if len(names) != len(set(names)):
                    problems.append(
                        f"{where}: повторяющиеся имена тестов — "
                        f"{len(names) - len(set(names))} повторов"
                    )
                distinct = {name for name in names if name}
                if len(distinct) < MIN_BUNDLE_TESTS:
                    problems.append(
                        f"{where}: разных непустых имён тестов {len(distinct)}, "
                        f"нужно не меньше {MIN_BUNDLE_TESTS} — набор проверки неполный"
                    )
            for case in cases:
                classname = case.get("classname")
                if classname == BUNDLE_SUITE and not is_bundle:
                    problems.append(
                        f"{where}: тест «{case.get('name')}» с classname {BUNDLE_SUITE} "
                        f"лежит в чужом наборе — связь теста с набором неверна"
                    )
                if is_bundle and case.get("name") == ABORT_TEST and classname == BUNDLE_SUITE:
                    abort_cases.append(
                        (f"{name}: {case.get('time', '?')} с", case.find("failure") is not None
                         or case.find("error") is not None)
                    )

    if not bundle_suite_seen:
        problems.append(f"нет набора {BUNDLE_SUITE} — поведенческая проверка не запускалась")
    if not abort_cases:
        problems.append(
            f"сценарий «{ABORT_TEST}» ({BUNDLE_SUITE}) не выполнялся ни разу"
        )
    elif len(abort_cases) > 1:
        # О дублях не пишем «пройден»: часть выполнений могла упасть.
        failed_count = sum(1 for _, failed in abort_cases if failed)
        problems.append(
            f"сценарий «{ABORT_TEST}» встретился {len(abort_cases)} раз вместо одного "
            f"(упавших из них: {failed_count}): {[where for where, _ in abort_cases]}"
        )
    if total == 0 and not problems:
        problems.append("в отчётах ноль тестов")
    return problems, total


def collect(directory):
    sources = {}
    for path in sorted(Path(directory).rglob("*.xml")):
        if path.is_file():
            sources[str(path)] = path.read_text(encoding="utf-8", errors="replace")
    return sources


def _self_test():
    """Отрицательные случаи строятся в памяти, на диск ничего не пишется."""
    def suite(tests, cases, failures="0", errors="0", skipped="0", name=BUNDLE_SUITE,
              cut=0):
        # skipped=None означает, что счётчика в наборе нет вовсе.
        counters = [f'tests="{tests}"']
        if skipped is not None:
            counters.append(f'skipped="{skipped}"')
        counters += [f'failures="{failures}"', f'errors="{errors}"']
        body = "".join(cases)
        if cut:
            body = body[:cut]
        return (
            f'<?xml version="1.0" encoding="UTF-8"?>\n'
            f'<testsuite name="{name}" {" ".join(counters)}>'
            f"<properties/>{body}"
            + ("" if cut else "</testsuite>")
        )

    def testsuites(*parts):
        head = '<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>'
        # Внутренние отчёты уже содержат объявление XML — оставляем только набор.
        inner = "".join(p.split("?>\n", 1)[1] for p in parts)
        return head + inner + "</testsuites>"

    def case(name=ABORT_TEST, cls=BUNDLE_SUITE, inner=""):
        return f'<testcase name="{name}" classname="{cls}" time="0.01">{inner}</testcase>'

    def bundle_cases(count, extra=()):
        # count разных непустых имён; первое — точный тест обрыва.
        names = [ABORT_TEST] + [f"сценарий №{i}" for i in range(2, count + 1)]
        return [case(name) for name in names] + list(extra)

    good = {"ok.xml": suite(45, bundle_cases(45))}
    cases = {
        "good": (good, 0),
        "failures": ({"a.xml": suite(2, [case(), case("x")], failures="1")}, 1),
        "errors": ({"a.xml": suite(2, [case(), case("x")], errors="1")}, 1),
        "skipped": ({"a.xml": suite(2, [case(), case("x")], skipped="1")}, 1),
        "empty": ({"a.xml": suite(0, [])}, 1),
        "incomplete": ({"a.xml": suite(3, [case(), case("x")])}, 1),
        "truncated": ({"a.xml": suite(2, [case(), case("x")], cut=120)}, 1),
        "no-abort-test": ({"a.xml": suite(1, [case("другой сценарий")])}, 1),
        "wrong-class": ({"a.xml": suite(1, [case(cls="pro.iluxa.OtherTest")])}, 1),
        "duplicate": ({"a.xml": suite(2, [case(), case()])}, 1),
        "no-reports": ({}, 1),
        "child-failure": ({"a.xml": suite(1, [case(inner="<failure/>")])}, 1),
        # Ложные успехи R1: считались пройденными, хотя доказательства нет.
        # 1) В правильном отчёте нет счётчика skipped — набор неполный.
        "missing-skipped": ({"a.xml": suite(2, [case(), case("x")], skipped=None)}, 1),
        # 2) Ожидаемый тест лежит в чужом наборе, а BundlePlanTest его не содержит.
        "split-suites": (
            {"a.xml": testsuites(
                suite(1, [case("другой сценарий")]),
                suite(1, [case()], name="pro.iluxa.samosvaltest.OtherTest"),
            )},
            1,
        ),
        # 3) Тест с classname BundlePlanTest не может жить в другом наборе.
        "stray-classname": (
            {"a.xml": testsuites(
                suite(1, [case()]),
                suite(1, [case("другой сценарий")], name="pro.iluxa.samosvaltest.OtherTest"),
            )},
            1,
        ),
        # Ложный успех R2: в наборе один тест обрыва вместо полного набора.
        "single-test": ({"a.xml": suite(1, bundle_cases(1))}, 1),
        "44-tests": ({"a.xml": suite(44, bundle_cases(44))}, 1),
        # 45 и 46 — годные: общее число тестов не фиксируется.
        "45-tests": ({"a.xml": suite(45, bundle_cases(45))}, 0),
        "46-tests": ({"a.xml": suite(46, bundle_cases(46))}, 0),
        # Повтор имени уменьшает число разных тестов — отказ.
        "duplicate-name": (
            {"a.xml": suite(46, bundle_cases(45, extra=[case("сценарий №2")]))},
            1,
        ),
        # Тест чужого класса внутри набора BundlePlanTest не считается его тестом.
        "foreign-class-in-suite": (
            {"a.xml": suite(45, bundle_cases(44, extra=[case("чужой", cls="pro.iluxa.OtherTest")]))},
            1,
        ),
    }
    failures = []
    for label, (sources, expected) in cases.items():
        problems, _ = validate(sources)
        if bool(problems) != bool(expected):
            failures.append(f"{label}: ожидалось проблем {expected}, получено {problems}")
    if failures:
        raise SystemExit("self-test провален: " + "; ".join(failures))
    print(f"self-test ok: {len(cases)} случаев в памяти (1 зелёный, {len(cases) - 1} отказов)")


def main(argv):
    if argv[1:] == ["--self-test"]:
        _self_test()
        return 0
    if len(argv) != 2:
        print("usage: junit-report.py <results-dir> | --self-test", file=sys.stderr)
        return 2
    directory = argv[1]
    sources = collect(directory)
    if not sources:
        print(f"нет JUnit XML в {directory}: JVM-тесты не выполнялись", file=sys.stderr)
        return 1
    problems, total = validate(sources)
    if problems:
        for problem in problems:
            print("ОТКАЗ: " + problem, file=sys.stderr)
        return 1
    print(f"файлов отчёта: {len(sources)}; тестов: {total}; "
          f"«{ABORT_TEST}» выполнен один раз, без ошибок и пропусков")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
