'use strict';

// A restore seed fed to a NEW process's headless mirror must be CONTENT-ONLY. The persisted
// snapshot of a fullscreen Claude begins with `ESC[?1049h` (xterm SerializeAddon serializes an
// active alternate buffer that way). Fed to a newly-started Claude that renders INLINE -- which
// never emits `ESC[?1049l` because it never entered -- the mirror stays on the alternate buffer
// forever: DECSET 1049 disables scrollback while active, CTM strips mouse enables from snapshots,
// so the tab has no mouse and no history and the UI shows "Scrolling is off until this app
// reports its mouse mode". This module rewrites the seed so the NEW process alone decides the
// terminal modes:
//   * every alternate-screen ENTER (`?1049h`/`?1047h`/`?47h`, including inside a multi-param
//     DECSET such as `ESC[?2004;1049h`) is replaced by a push-out into normal-buffer history --
//     the same shape lib/seed-push-out.js:17 (`seedPushOutSequence`) emits, with n = rows -- so
//     the picture that followed the enter survives as scrollback instead of being covered;
//   * every alternate-screen LEAVE (`?1049l`/`?1047l`/`?47l`, incl. inside a multi-param DECRST)
//     is dropped (the new process never entered, so a leave is meaningless);
//   * every mouse-tracking ENABLE (MOUSE_PARAMS with `h`) is dropped -- mouse truth must come only
//     from the live process; mouse DISABLES (`l`) are kept.
// Pure: no I/O, no shared state. Applied to the WHOLE seed before slicing so a DECSET is
// never torn across feedSliceChars chunks.
//
// NOT used by lib/host-handoff.js: a same-process handoff keeps the real alternate screen.
// The push-out is emitted once per DECSET that named at least one alt-screen param; the three
// counters each report the number of individual params removed.
//
// `options.dropAltPicture` (default false) scopes the conversion to Claude, whose full-screen
// picture is chrome the transcript reader re-draws -- not history. With it set, every
// alternate-screen SPAN -- an alt ENTER (1049/1047/47 with `h`, incl. inside a multi-param
// DECSET) up to and including the next alt LEAVE (1049/1047/47 with `l`), or the seed's end --
// is removed instead of becoming a push-out, so the picture (prompt box, status line, blank
// padding) never enters normal-buffer history. No push-out is emitted for a dropped span. The
// DECSET that opens a span keeps its non-alt, non-mouse params, emitted where the span began
// (`ESC[?2004;1049;1006h` -> `ESC[?2004h`); mouse enables are dropped and counted as before;
// every byte INSIDE a span, DECSET/DECRST included, is discarded with it. Text after a leave is
// kept and still goes through the mode rules. Dropped spans are counted in `altPicturesDropped`
// and are never counted in `altEntersConverted`. Without the option the output is byte-identical
// to the earlier transform.
//
// `options.dropNormalUnderAlt` (default false, honoured only together with `dropAltPicture`) also
// drops the seed's NORMAL-BUFFER prefix. SerializeAddon appends `ESC[?1049h ESC[H <alt picture>`
// ONLY while the alternate screen is active, so a seed whose last alt enter is never closed
// was written by a process that was on the alternate screen when it serialized: a full-screen
// process paints nothing real into the normal buffer, so everything before that enter is residue
// The drop is structural, never a content heuristic
// and idempotent -- a seed with no normal prefix is returned unchanged. Everything before
// the final unclosed enter goes except the DEC private mode sequences already emitted in it, which
// are kept in order so a `?2004h` written before the picture still applies; the opening DECSET's
// own non-alt, non-mouse params (`ESC[?2004h` from `ESC[?2004;1049h`) are kept too. The removed
// length is reported as `normalPrefixBytesDropped`; a seed that ends on the normal buffer,
// a seed whose last alt span is closed, and every non-Claude agent are byte-identical to without
// the option.

const ALT_SCREEN_PARAMS = [1049, 1047, 47];
const MOUSE_PARAMS = [1000, 1002, 1003, 1005, 1006, 1015, 1016];

const ALT_SET = new Set(ALT_SCREEN_PARAMS);
const MOUSE_SET = new Set(MOUSE_PARAMS);

// A private DECSET/DECRST: `ESC [ ? <;params> h|l`. Params are decimal.
const DEC_MODE_RE = /\x1b\[\?([0-9;]*)([hl])/g;

// Every private DECSET/DECRST in a string, in order -- what the drop keeps out of a removed
// normal prefix.
const DEC_PRIVATE_MODES_RE = /\x1b\[\?[0-9;]*[hl]/g;

// The one DEC private-mode walk over `data`. Yields every
// `ESC[?<params>h|l` in order, with `insideSpan` true while the walk is inside an alternate-screen
// span -- an alt ENTER not yet closed by an alt LEAVE -- and `opensSpan` / `closesSpan` marking the
// two boundary matches. contentOnlyRestoreSeed builds its transformed output from these events;
// lastUnclosedAltEnterIndex reads only the last unclosed enter's raw index.
function* walkDecModes(data) {
  let insideSpan = false;
  DEC_MODE_RE.lastIndex = 0;
  for (let match = DEC_MODE_RE.exec(data); match; match = DEC_MODE_RE.exec(data)) {
    const paramsStr = match[1];
    const final = match[2];
    if (insideSpan) {
      const closesSpan = final === 'l' && namesAltParam(paramsStr);
      yield { match, paramsStr, final, insideSpan: true, opensSpan: false, closesSpan };
      if (closesSpan) insideSpan = false;
      continue;
    }
    const opensSpan = final === 'h' && namesAltParam(paramsStr);
    yield { match, paramsStr, final, insideSpan: false, opensSpan, closesSpan: false };
    if (opensSpan) insideSpan = true;
  }
}

// The raw `data` index at which the LAST alternate-screen span opens, or null when the walk ends on
// the normal buffer -- no alt ENTER at all, or the last one was closed by an alt LEAVE. "Span" = an
// alt ENTER (1049/1047/47 with `h`, including inside a multi-param DECSET such as `ESC[?2004;1049h`)
// up to and including the next alt LEAVE (1049/1047/47 with `l`), or the input's end.
function lastUnclosedAltEnterIndex(data) {
  let spanStart = null;
  for (const ev of walkDecModes(data)) {
    if (ev.insideSpan) { if (ev.closesSpan) spanStart = null; continue; }
    if (ev.opensSpan) spanStart = ev.match.index;
  }
  return spanStart;
}

// The push-out shape -- byte-identical to lib/seed-push-out.js:17 seedPushOutSequence with
// cursorY >= rows (n = rows): move to the bottom row, emit one LF per row (scrolling each seed
// row into history), then home the cursor.
function pushOutSequence(rows) {
  return '\x1b[' + rows + ';1H' + '\n'.repeat(rows) + '\x1b[H';
}

// Does this DECSET/DECRST parameter list name an alternate-screen mode? (`ESC[?l` names none.)
function namesAltParam(paramsStr) {
  for (const param of paramsStr.split(';')) {
    if (ALT_SET.has(Number(param))) return true;
  }
  return false;
}

// The mode handler for a match that is NOT inside a dropped span. `state` carries the running
// counters so the caller can report them; it returns the bytes to emit in the match's place.
function applyModeMatch(match, paramsStr, final, state) {
  if (!paramsStr) return match; // `ESC[?h` `ESC[?l` name no mode -> leave untouched
  const params = paramsStr.split(';');
  const kept = [];
  let altCount = 0;
  let mouseCount = 0;
  for (const param of params) {
    const n = Number(param);
    if (final === 'h' && ALT_SET.has(n)) { altCount += 1; continue; }
    if (final === 'l' && ALT_SET.has(n)) { state.altLeavesDropped += 1; continue; }
    if (final === 'h' && MOUSE_SET.has(n)) { mouseCount += 1; continue; }
    kept.push(param);
  }
  if (final === 'l') {
    // Alt leaves already dropped; keep the other params verbatim (or remove the DECRST).
    return kept.length ? '\x1b[?' + kept.join(';') + 'l' : '';
  }
  // final === 'h'
  state.mouseEnablesDropped += mouseCount;
  if (altCount > 0 && state.dropAltPicture) {
    // the span this DECSET opens is dropped, so no push-out and no enter count -- the
    // kept (non-alt, non-mouse) params still ride in front of where the span was.
    state.altPicturesDropped += 1;
    state.insideSpan = true;
    return kept.length ? '\x1b[?' + kept.join(';') + 'h' : '';
  }
  if (altCount > 0) {
    state.altEntersConverted += altCount;
    const head = kept.length ? '\x1b[?' + kept.join(';') + 'h' : '';
    return head + (state.validRows ? pushOutSequence(state.rows) : '');
  }
  if (mouseCount === 0) return match; // nothing matched -> preserve the exact bytes
  return kept.length ? '\x1b[?' + kept.join(';') + 'h' : '';
}

function contentOnlyRestoreSeed(data, rows, options) {
  if (typeof data !== 'string') {
    return { data, altEntersConverted: 0, altLeavesDropped: 0, mouseEnablesDropped: 0 };
  }
  // Never guess a row count: anything that is not an integer >= 1 drops alt enters outright.
  const state = {
    rows,
    validRows: Number.isInteger(rows) && rows >= 1,
    dropAltPicture: options?.dropAltPicture === true,
    dropNormalUnderAlt: options?.dropNormalUnderAlt === true,
    insideSpan: false,
    altEntersConverted: 0,
    altLeavesDropped: 0,
    mouseEnablesDropped: 0,
    altPicturesDropped: 0,
  };

  // A hand-rolled scan (not String.replace) because a dropped span removes the literal bytes
  // between its enter and its leave as well as the DECSET/DECRST matches themselves.
  // `spanStart` is the `out` index just before the bytes the LAST alt enter contributed (its kept
  // non-alt, non-mouse params: the boundary of the normal prefix to drop. An alt leave that
  // closes the span clears it; a later enter sets it again.
  let out = '';
  let cursor = 0;
  let spanStart = null;
  for (const ev of walkDecModes(data)) {
    const { match, paramsStr, final } = ev;
    // Inside a span the walk is dropping (dropAltPicture only): -- every byte of the span goes
    // away, the terminating DECRST included.
    if (ev.insideSpan && state.dropAltPicture) {
      cursor = match.index + match[0].length;
      if (ev.closesSpan) {
        state.insideSpan = false;
        spanStart = null;
      }
      continue;
    }
    out += data.slice(cursor, match.index);
    const head = applyModeMatch(match[0], paramsStr, final, state);
    // Recorded BEFORE the head bytes are appended, so the prefix ends where the span opened and
    // the head rides in `out.slice(spanStart)` -- kept once, next to the modes kept out of it.
    if (state.insideSpan) spanStart = out.length;
    out += head;
    cursor = match.index + match[0].length;
  }
  if (!state.insideSpan) out += data.slice(cursor); // a span that never closed eats the tail

  // the final enter was never closed, so the process serialized while the alternate
  // screen was active and everything before that enter is residue. Keep the DEC private modes
  // that were already emitted there (they still apply), drop the rest.
  let normalPrefixBytesDropped = 0;
  if (state.dropNormalUnderAlt && state.insideSpan && spanStart !== null) {
    const prefix = out.slice(0, spanStart);
    const keptModes = (prefix.match(DEC_PRIVATE_MODES_RE) || []).join('');
    out = keptModes + out.slice(spanStart);
    normalPrefixBytesDropped = prefix.length - keptModes.length;
  }

  const {
    altEntersConverted, altLeavesDropped, mouseEnablesDropped, altPicturesDropped,
  } = state;
  if (altEntersConverted === 0 && altLeavesDropped === 0 && mouseEnablesDropped === 0
      && altPicturesDropped === 0) {
    return {
      data,
      altEntersConverted,
      altLeavesDropped,
      mouseEnablesDropped,
      altPicturesDropped,
      normalPrefixBytesDropped,
    };
  }
  return {
    data: out,
    altEntersConverted,
    altLeavesDropped,
    mouseEnablesDropped,
    altPicturesDropped,
    normalPrefixBytesDropped,
  };
}

// Keeps a still-running full-screen app's mirror intact, minus the normal-buffer prefix under its
// final, unclosed alternate-screen enter. Unlike contentOnlyRestoreSeed it never converts or drops
// the alt picture: everything from the opening DECSET onward is returned VERBATIM. Reuses the one
// DEC private-mode walk (walkDecModes) -- never a second parser. Pure; idempotent.
function dropNormalUnderLiveAlt(data) {
  if (typeof data !== 'string') return { data, normalPrefixBytesDropped: 0 };
  const spanStart = lastUnclosedAltEnterIndex(data);
  if (spanStart === null) return { data, normalPrefixBytesDropped: 0 }; // no alt enter, or the last span is closed
  const prefix = data.slice(0, spanStart);
  const keptModes = (prefix.match(DEC_PRIVATE_MODES_RE) || []).join('');
  return {
    data: keptModes + data.slice(spanStart),
    normalPrefixBytesDropped: prefix.length - keptModes.length,
  };
}

module.exports = { contentOnlyRestoreSeed, dropNormalUnderLiveAlt, ALT_SCREEN_PARAMS, MOUSE_PARAMS };
