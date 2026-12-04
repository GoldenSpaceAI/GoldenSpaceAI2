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

(() => {
  'use strict';
  if (!document.cookie.split('; ').includes('gsa_new_registration=1')) return;
  let allowed = false;
  try {
    allowed = sessionStorage.getItem('gsa_registration_measurement') === 'yes';
    sessionStorage.removeItem('gsa_registration_measurement');
  } catch (_) {}
  document.cookie = 'gsa_new_registration=; Max-Age=0; Path=/; Secure; SameSite=Lax';
  if (!allowed) return;

  if (!window.fbq) {
    const pixel = function () {
      if (pixel.callMethod) pixel.callMethod.apply(pixel, arguments);
      else pixel.queue.push(arguments);
    };
    pixel.push = pixel;
    pixel.loaded = true;
    pixel.version = '2.0';
    pixel.queue = [];
    window.fbq = window._fbq = pixel;
    const script = document.createElement('script');
    script.async = true;
    script.src = 'https://connect.facebook.net/en_US/fbevents.js';
    document.head.appendChild(script);
  }
  window.fbq('init', '994134160020420');
  window.fbq('trackSingle', '994134160020420', 'CompleteRegistration');
})();
