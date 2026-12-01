// Выбор смены для закрытия (дефект 01.12.2026).
//
// В многосменном режиме старый снимок линии отвечает `409 multiple-active-shifts`,
// поэтому `state.shift` остаётся от прежней смены. Кнопка «Закрыть смену» брала
// id именно оттуда и закрывала уже закрытую смену: сервер честно отвечал
// `409 shift-already-closed`, и смену нельзя было закрыть ни мастеру, ни хозяину,
// ни администратору.
//
// Правило одно: при живом v2 цель закрытия — смена, выбранная в полосе смен.
// Старый снапшот используется только без v2 (и только если смена открыта или
// уже закрывается). Функция без DOM и без сети, чтобы её проверял юнит-тест.
(function (root) {
  function isRecord(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function text(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  function stateOf(row) {
    const state = text(row && row.state);
    if (state) return state;
    if (row && row.closing === true) return 'closing';
    if (row && row.isActive === false) return 'closed';
    return 'active';
  }

  // `{v2, rows, activeId, legacyShift}` → `{shiftId, closing, source}` либо null.
  // null значит «закрывать нечего»: смена не выбрана или уже закрыта. Вызывающий
  // код показывает «Смена не начата», как и раньше.
  function pick(input) {
    const options = isRecord(input) ? input : {};
    const legacyShift = isRecord(options.legacyShift) ? options.legacyShift : null;

    if (options.v2 === true) {
      const activeId = text(options.activeId);
      if (!activeId) return null;
      const rows = Array.isArray(options.rows) ? options.rows.filter(isRecord) : [];
      const row = rows.find(item => text(item.shiftId) === activeId || text(item.id) === activeId) || null;
      if (!row) return null;
      const state = stateOf(row);
      if (state !== 'active' && state !== 'closing') return null;
      return { shiftId: activeId, closing: state === 'closing', source: 'v2' };
    }

    const shiftId = legacyShift ? text(legacyShift.id || legacyShift.shiftId) : '';
    if (!shiftId) return null;
    const closing = legacyShift.closing === true;
    if (!closing && legacyShift.isActive !== true) return null;
    return { shiftId, closing, source: 'legacy' };
  }

  const api = { pick };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.WorkingTestCloseTarget = api;
})(typeof window !== 'undefined' ? window : globalThis);
