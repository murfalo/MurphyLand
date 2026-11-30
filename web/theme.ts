try {
  document.documentElement.classList.add('is-booting');
  setTimeout(() => document.documentElement.classList.remove('is-booting'), 6000);
  const s = JSON.parse(localStorage.getItem('ourspace.local.v2') || 'null');
  if (s?.prefs?.theme === 'dark' || s?.prefs?.theme === 'light') {
    document.documentElement.dataset.theme = s.prefs.theme;
  }
} catch {}
