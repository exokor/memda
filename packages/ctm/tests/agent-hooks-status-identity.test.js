'use strict';
// Hook-row identity must not depend on WHICH checkout's absolute bin path the installed row names.
//
// Measured: a fresh process from a second CTM checkout answered `wait` for a Claude lead whose
// worker-watch hook IS installed, because `hookStatus` keyed rows on the raw command -- and that
// command embeds the answering checkout's own `bin/` directory (`buildHookCommand`, init/01.js
// CTM_ROOT/HOOK_BIN_DIR), while the installed rows point at the primary checkout. The plan then read
// as entirely missing.
//
// This file builds the live rows for a temp "root A" and asks the status from a process whose plan
// uses a DIFFERENT temp "root B": the JSON output of planInstall is read in the fixture via
// patchClaudeSettings, so the seam is `S.HOOK_BIN_DIR` (lib/agent-hooks-installer/init/01.js:38-39
// resolves it from the split entry's own directory and `buildHookCommand` reads it per call).
//
// Every installer call runs under a temporary HOME (set in before(), restored in after()) exactly as
// tests/agent-hooks-cursor.test.js does, so the user's real ~/.claude/settings.json is never read or
// written.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// This tree's bin-directory NAME (`bin` here, `tools` in the OSS export): the temp checkouts below
// lay out `<root>/<BIN_DIR>/claude-hook.js`, so the fixture spells no layout segment
// (tools/layout-literal-lint.js).
const { binDirName } = require('@memda/shared/repo-root');
const BIN_DIR = binDirName(__dirname);

const PORT = 3456;
// The claude-code preset's planned rows with NO contributing plugin: the generic
// before-edit PreToolUse row is omitted, so core alone plans 18 rows (the repo-scope row is gone).
// With a contributing plugin the plan adds it back (19) — pinned in the tests below.
const HOOK_ROWS = 18; // the Stop and SessionStart inbox-watch rows
const FIXTURE_PLUGIN_DIR = path.join(__dirname, 'fixtures', 'plugins', 'fixture-deny-edits');

/** The fixture contribution the installer would read out of the fixture plugin's package.json. */
function fixtureContribution() {
  return [{ pluginId: 'fixture-deny-edits', dir: FIXTURE_PLUGIN_DIR, module: path.join(FIXTURE_PLUGIN_DIR, 'hooks', 'pre-tool-use.js'), matcher: 'Write|Edit' }];
}

function countRows(hooks) {
  return Object.values(hooks).reduce((n, groups) => n + groups.length, 0);
}

let tmpDir;
let tmpHome;
let origHome;
let ai;
let S; // the installer's split state: the seam the plan's bin dir is read from
let origHookBinDir;
let rootA;
let rootB;
let settingsFile;

/** A temp checkout root with `bin/claude-hook.js` present (the script identity normalization checks). */
function makeRoot(name) {
  const root = path.join(tmpDir, name);
  fs.mkdirSync(path.join(root, BIN_DIR), { recursive: true });
  fs.writeFileSync(path.join(root, BIN_DIR, 'claude-hook.js'), '// hook script\n');
  return root;
}

/** The settings payload install() would write from <binDir>: rows naming that checkout's bin path. */
function planWithBinDir(binDir) {
  S.HOOK_BIN_DIR = binDir;
  return aiInternal().patchClaudeSettings({}, PORT);
}

function aiInternal() {
  return require('../lib/agent-hooks-installer')._internals;
}

function writeSettings(data) {
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify(data, null, 2) + '\n');
}

function readSettingsRaw() {
  return JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
}

before(() => {
  origHome = process.env.HOME;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hookstatus-identity-'));
  tmpHome = path.join(tmpDir, 'home');
  rootA = makeRoot('rootA');
  rootB = makeRoot('rootB');
  fs.mkdirSync(tmpHome, { recursive: true });
  process.env.HOME = tmpHome;
  ai = require('../lib/agent-hooks-installer');
  S = require('../lib/agent-hooks-installer/state');
  origHookBinDir = S.HOOK_BIN_DIR;
  settingsFile = path.join(tmpHome, '.claude', 'settings.json');
  assert.equal(os.homedir(), tmpHome, 'the installer reads the temp HOME, never the real ~/.claude');
});

after(() => {
  S.HOOK_BIN_DIR = origHookBinDir;
  process.env.HOME = origHome;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  S.HOOK_BIN_DIR = path.join(rootB, BIN_DIR);
  fs.rmSync(path.dirname(settingsFile), { recursive: true, force: true });
});

test('rows installed by root A read as installed from code whose plan uses root B', () => {
  // The live rows: written by the checkout at root A (its absolute bin path in every command).
  writeSettings(planWithBinDir(path.join(rootA, BIN_DIR)));
  const raw = fs.readFileSync(settingsFile, 'utf8');
  assert.ok(raw.includes(path.join(rootA, BIN_DIR, 'claude-hook.js')), 'fixture rows name root A');
  assert.ok(!raw.includes(path.join(rootB, BIN_DIR, 'claude-hook.js')), 'fixture rows name no root B path');

  // The answering checkout is root B: its planned command spells a DIFFERENT absolute path.
  S.HOOK_BIN_DIR = path.join(rootB, BIN_DIR);
  const st = ai.hookStatus('claude-code', PORT);
  assert.equal(st.state, 'installed');
  assert.deepEqual(st.missing, []);
  assert.deepEqual(st.extra, []);
  assert.equal(ai.isInstalled('claude-code', PORT), true);
});

test('the same rows read as installed when the command names the script unquoted', () => {
  const data = planWithBinDir(path.join(rootA, BIN_DIR));
  for (const groups of Object.values(data.hooks)) {
    for (const g of groups) {
      for (const hk of g.hooks) hk.command = hk.command.replace(/^node "([^"]+)"/, 'node $1');
    }
  }
  writeSettings(data);
  assert.ok(fs.readFileSync(settingsFile, 'utf8').includes(`node ${path.join(rootA, BIN_DIR, 'claude-hook.js')} ${PORT}`));

  S.HOOK_BIN_DIR = path.join(rootB, BIN_DIR);
  const st = ai.hookStatus('claude-code', PORT);
  assert.equal(st.state, 'installed');
  assert.deepEqual(st.missing, []);
});

test('a row whose script path does not exist still counts as missing (a deleted worktree is repaired)', () => {
  const data = planWithBinDir(path.join(rootA, BIN_DIR));
  writeSettings(data);
  S.HOOK_BIN_DIR = path.join(rootB, BIN_DIR);
  assert.equal(ai.hookStatus('claude-code', PORT).state, 'installed', 'while the worktree is there');

  // The checkout that installed the rows is gone: the script the commands name no longer exists.
  // (A second call in the SAME process must see it -- the probe memo is per call, never cached.)
  fs.rmSync(path.join(rootA, BIN_DIR, 'claude-hook.js'));
  const st = ai.hookStatus('claude-code', PORT);
  assert.equal(st.state, 'outdated', 'the rows exist for this port, but none is this checkout\'s plan');
  assert.equal(st.missing.length, HOOK_ROWS, 'every planned row is missing');
  assert.ok(st.missing.some((r) => r.route === 'worker-watch'), 'worker-watch is missing -- lead-wake answers wait');
  assert.equal(ai.isInstalled('claude-code', PORT), false);
});

test('an entry for another checkout on a different port is not this port\'s identity', () => {
  const other = planWithBinDir(path.join(rootA, BIN_DIR));
  writeSettings({ hooks: { Stop: other.hooks.Stop, SessionStart: other.hooks.SessionStart } });

  S.HOOK_BIN_DIR = path.join(rootB, BIN_DIR);
  const st = ai.hookStatus('claude-code', PORT + 1);
  assert.equal(st.state, 'missing', 'another port\'s rows never count for this port');
  assert.equal(st.missing.length, HOOK_ROWS);
});

test('a non-preset agent has no plan, so its status is unknown-agent with missing === null', () => {
  S.HOOK_BIN_DIR = path.join(rootB, BIN_DIR);
  writeSettings(planWithBinDir(path.join(rootB, BIN_DIR)));
  const st = ai.hookStatus('claude', PORT);
  assert.equal(st.state, 'unknown-agent');
  assert.strictEqual(st.missing, null, 'missing === null reads as "not installed" to lead-wake');
  assert.deepEqual(st.extra, []);
  assert.equal(st.filePath, '');
  assert.equal(ai.isInstalled('claude', PORT), false);
});

test('with no contributing plugin the plan has no generic PreToolUse row (18 rows, one group)', () => {
  S.HOOK_BIN_DIR = path.join(rootB, BIN_DIR);
  const data = aiInternal().patchClaudeSettings({}, PORT, { contributions: [] });
  assert.equal(countRows(data.hooks), HOOK_ROWS);
  const pre = data.hooks.PreToolUse || [];
  assert.equal(pre.length, 1, 'only the `.*` menu row remains');
  assert.ok(pre.every((g) => !/plugin-pre-tool-use|repo-scope/.test(g.hooks[0].command)), 'no seam row');
});

test('a contributing plugin adds ONE PreToolUse row (19) carrying the contribution matcher', () => {
  S.HOOK_BIN_DIR = path.join(rootB, BIN_DIR);
  const data = aiInternal().patchClaudeSettings({}, PORT, { contributions: fixtureContribution() });
  assert.equal(countRows(data.hooks), 19);
  const pre = data.hooks.PreToolUse;
  assert.equal(pre.length, 2, 'menu row + the generic seam');
  const seam = pre.find((g) => g.matcher === 'Write|Edit');
  assert.ok(seam, 'the seam row carries the contribution matcher, not a hard-coded one');
  assert.match(seam.hooks[0].command, /claude-hook\.js" \d+ plugin-pre-tool-use/);
});

test('an owned stale repo-scope row is removed, and the generic row is idempotent across boots', () => {
  S.HOOK_BIN_DIR = path.join(rootB, BIN_DIR);
  const stale = {
    hooks: {
      PreToolUse: [
        { matcher: '.*', hooks: [{ type: 'command', command: `node "${path.join(rootB, BIN_DIR, 'claude-hook.js')}" ${PORT} menu` }] },
        { matcher: 'Edit|Write|NotebookEdit|MultiEdit|Bash', hooks: [{ type: 'command', command: `node "${path.join(rootB, BIN_DIR, 'claude-hook.js')}" ${PORT} repo-scope` }] },
      ],
    },
  };
  // With no plugin: the stale repo-scope row is not re-planned, so it disappears.
  const without = aiInternal().patchClaudeSettings(stale, PORT, { contributions: [] });
  assert.equal((without.hooks.PreToolUse || []).length, 1, 'the stale repo-scope row is gone');
  assert.ok(!JSON.stringify(without).includes('repo-scope'), 'no repo-scope route survives');

  // With the fixture: the row comes back as the generic seam, and a second pass is a no-op.
  const first = aiInternal().patchClaudeSettings(stale, PORT, { contributions: fixtureContribution() });
  assert.equal(first.hooks.PreToolUse.length, 2);
  const second = aiInternal().patchClaudeSettings(first, PORT, { contributions: fixtureContribution() });
  assert.deepEqual(second, first, 'idempotent');
});

test('hookStatus reads the seam row from the environment too (MEMDA_PLUGINS names the fixture)', () => {
  const prev = process.env.MEMDA_PLUGINS;
  process.env.MEMDA_PLUGINS = FIXTURE_PLUGIN_DIR;
  try {
    writeSettings(planWithBinDir(path.join(rootB, BIN_DIR)));
    S.HOOK_BIN_DIR = path.join(rootB, BIN_DIR);
    const st = ai.hookStatus('claude-code', PORT);
    assert.equal(st.state, 'installed');
    assert.deepEqual(st.missing, []);
  } finally {
    if (prev === undefined) delete process.env.MEMDA_PLUGINS; else process.env.MEMDA_PLUGINS = prev;
  }
});

test('this checkout\'s own plan is still installed, and a marker-only row is still outdated', () => {
  writeSettings(planWithBinDir(path.join(rootB, BIN_DIR)));
  assert.equal(ai.hookStatus('claude-code', PORT).state, 'installed');

  const marked = readSettingsRaw();
  marked.hooks.Stop.push({ hooks: [{ type: 'command', command: 'something-else', __ctmMarker: ai.ctmMarker(PORT) }] });
  writeSettings(marked);
  const st = ai.hookStatus('claude-code', PORT);
  assert.equal(st.state, 'outdated');
  assert.deepEqual(st.missing, []);
  assert.deepEqual(st.extra.map((e) => e.kind), ['Stop']);
});
