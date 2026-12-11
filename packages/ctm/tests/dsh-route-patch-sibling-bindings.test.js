'use strict';

/*
 * A dsh tab advertises EVERY anthropic-messages deployment on its route
 * (lib/acp/dsh-route-patch.js `const patchModels = deployments.map(describeModel)`), and a same-route
 * model pick is applied in place with ACP `session/set_config_option` on the SAME child
 * (lib/acp/dsh-launch-model.js; tests/dsh-model-switch.test.js case (a)) — the lead token never
 * changes. So the token's AUTHORIZED set must equal the ADVERTISED set: one binding per advertised
 * deployment, or the proxy's `authorizeLeadRequest` (lib/model-proxy/tokens.js) refuses the sibling
 * with `invalid_model` / `primary_binding_mismatch`.
 *
 * Covered here:
 * a route with deployments A (launch), B, C registers one binding per deployment, each with
 * its OWN factsRevision, and the rendered patch lists exactly those model ids;
 * a sibling whose factsRevision is invalid, or whose id the single-quoted patch cannot express,
 * is dropped from BOTH lists while the launch still succeeds; an unusable LAUNCH deployment
 * still refuses with the existing reason;
 * proved against the REAL authorizer: the bindings `prepareDshRoute` produced are registered
 * through the real token store and `authorizeLeadRequest` accepts a sibling on the bound route
 * while refusing a model on another route.
 *
 * No real dsh process, no proxy, no network, no token/key in any assertion message.
 */

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { prepareDshRoute, DSH_HARNESS } = require('../lib/acp/dsh-route-patch');
const tokens = require('../lib/model-proxy/tokens');

const ROUTE_ALIAS = 'portkey-int-example-modal';
const OTHER_ALIAS = 'portkey-int-other';
const ROUTE_PORT = 4599;

const MODEL_A = 'deepseek-v4p1-flash'; // the launch pick (see pickDeployment's DeepSeek-first rung)
const MODEL_B = 'deepseek-v4p1-pro';
const MODEL_C = 'deepseek-v4p1-mini';

const FACTS_A = 'a'.repeat(64);
const FACTS_B = 'b'.repeat(64);
const FACTS_C = 'c'.repeat(64);

// A well-formed lead token: `ctml_<32 hex>` (lib/model-proxy/tokens.js LEAD_TOKEN_RE). One distinct
// literal per case keeps the real registry from seeing an accidental replay.
const TOKEN_AC1 = `ctml_${'1'.repeat(32)}`;
const TOKEN_AC3 = `ctml_${'2'.repeat(32)}`;

const _tempDirs = [];
function tempDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sibling-bindings-'));
  _tempDirs.push(dir);
  return dir;
}

after(() => {
  tokens.resetTokens();
  for (const dir of _tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function deployment(wireModelId, factsRevision = FACTS_A, extra = {}) {
  return {
    protocol: 'anthropic-messages',
    wireModelId,
    factsRevision,
    contextTokens: 131072,
    inputModalities: ['text', 'image'],
    reasoningLevels: ['low', 'high'],
    ...extra,
  };
}

function routeRow(id, modelDeployments) {
  return {
    id,
    base_url: 'https://portkey.example/v1',
    upstream_apis: ['anthropic-messages'],
    enabled: true,
    model_deployments: modelDeployments,
  };
}

// A fake supervisor that records the registration body prepareDshRoute hands it. The registration is
// the ONLY place the bindings exist, which is exactly what the real store must be given.
function fakeDeps({ routes, token = TOKEN_AC1, port = ROUTE_PORT }) {
  const calls = { registered: [], revoked: [] };
  const deps = {
    listRoutes: async () => routes,
    proxyPort: () => port,
    supervisor: {
      isRunning: () => true,
      async registerLeadToken(registration) { calls.registered.push(registration); return { ok: true, token }; },
      async revokeLeadToken(value) { calls.revoked.push(value); return { ok: true }; },
    },
    readiness: () => ({
      async waitForProxyHealth() {},
      async pushRoutesIfNeeded() {},
      async probeUpstream() {},
    }),
    getDataDir: () => tempDataDir(),
  };
  return { deps, calls };
}

// The patch's own model list: the single-quoted `- id: '<wireModelId>'` rows inside `models:`.
function patchModelIds(patchPath) {
  const content = fs.readFileSync(patchPath, 'utf8');
  return [...content.matchAll(/^ {10}- id: '([^']+)'$/gm)].map((match) => match[1]);
}

function bindingTuples(calls) {
  assert.equal(calls.registered.length, 1, 'exactly one registration per launch');
  return calls.registered[0].bindings;
}

describe('dsh route patch — the token authorizes what the patch advertises', () => {
  test('A (launch), B, C each get a binding carrying their own factsRevision', async () => {
    const routes = [routeRow(ROUTE_ALIAS, [
      deployment(MODEL_A, FACTS_A),
      deployment(MODEL_B, FACTS_B),
      deployment(MODEL_C, FACTS_C),
    ])];
    const { deps, calls } = fakeDeps({ routes });
    const result = await prepareDshRoute({ ctmSessionId: 'dsh-sibling-ac1', routeAlias: ROUTE_ALIAS, deps });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.model, MODEL_A);

    const byModel = new Map(bindingTuples(calls).map((binding) => [binding.wireModelId, binding]));
    assert.deepEqual([...byModel.keys()].sort(), [MODEL_A, MODEL_B, MODEL_C].sort());
    assert.deepEqual([...new Set(bindingTuples(calls).map((b) => b.alias))], [ROUTE_ALIAS]);
    assert.deepEqual([...new Set(bindingTuples(calls).map((b) => b.harness))], [DSH_HARNESS]);
    assert.equal(byModel.get(MODEL_A).metadataRevision, FACTS_A);
    assert.equal(byModel.get(MODEL_B).metadataRevision, FACTS_B);
    assert.equal(byModel.get(MODEL_C).metadataRevision, FACTS_C);

    assert.deepEqual(patchModelIds(result.patchPath).sort(), [MODEL_A, MODEL_B, MODEL_C].sort());
    assert.deepEqual(calls.registered[0].aliases, [ROUTE_ALIAS]);
  });

  test('a sibling whose wireModelId repeats is advertised and bound once', async () => {
    const routes = [routeRow(ROUTE_ALIAS, [
      deployment(MODEL_A, FACTS_A),
      deployment(MODEL_B, FACTS_B),
      deployment(MODEL_B, FACTS_C), // same wireModelId, different facts revision
    ])];
    const { deps, calls } = fakeDeps({ routes });
    const result = await prepareDshRoute({ ctmSessionId: 'dsh-sibling-dedupe', routeAlias: ROUTE_ALIAS, deps });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(patchModelIds(result.patchPath).sort(), [MODEL_A, MODEL_B].sort());
    assert.deepEqual(bindingTuples(calls).map((b) => b.wireModelId).sort(), [MODEL_A, MODEL_B].sort());
  });

  test('a route wider than the registration ceiling is capped at 64 with the launch included', async () => {
    const ids = Array.from({ length: 70 }, (_value, index) => `m-${String(index).padStart(2, '0')}`);
    const launch = ids[ids.length - 1]; // declared LAST, so only the explicit pick reaches it
    const routes = [routeRow(ROUTE_ALIAS, ids.map((id, index) => deployment(id, index < 2 ? FACTS_A : FACTS_B)))];
    const { deps, calls } = fakeDeps({ routes });
    const result = await prepareDshRoute({ ctmSessionId: 'dsh-sibling-cap', routeAlias: ROUTE_ALIAS, model: launch, deps });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.model, launch);
    const bound = bindingTuples(calls);
    assert.equal(bound.length, 64);
    assert.ok(bound.some((binding) => binding.wireModelId === launch), 'the launch deployment is always bound');
    assert.deepEqual(patchModelIds(result.patchPath).sort(), bound.map((b) => b.wireModelId).sort());
  });

  test('a sibling with an invalid factsRevision or an unsafe id is dropped from both lists', async () => {
    const routes = [routeRow(ROUTE_ALIAS, [
      deployment(MODEL_A, FACTS_A),
      deployment(MODEL_B, 'not-a-revision'), // fails FACTS_REVISION_RE
      deployment('bad id with spaces', FACTS_C), // fails SAFE_YAML_ID_RE
      deployment(MODEL_C, FACTS_C),
    ])];
    const { deps, calls } = fakeDeps({ routes });
    const result = await prepareDshRoute({ ctmSessionId: 'dsh-sibling-ac2', routeAlias: ROUTE_ALIAS, deps });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(patchModelIds(result.patchPath).sort(), [MODEL_A, MODEL_C].sort());
    assert.deepEqual(bindingTuples(calls).map((b) => b.wireModelId).sort(), [MODEL_A, MODEL_C].sort());
  });

  test('an unusable LAUNCH deployment still refuses (facts revision, then unsafe id)', async () => {
    const noRevision = fakeDeps({ routes: [routeRow(ROUTE_ALIAS, [
      deployment(MODEL_A, 'nope'),
      deployment(MODEL_C, FACTS_C),
    ])] });
    const refused = await prepareDshRoute({ ctmSessionId: 'dsh-launch-bad-rev', routeAlias: ROUTE_ALIAS, deps: noRevision.deps });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'dsh_route_unavailable');
    assert.equal(noRevision.calls.registered.length, 0, 'a refusal mints no token');

    const unsafeId = fakeDeps({ routes: [routeRow(ROUTE_ALIAS, [
      deployment('bad id with spaces', FACTS_A),
      deployment(MODEL_C, FACTS_C),
    ])] });
    const second = await prepareDshRoute({
      ctmSessionId: 'dsh-launch-bad-id', routeAlias: ROUTE_ALIAS, model: 'bad id with spaces', deps: unsafeId.deps,
    });
    assert.equal(second.ok, false);
    assert.equal(second.reason, 'dsh_route_unavailable');
    assert.equal(unsafeId.calls.registered.length, 0, 'a refusal mints no token');
  });

  test('the real authorizer accepts a sibling on the bound route and refuses another route', async () => {
    const routes = [routeRow(ROUTE_ALIAS, [
      deployment(MODEL_A, FACTS_A),
      deployment(MODEL_B, FACTS_B),
      deployment(MODEL_C, FACTS_C),
    ])];
    const { deps, calls } = fakeDeps({ routes, token: TOKEN_AC3 });
    const result = await prepareDshRoute({ ctmSessionId: 'dsh-sibling-ac3', routeAlias: ROUTE_ALIAS, deps });
    assert.equal(result.ok, true, JSON.stringify(result));

    // The REAL store, exactly as the supervisor registers it: same token, same body.
    const registration = calls.registered[0];
    tokens.registerLeadToken({ token: result.token, ...registration });

    const request = (alias, wireModelId, metadataRevision) => ({
      alias,
      wireModelId,
      harness: DSH_HARNESS,
      metadataRevision,
      processGeneration: registration.processGeneration,
    });

    assert.deepEqual(tokens.authorizeLeadRequest(result.token, request(ROUTE_ALIAS, MODEL_A, FACTS_A)), { ok: true });
    assert.deepEqual(tokens.authorizeLeadRequest(result.token, request(ROUTE_ALIAS, MODEL_B, FACTS_B)), { ok: true });
    assert.deepEqual(tokens.authorizeLeadRequest(result.token, request(ROUTE_ALIAS, MODEL_C, FACTS_C)), { ok: true });

    // A sibling model named through ANOTHER route's alias is not on this token's authorized set.
    assert.deepEqual(
      tokens.authorizeLeadRequest(result.token, request(OTHER_ALIAS, MODEL_B, FACTS_B)),
      { ok: false, reason: 'binding' },
    );
    // ...and neither is a wire model the route does not serve.
    assert.deepEqual(
      tokens.authorizeLeadRequest(result.token, request(ROUTE_ALIAS, 'some-other-model', FACTS_B)),
      { ok: false, reason: 'binding' },
    );
  });
});
