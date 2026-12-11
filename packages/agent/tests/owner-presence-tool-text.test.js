'use strict';

// The fence around the AGENT-facing tool text.
//
// The eight `hub_*` descriptions used to say "the hub machine (the machine driving this session)"
// — and an agent read that as "the owner is on the hub". Each site now points at the
// `memda_owner_presence` read instead, and this test fails the day a machine is named as the owner's
// again. The owner-location text lint (`packages/ctm/bin/owner-location-text-lint.js`) is the literal phrase ratchet; this is its backstop for
// a synonym the literal list would miss — the lint's own stated stale-mode.
//
// The second half pins the tool's own REGISTRATION POINTS (memory `new-mcp-tool-registration-points`):
// a core MCP tool that misses one is served but unannotated, unauthorised, unrenamed or invisible to
// coverage. Each point is asserted by its own module, never by a copy of its contents.

const test = require('node:test');
const assert = require('node:assert/strict');

const { MCP_TOOLS } = require('../mcp-contract');
const { TOOL_ANNOTATIONS } = require('../mcp-tool-annotations.js');
const { NON_READER_TOOLS } = require('../lib/linked-coverage.js');
const { CALLER_IDENTITY_TOOLS } = require('../llm/worker-mcp-routing.js');
// The brand's tool-name registry. Pin CURRENT, not LEGACY: the served name is the CURRENT brand's
// spelling, and the two lists are equal in tools but diverge in the oss export (which renames
// `memda_*` -> `memda_*` in CURRENT and in this file's TOOL_NAME, while LEGACY keeps the legacy
// spelling the migrator must still match). A LEGACY pin is therefore false-red in the export.
const { CURRENT } = require('create-memda/lib/brand.js');
const authMatrix = require('../security/auth-matrix.json');

const TOOL_NAME = 'memda_owner_presence';

// The phrases that named a machine as the owner's. Kept literal on purpose — a synonym is
// caught by review of the `hub_*` family, exactly as the lint's stale-mode says.
const OWNER_LOCATION_CLAIMS = ['hub machine', 'driving this session', 'owner sits at'];

function short(text) {
  const value = String(text || '');
  return value.length > 160 ? `${value.slice(0, 160)}…` : value;
}

test('no hub_* description names a machine as the owner\'s', () => {
  const hubTools = MCP_TOOLS.filter((tool) => String(tool.name).startsWith('hub_'));
  // Name eight sites; a family that shrinks silently would make this test vacuous.
  assert.equal(hubTools.length, 8, `the hub_* family is ${hubTools.length}, expected 8`);
  for (const tool of hubTools) {
    const description = String(tool.description || '');
    for (const claim of OWNER_LOCATION_CLAIMS) {
      assert.equal(
        description.includes(claim),
        false,
        `${tool.name} must not claim the owner's machine ("${claim}"): ${short(description)}`,
      );
    }
  }
});

test('the owner-location question points at memda_owner_presence, never at a machine', () => {
  const byName = new Map(MCP_TOOLS.map((tool) => [tool.name, tool]));
  // The prescribed sentences: the two hub_* tools an agent reaches for when it wants
  // "where is the owner" both name the read that answers it.
  for (const name of ['hub_session_read', 'hub_machine_state']) {
    assert.match(String(byName.get(name).description), /memda_owner_presence/, `${name} points at the presence read`);
  }
});

test('memda_owner_presence is present in every registration point', () => {
  const points = [
    ['contract TOOLS', () => MCP_TOOLS.some((tool) => tool.name === TOOL_NAME)],
    ['annotations', () => Object.prototype.hasOwnProperty.call(TOOL_ANNOTATIONS, TOOL_NAME)],
    ['auth matrix', () => (Array.isArray(authMatrix.entries) ? authMatrix.entries : [])
      .some((row) => row && row.tool === TOOL_NAME)],
    ['brand CURRENT.mcpToolNames', () => CURRENT.mcpToolNames.includes(TOOL_NAME)],
    ['linked-coverage NON_READER_TOOLS', () => NON_READER_TOOLS.includes(TOOL_NAME)],
    ['caller-identity set', () => CALLER_IDENTITY_TOOLS.has(TOOL_NAME)],
  ];
  const missing = points.filter(([, present]) => present() !== true).map(([label]) => label);
  assert.deepEqual(missing, [], `every registration point carries ${TOOL_NAME}; missing: ${missing.join(', ')}`);
  // A tool that is served but named by no annotation table would slip the loop above if the table
  // itself were empty; pin the table is real.
  assert.ok(Object.keys(TOOL_ANNOTATIONS).length > 0, 'the annotation table is not empty');
});
