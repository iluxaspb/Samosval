#!/usr/bin/env python3
"""Проверка реального JUnit XML от JVM-тестов Android-оболочки.

Зачем: шаг CI запускает `:app:testDirectDebugUnitTest`, но сам Gradle не
доказывает, что нужный сценарий действительно выполнился. Пустой каталог
отчётов, пропущенный набор, `skipped`, `failures`, `errors` и обрезанный
файл (в нём меньше `<testcase>`, чем объявлено в `tests=`) одинаково
выглядят как «зелёный» выход. Здесь это отдельная обязательная проверка.

Требования:
  * есть хотя бы один отчёт и в нём есть тесты (не пусто);
  * в каждом наборе `tests` совпадает с числом `<testcase>` — отчёт полный;
  * ни в одном наборе нет `skipped`/`failures`/`errors`, у самих тестов нет
    дочерних `<failure>`, `<error>`, `<skipped>`;
  * ровно один раз пройден сценарий обрыва загрузки `BundlePlanTest`
    «обрыв загрузки не переключает комплект» по точному имени и классу.

Число тестов намеренно не фиксируется: набор растёт от задачи к задаче.
"""
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

BUNDLE_SUITE = "pro.iluxa.samosvaltest.BundlePlanTest"
ABORT_TEST = "обрыв загрузки не переключает комплект"


def _as_int(value, where, problems):
    try:
        return int(value)
    except (TypeError, ValueError):
        problems.append(f"{where}: нечисловое значение tests={value!r}")
        return None


def validate(sources):
    """sources: {имя: текст XML}. Возвращает (problems, total_testcases)."""
    problems = []
    total = 0
    bundle_suite_seen = False
    abort_hits = []

    for name in sorted(sources):
        try:
            root = ET.fromstring(sources[name])
        except ET.ParseError as exc:
            problems.append(f"{name}: XML не разобран ({exc}) — отчёт обрезан?")
            continue

        suites = [root] if root.tag == "testsuite" else list(root.iter("testsuite"))
        if root.tag not in ("testsuite", "testsuites") or not suites:
            problems.append(f"{name}: корень {root.tag!r} не является JUnit-отчётом")
            continue

        for index, suite in enumerate(suites):
            where = f"{name}[{index}] {suite.get('name', '?')}"
            cases = list(suite.iter("testcase"))
            declared = _as_int(suite.get("tests"), where, problems)
            if declared is None:
                continue
            if declared != len(cases):
                problems.append(
                    f"{where}: объявлено tests={declared}, а <testcase> {len(cases)} — отчёт неполный"
                )
            if declared == 0:
                problems.append(f"{where}: пустой набор, тесты не выполнялись")
            for field in ("failures", "errors", "skipped"):
                value = _as_int(suite.get(field, "0"), where, problems)
                if value:
                    problems.append(f"{where}: {field}={value} — есть непройденные тесты")
            if suite.get("name") == BUNDLE_SUITE:
                bundle_suite_seen = True
            for case in cases:
                if case.find("failure") is not None:
                    problems.append(f"{where}: тест «{case.get('name')}» упал")
                if case.find("error") is not None:
                    problems.append(f"{where}: тест «{case.get('name')}» с ошибкой")
                if case.find("skipped") is not None:
                    problems.append(f"{where}: тест «{case.get('name')}» пропущен")
                if (
                    case.get("name") == ABORT_TEST
                    and case.get("classname") == BUNDLE_SUITE
                ):
                    abort_hits.append(f"{name}: {case.get('time', '?')} с")
            total += len(cases)

    if not bundle_suite_seen:
        problems.append(f"нет набора {BUNDLE_SUITE} — поведенческая проверка не запускалась")
    if not abort_hits:
        problems.append(
            f"сценарий «{ABORT_TEST}» ({BUNDLE_SUITE}) не выполнялся ни разу"
        )
    elif len(abort_hits) > 1:
        problems.append(
            f"сценарий «{ABORT_TEST}» пройден {len(abort_hits)} раз вместо одного: {abort_hits}"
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
        body = "".join(cases)
        if cut:
            body = body[:cut]
        return (
            f'<?xml version="1.0" encoding="UTF-8"?>\n'
            f'<testsuite name="{name}" tests="{tests}" skipped="{skipped}" '
            f'failures="{failures}" errors="{errors}">'
            f"<properties/>{body}"
            + ("" if cut else "</testsuite>")
        )

    def case(name=ABORT_TEST, cls=BUNDLE_SUITE, inner=""):
        return f'<testcase name="{name}" classname="{cls}" time="0.01">{inner}</testcase>'

    good = {"ok.xml": suite(2, [case(), case("другой сценарий")])}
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
    print(f"файлов отчёта: {len(sources)}; тестов: {total}; «{ABORT_TEST}» пройден один раз")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))