(function(){
  if (window.__resetHoldV5) return;
  window.__resetHoldV5 = true;

  // ===== Значение по умолчанию для holdResetCycle =====
  // Настройка удержания живёт в общем ключе шелла 'working-test-settings'.
  // Значение из прежнего отдельного ключа (см. константу ниже) переносится
  // сюда один раз и удаляется.
  const HOLD_SETTINGS_KEY = 'working-test-settings';
  const HOLD_SETTINGS_LEGACY_KEY = 'working-test-settings-test347';
  function readHoldSettings() {
    try { return JSON.parse(localStorage.getItem(HOLD_SETTINGS_KEY) || '{}') || {}; }
    catch(e) { return {}; }
  }
  function writeHoldSettings(stored) {
    try { localStorage.setItem(HOLD_SETTINGS_KEY, JSON.stringify(stored)); } catch(e) {}
  }
  function migrateHoldSettings() {
    try {
      const stored = readHoldSettings();
      if (typeof stored.holdResetCycle === 'undefined') {
        let legacy = null;
        try { legacy = JSON.parse(localStorage.getItem(HOLD_SETTINGS_LEGACY_KEY) || 'null'); } catch(e) {}
        if (legacy && typeof legacy.holdResetCycle !== 'undefined') {
          stored.holdResetCycle = legacy.holdResetCycle;
          writeHoldSettings(stored);
        }
      }
      localStorage.removeItem(HOLD_SETTINGS_LEGACY_KEY);
    } catch(e) {}
  }
  (function initDefault() {
    migrateHoldSettings();
    const stored = readHoldSettings();
    if (typeof stored.holdResetCycle === 'undefined') {
      stored.holdResetCycle = 0.5;
      writeHoldSettings(stored);
    }
  })();

  function getHoldResetCycle() {
    migrateHoldSettings();
    try {
      const stored = readHoldSettings();
      const v = parseFloat(stored.holdResetCycle);
      return (!isNaN(v) && v >= 0.1) ? v : 0.5;
    } catch(e) { return 0.5; }
  }

  // ===== CSS =====
  // Стили кнопки сброса (admin-can-hold) — в styles/owner-reset-hold.css
  // (блок «Сброс таймера ходки», владелец этого файла, аудит №43); старые
  // инъекции чистим на случай обновления канала.
  ['reset-via-cooldown-css', 'reset-hold-css', 'reset-hold-v4-css', 'reset-hold-v5-css'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.remove();
  });

  // ===== Функция сброса =====
  window.resetCycleViaCooldown = async function(truckId) {
    if (!(typeof hasPermission === 'function' && hasPermission('line_timer_reset'))) { showError('Нет права сбрасывать таймер ходки'); return; }
    const st = state.truckStatus[truckId];
    if (!st) return;
    const t = findTruck(truckId);
    const tName = t ? `${t.brand} ${t.number}` : 'Машина';

    let ok;
    if (typeof window.showConfirmModal === 'function') {
      ok = await window.showConfirmModal(
        'Сбросить таймер ходки?',
        `Машина <b>${tName}</b> недавно грузилась. Сброс обнулит таймер, и кнопка «Приехал» станет доступна сразу.`,
        { confirmLabel: '🔄 Да, сбросить', cancelLabel: 'Отмена', danger: true, icon: '⏱' }
      );
    } else {
      ok = (await appConfirm(`Сбросить таймер ходки для ${tName}?`));
    }
    if (!ok) return;

    offlineQueueAction('reset',truckId,captureLineIntent(truckId));
  };

  // ===== Удержание =====
  const holdState = { truckId: null, btn: null, timer: null, vibInt: null, pointerId: null };

  function startHold(truckId, btn, pointerId) {
    cancelHold(true);
    holdState.truckId = truckId;
    holdState.btn = btn;
    holdState.pointerId = pointerId;

    const hs = getHoldResetCycle();

    if (navigator.vibrate) {
      try { navigator.vibrate(20); } catch(e) {}
      holdState.vibInt = setInterval(() => { try { navigator.vibrate(25); } catch(e) {} }, 120);
    }

    btn.style.setProperty('--hold-duration', hs + 's');
    btn.classList.add('admin-holding');

    holdState.timer = setTimeout(() => {
      const tid = holdState.truckId;
      finishHold();
      if (tid) window.resetCycleViaCooldown(tid);
    }, hs * 1000);
  }

  function cancelHold(removeClass) {
    if (holdState.timer) { clearTimeout(holdState.timer); holdState.timer = null; }
    if (holdState.vibInt) { clearInterval(holdState.vibInt); holdState.vibInt = null; }
    if (removeClass !== false && holdState.btn) {
      try { holdState.btn.classList.remove('admin-holding'); } catch(e) {}
    }
    holdState.truckId = null;
    holdState.btn = null;
    holdState.pointerId = null;
  }

  function finishHold() {
    if (holdState.timer) { clearTimeout(holdState.timer); holdState.timer = null; }
    if (holdState.vibInt) { clearInterval(holdState.vibInt); holdState.vibInt = null; }
    if (holdState.btn) { try { holdState.btn.classList.remove('admin-holding'); } catch(e) {} }
    holdState.truckId = null;
    holdState.btn = null;
    holdState.pointerId = null;
  }

  function isCooldownArrive(btn) {
    if (!btn) return false;
    if (btn.querySelector('[data-load-ts]')) return true;
    if (btn.querySelector('.cooldown-timer')) return true;
    if ((btn.textContent || '').includes('Ходка')) return true;
    return false;
  }

  document.addEventListener('pointerdown', (e) => {
    if (typeof hasPermission !== 'function' || !hasPermission('line_timer_reset')) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const btn = e.target.closest('.btn-arrive');
    if (!btn) return;
    if (!isCooldownArrive(btn)) return;
    const card = btn.closest('.truck-card[data-truck-id]');
    if (!card) return;
    const truckId = card.dataset.truckId;
    if (!truckId) return;
    e.preventDefault();
    e.stopPropagation();
    startHold(truckId, btn, e.pointerId);
  }, { capture: true, passive: false });

  document.addEventListener('pointerup', (e) => {
    if (holdState.pointerId === e.pointerId) cancelHold();
  }, { capture: true });

  document.addEventListener('pointercancel', (e) => {
    if (holdState.pointerId === e.pointerId) cancelHold();
  }, { capture: true });

  // ===== Отметка кнопок =====
  function markCooldownButtons() {
    const list = document.getElementById('trucksLineList');
    if (!list) return;
    list.querySelectorAll('.truck-card[data-truck-id] .btn-arrive').forEach(btn => {
      if (isCooldownArrive(btn)) {
        if (typeof hasPermission === 'function' && hasPermission('line_timer_reset')) btn.classList.add('admin-can-hold');
        else btn.classList.remove('admin-can-hold');
      } else {
        btn.classList.remove('admin-can-hold');
      }
    });
  }

  let listObs = null;
  function attachObs() {
    const list = document.getElementById('trucksLineList');
    if (!list || list.dataset.resetObsV5 === '1') return;
    list.dataset.resetObsV5 = '1';
    if (listObs) listObs.disconnect();
    listObs = new MutationObserver(() => markCooldownButtons());
    listObs.observe(list, { childList: true, subtree: true });
  }

  registerLineHook({ after() {
    setTimeout(markCooldownButtons, 20);
    setTimeout(markCooldownButtons, 100);
    setTimeout(markCooldownButtons, 300);
  } });

  setInterval(() => { attachObs(); markCooldownButtons(); }, 500);
  setTimeout(attachObs, 100);
  setTimeout(markCooldownButtons, 500);
  setTimeout(markCooldownButtons, 1500);

  // ===== Настройка в шестерёнке (у кого есть право сброса) =====
  function addSettingToModal() {
    if (!(typeof hasPermission === 'function' && hasPermission('line_timer_reset'))) return;
    const modalBody = document.querySelector('#settingsModal .modal-body');
    if (!modalBody) return;
    if (document.getElementById('setting-hold-reset-group')) return;

    const group = document.createElement('div');
    group.className = 'form-group';
    group.id = 'setting-hold-reset-group';
    group.innerHTML = `
      <label>🔄 Удержание «Сброс таймера ходки» (сек)</label>
      <input type="number" step="0.1" min="0.1" max="5" id="settingHoldResetCycle" class="form-control">
      <div style="font-size:10px;color:var(--muted);margin-top:4px;">Долгое удержание кнопки «Ходка» сбрасывает таймер ходки самосвала и сразу возвращает кнопку «Приехал». Право выдаётся в матрице прав, раздел «Работа самосвалов».</div>
    `;

    const cycleGroup = document.getElementById('settingCycleMinutes')?.closest('.form-group');
    if (cycleGroup && cycleGroup.parentNode === modalBody) {
      cycleGroup.parentNode.insertBefore(group, cycleGroup.nextSibling);
    } else {
      modalBody.appendChild(group);
    }

    const inp = group.querySelector('#settingHoldResetCycle');
    inp.value = getHoldResetCycle();

    inp.addEventListener('change', () => {
      let v = parseFloat(inp.value);
      if (isNaN(v)) v = 0.5;
      v = Math.max(0.1, Math.min(5, v));
      v = Math.round(v * 10) / 10;

      const stored = readHoldSettings();
      stored.holdResetCycle = v;
      writeHoldSettings(stored);
      settings.holdResetCycle = v;
      inp.value = v;

      if (window.showToastEl) window.showToastEl('⏱ Удержание сброса: ' + v + 'с', false);
    });
  }

  const origOpenSettings = window.openSettingsModal;
  window.openSettingsModal = function() {
    if (origOpenSettings) origOpenSettings.apply(this, arguments);
    setTimeout(addSettingToModal, 30);
    setTimeout(addSettingToModal, 150);
  };

  console.log('[reset-hold-v5] ✅ Активен. Настройка удержания — по праву line_timer_reset.');
})();