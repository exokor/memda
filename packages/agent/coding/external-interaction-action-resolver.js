'use strict';

const { CtmBrowserClient } = require('./browser/ctm-browser-client');

function invalid(message) { return Object.assign(new Error(message), { code: 'EXTERNAL_INTERACTION_ACTION_INVALID' }); }

class ExternalInteractionActionResolver {
  constructor({ browserClientFactory = (sessionId, callIdentity) => new CtmBrowserClient({
    sessionId, ...callIdentity,
  }), externalAuthResolver = null } = {}) {
    this.browserClientFactory = browserClientFactory;
    this.externalAuthResolver = externalAuthResolver;
  }

  async resolve({ interaction, action, text = '', metadata = {} } = {}) {
    if (!interaction || interaction.kind !== 'external_auth') throw invalid('external authentication interaction is required');
    const name = String(action || '');
    if (['take_control', 'hand_back'].includes(name)) {
      const contextId = String(interaction.browser?.contextId || '');
      if (!contextId) throw invalid('browser context is required');
      const client = this.browserClientFactory(interaction.ctmSessionId, {
        providerTurnId: interaction.providerTurnId, toolCallId: interaction.toolCallId,
      });
      const input = { ...interaction.browser };
      delete input.contextId;
      const result = name === 'take_control'
        ? await client.takeControl(contextId, input)
        : await client.handBack(contextId, input);
      if (result?.state !== 'resolved') {
        return { terminal: false, browser: result?.ref || interaction.browser,
          reason: String(result?.reason || result?.state || 'authentication_pending') };
      }
      return { terminal: true, action: 'hand_back', source: 'browser_predicate',
        text: 'Authentication completed; resume the exact protected operation.',
        metadata: { browserState: 'resolved' }, browser: result.ref };
    }
    if (name === 'cancel') return { terminal: true, cancel: true, action: name, source: 'user_cancel' };
    if (!['retry', 'paste', 'upload'].includes(name) || typeof this.externalAuthResolver?.resolveFallback !== 'function') {
      throw invalid('external authentication action is unavailable');
    }
    const request = metadata.request || { source: interaction.source, operation: 'read',
      resource: interaction.displayUrl || interaction.origin };
    const resolved = await this.externalAuthResolver.resolveFallback({ action: name, request,
      text, revision: String(metadata.revision || ''), uploadId: String(metadata.uploadId || '') });
    return { terminal: true, action: name, source: resolved.source,
      text: resolved.content, metadata: { revision: resolved.revision,
        bypassOriginalOperation: ['paste', 'upload'].includes(name) && resolved.source === 'manual' } };
  }
}

module.exports = { ExternalInteractionActionResolver };
