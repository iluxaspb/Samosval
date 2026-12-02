-- Буфер обдумывания жалоб: здесь лежит ход мыслей модели по одной жалобе.
--
-- Зачем отдельная таблица: служба жалоб сначала разбирается, о чём жалоба,
-- и только потом решает — склеивать её с похожими или вести отдельно.
-- Сырой ответ модели владельцу не показываем, он нужен для разбора: если
-- вывод оказался неверным, по этим записям видно, на каком шаге модель
-- ошиблась.
--
-- Храним только две последние попытки по жалобе:
--   aim     — пас «прицел»: что за место в приложении и о чём жалоба;
--   analyze — пас «разбор»: с кем склеивать и что делать.
-- `attempt` — номер попытки внутри жалобы (1 и 2), пара с ключом таблицы
-- не даёт буферу расти без предела.
--
-- `question` — что спросили у модели, `answer` — её сырой ответ,
-- `parsed` — разобранный jsonb, `ok` — принят ли ответ службой.
--
-- Повторный запуск безопасен: таблица создаётся IF NOT EXISTS. Защита от
-- запуска не на тестовой базе — как в 039–045: разрешены только
-- `samosval_test` и `samosval_test_clean`.
BEGIN;

DO $guard$ BEGIN IF current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean' THEN RAISE EXCEPTION 'TEST database required'; END IF; END $guard$;

CREATE TABLE IF NOT EXISTS bug_mulls (
  workspace_id text        NOT NULL,
  report_id    text        NOT NULL,
  attempt      integer     NOT NULL,
  stage        text        NOT NULL,
  question     text        NOT NULL,
  answer       text,
  parsed       jsonb,
  ok           boolean,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, report_id, attempt)
);

COMMIT;
