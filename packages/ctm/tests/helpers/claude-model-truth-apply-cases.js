'use strict';

// Shared-entry file-size split.
// Closed, synchronous registration groups were lifted VERBATIM out of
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

function registerConditionalApplyCases({
    assert, describe, harness, test
}) {
  describe('conditional Apply preconditions (controller contract)', () => {
    const OWNER = (processGeneration = 0, agentType = 'claude') => ({
      ctmSessionId: 's1', agentType, providerSessionId: 'resume-1', processGeneration,
    });
    // The durable intent DTO grammar (lib/session-model-intent-contract.js): EXACTLY nine keys, and
    // a revision of at least 1. A read that reports revision 0 carries intent NULL — never a
    // fabricated document. Evidence is the derived transition reference `transition:<id>:<sha256>`.
    const INTENT = (revision = 2, over = {}) => Object.freeze({
      revision, selection: 'claude-sonnet-5-2', selectionKind: 'concrete', routeId: null, effort: null,
      authority: 'ctm-action', evidenceId: `transition:req-${revision}:${'b'.repeat(64)}`,
      userActionId: '5e55d470-5e55-4058-8b92-27d0461b057a', changedAtMs: 1_700_000_000_000 + revision, ...over,
    });
    const NO_INTENT = Object.freeze({ revision: 0, intent: null });
    // A concrete, qualified NATIVE target receipt: a native relaunch resumes the SAME provider
    // thread (matching the prepared `--resume` plan), bumps the generation, and has NO routed
    // profile/facts/route — a native target must not invent routing metadata.
    const TARGET = Object.freeze({
      providerThreadId: 'resume-1', processGeneration: 1,
      profileFingerprint: null, factsRevision: null, routeId: null,
    });
    // The legitimate started-target session record the controller would read back: the physical
    // owner fields plus the actual execution recipe carrying the harness and the transition UUID.
    const nativeTargetReceipt = (h) => {
      const entry = h.svc.get('s1');
      return {
        ...TARGET,
        modelExecutionRecipe: { version: 1, ctmSessionId: 's1', harness: 'codex-cli',
          providerThreadId: TARGET.providerThreadId, processGeneration: TARGET.processGeneration,
          routeId: null, wireModelId: null, profileFingerprint: null, factsRevision: null,
          transitionId: entry ? entry.id : null },
      };
    };
    // The completed-turn tuple the observer would see on that exact started target (its real
    // null profile/facts, never a `>0` bypass).
    const targetObservation = (h, over = {}) => ({
      model: 'gpt-5.6-terra', source: 'codex:turn-context', outcome: 'completed',
      observedAtMs: h.svc.get('s1').relaunched_at + 5, turnId: 'turn-confirm-1',
      processGeneration: TARGET.processGeneration, providerThreadId: TARGET.providerThreadId,
      routeId: TARGET.routeId, profileFingerprint: TARGET.profileFingerprint, factsRevision: TARGET.factsRevision,
      ...over,
    });
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    // Deterministic canonical server ids for the fixture (production's own default is crypto.randomUUID()).
    const uuidIds = () => { let n = 0; return () => `6d1f0c8a-0000-4000-8000-${String(n += 1).padStart(12, '0')}`; };
    const settleAsync = async (turns = 24) => {
      for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setImmediate(resolve));
    };
    const NO_WORK = Object.freeze({ prepares: 0, begins: 0, journal: [], park: 0, restore: 0, defaults: 0, persisted: 0, routes: 0, pty: 0 });
    const workOf = (h) => ({
      prepares: h.seen.prepares, begins: h.seen.begins.length, journal: [...h.calls.journal],
      park: h.calls.park.length, restore: h.calls.restore.length, defaults: h.calls.defaults.length,
      persisted: h.calls.persisted.length, routes: h.calls.persistedRoutes.length, pty: h.calls.pty.length,
    });
    const preparingFrames = (h) => h.calls.broadcast.filter((m) => m && m.request && m.request.state === 'preparing').length;
    const body = (over = {}) => ({
      model_id: 'claude-sonnet-5-2', scope: 'session', client_request_id: 'c1',
      expected_owner: OWNER(0), expected_intent_revision: 0, ...over,
    });
    const codexBody = (over = {}) => ({
      model_id: 'gpt-5.6-terra', scope: 'session+default', client_request_id: 'c1',
      expected_owner: OWNER(0, 'codex'), expected_intent_revision: 0, ...over,
    });

    // A focused fixture: the real controller plus the two settled seams. Everything else is the
    // shared state-machine harness, so park/restore/journal/default writers keep their real shapes.
    // `prepareTargetPlan` returns a REAL plan (generation = source + 1 plus its launch plan) so a
    // confirmation can only settle against a coherent started-target receipt.
    function conditional({ readModelIntent, beginTransition, ownerRef = { current: OWNER(0) }, ...harnessInit } = {}) {
      const seen = { prepares: 0, begins: [], intentReads: 0 };
      const readIntent = readModelIntent || (async () => ({ ...NO_INTENT }));
      const h = harness({
        ...harnessInit,
        newId: typeof harnessInit.newId === 'function' ? harnessInit.newId : uuidIds(),
        captureActionContext: typeof harnessInit.captureActionContext === 'function' ? harnessInit.captureActionContext : ((sessionId) => {
          if (sessionId !== 's1') return null;
          const captured = ownerRef.current;
          return { owner: captured, isCurrent: () => ownerRef.current === captured };
        }),
        readModelIntent: async (sessionId) => {
          seen.intentReads += 1;
          return await readIntent(sessionId, seen.intentReads);
        },
        prepareTargetPlan: typeof harnessInit.prepareTargetPlan === 'function' ? harnessInit.prepareTargetPlan : (async ({ sessionId, source }) => {
          seen.prepares += 1;
          const generation = Number(source.processGeneration || 0) + 1;
          return { ok: true, generation, launchPlan: { sessionId, generation, agentType: source.agent,
            args: ['--resume', source.providerThreadId],
            resume: { sessionId: source.providerThreadId, providerResumeId: source.providerThreadId } } };
        }),
        beginTransition: typeof beginTransition === 'function' ? beginTransition
          : typeof harnessInit.beginTransition === 'function' ? harnessInit.beginTransition
            : (async (input) => {
              seen.begins.push(input);
              const sourceGeneration = Number(input.source.processGeneration || 0);
              return { ok: true, transition: { transitionId: input.transitionId, revision: 0, state: 'queued',
                sourceGeneration, targetGeneration: sourceGeneration + 1 } };
            }),
      });
      return { ...h, seen, ownerRef };
    }

    // A recovered awaiting-transition row and its optional NEW nested approval. A `request` WITHOUT
    // an `approval` property is the legacy document; a present-but-malformed approval is a typed
    // refusal (never a silent legacy downgrade).
    const RECOVERED_TRANSITION_ID = '7c9f2b40-1111-4000-8000-000000000009';
    const recoveredTransition = (request) => ({
      transition_id: RECOVERED_TRANSITION_ID, revision: 3, state: 'awaiting_turn',
      source_generation: 0, target_generation: 1, created_at: '2026-10-15T00:00:00.000Z',
      source_recipe: { id: 't:source', sessionId: 's1', providerThreadId: 'resume-1', harness: 'claude-code', processGeneration: 0 },
      target_recipe: { id: 't:target', sessionId: 's1', providerThreadId: 'resume-1', harness: 'claude-code',
        processGeneration: 1, routeId: null, wireModelId: null, profileFingerprint: null, factsRevision: null },
      request,
    });
    const NEW_APPROVAL = Object.freeze({ version: 1, expectedIntentRevision: 0, sourceOwner: OWNER(0),
      // The canonical server request id IS the approval action id.
      userActionId: RECOVERED_TRANSITION_ID, clientRequestId: 'c1',
      authority: 'ctm-action', operation: 'set-selection', effortAction: { action: 'delete', value: null } });
    const recoveryReceipt = Object.freeze({
      sessionId: 's1', processGeneration: 1, providerThreadId: 'resume-1', transitionId: RECOVERED_TRANSITION_ID,
      routeId: null, wireModelId: null, profileFingerprint: null, factsRevision: null,
    });
    const recoveredHarness = (over = {}) => conditional({
      info: { type: 'pty', agent: 'claude', modelId: 'claude-opus-5-5', resumeId: 'resume-1', processGeneration: 1, live: true },
      ownerRef: { current: OWNER(1) },
      ...over,
    });

    test('missing preconditions refuse 409 model_preconditions_required with zero controller work', async () => {
      const cases = [
        { model_id: 'claude-sonnet-5-2', scope: 'session', client_request_id: 'c1' },
        { model_id: 'claude-sonnet-5-2', scope: 'session', client_request_id: 'c1', expected_owner: OWNER(0) },
        { model_id: 'claude-sonnet-5-2', scope: 'session', client_request_id: 'c1', expected_intent_revision: 0 },
      ];
      for (const requestBody of cases) {
        const h = conditional();
        const res = await h.svc.request('s1', requestBody);
        assert.equal(res.ok, false, JSON.stringify(requestBody));
        assert.equal(res.status, 409, JSON.stringify(requestBody));
        assert.equal(res.code, 'model_preconditions_required', JSON.stringify(requestBody));
        assert.deepEqual(workOf(h), NO_WORK, 'a refused precondition prepares/claims/parks nothing');
        assert.equal(h.seen.intentReads, 0, 'a refused precondition never reaches the durable intent store');
        assert.equal(h.calls.broadcast.length, 0, 'a refused precondition emits nothing publicly');
      }
    });

    test('malformed precondition tuples, revisions and unapproved approval fields refuse 400 model_preconditions_invalid', async () => {
      const malformedOwners = [
        { ctmSessionId: 's1', agentType: 'claude', providerSessionId: 'resume-1' },   // missing processGeneration
        { ...OWNER(0), approval_id: 'browser-authored' },                              // unapproved extra key
        { ...OWNER(0), processGeneration: '0' },                                       // string generation
        { ...OWNER(0), processGeneration: -1 },                                        // out of range
        { ...OWNER(0), processGeneration: 1.5 },                                       // not an integer
        { ...OWNER(0), providerSessionId: '' },                                        // empty thread id
        { ...OWNER(0), agentType: 'gpt' },                                             // unknown agent type
        ['s1', 'claude', 'resume-1', 0],                                               // not an object
      ];
      for (const expected_owner of malformedOwners) {
        const h = conditional();
        const res = await h.svc.request('s1', body({ expected_owner }));
        assert.equal(res.ok, false, JSON.stringify(expected_owner));
        assert.equal(res.status, 400, JSON.stringify(expected_owner));
        assert.equal(res.code, 'model_preconditions_invalid', JSON.stringify(expected_owner));
        assert.deepEqual(workOf(h), NO_WORK, JSON.stringify(expected_owner));
        assert.equal(h.calls.broadcast.length, 0);
      }
      for (const expected_intent_revision of [-1, 1.5, '0', {}, true]) {
        const h = conditional();
        const res = await h.svc.request('s1', body({ expected_intent_revision }));
        assert.equal(res.status, 400, JSON.stringify(expected_intent_revision));
        assert.equal(res.code, 'model_preconditions_invalid', JSON.stringify(expected_intent_revision));
        assert.deepEqual(workOf(h), NO_WORK);
      }
      for (const field of ['userActionId', 'user_action_id', 'approval', 'pad']) {
        const h = conditional();
        const res = await h.svc.request('s1', { ...body(), [field]: 'browser-authored' });
        assert.equal(res.status, 400, field);
        assert.equal(res.code, 'model_preconditions_invalid', field);
        assert.deepEqual(workOf(h), NO_WORK, field);
      }
    });

    test('an unknown canonical owner refuses 409 owner_not_ready instead of synthesizing a generation', async () => {
      const h = conditional({ ownerRef: { current: null } });
      const res = await h.svc.request('s1', body());
      assert.equal(res.ok, false);
      assert.equal(res.status, 409);
      assert.equal(res.code, 'owner_not_ready');
      assert.deepEqual(workOf(h), NO_WORK);
      assert.equal(h.calls.broadcast.length, 0);
    });

    test('a legitimate canonical generation 0 is accepted and reaches the real journal claim', async () => {
      // A busy lead keeps this a pure admission control: no target is prepared, so the assertion
      // cannot lean on a post-restore generation change.
      const h = conditional({ idle: false });
      const res = await h.svc.request('s1', body());
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.match(res.request.id, UUID_RE, 'a new request carries a canonical server UUID');
      assert.equal(res.request.state, 'queued');
      assert.equal(h.seen.prepares, 1);
      assert.equal(h.seen.begins.length, 1);
      assert.equal(h.seen.begins[0].transitionId, res.request.id, 'the journal claim is keyed by the same request id');
      assert.equal(h.seen.begins[0].source.processGeneration, 0, 'generation 0 is a real owner, never replaced by a fallback');
      assert.equal(h.seen.begins[0].request.approval.userActionId, res.request.id,
        'the canonical server request id is the approval action id');
      assert.deepEqual(h.calls.journal, ['preparing', 'verified'], 'the durable journal is claimed at the real boundary');
      await h.svc.settled('s1');
    });

    test('the journal claim carries the closed approved request with the effective effort action', async () => {
      const REQUEST_KEYS = ['approval', 'effort', 'effortOnly', 'modelId', 'scope'];
      const APPROVAL_KEYS = ['authority', 'clientRequestId', 'effortAction', 'expectedIntentRevision',
        'operation', 'sourceOwner', 'userActionId', 'version'];
      const cases = [
        { name: 'explicit level', request: body({ effort: 'high' }), modelId: 'claude-sonnet-5-2', effort: 'high', effortOnly: false, operation: 'set-selection', action: 'set', value: 'high' },
        { name: 'explicit empty (model default)', request: body({ effort: '' }), modelId: 'claude-sonnet-5-2', effort: '', effortOnly: false, operation: 'set-selection', action: 'delete', value: null },
        { name: 'omitted effort', request: body(), modelId: 'claude-sonnet-5-2', effort: null, effortOnly: false, operation: 'set-selection', action: 'none', value: null },
        { name: 'effort-only (no model_id)', modelId: 'claude-opus-5-5', effort: 'high', effortOnly: true, operation: 'effort-only', action: 'set', value: 'high',
          request: { scope: 'session', effort: 'high', client_request_id: 'c1', expected_owner: OWNER(0), expected_intent_revision: 0 } },
      ];
      for (const c of cases) {
        const h = conditional({ idle: false });
        const res = await h.svc.request('s1', c.request);
        assert.equal(res.ok, true, `${c.name}: ${JSON.stringify(res)}`);
        assert.equal(h.seen.begins.length, 1, c.name);
        const claim = h.seen.begins[0];
        assert.deepEqual(Object.keys(claim.request).sort(), REQUEST_KEYS, `${c.name}: the persisted request is a closed DTO`);
        assert.equal(claim.request.modelId, c.modelId, c.name);
        assert.equal(claim.request.scope, 'session', c.name);
        assert.equal(claim.request.effort, c.effort, c.name);
        assert.equal(claim.request.effortOnly, c.effortOnly, c.name);
        const approval = claim.request.approval;
        assert.deepEqual(Object.keys(approval).sort(), APPROVAL_KEYS, `${c.name}: the approval is a closed DTO`);
        assert.equal(approval.version, 1, c.name);
        assert.equal(approval.authority, 'ctm-action', c.name);
        assert.equal(approval.operation, c.operation, c.name);
        assert.equal(approval.clientRequestId, 'c1', c.name);
        assert.deepEqual(approval.sourceOwner, OWNER(0), `${c.name}: the approval carries the immutable SOURCE owner`);
        assert.equal(approval.expectedIntentRevision, 0, c.name);
        assert.match(approval.userActionId, UUID_RE, `${c.name}: a canonical server UUID`);
        assert.equal(approval.userActionId, res.request.id, c.name);
        assert.deepEqual(approval.effortAction, { action: c.action, value: c.value }, c.name);
        await h.svc.settled('s1');
      }
      // An accepted unsupported stored effort is an explicit delete, and the journal keeps a null
      // request effort rather than inventing a level for a model that cannot take it.
      const h = conditional({ idle: false, stored: 'xhigh' });
      const res = await h.svc.request('s1', body());
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(h.seen.begins[0].request.effort, null);
      assert.equal(h.seen.begins[0].request.approval.effortAction.action, 'delete');
      assert.equal(h.seen.begins[0].request.approval.effortAction.value, null);
      await h.svc.settled('s1');
    });

    test('the public request carries the bounded source owner and never a predicted target owner', async () => {
      const h = conditional({ idle: false });
      const res = await h.svc.request('s1', body());
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.deepEqual(res.request.source_owner, OWNER(0), 'the submitted immutable source owner is published');
      assert.equal(res.request.target_owner, null, 'no target owner is published before a real started receipt');
      for (const field of ['sourceInfo', 'approval', 'capture', 'launchEnvironment', 'launchContext', 'session', 'env']) {
        assert.equal(Object.hasOwn(res.request, field), false, `${field} must not reach the public request`);
      }
      await h.svc.settled('s1');
    });

    test('a stale expected owner refuses 409 model_owner_changed and preserves the request it did not replace', async () => {
      const h = conditional({ idle: false });
      const first = await h.svc.request('s1', body());
      assert.equal(first.ok, true, JSON.stringify(first));
      await h.svc.settled('s1');
      const before = workOf(h);
      const preparingBefore = preparingFrames(h);
      const res = await h.svc.request('s1', body({ client_request_id: 'c2', expected_owner: OWNER(1) }));
      assert.equal(res.ok, false);
      assert.equal(res.status, 409);
      assert.equal(res.code, 'model_owner_changed');
      assert.deepEqual(workOf(h), before, 'a refused precondition mutates nothing');
      assert.equal(preparingFrames(h), preparingBefore, 'the refused request never emits preparing');
      const queued = h.svc.get('s1');
      assert.equal(queued.id, first.request.id, 'the queued request keeps its identity');
      assert.equal(queued.state, 'queued');
      assert.ok(h.calls.broadcast.every((m) => m.request.state !== 'cancelled'), 'the queued request is not cancelled or aborted');
      // A tuple naming a DIFFERENT session is owner drift, not a missing precondition.
      const wrongSession = await h.svc.request('s1', body({ client_request_id: 'c3',
        expected_owner: { ...OWNER(0), ctmSessionId: 'other-session' } }));
      assert.equal(wrongSession.status, 409);
      assert.equal(wrongSession.code, 'model_owner_changed');
      assert.equal(wrongSession.ok, false);
      assert.deepEqual(workOf(h), before, 'a wrong-session tuple mutates nothing either');
    });

    test('a stale expected intent revision refuses 409 model_revision_changed before any controller work', async () => {
      // A valid POSITIVE intent at a different revision: the refusal is a revision drift, never a
      // corrupt document (corruption is a typed 500, asserted separately).
      const h = conditional({ readModelIntent: async () => ({ revision: 4, intent: INTENT(4) }) });
      const res = await h.svc.request('s1', body({ expected_intent_revision: 3 }));
      assert.equal(res.ok, false);
      assert.equal(res.status, 409);
      assert.equal(res.code, 'model_revision_changed');
      assert.ok(h.seen.intentReads >= 1, 'the durable revision was actually read');
      assert.deepEqual(workOf(h), NO_WORK);
      assert.equal(h.calls.broadcast.length, 0);
    });

    test('a source that moves during the async intent read refuses 409 model_owner_changed with zero action writes', async () => {
      let release = null;
      const gate = new Promise((resolve) => { release = resolve; });
      const ownerRef = { current: OWNER(0) };
      const h = conditional({
        ownerRef,
        readModelIntent: async () => { await gate; return { ...NO_INTENT }; },
      });
      const pending = h.svc.request('s1', body());
      pending.catch(() => {});
      try {
        await settleAsync();
        assert.ok(h.seen.intentReads >= 1, 'the durable intent is read before any controller mutation');
        assert.equal(h.seen.prepares, 0, 'no target preparation while the intent read is outstanding');
        assert.deepEqual(h.calls.journal, []);
        assert.equal(h.calls.park.length, 0);
        assert.equal(h.calls.restore.length, 0);
        // The canonical source owner moves while the store reply is still in flight.
        ownerRef.current = OWNER(1);
      } finally { release(); }
      const res = await pending;
      assert.equal(res.ok, false);
      assert.equal(res.status, 409);
      assert.equal(res.code, 'model_owner_changed');
      assert.deepEqual(workOf(h), NO_WORK, 'a source that moved during the read writes nothing');
      assert.equal(h.calls.broadcast.length, 0);
      await h.svc.settled('s1');
    });

    test('a same-client-id retry of the SAME original action returns the active request without a second claim', async () => {
      const h = conditional({ idle: false });
      const first = await h.svc.request('s1', body({ effort: null }));
      assert.equal(first.ok, true, JSON.stringify(first));
      await h.svc.settled('s1');
      const before = workOf(h);
      const preparingBefore = preparingFrames(h);
      // `null` effort follows the omitted meaning, so this is the same semantic action.
      const retry = await h.svc.request('s1', body());
      assert.equal(retry.ok, true, JSON.stringify(retry));
      assert.equal(retry.request.id, first.request.id);
      assert.deepEqual(workOf(h), before, 'a same-action retry prepares/claims/parks nothing new');
      assert.equal(preparingFrames(h), preparingBefore, 'a same-action retry emits no second preparing frame');
      await h.svc.settled('s1');
      // An effort-only action (no model_id) dedupes on the same original-action key.
      const eo = conditional({ idle: false });
      const eoBody = () => ({ scope: 'session', effort: 'high', client_request_id: 'c1',
        expected_owner: OWNER(0), expected_intent_revision: 0 });
      const eoFirst = await eo.svc.request('s1', eoBody());
      assert.equal(eoFirst.ok, true, JSON.stringify(eoFirst));
      await eo.svc.settled('s1');
      const eoBefore = workOf(eo);
      const eoRetry = await eo.svc.request('s1', eoBody());
      assert.equal(eoRetry.ok, true, JSON.stringify(eoRetry));
      assert.equal(eoRetry.request.id, eoFirst.request.id);
      assert.deepEqual(workOf(eo), eoBefore, 'an effort-only retry prepares/claims nothing new');
    });

    test('a same-action retry while the qualified TARGET is active launches nothing and keeps the SOURCE owner', async () => {
      const h = conditional({
        idle: true,
        info: { type: 'pty', agent: 'codex', modelId: 'gpt-5.6-terra', resumeId: 'resume-1', live: true },
        ownerRef: { current: OWNER(0, 'codex') },
        restoreResult: () => {
          h.state.info = { ...h.state.info, ...nativeTargetReceipt(h) };
          h.ownerRef.current = OWNER(1, 'codex');
          return true;
        },
      });
      const first = await h.svc.request('s1', codexBody());
      assert.equal(first.ok, true, JSON.stringify(first));
      await h.svc.settled('s1');
      assert.equal(h.svc.get('s1').state, 'awaiting_turn');
      const before = workOf(h);
      const retry = await h.svc.request('s1', codexBody());
      if (retry.ok) assert.equal(retry.request.id, first.request.id, 'a same-action retry returns the active request');
      else assert.equal(retry.status, 409, 'an active-target retry may refuse, but never launches again');
      assert.deepEqual(workOf(h), before, 'an active-target retry prepares/claims/parks nothing new');
      assert.equal(h.calls.park.length, 1, 'the source was parked exactly once for this action');
      assert.equal(h.calls.restore.length, 1, 'the target was started exactly once for this action');
      const req = h.svc.get('s1');
      assert.equal(req.state, 'awaiting_turn', 'the active request is untouched by the retry');
      assert.deepEqual(req.source_owner, OWNER(0, 'codex'), 'expected_owner stays the immutable SOURCE, never the target');
      assert.deepEqual(req.target_owner, { ctmSessionId: 's1', agentType: 'codex',
        providerSessionId: TARGET.providerThreadId, processGeneration: TARGET.processGeneration },
      'the started target receipt is an unchanged four-core tuple');
    });

    test('a same-client-id retry with a DIFFERENT original action refuses 409 client_request_conflict before any side effect', async () => {
      const CODEX_INFO = { type: 'pty', agent: 'codex', modelId: 'gpt-5.6-terra', resumeId: 'resume-1', live: true };
      let routeResolutions = 0;
      const conflicts = [
        { name: 'different model', first: body(), second: body({ model_id: 'claude-opus-5-5' }) },
        { name: 'different effort level', first: body({ effort: 'high' }), second: body({ effort: 'low' }) },
        { name: 'explicit empty effort vs omitted', first: body({ effort: '' }), second: body() },
        { name: 'different expected owner', first: body(), second: body({ expected_owner: OWNER(1) }) },
        { name: 'different expected revision', first: body(), second: body({ expected_intent_revision: 1 }) },
        // A scope change needs a Codex session: `session+default` is refused for Claude earlier.
        { name: 'different scope', init: { info: CODEX_INFO, ownerRef: { current: OWNER(0, 'codex') } },
          first: codexBody(), second: codexBody({ scope: 'session' }) },
        // Route PRESENCE differs, so the semantic key differs. The refusal must precede any route
        // resolution: a routed callback stub is provided and must never be consulted.
        { name: 'route presence', init: { resolveLeadRoute: async () => { routeResolutions += 1; return { ok: false, reason: 'proxy_unconfigured' }; } },
          first: body(), second: body({ route_id: 'r1' }) },
      ];
      for (const c of conflicts) {
        const h = conditional({ idle: false, ...(c.init || {}) });
        const first = await h.svc.request('s1', c.first);
        assert.equal(first.ok, true, `${c.name}: ${JSON.stringify(first)}`);
        await h.svc.settled('s1');
        const before = workOf(h);
        const res = await h.svc.request('s1', c.second);
        assert.equal(res.ok, false, c.name);
        assert.equal(res.status, 409, c.name);
        assert.equal(res.code, 'client_request_conflict', c.name);
        assert.deepEqual(workOf(h), before, `${c.name}: a conflicting retry mutates nothing`);
        assert.equal(h.svc.get('s1').id, first.request.id, c.name);
        assert.ok(h.calls.broadcast.every((m) => m.request.state !== 'cancelled'), c.name);
      }
      assert.equal(routeResolutions, 0, 'a key conflict is refused before any route resolution');
    });

    test('an intent revision that moves after history revalidation refuses 409 model_revision_changed before park', async () => {
      const reads = [{ ...NO_INTENT }, { revision: 1, intent: INTENT(1) }];
      const probe = { readsAtRevalidation: null };
      // Pre-park history REVALIDATION belongs to the Codex conversion path only -- a Claude
      // source no longer revalidates a converted snapshot -- so this ordering case is asserted on a
      // Codex source, which still runs it.
      const h = conditional({
        info: { type: 'pty', agent: 'codex', modelId: 'gpt-5.6-terra', resumeId: 'resume-1', routeId: 'r-source', live: true },
        ownerRef: { current: OWNER(0, 'codex') },
        prepareHistoryResult: { ok: true, action: 'fork', checkpoint: 'fixture-checkpoint' },
        revalidateHistoryBeforePark: async () => { probe.readsAtRevalidation = h.seen.intentReads; return { ok: true }; },
        readModelIntent: async (sessionId, read) => ({ ...reads[Math.min(read - 1, reads.length - 1)] }),
      });
      const res = await h.svc.request('s1', codexBody());
      assert.equal(res.ok, true, JSON.stringify(res));
      await h.svc.settled('s1');
      assert.ok(probe.readsAtRevalidation >= 1, 'the durable intent was read before history revalidation');
      assert.ok(h.seen.intentReads > probe.readsAtRevalidation, 'the intent revision is re-read after history revalidation');
      const req = h.svc.get('s1');
      assert.equal(req.state, 'failed', JSON.stringify(req));
      assert.equal(req.reason, 'model_revision_changed');
      assert.deepEqual(h.calls.park, [], 'the provider was never parked');
      assert.deepEqual(h.calls.restore, []);
      assert.deepEqual(h.calls.defaults, []);
      assert.deepEqual(h.calls.persisted, []);
      assert.equal(h.calls.journal.includes('handing_off'), false, 'no irreversible handoff phase is journaled');
    });

    test('a typed claim refusal is propagated, not disguised as an accepted request', async () => {
      const h = conditional({ beginTransition: async () => ({ ok: false, code: 'model_revision_changed' }) });
      const res = await h.svc.request('s1', body());
      assert.equal(res.ok, false, JSON.stringify(res));
      assert.equal(res.status, 409);
      assert.equal(res.code, 'model_revision_changed');
      assert.equal(h.calls.park.length, 0);
      assert.equal(h.calls.restore.length, 0);
      assert.equal(h.calls.defaults.length, 0);
      assert.deepEqual(h.calls.persisted, []);
    });

    test('typed commit conflicts survive confirmation and never fall through to the Codex default writer', async () => {
      for (const code of ['model_owner_changed', 'model_revision_changed', 'model_effort_changed']) {
        const h = conditional({
          info: { type: 'pty', agent: 'codex', modelId: 'gpt-5.6-terra', resumeId: 'resume-1', live: true },
          ownerRef: { current: OWNER(0, 'codex') },
          // The durable intent is at revision 9, and the store's typed commit conflict reports that
          // validated context back (its own `{revision, intent}` grammar).
          readModelIntent: async () => ({ revision: 9, intent: INTENT(9) }),
          // The real restore swaps the live session onto the started TARGET lifetime.
          restoreResult: () => {
            h.state.info = { ...h.state.info, ...nativeTargetReceipt(h) };
            h.ownerRef.current = OWNER(1, 'codex');
            return true;
          },
          commitTransition: async () => {
            h.calls.commitAttempts += 1;
            // The typed JOURNAL reply: the journal revision is its OWN clock (5); the approved
            // intent revision is a separate one (9) and is what must be forwarded.
            return { committed: false, code, revision: 5, intent_revision: 9, intent: INTENT(9) };
          },
        });
        const res = await h.svc.request('s1', codexBody({ expected_intent_revision: 9 }));
        assert.equal(res.ok, true, `${code}: ${JSON.stringify(res)}`);
        await h.svc.settled('s1');
        assert.equal(h.svc.get('s1').state, 'awaiting_turn', code);
        assert.deepEqual(h.svc.get('s1').target_owner, { ctmSessionId: 's1', agentType: 'codex',
          providerSessionId: TARGET.providerThreadId, processGeneration: TARGET.processGeneration },
        `${code}: the public target owner is the exact four-core tuple from the started receipt`);
        assert.deepEqual(h.svc.get('s1').source_owner, OWNER(0, 'codex'), `${code}: the SOURCE owner stays immutable`);
        const out = await h.svc.observe('s1', targetObservation(h));
        assert.equal(out.settled, true, code);
        assert.equal(out.state, 'failed', code);
        const req = h.svc.get('s1');
        assert.equal(req.reason, code, `the typed commit conflict ${code} must survive the confirmation boundary`);
        assert.equal(req.intent_revision, 9, `${code}: the conflict forwards the APPROVED intent revision, not the journal revision`);
        assert.deepEqual(req.intent, INTENT(9), `${code}: the conflict carries the validated intent document`);
        assert.equal(h.calls.commitAttempts, 1, `${code}: the durable commit callback was really entered`);
        assert.deepEqual(h.calls.defaults, [], 'a conflicted commit never writes the Codex default model');
        assert.deepEqual(h.calls.defaultEfforts, []);
        assert.deepEqual(h.calls.persisted, [], `${code}: no fallback effort writer`);
        assert.deepEqual(h.calls.persistedRoutes, [], `${code}: no fallback route writer`);
      }
    });

    test('a same-client-id request with a DIFFERENT action is refused while the commit is in flight', async () => {
      const commitEntered = Promise.withResolvers();
      const releaseCommit = Promise.withResolvers();
      const h = conditional({
        idle: true,
        info: { type: 'pty', agent: 'codex', modelId: 'gpt-5.6-terra', resumeId: 'resume-1', live: true },
        ownerRef: { current: OWNER(0, 'codex') },
        restoreResult: () => {
          h.state.info = { ...h.state.info, ...nativeTargetReceipt(h) };
          h.ownerRef.current = OWNER(1, 'codex');
          return true;
        },
        commitStarted: () => commitEntered.resolve(),
        commitGate: releaseCommit.promise,
      });
      const first = await h.svc.request('s1', codexBody());
      assert.equal(first.ok, true, JSON.stringify(first));
      await h.svc.settled('s1');
      const confirming = h.svc.observe('s1', targetObservation(h));
      confirming.catch(() => {});
      await commitEntered.promise;
      const newActionWork = () => ({ prepares: h.seen.prepares, begins: h.seen.begins.length,
        journal: [...h.calls.journal], park: h.calls.park.length, restore: h.calls.restore.length, pty: h.calls.pty.length });
      const before = newActionWork();
      try {
        const conflict = await h.svc.request('s1', codexBody({ model_id: 'gpt-5.6-sol' }));
        assert.equal(conflict.ok, false);
        assert.equal(conflict.status, 409);
        assert.equal(conflict.code, 'client_request_conflict',
          'a committing request still compares the ORIGINAL action before any side effect');
        assert.deepEqual(newActionWork(), before, 'the refused committing-phase request prepares/claims/parks nothing');
      } finally { releaseCommit.resolve(); }
      const out = await confirming;
      assert.equal(out.state, 'applied', 'the in-flight confirmation still lands');
      await h.svc.settled('s1');
    });

    test('a confirmed commit is the only path that writes the Codex default model', async () => {
      const h = conditional({
        info: { type: 'pty', agent: 'codex', modelId: 'gpt-5.6-terra', resumeId: 'resume-1', live: true },
        ownerRef: { current: OWNER(0, 'codex') },
        restoreResult: () => {
          h.state.info = { ...h.state.info, ...nativeTargetReceipt(h) };
          h.ownerRef.current = OWNER(1, 'codex');
          return true;
        },
      });
      const res = await h.svc.request('s1', codexBody());
      assert.equal(res.ok, true, JSON.stringify(res));
      await h.svc.settled('s1');
      assert.equal(h.svc.get('s1').state, 'awaiting_turn');
      assert.deepEqual(h.calls.defaults, [], 'nothing is written before the turn is confirmed');
      await h.svc.observe('s1', targetObservation(h));
      assert.equal(h.svc.get('s1').state, 'applied');
      assert.deepEqual(h.calls.defaults, ['gpt-5.6-terra'], 'the default is written only after the confirmed commit');
    });

    test('a recovered new-format transition preserves its client id and its effective delete effort', async () => {
      const transition = recoveredTransition({ modelId: 'claude-sonnet-5-2', effort: null, scope: 'session',
        effortOnly: false, approval: NEW_APPROVAL });
      const h = recoveredHarness();
      const adopted = h.svc.adoptAwaitingTransition({ sessionId: 's1', transition, actual: { ...recoveryReceipt } });
      assert.equal(adopted.ok, true, JSON.stringify(adopted));
      assert.equal(adopted.request.client_request_id, 'c1', 'the approved client id survives recovery');
      assert.deepEqual(adopted.request.source_owner, OWNER(0), 'the recovered SOURCE owner is the original immutable one');
      for (const field of ['approval', 'expectedOwner', 'expectedIntentRevision', 'effortAction', 'sourceOwner', 'userActionId']) {
        assert.equal(Object.hasOwn(adopted.request, field), false, `${field} must not leak onto the public request`);
      }
      // A same-action retry after adoption never launches again and never rewrites the SOURCE owner.
      const before = { park: h.calls.park.length, recovery: h.calls.recovery.length, prepares: h.seen.prepares };
      const retry = await h.svc.request('s1', body());
      if (retry.ok) assert.equal(retry.request.id, adopted.request.id, 'a replayed retry returns the recovered request');
      else assert.equal(retry.status, 409, 'a settled replay may refuse, but never launches');
      assert.equal(h.calls.park.length, before.park, 'a recovered retry never parks the source again');
      assert.equal(h.calls.recovery.length, before.recovery);
      assert.equal(h.seen.prepares, before.prepares, 'a recovered retry prepares no new target');
      assert.equal(h.svc.get('s1').state, 'awaiting_turn', 'the recovered request survived the replay untouched');
      assert.deepEqual(h.svc.get('s1').source_owner, OWNER(0), 'the recovered SOURCE owner stays immutable');
      await h.svc.observe('s1', { model: 'claude-sonnet-5-2', source: 'transcript:turn', observedAtMs: h.svc.get('s1').relaunched_at + 5,
        turnId: 'turn-recovered-1', processGeneration: 1, providerThreadId: 'resume-1',
        routeId: null, profileFingerprint: null, factsRevision: null });
      assert.equal(h.svc.get('s1').state, 'applied');
      assert.deepEqual(h.calls.persisted, [['s1', 'claude', null]],
        'the accepted delete effort is applied, never collapsed back to none');
    });

    test('a recovered EFFORT-ONLY transition reconstructs its original absent model and route', async () => {
      const approval = { ...NEW_APPROVAL, operation: 'effort-only', effortAction: { action: 'set', value: 'high' } };
      const transition = recoveredTransition({ modelId: 'claude-opus-5-5', effort: 'high', scope: 'session',
        effortOnly: true, approval });
      const h = recoveredHarness();
      const adopted = h.svc.adoptAwaitingTransition({ sessionId: 's1', transition, actual: { ...recoveryReceipt } });
      assert.equal(adopted.ok, true, JSON.stringify(adopted));
      assert.deepEqual(adopted.request.source_owner, OWNER(0));
      // The ORIGINAL body omitted model and route; the same body must dedupe, never conflict.
      const before = { park: h.calls.park.length, prepares: h.seen.prepares };
      const retry = await h.svc.request('s1', { scope: 'session', effort: 'high', client_request_id: 'c1',
        expected_owner: OWNER(0), expected_intent_revision: 0 });
      // The EXISTING handoff-confirmation gate legitimately refuses an active awaiting_turn request;
      // what must NOT happen is a semantic key conflict for the unchanged original action.
      assert.equal(retry.ok, false, JSON.stringify(retry));
      assert.equal(retry.status, 409);
      assert.equal(retry.code, 'lead_switch_recovery_required',
        'an unchanged original action is never reported as a semantic key conflict');
      assert.notEqual(retry.code, 'client_request_conflict');
      assert.equal(h.svc.get('s1').id, adopted.request.id, 'the adopted request keeps its identity');
      assert.equal(h.calls.park.length, before.park);
      assert.equal(h.seen.prepares, before.prepares);
      // A DIFFERENT explicit model under the same client id is a different original action.
      const conflict = await h.svc.request('s1', { model_id: 'claude-sonnet-5-2', scope: 'session',
        client_request_id: 'c1', expected_owner: OWNER(0), expected_intent_revision: 0 });
      assert.equal(conflict.status, 409, JSON.stringify(conflict));
      assert.equal(conflict.code, 'client_request_conflict');
    });

    test('a recovered EFFORT-ONLY action that INHERITED a routed target still keys on the absent original', async () => {
      const approval = { ...NEW_APPROVAL, operation: 'effort-only', effortAction: { action: 'set', value: 'xhigh' } };
      const routed = { ...recoveredTransition({ modelId: 'deepseek-v4p1-flash', effort: 'xhigh', scope: 'session',
        effortOnly: true, approval }),
        target_recipe: { id: 't:target', sessionId: 's1', providerThreadId: 'resume-1', harness: 'claude-code',
          processGeneration: 1, routeId: 'r1', wireModelId: 'deepseek-v4p1-flash',
          profileFingerprint: null, factsRevision: null } };
      const routeOwnership = { staged: true, transitionId: RECOVERED_TRANSITION_ID, processGeneration: 1,
        providerThreadId: 'resume-1', routeId: 'r1', model: 'deepseek-v4p1-flash',
        profileFingerprint: null, factsRevision: null };
      const h = recoveredHarness();
      const adopted = h.svc.adoptAwaitingTransition({ sessionId: 's1', transition: routed,
        routeOwnership, actual: { ...recoveryReceipt, routeId: 'r1', wireModelId: 'deepseek-v4p1-flash' } });
      assert.equal(adopted.ok, true, JSON.stringify(adopted));
      // The ORIGINAL body omitted model AND route; the inherited target route must not change the key.
      const before = { park: h.calls.park.length, prepares: h.seen.prepares };
      const retry = await h.svc.request('s1', { scope: 'session', effort: 'xhigh', client_request_id: 'c1',
        expected_owner: OWNER(0), expected_intent_revision: 0 });
      assert.equal(retry.ok, false, JSON.stringify(retry));
      assert.equal(retry.status, 409);
      assert.equal(retry.code, 'lead_switch_recovery_required');
      assert.notEqual(retry.code, 'client_request_conflict',
        'a routed inheritance must not turn the original effort-only key into a conflict');
      assert.equal(h.svc.get('s1').id, adopted.request.id);
      assert.equal(h.calls.park.length, before.park);
      assert.equal(h.seen.prepares, before.prepares);
    });

    test('a recovered target that is zero, equal, older or has a mismatched recipe generation is refused', async () => {
      const cases = [
        ['target zero', { target_generation: 0 }],
        ['target equal to source', { target_generation: 0, source_generation: 0, rebuild: (t) => t }],
        ['target older than source', { source_generation: 3, target_generation: 1 }],
      ];
      for (const [label, over] of cases) {
        const h = recoveredHarness();
        const transition = recoveredTransition({ modelId: 'claude-sonnet-5-2', effort: null, scope: 'session',
          effortOnly: false, approval: NEW_APPROVAL });
        transition.source_generation = over.source_generation ?? transition.source_generation;
        transition.target_generation = over.target_generation;
        const adopted = h.svc.adoptAwaitingTransition({ sessionId: 's1', transition,
          actual: { ...recoveryReceipt, processGeneration: over.target_generation } });
        assert.equal(adopted.ok, false, label);
        assert.equal(h.svc.get('s1'), null, `${label}: no entry is adopted`);
        assert.equal(h.calls.persisted.length, 0, label);
      }
      // A mismatched TARGET RECIPE generation is refused even with a coherent row.
      {
        const h = recoveredHarness();
        const transition = recoveredTransition({ modelId: 'claude-sonnet-5-2', effort: null, scope: 'session',
          effortOnly: false, approval: NEW_APPROVAL });
        transition.target_recipe = { ...transition.target_recipe, processGeneration: 9 };
        const adopted = h.svc.adoptAwaitingTransition({ sessionId: 's1', transition, actual: { ...recoveryReceipt } });
        assert.equal(adopted.ok, false, 'mismatched target recipe generation');
        assert.equal(h.svc.get('s1'), null);
      }
      // Valid control: raw source 0 -> positive target 1.
      {
        const h = recoveredHarness();
        const transition = recoveredTransition({ modelId: 'claude-sonnet-5-2', effort: null, scope: 'session',
          effortOnly: false, approval: NEW_APPROVAL });
        const adopted = h.svc.adoptAwaitingTransition({ sessionId: 's1', transition, actual: { ...recoveryReceipt } });
        assert.equal(adopted.ok, true, JSON.stringify(adopted));
        assert.equal(h.svc.get('s1').state, 'awaiting_turn');
      }
    });

    test('an adopted target never lends its private environment to the reconstructed SOURCE', async () => {
      const build = (reference) => {
        const h = recoveredHarness();
        h.state.info = { ...h.state.info,
          launchEnvironment: { state: 'captured', values: { SECRET_TARGET: 'sk-target' } } };
        const transition = recoveredTransition({ modelId: 'claude-sonnet-5-2', effort: null, scope: 'session',
          effortOnly: false, approval: NEW_APPROVAL });
        // The source recipe must name the QUALIFIED ORIGINAL source model (the reconstruction refuses a
        // recipe with neither wireModelId nor sourceModelId) and carry the environment marker.
        transition.source_recipe = { ...transition.source_recipe,
          sourceModelId: 'claude-opus-5-5', sourceEnvironmentReference: reference };
        return { h, transition };
      };
      const sourceLaunchContext = { executablePath: '/opt/claude', args: ['--resume', 'resume-1'],
        workingDirectory: '/work', homeDir: '/tmp/src-home', processGeneration: 0, providerThreadId: 'resume-1' };
      {
        const { h, transition } = build('private-owner-required');
        // The GENUINE host receipt for this transition: without it the descriptor correctly refuses.
        const adopted = h.svc.adoptAwaitingTransition({ sessionId: 's1', transition,
          actual: { ...recoveryReceipt }, sourceLaunchContext });
        assert.equal(adopted.ok, true, JSON.stringify(adopted));
        h.svc.cancel('s1');
        await h.svc.settled('s1');
        assert.equal(h.calls.recovery.length, 1, 'cancellation schedules exactly one recovery callback');
        const source = h.calls.recovery[0].source;
        assert.equal(source.launchEnvironment.state, 'unknown',
          'a private-owner-required marker without an actually-current SOURCE capture stays unknown');
        assert.equal(JSON.stringify(source).includes('sk-target'), false,
          'the adopted TARGET environment/argv is never borrowed as source private material');
        assert.equal(h.calls.park.length, 0);
      }
      {
        const { h, transition } = build('captured-empty');
        const adopted = h.svc.adoptAwaitingTransition({ sessionId: 's1', transition,
          actual: { ...recoveryReceipt }, sourceLaunchContext });
        assert.equal(adopted.ok, true, JSON.stringify(adopted));
        h.svc.cancel('s1');
        await h.svc.settled('s1');
        assert.equal(h.calls.recovery[0].source.launchEnvironment.state, 'captured');
        assert.deepEqual(h.calls.recovery[0].source.launchEnvironment.values, {},
          'the durable captured-empty marker remains independently valid');
      }
    });

    // A captured Claude startup
    // names its own thread as `--session-id <uuid>` and may still carry that launch's positional
    // prompt, so the rollback recipe is normalized to the canonical owner's exact `--resume <uuid>`
    // before the existing extractor reads it -- the prompt can never execute a second time and every
    // permission/settings operand survives. The adopted TARGET never lends its own argv.
    test('a Claude rollback rebuilds its source launch recipe from the captured --session-id startup', async () => {
      const SOURCE_THREAD = '5e55b4c0-5e55-4b89-87e5-fabb4a03faa9';
      const TARGET_THREAD = '11111111-2222-4333-8444-555555555555';
      const TRANSITION_ID = '7c9f2b40-1111-4000-8000-00000000000a';
      const STARTUP_ARGV = ['--permission-mode', 'plan', '--settings', '/tmp/s.json',
        '--session-id', SOURCE_THREAD, 'fix the failing build'];
      const CANONICAL_ARGS = ['--resume', SOURCE_THREAD, '--permission-mode', 'plan', '--settings', '/tmp/s.json'];
      const STARTUP_PROMPT = 'fix the failing build';
      const context = (over = {}) => ({ executablePath: '/opt/claude', workingDirectory: '/work',
        homeDir: '/tmp/source-home', processGeneration: 0, providerThreadId: SOURCE_THREAD,
        args: [...STARTUP_ARGV], ...over });
      const journal = {
        transition_id: TRANSITION_ID, revision: 3, state: 'awaiting_turn',
        source_generation: 0, target_generation: 1, created_at: '2026-10-15T00:00:00.000Z',
        source_recipe: { id: 't:source', sessionId: 's1', providerThreadId: SOURCE_THREAD,
          harness: 'claude-code', processGeneration: 0, sourceModelId: 'claude-opus-5-5' },
        target_recipe: { id: 't:target', sessionId: 's1', providerThreadId: TARGET_THREAD,
          harness: 'claude-code', processGeneration: 1, routeId: null, wireModelId: null,
          profileFingerprint: null, factsRevision: null },
        request: { modelId: 'claude-sonnet-5-2', effort: null, scope: 'session', effortOnly: false,
          approval: { version: 1, expectedIntentRevision: 0, userActionId: TRANSITION_ID,
            clientRequestId: 'c1', authority: 'ctm-action', operation: 'set-selection',
            effortAction: { action: 'delete', value: null },
            sourceOwner: { ctmSessionId: 's1', agentType: 'claude',
              providerSessionId: SOURCE_THREAD, processGeneration: 0 } } },
      };
      const receipt = { sessionId: 's1', processGeneration: 1, providerThreadId: TARGET_THREAD,
        transitionId: TRANSITION_ID, routeId: null, wireModelId: null, profileFingerprint: null, factsRevision: null };
      const recoveredSource = async ({ sourceLaunchContext, liveOwner, infoLaunchContext = null }) => {
        const h = conditional({
          info: { type: 'pty', agent: 'claude', modelId: 'claude-opus-5-5', resumeId: TARGET_THREAD,
            processGeneration: 1, live: true, ...(infoLaunchContext ? { launchContext: infoLaunchContext } : {}) },
          ownerRef: { current: liveOwner },
        });
        const adopted = h.svc.adoptAwaitingTransition({ sessionId: 's1', transition: journal,
          actual: { ...receipt }, sourceLaunchContext });
        assert.equal(adopted.ok, true, JSON.stringify(adopted));
        h.svc.cancel('s1');
        await h.svc.settled('s1');
        assert.equal(h.calls.recovery.length, 1, 'cancellation schedules exactly one recovery callback');
        return h.calls.recovery[0].source;
      };
      // The approved SOURCE capture binds even though the live owner has already moved to the target:
      // the target's own argv is present in the session record and must never be adopted as source.
      const moved = await recoveredSource({
        sourceLaunchContext: context(),
        infoLaunchContext: { executablePath: '/opt/claude', workingDirectory: '/work', homeDir: '/tmp/target-home',
          args: ['--resume', TARGET_THREAD, '--settings', '/tmp/target.json'],
          processGeneration: 1, providerThreadId: TARGET_THREAD },
        liveOwner: { ctmSessionId: 's1', agentType: 'claude', providerSessionId: TARGET_THREAD, processGeneration: 1 },
      });
      assert.deepEqual(moved.launchContext.args, CANONICAL_ARGS,
        'the startup --session-id selector becomes exactly --resume <canonical>, the prompt is gone, operands survive');
      assert.equal(JSON.stringify(moved).includes('target.json'), false,
        'a moved owner never lends the adopted TARGET its own argv');
      // A still-exact live owner is the only fallback when no captured recipe was supplied.
      const live = await recoveredSource({
        sourceLaunchContext: null,
        infoLaunchContext: context(),
        liveOwner: { ctmSessionId: 's1', agentType: 'claude', providerSessionId: SOURCE_THREAD, processGeneration: 0 },
      });
      assert.deepEqual(live.launchContext.args, CANONICAL_ARGS);
      // Malformed argv, a foreign generation and a foreign thread leave the recipe UNBOUND: the
      // runtime then refuses recovery instead of resuming the wrong conversation.
      const unbound = [
        ['missing operand', context({ args: ['--session-id'] })],
        ['non-string token', context({ args: ['--session-id', SOURCE_THREAD, 42] })],
        ['foreign generation', context({ processGeneration: 1 })],
        ['foreign thread', context({ providerThreadId: TARGET_THREAD })],
      ];
      for (const [label, sourceLaunchContext] of unbound) {
        const source = await recoveredSource({
          sourceLaunchContext,
          liveOwner: { ctmSessionId: 's1', agentType: 'claude', providerSessionId: TARGET_THREAD, processGeneration: 1 },
        });
        assert.equal(source.launchContext, null, label);
        assert.equal(JSON.stringify(source).includes(STARTUP_PROMPT), false, label);
      }
    });


    test('a present approval bound to another transition, session or source owner is refused', async () => {
      const variants = [
        { ...NEW_APPROVAL, userActionId: '5e55d470-5e55-4058-8b92-27d0461b057a' },
        { ...NEW_APPROVAL, sourceOwner: { ...OWNER(0), ctmSessionId: 'other-session' } },
        { ...NEW_APPROVAL, sourceOwner: { ...OWNER(0), providerSessionId: 'other-thread' } },
        { ...NEW_APPROVAL, sourceOwner: { ...OWNER(0), processGeneration: 3 } },
        { ...NEW_APPROVAL, sourceOwner: { ...OWNER(0), agentType: 'codex' } },
      ];
      for (const approval of variants) {
        const h = recoveredHarness();
        const transition = recoveredTransition({ modelId: 'claude-sonnet-5-2', effort: null, scope: 'session',
          effortOnly: false, approval });
        const adopted = h.svc.adoptAwaitingTransition({ sessionId: 's1', transition, actual: { ...recoveryReceipt } });
        assert.equal(adopted.ok, false, JSON.stringify(approval));
        assert.equal(h.svc.get('s1'), null, 'no entry is adopted for a mismatched approval');
        assert.equal(h.calls.persisted.length, 0);
      }
    });

    test('a legacy transition without an approval keeps its legacy shape and writes no effort', async () => {
      const transition = recoveredTransition({ modelId: 'claude-sonnet-5-2', effort: null, scope: 'session', effortOnly: false });
      const h = recoveredHarness();
      const adopted = h.svc.adoptAwaitingTransition({ sessionId: 's1', transition, actual: { ...recoveryReceipt } });
      assert.equal(adopted.ok, true, JSON.stringify(adopted));
      assert.equal(adopted.request.client_request_id, null, 'legacy recovery still publishes no client id');
      await h.svc.observe('s1', { model: 'claude-sonnet-5-2', source: 'transcript:turn', observedAtMs: h.svc.get('s1').relaunched_at + 5,
        turnId: 'turn-legacy-recovered-1', processGeneration: 1, providerThreadId: 'resume-1',
        routeId: null, profileFingerprint: null, factsRevision: null });
      assert.equal(h.svc.get('s1').state, 'applied');
      assert.deepEqual(h.calls.persisted, [], 'a legacy null effort is still none, not a delete');
    });

    test('a present but malformed approval is a typed refusal, never a legacy downgrade', async () => {
      const malformed = [
        null,                                                                        // present-but-null
        { ...NEW_APPROVAL, version: 2 },                                              // wrong version
        { ...NEW_APPROVAL, authority: 'client' },                                     // unapproved authority
        { ...NEW_APPROVAL, operation: 'effort-only' },                                // disagrees with effortOnly:false
        { ...NEW_APPROVAL, effortAction: { action: 'set', value: null } },            // set requires a level
        { ...NEW_APPROVAL, userActionId: 'not-a-uuid' },                              // not a canonical action id
        { ...NEW_APPROVAL, sourceOwner: { ...OWNER(0), extra: 'nope' } },             // extra owner key
      ];
      for (const approval of malformed) {
        const h = recoveredHarness();
        const transition = recoveredTransition({ modelId: 'claude-sonnet-5-2', effort: null, scope: 'session',
          effortOnly: false, approval });
        const adopted = h.svc.adoptAwaitingTransition({ sessionId: 's1', transition, actual: { ...recoveryReceipt } });
        assert.equal(adopted.ok, false, JSON.stringify(approval));
        assert.equal(h.svc.get('s1'), null, 'no legacy entry is adopted for a malformed approval');
        assert.equal(h.calls.persisted.length, 0, 'a malformed approval writes nothing');
      }
    });
  });
}

module.exports = { registerConditionalApplyCases };
