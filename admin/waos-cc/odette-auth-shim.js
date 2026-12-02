// Injects draodettenoyola.com/admin JWT token into every /api/* fetch inside WAOS v2 Control Center
(function () {
  const origFetch = window.fetch.bind(window);
  function getAdminToken() {
    try {
      return sessionStorage.getItem('admin_token') || (window.parent && window.parent.sessionStorage.getItem('admin_token')) || '';
    } catch (_) {
      return '';
    }
  }
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (url.startsWith('/api/')) {
      const token = getAdminToken();
      if (token) {
        const nextInit = Object.assign({}, init);
        const hdrs = new Headers(nextInit.headers || (typeof input !== 'string' && input.headers) || {});
        if (!hdrs.has('Authorization')) hdrs.set('Authorization', 'Bearer ' + token);
        nextInit.headers = hdrs;
        return origFetch(input, nextInit);
      }
    }
    return origFetch(input, init);
  };
})();
