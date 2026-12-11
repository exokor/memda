(function initTerminalUrlLinks(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CTMTerminalUrlLinks = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildTerminalUrlLinks() {
  'use strict';

  // URLs are matched on the *logical* line: the soft-wrap-joining adapter stitches the visual rows
  // xterm wrapped back into one string, so a long OAuth URL that spans two or three rows is read
  // whole. The stock @xterm/addon-web-links stops joining at the first joined row containing a
  // space, which truncated any URL printed after prose (the bug this provider replaces).
  const URL_PATTERN = /https?:\/\/[^\s"'<>`]+/g;
  const TRAILING_PUNCTUATION = /[.,;:!?]/;
  // A closing bracket that outnumbers its opener in the match is prose punctuation, not URL
  // syntax: "see https://en.wikipedia.org/wiki/Foo_(bar)" keeps its balanced pair, while
  // "(https://example.test/x)" loses the trailing ")".
  const BRACKET_PAIRS = { ')': '(', ']': '[', '}': '{' };

  const ADAPTER = (typeof module === 'object' && module.exports)
    ? require('./terminal-reference-adapter')
    : ((typeof window !== 'undefined' && window.CTMTerminalReferenceAdapter) || null);

  function _count(text, char) {
    let total = 0;
    for (let i = 0; i < text.length; i++) if (text[i] === char) total++;
    return total;
  }

  // Strip sentence punctuation and unbalanced closing brackets from the right edge only; the
  // match itself is greedy so an interior ")" that closes an interior "(" is left alone.
  function trimUrl(raw) {
    let url = String(raw || '');
    while (url.length > 0) {
      const last = url[url.length - 1];
      if (TRAILING_PUNCTUATION.test(last)) { url = url.slice(0, -1); continue; }
      const opener = BRACKET_PAIRS[last];
      if (opener && _count(url, last) > _count(url, opener)) { url = url.slice(0, -1); continue; }
      break;
    }
    return url;
  }

  // Every match on `text`, with the trimmed URL and the offsets of the *trimmed* span.
  function findUrls(text) {
    const source = String(text || '');
    const found = [];
    URL_PATTERN.lastIndex = 0;
    let match = URL_PATTERN.exec(source);
    while (match) {
      const url = trimUrl(match[0]);
      // A match that trims down to a bare scheme ("https://") is not a destination.
      const schemeEnd = url.indexOf('://');
      if (schemeEnd >= 0 && url.length > schemeEnd + 3) {
        found.push({ start: match.index, end: match.index + url.length, text: url });
      }
      match = URL_PATTERN.exec(source);
    }
    return found;
  }

  // The default handler mirrors the pinned addon's: open a blank window, clear its opener (so the
  // destination cannot reach back through window.opener), then navigate it. Passing the URL to
  // window.open() directly would leak a referrer, so it is deliberately not used here.
  function defaultOpen(url) {
    const win = (typeof window !== 'undefined' && typeof window.open === 'function') ? window.open() : null;
    if (!win) {
      if (typeof console !== 'undefined' && typeof console.warn === 'function') {
        console.warn('Opening link blocked as opener could not be cleared');
      }
      return;
    }
    win.opener = null;
    win.location.href = url;
  }

  function registerUrlLinkProvider(term, options) {
    const opts = options || {};
    if (!term || typeof term.registerLinkProvider !== 'function') return null;
    const open = typeof opts.open === 'function' ? opts.open : defaultOpen;
    let adapter = opts.adapter || null;
    let createdAdapter = null;
    if (!adapter) {
      if (!ADAPTER || typeof ADAPTER.create !== 'function') return null;
      createdAdapter = ADAPTER.create(term);
      adapter = createdAdapter;
    }
    const linkDisposable = term.registerLinkProvider({
      provideLinks(y, callback) {
        const logical = adapter.logicalLine(y);
        if (!logical) { callback(undefined); return; }
        const links = [];
        for (const found of findUrls(logical.text)) {
          const range = adapter.rangeFor(logical, { start: found.start, end: found.end }, y);
          if (!range) continue;
          const url = found.text;
          links.push({
            range,
            text: url,
            activate: () => open(url),
            decorations: { pointerCursor: true, underline: true },
          });
        }
        callback(links.length ? links : undefined);
      },
    });
    return {
      dispose() {
        if (linkDisposable && typeof linkDisposable.dispose === 'function') linkDisposable.dispose();
        if (createdAdapter) createdAdapter.dispose();
      },
    };
  }

  return { registerUrlLinkProvider, findUrls, trimUrl, defaultOpen };
});
