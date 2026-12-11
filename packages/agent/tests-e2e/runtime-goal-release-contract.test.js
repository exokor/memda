'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('../../../node_modules/better-sqlite3');

const { testFetch } = require('../../../tools/test-http');
const { createRuntimeGoalApi } = require('@memda/ctm/lib/runtime-goal-api');
const { createRuntimeGoalInputKeyring } = require('@memda/ctm/lib/runtime-goal-input-keyring');
const { RuntimeGoalStore } = require('@memda/ctm/lib/runtime-goal-store');
const { createPrivacySafeLifecycleTelemetry } = require('@memda/ctm/lib/privacy-safe-lifecycle-telemetry');
const { BrowserSessionRegistry } = require('@memda/ctm/lib/browser-session-registry');
const { BrowserSessionBroker } = require('@memda/ctm/lib/browser-session-broker');
const { GoalControllerCheckpointError } = require('../coding/goal/goal-controller');
const { stableInteractionId } = require('../coding/goal/external-interaction-broker');
const { RecoveryHarness, schema, contract } = require('../tests/helpers/goal-controller-recovery-harness');

const CORRELATION = { providerTurnId: 'provider-turn-1', toolCallId: 'tool-call-1' };
const keyring = () => createRuntimeGoalInputKeyring({ activeKid: 'v1', keys: { v1: Buffer.alloc(32, 31) } });

async function listen(api) {
  const server = http.createServer(async (req, res) => {
    const handled = await api.handle(req, res, new URL(req.url, 'http://localhost'));
    if (!handled) { res.writeHead(404); res.end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)) };
}

function createWaitingInteractionStore(root) {
  const db = new Database(path.join(root, 'goal.db'));
  schema(db);
  const store = new RuntimeGoalStore(db, { clock: () => 1_000, inputKeyring: keyring() });
  let goal = store.createOrResume({ goalId: 'goal-auth', ctmSessionId: 'session-auth',
    sourceRuntimeTurnId: 'turn-auth', currentActivationTurnId: 'turn-auth', contract: contract(),
    expectedVersion: 0, idempotencyKey: 'admit-auth' });
  goal = store.acquireLease(goal.goalId, { expectedVersion: goal.version, idempotencyKey: 'lease-auth',
    owner: 'worker-auth', ttlMs: 10_000 });
  goal = store.startAttempt(goal.goalId, { expectedVersion: goal.version, idempotencyKey: 'attempt-auth',
    leaseOwner: 'worker-auth', leaseToken: goal.leaseToken, activationTurnId: 'turn-auth',
    providerRunId: 'provider-auth', startRevision: 1 });
  const continuationArgs = { ref: 'rubric' };
  const continuation = { operationName: 'read-rubric', args: continuationArgs,
    argsDigest: crypto.createHash('sha256').update(JSON.stringify(continuationArgs)).digest('hex'),
    retryOperationRef: `continuation_${crypto.createHash('sha256').update(JSON.stringify({
      operationName: 'read-rubric', ...CORRELATION,
    })).digest('hex')}`, callIdentity: { ...CORRELATION } };
  goal = store.finishAttempt(goal.goalId, { expectedVersion: goal.version, idempotencyKey: 'finish-auth',
    leaseOwner: 'worker-auth', leaseToken: goal.leaseToken, attemptNo: 1, status: 'finished',
    endRevision: 1, stopKind: 'waiting_input', result: { goalId: goal.goalId, attemptNo: 1,
      providerRunId: 'provider-auth', stopKind: 'waiting_input', candidateAnswer: null, emittedEvents: [],
      providerStopReason: 'tool_wait', waitState: { kind: 'input', requestId: 'auth-request', detail: {
        interactionKind: 'external_auth', ...CORRELATION, source: 'atlassian_equivalent',
        origin: 'https://docs.example.test', displayUrl: 'https://docs.example.test/rubric',
        message: 'Sign in to continue.', allowedActions: ['retry', 'paste', 'upload', 'cancel'],
        completion: { mode: 'manual_retry', retryOperationRef: continuation.retryOperationRef,
          operationName: continuation.operationName, argsDigest: continuation.argsDigest }, continuation,
      } }, error: null, toolEvents: [], changedFiles: [], usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
      modelTodos: [], modelTransitionProposal: null, modelBlockerText: null } });
  const interactionId = stableInteractionId(goal.goalId, 1, CORRELATION.providerTurnId, CORRELATION.toolCallId);
  const interaction = store.createExternalInteraction(goal.goalId, { expectedVersion: goal.version,
    leaseOwner: 'worker-auth', leaseToken: goal.leaseToken, interactionId, attemptNo: 1,
    ...CORRELATION, requestId: 'auth-request', kind: 'external_auth', source: 'atlassian_equivalent',
    origin: 'https://docs.example.test', displayUrl: 'https://docs.example.test/rubric',
    message: 'Sign in to continue.', browser: { mode: 'managed', contextId: 'context-auth',
      pageId: 'page-auth', navigationEpoch: 1, leaseGeneration: 'lease-browser', controlOwner: 'none' },
    completion: { mode: 'manual_retry', retryOperationRef: continuation.retryOperationRef,
      operationName: continuation.operationName, argsDigest: continuation.argsDigest }, continuation,
    allowedActions: ['retry', 'paste', 'upload', 'cancel'], idempotencyKey: 'interaction-auth-create' });
  return { db, store, interaction };
}

test('release contract composes durable restart, auth contention/cancel, verifier absence, and browser outage', async (t) => {
  await t.test('real SQLite controller restarts from durable facts exactly once', async () => {
    const harness = new RecoveryHarness({ crashAfter: 'after_evidence' });
    t.after(() => { try { harness.db.close(); } catch {} fs.rmSync(harness.tmpDir, { recursive: true, force: true }); });
    await assert.rejects(harness.first.drive('goal-recovery'), GoalControllerCheckpointError);
    harness.advancePastLease();
    assert.equal((await harness.restart().drive('goal-recovery')).status, 'completed');
    assert.equal(harness.durableFactsAreUnique(), true);
  });

  await t.test('real SQLite API resolves one concurrent auth cancellation and reports lifecycle metrics', async (st) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-api-contract-'));
    const { db, store, interaction } = createWaitingInteractionStore(root);
    st.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
    assert.equal(interaction.interactionId,
      stableInteractionId('goal-auth', 1, CORRELATION.providerTurnId, CORRELATION.toolCallId));
    const events = []; const metrics = [];
    const telemetry = createPrivacySafeLifecycleTelemetry({ onEvent: (event) => events.push(event),
      onMetric: (metric) => metrics.push(metric) });
    const api = createRuntimeGoalApi({ store, token: 'contract-token', telemetry,
      resolveInteractionAction: async () => ({ terminal: true, cancel: true, action: 'cancel', source: 'cancelled' }) });
    const server = await listen(api); st.after(server.close);
    const headers = { authorization: 'Bearer contract-token', 'x-ctm-session-id': 'session-auth',
      'content-type': 'application/json' };
    const request = () => testFetch(`${server.url}/api/memda/coding/interactions/${interaction.interactionId}/action`, {
      method: 'POST', headers, body: JSON.stringify({ action: 'cancel', expectedVersion: interaction.version,
        idempotencyKey: 'cancel-auth-once' }),
    });
    const responses = await Promise.all([request(), request()]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
    assert.equal(store.getExternalInteraction(interaction.interactionId, { ctmSessionId: 'session-auth' }).status, 'cancelled');
    assert.ok(events.some((event) => event.type === 'interaction.resolved'));
    assert.ok(metrics.some((metric) => metric.name === 'interaction_resolution'));
  });

  await t.test('absent source verifier persists not-run and never projects verification_failed', async () => {
    const harness = new RecoveryHarness();
    t.after(() => { try { harness.db.close(); } catch {} fs.rmSync(harness.tmpDir, { recursive: true, force: true }); });
    const metrics = [];
    harness.first.autoContinueEnabled = false;
    harness.first.lifecycleTelemetry = { emit() {}, increment: (name, value, labels) => metrics.push({ name, value, labels }) };
    harness.first.verificationPlanner = { plan: async ({ workspaceRevision }) => ({ planId: 'absent', required: true,
      reason: 'no_safe_verifier', workspaceRevision, checks: [] }) };
    harness.first.verificationRunner = { run: async (plan) => ({ required: true, status: 'not_run',
      reason: 'no_safe_verifier', planId: plan.planId, workspaceRevision: plan.workspaceRevision, checks: [] }) };
    await harness.first.drive('goal-recovery');
    const snapshot = harness.snapshot();
    assert.equal(snapshot.verificationFacts.at(-1).status, 'not_run');
    assert.doesNotMatch(JSON.stringify(snapshot), /verification_failed/);
    assert.ok(metrics.some((metric) => metric.name === 'code_changes_no_verifier'));
  });

  await t.test('managed browser outage emits a failed browser-open event without exposing the URL', async (st) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-browser-contract-'));
    const events = [];
    const telemetry = createPrivacySafeLifecycleTelemetry({ onEvent: (event) => events.push(event) });
    const registry = new BrowserSessionRegistry({ filePath: path.join(root, 'registry.json'), dataDir: root, keyring: keyring() });
    const broker = new BrowserSessionBroker({ registry, dataDir: root, telemetry, adapter: {
      open: async () => { throw Object.assign(new Error('browser unavailable token=secret'), { code: 'BROWSER_UNAVAILABLE' }); },
      navigate: async () => {}, observe: async () => {}, close: async () => {},
    } });
    st.after(async () => { await broker.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const created = await broker.createContext({ ctmSessionId: 'session-browser', interactionId: 'interaction-browser',
      ...CORRELATION, url: 'https://docs.example.test/private?token=secret' });
    const granted = await broker.grantOrigin({ ctmSessionId: 'session-browser', ...CORRELATION,
      contextId: created.ref.contextId, origin: 'https://docs.example.test', consentProof: {
        interactionId: 'interaction-browser', contractVersion: 1, action: 'approve', contextId: created.ref.contextId,
        origin: 'https://docs.example.test', capability: 'origin_read', ctmSessionId: 'session-browser',
        requestDigest: created.requiredGrant.requestDigest, ...CORRELATION,
      } });
    await assert.rejects(() => broker.navigate({ ctmSessionId: 'session-browser', ...CORRELATION, ...granted.ref,
      url: 'https://docs.example.test/private?token=secret' }), { code: 'BROWSER_UNAVAILABLE' });
    const opened = events.find((event) => event.type === 'interaction.browser_opened');
    assert.equal(opened.success, false);
    assert.equal(opened.errorClass, 'unavailable');
    assert.doesNotMatch(JSON.stringify(events), /private|token|secret/i);
  });
});
