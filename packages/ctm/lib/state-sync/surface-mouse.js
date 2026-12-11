'use strict';
// The ONE
// vocabulary for the app's mouse-tracking mode as it travels on `frame.surface.mouse`.
//
// Mouse tracking is SURFACE STATE, not an event. It rides on every keyframe and every delta
// alongside rows/cols/epoch, so any client holding a current frame holds the current mouse mode and
// no client has to have been listening at the moment the mode changed.
//
// The value is read from the headless MIRROR's own parsed modes, never from a byte regex over
// the pty chunk. The mirror is fed the UNSTRIPPED stream, so this is ground truth for a fresh
// session, a resumed session, and -- decisively -- an ADOPTED pty that entered its modes before this
// server process existed (no chunk this process ever saw contains those DECSETs).
//
// The app's protocol choice is honoured verbatim, never substituted. @xterm/headless's public
// `IModes` exposes `mouseTrackingMode` but has NO encoding field, so the encoding is read through
// the same private accessor the browser client already uses (`_core.coreMouseService
// .activeEncoding`), with a documented fallback to X10 on any throw. X10 is safe for col/row <= 223,
// which covers every real CTM geometry.
//
// Both reads are wrapped in the try/catch shape of headless-term-service.js's
// _stateSyncSynchronizedOutputOpen: a private-layout change in a future xterm must degrade to the
// fail-closed default, never throw out of grid extraction.

// The wire vocabulary. `tracking` is xterm's own public IModes value, verbatim and lower-case;
// `encoding` is the lower-case wire spelling of xterm's internal encoder names, so one casing rule
// covers the whole field and a near-miss like 'SGR' is a rejected shape rather than a silent fold.
// Exported FROZEN arrays, not bare Sets: the round-trip test enumerates the vocabulary from these
// so a sixth value added here cannot escape coverage by being absent from a hand-written test list
// (Object.freeze on a Set would not stop `.add`, so the arrays are the canonical declaration and the
// Sets below are the lookup index derived from them).
const MOUSE_TRACKING_VALUES = Object.freeze(['none', 'x10', 'vt200', 'drag', 'any']);
const MOUSE_ENCODING_VALUES = Object.freeze(['x10', 'utf8', 'sgr', 'urxvt', 'sgr-pixels']);
const _TRACKING_SET = new Set(MOUSE_TRACKING_VALUES);
const _ENCODING_SET = new Set(MOUSE_ENCODING_VALUES);

// xterm registers its mouse encoders under these names (`CoreMouseEncoding`); DEFAULT is X10.
const XTERM_ENCODING_TO_WIRE = Object.freeze({
  DEFAULT: 'x10',
  UTF8: 'utf8',
  SGR: 'sgr',
  URXVT: 'urxvt',
  SGR_PIXELS: 'sgr-pixels',
});

// An unrecognised value is not evidence of anything, so it is never carried as if it were: fold it
// onto the default the rest of the code fails closed on. This also guarantees the emitter
// can only ever mint a `surface.mouse` the validator accepts.
function normalizeMouseTracking(value) {
  const tracking = String(value == null ? 'none' : value);
  return _TRACKING_SET.has(tracking) ? tracking : 'none';
}

function normalizeMouseEncoding(value) {
  const encoding = String(value == null ? 'x10' : value);
  return _ENCODING_SET.has(encoding) ? encoding : 'x10';
}

function mouseTrackingOfTerm(term) {
  try {
    return normalizeMouseTracking(term && term.modes && term.modes.mouseTrackingMode);
  } catch {
    /* expected: a private/public xterm layout change must degrade to the fail-closed default
       ('no proven mouse'), exactly as _stateSyncSynchronizedOutputOpen degrades to false, rather
       than throw out of grid extraction and take the whole frame with it. */
    return 'none';
  }
}

function mouseEncodingOfTerm(term) {
  try {
    const encoding = term._core.coreMouseService.activeEncoding;
    return XTERM_ENCODING_TO_WIRE[String(encoding)] || 'x10';
  } catch {
    /* expected: same contract as mouseTrackingOfTerm -- X10 is the documented fallback and is
       correct for every col/row <= 223, i.e. every real CTM geometry. */
    return 'x10';
  }
}

// The validator's shape rule. Exactly the two named keys, both from the vocabulary above.
// An extra key, a missing key, a null, a string, an array or a near-miss casing is a shape this
// protocol does not define, and an undefined shape is rejected rather than coerced -- a client
// distinguishes "no signal at all" (field absent) from "no mouse" (tracking: 'none'), so a
// half-understood object must never be allowed to masquerade as either.
function isValidSurfaceMouse(mouse) {
  if (!mouse || typeof mouse !== 'object' || Array.isArray(mouse)) return false;
  const keys = Object.keys(mouse);
  if (keys.length !== 2) return false;
  return _TRACKING_SET.has(mouse.tracking) && _ENCODING_SET.has(mouse.encoding);
}

// The DECSET enables that put a fresh mirror into `mouse`'s tracking/encoding. The host handoff seed
// is the serialize output, which strips the browser-bound mouse enables, so the successor re-applies
// the mirror's own tracking/encoding (read at the same instant) as these sequences. Total: anything
// that is not a {tracking, encoding} of the vocabulary degrades to '' (no enable). The encoding only
// matters while tracking is on, so it is omitted for tracking 'none'.
const _TRACKING_ENABLE = Object.freeze({ none: '', x10: '\x1b[?9h', vt200: '\x1b[?1000h', drag: '\x1b[?1002h', any: '\x1b[?1003h' });
const _ENCODING_ENABLE = Object.freeze({ x10: '', utf8: '\x1b[?1005h', sgr: '\x1b[?1006h', urxvt: '\x1b[?1015h', 'sgr-pixels': '\x1b[?1016h' });
function mouseModeSequences(mouse) {
  if (!mouse || typeof mouse !== 'object') return '';
  const tracking = normalizeMouseTracking(mouse.tracking);
  if (tracking === 'none') return '';
  return _TRACKING_ENABLE[tracking] + _ENCODING_ENABLE[normalizeMouseEncoding(mouse.encoding)];
}

module.exports = {
  mouseModeSequences,
  MOUSE_TRACKING_VALUES,
  MOUSE_ENCODING_VALUES,
  // Exported so tests/surface-mouse-vocabulary-parity.test.js can tie this map to the
  // browser's necessary copy in public/js/state-sync-client.js. The client needs it for the two
  // fallback sources (tui-mode's `mouseEnc`, xterm's own `coreMouseService.activeEncoding`),
  // which both speak these UPPER_CASE xterm encoder names rather than the wire spelling.
  XTERM_ENCODING_TO_WIRE,
  normalizeMouseTracking,
  normalizeMouseEncoding,
  mouseTrackingOfTerm,
  mouseEncodingOfTerm,
  isValidSurfaceMouse,
};
