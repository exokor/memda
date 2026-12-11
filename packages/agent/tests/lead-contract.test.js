'use strict';

// (the lead-delegation-default feature
// "Contract golden"/"Deny-list"): ONE lead contract, rendered verbatim
// into FIVE surfaces that used to contradict each other --
//   1. the MCP `initialize` instructions (SERVER_INSTRUCTIONS),           exposed to both harnesses
//   2. the managed `~/.claude/CLAUDE.md` block,                          (buildManagedAgentInstructions)
//   3. the managed `~/.codex/AGENTS.md` block,                           (the same builder + markers)
//   4. `delegate-worker/templates/claude/SKILL.md`,
//   5. `delegate-worker/templates/codex/SKILL.md`.
// This file is the golden: byte equality with `LEAD_CONTRACT` in all five, a deny-list of
// the sentences the contract replaced, and the summary inside the first 512 characters.
// The constants-file pin is proved by re-quoting N out of `packages/shared/lead-work-constants.json` -- a mutation
// pass re-renders the contract with a different N and asserts the text followed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

// Literal specifiers only (dynamic-require-lint, layout-literal-lint): every path is resolved from a
// relative require specifier, never joined from layout segments.
const CONTRACT_MODULE = require.resolve('../mcp-protocol-contract.js');
const CONSTANTS_PATH = require.resolve('@memda/shared/lead-work-constants.json');
const SKILL_TEMPLATES = {
  claude: require.resolve('../skills/_templates/delegate-worker/templates/claude/SKILL.md'),
  codex: require.resolve('../skills/_templates/delegate-worker/templates/codex/SKILL.md'),
};

const contract = require('../mcp-protocol-contract.js');
const { LEAD_CONTRACT, LEAD_CONTRACT_SUMMARY, LEAD_BREAK_EVEN_CALLS, SERVER_INSTRUCTIONS } = contract;

const skillTemplate = (agent) => fs.readFileSync(SKILL_TEMPLATES[agent], 'utf8');

/** The sentences the contract removed. None of the five surfaces may carry one again. */
const DENY_LIST = [
  'never authorizes spawning extra agents on your own initiative',
  'decide the step you will do yourself',
  'Run tests and gates yourself',
  'read it yourself once',
  'own and run the required aggregate checks',
];

/** The managed block both install targets receive. The markers are the real ones
 *  (packages/agent/lib/mcp-integration/init/01.js: instructionPath `.claude/CLAUDE.md` and `.codex/AGENTS.md`
 *  both feed the same `memdaAgentMemoryInstructions` -> `buildManagedAgentInstructions`). */
function managedBlock() {
  return contract.buildManagedAgentInstructions({
    beginMarker: '<!-- memda-memory-routing:start -->',
    endMarker: '<!-- memda-memory-routing:end -->',
    stdioScript: '/tmp/memda-mcp-stdio.js',
    mcpUrl: 'http://localhost:3457/mcp',
  });
}

/** Every surface the contract must appear in, keyed by the name the contract text uses. */
function surfaces() {
  return {
    'initialize instructions (SERVER_INSTRUCTIONS)': SERVER_INSTRUCTIONS,
    'managed CLAUDE.md block': managedBlock(),
    'managed AGENTS.md block': managedBlock(),
    'claude SKILL.md': skillTemplate('claude'),
    'codex SKILL.md': skillTemplate('codex'),
  };
}

test('LEAD_CONTRACT appears verbatim in all five surfaces', () => {
  const all = surfaces();
  assert.deepEqual(Object.keys(all).length, 5);
  for (const [name, text] of Object.entries(all)) {
    assert.ok(text.includes(LEAD_CONTRACT), `${name} must carry LEAD_CONTRACT verbatim`);
  }
  // The initialize reply the transports actually serve (no options, and the explore 'on'/'off'
  // states) also carries it: the leaf constant is what rides the wire.
  const initialize = contract.handleProtocolMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(initialize.result.response.result.instructions, SERVER_INSTRUCTIONS);
  for (const explore of ['on', 'probe', 'off']) {
    const built = contract.buildServerInstructions({ explore });
    assert.ok(built.includes(LEAD_CONTRACT), `buildServerInstructions({explore:'${explore}'}) must carry LEAD_CONTRACT`);
  }
  // ...and both managed files really do feed this one builder (so "both blocks" is not a guess).
  const integrationInit = fs.readFileSync(require.resolve('../lib/mcp-integration/init/01.js'), 'utf8');
  for (const target of ['.claude/CLAUDE.md', '.codex/AGENTS.md']) {
    assert.ok(integrationInit.includes(`instructionPath: '${target}'`), `${target} must be a managed install target`);
  }
  assert.ok(fs.readFileSync(require.resolve('../lib/mcp-integration/parts/01-functions.js'), 'utf8')
    .includes('buildManagedAgentInstructions'), 'both targets are written through buildManagedAgentInstructions');
});

test('no surface carries a sentence the contract replaced', () => {
  for (const [name, text] of Object.entries(surfaces())) {
    for (const phrase of DENY_LIST) {
      assert.ok(!text.includes(phrase), `${name} must not carry the removed sentence: ${JSON.stringify(phrase)}`);
    }
  }
});

test('the first 512 characters of SERVER_INSTRUCTIONS contain LEAD_CONTRACT_SUMMARY', () => {
  assert.ok(LEAD_CONTRACT_SUMMARY.length <= 300, `summary must be <= 300 chars, got ${LEAD_CONTRACT_SUMMARY.length}`);
  const head = SERVER_INSTRUCTIONS.slice(0, 512);
  assert.ok(head.includes(LEAD_CONTRACT_SUMMARY),
    `the summary must sit inside the first 512 characters Codex reads; head was: ${JSON.stringify(head)}`);
});

test('the contract states items 1-5 and quotes N from packages/shared/lead-work-constants.json', () => {
  assert.ok(LEAD_CONTRACT.length <= 1400, `LEAD_CONTRACT must be <= 1400 characters, got ${LEAD_CONTRACT.length}`);
  assert.ok(!/^#/m.test(LEAD_CONTRACT), 'LEAD_CONTRACT must carry no markdown headers');

  const constants = JSON.parse(fs.readFileSync(CONSTANTS_PATH, 'utf8'));
  const expectedN = Math.max(Number(constants.breakEvenCalls.claude), Number(constants.breakEvenCalls.codex));
  assert.equal(LEAD_BREAK_EVEN_CALLS, expectedN, 'LEAD_BREAK_EVEN_CALLS must come from the committed constants file');
  assert.equal(LEAD_BREAK_EVEN_CALLS, 5, 'packages/shared/lead-work-constants.json carries 5 today');

  // (1) default delegate + the lead's own list of jobs
  assert.match(LEAD_CONTRACT, /worker-class work[\s\S]*memda_delegate_implementation/);
  assert.match(LEAD_CONTRACT, /diagnoses[\s\S]*brief[\s\S]*reviews the diff[\s\S]*owns the verdict/);
  // (2) small work allowed below N, says so in one line, hands over at N; EM may implement, discouraged
  assert.ok(LEAD_CONTRACT.includes(`below about ${expectedN} worker-class calls in one prompt`));
  assert.ok(LEAD_CONTRACT.includes(`at about ${expectedN} it hands the rest over`));
  assert.match(LEAD_CONTRACT, /says so in one line/);
  assert.match(LEAD_CONTRACT, /EM\/lead may implement, but it is strongly discouraged/);
  // (3) never poll your own long command
  assert.match(LEAD_CONTRACT, /Never poll your own long command[\s\S]*declared deadline/);
  // (4) never work inside a live worker's owned files
  assert.match(LEAD_CONTRACT, /Never work inside a live worker's owned files/);
  // (5) the lead commits and lands
  assert.match(LEAD_CONTRACT, /commits[\s\S]*pre-commit hook[\s\S]*memda_landing_submit/);
  // and the five items are in the order the acceptance criteria name
  const order = ['1. Default', '2. Small work', '3. Never poll', "4. Never work inside", '5. The lead commits'];
  const positions = order.map((marker) => LEAD_CONTRACT.indexOf(marker));
  assert.ok(positions.every((p) => p >= 0), `contract must state items 1-5; got positions ${positions}`);
  for (let i = 1; i < positions.length; i += 1) assert.ok(positions[i] > positions[i - 1], 'items 1-5 must be in order');
});

test('N is read from the constants file, never hard-coded', () => {
  const jsonPath = CONSTANTS_PATH;
  const modulePath = CONTRACT_MODULE;
  const savedJson = require.cache[jsonPath];
  const savedModule = require.cache[modulePath];
  require.cache[jsonPath] = {
    id: jsonPath,
    filename: jsonPath,
    loaded: true,
    exports: { breakEvenCalls: { claude: 9, codex: 7 } },
  };
  delete require.cache[modulePath];
  try {
    const fresh = require('../mcp-protocol-contract.js');
    assert.equal(fresh.LEAD_BREAK_EVEN_CALLS, 9, 'the contract must take the larger measured count');
    assert.ok(fresh.LEAD_CONTRACT.includes('below about 9 worker-class calls in one prompt'),
      're-quoting the constants file must change the rendered N');
    assert.ok(!fresh.LEAD_CONTRACT.includes('about 5 worker-class calls'), 'N must never be a hard-coded 5');
    assert.ok(fresh.LEAD_CONTRACT_SUMMARY.includes('about 9 such calls'), 'the summary renders N too');
  } finally {
    if (savedJson) require.cache[jsonPath] = savedJson; else delete require.cache[jsonPath];
    if (savedModule) require.cache[modulePath] = savedModule; else delete require.cache[modulePath];
  }
});

// The routing sentence is the ONE source that reaches the MCP
// `initialize` instructions and the managed CLAUDE.md/AGENTS.md blocks (the block splices
// SERVER_INSTRUCTIONS in verbatim). It carries three parts: (1) omit model/route to use the
// user's stored pick; (2) name a model or route ONLY when the user named it in this session --
// never on the lead's own cost, quality or privacy judgment; (3) fall back only through the
// refusal's own fallback. The replaced wording ("keep an explicit model/route explicit") never
// told a lead whose call naming a model was, so it read as the lead's own call.
const ROUTING_SENTENCE = "Omit model/route to use the user's stored pick. Name a model or route only when your user named one in this session -- never on your own cost, quality or privacy judgment; if the pick is unavailable, follow the refusal's own fallback.";

test('the routing sentence carries the three parts (omit-to-stored, name-only-on-user-word, fallback-only-through-refusal)', () => {
  // The routing sentence rides the initialize payload and every managed surface that splices it in.
  // (The two SKILL.md templates carry LEAD_CONTRACT, not the routing sentences, so they are excluded.)
  const carrying = {
    'initialize instructions (SERVER_INSTRUCTIONS)': SERVER_INSTRUCTIONS,
    'managed CLAUDE.md block': managedBlock(),
    'managed AGENTS.md block': managedBlock(),
  };
  for (const [name, text] of Object.entries(carrying)) {
    assert.ok(text.includes(ROUTING_SENTENCE), `${name} must carry the routing sentence verbatim`);
  }
  // (1) omit model/route -> the user's stored pick
  assert.match(SERVER_INSTRUCTIONS, /Omit model\/route to use the user's stored pick/);
  // (2) name one only when the user named it in this session...
  assert.match(SERVER_INSTRUCTIONS, /Name a model or route only when your user named one in this session/);
  // ...and never on the lead's own cost, quality or privacy judgment
  assert.match(SERVER_INSTRUCTIONS, /never on your own cost, quality or privacy judgment/);
  // (3) fall back only through the refusal's own fallback
  assert.match(SERVER_INSTRUCTIONS, /if the pick is unavailable, follow the refusal's own fallback/);
  // The replaced sentence is gone: it never said whose call an explicit model/route was.
  assert.ok(!SERVER_INSTRUCTIONS.includes('keep an explicit model/route explicit'),
    'the replaced sentence must not survive in the contract');
});

// The delegate templates stop telling a lead to Read the report FILE. The report rides the tool
// result -- `report_text` of `memda_worker_wait` / `memda_worker_status`, handed over once per
// terminal generation -- and `report_path` is the fallback only when `report_text` is null.
test('no delegate template instructs a Read of the report file', () => {
  for (const agent of Object.keys(SKILL_TEMPLATES)) {
    const text = skillTemplate(agent);
    assert.ok(!text.includes('then read the report file'),
      `${agent} SKILL.md must not tell the lead to read the report file`);
    // A markdown re-wrap inside the sentence is presentation, not text.
    const flat = text.replace(/\s+/g, ' ');
    assert.ok(flat.includes('Take the report from `report_text` of `memda_worker_wait` / `memda_worker_status`'),
      `${agent} SKILL.md must take the report from report_text`);
    assert.ok(flat.includes('Read `report_path` only when `report_text` is null'),
      `${agent} SKILL.md must Read report_path only when report_text is null`);
  }
});
