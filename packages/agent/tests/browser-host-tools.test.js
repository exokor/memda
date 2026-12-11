'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createBrowserToolDefinitions, createBrowserNavigateContinuationOperation,
  createBrowserActionContinuationOperations } = require('../coding/browser/browser-tools');
const { ContinuationResolverRegistry } = require('../coding/goal/continuation-resolver-registry');
const { CodingRunController } = require('../coding/coding-run-controller');
const { ToolExecutionController } = require('../coding/tool-execution-controller');
const { interactionRequest, stableInteractionId } = require('../coding/goal/external-interaction-broker');

test('browser.navigate first use produces correlated durable exact-origin consent signal', async () => {
  const tools = createBrowserToolDefinitions({ client: {
    createContext: async () => ({ ref: { contextId: 'ctx', pageId: 'page', navigationEpoch: 0, leaseGeneration: 'lease' },
      requiredGrant: { origin: 'https://example.test', capability: 'origin_read' } }),
  } });
  const result = await tools.find((tool) => tool.name === 'browser_navigate').execute({ url: 'https://example.test/x' }, {});
  assert.equal(result.auth_required, true);
  assert.equal(result.code, 'BROWSER_ORIGIN_GRANT_REQUIRED');
  assert.equal(result.origin, 'https://example.test');
  assert.equal(result.browser.requiredCapability, 'origin_read');
  assert.equal(result.completion.operationName, 'browser.navigate');
});

test('production CodingRunController registers browser.navigate as audited replayable continuation', () => {
  const controller = new CodingRunController({ runAgentLoop: async () => ({ success: true }), workspaceRevisionSupport: async () => ({ supported: true }) });
  const binding = controller.continuationResolverRegistry.createBinding({
    operationName: 'browser.navigate', providerTurnId: 'turn', toolCallId: 'call',
    args: { ctmSessionId: 'session', contextId: 'ctx', pageId: 'page', navigationEpoch: 1,
      leaseGeneration: 'lease', origin: 'https://example.test', url: 'https://example.test/' },
  });
  assert.equal(binding.operationName, 'browser.navigate');
  assert.match(binding.retryOperationRef, /^continuation_[a-f0-9]{64}$/);
  assert.equal(typeof controller.interactionActionResolver?.resolve, 'function');
  assert.equal(typeof controller.externalAuthResolver?.resolveFallback, 'function');
});

test('browser continuation consumes recovered page identity and then replays durable receipt', async () => {
  let calls = 0;
  const operation = createBrowserNavigateContinuationOperation({ clientFactory: () => ({
    async grantOrigin() { return { ref: { contextId: 'ctx', pageId: 'old', navigationEpoch: 1, leaseGeneration: 'old-lease' } }; },
    async navigate(_contextId, args) {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('recovered'), { code: 'BROWSER_RECOVERED_REFERENCE_STALE',
        details: { ref: { pageId: 'fresh', navigationEpoch: 2, leaseGeneration: 'fresh-lease' } } });
      assert.equal(args.pageId, 'fresh');
      return { ref: { contextId: 'ctx', pageId: 'fresh', navigationEpoch: 3, leaseGeneration: 'fresh-lease' },
        origin: 'https://example.test', receiptId: 'receipt-1' };
    },
  }) });
  const registry = new ContinuationResolverRegistry({ operations: [operation] });
  const binding = registry.createBinding({ operationName: 'browser.navigate', providerTurnId: 'turn', toolCallId: 'call',
    args: { ctmSessionId: 'session', contextId: 'ctx', pageId: 'old', navigationEpoch: 1,
      leaseGeneration: 'old-lease', origin: 'https://example.test', url: 'https://example.test/' } });
  const resolved = await registry.resolve({ ...binding, idempotencyKey: 'idem' });
  assert.equal(resolved.receipt.receiptId, 'receipt-1');
  assert.equal(resolved.receipt.idempotencyKey, 'idem');
  assert.equal(resolved.receipt.operationName, 'browser.navigate');
  assert.equal(resolved.receipt.argsDigest, binding.argsDigest);
  assert.match(resolved.receipt.resultDigest, /^[a-f0-9]{64}$/);
  assert.match(resolved.result.text, /fresh/);
  assert.equal(calls, 2);
});

test('continuation rejects a receipt replay that is not bound to the exact typed call and result', async () => {
  const registry = new ContinuationResolverRegistry({ operations: [{
    operationName: 'browser.exact', replayable: true, idempotent: true,
    executeOnce: async ({ idempotencyKey }) => ({
      result: { text: 'exact result', source: 'browser.exact' },
      receipt: { receiptId: 'receipt-exact', idempotencyKey,
        operationName: 'browser.other', argsDigest: '0'.repeat(64), resultDigest: '0'.repeat(64) },
    }),
  }] });
  const binding = registry.createBinding({ operationName: 'browser.exact', providerTurnId: 'turn', toolCallId: 'call',
    args: { contextId: 'ctx' } });
  await assert.rejects(() => registry.resolve({ ...binding, idempotencyKey: 'idem-exact' }),
    { code: 'GOAL_CONTINUATION_RECEIPT_INVALID' });
});

test('actual tool execution parks typed origin consent with host reference in immutable continuation', async () => {
  let createInput = null;
  const definition = createBrowserToolDefinitions({ client: {
    createContext: async (input) => { createInput = input; return ({ ref: { contextId: 'ctx-host', pageId: 'page-host', navigationEpoch: 0,
      leaseGeneration: 'lease-host' }, origin: 'https://example.test',
    requiredGrant: { origin: 'https://example.test', capability: 'origin_read' } }); },
  } })[0];
  const continuationResolverRegistry = new ContinuationResolverRegistry({ operations: [
    createBrowserNavigateContinuationOperation({ clientFactory: () => ({ grantOrigin() {}, navigate() {} }) }),
  ] });
  const controller = new ToolExecutionController({ handlePermissions: false, deferInteractiveWait: true,
    sessionId: 'session-1', continuationResolverRegistry,
    toolRegistry: { execute: (name, args, ctx) => definition.execute(args, ctx) } });
  await assert.rejects(() => controller.execute({ id: 'tool-call-authoritative', name: 'browser_navigate',
    input: { url: 'https://example.test/rubric', callId: 'model-spoof', interactionId: 'model-spoof' } }, {
    goalId: 'goal-authoritative', attemptNo: 3,
    providerTurnId: 'provider-turn-authoritative', ctmViewSessionId: 'ctm-session-1',
  }), (error) => {
    const detail = error.waitState?.detail;
    assert.equal(detail.interactionKind, 'pending_origin_consent');
    assert.deepEqual(detail.allowedActions, ['approve', 'cancel']);
    assert.equal(detail.continuation.args.contextId, 'ctx-host');
    assert.equal(detail.continuation.args.pageId, 'page-host');
    assert.equal(detail.continuation.args.origin, 'https://example.test');
    assert.equal(Object.hasOwn(detail.continuation.args, 'callId'), false);
    assert.deepEqual(detail.continuation.callIdentity, {
      providerTurnId: 'provider-turn-authoritative', toolCallId: 'tool-call-authoritative',
    });
    const expected = stableInteractionId('goal-authoritative', 3, 'provider-turn-authoritative', 'tool-call-authoritative');
    assert.equal(createInput.interactionId, expected);
    assert.notEqual(createInput.interactionId, 'model-spoof');
    const durable = interactionRequest({ goal: { goalId: 'goal-authoritative', version: 1 } }, {
      attemptNo: 3, result: { waitState: error.waitState },
    });
    assert.equal(durable.interactionId, expected);
    return error.attemptWait === true;
  });
});

test('bounded browser tool catalog exposes every approved operation and strips model correlation', async () => {
  const calls = [];
  const client = { action: async (contextId, input) => { calls.push([contextId, input]); return { result: { ok: true } }; } };
  const tools = createBrowserToolDefinitions({ client });
  assert.deepEqual(tools.map((tool) => tool.name), ['browser_navigate', 'browser_observe', 'browser_click',
    'browser_type', 'browser_select', 'browser_scroll', 'browser_wait_for', 'browser_download', 'browser_upload',
    'browser_attach_external', 'browser_revoke_external']);
  await tools.find((tool) => tool.name === 'browser_click').execute({ contextId: 'ctx', pageId: 'page',
    navigationEpoch: 1, leaseGeneration: 'lease', snapshotRevision: 'snapshot_1',
    target: { ref: 'node_1', navigationEpoch: 1 },
    providerTurnId: 'spoof', toolCallId: 'spoof' }, { providerTurnId: 'turn-authoritative', toolCallId: 'call-authoritative' });
  assert.equal(Object.hasOwn(calls[0][1], 'providerTurnId'), false);
  assert.equal(calls[0][1].operation, 'click');
  assert.match(calls[0][1].idempotencyKey, /^browser_action_[a-f0-9]{64}$/);
  const clickSchema = tools.find((tool) => tool.name === 'browser_click').input_schema;
  assert.ok(clickSchema.required.includes('snapshotRevision'));
  assert.equal(Object.hasOwn(clickSchema.properties, 'approvalInteractionId'), false);
});

test('production continuation registry resumes a bounded browser call exactly once by immutable operation name', async () => {
  const controller = new CodingRunController({ runAgentLoop: async () => ({ success: true }), workspaceRevisionSupport: async () => ({ supported: true }) });
  const binding = controller.continuationResolverRegistry.createBinding({ operationName: 'browser.click',
    providerTurnId: 'turn-action', toolCallId: 'call-action', args: { ctmSessionId: 'session', contextId: 'ctx',
      pageId: 'page', navigationEpoch: 2, leaseGeneration: 'lease', target: { ref: 'dom:1', navigationEpoch: 2 } } });
  assert.equal(binding.operationName, 'browser.click');
  assert.match(binding.retryOperationRef, /^continuation_[a-f0-9]{64}$/);
});

test('unsafe browser continuations are never declared idempotent and require explicit retry after unknown outcome', () => {
  const operations = createBrowserActionContinuationOperations({ clientFactory: () => ({}) });
  for (const operation of operations.filter((item) => ['browser_click', 'browser_type', 'browser_select', 'browser_download', 'browser_upload'].includes(item.operationName))) {
    assert.equal(operation.idempotent, false);
    assert.equal(operation.recovery, 'explicit_retry_after_unknown');
  }
});

test('browser.observe converts host-detected login into a durable takeover continuation', async () => {
  const ref = { contextId: 'ctx-auth', pageId: 'page-auth', navigationEpoch: 4, leaseGeneration: 'lease-auth', controlOwner: 'agent' };
  const definition = createBrowserToolDefinitions({ client: {
    observe: async () => ({ ref, origin: 'https://docs.example.test', observation: { facts: [] } }),
    detectAuth: async () => ({ state: 'waiting_user_auth', ref: { ...ref, leaseGeneration: 'lease-wait', controlOwner: 'none' },
      predicate: { id: 'docs-authenticated', version: 1 } }),
  } }).find((tool) => tool.name === 'browser_observe');
  const controller = new ToolExecutionController({ handlePermissions: false, deferInteractiveWait: true,
    sessionId: 'session-auth', continuationResolverRegistry: new CodingRunController({
      runAgentLoop: async () => ({}), workspaceRevisionSupport: async () => ({ supported: true }),
    }).continuationResolverRegistry,
    toolRegistry: { execute: (_name, args, ctx) => definition.execute(args, ctx) } });
  await assert.rejects(() => controller.execute({ id: 'call-auth', name: 'browser_observe', input: ref }, {
    providerTurnId: 'turn-auth', ctmViewSessionId: 'session-auth',
  }), (error) => error.attemptWait === true
    && error.waitState.detail.interactionKind === 'external_auth'
    && error.waitState.detail.continuation.operationName === 'browser.observe'
    && error.waitState.detail.browser.controlOwner === 'none'
    && error.waitState.detail.allowedActions.includes('take_control'));
});

test('browser action requests its exact origin capability and parks before execution', async () => {
  const ref = { contextId: 'ctx', pageId: 'page', navigationEpoch: 2, leaseGeneration: 'lease' };
  const tools = createBrowserToolDefinitions({ client: {
    action: async () => { throw Object.assign(new Error('grant'), { code: 'BROWSER_ORIGIN_GRANT_REQUIRED',
      origin: 'https://docs.example.test' }); },
    requestCapability: async () => ({ ref, origin: 'https://docs.example.test',
      requiredGrant: { origin: 'https://docs.example.test', capability: 'origin_interact', requestDigest: 'a'.repeat(64) } }),
  } });
  const result = await tools.find((tool) => tool.name === 'browser_click').execute({ ...ref,
    target: { ref: 'dom:1', navigationEpoch: 2 } }, { providerTurnId: 'turn-capability', toolCallId: 'call-capability' });
  assert.equal(result.auth_required, true);
  assert.equal(result.browser.requiredCapability, 'origin_interact');
  assert.equal(result.completion.operationName, 'browser.click');
});

test('adapter-classified consequential action parks an immutable exact approval continuation', async () => {
  const operationDigest = 'a'.repeat(64);
  const targetFingerprint = 'b'.repeat(64);
  const ref = { contextId: 'ctx-approval', pageId: 'page-approval', navigationEpoch: 7,
    leaseGeneration: 'lease-approval', controlOwner: 'agent' };
  const tool = createBrowserToolDefinitions({ client: { action: async () => {
    throw Object.assign(new Error('approval required'), { code: 'BROWSER_ACTION_APPROVAL_REQUIRED', details: {
      ref, origin: 'https://docs.example.test', operation: 'click', operationDigest,
      targetFingerprint, snapshotRevision: 'snapshot_approval',
    } });
  } } }).find((item) => item.name === 'browser_click');
  const registry = new ContinuationResolverRegistry({ operations: createBrowserActionContinuationOperations({
    clientFactory: () => ({ action: async () => ({ result: { ok: true }, receiptId: 'receipt' }),
      grantOrigin: async () => { throw Object.assign(new Error('not origin consent'), { code: 'BROWSER_ORIGIN_CONSENT_INVALID' }); } }),
  }) });
  const controller = new ToolExecutionController({ handlePermissions: false, deferInteractiveWait: true,
    sessionId: 'session-approval', continuationResolverRegistry: registry,
    toolRegistry: { execute: (_name, args, ctx) => tool.execute(args, ctx) } });
  await assert.rejects(() => controller.execute({ id: 'call-approval', name: 'browser_click', input: {
    ...ref, snapshotRevision: 'snapshot_approval', target: { ref: 'node_submit', navigationEpoch: 7 },
    approvalInteractionId: 'model-spoof',
  } }, { goalId: 'goal-approval', attemptNo: 2, providerTurnId: 'turn-approval',
    ctmViewSessionId: 'session-approval' }), (error) => {
    assert.equal(error.waitState.kind, 'approval');
    assert.equal(error.waitState.detail.interactionKind, 'approval');
    assert.equal(error.waitState.detail.browser.pendingRequestDigest, operationDigest);
    assert.equal(Object.hasOwn(error.waitState.detail.continuation.args, 'approvalInteractionId'), false,
      'model-supplied approval IDs never enter the protected continuation');
    assert.deepEqual(error.waitState.detail.allowedActions, ['approve', 'deny', 'cancel']);
    return error.attemptWait === true;
  });
});
