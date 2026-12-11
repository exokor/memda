// Unit tests for lib/agent-hooks-installer.js — idempotent plan/apply and
// round-trip preservation of user's own config.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const shim = require('../lib/agent-hooks-shim');

// Force a fresh HOME so we don't touch the user's actual ~/.claude/*
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hooks-test-'));
const ORIGINAL_HOME = process.env.HOME;

before(() => { process.env.HOME = TEST_HOME; });
after(() => {
  process.env.HOME = ORIGINAL_HOME;
  try { fs.rmSync(TEST_HOME, { recursive: true, force: true }); } catch {}
});

// Import AFTER the HOME override so any cached paths resolve to TEST_HOME
const ai = require('../lib/agent-hooks-installer');
// the three installed native timeouts this
// suite pins, read from their own modules so a value change cannot leave a stale literal behind.
const { GEMINI_TIMEOUT_MS } = require('../lib/agent-hooks-gemini-settings');
const { CURSOR_HOOK_TIMEOUT_S } = require('../lib/agent-hooks-installer/parts/01-functions');
const MEMORY_TIMEOUT_S = require('../lib/agent-hooks-codex-workspace').EVENT_SPECS.UserPromptSubmit.timeout;

test('install — writes a plausible settings.json for claude-code', () => {
  const plan = ai.planInstall('claude-code', 4000);
  assert.strictEqual(plan.agent, 'claude-code');
  assert.strictEqual(plan.willWrite, true);
  assert.ok(plan.filePath.endsWith('/.claude/settings.json'));
  const r = ai.applyPlan(plan);
  assert.strictEqual(r.written, true);
  const written = fs.readFileSync(plan.filePath, 'utf8');
  const parsed = JSON.parse(written);
  assert.ok(parsed.hooks, 'has hooks object');
  assert.ok(Array.isArray(parsed.hooks.SessionStart));
  assert.ok(Array.isArray(parsed.hooks.Stop));
  // Commands must reference our bin
  const cmd = parsed.hooks.SessionStart[0].hooks[0].command;
  assert.match(cmd, /bin\/claude-hook\.js.*4000.*start/);
});

test('install: exactly one CTM-marked PostModelSwitch entry with a command ending in " model"', () => {
  // Uses the fixture state left by the previous test (already installed for
  // TEST_HOME/port 4000) — reads it back rather than re-installing, so this
  // test doesn't disturb the file's later idempotency/isInstalled assertions.
  const plan = ai.planInstall('claude-code', 4000);
  const p = plan.filePath;
  const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.ok(Array.isArray(parsed.hooks.PostModelSwitch), 'has PostModelSwitch array');
  assert.strictEqual(parsed.hooks.PostModelSwitch.length, 1);
  const cmd = parsed.hooks.PostModelSwitch[0].hooks[0].command;
  assert.match(cmd, /bin\/claude-hook\.js.*4000.*model$/, 'command must end in " model"');
});

test('uninstall — removes the PostModelSwitch entry we installed (isolated HOME)', () => {
  const HOME3 = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hooks-test3-'));
  const ORIG = process.env.HOME;
  process.env.HOME = HOME3;
  try {
    const ai3 = require('../lib/agent-hooks-installer');
    ai3.applyPlan(ai3.planInstall('claude-code', 4000));
    ai3.applyPlan(ai3.planUninstall('claude-code', 4000));
    const p = path.join(HOME3, '.claude/settings.json');
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    const remaining = parsed.hooks && parsed.hooks.PostModelSwitch;
    assert.ok(!remaining || remaining.length === 0, 'PostModelSwitch entries removed by uninstall');
  } finally {
    process.env.HOME = ORIG;
    try { fs.rmSync(HOME3, { recursive: true, force: true }); } catch {}
  }
});

test('install — idempotent (second call is a no-op)', () => {
  const plan1 = ai.planInstall('claude-code', 4000);
  assert.strictEqual(plan1.willWrite, false, 'second planInstall should be no-op');
});

test('install — codex writes [otel] + top-level notify array named by the stable shim', () => {
  ai.install('codex', 4000);
  const body = fs.readFileSync(path.join(TEST_HOME, '.codex/config.toml'), 'utf8');
  assert.match(body, /\[otel\]/);
  assert.match(body, /localhost:4000/);
  // Codex expects notify as a top-level array (NOT a [notify] section —
  // that fails Codex startup with "invalid type: map, expected a sequence").
  assert.match(body, /^notify\s*=\s*\[/m, 'notify must be a top-level array');
  assert.doesNotMatch(body, /^\[notify\]\s*$/m, 'must NOT be a [notify] section');
  // No checkout path: the config names the per-port shim, whose BODY CTM rewrites at each boot.
  const shimPath = path.join(TEST_HOME, '.memda', 'bin', 'ctm-hook-4000');
  assert.ok(body.includes(`notify = [${JSON.stringify(shimPath)}, "codex-notify", "4000", "stop"]`), body);
  assert.ok(!body.includes(path.resolve(__dirname, '..', 'bin')), 'no HOOK_BIN_DIR path in the config');
  assert.strictEqual(fs.statSync(shimPath).mode & 0o777, 0o755);
});

test('install — codex idempotent', () => {
  const plan = ai.planInstall('codex', 4000);
  assert.strictEqual(plan.willWrite, false);
});

test('install — gemini writes hooks block', () => {
  ai.applyPlan(ai.planInstall('gemini-cli', 4000));
  const body = JSON.parse(fs.readFileSync(path.join(TEST_HOME, '.gemini/settings.json'), 'utf8'));
  assert.ok(body.hooks, 'hooks object present');
  assert.ok(Array.isArray(body.hooks.BeforeAgent));
  // Gemini 0.58 reads matcher GROUPS (`{matcher, hooks:[…]}`) with a millisecond timeout —
  // not the flat `{type, command, timeout}` entry older CTM wrote.
  assert.strictEqual(body.hooks.BeforeAgent[0].matcher, '*');
  assert.match(body.hooks.BeforeAgent[0].hooks[0].command, /bin\/gemini-hook\.js/);
  assert.strictEqual(body.hooks.BeforeAgent[0].hooks[0].timeout, GEMINI_TIMEOUT_MS);
});

test('isInstalled — reports true for all hook-backed agents after install', () => {
  assert.strictEqual(ai.isInstalled('claude-code', 4000), true);
  assert.strictEqual(ai.isInstalled('codex', 4000), true);
  assert.strictEqual(ai.isInstalled('gemini-cli', 4000), true);
});

test('cursor — install writes ~/.cursor/hooks.json with only the probed events, one flat entry each', () => {
  const plan = ai.planInstall('cursor', 4000);
  assert.ok(plan.filePath.endsWith('/.cursor/hooks.json'));
  assert.strictEqual(plan.willWrite, true);
  assert.deepStrictEqual(ai.applyPlan(plan), { written: true, filePath: plan.filePath, bytes: plan.nextText.length });
  const data = JSON.parse(fs.readFileSync(plan.filePath, 'utf8'));
  assert.strictEqual(data.version, 1);
  // the plan holds exactly the events the probe record shows firing, and none that can decide a permission.
  assert.deepStrictEqual(Object.keys(data.hooks).sort(), ['beforeSubmitPrompt', 'postToolUse', 'sessionEnd', 'sessionStart', 'stop']);
  for (const entries of Object.values(data.hooks)) {
    assert.strictEqual(entries.length, 1);
    assert.match(entries[0].command, /cursor-hook\.js" 4000 (session|start|stop|menu)$/);
  }
  assert.strictEqual(ai.isInstalled('cursor', 4000), true);
  assert.strictEqual(fs.existsSync(`${plan.filePath}.ctm-bak`), false, 'a file CTM creates has nothing to back up');
});

test('uninstall — removes our entries, leaves user content intact', () => {
  // Seed a pre-existing user hook
  const clp = path.join(TEST_HOME, '.claude/settings.json');
  const userHooks = {
    model: 'opus',
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: '/usr/local/bin/my-notifier' }] }] },
  };
  fs.writeFileSync(clp, JSON.stringify(userHooks, null, 2) + '\n');

  // install + uninstall should return the file to essentially the original shape
  ai.applyPlan(ai.planInstall('claude-code', 4000));
  ai.applyPlan(ai.planUninstall('claude-code', 4000));

  const after = JSON.parse(fs.readFileSync(clp, 'utf8'));
  assert.deepStrictEqual(after.model, 'opus');
  assert.ok(Array.isArray(after.hooks.SessionStart));
  assert.strictEqual(after.hooks.SessionStart.length, 1);
  assert.strictEqual(after.hooks.SessionStart[0].hooks[0].command, '/usr/local/bin/my-notifier');
});

test('uninstall — codex removes [otel] + notify (both formats) cleanly', () => {
  ai.applyPlan(ai.planInstall('codex', 4000));
  ai.applyPlan(ai.planUninstall('codex', 4000));
  const body = fs.readFileSync(path.join(TEST_HOME, '.codex/config.toml'), 'utf8');
  assert.doesNotMatch(body, /\[otel\]/);
  // Strip both legacy [notify] section + new notify = ... top-level array.
  assert.doesNotMatch(body, /^\[notify\]/m);
  assert.doesNotMatch(body, /^notify\s*=/m);
  assert.doesNotMatch(body, /codex-notify/);
});

test('uninstall removes the shim and both the legacy and shim PostToolUse groups for its port only', () => {
  const HOME1H = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hooks-test1h-'));
  const ORIG = process.env.HOME;
  process.env.HOME = HOME1H;
  try {
    const shim = require('../lib/agent-hooks-shim');
    const cfg = path.join(HOME1H, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(cfg), { recursive: true });
    // A legacy (pre-shim) CTM group for the port, plus one for another port that must survive.
    fs.writeFileSync(cfg, [
      'model = "x"',
      '',
      '[[hooks.PostToolUse]]',
      'matcher = ".*"',
      '',
      '[[hooks.PostToolUse.hooks]]',
      'type = "command"',
      'command = "node \\"/old/ctm/bin/codex-workspace-hook.js\\" 4000 PostToolUse"',
      '',
      '[[hooks.PostToolUse]]',
      'matcher = ".*"',
      '',
      '[[hooks.PostToolUse.hooks]]',
      'type = "command"',
      'command = "\\"/old/ctm/bin/ctm-hook-4999\\" codex-workspace-hook 4999 PostToolUse"',
      '',
    ].join('\n'));
    // install converts the legacy 4000 group to the shim form and writes the shim
    ai.install('codex', 4000);
    assert.ok(fs.existsSync(shim.hookShimPath(4000)), 'install wrote the shim');
    const installed = fs.readFileSync(cfg, 'utf8');
    assert.strictEqual((installed.match(/codex-workspace-hook/g) || []).length, 2, 'one group per port');
    assert.ok(!installed.includes('codex-workspace-hook.js'), 'the legacy 4000 group was replaced');
    assert.ok(installed.includes('ctm-hook-4999'), "the other port's group survives");

    const result = ai.uninstall('codex', 4000);
    assert.strictEqual(result.written, true);
    assert.strictEqual(fs.existsSync(shim.hookShimPath(4000)), false, 'uninstall removed the shim');
    const removed = fs.readFileSync(cfg, 'utf8');
    assert.ok(!removed.includes('ctm-hook-4000'), 'the shim group of the uninstalled port is gone');
    assert.ok(removed.includes('ctm-hook-4999'), "another port's group remains");
    assert.doesNotMatch(removed, /^notify\s*=/m, 'our notify line is gone');
    ai.uninstall('codex', 4000); // a second uninstall is a no-op, not a throw
  } finally {
    process.env.HOME = ORIG;
    try { fs.rmSync(HOME1H, { recursive: true, force: true }); } catch {}
  }
});

test('install — repairs legacy buggy [notify] section by replacing it with top-level array', () => {
  // Seed a config that has the legacy buggy format the previous installer wrote.
  // This mirrors a user who had an older CTM run before the fix and now upgrades.
  const cfgPath = path.join(TEST_HOME, '.codex/config.toml');
  fs.writeFileSync(cfgPath, [
    'model = "gpt-5"',
    '',
    '[notify]',
    'command = ["node", "/old/path/codex-notify.js", "3456", "stop"]',
    '',
  ].join('\n'));
  ai.applyPlan(ai.planInstall('codex', 4000));
  const body = fs.readFileSync(cfgPath, 'utf8');
  // Legacy [notify] section gone, new top-level notify = ... in its place.
  assert.doesNotMatch(body, /^\[notify\]/m, 'legacy [notify] section must be removed');
  assert.match(body, /^notify\s*=\s*\[/m, 'new top-level notify array written');
  assert.match(body, /"4000",\s*"stop"/, 'fresh port + stop arg');
  assert.match(body, /localhost:4000/, 'otel endpoint written');
  // User's pre-existing keys (e.g. model) preserved.
  assert.match(body, /^model\s*=\s*"gpt-5"/m);
});

test('applyPlan — skips writing an empty {} stub where no file existed', () => {
  // Fresh HOME, no existing file
  const HOME2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hooks-test2-'));
  const ORIG = process.env.HOME;
  process.env.HOME = HOME2;
  try {
    // Force a re-require by clearing cache — module binds HOME at paths via expandHome which re-reads per call
    const ai2 = require('../lib/agent-hooks-installer');
    ai2.applyPlan(ai2.planUninstall('claude-code', 4000)); // noop — nothing to uninstall
    const p = path.join(HOME2, '.claude/settings.json');
    assert.strictEqual(fs.existsSync(p), false, 'should not have created an empty stub file');
  } finally {
    process.env.HOME = ORIG;
    try { fs.rmSync(HOME2, { recursive: true, force: true }); } catch {}
  }
});

test('install — unknown agent throws', () => {
  assert.throws(() => ai.planInstall('bogus', 4000), /Unknown agent preset/);
});

test('TOML patcher — preserves subsections nested under other top-level sections', () => {
  const clp = path.join(TEST_HOME, '.codex/config.toml');
  fs.writeFileSync(clp, [
    'model = "gpt-5"',
    '',
    '[projects."/Users/example-foo"]',
    'trust_level = "trusted"',
    '',
    '[projects."/Users/example-foo/bar"]',
    'trust_level = "trusted"',
    '',
  ].join('\n'));
  ai.applyPlan(ai.planInstall('codex', 4000));
  const body = fs.readFileSync(clp, 'utf8');
  // Projects config still intact
  assert.match(body, /\[projects\."\/Users\/example-foo"\]/);
  assert.match(body, /\[projects\."\/Users\/example-foo\/bar"\]/);
  // Our additions are present
  assert.match(body, /\[otel\]/);
  assert.match(body, /^notify\s*=\s*\[/m);
  // Uninstall leaves the user's sections
  ai.applyPlan(ai.planUninstall('codex', 4000));
  const clean = fs.readFileSync(clp, 'utf8');
  assert.match(clean, /\[projects\."\/Users\/example-foo"\]/);
  assert.doesNotMatch(clean, /\[otel\]/);
  assert.doesNotMatch(clean, /^notify\s*=/m);
});

test('TOML patcher — quoted dotted tables end stripped CTM sections', () => {
  const input = [
    'model = "gpt-5"',
    '',
    '[otel]',
    'exporter = { otlp-http = { endpoint = "http://localhost:9999", protocol = "json" } }',
    '',
    '[mcp_servers."memda"]',
    `command = ${JSON.stringify(process.execPath)}`,
    'args = ["/tmp/memda-mcp-stdio.js"]',
    'enabled = true',
    '',
    '[projects."/Users/example-foo"]',
    'trust_level = "trusted"',
    '',
  ].join('\n');

  const stripped = ai._internals.stripTomlSection(input, 'otel');
  assert.doesNotMatch(stripped, /localhost:9999/, 'old [otel] body should be removed');
  assert.match(stripped, /\[mcp_servers\."memda"\]/, 'dotted quoted MCP table must be preserved');
  assert.match(stripped, /\[projects\."\/Users\/example-foo"\]/, 'dotted quoted project table must be preserved');

  const patched = ai._internals.patchCodexConfig(input, 4000).text;
  assert.match(patched, /\[mcp_servers\."memda"\]/, 'patch should preserve existing Memda MCP table');
  assert.match(patched, /\/tmp\/memda-mcp-stdio\.js/, 'patch should preserve existing Memda MCP args');
  assert.match(patched, /\[projects\."\/Users\/example-foo"\]/, 'patch should preserve quoted project table');
  assert.match(patched, /localhost:4000/, 'patch should append fresh CTM OTEL endpoint');
});

// --- session-status-truth ---

const codexToml = require('../lib/agent-hooks-codex-toml');
const { migrateCodexNotify } = codexToml;

// Reads a config with the installer's own header parser: returns the table each `notify` key sits in
// (null = top level). This is how TOML scopes a bare key — the last [table] header above it.
function notifyScopes(text) {
  const scopes = [];
  let table = null;
  for (const line of text.split('\n')) {
    const header = codexToml.parseTomlTableHeader(line);
    if (header) { table = header.segments.join('.'); continue; }
    if (/^\s*notify\s*=/.test(line)) scopes.push(table);
  }
  return scopes;
}

// The shape Codex writes to ~/.codex/config.toml: notify written AFTER the [otel] header.
const LIVE_CODEX = [
  'model = "gpt-5"',
  'approvals_reviewer = "user"',
  '',
  '[projects."/Users/example-foo"]',
  'trust_level = "trusted"',
  '',
  '[otel]',
  'exporter = { otlp-http = { endpoint = "http://localhost:4000", protocol = "json" } }',
  '',
  'notify = ["node", "x", "packages", "ctm", "bin", "codex-notify.js", "4000", "stop"]',
  '',
  '# >>> other-tool SessionStart >>>',
  '[[hooks.SessionStart]]',
  'matcher = "startup"',
  '',
].join('\n');

test('install writes notify top-level, above every [table] header (TOML round-trip)', () => {
  const patched = ai._internals.patchCodexConfig(LIVE_CODEX, 4000).text;
  assert.deepStrictEqual(notifyScopes(patched), [null], 'exactly one notify key, at the top level');
  const lines = patched.split('\n');
  const notifyAt = lines.findIndex((l) => /^notify\s*=/.test(l));
  const firstHeader = lines.findIndex((l) => codexToml.parseTomlTableHeader(l));
  assert.ok(notifyAt >= 0 && notifyAt < firstHeader, 'notify precedes the first table header');
  assert.match(patched, /^\[otel\]$/m);
  assert.match(patched, /# >>> other-tool SessionStart >>>\n\[\[hooks\.SessionStart\]\]/, 'a comment attached to the next table survives the [otel] strip');
  // Idempotent, and a fresh config with no tables round-trips the same way.
  assert.strictEqual(ai._internals.patchCodexConfig(patched, 4000).text, patched);
  assert.deepStrictEqual(notifyScopes(ai._internals.patchCodexConfig('', 4000).text), [null]);
  assert.deepStrictEqual(notifyScopes(ai._internals.patchCodexConfig('model = "x"\n', 4000).text), [null]);
});

test('the live-shape fixture (notify under [otel]) is scoped otel.notify before, top-level after boot migration', () => {
  assert.deepStrictEqual(notifyScopes(LIVE_CODEX), ['otel'], 'fixture reproduces the defect');
  const res = migrateCodexNotify(LIVE_CODEX);
  assert.strictEqual(res.moved, true);
  assert.deepStrictEqual(res.removed.map((r) => r.table), ['otel']);
  assert.deepStrictEqual(notifyScopes(res.text), [null]);
  assert.match(res.text, /^\[otel\]\nexporter = /m, 'the [otel] table itself is untouched');
  assert.match(res.text, /localhost:4000/);
  assert.strictEqual(migrateCodexNotify(res.text).removed.length, 0, 'second run is a no-op');
  assert.strictEqual(migrateCodexNotify(res.text).text, res.text);
});

test('migration drops a stranded copy when a top-level notify already exists and never touches user notify keys', () => {
  const withTop = ['notify = ["node", "/x/codex-notify.js", "4000", "stop"]', '', LIVE_CODEX].join('\n');
  const res = migrateCodexNotify(withTop);
  assert.deepStrictEqual(notifyScopes(res.text), [null]);
  assert.strictEqual(res.moved, false);
  const userNotify = ['notify = ["say", "done"]', '', '[tui]', 'x = 1', ''].join('\n');
  assert.strictEqual(migrateCodexNotify(userNotify).text, userNotify);
});

test('install twice yields one entry per (event, matcher, command), no marker, and Notification has two typed matchers', () => {
  const once = ai._internals.patchClaudeSettings({}, 4000);
  const twice = ai._internals.patchClaudeSettings(once, 4000);
  assert.deepStrictEqual(twice, once, 'idempotent');
  const seen = new Map();
  for (const [event, groups] of Object.entries(twice.hooks)) {
    for (const g of groups) {
      for (const hk of g.hooks) {
        assert.ok(!('__ctmMarker' in hk), `${event} entry carries no __ctmMarker`);
        const key = `${event}|${g.matcher || ''}|${hk.command}`;
        seen.set(key, (seen.get(key) || 0) + 1);
      }
    }
  }
  assert.ok([...seen.values()].every((n) => n === 1), 'no duplicated (event, matcher, command)');
  const notif = twice.hooks.Notification.map((g) => ({ matcher: g.matcher, route: g.hooks[0].command.split(' ').pop() }));
  assert.deepStrictEqual(notif, [
    { matcher: 'permission_prompt|agent_needs_input|elicitation_dialog', route: 'waiting' },
    { matcher: 'idle_prompt', route: 'idle' },
    { matcher: 'quota_auto_resume_fired|quota_auto_resume_stale|quota_auto_resume_disabled', route: 'quota' },
  ]);
});

test('install over the duplicated, unmarked live shape leaves one entry per event and keeps user hooks', () => {
  const cmd = (route) => `node "/srv/project/packages/ctm/bin/claude-hook.js" 4000 ${route}`;
  const legacy = (route, matcher) => ({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: cmd(route), timeout: 5 }] });
  const userHook = { matcher: 'Grep|Glob', hooks: [{ type: 'command', command: '~/.claude/hooks/gate', timeout: 5 }] };
  const mixed = { hooks: [{ type: 'command', command: cmd('stop'), timeout: 5 }, { type: 'command', command: 'echo user-stop' }] };
  const live = { keep: 1, hooks: {
    Notification: [legacy('idle'), legacy('idle')],
    PreToolUse: [legacy('menu', '.*'), userHook, legacy('menu', '.*')],
    Stop: [legacy('stop'), mixed],
  } };
  const next = ai._internals.patchClaudeSettings(live, 4000);
  assert.strictEqual(next.keep, 1);
  assert.strictEqual(next.hooks.Notification.length, 3, 'three typed Notification entries, legacy unmatched ones gone');
  // No plugin contributes a before-edit seam, so the plan carries a single PreToolUse row (menu).
  assert.strictEqual(next.hooks.PreToolUse.filter((g) => g.hooks[0].command.includes('claude-hook.js')).length, 1);
  assert.ok(next.hooks.PreToolUse.some((g) => g === userHook), 'user PreToolUse hook untouched');
  const stopCommands = next.hooks.Stop.flatMap((g) => g.hooks.map((h) => h.command));
  assert.ok(stopCommands.includes('echo user-stop'), "the user's hook sharing a group with ours survives");
  assert.strictEqual(stopCommands.filter((c) => c.includes('claude-hook.js')).length, 1);
  const gone = ai._internals.unpatchClaudeSettings(next, 4000);
  assert.deepStrictEqual(Object.keys(gone.hooks).sort(), ['PreToolUse', 'Stop']);
});

// ─── hookStatus: the status check compares structure, never a marker (followups) ───

const HS_PORT = 3456;
function hsHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hookstatus-'));
  const orig = process.env.HOME;
  process.env.HOME = home;
  try { return fn(home); } finally {
    process.env.HOME = orig;
    fs.rmSync(home, { recursive: true, force: true });
  }
}
function hsWrite(home, rel, data) {
  const p = path.join(home, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, typeof data === 'string' ? data : JSON.stringify(data, null, 2));
  return p;
}
const hsCmd = (route, port = HS_PORT, bin = 'claude-hook') => `node "/x/bin/${bin}.js" ${port} ${route}`;
const hsGroup = (route, matcher, port) => ({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: hsCmd(route, port), timeout: 5 }] });
const HS_USER_GATE = { matcher: 'Grep|Glob', hooks: [{ type: 'command', command: 'user-gate.sh' }] };
const HS_USER_START = { hooks: [{ type: 'command', command: 'user-start.sh' }] };
// The live shape, built by hand: every planned event twice, no marker, one untyped Notification.
function liveShape() {
  const hooks = {};
  for (const [ev, route] of [['SessionStart', 'start'], ['UserPromptSubmit', 'start'], ['Stop', 'stop'], ['PostModelSwitch', 'model']]) {
    hooks[ev] = [hsGroup(route), hsGroup(route)];
  }
  hooks.SessionStart = [hsGroup('start'), HS_USER_START, hsGroup('start')];
  hooks.Notification = [hsGroup('idle'), hsGroup('idle')];
  hooks.PreToolUse = [hsGroup('menu', '.*'), HS_USER_GATE, hsGroup('menu', '.*')];
  return { theme: 'dark', hooks };
}

test('the live shape (planned events twice, no marker, untyped Notification) is outdated and extra lists the duplicates', () => {
  hsHome((home) => {
    const raw = JSON.stringify(liveShape());
    assert.ok(!raw.includes('__ctmMarker'), 'fixture carries no marker');
    hsWrite(home, '.claude/settings.json', raw);
    const st = ai.hookStatus('claude-code', HS_PORT);
    assert.strictEqual(st.state, 'outdated');
    assert.strictEqual(ai.isInstalled('claude-code', HS_PORT), false);
    assert.ok(st.filePath.endsWith('/.claude/settings.json'));
    // 12 CTM entries are present; none equals a planned command (other checkout path), so all are extra.
    assert.strictEqual(st.extra.length, 12);
    assert.ok(st.extra.every((e) => e.command.includes('claude-hook.js')));
    const notif = st.extra.filter((e) => e.kind === 'Notification');
    assert.strictEqual(notif.length, 2, 'both untyped Notification entries listed');
    assert.ok(st.missing.some((m) => m.kind === 'Notification' && m.matcher === 'idle_prompt' && m.route === 'idle'));
    assert.strictEqual(st.missing.length, 16, 'every planned entry is missing (no plugin: the plan has 16)');
  });
});

test('with this checkout\'s commands the live shape reports each surplus copy in extra', () => {
  hsHome((home) => {
    const planned = ai._internals.patchClaudeSettings({}, HS_PORT);
    const doubled = { hooks: {} };
    for (const [ev, groups] of Object.entries(planned.hooks)) doubled.hooks[ev] = [...groups, ...groups.map((g) => JSON.parse(JSON.stringify(g)))];
    hsWrite(home, '.claude/settings.json', doubled);
    const st = ai.hookStatus('claude-code', HS_PORT);
    assert.strictEqual(st.state, 'outdated');
    assert.strictEqual(st.missing.length, 0);
    assert.strictEqual(st.extra.length, 16, 'one surplus copy per planned entry');
  });
});

test('the plan written once with no marker is installed', () => {
  hsHome((home) => {
    const next = ai._internals.patchClaudeSettings({}, HS_PORT);
    assert.ok(!JSON.stringify(next).includes('__ctmMarker'), 'patch writes no marker');
    hsWrite(home, '.claude/settings.json', next);
    const st = ai.hookStatus('claude-code', HS_PORT);
    assert.strictEqual(st.state, 'installed');
    assert.deepStrictEqual(st.missing, []);
    assert.deepStrictEqual(st.extra, []);
    assert.strictEqual(ai.isInstalled('claude-code', HS_PORT), true);
  });
});

test('null, undefined and empty-string matchers are the same "no matcher"', () => {
  hsHome((home) => {
    const next = ai._internals.patchClaudeSettings({}, HS_PORT);
    next.hooks.Stop[0].matcher = '';
    next.hooks.SessionStart[0].matcher = null;
    hsWrite(home, '.claude/settings.json', next);
    assert.strictEqual(ai.hookStatus('claude-code', HS_PORT).state, 'installed');
  });
});

test('user hooks in the same events do not change the state and survive install and uninstall', () => {
  hsHome((home) => {
    const user = { hooks: { SessionStart: [HS_USER_START], PreToolUse: [HS_USER_GATE], Stop: [{ hooks: [{ type: 'command', command: 'echo user-stop' }] }] } };
    const p = hsWrite(home, '.claude/settings.json', user);
    assert.strictEqual(ai.hookStatus('claude-code', HS_PORT).state, 'missing', 'user hooks alone are not CTM entries');
    ai.install('claude-code', HS_PORT);
    assert.strictEqual(ai.hookStatus('claude-code', HS_PORT).state, 'installed');
    const installed = JSON.parse(fs.readFileSync(p, 'utf8'));
    assert.ok(installed.hooks.SessionStart.some((g) => JSON.stringify(g) === JSON.stringify(HS_USER_START)));
    assert.ok(installed.hooks.PreToolUse.some((g) => JSON.stringify(g) === JSON.stringify(HS_USER_GATE)));
    ai.uninstall('claude-code', HS_PORT);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(p, 'utf8')), user, 'uninstall restores the user hooks exactly');
  });
});

test('install over the live shape leaves each planned entry once, no marker, installed; user hooks kept', () => {
  hsHome((home) => {
    const p = hsWrite(home, '.claude/settings.json', liveShape());
    assert.strictEqual(ai.hookStatus('claude-code', HS_PORT).state, 'outdated');
    ai.install('claude-code', HS_PORT);
    const text = fs.readFileSync(p, 'utf8');
    assert.ok(!text.includes('__ctmMarker'));
    const st = ai.hookStatus('claude-code', HS_PORT);
    assert.strictEqual(st.state, 'installed');
    assert.deepStrictEqual(st.extra, []);
    const parsed = JSON.parse(text);
    const ctmCount = Object.values(parsed.hooks).flat().filter((g) => g.hooks.some((h) => h.command.includes('claude-hook.js'))).length;
    assert.strictEqual(ctmCount, 16);
    assert.strictEqual(parsed.theme, 'dark');
    assert.ok(parsed.hooks.SessionStart.some((g) => g.hooks[0].command === 'user-start.sh'));
    assert.ok(parsed.hooks.PreToolUse.some((g) => g.hooks[0].command === 'user-gate.sh'));
    // A second install is a byte-for-byte no-op.
    assert.strictEqual(ai.install('claude-code', HS_PORT).written, false);
  });
});

// a contributing plugin adds the generic before-edit PreToolUse row. The install
// plan then carries every no-plugin row plus the seam (17), and the seam is the SECOND
// PreToolUse group after the menu row.
const FIXTURE_DENY_DIR = path.join(__dirname, '..', 'tests', 'fixtures', 'plugins', 'fixture-deny-edits');
function fixtureContributions() {
  return [{ pluginId: 'fixture-deny-edits', dir: FIXTURE_DENY_DIR, module: path.join(FIXTURE_DENY_DIR, 'hooks', 'pre-tool-use.js'), matcher: 'Write|Edit' }];
}

test('install over the live shape with a contributing plugin adds the seam row, 17 entries, 2 PreToolUse groups', () => {
  hsHome((home) => {
    const p = hsWrite(home, '.claude/settings.json', liveShape());
    const st0 = ai.hookStatus('claude-code', HS_PORT, { contributions: fixtureContributions() });
    assert.strictEqual(st0.state, 'outdated');
    ai.install('claude-code', HS_PORT, { contributions: fixtureContributions() });
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    const ctmCount = Object.values(parsed.hooks).flat().filter((g) => g.hooks.some((h) => h.command.includes('claude-hook.js'))).length;
    assert.strictEqual(ctmCount, 17, 'every no-plugin row plus the seam');
    const pre = parsed.hooks.PreToolUse.filter((g) => g.hooks[0].command.includes('claude-hook.js'));
    assert.strictEqual(pre.length, 2, 'menu then the seam');
    assert.match(pre[0].hooks[0].command, /claude-hook\.js" \d+ menu$/);
    assert.match(pre[1].hooks[0].command, /claude-hook\.js" \d+ plugin-pre-tool-use$/);
    assert.strictEqual(pre[1].matcher, 'Write|Edit');
    assert.ok(parsed.hooks.PreToolUse.some((g) => g.hooks[0].command === 'user-gate.sh'), 'user hook kept');
    // With no contribution the seam row is removed again; install is idempotent in each config.
    ai.install('claude-code', HS_PORT, { contributions: [] });
    const back = JSON.parse(fs.readFileSync(p, 'utf8'));
    assert.ok(!Object.values(back.hooks).flat().some((g) => g.hooks[0].command.includes('plugin-pre-tool-use')), 'seam row gone');
    assert.strictEqual(ai.install('claude-code', HS_PORT, { contributions: [] }).written, false, 'idempotent without a plugin');
  });
});

test('an entry for another port does not count for this port', () => {
  hsHome((home) => {
    const other = { hooks: { Stop: [hsGroup('stop', null, 4999)], SessionStart: [hsGroup('start', null, 4999)] } };
    const p = hsWrite(home, '.claude/settings.json', other);
    const st = ai.hookStatus('claude-code', HS_PORT);
    assert.strictEqual(st.state, 'missing');
    assert.deepStrictEqual(st.extra, []);
    assert.strictEqual(ai.hookStatus('claude-code', 4999).state, 'outdated', 'but it is a CTM entry for its own port');
    ai.install('claude-code', HS_PORT);
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    assert.ok(parsed.hooks.Stop.some((g) => g.hooks[0].command.endsWith(' 4999 stop')), 'the other port\'s entry survives');
  });
});

test('hookStatus: a CTM entry in an event the plan does not contain keeps the state outdated; install removes it', () => {
  hsHome((home) => {
    const next = ai._internals.patchClaudeSettings({}, HS_PORT);
    next.hooks.SubagentStop = [hsGroup('stop')];
    hsWrite(home, '.claude/settings.json', next);
    const st = ai.hookStatus('claude-code', HS_PORT);
    assert.strictEqual(st.state, 'outdated');
    assert.deepStrictEqual(st.extra.map((e) => e.kind), ['SubagentStop']);
    ai.install('claude-code', HS_PORT);
    assert.strictEqual(ai.hookStatus('claude-code', HS_PORT).state, 'installed');
  });
});

test('hookStatus: a legacy marker still identifies a CTM entry', () => {
  hsHome((home) => {
    const marked = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'something-else', __ctmMarker: ai.ctmMarker(HS_PORT) }] }] } };
    hsWrite(home, '.claude/settings.json', marked);
    assert.strictEqual(ai.hookStatus('claude-code', HS_PORT).state, 'outdated');
  });
});

test('hookStatus: missing file is missing; unparsable file is missing with error and does not throw', () => {
  hsHome((home) => {
    const st = ai.hookStatus('claude-code', HS_PORT);
    assert.strictEqual(st.state, 'missing');
    assert.strictEqual(st.missing.length, 16);
    hsWrite(home, '.claude/settings.json', '{ not json');
    const bad = ai.hookStatus('claude-code', HS_PORT);
    assert.strictEqual(bad.state, 'missing');
    assert.match(bad.error, /not valid JSON/);
    assert.strictEqual(ai.isInstalled('claude-code', HS_PORT), false);
  });
});

test('hookStatus: gemini-cli installed, duplicated and legacy-marker shapes; install writes no marker', () => {
  hsHome((home) => {
    const p = hsWrite(home, '.gemini/settings.json', { hooks: { BeforeAgent: [{ type: 'command', command: 'user-gemini.sh' }] } });
    assert.strictEqual(ai.hookStatus('gemini-cli', HS_PORT).state, 'missing');
    ai.install('gemini-cli', HS_PORT);
    assert.ok(!fs.readFileSync(p, 'utf8').includes('__ctmMarker'));
    assert.strictEqual(ai.hookStatus('gemini-cli', HS_PORT).state, 'installed');
    assert.strictEqual(ai.install('gemini-cli', HS_PORT).written, false, 'idempotent without a marker');
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    parsed.hooks.AfterAgent.push({ ...parsed.hooks.AfterAgent[0] });
    fs.writeFileSync(p, JSON.stringify(parsed));
    const dup = ai.hookStatus('gemini-cli', HS_PORT);
    assert.strictEqual(dup.state, 'outdated');
    assert.strictEqual(dup.extra.length, 1);
    ai.install('gemini-cli', HS_PORT);
    assert.strictEqual(ai.hookStatus('gemini-cli', HS_PORT).state, 'installed');
    ai.uninstall('gemini-cli', HS_PORT);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(p, 'utf8')), { hooks: { BeforeAgent: [{ type: 'command', command: 'user-gemini.sh' }] } });
  });
});

test('hookStatus: terminal presets report terminal; opencode is a plugin file; codex keeps its content check', () => {
  hsHome((home) => {
    assert.strictEqual(ai.hookStatus('cursor', HS_PORT).state, 'missing', 'cursor reports its hooks.json now, not terminal');
    assert.strictEqual(ai.hookStatus('cursor', HS_PORT).missing.length, 5);
    assert.strictEqual(ai.hookStatus('opencode', HS_PORT).state, 'missing', 'opencode reports its plugin file now, not terminal');
    assert.strictEqual(ai.hookStatus('codex', HS_PORT).state, 'missing');
    assert.deepStrictEqual(ai.hookStatus('codex', HS_PORT).missing, []);
    ai.install('codex', HS_PORT);
    const st = ai.hookStatus('codex', HS_PORT);
    assert.strictEqual(st.state, 'installed');
    assert.deepStrictEqual(st.extra, []);
    assert.strictEqual(ai.isInstalled('cursor', HS_PORT), false, 'cursor needs its hooks now');
    ai.install('cursor', HS_PORT);
    assert.strictEqual(ai.hookStatus('cursor', HS_PORT).state, 'installed');
  });
});

// In-process (no spawned child): a hook-bridge child that POSTs to a server that never answers and gives up
// on a timer is beacon-shaped and some endpoint-security agents kill the test process tree for it.
test('a server that never answers is cut at the 1500 ms timeout and the bridge is released', async (t) => {
  const state = { receivedAt: 0, url: '' };
  const srv = http.createServer((req) => { if (!state.receivedAt) { state.receivedAt = Date.now(); state.url = `${req.method} ${req.url}`; } req.resume(); /* never answers */ });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(async () => { srv.closeAllConnections(); await new Promise((r) => srv.close(r)); });
  let doneCalls = 0;
  let doneAt = 0;
  const req = require('../bin/cursor-hook.js').post(srv.address().port, 'stop', '{}', () => { doneCalls += 1; if (!doneAt) doneAt = Date.now(); });
  // Causal, not elapsed: the request's own 'timeout' event (the 1500 ms socket timeout armed by
  // the http `timeout` option) must precede its close; an early error closes without it.
  let timedOut = false;
  let errored = null;
  req.on('timeout', () => { timedOut = true; });
  req.on('error', (error) => { errored = error; });
  const closedAt = await new Promise((resolve) => req.on('close', () => resolve(Date.now())));
  assert.ok(state.receivedAt > 0, 'server saw the request');
  assert.equal(state.url, 'POST /hook/cursor/stop');
  assert.equal(req.timeout, 1500, 'the bridge arms the 1500 ms request timeout');
  assert.equal(timedOut, true, `the give-up is the real timeout, not an early error (error=${errored?.message})`);
  assert.ok(doneCalls >= 1, `done fired (${doneAt - state.receivedAt} ms after arrival, ${closedAt - state.receivedAt} ms to close)`);
});

// ─── 30 s agent-side hook timeout, stale-timeout status, bridge-side 2 s wait ───

// Run fn against a fresh temporary HOME (restored and removed afterwards), like the isolated tests above.
function withTempHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hook-timeout-'));
  const orig = process.env.HOME;
  process.env.HOME = home;
  try { return fn(home); } finally {
    process.env.HOME = orig;
    fs.rmSync(home, { recursive: true, force: true });
  }
}
const TIMEOUT_PORT = 4322;
const ownEntries = (data) => {
  const out = [];
  for (const list of Object.values(data.hooks)) for (const e of list) for (const hk of (e.hooks || [e])) if (/-hook\.js/.test(hk.command)) out.push(hk);
  return out;
};
// the landing watcher is the one row that names its own timeout (12 h) and sets
// asyncRewake. Every other CTM row keeps the 30 s agent-side timeout (10 s for cursor), so the
// helpers below skip it rather than restating it everywhere. The gate watcher is the second such
// row: asyncRewake with the
// documented 7200 s Claude Code background maximum, so `namesOwnTimeout` is what the walkers ask.
const isLandingWatch = (hk) => typeof hk.command === 'string' && hk.command.endsWith(' landing-watch');
// the worker-watch row is another
// asyncRewake row with its own 12 h timeout, so it names its own timeout like the other two.
const isWorkerWatch = (hk) => typeof hk.command === 'string' && hk.command.endsWith(' worker-watch');
const isGateWatch = (hk) => typeof hk.command === 'string' && hk.command.endsWith(' gate-watch');
// (lint-flow): the edit-time lint-watch row was withdrawn before it
// went live, so the plan must carry none (asserted below).
const isLintWatch = (hk) => typeof hk.command === 'string' && hk.command.endsWith(' lint-watch');
// (message-volume-wake-budget): the inbox-watch row is the fourth
// asyncRewake row; it names its own 43 200 s timeout like landing/gate/worker-watch.
const isInboxWatch = (hk) => typeof hk.command === 'string' && hk.command.endsWith(' inbox-watch');
const namesOwnTimeout = (hk) => isLandingWatch(hk) || isGateWatch(hk) || isWorkerWatch(hk) || isInboxWatch(hk);
const withTimeoutValue = (data, t) => {
  const copy = JSON.parse(JSON.stringify(data));
  for (const hk of ownEntries(copy)) if (!namesOwnTimeout(hk)) hk.timeout = t;
  return copy;
};
const plannedData = (agent) => JSON.parse(ai.planInstall(agent, TIMEOUT_PORT).nextText);

test('planned entries carry timeout 30 s for Claude, 10,000 ms for Gemini, 10 s for Cursor', () => withTempHome(() => {
  assert.equal(ai.HOOK_TIMEOUT_S, 30);
  // Gemini 0.58 counts milliseconds, so its row budget is GEMINI_TIMEOUT_MS, not 30.
  for (const [agent, want] of [['claude-code', 30], ['gemini-cli', GEMINI_TIMEOUT_MS], ['cursor', CURSOR_HOOK_TIMEOUT_S]]) {
    const hooks = ownEntries(plannedData(agent));
    assert.ok(hooks.length > 0, agent);
    for (const hk of hooks) {
      if (namesOwnTimeout(hk)) continue; // asserted below
      assert.equal(hk.timeout, want, `${agent}: ${hk.command}`);
    }
  }
}));

// ─── the landing rewake row ───────────────────────────────────
test('the Claude plan carries exactly one landing-watch row — asyncRewake, 12 h, its own matcher', () => withTempHome(() => {
  const data = plannedData('claude-code');
  const rows = data.hooks.PostToolUse.filter((e) => e.hooks.some(isLandingWatch));
  assert.equal(rows.length, 1, 'exactly one landing-watch group');
  assert.equal(rows[0].matcher, 'mcp__memda__memda_landing_submit|Bash');
  assert.deepEqual(rows[0].hooks, [{
    type: 'command',
    command: `node ${JSON.stringify(path.resolve(__dirname, '..', 'bin', 'claude-hook.js'))} ${TIMEOUT_PORT} landing-watch`,
    timeout: 43200,
    asyncRewake: true,
  }]);
  // Every other planned entry keeps the default timeout and never gains asyncRewake.
  for (const hk of ownEntries(data)) {
    if (namesOwnTimeout(hk)) continue;
    assert.equal(hk.timeout, 30, hk.command);
    assert.equal(hk.asyncRewake, undefined, hk.command);
  }
  // No other agent gets a rewake row that names its own timeout (asyncRewake/timeout are
  // Claude Code hook fields).
  for (const agent of ['gemini-cli', 'cursor']) {
    assert.equal(ownEntries(plannedData(agent)).filter(namesOwnTimeout).length, 0, agent);
  }
}));

// the worker-watch row.
test('the Claude plan carries exactly one worker-watch row — asyncRewake, 12 h, armed by delegate/resume', () => withTempHome(() => {
  const data = plannedData('claude-code');
  const rows = data.hooks.PostToolUse.filter((e) => e.hooks.some(isWorkerWatch));
  assert.equal(rows.length, 1, 'exactly one worker-watch group');
  assert.equal(rows[0].matcher, 'mcp__memda__memda_delegate_implementation|mcp__memda__memda_resume_worker');
  assert.deepEqual(rows[0].hooks, [{
    type: 'command',
    command: `node ${JSON.stringify(path.resolve(__dirname, '..', 'bin', 'claude-hook.js'))} ${TIMEOUT_PORT} worker-watch`,
    timeout: 43200,
    asyncRewake: true,
  }]);
  for (const agent of ['gemini-cli', 'cursor']) {
    assert.equal(ownEntries(plannedData(agent)).filter(isWorkerWatch).length, 0, agent);
  }
}));

// ─── the gate rewake row ──────────────────────────────────────
test('the Claude plan carries exactly one gate-watch row — asyncRewake with the 7200 s background maximum', () => withTempHome(() => {
  const data = plannedData('claude-code');
  const rows = data.hooks.PostToolUse.filter((e) => e.hooks.some(isGateWatch));
  assert.equal(rows.length, 1, 'exactly one gate-watch group');
  assert.equal(rows[0].matcher, 'Bash');
  assert.deepEqual(rows[0].hooks, [{
    type: 'command',
    command: `node ${JSON.stringify(path.resolve(__dirname, '..', 'bin', 'claude-hook.js'))} ${TIMEOUT_PORT} gate-watch`,
    timeout: 7200,
    asyncRewake: true,
  }]);
}));

// ─── the edit-time lint-watch row stays withdrawn ─────────────────────
test('no agent plan carries a lint-watch row', () => withTempHome(() => {
  for (const agent of ['claude-code', 'gemini-cli', 'cursor']) {
    assert.equal(ownEntries(plannedData(agent)).filter(isLintWatch).length, 0, agent);
  }
}));

test('installing twice changes no bytes, and uninstall removes the landing-watch row', () => withTempHome(() => {
  const file = ai.planInstall('claude-code', TIMEOUT_PORT).filePath;
  ai.install('claude-code', TIMEOUT_PORT);
  const first = fs.readFileSync(file, 'utf8');
  const second = ai.install('claude-code', TIMEOUT_PORT);
  assert.equal(second.written, false, 'the second install is a byte-for-byte no-op');
  assert.equal(fs.readFileSync(file, 'utf8'), first);
  assert.equal(ai.hookStatus('claude-code', TIMEOUT_PORT).state, 'installed', 'the new fields never leave the status outdated');
  ai.uninstall('claude-code', TIMEOUT_PORT);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(ownEntries({ hooks: after.hooks || {} }).length, 0, 'uninstall removes every CTM entry, landing-watch included');
  assert.equal(ai.hookStatus('claude-code', TIMEOUT_PORT).state, 'missing');
}));

test('a stale timeout makes hookStatus outdated; the planned one is installed', () => withTempHome(() => {
  for (const [agent, stale, fresh] of [['claude-code', 5, 30], ['gemini-cli', 5, GEMINI_TIMEOUT_MS], ['cursor', 30, CURSOR_HOOK_TIMEOUT_S]]) {
    const base = plannedData(agent);
    const file = ai.planInstall(agent, TIMEOUT_PORT).filePath;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(withTimeoutValue(base, stale)));
    const st = ai.hookStatus(agent, TIMEOUT_PORT);
    assert.equal(st.state, 'outdated', `${agent} stale`);
    assert.ok(st.extra.length > 0 && st.missing.length > 0, agent);
    fs.writeFileSync(file, JSON.stringify(withTimeoutValue(base, fresh)));
    assert.equal(ai.hookStatus(agent, TIMEOUT_PORT).state, 'installed', `${agent} fresh`);
  }
}));

test('installing over a stale-timeout file rewrites every CTM entry, no duplicates, user hook untouched', () => withTempHome(() => {
  // Claude's planned timeout is 30 s; Gemini's is GEMINI_TIMEOUT_MS (0.58 schema); see.
  for (const [agent, want] of [['claude-code', 30], ['gemini-cli', GEMINI_TIMEOUT_MS]]) {
    const base = withTimeoutValue(plannedData(agent), 5);
    const user = agent === 'claude-code'
      ? { matcher: 'Bash', hooks: [{ type: 'command', command: './mine.sh', timeout: 7 }] }
      : { type: 'command', command: './mine.sh', timeout: 7 };
    const firstKind = Object.keys(base.hooks)[0];
    base.hooks[firstKind].unshift(user);
    const file = ai.planInstall(agent, TIMEOUT_PORT).filePath;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(base));
    assert.equal(ai.hookStatus(agent, TIMEOUT_PORT).state, 'outdated');
    ai.install(agent, TIMEOUT_PORT);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(data.hooks[firstKind][0], user, `${agent}: user hook untouched`);
    const own = ownEntries(data);
    assert.equal(own.length, ownEntries(plannedData(agent)).length, `${agent}: no duplicates`);
    for (const hk of own) if (!namesOwnTimeout(hk)) assert.equal(hk.timeout, want, `${agent}: ${hk.command}`);
    assert.equal(ai.hookStatus(agent, TIMEOUT_PORT).state, 'installed');
  }
}));

// A server that reads the request and never answers; `state.receivedAt` is when the request arrived.
for (const [script, urlPath, bridge] of [['claude-hook.js', '/hook/claude/stop', require('../bin/claude-hook.js')], ['gemini-hook.js', '/hook/gemini/stop', require('../bin/gemini-hook.js')]]) {
  test(`${script} drops the request within 4 s when CTM accepts and never answers`, { timeout: 20000 }, async (t) => {
    const seen = [];
    const state = { receivedAt: 0 };
    const server = http.createServer((req) => { if (!state.receivedAt) state.receivedAt = Date.now(); seen.push(`${req.method} ${req.url}`); req.resume(); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    });
    const req = bridge.post(server.address().port, 'stop', '{}');
    // Causal, not elapsed: the drop is the request's own 'timeout' event (the 2000 ms http
    // `timeout` option), observed before close.
    let timedOut = false;
    let errored = null;
    req.on('timeout', () => { timedOut = true; });
    req.on('error', (error) => { errored = error; });
    const closedAt = await new Promise((resolve) => req.on('close', () => resolve(Date.now())));
    assert.ok(state.receivedAt > 0, 'server saw the request');
    assert.equal(req.timeout, 2000, `${script} arms the 2000 ms request timeout`);
    assert.equal(timedOut, true, `dropped by the timeout ${closedAt - state.receivedAt} ms after arrival, not an early error (error=${errored?.message})`);
    assert.deepEqual(seen, [`POST ${urlPath}`]);
  });
}

test('hookStatus reads a path-less codex endpoint as outdated and a /v1/logs one as installed (temp HOME)', () => {
  const HOME7 = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hooks-test7-'));
  const ORIG = process.env.HOME;
  process.env.HOME = HOME7;
  try {
    const cfg = path.join(HOME7, '.codex', 'config.toml');
    assert.ok(cfg.startsWith(HOME7));
    fs.mkdirSync(path.dirname(cfg), { recursive: true });
    ai.install('codex', 4000);
    assert.strictEqual(ai.hookStatus('codex', 4000).state, 'installed');
    assert.match(fs.readFileSync(cfg, 'utf8'), /localhost:4000\/v1\/logs/);
    fs.writeFileSync(cfg, fs.readFileSync(cfg, 'utf8').replace('/v1/logs', ''));
    assert.strictEqual(ai.hookStatus('codex', 4000).state, 'outdated');
    ai.install('codex', 4000);
    assert.strictEqual(ai.hookStatus('codex', 4000).state, 'installed', 'install rewrites the stale form');
  } finally {
    process.env.HOME = ORIG;
    try { fs.rmSync(HOME7, { recursive: true, force: true }); } catch { /* expected: temp dir cleanup is best-effort */ }
  }
});

// ─── the per-port stable hook shim ───
// Codex pins hook trust to a sha256 of the exact `command` text, so config.toml names a path that
// never moves (<home>/.memda/bin/ctm-hook-<port>) and CTM rewrites only the shim BODY. These tests

const SHIM_PORT = 4100;
const FAKE_BIN = path.join(TEST_HOME, 'fake-bin');
const fakeBinDir = (name, files) => {
  const dir = path.join(TEST_HOME, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), body);
  return dir;
};
test('ensureHookShim writes <home>/.memda/bin/ctm-hook-<port> at 0755 once, then is a no-op', () => {
  const expected = path.join(TEST_HOME, '.memda', 'bin', `ctm-hook-${SHIM_PORT}`);
  assert.strictEqual(shim.hookShimPath(SHIM_PORT), expected, 'shim path is per port under the temp HOME');
  const first = shim.ensureHookShim({ port: SHIM_PORT, binDir: FAKE_BIN, nodePath: process.execPath });
  assert.deepStrictEqual(first, { path: expected, changed: true });
  assert.strictEqual(fs.statSync(expected).mode & 0o777, 0o755, 'the shim is executable');
  assert.strictEqual(fs.readFileSync(expected, 'utf8'), shim.renderHookShim({ port: SHIM_PORT, binDir: FAKE_BIN, nodePath: process.execPath }));
  const mtime = fs.statSync(expected).mtimeMs;
  const second = shim.ensureHookShim({ port: SHIM_PORT, binDir: FAKE_BIN, nodePath: process.execPath });
  assert.deepStrictEqual(second, { path: expected, changed: false }, 'an identical body is never rewritten');
  assert.strictEqual(fs.statSync(expected).mtimeMs, mtime, 'and its mtime is untouched');
});

test('hookShimState reports missing, then stale for a different binDir, then current', () => {
  const dir = fakeBinDir('shim-state', {});
  const args = { port: SHIM_PORT + 6, binDir: dir, nodePath: process.execPath };
  assert.strictEqual(shim.hookShimState(args), 'missing', 'nothing written yet');
  shim.ensureHookShim(args);
  assert.strictEqual(shim.hookShimState(args), 'current');
  assert.strictEqual(shim.hookShimState({ ...args, binDir: path.join(TEST_HOME, 'moved-checkout', 'bin') }), 'stale', 'a checkout move makes the body stale');
});

test('codex install/uninstall round-trip writes both shim hook groups once, keeps user content, and reports installed', () => withTempHome((home) => {
  const file = path.join(home, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    '# my own codex config',
    'model = "gpt-6.1-sol"',
    '',
    '[hooks.state."/home/me/.codex/config.toml:post_tool_use:0:0"]',
    'trusted_hash = "sha256:deadbeef"',
    '',
    '[[hooks.UserPromptSubmit]]',
    'matcher = "mcp__.*"',
    '',
    '[[hooks.UserPromptSubmit.hooks]]',
    'type = "command"',
    'command = "/usr/local/bin/my-check"',
    'timeout = 20',
    '',
  ].join('\n'));

  const port = 4323;
  ai.install('codex', port);
  const body = fs.readFileSync(file, 'utf8');
  const shimPath = path.join(home, '.memda', 'bin', `ctm-hook-${port}`);
  const commands = [...body.matchAll(/^command = (.*)$/gm)].map((m) => JSON.parse(m[1]));
  assert.deepStrictEqual(commands.filter((c) => c.includes('codex-workspace-hook')), [`"${shimPath}" codex-workspace-hook ${port} PostToolUse`]);
  assert.deepStrictEqual(commands.filter((c) => c.includes('agent-memory-hook')), [`"${shimPath}" agent-memory-hook ${port} UserPromptSubmit`]);
  assert.strictEqual((body.match(/^\[\[hooks\.UserPromptSubmit\]\]$/gm) || []).length, 2, 'the user group and ours');
  assert.match(body, new RegExp(`^timeout = ${MEMORY_TIMEOUT_S}$`, 'm'), `the memory hook carries its explicit ${MEMORY_TIMEOUT_S} s budget`);
  assert.ok(body.includes('command = "/usr/local/bin/my-check"'), 'the user hook survives');
  assert.ok(body.includes('# my own codex config'), 'so does the user comment');
  assert.ok(body.includes('trusted_hash = "sha256:deadbeef"'), 'CTM never rewrites codex trust state');
  assert.ok(!/user_prompt_submit/i.test(body), 'and never fabricates a trust hash for the new event');

  assert.strictEqual(ai.hookStatus('codex', port).state, 'installed');
  const plan = ai.planInstall('codex', port);
  assert.strictEqual(plan.willWrite, false, 'a second install is a no-op');
  assert.ok(plan.changes.some((c) => /UserPromptSubmit/.test(c.description)), 'the plan names the memory hook');
  assert.ok(plan.changes.some((c) => /PostToolUse/.test(c.description)), 'and the workspace hook');

  ai.uninstall('codex', port);
  const after = fs.readFileSync(file, 'utf8');
  assert.ok(!after.includes(`ctm-hook-${port}`), 'our notify and both groups are gone');
  assert.ok(!after.includes('agent-memory-hook'), 'no memory hook left');
  assert.ok(after.includes('/usr/local/bin/my-check') && after.includes('trusted_hash = "sha256:deadbeef"'), 'user content intact');
  assert.strictEqual(ai.hookStatus('codex', port).state, 'missing');
}));

// ─── the Codex PreToolUse lead-work hook ───
// CTM's lead-work rule reached Codex only through the opt-in app-server approval proxy, so a
// Codex lead got neither the deny nor any count. The installer now writes a THIRD Codex hook group
// — PreToolUse → bin/codex-lead-work-hook.js — named by the same per-port stable shim. The two
// groups Codex already hashed for hook trust must not move a byte.

const LEAD_WORK_PORT = 4324;

test('the codex installer writes the PreToolUse lead-work group, the shim accepts its target, and the two existing commands are unchanged', () => withTempHome((home) => {
  const file = path.join(home, '.codex', 'config.toml');
  const shimPath = path.join(home, '.memda', 'bin', `ctm-hook-${LEAD_WORK_PORT}`);
  const unchanged = [
    `"${shimPath}" codex-workspace-hook ${LEAD_WORK_PORT} PostToolUse`,
    `"${shimPath}" agent-memory-hook ${LEAD_WORK_PORT} UserPromptSubmit`,
  ];
  ai.install('codex', LEAD_WORK_PORT);
  const body = fs.readFileSync(file, 'utf8');
  const commands = [...body.matchAll(/^command = (.*)$/gm)].map((m) => JSON.parse(m[1]));

  // The new group, exactly once, naming the shim and the new bin.: with no contributing
  // plugin the event owns ONLY the lead-work group (the generic before-edit row is omitted).
  assert.strictEqual((body.match(/^\[\[hooks\.PreToolUse\]\]$/gm) || []).length, 1, 'the lead-work group alone');
  assert.ok(!body.includes('plugin-hook') && !body.includes('repo-scope-hook'), 'no before-edit seam group');
  assert.deepStrictEqual(commands.filter((c) => c.includes('codex-lead-work-hook')),
    [`"${shimPath}" codex-lead-work-hook ${LEAD_WORK_PORT} PreToolUse`]);
  // The two commands CTM wrote before are byte-identical …
  for (const command of unchanged) assert.ok(commands.includes(command), `unchanged: ${command}\n${body}`);
  // … and their whole groups are too: no timeout line moved, no matcher re-rendered.
  const lines = body.split('\n');
  const post = (event) => lines.slice(lines.indexOf(`[[hooks.${event}]]`), lines.indexOf(`[[hooks.${event}.hooks]]`) + 1).join('\n');
  assert.strictEqual(post('PostToolUse'), ['[[hooks.PostToolUse]]', 'matcher = ".*"', '', '[[hooks.PostToolUse.hooks]]'].join('\n'));
  assert.strictEqual(post('UserPromptSubmit'), ['[[hooks.UserPromptSubmit]]', 'matcher = ".*"', '', '[[hooks.UserPromptSubmit.hooks]]'].join('\n'));
  assert.strictEqual((body.match(new RegExp(`^timeout = ${MEMORY_TIMEOUT_S}$`, 'gm')) || []).length, 1, 'only the memory hook carries a timeout');

  // The shim the config names runs the new bin: an unlisted target would exit 0 silently.
  const shimBody = fs.readFileSync(shimPath, 'utf8');
  assert.match(shimBody, /codex-lead-work-hook/, shimBody);
  assert.ok(shimBody.includes('unknown target'), 'the shim keeps its drop arm for anything unlisted');

  // Idempotent, and uninstall takes only our group with it.
  assert.strictEqual(ai.planInstall('codex', LEAD_WORK_PORT).willWrite, false, 'a second install is a no-op');
  ai.uninstall('codex', LEAD_WORK_PORT);
  const after = fs.readFileSync(file, 'utf8');
  assert.ok(!after.includes('codex-lead-work-hook'), 'the lead-work group is removed');
  assert.ok(!after.includes(`ctm-hook-${LEAD_WORK_PORT}`), 'and so is everything else for this port');
}));

test('a contributing plugin adds the generic PreToolUse group as the SECOND codex group', () => withTempHome((home) => {
  const file = path.join(home, '.codex', 'config.toml');
  const shimPath = path.join(home, '.memda', 'bin', `ctm-hook-${LEAD_WORK_PORT}`);
  const contributions = [{ pluginId: 'fixture-deny-edits', dir: '/fixture', module: '/fixture/hooks/pre-tool-use.js', matcher: 'Write|Edit' }];
  ai.install('codex', LEAD_WORK_PORT, { contributions });
  const body = fs.readFileSync(file, 'utf8');
  assert.strictEqual((body.match(/^\[\[hooks\.PreToolUse\]\]$/gm) || []).length, 2, 'lead-work then the generic seam');
  const commands = [...body.matchAll(/^command = (.*)$/gm)].map((m) => JSON.parse(m[1]));
  const pre = commands.filter((c) => /PreToolUse"?$/.test(c));
  assert.deepStrictEqual(pre, [
    `"${shimPath}" codex-lead-work-hook ${LEAD_WORK_PORT} PreToolUse`,
    `"${shimPath}" plugin-hook ${LEAD_WORK_PORT} PreToolUse`,
  ], 'the lead-work group is first, so its positional trust key never moves');
  assert.strictEqual(ai.planInstall('codex', LEAD_WORK_PORT, { contributions }).willWrite, false, 'idempotent');
  ai.uninstall('codex', LEAD_WORK_PORT);
  const after = fs.readFileSync(file, 'utf8');
  assert.ok(!after.includes('plugin-hook') && !after.includes('codex-lead-work-hook'), 'uninstall drops both groups');
}));

// ─── a Codex install pass that drops the before-edit guard is loud ───
// A later change retired core's own `repo-scope-hook` PreToolUse group and made the generic
// `plugin-hook` group conditional on a plugin contribution. A config.toml that still owns either
// group, upgraded with no contributing plugin, must hear about it and lose the stale group — not
// silently lose the guard.

const GUARD_PORT = 4677;

// One PreToolUse group per named bin, in the shape renderGroup writes (the command JSON.stringify'd,
// shim first).
function codexGuardConfig(home, port, bins) {
  const shimPath = path.join(home, '.memda', 'bin', `ctm-hook-${port}`);
  const blocks = bins.map((bin) => [
    '[[hooks.PreToolUse]]',
    'matcher = ".*"',
    '',
    '[[hooks.PreToolUse.hooks]]',
    'type = "command"',
    `command = ${JSON.stringify(codexToml.codexHookCommand(port, 'PreToolUse', { bin, shimPath }))}`,
  ].join('\n'));
  const file = path.join(home, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, ['model = "gpt-5"', '', ...blocks].join('\n\n') + '\n');
  return file;
}

function captureStderr(fn) {
  const lines = [];
  const orig = console.warn;
  console.warn = (...a) => lines.push(a.join(' '));
  try { return { result: fn(), lines }; } finally { console.warn = orig; }
}

test('(codex): a retired repo-scope-hook group with no contribution warns and is removed', () => withTempHome((home) => {
  const file = codexGuardConfig(home, GUARD_PORT, ['codex-lead-work-hook', 'repo-scope-hook']);
  const plan = ai.planInstall('codex', GUARD_PORT, { contributions: [] });
  assert.strictEqual(plan.warnings.length, 1);
  assert.deepStrictEqual(plan.warnings[0], {
    code: 'before_edit_guard_removed_no_plugin',
    removed: [{ event: 'PreToolUse', bin: 'repo-scope-hook' }],
    next_step: 'install a plugin that declares memda.hooks.preToolUse, then re-run the hook install',
  });

  const { result, lines } = captureStderr(() => ai.install('codex', GUARD_PORT, { contributions: [] }));
  assert.deepStrictEqual(result.warnings, plan.warnings);
  assert.strictEqual(lines.length, 1, 'one stderr line');
  assert.match(lines[0], /before-edit guard retired from core/);
  assert.match(lines[0], /no configured plugin provides a pre-tool-use hook/);
  assert.match(lines[0], /install a plugin that declares memda\.hooks\.preToolUse/);

  const body = fs.readFileSync(file, 'utf8');
  assert.ok(!body.includes('repo-scope-hook'), 'the retired group is removed');
  assert.ok(body.includes('codex-lead-work-hook'), 'the lead-work group stays');
}));

test('(codex): a plugin-hook group dropped when contributions fall to zero warns before_edit_guard_lost', () => withTempHome((home) => {
  const file = codexGuardConfig(home, GUARD_PORT, ['codex-lead-work-hook', 'plugin-hook']);
  const plan = ai.planInstall('codex', GUARD_PORT, { contributions: [] });
  assert.strictEqual(plan.warnings.length, 1);
  assert.strictEqual(plan.warnings[0].code, 'before_edit_guard_lost');
  assert.deepStrictEqual(plan.warnings[0].removed, [{ event: 'PreToolUse', bin: 'plugin-hook' }]);

  ai.install('codex', GUARD_PORT, { contributions: [] });
  assert.ok(!fs.readFileSync(file, 'utf8').includes('plugin-hook'), 'the seam group is removed');
}));

test('(codex): a config that owns no guard installs quietly', () => withTempHome((home) => {
  codexGuardConfig(home, GUARD_PORT, ['codex-lead-work-hook']);
  const plan = ai.planInstall('codex', GUARD_PORT, { contributions: [] });
  assert.ok(!Object.prototype.hasOwnProperty.call(plan, 'warnings'), 'no warnings on the plan');
  const { result, lines } = captureStderr(() => ai.install('codex', GUARD_PORT, { contributions: [] }));
  assert.ok(!Object.prototype.hasOwnProperty.call(result, 'warnings'), 'no warnings on the result');
  assert.deepStrictEqual(lines, []);
}));

test('(codex): a contributing plugin silences the warning and writes the seam group', () => withTempHome((home) => {
  const file = codexGuardConfig(home, GUARD_PORT, ['codex-lead-work-hook', 'repo-scope-hook']);
  const contributions = [{ pluginId: 'fixture-deny-edits', dir: '/fixture', module: '/fixture/hooks/pre-tool-use.js', matcher: 'Write|Edit' }];
  const plan = ai.planInstall('codex', GUARD_PORT, { contributions });
  assert.ok(!Object.prototype.hasOwnProperty.call(plan, 'warnings'), 'a contribution silences the warning');
  ai.install('codex', GUARD_PORT, { contributions });
  const body = fs.readFileSync(file, 'utf8');
  assert.ok(!body.includes('repo-scope-hook'), 'the retired group is removed');
  assert.ok(body.includes('plugin-hook'), 'the seam group is written');
}));
