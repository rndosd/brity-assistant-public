

(() => {
  let skin = 'minimal';
  try { const saved = localStorage.getItem('calendar-skin'); if (['diary', 'cute', 'evening', 'minimal'].includes(saved)) skin = saved; } catch {}
  document.documentElement.dataset.skin = skin;
})();
