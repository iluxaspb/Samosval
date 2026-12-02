-- Итерации пачечной обработки жалоб (план
-- docs/superpowers/plans/2026-12-02-bug-batch-processing.md, задача 1).
--
-- Зачем отдельная таблица: раньше жалоба шла в работу по одной. Теперь разбор
-- непрерывный, а в работу жалобы уходят пачкой — срезом раз в 15 минут.
-- Итерация помнит, когда её отрезали, сколько в ней жалоб и задач, сколько
-- агентов работало и когда она закончилась. Без этой таблицы в админке нельзя
-- показать ленту «что склеилось и на каком шаге».
--
-- `number` (порядковый номер итерации) не колонка: он считается при чтении
-- через row_number() OVER (ORDER BY sliced_at, batch_id), чтобы не заводить
-- отдельный sequence и не ломать нумерацию при отмене итерации.
--
-- Окно отмены: `cancel_until = sliced_at + 3 минуты`. Пока оно открыто,
-- владелец может остановить итерацию. У чисто критичной итерации окна нет —
-- `cancel_until IS NULL`, такая жалоба уходит в работу сразу.
--
-- Статусы итерации: cut (отрезана, идёт окно отмены), running (работают
-- агенты), integrating (вливаем ветки по одной), done (закончена),
-- cancelled (остановлена в окне отмены).
--
-- Связь с жалобой — `bug_reports.batch_id`, внешнего ключа нет специально:
-- как и с `group_id`, архивная жалоба физически удаляется через 7 дней, а
-- итерация должна переживать удаление участника и не блокировать очистку.
--
-- Повторный запуск безопасен: таблица, колонка и индекс создаются
-- IF NOT EXISTS. Защита от запуска не на тестовой базе — как в 039–047:
-- разрешены только `samosval_test` и `samosval_test_clean`.
BEGIN;

DO $guard$ BEGIN IF current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean' THEN RAISE EXCEPTION 'TEST database required'; END IF; END $guard$;

CREATE TABLE IF NOT EXISTS bug_batches (
  workspace_id text        NOT NULL,
  batch_id     text        NOT NULL,
  status       text        NOT NULL DEFAULT 'cut',
  sliced_at    timestamptz NOT NULL DEFAULT now(),  -- когда отрезали пачку
  cancel_until timestamptz,                         -- конец окна отмены; NULL у критичной
  started_at   timestamptz,                         -- когда агенты пошли в работу
  finished_at  timestamptz,                         -- когда итерация закрылась
  report_count integer     NOT NULL DEFAULT 0,
  task_count   integer     NOT NULL DEFAULT 0,
  agent_count  integer     NOT NULL DEFAULT 0,
  note         text,                                -- заметка интегратора/аренды файлов
  PRIMARY KEY (workspace_id, batch_id)
);

-- Колонка появилась позже самой таблицы жалоб: повторный запуск добавит её,
-- не трогая уже сохранённые жалобы (у старых `batch_id IS NULL`).
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS batch_id text;

-- Жалобы итерации ищутся по паре (пространство, итерация): без индекса лента
-- итерации перебирала бы все жалобы пространства.
CREATE INDEX IF NOT EXISTS bug_reports_batch_idx
  ON bug_reports(workspace_id, batch_id) WHERE batch_id IS NOT NULL;

COMMIT;
