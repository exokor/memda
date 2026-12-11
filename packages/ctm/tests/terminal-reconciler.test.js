'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { fingerprintRows } = require('../lib/terminal-fingerprint');

function loadReconciler() {
  const code = fs.readFileSync(path.join(__dirname, '../public/js/terminal-reconciler.js'), 'utf8');
  const sandbox = { window: {} };
  vm.runInNewContext(code, sandbox);
  return sandbox.window.TerminalReconciler;
}
function stubTerm(rows, cols, scrollbackExtra) {
  const rowCount = rows.length;
  const total = rowCount + (scrollbackExtra || 0);
  return {
    cols: cols, rows: rowCount,
    buffer: { active: { viewportY: scrollbackExtra || 0, length: total,
      getLine: (i) => { const r = rows[i - (scrollbackExtra || 0)]; return r === undefined ? null : { translateToString: () => r }; } } },
  };
}

test('client fingerprint is byte-identical to server lib for the same grid', () => {
  const R = loadReconciler();
  const rows = ['hello', 'world', 'foo bar'];
  const term = stubTerm(rows, 80, 0);
  const expected = fingerprintRows(rows, { cols: 80, rows: rows.length, scrollbackLen: 0 });
  assert.strictEqual(R.clientFingerprint(term), expected);
});

test('parity holds with trailing whitespace and scrollback', () => {
  const R = loadReconciler();
  const rows = ['padded   ', 'x'];
  const term = stubTerm(rows, 100, 7); // 7 rows of scrollback above viewport (empty in this stub)
  // The fingerprint now folds in a bounded scrollback-content tail; the client extracts those
  // 7 (empty) scrollback rows, so the server primitive must be passed the same tail for parity.
  const expected = fingerprintRows(rows, { cols: 100, rows: 2, scrollbackLen: 7, scrollbackTail: new Array(7).fill('') });
  assert.strictEqual(R.clientFingerprint(term), expected);
});

test('blank grid -> EMPTY sentinel, matching lib', () => {
  const R = loadReconciler();
  const term = stubTerm(['', '', ''], 80, 0);
  assert.strictEqual(R.clientFingerprint(term), R.EMPTY_FINGERPRINT);
  assert.strictEqual(R.clientFingerprint(term), fingerprintRows(['', '', ''], { cols: 80, rows: 3, scrollbackLen: 0 }));
});

test('decide: defer while editing with focus', () => {
  const R = loadReconciler();
  assert.strictEqual(R.decide({ userEditingWithFocus: true, localSeq: '5:0', serverSeq: '5:0', pendingWrites: 0, serverFp: 'a', clientFp: 'b' }), 'defer');
});
test('decide: defer while writes draining', () => {
  const R = loadReconciler();
  assert.strictEqual(R.decide({ userEditingWithFocus: false, localSeq: '5:0', serverSeq: '5:0', pendingWrites: 2, serverFp: 'a', clientFp: 'b' }), 'defer');
});
test('decide: defer while client not caught up to server seq', () => {
  const R = loadReconciler();
  assert.strictEqual(R.decide({ userEditingWithFocus: false, localSeq: '3:0', serverSeq: '9:0', pendingWrites: 0, serverFp: 'a', clientFp: 'b' }), 'defer');
});
test('decide: ok when caught up and fingerprints match', () => {
  const R = loadReconciler();
  assert.strictEqual(R.decide({ userEditingWithFocus: false, localSeq: '9:0', serverSeq: '9:0', pendingWrites: 0, serverFp: 'a', clientFp: 'a' }), 'ok');
});
test('decide: reconcile when caught up, quiescent, but fingerprints differ', () => {
  const R = loadReconciler();
  assert.strictEqual(R.decide({ userEditingWithFocus: false, localSeq: '9:0', serverSeq: '9:0', pendingWrites: 0, serverFp: 'a', clientFp: 'b' }), 'reconcile');
});
// The self-check timer's
// `stalledBehind` override is deleted -- behind always defers, even when the caller still passes
// the retired option (it is ignored, never a way to force a reconcile).
test('decide: behind always defers; a retired stalledBehind option is ignored', () => {
  const R = loadReconciler();
  assert.strictEqual(R.decide({ userEditingWithFocus: false, localSeq: '3:0', serverSeq: '9:0', pendingWrites: 0, serverFp: 'a', clientFp: 'b' }), 'defer');
  assert.strictEqual(R.decide({ userEditingWithFocus: false, localSeq: '3:0', serverSeq: '9:0', pendingWrites: 0, serverFp: 'a', clientFp: 'b', stalledBehind: true }), 'defer');
  assert.strictEqual(R.decide({ userEditingWithFocus: false, localSeq: '5:12', serverSeq: '9:13', pendingWrites: 0, serverFp: 'fresh', clientFp: 'stale', stalledBehind: true }), 'defer');
});
// Lifecycle gate (flash fix): a server fp from a DIFFERENT lifecycle than the client
// is a dead signal and must never drive a reconcile, or the self-check loops forever.
test('decide: client AHEAD by a lifecycle (resume) -> defer, not reconcile (the flash bug)', () => {
  const R = loadReconciler();
  // localSeq lifecycle 14, serverSeq lifecycle 13 — measured live on Claude/Cursor.
  // Before the fix this fell through to reconcile (seqLess says not-behind); now defers.
  assert.strictEqual(R.decide({ userEditingWithFocus: false, localSeq: '16518815:14', serverSeq: '16518766:13', pendingWrites: 0, serverFp: 'old', clientFp: 'new' }), 'defer');
});
test('decide: client BEHIND by a lifecycle -> defer (cross-lifecycle never reconciles)', () => {
  const R = loadReconciler();
  assert.strictEqual(R.decide({ userEditingWithFocus: false, localSeq: '5:12', serverSeq: '5:13', pendingWrites: 0, serverFp: 'a', clientFp: 'b' }), 'defer');
});
test('decide: same lifecycle still reconciles/ok as before (gate is lifecycle-specific)', () => {
  const R = loadReconciler();
  // Same lifecycle (7), caught up, diverged -> still reconcile (gate must not over-defer).
  assert.strictEqual(R.decide({ userEditingWithFocus: false, localSeq: '9:7', serverSeq: '9:7', pendingWrites: 0, serverFp: 'a', clientFp: 'b' }), 'reconcile');
  assert.strictEqual(R.decide({ userEditingWithFocus: false, localSeq: '9:7', serverSeq: '9:7', pendingWrites: 0, serverFp: 'a', clientFp: 'a' }), 'ok');
});
// --- shouldAdoptServerLifecycle (idle self-heal fix) ---
// A status change (idle/waiting) bumps the server lifecycle and emits a heartbeat at
// the new lifecycle with NO new bytes. localSeq only advances from output frames, so
// the client is stranded a lifecycle behind and decide()'s gate defers forever. When
// byte counts match, the client is current on content and should adopt the lifecycle.
test('shouldAdoptServerLifecycle: pure lifecycle bump, same bytes -> adopt (the idle-self-heal bug)', () => {
  const R = loadReconciler();
  assert.strictEqual(R.shouldAdoptServerLifecycle('16:0', '16:1'), true);
});
test('shouldAdoptServerLifecycle: client AHEAD by a lifecycle (resume/flash case) -> do NOT adopt', () => {
  const R = loadReconciler();
  // Adopting here would corrupt localSeq backward and could reintroduce the flash.
  assert.strictEqual(R.shouldAdoptServerLifecycle('16518815:14', '16518766:13'), false);
});
test('shouldAdoptServerLifecycle: higher lifecycle but MORE bytes -> do NOT adopt (genuinely behind on output)', () => {
  const R = loadReconciler();
  assert.strictEqual(R.shouldAdoptServerLifecycle('16:0', '20:1'), false);
});
test('shouldAdoptServerLifecycle: same lifecycle -> do NOT adopt (no-op / idempotent)', () => {
  const R = loadReconciler();
  assert.strictEqual(R.shouldAdoptServerLifecycle('16:1', '16:1'), false);
  assert.strictEqual(R.shouldAdoptServerLifecycle('16:1', '20:1'), false);
});
// --- frameOwned relaxation (state-sync frame-apply lifecycle adoption) ---
// Under state-sync, raw 'output' sends are suppressed, so localSeq's byte count never
// advances and can never equal the server's — the byte-identity proxy above would starve
// forever. A frame that just applied is itself proof of content currency (the state-sync
// ack/baseSeq chain guarantees it), so frameOwned:true relaxes the byte check.
test('shouldAdoptServerLifecycle: frameOwned bypasses byte-identity when lifecycle is newer', () => {
  const R = loadReconciler();
  assert.strictEqual(R.shouldAdoptServerLifecycle('16:0', '9999:1', { frameOwned: true }), true);
});
test('shouldAdoptServerLifecycle: frameOwned never adopts backward or same-lifecycle', () => {
  const R = loadReconciler();
  // client AHEAD by a lifecycle (resume/flash case) — must never adopt even frame-owned.
  assert.strictEqual(R.shouldAdoptServerLifecycle('16518815:14', '16518766:13', { frameOwned: true }), false);
  // same lifecycle — no-op regardless of bytes.
  assert.strictEqual(R.shouldAdoptServerLifecycle('16:1', '20:1', { frameOwned: true }), false);
});
test('shouldAdoptServerLifecycle: frameOwned omitted -> unchanged legacy byte-identity behavior', () => {
  const R = loadReconciler();
  assert.strictEqual(R.shouldAdoptServerLifecycle('16:0', '9999:1'), false);
  assert.strictEqual(R.shouldAdoptServerLifecycle('16:0', '9999:1', { frameOwned: false }), false);
});
// After adoption, decide() must reconcile a diverged idle frame (the heal that was
// previously deferred forever).
test('decide: after adopting lifecycle, a diverged idle frame reconciles (heal restored)', () => {
  const R = loadReconciler();
  // Pre-adoption: lifecycle mismatch -> defer (the bug).
  assert.strictEqual(R.decide({ userEditingWithFocus: false, localSeq: '16:0', serverSeq: '16:1', pendingWrites: 0, serverFp: 'a', clientFp: 'b' }), 'defer');
  // Post-adoption (localSeq adopted server lifecycle): same lifecycle, caught up,
  // diverged -> reconcile.
  assert.strictEqual(R.decide({ userEditingWithFocus: false, localSeq: '16:1', serverSeq: '16:1', pendingWrites: 0, serverFp: 'a', clientFp: 'b' }), 'reconcile');
});
// --- Codex idle-frame repair policy (codexReconcileAction) ---
// A plain reconcile re-serializes the headless terminal (Codex's un-settled bytes),
// so for Codex we drive a redraw-reflow instead, rate-limited. Inside the cooldown we
// must SKIP (do nothing) — never fall back to a reconcile that would revert the
// just-settled frame (the "reflow fixes it, then it reverts" class).
test('codexReconcileAction: first divergence drives a redraw-reflow', () => {
  const R = loadReconciler();
  assert.strictEqual(R.codexReconcileAction({ now: 100000, lastReflowAt: 0, cooldownMs: 12000 }), 'reflow');
});
test('codexReconcileAction: inside cooldown -> skip (never a reverting reconcile)', () => {
  const R = loadReconciler();
  // 3s after a settle, still well inside the 12s cooldown.
  assert.strictEqual(R.codexReconcileAction({ now: 103000, lastReflowAt: 100000, cooldownMs: 12000 }), 'skip');
});
test('codexReconcileAction: same divergence pair honors cooldown', () => {
  const R = loadReconciler();
  assert.strictEqual(R.codexReconcileAction({
    now: 103000,
    lastReflowAt: 100000,
    cooldownMs: 12000,
    currentKey: 'client-a\nserver-a',
    lastKey: 'client-a\nserver-a',
  }), 'skip');
});
test('codexReconcileAction: a new divergence pair bypasses a stale cooldown', () => {
  const R = loadReconciler();
  assert.strictEqual(R.codexReconcileAction({
    now: 103000,
    lastReflowAt: 100000,
    cooldownMs: 12000,
    currentKey: 'client-b\nserver-a',
    lastKey: 'client-a\nserver-a',
  }), 'reflow');
});
test('codexReconcileAction: re-arms after the cooldown elapses', () => {
  const R = loadReconciler();
  assert.strictEqual(R.codexReconcileAction({ now: 112001, lastReflowAt: 100000, cooldownMs: 12000 }), 'reflow');
  // 1ms before the boundary is still inside the cooldown -> skip.
  assert.strictEqual(R.codexReconcileAction({ now: 111999, lastReflowAt: 100000, cooldownMs: 12000 }), 'skip');
  // Exactly at the boundary the window has elapsed (strict <), so it re-arms.
  assert.strictEqual(R.codexReconcileAction({ now: 112000, lastReflowAt: 100000, cooldownMs: 12000 }), 'reflow');
});
test('codexReconcileAction: defaults cooldown to 12s when omitted', () => {
  const R = loadReconciler();
  assert.strictEqual(R.codexReconcileAction({ now: 105000, lastReflowAt: 100000 }), 'skip');
  assert.strictEqual(R.codexReconcileAction({ now: 120000, lastReflowAt: 100000 }), 'reflow');
});
test('codexReconcileAction: each non-converged retry doubles the cooldown (no 12s flash loop)', () => {
  const R = loadReconciler();
  // After 1 failed reflow, the base cooldown elapsing is no longer enough...
  assert.strictEqual(R.codexReconcileAction({ now: 113000, lastReflowAt: 100000, cooldownMs: 12000, failStreak: 1 }), 'skip');
  // ...the doubled window (24s) must elapse.
  assert.strictEqual(R.codexReconcileAction({ now: 124000, lastReflowAt: 100000, cooldownMs: 12000, failStreak: 1 }), 'reflow');
  // Two failures -> 48s.
  assert.strictEqual(R.codexReconcileAction({ now: 147000, lastReflowAt: 100000, cooldownMs: 12000, failStreak: 2 }), 'skip');
  assert.strictEqual(R.codexReconcileAction({ now: 148000, lastReflowAt: 100000, cooldownMs: 12000, failStreak: 2 }), 'reflow');
});
test('codexReconcileAction: escalation is capped at maxCooldownMs', () => {
  const R = loadReconciler();
  // failStreak 10 would be 12s * 1024 ≈ 3.4h; the 5-minute cap keeps the heal alive.
  assert.strictEqual(R.codexReconcileAction({ now: 100000 + 5 * 60 * 1000 - 1, lastReflowAt: 100000, cooldownMs: 12000, failStreak: 10, maxCooldownMs: 5 * 60 * 1000 }), 'skip');
  assert.strictEqual(R.codexReconcileAction({ now: 100000 + 5 * 60 * 1000, lastReflowAt: 100000, cooldownMs: 12000, failStreak: 10, maxCooldownMs: 5 * 60 * 1000 }), 'reflow');
});
test('codexReconcileAction: failStreak 0 / omitted is byte-identical to the legacy behavior', () => {
  const R = loadReconciler();
  assert.strictEqual(R.codexReconcileAction({ now: 111999, lastReflowAt: 100000, cooldownMs: 12000, failStreak: 0, maxCooldownMs: 5 * 60 * 1000 }), 'skip');
  assert.strictEqual(R.codexReconcileAction({ now: 112000, lastReflowAt: 100000, cooldownMs: 12000, failStreak: 0, maxCooldownMs: 5 * 60 * 1000 }), 'reflow');
});

test('seqLess: lifecycle bump counts as behind even with more bytes', () => {
  const R = loadReconciler();
  assert.strictEqual(R.seqLess('999:0', '1:1'), true);  // older lifecycle = behind
  assert.strictEqual(R.seqLess('5:2', '9:2'), true);
  assert.strictEqual(R.seqLess('9:2', '9:2'), false);
});

// --- Flash-loop detection (classifyChurn) ---
// The caller records a timestamp each time it sends a NON-converging plain reconcile
// (no localSeq progress, still diverged) and clears the list on an 'ok' verdict. When
// enough pile up inside the window, the session is flashing and the caller breaks the
// loop + escalates to a forced redraw-reflow instead of reconciling forever.
test('classifyChurn: below threshold -> not flashing', () => {
  const R = loadReconciler();
  const out = R.classifyChurn([100000, 104000], { now: 104000, windowMs: 15000, threshold: 3 });
  assert.strictEqual(out.flashing, false);
  assert.strictEqual(out.count, 2);
  assert.strictEqual(out.windowMs, 15000);
});
test('classifyChurn: >= threshold within window -> flashing', () => {
  const R = loadReconciler();
  // Three reconciles ~4s apart (the in-flight debounce spacing) within 15s.
  const out = R.classifyChurn([100000, 104000, 108000], { now: 108000, windowMs: 15000, threshold: 3 });
  assert.strictEqual(out.flashing, true);
  assert.strictEqual(out.count, 3);
});
test('classifyChurn: stale events outside the window do not count', () => {
  const R = loadReconciler();
  // Two old events (>15s ago) + one recent -> only 1 in window -> not flashing.
  const out = R.classifyChurn([100000, 104000, 130000], { now: 130000, windowMs: 15000, threshold: 3 });
  assert.strictEqual(out.count, 1);
  assert.strictEqual(out.flashing, false);
});
test('classifyChurn: empty history -> not flashing (healthy/just-reset session)', () => {
  const R = loadReconciler();
  const out = R.classifyChurn([], { now: 100000, windowMs: 15000, threshold: 3 });
  assert.strictEqual(out.flashing, false);
  assert.strictEqual(out.count, 0);
});
test('classifyChurn: defaults (15s window, threshold 3) when omitted', () => {
  const R = loadReconciler();
  assert.strictEqual(R.classifyChurn([1000, 5000, 9000], { now: 9000 }).flashing, true);
  assert.strictEqual(R.classifyChurn([1000, 5000], { now: 5000 }).flashing, false);
});

// --- Flash-heal break policy (flashHealAction) ---
// On Claude a forced redraw-reflow re-emits the transcript into the main scrollback
// ("duplicate scrollback / sudden flash" on an idle session). A benign Claude flash loop
// (no garble) is an unconvergeable serializer-artifact divergence, so we must NOT redraw.
test('flashHealAction: Claude flash loop with NO garble -> give-up (no destructive redraw)', () => {
  const R = loadReconciler();
  assert.strictEqual(R.flashHealAction({ provider: 'claude', hasGarble: false }), 'give-up');
});
test('flashHealAction: Claude flash loop WITH real garble -> redraw (legit recovery preserved)', () => {
  const R = loadReconciler();
  assert.strictEqual(R.flashHealAction({ provider: 'claude', hasGarble: true }), 'redraw');
});
test('flashHealAction: non-Claude provider always redraws (garble-irrelevant)', () => {
  const R = loadReconciler();
  assert.strictEqual(R.flashHealAction({ provider: 'other', hasGarble: false }), 'redraw');
  assert.strictEqual(R.flashHealAction({ provider: 'cursor', hasGarble: false }), 'redraw');
});
test('flashHealAction: missing/garbage opts default to a safe redraw, not a silent give-up', () => {
  const R = loadReconciler();
  assert.strictEqual(R.flashHealAction({}), 'redraw');
  assert.strictEqual(R.flashHealAction(), 'redraw');
});
