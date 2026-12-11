'use strict';

// BuildRoute()/setRoutes()/selectUpstream() contract tests,
// plus a source-grep gate that keeps the proxy from ever re-growing base_url/
// header sniffing or an invented auth header outside the one legacy OAuth resolver.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const routesMod = require('../lib/model-proxy/routes');
const leadWorkerPicks = require('../lib/model-proxy/lead-worker-picks');
const workerTokens = require('../lib/model-proxy/tokens');
const upstreamHttp = require('../lib/model-proxy/upstream-http');
const nativeForwarder = require('../lib/model-proxy/native-claude-forwarder');
const nativeEndpoint = require('../lib/native-lead-endpoint');
const deploymentContract = require('@memda/shared/coding-model-deployment');

it('qualification requires explicit route/model choices without a tenant-specific pin', () => {
  const { assertExplicitSelection } = require('./helpers/provider-transition-quality-runner');
  assert.equal(typeof assertExplicitSelection, 'function');
  assert.doesNotThrow(() => assertExplicitSelection('fixture-provider-a', 'vendor/shared-wire-model'));
  assert.doesNotThrow(() => assertExplicitSelection('fixture-provider-b', 'another-model'));
  for (const value of [undefined, null, '', ' ', ' padded ', {}, 'x'.repeat(257)]) {
    assert.throws(() => assertExplicitSelection(value, 'selected-model'), /explicit routeId and modelId/);
    assert.throws(() => assertExplicitSelection('selected-route', value), /explicit routeId and modelId/);
  }
});

const EMPTY_REASONING_PARAMS = { low: {}, medium: {}, xhigh: {}, off: {} };

function validRow(overrides) {
  return Object.assign(
    {
      id: 'modal',
      type: 'openai-compatible',
      routable: true,
      upstream_apis: ['openai-chat'],
      base_url: 'https://gateway.example.com/v1',
      headers: { 'x-portkey-api-key': 'pk-test', 'x-portkey-provider': '@modal' },
      ca_cert_pem: null,
      max_output_tokens: null,
      reasoning_field: null,
      reasoning_effort_default: null,
      reasoning_params: {
        low: { reasoning_effort: 'low' },
        medium: { reasoning_effort: 'medium' },
        xhigh: { reasoning_effort: 'xhigh' },
        off: {},
      },
    },
    overrides,
  );
}

// ── buildRoute ────────────────────────────────────────────────────────────

describe('buildRoute — accepts a valid worker-route contract', () => {
  it('returns the expected fields, no kind, no invented auth header; headers deep-equal input', () => {
    const row = validRow();
    const route = routesMod.buildRoute(row);
    assert.equal(route.alias, 'modal');
    assert.equal(route.baseUrl, row.base_url);
    assert.deepEqual(route.headers, row.headers);
    assert.equal(route.caPem, null);
    assert.equal(route.maxOutputTokens, routesMod.DEFAULT_MAX_OUTPUT_TOKENS);
    // An unconfigured reasoning_field is null = "detect".
    assert.equal(route.reasoningField, null);
    assert.equal(route.reasoningEffortDefault, routesMod.DEFAULT_REASONING_EFFORT);
    assert.deepEqual(route.upstreamApis, ['openai-chat']);
    assert.deepEqual(route.reasoningParams, row.reasoning_params);
    assert.equal('kind' in route, false);
  });

  it('accepts the Z.ai /v4 base_url shape', () => {
    const route = routesMod.buildRoute(validRow({ base_url: 'https://api.z.ai/api/coding/paas/v4' }));
    assert.equal(route.baseUrl, 'https://api.z.ai/api/coding/paas/v4');
  });
});

describe('ModelDeployment v1 contract', () => {
  const valid = {
    version: 1, providerId: 'provider-a', routeId: 'route-a', wireModelId: 'same-slug',
    identityId: 'vendor/model-a', factsRevision: 'a'.repeat(64), protocol: 'openai-responses',
    contextTokens: 100000, inputTokens: null, maxOutputTokens: 4096,
    limitsSource: 'vendor', sourceKey: 'model-facts:vendor/model-a', observedAt: '2026-10-13T00:00:00.000Z',
    inputModalities: ['text'], toolCalling: null, reasoningLevels: [],
  };

  it('validates exact deployment identity and canonical hash independent of object key order', () => {
    const first = deploymentContract.validateModelDeployment(valid);
    const second = deploymentContract.validateModelDeployment(Object.fromEntries(Object.entries(valid).reverse()));
    assert.deepEqual(first, valid);
    assert.equal(deploymentContract.modelDeploymentHash(first), deploymentContract.modelDeploymentHash(second));
    assert.notEqual(deploymentContract.modelDeploymentHash(first), deploymentContract.modelDeploymentHash({ ...valid, routeId: 'route-b' }));
    assert.equal(deploymentContract.validateModelDeployments([
      valid, { ...valid, providerId: 'provider-b', routeId: 'route-b' },
    ]).length, 2, 'the same wire slug may describe distinct routes');
    const cloudflare = { ...valid, providerId: 'cloudflare', routeId: 'cloudflare', wireModelId: '@cf/meta/model', identityId: '@cf/meta/model' };
    assert.equal(deploymentContract.validateModelDeployment(cloudflare).wireModelId, '@cf/meta/model');
    assert.throws(() => deploymentContract.validateModelDeployment(valid, { routeId: 'route-b' }), /routeId mismatch/);
    assert.throws(() => deploymentContract.validateModelDeployment(valid, { providerId: 'provider-b' }), /providerId mismatch/);
    assert.throws(() => deploymentContract.validateModelDeployments([valid, valid]), /duplicate deployment/);
  });

  it('keeps deployment identity stable across observation refreshes but changes it for semantic facts', () => {
    const original = deploymentContract.modelDeploymentHash(valid);
    const refreshed = { ...valid, observedAt: '2026-10-14T00:00:00.000Z' };
    const changedContext = { ...valid, contextTokens: 120000 };
    assert.equal(deploymentContract.modelDeploymentHash(refreshed), original);
    assert.notEqual(deploymentContract.modelDeploymentHash(changedContext), original);
    assert.equal(deploymentContract.modelDeploymentsHash([refreshed]), deploymentContract.modelDeploymentsHash([valid]));
  });

  it('rejects nonpositive limits and credential-like provenance', () => {
    assert.throws(() => deploymentContract.validateModelDeployment({ ...valid, contextTokens: 0 }));
    assert.throws(() => deploymentContract.validateModelDeployment({ ...valid, sourceKey: 'Authorization: Bearer secret' }));
  });
});

describe('stored delegate pick authorization metadata', () => {
  const sessionId = 'pick-session';
  const pick = (overrides = {}) => ({ ctmSessionId: sessionId, processGeneration: 7,
    harness: 'claude-code', revision: 3, alias: 'selected-route', model: 'selected-model',
    metadataRevision: 'a'.repeat(64), ...overrides });
  const lead = (overrides = {}) => ({ ctmSessionId: sessionId, kind: 'lead', purpose: 'routed-primary',
    delegateScope: true, processGeneration: 7, harness: 'claude-code', aliases: ['primary-route'], ...overrides });

  it('requires complete bounded pick metadata before replacing the trusted table', () => {
    leadWorkerPicks.setPicks([]);
    leadWorkerPicks.setPicks([pick()]);
    assert.deepEqual(leadWorkerPicks.getPick(sessionId), { processGeneration: 7, harness: 'claude-code',
      revision: 3, alias: 'selected-route', model: 'selected-model', effort: undefined, metadataRevision: 'a'.repeat(64) });
    for (const invalid of [
      pick({ processGeneration: 0 }), pick({ harness: 'unknown-cli' }), pick({ revision: 0 }),
      pick({ revision: 0x80000000 }), pick({ metadataRevision: 'missing' }),
      pick({ alias: 'https://forged.invalid' }), pick({ model: '' }), pick({ owner: 'forged' }),
    ]) assert.throws(() => leadWorkerPicks.setPicks([invalid]));
    assert.throws(() => leadWorkerPicks.setPicks([pick(), pick({ revision: 4 })]), /duplicate session/);
    assert.deepEqual(leadWorkerPicks.getPick(sessionId), { processGeneration: 7, harness: 'claude-code',
      revision: 3, alias: 'selected-route', model: 'selected-model', effort: undefined, metadataRevision: 'a'.repeat(64) },
      'a malformed replacement never mutates the already validated table');
  });

  it('only the matching live lead generation/harness with delegate scope resolves a pick', () => {
    leadWorkerPicks.setPicks([pick()]);
    const resolved = leadWorkerPicks.resolveWorkerAlias({ token: 'ctml_token', tokenEntry: lead(),
      tokenAlias: 'primary-route', model: 'memda-worker' });
    assert.deepEqual(resolved, { swapped: true, alias: 'selected-route', model: 'selected-model',
      effort: undefined, metadataRevision: 'a'.repeat(64), processGeneration: 7,
      harness: 'claude-code', revision: 3, source: 'pick' });
    assert.deepEqual(leadWorkerPicks.resolveWorkerAlias({ token: 'ctml_token',
      tokenEntry: lead({ processGeneration: 8 }), tokenAlias: 'primary-route', model: 'memda-worker' }), { error: 'stale_pick' });
    assert.deepEqual(leadWorkerPicks.resolveWorkerAlias({ token: 'ctml_token',
      tokenEntry: lead({ harness: 'codex-cli' }), tokenAlias: 'primary-route', model: 'memda-worker' }), { error: 'stale_pick' });
    assert.deepEqual(leadWorkerPicks.resolveWorkerAlias({ token: 'ctml_token',
      tokenEntry: lead({ delegateScope: false }), tokenAlias: 'primary-route', model: 'memda-worker' }), { swapped: false });
    assert.deepEqual(leadWorkerPicks.resolveWorkerAlias({ token: 'ctmw_token',
      tokenEntry: { ...lead(), kind: 'worker' }, tokenAlias: 'primary-route', model: 'memda-worker' }), { swapped: false });
  });
});

// The immutable transport carrier of a native-passthrough owner, and the certificate index that
// resolves a public fingerprint to the live token behind it. Registry-side contracts only — no ingress,
// no proxy, no DB, no TLS: the foundation, not activation.
describe('lead token native transport carrier', () => {
  const TOKEN = `ctml_${'a'.repeat(32)}`;
  const OTHER_TOKEN = `ctml_${'c'.repeat(32)}`;
  const FINGERPRINT = 'd'.repeat(64);
  const OTHER_FINGERPRINT = 'e'.repeat(64);
  // -R: the PUBLIC settings-resource locator the parent reserves for the exact attempt before
  // dispatch. 32 lowercase hex, a directory reference and never a credential.
  const SETTINGS_REF = '1f'.repeat(16);
  const OTHER_SETTINGS_REF = '2f'.repeat(16);
  const nativeOwner = (overrides = {}) => ({ token: TOKEN, ctmSessionId: 'native-carrier-session',
    aliases: ['anthropic-oauth'], bindings: [], processGeneration: 3, purpose: 'native-claude-passthrough',
    delegateScope: true, harness: 'claude-code', providerThreadId: 'native-carrier-thread', ...overrides });
  const mtlsOwner = (overrides = {}) => nativeOwner({ nativeTransport: 'mtls-v1', nativeCertFingerprint: FINGERPRINT,
    nativeSettingsRef: SETTINGS_REF, ...overrides });
  const routedOwner = (overrides = {}) => ({ token: TOKEN, ctmSessionId: 'routed-carrier-session',
    aliases: ['r1'], bindings: [{ alias: 'r1', wireModelId: 'm', harness: 'claude-code', metadataRevision: 'a'.repeat(64) }],
    processGeneration: 3, purpose: 'routed-primary', delegateScope: true, harness: 'claude-code', ...overrides });

  beforeEach(() => workerTokens.resetTokens());
  afterEach(() => workerTokens.resetTokens());

  it('an owner registered before the carrier existed stays on the legacy lane, byte-for-byte', () => {
    assert.deepEqual(workerTokens.registerLeadToken(nativeOwner()), { token: TOKEN });
    assert.equal(workerTokens.leadTokenNativeTransport(TOKEN), 'legacy-bearer',
      'a missing carrier normalizes to the legacy lane for a native registration');
    const binding = workerTokens.leadTokenBinding(TOKEN);
    assert.equal('nativeTransport' in binding, false,
      'the pre-change projection keeps its exact shape: absence IS the legacy carrier');
    assert.equal('nativeCertFingerprint' in binding, false,
      'and a legacy owner has no certificate to name');
    assert.equal('nativeSettingsRef' in binding, false,
      'and no reserved settings directory either');
    assert.deepEqual(binding, { ctmSessionId: 'native-carrier-session', aliases: ['anthropic-oauth'], bindings: [],
      processGeneration: 3, purpose: 'native-claude-passthrough', delegateScope: true, harness: 'claude-code',
      providerThreadId: 'native-carrier-thread' });
    assert.equal(workerTokens.leadTokenForNativeCertificate(FINGERPRINT), null,
      'a legacy owner is never reachable through the certificate index');
  });

  it('an mtls-v1 owner carries its carrier and certificate fingerprint through the binding projection', () => {
    assert.deepEqual(workerTokens.registerLeadToken(mtlsOwner()), { token: TOKEN });
    assert.equal(workerTokens.leadTokenNativeTransport(TOKEN), 'mtls-v1');
    assert.deepEqual(workerTokens.leadTokenBinding(TOKEN), { ctmSessionId: 'native-carrier-session',
      aliases: ['anthropic-oauth'], bindings: [], processGeneration: 3, purpose: 'native-claude-passthrough',
      delegateScope: true, harness: 'claude-code', providerThreadId: 'native-carrier-thread',
      nativeTransport: 'mtls-v1', nativeCertFingerprint: FINGERPRINT, nativeSettingsRef: SETTINGS_REF });
  });

  it('an omitted carrier and an explicit legacy-bearer are one registration, never a rebind', () => {
    assert.deepEqual(workerTokens.registerLeadToken(nativeOwner()), { token: TOKEN });
    assert.deepEqual(workerTokens.registerLeadToken(nativeOwner({ nativeTransport: 'legacy-bearer' })), { token: TOKEN },
      'the default is a resolved value, not a second carrier identity');
    assert.equal(workerTokens.leadTokenNativeTransport(TOKEN), 'legacy-bearer');
    assert.equal('nativeTransport' in workerTokens.leadTokenBinding(TOKEN), false,
      'an explicitly named legacy carrier is still stored exactly like an omitted one');
  });

  it('the same token can never be rebound to the other carrier', () => {
    assert.deepEqual(workerTokens.registerLeadToken(mtlsOwner()), { token: TOKEN });
    assert.throws(() => workerTokens.registerLeadToken(nativeOwner({ nativeTransport: 'legacy-bearer' })), /conflict|rebind/i);
    assert.equal(workerTokens.leadTokenNativeTransport(TOKEN), 'mtls-v1', 'a refused rebind leaves the owner untouched');
    assert.equal(workerTokens.leadTokenForNativeCertificate(FINGERPRINT), TOKEN);

    workerTokens.resetTokens();
    assert.deepEqual(workerTokens.registerLeadToken(nativeOwner()), { token: TOKEN });
    assert.throws(() => workerTokens.registerLeadToken(mtlsOwner()), /conflict|rebind/i,
      'a legacy owner is never reinterpreted as an mTLS grant in place');
    assert.equal(workerTokens.leadTokenNativeTransport(TOKEN), 'legacy-bearer');
    assert.equal(workerTokens.leadTokenForNativeCertificate(FINGERPRINT), null);
  });

  it('the same token can never swap its certificate fingerprint', () => {
    assert.deepEqual(workerTokens.registerLeadToken(mtlsOwner()), { token: TOKEN });
    assert.throws(() => workerTokens.registerLeadToken(mtlsOwner({ nativeCertFingerprint: OTHER_FINGERPRINT })),
      /conflict|rebind|already bound/i, 'a live owner cannot acquire a second certificate');
    assert.equal(workerTokens.leadTokenForNativeCertificate(FINGERPRINT), TOKEN);
    assert.equal(workerTokens.leadTokenForNativeCertificate(OTHER_FINGERPRINT), null);
    assert.deepEqual(workerTokens.registerLeadToken(mtlsOwner()), { token: TOKEN }, 'an exact replay stays idempotent');
  });

  it('the same token can never swap the public settings reference it reserved', () => {
    assert.deepEqual(workerTokens.registerLeadToken(mtlsOwner()), { token: TOKEN });
    assert.throws(() => workerTokens.registerLeadToken(mtlsOwner({ nativeSettingsRef: OTHER_SETTINGS_REF })),
      /conflict|rebind/i, 'a live owner cannot silently start pointing at another reserved directory');
    assert.equal(workerTokens.leadTokenBinding(TOKEN).nativeSettingsRef, SETTINGS_REF,
      'a refused rebind leaves the owner on the directory it actually reserved');
    assert.deepEqual(workerTokens.registerLeadToken(mtlsOwner()), { token: TOKEN }, 'an exact replay stays idempotent');
    // The locator shares the carrier's immutability, in both directions.
    workerTokens.resetTokens();
    assert.deepEqual(workerTokens.registerLeadToken(nativeOwner()), { token: TOKEN });
    assert.throws(() => workerTokens.registerLeadToken(nativeOwner({ nativeSettingsRef: SETTINGS_REF })),
      /legacy-bearer accepts no settings reference/, 'a legacy owner can never acquire one');
    assert.throws(() => workerTokens.registerLeadToken(nativeOwner({ nativeSettingsRef: 7 })),
      TypeError, 'and a non-string is refused as a type error, not coerced');
    assert.equal(workerTokens.tokenCount(), 1);
  });

  it('requires a fingerprint and a settings reference for mtls-v1 and refuses both on the legacy carrier', () => {
    for (const nativeCertFingerprint of [undefined, null]) {
      assert.throws(() => workerTokens.registerLeadToken(nativeOwner({ nativeTransport: 'mtls-v1', nativeCertFingerprint })),
        /requires the client certificate fingerprint/);
    }
    for (const nativeSettingsRef of [undefined, null]) {
      assert.throws(() => workerTokens.registerLeadToken(nativeOwner({ nativeTransport: 'mtls-v1',
        nativeCertFingerprint: FINGERPRINT, nativeSettingsRef })), /requires the public settings reference/);
    }
    assert.throws(() => workerTokens.registerLeadToken(nativeOwner({ nativeTransport: 'legacy-bearer', nativeCertFingerprint: FINGERPRINT })),
      /legacy-bearer accepts no certificate fingerprint/);
    // The ref guard is pinned by an input that carries NO certificate: with a valid digest present the
    // certificate guard runs first (and is asserted above on its own), so a combined input could never
    // prove the ref rule. Isolation, not guard order, is what makes this assertion specific.
    assert.throws(() => workerTokens.registerLeadToken(nativeOwner({ nativeTransport: 'legacy-bearer', nativeSettingsRef: SETTINGS_REF })),
      /legacy-bearer accepts no settings reference/);
    // Both native fields on the legacy lane stay refused as well — by the certificate guard, which is
    // the one that actually fires for that input, so that is the error asserted here.
    assert.throws(() => workerTokens.registerLeadToken(nativeOwner({ nativeTransport: 'legacy-bearer', nativeCertFingerprint: FINGERPRINT,
      nativeSettingsRef: SETTINGS_REF })), /legacy-bearer accepts no certificate fingerprint/,
    'naming both native fields on the legacy lane is refused too');
    assert.throws(() => workerTokens.registerLeadToken(nativeOwner({ nativeCertFingerprint: FINGERPRINT })),
      /legacy-bearer accepts no certificate fingerprint/, 'an unnamed carrier is the legacy lane, which has no certificate');
    assert.throws(() => workerTokens.registerLeadToken(nativeOwner({ nativeSettingsRef: SETTINGS_REF })),
      /legacy-bearer accepts no settings reference/, 'and an unnamed carrier names no reserved directory either');
    assert.equal(workerTokens.tokenCount(), 0);
  });

  it('refuses an unknown carrier or a malformed fingerprint before anything reaches the registry', () => {
    for (const nativeTransport of ['', 'plaintext', 'MTLS-V1', 'mtls', 'endpoint-v1', 7, {},
      ['mtls-v1'], new String('mtls-v1')]) {
      assert.throws(() => workerTokens.registerLeadToken(nativeOwner({ nativeTransport, nativeCertFingerprint: FINGERPRINT })),
        TypeError, JSON.stringify(nativeTransport));
    }
    // Regression: `.test()` coerces, so a single-element
    // array holding a well-formed digest passed a bare regex check and was then STORED as that object —
    // a fingerprint no certificate could ever reproduce, and one a later lookup would compare by
    // coercion too. The `typeof` guard is what makes the boundary a boundary, so every non-primitive
    // shape is refused here, before the write.
    for (const nativeCertFingerprint of ['', 'd'.repeat(63), 'd'.repeat(65), 'D'.repeat(64), `${'d'.repeat(63)}g`, 7, {},
      [FINGERPRINT], [], [FINGERPRINT, FINGERPRINT], [[FINGERPRINT]], new String(FINGERPRINT)]) {
      assert.throws(() => workerTokens.registerLeadToken(nativeOwner({ nativeTransport: 'mtls-v1', nativeCertFingerprint })),
        TypeError, JSON.stringify(nativeCertFingerprint));
    }
    // The settings locator has its own exact grammar: 32 lowercase hex characters. A digest-length value,
    // a wrong-case value, a short value, a non-hex value and every non-primitive shape are refused here,
    // before the registry is touched.
    for (const nativeSettingsRef of ['', '1f'.repeat(15), '1f'.repeat(17), '1F'.repeat(16), `${'1f'.repeat(15)}g`,
      7, {}, [SETTINGS_REF], [], [SETTINGS_REF, SETTINGS_REF], [[SETTINGS_REF]], new String(SETTINGS_REF), FINGERPRINT]) {
      assert.throws(() => workerTokens.registerLeadToken(nativeOwner({ nativeTransport: 'mtls-v1',
        nativeCertFingerprint: FINGERPRINT, nativeSettingsRef })), TypeError, JSON.stringify(nativeSettingsRef));
    }
    assert.equal(workerTokens.tokenCount(), 0);
    assert.equal(workerTokens.leadTokenForNativeCertificate(FINGERPRINT), null,
      'a refused fingerprint never becomes certificate authority');
    assert.equal(workerTokens.leadTokenNativeTransport(TOKEN), null);
  });

  it('a routed-primary registration refuses supplied native fields and keeps its existing shape', () => {
    for (const overrides of [{ nativeTransport: 'mtls-v1', nativeCertFingerprint: FINGERPRINT },
      { nativeTransport: 'legacy-bearer' }, { nativeCertFingerprint: FINGERPRINT }]) {
      assert.throws(() => workerTokens.registerLeadToken(routedOwner(overrides)), /native Claude passthrough/i,
        JSON.stringify(overrides));
    }
    // A settings reference alone is still a native field: the routed-primary lane never reserves a directory.
    for (const overrides of [{ nativeSettingsRef: SETTINGS_REF },
      { nativeTransport: 'mtls-v1', nativeCertFingerprint: FINGERPRINT, nativeSettingsRef: SETTINGS_REF },
      { nativeTransport: 'legacy-bearer', nativeSettingsRef: SETTINGS_REF }]) {
      assert.throws(() => workerTokens.registerLeadToken(routedOwner(overrides)), /native Claude passthrough/i,
        JSON.stringify(overrides));
    }
    assert.deepEqual(workerTokens.registerLeadToken(routedOwner()), { token: TOKEN });
    assert.equal('nativeTransport' in workerTokens.leadTokenBinding(TOKEN), false);
    assert.equal('nativeCertFingerprint' in workerTokens.leadTokenBinding(TOKEN), false);
    assert.equal('nativeSettingsRef' in workerTokens.leadTokenBinding(TOKEN), false);
    assert.equal(workerTokens.leadTokenNativeTransport(TOKEN), null, 'only a native owner has a carrier');
    assert.equal(workerTokens.leadTokenForNativeCertificate(FINGERPRINT), null, 'a routed owner owns no certificate');
  });

  it('resolves a live mtls owner from its certificate fingerprint, and nothing else', () => {
    assert.deepEqual(workerTokens.registerLeadToken(mtlsOwner()), { token: TOKEN });
    assert.equal(workerTokens.leadTokenForNativeCertificate(FINGERPRINT), TOKEN);
    // The lookup takes a fingerprint and NOTHING else, so no header, body or caller claim can nominate
    // an owner: a value that merely looks like a digest resolves nothing, and neither does another
    // owner's real digest.
    for (const supplied of ['', 'd'.repeat(63), 'd'.repeat(65), 'D'.repeat(64), `${'d'.repeat(63)}0`,
      OTHER_FINGERPRINT, 7, {}, null, undefined, [FINGERPRINT]]) {
      assert.equal(workerTokens.leadTokenForNativeCertificate(supplied), null, JSON.stringify(supplied));
    }
    assert.equal(workerTokens.leadTokenForNativeCertificate(FINGERPRINT), TOKEN, 'a forged probe leaves the owner live');
  });

  it('refuses a certificate already bound to another live owner, and releases it when that owner is revoked', () => {
    assert.deepEqual(workerTokens.registerLeadToken(mtlsOwner()), { token: TOKEN });
    assert.throws(() => workerTokens.registerLeadToken(mtlsOwner({ token: OTHER_TOKEN, ctmSessionId: 'other-native-session' })),
      /already bound to another live owner/);
    assert.equal(workerTokens.tokenCount(), 1, 'a refused certificate never joins the registry');
    assert.equal(workerTokens.leadTokenForNativeCertificate(FINGERPRINT), TOKEN);

    assert.equal(workerTokens.revokeWorkerToken(TOKEN), true);
    assert.equal(workerTokens.leadTokenForNativeCertificate(FINGERPRINT), null, 'a revoked owner has no certificate authority');
    assert.deepEqual(workerTokens.registerLeadToken(mtlsOwner({ token: OTHER_TOKEN, ctmSessionId: 'other-native-session' })),
      { token: OTHER_TOKEN }, 'a superseded owner releases the certificate for a genuinely new owner');
    assert.equal(workerTokens.leadTokenForNativeCertificate(FINGERPRINT), OTHER_TOKEN);

    workerTokens.resetTokens();
    assert.equal(workerTokens.leadTokenForNativeCertificate(FINGERPRINT), null, 'a reset leaves no certificate authority behind');
  });

  it('exposes the two-carrier vocabulary the proxy and the migration must agree on', () => {
    assert.deepEqual([...workerTokens.NATIVE_TRANSPORTS], ['legacy-bearer', 'mtls-v1']);
    assert.equal(workerTokens.NATIVE_TRANSPORT_LEGACY, 'legacy-bearer');
    assert.equal(workerTokens.NATIVE_TRANSPORT_MTLS, 'mtls-v1');
    assert.equal(workerTokens.NATIVE_CERT_FINGERPRINT_RE.test(FINGERPRINT), true);
    assert.equal(workerTokens.NATIVE_CERT_FINGERPRINT_RE.test('D'.repeat(64)), false, 'the digest is lowercase hex');
    assert.equal(workerTokens.NATIVE_SETTINGS_REF_RE.test(SETTINGS_REF), true, 'the settings locator is 32 lowercase hex');
    for (const value of [SETTINGS_REF.toUpperCase(), SETTINGS_REF.slice(0, 31), `${SETTINGS_REF}0`, FINGERPRINT, '']) {
      assert.equal(workerTokens.NATIVE_SETTINGS_REF_RE.test(value), false, JSON.stringify(value));
    }
  });

  it('resolves null for an unknown token, a worker token, or a non-lead entry', () => {
    assert.equal(workerTokens.leadTokenNativeTransport(`ctml_${'b'.repeat(32)}`), null);
    assert.equal(workerTokens.leadTokenNativeTransport(`ctmw_${'b'.repeat(32)}`), null);
    assert.equal(workerTokens.leadTokenNativeTransport(undefined), null);
  });
});

describe('worker capability reasoning replay contract', () => {
  const cap = (overrides = {}) => ({ model_id: 'm', harness: 'claude-code', state: 'production', revision: 1,
    expires_at: '2099-01-01T00:00:00Z', generation_protocol: 'openai-chat', count_tokens_mode: 'upstream',
    max_output_tokens: null, reasoning_field: 'reasoning_content', effort_params: null, ...overrides });

  it('preserves opt-in text and legacy missing-field defaults', () => {
    const route = routesMod.buildRoute(validRow({ worker_capabilities: [cap({ reasoning_replay: 'text' }), cap({ model_id: 'legacy' })] }));
    const optedIn = routesMod.selectUpstream(route, 'anthropic', 'm');
    assert.equal(optedIn.capability.reasoning_replay, 'text');
    assert.equal(routesMod.selectUpstream(route, 'anthropic', 'legacy').capability.reasoning_replay, undefined);
  });

  it('rejects unknown or unsupported replay combinations before selecting an upstream', () => {
    for (const capability of [cap({ reasoning_replay: 'opaque' }), cap({ reasoning_replay: 'text', reasoning_field: null }),
      cap({ reasoning_replay: 'text', generation_protocol: 'anthropic-messages' })]) {
      const route = routesMod.buildRoute(validRow({ worker_capabilities: [capability] }));
      assert.equal(routesMod.selectUpstream(route, 'anthropic', 'm'), null);
    }
  });
});

describe('profile-pinned token counter route validation', () => {
  const profile = () => ({ format: 'huggingface-json-v1', tokenizer_sha256: 'a'.repeat(64), config_sha256: 'b'.repeat(64),
    template_sha256: 'c'.repeat(64), calibration_sha256: 'd'.repeat(64), max_input_bytes: 262144, max_messages: 128,
    max_tools: 16, extra_tokens: 3, parameters: { reasoning_effort: 'high', clear_thinking: true } });
  const cap = (overrides = {}) => ({ model_id: 'count-model', harness: 'claude-code', state: 'production', revision: 1,
    expires_at: '2099-01-01T00:00:00Z', generation_protocol: 'openai-chat', count_tokens_mode: 'local-estimate',
    max_output_tokens: null, reasoning_field: 'reasoning_content', effort_params: null, ...overrides });

  it('retains a valid profile and rejects malformed or unsupported profile combinations', () => {
    const validRoute = routesMod.buildRoute(validRow({ worker_capabilities: [cap({ count_tokenizer: profile() })] }));
    assert.deepEqual(routesMod.selectUpstream(validRoute, 'anthropic', 'count-model').capability.count_tokenizer, profile());
    for (const invalid of [
      cap({ count_tokenizer: { ...profile(), tokenizer_sha256: '/tmp/tokenizer.json' } }),
      cap({ count_tokens_mode: 'upstream', count_tokenizer: profile() }),
      cap({ harness: 'codex-cli', count_tokenizer: profile() }),
      // An explicit reasoning_replay:'text' is now accepted for BOTH
      // harnesses, so codex-cli + 'text' without a profile is no longer rejected
      // here -- it moves to the accepted set below. It is still rejected when the
      // protocol is not chat-translate or the field is unsafe.
      cap({ harness: 'codex-cli', generation_protocol: 'openai-responses', reasoning_replay: 'text' }),
      cap({ harness: 'codex-cli', generation_protocol: 'openai-responses', count_tokenizer: profile() }),
      cap({ generation_protocol: 'openai-responses', count_tokenizer: profile() }),
      cap({ count_tokenizer: { ...profile(), parameters: { reasoning_effort: 'medium', clear_thinking: true } } }),
      cap({ reasoning_replay: 'text', reasoning_field: 'content' }),
      cap({ effort_params: { off: { model: 'replacement' } } }),
    ]) {
      const route = routesMod.buildRoute(validRow({ worker_capabilities: [invalid] }));
      assert.equal(routesMod.workerCapabilityForModel(route, 'count-model', invalid.harness).invalid, true);
    }
    const anthropicMessages = routesMod.buildRoute(validRow({ worker_capabilities: [cap({
      generation_protocol: 'anthropic-messages', count_tokenizer: profile(),
    })] }));
    assert.equal(routesMod.workerCapabilityForModel(anthropicMessages, 'count-model', 'claude-code').invalid, false);
    const codexLegacy = routesMod.buildRoute(validRow({ worker_capabilities: [cap({
      harness: 'codex-cli', generation_protocol: 'openai-responses', count_tokenizer: null, reasoning_replay: null,
    })] }));
    assert.equal(routesMod.workerCapabilityForModel(codexLegacy, 'count-model', 'codex-cli').invalid, false);
    // Codex-cli + openai-chat + explicit reasoning_replay:'text' is now
    // valid (replay is no longer claude-code only).
    const codexReplay = routesMod.buildRoute(validRow({ worker_capabilities: [cap({
      harness: 'codex-cli', generation_protocol: 'openai-chat', reasoning_replay: 'text',
    })] }));
    assert.equal(routesMod.workerCapabilityForModel(codexReplay, 'count-model', 'codex-cli').invalid, false);
  });
});

describe('buildRoute — rejects a malformed contract with route_contract_invalid', () => {
  const cases = [
    ['missing upstream_apis', validRow({ upstream_apis: undefined })],
    ['empty upstream_apis', validRow({ upstream_apis: [] })],
    ['unknown api value', validRow({ upstream_apis: ['carrier-pigeon'] })],
    ['base_url with no version segment', validRow({ base_url: 'https://h' })],
    ['base_url with a trailing slash after the version segment', validRow({ base_url: 'https://h/v1/' })],
    ['headers is a string', validRow({ headers: 'not-an-object' })],
    ['reasoning_params missing off', validRow({ reasoning_params: { low: {}, medium: {}, xhigh: {} } })],
  ];
  for (const [label, row] of cases) {
    it(label, () => {
      assert.throws(() => routesMod.buildRoute(row), (err) => err && err.code === 'route_contract_invalid');
    });
  }
});

// ── setRoutes: bulk build, warn-once-per-alias-per-call ────────────────────

describe('setRoutes — 500 rows, every 7th (0-indexed) invalid', () => {
  it('routeCount is 429 (428 built + 1 built-in); exactly 72 console.warn calls; no duplicate warns within one call; constant work per row', () => {
    // Work counter: every row is wrapped in a Proxy that
    // counts its own property reads. Linear setRoutes does a
    // constant amount of work per row, so every row of the same shape is read
    // the same number of times regardless of its index; a rescan of earlier rows
    // (dedupe by walking the table, etc.) would make early rows' counts grow.
    const reads = new Array(500).fill(0);
    const counted = (row, i) => new Proxy(row, {
      get(target, prop, receiver) {
        reads[i] += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    const rows = [];
    for (let i = 0; i < 500; i++) {
      if (i % 7 === 0) {
        rows.push(counted({ id: `bad-${i}`, upstream_apis: [] }, i)); // invalid: empty upstream_apis
      } else {
        rows.push(counted(validRow({ id: `ok-${i}` }), i));
      }
    }
    const invalidCount = rows.filter((_, i) => i % 7 === 0).length;
    assert.equal(invalidCount, 72, 'sanity: ceil(500/7) invalid rows');

    const origWarn = console.warn;
    const warnCalls = [];
    console.warn = (...args) => warnCalls.push(args.join(' '));
    try {
      reads.fill(0);
      routesMod.setRoutes(rows);
      const validReads = reads.filter((_, i) => i % 7 !== 0);
      const invalidReads = reads.filter((_, i) => i % 7 === 0);
      assert.ok(validReads[0] > 0 && invalidReads[0] > 0, 'sanity: the counter observes row reads');
      assert.deepEqual(new Set(validReads), new Set([validReads[0]]),
        'every valid row is read the same number of times (no per-index rescans)');
      assert.deepEqual(new Set(invalidReads), new Set([invalidReads[0]]),
        'every invalid row is read the same number of times (no per-index rescans)');
      assert.equal(routesMod.routeCount(), 429);
      assert.equal(warnCalls.length, 72);
      const uniqueAliases = new Set(warnCalls.map((line) => line.match(/alias=(\S+)/)[1]));
      assert.equal(uniqueAliases.size, 72, 'no duplicate warns for the same alias within one call');

      warnCalls.length = 0;
      routesMod.setRoutes(rows);
      assert.equal(warnCalls.length, 72, 'calling setRoutes again with the same array emits the same count');
    } finally {
      console.warn = origWarn;
      routesMod.resetRoutes();
    }
  });
});

// ── selectUpstream ──────────────────────────────────────────────────────────

describe('selectUpstream — api-set x face matrix', () => {
  const matrix = [
    [['anthropic-messages'], 'anthropic', { mode: 'passthrough', api: 'anthropic-messages' }],
    [['anthropic-messages'], 'responses', null],
    [['openai-responses', 'openai-chat'], 'anthropic', { mode: 'chat-translate', api: 'openai-chat' }],
    [['openai-responses', 'openai-chat'], 'responses', { mode: 'passthrough', api: 'openai-responses' }],
    [['openai-chat'], 'anthropic', { mode: 'chat-translate', api: 'openai-chat' }],
    [['openai-chat'], 'responses', { mode: 'chat-translate', api: 'openai-chat' }],
    [[], 'anthropic', null],
    [[], 'responses', null],
  ];
  for (const [apis, face, expected] of matrix) {
    it(`upstreamApis=${JSON.stringify(apis)} face=${face} -> ${JSON.stringify(expected)}`, () => {
      const route = { upstreamApis: apis };
      assert.deepEqual(routesMod.selectUpstream(route, face), expected);
    });
  }
});

describe('worker capability selection', () => {
  const capability = (model_id, generation_protocol, count_tokens_mode, harness = 'claude-code', overrides = {}) => ({
    model_id, harness, state: 'conformant', revision: 1,
    expires_at: '2099-01-01T00:00:00Z', generation_protocol, count_tokens_mode,
    max_output_tokens: 4096, reasoning_field: 'reasoning_content', effort_params: {},
    ...overrides,
  });

  it('selects exact model protocols independently on a shared route', () => {
    const route = routesMod.buildRoute(validRow({
      upstream_apis: ['openai-chat'],
      worker_capabilities: [
        capability('modal/glm-native', 'anthropic-messages', 'local-estimate'),
        capability('modal/glm-native', 'openai-responses', 'upstream', 'codex-cli', { reasoning_field: null, effort_params: null, max_output_tokens: null }),
        capability('modal/glm-chat', 'openai-chat', 'upstream'),
        capability('modal/glm-chat', 'openai-chat', 'upstream', 'codex-cli', { max_output_tokens: 2048, reasoning_field: 'reasoning_effort', effort_params: { high: { reasoning_effort: 'high' } } }),
      ],
    }));
    assert.deepEqual(routesMod.selectUpstream(route, 'anthropic', 'modal/glm-native'), {
      mode: 'passthrough', api: 'anthropic-messages', capability: route.workerCapabilities[0],
    });
    assert.equal(routesMod.selectUpstream(route, 'responses', 'modal/glm-native').api, 'openai-responses');
    assert.equal(routesMod.selectUpstream(route, 'anthropic', 'modal/glm-chat').mode, 'chat-translate');
    assert.equal(routesMod.selectUpstream(route, 'anthropic', 'modal/glm-chat').capability.count_tokens_mode, 'upstream');
    assert.equal(routesMod.selectUpstream(route, 'responses', 'modal/glm-chat').mode, 'chat-translate');
    assert.equal(routesMod.selectUpstream(route, 'responses', 'modal/glm-chat').capability.max_output_tokens, 2048);
    assert.equal(routesMod.selectUpstream(route, 'anthropic', 'modal/glm-native-extra').mode, 'chat-translate');
  });

  it('falls back for expired records while quarantined and malformed exact records fail closed', () => {
    const route = routesMod.buildRoute(validRow({
      worker_capabilities: [
        capability('bad', 'anthropic-messages', 'local'),
        { ...capability('expired', 'anthropic-messages', 'local-estimate'), expires_at: '2000-01-01T00:00:00Z' },
        { ...capability('bad-revision', 'anthropic-messages', 'local-estimate'), revision: 'r1' },
        capability('codex-expired', 'openai-responses', 'upstream', 'codex-cli', { expires_at: '2000-01-01T00:00:00Z' }),
        capability('codex-malformed', 'openai-chat', 'upstream', 'codex-cli', { effort_params: [] }),
        capability('quarantined', 'anthropic-messages', 'local-estimate', 'claude-code', { state: 'quarantined' }),
      ],
    }));
    assert.equal(routesMod.selectUpstream(route, 'anthropic', 'bad'), null);
    assert.deepEqual(routesMod.selectUpstream(route, 'anthropic', 'expired'), { mode: 'chat-translate', api: 'openai-chat' });
    assert.equal(routesMod.selectUpstream(route, 'anthropic', 'bad-revision'), null);
    assert.deepEqual(routesMod.selectUpstream(route, 'responses', 'codex-expired'), { mode: 'chat-translate', api: 'openai-chat' });
    assert.equal(routesMod.selectUpstream(route, 'responses', 'codex-malformed'), null);
    assert.equal(routesMod.selectUpstream(route, 'anthropic', 'quarantined'), null);
    assert.equal(routesMod.selectUpstream(route, 'anthropic', 'unrelated').mode, 'chat-translate');
  });
});

// ── Built-in alias ───────────────────────────────────────────────────────

describe('built-in anthropic-oauth alias', () => {
  it('has upstreamApis [anthropic-messages], baseUrl ending /v1, authMode oauth, no kind', () => {
    const route = routesMod.getRoute(routesMod.ANTHROPIC_OAUTH_ALIAS);
    assert.deepEqual(route.upstreamApis, ['anthropic-messages']);
    assert.match(route.baseUrl, /\/v1$/);
    assert.equal(route.authMode, 'oauth');
    assert.equal('kind' in route, false);
  });
});

// ── source-grep gate ──────
//
// Scans lib/model-proxy/*.js and oauth-proxy.js for:
// "portkey", "api.openai.com", "classifyKind", "route.kind"; and an
// `headers['authorization'] =` / `headers['x-api-key'] =` assignment OUTSIDE
// the brace-matched body of a function literally named _resolveHeadersForOauth
// (the one place the built-in legacy OAuth route is allowed to mint a header).
// Exported as a plain function so the
// meta-test below can prove the scanner itself actually fires.
function findForbiddenPatternViolations(source, label) {
  const violations = [];
  const forbidden = [/portkey/i, /api\.openai\.com/i, /classifyKind/i, /route\.kind/i];

  let exemptStart = -1;
  let exemptEnd = -1;
  const fnMatch = source.match(/function\s+_resolveHeadersForOauth\s*\([^)]*\)\s*\{/);
  if (fnMatch) {
    const braceIdx = fnMatch.index + fnMatch[0].length - 1;
    let depth = 0;
    for (let i = braceIdx; i < source.length; i++) {
      if (source[i] === '{') depth++;
      else if (source[i] === '}') {
        depth--;
        if (depth === 0) {
          exemptEnd = i;
          break;
        }
      }
    }
    exemptStart = braceIdx;
  }

  const headerAssignRe = /(?<![A-Za-z0-9_$])headers\[['"](authorization|x-api-key)['"]\]\s*=/gi;
  let m;
  while ((m = headerAssignRe.exec(source)) !== null) {
    const inExempt = exemptStart !== -1 && m.index >= exemptStart && m.index <= exemptEnd;
    if (!inExempt) {
      const lineNo = source.slice(0, m.index).split('\n').length;
      violations.push(`${label}:${lineNo}: forbidden headers assignment outside _resolveHeadersForOauth`);
    }
  }

  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i++) {
    for (const re of forbidden) {
      if (re.test(lines[i])) {
        violations.push(`${label}:${i + 1}: matches forbidden pattern ${re}`);
      }
    }
  }
  return violations;
}

// ──────
// Pure contracts only: the registration validator and its pending-ticket fence, the egress header
// boundaries, the origin-form rule and the endpoint grammar. Everything that needs a real listener, a
// real authority or a real admin call lives in tests-e2e/model-proxy-routing.test.js.

describe('pure lead-token registration validation', () => {
  const FINGERPRINT = 'd'.repeat(64);
  const OTHER_FINGERPRINT = 'e'.repeat(64);
  const SETTINGS_REF = '1f'.repeat(16);
  const TOKEN = `ctml_${'a'.repeat(32)}`;
  const registration = (overrides = {}) => ({
    token: TOKEN, ctmSessionId: 'native-pure-session', aliases: ['anthropic-oauth'], bindings: [],
    processGeneration: 3, purpose: 'native-claude-passthrough', delegateScope: true, harness: 'claude-code',
    providerThreadId: 'native-pure-thread', nativeTransport: 'mtls-v1',
    nativeCertFingerprint: FINGERPRINT, nativeSettingsRef: SETTINGS_REF, ...overrides,
  });

  beforeEach(() => workerTokens.resetTokens());
  afterEach(() => workerTokens.resetTokens());

  it('is pure: the same input yields a deep-equal entry, writes nothing, and opens no ticket', () => {
    const first = workerTokens.validateLeadTokenRegistration(registration());
    const second = workerTokens.validateLeadTokenRegistration(registration());
    assert.deepEqual(first, second);
    assert.notEqual(first, second, 'each call returns its own object, so a caller cannot alias registry state');
    assert.equal(workerTokens.tokenCount(), 0, 'validation writes nothing');
    assert.equal(workerTokens.pendingLeadRegistrationCount(), 0, 'and opens no ticket');
    assert.equal(workerTokens.leadTokenForNativeCertificate(FINGERPRINT), null);
  });

  it('accepts exactly the fields registerLeadToken accepts, and the ctml_<32 hex> token grammar', () => {
    for (const extra of [{ owner: 'forged' }, { token2: 'x' }]) {
      assert.throws(() => workerTokens.validateLeadTokenRegistration({ ...registration(), ...extra }), /unknown registration field/);
    }
    for (const token of [undefined, '', `ctmw_${'a'.repeat(32)}`, `ctml_${'a'.repeat(31)}`, `ctml_${'A'.repeat(32)}`]) {
      assert.throws(() => workerTokens.validateLeadTokenRegistration(registration({ token })), /ctml_<32 hex>/);
    }
  });

  it('refuses nothing that registerLeadToken accepts and refuses everything it refuses, with the same entry', () => {
    const refusals = [
      registration({ nativeTransport: 'legacy-bearer' }),
      registration({ nativeTransport: undefined }),
      registration({ nativeCertFingerprint: undefined }),
      registration({ nativeSettingsRef: undefined }),
      registration({ nativeCertFingerprint: undefined, nativeSettingsRef: undefined }),
      registration({ nativeSettingsRef: 'nope' }),
      registration({ purpose: 'routed-primary' }),
    ];
    for (const bad of refusals) {
      assert.throws(() => workerTokens.validateLeadTokenRegistration(bad), TypeError, JSON.stringify(bad));
      assert.throws(() => workerTokens.registerLeadToken(bad), TypeError, JSON.stringify(bad));
      assert.equal(workerTokens.tokenCount(), 0, 'a refused registration never joins the registry');
    }
    const validated = workerTokens.validateLeadTokenRegistration(registration());
    assert.deepEqual(workerTokens.registerLeadToken(registration()), { token: TOKEN });
    const binding = workerTokens.leadTokenBinding(TOKEN);
    assert.equal(binding.nativeTransport, validated.entry.nativeTransport);
    assert.equal(binding.nativeCertFingerprint, validated.entry.nativeCertFingerprint);
    assert.equal(binding.nativeSettingsRef, validated.entry.nativeSettingsRef);
    assert.equal(binding.ctmSessionId, validated.entry.ctmSessionId);
    assert.equal(binding.processGeneration, validated.entry.processGeneration);
    assert.equal(workerTokens.leadTokenForNativeCertificate(FINGERPRINT), TOKEN);
    // A second owner on the same session with its OWN certificate is a separate live owner (the session
    // is not the uniqueness key -- the token and the certificate are), and each resolves independently.
    const secondToken = `ctml_${'b'.repeat(32)}`;
    assert.deepEqual(workerTokens.registerLeadToken(registration({ token: secondToken, nativeCertFingerprint: OTHER_FINGERPRINT })),
      { token: secondToken });
    assert.equal(workerTokens.leadTokenForNativeCertificate(FINGERPRINT), TOKEN);
    assert.equal(workerTokens.leadTokenForNativeCertificate(OTHER_FINGERPRINT), secondToken);
    // ...while one CERTIFICATE can never belong to two live owners.
    assert.throws(() => workerTokens.registerLeadToken(registration({ token: `ctml_${'c'.repeat(32)}`, nativeCertFingerprint: OTHER_FINGERPRINT })),
      /already bound to another live owner/);
    assert.equal(workerTokens.tokenCount(), 2);
  });
});

describe('pending-registration tickets fence the TLS-ready window', () => {
  const TOKEN = `ctml_${'b'.repeat(32)}`;
  const SECOND_TOKEN = `ctml_${'c'.repeat(32)}`;
  const FINGERPRINT = 'f'.repeat(64);
  const SECOND_FINGERPRINT = 'ab'.repeat(32);
  const SETTINGS_REF = '2f'.repeat(16);
  const owner = (overrides = {}) => ({
    token: TOKEN, ctmSessionId: 'ticket-session', aliases: ['anthropic-oauth'], bindings: [],
    processGeneration: 4, purpose: 'native-claude-passthrough', delegateScope: true, harness: 'claude-code',
    providerThreadId: 'ticket-thread', nativeTransport: 'mtls-v1',
    nativeCertFingerprint: FINGERPRINT, nativeSettingsRef: SETTINGS_REF, ...overrides,
  });

  beforeEach(() => workerTokens.resetTokens());
  afterEach(() => workerTokens.resetTokens());

  it('a pending ticket is NOT an owner: it authorizes nothing until commit, and commits exactly once', () => {
    const ticket = workerTokens.beginLeadTokenRegistration(owner());
    assert.equal(workerTokens.pendingLeadRegistrationCount(), 1);
    assert.equal(workerTokens.tokenCount(), 0, 'no authorizing entry exists before the commit');
    assert.equal(workerTokens.leadTokenForNativeCertificate(FINGERPRINT), null, 'and no certificate resolves');
    assert.equal(workerTokens.authorize(TOKEN, 'anthropic-oauth').ok, false);
    assert.deepEqual(ticket.commit(), { ok: true, token: TOKEN });
    assert.equal(workerTokens.pendingLeadRegistrationCount(), 0, 'a committed ticket is retired, not retained');
    assert.equal(workerTokens.leadTokenForNativeCertificate(FINGERPRINT), TOKEN);
    assert.deepEqual(ticket.commit(), { ok: false, code: 'native_token_registration_settled' });
    assert.equal(workerTokens.tokenCount(), 1, 'the second commit created no second grant');
  });

  it('captures the validated immutable input, so mutating the caller object while awaiting changes nothing', () => {
    const caller = owner();
    const ticket = workerTokens.beginLeadTokenRegistration(caller);
    caller.nativeCertFingerprint = SECOND_FINGERPRINT;
    caller.nativeSettingsRef = '9f'.repeat(16);
    caller.ctmSessionId = 'mutated-session';
    caller.processGeneration = 99;
    assert.deepEqual(ticket.commit(), { ok: true, token: TOKEN });
    assert.equal(workerTokens.leadTokenForNativeCertificate(FINGERPRINT), TOKEN, 'the certificate that was VALIDATED is the one bound');
    assert.equal(workerTokens.leadTokenForNativeCertificate(SECOND_FINGERPRINT), null);
    const binding = workerTokens.leadTokenBinding(TOKEN);
    assert.equal(binding.ctmSessionId, 'ticket-session');
    assert.equal(binding.processGeneration, 4);
    assert.equal(binding.nativeSettingsRef, SETTINGS_REF);
  });

  it('a DELETE that finds no live entry still fences the operation, and leaves no tombstone behind', () => {
    const ticket = workerTokens.beginLeadTokenRegistration(owner());
    // The old return shape is preserved: nothing was live, so the answer is still false.
    assert.equal(workerTokens.revokeWorkerToken(TOKEN), false);
    assert.equal(workerTokens.pendingLeadRegistrationCount(), 0);
    assert.deepEqual(ticket.commit(), { ok: false, code: 'native_token_registration_invalidated' });
    assert.equal(workerTokens.tokenCount(), 0, 'a fenced registration creates no grant');
    assert.equal(workerTokens.leadTokenForNativeCertificate(FINGERPRINT), null);
    // No unbounded historical revocation map: the same token registers normally afterwards.
    assert.deepEqual(workerTokens.registerLeadToken(owner()), { token: TOKEN });
    assert.equal(workerTokens.leadTokenForNativeCertificate(FINGERPRINT), TOKEN);
  });

  it('resetTokens invalidates every in-flight ticket', () => {
    const first = workerTokens.beginLeadTokenRegistration(owner());
    const second = workerTokens.beginLeadTokenRegistration(owner({
      token: SECOND_TOKEN, ctmSessionId: 'second-session', nativeCertFingerprint: SECOND_FINGERPRINT,
    }));
    assert.equal(workerTokens.pendingLeadRegistrationCount(), 2);
    workerTokens.resetTokens();
    assert.equal(workerTokens.pendingLeadRegistrationCount(), 0);
    assert.deepEqual(first.commit(), { ok: false, code: 'native_token_registration_invalidated' });
    assert.deepEqual(second.commit(), { ok: false, code: 'native_token_registration_invalidated' });
    assert.equal(workerTokens.tokenCount(), 0);
  });

  it('cancel retires exactly its own ticket and refuses a later commit', () => {
    const cancelled = workerTokens.beginLeadTokenRegistration(owner());
    const kept = workerTokens.beginLeadTokenRegistration(owner({
      token: SECOND_TOKEN, ctmSessionId: 'kept-session', nativeCertFingerprint: SECOND_FINGERPRINT,
    }));
    cancelled.cancel();
    cancelled.cancel(); // idempotent: a second cancel neither throws nor removes somebody else's ticket
    assert.equal(workerTokens.pendingLeadRegistrationCount(), 1);
    assert.deepEqual(cancelled.commit(), { ok: false, code: 'native_token_registration_settled' });
    assert.deepEqual(kept.commit(), { ok: true, token: SECOND_TOKEN });
    assert.equal(workerTokens.tokenCount(), 1);
  });

  it('refuses at commit when a concurrent owner took the certificate while the caller was awaiting', () => {
    const ticket = workerTokens.beginLeadTokenRegistration(owner());
    // Somebody else wins the SAME certificate while this ticket waits on TLS readiness.
    assert.deepEqual(workerTokens.registerLeadToken(owner({ token: SECOND_TOKEN, ctmSessionId: 'winner-session' })),
      { token: SECOND_TOKEN });
    assert.deepEqual(ticket.commit(), { ok: false, code: 'native_token_registration_refused' });
    assert.equal(workerTokens.tokenCount(), 1, 'the loser wrote nothing');
    assert.equal(workerTokens.leadTokenForNativeCertificate(FINGERPRINT), SECOND_TOKEN);
  });

  it('caps concurrent tickets so an unsettled caller cannot grow process memory without bound', () => {
    for (let index = 0; index < workerTokens.MAX_PENDING_LEAD_REGISTRATIONS; index += 1) {
      workerTokens.beginLeadTokenRegistration(owner({
        token: `ctml_${index.toString(16).padStart(32, '0')}`,
        ctmSessionId: `caps-session-${index}`,
        nativeCertFingerprint: index.toString(16).padStart(64, '0'),
      }));
    }
    assert.equal(workerTokens.pendingLeadRegistrationCount(), workerTokens.MAX_PENDING_LEAD_REGISTRATIONS);
    assert.throws(() => workerTokens.beginLeadTokenRegistration(owner({ token: `ctml_${'f'.repeat(32)}` })),
      /too many pending registrations/);
    workerTokens.resetTokens();
    assert.equal(workerTokens.pendingLeadRegistrationCount(), 0, 'a reset releases every retained ticket');
  });
});

describe('egress header boundaries are stated where the bytes leave', () => {
  it('the shared dialer strips every x-ctm-* header, case-insensitively, and nothing else', () => {
    const out = upstreamHttp.stripInternalEgressHeaders({
      'X-CTM-Proxy-Admin': 'secret', 'x-ctm-worker-generation': '3', 'X-Ctm-Session': 's',
      authorization: 'Bearer caller', 'x-api-key': 'k', 'content-type': 'application/json',
    });
    assert.deepEqual(Object.keys(out).sort(), ['authorization', 'content-type', 'x-api-key']);
    assert.equal(out.authorization, 'Bearer caller', 'a configured/caller credential is not this rule\'s business');
  });

  it('native caller headers keep OAuth/native values and drop hop-by-hop, host, content-length and x-ctm-*', () => {
    const headers = nativeForwarder.callerEgressHeaders({
      host: '127.0.0.1:4444', connection: 'keep-alive', 'content-length': '12', 'transfer-encoding': 'chunked',
      authorization: 'Bearer sk-ant-oat-caller', 'anthropic-beta': 'oauth-2025-04-20',
      'x-claude-code-session-id': 'thread-1', 'x-ctm-proxy-admin': 'secret', 'accept-encoding': 'gzip',
    });
    assert.equal(headers.authorization, 'Bearer sk-ant-oat-caller');
    assert.equal(headers['x-claude-code-session-id'], 'thread-1');
    assert.equal(headers['anthropic-beta'], 'oauth-2025-04-20');
    assert.equal(headers['accept-encoding'], 'gzip');
    for (const dropped of ['host', 'connection', 'content-length', 'transfer-encoding', 'x-ctm-proxy-admin']) {
      assert.equal(dropped in headers, false, `${dropped} must not be forwarded`);
    }
  });

  it('native response headers keep content-encoding/length and drop connection-scoped names', () => {
    const out = nativeForwarder.responseEgressHeaders({
      'content-encoding': 'gzip', 'content-length': '42', 'content-type': 'application/json',
      connection: 'keep-alive, x-upstream-hop', 'x-upstream-hop': 'drop-me', 'keep-alive': 'timeout=5',
      'request-id': 'req_1',
    });
    assert.equal(out['content-encoding'], 'gzip');
    assert.equal(out['content-length'], '42');
    assert.equal(out['request-id'], 'req_1');
    assert.equal('connection' in out, false);
    assert.equal('keep-alive' in out, false);
    assert.equal('x-upstream-hop' in out, false, 'a header named by Connection is connection-scoped');
  });

  it('the forwarding origin is a literal with no override path', () => {
    assert.equal(nativeForwarder.NATIVE_UPSTREAM_ORIGIN, 'https://api.anthropic.com');
  });
});

describe('origin-form request targets', () => {
  it('accepts a single-leading-slash path, with a query and with a trailing ?', () => {
    for (const value of ['/v1/messages', '/v1/messages?beta=true', '/v1/messages?', '/x/y/z?a=1&b=2']) {
      assert.equal(upstreamHttp.isOriginFormPath(value), true, value);
    }
  });

  it('refuses an authority, an empty segment, a backslash and a control byte', () => {
    for (const value of [undefined, null, '', '/', '//host/v1', 'https://api.anthropic.com/v1', '/v1\\messages',
      '/v1/messages\r\nx-ctm-injected: y', '/v1/\u0000']) {
      assert.equal(upstreamHttp.isOriginFormPath(value), false, JSON.stringify(value));
    }
  });

  it('the endpoint parser keeps owning the reserved-namespace grammar the forwarder re-proves', () => {
    assert.deepEqual(nativeEndpoint.parseNativeLeadRequestUrl('/native-lead/v1/v1/messages?beta=true'),
      { kind: 'native', suffix: '/v1/messages', query: '?beta=true' });
    assert.deepEqual(nativeEndpoint.parseNativeLeadRequestUrl('/native-lead/v1/v1/messages?'),
      { kind: 'native', suffix: '/v1/messages', query: '?' });
    assert.deepEqual(nativeEndpoint.parseNativeLeadRequestUrl('/r/anthropic-oauth/v1/messages'), { kind: 'not-native' });
    for (const claimed of ['/native-lead/v1', '/native-lead/v1/_health', '/native-lead/v1/_admin/tokens',
      '/native-lead/v1/_admin/tokens', '/native-lead/v2/v1/messages', '/%6eative-lead/v1/v1/messages',
      '/NATIVE-LEAD/v1/v1/messages', '/native-lead/v1//v1/messages']) {
      assert.equal(nativeEndpoint.parseNativeLeadRequestUrl(claimed).kind, 'invalid', claimed);
    }
  });
});

describe('source-grep gate — no protocol sniffing, no stray auth-header construction', () => {
  it('lib/model-proxy/*.js and oauth-proxy.js are clean', () => {
    const modelProxyDir = path.join(__dirname, '..', 'lib', 'model-proxy');
    const files = fs.readdirSync(modelProxyDir).filter((f) => f.endsWith('.js')).map((f) => path.join(modelProxyDir, f));
    files.push(path.join(__dirname, '..', 'oauth-proxy.js'));

    const allViolations = [];
    for (const filePath of files) {
      const source = fs.readFileSync(filePath, 'utf8');
      const label = path.relative(path.join(__dirname, '..'), filePath);
      allViolations.push(...findForbiddenPatternViolations(source, label));
    }
    assert.deepEqual(allViolations, [], `violations:\n${allViolations.join('\n')}`);
  });

  it('meta-test: the scanner actually fires on an injected classifyKind-shaped line', () => {
    const routesSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'model-proxy', 'routes.js'), 'utf8');
    const injected = routesSrc.replace(
      'function buildRoute(adminRoute) {',
      "function buildRoute(adminRoute) {\n  if (baseUrl.includes('api.portkey.ai')) return 'responses';",
    );
    assert.notEqual(injected, routesSrc, 'sanity: injection point must exist in routes.js');

    const tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'model-proxy-g1-')), 'routes.js');
    fs.writeFileSync(tmpFile, injected, 'utf8');
    try {
      const violations = findForbiddenPatternViolations(fs.readFileSync(tmpFile, 'utf8'), 'routes.js');
      assert.ok(violations.length > 0, 'scanner must flag the injected line');
    } finally {
      fs.rmSync(path.dirname(tmpFile), { recursive: true, force: true });
    }
  });
});

// ── The shared conflict engine, the Connection-named request headers, and
// the adjacent-port helper's negative controls. All pure: no listener, no filesystem, no process probe.

describe('the live conflict engine runs BEFORE the ticket, and again at commit', () => {
  const TOKEN = `ctml_${'e1'.repeat(16)}`;
  const OTHER = `ctml_${'e2'.repeat(16)}`;
  const FINGERPRINT = 'c3'.repeat(32);
  const owner = (overrides = {}) => ({
    token: TOKEN, ctmSessionId: 'engine-session', aliases: ['anthropic-oauth'], bindings: [],
    processGeneration: 5, purpose: 'native-claude-passthrough', delegateScope: true, harness: 'claude-code',
    providerThreadId: 'engine-thread', nativeTransport: 'mtls-v1',
    nativeCertFingerprint: FINGERPRINT, nativeSettingsRef: 'e3'.repeat(16), ...overrides,
  });

  beforeEach(() => workerTokens.resetTokens());
  afterEach(() => workerTokens.resetTokens());

  it('refuses a token rebind and a certificate-owner conflict at begin, leaving no ticket behind', () => {
    assert.deepEqual(workerTokens.registerLeadToken(owner()), { token: TOKEN });
    // A different session on the same token is a rebind: refused before any ticket exists, so the admin path
    // never even reaches the loader (the plan is refused, not discovered after a bind).
    assert.throws(() => workerTokens.beginLeadTokenRegistration(owner({ ctmSessionId: 'other-session' })), /cannot rebind/);
    assert.equal(workerTokens.pendingLeadRegistrationCount(), 0, 'no ticket survived the refusal');
    // A second token claiming the live owner's certificate is refused the same way.
    assert.throws(() => workerTokens.beginLeadTokenRegistration(owner({ token: OTHER, ctmSessionId: 'other-session' })),
      /already bound to another live owner/);
    assert.equal(workerTokens.pendingLeadRegistrationCount(), 0);
    assert.equal(workerTokens.tokenCount(), 1);
  });

  it('asks the SAME question at commit, so a conflict created during the await still refuses', () => {
    const ticket = workerTokens.beginLeadTokenRegistration(owner());
    assert.equal(workerTokens.pendingLeadRegistrationCount(), 1);
    assert.deepEqual(workerTokens.registerLeadToken(owner({ token: OTHER, ctmSessionId: 'winner-session' })), { token: OTHER });
    assert.deepEqual(ticket.commit(), { ok: false, code: 'native_token_registration_refused' });
    assert.equal(workerTokens.tokenCount(), 1, 'the loser wrote nothing');
    assert.equal(workerTokens.leadTokenForNativeCertificate(FINGERPRINT), OTHER);
  });

  it('an identical replay is not a conflict, at begin or at commit', () => {
    assert.deepEqual(workerTokens.registerLeadToken(owner()), { token: TOKEN });
    const ticket = workerTokens.beginLeadTokenRegistration(owner());
    assert.deepEqual(ticket.commit(), { ok: true, token: TOKEN });
    assert.equal(workerTokens.tokenCount(), 1);
    assert.equal(workerTokens.pendingLeadRegistrationCount(), 0);
  });
});

describe('a Connection-named request header is connection-scoped', () => {
  it('drops the fields the caller named in Connection, case-insensitively, and keeps unlisted extras', () => {
    const headers = nativeForwarder.callerEgressHeaders({
      connection: 'X-Test-Hop, X-Test-Other',
      'x-test-hop': 'sentinel',
      'x-test-other': 'sentinel',
      authorization: 'Bearer sk-ant-oat-caller',
      'anthropic-beta': 'oauth-2025-04-20',
      'x-caller-custom': 'kept',
      'x-ctm-proxy-admin': 'leaked',
    });
    assert.equal('x-test-hop' in headers, false, 'a Connection-named field must not be forwarded');
    assert.equal('x-test-other' in headers, false);
    assert.equal('connection' in headers, false);
    assert.equal('x-ctm-proxy-admin' in headers, false);
    assert.equal(headers.authorization, 'Bearer sk-ant-oat-caller');
    assert.equal(headers['anthropic-beta'], 'oauth-2025-04-20');
    assert.equal(headers['x-caller-custom'], 'kept', 'the rule is a denylist, not a blanket drop');
  });

  it('parses the Connection list tolerantly and treats an absent header as empty', () => {
    assert.deepEqual([...nativeForwarder.connectionScopedHeaderNames({ connection: ' X-Hop ,, X-Other ' })].sort(),
      ['x-hop', 'x-other']);
    assert.equal(nativeForwarder.connectionScopedHeaderNames({}).size, 0);
    assert.equal(nativeForwarder.connectionScopedHeaderNames(undefined).size, 0);
    assert.equal(nativeForwarder.connectionScopedHeaderNames({ connection: '' }).size, 0);
  });
});

describe('pickAdjacentPorts negative controls (injected delegation, no real probe)', () => {
  const fixture = require('./helpers/server-fixture');
  // A REAL lease always carries `reservationCoverage.ports` -- the scheduler stamps it from
  // `tools/test-resource-scheduler.js#_bearsPort` and the broker defaults an unclassified caller to
  // port-bearing (tools/test-slot-broker/init/02.js#_resourceRequest: `resource.ports === undefined ?
  // true`). These negative controls want a port-BEARING reservation whose 64-port block the pair is
  // drawn from, so the fixture's own descriptor here carries the same coverage a live lease does;
  // an old coverage-less stub now reads as port-LESS (server-fixture.js#_reservationIncludesPorts)
  // and pickAdjacentPorts() refuses it before the lease logic these cases exercise.
  const descriptor = {
    version: 1,
    dir: '/nowhere',
    root: { issuer: { pid: 1, ppid: 0 } },
    chain: [],
    excludedPorts: [],
    reservationCoverage: { cpuSlots: 1, memoryBytes: 0, ports: true },
  };
  const delegationWith = ({ descriptor: row = descriptor, ...overrides } = {}) => ({
    decodeDescriptor: () => row,
    validateDescriptor: () => ({ issuer: { pid: 1 }, available: [{ slot: 0 }] }),
    isDescendantOf: () => true,
    portsForSlot: () => ({ start: 42000, end: 42003 }),
    ...overrides,
  });
  const env = { CTM_TEST_SLOT_RESERVATION: 'injected-descriptor' };

  it('leases two ADJACENT numbers from one block and marks BOTH as used', () => {
    const usedPorts = new Set();
    assert.deepEqual(fixture.pickAdjacentPorts({ env, delegation: delegationWith(), usedPorts, pid: 1 }),
      { port: 42000, nativePort: 42001 });
    assert.deepEqual([...usedPorts].sort((a, b) => a - b), [42000, 42001], 'both numbers are recorded');
  });

  it('fails clearly when the reservation is missing', () => {
    assert.throws(() => fixture.pickAdjacentPorts({ env: {}, delegation: delegationWith(), usedPorts: new Set(), pid: 1 }),
      /no CTM_TEST_SLOT_RESERVATION/);
  });

  it('refuses a malformed descriptor and a stale (invalid) reservation', () => {
    assert.throws(() => fixture.pickAdjacentPorts({
      env, usedPorts: new Set(), pid: 1,
      delegation: delegationWith({ decodeDescriptor: () => { throw new Error('invalid nested slot reservation descriptor'); } }),
    }), /not a valid delegation descriptor/);
    assert.throws(() => fixture.pickAdjacentPorts({
      env, usedPorts: new Set(), pid: 1,
      delegation: delegationWith({ validateDescriptor: () => { throw new Error('nested slot reservation owner is unavailable'); } }),
    }), /is not valid: nested slot reservation owner is unavailable/);
  });

  it('refuses a process that is not a descendant of the reservation issuer', () => {
    assert.throws(() => fixture.pickAdjacentPorts({
      env, usedPorts: new Set(), pid: 1, delegation: delegationWith({ isDescendantOf: () => false }),
    }), /not a descendant/);
  });

  it('skips an excluded pair and a pair already handed out, and refuses when no pair remains', () => {
    assert.deepEqual(fixture.pickAdjacentPorts({
      env, usedPorts: new Set(), pid: 1,
      delegation: delegationWith({ descriptor: { ...descriptor, excludedPorts: [42000, 42001] } }),
    }), { port: 42002, nativePort: 42003 });
    assert.deepEqual(fixture.pickAdjacentPorts({
      env, usedPorts: new Set([42000, 42001]), pid: 1, delegation: delegationWith(),
    }), { port: 42002, nativePort: 42003 });
    assert.throws(() => fixture.pickAdjacentPorts({
      env, usedPorts: new Set([42000, 42001, 42002, 42003]), pid: 1, delegation: delegationWith(),
    }), /no adjacent free port pair/);
  });

  it('never returns the live primary pair', () => {
    const row = { ...descriptor, excludedPorts: [] };
    assert.throws(() => fixture.pickAdjacentPorts({
      env, usedPorts: new Set(), pid: 1,
      delegation: delegationWith({ descriptor: row, portsForSlot: () => ({ start: 3456, end: 3457 }) }),
    }), /no adjacent free port pair/);
  });
});

// ── what a handoff SUCCESSOR starts
// from, and the difference between "not configured yet" (retryable) and "this alias is unknown"
// (terminal): a successor must retry the retryable case and treat an unknown alias as terminal. ──

const anthropicFace = require('../lib/model-proxy/anthropic-face');

function fakeResponse() {
  return {
    headers: {},
    status: null,
    head: null,
    body: null,
    setHeader(name, value) { this.headers[name] = value; },
    writeHead(status, headers) { this.status = status; this.head = headers; },
    end(body) { this.body = body; },
  };
}

describe('setRoutes remembers the rows it was given, for the handoff carry', () => {
  afterEach(() => routesMod.resetRoutes());

  it('exportAdminRows() is [] and hasLoaded() false before any setRoutes, then a DEEP copy of the last rows', () => {
    routesMod.resetRoutes();
    assert.deepEqual(routesMod.exportAdminRows(), [], 'nothing has ever been pushed in this process');
    assert.equal(routesMod.hasLoaded(), false);

    const rows = [validRow({ id: 'carry-a' }), validRow({ id: 'carry-b' })];
    routesMod.setRoutes(rows);
    assert.equal(routesMod.hasLoaded(), true);
    const carried = routesMod.exportAdminRows();
    assert.deepEqual(carried, rows, 'the rows as CTM pushed them');

    // A COPY, in both directions: mutating the caller's rows cannot reach the carry, and mutating an
    // export cannot reach it either -- which is what makes it safe to hand to another process.
    rows[0].base_url = 'https://mutated.example.com/v1';
    assert.deepEqual(routesMod.exportAdminRows(), carried, 'the caller\'s later mutation is not carried');
    const exported = routesMod.exportAdminRows();
    exported[0].headers['x-portkey-api-key'] = 'mutated';
    exported.push(validRow({ id: 'not-pushed' }));
    assert.deepEqual(routesMod.exportAdminRows(), carried, 'an export is never a live handle on the carry');
    assert.equal(routesMod.getRoute('not-pushed'), null, 'an exported copy is never a second writer of the table');
  });

  it('is still a FULL REPLACE: the carry is the LAST push, never a union, and resetRoutes() clears it', () => {
    routesMod.setRoutes([validRow({ id: 'first' })]);
    routesMod.setRoutes([validRow({ id: 'second' })]);
    assert.deepEqual(routesMod.exportAdminRows().map((row) => row.id), ['second']);
    assert.equal(routesMod.hasLoaded(), true);

    // setRoutes([]) is a push of nothing: a loaded, EMPTY table.
    routesMod.setRoutes([]);
    assert.deepEqual(routesMod.exportAdminRows(), []);
    assert.equal(routesMod.hasLoaded(), true);

    // resetRoutes() is the pristine process: never told a table at all.
    routesMod.resetRoutes();
    assert.deepEqual(routesMod.exportAdminRows(), []);
    assert.equal(routesMod.hasLoaded(), false);
  });

  it('carries the rows it was GIVEN, including ones the table rejected (CTM spoke; the carry is verbatim)', () => {
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      routesMod.setRoutes([validRow({ id: 'ok-row' }), { id: 'bad-row', upstream_apis: [] }]);
    } finally {
      console.warn = origWarn;
    }
    assert.equal(routesMod.getRoute('bad-row'), null, 'the malformed row never reached the table');
    assert.deepEqual(routesMod.exportAdminRows().map((row) => row.id), ['ok-row', 'bad-row']);
    assert.equal(routesMod.hasLoaded(), true);
  });
});

// ── the pick table rides the
// handoff state message. A successor starts with an EMPTY table today, so a native sub-agent's
// `memda-worker` request arriving before CTM's next push resolves through the fallback to the LEAD's
// own model -- the silent cost leak this exists for. Same fix, same place, as the route carry. ──

describe('the handoff state message carries the pick table', () => {
  const handoffMod = require('../lib/model-proxy/handoff');
  const sessionId = 'wp1-carry-session';
  const pick = (overrides = {}) => ({ ctmSessionId: sessionId, processGeneration: 7,
    harness: 'claude-code', revision: 3, alias: 'selected-route', model: 'selected-model',
    metadataRevision: 'a'.repeat(64), ...overrides });
  const lead = (overrides = {}) => ({ ctmSessionId: sessionId, kind: 'lead', purpose: 'routed-primary',
    delegateScope: true, processGeneration: 7, harness: 'claude-code', aliases: ['primary-route'], ...overrides });
  const stored = (overrides = {}) => ({ processGeneration: 7, harness: 'claude-code', revision: 3,
    alias: 'selected-route', model: 'selected-model', effort: undefined, metadataRevision: 'a'.repeat(64), ...overrides });

  afterEach(() => leadWorkerPicks.setPicks([]));

  it('exportPicks() is the exact setPicks() shape, and an imported carry resolves source "pick"', () => {
    leadWorkerPicks.setPicks([]);
    assert.deepEqual(leadWorkerPicks.exportPicks(), [], 'an empty table exports no rows');

    const withEffort = pick({ effort: 'xhigh' });
    leadWorkerPicks.setPicks([withEffort]);
    const exported = leadWorkerPicks.exportPicks();
    assert.deepEqual(exported, [withEffort], 'the rows ARE what setPicks accepted, ctmSessionId included');
    // A row without an effort is exported without the key -- never with an explicit `undefined`.
    leadWorkerPicks.setPicks([pick()]);
    assert.equal(Object.prototype.hasOwnProperty.call(leadWorkerPicks.exportPicks()[0], 'effort'), false);

    // The round trip: clear the table, hand the exported rows back, and the pick table is what it was.
    leadWorkerPicks.setPicks([]);
    assert.equal(leadWorkerPicks.pickCount(), 0);
    assert.equal(leadWorkerPicks.importPicks(exported), 1, 'importPicks() answers the table size');
    // The marks travel with the rows and an empty export set is an empty carry.
    assert.deepEqual(leadWorkerPicks.exportCleared(), []);
    assert.deepEqual(leadWorkerPicks.getPick(sessionId), stored({ effort: 'xhigh' }),
      'getPick never carries the ctmSessionId back out');
    assert.equal(leadWorkerPicks.resolveWorkerAlias({ token: 'ctml_token', tokenEntry: lead(),
      tokenAlias: 'primary-route', model: 'memda-worker' }).source, 'pick',
    'a request arriving before CTM\'s next push is served by the imported pick, not the lead fallback');
  });

  it('a malformed carry is rejected whole -- the previous table survives, with one line -- and an empty carry is never a push', () => {
    leadWorkerPicks.setPicks([pick()]);
    const malformed = pick();
    delete malformed.metadataRevision;
    const lines = [];
    const realWrite = process.stderr.write;
    process.stderr.write = (chunk) => { lines.push(String(chunk)); return true; };
    let rejected; let empty; let absent; let notAnArray;
    try {
      rejected = leadWorkerPicks.importPicks([malformed]);
      empty = leadWorkerPicks.importPicks([]);
      absent = leadWorkerPicks.importPicks(undefined);
      notAnArray = leadWorkerPicks.importPicks({ ctmSessionId: sessionId });
    } finally {
      process.stderr.write = realWrite;
    }
    assert.equal(rejected, 0, 'nothing was imported');
    assert.equal(empty, 0, 'an empty carry is not a push');
    assert.equal(absent, 0);
    assert.equal(notAnArray, 0);
    assert.deepEqual(leadWorkerPicks.getPick(sessionId), stored(),
      'the rejected carry never reached the table, in whole or in part');
    assert.equal(leadWorkerPicks.pickCount(), 1);
    const rejectedLines = lines.filter((line) => line.includes('[lead-worker-picks] handoff import rejected'));
    assert.equal(rejectedLines.length, 1, 'exactly one line, and only for the rejected carry');
    assert.match(rejectedLines[0], /^\[lead-worker-picks\] handoff import rejected: \S.*\n$/);
    assert.ok(rejectedLines[0].length <= '[lead-worker-picks] handoff import rejected: '.length + 200 + 1,
      'the carried message is bounded at 200 characters');
  });

  it('the successor applies a carried table before `ready`, and the send path puts picks in the state message', async () => {
    // The APPLY path is genuinely unit-reachable: announceInheritedStart() is the successor's pre-`ready`
    // step, and holdReady keeps it from sending IPC on a process that has no parent channel.
    leadWorkerPicks.setPicks([]);
    await handoffMod.announceInheritedStart({ ctx: null, record: null,
      inherited: { holdReady: true, state: { routes: [], picks: [pick()], cleared: [] } } });
    assert.deepEqual(leadWorkerPicks.getPick(sessionId), stored(),
      'the carried pick is in the table before the successor ever answers');
    assert.equal(leadWorkerPicks.resolveWorkerAlias({ token: 'ctml_token', tokenEntry: lead(),
      tokenAlias: 'primary-route', model: 'memda-worker' }).source, 'pick');
    // And an empty carry is not a push here either: a table this process already holds is kept.
    await handoffMod.announceInheritedStart({ ctx: null, record: null,
      inherited: { holdReady: true, state: { routes: [], picks: [], cleared: [] } } });
    assert.deepEqual(leadWorkerPicks.getPick(sessionId), stored());

    // The cleared marks ride the same carry. A session the predecessor had cleared resolves
    // through the fallback on the successor, and one it did NOT is refused rather than run on the
    // lead's own model -- the two halves of across a handoff.
    leadWorkerPicks.setPicks([]);
    leadWorkerPicks.forgetToken('ctml_cleared_token');
    leadWorkerPicks.forgetToken('ctml_uncleared_token');
    leadWorkerPicks.importLastLeadModel([['ctml_cleared_token', 'remembered-lead-model']]);
    await handoffMod.announceInheritedStart({ ctx: null, record: null,
      inherited: { holdReady: true, state: { routes: [], picks: [], cleared: [sessionId] } } });
    assert.deepEqual(leadWorkerPicks.exportCleared(), [sessionId], 'the carried mark arrived');
    assert.deepEqual(leadWorkerPicks.resolveWorkerAlias({ token: 'ctml_cleared_token', tokenEntry: lead(),
      tokenAlias: 'primary-route', model: 'memda-worker' }),
    { swapped: true, alias: 'primary-route', model: 'remembered-lead-model', source: 'last_lead_model' });
    assert.deepEqual(leadWorkerPicks.resolveWorkerAlias({ token: 'ctml_uncleared_token',
      tokenEntry: lead({ ctmSessionId: 'not-carried' }), tokenAlias: 'primary-route', model: 'memda-worker' }),
    { error: 'subagent_pick_unavailable' },
    'a session the predecessor never cleared is refused, even with a remembered model for its token');
    leadWorkerPicks.setPicks([]);
    leadWorkerPicks.forgetToken('ctml_cleared_token');
    leadWorkerPicks.forgetToken('ctml_uncleared_token');

    // The SEND path is not unit-reachable -- _sendHandoff() is module-internal and needs a real child and
    // server handles -- so its half of the wiring is pinned at the source, the way the gate pins egress.
    const source = fs.readFileSync(path.join(__dirname, '../lib/model-proxy/handoff.js'), 'utf8');
    const sendStart = source.indexOf('function _sendHandoff');
    assert.ok(sendStart > 0, 'the state message is built in _sendHandoff()');
    const sendBody = source.slice(sendStart, source.indexOf('\n}', sendStart));
    assert.match(sendBody, /t: HANDOFF_STATE_MESSAGE/);
    assert.match(sendBody, /picks: leadWorkerPicks\.exportPicks\(\),/,
      'the HANDOFF_STATE_MESSAGE object carries the exported pick table');
    assert.match(sendBody, /cleared: leadWorkerPicks\.exportCleared\(\),/,
      'and the cleared marks that authorise the fallback');
    assert.match(source, /picks: Array\.isArray\(state\.picks\) \? state\.picks : \[\],/,
      'the receive side normalises an absent or malformed carry to []');
    assert.match(source, /cleared: Array\.isArray\(state\.cleared\) \? state\.cleared : \[\],/,
      'and the same normalisation for the marks');
    assert.match(source, /leadWorkerPicks\.importPicks\(inherited\.state\.picks, inherited\.state\.cleared\)/,
      'and the successor applies both where it applies the carried routes');
  });
});

describe('an unknown alias is a retryable 503 until a table has loaded, and today\'s 404 after', () => {
  afterEach(() => routesMod.resetRoutes());

  it('replies 503 + the retry headers before any setRoutes, and the unchanged 404 message after', () => {
    routesMod.resetRoutes();
    assert.deepEqual(routesMod.unknownAliasReply('ghost'), {
      status: 503,
      headers: { 'x-should-retry': 'true', 'retry-after-ms': '1000', 'retry-after': '1' },
      type: 'overloaded_error',
      code: 'routes_not_loaded',
      message: 'model proxy is starting: routes not loaded yet',
    });

    routesMod.setRoutes([]);
    assert.deepEqual(routesMod.unknownAliasReply('ghost'), {
      status: 404, headers: {}, type: 'not_found_error', code: 'route_unknown', message: 'unknown route alias: ghost',
    });
  });

  it('writeUnknownAliasReply emits those headers and the FACE module\'s own envelope (404 byte-equivalent)', () => {
    routesMod.resetRoutes();
    const retryable = fakeResponse();
    routesMod.writeUnknownAliasReply(retryable, anthropicFace, 'ghost');
    assert.equal(retryable.status, 503);
    assert.equal(retryable.headers['x-should-retry'], 'true');
    assert.equal(retryable.headers['retry-after-ms'], '1000');
    assert.equal(retryable.headers['retry-after'], '1');
    assert.deepEqual(JSON.parse(retryable.body), anthropicFace.errorEnvelope('overloaded_error', 'model proxy is starting: routes not loaded yet'));

    routesMod.setRoutes([]);
    const terminal = fakeResponse();
    routesMod.writeUnknownAliasReply(terminal, anthropicFace, 'ghost');
    assert.equal(terminal.status, 404);
    assert.deepEqual(terminal.headers, {}, 'a terminal 404 carries no retry headers');
    // Byte-for-byte what faceModule.notFound(res, message) sent before same envelope, same message.
    assert.equal(terminal.body, JSON.stringify(anthropicFace.errorEnvelope('not_found_error', 'unknown route alias: ghost')));
  });

  it('the loaded-path 404 is byte-for-byte the reply each FACE module\'s own notFound() wrote before', () => {
    routesMod.setRoutes([]);
    for (const face of [anthropicFace, require('../lib/model-proxy/responses-face')]) {
      const before = fakeResponse();
      face.notFound(before, 'unknown route alias: ghost');
      const after = fakeResponse();
      routesMod.writeUnknownAliasReply(after, face, 'ghost');
      assert.equal(after.status, before.status);
      assert.deepEqual(after.head, before.head);
      assert.equal(after.body, before.body);
      assert.deepEqual(after.headers, {});
    }
  });
});

// The retry is MEASURED with the real client, not inferred from its source. The SDK takes a
// `fetch` option, so the 503-then-200 exchange runs in memory -- no listening port, no second SDK copy.
describe('an @anthropic-ai/sdk client retries the 503 and succeeds (the retry is measured, not inferred)', () => {
  it('answers 503 + x-should-retry once, then 200, and the client returns the message', async () => {
    const { Anthropic } = require('@anthropic-ai/sdk');
    const calls = [];
    const fetchStub = async (url, init) => {
      calls.push({ url: String(url), apiKey: new Headers(init && init.headers).get('x-api-key') });
      if (calls.length === 1) {
        return new Response(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'model proxy is starting: routes not loaded yet' } }),
          { status: 503, headers: { 'content-type': 'application/json', 'x-should-retry': 'true', 'retry-after-ms': '10' } });
      }
      return new Response(JSON.stringify({
        id: 'msg_wp2_retry', type: 'message', role: 'assistant', model: 'wp2-retry-model',
        content: [{ type: 'text', text: 'wp2-retry-ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const client = new Anthropic({ apiKey: 'sk-ant-wp2-test', baseURL: 'http://proxy.invalid', maxRetries: 2, timeout: 5000, fetch: fetchStub });
    const message = await client.messages.create({ model: 'wp2-retry-model', max_tokens: 8, messages: [{ role: 'user', content: 'wp2' }] });
    assert.equal(calls.length, 2, 'one retry after the 503, then the 200');
    assert.equal(message.content[0].text, 'wp2-retry-ok');
    assert.match(calls[1].url, /\/v1\/messages$/);
    assert.equal(calls[1].apiKey, 'sk-ant-wp2-test', 'the client re-sent its credential on the retry');
  });
});

module.exports = { findForbiddenPatternViolations, EMPTY_REASONING_PARAMS };
