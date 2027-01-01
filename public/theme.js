/* Persist theme with the chat app: localStorage goldenspaceai2_theme + html.light */
(function () {
  var KEY = 'goldenspaceai2_theme';

  function readStored() {
    try { return localStorage.getItem(KEY); } catch (e) { return null; }
  }

  function preferred() {
    var stored = readStored();
    if (stored === 'light' || stored === 'dark') return stored;

    return 'dark';
  }

  function apply(theme) {
    var light = theme === 'light';
    document.documentElement.classList.toggle('light', light);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', light ? '#f5f3eb' : '#0a0a0a');
    try { localStorage.setItem(KEY, light ? 'light' : 'dark'); } catch (e) {}
    var label = light ? 'Dark' : 'Light';
    document.querySelectorAll('[data-theme-toggle]').forEach(function (btn) {
      btn.textContent = label;
      btn.setAttribute('aria-pressed', light ? 'true' : 'false');
      btn.setAttribute('aria-label', light ? 'Switch to dark theme' : 'Switch to light theme');
    });
  }

  function toggle() {
    apply(document.documentElement.classList.contains('light') ? 'dark' : 'light');
  }

  document.addEventListener('DOMContentLoaded', function () {
    apply(document.documentElement.classList.contains('light') ? 'light' : preferred());
    document.querySelectorAll('[data-theme-toggle]').forEach(function (btn) {
      btn.addEventListener('click', toggle);
    });
  });

  window.addEventListener('storage', function (e) {
    if (e.key === KEY && (e.newValue === 'light' || e.newValue === 'dark')) apply(e.newValue);
  });
})();

(function(){var s=document.createElement('script');s.src='/language.js?v=20270101-2';document.head.appendChild(s);})();

/* Compact navigation for public pages on phones. */
document.addEventListener('DOMContentLoaded', function () {
  if (document.body.classList.contains('gsa-admin') || /^\/admin(?:[-/]|$)/.test(location.pathname)) return;
  var headers = Array.from(document.querySelectorAll('header.topnav')).filter(function (header) {
    return header.querySelector(':scope > nav, :scope > .topnav-actions');
  });
  if (!headers.length) return;
  var style = document.createElement('style');
  style.textContent = `
    .compact-site-menu { display:none; }
    @media (max-width:600px) and (pointer:coarse) {
      header.phone-site-header { position:relative!important; inset:auto!important; padding:8px 12px!important; min-height:0!important; gap:8px!important; justify-content:space-between!important; flex-wrap:nowrap!important; }
      header.phone-site-header > .brand { min-width:0; }
      header.phone-site-header > .brand img { width:34px!important; height:34px!important; }
      header.phone-site-header > .compact-site-menu { display:inline-flex; align-items:center; min-height:42px; padding:0 12px; background:var(--panel,var(--bg)); color:var(--text); border:1px solid var(--border); border-radius:10px; font:inherit; cursor:pointer; }
      header.phone-site-header > .compact-site-links { display:none!important; }
      header.phone-site-header.phone-menu-open > .compact-site-links { display:flex!important; position:absolute; inset-inline:12px; top:calc(100% + 5px); z-index:60; flex-direction:column; align-items:stretch; gap:3px!important; max-height:min(65dvh,360px); overflow:auto; padding:8px; border:1px solid var(--border); border-radius:12px; background:var(--panel,var(--bg,#151515)); box-shadow:0 10px 24px #0004; }
      .phone-site-header .compact-site-links > a { padding:9px 10px; }
      .phone-site-header .compact-site-links > .theme-toggle { align-self:flex-start; }
    }`;
  document.head.appendChild(style);
  headers.forEach(function (header, index) {
    var nav = header.querySelector(':scope > nav, :scope > .topnav-actions');
    header.classList.add('phone-site-header');
    if (header.querySelector('.mobile-nav-toggle')) return;
    nav.classList.add('compact-site-links');
    if (!nav.id) nav.id = 'compact-site-links-' + index;
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'compact-site-menu';
    button.textContent = 'Menu';
    button.setAttribute('aria-controls', nav.id);
    function setOpen(open) {
      button.setAttribute('aria-expanded', String(open));
      header.classList.toggle('phone-menu-open', open);
    }
    setOpen(false);
    header.insertBefore(button, nav);
    button.addEventListener('click', function () { setOpen(button.getAttribute('aria-expanded') !== 'true'); });
    document.addEventListener('click', function (event) { if (!header.contains(event.target)) setOpen(false); });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && button.getAttribute('aria-expanded') === 'true') {
        setOpen(false);
        button.focus();
      }
    });
  });
});

document.addEventListener('DOMContentLoaded', async function(){
  const header=document.querySelector('header.topnav');
  if(!header || header.querySelector('[data-site-credits]'))return;
  const badge=document.createElement('a');
  badge.dataset.siteCredits='';badge.href='/my-plan';badge.textContent='Credits · —';
  header.insertBefore(badge,header.querySelector(':scope > nav, :scope > .compact-site-menu'));
  try{
    const auth=await fetch('/api/auth/status',{cache:'no-store'});
    if(!auth.ok)return;
    if(!(await auth.json()).user){badge.textContent='Log in';badge.href='/login';return;}
    const res=await fetch('/api/credits',{cache:'no-store'});
    if(!res.ok)return;
    const value=(await res.json()).credits?.available?.studioAi;
    if(Number.isFinite(value))badge.textContent='Credits · '+value.toLocaleString();
  }catch(_){}
});
