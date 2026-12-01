// Убрать из архивной записи всё, что относится к листочку ГАИ.
//
// Зачем отдельный модуль: одна и та же операция нужна в двух местах, и они не
// должны разойтись.
//   1. Удаление листочка ГАИ администратором (`archive.gai.delete`,
//      `gaiDeletedPayload` в `archive-store.mjs`) — необратимая операция с
//      отметкой «кто и когда удалил».
//   2. Чтение архива чужим хозяином смены (`archive-read.mjs`) — по решению
//      владельца 01.12.2026 чужая смена выглядит как смена без машин ГАИ:
//      листочек открывается пустым, без ошибок и плашек.
//
// Правило простое: убираются рейсы с `isGAI`, а машины, которые были только на
// ГАИ, уходят и из списка техники. Машина с обычными рейсами остаётся — её
// обычный листочек не меняется.
//
// Модуль чистый: ни базы, ни времени, ни актора. Это позволяет проверять его
// юнит-тестом без PostgreSQL.

export function stripGai(archive) {
  const logs = Array.isArray(archive?.logs) ? archive.logs : [];
  const kept = logs.filter(log => !log.isGAI);
  const removed = logs.length - kept.length;
  if (!removed) return {payload: archive, removed: 0};
  const keptTruckIds = new Set(kept.map(log => log.truckId));
  const gaiTruckIds = new Set(logs.filter(log => log.isGAI).map(log => log.truckId));
  const activeLineIds = (Array.isArray(archive.activeLineIds) ? archive.activeLineIds : [])
    .filter(id => !(gaiTruckIds.has(id) && !keptTruckIds.has(id)));
  const ttnStatus = {...(archive.ttnStatus || {})};
  for (const id of gaiTruckIds) if (!keptTruckIds.has(id)) delete ttnStatus[id];
  return {
    payload: {
      ...archive,
      logs: kept,
      activeLineIds,
      ttnStatus,
      totalVolume: kept.reduce((total, log) => total + Number(log.volume || 0), 0),
      totalTrips: kept.length,
    },
    removed,
  };
}
