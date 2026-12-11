'use strict';

// lib/broadcast-payload-memo memoizes the lightweight session-list broadcast payload per session,
// keyed by a cheap in-memory dirty signal. These tests assert the contract the server's broadcast
// loop relies on: an idle session reuses its built payload across broadcasts; any payload-affecting
// mutation (activity, approval transition, title, branch, attention, model, out-of-session
// runtime-work / idle-notify) flips the key so the next broadcast rebuilds; the TTL caps clock-only
// staleness; and native Memda sessions bypass the memo entirely.

const test = require('node:test');
const assert = require('node:assert/strict');

const memo = require('../lib/broadcast-payload-memo');

// Simulate one broadcast pass over a session: read the memo, and on a miss "build" a fresh payload
// (a new object whose identity we can assert on) and store it. Returns { payload, built }.
function broadcastOnce(session, now, builderTag, extras = {}, ttlMs = memo.DEFAULT_TTL_MS) {
  if (memo.isMemoBypass(session)) {
    return { payload: { tag: builderTag, fresh: true }, built: true };
  }
  const key = memo.buildMemoKey(session, extras);
  const hit = memo.readMemo(session, key, now, ttlMs);
  if (hit) return { payload: hit, built: false };
  const payload = { tag: builderTag };
  memo.writeMemo(session, key, payload, now);
  return { payload, built: true };
}

test('idle session reuses the same payload object across broadcasts', () => {
  const s = { id: 'a', type: 'pty', lastActivity: 1000, lastPtyActivity: 1000 };
  const r1 = broadcastOnce(s, 1000, 'build-1');
  const r2 = broadcastOnce(s, 1100, 'build-2');
  assert.equal(r1.built, true, 'first pass builds');
  assert.equal(r2.built, false, 'second pass is a memo hit');
  assert.equal(r1.payload, r2.payload, 'payload object is reference-reused (not rebuilt)');
});

test('a sub-second activity advance within the bucket is a memo HIT (streaming sessions reuse payload)', () => {
  // The whole point of bucketing: a session producing output churns lastPtyActivity every chunk,
  // but those sub-TTL advances do not change any rendered field, so the memo must hold.
  const s = { id: 'a', type: 'pty', lastActivity: 1000, lastPtyActivity: 1000 };
  const r1 = broadcastOnce(s, 1000, 'build-1');
  s.lastActivity = 1200; s.lastPtyActivity = 1200; // new output arrived, same TTL bucket
  const r2 = broadcastOnce(s, 1050, 'build-2');
  assert.equal(r2.built, false, 'same-bucket activity advance reuses the memoized payload');
  assert.equal(r1.payload, r2.payload, 'streaming session is not rebuilt every broadcast');
});

test('an activity advance ACROSS the bucket boundary rebuilds', () => {
  const s = { id: 'a', type: 'pty', lastActivity: 1000, lastPtyActivity: 1000 };
  broadcastOnce(s, 1000, 'build-1');
  s.lastActivity = 2200; s.lastPtyActivity = 2200; // crossed into the next 1s bucket
  const r = broadcastOnce(s, 2200, 'build-2');
  assert.equal(r.built, true, 'crossing the bucket boundary rebuilds to refresh clock-derived fields');
  assert.equal(r.payload.tag, 'build-2');
});

test('a continuously-streaming session rebuilds ~once per TTL window, not every broadcast', () => {
  // Simulate 5 broadcasts/second for 3 seconds with output on every chunk (lastPtyActivity = now).
  // Without bucketing every one of the 15 passes would rebuild; with bucketing it is ~1 per second.
  const s = { id: 'a', type: 'pty', lastActivity: 0, lastPtyActivity: 0 };
  let builds = 0;
  for (let now = 0; now < 3000; now += 200) {
    s.lastActivity = now; s.lastPtyActivity = now; // a chunk arrived this tick
    if (broadcastOnce(s, now, `b-${now}`).built) builds++;
  }
  assert.ok(builds <= 4, `streaming rebuilds capped near TTL cadence (got ${builds}, expected <=4 of 15)`);
});

test('an approval/permission transition is reflected on the immediate next broadcast', () => {
  const s = { id: 'a', type: 'pty', lastActivity: 1000 };
  const r1 = broadcastOnce(s, 1000, 'build-1');
  // Card appears: server sets the waiting fields on the same tick it detects the card.
  s._waitingForInput = true;
  s._waitingForInputAt = 1001;
  s._waitingForInputReason = 'approval';
  const r2 = broadcastOnce(s, 1002, 'build-2');
  assert.notEqual(r1.payload, r2.payload, 'waiting transition is NOT served stale from the memo');
  assert.equal(r2.built, true);
});

test('out-of-session inputs (runtime-work, idle-notify) flip the key', () => {
  const s = { id: 'a', type: 'pty', lastActivity: 1000 };
  broadcastOnce(s, 1000, 'b1', { runtimeWorkSig: '1:0:0:0:0:0' });
  const r2 = broadcastOnce(s, 1010, 'b2', { runtimeWorkSig: '2:0:0:0:0:0' });
  assert.equal(r2.built, true, 'a runtime-work content change rebuilds');

  const s2 = { id: 'b', type: 'pty', lastActivity: 1000 };
  broadcastOnce(s2, 1000, 'b1', { idleNotified: false });
  const r = broadcastOnce(s2, 1010, 'b2', { idleNotified: true, idleNotifiedAt: 1005, idleReason: 'finished' });
  assert.equal(r.built, true, 'idle-notify projection bump rebuilds');
});

test('worktree-status/binding signature flips the key (immediate-broadcast memo correctness)', () => {
  // The immediate broadcast path is the ONLY channel that propagates a worktree badge / workspace
  // binding change. Making that path memo-aware is safe ONLY if a badge/binding move flips the key —
  // the server folds a per-session digest of the two module-scope caches in as worktreeStatusSig.
  const s = { id: 'a', type: 'pty', lastActivity: 1000 };
  broadcastOnce(s, 1000, 'b1', { worktreeStatusSig: 'main|true|clean|0|0#bound|main' });
  const same = broadcastOnce(s, 1010, 'b2', { worktreeStatusSig: 'main|true|clean|0|0#bound|main' });
  assert.equal(same.built, false, 'an unchanged worktree signature is a memo HIT');
  const dirty = broadcastOnce(s, 1020, 'b3', { worktreeStatusSig: 'main|true|dirty|3|1#bound|main' });
  assert.equal(dirty.built, true, 'a worktree badge change (clean→dirty) rebuilds');

  // A binding change alone (worktree half unchanged) must also rebuild.
  const s2 = { id: 'b', type: 'pty', lastActivity: 1000 };
  broadcastOnce(s2, 1000, 'b1', { worktreeStatusSig: '#bound|feature/x' });
  const rebind = broadcastOnce(s2, 1010, 'b2', { worktreeStatusSig: '#mismatch|feature/x' });
  assert.equal(rebind.built, true, 'a workspace-binding status change rebuilds');
});

test('title, branch, attention, and model changes each rebuild', () => {
  for (const mutate of [
    s => { s.title = 'Renamed'; },
    s => { s.branch = 'feature/x'; },
    s => { s._attentionDismissedAt = 2000; },
    s => { s.model_id = 'claude-opus-4-8'; },
    s => { s._titleInfoCache = { at: 5000 }; },
    s => { s._fileInfoPayloadCache = { at: 5000 }; },
    s => { s._tokenSummaryRevision = 2; },
  ]) {
    const s = { id: 'a', type: 'pty', lastActivity: 1000, title: 'Orig', branch: 'main' };
    broadcastOnce(s, 1000, 'b1');
    mutate(s);
    const r = broadcastOnce(s, 1010, 'b2');
    assert.equal(r.built, true, `mutation ${mutate} should rebuild`);
  }
});

// A provenance-only change (model_source,
// with model_id/model_provider unchanged) must still rebuild — a Claude-truth-only mutation
// (e.g. transcript:turn replacing db:restore) would otherwise be served stale from the memo.
test('a model provenance change (model_source) alone rebuilds', () => {
  const s = {
    id: 'a', type: 'pty', lastActivity: 1000,
    model_id: 'claude-opus-4-8', model_provider: 'anthropic',
    model_selected: 'claude-opus-4-8', model_source: 'db:restore', model_observed_at: 100, model_last_turn: '',
  };
  broadcastOnce(s, 1000, 'b1');
  s.model_source = 'transcript:identity';
  const r = broadcastOnce(s, 1010, 'b2');
  assert.equal(r.built, true, 'model_source change alone rebuilds even with model_id/model_provider unchanged');
});

test('a materialized token-summary revision invalidates the whole session payload', () => {
  const s = { id: 'tokens', type: 'pty', lastActivity: 1000, _tokenSummaryRevision: 1 };
  const before = broadcastOnce(s, 1000, 'before-compact');
  s._tokenSummaryRevision = 2;
  const after = broadcastOnce(s, 1010, 'after-compact');

  assert.equal(after.built, true, 'a new token projection must not reuse the pre-compact payload');
  assert.notEqual(after.payload, before.payload);
});

test('TTL caps clock-only staleness even when the key is unchanged', () => {
  const s = { id: 'a', type: 'pty', lastActivity: 1000 };
  broadcastOnce(s, 1000, 'b1');
  const within = broadcastOnce(s, 1000 + memo.DEFAULT_TTL_MS - 1, 'b2');
  assert.equal(within.built, false, 'within TTL: still a hit');
  const beyond = broadcastOnce(s, 1000 + memo.DEFAULT_TTL_MS + 1, 'b3');
  assert.equal(beyond.built, true, 'beyond TTL: rebuilds to refresh clock-derived fields');
});

test('native Memda sessions bypass the memo (always rebuilt fresh)', () => {
  const s = { id: 'w', type: 'memda', lastActivity: 1000 };
  assert.equal(memo.isMemoBypass(s), true);
  const r1 = broadcastOnce(s, 1000, 'b1');
  const r2 = broadcastOnce(s, 1000, 'b2');
  assert.equal(r1.built, true);
  assert.equal(r2.built, true, 'memda never serves from the memo');
  assert.notEqual(r1.payload, r2.payload);
});

// The session payload carries lead_route
// ({ route_id, model }). Two sessions differing ONLY in that projection must key differently,
// or a route applied/cleared on a relaunch is served stale from the memo within its TTL.
test('a lead_route change alone rebuilds the payload', () => {
  const mk = (leadRoute) => ({ id: 'a', type: 'pty', lastActivity: 1000, model_id: 'deepseek-v4p1-flash', model_provider: 'r1', lead_route: leadRoute });

  // Applying a route (native -> routed) rebuilds even though model_id/model_provider are unchanged.
  const toRouted = mk(null);
  broadcastOnce(toRouted, 1000, 'b1');
  toRouted.lead_route = { route_id: 'r1', model: 'deepseek-v4p1-flash' };
  assert.equal(broadcastOnce(toRouted, 1010, 'b2').built, true, 'applying a route rebuilds');

  // An unchanged lead_route is a memo HIT.
  const unchanged = mk({ route_id: 'r1', model: 'deepseek-v4p1-flash' });
  broadcastOnce(unchanged, 1000, 'b1');
  assert.equal(broadcastOnce(unchanged, 1010, 'b2').built, false, 'an unchanged lead_route is a memo HIT');

  // A different route_id rebuilds.
  const otherRoute = mk({ route_id: 'r1', model: 'deepseek-v4p1-flash' });
  broadcastOnce(otherRoute, 1000, 'b1');
  otherRoute.lead_route = { route_id: 'r2', model: 'deepseek-v4p1-flash' };
  assert.equal(broadcastOnce(otherRoute, 1010, 'b2').built, true, 'a different route_id rebuilds');

  // Clearing the route (routed -> native) rebuilds.
  const cleared = mk({ route_id: 'r1', model: 'deepseek-v4p1-flash' });
  broadcastOnce(cleared, 1000, 'b1');
  cleared.lead_route = null;
  assert.equal(broadcastOnce(cleared, 1010, 'b2').built, true, 'clearing the route rebuilds');

  // A different model on the same route_id rebuilds too.
  const otherModel = mk({ route_id: 'r1', model: 'deepseek-v4p1-flash' });
  broadcastOnce(otherModel, 1000, 'b1');
  otherModel.lead_route = { route_id: 'r1', model: 'glm-5.3' };
  assert.equal(broadcastOnce(otherModel, 1010, 'b2').built, true, 'a different route model rebuilds');
});

// The payload carries subagent_pick
// ({ kind, model, source, reason? }). Two sessions differing ONLY in that projection must key
// differently, or a relaunch that changes the pick class is served stale from the memo within its TTL.
test('a subagent_pick change alone rebuilds the payload', () => {
  const mk = (subagentPick) => ({ id: 'a', type: 'pty', lastActivity: 1000, model_id: 'deepseek-v4p1-flash', model_provider: 'r1', subagent_pick: subagentPick });

  // Applying a pick (none -> native) rebuilds even though model_id/model_provider are unchanged.
  const toNative = mk(null);
  broadcastOnce(toNative, 1000, 'b1');
  toNative.subagent_pick = { kind: 'native', model: 'haiku', source: 'default' };
  assert.equal(broadcastOnce(toNative, 1010, 'b2').built, true, 'applying a pick rebuilds');

  // An unchanged subagent_pick is a memo HIT.
  const unchanged = mk({ kind: 'native', model: 'haiku', source: 'default' });
  broadcastOnce(unchanged, 1000, 'b1');
  assert.equal(broadcastOnce(unchanged, 1010, 'b2').built, false, 'an unchanged subagent_pick is a memo HIT');

  // A different kind rebuilds.
  const otherKind = mk({ kind: 'native', model: 'haiku', source: 'default' });
  broadcastOnce(otherKind, 1000, 'b1');
  otherKind.subagent_pick = { kind: 'routed', model: 'haiku', source: 'default' };
  assert.equal(broadcastOnce(otherKind, 1010, 'b2').built, true, 'a different kind rebuilds');

  // Clearing the pick (native -> none) rebuilds.
  const cleared = mk({ kind: 'native', model: 'haiku', source: 'default' });
  broadcastOnce(cleared, 1000, 'b1');
  cleared.subagent_pick = null;
  assert.equal(broadcastOnce(cleared, 1010, 'b2').built, true, 'clearing the pick rebuilds');

  // A different model on the same kind rebuilds too.
  const otherModel = mk({ kind: 'native', model: 'haiku', source: 'default' });
  broadcastOnce(otherModel, 1000, 'b1');
  otherModel.subagent_pick = { kind: 'native', model: 'sonnet', source: 'default' };
  assert.equal(broadcastOnce(otherModel, 1010, 'b2').built, true, 'a different pick model rebuilds');
});

test('a session with no id is treated as bypass (never memoized)', () => {
  assert.equal(memo.isMemoBypass({ type: 'pty' }), true);
  assert.equal(memo.isMemoBypass(null), true);
});

// ---- session-model authority and display -----------------------------
// The lightweight session payload gains the canonical three-field authority envelope
// `{model_owner, model_observation_health, model_switch_event}`. That envelope is a whole nested
// object, so the memo may NOT discover it by hashing the ledger/transcript on this hot path: the
// caller folds a PRECOMPUTED bounded string in as `extras.modelPublicSignature`, and `buildMemoKey`
// must include it verbatim. The old `s.model_state?.owner?.providerSessionId` probe was an
// incorrect accessor (ledger owner fields are top-level), so a nested foreign object must not move
// the key on its own.

// Required lazily inside each case (the house style for a module introduced by the change under
// test) so a not-yet-implemented helper cannot take the PRE-EXISTING memo tests down with it.
function publicProjectionModule() { return require('../lib/coding-session-model-public'); }

const OWNER = Object.freeze({
  ctmSessionId: 'a', agentType: 'claude', providerSessionId: 'thread-1', processGeneration: 2,
});

function authorityFields({ owner = OWNER, health, switchEvent = null } = {}) {
  return publicProjectionModule().publicModelFields({
    owner,
    health: health || { status: 'current', reason: null, owner, lastSuccessRevision: 7 },
    switchEvent,
  });
}

// The REAL production path for the memo's extra: the pure bounded signature of the exact normalized
// projection `runtime.publicFields` returns, at the top-level ledger revision.
function memoExtraFor(fields, ledgerRevision) {
  return { modelPublicSignature: publicProjectionModule().publicModelSignature(fields, ledgerRevision) };
}

function memoKeyFor(session, fields, ledgerRevision, extras = {}) {
  return memo.buildMemoKey(session, { ...memoExtraFor(fields, ledgerRevision), ...extras });
}

test('the precomputed modelPublicSignature is included verbatim in the memo key', () => {
  const s = { id: 'a', type: 'pty', lastActivity: 1000 };
  const key = memoKeyFor(s, authorityFields(), 7);
  assert.equal(typeof key, 'string');
  assert.ok(key.includes(publicProjectionModule().publicModelSignature(authorityFields(), 7)),
    'the bounded signature participates in the key verbatim');
  assert.ok(key.length < 4096, 'the key stays bounded (no whole-ledger/transcript stringification)');
});

test('a health-only authority change misses the memo; equal authority is a HIT', () => {
  const s = { id: 'a', type: 'pty', lastActivity: 1000 };
  const current = authorityFields();
  const partial = authorityFields({ health: { status: 'partial', reason: 'scan_partial', owner: OWNER, lastSuccessRevision: 7 } });

  const r1 = broadcastOnce(s, 1000, 'b1', memoExtraFor(current, 7));
  assert.equal(r1.built, true);

  // Health-only change: no owner/thread/generation move, and the ledger revision is unchanged.
  const r2 = broadcastOnce(s, 1010, 'b2', memoExtraFor(partial, 7));
  assert.equal(r2.built, true, 'a health-only change is NOT served stale from the memo');
  assert.notEqual(r2.payload, r1.payload);

  // The identical normalized projection (a NEW object allocation) is an equality HIT.
  const r3 = broadcastOnce(s, 1020, 'b3', memoExtraFor(authorityFields(), 7));
  assert.equal(r3.built, true, 'returning to the previous health is a semantic change, so it rebuilds');
  const r4 = broadcastOnce(s, 1030, 'b4', memoExtraFor(authorityFields(), 7));
  assert.equal(r4.built, false, 'repeated equal authority is a memo HIT');
  assert.equal(r3.payload, r4.payload);
});

test('an event-only authority change misses the memo; replaying the same event is silent', () => {
  const s = { id: 'a', type: 'pty', lastActivity: 1000 };
  const event = (id) => ({
    owner: OWNER, hook: 'PostModelSwitch', providerSource: 'cli', fromModel: 'claude-sonnet-5',
    toModel: 'claude-opus-5', requestedModel: null, receivedAtMs: 1000, observationRevision: 7, evidenceId: 'e-1', id,
  });
  broadcastOnce(s, 1000, 'b1', memoExtraFor(authorityFields({ switchEvent: event(4) }), 7));
  const changed = broadcastOnce(s, 1010, 'b2', memoExtraFor(authorityFields({ switchEvent: event(5) }), 7));
  assert.equal(changed.built, true, 'an accepted event-only change rebuilds');
  const replay = broadcastOnce(s, 1020, 'b3', memoExtraFor(authorityFields({ switchEvent: event(5) }), 7));
  assert.equal(replay.built, false, 'an equal event replay is silent');
});

test('thread, generation and owner changes each rebuild even at an equal public-health revision', () => {
  const s = { id: 'a', type: 'pty', lastActivity: 1000 };
  const base = authorityFields();
  broadcastOnce(s, 1000, 'b1', memoExtraFor(base, 7));
  for (const [label, owner] of [
    ['provider thread', { ...OWNER, providerSessionId: 'thread-2' }],
    ['process generation', { ...OWNER, processGeneration: 3 }],
    ['ctm session', { ...OWNER, ctmSessionId: 'a-other' }],
    ['agent type', { ...OWNER, agentType: 'codex' }],
  ]) {
    const next = authorityFields({ owner });
    assert.notEqual(memo.buildMemoKey(s, memoExtraFor(base, 7)), memo.buildMemoKey(s, memoExtraFor(next, 7)), `${label} is distinguished`);
  }
  // A legitimate generation 0 is a real owner, not "unknown".
  const zero = authorityFields({ owner: { ...OWNER, processGeneration: 0 } });
  assert.notEqual(memo.buildMemoKey(s, memoExtraFor(base, 7)), memo.buildMemoKey(s, memoExtraFor(zero, 7)),
    'generation zero is preserved as a distinct owner');
});

test('the top-level ledger revision participates independently of the authority signature', () => {
  const s = { id: 'a', type: 'pty', lastActivity: 1000 };
  broadcastOnce(s, 1000, 'b1', memoExtraFor(authorityFields(), 7));
  const bumped = broadcastOnce(s, 1010, 'b2', memoExtraFor(authorityFields(), 8));
  assert.equal(bumped.built, true, 'a ledger-revision bump alone rebuilds');
});

test('a nested model_state.owner.providerSessionId mutation alone does not move the key', () => {
  // The old key read `s.model_state?.owner?.providerSessionId`, an accessor that is never
  // populated (ledger owner fields are TOP-LEVEL). With the precomputed signature in place, a
  // nested foreign object is not part of the key and must not churn the memo.
  const s = {
    id: 'a', type: 'pty', lastActivity: 1000, model_id: 'claude-opus-5', model_provider: 'anthropic',
    model_state: { ctmSessionId: 'a', agentType: 'claude', providerSessionId: 'thread-1', processGeneration: 2, revision: 7 },
  };
  const extras = memoExtraFor(authorityFields(), 7);
  broadcastOnce(s, 1000, 'b1', extras);
  s.model_state = { ...s.model_state, owner: { providerSessionId: 'a-foreign-thread' } };
  const after = broadcastOnce(s, 1010, 'b2', extras);
  assert.equal(after.built, false, 'a nested model_state.owner object is not the authority source any more');
});

test('unrelated ledger content is not part of the key (no whole-ledger hashing on the hot path)', () => {
  const base = {
    id: 'a', type: 'pty', lastActivity: 1000, model_id: 'claude-opus-5', model_provider: 'anthropic',
    model_state: { ctmSessionId: 'a', agentType: 'claude', providerSessionId: 'thread-1', processGeneration: 2, revision: 7 },
  };
  const extras = memoExtraFor(authorityFields(), 7);
  const small = memo.buildMemoKey(base, extras);
  const fat = memo.buildMemoKey({
    ...base,
    model_state: { ...base.model_state, facts: 'x'.repeat(50_000) },
  }, extras);
  assert.equal(fat, small, 'the key is a function of the bounded signature, not the ledger contents');
  assert.ok(fat.length < 4096, 'and it stays bounded');
});

test('a caller that passes no modelPublicSignature keeps the previous key behavior', () => {
  const s = { id: 'a', type: 'pty', lastActivity: 1000 };
  broadcastOnce(s, 1000, 'b1');
  const r = broadcastOnce(s, 1010, 'b2');
  assert.equal(r.built, false, 'an unchanged legacy session is still a memo HIT');
  assert.equal(memo.buildMemoKey(s, {}), memo.buildMemoKey(s, { modelPublicSignature: '' }),
    'an absent signature and an empty signature are the same claim');
});

test('a real runtime projection round-trips through JSON into the memo key', async () => {
  const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
  const session = {
    id: 'ctm-real', cmd: 'claude', cwd: '/work', type: 'pty', lastActivity: 1000,
    _claudeSessionId: 'thread-1', agentSessionId: 'thread-1', _modelProcessGeneration: 2,
  };
  /*
   * The COMPLETE canonical fact shape the existing state validator requires: every key present
   * (`effort`/`sourceRevision` may be null but must exist), an allowed source for claude/selection, and a
   * finite `observedAtMs`. A partial shape is genuinely invalid and would (correctly) fail closed.
   */
  const state = {
    ctmSessionId: 'ctm-real', agentType: 'claude', providerSessionId: 'thread-1', processGeneration: 2,
    revision: 3,
    selection: { value: 'claude-opus-5', providerId: 'anthropic', selectionKind: 'concrete', effort: null,
      source: 'transcript:identity', sourceRevision: null, observedAtMs: 1000 },
    resolved: null, lastCompletedTurn: null,
  };
  const runtime = createCodingSessionModelRuntime({
    getSession: (id) => (String(id) === session.id ? session : undefined),
    requestOwner: async () => ({ changed: false, revision: state.revision, state }),
    broadcast: () => {}, reportDiagnostic: () => {},
  });
  /*
   * A bare `applyResult` with no private collector/hook/hydrate
   * origin is NOT a successful collector read, so this fixture uses the actual HYDRATE origin over
   * matching stored facts. That yields a real (qualified, non-current) envelope without pretending
   * freshness the producer never established.
   */
  await runtime.hydrate(session);
  const fields = runtime.publicFields(session);
  assert.ok(fields && fields.model_owner, 'the real runtime produced a public projection');
  assert.equal(fields.model_observation_health.status, 'restored', 'matching stored facts restore a qualified state');
  assert.equal(runtime.publicSignature(session),
    publicProjectionModule().publicModelSignature(fields, session.model_state.revision),
    'publicSignature is exactly the bounded signature of the public projection at the top-level ledger revision');
  // The memo extra the server folds in is the SAME normalized data after a wire round trip, so the key
  // is stable across a JSON serialize/parse of the projection.
  const roundTripped = JSON.parse(JSON.stringify(fields));
  assert.equal(
    memo.buildMemoKey(session, memoExtraFor(roundTripped, session.model_state.revision)),
    memo.buildMemoKey(session, memoExtraFor(fields, session.model_state.revision)),
    'an equal normalized projection yields an equal memo key after a JSON round trip',
  );
  broadcastOnce(session, 1000, 'b1', memoExtraFor(roundTripped, session.model_state.revision));
  assert.equal(broadcastOnce(session, 1010, 'b2', memoExtraFor(fields, session.model_state.revision)).built, false,
    'the real projection is memo-stable while nothing changed');
});

test('legal maximum-bound identifiers and event strings stay fully distinguished', () => {
  // The owner/event text cap is 256 UTF-8 BYTES, so this is LEGAL input, not a malformed one: a
  // character-prefix signature would hide every later field behind the first 1 KiB.
  const long = (ch) => ch.repeat(256);
  const owner = { ctmSessionId: long('c'), agentType: 'claude', providerSessionId: long('p'), processGeneration: 7 };
  const health = { status: 'current', reason: null, owner, lastSuccessRevision: 9 };
  const event = (id) => ({ owner, hook: 'PostModelSwitch', providerSource: long('s'), fromModel: long('f'),
    toModel: long('t'), requestedModel: null, receivedAtMs: 1, observationRevision: 1, evidenceId: long('e'), id });
  const fieldsFor = (id) => publicProjectionModule().publicModelFields({ owner, health, switchEvent: event(id) });
  const idEleven = fieldsFor(11);
  const idTwelve = fieldsFor(12);
  assert.notEqual(publicProjectionModule().publicModelSignature(idEleven, 9),
    publicProjectionModule().publicModelSignature(idTwelve, 9),
    'an event-ID-only change is still visible at the legal bound');

  const s = { id: 'a', type: 'pty', lastActivity: 1000 };
  broadcastOnce(s, 1000, 'b1', memoExtraFor(idEleven, 9));
  assert.equal(broadcastOnce(s, 1010, 'b2', memoExtraFor(idTwelve, 9)).built, true,
    'and the REAL memo misses on it');
  assert.equal(broadcastOnce(s, 1020, 'b3', memoExtraFor(idTwelve, 9)).built, false, 'while the equal state hits');
});

// ── the shared agent-type helper ────────────────────
// The OLD inline agent-type expression, verbatim from the two call sites, against the same S
// collaborators. The shared helper (`_agentTypeForSession` in server/parts/44-session-payload.js,
// reached from server/parts/46-heartbeat-token.js as `_heartbeatAgentType`) must equal it, memoize,
// and recompute when `s.cmd` changes.
//
// These two cases live here, not in broadcast-payload-memo-runtime-sig.test.js: they exercise the
// server parts, and this file already reaches that closure (its `../lib/coding-session-model-runtime`
// case imports the launch-model chain up to `lib/native-lead-settings-argv.js`), so adding them here
// grows no source file's test reach. Requires stay lazy, as the rest of this file's.
test('the shared agent-type helper matches the old expression on every listed shape', () => {
  const S = require('../server/state');
  const sessionPayload = require('../server/parts/44-session-payload');
  const heartbeatToken = require('../server/parts/46-heartbeat-token');
  const oldAgentType = (s) => (s.type === 'memda' ? 'memda' : (S.normalizeAgentType(s.agentType || s._providerId) || S.detectAgentType(s.cmd || '')));
  const saved = { normalizeAgentType: S.normalizeAgentType, detectAgentType: S.detectAgentType };
  let detectCalls = 0;
  S.normalizeAgentType = (v) => (v === 'claude' || v === 'codex' ? v : '');
  S.detectAgentType = (cmd) => {
    detectCalls += 1;
    const c = String(cmd || '').toLowerCase();
    if (/^(?:\S*\/)?dsh(?:\s|$)/.test(c)) return 'dsh';
    if (c.includes('claude')) return 'claude';
    if (c.includes('codex')) return 'codex';
    return '';
  };
  try {
    const cases = [
      ['memda type', { type: 'memda' }],
      ['agentType set', { type: 'pty', agentType: 'codex' }],
      ['_providerId set', { type: 'pty', _providerId: 'claude' }],
      ['cmd claude --x', { type: 'pty', cmd: 'claude --x' }],
      ['cmd codex', { type: 'pty', cmd: 'codex' }],
      ['cmd /usr/bin/dsh', { type: 'pty', cmd: '/usr/bin/dsh' }],
      ['empty cmd', { type: 'pty', cmd: '' }],
    ];
    for (const [label, s] of cases) {
      // A fresh object each time so the memo cache is not what makes the sites agree.
      assert.equal(sessionPayload._agentTypeForSession({ ...s }), oldAgentType({ ...s }), label);
      assert.equal(heartbeatToken._heartbeatAgentType({ ...s }), oldAgentType({ ...s }), `${label} (heartbeat)`);
    }
    assert.equal(heartbeatToken._heartbeatAgentType({ type: 'pty', cmd: '' }), '', 'no trailing shell fallback at the heartbeat site');
  } finally {
    S.normalizeAgentType = saved.normalizeAgentType;
    S.detectAgentType = saved.detectAgentType;
  }
  assert.ok(detectCalls > 0, 'the stub detector actually ran');
});

test('the helper recomputes only when an input changes (and then does)', () => {
  const S = require('../server/state');
  const sessionPayload = require('../server/parts/44-session-payload');
  const saved = { normalizeAgentType: S.normalizeAgentType, detectAgentType: S.detectAgentType };
  let reads = 0;
  S.normalizeAgentType = (v) => (v === 'claude' || v === 'codex' ? v : '');
  S.detectAgentType = (cmd) => { reads += 1; const c = String(cmd || '').toLowerCase(); return c.includes('codex') ? 'codex' : (c.includes('claude') ? 'claude' : ''); };
  try {
    const s = { type: 'pty', cmd: 'claude --x' };
    assert.equal(sessionPayload._agentTypeForSession(s), 'claude');
    const afterFirst = reads;
    assert.equal(sessionPayload._agentTypeForSession(s), 'claude', 'same inputs -> cached value');
    assert.equal(reads, afterFirst, 'a memo hit must not re-run the detector');
    s.cmd = 'codex';
    assert.equal(sessionPayload._agentTypeForSession(s), 'codex', 'changed cmd recomputes');
    assert.ok(reads > afterFirst, 'the detector ran again after the input changed');
  } finally {
    S.normalizeAgentType = saved.normalizeAgentType;
    S.detectAgentType = saved.detectAgentType;
  }
});

test('a separator-bearing owner cannot collide with a different owner tuple', () => {
  // Both are legal owner texts under the existing contract; a naive `join('\u0001')` encoding would
  // give them the same key.
  const left = { ctmSessionId: 'a\u0001claude\u0001b', agentType: 'codex', providerSessionId: 'c', processGeneration: 1 };
  const right = { ctmSessionId: 'a', agentType: 'claude', providerSessionId: 'b\u0001codex\u0001c', processGeneration: 1 };
  const fieldsFor = (owner) => publicProjectionModule().publicModelFields({
    owner, health: { status: 'current', reason: null, owner, lastSuccessRevision: 1 }, switchEvent: null,
  });
  const leftFields = fieldsFor(left);
  const rightFields = fieldsFor(right);
  assert.notEqual(publicProjectionModule().publicModelSignature(leftFields, 1),
    publicProjectionModule().publicModelSignature(rightFields, 1), 'the scalar tuple encoding is unambiguous');
  const s = { id: 'a', type: 'pty', lastActivity: 1000 };
  broadcastOnce(s, 1000, 'b1', memoExtraFor(leftFields, 1));
  assert.equal(broadcastOnce(s, 1010, 'b2', memoExtraFor(rightFields, 1)).built, true,
    'and the real memo separates them');
});
