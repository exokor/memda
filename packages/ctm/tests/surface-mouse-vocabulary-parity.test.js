'use strict';
// This test is the tie between the client and server surface.mouse declarations;
// `frame.surface.mouse` is minted by
// lib/state-sync/surface-mouse.js (server) and consumed by public/js/state-sync-client.js
// (browser). The browser cannot `require()` anything under lib/, so the client necessarily keeps
// a COPY of the wire vocabulary. That copy is the one place this protocol can silently rot, and the
// failure mode is NOT a clean refusal: add a sixth tracking value server-side and the client's
// surfaceMouseOfFrame returns null for it, which reads as "the frame said nothing" -- so
// terminalMouseState silently DEMOTES to the tui-mode fast path (source 2). That path cannot
// see an adopted PTY's modes at all and only distinguishes SGR from X10, so the wheel keeps working
// on a fresh session and quietly misbehaves on a resumed or adopted one, with no error anywhere.
//
// This test is the tie between the two copies. It requires BOTH modules in the same process and
// asserts the declarations are deep-equal, so a value added on one side and not the other fails
// here loudly instead of in a user's terminal.
const test = require('node:test');
const assert = require('node:assert/strict');

const serverVocabulary = require('../lib/state-sync/surface-mouse.js');
const client = require('../public/js/state-sync-client.js');

test('client and server declare the SAME surface.mouse tracking vocabulary', () => {
  assert.deepEqual(client.MOUSE_TRACKING_VALUES, serverVocabulary.MOUSE_TRACKING_VALUES);
  // Frozen on both sides: the arrays are the canonical declaration, not a mutable scratch list.
  assert.equal(Object.isFrozen(client.MOUSE_TRACKING_VALUES), true);
});

test('client and server declare the SAME surface.mouse encoding vocabulary', () => {
  assert.deepEqual(client.MOUSE_ENCODING_VALUES, serverVocabulary.MOUSE_ENCODING_VALUES);
  assert.equal(Object.isFrozen(client.MOUSE_ENCODING_VALUES), true);
});

test('client and server map xterm encoder names onto the SAME wire spellings', () => {
  // The client needs this map for the fallback sources (tui-mode's `mouseEnc`, and xterm's own
  // `coreMouseService.activeEncoding`), which both speak xterm's UPPER_CASE encoder names.
  assert.deepEqual(client.XTERM_ENCODING_TO_WIRE, serverVocabulary.XTERM_ENCODING_TO_WIRE);
  // Every mapped value must itself be in the vocabulary -- a map entry pointing at a spelling the
  // validator rejects would fail closed at runtime with no other signal.
  for (const wire of Object.values(client.XTERM_ENCODING_TO_WIRE)) {
    assert.ok(client.MOUSE_ENCODING_VALUES.includes(wire), `${wire} is not in the encoding vocabulary`);
  }
});

test('the client accepts exactly the surface.mouse shapes the server validator accepts', () => {
  // One shape rule, two implementations: sweep the whole vocabulary cross-product plus the
  // near-miss shapes and assert the client's normalizer agrees with lib/'s isValidSurfaceMouse.
  const candidates = [];
  for (const tracking of [...serverVocabulary.MOUSE_TRACKING_VALUES, 'SGR', 'vt220', '', null, undefined]) {
    for (const encoding of [...serverVocabulary.MOUSE_ENCODING_VALUES, 'SGR', 'default', '', null, undefined]) {
      candidates.push({ tracking, encoding });
    }
  }
  candidates.push(null, undefined, {}, [], 'sgr', 42, { tracking: 'any' }, { encoding: 'sgr' },
    { tracking: 'any', encoding: 'sgr', extra: 1 });
  for (const candidate of candidates) {
    const accepted = client.surfaceMouseOfFrame({ surface: { mouse: candidate } }) !== null;
    assert.equal(accepted, serverVocabulary.isValidSurfaceMouse(candidate),
      `disagreement on ${JSON.stringify(candidate)}`);
  }
});
