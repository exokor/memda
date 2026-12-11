'use strict';

// Residual-pressure follow-up:
// the AI Routing panel's persisted DEFAULT ROUTE must be the authority for which
// provider ROW serves getDefaultClient()'s PRIMARY. Before this fix,
// _resolvePrimaryDefault() used getPreferredModelProviderForType(), whose route-policy
// sort tie-breaks on updated_at — so a stale same-type Portkey row (updated more
// recently, dead credential) silently displaced the panel's chosen route, and every
// default-client call burned a failed primary attempt before a fallback candidate
// served it. The stale row was a dead-credential gateway row while the panel's
// default route was the working contoso gateway row.
//
// RED-FIRST: with the policy-honor hunk reverted (export
// kept), the "policy primary wins over newer row" test picks the NEWER (wrong) row.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let tmpDir;
let brain;
let client;
// Ambient default-model/provider env (a developer shell or daemon env) leaks into
// getDefaultModel()/getDefaultProviderType() and steers _resolvePrimaryDefault away
// from the seeded route; the hermetic runner scrubs these, a bare `node --test` does not.
const SCRUBBED_ENV = ['MEMDA_MODEL', 'MEMDA_PROVIDER', 'MEMDA_AUTH_METHOD'];
const savedEnv = {};

test.before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-routing-primary-'));
  process.env.MEMDA_DATA_DIR = tmpDir;
  brain = require('../brain');
  try { brain.closeDb(); } catch { /* expected: fresh process may have no open handle */ }
  brain.initDb(path.join(tmpDir, 'memda-brain.db'));
  client = require('../llm/client');
  // Scrub AFTER the requires: brain.js reads the checkout's repo-root .env at require time
  // (fills unset vars), so a scrub before require is undone on a checkout that has a .env.
  for (const key of SCRUBBED_ENV) { savedEnv[key] = process.env[key]; delete process.env[key]; }
});

test.after(() => {
  for (const key of SCRUBBED_ENV) {
    if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key];
  }
  try { brain.closeDb(); } catch { /* expected: teardown best-effort */ }
  delete process.env.MEMDA_DATA_DIR;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* expected: teardown best-effort */ }
});

function seedTwoPortkeyRows() {
  // The ranker's tie-break (created_at ASC) picks BAD (pinned older below); the panel's persisted policy names GOOD as primary.
  brain.upsertModelProvider({
    id: 'good-contoso-gateway',
    name: 'Anthropic via Portkey (contoso, works)',
    type: 'anthropic',
    baseUrl: 'https://good.example.test/v1',
    apiKeyEncrypted: 'pk-good',
    customHeaders: JSON.stringify({ 'x-portkey-api-key': 'good' }),
    enabled: 1,
  });
  brain.upsertModelProvider({
    id: 'bad-stale-catalog',
    name: 'Anthropic via Portkey catalog (stale, dead key)',
    type: 'anthropic',
    baseUrl: 'https://bad.example.test',
    apiKeyEncrypted: 'pk-bad',
    customHeaders: JSON.stringify({ 'x-portkey-api-key': 'bad' }),
    enabled: 1,
  });
  // getPreferredModelProviderForType now
  // filters Portkey ROUTE rows down to the executable ones (>=1 enabled
  // registry model) and returns null when none qualify. Both fixture rows are
  // Portkey route rows, so each needs a live model for this fixture to still
  // express what it is about (the ranker tie-break), rather than
  // collapsing to "no eligible candidate".
  for (const providerId of ['good-contoso-gateway', 'bad-stale-catalog']) {
    brain.upsertModelRegistryEntry({
      id: `${providerId}:claude-opus-5`,
      providerId,
      modelId: 'claude-opus-5',
      displayName: 'Claude Opus 5',
      capabilities: ['chat', 'tools'],
      enabled: true,
      source: 'portkey',
      gatewayType: 'portkey',
      verificationStatus: 'live',
    });
  }
  brain.setKv('memda_provider', 'anthropic');
  brain.setProviderRoutePolicy({ type: 'anthropic', policy: 'portkey' });
  // Ranker contract (single-authority): ties break on
  // created_at ASC (older row wins) then id ASC -- never updated_at. upsertModelProvider
  // stamps created_at at second granularity, so the two upserts above tie or not
  // depending on whether a second boundary fell between them (then id order decides:
  // 'bad-stale-catalog' < 'good-contoso-gateway', or the first-inserted GOOD row wins).
  // Pin the fixture instead of relying on that race: the stale catalog row is the OLDER
  // one (as it long predated the contoso gateway row), so the
  // ranker deterministically picks BAD; updated_at stays newer to show it is ignored.
  brain.getDb().prepare(
    "UPDATE model_providers SET created_at = datetime('now', '-1 hour'), updated_at = datetime('now', '+1 hour') WHERE id = 'bad-stale-catalog'"
  ).run();
}

test('sanity: the type-preferred ranker picks the OLDER stale (bad) row — the trap this fix closes', () => {
  seedTwoPortkeyRows();
  const preferred = brain.getPreferredModelProviderForType('anthropic');
  assert.equal(preferred.id, 'bad-stale-catalog',
    'ranker tie-break (created_at ASC, then id) prefers the older stale catalog row');
});

test('policy primary wins: _resolvePrimaryDefault builds the primary from the persisted default route row', () => {
  // Persist the panel's choice: role=primary names the GOOD row.
  brain.replaceModelRoutingPolicyRoutes('default', 'effective', [{
    provider_id: 'good-contoso-gateway',
    provider_type: 'anthropic',
    runtime_type: 'anthropic',
    provider_name: 'Anthropic via Portkey (contoso, works)',
    label: 'Anthropic via Portkey (contoso, works)',
    model_id: 'claude-opus-5',
    role: 'primary',
    candidate_source: 'provider-card',
    connection_kind: 'direct',
    route_policy: 'portkey',
    runtime_access: 'stored_credential',
    enabled: 1,
  }]);

  const primary = client._internals._resolvePrimaryDefault();
  assert.equal(primary.id, 'good-contoso-gateway',
    'the persisted default route row, not the ranker winner, serves the primary');
  assert.equal(primary.type, 'anthropic');
  assert.ok(primary.client && typeof primary.client.chat === 'function');
});

test('no persisted policy -> legacy resolution still works (falls back to type-preferred row)', () => {
  brain.replaceModelRoutingPolicyRoutes('default', 'effective', []);
  const primary = client._internals._resolvePrimaryDefault();
  // Legacy behavior preserved: some anthropic client is produced (the ranker's row).
  assert.ok(primary && primary.client && typeof primary.client.chat === 'function');
  assert.equal(primary.type, 'anthropic');
});

test('policy primary of a DIFFERENT type than the starred default is ignored (guard)', () => {
  brain.upsertModelProvider({
    id: 'google-row',
    name: 'Google row',
    type: 'google',
    baseUrl: 'https://g.example.test',
    apiKeyEncrypted: 'gk',
    enabled: 1,
  });
  brain.replaceModelRoutingPolicyRoutes('default', 'effective', [{
    provider_id: 'google-row',
    provider_type: 'google',
    runtime_type: 'google',
    provider_name: 'Google row',
    label: 'Google row',
    model_id: 'gemini-2.5-flash',
    role: 'primary',
    candidate_source: 'provider-card',
    connection_kind: 'direct',
    route_policy: 'portkey',
    runtime_access: 'stored_credential',
    enabled: 1,
  }]);
  const primary = client._internals._resolvePrimaryDefault();
  assert.notEqual(primary.id, 'google-row',
    'a policy row of a different type than the starred default must not hijack the primary');
  assert.equal(primary.type, 'anthropic');
});

test('disabled policy row is ignored (falls back to legacy)', () => {
  brain.replaceModelRoutingPolicyRoutes('default', 'effective', [{
    provider_id: 'good-contoso-gateway',
    provider_type: 'anthropic',
    runtime_type: 'anthropic',
    provider_name: 'x',
    label: 'x',
    model_id: 'claude-opus-5',
    role: 'primary',
    candidate_source: 'provider-card',
    connection_kind: 'direct',
    route_policy: 'portkey',
    runtime_access: 'stored_credential',
    enabled: 1,
  }]);
  brain.upsertModelProvider({
    id: 'good-contoso-gateway',
    name: 'Anthropic via Portkey (contoso, works)',
    type: 'anthropic',
    baseUrl: 'https://good.example.test/v1',
    apiKeyEncrypted: 'pk-good',
    customHeaders: JSON.stringify({ 'x-portkey-api-key': 'good' }),
    enabled: 0,
  });
  const primary = client._internals._resolvePrimaryDefault();
  assert.notEqual(primary.id, 'good-contoso-gateway', 'a disabled row cannot serve the primary');
});

test('a poisoned provider+model circuit does NOT hide the panel primary at construction time', () => {
  // Re-enable the good row and restore the policy primary.
  brain.upsertModelProvider({
    id: 'good-contoso-gateway',
    name: 'Anthropic via Portkey (contoso, works)',
    type: 'anthropic',
    baseUrl: 'https://good.example.test/v1',
    apiKeyEncrypted: 'pk-good',
    customHeaders: JSON.stringify({ 'x-portkey-api-key': 'good' }),
    enabled: 1,
  });
  brain.replaceModelRoutingPolicyRoutes('default', 'effective', [{
    provider_id: 'good-contoso-gateway',
    provider_type: 'anthropic',
    runtime_type: 'anthropic',
    provider_name: 'x',
    label: 'x',
    model_id: 'claude-opus-5',
    role: 'primary',
    candidate_source: 'provider-card',
    connection_kind: 'direct',
    route_policy: 'portkey',
    runtime_access: 'stored_credential',
    enabled: 1,
  }]);
  // Poison the shared provider+model circuit the way the stale row's 403s did live:
  // the public chain filters this route out and relabels a survivor as 'primary';
  // construction must still honor the RAW persisted role.
  brain.setKv('provider_model_circuit_breakers', JSON.stringify({
    'anthropic:claude-opus-5': {
      provider: 'anthropic', model: 'claude-opus-5', state: 'open',
      reason: 'immediate_failure', events: [], failures: 5, total: 5, error_rate: 1,
      threshold: 0.5, min_calls: 4, min_failures: 2, window_ms: 7200000,
      opened_at: new Date().toISOString(), trigger: 'immediate_failure',
      recovery_successes_required: 2, recovery_successes: 0,
    },
  }));
  const primary = client._internals._resolvePrimaryDefault();
  assert.equal(primary.id, 'good-contoso-gateway',
    'construction-time row choice must ignore call-time circuit state');
});

test('getPreferredModelProviderForType honors the policy primary over the ranker, and carries its headers', () => {
  brain.setKv('provider_model_circuit_breakers', '{}');
  seedTwoPortkeyRows(); // good-contoso-gateway (policy primary), bad-stale-catalog (older, ranker winner)
  brain.replaceModelRoutingPolicyRoutes('default', 'effective', [{
    provider_id: 'good-contoso-gateway', provider_type: 'anthropic', runtime_type: 'anthropic',
    provider_name: 'x', label: 'x', model_id: 'claude-opus-5', role: 'primary',
    candidate_source: 'provider-card', connection_kind: 'direct', route_policy: 'portkey',
    runtime_access: 'stored_credential', enabled: 1,
  }]);

  const preferred = brain.getPreferredModelProviderForType('anthropic');
  assert.equal(preferred.id, 'good-contoso-gateway', 'policy primary beats the ranker (which would pick the older bad row)');

  const config = client.getProviderRuntimeConfig('anthropic');
  assert.deepEqual(config.customHeaders, { 'x-portkey-api-key': 'good' },
    'runtime config header VALUE matches the policy row (good), not the ranker row (bad)');

  const rankerOnly = brain.getPreferredModelProviderForType('anthropic', { honorPolicy: false });
  assert.equal(rankerOnly.id, 'bad-stale-catalog', 'honorPolicy:false falls straight to the ranker');
});

test('fallback-seed-once: the stored primary is the authority; a NEW same-type row the ranker prefers never displaces it', () => {
  // Clear the circuit test 6 poisoned on claude-opus-5 (hygiene: nothing else clears it).
  brain.setKv('provider_model_circuit_breakers', '{}');
  brain.upsertModelProvider({
    id: 'row-a', name: 'Row A', type: 'anthropic',
    baseUrl: 'https://row-a.example.test/v1', apiKeyEncrypted: 'pk-row-a',
    customHeaders: JSON.stringify({ 'x-portkey-api-key': 'row-a' }),
    enabled: 1,
  });
  brain.upsertModelRegistryEntry({
    id: 'row-a:claude-sonnet-6', providerId: 'row-a', modelId: 'claude-sonnet-6',
    displayName: 'Claude Sonnet 6', capabilities: ['chat', 'tools'], enabled: true,
    source: 'portkey', gatewayType: 'portkey', verificationStatus: 'live',
  });
  brain.replaceModelRoutingPolicyRoutes('default', 'effective', [{
    provider_id: 'row-a', provider_type: 'anthropic', runtime_type: 'anthropic',
    provider_name: 'Row A', label: 'Row A', model_id: 'claude-sonnet-6', role: 'primary',
    candidate_source: 'provider-card', connection_kind: 'direct', route_policy: 'portkey',
    runtime_access: 'stored_credential', enabled: 1,
  }]);
  const before = brain.listModelRoutingPolicyRoutes('default', 'effective').map((r) => [r.order, r.provider_id, r.model_id]);
  assert.equal(client._internals._resolvePrimaryDefault().id, 'row-a', 'the stored route serves the primary');

  // A NEW row the ranker would prefer: a routing-input write that (formerly) forced a
  // regenerate over the list. It must change nothing.
  brain.upsertModelProvider({
    id: 'row-b', name: 'Row B', type: 'anthropic',
    baseUrl: 'https://row-b.example.test/v1', apiKeyEncrypted: 'pk-row-b',
    customHeaders: JSON.stringify({ 'x-portkey-api-key': 'row-b' }),
    enabled: 1,
  });
  brain.upsertModelRegistryEntry({
    id: 'row-b:claude-sonnet-6', providerId: 'row-b', modelId: 'claude-sonnet-6',
    displayName: 'Claude Sonnet 6', capabilities: ['chat', 'tools'], enabled: true,
    source: 'portkey', gatewayType: 'portkey', verificationStatus: 'live',
  });
  brain.getDb().prepare("UPDATE model_providers SET updated_at = datetime('now', '+2 hours') WHERE id = 'row-b'").run();

  const after = client._internals._resolvePrimaryDefault();
  assert.equal(after.id, 'row-a', 'the stored primary is never regenerated away');
  assert.deepEqual(
    brain.listModelRoutingPolicyRoutes('default', 'effective').map((r) => [r.order, r.provider_id, r.model_id]),
    before,
    'the stored list is byte-identical after the routing-input write'
  );
});
