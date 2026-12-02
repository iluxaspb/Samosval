-- Группы жалоб: одна тема по одному экрану (решение владельца 02.12.2026,
-- договор docs/superpowers/specs/2026-12-02-bug-groups-parallel-design.md,
-- раздел «Как решается, что „похожие“»).
--
-- Зачем отдельная таблица: жалобы склеиваются в фоне на этапе проверки, до
-- кнопок владельца. Группа хранит ведущую жалобу (самую старую — её номер и
-- текст показывает карточка), состояние состава и один общий вердикт.
--
-- Статусы:
--   open   — состав пополняется: новая похожая жалоба входит в эту группу;
--   fixed  — владелец нажал «На анализ»/«Запустить», состав зафиксирован;
--   closed — группа разделена или закрыта, участники живут отдельно.
--
-- `verdict` — общий вывод по всем текстам группы (jsonb, как diagnosis у
-- жалобы). Пустое значение значит «вывод ещё не выносился».
--
-- Связь с жалобой — `bug_reports.group_id`, внешнего ключа нет специально:
-- жалоба из архива физически удаляется через 7 дней, а группа должна
-- переживать удаление участника и не блокировать очистку архива.
--
-- Повторный запуск безопасен: таблица, колонка и индекс создаются
-- IF NOT EXISTS. Защита от запуска не на тестовой базе — как в 039–043:
-- разрешены только `samosval_test` и `samosval_test_clean`.
BEGIN;

DO $guard$ BEGIN IF current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean' THEN RAISE EXCEPTION 'TEST database required'; END IF; END $guard$;

CREATE TABLE IF NOT EXISTS bug_groups (
  workspace_id   text        NOT NULL,
  group_id       text        NOT NULL,
  lead_report_id text        NOT NULL,       -- самая старая жалоба группы
  status         text        NOT NULL DEFAULT 'open',
  verdict        jsonb,                      -- общий вывод по группе
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, group_id),
  CONSTRAINT bug_groups_status_check CHECK (status IN ('open','fixed','closed'))
);

-- Колонка появилась позже самой таблицы жалоб: повторный запуск добавит её,
-- не трогая уже сохранённые жалобы.
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS group_id text;

-- Участники группы ищутся по паре (пространство, группа): без индекса
-- карточка перебирала бы все жалобы пространства.
CREATE INDEX IF NOT EXISTS bug_reports_group
  ON bug_reports(workspace_id, group_id);

COMMIT;
