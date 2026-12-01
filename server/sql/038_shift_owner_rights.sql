-- Хозяин смены: расширенные права только в своей смене и раздача прав участникам
-- (решения владельца 01.12.2026, пункты 1–3 блокнота).
--
-- Что здесь появляется и почему именно так:
--
-- 1. `shift_owner` — не роль пользователя, а отдельный ключ в матрице прав.
--    Роль в `app_users` остаётся прежней (мастер остаётся мастером), а набор
--    `shift_owner` включается ровно тогда, когда человек — хозяин ОТКРЫТОЙ
--    смены (`COALESCE(shifts.owner_uid, shifts.opened_by_uid)`). Переключился на
--    чужую смену — набор не действует; передал хозяйство — теряет сразу.
--    Поэтому в `ROLES` его нет: это не роль, а надстройка в границах смены.
--
-- 2. Наполнение `shift_owner` по умолчанию повторяет права прораба и добавляет
--    то, что нужно мастеру, оставшемуся в поле одному: листочки ГАИ, отчёты,
--    архив (архив при этом фильтруется по своим сменам на чтении, см.
--    `archive-read.mjs`). Админка и управление пользователями не входят никогда:
--    вкладки `admin` в списке нет, а действий identity-* в `ACTIONS` не бывает.
--    `ON CONFLICT DO NOTHING` — повторный прогон не возвращает админу его
--    настройки обратно.
--
-- 3. `shift_member_rights` — личные права участника, выданные хозяином смены.
--    Ключ — пара «хозяин + человек» БЕЗ смены: владелец сказал, что выданные
--    права переживают смену, чтобы не раздавать заново каждое утро. Сменился
--    хозяин — пара другая, и человек снова видит только права своей роли.
--    `allowed=false` — осознанный запрет, он тоже хранится: иначе «отобрать
--    право, которое даёт роль» было бы невозможно.
--
--    Потолок: личные права не могут быть шире набора хозяина (проверяется в
--    `shift-access-v2.mjs`), иначе хозяин раздал бы больше, чем имеет сам.
--
-- 4. Журнал: кто кому что выдал, пишется в `line_audit` доменом смены, а не
--    здесь. Таблица хранит только текущее состояние.

BEGIN;

-- Права хозяина смены: вкладки и действия.
INSERT INTO role_permissions(role, action, allowed)
SELECT 'shift_owner', a.action, false
  FROM (VALUES
    ('tab_line'),('tab_timesheet'),('tab_report'),('tab_archive'),
    ('tab_trucks'),('tab_analytics'),
    ('view_truck_phone'),('call_truck_phone'),('add_truck_phone'),
    ('timesheet_edit'),('timesheet_manage'),('timesheet_export'),
    ('start_shift'),('close_shift'),('edit_line'),
    ('action_arrive'),('action_load'),('action_ttn'),('action_no_return'),
    ('line_timer_reset'),('undo_action'),('edit_logs'),
    ('manage_trucks'),('manage_objects'),('manage_shift_members'),
    ('archive_edit'),('archive_delete'),
    ('view_card_stats'),('view_header'),('undo_any'),('view_gai_report'),
    ('view_reis_in_ticker'),('history_view'),
    ('history_undo_own'),('history_redo_own'),
    ('tabel_tab_shift'),('tabel_tab_table'),('tabel_tab_request'),
    ('tabel_tab_catalog'),('tabel_tab_history'),
    ('resolve_legacy_shift')
  ) AS a(action)
ON CONFLICT (role, action) DO NOTHING;

-- Включено по умолчанию всё, кроме прав, которые остаются только у админа или
-- у старшего прораба: `force_transfer_truck` и `import_backup` в список выше не
-- входят вовсе, поэтому включать нечего.
UPDATE role_permissions
   SET allowed = true
 WHERE role = 'shift_owner'
   AND action IN (
     'tab_line','tab_timesheet','tab_report','tab_archive',
     'tab_trucks','tab_analytics',
     'view_truck_phone','call_truck_phone','add_truck_phone',
     'timesheet_edit','timesheet_manage','timesheet_export',
     'start_shift','close_shift','edit_line',
     'action_arrive','action_load','action_ttn','action_no_return',
     'line_timer_reset','undo_action','edit_logs',
     'manage_trucks','manage_objects','manage_shift_members',
     'archive_edit','archive_delete',
     'view_card_stats','view_header','undo_any','view_gai_report',
     'view_reis_in_ticker','history_view',
     'history_undo_own','history_redo_own',
     'tabel_tab_shift','tabel_tab_table','tabel_tab_request',
     'tabel_tab_catalog','tabel_tab_history',
     'resolve_legacy_shift'
   );

-- Отдельный переключатель «хозяин может отбирать права» (по умолчанию да).
-- Живёт в той же матрице, чтобы админ настраивал всё в одном месте.
INSERT INTO role_permissions(role, action, allowed)
VALUES ('shift_owner','shift_owner_revoke',true)
ON CONFLICT (role, action) DO NOTHING;

-- Версия прав: матрица админки должна увидеть новый ключ сразу.
INSERT INTO role_permission_versions(role)
VALUES ('shift_owner')
ON CONFLICT DO NOTHING;

-- Личные права участника, выданные хозяином смены.
CREATE TABLE IF NOT EXISTS shift_member_rights (
  workspace_id   text        NOT NULL,
  owner_uid      text        NOT NULL,
  member_uid     text        NOT NULL,
  action         text        NOT NULL,
  allowed        boolean     NOT NULL,
  last_shift_id  text,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  updated_by_uid text        NOT NULL,
  PRIMARY KEY (workspace_id, owner_uid, member_uid, action)
);

-- Быстрый поиск «что выдал этот хозяин этому человеку».
CREATE INDEX IF NOT EXISTS shift_member_rights_member_idx
  ON shift_member_rights(workspace_id, member_uid);

COMMIT;
