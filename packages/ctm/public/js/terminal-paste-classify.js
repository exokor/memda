(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) module.exports = factory();
  else root.TerminalPasteClassify = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const BRACKETED_PASTE_RE = /\x1b\[200~[\s\S]*?(?:\x1b\[201~|$)/g;

  function stripBracketedPaste(data) {
    return String(data || '').replace(BRACKETED_PASTE_RE, '');
  }

  function containsSubmitNewline(data) {
    const bare = stripBracketedPaste(data);
    return bare.includes('\r') || bare.includes('\n');
  }

  function containsNonPasteEditing(data) {
    const bare = stripBracketedPaste(data).replace(/[\r\n]/g, '');
    return bare.length > 0;
  }

  var PASTE_OPEN = '\x1b[200~', PASTE_CLOSE = '\x1b[201~';
  var PASTE_OPEN_MAX_MS = 2000;
  function createPasteBoundaryTracker(opts) {
    var now = (opts && opts.now) || function () { return Date.now(); };
    var openedAt = 0;                       // 0 = not inside a paste
    return {
      // Feed one onData chunk. Returns { insidePaste, submitNewline }.
      observe: function (data) {
        var s = String(data || '');
        if (openedAt && now() - openedAt > PASTE_OPEN_MAX_MS) openedAt = 0;   // stale open
        var inside = !!openedAt, submit = false, i = 0;
        while (i < s.length) {
          if (inside) {
            var close = s.indexOf(PASTE_CLOSE, i);
            if (close === -1) { i = s.length; break; }
            i = close + PASTE_CLOSE.length; inside = false; openedAt = 0; continue;
          }
          var open = s.indexOf(PASTE_OPEN, i);
          var segment = open === -1 ? s.slice(i) : s.slice(i, open);
          if (segment.indexOf('\r') !== -1 || segment.indexOf('\n') !== -1) submit = true;
          if (open === -1) { i = s.length; break; }
          i = open + PASTE_OPEN.length; inside = true; openedAt = now();
        }
        return { insidePaste: !!openedAt || inside, submitNewline: submit };
      },
      reset: function () { openedAt = 0; },
      isOpen: function () { return !!openedAt; },
    };
  }

  return {
    stripBracketedPaste,
    containsSubmitNewline,
    containsNonPasteEditing,
    createPasteBoundaryTracker,
    PASTE_OPEN_MAX_MS,
  };
});
