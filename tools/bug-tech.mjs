// Технические данные жалобы — один блок для всех заданий агентам.
//
// Жалоба №96 (07.12.2026). Владелец: «Технические данные тоже должны
// прикладываться всегда. Надо как-то это нам исправить». В жалобе №96 маршрут,
// роль, размер окна, телефон и контекст экрана лежали в базе, а в задание
// попадали только версия со сборкой: агент не отличил телефон от компьютера,
// не знал, что было открыто, и сделал неверный вывод о снимке.
//
// Модуль нарочно без базы и сети: это чистый текст, его проверяют тесты
// tools/bug-work.test.mjs и tools/bug-analysis.test.mjs.

// Строка «Технические данные: …» — печатается всегда, даже когда ошибок нет.
// Пустые поля пропускаются: старые жалобы без техданных читаются как раньше.
export function techLines(report) {
  const tech = report?.tech && typeof report.tech === 'object' ? report.tech : {};
  const lines = [];
  const facts = [];
  if (tech.channel) facts.push(`канал ${tech.channel}`);
  if (tech.screen || report.screen) facts.push(`экран ${tech.screen || report.screen}`);
  if (tech.route) facts.push(`маршрут ${tech.route}`);
  if (tech.role) facts.push(`роль ${tech.role}`);
  if (tech.online === true) facts.push('сеть есть');
  else if (tech.online === false) facts.push('сети нет');
  if (tech.viewport) facts.push(`окно ${tech.viewport}`);
  if (tech.ua) facts.push(`устройство ${tech.ua}`);
  if (facts.length) lines.push('Технические данные: ' + facts.join('; ') + '.');

  // Что было на экране: без этого жалоба «не удаляется» не говорит, на каком
  // объекте это было и сколько машин стояло в линии.
  const context = tech.context && typeof tech.context === 'object' ? tech.context : {};
  const onScreen = [];
  if (typeof context.shift === 'string' && context.shift) onScreen.push(context.shift);
  if (Number.isFinite(context.trucks)) onScreen.push(`машин ${context.trucks}`);
  if (Number.isFinite(context.online)) onScreen.push(`людей онлайн ${context.online}`);
  if (onScreen.length) lines.push('Что было на экране: ' + onScreen.join('; ') + '.');

  const errors = Array.isArray(tech.console) ? tech.console.filter(row => row && row.s === 'error').slice(-8) : [];
  if (errors.length) lines.push('Ошибки в консоли: ' + errors.map(row => `${row.t || ''} ${row.x || ''}`.trim()).join(' | '));

  // Человек мог снять снимок, убрать его и снять заново с обводкой — тогда в
  // журнале остаётся ошибка «Не удалось подготовить скриншот», хотя снимок
  // есть. Без пояснения агент считает, что картинка не дошла (так и вышло с
  // жалобой №96). Поэтому приложенный снимок прямо назван приложенным.
  const shotTrouble = Array.isArray(tech.console)
    && tech.console.some(row => /скриншот|снимок/i.test(String((row && row.x) || '')));
  if (report?.shotPath && shotTrouble) {
    lines.push('Попытка снимка: в журнале есть отменённая попытка снимка — это не значит, что снимка нет, он приложен выше.');
  }

  const failed = Array.isArray(tech.net) ? tech.net.filter(row => row && row.s >= 400).slice(-8) : [];
  if (failed.length) lines.push('Неудачные запросы: ' + failed.map(row => `${row.m} ${row.p} → ${row.s}`).join(' | '));
  return lines;
}
