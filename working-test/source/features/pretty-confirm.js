(function(){
  if (window.__prettyConfirmV1) return;
  window.__prettyConfirmV1 = true;

  // Внешний вид окна задан один раз в styles/style-04.css (правила .modal /
  // .pcm-card). Здесь только разметка и поведение, чтобы все окна приложения
  // выглядели одинаково (решение владельца 01.12.2026).

  // ===== showConfirmModal =====
  // opts: {
  //   confirmLabel: 'Да',
  //   cancelLabel: 'Отмена',
  //   danger: false,       // → красная кнопка + красная иконка
  //   variant: 'primary' | 'danger' | 'success' | 'warning',  // альтернатива
  //   icon: '❓' | '⚠️' | ...,
  //   hideCancel: false,    // если нужен только «ОК»
  //   focus: 'cancel',      // безопасный default: фокус на отмене
  //   enterConfirms: false  // Enter не подтверждает опасное действие
  // }
  window.showConfirmModal = function(title, message, opts) {
    opts = opts || {};
    const confirmLabel = opts.confirmLabel || 'Подтвердить';
    const cancelLabel = opts.cancelLabel || 'Отмена';
    const hideCancel = !!opts.hideCancel;
    const icon = opts.icon || '❓';

    // Определяем вариант
    let variant = opts.variant || (opts.danger ? 'danger' : 'primary');
    // Legacy: danger → красная кнопка
    if (opts.danger === true && !opts.variant) variant = 'danger';

    return new Promise(resolve => {
      // Уже есть открытый — принудительно закрываем
      if(window.__closeActiveConfirmation)window.__closeActiveConfirmation(false);

      const overlay = document.createElement('div');
      overlay.className = 'pcm-overlay';

      const card = document.createElement('div');
      card.className = 'pcm-card';

      const iconCls = variant === 'danger' ? 'pcm-danger'
                     : variant === 'warning' ? 'pcm-warning'
                     : variant === 'success' ? 'pcm-success' : '';

      const btnConfirmCls = 'pcm-btn-confirm ' + (
        variant === 'danger' ? 'pcm-danger'
        : variant === 'success' ? 'pcm-success'
        : variant === 'warning' ? 'pcm-warning' : ''
      );

      card.innerHTML = `
        <div class="pcm-icon-wrap ${iconCls}">${icon}</div>
        <div class="pcm-title"></div>
        <div class="pcm-message"></div>
        <div class="pcm-actions">
          ${hideCancel ? '' : `<button class="pcm-btn pcm-btn-cancel"></button>`}
          <button class="pcm-btn ${btnConfirmCls}"></button>
        </div>
      `;

      card.querySelector('.pcm-title').textContent = title || '';
      // message разрешаем с HTML
      card.querySelector('.pcm-message').innerHTML = message || '';
      if (!hideCancel) card.querySelector('.pcm-btn-cancel').textContent = cancelLabel;
      card.querySelector('.pcm-btn-confirm').textContent = confirmLabel;

      overlay.appendChild(card);
      document.body.appendChild(overlay);

      // Анимация открытия
      requestAnimationFrame(() => {
        overlay.classList.add('pcm-open');
      });

      // Хелпер закрытия
      let closed = false;
      function close(result) {
        if (closed) return;
        closed = true;document.removeEventListener('keydown',onKey);if(window.__closeActiveConfirmation===close)window.__closeActiveConfirmation=null;
        overlay.classList.remove('pcm-open');
        setTimeout(() => {
          if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
          resolve(result);
        }, 280);
      }

      // Кнопки
      if (!hideCancel) {
        card.querySelector('.pcm-btn-cancel').addEventListener('click', () => close(false));
      }
      card.querySelector('.pcm-btn-confirm').addEventListener('click', () => close(true));

      window.__closeActiveConfirmation=close;
      // Клик по фону — отмена
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) close(false);
      });

      // Escape — отмена, Enter — подтверждение (если это не опасный диалог,
      // для которого Enter должен достаться кнопке в фокусе).
      function onKey(e) {
        if (e.key === 'Escape') { document.removeEventListener('keydown', onKey); close(false); }
        else if (e.key === 'Enter' && opts.enterConfirms !== false) { document.removeEventListener('keydown', onKey); close(true); }
      }
      document.addEventListener('keydown', onKey);

      // Фокус по умолчанию — на подтверждении. Опасные диалоги просят
      // focus:'cancel', чтобы случайный Enter не выполнил необратимое действие.
      setTimeout(() => {
        try {
          const target = opts.focus === 'cancel'
            ? card.querySelector('.pcm-btn-cancel')
            : card.querySelector('.pcm-btn-confirm');
          target?.focus({ preventScroll: true });
        } catch(e) {}
      }, 100);
    });
  };

  // ===== Алиас на всякий случай =====
  window.confirmModal = window.showConfirmModal;

  console.log('[pretty-confirm] ✅ Красивое окно подтверждения готово.');
})();