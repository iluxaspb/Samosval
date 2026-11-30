-- Настройка «что видно в приветственном экране какой роли» (этап 3,
-- решение владельца 30.11.2026, поправка владельца 01.12.2026).
--
-- Зачем отдельная таблица: набор разделов лобби раньше был зашит в код клиента
-- по ролям, и любое изменение требовало выпуска. Теперь это данные: администратор
-- переключает клетку в матрице «раздел × роль», клиент спрашивает свой набор у
-- сервера.
--
-- Главное правило (оно же в `server/src/lobby-sections-rules.mjs`): настройка
-- ГЛАВНАЯ. Действующий набор человека — ровно разрешённые ему разделы:
-- включено — видно, даже если в матрице прав такой вкладки нет; выключено — не
-- видно, даже если право есть. Единственное исключение: раздел `admin` доступен
-- только роли `admin`, настройкой админку выдать никому нельзя.
--
-- Раздела `line` в списке нет: Линия и рейсы открываются только входом в смену.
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
-- администратору его изменения обратно. Умолчания повторяют поведение 1.12.0:
-- игры — всем ролям (наблюдателю тоже, поправка 01.12.2026), «настройки» и
-- «кто онлайн» — всем, чат — никому (чат ещё в разработке), админка — только
-- администратору. Табель прошлых смен, справочники и история повторяют вкладки
-- роли из `role_permissions` (`tab_timesheet`, `tab_archive`, `tab_report`);
-- табель прораба дополнительно открыт правилом роли `roleView` — так же, как в
-- 1.12.0, где прораб видит табель без отдельной записи в правах.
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

-- Раздел `line` убран из списка: если старая версия 037 успела его записать,
-- строка удаляется, чтобы матрица совпадала с кодом.
DELETE FROM lobby_sections WHERE section = 'line';

INSERT INTO lobby_sections_state(workspace_id) VALUES ('main_workspace')
ON CONFLICT (workspace_id) DO NOTHING;

INSERT INTO lobby_sections(workspace_id, role, section, allowed)
SELECT 'main_workspace', r.role, s.section,
       CASE s.section
         WHEN 'games'     THEN true
         WHEN 'settings'  THEN true
         WHEN 'online'    THEN true
         WHEN 'chat'      THEN false
         WHEN 'admin'     THEN r.role = 'admin'
         WHEN 'timesheet_history' THEN r.role IN ('admin', 'foreman', 'senior_foreman')
           OR EXISTS (SELECT 1 FROM role_permissions p
                       WHERE p.role = r.role AND p.action = 'tab_timesheet' AND p.allowed)
         WHEN 'directories' THEN r.role = 'admin'
           OR EXISTS (SELECT 1 FROM role_permissions p
                       WHERE p.role = r.role AND p.action = 'tab_archive' AND p.allowed)
         WHEN 'history' THEN r.role = 'admin'
           OR EXISTS (SELECT 1 FROM role_permissions p
                       WHERE p.role = r.role AND p.action = 'tab_report' AND p.allowed)
         ELSE false
       END
  FROM (VALUES ('admin'), ('senior_foreman'), ('foreman'), ('master'), ('lopater'), ('viewer'))
         AS r(role)
 CROSS JOIN (VALUES ('games'), ('timesheet_history'), ('directories'), ('history'),
                    ('settings'), ('admin'), ('online'), ('chat'))
         AS s(section)
ON CONFLICT (workspace_id, role, section) DO NOTHING;

COMMIT;
