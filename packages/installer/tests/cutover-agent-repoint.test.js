// @test-inputs: ../lib/cutover/agent-repoint.js ../lib/brand.js ../lib/args.js ../lib/mcp-registrations.js
'use strict';

// CB-22: the agent re-point (packages/installer/lib/cutover/agent-repoint.js and its CLI verb). Everything
// runs against a temp HOME: no real HOME, no service, no port, no network. The brand pair is a
// SYNTHETIC export pair -- inside this tools tree CURRENT == LEGACY, so every rename would be the
// identity and nothing would be proven.
//
// The one exception is the encoder parity test: it requires CTM's own resume-cwd module from the
// repo (through projectDirs(), never a literal) and holds this port equal to it over 20 paths,
// including one past the 200-char cap.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { LEGACY, renameSpelling } = require('../lib/brand');
const AR = require('../lib/cutover/agent-repoint');
const { parseArgs, UsageError } = require('../lib/args');
const { main } = require('../bin/create-memda');
const { tmpDir, fakeDeps } = require('./helpers');
// The checkout layout resolves through the layout table, never a literal: the oss export moves
// CTM's directory (`tools/lib-repo-layout.js`), and this test must follow it.
const { REPO_ROOT, projectDirs } = require('../../../tools/lib-repo-layout.js');

// brand.js CURRENT as the oss export rewrites it, positionally aligned with LEGACY.spellings (the
// same idiom the migrate and switch tests use).
const EXPORT_SPELLINGS = Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']);
const cur = (value) => renameSpelling(value, LEGACY.spellings, EXPORT_SPELLINGS);
const BRAND = Object.freeze({
  legacy: LEGACY,
  current: Object.freeze({
    ...LEGACY,
    homeDirName: '.memda',
    spellings: EXPORT_SPELLINGS,
    mcpServerName: cur(LEGACY.mcpServerName),
    mcpToolNames: Object.freeze(LEGACY.mcpToolNames.map(cur)),
    routingMarkers: Object.freeze(LEGACY.routingMarkers.map(cur)),
  }),
});

const LEGACY_SERVER = LEGACY.mcpServerName; // 'memda'
const LEGACY_SERVER_UNDERSCORED = LEGACY_SERVER.replace(/[^A-Za-z0-9_]/g, '_'); // 'memda'
const CURRENT_SERVER = BRAND.current.mcpServerName; // 'memda'
// A brand-spelled registry tool name, and its twin in the other brand.
const BRAND_TOOL = LEGACY.mcpToolNames.find((name) => renameSpelling(name, LEGACY.spellings, EXPORT_SPELLINGS) !== name);
const BRAND_TOOL_CURRENT = renameSpelling(BRAND_TOOL, LEGACY.spellings, EXPORT_SPELLINGS);

// ---- helpers -----------------------------------------------------------------------------------

function write(file, text, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, mode === undefined ? undefined : { mode });
  // writeFileSync's `mode` is masked by the process umask (0600 under the nightly's `umask 077`),
  // so an explicit chmod pins the fixture's mode; the copy-under-test then carries it exactly.
  if (mode !== undefined) fs.chmodSync(file, mode);
  return file;
}

const jsonText = (doc) => `${JSON.stringify(doc, null, 2)}\n`;
const readText = (file) => fs.readFileSync(file, 'utf8');
const readJson = (file) => JSON.parse(readText(file));

/** sha256 of every path (and directory) under `root`, minus the trees the run may leave behind. */
function treeHash(root, skip = []) {
  const out = [];
  const skipped = (full) => skip.some((prefix) => full === prefix || full.startsWith(`${prefix}${path.sep}`));
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      if (skipped(full)) continue;
      const stat = fs.lstatSync(full);
      const rel = path.relative(root, full);
      if (stat.isDirectory()) {
        out.push(`${rel}/`);
        walk(full);
      } else {
        out.push(`${rel} ${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`);
      }
    }
  };
  walk(root);
  return out.join('\n');
}

/**
 * A temp HOME with every artifact the verb touches: the sandbox marker, two checkouts (one with an
 * agent worktree), the legacy project dirs (repo root + worktree), `settings.json` with the legacy
 * permission globs, BOTH MCP server entries and BOTH instruction blocks.
 */
function world(t, { marker = true } = {}) {
  const home = tmpDir(t, 'cw-repoint-');
  const legacyCheckout = path.join(home, 'co-legacy');
  const checkout = path.join(home, 'co-new');
  const worktree = path.join(legacyCheckout, '.claude', 'worktrees', 'wt-1');
  fs.mkdirSync(worktree, { recursive: true });
  fs.mkdirSync(checkout, { recursive: true });
  write(path.join(worktree, 'note.md'), 'sandbox worktree note\n');

  const projects = path.join(home, '.claude', 'projects');
  const dirs = {
    legacy: path.join(projects, AR.encodeClaudeProjectDir(legacyCheckout, fs)),
    next: path.join(projects, AR.encodeClaudeProjectDir(checkout, fs)),
    legacyWorktree: path.join(projects, AR.encodeClaudeProjectDir(worktree, fs)),
    nextWorktree: path.join(projects, AR.encodeClaudeProjectDir(path.join(checkout, '.claude', 'worktrees', 'wt-1'), fs)),
  };
  write(path.join(dirs.legacy, 'memory', 'MEMORY.md'), '# memory\n\nsandbox repo-root memory\n', 0o644);
  // A private mode on the transcript: the copy must keep it, and the rollback must not widen it.
  write(path.join(dirs.legacy, 'session.jsonl'), '{"type":"user","message":"sandbox"}\n', 0o600);
  write(path.join(dirs.legacyWorktree, 'memory', 'MEMORY.md'), '# memory\n\nsandbox worktree memory\n', 0o644);

  const files = {
    settings: path.join(home, '.claude', 'settings.json'),
    claudeJson: path.join(home, '.claude.json'),
    codexToml: path.join(home, '.codex', 'config.toml'),
    claudeMd: path.join(home, '.claude', 'CLAUDE.md'),
    agentsMd: path.join(home, '.codex', 'AGENTS.md'),
  };
  const allow = [
    'Bash(git status)',
    `mcp__${LEGACY_SERVER}__*`,
    `mcp__${LEGACY_SERVER_UNDERSCORED}__*`,
    `mcp__${LEGACY_SERVER}__${BRAND_TOOL}`,
    `mcp__${LEGACY_SERVER}__search_memories`,
    'mcp__some-other__thing',
  ];
  write(files.settings, jsonText({ permissions: { allow, deny: [`mcp__${LEGACY_SERVER}__${BRAND_TOOL}`], ask: [] } }), 0o644);

  // The legacy bridge path carries a LEGACY BRAND SPELLING, which is how the migrator's own plan
  // recognises the entry as this install's (`ownedText`, integrations.js:102) -- a path with no brand
  // spelling would read as the user's own entry and be reported `foreign`, never removed.
  const legacyBridge = path.join(legacyCheckout, LEGACY.spellings[8], 'mcp-stdio.js');
  const currentBridge = path.join(checkout, BRAND.current.spellings[8], 'mcp-stdio.js');
  write(files.claudeJson, jsonText({
    mcpServers: {
      [LEGACY_SERVER]: { command: '/opt/node/bin/node', args: [legacyBridge] },
      [CURRENT_SERVER]: { command: '/opt/node/bin/node', args: [currentBridge] },
    },
    unrelatedTopLevel: { theme: 'dark' },
  }));
  write(files.codexToml, [
    '# Codex config -- kept by hand, do not reformat',
    'model = "gpt-5"',
    '',
    `[mcp_servers."${LEGACY_SERVER}"]`,
    'command = "/opt/node/bin/node"',
    `args = [${JSON.stringify(legacyBridge)}]`,
    'enabled = true',
    '',
    `[mcp_servers."${CURRENT_SERVER}"]`,
    'command = "/opt/node/bin/node"',
    `args = [${JSON.stringify(currentBridge)}]`,
    'enabled = true',
    '',
    '[project]',
    'trust = true',
    '',
  ].join('\n'));
  const instruction = (title) => [
    `# ${title}`,
    '',
    'Prose the owner wrote.',
    '',
    LEGACY.routingMarkers[0],
    `Route memory questions to the \`${LEGACY_SERVER}\` MCP server.`,
    LEGACY.routingMarkers[1],
    '',
    BRAND.current.routingMarkers[0],
    `Route memory questions to \`${CURRENT_SERVER}\`.`,
    BRAND.current.routingMarkers[1],
    '',
    '## Trailing',
    '',
  ].join('\n');
  write(files.claudeMd, instruction('Claude notes'));
  write(files.agentsMd, instruction('Codex notes'));

  if (marker) write(path.join(home, '.cutover-sandbox'), '');
  return { home, legacyCheckout, checkout, projects, dirs, files };
}

/** The verb's options: the synthetic brand pair, a temp HOME and nothing else. */
function options(w, extra = {}) {
  return {
    home: w.home,
    checkout: w.checkout,
    legacyCheckout: w.legacyCheckout,
    brand: BRAND,
    env: {},
    now: () => 'T0',
    log: () => {},
    ...extra,
  };
}

const cutoverDir = (w) => path.join(w.home, `${BRAND.current.homeDirName}-cutover`);
const expect = (result) => JSON.stringify({ refusals: result.refusals, notes: result.notes });

// ---- part 1..4: apply, idempotent re-run, rollback ----------------------------------------------

test('apply re-points all four artifacts; a re-run is a no-op', async (t) => {
  const w = world(t);
  const before = treeHash(w.home, [cutoverDir(w)]);
  const applied = await AR.runRepointAgents(options(w, { verb: 'apply' }));

  assert.equal(applied.exitCode, 0, expect(applied));
  // 1. claude-projects: COPIED (never moved), repo root + worktree, and the sources are untouched.
  assert.equal(applied.parts.claudeProjects.copied, 2, 'the two memory files, never the transcript');
  assert.equal(applied.parts.claudeProjects.keptExisting, 0);
  assert.equal(applied.parts.claudeProjects.targets.length, 2);
  assert.equal(fs.existsSync(path.join(w.dirs.next, 'session.jsonl')), false, 'transcripts are never copied: only memory/ moves');
  assert.equal(readText(path.join(w.dirs.legacy, 'session.jsonl')), '{"type":"user","message":"sandbox"}\n', 'the transcript stays at the legacy slug');
  assert.equal(readText(path.join(w.dirs.next, 'memory', 'MEMORY.md')), '# memory\n\nsandbox repo-root memory\n');
  assert.equal(readText(path.join(w.dirs.nextWorktree, 'memory', 'MEMORY.md')), '# memory\n\nsandbox worktree memory\n');
  assert.equal(readText(path.join(w.dirs.legacy, 'memory', 'MEMORY.md')), '# memory\n\nsandbox repo-root memory\n', 'the source is still there');
  // ...and the copy carries the source's modes.
  assert.equal(fs.statSync(path.join(w.dirs.next, 'memory', 'MEMORY.md')).mode & 0o777, 0o644);


  // 2. permissions: the legacy server's spellings are re-pointed; a tool name the build does not know
  // (`search_memories`) and a foreign server (`mcp__some-other__`) are kept, and `*` stays `*`.
  const settings = readJson(w.files.settings);
  assert.deepEqual(settings.permissions.allow, [
    'Bash(git status)',
    `mcp__${CURRENT_SERVER}__*`,
    `mcp__${CURRENT_SERVER}__*`,
    `mcp__${CURRENT_SERVER}__${BRAND_TOOL_CURRENT}`,
    `mcp__${CURRENT_SERVER}__search_memories`,
    'mcp__some-other__thing',
  ]);
  assert.deepEqual(settings.permissions.deny, [`mcp__${CURRENT_SERVER}__${BRAND_TOOL_CURRENT}`]);
  assert.deepEqual(settings.permissions.ask, []);
  assert.equal(fs.statSync(w.files.settings).mode & 0o777, 0o644, 'the mode is kept');
  assert.equal(applied.parts.permissions.files.length, 1);
  assert.equal(applied.parts.permissions.files[0].rewritten, 5);

  // 3. the legacy MCP entries are gone (both files), the current one stays.
  assert.deepEqual(applied.parts.legacyMcpEntries.removed.map((entry) => entry.file).sort(), ['.claude.json', '.codex/config.toml']);
  assert.deepEqual(Object.keys(readJson(w.files.claudeJson).mcpServers), [CURRENT_SERVER]);
  assert.equal(readJson(w.files.claudeJson).unrelatedTopLevel.theme, 'dark', 'every other key survives');
  const toml = readText(w.files.codexToml);
  assert.equal(toml.includes(`[mcp_servers."${LEGACY_SERVER}"]`), false, 'the legacy table is gone');
  assert.equal(toml.includes(`[mcp_servers."${CURRENT_SERVER}"]`), true, 'the current table stays');
  assert.equal(toml.includes('[project]') && toml.includes('"gpt-5"'), true, 'the rest of the file survives');

  // 4. the legacy instruction block is gone; the current one stays.
  for (const file of [w.files.claudeMd, w.files.agentsMd]) {
    const text = readText(file);
    assert.equal(text.includes(LEGACY.routingMarkers[0]), false, `${file}: the legacy block is gone`);
    assert.equal(text.includes(BRAND.current.routingMarkers[0]), true, `${file}: the current block stays`);
  }
  assert.deepEqual(applied.parts.instructionBlocks.removed.map((entry) => entry.file).sort(), ['.claude/CLAUDE.md', '.codex/AGENTS.md']);
  // The journal is on disk, inside the driver's own state dir, and records one undo per effect.
  assert.equal(fs.existsSync(path.join(cutoverDir(w), AR.JOURNAL_NAME)), true);
  const journal = readJson(path.join(cutoverDir(w), AR.JOURNAL_NAME));
  assert.equal(journal.effects.length, 7, 'two project dirs, one permission file, two MCP files, two blocks');
  assert.equal(journal.effects.every((effect) => effect.undo && (effect.undo.removeFiles || effect.undo.restore)), true);

  // The re-run reports no work and leaves every byte where the first run left it.
  const after = treeHash(w.home, [cutoverDir(w)]);
  const again = await AR.runRepointAgents(options(w, { verb: 'apply' }));
  assert.equal(again.exitCode, 0, expect(again));
  assert.equal(again.parts.claudeProjects.copied, 0, 'nothing is copied twice');
  assert.equal(again.parts.claudeProjects.keptExisting, 2, 'every target already existed');
  assert.deepEqual(again.parts.permissions.files, []);
  assert.deepEqual(again.parts.permissions.unchanged, ['.claude/settings.json']);
  assert.deepEqual(again.parts.legacyMcpEntries.removed, []);
  assert.equal(again.parts.legacyMcpEntries.skipped.length, 2, 'the legacy entries are already gone');
  assert.deepEqual(again.parts.instructionBlocks.removed, []);
  assert.equal(treeHash(w.home, [cutoverDir(w)]), after, 'the re-run changed no byte');
  assert.notEqual(after, before, 'the apply did change something');
});

test('a build whose two brands spell the server the same refuses an apply and writes nothing', async (t) => {
  const w = world(t);
  const before = treeHash(w.home, []);
  const identity = { legacy: LEGACY, current: LEGACY };
  const applied = await AR.runRepointAgents(options(w, { verb: 'apply', brand: identity }));
  assert.equal(applied.exitCode, 1, expect(applied));
  assert.match(applied.refusals.join('\n'), /nothing to re-point/);
  assert.equal(treeHash(w.home, []), before, 'the refused apply wrote nothing');
  const planned = await AR.runRepointAgents(options(w, { verb: 'apply', dryRun: true, brand: identity }));
  assert.equal(planned.exitCode, 0, expect(planned));
  assert.equal(treeHash(w.home, []), before, 'the dry run wrote nothing');
});

test('rollback restores every file byte-for-byte and removes only what the run created', async (t) => {
  const w = world(t);
  const before = treeHash(w.home, [cutoverDir(w)]);
  const applied = await AR.runRepointAgents(options(w, { verb: 'apply' }));
  assert.equal(applied.exitCode, 0, expect(applied));
  assert.equal(fs.existsSync(w.dirs.next), true);

  const back = await AR.runRepointAgents(options(w, { verb: 'rollback' }));
  assert.equal(back.exitCode, 0, expect(back));
  assert.equal(back.rolledBack.length, 7, 'every recorded effect is replayed');
  assert.equal(treeHash(w.home, [cutoverDir(w)]), before, 'the HOME is back to its pre-apply state');
  // Nothing drifted between the run and the rollback, so nothing had to be kept beside: the rollback
  // restores silently (a kept-beside file would show up in these lists).
  assert.deepEqual(back.agentConfigKept, [], 'no config file changed, so none was kept beside');
  assert.deepEqual(back.memoryKept, [], 'no copied memory file changed');
  assert.deepEqual(back.memoryCopiedBack, [], 'no memory file was written into the new dirs afterwards');
  assert.deepEqual(back.memoryConflicts, []);
  assert.equal(fs.existsSync(w.dirs.next), false, 'the project dir this run created is gone');
  assert.equal(fs.existsSync(w.dirs.nextWorktree), false, 'so is the worktree project dir');
  assert.equal(fs.existsSync(w.dirs.legacy), true, 'the SOURCE project dir is untouched');
  assert.equal(readJson(path.join(cutoverDir(w), AR.JOURNAL_NAME)).state, 'rolled-back', 'the journal records the rollback');
  // A second rollback is a no-op: it keeps no second copy beside any restored file.
  const again = await AR.runRepointAgents(options(w, { verb: 'rollback' }));
  assert.equal(again.exitCode, 0);
  assert.equal(again.alreadyRolledBack, true);
  assert.deepEqual(again.agentConfigKept, []);
  assert.deepEqual(again.memoryCopiedBack, []);
});

test('a project-dir collision keeps the existing file and is never overwritten or removed', async (t) => {
  const w = world(t);
  const collided = write(path.join(w.dirs.next, 'memory', 'MEMORY.md'), '# pre-existing target memory\n');
  const applied = await AR.runRepointAgents(options(w, { verb: 'apply' }));
  assert.equal(applied.exitCode, 0, expect(applied));
  assert.equal(applied.parts.claudeProjects.keptExisting, 1);
  assert.equal(applied.parts.claudeProjects.copied, 1);
  assert.equal(readText(collided), '# pre-existing target memory\n', 'the existing file is kept');

  const back = await AR.runRepointAgents(options(w, { verb: 'rollback' }));
  assert.equal(back.exitCode, 0, expect(back));
  assert.equal(fs.existsSync(collided), true, 'the rollback removes only the files THIS run created');
  assert.equal(readText(collided), '# pre-existing target memory\n');
});

test('the encoder is CTM\'s own, over 20 paths including one past the 200-char cap', () => {
  const ctm = require(path.join(REPO_ROOT, projectDirs().ctm, 'lib', 'resume-cwd.js'));
  const paths = [
    '/home/user/src/project',
    '/home/user/src/project/.claude/worktrees/wt-1',
    '/home/user/src/other-repo',
    '/tmp',
    '/var/tmp/with space/dir',
    '/srv/first.last/project',
    '/home/user/.cache/ctm-memda',
    'relative/path',
    '/a/b_c-d.e',
    '/home/user/unicode-プロジェクト',
    '/home/user/src/project/.claude/worktrees/feature-very-long-name-0001',
    '/opt/Example/My Project/src',
    '/home/user/12345',
    '/',
    '//double//slash//',
    '/home/user/src/project/README.md',
    '/home/user/@scope/pkg',
    '/home/user/src/other-repo/.claude/worktrees/wt-1',
    '/home/user/src/project/.env.local',
    `/${'deep-segment-'.repeat(20)}`,
  ];
  assert.equal(paths.length, 20);
  assert.equal(paths[19].length > 200, true, 'the table really carries a path past the cap');
  for (const value of paths) {
    assert.equal(AR.encodeClaudeProjectSegment(value), ctm.encodeClaudeProjectSegment(value), `encoder parity for ${value}`);
  }
  // The cap: past 200 chars the name is truncated and given the hash suffix, never left long.
  const long = AR.encodeClaudeProjectSegment(paths[19]);
  assert.equal(long.length > 200, true);
  assert.equal(long.slice(0, 200), paths[19].replace(/[^a-zA-Z0-9]/g, '-').slice(0, 200));
  assert.match(long.slice(200), /^-[0-9a-z]+$/);
});

test('a non-canonical JSON file is refused (never reformatted) and left byte-identical', async (t) => {
  const w = world(t);
  // Canonical JSON in ITS OWN indent, which this verb does not write: refused, not reformatted.
  const nonCanonical = `${JSON.stringify(readJson(w.files.settings), null, 4)}\n`;
  write(w.files.settings, nonCanonical);
  const applied = await AR.runRepointAgents(options(w, { verb: 'apply' }));
  assert.equal(applied.exitCode, 0, expect(applied));
  assert.equal(applied.parts.permissions.refused.length, 1);
  assert.equal(applied.parts.permissions.refused[0].file, '.claude/settings.json');
  assert.match(applied.parts.permissions.refused[0].reason, /canonical/);
  assert.equal(readText(w.files.settings), nonCanonical, 'the file is untouched');
  assert.deepEqual(applied.parts.permissions.files, [], 'and it is not written through either');
  // The other three parts still ran: a refusal is per file, not the whole run.
  assert.equal(applied.parts.legacyMcpEntries.removed.length, 2);
  assert.deepEqual(applied.parts.claudeProjects.targets.length, 2);
});

test('the legacy MCP removal is skipped when the current entry is absent', async (t) => {
  const w = world(t);
  write(w.files.claudeJson, jsonText({
    mcpServers: { [LEGACY_SERVER]: { command: '/opt/node/bin/node', args: [path.join(w.legacyCheckout, LEGACY.spellings[8], 'mcp-stdio.js')] } },
  }));
  const before = readText(w.files.claudeJson);
  const applied = await AR.runRepointAgents(options(w, { verb: 'apply' }));
  assert.equal(applied.exitCode, 0, expect(applied));
  const skipped = applied.parts.legacyMcpEntries.skipped.find((entry) => entry.file === '.claude.json');
  assert.equal(skipped.reason, 'current-entry-absent');
  assert.equal(readText(w.files.claudeJson), before, 'the entry is left alone');
  assert.deepEqual(applied.parts.legacyMcpEntries.removed.map((entry) => entry.file), ['.codex/config.toml'], 'the Codex entry still goes');
});

test('--no-legacy-mcp-removal leaves both entries in place', async (t) => {
  const w = world(t);
  const before = readText(w.files.claudeJson);
  const applied = await AR.runRepointAgents(options(w, { verb: 'apply', legacyMcpRemoval: false }));
  assert.equal(applied.exitCode, 0, expect(applied));
  assert.equal(applied.parts.legacyMcpEntries.enabled, false);
  assert.deepEqual(applied.parts.legacyMcpEntries.removed, []);
  assert.equal(readText(w.files.claudeJson), before);
  assert.equal(readText(w.files.codexToml).includes(`[mcp_servers."${LEGACY_SERVER}"]`), true);
});

test('--dry-run writes nothing at all (the whole HOME hashes the same)', async (t) => {
  const w = world(t);
  const before = treeHash(w.home);
  const planned = await AR.runRepointAgents(options(w, { dryRun: true }));
  assert.equal(planned.exitCode, 0, expect(planned));
  assert.equal(planned.dryRun, true);
  assert.equal(planned.parts.claudeProjects.copied, 2, 'the plan names the copies');
  assert.equal(planned.parts.permissions.files.length, 1);
  assert.equal(planned.parts.legacyMcpEntries.removed.length, 2);
  assert.equal(planned.parts.instructionBlocks.removed.length, 2);
  assert.equal(treeHash(w.home), before, 'no byte under HOME changed');
  assert.equal(fs.existsSync(cutoverDir(w)), false, 'not even the journal dir was created');
});

test('the sandbox guard refuses a HOME with no marker and no --real-home', async (t) => {
  const w = world(t, { marker: false });
  const before = treeHash(w.home);
  const result = await AR.runRepointAgents(options(w, { verb: 'apply' }));
  assert.equal(result.exitCode, 1);
  assert.equal(result.refusals.some((line) => line.includes('.cutover-sandbox') && line.includes('--real-home')), true, expect(result));
  assert.equal(treeHash(w.home), before, 'nothing was written');
  assert.equal(fs.existsSync(cutoverDir(w)), false);

  // The same HOME WITH a marker is not refused, so the refusal above was the guard, not the fixture.
  const marked = world(t);
  const inside = await AR.runRepointAgents(options(marked, { verb: 'apply' }));
  assert.equal(inside.exitCode, 0, expect(inside));

  // A marker AND --real-home together are refused too: the two mean opposite things.
  const both = await AR.runRepointAgents(options(marked, { verb: 'apply', realHome: true }));
  assert.equal(both.exitCode, 1);
  assert.equal(both.refusals.some((line) => line.includes('mutually exclusive')), true, expect(both));

  // ...and a sandbox HOME cannot reach outside itself: the one lift that would allow --real-home is
  // not passed, and the path check refuses before anything is written.
  const outside = world(t);
  const outsideBefore = treeHash(outside.home);
  const escaped = await AR.runRepointAgents(options(outside, { verb: 'apply', legacyCheckout: path.sep }));
  assert.equal(escaped.exitCode, 1);
  assert.equal(escaped.refusals.some((line) => line.includes('outside the sandbox HOME')), true, expect(escaped));
  assert.equal(treeHash(outside.home), outsideBefore, 'nothing was written');
});

test('settings.local.json is re-pointed too, when it is there', async (t) => {
  const w = world(t);
  const local = path.join(w.home, '.claude', 'settings.local.json');
  write(local, jsonText({ permissions: { ask: [`mcp__${LEGACY_SERVER}__${BRAND_TOOL}`] } }));
  const applied = await AR.runRepointAgents(options(w, { verb: 'apply' }));
  assert.equal(applied.exitCode, 0, expect(applied));
  assert.deepEqual(applied.parts.permissions.files.map((entry) => entry.file).sort(), ['.claude/settings.json', '.claude/settings.local.json']);
  assert.deepEqual(readJson(local).permissions.ask, [`mcp__${CURRENT_SERVER}__${BRAND_TOOL_CURRENT}`]);

  const back = await AR.runRepointAgents(options(w, { verb: 'rollback' }));
  assert.equal(back.exitCode, 0, expect(back));
  assert.deepEqual(readJson(local).permissions.ask, [`mcp__${LEGACY_SERVER}__${BRAND_TOOL}`], 'the rollback puts the original entry back');
});

test('CLAUDE_CONFIG_DIR is honoured for the projects dir', async (t) => {
  const w = world(t);
  const configDir = path.join(w.home, 'alt-claude-config');
  write(path.join(configDir, 'projects', path.basename(w.dirs.legacy), 'memory', 'MEMORY.md'), '# alt memory\n', 0o644);
  const result = await AR.runRepointAgents(options(w, { verb: 'apply', env: { CLAUDE_CONFIG_DIR: configDir } }));
  assert.equal(result.exitCode, 0, expect(result));
  assert.equal(readText(path.join(configDir, 'projects', path.basename(w.dirs.next), 'memory', 'MEMORY.md')), '# alt memory\n');
  assert.equal(fs.existsSync(path.join(w.dirs.next, 'memory', 'MEMORY.md')), false, 'the default projects dir is not used');
});

// ---- the CLI verb ------------------------------------------------------------------------------

test('the CLI verb parses and runs (dry run through main)', async (t) => {
  const w = world(t);
  const { deps, calls } = fakeDeps({ home: w.home, env: {} });
  const code = await main([
    'repoint-agents', '--home', w.home, '--checkout', w.checkout, '--legacy-checkout', w.legacyCheckout, '--dry-run', '--json',
  ], deps);
  assert.equal(code, 0);
  const payload = JSON.parse(calls.logs.join('\n'));
  assert.equal(payload.dryRun, true);
  assert.equal(payload.parts.claudeProjects.copied, 2);
  assert.equal(payload.home, w.home);
});

test('the argument surface: the verbs and switches, and what each refuses', () => {
  const base = ['repoint-agents', '--checkout', '/x', '--legacy-checkout', '/y'];
  assert.equal(parseArgs([...base]).command, 'repoint-agents');
  assert.equal(parseArgs([...base, '--apply']).flags.verb, 'apply');
  assert.equal(parseArgs([...base, '--rollback']).flags.verb, 'rollback');
  assert.equal(parseArgs([...base, '--dry-run']).flags.dryRun, true);
  assert.equal(parseArgs([...base, '--apply', '--real-home', '--no-legacy-mcp-removal']).flags.noLegacyMcpRemoval, true);
  assert.throws(() => parseArgs(['repoint-agents', '--legacy-checkout', '/y']), UsageError);
  assert.throws(() => parseArgs(['repoint-agents', '--checkout', '/x']), UsageError);
  assert.throws(() => parseArgs([...base, '--status']), UsageError);
  assert.throws(() => parseArgs([...base, '--backup-env']), UsageError);
  assert.throws(() => parseArgs([...base, '--apply', '--dry-run']), UsageError);
  assert.throws(() => parseArgs(['switch', '--checkout', '/x', '--legacy-checkout', '/y']), UsageError);
  assert.throws(() => parseArgs(['migrate', '--no-legacy-mcp-removal']), UsageError);
});
