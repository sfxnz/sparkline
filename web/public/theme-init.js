// Apply the saved theme before first paint (no flash). Mirrors src/lib/prefs.ts. A file rather than an inline
// script, so the console's Content-Security-Policy can allow scripts from 'self' only.
(function () {
  var p = {};
  try { p = JSON.parse(localStorage.getItem('sparkline.prefs') || '{}') || {}; } catch (e) {}
  var qTheme = null;
  try { qTheme = new URLSearchParams(window.location.search).get('theme'); } catch (e) {}
  var t = qTheme === 'light' || qTheme === 'dark' ? qTheme
    : (p.theme === 'light' || p.theme === 'dark' ? p.theme
      : (window.matchMedia && matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'));
  var root = document.documentElement;
  root.setAttribute('data-theme', t);
  if (p.reduceTransparency) root.setAttribute('data-reduce-transparency', '');
  if (typeof p.density === 'string' && p.density) root.setAttribute('data-density', p.density);
  if (p.dir === 'rtl' || p.dir === 'ltr') root.setAttribute('dir', p.dir);
})();
