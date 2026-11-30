-- Право «Сброс таймера ходки» (line_timer_reset).
--
-- Решение владельца 30.11.2026: сброс таймера ходки доступен мастеру, прорабу
-- и старшему прорабу, а не только администратору. Право отзывается в матрице
-- прав (раздел «Работа самосвалов»): там оно подписано понятным русским текстом.
--
-- Правило default deny: строка появляется у всех не-admin ролей выключенной,
-- затем включается по спецификации (мастер, прораб, старший прораб).
-- admin строкой не заводится: roleView('admin') и так возвращает все ACTIONS.
BEGIN;

INSERT INTO role_permissions(role, action, allowed)
SELECT r.role, 'line_timer_reset', false
  FROM (VALUES ('senior_foreman'),('foreman'),('master'),('lopater'),('viewer')) AS r(role)
ON CONFLICT (role, action) DO NOTHING;

UPDATE role_permissions
   SET allowed = true
 WHERE action = 'line_timer_reset'
   AND role IN ('senior_foreman','foreman','master');

-- Версия прав для матрицы админки: новая строка должна быть видна сразу.
INSERT INTO role_permission_versions(role)
VALUES ('senior_foreman'),('foreman'),('master'),('lopater'),('viewer')
ON CONFLICT DO NOTHING;

COMMIT;
