'use strict';
const S = require('../state');
const pcontinuationFixture = require('../parts/01-continuation-fixture');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');



// The lifecycle enforcement table: getWorkerStatus derives status from
// the worker's OWN event stream (WorkerStreamObserver), per provider grammar, never from a
// TUI test-command heuristic -- `testing` is dead, its dependency (deps.lastToolCallCommand)
// is never injected. Table-driven: this is the 26-row truth table the
// enforcement gate names -- every (agent, terminal signal, exit code, report state) row is
// covered, exhaustively for the report-absent cross-product.
//
// A worker that exits 0 without ever writing its report
// used to sit in 'working'/'starting' forever because `_markServerSessionTurnClosed` never
// clears `_activeTurnStartedAt` on a clean exit.








S.delegateWorker = require('../../../lib/session-create/delegate-worker');
{ const __split_t = require('../../../lib/session-create/worker-continuation'); S.createWorkerContinuation = __split_t.createWorkerContinuation; }
{ const __split_t = require('../../../lib/session-create/worker-observability'); S.createWorkerEventPublisher = __split_t.createWorkerEventPublisher; S.stampRestoredWorkerMarkers = __split_t.stampRestoredWorkerMarkers; S.pollAfterMs = __split_t.pollAfterMs; }
{ const __split_t = require('../../../lib/session-create/worker-brief'); S.renderedBriefPathForSession = __split_t.renderedBriefPathForSession; S.budgetSentence = __split_t.budgetSentence; }
{ const __split_t = require('../../../lib/create/resolve-launch-params'); S.buildWorkerPrompt = __split_t.buildWorkerPrompt; }
{ const __split_t = require('../../../lib/worker-turn-counter'); S.WorkerStreamObserver = __split_t.WorkerStreamObserver; }
{ const __split_t = S.delegateWorker; S.DelegateError = __split_t.DelegateError; }
{ const __split_t = require('../../../lib/model-proxy/request-budget-store'); S.createRequestBudgetStore = __split_t.createRequestBudgetStore; }

test('rendered brief path remains beside the canonical report and rejects escaping session ids', () => {
  assert.equal(S.renderedBriefPathForSession('/tmp/data/worker-reports/session-1.md', 'session-1'), '/tmp/data/worker-reports/session-1.brief.md');
  assert.throws(() => S.renderedBriefPathForSession('/tmp/data/worker-reports/session-1.md', '../outside'), (error) => error.code === 'session_invalid');
});

test('worker continuation rejects malformed profile choices before reading state', async () => {
  let stateReads = 0;
  const continuation = S.createWorkerContinuation({
    getDeps: () => { stateReads += 1; throw new Error('must not read state'); },
  });
  const result = await continuation.resumeWorkerSession('5e557795-5e55-1063-841b-da6060024cbf', {
    message: 'continue', clientMessageId: 'invalid-profile', workerProfile: 'research',
  });
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'worker_profile_invalid');
  assert.equal(stateReads, 0);
});

test('legacy worker can be explicitly qualified on the same route with pinned capability and fresh implementation budget', async (t) => {
  const fixture = pcontinuationFixture.continuationFixture(t);
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue the same task', clientMessageId: 'qualified-resume-1', workerProfile: 'implementation', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(result.accepted, true);
  assert.equal(result.worker_profile, 'implementation');
  assert.equal(result.capability_revision, '9');
  assert.equal(result.request_budget.capabilityRevision, '9');
  assert.equal(result.request_budget.generation, 2);
  assert.equal(result.original_brief_sha256, 'original-hash');
  assert.equal(fixture.getSession()._parentAgentSessionId, 'lead-ctm-id');
  assert.equal(fixture.getSession()._workerOriginalBriefSha256, 'original-hash');
  assert.equal(fixture.getSession()._workerRenderedBriefSha256, 'rendered-hash');
  assert.equal(fixture.getSession()._workerProfile, 'implementation');
  assert.equal(fixture.tokenOptions[0].capabilityRevision, '9');
  assert.equal(fixture.tokenOptions[0].policy.revision, require('../../../lib/model-proxy/request-budget').BASELINE_POLICY.revision);
  assert.equal(fixture.launchOptions[0].effort, 'high');
  assert.ok('ownedPaths' in fixture.launchOptions[0] && fixture.launchOptions[0].claudeVersion === null, 'resume forwards ownedPaths and claudeVersion (null for a legacy recipe)');
  assert.equal(JSON.parse(fixture.getRow().launch_json).capabilityRevision, '9');
  assert.equal(JSON.parse(fixture.getRow().runtime_json).requestBudget.capabilityRevision, '9');
  assert.equal(JSON.parse(fixture.getRow().runtime_json).requestBudget.generation, 2);
});

// ── The
// resume re-reads the lead posture and keeps the STRICTER of it and the recipe's stored
// posture. A live caller can re-CONFINE (its workspace-write/off beats a stale
// danger-full-access recipe) but never un-confine (its 'none' never beats a stored
// workspace-write) -- that is the whole point. The confined
// unknown_default belongs only to a resolved Codex lead; an unresolved caller is
// refused outright and never reaches a launch.

test('resume: a dsh worker is refused explicitly (no argv relaunch of an ACP child, no token minted)', async (t) => {
  const fixture = pcontinuationFixture.continuationFixture(t, { agent: 'dsh', profile: 'implementation', pinRevision: '9' });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'dsh-resume-1', workerProfile: 'implementation', parentAgentSessionId: fixture.leadId,
  });
  assert.notEqual(result.accepted, true);
  assert.equal(result.code || result.error, 'worker_resume_unsupported');
  assert.equal(fixture.tokenOptions.length, 0);
  assert.equal(fixture.launchOptions.length, 0);
});

test('resume: a stored workspace-write posture survives a caller whose fresh posture is none (never looser)', async (t) => {
  const stored = { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'on', allowedDomains: ['api.example.com'], cwd: '/lead' };
  const fixture = pcontinuationFixture.continuationFixture(t, { leadPosture: stored });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'posture-recipe-1', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(result.accepted, true);
  // The caller is always a LIVE lead now, so readLeadPosture returns a real posture
  // (a Claude lead without its own sandbox -> 'none'). That 'none' can no longer
  // REPLACE the stored confinement: stricterPosture keeps the recipe's workspace-write.
  assert.deepEqual(fixture.launchOptions[0].leadPosture, stored, 'the stored confinement wins over the caller\'s none');
  assert.deepEqual(JSON.parse(fixture.getRow().launch_json).leadPosture, stored, 'the unchanged posture is persisted on the recipe');
});

test('resume: a recipe with no stored posture and a Claude lead (ctm_launch/none) keeps today\'s argv shape', async (t) => {
  const fixture = pcontinuationFixture.continuationFixture(t);
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'posture-default-1', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(result.accepted, true);
  // 'none' maps through workerSandboxArgs to NO sandbox block -- today's argv, not a
  // fabricated confinement.
  assert.equal(fixture.launchOptions[0].leadPosture.source, 'ctm_launch');
  assert.equal(fixture.launchOptions[0].leadPosture.sandbox, 'none');
  assert.deepEqual(JSON.parse(fixture.getRow().launch_json).leadPosture, fixture.launchOptions[0].leadPosture, 'the recipe stores the caller posture');
});

test('resume: a resolved caller\'s posture overrides the recipe and is stored when it changed', async (t) => {
  const stale = { source: 'codex_turn_context', sandbox: 'danger-full-access', network: 'on', allowedDomains: null, cwd: '/lead-old' };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-posture-caller-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workerId = crypto.randomUUID();
  const transcript = path.join(dir, 'provider.jsonl');
  fs.writeFileSync(transcript, '{}\n');
  let session = { _exitCode: 1, _exited: true };
  const launchOptions = [];
  let row = {
    ctm_session_id: workerId, generation: 1, agent: 'claude', route_alias: 'glm-route', model: 'glm-model',
    parent_ctm_session_id: 'ctm-lead', terminal_at: '2026-10-01T00:00:00.000Z', terminal_status: 'failed',
    report_path: path.join(dir, 'worker-reports', `${workerId}.md`),
    launch_json: JSON.stringify({
      cwd: dir, agent: 'claude', harness: 'claude-code', workerProfile: 'legacy',
      route: 'glm-route', model: 'glm-model', briefPath: path.join(dir, 'brief.md'),
      originalBriefSha256: 'h1', renderedBriefSha256: 'h2', renderedBriefPath: path.join(dir, 'brief.md'),
      leadPosture: stale,
    }),
    runtime_json: JSON.stringify({ generation: 1 }),
  };
  // A live Codex lead whose rollout turn_context says workspace-write / network off -- the
  // exact confinement the resumed worker must re-inherit, replacing the stale recipe posture.
  const lead = { id: 'ctm-lead', cmd: 'codex', cwd: '/lead-new', _claudeSessionId: 'thread-lead-9', _providerResumeId: '' };
  const continuation = S.createWorkerContinuation({
    getDeps: () => ({
      dbModule: {
        getWorkerSession: (id) => (id === workerId ? row : null),
        getAgentSessionByCtmId: () => ({ jsonl_path: transcript, agent_session_id: 'provider-session', provider: 'claude', title: 'worker title' }),
        updateWorkerSession: (_id, patch) => { row = { ...row, ...patch }; return true; },
      },
      getSession: (id) => (id === workerId ? session : id === 'ctm-lead' ? lead : null),
      resolveAgentModelsOffThread: async () => [{
        id: 'ctm-lead',
        turnContext: { model: 'gpt-5.6-terra', effort: null, observedAtMs: Date.now(), turnId: null, outcome: 'pending', error: null,
          cwd: '/lead-new', approvalPolicy: 'on-request', allowedDomains: null,
          sandbox: { type: 'workspace-write', networkAccess: false, writableRoots: ['/lead-new'] } },
      }],
      findProjectConfig: () => ({ data: {} }),
      oauthProxySupervisor: {
        isRunning: () => true,
        mintWorkerToken: async () => 'fresh-token',
        revokeWorkerToken: async () => {},
      },
      oauthProxyPort: () => 3999,
      resolveTranscriptSource: async () => ({ state: 'plain' }),
      readTranscriptHead: async () => '{}',
      createSession: async (options) => { session = { id: workerId, ...options }; return session; },
    }),
    helpers: {
      resolveParent: (deps, parentInput) => (parentInput === 'ctm-lead'
        ? { parent_ctm_session_id: 'ctm-lead', parent_resolution: 'live' }
        : { parent_ctm_session_id: '', parent_resolution: 'unresolved' }),
      resolveRoute: async ({ route, model }) => ({ alias: route, model, baseUrl: 'http://local-proxy.invalid', workerCapabilities: [] }),
      waitForProxyHealth: async () => true, pushRoutesIfNeeded: async () => {}, probeUpstream: async () => {},
      reportPathForSession: () => row.report_path, lastMessagePathForSession: () => path.join(dir, 'worker-reports', `${workerId}.last.md`),
      resolveWorkerLaunchParams: (options) => { launchOptions.push(options); return { cmd: 'claude', args: [], env: {} }; },
      tokenTtlMs: 60000,
    },
  });
  const result = await continuation.resumeWorkerSession(workerId, {
    message: 'continue', clientMessageId: 'posture-caller-1', parentAgentSessionId: 'ctm-lead',
  });
  assert.equal(result.accepted, true);
  assert.deepEqual(launchOptions[0].leadPosture, { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd: '/lead-new', writableRoots: ['/lead-new'] });
  assert.deepEqual(JSON.parse(row.launch_json).leadPosture, { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd: '/lead-new', writableRoots: ['/lead-new'] }, 'the changed posture is persisted on the recipe');
});

// Resume is owned and never loosens the worker's sandbox ──
// A LIVE lead that is not the row's recorded parent cannot resume the worker at all (403
// worker_not_owned, before any lock/receipt/mint/write); the resumed posture is the STRICTER
// of the stored recipe's posture and the live caller's, under the total order
// read-only < workspace-write/off < workspace-write/on < danger-full-access = none.

test('a live lead that is not the row parent -> 403 worker_not_owned, no lock, no receipt, no mint, row unchanged', async (t) => {
  const fixture = pcontinuationFixture.continuationFixture(t);
  // The caller 'lead-ctm-id' is a LIVE lead, but the row records a DIFFERENT parent --
  // refuses the resume before anything with a side effect.
  fixture.getRow().parent_ctm_session_id = 'another-lead-ctm-id';
  const before = JSON.stringify(fixture.getRow());
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'cross-lead-1', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'worker_not_owned');
  assert.equal(result.status, 'blocked');
  assert.equal(result.http_status, 403);
  assert.equal(result.next_step, 'Only the lead that created this worker can resume or wait on it; ask that lead, or delegate your own worker.');
  assert.deepEqual(fixture.tokenOptions, [], 'no token minted');
  assert.deepEqual(fixture.admissionCalls, [], 'no route reservation');
  assert.deepEqual(fixture.launchOptions, [], 'no launch params resolved');
  assert.equal(JSON.stringify(fixture.getRow()), before, 'the row is untouched');
  assert.equal(JSON.parse(fixture.getRow().runtime_json || '{}').continuations || null, null, 'no receipt was appended');
  // No lock is held: a same-clientMessageId retry is not answered by the in-flight promise
  // (the caller's blocked result), and a second call proceeds rather than worker_busy.
  const retry = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'cross-lead-1', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(retry.code, 'worker_not_owned', 'no lock was held for the refused clientMessageId');
});

test('a row with an empty parent_ctm_session_id cannot be resumed by anyone -> worker_not_owned', async (t) => {
  const fixture = pcontinuationFixture.continuationFixture(t);
  fixture.getRow().parent_ctm_session_id = '';
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'empty-parent-1', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'worker_not_owned');
  assert.equal(result.http_status, 403);
  assert.deepEqual(fixture.tokenOptions, [], 'no token minted');
});

// Unit half: the stricterPosture total order. Every table row is the exact
// case through the real resolver, plus the null/tie/intersection rules.
test('unit: stricterPosture keeps the stricter of the recipe and the caller, ties keep a, on/on intersects domains', () => {
  const { stricterPosture } = require('../../../lib/session-create/worker-continuation');
  const ro = { source: 'codex_turn_context', sandbox: 'read-only', network: 'off', allowedDomains: null, cwd: '/lead' };
  const wwOff = { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd: '/lead' };
  const wwOnA = { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'on', allowedDomains: ['a.example'], cwd: '/lead' };
  const wwOnB = { source: 'ctm_launch', sandbox: 'workspace-write', network: 'on', allowedDomains: ['b.example'], cwd: '/lead2' };
  const danger = { source: 'codex_turn_context', sandbox: 'danger-full-access', network: 'on', allowedDomains: null, cwd: '/lead' };
  const none = { source: 'ctm_launch', sandbox: 'none', network: 'on', allowedDomains: null, cwd: '/lead' };
  // Order: read-only < workspace-write/off < workspace-write/on < danger-full-access = none.
  assert.equal(stricterPosture(wwOff, none), wwOff, 'recipe workspace-write/off + caller none -> the confined posture');
  assert.equal(stricterPosture(none, wwOff), wwOff, 'recipe none + caller workspace-write/off -> the confined posture');
  assert.equal(stricterPosture(wwOnA, wwOff), wwOff, 'recipe workspace-write/on + caller workspace-write/off -> network off');
  assert.equal(stricterPosture(wwOff, wwOnA), wwOff, 'recipe workspace-write/off + caller workspace-write/on -> network off');
  assert.equal(stricterPosture(ro, none), ro, 'read-only beats everything');
  assert.equal(stricterPosture(danger, none), danger, 'danger-full-access = none (tie keeps a)');
  assert.equal(stricterPosture(none, danger), none, 'the tie keeps a even when a is the none shape');
  assert.equal(stricterPosture(null, wwOff), wwOff, 'null loses to any object (caller side)');
  assert.equal(stricterPosture(wwOff, null), wwOff, 'null loses to any object (recipe side)');
  assert.equal(stricterPosture(null, null), null, 'both null -> null (today\'s argv)');
  // Both workspace-write with network on: the intersection of the two domain lists.
  assert.deepEqual(
    stricterPosture({ ...wwOnA, allowedDomains: ['a.example', 'shared.example'] }, { ...wwOnB, allowedDomains: ['b.example', 'shared.example'] }),
    { ...wwOnA, allowedDomains: ['shared.example'] },
    'on/on intersects allowedDomains when both lists are arrays',
  );
  assert.deepEqual(
    stricterPosture(wwOnA, { ...wwOnB, allowedDomains: null }),
    wwOnA,
    'on/on with one non-array list keeps a\'s list',
  );
});

// Real-resume half: the chosen posture must reach the launch argv through the REAL
// resolver (workerSandboxArgs inside resolveWorkerLaunchParams). Each case resumes through
// continuationFixture with the caller's posture supplied as a live Codex lead
// (resolveAgentModelsOffThread) so readLeadPosture reads it exactly as production does.
test('resume: recipe workspace-write/off + caller none -> the resumed argv carries the sandbox block', async (t) => {
  const stored = { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd: '/lead' };
  const fixture = pcontinuationFixture.continuationFixture(t, { leadPosture: stored });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'argv-1', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(result.accepted, true);
  const launch = fixture.launchOptions[0];
  assert.equal(launch.leadPosture.sandbox, 'workspace-write');
  assert.equal(launch.leadPosture.network, 'off');
  // Through the real resolver: the Claude --settings JSON gains the sandbox block.
  const real = require('../../../lib/create/resolve-launch-params').resolveWorkerLaunchParams({
    agent: 'claude', alias: launch.alias, model: launch.model, token: 't', proxyPort: 3999,
    briefPath: '/tmp/b.md', cwd: '/tmp/p', reportPath: '/tmp/r.md',
    settingSources: ['project', 'local'], cleanupPeriodDays: 14,
    leadPosture: launch.leadPosture,
  });
  const settings = JSON.parse(real.args[real.args.indexOf('--settings') + 1]);
  assert.deepEqual(settings.sandbox, { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, network: { allowedDomains: [] } });
});

test('resume: recipe none + caller workspace-write/off -> the resumed argv carries the block', async (t) => {
  const stored = { source: 'ctm_launch', sandbox: 'none', network: 'on', allowedDomains: null, cwd: '/lead' };
  const codexLead = { id: 'lead-ctm-id', cmd: 'codex', cwd: '/tmp/lead-argv', _claudeSessionId: 'thread-lead-argv', _providerResumeId: '' };
  const fixture = pcontinuationFixture.continuationFixture(t, { leadPosture: stored, lead: codexLead, resolveAgentModelsOffThread: async () => [{
    id: 'lead-ctm-id',
    turnContext: { model: 'gpt-5.6-terra', effort: null, observedAtMs: Date.now(), turnId: null, outcome: 'pending', error: null,
      cwd: '/lead', approvalPolicy: 'on-request', allowedDomains: null,
      sandbox: { type: 'workspace-write', networkAccess: false, writableRoots: ['/lead'] } },
  }] });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'argv-2', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(result.accepted, true);
  const launch = fixture.launchOptions[0];
  assert.equal(launch.leadPosture.sandbox, 'workspace-write');
  assert.equal(launch.leadPosture.network, 'off', 'the caller re-confines the none recipe to workspace-write/off');
});

test('resume: recipe workspace-write/on + caller workspace-write/off -> network off', async (t) => {
  const stored = { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'on', allowedDomains: ['api.example.com'], cwd: '/lead' };
  const codexLead = { id: 'lead-ctm-id', cmd: 'codex', cwd: '/tmp/lead-argv2', _claudeSessionId: 'thread-lead-argv2', _providerResumeId: '' };
  const fixture = pcontinuationFixture.continuationFixture(t, { leadPosture: stored, lead: codexLead, resolveAgentModelsOffThread: async () => [{
    id: 'lead-ctm-id',
    turnContext: { model: 'gpt-5.6-terra', effort: null, observedAtMs: Date.now(), turnId: null, outcome: 'pending', error: null,
      cwd: '/lead', approvalPolicy: 'on-request', allowedDomains: null,
      sandbox: { type: 'workspace-write', networkAccess: false, writableRoots: ['/lead'] } },
  }] });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'argv-3', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(result.accepted, true);
  const launch = fixture.launchOptions[0];
  assert.equal(launch.leadPosture.sandbox, 'workspace-write');
  assert.equal(launch.leadPosture.network, 'off', 'the caller\'s network-off beats the recipe\'s network-on');
  assert.equal(launch.leadPosture.allowedDomains, null, 'the stricter (caller) side\'s domains are the result\'s');
  // Codex half of the same row: the -c override pins network_access=false.
  const real = require('../../../lib/create/resolve-launch-params').resolveWorkerLaunchParams({
    agent: 'codex', alias: launch.alias, model: launch.model, token: 't', proxyPort: 3999,
    briefPath: '/tmp/b.md', cwd: '/tmp/p', reportPath: '/tmp/r.md',
    leadPosture: launch.leadPosture,
  });
  assert.ok(real.args.includes('-c') && real.args.includes('sandbox_workspace_write.network_access=false'), 'Codex argv carries the network-off override');
});

test('a resume after report_ready at end lease 1 mints at the same lease 1 with the task counts', async (t) => {
  const fixture = await pcontinuationFixture.proxiedContinuationFixture(t, {
    terminalStatus: 'report_ready',
    journals: [{ generation: 1, requests: 300, outputTokens: 4000, endLease: 1, leaseCeiling: 4 }],
  });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, { message: 'continue', clientMessageId: 'step-1', parentAgentSessionId: fixture.leadId });
  assert.equal(result.accepted, true, JSON.stringify(result));
  assert.equal(fixture.tokenOptions.length, 1, 'exactly one mint');
  assert.deepEqual(fixture.tokenOptions[0].carry, { priorRequests: 300, priorOutputTokens: 4000, startLease: 1, leaseCeiling: 8 });
  const runtime = JSON.parse(fixture.getRow().runtime_json);
  assert.deepEqual(runtime.lease, { generation: 2, lease: 1, ceiling: 8, renewals: [] });
  assert.deepEqual(runtime.taskCarry, { priorRequests: 300, priorOutputTokens: 4000, spendUsd: null, pricedRequests: 0, unpricedRequests: 0 });
  assert.ok(fixture.launches[0].prompt.includes('300 used so far, 24 left at lease 1 of 8'), fixture.launches[0].prompt);
});

test('a resume after a transient/ctm_restarted failure at end lease 2 mints with startLease 2 (step 0)', async (t) => {
  for (const failureClass of ['transient', 'quota', 'terminal']) {
    const fixture = await pcontinuationFixture.proxiedContinuationFixture(t, {
      terminalStatus: 'failed', failureClass,
      journals: [{ generation: 1, requests: 300, outputTokens: 4000, endLease: 2, leaseCeiling: 4, terminalStatus: 'failed', failureClass }],
    });
    const result = await fixture.continuation.resumeWorkerSession(fixture.id, { message: 'retry after the crash', clientMessageId: `step-0-${failureClass}`, parentAgentSessionId: fixture.leadId });
    assert.equal(result.accepted, true, JSON.stringify(result));
    assert.equal(fixture.tokenOptions[0].carry.startLease, 2, `${failureClass}: a crash retries at the same lease`);
    assert.equal(fixture.tokenOptions[0].carry.leaseCeiling, 8);
    assert.equal(fixture.tokenOptions[0].carry.priorRequests, 300);
  }
});

test('a resume after report_ready or a budget stop at an exhausted lease climbs to the first lease with headroom, exactly like a crash', async (t) => {
  // 648 >= 324 x 2, so lease 2 has no headroom; a report_ready resume climbs past it.
  const reportReady = await pcontinuationFixture.proxiedContinuationFixture(t, {
    terminalStatus: 'report_ready',
    journals: [{ generation: 1, requests: 648, outputTokens: 4000, endLease: 2, leaseCeiling: 4 }],
  });
  const reportResult = await reportReady.continuation.resumeWorkerSession(reportReady.id, { message: 'continue', clientMessageId: 'climb-report', parentAgentSessionId: reportReady.leadId });
  assert.equal(reportResult.accepted, true, JSON.stringify(reportResult));
  assert.equal(reportReady.tokenOptions[0].carry.startLease, 3, 'report_ready: the climb reaches the first lease with headroom');

  // The identical journal with a budget stop must behave the same way.
  const budget = await pcontinuationFixture.proxiedContinuationFixture(t, {
    terminalStatus: 'failed', failureClass: 'budget',
    journals: [{ generation: 1, requests: 648, outputTokens: 4000, endLease: 2, leaseCeiling: 4, terminalStatus: 'failed', failureClass: 'budget' }],
  });
  const budgetResult = await budget.continuation.resumeWorkerSession(budget.id, { message: 'continue', clientMessageId: 'climb-budget', parentAgentSessionId: budget.leadId });
  assert.equal(budgetResult.accepted, true, JSON.stringify(budgetResult));
  assert.equal(budget.tokenOptions[0].carry.startLease, 3, 'budget: the same climb as a report_ready resume');

  // Headroom remains at lease 2, so the resume stays there.
  const headroom = await pcontinuationFixture.proxiedContinuationFixture(t, {
    terminalStatus: 'report_ready',
    journals: [{ generation: 1, requests: 300, outputTokens: 4000, endLease: 2, leaseCeiling: 4 }],
  });
  const headroomResult = await headroom.continuation.resumeWorkerSession(headroom.id, { message: 'continue', clientMessageId: 'keep-lease-2', parentAgentSessionId: headroom.leadId });
  assert.equal(headroomResult.accepted, true, JSON.stringify(headroomResult));
  assert.equal(headroom.tokenOptions[0].carry.startLease, 2, 'lease 2 still has headroom, so the resume stays at lease 2');
});

test('task totals at base x 8 refuse with task_lease_ceiling and mint/archive/destroy nothing', async (t) => {
  const fixture = await pcontinuationFixture.proxiedContinuationFixture(t, {
    terminalStatus: 'report_ready',
    journals: [{ generation: 1, requests: 2592, outputTokens: 800000, endLease: 8, leaseCeiling: 8 }],
  });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, { message: 'continue', clientMessageId: 'ceiling', parentAgentSessionId: fixture.leadId });
  assert.equal(result.accepted, false);
  assert.equal(result.status, 'blocked');
  assert.equal(result.code, 'task_lease_ceiling');
  assert.equal(result.http_status, 409);
  assert.equal(result.message, 'This task used every lease it is allowed (8 of 8).');
  assert.equal(result.next_step, 'This helper has used every request it may use without the owner (lease.headroom_requests is 0). Tell the user in one plain sentence what the helper is working on, what it has finished, and what it has cost (spend_usd), and ask whether to keep it running; only on their yes, resume with extra_leases.');
  // The refusal carries the task total spent; an unpriced journal reports null.
  assert.equal(result.spend_usd, null);
  // The 409 body's lease is the same headroom object; both dimensions
  // are exhausted at base x 8 (2592 = 324 x 8, 800000 = 100000 x 8), so resume is refused.
  assert.deepEqual(result.lease, {
    current: 8, ceiling: 8, renewals: [], scope: 'task',
    base_requests: 324, base_output_tokens: 100000,
    task_requests: 2592, task_output_tokens: 800000,
    headroom_requests: 0, headroom_output_tokens: 0, resume_accepted: false,
  });
  assert.equal(result.task_requests, 2592);
  assert.equal(result.base_requests, 324);
  assert.deepEqual(fixture.tokenOptions, [], 'nothing is minted');
  assert.deepEqual(fixture.destroyed, [], 'nothing is destroyed');
  assert.equal(fixture.updates.filter((patch) => 'generation' in patch).length, 0, 'updateWorkerSession is not called for the new generation');
  assert.equal(fixture.getRow().generation, 1);
  assert.equal(fs.existsSync(`${fixture.reportPath}.g1.md`), false, 'no report was archived');
});

test('extra_leases raises the ceiling above the 8 default; 5 or a ceiling past 12 is extra_leases_invalid', async (t) => {
  // The prior ceiling (4) is first lifted to the new default (8), then extraLeases 2 gives 10;
  // the headroom climb (not a renewal step) carries startLease from the end lease 4 to 5, since
  // lease 4 has no headroom.
  const raised = await pcontinuationFixture.proxiedContinuationFixture(t, {
    terminalStatus: 'report_ready',
    journals: [{ generation: 1, requests: 1296, outputTokens: 400000, endLease: 4, leaseCeiling: 4 }],
  });
  const raisedResult = await raised.continuation.resumeWorkerSession(raised.id, { message: 'continue', clientMessageId: 'extra-2', extraLeases: 2, parentAgentSessionId: raised.leadId });
  assert.equal(raisedResult.accepted, true, JSON.stringify(raisedResult));
  assert.deepEqual(raised.tokenOptions[0].carry, { priorRequests: 1296, priorOutputTokens: 400000, startLease: 5, leaseCeiling: 10 });

  // extraLeases: 5 is out of range -> 400 extra_leases_invalid.
  const outOfRange = await pcontinuationFixture.proxiedContinuationFixture(t, {
    journals: [{ generation: 1, requests: 300, outputTokens: 4000, endLease: 1, leaseCeiling: 4 }],
  });
  const fiveResult = await outOfRange.continuation.resumeWorkerSession(outOfRange.id, { message: 'continue', clientMessageId: 'extra-5', extraLeases: 5, parentAgentSessionId: outOfRange.leadId });
  assert.equal(fiveResult.accepted, false);
  assert.equal(fiveResult.code, 'extra_leases_invalid');
  assert.equal(fiveResult.http_status, 400);
  assert.equal(fiveResult.message, 'extra_leases must be an integer from 1 to 4.');
  assert.deepEqual(outOfRange.tokenOptions, [], 'nothing is minted for an invalid extra_leases');

  // A prior ceiling already at the hard maximum (12) plus 1 more passes it -> extra_leases_invalid.
  const pastMax = await pcontinuationFixture.proxiedContinuationFixture(t, {
    journals: [{ generation: 1, requests: 300, outputTokens: 4000, endLease: 1, leaseCeiling: 12 }],
    extraRuntime: { lease: { generation: 1, lease: 1, ceiling: 12, renewals: [] } },
  });
  const pastMaxResult = await pastMax.continuation.resumeWorkerSession(pastMax.id, { message: 'continue', clientMessageId: 'extra-past-12', extraLeases: 1, parentAgentSessionId: pastMax.leadId });
  assert.equal(pastMaxResult.accepted, false);
  assert.equal(pastMaxResult.code, 'extra_leases_invalid');
  assert.equal(pastMaxResult.http_status, 400);
  assert.deepEqual(pastMax.tokenOptions, []);
});

test('a resume at the ceiling with headroom is accepted at the ceiling lease and never refused', async (t) => {
  const fixture = await pcontinuationFixture.proxiedContinuationFixture(t, {
    terminalStatus: 'report_ready',
    journals: [{ generation: 1, requests: 226, outputTokens: 4000, endLease: 4, leaseCeiling: 4 }],
  });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, { message: 'continue', clientMessageId: 'ceiling-headroom', parentAgentSessionId: fixture.leadId });
  assert.equal(result.accepted, true, JSON.stringify(result));
  assert.notEqual(result.code, 'task_lease_ceiling', 'headroom at the ceiling is not a refusal');
  assert.equal(fixture.tokenOptions[0].carry.startLease, 4, 'the resume is accepted at the ceiling lease');
  assert.equal(fixture.tokenOptions[0].carry.leaseCeiling, 8);
});

test('a persisted runtime ceiling is the prior ceiling, and a ledger read failure is worker_budget_storage_error', async (t) => {
  // The runtime lease ceiling (6) wins over the journal's ceiling (4) and is itself lifted to the
  // new default (8): extraLeases 2 gives 10, not 6.
  const persisted = await pcontinuationFixture.proxiedContinuationFixture(t, {
    journals: [{ generation: 1, requests: 300, outputTokens: 4000, endLease: 1, leaseCeiling: 4 }],
    extraRuntime: { lease: { generation: 1, lease: 1, ceiling: 6, renewals: [] } },
  });
  const persistedResult = await persisted.continuation.resumeWorkerSession(persisted.id, { message: 'continue', clientMessageId: 'persisted-ceiling', extraLeases: 2, parentAgentSessionId: persisted.leadId });
  assert.equal(persistedResult.accepted, true, JSON.stringify(persistedResult));
  assert.equal(persisted.tokenOptions[0].carry.leaseCeiling, 10);
  assert.equal(persisted.tokenOptions[0].carry.startLease, 1, 'end lease 1 has headroom, so the resume mints at lease 1');

  // An unreadable journal (a malformed record) blocks the resume with 409 worker_budget_storage_error.
  const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-badjournal-'));
  t.after(() => fs.rmSync(badDir, { recursive: true, force: true }));
  const badId = crypto.randomUUID();
  const badJournals = path.join(badDir, 'worker-request-budgets');
  fs.mkdirSync(badJournals, { recursive: true });
  fs.writeFileSync(path.join(badJournals, `${badId}.1.jsonl`), 'not-json\n', { mode: 0o600 });
  fs.chmodSync(badJournals, 0o700);
  // Build the fixture by hand so its row id and dataDir point at the poisoned journal.
  const transcript = path.join(badDir, 'provider.jsonl');
  fs.writeFileSync(transcript, '{}\n');
  let badRow = {
    ctm_session_id: badId, generation: 1, agent: 'claude', route_alias: 'glm-route', model: 'glm-model',
    parent_ctm_session_id: 'lead-ctm-id', terminal_at: '2026-10-01T00:00:00.000Z', terminal_status: 'report_ready',
    failure_json: '', report_path: path.join(badDir, 'worker-reports', `${badId}.md`),
    launch_json: JSON.stringify({
      cwd: badDir, agent: 'claude', harness: 'claude-code', route: 'glm-route', model: 'glm-model',
      briefPath: path.join(badDir, 'brief.md'), renderedBriefPath: path.join(badDir, 'brief.md'),
      requestPolicy: { revision: 'exec-profile-v1', maxProviderRequests: 324, maxOutputTokensTotal: 100000, maxOutputTokensPerRequest: 32000, maxConsecutiveTruncationsNoAction: 2, deadlineMs: 1800000 },
      executionProfile: { values: { maxProviderRequests: 324, maxOutputTokensTotal: 100000, deadlineMs: 1800000 } },
    }),
    runtime_json: JSON.stringify({ generation: 1 }),
  };
  const badTokenOptions = [];
  const badContinuation = S.createWorkerContinuation({
    getDeps: () => ({
      dbModule: {
        getWorkerSession: (workerId) => (workerId === badId ? badRow : null),
        getAgentSessionByCtmId: () => ({ jsonl_path: transcript, agent_session_id: 'provider-session', provider: 'claude', title: 'worker title' }),
        updateWorkerSession: (_id2, patch) => { badRow = { ...badRow, ...patch }; return true; },
      },
      // The caller-authority check: the resume caller must resolve to a live lead; supply the same
      // fixture lead so this test still reaches the journal read it exists to exercise.
      getSession: (sessId) => (sessId === badId ? { _exitCode: 1, _exited: true } : sessId === 'lead-ctm-id' ? { id: 'lead-ctm-id' } : null),
      findProjectConfig: () => ({ data: {} }),
      getDataDir: () => badDir,
      oauthProxySupervisor: { isRunning: () => true, mintWorkerToken: async (options) => { badTokenOptions.push(options); return 'fresh-token'; }, revokeWorkerToken: async () => {} },
      oauthProxyPort: () => 3999,
      resolveTranscriptSource: async () => ({ state: 'plain' }),
      readTranscriptHead: async () => '{}',
      createSession: async (options) => ({ id: badId, ...options }),
    }),
    admission: { admit: () => ({ ok: true }) },
    helpers: {
      resolveParent: (deps, parentInput) => (parentInput === 'lead-ctm-id'
        ? { parent_ctm_session_id: 'lead-ctm-id', parent_resolution: 'live' }
        : { parent_ctm_session_id: '', parent_resolution: 'unresolved' }),
      resolveRoute: async ({ route, model }) => ({ alias: route, model, baseUrl: 'http://local-proxy.invalid' }),
      waitForProxyHealth: async () => true, pushRoutesIfNeeded: async () => {}, probeUpstream: async () => {},
      reportPathForSession: () => badRow.report_path, lastMessagePathForSession: () => path.join(badDir, 'worker-reports', `${badId}.last.md`),
      resolveWorkerLaunchParams: () => ({ cmd: 'claude', args: [], env: {} }),
      tokenTtlMs: 60000,
    },
  });
  const badResult = await badContinuation.resumeWorkerSession(badId, { message: 'continue', clientMessageId: 'bad-journal', parentAgentSessionId: 'lead-ctm-id' });
  assert.equal(badResult.accepted, false);
  assert.equal(badResult.code, 'worker_budget_storage_error');
  assert.equal(badResult.http_status, 409);
  assert.deepEqual(badTokenOptions, [], 'nothing is minted when the journal cannot be read');
});

test('the resume prompt carries the exact budget sentence with the task numbers', async (t) => {
  const fixture = await pcontinuationFixture.proxiedContinuationFixture(t, {
    terminalStatus: 'report_ready',
    journals: [{ generation: 1, requests: 300, outputTokens: 4000, endLease: 1, leaseCeiling: 4 }],
  });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, { message: 'continue', clientMessageId: 'sentence', parentAgentSessionId: fixture.leadId });
  assert.equal(result.accepted, true, JSON.stringify(result));
  // The budget is host-AWAKE minutes per
  // lease, and the absolute expiry measures from THIS GENERATION's mint -- never a task-wide 24 h
  // clock, and never extended by the renewal the same sentence promises.
  const expected = 'Budget: 324 provider requests per lease; this task may use up to 2592 (300 used so far, 24 left at lease 1 of 8). Work time is host-awake time: 30 minutes per lease, so this lease allows 30 minutes of awake work; independently, this generation expires 24 hours after it was minted, and a renewal never extends that absolute expiry. A lease renews in place while you make verifiable progress (file writes), and a resume by your lead never costs one. Near the allowance CTM may ask for one final bounded response; make no new tool calls or edits after it. Write your report before you stop making changes; your lead can resume you.';
  assert.ok(fixture.launches[0].prompt.includes(` ${expected}`), `the resume prompt must end with the exact sentence, got: ${fixture.launches[0].prompt}`);
  assert.ok(fixture.launches[0].prompt.endsWith(` ${expected}`), 'the sentence is the prompt suffix');
});

// ── integration: a RESUMED generation carries the SAME current role/scope/report
// discipline an initial worker gets. The resume supplies its prompt through the one
// buildWorkerPrompt (never a second copy of its sentences), framed by the immutable-brief
// continuation line and this turn's verbatim correction, with the budget sentence still
// LAST. Nothing branches on agent/harness, so both harnesses are pinned below. ──

// The implementation discipline the worker contract names: report after the brief's acceptance
// checks, a progress checkpoint at every milestone, stop-on-denial, and the final-message
// fallback. Pinned verbatim so the RESUME prompt -- not just the builder -- is proven to carry it.
S.RESUME_DISCIPLINE_SENTENCES = [
  'Report after the acceptance checks the brief names, before any optional exploration, and update a concise progress report after each implementation or verification milestone.',
  'If you need a file your brief does not list, or an operation is denied, report the path and the required change and stop that action; never change tools, permissions or settings to bypass the denial.',
  'If the report path cannot be written, return the complete report as your final message.',
];

for (const agent of ['claude', 'codex']) {
  test(`the ${agent} resume launch prompt carries the shared worker prompt and the verbatim correction before the unchanged last-position budget suffix`, async (t) => {
    const fixture = await pcontinuationFixture.proxiedContinuationFixture(t, {
      terminalStatus: 'report_ready',
      // A Codex resume needs the observed provider thread identity this fixture's row would carry.
      extraRuntime: { providerThreadId: 'thread-observed' },
      journals: [{ generation: 1, requests: 300, outputTokens: 4000, endLease: 1, leaseCeiling: 4 }],
    });
    // The recipe's agent is read from the row, exactly as an initial launch of that harness stores it.
    fixture.getRow().agent = agent;
    const briefPath = path.join(fixture.dir, 'brief.md');
    const reportPath = fixture.reportPath;
    const message = 'apply the coordinator correction';
    const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
      message, clientMessageId: `resume-prompt-${agent}`, parentAgentSessionId: fixture.leadId,
    });
    assert.equal(result.accepted, true, JSON.stringify(result));
    const prompt = fixture.launches[0].prompt;

    // The immutable task identity leads, and the report identity is the canonical report path.
    assert.ok(prompt.startsWith(`Continue the task from the immutable brief at ${briefPath}.`), prompt);
    assert.ok(prompt.includes(`Write your report to ${reportPath} with:`), prompt);
    assert.ok(prompt.includes(`Work only inside ${fixture.dir}.`), prompt);

    // The shared builder output is embedded as-is: no third copy of the sentences in the resume path.
    const shared = S.buildWorkerPrompt({ briefPath, cwd: fixture.dir, reportPath, profile: 'implementation' });
    assert.ok(prompt.includes(shared), `the resume prompt embeds the shared worker prompt verbatim, got: ${prompt}`);
    for (const sentence of S.RESUME_DISCIPLINE_SENTENCES) {
      assert.ok(prompt.includes(sentence), `the ${agent} resume prompt must carry: ${sentence}`);
    }
    assert.equal(prompt.includes('You are a read-only review worker.'), false, 'an implementation resume never carries the review wording');

    // The correction rides verbatim, and the budget sentence is still the prompt's LAST element.
    assert.ok(prompt.includes(`Apply this correction: ${message}`), prompt);
    const suffix = S.budgetSentence({
      proxied: true,
      values: { maxProviderRequests: 324, maxOutputTokensTotal: 100000, deadlineMs: 1800000 },
      task: { lease: 1, ceiling: 8, used: 300 },
    });
    assert.ok(suffix.startsWith('Budget: 324 provider requests per lease; this task may use up to 2592 (300 used so far, 24 left at lease 1 of 8).'), suffix);
    assert.ok(prompt.endsWith(` ${suffix}`), `the budget suffix must stay the last element, got: ${prompt}`);
  });
}

test('a review resume keeps the read-only scope wording and is never given the implementation discipline', async (t) => {
  const fixture = pcontinuationFixture.continuationFixture(t, { profile: 'review', pinRevision: 9 });
  const reportPath = fixture.getRow().report_path;
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue the review', clientMessageId: 'review-prompt', workerProfile: 'review', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(result.accepted, true, JSON.stringify(result));
  assert.equal(result.worker_profile, 'review');
  const prompt = fixture.launchOptions[0].prompt;
  const recipe = JSON.parse(fixture.getRow().launch_json);

  assert.ok(prompt.startsWith(`Continue the task from the immutable brief at ${recipe.briefPath}.`), prompt);
  assert.ok(prompt.includes('You are a read-only review worker.'), prompt);
  assert.ok(prompt.includes(`Work only inside ${recipe.cwd}. You cannot and must not change any file in the workspace.`), prompt);
  assert.ok(prompt.includes(`Write your report to ${reportPath} if your tools allow it; otherwise return the complete report as your final message.`), prompt);
  assert.ok(prompt.includes('Report findings with file:line evidence, distinguishing verified facts from inferences.'), prompt);
  assert.ok(prompt.includes('Apply this correction: continue the review'), prompt);
  assert.equal(prompt.includes('You are an implementation worker'), false, 'the read-only profile never gets the implementation role sentence');
  assert.equal(prompt.includes('never change tools'), false, 'the read-only wording never inherits the implementation bypass sentence');
});

test('status carries the task-scoped lease, requests/tokens, and spend (prior + current)', async (t) => {
  const fixture = await pcontinuationFixture.proxiedContinuationFixture(t, {
    terminalStatus: 'report_ready',
    journals: [{ generation: 1, requests: 300, outputTokens: 4000, endLease: 1, leaseCeiling: 4 }],
  });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, { message: 'continue', clientMessageId: 'status-carry', parentAgentSessionId: fixture.leadId });
  assert.equal(result.accepted, true, JSON.stringify(result));
  // The resumed row's runtime now carries the carry plus this generation's live budget.
  const workerRow = JSON.parse(JSON.stringify(fixture.getRow()));
  workerRow.runtime_json = JSON.stringify({
    ...JSON.parse(workerRow.runtime_json),
    requestBudget: { requestCount: 24, knownOutputTokens: 500, spend: { usd: 0.5, pricedRequests: 2, unpricedRequests: 0 }, pricingBasis: 'model_registry' },
  });
  S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir: fixture.dir, session: null, row: { agent_role: 'worker' }, workerRow }));
  const status = S.delegateWorker.getWorkerStatus(fixture.id);
  assert.equal(status.lease.scope, 'task');
  // The status lease is the one object a lead reads to decide a resume --
  // the task totals, the recipe base per lease, and the headroom that makes a resume at
  // the ceiling acceptable. base_output_tokens is the fixture's requestPolicy value
  // (maxOutputTokensTotal 100000), not the exec-profile default.
  assert.deepEqual(status.lease, {
    current: 1, ceiling: 8, renewals: [], scope: 'task',
    base_requests: 324, base_output_tokens: 100000,
    task_requests: 324, task_output_tokens: 4500,
    headroom_requests: 2268, headroom_output_tokens: 795500, resume_accepted: true,
  });
  assert.equal(status.lease.task_requests, status.task_requests_so_far, 'the lease block and the status row read the same task requests');
  assert.equal(status.task_requests_so_far, 300 + 24);
  assert.equal(status.task_output_tokens_so_far, 4000 + 500);
  assert.equal('task_turns_so_far' in status, false);
  assert.deepEqual(status.spend, { usd: 0.5, priced_requests: 2, unpriced_requests: 0, pricing_basis: 'model_registry' });
  // Without a live snapshot the counts fall back to null, never to the bare carry.
  const withoutLive = JSON.parse(JSON.stringify(fixture.getRow()));
  withoutLive.runtime_json = JSON.stringify({ ...JSON.parse(withoutLive.runtime_json), requestBudget: null });
  S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir: fixture.dir, session: null, row: { agent_role: 'worker' }, workerRow: withoutLive }));
  const bareStatus = S.delegateWorker.getWorkerStatus(fixture.id);
  assert.equal(bareStatus.task_requests_so_far, null);
  assert.equal(bareStatus.task_output_tokens_so_far, null);
  // An unknown count leaves the headroom and the resume verdict null
  // (never a fake zero or a fake false); the recipe base is still readable.
  assert.equal(bareStatus.lease.headroom_requests, null);
  assert.equal(bareStatus.lease.resume_accepted, null);
  assert.equal(bareStatus.lease.base_requests, 324);
  assert.equal(bareStatus.lease.task_requests, null);
  assert.equal(bareStatus.lease.task_output_tokens, null);
});

test('a proxyless claude worker reports cli_reported spend from its result total_cost_usd', () => {
  pcontinuationFixture.withTempDataDir((dataDir) => {
    const id = crypto.randomUUID();
    // The real flow: the current generation's observer captured 0.22 at its own exit
    // (retireNow writes runtime.costUsd), and the prior generation kept 0.2 in
    // generations[] (priorGeneration.costUsd at resume time) -- the task sums both.
    const observer = new S.WorkerStreamObserver({ agent: 'claude' });
    observer.feed(pcontinuationFixture.jsonl({ type: 'result', subtype: 'success', is_error: false, num_turns: 2, total_cost_usd: 0.22 }));
    assert.equal(observer.costUsd, 0.22, 'the observer captured the result total_cost_usd');
    const workerRow = {
      ctm_session_id: id, generation: 2, terminal_status: 'exited',
      launch_json: JSON.stringify({ route: 'anthropic-oauth', executionProfile: { values: { maxTurns: 60 } } }),
      runtime_json: JSON.stringify({ generation: 2, costUsd: observer.costUsd, generations: [{ generation: 1, costUsd: 0.2 }] }),
    };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: null, row: { agent_role: 'worker' }, workerRow }));
    const status = S.delegateWorker.getWorkerStatus(id);
    assert.ok(Math.abs(status.spend.usd - 0.42) < 1e-9, `spend.usd sums the current and prior CLI-reported costs: ${status.spend.usd}`);
    assert.equal(status.spend.pricing_basis, 'cli_reported');
    assert.equal(status.spend.priced_requests, 0);
    assert.equal(status.spend.unpriced_requests, 0);
    assert.equal(status.task_requests_so_far, null, 'no proxy budget means no request count');
    assert.equal(status.lease, null, 'a proxyless worker has no lease');
    // And with no cost reported anywhere, spend stays null -- never a fake zero.
    const workerRowNoCost = {
      ...workerRow, runtime_json: JSON.stringify({ generation: 2, generations: [{ generation: 1, costUsd: null }] }),
    };
    S.delegateWorker.configure(pcontinuationFixture.makeDeps({ dataDir, session: null, row: { agent_role: 'worker' }, workerRow: workerRowNoCost }));
    assert.equal(S.delegateWorker.getWorkerStatus(id).spend, null);
  });
});

test('omitted profile preserves the legacy recipe and does not request an implementation policy', async (t) => {
  const fixture = pcontinuationFixture.continuationFixture(t);
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, { message: 'continue', clientMessageId: 'legacy-resume-1', parentAgentSessionId: fixture.leadId });
  assert.equal(result.accepted, true);
  assert.equal(result.worker_profile, 'legacy');
  assert.equal(fixture.tokenOptions[0].policy, null);
  assert.equal(fixture.tokenOptions[0].capabilityRevision, '');
  assert.equal(JSON.parse(fixture.getRow().launch_json).workerProfile, 'legacy');
  assert.equal(JSON.parse(fixture.getRow().runtime_json).requestBudget, null);
});

test('legacy-to-implementation resume without a capability upgrades to bounded route baseline', async (t) => {
  const fixture = pcontinuationFixture.continuationFixture(t, { capability: false });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'missing-capability-1', workerProfile: 'implementation', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(result.accepted, true);
  assert.equal(result.worker_profile, 'implementation');
  assert.equal(result.capability_revision, null);
  assert.equal(fixture.tokenOptions[0].capabilityRevision, '');
  assert.equal(fixture.tokenOptions[0].capabilityBasis, 'route-default-v1');
  assert.equal(fixture.tokenOptions[0].policy.revision, require('../../../lib/model-proxy/request-budget').BASELINE_POLICY.revision);
  assert.equal(JSON.parse(fixture.getRow().launch_json).capabilityBasis, 'route-default-v1');
});

test('new baseline implementation recipe resumes bounded under the baseline while no capability exists', async (t) => {
  const fixture = pcontinuationFixture.continuationFixture(t, { profile: 'implementation', capability: false, capabilityBasis: 'route-default-v1' });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, { message: 'continue', clientMessageId: 'baseline-resume-1', parentAgentSessionId: fixture.leadId });
  assert.equal(result.accepted, true);
  assert.equal(result.capability_revision, null);
  assert.equal(fixture.tokenOptions[0].capabilityBasis, 'route-default-v1');
  assert.equal(fixture.tokenOptions[0].policy.revision, require('../../../lib/model-proxy/request-budget').BASELINE_POLICY.revision);
});

test('same client id with a changed profile conflicts without a second launch', async (t) => {
  const fixture = pcontinuationFixture.continuationFixture(t);
  const first = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'profile-idempotency-1', workerProfile: 'implementation', parentAgentSessionId: fixture.leadId,
  });
  const replay = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'profile-idempotency-1', workerProfile: 'implementation', parentAgentSessionId: fixture.leadId,
  });
  const second = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'profile-idempotency-1', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(first.accepted, true);
  assert.equal(replay.accepted, true);
  assert.equal(replay.worker_profile, 'implementation');
  assert.equal(replay.capability_revision, '9');
  assert.equal(replay.request_budget.capabilityRevision, '9');
  assert.equal(second.code, 'client_message_id_conflict');
  assert.equal(fixture.tokenOptions.length, 1);
});

test('failed process creation restores the legacy recipe after a qualification attempt', async (t) => {
  const fixture = pcontinuationFixture.continuationFixture(t, { createFails: true });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'profile-rollback-1', workerProfile: 'implementation', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'session_setup_failed');
  assert.equal(JSON.parse(fixture.getRow().launch_json).workerProfile, 'legacy');
  assert.equal(fixture.getRow().generation, 1);
});

test('explicit implementation resume still rejects a changed pinned capability revision', async (t) => {
  const fixture = pcontinuationFixture.continuationFixture(t, { profile: 'implementation', pinRevision: 8 });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'profile-pin-1', workerProfile: 'implementation', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(result.code, 'worker_capability_changed');
  assert.deepEqual(fixture.tokenOptions, []);
});

test('implementation recipe without a capability revision fails closed before admission or token minting', async (t) => {
  const fixture = pcontinuationFixture.continuationFixture(t, { profile: 'implementation' });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'profile-unpinned-1', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(result.code, 'worker_capability_unavailable');
  assert.match(result.message, /no pinned capability revision/);
  assert.match(result.message, /^The implementation recipe for route "glm-route"/);
  assert.deepEqual(fixture.admissionCalls, []);
  assert.deepEqual(fixture.tokenOptions, []);
});

// The same pinning applies
// to a review recipe, and the refusal names the profile the recipe actually carries.
test('a review recipe without a pinned capability revision fails closed naming the review profile', async (t) => {
  const fixture = pcontinuationFixture.continuationFixture(t, { profile: 'review' });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue the review', clientMessageId: 'review-unpinned-1', workerProfile: 'review', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(result.code, 'worker_capability_unavailable');
  assert.match(result.message, /no pinned capability revision/);
  assert.match(result.message, /^The review recipe for route "glm-route"/);
  assert.deepEqual(fixture.admissionCalls, []);
  assert.deepEqual(fixture.tokenOptions, []);
});

// ── Resume rules for the read-only `review` profile ──

test('a review worker resumed as review is not blocked by the profile rule', async (t) => {
  const fixture = pcontinuationFixture.continuationFixture(t, { profile: 'review', pinRevision: 9 });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue the review', clientMessageId: 'review-resume-1', workerProfile: 'review', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(result.accepted, true);
  assert.equal(result.worker_profile, 'review');
  assert.equal(result.capability_revision, '9');
  assert.equal(fixture.tokenOptions.length, 1);
  assert.equal(JSON.parse(fixture.getRow().launch_json).workerProfile, 'review');
});

test('a review worker resumed as implementation is refused with worker_profile_downgrade', async (t) => {
  const fixture = pcontinuationFixture.continuationFixture(t, { profile: 'review', pinRevision: 9 });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'review-to-impl-1', workerProfile: 'implementation', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'worker_profile_downgrade');
  assert.equal(result.status, 'blocked');
  assert.deepEqual(fixture.tokenOptions, []);
});

test('an implementation worker resumed as review is refused with worker_profile_downgrade', async (t) => {
  const fixture = pcontinuationFixture.continuationFixture(t, { profile: 'implementation', pinRevision: 9 });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'impl-to-review-1', workerProfile: 'review', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'worker_profile_downgrade');
  assert.deepEqual(fixture.tokenOptions, []);
});

// A review recipe
// re-resolves its stored route/model on EVERY resume, exactly like an implementation one -- also
// when the recipe carries no pinned capability revision (a `route-default-v1` basis, which
// forLaunch produces for a route with no capability record). A route that no longer resolves
// identically is refused with worker_recipe_mismatch rather than silently relaunched.
test('a review recipe without a pinned revision still re-resolves its route on resume', async (t) => {
  const fixture = pcontinuationFixture.continuationFixture(t, {
    profile: 'review', capability: false, capabilityBasis: 'route-default-v1',
    resolveRoute: async ({ model }) => ({ alias: 'renamed-route', model, baseUrl: 'http://local-proxy.invalid', workerCapabilities: [] }),
  });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue the review', clientMessageId: 'review-route-mismatch-1', workerProfile: 'review', parentAgentSessionId: fixture.leadId,
  });
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'worker_recipe_mismatch');
  assert.equal(result.message, 'Stored worker route/model no longer resolves identically.');
  assert.deepEqual(fixture.admissionCalls, [], 'refused before admission');
  assert.deepEqual(fixture.tokenOptions, [], 'refused before any token was minted');
});

test('worker event publisher records diagnostics and delivers only to subscribed clients of the parent', () => {
  const diagnostics = [];
  const deliveries = [];
  const parent = { readyState: 1, id: 'parent' };
  const unrelated = { readyState: 1, id: 'unrelated' };
  const closedParent = { readyState: 3, id: 'parent' };
  const publish = S.createWorkerEventPublisher({
    recordSessionDiagnostic: (...args) => diagnostics.push(args),
    getClients: () => [parent, unrelated, closedParent],
    isSubscribed: (client, parentId) => client.id === parentId,
    send: (client, payload) => deliveries.push({ client, payload }),
  });
  const receipt = { ctm_session_id: 'worker-1', worker_id: 'worker-1', parent_ctm_session_id: 'parent', kind: 'started' };
  publish(receipt);
  assert.deepEqual(diagnostics, [['parent', 'worker-event-receipt', receipt]]);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].client, parent);
  assert.deepEqual(JSON.parse(deliveries[0].payload), { type: 'worker-event', receipt });
});

test('worker event publisher uses the worker id for diagnostics when there is no parent and sends no websocket event', () => {
  const diagnostics = [];
  const deliveries = [];
  const publish = S.createWorkerEventPublisher({
    recordSessionDiagnostic: (...args) => diagnostics.push(args),
    getClients: () => [{ readyState: 1, id: 'worker-2' }],
    isSubscribed: () => true,
    send: (...args) => deliveries.push(args),
  });
  const receipt = { worker_id: 'worker-2', ctm_session_id: 'worker-2', parent_ctm_session_id: '' };
  publish(receipt);
  assert.deepEqual(diagnostics, [['worker-2', 'worker-event-receipt', receipt]]);
  assert.deepEqual(deliveries, []);
});

test('stampRestoredWorkerMarkers carries the durable terminal_at ("" when live) as _workerTerminalAt', () => {
  const live = S.stampRestoredWorkerMarkers({}, { agent: 'claude', terminal_at: '' });
  assert.equal(live._workerTerminalAt, '');
  assert.equal(!!live._workerTerminalAt, false);
  const done = S.stampRestoredWorkerMarkers({}, { agent: 'claude', terminal_at: '2026-10-10T00:00:00.000Z' });
  assert.equal(done._workerTerminalAt, '2026-10-10T00:00:00.000Z');
  assert.equal(S.stampRestoredWorkerMarkers({}, null)._workerTerminalAt, '');
});

test('restored worker markers preserve provider metadata and safely default malformed or missing recipes', () => {
  const codex = { model_selected: 'old' };
  S.stampRestoredWorkerMarkers(codex, {
    agent: 'codex', parent_ctm_session_id: 'parent-codex', route_alias: 'route-codex', model: 'gpt-5',
    launch_json: JSON.stringify({ harness: 'codex-cli', workerProfile: 'implementation' }),
  });
  assert.equal(codex.agentRole, 'worker');
  assert.equal(codex._parentAgentSessionId, 'parent-codex');
  assert.equal(codex._workerAlias, 'route-codex');
  assert.equal(codex._workerAgent, 'codex');
  assert.equal(codex.model_selected, 'gpt-5');
  assert.equal(codex._workerHarness, 'codex-cli');
  assert.equal(codex._workerProfile, 'implementation');

  for (const launchJson of ['', 'null', '[]', '{bad json']) {
    const claude = {};
    S.stampRestoredWorkerMarkers(claude, { agent: 'claude', parent_ctm_session_id: '', route_alias: 'route-claude', model: 'sonnet', launch_json: launchJson });
    assert.equal(claude.agentRole, 'worker');
    assert.equal(claude._workerAgent, 'claude');
    assert.equal(claude._workerHarness, 'claude-code');
    assert.equal(claude._workerProfile, 'legacy');
    assert.equal(claude._workerAlias, 'route-claude');
    assert.equal(claude.model_selected, 'sonnet');
  }
});


// A resume re-issues the worker's scope. `owned_paths` is a COMPLETE replacement list, validated by
// the brief manifest's own rules, and it is the only channel: a file named only in the resume prose
// earns no Edit(//…) rule. Every refusal happens before the lock's receipt, the token mint, the
// session create and the generation advance, so a refused resume launches nothing.

const resolveLaunchParams = require('../../../lib/create/resolve-launch-params').resolveWorkerLaunchParams;

// Claude Code's absolute-path rule form: `//` + the absolute path with its leading slash dropped.
const editRule = (absPath) => `Edit(/${absPath})`;
// The worker's private TMPDIR is its writable scratch root:
// one `Edit(//<root>/**)` rule follows the owned and report rules.
const { workerScratchRoot } = require('../../../lib/create/resolve-launch-params');
const scratchRule = (fixture) => editRule(`${workerScratchRoot(fixture.getRow().report_path)}/**`);

// The real resolver, so the resume's own effective list is what produces the argv rules (the
// fixture's launch-params helper is a stub that records the options).
function renderedEditRules(fixture, options) {
  return resolveLaunchParams({
    agent: 'claude', alias: 'glm-route', model: 'glm-model', token: `ctmw_${'5'.repeat(32)}`, proxyPort: 3999,
    briefPath: path.join(fixture.dir, 'brief.md'), cwd: fixture.dir, reportPath: fixture.getRow().report_path,
    claudeVersion: '2.1.296', ownedPaths: options.ownedPaths, prompt: options.prompt, workerProfile: options.workerProfile,
  }).allowedTools.filter((tool) => tool.startsWith('Edit('));
}

// Every refusal is proved inert: no row write (so no generation advance, no launch_json change), no
// token minted, no session create, no launch-params call.
async function refusedResume(t, fixtureOptions, requestArgs, { code, httpStatus }) {
  const fixture = pcontinuationFixture.continuationFixture(t, fixtureOptions);
  const rowBefore = JSON.stringify(fixture.getRow());
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: `${code}`, parentAgentSessionId: fixture.leadId, ...requestArgs,
  });
  assert.equal(result.accepted, false);
  assert.equal(result.code, code);
  assert.equal(result.http_status, httpStatus);
  assert.equal(JSON.stringify(fixture.getRow()), rowBefore, 'no row write: the generation does not advance');
  assert.equal(fixture.rowWrites.length, 0);
  assert.equal(fixture.tokenOptions.length, 0);
  assert.equal(fixture.sessionCreates.length, 0);
  assert.equal(fixture.launchOptions.length, 0, 'no process start');
  return result;
}

test('a resume with owned_paths re-issues the scope -- the new list renders the rules, the recipe persists it, runtime.scope keeps the old one', async (t) => {
  // `pinRevision` because an implementation/review recipe must carry its pinned capability revision
  // (same fixture shape as the dsh refusal test above) -- a legacy recipe would be refused earlier.
  const fixture = pcontinuationFixture.continuationFixture(t, { profile: 'implementation', pinRevision: '9', ownedPaths: ['old.js', 'legacy.js'] });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'You may also edit b.js and a.js.', clientMessageId: 'scope-1', workerProfile: 'implementation',
    parentAgentSessionId: fixture.leadId, ownedPaths: ['b.js', 'a.js'],
  });
  assert.equal(result.accepted, true);
  assert.deepEqual(result.owned_paths, ['a.js', 'b.js'], 'the response carries the effective (normalised) list');
  assert.equal(result.owned_paths_changed, true);
  assert.equal(JSON.parse(fixture.getRow().launch_json).ownedPaths.length, 2);
  assert.deepEqual(JSON.parse(fixture.getRow().launch_json).ownedPaths, ['a.js', 'b.js'], 'the effective list is what the recipe persists');
  const scope = JSON.parse(fixture.getRow().runtime_json).scope;
  assert.equal(scope.generation, 2);
  assert.deepEqual(scope.ownedPaths, ['a.js', 'b.js']);
  assert.deepEqual(scope.previous, ['old.js', 'legacy.js'], 'scope.previous is the generation-1 list');
  assert.equal(typeof scope.at_ms, 'number');
  assert.deepEqual(fixture.launchOptions[0].ownedPaths, ['a.js', 'b.js'], 'the relaunch renders its rules from the effective list');
  assert.deepEqual(renderedEditRules(fixture, fixture.launchOptions[0]),
    [editRule(`${fixture.dir}/a.js`), editRule(`${fixture.dir}/b.js`), editRule(fixture.getRow().report_path), scratchRule(fixture)]);
});

test('a resume with no owned_paths keeps the stored scope and reports changed=false', async (t) => {
  const fixture = pcontinuationFixture.continuationFixture(t, { profile: 'implementation', pinRevision: '9', ownedPaths: ['a.js', 'b.js'] });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue the same task', clientMessageId: 'scope-unchanged', workerProfile: 'implementation',
    parentAgentSessionId: fixture.leadId,
  });
  assert.equal(result.accepted, true);
  assert.deepEqual(result.owned_paths, ['a.js', 'b.js'], 'today\'s list, reported rather than replaced');
  assert.equal(result.owned_paths_changed, false);
  assert.deepEqual(JSON.parse(fixture.getRow().launch_json).ownedPaths, ['a.js', 'b.js']);
  assert.equal(JSON.parse(fixture.getRow().runtime_json).scope, undefined, 'nothing was re-issued, so no scope record is written');
  assert.deepEqual(fixture.launchOptions[0].ownedPaths, ['a.js', 'b.js']);
  assert.deepEqual(renderedEditRules(fixture, fixture.launchOptions[0]),
    [editRule(`${fixture.dir}/a.js`), editRule(`${fixture.dir}/b.js`), editRule(fixture.getRow().report_path), scratchRule(fixture)]);
});

test('owned_paths outside cwd, an empty list on an implementation worker and any list on a review worker are refused with no launch', async (t) => {
  const outside = await refusedResume(t, { profile: 'implementation', pinRevision: '9', ownedPaths: ['a.js'] },
    { workerProfile: 'implementation', ownedPaths: ['../escape.js'] },
    { code: 'brief_owned_path_outside_cwd', httpStatus: 400 });
  assert.ok(outside.details.paths.includes('../escape.js'), 'the refusal names the offending entry');

  await refusedResume(t, { profile: 'implementation', pinRevision: '9', ownedPaths: ['a.js'] },
    { workerProfile: 'implementation', ownedPaths: [] },
    { code: 'resume_owned_paths_empty', httpStatus: 400 });

  const review = await refusedResume(t, { profile: 'review', pinRevision: '9' },
    { workerProfile: 'review', ownedPaths: ['a.js'] },
    { code: 'resume_owned_paths_review', httpStatus: 400 });
  assert.match(review.message, /owns no files/);
  // ...and the same review worker resumes fine with no list at all (owning nothing is its normal state).
  const reviewNoList = await pcontinuationFixture.continuationFixture(t, { profile: 'review', pinRevision: '9' });
  const acceptedReview = await reviewNoList.continuation.resumeWorkerSession(reviewNoList.id, {
    message: 'continue', clientMessageId: 'review-no-list', workerProfile: 'review', parentAgentSessionId: reviewNoList.leadId,
  });
  assert.equal(acceptedReview.accepted, true);
  assert.deepEqual(acceptedReview.owned_paths, []);
  assert.equal(acceptedReview.owned_paths_changed, false);

  // An entry the manifest cannot read as one path comes back with the parser's own code.
  await refusedResume(t, { profile: 'implementation', pinRevision: '9', ownedPaths: ['a.js'] },
    { workerProfile: 'implementation', ownedPaths: ['src/*.js'] },
    { code: 'brief_owned_files_invalid', httpStatus: 400 });
});

test('owned_paths naming a file a live worker already owns is a 409 naming that worker and the shared path', async (t) => {
  const result = await refusedResume(t,
    {
      profile: 'implementation', pinRevision: '9', ownedPaths: ['a.js'],
      liveRows: (dir) => [
        { ctm_session_id: 'other-worker', terminal_at: '', launch_json: JSON.stringify({ cwd: dir, ownedPaths: ['b.js', 'shared.js'] }) },
        // A worker on another checkout, and a finished worker, own nothing here.
        { ctm_session_id: 'elsewhere-worker', terminal_at: '', launch_json: JSON.stringify({ cwd: `${dir}-other`, ownedPaths: ['c.js'] }) },
        { ctm_session_id: 'done-worker', terminal_at: '2026-10-01T00:00:00.000Z', launch_json: JSON.stringify({ cwd: null, ownedPaths: ['shared.js'] }) },
      ],
    },
    { workerProfile: 'implementation', ownedPaths: ['a.js', 'shared.js'] },
    { code: 'worker_scope_overlap', httpStatus: 409 });
  assert.equal(result.live_ctm_session_id, 'other-worker', 'the SAME-cwd worker owns it');
  assert.deepEqual(result.paths, ['shared.js']);
  assert.match(result.next_step, /memda_stop_worker/);
});

test('a path named only in the resume message earns no Edit(//…) rule', async (t) => {
  const fixture = pcontinuationFixture.continuationFixture(t, { profile: 'implementation', pinRevision: '9', ownedPaths: ['a.js'] });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'You may also edit src/promised.js.', clientMessageId: 'prose-grant', workerProfile: 'implementation',
    parentAgentSessionId: fixture.leadId, ownedPaths: ['a.js'],
  });
  assert.equal(result.accepted, true);
  assert.deepEqual(result.owned_paths, ['a.js']);
  const options = fixture.launchOptions[0];
  assert.ok(options.prompt.includes('src/promised.js'), 'the message reaches the worker -- as text');
  const rules = renderedEditRules(fixture, options);
  assert.deepEqual(rules, [editRule(`${fixture.dir}/a.js`), editRule(fixture.getRow().report_path), scratchRule(fixture)]);
  assert.ok(!rules.some((rule) => rule.includes('promised.js')), 'prose grants nothing');
});
