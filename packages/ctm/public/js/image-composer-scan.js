(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) module.exports = factory();
  else root.ImageComposerScan = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // The provider renderer word-wraps a long prompt at the space INSIDE an
  // [Image #N] token, so an explicit row break can split the token and show up
  // as padding spaces or a newline between "Image" and "#" once rows are
  // flattened. Accept any whitespace run there; the label built below from the
  // ordinal stays normalized to '[Image #N]'.
  var TOKEN_RE = /\[Image\s+#(\d+)\]/gi;

  function extractImageTokens(content) {
    var tokens = [];
    var match;
    TOKEN_RE.lastIndex = 0;
    while ((match = TOKEN_RE.exec(String(content || '')))) {
      tokens.push({ label: '[Image #' + Number(match[1]) + ']', start: match.index, end: match.index + match[0].length });
    }
    return tokens;
  }

  // Composer-marker scan, shared by the client (live xterm.js Terminal) and the server
  // (headless @xterm/headless mirror) — both expose the same
  // { buffer: { active: { getLine, baseY, cursorY, cursorX, viewportY } } } shape, so this
  // ONE function is the composer-readiness authority for both planes. Kills the
  // render-parity dependency of evaluating the marker regex separately per client: the
  // server's evaluation, against its own authoritative mirror, is what the reconciler acts
  // on; a client's evaluation of the SAME function against its own (possibly stale) mirror
  // is demoted to a UI hint only.
  //
  // Walks backward from the cursor row looking for a provider prompt marker line (via
  // markerFn, e.g. TerminalImageTransport.providerPromptMarker), then flattens
  // marker-row..cursor-row into one string and extracts [Image #N] tokens from it.
  function composerSnapshotFromTerm(term, agentType, markerFn) {
    if (!term || !term.buffer || !term.buffer.active) return { known: false };
    if (typeof markerFn !== 'function') return { known: false };
    if (agentType !== 'codex' && agentType !== 'claude') return { known: false };
    var buffer = term.buffer.active;
    var cols = Math.max(1, Number(term.cols || 0));
    var rows = Math.max(1, Number(term.rows || 0));
    var cursorAbs = Math.max(0, Number(buffer.baseY || 0) + Number(buffer.cursorY || 0));
    var cursorX = Math.max(0, Number(buffer.cursorX || 0));
    var viewportStart = Math.max(0, Number(buffer.viewportY || buffer.baseY || 0));
    var first = Math.max(viewportStart, cursorAbs - rows + 1);
    var startRow = -1;
    var marker = null;
    for (var row = cursorAbs; row >= first; row -= 1) {
      var line = buffer.getLine(row);
      var value = line ? line.translateToString(false) : '';
      var candidate = markerFn(agentType, value);
      if (!candidate) continue;
      startRow = row;
      marker = candidate;
      break;
    }
    if (startRow < 0 || !marker) return { known: false };
    var flattened = '';
    for (var r = startRow; r <= cursorAbs; r += 1) {
      var l = buffer.getLine(r);
      flattened += l ? l.translateToString(false) : ' '.repeat(cols);
    }
    var contentStart = marker.contentStart;
    var cursorOffset = Math.max(0, (cursorAbs - startRow) * cols + cursorX - contentStart);
    var content = flattened.slice(contentStart);
    // `active`: true when the cursor sits inside the composer's logical block. A row
    // after the marker, up to the cursor, is a continuation of the composer when it is a
    // terminal soft-wrap (`isWrapped`) OR a non-blank row that does not itself parse as a
    // marker (an explicit renderer row, e.g. an Ink/ratatui frame writes every row of a long
    // prompt explicitly, so none of them is isWrapped). The block ends at the first blank row
    // or a second marker row; a cursor past that end means the marker is stale --
    // independent output landed below it, the marker line is no longer the live edge of the
    // screen -- so `active` is false even though the marker still parses. A single-line
    // composer (cursor on the marker row, no rows after it) is trivially active. Rows below
    // the cursor are never inspected. Used as the mid-turn escape in
    // composerReadyForImage: a provider that reports "still working" but whose composer is
    // still the active (type-ahead-able) line at the cursor should not block delivery.
    var active = true;
    for (var ar = startRow + 1; ar <= cursorAbs; ar += 1) {
      var aline = buffer.getLine(ar);
      if (!aline) { active = false; break; }
      if (aline.isWrapped) continue;                                   // terminal soft-wrap continuation
      var atext = aline.translateToString(false);
      if (!atext.trim()) { active = false; break; }                    // blank row: the block ended above the cursor (stale marker)
      if (markerFn(agentType, atext)) { active = false; break; }       // a newer marker row between: defensive, the upward scan already picks the nearest
      // non-blank explicit row (Ink / ratatui frame): continuation
    }
    return {
      known: true, content: content, cursorOffset: cursorOffset, tokens: extractImageTokens(content),
      active: active,
    };
  }

  // Bounded buffer-wide token scan (viewport + a fixed scrollback margin) — NOT
  // composer-scoped. Used as the ack fallback signal (mirrors the client's rapid-paste
  // buffer scan) when the composer marker itself isn't resolvable this tick, e.g. mid-turn
  // output that has scrolled the marker line off.
  function boundedBufferTokens(term, opts) {
    if (!term || !term.buffer || !term.buffer.active) return [];
    var buffer = term.buffer.active;
    var rows = Math.max(1, Number(term.rows || 0));
    var marginRows = Math.max(0, Number(opts && opts.marginRows) || rows * 2);
    var end = Number(buffer.length || 0);
    var start = Math.max(0, end - Math.max(rows + marginRows, 80));
    var text = '';
    for (var row = start; row < end; row += 1) {
      var line = buffer.getLine(row);
      if (!line) continue;
      if (text && !line.isWrapped) text += '\n';
      text += line.translateToString(false);
    }
    return extractImageTokens(text).map(function (t) { return t.label; });
  }

  return {
    extractImageTokens: extractImageTokens,
    composerSnapshotFromTerm: composerSnapshotFromTerm,
    boundedBufferTokens: boundedBufferTokens,
  };
});
