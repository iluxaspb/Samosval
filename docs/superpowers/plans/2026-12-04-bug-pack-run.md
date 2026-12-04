# План: кнопка «Запустить в работу» — пачка готовых жалоб одной сессией

Спецификация: `docs/superpowers/specs/2026-12-04-bug-pack-run-design.md`.
Ветка: `release/working-test`. Рабочая версия и рабочая база не меняются.

## Общие ограничения

- Только тестовая линия `working-test`; production не трогать.
- Сессия поднимается только по заявке владельца; без заявки сторож не делает
  ничего и не тратит модели.
- Пауза службы (Stop) останавливает новые запуски.
- Одна сессия на всю пачку; общий слот задачи не даёт пересечься с одиночной
  работой.
- Каждая задача заканчивается тестом и прогоном; без теста задача не закрыта.

## Задача 1. Миграция и состояние заявки

- `server/sql/056_bug_runs.sql`: таблица `bug_runs`, уникальный индекс активной
  заявки, guard на тестовую базу (как 054).
- `server/src/bug-runs.mjs`: `requestBugRun`, `readBugRun`, `cancelBugRun`,
  чистая функция `runPayload`/нормализация тела.
- Маршруты `GET/POST /api/v1/bugs/run`, `POST /api/v1/bugs/run/cancel` в
  `server/src/index.mjs`.
- Тесты: `server/tests/bug-runs.test.mjs` (права, пауза, повтор, счётчик).

## Задача 2. Сторож пачки

- `tools/bug-pack.mjs`: `--once [--dry]`; сбор жалоб, одна сессия, опрос,
  итог; экспорт чистых функций для тестов.
- Тесты `tools/bug-pack.test.mjs`: текст задания с выпуском/без, выбор жалоб,
  разбор ответа, состояние заявки.
- systemd: `tools/systemd/samosval-bug-pack.service/.timer`, установка и
  включение таймера (раз в минуту, пустой проход без заявки).

## Задача 3. Интерфейс

- `working-test/source/features/bug-report-admin.js`: блок «Готовы к работе»,
  галочка «Сразу выпустить в тестовую версию», кнопка, состояние работы;
  загрузка `GET /api/v1/bugs/run` вместе с лентой итераций.
- Стили в `working-test/source/styles/bug-report.css` (48 px цели, тёмная тема).
- Юнит-тест `working-test/source/features/bug-pack-run.test.mjs` (чистые
  функции блока) и браузерный `tests/global/bug-pack-browser.py`.

## Задача 4. Документы

- Договор `docs/bug-report-20261201.md`: раздел о ручном запуске пачки.
- `docs/opyt-oshibok.md`: запись об устройстве и ловушках.
- `release-history.js`: запись версии простым языком.

## Задача 5. Сборка и выпуск тестовой линии

- Версия через `tools/team-board.mjs version`, синхронно в `shell.html`,
  `working-test-release.js`, `release-history.js`, `verify-working-test.py`.
- `node --test` по core/features/tools, браузерные тесты жалоб,
  `tools/verify-working-test.py`.
- Сборка, SHA-256 манифеста, публикация в канал, живая сверка.

## Статус (04.12.2026)

Выполнено полностью и выпущено в тестовую линию: **1.17.50**, сборка
`85b7a63298210085`, канал `samosval-working-test` (коммит `5d0c315`).
Сервер тестового канала пересобран (`samosval-working-test:wt-1.17.50-85b7a632`),
миграция `056` применена, таймер `samosval-bug-pack.timer` включён.
Живая сверка: 160 assets, расхождений хешей нет. Рабочая версия не менялась.
