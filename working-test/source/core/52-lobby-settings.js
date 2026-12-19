// Настройки приветственного экрана: матрица «раздел × роль» (design «Этап 3»,
// решения владельца 30.11.2026 и 01.12.2026).
//
// Настройка ГЛАВНАЯ (решение владельца 01.12.2026): включённый раздел видно
// даже без права раздела, выключенный — скрыт. Единственное исключение —
// админка: её видит только роль «администратор», настройкой не выдаётся.
// Действующий набор отдаёт сервер (GET /api/v2/lobby/sections), он же хранит
// матрицу.
//
// Матрица читается и сохраняется через транспорт v2 (41-v2-transport.js):
// GET/POST /api/v2/lobby/sections/admin с ревизией. Сохранение — только через
// общее окно подтверждения со списком изменений простым языком:
// «Игры: Мастер — было видно, станет скрыто». Без подтверждения запрос не
// уходит вовсе.
//
// Экран компактный: таблица прокручивается внутри своего блока (страница по
// ширине не разъезжается), клетки не ниже 44 точек, только переменные темы
// (--bg/--card/--text/--muted/--border/--primary/--danger), поэтому читается
// и на светлой, и на тёмной теме.
//
// Файл — classic script (IIFE → globalThis), DOM и транспорт инжектируются:
// поэтому правила проверяются без сети и без браузера.
(function (root) {
  'use strict';

  // Порядок строк и столбцов — как в дизайне: сначала игры, затем рабочие
  // разделы. Идентификаторы совпадают с серверными (миграция 037).
  const SECTIONS = Object.freeze([
    Object.freeze({ id: 'games', label: 'Игры', icon: '🎮' }),
    Object.freeze({ id: 'timesheet_history', label: 'Табель прошлых смен', icon: '▦' }),
    Object.freeze({ id: 'directories', label: 'Справочники', icon: '🗄' }),
    Object.freeze({ id: 'history', label: 'История', icon: '🕘' }),
    Object.freeze({ id: 'settings', label: 'Настройки', icon: '⚙️' }),
    Object.freeze({ id: 'admin', label: 'Админка', icon: '👑' }),
    Object.freeze({ id: 'online', label: 'Кто онлайн', icon: '🟢' }),
    Object.freeze({ id: 'chat', label: 'Чат', icon: '💬' })
  ]);

  const ROLES = Object.freeze([
    Object.freeze({ id: 'admin', label: 'Администратор', short: 'Админ' }),
    Object.freeze({ id: 'senior_foreman', label: 'Старший прораб', short: 'Ст. прораб' }),
    Object.freeze({ id: 'foreman', label: 'Прораб', short: 'Прораб' }),
    Object.freeze({ id: 'master', label: 'Мастер', short: 'Мастер' }),
    Object.freeze({ id: 'lopater', label: 'Лопатёр', short: 'Лопатёр' }),
    Object.freeze({ id: 'viewer', label: 'Наблюдатель', short: 'Наблюд.' })
  ]);

  const EXPLAIN = 'Здесь решается, что человек видит до входа в смену. '
    + 'Включённое видно, даже если в правах раздела нет; кроме админки.';
  const LOCKED_NOTE = 'Админку видит только администратор — это не настройка.';
  const LOCKED_TITLE = 'Админку видит только администратор';
  const OFFLINE_LOAD = 'Настройки с сервера недоступны: показаны текущие значения. '
    + 'Сохранить пока нельзя.';
  const OFFLINE_SAVE = 'Нет связи с сервером: сохранить нельзя.';
  const CONFLICT = 'Настройки изменил другой администратор, обновите страницу.';
  const FORBIDDEN = 'Менять настройки может только администратор.';
  const GENERIC_LOAD = 'Не удалось загрузить настройки. Показаны текущие значения.';
  const GENERIC_SAVE = 'Не удалось сохранить настройки. Попробуйте ещё раз.';

  function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  // Настройка главная: включённое видно даже без права раздела (решение
  // владельца 01.12.2026). Единственное исключение — админка: она остаётся
  // только у роли «администратор», и настройкой её никому не выдать.
  function isLocked(role, section) {
    return section === 'admin';
  }

  // Значения по умолчанию повторяют поведение 1.11.0/1.12.0: выпуск ничего
  // не ломает, пока админ не изменил матрицу. Линия и рейсы в лобби не
  // настраиваются вовсе: без смены они закрыты у всех (решение 01.12.2026).
  function defaultMatrix() {
    const matrix = {};
    for (const role of ROLES) {
      const row = {};
      for (const section of SECTIONS) row[section.id] = true;
      matrix[role.id] = row;
    }
    // Старший прораб и прораб видят рабочие разделы, как и раньше.
    for (const role of ['senior_foreman', 'foreman']) {
      matrix[role].timesheet_history = true;
      matrix[role].directories = true;
      matrix[role].history = true;
      matrix[role].admin = false;
    }
    // Мастер и лопатёр — только Линия, игры и настройки.
    for (const role of ['master', 'lopater']) {
      matrix[role].timesheet_history = false;
      matrix[role].directories = false;
      matrix[role].history = false;
      matrix[role].admin = false;
    }
    // Наблюдатель играет наравне: игры ему видны, а результаты скрывает
    // сервер (design «Этап 2», правило инкогнито).
    matrix.viewer.timesheet_history = false;
    matrix.viewer.directories = false;
    matrix.viewer.history = false;
    matrix.viewer.admin = false;
    return matrix;
  }

  function cloneMatrix(input) {
    const out = {};
    for (const role of Object.keys(input || {})) out[role] = Object.assign({}, input[role]);
    return out;
  }

  // Серверная матрица накладывается на значения по умолчанию: недостающую
  // клетку считаем прежней, а не выключенной. Админка остаётся только у
  // администратора — это правило, а не настройка.
  function mergeMatrix(input) {
    const matrix = defaultMatrix();
    if (!isRecord(input)) return matrix;
    for (const role of ROLES) {
      const row = input[role.id];
      if (!isRecord(row)) continue;
      for (const section of SECTIONS) {
        if (typeof row[section.id] === 'boolean') matrix[role.id][section.id] = row[section.id];
      }
    }
    for (const role of ROLES) {
      if (role.id === 'admin') continue;
      matrix[role.id].admin = false;
    }
    matrix.admin.admin = true;
    return matrix;
  }

  function describeResult(result, fallback) {
    const error = result && result.error ? result.error : null;
    const status = error ? Number(error.status) || 0 : 0;
    const code = error && typeof error.code === 'string' ? error.code : '';
    if (status === 409 || code === 'revision-conflict' || code === 'stale-revision'
      || code === 'conflict') return CONFLICT;
    if (status === 403 || code === 'forbidden' || code === 'admin-only') return FORBIDDEN;
    return fallback;
  }

  function createLobbySettings(options) {
    const config = options || {};
    const doc = config.doc || root.document;
    if (!doc || typeof doc.createElement !== 'function') throw new TypeError('lobby-settings-requires-document');
    const mount = config.mount || null;
    const transport = config.transport || null;
    const confirm = typeof config.confirm === 'function' ? config.confirm : null;
    const notify = typeof config.notify === 'function' ? config.notify : function () {};
    const onChange = typeof config.onChange === 'function' ? config.onChange : function () {};

    const state = {
      matrix: defaultMatrix(),
      baseline: defaultMatrix(),
      revision: null,
      loading: false,
      saving: false,
      loaded: false,
      error: '',
      status: ''
    };

    function el(tag, className, textValue) {
      const node = doc.createElement(tag);
      if (className) node.className = className;
      if (textValue !== undefined && textValue !== null) node.textContent = String(textValue);
      return node;
    }

    function clear(node) {
      if (!node) return;
      while (node.children && node.children.length) node.removeChild(node.children[0]);
      if (!node.children && 'textContent' in node) node.textContent = '';
    }

    function valueOf(role, section) {
      const row = state.matrix[role];
      return isRecord(row) ? row[section] === true : false;
    }

    // Список отличий от сохранённого состояния. Сравниваем только известные
    // роли и разделы: матрица фиксированная (design «Этап 3»).
    function changes() {
      const list = [];
      for (const role of ROLES) {
        for (const section of SECTIONS) {
          const before = state.baseline[role.id] && state.baseline[role.id][section.id] === true;
          const after = valueOf(role.id, section.id);
          if (before === after) continue;
          list.push({
            role: role.id,
            roleLabel: role.label,
            section: section.id,
            sectionLabel: section.label,
            from: before,
            to: after
          });
        }
      }
      return list;
    }

    function changesText(list) {
      return list.map(item => item.sectionLabel + ': ' + item.roleLabel
        + ' — было ' + (item.from ? 'видно' : 'скрыто')
        + ', станет ' + (item.to ? 'видно' : 'скрыто')).join('\n');
    }

    function askConfirm(list) {
      if (!confirm) return Promise.resolve(false);
      return Promise.resolve(confirm('Сохранить настройки?', changesText(list), {
        confirmLabel: 'Сохранить',
        cancelLabel: 'Отмена',
        variant: 'primary',
        icon: '💾',
        focus: 'cancel',
        enterConfirms: false
      }));
    }

    function toggle(role, section) {
      if (isLocked(role, section)) return false;
      if (!state.matrix[role]) state.matrix[role] = {};
      state.matrix[role][section] = !valueOf(role, section);
      state.status = '';
      render();
      return state.matrix[role][section];
    }

    function toggleButton(role, section) {
      const value = valueOf(role.id, section.id);
      const locked = isLocked(role.id, section.id);
      const button = el('button', 'lobby-perm'
        + (value ? ' is-on' : '')
        + (locked ? ' is-locked' : ''));
      button.type = 'button';
      button.dataset.role = role.id;
      button.dataset.section = section.id;
      button.setAttribute('role', 'switch');
      button.setAttribute('aria-checked', value ? 'true' : 'false');
      button.setAttribute('aria-label', section.label + ' — ' + role.label + ': '
        + (value ? 'видно' : 'скрыто'));
      button.textContent = value ? '✓' : '—';
      if (locked) {
        button.disabled = true;
        button.setAttribute('aria-disabled', 'true');
        button.title = LOCKED_TITLE;
      } else {
        button.addEventListener('click', function () { return toggle(role.id, section.id); });
      }
      return button;
    }

    function table() {
      const scroll = el('div', 'lobby-settings-scroll');
      const grid = el('table', 'lobby-matrix');
      const head = el('thead');
      const headRow = el('tr');
      headRow.appendChild(el('th', 'lobby-matrix-corner', 'Раздел'));
      for (const role of ROLES) {
        const cell = el('th', 'lobby-matrix-role', role.short);
        cell.title = role.label;
        cell.setAttribute('aria-label', role.label);
        headRow.appendChild(cell);
      }
      head.appendChild(headRow);
      grid.appendChild(head);

      const body = el('tbody');
      for (const section of SECTIONS) {
        const row = el('tr');
        const name = el('th', 'lobby-matrix-section', section.icon + ' ' + section.label);
        name.scope = 'row';
        row.appendChild(name);
        for (const role of ROLES) {
          const cell = el('td');
          cell.appendChild(toggleButton(role, section));
          row.appendChild(cell);
        }
        body.appendChild(row);
      }
      grid.appendChild(body);
      scroll.appendChild(grid);
      return scroll;
    }

    function render() {
      if (!mount) return null;
      const screen = el('div', 'lobby-settings');
      screen.appendChild(el('p', 'lobby-settings-note', EXPLAIN));
      if (state.error) {
        const error = el('p', 'lobby-settings-error', state.error);
        error.setAttribute('role', 'alert');
        screen.appendChild(error);
      }
      if (state.loading) screen.appendChild(el('p', 'lobby-settings-loading', 'Загружаем настройки…'));
      screen.appendChild(table());
      screen.appendChild(el('p', 'lobby-settings-note lobby-settings-locked', LOCKED_NOTE));

      const changed = changes().length;
      const status = el('p', 'lobby-settings-status',
        state.status || (changed ? 'Изменений: ' + changed : ''));
      status.setAttribute('role', 'status');
      screen.appendChild(status);

      const save = el('button', 'btn lobby-settings-save',
        state.saving ? 'Сохраняем…' : 'Сохранить');
      save.type = 'button';
      save.disabled = state.saving;
      save.addEventListener('click', function () { return submit(); });
      screen.appendChild(save);

      clear(mount);
      mount.appendChild(screen);
      return screen;
    }

    async function load() {
      render();
      if (state.loaded && changes().length) return { ok: true, skipped: true };
      if (!transport || typeof transport.readLobbySectionsAdmin !== 'function') {
        state.error = OFFLINE_LOAD;
        state.revision = null;
        render();
        return { ok: false, code: 'transport-unavailable' };
      }
      state.loading = true;
      state.error = '';
      state.status = '';
      render();
      const result = await transport.readLobbySectionsAdmin();
      state.loading = false;
      if (!result || result.ok !== true) {
        state.error = describeResult(result, GENERIC_LOAD);
        state.revision = null;
        render();
        return result || { ok: false };
      }
      state.matrix = mergeMatrix(result.matrix);
      state.baseline = cloneMatrix(state.matrix);
      state.revision = Number.isSafeInteger(result.revision) ? result.revision : null;
      state.loaded = true;
      state.error = '';
      render();
      return result;
    }

    // Без подтверждения запрос не уходит: настройка меняет то, что видят
    // другие люди, поэтому спрашиваем всегда, даже если изменение одно.
    async function submit() {
      if (state.saving) return { ok: false, code: 'busy' };
      const list = changes();
      if (!list.length) {
        state.status = 'Изменений нет.';
        render();
        return { ok: false, code: 'no-changes' };
      }
      if (!transport || typeof transport.saveLobbySections !== 'function' || state.revision === null) {
        state.error = OFFLINE_SAVE;
        render();
        return { ok: false, code: 'transport-unavailable' };
      }
      const agreed = await askConfirm(list);
      if (!agreed) return { ok: false, cancelled: true };
      state.saving = true;
      state.error = '';
      state.status = '';
      render();
      // На сервер уходят только отличия, ровно те, что человек подтвердил в
      // окне. Полная матрица не отправляется: сервер принимает `changes` и
      // отвергает лишнюю/чужую форму (условие №40).
      const result = await transport.saveLobbySections({
        revision: state.revision,
        changes: list.map(item => ({
          role: item.role,
          section: item.section,
          allowed: item.to
        }))
      });
      state.saving = false;
      if (!result || result.ok !== true) {
        state.error = describeResult(result, GENERIC_SAVE);
        render();
        return result || { ok: false };
      }
      state.baseline = cloneMatrix(state.matrix);
      state.revision = Number.isSafeInteger(result.revision) ? result.revision : state.revision;
      state.status = 'Настройки сохранены.';
      state.error = '';
      render();
      try { onChange(); } catch (_) { /* лобби обновится следующим опросом */ }
      notify('Настройки приветственного экрана сохранены.', false);
      return result;
    }

    function setMatrix(input, revision) {
      state.matrix = mergeMatrix(input);
      state.baseline = cloneMatrix(state.matrix);
      state.revision = Number.isSafeInteger(revision) ? revision : null;
      state.loaded = true;
      state.error = '';
      state.status = '';
      render();
      return state.matrix;
    }

    function destroy() {
      clear(mount);
    }

    return {
      load,
      render,
      submit,
      save: submit,
      toggle,
      setMatrix,
      changes,
      changesText: function () { return changesText(changes()); },
      destroy,
      state: function () {
        return {
          matrix: cloneMatrix(state.matrix),
          baseline: cloneMatrix(state.baseline),
          revision: state.revision,
          loading: state.loading,
          saving: state.saving,
          loaded: state.loaded,
          error: state.error,
          status: state.status
        };
      }
    };
  }

  root.WorkingTestLobbySettings = Object.freeze({
    createLobbySettings: createLobbySettings,
    defaultMatrix: defaultMatrix,
    mergeMatrix: mergeMatrix,
    changesText: function (list) {
      return (list || []).map(item => item.sectionLabel + ': ' + item.roleLabel
        + ' — было ' + (item.from ? 'видно' : 'скрыто')
        + ', станет ' + (item.to ? 'видно' : 'скрыто')).join('\n');
    },
    isLocked: isLocked,
    SECTIONS: SECTIONS,
    ROLES: ROLES
  });
})(typeof window !== 'undefined' ? window : globalThis);
