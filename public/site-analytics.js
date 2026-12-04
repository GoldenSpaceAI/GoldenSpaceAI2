(() => {
  'use strict';

  const storageKey = 'goldenspaceai2_client_id';
  let visitorId = '';
  try {
    visitorId = localStorage.getItem(storageKey) || '';
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(visitorId)) {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      visitorId = 'c_' + Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(storageKey, visitorId);
    }
  } catch (_) {
    visitorId = 'c_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 12);
  }

  if (!visitorId || typeof fetch !== 'function') return;
  const payload = JSON.stringify({});
  try {
    fetch('/api/analytics/site-visit', {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'Content-Type': 'application/json', 'X-Client-Id': visitorId },
      body: payload
    }).catch(() => {});
  } catch (_) {}
})();
