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
  //   focus: 'cancel',      // опасные окна: фокус сразу на отмене
  //   enterConfirms: false  // Enter не подтверждает даже на кнопке «Подтвердить»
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
      // Кто открыл окно: после закрытия фокус вернём ему, чтобы клавиатура не
      // уезжала в начало страницы. Берём до вставки окна в DOM.
      const opener = document.activeElement;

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
      const confirmBtn = card.querySelector('.pcm-btn-confirm');
      const cancelBtn = hideCancel ? null : card.querySelector('.pcm-btn-cancel');
      if (cancelBtn) cancelBtn.textContent = cancelLabel;
      confirmBtn.textContent = confirmLabel;

      overlay.appendChild(card);
      // Куда вставить окно. По умолчанию — в body, как у всех окон. Но экран
      // ограничения доступа (#disabledScreen) держит свой слой выше окон
      // (z-index 2147483646 в game-coins-style.css), и обычное подтверждение
      // под ним не видно и не нажимается. Штатный вопрос этого экрана
      // передаёт opts.container — окно встаёт внутрь самого экрана, в его
      // слое: общий слой окон не повышается, ограничение остаётся на месте.
      const host = opts.container && opts.container.nodeType === 1
        ? opts.container : document.body;
      host.appendChild(overlay);

      // Готовность окна. Карточка въезжает (transform 0.38s): пока она не
      // встала, Enter и пробел не должны нажимать кнопки — иначе клавиша,
      // удержанная с прошлого экрана или повторённая в момент появления,
      // подтверждает действие прямо в анимации. Сигнал — transitionend самого
      // перехода карточки; запасной срок считаем из его длительности в CSS,
      // без произвольного общего таймера.
      let ready = false;
      let closed = false;
      function markReady() {
        if (ready || closed) return;
        ready = true;
        overlay.classList.add('pcm-ready');
      }
      function cssOpenMs() {
        return getComputedStyle(card).transitionDuration.split(',').reduce(
          (max, part) => Math.max(max, (parseFloat(part) || 0) * 1000), 0);
      }
      function onOpenTransitionEnd(e) {
        if (e.target !== card || e.propertyName !== 'transform') return;
        card.removeEventListener('transitionend', onOpenTransitionEnd);
        markReady();
      }
      card.addEventListener('transitionend', onOpenTransitionEnd);

      // Хелпер закрытия
      function close(result) {
        if (closed) return;
        closed = true;
        document.removeEventListener('keydown', onKeyDown, true);
        document.removeEventListener('keyup', onKeyUp, true);
        if(window.__closeActiveConfirmation===close)window.__closeActiveConfirmation=null;
        overlay.classList.remove('pcm-open');
        overlay.classList.remove('pcm-ready');
        setTimeout(() => {
          if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
          restoreFocus();
          resolve(result);
        }, 280);
      }

      // Фокус возвращаем инициатору, но не отбираем его у следующего окна:
      // если за время закрытия открылось новое подтверждение, оно и решает,
      // где стоять фокусу.
      function restoreFocus() {
        if (window.__closeActiveConfirmation) return;
        if (document.querySelector('.pcm-overlay')) return;
        if (!opener || opener === document.body || opener === document.documentElement) return;
        if (!opener.isConnected || opener.disabled || typeof opener.focus !== 'function') return;
        try { opener.focus({ preventScroll: true }); } catch (e) {}
      }

      // Кнопки
      if (cancelBtn) cancelBtn.addEventListener('click', () => close(false));
      confirmBtn.addEventListener('click', () => close(true));

      window.__closeActiveConfirmation=close;
      // Клик по фону — отмена
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) close(false);
      });

      // Клавиатура. Escape — всегда отмена. Tab и Shift+Tab не выпускают фокус
      // из окна, даже когда кнопка одна. Enter и пробел нажимают ту кнопку,
      // что в фокусе, но только когда карточка уже встала и клавиша не
      // автоповтор. opts.enterConfirms:false по-прежнему запрещает Enter
      // на «Подтвердить»: опасное действие подтверждают явным кликом.
      let spaceBlocked = false;
      // Кнопка реально под пальцем/курсором: верхний элемент в её центре —
      // она сама или её содержимое. Нужен, чтобы окно, оставшееся под
      // перекрывающим экраном, нельзя было подтвердить клавишей.
      function pointHits(el) {
        if (!el || typeof el.getBoundingClientRect !== 'function') return false;
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) return false;
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return !!hit && (hit === el || el.contains(hit) || hit.contains(el));
      }
      function dialogButtons() {
        return Array.prototype.filter.call(card.querySelectorAll('.pcm-btn'),
          b => !b.disabled && b.getClientRects().length > 0);
      }
      function trapTab(e) {
        const list = dialogButtons();
        e.preventDefault();
        e.stopPropagation();
        if (!list.length) return;
        const at = list.indexOf(document.activeElement);
        const next = at === -1
          ? (e.shiftKey ? list[list.length - 1] : list[0])
          : list[(at + (e.shiftKey ? -1 : 1) + list.length) % list.length];
        try { next.focus({ preventScroll: true }); } catch (err) {}
      }
      function focusDefault() {
        const target = (opts.focus === 'cancel' && cancelBtn) ? cancelBtn : confirmBtn;
        try { target.focus({ preventScroll: true }); } catch (e) {}
      }
      function onKeyDown(e) {
        if (closed) return;
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(false); return; }
        if (e.key === 'Tab') { trapTab(e); return; }
        if (e.key === 'Enter' && opts.enterConfirms === false && e.target === confirmBtn) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
        // Окно может остаться под перекрывающим экраном (экран ограничения
        // доступа держит свой слой). Тогда клавиша не должна ни нажимать
        // кнопку фона, ни подтверждать невидимое окно за спиной ограничения.
        // Смотрим фактическое попадание, а не только activeElement: при
        // касании фокус на кнопке ставит не пользователь.
        if (!card.contains(document.activeElement) || !pointHits(document.activeElement)) {
          e.preventDefault();
          e.stopPropagation();
          if (e.key !== 'Enter') spaceBlocked = true;
          // Фокус уводим в окно, только когда окно действительно на виду.
          if (pointHits(confirmBtn) || (cancelBtn && pointHits(cancelBtn))) focusDefault();
          return;
        }
        if (!ready || e.repeat) {
          e.preventDefault();
          e.stopPropagation();
          if (e.key !== 'Enter') spaceBlocked = true;
        }
      }
      function onKeyUp(e) {
        if (e.key !== ' ' && e.key !== 'Spacebar') return;
        if (spaceBlocked || !ready || !card.contains(document.activeElement)
            || !pointHits(document.activeElement)) {
          e.preventDefault();
          e.stopPropagation();
          spaceBlocked = false;
        }
      }
      document.addEventListener('keydown', onKeyDown, true);
      document.addEventListener('keyup', onKeyUp, true);

      // Открытие: показываем подложку и сразу ставим фокус на кнопку по
      // умолчанию (опасные окна просят focus:'cancel'), чтобы Tab не уходил
      // на кнопки фона.
      requestAnimationFrame(() => {
        overlay.classList.add('pcm-open');
        focusDefault();
        const ms = cssOpenMs();
        if (ms > 0) setTimeout(markReady, ms + 40);
        else requestAnimationFrame(markReady);
      });
    });
  };

  // ===== Алиас на всякий случай =====
  window.confirmModal = window.showConfirmModal;

  console.log('[pretty-confirm] ✅ Красивое окно подтверждения готово.');
})();
