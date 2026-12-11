/**
 * PastedContent — the single recogniser of Claude Code's paste wrapper.
 *
 * Design rules: one strict producer rule (no other file contains the literal
 *   `<pasted_content` outside tests and docs), `toMarkdown` (user cards),
 *   `unwrap` (terminal renderer + usage preview).
 *
 * Rule provenance: Claude Code's own wrapper — every opener is a
 * line that is exactly `<pasted_content id="hhhh">` with `hhhh` 4 lowercase
 * hex, matched by a closer line with the same id. Non-matching
 * occurrences (lookalikes inside pasted code) stay typed text.
 *
 * Wrapper shape (all on line boundaries):
 *   [≤2 '\n'] <pasted_content id="hhhh"> '\n' <body> '\n' </pasted_content id="hhhh"> [≤2 '\n']
 * The opener's trailing '\n', the closer's leading '\n', and up to 2 further
 * '\n' on each side belong to the wrapper. The body is the text strictly
 * between the opener's trailing '\n' and the closer's leading '\n' — blank
 * lines and lookalike tags inside it are body text, verbatim.
 *
 * UMD: `module.exports = api` under Node, `window.PastedContent = api` in the
 * browser (same wrapper shape as public/js/memda-message-contract.js:1-5).
 */
(function(root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.PastedContent = api;
})(typeof window !== 'undefined' ? window : globalThis, function() {
  'use strict';

  // A line that is EXACTLY the opener/closer tag, bounded by start-of-text or '\n' on the left
  // and '\n' or end-of-text on the right. Not `/m` ^/$: JS multiline anchors also match next to
  // '\r' (and U+2028/2029), which would accept a CRLF lookalike and leak '\r' into the body.
  // Ids are exactly 4 lowercase hex chars.
  var OPEN_LINE_RE = /(?<![^\n])<pasted_content id="([0-9a-f]{4})">(?![^\n])/g;
  var CLOSE_LINE_RE = /(?<![^\n])<\/pasted_content id="([0-9a-f]{4})">(?![^\n])/g;

  /** Consecutive '\n' immediately before `pos`, capped at 2. */
  function newlinesBefore(s, pos) {
    var k = 0;
    while (k < 2 && pos - 1 - k >= 0 && s.charCodeAt(pos - 1 - k) === 10) k++;
    return k;
  }

  /** Consecutive '\n' immediately after `pos`, capped at 2. */
  function newlinesAfter(s, pos) {
    var k = 0;
    while (k < 2 && pos + k < s.length && s.charCodeAt(pos + k) === 10) k++;
    return k;
  }

  /** Longest run of consecutive backticks anywhere in `str`. */
  function longestBacktickRun(str) {
    var best = 0;
    var cur = 0;
    for (var i = 0; i < str.length; i++) {
      if (str.charCodeAt(i) === 96) {
        cur++;
        if (cur > best) best = cur;
      } else {
        cur = 0;
      }
    }
    return best;
  }

  /** A fence long enough to contain any backtick run in `body`. */
  function fenceFor(body) {
    return '`'.repeat(Math.max(3, longestBacktickRun(body) + 1));
  }

  /**
   * Split `text` into typed and paste segments.
   *
   * Linear: pass 1 collects closer line starts per id into ascending arrays;
   * pass 2 walks the openers in order, using a per-id cursor into its closer
   * array (advanced forward only, never rescanned) and skipping any opener
   * that starts before the current scan cursor (so an opener inside a body is
   * body text, not a new wrapper). No lazy `[\s\S]*?` body regex.
   *
   * @param {string} text raw user prompt text (null/undefined → '')
   * @returns {Array<{kind:'typed'|'paste', text:string, id?:string}>}
   *   Empty typed segments are omitted; no input → []. Concatenating the
   *   segment texts plus the removed wrapper characters reproduces the input.
   */
  function segments(text) {
    var s = text === null || text === undefined ? '' : String(text);
    if (s === '') return [];

    // Pass 1: closer line starts, per id, in ascending order.
    var closers = Object.create(null);
    var m;
    CLOSE_LINE_RE.lastIndex = 0;
    while ((m = CLOSE_LINE_RE.exec(s)) !== null) {
      var cid = m[1];
      if (!closers[cid]) closers[cid] = [];
      closers[cid].push({ start: m.index, end: m.index + m[0].length });
    }

    // Pass 2: openers left to right; pair with the first later same-id closer.
    var pairs = [];
    var ptr = Object.create(null);
    var cursor = 0; // scan resumes after each matched closer
    OPEN_LINE_RE.lastIndex = 0;
    while ((m = OPEN_LINE_RE.exec(s)) !== null) {
      var oStart = m.index;
      var oEnd = oStart + m[0].length;
      if (oStart < cursor) continue; // inside a body already claimed
      var id = m[1];
      var list = closers[id];
      if (!list) continue;
      var i = ptr[id] || 0;
      while (i < list.length && list[i].start <= oEnd) i++;
      ptr[id] = i;
      if (i >= list.length) continue;
      var closer = list[i];
      ptr[id] = i + 1;
      cursor = closer.end;
      pairs.push({
        id: id,
        openStart: oStart,
        openEnd: oEnd,
        closeStart: closer.start,
        closeEnd: closer.end,
      });
    }

    if (pairs.length === 0) return [{ kind: 'typed', text: s }];

    // Removed wrapper spans: the tags, their owning '\n', and ≤2 further '\n'
    // per side. Paste bodies are the text strictly between those.
    var events = [];
    for (var p = 0; p < pairs.length; p++) {
      var pair = pairs[p];
      var before = newlinesBefore(s, pair.openStart);
      var after = newlinesAfter(s, pair.closeEnd);
      events.push({ kind: 'removed', start: pair.openStart, end: pair.openEnd + 1 });
      events.push({ kind: 'removed', start: pair.closeStart - 1, end: pair.closeEnd });
      if (before > 0) events.push({ kind: 'removed', start: pair.openStart - before, end: pair.openStart });
      if (after > 0) events.push({ kind: 'removed', start: pair.closeEnd, end: pair.closeEnd + after });
      events.push({
        kind: 'paste',
        id: pair.id,
        start: pair.openEnd + 1,
        end: pair.closeStart - 1,
      });
    }
    events.sort(function(a, b) {
      if (a.start !== b.start) return a.start - b.start;
      return a.kind === b.kind ? a.end - b.end : (a.kind === 'removed' ? -1 : 1);
    });

    var out = [];
    var pos = 0;
    for (var e = 0; e < events.length; e++) {
      var ev = events[e];
      if (ev.start < pos) {
        // Overlap: two wrappers sharing owned newlines, or an empty body whose opener and closer
        // removals touch. A removal still extends the consumed range; an empty paste emits nothing.
        if (ev.kind === 'removed' && ev.end > pos) pos = ev.end;
        continue;
      }
      if (ev.start > pos) out.push({ kind: 'typed', text: s.slice(pos, ev.start) });
      if (ev.kind === 'paste') {
        out.push({ kind: 'paste', text: s.slice(ev.start, ev.end), id: ev.id });
      }
      pos = ev.end;
    }
    if (pos < s.length) out.push({ kind: 'typed', text: s.slice(pos) });

    var kept = [];
    for (var k = 0; k < out.length; k++) {
      if (out[k].kind === 'typed' && out[k].text === '') continue;
      kept.push(out[k]);
    }
    return kept;
  }

  /**
   * Body text only: the segments' texts joined with '\n\n' (terminal
   * renderer, usage preview). No wrapper → the input string unchanged.
   */
  function unwrap(text) {
    var s = text === null || text === undefined ? '' : String(text);
    var segs = segments(s);
    if (segs.length <= 1 && (segs.length === 0 || segs[0].kind === 'typed')) return s;
    return segs.map(function(seg) { return seg.text; }).join('\n\n');
  }

  /**
   * Markdown for a USER card. Each paste becomes
   *   fence + 'text\n' + body + '\n' + fence
   * with fence = '`'.repeat(max(3, longestBacktickRun(body) + 1)); typed
   * segments pass through unchanged; segments join with '\n\n'. No wrapper →
   * the input string unchanged.
   */
  function toMarkdown(text) {
    var s = text === null || text === undefined ? '' : String(text);
    var segs = segments(s);
    if (segs.length <= 1 && (segs.length === 0 || segs[0].kind === 'typed')) return s;
    return segs.map(function(seg) {
      if (seg.kind === 'typed') return seg.text;
      var fence = fenceFor(seg.text);
      return fence + 'text\n' + seg.text + '\n' + fence;
    }).join('\n\n');
  }

  /**
   * The body of a prompt that IS exactly one paste block and nothing else.
   *
   * Claude Code delivers a multi-line PTY write (a CTM program/ask batch, or any paste) as one
   * wrapper: `\n\n<pasted_content id="hhhh">\n<body>\n</pasted_content id="hhhh">\n`. A caller that
   * classifies the row (is this a CTM delivery? a peer message? the owner's own words?) must test
   * the ENVELOPE's body, never the wrapped text: the body is what the sender composed, the tags are
   * Claude Code's transport. A verbatim paste of a delivery therefore reads as that delivery — the
   * same rule owner-prompts-first already applies to unwrapped text.
   *
   * Built on `segments()` (never a second regex): after trimming leading/trailing whitespace the
   * whole text must be exactly ONE segment, and it must be a paste. Typed text before or after the
   * block — or two blocks — means the owner composed something beyond the paste, and it stays
   * whatever the caller's own rule says it was.
   *
   * @param {string} text raw stored/transcript prompt text
   * @returns {string|null} the block's body (byte-identical to what unwrap() yields for a wrapped
   *   single block); null when there is no block, more than one, or any non-whitespace text outside
   */
  function soleBody(text) {
    var s = text === null || text === undefined ? '' : String(text);
    var trimmed = s.trim();
    if (trimmed === '') return null;
    var segs = segments(trimmed);
    if (segs.length !== 1 || segs[0].kind !== 'paste') return null;
    return segs[0].text;
  }

  /**
   * Label text for a PREVIEW, which is a truncated prefix of the prompt: unwrap every complete
   * wrapper, then drop one leading opener line whose closer was cut off by the truncation (after
   * unwrap, a leading opener can only remain because its closer is missing).
   */
  function previewText(text) {
    var s = unwrap(text);
    var m = /^\s*<pasted_content id="[0-9a-f]{4}">(?:\n|$)/.exec(s);
    return m ? s.slice(m[0].length) : s;
  }

  /** True when `text` contains at least one recognised wrapper pair. */
  function hasWrapper(text) {
    var segs = segments(text);
    for (var i = 0; i < segs.length; i++) {
      if (segs[i].kind === 'paste') return true;
    }
    return false;
  }

  return Object.freeze({
    segments: segments,
    unwrap: unwrap,
    toMarkdown: toMarkdown,
    hasWrapper: hasWrapper,
    previewText: previewText,
    soleBody: soleBody,
  });
});
