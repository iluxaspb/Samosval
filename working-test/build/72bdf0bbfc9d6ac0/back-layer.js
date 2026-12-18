// Аудит 106, п.33: кнопка Android «Назад» закрывает ровно верхний слой.
//
// Оболочка APK вызывает window.__wtCloseTopLayer(). Функция находит реально
// видимый верхний слой (нативный модальный dialog в top layer или обычное
// окно с наибольшим z-index и поздним положением в DOM) и закрывает его
// штатным путём: кнопкой «Отмена»/«Закрыть» или штатным API модуля.
// Прямое скрытие DOM запрещено: иначе остаются обработчики, фокус и состояние.
// Возвращает true, если слой был закрыт (или уже закрывается — быстрый повтор
// во время анимации поглощается), и false, если закрывать нечего.
(function (root) {
  'use strict';

  function bySelector(selector, scope) {
    try { return (scope || document).querySelector(selector); } catch (error) { return null; }
  }

  function clickNode(node) {
    if (!node || typeof node.click !== 'function') return false;
    node.click();
    return true;
  }

  function hasClass(el, name) {
    return !!(el && el.classList && el.classList.contains(name));
  }

  function isShown(el) {
    if (!el || !el.isConnected) return false;
    const cs = root.getComputedStyle(el);
    if (!cs || cs.display === 'none' || cs.visibility === 'hidden') return false;
    if (Number(cs.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function zIndexOf(el) {
    const cs = root.getComputedStyle(el);
    const z = cs ? parseInt(cs.zIndex, 10) : 0;
    return isFinite(z) ? z : 0;
  }

  function closeDialogWith(dialog, button) {
    if (clickNode(button) && !dialog.open) return true;
    if (typeof dialog.close === 'function') {
      try { dialog.close(); } catch (error) { return false; }
      return !dialog.open;
    }
    return false;
  }

  // Нативный модальный dialog (showModal) всегда выше обычных слоёв.
  // null — модальных dialog нет, можно искать обычные слои.
  function closeTopModalDialog() {
    const dialogs = Array.from(document.querySelectorAll('dialog[open]')).filter(d => {
      try { return d.matches(':modal'); } catch (error) { return false; }
    });
    if (!dialogs.length) return null;
    let dialog = dialogs[dialogs.length - 1];
    // Верхний в top layer — тот, кто реально принимает указатель в своём центре.
    for (let i = dialogs.length - 1; i >= 0; i--) {
      const candidate = dialogs[i];
      const rect = candidate.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (hit && (hit === candidate || candidate.contains(hit))) { dialog = candidate; break; }
    }
    if (dialog.classList.contains('paper-sheet-dialog')) {
      return closeDialogWith(dialog, bySelector('.sheet-tools [data-action="close"]', dialog));
    }
    if (dialog.classList.contains('tn')) {
      return closeDialogWith(dialog, bySelector('[data-action="close"]', dialog));
    }
    if (dialog.id === 'releaseHistoryDialog' || dialog.classList.contains('release-dialog')) {
      const headButton = bySelector('.release-heading button', dialog)
        || bySelector('button[aria-label*="Закрыть"]', dialog)
        || bySelector('button', dialog);
      return closeDialogWith(dialog, headButton);
    }
    if (dialog.classList.contains('arcade-dialog')) {
      return closeDialogWith(dialog, bySelector('.arcade-close', dialog));
    }
    if (dialog.classList.contains('bug-report-dialog')) {
      return closeDialogWith(dialog, bySelector('[data-bug-cancel]', dialog));
    }
    const closeButton = bySelector(
      '[data-action="close"], [data-close], .btn-del, button[aria-label*="Закрыть"], button[aria-label*="закрыть"]',
      dialog
    );
    if (closeDialogWith(dialog, closeButton)) return true;
    return false;
  }

  function layerEntries() {
    const entries = [];
    const add = (selector, active, close, closing) => {
      let nodes = [];
      try { nodes = Array.from(document.querySelectorAll(selector)); } catch (error) { nodes = []; }
      nodes.forEach(el => {
        if (!isShown(el)) return;
        if (active && !active(el)) return;
        entries.push({ el: el, close: () => close(el), closing: !!closing });
      });
    };
    const absorb = () => true;

    add('.pcm-overlay.pcm-open', null, el => {
      let done = false;
      if (typeof root.__closeActiveConfirmation === 'function') {
        root.__closeActiveConfirmation(false);
        done = true;
      } else {
        done = clickNode(bySelector('.pcm-btn-cancel', el));
      }
      return done && !hasClass(el, 'pcm-open');
    });
    // Закрывающийся хвост подтверждения (280 мс до удаления) поглощает повтор.
    add('.pcm-overlay:not(.pcm-open)', null, absorb, true);

    add('.bug-report-mark', null, el => {
      const cancel = bySelector('.bug-report-mark__bar .btn-secondary', el)
        || Array.from(el.querySelectorAll('button')).find(b => /Отмена/.test(b.textContent || ''));
      return clickNode(cancel) && !el.isConnected;
    });

    add('.bug-report-shot-view', null, el =>
      clickNode(bySelector('.bug-report-shot-view__close', el)) && !el.isConnected);

    // Окно причины массового отказа (bug-report-admin.js): только штатная
    // отмена «Назад», согласие «Отклонить и закрыть» не нажимается.
    add('.bug-bulk-modal', null, el =>
      clickNode(bySelector('[data-bug-bulk-reason-cancel]', el)) && !el.isConnected);

    // Панель ошибки (18-line-ui.js): штатная кнопка «Понятно», затем 250 мс
    // затухания поглощают повтор, пока панель ещё видна.
    add('.error-panel.open', null, el =>
      clickNode(bySelector('.error-panel-close', el)) && !hasClass(el, 'open'));
    add('.error-panel:not(.open)', null, absorb, true);

    add('#wtDiagOverlay.is-open', null, el =>
      clickNode(bySelector('[data-action="close"]', el)) && !hasClass(el, 'is-open'));
    add('#wtDiagOverlay:not(.is-open)', null, absorb, true);

    add('#wtAccountMenu', null, el =>
      clickNode(bySelector('.wt-acct-close', el)) && !el.isConnected);

    add('#chatWindow', el => !!(root.wtChatWindow && root.wtChatWindow.isOpen())
      && !hasClass(el, 'chat-window-out'), el => {
      if (!root.wtChatWindow || typeof root.wtChatWindow.close !== 'function') return false;
      root.wtChatWindow.close();
      return !root.wtChatWindow.isOpen() || hasClass(el, 'chat-window-out');
    });
    add('#chatWindow.chat-window-out', null, absorb, true);

    add('dialog.bug-report-dialog[open]', null, el =>
      closeDialogWith(el, bySelector('[data-bug-cancel]', el)));

    add('#settingsCategoryModal.modal.open', null, el => {
      const back = bySelector('[data-back]', el);
      return clickNode(back) && !hasClass(el, 'open');
    });

    add('#settingsModal.modal.open', null, el => {
      if (typeof root.closeSettingsModal === 'function') {
        root.closeSettingsModal();
        return !hasClass(el, 'open');
      }
      return clickNode(bySelector('.btn-del', el)) && !hasClass(el, 'open');
    });

    add('.tp-overlay.dir-overlay', null, el =>
      clickNode(bySelector('[data-dir="close"]', el)) && !el.isConnected);
    add('.tp-overlay:not(.dir-overlay)', null, el =>
      clickNode(bySelector('[data-tp="close"]', el)) && !el.isConnected);

    add('#onlineSheet', el => el.hidden !== true, el =>
      clickNode(bySelector('.online-close', el)) && el.hidden === true);

    add('.modal.open', el => el.id !== 'settingsCategoryModal' && el.id !== 'settingsModal', el => {
      const closeButton = bySelector('.btn-del', el);
      if (closeButton && clickNode(closeButton) && !hasClass(el, 'open')) return true;
      const cancel = Array.from(el.querySelectorAll('button')).find(b => /Отмена/.test(b.textContent || ''));
      return clickNode(cancel) && !hasClass(el, 'open');
    });
    add('.modal:not(.open)', null, absorb, true);

    // Закрывающийся хвост, который перекрыт уже открытым позже слоем, не
    // мешает закрыть новый верхний слой (например, подтверждение поверх
    // исчезающей диагностики). Без нового слоя хвост поглощает повтор.
    const hasNewerActive = entry => entries.some(other =>
      !other.closing && entry.el !== other.el
      && !!(entry.el.compareDocumentPosition(other.el) & Node.DOCUMENT_POSITION_FOLLOWING));
    return entries.filter(entry => !entry.closing || !hasNewerActive(entry));
  }

  window.__wtCloseTopLayer = function () {
    const dialogResult = closeTopModalDialog();
    if (dialogResult !== null) return dialogResult;
    const entries = layerEntries();
    if (!entries.length) return false;
    entries.sort((a, b) => {
      const za = zIndexOf(a.el);
      const zb = zIndexOf(b.el);
      if (za !== zb) return zb - za;
      const pos = a.el.compareDocumentPosition(b.el);
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return 1;
      if (pos & Node.DOCUMENT_POSITION_PRECEDING) return -1;
      return 0;
    });
    const top = entries[0];
    return top.close() ? true : false;
  };
})(window);
