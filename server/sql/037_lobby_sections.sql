-- Настройка «что видно в приветственном экране какой роли» (этап 3,
-- решение владельца 30.11.2026).
--
-- Зачем отдельная таблица: набор разделов лобби раньше был зашит в код клиента
-- по ролям, и любое изменение требовало выпуска. Теперь это данные: администратор
-- переключает клетку в матрице «раздел × роль», клиент спрашивает свой набор у
-- сервера.
--
-- Главное правило (оно же в `server/src/lobby-sections-rules.mjs`): настройка
-- может только СУЖАТЬ права. Действующий набор человека = права его роли
-- (`role_permissions`, вкладки) И разрешение раздела. Включение клетки не
-- выдаёт право: если вкладки нет, раздел не появится.
--
-- Строка на пару «рабочее пространство + роль + раздел» — первичный ключ, а не
-- соглашение: повторная запись обновляет ту же строку.
--
-- `lobby_sections_state` хранит ревизию матрицы на рабочее пространство. Она
-- нужна, чтобы два администратора не перезаписали друг друга молча: сохранение
-- приходит с ожидаемой ревизией, при расхождении — отказ 409.
--
-- Наполнение значениями по умолчанию — только там, где строк ещё нет
-- (`ON CONFLICT DO NOTHING`): повторный прогон миграции не возвращает
-- администратору его изменения обратно. Значения повторяют поведение версии
-- 1.12.0, кроме правила владельца: наблюдателю (viewer) игры запрещены.
BEGIN;

CREATE TABLE IF NOT EXISTS lobby_sections (
  workspace_id text NOT NULL,
  role         text NOT NULL,
  section      text NOT NULL,
  allowed      boolean NOT NULL,
  PRIMARY KEY (workspace_id, role, section)
);

CREATE TABLE IF NOT EXISTS lobby_sections_state (
  workspace_id text PRIMARY KEY,
  revision     bigint NOT NULL DEFAULT 1 CHECK (revision > 0)
);

INSERT INTO lobby_sections_state(workspace_id) VALUES ('main_workspace')
ON CONFLICT (workspace_id) DO NOTHING;

INSERT INTO lobby_sections(workspace_id, role, section, allowed)
SELECT 'main_workspace', defaults.role, defaults.section, defaults.allowed
  FROM (VALUES
    -- Администратор: всё, включая админку; чат ещё в разработке, линия без
    -- смены по умолчанию закрыта.
    ('admin', 'games', true),
    ('admin', 'timesheet_history', true),
    ('admin', 'directories', true),
    ('admin', 'history', true),
    ('admin', 'settings', true),
    ('admin', 'admin', true),
    ('admin', 'online', true),
    ('admin', 'chat', false),
    ('admin', 'line', false),
    -- Старший прораб: как админ, но без админки.
    ('senior_foreman', 'games', true),
    ('senior_foreman', 'timesheet_history', true),
    ('senior_foreman', 'directories', true),
    ('senior_foreman', 'history', true),
    ('senior_foreman', 'settings', true),
    ('senior_foreman', 'admin', false),
    ('senior_foreman', 'online', true),
    ('senior_foreman', 'chat', false),
    ('senior_foreman', 'line', false),
    -- Прораб: те же разделы, что у старшего прораба.
    ('foreman', 'games', true),
    ('foreman', 'timesheet_history', true),
    ('foreman', 'directories', true),
    ('foreman', 'history', true),
    ('foreman', 'settings', true),
    ('foreman', 'admin', false),
    ('foreman', 'online', true),
    ('foreman', 'chat', false),
    ('foreman', 'line', false),
    -- Мастер: вкладок табеля/справочников/истории нет — только игры,
    -- настройки и «кто онлайн».
    ('master', 'games', true),
    ('master', 'timesheet_history', false),
    ('master', 'directories', false),
    ('master', 'history', false),
    ('master', 'settings', true),
    ('master', 'admin', false),
    ('master', 'online', true),
    ('master', 'chat', false),
    ('master', 'line', false),
    -- Лопата: как мастер.
    ('lopater', 'games', true),
    ('lopater', 'timesheet_history', false),
    ('lopater', 'directories', false),
    ('lopater', 'history', false),
    ('lopater', 'settings', true),
    ('lopater', 'admin', false),
    ('lopater', 'online', true),
    ('lopater', 'chat', false),
    ('lopater', 'line', false),
    -- Наблюдатель: правило владельца — игры, чат и админка запрещены; остальное
    -- как у активного пользователя без прав (вкладок нет).
    ('viewer', 'games', false),
    ('viewer', 'timesheet_history', false),
    ('viewer', 'directories', false),
    ('viewer', 'history', false),
    ('viewer', 'settings', true),
    ('viewer', 'admin', false),
    ('viewer', 'online', true),
    ('viewer', 'chat', false),
    ('viewer', 'line', false)
  ) AS defaults(role, section, allowed)
ON CONFLICT (workspace_id, role, section) DO NOTHING;

COMMIT;
