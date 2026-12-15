/* Общие правила материала и направления (план аудита 106, №41).
 *
 * Один исполняемый источник для двух потребителей:
 *   • Линия — features/direction-ui.js: классический скрипт, грузится тегом
 *     <script> в shell.html раньше модуля Линии, поэтому правила готовы
 *     синхронно к первому вызову;
 *   • Табель — tabel-v2/line-materials.mjs (через workspace.mjs): ESM,
 *     импортирует этот же файл по тому же пути.
 *
 * Файл — классический скрипт без export. При импорте из ESM он выполняется
 * ещё раз, поэтому инициализация идемпотентна: уже готовый объект не
 * подменяется, а module.exports всегда указывает на него же.
 *
 * Здесь только общее: очистка названия материала (пробелы в один, trim,
 * предел 40) и разбор направления (default/local/object). Подписи, ключи и
 * форматы остаются у потребителей: у Линии «по умолчанию»/«по месту»/метка
 * и ключ 'object:<метка>', у Табеля пара {material,direction} без подписи.
 */
(function (root) {
  'use strict';
  if (!root) return;

  var MATERIAL_MAX = 40;

  function normalizeMaterialName(value) {
    var text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    return text.length > MATERIAL_MAX ? text.slice(0, MATERIAL_MAX) : text;
  }

  function normalizeDestination(value) {
    if (!value || typeof value !== 'object') return { mode: 'default', label: '' };
    var mode = value.mode === 'local' ? 'local' : value.mode === 'object' ? 'object' : 'default';
    if (mode === 'object') return { mode: 'object', label: String(value.label == null ? '' : value.label).trim() };
    return { mode: mode, label: '' };
  }

  var api = root.SamosvalMaterialRules;
  if (!api || typeof api.normalizeMaterialName !== 'function' || typeof api.normalizeDestination !== 'function') {
    api = {
      MATERIAL_MAX: MATERIAL_MAX,
      normalizeMaterialName: normalizeMaterialName,
      normalizeDestination: normalizeDestination
    };
    root.SamosvalMaterialRules = api;
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : this);
