'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { BrowserUseAdapter } = require('../lib/browser-use-adapter');
const {
  createRuntimeInteractionActionResolver,
  createConsequentialApprovalValidator,
  loadConfiguredRuntimeExternalCapabilities,
} = require('../lib/runtime-interaction-action-resolver');

test('consequential approval is bound to the exact browser operation digest', async () => {
  const interaction = {
    interactionId: 'approval-1', goalId: 'goal-1', ctmSessionId: 'session-1', kind: 'approval',
    status: 'resolved', providerTurnId: 'turn-1', toolCallId: 'call-1', origin: 'https://docs.example.test',
    browser: { contextId: 'ctx-1', pendingRequestDigest: 'a'.repeat(64) },
    resolution: { action: 'approve' },
  };
  const validate = createConsequentialApprovalValidator({ store: {
    getExternalInteraction: async () => interaction,
    getSnapshot: async () => ({ goal: { status: 'active' } }),
  } });
  const base = { approvalInteractionId: 'approval-1', ctmSessionId: 'session-1', providerTurnId: 'turn-1',
    toolCallId: 'call-1', operationDigest: 'a'.repeat(64) };
  assert.equal(await validate(base, { contextId: 'ctx-1', origin: 'https://docs.example.test' }), true);
  assert.equal(await validate({ ...base, operationDigest: 'b'.repeat(64) },
    { contextId: 'ctx-1', origin: 'https://docs.example.test' }), false,
  'approval for one exact target/payload cannot authorize a changed operation');
});
const { ExternalAuthResolver } = require('@memda/agent/coding/external-auth-resolver');

test('configured production capabilities wire an authoritative connector and explicit one-tab resolver', async () => {
  const attachment = {
    operationIdentity: 'opaque_idempotent',
    prepareOneTab: async ({ origin }) => ({ origin, preparedHandle: 'prepared' }),
    attachPrepared: async ({ origin }) => ({ origin, opaqueTabHandle: 'tab-1', handle: {
      page: { setRequestInterception: async () => {}, on: () => {}, mainFrame: () => ({}) },
    } }),
    reconcilePreparedExternal: async () => ({ status: 'not_applied' }),
    revoke: async () => {},
    reconcileRevokeExternal: async () => ({ status: 'applied' }),
  };
  const connector = { source: 'atlassian_equivalent', authoritative: true,
    resolve: async () => ({ authoritative: true, source: 'connector', content: 'rubric', revision: 'r1' }) };
  const capabilities = loadConfiguredRuntimeExternalCapabilities({
    env: { CTM_EXTERNAL_CAPABILITIES_MODULE: '/configured/capabilities.cjs' },
    loadModule: (modulePath) => { assert.equal(modulePath, '/configured/capabilities.cjs'); return {
      externalAttachmentResolver: attachment, connectors: [connector],
    }; },
  });
  const adapter = new BrowserUseAdapter({ externalAttachmentResolver: capabilities.externalAttachmentResolver });
  const attached = await adapter.attachExternal({ origin: 'https://docs.example.test', attachmentToken: 'explicit-user-token',
    operationId: 'opaque-attach-operation' });
  assert.equal(attached.opaqueTabHandle, 'tab-1');
  const result = await new ExternalAuthResolver({ connectors: capabilities.connectors }).resolve({
    source: 'atlassian_equivalent', operation: 'read', resource: 'rubric-1',
  });
  assert.equal(result.content, 'rubric');
});

test('unconfigured or invalid production capabilities fail closed', async () => {
  const absent = loadConfiguredRuntimeExternalCapabilities({ env: {} });
  assert.equal(absent.externalAttachmentResolver, null);
  assert.deepEqual(absent.connectors, []);
  await assert.rejects(() => new BrowserUseAdapter({
    externalAttachmentResolver: absent.externalAttachmentResolver,
  }).attachExternal({ origin: 'https://docs.example.test', attachmentToken: 'explicit-user-token' }),
  { code: 'BROWSER_EXTERNAL_UNAVAILABLE' });
  assert.throws(() => loadConfiguredRuntimeExternalCapabilities({
    env: { CTM_EXTERNAL_CAPABILITIES_MODULE: '/configured/invalid.cjs' },
    loadModule: () => ({ connectors: [{ source: 'unsafe', authoritative: false, resolve: async () => ({}) }] }),
  }), { code: 'CTM_EXTERNAL_CAPABILITY_INVALID' });
  assert.throws(() => loadConfiguredRuntimeExternalCapabilities({
    env: { CTM_EXTERNAL_CAPABILITIES_MODULE: '/configured/unsafe-attachment.cjs' },
    loadModule: () => ({ externalAttachmentResolver: {
      operationIdentity: 'opaque_idempotent', prepareOneTab: async () => ({}), attachPrepared: async () => ({}),
      revoke: async () => {},
    } }),
  }), { code: 'CTM_EXTERNAL_CAPABILITY_INVALID' });
});

test('production action composition persists only typed nonterminal state and prefers configured connector retry', async () => {
  const calls = [];
  const broker = {
    takeUserControl: async (input) => { calls.push(['take', input.actionIdempotencyKey, input.actionDigest, input.interactionId]); return ({ state: 'user_operating_sensitive', ref: {
      contextId: 'ctx', pageId: 'page-2', navigationEpoch: 2, leaseGeneration: 'user-lease', controlOwner: 'user',
    } }); },
    completeAuthHandoff: async () => { calls.push('hand-back'); return { state: 'resolved', ref: {} }; },
  };
  const externalAuthResolver = new ExternalAuthResolver({ connectors: [{
    source: 'atlassian_equivalent', authoritative: true, resolve: async (request) => {
      assert.equal(request.resource, 'https://docs.example.test/rubric');
      calls.push('connector'); return { authoritative: true, source: 'connector', content: 'connector rubric', revision: 'c1' };
    },
  }] });
  const resolve = createRuntimeInteractionActionResolver({ browserBroker: broker, externalAuthResolver });
  const interaction = { interactionId: 'interaction-1', kind: 'external_auth', source: 'atlassian_equivalent', displayUrl: 'https://docs.example.test/rubric',
    providerTurnId: 'turn', toolCallId: 'call', browser: { contextId: 'ctx', controlOwner: 'none' } };
  const takeover = await resolve({ interaction, ctmSessionId: 'session', action: 'take_control',
    actionIdempotencyKey: 'take-key', actionDigest: 'a'.repeat(64) });
  assert.deepEqual({ terminal: takeover.terminal, state: takeover.state, owner: takeover.browser.controlOwner },
    { terminal: false, state: 'user_operating_sensitive', owner: 'user' });
  const retry = await resolve({ interaction, ctmSessionId: 'session', action: 'retry',
    metadata: { request: { source: 'atlassian_equivalent', operation: 'read', resource: 'https://attacker.example.test' } } });
  assert.equal(retry.terminal, true);
  assert.equal(retry.text, 'connector rubric');
  assert.deepEqual(calls, [['take', 'take-key', 'a'.repeat(64), 'interaction-1'], 'connector'],
    'authoritative connector completes without touching the blocked browser call');
});
