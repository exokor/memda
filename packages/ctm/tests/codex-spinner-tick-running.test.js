'use strict';
// Codex spinner-tick busy renewal + rollout-growth running evidence.
//
// Codex's TUI (ratatui) repaints the "Working (Ns • esc to interrupt)" spinner with cell-level
// diffing: after the line is on screen, each per-second tick re-emits ONLY the changed digit
// cells, never the busy LETTERS. The text-based busy detector misses those ticks, so a
// genuinely-working session would idle after the 15s hold. The server seeds a live-spinner window
// from a real "Working"
// line, then renews busy evidence on subsequent digit ticks while the window is fresh. Rollout
// growth (a still-growing rollout JSONL) is independent ledger evidence. These pin both against the REAL codex detector.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const codexDetector = require('../workers/state-detectors/codex.js');


function load(name, sandbox) {
  const ctx = Object.assign({ console, process: { env: {} } }, sandbox || {});
  vm.runInNewContext(extractFunctionSource(server, name, { kind: 'function' }).text + `\nthis._fn = ${name};`, ctx);
  return ctx._fn;
}

// Synthetic codex ANSI frames, invented for this test — not a real capture.
const WORKING = '\x1b[2K\x1b[?2026h\x1b[23;2HWorking (10m 28s • esc to interrupt)\x1b[?2026l';
const TICK = '\x1b[?2026h\x1b[23;2H9\x1b[?2026l';            // digit-only diff repaint
const FINISHED = '› Find and fix a bug\ngpt-x xhigh · ~/src/project';

// A resume/attach repaint: codex redraws the WHOLE viewport, so the previous
// turn's "Working …" line comes back as ordinary transcript history — in the
// same frame as the idle composer and the model footer. Nothing here is live.
const HISTORY_REPAINT = '\x1b[1;1H• You have 1 usage limit reset available. Run /usage to use one.\r\n'
  + '\x1b[2;1H⚠ Falling back from WebSockets to HTTPS transport.\r\n'
  + '\x1b[3;1H• Working (47s • esc to interrupt)\r\n'
  + '\x1b[5;1H› Improve documentation in @filename\r\n'
  + '\x1b[6;1Hgpt-x medium · ~/src/app';

// Sanity: the real detector classifies these exactly as the fix assumes.
test('detector: WORKING seeds, TICK is a spinner tick (not busy/active), FINISHED is done', () => {
  assert.strictEqual(codexDetector.detectActivelyGenerating(WORKING), true);
  assert.strictEqual(codexDetector.isCodexSpinnerTickChunk(TICK), true);
  assert.strictEqual(codexDetector.isActiveChunk(TICK), false);   // unchanged: ticks aren't "active"
  assert.strictEqual(codexDetector.isBusyStatusChunk(TICK), false); // unchanged: ticks aren't "busy"
  assert.strictEqual(codexDetector.detectActivelyGenerating(TICK), false);
  assert.strictEqual(codexDetector.detectTurnFinished(FINISHED), true);
  assert.strictEqual(codexDetector.isCodexSpinnerTickChunk(FINISHED), false);
});

test('detector: only the SHAPE separates a live busy paint from a repainted history line', () => {
  // Both frames contain a "Working … esc to interrupt" line, so the whole-frame
  // text matcher cannot tell them apart — this is why seeding on
  // detectActivelyGenerating alone read stale history as live work.
  assert.strictEqual(codexDetector.detectActivelyGenerating(WORKING), true);
  assert.strictEqual(codexDetector.detectActivelyGenerating(HISTORY_REPAINT), true);
  // The status-redraw shape gate (small + cursor-addressed) does separate them.
  assert.strictEqual(codexDetector.isBusyStatusChunk(WORKING), true);
  assert.strictEqual(codexDetector.isBusyStatusChunk(HISTORY_REPAINT), false);
  // And the repaint carries no turn-finished/idle signal that could clear a
  // window either: the busy line suppresses both, so it is inert, not idle.
  assert.strictEqual(codexDetector.detectTurnFinished(HISTORY_REPAINT), false);
  assert.strictEqual(codexDetector.isCodexIdlePromptRedraw(HISTORY_REPAINT), false);
});

function loadMark(markCalls, flagOn = true) {
  return load('_markCodexSpinnerEvidence', {
    getStateDetector: () => codexDetector,
    _providerIdFromCmd: () => 'codex',
    _markProviderBusyStatusEvidence: (sid, session, at, source) => {
      session._lastBusyStatusAt = at;
      session._lastBusyStatusSource = source;
      markCalls.push({ sid, at, source });
    },
    CTM_CODEX_SPINNER_TICK_RUNNING: flagOn,
    CODEX_SPINNER_TICK_HOLD_MS: 30000,
  });
}

test('_markCodexSpinnerEvidence: a genuine Working line SEEDS the window (no busy mark yet)', () => {
  const calls = [];
  const mark = loadMark(calls);
  const s = { _providerId: 'codex' };
  mark('sid', s, WORKING, 1000);
  assert.strictEqual(s._codexSpinnerAliveAt, 1000);
  assert.strictEqual(calls.length, 0); // seeding doesn't itself renew (the normal busy path does)
});

test('_markCodexSpinnerEvidence: a digit TICK within the window renews busy evidence', () => {
  const calls = [];
  const mark = loadMark(calls);
  const s = { _providerId: 'codex' };
  mark('sid', s, WORKING, 1000);       // seed
  mark('sid', s, TICK, 6000);          // tick 5s later (within 30s)
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].source, 'pty-codex-spinner-tick');
  assert.strictEqual(s._lastBusyStatusAt, 6000); // status-authority gate refreshed
  assert.strictEqual(s._codexSpinnerAliveAt, 6000); // window slides forward → self-sustaining
});

test('_markCodexSpinnerEvidence: a TICK with NO prior seed is ignored (idle chrome cannot bootstrap)', () => {
  const calls = [];
  const mark = loadMark(calls);
  const s = { _providerId: 'codex' };
  mark('sid', s, TICK, 5000);
  assert.strictEqual(calls.length, 0);
  assert.ok(!s._codexSpinnerAliveAt);
});

test('_markCodexSpinnerEvidence: a TICK after the window lapses does not renew', () => {
  const calls = [];
  const mark = loadMark(calls);
  const s = { _providerId: 'codex' };
  mark('sid', s, WORKING, 1000);       // seed
  mark('sid', s, TICK, 1000 + 31000);  // 31s later — past the 30s hold
  assert.strictEqual(calls.length, 0);
});

test('_markCodexSpinnerEvidence: a turn-finished frame clears the window at once (snappy idle)', () => {
  const calls = [];
  const mark = loadMark(calls);
  const s = { _providerId: 'codex' };
  mark('sid', s, WORKING, 1000);
  assert.strictEqual(s._codexSpinnerAliveAt, 1000);
  mark('sid', s, FINISHED, 2000);
  assert.strictEqual(s._codexSpinnerAliveAt, 0);
  // A tick after the clear no longer renews.
  mark('sid', s, TICK, 2500);
  assert.strictEqual(calls.length, 0);
});

test('_markCodexSpinnerEvidence: a resume/attach repaint of a HISTORICAL Working line never seeds', () => {
  // A reattached codex session's resume repaint carried the previous turn's
  // "Working (47s • esc to interrupt)" line back onto the screen. Seeding on the
  // whole-frame text match treated that history as a live spinner, every
  // following digit tick renewed it, and the status bus stayed 'busy' on an
  // idle terminal. (Before this fix, this busy stamp could also drive a submission
  // refusal; that wiring is gone entirely — busy is never a refusal now
  // — but the spinner-tick evidence itself is still wrong on a resume repaint
  // and must not renew.)
  const calls = [];
  const mark = loadMark(calls);
  const s = { _providerId: 'codex' };
  mark('sid', s, HISTORY_REPAINT, 1000);
  assert.ok(!s._codexSpinnerAliveAt, 'a whole-viewport repaint must not seed the live-spinner window');
  // With no seed, the ticks that follow the repaint cannot manufacture busy.
  mark('sid', s, TICK, 2000);
  mark('sid', s, TICK, 3000);
  assert.strictEqual(calls.length, 0);
  assert.ok(!s._lastBusyStatusAt);
});

test('_markCodexSpinnerEvidence: a live status paint still seeds after a history repaint', () => {
  // The guard must not strand a session that really starts working right after
  // a repaint — the next live status paint seeds normally.
  const calls = [];
  const mark = loadMark(calls);
  const s = { _providerId: 'codex' };
  mark('sid', s, HISTORY_REPAINT, 1000);
  mark('sid', s, WORKING, 2000);
  assert.strictEqual(s._codexSpinnerAliveAt, 2000);
  mark('sid', s, TICK, 3000);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].source, 'pty-codex-spinner-tick');
});

test('_markCodexSpinnerEvidence: flag OFF ⇒ complete no-op', () => {
  const calls = [];
  const mark = loadMark(calls, false);
  const s = { _providerId: 'codex' };
  mark('sid', s, WORKING, 1000);
  mark('sid', s, TICK, 2000);
  assert.strictEqual(calls.length, 0);
  assert.ok(!s._codexSpinnerAliveAt);
});

// ---- rollout-growth backstop (rewritten for status truth) ----
// The polling `_codexRolloutActive` hold (a 20 s "still growing" flag read by the legacy spine) is deleted. Rollout
// growth is now ledger evidence: _refreshHeartbeatTokenFileInfo records AGENT_TRANSCRIPT_GROWTH {source:'codex-rollout'}
// when the rollout size grows past its first-sighting baseline, and the ledger's lease turns it into `running`.

test('codex rollout growth is recorded as ledger evidence, baselined on first sighting (source pin)', () => {
  assert.doesNotMatch(server, /_codexRolloutActive|CTM_CODEX_ROLLOUT_ACTIVE_RUNNING|CODEX_ROLLOUT_ACTIVE_HOLD_MS/);
  const from = server.indexOf('async function _refreshHeartbeatTokenFileInfo');
  assert.ok(from > 0);
  const src = server.slice(from, server.indexOf('\nasync function _latestContextTruthBatchOffThread', from));
  assert.match(src, /const prevSize = session\._codexRolloutLedgerSize;/);
  assert.match(src, /_observeCodexRollout\(session, rolloutPath, prevSize, rolloutInfo\.size, observedAt\)/);
  const runtime = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-status-runtime.js'), 'utf8');
  assert.match(runtime, /typeof prevSize === 'number' && size > prevSize/);
  assert.match(runtime, /recordEvidence\(session, EVIDENCE\.AGENT_TRANSCRIPT_GROWTH, at, 'codex-rollout'\)/);
});

test('a codex ledger that sees rollout growth reads running (probable:codex-rollout), and a flat rollout never does', () => {
  const { SessionStatusLedger, EVIDENCE } = require('../lib/session-status-ledger');
  const l = new SessionStatusLedger({ sessionId: 'sid', providerId: 'codex', now: 0 });
  l.record(EVIDENCE.AGENT_TURN_END, { at: 1000, source: 'notify' });
  assert.strictEqual(l.verdict(5000).status, 'idle');
  l.record(EVIDENCE.AGENT_TRANSCRIPT_GROWTH, { at: 6000, source: 'codex-rollout' });
  const v = l.verdict(7000);
  assert.strictEqual(v.status, 'running');
  assert.strictEqual(v.reason, 'probable:codex-rollout');
  assert.strictEqual(l.verdict(6000 + 15001).status, 'idle', 'no further growth: the lease lapses');
});
