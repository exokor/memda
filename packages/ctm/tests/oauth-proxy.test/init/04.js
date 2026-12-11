'use strict';
const S = require('../state');
const createDurable = require('../parts/01-create-durable');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');



// ── The worker-lifecycle awake-budget handoff ──
// The bounded finalization. working -> finalizing -> terminal, inside the
// EXISTING request/token accounting: one finalizing provider request per generation, a reserved
// output band normal admissions cannot spend, no lease renewal once finalizing, and a caller whose
// own thinking budget cannot fit the cap refused by name instead of silently changed.
S.describe('bounded finalization (budget admission)', () => {
  const { applyWorkerFinalization, minimumOutputForRequest, FINALIZATION_MAX_OUTPUT_TOKENS, FINALIZATION_INSTRUCTION } = require('../../../lib/model-proxy/worker-finalization');
  const { reservedFinalOutputFor } = require('../../../lib/model-proxy/request-budget');
  // The face argument is the face's own NAME. worker-finalization is a pure leaf that
  // never resolves a face module (production callers pass the name for the face they dispatched), so
  // these are the two accepted values and nothing below hands it a module.
  const anthropicFace = 'anthropic';
  const responsesFace = 'responses';

  const FINALIZATION_SESSION = '5e55d310-5e55-4c0a-8030-363acf08cc6c';
  const finalizationIdentity = () => ({ ctmSessionId: FINALIZATION_SESSION, generation: 1, modelId: 'vendor/model-x', routeId: 'route-x', policyRevision: 'exec-profile-v1' });
  const finalizationPolicy = (over = {}) => ({ revision: 'exec-profile-v1', maxProviderRequests: 8, maxOutputTokensTotal: 100000,
    maxOutputTokensPerRequest: 64000, maxConsecutiveTruncationsNoAction: 2, deadlineMs: 60000, ...over });
  const finalizationDir = (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finalization-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  };

  S.it('each of the three triggers independently enters finalizing, and the final admit is capped at 8192', async (t) => {
    // (1) TIME: at most 10% of the effective active deadline left.
    const context = { clock: 1000 };
    const timed = S.createRequestBudget({ identity: finalizationIdentity(), policy: finalizationPolicy({ deadlineMs: 1000 }), now: () => context.clock, setTimer: () => null });
    assert.equal(timed.admit({ ...finalizationIdentity(), endpoint: 'generation' }).phase, 'working', 'a fresh generation works');
    context.clock += 900; // 900 of 1000 active ms -> 100 left <= 10%
    const finalizing = timed.admit({ ...finalizationIdentity(), endpoint: 'generation' });
    assert.equal(finalizing.phase, 'finalizing');
    assert.equal(finalizing.maxOutputTokens, 8192, 'the finalizing admission is capped by the 8192 policy cap, not the per-request cap');
    assert.equal(timed.snapshot().phase, 'finalizing');
    assert.equal(timed.snapshot().finalizationRequestId, finalizing.requestId);
    timed.dispose();

    // (2) REQUESTS: at most one request of headroom.
    const requests = S.createRequestBudget({ identity: finalizationIdentity(), policy: finalizationPolicy({ maxProviderRequests: 2 }), now: () => 1000, setTimer: () => null });
    assert.equal(requests.admit({ ...finalizationIdentity(), endpoint: 'generation' }).phase, 'working', '2 requests of headroom is still working');
    assert.equal(requests.admit({ ...finalizationIdentity(), endpoint: 'generation' }).phase, 'finalizing', '1 request of headroom finalizes');
    requests.dispose();

    // (3) OUTPUT: at most the reserved final output left.
    const dataDir = finalizationDir(t);
    const identity = finalizationIdentity();
    const output = await createDurable.createDurableBudget({ identity, policy: finalizationPolicy({ maxOutputTokensTotal: 100, maxOutputTokensPerRequest: 100 }), store: S.createRequestBudgetStore({ identity, dataDir }), now: () => 1000 });
    const normal = await output.admit({ ...identity, endpoint: 'generation' });
    assert.equal(normal.phase, 'working');
    assert.equal(normal.maxOutputTokens, 90, 'a normal admission is capped at totalRemaining - reservedFinalOutput (10)');
    const last = await output.admit({ ...identity, endpoint: 'generation' });
    assert.equal(last.phase, 'finalizing', 'remaining 10 <= the 10-token reserve finalizes');
    assert.equal(last.maxOutputTokens, 10, 'the finalizing admission spends the reserve, inside totalRemaining');
    assert.equal(reservedFinalOutputFor(100), 10);
    assert.equal(reservedFinalOutputFor(1000000), FINALIZATION_MAX_OUTPUT_TOKENS, 'the reserve never exceeds the 8192 policy cap');
    output.dispose();
  });

  S.it('hard exhaustion still refuses, and a finalizing admit never exceeds what is left', () => {
    const requests = S.createRequestBudget({ identity: finalizationIdentity(), policy: finalizationPolicy({ maxProviderRequests: 1 }), now: () => 1000, setTimer: () => null });
    const first = requests.admit({ ...finalizationIdentity(), endpoint: 'generation' });
    assert.equal(first.phase, 'finalizing', 'the only request this generation has is its final one');
    requests.complete(first.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', usage: { output_tokens: 1 } });
    const afterCompletion = requests.admit({ ...finalizationIdentity(), endpoint: 'generation' });
    assert.equal(afterCompletion.accepted, false, 'the cap is not extended by finalization');
    assert.equal(afterCompletion.code, 'provider_request_budget', 'the exhausted request budget keeps its own, more specific code');
    requests.dispose();

    const output = S.createRequestBudget({ identity: finalizationIdentity(), policy: finalizationPolicy({ maxOutputTokensTotal: 100, maxOutputTokensPerRequest: 100 }), now: () => 1000, setTimer: () => null });
    const normal = output.admit({ ...finalizationIdentity(), endpoint: 'generation' });
    assert.equal(normal.maxOutputTokens, 90, 'a normal admission leaves the reserve alone');
    output.complete(normal.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', usage: { output_tokens: 90 } });
    const last = output.admit({ ...finalizationIdentity(), endpoint: 'generation' });
    assert.equal(last.maxOutputTokens, 10, '8192 is a ceiling, never a grant: only 10 tokens remain');
    output.complete(last.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', usage: { output_tokens: 10 } });
    assert.equal(output.snapshot().knownOutputTokens, 100);
    const spent = output.admit({ ...finalizationIdentity(), endpoint: 'generation' });
    assert.equal(spent.accepted, false);
    assert.equal(spent.code, 'provider_output_budget');
    output.dispose();
  });

  S.it('at most one finalizing request -- a concurrent refusal records NO stop and leaves the winner intact', async (t) => {
    const dataDir = finalizationDir(t);
    const identity = finalizationIdentity();
    const store = S.createRequestBudgetStore({ identity, dataDir });
    // Finalization is triggered here by ACTIVE TIME -- 900 of the 1000 ms allowance is
    // spent -- and never by request headroom: the generation still has its whole request allowance, so
    // the terminal refusal below is the finalization-specific stop (unit 'none') instead of the
    // exhausted request budget, which keeps its own, more specific priority once it is what ran out
    // (the hard-cap cases above pin that ordering).
    const clock = { now: 1000 };
    const budget = await createDurable.createDurableBudget({ identity, policy: finalizationPolicy({ deadlineMs: 1000 }), store, now: () => clock.now, setTimer: () => null });
    clock.now += 900;
    const winner = await budget.admit({ ...identity, endpoint: 'generation' });
    assert.equal(winner.phase, 'finalizing');
    const loser = await budget.admit({ ...identity, endpoint: 'generation' });
    assert.deepEqual(loser, { accepted: false, code: 'worker_finalization_exhausted' }, 'a concurrent request is refused with the known code');
    assert.equal(await S.readStopRecord({ ctmSessionId: FINALIZATION_SESSION, generation: 1, dataDir }), null,
      'no durable stop may be written while the admitted final response is in flight');
    const snapshot = budget.snapshot();
    assert.equal(snapshot.stop, null, 'the winner is not canceled');
    assert.equal(snapshot.requestCount, 1, 'the refusal grants no request');
    assert.equal(snapshot.reservedOutputTokens, winner.maxOutputTokens, 'the winner\'s reservation is untouched');
    assert.equal(snapshot.finalizationRequestId, winner.requestId);

    // Once the admitted final request COMPLETES, a further request records the terminal refusal.
    await budget.complete(winner.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', usage: { output_tokens: 1 } });
    const terminal = await budget.admit({ ...identity, endpoint: 'generation' });
    assert.equal(terminal.accepted, false);
    assert.equal(terminal.code, 'worker_finalization_exhausted');
    const record = await S.readStopRecord({ ctmSessionId: FINALIZATION_SESSION, generation: 1, dataDir });
    assert.equal(record.kind, 'worker_finalization_exhausted', 'the post-completion refusal is durable');
    assert.equal(record.unit, 'none');
    assert.equal(record.limit, null);
    assert.equal(record.used, null);
    assert.equal(budget.snapshot().phase, 'finalizing', 'the phase is a fact about the generation, not about the request');
    budget.dispose();
  });

  S.it('a finalizing generation refuses lease renewal without changing the lease and without a stop', async (t) => {
    const identity = finalizationIdentity();
    // A WORKING generation still renews (the pre-existing rule, unchanged).
    const workingDir = finalizationDir(t);
    const workingStore = S.createRequestBudgetStore({ identity, dataDir: workingDir });
    const working = await createDurable.createDurableBudget({ identity, policy: finalizationPolicy(), store: workingStore, now: () => 1000 });
    await working.admit({ ...identity, endpoint: 'generation' });
    assert.equal((await working.renewLease({ generation: 1, lease: 2 })).accepted, true, 'a working generation still renews');
    working.dispose();

    // FINALIZING: never again, and the refusal is not a stop.
    const dataDir = finalizationDir(t);
    const store = S.createRequestBudgetStore({ identity, dataDir });
    const budget = await createDurable.createDurableBudget({ identity, policy: finalizationPolicy({ maxProviderRequests: 2 }), store, now: () => 1000 });
    await budget.admit({ ...identity, endpoint: 'generation' });
    assert.equal((await budget.admit({ ...identity, endpoint: 'generation' })).phase, 'finalizing');
    assert.deepEqual(await budget.renewLease({ generation: 1, lease: 2 }), { accepted: false, code: 'worker_finalization_exhausted' });
    const snapshot = budget.snapshot();
    assert.equal(snapshot.lease, 1, 'the refused renewal changed no lease');
    assert.equal(snapshot.limits.maxProviderRequests, 2, 'and granted no allowance');
    assert.equal(snapshot.stop, null, 'a refused renewal is never a stop: the final response must survive it');
    budget.dispose();
  });

  S.it('replay restores phase and finalizationRequestId, and rejects a second finalization, work (or a lease) after it, and an unknown phase on the direct replay path', async (t) => {
    const replayDir = finalizationDir(t);
    const identity = finalizationIdentity();
    const limits = { ...S.BASELINE_POLICY };
    const admit = (requestId, extra = {}) => ({ type: 'admit', requestId, generation: 1, reservation: 10, deadlineAt: 1000 + limits.deadlineMs, limits, at: 3, ...extra });

    const replayStore = S.createRequestBudgetStore({ identity, dataDir: replayDir });
    await replayStore.append(admit('1-1', { phase: 'working' }));
    await replayStore.append({ type: 'complete', requestId: '1-1', generation: 1, at: 4, status: 200, stop: 'end_turn', outputTokens: 1, completedToolCalls: 0, visibleTextBytes: 1, streamIntegrity: 'complete', durationMs: 1, outputCapSource: null });
    await replayStore.append(admit('1-2', { phase: 'finalizing' }));
    const replayed = S.createRequestBudget({ identity, policy: limits, records: await replayStore.read(), setTimer: () => null });
    const snapshot = replayed.snapshot();
    assert.equal(snapshot.phase, 'finalizing');
    assert.equal(snapshot.finalizationRequestId, '1-2');
    assert.equal((await replayed.admit({ ...identity, endpoint: 'generation' })).code, 'worker_token_lost', 'a recovered generation is never a live finalization opportunity');
    replayed.dispose();

    // A v1-v3 admit carries no phase and reads as working (old records stay readable).
    const legacyDir = finalizationDir(t);
    const legacyStore = S.createRequestBudgetStore({ identity, dataDir: legacyDir });
    await legacyStore.append(admit('1-1'));
    const legacy = S.createRequestBudget({ identity, policy: limits, records: await legacyStore.read(), setTimer: () => null });
    assert.equal(legacy.snapshot().phase, 'working');
    assert.equal(legacy.snapshot().finalizationRequestId, null);
    legacy.dispose();

    // Two finalizing admissions: inconsistent, fail closed.
    const doubleDir = finalizationDir(t);
    const doubleStore = S.createRequestBudgetStore({ identity, dataDir: doubleDir });
    await doubleStore.append(admit('1-1', { phase: 'finalizing' }));
    await doubleStore.append(admit('1-2', { phase: 'finalizing' }));
    await assert.rejects(() => doubleStore.read(), /second finalization admission/);

    // A working admission AFTER a finalizing one: inconsistent, fail closed.
    const afterDir = finalizationDir(t);
    const afterStore = S.createRequestBudgetStore({ identity, dataDir: afterDir });
    await afterStore.append(admit('1-1', { phase: 'finalizing' }));
    await afterStore.append(admit('1-2', { phase: 'working' }));
    await assert.rejects(() => afterStore.read(), /admission after finalization/);

    // An unknown phase value is a malformed record.
    const badDir = finalizationDir(t);
    const badStore = S.createRequestBudgetStore({ identity, dataDir: badDir });
    await badStore.append(admit('1-1', { phase: 'wrapping-up' }));
    await assert.rejects(() => badStore.read(), /invalid record/);

    // The same validation must hold on the DIRECT replay path, which is handed its own
    // records array (recovery and the calibration reader both build a budget this way) rather than
    // going through the store reader. An unknown phase is a malformed journal there too: it fails
    // closed as a storage error instead of quietly replaying as a third, working state.
    const direct = S.createRequestBudget({ identity, policy: limits, records: [admit('1-1', { phase: 'invalid-phase' })], setTimer: () => null });
    assert.equal(direct.snapshot().terminalCode, 'worker_budget_storage_error');
    assert.equal(direct.snapshot().finalizationRequestId, null, 'a malformed phase never enters finalizing');
    direct.dispose();

    // A LEASE record after a finalizing admit is inconsistent -- a live renewal is refused the moment
    // the generation enters finalizing, so it appends no record -- and BOTH readers refuse the
    // journal: the store reader at read(), and the direct replay as a storage error.
    const renewDir = finalizationDir(t);
    const renewStore = S.createRequestBudgetStore({ identity, dataDir: renewDir });
    await renewStore.append(admit('1-1', { phase: 'finalizing' }));
    await renewStore.append({ type: 'lease', generation: 1, lease: 2, at: 5 });
    await assert.rejects(() => renewStore.read(), /renews the lease after finalization/);
    const renewReplay = S.createRequestBudget({ identity, policy: limits, setTimer: () => null, records: [
      admit('1-1', { phase: 'finalizing' }), { type: 'lease', generation: 1, lease: 2, at: 5 },
    ] });
    assert.equal(renewReplay.snapshot().terminalCode, 'worker_budget_storage_error');
    renewReplay.dispose();
  });

  S.it('a snapshot read is side-effect free -- phase is a reported fact, not a mutation', async (t) => {
    const dataDir = finalizationDir(t);
    const identity = finalizationIdentity();
    const store = S.createRequestBudgetStore({ identity, dataDir });
    const budget = await createDurable.createDurableBudget({ identity, policy: finalizationPolicy({ maxProviderRequests: 1 }), store, now: () => 1000 });
    const admission = await budget.admit({ ...identity, endpoint: 'generation' });
    const journal = fs.readFileSync(store.filePath, 'utf8');
    for (let i = 0; i < 3; i += 1) {
      const snapshot = budget.snapshot();
      assert.equal(snapshot.phase, 'finalizing');
      assert.equal(snapshot.finalizationRequestId, admission.requestId);
    }
    assert.equal(fs.readFileSync(store.filePath, 'utf8'), journal, 'a GET snapshot writes nothing');
    assert.equal(budget.snapshot().requestCount, 1, 'and performs no provider call');
    budget.dispose();
  });

  S.it('count_tokens stays exempt and never carries a phase or spends the reserve', () => {
    const budget = S.createRequestBudget({ identity: finalizationIdentity(), policy: finalizationPolicy({ maxProviderRequests: 1 }), now: () => 1000, setTimer: () => null });
    const counted = budget.admit({ ...finalizationIdentity(), endpoint: 'count_tokens' });
    assert.deepEqual(counted, { accepted: true, requestId: 'count-1', maxOutputTokens: 0, exempt: true });
    const generation = budget.admit({ ...finalizationIdentity(), endpoint: 'generation' });
    assert.equal(generation.phase, 'finalizing', 'count_tokens spent neither a request nor the phase');
    assert.equal(budget.snapshot().requestCount, 1);
    budget.dispose();
  });

  S.it('minimumOutputForRequest enforces the manual-thinking contract only on the native Anthropic wire', () => {
    assert.equal(minimumOutputForRequest({ thinking: { type: 'enabled', budget_tokens: 4096 } }, anthropicFace, 'anthropic-messages'), 4097);
    assert.equal(minimumOutputForRequest({ thinking: { type: 'enabled', budget_tokens: 1024 } }, anthropicFace, 'anthropic-messages'), 1025);
    assert.equal(minimumOutputForRequest({ thinking: { type: 'enabled', budget_tokens: Number.MAX_SAFE_INTEGER } }, anthropicFace, 'anthropic-messages'), Number.MAX_SAFE_INTEGER, 'saturates instead of overflowing');
    for (const thinking of [{ type: 'enabled', budget_tokens: 1023 }, { type: 'enabled' }, { type: 'enabled', budget_tokens: 4096.5 },
      { type: 'adaptive' }, { type: 'disabled' }, {}, null, 'enabled']) {
      assert.equal(minimumOutputForRequest({ thinking }, anthropicFace, 'anthropic-messages'), 1, JSON.stringify(thinking));
    }
    assert.equal(minimumOutputForRequest({}, anthropicFace, 'anthropic-messages'), 1, 'no thinking at all');
    assert.equal(minimumOutputForRequest({ thinking: { type: 'enabled', budget_tokens: 4096 } }, anthropicFace, 'openai-chat'), 1,
      'a chat-translated route never sends this body\'s thinking field, so it is never refused for one');
    assert.equal(minimumOutputForRequest({ thinking: { type: 'enabled', budget_tokens: 4096 } }, responsesFace, 'openai-responses'), 1);
    // The face is named, never resolved. An object of any shape -- including a real
    // face module, which the removed overload used to accept by dynamically requiring both faces --
    // is refused, so this leaf loads no face module and cannot acquire one by accident.
    for (const shape of [{ not: 'a face' }, require('../../../lib/model-proxy/anthropic-face'), require('../../../lib/model-proxy/responses-face'), null, undefined]) {
      assert.throws(() => minimumOutputForRequest({}, shape, 'anthropic-messages'), /face/);
      assert.throws(() => applyWorkerFinalization({ messages: [] }, shape), /face/);
    }
  });

  S.it('a cap below the request\'s own protocol minimum is refused durably, with zero reservations and no admit', async (t) => {
    // WORKING: a 64000-token manual thinking budget needs 64001 output tokens, but the per-request
    // cap CTM could admit is 64000 -- refused by name, never silently truncated or "fixed" by
    // changing the caller's thinking.
    const workingDir = finalizationDir(t);
    const identity = finalizationIdentity();
    const workingStore = S.createRequestBudgetStore({ identity, dataDir: workingDir });
    const working = await createDurable.createDurableBudget({ identity, policy: finalizationPolicy(), store: workingStore, now: () => 1000 });
    const refused = await working.admit({ ...identity, endpoint: 'generation', requestedMaxOutput: 100000, minimumOutputTokens: 64001 });
    assert.equal(refused.accepted, false);
    assert.equal(refused.code, 'worker_output_allowance_incompatible');
    const workingSnapshot = working.snapshot();
    assert.equal(workingSnapshot.requestCount, 0, 'no request was counted');
    assert.equal(workingSnapshot.reservedOutputTokens, 0, 'no reservation was made');
    assert.equal(workingSnapshot.terminalCode, 'worker_output_allowance_incompatible');
    const record = await S.readStopRecord({ ctmSessionId: FINALIZATION_SESSION, generation: 1, dataDir: workingDir });
    assert.equal(record.kind, 'worker_output_allowance_incompatible');
    assert.equal(record.unit, 'none', 'no request-count scalar is implied');
    assert.equal(record.limit, null);
    assert.equal(record.used, null);
    working.dispose();

    // FINALIZING: the 8192 policy cap itself cannot fit the request's protocol minimum, so the
    // finalization candidate is refused rather than admitted with a fake cap.
    const finalDir = finalizationDir(t);
    const store = S.createRequestBudgetStore({ identity, dataDir: finalDir });
    const finalizing = await createDurable.createDurableBudget({ identity, policy: finalizationPolicy({ maxProviderRequests: 1 }), store, now: () => 1000 });
    const refusedFinal = await finalizing.admit({ ...identity, endpoint: 'generation', requestedMaxOutput: 32000, minimumOutputTokens: FINALIZATION_MAX_OUTPUT_TOKENS + 1 });
    assert.equal(refusedFinal.code, 'worker_output_allowance_incompatible');
    assert.equal(finalizing.snapshot().phase, 'working', 'no fake finalizing admit');
    assert.equal(finalizing.snapshot().reservedOutputTokens, 0);
    finalizing.dispose();

    // A request whose thinking budget fits the cap is admitted untouched: 8192 of thinking needs
    // 8193 output tokens, which fits inside the 32000 the caller asked for.
    const fitsDir = finalizationDir(t);
    const fitsStore = S.createRequestBudgetStore({ identity, dataDir: fitsDir });
    const fits = await createDurable.createDurableBudget({ identity, policy: finalizationPolicy(), store: fitsStore, now: () => 1000 });
    const admitted = await fits.admit({ ...identity, endpoint: 'generation', requestedMaxOutput: 32000, minimumOutputTokens: 8193 });
    assert.equal(admitted.accepted, true);
    assert.equal(admitted.maxOutputTokens, 32000);
    fits.dispose();
  });

  S.it('finalization appends exactly one user instruction to either body shape and never forges a message', () => {
    const tools = [{ name: 'Read', description: 'read', input_schema: { type: 'object', properties: {} } }];
    const anthropicBody = {
      model: 'vendor/model-x', max_tokens: 32000, system: 'be careful', metadata: { user_id: 'u1' },
      tools, tool_choice: { type: 'auto' },
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'do the task' }] },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'opaque reasoning', signature: 'sig-1' }, { type: 'tool_use', id: 'call-1', name: 'Read', input: { file_path: 'a.js' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'ok' }] },
      ],
    };
    const anthropicOriginal = structuredClone(anthropicBody);
    const anthropicOut = applyWorkerFinalization(anthropicBody, anthropicFace);
    assert.notEqual(anthropicOut, anthropicBody);
    assert.deepEqual(anthropicBody, anthropicOriginal, 'the caller\'s request is never mutated');
    assert.equal(anthropicOut.messages.length, anthropicOriginal.messages.length + 1);
    assert.deepEqual(anthropicOut.messages.slice(0, -1), anthropicOriginal.messages, 'old messages, opaque reasoning, IDs and tool_use blocks are byte-equivalent');
    assert.deepEqual(anthropicOut.messages.at(-1), { role: 'user', content: [{ type: 'text', text: FINALIZATION_INSTRUCTION }] });
    assert.deepEqual(anthropicOut.tool_choice, { type: 'none' }, 'the Anthropic face\'s tool_choice type');
    assert.deepEqual(anthropicOut.tools, tools, 'tool definitions are preserved');
    assert.equal(anthropicOut.system, 'be careful');
    assert.deepEqual(anthropicOut.metadata, { user_id: 'u1' });
    assert.equal(anthropicOut.model, 'vendor/model-x');

    const responsesBody = {
      model: 'vendor/model-x', instructions: 'be careful', previous_response_id: 'resp_1', max_output_tokens: 4096,
      reasoning: { effort: 'low' }, tools: [{ type: 'function', name: 'f', parameters: {} }], tool_choice: 'auto',
      input: [
        { type: 'reasoning', summary: [], encrypted_content: 'opaque' },
        { type: 'function_call', call_id: 'call-1', name: 'f', arguments: '{}' },
      ],
    };
    const responsesOriginal = structuredClone(responsesBody);
    const responsesOut = applyWorkerFinalization(responsesBody, responsesFace);
    assert.deepEqual(responsesBody, responsesOriginal, 'the caller\'s request is never mutated');
    assert.equal(responsesOut.input.length, responsesOriginal.input.length + 1);
    assert.deepEqual(responsesOut.input.slice(0, -1), responsesOriginal.input, 'opaque reasoning and IDs keep their exact shape');
    assert.deepEqual(responsesOut.input.at(-1), { type: 'message', role: 'user', content: [{ type: 'input_text', text: FINALIZATION_INSTRUCTION }] });
    assert.equal(responsesOut.tool_choice, 'none', 'the Responses face\'s tool_choice value is the string form');
    assert.equal(responsesOut.previous_response_id, 'resp_1');
    assert.equal(responsesOut.instructions, 'be careful');
    assert.deepEqual(responsesOut.tools, responsesOriginal.tools);

    const stringInput = applyWorkerFinalization({ model: 'm', input: 'just this' }, responsesFace);
    assert.deepEqual(stringInput.input, [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'just this' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: FINALIZATION_INSTRUCTION }] },
    ], 'a string input keeps its own turn and gains one user instruction');
    const noInput = applyWorkerFinalization({ model: 'm' }, responsesFace);
    assert.equal(noInput.input.length, 1);
    assert.equal(noInput.input[0].content[0].text, FINALIZATION_INSTRUCTION);

    // The instruction itself is explicit about partial reports and never claims success.
    assert.match(FINALIZATION_INSTRUCTION, /final response for this session/);
    assert.match(FINALIZATION_INSTRUCTION, /partial report is acceptable/);
    assert.match(FINALIZATION_INSTRUCTION, /Do not claim completion without evidence/);
    for (const out of [anthropicOut, responsesOut]) {
      const appended = Array.isArray(out.messages) ? out.messages.at(-1) : out.input.at(-1);
      assert.equal(appended.role, 'user');
      assert.equal(appended.tool_calls, undefined);
      assert.equal(appended.type === 'function_call', false);
    }
  });
});

// A refusal used to leave no trace at all, which is why the 403 that started this change
// (most rows) could not be counted. Each refusal now writes exactly ONE line built from the
// existing finite reason vocabulary -- never the token, never a header value.
S.describe('the refusal log line', () => {
  let server;

  S.afterEach(() => {
    if (server) {
      server.close();
      server = null;
    }
  });

  S.it('an unknown bearer produces exactly one [model-proxy] refused line with the reason and no token/header bytes', async (t) => {
    server = await S.proxy.start({ port: 0 });
    const port = server.address().port;
    const token = 'ctmw_' + 'f'.repeat(32);
    const logs = [];
    const logMock = t.mock.method(console, 'log', (...args) => { logs.push(args.join(' ')); });
    let resp;
    try {
      resp = await fetch(`http://127.0.0.1:${port}/r/unknown-alias/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          'x-fixture-identity': 'header-value-must-never-be-logged',
        },
        body: JSON.stringify({ model: 'x', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
      });
    } finally {
      logMock.mock.restore();
    }
    assert.equal(resp.status, 401);
    const refused = logs.filter((line) => line.includes('[model-proxy] refused'));
    assert.equal(refused.length, 1, `expected exactly one refusal line, got:\n${logs.join('\n')}`);
    assert.match(refused[0], /^\[model-proxy\] refused status=401 reason=token missing ua=node auth=present gen=\d+$/);
    assert.equal(refused[0].includes(token), false, 'the token never reaches a log line');
    assert.equal(refused[0].includes('header-value-must-never-be-logged'), false, 'no header value reaches a log line');
  });
});

// "admin contact" has exactly ONE definition, and it is the
// authenticated half of the admin surface. `/_health` is unauthenticated and anyone can poll it, so it
// must not keep the proxy alive; the timer itself is exercised against a real CLI child in
// tests-integration/oauth-proxy-supervisor.test.js, where a proxy can be allowed to exit.
S.describe('the linger timer\'s contact bookkeeping', () => {
  const handoff = require('../../../lib/model-proxy/handoff');

  S.it('an unauthenticated /_health poll is NOT contact; an authenticated admin request is', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-proxy-contact-'));
    const adminSecret = 'contact-admin-secret';
    const server = await S.proxy.start({ port: 0, adminSecret, dataDir });
    t.after(() => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const port = server.address().port;
    const url = (pathName) => `http://127.0.0.1:${port}${pathName}`;

    const beforeHealth = handoff.lastAdminContactAt();
    const health = await fetch(url('/_health'));
    assert.equal(health.status, 200, 'the health surface answers without a secret');
    await health.json();
    assert.equal(handoff.lastAdminContactAt(), beforeHealth, '/_health polling is not admin contact');

    const before = Date.now();
    const picks = await fetch(url('/_admin/lead-worker-picks'), { headers: { 'x-ctm-proxy-admin': adminSecret } });
    assert.equal(picks.status, 200, await picks.text());
    const noted = handoff.lastAdminContactAt();
    assert.ok(Number.isFinite(noted) && noted >= before, 'an authenticated admin request IS contact');

    const refused = await fetch(url('/_admin/lead-worker-picks'), { headers: { 'x-ctm-proxy-admin': 'not-the-secret' } });
    assert.equal(refused.status, 401, 'a refused request never reaches the admin surface');
    assert.equal(handoff.lastAdminContactAt(), noted, 'and it is not contact either');

    // The readback carries the per-session resolution census. It is ids and outcomes
    // only -- how often each session resolved through the pick, the fallback, a stale pick, or
    // nothing -- so a leaked pick window is visible without a single model or alias name on the wire.
    // Seeded here so the assertion is real whatever ran before this file, and never order-dependent.
    const picksMod = require('../../../lib/model-proxy/lead-worker-picks');
    picksMod.setPicks([{ ctmSessionId: 'wp0-readback-session', processGeneration: 1, harness: 'claude-code',
      revision: 1, alias: 'db-route', model: 'db-model', metadataRevision: 'b'.repeat(64) }]);
    assert.equal(picksMod.resolveWorkerAlias({ token: 'ctml_' + '1'.repeat(32), tokenAlias: 'db-route', model: 'memda-worker',
      tokenEntry: { kind: 'lead', delegateScope: true, ctmSessionId: 'wp0-readback-session',
        processGeneration: 1, harness: 'claude-code' } }).source, 'pick');
    picksMod.setPicks([]);

    const readback = await fetch(url('/_admin/lead-worker-picks'), { headers: { 'x-ctm-proxy-admin': adminSecret } });
    assert.equal(readback.status, 200);
    const body = await readback.json();
    assert.ok(Array.isArray(body.resolutions), 'GET /_admin/lead-worker-picks carries resolutions');
    assert.deepEqual(body.resolutions, picksMod.resolutionCounts(), 'the route hands back exactly the module census');
    for (const row of body.resolutions) {
      assert.deepEqual(Object.keys(row).sort(),
        ['ctmSessionId', 'lastAtMs', 'lastSource', 'last_lead_model', 'pick', 'stale_pick',
          'subagent_pick_unset', 'subagent_pick_unavailable'].sort());
      assert.equal(typeof row.ctmSessionId, 'string');
      for (const key of ['pick', 'last_lead_model', 'stale_pick', 'subagent_pick_unset', 'subagent_pick_unavailable']) {
        assert.ok(Number.isSafeInteger(row[key]), `${key} is a count`);
      }
    }
    // The readback also names the sessions CTM has cleared -- ids only, like the table.
    assert.ok(Array.isArray(body.cleared), 'GET /_admin/lead-worker-picks carries the cleared marks');
    const seeded = body.resolutions.find((row) => row.ctmSessionId === 'wp0-readback-session');
    assert.ok(seeded, 'the resolved session is in the census');
    assert.equal(seeded.pick, 1);
    assert.equal(seeded.lastSource, 'pick');

    // Nothing in this case armed a timer: an embedded start() passes no lingerMs, so the test process can
    // never be exited by the proxy's own linger.
    assert.equal(handoff._lingerArmedForTest(), false);
  });
});
// The background replay must stop probing when its proxy generation retires.
S.it('health replay retirement: a held successful response cannot revive a retired poll', async (t) => {
  const response = Promise.withResolvers();
  const requested = Promise.withResolvers();
  let current = true;
  t.mock.method(globalThis, 'fetch', async () => { requested.resolve(); return response.promise; });
  const polling = S.proxySupervisor._internals._pollHealth({ port: 1, isCurrent: () => current });
  await requested.promise;
  current = false;
  response.resolve({ ok: true, body: null });
  assert.equal(await polling, false, 'the late health response belongs to the retired generation');
});

S.it('health replay retirement: an armed poll delay causes no next probe after retirement', async (t) => {
  // fake-clock: advance the real poll interval; verdict depends on probe order, never elapsed time.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const delayArmed = Promise.withResolvers();
  const nextProbe = Promise.withResolvers();
  const fakeSetTimeout = globalThis.setTimeout;
  let current = true;
  let probes = 0;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    const timer = fakeSetTimeout(callback, delay, ...args);
    if (delay === 100) delayArmed.resolve();
    return timer;
  });
  t.mock.method(globalThis, 'fetch', async () => {
    probes += 1;
    if (probes > 1) nextProbe.resolve('extra probe');
    return { ok: false, body: null };
  });
  const polling = S.proxySupervisor._internals._pollHealth({ port: 1, isCurrent: () => current });
  await delayArmed.promise;
  current = false;
  t.mock.timers.tick(100);
  const outcome = await Promise.race([polling.then(() => 'retired'), nextProbe.promise]);
  assert.equal(outcome, 'retired', 'retirement wins before another probe is sent');
  assert.equal(await polling, false);
  assert.equal(probes, 1);
});
