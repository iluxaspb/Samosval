(function(){
  if (window.__adminCompactV2) return;
  window.__adminCompactV2=true;
  const css=document.createElement('style');css.id='admin-compact-css';
  // Жалоба №40 (04.12.2026): верх админки компактнее. Разделы идут одной
  // строкой и прокручиваются влево-вправо, а не занимают три ряда кнопок.
  // Кнопки не сжимаются: короткая подпись читается, длинная не рвётся.
  css.textContent=`body.admin-active-page #statusTicker,body.admin-active-page #headerExtraContent{display:none!important}.admin-tabs{display:flex!important;flex-wrap:nowrap!important;gap:4px!important;overflow-x:auto!important;overflow-y:hidden!important;padding:0 0 2px!important;margin-bottom:8px!important;-webkit-overflow-scrolling:touch;scrollbar-width:thin}.admin-tab-btn{flex:0 0 auto!important;padding:5px 10px!important;font-size:11px!important;min-height:32px!important;border-radius:6px!important;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}body.admin-active-page .container{padding-top:10px!important}`;
  document.head.append(css);
  function update(){const tab=document.getElementById('tab-admin');document.body.classList.toggle('admin-active-page',!!tab?.classList.contains('active'));}
  const tab=document.getElementById('tab-admin');if(tab)new MutationObserver(update).observe(tab,{attributes:true,attributeFilter:['class']});update();
})();