// @test-inputs: ../lib/migrate/integrations.js ../lib/migrate/ ../lib/migrate/plan-stage.js ../lib/brand.js ../lib/mcp-registrations.js
'use strict';

// The client-integration step (packages/installer/lib/migrate/integrations.js). Every scenario runs in
// a temp sandbox HOME; nothing outside it is read or written, and `launchctl`/`systemctl` is never
// run (the injected exec is a recording fake that must stay empty). The fixture is BUILT from
// brand.js LEGACY and driven with an injected export pair, so no legacy brand literal appears here.
//
// This step fabricates no current-brand entry: the current install's own boot writers do that (see the
// module header), so apply only takes pre-migration backups of the binding files, and the
// boot-write scenarios below simulate that writer landing between apply and rollback/finalize.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { LEGACY: B, renameSpelling } = require('../lib/brand');
const { TARGETS } = require('../lib/mcp-registrations');
const integrations = require('../lib/migrate/integrations');
const { runMigrate } = require('../lib/migrate');
const { planStageRefusals, integrationPlanRefusals } = require('../lib/migrate/plan-stage');
const { tmpDir, stoppedCheckout } = require('./helpers');

// brand.js CURRENT as the oss export rewrites it, positionally aligned with LEGACY.spellings.
const EXPORT_SPELLINGS = Object.freeze([
  'Memda', 'Memda', 'Memda', 'Memda', 'Memda',
  'MEMDA', 'MEMDA', 'MEMDA',
  'memda', 'memda', 'memda', 'memda',
]);
const cur = (value) => renameSpelling(value, B.spellings, EXPORT_SPELLINGS);

// The injected pair the export will pass through: every name differs from the legacy one it derives from.
const CUR = Object.freeze({
  homeDirName: cur(B.homeDirName),
  spellings: EXPORT_SPELLINGS,
  brainDbFile: cur(B.brainDbFile),
  brainIdentityFile: cur(B.brainIdentityFile),
  identityPrefix: cur(B.identityPrefix),
  routingMarkers: Object.freeze(B.routingMarkers.map(cur)),
  serviceLabel: cur(B.serviceLabel),
  hotkeyLabel: cur(B.hotkeyLabel),
  hotkeyBundleId: cur(B.hotkeyBundleId),
  relayClientLabel: cur(B.relayClientLabel),
  binDirName: cur(B.binDirName),
  mcpServerName: cur(B.mcpServerName),
});

const jsonText = (doc) => `${JSON.stringify(doc, null, 2)}\n`;

// ── fixture ──────────────────────────────────────────────────────────────────────────────────────

function instructionFile(title) {
  const [begin, end] = B.routingMarkers;
  return [
    `# ${title}`,
    '',
    'Prose the user wrote themselves.',
    '',
    begin,
    `Route memory questions to the \`${B.mcpServerName}\` MCP server under ~/${B.homeDirName}.`,
    end,
    '',
    '## Trailing section',
    '',
  ].join('\n');
}

/** Seed a sandbox HOME with the rows 5-9 shapes, one foreign entry and one hand-commented file. */
function seed(home) {
  const legacyRoot = path.join(home, B.homeDirName);
  const shimDir = path.join(legacyRoot, B.binDirName);
  const bridge = path.join(legacyRoot, 'packages', 'agent', 'bin', 'mcp-stdio.js');
  const shim = path.join(shimDir, 'ctm-hook-3456');
  const files = {
    '.claude.json': jsonText({
      mcpServers: {
        [B.mcpServerName]: { command: '/opt/node/bin/node', args: [bridge] },
        'user-own': { command: 'node', args: ['/opt/other/thing.js'] },
      },
      unrelatedTopLevel: { theme: 'dark', telemetry: false },
    }),
    '.codex/config.toml': [
      '# Codex config — kept by hand, do not reformat',
      'model = "gpt-5"',
      `notify = [${JSON.stringify(shim)}, "codex-notify", "3456", "stop"]`,
      '',
      '[features]',
      'web_search = true',
      '',
      `[mcp_servers."${B.mcpServerName}"]`,
      'command = "/opt/node/bin/node"',
      `args = [${JSON.stringify(bridge)}]`,
      'env_vars = ["CTM_SESSION_ID"]',
      'enabled = true',
      '',
      '[project]',
      'trust = true',
      '',
    ].join('\n'),
    // The foreign one: the legacy name points at somebody else's server, so this step must not touch it.
    '.cursor/mcp.json': jsonText({
      mcpServers: { [B.mcpServerName]: { command: 'node', args: ['/opt/other/bin/thing.js'] } },
    }),
    '.codeium/windsurf/mcp_config.json': jsonText({
      mcpServers: { [B.mcpServerName]: { command: '/opt/node/bin/node', args: [bridge], disabled: false } },
    }),
    'Library/Application Support/Claude/claude_desktop_config.json': jsonText({
      mcpServers: { [B.mcpServerName]: { command: '/opt/node/bin/node', args: [bridge] } },
      globalShortcut: 'Cmd+Space',
    }),
    // Two legacy hook shapes live in the wild: the home shim form (<home>/<legacy>/bin/...) that
    // agent-hooks-shim.js:30 writes, and the brand-free repo form buildHookCommand
    // (agent-hooks-installer.js:47-50) has always written -- `node "<repo>/bin/claude-hook.js" ...`.
    // Neither spells the brand; this step's ownership test can only see the first one.
    '.claude/settings.json': jsonText({
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: `node ${JSON.stringify(path.join(shimDir, 'claude-hook.js'))} 3456 stop` }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: `node ${JSON.stringify(path.join('/opt/checkout', 'packages', 'ctm', 'bin', 'claude-hook.js'))} 3456 start` }] }],
      },
      permissions: { allow: ['Bash(git status)'] },
    }),
    '.claude/CLAUDE.md': instructionFile('Claude notes'),
    '.codex/AGENTS.md': instructionFile('Codex notes'),
    [path.join(B.homeDirName, B.binDirName, 'ctm-hook-3456')]: '#!/bin/sh\necho hook\n',
  };
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(home, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text, 'utf8');
  }
}

/**
 * What the CURRENT install's boot writers do to the same files, from their own paths: the agent
 * server adds its own `[mcp_servers."<current>"]` table / JSON entry and its own instruction block
 * (packages/agent/lib/mcp-integration.js:1586 ensureMcpIntegrations), CTM rewrites the Codex notify line and
 * the settings.json hook command and writes its own shim under `<home>/<current.homeDirName>/bin`.
 */
function bootWrite(home) {
  const root = path.join(home, CUR.homeDirName);
  const bridge = path.join(root, 'source', 'packages', 'agent', 'bin', 'mcp-stdio.js');
  const shim = path.join(root, CUR.binDirName, 'ctm-hook-3456');

  for (const rel of ['.claude.json', '.codeium/windsurf/mcp_config.json', 'Library/Application Support/Claude/claude_desktop_config.json']) {
    const doc = JSON.parse(read(home, rel));
    doc.mcpServers[CUR.mcpServerName] = { command: '/opt/node/bin/node', args: [bridge] };
    fs.writeFileSync(path.join(home, rel), jsonText(doc));
  }

  const lines = read(home, '.codex/config.toml').split('\n').filter((l) => !/^notify\s*=/.test(l));
  lines.splice(1, 0, `notify = [${JSON.stringify(shim)}, "codex-notify", "3456", "stop"]`);
  fs.writeFileSync(path.join(home, '.codex/config.toml'), `${lines.join('\n')}\n`
    + `[mcp_servers."${CUR.mcpServerName}"]\ncommand = "/opt/node/bin/node"\n`
    + `args = [${JSON.stringify(bridge)}]\nenabled = true\n`);

  for (const rel of ['.claude/CLAUDE.md', '.codex/AGENTS.md']) {
    fs.writeFileSync(path.join(home, rel), `${read(home, rel)}\n`
      + `${CUR.routingMarkers[0]}\nRoute memory questions to ${CUR.mcpServerName} under ~/${CUR.homeDirName}.\n`
      + `${CUR.routingMarkers[1]}\n`);
  }

  const settings = JSON.parse(read(home, '.claude/settings.json'));
  settings.hooks.Stop[0].hooks[0].command = `node ${JSON.stringify(path.join(root, CUR.binDirName, 'claude-hook.js'))} 3456 stop`;
  fs.writeFileSync(path.join(home, '.claude/settings.json'), jsonText(settings));

  fs.mkdirSync(path.dirname(shim), { recursive: true });
  fs.writeFileSync(shim, '#!/bin/sh\necho hook\n');
}

const read = (home, rel) => fs.readFileSync(path.join(home, rel), 'utf8');
const exists = (home, rel) => fs.existsSync(path.join(home, rel));

function walk(dir, base = dir, out = new Map(), skip = new Set()) {
  for (const name of fs.readdirSync(dir).sort()) {
    if (dir === base && skip.has(name)) continue;
    const abs = path.join(dir, name);
    if (fs.lstatSync(abs).isDirectory()) walk(abs, base, out, skip);
    else out.set(path.relative(base, abs), fs.readFileSync(abs));
  }
  return out;
}

// The sandbox HOME without the migrator's own targetRoot: apply legitimately creates
// <targetRoot>/migrate/backups, and the current install's boot writes <targetRoot>/... too.
const snapshot = (dir, skip = []) => walk(dir, dir, new Map(), new Set(skip));
const treeHash = (dir, skip = []) => {
  const h = crypto.createHash('sha256');
  for (const [rel, bytes] of snapshot(dir, skip)) h.update(rel).update(bytes);
  return h.digest('hex');
};

function fakeExec() {
  const calls = [];
  return { calls, exec: (file, args) => { calls.push([file, ...(args || [])]); return { code: 0, stdout: '', stderr: '' }; } };
}

/** One sandbox HOME plus its targetRoot and a recording exec. */
function setup(t) {
  const home = tmpDir(t);
  const targetRoot = path.join(home, CUR.homeDirName);
  seed(home);
  return { home, targetRoot, run: fakeExec() };
}

const opts = (ctx) => ({ home: ctx.home, targetRoot: ctx.targetRoot, exec: ctx.run.exec, fs, legacy: B, current: CUR });
const planOpts = (ctx) => ({ home: ctx.home, targetRoot: ctx.targetRoot, legacy: B, current: CUR, fs });
const byId = (plan, id) => plan.items.find((i) => i.id === id);

// Every present, owned binding of the fixture: one backup each, and not one byte written.
const BACKED_UP_IDS = [
  'claude-hooks', 'codex-notify', 'instructions-claude', 'instructions-codex',
  'mcp-claude-code-user', 'mcp-claude-desktop', 'mcp-codex', 'mcp-windsurf', 'shim:ctm-hook-3456',
];
const FOREIGN_ID = 'mcp-cursor';
const FOREIGN_ID_FILE = TARGETS[2].file;
const TOUCHED_FILES = [
  '.claude.json', '.codex/config.toml', '.codeium/windsurf/mcp_config.json',
  'Library/Application Support/Claude/claude_desktop_config.json', '.claude/settings.json',
  '.claude/CLAUDE.md', '.codex/AGENTS.md', '.cursor/mcp.json',
  path.join(B.homeDirName, B.binDirName, 'ctm-hook-3456'),
];

// ── plan ────────────────────────────────────────────────────────────

test('plan: covers rows 1-9, marks the foreign entry, refuses nothing, writes nothing', (t) => {
  const ctx = setup(t);
  const before = treeHash(ctx.home);
  const plan = integrations.planIntegrations(planOpts(ctx));

  assert.deepEqual(plan.refusals, []);
  assert.deepEqual(
    plan.items.filter((i) => i.row === 5).map((i) => i.file).sort(),
    TARGETS.map((t) => t.file).sort(),
    'row 5 covers exactly the five client configs mcp-registrations.js lists',
  );
  assert.deepEqual(
    plan.items.filter((i) => i.state === 'present' && i.row >= 5).map((i) => i.id).sort(),
    BACKED_UP_IDS.slice().sort(),
    'exactly the owned present bindings',
  );
  assert.deepEqual(
    plan.items.filter((i) => i.action === 'add-current'), [],
    'the integrations step fabricates no current-brand entry: the boot writer owns every row 5-9 binding',
  );

  assert.equal(byId(plan, FOREIGN_ID).state, 'foreign');
  assert.equal(byId(plan, FOREIGN_ID).action, 'report');
  assert.match(byId(plan, FOREIGN_ID).note, /not ours/);

  // Rows 5, 6, 7, 8 and 9 each name their writer as file:line.
  for (const id of BACKED_UP_IDS) {
    assert.equal(byId(plan, id).action, 'none', id);
    assert.match(byId(plan, id).note, /:\d+/, `${id} names its writer as file:line`);
  }
  for (const id of ['mcp-claude-code-user', 'mcp-codex', 'mcp-windsurf', 'mcp-claude-desktop']) {
    assert.match(byId(plan, id).note, /agent server on boot/, `${id} names the boot writer`);
  }
  for (const id of ['instructions-claude', 'instructions-codex']) {
    assert.match(byId(plan, id).note, /agent server on boot.*reads in the legacy brand/, `${id} names the boot writer and the block brand`);
  }
  for (const [id, label] of [['service-server', B.serviceLabel], ['service-hotkey', B.hotkeyLabel], ['service-relay-client', B.relayClientLabel]]) {
    assert.equal(byId(plan, id).action, 'report', id);
    assert.ok(byId(plan, id).note.includes(label), `${id} names the exact legacy label`);
  }
  for (const i of plan.items) {
    assert.deepEqual(Object.keys(i).sort(), ['action', 'file', 'id', 'kind', 'note', 'row', 'state']);
  }

  assert.equal(treeHash(ctx.home), before, 'plan is read-only');
  assert.deepEqual(ctx.run.calls, [], 'plan never calls exec');
});

test('plan: an unparseable or non-canonical JSON config is refused, never reformatted', (t) => {
  const ctx = setup(t);
  const minified = '{"mcpServers":{"' + B.mcpServerName + '":{"command":"node","args":["/opt/other/bin/thing.js"]}}}';
  fs.writeFileSync(path.join(ctx.home, '.codeium/windsurf/mcp_config.json'), minified);
  const plan = integrations.planIntegrations(planOpts(ctx));

  assert.equal(plan.refusals.length, 1);
  assert.match(plan.refusals[0], /mcp_config\.json: not in canonical JSON form/);
  assert.equal(byId(plan, 'mcp-windsurf').action, 'none');
  assert.equal(byId(plan, 'mcp-windsurf').state, 'absent');

  integrations.applyIntegrations(plan, opts(ctx));
  assert.equal(read(ctx.home, '.codeium/windsurf/mcp_config.json'), minified, 'bytes untouched');
});

// ── apply ───────────────────────────────────────────────────────────────────────────

test('apply: backs up every present owned binding and writes no byte under HOME', (t) => {
  const ctx = setup(t);
  const skip = [CUR.homeDirName]; // the migrator's own targetRoot
  const before = snapshot(ctx.home, skip);
  const plan = integrations.planIntegrations(planOpts(ctx));
  const result = integrations.applyIntegrations(plan, opts(ctx));

  assert.deepEqual(result.applied, [], 'the integrations step writes no current-brand entry');
  assert.deepEqual(result.backedUp.slice().sort(), BACKED_UP_IDS);

  assert.deepEqual(snapshot(ctx.home, skip), before, 'HOME outside the migrator targetRoot is byte-identical');
  for (const rel of TOUCHED_FILES) {
    assert.deepEqual(snapshot(ctx.home, skip).get(rel), before.get(rel), `${rel} byte-identical`);
  }

  for (const id of BACKED_UP_IDS) {
    const backup = path.join(ctx.targetRoot, 'migrate', 'backups', id);
    assert.ok(fs.existsSync(backup), `${id} backed up`);
    assert.equal(fs.statSync(backup).mode & 0o777, 0o600, `${id} backup mode 0600`);
    assert.deepEqual(fs.readFileSync(backup), before.get(byId(plan, id).file), `${id} backup holds the pre-apply bytes`);
  }
  assert.ok(!fs.existsSync(path.join(ctx.targetRoot, 'migrate', 'backups', FOREIGN_ID)), 'a foreign entry is never backed up');
  assert.deepEqual(ctx.run.calls, [], 'rows 5-9 never call exec');
});

// ── rollback after the current install booted ─────────────────────────────────────────────

test('rollback: restores every file byte-for-byte, undoing what the current install wrote', (t) => {
  const ctx = setup(t);
  const skip = [CUR.homeDirName];
  const before = snapshot(ctx.home, skip);
  const plan = integrations.planIntegrations(planOpts(ctx));
  integrations.applyIntegrations(plan, opts(ctx));
  bootWrite(ctx.home);
  assert.notDeepEqual(snapshot(ctx.home, skip), before, 'the boot write changed the sandbox');

  const restored = integrations.rollbackIntegrations(opts(ctx)).restored;
  assert.deepEqual(restored.slice().sort(), BACKED_UP_IDS);
  assert.deepEqual(snapshot(ctx.home, skip), before, 'HOME back to its pre-apply bytes');
  assert.deepEqual(ctx.run.calls, []);
});

// ── finalize ──────────────────────────────────────────────────────────────────────────────

test('finalize: removes the legacy entries only, never a foreign one', (t) => {
  const ctx = setup(t);
  const skip = [CUR.homeDirName];
  const before = snapshot(ctx.home, skip);
  const plan = integrations.planIntegrations(planOpts(ctx));
  integrations.applyIntegrations(plan, opts(ctx));
  const removed = integrations.finalizeIntegrations(plan, opts(ctx)).removed;

  assert.deepEqual(removed.slice().sort(), BACKED_UP_IDS);

  const claude = JSON.parse(read(ctx.home, '.claude.json'));
  assert.equal(claude.mcpServers[B.mcpServerName], undefined, 'legacy JSON entry gone');
  assert.deepEqual(claude.mcpServers['user-own'], { command: 'node', args: ['/opt/other/thing.js'] }, 'unrelated entry stays');
  assert.deepEqual(claude.unrelatedTopLevel, { theme: 'dark', telemetry: false });

  const toml = read(ctx.home, '.codex/config.toml');
  assert.ok(!toml.includes(`[mcp_servers."${B.mcpServerName}"]`), 'legacy TOML table gone');
  assert.ok(!/^notify\s*=/m.test(toml), 'legacy notify line gone');
  assert.ok(toml.includes('# Codex config — kept by hand'), 'comment stays');
  assert.ok(toml.includes('web_search = true') && toml.includes('[project]'), 'unrelated TOML stays');

  for (const rel of ['.claude/CLAUDE.md', '.codex/AGENTS.md']) {
    const text = read(ctx.home, rel);
    assert.ok(!text.includes(B.routingMarkers[0]), `${rel}: legacy block gone`);
    assert.ok(text.includes('Prose the user wrote themselves.'), `${rel}: prose stays`);
    assert.ok(text.includes('## Trailing section'), `${rel}: trailing section stays`);
  }
  assert.ok(!exists(ctx.home, path.join(B.homeDirName, B.binDirName, 'ctm-hook-3456')), 'legacy shim removed');

  // Row 7, reported to the lead: the brand-free repo form is invisible to this step (it points neither
  // into the legacy home nor at a brand spelling). It is the CURRENT install that removes it, by
  // command shape rather than by brand: agent-hooks-installer.js:139-146 isOwnClaudeHook (and
  // agent-hooks-prune.js:48-60) match any checkout's claude-hook.js on the same port.
  const settings = JSON.parse(read(ctx.home, '.claude/settings.json'));
  assert.equal(settings.hooks.Stop, undefined, 'the home-shim form is removed by finalize');
  assert.equal(
    settings.hooks.UserPromptSubmit[0].hooks[0].command,
    `node ${JSON.stringify(path.join('/opt/checkout', 'packages', 'ctm', 'bin', 'claude-hook.js'))} 3456 start`,
    'the brand-free repo form is left untouched by the integrations step',
  );
  assert.deepEqual(settings.permissions, { allow: ['Bash(git status)'] }, 'unrelated settings stay');

  assert.deepEqual(snapshot(ctx.home, skip).get(FOREIGN_ID_FILE), before.get(FOREIGN_ID_FILE), 'foreign config byte-identical');
  assert.deepEqual(ctx.run.calls, []);
});

test('finalize after the current install booted: its entries stay, the single-slot notify line does not', (t) => {
  const ctx = setup(t);
  const plan = integrations.planIntegrations(planOpts(ctx));
  integrations.applyIntegrations(plan, opts(ctx));
  bootWrite(ctx.home);
  const removed = integrations.finalizeIntegrations(plan, opts(ctx)).removed;

  const claude = JSON.parse(read(ctx.home, '.claude.json'));
  assert.equal(claude.mcpServers[B.mcpServerName], undefined, 'legacy JSON entry gone');
  assert.ok(claude.mcpServers[CUR.mcpServerName], 'the entry the boot wrote stays');
  const toml = read(ctx.home, '.codex/config.toml');
  assert.ok(toml.includes(`[mcp_servers."${CUR.mcpServerName}"]`), 'the TOML table the boot wrote stays');
  for (const rel of ['.claude/CLAUDE.md', '.codex/AGENTS.md']) {
    assert.ok(!read(ctx.home, rel).includes(B.routingMarkers[0]), `${rel}: legacy block gone`);
    assert.ok(read(ctx.home, rel).includes(CUR.routingMarkers[0]), `${rel}: the block the boot wrote stays`);
  }
  assert.ok(read(ctx.home, '.claude/settings.json').includes(path.join(CUR.homeDirName, CUR.binDirName)), 'the hook command the boot wrote stays');
  // The Codex `notify` key is single-slot: once the boot rewrote it to the current shim, finalize
  // leaves it (it no longer points into the legacy home).
  assert.ok(!removed.includes('codex-notify'), 'the boot-written notify line is not the legacy one');
  assert.ok(/^notify\s*=/m.test(toml), 'the boot-written notify line stays');
});

// ── idempotency ───────────────────────────────────────────────────────────────────────────

test('apply twice equals apply once, and the backups are never rewritten', (t) => {
  const ctx = setup(t);
  const skip = [CUR.homeDirName];
  const plan = integrations.planIntegrations(planOpts(ctx));
  const hashBefore = treeHash(ctx.home, skip);
  const first = integrations.applyIntegrations(plan, opts(ctx));
  const afterFirst = treeHash(ctx.home, skip);
  const backupsFirst = snapshot(path.join(ctx.targetRoot, 'migrate', 'backups'));

  assert.equal(afterFirst, hashBefore, 'apply wrote no byte under HOME');

  const second = integrations.applyIntegrations(plan, opts(ctx));
  assert.deepEqual(second.applied, [], 'nothing is ever applied');
  assert.deepEqual(second.backedUp.slice().sort(), first.backedUp.slice().sort());
  assert.equal(treeHash(ctx.home, skip), afterFirst, 'second apply changed no byte');
  assert.deepEqual(snapshot(path.join(ctx.targetRoot, 'migrate', 'backups')), backupsFirst, 'backups not rewritten');

  const replan = integrations.planIntegrations(planOpts(ctx));
  assert.deepEqual(replan.items.filter((i) => i.action !== 'none' && i.action !== 'report'), [], 'this step never plans another action');
  integrations.finalizeIntegrations(plan, opts(ctx));
  integrations.rollbackIntegrations(opts(ctx));
  assert.deepEqual(ctx.run.calls, [], 'no exec call in any of the three verbs');
});

// ── the plugin-marketplace bindings ─────────────────────────────────
//
// The three client configs already in the fixture are joined by the `ctm-local` marketplace entries the
// install's own CLI registration writes. They are bindings like this step's own: backed up by apply,
// re-pointed through the run's maps, restored byte-for-byte by rollback and left alone by finalize.

const MARKETPLACE_NAME = 'ctm-local';

/** Add the `ctm-local` entries (`<home>/<legacy home dir>/data/ctm-plugin/...`) to the fixture HOME. */
function seedMarketplaces(home) {
  const legacyDir = path.join(home, B.homeDirName, 'data', 'ctm-plugin');
  const settings = JSON.parse(read(home, '.claude/settings.json'));
  settings.extraKnownMarketplaces = {
    [MARKETPLACE_NAME]: { source: { source: 'directory', path: path.join(legacyDir, 'claude-marketplace') } },
  };
  fs.writeFileSync(path.join(home, '.claude/settings.json'), jsonText(settings));
  const known = path.join(home, '.claude', 'plugins', 'known_marketplaces.json');
  fs.mkdirSync(path.dirname(known), { recursive: true });
  fs.writeFileSync(known, jsonText({
    [MARKETPLACE_NAME]: {
      source: { source: 'directory', path: path.join(legacyDir, 'claude-marketplace') },
      installLocation: path.join(legacyDir, 'claude-marketplace'),
      lastUpdated: '2026-01-01T00:00:00.000Z',
    },
  }));
  const toml = read(home, '.codex/config.toml');
  fs.writeFileSync(path.join(home, '.codex/config.toml'),
    `${toml}\n[marketplaces.${MARKETPLACE_NAME}]\nsource_type = "local"\nsource = ${JSON.stringify(path.join(legacyDir, 'marketplace'))}\n`);
  return { legacyDir, newDir: path.join(home, CUR.homeDirName, 'data', 'ctm-plugin') };
}

test('marketplace: the three bindings are planned, backed up, re-pointed and rolled back', (t) => {
  const ctx = setup(t);
  const { legacyDir, newDir } = seedMarketplaces(ctx.home);
  const skip = [CUR.homeDirName];
  const before = snapshot(ctx.home, skip);
  const beforeTree = treeHash(ctx.home, skip);
  const plan = integrations.planIntegrations(planOpts(ctx));

  assert.deepEqual(plan.items.filter((i) => i.kind === 'marketplace').map((i) => [i.id, i.state, i.action]), [
    ['marketplace-claude-settings', 'present', 'rewrite'],
    ['marketplace-claude-known', 'present', 'rewrite'],
    ['marketplace-codex', 'present', 'rewrite'],
  ]);
  assert.equal(plan.refusals.length, 0);
  for (const rewrite of plan.rewrites) {
    assert.equal(rewrite.from.startsWith(legacyDir), true, rewrite.from);
    assert.equal(rewrite.to.startsWith(newDir), true, rewrite.to);
  }
  assert.equal(treeHash(ctx.home, skip), beforeTree, 'plan writes nothing');

  const result = integrations.applyIntegrations(plan, opts(ctx));
  assert.deepEqual(result.applied.sort(), ['marketplace-claude-known', 'marketplace-claude-settings', 'marketplace-codex']);
  // This step's bindings are still backed up, and the marketplace files are the only ones whose bytes moved.
  for (const id of BACKED_UP_IDS) assert.ok(result.backedUp.includes(id), `${id} backed up`);
  assert.equal(read(ctx.home, '.claude.json'), before.get('.claude.json').toString(), 'an integrations binding file is untouched');
  assert.equal(read(ctx.home, '.claude/settings.json').includes('extraKnownMarketplaces'), true);
  assert.equal(read(ctx.home, '.codex/config.toml').includes(newDir), true);
  assert.equal(read(ctx.home, '.codex/config.toml').includes(legacyDir), false, 'no legacy path is left');

  const restored = integrations.rollbackIntegrations(opts(ctx)).restored;
  assert.deepEqual(restored.slice().sort(), [...BACKED_UP_IDS, 'marketplace-claude-known', 'marketplace-claude-settings', 'marketplace-codex'].sort());
  assert.deepEqual(snapshot(ctx.home, skip), before, 'HOME back to its pre-apply bytes');
});

test('marketplace: finalize leaves a re-pointed entry alone', (t) => {
  const ctx = setup(t);
  const { newDir } = seedMarketplaces(ctx.home);
  const plan = integrations.planIntegrations(planOpts(ctx));
  integrations.applyIntegrations(plan, opts(ctx));
  const pointPath = JSON.parse(read(ctx.home, '.claude/settings.json')).extraKnownMarketplaces[MARKETPLACE_NAME].source.path;
  const knownPath = JSON.parse(read(ctx.home, '.claude/plugins/known_marketplaces.json'))[MARKETPLACE_NAME].source.path;

  // Finalize removes this step's legacy entries (that is its job) and never touches the marketplace rows.
  assert.deepEqual(integrations.finalizeIntegrations(plan, opts(ctx)).removed.slice().sort(), BACKED_UP_IDS);
  assert.equal(JSON.parse(read(ctx.home, '.claude/settings.json')).extraKnownMarketplaces[MARKETPLACE_NAME].source.path, pointPath);
  assert.equal(JSON.parse(read(ctx.home, '.claude/plugins/known_marketplaces.json'))[MARKETPLACE_NAME].source.path, knownPath);
  assert.equal(knownPath.startsWith(newDir), true);
  assert.ok(read(ctx.home, '.codex/config.toml').includes(`[marketplaces.${MARKETPLACE_NAME}]`));
});

// ── the brand.js contract ──────────────────────────────────────────────────────────────────

test('brand.js: the integrations fields exist, and three of them carry no brand spelling', () => {
  for (const key of ['serviceLabel', 'hotkeyLabel', 'hotkeyBundleId', 'relayClientLabel', 'binDirName']) {
    assert.equal(typeof B[key], 'string', key);
    assert.ok(B[key].length > 0, key);
  }
  assert.equal(B.routingMarkers.length, 2);
  assert.notEqual(cur(B.serviceLabel), B.serviceLabel);
  assert.notEqual(cur(B.hotkeyBundleId), B.hotkeyBundleId);
  assert.notEqual(cur(B.mcpServerName), B.mcpServerName);
  assert.notEqual(cur(B.routingMarkers[0]), B.routingMarkers[0]);
  // These three carry no brand spelling, so their CURRENT equals LEGACY.
  assert.equal(cur(B.hotkeyLabel), B.hotkeyLabel);
  assert.equal(cur(B.relayClientLabel), B.relayClientLabel);
  assert.equal(cur(B.binDirName), B.binDirName);
});

// ── the integrations refusal surfaces at PLAN time ────────────────────────────────────────────────
//
// The integrations step refuses a client config it will not reformat (`readJsonConfig`), but by then an
// `--apply --from-staged` run has already renamed the staged target onto the real home, so a fixable
// input problem forced a full rollback. The SAME plan is computed at the plan stage
// (lib/migrate/plan-stage.js `planIdentityForRun`) and its refusals refuse a real `--apply` BEFORE the
// first write and before the from-staged rename; the integrations step keeps its own check as a last
// guard. These tests drive a whole RUN with the REAL integrations module (no `integrations` option is
// injected, so the run loads integrations.js itself and the refusal is that module's own
// `readJsonConfig`).
//
// The run is wholly in-process with a fixture HOME: `homedir` is the fixture, so `resolveRunSeams`
// treats it as a HOME this run does not own (`realHome` false) and falls back to its inert service and
// exec defaults -- it cannot reach this machine's service manager, and nothing outside the temp dir is
// touched. This is the repo's own definition of "not a real apply" (the same shape
// tests/migrate-identity-report.test.js and tests/migrate-pinned-defaults.test.js use).

/** A machine HOME holding the legacy install to migrate FROM; the client configs are seeded per case. */
function runFixture(t) {
  const machineHome = tmpDir(t, 'migrate-integrations-run-');
  const sourceRoot = path.join(machineHome, B.homeDirName);
  fs.mkdirSync(path.join(sourceRoot, 'data'), { recursive: true });
  // The legacy env states the two default-changed settings, so the plan-stage pinned-defaults
  // rule stays quiet and the integrations refusal is the only one under test.
  fs.writeFileSync(path.join(sourceRoot, 'data', '.env'),
    'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');
  return { machineHome, sourceRoot };
}

const runOpts = (f, extra = {}) => ({
  from: f.sourceRoot,
  home: f.machineHome,
  homedir: f.machineHome,
  brand: { legacy: B, current: CUR },
  verb: 'apply',
  log: () => {},
  ...stoppedCheckout(f.machineHome),
  ...extra,
});

test('run: a non-canonical client config refuses at the PLAN stage, naming the file, before any write', async (t) => {
  const f = runFixture(t);
  const minified = `{"mcpServers":{"${B.mcpServerName}":{"command":"node","args":["/opt/other/bin/thing.js"]}}}`;
  fs.mkdirSync(path.join(f.machineHome, '.cursor'), { recursive: true });
  fs.writeFileSync(path.join(f.machineHome, '.cursor', 'mcp.json'), minified);
  const targetRoot = path.join(f.machineHome, CUR.homeDirName);

  const result = await runMigrate(runOpts(f));

  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  const text = result.refusals.join('\n');
  assert.match(text, /integrations: \.cursor\/mcp\.json: not in canonical JSON form \(refusing to reformat\)/);
  assert.match(text, /fix the file \(write it as canonical JSON\) or remove it, then re-run/);
  assert.equal(fs.readFileSync(path.join(f.machineHome, '.cursor', 'mcp.json'), 'utf8'), minified, 'the refused config is never reformatted');
  assert.equal(fs.existsSync(targetRoot), false, 'refused at the plan stage: nothing written under --home, not even the target root');
});

test('run: a canonical client config does not refuse at the plan stage', async (t) => {
  const f = runFixture(t);
  fs.mkdirSync(path.join(f.machineHome, '.cursor'), { recursive: true });
  fs.writeFileSync(path.join(f.machineHome, '.cursor', 'mcp.json'), jsonText({
    mcpServers: { [B.mcpServerName]: { command: 'node', args: ['/opt/other/bin/thing.js'] } },
  }));

  const result = await runMigrate(runOpts(f));

  assert.notEqual(result.exitCode, 1, result.refusals.join(' | '));
  assert.equal(result.refusals.some((line) => /canonical JSON form/.test(line)), false, result.refusals.join(' | '));
});

test('plan-stage: the integrations refusal is gated to a real apply', () => {
  const refusal = '.cursor/mcp.json: not in canonical JSON form (refusing to reformat)';
  const result = { integrationPlanRefusals: [refusal], pinnedDefaults: [], dryRun: false };
  const pinPlan = { unresolved: [] };

  // A real `--apply` surfaces the plan's refusal, in the shared "name the file, say how to fix it" form.
  const real = planStageRefusals({ result, pinPlan, verb: 'apply', sandbox: false, identity: null });
  assert.deepEqual(real, [`integrations: ${refusal}; fix the file (write it as canonical JSON) or remove it, then re-run`]);

  // The data-only verbs, a `--sandbox` and a `--dry-run` keep the step's loud note instead: nothing is
  // renamed onto the real home, so there is no rollback to force.
  for (const opts of [
    { verb: 'apply', sandbox: true },
    { verb: 'apply', sandbox: false, dryRun: true },
    { verb: 'sync', sandbox: false },
  ]) {
    const r = { ...result, dryRun: Boolean(opts.dryRun) };
    assert.deepEqual(planStageRefusals({ result: r, pinPlan, verb: opts.verb, sandbox: opts.sandbox, identity: null }), []);
  }

  // No plan refusals -> nothing added, and the formatter never invents a line for an empty list.
  assert.deepEqual(planStageRefusals({ result: { ...result, integrationPlanRefusals: [] }, pinPlan, verb: 'apply', sandbox: false, identity: null }), []);
  assert.deepEqual(integrationPlanRefusals([]), []);
  assert.deepEqual(integrationPlanRefusals(undefined), []);
});
