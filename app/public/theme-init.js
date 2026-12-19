(function () {
  try {
    var m = localStorage.getItem('gleam-theme');
    if (m === 'dark' || (m !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches)) {
      document.documentElement.setAttribute('data-theme', 'dark');
    }
  } catch (_e) {
    /* 隐私模式等读取失败时保持浅色 */
  }
})();
