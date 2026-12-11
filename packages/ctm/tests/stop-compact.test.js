'use strict';

// @test-inputs: ../lib/stop-compact.js

// The stop-compact decision. Tier: unit — lib/stop-compact.js opens no db, reads no clock of its
// own and needs no server, so every test injects readers and an invented session id. No port, no PTY,
// no real session id or 8-hex prefix from live data. (One test writes the gate flag scoped to itself;
// no module-top-level env write.)
//
// The gain gate: a compaction fires only when it frees enough context to be worth it.
// The gate is ON by default in source, so the pre-existing tests run with it ON — which is exactly what
// proves the gate only turns a fire it should not have fired into a skip.

const assert = require('node:assert/strict');
const test = require('node:test');

const stopCompact = require('../lib/stop-compact');

const { STOP_COMPACT } = stopCompact;
const SKIP_REASONS = stopCompact.SKIP_REASONS;

// ── invented fixtures (never a live id) ──────────────────────────────────────────────────────────

const NOW = 1780000000000; // an invented wall clock
const SESSION = 'sess-invented-1';
const CLAUDE_TL = 'sess-invented-tl';
const CODEX_TL = 'sess-invented-codex-tl';

/** An eligible view: a Claude TL lane, 210k ctx, idle 31 min, nothing running, nobody looking. */
function eligibleView(overrides = {}) {
  return {
    sessionId: SESSION,
    agent: 'claude',
    class: 'tl',
    laneSlug: 'invented-lane',
    laneTicketId: 'T-INVENTED',
    openWaits: [],
    ctx: 210000,
    lastCallAtMs: NOW - 1860000, // 31 min
    lastCompactionAtMs: 0,
    verdict: { status: 'idle', reason: 'idle:hook-stop', turnOpen: false },
    providerTurnOpen: false,
    ownerHold: false,
    draftOpen: false,
    isActiveTab: false,
    lastFocusedAt: 0,
    hasBackgroundShell: false,
    ...overrides,
  };
}

/** The readers runStopCompact asks, with every call recorded. */
function fakeDeps({ view = eligibleView(), verdict, ownerHold = false, draftOpen = false, reading, compaction = null, enabled = true } = {}) {
  const calls = { view: [], verdict: [], hold: [], draft: [], ctx: [], compaction: [], submit: [], diagnostics: [] };
  return {
    calls,
    deps: {
      enabled,
      now: () => NOW,
      viewOf: (id) => { calls.view.push(id); return view; },
      verdictOf: (id) => { calls.verdict.push(id); return verdict === undefined ? (view && view.verdict) : verdict; },
      ownerHoldOf: (id) => { calls.hold.push(id); return ownerHold; },
      draftOpen: (id) => { calls.draft.push(id); return draftOpen; },
      // The default reading is what park-wiring's `ctxOf` returns when the ledger answers:
      // the amount, the call time, the window and where the reading came from.
      ctxOf: (id) => {
        calls.ctx.push(id);
        return reading === undefined
          ? { ctx: view.ctx, lastCallAtMs: view.lastCallAtMs, window: view.windowTokens || 0, source: 'ledger' }
          : reading;
      },
      lastCompactionOf: (id) => { calls.compaction.push(id); return compaction; },
      submitPrompt: (args) => { calls.submit.push(args); return Promise.resolve({ ok: true }); },
      recordDiagnostic: (id, event, fields) => { calls.diagnostics.push({ id, event, fields }); },
    },
  };
}

test.beforeEach(() => stopCompact._resetForTests());

const decide = (view, deps = {}) => stopCompact.decideStopCompact(view, { now: NOW, enabled: true, ...deps });

// ── each gate term has its own test ─────────────────────────────────────────────────────

test('an eligible EM fires and a TL lane fires', () => {
  const em = decide(eligibleView({ class: 'em', programLabel: 'sa-invented' }));
  assert.equal(em.action, 'compact');
  assert.match(em.text, /^\/compact Focus: program sa-invented;/);
  const tl = decide(eligibleView());
  assert.equal(tl.action, 'compact');
  assert.match(tl.text, /^\/compact Focus: lane invented-lane \(T-INVENTED\);/);
});

test('a worker and an ended lane never fire; an unknown class skips as class-unknown', () => {
  assert.deepEqual(decide(eligibleView({ classReason: 'worker' })), { action: 'skip', reason: 'worker' });
  assert.deepEqual(decide(eligibleView({ classReason: 'ended-lane' })), { action: 'skip', reason: 'ended-lane' });
  // The three non-owner "no class" cases — unreadable
  // program store, malformed membership, missing lane — report `class-unknown`, NOT `owner-tab`.
  assert.deepEqual(decide(eligibleView({ classReason: 'class-unknown' })), { action: 'skip', reason: 'class-unknown' });
  // An absent class is `class-unknown` too (never a fire). An owner tab is now `class: 'owner'` and
  // IS eligible — covered by the owner-tab tests below.
  assert.deepEqual(decide(eligibleView({ class: null })), { action: 'skip', reason: 'class-unknown' });
});

test('a final-review WORKER is never compacted — even at the floor with no guard firing', async () => {
  // The warm final reviewer is a
  // delegated worker, and compaction is the class rule's `worker` skip — the reviewer's provider transcript is the
  // cache the warm re-review re-reads, so nothing here may ever fire on it. The rule is unchanged; this
  // pins it for the review profile (the session shape the final-review door launches).
  const reviewer = eligibleView({ classReason: 'worker', class: null, workerProfile: 'review' });
  assert.deepEqual(decide(reviewer), { action: 'skip', reason: 'worker' });
  // And the workspace path stays silent: no /compact prompt and no fire telemetry.
  const { deps, calls } = fakeDeps({ view: reviewer });
  assert.equal(await stopCompact.runStopCompact(reviewer.sessionId, deps), 'skipped');
  assert.equal(calls.submit.length, 0, 'a reviewer is never sent a /compact prompt');
  assert.equal(calls.diagnostics.filter((entry) => entry.event === 'stop-compact').length, 0, 'and never reports a fire');
});

// ── an owner tab is compacted by the SAME rule ─────────
//
// A session with no program membership is the
// owner's own tab and stops being a skip — it fires the SAME floor, the SAME idle band (per agent)
// and every guard an EM/TL already passes.

const OWNER_VIEW = (overrides = {}) => eligibleView({ class: 'owner', ...overrides });
const EM_VIEW = (overrides = {}) => eligibleView({ class: 'em', programLabel: 'sa-invented', ...overrides });
const reasonOf = (view) => decide(view).reason;

test('an owner tab at the floor, idle 31 min, no guard fires with the owner focus line', () => {
  const decision = decide(OWNER_VIEW());
  assert.equal(decision.action, 'compact');
  assert.equal(decision.class, 'owner');
  assert.match(
    decision.text,
    /^\/compact Focus: keep the current task and its state, the owner's latest instructions, open questions, decisions made, the files being changed, and the documents, tickets and URLs created or edited \(with their ids\)\.$/,
  );
  assert.ok(decision.text.length <= STOP_COMPACT.FOCUS_MAX_CHARS, `owner focus line was ${decision.text.length} chars`);
  // Codex still takes the bare form; only Claude gets the focus line.
  assert.equal(decide(OWNER_VIEW({ agent: 'codex' })).text, '/compact');
});

test('every guard skips an owner tab with the SAME reason an EM gets', () => {
  const callAt = NOW - 1860000;
  const cases = [
    ['draft-open', { draftOpen: true }, 'draft-open'],
    ['owner-hold', { ownerHold: true }, 'owner-hold'],
    ['turn-open', { verdict: { status: 'running', reason: 'turn:submit', turnOpen: true } }, 'turn-open'],
    ['provider-turn-open', { providerTurnOpen: true }, 'provider-turn-open'],
    ['not-idle', { verdict: { status: 'needs_you', reason: 'waiting:permission', turnOpen: false } }, 'not-idle'],
    ['active-tab', { isActiveTab: true }, 'active-tab'],
    ['recent-focus', { lastFocusedAt: NOW - 1000 }, 'recent-focus'],
    ['agent-unsupported', { agent: 'gemini' }, 'agent-unsupported'],
    ['below-threshold', { ctx: STOP_COMPACT.MIN_CONTEXT_TOKENS - 1 }, 'below-threshold'],
    ['too-soon', { lastCallAtMs: NOW - STOP_COMPACT.MIN_IDLE_MS + 1 }, 'too-soon'],
    ['too-late', { lastCallAtMs: NOW - STOP_COMPACT.MAX_IDLE_MS }, 'too-late'],
    ['already-compacted', { lastCallAtMs: callAt, lastCompactionAtMs: callAt + 60000 }, 'already-compacted'],
  ];
  for (const [name, overrides, reason] of cases) {
    assert.equal(reasonOf(OWNER_VIEW(overrides)), reason, `owner tab: ${name}`);
    assert.equal(reasonOf(EM_VIEW(overrides)), reason, `EM (same guard): ${name}`);
  }
  // The warm band is inclusive/exclusive exactly as for EM/TL: 30 min fires, 50 min does not.
  assert.equal(decide(OWNER_VIEW({ lastCallAtMs: NOW - STOP_COMPACT.MIN_IDLE_MS })).action, 'compact');
  assert.deepEqual(decide(OWNER_VIEW({ lastCallAtMs: NOW - STOP_COMPACT.MAX_IDLE_MS })), { action: 'skip', reason: 'too-late' });
});

test('a fire reports class: owner in the stop-compact telemetry row', async () => {
  const { deps, calls } = fakeDeps({ view: OWNER_VIEW() });
  // This test is about the owner CLASS row, not the gain gate, so the gate is off here.
  deps.gainGate = false;
  assert.equal(await stopCompact.runStopCompact('sess-invented-owner', deps), 'compacted');
  const fired = calls.diagnostics.filter((entry) => entry.event === 'stop-compact');
  assert.equal(fired.length, 1);
  assert.equal(fired[0].fields.class, 'owner');
  assert.deepEqual(Object.keys(fired[0].fields).sort(),
    ['agent', 'bg_count', 'class', 'ctx', 'ctx_source', 'idle_ms', 'mode', 'threshold', 'window']);
});

test('the verdict must be idle and providerTurnView() must be null', () => {
  assert.deepEqual(decide(eligibleView({ providerTurnOpen: true })), { action: 'skip', reason: 'provider-turn-open' });
  assert.deepEqual(decide(eligibleView({ verdict: { status: 'running', reason: 'turn:submit', turnOpen: true } })), { action: 'skip', reason: 'turn-open' });
  assert.deepEqual(decide(eligibleView({ verdict: { status: 'running', reason: 'turn:submit', turnOpen: false } })), { action: 'skip', reason: 'not-idle' });
  assert.deepEqual(decide(eligibleView({ verdict: { status: 'needs_you', reason: 'waiting:permission', turnOpen: false } })), { action: 'skip', reason: 'not-idle' });
  assert.deepEqual(decide(eligibleView({ verdict: { status: 'unknown', reason: 'unknown:no-close-evidence' } })), { action: 'skip', reason: 'not-idle' });
  // An unreadable verdict is never read as idle.
  assert.deepEqual(decide(eligibleView({ verdict: null })), { action: 'skip', reason: 'not-idle' });
});

// ── never fires cold (the boundaries are tests, not comments) ──────────────────────

test('the warm band is [1,800,000, 3,000,000) ms', () => {
  assert.deepEqual(decide(eligibleView({ lastCallAtMs: NOW - 1799999 })), { action: 'skip', reason: 'too-soon' });
  assert.equal(decide(eligibleView({ lastCallAtMs: NOW - 1800000 })).action, 'compact'); // the first millisecond that fires
  assert.equal(decide(eligibleView({ lastCallAtMs: NOW - 2999999 })).action, 'compact'); // the last millisecond that fires
  assert.deepEqual(decide(eligibleView({ lastCallAtMs: NOW - 3000000 })), { action: 'skip', reason: 'too-late' });
  assert.deepEqual(decide(eligibleView({ lastCallAtMs: NOW - 5400000 })), { action: 'skip', reason: 'too-late' });
  // A missing reading is never a fire.
  assert.deepEqual(decide(eligibleView({ lastCallAtMs: 0 })), { action: 'skip', reason: 'unreadable' });
  assert.deepEqual(decide(eligibleView({ lastCallAtMs: null })), { action: 'skip', reason: 'unreadable' });
});

test('Codex fires from 10 min, Claude still skips at 29 min', () => {
  const codex = (overrides) => eligibleView({ agent: 'codex', ...overrides });
  assert.deepEqual(decide(codex({ lastCallAtMs: NOW - 599999 })), { action: 'skip', reason: 'too-soon' });
  assert.equal(decide(codex({ lastCallAtMs: NOW - 600000 })).action, 'compact'); // the first millisecond that fires
  assert.equal(decide(codex({ lastCallAtMs: NOW - 600000 })).idleMs, 600000);
  assert.equal(decide(codex({ lastCallAtMs: NOW - 2999999 })).action, 'compact');
  assert.deepEqual(decide(codex({ lastCallAtMs: NOW - 3000000 })), { action: 'skip', reason: 'too-late' });
  // The alias the wiring reports normalizes to the family before the floor is chosen.
  assert.equal(decide(eligibleView({ agent: 'codex-cli', lastCallAtMs: NOW - 600000 })).action, 'compact');
  // Claude is untouched: 29 min is still too soon, 30 min is still the first fire.
  assert.deepEqual(decide(eligibleView({ lastCallAtMs: NOW - 1740000 })), { action: 'skip', reason: 'too-soon' });
  assert.equal(decide(eligibleView({ lastCallAtMs: NOW - 1800000 })).action, 'compact');
  assert.equal(STOP_COMPACT.CODEX_MIN_IDLE_MS, 600000);
  assert.equal(STOP_COMPACT.MIN_IDLE_MS, 1800000);
  // The pre-gate pins the AGENT's own floor, so a Codex session idle 10 min is not filtered out of the
  // cheap half before the ledger reading is ever asked for.
  assert.equal(stopCompact.stopCompactPreGate(codex({ lastCallAtMs: NOW - 600000 }), { now: NOW, enabled: true }).action, 'compact');
  // This equivalence is about the pre-gate pinning the idle/ctx/compaction terms, not about the gain
  // gate (which pins floorCtx on one side and uses the prior on the other), so the gate is off here.
  assert.deepEqual(stopCompact.stopCompactPreGate(codex({ lastCallAtMs: NOW - 600000 }), { now: NOW, enabled: true, gainGate: false }),
    stopCompact.decideStopCompact(codex({ lastCallAtMs: NOW - 600000, ctx: STOP_COMPACT.MIN_CONTEXT_TOKENS, lastCompactionAtMs: 0 }),
      { now: NOW, enabled: true, gainGate: false }));
});

test('runStopCompact fires a Codex lane at 10 min idle', async () => {
  const view = eligibleView({ agent: 'codex-cli', class: 'tl', lastCallAtMs: NOW - 600000 });
  const { deps, calls } = fakeDeps({ view });
  assert.equal(await stopCompact.runStopCompact(CODEX_TL, deps), 'compacted');
  assert.deepEqual(calls.submit.map((entry) => entry.text), ['/compact']);
  assert.equal(calls.diagnostics.find((entry) => entry.event === 'stop-compact').fields.idle_ms, 600000);
});

test('idle_ms is reported as now − last model call', () => {
  const decision = decide(eligibleView({ lastCallAtMs: NOW - 1860000 }));
  assert.equal(decision.idleMs, 1860000);
});

// ── never type into a session the owner is using (the drift.js:130-135 raw-view shape) ───

test('owner hold, open draft, active tab and recent focus all refuse', () => {
  assert.deepEqual(decide(eligibleView({ ownerHold: true })), { action: 'skip', reason: 'owner-hold' });
  assert.deepEqual(decide(eligibleView({ draftOpen: true })), { action: 'skip', reason: 'draft-open' });
  assert.deepEqual(decide(eligibleView({ isActiveTab: true })), { action: 'skip', reason: 'active-tab' });
  assert.deepEqual(decide(eligibleView({ lastFocusedAt: NOW - 1000 })), { action: 'skip', reason: 'recent-focus' });
  assert.deepEqual(decide(eligibleView({ lastFocusedAt: NOW - STOP_COMPACT.RECENT_FOCUS_MS + 1 })), { action: 'skip', reason: 'recent-focus' });
  // Exactly at the floor is not "recent" any more (drift.js uses `> now - floor`).
  assert.equal(decide(eligibleView({ lastFocusedAt: NOW - STOP_COMPACT.RECENT_FOCUS_MS })).action, 'compact');
  assert.equal(decide(eligibleView({ lastFocusedAt: 0 })).action, 'compact');
});

// ── the 120k threshold ──────────────────────────────────────────────────────────────────

test('ctx 119,999 skips and 120,000 fires', () => {
  assert.deepEqual(decide(eligibleView({ ctx: 119999 })), { action: 'skip', reason: 'below-threshold' });
  assert.equal(decide(eligibleView({ ctx: 120000 })).action, 'compact');
  assert.deepEqual(decide(eligibleView({ ctx: NaN })), { action: 'skip', reason: 'below-threshold' });
});

// ── a live background shell does NOT block (the owner's case 2) ─────────────────────────

test('a session with a live background shell and everything else eligible FIRES', () => {
  const idle = decide(eligibleView({ hasBackgroundShell: true, backgroundCount: 2 }));
  assert.equal(idle.action, 'compact');
  assert.equal(idle.bgCount, 2);
  // The ledger reports declared background work as `running`/`background:<type>` — the
  // owner's case 2 is exactly this shape, and it must still fire.
  const backgroundRunning = decide(eligibleView({
    hasBackgroundShell: true,
    verdict: { status: 'running', reason: 'background:terminal', turnOpen: false },
  }));
  assert.equal(backgroundRunning.action, 'compact');
  // A running TURN with the same background set still refuses.
  const turnRunning = decide(eligibleView({
    hasBackgroundShell: true,
    verdict: { status: 'running', reason: 'turn:submit', turnOpen: true },
  }));
  assert.deepEqual(turnRunning, { action: 'skip', reason: 'turn-open' });
});

// ── already compacted after the last call ───────────────────────────────────────────────

test('a compaction recorded after the last call skips with already-compacted', () => {
  const lastCallAtMs = NOW - 1860000;
  // The skip row also carries the observed floor and its source.
  assert.deepEqual(
    decide(eligibleView({ lastCallAtMs, lastCompactionAtMs: lastCallAtMs + 60000 })),
    { action: 'skip', reason: 'already-compacted', floor: 210000, floorSource: 'observed-compaction' },
  );
  // A compaction BEFORE the last model call does not count — the context has grown since.
  assert.equal(decide(eligibleView({ lastCallAtMs, lastCompactionAtMs: lastCallAtMs - 60000 })).action, 'compact');
});

// ── agent-agnostic (Claude focus line, Codex bare, unknown skipped) ─────────────────────

test('a Codex EM and a Codex TL lane at 210k/31min fire with a bare /compact', () => {
  const em = decide(eligibleView({ agent: 'codex', class: 'em', programLabel: 'sa-invented' }));
  assert.equal(em.action, 'compact');
  assert.equal(em.text, '/compact');
  const tl = decide(eligibleView({ agent: 'codex', class: 'tl' }));
  assert.equal(tl.action, 'compact');
  assert.equal(tl.text, '/compact');
});

test('a Claude TL lane fires with a focus line of at most 400 chars', () => {
  const decision = decide(eligibleView({ agent: 'claude', class: 'tl' }));
  assert.equal(decision.action, 'compact');
  assert.notEqual(decision.text, '/compact');
  assert.match(decision.text, /^\/compact Focus: /);
  assert.ok(decision.text.length <= STOP_COMPACT.FOCUS_MAX_CHARS, `focus line was ${decision.text.length} chars`);
});

test('an unsupported agent skips with agent-unsupported', () => {
  for (const agent of ['gemini', 'opencode', 'cursor', 'shell', '', null, undefined]) {
    assert.deepEqual(decide(eligibleView({ agent })), { action: 'skip', reason: 'agent-unsupported' });
  }
  // The aliases the repo actually uses normalize to their family.
  assert.equal(stopCompact.normalizeStopCompactAgent('claude-code'), 'claude');
  assert.equal(stopCompact.normalizeStopCompactAgent('codex-cli'), 'codex');
  assert.equal(stopCompact.normalizeStopCompactAgent('Claude'), 'claude');
});

// ── telemetry, aggregates only ──────────────────────────────────────────────────────────

test('a fire reports agent/class/ctx/idle_ms/bg_count and never prompt or transcript text', async () => {
  const { deps, calls } = fakeDeps({ view: eligibleView({ hasBackgroundShell: true }) });
  // This test is about the aggregate telemetry row, not the gain gate, so the gate is off here.
  deps.gainGate = false;
  assert.equal(await stopCompact.runStopCompact(SESSION, deps), 'compacted');
  const events = calls.diagnostics.filter((entry) => entry.event === 'stop-compact');
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].fields, {
    agent: 'claude', class: 'tl', ctx: 210000, idle_ms: 1860000, bg_count: 1, mode: 'stop',
    // The reading's provenance and the two numbers the threshold used.
    ctx_source: 'ledger', threshold: 120000, window: 0,
  });
  const serialized = JSON.stringify(calls.diagnostics);
  assert.ok(!/compact Focus/i.test(serialized), 'telemetry must not carry the focus line');
  assert.ok(!/transcript/i.test(serialized));
});

test('a skip names an enumerated reason', async () => {
  const { deps, calls } = fakeDeps({ view: eligibleView({ ctx: 1000 }) });
  assert.equal(await stopCompact.runStopCompact(SESSION, deps), 'skipped');
  assert.deepEqual(calls.diagnostics, [{
    id: SESSION,
    event: 'stop-compact-skipped',
    // The refusal carries the three numbers behind it and the reading's source.
    fields: { reason: 'below-threshold', ctx: 1000, threshold: 120000, window: 0, ctx_source: 'ledger' },
  }]);
  for (const reason of calls.diagnostics.map((entry) => entry.fields.reason)) {
    assert.ok(SKIP_REASONS.includes(reason), `${reason} must be enumerated`);
  }
  assert.equal(calls.submit.length, 0);
});

test('one skip row per session per episode, not one per sweep', async () => {
  const { deps, calls } = fakeDeps({ view: eligibleView({ classReason: 'class-unknown' }) });
  for (let i = 0; i < 5; i += 1) assert.equal(await stopCompact.runStopCompact(SESSION, deps), 'skipped');
  assert.equal(calls.diagnostics.length, 1);
});

// ── the skip memo is per (session, reason, IDLE EPISODE) ─────────────────────────────────
//
// Measured: 111 `stop-compact-skipped` rows in 48 h, one session
// logging a skip reason 3× inside a single 86-min episode (the reason then was `owner-tab`, before
// an owner ruling made an owner tab eligible). The episode is the session's LAST MODEL CALL
// — the idle band's own clock — so a quiet session reports a reason once, a different reason in the same episode
// still reports, and only a NEW call may report the same reason again.

test('a repeated skip in one idle episode records nothing; a new model call may record', async () => {
  const callAt = NOW - 1860000;
  const view = () => eligibleView({ classReason: 'class-unknown', lastCallAtMs: callAt });
  const first = fakeDeps({ view: view() });
  for (let i = 0; i < 5; i += 1) assert.equal(await stopCompact.runStopCompact(SESSION, first.deps), 'skipped');
  assert.deepEqual(first.calls.diagnostics.map((entry) => entry.fields.reason), ['class-unknown'],
    'five sweeps, one episode, one row');

  // A different reason inside the SAME episode still records — the memo is per (session, reason).
  const otherReason = fakeDeps({ view: eligibleView({ verdict: null, lastCallAtMs: callAt }) });
  assert.equal(await stopCompact.runStopCompact(SESSION, otherReason.deps), 'skipped');
  assert.deepEqual(otherReason.calls.diagnostics.map((entry) => entry.fields.reason), ['not-idle']);

  // A NEW model call opens a new episode: the reason is reportable again.
  const nextEpisode = callAt + 60000;
  const later = fakeDeps({ view: eligibleView({ classReason: 'class-unknown', lastCallAtMs: nextEpisode, modelCallAtMs: nextEpisode }) });
  assert.equal(await stopCompact.runStopCompact(SESSION, later.deps), 'skipped');
  assert.deepEqual(later.calls.diagnostics.map((entry) => entry.fields.reason), ['class-unknown']);

  // …and inside that new episode it is a one-off again.
  const laterAgain = fakeDeps({ view: eligibleView({ classReason: 'class-unknown', lastCallAtMs: nextEpisode, modelCallAtMs: nextEpisode }) });
  assert.equal(await stopCompact.runStopCompact(SESSION, laterAgain.deps), 'skipped');
  assert.deepEqual(laterAgain.calls.diagnostics, []);
});

test('the skip memo is bounded by the sweep — a session a sweep did not see is dropped', async () => {
  const callAt = NOW - 1860000;
  const { deps } = fakeDeps({ view: eligibleView({ classReason: 'class-unknown', lastCallAtMs: callAt }) });
  assert.equal(await stopCompact.runStopCompact(SESSION, deps), 'skipped');

  // A sweep over a DIFFERENT session drops the entry for the one it did not enumerate.
  assert.deepEqual(await stopCompact.runStopCompactSweep({ ...deps, listSessions: () => ['sess-invented-other'] }),
    { asked: 1, compacted: [], skipped: 1, none: 0 });

  // The dropped session is recorded again on its next evaluation (its episode is unchanged).
  const again = fakeDeps({ view: eligibleView({ classReason: 'class-unknown', lastCallAtMs: callAt }) });
  assert.equal(await stopCompact.runStopCompact(SESSION, again.deps), 'skipped');
  assert.deepEqual(again.calls.diagnostics.map((entry) => entry.fields.reason), ['class-unknown']);
});

// ── the flag ────────────────────────────────────────────────────────────────────────────

test('the flag defaults ON in source and the decision reports flag-off', () => {
  assert.equal(stopCompact.STOP_COMPACT.FLAG, 'CTM_STOP_COMPACT');
  assert.equal(stopCompact.stopCompactEnabled(), true);
  assert.deepEqual(stopCompact.decideStopCompact(eligibleView(), { now: NOW, enabled: false }), { action: 'skip', reason: 'flag-off' });
});

test('enabled:false performs nothing and reports nothing', async () => {
  const { deps, calls } = fakeDeps({ enabled: false });
  assert.equal(await stopCompact.runStopCompact(SESSION, deps), 'none');
  assert.deepEqual(calls.submit, []);
  assert.deepEqual(calls.diagnostics, []);
  assert.deepEqual(await stopCompact.runStopCompactSweep({ enabled: false, listSessions: () => [SESSION] }), { asked: 0, compacted: [], skipped: 0, none: 0 });
});

test('the module sets no env and exports exactly the named constants', () => {
  const source = require('node:fs').readFileSync(require.resolve('../lib/stop-compact.js'), 'utf8');
  // Nothing here ever WRITES an env var (no window, no cache TTL, no *_COMPACT knob).
  assert.ok(!/process\.env(\s*\.\s*[A-Za-z_][A-Za-z0-9_]*)?\s*=[^=]/.test(source), 'stop-compact.js must never assign process.env');
  assert.deepEqual(Object.keys(STOP_COMPACT).sort(), [
    'CODEX_MIN_IDLE_MS', 'COMPACTION_CALL_TOLERANCE_MS', 'FLAG', 'FLOOR_DROP_MIN_PREV',
    'FLOOR_DROP_RATIO', 'FLOOR_PRIOR_TOKENS',
    'FLOOR_WINDOW_CALLS', 'FOCUS_MAX_CHARS', 'GAIN_FLAG', 'LAST_FIRE_LOOKBACK_HOURS', 'MAX_IDLE_MS',
    'MAX_MEMORY_ENTRIES', 'MESSAGE_ID_MAX_CHARS', 'MIN_CONTEXT_FRACTION', 'MIN_CONTEXT_TOKENS',
    'MIN_GAIN_TOKENS', 'MIN_IDLE_MS', 'MIN_REFIRE_MS', 'RECENT_FOCUS_MS', 'SWEEP_THROTTLE_MS',
  ]);
  // The gain-gate, observed-floor and already-compacted constants and their pinned values.
  assert.equal(STOP_COMPACT.MIN_GAIN_TOKENS, 40000);
  // The already-compacted whole-second tie tolerance, far below the idle band.
  assert.equal(STOP_COMPACT.COMPACTION_CALL_TOLERANCE_MS, 15000);
  assert.ok(STOP_COMPACT.COMPACTION_CALL_TOLERANCE_MS < STOP_COMPACT.CODEX_MIN_IDLE_MS);
  assert.deepEqual(STOP_COMPACT.FLOOR_PRIOR_TOKENS, { claude: 35000, codex: 75000 });
  assert.equal(STOP_COMPACT.FLOOR_WINDOW_CALLS, 64);
  assert.equal(STOP_COMPACT.FLOOR_DROP_MIN_PREV, 60000);
  assert.equal(STOP_COMPACT.FLOOR_DROP_RATIO, 0.85);
  assert.equal(STOP_COMPACT.GAIN_FLAG, 'CTM_STOP_COMPACT_GAIN_GATE');
  assert.equal(STOP_COMPACT.MIN_CONTEXT_TOKENS, 120000);
  assert.equal(STOP_COMPACT.MIN_IDLE_MS, 1800000);
  assert.equal(STOP_COMPACT.CODEX_MIN_IDLE_MS, 600000);
  assert.equal(STOP_COMPACT.MAX_IDLE_MS, 3000000);
  // The durable interval and the real-window share.
  assert.equal(STOP_COMPACT.MIN_CONTEXT_FRACTION, 0.25);
  assert.equal(STOP_COMPACT.MIN_REFIRE_MS, 3600000);
  // The interval must be longer than the band, or two fires fit in one warm-cache window.
  assert.ok(STOP_COMPACT.MIN_REFIRE_MS > STOP_COMPACT.MAX_IDLE_MS);
  assert.equal(STOP_COMPACT.LAST_FIRE_LOOKBACK_HOURS, 2);
  assert.ok(STOP_COMPACT.LAST_FIRE_LOOKBACK_HOURS * 3600000 >= STOP_COMPACT.MIN_REFIRE_MS);
});

// ── one per idle episode ────────────────────────────────────────────────────────────────

test('50 Stop deliveries for one prompt id produce exactly one submit', async () => {
  const { deps, calls } = fakeDeps();
  const outcomes = [];
  for (let i = 0; i < 50; i += 1) outcomes.push(await stopCompact.runStopCompact(SESSION, deps));
  assert.equal(calls.submit.length, 1);
  assert.equal(outcomes.filter((outcome) => outcome === 'compacted').length, 1);
  // The fire itself is now the guard — the second delivery is `already-compacted` (already-compacted on
  // the rule's own fire), so it is a SKIP, not the old `none`. The submit count is the invariant.
  assert.equal(outcomes.filter((outcome) => outcome === 'none').length, 0);
  assert.equal(outcomes.filter((outcome) => outcome === 'skipped').length, 49);
});

test('a later episode (a new last-call ts) may fire again', async () => {
  const first = fakeDeps();
  assert.equal(await stopCompact.runStopCompact(SESSION, first.deps), 'compacted');
  // A genuinely LATER episode: a new model call an hour AFTER the fire whose own idle is
  // inside the band, and a `now` more than MIN_REFIRE_MS past that fire.
  const laterCallAtMs = NOW + STOP_COMPACT.MIN_REFIRE_MS + 60000;
  const laterNow = laterCallAtMs + STOP_COMPACT.MIN_IDLE_MS + 60000;
  const later = fakeDeps({ view: eligibleView({ lastCallAtMs: laterCallAtMs }) });
  later.deps.now = () => laterNow;
  later.deps.ctxOf = () => ({ ctx: 210000, lastCallAtMs: laterCallAtMs, window: 0, source: 'ledger' });
  assert.equal(await stopCompact.runStopCompact(SESSION, later.deps), 'compacted');
  assert.equal(first.calls.submit.length, 1);
  assert.equal(later.calls.submit.length, 1);
});

test('a refused submit leaves no episode mark, so a later Stop can retry', async () => {
  const { deps } = fakeDeps();
  let attempts = 0;
  deps.submitPrompt = () => { attempts += 1; if (attempts === 1) return Promise.reject(new Error('refused')); return Promise.resolve({ ok: true }); };
  assert.equal(await stopCompact.runStopCompact(SESSION, deps), 'none');
  assert.equal(await stopCompact.runStopCompact(SESSION, deps), 'compacted');
  assert.equal(attempts, 2);
});

// ── the injection is the existing path ──────────────────────────────────────────────────

test('the submit carries a deterministic client message id derived from the last-call stamp', async () => {
  const lastCallAtMs = NOW - 1860000;
  const { deps, calls } = fakeDeps({ view: eligibleView({ lastCallAtMs }) });
  await stopCompact.runStopCompact(SESSION, deps);
  const first = calls.submit[0];
  assert.deepEqual(Object.keys(first).sort(), ['clientMessageId', 'sessionId', 'text']);
  assert.equal(first.sessionId, SESSION);
  assert.equal(first.clientMessageId, `stop-compact-${SESSION}-${lastCallAtMs}`);
  assert.equal(stopCompact.stopCompactClientMessageId(SESSION, lastCallAtMs), first.clientMessageId);
  assert.ok(first.clientMessageId.length <= STOP_COMPACT.MESSAGE_ID_MAX_CHARS);
});

test('an unreadable view never compacts and reports the enumerated reason', async () => {
  const { deps, calls } = fakeDeps();
  deps.viewOf = () => null;
  assert.equal(await stopCompact.runStopCompact(SESSION, deps), 'skipped');
  assert.deepEqual(calls.diagnostics, [{ id: SESSION, event: 'stop-compact-skipped', fields: { reason: 'unreadable' } }]);
  assert.equal(calls.submit.length, 0);
});

test('a throwing reader is a skip, never an exception into the hook', async () => {
  const { deps, calls } = fakeDeps();
  deps.verdictOf = () => { throw new Error('ledger unavailable'); };
  assert.equal(await stopCompact.runStopCompact(SESSION, deps), 'skipped');
  assert.equal(calls.submit.length, 0);
  assert.deepEqual(calls.diagnostics, [{ id: SESSION, event: 'stop-compact-skipped', fields: { reason: 'not-idle' } }]);
});

test('an unreadable owner hold or draft is read as SET (never as a licence to type)', async () => {
  const held = fakeDeps();
  held.deps.ownerHoldOf = () => { throw new Error('hold unavailable'); };
  assert.equal(await stopCompact.runStopCompact(SESSION, held.deps), 'skipped');
  assert.equal(held.calls.submit.length, 0);

  const drafting = fakeDeps();
  drafting.deps.draftOpen = () => { throw new Error('draft unavailable'); };
  assert.equal(await stopCompact.runStopCompact(SESSION, drafting.deps), 'skipped');
  assert.equal(drafting.calls.submit.length, 0);
});

test('an empty session id is none', async () => {
  const { deps, calls } = fakeDeps();
  assert.equal(await stopCompact.runStopCompact('', deps), 'none');
  assert.equal(await stopCompact.runStopCompact(null, deps), 'none');
  assert.equal(calls.view.length, 0);
});

test('the focus line is one whitespace-normalized line and never exceeds the bound', () => {
  const long = stopCompact.buildStopCompactFocus({
    class: 'tl', laneSlug: 'a\nb', laneTicketId: 'ticket-1', openWaits: ['worker:1', 'landing:2'], nextAction: 'x'.repeat(1000),
  });
  assert.ok(long.length <= STOP_COMPACT.FOCUS_MAX_CHARS);
  assert.ok(!long.includes('\n'));
});

test('the Claude EM focus line names the program and the four things to keep', () => {
  const line = stopCompact.buildStopCompactFocus({ class: 'em', programLabel: 'sa-invented' });
  assert.match(line, /^\/compact Focus: program sa-invented;/);
  assert.match(line, /owner questions/);
  assert.match(line, /rulings/);
  assert.match(line, /lane states/);
  assert.match(line, /pending asks/);
});

// ── the gain gate ──────────────────────────────────
//
// A compaction fires only when ctx − floor ≥ MIN_GAIN_TOKENS (40,000), where floor is the
// session's observed post-compaction context or the agent prior, never 0. New reason
// `low-yield`. The file's env has the gate OFF for the pre-existing tests, so these pass gainGate:true.

const GAIN = { now: NOW, enabled: true, gainGate: true };

test('floorFromLedgerRows returns the newest compaction drop, else 0', () => {
  // rows newest-first, so reverse an oldest→newest list into the array the reader hands over.
  const rows = (oldestToNewest) => oldestToNewest.map((ctx) => ({ input: ctx })).reverse();
  assert.equal(stopCompact.floorFromLedgerRows(rows([115017, 119776, 120037, 91015, 97065])), 91015);
  assert.equal(stopCompact.floorFromLedgerRows(rows([100000, 105000, 110000])), 0, 'no drop → 0');
  // A drop whose PREVIOUS ctx is 59,999 is ignored (below FLOOR_DROP_MIN_PREV): newest-first
  // [{newer 40000}, {older 59999}].
  assert.equal(stopCompact.floorFromLedgerRows([{ input: 40000 }, { input: 59999 }]), 0);
  // The default reader sums the four token columns of a ledger row; a drop 130,000 → 40,000 is found by it.
  assert.equal(stopCompact.floorFromLedgerRows([
    { input: 10000, cache_read: 30000, cache_write_5m: 0, cache_write_1h: 0 },
    { input: 130000, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0 },
  ]), 40000);
  // An injected reader wins; non-array / empty input is 0.
  assert.equal(stopCompact.floorFromLedgerRows([{ x: 40000 }, { x: 130000 }], (r) => r.x), 40000);
  assert.equal(stopCompact.floorFromLedgerRows([], () => 1), 0);
  assert.equal(stopCompact.floorFromLedgerRows(null), 0);
  assert.equal(stopCompact.floorFromLedgerRows(undefined), 0);
});

test('Codex EM — 120,037 over a 91,015 floor skips low-yield; 131,509 over 86,973 fires', () => {
  const codex = (overrides) => eligibleView({ agent: 'codex', class: 'em', programLabel: 'sa-invented', ...overrides });
  assert.deepEqual(decide(codex({ ctx: 120037, floorCtx: 91015 }), { gainGate: true }),
    { action: 'skip', reason: 'low-yield', floor: 91015, floorSource: 'ledger-drop', ctx: 120037 });
  const fired = decide(codex({ ctx: 131509, floorCtx: 86973 }), { gainGate: true });
  assert.equal(fired.action, 'compact');
  assert.equal(fired.floor, 86973);
  assert.equal(fired.gain, 44536);
  assert.equal(fired.floorSource, 'ledger-drop');
});

test('with no floor the agent prior applies', () => {
  const codex = (overrides) => eligibleView({ agent: 'codex', class: 'em', programLabel: 'sa-invented', ...overrides });
  // Codex prior is 75,000: 114,999 is below the context threshold first.
  assert.deepEqual(decide(codex({ ctx: 114999 }), { gainGate: true }), { action: 'skip', reason: 'below-threshold' });
  // 120,000 − 75,000 = 45,000 ≥ 40,000 → fires.
  const codexFire = decide(codex({ ctx: 120000 }), { gainGate: true });
  assert.equal(codexFire.action, 'compact');
  assert.equal(codexFire.gain, 45000);
  // 120,000 − 90,000 = 30,000 < 40,000 → low-yield.
  assert.deepEqual(decide(codex({ ctx: 120000, floorCtx: 90000 }), { gainGate: true }),
    { action: 'skip', reason: 'low-yield', floor: 90000, floorSource: 'ledger-drop', ctx: 120000 });
  // Claude prior is 35,000: 120,000 − 35,000 = 85,000 → fires (idle 31 min).
  const claudeFire = decide(eligibleView({ ctx: 120000 }), { gainGate: true });
  assert.equal(claudeFire.action, 'compact');
  assert.equal(claudeFire.gain, 85000);
  assert.equal(claudeFire.floorSource, 'prior');
});

test('the boundary is a test — 39,999 skips, 40,000 fires', () => {
  const codex = (overrides) => eligibleView({ agent: 'codex', class: 'em', programLabel: 'sa-invented', ...overrides });
  assert.deepEqual(decide(codex({ ctx: 131015, floorCtx: 91016 }), { gainGate: true }),
    { action: 'skip', reason: 'low-yield', floor: 91016, floorSource: 'ledger-drop', ctx: 131015 }); // 39,999
  const atBoundary = decide(codex({ ctx: 131015, floorCtx: 91015 }), { gainGate: true }); // 40,000
  assert.equal(atBoundary.action, 'compact');
  assert.equal(atBoundary.gain, 40000);
});

test('deps.gainGate:false and CTM_STOP_COMPACT_GAIN_GATE=0 reproduce pre-change decisions', () => {
  const view = eligibleView({ ctx: 120037, floorCtx: 91015 }); // would low-yield under the gate
  const byDep = stopCompact.decideStopCompact(view, { now: NOW, enabled: true, gainGate: false });
  assert.equal(byDep.action, 'compact');
  assert.ok(!('floor' in byDep) && !('gain' in byDep), 'no floor/gain on a gated-off result');

  // The env case is scoped to THIS test: set in the try, restored in the finally.
  const prev = process.env[STOP_COMPACT.GAIN_FLAG];
  try {
    process.env[STOP_COMPACT.GAIN_FLAG] = '1';
    assert.equal(stopCompact.decideStopCompact(view, { now: NOW, enabled: true }).reason, 'low-yield');
    process.env[STOP_COMPACT.GAIN_FLAG] = '0';
    const byEnv = stopCompact.decideStopCompact(view, { now: NOW, enabled: true });
    assert.equal(byEnv.action, 'compact');
    assert.ok(!('floor' in byEnv) && !('gain' in byEnv), 'flag off: no floor/gain');
  } finally {
    if (prev === undefined) delete process.env[STOP_COMPACT.GAIN_FLAG];
    else process.env[STOP_COMPACT.GAIN_FLAG] = prev;
  }
});

test('stopCompactPreGate never returns low-yield (its floor is pinned)', () => {
  for (const agent of ['claude', 'codex']) {
    for (const floorCtx of [undefined, 0, 90000, 200000]) {
      const pre = stopCompact.stopCompactPreGate(
        eligibleView({ agent, ctx: 120000, floorCtx, lastCallAtMs: NOW - (agent === 'codex' ? 600000 : 1800000) }),
        GAIN,
      );
      assert.notEqual(pre.reason, 'low-yield', `pre-gate low-yielded for ${agent}/${floorCtx}`);
      assert.equal(pre.action, 'compact');
    }
    // The gain gate has a second floor source (`lastCompactionPostTokens`); the cheap half pins
    // it too, so a caller-supplied post-compaction floor can never make the pre-gate low-yield.
    for (const postTokens of [0, 90000, 200000]) {
      const pre = stopCompact.stopCompactPreGate(
        eligibleView({ agent, ctx: 120000, lastCompactionPostTokens: postTokens, lastCallAtMs: NOW - (agent === 'codex' ? 600000 : 1800000) }),
        GAIN,
      );
      assert.notEqual(pre.reason, 'low-yield', `pre-gate low-yielded for ${agent}/postTokens:${postTokens}`);
      assert.equal(pre.action, 'compact');
    }
  }
});

test('a low-yield skip row carries {reason, agent, ctx, floor, floor_source}; a fire carries floor, gain and floor_source', async () => {
  const skipView = eligibleView({ agent: 'codex', class: 'em', programLabel: 'sa-invented', ctx: 120037 });
  const skip = fakeDeps({ view: skipView, reading: { ctx: 120037, lastCallAtMs: skipView.lastCallAtMs, floorCtx: 91015 } });
  skip.deps.gainGate = true;
  assert.equal(await stopCompact.runStopCompact(SESSION, skip.deps), 'skipped');
  assert.deepEqual(skip.calls.diagnostics,
    [{ id: SESSION, event: 'stop-compact-skipped', fields: { reason: 'low-yield', agent: 'codex', ctx: 120037, floor: 91015, floor_source: 'ledger-drop' } }]);
  assert.equal(skip.calls.submit.length, 0);

  const fireView = eligibleView({ ctx: 210000 });
  const fire = fakeDeps({ view: fireView, reading: { ctx: 210000, lastCallAtMs: fireView.lastCallAtMs, floorCtx: 90000 } });
  fire.deps.gainGate = true;
  assert.equal(await stopCompact.runStopCompact(SESSION, fire.deps), 'compacted');
  const fields = fire.calls.diagnostics.find((entry) => entry.event === 'stop-compact').fields;
  assert.equal(fields.floor, 90000);
  assert.equal(fields.gain, 120000);
  assert.equal(fields.floor_source, 'ledger-drop');
  assert.ok(Number.isInteger(fields.floor) && Number.isInteger(fields.gain));
});

test('a fire with the gate OFF keeps exactly the pre-change telemetry row', async () => {
  const { deps, calls } = fakeDeps({ view: eligibleView({ ctx: 210000 }) });
  deps.gainGate = false;
  assert.equal(await stopCompact.runStopCompact(SESSION, deps), 'compacted');
  const fields = calls.diagnostics.find((entry) => entry.event === 'stop-compact').fields;
  assert.deepEqual(Object.keys(fields).sort(),
    ['agent', 'bg_count', 'class', 'ctx', 'ctx_source', 'idle_ms', 'mode', 'threshold', 'window']);
  assert.equal(fields.ctx_source, 'ledger');
  assert.equal(fields.threshold, 120000);
  assert.equal(fields.window, 0);
});

// ── the measured stop-compact RE-FIRE loop ───
//
// Observed shape: a Codex program EM session whose ctx sits well above its prior floor — the
// `stop-compact` rule re-fired on every check, minutes apart, for a long stretch. The ledger's newest row WAS the offline
// compaction's own call (it lands at the same whole second, `>` false at a tie), and a restart empties
// `park._compactions`, so neither the already-compacted rule nor the floor saw the compaction and the rule re-fired forever.
// These pin the fixes: the observed floor, the tie-tolerant already-compacted rule, and a value that survives a restart.

test('a Codex EM whose newest ledger row IS its own compaction skips — never re-fires the loop', async () => {
  const t = NOW - 11 * 60000; // 11 min idle: inside Codex's own [10, 50) min band (the loop's cadence)
  const view = eligibleView({ agent: 'codex', class: 'em', programLabel: 'sa-invented', ctx: 135300, lastCallAtMs: t, lastCompactionAtMs: t });
  const { deps, calls } = fakeDeps({
    view,
    // The ledger's newest row is the compaction's own call: ctx 135,300, no drop after it (floorCtx 0).
    reading: { ctx: 135300, lastCallAtMs: t, floorCtx: 0 },
    // The compaction itself is recorded (its own postTokens = the ctx it left behind).
    compaction: { at: t, postTokens: 135300, preTokens: 0, trigger: 'provider' },
  });
  assert.equal(await stopCompact.runStopCompact(SESSION, deps), 'skipped');
  assert.equal(calls.submit.length, 0, 'the measured loop must never fire a second /compact');
  assert.deepEqual(
    calls.diagnostics.filter((entry) => entry.event === 'stop-compact-skipped').map((entry) => entry.fields),
    [{ reason: 'already-compacted', floor: 135300, floor_source: 'observed-compaction' }],
  );
});

test('the Claude equivalent of the loop skips the same way', async () => {
  const t = NOW - 31 * 60000; // 31 min idle: inside Claude's own [30, 50) min band
  const view = eligibleView({ agent: 'claude', class: 'tl', ctx: 135300, lastCallAtMs: t, lastCompactionAtMs: t });
  const { deps, calls } = fakeDeps({
    view,
    reading: { ctx: 135300, lastCallAtMs: t, floorCtx: 0 },
    compaction: { at: t, postTokens: 135300, preTokens: 0, trigger: 'auto' },
  });
  assert.equal(await stopCompact.runStopCompact(SESSION, deps), 'skipped');
  assert.equal(calls.submit.length, 0);
  assert.deepEqual(
    calls.diagnostics.filter((entry) => entry.event === 'stop-compact-skipped').map((entry) => entry.fields),
    [{ reason: 'already-compacted', floor: 135300, floor_source: 'observed-compaction' }],
  );
});

test('after a restart, a badge-derived compaction — no in-process note — still skips on the tie', async () => {
  // A CTM restart empties `park._compactions`, so `lastCompactionOf` answers from the session badge
  // (lib/program/park-wiring.js#compactionFromBadge, re-derived from PERSISTED `context_compacted`
  // events). The decision only ever sees the reader's answer, so the already-compacted rule holds identically whether the note
  // was in-process or re-derived — this pins the decision half (the badge reader itself is pinned in
  // tests/stop-compact-sweep.test.js). The badge carries the shaper's own extra fields; the decision
  // reads only `at`/`postTokens`, and the tie (`at === call`) is exactly what a whole-second ledger row
  // produces after a restart.
  const t = NOW - 11 * 60000;
  const view = eligibleView({ agent: 'codex', class: 'em', programLabel: 'sa-invented', ctx: 135300, lastCallAtMs: t, lastCompactionAtMs: t });
  const { deps, calls } = fakeDeps({
    view,
    reading: { ctx: 135300, lastCallAtMs: t, floorCtx: 0 },
    compaction: { at: t, postTokens: 135300, preTokens: 0, trigger: 'provider', source: 'codex-token-count' },
  });
  assert.equal(await stopCompact.runStopCompact(SESSION, deps), 'skipped');
  assert.equal(calls.submit.length, 0, 'a restart must not resurrect the re-fire loop');
});

test('a session that grew 60k+ since its last compaction still fires', async () => {
  const compactedAt = NOW - 45 * 60000; // the compaction is 45 min old …
  const callAt = NOW - 12 * 60000;      // … a real call landed 33 min after it, 12 min idle (Codex band)
  const view = eligibleView({ agent: 'codex', class: 'em', programLabel: 'sa-invented', ctx: 135000, lastCallAtMs: callAt, lastCompactionAtMs: compactedAt });
  const { deps, calls } = fakeDeps({
    view,
    reading: { ctx: 135000, lastCallAtMs: callAt, floorCtx: 0 },
    compaction: { at: compactedAt, postTokens: 75000, preTokens: 0, trigger: 'provider' },
  });
  assert.equal(await stopCompact.runStopCompact(SESSION, deps), 'compacted');
  assert.equal(calls.submit.length, 1);
  const fields = calls.diagnostics.find((entry) => entry.event === 'stop-compact').fields;
  assert.equal(fields.floor, 75000);
  assert.equal(fields.gain, 60000); // 135,000 − 75,000 ≥ MIN_GAIN_TOKENS
  assert.equal(fields.floor_source, 'observed-compaction');
});

test('the compaction tie window is inclusive — a whole-second tie still reads already-compacted', () => {
  const compactedAt = NOW - 40 * 60000;
  const tol = STOP_COMPACT.COMPACTION_CALL_TOLERANCE_MS;
  // `>` alone was false at a tie, so the ledger's newest row (the compaction's own call, same second)
  // read as "a newer call" and the rule re-fired. The window is now inclusive at its edge.
  assert.equal(decide(eligibleView({ lastCompactionAtMs: compactedAt, lastCallAtMs: compactedAt })).reason, 'already-compacted');
  assert.equal(decide(eligibleView({ lastCompactionAtMs: compactedAt, lastCallAtMs: compactedAt + tol })).reason, 'already-compacted');
  // One ms later is a genuinely newer call → the decision is no longer `already-compacted`.
  assert.notEqual(decide(eligibleView({ lastCompactionAtMs: compactedAt, lastCallAtMs: compactedAt + tol + 1 })).reason, 'already-compacted');
});

test('when a real ledger drop exists it is preferred over the compaction\'s own postTokens', () => {
  // floorFromLedgerRows (a real 130,000 → 60,000 drop) is still the drop the gain gate reads; the
  // observed-compaction floor is the larger of the two only when it is actually larger.
  const compactedAt = NOW - 40 * 60000;
  const callAt = NOW - 12 * 60000;
  const fired = decide(eligibleView({ agent: 'codex', class: 'em', programLabel: 'sa-invented', ctx: 135000, floorCtx: 60000, lastCompactionAtMs: compactedAt, lastCallAtMs: callAt, lastCompactionPostTokens: 50000 }), { gainGate: true });
  assert.equal(fired.action, 'compact');
  assert.equal(fired.floor, 60000, 'the larger observed floor wins');
  assert.equal(fired.floorSource, 'ledger-drop');
  assert.equal(fired.gain, 75000);
});

test('with no postTokens and no ledger drop, the compaction\'s own call supplies the floor', () => {
  // The third floor source: the newest ledger row IS the compaction's own call, so its OWN ctx is
  // the floor — the session compacted to at least what it holds now. The already-compacted rule fires first, so the observable
  // effect is the skip row's floor (= ctx) and its source.
  const t = NOW - 11 * 60000;
  const skipped = decide(eligibleView({ agent: 'codex', class: 'em', programLabel: 'sa-invented', ctx: 135300, floorCtx: 0, lastCompactionAtMs: t, lastCallAtMs: t }), { gainGate: true });
  assert.equal(skipped.reason, 'already-compacted');
  assert.equal(skipped.floor, 135300, 'the compaction call\'s own ctx is the observed floor');
  assert.equal(skipped.floorSource, 'observed-compaction');
  // Same shape WITHOUT the compaction → nothing observed → the agent prior applies, and the ctx
  // clears it, so the decision fires. This is the branch the fix must NOT over-suppress.
  const fired = decide(eligibleView({ agent: 'codex', class: 'em', programLabel: 'sa-invented', ctx: 135300, floorCtx: 0, lastCompactionAtMs: 0, lastCallAtMs: t }), { gainGate: true });
  assert.equal(fired.action, 'compact');
  assert.equal(fired.floorSource, 'prior');
  assert.equal(fired.floor, STOP_COMPACT.FLOOR_PRIOR_TOKENS.codex);
});

// ── the Stop-path and refire rules ────────────────────────────────────────
//
// SYNTHETIC: every id and every piece of text below is invented. The NUMBERS are the measured
// incident's — 186,841 / 1,000,000 / 34 min / 166 s — because a replay of the
// incident is the point; no live session id, prompt or transcript appears in this file.

test('the idle band is measured from the STOP, so a Stop never fires on its own', () => {
  const view = eligibleView({ ctx: 300000, windowTokens: 1000000, lastCallAtMs: NOW - 34 * 60000 });
  // The Stop arrived 1 s ago — the Stop IS a model call, so the band reads idle 1 s.
  assert.deepEqual(decide({ ...view, stopAtMs: NOW - 1000 }), { action: 'skip', reason: 'too-soon' });
  // At the Stop's own receipt time the idle is exactly 0.
  assert.deepEqual(decide({ ...view, stopAtMs: NOW }), { action: 'skip', reason: 'too-soon' });
  // The same view with no Stop time (the sweep) is unchanged and still fires — the sweep owns
  // firing, and the Stop anchor must not move the band for it.
  const sweep = decide(view);
  assert.equal(sweep.action, 'compact');
  assert.equal(sweep.idleMs, 34 * 60000);
  // The anchor is a max(): a Stop can never make an idle session look LESS idle.
  assert.equal(decide({ ...view, stopAtMs: NOW - 60 * 60000 }).action, 'compact');
});

test('two Stops at different times on the SAME call are one episode (the key is never re-dated)', async () => {
  // Anti-goal: re-dating the already-compacted key with the Stop time re-creates the re-fire loop. The episode is the
  // last MODEL CALL, so a second Stop 999 ms later records no new row and opens no new episode.
  const view = eligibleView({ ctx: 300000, windowTokens: 1000000 });
  const first = fakeDeps({ view });
  first.deps.stopAtMs = NOW - 1000;
  assert.equal(await stopCompact.runStopCompact(SESSION, first.deps), 'skipped');
  const second = fakeDeps({ view });
  second.deps.stopAtMs = NOW - 1;
  assert.equal(await stopCompact.runStopCompact(SESSION, second.deps), 'skipped');
  assert.equal(second.calls.diagnostics.length, 0, 'the second Stop adds no new skip row');
  assert.equal(first.calls.submit.length + second.calls.submit.length, 0);
});

test('the rule\'s own fire is a pending compaction — the already-compacted rule holds on it alone', () => {
  const lastCallAtMs = NOW - 34 * 60000;
  const firedAt = NOW - 3 * 60000;
  const held = decide(eligibleView({ ctx: 300000, windowTokens: 1000000, lastCallAtMs, lastFireAtMs: firedAt }));
  assert.equal(held.action, 'skip');
  assert.equal(held.reason, 'already-compacted');
  // A model call NEWER than the fire + the tie tolerance opens a real new episode — and the refire interval then holds
  // it, which is what makes at most one fire per hour true rather than merely likely.
  const reopened = decide(eligibleView({
    ctx: 300000,
    windowTokens: 1000000,
    lastCallAtMs: firedAt + STOP_COMPACT.COMPACTION_CALL_TOLERANCE_MS + 1,
    lastFireAtMs: firedAt,
  }));
  assert.equal(reopened.action, 'skip');
  assert.equal(reopened.reason, 'refire-too-soon');
});

test('the durable interval is a test — 59 min skips, exactly 60 min fires', () => {
  const base = { ctx: 300000, windowTokens: 1000000, lastCallAtMs: NOW - 34 * 60000 };
  const soon = decide(eligibleView({ ...base, lastFireAtMs: NOW - STOP_COMPACT.MIN_REFIRE_MS + 1 }));
  assert.equal(soon.action, 'skip');
  assert.equal(soon.reason, 'refire-too-soon');
  const atBoundary = decide(eligibleView({ ...base, lastFireAtMs: NOW - STOP_COMPACT.MIN_REFIRE_MS }));
  assert.equal(atBoundary.action, 'compact', 'exactly MIN_REFIRE_MS later is allowed');
  // No fire on record is never a refire skip.
  assert.equal(decide(eligibleView(base)).action, 'compact');
});

test('a throwing durable last-fire reader is `unreadable`, never "no fire"', async () => {
  const { deps, calls } = fakeDeps({ view: eligibleView({ ctx: 300000, windowTokens: 1000000 }) });
  deps.lastFireOf = () => { throw new Error('telemetry.db is busy'); };
  assert.equal(await stopCompact.runStopCompact(SESSION, deps), 'skipped');
  assert.equal(calls.submit.length, 0);
  assert.equal(calls.ctx.length, 0, 'the failure is fatal to this pass: no further read, no submit');
  assert.deepEqual(calls.diagnostics, [{ id: SESSION, event: 'stop-compact-skipped', fields: { reason: 'unreadable' } }]);
});

test('after a restart the DURABLE fire alone blocks a second submit', async () => {
  const view = eligibleView({ ctx: 300000, windowTokens: 1000000 });
  const first = fakeDeps({ view });
  assert.equal(await stopCompact.runStopCompact(SESSION, first.deps), 'compacted');
  assert.equal(first.calls.submit.length, 1);
  stopCompact._resetForTests(); // stands in for the CTM restart: every in-memory guard is gone
  const second = fakeDeps({ view });
  second.deps.lastFireOf = async () => ({ at: NOW }); // the row the first fire wrote
  assert.equal(await stopCompact.runStopCompact(SESSION, second.deps), 'skipped');
  assert.equal(second.calls.submit.length, 0);
  assert.equal(second.calls.diagnostics.find((entry) => entry.event === 'stop-compact-skipped').fields.reason, 'already-compacted');
});

test('ctx 186,841 against a 1,000,000 window is below-threshold', async () => {
  const { deps, calls } = fakeDeps({
    view: eligibleView({ ctx: 186841, windowTokens: 1000000 }),
    reading: { ctx: 186841, lastCallAtMs: NOW - 34 * 60000, window: 1000000, source: 'ledger' },
  });
  assert.equal(await stopCompact.runStopCompact(SESSION, deps), 'skipped');
  assert.equal(calls.submit.length, 0);
  assert.deepEqual(calls.diagnostics, [{
    id: SESSION,
    event: 'stop-compact-skipped',
    fields: { reason: 'below-threshold', ctx: 186841, threshold: 250000, window: 1000000, ctx_source: 'ledger' },
  }]);
});

test('contextThresholdFor is max(120,000, floor(0.25 × window))', () => {
  // An unknown window leaves today's absolute floor alone.
  assert.equal(stopCompact.contextThresholdFor(0), STOP_COMPACT.MIN_CONTEXT_TOKENS);
  assert.equal(stopCompact.contextThresholdFor(undefined), STOP_COMPACT.MIN_CONTEXT_TOKENS);
  assert.equal(stopCompact.contextThresholdFor(NaN), STOP_COMPACT.MIN_CONTEXT_TOKENS);
  assert.equal(stopCompact.contextThresholdFor(-5), STOP_COMPACT.MIN_CONTEXT_TOKENS);
  // A window whose share is below the floor.
  assert.equal(stopCompact.contextThresholdFor(200000), 120000);
  assert.equal(stopCompact.contextThresholdFor(480000), 120000); // 0.25 × 480k is exactly the floor
  assert.equal(stopCompact.contextThresholdFor(1000000), 250000);
  assert.equal(stopCompact.contextThresholdFor(875900), 218975); // The one gpt-6.2 session
  // 260,000 clears a 1M window's gate; 249,999 does not.
  assert.equal(decide(eligibleView({ ctx: 260000, windowTokens: 1000000 })).action, 'compact');
  assert.equal(reasonOf(eligibleView({ ctx: 249999, windowTokens: 1000000 })), 'below-threshold');
});

test('the pre-gate never answers below-threshold for any window', () => {
  for (const windowTokens of [undefined, 0, 1, 200000, 1000000, 8000000]) {
    for (const ctx of [1, 1000, 120000]) {
      const pre = stopCompact.stopCompactPreGate(eligibleView({ ctx, windowTokens }), { now: NOW, enabled: true });
      assert.notEqual(pre.reason, 'below-threshold', `pre-gate below-thresholded for window ${windowTokens}`);
      assert.equal(pre.action, 'compact');
    }
  }
});

test('a fire row carries ctx_source/threshold/window; a ledger-behind row carries ctx_source', async () => {
  const fire = fakeDeps({
    view: eligibleView({ ctx: 300000, windowTokens: 1000000 }),
    reading: { ctx: 300000, lastCallAtMs: NOW - 34 * 60000, window: 1000000, source: 'ledger' },
  });
  assert.equal(await stopCompact.runStopCompact(SESSION, fire.deps), 'compacted');
  const row = fire.calls.diagnostics.find((entry) => entry.event === 'stop-compact').fields;
  assert.equal(row.ctx_source, 'ledger');
  assert.equal(row.threshold, 250000);
  assert.equal(row.window, 1000000);

  stopCompact._resetForTests();
  const behind = fakeDeps({
    view: eligibleView({ ctx: 314823, windowTokens: 1000000 }),
    reading: { ctx: 314823, lastCallAtMs: NOW - 46 * 60000, window: 1000000, behind: true, source: 'badge-after-ledger-error' },
  });
  assert.equal(await stopCompact.runStopCompact(SESSION, behind.deps), 'skipped');
  const skipped = behind.calls.diagnostics.find((entry) => entry.event === 'stop-compact-skipped').fields;
  assert.equal(skipped.reason, 'ledger-behind');
  assert.equal(skipped.ctx_source, 'badge-after-ledger-error');
});

test('no stop-compact row carries prompt or transcript text (key set only)', async () => {
  const fire = fakeDeps({ view: eligibleView({ ctx: 300000, windowTokens: 1000000 }) });
  assert.equal(await stopCompact.runStopCompact(SESSION, fire.deps), 'compacted');
  stopCompact._resetForTests();
  const skip = fakeDeps({ view: eligibleView({ ctx: 1000 }) });
  assert.equal(await stopCompact.runStopCompact(SESSION, skip.deps), 'skipped');
  const rows = [...fire.calls.diagnostics, ...skip.calls.diagnostics];
  assert.ok(rows.length >= 2, 'both a fire row and a skip row are covered');
  const allowed = ['agent', 'bg_count', 'class', 'ctx', 'ctx_source', 'floor', 'floor_source', 'gain',
    'idle_ms', 'mode', 'reason', 'threshold', 'window'];
  for (const entry of rows) {
    assert.ok(entry.event === 'stop-compact' || entry.event === 'stop-compact-skipped', entry.event);
    for (const key of Object.keys(entry.fields)) assert.ok(allowed.includes(key), `unexpected telemetry key ${key}`);
  }
  const serialized = JSON.stringify(rows);
  assert.ok(!/compact Focus/i.test(serialized), 'telemetry must not carry the focus line');
  assert.ok(!/transcript/i.test(serialized));
});

test('the incident timeline replayed through runStopCompact submits nothing on the Stop path', async () => {
  // T = the 21:13:32 Stop receipt; the badge anchor is 34 min older.
  const T = NOW;
  const staleAnchor = T - 34 * 60000;
  const staleReading = { ctx: 186841, lastCallAtMs: staleAnchor, window: 1000000, source: 'ledger' };

  // 1) Stop #1 (mode stop): idle 2,071,997 ms by the badge anchor — but the Stop is itself a model call
  //    and 186,841 is under 25% of the 1M window. Zero submits.
  const stop1 = fakeDeps({ view: eligibleView({ ctx: 186841, windowTokens: 1000000, lastCallAtMs: staleAnchor }), reading: staleReading });
  stop1.deps.stopAtMs = T;
  assert.equal(await stopCompact.runStopCompact(SESSION, stop1.deps), 'skipped');
  assert.equal(stop1.calls.submit.length, 0);

  // 2) The CTM restart wipes every in-memory guard; Stop #2 at T+166 s replays the SAME stale reading
  //    and must still submit nothing.
  stopCompact._resetForTests();
  const stop2 = fakeDeps({ view: eligibleView({ ctx: 186841, windowTokens: 1000000, lastCallAtMs: staleAnchor }), reading: staleReading });
  stop2.deps.stopAtMs = T + 166000;
  assert.equal(await stopCompact.runStopCompact(SESSION, stop2.deps), 'skipped');
  assert.equal(stop2.calls.submit.length, 0);

  // 3) A sweep at T+65 min on the FRESH post-compact ledger (76,188 — the 21:16:16 row) is still
  //    below 25% of the window.
  const sweep1 = fakeDeps({
    view: eligibleView({ ctx: 76188, windowTokens: 1000000, lastCallAtMs: T + 60 * 60000 }),
    reading: { ctx: 76188, lastCallAtMs: T + 60 * 60000, window: 1000000, source: 'ledger' },
  });
  sweep1.deps.now = () => T + 65 * 60000;
  assert.equal(await stopCompact.runStopCompact(SESSION, sweep1.deps), 'skipped');
  assert.equal(sweep1.calls.submit.length, 0);
  assert.equal(sweep1.calls.diagnostics.find((entry) => entry.event === 'stop-compact-skipped').fields.reason, 'below-threshold');

  // 4) A session that is genuinely worth it — 300k, a call 35 min ago, one fire 65 min ago — fires once.
  stopCompact._resetForTests();
  const fire = fakeDeps({
    view: eligibleView({ ctx: 300000, windowTokens: 1000000, lastCallAtMs: T + 30 * 60000 }),
    reading: { ctx: 300000, lastCallAtMs: T + 30 * 60000, window: 1000000, source: 'ledger' },
  });
  fire.deps.now = () => T + 65 * 60000;
  fire.deps.trigger = 'sweep';
  fire.deps.lastFireOf = async () => ({ at: T });
  assert.equal(await stopCompact.runStopCompact(SESSION, fire.deps), 'compacted');
  assert.equal(fire.calls.submit.length, 1);
});

test('abuse: 100 restart-wrapped sweeps on one eligible session submit exactly once', async () => {
  const view = eligibleView({ ctx: 300000, windowTokens: 1000000 });
  const { deps, calls } = fakeDeps({ view, reading: { ctx: 300000, lastCallAtMs: view.lastCallAtMs, window: 1000000, source: 'ledger' } });
  deps.listSessions = () => [SESSION];
  let firedAt = 0;
  deps.lastFireOf = async () => (firedAt ? { at: firedAt } : null);
  for (let i = 0; i < 100; i += 1) {
    stopCompact._resetForTests(); // a CTM restart between every pass
    await stopCompact.runStopCompactSweep(deps);
    if (calls.submit.length > 0 && !firedAt) firedAt = NOW;
  }
  assert.equal(calls.submit.length, 1, 'exactly one submit across 100 restarts');
});

test('CLAUDE_TL / CODEX_TL fixtures stay invented (no live id shape)', () => {
  for (const id of [CLAUDE_TL, CODEX_TL, SESSION]) assert.match(id, /^sess-invented/);
});
