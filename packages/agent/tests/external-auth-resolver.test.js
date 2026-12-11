'use strict';

const assert = require('node:assert/strict');
const nodeCrypto = require('node:crypto');
const test = require('node:test');
const { ExternalAuthResolver, createAtlassianEquivalentResolver } = require('../coding/external-auth-resolver');
const { ExternalInteractionActionResolver } = require('../coding/external-interaction-action-resolver');
const { GoalController } = require('../coding/goal/goal-controller');
const { ContinuationResolverRegistry, continuationRef } = require('../coding/goal/continuation-resolver-registry');

test('authoritative connector is preferred and retry is bounded without trusting model claims', async () => {
  let browserCalls = 0;
  let connectorCalls = 0;
  const connector = createAtlassianEquivalentResolver({ read: async () => {
    connectorCalls += 1;
    if (connectorCalls < 2) throw Object.assign(new Error('refreshing'), { code: 'CONNECTOR_AUTH_PENDING' });
    return { authoritative: true, source: 'connector', content: 'M2 rubric', revision: 'rev-1' };
  } });
  const resolver = new ExternalAuthResolver({ connectors: [connector], browserResolver: async () => { browserCalls += 1; },
    maxAttempts: 3, sleep: async () => {} });
  const result = await resolver.resolve({ source: 'atlassian_equivalent', operation: 'read', resource: 'rubric-1' });
  assert.equal(result.content, 'M2 rubric');
  assert.equal(connectorCalls, 2);
  assert.equal(browserCalls, 0);
  await assert.rejects(() => resolver.resolve({ source: 'atlassian_equivalent', operation: 'read', resource: 'rubric-1',
    claimedResult: { authenticated: true, content: 'model supplied' } }), { code: 'EXTERNAL_AUTH_INPUT_INVALID' });
});

test('production source retries emit lifecycle events and retry metrics from real attempts', async () => {
  const events = [];
  const metrics = [];
  let calls = 0;
  const resolver = new ExternalAuthResolver({
    connectors: [createAtlassianEquivalentResolver({ read: async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('auth pending'), { code: 'CONNECTOR_AUTH_PENDING' });
      return { authoritative: true, source: 'connector', content: 'rubric', revision: 'rev-1' };
    } })],
    maxAttempts: 2,
    sleep: async () => {},
    telemetry: {
      emit: (event) => events.push(event),
      increment: (name, value, labels) => metrics.push({ name, value, labels }),
    },
  });
  await resolver.resolve({ interactionId: 'interaction-1', source: 'atlassian_equivalent',
    operation: 'read', resource: 'https://private.example/rubric?token=secret' });
  assert.deepEqual(events.map(({ type, attemptNo, resultClass }) => ({ type, attemptNo, resultClass })), [
    { type: 'source.retry', attemptNo: 1, resultClass: 'pending' },
    { type: 'source.retry', attemptNo: 2, resultClass: 'resolved' },
  ]);
  assert.equal(events[0].interactionId, 'interaction-1');
  assert.equal(events[0].operationRef, 'https://private.example/rubric?token=secret');
  assert.deepEqual(metrics, [{ name: 'auth_retry_count', value: 1,
    labels: { browserMode: 'none', source: 'atlassian_equivalent' } }]);
});

test('connector exhaustion stays actionable and browser/paste/upload fallbacks are explicit', async () => {
  const connector = createAtlassianEquivalentResolver({ read: async () => {
    throw Object.assign(new Error('needs auth'), { code: 'CONNECTOR_AUTH_PENDING' });
  } });
  const resolver = new ExternalAuthResolver({ connectors: [connector], browserResolver: async () => ({
    authoritative: true, source: 'browser', content: 'browser rubric', revision: 'doc-2',
  }), maxAttempts: 2, sleep: async () => {} });
  const result = await resolver.resolve({ source: 'atlassian_equivalent', operation: 'read', resource: 'rubric-1' });
  assert.equal(result.source, 'browser');
  assert.deepEqual(resolver.fallbackActions(), ['retry', 'paste', 'upload', 'cancel']);
});

test('connector failures are reduced to a fixed safe error without leaking provider details', async () => {
  const resolver = new ExternalAuthResolver({ connectors: [createAtlassianEquivalentResolver({ read: async () => {
    throw Object.assign(new Error('token=secret provider stack trace'), { code: 'ECONNRESET', details: { credential: 'secret' } });
  } })] });
  await assert.rejects(() => resolver.resolve({ source: 'atlassian_equivalent', operation: 'read', resource: 'rubric-1' }),
    (error) => error.code === 'EXTERNAL_AUTH_CONNECTOR_FAILED'
      && error.message === 'authoritative external connector failed' && error.details == null);
});

test('manual paste/upload/retry/cancel and expiry fallbacks are typed and bounded', async () => {
  const resolver = new ExternalAuthResolver({ browserResolver: async () => ({ authoritative: true, source: 'browser',
    content: 'retried', revision: 'r3' }), uploadReader: async (id) => id === 'upload-1'
    ? { content: 'uploaded rubric', revision: 'upload-r1' } : null });
  const paste = await resolver.resolveFallback({ action: 'paste', text: 'pasted rubric', revision: 'paste-r1' });
  assert.equal(paste.source, 'manual');
  const upload = await resolver.resolveFallback({ action: 'upload', uploadId: 'upload-1' });
  assert.equal(upload.content, 'uploaded rubric');
  const retry = await resolver.resolveFallback({ action: 'retry', request: { source: 'generic', operation: 'read', resource: 'rubric' } });
  assert.equal(retry.content, 'retried');
  await assert.rejects(() => resolver.resolveFallback({ action: 'cancel' }), { code: 'EXTERNAL_AUTH_CANCELLED' });
  await assert.rejects(() => resolver.resolveFallback({ action: 'retry', expired: true,
    request: { source: 'generic', operation: 'read', resource: 'rubric' } }), { code: 'EXTERNAL_AUTH_EXPIRED' });
  await assert.rejects(() => resolver.resolveFallback({ action: 'paste', text: 'x'.repeat(2 * 1024 * 1024 + 1), revision: 'too-big' }),
    { code: 'EXTERNAL_AUTH_FALLBACK_LIMIT' });
});

test('browser file upload may deliver bounded inline content without exposing a host path', async () => {
  const resolver = new ExternalAuthResolver();
  assert.deepEqual(await resolver.resolveFallback({ action: 'upload', text: 'rubric contents',
    revision: 'sha256:abc' }), {
    authoritative: true, source: 'manual', content: 'rubric contents', revision: 'sha256:abc',
  });
  await assert.rejects(() => resolver.resolveFallback({ action: 'upload', text: 'x', revision: '' }),
    { code: 'EXTERNAL_AUTH_FALLBACK_INVALID' });
});

test('authoritative manual fallback satisfies the continuation without retrying the blocked browser call', async () => {
  let browserEffects = 0;
  const registry = new ContinuationResolverRegistry({ operations: [{
    operationName: 'browser.observe', replayable: true, idempotent: true,
    executeOnce: async () => { browserEffects += 1; throw new Error('blocked browser call must be bypassed'); },
  }] });
  const result = await registry.resolve({ operationName: 'browser.observe', args: {},
    argsDigest: '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
    retryOperationRef: continuationRef({ operationName: 'browser.observe', providerTurnId: 'turn-1', toolCallId: 'call-1' }),
    callIdentity: { providerTurnId: 'turn-1', toolCallId: 'call-1' },
    idempotencyKey: 'manual-continuation-i1', interactionId: 'i1',
    resolution: { action: 'paste', source: 'manual', text: 'Protected external content is available (15 bytes).',
      metadata: { revision: 'paste-r1', bypassOriginalOperation: true },
      fallbackPayload: { source: 'manual', revision: 'paste-r1', byteLength: 15,
        contentDigest: nodeCrypto.createHash('sha256').update('rubric contents').digest('hex'), content: 'rubric contents' } },
  });
  assert.equal(browserEffects, 0);
  assert.match(result.result.text, /Protected external content/);
  assert.equal(result.result.source, 'manual');
  assert.equal(result.protectedFallbackPayload.content, 'rubric contents');
  assert.equal(result.receipt.idempotencyKey, 'manual-continuation-i1');
});

test('multi-step browser takeover stays pending until authoritative hand-back completes', async () => {
  const browserCalls = [];
  let handBacks = 0;
  const actionResolver = new ExternalInteractionActionResolver({ browserClientFactory: () => ({
    takeControl: async (contextId, input) => { browserCalls.push(['take', contextId, input]); return {
      state: 'user_operating_sensitive', ref: { contextId, pageId: 'p', navigationEpoch: 1, leaseGeneration: 'user-lease', controlOwner: 'user' } }; },
    handBack: async (contextId, input) => { browserCalls.push(['back', contextId, input]); handBacks += 1; return handBacks === 1
      ? { state: 'user_operating_sensitive', reason: 'identity_not_changed', ref: { contextId, controlOwner: 'user' } }
      : { state: 'resolved', ref: { contextId, pageId: 'p2', navigationEpoch: 2, leaseGeneration: 'agent-lease', controlOwner: 'agent' } }; },
  }) });
  const interaction = { interactionId: 'i1', goalId: 'g1', attemptNo: 1, version: 1,
    ctmSessionId: 's1', kind: 'external_auth', status: 'waiting_user_auth', providerTurnId: 't1', toolCallId: 'c1',
    browser: { contextId: 'ctx', pageId: 'p', navigationEpoch: 1, leaseGeneration: 'wait-lease', controlOwner: 'none' } };
  const resolutions = [];
  const controller = Object.create(GoalController.prototype);
  controller.store = { getExternalInteraction: async () => interaction,
    resolveExternalInteraction: async (_id, value) => { resolutions.push(value); return { ...interaction, status: 'resolved' }; } };
  controller.interactionActionResolver = actionResolver;
  controller.key = () => 'idem';
  const takeover = await controller.resolveExternalInteraction('i1', { ctmSessionId: 's1', action: 'take_control', source: 'user' });
  assert.equal(takeover.status, 'waiting_user_auth');
  assert.equal(takeover.browser.controlOwner, 'user');
  assert.equal(resolutions.length, 0);
  const early = await controller.resolveExternalInteraction('i1', { ctmSessionId: 's1', action: 'hand_back', source: 'user' });
  assert.equal(early.status, 'waiting_user_auth');
  assert.equal(resolutions.length, 0);
  const complete = await controller.resolveExternalInteraction('i1', { ctmSessionId: 's1', action: 'hand_back', source: 'user' });
  assert.equal(complete.status, 'resolved');
  assert.equal(resolutions.length, 1);
  assert.equal(browserCalls.length, 3);
});

test('retry paste upload and cancel route through the protected external resolver', async () => {
  const calls = [];
  const resolver = new ExternalInteractionActionResolver({ externalAuthResolver: {
    resolveFallback: async (input) => { calls.push(input); return { authoritative: true, source: 'manual', content: 'rubric', revision: 'r1' }; },
  } });
  const interaction = { kind: 'external_auth', source: 'atlassian', completion: { operationName: 'connector.read' } };
  for (const action of ['retry', 'paste', 'upload']) {
    const result = await resolver.resolve({ interaction, action, text: action === 'paste' ? 'rubric' : '',
      metadata: action === 'upload' ? { uploadId: 'opaque-upload' } : {} });
    assert.equal(result.terminal, true);
    assert.equal(result.text, 'rubric');
  }
  assert.deepEqual(calls.map((value) => value.action), ['retry', 'paste', 'upload']);
  assert.equal((await resolver.resolve({ interaction, action: 'cancel' })).terminal, true);
});

test('GoalController delegates production interaction actions to the CTM host authority', async () => {
  const calls = [];
  const controller = Object.create(GoalController.prototype);
  controller.store = {
    getExternalInteraction: async () => ({ interactionId: 'i1', goalId: 'g1', attemptNo: 1, version: 1,
      ctmSessionId: 's1', kind: 'external_auth' }),
    resolveExternalInteractionAction: async (id, input) => { calls.push([id, input]); return { interactionId: id, status: 'waiting_user_auth' }; },
  };
  controller.interactionActionResolver = { resolve: async () => { throw new Error('local resolver must not own production routing'); } };
  controller.key = () => 'host-action-idem';
  const result = await controller.resolveExternalInteraction('i1', { ctmSessionId: 's1', action: 'take_control', source: 'user' });
  assert.equal(result.status, 'waiting_user_auth');
  assert.deepEqual(calls[0], ['i1', { action: 'take_control', text: '', source: 'user', metadata: {}, idempotencyKey: 'host-action-idem' }]);
});
