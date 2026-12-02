-- Общий чат бригады (спецификация docs/superpowers/specs/2026-12-02-chat-design.md,
-- план docs/superpowers/plans/2026-12-02-chat.md, задача 1).
--
-- Зачем: один общий канал внутри приложения — текст и вложения вместо звонков и
-- сторонних мессенджеров. Права как у вкладки «Таблицы»: видимость `tab_chat`,
-- право писать `chat_write`.
--
-- Почему четыре таблицы:
--   chat_messages            — сообщение; `author_name` хранит снимок имени на
--                              момент отправки, чтобы лента не зависела от
--                              последующих переименований;
--   chat_attachments         — вложение. Строка появляется при загрузке файла
--                              (`message_id IS NULL`), а отправка сообщения
--                              привязывает её к сообщению. Каскад удаляет
--                              вложения вместе с сообщением;
--   chat_reads               — до какого времени человек прочитал ленту;
--   chat_push_subscriptions  — подписки браузеров на Web Push.
--
-- Файлы лежат на диске (каталог CHAT_FILES_DIR), в БД только метаданные и
-- sha256: одинаковые файлы не дублируются, а удаление сообщения убирает файл
-- только когда на него больше никто не ссылается.
--
-- Guard по имени базы НЕ ставится (план, задача 1): миграция чисто аддитивная,
-- повторный запуск безопасен, а реестр `schema_migrations` сам не даст применить
-- её дважды.
BEGIN;

CREATE TABLE IF NOT EXISTS chat_messages (
  workspace_id text        NOT NULL,
  message_id   text        NOT NULL,
  author_uid   text        NOT NULL,
  author_name  text        NOT NULL,
  body         text        NOT NULL DEFAULT '',
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, message_id)
);

-- Лента читается по времени: последние сообщения и «что нового после X».
CREATE INDEX IF NOT EXISTS chat_messages_order_idx
  ON chat_messages(workspace_id, created_at DESC, message_id DESC);

CREATE TABLE IF NOT EXISTS chat_attachments (
  workspace_id  text        NOT NULL,
  attachment_id text        NOT NULL,
  message_id    text,                       -- NULL, пока файл не отправлен
  name          text        NOT NULL,
  mime          text        NOT NULL,
  bytes         bigint      NOT NULL,
  sha256        char(64)    NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, attachment_id)
);

-- Внешний ключ на сообщение добавляется отдельным шагом: повторный запуск
-- миграции не должен падать на уже существующем ограничении. Составной ключ
-- (workspace_id, message_id) — как у chat_messages; MATCH SIMPLE не проверяет
-- строку, пока message_id пуст, поэтому загруженный, но ещё не отправленный
-- файл живёт спокойно.
DO $chat$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chat_attachments_message_fk') THEN
    ALTER TABLE chat_attachments
      ADD CONSTRAINT chat_attachments_message_fk
      FOREIGN KEY (workspace_id, message_id)
      REFERENCES chat_messages(workspace_id, message_id) ON DELETE CASCADE;
  END IF;
END $chat$;

-- Один и тот же файл может быть вложен в несколько сообщений: по этой паре
-- проверяется, остался ли файл нужен после удаления сообщения.
CREATE INDEX IF NOT EXISTS chat_attachments_sha_idx
  ON chat_attachments(workspace_id, sha256);

CREATE INDEX IF NOT EXISTS chat_attachments_message_idx
  ON chat_attachments(workspace_id, message_id) WHERE message_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS chat_reads (
  workspace_id text        NOT NULL,
  uid          text        NOT NULL,
  last_read_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, uid)
);

CREATE TABLE IF NOT EXISTS chat_push_subscriptions (
  subscription_id text        NOT NULL,
  workspace_id    text        NOT NULL,
  uid             text        NOT NULL,
  endpoint        text        NOT NULL,
  p256dh          text        NOT NULL,
  auth            text        NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_ok_at      timestamptz,
  failures        integer     NOT NULL DEFAULT 0,
  PRIMARY KEY (subscription_id)
);

-- Один браузер — одна подписка: повторная подписка того же endpoint обновляет
-- владельца и ключи, а не плодит строки.
CREATE UNIQUE INDEX IF NOT EXISTS chat_push_subscriptions_endpoint_idx
  ON chat_push_subscriptions(workspace_id, endpoint);

-- Права по ролям (решение владельца 02.12.2026): вкладку «Чат» видят все,
-- писать может любой, кроме наблюдателя (`viewer` только читает).
-- ON CONFLICT DO NOTHING: повторный прогон не возвращает выключенное админом
-- право обратно.
INSERT INTO role_permissions(role, action, allowed) VALUES
  ('admin',          'tab_chat', true),
  ('senior_foreman', 'tab_chat', true),
  ('foreman',        'tab_chat', true),
  ('master',         'tab_chat', true),
  ('lopater',        'tab_chat', true),
  ('viewer',         'tab_chat', true),
  ('admin',          'chat_write', true),
  ('senior_foreman', 'chat_write', true),
  ('foreman',        'chat_write', true),
  ('master',         'chat_write', true),
  ('lopater',        'chat_write', true)
ON CONFLICT (role, action) DO NOTHING;

COMMIT;
