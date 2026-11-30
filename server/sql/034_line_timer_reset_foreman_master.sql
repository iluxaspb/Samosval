-- Право «Сброс таймера ходки» мастеру и прорабу (решение владельца 30.11.2026).
--
-- Мастер, прораб и старший прораб могут сбрасывать таймер ходки долгим
-- удержанием кнопки «Ходка». Раньше сброс фактически работал только у admin:
-- строка line_timer_reset была выключена у foreman (020) и master (019),
-- поэтому настройка «есть в правах», а действие не выполнялось.
-- Право остаётся обычной строкой матрицы: отозвать его можно в матрице прав
-- (раздел «Работа самосвалов»), миграция лишь включает его по умолчанию.
BEGIN;

INSERT INTO role_permissions(role, action, allowed)
VALUES ('senior_foreman', 'line_timer_reset', true),
       ('foreman', 'line_timer_reset', true),
       ('master', 'line_timer_reset', true)
ON CONFLICT (role, action) DO UPDATE SET allowed = true;

-- Версия прав для матрицы админки: новые значения должны быть видны сразу.
INSERT INTO role_permission_versions(role)
VALUES ('senior_foreman'),('foreman'),('master')
ON CONFLICT DO NOTHING;

COMMIT;
