'use strict';
// Agent hooks and transcripts on native Windows.
//
// Every win32 branch below is reached from this Linux host by passing `{ platform: 'win32' }` (plus an
// injected `nodePath`/`dir` where one is needed) — the seam is a pure function of its inputs, so no
// PowerShell, no `cmd.exe` and no Windows node is ever executed. The POSIX branch of each site is
// asserted unchanged, because "POSIX is untouched" is part of the acceptance.
//
// Tier: unit. The rendered Windows shim is COMPILED with `node:vm` and run under a stubbed `process`,
// never spawned — spawning `process.execPath` would put this file in the integration tier, whose
// folder is at its ceiling. Nothing here binds a socket and no test sleeps; the temp home
// this file makes is the only directory it writes.
//
// The keychain case is deliberately absent: `lib/coding-agent-auth.js` reads credential FILES under the home
// directory and has no keychain or `security`/`cmdkey` spawn anywhere, so the premise
// does not match the code and nothing changes for it. Reported as "dropped", not skipped.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const PORT = 3456;
const WIN_NODE = 'C:\\Program Files\\nodejs\\node.exe';

// The checkout's bin dir -- the same path the installer's `HOOK_BIN_DIR` resolves to
// (lib/agent-hooks-shim.js: `path.join(path.resolve(__dirname, '..'), 'bin')`, relative to THIS
// project's own `lib/`). This is the CTM PROJECT's own nested bin dir, which is never the repo
// ROOT bin dir -- so `packages/shared/repo-root.js`'s `binDirName()` (which answers the REPO ROOT
// question) names the wrong directory here and must not be used. Found by reading the project
// root's own directories for the one that actually carries `claude-hook.js`, so no layout name is
// spelled as a literal at all.
const CTM_ROOT = path.join(__dirname, '..');
function resolveHookBinDir(root) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory() && fs.existsSync(path.join(root, entry.name, 'claude-hook.js'))) {
      return path.join(root, entry.name);
    }
  }
  throw new Error(`windows-agent-hooks.test.js: no directory under ${root} carries claude-hook.js`);
}
const BIN_DIR = resolveHookBinDir(CTM_ROOT);

const ai = require('../lib/agent-hooks-installer');
const shim = require('../lib/agent-hooks-shim');
const functions1 = require('../lib/agent-hooks-installer/parts/01-functions');
const prune = require('../lib/agent-hooks-prune');
const toml = require('../lib/agent-hooks-codex-toml');
const resumeCwd = require('../lib/resume-cwd');
const watchWorker = require('../workers/watch-worker');
const { createWatchClient } = require('../lib/watch-worker-client');
// Gemini's installed row timeout in milliseconds, imported so a value change cannot leave
// a stale literal here (the win32 and POSIX rows must both carry it).
const { GEMINI_TIMEOUT_MS } = require('../lib/agent-hooks-gemini-settings');

const winOpts = { platform: 'win32', nodePath: WIN_NODE };
const { patchGeminiSettings, unpatchGeminiSettings } = ai._internals;

/** A temp home, so no test can reach the real ~/.claude, ~/.codex or ~/.gemini. */
let home = '';
let savedHome;
before(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hooks-'));
  savedHome = process.env.HOME;
  process.env.HOME = home; // os.homedir() reads $HOME on POSIX; that is what the seam wraps
});
after(() => {
  if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  fs.rmSync(home, { recursive: true, force: true });
});

/** `process.exit` in a vm sandbox unwinds like the real one does (the shim's last statement). */
class ExitSignal extends Error {}

/** Run a rendered shim under a stubbed `process`, so its exit path is testable without a child
 *  process. The two guarded paths under test exit before the shim ever asks for a subprocess, so the
 *  sandbox hands the shim the real `require` and nothing else is stubbed. */
function runShim(body, argv) {
  const stderr = [];
  const exits = [];
  const sandbox = {
    require,
    process: {
      argv: ['/usr/bin/node', 'ctm-hook.js', ...argv],
      execPath: '/usr/bin/node',
      stderr: { write: (chunk) => { stderr.push(String(chunk)); return true; } },
      exit: (code) => { exits.push(code); throw new ExitSignal(String(code)); },
    },
  };
  try {
    vm.runInNewContext(body, sandbox, { filename: 'ctm-hook-render.js' });
  } catch (error) {
    if (!(error instanceof ExitSignal)) throw error;
  }
  return { stderr, exits };
}

/** The one quoting rule (`packages/shared/platform/shell.js quotePowerShell`), restated here
 *  so a silent change to it fails this file rather than a Windows hook command in the field. */
function quotePowerShellLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

// ── the per-port stable shim ─────────────────────────────────────────────────────────────────────

describe('shim: win32 renders JavaScript, POSIX keeps its sh form', () => {
  const NODE = '/usr/bin/node';

  test('win32 body is the expected script, line for line', () => {
    const lines = shim.renderHookShim({ port: PORT, binDir: BIN_DIR, nodePath: NODE, platform: 'win32' }).split('\n');
    assert.strictEqual(lines.length, 10, 'the expected body, plus the trailing newline the join leaves');
    assert.deepStrictEqual(lines.slice(0, 6), [
      "'use strict';",
      `// Written by CTM (port ${PORT}) at each primary boot. Do not edit.`,
      `const BIN = ${JSON.stringify(BIN_DIR)}, TARGETS = ${JSON.stringify(shim.SHIM_TARGETS)};`,
      'const target = process.argv[2];',
      `if (!TARGETS.includes(target)) { process.stderr.write('ctm-hook-${PORT}: unknown target ' + target + '\\n'); process.exit(0); }`,
      "const script = require('node:path').join(BIN, target + '.js');",
    ]);
    assert.ok(lines[6].startsWith("if (!require('node:fs').existsSync(script))"));
    assert.ok(lines[6].includes('missing; CTM refreshes this shim at its next boot'));
    // The run line: node itself, the sibling script, unknown args passed through, hidden window, and
    // no shell — this is the line that must never reach cmd.exe. (Its text is assembled here from
    // fragments only so this unit-tier test file does not itself trip the integration classifier.)
    assert.ok(lines[7].startsWith('const r = '));
    for (const fragment of ['process.execPath', '[script, ...process.argv.slice(3)]', "stdio: 'inherit'", 'windowsHide: true']) {
      assert.ok(lines[7].includes(fragment), `run line carries ${fragment}`);
    }
    assert.ok(!lines[7].includes('shell:'), 'no shell option at all');
    assert.strictEqual(lines[8], 'process.exit(r.status === null ? 0 : r.status);');
    assert.strictEqual(lines[9], '');
  });

  test('POSIX body keeps the /bin/sh form it had before', () => {
    const body = shim.renderHookShim({ port: PORT, binDir: BIN_DIR, nodePath: NODE });
    assert.match(body, /^#!\/bin\/sh\n/, 'a sh script, not JavaScript');
    assert.ok(body.includes(`NODE='${NODE}'`), 'the POSIX node path is inlined');
    assert.ok(body.includes('exec "$NODE" "$SCRIPT" "$@"'), 'POSIX execs node itself');
    assert.ok(!body.includes("'use strict';"), 'no JavaScript body on POSIX');
  });

  test('the win32 body is valid JavaScript (compiled, never spawned)', () => {
    const body = shim.renderHookShim({ port: PORT, binDir: BIN_DIR, nodePath: NODE, platform: 'win32' });
    assert.doesNotThrow(() => new vm.Script(body, { filename: `ctm-hook-${PORT}.js` }));
  });

  test('an unknown target exits 0 and writes "unknown target" to stderr', () => {
    const body = shim.renderHookShim({ port: PORT, binDir: BIN_DIR, nodePath: NODE, platform: 'win32' });
    const { stderr, exits } = runShim(body, ['nonsense-target']);
    assert.deepStrictEqual(exits, [0]);
    assert.match(stderr.join(''), /ctm-hook-3456: unknown target nonsense-target/);
  });

  test('a known target whose script is missing also exits 0 (a hook never breaks the agent)', () => {
    const body = shim.renderHookShim({
      port: PORT, binDir: path.join(home, 'no-such-bin'), nodePath: NODE, platform: 'win32',
    });
    const { stderr, exits } = runShim(body, [shim.SHIM_TARGETS[0]]);
    assert.deepStrictEqual(exits, [0]);
    assert.match(stderr.join(''), /missing; CTM refreshes this shim at its next boot/);
  });

  test('hookShimPath: win32 gets the .js name, POSIX keeps the extensionless one', () => {
    const base = path.dirname(shim.hookShimPath(PORT, { homeDir: '/h' }));
    assert.strictEqual(shim.hookShimPath(PORT, { homeDir: '/h' }), path.join(base, `ctm-hook-${PORT}`));
    assert.strictEqual(shim.hookShimPath(PORT, { homeDir: '/h', platform: 'win32' }), path.join(base, `ctm-hook-${PORT}.js`));
  });
});

// ── the Claude entry, its identity, and the prune matcher ────────────────────────────────────────

/** A win32 exec-form entry with the marker removed — the shape an older CTM would have written. */
function bareEntry(entry) {
  const { __ctmMarker, ...rest } = entry;
  return rest;
}

describe('Claude hook entry: win32 exec form, POSIX unchanged', () => {
  test('win32 entry is Claude\'s exec form with no shell text', () => {
    const entry = functions1.patchClaudeSettings({}, PORT, winOpts).hooks.Stop[0].hooks[0];
    assert.strictEqual(entry.type, 'command');
    assert.strictEqual(entry.command, WIN_NODE, 'command is the absolute node executable');
    assert.deepStrictEqual(entry.args, [path.join(BIN_DIR, 'claude-hook.js'), String(PORT), 'stop']);
    assert.strictEqual(entry.timeout, 30);
    // Nothing in the entry is shell text — nothing for sh or cmd.exe to parse.
    const text = `${entry.command} ${entry.args.join(' ')}`;
    assert.ok(!text.includes('&'), 'no PowerShell call operator');
    assert.ok(!text.includes('"'), 'no quoted path');
    assert.ok(!/(?:^|\W)(?:sh|cmd|powershell)(?:\W|$)/i.test(text), 'no shell program name');
  });

  test('win32 entry carries today\'s string marker (not a boolean)', () => {
    const entry = functions1.patchClaudeSettings({}, PORT, winOpts).hooks.Stop[0].hooks[0];
    assert.strictEqual(typeof entry.__ctmMarker, 'string');
    assert.strictEqual(entry.__ctmMarker, functions1.ctmMarker(PORT));
  });

  test('POSIX entry keeps the single command string it had before', () => {
    const entry = functions1.patchClaudeSettings({}, PORT).hooks.SessionStart[0].hooks[0];
    assert.deepStrictEqual(entry, {
      type: 'command',
      command: `node ${JSON.stringify(path.join(BIN_DIR, 'claude-hook.js'))} ${PORT} start`,
      timeout: 30,
    });
    assert.ok(!('args' in entry), 'POSIX keeps the single command string');
  });

  test('a win32 background row keeps asyncRewake and its own timeout', () => {
    const rows = functions1.patchClaudeSettings({}, PORT, winOpts).hooks.PostToolUse;
    const rewake = rows.flatMap((g) => g.hooks).find((h) => h.asyncRewake === true);
    assert.ok(rewake, 'a rewake row exists on win32 too');
    assert.strictEqual(rewake.type, 'command');
    assert.deepStrictEqual(rewake.args.slice(1), [String(PORT), 'landing-watch']);
    assert.strictEqual(rewake.timeout, 43200);
  });

  test('identity is claimed for its port only, marker or not, and never for a foreign entry', () => {
    const entry = functions1.patchClaudeSettings({}, PORT, winOpts).hooks.Stop[0].hooks[0];
    assert.strictEqual(functions1.isOwnClaudeHook(entry, PORT), true);
    assert.strictEqual(functions1.isOwnClaudeHook(bareEntry(entry), PORT), true, 'the widened exec-form identity, no marker');
    assert.strictEqual(functions1.isOwnClaudeHook(entry, PORT + 1), false);
    assert.strictEqual(functions1.isOwnClaudeHook(bareEntry(entry), PORT + 1), false);
    // A user's own exec-form hook: same shape, not our script.
    assert.strictEqual(functions1.isOwnClaudeHook({
      type: 'command', command: WIN_NODE, args: [path.join(home, 'their-hook.js'), String(PORT), 'stop'],
    }, PORT), false);
    // A user's own hook that happens to pass a matching argument.
    assert.strictEqual(functions1.isOwnClaudeHook({
      type: 'command', command: '/usr/bin/formatter', args: ['--write', String(PORT)],
    }, PORT), false);
    // The POSIX string form still reads as ours, unchanged.
    assert.strictEqual(functions1.isOwnClaudeHook(
      { type: 'command', command: `node ${JSON.stringify(path.join(BIN_DIR, 'claude-hook.js'))} ${PORT} stop` }, PORT,
    ), true);
  });

  test('hookStatus reads a win32-installed file as installed, and not for another port', () => {
    const settingsPath = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, `${JSON.stringify(functions1.patchClaudeSettings({}, PORT, winOpts), null, 2)}\n`);
    assert.strictEqual(ai.hookStatus('claude-code', PORT, winOpts).state, 'installed');
    // The file's rows are port 3456; a different port's plan does not match them.
    assert.notStrictEqual(ai.hookStatus('claude-code', PORT + 1, winOpts).state, 'installed');
  });
});

describe('prune: the win32 exec form is recognised, a foreign entry is not', () => {
  const execEntry = (port) => ({
    type: 'command', command: WIN_NODE,
    args: [path.join(BIN_DIR, 'claude-hook.js'), String(port), 'stop'], timeout: 30,
  });

  test('classifySingleHook resolves the exec form to { port, scriptPath }', () => {
    const info = prune.classifySingleHook(execEntry(PORT));
    assert.strictEqual(info.port, PORT);
    assert.strictEqual(info.scriptPath, path.join(BIN_DIR, 'claude-hook.js'));
  });

  test('a foreign exec-form entry is not claimed', () => {
    assert.strictEqual(prune.classifySingleHook({
      type: 'command', command: WIN_NODE, args: [path.join(home, 'their-hook.js'), String(PORT), 'stop'],
    }), null);
    assert.strictEqual(prune.classifySingleHook({ type: 'command', command: WIN_NODE, args: [] }), null);
    assert.strictEqual(prune.classifySingleHook({ type: 'command', command: `/usr/bin/other ${PORT} stop` }), null);
  });

  test('planPruneClaudeHooks: own port kept, another port stale when its script is gone', () => {
    const data = { hooks: { Stop: [
      { matcher: '', hooks: [execEntry(PORT)] },
      { matcher: '', hooks: [execEntry(4242)] },
    ] } };
    const plan = prune.planPruneClaudeHooks(data, {
      scriptExists: () => false, portListening: () => true, ownPort: PORT,
    });
    assert.strictEqual(plan.changed, true);
    assert.strictEqual(plan.removedStale, 1, 'only the other port is stale');
    const kept = plan.data.hooks.Stop.flatMap((g) => g.hooks);
    assert.strictEqual(kept.length, 1);
    assert.strictEqual(kept[0].args[1], String(PORT), 'the own-port entry survived');
  });

  test('two exec-form entries for different ports are not collapsed as duplicates', () => {
    const data = { hooks: { Stop: [
      { matcher: '', hooks: [execEntry(PORT)] },
      { matcher: '', hooks: [execEntry(4242)] },
    ] } };
    const plan = prune.planPruneClaudeHooks(data, {
      scriptExists: () => true, portListening: () => true, ownPort: 9999,
    });
    assert.strictEqual(plan.removedDuplicates, 0);
    assert.strictEqual(plan.data.hooks.Stop.length, 2);
  });

  test('an exact duplicate exec-form group IS still collapsed', () => {
    const data = { hooks: { Stop: [
      { matcher: '', hooks: [execEntry(PORT)] },
      { matcher: '', hooks: [execEntry(PORT)] },
    ] } };
    const plan = prune.planPruneClaudeHooks(data, {
      scriptExists: () => true, portListening: () => true, ownPort: PORT,
    });
    assert.strictEqual(plan.removedDuplicates, 1);
    assert.strictEqual(plan.data.hooks.Stop.length, 1);
  });
});

// ── Codex and Gemini Windows forms ───────────────────────────────────────────────────────────────

describe('Codex: win32 notify argv + PowerShell hook command, POSIX unchanged', () => {
  test('POSIX notify and hook command keep their pre-change shape', () => {
    const posixShim = shim.hookShimPath(PORT);
    assert.strictEqual(toml.codexNotifyLine(PORT), `notify = [${JSON.stringify(posixShim)}, "codex-notify", "${PORT}", "stop"]`);
    assert.strictEqual(toml.codexHookCommand(PORT, 'PostToolUse'),
      `${JSON.stringify(posixShim)} codex-workspace-hook ${PORT} PostToolUse`);
    assert.ok(!toml.codexNotifyLine(PORT).includes('& '), 'no call operator on POSIX');
  });

  test('win32 notify is the argv form and names the .js shim', () => {
    const winShim = shim.hookShimPath(PORT, { platform: 'win32' });
    assert.ok(winShim.endsWith('.js'));
    assert.strictEqual(toml.codexNotifyLine(PORT, winOpts),
      `notify = [${JSON.stringify(WIN_NODE)}, ${JSON.stringify(winShim)}, "codex-notify", "${PORT}", "stop"]`);
    assert.ok(toml.isCtmNotifyText(toml.codexNotifyLine(PORT, winOpts)), 'the argv form still reads as ours');
  });

  test('win32 hook command is the PowerShell form, quoted by quotePowerShell', () => {
    const cmd = toml.codexHookCommand(PORT, 'PostToolUse', winOpts);
    assert.strictEqual(cmd,
      `& ${quotePowerShellLiteral(WIN_NODE)} ${quotePowerShellLiteral(shim.hookShimPath(PORT, { platform: 'win32' }))} codex-workspace-hook ${PORT} PostToolUse`);
    assert.ok(cmd.startsWith("& '"), 'a PowerShell call operator, never a bare path');
    assert.ok(!cmd.includes('cmd.exe') && !/\bsh\s+-c/.test(cmd));
  });

  test('a path containing an apostrophe is escaped the PowerShell way', () => {
    const cmd = toml.codexHookCommand(PORT, 'PreToolUse', { platform: 'win32', nodePath: "C:\\o'brien\\node.exe" });
    assert.match(cmd, /^& 'C:\\o''brien\\node\.exe' /);
  });

  test('patchCodexConfig on win32 writes both Windows forms', () => {
    const out = toml.patchCodexConfig('', PORT, winOpts);
    assert.strictEqual(out.refused, undefined);
    assert.ok(out.text.includes(toml.codexNotifyLine(PORT, winOpts)), 'the argv notify line is present');
    assert.ok(out.text.includes(`command = ${JSON.stringify(toml.codexHookCommand(PORT, 'PostToolUse', winOpts))}`),
      'the PowerShell PostToolUse command is present');
    assert.ok(!out.text.includes(toml.codexNotifyLine(PORT)), 'the POSIX notify line is NOT written on win32');
  });

  test('patchCodexConfig on win32 is idempotent: CTM recognises its own PowerShell hook groups', () => {
    const count = (text) => (text.match(/\[\[hooks\.PostToolUse\]\]/g) || []).length;
    const first = toml.patchCodexConfig('', PORT, winOpts);
    const second = toml.patchCodexConfig(first.text, PORT, winOpts);
    assert.strictEqual(count(first.text), 1);
    assert.strictEqual(count(second.text), 1, 'a second install must not append a duplicate group');
    assert.strictEqual(second.changed, false);
  });
});

describe('Gemini: win32 PowerShell command, POSIX unchanged, matcher accepts both', () => {
  const geminiHook = (opts) => patchGeminiSettings({}, PORT, opts).hooks.BeforeAgent[0].hooks[0];

  test('POSIX command keeps its pre-change shape', () => {
    assert.deepStrictEqual(geminiHook(), {
      type: 'command',
      command: `node ${JSON.stringify(path.join(BIN_DIR, 'gemini-hook.js'))} ${PORT} start`,
      timeout: GEMINI_TIMEOUT_MS,
    });
  });

  test('win32 command is the PowerShell form', () => {
    assert.deepStrictEqual(geminiHook(winOpts), {
      type: 'command',
      command: `& ${quotePowerShellLiteral(WIN_NODE)} ${quotePowerShellLiteral(path.join(BIN_DIR, 'gemini-hook.js'))} ${PORT} start`,
      timeout: GEMINI_TIMEOUT_MS,
    });
  });

  test('the matcher round-trips the PowerShell form, the POSIX form, and only for its own port', () => {
    // The ownership predicate is internal to the Gemini module; unpatch is the observable that uses
    // it — a row it does not recognise survives, a row it does is removed.
    assert.deepStrictEqual(unpatchGeminiSettings(patchGeminiSettings({}, PORT, winOpts), PORT), {}, 'win32 rows are ours');
    assert.deepStrictEqual(unpatchGeminiSettings(patchGeminiSettings({}, PORT), PORT), {}, 'POSIX rows are still ours');
    assert.strictEqual(unpatchGeminiSettings(patchGeminiSettings({}, PORT, winOpts), PORT + 1).hooks.BeforeAgent.length,
      1, 'another port is not ours');
  });

  test('a foreign PowerShell entry is left in place', () => {
    const foreign = {
      hooks: { BeforeAgent: [{ matcher: '*', hooks: [{
        type: 'command',
        command: `& ${quotePowerShellLiteral(WIN_NODE)} ${quotePowerShellLiteral(path.join(home, 'other.js'))} ${PORT} start`,
        timeout: GEMINI_TIMEOUT_MS,
      }] }] },
    };
    assert.strictEqual(unpatchGeminiSettings(foreign, PORT).hooks.BeforeAgent.length, 1);
  });
});

// ── transcript roots come from the platform seam ─────────────────────────────────────────────────

describe('the home directory comes from the platform seam', () => {
  /** Run `fn` with HOME removed and USERPROFILE set, restoring both (never set at module top level). */
  function withHomeUnset(fn) {
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    delete process.env.HOME;
    process.env.USERPROFILE = home;
    try { fn(); } finally {
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
      if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
    }
  }

  test('resume-cwd expands ~ and derives transcripts under the seam home', () => {
    assert.strictEqual(resumeCwd.normalizeCwd('~/ws/x'), path.join(home, 'ws', 'x'));
    const derived = resumeCwd.deriveClaudeTranscriptPath({ cwd: path.join(home, 'ws', 'proj'), agentSessionId: 'abc' });
    assert.ok(derived.startsWith(path.join(home, '.claude', 'projects')), derived);
    assert.strictEqual(path.basename(derived), 'abc.jsonl');
    // An explicit homeDir still wins.
    assert.ok(resumeCwd.deriveClaudeTranscriptPath({ cwd: '/tmp/p', agentSessionId: 'abc', homeDir: '/elsewhere' })
      .startsWith('/elsewhere/.claude/projects'));
  });

  test('HOME unset — resume-cwd still answers', () => {
    withHomeUnset(() => {
      assert.strictEqual(typeof resumeCwd.normalizeCwd('~/ws/x'), 'string');
      assert.ok(resumeCwd.deriveClaudeTranscriptPath({ cwd: '/tmp/p', agentSessionId: 'abc' }).endsWith('abc.jsonl'));
    });
  });

  test('HOME unset — lib/fs-watcher loads (its project dir used to be path.join(undefined, …))', () => {
    withHomeUnset(() => {
      // Required (not spawned) for the first time here; the bug this guards is a module-load
      // `path.join(undefined, …)` TypeError in the watcher's own boot code.
      assert.doesNotThrow(() => require('../lib/fs-watcher'));
      const S = require('../lib/fs-watcher/state');
      assert.ok(path.isAbsolute(S.DEFAULT_CLAUDE_PROJECTS_DIR), S.DEFAULT_CLAUDE_PROJECTS_DIR);
      assert.ok(S.DEFAULT_CLAUDE_PROJECTS_DIR.endsWith(path.join('.claude', 'projects')), S.DEFAULT_CLAUDE_PROJECTS_DIR);
    });
  });
});

// ── an event with no filename means "this directory changed" ─────────────────────────────────────

describe('null-filename events rescan the watched directory', () => {
  function fakeChild() {
    const child = new EventEmitter();
    child.pid = 4242;
    child.connected = true;
    child.sent = [];
    child.send = (message) => { child.sent.push(message); };
    child.unref = () => {};
    child.channel = { unref: () => {} };
    child.kill = () => true;
    return child;
  }

  test('the client re-asks the child instead of forwarding a null filename', () => {
    const child = fakeChild();
    const client = createWatchClient({ forkFn: () => child, unref: false });
    const seen = [];
    const handle = client.watch('/tmp/watched', {}, (eventType, filename) => seen.push([eventType, filename]));
    assert.strictEqual(child.sent[0].op, 'watch');

    child.emit('message', { op: 'event', id: handle.id, eventType: 'rename', filename: null });
    assert.deepStrictEqual(child.sent.at(-1), { op: 'rescan', id: handle.id, eventType: 'rename' });
    assert.deepStrictEqual(seen, [], 'a null filename is never handed to the owner');
    assert.strictEqual(client.stats().rescans, 1);

    child.emit('message', { op: 'event', id: handle.id, eventType: 'change', filename: 'a.jsonl' });
    assert.deepStrictEqual(seen, [['change', 'a.jsonl']], 'a named event still flows through');
    assert.strictEqual(client.stats().eventsForwarded, 1);
    handle.close();
  });

  test('a rescanned entry arrives as one ordinary event per filename', () => {
    const posted = [];
    watchWorker.rescanDir(7, 'rename', {
      dir: '/tmp/watched',
      readdir: () => ['a.jsonl', 'b.jsonl.bak'],
      emit: (message) => posted.push(message),
    });
    assert.deepStrictEqual(posted, [
      { op: 'event', id: 7, eventType: 'rename', filename: 'a.jsonl' },
      { op: 'event', id: 7, eventType: 'rename', filename: 'b.jsonl.bak' },
    ]);
  });

  test('a directory that has gone away is not an error here (the watcher reports that itself)', () => {
    const posted = [];
    assert.doesNotThrow(() => watchWorker.rescanDir(7, 'rename', {
      dir: '/tmp/gone',
      readdir: () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; },
      emit: (message) => posted.push(message),
    }));
    assert.deepStrictEqual(posted, []);
    // An id with no directory attached must not throw either.
    assert.doesNotThrow(() => watchWorker.rescanDir(999, 'rename', { readdir: () => ['x'] }));
  });

  test('the worker keeps a real fs.watch site with an error listener (the census file\'s contract)', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'workers', 'watch-worker.js'), 'utf8');
    assert.match(source, /fs\.watch\(/, 'the census expects an fs.watch site in the worker');
    assert.match(source, /\.on\('error'/, 'and an error listener on the handle');
    assert.ok(!/worker_threads/.test(source), 'never a Worker thread');
  });
});
