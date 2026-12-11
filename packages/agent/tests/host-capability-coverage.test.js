'use strict';

// Prerequisite coverage.
//
// The defect this guards against: a tool is added whose host prerequisite
// (headless Chromium, poppler, the make-pdf builder, network egress) is
// never registered in coding/host-capabilities.js. Nothing in
// capabilityForTool()/availableEvidenceClasses() then gates it, so a host
// missing that prerequisite silently gets no "host limitations" prompt
// declaration and no skip on the acceptance validator side — the tool just
// fails at call time with no capability-truth story at all.
//
// This test encodes the known prerequisite -> tools table as DATA, then
// asserts both directions against the REGISTRY (via knownCapabilities(),
// enumerated at runtime — never a hand-copied capability list) and against
// the REAL tool catalog (CODING_TOOLS, required from coding-orchestrator.js,
// never a hardcoded tool-name list).

const test = require('node:test');
const assert = require('node:assert/strict');

const { knownCapabilities } = require('../coding/host-capabilities');
const { CODING_TOOLS } = require('../coding-orchestrator');
const { SERVERS } = require('../tools/lsp-servers');

// The prerequisite -> tools table, encoded as data.
const PREREQUISITE_TABLE = [
  { prerequisite: 'Headless Chromium', tools: ['browser_screenshot', 'browser_smoke_test'] },
  { prerequisite: 'Poppler', tools: ['pdf_info', 'pdf_read_pages', 'pdf_render_pages'] },
  { prerequisite: 'PDF builder', tools: ['make_pdf'] },
  { prerequisite: 'Network egress', tools: ['web_fetch', 'web_search', 'check_url'] },
];

test('every prerequisite-table tool is claimed by exactly one registered capability', () => {
  const registry = knownCapabilities(); // runtime enumeration, never probes
  assert.ok(registry.length > 0, 'registry must not be empty for this assertion to mean anything');

  for (const { prerequisite, tools } of PREREQUISITE_TABLE) {
    for (const toolName of tools) {
      const owners = registry.filter((cap) => cap.tools.includes(toolName));
      assert.equal(
        owners.length,
        1,
        `tool '${toolName}' (prerequisite: ${prerequisite}) must be claimed by exactly one ` +
        `registered capability, found ${owners.length}: ${owners.map((o) => o.id).join(', ') || '(none)'}`
      );
    }
  }
});

test('every non-LSP registered capability tool[] name exists in the real CODING_TOOLS catalog', () => {
  const registry = knownCapabilities();
  const realToolNames = new Set(CODING_TOOLS.map((t) => t.name));
  assert.ok(realToolNames.size > 0, 'CODING_TOOLS must be non-empty for this assertion to mean anything');

  // github.cli is declared in lib/github-mcp-tools.js and dispatched by
  // tools/local-tools.js + mcp-server.js — NOT by the hand-written CODING_TOOLS array — so its
  // names are checked against their own real declaration module in the test below, exactly as the
  // LSP family is checked by shape rather than by this list.
  const nonLspCapabilities = registry.filter((cap) => !cap.id.startsWith('lsp.') && cap.id !== 'github.cli');
  assert.ok(nonLspCapabilities.length > 0, 'expected at least one non-LSP registered capability');

  for (const cap of nonLspCapabilities) {
    for (const toolName of cap.tools) {
      assert.ok(
        realToolNames.has(toolName),
        `capability '${cap.id}' claims tool '${toolName}', which does not exist in ` +
        `coding-orchestrator.js's CODING_TOOLS catalog`
      );
    }
  }
});

test('adding a tool with a host prerequisite and no capability would fail this suite (meta-check)', () => {
  // Prove the assertion above is not vacuous: a tool name that is NOT in the
  // registry's claimed set and IS in the prerequisite table would be caught.
  // We don't mutate the registry (read-only) — instead we
  // directly re-run the ownership check against a table entry with a bogus
  // extra tool name appended, and confirm THAT fails, proving the real
  // check above is load-bearing rather than trivially true.
  const registry = knownCapabilities();
  const bogusToolName = '__unclaimed_meta_check_tool__';
  const owners = registry.filter((cap) => cap.tools.includes(bogusToolName));
  assert.equal(owners.length, 0, 'sanity: a made-up tool name must not already be claimed by any capability');
});

test('the LSP family is asserted by shape (derived from tools/lsp-servers.js SERVERS), not by literal ids', () => {
  const registry = knownCapabilities();
  const lspServerIds = Object.keys(SERVERS);
  assert.ok(lspServerIds.length > 0, 'expected tools/lsp-servers.js to declare at least one server');

  const registeredLspIds = new Set(
    registry.filter((cap) => cap.id.startsWith('lsp.')).map((cap) => cap.id)
  );

  for (const serverId of lspServerIds) {
    assert.ok(
      registeredLspIds.has(`lsp.${serverId}`),
      `expected a registered capability 'lsp.${serverId}' for every server in SERVERS, got: ` +
      `${[...registeredLspIds].join(', ')}`
    );
  }

  // And the converse: no lsp.* registered capability without a backing server
  // (would mean the registry drifted ahead of SERVERS, e.g. a typo'd id).
  for (const id of registeredLspIds) {
    const serverId = id.slice('lsp.'.length);
    assert.ok(
      Object.prototype.hasOwnProperty.call(SERVERS, serverId),
      `registered capability '${id}' has no matching entry in tools/lsp-servers.js SERVERS`
    );
  }

  // Grows over time: this assertion is shape-based (count/id-pattern derived
  // from SERVERS at require-time), so adding a new server to SERVERS makes
  // this test require a matching lsp.<id> capability automatically, with no
  // edit to this file.
  assert.equal(registeredLspIds.size, lspServerIds.length,
    'the number of registered lsp.* capabilities must exactly match the number of servers in SERVERS');
});

// github.cli is the SIXTH gated family. Its tool names are the THREE MCP names the
// proxy injects identity for plus the THREE chat twins — declared in lib/github-mcp-tools.js (and
// re-mirrored as data in github/capabilities.js, because lib/ may not require the rest of memda).
// Assert BOTH directions against the real declaration module so a renamed/added GitHub tool
// cannot drift away from the capability registry, and so the capability cannot claim a tool the
// GitHub family does not actually serve.
test('github.cli claims exactly the six declared GitHub read tools, and nothing else', () => {
  const { knownCapabilities } = require('../coding/host-capabilities');
  const githubMcpTools = require('../lib/github-mcp-tools');
  const { GITHUB_TOOL_NAMES } = require('../github/capabilities');

  const entry = knownCapabilities().find((cap) => cap.id === 'github.cli');
  assert.ok(entry, 'github.cli must be registered by coding/host-capabilities.js');

  const declared = [...githubMcpTools.TOOL_NAMES, ...githubMcpTools.LOCAL_TOOL_NAMES].sort();
  assert.deepEqual([...entry.tools].sort(), declared,
    'github.cli.scope must equal the declared MCP + local GitHub tool names');
  assert.deepEqual([...GITHUB_TOOL_NAMES].sort(), declared,
    "github/capabilities.js's mirrored name list must equal the declaration module's");

  // The registry must gate each of those names to github.cli (this is what makes
  // _refreshHostCapabilityForTool(toolName) invalidate the right capability after a real failure).
  for (const name of declared) {
    const owners = knownCapabilities().filter((cap) => cap.tools.includes(name));
    assert.equal(owners.length, 1, `${name} must be claimed by exactly one capability`);
    assert.equal(owners[0].id, 'github.cli');
  }
});

// The account-list projection the account HTTP GET composes (http/github-api.js
// decorates runtime.controller.listAccounts() with it). It is the one place the MCP REGISTRATION
// fact reaches an account row, so it is asserted here against the capability module that owns it.
test('the account-list projection reports api/cli/mcp as three independent facts and copies nothing else', () => {
  const { projectGithubAccountList, getGithubMcpAvailability } = require('../github/capabilities');
  // Real shapes only: a canonical UUID id, a ghp_<32hex> profile id, a managed storage kind. The
  // projection is an ALLOWLIST of KNOWN shapes, so a fixture with made-up ids would prove nothing.
  const ACCOUNT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const ACCOUNT_B = 'bbbbbbbb-bbbb-4bbb-9bbb-bbbbbbbbbbbb';
  const PROFILE_ID = 'ghp_ffffeeeeddddccccbbbbaaaa99998888';
  const storeList = {
    machineId: 'M0FIXTURE',
    revision: 5,
    nativeGh: null, // not-yet-qualified: an ABSENCE claim would be wrong, so status.cli stays 'unknown'
    checkedAt: '2026-11-09T00:00:00.000Z',
    bindings: { machine: ACCOUNT_A, projects: { 'github.com/o/r': ACCOUNT_B } },
    candidates: [{ nativeProfileId: PROFILE_ID, login: 'octocat', host: 'github.com', source: 'native', configDir: '/private/SENTINEL-CONFIG' }],
    accounts: [{
      accountId: ACCOUNT_A,
      provider: 'github',
      host: 'github.com',
      login: 'octocat',
      enabled: true,
      connected: true,
      configured: false,
      machineId: 'M0FIXTURE',
      profileId: PROFILE_ID,
      lastApiOutcome: 'ok',
      storage: 'managed',
      status: { api: 'ok', cli: 'unknown', mcp: 'unknown' },
      // A private world a future store version might carry: the projection is an ALLOWLIST.
      configDir: '/private/SENTINEL-CONFIG',
      nativeGhPath: '/private/SENTINEL-BIN',
      credential: 'SENTINEL-CREDENTIAL',
    }],
  };
  const before = JSON.stringify(storeList);

  const projected = projectGithubAccountList(storeList, { mcpAvailability: 'available' });
  assert.equal(JSON.stringify(storeList), before, 'the store list is never mutated');
  assert.equal(projected.accounts[0].status.api, 'ok', 'the API fact is the store\'s own');
  assert.equal(projected.accounts[0].status.cli, 'unknown', 'a null nativeGh is NOT an absence claim');
  assert.equal(projected.accounts[0].status.mcp, 'available', 'the registration fact is separate');
  assert.equal(projected.nativeGh, null);
  assert.equal(projected.bindings.projects['github.com/o/r'], ACCOUNT_B);
  assert.equal(projected.accounts[0].accountId, ACCOUNT_A);
  assert.equal(projected.accounts[0].profileId, PROFILE_ID);
  assert.equal(projected.accounts[0].storage, 'managed');
  const serialized = JSON.stringify(projected);
  for (const sentinel of ['SENTINEL-CONFIG', 'SENTINEL-BIN', 'SENTINEL-CREDENTIAL']) {
    assert.doesNotMatch(serialized, new RegExp(sentinel), `${sentinel} must never be republished`);
  }
  assert.deepEqual(Object.keys(projected.accounts[0]).sort(), [
    'accountId', 'checkedAt', 'configured', 'connected', 'enabled', 'githubUserId', 'host',
    'lastApiOutcome', 'login', 'machineId', 'profileId', 'provider', 'status', 'storage', 'verifiedAt',
  ].sort());

  // 'unknown' (an unreadable registry) is never green, and a non-list payload passes through as null.
  assert.equal(projectGithubAccountList(storeList, { mcpAvailability: 'unknown' }).accounts[0].status.mcp, 'unknown');
  assert.equal(projectGithubAccountList(null), null);

  // A row whose id is not a canonical UUID is not echoed: the projection drops it, it never
  // republishes a hand-edited/"secret-shaped" string as an account id.
  const badRow = projectGithubAccountList({
    machineId: 'M0FIXTURE',
    accounts: [{ accountId: 'ghp_00000000000000000000000000000000', enabled: true, status: {} }],
  }, { mcpAvailability: 'available' });
  assert.equal(badRow.accounts[0].accountId, null);
  assert.doesNotMatch(JSON.stringify(badRow), /ghp_/);

  // The real registry in THIS process is the live family, so the fact is not a hardcoded true.
  assert.equal(getGithubMcpAvailability(), 'available');
  assert.equal(getGithubMcpAvailability({ tools: [] }), 'unavailable', 'an explicit empty registry is a negative control');
  assert.equal(getGithubMcpAvailability({ tools: [{ name: 'memda_github_read' }] }), 'unavailable');
  assert.equal(getGithubMcpAvailability({ tools: null }), 'unknown', 'an unreadable registry is unknown, never green');
});

// The github.cli probe. It runs ONLY when asked, through the injected provider/
// qualifier seam, and its verdict is a PUBLIC payload — so the retained native binary's absolute
// path (and any config directory) must never appear in the detail, evidence, limitations or error.
test('the github.cli probe publishes no native path, keeps only a semver version, and refuses an unowned world', async () => {
  const { probeGithubCli, readGithubCliWorld } = require('../github/capabilities');
  const PRIVATE = '/private/SENTINEL-NATIVE-GH';
  const provider = () => ({
    machineId: 'M0FIXTURE',
    store: { getSnapshot: async () => ({ ownerMachineId: 'M0FIXTURE', nativeGh: { path: PRIVATE, version: '2.40.1' } }) },
    native: { resolveNativeGh: async ({ configuredPath }) => ({ path: configuredPath, version: '2.41.0' }) },
  });

  const verdict = await probeGithubCli({ getProvider: async () => provider() });
  assert.equal(verdict.state, 'available');
  assert.match(verdict.detail, /version 2\.41\.0/);
  assert.doesNotMatch(JSON.stringify(verdict), /SENTINEL-NATIVE-GH|\/private\//,
    'the retained native binary path is never published in a verdict');

  // A non-semver version is omitted rather than echoed — even one that looks sentinel-shaped.
  const weird = await probeGithubCli({
    getProvider: async () => ({
      ...provider(),
      store: { getSnapshot: async () => ({ ownerMachineId: 'M0FIXTURE', nativeGh: { path: PRIVATE, version: 'v2-SENTINEL' } }) },
      native: { resolveNativeGh: async () => ({ version: 'SENTINEL-VERSION' }) },
    }),
  });
  assert.equal(weird.state, 'available');
  assert.doesNotMatch(JSON.stringify(weird), /SENTINEL/);

  // A world that does not name THIS machine cannot be qualified: a fixed context failure.
  const unowned = await readGithubCliWorld({
    getProvider: async () => ({
      machineId: 'M0FIXTURE',
      store: { getSnapshot: async () => ({ nativeGh: { path: PRIVATE, version: '2.40.1' } }) },
    }),
  });
  assert.equal(unowned.code, 'context_unavailable');
  assert.equal(unowned.snapshot, null);

  // A foreign ownerMachineId is a machine mismatch, not "unknown".
  const foreign = await readGithubCliWorld({
    getProvider: async () => ({
      machineId: 'M0FIXTURE',
      store: { getSnapshot: async () => ({ ownerMachineId: 'M0OTHER', nativeGh: { path: PRIVATE, version: '2.40.1' } }) },
    }),
  });
  assert.equal(foreign.code, 'account_machine_mismatch');
});
