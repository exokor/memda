
(function redirectMobileHomeScreenRoot() {
  try {
    var path = location.pathname || '/';
    if (path !== '/' && path !== '/index.html') return;
    var params = new URLSearchParams(location.search || '');
    if (params.get('desktop') === '1') return;
    var standalone = navigator.standalone === true
      || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
    var mobileDevice = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent || '');
    var narrow = window.matchMedia && window.matchMedia('(max-width: 760px)').matches;
    if (!mobileDevice && !(standalone && narrow)) return;
    var hash = location.hash || '';
    var nextHash = '#status';
    var sessionMatch = hash.match(/^#session=([^&]+)/);
    if (sessionMatch) nextHash = '#agent/' + encodeURIComponent(decodeURIComponent(sessionMatch[1]));
    else if (/^#(?:status|agents|memda|search|more|review)(?:$|[&/])/.test(hash)) nextHash = hash;
    location.replace('/m/' + nextHash);
  } catch (_) { /* expected: mobile bootstrap must fail open on unavailable browser navigation APIs */ }
})();
