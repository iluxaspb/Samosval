// Аудит 106, п.33: кнопка Android «Назад» закрывает ровно верхний слой.
//
// Оболочка APK вызывает window.__wtCloseTopLayer(). Функция находит реально
// видимый верхний слой (нативный модальный dialog в top layer или обычное
// окно с наибольшим z-index и поздним положением в DOM) и закрывает его
// штатным путём: кнопкой «Отмена»/«Закрыть» или штатным API модуля.
// Прямое скрытие DOM запрещено: иначе остаются обработчики, фокус и состояние.
// Возвращает true, если слой был закрыт, и false, если закрывать нечего.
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

  // Нативный модальный dialog (showModal) всегда выше обычных слоёв.
  function closeTopModalDialog() {
    const dialogs = Array.from(document.querySelectorAll('dialog[open]')).filter(d => {
      try { return d.matches(':modal'); } catch (error) { return false; }
    });
    if (!dialogs.length) return false;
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
      return clickNode(bySelector('.sheet-tools [data-action="close"]', dialog));
    }
    if (dialog.classList.contains('tn')) {
      return clickNode(bySelector('[data-action="close"]', dialog));
    }
    if (dialog.id === 'releaseHistoryDialog' || dialog.classList.contains('release-dialog')) {
      const headButton = bySelector('.release-heading button', dialog)
        || bySelector('button[aria-label*="Закрыть"]', dialog)
        || bySelector('button', dialog);
      return clickNode(headButton);
    }
    if (dialog.classList.contains('arcade-dialog')) {
      return clickNode(bySelector('.arcade-close', dialog));
    }
    if (dialog.classList.contains('bug-report-dialog')) {
      return clickNode(bySelector('[data-bug-cancel]', dialog));
    }
    const closeButton = bySelector(
      '[data-action="close"], [data-close], .btn-del, button[aria-label*="Закрыть"], button[aria-label*="закрыть"]',
      dialog
    );
    if (closeButton && clickNode(closeButton)) return true;
    if (typeof dialog.close === 'function') { dialog.close(); return true; }
    return false;
  }

  function layerEntries() {
    const entries = [];
    const add = (selector, active, close) => {
      let nodes = [];
      try { nodes = Array.from(document.querySelectorAll(selector)); } catch (error) { nodes = []; }
      nodes.forEach(el => {
        if (!isShown(el)) return;
        if (active && !active(el)) return;
        entries.push({ el: el, close: () => close(el) });
      });
    };

    add('.pcm-overlay.pcm-open', null, el => {
      if (typeof root.__closeActiveConfirmation === 'function') {
        root.__closeActiveConfirmation(false);
        return true;
      }
      return clickNode(bySelector('.pcm-btn-cancel', el));
    });

    add('.bug-report-mark', null, el => {
      const cancel = bySelector('.bug-report-mark__bar .btn-secondary', el)
        || Array.from(el.querySelectorAll('button')).find(b => /Отмена/.test(b.textContent || ''));
      return clickNode(cancel);
    });

    add('.bug-report-shot-view', null, el => clickNode(bySelector('.bug-report-shot-view__close', el)));

    add('#wtDiagOverlay.is-open', null, el => clickNode(bySelector('[data-action="close"]', el)));

    add('#wtAccountMenu', null, el => clickNode(bySelector('.wt-acct-close', el)));

    add('#chatWindow', el => !!(root.wtChatWindow && root.wtChatWindow.isOpen())
      && !el.classList.contains('chat-window-out'), () => {
      root.wtChatWindow.close();
      return true;
    });

    add('dialog.bug-report-dialog[open]', null, el => clickNode(bySelector('[data-bug-cancel]', el)));

    add('#settingsCategoryModal.modal.open', null, el => {
      const back = bySelector('[data-back]', el);
      return clickNode(back);
    });

    add('#settingsModal.modal.open', null, el => {
      if (typeof root.closeSettingsModal === 'function') { root.closeSettingsModal(); return true; }
      return clickNode(bySelector('.btn-del', el));
    });

    add('.tp-overlay.dir-overlay', null, el => clickNode(bySelector('[data-dir="close"]', el)));
    add('.tp-overlay:not(.dir-overlay)', null, el => clickNode(bySelector('[data-tp="close"]', el)));

    add('#onlineSheet', el => el.hidden !== true, el => clickNode(bySelector('.online-close', el)));

    add('.modal.open', el => el.id !== 'settingsCategoryModal' && el.id !== 'settingsModal', el => {
      const closeButton = bySelector('.btn-del', el);
      if (closeButton && clickNode(closeButton)) return true;
      const cancel = Array.from(el.querySelectorAll('button')).find(b => /Отмена/.test(b.textContent || ''));
      return clickNode(cancel);
    });

    return entries;
  }

  window.__wtCloseTopLayer = function () {
    if (closeTopModalDialog()) return true;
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
