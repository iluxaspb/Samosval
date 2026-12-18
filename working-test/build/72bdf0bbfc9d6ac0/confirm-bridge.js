window.appConfirm=function(message,opts){return window.showConfirmModal('Подтверждение',escapeHtml(String(message)).replace(/\n/g,'<br>'),Object.assign({confirmLabel:'Подтвердить',cancelLabel:'Назад'},opts||{}));};
window.appNotice=function(message){return window.showConfirmModal('Сообщение',escapeHtml(String(message)).replace(/\n/g,'<br>'),{confirmLabel:'Понятно',hideCancel:true});};
