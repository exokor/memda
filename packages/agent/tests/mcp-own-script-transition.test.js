'use strict';

// The SECOND finite own transition in the MCP client-config planner:
// an own `memda` entry whose `args` names ANOTHER install root's `packages/agent/bin/memda-mcp-stdio.js`
// (`_ownScriptTransition`, packages/agent/lib/mcp-integration/parts/01-functions.js) is admitted ONLY together
// with a genuine prior `ensure-memda-entry` ownership proof (`_readPriorOwnEvidence`).
//
// Why: on a machine that already holds one or more earlier create-memda installs, every client config
// entry an earlier run wrote still points at the earlier root. Before this, `MCP setup failed: client
// configuration conflicts with the planned change; nothing was changed` was printed on every install and
// on `start`. The entry is the product's own, but the recogniser only accepted
// byte-equality with the CURRENT install root's script.
//
// Two properties this file pins, in both directions:
//   * the proof is the product's own recorded `ensure-memda-entry` evidence — the manifest binds the
//     operation, the client/scope/name/selector, the PHYSICAL target and the exact emitted bytes;
//   * no basename, URL or port heuristic exists: without the proof the entry still refuses, and a
//     foreign command refuses even when a proof for the own entry is present (the bytes no longer match).
//
// Everything runs under a temp HOME with made-up roots; no real client config is read or written.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { injectMcpConfigs, MEMDA_SERVER_NAME } = require('../lib/mcp-integration');
const functions1 = require('../lib/mcp-integration/parts/01-functions');
const { resolveAgentDir, projectBinDirName } = require('@memda/shared/repo-root.js');

// Every layout name below is DERIVED from this tree, never spelled (tools/layout-literal-lint.js): the
// agent project's own directory name and its script-directory name come from packages/shared/repo-root.js, the
// entry name is the product's own server constant, and the two install roots are made-up paths under
// the OS temp dir modeling the `<root>/<agent>/<bin>/memda-mcp-stdio.js` an earlier release wrote.
// Nothing under either root is ever read or written.
const AGENT_DIR = path.basename(resolveAgentDir(__dirname));
const AGENT_BIN = projectBinDirName(resolveAgentDir(__dirname));
const STDIO_SCRIPT = 'memda-mcp-stdio.js';
const ENTRY_NAME = MEMDA_SERVER_NAME;
const installScript = (label, version) => path.join(
  os.tmpdir(), `${AGENT_DIR}-${label}`, 'releases', version, AGENT_DIR, AGENT_BIN, STDIO_SCRIPT,
);

const OLD_SCRIPT = installScript('old', 'v0.10.1-aaaaaaaaaaaa');
const NEW_SCRIPT = installScript('new', 'v0.10.7-bbbbbbbbbbbb');

let testHome;
let prevLocksDir;

function setup() {
  testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-own-script-'));
  prevLocksDir = process.env.MEMDA_LOCKS_DIR;
  process.env.MEMDA_LOCKS_DIR = path.join(testHome, '.memda-locks');
  // OLD_SCRIPT is a REAL file on disk, so an entry naming it is a LIVE competing install
  // and must still refuse. Only a script that does NOT exist is stale and adopted (see the tests
  // below); this fixture keeps the refusal cases honest.
  fs.mkdirSync(path.dirname(OLD_SCRIPT), { recursive: true });
  fs.writeFileSync(OLD_SCRIPT, '// earlier install root\n');
}

function teardown() {
  if (prevLocksDir === undefined) delete process.env.MEMDA_LOCKS_DIR;
  else process.env.MEMDA_LOCKS_DIR = prevLocksDir;
  fs.rmSync(path.join(os.tmpdir(), `${AGENT_DIR}-old`), { recursive: true, force: true });
  if (testHome) fs.rmSync(testHome, { recursive: true, force: true });
}

function claudeJsonPath() {
  return path.join(testHome, '.claude.json');
}

function readEntry() {
  return JSON.parse(fs.readFileSync(claudeJsonPath(), 'utf8')).mcpServers[ENTRY_NAME];
}

function rowFor(rows, tool) {
  return rows.find((row) => row.tool === tool);
}

describe('own-entry script transition', () => {
  beforeEach(setup);
  afterEach(teardown);

  it('an own entry at an OLD install root is rewritten to the current root when a prior proof exists', async () => {
    // Run 1: the module itself writes the entry for the OLD root and records its ownership evidence.
    fs.writeFileSync(claudeJsonPath(), '{\n  "mcpServers": {}\n}\n');
    const first = await injectMcpConfigs(5710, testHome, { stdioScript: OLD_SCRIPT });
    assert.equal(rowFor(first, 'Claude Code User').action, 'added');
    assert.deepEqual(readEntry().args, [OLD_SCRIPT]);
    const beforeSecond = readEntry();

    // Run 2: the same HOME, a NEW install root. The entry is the product's own (the manifest binds the
    // exact bytes and the physical file), so it is adopted instead of refusing.
    const second = await injectMcpConfigs(5710, testHome, { stdioScript: NEW_SCRIPT });
    assert.equal(rowFor(second, 'Claude Code User').action, 'updated');
    const after = readEntry();
    assert.deepEqual(after.args, [NEW_SCRIPT], 'the script argument is the current own authority');
    assert.equal(after.command, beforeSecond.command, 'the runtime command was already current');
    assert.equal(after.type, 'stdio');

    // Run 3: idempotent once adopted.
    const third = await injectMcpConfigs(5710, testHome, { stdioScript: NEW_SCRIPT });
    assert.equal(rowFor(third, 'Claude Code User').action, 'already_configured');
    assert.deepEqual(readEntry().args, [NEW_SCRIPT]);
  });

  it('emits BOTH edits when the recorded entry also carries a literal `node` command', () => {
    // The pure planner, driven with the caller's already-proven flag: an entry whose command is the
    // approved historical literal `node` AND whose args name another root must come out exactly as the
    // current own tuple — every other byte of the document untouched.
    const S = require('../lib/mcp-client-config');
    const authority = { command: '/made-up/node/bin/node', args: [NEW_SCRIPT], script: NEW_SCRIPT };
    const expected = { type: 'stdio', command: authority.command, args: [NEW_SCRIPT] };
    const text = '{\n  "other": 1,\n  "mcpServers": {\n    "memda": { "type": "stdio", "command": "node", "args": ["'
      + OLD_SCRIPT + '"] }\n  }\n}\n';
    const doc = S.parseClientConfig(text, { format: 'json' });
    const plan = functions1._planOwnJsonEntryEdits(doc, text, {
      expected, authority, tombstoned: false, ownHttpUrl: undefined, allowCommandTransition: true,
    });
    assert.equal(plan.action, 'updated');
    const emitted = S.applySourceEdits(text, plan.edits);
    const emittedDoc = S.parseClientConfig(emitted, { format: 'json' });
    assert.deepEqual(emittedDoc.valueAt(['mcpServers', ENTRY_NAME]), expected, 'the whole own tuple is current');
    assert.equal(emittedDoc.valueAt(['other']), 1, 'unrelated content survives');
    // …and the SAME plan without the proof flag refuses.
    assert.throws(
      () => functions1._planOwnJsonEntryEdits(doc, text, {
        expected, authority, tombstoned: false, ownHttpUrl: undefined, allowCommandTransition: false,
      }),
      (error) => error.code === 'CLIENT_CONFIG_CONFLICT',
    );
  });

  it('the SAME entry naming an EXISTING script from another root still refuses (no basename/root heuristic)', async () => {
    // OLD_SCRIPT EXISTS (setup writes it): an existing script from another install root is a live
    // competing install, so no prior proof means refusal -- only a MISSING script is adopted.
    const seeded = JSON.stringify({
      mcpServers: { [ENTRY_NAME]:{ type: 'stdio', command: process.execPath, args: [OLD_SCRIPT] } },
      projects: { '/repo': { trustLevel: 'trusted' } },
    }, null, 2) + '\n';
    fs.writeFileSync(claudeJsonPath(), seeded);

    await assert.rejects(
      () => injectMcpConfigs(5710, testHome, { stdioScript: NEW_SCRIPT }),
      (error) => error && error.code === 'CLIENT_CONFIG_CONFLICT',
    );
    assert.equal(fs.readFileSync(claudeJsonPath(), 'utf8'), seeded, 'the refused entry is byte-identical');
  });

  // The whole earlier install tree was deleted before
  // a re-install somewhere else. The entry names a script that does not exist, so it cannot belong to
  // a running install: this install ADOPTS it (no prior proof, no hand-editing `~/.claude.json`).
  it('an entry naming a MISSING script is adopted and rewritten to this install', async () => {
    const gone = path.join(testHome, 'deleted-install', AGENT_DIR, AGENT_BIN, STDIO_SCRIPT);
    const seeded = JSON.stringify({
      mcpServers: { [ENTRY_NAME]:{ type: 'stdio', command: process.execPath, args: [gone] } },
      projects: { '/repo': { trustLevel: 'trusted' } },
    }, null, 2) + '\n';
    fs.writeFileSync(claudeJsonPath(), seeded);

    const rows = await injectMcpConfigs(5710, testHome, { stdioScript: NEW_SCRIPT });
    assert.equal(rowFor(rows, 'Claude Code User').action, 'updated');
    const entry = readEntry();
    assert.deepEqual(entry.args, [NEW_SCRIPT], 'the script argument is the current own authority');
    assert.equal(entry.type, 'stdio');
    assert.equal(fs.readFileSync(claudeJsonPath(), 'utf8').includes('deleted-install'), false,
      'no stale path survives the rewrite');

    // Idempotent once adopted.
    const again = await injectMcpConfigs(5710, testHome, { stdioScript: NEW_SCRIPT });
    assert.equal(rowFor(again, 'Claude Code User').action, 'already_configured');
  });

  it('adopts a win32-shaped missing script path too (path shape never decides)', async () => {
    // A win32 absolute script (backslash separators) that does not exist on this host: the rule is the
    // stat answer, never the separator or the directory spelling. Built from the derived layout names so
    // this test never spells the agent directory (tools/layout-literal-lint.js).
    const winScript = ['C:', 'Users', 'example', 'ws', 'memda-home', AGENT_DIR, AGENT_BIN, STDIO_SCRIPT].join('\\');
    fs.writeFileSync(claudeJsonPath(), JSON.stringify({
      mcpServers: { [ENTRY_NAME]:{ type: 'stdio', command: 'node', args: [winScript] } },
    }, null, 2) + '\n');

    const rows = await injectMcpConfigs(5710, testHome, { stdioScript: NEW_SCRIPT, platform: 'linux' });
    assert.equal(rowFor(rows, 'Claude Code User').action, 'updated');
    assert.deepEqual(readEntry().args, [NEW_SCRIPT]);
  });

  // "does not exist" is ENOENT/ENOTDIR ONLY. Any other stat error (EACCES/EPERM/EIO, a
  // timeout) keeps today's refusal, so an unmounted or unreadable drive is never reclaimed.
  it('an EACCES stat on the named script keeps the refusal', async () => {
    const gone = path.join(testHome, 'unreadable-install', AGENT_DIR, AGENT_BIN, STDIO_SCRIPT);
    const seeded = JSON.stringify({
      mcpServers: { [ENTRY_NAME]:{ type: 'stdio', command: process.execPath, args: [gone] } },
    }, null, 2) + '\n';
    fs.writeFileSync(claudeJsonPath(), seeded);
    // The named script's stat is denied through the same filesystem seam the planner reads.
    const realFs = require('fs');
    const fsOps = {
      statSync: (target, ...rest) => {
        if (String(target) === gone) { const error = new Error('EACCES'); error.code = 'EACCES'; throw error; }
        return realFs.statSync(target, ...rest);
      },
    };

    await assert.rejects(
      () => injectMcpConfigs(5710, testHome, { stdioScript: NEW_SCRIPT, fsOps }),
      (error) => error && error.code === 'CLIENT_CONFIG_CONFLICT',
    );
    assert.equal(fs.readFileSync(claudeJsonPath(), 'utf8'), seeded, 'the refused entry is byte-identical');
  });

  it('a foreign command refuses even when a proof for the own entry is present (proof is bound to the bytes)', async () => {
    // Seed a real proof for the own OLD-root entry…
    fs.writeFileSync(claudeJsonPath(), '{\n  "mcpServers": {}\n}\n');
    await injectMcpConfigs(5710, testHome, { stdioScript: OLD_SCRIPT });
    // …then replace the COMMAND with a foreign one, so the bytes no longer equal the recorded region.
    const tampered = JSON.stringify({
      mcpServers: { [ENTRY_NAME]:{ type: 'stdio', command: '/bin/echo', args: [OLD_SCRIPT] } },
    }, null, 2) + '\n';
    fs.writeFileSync(claudeJsonPath(), tampered);

    await assert.rejects(
      () => injectMcpConfigs(5710, testHome, { stdioScript: NEW_SCRIPT }),
      (error) => error && error.code === 'CLIENT_CONFIG_CONFLICT',
    );
    assert.equal(fs.readFileSync(claudeJsonPath(), 'utf8'), tampered, 'the foreign entry is byte-identical');
  });

  it('an own HTTP entry at a DIFFERENT port still refuses (no port heuristic)', async () => {
    const seeded = JSON.stringify({
      mcpServers: { [ENTRY_NAME]:{ type: 'http', url: 'http://localhost:4456/mcp' } },
    }, null, 2) + '\n';
    fs.writeFileSync(claudeJsonPath(), seeded);

    await assert.rejects(
      () => injectMcpConfigs(5710, testHome, { stdioScript: NEW_SCRIPT, transport: 'stdio' }),
      (error) => error && error.code === 'CLIENT_CONFIG_CONFLICT',
    );
    assert.equal(fs.readFileSync(claudeJsonPath(), 'utf8'), seeded, 'bytes preserved');
  });
});

// The SAME finite script transition must fire for the Codex TOML target. An
// UPDATE could refuse its own earlier release entry in `~/.codex/config.toml`
// (`…\memda\releases\v0.10.7-oldrelease\…` vs the current `…\releases\v0.10.7-…-r2\…`) — same install
// root, older release dir — because `_planCodexTarget` consulted ONLY the command transition, while the
// JSON planner consults BOTH. The win32 shapes are built from the derived layout names, so no agent
// directory is spelled (tools/layout-literal-lint.js).
const winInstallScript = (version) => ['C:', 'Users', 'example', 'ws', 'memda-home',
  AGENT_DIR, 'releases', version, AGENT_DIR, AGENT_BIN, STDIO_SCRIPT].join('\\');
const WIN_OLD_SCRIPT = winInstallScript('v0.10.7-oldrelease');
const WIN_NEW_SCRIPT = winInstallScript('v0.10.7-newrelease-r2');

function codexTomlPath() {
  return path.join(testHome, '.codex', 'config.toml');
}

// A TOML basic string doubles every backslash, so the on-disk text of a win32 path is the escaped form.
const tomlEsc = (value) => value.replace(/\\/g, '\\\\');

describe('own-entry script transition — Codex TOML', () => {
  beforeEach(() => {
    setup();
    fs.mkdirSync(path.join(testHome, '.codex'), { recursive: true });
    fs.writeFileSync(codexTomlPath(), '');
  });
  afterEach(teardown);

  it('adopts an own codex entry at an OLDER release dir under the same install root (with a prior proof)', async () => {
    // Run 1: this product writes the codex entry for the OLD release and records its ownership evidence.
    const first = await injectMcpConfigs(5710, testHome, { stdioScript: WIN_OLD_SCRIPT, platform: 'linux' });
    assert.equal(rowFor(first, 'Codex').action, 'added');
    assert.ok(fs.readFileSync(codexTomlPath(), 'utf8').includes(tomlEsc(WIN_OLD_SCRIPT)), 'the old release dir was written');

    // Run 2: the same HOME, a NEW release dir under the SAME root. The entry is the product's own (the
    // manifest binds the exact bytes and the physical file), so it is adopted instead of refusing.
    const second = await injectMcpConfigs(5710, testHome, { stdioScript: WIN_NEW_SCRIPT, platform: 'linux' });
    assert.equal(rowFor(second, 'Codex').action, 'updated');
    const after = fs.readFileSync(codexTomlPath(), 'utf8');
    assert.ok(after.includes(tomlEsc(WIN_NEW_SCRIPT)), 'the script argument is the current own authority');
    assert.equal(after.includes(tomlEsc(WIN_OLD_SCRIPT)), false, 'no stale release path survives the rewrite');

    // Run 3: idempotent once adopted.
    const third = await injectMcpConfigs(5710, testHome, { stdioScript: WIN_NEW_SCRIPT, platform: 'linux' });
    assert.equal(rowFor(third, 'Codex').action, 'already_configured');
  });

  it('refuses a codex entry naming a script from a FOREIGN root with no prior proof', async () => {
    const seeded = `[mcp_servers."${ENTRY_NAME}"]\n`
      + `command = "${process.execPath}"\n`
      + `args = ["${WIN_OLD_SCRIPT.replace(/\\/g, '\\\\')}"]\n`
      + 'enabled = true\n';
    fs.writeFileSync(codexTomlPath(), seeded);

    await assert.rejects(
      () => injectMcpConfigs(5710, testHome, { stdioScript: WIN_NEW_SCRIPT, platform: 'linux' }),
      (error) => error && error.code === 'CLIENT_CONFIG_CONFLICT',
    );
    assert.equal(fs.readFileSync(codexTomlPath(), 'utf8'), seeded, 'the refused entry is byte-identical');
  });
});

// The pure SHAPE probe the caller pairs with a stat. It reports the named script only for
// the own-law shape minus the script comparison, so nothing but a missing `memda-mcp-stdio.js`
// argument can ever be adopted.
describe('_staleStdioScript — the stale-adoption SHAPE', () => {
  it('names the single memda-mcp-stdio.js argument, POSIX or win32, stdio type present or omitted', () => {
    assert.equal(functions1._staleStdioScript({ type: 'stdio', command: 'node', args: ['/a/b/memda-mcp-stdio.js'] }), '/a/b/memda-mcp-stdio.js');
    assert.equal(functions1._staleStdioScript({ command: 'node', args: ['/a/b/memda-mcp-stdio.js'] }), '/a/b/memda-mcp-stdio.js');
    assert.equal(functions1._staleStdioScript({ type: 'stdio', command: 'node', args: ['C:\\a\\b\\memda-mcp-stdio.js'] }), 'C:\\a\\b\\memda-mcp-stdio.js');
  });

  it('refuses every other shape (no script argument, an extra field, an url entry, a non-object)', () => {
    assert.equal(functions1._staleStdioScript({ type: 'stdio', command: 'node', args: ['/a/b/other.js'] }), null, 'not our script name');
    assert.equal(functions1._staleStdioScript({ type: 'stdio', command: 'node', args: [] }), null, 'zero args');
    assert.equal(functions1._staleStdioScript({ type: 'stdio', command: 'node', args: ['/a/memda-mcp-stdio.js', '/b'] }), null, 'two args');
    assert.equal(functions1._staleStdioScript({ type: 'stdio', command: 'node', args: ['/a/memda-mcp-stdio.js'], env: { A: '1' } }), null, 'unknown field');
    assert.equal(functions1._staleStdioScript({ type: 'stdio', command: '', args: ['/a/memda-mcp-stdio.js'] }), null, 'no command');
    assert.equal(functions1._staleStdioScript({ type: 'http', url: 'http://localhost:5710/mcp' }), null, 'http tuple');
    assert.equal(functions1._staleStdioScript({ command: 'wrapper.sh' }), null, 'no script argument');
    assert.equal(functions1._staleStdioScript('string'), null, 'non-object');
  });
});

describe('_ownScriptTransition — the finite transition SHAPE', () => {
  const authority = { command: '/made-up/node/bin/node', args: [NEW_SCRIPT], script: NEW_SCRIPT };
  const expected = { type: 'stdio', command: authority.command, args: [NEW_SCRIPT] };
  const call = (entry, want = expected) => functions1._ownScriptTransition(entry, 'json', want, authority, undefined);

  it('accepts one absolute script different from the current one, with a current-or-literal-node command', () => {
    const withCurrent = call({ type: 'stdio', command: authority.command, args: [OLD_SCRIPT] });
    assert.equal(withCurrent.needsScript, true);
    assert.equal(withCurrent.recordedScript, OLD_SCRIPT);
    assert.equal(withCurrent.needsCommand, false);
    assert.equal(withCurrent.needsType, false);

    const withLiteralNode = call({ type: 'stdio', command: 'node', args: [OLD_SCRIPT] });
    assert.equal(withLiteralNode.needsScript, true);
    assert.equal(withLiteralNode.needsCommand, true, 'the literal node is upgraded too');

    const withOldRuntime = call({ type: 'stdio', command: '/made-up/old-node/bin/node', args: [OLD_SCRIPT] });
    assert.equal(withOldRuntime.needsCommand, true, 'an older absolute runtime is upgraded too');

    const omittedType = call({ command: authority.command, args: [OLD_SCRIPT] });
    assert.equal(omittedType.needsType, true, 'a missing stdio type is added');
  });

  it('refuses a relative script, zero or many args, the current script, an unknown field and an HTTP tuple', () => {
    assert.equal(call({ type: 'stdio', command: authority.command, args: [`${AGENT_DIR}/${AGENT_BIN}/${STDIO_SCRIPT}`] }), null, 'relative script');
    assert.equal(call({ type: 'stdio', command: authority.command, args: [] }), null, 'zero args');
    assert.equal(call({ type: 'stdio', command: authority.command, args: [OLD_SCRIPT, '/extra'] }), null, 'two args');
    assert.equal(call({ type: 'stdio', command: authority.command, args: [NEW_SCRIPT] }), null, 'already current');
    assert.equal(call({ type: 'stdio', command: authority.command, args: [OLD_SCRIPT], env: { A: '1' } }), null, 'unknown field');
    assert.equal(call({ type: 'http', url: 'http://localhost:4456/mcp' }, { type: 'http', url: 'http://localhost:5710/mcp' }), null, 'HTTP tuple');
    assert.equal(call(null), null, 'not an object');
  });
});

// The REBUILD side: the client-config lock RE-CREATES an owned error whenever it
// also observed a cleanup phase (`_newError` -> `_carryAttribution`). The two location fields a conflict
// line is built from (`entry`, `configFile`) must survive that rebuild exactly like `client` already
// does, or the installer silently falls back to the old generic line on the one path where something
// else also went wrong. Driven through the lock's own public seam (a failing directory close), the way
// tests-integration/client-config-lock.test.js drives the same case.
describe('_carryAttribution — a rebuilt conflict keeps its fixed location fields', () => {
  const { createClientConfigLock } = require('../lib/client-config-lock');
  const { ClientConfigError } = require('../lib/mcp-client-config');

  /** A throwaway HOME whose `.memda/locks` leaf already exists (0755: no group/other write bit). */
  function lockContext() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-lock-conflict-'));
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { mode: 0o700 });
    const lockDir = path.join(home, '.memda', 'locks');
    fs.mkdirSync(lockDir, { recursive: true, mode: 0o755 });
    fs.chmodSync(lockDir, 0o755);
    return { root, home, lockDir };
  }

  /** `fs` with the directory-close observation injected, so the release adds one cleanup phase. */
  function failingDirectoryClose() {
    return Object.assign({}, fs, {
      closeSync: (fd) => {
        let isDirectory = false;
        try { isDirectory = fs.fstatSync(fd).isDirectory(); } catch { isDirectory = false; }
        if (isDirectory) {
          const error = new Error('EBADF: injected directory close failure');
          error.code = 'EBADF';
          throw error;
        }
        return fs.closeSync(fd);
      },
    });
  }

  async function rebuild(code, options) {
    const ctx = lockContext();
    try {
      const lock = createClientConfigLock({ fsOps: failingDirectoryClose() });
      let thrown = null;
      await assert.rejects(
        lock(() => { throw new ClientConfigError(code, options); }, { homeDir: ctx.home, lockDir: ctx.lockDir }),
        (error) => { thrown = error; return true; },
      );
      return thrown;
    } finally {
      fs.rmSync(ctx.root, { recursive: true, force: true });
    }
  }

  it('keeps entry and configFile across the rebuild, and keeps the newly observed phase', async () => {
    const rebuilt = await rebuild('CLIENT_CONFIG_CONFLICT', {
      client: 'claude-code',
      entry: ENTRY_NAME,
      configFile: '~/.claude.json',
    });
    assert.equal(rebuilt.code, 'CLIENT_CONFIG_CONFLICT', 'the safe primary code is retained');
    assert.equal(rebuilt.client, 'claude-code');
    assert.equal(rebuilt.entry, ENTRY_NAME, 'the entry name survives the rebuild');
    assert.equal(rebuilt.configFile, '~/.claude.json', 'the config-file label survives the rebuild');
    assert.deepEqual(rebuilt.secondaryIssues, [{ phase: 'directory-close', code: 'IO_ERROR' }],
      'the rebuild still reports what it newly observed');
  });

  it('carries nothing new for a code that has no location to carry', async () => {
    const rebuilt = await rebuild('CLIENT_CONFIG_UPDATE_FAILED', { client: 'claude-code' });
    assert.equal(rebuilt.code, 'CLIENT_CONFIG_UPDATE_FAILED');
    assert.equal(rebuilt.client, 'claude-code');
    assert.equal(rebuilt.entry, undefined, 'no entry name is invented');
    assert.equal(rebuilt.configFile, undefined, 'no file label is invented');
  });
});

// The second half of the fix — the FIXED config-file label a refusal carries. The
// mapping is TOTAL over the ensure targets (like MCP_TARGET_CLIENTS) and every value must be one the
// ClientConfigError constructor accepts, so a new target id fails HERE instead of producing a label the
// error class refuses (or an anonymous refusal in the installer).
describe('_targetConfigFileLabel — the fixed file-label vocabulary', () => {
  it('maps every MCP target onto a label the error class accepts, and refuses an unmapped id', () => {
    const S = require('../lib/mcp-client-config');
    const integration = require('../lib/mcp-integration');
    const labels = new Set();
    for (const target of integration.MCP_TARGETS) {
      const label = functions1._targetConfigFileLabel(target);
      assert.equal(typeof label, 'string', `${target.id} has a label`);
      assert.ok(label.startsWith('~') || label.startsWith('<'), `${target.id}: ${label} is a display label`);
      assert.doesNotThrow(
        () => new S.ClientConfigError('CLIENT_CONFIG_CONFLICT', { entry: ENTRY_NAME, configFile: label }),
        `${target.id}: ${label} is inside the frozen vocabulary`,
      );
      labels.add(label);
    }
    assert.equal(labels.size, integration.MCP_TARGETS.length, 'distinct files are distinctly named');
    assert.throws(() => functions1._targetConfigFileLabel({ id: 'no-such-target' }), TypeError);
  });
});
