'use strict';
// @test-inputs: ../packages/installer/lib/brand.js ../packages/agent/mcp-contract.js ../packages/agent/mcp-tool-registry.js ../packages/agent/mcp-worker-schemas.js ../packages/shared/plugin-host/index.js ../packages/shared/repo-root.js ../packages/shared/plugin-host/index/ ../packages/agent/mcp-contract/

// The migrator rewrites EXACT legacy MCP tool tokens in migrated text (packages/installer/lib/
// migrate/maps.js, engine.js, verify.js). That rewrite can only be correct while the frozen token list
// in packages/installer/lib/brand.js LEGACY -- held out of the export's rename, so the export cannot see it
// move -- still names exactly the tools this build's MCP server serves, spelled the legacy way.
//
// This test reconciles the two: it reads the server's own registry (packages/agent/mcp-contract.js MCP_TOOLS
// and MCP_PROMPTS, packages/agent/mcp-tool-registry.js SLACK_READ_TOOLS / IMESSAGE_READ_TOOLS, packages/agent/
// mcp-worker-schemas.js WORKER_WAIT_TOOL), keeps the names that carry a brand spelling, projects each
// to the LEGACY brand and requires the result to equal LEGACY.mcpToolNames. A tool added, removed or
// renamed on the server without updating the kept list fails here -- the one place that can catch the
// drift, because the list is inside a keep block the export never renames.
//
// A PLUGIN-contributed name is the exception: it is served only where the plugin is installed, and
// the servers that serve brand tools come from the plugin host's own in-tree discovery
// (packages/shared/plugin-host inTreePluginDirs: `<repoRoot>/plugins/<id>` whose manifest declares itself a
// plugin). So the expected set is LEGACY.mcpToolNames minus the names of the plugins this
// tree does NOT have -- LEGACY.pluginMcpToolNames says which names each plugin contributes. The
// open-source export ships no plugins/ directory at all, so there the whole plugin share drops out
// while the frozen list keeps holding it (the migrator must still rewrite a legacy token an owner's
// client config names).
//
// The file is exported (tests/** is routed core -> oss) and is deliberately brand-symmetric: it reads
// the brand pair from brand.js and projects through it, so it asserts the same invariant in tools
// (CURRENT === LEGACY) and in the export (CURRENT is the new brand). The plugin presence probe is
// derived from the repo-root marker (packages/shared/repo-root.js) and the plugin host's own rule, never from a
// path shaped for one layout.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads: the legacy
// brand is private data read at run time (packages/installer/lib/legacy-names.js), so without it LEGACY
// and CURRENT derive to empty lists and these twins compare the served tools against nothing.
require('../packages/installer/tests/helpers/legacy-brand-fixture');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

// Pin the plugin host to a config path that holds NO plugins, BEFORE mcp-contract (and so the plugin
// host) is first required. `MCP_TOOLS` is assembled at require time from the core registry plus the
// plugins the host loads, and the host loads BOTH this tree's in-tree plugins
// (`<repoRoot>/plugins/<id>`) AND the machine's own `<home>/.memda/config.json` entries. A developer
// or verifier box whose config names out-of-tree plugins would therefore inject tools
// this tree does not ship into `MCP_TOOLS`, and the expected set below -- derived from in-tree
// discovery alone -- could never agree with it. A path with no file leaves the host loading exactly
// this tree's in-tree plugins, which is the server these assertions are about; in the export that is
// no plugins at all. (An explicit MEMDA_PLUGINS_CONFIG also suppresses the missing-config hint, so
// the run stays silent.)
process.env.MEMDA_PLUGINS_CONFIG = path.join(os.tmpdir(), `memda-test-no-plugins-${process.pid}.json`);
delete process.env.MEMDA_PLUGINS;

const { CURRENT, LEGACY, renameSpelling } = require('../packages/installer/lib/brand');
const { MCP_TOOLS, MCP_PROMPTS } = require('../packages/agent/mcp-contract');
const { SLACK_READ_TOOLS, IMESSAGE_READ_TOOLS } = require('../packages/agent/mcp-tool-registry');
const { WORKER_WAIT_TOOL } = require('../packages/agent/mcp-worker-schemas');
const { resolveRepoRoot } = require('../packages/shared/repo-root');
const { inTreePluginDirs } = require('../packages/shared/plugin-host');

// Every name the server can serve, from the source of truth for each family. The Slack and iMessage
// families are read as their raw arrays: MCP_TOOLS gates them behind a flag, and a flag-off process
// would otherwise hide names the migrator must still rewrite.
function serverToolNames() {
  const names = new Set();
  for (const tool of MCP_TOOLS) names.add(tool.name);
  for (const tool of SLACK_READ_TOOLS) names.add(tool.name);
  for (const tool of IMESSAGE_READ_TOOLS) names.add(tool.name);
  for (const prompt of MCP_PROMPTS) names.add(prompt.name);
  names.add(WORKER_WAIT_TOOL.name);
  return names;
}

// A name carries the brand when it holds one of THIS tree's brand spellings. The server source is
// spelled the current brand; in tools CURRENT === LEGACY, so the assertions below coincide there.
const carriesBrand = (name) => CURRENT.spellings.some((spelling) => name.includes(spelling));

// The legacy (kept) spelling of a name: what brand.js LEGACY must list for the migrator to match it.
const toLegacy = (name) => renameSpelling(name, CURRENT.spellings, LEGACY.spellings);

// The plugin ids this tree actually ships. Derived, never a layout literal: the root comes from the
// repo-root marker (which the export renames with the brand, packages/shared/repo-root.js) and the choice of
// directories from the plugin host's OWN in-tree rule, so the probe agrees with what the server
// loads. An id is the plugin's directory name -- the host's own fallback identity.
function presentPluginIds() {
  return new Set(inTreePluginDirs({ repoRoot: resolveRepoRoot(__dirname) }).map((dir) => path.basename(dir)));
}

// The names of the plugins this tree does NOT ship, in the spelling `namesByPlugin` is written in.
// Those are the only names the frozen list may hold that the server here cannot serve.
function absentPluginNames(namesByPlugin, presentIds) {
  const absent = new Set();
  for (const [id, names] of Object.entries(namesByPlugin)) {
    if (presentIds.has(id)) continue;
    for (const name of names) absent.add(name);
  }
  return absent;
}

// The full frozen list minus every absent plugin's share: what the server in THIS tree can serve.
const expectedServed = (names, namesByPlugin, presentIds) => {
  const absent = absentPluginNames(namesByPlugin, presentIds);
  return [...names].filter((name) => !absent.has(name)).sort();
};

test("the server's brand tools are exactly LEGACY.mcpToolNames (and CURRENT's twin)", () => {
  const served = [...serverToolNames()].filter(carriesBrand).sort();
  const presentIds = presentPluginIds();
  // In THIS tree the served names are already spelled the current brand, so they equal CURRENT's list
  // once the plugins this tree does not ship have given up their share of it.
  assert.deepEqual(served, expectedServed(CURRENT.mcpToolNames, CURRENT.pluginMcpToolNames, presentIds));
  // Projected to the legacy brand they equal the kept list the migrator matches: a repeated name would
  // make one occurrence count twice, a missing one would leave a legacy token the migrator silently keeps.
  assert.deepEqual(served.map(toLegacy), expectedServed(LEGACY.mcpToolNames, LEGACY.pluginMcpToolNames, presentIds));
  // The two lists are index-aligned twins: CURRENT is derived from LEGACY, never written twice.
  assert.equal(LEGACY.mcpToolNames.length, CURRENT.mcpToolNames.length);
});

test("every plugin-contributed name is in the frozen list, and only a present plugin is served", () => {
  // The frozen list is what the migrator rewrites, so a plugin name that is missing from it would be a
  // legacy token the migrator silently keeps -- the carve-out may never shrink the list.
  for (const name of Object.values(LEGACY.pluginMcpToolNames).flat()) {
    assert.ok(LEGACY.mcpToolNames.includes(name), `${name} is contributed by a plugin but missing from LEGACY.mcpToolNames`);
  }
  assert.deepEqual(Object.keys(LEGACY.pluginMcpToolNames).sort(), Object.keys(CURRENT.pluginMcpToolNames).sort());
  for (const [id, names] of Object.entries(CURRENT.pluginMcpToolNames)) {
    const legacyNames = LEGACY.pluginMcpToolNames[id];
    assert.deepEqual([...names].sort(), legacyNames.map((name) => renameSpelling(name, LEGACY.spellings, CURRENT.spellings)).sort());
    for (const name of names) assert.ok(CURRENT.mcpToolNames.includes(name), `${name} is contributed by a plugin but missing from CURRENT.mcpToolNames`);
  }
});

test("the frozen list holds bare tool names, never an mcp__ prefix or a server name", () => {
  for (const name of LEGACY.mcpToolNames) {
    assert.match(name, /^[a-z][a-z0-9_]*$/, `${name} must be a bare snake_case tool name`);
    assert.notEqual(name, LEGACY.mcpServerName, `${name} must not be the bare server name`);
  }
});
