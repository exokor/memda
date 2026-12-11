'use strict';

// The Lead pane must stop offering a routed (route, model)
// pair whose circuit is open, and must offer it again once the re-check is due — the pick itself
// re-checks on the server. The verdict is per PAIR: the same model on a sibling provider
// keeps its own verdict.
//
// The Lead row is built from the catalog route the row is FOR (`makeRow(item, route, routed)`),
// so every case below drives `buildLeadRows` and reads that row.

const test = require('node:test');
const assert = require('node:assert/strict');
const sessionPickerApi = require('../public/js/session-model-picker');

// The same options shape tests/memda-session-model-catalog.test.js uses for a Claude lead.
const CLAUDE_OPTIONS = {
  ok: true, agent: 'claude', source: 'aliases+catalog', not_switchable_count: 3,
  cli_default: { value: 'opus', source: 'claude-settings' },
  lead_route: null,
  rows: [
    { value: 'opus', label: 'Opus', kind: 'alias', sublabel: 'Always the latest Opus Claude Code offers' },
    { value: 'sonnet', label: 'Sonnet', kind: 'alias', sublabel: 'Always the latest Sonnet Claude Code offers' },
    { value: 'haiku', label: 'Haiku', kind: 'alias', sublabel: 'Always the latest Haiku Claude Code offers' },
    { value: 'claude-opus-5', label: 'Opus 5', kind: 'model', sublabel: 'claude-opus-5' },
  ],
};

// Annotates every catalog route with circuit / circuit_retry_after_ms / circuit_error_type.
// Both providers serve the claude agent (upstream_apis openai-chat), so both routes are servable
// and the pair under test is decided by health alone, never by servability.
const BEDROCK = { provider_id: 'r-bedrock', model_id: 'anthropic.claude-opus-5-5', connection_kind: 'bedrock' };
const VERTEX = { provider_id: 'r-vertex', model_id: 'anthropic.claude-opus-5-5@vertex', connection_kind: 'vertex' };

function catalogWith(bedrockFields, vertexFields) {
  return {
    providers: [
      { id: 'r-bedrock', routable: true, upstream_apis: ['openai-chat'] },
      { id: 'r-vertex', routable: true, upstream_apis: ['openai-chat'] },
    ],
    items: [
      {
        catalog_id: 'anthropic|claude-opus-5-5', model_id: 'anthropic.claude-opus-5-5',
        display_name: 'Opus 5.5', provider_type: 'anthropic', provider_name: 'Anthropic',
        identity_id: 'anthropic/claude-opus-5.5', route_count: 2,
        routes: [{ ...BEDROCK, ...bedrockFields }, { ...VERTEX, ...vertexFields }],
      },
    ],
  };
}

function leadRows(catalog, options) {
  const built = sessionPickerApi.buildLeadRows({ ...CLAUDE_OPTIONS, ...(options || {}) }, '', null, null, {
    catalog: catalog, servableAgents: sessionPickerApi.servableAgents, labelFor: (v) => v,
  });
  return built.groups.filter((g) => g.id.indexOf('routed:') === 0).flatMap((g) => g.rows);
}

function rowFor(catalog, routeId, options) {
  const row = leadRows(catalog, options).filter((r) => r.data.route_id === routeId)[0];
  assert.ok(row, 'a Lead row exists for route ' + routeId);
  return row;
}

const OPEN_MODEL_UNAVAILABLE = { circuit: 'open', circuit_retry_after_ms: 600000, circuit_error_type: 'model_unavailable' };
const CLOSED = { circuit: 'closed', circuit_retry_after_ms: null, circuit_error_type: null };

test('an open pair renders the Lead row disabled, with the fact as its reason and sublabel', () => {
  const catalog = catalogWith(OPEN_MODEL_UNAVAILABLE, CLOSED);
  const row = rowFor(catalog, 'r-bedrock');
  assert.equal(row.data.model, 'anthropic.claude-opus-5-5');
  assert.deepEqual(row.disabled, { reason: 'route can’t run this model · rechecks in 10 min' });
  assert.equal(row.sublabel, 'route can’t run this model · rechecks in 10 min');
});

test('circuit_error_type auth_error names the account, and the minutes round UP', () => {
  const catalog = catalogWith({ circuit: 'open', circuit_retry_after_ms: 61000, circuit_error_type: 'auth_error' }, CLOSED);
  const row = rowFor(catalog, 'r-bedrock');
  assert.deepEqual(row.disabled, { reason: 'account denied this model · rechecks in 2 min' });
  assert.equal(row.sublabel, 'account denied this model · rechecks in 2 min');
});

test('the re-check is due (retry_after 0) → the row is pickable again and says so', () => {
  const catalog = catalogWith({ circuit: 'open', circuit_retry_after_ms: 0, circuit_error_type: 'model_unavailable' }, CLOSED);
  const row = rowFor(catalog, 'r-bedrock');
  assert.equal(row.disabled, undefined);
  assert.ok(!row.disabled, 'a due pair is never blocked');
  assert.equal(row.sublabel, 'last check failed · picking re-checks');
});

test('a closed pair, or an older Memda with no circuit fields, renders exactly as today', () => {
  const closed = catalogWith(CLOSED, CLOSED);
  const legacy = catalogWith({}, {});   // legacy Memda: the three fields are absent
  const closedRow = rowFor(closed, 'r-bedrock');
  const legacyRow = rowFor(legacy, 'r-bedrock');
  [closedRow, legacyRow].forEach((row, i) => {
    const where = i === 0 ? 'closed' : 'legacy';
    assert.equal(row.disabled, undefined, where + ': no disabled');
    assert.ok(!row.sublabel, where + ': no sublabel fact');
  });
  assert.deepEqual(closedRow.label, legacyRow.label);
  assert.deepEqual(closedRow.badges, legacyRow.badges);
  assert.deepEqual(closedRow.search, legacyRow.search);
});

test('the sibling vertex row stays enabled while the bedrock pair is open (the verdict is per pair)', () => {
  const catalog = catalogWith(OPEN_MODEL_UNAVAILABLE, CLOSED);
  // The Lead row for the sibling route, both ways the picker can land on it: pinned as the
  // session's own route, and preferred when the catalog lists that route first.
  const pinned = rowFor(catalog, 'r-vertex', { lead_route: { route_id: 'r-vertex', model: 'anthropic.claude-opus-5-5@vertex' } });
  assert.equal(pinned.data.model, 'anthropic.claude-opus-5-5@vertex');
  assert.equal(pinned.disabled, undefined);
  assert.ok(!pinned.sublabel);
  const routes = catalog.items[0].routes;
  const reversed = { ...catalog, items: [{ ...catalog.items[0], routes: routes.slice().reverse() }] };
  const preferred = rowFor(reversed, 'r-vertex');
  assert.equal(preferred.data.model, 'anthropic.claude-opus-5-5@vertex');
  assert.equal(preferred.disabled, undefined);
  assert.deepEqual(reversed.items[0].routes.map((r) => r.circuit), ['closed', 'open']);
  // …while the open pair of the same catalog is still the blocked one: one item, two verdicts.
  const blocked = rowFor(catalog, 'r-bedrock');
  assert.equal(blocked.disabled.reason, 'route can’t run this model · rechecks in 10 min');
  assert.equal(rowFor(catalog, 'r-bedrock').sublabel, 'route can’t run this model · rechecks in 10 min');
});

test('leadRouteCircuit is a pure table — closed/absent is null, open without a retry is non-blocking', () => {
  const circuit = sessionPickerApi.leadRouteCircuit;
  assert.equal(circuit(null), null);
  assert.equal(circuit(undefined), null);
  assert.equal(circuit({}), null);
  assert.equal(circuit({ circuit: 'closed' }), null);
  assert.equal(circuit({ circuit: 'closed', circuit_retry_after_ms: 600000 }), null);
  assert.deepEqual(circuit({ circuit: 'open' }), { blocking: false, text: 'last check failed · picking re-checks' });
  assert.deepEqual(circuit({ circuit: 'open', circuit_retry_after_ms: NaN }),
    { blocking: false, text: 'last check failed · picking re-checks' });
  assert.deepEqual(circuit({ circuit: 'open', circuit_retry_after_ms: 'n/a' }),
    { blocking: false, text: 'last check failed · picking re-checks' });
  assert.deepEqual(circuit({ circuit: 'open', circuit_retry_after_ms: null }),
    { blocking: false, text: 'last check failed · picking re-checks' });
  assert.deepEqual(circuit({ circuit: 'open', circuit_retry_after_ms: 600000 }),
    { blocking: true, text: 'route can’t run this model · rechecks in 10 min' });
  assert.deepEqual(circuit({ circuit: 'open', circuit_retry_after_ms: 61000, circuit_error_type: 'auth_error' }),
    { blocking: true, text: 'account denied this model · rechecks in 2 min' });
  // A sub-minute re-check never reads "0 min".
  assert.deepEqual(circuit({ circuit: 'open', circuit_retry_after_ms: 1 }),
    { blocking: true, text: 'route can’t run this model · rechecks in 1 min' });
});
