# План: предварительный разбор — свежесть по файлам, обновление, журнал

Спецификация: `docs/superpowers/specs/2026-12-05-preanalysis-freshness-design.md`.
Все правки — только тестовая линия (`tools/`, `server/`), без выпуска версии
приложения и без рабочей базы.

## Шаг 1. Чистые функции свежести (`tools/bug-analysis.mjs`)

1. `analysisFilePath(entry)` — `файл:91-95` → `файл`.
2. `analysisFiles(analysis)` — уникальные пути из `analysis.files`.
3. `analysisFresh(analysis, sha, hashes)` — при наличии `analysis.file_sha`
   сравнивает отпечатки; иначе прежнее сравнение по `sha`.
4. `analysisBrief(report, sha, hashes)` — передаёт `hashes` в `analysisFresh`.
5. `analysisReady(report, sha, hashes)` — то же.
6. `preanalysisTask(report, {..., refresh})` — вариант «обновление»: старая
   причина, проверь место сам, `explore` только если не подтвердилось.

Тесты: `tools/bug-analysis.test.mjs` (файлы, посторонний коммит, пропавший
файл, старый разбор без отпечатков, текст обновления).

## Шаг 2. Отпечатки и задание пачки (`tools/bug-pack.mjs`)

1. `readFileHashes(paths)` — `git rev-parse HEAD:<файл>`, при отсутствии —
   `git hash-object`; нет файла — пустая строка.
2. `finishAnalysis` сохраняет `analysis.file_sha` по `analysisFiles(parsed)`.
3. `workSteps` — три группы: «ПРАВКИ СРАЗУ», «ПРОВЕРЬ МЕСТО», «ПОИСК ПРИЧИН».
4. `packTask2(..., {hashes})` — считает отпечатки один раз для всех жалоб.

Тесты: `tools/bug-pack.test.mjs` (свежий по файлам при другом HEAD; причина есть,
файлы менялись → проверь место; без разбора → поиск причин; `readFileHashes`).

## Шаг 3. Фоновое обновление устаревших разборов (`tools/bug-pack.mjs`)

1. `ANALYSIS_READY_SQL` — готовые разборы без `refresh_failed`.
2. В `runAnalysisPass` после запуска новых: посчитать отпечатки, взять
   устаревшие, обновить в пределах свободных мест, атомарный забор
   `analysis_state='ready'` → `'running'` + `analysis.refresh_at`.
3. `finishAnalysis` при неудаче обновления возвращает `state='ready'`, сохраняет
   старую причину с `refresh_failed` и пишет событие.
4. Событие «Разбор начат» с причиной (нет разбора / прошлый не удался / файлы
   изменились).
5. Осиротевшие сессии разбора (заявку сбросили) прерываются на проходе.

Тесты: `tools/bug-pack.test.mjs` (текст причины, правило «не обновлять дважды»).

## Шаг 4. Комментарий владельца сбрасывает разбор (`server/src/bug-store.mjs`)

1. В `bug.comment` очищать `analysis_state`, `analysis`, `analysis_started_at`,
   `analysis_tries`; `analysis_session_id` оставить — служба прервёт сессию.
2. Тест в `server/tests/bug-comment.test.mjs` (на тестовой базе): разбор сброшен,
   комментарий и понимание сбрасываются как раньше.

## Шаг 5. Проверки и выпуск

1. `node --test tools/bug-analysis.test.mjs tools/bug-pack.test.mjs`.
2. Полный набор `tools/*.test.mjs` и `working-test/source/**/*.test.mjs`.
3. `server/tests/bug-comment.test.mjs` на тестовой базе (изолированный стенд).
4. `tools/verify-working-test.py`.
5. Серверная правка — пересборка тестового API по штатной процедуре
   (`docs/opyt-oshibok.md`, раздел про пересборку контейнера) и `/health/ready`.
6. Урок в `docs/opyt-oshibok.md`.
