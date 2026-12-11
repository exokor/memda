'use strict';

// resume-state.js: signals → deriveResumeState (single source of truth for
// "what should the user see while a session is resuming?").
//
// Pins the resume redesign contract:
//   * ONE pure reducer owns the resume state; every consumer (overlay, skeleton,
//     sidebar tag, input-enable) reads from it instead of its own flags.
//   * states: idle → spawning → preview → live-pending → live, plus slow + error.
//   * the state machine is the SOLE owner of dismissal: a blank snapshot can never
//     advance to `live`, so it can never wipe the skeleton (the blank-page race is
//     structurally impossible, not guarded in three places).

const assert = require('node:assert/strict');
const test = require('node:test');

const Resume = require('../public/js/resume-state');
const { deriveResumeState, STATES, STRINGS } = Resume;

// Two cases used to live here, "terminal input ownership keeps raw input separate from verified
// recovered prompt actions" and "terminal input ownership fails closed for locked, expired, disconnected, and pending
// states" — both exercised only `projectInputOwnership`'s dead-lock ladder (retired by
// zero callers in the live client). Deleted with the function; the live
// `_terminalInputOwnershipForSession` predicate is pinned separately in
// tests/terminal-input-policy.test.js.

test('resume projections reject stale generations and revisions', () => {
  const current = { schemaVersion: 2, generation: 8, revision: 4, phase: 'awaiting_user' };
  assert.equal(Resume.acceptResumeProjection(current, { schemaVersion: 2, generation: 7, phase: 'ready' }), current);
  assert.equal(Resume.acceptResumeProjection(current, {
    schemaVersion: 2, generation: 8, revision: 3, phase: 'loading',
  }), current);
  assert.equal(Resume.acceptResumeProjection(current, {
    schemaVersion: 2, generation: 8, revision: 5, phase: 'ready',
  }).phase, 'ready');
  assert.equal(Resume.acceptResumeProjection(current, { schemaVersion: 2, generation: 9, phase: 'spawning' }).generation, 9);
  assert.equal(Resume.acceptResumeProjection(current, null), current);
});

// One case was deleted by title -- "equal-revision projection convergence never regresses a
// granted terminal lease" -- because it pinned the now-deleted leaseRank tie-break comparator.
// Replaced with a case proving the surrounding revision/seq comparison that change kept: on an
// equal-revision tie, acceptResumeProjection now simply takes the incoming projection (no lease tie-break left).
test('equal-revision projection convergence takes the incoming projection (no lease tie-break)', () => {
  const current = { schemaVersion: 2, bootEpoch: 10, generation: 8, revision: 4, phase: 'streaming' };
  const incoming = { schemaVersion: 2, bootEpoch: 10, generation: 8, revision: 4, phase: 'ready' };
  assert.equal(Resume.acceptResumeProjection(current, incoming), incoming);
});

// A restarted server's generations restart from 1, so a long-lived client must not judge a
// fresh boot's projection by bare (generation, revision) order against a stale one left over from
// the previous process — the server-boot epoch always wins first.
test('resume projections order by bootEpoch before generation/revision', () => {
  const stale = { schemaVersion: 2, bootEpoch: 2000, generation: 5, revision: 90, phase: 'loading' };
  // (a) higher incoming epoch wins even with a "smaller" generation/revision.
  const fresh = Resume.acceptResumeProjection(stale, {
    schemaVersion: 2, bootEpoch: 3000, generation: 2, revision: 1, phase: 'spawning',
  });
  assert.equal(fresh.bootEpoch, 3000);
  assert.equal(fresh.phase, 'spawning');
  // (b) reverse: a lower incoming epoch is rejected regardless of generation/revision.
  assert.equal(Resume.acceptResumeProjection(stale, {
    schemaVersion: 2, bootEpoch: 1000, generation: 99, revision: 99, phase: 'ready',
  }), stale);
  // (c) equal epochs fall through to the pre-existing generation/revision semantics.
  const current = { schemaVersion: 2, bootEpoch: 5000, generation: 8, revision: 4, phase: 'awaiting_user' };
  assert.equal(Resume.acceptResumeProjection(current, {
    schemaVersion: 2, bootEpoch: 5000, generation: 7, phase: 'ready',
  }), current);
  assert.equal(Resume.acceptResumeProjection(current, {
    schemaVersion: 2, bootEpoch: 5000, generation: 9, phase: 'spawning',
  }).generation, 9);
});

test('resume projections treat a missing bootEpoch as 0 on either side', () => {
  // old-server (no bootEpoch) -> new-client (also no stored epoch yet): falls through untouched.
  const noEpochCurrent = { schemaVersion: 2, generation: 3, revision: 1, phase: 'loading' };
  assert.equal(Resume.acceptResumeProjection(noEpochCurrent, {
    schemaVersion: 2, generation: 4, phase: 'streaming',
  }).generation, 4);
  // new-server (has bootEpoch) -> old-stored (no bootEpoch, treated as 0): incoming epoch wins.
  const withEpochIncoming = Resume.acceptResumeProjection(noEpochCurrent, {
    schemaVersion: 2, bootEpoch: 1000, generation: 1, revision: 1, phase: 'spawning',
  });
  assert.equal(withEpochIncoming.bootEpoch, 1000);
  // old-server incoming (no bootEpoch, treated as 0) -> new-stored (has bootEpoch): stored kept.
  const withEpochCurrent = { schemaVersion: 2, bootEpoch: 1000, generation: 1, revision: 1, phase: 'spawning' };
  assert.equal(Resume.acceptResumeProjection(withEpochCurrent, {
    schemaVersion: 2, generation: 99, revision: 99, phase: 'ready',
  }), withEpochCurrent);
});

// ---------------------------------------------------------------- state machine

test('idle when no resume is underway', () => {
  const r = deriveResumeState({ resuming: false });
  assert.equal(r.state, STATES.IDLE);
  assert.equal(r.showSkeleton, false);
  assert.equal(r.dismissBlocked, false);
  assert.equal(r.inputEnabled, true);
});

test('spawning when resuming with no history and no live bytes', () => {
  const r = deriveResumeState({ resuming: true });
  assert.equal(r.state, STATES.SPAWNING);
  assert.equal(r.showSkeleton, false); // nothing to preview yet
  assert.equal(r.dismissBlocked, true);
  assert.equal(r.inputEnabled, false);
});

test('preview when the prior conversation is available', () => {
  const r = deriveResumeState({ resuming: true, hasHistorySnapshot: true });
  assert.equal(r.state, STATES.PREVIEW);
  assert.equal(r.showSkeleton, true);
  // A history snapshot IS content (skeleton / L0 cache frame) — the blocking full cover
  // must not show once something is already paintable; only the corner chip continues to track
  // progress over it.
  assert.equal(r.dismissBlocked, false);
  assert.equal(r.chipVisible, true);
  assert.equal(r.inputEnabled, false);
});

// STREAMING is entered on the server's schema-v2 'streaming' phase OR the client-local
// fallback (first live PTY byte rendered before the server message arrives). Either way, input
// unlocks here, not at the old settled-paint `live` gate.
test('streaming (local live-byte fallback) when live bytes are arriving but not yet settled', () => {
  const r = deriveResumeState({ resuming: true, hasHistorySnapshot: true, firstLiveByteAt: 1000 });
  assert.equal(r.state, STATES.STREAMING);
  assert.equal(r.showSkeleton, true); // skeleton/L0 frame holds; live paints underneath
  assert.equal(r.dismissBlocked, false); // content already visible — no blocking cover
  assert.equal(r.chipVisible, true);
  assert.equal(r.inputEnabled, true); // unlocked at STREAMING, not LIVE
});

test('streaming from the server schema-v2 phase, even with no local live-byte evidence yet', () => {
  const r = deriveResumeState({
    resuming: true,
    resume: { schemaVersion: 2, generation: 3, phase: 'streaming' },
  });
  assert.equal(r.state, STATES.STREAMING);
  assert.equal(r.inputEnabled, true);
  assert.equal(r.dismissBlocked, false);
});

// Server watchdog contract: the watchdog downgrades a byte-producing session that has gone
// quiet to resume.phase='slow' instead of killing it. The client must never treat this as content
// loss — whatever was last drawn stays up, input stays enabled, and the chip gets recovery actions.
test('stalled (server watchdog downgrade) keeps input enabled and never re-blocks the cover', () => {
  const r = deriveResumeState({
    resuming: true,
    hasHistorySnapshot: true,
    resume: {
      schemaVersion: 2, generation: 5, phase: 'slow',
      detail: { stalled: true, code: 'resume_no_frame', quietMs: 45000 },
    },
  });
  assert.equal(r.state, STATES.STALLED);
  assert.equal(r.dismissBlocked, false);
  assert.equal(r.inputEnabled, true);
  assert.equal(r.chipVisible, true);
  assert.deepEqual(r.detail, { stalled: true, code: 'resume_no_frame', quietMs: 45000 });
});

test('live on the first settled meaningful paint', () => {
  const r = deriveResumeState({ resuming: true, hasHistorySnapshot: true, firstLiveByteAt: 1000, meaningfulContent: true });
  assert.equal(r.state, STATES.LIVE);
  assert.equal(r.showSkeleton, false); // crossfaded out
  assert.equal(r.dismissBlocked, false);
  assert.equal(r.inputEnabled, true);
});

test('error when preflight/spawn failed', () => {
  const r = deriveResumeState({ resuming: true, preflightError: 'cwd missing' });
  assert.equal(r.state, STATES.ERROR);
  assert.equal(r.showSkeleton, false);
  assert.equal(r.dismissBlocked, false);
  assert.equal(r.inputEnabled, false);
});

test('schema v2 awaiting_user exposes prompt input without enabling the composer', () => {
  const prompt = {
    fingerprint: 'prompt-17',
    canSelectStructurally: true,
    options: [{ value: '1', label: 'Resume from summary' }],
  };
  const r = deriveResumeState({
    resuming: true,
    resume: {
      schemaVersion: 2,
      generation: 17,
      phase: 'awaiting_user',
      enteredAwaitingUser: true,
      prompt,
    },
  });
  assert.equal(r.state, STATES.AWAITING_USER);
  assert.equal(r.inputEnabled, false);
  assert.equal(r.promptInputEnabled, true);
  assert.equal(r.structuredPrompt, true);
  assert.equal(r.generation, 17);
  assert.equal(r.prompt, prompt);
  assert.match(r.chipText, /needs your answer/i);
  assert.match(r.chipText, /choice/i);
  assert.equal(r.unlockSource, 'prompt');
});

test('resume wait affordance stays hidden for the first second then uses quiet input-paused copy', () => {
  const immediate = deriveResumeState({
    resuming: true,
    elapsedMs: 999,
    waitAffordance: true,
  });
  assert.equal(immediate.chipVisible, false);

  const slim = deriveResumeState({
    resuming: true,
    hasHistorySnapshot: true,
    elapsedMs: 1500,
    waitAffordance: true,
  });
  assert.equal(slim.chipVisible, true);
  assert.equal(slim.chipText, 'Resuming - input paused');

  const detailed = deriveResumeState({
    resuming: true,
    hasHistorySnapshot: true,
    elapsedMs: 11_200,
    waitAffordance: true,
    resume: {
      schemaVersion: 2,
      generation: 3,
      phase: 'loading',
      detail: { detectorMissReason: 'composer-not-detected' },
    },
  });
  assert.equal(detailed.chipText, 'Resuming - input paused');
});

test('detailed loading chip says "checking how to resume" when the interstitial is predicted likely', () => {
  const detailed = deriveResumeState({
    resuming: true,
    hasHistorySnapshot: true,
    elapsedMs: 11_200,
    waitAffordance: true,
    resume: {
      schemaVersion: 2,
      generation: 3,
      phase: 'loading',
      detail: { interstitialLikely: true },
    },
  });
  assert.match(detailed.chipText, /checking how to resume/i);
});

test('the short (<10s) awaiting_user chip uses the truthful "needs your answer" copy', () => {
  const r = deriveResumeState({
    resuming: true,
    resume: {
      schemaVersion: 2,
      generation: 5,
      phase: 'awaiting_user',
      enteredAwaitingUser: true,
      prompt: { kind: 'choice' },
    },
  });
  assert.match(r.chipText, /needs your answer/i);
});

test('unlock source distinguishes server, local byte, stalled, and backstop paths', () => {
  assert.equal(deriveResumeState({
    resuming: true,
    firstLiveByteAt: 10,
  }).unlockSource, 'local-first-byte');
  assert.equal(deriveResumeState({
    resuming: true,
    resume: { schemaVersion: 2, generation: 1, phase: 'streaming', detail: { unlockSource: 'server-streaming' } },
  }).unlockSource, 'server-streaming');
  assert.equal(deriveResumeState({
    resuming: true,
    resume: { schemaVersion: 2, generation: 1, phase: 'streaming', detail: { unlockSource: 'backstop' } },
  }).unlockSource, 'backstop');
  assert.equal(deriveResumeState({
    resuming: true,
    resume: { schemaVersion: 2, generation: 1, phase: 'slow', detail: { stalled: true } },
  }).unlockSource, 'stalled');
  assert.equal(deriveResumeState({
    resuming: true,
    resume: { schemaVersion: 2, generation: 1, phase: 'ready' },
  }).unlockSource, 'server-ready');
});

test('schema v2 readiness is authoritative over client paint heuristics', () => {
  const loading = deriveResumeState({
    resuming: true,
    meaningfulContent: true,
    resume: { schemaVersion: 2, generation: 4, phase: 'loading' },
  });
  assert.notEqual(loading.state, STATES.LIVE);
  assert.equal(loading.inputEnabled, false);

  const ready = deriveResumeState({
    resuming: true,
    meaningfulContent: false,
    resume: { schemaVersion: 2, generation: 4, phase: 'ready' },
  });
  assert.equal(ready.state, STATES.LIVE);
  assert.equal(ready.inputEnabled, true);
});

// The resume-attempt lease is retired -- deleted by title, all asserting the dead lease's
// derived flags:
//   "terminal live readiness is separate from composer readiness"
//   "nested terminal lease requires current socket, resume generation, and process generation"
//   "non-resume and rollout-bypassed sessions do not claim atomic terminal input ownership"
// Replaced with one case proving the output carries no lease key at all, and that a ready
// resume's state/unlockSource (the live contract this module still owns) are unchanged.
test('deriveResumeState output has no lease key, and a ready resume is still LIVE/server-ready', () => {
  const ready = deriveResumeState({
    resuming: true,
    resume: { schemaVersion: 2, generation: 4, phase: 'ready' },
  });
  assert.equal(ready.state, STATES.LIVE);
  assert.equal(ready.unlockSource, 'server-ready');
  for (const key of Object.keys(ready)) {
    assert.doesNotMatch(key, /terminalInput/, `deriveResumeState output must carry no lease key, found: ${key}`);
  }
});

// ---------------------------------------------------------------- slow case

test('slow when the server is still loading past the slow threshold with no live bytes', () => {
  const r = deriveResumeState({
    resuming: true,
    agentType: 'codex',
    serverResumeLoading: true,
    fileSize: 4.2 * 1024 * 1024 * 1024,
    elapsedMs: Resume.SLOW_ELAPSED_MS + 1,
  });
  assert.equal(r.state, STATES.SLOW);
  assert.equal(r.showSlowProgress, true);
  // No history snapshot and no live bytes — this IS the "literally nothing to show" case, so the
  // minimal full cover stays up.
  assert.equal(r.dismissBlocked, true);
  assert.equal(r.inputEnabled, false);
  assert.doesNotMatch(r.progressText, /4\.2 GB/);
  assert.match(r.progressText, /waiting for the agent to become interactive/i);
  assert.equal(r.chipVisible, true);
  assert.doesNotMatch(r.chipText, /4\.2 GB/);
  assert.equal(r.chipText, 'Resuming - input paused');
});

test('slow still shows the skeleton when a history snapshot exists, and no longer blocks the cover', () => {
  const r = deriveResumeState({
    resuming: true,
    agentType: 'codex',
    hasHistorySnapshot: true,
    serverResumeLoading: true,
    fileSize: 2 * 1024 * 1024 * 1024,
    elapsedMs: Resume.SLOW_ELAPSED_MS + 1,
  });
  assert.equal(r.state, STATES.SLOW);
  assert.equal(r.showSkeleton, true);
  assert.equal(r.showSlowProgress, true);
  // A history snapshot is content — the chip tracks progress, the cover does not block it.
  assert.equal(r.dismissBlocked, false);
  assert.equal(r.chipVisible, true);
});

test('not slow before the slow threshold even if the server is loading', () => {
  const r = deriveResumeState({
    resuming: true,
    serverResumeLoading: true,
    hasHistorySnapshot: true,
    elapsedMs: Resume.SLOW_ELAPSED_MS - 1,
  });
  assert.equal(r.state, STATES.PREVIEW);
  assert.equal(r.showSlowProgress, false);
});

test('live bytes beat the slow state — a painting session is not silently loading', () => {
  const r = deriveResumeState({
    resuming: true,
    serverResumeLoading: true,
    firstLiveByteAt: 5,
    elapsedMs: Resume.SLOW_ELAPSED_MS + 5000,
  });
  assert.equal(r.state, STATES.STREAMING);
  assert.equal(r.showSlowProgress, false);
  assert.equal(r.inputEnabled, true);
  assert.equal(r.dismissBlocked, false);
});

// ---------------------------------------------------------------- the blank-page race

test('a blank snapshot mid-resume never advances to live, and the chip never disappears', () => {
  // meaningfulContent stays false (the blank snapshot). Repeated derivations must hold in
  // preview — the chip can never be dismissed as if resume were done. A history snapshot IS
  // paintable content (skeleton/L0 cache frame), so the blocking full cover is
  // correctly absent (dismissBlocked false) — only the corner chip keeps tracking progress.
  const base = { resuming: true, hasHistorySnapshot: true, meaningfulContent: false };
  for (let i = 0; i < 5; i++) {
    const r = deriveResumeState({ ...base, elapsedMs: i * 1000 });
    assert.notEqual(r.state, STATES.LIVE, 'blank snapshot must not reach live');
    assert.equal(r.chipVisible, true, 'blank snapshot must not dismiss the resume chip');
    assert.equal(r.dismissBlocked, false, 'a history snapshot is content — no blocking cover');
  }
});

// dismissBlocked now gates ONLY the minimal full-cover ("nothing to show at all" — no
// history snapshot/L0 frame AND no live byte). Every other non-terminal resume state already has
// something paintable, so the cover must not reappear there — the chip (chipVisible) is the thing
// that keeps tracking resume progress once content exists.
test('dismissBlocked is true only when there is truly nothing paintable yet', () => {
  const blocked = [
    deriveResumeState({ resuming: true }),                                   // spawning: no history, no bytes
    deriveResumeState({ resuming: true, serverResumeLoading: true, elapsedMs: Resume.SLOW_ELAPSED_MS + 1 }), // slow, no history, no bytes
  ];
  for (const r of blocked) assert.equal(r.dismissBlocked, true, `expected blocked in ${r.state}`);

  const unblocked = [
    deriveResumeState({ resuming: false }),                                          // idle
    deriveResumeState({ resuming: true, hasHistorySnapshot: true }),                  // preview: has a snapshot
    deriveResumeState({ resuming: true, hasHistorySnapshot: true, firstLiveByteAt: 1 }), // streaming
    deriveResumeState({ resuming: true, resume: { schemaVersion: 2, generation: 1, phase: 'awaiting_user' } }), // awaiting_user
    deriveResumeState({
      resuming: true,
      hasHistorySnapshot: true,
      resume: { schemaVersion: 2, generation: 1, phase: 'slow', detail: { stalled: true } },
    }), // stalled — bytes already flowed by construction
    deriveResumeState({ resuming: true, meaningfulContent: true }),                   // live
    deriveResumeState({ resuming: true, preflightError: 'x' }),                       // error
  ];
  for (const r of unblocked) assert.equal(r.dismissBlocked, false, `expected unblocked in ${r.state}`);
});

// The old invariant this test protected ("something keeps the user informed a resume is in
// progress and it never silently disappears mid-flight") is now chipVisible's job, not
// dismissBlocked's — the chip covers every non-terminal state, blocked or not.
test('chipVisible stays true across every non-terminal resume state', () => {
  const inFlight = [
    deriveResumeState({ resuming: true }),
    deriveResumeState({ resuming: true, hasHistorySnapshot: true }),
    deriveResumeState({ resuming: true, hasHistorySnapshot: true, firstLiveByteAt: 1 }),
    deriveResumeState({ resuming: true, serverResumeLoading: true, elapsedMs: Resume.SLOW_ELAPSED_MS + 1 }),
    deriveResumeState({ resuming: true, resume: { schemaVersion: 2, generation: 1, phase: 'awaiting_user' } }),
    deriveResumeState({
      resuming: true,
      resume: { schemaVersion: 2, generation: 1, phase: 'slow', detail: { stalled: true } },
    }),
  ];
  for (const r of inFlight) assert.equal(r.chipVisible, true, `expected chip visible in ${r.state}`);

  const done = [
    deriveResumeState({ resuming: false }),
    deriveResumeState({ resuming: true, meaningfulContent: true }),
    deriveResumeState({ resuming: true, preflightError: 'x' }),
  ];
  for (const r of done) assert.equal(r.chipVisible, false, `expected no chip in ${r.state}`);
});

// ---------------------------------------------------------------- copy / strings

test('header text carries the session title in preview', () => {
  const r = deriveResumeState({ resuming: true, hasHistorySnapshot: true, title: 'refactor auth module' });
  assert.match(r.headerText, /refactor auth module/);
});

test('footer is the reconnecting copy while previewing', () => {
  const r = deriveResumeState({ resuming: true, hasHistorySnapshot: true });
  assert.equal(r.footerText, STRINGS.footerReconnecting);
});

test('all user-facing copy lives in the STRINGS map (no empty header in a visible state)', () => {
  assert.ok(STRINGS.footerReconnecting && STRINGS.skeletonHeader);
  const r = deriveResumeState({ resuming: true });
  assert.ok(r.headerText.length > 0);
});

// ---------------------------------------------------------------- skeleton preview lines

test('previewLines returns [] for empty/missing history', () => {
  assert.deepEqual(Resume.previewLines(null), []);
  assert.deepEqual(Resume.previewLines([]), []);
});

test('previewLines keeps only the last N prompts, newest-last', () => {
  const prompts = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const lines = Resume.previewLines(prompts, { max: 3 });
  assert.equal(lines.length, 3);
  assert.deepEqual(lines.map((l) => l.replace(/^[^\w]*/, '')), ['f', 'g', 'h']);
});

test('previewLines truncates long prompts to the width with an ellipsis', () => {
  const long = 'x'.repeat(200);
  const [line] = Resume.previewLines([long], { width: 40 });
  assert.ok(line.length <= 44, 'line within width + marker budget');
  assert.match(line, /…$/);
});

test('previewLines collapses internal whitespace/newlines to single spaces', () => {
  const [line] = Resume.previewLines(['add   rate\n\nlimiting\tto /login']);
  assert.match(line, /add rate limiting to \/login/);
  assert.doesNotMatch(line, /\n|\t|  /);
});

test('previewLines marks each line as a prompt', () => {
  const [line] = Resume.previewLines(['hello']);
  assert.match(line, /hello/);
  assert.ok(line.trimStart().length < line.length || /^\S/.test(line) === false || /[›>]/.test(line),
    'a leading turn marker is present');
});

// ---------------------------------------------------------------- dual export

test('module exposes the dual node/window export shape', () => {
  assert.equal(typeof deriveResumeState, 'function');
  assert.equal(typeof STATES, 'object');
  assert.equal(typeof STRINGS, 'object');
});

// ---------------------------------------------------------------- busy beats waiting
//
// The server's own status bus already drops every blocker reason (input/approval/choice) when
// the provider is mid-turn (_providerActivelyGenerating(), server.js:36387-36396). The client
// makes that a general rule: a resume that parked in awaiting_user — or whose PROMPT_ANSWERED was
// missed — must not keep telling the user "waiting for you" once the live status says the
// provider is running. `signals.liveStatus` is the pre-normalised client field (s._serverLiveStatus
// via normalizeLiveSessionStatus); resume-state.js stays DOM-free and never imports the normaliser.

function awaitingUserSignals(liveStatus) {
  return {
    resuming: true,
    liveStatus,
    resume: { schemaVersion: 2, generation: 5, phase: 'awaiting_user', prompt: { kind: 'choice' } },
  };
}

test('busy (running) suppresses awaitsUser and flips awaitsUserSuppressedByBusy', () => {
  const r = deriveResumeState(awaitingUserSignals('running'));
  assert.equal(r.awaitsUser, false);
  assert.equal(r.awaitsUserSuppressedByBusy, true);
  // Suppression must not blank the chip or say "waiting" — it falls back to whatever
  // ordinary progress copy the (non-AWAITING_USER) derived state carries.
  assert.notEqual(r.state, STATES.AWAITING_USER);
  assert.doesNotMatch(r.chipText, /needs your answer/i);
});

test('a generation-scoped current prompt remains actionable while generic status is running', () => {
  const r = deriveResumeState({
    resuming: true,
    liveStatus: 'running',
    resume: {
      schemaVersion: 2,
      generation: 5,
      phase: 'awaiting_user',
      enteredAwaitingUser: true,
      prompt: {
        kind: 'choice',
        fingerprint: 'resume-cost-choice',
        promptKey: '5:1:resume-cost-choice',
        canSelectStructurally: true,
      },
    },
  });

  assert.equal(r.awaitsUser, true);
  assert.equal(r.awaitsUserSuppressedByBusy, false);
  assert.equal(r.state, STATES.AWAITING_USER);
  assert.equal(r.promptInputEnabled, true);
  assert.equal(r.structuredPrompt, true);
});

test('a real prompt survives — waiting status and unknown/empty status both keep awaitsUser true', () => {
  const waiting = deriveResumeState(awaitingUserSignals('waiting'));
  assert.equal(waiting.awaitsUser, true);
  assert.equal(waiting.awaitsUserSuppressedByBusy, false);
  assert.equal(waiting.state, STATES.AWAITING_USER);
  assert.match(waiting.chipText, /needs your answer/i);

  // Absence of evidence is not evidence of running: an empty/unknown live status must NOT be
  // treated as busy, or a genuine resume prompt would be silently suppressed.
  const unknown = deriveResumeState(awaitingUserSignals(''));
  assert.equal(unknown.awaitsUser, true);
  assert.equal(unknown.awaitsUserSuppressedByBusy, false);
  assert.equal(unknown.state, STATES.AWAITING_USER);

  const missing = deriveResumeState(awaitingUserSignals(undefined));
  assert.equal(missing.awaitsUser, true);
  assert.equal(missing.awaitsUserSuppressedByBusy, false);
});

test('truth table — awaitsUser across every {phase} x {liveStatus} combination', () => {
  const phases = ['awaiting_user', 'ready', 'streaming', 'loading'];
  const statuses = ['running', 'waiting', 'idle', 'resuming', ''];
  // awaitsUser is true iff phase === 'awaiting_user' AND liveStatus !== 'running'. Every other
  // phase is never awaitsUser, regardless of the live status — the resume phase itself must
  // reach awaiting_user before busy-suppression even applies.
  const expected = {
    awaiting_user: { running: false, waiting: true, idle: true, resuming: true, '': true },
    ready: { running: false, waiting: false, idle: false, resuming: false, '': false },
    streaming: { running: false, waiting: false, idle: false, resuming: false, '': false },
    loading: { running: false, waiting: false, idle: false, resuming: false, '': false },
  };
  const rows = [];
  for (const phase of phases) {
    for (const liveStatus of statuses) {
      const r = deriveResumeState({
        resuming: true,
        liveStatus,
        resume: { schemaVersion: 2, generation: 9, phase, prompt: { kind: 'choice' } },
      });
      rows.push({ phase, liveStatus, awaitsUser: r.awaitsUser });
      assert.equal(
        r.awaitsUser,
        expected[phase][liveStatus],
        `phase=${phase} liveStatus=${JSON.stringify(liveStatus)} expected awaitsUser=${expected[phase][liveStatus]} got ${r.awaitsUser}`,
      );
    }
  }
  assert.equal(rows.length, 20, 'truth table must cover all 20 combinations');
});


// The activation-phase / establishedTerminal / stateSyncGap input-lock ladder pinned here (in-flight-activation
// veto, lease_stale deletion, activation_pending/lease_stale assignment counts) exercised
// only `projectInputOwnership`, deleted by a runtime reset and a later change as the dead client-side input
// lock (zero callers in the live client; the live gate is `_terminalInputOwnershipForSession`
// in public/js/terminal/runtime-12.js, which has no activationPhase/establishedTerminal/
// terminalLeaseGranted concept at all). Retired with the function rather than rewritten,
// since there is no live producer of this exact conjunction to re-target onto.
