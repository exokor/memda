'use strict';
// Worker lease auto-grant.
//
// A task grows on progress alone to LEASE_CEILING (8) leases -- 1,024 base requests
// instead of 512 -- and asks the owner nothing below that; a resume LIFTS an old ceiling-4 task
// to the new default rather than refusing it.
// LEGACY_LEASE_CEILING (4) is the oldest persisted ceiling; TASK_LEASE_CEILING_MAX (12)
// is the hard emergency cap a resume may only approach through the user's explicit extra_leases.
// The ceiling refusal is plain language and carries what the task cost (spend_usd).
//
// The resume fixtures below write REAL generation journals with the REAL store in a temp dataDir
// and drive the REAL resume path (lib/session-create/worker-continuation.js), so the ledger read,
// the ceiling arithmetic and the refusal body are all the production ones.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  BASELINE_POLICY, LEGACY_LEASE_CEILING, LEASE_CEILING, TASK_LEASE_CEILING_MAX,
  createRequestBudget, normalizeCarry,
} = require('../lib/model-proxy/request-budget');
const { createRequestBudgetStore, buildTerminalRecord, readTaskLedger, validRecord } = require('../lib/model-proxy/request-budget-store');
const { createWorkerContinuation } = require('../lib/session-create/worker-continuation');
const { classifyFailure, nextStepFor } = require('../lib/worker-failure-classify');

// The fixtures' proxy budget: 128 provider requests per lease, so the DEFAULT task ceiling of 8
// leases is 1,024 requests (the number this change doubles), and the emergency cap of 12 is 1,536.
const BASE_REQUESTS = 128;
const BASE_OUTPUT_TOKENS = 100000;
const policy = { ...BASELINE_POLICY, maxProviderRequests: BASE_REQUESTS, maxOutputTokensTotal: BASE_OUTPUT_TOKENS, maxOutputTokensPerRequest: 32000 };
const limitsFor = (leaseCeiling) => ({
  revision: 'exec-profile-v1', maxProviderRequests: BASE_REQUESTS, maxOutputTokensTotal: BASE_OUTPUT_TOKENS,
  maxOutputTokensPerRequest: 32000, maxConsecutiveTruncationsNoAction: 2, deadlineMs: 1800000,
  priorRequests: 0, priorOutputTokens: 0, startLease: 1, leaseCeiling,
});

// ── the constants ────────────────────────────────────────────────────────────────────────────────

test('the lease constants are 4 (legacy journal), 8 (task default) and 12 (hard cap)', () => {
  assert.equal(LEGACY_LEASE_CEILING, 4, 'the oldest valid persisted ceiling a v1 journal can carry');
  assert.equal(LEASE_CEILING, 8, 'the task default: 8 leases of progress with no ask');
  assert.equal(TASK_LEASE_CEILING_MAX, 12, 'the hard emergency cap');
  assert.equal(LEASE_CEILING + 4, TASK_LEASE_CEILING_MAX, 'the default plus the largest extra_leases lands exactly on the cap');
  assert.equal(LEASE_CEILING * BASE_REQUESTS, 1024, '8 leases of the 128-request base is 1,024 requests, never 512');
  // A default carry mints at the new default, not the legacy ceiling.
  assert.deepEqual(normalizeCarry(), { priorRequests: 0, priorOutputTokens: 0, startLease: 1, leaseCeiling: 8 });
});

// ── the journal vocabulary (v1 vs v2+) ───────────────────────────────────────────────────────────

test('a v1 stop keeps ceiling 4; a v2 stop accepts 5 and 12, refuses 3 and 13; a lease record accepts 12 and refuses 13', () => {
  const identity = { ctmSessionId: crypto.randomUUID(), generation: 1 };
  const stop = (over) => ({
    v: 2, type: 'stop', generation: 1, kind: 'provider_request_budget', unit: 'request',
    limit: 128, used: 128, lease: 1, leaseCeiling: 8, unknownUsageRequests: 0, at: 1, ...over,
  });
  // The legacy shape still reads: exactly 4, lease 1..4.
  assert.equal(validRecord(stop({ v: 1, leaseCeiling: 4, lease: 4 }), identity), true, 'a v1 ceiling-4 stop still validates');
  assert.equal(validRecord(stop({ v: 1, leaseCeiling: 5 }), identity), false, 'a v1 stop may not claim a ceiling above 4');
  assert.equal(validRecord(stop({ v: 1, leaseCeiling: 4, lease: 5 }), identity), false, 'a v1 stop may not claim a lease above its ceiling');
  // The v2 shape spans the whole legal band, top included.
  assert.equal(validRecord(stop({ leaseCeiling: 4 }), identity), true);
  assert.equal(validRecord(stop({ leaseCeiling: 5 }), identity), true, 'a task mid-climb journals its current ceiling');
  assert.equal(validRecord(stop({ leaseCeiling: 12, lease: 12 }), identity), true, 'the hard cap is a legal ceiling');
  assert.equal(validRecord(stop({ leaseCeiling: 13 }), identity), false, 'nothing above the hard cap validates');
  assert.equal(validRecord(stop({ leaseCeiling: 3 }), identity), false, 'nothing below the legacy ceiling validates');
  // Lease records carry no ceiling of their own; the same hard cap bounds them.
  const lease = (over) => ({ v: 2, type: 'lease', generation: 1, lease: 2, at: 1, ...over });
  assert.equal(validRecord(lease({}), identity), true);
  assert.equal(validRecord(lease({ lease: 12 }), identity), true, 'lease 12 is the highest renewal the store keeps');
  assert.equal(validRecord(lease({ lease: 13 }), identity), false);
  assert.equal(validRecord(lease({ lease: 1 }), identity), false, 'a lease record below 2 is not a renewal');
});

// ── the resume fixtures ──────────────────────────────────────────────────────────────────────

// One generation journal, written with the production store: a v4 admit carrying the task carry,
// the renewals it reached, an optional priced completion (so the task ledger has a spend) and the
// terminal record.
async function writeGenerationJournal(dataDir, ctmSessionId, generation, { requests, outputTokens, endLease, leaseCeiling, terminalStatus = 'report_ready', failureClass = '', costUsd = undefined }) {
  const store = createRequestBudgetStore({ identity: { ctmSessionId, generation }, dataDir });
  const limits = { ...limitsFor(leaseCeiling), startLease: endLease };
  await store.append({ type: 'admit', requestId: `${generation}-1`, generation, reservation: 10, deadlineAt: Date.now() + limits.deadlineMs, limits, at: 1000 + generation });
  if (endLease >= 2) await store.append({ type: 'lease', generation, lease: endLease, at: 1001 + generation });
  if (costUsd !== undefined) {
    // The store's own writer always journals the three token counts beside a price (an omitted
    // field would mean "this journal predates pricing", which is a different record).
    await store.append({
      type: 'complete', requestId: `${generation}-1`, generation, at: 1500 + generation, status: 200, stop: 'end_turn',
      outputTokens: 1, completedToolCalls: 0, visibleTextBytes: 1, streamIntegrity: 'complete', durationMs: 1,
      outputCapSource: null, inputTokens: null, cacheReadTokens: null, cacheWriteTokens: null,
      costUsd, pricingBasis: 'model_registry',
    });
  }
  return store.append(buildTerminalRecord({ generation, at: 2000 + generation, unit: 'request', providerRequests: requests, outputTokens, status: terminalStatus, failureClass }));
}

// A proxied continuation over that dataDir: the recipe is a real proxied recipe (requestPolicy),
// the caller is the live lead, and the mint's carry is captured so a test can read the ceiling the
// resume actually minted.
async function resumeFixture(t, { journals = [], workerProfile, reviewShellFor } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-auto-'));
  t.after(() => { if (session && session._progressGuard) session._progressGuard.stop(); });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const id = crypto.randomUUID();
  const transcript = path.join(dir, 'provider.jsonl');
  fs.writeFileSync(transcript, '{}\n');
  let session = { _exitCode: 1, _exited: true };
  for (const journal of journals) await writeGenerationJournal(dir, id, journal.generation, journal);
  let row = {
    ctm_session_id: id, generation: journals.length || 1, agent: 'claude', route_alias: 'glm-route', model: 'glm-model',
    parent_ctm_session_id: 'lead-ctm-id', terminal_at: '2026-10-01T00:00:00.000Z', terminal_status: 'report_ready',
    failure_json: '',
    report_path: path.join(dir, 'worker-reports', `${id}.md`),
    launch_json: JSON.stringify({
      cwd: dir, agent: 'claude', harness: 'claude-code', route: 'glm-route', model: 'glm-model',
      briefPath: path.join(dir, 'brief.md'), renderedBriefPath: path.join(dir, 'brief.md'),
      requestPolicy: policy,
      executionProfile: { values: { maxProviderRequests: BASE_REQUESTS, maxOutputTokensTotal: BASE_OUTPUT_TOKENS, deadlineMs: 1800000 } },
      // A profiled recipe (review/implementation) needs a
      // capability basis the resume policy accepts; route-default-v1 keeps the route-resolution path
      // with no capability record required.
      ...(workerProfile ? { workerProfile, capabilityBasis: 'route-default-v1' } : {}),
    }),
    runtime_json: JSON.stringify({ generation: journals.length || 1 }),
  };
  const tokenOptions = [];
  const launches = [];
  const leadSession = { id: 'lead-ctm-id', cwd: dir };
  const dbModule = {
    getWorkerSession: (workerId) => (workerId === id ? row : null),
    getAgentSessionByCtmId: () => ({ jsonl_path: transcript, agent_session_id: 'provider-session', provider: 'claude', title: 'worker title' }),
    updateWorkerSession: (_id, patch) => { row = { ...row, ...patch }; return true; },
  };
  const continuation = createWorkerContinuation({
    getDeps: () => ({
      dbModule,
      getSession: (sessId) => (sessId === id ? session : sessId === 'lead-ctm-id' ? leadSession : null),
      findProjectConfig: () => ({ data: {} }),
      getDataDir: () => dir,
      oauthProxySupervisor: {
        isRunning: () => true,
        mintWorkerToken: async (options) => { tokenOptions.push(options); return 'fresh-token'; },
        revokeWorkerToken: async () => {},
      },
      oauthProxyPort: () => 3999,
      destroySession: async () => { session = null; return true; },
      resolveTranscriptSource: async () => ({ state: 'plain' }),
      readTranscriptHead: async () => '{}',
      createSession: async (options) => { session = { id, ...options }; return session; },
    }),
    admission: { admit: () => ({ ok: true }) },
    helpers: {
      resolveParent: (deps, parentInput) => (parentInput === 'lead-ctm-id'
        ? { parent_ctm_session_id: 'lead-ctm-id', parent_resolution: 'live' }
        : { parent_ctm_session_id: '', parent_resolution: 'unresolved' }),
      resolveRoute: async ({ route, model }) => ({ alias: route, model, baseUrl: 'http://local-proxy.invalid' }),
      waitForProxyHealth: async () => true, pushRoutesIfNeeded: async () => {}, probeUpstream: async () => {},
      reportPathForSession: () => row.report_path, lastMessagePathForSession: () => path.join(dir, 'worker-reports', `${id}.last.md`),
      resolveWorkerLaunchParams: (options) => { launches.push(options); return { cmd: 'claude', args: [], env: {} }; },
      // When supplied, this is the continuation's own
      // reviewShellFor helper -- the production wiring is init/01.js's `reviewShellFor:
      // readWorker._reviewShellFor`. Absent (every older fixture) keeps the fail-closed null path.
      ...(typeof reviewShellFor === 'function' ? { reviewShellFor } : {}),
      tokenTtlMs: 60000,
    },
  });
  return { continuation, id, leadId: 'lead-ctm-id', dir, tokenOptions, launches, getRow: () => row };
}

// ── an old ceiling-4 task is lifted to the new default on resume ─────────────────────────────────

test('a resume of a ceiling-5 task at 640 prior requests is accepted with no extra_leases and mints the new default ceiling of 8', async (t) => {
  const fixture = await resumeFixture(t, {
    journals: [{ generation: 1, requests: 640, outputTokens: 4000, endLease: 5, leaseCeiling: 5 }],
  });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'lease-lift', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(result.accepted, true, JSON.stringify(result));
  assert.deepEqual(fixture.tokenOptions[0].carry, {
    priorRequests: 640, priorOutputTokens: 4000, startLease: 6, leaseCeiling: 8,
  }, 'the resume lifts the ceiling to the default and climbs past lease 5 (640 >= 128 x 5) to the first lease with headroom');
  assert.equal(640 < BASE_REQUESTS * LEASE_CEILING, true, 'the same task would have been refused outright at 4 x 128 = 512');
});

// ── the refusal, the extra leases, and the hard cap ──────────────────────────────────────────────

test('1,024 prior requests refuse with a plain-language task_lease_ceiling carrying spend_usd; extra_leases 4 raises the ceiling to 12; one more lease past 12 is extra_leases_invalid', async (t) => {
  const spent = await resumeFixture(t, {
    journals: [{ generation: 1, requests: 1024, outputTokens: 4000, endLease: 8, leaseCeiling: 8, costUsd: 2.48 }],
  });
  const refused = await spent.continuation.resumeWorkerSession(spent.id, {
    message: 'continue', clientMessageId: 'lease-refuse', parentAgentSessionId: spent.leadId,
  });
  assert.equal(refused.accepted, false);
  assert.equal(refused.status, 'blocked');
  assert.equal(refused.code, 'task_lease_ceiling');
  assert.equal(refused.http_status, 409);
  assert.equal(refused.message, 'This task used every lease it is allowed (8 of 8).');
  // One table owns the sentence; the 409 body and the status surface both read it.
  assert.equal(refused.next_step, nextStepFor({ code: 'task_lease_ceiling' }));
  assert.match(refused.next_step, /^This helper has used every request it may use without the owner/);
  assert.match(refused.next_step, /what it has cost \(spend_usd\)/);
  assert.match(refused.next_step, /only on their yes, resume with extra_leases\.$/);
  // The task total spent rides the refusal; a priced journal reports the number, not null.
  assert.equal(refused.spend_usd, 2.48);
  assert.equal(refused.task_requests, 1024);
  assert.equal(refused.lease.headroom_requests, 0);
  assert.deepEqual(spent.tokenOptions, [], 'a refused resume mints nothing');

  // An unpriced journal reports null -- never a fabricated 0.
  const unpriced = await resumeFixture(t, {
    journals: [{ generation: 1, requests: 1024, outputTokens: 4000, endLease: 8, leaseCeiling: 8 }],
  });
  const unpricedRefusal = await unpriced.continuation.resumeWorkerSession(unpriced.id, {
    message: 'continue', clientMessageId: 'lease-unpriced', parentAgentSessionId: unpriced.leadId,
  });
  assert.equal(unpricedRefusal.code, 'task_lease_ceiling');
  assert.equal(unpricedRefusal.spend_usd, null);

  // The user's yes adds up to four leases on top of the default -- exactly the hard cap.
  const raised = await resumeFixture(t, {
    journals: [{ generation: 1, requests: 1024, outputTokens: 4000, endLease: 8, leaseCeiling: 8 }],
  });
  const raisedResult = await raised.continuation.resumeWorkerSession(raised.id, {
    message: 'continue', clientMessageId: 'lease-extra-4', extraLeases: 4, parentAgentSessionId: raised.leadId,
  });
  assert.equal(raisedResult.accepted, true, JSON.stringify(raisedResult));
  assert.equal(raised.tokenOptions[0].carry.leaseCeiling, TASK_LEASE_CEILING_MAX);
  assert.equal(raised.tokenOptions[0].carry.startLease, 9, 'lease 8 is exactly used up (1,024 = 128 x 8), so the climb reaches lease 9; 1,024 < 128 x 12 leaves headroom there');

  // One lease past the hard cap is a 400, whatever the prior ceiling was.
  const pastMax = await resumeFixture(t, {
    journals: [{ generation: 1, requests: 300, outputTokens: 4000, endLease: 1, leaseCeiling: 12 }],
  });
  const pastMaxResult = await pastMax.continuation.resumeWorkerSession(pastMax.id, {
    message: 'continue', clientMessageId: 'lease-past-max', extraLeases: 1, parentAgentSessionId: pastMax.leadId,
  });
  assert.equal(pastMaxResult.accepted, false);
  assert.equal(pastMaxResult.code, 'extra_leases_invalid');
  assert.equal(pastMaxResult.http_status, 400);
  assert.deepEqual(pastMax.tokenOptions, []);
});

// ── the progress-gated climb and the no-progress stop ────────────────────────────────────────────

test('a progressing budget walks lease 1 to 8 with no stop and is refused only at lease 9', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-auto-budget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const identity = { ctmSessionId: crypto.randomUUID(), generation: 1, modelId: 'vendor/model-x', routeId: 'route-x', policyRevision: 'exec-profile-v1' };
  const store = createRequestBudgetStore({ identity, dataDir: dir });
  const budget = createRequestBudget({ identity, policy, store, setTimer: () => null });
  assert.equal(budget.snapshot().lease, 1);
  assert.equal(budget.snapshot().leaseCeiling, LEASE_CEILING, 'a fresh proxied budget reports the new default ceiling of 8');
  for (const lease of [2, 3, 4, 5, 6, 7, 8]) {
    const renewed = await budget.renewLease({ generation: 1, lease });
    assert.equal(renewed.accepted, true, `lease ${lease} must renew without asking the owner`);
    assert.equal(renewed.limits.maxProviderRequests, BASE_REQUESTS * lease);
  }
  assert.deepEqual(await budget.renewLease({ generation: 1, lease: 9 }), { accepted: false, code: 'lease_ceiling' });
  const snap = budget.snapshot();
  assert.equal(snap.lease, 8);
  assert.equal(snap.stop, null, 'the climb itself is never a stop');
  assert.deepEqual((await store.read()).filter((record) => record.type === 'lease').map((record) => record.lease), [2, 3, 4, 5, 6, 7, 8]);
});

test('a no-progress budget still stops at lease 1 with reason no_progress, not ceiling', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-auto-noprog-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const identity = { ctmSessionId: crypto.randomUUID(), generation: 1, modelId: 'vendor/model-x', routeId: 'route-x', policyRevision: 'exec-profile-v1' };
  const store = createRequestBudgetStore({ identity, dataDir: dir });
  const budget = createRequestBudget({ identity, policy: { ...policy, maxProviderRequests: 2 }, store, setTimer: () => null });
  for (let i = 0; i < 2; i += 1) {
    const admission = await budget.admit({ ...identity, endpoint: 'generation', requestedMaxOutput: 10 });
    assert.equal(admission.accepted, true);
    await budget.complete(admission.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', usage: { output_tokens: 1 } });
  }
  assert.equal((await budget.admit({ ...identity, endpoint: 'generation', requestedMaxOutput: 10 })).code, 'provider_request_budget');
  const stop = budget.snapshot().stop;
  assert.equal(stop.lease, 1, 'no renewal happened before the stop');
  assert.equal(stop.leaseCeiling, LEASE_CEILING);
  assert.equal(stop.limit, 2, 'the stop freezes the lease-1 limit, not the task ceiling');
  // The classifier reads the same record: a lease below its ceiling is no_progress, never ceiling.
  const failure = classifyFailure({ source: 'proxy', code: stop.kind, message: stop.kind, limit: stop.limit, used: stop.used, unit: stop.unit, lease: stop.lease, leaseCeiling: stop.leaseCeiling });
  assert.equal(failure.class, 'budget');
  assert.equal(failure.resumable, true);
  assert.equal(failure.budget.reason, 'no_progress');
  assert.equal(failure.next_step, nextStepFor({ code: 'provider_request_budget', reason: 'no_progress' }));
});

// ── the ledger behind the resume ─────────────────────────────────────────────────────────────────

test('readTaskLedger sums the per-generation journals and reports the task ceiling the resume lifts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-auto-ledger-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ctmSessionId = crypto.randomUUID();
  await writeGenerationJournal(dir, ctmSessionId, 1, { requests: 400, outputTokens: 1000, endLease: 3, leaseCeiling: 5, costUsd: 1.24 });
  await writeGenerationJournal(dir, ctmSessionId, 2, { requests: 240, outputTokens: 500, endLease: 5, leaseCeiling: 5, costUsd: 1.24 });
  const ledger = await readTaskLedger({ ctmSessionId, dataDir: dir });
  assert.equal(ledger.priorRequests, 640);
  assert.equal(ledger.priorOutputTokens, 1500);
  assert.equal(ledger.endLease, 5);
  assert.equal(ledger.leaseCeiling, 5);
  assert.equal(ledger.spend.usd, 2.48);
  assert.equal(ledger.spend.pricedRequests, 2);
  assert.equal(ledger.spend.unpricedRequests, 0);
  assert.equal(ledger.generations.length, 2);
});

// ── Warm-review-shell resume parity ───────────────────────────────────────────────────────────
//
// A review worker's
// read-only-shell grant is ONE decision, re-derived on a warm resume exactly like the cold launch.
// Before this change the resume called resolveWorkerLaunchParams with no reviewShell/gitCommonDir,
// so reviewShellSandbox returned null and a warm-resumed reviewer came back with the no-shell tool
// set (Bash in --disallowedTools): "No such tool available: Bash". These tests drive the REAL
// resume path and feed its captured launch options through the REAL resolveWorkerLaunchParams.

const GRANTED_REVIEW_SHELL = { granted: true, reason: 'ok', pathPrefix: '/usr/local/libexec/ctm-claude-sandbox/bin' };
const REFUSED_REVIEW_SHELL = { granted: false, reason: 'nested_userns_denied' };
const REVIEW_GIT_COMMON_DIR = '/tmp/proj/.git';
const argValue = (args, flag) => args[args.indexOf(flag) + 1];

test('warm-resume: a GRANTED review worker resumes with the SAME reviewShell + gitCommonDir a cold launch passes, and keeps its sandboxed Bash', async (t) => {
  const { resolveWorkerLaunchParams, workerScratchRoot } = require('../lib/create/resolve-launch-params');
  const { reviewWorkerSandbox } = require('../lib/session-create/worker-launch-sandbox');
  const calls = [];
  const fixture = await resumeFixture(t, {
    journals: [{ generation: 1, requests: 100, outputTokens: 1000, endLease: 1, leaseCeiling: 8 }],
    workerProfile: 'review',
    reviewShellFor: async (args) => {
      calls.push(args);
      return { reviewShell: GRANTED_REVIEW_SHELL, gitCommonDir: REVIEW_GIT_COMMON_DIR, result: { granted: true, reason: 'ok', host_fix: 'installed', fixit: null } };
    },
  });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'warm-review-grant', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(result.accepted, true, JSON.stringify(result));

  // The decision function was asked with exactly the cold launch's four fields.
  assert.equal(calls.length, 1, 'the resume asked reviewShellFor exactly once');
  assert.deepEqual(calls[0], { agent: 'claude', workerProfile: 'review', cwd: fixture.dir, reportPath: fixture.getRow().report_path });

  // The captured launch carries the SAME reviewShell object and gitCommonDir a generation-1 launch gets.
  const opts = fixture.launches[0];
  assert.equal(opts.reviewShell, GRANTED_REVIEW_SHELL, 'the exact grant object rides the resume launch');
  assert.equal(opts.gitCommonDir, REVIEW_GIT_COMMON_DIR);
  assert.equal(opts.workerProfile, 'review');

  // Feed the captured options through the REAL resolver (claudeVersion pinned so the CLI-version
  // gate is deterministic): a granted reviewer is OFFERED Bash and never denies it.
  const real = resolveWorkerLaunchParams({ ...opts, claudeVersion: '9.9.9' });
  const allowed = argValue(real.args, '--allowedTools').split(' ');
  const denied = argValue(real.args, '--disallowedTools').split(' ');
  assert.ok(allowed.includes('Bash'), 'a granted reviewer is offered Bash');
  assert.equal(denied.includes('Bash'), false, 'and Bash is not in its --disallowedTools');

  // EQUALS a cold generation-1 launch with the same grant: same allow list, same deny list, same
  // sandbox block. (The resume adds only --resume <id>, which none of these three carry.)
  const cold = resolveWorkerLaunchParams({ ...opts, claudeVersion: '9.9.9', resumeSessionId: undefined });
  assert.deepEqual(allowed, argValue(cold.args, '--allowedTools').split(' '), 'resume and cold allow lists match');
  assert.deepEqual(denied, argValue(cold.args, '--disallowedTools').split(' '), 'resume and cold deny lists match');
  assert.deepEqual(
    JSON.parse(argValue(real.args, '--settings')).sandbox,
    JSON.parse(argValue(cold.args, '--settings')).sandbox,
    'resume and cold review sandbox blocks match',
  );
  assert.deepEqual(JSON.parse(argValue(real.args, '--settings')).sandbox, reviewWorkerSandbox({
    cwd: opts.cwd, gitCommonDir: REVIEW_GIT_COMMON_DIR, reportsDir: path.dirname(opts.reportPath), tmpRoot: workerScratchRoot(opts.reportPath),
  }), 'the sandbox block is what the grant specifies');

  // The resumed prompt matches the decision: the granted sentence, never the no-shell one.
  assert.equal(/You have no shell on this machine/.test(opts.prompt), false, 'a granted reviewer never reads the no-shell sentence');
  assert.match(opts.prompt, /You have a read-only shell: git log\/show\/diff/);

  // The decision's `result` rides the resume receipt as `review_shell`, the cold delegate field name.
  const runtime = JSON.parse(fixture.getRow().runtime_json);
  const starting = runtime.continuations[runtime.continuations.length - 1];
  assert.deepEqual(starting.review_shell, { granted: true, reason: 'ok', host_fix: 'installed', fixit: null });
});

test('warm-resume: a REFUSED review worker resumes with NO Bash (fail-closed) and names the reason', async (t) => {
  const { resolveWorkerLaunchParams } = require('../lib/create/resolve-launch-params');
  const fixture = await resumeFixture(t, {
    journals: [{ generation: 1, requests: 100, outputTokens: 1000, endLease: 1, leaseCeiling: 8 }],
    workerProfile: 'review',
    reviewShellFor: async () => ({
      reviewShell: REFUSED_REVIEW_SHELL, gitCommonDir: null,
      result: { granted: false, reason: 'nested_userns_denied', host_fix: null, fixit: 'enable unprivileged userns' },
    }),
  });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'warm-review-refuse', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(result.accepted, true, JSON.stringify(result));
  const opts = fixture.launches[0];
  assert.equal(opts.reviewShell, REFUSED_REVIEW_SHELL);
  assert.equal(opts.gitCommonDir, null, 'a refusal carries no git common dir');

  const real = resolveWorkerLaunchParams({ ...opts, claudeVersion: '9.9.9' });
  const allowed = argValue(real.args, '--allowedTools').split(' ');
  const denied = argValue(real.args, '--disallowedTools').split(' ');
  assert.equal(allowed.includes('Bash'), false, 'a refused reviewer is never offered Bash');
  assert.ok(denied.includes('Bash'), 'Bash stays denied on a refusal');
  assert.match(opts.prompt, /You have no shell on this machine \(nested_userns_denied\)/, 'the prompt names the probe reason');
});

test('warm-resume: an implementation worker (or an older no-helper fixture) resumes with reviewShell null and an unchanged prompt', async (t) => {
  // (a) The default (legacy / implementation) fixture has no reviewShellFor helper at all -- today's
  // shape. The resume must pass reviewShell null (fail-closed) and leave the prompt byte-identical.
  const legacy = await resumeFixture(t, {
    journals: [{ generation: 1, requests: 100, outputTokens: 1000, endLease: 1, leaseCeiling: 8 }],
  });
  const legacyResult = await legacy.continuation.resumeWorkerSession(legacy.id, {
    message: 'continue', clientMessageId: 'warm-impl-null', parentAgentSessionId: legacy.leadId,
  });
  assert.equal(legacyResult.accepted, true, JSON.stringify(legacyResult));
  assert.equal(legacy.launches[0].reviewShell, null, 'no helper -> reviewShell null (fail-closed)');
  assert.equal(legacy.launches[0].gitCommonDir, null);
  assert.equal(/You have no shell on this machine/.test(legacy.launches[0].prompt), false, 'an implementation prompt never carries the review shell sentence');
  assert.match(legacy.launches[0].prompt, /A lease renews in place/, 'the implementation budget sentence is unchanged');

  // (b) An implementation recipe with the helper present: the production _reviewShellFor returns null
  // for a non-review worker, and the resume still launches with reviewShell null.
  const impl = await resumeFixture(t, {
    journals: [{ generation: 1, requests: 100, outputTokens: 1000, endLease: 1, leaseCeiling: 8 }],
    workerProfile: 'implementation',
    reviewShellFor: async () => null,
  });
  const implResult = await impl.continuation.resumeWorkerSession(impl.id, {
    message: 'continue', clientMessageId: 'warm-impl-null-2', parentAgentSessionId: impl.leadId,
  });
  assert.equal(implResult.accepted, true, JSON.stringify(implResult));
  assert.equal(impl.launches[0].reviewShell, null, 'an implementation worker resumes with reviewShell null');
  assert.equal(impl.launches[0].gitCommonDir, null);
  assert.equal(/You have no shell on this machine/.test(impl.launches[0].prompt), false);
});
