// Vendor boot check.
// Tagged in public/index.html immediately after the last vendored library tag. It tests the exact
// constructor/function the app calls on each library global and, when any is missing, reports it once
// to ClientErrors ('vendor-asset-missing') and shows a fixed banner with a Reload button. It never stubs
// or polyfills a library: a missing library is a visible degraded state, not a hidden one.
//
// Each vendor <script> tag carries onerror pushing its name into window.__ctmVendorLoadErrors, so the
// banner can tell "failed to load" (network/404) from "loaded but did not define its global".
//
// ClientErrors load order: public/js/client-error-sink.js is tagged LATER than this file, so at the
// first check the sink is normally absent; the one report is then sent from a single DOMContentLoaded
// listener. The banner is shown immediately either way.
(function (root) {
  'use strict';

  var BANNER_ID = 'ctm-vendor-asset-banner';

  // name -> predicate on the exact constructor/function the app calls.
  var REQUIRED = [
    ['xterm',        function () { return typeof root.Terminal === 'function'; }],
    ['addon-fit',    function () { return !!root.FitAddon && typeof root.FitAddon.FitAddon === 'function'; }],
    ['addon-search', function () { return !!root.SearchAddon && typeof root.SearchAddon.SearchAddon === 'function'; }],
    ['marked',       function () { return !!root.marked && typeof root.marked.parse === 'function'; }],
    ['dompurify',    function () { return !!root.DOMPurify && typeof root.DOMPurify.sanitize === 'function'; }],
    ['highlight.js', function () { return !!root.hljs && typeof root.hljs.highlight === 'function'; }],
    ['html2canvas',  function () { return typeof root.html2canvas === 'function'; }],
  ];

  /** @returns {string[]} names of the required libraries whose predicate is false (or throws). */
  function missingVendorLibs() {
    return REQUIRED.filter(function (entry) {
      try { return !entry[1](); } catch (_) { return true; /* expected: a hostile/partial global counts as missing */ }
    }).map(function (entry) { return entry[0]; });
  }

  function reportMissing(missing, loadErrors) {
    var sink = root.ClientErrors;
    if (!sink || typeof sink.report !== 'function') return false;
    try {
      sink.report('vendor-asset-missing', new Error('missing vendor libs: ' + missing.join(',')),
        { missing: missing, loadErrors: loadErrors });
    } catch (_) { /* expected: a failing sink must not break boot; the banner still shows */ }
    return true;
  }

  function describeMissing(missing, loadErrors) {
    return missing.map(function (name) {
      return loadErrors.indexOf(name) >= 0 ? name : name + ': loaded without its global';
    }).join(', ');
  }

  function showVendorBanner(missing, loadErrors) {
    var doc = root.document;
    if (!doc || typeof doc.createElement !== 'function') return;
    function insert() {
      try {
        if (doc.getElementById(BANNER_ID)) return;
        var body = doc.body;
        if (!body) return;
        // The × routes through the
        // shared CtmNoticeDismiss store, keyed on the missing-lib list; a different missing set
        // is new content and re-shows the banner.
        var store = root.CtmNoticeDismiss;
        var key = missing.join(',');
        if (store && typeof store.isDismissed === 'function' && store.isDismissed(BANNER_ID, key)) return;
        var banner = doc.createElement('div');
        banner.id = BANNER_ID;
        banner.setAttribute('role', 'alert');
        banner.setAttribute('data-missing', missing.join(','));
        banner.setAttribute('data-load-errors', loadErrors.join(','));
        banner.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483000;display:flex;'
          + 'align-items:center;justify-content:center;gap:12px;padding:8px 16px;'
          + 'background:var(--bg-card,#24283b);color:var(--red,#f7768e);'
          + 'border-bottom:2px solid var(--red,#f7768e);font:13px/1.4 system-ui,sans-serif;';
        var text = doc.createElement('span');
        text.textContent = 'Part of CTM didn\'t load (' + describeMissing(missing, loadErrors)
          + '). Sessions, terminals or rendering may be incomplete.';
        var button = doc.createElement('button');
        button.type = 'button';
        button.textContent = 'Reload';
        button.addEventListener('click', function () { root.location.reload(); });
        banner.appendChild(text);
        banner.appendChild(button);
        if (store && typeof store.closeButton === 'function') {
          var close = store.closeButton({
            id: BANNER_ID, key: key, label: text.textContent,
            onDismiss: function () { banner.style.display = 'none'; },
          });
          if (close && close.style) close.style.marginLeft = 'auto';
          banner.appendChild(close);
        }
        body.insertBefore(banner, body.firstChild || null);
      } catch (_) { /* expected: the banner is best-effort; the ClientErrors report still carries the fact */ }
    }
    if (doc.body) insert();
    else if (typeof doc.addEventListener === 'function') doc.addEventListener('DOMContentLoaded', insert, { once: true });
  }

  /** @returns {{ missing: string[], loadErrors: string[] }} the first check's result; idempotent. */
  function checkVendorLibs() {
    if (root.__ctmVendorCheck) return root.__ctmVendorCheck;
    var missing = missingVendorLibs();
    var loadErrors = (root.__ctmVendorLoadErrors || []).slice();
    var result = root.__ctmVendorCheck = { missing: missing, loadErrors: loadErrors };
    if (!missing.length) return result;
    if (!reportMissing(missing, loadErrors)) {
      var doc = root.document;
      if (doc && typeof doc.addEventListener === 'function') {
        doc.addEventListener('DOMContentLoaded', function () { reportMissing(missing, loadErrors); }, { once: true });
      }
    }
    showVendorBanner(missing, loadErrors);
    return result;
  }

  root.CTMVendorBootCheck = { checkVendorLibs: checkVendorLibs, missingVendorLibs: missingVendorLibs };
  checkVendorLibs();
})(typeof window !== 'undefined' ? window : globalThis);
