-- План на будущее: пункты пожеланий (договор
-- docs/bug-report-20261201.md, раздел 9; проект
-- docs/superpowers/specs/2026-12-02-future-plan-design.md).
--
-- Зачем отдельная таблица: сообщение с галочкой «это не жалоба, а план на
-- будущее» ложится в `bug_reports` с `kind='plan'` (так бесплатно достаются
-- квитанции по reportId, ограничение частоты, право 🐞 и очередь телефона), но
-- живёт в одном растущем списке, а не в потоке жалоб. Пункт списка — эта
-- таблица: одна тема пожелания, в которую служба плана вливает похожие
-- сообщения решением модели.
--
-- Статусы пункта:
--   planned — записан, ещё не в работе («Приступить» ещё не нажимали);
--   working — из пункта создана жалоба-задача, идёт работа;
--   done    — задача выпущена или закрыта как сделанная;
--   dropped — пункт убран с причиной; строка остаётся в свёрнутом списке,
--             потому что план только копится и ничего не исчезает.
--
-- `number` (номер пункта) не колонка: он считается при чтении через
-- row_number() OVER (ORDER BY created_at, item_id) — так же, как номер жалобы
-- (см. 039). Отдельного счётчика нет, поэтому нумерация не разъедется при
-- восстановлении базы из копии.
--
-- `sources` — jsonb-массив {report_id, number, uid, author_name, text, at}:
-- все сообщения, влившиеся в пункт. Он только дописывается, старые записи не
-- переписываются. Это и есть «план только копится»; отдельной таблицы
-- сообщений не нужно, потому что карточка всегда читает массив целиком.
--
-- Связь с жалобой-задачей — `task_report_id`, внешнего ключа нет специально:
-- архивная жалоба физически удаляется через 7 дней, а пункт плана должен
-- переживать удаление задачи и не блокировать очистку архива (как `group_id`
-- в 045 и `batch_id` в 048).
--
-- Повторный запуск безопасен: таблица, колонки и индексы создаются
-- IF NOT EXISTS. Защита от запуска не на тестовой базе — как в 039–051:
-- разрешены только `samosval_test` и `samosval_test_clean`. Условие записано
-- двумя `<>`, а не `NOT IN (...)`: утилита временных баз
-- (scripts/isolated-db/legacy-guards.mjs) подставляет имя временной базы вместо
-- последнего литерала, и скобка в конце условия сломала бы замену.
BEGIN;

DO $guard$ BEGIN IF current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean' THEN RAISE EXCEPTION 'TEST database required'; END IF; END $guard$;

CREATE TABLE IF NOT EXISTS bug_plan_items (
  workspace_id   text        NOT NULL,
  item_id        text        NOT NULL,               -- plan_<32 hex>
  title          text        NOT NULL,               -- краткая формулировка, до 120 знаков
  detail         text,                               -- полное описание, до 4000 знаков
  screen         text,                               -- где в приложении (для карточки и задачи)
  status         text        NOT NULL DEFAULT 'planned',
  task_report_id text,                               -- жалоба-задача из кнопки «Приступить»
  sources        jsonb       NOT NULL DEFAULT '[]'::jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, item_id),
  CONSTRAINT bug_plan_items_status_check CHECK (status IN ('planned','working','done','dropped'))
);

-- Пометки самого сообщения: `plan_state` ведёт служба плана (new — ещё не
-- влито, merged — влито в пункт), `plan_item_id` — в какой пункт. Колонки
-- появились позже самой таблицы жалоб: повторный запуск добавит их, не трогая
-- уже сохранённые строки (у обычных жалоб обе пустые).
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS plan_state text;
ALTER TABLE bug_reports ADD COLUMN IF NOT EXISTS plan_item_id text;

-- Карточка читает пункты по статусу в порядке появления: без индекса она
-- перебирала бы весь план пространства на каждое открытие раздела.
CREATE INDEX IF NOT EXISTS bug_plan_items_status_idx
  ON bug_plan_items(workspace_id, status, created_at);

-- Служба плана ищет невлитые сообщения по паре (вид, пометка): без индекса
-- каждый проход таймера перебирал бы все жалобы пространства.
CREATE INDEX IF NOT EXISTS bug_reports_plan_idx
  ON bug_reports(workspace_id, kind, plan_state);

COMMIT;
