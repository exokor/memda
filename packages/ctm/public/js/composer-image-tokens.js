(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory(require('./image-composer-scan'));
  } else {
    root.CtmComposerImageTokens = factory(root.ImageComposerScan);
  }
})(typeof self !== 'undefined' ? self : this, function (ImageComposerScan) {
  'use strict';

  // Composer image-token grammar, shared by the Conv composer (public/js/terminal/conv-composer.js)
  // and the phone composer (public/m/app.js), so one set of rules -- numbering, insertion spacing,
  // atomic delete, reconcile/rebind, the detached pool and the phone path-token form -- lives in ONE
  // pure module. It is pure (no DOM) and depends only on ImageComposerScan.extractImageTokens for the
  // token grammar: there is deliberately no second token regex here (the wrapped/newline tolerance
  // already lives in image-composer-scan.js).
  //
  // The rules it encodes:
  //   * a placeholder is the literal text '[Image #N]' (capital I, one space, '#', N >= 1)
  //   * insertion replaces the selection, with the leading/trailing-space separator rule
  //   * numbering is monotonic per draft: N = max(counter, maxOrdinalInText) + 1
  //   * an item is bound while at least one occurrence of its label is in the text
  //   * backspace/delete at a token edge or inside it removes the whole token
  //   * reconcile rescans, rebinds only for undo/redo/paste/drop, and caps the pool at 8
  //   * the chip x removes every occurrence of its label
  //   * the phone expandPathTokens replaces a bound label by its quoted path token

  var DETACHED_POOL_MAX = 8;

  // An input event with one of these inputTypes may bring a detached label back to its image.
  var REBIND_INPUT_TYPES = ['historyUndo', 'historyRedo', 'insertFromPaste', 'insertFromDrop'];

  var LABEL_PREFIX = '[Image #';

  // The one label formatter: N >= 1 becomes the literal '[Image #N]'.
  function formatLabel(n) {
    return LABEL_PREFIX + Number(n) + ']';
  }

  // Read N back out of a normalised '[Image #N]' label produced by extractImageTokens. No regex:
  // the grammar is fixed and this keeps the token grammar in exactly one place.
  function ordinalFromLabel(label) {
    var s = String(label == null ? '' : label);
    var hash = s.indexOf('#');
    var close = s.lastIndexOf(']');
    if (hash < 0 || close <= hash) return 0;
    var n = Number(s.slice(hash + 1, close));
    return isFinite(n) && n > 0 ? n : 0;
  }

  // Rescan the text with the shared scanner; the returned ordinal is the parsed N.
  function scanTokens(text) {
    var raw = (ImageComposerScan && typeof ImageComposerScan.extractImageTokens === 'function')
      ? ImageComposerScan.extractImageTokens(text)
      : [];
    var out = [];
    for (var i = 0; i < raw.length; i++) {
      out.push({ label: raw[i].label, ordinal: ordinalFromLabel(raw[i].label), start: raw[i].start, end: raw[i].end });
    }
    return out;
  }

  function clampIndex(value, length) {
    var n = Number(value);
    if (!isFinite(n)) n = 0;
    if (n < 0) n = 0;
    if (n > length) n = length;
    return n;
  }

  function isSpace(ch) {
    return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v';
  }

  // The next ordinal is one past the larger of the draft counter and the highest ordinal already in
  // the text, so a deleted number is never reused and gaps are allowed.
  function nextOrdinal(counter, text) {
    var max = Number(counter);
    if (!isFinite(max) || max < 0) max = 0;
    var tokens = scanTokens(text);
    for (var i = 0; i < tokens.length; i++) {
      if (tokens[i].ordinal > max) max = tokens[i].ordinal;
    }
    return max + 1;
  }

  // Insert one label per image, in order, at the caret, replacing the selection [selStart,
  // selEnd). A leading space is added when the character before the insertion point exists and is
  // not whitespace; labels are joined by one space; a trailing space is added unless the next
  // character is already whitespace. The caret lands after the inserted run.
  // Returned start/end delimit the inserted TOKENS (separators excluded) in the new text.
  function insertTokens(text, selStart, selEnd, labels) {
    var s = String(text == null ? '' : text);
    var list = [];
    var source = labels || [];
    for (var i = 0; i < source.length; i++) list.push(String(source[i]));

    var start = clampIndex(selStart, s.length);
    var end = clampIndex(selEnd, s.length);
    if (end < start) { var swap = start; start = end; end = swap; }

    if (!list.length) return { text: s, caret: start, start: start, end: start };

    var before = s.slice(0, start);
    var after = s.slice(end);
    var lead = (start > 0 && !isSpace(s.charAt(start - 1))) ? ' ' : '';
    var joined = list.join(' ');
    var trail = (after.length > 0 && isSpace(after.charAt(0))) ? '' : ' ';
    var inserted = lead + joined + trail;

    var tokenStart = start + lead.length;
    var tokenEnd = tokenStart + joined.length;
    return {
      text: before + inserted + after,
      caret: start + inserted.length,
      start: tokenStart,
      end: tokenEnd,
    };
  }

  // With a collapsed caret, backspace at a token's end (or strictly inside it) and delete at a
  // token's start (or strictly inside it) both remove the whole token. Returns null to let the
  // browser edit natively. The caller handles a non-collapsed selection itself.
  function atomicDeleteRange(text, caret, key) {
    var s = String(text == null ? '' : text);
    var pos = Number(caret);
    if (!isFinite(pos)) return null;
    var tokens = scanTokens(s);
    for (var i = 0; i < tokens.length; i++) {
      var t = tokens[i];
      if (key === 'Delete') {
        if (pos >= t.start && pos < t.end) return { start: t.start, end: t.end };
      } else if (pos > t.start && pos <= t.end) {
        return { start: t.start, end: t.end };
      }
    }
    return null;
  }

  // Remove every occurrence of the label and place the caret at the same logical position.
  function removeLabel(text, label, caret) {
    var s = String(text == null ? '' : text);
    var original = clampIndex(caret, s.length);
    var tokens = scanTokens(s);
    var pieces = [];
    var pos = 0;
    var removedBefore = 0;
    for (var i = 0; i < tokens.length; i++) {
      var t = tokens[i];
      if (t.label !== label) continue;
      pieces.push(s.slice(pos, t.start));
      if (t.end <= original) removedBefore += (t.end - t.start);
      else if (t.start < original) removedBefore += (original - t.start);
      pos = t.end;
    }
    if (!pieces.length) return { text: s, caret: original };
    pieces.push(s.slice(pos));
    var next = pieces.join('');
    var nextCaret = original - removedBefore;
    if (nextCaret < 0) nextCaret = 0;
    if (nextCaret > next.length) nextCaret = next.length;
    return { text: next, caret: nextCaret };
  }

  function shallowCopy(obj) {
    var out = {};
    for (var k in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, k)) out[k] = obj[k];
    }
    return out;
  }

  // Pure reconcile of the bound set and the detached pool against the live text.
  //   - a bound item whose label is no longer present is detached (moved to the pool)
  //   - a detached item is rebound only when its label reappears in an input whose inputType is in
  //     REBIND_INPUT_TYPES (typed text never rebinds)
  //   - the pool is capped at DETACHED_POOL_MAX; the oldest entries are evicted
  // Never mutates inputs; every returned array holds fresh copies.
  function reconcile(text, items, pool, inputType) {
    var present = {};
    var tokens = scanTokens(text);
    for (var i = 0; i < tokens.length; i++) present[tokens[i].label] = true;

    var listItems = Array.isArray(items) ? items : [];
    var listPool = Array.isArray(pool) ? pool : [];
    var canRebind = REBIND_INPUT_TYPES.indexOf(inputType) >= 0;

    var nextItems = [];
    var detached = [];
    for (i = 0; i < listItems.length; i++) {
      var item = listItems[i];
      if (!item) continue;
      if (present[item.label]) nextItems.push(shallowCopy(item));
      else detached.push(shallowCopy(item));
    }

    var nextPool = [];
    var rebound = [];
    for (i = 0; i < listPool.length; i++) {
      var pooled = listPool[i];
      if (!pooled) continue;
      if (canRebind && present[pooled.label]) rebound.push(shallowCopy(pooled));
      else nextPool.push(shallowCopy(pooled));
    }

    for (i = 0; i < detached.length; i++) nextPool.push(shallowCopy(detached[i]));

    var evicted = [];
    while (nextPool.length > DETACHED_POOL_MAX) evicted.push(nextPool.shift());

    return {
      items: nextItems.concat(rebound),
      pool: nextPool,
      detached: detached,
      rebound: rebound,
      evicted: evicted,
    };
  }

  // The bound items in first-occurrence order of their label. Items whose label is absent are
  // dropped (they are not bound).
  function orderedItems(text, items) {
    var firstSeen = {};
    var tokens = scanTokens(text);
    for (var i = 0; i < tokens.length; i++) {
      var label = tokens[i].label;
      if (firstSeen[label] === undefined) firstSeen[label] = tokens[i].start;
    }
    var ranked = [];
    var list = items || [];
    for (i = 0; i < list.length; i++) {
      var item = list[i];
      if (item && firstSeen[item.label] !== undefined) {
        ranked.push({ item: item, pos: firstSeen[item.label], index: i });
      }
    }
    ranked.sort(function (a, b) { return a.pos - b.pos || a.index - b.index; });
    var out = [];
    for (i = 0; i < ranked.length; i++) out.push(ranked[i].item);
    return out;
  }

  // The phone path token '[Image #N: "<ref>"]'. The ref escaping is byte-for-byte
  // mobileAttachmentReference's (public/m/app.js:11625-11631): backslash first, then double quote.
  function pathToken(label, ref) {
    var escaped = String(ref == null ? '' : ref).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    var base = String(label == null ? '' : label);
    if (base.charAt(base.length - 1) === ']') base = base.slice(0, -1);
    return base + ': "' + escaped + '"]';
  }

  // Replace every occurrence of each bound label with its path token. Longest label first so
  // a shorter label can never consume part of a longer one; split/join keeps the replacement
  // literal (no regex escaping of the label needed).
  function expandPathTokens(text, items) {
    var s = String(text == null ? '' : text);
    var list = (items || []).slice();
    list.sort(function (a, b) {
      var la = String((a && a.label) || '');
      var lb = String((b && b.label) || '');
      return lb.length - la.length;
    });
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      if (!item || !item.label) continue;
      s = s.split(String(item.label)).join(pathToken(item.label, item.ref));
    }
    return s;
  }

  return {
    DETACHED_POOL_MAX: DETACHED_POOL_MAX,
    REBIND_INPUT_TYPES: REBIND_INPUT_TYPES,
    formatLabel: formatLabel,
    scanTokens: scanTokens,
    nextOrdinal: nextOrdinal,
    insertTokens: insertTokens,
    atomicDeleteRange: atomicDeleteRange,
    removeLabel: removeLabel,
    reconcile: reconcile,
    orderedItems: orderedItems,
    pathToken: pathToken,
    expandPathTokens: expandPathTokens,
  };
});
