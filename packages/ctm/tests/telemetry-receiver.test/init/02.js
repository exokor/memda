const S = require('../state');
const pmakeHarness = require('../parts/01-make-harness');
const assert = require('node:assert');



// ── the sessions-map fence and strict identifier rejection ──

S.test('a delayed legacy dispatch is fenced when the SESSION MAP entry was replaced, even with identical properties', async () => {
  const original = { id: 's-claude', sessionToken: null };
  const sessions = new Map([['s-claude', original]]);
  const frames = [];
  const native = [];
  S.receiver.init(
    (msg) => frames.push(msg), () => sessions,
    (capture) => { sessions.get('s-claude')._capturedToken = capture; }, () => {}, () => {},
    undefined, undefined,
    (...args) => { native.push(args); return Promise.resolve(); },
  );
  let releaseLink;
  original._sessionTokenLinkPromise = new Promise((resolve) => { releaseLink = resolve; });
  S.receiver.hookClaude('model', {
    ctm_id: 's-claude', session_id: 'legacy-root', hook_event_name: 'PostModelSwitch', to_model: 'claude-opus-5',
  });
  assert.equal(native.length, 0, 'the link promise holds the dispatch');
  // A replacement session object with the SAME id and the SAME (absent) generation, so every
  // property a fields-only check inspects is identical — only the map identity changed.
  const replacement = { id: 's-claude', sessionToken: null };
  sessions.set('s-claude', replacement);
  releaseLink();
  await original._sessionTokenLinkPromise;
  await Promise.resolve();
  assert.equal(native.length, 0, 'the replacement never receives the delayed native callback');
  assert.equal(original.sessionToken, 'legacy-root', 'the pre-swap session kept its own token');
  assert.equal(replacement.sessionToken, null, 'and no token/model attribution leaked to the replacement');
  assert.equal(replacement.model_id, undefined);
});

S.test('a malformed direct session_id is rejected before any token capture or forward', () => {
  const session = { id: 's-claude', sessionToken: null };
  const h = pmakeHarness.addNativeHarness(session);
  S.receiver.hookClaude('model', {
    ctm_id: 's-claude', session_id: { nested: true }, hook_event_name: 'PostModelSwitch', to_model: 'claude-opus-5',
  });
  assert.equal(h.native.length, 0);
  assert.strictEqual(session.sessionToken, null, 'no "[object Object]" resume token was captured');
});

S.test("a malformed identifier inside an older wrapper's embedded payload is rejected too", () => {
  const session = { id: 's-claude', sessionToken: null };
  const h = pmakeHarness.addNativeHarness(session);
  S.receiver.hookClaude('model', {
    ctm_id: 's-claude', hook_event_name: 'PostModelSwitch', to_model: 'claude-opus-5',
    payload: JSON.stringify({ session_id: 'root-embedded', agent_id: { nested: true } }),
  });
  assert.equal(h.native.length, 0);
  assert.strictEqual(session.sessionToken, null);
});

S.test('a malformed switch field blocks only the switch evidence, not the session linkage', () => {
  const session = { id: 's-claude', sessionToken: null };
  const h = pmakeHarness.addNativeHarness(session);
  S.receiver.hookClaude('model', {
    ctm_id: 's-claude', session_id: 'root-switch', hook_event_name: 'PostModelSwitch',
    to_model: { name: 'claude-opus-5' }, requested_model: null,
  });
  assert.equal(h.native.length, 0, 'no switch evidence is forwarded for a malformed to_model');
  assert.strictEqual(session.sessionToken, 'root-switch', 'the provider thread is still linked');
});

S.test('caller mutation during the link wait cannot retarget the frozen provider id', async () => {
  const session = { id: 's-claude', sessionToken: null };
  const h = pmakeHarness.addNativeHarness(session);
  let releaseLink;
  session._sessionTokenLinkPromise = new Promise((resolve) => { releaseLink = resolve; });
  const caller = {
    ctm_id: 's-claude', session_id: 'root-original', hook_event_name: 'PostModelSwitch', to_model: 'claude-opus-5',
  };
  S.receiver.hookClaude('model', caller);
  caller.session_id = 'root-mutated';
  caller.to_model = 'gpt-6.1-sol';
  caller.hook_event_name = 'SessionStart';
  releaseLink();
  await session._sessionTokenLinkPromise;
  await Promise.resolve();
  assert.equal(h.native.length, 1);
  assert.equal(h.native[0][3].session_id, 'root-original');
  assert.equal(h.native[0][3].to_model, 'claude-opus-5');
  assert.equal(h.native[0][3].hook_event_name, 'PostModelSwitch');
});

// ── a malformed generation is an owner rejection, not an absence ──

S.test('a malformed direct or embedded process_generation is refused before any token capture, callback or model write', () => {
  const cases = [
    ['direct-object', { process_generation: { generation: 4 } }],
    ['direct-array', { process_generation: [4] }],
    ['direct-false', { process_generation: false }],
    ['embedded-object', { payload: JSON.stringify({ session_id: 'root-gen', process_generation: { generation: 4 } }) }],
    ['embedded-array', { payload: JSON.stringify({ session_id: 'root-gen', process_generation: [4] }) }],
    ['embedded-false', { payload: JSON.stringify({ session_id: 'root-gen', process_generation: false }) }],
  ];
  for (const [label, extra] of cases) {
    const session = { id: 's-claude', sessionToken: null };
    const h = pmakeHarness.addNativeHarness(session);
    S.receiver.hookClaude('model', {
      ctm_id: 's-claude', session_id: 'root-gen',
      hook_event_name: 'PostModelSwitch', to_model: 'claude-opus-5', ...extra,
    });
    assert.equal(h.native.length, 0, `${label}: no native callback`);
    assert.strictEqual(session.sessionToken, null, `${label}: no token capture`);
    assert.equal(session.model_id, undefined, `${label}: no model write`);
    assert.equal(session.model_switch_event, undefined, `${label}: no switch evidence`);
  }
});

S.test('an explicit null or genuinely absent process_generation keeps the legacy path', () => {
  for (const [label, extra, sessionExtra] of [
    ['absent', {}, {}],
    ['null', { process_generation: null }, {}],
    ['embedded-null', { payload: JSON.stringify({ process_generation: null }) }, {}],
    ['matching-scalar', { process_generation: 0 }, { _modelProcessGeneration: 0 }],
  ]) {
    const session = { id: 's-claude', sessionToken: null, ...sessionExtra };
    const h = pmakeHarness.addNativeHarness(session);
    S.receiver.hookClaude('model', {
      ctm_id: 's-claude', session_id: 'root-legacy',
      hook_event_name: 'PostModelSwitch', to_model: 'claude-opus-5', ...extra,
    });
    assert.equal(h.native.length, 1, `${label}: a legacy/valid generation still forwards`);
    assert.strictEqual(session.sessionToken, 'root-legacy', `${label}: the provider thread links`);
  }
});

// ─── An API-error turn end (StopFailure) closes the turn like Stop ──────────────
// Claude Code fires `StopFailure` instead of `Stop` when a turn ends on an API error; the preset
// installs it on the same `stop` route (bin/claude-hook.js forwards whatever arrived on argv), so
// the receiver must close the turn on this payload exactly as it does for `Stop`.
S.test('a StopFailure payload with no prompt_id closes the turn and its AGENT_TURN_END evidence reaches the ledger', (t) => {
  // lib/telemetry-receiver.js:defers terminal.capture by 500 ms on a global setTimeout; drive it on the mock clock.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { EVIDENCE, SessionStatusLedger } = require('../../../lib/session-status-ledger');
  const h = pmakeHarness.makeHarness();
  h.add('s-claude');

  // A real ledger, wired the way lib/session-status-runtime.js builds one: the server records each
  // broadcast frame's non-enumerable `ledger` evidence on it (the same object the receiver emits).
  const ledger = new SessionStatusLedger({ sessionId: 's-claude', providerId: 'claude-code' });
  S.receiver.hookClaude('start', { ctm_id: 's-claude', prompt_id: 'p-open' });
  const openFrame = h.frames.find((f) => f.type === 'session.status' && f.working);
  assert.ok(openFrame && openFrame.ledger, 'fixture: the turn start carries ledger evidence');
  ledger.record(openFrame.ledger.kind, { at: Date.now(), source: openFrame.ledger.source, meta: openFrame.ledger.meta });
  assert.ok(ledger.providerTurnView().open, 'fixture: the provider turn is open');

  const before = h.frames.length;
  const r = S.receiver.hookClaude('stop', {
    ctm_id: 's-claude',
    payload: JSON.stringify({ hook_event_name: 'StopFailure', error: 'overloaded' }),
  });
  assert.notStrictEqual(r.stale, true, 'a StopFailure carries no prompt_id: absent ids close, they are never stale');
  const close = h.frames.slice(before).find((f) => f.type === 'session.status' && f.working === false);
  assert.ok(close, 'the turn closes (working=false broadcast)');
  assert.strictEqual(close.ledger.kind, EVIDENCE.AGENT_TURN_END, 'the AGENT_TURN_END evidence is emitted');
  assert.strictEqual(close.ledger.source, 'hook-stop');

  ledger.record(close.ledger.kind, { at: Date.now(), source: close.ledger.source, meta: close.ledger.meta });
  assert.strictEqual(ledger.providerTurn, null, 'recording the emitted evidence clears the ledger provider turn');
  assert.strictEqual(ledger.providerTurnView(), null);
  t.mock.timers.tick(500);
});

// ─── captureMemoryHookIdentity — the ONE native-hook identity write ────────────────
//
// The provider bridges (Codex `agent-memory-hook`, Gemini `BeforeAgent`, Cursor `beforeSubmitPrompt`)
// POST /api/agent-memory/context with `origin: 'native-hook'` BEFORE any telemetry has arrived for the
// session, so the broker — which reads identity off `sessionToken`/`_claudeSessionId` — would refuse
// the very first turn. This is the one write that closes the gap, and these tests pin its fence:
// a claim is only ever accepted for the CURRENT map entry, the agent type the session actually runs,
// the session's own process generation, a root turn, and a non-conflicting identity.

S.IDENTITY_INPUT = { client: 'codex', session_id: 'thread-fresh', process_generation: 7 };

S.test('a fresh codex first turn captures the provider thread through the shared token path and emits no turn signal', () => {
  const h = pmakeHarness.makeHarness();
  h.add('mem-codex-fresh', { cmd: 'codex', _modelProcessGeneration: 7 });
  const r = S.receiver.captureMemoryHookIdentity({ ctm_id: 'mem-codex-fresh', ...S.IDENTITY_INPUT });
  assert.deepStrictEqual(r, { matched: true });
  assert.strictEqual(h.sessions.get('mem-codex-fresh').sessionToken, 'thread-fresh', 'the provider thread is the session identity');
  assert.strictEqual(h.tokenCaptures.length, 1, 'the write goes through the ONE shared capture path');
  assert.strictEqual(h.tokenCaptures[0].serviceName, 'codex_cli_rs');
  assert.strictEqual(h.tokenCaptures[0].eventName, 'memory.codex');
  assert.strictEqual(h.tokenCaptures[0].attrs.origin, 'native-hook');
  assert.strictEqual(h.tokenCaptures[0].conflict, undefined, 'a first token is not a conflict');
  // Identity evidence only: no status start/end frame, and no Codex stop armed.
  assert.deepStrictEqual(h.frames.map((f) => f.type), ['session.sessionToken']);
  assert.strictEqual(S.receiver._test.codexPendingStop.has('mem-codex-fresh'), false, 'no pending stop is armed');
  assert.strictEqual(S.receiver.getAuthoritativeSource('mem-codex-fresh'), null, 'nothing is marked authoritative');
});

S.test('replaying the same provider id matches without a second write, and a second client spelling is accepted', () => {
  const h = pmakeHarness.makeHarness();
  h.add('mem-codex-replay', { cmd: 'codex', _modelProcessGeneration: 7 });
  const first = S.receiver.captureMemoryHookIdentity({ ctm_id: 'mem-codex-replay', ...S.IDENTITY_INPUT });
  const second = S.receiver.captureMemoryHookIdentity({ ctm_id: 'mem-codex-replay', ...S.IDENTITY_INPUT });
  assert.deepStrictEqual(first, { matched: true });
  assert.deepStrictEqual(second, { matched: true });
  assert.strictEqual(h.tokenCaptures.length, 1, 'the identical id is not re-captured');
  assert.strictEqual(h.frames.length, 1, 'and not re-broadcast');

  // The provider id already present under the OTHER spelling is the same identity, not a conflict —
  // but it is also not a write: the shared path is only entered when NOTHING records this id yet, so a
  // session whose identity already agrees with the provider is never mutated into repeating itself.
  const h2 = pmakeHarness.makeHarness();
  h2.add('mem-claude-spelling', { cmd: 'codex', _modelProcessGeneration: 3, _claudeSessionId: 'thread-alt' });
  assert.deepStrictEqual(S.receiver.captureMemoryHookIdentity({ ctm_id: 'mem-claude-spelling', client: 'codex', session_id: 'thread-alt', process_generation: 3 }), { matched: true });
  assert.strictEqual(h2.sessions.get('mem-claude-spelling').sessionToken, null, 'the existing spelling is left as it was');
  assert.strictEqual(h2.sessions.get('mem-claude-spelling')._claudeSessionId, 'thread-alt', 'and is not clobbered');
  assert.strictEqual(h2.tokenCaptures.length, 0, 'a matching identity is not re-captured');
  assert.strictEqual(h2.frames.length, 0, 'and nothing is broadcast');
});

S.test('gemini and cursor root turns are captured with their own service names', () => {
  const g = pmakeHarness.makeHarness();
  g.add('mem-gemini', { cmd: 'gemini', _modelProcessGeneration: 11 });
  assert.deepStrictEqual(S.receiver.captureMemoryHookIdentity({ ctm_id: 'mem-gemini', client: 'gemini', session_id: 'gem-thread', process_generation: 11 }), { matched: true });
  assert.strictEqual(g.tokenCaptures[0].serviceName, 'gemini_cli');
  assert.strictEqual(g.sessions.get('mem-gemini').sessionToken, 'gem-thread');

  // `cursor-agent` is the spawn command Cursor actually uses; the expectedAgent map carries the
  // mapping so a cursor capture is validated like the other three.
  const c = pmakeHarness.makeHarness();
  c.add('mem-cursor', { cmd: 'cursor-agent', _modelProcessGeneration: 2 });
  assert.deepStrictEqual(S.receiver.captureMemoryHookIdentity({ ctm_id: 'mem-cursor', client: 'cursor', session_id: 'conv-1', process_generation: 2 }), { matched: true });
  assert.strictEqual(c.tokenCaptures[0].serviceName, 'cursor_agent');
  assert.strictEqual(c.sessions.get('mem-cursor').sessionToken, 'conv-1');
});

S.test('every refusal reason is returned without a write, and a refusal never reads the caller environment', () => {
  const cases = [
    ['ctm_session_unknown', { ctm_id: '', client: 'codex', session_id: 't', process_generation: 1 }, {}],
    ['client_unknown', { ctm_id: 'mem-refuse', client: 'claude-code', session_id: 't', process_generation: 1 }, { cmd: 'codex', _modelProcessGeneration: 1 }],
    ['child_turn', { ctm_id: 'mem-refuse', client: 'codex', session_id: 't', process_generation: 1, agent_id: 'sub' }, { cmd: 'codex', _modelProcessGeneration: 1 }],
    ['provider_unknown', { ctm_id: 'mem-refuse', client: 'codex', session_id: '', process_generation: 1 }, { cmd: 'codex', _modelProcessGeneration: 1 }],
    ['generation_unknown', { ctm_id: 'mem-refuse', client: 'codex', session_id: 't', process_generation: undefined }, { cmd: 'codex', _modelProcessGeneration: 1 }],
    ['unknown_session', { ctm_id: 'mem-missing', client: 'codex', session_id: 't', process_generation: 1 }, { cmd: 'codex', _modelProcessGeneration: 1 }],
    ['client_mismatch', { ctm_id: 'mem-refuse', client: 'gemini', session_id: 't', process_generation: 1 }, { cmd: 'codex', _modelProcessGeneration: 1 }],
    ['generation_mismatch', { ctm_id: 'mem-refuse', client: 'codex', session_id: 't', process_generation: 9 }, { cmd: 'codex', _modelProcessGeneration: 1 }],
    ['delegated_worker', { ctm_id: 'mem-refuse', client: 'codex', session_id: 't', process_generation: 1 }, { cmd: 'codex', _modelProcessGeneration: 1, agentRole: 'worker' }],
  ];
  for (const [reason, input, session] of cases) {
    const h = pmakeHarness.makeHarness();
    // `unknown_session` is the one case where the map deliberately does NOT hold the claimed id.
    const mapId = reason === 'unknown_session' ? 'mem-refuse' : (input.ctm_id || 'mem-refuse');
    h.add(mapId, session);
    const r = S.receiver.captureMemoryHookIdentity(input);
    assert.strictEqual(r.matched, false, `${reason}: refused`);
    assert.strictEqual(r.reason, reason, reason);
    assert.strictEqual(h.tokenCaptures.length, 0, `${reason}: no token write`);
    assert.strictEqual(h.frames.length, 0, `${reason}: nothing is broadcast`);
    assert.strictEqual(h.sessions.get(mapId).sessionToken, null, `${reason}: identity untouched`);
  }
});

S.test('the provider id is strict (nonempty, ≤256 chars, no control characters) and the generation must be provable', () => {
  const bad = [
    ['a'.repeat(257)],
    ['has\u0000nul'],
    ['two\nlines'],
    [42],
  ];
  for (const [session_id] of bad) {
    const h = pmakeHarness.makeHarness();
    h.add('mem-strict', { cmd: 'codex', _modelProcessGeneration: 5 });
    const r = S.receiver.captureMemoryHookIdentity({ ctm_id: 'mem-strict', client: 'codex', session_id, process_generation: 5 });
    assert.strictEqual(r.reason, 'provider_unknown', JSON.stringify(session_id));
    assert.strictEqual(h.tokenCaptures.length, 0);
  }
  for (const process_generation of [undefined, null, -1, 1.5, 'seven']) {
    const h = pmakeHarness.makeHarness();
    h.add('mem-strict', { cmd: 'codex', _modelProcessGeneration: 5 });
    const r = S.receiver.captureMemoryHookIdentity({ ctm_id: 'mem-strict', client: 'codex', session_id: 'ok-thread', process_generation });
    assert.strictEqual(r.reason, 'generation_unknown', String(process_generation));
    assert.strictEqual(h.tokenCaptures.length, 0);
  }
});

S.test('an existing conflicting identity is never replaced — the capture refuses instead', () => {
  // A different token already on the session: the refusal happens BEFORE the shared capture path, so
  // the conflicting entry cannot be retargeted and no write is attempted at all.
  const h = pmakeHarness.makeHarness();
  h.add('mem-conflict', { cmd: 'codex', _modelProcessGeneration: 4, sessionToken: 'someone-else' });
  const r = S.receiver.captureMemoryHookIdentity({ ctm_id: 'mem-conflict', client: 'codex', session_id: 'thread-new', process_generation: 4 });
  assert.strictEqual(r.matched, false);
  assert.strictEqual(r.reason, 'provider_conflict');
  assert.strictEqual(h.sessions.get('mem-conflict').sessionToken, 'someone-else', 'the existing token survived');
  assert.strictEqual(h.tokenCaptures.length, 0, 'the conflict is refused before the capture path, not repaired by it');
  assert.strictEqual(h.frames.length, 0, 'and nothing is broadcast');

  // Two spellings that already contradict each other: nothing here may pick a winner.
  const h2 = pmakeHarness.makeHarness();
  h2.add('mem-conflict2', { cmd: 'codex', _modelProcessGeneration: 4, sessionToken: 'a', _claudeSessionId: 'b' });
  const r2 = S.receiver.captureMemoryHookIdentity({ ctm_id: 'mem-conflict2', client: 'codex', session_id: 'thread-new', process_generation: 4 });
  assert.deepStrictEqual(r2, { matched: false, reason: 'provider_conflict' });
  assert.strictEqual(h2.tokenCaptures.length, 0, 'and no write is even attempted');
});

S.test('the session map is the authority — a replayed body for an id the map no longer serves is refused', () => {
  const h = pmakeHarness.makeHarness();
  h.add('mem-swap', { cmd: 'codex', _modelProcessGeneration: 6 });
  const input = { ctm_id: 'mem-swap', client: 'codex', session_id: 'thread-replay', process_generation: 6 };
  assert.deepStrictEqual(S.receiver.captureMemoryHookIdentity(input), { matched: true });
  // The session ends and a DIFFERENT session exists; a replay of the same body must not be resolved
  // from the request alone.
  h.sessions.delete('mem-swap');
  h.add('mem-other', { cmd: 'codex', _modelProcessGeneration: 6 });
  const r = S.receiver.captureMemoryHookIdentity(input);
  assert.deepStrictEqual(r, { matched: false, reason: 'unknown_session' });
  assert.strictEqual(h.sessions.get('mem-other').sessionToken, null, 'the other session is untouched');
});

S.test('an identity already recorded under the OTHER spelling is refused BEFORE any write', () => {
  const h = pmakeHarness.makeHarness();
  h.add('mem-claude-only', { cmd: 'codex', _modelProcessGeneration: 3, _claudeSessionId: 'provider-A' });
  const r = S.receiver.captureMemoryHookIdentity({ ctm_id: 'mem-claude-only', client: 'codex', session_id: 'provider-B', process_generation: 3 });
  assert.deepStrictEqual(r, { matched: false, reason: 'provider_conflict' });
  // The refusal happens BEFORE the shared capture path: the session's contradictory identity is left
  // exactly as it was, rather than mutated into one that merely looks self-consistent.
  assert.strictEqual(h.sessions.get('mem-claude-only').sessionToken, null, 'no token was invented');
  assert.strictEqual(h.tokenCaptures.length, 0, 'the capture path never ran');
  assert.strictEqual(h.frames.length, 0, 'and nothing was broadcast');

  // The reverse spelling: a canonical token that disagrees with the incoming id.
  const h2 = pmakeHarness.makeHarness();
  h2.add('mem-token-only', { cmd: 'codex', _modelProcessGeneration: 3, sessionToken: 'provider-A' });
  assert.deepStrictEqual(S.receiver.captureMemoryHookIdentity({ ctm_id: 'mem-token-only', client: 'codex', session_id: 'provider-B', process_generation: 3 }), { matched: false, reason: 'provider_conflict' });
  assert.strictEqual(h2.sessions.get('mem-token-only').sessionToken, 'provider-A');
  assert.strictEqual(h2.tokenCaptures.length, 0);
});

S.test('the identity is re-read through the map after the capture callback — a replaced session cannot match', () => {
  // (a) The callback RETIRES the session: nothing is there to have captured anything.
  const frames = [];
  let sessions = new Map([['mem-retired', { id: 'mem-retired', cmd: 'codex', sessionToken: null, _modelProcessGeneration: 4 }]]);
  S.receiver.init(
    (msg) => frames.push(msg), () => sessions,
    () => { sessions.delete('mem-retired'); }, () => {}, () => {}, undefined, undefined, undefined,
  );
  assert.deepStrictEqual(
    S.receiver.captureMemoryHookIdentity({ ctm_id: 'mem-retired', client: 'codex', session_id: 'thread-r', process_generation: 4 }),
    { matched: false, reason: 'unknown_session' },
  );

  // (b) The callback REPLACES the entry with a different identity (a restart under the same CTM id).
  sessions = new Map([['mem-restart', { id: 'mem-restart', cmd: 'codex', sessionToken: null, _modelProcessGeneration: 4 }]]);
  S.receiver.init(
    (msg) => frames.push(msg), () => sessions,
    () => { sessions.set('mem-restart', { id: 'mem-restart', cmd: 'codex', sessionToken: 'other-thread', _modelProcessGeneration: 4 }); },
    () => {}, () => {}, undefined, undefined, undefined,
  );
  assert.deepStrictEqual(
    S.receiver.captureMemoryHookIdentity({ ctm_id: 'mem-restart', client: 'codex', session_id: 'thread-1', process_generation: 4 }),
    { matched: false, reason: 'provider_conflict' },
  );

  // (c) The replacement is a different AGENT: the client no longer speaks for the session.
  sessions = new Map([['mem-swapped', { id: 'mem-swapped', cmd: 'codex', sessionToken: null, _modelProcessGeneration: 4 }]]);
  S.receiver.init(
    (msg) => frames.push(msg), () => sessions,
    () => { sessions.set('mem-swapped', { id: 'mem-swapped', cmd: 'claude', sessionToken: null, _modelProcessGeneration: 4 }); },
    () => {}, () => {}, undefined, undefined, undefined,
  );
  assert.deepStrictEqual(
    S.receiver.captureMemoryHookIdentity({ ctm_id: 'mem-swapped', client: 'codex', session_id: 'thread-1', process_generation: 4 }),
    { matched: false, reason: 'identity_changed' },
  );
});

S.test('a callback that leaves ONE spelling conflicting is refused — the post-write re-read applies the same rule as the pre-write read', () => {
  // (a) The canonical `sessionToken` agrees with the incoming provider id, but the callback (the
  // shared capture path's own notification) aliased the session to a DIFFERENT `_claudeSessionId`:
  // half the identity disagrees, so nothing here may be reported as a match.
  const captures = [];
  const h = pmakeHarness.makeHarness({ onSessionToken: (capture) => { captures.push(capture); capture.session._claudeSessionId = 'stale-alias'; } });
  h.add('mem-alias', { cmd: 'codex', _modelProcessGeneration: 4 });
  assert.deepStrictEqual(
    S.receiver.captureMemoryHookIdentity({ ctm_id: 'mem-alias', client: 'codex', session_id: 'thread-canonical', process_generation: 4 }),
    { matched: false, reason: 'provider_conflict' },
  );
  assert.strictEqual(captures.length, 1, 'the write really happened before the re-read');
  assert.strictEqual(h.sessions.get('mem-alias').sessionToken, 'thread-canonical', 'the canonical write is not reverted');
  assert.strictEqual(h.sessions.get('mem-alias')._claudeSessionId, 'stale-alias');
  // Identity evidence only: the refusal is not a statement about the turn, so no status frame at all.
  assert.deepStrictEqual(h.frames.map((f) => f.type), ['session.sessionToken']);
  assert.strictEqual(h.frames.some((f) => f.type === 'session.status'), false, 'no status-end side effect');

  // (b) The reverse: the alias matches and the canonical token the callback left behind conflicts.
  const captures2 = [];
  const h2 = pmakeHarness.makeHarness({ onSessionToken: (capture) => {
    captures2.push(capture);
    capture.session.sessionToken = 'other-thread';
    capture.session._claudeSessionId = 'thread-alias-match';
  } });
  h2.add('mem-alias2', { cmd: 'codex', _modelProcessGeneration: 4 });
  assert.deepStrictEqual(
    S.receiver.captureMemoryHookIdentity({ ctm_id: 'mem-alias2', client: 'codex', session_id: 'thread-alias-match', process_generation: 4 }),
    { matched: false, reason: 'provider_conflict' },
  );
  assert.strictEqual(captures2.length, 1);
  assert.strictEqual(h2.frames.some((f) => f.type === 'session.status'), false, 'no status-end side effect');
});

S.test('the memory input generation is a nonnegative safe integer or a strict decimal string — nothing is coerced', () => {
  // Every shape below is either not a generation or not this session's: all of them must be refused as
  // `generation_unknown` (a parse refusal), never coerced into 1, 7 or 0 the way Number()/'+7'/trim would.
  const invalid = ['1e0', ' 7', '7 ', '+7', '0x7', '1.5', '-1', '', '9007199254740992', true, false, {}, [], null, undefined, NaN, 1.5, -1, 9007199254740992];
  for (const process_generation of invalid) {
    const h = pmakeHarness.makeHarness();
    h.add('mem-gen', { cmd: 'codex', _modelProcessGeneration: 7 });
    const r = S.receiver.captureMemoryHookIdentity({ ctm_id: 'mem-gen', client: 'codex', session_id: 'thread-gen', process_generation });
    assert.strictEqual(r.reason, 'generation_unknown', JSON.stringify(process_generation));
    assert.strictEqual(h.tokenCaptures.length, 0, `${JSON.stringify(process_generation)}: no write`);
    assert.strictEqual(h.frames.length, 0, `${JSON.stringify(process_generation)}: nothing is broadcast`);
  }
  // The two accepted spellings, and 0 as a real (non-nullish) generation rather than "missing".
  for (const [process_generation, sessionGeneration] of [[7, 7], ['7', 7], [0, 0], ['0', 0]]) {
    const h = pmakeHarness.makeHarness();
    h.add('mem-gen-ok', { cmd: 'codex', _modelProcessGeneration: sessionGeneration });
    assert.deepStrictEqual(
      S.receiver.captureMemoryHookIdentity({ ctm_id: 'mem-gen-ok', client: 'codex', session_id: 'thread-gen', process_generation }),
      { matched: true },
      `${JSON.stringify(process_generation)} matches generation ${sessionGeneration}`,
    );
  }
});

S.test('a failing session-map read is reported by reason code, never with the error text', () => {
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  try {
    S.receiver.init(() => {}, () => { throw new Error('SECRET-PATH /home/me/private.jsonl'); }, () => {}, () => {}, () => {}, undefined, undefined, undefined);
    assert.deepStrictEqual(
      S.receiver.captureMemoryHookIdentity({ ctm_id: 'mem-x', client: 'codex', session_id: 's', process_generation: 1 }),
      { matched: false, reason: 'session_map_unavailable' },
    );
    assert.ok(logged.some((line) => line.includes('session_map_read_failed')), logged.join('\n'));
    assert.strictEqual(logged.some((line) => line.includes('SECRET-PATH')), false, 'the failure text is never logged');
  } finally {
    console.error = originalError;
    // Leave the module's session source usable for any later test in this file.
    S.receiver.init(() => {}, () => new Map(), () => {}, () => {}, () => {}, undefined, undefined, undefined);
  }
});