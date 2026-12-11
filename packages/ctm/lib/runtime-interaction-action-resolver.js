'use strict';

const path = require('node:path');
const { createConfiguredCdpOneTabResolver } = require('./cdp-one-tab-attachment-resolver');
const { createAuthoritativeHttpsConnector } = require('./authoritative-https-connector');

function capabilityError(message) {
  return Object.assign(new Error(message), { code: 'CTM_EXTERNAL_CAPABILITY_INVALID' });
}

function createConsequentialApprovalValidator({ store } = {}) {
  if (!store || typeof store.getExternalInteraction !== 'function' || typeof store.getSnapshot !== 'function') {
    throw new TypeError('runtime goal store is required');
  }
  return async function validateConsequentialApproval(input = {}, record = {}) {
    const operationDigest = String(input.operationDigest || '');
    if (!/^[a-f0-9]{64}$/.test(operationDigest)) return false;
    let interaction;
    let snapshot;
    try {
      interaction = await store.getExternalInteraction(input.approvalInteractionId, {
        ctmSessionId: input.ctmSessionId,
      });
      snapshot = await store.getSnapshot(interaction.goalId);
    } catch { return false; }
    return interaction?.kind === 'approval' && interaction.status === 'resolved'
      && interaction.resolution?.action === 'approve' && snapshot?.goal?.status === 'active'
      && interaction.ctmSessionId === input.ctmSessionId
      && interaction.providerTurnId === input.providerTurnId && interaction.toolCallId === input.toolCallId
      && interaction.browser?.contextId === record.contextId && interaction.origin === record.origin
      && interaction.browser?.pendingRequestDigest === operationDigest;
  };
}

function loadConfiguredRuntimeExternalCapabilities({
  env = process.env,
  loadModule = (modulePath) => require(modulePath),
  cdpDependencies = {},
  connectorDependencies = {},
} = {}) {
  const modulePath = String(env.CTM_EXTERNAL_CAPABILITIES_MODULE || '').trim();
  let externalAttachmentResolver = null;
  let connectors = [];
  const configuredCdpUrl = String(env.CTM_EXTERNAL_BROWSER_CDP_URL || '').trim();
  if (configuredCdpUrl) {
    externalAttachmentResolver = createConfiguredCdpOneTabResolver({ browserURL: configuredCdpUrl, ...cdpDependencies });
  }
  const connectorsJson = String(env.CTM_EXTERNAL_CONNECTORS_JSON || '').trim();
  if (Buffer.byteLength(connectorsJson) > 64 * 1024) throw capabilityError('CTM external connector configuration exceeds its bound');
  if (connectorsJson) {
    let definitions;
    try { definitions = JSON.parse(connectorsJson); }
    catch { throw capabilityError('CTM external connector configuration is invalid JSON'); }
    if (!Array.isArray(definitions) || definitions.length > 32) throw capabilityError('CTM external connector configuration is invalid');
    connectors = definitions.map((definition) => {
      if (!definition || typeof definition !== 'object' || Array.isArray(definition)
        || Object.keys(definition).some((key) => !['source', 'endpoint', 'tokenEnv', 'resourceOrigins', 'refPrefixes'].includes(key))) {
        throw capabilityError('CTM external connector configuration is invalid');
      }
      const tokenEnv = String(definition.tokenEnv || '');
      if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(tokenEnv)) throw capabilityError('CTM external connector credential reference is invalid');
      try {
        return createAuthoritativeHttpsConnector({ ...definition, token: env[tokenEnv], ...connectorDependencies });
      } catch (error) { throw capabilityError(error?.message || 'CTM external connector configuration is invalid'); }
    });
  }
  if (modulePath) {
    if (!path.isAbsolute(modulePath)) throw capabilityError('CTM external capabilities module must use an absolute path');
    let loaded;
    try { loaded = loadModule(modulePath); }
    catch { throw capabilityError('CTM external capabilities module could not be loaded'); }
    const capabilities = typeof loaded?.createRuntimeExternalCapabilities === 'function'
      ? loaded.createRuntimeExternalCapabilities({ env }) : loaded;
    if (!capabilities || typeof capabilities !== 'object') {
      throw capabilityError('CTM external capabilities module must export a capability object');
    }
    if (externalAttachmentResolver && capabilities.externalAttachmentResolver) {
      throw capabilityError('only one external browser attachment resolver may be configured');
    }
    externalAttachmentResolver ||= capabilities.externalAttachmentResolver || null;
    connectors.push(...(capabilities.connectors == null ? [] : capabilities.connectors));
  }
  if (externalAttachmentResolver && (externalAttachmentResolver.operationIdentity !== 'opaque_idempotent'
    || !['prepareOneTab', 'attachPrepared', 'reconcilePreparedExternal', 'revoke', 'reconcileRevokeExternal']
      .every((name) => typeof externalAttachmentResolver[name] === 'function'))) {
    throw capabilityError('external attachment resolver must implement opaque idempotent attach/revoke operations and authoritative reconciliation');
  }
  if (!Array.isArray(connectors) || connectors.some((connector) => !connector
    || connector.authoritative !== true
    || !/^[a-z0-9._-]{1,128}$/i.test(String(connector.source || ''))
    || typeof connector.resolve !== 'function')) {
    throw capabilityError('external auth connectors must declare an authoritative source and resolve function');
  }
  if (!externalAttachmentResolver && connectors.length === 0) {
    if (modulePath || configuredCdpUrl || connectorsJson) {
      throw capabilityError('configured CTM external capabilities exported no supported capability');
    }
    return { externalAttachmentResolver: null, connectors: [] };
  }
  if (new Set(connectors.map((connector) => connector.source)).size !== connectors.length) {
    throw capabilityError('external auth connector sources must be unique');
  }
  return { externalAttachmentResolver, connectors: [...connectors] };
}

function createRuntimeInteractionActionResolver({ browserBroker, externalAuthResolver } = {}) {
  if (!browserBroker) throw new TypeError('browserBroker is required');
  if (!externalAuthResolver || typeof externalAuthResolver.resolveFallback !== 'function') {
    throw new TypeError('externalAuthResolver is required');
  }
  return async function resolveRuntimeInteractionAction({
    interaction, ctmSessionId, action, text = '', metadata = {}, actionIdempotencyKey = '', actionDigest = '',
  } = {}) {
    if (!interaction || !['external_auth', 'pending_origin_consent', 'approval'].includes(interaction.kind)) {
      throw Object.assign(new Error('authoritative host interaction is required'), {
        code: 'GOAL_INTERACTION_CONFLICT', status: 409,
      });
    }
    const name = String(action || '');
    if (interaction.kind === 'approval') {
      if (name === 'approve') return { terminal: true, action: 'approve', source: 'user_consent',
        text: 'Exact consequential browser action approved.', metadata: {} };
      if (name === 'deny' || name === 'cancel') return { terminal: true, cancel: true };
      throw Object.assign(new Error('consequential approval action is invalid'), {
        code: 'GOAL_INTERACTION_CONFLICT', status: 409,
      });
    }
    if (interaction.kind === 'pending_origin_consent') {
      if (name === 'approve') return { terminal: true, action: 'approve', source: 'user_consent', text: 'Origin access approved.', metadata: {} };
      if (name === 'cancel') return { terminal: true, cancel: true };
      throw Object.assign(new Error('origin consent action is invalid'), { code: 'GOAL_INTERACTION_CONFLICT', status: 409 });
    }
    const callIdentity = { providerTurnId: interaction.providerTurnId, toolCallId: interaction.toolCallId };
    const contextId = String(interaction.browser?.contextId || '');
    if (interaction.lifecycle?.actionState === 'auth_candidate'
      && interaction.lifecycle?.lastAction?.action === name) {
      return { terminal: true, action: 'hand_back', source: 'browser_predicate',
        text: 'Authentication completed; resume the exact protected operation.', metadata: { browserState: 'resolved' } };
    }
    if (name === 'take_control') {
      if (!contextId) throw Object.assign(new Error('browser context is unavailable'), { code: 'GOAL_INTERACTION_CONFLICT', status: 409 });
      const result = await browserBroker.takeUserControl({
        ...interaction.browser, ...callIdentity, interactionId: interaction.interactionId,
        ctmSessionId, contextId, actionIdempotencyKey, actionDigest,
      });
      return { terminal: false, state: String(result.state || 'user_operating_sensitive'),
        browser: { ...interaction.browser, ...result.ref },
        pendingReason: String(result.reason || 'user_authentication_required') };
    }
    if (name === 'hand_back') {
      if (!contextId) throw Object.assign(new Error('browser context is unavailable'), { code: 'GOAL_INTERACTION_CONFLICT', status: 409 });
      const result = await browserBroker.completeAuthHandoff({ ...interaction.browser, ...callIdentity,
        interactionId: interaction.interactionId, ctmSessionId, contextId,
        actionIdempotencyKey, actionDigest });
      if (result.state !== 'resolved') return { terminal: false,
        state: String(result.state || 'user_operating_sensitive'),
        browser: { ...interaction.browser, ...result.ref }, pendingReason: String(result.reason || 'authentication_pending') };
      return { terminal: true, action: 'hand_back', source: 'browser_predicate',
        text: 'Authentication completed; resume the exact protected operation.', metadata: { browserState: 'resolved' } };
    }
    if (name === 'cancel') return { terminal: true, cancel: true };
    if (['retry', 'paste', 'upload'].includes(name)) {
      try {
        const resolved = await externalAuthResolver.resolveFallback({ action: name, text,
          revision: String(metadata.revision || ''), uploadId: String(metadata.uploadId || ''),
          request: { source: interaction.source, operation: 'read',
            resource: interaction.displayUrl || interaction.origin, interactionId: interaction.interactionId } });
        return { terminal: true, action: name, source: resolved.source, text: resolved.content,
          metadata: { revision: resolved.revision,
            bypassOriginalOperation: ['manual', 'connector'].includes(resolved.source) } };
      } catch (error) {
        if (name !== 'retry' || error?.code !== 'EXTERNAL_AUTH_PENDING' || !contextId) throw error;
        const result = await browserBroker.completeAuthHandoff({ ...interaction.browser, ...callIdentity,
          interactionId: interaction.interactionId, ctmSessionId, contextId,
          actionIdempotencyKey, actionDigest });
        if (result.state !== 'resolved') return { terminal: false,
          state: String(result.state || 'waiting_user_auth'), browser: { ...interaction.browser, ...result.ref },
          pendingReason: String(result.reason || 'authentication_pending') };
        return { terminal: true, action: 'hand_back', source: 'browser_predicate',
          text: 'Authentication completed; resume the exact protected operation.', metadata: { browserState: 'resolved' } };
      }
    }
    throw Object.assign(new Error('external interaction action is invalid'), {
      code: 'GOAL_INTERACTION_CONFLICT', status: 409,
    });
  };
}

module.exports = { createRuntimeInteractionActionResolver, createConsequentialApprovalValidator,
  loadConfiguredRuntimeExternalCapabilities };
