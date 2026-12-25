(function () {
  const otaCss = localStorage.getItem('shard_ota_css');
  if (otaCss) {
    const st = document.createElement('style');
    st.id = 'shard-ota-style';
    st.textContent = otaCss;
    document.head.appendChild(st);
  }
  window.__SHARD_OTA_BOOT__ = function () {
    const otaJs = localStorage.getItem('shard_ota_js');
    if (!otaJs) return false;
    try {
      new Function(otaJs)();
      return true;
    } catch (e) {
      console.error('OTA rollback:', e);
      localStorage.removeItem('shard_ota_js');
      localStorage.removeItem('shard_ota_css');
      localStorage.removeItem('shard_web_ver');
      return false;
    }
  };
})();