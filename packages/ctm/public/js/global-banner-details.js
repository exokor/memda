// public/js/global-banner-details.js
//
// The click-through for the
// services-health banner (#global-incident-banner). The old banner's only button jumped to the
// Memda page, which shows nothing about a watchdog/WAL/event-loop/backup alarm; this module renders
// the server's structured `global_banner.items` into an inline panel under the banner, so every
// alarm says what happened, when, where, what to do (or "Nothing to do."), and when it clears.
//
// It is a classic <script> (like js/landing-chip-text.js): `window` in the browser and the context
// global under a bare vm context (node tests); `module.exports` is the same object, so the pure PT
// formatter is unit-tested directly. index.html calls exactly ONE entry point — `render(items)` —
// from renderGlobalIncidentBanner(); the "Details" button is wired here, not in the HTML.
//
// All user-visible text is written with textContent (never innerHTML), so a banner `what`/`clears`
// that somehow carried markup can never inject it.
'use strict';

(function () {
  var PT_ZONE = 'America/Los_Angeles';
  var PANEL_ID = 'global-incident-banner-details';
  var BUTTON_ID = 'global-incident-banner-details-btn';
  // The title the server stamps on an interrupted session that no longer exists. Such an entry
  // is drawn as plain text (no link) — there is no tab to open.
  var MISSING_SESSION_TITLE = 'Session no longer open';

  // "Dec 2, 4:54 PM PT" — pinned to Pacific, never the
  // browser's zone and never UTC. Pure: a finite epoch-ms in, a fixed string out ('' when the input
  // is not a finite number). e.g. 1796259253812 -> "Dec 2, 4:54 PM PT".
  function formatPacificTime(epochMs) {
    if (typeof epochMs !== 'number' || !Number.isFinite(epochMs)) return '';
    var ms = epochMs;
    var parts;
    try {
      parts = new Intl.DateTimeFormat('en-US', {
        timeZone: PT_ZONE, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
      }).formatToParts(new Date(ms));
    } catch (error) {
      // HANDLE: an engine without Intl/formatToParts still renders an empty time rather than throwing.
      return '';
    }
    var pick = function (type) {
      for (var i = 0; i < parts.length; i += 1) if (parts[i].type === type) return parts[i].value;
      return '';
    };
    var month = pick('month');
    var day = pick('day');
    var hour = pick('hour');
    var minute = pick('minute');
    var dayPeriod = pick('dayPeriod');
    if (!month || !day || !hour || !minute) return '';
    return month + ' ' + day + ', ' + hour + ':' + minute + ' ' + dayPeriod + ' PT';
  }

  // `clears` is plain words; where it names an exact instant (self_restart_false) the server embeds
  // the epoch-ms, which is rendered here in Pacific time instead of as a raw number.
  function formatClears(clears) {
    var text = typeof clears === 'string' ? clears : '';
    return text.replace(/\b\d{13}\b/g, function (match) {
      var formatted = formatPacificTime(Number(match));
      return formatted || match;
    });
  }

  function _el(doc, tag, className, css, text) {
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (css) node.style.cssText = css;
    if (text != null) node.textContent = text;
    return node;
  }

  // The self_restart_false item's
  // `sessions` list — one entry per session the needless restart interrupted, each `<title> · <machine>`.
  // A link opens the session the way the app's session list does (window.activateTab); an entry the
  // server marked MISSING_SESSION_TITLE is plain text, and `more` (the count beyond the first five) is
  // rendered as "and N more". Built with createElement/textContent only — never innerHTML. Returns null
  // when the item carries no sessions, so an ordinary item gains no empty block.
  function _sessionLinks(doc, item) {
    var sessions = item && Array.isArray(item.sessions) ? item.sessions.filter(Boolean) : [];
    if (!sessions.length) return null;
    var wrap = _el(doc, 'div', 'gib-sessions', 'margin-top:2px;display:flex;flex-direction:column;gap:1px;');
    for (var i = 0; i < sessions.length; i += 1) {
      var entry = sessions[i] || {};
      var id = entry.id != null ? String(entry.id) : '';
      var title = typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim() : MISSING_SESSION_TITLE;
      var machine = typeof entry.machine === 'string' && entry.machine.trim() ? entry.machine.trim() : '';
      var label = machine ? title + ' · ' + machine : title;
      if (id && title !== MISSING_SESSION_TITLE) {
        var link = _el(doc, 'a', 'gib-session-link', 'text-decoration:underline;color:inherit;cursor:pointer;', label);
        link.href = '#';
        // Calls the app's own open-a-session-by-id entry point (public/index.html's activateTab, the
        // same one the session list rows and notification toasts use) — via window, never a second
        // implementation. Bind the id in a closure so each link opens its own session.
        link.addEventListener('click', (function (sid) {
          return function (event) {
            if (event && typeof event.preventDefault === 'function') event.preventDefault();
            if (typeof window !== 'undefined' && typeof window.activateTab === 'function') window.activateTab(sid);
          };
        })(id));
        wrap.appendChild(link);
      } else {
        wrap.appendChild(_el(doc, 'span', 'gib-session-link gib-session-missing', 'opacity:0.8;', label));
      }
    }
    var more = item && Number(item.more);
    if (Number.isFinite(more) && more > 0) {
      wrap.appendChild(_el(doc, 'span', 'gib-session-more', 'opacity:0.85;', 'and ' + more + ' more'));
    }
    return wrap;
  }

  function _itemNode(doc, item, nowMs) {
    var what = item && typeof item.what === 'string' && item.what.trim() ? item.what : 'Something needs attention.';
    var at = item && item.at != null && Number.isFinite(Number(item.at)) ? Number(item.at) : null;
    var machine = item && typeof item.machine === 'string' && item.machine.trim() ? item.machine.trim() : null;
    var action = item && item.action && typeof item.action === 'object' ? item.action : null;

    var wrap = _el(doc, 'div', 'gib-item', 'padding:6px 0;border-top:1px solid rgba(255,255,255,0.14);min-width:0;word-break:break-word;');
    wrap.appendChild(_el(doc, 'div', 'gib-what', 'font-weight:600;', what));

    var whenText = at != null ? formatPacificTime(at) : 'as of ' + formatPacificTime(nowMs);
    var meta = machine ? 'When: ' + whenText + ' · Machine: ' + machine : 'When: ' + whenText;
    wrap.appendChild(_el(doc, 'div', 'gib-meta', 'opacity:0.85;margin-top:1px;', meta));

    var actionEl = _el(doc, 'div', 'gib-action', 'margin-top:1px;');
    if (action && typeof action.step === 'string' && action.step.trim()) {
      actionEl.appendChild(_el(doc, 'span', null, null, 'What to do: ' + action.step));
      if (action.nav === 'memda') {
        var link = _el(doc, 'a', 'gib-open-memda', 'margin-left:8px;text-decoration:underline;color:inherit;cursor:pointer;', 'Open Memda');
        link.href = '#';
        link.addEventListener('click', function (event) {
          event.preventDefault();
          if (typeof window !== 'undefined' && typeof window.navTo === 'function') window.navTo('memda');
        });
        actionEl.appendChild(link);
      }
      // The interrupted sessions this restart cut short, each a link that opens it.
      var sessionLinks = _sessionLinks(doc, item);
      if (sessionLinks) actionEl.appendChild(sessionLinks);
    } else {
      actionEl.textContent = 'Nothing to do.';
    }
    wrap.appendChild(actionEl);

    var clearsText = formatClears(item && item.clears);
    if (clearsText) wrap.appendChild(_el(doc, 'div', 'gib-clears', 'opacity:0.75;margin-top:1px;', 'Clears ' + clearsText));
    return wrap;
  }

  function _toggle() {
    if (typeof document === 'undefined') return;
    var panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    panel.style.display = panel.style.display === 'block' ? 'none' : 'block';
  }

  // The one entry point index.html calls, from renderGlobalIncidentBanner(). `items` is
  // `global_banner.items` (or null/[]). It fills the panel and wires the "Details" button; the
  // user's open/closed choice is preserved across polls because only the panel's CONTENTS are
  // rebuilt, never its display flag.
  function render(items) {
    if (typeof document === 'undefined') return;
    var list = Array.isArray(items) ? items.filter(Boolean) : [];
    var panel = document.getElementById(PANEL_ID);
    var button = document.getElementById(BUTTON_ID);
    if (button) {
      button.style.display = list.length ? '' : 'none';
      if (button.dataset.gibWired !== '1') {
        button.dataset.gibWired = '1';
        button.addEventListener('click', _toggle);
      }
    }
    if (!panel) return;
    if (!list.length) {
      panel.textContent = '';
      panel.style.display = 'none';
      return;
    }
    panel.textContent = '';
    var nowMs = Date.now();
    for (var i = 0; i < list.length; i += 1) panel.appendChild(_itemNode(document, list[i], nowMs));
    if (panel.style.display !== 'block') panel.style.display = 'none';
  }

  // The "Recent health notes" list
  // for this machine's own card on #machines. The page assembles HTML strings, so unlike render()
  // above this returns a STRING — and therefore escapes every interpolated value here; a quiet item's
  // what/clears is server text and is never treated as markup. Pure: (items, nowMs) in, HTML out —
  // '' when there is nothing quiet, so the card gains no empty section.
  function quietNotesHtml(items, nowMs) {
    var list = Array.isArray(items) ? items.filter(Boolean) : [];
    if (!list.length) return '';
    var now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    var rows = '';
    for (var i = 0; i < list.length; i += 1) {
      var item = list[i] || {};
      var what = typeof item.what === 'string' && item.what.trim() ? item.what : 'Something needs attention.';
      var at = item.at != null && Number.isFinite(Number(item.at)) ? Number(item.at) : null;
      var whenText = at != null ? formatPacificTime(at) : 'as of ' + formatPacificTime(now);
      var clearsText = formatClears(item.clears);
      rows += '<li class="mpc-quiet-note"><div class="mpc-quiet-what">' + _esc(what) + '</div>'
        + '<div class="mpc-quiet-meta">When: ' + _esc(whenText) + '</div>'
        + (clearsText ? '<div class="mpc-quiet-clears">Clears ' + _esc(clearsText) + '</div>' : '')
        + '</li>';
    }
    return '<div class="mpc-quiet-notes" role="status">'
      + '<div class="mpc-quiet-title">Recent health notes</div><ul class="mpc-quiet-list">' + rows + '</ul></div>';
  }

  // Minimal HTML-escape for the string builder above (the DOM path uses textContent instead). Kept
  // local so the module has no dependency and every entity is covered.
  function _esc(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  var api = Object.freeze({ render: render, formatPacificTime: formatPacificTime, formatClears: formatClears, quietNotesHtml: quietNotesHtml });
  var root = typeof window !== 'undefined' ? window : globalThis;
  root.CTMGlobalBannerDetails = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})();
