'use strict';
// Option B unified live-viewport restore guard (snapshotRestoreMode / isInPlaceRestoreReason).
//
// Under state-sync the frame stream OWNS the live viewport. A full-buffer RIS+replay over a viewport
// that already holds good frame content desyncs the server diff-base (frame-emitter `ackedGrid` only
// advances on a frame ACK, never on a snapshot), so the next cell-diff frame is computed against a
// stale base and mis-paints — stale tails (resume menu `as-ismmended)`), duplicated footer rows
// (`auto mode on` ghost), and stranded glyphs / garbled status digits. So for an IN-PLACE boundary
// refresh we normally SKIP the snapshot and let the frame stream keep the viewport. The exception
// is a composed (Codex rollout) payload: it never replays into the live terminal either — the history
// reader owns transcript rows, the state-sync keyframe paints
// the viewport, and the payload only hydrates prompt/history metadata ('history').

const test = require('node:test');
const assert = require('node:assert');
const C = require('../public/js/state-sync-client.js');
const mode = C.snapshotRestoreMode;
const isInPlace = C.isInPlaceRestoreReason;

const BASE = { stateSync: true, hasContent: true, typing: false, planCard: false, composed: false, restoreReason: 'output-quiet' };

test('isInPlaceRestoreReason: boundary-refresh reasons are in-place (incl. :suffix variants)', () => {
  for (const r of ['output-quiet', 'output-quiet:ui-refresh-suppressed', 'keyframe', 'reflow',
    'output-budget', 'turn-settle', 'approval-transition', 'approval-transition-before-exit',
    'turn-finished-idle:approval', 'plan-card-converge:abc', 'status-bus:idle', 'status-bus:running']) {
    assert.strictEqual(isInPlace(r), true, `${r} should be in-place`);
  }
});

test('isInPlaceRestoreReason: cold seed / attach / resume / exit-final reasons are NOT in-place', () => {
  for (const r of ['attach', 'snapshot', 'fresh-snapshot', 'cached-snapshot', 'resume',
    'attach-resuming', 'snapshot-deferred-cache', 'hidden-snapshot-prewarm', '',
    'codex-final-exit', 'exited-final-cache']) {
    assert.strictEqual(isInPlace(r), false, `${r} should NOT be in-place`);
  }
});

test('skip: in-place refresh over good content -> SKIP (frames own the viewport)', () => {
  assert.strictEqual(mode({ ...BASE, restoreReason: 'output-quiet' }), 'skip');
  assert.strictEqual(mode({ ...BASE, restoreReason: 'keyframe' }), 'skip');
  assert.strictEqual(mode({ ...BASE, restoreReason: 'reflow' }), 'skip');
  assert.strictEqual(mode({ ...BASE, restoreReason: 'output-budget' }), 'skip');
  assert.strictEqual(mode({ ...BASE, restoreReason: 'turn-finished-idle:idle' }), 'skip');
});

test('history: a tagged Codex rollout compose hydrates metadata without repainting the live viewport', () => {
  assert.strictEqual(mode({ ...BASE, composed: true, restoreReason: 'output-quiet' }), 'history');
  assert.strictEqual(mode({ ...BASE, composed: true, restoreReason: 'keyframe' }), 'history');
  assert.strictEqual(mode({ ...BASE, composed: true, codexSession: true, restoreReason: 'reflow' }), 'history');
});

test('history: a frame-owned composed snapshot writes nothing; the keyframe paints L and the reader owns H', () => {
  assert.strictEqual(mode({
    ...BASE,
    composed: true,
    frameOwnedViewport: true,
    restoreReason: 'attach',
  }), 'history');
  assert.strictEqual(mode({
    ...BASE,
    composed: true,
    frameOwnedViewport: true,
    restoreReason: 'fresh-snapshot',
    frameAfterRestoreRequest: true,
  }), 'history');
});

test('frame ownership yields to active input and keyframes genuine alt-screen overlays', () => {
  assert.strictEqual(mode({
    ...BASE,
    composed: true,
    frameOwnedViewport: true,
    typing: true,
  }), 'history');
  assert.strictEqual(mode({
    ...BASE,
    composed: true,
    frameOwnedViewport: true,
    serverAltScreen: true,
  }), 'keyframe');
  assert.strictEqual(mode({
    ...BASE,
    composed: true,
    frameOwnedViewport: true,
    composedViewportAlt: true,
  }), 'keyframe');
});

test('keyframe: genuine alt-screen overlays outrank authoritative frame-owned recovery', () => {
  for (const overlay of [
    { clientAltBuffer: true, serverAltScreen: true },
    { composedViewportAlt: true },
    { composedEntersAlt: true },
  ]) {
    assert.strictEqual(mode({
      ...BASE,
      ...overlay,
      authoritative: true,
      composed: true,
      frameOwnedViewport: true,
      restoreReason: 'reconcile',
    }), 'keyframe');
  }
});

test('a frame-owned main-buffer composed snapshot: authoritative repair applies, otherwise history', () => {
  assert.strictEqual(mode({
    ...BASE,
    authoritative: true,
    composed: true,
    frameOwnedViewport: true,
    restoreReason: 'reconcile',
  }), 'apply');
  assert.strictEqual(mode({
    ...BASE,
    authoritative: false,
    composed: true,
    frameOwnedViewport: true,
    restoreReason: 'fresh-snapshot',
  }), 'history');
});

test('apply: a NON-composed SETTLED Codex snapshot defers to the tuned Codex guards (never eat durable-final delivery)', () => {
  // A SETTLED/idle/exited Codex session (codexRunning falsy) keeps its routine-clean / render-health /
  // durable-final guards downstream — they deliver/protect the recovered final answer.
  assert.strictEqual(mode({ ...BASE, codexSession: true, codexRunning: false, restoreReason: 'output-quiet' }), 'apply');
  assert.strictEqual(mode({ ...BASE, codexSession: true, codexRunning: false, restoreReason: 'status-bus:idle' }), 'apply');
  assert.strictEqual(mode({ ...BASE, codexSession: true, codexRunning: false, restoreReason: 'turn-finished-idle:idle' }), 'apply');
  // codexRunning unset (undefined) is treated as settled too (defer) — back-compat default.
  assert.strictEqual(mode({ ...BASE, codexSession: true, restoreReason: 'output-quiet' }), 'apply');
  // but a Claude/Sonnet (non-Codex) in-place refresh still skips
  assert.strictEqual(mode({ ...BASE, codexSession: false, restoreReason: 'output-quiet' }), 'skip');
});

test('skip: a newer state-sync frame wins over late restore snapshots, including settled Codex', () => {
  for (const restoreReason of ['attach', 'snapshot', 'fresh-snapshot', 'cached-snapshot']) {
    assert.strictEqual(mode({
      ...BASE,
      codexSession: true,
      codexRunning: false,
      restoreReason,
      frameAfterRestoreRequest: true,
    }), 'skip', `${restoreReason} should not clobber newer state-sync frames`);
  }
});

test('apply: authoritative snapshots still apply over state-sync content', () => {
  assert.strictEqual(mode({ ...BASE, restoreReason: 'clean-snapshot', authoritative: true, frameAfterRestoreRequest: true }), 'apply');
  assert.strictEqual(mode({ ...BASE, restoreReason: 'codex-final-exit', authoritative: true, frameAfterRestoreRequest: true }), 'apply');
});

test('skip: a RUNNING Codex in-place refresh is protected like Claude (frames own the live viewport)', () => {
  // The frame stream is authoritative while the session is RUNNING; an in-place RIS+replay would desync
  // the diff-base and strand Codex's `▌` prompt marker. So a running Codex in-place refresh SKIPS.
  assert.strictEqual(mode({ ...BASE, codexSession: true, codexRunning: true, restoreReason: 'output-quiet' }), 'skip');
  assert.strictEqual(mode({ ...BASE, codexSession: true, codexRunning: true, restoreReason: 'turn-finished-idle:idle' }), 'skip');
  assert.strictEqual(mode({ ...BASE, codexSession: true, codexRunning: true, restoreReason: 'reflow' }), 'skip');
  // ...but a running Codex cold seed / planCard / non-in-place reason is unchanged
  assert.strictEqual(mode({ ...BASE, codexSession: true, codexRunning: true, hasContent: false, restoreReason: 'output-quiet' }), 'cold');
  assert.strictEqual(mode({ ...BASE, codexSession: true, codexRunning: true, typing: true, restoreReason: 'output-quiet' }), 'skip');
  assert.strictEqual(mode({ ...BASE, codexSession: true, codexRunning: true, restoreReason: 'attach' }), 'apply');
});

test('cold: empty/blank viewport -> COLD (apply the restore; nothing to protect), except a composed payload -> history', () => {
  assert.strictEqual(mode({ ...BASE, hasContent: false }), 'cold');
  assert.strictEqual(mode({ ...BASE, hasContent: false, composed: true }), 'history');
});

test('active provider input keeps frames authoritative; a must-show agent card can still converge', () => {
  assert.strictEqual(mode({ ...BASE, typing: true }), 'skip');
  assert.strictEqual(mode({ ...BASE, typing: true, composed: true }), 'history');
  assert.strictEqual(mode({ ...BASE, planCard: true }), 'apply');
  // even a tagged compose must yield to a must-show card
  assert.strictEqual(mode({ ...BASE, composed: true, planCard: true }), 'apply');
});

test('apply: state-sync off -> byte path owns its own restores', () => {
  assert.strictEqual(mode({ ...BASE, stateSync: false }), 'apply');
  assert.strictEqual(mode({ ...BASE, stateSync: false, composed: true }), 'apply');
});

test('apply: a cold/attach/resume restore over existing content is unchanged (only in-place reasons skip)', () => {
  assert.strictEqual(mode({ ...BASE, restoreReason: 'attach' }), 'apply');
  assert.strictEqual(mode({ ...BASE, restoreReason: 'resume' }), 'apply');
  assert.strictEqual(mode({ ...BASE, restoreReason: 'fresh-snapshot' }), 'apply');
  assert.strictEqual(mode({ ...BASE, restoreReason: '' }), 'apply');
});

test('apply: a composed snapshot RESCUES a client stuck in the alt buffer (poisoned by a raw cache/durable-file replay), when the server confirms the PTY is NOT in alt', () => {
  assert.strictEqual(mode({ ...BASE, composed: true, clientAltBuffer: true, serverAltScreen: false, composedEntersAlt: false }), 'apply');
  // serverAltScreen omitted entirely behaves like false (backward-compat with older payloads/attach races)
  assert.strictEqual(mode({ ...BASE, composed: true, clientAltBuffer: true, composedEntersAlt: false }), 'apply');
});

test('history: a composed snapshot that itself nets into alt (e.g. a kept interactive pager) must NOT force-apply', () => {
  assert.strictEqual(mode({ ...BASE, composed: true, clientAltBuffer: true, composedEntersAlt: true }), 'history');
});

test('history: genuine codex transcript-pager//status//model overlay (server-confirmed alt) must NOT be clobbered by the poisoned-alt rescue', () => {
  // Regression guard for the composed-over-alt rescue: when the server-authoritative
  // PTY state says the app IS in the alternate screen (o.serverAltScreen === true), the client's alt
  // buffer is a genuine live overlay (codex ctrl+t transcript pager, /status, /model) owned by the
  // frame stream — even though this particular composed payload didn't itself enter alt. Force-applying
  // here would desync the diff-base and clobber the overlay the user is actively viewing.
  assert.strictEqual(mode({ ...BASE, composed: true, clientAltBuffer: true, serverAltScreen: true, composedEntersAlt: false }), 'history');
});

test('history: composed + client already in the normal buffer is unchanged (existing behavior)', () => {
  assert.strictEqual(mode({ ...BASE, composed: true, clientAltBuffer: false }), 'history');
  assert.strictEqual(mode({ ...BASE, composed: true }), 'history'); // clientAltBuffer omitted entirely
});

test('history: composedViewportAlt (payload-borne server signal) blocks the poisoned-alt rescue even when serverAltScreen missed the transition', () => {
  // Regression guard: a restart-orphaned PTY or a torn/multi-param DECSET can leave
  // serverAltScreen false/omitted even though the PTY genuinely is in alt. The composed
  // snapshot's own terminalSurface.viewport === 'alt-screen' is server confirmation of that
  // genuine overlay, and must independently block the force-apply rescue.
  assert.strictEqual(mode({
    ...BASE, composed: true, clientAltBuffer: true, serverAltScreen: false,
    composedViewportAlt: true, composedEntersAlt: false,
  }), 'history');
  assert.strictEqual(mode({
    ...BASE, composed: true, clientAltBuffer: true, // serverAltScreen omitted entirely
    composedViewportAlt: true, composedEntersAlt: false,
  }), 'history');
});

test('apply: composedViewportAlt false/omitted leaves the poisoned-alt rescue unchanged', () => {
  assert.strictEqual(mode({
    ...BASE, composed: true, clientAltBuffer: true, serverAltScreen: false,
    composedViewportAlt: false, composedEntersAlt: false,
  }), 'apply');
  assert.strictEqual(mode({
    ...BASE, composed: true, clientAltBuffer: true, serverAltScreen: false,
    composedEntersAlt: false, // composedViewportAlt omitted entirely
  }), 'apply');
});

test('composedViewportAlt has no effect on non-alt (clientAltBuffer: false) paths', () => {
  assert.strictEqual(mode({ ...BASE, composed: true, clientAltBuffer: false, composedViewportAlt: true }), 'history');
  assert.strictEqual(mode({ ...BASE, composed: true, clientAltBuffer: false, composedViewportAlt: false }), 'history');
});

// ---- o.scrollbackEmpty is no longer an input: a composed payload never replays, even into an empty pane ----
// The history reader owns transcript rows; an empty xterm scrollback is not a reason to
// RIS+replay the composed history into the live terminal (it put 1,000 rows into a Codex pane's buffer).
test('history: composed frame-owned snapshot with empty scrollback (scrollbackEmpty input is now ignored)', () => {
  assert.strictEqual(mode({
    ...BASE, composed: true, frameOwnedViewport: true, scrollbackEmpty: true,
  }), 'history');
});

test('history: frame-owned main-buffer snapshot has one ownership rule regardless of scrollback (scrollbackEmpty input is now ignored)', () => {
  assert.strictEqual(mode({
    ...BASE, composed: true, frameOwnedViewport: true, scrollbackEmpty: false,
  }), 'history');
  assert.strictEqual(mode({
    ...BASE, composed: true, frameOwnedViewport: true, scrollbackEmpty: true,
  }), 'history');
  assert.strictEqual(mode({
    ...BASE, composed: true, frameOwnedViewport: true,
  }), 'history'); // scrollbackEmpty omitted entirely
});

test('keyframe: a genuine alt-screen overlay is never clobbered (scrollbackEmpty input is now ignored)', () => {
  assert.strictEqual(mode({
    ...BASE, composed: true, frameOwnedViewport: true, serverAltScreen: true, scrollbackEmpty: true,
  }), 'keyframe');
});

test('skip: a non-composed in-place refresh is unaffected by scrollbackEmpty (the input is now ignored)', () => {
  assert.strictEqual(mode({ ...BASE, restoreReason: 'output-quiet', scrollbackEmpty: true }), 'skip');
});

test('history: alt-screen signals on non-frame-owned composed paths stay history, scrollbackEmpty ignored', () => {
  assert.strictEqual(mode({
    ...BASE, composed: true, serverAltScreen: true, scrollbackEmpty: true,
  }), 'history');
  assert.strictEqual(mode({
    ...BASE, composed: true, composedEntersAlt: true, scrollbackEmpty: true,
  }), 'history');
  assert.strictEqual(mode({
    ...BASE, composed: true, composedViewportAlt: true, scrollbackEmpty: true,
  }), 'history');
  assert.strictEqual(mode({
    ...BASE, typing: true, composed: true, composedEntersAlt: true, scrollbackEmpty: true,
  }), 'history');
});

test('composed: never replays into the live terminal', () => {
  const C0 = { ...BASE, composed: true };
  // history: every way a composed payload can arrive without a must-show / repair / rescue reason
  assert.strictEqual(mode({ ...C0, hasContent: false }), 'history', 'cold');
  assert.strictEqual(mode({ ...C0, hasContent: false, frameOwnedViewport: true, restoreReason: 'attach' }), 'history', 'cold frame-owned');
  assert.strictEqual(mode({ ...C0, frameOwnedViewport: true }), 'history', 'frame-owned');
  assert.strictEqual(mode({ ...C0, typing: true }), 'history', 'typing');
  assert.strictEqual(mode({ ...C0, restoreReason: 'output-quiet' }), 'history', 'in-place reason');
  assert.strictEqual(mode({ ...C0, restoreReason: 'scrollback-file-seed' }), 'history', 'resume seed');
  assert.strictEqual(mode({ ...C0, scrollbackEmpty: true }), 'history', 'scrollbackEmpty');
  // apply: the unchanged exceptions
  assert.strictEqual(mode({ ...C0, planCard: true }), 'apply', 'planCard');
  assert.strictEqual(mode({ ...C0, authoritative: true }), 'apply', 'authoritative');
  assert.strictEqual(mode({ ...C0, typing: true, authoritative: true }), 'history', 'typing outranks authoritative');
  assert.strictEqual(mode({ ...C0, typing: true, clientAltBuffer: true }), 'history', 'typing outranks the poisoned-alt rescue');
  assert.strictEqual(mode({ ...C0, stateSync: false }), 'apply', 'byte path');
  assert.strictEqual(mode({ ...C0, clientAltBuffer: true }), 'apply', 'poisoned-alt rescue');
  // keyframe: a genuine overlay on a frame-owned viewport
  assert.strictEqual(mode({ ...C0, frameOwnedViewport: true, serverAltScreen: true }), 'keyframe', 'frame-owned + serverAltScreen');
  // an alt signal on a composed payload is never 'apply' (absent planCard / authoritative)
  for (const alt of [{ serverAltScreen: true }, { composedViewportAlt: true }, { composedEntersAlt: true }]) {
    for (const extra of [{}, { clientAltBuffer: true }, { frameOwnedViewport: true }, { typing: true }, { hasContent: false }]) {
      assert.notStrictEqual(mode({ ...C0, ...alt, ...extra }), 'apply', JSON.stringify({ ...alt, ...extra }));
    }
  }
});

test('payloadEntersAltScreen: last alt-screen toggle in the text wins', () => {
  assert.strictEqual(C.payloadEntersAltScreen(''), false);
  assert.strictEqual(C.payloadEntersAltScreen('plain text, no escapes'), false);
  assert.strictEqual(C.payloadEntersAltScreen('\x1b[?1049h'), true);
  assert.strictEqual(C.payloadEntersAltScreen('\x1b[?1049h...\x1b[?1049l'), false);
  assert.strictEqual(C.payloadEntersAltScreen('\x1b[?47h'), true); // legacy alt-screen sequence
});
