-- Мастер как участник смены (debug-роль на тестовой линии, задача 29.11.2026).
--
-- Роль `master` добавлена в MEMBER_ROLES сервера (shift-members-v2.mjs), но
-- триггер 025 до этой миграции пропускал только прорабов: прямая вставка
-- участника-мастера падала 23514 «shift member must be an active foreman».
-- Миграция заменяет тело триггера канонической версией со списком
-- senior_foreman/foreman/master; текст исключения сохраняет префикс
-- «shift member must be an active foreman» — на него опирается regex теста
-- `v2-shift-access.test.mjs`.
--
-- Право `manage_shift_members` НЕ меняется: добавлять участника по-прежнему
-- могут прораб и старший прораб (матрица 027), master в свою смену добавляет
-- кто-то из них либо admin.
BEGIN;

CREATE OR REPLACE FUNCTION enforce_shift_member_role() RETURNS trigger
LANGUAGE plpgsql AS $member_role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_users u WHERE u.uid=NEW.uid) THEN
    RETURN NEW; -- let the declared FK report an unknown user
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM app_users u
     WHERE u.uid=NEW.uid AND u.status='active'
       AND u.role IN ('senior_foreman','foreman','master')
  ) THEN
    RAISE EXCEPTION 'shift member must be an active foreman'
      USING ERRCODE='check_violation';
  END IF;
  RETURN NEW;
END
$member_role$;

COMMIT;
