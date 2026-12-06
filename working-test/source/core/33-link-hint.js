// «Нет сети» от браузера — подсказка, а не правда (жалоба №97, 07.12.2026).
//
// Владелец: «После обновления APK-приложение не выходит из автономного режима
// и не подключается автоматически к серверам... связь есть, Wi-Fi, всё
// нормально, а по факту связи нет, локальный режим пишет».
//
// Причина: Android WebView после обновления оболочки или смены Wi-Fi иногда
// продолжает отдавать navigator.onLine === false, хотя запросы к серверу
// проходят. Приложение верило подсказке как приговору: плашка «Работа
// локально» включалась по ней, а все пробуждения (возврат на экран, смена
// сети, повтор очереди) ею же и закрывались. Получался замок: единственный
// выход — перезагрузить страницу, а в APK такой кнопки нет.
//
// Здесь только правило доверия к подсказке: пока сервер отвечал недавно,
// «нет сети» от браузера ничего не запрещает. Правило проверяется без
// браузера и базы — tests рядом.
(function (root) {
  'use strict';

  if (root.WorkingTestLinkHint) return root.WorkingTestLinkHint;

  // Сколько живёт доверие к последнему успешному ответу сервера. Опрос линии
  // идёт каждые 4–5 секунд, поэтому живая связь всегда свежее окна.
  const TRUST_MS = 30000;

  // onLine — значение navigator.onLine (true/false/undefined),
  // lastSuccessAt — время последнего успешного ответа сервера (мс, 0 — не было),
  // now — текущее время (для теста).
  function hintOffline(input) {
    const state = input || {};
    if (state.onLine !== false) return false;
    const at = Number(state.lastSuccessAt) || 0;
    const now = Number.isFinite(state.now) ? state.now : Date.now();
    const trustMs = Number.isFinite(state.trustMs) ? state.trustMs : TRUST_MS;
    // Сервер ответил в пределах окна доверия — браузер ошибается.
    if (at > 0 && now - at < trustMs) return false;
    return true;
  }

  const api = { hintOffline: hintOffline, TRUST_MS: TRUST_MS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  Object.freeze(api);
  root.WorkingTestLinkHint = api;
  return api;
})(typeof window !== 'undefined' ? window : globalThis);
