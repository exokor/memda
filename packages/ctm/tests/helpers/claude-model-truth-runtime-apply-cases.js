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

function registerRuntimeConditionalApplyCases({
    assert, describe, queuedClaimRow, runtimeHarness, test
}) {
  describe('conditional Apply preconditions through the REAL runtime factory', () => {
    const { createCodingSessionModelRuntime } = require('../../lib/coding-session-model-runtime');
    const CLIENT_OWNER = { ctmSessionId: 's1', agentType: 'claude', providerSessionId: 'resume-1', processGeneration: 0 };
    const CATALOG_ROW = { model_id: 'claude-sonnet-5-5', display_name: 'Sonnet 5.5', provider_type: 'anthropic', enabled: 1, selectable: true, coding_capable: true };
    const settleAsync = async (turns = 24) => {
      for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setImmediate(resolve));
    };
    const runtimeBody = (over = {}) => ({
      model_id: 'claude-sonnet-5-2', scope: 'session', client_request_id: 'c1',
      expected_owner: CLIENT_OWNER, expected_intent_revision: 0, ...over,
    });
    // The durable intent DTO grammar: exactly nine keys, revision >= 1. A read at revision 0 carries
    // intent NULL, never a fabricated document.
    const INTENT = (revision = 2) => ({
      revision, selection: 'claude-sonnet-5-2', selectionKind: 'concrete', routeId: null, effort: null,
      authority: 'ctm-action', evidenceId: `transition:req-${revision}:${'b'.repeat(64)}`,
      userActionId: '5e55d470-5e55-4058-8b92-27d0461b057a', changedAtMs: 1_700_000_000_000 + revision,
    });
    const NO_INTENT = Object.freeze({ revision: 0, intent: null });
    // A counted store boundary. The durable claim reply is the ACTUAL journal row shape (snake_case,
    // the shape the journal reader returns), never an invented `{ok:true,transition}` envelope.
    function runtimeDb(over = {}) {
      const calls = { begins: 0, advances: 0, commits: 0, syncIntentReads: 0 };
      const dbModule = {
        getSessionLeadEffort: () => null, setSessionLeadEffort: () => 1, deleteSessionLeadEffort: () => 0,
        getSessionLeadRoute: () => null, setSessionLeadRoute: () => 1, deleteSessionLeadRoute: () => 0,
        saveCodingModelProfile: async () => true,
        // A synchronous intent getter must NEVER be the read path; calling it is a hard failure.
        getSessionModelIntent: () => {
          calls.syncIntentReads += 1;
          throw new Error('the synchronous getSessionModelIntent getter is not a permitted read path');
        },
        beginCodingModelTransition: async (input) => {
          calls.begins += 1;
          // The ACTUAL queued store row shape: its own snake_case columns (including the profile
          // fingerprint column, which `acceptClaimRow` now requires to be present and exact).
          return { transition_id: input.transitionId, ctm_session_id: input.ctmSessionId, revision: 0, state: 'queued',
            source_generation: input.sourceGeneration, target_generation: input.targetGeneration,
            source_recipe_id: input.sourceRecipe.id, target_recipe_id: input.targetRecipe.id,
            source_recipe: input.sourceRecipe, target_recipe: input.targetRecipe, request: input.request,
            profile_fingerprint: input.profileFingerprint ?? null };
        },
        advanceCodingModelTransition: async (input) => {
          calls.advances += 1;
          return { changed: true, transition: { revision: input.expectedRevision + 1 } };
        },
        commitCodingModelTransition: async (input) => {
          calls.commits += 1;
          return { committed: true, revision: input.expectedRevision + 1 };
        },
        ...over,
      };
      return { dbModule, calls };
    }
    const intentReply = (op, reply = NO_INTENT) => {
      if (op === 'getSessionModelIntent') return { ...reply };
      throw new Error(`unexpected owner op ${op}`);
    };

    // `generation` names the canonical _modelProcessGeneration; null means the session has NO
    // canonical owner at all (never a synthesized 0 from a launch-plan counter or timestamp).
    function conditionalRuntime({ requestOwner, requestMemdaData, db, generation = 0, ...initial } = {}) {
      let h = null;
      const modelStateRuntime = createCodingSessionModelRuntime({
        getSession: (id) => h.sessions.get(id),
        requestOwner: (op, payload) => requestOwner(op, payload),
      });
      h = runtimeHarness({
        // An explicitly null generation keeps the field ABSENT; the harness default of 0 must not
        // silently turn the unknown-owner negative into a real canonical owner.
        ...(generation === null ? { _modelProcessGeneration: undefined } : { _modelProcessGeneration: generation }),
        ...initial,
        dbModule: (db || runtimeDb()).dbModule,
        requestMemdaData: requestMemdaData || (async () => ({ models: [CATALOG_ROW], next_page_token: '' })),
        modelStateRuntime,
        requestOwner: (op, payload) => requestOwner(op, payload),
      });
      return h;
    }

    test('options carries the canonical expected owner, the durable intent revision and a bounded action state', async () => {
      const ownerRequests = [];
      let catalogReads = 0;
      const db = runtimeDb();
      const h = conditionalRuntime({
        db,
        requestOwner: async (op, payload) => { ownerRequests.push({ op, payload }); return intentReply(op); },
        requestMemdaData: async () => { catalogReads += 1; return { models: [CATALOG_ROW], next_page_token: '' }; },
      });
      const first = await h.rt.options('s1');
      assert.equal(first.status, 200, JSON.stringify(first));
      assert.deepEqual(first.body.expected_owner, CLIENT_OWNER, 'options publishes the exact four-core canonical owner');
      assert.equal(first.body.intent_revision, 0);
      assert.equal(first.body.intent, null, 'revision 0 is an explicit null intent, never a fabricated document');
      assert.equal(first.body.action_state, 'ready');
      assert.deepEqual(ownerRequests, [{ op: 'getSessionModelIntent', payload: { ctmSessionId: 's1' } }],
        'the durable intent is read through the injected domain-routed owner op');
      const second = await h.rt.options('s1');
      assert.equal(second.status, 200);
      assert.equal(catalogReads, 1, 'the per-agent catalog cache is still shared across reads');
      assert.equal(db.calls.syncIntentReads, 0, 'the intent read never falls back to a synchronous getter');
    });

    test('a session with no canonical owner is readable as owner_not_ready and refuses a conditional Apply with zero side effects', async () => {
      const db = runtimeDb();
      const h = conditionalRuntime({ generation: null, db, requestOwner: async (op) => intentReply(op) });
      const options = await h.rt.options('s1');
      assert.equal(options.status, 200, JSON.stringify(options));
      assert.equal(options.body.expected_owner, null, 'an unknown owner is explicit, never a synthesized generation');
      assert.equal(options.body.action_state, 'owner_not_ready');
      assert.equal(options.body.intent_revision, 0, 'a read-only options answer still carries the intent revision');
      assert.equal(options.body.intent, null, 'an absent durable intent stays an explicit null');
      const res = await h.rt.request('s1', runtimeBody());
      assert.equal(res.ok, false, JSON.stringify(res));
      assert.equal(res.status, 409);
      assert.equal(res.code, 'owner_not_ready');
      assert.equal(db.calls.begins, 0, 'the durable journal claim callback was never invoked');
      assert.equal(h.calls.park.length, 0);
      assert.equal(h.calls.wake.length, 0);
      assert.equal(h.calls.broadcast.length, 0);
      // Positive control: the SAME fixture with a canonical owner does reach the store boundary
      // exactly once, so the zero above is a real refusal and not an un-wired counter.
      const admittedDb = runtimeDb();
      const admittedRt = conditionalRuntime({ db: admittedDb, requestOwner: async (op) => intentReply(op) });
      const admitted = await admittedRt.rt.request('s1', runtimeBody());
      assert.equal(admitted.ok, true, JSON.stringify(admitted));
      assert.equal(admittedDb.calls.begins, 1, 'an accepted action claims the durable journal exactly once');
      await admittedRt.rt.settled('s1');
    });

    test('a typed claim refusal from the durable journal is forwarded, never disguised as ok:true', async () => {
      const db = runtimeDb();
      const claims = [];
      db.dbModule.beginCodingModelTransition = async (input) => {
        claims.push(input);
        return { ok: false, code: 'model_revision_changed', intent_revision: 9, intent: INTENT(9) };
      };
      const h = conditionalRuntime({ db, requestOwner: async (op) => intentReply(op, { revision: 9, intent: INTENT(9) }) });
      const res = await h.rt.request('s1', runtimeBody({ expected_intent_revision: 9 }));
      assert.equal(res.ok, false, JSON.stringify(res));
      assert.equal(res.status, 409);
      assert.equal(res.code, 'model_revision_changed');
      assert.equal(res.intent_revision, 9, 'the typed refusal carries the validated current intent revision');
      assert.deepEqual(res.intent, INTENT(9), 'the typed refusal carries the validated current intent document');
      assert.equal(claims.length, 1, 'the durable claim really was attempted exactly once');
      assert.equal(h.calls.park.length, 0, 'a refused claim never parks the source');
      assert.equal(h.calls.wake.length, 0, 'a refused claim never relaunches a target');
      assert.deepEqual(h.calls.routePreparation, []);
    });

    test('one session replacement during the catalog read is redone ONCE from the new capture; a health-only change is not a supersede', async () => {
      const gates = [];
      let reads = 0;
      const h = conditionalRuntime({
        requestOwner: async (op) => intentReply(op),
        requestMemdaData: async () => {
          reads += 1;
          const gate = Promise.withResolvers();
          gates.push(gate);
          await gate.promise;
          return { models: [CATALOG_ROW], next_page_token: '' };
        },
      });
      // ONE change: the real live session object is replaced (with a NEW canonical provider session)
      // while the read is held. The runtime owns exactly ONE whole-response retry, so the answer
      // comes back 200 from the RECAPTURED physical context and the same accepted expensive entry.
      const pending = h.rt.options('s1');
      pending.catch(() => {});
      try {
        await settleAsync();
        assert.equal(reads, 1, 'the catalog read is the awaited boundary');
        h.sessions.set('s1', { ...h.live, _claudeSessionId: 'resume-2' });
      } finally { gates[0].resolve(); }
      const drifted = await pending;
      assert.equal(drifted.status, 200, JSON.stringify(drifted));
      assert.equal(drifted.body.expected_owner.providerSessionId, 'resume-2',
        'the answer is stamped by the RECAPTURED context, never the retired one');
      assert.equal(drifted.body.action_state, 'ready');
      assert.equal(reads, 1, 'the retry is served by the same accepted expensive entry');
      assert.equal(h.calls.park.length, 0, 'a read-only retry never parks');
      assert.equal(h.calls.wake.length, 0, 'a read-only retry never relaunches');
      assert.equal(h.calls.transitionBegins, 0, 'a read-only retry never claims the journal');
      assert.deepEqual(h.calls.broadcast, [], 'a read-only retry never broadcasts');
      // A HEALTH-ONLY change on the ACTUAL current mapped object/owner is not a supersede: hold the
      // next catalog read, mutate the mapped session in place (status/waiting only), and release.
      h.rt.invalidateLeadOptions();
      const healthy = h.rt.options('s1');
      healthy.catch(() => {});
      try {
        await settleAsync();
        assert.equal(reads, 2, 'the invalidated cache re-reads the catalog');
        const live = h.sessions.get('s1');
        live.status = 'running';
        live.waiting = true;
        live.waitingReason = 'idle-prompt';
      } finally { gates[1].resolve(); }
      const answered = await healthy;
      assert.equal(answered.status, 200, JSON.stringify(answered));
      assert.equal(answered.body.expected_owner.providerSessionId, 'resume-2',
        'the canonical owner stamp survives a health-only change');
      assert.equal(h.sessions.get('s1').waiting, true, 'fixture: the health fields really did change on the mapped object');
      assert.equal(reads, 2, 'a health-only change needs NO retry: one catalog read, one attempt');
      // A same-owner ADAPTER replacement on the actual mapped object IS a supersede.
      h.rt.invalidateLeadOptions();
      const swapping = h.rt.options('s1');
      swapping.catch(() => {});
      try {
        await settleAsync();
        assert.equal(reads, 3, 'the invalidated cache re-reads the catalog again');
        h.sessions.get('s1').ptyProcess = { pid: 4242 };
      } finally { gates[2].resolve(); }
      const superseded = await swapping;
      assert.equal(superseded.status, 200, JSON.stringify(superseded));
      assert.equal(superseded.body.expected_owner.providerSessionId, 'resume-2',
        'canonical generation 0 stays a real owner, and the retry recaptures it');
    });

    test('a change during the catalog read followed by a SECOND change at the retry is a typed 409 with exactly two attempts', async () => {
      const gates = [];
      let reads = 0;
      const h = conditionalRuntime({
        requestOwner: async (op) => intentReply(op),
        requestMemdaData: async () => {
          reads += 1;
          const gate = Promise.withResolvers();
          gates.push(gate);
          await gate.promise;
          return { models: [CATALOG_ROW], next_page_token: '' };
        },
      });
      const pending = h.rt.options('s1');
      pending.catch(() => {});
      try {
        await settleAsync();
        assert.equal(reads, 1);
        // Change #1 lands while attempt 0 awaits; the invalidated options cache then forces attempt 1
        // to do real work again (so its own held boundary is observable).
        h.sessions.set('s1', { ...h.live, _claudeSessionId: 'resume-2' });
        h.rt.invalidateLeadOptions();
      } finally { gates[0].resolve(); }
      await settleAsync();
      assert.equal(reads, 2, 'the single approved retry re-reads the expensive rows');
      try {
        // Change #2 lands while the RETRY awaits. There is no third attempt.
        h.sessions.set('s1', { ...h.live, _claudeSessionId: 'resume-3' });
      } finally { gates[1].resolve(); }
      const res = await pending;
      assert.equal(res.status, 409, JSON.stringify(res));
      assert.equal(res.body.ok, false);
      assert.equal(res.body.code, 'model_options_superseded');
      assert.match(res.body.message, /Refresh the picker/);
      assert.equal(reads, 2, 'BOUND: the whole read is retried exactly once, never looping');
      assert.equal(gates.length, 2, 'BOUND: exactly two held boundaries, i.e. two attempts');
      assert.equal(h.calls.park.length, 0, 'zero parks');
      assert.equal(h.calls.wake.length, 0, 'zero relaunches');
      assert.equal(h.calls.transitionBegins, 0, 'zero journal claims');
      assert.deepEqual(h.calls.broadcast, [], 'zero broadcasts');
    });

    test('one adapter replacement during the INTENT read is redone ONCE; a second one at the retry is a typed 409', async () => {
      const intentGate = Promise.withResolvers();
      const h = conditionalRuntime({
        requestOwner: async (op) => {
          if (op === 'getSessionModelIntent') { await intentGate.promise; return intentReply(op); }
          throw new Error(op);
        },
        requestMemdaData: async () => ({ models: [CATALOG_ROW], next_page_token: '' }),
      });
      const pending = h.rt.options('s1');
      pending.catch(() => {});
      try {
        await settleAsync();
        // The capture is taken before the catalog await; this replacement happens AFTER it, on the
        // ACTUAL mapped session object, while the injected intent read is still outstanding. The
        // whole read is redone ONCE, so the retry rereads the durable intent exactly once more.
        h.sessions.get('s1').ptyProcess = { pid: 777 };
      } finally { intentGate.resolve(); }
      const res = await pending;
      assert.equal(res.status, 200, JSON.stringify(res));
      assert.equal(res.body.intent_revision, 0);
      assert.equal(h.sessions.get('s1').ptyProcess.pid, 777, 'fixture: the adapter really was replaced');
      assert.equal(h.calls.park.length, 0);
      assert.equal(h.calls.wake.length, 0);
    });

    test('two adapter replacements at the two intent boundaries refuse with a typed 409 and exactly two intent reads', async () => {
      const intentGates = [];
      const h = conditionalRuntime({
        requestOwner: async (op) => {
          if (op !== 'getSessionModelIntent') throw new Error(op);
          const gate = Promise.withResolvers();
          intentGates.push(gate);
          await gate.promise;
          return intentReply(op);
        },
        requestMemdaData: async () => ({ models: [CATALOG_ROW], next_page_token: '' }),
      });
      const pending = h.rt.options('s1');
      pending.catch(() => {});
      try {
        await settleAsync();
        assert.equal(intentGates.length, 1, 'attempt 0 is held at the intent read');
        h.sessions.get('s1').ptyProcess = { pid: 777 };
      } finally { intentGates[0].resolve(); }
      await settleAsync();
      assert.equal(intentGates.length, 2, 'the retry rereads the durable intent exactly once more');
      try {
        h.sessions.get('s1').ptyProcess = { pid: 778 };
      } finally { intentGates[1].resolve(); }
      const res = await pending;
      assert.equal(res.status, 409, JSON.stringify(res));
      assert.equal(res.body.code, 'model_options_superseded');
      assert.equal(intentGates.length, 2, 'BOUND: exactly two intent reads');
      assert.equal(h.calls.park.length, 0);
      assert.equal(h.calls.wake.length, 0);
      assert.deepEqual(h.calls.broadcast, []);
    });

    test('a failed or malformed intent read is typed, never read as an absent intent', async () => {
      const cases = [
        { name: 'store unavailable', reply: () => { throw Object.assign(new Error('intent store down'), { code: 'session_model_intent_unavailable' }); }, status: 503, code: 'session_model_intent_unavailable' },
        { name: 'generic store failure', reply: () => { throw new Error('socket closed'); }, status: 503, code: 'session_model_intent_unavailable' },
        { name: 'thrown typed corruption', reply: () => { throw Object.assign(new Error('intent row unreadable'), { code: 'session_model_intent_invalid' }); }, status: 500, code: 'session_model_intent_invalid' },
        { name: 'string revision', reply: () => ({ revision: '4' }), status: 500, code: 'session_model_intent_invalid' },
        { name: 'fractional revision', reply: () => ({ revision: 1.5 }), status: 500, code: 'session_model_intent_invalid' },
        { name: 'missing intent at revision 0', reply: () => ({ revision: 0 }), status: 500, code: 'session_model_intent_invalid' },
        { name: 'undefined intent at revision 0', reply: () => ({ revision: 0, intent: undefined }), status: 500, code: 'session_model_intent_invalid' },
        { name: 'missing revision', reply: () => ({ intent: null }), status: 500, code: 'session_model_intent_invalid' },
        { name: 'revision/document disagreement', reply: () => ({ revision: 3, intent: INTENT(4) }), status: 500, code: 'session_model_intent_invalid' },
      ];
      for (const c of cases) {
        const db = runtimeDb();
        const h = conditionalRuntime({ db, requestOwner: async (op) => { if (op === 'getSessionModelIntent') return c.reply(); throw new Error(op); } });
        const res = await h.rt.options('s1');
        assert.equal(res.status, c.status, c.name);
        assert.equal(res.body.ok, false, c.name);
        assert.equal(res.body.code, c.code, c.name);
        assert.equal(db.calls.syncIntentReads, 0, `${c.name}: no synchronous getter fallback`);
      }
    });

    test('a deferred source keeps its capture current, while a same-owner deferred replacement is redone ONCE', async () => {
      const deferred = conditionalRuntime({ requestOwner: async (op) => intentReply(op),
        _restoreDeferred: true, ptyProcess: null });
      const out = await deferred.rt.options('s1');
      assert.equal(out.status, 200, JSON.stringify(out));
      assert.deepEqual(out.body.expected_owner, CLIENT_OWNER,
        'an unchanged deferred object is identified by itself, never by a null PTY');
      assert.equal(out.body.action_state, 'ready');

      const gates = [];
      const swapping = conditionalRuntime({ requestOwner: async (op) => intentReply(op),
        _restoreDeferred: true, ptyProcess: null,
        requestMemdaData: async () => {
          const gate = Promise.withResolvers();
          gates.push(gate);
          await gate.promise;
          return { models: [CATALOG_ROW], next_page_token: '' };
        } });
      const pending = swapping.rt.options('s1');
      pending.catch(() => {});
      try {
        await settleAsync();
        assert.equal(gates.length, 1, 'the catalog read is the awaited boundary');
        // Same deferred phase — but a DIFFERENT object identity, so the first capture is retired.
        swapping.sessions.set('s1', { ...swapping.live, _claudeSessionId: 'resume-9' });
      } finally { gates[0].resolve(); }
      const res = await pending;
      assert.equal(res.status, 200, JSON.stringify(res));
      assert.equal(res.body.expected_owner.providerSessionId, 'resume-9',
        'the retry identifies the replacement deferred object by itself');
      assert.equal(res.body.action_state, 'ready');
    });

    test('two same-owner deferred replacements (one per attempt) refuse with the typed 409, bounded to two reads', async () => {
      const gates = [];
      let reads = 0;
      const swapping = conditionalRuntime({ requestOwner: async (op) => intentReply(op),
        _restoreDeferred: true, ptyProcess: null,
        requestMemdaData: async () => {
          reads += 1;
          const gate = Promise.withResolvers();
          gates.push(gate);
          await gate.promise;
          return { models: [CATALOG_ROW], next_page_token: '' };
        } });
      const pending = swapping.rt.options('s1');
      pending.catch(() => {});
      try {
        await settleAsync();
        assert.equal(reads, 1);
        swapping.sessions.set('s1', { ...swapping.live, _claudeSessionId: 'resume-9' });
        swapping.rt.invalidateLeadOptions();
      } finally { gates[0].resolve(); }
      await settleAsync();
      assert.equal(reads, 2, 'the single approved retry re-reads the expensive rows');
      try {
        swapping.sessions.set('s1', { ...swapping.live, _claudeSessionId: 'resume-10' });
      } finally { gates[1].resolve(); }
      const res = await pending;
      assert.equal(res.status, 409, JSON.stringify(res));
      assert.equal(res.body.code, 'model_options_superseded');
      assert.equal(reads, 2, 'BOUND: two attempts, never a loop');
    });

    test('one configured-global change during the OPTIONS config read is redone ONCE from the new capture', async () => {
      const configGates = [];
      const h = conditionalRuntime({
        requestOwner: async (op) => intentReply(op),
        // The runtime hands this reader to the options cache, so the SMALL config boundary
        // is a real await inside `leadOptions.get` and can be held like any other.
        readClaudeSettings: () => {
          const gate = Promise.withResolvers();
          configGates.push(gate);
          return gate.promise;
        },
        requestMemdaData: async () => ({ models: [CATALOG_ROW], next_page_token: '' }),
      });
      const pending = h.rt.options('s1');
      pending.catch(() => {});
      try {
        await settleAsync();
        assert.equal(configGates.length, 1, 'attempt 0 is held at the configured-global read');
        h.sessions.set('s1', { ...h.live, _claudeSessionId: 'resume-2' });
      } finally { configGates[0].resolve({ text: JSON.stringify({ model: 'opus' }) }); }
      await settleAsync();
      assert.equal(configGates.length, 2, 'the single approved retry rereads the configured global');
      configGates[1].resolve({ text: JSON.stringify({ model: 'sonnet' }) });
      const retried = await pending;
      assert.equal(retried.status, 200, JSON.stringify(retried));
      assert.equal(retried.body.cli_default.value, 'sonnet', 'the retry publishes the FRESH configured default');
      assert.equal(retried.body.expected_owner.providerSessionId, 'resume-2',
        'the retry republishes the recaptured physical context');
      assert.equal(h.calls.park.length, 0);
      assert.equal(h.calls.wake.length, 0);
      assert.equal(h.calls.transitionBegins, 0);
      assert.deepEqual(h.calls.broadcast, []);
    });

    test('two configured-global changes, one per attempt, refuse with the typed 409 and exactly two config reads', async () => {
      const configGates = [];
      const h = conditionalRuntime({
        requestOwner: async (op) => intentReply(op),
        readClaudeSettings: () => {
          const gate = Promise.withResolvers();
          configGates.push(gate);
          return gate.promise;
        },
        requestMemdaData: async () => ({ models: [CATALOG_ROW], next_page_token: '' }),
      });
      const pending = h.rt.options('s1');
      pending.catch(() => {});
      try {
        await settleAsync();
        assert.equal(configGates.length, 1);
        h.sessions.set('s1', { ...h.live, _claudeSessionId: 'resume-2' });
      } finally { configGates[0].resolve({ text: JSON.stringify({ model: 'opus' }) }); }
      await settleAsync();
      assert.equal(configGates.length, 2, 'the retry owns its own configured-global read');
      try {
        h.sessions.set('s1', { ...h.live, _claudeSessionId: 'resume-3' });
      } finally { configGates[1].resolve({ text: JSON.stringify({ model: 'sonnet' }) }); }
      const res = await pending;
      assert.equal(res.status, 409, JSON.stringify(res));
      assert.equal(res.body.code, 'model_options_superseded');
      assert.match(res.body.message, /Refresh the picker/);
      assert.equal(configGates.length, 2, 'BOUND: exactly two configured-global reads');
      assert.equal(h.calls.park.length, 0);
      assert.equal(h.calls.wake.length, 0);
      assert.equal(h.calls.transitionBegins, 0);
      assert.deepEqual(h.calls.broadcast, []);
    });

    test('a canonical generation 0 with an independent physical counter 12 reaches the durable claim unchanged', async () => {
      const db = runtimeDb();
      const claims = [];
      db.dbModule.beginCodingModelTransition = async (input) => {
        db.calls.begins += 1;
        claims.push(input);
        return queuedClaimRow(input);
      };
      const h = conditionalRuntime({ db, generation: 0, _launchPlanGeneration: 12, idle: false,
        requestOwner: async (op) => intentReply(op) });
      const res = await h.rt.request('s1', runtimeBody());
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(db.calls.begins, 1, 'exactly one durable claim');
      assert.equal(claims.length, 1);
      assert.equal(claims[0].sourceGeneration, 0, 'canonical 0 is never replaced by the physical 12');
      assert.equal(claims[0].targetGeneration, 1);
      assert.equal(claims[0].request.approval.sourceOwner.processGeneration, 0);
      assert.equal(claims[0].request.approval.sourceOwner.providerSessionId, 'resume-1');
      assert.equal(res.request.source_generation, 0, 'the public source generation is the canonical one');
      assert.deepEqual(res.request.source_owner, CLIENT_OWNER);
      await h.rt.settled('s1');
      // The positive must survive the WHOLE source lifetime: park, wake and awaiting_turn -- not stop
      // at the claim, where a later canonical/physical rejection would be invisible.
      assert.equal(h.calls.park.length, 1, 'the canonical-0 source is parked exactly once');
      assert.equal(h.calls.wake.length, 1, 'the target is started exactly once');
      assert.equal(h.rt.get('s1').state, 'awaiting_turn', JSON.stringify(h.rt.get('s1')));
    });

    test('two simultaneous IDENTICAL same-ID requests admit exactly one preparation and claim', async () => {
      const gate = Promise.withResolvers();
      const db = runtimeDb();
      const prepares = [];
      const h = conditionalRuntime({ db, status: 'running',
        prepareTargetPlan: async ({ sessionId, source }) => {
          prepares.push(sessionId);
          const generation = Number(source.processGeneration || 0) + 1;
          return { ok: true, generation, launchPlan: { sessionId, generation,
            resume: { sessionId: source.providerThreadId, providerResumeId: source.providerThreadId } } };
        },
        requestOwner: async (op) => { await gate.promise; return intentReply(op); } });
      const first = h.rt.request('s1', runtimeBody());
      const second = h.rt.request('s1', runtimeBody());
      first.catch(() => {});
      second.catch(() => {});
      let a; let b;
      try {
        await settleAsync();
        gate.resolve();
        [a, b] = await Promise.all([first, second]);
      } finally { gate.resolve(); }
      assert.equal(prepares.length, 1, 'only ONE target preparation may run');
      assert.equal(db.calls.begins, 1, 'only ONE durable claim may be attempted');
      assert.equal(h.calls.park.length, 0, 'a busy source is never parked');
      assert.equal(h.calls.wake.length, 0, 'a busy source never relaunches');
      const ids = [a, b].filter((r) => r.ok).map((r) => r.request.id);
      assert.ok(ids.length >= 1);
      assert.equal(new Set(ids).size, 1, 'both answers name the same accepted request');
      assert.equal(h.rt.get('s1').state, 'queued');
      await h.rt.settled('s1');
    });

    test('a late preflight from an OLDER admission cannot supersede an already accepted newer one', async () => {
      const gates = [];
      const db = runtimeDb();
      const h = conditionalRuntime({ db, status: 'running',
        requestOwner: async (op) => {
          const gate = Promise.withResolvers();
          gates.push(gate);
          await gate.promise;
          return intentReply(op);
        } });
      let newerRes; let olderRes;
      try {
        const older = h.rt.request('s1', runtimeBody({ client_request_id: 'a' }));
        older.catch(() => {});
        await settleAsync();
        const newer = h.rt.request('s1', runtimeBody({ client_request_id: 'b' }));
        newer.catch(() => {});
        await settleAsync();
        assert.equal(gates.length, 2, 'exactly the TWO initial preflights are in flight');
        gates[1].resolve();
        newerRes = await newer;
        assert.equal(newerRes.ok, true, JSON.stringify(newerRes));
        const accepted = h.rt.get('s1');
        assert.equal(accepted.id, newerRes.request.id);
        assert.equal(accepted.state, 'queued', 'a busy source queues rather than relaunching');
        const beginsAfterNewer = db.calls.begins;
        gates[0].resolve();
        olderRes = await older;
        assert.equal(olderRes.ok, false, JSON.stringify(olderRes));
        assert.equal(olderRes.status, 409);
        assert.equal(db.calls.begins, beginsAfterNewer, 'a late older admission claims nothing');
        assert.equal(h.rt.get('s1').id, accepted.id, 'the newer request keeps its identity');
        assert.equal(h.rt.get('s1').state, 'queued');
        assert.ok(h.calls.broadcast.every((m) => !m.request || m.request.state !== 'cancelled'),
          'the accepted newer request is never cancelled by the late older admission');
      } finally { for (const gate of gates) gate.resolve(); }
      await h.rt.settled('s1');
    });

    test('a malformed or inconsistent durable claim row is refused instead of becoming authority', async () => {
      const mutations = [
        ['swapped recipe ids', (row) => ({ ...row, source_recipe_id: row.target_recipe_id })],
        ['missing recipe id', (row) => ({ ...row, target_recipe_id: '' })],
        ['foreign session', (row) => ({ ...row, ctm_session_id: 'other-session' })],
        ['foreign transition', (row) => ({ ...row, transition_id: '00000000-0000-4000-8000-0000000000ff' })],
        ['wrong source generation', (row) => ({ ...row, source_generation: 9 })],
        ['wrong target generation', (row) => ({ ...row, target_generation: 9 })],
        ['non-initial revision', (row) => ({ ...row, revision: 3 })],
        ['wrong state', (row) => ({ ...row, state: 'preparing' })],
        ['missing approval', (row) => ({ ...row, request: { ...row.request, approval: undefined } })],
        ['foreign approval owner', (row) => ({ ...row, request: { ...row.request,
          approval: { ...row.request.approval, sourceOwner: { ...row.request.approval.sourceOwner, providerSessionId: 'other' } } } })],
        ['wrong profile fingerprint', (row) => ({ ...row, profile_fingerprint: 'a'.repeat(64) })],
        ['deleted native fingerprint column', (row) => { const copy = { ...row }; delete copy.profile_fingerprint; return copy; }],
        ['own-undefined native fingerprint', (row) => ({ ...row, profile_fingerprint: undefined })],
        ['undecoded recipes', (row) => ({ ...row, source_recipe: {}, target_recipe: {} })],
        ['missing request', (row) => ({ ...row, request: null })],
      ];
      for (const [label, mutate] of mutations) {
        const db = runtimeDb();
        db.dbModule.beginCodingModelTransition = async (input) => {
          db.calls.begins += 1;
          return mutate(queuedClaimRow(input));
        };
        const h = conditionalRuntime({ db, status: 'running', requestOwner: async (op) => intentReply(op) });
        const res = await h.rt.request('s1', runtimeBody());
        assert.equal(res.ok, false, label);
        assert.equal(res.status, 409, label);
        assert.equal(res.code, 'lead_transition_claim_invalid', label);
        assert.equal(h.calls.park.length, 0, `${label}: a refused claim never parks`);
        assert.equal(h.calls.wake.length, 0, `${label}: a refused claim never relaunches`);
        assert.deepEqual(h.calls.routePreparation, [], label);
      }
      // A valid control: the otherwise identical row reaches the claim and admits.
      const control = runtimeDb();
      const claims = [];
      control.dbModule.beginCodingModelTransition = async (input) => {
        control.calls.begins += 1;
        claims.push(input);
        return queuedClaimRow(input);
      };
      const h = conditionalRuntime({ db: control, status: 'running', requestOwner: async (op) => intentReply(op) });
      const admitted = await h.rt.request('s1', runtimeBody());
      assert.equal(admitted.request.state, 'queued', JSON.stringify(admitted));
      assert.equal(admitted.ok, true, JSON.stringify(admitted));
      assert.equal(control.calls.begins, 1);
      assert.equal(claims.length, 1);
      await h.rt.settled('s1');
    });

    test('a runtime without a requestOwner cannot fabricate an intent: the read is a typed 503', async () => {
      const db = runtimeDb();
      const h = runtimeHarness({
        _modelProcessGeneration: 0,
        dbModule: db.dbModule,
        requestOwner: undefined,
        requestMemdaData: async () => ({ models: [CATALOG_ROW], next_page_token: '' }),
      });
      const res = await h.rt.options('s1');
      assert.equal(res.status, 503, JSON.stringify(res));
      assert.equal(res.body.ok, false);
      assert.equal(res.body.code, 'session_model_intent_unavailable');
      assert.equal(db.calls.syncIntentReads, 0, 'a missing async read seam is never replaced by a synchronous getter');
    });

    test('a runtime without the canonical model-state runtime cannot invent a ready approval', async () => {
      const h = runtimeHarness({
        _modelProcessGeneration: 0,
        modelStateRuntime: undefined,
        requestOwner: async (op) => intentReply(op),
        requestMemdaData: async () => ({ models: [CATALOG_ROW], next_page_token: '' }),
      });
      const res = await h.rt.options('s1');
      assert.equal(res.status, 200, JSON.stringify(res));
      assert.equal(res.body.expected_owner, null);
      assert.equal(res.body.action_state, 'owner_not_ready');
      assert.equal(res.body.intent_revision, 0);
    });

    test('without a durable transition journal a conditional Apply is refused instead of falling back to direct writes', async () => {
      const writes = [];
      const db = runtimeDb({
        beginCodingModelTransition: undefined,
        setSessionLeadEffort: (id, agent, effort) => writes.push(['effort', id, agent, effort]),
        deleteSessionLeadEffort: (id) => writes.push(['effort-delete', id]),
        setSessionLeadRoute: (row) => writes.push(['route', row]),
        deleteSessionLeadRoute: (id) => writes.push(['route-delete', id]),
      });
      const h = conditionalRuntime({
        requestOwner: async (op) => intentReply(op),
        db,
      });
      const res = await h.rt.request('s1', runtimeBody());
      assert.equal(res.ok, false, JSON.stringify(res));
      assert.equal(res.status, 409);
      assert.equal(res.code, 'lead_transition_unavailable', 'the exact new-action-without-journal refusal');
      assert.equal(db.calls.begins, 0, 'no journal claim callback exists to invoke');
      assert.equal(h.calls.park.length, 0, 'no park without a durable claim');
      assert.equal(h.calls.wake.length, 0);
      assert.deepEqual(writes, [], 'no direct effort/route write stands in for the missing journal');
      // Healthy twin: the ONLY difference is the present store-shaped begin callback, and it admits.
      const twin = runtimeDb();
      const twinRt = conditionalRuntime({ db: twin, requestOwner: async (op) => intentReply(op) });
      const admitted = await twinRt.rt.request('s1', runtimeBody());
      assert.equal(admitted.ok, true, JSON.stringify(admitted));
      assert.equal(twin.calls.begins, 1, 'the otherwise-identical store-shaped journal admits the action');
      await twinRt.rt.settled('s1');
    });
  });
}

module.exports = { registerRuntimeConditionalApplyCases };
