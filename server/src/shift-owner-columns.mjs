// Хозяин смены, переданный отдельно от автора (миграция 035).
//
// `payload.startedByUid`/`opened_by_uid` — происхождение строки, его нельзя
// переписывать (триггер 025). Передача смены поэтому живёт в отдельных колонках
// `owner_uid`/`owner_name_snapshot`/`owner_since`, которые появляются только с
// 035. Старые базовые линии (S24/S25) её не применяют, поэтому читающий код
// спрашивает схему один раз на соединение и откатывается к автору смены.
// Так же поступает `v2-command.mjs` с колонкой `shift_id` у квитанций.
const cache = new WeakMap();

export async function hasShiftOwnerColumns(client) {
  const known = cache.get(client);
  if (known !== undefined) return known;
  const {rowCount} = await client.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema='public' AND table_name='shifts' AND column_name='owner_uid'`,
  );
  const present = rowCount > 0;
  cache.set(client, present);
  return present;
}
