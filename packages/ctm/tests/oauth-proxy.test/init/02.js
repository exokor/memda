'use strict';
const S = require('../state');
const createDurable = require('../parts/01-create-durable');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registerObservedConsumptionCases } = require('../../helpers/oauth-proxy-c7a-cases');



S.describe('worker request budget', () => {
  const identity = { ctmSessionId: 'worker-1', generation: 1, modelId: 'vendor/model-x', routeId: 'route-x', policyRevision: 'exec-profile-v1' };
  const policy = { maxProviderRequests: 2, maxOutputTokensTotal: 32768, maxConsecutiveTruncationsNoAction: 2, maxOutputTokensPerRequest: 16384, deadlineMs: 60000 };

  S.it('forwards the baseline basis in the supervisor admin token payload', () => {
    const body = S.proxySupervisor._internals.workerTokenAdminBody({
      ctmSessionId: identity.ctmSessionId, aliases: [identity.routeId], ttlMs: 60000,
      generation: 1, modelId: identity.modelId, routeId: identity.routeId, harness: 'claude-code',
      policyRevision: 'exec-profile-v1', capabilityRevision: '', capabilityBasis: 'route-default-v1', policy,
    });
    assert.equal(body.capabilityBasis, 'route-default-v1');
    assert.equal(body.capabilityRevision, '');
  });

  S.it('stops after two full-cap truncated responses even when there are no assistant turns', () => {
    // 8 requests of headroom, so neither of these two full-cap admissions is the
    // generation's one finalizing request -- this test is about the TWO-truncation stop, and a
    // finalization admission would legitimately reserve only the 8192-token final cap. The output
    // total must also fit TWO ordinary full-cap admissions PLUS the reserve normal admissions leave
    // alone (a normal admission is capped at totalRemaining - reservedFinalOutput, so 32768 would
    // shrink the second reservation below 16384 and falsely report a route contract failure).
    const budget = S.createRequestBudget({ identity, policy: { ...policy, maxProviderRequests: 8, maxOutputTokensTotal: 65536 } });
    for (let i = 0; i < 2; i++) {
      const admission = budget.admit({ ...identity, endpoint: 'generation', requestedMaxOutput: 16384 });
      assert.equal(admission.accepted, true);
      assert.equal(admission.maxOutputTokens, 16384, 'an ordinary admission keeps its full per-request cap');
      budget.complete(admission.requestId, { status: 200, stop: 'max_tokens', usage: { output_tokens: 16384 }, completedToolCalls: 0 });
    }
    assert.equal(budget.admit({ ...identity, endpoint: 'generation', requestedMaxOutput: 16384 }).code, 'model_output_limit_exhausted');
    assert.equal(budget.snapshot().requestCount, 2);
    assert.equal(budget.snapshot().knownOutputTokens, 32768);
  });

  S.it('incomplete/aborted streams are counted with their durations, (replay restore is pinned by the fixture test in delegate-worker-status-truth)', () => {
    const budget = S.createRequestBudget({ identity: { ...identity }, policy: { ...policy, maxProviderRequests: 8 } });
    for (const [streamIntegrity, durationMs] of [['complete', 100], ['incomplete', 301000], ['aborted', 5], ['unknown', 50]]) {
      const admission = budget.admit({ ...identity, endpoint: 'generation', requestedMaxOutput: 1024 });
      budget.complete(admission.requestId, { status: 200, stop: 'end_turn', streamIntegrity, usage: { output_tokens: 1 }, completedToolCalls: 0, durationMs });
    }
    const snap = budget.snapshot();
    assert.equal(snap.incompleteStreams, 2);
    assert.equal(snap.incompleteStreamMs, 301005);
    budget.dispose();
  });

  S.it('keeps per-request latency in the snapshot: median of completed durations, null durations ignored', () => {
    const budget = S.createRequestBudget({ identity: { ...identity }, policy: { ...policy, maxProviderRequests: 8 } });
    assert.equal(budget.snapshot().requestDurationP50Ms, null);
    assert.equal(budget.snapshot().completedRequests, 0);
    for (const durationMs of [1000, 3000, 2000, null]) {
      const admission = budget.admit({ ...identity, endpoint: 'generation', requestedMaxOutput: 1024 });
      assert.equal(admission.accepted, true);
      budget.complete(admission.requestId, { status: 200, stop: 'end_turn', usage: { output_tokens: 1 }, completedToolCalls: 0, durationMs });
    }
    assert.equal(budget.snapshot().requestDurationP50Ms, 2000);
    assert.equal(budget.snapshot().completedRequests, 3);
  });

  S.it('keeps the baseline capable of a 60-action worker and honors an exact 32k capability cap', () => {
    assert.ok(S.BASELINE_POLICY.maxProviderRequests >= 120);
    assert.ok(S.BASELINE_POLICY.maxOutputTokensTotal >= 49000);
    assert.ok(S.BASELINE_POLICY.maxOutputTokensPerRequest >= 32768);
    const budget = S.createRequestBudget({ identity });
    for (let i = 0; i < 60; i++) {
      const admission = budget.admit({ ...identity, endpoint: 'generation', requestedMaxOutput: 32768, routeMaxOutput: 32768 });
      assert.equal(admission.accepted, true, `request ${i + 1} should be admitted`);
      assert.equal(admission.maxOutputTokens, 32768);
      budget.complete(admission.requestId, { stop: 'tool_use', streamIntegrity: 'complete', completedToolCalls: 1, usage: { output_tokens: 1 } });
    }
    assert.equal(budget.snapshot().requestCount, 60);
    assert.equal(budget.snapshot().completedToolCalls, 60);

    const bounded = S.createRequestBudget({ identity });
    const largeRequest = bounded.admit({ ...identity, endpoint: 'generation', requestedMaxOutput: 1000000 });
    assert.equal(largeRequest.maxOutputTokens, 64000);
  });

  S.it('a fact-sourced 128000 cap still reserves min(requested, policy 64000, cap) = 64000', () => {
    const { effectiveOutputCap } = require('../../../lib/model-proxy/output-cap');
    const { cap, source } = effectiveOutputCap({ factMaxOutput: 128000 });
    assert.equal(source, 'fact');
    const budget = S.createRequestBudget({ identity });
    assert.equal(budget.admit({ ...identity, endpoint: 'generation', requestedMaxOutput: 1000000, routeMaxOutput: cap }).maxOutputTokens, 64000);
  });

  S.it('the journal complete record carries outputCapSource and the store accepts it', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-src-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const durable = { ...identity, ctmSessionId: '5e556462-5e55-450f-890c-118d9d25a8af' };
    const store = S.createRequestBudgetStore({ identity: durable, dataDir: dir });
    const budget = await createDurable.createDurableBudget({ identity: durable, policy, store });
    const admission = await budget.admit({ ...durable, endpoint: 'generation', requestedMaxOutput: 100, routeMaxOutput: 100 });
    await budget.complete(admission.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', usage: { output_tokens: 1 }, outputCapSource: 'policy' });
    const lines = fs.readFileSync(store.filePath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.find((r) => r.type === 'complete').outputCapSource, 'policy');
  });

  S.it('a journal complete record carrying the retired outputCapSource value still replays', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-src-legacy-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const durable = { ...identity, ctmSessionId: '5e556462-5e55-450f-890c-118d9d25a8af' };
    const store = S.createRequestBudgetStore({ identity: durable, dataDir: dir });
    const budget = await createDurable.createDurableBudget({ identity: durable, policy, store });
    const admission = await budget.admit({ ...durable, endpoint: 'generation', requestedMaxOutput: 100, routeMaxOutput: 100 });
    await budget.complete(admission.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', usage: { output_tokens: 1 }, outputCapSource: 'policy' });
    const lines = fs.readFileSync(store.filePath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const legacy = lines.map((r) => (r.type === 'complete' ? { ...r, outputCapSource: 'fallback-16384' } : r));
    fs.writeFileSync(store.filePath, legacy.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const replayed = await S.createRequestBudgetStore({ identity: durable, dataDir: dir }).read();
    assert.equal(replayed.find((r) => r.type === 'complete').outputCapSource, 'fallback-16384');
  });

  S.it('selects the exact model capability output cap ahead of the generic route cap', () => {
    const route = S.modelRoutes.buildRoute({
      id: identity.routeId, type: 'openrouter', base_url: 'https://provider.example/v1',
      headers: {}, upstream_apis: ['anthropic-messages'], reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
      max_output_tokens: 16384,
      worker_capabilities: [{
        model_id: identity.modelId, harness: 'claude-code', state: 'conformant', revision: 7,
        expires_at: new Date(Date.now() + 60000).toISOString(), generation_protocol: 'anthropic-messages',
        count_tokens_mode: 'local-estimate', max_output_tokens: 32768, reasoning_field: null, effort_params: null,
      }],
    });
    const selected = S.modelRoutes.workerCapabilityForModel(route, identity.modelId, 'claude-code');
    assert.equal(selected.capability.max_output_tokens, 32768);
    const budget = S.createRequestBudget({ identity });
    const admission = budget.admit({ ...identity, endpoint: 'generation', requestedMaxOutput: 65536, routeMaxOutput: selected.capability.max_output_tokens });
    assert.equal(admission.maxOutputTokens, 32768);
  });

  S.it('classifies uncertain capability evidence as baseline and unsafe usable records as invalid', () => {
    const route = S.modelRoutes.buildRoute({
      id: identity.routeId, type: 'openrouter', base_url: 'https://provider.example/v1',
      headers: {}, upstream_apis: ['anthropic-messages'], reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
      worker_capabilities: [{ model_id: identity.modelId, harness: 'claude-code', state: 'observed' }],
    });
    assert.deepEqual(S.modelRoutes.workerCapabilityForModel(route, identity.modelId, 'claude-code'), { capability: null, invalid: false });
    route.workerCapabilities = [{ model_id: identity.modelId, harness: 'claude-code', state: 'quarantined' }];
    assert.deepEqual(S.modelRoutes.workerCapabilityForModel(route, identity.modelId, 'claude-code'), { capability: null, invalid: true });
  });

  S.it('rejects a verified protocol that does not match its harness', () => {
    const route = S.modelRoutes.buildRoute({
      id: identity.routeId, type: 'openrouter', base_url: 'https://provider.example/v1',
      headers: {}, upstream_apis: ['anthropic-messages'], reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
      worker_capabilities: [{
        model_id: identity.modelId, harness: 'claude-code', state: 'production', revision: 3,
        expires_at: '2099-01-01T00:00:00Z', generation_protocol: 'openai-responses',
        count_tokens_mode: 'unsupported', count_tokenizer: null, max_output_tokens: null,
        reasoning_field: null, effort_params: null,
      }],
    });
    assert.deepEqual(S.modelRoutes.workerCapabilityForModel(route, identity.modelId, 'claude-code'), { capability: null, invalid: true });
  });

  S.it('clamps Responses max_output_tokens to the capability reservation and charges that reservation', () => {
    const responsesIdentity = { ...identity, harness: 'codex-cli' };
    const budget = S.createRequestBudget({ identity: responsesIdentity, policy: { ...policy, maxOutputTokensPerRequest: 64000, maxOutputTokensTotal: 100000 } });
    const request = { model: identity.modelId, max_output_tokens: 128000 };
    const admission = budget.admit({ ...responsesIdentity, endpoint: 'generation', requestedMaxOutput: request.max_output_tokens, routeMaxOutput: 32768 });
    assert.equal(admission.maxOutputTokens, 32768);
    S.proxy._applyBudgetOutputCap(request, require('../../../lib/model-proxy/responses-face'), admission.maxOutputTokens);
    assert.equal(request.max_output_tokens, 32768);
    assert.equal(Object.hasOwn(request, 'max_tokens'), false);
    assert.equal(budget.snapshot().reservedOutputTokens, 32768);
  });

  S.it('a refusal at the request limit or output-token limit records its budget code as the terminal code', () => {
    const budget = S.createRequestBudget({ identity, policy });
    for (let i = 0; i < 2; i++) {
      const admission = budget.admit({ ...identity, endpoint: 'generation' });
      assert.equal(admission.accepted, true);
      // The second (last) admission is this generation's ONE finalizing request, so it
      // must COMPLETE before the next refusal is the exhausted request budget rather than the refusal
      // that guards an in-flight final response.
      budget.complete(admission.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', usage: { output_tokens: 1 } });
    }
    assert.equal(budget.snapshot().terminalCode, '');
    assert.deepEqual(budget.admit({ ...identity, endpoint: 'generation' }), { accepted: false, code: 'provider_request_budget' });
    assert.equal(budget.snapshot().terminalCode, 'provider_request_budget');
    assert.deepEqual(budget.admit({ ...identity, endpoint: 'generation' }), { accepted: false, code: 'provider_request_budget' });

    // Normal admissions cannot spend the final reserve, so a generation reaches the
    // HARD output exhaustion with a task budget that is already spent -- and the refusal still
    // records provider_output_budget (limit/used = the task total) as the terminal code.
    const outputPolicy = { ...policy, maxProviderRequests: 8, maxOutputTokensTotal: 100, maxOutputTokensPerRequest: 100 };
    const spent = S.createRequestBudget({ identity, policy: outputPolicy, carry: { priorOutputTokens: 100 } });
    assert.deepEqual(spent.admit({ ...identity, endpoint: 'generation' }), { accepted: false, code: 'provider_output_budget' });
    assert.equal(spent.snapshot().terminalCode, 'provider_output_budget');
    assert.equal(spent.snapshot().stop.limit, 100);
    assert.equal(spent.snapshot().stop.used, 100);
  });

  S.it('a new generation is not terminal after the prior generation stopped; the prior generation replays its journaled stop (the refusal journals one stop record)', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-budget-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const gen1 = { ...identity, ctmSessionId: '5e55ef5a-5e55-4c09-8e8a-e6bee0a41490' };
    const store = S.createRequestBudgetStore({ identity: gen1, dataDir });
    const budget = await createDurable.createDurableBudget({ identity: gen1, policy, store });
    const a = await budget.admit({ ...gen1, endpoint: 'generation' });
    await budget.complete(a.requestId, { stop: 'end_turn', usage: { output_tokens: 10 } });
    // The generation's LAST request is its finalizing one, and it completes before the
    // exhausted refusal below (which is then the request budget, not the in-flight guard).
    const last = await budget.admit({ ...gen1, endpoint: 'generation' });
    await budget.complete(last.requestId, { stop: 'end_turn', usage: { output_tokens: 10 } });
    assert.equal((await budget.admit({ ...gen1, endpoint: 'generation' })).code, 'provider_request_budget');
    assert.equal(budget.snapshot().terminalCode, 'provider_request_budget');
    const records = await S.createRequestBudgetStore({ identity: gen1, dataDir }).read();
    assert.deepEqual(records.map((r) => r.type), ['admit', 'complete', 'admit', 'complete', 'stop'], 'the refusal journals exactly one stop record');
    const gen2 = { ...gen1, generation: 2 };
    const fresh = S.createRequestBudget({ identity: gen2, policy, records: [], storageError: false });
    assert.equal(fresh.snapshot().terminalCode, '');
    const replayed = await createDurable.createDurableBudget({ identity: gen1, policy, store: S.createRequestBudgetStore({ identity: gen1, dataDir }) });
    assert.equal(replayed.snapshot().terminalCode, 'provider_request_budget', 'replay restores the journaled stop of its own generation');
  });

  S.it('does not reset the truncation streak for an incomplete tool block', () => {
    // Headroom for both admissions, so both are ordinary working requests at the
    // full per-request cap (a finalization admission would reserve only 8192 output tokens), and the
    // total fits both full-cap reservations plus the final reserve normal admissions cannot spend.
    const budget = S.createRequestBudget({ identity, policy: { ...policy, maxProviderRequests: 8, maxOutputTokensTotal: 65536 } });
    for (let i = 0; i < 2; i++) {
      const admission = budget.admit({ ...identity, endpoint: 'generation', requestedMaxOutput: 16384 });
      assert.equal(admission.maxOutputTokens, 16384, 'an ordinary admission keeps its full per-request cap');
      budget.complete(admission.requestId, { stop: 'max_tokens', streamIntegrity: 'incomplete', completedToolCalls: 1, visibleTextBytes: 100, usage: { output_tokens: 16384 } });
    }
    assert.equal(budget.snapshot().consecutiveTruncationsNoAction, 2);
    assert.equal(budget.snapshot().terminalCode, 'model_output_limit_exhausted');
    assert.equal(budget.snapshot().completedToolCalls, 0);
    assert.deepEqual(S.terminalBudgetFailure(budget.snapshot().terminalCode), {
      source: 'proxy', class: 'budget', http_status: null,
      code: 'model_output_limit_exhausted', message: 'model_output_limit_exhausted', retry_after_ms: null,
      resumable: true, next_step: 'The model truncated twice without acting: resume once asking for smaller steps, or report.',
      budget: { kind: 'model_output_limit_exhausted', limit: null, used: null, unit: null, lease: null, lease_ceiling: null, reason: null },
    });
  });

  S.it('terminal journal record: buildTerminalRecord coerces to a valid shape, read() accepts it last and once, and old journals replay unchanged', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-budget-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const durableIdentity = { ...identity, ctmSessionId: '5e556462-5e55-450f-890c-118d9d25a8af' };
    const store = S.createRequestBudgetStore({ identity: durableIdentity, dataDir });
    const budget = await createDurable.createDurableBudget({ identity: durableIdentity, policy, store });
    const request = await budget.admit({ ...durableIdentity, endpoint: 'generation', requestedMaxOutput: 100 });
    await budget.complete(request.requestId, { usage: { output_tokens: 10 }, stop: 'end_turn' });
    const before = (await store.read()).length;
    const preTerminal = (await createDurable.createDurableBudget({ identity: durableIdentity, policy, store: S.createRequestBudgetStore({ identity: durableIdentity, dataDir }) })).snapshot();

    const good = S.buildTerminalRecord({
      generation: 1, at: 1234, unit: 'request', turns: 7.5, providerRequests: 3, outputTokens: -1, durationMs: 900,
      status: 'failed', failureClass: 'budget', terminalCode: 'Bad Code!', extension: 5,
      limits: { maxTurns: 60, maxProviderRequests: 128, maxOutputTokensTotal: 0, deadlineMs: 1800000 },
      writeToolCalls: 2, filesChanged: 'x', linesAdded: 4, linesRemoved: 0, baselineChanged: true, toolCounts: { Edit: 2, Bad: -1 },
    });
    assert.equal(good.type, 'terminal');
    assert.equal(good.turns, null);
    assert.equal(good.outputTokens, null);
    assert.equal(good.terminalCode, '');
    assert.equal(good.extension, 1);
    assert.deepEqual(good.limits, { maxTurns: 60, maxProviderRequests: 128, maxOutputTokensTotal: null, deadlineMs: 1800000 });
    assert.deepEqual(good.toolCounts, { Edit: 2 });
    await store.append(good);

    const records = await S.createRequestBudgetStore({ identity: durableIdentity, dataDir }).read();
    assert.equal(records.length, before + 1);
    assert.equal(records[records.length - 1].type, 'terminal');
    // The budget replay ignores the terminal record.
    const recovered = (await createDurable.createDurableBudget({ identity: durableIdentity, policy, store: S.createRequestBudgetStore({ identity: durableIdentity, dataDir }) })).snapshot();
    assert.deepEqual(recovered, preTerminal);

    // A later terminal supersedes an earlier one.
    await store.append({ ...good, at: good.at + 1 });
    const afterSecondTerminal = await S.createRequestBudgetStore({ identity: durableIdentity, dataDir }).read();
    assert.equal(afterSecondTerminal.length, before + 1);
    const terminals = afterSecondTerminal.filter((record) => record.type === 'terminal');
    assert.equal(terminals.length, 1, 'exactly one terminal survives the read');
    assert.equal(terminals[0].at, good.at + 1, 'the kept terminal is the later one');
  });

  S.it('terminal journal record: rejects a complete after a terminal, another generation, extra keys, and a missing key', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-budget-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const durableIdentity = { ...identity, ctmSessionId: '5e556462-5e55-450f-890c-118d9d25a8af' };
    const base = { generation: 1, at: 5, unit: 'turn', turns: 3, status: 'exited' };
    const readWith = async (appendRecords, id = durableIdentity) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-budget-case-'));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const store = S.createRequestBudgetStore({ identity: id, dataDir: dir });
      for (const record of appendRecords) await store.append(record);
      return S.createRequestBudgetStore({ identity: id, dataDir: dir }).read();
    };
    const terminal = S.buildTerminalRecord(base);
    assert.equal((await readWith([terminal])).length, 1);
    await assert.rejects(() => readWith([S.buildTerminalRecord({ ...base, generation: 2 })]), /invalid record/);
    await assert.rejects(() => readWith([{ ...terminal, surprise: 1 }]), /invalid record/);
    const { toolCounts, ...missing } = terminal;
    await assert.rejects(() => readWith([missing]), /invalid record/);
    await assert.rejects(() => readWith([{ ...terminal, extension: 5 }]), /invalid record/);
    await assert.rejects(() => readWith([{ ...terminal, requestId: '1-1' }]), /invalid record/);
    const lastDir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-budget-case-'));
    t.after(() => fs.rmSync(lastDir, { recursive: true, force: true }));
    const store = S.createRequestBudgetStore({ identity: durableIdentity, dataDir: lastDir });
    await store.append(terminal);
    await store.append({ type: 'complete', requestId: '1-1', generation: 1, at: 6, status: 200, stop: 'end_turn', outputTokens: 1, completedToolCalls: 0, visibleTextBytes: 0, streamIntegrity: 'complete', durationMs: 1, outputCapSource: 'x' });
    await assert.rejects(() => store.read(), /invalid record/);
  });

  S.it('resets the no-action streak for a complete tool call in a max_tokens response', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-budget-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const durableIdentity = { ...identity, ctmSessionId: '5e556462-5e55-450f-890c-118d9d25a8af' };
    const streakPolicy = { ...policy, maxProviderRequests: 4 };
    const store = S.createRequestBudgetStore({ identity: durableIdentity, dataDir });
    const budget = await createDurable.createDurableBudget({ identity: durableIdentity, policy: streakPolicy, store });
    const complete = async (telemetry) => {
      const request = await budget.admit({ ...durableIdentity, endpoint: 'generation', requestedMaxOutput: 100 });
      await budget.complete(request.requestId, { usage: { output_tokens: 10 }, ...telemetry });
    };

    await complete({ stop: 'max_tokens' });
    await complete({ stop: 'max_tokens', streamIntegrity: 'complete', completedToolCalls: 1, visibleTextBytes: 20 });
    assert.equal(budget.snapshot().consecutiveTruncationsNoAction, 0);
    assert.equal(budget.snapshot().completedToolCalls, 1);
    assert.equal(budget.snapshot().terminalCode, '');

    const recovered = await createDurable.createDurableBudget({ identity: durableIdentity, policy: streakPolicy, store: S.createRequestBudgetStore({ identity: durableIdentity, dataDir }) });
    assert.equal(recovered.snapshot().consecutiveTruncationsNoAction, budget.snapshot().consecutiveTruncationsNoAction);
    assert.equal(recovered.snapshot().completedToolCalls, budget.snapshot().completedToolCalls);
    assert.equal(recovered.snapshot().terminalCode, budget.snapshot().terminalCode);
  });

  S.it('resets the truncation streak for a complete end_turn answer with visible text and replays the same decision', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-budget-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const durableIdentity = { ...identity, ctmSessionId: '5e556462-5e55-450f-890c-118d9d25a8af' };
    const store = S.createRequestBudgetStore({ identity: durableIdentity, dataDir });
    const streakPolicy = { ...policy, maxProviderRequests: 4 };
    const budget = await createDurable.createDurableBudget({ identity: durableIdentity, policy: streakPolicy, store });
    const complete = async (stop, extra = {}) => {
      const request = await budget.admit({ ...durableIdentity, endpoint: 'generation', requestedMaxOutput: 100 });
      await budget.complete(request.requestId, { stop, usage: { output_tokens: 10 }, ...extra });
    };
    await complete('max_tokens');
    await complete('end_turn', { streamIntegrity: 'complete', visibleTextBytes: 12 });
    await complete('max_tokens');
    assert.equal(budget.snapshot().consecutiveTruncationsNoAction, 1);
    assert.equal(budget.snapshot().terminalCode, '');
    const recovered = await createDurable.createDurableBudget({ identity: durableIdentity, policy: streakPolicy, store: S.createRequestBudgetStore({ identity: durableIdentity, dataDir }) });
    assert.equal(recovered.snapshot().consecutiveTruncationsNoAction, 1);
    assert.equal(recovered.snapshot().terminalCode, '');
  });

  S.it('charges provider usage above the reservation and makes the route contract failure terminal', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-budget-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const durableIdentity = { ...identity, ctmSessionId: '5e556462-5e55-450f-890c-118d9d25a8af' };
    const store = S.createRequestBudgetStore({ identity: durableIdentity, dataDir });
    const budget = await createDurable.createDurableBudget({ identity: durableIdentity, policy, store });
    const request = await budget.admit({ ...durableIdentity, endpoint: 'generation', requestedMaxOutput: 64000 });
    assert.equal(request.maxOutputTokens, 16384);
    await budget.complete(request.requestId, { stop: 'end_turn', usage: { output_tokens: 100000 } });
    assert.equal(budget.snapshot().knownOutputTokens, 100000);
    assert.equal(budget.snapshot().reservedOutputTokens, 0);
    assert.equal(budget.snapshot().terminalCode, 'route_contract_failed');
    const recovered = (await createDurable.createDurableBudget({ identity: durableIdentity, policy, store: S.createRequestBudgetStore({ identity: durableIdentity, dataDir }) })).snapshot();
    assert.equal(recovered.knownOutputTokens, 100000);
    assert.equal(recovered.terminalCode, 'route_contract_failed');
  });

  S.it('fails closed when a recovered journal policy differs from the current token policy', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-budget-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const durableIdentity = { ...identity, ctmSessionId: '5e556462-5e55-450f-890c-118d9d25a8af' };
    const store = S.createRequestBudgetStore({ identity: durableIdentity, dataDir });
    const budget = await createDurable.createDurableBudget({ identity: durableIdentity, policy, store });
    await budget.admit({ ...durableIdentity, endpoint: 'generation', requestedMaxOutput: 100 });
    const changedPolicy = { ...policy, maxOutputTokensTotal: policy.maxOutputTokensTotal + 1 };
    const recovered = await createDurable.createDurableBudget({ identity: durableIdentity, policy: changedPolicy, store: S.createRequestBudgetStore({ identity: durableIdentity, dataDir }) });
    assert.equal(recovered.snapshot().terminalCode, 'worker_budget_storage_error');
    assert.equal((await recovered.admit({ ...durableIdentity, endpoint: 'generation', requestedMaxOutput: 100 })).accepted, false);
  });

  S.it('releases the reservation of a completion with missing usage and exempts count-token requests', () => {
    const budget = S.createRequestBudget({ identity, policy });
    const count = budget.admit({ ...identity, endpoint: 'count_tokens', requestedMaxOutput: 16384 });
    assert.equal(count.accepted, true);
    budget.complete(count.requestId, { status: 200, stop: 'end_turn' });
    const inference = budget.admit({ ...identity, endpoint: 'generation', requestedMaxOutput: 4096 });
    budget.complete(inference.requestId, { status: 200, stop: 'end_turn' });
    assert.equal(budget.snapshot().requestCount, 1);
    assert.equal(budget.snapshot().reservedOutputTokens, 0, 'unknown usage no longer leaks its reservation');
    assert.equal(budget.snapshot().unknownUsageRequests, 1);
    assert.equal(budget.snapshot().knownOutputTokens, 0);
  });

  S.it('writes the admission before returning and restores unresolved reservations after restart', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-budget-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const durableIdentity = { ...identity, ctmSessionId: '5e556462-5e55-450f-890c-118d9d25a8af' };
    const store = S.createRequestBudgetStore({ identity: durableIdentity, dataDir });
    const budget = await createDurable.createDurableBudget({ identity: durableIdentity, policy, store });
    const admitted = await budget.admit({ ...durableIdentity, endpoint: 'generation', requestedMaxOutput: 4096 });
    assert.equal(admitted.accepted, true);
    assert.match(fs.readFileSync(store.filePath, 'utf8'), /"type":"admit"/);
    const recovered = await createDurable.createDurableBudget({ identity: durableIdentity, policy, store: S.createRequestBudgetStore({ identity: durableIdentity, dataDir }) });
    assert.equal(recovered.snapshot().requestCount, 1);
    assert.equal(recovered.snapshot().reservedOutputTokens, 4096);
  });

  S.it('uses the default promise filesystem for direct journal append and recovery', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-budget-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const durableIdentity = { ...identity, ctmSessionId: '5e556462-5e55-450f-890c-118d9d25a8af' };
    const store = S.createRequestBudgetStore({ identity: durableIdentity, dataDir });
    const at = Date.now();
    await store.append({
      type: 'admit', requestId: '1-1', generation: 1, reservation: 4096, at, deadlineAt: at + 60000,
      limits: { revision: 'exec-profile-v1', maxProviderRequests: 1, maxOutputTokensTotal: 4096, maxOutputTokensPerRequest: 4096, maxConsecutiveTruncationsNoAction: 2, deadlineMs: 60000 },
    });
    assert.equal((await store.read()).length, 1);
  });

  S.it('recovers completed usage, releases missing-usage reservations, and ignores only a partial final line', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-budget-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const durableIdentity = { ...identity, ctmSessionId: '5e556462-5e55-450f-890c-118d9d25a8af' };
    const store = S.createRequestBudgetStore({ identity: durableIdentity, dataDir });
    const budget = await createDurable.createDurableBudget({ identity: durableIdentity, policy, store });
    const first = await budget.admit({ ...durableIdentity, endpoint: 'generation', requestedMaxOutput: 4096 });
    await budget.complete(first.requestId, { status: 200, stop: 'end_turn', usage: { output_tokens: 100 }, acceptedAnswer: true, prompt: 'private', visibleText: 'secret' });
    const second = await budget.admit({ ...durableIdentity, endpoint: 'generation', requestedMaxOutput: 2048 });
    await budget.complete(second.requestId, { status: 200, stop: 'end_turn' });
    fs.appendFileSync(store.filePath, '{"v":1,"type":"complete"');
    const text = fs.readFileSync(store.filePath, 'utf8');
    assert.equal(text.includes('private'), false);
    assert.equal(text.includes('secret'), false);
    const recovered = (await createDurable.createDurableBudget({ identity: durableIdentity, policy, store: S.createRequestBudgetStore({ identity: durableIdentity, dataDir }) })).snapshot();
    assert.equal(recovered.requestCount, 2);
    assert.equal(recovered.knownOutputTokens, 100);
    assert.equal(recovered.reservedOutputTokens, 0);
    assert.equal(recovered.unknownUsageRequests, 1);
  });

  S.it('fails admission closed when the durable append fails and separates generations', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-budget-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const durableIdentity = { ...identity, ctmSessionId: '5e556462-5e55-450f-890c-118d9d25a8af' };
    const fsImpl = Object.create(fs.promises);
    fsImpl.open = async () => { throw new Error('disk unavailable'); };
    const failed = await createDurable.createDurableBudget({ identity: durableIdentity, policy, store: S.createRequestBudgetStore({ identity: durableIdentity, dataDir, fsImpl }) });
    const refused = await failed.admit({ ...durableIdentity, endpoint: 'generation', requestedMaxOutput: 4096 });
    assert.deepEqual(refused, { accepted: false, code: 'worker_budget_storage_error' });
    const nextGeneration = { ...durableIdentity, generation: 2 };
    const isolated = await createDurable.createDurableBudget({ identity: nextGeneration, policy, store: S.createRequestBudgetStore({ identity: nextGeneration, dataDir }) });
    assert.equal(isolated.snapshot().requestCount, 0);
  });

  S.it('recovers status without a token and refuses to mint usable work from a lost generation token', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-budget-'));
    const previous = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = dataDir;
    S.workerTokens.resetTokens();
    t.after(() => {
      S.workerTokens.resetTokens();
      if (previous === undefined) delete process.env.CTM_DATA_DIR;
      else process.env.CTM_DATA_DIR = previous;
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const durableIdentity = { ...identity, ctmSessionId: '5e556462-5e55-450f-890c-118d9d25a8af' };
    const token = await S.workerTokens.mintWorkerToken({ ...durableIdentity, aliases: [identity.routeId], ttlMs: 60000, harness: 'claude-code', policy });
    const admitted = await S.workerTokens.admitRequest(token, { ...durableIdentity, endpoint: 'generation', requestedMaxOutput: 4096 });
    assert.equal(admitted.accepted, true);
    S.workerTokens.resetTokens();
    assert.equal((await S.workerTokens.budgetSnapshotForWorker(durableIdentity.ctmSessionId, 1)).reservedOutputTokens, 4096);
    const replacement = await S.workerTokens.mintWorkerToken({ ...durableIdentity, aliases: [identity.routeId], ttlMs: 60000, harness: 'claude-code', policy });
    assert.equal((await S.workerTokens.admitRequest(replacement, { ...durableIdentity, endpoint: 'generation', requestedMaxOutput: 4096 })).code, 'worker_token_lost');
  });

  S.it('fails closed on a malformed complete journal record', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-budget-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const durableIdentity = { ...identity, ctmSessionId: '5e556462-5e55-450f-890c-118d9d25a8af' };
    const store = S.createRequestBudgetStore({ identity: durableIdentity, dataDir });
    fs.mkdirSync(path.dirname(store.filePath), { recursive: true });
    fs.writeFileSync(store.filePath, '{"v":1,"type":"complete","requestId":"1-1","generation":1,"at":1,"status":200,"stop":"end_turn","outputTokens":0,"completedToolCalls":0,"visibleTextBytes":0,"streamIntegrity":"complete","durationMs":0}\n', { mode: 0o600 });
    const budget = await createDurable.createDurableBudget({ identity: durableIdentity, policy, store });
    assert.equal(budget.snapshot().terminalCode, 'worker_budget_storage_error');
    assert.equal((await budget.admit({ ...durableIdentity, endpoint: 'generation', requestedMaxOutput: 1 })).accepted, false);
  });

  S.it('serializes concurrent durable admissions and rejects stale-generation completions', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-budget-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const durableIdentity = { ...identity, ctmSessionId: '5e556462-5e55-450f-890c-118d9d25a8af' };
    const singleRequestPolicy = { ...policy, maxProviderRequests: 1, maxOutputTokensTotal: 1000 };
    const budget = await createDurable.createDurableBudget({
      identity: durableIdentity,
      policy: singleRequestPolicy,
      store: S.createRequestBudgetStore({ identity: durableIdentity, dataDir }),
    });
    const outcomes = await Promise.all([
      budget.admit({ ...durableIdentity, endpoint: 'generation', requestedMaxOutput: 1000 }),
      budget.admit({ ...durableIdentity, endpoint: 'generation', requestedMaxOutput: 1000 }),
    ]);
    assert.equal(outcomes.filter((item) => item.accepted).length, 1);
    // With a single-request policy the one admission IS the finalization, so the
    // loser is refused by the phase fact (no stop, the winner is still in flight), not by exhaustion.
    assert.equal(outcomes.filter((item) => item.code === 'worker_finalization_exhausted').length, 1);
    const admission = outcomes.find((item) => item.accepted);
    assert.equal(admission.phase, 'finalizing');
    assert.equal(await budget.complete(admission.requestId, { ...durableIdentity, generation: 2, usage: { output_tokens: 1000 } }), false);
    assert.equal(budget.snapshot().reservedOutputTokens, 1000);
  });

  S.it('binds a worker token to its exact generation, model, and route without exposing token bytes', async () => {
    S.workerTokens.resetTokens();
    const token = await S.workerTokens.mintWorkerToken({
      ctmSessionId: identity.ctmSessionId, aliases: [identity.routeId], ttlMs: 60000,
      ...identity, harness: 'claude-code', capabilityRevision: '12', policyRevision: 'exec-profile-v1', policy,
    });
    assert.equal(S.workerTokens.authorize(token, identity.routeId).ok, true);
    assert.equal(S.workerTokens.workerBinding(token).capabilityRevision, '12');
    assert.equal((await S.workerTokens.admitRequest(token, { ...identity, endpoint: 'generation', requestedMaxOutput: 4096 })).accepted, true);
    assert.equal((await S.workerTokens.admitRequest(token, { ...identity, generation: 2, endpoint: 'generation', requestedMaxOutput: 4096 })).code, 'worker_token_binding_mismatch');
    const snapshotText = JSON.stringify(S.workerTokens.budgetSnapshot(token));
    assert.equal(snapshotText.includes(token), false);
    assert.equal(snapshotText.includes('prompt'), false);
    const nextGenerationToken = await S.workerTokens.mintWorkerToken({
      ctmSessionId: identity.ctmSessionId, aliases: [identity.routeId], ttlMs: 60000,
      ...identity, generation: 2, harness: 'claude-code', policyRevision: 'exec-profile-v1', policy,
    });
    assert.equal(S.workerTokens.budgetSnapshot(nextGenerationToken).requestCount, 0);
    const baselineToken = await S.workerTokens.mintWorkerToken({
      ctmSessionId: identity.ctmSessionId, aliases: [identity.routeId], ttlMs: 60000,
      ...identity, harness: 'claude-code', capabilityBasis: 'route-default-v1', policy,
    });
    assert.equal(S.workerTokens.workerBinding(baselineToken).capabilityRevision, '');
    assert.equal(S.workerTokens.workerBinding(baselineToken).capabilityBasis, 'route-default-v1');
    S.workerTokens.resetTokens();
  });

  // ── The proxy budget is the single authority (stop record, deadline timer, reservation release, leases) ──
  const BUDGET_SESSION_ID = '5e55fb2c-5e55-4941-8953-1127d0010616';
  const budgetIdentity = () => ({ ...identity, ctmSessionId: BUDGET_SESSION_ID });
  const budgetDir = (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-budget-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
  const journalOf = (store) => fs.readFileSync(store.filePath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const fakeTimers = () => {
    const calls = [];
    return {
      calls,
      setTimer: (fn, ms) => { const handle = { fn, ms, cleared: false, unref() { handle.unrefd = true; return handle; } }; calls.push(handle); return handle; },
      clearTimer: (handle) => { if (handle) handle.cleared = true; },
    };
  };

  S.it('each request, output and truncation refusal journals exactly one stop record, and later refusals append nothing', async (t) => {
    // The request case completes its finalizing admission first, and the output case
    // starts from a task budget that is already spent -- a generation can no longer reach the HARD
    // request/output exhaustion with the final reserve (or an in-flight final response) in the way.
    const cases = [
      { name: 'request', kind: 'provider_request_budget', unit: 'request', limit: 2, used: 2, policy,
        drive: async (budget, id) => {
          for (let i = 0; i < 2; i++) {
            const a = await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 10 });
            await budget.complete(a.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', usage: { output_tokens: 1 } });
          }
        } },
      { name: 'output', kind: 'provider_output_budget', unit: 'output_token', limit: 1000, used: 1000,
        policy: { ...policy, maxOutputTokensTotal: 1000, maxProviderRequests: 5 }, carry: { priorOutputTokens: 1000 },
        drive: async () => { /* the carried task budget is already spent: the FIRST admission is the refusal */ } },
      { name: 'truncation', kind: 'model_output_limit_exhausted', unit: 'truncation', limit: 2, used: 2, policy: { ...policy, maxProviderRequests: 5 },
        drive: async (budget, id) => {
          for (let i = 0; i < 2; i++) {
            const a = await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 10 });
            await budget.complete(a.requestId, { status: 200, stop: 'max_tokens', usage: { output_tokens: 10 }, completedToolCalls: 0 });
          }
        } },
    ];
    for (const c of cases) {
      const id = budgetIdentity();
      const store = S.createRequestBudgetStore({ identity: id, dataDir: budgetDir(t) });
      const budget = await createDurable.createDurableBudget({ identity: id, policy: c.policy, store, ...(c.carry ? { carry: c.carry } : {}) });
      await c.drive(budget, id);
      const refused = await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 10 });
      assert.equal(refused.accepted, false, c.name);
      assert.equal(refused.code, c.kind, c.name);
      const stops = journalOf(store).filter((r) => r.type === 'stop');
      assert.equal(stops.length, 1, `${c.name}: one stop record`);
      assert.deepEqual({ kind: stops[0].kind, unit: stops[0].unit, limit: stops[0].limit, used: stops[0].used, lease: stops[0].lease, leaseCeiling: stops[0].leaseCeiling },
        { kind: c.kind, unit: c.unit, limit: c.limit, used: c.used, lease: 1, leaseCeiling: 8 }, c.name);
      assert.equal(budget.snapshot().stop.kind, c.kind);
      assert.equal(budget.snapshot().terminalCode, c.kind);
      const lines = journalOf(store).length;
      assert.equal((await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 10 })).code, c.kind);
      assert.equal(journalOf(store).length, lines, `${c.name}: a later refusal appends nothing`);
      const replayed = await createDurable.createDurableBudget({ identity: id, policy: c.policy, store: S.createRequestBudgetStore({ identity: id, dataDir: path.dirname(path.dirname(store.filePath)) }) });
      assert.equal(replayed.snapshot().stop.kind, c.kind, `${c.name}: replay restores the stop`);
      assert.equal(replayed.snapshot().terminalCode, c.kind);
    }
  });

  S.it('the deadline timer decides worker_deadline_exceeded with no admit, and the frozen record does not drift', async (t) => {
    const id = budgetIdentity();
    const store = S.createRequestBudgetStore({ identity: id, dataDir: budgetDir(t) });
    const timers = fakeTimers();
    let clock = 5000;
    const budget = await createDurable.createDurableBudget({ identity: id, policy, store, now: () => clock, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    assert.equal(timers.calls.length, 1);
    assert.equal(timers.calls[0].ms, 60000);
    assert.equal(timers.calls[0].unrefd, true);
    clock += 60000;
    await timers.calls[0].fn();
    const stops = journalOf(store).filter((r) => r.type === 'stop');
    assert.equal(stops.length, 1);
    assert.deepEqual({ kind: stops[0].kind, unit: stops[0].unit, limit: stops[0].limit, used: stops[0].used }, { kind: 'worker_deadline_exceeded', unit: 'ms', limit: 60000, used: 60000 });
    const first = budget.snapshot().stop;
    clock += 90000;
    assert.deepEqual(budget.snapshot().stop, first, 'used stays frozen after time advances');
    assert.equal((await budget.admit({ ...id, endpoint: 'generation' })).code, 'worker_deadline_exceeded');
    assert.equal(journalOf(store).filter((r) => r.type === 'stop').length, 1);
  });

  S.it('the lazy admit deadline check takes the same journalled stop path', async (t) => {
    const id = budgetIdentity();
    const store = S.createRequestBudgetStore({ identity: id, dataDir: budgetDir(t) });
    let clock = 1000;
    const budget = await createDurable.createDurableBudget({ identity: id, policy, store, now: () => clock, setTimer: () => null });
    clock += 60001;
    assert.equal((await budget.admit({ ...id, endpoint: 'generation' })).code, 'worker_deadline_exceeded');
    assert.equal(journalOf(store).filter((r) => r.type === 'stop' && r.kind === 'worker_deadline_exceeded' && r.unit === 'ms').length, 1);
  });

  // ── The OS
  // awake clock, the absolute 24 h lifetime and the v4 timing envelope. Every case drives the
  // clock by injection -- no test sleeps, and none asserts a real elapsed time.
  S.registerWorkerBudgetAwakeClockCases({
    assert, BASELINE_POLICY: S.BASELINE_POLICY, createDurableBudget: createDurable.createDurableBudget, createRequestBudget: S.createRequestBudget, createRequestBudgetStore: S.createRequestBudgetStore, describe: S.describe,
    fakeTimers, fs, it: S.it, journalOf, path, policy, workerTokens: S.workerTokens, budgetDir,
  });

  S.it('completions with unknown usage release their reservation and are counted', () => {
    const budget = S.createRequestBudget({ identity, policy: { ...policy, maxProviderRequests: 10, maxOutputTokensTotal: 256000, maxOutputTokensPerRequest: 64000 }, setTimer: () => null });
    for (let i = 0; i < 4; i++) {
      const a = budget.admit({ ...identity, endpoint: 'generation', requestedMaxOutput: 64000, routeMaxOutput: 64000 });
      assert.equal(a.accepted, true);
      budget.complete(a.requestId, { status: 200 });
    }
    assert.equal(budget.snapshot().reservedOutputTokens, 0);
    assert.equal(budget.snapshot().unknownUsageRequests, 4);
    assert.equal(budget.admit({ ...identity, endpoint: 'generation', requestedMaxOutput: 64000, routeMaxOutput: 64000 }).accepted, true);
  });

  S.it('a journal shaped like the live one (40 admits, 36 known, 4 unknown) replays with no stop and nothing reserved', async (t) => {
    const id = budgetIdentity();
    const store = S.createRequestBudgetStore({ identity: id, dataDir: budgetDir(t) });
    const limits = { ...S.BASELINE_POLICY, maxProviderRequests: 80 };
    for (let n = 1; n <= 40; n++) await store.append({ type: 'admit', requestId: `1-${n}`, generation: 1, reservation: 64000, deadlineAt: 1000 + limits.deadlineMs, limits, at: 1000 });
    for (let n = 1; n <= 40; n++) {
      await store.append({ type: 'complete', requestId: `1-${n}`, generation: 1, at: 2000, status: 200, stop: n <= 36 ? 'end_turn' : 'unknown',
        outputTokens: n <= 36 ? 1000 : null, completedToolCalls: 0, visibleTextBytes: 5, streamIntegrity: n <= 36 ? 'complete' : 'unknown', durationMs: 10, outputCapSource: null });
    }
    const budget = S.createRequestBudget({ identity: id, policy: limits, store, records: await store.read(), now: () => 1000, setTimer: () => null });
    const snap = budget.snapshot();
    assert.equal(snap.terminalCode, '');
    assert.equal(snap.stop, null);
    assert.equal(snap.reservedOutputTokens, 0);
    assert.equal(snap.unknownUsageRequests, 4);
    assert.equal(snap.knownOutputTokens, 36000);
    assert.equal(snap.requestCount, 40);
  });

  S.it('leases step 2..8, scale requests/output/deadline (not the truncation cap), re-arm the timer, and replay to the same limits', async (t) => {
    const id = budgetIdentity();
    const dataDir = budgetDir(t);
    const store = S.createRequestBudgetStore({ identity: id, dataDir });
    const timers = fakeTimers();
    const budget = await createDurable.createDurableBudget({ identity: id, policy, store, now: () => 1000, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    assert.equal(budget.snapshot().lease, 1);
    for (const lease of [2, 3, 4, 5, 6, 7, 8]) {
      const result = await budget.renewLease({ generation: 1, lease });
      assert.equal(result.accepted, true);
      assert.equal(result.lease, lease);
      assert.equal(result.limits.maxProviderRequests, policy.maxProviderRequests * lease);
      assert.equal(result.limits.maxOutputTokensTotal, policy.maxOutputTokensTotal * lease);
      assert.equal(result.limits.deadlineMs, policy.deadlineMs * lease);
      assert.equal(result.limits.maxConsecutiveTruncationsNoAction, policy.maxConsecutiveTruncationsNoAction);
      assert.equal(result.limits.maxOutputTokensPerRequest, policy.maxOutputTokensPerRequest);
      assert.equal(timers.calls.at(-1).ms, policy.deadlineMs * lease, 'timer re-armed with the new delay');
      assert.equal(timers.calls.at(-2).cleared, true, 'the previous timer was cleared');
    }
    assert.deepEqual(await budget.renewLease({ generation: 1, lease: 9 }), { accepted: false, code: 'lease_ceiling' });
    assert.deepEqual(await budget.renewLease({ generation: 1, lease: 3 }), { accepted: false, code: 'lease_not_next' });
    assert.deepEqual(await budget.renewLease({ generation: 2, lease: 5 }), { accepted: false, code: 'lease_generation_mismatch' });
    const snap = budget.snapshot();
    assert.equal(snap.lease, 8);
    assert.equal(snap.leaseCeiling, 8);
    assert.equal(snap.limits.maxProviderRequests, 16);
    assert.deepEqual(snap.baseLimits, { ...policy, revision: 'exec-profile-v1' });
    assert.equal((await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 10 })).accepted, true);
    assert.deepEqual(journalOf(store).filter((r) => r.type === 'lease').map((r) => r.lease), [2, 3, 4, 5, 6, 7, 8]);

    const replayed = await createDurable.createDurableBudget({ identity: id, policy, store: S.createRequestBudgetStore({ identity: id, dataDir }), now: () => 1000, setTimer: () => null });
    assert.equal(replayed.snapshot().terminalCode, '');
    assert.equal(replayed.snapshot().lease, 8);
    assert.deepEqual(replayed.snapshot().limits, snap.limits);
    assert.equal(replayed.snapshot().requestCount, 1);
    assert.equal(replayed.snapshot().deadlineAt, snap.deadlineAt);
  });

  S.it('a renewal after a stop is budget_stopped, and the effective request limit scales', async (t) => {
    const id = budgetIdentity();
    const budget = await createDurable.createDurableBudget({ identity: id, policy, store: S.createRequestBudgetStore({ identity: id, dataDir: budgetDir(t) }), setTimer: () => null });
    // The second (last) admission is the generation's finalization and completes, so
    // the refusal below is the exhausted request budget rather than the in-flight-final guard.
    for (let i = 0; i < 2; i++) {
      const a = await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 10 });
      await budget.complete(a.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', usage: { output_tokens: 1 } });
    }
    assert.equal((await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 10 })).code, 'provider_request_budget');
    assert.deepEqual(await budget.renewLease({ generation: 1, lease: 2 }), { accepted: false, code: 'budget_stopped' });
    const open = S.createRequestBudget({ identity: id, policy, setTimer: () => null });
    assert.equal(open.renewLease({ generation: 1, lease: 2 }).accepted, true);
    for (let i = 0; i < 4; i++) {
      const a = open.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 10 });
      assert.equal(a.accepted, true);
      open.complete(a.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', usage: { output_tokens: 1 } });
    }
    assert.equal(open.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 10 }).code, 'provider_request_budget');
    assert.equal(open.snapshot().stop.limit, 4, 'the stop freezes the effective limit');
  });

  S.it('the faces\' stream_interrupted / invalid_response map to the journal vocabulary', async (t) => {
    const id = budgetIdentity();
    const store = S.createRequestBudgetStore({ identity: id, dataDir: budgetDir(t) });
    const budget = await createDurable.createDurableBudget({ identity: id, policy: { ...policy, maxProviderRequests: 5 }, store, setTimer: () => null });
    for (const raw of ['stream_interrupted', 'invalid_response']) {
      const a = await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 10 });
      await budget.complete(a.requestId, { status: 200, stop: 'end_turn', streamIntegrity: raw, usage: { output_tokens: 1 } });
    }
    assert.deepEqual(journalOf(store).filter((r) => r.type === 'complete').map((r) => r.streamIntegrity), ['incomplete', 'invalid']);
  });

  S.it('a 300-admit journal with leases replays through budgetSnapshotForWorker; a complete after terminal reads; an admit after terminal reads on', async (t) => {
    const dataDir = budgetDir(t);
    const previous = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = dataDir;
    S.workerTokens.resetTokens();
    t.after(() => { S.workerTokens.resetTokens(); if (previous === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = previous; });
    const id = budgetIdentity();
    const store = S.createRequestBudgetStore({ identity: id, dataDir });
    const limits = { ...S.BASELINE_POLICY };
    await store.append({ type: 'lease', generation: 1, lease: 2, at: 1 });
    const lines = [{ type: 'lease', generation: 1, lease: 3, at: 2 }];
    for (let n = 1; n <= 300; n++) lines.push({ type: 'admit', requestId: `1-${n}`, generation: 1, reservation: 10, deadlineAt: 1000 + limits.deadlineMs * 3, limits, at: 3 });
    fs.appendFileSync(store.filePath, lines.map((r) => JSON.stringify({ v: 1, ...r })).join('\n') + '\n');
    const snapshot = await S.workerTokens.budgetSnapshotForWorker(BUDGET_SESSION_ID, 1);
    assert.notEqual(snapshot.terminalCode, 'worker_budget_storage_error');
    assert.equal(snapshot.requestCount, 300);
    assert.equal(snapshot.lease, 3);
    assert.equal(snapshot.limits.maxProviderRequests, 384);

    const terminalStore = S.createRequestBudgetStore({ identity: id, dataDir: budgetDir(t) });
    await terminalStore.append({ type: 'admit', requestId: '1-1', generation: 1, reservation: 10, deadlineAt: 1000 + limits.deadlineMs, limits, at: 3 });
    await terminalStore.append(S.buildTerminalRecord({ generation: 1, at: 5, unit: 'request', status: 'failed' }));
    await terminalStore.append({ type: 'complete', requestId: '1-1', generation: 1, at: 6, status: 200, stop: 'end_turn', outputTokens: 1, completedToolCalls: 0, visibleTextBytes: 1, streamIntegrity: 'complete', durationMs: 1, outputCapSource: null });
    assert.deepEqual((await terminalStore.read()).map((r) => r.type), ['admit', 'terminal', 'complete']);
    await terminalStore.append({ type: 'admit', requestId: '1-2', generation: 1, reservation: 10, deadlineAt: 1000 + limits.deadlineMs, limits, at: 7 });
    // An admit after the terminal means that terminal was stamped too early (a CTM boot read
    // a surviving worker as lost), so it is dropped and the journal reads on -- the previous rule
    // refused the whole journal here as an invalid record.
    assert.deepEqual((await terminalStore.read()).map((r) => r.type), ['admit', 'complete', 'admit']);
  });

  // The budget GET answers 200 for a
  // journal-RECOVERED snapshot too (budgetSnapshotForWorker), so its status code alone cannot tell a live
  // credential from a tombstone. `live` is that discriminator; a new CTM's boot census keeps an adopted
  // worker only when it is true. 404 carries live:false rather than omitting the field.
  S.it('GET /_admin/workers/<id>/budget reports live:true for a live entry and live:false for a journal-only snapshot', async (t) => {
    const dataDir = budgetDir(t);
    const previous = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = dataDir;
    S.workerTokens.resetTokens();
    const adminSecret = 'budget-live-admin-secret';
    const server = await S.proxy.start({ port: 0, adminSecret });
    t.after(() => {
      server.close();
      S.workerTokens.resetTokens();
      if (previous === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = previous;
    });
    const get = (session, query = '') => S.testFetch(`http://127.0.0.1:${server.address().port}/_admin/workers/${session}/budget${query}`, {
      headers: { 'x-ctm-proxy-admin': adminSecret },
    });
    const id = budgetIdentity();
    const token = await S.workerTokens.mintWorkerToken({ ...id, aliases: [id.routeId], ttlMs: 60000, harness: 'claude-code', policy });

    // (1) a live entry: the unchanged budget body, plus live:true.
    const live = await get(BUDGET_SESSION_ID, '?generation=1');
    assert.equal(live.status, 200);
    const liveBody = await live.json();
    assert.equal(liveBody.budget.generation, 1);
    assert.equal(liveBody.live, true);

    // (2) an absent or unusable generation query is the any-generation question, answered from the same
    // live entry ("any live non-lead entry of this session").
    for (const query of ['', '?generation=x']) {
      const any = await get(BUDGET_SESSION_ID, query);
      assert.equal(any.status, 200, `query '${query}'`);
      assert.equal((await any.json()).live, true, `query '${query}'`);
    }

    // (3) the entry is gone and only its journal remains: a recovered snapshot is STILL a 200, which is
    // exactly why the reader needs `live` (the status code cannot tell the two apart).
    assert.equal((await S.workerTokens.stopWorkerBudget(BUDGET_SESSION_ID, { generation: 1, kind: 'worker_lead_stop', mode: 'now' })).accepted, true);
    S.workerTokens.revokeWorkerToken(token);
    const recovered = await get(BUDGET_SESSION_ID, '?generation=1');
    assert.equal(recovered.status, 200, 'a journal-only snapshot still answers 200');
    const recoveredBody = await recovered.json();
    assert.equal(recoveredBody.budget.generation, 1);
    assert.equal(recoveredBody.budget.stop.kind, 'worker_lead_stop');
    assert.equal(recoveredBody.live, false, 'no live entry stands behind the recovered snapshot');
    assert.equal((await (await get(BUDGET_SESSION_ID)).json()).live, false, 'and none in any-generation mode either');

    // (4) neither an entry nor a journal: the 404 names live:false too.
    const missing = await get('5e55e7bd-5e55-4b71-8877-fb4d067fd169', '?generation=1');
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: 'worker_budget_not_found', live: false });
  });

  S.it('POST /_admin/workers/<id>/budget/lease renews, refuses with 409, 404s an unknown worker, 400s a bad body', async (t) => {
    const dataDir = budgetDir(t);
    const previous = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = dataDir;
    S.workerTokens.resetTokens();
    const adminSecret = 'lease-admin-secret';
    const server = await S.proxy.start({ port: 0, adminSecret });
    t.after(() => {
      server.close();
      S.workerTokens.resetTokens();
      if (previous === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = previous;
    });
    const id = budgetIdentity();
    await S.workerTokens.mintWorkerToken({ ...id, aliases: [id.routeId], ttlMs: 60000, harness: 'claude-code', policy });
    const post = (session, body, raw) => S.testFetch(`http://127.0.0.1:${server.address().port}/_admin/workers/${session}/budget/lease`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-ctm-proxy-admin': adminSecret }, body: raw !== undefined ? raw : JSON.stringify(body),
    });
    const ok = await post(BUDGET_SESSION_ID, { generation: 1, lease: 2 });
    assert.equal(ok.status, 200);
    const okBody = await ok.json();
    assert.equal(okBody.accepted, true);
    assert.equal(okBody.lease, 2);
    assert.equal(okBody.limits.maxProviderRequests, policy.maxProviderRequests * 2);
    const again = await post(BUDGET_SESSION_ID, { generation: 1, lease: 2 });
    assert.equal(again.status, 409);
    assert.deepEqual(await again.json(), { accepted: false, code: 'lease_not_next' });
    assert.equal((await post('5e55e7bd-5e55-4b71-8877-fb4d067fd169', { generation: 1, lease: 2 })).status, 404);
    assert.equal((await post(BUDGET_SESSION_ID, { generation: 'x' })).status, 400);
    assert.equal((await post(BUDGET_SESSION_ID, null, 'not json')).status, 400);
    const snap = await S.workerTokens.budgetSnapshotForWorker(BUDGET_SESSION_ID, 1);
    assert.equal(snap.lease, 2);
    assert.deepEqual(await S.workerTokens.renewWorkerLease('5e55e7bd-5e55-4b71-8877-fb4d067fd169', { generation: 1, lease: 2 }), { accepted: false, code: 'worker_budget_not_found' });
    assert.equal(typeof S.proxySupervisor.renewWorkerLease, 'function');
  });

  S.it('revokeWorkerToken disposes the budget (clears its deadline timer)', () => {
    S.workerTokens.resetTokens();
    const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
    const handles = [], cleared = [];
    globalThis.setTimeout = (...args) => { const h = realSet(...args); handles.push(h); return h; };
    globalThis.clearTimeout = (h) => { cleared.push(h); return realClear(h); };
    let token;
    try {
      token = S.workerTokens.mintWorkerToken({ ...identity, aliases: [identity.routeId], ttlMs: 60000, harness: 'claude-code', policy });
    } finally {
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
    }
    const deadlineHandle = handles.find((h) => h && typeof h.unref === 'function');
    assert.ok(deadlineHandle, 'minting armed a deadline timer');
    assert.equal(S.workerTokens.revokeWorkerToken(token), true);
    assert.ok(cleared.includes(deadlineHandle), 'revoke cleared the timer');
    S.workerTokens.resetTokens();
  });

  S.it('readStopRecord returns the stop record, null for a missing file, skips a garbage line, and never throws', async (t) => {
    const dataDir = budgetDir(t);
    const id = budgetIdentity();
    assert.equal(await S.readStopRecord({ ctmSessionId: BUDGET_SESSION_ID, generation: 1, dataDir }), null);
    const store = S.createRequestBudgetStore({ identity: id, dataDir });
    const stop = { type: 'stop', generation: 1, kind: 'provider_output_budget', unit: 'output_token', limit: 10, used: 12, lease: 1, leaseCeiling: 4, unknownUsageRequests: 0, at: 9 };
    await store.append({ type: 'lease', generation: 1, lease: 2, at: 1 });
    fs.appendFileSync(store.filePath, 'this is not json\n');
    await store.append(stop);
    const found = await S.readStopRecord({ ctmSessionId: BUDGET_SESSION_ID, generation: 1, dataDir });
    assert.equal(found.kind, 'provider_output_budget');
    assert.equal(found.used, 12);
    assert.equal(await S.readStopRecord({ ctmSessionId: BUDGET_SESSION_ID, generation: 2, dataDir }), null);
    assert.equal(await S.readStopRecord({ ctmSessionId: 'not-a-uuid', generation: 1, dataDir }), null);
    const warns = [];
    const realWarn = console.warn;
    console.warn = (...args) => warns.push(args.join(' '));
    try {
      const badDir = budgetDir(t);
      fs.mkdirSync(path.join(badDir, 'worker-request-budgets', `${BUDGET_SESSION_ID}.1.jsonl`), { recursive: true });
      assert.equal(await S.readStopRecord({ ctmSessionId: BUDGET_SESSION_ID, generation: 1, dataDir: badDir }), null);
    } finally { console.warn = realWarn; }
    assert.deepEqual(warns, ['[request-budget-store] stop record unreadable (EISDIR)']);
  });

  S.it('load meta-test: 200 concurrent admit/complete pairs from 4 requester groups with a carry-in, racing lease renewals, leave one requested stop, nothing reserved, and a faithful replay', async (t) => {
    const dataDir = budgetDir(t);
    const id = budgetIdentity();
    const loadPolicy = { ...policy, maxProviderRequests: 100, maxOutputTokensTotal: 10_000_000, maxOutputTokensPerRequest: 1000, deadlineMs: 600000 };
    const store = S.createRequestBudgetStore({ identity: id, dataDir });
    const timers = fakeTimers();
    // The budget mints with a carry-in {priorRequests:40, leaseCeiling:6}, so
    // admission compares task totals: at most base x finalLease - 40 requests may be admitted.
    const budget = await createDurable.createDurableBudget({ identity: id, policy: loadPolicy, store, now: () => 1000, setTimer: timers.setTimer, clearTimer: timers.clearTimer,
      carry: { priorRequests: 40, priorOutputTokens: 0, startLease: 1, leaseCeiling: 6 } });
    let seed = 7;
    const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const pair = async (n) => {
      const a = await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 1000 });
      if (!a.accepted) return;
      // A midway deadline tick: at carry 40 of base 100, at most 60 admit at lease 1, so the tick
      // rides inside the admitted range instead of after it. A timer callback is only a HINT to
      // re-evaluate the clocks -- the injected clock has not advanced, so this one observes the same
      // active allowance, decides nothing and re-arms. It is never expiry evidence by itself.
      if (n === 50) await timers.calls.at(-1).fn();
      await budget.complete(a.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', visibleTextBytes: 3, ...(rand() < 0.5 ? { usage: { output_tokens: Math.floor(rand() * 500) } } : {}) });
    };
    // 4 requester groups of 50 admits each, all racing; each group fires its 50 with Promise.all.
    const groups = Array.from({ length: 4 }, (_, g) => Promise.all(Array.from({ length: 50 }, (_, i) => pair(g * 50 + i))));
    await Promise.all([
      budget.renewLease({ generation: 1, lease: 2 }),
      budget.renewLease({ generation: 1, lease: 2 }),
      budget.renewLease({ generation: 1, lease: 3 }),
      ...groups,
    ]);
    // The admits that ran past this generation's ONE finalizing request were refused by
    // the in-flight-final guard, which deliberately records NO stop (the admitted final response must
    // survive them). So the generation's durable stop has to be REQUESTED, once that final request has
    // completed: with its reservation released and the task's carried request total spent, this
    // terminal refusal is the one durable record -- the tick above never was one.
    const terminal = await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 1000 });
    assert.deepEqual(terminal, { accepted: false, code: 'provider_request_budget' },
      'the requested terminal refusal names the task request budget (carry arithmetic), not the in-flight final guard');
    const live = budget.snapshot();
    assert.equal(live.reservedOutputTokens, 0);
    assert.ok(live.lease >= 1 && live.lease <= 6, 'the lease stays within the task ceiling of 6');
    // The admitted count never exceeds base x finalLease - 40 (task totals bound admission).
    assert.ok(live.requestCount <= loadPolicy.maxProviderRequests * live.lease - 40,
      `admitted ${live.requestCount} must be <= base ${loadPolicy.maxProviderRequests} x lease ${live.lease} - 40`);
    assert.equal(live.taskRequests, 40 + live.requestCount, 'the task total is prior + this generation');
    assert.equal(journalOf(store).filter((r) => r.type === 'stop').length, 1);
    assert.ok(['worker_deadline_exceeded', 'provider_request_budget'].includes(live.stop.kind),
      `the one stop is the deadline or the task request budget, got ${live.stop.kind}`);
    const replayed = await createDurable.createDurableBudget({ identity: id, policy: loadPolicy, store: S.createRequestBudgetStore({ identity: id, dataDir }), now: () => 1000, setTimer: () => null,
      carry: { priorRequests: 40, priorOutputTokens: 0, startLease: 1, leaseCeiling: 6 } });
    assert.deepEqual(replayed.snapshot(), live);
  });

  // ── Spend (this brief): every completed request is priced for display, never enforced ──
  const { effectiveRates, priceUsage } = require('@memda/shared/model-pricing');
  const glmRates = effectiveRates({ modelId: 'glm-5-3' });
  const BUDGET_USAGE = { input_tokens: 1000, cache_read_input_tokens: 600, cache_creation_input_tokens: 100, output_tokens: 50 };

  S.it('spend: a priced completion journals costUsd equal to priceUsage, plus its token counts and basis', async (t) => {
    assert.ok(glmRates, 'glm-5-3 must resolve rates');
    const dataDir = budgetDir(t);
    const id = budgetIdentity();
    const store = S.createRequestBudgetStore({ identity: id, dataDir });
    const budget = await createDurable.createDurableBudget({ identity: id, policy, store, rates: glmRates });
    const admission = await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 1000, routeMaxOutput: 1000 });
    await budget.complete(admission.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', visibleTextBytes: 10, usage: BUDGET_USAGE });
    const completed = journalOf(store).find((r) => r.type === 'complete');
    assert.equal(completed.pricingBasis, 'list_price_fallback');
    assert.equal(completed.inputTokens, 1000);
    assert.equal(completed.cacheReadTokens, 600);
    assert.equal(completed.cacheWriteTokens, 100);
    const expected = priceUsage(BUDGET_USAGE, glmRates).costUsd;
    assert.equal(completed.costUsd, expected);
    const snap = budget.snapshot();
    assert.deepEqual(snap.spend, { usd: Math.round(expected * 1e6) / 1e6, pricedRequests: 1, unpricedRequests: 0 });
    assert.equal(snap.pricingBasis, 'list_price_fallback');
  });

  S.it('spend: an unpriced budget journals costUsd null / pricingBasis unpriced, never 0', async (t) => {
    const dataDir = budgetDir(t);
    const id = budgetIdentity();
    const store = S.createRequestBudgetStore({ identity: id, dataDir });
    const budget = await createDurable.createDurableBudget({ identity: id, policy, store, rates: null });
    const admission = await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 1000, routeMaxOutput: 1000 });
    await budget.complete(admission.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', visibleTextBytes: 10, usage: BUDGET_USAGE });
    const completed = journalOf(store).find((r) => r.type === 'complete');
    assert.equal(completed.costUsd, null);
    assert.notEqual(completed.costUsd, 0);
    assert.equal(completed.pricingBasis, 'unpriced');
    assert.deepEqual(budget.snapshot().spend, { usd: null, pricedRequests: 0, unpricedRequests: 1 });
    assert.equal(budget.snapshot().pricingBasis, 'unpriced');
  });

  S.it('spend: a completion with no output_tokens journals pricingBasis usage_unknown', async (t) => {
    const dataDir = budgetDir(t);
    const id = budgetIdentity();
    const store = S.createRequestBudgetStore({ identity: id, dataDir });
    const budget = await createDurable.createDurableBudget({ identity: id, policy, store, rates: glmRates });
    const admission = await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 1000, routeMaxOutput: 1000 });
    await budget.complete(admission.requestId, { status: 200, stop: 'unknown', streamIntegrity: 'incomplete' });
    const completed = journalOf(store).find((r) => r.type === 'complete');
    assert.equal(completed.outputTokens, null);
    assert.equal(completed.costUsd, null);
    assert.equal(completed.pricingBasis, 'usage_unknown');
    assert.deepEqual(budget.snapshot().spend, { usd: null, pricedRequests: 0, unpricedRequests: 1 });
  });

  S.it('spend: snapshot.spend sums across requests and rebuilds after a restore from journal records', async (t) => {
    const dataDir = budgetDir(t);
    const id = budgetIdentity();
    const store = S.createRequestBudgetStore({ identity: id, dataDir });
    const budget = await createDurable.createDurableBudget({ identity: id, policy: { ...policy, maxProviderRequests: 6 }, store, rates: glmRates });
    const expectedTotal = priceUsage(BUDGET_USAGE, glmRates).costUsd * 2 + priceUsage({ ...BUDGET_USAGE, output_tokens: 7 }, glmRates).costUsd;
    for (const usage of [BUDGET_USAGE, BUDGET_USAGE, { ...BUDGET_USAGE, output_tokens: 7 }]) {
      const admission = await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 1000, routeMaxOutput: 1000 });
      await budget.complete(admission.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', visibleTextBytes: 10, usage });
    }
    const admission = await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 1000, routeMaxOutput: 1000 });
    await budget.complete(admission.requestId, { status: 200, stop: 'unknown', streamIntegrity: 'incomplete' }); // usage_unknown joins unpriced
    const live = budget.snapshot();
    assert.deepEqual(live.spend, { usd: Math.round(expectedTotal * 1e6) / 1e6, pricedRequests: 3, unpricedRequests: 1 });
    const restored = await createDurable.createDurableBudget({ identity: id, policy: { ...policy, maxProviderRequests: 6 }, store: S.createRequestBudgetStore({ identity: id, dataDir }), rates: glmRates, setTimer: () => null });
    assert.deepEqual(restored.snapshot().spend, live.spend);
    assert.equal(restored.snapshot().pricingBasis, 'list_price_fallback');
  });

  S.it('spend: the journal round-trips the new pricing fields (store validation accepts them)', async (t) => {
    const dataDir = budgetDir(t);
    const id = budgetIdentity();
    const store = S.createRequestBudgetStore({ identity: id, dataDir });
    const budget = await createDurable.createDurableBudget({ identity: id, policy, store, rates: glmRates });
    const admission = await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 1000, routeMaxOutput: 1000 });
    await budget.complete(admission.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', visibleTextBytes: 10, usage: BUDGET_USAGE });
    const records = await S.createRequestBudgetStore({ identity: id, dataDir }).read();
    const completed = records.find((r) => r.type === 'complete');
    assert.ok(completed.costUsd !== null && completed.costUsd > 0);
    assert.ok(['model_registry', 'list_price_fallback'].includes(completed.pricingBasis));
  });

  S.it('spend: mintWorkerToken resolves rates from the route pricing and an unpriced route model stays unpriced', async (t) => {
    const dataDir = budgetDir(t);
    S.modelRoutes.setRoutes([{
      id: 'priced-route', type: 'openai-compatible', base_url: 'https://provider.example/v1',
      headers: {}, upstream_apis: ['openai-chat'], reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
      pricing: { 'glm-5-3': glmRates },
    }]);
    t.after(() => S.modelRoutes.resetRoutes());
    const mintId = { ctmSessionId: '5e556462-5e55-450f-890c-118d9d25a8af', generation: 1, modelId: 'glm-5-3', routeId: 'priced-route', harness: 'claude-code', policyRevision: 'exec-profile-v1' };
    const token = await S.workerTokens.mintWorkerToken({
      ctmSessionId: mintId.ctmSessionId, aliases: ['priced-route'], ttlMs: 60000,
      generation: mintId.generation, modelId: mintId.modelId, routeId: mintId.routeId, harness: mintId.harness, policyRevision: mintId.policyRevision, policy,
    });
    const budget = S.workerTokens.budgetSnapshot(token);
    assert.ok(budget, 'priced route mints a budget');
    const admission = await S.workerTokens.admitRequest(token, { ...mintId, endpoint: 'generation', requestedMaxOutput: 100, routeMaxOutput: 100 });
    assert.equal(admission.accepted, true);
    await S.workerTokens.completeRequest(token, admission.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', visibleTextBytes: 5, usage: BUDGET_USAGE });
    const snap = S.workerTokens.budgetSnapshot(token);
    assert.equal(snap.spend.pricedRequests, 1);
    assert.equal(snap.spend.usd, Math.round(priceUsage(BUDGET_USAGE, glmRates).costUsd * 1e6) / 1e6);
    assert.equal(snap.pricingBasis, 'list_price_fallback');
    // An unpriced route model (no pricing entry) mints a budget that never invents a cost.
    const unpricedId = { ...mintId, generation: 2, modelId: 'totally-unknown-model' };
    const unpricedToken = await S.workerTokens.mintWorkerToken({
      ctmSessionId: unpricedId.ctmSessionId, aliases: ['priced-route'], ttlMs: 60000,
      generation: unpricedId.generation, modelId: unpricedId.modelId, routeId: unpricedId.routeId, harness: unpricedId.harness, policyRevision: unpricedId.policyRevision, policy,
    });
    const admission2 = await S.workerTokens.admitRequest(unpricedToken, { ...unpricedId, endpoint: 'generation', requestedMaxOutput: 100, routeMaxOutput: 100 });
    assert.equal(admission2.accepted, true);
    await S.workerTokens.completeRequest(unpricedToken, admission2.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', visibleTextBytes: 5, usage: BUDGET_USAGE });
    const snap2 = S.workerTokens.budgetSnapshot(unpricedToken);
    assert.deepEqual(snap2.spend, { usd: null, pricedRequests: 0, unpricedRequests: 1 });
    S.workerTokens.resetTokens();
  });

  // ── The task-scoped carry-in — counts and lease cover the whole task, not one generation ──
  const LEDGER_SESSION_ID = '5e554109-5e55-4463-8643-c5b8aacd1d08';
  const ledgerIdentity = (generation = 1) => ({ ...identity, ctmSessionId: LEDGER_SESSION_ID, generation });
  const ledgerDir = (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-ledger-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  };

  S.it('a carry-in of 300 prior requests with base 324 admits exactly 24, then refuses with a v2 stop record of used:324', async (t) => {
    const dataDir = ledgerDir(t);
    const id = ledgerIdentity();
    const store = S.createRequestBudgetStore({ identity: id, dataDir });
    const carryPolicy = { ...policy, maxProviderRequests: 324, maxOutputTokensTotal: 10_000_000, maxOutputTokensPerRequest: 1000 };
    const budget = await createDurable.createDurableBudget({ identity: id, policy: carryPolicy, store, carry: { priorRequests: 300, startLease: 1 } });
    for (let n = 1; n <= 24; n++) {
      const admission = await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 1000 });
      assert.equal(admission.accepted, true, `request ${n} of this generation is admitted (300 + ${n} <= 324)`);
      await budget.complete(admission.requestId, { status: 200, stop: 'end_turn', usage: { output_tokens: 1 } });
    }
    const refused = await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 1000 });
    assert.deepEqual(refused, { accepted: false, code: 'provider_request_budget' });
    const stops = journalOf(store).filter((r) => r.type === 'stop');
    assert.equal(stops.length, 1);
    assert.deepEqual({ v: stops[0].v, kind: stops[0].kind, used: stops[0].used, limit: stops[0].limit, lease: stops[0].lease, leaseCeiling: stops[0].leaseCeiling },
      { v: 4, kind: 'provider_request_budget', used: 324, limit: 324, lease: 1, leaseCeiling: 8 }); // A stop carries the timing envelope, so it is v4
    const snap = budget.snapshot();
    assert.equal(snap.priorRequests, 300);
    assert.equal(snap.taskRequests, 324);
    assert.equal(snap.requestCount, 24, 'requestCount stays generation-scoped');
    assert.equal(snap.leaseCeiling, 8);
  });

  S.it('output analogue: priorOutputTokens leaves only the remainder for this generation, and the stop states the task total', () => {
    const id = ledgerIdentity();
    const outputPolicy = { ...policy, maxProviderRequests: 10, maxOutputTokensTotal: 1000, maxOutputTokensPerRequest: 1000 };
    const budget = S.createRequestBudget({ identity: id, policy: outputPolicy, carry: { priorOutputTokens: 600 } });
    assert.equal(budget.snapshot().priorOutputTokens, 600);
    assert.equal(budget.snapshot().taskOutputTokens, 600);
    // Of the 400 tokens this generation may still spend, the 100-token final reserve is
    // held back from a normal admission and then spent by the ONE finalizing admission, which is how
    // the generation really reaches the hard exhaustion below.
    const first = budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 1000 });
    assert.equal(first.maxOutputTokens, 300, 'a normal admission is capped at the task remainder (400) minus the 100-token final reserve');
    budget.complete(first.requestId, { status: 200, stop: 'end_turn', usage: { output_tokens: 300 } });
    const last = budget.admit({ ...id, endpoint: 'generation' });
    assert.equal(last.phase, 'finalizing', 'the remaining 100 tokens are exactly the final reserve');
    assert.equal(last.maxOutputTokens, 100);
    budget.complete(last.requestId, { status: 200, stop: 'end_turn', usage: { output_tokens: 100 } });
    assert.deepEqual(budget.admit({ ...id, endpoint: 'generation' }), { accepted: false, code: 'provider_output_budget' });
    assert.equal(budget.snapshot().stop.used, 1000, 'the stop used is the task total');
    assert.equal(budget.snapshot().stop.limit, 1000);
    assert.equal(budget.snapshot().taskOutputTokens, 1000);
  });

  S.it('a carry-in ceiling of 6 lets renewals reach 6, refuses 7, and normalizeCarry rejects the bad carries', async (t) => {
    const dataDir = ledgerDir(t);
    const id = ledgerIdentity();
    const store = S.createRequestBudgetStore({ identity: id, dataDir });
    const budget = await createDurable.createDurableBudget({ identity: id, policy, store, carry: { leaseCeiling: 6, startLease: 1 } });
    for (const lease of [2, 3, 4, 5, 6]) {
      assert.deepEqual(await budget.renewLease({ generation: 1, lease }), { accepted: true, lease, limits: budget.snapshot().limits });
    }
    assert.deepEqual(await budget.renewLease({ generation: 1, lease: 7 }), { accepted: false, code: 'lease_ceiling' });
    assert.equal(budget.snapshot().leaseCeiling, 6);
    assert.equal(budget.snapshot().lease, 6);
    assert.deepEqual(journalOf(store).filter((r) => r.type === 'lease').map((r) => r.lease), [2, 3, 4, 5, 6]);
    for (const bad of [
      { leaseCeiling: 13 }, { leaseCeiling: 3 }, { startLease: 0 }, { startLease: 7, leaseCeiling: 6 }, { priorRequests: -1 },
    ]) {
      assert.throws(() => S.normalizeCarry(bad), TypeError, `normalizeCarry rejects ${JSON.stringify(bad)}`);
    }
    assert.equal(S.TASK_LEASE_CEILING_MAX, 12);
    assert.equal(S.LEASE_CEILING, 8);
    assert.equal(S.LEGACY_LEASE_CEILING, 4);
    assert.throws(() => S.createRequestBudget({ identity: id, policy, carry: { leaseCeiling: 13 } }), TypeError);
    assert.deepEqual(S.normalizeCarry(), { priorRequests: 0, priorOutputTokens: 0, startLease: 1, leaseCeiling: 8 });
    assert.deepEqual(S.normalizeCarry({ priorRequests: 5 }), { priorRequests: 5, priorOutputTokens: 0, startLease: 1, leaseCeiling: 8 });
  });

  S.registerWorkerBudgetTaskLedgerCases({
    assert, BASELINE_POLICY: S.BASELINE_POLICY, buildTerminalRecord: S.buildTerminalRecord, carryFromLimits: S.carryFromLimits, createDurableBudget: createDurable.createDurableBudget, createRequestBudget: S.createRequestBudget,
    createRequestBudgetStore: S.createRequestBudgetStore, fs, glmRates, identity, it: S.it, journalOf, path, policy, proxySupervisor: S.proxySupervisor,
    readTaskLedger: S.readTaskLedger, workerTokens: S.workerTokens, BUDGET_USAGE, LEDGER_SESSION_ID, ledgerDir, ledgerIdentity,
  });

  registerObservedConsumptionCases({
    S, assert, createDurable, fs, journalOf, path, policy, LEDGER_SESSION_ID, ledgerDir, ledgerIdentity,
  });

  // ── Lead stop ──
  S.it('stopNow journals one worker_lead_stop record; the next admit is refused with that kind; renewLease is budget_stopped', async (t) => {
    const id = budgetIdentity();
    const dataDir = budgetDir(t);
    const store = S.createRequestBudgetStore({ identity: id, dataDir });
    const budget = await createDurable.createDurableBudget({ identity: id, policy, store, now: () => 1000, setTimer: () => null });
    const stopped = await budget.stopNow({ mode: 'after_turn', reason: 'off scope', requestedBy: 'lead-1' });
    assert.equal(stopped.accepted, true);
    assert.equal(stopped.stop.kind, 'worker_lead_stop');
    assert.equal(stopped.stop.unit, 'lead');
    assert.equal(stopped.stop.mode, 'after_turn');
    assert.equal(stopped.stop.reason, 'off scope');
    assert.equal(stopped.stop.requestedBy, 'lead-1');
    assert.deepEqual(await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 10 }), { accepted: false, code: 'worker_lead_stop' });
    assert.deepEqual(await budget.renewLease({ generation: 1, lease: 2 }), { accepted: false, code: 'budget_stopped' });
    const again = await budget.stopNow({ mode: 'now' });
    assert.equal(again.accepted, false);
    assert.equal(again.code, 'budget_stopped');
    assert.equal(again.stop.mode, 'after_turn', 'the existing record is returned, never replaced');
    assert.equal(journalOf(store).filter((r) => r.type === 'stop').length, 1);
    const replayed = await createDurable.createDurableBudget({ identity: id, policy, store: S.createRequestBudgetStore({ identity: id, dataDir }), now: () => 1000, setTimer: () => null });
    assert.equal(replayed.snapshot().stop.kind, 'worker_lead_stop');
    assert.equal(replayed.snapshot().stop.requestedBy, 'lead-1');
  });

  S.it('meta-test: 50 concurrent stopNow calls leave exactly one stop record in the journal', async (t) => {
    const id = budgetIdentity();
    const store = S.createRequestBudgetStore({ identity: id, dataDir: budgetDir(t) });
    const budget = await createDurable.createDurableBudget({ identity: id, policy, store, now: () => 1000, setTimer: () => null });
    const results = await Promise.all(Array.from({ length: 50 }, (_, i) => budget.stopNow({ mode: 'now', reason: `r${i}`, requestedBy: 'lead' })));
    assert.equal(results.filter((r) => r.accepted).length, 1);
    assert.equal(journalOf(store).filter((r) => r.type === 'stop').length, 1);
    assert.equal(new Set(results.map((r) => r.stop.reason)).size, 1, 'every caller sees the same record');
  });

  S.it('stopNow without a store stops in memory, idempotently, and bounds the reason to 512 chars', () => {
    const budget = S.createRequestBudget({ identity: budgetIdentity(), policy, setTimer: () => null });
    const first = budget.stopNow({ reason: 'x'.repeat(600) });
    assert.equal(first.accepted, true);
    assert.equal(first.stop.reason.length, 512);
    assert.equal(budget.stopNow({}).accepted, false);
    assert.equal(budget.snapshot().terminalCode, 'worker_lead_stop');
  });

  S.it('a journaled lead stop with oversized optional fields is invalid', async (t) => {
    const id = budgetIdentity();
    const store = S.createRequestBudgetStore({ identity: id, dataDir: budgetDir(t) });
    const budget = await createDurable.createDurableBudget({ identity: id, policy, store, now: () => 1000, setTimer: () => null });
    await budget.stopNow({ reason: 'ok' });
    const record = journalOf(store).find((r) => r.type === 'stop');
    await store.append({ ...record, reason: 'y'.repeat(513) });
    await assert.rejects(() => store.read(), /invalid record/);
  });

  S.it('POST /_admin/workers/<id>/budget/stop 200s, 409s a second stop, 404s an unknown worker, 400s a bad body', async (t) => {
    const dataDir = budgetDir(t);
    const previous = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = dataDir;
    S.workerTokens.resetTokens();
    const adminSecret = 'stop-admin-secret';
    const server = await S.proxy.start({ port: 0, adminSecret });
    t.after(() => {
      server.close();
      S.workerTokens.resetTokens();
      if (previous === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = previous;
    });
    const id = budgetIdentity();
    await S.workerTokens.mintWorkerToken({ ...id, aliases: [id.routeId], ttlMs: 60000, harness: 'claude-code', policy });
    const post = (session, body, raw) => S.testFetch(`http://127.0.0.1:${server.address().port}/_admin/workers/${session}/budget/stop`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-ctm-proxy-admin': adminSecret }, body: raw !== undefined ? raw : JSON.stringify(body),
    });
    const ok = await post(BUDGET_SESSION_ID, { generation: 1, kind: 'worker_lead_stop', mode: 'now', reason: 'why', requestedBy: 'lead-1' });
    assert.equal(ok.status, 200);
    const okBody = await ok.json();
    assert.equal(okBody.accepted, true);
    assert.equal(okBody.stop.kind, 'worker_lead_stop');
    assert.equal(okBody.stop.requestedBy, 'lead-1');
    const again = await post(BUDGET_SESSION_ID, { generation: 1, mode: 'after_turn' });
    assert.equal(again.status, 409);
    const againBody = await again.json();
    assert.equal(againBody.code, 'budget_stopped');
    assert.equal(againBody.stop.mode, 'now');
    assert.equal((await post('5e55e7bd-5e55-4b71-8877-fb4d067fd169', { generation: 1 })).status, 404);
    assert.equal((await post(BUDGET_SESSION_ID, { generation: 'x' })).status, 400);
    assert.equal((await post(BUDGET_SESSION_ID, { generation: 1, mode: 'later' })).status, 400);
    assert.equal((await post(BUDGET_SESSION_ID, null, 'not json')).status, 400);
    const snap = await S.workerTokens.budgetSnapshotForWorker(BUDGET_SESSION_ID, 1);
    assert.equal(snap.stop.kind, 'worker_lead_stop');
    assert.deepEqual(await S.workerTokens.stopWorkerBudget('5e55e7bd-5e55-4b71-8877-fb4d067fd169', { generation: 1 }), { accepted: false, code: 'worker_budget_not_found' });
    assert.equal(typeof S.proxySupervisor.stopWorkerBudget, 'function');
  });
});