'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { BrowserUseAdapter } = require('../lib/browser-use-adapter');

test('shipped configuration builds a one-tab CDP resolver without an arbitrary capability module', async () => {
  const { createConfiguredCdpOneTabResolver } = require('../lib/cdp-one-tab-attachment-resolver');
  const calls = [];
  const page = { url: () => 'https://docs.example.test/rubric' };
  const unrelated = { _targetId: 'other-tab', type: () => 'page', page: async () => { throw new Error('unrelated tab touched'); } };
  const selected = { _targetId: 'selected-tab', type: () => 'page', page: async () => page };
  const browser = { targets: () => [unrelated, selected], disconnect: async () => { calls.push('disconnect'); }, connected: true };
  const resolver = createConfiguredCdpOneTabResolver({
    browserURL: 'http://127.0.0.1:9222',
    puppeteer: { connect: async (input) => { calls.push(input); return browser; } },
  });
  const prepared = await resolver.prepareOneTab({ origin: 'https://docs.example.test',
    attachmentToken: 'selected-tab', operationId: 'attach-1' });
  const attached = await resolver.attachPrepared({ ...prepared, operationId: 'attach-1' });
  assert.equal(attached.handle.page, page);
  assert.equal(attached.origin, 'https://docs.example.test');
  assert.equal(attached.opaqueTabHandle.startsWith('cdp_tab_'), true);
  assert.deepEqual(calls[0], { browserURL: 'http://127.0.0.1:9222', defaultViewport: null });
  await resolver.revoke({ ...attached, operationId: 'revoke-1' });
  assert.deepEqual(calls.slice(1), ['disconnect']);
});

test('one-tab CDP reconciliation reconstructs only the persisted selected tab after a CTM process loss', async () => {
  const { createConfiguredCdpOneTabResolver } = require('../lib/cdp-one-tab-attachment-resolver');
  let selectedPageCalls = 0;
  const page = { url: () => 'https://docs.example.test/rubric' };
  const browser = { connected: true, targets: () => [
    { _targetId: 'unrelated', type: () => 'page', page: async () => { throw new Error('unrelated tab touched'); } },
    { _targetId: 'selected', type: () => 'page', page: async () => { selectedPageCalls += 1; return page; } },
  ], once: () => {}, disconnect: async () => {} };
  const options = { browserURL: 'http://127.0.0.1:9222',
    puppeteer: { connect: async () => browser } };
  const firstProcess = createConfiguredCdpOneTabResolver(options);
  const prepared = await firstProcess.prepareOneTab({ origin: 'https://docs.example.test',
    attachmentToken: 'selected', operationId: 'attach-across-crash' });
  await firstProcess.attachPrepared({ ...prepared, operationId: 'attach-across-crash' });

  const restartedProcess = createConfiguredCdpOneTabResolver(options);
  const reconciled = await restartedProcess.reconcilePreparedExternal({ ...prepared,
    operationId: 'attach-across-crash' });
  assert.equal(reconciled.status, 'applied');
  assert.equal(reconciled.handle.page, page);
  assert.equal(selectedPageCalls, 2);
  assert.deepEqual(await restartedProcess.reconcileRevokeExternal({
    ...prepared, operationId: 'revoke-after-process-loss', handle: null,
  }), { status: 'applied' });
});

test('shipped authoritative HTTPS connector fences resource origins and never returns credentials', async () => {
  const { createAuthoritativeHttpsConnector } = require('../lib/authoritative-https-connector');
  const requests = [];
  const connector = createAuthoritativeHttpsConnector({
    source: 'enterprise_wiki', endpoint: 'https://connector.example.test/v1/read',
    token: 'connector-secret', resourceOrigins: ['https://wiki.example.test'],
    transport: async (request) => { requests.push(request); return {
      statusCode: 200, body: Buffer.from(JSON.stringify({
        ref: JSON.parse(request.body.toString('utf8')).resource, content: 'rubric', revision: 'rev-1' })),
    }; },
  });
  const result = await connector.resolve({ source: 'enterprise_wiki', operation: 'read',
    resource: 'https://wiki.example.test/rubric?private=yes', attempt: 1 });
  assert.deepEqual(result, { authoritative: true, source: 'connector', connectorSource: 'enterprise_wiki',
    ref: 'https://wiki.example.test/rubric?private=yes', content: 'rubric', revision: 'rev-1',
    authorizationProvenance: 'ctm_connector:enterprise_wiki:configured_credential' });
  assert.equal(requests[0].headers.authorization, 'Bearer connector-secret');
  assert.doesNotMatch(JSON.stringify(result), /connector-secret/);
  await assert.rejects(() => connector.resolve({ source: 'enterprise_wiki', operation: 'read',
    resource: 'https://attacker.example.test/rubric', attempt: 1 }), { code: 'CONNECTOR_RESOURCE_ORIGIN_FORBIDDEN' });
});

test('production capability loader constructs shipped CDP and connector capabilities from bounded env config', () => {
  const { loadConfiguredRuntimeExternalCapabilities } = require('../lib/runtime-interaction-action-resolver');
  const capabilities = loadConfiguredRuntimeExternalCapabilities({
    env: {
      CTM_EXTERNAL_BROWSER_CDP_URL: 'http://127.0.0.1:9222',
      CTM_EXTERNAL_CONNECTORS_JSON: JSON.stringify([{ source: 'enterprise_wiki',
        endpoint: 'https://connector.example.test/v1/read', tokenEnv: 'WIKI_CONNECTOR_TOKEN',
        resourceOrigins: ['https://wiki.example.test'] }]),
      WIKI_CONNECTOR_TOKEN: 'secret',
    },
    cdpDependencies: { puppeteer: { connect: async () => { throw new Error('not called at configuration time'); } } },
    connectorDependencies: { transport: async () => { throw new Error('not called at configuration time'); } },
  });
  assert.equal(capabilities.externalAttachmentResolver.operationIdentity, 'opaque_idempotent');
  assert.deepEqual(capabilities.connectors.map((connector) => connector.source), ['enterprise_wiki']);
});

test('capability module load failures never echo module credentials or local paths', () => {
  const { loadConfiguredRuntimeExternalCapabilities } = require('../lib/runtime-interaction-action-resolver');
  assert.throws(() => loadConfiguredRuntimeExternalCapabilities({
    env: { CTM_EXTERNAL_CAPABILITIES_MODULE: '/private/config/capabilities.cjs' },
    loadModule: () => { throw new Error('Bearer module-secret at /private/config/capabilities.cjs'); },
  }), (error) => error.code === 'CTM_EXTERNAL_CAPABILITY_INVALID'
    && !/module-secret|\/private\/config/.test(error.message));
});

test('external attachment installs the same request fence before exposing the selected tab', async () => {
  let requestListener;
  let interception = false;
  const page = {
    url: () => 'https://docs.example.test/rubric',
    setRequestInterception: async (enabled) => { interception = enabled; },
    on: (name, listener) => { if (name === 'request') requestListener = listener; },
    mainFrame: () => ({}),
  };
  const resolver = {
    operationIdentity: 'opaque_idempotent',
    prepareOneTab: async (input) => ({ ...input, preparedHandle: 'prepared' }),
    attachPrepared: async (input) => ({ origin: input.origin, opaqueTabHandle: 'opaque',
      handle: { external: true, browser: { connected: true }, page, allowedOrigins: new Set([input.origin]) } }),
    reconcilePreparedExternal: async () => ({ status: 'not_applied' }),
    revoke: async () => {}, reconcileRevokeExternal: async () => ({ status: 'applied' }),
  };
  const adapter = new BrowserUseAdapter({ externalAttachmentResolver: resolver });
  await adapter.attachExternal({ origin: 'https://docs.example.test', attachmentToken: 'selected', operationId: 'attach' });
  assert.equal(interception, true);
  assert.equal(typeof requestListener, 'function');
});

test('external attachment rejects a resolver handle that cannot enforce the request fence', async () => {
  const resolver = {
    operationIdentity: 'opaque_idempotent',
    prepareOneTab: async (input) => ({ ...input, preparedHandle: 'prepared' }),
    attachPrepared: async (input) => ({ origin: input.origin, opaqueTabHandle: 'opaque', handle: { external: true } }),
    reconcilePreparedExternal: async () => ({ status: 'not_applied' }),
    revoke: async () => {}, reconcileRevokeExternal: async () => ({ status: 'applied' }),
  };
  const adapter = new BrowserUseAdapter({ externalAttachmentResolver: resolver });
  await assert.rejects(() => adapter.attachExternal({ origin: 'https://docs.example.test',
    attachmentToken: 'selected', operationId: 'attach' }), { code: 'BROWSER_EXTERNAL_INVALID' });
});
