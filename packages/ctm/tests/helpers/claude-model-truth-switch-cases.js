'use strict';

// Split: closed, synchronous registration groups were lifted VERBATIM out of
// packages/ctm/tests/claude-model-truth.test.js, whose two top-level describes were over
// the canonical emitter's 1500-line file cap and refused as indivisible. The entry now calls the
// functions below at the groups` original positions inside the SAME parent describe, so Node`s
// test parent, inherited hooks, registration order and cleanup lifetimes are unchanged.
//
// This module registers NOTHING and performs no effect at import time: it only declares the
// functions below. Every captured binding is passed in explicitly by the caller (whole objects and
// stable functions, no property snapshots), so the moved bodies are byte-identical to the original
// source; the ONLY edits inside them are the relative require literals retargeted below, because
// this file sits one directory deeper than the entry.
// @test-inputs: ../../server.js

function registerFailedFirstTurnCases({
    assert, createClaudeModelTruth, fs, harness, leadModelObserver, modelAdapters, os, path, reduceModelObservation, test
}) {
  const TURN_EPOCH = '2026-01-01T00:00:00.000Z'; // an invented epoch for this fixture
  const turnAt = (offsetMs) => new Date(Date.parse(TURN_EPOCH) + offsetMs).toISOString();
  const TURN_GOOD_1 = turnAt(0); // the last good turn, BEFORE the relaunch
  const TURN_REFUSED = turnAt(367858); // the refusal
  const TURN_GOOD_2 = turnAt(460000); // a good turn AFTER the refusal
  const goodTurnFacts = (ts, uuid) => ({ parentUuid: 'p-1', isSidechain: false, type: 'assistant', uuid, timestamp: ts,
    requestId: 'req_fixture_good', message: { id: 'm-1', model: 'claude-opus-5-5', role: 'assistant', type: 'message',
      usage: { input_tokens: 4, output_tokens: 4 }, content: [{ type: 'text', text: 'fixture turn' }] },
    sessionId: 'fixture-thread', version: '2.1.310' });
  const refusedTurnFacts = (ts, uuid) => ({ parentUuid: 'p-1', isSidechain: false, type: 'assistant', uuid, timestamp: ts,
    message: { id: 'm-1', model: '<synthetic>', role: 'assistant', stop_reason: 'stop_sequence', type: 'message',
      usage: { input_tokens: 0, output_tokens: 0 }, content: [{ type: 'text', text: 'API Error: 400 The request is invalid for this model.' }] },
    requestId: 'req_ctm_fixture_err', error: 'unknown', isApiErrorMessage: true, apiErrorStatus: 400,
    perTurnEffort: 'medium', sessionId: 'fixture-thread', version: '2.1.310' });
  const transientTurnFacts = (ts, uuid) => ({ isSidechain: false, type: 'assistant', uuid, timestamp: ts,
    message: { model: '<synthetic>', role: 'assistant', type: 'message', content: [{ type: 'text', text: 'Request timed out' }] },
    error: 'server_error', isApiErrorMessage: true, sessionId: 'fixture-thread' });
  const writeFacts = (rows) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refused-turn-fixture-'));
    const file = path.join(dir, 'fixture.jsonl');
    fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    return { file, dir };
  };

  test('the legacy tail scan reports a refused turn as a failure fact newer than the last good turn', () => {
    const { getClaudeSessionModelTruth } = require('../../lib/coding-agent-models');
    const fixture = writeFacts([goodTurnFacts(TURN_GOOD_1, 'fixture-turn-1'), refusedTurnFacts(TURN_REFUSED, 'fixture-turn-err-1')]);
    try {
      const truth = getClaudeSessionModelTruth({ jsonlPath: fixture.file });
      assert.equal(truth.lastTurn, 'claude-opus-5-5');
      assert.deepEqual(truth.lastTurnFailure, {
        status: 400, atMs: Date.parse(TURN_REFUSED), turnId: 'fixture-turn-err-1', requestId: 'req_ctm_fixture_err',
      });
      // A good turn NEWER than the refusal clears the fact.
      fs.writeFileSync(fixture.file, `${[goodTurnFacts(TURN_GOOD_1, 'fixture-turn-1'), refusedTurnFacts(TURN_REFUSED, 'fixture-turn-err-1'),
        goodTurnFacts(TURN_GOOD_2, 'fixture-turn-3')].map((row) => JSON.stringify(row)).join('\n')}\n`);
      const cleared = getClaudeSessionModelTruth({ jsonlPath: fixture.file });
      assert.equal(cleared.lastTurnFailure, null);
      assert.equal(cleared.lastTurn, 'claude-opus-5-5');
      // The status-less transient shape carries a null status, never a guess.
      const transientFixture = writeFacts([goodTurnFacts(TURN_GOOD_1, 'fixture-turn-1'), transientTurnFacts(TURN_REFUSED, 'fixture-turn-err-2')]);
      try {
        const transient = getClaudeSessionModelTruth({ jsonlPath: transientFixture.file }).lastTurnFailure;
        assert.equal(transient.status, null);
        assert.equal(transient.atMs, Date.parse(TURN_REFUSED));
      } finally { fs.rmSync(transientFixture.dir, { recursive: true, force: true }); }
    } finally { fs.rmSync(fixture.dir, { recursive: true, force: true }); }
  });

  test('a permanently refused Claude first turn fails the switch as turn_failed and restores the source once', async () => {
    for (const status of [400, 401, 403, 404, 422]) {
      const h = harness();
      await h.svc.request('s1', h.pick('claude-sonnet-5-2'));
      await h.svc.settled('s1');
      assert.equal(h.svc.get('s1').state, 'awaiting_turn');
      const out = await h.svc.observe('s1', { model: '', outcome: 'failed', apiErrorStatus: status,
        error: `API Error ${status}`, source: 'transcript:turn', observedAtMs: h.svc.get('s1').relaunched_at + 5 });
      assert.deepEqual(out, { settled: true, state: 'failed' }, `status ${status}`);
      await h.svc.settled('s1');
      const req = h.svc.get('s1');
      assert.equal(req.state, 'failed', `status ${status}`);
      assert.equal(req.reason, 'turn_failed', `status ${status}`);
      assert.match(req.detail, new RegExp(`Claude rejected the first turn after the restart: API Error ${status}\\. Pick another model\\.`));
      assert.equal(h.calls.recovery.length, 1, `status ${status}: the captured source is restored exactly once`);
      assert.equal(h.calls.recovery[0].sessionId, 's1');
    }
  });

  test('a source recovery refused because the failed turn still reads busy waits for the next idle edge', async () => {
    // When the failed turn still reads `running`, the park refuses a source recovery; it must
    // retry on the next idle edge rather than end for good and leave the session on a target
    // that cannot serve a turn.
    const h = harness();
    await h.svc.request('s1', h.pick('claude-sonnet-5-2'));
    await h.svc.settled('s1');
    h.state.recoverResult = () => (h.calls.recovery.length === 1
      ? { ok: false, reason: 'session_protected', protections: ['running'], retryAt: null } : { ok: true });
    await h.svc.observe('s1', { model: '', outcome: 'failed', apiErrorStatus: 400, error: 'API Error 400',
      source: 'transcript:turn', observedAtMs: h.svc.get('s1').relaunched_at + 5 });
    await h.svc.settled('s1');
    assert.equal(h.calls.recovery.length, 1);
    assert.match(h.svc.get('s1').detail, /restored once the session is idle\.$/);
    assert.ok(h.calls.diagnostics.some(([, kind]) => kind === 'lead-transition-source-recovery-deferred'));
    h.state.idle = false;
    await h.svc.notifyStatus('s1');
    assert.equal(h.calls.recovery.length, 1, 'a busy edge does not retry');
    h.state.idle = true;
    await h.svc.notifyStatus('s1');
    await h.svc.settled('s1');
    assert.equal(h.calls.recovery.length, 2, 'the idle edge retries the recovery once');
    assert.match(h.svc.get('s1').detail, /The captured source provider was restored\.$/);
    await h.svc.notifyStatus('s1');
    assert.equal(h.calls.recovery.length, 2, 'a restored source is never recovered again');
  });

  test('only a RUNNING recovery refuses a pick; a failed or idle-waiting one does not', async () => {
    const failTurn = (h) => h.svc.observe('s1', { model: '', outcome: 'failed', apiErrorStatus: 400, error: 'API Error 400',
      source: 'transcript:turn', observedAtMs: h.svc.get('s1').relaunched_at + 5 });
    // Running: refused, as before.
    const running = harness();
    await running.svc.request('s1', running.pick('claude-sonnet-5-2'));
    await running.svc.settled('s1');
    let release;
    running.state.recoveryGate = new Promise((resolve) => { release = resolve; });
    await failTurn(running);
    const refused = await running.svc.request('s1', running.pick('claude-opus-5-5', 'session', { client_request_id: 'c2' }));
    assert.equal(refused.code, 'lead_switch_recovery_in_flight');
    release();
    await running.svc.settled('s1');
    // Ended without restoring the source: the next pick is accepted instead of 409 until a restart.
    const ended = harness();
    await ended.svc.request('s1', ended.pick('claude-sonnet-5-2'));
    await ended.svc.settled('s1');
    ended.state.recoverResult = () => ({ ok: false, reason: 'recovery_owner_changed' });
    await failTurn(ended);
    await ended.svc.settled('s1');
    assert.match(ended.svc.get('s1').detail, /could not be restored\.$/);
    const accepted = await ended.svc.request('s1', ended.pick('claude-opus-5-5', 'session', { client_request_id: 'c2' }));
    assert.notEqual(accepted.code, 'lead_switch_recovery_in_flight');
    await ended.svc.settled('s1');
    assert.equal(ended.svc.get('s1').model_id, 'claude-opus-5-5');
    // Waiting for idle: the pick supersedes the recovery, which then never fires.
    const waiting = harness();
    await waiting.svc.request('s1', waiting.pick('claude-sonnet-5-2'));
    await waiting.svc.settled('s1');
    waiting.state.recoverResult = () => ({ ok: false, reason: 'session_protected', protections: ['running'] });
    await failTurn(waiting);
    await waiting.svc.settled('s1');
    const superseding = await waiting.svc.request('s1', waiting.pick('claude-opus-5-5', 'session', { client_request_id: 'c2' }));
    assert.notEqual(superseding.code, 'lead_switch_recovery_in_flight');
    await waiting.svc.settled('s1');
    const recoveries = waiting.calls.recovery.length;
    await waiting.svc.notifyStatus('s1');
    assert.equal(waiting.calls.recovery.length, recoveries, 'the superseded recovery does not run');
  });

  test('the native decoder emits exactly one failed-turn observation, none once a good turn follows', () => {
    const owner = Object.freeze({ ctmSessionId: 'ctm-1', agentType: 'claude', providerSessionId: 'fixture-thread', processGeneration: 2 });
    const observations = modelAdapters.claudeModelObservations(owner, [goodTurnFacts(TURN_GOOD_1, 'fixture-turn-1'), refusedTurnFacts(TURN_REFUSED, 'fixture-turn-err-1')]);
    assert.deepEqual(observations.map((o) => o.kind), ['completed-turn', 'failed-turn']);
    assert.deepEqual(observations[0], {
      ctmSessionId: 'ctm-1', agentType: 'claude', providerSessionId: 'fixture-thread', processGeneration: 2,
      kind: 'completed-turn', value: 'claude-opus-5-5', providerId: null, selectionKind: 'concrete', effort: null,
      source: 'transcript:turn', observedAtMs: Date.parse(TURN_GOOD_1), sourceRevision: 'fixture-turn-1', outcome: 'completed',
    });
    assert.deepEqual(observations[1], {
      ctmSessionId: 'ctm-1', agentType: 'claude', providerSessionId: 'fixture-thread', processGeneration: 2,
      kind: 'failed-turn', value: '', providerId: null, selectionKind: null, effort: null,
      source: 'transcript:turn', observedAtMs: Date.parse(TURN_REFUSED), sourceRevision: 'fixture-turn-err-1',
      outcome: 'failed', apiErrorStatus: 400,
    });
    // The same fixture with a NEWER good turn: no failure observation at all, and T3 is the turn.
    const cleared = modelAdapters.claudeModelObservations(owner, [goodTurnFacts(TURN_GOOD_1, 'fixture-turn-1'),
      refusedTurnFacts(TURN_REFUSED, 'fixture-turn-err-1'), goodTurnFacts(TURN_GOOD_2, 'fixture-turn-3')]);
    assert.deepEqual(cleared.map((o) => o.kind), ['completed-turn']);
    assert.equal(cleared[0].observedAtMs, Date.parse(TURN_GOOD_2));
    assert.equal(cleared[0].sourceRevision, 'fixture-turn-3');
    // The refusal can never become model evidence: the state reducer refuses the unknown kind.
    assert.deepEqual(reduceModelObservation(null, observations[1]), { state: null, changed: false, rejected: 'invalid' });
  });

  test('the failure fact feeds no identity — resolved/lastTurn/effort are identical with and without it', () => {
    const { getClaudeSessionModelTruth } = require('../../lib/coding-agent-models');
    const { observeTranscriptTruth } = require('../../lib/claude-model-truth');
    const without = writeFacts([goodTurnFacts(TURN_GOOD_1, 'fixture-turn-1')]);
    const withFailure = writeFacts([goodTurnFacts(TURN_GOOD_1, 'fixture-turn-1'), refusedTurnFacts(TURN_REFUSED, 'fixture-turn-err-1')]);
    try {
      const plain = getClaudeSessionModelTruth({ jsonlPath: without.file });
      const refused = getClaudeSessionModelTruth({ jsonlPath: withFailure.file });
      for (const key of ['selected', 'resolved', 'context1m', 'lastTurn', 'effort', 'source', 'observedAtMs', 'lastTurnAtMs']) {
        assert.deepEqual(refused[key], plain[key], `${key} is identical with and without the failure row`);
      }
      assert.equal(plain.lastTurnFailure, null);
      assert.equal(refused.lastTurnFailure.status, 400);
      // The ledger-merged view keeps the identity fields AND carries the failure through.
      const merged = observeTranscriptTruth(createClaudeModelTruth(), 's1', refused);
      assert.equal(merged.resolved, plain.resolved);
      assert.equal(merged.lastTurn, plain.lastTurn);
      assert.equal(merged.effort, plain.effort);
      assert.equal(merged.lastTurnFailure.status, 400);
    } finally {
      fs.rmSync(without.dir, { recursive: true, force: true });
      fs.rmSync(withFailure.dir, { recursive: true, force: true });
    }
  });

  test('observer: a refused turn reaches the switch as a Claude failed observation in both result shapes', () => {
    const { turnObservationFrom } = require('../../lib/lead-model-observer');
    const failedAt = Date.parse(TURN_REFUSED);
    const legacy = turnObservationFrom({ agentType: 'claude' }, { modelTruth: {
      lastTurn: 'claude-opus-5-5', lastTurnAtMs: Date.parse(TURN_GOOD_1), effort: null,
      lastTurnFailure: { status: 400, atMs: failedAt, turnId: 'fixture-turn-err-1', requestId: 'req_ctm_fixture_err' },
    } });
    assert.deepEqual(legacy, { model: '', outcome: 'failed', apiErrorStatus: 400, error: 'API Error 400',
      source: 'transcript:turn', observedAtMs: failedAt, turnId: 'fixture-turn-err-1' });
    // A failure OLDER than the last good turn never wins.
    const stale = turnObservationFrom({ agentType: 'claude' }, { modelTruth: {
      lastTurn: 'claude-opus-5-5', lastTurnAtMs: failedAt, effort: null, lastTurnFailure: { status: 400, atMs: Date.parse(TURN_GOOD_1) } } });
    assert.equal(stale.model, 'claude-opus-5-5');
    assert.equal(stale.outcome, undefined);
    // The native shape: the failed-turn observation outranks the older completed turn...
    const owner = { ctmSessionId: 'ctm-1', agentType: 'claude', providerSessionId: 'fixture-thread', processGeneration: 2 };
    const native = turnObservationFrom({ agentType: 'claude' }, { owner,
      observations: modelAdapters.claudeModelObservations(owner, [goodTurnFacts(TURN_GOOD_1, 'fixture-turn-1'), refusedTurnFacts(TURN_REFUSED, 'fixture-turn-err-1')]) });
    assert.deepEqual(native, { model: '', outcome: 'failed', apiErrorStatus: 400, error: 'API Error 400',
      source: 'transcript:turn', observedAtMs: failedAt, turnId: 'fixture-turn-err-1',
      processGeneration: 2, providerThreadId: 'fixture-thread' });
    // ... and a good turn after the refusal wins over it.
    const recovered = turnObservationFrom({ agentType: 'claude' }, { owner,
      observations: modelAdapters.claudeModelObservations(owner, [goodTurnFacts(TURN_GOOD_1, 'fixture-turn-1'),
        refusedTurnFacts(TURN_REFUSED, 'fixture-turn-err-1'), goodTurnFacts(TURN_GOOD_2, 'fixture-turn-3')]) });
    assert.equal(recovered.model, 'claude-opus-5-5');
    assert.equal(recovered.outcome, undefined);
  });

  test('a transient refusal keeps waiting and a later matching turn still commits', async () => {
    for (const status of [429, 500, 529, null, undefined]) {
      const h = harness();
      await h.svc.request('s1', h.pick('claude-sonnet-5-2'));
      await h.svc.settled('s1');
      const at = h.svc.get('s1').relaunched_at + 5;
      const out = await h.svc.observe('s1', { model: '', outcome: 'failed', apiErrorStatus: status,
        error: 'API Error unknown', source: 'transcript:turn', observedAtMs: at });
      assert.deepEqual(out, { settled: false, ignored: 'turn_failed_transient' }, `status ${status}`);
      assert.equal(h.svc.get('s1').state, 'awaiting_turn', `status ${status}`);
      await h.svc.observe('s1', { model: 'claude-sonnet-5-2', source: 'transcript:turn', observedAtMs: at + 1 });
      assert.equal(h.svc.get('s1').state, 'applied', `status ${status}: the next successful turn commits`);
      assert.equal(h.calls.recovery.length, 0, `status ${status}`);
    }
  });

  test('a stale or off-owner failed observation is ignored with the existing reason codes', async () => {
    const h = harness({ info: { type: 'pty', agent: 'claude', modelId: 'claude-opus-5-5', resumeId: 'resume-1', live: true,
      processGeneration: 7, profileFingerprint: 'f'.repeat(64), factsRevision: 'r'.repeat(64), routeId: 'route-1' } });
    await h.svc.request('s1', h.pick('claude-sonnet-5-2'));
    await h.svc.settled('s1');
    assert.equal(h.svc.get('s1').state, 'awaiting_turn');
    const t0 = h.svc.get('s1').relaunched_at;
    const failure = (extra) => ({ model: '', outcome: 'failed', apiErrorStatus: 400, error: 'API Error 400',
      source: 'transcript:turn', observedAtMs: t0 + 5, processGeneration: 7, providerThreadId: 'resume-1',
      profileFingerprint: 'f'.repeat(64), factsRevision: 'r'.repeat(64), routeId: 'route-1',
      turnId: 'fixture-turn-err-1', ...extra });
    const cases = [
      [{ observedAtMs: t0 }, 'not_after_relaunch'],
      [{ processGeneration: 8 }, 'process_generation_mismatch'],
      [{ providerThreadId: 'other-thread' }, 'provider_thread_mismatch'],
      [{ routeId: null }, 'route_mismatch'],
      [{ profileFingerprint: 'g'.repeat(64) }, 'profile_mismatch'],
      [{ factsRevision: null }, 'facts_revision_mismatch'],
      [{ turnId: null }, 'turn_id_missing'],
    ];
    for (const [extra, reason] of cases) {
      assert.deepEqual(await h.svc.observe('s1', failure(extra)), { settled: false, ignored: reason }, reason);
      assert.equal(h.svc.get('s1').state, 'awaiting_turn', reason);
    }
    assert.equal(h.calls.recovery.length, 0);
  });

  test('abandonUnconfirmedTarget fails an awaiting entry once and is a typed no-op otherwise', async () => {
    const h = harness();
    await h.svc.request('s1', h.pick('claude-sonnet-5-2'));
    await h.svc.settled('s1');
    assert.equal(h.svc.get('s1').state, 'awaiting_turn');
    assert.deepEqual(h.svc.abandonUnconfirmedTarget('s1'), { ok: true, state: 'failed' });
    await h.svc.settled('s1');
    const req = h.svc.get('s1');
    assert.equal(req.state, 'failed');
    assert.equal(req.reason, 'target_unconfirmed_presumed_abort');
    assert.match(req.detail, /^The switch was never confirmed by a turn before the session stopped; the original model is restored\. Pick the model again to retry\./);
    assert.equal(h.calls.recovery.length, 1, 'the captured source is restored exactly once');
    // No entry at all, and an entry that is no longer awaiting: no side effect.
    assert.deepEqual(h.svc.abandonUnconfirmedTarget('fixture-missing'), { ok: false, reason: 'not_awaiting' });
    assert.deepEqual(h.svc.abandonUnconfirmedTarget('s1'), { ok: false, reason: 'not_awaiting' });
    await h.svc.settled('s1');
    assert.equal(h.calls.recovery.length, 1);
  });

  test('racing failed observations never double-recover the source', async () => {
    // (a) the second failure arrives after the first has already settled
    const first = harness();
    await first.svc.request('s1', first.pick('claude-sonnet-5-2'));
    await first.svc.settled('s1');
    const failure = { model: '', outcome: 'failed', apiErrorStatus: 400, error: 'API Error 400',
      source: 'transcript:turn', observedAtMs: first.svc.get('s1').relaunched_at + 5 };
    assert.deepEqual(await first.svc.observe('s1', failure), { settled: true, state: 'failed' });
    assert.deepEqual(await first.svc.observe('s1', { ...failure, observedAtMs: failure.observedAtMs + 1 }),
      { settled: false, ignored: 'not_awaiting' });
    await first.svc.settled('s1');
    assert.equal(first.calls.recovery.length, 1);

    // (b) a failure arriving while a CONFIRMATION is in flight cannot steal the applied result
    const second = harness();
    let release; let markStarted;
    const started = new Promise((resolve) => { markStarted = resolve; });
    second.state.commitGate = new Promise((resolve) => { release = resolve; });
    second.state.commitStarted = markStarted;
    await second.svc.request('s1', second.pick('claude-sonnet-5-2'));
    await second.svc.settled('s1');
    const t0 = second.svc.get('s1').relaunched_at;
    const confirming = second.svc.observe('s1', { model: 'claude-sonnet-5-2', source: 'transcript:turn', observedAtMs: t0 + 5 });
    await started;
    const racing = second.svc.observe('s1', { model: '', outcome: 'failed', apiErrorStatus: 400, error: 'API Error 400',
      source: 'transcript:turn', observedAtMs: t0 + 6 });
    release();
    assert.deepEqual(await Promise.all([confirming, racing]), [
      { settled: true, state: 'applied' }, { settled: true, state: 'applied', ignored: 'confirmation_already_settled' },
    ]);
    await second.svc.settled('s1');
    assert.equal(second.calls.commitAttempts, 1);
    assert.equal(second.calls.recovery.length, 0, 'a confirmation already in flight is not stolen by a racing failure');
  });

  test('a Codex first turn settles on its OUTCOME: pending/aborted wait, failed -> turn_failed, completed -> applied', async () => {
    const codexHarness = async () => {
      const h = harness({ info: { type: 'pty', agent: 'codex', resumeId: 't-1', live: true } });
      // The body is built AFTER this harness exists, from its OWN builder (never a pre-existing `h`).
      await h.svc.request('s1', h.pick('gpt-6-luna', 'session'));
      await h.svc.settled('s1');
      assert.equal(h.svc.get('s1').state, 'awaiting_turn');
      return h;
    };
    const obs = (h, extra) => ({ model: 'gpt-6-luna', source: 'codex:turn-context', observedAtMs: h.svc.get('s1').relaunched_at + 5, ...extra });
    // pending and aborted (and an unknown value) keep waiting
    let h = await codexHarness();
    for (const outcome of ['pending', 'aborted', 'weird']) {
      const out = await h.svc.observe('s1', obs(h, { outcome, error: null }));
      assert.deepEqual(out, { settled: false, ignored: 'turn_not_complete' }, outcome);
      assert.equal(h.svc.get('s1').state, 'awaiting_turn');
    }
    // the refusal Codex wrote after the turn_context
    const message = "The 'gpt-6-luna' model is not available on this Codex plan.";
    const failedOut = await h.svc.observe('s1', obs(h, { outcome: 'failed', error: message }));
    assert.deepEqual(failedOut, { settled: true, state: 'failed' });
    await h.svc.settled('s1');
    let req = h.svc.get('s1');
    assert.equal(req.state, 'failed');
    assert.equal(req.reason, 'turn_failed');
    assert.ok(req.detail.includes(message), req.detail);
    assert.equal(req.failure_detail, "Codex rejected the first turn after the restart: The 'gpt-6-luna' model is not available on this Codex plan. Pick another model.");
    assert.match(req.detail, /Pick another model\. The captured source provider was restored\.$/);
    assert.equal(req.observed_model, 'gpt-6-luna');
    // a completed turn confirms
    h = await codexHarness();
    assert.deepEqual(await h.svc.observe('s1', obs(h, { outcome: 'completed', error: null })), { settled: true, state: 'applied' });
    assert.equal(h.svc.get('s1').state, 'applied');
    // a failed error-less outcome still names a reason
    h = await codexHarness();
    await h.svc.observe('s1', obs(h, { outcome: 'failed', error: null }));
    await h.svc.settled('s1');
    assert.match(h.svc.get('s1').detail, /unknown error/);
    // the mismatch check stays first: another model's turn_context already proves the switch did not take
    h = await codexHarness();
    await h.svc.observe('s1', obs(h, { model: 'gpt-5.6-terra', outcome: 'failed', error: 'boom' }));
    await h.svc.settled('s1');
    req = h.svc.get('s1');
    assert.equal(req.state, 'failed');
    assert.equal(req.reason, 'model_mismatch');
    // a pending mismatch also fails at once (the model is already wrong)
    h = await codexHarness();
    await h.svc.observe('s1', obs(h, { model: 'gpt-5.6-terra', outcome: 'pending', error: null }));
    assert.equal(h.svc.get('s1').reason, 'model_mismatch');
    // Claude observations carry no outcome and apply as before
    h = harness();
    await h.svc.request('s1', h.pick('claude-sonnet-5-2'));
    await h.svc.settled('s1');
    await h.svc.observe('s1', { model: 'claude-sonnet-5-2', source: 'transcript:turn', observedAtMs: h.svc.get('s1').relaunched_at + 1 });
    assert.equal(h.svc.get('s1').state, 'applied');
  });

  test('turnObservationFrom forwards a Codex turn outcome and error, and never adds an outcome to a Claude observation', () => {
    const { turnObservationFrom } = leadModelObserver;
    assert.deepEqual(
      turnObservationFrom({ agentType: 'codex' }, { turnContext: { model: 'gpt-6-luna', observedAtMs: 7000, outcome: 'failed', error: 'refused' } }),
      { model: 'gpt-6-luna', effort: null, source: 'codex:turn-context', observedAtMs: 7000, outcome: 'failed', error: 'refused' },
    );
    assert.deepEqual(
      turnObservationFrom({ agentType: 'codex' }, { turnContext: { model: 'gpt-6-luna', observedAtMs: 7000, outcome: 'completed', error: null } }),
      { model: 'gpt-6-luna', effort: null, source: 'codex:turn-context', observedAtMs: 7000, outcome: 'completed', error: null },
    );
    const claude = turnObservationFrom({ agentType: 'claude' }, {
      modelTruth: { lastTurn: 'claude-sonnet-5-2', lastTurnAtMs: 5000 },
      turnContext: { model: 'x', observedAtMs: 1, outcome: 'failed', error: 'e' },
    });
    assert.deepEqual(claude, { model: 'claude-sonnet-5-2', effort: null, source: 'transcript:turn', observedAtMs: 5000 });
    assert.equal('outcome' in claude, false);
  });
}

function registerRoutedSwitchCases({
    assert, CODEX_COMPACTION_SCHEMA_RECEIPT, FIRST_REQUEST_ID, FUTURE_UNMEASURED_CODEX_VERSION, INSTALLED_UNMEASURED_CODEX_VERSION, LATEST_QUALIFIED_CODEX_VERSION, harness, test, catalogDeployment, catalogMetadataRevision
}) {
  test('a routed request launches on its gateway route and persists the row only on the confirming turn', async () => {
    const h = harness({ resolveLeadRoute: { ok: true, display: 'DeepSeek V4.1 Flash', contextWindow: 1000000, deployment: catalogDeployment, metadataRevision: catalogMetadataRevision, efforts: { values: ['low', 'medium', 'xhigh'], model_default: null } } });
    const res = await h.svc.request('s1', h.routedPick());
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.request.route_id, 'r1');
    assert.equal(res.request.route_display, 'DeepSeek V4.1 Flash');
    await h.svc.settled('s1');
    assert.deepEqual(h.calls.park[0].opts, { manual: true, relaunch: true, reason: 'model', sourceProviderThreadId: 'resume-1' });
    assert.deepEqual(h.calls.restore[0].opts, {
      launchModelOverride: 'deepseek-v4p1-flash',
      launchLeadRoute: { routeId: 'r1', model: 'deepseek-v4p1-flash', contextWindow: 1000000, deployment: catalogDeployment, metadataRevision: catalogMetadataRevision, providerThreadId: 'resume-1' },
      source: 'lead-model',
    });
    assert.deepEqual(h.calls.persistedRoutes, [], 'nothing is stored before the first turn confirms');
    const at = h.svc.get('s1').relaunched_at + 5;
    // modelsMatch compares exact ids: a routed id like deepseek-v4p1-flash matches itself.
    const out = await h.svc.observe('s1', { model: 'deepseek-v4p1-flash', source: 'transcript:turn', observedAtMs: at });
    assert.deepEqual(out, { settled: true, state: 'applied' });
    assert.equal(h.svc.get('s1').state, 'applied');
    assert.deepEqual(h.calls.persistedRoutes, [['s1', 'claude', { routeId: 'r1', model: 'deepseek-v4p1-flash', display: 'DeepSeek V4.1 Flash', contextWindow: 1000000, profileFingerprint: null, factsRevision: catalogDeployment.factsRevision, processGeneration: 1, transitionId: FIRST_REQUEST_ID }]]);
  });

  test('a routed request with scope session+default is 400 lead_default_routed_unsupported and never relaunches', async () => {
    const h = harness({ resolveLeadRoute: { ok: true, display: 'D', contextWindow: null, efforts: { values: [], model_default: null } } });
    const res = await h.svc.request('s1', h.routedPick('deepseek-v4p1-flash', 'session+default'));
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
    assert.equal(res.code, 'lead_default_routed_unsupported');
    assert.equal(res.message, "A gateway model can't be your Claude Code default.");
    assert.equal(h.calls.park.length + h.calls.restore.length, 0);
    // Codex names the other CLI.
    const codex = harness({ info: { type: 'pty', agent: 'codex', resumeId: 't-1', live: true }, resolveLeadRoute: { ok: true, display: 'D', contextWindow: null, efforts: { values: [], model_default: null } } });
    const cRes = await codex.svc.request('s1', codex.routedPick('deepseek-v4p1-flash', 'session+default'));
    assert.equal(cRes.code, 'lead_default_routed_unsupported');
    assert.equal(cRes.message, "A gateway model can't be your Codex default.");
  });

  test('a route that is not servable is 400 lead_route_invalid with the readiness reason; native ids are refused the same way', async () => {
    const h = harness({ resolveLeadRoute: { ok: false, reason: 'route_not_servable', message: 'route "r1" cannot serve agent "claude"' } });
    const res = await h.svc.request('s1', h.routedPick());
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
    assert.equal(res.code, 'lead_route_invalid');
    assert.equal(res.reason, 'route_not_servable');
    assert.equal(res.message, 'route "r1" cannot serve agent "claude"');
    assert.equal(h.calls.restore.length, 0);
    // native_model is one of the reasons resolveLeadRoute refuses with.
    const nativeOnly = harness({ resolveLeadRoute: { ok: false, reason: 'native_model' } });
    assert.equal((await nativeOnly.svc.request('s1', nativeOnly.routedPick('claude-sonnet-5-2'))).reason, 'native_model');
    const unconfigured = harness({ resolveLeadRoute: { ok: false, reason: 'proxy_unconfigured' } });
    assert.equal((await unconfigured.svc.request('s1', unconfigured.routedPick())).reason, 'proxy_unconfigured');
    // A routed request with no model_id is invalid_model_id (an effort-only routed pick is not a thing).
    assert.equal((await h.svc.request('s1', { route_id: 'r1', scope: 'session', effort: 'low', ...h.pre() })).code, 'invalid_model_id');
  });

  test('a later request claims ownership before route validation can finish', async () => {
    let releaseFirst;
    let firstEntered;
    const firstStarted = new Promise((resolve) => { firstEntered = resolve; });
    const firstValidation = new Promise((resolve) => { releaseFirst = resolve; });
    const h = harness({
      idle: false,
      resolveLeadRoute: async (_agent, _routeId, modelId) => {
        if (modelId === 'deepseek-v4p1-flash') {
          firstEntered();
          return firstValidation;
        }
        return { ok: true, display: 'Target B', contextWindow: 1000000, efforts: { values: [], model_default: null } };
      },
    });
    const first = h.svc.request('s1', h.routedPick('deepseek-v4p1-flash', 'session', { client_request_id: 'first' }));
    await firstStarted;

    const second = await h.svc.request('s1', h.routedPick('target-b', 'session', { client_request_id: 'second' }));
    assert.equal(second.ok, true);
    assert.equal(second.request.model_id, 'target-b');

    releaseFirst({ ok: true, display: 'Stale target', contextWindow: 1000000, efforts: { values: [], model_default: null } });
    await first;

    assert.equal(h.svc.get('s1').model_id, 'target-b');
    assert.equal(h.svc.get('s1').state, 'queued');
    assert.equal(h.calls.park.length, 0);
    assert.equal(h.calls.restore.length, 0);
  });

  // the history-conversion path is the CODEX adapter. A CODEX source whose conversion refuses
  // still refuses before park (unchanged); the Claude form of this case is the test below
  // where the same callbacks are THROWING functions that must never run.
  test('an unsupported Codex history conversion still refuses a provider change before park', async () => {
    const h = harness({
      info: { type: 'pty', agent: 'codex', modelId: 'source-model', routeId: 'source-route', resumeId: 'thread-source', processGeneration: 5, live: true },
      resolveLeadRoute: { ok: true, display: 'Target', contextWindow: 1000000, deployment: catalogDeployment, efforts: { values: [], model_default: null } },
      prepareHistoryResult: { ok: false, reason: 'history_kind_unsupported' },
    });
    const result = await h.svc.request('s1', h.routedPick());
    assert.equal(result.ok, false);
    assert.equal(result.code, 'history_kind_unsupported');
    assert.equal(h.calls.park.length, 0);
    assert.equal(h.calls.restore.length, 0);
  });

  // -------------------------------------------------------------------------------------------
  // a Claude lead changing provider/model continues its OWN native transcript in the same harness,
  // so the Codex conversion adapter is not part of this operation at all. The callbacks below THROW:
  // a transition that entered the converter (or its pre-park/post-park revalidation) would fail the
  // test instead of silently passing through a stubbed success. Everything after the conversion --
  // the durable claim, the journal phases, park/restore, the first-completed-turn commit -- is
  // unchanged, which is what the assertions here pin.
  // -------------------------------------------------------------------------------------------
  test('a Claude provider transition never enters the Codex history converter, live or already parked', async () => {
    const forbidden = () => { throw new Error('the Codex history converter must not run for a Claude source'); };
    const cases = [
      ['live', { type: 'pty', agent: 'claude', modelId: 'claude-opus-5-5', routeId: 'r-source', resumeId: 'resume-1', live: true }, 1, 1],
      ['already parked', { type: 'pty', agent: 'claude', modelId: 'claude-opus-5-5', routeId: 'r-source', resumeId: 'resume-1', live: false }, 0, 1],
    ];
    for (const [label, info, parks, restores] of cases) {
      const h = harness({
        info,
        resolveLeadRoute: { ok: true, display: 'Target', contextWindow: 1000000, deployment: catalogDeployment, efforts: { values: [], model_default: null } },
        prepareHistory: forbidden, revalidateHistoryBeforePark: forbidden, finalizeHistoryHandoff: forbidden,
      });
      const res = await h.svc.request('s1', h.routedPick());
      assert.equal(res.ok, true, `${label}: ${JSON.stringify(res)}`);
      await h.svc.settled('s1');
      const req = h.svc.get('s1');
      assert.equal(req.state, 'awaiting_turn', `${label}: ${JSON.stringify(req)}`);
      assert.equal(h.calls.transitionBegins, 1, `${label}: the durable claim still runs for Claude`);
      assert.equal(h.calls.park.length, parks, `${label}: park is reached exactly as before`);
      assert.equal(h.calls.restore.length, restores, `${label}: the same-harness relaunch still runs`);
      assert.deepEqual(h.calls.journal, ['preparing', 'verified', 'handing_off', 'awaiting_turn'],
        `${label}: every durable journal phase is unchanged`);
      assert.equal(h.calls.restore[0].opts.launchModelOverride, 'deepseek-v4p1-flash', label);
      assert.equal(req.source_owner.providerSessionId, 'resume-1', `${label}: the source thread is untouched`);
    }
  });

  test('a routed Claude target commits on the exact completed turn, not on process start', async () => {
    const forbidden = () => { throw new Error('the Codex history converter must not run for a Claude source'); };
    const h = harness({
      info: { type: 'pty', agent: 'claude', modelId: 'claude-opus-5-5', resumeId: 'resume-1', live: true },
      resolveLeadRoute: { ok: true, display: 'Target', contextWindow: 1000000, deployment: catalogDeployment, metadataRevision: catalogMetadataRevision, efforts: { values: [], model_default: null } },
      prepareHistory: forbidden, revalidateHistoryBeforePark: forbidden, finalizeHistoryHandoff: forbidden,
    });
    await h.svc.request('s1', h.routedPick());
    await h.svc.settled('s1');
    assert.equal(h.svc.get('s1').state, 'awaiting_turn');
    assert.deepEqual(h.calls.persistedRoutes, [], 'a started process commits nothing by itself');
    // A non-turn observation cannot settle it.
    assert.deepEqual(await h.svc.observe('s1', { model: 'deepseek-v4p1-flash', source: 'hook:PostModelSwitch',
      observedAtMs: h.svc.get('s1').relaunched_at + 5 }), { settled: false, ignored: 'not_a_turn_source' });
    assert.equal(h.svc.get('s1').state, 'awaiting_turn');
    const out = await h.svc.observe('s1', { model: 'deepseek-v4p1-flash', source: 'transcript:turn',
      observedAtMs: h.svc.get('s1').relaunched_at + 5 });
    assert.deepEqual(out, { settled: true, state: 'applied' });
    assert.deepEqual(h.calls.persistedRoutes, [['s1', 'claude', { routeId: 'r1', model: 'deepseek-v4p1-flash',
      display: 'Target', contextWindow: 1000000, profileFingerprint: null,
      factsRevision: catalogDeployment.factsRevision, processGeneration: 1, transitionId: FIRST_REQUEST_ID }]]);
  });

  test('a failed Claude relaunch restores the source and a cancel before the park launches nothing', async () => {
    const forbidden = () => { throw new Error('the Codex history converter must not run for a Claude source'); };
    const failed = harness({
      info: { type: 'pty', agent: 'claude', modelId: 'claude-opus-5-5', resumeId: 'resume-1', live: true },
      resolveLeadRoute: { ok: true, display: 'Target', contextWindow: 1000000, deployment: catalogDeployment, efforts: { values: [], model_default: null } },
      prepareHistory: forbidden, revalidateHistoryBeforePark: forbidden, finalizeHistoryHandoff: forbidden,
      restoreResult: false,
    });
    await failed.svc.request('s1', failed.routedPick());
    await failed.svc.settled('s1');
    assert.equal(failed.svc.get('s1').state, 'failed');
    assert.equal(failed.svc.get('s1').reason, 'relaunch_failed');
    assert.equal(failed.calls.park.length, 1);
    assert.equal(failed.calls.recovery.length, 1, 'the parked source is recovered');
    assert.deepEqual(failed.calls.persistedRoutes, []);
    // Cancelled before the park edge: nothing is parked, restored or recovered.
    const cancelled = harness({
      info: { type: 'pty', agent: 'claude', modelId: 'claude-opus-5-5', resumeId: 'resume-1', live: true },
      resolveLeadRoute: { ok: true, display: 'Target', contextWindow: 1000000, deployment: catalogDeployment, efforts: { values: [], model_default: null } },
      prepareHistory: forbidden, revalidateHistoryBeforePark: forbidden, finalizeHistoryHandoff: forbidden,
      idle: false,
    });
    const res = await cancelled.svc.request('s1', cancelled.routedPick());
    assert.equal(res.ok, true);
    cancelled.svc.cancel('s1');
    assert.equal(cancelled.svc.get('s1').state, 'cancelled');
    assert.equal(cancelled.calls.park.length + cancelled.calls.restore.length, 0);
  });

  test('source effort replaces missing stored effort before journal and failed-target recovery, for the installed and any future Codex version', async (t) => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const crypto = require('node:crypto');
    const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-effort-profile-fixture-'));
    t.after(() => fs.rmSync(profileRoot, { recursive: true, force: true }));
    for (const { effort, cliVersion } of [
      { effort: 'xhigh', cliVersion: LATEST_QUALIFIED_CODEX_VERSION },
      { effort: 'xhigh', cliVersion: INSTALLED_UNMEASURED_CODEX_VERSION },
      { effort: 'xhigh', cliVersion: FUTURE_UNMEASURED_CODEX_VERSION },
      { effort: null, cliVersion: FUTURE_UNMEASURED_CODEX_VERSION },
    ]) {
      let persistedSourceRecipe = null;
      const profileFingerprint = 'f'.repeat(64), factsRevision = catalogDeployment.factsRevision;
      const catalogBytes = Buffer.from(JSON.stringify({ models: [{ slug: 'deepseek-v4p1-flash' }] }));
      const catalogPath = path.join(profileRoot, `${effort || 'unknown'}-${cliVersion}.json`);
      fs.writeFileSync(catalogPath, catalogBytes);
      const preparedProfile = { harness: 'codex-cli', cliVersion, fingerprint: profileFingerprint,
        factsRevision, catalogPath, catalogSha256: crypto.createHash('sha256').update(catalogBytes).digest('hex'),
        compactionHash: null, compactionHashStatus: 'known-absent-with-native-schema-receipt',
        compactionHashSchemaReceipt: CODEX_COMPACTION_SCHEMA_RECEIPT };
      const h = harness({
        info: { type: 'pty', agent: 'codex', modelId: 'source-model', modelProvider: 'openai',
          resumeId: 'source-thread', providerThreadId: 'source-thread', processGeneration: 5, live: true,
          routeId: null },
        resolveLeadRoute: { ok: true, display: 'Target', contextWindow: 1000000,
          deployment: catalogDeployment, metadataRevision: catalogMetadataRevision,
          profileFingerprint, factsRevision, preparedProfile,
          efforts: { values: [], model_default: null } },
        prepareTargetPlan: async ({ sessionId }) => ({ ok: true, generation: 6,
          launchPlan: { sessionId, generation: 6, agentType: 'codex', args: ['resume', 'source-thread'],
            resume: { sessionId: 'source-thread', providerResumeId: 'source-thread' } } }),
        prepareHistoryResult: { ok: true, action: 'fork',
          sourceRecipe: { id: `${FIRST_REQUEST_ID}:source`, sessionId: 's1', providerThreadId: 'source-thread',
            harness: 'codex-cli', providerId: 'openai', routeId: null, wireModelId: null,
            sourceModelId: 'source-model', processGeneration: 5, profileFingerprint: null,
            factsRevision: null, origin: 'native-codex', sourceEffort: effort,
            sourceEnvironmentReference: 'captured-empty' },
          targetRecipe: { id: `${FIRST_REQUEST_ID}:target`, sessionId: 's1', providerThreadId: 'source-thread',
            harness: 'codex-cli', providerId: 'r1', routeId: 'r1', wireModelId: 'deepseek-v4p1-flash',
            processGeneration: 6, profileFingerprint, factsRevision },
          snapshot: { checkpoint: { kind: 'codex-last-turn', id: 'source-turn' }, generation: 'g', contentDigest: 'a'.repeat(64) },
          revalidateTargetProfile: async (profile) => profile.catalogSha256 === preparedProfile.catalogSha256
            ? { ok: true } : { ok: false, reason: 'target_compaction_hash_unknown' },
          revalidateSourceConfig: async () => ({ ok: true }) },
        revalidateHistoryBeforePark: async ({ historyPreparation }) => ({ ok: true, snapshot: historyPreparation.snapshot }),
        finalizeHistoryHandoff: async ({ targetPlan }) => ({ ok: true, targetPlan }),
        restoreResult: false,
        stageTarget: async () => ({ ok: true, preparedLeadRoute: { alias: 'r1', model: 'deepseek-v4p1-flash',
          profile: preparedProfile,
          ownership: { token: `ctml_${'a'.repeat(32)}`, processGeneration: 6, transitionId: FIRST_REQUEST_ID, staged: true,
            routeId: 'r1', model: 'deepseek-v4p1-flash', providerThreadId: 'source-thread',
            profileFingerprint, factsRevision } } }),
        advanceTransition: async (input) => {
          if (input.sourceRecipe) persistedSourceRecipe = input.sourceRecipe;
          return { changed: true, transition: { revision: input.expectedRevision + 1 } };
        },
      });
      const result = await h.svc.request('s1', { model_id: 'deepseek-v4p1-flash', route_id: 'r1', scope: 'session', ...h.pre() });
      assert.equal(result.ok, true, JSON.stringify(result));
      await h.svc.settled('s1');
      const failureTrace = JSON.stringify({ request: h.svc.get('s1') && {
        state: h.svc.get('s1').state, phase: h.svc.get('s1').phase, reason: h.svc.get('s1').reason,
      }, parks: h.calls.park.length, restores: h.calls.restore.length, recoveries: h.calls.recovery.length });
      assert.equal(h.svc.get('s1').state, 'failed', 'the prepared target reaches the real restore-failure branch');
      assert.equal(h.svc.get('s1').reason, 'relaunch_failed');
      assert.equal(h.calls.park.length, 1, `the source passed pre-park revalidation and was parked ${failureTrace}`);
      assert.equal(h.calls.restore.length, 1, `the actual post-park target restore was attempted and refused ${failureTrace}`);
      assert.equal(h.calls.recovery.length, 1, `the failed post-park target attempts source recovery ${failureTrace}`);
      assert.equal(h.calls.recovery[0].source.effort, effort,
        'recovery uses the completed-turn effort, or explicitly clears an unqualified stored value');
      assert.equal(persistedSourceRecipe?.sourceEffort, effort,
        'the journal persists the same qualified source effort for restart recovery');
    }
  });

  test('a native switch on a session with a stored route says launchLeadRoute: null, and deletes the row on applied', async () => {
    const h = harness({ route: { route_id: 'r1', model: 'deepseek-v4p1-flash' } });
    await h.svc.request('s1', h.pick('opus'));
    await h.svc.settled('s1');
    assert.deepEqual(h.calls.restore[0].opts, { launchModelOverride: 'opus', launchLeadRoute: null, source: 'lead-model' });
    await h.svc.observe('s1', { model: 'claude-opus-5-5', source: 'transcript:turn', observedAtMs: h.svc.get('s1').relaunched_at + 5 });
    assert.equal(h.svc.get('s1').state, 'applied');
    assert.deepEqual(h.calls.persistedRoutes, [['s1', 'claude', null]]);
    // No stored route: the key is omitted (nothing to clear).
    const none = harness();
    await none.svc.request('s1', none.pick('opus'));
    await none.svc.settled('s1');
    assert.deepEqual(none.calls.restore[0].opts, { launchModelOverride: 'opus', source: 'lead-model' });
    assert.equal(Object.hasOwn(none.calls.restore[0].opts, 'launchLeadRoute'), false);
  });

  test('a routed request whose first turn runs another model fails; the route row is never touched', async () => {
    const h = harness({ resolveLeadRoute: { ok: true, display: 'D', contextWindow: 1000000, efforts: { values: [], model_default: null } } });
    await h.svc.request('s1', h.routedPick());
    await h.svc.settled('s1');
    await h.svc.observe('s1', { model: 'glm-5.3', source: 'transcript:turn', observedAtMs: h.svc.get('s1').relaunched_at + 5 });
    assert.equal(h.svc.get('s1').state, 'failed');
    assert.equal(h.svc.get('s1').reason, 'model_mismatch');
    assert.deepEqual(h.calls.persistedRoutes, []);
  });

  test('an effort-only request on a routed session revalidates and stages the exact existing route owner', async () => {
    const profileFingerprint = 'f'.repeat(64), factsRevision = catalogDeployment.factsRevision;
    const ownership = { token: `ctml_${'e'.repeat(32)}`, processGeneration: 1, transitionId: FIRST_REQUEST_ID, staged: true,
      routeId: 'r1', model: 'deepseek-v4p1-flash', providerThreadId: 'r', profileFingerprint, factsRevision };
    let h;
    const hState = { route: { route_id: 'r1', model: 'deepseek-v4p1-flash' },
      info: { type: 'pty', agent: 'claude', modelId: 'deepseek-v4p1-flash', routeId: 'r1', resumeId: 'r',
        providerThreadId: 'r', processGeneration: 0, live: true },
      resolveLeadRoute: { ok: true, routeId: 'r1', model: 'deepseek-v4p1-flash', display: 'D', contextWindow: 1000000,
        deployment: catalogDeployment, metadataRevision: catalogMetadataRevision, profileFingerprint, factsRevision,
        preparedProfile: { fingerprint: profileFingerprint, factsRevision }, efforts: { values: ['low', 'medium', 'xhigh'], model_default: null } },
      prepareTargetPlan: async ({ sessionId, source }) => ({ ok: true, generation: Number(source.processGeneration || 0) + 1,
        launchPlan: { sessionId, generation: 1, agentType: 'claude', args: ['--resume', 'r'],
          resume: { sessionId: 'r', providerResumeId: 'r' } } }),
      stageTarget: async () => ({ ok: true, preparedLeadRoute: { alias: 'r1', model: 'deepseek-v4p1-flash',
        ownership, profile: { fingerprint: profileFingerprint, factsRevision }, env: { CTM_LEAD_TOKEN: ownership.token } } }),
      restoreResult: () => {
        h.state.info = { ...h.state.info, processGeneration: 1, providerThreadId: 'r', resumeId: 'r',
          routeId: 'r1', profileFingerprint, factsRevision, tokenOwnership: { ...ownership, staged: false } };
        return true;
      },
    };
    h = harness(hState);
    const res = await h.svc.request('s1', { scope: 'session', effort: 'low', ...h.pre() });
    assert.equal(res.ok, true);
    assert.equal(res.request.effort_only, true);
    await h.svc.settled('s1');
    assert.equal(h.calls.restore[0].opts.launchEffortOverride, 'low');
    assert.equal(h.calls.restore[0].opts.launchLeadRoute.routeId, 'r1');
    assert.equal(h.calls.restore[0].opts.launchLeadRoute.preparedPlan.ownership.token, ownership.token,
      'effort-only relaunch remains bound to the existing routed owner through a fresh stage');
    // Applied: the route row advances to the fresh provider generation with that exact owner.
    await h.svc.observe('s1', { model: 'deepseek-v4p1-flash', effort: 'low', source: 'transcript:turn',
      observedAtMs: h.svc.get('s1').relaunched_at + 5, turnId: 'routed-effort-turn', processGeneration: 1,
      providerThreadId: 'r', routeId: 'r1', profileFingerprint, factsRevision });
    assert.equal(h.svc.get('s1').state, 'applied');
    assert.equal(h.calls.persistedRoutes.length, 1);
    assert.equal(h.calls.persistedRoutes[0][2].routeId, 'r1');
    assert.equal(h.calls.persistedRoutes[0][2].processGeneration, 1);
  });

  test('a routed Claude lead offers low/medium/xhigh: high is refused, xhigh accepted', async () => {
    const effort = { values: ['low', 'medium', 'xhigh'], model_default: null };
    const h = harness({ resolveLeadRoute: { ok: true, display: 'D', contextWindow: 1000000, efforts: effort } });
    const res = await h.svc.request('s1', h.routedPick('deepseek-v4p1-flash', 'session', { effort: 'high' }));
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
    assert.equal(res.code, 'effort_unsupported');
    assert.equal(res.message, 'This model does not support high effort. It supports low, medium, xhigh.');
    assert.equal(h.calls.restore.length, 0);
    const ok = await h.svc.request('s1', h.routedPick('deepseek-v4p1-flash', 'session', { effort: 'xhigh', client_request_id: 'c2' }));
    assert.equal(ok.ok, true);
    await h.svc.settled('s1');
    assert.deepEqual(h.calls.restore[0].opts, {
      launchModelOverride: 'deepseek-v4p1-flash',
      launchEffortOverride: 'xhigh',
      launchLeadRoute: { routeId: 'r1', model: 'deepseek-v4p1-flash', contextWindow: 1000000, providerThreadId: 'resume-1' },
      source: 'lead-model',
    });
    // A routed Codex lead offers none: any effort is refused.
    const codex = harness({
      info: { type: 'pty', agent: 'codex', resumeId: 't-1', live: true },
      resolveLeadRoute: { ok: true, display: 'D', contextWindow: null, efforts: { values: [], model_default: null } },
    });
    const cRes = await codex.svc.request('s1', codex.routedPick('deepseek-v4p1-flash', 'session', { effort: 'low' }));
    assert.equal(cRes.code, 'effort_unsupported');
    assert.equal(cRes.message, 'This model does not have an adjustable effort.');
  });
}

function registerEffortAndObserverCases({
    __dirname, assert, fs, harness, leadModelObserver, modelsMatch, path, scanLastTurnContext, test
}) {
  test('a routed Claude lead whose deployment lists five levels accepts high and max, refuses turbo', async () => {
    const effort = { values: ['low', 'medium', 'high', 'xhigh', 'max'], model_default: null };
    const h = harness({ resolveLeadRoute: { ok: true, display: 'D', contextWindow: 1000000, efforts: effort } });
    const refused = await h.svc.request('s1', h.routedPick('deepseek-v4p1-flash', 'session', { effort: 'turbo' }));
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 400);
    assert.equal(refused.code, 'effort_unsupported');
    assert.equal(refused.message, 'This model does not support turbo effort. It supports low, medium, high, xhigh, max.');
    assert.equal(h.calls.restore.length, 0, 'a refused effort never relaunches');
    const high = await h.svc.request('s1', h.routedPick('deepseek-v4p1-flash', 'session', { effort: 'high', client_request_id: 'c-high' }));
    assert.equal(high.ok, true);
    await h.svc.settled('s1');
    assert.deepEqual(h.calls.restore[0].opts, {
      launchModelOverride: 'deepseek-v4p1-flash',
      launchEffortOverride: 'high',
      launchLeadRoute: { routeId: 'r1', model: 'deepseek-v4p1-flash', contextWindow: 1000000, providerThreadId: 'resume-1' },
      source: 'lead-model',
    });
    // `max` is the level the five-level set adds over the earlier set: a fresh harness proves the
    // launch override really carries it.
    const max = harness({ resolveLeadRoute: { ok: true, display: 'D', contextWindow: 1000000, efforts: effort } });
    const maxRes = await max.svc.request('s1', max.routedPick('deepseek-v4p1-flash', 'session', { effort: 'max', client_request_id: 'c-max' }));
    assert.equal(maxRes.ok, true, JSON.stringify(maxRes));
    await max.svc.settled('s1');
    assert.equal(max.calls.restore[0].opts.launchEffortOverride, 'max');
  });

  test('a routed confirm whose route row cannot be saved fails without publishing applied', async () => {
    const h = harness({
      resolveLeadRoute: { ok: true, display: 'D', contextWindow: 1000000, efforts: { values: [], model_default: null } },
      persistRouteError: new Error('disk full'),
    });
    await h.svc.request('s1', h.routedPick());
    await h.svc.settled('s1');
    await h.svc.observe('s1', { model: 'deepseek-v4p1-flash', source: 'transcript:turn', observedAtMs: h.svc.get('s1').relaunched_at + 5 });
    assert.equal(h.svc.get('s1').state, 'failed');
    assert.equal(h.svc.get('s1').reason, 'transition_commit_failed');
    assert.equal(h.calls.broadcast.some((message) => message.request.state === 'applied'), false);
    // A failed settle writes nothing (park refused here).
    const failed = harness({ parkResult: { ok: false, code: 'session_protected', protections: ['draft'] }, resolveLeadRoute: { ok: true, display: 'D', contextWindow: null, efforts: { values: [], model_default: null } } });
    await failed.svc.request('s1', failed.routedPick());
    await failed.svc.settled('s1');
    assert.equal(failed.svc.get('s1').state, 'failed');
    assert.deepEqual(failed.calls.persistedRoutes, []);
  });

  test('modelsMatch: dated ids and aliases compare the way the chip compares (canonicalModelId), nothing looser', () => {
    assert.equal(modelsMatch('claude', 'claude-sonnet-5-2', 'claude-sonnet-5-2'), true);
    assert.equal(modelsMatch('claude', 'claude-sonnet-5-2', 'claude-sonnet-5-2-20261001'), true, 'dated served id');
    assert.equal(modelsMatch('claude', 'claude-sonnet-5-2-20261001', 'claude-sonnet-5-2'), true);
    assert.equal(modelsMatch('claude', 'claude-sonnet-5-2[1m]', 'claude-sonnet-5-2'), true);
    assert.equal(modelsMatch('claude', 'sonnet', 'claude-sonnet-5-2-20261001'), true, 'alias resolves to its family');
    assert.equal(modelsMatch('claude', 'opus', 'claude-sonnet-5-2'), false);
    assert.equal(modelsMatch('claude', 'claude-sonnet-5-2', 'claude-sonnet-5-3'), false);
    assert.equal(modelsMatch('codex', 'gpt-5.6-terra', 'gpt-5.6-terra'), true);
    assert.equal(modelsMatch('codex', 'gpt-5.6-terra', 'gpt-5.6-sol'), false);
    assert.equal(modelsMatch('codex', 'sonnet', 'claude-sonnet-5-2'), false, 'aliases are a Claude-only convenience');
    assert.equal(modelsMatch('claude', '', 'claude-sonnet-5-2'), false);
  });

  test('meta "lying CLI": a hook claiming the model, a pre-relaunch turn, a different-model turn and a 50-observation storm', async () => {
    // 1. hook:PostModelSwitch claims the requested model, and a stale pre-relaunch turn on it: nothing settles.
    let h = harness();
    await h.svc.request('s1', h.pick('claude-sonnet-5-2'));
    await h.svc.settled('s1');
    let t0 = h.svc.get('s1').relaunched_at;
    await h.svc.observe('s1', { model: 'claude-sonnet-5-2', source: 'hook:PostModelSwitch', observedAtMs: t0 + 1 });
    await h.svc.observe('s1', { model: 'claude-sonnet-5-2', source: 'transcript:turn', observedAtMs: t0 - 500 });
    assert.equal(h.svc.get('s1').state, 'awaiting_turn');
    assert.equal(h.svc.get('s1').observed_model, null, 'the request never shows a requested id as observed');
    // 2. the real first turn ran on the OLD model: honest failure, even though a hook claimed the new one.
    await h.svc.observe('s1', { model: 'claude-opus-5-5', source: 'transcript:turn', observedAtMs: t0 + 2 });
    assert.equal(h.svc.get('s1').reason, 'model_mismatch');
    // 3. 50 observations in one second (hook lies, stale turns, one real turn in the middle): exactly one settle.
    h = harness();
    await h.svc.request('s1', h.pick('claude-sonnet-5-2'));
    await h.svc.settled('s1');
    t0 = h.svc.get('s1').relaunched_at;
    for (let i = 0; i < 50; i += 1) {
      const real = i === 30;
      await h.svc.observe('s1', real
        ? { model: 'claude-sonnet-5-2', source: 'transcript:turn', observedAtMs: t0 + 1 }
        : (i % 2 ? { model: 'claude-sonnet-5-2', source: 'hook:PostModelSwitch', observedAtMs: t0 + 1 + i } : { model: 'claude-sonnet-5-2', source: 'transcript:turn', observedAtMs: t0 - i }));
    }
    assert.equal(h.svc.get('s1').state, 'applied');
    assert.equal(h.calls.broadcast.filter((m) => m.request.state === 'applied').length, 1, 'settled exactly once');
  });

  test('meta "busy flapping": 100 idle/busy toggles while queued produce exactly one park + restore, zero PTY writes', async () => {
    const h = harness({ idle: false });
    await h.svc.request('s1', h.pick());
    let toggles = 0;
    for (let i = 0; i < 100; i += 1) {
      h.state.idle = i % 2 === 1 && i >= 51; // busy until the 52nd toggle, then flaps idle/busy
      toggles += 1;
      void h.svc.notifyStatus('s1');
    }
    await h.svc.settled('s1');
    await h.svc.notifyStatus('s1');
    assert.equal(toggles, 100);
    assert.equal(h.calls.park.length, 1);
    assert.equal(h.calls.restore.length, 1);
    assert.deepEqual(h.calls.pty, []);
    assert.equal(h.svc.get('s1').state, 'awaiting_turn');
  });

  test('observer: only a wanted session is observed, and only transcript:turn (Claude) / codex:turn-context (Codex) reach the service', async () => {
    const seen = [];
    leadModelObserver.attach({ wants: (id) => id === 'c1' || id === 'x1', observe: async (id, obs) => { seen.push([id, obs]); } });
    try {
      let outgoing = null;
      const resolver = leadModelObserver.wrapResolver(async (items) => {
        outgoing = items;
        return [
          { id: 'c1', modelTruth: { lastTurn: 'claude-sonnet-5-2', lastTurnAtMs: 5000, resolved: 'claude-opus-5-5', source: 'hook:PostModelSwitch' } },
          { id: 'c2', modelTruth: { lastTurn: 'claude-sonnet-5-2', lastTurnAtMs: 6000 } },
          { id: 'x1', modelName: 'gpt-5.6-sol', modelSource: 'codex:state-db', modelObservedAt: 9000, turnContext: { model: 'gpt-5.6-terra', observedAtMs: 7000 } },
          { id: 'x2', modelName: 'gpt-5.6-sol', modelSource: 'codex:state-db', modelObservedAt: 9000 },
        ];
      });
      const results = await resolver([
        { id: 'c1', agentType: 'claude' }, { id: 'c2', agentType: 'claude' },
        { id: 'x1', agentType: 'codex', codexThreadId: 't1' }, { id: 'x2', agentType: 'codex', codexThreadId: 't2' },
      ]);
      assert.equal(results.length, 4, 'the resolver result is passed through untouched');
      assert.equal(outgoing.find((it) => it.id === 'x1').wantTurnContext, true, 'the worker is asked for the turn_context only for a wanted codex session');
      assert.equal(outgoing.find((it) => it.id === 'x2').wantTurnContext, undefined);
      assert.equal(outgoing.find((it) => it.id === 'c1').wantTurnContext, undefined);
      assert.deepEqual(seen, [
        ['c1', { model: 'claude-sonnet-5-2', effort: null, source: 'transcript:turn', observedAtMs: 5000 }],
        ['x1', { model: 'gpt-5.6-terra', effort: null, source: 'codex:turn-context', observedAtMs: 7000 }],
      ], 'neither the hook-sourced Claude model nor the Codex state-db model is forwarded');
    } finally {
      leadModelObserver.attach(null);
    }
  });

  test('the observer exposes the sink wants() to model sync (server.js passes it as mustResolve)', () => {
    assert.equal(leadModelObserver.wants('s1'), false, 'no sink attached: nothing is wanted');
    leadModelObserver.attach({ wants: (id) => id === 's1', observe: () => {} });
    try {
      assert.equal(leadModelObserver.wants('s1'), true);
      assert.equal(leadModelObserver.wants('s2'), false);
    } finally {
      leadModelObserver.attach(null);
    }
    const serverSrc = require('./source-slice').readLogicalSource('packages/ctm/server.js'); // split entry: the logical source, not the thin loader
    assert.match(serverSrc, /mustResolve: leadModelObserver\.wants/);
  });

  test('codex turn_context scan: the LAST turn_context with its own timestamp, not the file mtime', () => {
    const line = (type, payload, ts) => JSON.stringify({ timestamp: ts, type, payload });
    const raw = [
      line('session_meta', { id: 't' }, '2026-10-08T10:00:00.000Z'),
      line('turn_context', { model: 'gpt-5.6-sol' }, '2026-10-08T10:01:00.000Z'),
      line('event_msg', { type: 'token_count' }, '2026-10-08T10:02:00.000Z'),
      line('turn_context', { model: 'gpt-5.6-terra' }, '2026-10-08T10:03:00.000Z'),
      line('event_msg', { type: 'token_count' }, '2026-10-08T10:09:00.000Z'),
      '{"partial": ',
    ].join('\n');
    assert.deepEqual(scanLastTurnContext(raw), { model: 'gpt-5.6-terra', effort: null, observedAtMs: Date.parse('2026-10-08T10:03:00.000Z'), turnId: null, outcome: 'pending', error: null, cwd: null, approvalPolicy: null, sandbox: null, allowedDomains: null });
    assert.equal(scanLastTurnContext(line('session_meta', {}, '2026-10-08T10:00:00.000Z')), null);
    assert.equal(scanLastTurnContext(JSON.stringify({ type: 'turn_context', payload: { model: 'm' } })).observedAtMs, 0, 'no timestamp -> cannot settle a request');
  });

  // the turn_context record is lead-posture evidence
  // even without a model; the sandbox fields ride on every scan.
  test('scanLastTurnContext returns the sandbox posture fields, and does not skip a record without a model', () => {
    const line = (type, payload, ts) => JSON.stringify({ timestamp: ts, type, payload });
    const raw = [
      line('turn_context', { model: 'gpt-5.6-terra' }, '2026-10-08T10:01:00.000Z'),
      line('turn_context', {
        cwd: '/lead/worktree', approval_policy: 'on-request',
        sandbox_policy: { type: 'workspace-write', writable_roots: ['/lead/worktree'], network_access: false, allowed_domains: ['api.example.com'] },
      }, '2026-10-08T10:02:00.000Z'),
    ].join('\n');
    assert.deepEqual(scanLastTurnContext(raw), {
      model: null, effort: null, observedAtMs: Date.parse('2026-10-08T10:02:00.000Z'), turnId: null, outcome: 'pending', error: null,
      cwd: '/lead/worktree', approvalPolicy: 'on-request',
      sandbox: { type: 'workspace-write', networkAccess: false, writableRoots: ['/lead/worktree'] },
      allowedDomains: ['api.example.com'],
    });
    // allowed_domains may also arrive as payload.network.allowed_domains.
    const netRaw = line('turn_context', { model: 'gpt-5.6-terra', network: { allowed_domains: ['a.example'] } }, '2026-10-08T10:03:00.000Z');
    assert.deepEqual(scanLastTurnContext(netRaw).allowedDomains, ['a.example']);
    // A model-bearing record keeps every field it always had.
    const withModel = scanLastTurnContext(line('turn_context', { model: 'gpt-5.6-terra', cwd: '/w', approval_policy: 'never', sandbox_policy: { type: 'read-only', network_access: false, writable_roots: [] } }, '2026-10-08T10:04:00.000Z'));
    assert.equal(withModel.model, 'gpt-5.6-terra');
    assert.deepEqual(withModel.sandbox, { type: 'read-only', networkAccess: false, writableRoots: [] });
    assert.equal(withModel.approvalPolicy, 'never');
    assert.equal(withModel.cwd, '/w');
    // The lead-model observer still ignores a turn context without a model.
    assert.equal(leadModelObserver.turnObservationFrom({ agentType: 'codex' }, { turnContext: scanLastTurnContext(raw) }), null);
  });

  test('codex turn_context scan: the outcome comes from the records AFTER the turn_context (turn_context is written before the API call)', () => {
    const line = (type, payload, ts) => JSON.stringify({ timestamp: ts, type, payload });
    const T = (n) => `2026-10-08T22:11:${String(n).padStart(2, '0')}.000Z`;
    const refusal = JSON.stringify({ type: 'error', status: 400, error: { type: 'invalid_request_error', message: "The 'gpt-6-luna' model is not available on this Codex plan." } });
    const scan = (...lines) => scanLastTurnContext(lines.join('\n'));
    // a completed turn
    const done = scan(
      line('event_msg', { type: 'task_started', turn_id: 'turn-1' }, T(1)),
      line('turn_context', { model: 'gpt-5.6-terra', turn_id: 'turn-1' }, T(2)),
      line('event_msg', { type: 'token_count' }, T(3)),
      line('event_msg', { type: 'task_complete', turn_id: 'turn-1', last_agent_message: 'ALPHA' }, T(4)),
    );
    assert.equal(done.outcome, 'completed');
    assert.equal(done.error, null);
    assert.equal(done.turnId, 'turn-1');
    assert.equal(done.model, 'gpt-5.6-terra');
    // a refused turn: the JSON envelope is reduced to Codex's own sentence
    const refused = scan(
      line('turn_context', { model: 'gpt-6-luna', turn_id: 'turn-2' }, T(5)),
      line('event_msg', { type: 'task_complete', turn_id: 'turn-2', last_agent_message: null, error: { message: refusal, codex_error_info: 'other' } }, T(6)),
    );
    assert.equal(refused.outcome, 'failed');
    assert.equal(refused.error, "The 'gpt-6-luna' model is not available on this Codex plan.");
    assert.equal(refused.model, 'gpt-6-luna');
    // a plain-string error, a top-level {message}, an empty message and a long message
    const withError = (error) => scan(
      line('turn_context', { model: 'm' }, T(1)),
      line('event_msg', { type: 'task_complete', error }, T(2)),
    );
    assert.equal(withError({ message: '  plain failure  ' }).error, 'plain failure');
    assert.equal(withError('string error').error, 'string error');
    assert.equal(withError({ message: JSON.stringify({ message: 'top level' }) }).error, 'top level');
    assert.equal(withError({ code: 1 }).error, 'Codex reported an error');
    assert.equal(withError({ message: 'x'.repeat(500) }).error.length, 200);
    // no outcome record yet, an abort, and a task_complete of another turn
    assert.equal(scan(line('turn_context', { model: 'm', turn_id: 'a' }, T(1))).outcome, 'pending');
    assert.equal(scan(line('turn_context', { model: 'm', turn_id: 'a' }, T(1)), line('event_msg', { type: 'turn_aborted', turn_id: 'a' }, T(2))).outcome, 'aborted');
    const other = scan(
      line('turn_context', { model: 'm', turn_id: 'a' }, T(1)),
      line('event_msg', { type: 'task_complete', turn_id: 'b', last_agent_message: 'x' }, T(2)),
    );
    assert.equal(other.outcome, 'pending', 'a task_complete carrying a different turn id is not this turn\'s outcome');
    // no turn ids on either side: paired by order
    const paired = scan(
      line('turn_context', { model: 'm' }, T(1)),
      line('event_msg', { type: 'task_complete', last_agent_message: 'x' }, T(2)),
    );
    assert.equal(paired.outcome, 'completed');
    assert.equal(paired.turnId, null);
    // only the LAST turn_context counts, and an earlier turn's outcome never leaks into it
    const last = scan(
      line('turn_context', { model: 'm1', turn_id: 'a' }, T(1)),
      line('event_msg', { type: 'task_complete', turn_id: 'a', last_agent_message: 'x' }, T(2)),
      line('turn_context', { model: 'm2', turn_id: 'b' }, T(3)),
      '{"partial": ',
    );
    assert.equal(last.model, 'm2');
    assert.equal(last.outcome, 'pending');
  });
}

function registerCodexLastTurnContextCases({
    afterEach, assert, beforeEach, describe, fs, path, resolveAgentModelsRead, test
}) {
  describe('getCodexLastTurnContext reads the tail of every rollout of the thread', () => {
    const os = require('node:os');
    const transcriptSource = require('../../lib/transcript-source');
    const sessionHistory = require('../../lib/session-history');
    const { getCodexLastTurnContext } = require('../../lib/codex-turn-context');
    const THREAD = '11111111-1111-4111-8111-111111111111';
    const line = (type, payload, ts) => JSON.stringify({ timestamp: ts, type, payload });
    let home;
    let dir;
    let savedCodexHome;
    const rolloutName = (stamp) => path.join(dir, `rollout-${stamp}-${THREAD}.jsonl`);

    beforeEach(() => {
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-turn-ctx-'));
      savedCodexHome = process.env.CODEX_HOME;
      delete process.env.CODEX_HOME;
      dir = path.join(home, '.codex', 'sessions', '2026', '10', '08');
      fs.mkdirSync(dir, { recursive: true });
      sessionHistory._resetCodexRolloutIndexForTests();
    });
    afterEach(() => {
      if (savedCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedCodexHome;
      sessionHistory._resetCodexRolloutIndexForTests();
      fs.rmSync(home, { recursive: true, force: true });
    });

    test('several rollout files for one thread: the greatest observedAtMs wins, not the first file with a turn_context', () => {
      // The newest-NAMED rollout holds the OLDER turn; the older-named file (the one a resume kept
      // writing to) holds the newest turn. The first file with any turn_context must not win.
      fs.writeFileSync(rolloutName('2026-10-08T12-00-00'), [
        line('session_meta', { id: THREAD }, '2026-10-08T12:00:00.000Z'),
        line('turn_context', { model: 'gpt-5.6-sol' }, '2026-10-08T12:01:00.000Z'),
      ].join('\n') + '\n');
      fs.writeFileSync(rolloutName('2026-10-08T09-00-00'), [
        line('session_meta', { id: THREAD }, '2026-10-08T09:00:00.000Z'),
        line('turn_context', { model: 'gpt-5.6-terra' }, '2026-10-08T13:30:00.000Z'),
        line('event_msg', { type: 'token_count' }, '2026-10-08T13:31:00.000Z'),
      ].join('\n') + '\n');
      const files = sessionHistory.findCodexSessionFilesByFilename(THREAD, null, home);
      assert.equal(files.length, 2, 'both rollouts of the thread are found');
      assert.match(files[0], /T12-00-00/, 'precondition: the stale file sorts first');
      assert.deepEqual(getCodexLastTurnContext(THREAD, home), { model: 'gpt-5.6-terra', effort: null, observedAtMs: Date.parse('2026-10-08T13:30:00.000Z'), turnId: null, outcome: 'pending', error: null, cwd: null, approvalPolicy: null, sandbox: null, allowedDomains: null });
    });

    // the reader is a bounded REVERSE scan. The model-chip
    // default call keeps today's 512 KiB tail (a head-only record stays null, one range read,
    // never a whole-file read); the lead-posture call passes the deep 64 MiB cap and finds the
    // head record within a bounded read.
    test('the default tail cap misses a head-only record; the deep scan finds it with bounded reads', (t) => {
      const file = rolloutName('2026-10-08T12-00-00');
      // turn_context only in the HEAD of a file larger than the 512 KiB tail window.
      const head = [line('session_meta', { id: THREAD }, '2026-10-08T12:00:00.000Z'), line('turn_context', { model: 'gpt-5.6-sol' }, '2026-10-08T12:01:00.000Z')].join('\n') + '\n';
      const filler = line('event_msg', { type: 'token_count', pad: 'x'.repeat(900) }, '2026-10-08T12:02:00.000Z') + '\n';
      fs.writeFileSync(file, head + filler.repeat(Math.ceil((600 * 1024) / filler.length)));
      assert.ok(fs.statSync(file).size > 512 * 1024, 'precondition: bigger than the tail window');
      const { SCAN_CAP_BYTES, TAIL_BYTES } = require('../../lib/codex-turn-context');
      const wholeFileReads = t.mock.method(transcriptSource, 'readTranscriptBufferSync');
      const rangeReads = t.mock.method(transcriptSource, 'readTranscriptRangeSync');
      const bytesSoFar = () => rangeReads.mock.calls.reduce((a, c) => a + (c.arguments[2] - c.arguments[1]), 0);
      const readsSoFar = () => rangeReads.mock.calls.length;
      // (i) the default call: today's tail cap, unchanged (the model-chip path).
      assert.equal(getCodexLastTurnContext(THREAD, home), null, 'no turn_context in the tail means no turn observed yet');
      assert.equal(wholeFileReads.mock.callCount(), 0, 'the whole rollout is never read');
      const tailBytes = bytesSoFar();
      assert.ok(tailBytes > 0 && tailBytes <= TAIL_BYTES + 1024 * 1024, `tail-path read is bounded: ${tailBytes} bytes over ${readsSoFar()} range reads`);
      // (ii) the deep call: the head record is found, and the bytes stay bounded. Counted from
      // this call only (the default call's reads are asserted above); the metadata prefix read
      // is memoized on the second pass, so the deep pass contributes only its own blocks.
      const deepFrom = readsSoFar();
      const deep = getCodexLastTurnContext(THREAD, home, { capBytes: SCAN_CAP_BYTES });
      assert.equal(deep && deep.model, 'gpt-5.6-sol', 'the deep scan finds the head record');
      assert.equal(wholeFileReads.mock.callCount(), 0, 'never a whole-file read on the deep path either');
      const ranges = rangeReads.mock.calls.slice(deepFrom).map((c) => c.arguments[2] - c.arguments[1]);
      const total = ranges.reduce((a, n) => a + n, 0);
      assert.ok(total > 0 && total <= 1.5 * 1024 * 1024, `bounded read: ${total} bytes over ${ranges.length} range reads`);
    });

    test('extracted legacy Codex read-op uses the deep cap only when turn context is requested', (t) => {
      const file = rolloutName('2026-10-08T12-00-00');
      const head = [line('session_meta', { id: THREAD }, '2026-10-08T12:00:00.000Z'),
        line('turn_context', { model: 'gpt-5.6-sol', turn_id: 'head-turn' }, '2026-10-08T12:01:00.000Z')].join('\n') + '\n';
      const filler = line('event_msg', { type: 'token_count', pad: 'x'.repeat(900) }, '2026-10-08T12:02:00.000Z') + '\n';
      fs.writeFileSync(file, head + filler.repeat(Math.ceil((600 * 1024) / filler.length)));
      assert.ok(fs.statSync(file).size > 512 * 1024, 'precondition: the head turn is outside the default tail');
      const codingModels = require('../../lib/coding-agent-models');
      t.mock.method(codingModels, 'getCodexThreadModelTruth', () => ({ model_id: 'gpt-5.6-sol', model_source: 'state-db', model_observed_at: 1 }));

      const [requested] = resolveAgentModelsRead({ homeDir: home, items: [
        { id: 'deep-turn', agentType: 'codex', codexThreadId: THREAD, wantTurnContext: true },
      ] });
      assert.equal(requested.turnContext.model, 'gpt-5.6-sol');
      assert.equal(requested.turnContext.turnId, 'head-turn');

      const rangeReads = t.mock.method(transcriptSource, 'readTranscriptRangeSync');
      const [ordinary] = resolveAgentModelsRead({ homeDir: home, items: [
        { id: 'model-chip', agentType: 'codex', codexThreadId: THREAD },
      ] });
      assert.equal(ordinary.modelEffort, '', 'ordinary model polling retains the 512 KiB default tail');
      assert.equal('turnContext' in ordinary, false, 'ordinary model polling does not return deep turn context');
      const ordinaryBytes = rangeReads.mock.calls.reduce((sum, call) => sum + call.arguments[2] - call.arguments[1], 0);
      assert.ok(ordinaryBytes > 0 && ordinaryBytes <= require('../../lib/codex-turn-context').TAIL_BYTES,
        `ordinary read-op remains within the default tail cap: ${ordinaryBytes} bytes`);
    });
  });
}

module.exports = { registerFailedFirstTurnCases, registerRoutedSwitchCases, registerEffortAndObserverCases, registerCodexLastTurnContextCases };
