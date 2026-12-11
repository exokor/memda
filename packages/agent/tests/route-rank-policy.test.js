'use strict';

// Identity policy truth table: the exhaustive
// 24-row table -- policy(auto|direct|portkey) x direct-circuit(closed|open)
// x has-direct(yes|no) x has-gateway(yes|no) -- plus the sort-key order
// tests (pin -> policy -> revision -> credential -> variant-free ->
// catalogRouteRank -> provider name -> registry id) and an excluded[]
// reason/retry_after_ms carry-through check.

const test = require('node:test');
const assert = require('node:assert/strict');

const { rankRoutesForIdentity, policyRankFor, matchRoutePin, offerNoteFor, retryPhrase } = require('../llm/route-rank');
// The engine that turns a stored
// choice + a purpose into a route, and the catalog purpose helpers (see the model-choice section at the foot of this file). `rankRoutesForIdentity` above is
// the same ranker the engine calls.
const {
  listPurposes, isKnownPurpose, rankOptionsForPurpose, purposeForDefaultTask,
  resolveModelChoice, catalogPurpose, applyCatalogPurpose,
} = require('../llm/model-choice');

const IDENTITY_ID = 'x/y';

function directRow(open) {
  return {
    status: 'grammar', identity_id: IDENTITY_ID, registry_id: 'r-direct', provider_id: 'direct-1',
    provider_type: 'zai', model_id: 'y', base_url: 'https://api.z.ai/v1', maker: 'x', family: 'y',
    variant: '', revision: '', source: '', verification_status: '', provider_name: 'Z.AI Direct',
  };
}

function gatewayRow() {
  return {
    status: 'grammar', identity_id: IDENTITY_ID, registry_id: 'r-gateway', provider_id: 'gw-1',
    provider_type: 'openai', model_id: 'y', base_url: 'https://api.portkey.ai/v1', maker: 'x', family: 'y',
    variant: '', revision: '', source: '', verification_status: '', provider_name: 'Portkey Gateway',
  };
}

function buildRows({ hasDirect, hasGateway }) {
  const rows = [];
  if (hasDirect) rows.push(directRow());
  if (hasGateway) rows.push(gatewayRow());
  return rows;
}

function rank(policy, { hasDirect, directCircuitOpen, hasGateway }) {
  const rows = buildRows({ hasDirect, hasGateway });
  return rankRoutesForIdentity(IDENTITY_ID, rows, {
    agent: 'claude',
    policyByMaker: { x: policy },
    circuitFor: (providerId) => (providerId === 'direct-1' && directCircuitOpen ? { open: true, retry_after_ms: 5000 } : null),
    admissionFor: () => null,
  });
}

const POLICIES = ['auto', 'direct', 'portkey'];
const BOOLS = [false, true];

test('route-rank-policy: exhaustive 24-row truth table', () => {
  let rowCount = 0;
  for (const policy of POLICIES) {
    for (const hasDirect of BOOLS) {
      for (const directCircuitOpen of BOOLS) {
        for (const hasGateway of BOOLS) {
          rowCount += 1;
          const result = rank(policy, { hasDirect, directCircuitOpen, hasGateway });
          const keptDirect = hasDirect && !directCircuitOpen;
          const keptGateway = hasGateway;

          let expectChosen; // 'direct' | 'gateway' | null
          let expectReason = '';
          if (policy === 'direct') {
            expectChosen = keptDirect ? 'direct' : null;
          } else if (policy === 'portkey') {
            expectChosen = keptGateway ? 'gateway' : null;
          } else {
            // auto: direct while healthy; fails over to a healthy
            // gateway ONLY when no direct route survived filtering.
            if (keptDirect) {
              expectChosen = 'direct';
            } else if (keptGateway) {
              expectChosen = 'gateway';
              expectReason = hasDirect && directCircuitOpen ? 'auto-failover-from:direct-1' : '';
            } else {
              expectChosen = null;
            }
          }

          const label = `policy=${policy} hasDirect=${hasDirect} directOpen=${directCircuitOpen} hasGateway=${hasGateway}`;

          if (expectChosen === null) {
            assert.equal(result.chosen, null, label);
          } else {
            assert.ok(result.chosen, `${label}: expected a chosen route`);
            assert.equal(result.chosen.registry_id, expectChosen === 'direct' ? 'r-direct' : 'r-gateway', label);
            assert.equal(result.chosen.reason, expectReason, label);
          }

          // `auto` must differ from `direct` in exactly the rows where
          // the direct route's own circuit is open and a healthy gateway
          // exists -- auto fails over there, direct never does.
          if (hasDirect && directCircuitOpen && hasGateway) {
            const directPolicyResult = rank('direct', { hasDirect, directCircuitOpen, hasGateway });
            if (policy === 'auto') {
              assert.notEqual(
                result.chosen && result.chosen.registry_id,
                directPolicyResult.chosen && directPolicyResult.chosen.registry_id,
                `${label}: auto must differ from direct exactly in the open-circuit-with-healthy-gateway row`,
              );
            }
          }

          // direct never auto-chooses a gateway row.
          if (policy === 'direct' && result.chosen) {
            assert.equal(result.chosen.registry_id, 'r-direct', `${label}: direct policy chose a non-direct route`);
          }
          // portkey never auto-chooses a direct row.
          if (policy === 'portkey' && result.chosen) {
            assert.equal(result.chosen.registry_id, 'r-gateway', `${label}: portkey policy chose a non-gateway route`);
          }
        }
      }
    }
  }
  assert.equal(rowCount, 24, 'the table must be exhaustive: 3 policies x 2 x 2 x 2 = 24');
});

test('route-rank-policy: excluded[] carries reason and retry_after_ms for an open circuit', () => {
  const result = rank('auto', { hasDirect: true, directCircuitOpen: true, hasGateway: true });
  const excludedDirect = result.excluded.find((e) => e.registry_id === 'r-direct');
  assert.ok(excludedDirect, 'the open-circuit direct route must appear in excluded[]');
  assert.equal(excludedDirect.reason, 'circuit_open');
  assert.equal(excludedDirect.retry_after_ms, 5000);
});

test('route-rank-policy: policyRankFor mirrors the legacy "auto == direct" arithmetic when circuitOpen is not passed', () => {
  assert.equal(policyRankFor('auto', { isGateway: false }), policyRankFor('direct', { isGateway: false }));
  assert.equal(policyRankFor('auto', { isGateway: true }), policyRankFor('direct', { isGateway: true }));
});

test('route-rank-policy: sort-key order -- pin beats policy', () => {
  const rows = [directRow(), gatewayRow()];
  // Under a 'portkey' policy the gateway would normally win, but a pin on
  // the direct route's registry_id must win first.
  const result = rankRoutesForIdentity(IDENTITY_ID, rows, {
    agent: 'claude',
    policyByMaker: { x: 'portkey' },
    prefs: { [IDENTITY_ID]: 'r-direct' },
    circuitFor: () => null,
    admissionFor: () => null,
  });
  assert.equal(result.chosen.registry_id, 'r-direct');
});

test('route-rank-policy: sort-key order -- revision match beats credential/variant/catalog/name/id tiers', () => {
  const older = { ...directRow(), registry_id: 'r-old', provider_id: 'p-old', revision: '20250101', provider_name: 'A' };
  const named = { ...directRow(), registry_id: 'r-named', provider_id: 'p-named', revision: '20260101', provider_name: 'Z' };
  const rows = [older, named];
  const result = rankRoutesForIdentity(IDENTITY_ID, rows, {
    agent: 'claude',
    phraseRevision: '20260101',
    policyByMaker: { x: 'auto' },
    circuitFor: () => null,
    admissionFor: () => null,
  });
  assert.equal(result.chosen.registry_id, 'r-named');
});

test('route-rank-policy: sort-key order -- credential-present beats variant-free/catalog/name/id', () => {
  const noCred = { ...directRow(), registry_id: 'r-nocred', provider_id: 'p-nocred', provider_name: 'A' };
  const withCred = { ...directRow(), registry_id: 'r-cred', provider_id: 'p-cred', provider_name: 'Z' };
  const rows = [noCred, withCred];
  const result = rankRoutesForIdentity(IDENTITY_ID, rows, {
    agent: 'claude',
    policyByMaker: { x: 'auto' },
    circuitFor: () => null,
    admissionFor: () => null,
    hasCredentialFor: (providerId) => providerId === 'p-cred',
  });
  assert.equal(result.chosen.registry_id, 'r-cred');
});

test('route-rank-policy: sort-key order -- variant-free before variant when no variant named', () => {
  const bare = { ...directRow(), registry_id: 'r-bare', provider_id: 'p-bare', provider_name: 'Z' };
  const variant = { ...directRow(), registry_id: 'r-variant', provider_id: 'p-variant', variant: 'fp8', provider_name: 'A' };
  const rows = [bare, variant];
  const result = rankRoutesForIdentity(IDENTITY_ID, rows, {
    agent: 'claude',
    policyByMaker: { x: 'auto' },
    circuitFor: () => null,
    admissionFor: () => null,
  });
  assert.equal(result.chosen.registry_id, 'r-bare');
  const excludedVariant = result.excluded.find((e) => e.registry_id === 'r-variant');
  assert.equal(excludedVariant.reason, 'variant');
});

test('route-rank-policy: sort-key order -- catalogRouteRank then provider name then registry id', () => {
  const a = { ...directRow(), registry_id: 'r-a', provider_id: 'p-a', provider_name: 'Beta', source: 'portkey_catalog' };
  const b = { ...directRow(), registry_id: 'r-b', provider_id: 'p-b', provider_name: 'Alpha', source: 'live' };
  const rows = [a, b];
  const result = rankRoutesForIdentity(IDENTITY_ID, rows, {
    agent: 'claude',
    policyByMaker: { x: 'auto' },
    circuitFor: () => null,
    admissionFor: () => null,
  });
  // b has the better (lower) catalogRouteRank (not a catalog row) -- wins
  // even though its provider name sorts after a's alphabetically.
  assert.equal(result.chosen.registry_id, 'r-b');

  const tie1 = { ...directRow(), registry_id: 'r-zzz', provider_id: 'p-zzz', provider_name: 'Same' };
  const tie2 = { ...directRow(), registry_id: 'r-aaa', provider_id: 'p-aaa', provider_name: 'Same' };
  const tieResult = rankRoutesForIdentity(IDENTITY_ID, [tie1, tie2], {
    agent: 'claude',
    policyByMaker: { x: 'auto' },
    circuitFor: () => null,
    admissionFor: () => null,
  });
  assert.equal(tieResult.chosen.registry_id, 'r-aaa', 'same provider name -- tie-break on registry_id');
});

// An explicit `on <route-id>` pin (opts.routeId).
function variantModalRow() {
  return { ...gatewayRow(), registry_id: 'r-modal', provider_id: 'modal-1', provider_type: 'modal', base_url: 'https://modal.com/x', variant: 'fp8', provider_name: 'Modal' };
}

test('route pin: a named route serving the identity is chosen with reason pinned even when it carries a variant', () => {
  const result = rankRoutesForIdentity(IDENTITY_ID, [directRow(), variantModalRow()], { agent: 'claude', routeId: 'modal-1', policyByMaker: { x: 'direct' } });
  assert.equal(result.chosen.registry_id, 'r-modal');
  assert.equal(result.chosen.reason, 'pinned');
});

test('route pin: circuit-open / throttled pinned route -> no chosen, that route\'s reason in excluded', () => {
  const open = rankRoutesForIdentity(IDENTITY_ID, [variantModalRow()], { agent: 'claude', routeId: 'modal-1', circuitFor: () => ({ open: true, retry_after_ms: 7 }) });
  assert.equal(open.chosen, null);
  assert.deepEqual(open.excluded.map((e) => e.reason), ['circuit_open']);
  const thr = rankRoutesForIdentity(IDENTITY_ID, [variantModalRow()], { agent: 'claude', routeId: 'modal-1', admissionFor: () => ({ throttled: true, retry_after_ms: 9 }) });
  assert.equal(thr.chosen, null);
  assert.deepEqual(thr.excluded.map((e) => e.reason), ['throttled']);
});

test('route pin: an unknown route id -> no chosen, route_not_found', () => {
  const result = rankRoutesForIdentity(IDENTITY_ID, [directRow()], { agent: 'claude', routeId: 'nope' });
  assert.equal(result.chosen, null);
  assert.deepEqual(result.excluded, [{ registry_id: 'nope', reason: 'route_not_found', tried: ['route_id', 'gateway', 'provider_type', 'route_tokens'] }]);
  assert.equal(result.offers.length, 1);
});

// Auto fails over to a gateway only when a
// direct route was excluded for circuit_open or throttled.
function autoRank(rows, extra = {}) {
  return rankRoutesForIdentity(IDENTITY_ID, rows, {
    agent: 'claude', policyByMaker: { x: 'auto' }, circuitFor: () => null, admissionFor: () => null, ...extra,
  });
}

test('route-rank-policy: auto with direct routes excluded only for not_servable / variant returns no choice', () => {
  const notServable = { ...directRow(), registry_id: 'r-native', provider_id: 'native-1', provider_type: 'google' };
  const variantOnly = { ...directRow(), registry_id: 'r-variant', provider_id: 'direct-2', variant: 'fp8' };
  for (const direct of [notServable, variantOnly]) {
    const result = autoRank([direct, gatewayRow()]);
    assert.equal(result.chosen, null, direct.registry_id);
    assert.equal(result.excluded.find((e) => e.registry_id === direct.registry_id).reason, direct === notServable ? 'not_servable' : 'variant');
    assert.ok(result.excluded.some((e) => e.registry_id === 'r-gateway' && e.reason === 'policy_offer_only'), 'the gateway route is offered, never chosen');
  }
});

test('route-rank-policy: auto fails over to the gateway with auto-failover-from for an open circuit or a throttle', () => {
  const circuit = autoRank([directRow(), gatewayRow()], { circuitFor: (id) => (id === 'direct-1' ? { open: true, retry_after_ms: 1 } : null) });
  assert.equal(circuit.chosen.registry_id, 'r-gateway');
  assert.equal(circuit.chosen.reason, 'auto-failover-from:direct-1');
  const throttled = autoRank([directRow(), gatewayRow()], { admissionFor: (id) => (id === 'direct-1' ? { throttled: true, retry_after_ms: 1 } : null) });
  assert.equal(throttled.chosen.reason, 'auto-failover-from:direct-1');
  // A gateway-only identity is not a failover and carries no reason.
  const gwOnly = autoRank([gatewayRow()]);
  assert.equal(gwOnly.chosen.registry_id, 'r-gateway');
  assert.equal(gwOnly.chosen.reason, '');
});

test('route-rank-policy: a route whose provider has no credential ranks below every keyed route', () => {
  const rows = ['a', 'b', 'c'].map((s) => ({ ...directRow(), registry_id: `r-${s}`, provider_id: `p-${s}`, provider_name: s === 'a' ? 'A' : `Z${s}` }));
  const result = autoRank(rows, { hasCredentialFor: (id) => id !== 'p-a' });
  assert.equal(result.considered[result.considered.length - 1].registry_id, 'r-a');
  assert.notEqual(result.chosen.registry_id, 'r-a');
});

// The direct/gateway credential split under auto.
test('route-rank-policy: auto credential split -- keyless direct loses to a keyed gateway, otherwise direct stands', () => {
  const rows = [directRow(), gatewayRow()];
  const keyed = (...ids) => ({ hasCredentialFor: (id) => ids.includes(id) });
  const a = autoRank(rows, keyed('gw-1'));
  assert.equal(a.chosen.registry_id, 'r-gateway');
  assert.equal(a.chosen.reason, 'direct-no-credential:direct-1');
  assert.ok(a.excluded.some((e) => e.registry_id === 'r-direct' && e.reason === 'policy_offer_only'), 'keyless direct is offered');
  assert.equal(autoRank(rows, keyed('direct-1', 'gw-1')).chosen.registry_id, 'r-direct');
  assert.equal(autoRank(rows, keyed()).chosen.registry_id, 'r-direct');
  // policy 'direct' is explicit: the keyless direct route still wins.
  const explicit = autoRank(rows, { ...keyed('gw-1'), policyByMaker: { x: 'direct' } });
  assert.equal(explicit.chosen.registry_id, 'r-direct');
});

// A gateway-synced row on a non-Portkey host is still a gateway route.
test('route-rank-policy: a source:portkey row on a company-style gateway base_url ranks as a gateway row', () => {
  const rows = [
    { status: 'grammar', identity_id: 'deepseek/deepseek-v4-pro', registry_id: 'r-direct', provider_id: 'deepseek-default', provider_type: 'deepseek', model_id: 'deepseek-v4-pro', base_url: 'https://api.deepseek.com/v1', maker: 'deepseek', variant: '', revision: '', source: 'manual', provider_name: 'DeepSeek' },
    { status: 'grammar', identity_id: 'deepseek/deepseek-v4-pro', registry_id: 'r-gw', provider_id: 'gw-fireworks', provider_type: 'fireworks-ai', model_id: 'accounts/fireworks/models/deepseek-v4-pro', base_url: 'https://gateway.example.test/v1', maker: 'deepseek', variant: '', revision: '', source: 'portkey', provider_name: 'Fireworks (Portkey)' },
  ];
  const pick = (policy) => rankRoutesForIdentity('deepseek/deepseek-v4-pro', rows, { policyByMaker: { deepseek: policy } }).chosen.registry_id;
  assert.equal(pick('portkey'), 'r-gw');
  assert.equal(pick('direct'), 'r-direct');
});

test('route-rank-policy: requireServable:false keeps a no-base_url direct row; the default excludes it', () => {
  // A type with no vendor-default base URL (ollama) is unroutable when the row's
  // base_url is blank. deepseek/moonshot/zai are NOT such rows any more
  // (worker-route.js VENDOR_DEFAULT_BASE_URLS): a blank base_url there is routable.
  const row = { status: 'grammar', identity_id: 'deepseek/deepseek-v4-pro', registry_id: 'r-direct', provider_id: 'ollama-default', provider_type: 'ollama', model_id: 'deepseek-v4-pro', base_url: '', maker: 'deepseek', variant: '', revision: '', source: 'manual', provider_name: 'Ollama' };
  assert.equal(rankRoutesForIdentity('deepseek/deepseek-v4-pro', [row], {}).chosen, null);
  assert.equal(rankRoutesForIdentity('deepseek/deepseek-v4-pro', [row], { requireServable: false }).chosen.registry_id, 'r-direct');
  const vendorDefault = { ...row, provider_id: 'deepseek-default', provider_type: 'deepseek', provider_name: 'DeepSeek' };
  assert.equal(rankRoutesForIdentity('deepseek/deepseek-v4-pro', [vendorDefault], {}).chosen.registry_id, 'r-direct', 'a keyed deepseek row with a blank base_url is routable on the vendor default URL');
});

// The `on <word>` pin resolves through four tiers.
function modalRow(tenant) {
  return { ...gatewayRow(), registry_id: `r-modal-${tenant}`, provider_id: `portkey-int-example-${tenant}-modal`, provider_type: 'modal', provider_name: 'modal', model_id: 'glm-5-3', source: 'portkey', base_url: 'https://modal.example/v1' };
}
function bedrockRow(tenant, region) {
  return { ...gatewayRow(), registry_id: `r-bedrock-${tenant}-${region}`, provider_id: `portkey-int-example-${tenant}-aws-bedrock`, provider_type: 'bedrock', provider_name: 'aws-bedrock', model_id: `${region}.zai.glm-5.3`, region, source: 'portkey' };
}
function vertexRow() {
  return { ...gatewayRow(), registry_id: 'r-vertex', provider_id: 'portkey-int-example-owner-dev-vertex', provider_type: 'vertex-ai', provider_name: 'vertex', source: 'portkey' };
}
function pinRows() {
  return [modalRow('owner-dev'), modalRow('team-test'), bedrockRow('owner-dev', 'global'), bedrockRow('owner-dev', 'us'), directRow()];
}
function pinRank(routeId, rows, extra = {}) {
  return rankRoutesForIdentity(IDENTITY_ID, rows, { agent: 'claude', routeId, policyByMaker: { x: 'direct' }, ...extra });
}

test('pin tier gateway: on portkey narrows to gateway rows, chooses a region-free Modal row, reason pinned:gateway', () => {
  const result = pinRank('portkey', pinRows());
  assert.equal(result.chosen.route, 'portkey-int-example-owner-dev-modal');
  assert.equal(result.chosen.reason, 'pinned:gateway');
  assert.equal(result.considered.length, 4);
  assert.ok(!result.considered.some((c) => c.registry_id === 'r-direct'));
  assert.ok(!result.excluded.some((e) => e.registry_id === 'r-direct'));
});

test('pin tiers: direct, provider_type (with alias), route_tokens, exact id', () => {
  const rows = [...pinRows(), vertexRow()];
  let r = pinRank('direct', rows);
  assert.equal(r.chosen.registry_id, 'r-direct');
  assert.equal(r.chosen.reason, 'pinned:gateway');
  r = pinRank('modal', rows);
  assert.equal(r.chosen.route.endsWith('-modal'), true);
  assert.equal(r.chosen.reason, 'pinned:provider_type');
  r = pinRank('vertex', rows);
  assert.equal(r.chosen.registry_id, 'r-vertex');
  assert.equal(r.chosen.reason, 'pinned:provider_type');
  r = pinRank('team-test', rows);
  assert.equal(r.chosen.route, 'portkey-int-example-team-test-modal');
  assert.equal(r.chosen.reason, 'pinned:route_tokens');
  r = pinRank('portkey-int-example-team-test-modal', rows);
  assert.equal(r.chosen.route, 'portkey-int-example-team-test-modal');
  assert.equal(r.chosen.reason, 'pinned');
});

test('pin miss: route_not_found carries tried[] and offers the routes that exist', () => {
  const r = pinRank('nope', pinRows());
  assert.equal(r.chosen, null);
  assert.deepEqual(r.excluded, [{ registry_id: 'nope', reason: 'route_not_found', tried: ['route_id', 'gateway', 'provider_type', 'route_tokens'] }]);
  assert.equal(r.offers.length, 5);
  for (const o of r.offers) {
    assert.equal(o.note, 'name this route explicitly');
    assert.equal(typeof o.route, 'string');
    assert.equal(typeof o.model, 'string');
  }
  const many = [...pinRows()];
  for (const t of ['a', 'b']) many.push(bedrockRow(t, 'global'), bedrockRow(t, 'us'));
  many.push(modalRow('c'));
  assert.equal(many.length, 10);
  assert.equal(pinRank('nope', many).offers.length, 8);
});

test('region-free rows sort first; 24-row truth table unchanged; a scope with every row unhealthy never leaves the scope', () => {
  const regional = { ...gatewayRow(), registry_id: 'r-a-us', provider_id: 'gw-a', provider_name: 'Same', region: 'us' };
  const free = { ...gatewayRow(), registry_id: 'r-b-free', provider_id: 'gw-b', provider_name: 'Same', region: '' };
  assert.equal(rankRoutesForIdentity(IDENTITY_ID, [regional, free], { agent: 'claude', policyByMaker: { x: 'portkey' } }).chosen.registry_id, 'r-b-free');
  const r = pinRank('portkey', pinRows(), { circuitFor: (id) => (/modal|bedrock/.test(id) ? { open: true, retry_after_ms: 1 } : null) });
  assert.equal(r.chosen, null);
  assert.ok(r.excluded.length > 0);
  assert.ok(r.excluded.every((e) => e.reason === 'circuit_open'));
  assert.ok(!r.excluded.some((e) => e.registry_id === 'r-direct'));
});

test('pin word is case-insensitive and tiers never union', () => {
  assert.equal(pinRank('Portkey', pinRows()).chosen.reason, 'pinned:gateway');
  assert.equal(pinRank('MODAL', pinRows()).chosen.reason, 'pinned:provider_type');
  const exact = { ...directRow(), registry_id: 'r-exact', provider_id: 'modal', provider_type: 'modal', base_url: 'https://api.z.ai/v1' };
  const r = pinRank('modal', [exact, modalRow('owner-dev'), modalRow('team-test')]);
  assert.deepEqual(r.considered.map((c) => c.registry_id), ['r-exact']);
  assert.equal(r.chosen.reason, 'pinned');
});

test('matchRoutePin never throws on hostile input and visits each row at most once per tier', () => {
  const rows3000 = Array.from({ length: 3000 }, (_, i) => ({ ...modalRow(`t${i}`), registry_id: `r-${i}` }));
  // "stays fast" is a complexity property, so it is a work
  // counter -- count row visits (a row read out of the list) instead of budgeting
  // CPU. matchRoutePin walks its four tiers (route_id, gateway, provider_type,
  // route_tokens -- llm/route-rank.js:105-121) once each, so the count is bounded
  // by rows x tiers, however hostile the word is.
  const TIERS = 4;
  const visited = () => {
    let visits = 0;
    const counted = new Proxy(rows3000, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^[0-9]+$/.test(prop)) visits += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    return { counted, visits: () => visits };
  };
  for (const word of ['x'.repeat(200), '---', '', null, 123]) {
    const rows = visited();
    const res = matchRoutePin(word, rows.counted);
    assert.ok(res && 'tier' in res && Array.isArray(res.rows));
    // '' and null return before the tiers; every other word must really walk the
    // list, or the bound below would hold vacuously.
    if (String(word ?? '').trim()) {
      assert.ok(rows.visits() > 0, `the tiers walked the list for ${JSON.stringify(word)}`);
    }
    assert.ok(
      rows.visits() <= rows3000.length * TIERS,
      `one pass per tier over the list at most (${rows.visits()} row visits for ${rows3000.length} rows x ${TIERS} tiers)`,
    );
  }
});

test('auto: a direct row excluded only because the phrase named a variant it lacks does not block the gateway row carrying that variant', () => {
  const fp8 = { ...gatewayRow(), registry_id: 'r-gw-fp8', provider_id: 'gw-fp8', variant: 'fp8', source: 'portkey' };
  const named = autoRank([directRow(), fp8], { phraseVariant: 'fp8' });
  assert.equal(named.chosen.registry_id, 'r-gw-fp8');
  const unnamed = autoRank([directRow(), fp8]);
  // Mirror: no variant named -> the plain direct row is chosen and the fp8 gateway row stays excluded.
  assert.equal(unnamed.chosen.registry_id, 'r-direct');
  assert.ok(unnamed.excluded.some((e) => e.registry_id === 'r-gw-fp8' && e.reason === 'variant'));
  // Still holds without a named variant: a variant-only direct row yields no choice, the gateway row is only offered.
  const variantDirect = { ...directRow(), registry_id: 'r-direct-fp8', variant: 'fp8' };
  const blocked = autoRank([variantDirect, gatewayRow()]);
  assert.equal(blocked.chosen, null);
  assert.ok(blocked.excluded.some((e) => e.registry_id === 'r-gateway' && e.reason === 'policy_offer_only'));
});

// The offer note tells the truth: nothing overrides an open
// circuit by naming the route -- the ranker's circuit_open note carries the retry
// time instead of the deleted "name explicitly to override" promise.
test('offerNoteFor("circuit_open") says "circuit open, retry in ..." and never promises a naming override', () => {
  assert.equal(offerNoteFor('circuit_open', 9000), 'circuit open, retry in 9 s');
  assert.equal(offerNoteFor('circuit_open', 120000), 'circuit open, retry in 2 min');
  assert.equal(offerNoteFor('circuit_open'), 'circuit open', 'no retry time -> the bare truth, never a made-up number');
  assert.equal(offerNoteFor('circuit_open', null), 'circuit open');
  assert.equal(offerNoteFor('variant'), 'variant route, not chosen unless named');
  assert.equal(offerNoteFor('policy_offer_only'), 'available under the current route policy only if named explicitly');
  assert.equal(offerNoteFor('throttled'), '', 'unchanged: throttled rows were never offered with a note');
  // The call site (rankRoutesForIdentity's offers map) passes the excluded row's
  // retry_after_ms, so an identity's open-circuit offer carries the retry clock.
  const result = rankRoutesForIdentity(IDENTITY_ID, [directRow(), gatewayRow()], {
    agent: 'claude',
    policyByMaker: { x: 'direct' },
    circuitFor: (providerId) => (providerId === 'direct-1' ? { open: true, retry_after_ms: 9000 } : null),
    admissionFor: () => null,
  });
  const offer = result.offers.find((o) => o.route === 'direct-1');
  assert.ok(offer, 'the open-circuit route is offered for the lead to read');
  assert.equal(offer.note, 'circuit open, retry in 9 s');
  // The words that promised an override are gone from the whole llm/ tree.
  const fs = require('node:fs');
  const path = require('node:path');
  const seen = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.endsWith('.js')) {
        if (fs.readFileSync(p, 'utf8').includes('name explicitly to override')) seen.push(p);
      }
    }
  };
  walk(path.join(__dirname, '..', 'llm'));
  assert.deepEqual(seen, [], 'no file under packages/agent/llm may promise a naming override');
});

// The one retry-time wording every refusal surface shares (route-rank's
// offer notes and worker-delegate-args's sentences).
test('retryPhrase: null/non-finite -> "retry time unknown"; < 60 s -> seconds; else whole minutes (ceil)', () => {
  assert.equal(retryPhrase(null), 'retry time unknown');
  assert.equal(retryPhrase(undefined), 'retry time unknown');
  assert.equal(retryPhrase(Number.NaN), 'retry time unknown');
  assert.equal(retryPhrase('not-a-number'), 'retry time unknown');
  assert.equal(retryPhrase(1), 'retry in 1 s');
  assert.equal(retryPhrase(9000), 'retry in 9 s');
  assert.equal(retryPhrase(59999), 'retry in 60 s', 'ceil: 59.999 s reads as the next whole second');
  assert.equal(retryPhrase(60000), 'retry in 1 min');
  assert.equal(retryPhrase(120000), 'retry in 2 min');
  assert.equal(retryPhrase(121_000), 'retry in 3 min', 'ceil: 2.016 min reads as 3, never truncated to 2');
});

// ---------------------------------------------------------------------------
// The region stage — among otherwise-equal routes, no region first, then
// `global.`, then every other region (by the later registry_id stage). No
// home-geography preference.
// ---------------------------------------------------------------------------
function regionRow(region, name, extra = {}) {
  // One Bedrock-style gateway row per region, identical in every stage the
  // comparator checks before region, so only the region ladder decides.
  return {
    ...gatewayRow(),
    registry_id: `r-${region || 'free'}`,
    provider_id: `p-${region || 'free'}`,
    provider_name: name,
    region,
    ...extra,
  };
}

test('regionRank: region-free -> global -> other regions; ties inside a class fall to registry_id', () => {
  // Three otherwise-identical rows: '' beats 'global' beats 'au'.
  const free = regionRow('');
  const globalRow = regionRow('global', 'Same');
  const au = regionRow('au', 'Same');
  const result = rankRoutesForIdentity(IDENTITY_ID, [au, globalRow, free], {
    agent: 'claude',
    policyByMaker: { x: 'portkey' },
    circuitFor: () => null,
    admissionFor: () => null,
  });
  assert.deepEqual(result.considered.map((r) => r.registry_id), ['r-free', 'r-global', 'r-au'],
    'region-free first, then global., then the rest');

  // Two rank-2 regions tie on the region stage and fall to registry_id.
  const us = { ...au, registry_id: 'r-us', provider_id: 'p-us', region: 'us' };
  const tied = rankRoutesForIdentity(IDENTITY_ID, [us, au], {
    agent: 'claude',
    policyByMaker: { x: 'portkey' },
    circuitFor: () => null,
    admissionFor: () => null,
  });
  assert.deepEqual(tied.considered.map((r) => r.registry_id), ['r-au', 'r-us'],
    'au. and us. both rank 2: registry_id decides (au < us), never a geography preference');

  // A row with no region property at all ranks with the region-free class
  // (older rows carry no region).
  const bare = { ...gatewayRow(), registry_id: 'r-bare', provider_id: 'p-bare', provider_name: 'Same' };
  const mixed = rankRoutesForIdentity(IDENTITY_ID, [au, bare], {
    agent: 'claude',
    policyByMaker: { x: 'portkey' },
    circuitFor: () => null,
    admissionFor: () => null,
  });
  assert.deepEqual(mixed.considered.map((r) => r.registry_id), ['r-bare', 'r-au'],
    'a route with no region property sorts before every regional route');

  // A variant row still loses to every region-free row (variant stage is above region).
  const variantFree = { ...regionRow(''), registry_id: 'r-vfree', provider_id: 'p-vfree', variant: 'fp8' };
  const variantLoses = rankRoutesForIdentity(IDENTITY_ID, [variantFree, au], {
    agent: 'claude',
    policyByMaker: { x: 'portkey' },
    circuitFor: () => null,
    admissionFor: () => null,
  });
  assert.equal(variantLoses.chosen.registry_id, 'r-au',
    'variant-free beats region-free: the variant stage outranks the region stage');
});

// ===========================================================================
// llm/model-choice.js is the ONE function that turns a stored choice
// ({identity_id, route}) plus a purpose into a concrete route. Every assertion in this section is
// on that module: the purpose table, the resolve union and the catalog annotation.
//
// FOLDED IN: these 13 tests were tests/model-choice.test.js. They live here now
// because tests/ is at its file-count ceiling (lint/test-file-count-baseline.json) and cannot grow;
// this file already owns the ranker the engine delegates to, so the engine's contract sits next to
// the ranker's own table. The helpers carry an `mc` prefix so they cannot shadow this file's.
// The cross-surface parity test (catalog choice == resolver answer == ranker answer) lives in
// tests-integration/coding-catalog-purpose.test.js.
// ===========================================================================

const MC_IDENTITY = 'acme/widget';

// The listIdentityMapProjectionRows() shape, as llm/route-rank.js documents it: one row per
// (registry_id, identity_id) route.
function mcRow(over = {}) {
  return {
    registry_id: 'r-direct',
    identity_id: MC_IDENTITY,
    kind: 'model',
    variant: '',
    revision: '',
    region: '',
    status: 'confirmed',
    confidence: 1,
    maker: 'acme',
    family: 'widget',
    version: '1',
    tier: '',
    display_name: 'Acme Widget',
    model_id: 'widget-1',
    provider_id: 'p-direct',
    provider_type: 'acme',
    provider_name: 'Acme',
    base_url: 'https://api.acme.test/v1',
    source: 'native',
    verification_status: 'verified',
    ...over,
  };
}

const MC_ROUTES = [
  mcRow(), // p-direct, anthropic wire via openai-chat fallback: servable for claude and codex
  mcRow({ registry_id: 'r-gw', provider_id: 'p-gw', provider_type: 'acme', base_url: 'https://api.portkey.ai/v1', source: 'portkey' }),
];
const MC_UNMAPPED_ROW = mcRow({ registry_id: 'r-other', identity_id: 'other/thing' });

function mcCtx(over = {}) {
  return { identityRows: [...MC_ROUTES, MC_UNMAPPED_ROW], policyByMaker: {}, prefs: {}, ...over };
}

// ---------------------------------------------------------------------------
// The purpose table
// ---------------------------------------------------------------------------
test('the purpose table decides the ranker options, with no silent default', () => {
  assert.deepEqual(rankOptionsForPurpose('lead:claude'), { agent: 'claude', requireServable: true });
  assert.deepEqual(rankOptionsForPurpose('lead:codex'), { agent: 'codex', requireServable: true });
  // lead:opencode speaks the claude wire to the WORKER harness.
  assert.deepEqual(rankOptionsForPurpose('lead:opencode'), { agent: 'claude', requireServable: true });
  assert.deepEqual(rankOptionsForPurpose('delegate:claude'), { agent: 'claude', requireServable: true });
  assert.deepEqual(rankOptionsForPurpose('delegate:dsh'), { agent: 'dsh', requireServable: true });
  assert.deepEqual(rankOptionsForPurpose('role:coding'), { agent: 'claude', requireServable: false });
  assert.deepEqual(rankOptionsForPurpose('task:session-title'), { agent: 'claude', requireServable: false });
  assert.deepEqual(rankOptionsForPurpose('routing_arm'), { agent: 'claude', requireServable: false });
  // A new purpose without a row in the table is refused, never defaulted.
  for (const bad of ['', 'nope', 'task:', 'role:', 'delegate:', null, undefined, 7]) {
    assert.equal(rankOptionsForPurpose(bad), null, `${String(bad)} is not a purpose`);
    assert.equal(isKnownPurpose(bad), false, `${String(bad)} is not a purpose`);
  }
  assert.ok(listPurposes().includes('delegate:claude'));
  assert.ok(listPurposes().includes('task:<task>'));
});

test('purposeForDefaultTask maps a stored model_defaults task to its purpose', () => {
  assert.equal(purposeForDefaultTask('chat'), 'role:chat');
  assert.equal(purposeForDefaultTask('coding'), 'role:coding');
  assert.equal(purposeForDefaultTask('background'), 'role:background');
  assert.equal(purposeForDefaultTask('model_identity'), 'task:model_identity');
  assert.equal(purposeForDefaultTask('session-title'), 'task:session-title');
});

// ---------------------------------------------------------------------------
// resolveModelChoice
// ---------------------------------------------------------------------------
test('an unknown purpose is a data answer, not a throw', () => {
  const out = resolveModelChoice({ identity_id: MC_IDENTITY, route: 'auto' }, 'make_it_up', mcCtx());
  assert.equal(out.ok, false);
  assert.equal(out.code, 'unknown_purpose');
  assert.ok(Array.isArray(out.purposes) && out.purposes.length > 0);
});

test('an unknown identity is identity_unknown, never a guess', () => {
  const out = resolveModelChoice({ identity_id: 'nobody/knows', route: 'auto' }, 'delegate:claude', mcCtx());
  assert.equal(out.ok, false);
  assert.equal(out.code, 'identity_unknown');
  const blank = resolveModelChoice({ identity_id: '   ', route: 'auto' }, 'delegate:claude', mcCtx());
  assert.equal(blank.code, 'identity_unknown');
});

test("route 'auto' returns the ranker's chosen route (one engine, no second ranker)", () => {
  const out = resolveModelChoice({ identity_id: MC_IDENTITY, route: 'auto' }, 'delegate:claude', mcCtx());
  const ranked = rankRoutesForIdentity(MC_IDENTITY, mcCtx().identityRows, rankOptionsForPurpose('delegate:claude'));
  assert.equal(out.ok, true);
  assert.equal(out.source, 'auto');
  assert.deepEqual(out.chosen, ranked.chosen);
  assert.equal(out.route, ranked.chosen.route);
  assert.equal(out.model, ranked.chosen.model);
  assert.equal(out.registry_id, ranked.chosen.registry_id);
  // A missing route is the same request as 'auto' ({identity_id, route} always names one).
  assert.deepEqual(resolveModelChoice({ identity_id: MC_IDENTITY }, 'delegate:claude', mcCtx()).chosen, ranked.chosen);
});

test("a purpose with requireServable:false may choose a route the worker harness could not serve", () => {
  // A row on a wire the claude harness cannot speak is excluded for delegate:claude and chosen
  // for an in-process role — the purpose decides the action, not a hidden preference.
  const rows = [mcRow({ registry_id: 'r-google', provider_id: 'p-google', provider_type: 'google', base_url: 'https://api.google.test/v1' })];
  const worker = resolveModelChoice({ identity_id: MC_IDENTITY, route: 'auto' }, 'delegate:claude', { identityRows: rows });
  assert.equal(worker.ok, false);
  assert.equal(worker.code, 'route_unavailable');
  assert.deepEqual(worker.excluded, [{ registry_id: 'r-google', reason: 'not_servable' }]);
  const inProcess = resolveModelChoice({ identity_id: MC_IDENTITY, route: 'auto' }, 'role:coding', { identityRows: rows });
  assert.equal(inProcess.ok, true);
  assert.equal(inProcess.registry_id, 'r-google');
});

test('a pinned registry id is answered only when it is this identity and survives ranking', () => {
  const pinned = resolveModelChoice({ identity_id: MC_IDENTITY, route: 'r-gw' }, 'delegate:claude', mcCtx());
  assert.equal(pinned.ok, true);
  assert.equal(pinned.source, 'pinned');
  assert.equal(pinned.registry_id, 'r-gw');
  assert.equal(pinned.route, 'p-gw');
  assert.equal(pinned.model, 'widget-1');
});

test('a pin that is not servable is pin_not_servable — never another route', () => {
  // r-google is a real row of this identity, but the claude harness cannot be served by it.
  const rows = [mcRow(), mcRow({ registry_id: 'r-google', provider_id: 'p-google', provider_type: 'google', base_url: 'https://api.google.test/v1' })];
  const out = resolveModelChoice({ identity_id: MC_IDENTITY, route: 'r-google' }, 'delegate:claude', { identityRows: rows });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'pin_not_servable');
  assert.ok(out.excluded.some((e) => e.registry_id === 'r-google' && e.reason === 'not_servable'));
  // A pin belonging to ANOTHER identity is refused too.
  assert.equal(resolveModelChoice({ identity_id: MC_IDENTITY, route: 'r-other' }, 'delegate:claude', mcCtx()).code, 'pin_not_servable');
  // And a pin the identity never had at all.
  assert.equal(resolveModelChoice({ identity_id: MC_IDENTITY, route: 'r-nope' }, 'delegate:claude', mcCtx()).code, 'pin_not_servable');
});

test('an open circuit on the preferred route is excluded with its retry time, the next route is chosen', () => {
  const circuitFor = (providerId) => (providerId === 'p-direct' ? { open: true, probe_due: false, retry_after_ms: 90_000 } : null);
  const out = resolveModelChoice({ identity_id: MC_IDENTITY, route: 'auto' }, 'delegate:claude', mcCtx({ circuitFor }));
  assert.equal(out.ok, true);
  assert.equal(out.chosen.route, 'p-gw');
  const excluded = out.excluded.find((e) => e.registry_id === 'r-direct');
  assert.ok(excluded, 'the circuit-open preferred route is in excluded[]');
  assert.equal(excluded.reason, 'circuit_open');
  assert.equal(excluded.retry_after_ms, 90_000);
});

test('the refusal carries the audit trail (excluded[]/offers[]) so a caller can explain it', () => {
  // A variant row is never chosen when the phrase names no variant — it is offered instead.
  const rows = [mcRow(), mcRow({ registry_id: 'r-turbo', variant: 'turbo' })];
  const out = resolveModelChoice({ identity_id: MC_IDENTITY, route: 'auto' }, 'delegate:claude', { identityRows: rows });
  assert.equal(out.ok, true);
  assert.equal(out.chosen.registry_id, 'r-direct');
  assert.deepEqual(out.excluded, [{ registry_id: 'r-turbo', reason: 'variant' }]);
  assert.equal(out.offers.length, 1);
  assert.equal(out.offers[0].route, 'p-direct');
  assert.equal(out.offers[0].variant, 'turbo');
});

// ---------------------------------------------------------------------------
// The catalog half
// ---------------------------------------------------------------------------
test('catalogPurpose: absent/empty is the no-purpose case; an unknown name is a 400 body', () => {
  assert.deepEqual(catalogPurpose(new URL('http://x/api/models/coding-catalog?page_size=10')), { purpose: null, error: null });
  assert.deepEqual(catalogPurpose(new URL('http://x/api/models/coding-catalog?purpose=')), { purpose: null, error: null });
  assert.deepEqual(catalogPurpose(null), { purpose: null, error: null });
  const bad = catalogPurpose(new URL('http://x/api/models/coding-catalog?purpose=whatever'));
  assert.equal(bad.error.error, 'unknown_purpose');
  assert.ok(bad.error.purposes.includes('delegate:claude'));
  assert.equal(catalogPurpose(new URL('http://x/api/models/coding-catalog?purpose=role:coding')).purpose, 'role:coding');
});

test('applyCatalogPurpose: no purpose returns the payload object untouched', () => {
  const payload = { source: 'catalog', models: [{ id: 'acme|widget-1', identity_id: MC_IDENTITY, routes: [] }] };
  assert.equal(applyCatalogPurpose(payload, { purpose: null, error: null }, null), payload, 'the very same object, so the paged bytes are unchanged');
});

// The same ctx builder the HTTP layer uses (llm/identity-rank-inputs.js) reads the projection
// rows and the route prefs off the brain; a fake db that answers those two queries is the whole
// contract, and it keeps this section free of a real brain (which is also what keeps this file in
// the unit tier — tools/tier-placement-lint.js).
function mcFakeBrainApi(rows) {
  return {
    getDb: () => ({ prepare: (sql) => ({ all: () => (/model_identity_route_pref/.test(sql) ? [] : rows) }) }),
    getProviderRoutePolicy: () => 'auto',
    listKeyedProviderIds: () => rows.map((r) => r.provider_id),
    getKv: () => '',
  };
}

test('applyCatalogPurpose: every item gains its choice block; an item with no identity says so', () => {
  const payload = { source: 'catalog', counts: { models: 2 }, models: [{ id: 'acme|widget-1', identity_id: MC_IDENTITY }, { id: 'orphan' }] };
  const out = applyCatalogPurpose(payload, { purpose: 'delegate:claude' }, mcFakeBrainApi(mcCtx().identityRows));
  assert.notEqual(out, payload); // a purpose annotates a copy, never the pinned payload itself
  assert.equal(out.counts.models, 2); // the rest of the payload is carried through
  assert.equal(out.models[0].choice.purpose, 'delegate:claude');
  assert.equal(out.models[0].choice.servable, true);
  assert.equal(out.models[0].choice.chosen.route, 'p-direct');
  assert.deepEqual(out.models[1].choice, { purpose: 'delegate:claude', servable: false, chosen: null, excluded: [], offers: [], reason: 'no_identity' });
});

// ── Identity-map projection cache ──────────────────────────────
// The identity-map projection (identityRows + circuit lookup + route prefs) is a synchronous
// brain read that decisions-api rebuilt on every request. It is now cached per projection source
// behind MEMDA_ROUTE_RANK_PROJECTION_CACHE (default ON): two requests from the same deps rebuild
// the projection at most once. Flag off restores the per-request rebuild.
const { resolveForRequest } = require('../http/decisions-api');

function projectionDeps(counter) {
  return {
    brain: { getModelProvider: () => null },
    buildInputs: () => {
      counter.builds += 1;
      return { identityRows: [], policyByMaker: {}, prefs: [], circuitFor: () => null, hasCredentialFor: () => true };
    },
  };
}

function withProjectionFlag(value, fn) {
  const saved = process.env.MEMDA_ROUTE_RANK_PROJECTION_CACHE;
  process.env.MEMDA_ROUTE_RANK_PROJECTION_CACHE = value;
  try { return fn(); } finally {
    if (saved === undefined) delete process.env.MEMDA_ROUTE_RANK_PROJECTION_CACHE;
    else process.env.MEMDA_ROUTE_RANK_PROJECTION_CACHE = saved;
  }
}

test('two decisions requests from one source rebuild the projection at most once (flag ON)', () => {
  const counter = { builds: 0 };
  withProjectionFlag('1', () => {
    const deps = projectionDeps(counter);
    resolveForRequest(deps, 'jev');
    resolveForRequest(deps, 'jev');
  });
  assert.equal(counter.builds, 1, `projection rebuilt ${counter.builds} times across 2 requests (expected 1)`);
});

test('control: flag OFF rebuilds the projection on every request (2 requests -> 2 builds)', () => {
  const counter = { builds: 0 };
  withProjectionFlag('0', () => {
    const deps = projectionDeps(counter);
    resolveForRequest(deps, 'jev');
    resolveForRequest(deps, 'jev');
  });
  assert.equal(counter.builds, 2);
});
