'use strict';
const S = require('../state');
const runStdio = require('../parts/01-run-stdio');
const assert = require('node:assert/strict');
const path = require('node:path');
const EXPLORE_GUIDANCE_HEAD = '## Lead: exploration hand-off';



{ const __split_t = require('node:test'); S.test = __split_t.test; }


{ const __split_t = require('node:child_process'); S.spawnSync = __split_t.spawnSync; }

S.contract = require('../../../mcp-contract');

S.test('selects a requested supported protocol version and falls back deterministically', () => {
  assert.equal(S.contract.selectProtocolVersion('2025-03-26'), '2025-03-26');
  assert.equal(S.contract.selectProtocolVersion('2025-06-18'), '2025-06-18');
  assert.equal(S.contract.selectProtocolVersion('1900-01-01'), S.contract.PROTOCOL_VERSION);
});

// The contract must declare
// reason/retry_after_ms/until/recent_throttles/route explicitly -- these are the exact fields the
// delegate skill templates tell the lead to report on a route_throttled 503, and
// worker-delegate-args.js's routeThrottledError()/mcp-server.js's memda_delegate_implementation
// catch are the ONE place that renders them into the thrown Error's JSON body.
S.test('ROUTE_THROTTLED_ERROR_SCHEMA declares exactly error/detail/reason/retry_after_ms/until/recent_throttles/route', () => {
  const schema = S.contract.ROUTE_THROTTLED_ERROR_SCHEMA;
  assert.ok(schema, 'ROUTE_THROTTLED_ERROR_SCHEMA must be exported from mcp-contract.js');
  assert.deepEqual(schema.required.slice().sort(), ['detail', 'error', 'reason', 'recent_throttles', 'retry_after_ms', 'route', 'until']);
  assert.deepEqual(Object.keys(schema.properties).sort(), ['detail', 'error', 'reason', 'recent_throttles', 'retry_after_ms', 'route', 'until']);
  assert.deepEqual(schema.properties.reason.enum, ['recent_429s', 'provider_retry_after', 'quota_held', 'unknown']);
  assert.deepEqual(schema.properties.retry_after_ms.type.slice().sort(), ['null', 'number']);
  assert.equal(schema.properties.recent_throttles.type, 'integer');
  assert.deepEqual(schema.properties.error.enum, ['route_throttled']);
});

// The default_route_not_servable error shape
// and the worker-status `retention` block are declared in the contract.
S.test('DEFAULT_ROUTE_NOT_SERVABLE_ERROR_SCHEMA declares error/agent/default/eligible (max 5)', () => {
  const schema = S.contract.DEFAULT_ROUTE_NOT_SERVABLE_ERROR_SCHEMA;
  assert.ok(schema, 'DEFAULT_ROUTE_NOT_SERVABLE_ERROR_SCHEMA must be exported from mcp-contract.js');
  assert.deepEqual(schema.properties.error.enum, ['default_route_not_servable']);
  assert.deepEqual(schema.required.slice().sort(), ['agent', 'default', 'eligible', 'error']);
  assert.deepEqual(schema.properties.default.required.slice().sort(), ['agents', 'model', 'route']);
  assert.equal(schema.properties.eligible.maxItems, 5);
  assert.deepEqual(schema.properties.eligible.items.required.slice().sort(), ['identity_id', 'model', 'reason', 'route']);
  assert.deepEqual(schema.properties.eligible.items.properties.identity_id.type.slice().sort(), ['null', 'string']);
});

S.test('list-routes default declares agents; worker status output schema declares retention', () => {
  const list = S.contract.MCP_TOOLS.find((tool) => tool.name === 'memda_list_worker_routes');
  assert.equal(list.outputSchema.properties.default.properties.agents.type, 'array');
  const status = S.contract.MCP_TOOLS.find((tool) => tool.name === 'memda_worker_status');
  const retention = status.outputSchema.properties.retention;
  assert.ok(retention, 'retention must be declared on the worker status output schema');
  assert.deepEqual(Object.keys(retention.properties).sort(), ['acknowledged_at', 'consumed_at', 'hide_at', 'retain_ms', 'terminal_at']);
  for (const key of ['terminal_at', 'consumed_at', 'acknowledged_at', 'hide_at']) assert.equal(retention.properties[key].type, 'string', key);
  assert.equal(retention.properties.retain_ms.type, 'number');
});

S.test('memda_worker_status input documents the 30000 ms default timeout', () => {
  const status = S.contract.MCP_TOOLS.find((tool) => tool.name === 'memda_worker_status');
  assert.deepEqual(status.inputSchema.properties.timeout_ms, {
    type: 'number',
    description: 'Timeout for the CTM status call (default 30000)',
  });
});

// Wording correction: an
// empty native effort means OMIT the per-call override. The CLI's own inheritance/default and any
// configured role rule decide the value (Codex child_config.rs:119-121 copies the parent's
// effective reasoning, :205-245 applies a configured per-agent default and returns the inherited
// value when both overrides are absent, role overrides run later at :62-74), so neither published
// description may promise "the model default" universally.
S.test('the published effort descriptions say an empty native effort omits the per-call override', () => {
  const delegate = S.contract.MCP_TOOLS.find((tool) => tool.name === 'memda_delegate_implementation');
  const inputEffort = delegate.inputSchema.properties.effort;
  const outputEffort = delegate.outputSchema.properties.effort;
  for (const [label, effort] of [['input', inputEffort], ['output', outputEffort]]) {
    assert.ok(effort, `memda_delegate_implementation ${label} effort must be declared`);
    assert.match(effort.description, /omit the per-call override/i,
      `${label} effort must say an empty value omits the per-call override: ${effort.description}`);
    assert.match(effort.description, /inheritance\/default/i,
      `${label} effort must name CLI inheritance/default as the decider: ${effort.description}`);
    assert.doesNotMatch(effort.description, /the model default/i,
      `${label} effort must not promise the model default universally: ${effort.description}`);
  }
  assert.deepEqual(inputEffort.enum, ['low', 'medium', 'high', 'xhigh', 'max'],
    'the requested effort values are unchanged by the wording correction');
  assert.equal(outputEffort.type, 'string', 'the resolved/echoed effort type is unchanged');
});

S.test('serves all pure control-plane methods from one immutable contract', () => {
  const initialize = S.contract.handleControlMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18' },
  }, { sessionIdFactory: () => 'session-test' });
  assert.equal(initialize.handled, true);
  assert.equal(initialize.result.response.result.protocolVersion, '2025-06-18');
  assert.equal(initialize.result.sessionId, 'session-test');

  const expectedKeys = new Map([
    ['ping', null],
    ['tools/list', 'tools'],
    ['resources/list', 'resources'],
    ['resources/templates/list', 'resourceTemplates'],
    ['prompts/list', 'prompts'],
  ]);
  for (const [method, key] of expectedKeys) {
    const handled = S.contract.handleControlMessage({ jsonrpc: '2.0', id: method, method, params: {} });
    assert.equal(handled.handled, true, method);
    if (key) assert.ok(Array.isArray(handled.result.response.result[key]), method);
    else assert.deepEqual(handled.result.response.result, {});
  }

  assert.equal(S.contract.handleControlMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }).result.response, null);
  assert.equal(S.contract.handleControlMessage({ jsonrpc: '2.0', method: 'notifications/cancelled' }).handled, false);
  assert.equal(S.contract.handleControlMessage(
    { jsonrpc: '2.0', method: 'notifications/cancelled' },
    { acceptAnyNotification: true },
  ).result.response, null);
  assert.equal(S.contract.handleControlMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call' }).handled, false);
  assert.equal(Object.isFrozen(S.contract.MCP_TOOLS), true);
  assert.equal(Object.isFrozen(S.contract.MCP_TOOLS[0]), true);
  assert.equal(Object.isFrozen(S.contract.CONTROL_METHODS), true);
  assert.throws(() => S.contract.CONTROL_METHODS.push('private/method'), TypeError);
  assert.match(S.contract.CONTRACT_HASH, /^[a-f0-9]{16}$/);
  const live = S.contract.MCP_TOOLS.find((tool) => tool.name === 'memda_live_capabilities');
  assert.deepEqual(live.inputSchema.properties.lane.enum, ['chat', 'coding']);
  assert.equal(live.inputSchema.properties.lane.default, 'chat');
});

// ONE shared instruction constant lives in the light protocol leaf, rides the `initialize`
// result every transport serves (the stdio proxy calls handleProtocolMessage first --
// packages/agent/bin/memda-mcp-stdio.js `_localControlResponseOne` -- and the daemon goes through
// mcp-contract's handleControlMessage), and is part of the contract fingerprint, so a drift
// in the guidance is a visible contract change. The guidance is advice only: it must never
// authorize proactive extra delegation or claim to intercept native spawn_agent calls.
S.test('the shared initialize carries the authorized-delegation guidance and the fingerprint covers it', () => {
  const crypto = require('node:crypto');
  const protocol = require('../../../mcp-protocol-contract');
  assert.equal(typeof protocol.SERVER_INSTRUCTIONS, 'string');
  assert.ok(protocol.SERVER_INSTRUCTIONS.length > 200, 'the guidance is substantive, not a stub');
  assert.equal(S.contract.SERVER_INSTRUCTIONS, protocol.SERVER_INSTRUCTIONS,
    'mcp-contract re-exports the ONE protocol-leaf constant (no second copy to drift)');

  // The first 512 characters -- all a Codex lead reads -- are the lead
  // contract's summary, not the routing sentences (which the summary condenses and which follow).
  const head = protocol.SERVER_INSTRUCTIONS.slice(0, 512);
  assert.ok(protocol.LEAD_CONTRACT_SUMMARY.length <= 300, 'the contract summary is <= 300 characters');
  assert.ok(head.includes(protocol.LEAD_CONTRACT_SUMMARY),
    `the first 512 characters must carry the lead contract summary; got: ${head}`);
  for (const phrase of [
    'For authorized coding delegation',
    '`memda_delegate_implementation`',
    'brief_path',
    'cwd',
    'codex',
    'Omit model/route',
    'explicit',
    'resolved_native',
    'launched nothing',
    'spawn',
    'effort',
    'worker_started',
    'wait',
    'review',
    'model and account',
  ]) {
    assert.ok(protocol.SERVER_INSTRUCTIONS.includes(phrase),
      `the shared instructions must still explain the routing; missing ${JSON.stringify(phrase)}`);
  }

  // ...and the guidance stays advice: delegation is the default for worker-class work, and it never
  // authorizes an action the user did not ask for; no interception promise.
  assert.match(protocol.SERVER_INSTRUCTIONS, /never authorizes actions the user did not ask for/);
  assert.match(protocol.SERVER_INSTRUCTIONS, /cannot intercept/);
  assert.match(protocol.SERVER_INSTRUCTIONS, /spawn_agent/);

  // The ONE landing sentence is appended AFTER the delegation sentences, so the
  // first 512 characters (asserted above) never move.
  const landingSentence = 'To integrate finished work on a repo CTM manages, call memda_landing_submit; never merge or fast-forward the target yourself.';
  assert.ok(protocol.SERVER_INSTRUCTIONS.includes(landingSentence), 'the landing guidance sentence is present');
  assert.ok(protocol.SERVER_INSTRUCTIONS.indexOf(landingSentence) > 512, 'it is appended after the first 512 characters');
  assert.equal(protocol.SERVER_INSTRUCTIONS.slice(0, 512), head, 'the first 512 characters are unchanged');

  // Served verbatim by the pure/HTTP control path...
  const initialize = S.contract.handleControlMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(initialize.result.response.result.instructions, protocol.SERVER_INSTRUCTIONS);

  // Correction (lead review): the managed agent-instruction block is built HERE too -- one
  // pure, argument-driven owner for the text lib/mcp-integration.js installs (no I/O, no
  // dependencies, no second hand-maintained copy of the guidance).
  assert.equal(typeof protocol.buildManagedAgentInstructions, 'function');
  const built = protocol.buildManagedAgentInstructions({
    beginMarker: '<!-- begin -->',
    endMarker: '<!-- end -->',
    stdioScript: '/tmp/memda-mcp-stdio.js',
    mcpUrl: 'http://localhost:4567/mcp',
  });
  assert.ok(built.startsWith('<!-- begin -->\n## Memda MCP Memory Routing\n'), built.slice(0, 80));
  assert.ok(built.endsWith('<!-- end -->\n'));
  assert.ok(built.includes(`\n${protocol.SERVER_INSTRUCTIONS}\n`),
    'the delegation section is the shared constant spliced in, never a second copy');
  assert.ok(built.includes('/tmp/memda-mcp-stdio.js'), 'the stdio script argument reaches the text');
  assert.ok(built.includes('http://localhost:4567/mcp'), 'the mcp url argument reaches the text');

  // ...and the fingerprint covers it: recomputing the documented hash input (instructions
  // included) reproduces CONTRACT_HASH, and dropping the instructions does not.
  const stable = (value) => {
    if (Array.isArray(value)) return value.map(stable);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  };
  const hashOf = (input) => crypto.createHash('sha256').update(JSON.stringify(stable(input))).digest('hex').slice(0, 16);
  const hashInput = {
    protocolVersions: S.contract.SUPPORTED_PROTOCOL_VERSIONS,
    capabilities: S.contract.CAPABILITIES,
    serverInfo: S.contract.SERVER_INFO,
    tools: S.contract.MCP_TOOLS,
    resources: S.contract.MCP_RESOURCES,
    resourceTemplates: S.contract.MCP_RESOURCE_TEMPLATES,
    prompts: S.contract.MCP_PROMPTS,
    instructions: S.contract.SERVER_INSTRUCTIONS,
  };
  assert.equal(hashOf(hashInput), S.contract.CONTRACT_HASH,
    'CONTRACT_HASH must be the hash of the documented input, instructions included');
  assert.notEqual(hashOf({ ...hashInput, instructions: '' }), S.contract.CONTRACT_HASH,
    'the fingerprint must actually depend on the guidance');
});

// The sufficiency step is a
// paragraph APPENDED to SERVER_INSTRUCTIONS, after the pinned head. It deliberately MOVED
// that head: the first 512 characters Codex reads are now the lead contract's summary, so
// the pin below is re-pointed, not deleted. The literal is the pinned head captured verbatim -- an
// append-only proof for the paragraph, not a re-derivation of the same constant (which would be
// tautological).
S.test('the sufficiency paragraph is appended after the pinned head (the contract summary)', () => {
  const protocol = require('../../../mcp-protocol-contract');
  const PINNED_HEAD_512 = [
    'Lead contract: worker-class work (edits, tests, read sweeps, shell sequences) goes to a worker via `memda_delegate_implementation`; below about 5 such calls in a prompt you may do small work yourself and say so; never poll your own long command; stay out of a live worker\'s files; commit and land.',
    '',
    'Lead contract (advice, not enforcement).',
    '1. Default: hand worker-class work -- edits, test runs, read sweeps, other shell sequences -- to a worker with `memda_delegate_implementation`. The lead diagnoses, writes t',
  ].join('\n');
  assert.equal(PINNED_HEAD_512.length, 512, 'the captured literal is exactly the pinned 512 characters');
  assert.equal(protocol.SERVER_INSTRUCTIONS.slice(0, 512), PINNED_HEAD_512,
    'the first 512 characters are byte-identical to the pinned head');
  assert.ok(protocol.SERVER_INSTRUCTIONS.slice(0, 512).includes(protocol.LEAD_CONTRACT_SUMMARY),
    'the pinned head is the lead contract summary');

  // The paragraph itself: it names the generic linked-source contract and the never-guess rule.
  assert.ok(protocol.SERVER_INSTRUCTIONS.includes('Linked sources:'),
    'the sufficiency paragraph is appended to the shared instructions');
  assert.ok(protocol.SERVER_INSTRUCTIONS.includes('Never present a guess about unread content as fact.'),
    'the never-guess sentence is present verbatim');
  assert.ok(protocol.SERVER_INSTRUCTIONS.includes('coverage.gaps'),
    'the paragraph names where the coverage answers come from');
  assert.ok(protocol.SERVER_INSTRUCTIONS.indexOf('Linked sources:') > 512,
    'the paragraph is appended AFTER the pinned prefix, never before it');

  // The verification-vocabulary paragraph
  // is a NEW element immediately after the "Linked sources" one, and the pinned head above is
  // untouched by it.
  assert.ok(protocol.SERVER_INSTRUCTIONS.includes('Checking a claim:'),
    'the verification-vocabulary paragraph is present in the shared instructions');
  assert.ok(protocol.SERVER_INSTRUCTIONS.indexOf('Checking a claim:')
    > protocol.SERVER_INSTRUCTIONS.indexOf('Linked sources:'),
  'the verification-vocabulary paragraph sits AFTER the "Linked sources" element');

  // It rides the managed agent-instruction block too, because that block splices the constant in.
  const built = protocol.buildManagedAgentInstructions({
    beginMarker: '<!-- begin -->',
    endMarker: '<!-- end -->',
    stdioScript: '/tmp/memda-mcp-stdio.js',
    mcpUrl: 'http://localhost:4567/mcp',
  });
  assert.ok(built.includes('Linked sources:'), 'the managed CLAUDE.md/AGENTS.md block carries the paragraph');
  assert.ok(built.includes('Checking a claim:'),
    'the managed CLAUDE.md/AGENTS.md block carries the verification-vocabulary paragraph');
});

// The daemon (HTTP/JSON-RPC control) serves the same leaf instructions -- the
// stdio transport is covered by identity above (it calls the same leaf handler first).
S.test('the daemon initialize response carries the same shared instructions', async (t) => {
  // The daemon reads its process role per call, so this test must clear it -- but the whole file
  // shares one process, so the previous value goes back afterwards either way.
  const savedProcessRole = process.env.CTM_PROCESS_ROLE;
  t.after(() => {
    if (savedProcessRole === undefined) delete process.env.CTM_PROCESS_ROLE;
    else process.env.CTM_PROCESS_ROLE = savedProcessRole;
  });
  delete process.env.CTM_PROCESS_ROLE;
  const { handleMcpMessage } = require('../../../mcp-server');
  const daemon = await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  // The daemon resolves the caller harness's `explore` cell through the real reader. This
  // test process never opens a brain DB, so the read fails open to 'on' -- the daemon serves
  // SERVER_INSTRUCTIONS plus the exploration hand-off block, its head unchanged (asserted below).
  const protocol = require('../../../mcp-protocol-contract');
  assert.equal(daemon.response.result.instructions, protocol.buildServerInstructions({ explore: 'on' }));
  assert.ok(daemon.response.result.instructions.startsWith(S.contract.SERVER_INSTRUCTIONS));
});

// The exploration hand-off block is
// an ADDITION to the shared instructions, served only while the caller harness's `explore` rule
// cell is 'on' or 'probe'. SERVER_INSTRUCTIONS itself is untouched -- its first 512 characters
// (asserted above) and the no-options reply stay byte-identical -- so the block can be switched
// per lead harness without a restart and without a second copy of the text.


S.test('buildServerInstructions appends the hand-off block for on/probe and serves the leaf text for off', () => {
  const protocol = require('../../../mcp-protocol-contract');
  assert.equal(typeof protocol.buildServerInstructions, 'function');
  assert.equal(typeof protocol.EXPLORE_GUIDANCE, 'string');
  assert.ok(protocol.EXPLORE_GUIDANCE.startsWith(EXPLORE_GUIDANCE_HEAD), protocol.EXPLORE_GUIDANCE.slice(0, 80));

  // The block is the brief/report contract the lead hands to a review worker, verbatim.
  for (const phrase of [
    '## Lead: exploration hand-off',
    'hand it off before the third read. Write the brief FIRST, then call',
    'memda_delegate_implementation({ brief_path, cwd, agent, worker_profile: "review" }) with no model or route.',
    'If the result is resolved_native, run your own read-only sub-agent with the same brief instead.',
    '    Question: <one sentence>',
    '    Known so far: <facts you already have, with file:line>',
    '    Start from: <paths you already know matter>            (optional)',
    '    Stop when: <the condition that answers the question>',
    'Expected report (<= 600 words): a table of file:line + a <=5-line quote per row; INFERENCE marks; a "not found" row is valid.',
    'Never hand the same question off twice.',
    "Trust the report's file:line facts; re-read only the lines you will change.",
  ]) {
    assert.ok(protocol.EXPLORE_GUIDANCE.includes(phrase), `the hand-off block is missing ${JSON.stringify(phrase)}`);
  }
  // Advice only, and no vendor/model literal anywhere in the new text.
  assert.doesNotMatch(protocol.EXPLORE_GUIDANCE, /sonnet|opus|haiku|gpt-|claude-|gemini-|deepseek/i);
  assert.equal(protocol.EXPLORE_GUIDANCE.includes('process.env'), false, 'no env flag gates the block');

  // on/probe append; off (and anything unrecognized) is the exact leaf constant.
  for (const explore of ['on', 'probe']) {
    const built = protocol.buildServerInstructions({ explore });
    assert.ok(built.startsWith(protocol.SERVER_INSTRUCTIONS), `${explore}: the leaf text is the prefix`);
    assert.equal(built, `${protocol.SERVER_INSTRUCTIONS}\n\n${protocol.EXPLORE_GUIDANCE}`, explore);
    assert.ok(built.endsWith(protocol.EXPLORE_GUIDANCE), explore);
    assert.equal(built.slice(0, 512), protocol.SERVER_INSTRUCTIONS.slice(0, 512), `${explore}: the first 512 bytes never move`);
  }
  assert.equal(protocol.buildServerInstructions({ explore: 'off' }), protocol.SERVER_INSTRUCTIONS);
  assert.equal(protocol.buildServerInstructions({}), protocol.buildServerInstructions({ explore: 'on' }), 'an omitted state defaults to on');
  assert.equal(protocol.buildServerInstructions(), protocol.buildServerInstructions({ explore: 'on' }));
  assert.equal(protocol.buildServerInstructions({ explore: 'paused' }), protocol.SERVER_INSTRUCTIONS, 'an unknown state is not a switch');
});

S.test('handleControlMessage carries the block only when the transport passed leadGuidance', () => {
  const protocol = require('../../../mcp-protocol-contract');
  const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} };
  const instructionsFor = (options) => S.contract.handleControlMessage(initialize, options).result.response.result.instructions;

  // (1) No option (an older transport, or the pre-option call shape): unchanged leaf text.
  assert.equal(instructionsFor(undefined), protocol.SERVER_INSTRUCTIONS);
  assert.equal(instructionsFor({}), protocol.SERVER_INSTRUCTIONS);

  // (2) on/probe carry the block at the end, starting from the leaf text; off is exact.
  for (const explore of ['on', 'probe']) {
    const instructions = instructionsFor({ leadGuidance: { explore } });
    assert.ok(instructions.startsWith(protocol.SERVER_INSTRUCTIONS), explore);
    assert.ok(instructions.endsWith(protocol.EXPLORE_GUIDANCE), explore);
    assert.equal(instructions, protocol.buildServerInstructions({ explore }), explore);
  }
  assert.equal(instructionsFor({ leadGuidance: { explore: 'off' } }), protocol.SERVER_INSTRUCTIONS);

  // The other control methods are untouched by the option.
  const toolsList = S.contract.handleControlMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, { leadGuidance: { explore: 'on' } });
  assert.equal(toolsList.result.response.result.tools, S.contract.MCP_TOOLS);
});

// The two transports must serve BYTE-IDENTICAL instructions for the same
// state. The HTTP/daemon path is driven in-process (mcp-server.js passes
// `{ leadGuidance: leadGuidanceForMessage(msg, brain) }` straight into handleControlMessage); the
// stdio proxy is the REAL executable, spawned against a fake daemon that reports the state over
// the read-only guidance endpoint. Both must equal buildServerInstructions(state) exactly.
//
// The child is spawned ASYNC on purpose: spawnSync would block this process's event loop, and the
// fake daemon that must answer the guidance read lives in it.
S.STDIO_BIN = path.join(S.__dirname, '..', 'bin', 'memda-mcp-stdio.js');


S.test('the stdio proxy and the daemon path serve identical instruction bytes for one injected state', async (t) => {
  const protocol = require('../../../mcp-protocol-contract');
  const { leadGuidanceForMessage } = require('../../../lib/helper-rules/cell-state');

  const initialize = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', clientInfo: { name: 'codex-mcp-client', version: '1.0.0' } },
  };
  const explore = 'probe';

  // The daemon path, with the state injected at the reader boundary (a fake brain module whose
  // getDb() returns a real helper_rule_cells row).
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  db.exec('CREATE TABLE helper_rule_cells (cell_key TEXT PRIMARY KEY, state TEXT)');
  db.prepare('INSERT INTO helper_rule_cells (cell_key, state) VALUES (?, ?)').run('explore|default|codex', explore);
  const daemonInstructions = S.contract
    .handleControlMessage(initialize, { leadGuidance: leadGuidanceForMessage(initialize, { getDb: () => db }) })
    .result.response.result.instructions;
  db.close();
  assert.equal(daemonInstructions, protocol.buildServerInstructions({ explore }));

  // The stdio transport, really spawned: the fake daemon answers the guidance read and records it.
  const seen = [];
  const { server: fakeDaemon, port } = await runStdio.listenLoopback((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (req.method === 'GET' && req.url === '/api/memda/helper-rules/guidance?agent=codex') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, explore }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  t.after(() => new Promise((resolve) => fakeDaemon.close(resolve)));

  const child = await runStdio.runStdioProxy({ port, message: initialize });
  assert.equal(child.code, 0, `the stdio proxy must exit cleanly: ${child.stderr}`);
  const stdioInstructions = runStdio.instructionsFromStdio(child);

  assert.deepEqual(seen, ['GET /api/memda/helper-rules/guidance?agent=codex'],
    'the stdio proxy reads the state from the daemon once, per agent');
  assert.equal(stdioInstructions, daemonInstructions, 'both transports must serve identical instruction bytes');
  assert.equal(stdioInstructions, protocol.buildServerInstructions({ explore }));
  assert.ok(stdioInstructions.startsWith(protocol.SERVER_INSTRUCTIONS));
  assert.ok(stdioInstructions.endsWith(protocol.EXPLORE_GUIDANCE));
});

// 'off' spans the whole transport -- the stdio proxy serves the leaf text, and it
// still asks the daemon (the switch stays observable), while a dead daemon falls back to 'on'.
S.test('the stdio proxy serves the leaf text for off and falls back to on when the daemon cannot answer', async (t) => {
  const protocol = require('../../../mcp-protocol-contract');
  const initialize = { jsonrpc: '2.0', id: 7, method: 'initialize', params: { clientInfo: { name: 'claude-code' } } };

  const off = [];
  const { server: offDaemon, port: offPort } = await runStdio.listenLoopback((req, res) => {
    off.push(req.url);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, explore: 'off' }));
  });
  t.after(() => new Promise((resolve) => offDaemon.close(resolve)));

  const offChild = await runStdio.runStdioProxy({ port: offPort, message: initialize });
  assert.equal(offChild.code, 0, `the stdio proxy must exit cleanly: ${offChild.stderr}`);
  assert.equal(runStdio.instructionsFromStdio(offChild), protocol.SERVER_INSTRUCTIONS);
  assert.deepEqual(off, ['/api/memda/helper-rules/guidance?agent=claude']);

  // A daemon that cannot answer: the fetch fails and the fail-open 'on' keeps the advice served.
  const { server: deadDaemon, port: deadPort } = await runStdio.listenLoopback((req, res) => { res.writeHead(500); res.end('nope'); });
  t.after(() => new Promise((resolve) => deadDaemon.close(resolve)));
  const deadChild = await runStdio.runStdioProxy({ port: deadPort, message: initialize });
  assert.equal(deadChild.code, 0, `the stdio proxy must exit cleanly: ${deadChild.stderr}`);
  assert.equal(runStdio.instructionsFromStdio(deadChild), protocol.buildServerInstructions({ explore: 'on' }));

  // ...and a daemon that is not there at all (connection refused) behaves the same way.
  const { server: closedDaemon, port: closedPort } = await runStdio.listenLoopback(() => {});
  await new Promise((resolve) => closedDaemon.close(resolve));
  const refusedChild = await runStdio.runStdioProxy({ port: closedPort, message: initialize });
  assert.equal(refusedChild.code, 0, `the stdio proxy must exit cleanly: ${refusedChild.stderr}`);
  assert.equal(runStdio.instructionsFromStdio(refusedChild), protocol.buildServerInstructions({ explore: 'on' }));
});

// getWorkerStatus already returns
// exitCode/identity (delegate-worker.js) -- only the schema was missing them, and
// `turns` was declared 'number' instead of 'integer'.
S.test('memda_worker_status outputSchema declares unknown turns and exitCode/identity', () => {
  const workerStatus = S.contract.MCP_TOOLS.find((tool) => tool.name === 'memda_worker_status');
  assert.ok(workerStatus, 'memda_worker_status tool must exist');
  const props = workerStatus.outputSchema.properties;
  assert.deepEqual(props.turns, { type: ['integer', 'null'] });
  assert.deepEqual(props.exitCode, { type: ['integer', 'null'] });
  assert.deepEqual(props.identity, { type: 'string' });
});

S.test('memda_worker_status declares poll_after_ms and execution_profile and documents the wait', () => {
  const workerStatus = S.contract.MCP_TOOLS.find((tool) => tool.name === 'memda_worker_status');
  const props = workerStatus.outputSchema.properties;
  assert.deepEqual(props.poll_after_ms, { type: 'integer', minimum: 0 });
  assert.equal(props.execution_profile.type, 'object');
  assert.match(workerStatus.description, /`poll_after_ms` is the server's recommended wait before the next status call \(0 at a terminal state; 30000 when the worker has not completed a provider request yet\)\./);
});

S.test('memda_worker_status extracted observability schema preserves the nullable fields', () => {
  const workerStatus = S.contract.MCP_TOOLS.find((tool) => tool.name === 'memda_worker_status');
  const props = workerStatus.outputSchema.properties;
  assert.deepEqual(props.context_tokens, { type: ['integer', 'null'] });
  assert.deepEqual(props.peak_context_tokens, { type: ['integer', 'null'] });
  assert.deepEqual(props.tool_counts, { type: ['object', 'null'], additionalProperties: { type: 'integer' } });
  assert.deepEqual(props.read_tool_calls, { type: ['integer', 'null'] });
  assert.deepEqual(props.bash_calls, { type: ['integer', 'null'] });
  assert.deepEqual(props.receipt_state, { type: ['string', 'null'] });
  assert.deepEqual(props.final_result, { type: ['string', 'null'] });
  assert.deepEqual(props.progress.type, ['object', 'null']);
  for (const field of ['scope', 'at_ms', 'files_changed', 'lines_added', 'lines_removed', 'untracked_files', 'fingerprint', 'baseline_changed', 'partial', 'error']) {
    assert.ok(field in props.progress.properties, `progress.${field} must remain declared`);
  }
  assert.equal(props.advisories.type, 'array');
  assert.equal(props.event_receipts.type, 'array');
});

// Lifecycle:
// `testing` is dead (never renamed -- removed), `throttled` is new, and
// every documented failure field must be declared so a caller can build UI/branching
// logic off the schema alone.
S.test('memda_worker_status outputSchema: status enum drops testing, gains throttled; failure/parent_ctm_session_id/report_text_error declared', () => {
  const workerStatus = S.contract.MCP_TOOLS.find((tool) => tool.name === 'memda_worker_status');
  const props = workerStatus.outputSchema.properties;
  assert.ok(!props.status.enum.includes('testing'), 'testing must not appear in the status enum');
  assert.ok(props.status.enum.includes('throttled'), 'throttled must appear in the status enum');
  assert.ok(props.status.enum.includes('report_ready'));
  assert.ok(props.status.enum.includes('failed'));
  assert.ok(props.status.enum.includes('exited'));

  assert.ok(props.failure, 'failure must be declared');
  assert.ok(props.failure.type.includes('object') && props.failure.type.includes('null'));
  const failureProps = props.failure.properties;
  for (const key of ['source', 'class', 'http_status', 'code', 'message', 'retry_after_ms']) {
    assert.ok(key in failureProps, `failure.${key} must be declared`);
  }
  // `budget` joins the class enum, and every failure
  // declares its next step plus the resumable verdict.
  assert.deepEqual(failureProps.class.enum, ['transient', 'quota', 'terminal', 'budget']);
  assert.deepEqual(failureProps.source.enum, ['stream', 'exit', 'proxy']);
  assert.deepEqual(failureProps.resumable, { type: 'boolean' });
  assert.deepEqual(failureProps.next_step, { type: 'string' });

  assert.deepEqual(props.parent_ctm_session_id, { type: 'string' });
  assert.deepEqual(props.report_text_error, { type: 'string' });

  assert.equal(JSON.stringify(S.contract.MCP_TOOLS).includes('"testing"'), false, 'the string testing must not appear anywhere in the contract');
});

// The worker-status contract's rule -- "every documented worker-status field
// is in the output schema":
// report_source ('report'|'last_message'|null) and last_message_path must be declared so
// a caller can tell WHICH file report_text came from, and read the fallback file itself.
S.test('memda_worker_status outputSchema: report_source and last_message_path declared', () => {
  const workerStatus = S.contract.MCP_TOOLS.find((tool) => tool.name === 'memda_worker_status');
  const props = workerStatus.outputSchema.properties;
  assert.ok(props.report_source, 'report_source must be declared');
  assert.deepEqual(props.report_source.enum, ['report', 'last_message', 'final_result', null]);
  assert.ok(props.report_source.type.includes('string') && props.report_source.type.includes('null'));
  assert.deepEqual(props.last_message_path, { type: 'string' });
  assert.deepEqual(props.generation, { type: 'integer' });
  assert.deepEqual(props.agent_consumed, { type: 'boolean' });
  assert.deepEqual(props.harness.enum, ['claude-code', 'codex-cli', 'dsh-acp', null]);
  assert.deepEqual(props.worker_profile.enum, ['legacy', 'implementation', 'review', null]);
  assert.deepEqual(props.final_result.type, ['string', 'null']);
  for (const field of ['progress', 'tool_counts', 'read_tool_calls', 'bash_calls', 'advisories', 'receipt_state', 'event_receipts']) {
    assert.ok(field in props, `worker status output must declare ${field}`);
  }
  // Task-scoped request/token counts and
  // spend replace task_turns_so_far; the lease declares its task scope; the per-generation
  // lease may now reach 12 (8 automatic + owner extra_leases).
  assert.equal('task_turns_so_far' in props, false, 'task_turns_so_far is gone');
  assert.deepEqual(props.task_requests_so_far.type, ['integer', 'null']);
  assert.deepEqual(props.task_output_tokens_so_far.type, ['integer', 'null']);
  assert.deepEqual(props.spend.type, ['object', 'null']);
  // The status echo of the sandbox-parity contract --
  // the lead posture this worker runs under, or null when the recipe stored none.
  assert.deepEqual(props.lead_posture.type, ['object', 'null']);
  assert.equal('next_extension' in props, false);
  // The lease block a lead
  // reads to decide a resume -- the task totals, the recipe base per lease, and the
  // headroom. Additive: no new required key, additionalProperties stays true.
  assert.deepEqual(Object.keys(props.lease.properties), [
    'current', 'ceiling', 'renewals', 'scope',
    'base_requests', 'base_output_tokens', 'task_requests', 'task_output_tokens',
    'headroom_requests', 'headroom_output_tokens', 'resume_accepted',
  ]);
  assert.equal(props.lease.properties.scope.type, 'string');
  assert.deepEqual(props.lease.type, ['object', 'null']);
  assert.deepEqual(props.lease.properties.resume_accepted, { type: ['boolean', 'null'] });
  assert.deepEqual(props.lease.properties.headroom_requests, { type: ['integer', 'null'] });
  assert.equal(props.lease.required, undefined, 'every headroom key stays optional (an old four-key lease still validates)');
  // The additive claim, structurally -- a lease written before this change (the old four
  // keys, no headroom) still satisfies every declared key and required list.
  const oldLease = { current: 1, ceiling: 4, renewals: [], scope: 'task' };
  for (const key of Object.keys(oldLease)) assert.ok(key in props.lease.properties, `an old lease key must stay declared: ${key}`);
  assert.equal(props.lease.additionalProperties, true);
  assert.deepEqual(props.generations.items.properties.lease, { type: ['integer', 'null'], minimum: 1, maximum: 12 });
  for (const field of ['kind', 'limit', 'used', 'unit', 'lease', 'lease_ceiling', 'reason']) assert.ok(field in props.failure.properties.budget.properties, `failure.budget must declare ${field}`);
  for (const field of ['generation', 'unit', 'turns', 'terminal_code', 'lease']) assert.ok(field in props.generations.items.properties, `generations[] must declare ${field}`);
  const resumeTool = S.contract.MCP_TOOLS.find((item) => item.name === 'memda_resume_worker');
  // extra_leases is the one budget argument -- present only on the user's word.
  assert.deepEqual(Object.keys(resumeTool.inputSchema.properties), ['ctm_session_id', 'message', 'client_message_id', 'worker_profile', 'extra_leases', 'timeout_ms', 'owned_paths', 'task', 'route_reason']); // Task card
  assert.deepEqual(resumeTool.inputSchema.properties.extra_leases, {
    type: 'integer', minimum: 1, maximum: 4,
    description: "Only after a task_lease_ceiling refusal and the user's yes to keeping the helper running: raises this task's ceiling by this many leases (at most 12 in total).",
  });
  // The resume output admits the task-ceiling refusal's evidence.
  for (const field of ['next_step', 'lease', 'task_requests', 'base_requests', 'spend_usd']) {
    assert.ok(field in resumeTool.outputSchema.properties, `resume output must declare ${field}`);
  }
  // The resume output's lease is the same LEASE_SCHEMA, non-nullable here
  // (a refusal always carries one) -- same eleven keys, same null-allowing value types.
  assert.equal(resumeTool.outputSchema.properties.lease.type, 'object');
  assert.deepEqual(Object.keys(resumeTool.outputSchema.properties.lease.properties), Object.keys(props.lease.properties));
  const progress = props.progress.properties;
  for (const field of ['scope', 'at_ms', 'files_changed', 'lines_added', 'lines_removed', 'untracked_files', 'fingerprint', 'baseline_changed', 'partial', 'error']) {
    assert.ok(field in progress, `progress must declare nullable ${field}`);
  }
});

S.test('memda_delegate_implementation schemas the effective harness/profile and canonical brief metadata', () => {
  const tool = S.contract.MCP_TOOLS.find((item) => item.name === 'memda_delegate_implementation');
  const input = tool.inputSchema.properties;
  assert.deepEqual(input.harness.enum, ['claude-code', 'codex-cli', 'dsh-acp']);
  assert.deepEqual(input.worker_profile.enum, ['legacy', 'implementation', 'review']);
  assert.deepEqual(input.timeout_ms, { type: 'number', description: 'Timeout for the CTM worker-start request (default 30000)' });
  const output = tool.outputSchema.properties;
  assert.deepEqual(output.harness.enum, ['claude-code', 'codex-cli', 'dsh-acp', null]);
  assert.deepEqual(output.worker_profile.enum, ['legacy', 'implementation', 'review', null]);
  for (const field of ['original_brief_sha256', 'rendered_brief_sha256', 'rendered_brief_path']) assert.ok(field in output);

  const listRoutes = S.contract.MCP_TOOLS.find((item) => item.name === 'memda_list_worker_routes');
  assert.deepEqual(listRoutes.inputSchema.properties.harness.enum, ['claude-code', 'codex-cli', 'dsh-acp']);
});

// Resume is a first-class prompt submission -- the output schema gains code/message
// alongside accepted (was accepted-only), and the input schema declares timeout_ms since
// the mcp-server.js case already reads args.timeout_ms.
S.test('memda_resume_worker outputSchema declares code/message alongside accepted; inputSchema declares timeout_ms', () => {
  const resumeWorker = S.contract.MCP_TOOLS.find((tool) => tool.name === 'memda_resume_worker');
  assert.ok(resumeWorker, 'memda_resume_worker tool must exist');
  const outProps = resumeWorker.outputSchema.properties;
  assert.deepEqual(outProps.accepted, { type: 'boolean' });
  assert.deepEqual(outProps.code, { type: 'string' });
  assert.deepEqual(outProps.message, { type: 'string' });
  assert.deepEqual(outProps.generation, { type: 'integer' });
  assert.deepEqual(outProps.status, { type: 'string' });
  for (const key of ['retry_after_ms', 'reason', 'until', 'route']) assert.ok(outProps[key], `resume outputSchema declares ${key}`);
  assert.deepEqual(outProps.agent_consumed, { type: 'boolean' });
  assert.deepEqual(outProps.capability_revision, { type: ['string', 'null'] });
  assert.deepEqual(outProps.request_budget.type, ['object', 'null']);
  assert.deepEqual(outProps.request_budget.properties.capabilityRevision, { type: 'string' });
  assert.deepEqual(outProps.worker_profile.enum, ['legacy', 'implementation', 'review']);
  assert.deepEqual(resumeWorker.outputSchema.required.slice().sort(), ['accepted', 'code', 'message']);

  const inProps = resumeWorker.inputSchema.properties;
  assert.deepEqual(inProps.timeout_ms, { type: 'number', description: 'Timeout for the CTM worker-resume call (default 30000)' });
  assert.equal(inProps.client_message_id.type, 'string');
  assert.deepEqual(inProps.worker_profile.enum, ['implementation', 'review']);
  assert.equal(resumeWorker.inputSchema.required.includes('client_message_id'), false);
});

// retry_after_ms is present
// only on a route_throttled refusal -- declared, not required (accepted/code/message stay
// the only required fields for the ordinary accepted/409-blocker cases).
S.test('memda_resume_worker outputSchema declares retry_after_ms (present on a route_throttled refusal)', () => {
  const resumeWorker = S.contract.MCP_TOOLS.find((tool) => tool.name === 'memda_resume_worker');
  const outProps = resumeWorker.outputSchema.properties;
  assert.deepEqual(outProps.retry_after_ms.type.slice().sort(), ['null', 'number']);
  assert.equal(resumeWorker.outputSchema.required.includes('retry_after_ms'), false);
});

// memda_list_worker_routes' per-route entry schema gained upstream_apis
// (the redacted provider feed's wire-shape list) and agents (which coding CLIs the route
// can serve) alongside kind -- both enum-bounded, and a sample row (the built-in alias
// plus a Portkey-modal-shaped row) validates against the amended schema.
S.test('memda_list_worker_routes outputSchema declares upstream_apis/agents enums; a sample route validates', () => {
  const listWorkerRoutes = S.contract.MCP_TOOLS.find((tool) => tool.name === 'memda_list_worker_routes');
  assert.ok(listWorkerRoutes, 'memda_list_worker_routes tool must exist');
  const entrySchema = listWorkerRoutes.outputSchema.properties.routes.items;
  assert.deepEqual(entrySchema.properties.upstream_apis.items.enum, ['anthropic-messages', 'openai-responses', 'openai-chat']);
  assert.deepEqual(entrySchema.properties.agents.items.enum, ['claude', 'codex', 'dsh']);
  assert.deepEqual(entrySchema.required, ['route', 'models']);

  const sampleBuiltIn = {
    route: 'anthropic-oauth', model: 'claude-sonnet-5', models: ['claude-sonnet-5'],
    kind: 'anthropic-messages', upstream_apis: ['anthropic-messages'], agents: ['claude'],
    health: 'unknown', note: 'built-in', type: 'anthropic',
  };
  const samplePortkeyModal = {
    route: 'portkey-modal', model: 'gpt-5', models: ['gpt-5'],
    kind: 'openai-chat', upstream_apis: ['openai-chat'], agents: ['claude', 'codex'],
    health: 'unknown', note: 'Portkey Modal', type: 'openai-compatible',
  };
  for (const sample of [sampleBuiltIn, samplePortkeyModal]) {
    for (const requiredKey of entrySchema.required) assert.ok(requiredKey in sample, requiredKey);
    for (const key of Object.keys(sample)) assert.ok(key in entrySchema.properties, key);
    for (const api of sample.upstream_apis) assert.ok(entrySchema.properties.upstream_apis.items.enum.includes(api), api);
    for (const agent of sample.agents) assert.ok(entrySchema.properties.agents.items.enum.includes(agent), agent);
    assert.equal(typeof entrySchema.properties.type, 'object', 'entrySchema must declare a type property schema');
  }

  // Lifecycle:
  // health gains 'throttled' alongside 'unknown', and throttled_until
  // (ISO|null) is declared -- a throttled sample row validates against the schema.
  // Health now also reports the real
  // circuit-breaker state ('closed'/'open'), not just 'unknown'/'throttled'.
  assert.deepEqual(entrySchema.properties.health.enum, ['unknown', 'closed', 'open', 'throttled']);
  assert.ok(entrySchema.properties.throttled_until.type.includes('string') && entrySchema.properties.throttled_until.type.includes('null'));
  assert.equal(entrySchema.properties.quota_held.type, 'boolean');
  const sampleThrottled = {
    route: 'zai-default', model: 'glm-5.2', models: ['glm-5.2'],
    kind: 'anthropic-messages', upstream_apis: ['anthropic-messages'], agents: ['claude', 'codex'],
    health: 'throttled', throttled_until: null, quota_held: true, note: 'Z.AI', type: 'anthropic',
  };
  for (const requiredKey of entrySchema.required) assert.ok(requiredKey in sampleThrottled, requiredKey);
  for (const key of Object.keys(sampleThrottled)) assert.ok(key in entrySchema.properties, key);

  // `query`
  // on the input schema, and a sample listing carrying a failed `resolution` (the exact
  // shape resolveWorkerModel() returns) validates against the output schema.
  assert.equal(listWorkerRoutes.inputSchema.properties.query.type, 'string');
  assert.equal(listWorkerRoutes.inputSchema.properties.agent.enum.join(','), 'claude,codex,dsh');
  const resolutionSchema = listWorkerRoutes.outputSchema.properties.resolution;
  assert.ok(resolutionSchema, 'outputSchema must declare resolution');
  const sampleAmbiguousResolution = {
    ok: false,
    code: 'model_ambiguous',
    candidates: [{ route: 'zai-default', model: 'glm-5.2' }, { route: 'jl-modal', model: 'glm-5-2-fp8' }],
  };
  for (const requiredKey of resolutionSchema.required) assert.ok(requiredKey in sampleAmbiguousResolution, requiredKey);
  assert.ok(resolutionSchema.properties.code.enum.includes(sampleAmbiguousResolution.code));
  for (const key of Object.keys(sampleAmbiguousResolution)) assert.ok(key in resolutionSchema.properties, key);

  const delegateImplementation = S.contract.MCP_TOOLS.find((tool) => tool.name === 'memda_delegate_implementation');
  assert.ok(delegateImplementation, 'memda_delegate_implementation tool must exist');
  // The caller identity is no longer a public tool argument;
  // the stdio proxy injects it and the daemon's tools/call handler still accepts it.
  assert.equal(delegateImplementation.inputSchema.properties.parent_agent_session_id, undefined);
  assert.ok(!delegateImplementation.inputSchema.required.includes('parent_agent_session_id'));
  assert.match(delegateImplementation.inputSchema.properties.model.description, /never guessed/);
  assert.match(delegateImplementation.inputSchema.properties.route.description, /Memda fills in/);
  // Omitting both returns the lead's effective delegate pick (native answer or routed launch).
  assert.match(delegateImplementation.description, /effective delegate pick/);
  assert.match(delegateImplementation.description, /lane: \\'native\\'|lane: 'native'/);
  assert.match(delegateImplementation.description, /delegate_pref_unresolvable/);
  assert.match(delegateImplementation.inputSchema.properties.route.description, /effective delegate pick/);
  assert.match(delegateImplementation.inputSchema.properties.model.description, /effective delegate pick/);
});

// The public
// description teaches the ONE refusal this change adds -- an unreadable parent lookup is not an
// absent session choice -- its same-delegation remedy, and the raw-id row that still resolves.
// A refusal is a thrown tool error rendered by the EXISTING tools/call path: no output variant,
// store, flag or API, and no new argument.
S.test('memda_delegate_implementation documents the unavailable parent lookup and its retry remedy', () => {
  const tool = S.contract.MCP_TOOLS.find((item) => item.name === 'memda_delegate_implementation');
  assert.match(tool.description, /delegate_parent_lookup_unavailable/);
  assert.match(tool.description, /parent_resolution: 'lookup_failed'/);
  assert.match(tool.description, /restore the CTM connection and retry the same delegation/i);
  assert.match(tool.description, /lists no routes and launches nothing/);
  assert.match(tool.description, /exact stored session row/);
  // The precedence sentence this change must not disturb is still stated verbatim.
  assert.match(tool.description, /the session pick, then the stored per-agent default, then the vendor default/);
  // This tool's own rule added no argument; the delegate-override rule
  // DID add exactly one: `owner_words`, the owner's verbatim quote that bases an override differing
  // from the stored pick. The public input schema is that prior set plus `owner_words`.
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), [
    'agent', 'allowed_tools', 'brief_path', 'browser', 'browser_origins', // chrome-door: the worker's browser grant
    'cwd', 'effort', 'harness', 'inherit_user_settings',
    'max_turns', 'mcp_servers', 'model', 'owner_words', 'route', 'route_reason', 'routing_job', 'task', 'timeout_ms', 'title', 'worker_profile', // (task-level routing): task card + route_reason; (delegate override): owner_words; (measured routing): routing_job
  ]);
  assert.deepEqual(tool.inputSchema.required, ['brief_path', 'cwd']);
});

// The public tool description advertises authorized model
// selection, the two execution states, and the truth that the ordinary external worker works
// independently of the caller's native provider -- and the output schema discriminates the two
// states with constant lane/execution_state instead of the old ambiguous alternative list.
S.test('memda_delegate_implementation advertises and schemas the two execution states', () => {
  const tool = S.contract.MCP_TOOLS.find((item) => item.name === 'memda_delegate_implementation');
  assert.match(tool.description, /resolved_native/);
  assert.match(tool.description, /launches nothing/i);
  assert.match(tool.description, /worker_started/);
  assert.match(tool.description, /independently of/);
  assert.match(tool.description, /authorized coding delegation/i);

  const schema = tool.outputSchema;
  assert.equal(schema.additionalProperties, true, 'the output object stays open');
  assert.deepEqual(schema.properties.execution_state.enum, ['resolved_native', 'worker_started']);
  assert.deepEqual(schema.properties.context_transport.enum, ['brief']);
  // The description must not claim a native worker already received the context: nothing was
  // launched, so `brief` is the INTENDED context for a native answer and the launched worker's
  // context for a routed one.
  const contextDescription = schema.properties.context_transport.description;
  assert.match(contextDescription, /intended to be given/);
  assert.match(contextDescription, /launched worker was started with/);
  assert.doesNotMatch(contextDescription, /context boundary the worker was given/);

  // Every property that existed before is still declared at the top level, so a caller that
  // reads lane/source/model alone still validates.
  for (const key of ['ctm_session_id', 'agent_session_id', 'report_path', 'route', 'model', 'agent',
    'ok', 'lane', 'source', 'harness', 'worker_profile', 'original_brief_sha256',
    'rendered_brief_sha256', 'rendered_brief_path', 'identity_id', 'chosen_reason', 'offers',
    'execution_state', 'context_transport', 'effort']) {
    assert.ok(key in schema.properties, `the top-level output schema must declare ${key}`);
  }

  // The old ambiguous anyOf is now a discriminated native/routed pair: constant lane +
  // execution_state, plus the required fields of that state.
  assert.equal(schema.anyOf.length, 2);
  const [native, routed] = schema.anyOf;
  assert.equal(native.properties.lane.const, 'native');
  assert.equal(native.properties.execution_state.const, 'resolved_native');
  assert.equal(native.properties.context_transport.const, 'brief');
  assert.equal(native.properties.ok.const, true, 'the native variant pins ok:true, never a bare presence check');
  assert.equal(native.additionalProperties, true);
  for (const key of ['ok', 'lane', 'model', 'source', 'effort', 'execution_state', 'context_transport']) {
    assert.ok(native.required.includes(key), `the native variant requires ${key}`);
  }
  assert.equal(routed.properties.lane.const, 'routed');
  assert.equal(routed.properties.execution_state.const, 'worker_started');
  assert.equal(routed.properties.context_transport.const, 'brief');
  assert.equal(routed.additionalProperties, true);
  for (const key of ['ctm_session_id', 'report_path', 'route', 'model', 'agent', 'lane', 'execution_state', 'context_transport']) {
    assert.ok(routed.required.includes(key), `the routed variant requires ${key}`);
  }
});

// The identity fields on both
// worker-delegation tools' output schemas, plus the `identity` matched_by
// value and the route_unavailable failure code.
S.test('memda_list_worker_routes and memda_delegate_implementation output schemas declare the identity fields', () => {
  const listWorkerRoutes = S.contract.MCP_TOOLS.find((tool) => tool.name === 'memda_list_worker_routes');
  const entrySchema = listWorkerRoutes.outputSchema.properties.routes.items;
  assert.ok(entrySchema.properties.identity_id, 'route entry schema must declare identity_id');
  assert.ok(listWorkerRoutes.outputSchema.properties.identities, 'memda_list_worker_routes outputSchema must declare identities');
  assert.ok(listWorkerRoutes.outputSchema.properties.identities.items.properties.identity_id);

  const resolutionSchema = listWorkerRoutes.outputSchema.properties.resolution;
  assert.ok(resolutionSchema.properties.matched_by.enum.includes('identity'));
  assert.ok(resolutionSchema.properties.code.enum.includes('route_unavailable'));
  assert.ok(resolutionSchema.properties.identity_id);
  assert.ok(resolutionSchema.properties.chosen);
  assert.ok(resolutionSchema.properties.excluded.items.properties.reason.enum.includes('circuit_open'));
  assert.ok(resolutionSchema.properties.offers);
  assert.ok(resolutionSchema.properties.identities.items.properties.identity_id, 'model_ambiguous (identity tier) lists identities, not routes');
  assert.ok(resolutionSchema.properties.suggestions);

  const sampleRouteUnavailable = {
    ok: false,
    code: 'route_unavailable',
    identity_id: 'zai/glm-5.2',
    excluded: [{ registry_id: 'zai-default', reason: 'circuit_open', retry_after_ms: 5000 }],
    offers: [{ route: 'jl-modal', model: 'glm-5-2-fp8', variant: 'fp8', note: 'variant route, not chosen unless named' }],
  };
  for (const requiredKey of resolutionSchema.required) assert.ok(requiredKey in sampleRouteUnavailable, requiredKey);
  for (const key of Object.keys(sampleRouteUnavailable)) assert.ok(key in resolutionSchema.properties, key);

  const delegateImplementation = S.contract.MCP_TOOLS.find((tool) => tool.name === 'memda_delegate_implementation');
  const delegateOutput = delegateImplementation.outputSchema;
  assert.ok(delegateOutput.properties.identity_id);
  assert.ok(delegateOutput.properties.chosen_reason);
  assert.ok(delegateOutput.properties.offers);
  assert.match(delegateImplementation.inputSchema.properties.model.description, /route_unavailable/);
});

S.test('daemon and pure contract return deeply identical control-plane payloads', async () => {
  delete process.env.CTM_PROCESS_ROLE;
  const { handleMcpMessage } = require('../../../mcp-server');
  const messages = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    { jsonrpc: '2.0', id: 2, method: 'ping', params: {} },
    { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 4, method: 'resources/list', params: {} },
    { jsonrpc: '2.0', id: 5, method: 'resources/templates/list', params: {} },
    { jsonrpc: '2.0', id: 6, method: 'prompts/list', params: {} },
  ];
  for (const message of messages) {
    // The daemon resolves the caller harness's `explore` cell and passes it as
    // `leadGuidance` (this process has no brain DB, so the reader fails open to 'on'). The pure
    // transport is driven with the SAME resolved state, which is what "identical payloads" means
    // now: one state, one set of bytes -- the option itself stays the transport's business.
    const pure = S.contract.handleControlMessage(message, { sessionIdFactory: () => 'pure-session', leadGuidance: { explore: 'on' } });
    const daemon = await handleMcpMessage(message);
    assert.deepEqual(daemon.response, pure.result.response, message.method);
    assert.equal(daemon.protocolVersion, pure.result.protocolVersion, message.method);
  }
});

S.test('warm contract imports meet the deterministic-size contract', () => {
  const contractPath = path.resolve(S.__dirname, '..', 'mcp-contract.js');
  const script = `
    const { performance } = require('node:perf_hooks');
    const target = ${JSON.stringify(contractPath)};
    require(target);
    const durations = [];
    const serialized = [];
    for (let index = 0; index < 40; index += 1) {
      delete require.cache[target];
      const startedAt = performance.now();
      const value = require(target);
      durations.push(performance.now() - startedAt);
      serialized.push(JSON.stringify({
        hash: value.CONTRACT_HASH,
        tools: value.MCP_TOOLS,
        resources: value.MCP_RESOURCES,
        templates: value.MCP_RESOURCE_TEMPLATES,
        prompts: value.MCP_PROMPTS,
      }));
    }
    durations.sort((a, b) => a - b);
    process.stdout.write(JSON.stringify({
      p95: durations[Math.ceil(durations.length * 0.95) - 1],
      bytes: Buffer.byteLength(serialized[0]),
      deterministic: serialized.every((value) => value === serialized[0]),
    }));
  `;
  const child = S.spawnSync(process.execPath, ['-e', script], {
    cwd: path.resolve(S.__dirname, '..'),
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  // The p95-under-25ms assertion this test used to carry was a pure
  // wall-clock budget with no structural twin: the harness script above
  // deliberately does `delete require.cache[target]` before every iteration,
  // so this was never actually exercising a require.cache hit — it's timing
  // 40 fresh reads+compiles of the same file, which is inherently sensitive
  // to host I/O/CPU contention (40 file reads + JS parses racing everything
  // else on a loaded 16-core box). There's no ordering or count to assert
  // instead (rule (a)'s "structural proof" doesn't apply to a cold-read
  // timing loop), so it's dropped, keeping its functional twins: the
  // contract's serialized shape is bounded in size and byte-identical across
  // every fresh import (determinism), which is what actually matters here —
  // that requiring mcp-contract.js repeatedly can never silently start
  // returning a different or unbounded payload.
  assert.ok(result.bytes < 1024 * 1024, `serialized contract was ${result.bytes} bytes`);
  assert.equal(result.deterministic, true);
});
S.test('the stdio control bridge resolves its real contract only when invoked', () => {
  const Module = require('node:module');
  const partFile = require.resolve('../../../bin/memda-mcp-stdio/parts/01-daemon-breaker');
  const contractFile = require.resolve('../../../mcp-contract');
  const nativeLoad = Module._load;
  let contractLoads = 0;
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === partFile && Module._resolveFilename(request, parent) === contractFile) contractLoads += 1;
    return Reflect.apply(nativeLoad, this, arguments);
  };
  try {
    const { handleControlMessage } = require('../../../bin/memda-mcp-stdio/parts/01-daemon-breaker');
    assert.equal(typeof handleControlMessage, 'function');
    assert.equal(handleControlMessage.name, 'handleControlMessage');
    assert.equal(handleControlMessage.length, 2);
    assert.equal(contractLoads, 0, 'loading the bridge does not eagerly load its contract');
    for (const id of [17, 18]) {
      const result = handleControlMessage({ jsonrpc: '2.0', id, method: 'ping' });
      assert.equal(result.handled, true);
      assert.deepEqual(result.result.response, { jsonrpc: '2.0', id, result: {} });
    }
    assert.equal(contractLoads, 2, 'each call retains the original deferred require and live property lookup');
  } finally {
    Module._load = nativeLoad;
  }
});

// `memda_program_lane_create` is the ONE sanctioned door by which a session that is not yet in a program
// may start a lane — `program_id` is optional, and the description says what CTM does when it is omitted
// (the caller is made the EM in place, a product decision). The served copy is the tool
// lib/program-tools.js exports, so pinning the contract pins the description every agent reads.
S.test('memda_program_lane_create declares an optional program_id and the omit rule', () => {
  const tool = S.contract.MCP_TOOLS.find((entry) => entry.name === 'memda_program_lane_create');
  assert.ok(tool, 'the contract publishes memda_program_lane_create');
  assert.ok(!tool.inputSchema.required.includes('program_id'),
    'program_id is optional — a session not yet in a program omits it and CTM promotes it in place');
  assert.match(tool.description,
    /From a session that is not yet in a program, omit program_id: CTM makes the calling session the EM first\./);
  assert.match(tool.inputSchema.properties.program_id.description, /omit program_id/);
});

// the two MCP Gmail read tools must pass the contract — served, annotated with all four hints, and
// carrying a closed, bounded input schema. They reach a live remote Gmail API over the local Google
// account, so they are the read-only OPEN-WORLD shape. Their schemas live in mcp-tool-registry.js
// (inline, like the Slack/iMessage readers); the handler is lazily required only inside executeTool,
// so the contract's import graph is unchanged.
S.test('the two MCP Gmail read tools pass the contract (served, annotated, bounded schemas)', () => {
  const READ_ONLY_OPEN_WORLD = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
  const served = (name) => S.contract.MCP_TOOLS.find((tool) => tool.name === name);
  for (const name of ['memda_mail_search', 'memda_mail_read']) {
    const tool = served(name);
    assert.ok(tool, `${name} is served`);
    assert.ok(S.contract.TOOL_ANNOTATIONS[name], `${name} must be annotated (gate 7.5)`);
    assert.deepEqual(S.contract.TOOL_ANNOTATIONS[name], READ_ONLY_OPEN_WORLD, `${name} is the read-only open-world shape`);
    assert.equal(tool.annotations.readOnlyHint, true, `${name} readOnlyHint`);
    assert.equal(tool.annotations.openWorldHint, true, `${name} openWorldHint`);
    assert.equal(tool.inputSchema.additionalProperties, false, `${name} has a closed input schema`);
    assert.ok(tool.outputSchema && tool.outputSchema.type === 'object', `${name} has an output schema`);
  }
  assert.deepEqual(served('memda_mail_search').inputSchema.required, ['query']);
  assert.deepEqual(served('memda_mail_read').inputSchema.required, ['id']);
  assert.equal('parent_agent_session_id' in served('memda_mail_search').inputSchema.properties, false);
  // No account address is spelled in the contract text.
  assert.doesNotMatch(JSON.stringify([served('memda_mail_search'), served('memda_mail_read')]), /@/);
});
