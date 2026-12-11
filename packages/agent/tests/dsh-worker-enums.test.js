'use strict';

// The Memda MCP
// surface must ACCEPT a delegated worker whose agent is `dsh` and whose harness is `dsh-acp`,
// exactly as it already accepts claude/codex. This pins the three places the enum lives --
// the two tool inputSchemas (mcp-contract.js), the route-listing output schemas it feeds
// (mcp-worker-schemas.js) and the daemon-side normalizer (llm/worker-mcp-routing.js) -- and
// re-asserts the claude/codex shapes are byte-for-byte unchanged.
//
// The opt-in browser parameters are the same class of
// change to the SAME tool, so its pins live here too (folded in from the former
// tests/delegate-browser-params.test.js to stay under the tests/ file-count ceiling):
// `memda_delegate_implementation` gains two OPT-IN parameters -- `browser` (boolean, default false)
// and `browser_origins` (array of strings, maxItems 16) -- and the daemon-side passthrough
// (mcp-server/parts/02-build-degraded.js) forwards both into CTM's POST /api/sessions/delegate body.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { MCP_TOOLS } = require('../mcp-contract');
const { normalizeWorkerExecutionOptions } = require('../llm/worker-mcp-routing');

const toolByName = (name) => MCP_TOOLS.find((tool) => tool.name === name);

const DELEGATE_TOOLS = ['memda_delegate_implementation', 'memda_list_worker_routes'];
const DELEGATE = 'memda_delegate_implementation';

test('the delegate MCP tool schemas accept agent "dsh" and harness "dsh-acp"', () => {
  for (const name of DELEGATE_TOOLS) {
    const tool = toolByName(name);
    assert.ok(tool, `${name} must be registered`);
    assert.deepEqual(tool.inputSchema.properties.agent.enum, ['claude', 'codex', 'dsh'], `${name}.agent`);
    assert.deepEqual(tool.inputSchema.properties.harness.enum, ['claude-code', 'codex-cli', 'dsh-acp'], `${name}.harness`);
  }
});

test('the worker route-listing output schemas carry dsh in their agent enums', () => {
  const { LIST_WORKER_ROUTES_OUTPUT_SCHEMA } = require('../mcp-worker-schemas');
  // This pins exactly these two `agents` enums (a route's servable-worker list).
  assert.deepEqual(LIST_WORKER_ROUTES_OUTPUT_SCHEMA.properties.routes.items.properties.agents.items.enum, ['claude', 'codex', 'dsh']);
  assert.deepEqual(LIST_WORKER_ROUTES_OUTPUT_SCHEMA.properties.default.properties.agents.items.enum, ['claude', 'codex', 'dsh']);
  // delegate-worker.js getWorkerStatus answers 'dsh-acp' for a dsh worker, so both harness OUTPUT
  // enums must admit it (a host validating structuredContent would otherwise reject the payload).
  const { DELEGATE_IMPLEMENTATION_OUTPUT_SCHEMA, WORKER_STATUS_OUTPUT_SCHEMA } = require('../mcp-worker-schemas');
  for (const schema of [DELEGATE_IMPLEMENTATION_OUTPUT_SCHEMA, WORKER_STATUS_OUTPUT_SCHEMA]) {
    assert.deepEqual(schema.properties.harness.enum, ['claude-code', 'codex-cli', 'dsh-acp', null]);
  }
});

test('normalizeWorkerExecutionOptions defaults a dsh worker to the dsh-acp harness', () => {
  assert.deepEqual(normalizeWorkerExecutionOptions({ agent: 'dsh' }), {
    agent: 'dsh', harness: 'dsh-acp', workerProfile: 'implementation',
  });
  assert.deepEqual(normalizeWorkerExecutionOptions({ harness: 'dsh-acp' }), {
    agent: 'dsh', harness: 'dsh-acp', workerProfile: 'implementation',
  });
  assert.deepEqual(normalizeWorkerExecutionOptions({ agent: 'dsh', harness: 'dsh-acp', worker_profile: 'review' }), {
    agent: 'dsh', harness: 'dsh-acp', workerProfile: 'review',
  });
  assert.deepEqual(normalizeWorkerExecutionOptions({ agent: 'dsh', worker_profile: 'legacy' }), {
    agent: 'dsh', harness: 'dsh-acp', workerProfile: 'legacy',
  });
});

test('claude and codex worker options are unchanged, and dsh fails closed on a mismatched harness', () => {
  assert.deepEqual(normalizeWorkerExecutionOptions({}), {
    agent: 'claude', harness: 'claude-code', workerProfile: 'implementation',
  });
  assert.deepEqual(normalizeWorkerExecutionOptions({ agent: 'claude' }), {
    agent: 'claude', harness: 'claude-code', workerProfile: 'implementation',
  });
  assert.deepEqual(normalizeWorkerExecutionOptions({ agent: 'codex' }), {
    agent: 'codex', harness: 'codex-cli', workerProfile: 'implementation',
  });
  assert.deepEqual(normalizeWorkerExecutionOptions({ harness: 'codex-cli' }), {
    agent: 'codex', harness: 'codex-cli', workerProfile: 'implementation',
  });
  // A dsh agent with a claude/codex harness (or the reverse) is still a conflict, not a dsh worker.
  assert.throws(
    () => normalizeWorkerExecutionOptions({ agent: 'dsh', harness: 'claude-code' }),
    (error) => JSON.parse(error.message).error === 'harness_conflict',
  );
  assert.throws(
    () => normalizeWorkerExecutionOptions({ agent: 'claude', harness: 'dsh-acp' }),
    (error) => JSON.parse(error.message).error === 'harness_conflict',
  );
  assert.throws(
    () => normalizeWorkerExecutionOptions({ agent: 'gemini' }),
    (error) => JSON.parse(error.message).error === 'agent_invalid',
  );
  assert.throws(
    () => normalizeWorkerExecutionOptions({ harness: 'gemini-cli' }),
    (error) => JSON.parse(error.message).error === 'harness_invalid',
  );
});

// ---------------------------------------------------------------------------------------------
// The delegate schema's opt-in browser parameters, and their daemon-side passthrough.
// ---------------------------------------------------------------------------------------------

test('the delegate schema accepts browser (boolean) and browser_origins (array of strings, max 16)', () => {
  const tool = toolByName(DELEGATE);
  assert.ok(tool, `${DELEGATE} must be registered`);
  const props = tool.inputSchema.properties;
  assert.equal(props.browser.type, 'boolean');
  assert.equal(
    props.browser.description,
    "Give the worker the owner's Chrome (ctm-chrome) under a grant derived from yours. Default false.",
  );
  assert.equal(props.browser_origins.type, 'array');
  assert.deepEqual(props.browser_origins.items, { type: 'string' });
  assert.equal(props.browser_origins.maxItems, 16);
  assert.equal(
    props.browser_origins.description,
    'Origins the worker may act on; must be within your own grant. Default: all of yours.',
  );
});

test('neither new parameter is required, and the required list is unchanged', () => {
  const tool = toolByName(DELEGATE);
  assert.deepEqual(tool.inputSchema.required, ['brief_path', 'cwd']);
  assert.ok(!tool.inputSchema.required.includes('browser'));
  assert.ok(!tool.inputSchema.required.includes('browser_origins'));
});

test('the pre-existing delegate parameters keep their exact shapes (prompt diet unchanged)', () => {
  const tool = toolByName(DELEGATE);
  const props = tool.inputSchema.properties;
  // Spot-check the adjacent fields, so a careless rewrite of the object literal is caught.
  assert.equal(props.brief_path.type, 'string');
  assert.equal(props.cwd.type, 'string');
  assert.deepEqual(props.mcp_servers.items, { type: 'string' });
  assert.equal(props.inherit_user_settings.type, 'boolean');
  assert.deepEqual(props.agent.enum, ['claude', 'codex', 'dsh']);
  assert.deepEqual(props.worker_profile.enum, ['legacy', 'implementation', 'review']);
});

test('the daemon forwards browser / browser_origins into the CTM delegate body (source-level parity check)', () => {
  // The handler is a large `executeTool` switch that needs a live brain, CTM client and route
  // listing to drive end-to-end; this parity check asserts the two fields are forwarded from the
  // tool args into the body the client POSTs, the same way mcp_servers / inherit_user_settings are.
  const file = path.join(__dirname, '..', 'mcp-server', 'parts', '02-build-degraded.js');
  const source = fs.readFileSync(file, 'utf8');
  assert.match(source, /\.\.\.\(args\.browser === true \? \{ browser: true \} : \{\}\)/, 'browser is forwarded only when true');
  assert.match(source, /args\.browser_origins\.length \? \{ browser_origins: args\.browser_origins \}/, 'browser_origins is forwarded when non-empty');
});
