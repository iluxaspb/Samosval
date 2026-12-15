(function(){
  if (window.__prettyConfirmV1) return;
  window.__prettyConfirmV1 = true;

  // Открытые подтверждения, которые сами проверяют, не скрыла ли их смена
  // экрана. Штатный обработчик опроса сеанса (applyNasSession в
  // 21-nas-runtime.js) после переключения экранов зовёт __prettyConfirmRecheck:
  // скрытый или перекрытый вопрос завершается отменой, видимый не трогается.
  const visibilityRecheckers = new Set();
  window.__prettyConfirmRecheck = function () {
    visibilityRecheckers.forEach(fn => { try { fn(); } catch (e) {} });
  };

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
      // Был ли вопрос хоть раз действительно виден. Только такой вопрос
      // завершается отменой, когда смена экрана его скрывает или перекрывает.
      // Окно, открытое сразу под чужим слоем (посторонний вопрос над
      // ограничением), как и раньше остаётся на месте: клавиша его не
      // подтверждает, Escape отменяет.
      let wasVisible = false;
      function markReady() {
        if (ready || closed) return;
        ready = true;
        overlay.classList.add('pcm-ready');
        // Смена экрана могла спрятать окно ещё до готовности: проверяем сразу,
        // как только карточка встала, а не ждём следующего опроса.
        recheckVisibility();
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
        visibilityRecheckers.delete(recheckVisibility);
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
        // Пока подтверждение закрывалось (280 мс), мог открыться новый слой
        // (например, немодальная жалоба). Его фокус не отбираем.
        if (typeof window.__wtFocusKeepCurrent === 'function' && window.__wtFocusKeepCurrent(opener)) return;
        if (!opener || opener === document.body || opener === document.documentElement) return;
        if (!opener.isConnected || opener.disabled || typeof opener.focus !== 'function') return;
        // Не отдаём фокус скрытому инициатору: смена экрана могла спрятать его
        // вместе с прежним экраном или накрыть новым экраном. Кнопка остаётся
        // в разметке, но человек её не видит, и Tab пошёл бы из невидимого
        // места. Проверяем, что инициатор действительно на виду.
        if (!pointHits(opener)) return;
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
      // Окно больше не на виду: его экран спрятан (display:none у контейнера
      // или у самого окна) либо поверх него лёг другой слой (например, экран
      // ограничения доступа при смене статуса). В этом случае вопрос нельзя
      // ни удерживать фокусом, ни подтверждать.
      function overlayHidden() {
        if (!overlay.isConnected) return true;
        if (!overlay.getClientRects().length) return true;
        const cs = getComputedStyle(overlay);
        if (cs.display === 'none' || cs.visibility === 'hidden') return true;
        const r = card.getBoundingClientRect();
        if (!r.width || !r.height) return true;
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return !hit || !(hit === card || card.contains(hit) || hit.contains(card));
      }
      // Запомнить, что вопрос реально показан. Снимаем это на первом кадре
      // после pcm-open, ещё до готовности карточки. Иначе смена статуса в
      // первые ~0,4 с (между появлением окна и markReady) уходила из
      // перепроверки по !ready, markReady видел окно уже скрытым, wasVisible
      // оставался false — и невидимый вопрос продолжал держать Tab. Теперь
      // видимое в первом кадре и накрытое до markReady окно завершается
      // отменой; окно, скрытое уже в первом кадре (посторонний вопрос над
      // экраном ограничения, Y), остаётся как раньше.
      function captureVisible() {
        if (closed || wasVisible) return;
        if (!overlayHidden()) wasVisible = true;
      }
      // Проверка видимости окна по сигналу смены экрана: скрытое окно
      // завершается отменой, видимое остаётся. Вызывается из applyNasSession
      // после переключения экранов и при готовности карточки.
      function recheckVisibility() {
        if (closed || !ready) return;
        if (!overlayHidden()) { wasVisible = true; return; }
        if (wasVisible) close(false);
      }
      visibilityRecheckers.add(recheckVisibility);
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
        // Смена экрана могла скрыть или перекрыть вопрос. Тогда подтверждение
        // завершается отменой: Tab не перехватывается и уходит к видимому
        // управлению, а Enter и пробел не исполняют действие. Видимое окно
        // сюда не попадает и работает как раньше.
        if (ready && wasVisible && overlayHidden()) {
          close(false);
          if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
            e.preventDefault();
            e.stopPropagation();
          }
          return;
        }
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
        // Первый кадр окна уже на экране: запоминаем, что вопрос реально
        // показан, пока смена статуса ещё не пришла. Это и ловит гонку
        // открытия (смену в первые ~0,4 с до markReady).
        captureVisible();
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
