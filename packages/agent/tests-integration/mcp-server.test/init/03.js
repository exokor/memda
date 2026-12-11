const S = require('../state');
const psetup = require('../parts/01-setup');
const delegatedWorker = require('../parts/02-delegated-worker');
const delegatedWorker2 = require('../parts/03-delegated-worker-2');
const delegatedWorker3 = require('../parts/04-delegated-worker-3');
const assert = require('node:assert/strict');



S.describe('MCP Server: exports', () => {
  S.it('exports HTTP and transport-neutral MCP handlers', () => {
    const mcp = require('../../../mcp-server');
    assert.equal(typeof mcp.handleMcp, 'function');
    assert.equal(typeof mcp.handleMcpMessage, 'function');
    assert.ok(Array.isArray(mcp.MCP_TOOLS));
    const delegateTool = mcp.MCP_TOOLS.find((tool) => tool.name === 'memda_delegate_implementation');
    assert.match(delegateTool.inputSchema.properties.worker_profile.description, /default implementation, bounded baseline/);
  });
});

// The delegated-worker suite's stub CTM server and shared state (one server per suite run).
S.server = undefined;
S.baseUrl = undefined;
S.savedEnv = undefined;
S.requestLog = undefined;
S.responsePlan = undefined;

// The delegate model is a stored preference now:
// with nothing stored a plain delegate answers natively and launches nothing. Tests that exercise the
// launch path with no model named store a routed default first.
S.delegatePrefStore = require('../../../brain/delegate-model-prefs-store');

// The ONE health gate. A stored routed pick used to resolve without
// ever consulting the circuit KV, so a pinned route with a KNOWN open circuit (and
// retry time) was handed to CTM for launch. The circuit below is row-keyed
// ('zai-default:glm-5.2', the providerModelKey shape) with next_probe_at 10 minutes
// out, so probe_due is false and the delegation must be refused -- the tool call
// never POSTs a worker. The due-probe leg proves the opposite: a DUE circuit passes
// the gate, the launch proceeds, and the handler reserves the probe exactly once
// so a second lead in the same window sees the advanced retry time.

S.wp0CircuitEntry = (nextProbeAt) => ({
  provider: 'zai', route_id: 'zai-default', model: 'glm-5.2', state: 'open', reason: 'immediate_failure',
  events: [], failures: 5, total: 5, error_rate: 1, threshold: 0.5, min_calls: 4, min_failures: 2,
  window_ms: 7200000, opened_at: new Date().toISOString(), trigger: 'immediate_failure',
  recovery_successes_required: 2, recovery_successes: 0,
  next_probe_at: nextProbeAt, probe_interval_ms: 300000,
});

S.describe('MCP Server: delegated worker tools', () => {
  psetup.installDelegatedWorkerFixture();
  psetup.stubServerBindTests();
  psetup.delegatedWorkerRouteListingTests();
});

S.describe('MCP Server: delegated worker tools (2)', () => {
  psetup.installDelegatedWorkerFixture();
  delegatedWorker.delegatedWorkerDelegateCoreTests();
});

S.describe('MCP Server: delegated worker tools (3)', () => {
  psetup.installDelegatedWorkerFixture();
  delegatedWorker2.delegatedWorkerLeadLadderTests();
});

S.describe('MCP Server: delegated worker tools (4)', () => {
  psetup.installDelegatedWorkerFixture();
  delegatedWorker2.delegatedWorkerCircuitAndPhraseTests();
});

S.describe('MCP Server: delegated worker tools (5)', () => {
  psetup.installDelegatedWorkerFixture();
  delegatedWorker3.delegatedWorkerExactIdAndLifecycleTests();
});