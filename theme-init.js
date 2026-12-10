// theme-init.js — İlk boyamadan önce senkron çalışarak Karanlık Mod beyaz flaşını önler.
(function () {
  try {
    var saved = localStorage.getItem('ig_dl_theme') || 'system';
    var isDark = saved === 'dark' || (
      saved !== 'light' &&
      window.matchMedia &&
      window.matchMedia('(prefers-color-scheme: dark)').matches
    );
    if (isDark) {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.add('light');
    }
  } catch (_) {}
})();
