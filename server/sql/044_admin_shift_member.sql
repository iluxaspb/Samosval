-- Администратор как участник смены (жалоба 02.12.2026, версия 1.17.11; выпуск 1.17.16).
--
-- Решение владельца 01.12.2026: администратор в чужой смене сначала только
-- смотрит, а при первой правке отвечает «Войти в смену?» — «Войти» делает его
-- участником: он появляется в «Кто онлайн» и работает наравне с остальными.
-- Триггер 035 пропускал senior_foreman/foreman/master/lopater/viewer, но не
-- admin, поэтому команда участия падала 23514 и сервер отвечал
-- `member-not-eligible` — войти было нельзя ни в одну чужую смену.
--
-- Права не меняются: `manage_shift_members` по-прежнему у прорабов, старшего
-- прораба и администратора (матрица 027). Меняется только список ролей,
-- которым можно быть участником. Текст исключения сохраняет префикс
-- «shift member must be an active foreman» — на него опирается regex теста
-- `v2-shift-access.test.mjs`.
BEGIN;

DO $guard$ BEGIN IF current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean' THEN RAISE EXCEPTION 'TEST database required'; END IF; END $guard$;

CREATE OR REPLACE FUNCTION enforce_shift_member_role() RETURNS trigger
LANGUAGE plpgsql AS $member_role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_users u WHERE u.uid=NEW.uid) THEN
    RETURN NEW; -- let the declared FK report an unknown user
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM app_users u
     WHERE u.uid=NEW.uid AND u.status='active'
       AND u.role IN ('admin','senior_foreman','foreman','master','lopater','viewer')
  ) THEN
    RAISE EXCEPTION 'shift member must be an active foreman'
      USING ERRCODE='check_violation';
  END IF;
  RETURN NEW;
END
$member_role$;

COMMIT;
