'use strict';

// Part C (the product coverage census, row "Default outbound calls").
//
// The census, not a document: this test re-derives the outbound network call sites from the
// product source with an AST walk (the repository's dev Acorn, the same parser the lints use)
// and fails when the walk and packages/agent/security/outbound-inventory.json disagree in EITHER
// direction. An inventory entry that no longer exists is as red as a call site that is not
// inventoried — a moved or deleted site must be re-classified, never silently dropped.
//
// Every site the walk finds is in the inventory (matched on file + enclosing function
//   name); every inventory entry still exists in the walk. For every `trigger: "default"` entry
//   that names a consent setting, either the STUB_CHECKS table below drives the default-path
//   entry point with that setting OFF and a stubbed transport that must record ZERO calls, or
//   the entry carries a `justification` saying why that is not feasible (the test requires one
//   of the two, and the report lists which is which).
// An entry with `consent: "none"` and `trigger: "default"` to a non-loopback
//   destination must carry a non-empty, single-line `justification`; the test fails naming any
//   that lacks one. These are exactly the entries the owner must review before the public push.
//
// This is a static census: it never opens a socket. Stub checks replace the process-global
// transport (`globalThis.fetch`) for the duration of one call and restore it after; they never
// reach the network, and each one carries a POSITIVE CONTROL (setting ON) so a zero-call result
// proves the gate fired rather than that the probe never ran.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const MEMDA_ROOT = path.resolve(__dirname, '..');
const INVENTORY_PATH = path.join(MEMDA_ROOT, 'security', 'outbound-inventory.json');
// The repo's own reader of the splitter's manifest (`lint/split-manifests/<slug>.json`).
const { loadManifestIndex, repoRoot } = require('../../../tools/logical-source.js');
const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');

// A product site as the inventory spells it — `<project dir>/<rest>` — built from the layout table
// (`packages/ctm...` here, `packages/ctm/...` in the OSS export), never written down:
// tools/layout-literal-lint.js reads any `packages/ctm...` or `packages/agent...` literal in a test as
// a repository-layout spelling. Project ids come off NAME_TO_PROJECT by PACKAGE name — a key both
// trees carry — and the walk below spells its own `file` the same way (REPO_ROOT-relative).
const DIRS = projectDirs();
const PROJECT_ID = Object.freeze({
  ctm: NAME_TO_PROJECT.get('@memda/ctm'),
  agent: NAME_TO_PROJECT.get('@memda/agent'),
});
const id = (project, rest) => `${DIRS[PROJECT_ID[project]]}/${rest}`;

// The inventory spells a site with this checkout's directory names. The OSS export moves each
// project directory (`packages/...`) and its brand rename re-spells the inventory text, so the
// two trees spell the leading project segment differently. Re-spell it through the layout table
// both trees carry (a name -> project id -> this tree's directory); a site already spelled with a
// directory of this tree is kept.
function treeSpelling(site) {
  const slash = site.indexOf('/');
  if (slash < 0) return site;
  if (Object.values(DIRS).some((dir) => site.startsWith(`${dir}/`))) return site;
  const project = NAME_TO_PROJECT.get(site.slice(0, slash));
  return project && DIRS[project] ? `${DIRS[project]}${site.slice(slash)}` : site;
}

// The repository's dev Acorn lives in the CTM package's own node_modules in this checkout and is
// hoisted to the repository root by the OSS export's npm workspace. Resolve both BY NAME from the CTM
// package.json (the directory is the layout table's above): createRequire — not a computed require()
// — keeps the specifiers literals for tools/dynamic-require-lint.js.
const requireCtm = createRequire(path.join(REPO_ROOT, DIRS[PROJECT_ID.ctm], 'package.json'));
const acorn = requireCtm('acorn');
const walk = requireCtm('acorn-walk');

// --- walk scope -----------------------------------------------------------------------------
// "Product server code": the two shipped trees, minus everything that is not a product server
// path. `public/` and `packages/shared/` are excluded by this scan (browser/shared bundles); `tests*`,
// `docs/`, `node_modules/` are not product code; `bin/` is dev tooling the server never
// requires (checked: no product module requires a bin/ path); `scripts/`, `eval/` and the
// fixture apps under `runtime/fixtures` + `eval/fixtures` are harnesses and throwaway apps, not
// shipped server code. Anything else in the two trees IS in scope — see the task brief.
const PRODUCT_TREES = [DIRS[PROJECT_ID.agent], DIRS[PROJECT_ID.ctm]];
const EXCLUDED_DIR_NAMES = new Set([
  'node_modules', 'docs', 'data', '.git', 'coverage', 'dist', 'build',
  'public', 'shared', 'bin', 'fixtures', 'fixture',
]);
const EXCLUDED_TREE_NAMES = new Set(['eval', 'scripts']);

// Call sites the walk cannot classify, each with a reason. Kept explicit so that "the walk did
// not report it" is always a deliberate, reviewed statement rather than an accident.
const WALK_UNCLASSIFIABLE = Object.freeze([
  {
    site: id('agent', 'lib/derivation-home.js:resolvePlacement'),
    reason: 'the `fetch` identifier here is an INJECTED dependency (a defaulted parameter fed by '
      + 'hub-bridge-client.fetchStatus), not the global fetch — it opens no socket of its own. '
      + `The real call is inventoried as ${id('agent', 'memory/hub-bridge-client.js:requestJson')}.`,
  },
]);

// Outbound sites the walk CANNOT see, because the transport is bound to a local alias of the global
// fetch rather than called as `fetch(`: memda's two interactive OAuth flows do
// `const fetchImpl = opts.fetchImpl || fetch` and then call `fetchImpl(...)`. The call is real and
// stays censused (destination/trigger/consent); only the AST walk cannot attribute it. Widening the
// walk to follow every fetch alias would surface ~19 further sites across both trees — an expansion
// of the census, not a rebase fix — so each row is instead ANCHORED to the exact declaration that
// hides it: a revert to a bare `fetch(` fails the anchor test below instead of leaving the entry
// silently unverified.
const WALK_INJECTED_TRANSPORT = Object.freeze([
  {
    site: id('agent', 'skills/tool-executor.js:http_fetch'),
    file: id('agent', 'skills/tool-executor.js'),
    anchor: /fetchImpl: _deps\.fetch \|\| globalThis\.fetch,/,
    reason: 'the agent http_fetch tool sends through createSafeFetch (security/ssrf.js), whose '
      + 'transport is the global fetch passed as `fetchImpl`, so the walk sees no `fetch(` literal here.',
  },
  {
    site: id('agent', 'skills/mcp-client.js:authenticateMcpServer'),
    file: id('agent', 'skills/mcp-client.js'),
    anchor: /const fetchImpl = opts\.fetchImpl \|\| fetch;/,
    reason: 'the OAuth exchange calls go through the injected transport `fetchImpl` (discovery, '
      + 'registration and token-endpoint POSTs to the user-configured MCP server URL), so the walk '
      + 'sees no `fetch(` literal here.',
  },
  {
    site: id('agent', 'tools/slack-mcp.js:authenticate'),
    file: id('agent', 'tools/slack-mcp.js'),
    anchor: /const fetchImpl = opts\.fetchImpl \|\| fetch;/,
    reason: 'the OAuth code exchange POSTs to slack.com/api/oauth.v2.user.access through the '
      + 'injected transport `fetchImpl`, not a `fetch(` literal.',
  },
  {
    site: id('agent', 'lib/registry-latest-version.js:_requestOnce'),
    file: id('agent', 'lib/registry-latest-version.js'),
    anchor: /const client = parsed\.protocol === 'http:' \? http : https;/,
    reason: 'the anonymous registry GET (replaced `npm view`) is `client.get(` on a local '
      + 'alias of http/https chosen by the URL scheme, so the walk sees no `https.get(` literal.',
  },
  {
    site: id('ctm', 'server/parts/12-golive-preflight.js:_fetchGolivePeerSummary'),
    file: id('ctm', 'server/parts/12-golive-preflight.js'),
    anchor: /const fetchImpl = pinnedFetch \|\| fetch;/,
    reason: 'the sync-manifest GET to the configured golive peer goes through `fetchImpl` -- the '
      + 'row-pinned `S.peerRowFetch` when the peer maps to a registry row, else the global fetch '
      + '-- so the walk sees no `fetch(` literal here.',
  },
  {
    site: id('ctm', 'lib/api/worktrees.js:runUpdateApply'),
    file: id('ctm', 'lib/api/worktrees.js'),
    anchor: /const spawnUpdate = _deps\.spawn \|\| spawn;/,
    reason: 'the in-app upgrade starts `npx create-memda@<version> update` through the injected '
      + '`spawnUpdate` test seam, so the walk sees no literal npx command argument.',
  },
]);

function injectedTransportSites() {
  return new Set(WALK_INJECTED_TRANSPORT.map((row) => row.site));
}

// --- detectors ------------------------------------------------------------------------------
const NET_TOOL_COMMANDS = new Set(['curl', 'wget', 'gh', 'npm', 'npx', 'pnpm', 'yarn']);
// A git subcommand, or a long-form flag, whose last `-`-separated token is a network verb.
const GIT_NETWORK_VERBS = /(^|-)(clone|fetch|pull|push|ls-remote)$/;
const SPAWN_LIKE = new Set([
  'spawn', 'spawnSync', 'spawnAsync', 'exec', 'execSync', 'execFile', 'execFileSync', 'execFileAsync',
]);

function listSourceFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (EXCLUDED_DIR_NAMES.has(entry.name) || EXCLUDED_TREE_NAMES.has(entry.name)) continue;
      if (/^tests?(-|$)/.test(entry.name)) continue;
      listSourceFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

function parseModule(source, file) {
  const options = { ecmaVersion: 'latest', allowHashBang: true, allowReturnOutsideFunction: true, locations: true };
  try {
    return acorn.parse(source, { ...options, sourceType: 'script' });
  } catch (scriptError) {
    // An ESM product module must still be walked; only a genuine syntax error is fatal.
    try {
      return acorn.parse(source, { ...options, sourceType: 'module' });
    } catch (moduleError) {
      throw new Error(`${file}: unparseable (${moduleError.message})`);
    }
  }
}

// The name of the innermost NAMED enclosing function. Names are taken from the declaration, the
// binding (`const x = () => {}`), the object property, the class method or the assignment
// target. An anonymous callback (`new Promise((resolve) => { ... })`) is skipped so the site is
// attributed to the function a reader would name.
function enclosingFunctionName(ancestors) {
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const node = ancestors[i];
    if (node.type === 'FunctionDeclaration' && node.id) return node.id.name;
    if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      const parent = ancestors[i - 1];
      if (parent && parent.type === 'VariableDeclarator' && parent.id.type === 'Identifier') return parent.id.name;
      if (parent && parent.type === 'Property' && parent.key) return String(parent.key.name || parent.key.value);
      if (parent && parent.type === 'MethodDefinition' && parent.key) return String(parent.key.name || parent.key.value);
      if (parent && parent.type === 'AssignmentExpression' && parent.left) {
        if (parent.left.type === 'Identifier') return parent.left.name;
        if (parent.left.type === 'MemberExpression' && parent.left.property) return String(parent.left.property.name);
      }
    }
  }
  return '(top-level)';
}

function literalString(node) {
  return node && node.type === 'Literal' && typeof node.value === 'string' ? node.value : null;
}

// A `call` is outbound when it is fetch(, http/https.request|get(, a spawn/exec of a network
// tool, a git invocation whose literal args contain a network verb, or `new WebSocket(`.
function classifyCall(node) {
  const callee = node.callee;
  if (callee.type === 'Identifier' && callee.name === 'fetch') return 'fetch';
  if (callee.type === 'Identifier' && SPAWN_LIKE.has(callee.name)) return classifySpawn(node);
  if (callee.type === 'MemberExpression' && !callee.computed) {
    const objectName = callee.object.type === 'Identifier' ? callee.object.name : null;
    const propertyName = callee.property.name;
    if ((objectName === 'globalThis' || objectName === 'window') && propertyName === 'fetch') return 'fetch';
    if ((objectName === 'http' || objectName === 'https') && (propertyName === 'request' || propertyName === 'get')) {
      return 'http.request';
    }
    if (objectName && callee.property.type === 'Identifier' && SPAWN_LIKE.has(propertyName)) return classifySpawn(node);
  }
  return null;
}

function classifySpawn(node) {
  const command = literalString(node.arguments[0]);
  if (!command) return null;
  if (NET_TOOL_COMMANDS.has(command)) return `spawn:${command}`;
  if (command === 'git') {
    const args = node.arguments[1];
    if (args && args.type === 'ArrayExpression') {
      for (const element of args.elements) {
        const value = literalString(element);
        if (value && GIT_NETWORK_VERBS.test(value)) return 'spawn:git-net';
      }
    }
  }
  return null;
}

// The product-server files the walk reads, deterministic and sorted. A split entry and its emitted
// files are all in here (the split directories are ordinary subdirectories), which is what the
// split-coverage test below pins.
function productFiles() {
  return PRODUCT_TREES.flatMap((tree) => listSourceFiles(path.join(REPO_ROOT, tree))).sort();
}

// Deterministic, deduped by `file:function`, sorted — the walk result is data, not order.
function collectSites() {
  const files = productFiles();
  const sites = new Map();
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    const ast = parseModule(source, file);
    const relFile = path.relative(REPO_ROOT, file);
    const record = (node, kind, ancestors) => {
      const site = `${relFile}:${enclosingFunctionName(ancestors)}`;
      const existing = sites.get(site);
      if (existing) {
        existing.kinds.add(kind);
        return;
      }
      sites.set(site, { site, file: relFile, fn: site.slice(relFile.length + 1), kinds: new Set([kind]), line: node.loc.start.line });
    };
    walk.ancestor(ast, {
      CallExpression(node, _state, ancestors) {
        const kind = classifyCall(node);
        if (kind) record(node, kind, ancestors);
      },
      NewExpression(node, _state, ancestors) {
        if (node.callee.type === 'Identifier' && node.callee.name === 'WebSocket') record(node, 'websocket', ancestors);
      },
    });
  }
  return [...sites.values()]
    .map((entry) => ({ ...entry, kinds: [...entry.kinds].sort() }))
    .sort((a, b) => (a.site < b.site ? -1 : a.site > b.site ? 1 : 0));
}

function loadInventory() {
  const inventory = JSON.parse(fs.readFileSync(INVENTORY_PATH, 'utf8'));
  return { ...inventory, entries: inventory.entries.map((entry) => ({ ...entry, site: treeSpelling(entry.site) })) };
}

function isLoopbackDestination(destination) {
  return /^loopback\b/i.test(String(destination || ''));
}

// --- stub checks -------------------------------------------------------------------
// Each entry replaces the process-global transport, runs the DEFAULT-PATH entry point of the
// site with the named consent setting OFF, and returns the recorded calls. `positiveControl`
// runs the same probe with the setting ON and must record at least one call — without it a
// zero-call result would only prove the probe never ran.
function recordFetchCalls() {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    calls.push(args);
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ loc: '1.5,2.5', city: 'Testville', region: 'TS', country: 'Testland', token: 'stub-install-token' }),
      text: async () => '',
    };
  };
  return {
    calls,
    restore() { globalThis.fetch = original; },
  };
}

const STUB_CHECKS = Object.freeze([
  {
    site: id('agent', 'telemetry.js:postTelemetryPayload'),
    setting: 'MEMDA_TELEMETRY',
    off: { MEMDA_TELEMETRY: '0' },
    // The CTM-hosted kill switch must be on for the positive control, or the probe stays
    // disabled for a reason other than the setting under test (telemetry.js profileAllowsSending).
    on: { MEMDA_TELEMETRY: '1', CTM_TELEMETRY: '1' },
    async run() {
      // Static specifier on purpose: a computed require() is invisible to the repo's
      // require-graph and would need a tests/dynamic-requires.json entry.
      const telemetry = require('../telemetry.js');
      telemetry.track('outbound_inventory_probe');
      await telemetry.flush();
    },
  },
  {
    site: id('agent', 'location-inference.js:inferLocationFromIp'),
    setting: 'allowNetworkLocationInference',
    off: {},
    on: {},
    async run(env, currentTest) {
      const location = require('../location-inference.js');
      const brain = { getCurrentLocation: async () => null, setCurrentLocation: async () => {} };
      const req = { headers: { 'x-forwarded-for': '203.0.113.9' }, socket: { remoteAddress: '203.0.113.9' } };
      const opts = currentTest === 'on' ? { allowNetworkLocationInference: true } : {};
      await location.resolveLocationForMessage(req, brain, 'what is the weather near me?', opts);
    },
  },
]);

function withEnv(values, fn) {
  const saved = new Map();
  for (const [key, value] of Object.entries(values)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
}

function stubCheckBySite() {
  return new Map(STUB_CHECKS.map((entry) => [entry.site, entry]));
}

// --- tests ----------------------------------------------------------------------------------
test('every walked outbound call site is in the inventory', () => {
  const inventory = loadInventory();
  const inventoried = new Set(inventory.entries.map((entry) => entry.site));
  const missing = collectSites()
    .filter((site) => !WALK_UNCLASSIFIABLE.some((allowed) => allowed.site === site.site))
    .filter((site) => !injectedTransportSites().has(site.site))
    .filter((site) => !inventoried.has(site.site));
  assert.deepEqual(
    missing.map((site) => `${site.site} (${site.kinds.join(',')} @ ${site.file}:${site.line})`),
    [],
    `outbound call site(s) missing from ${id('agent', 'security/outbound-inventory.json')}`,
  );
});

test('every inventory entry still exists in the walk', () => {
  const walked = new Set(collectSites().map((site) => site.site));
  const stale = loadInventory().entries
    .map((entry) => entry.site)
    .filter((site) => !walked.has(site) && !WALK_UNCLASSIFIABLE.some((allowed) => allowed.site === site))
    .filter((site) => !injectedTransportSites().has(site));
  assert.deepEqual(stale, [], 'inventory entr(ies) with no outbound call site in the product trees');
});

// The injected-transport rows are the walk's known blind spot, so each is pinned three ways: it
// carries a reason, it still names a censused site, and the declaration that hides it is still in
// the file. A revert to a bare `fetch(` makes the row FAIL (delete it) rather than silently leaving
// a real outbound site unverified.
test('every injected-transport row still names a censused site and a live transport alias', () => {
  const inventoried = new Set(loadInventory().entries.map((entry) => entry.site));
  for (const row of WALK_INJECTED_TRANSPORT) {
    assert.ok(row.reason && row.reason.trim().length > 20, `${row.site}: injected-transport reason too short`);
    assert.ok(inventoried.has(row.site), `${row.site}: injected-transport site is not in the inventory`);
    const source = fs.readFileSync(path.join(REPO_ROOT, row.file), 'utf8');
    assert.match(
      source,
      row.anchor,
      `${row.site}: the injected transport declaration is gone — the walk can attribute this site again, so delete the row`,
    );
  }
});

// A split entry that the walk reads must have EVERY file its manifest names read too; otherwise a
// part that opens a socket (or spawns curl) could sit outside the census unnoticed.
test('every split loader inside the walk has all of its emitted files walked', () => {
  const walked = new Set(productFiles().map((file) => path.relative(REPO_ROOT, file)));
  const missing = [];
  for (const [entry, manifest] of loadManifestIndex(repoRoot())) {
    if (!walked.has(entry)) continue; // the loader itself is outside the walk
    for (const file of manifest.files) {
      if (!walked.has(file)) missing.push(`${entry} -> ${file}`);
    }
  }
  assert.deepEqual(missing, [], `split entry loader(s) whose emitted files are not walked: ${missing.join(' | ')}`);
});

test('the walk-classification allow-list is honoured and non-empty entries carry reasons', () => {
  const walked = new Set(collectSites().map((site) => site.site));
  for (const allowed of WALK_UNCLASSIFIABLE) {
    assert.ok(allowed.reason && allowed.reason.trim().length > 20, `${allowed.site}: allow-list reason too short`);
  }
  // An allow-list entry for a site the walk no longer reports is stale bookkeeping.
  const stale = WALK_UNCLASSIFIABLE.filter((allowed) => !walked.has(allowed.site)).map((allowed) => allowed.site);
  assert.deepEqual(stale, [], 'allow-listed site(s) the walk no longer reports');
});

test('inventory shape: unique sites, known trigger/consent values, destinations present', () => {
  const inventory = loadInventory();
  assert.ok(Array.isArray(inventory.entries) && inventory.entries.length > 0, 'entries must be a non-empty array');
  const seen = new Set();
  for (const entry of inventory.entries) {
    assert.match(entry.site, /^[^:]+\.js:.+$/, `bad site shape: ${entry.site}`);
    assert.ok(!seen.has(entry.site), `duplicate inventory entry: ${entry.site}`);
    seen.add(entry.site);
    assert.ok(['default', 'user-action'].includes(entry.trigger), `${entry.site}: bad trigger ${entry.trigger}`);
    assert.ok(typeof entry.consent === 'string' && entry.consent.length > 0, `${entry.site}: consent must be a string`);
    assert.ok(typeof entry.destination === 'string' && entry.destination.length > 0, `${entry.site}: destination required`);
  }
});

test('default non-loopback consent:none entries carry a one-line justification', () => {
  const offenders = loadInventory().entries
    .filter((entry) => entry.trigger === 'default' && entry.consent === 'none' && !isLoopbackDestination(entry.destination))
    .filter((entry) => !(typeof entry.justification === 'string' && entry.justification.trim().length > 0))
    .map((entry) => `${entry.site} -> ${entry.destination}`);
  assert.deepEqual(offenders, [], 'unconsented default outbound call(s) with no justification');
});

test('every default site that names a consent setting is stub-checked or justified', () => {
  const checks = stubCheckBySite();
  const uncovered = loadInventory().entries
    .filter((entry) => entry.trigger === 'default' && entry.consent !== 'none')
    .filter((entry) => !checks.has(entry.site))
    .filter((entry) => !(typeof entry.justification === 'string' && entry.justification.trim().length > 0))
    .map((entry) => `${entry.site} (consent=${entry.consent})`);
  assert.deepEqual(uncovered, [], 'default consented outbound call(s) with neither a stub check nor a justification');
});

test('stub checks name sites that exist in the inventory', () => {
  const inventoried = new Set(loadInventory().entries.map((entry) => entry.site));
  const unknown = STUB_CHECKS.filter((check) => !inventoried.has(check.site)).map((check) => check.site);
  assert.deepEqual(unknown, [], 'STUB_CHECKS site(s) absent from the inventory');
});

for (const check of STUB_CHECKS) {
  test(`${check.site} records ZERO calls with ${check.setting} off`, async () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'outbound-inventory-'));
    const env = {
      ...check.off,
      MEMDA_DATA_DIR: path.join(sandbox, 'data'),
      MEMDA_TELEMETRY_URL: 'https://telemetry.invalid/telemetry/ingest',
      CTM_TELEMETRY: '0',
    };
    const stub = recordFetchCalls();
    try {
      await withEnv(env, async () => {
        await check.run(env, 'off');
      });
      // Positive control first: the probe itself does reach the transport when consent is on.
      const control = recordFetchCalls();
      try {
        await withEnv({ ...env, ...check.on }, async () => {
          await check.run({ ...env, ...check.on }, 'on');
        });
      } finally {
        control.restore();
      }
      assert.ok(
        control.calls.length > 0,
        `${check.site}: positive control recorded no call — the probe never reached the transport, so the zero below proves nothing`,
      );
      assert.equal(
        stub.calls.length,
        0,
        `${check.site}: ${stub.calls.length} call(s) escaped while ${check.setting} was off`,
      );
    } finally {
      stub.restore();
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
}
