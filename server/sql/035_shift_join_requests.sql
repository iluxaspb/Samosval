-- Заявки на вход в смену и участник любой активной роли (этап 1 «лобби», 30.11.2026).
--
-- Зачем отдельная таблица, а не уведомления: заявка живёт как запись со
-- статусом и ревизией (`pending → approved | rejected | withdrawn`), поэтому
-- видно «ждёт / одобрена / отклонена», повторная заявка после отказа «сейчас»
-- переводит ту же строку обратно в `pending` с увеличением ревизии, а отказ
-- «на эту смену» (`reject_scope='shift'`) закрывает вход до конца смены.
-- Одна строка на пару «смена + человек» — это первичный ключ, а не соглашение.
--
-- Вторая часть миграции — состав участников смены. До неё триггер 025/032
-- пропускал только старшего прораба, прораба и мастера, поэтому одобрение
-- заявки лопатёра или наблюдателя падало бы на вставке в `shift_members`.
-- Теперь участником может быть любая АКТИВНАЯ роль. Текст исключения
-- сохраняет префикс «shift member must be an active foreman»: на него
-- опирается regex теста `v2-shift-access.test.mjs`, и менять его нельзя.
-- Наблюдателя (viewer) это не делает видимым: он остаётся участником-невидимкой,
-- которого видит только администратор (правило проверяется на сервере).
BEGIN;

CREATE TABLE IF NOT EXISTS shift_join_requests (
  workspace_id   text NOT NULL,
  shift_id       text NOT NULL,
  uid            text NOT NULL REFERENCES app_users(uid),
  status         text NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending','approved','rejected','withdrawn')),
  -- Причина отказа: 'now' — можно попроситься снова, 'shift' — до конца смены.
  reject_scope   text CHECK (reject_scope IN ('now','shift')),
  requested_at   timestamptz NOT NULL DEFAULT now(),
  decided_at     timestamptz,
  decided_by_uid text REFERENCES app_users(uid),
  revision       integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  PRIMARY KEY (workspace_id, shift_id, uid),
  FOREIGN KEY (workspace_id, shift_id) REFERENCES shifts(workspace_id, shift_id),
  -- Решение (любое, включая отзыв) всегда имеет время и автора; ожидание — нет.
  CHECK ((status <> 'pending') = (decided_at IS NOT NULL)),
  CHECK ((decided_at IS NULL) = (decided_by_uid IS NULL)),
  -- Причина отказа есть только у отказа; у одобрения и отзыва её нет.
  CHECK ((status = 'rejected') OR (reject_scope IS NULL))
);

-- Список заявок смены читается по (workspace, shift) и почти всегда — только
-- ожидающие; частичный индекс делает именно этот запрос дешёвым.
CREATE INDEX IF NOT EXISTS shift_join_requests_pending_idx
  ON shift_join_requests(workspace_id, shift_id, requested_at)
  WHERE status = 'pending';

CREATE OR REPLACE FUNCTION enforce_shift_member_role() RETURNS trigger
LANGUAGE plpgsql AS $member_role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_users u WHERE u.uid=NEW.uid) THEN
    RETURN NEW; -- let the declared FK report an unknown user
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM app_users u
     WHERE u.uid=NEW.uid AND u.status='active'
       AND u.role IN ('senior_foreman','foreman','master','lopater','viewer')
  ) THEN
    RAISE EXCEPTION 'shift member must be an active foreman'
      USING ERRCODE='check_violation';
  END IF;
  RETURN NEW;
END
$member_role$;

-- Хозяин смены отдельно от «кто открыл».
--
-- `payload.startedByUid`/`opened_by_uid` — это происхождение смены, и триггер
-- 025 (`shifts_manual_provenance_guard`) запрещает его переписывать: «a source
-- identity is never rewritten». Передача смены — не переписывание истории, а
-- смена ответственного, поэтому она живёт в отдельных колонках. Пока хозяин не
-- передавался, `owner_uid` пуст и владельцем считается автор смены
-- (`COALESCE(owner_uid, opened_by_uid)`), так что существующие смены и архив не
-- меняются. Колонки добавляются без перезаписи строк: backfill не нужен.
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS owner_uid text REFERENCES app_users(uid);
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS owner_name_snapshot text;
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS owner_since timestamptz;

COMMIT;
