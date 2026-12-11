// Unit tests for lib/agent-hooks-boot-prune.js — the one-shot boot hook that
// runs pruneClaudeHooks() only on the real primary instance, at most once per
// process (module-level latch), and never throws / never blocks boot.

const { test, beforeEach } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

const {
  scheduleClaudeHookPruneAtBoot,
  refreshOutdatedHooks,
  _resetClaudeHookPruneLatchForTests,
} = require('../lib/agent-hooks-boot-prune');
const { pruneClaudeHooks } = require('../lib/agent-hooks-prune');
const ai = require('../lib/agent-hooks-installer');
const { getPreset, resolveHookRows } = require('../lib/agent-presets');

// The latch is module-level (by design — see the file header), so each test
// needs a fresh one to stay independent.
beforeEach(() => { _resetClaudeHookPruneLatchForTests(); });

test('not primary — prune is never called', async () => {
  let called = false;
  await scheduleClaudeHookPruneAtBoot({
    port: 4021,
    isPrimary: false,
    prune: async () => { called = true; return { changed: false, removedStale: 0, removedDuplicates: 0, kept: 0 }; },
    log: () => {},
    report: () => { throw new Error('should not report'); },
  });
  assert.strictEqual(called, false);
});

test('primary — prune is called with the resolved port', async () => {
  let receivedArgs = null;
  await scheduleClaudeHookPruneAtBoot({
    port: 4021,
    isPrimary: true,
    prune: async (args) => { receivedArgs = args; return { changed: false, removedStale: 0, removedDuplicates: 0, kept: 3 }; },
    log: () => {},
    report: () => { throw new Error('should not report'); },
  });
  assert.ok(receivedArgs);
  assert.strictEqual(receivedArgs.ownPort, 4021);
});

test('prune error — report is called, promise resolves (never throws)', async () => {
  let reportedScope = null;
  let reportedError = null;
  await assert.doesNotReject(scheduleClaudeHookPruneAtBoot({
    port: 4021,
    isPrimary: true,
    prune: async () => { throw new Error('boom'); },
    log: () => {},
    report: (scope, error) => { reportedScope = scope; reportedError = error; },
  }));
  assert.strictEqual(reportedScope, 'agent-hooks:prune');
  assert.ok(reportedError instanceof Error);
  assert.strictEqual(reportedError.message, 'boom');
});

test('logs a summary line only when something changed', async () => {
  const logLines = [];
  await scheduleClaudeHookPruneAtBoot({
    port: 4021,
    isPrimary: true,
    prune: async () => ({ changed: false, removedStale: 0, removedDuplicates: 0, kept: 5 }),
    log: (line) => logLines.push(line),
    report: () => { throw new Error('should not report'); },
  });
  assert.strictEqual(logLines.length, 0, 'no log line when nothing changed');

  _resetClaudeHookPruneLatchForTests(); // simulate a fresh process, not a second call in the same boot
  const logLines2 = [];
  await scheduleClaudeHookPruneAtBoot({
    port: 4021,
    isPrimary: true,
    prune: async () => ({ changed: true, removedStale: 5, removedDuplicates: 105, kept: 20 }),
    log: (line) => logLines2.push(line),
    report: () => { throw new Error('should not report'); },
  });
  assert.strictEqual(logLines2.length, 1);
  assert.match(logLines2[0], /pruned 5 stale and 105 duplicate Claude hook entries \(20 kept\)/);
});

test('latch: two concurrent schedule calls invoke prune exactly once and both resolve', async () => {
  let pruneCallCount = 0;
  let resolvePrune;
  const prune = async () => {
    pruneCallCount++;
    await new Promise((resolve) => { resolvePrune = resolve; });
    return { changed: true, removedStale: 1, removedDuplicates: 0, kept: 0 };
  };

  const p1 = scheduleClaudeHookPruneAtBoot({ port: 4021, isPrimary: true, prune, log: () => {}, report: () => {} });
  const p2 = scheduleClaudeHookPruneAtBoot({ port: 4021, isPrimary: true, prune, log: () => {}, report: () => {} });

  assert.strictEqual(pruneCallCount, 1, 'prune must be invoked exactly once for concurrent callers');
  resolvePrune();
  await assert.doesNotReject(Promise.all([p1, p2]), 'both callers must resolve');
});

test('the summary names every removed entry', async () => {
  const logLines = [];
  await scheduleClaudeHookPruneAtBoot({
    port: 3456,
    isPrimary: true,
    prune: async () => ({
      changed: true, removedStale: 0, removedDuplicates: 2, kept: 6,
      removed: [
        { event: 'Stop', command: 'node "/x/bin/claude-hook.js" 3456 stop', reason: 'duplicate' },
        { event: 'Notification', command: 'node "/x/bin/claude-hook.js" 3456 idle', reason: 'duplicate' },
      ],
    }),
    log: (line) => logLines.push(line),
    report: () => { throw new Error('should not report'); },
  });
  assert.strictEqual(logLines.length, 3);
  assert.match(logLines[0], /2 duplicate Claude hook entries \(6 kept\)$/);
  assert.match(logLines[1], /removed duplicate Stop: node .*claude-hook\.js" 3456 stop/);
  assert.match(logLines[2], /removed duplicate Notification/);
});

test('a Codex notify migration is logged; a Claude prune failure does not skip it', async () => {
  const logLines = [];
  const reported = [];
  await scheduleClaudeHookPruneAtBoot({
    port: 3456,
    isPrimary: true,
    prune: async () => { throw new Error('claude boom'); },
    pruneCodex: async () => ({ changed: true, moved: true, removed: [{ table: 'otel', line: 'notify = ["node"]' }] }),
    log: (line) => logLines.push(line),
    report: (scope) => reported.push(scope),
  });
  assert.deepStrictEqual(reported, ['agent-hooks:prune']);
  assert.strictEqual(logLines.length, 2);
  assert.match(logLines[0], /migrated 1 stranded Codex notify key/);
  assert.match(logLines[1], /moved \[otel\] notify = /);
});

test('a Codex prune failure is reported under its own scope and never throws', async () => {
  const reported = [];
  await assert.doesNotReject(scheduleClaudeHookPruneAtBoot({
    port: 3456,
    isPrimary: true,
    prune: async () => ({ changed: false, removedStale: 0, removedDuplicates: 0, kept: 0 }),
    pruneCodex: async () => { throw new Error('codex boom'); },
    log: () => {},
    report: (scope) => reported.push(scope),
  }));
  assert.deepStrictEqual(reported, ['agent-hooks:prune-codex']);
});

test('primary path with no paths supplied and NO stubs touches no file (structurally unable to reach ~/)', async () => {
  const realFs = fs.promises;
  const names = ['readFile', 'writeFile', 'rename', 'mkdir', 'unlink', 'access'];
  const saved = names.map((n) => [n, realFs[n]]);
  const calls = [];
  for (const n of names) realFs[n] = (...a) => { calls.push(n); return saved.find(([k]) => k === n)[1].apply(realFs, a); };
  try {
    await scheduleClaudeHookPruneAtBoot({ port: 4021, isPrimary: true, log: () => {}, report: (s, e) => { throw e; } });
  } finally {
    for (const [n, f] of saved) realFs[n] = f;
  }
  assert.deepStrictEqual(calls, []);
});

test('the caller-supplied paths are passed through to both prune steps', async () => {
  const seen = {};
  await scheduleClaudeHookPruneAtBoot({
    port: 4021, isPrimary: true, claudeSettingsPath: '/c/settings.json', codexConfigPath: '/x/config.toml',
    prune: async (a) => { seen.claude = a; return { changed: false }; },
    pruneCodex: async (a) => { seen.codex = a; return { changed: false }; },
    log: () => {}, report: () => {},
  });
  assert.deepStrictEqual(seen.claude, { ownPort: 4021, settingsPath: '/c/settings.json' });
  assert.deepStrictEqual(seen.codex, { configPath: '/x/config.toml' });
});

// ─── Composed boot regression ──
// This is the test that would have caught the incident: the boot prune deleted
// every own-port entry whose script path had moved, and the refresh step right after it —
// which only rewrites hooks in state `outdated` — then found state `missing` and did
// nothing, leaving the host with no status hooks at all.
//
// Real modules end to end: the real pruneClaudeHooks() over a temp settings file, then the
// real refreshOutdatedHooks() over the real hookStatus()/install(). The temp HOME is what
// points agent-hooks-installer's expandHome()/hookStatus()/install() at the temp file — the
// same isolation tests-integration/agent-hooks-installer.test.js uses; the real
// ~/.claude/settings.json is never read or written (HOME is restored in `finally`).

/** The Claude plan for <port> as matcher groups, with every command built from `binDir` —
 *  the same shape lib/agent-hooks-installer.js patchClaudeSettings() writes. */
function buildPlanGroups(binDir, port) {
  const hooks = {};
  // Mirror the install path: patchClaudeSettings() writes `resolveHookRows(preset.hooks)`, so the
  // conditional `plugin-pre-tool-use` row is present ONLY while a configured plugin contributes one
  // (agent-presets.js). Iterating the RAW preset instead made this expectation differ from what
  // install()/refreshOutdatedHooks() actually writes on any host with no contributing plugin, so the
  // post-refresh deepStrictEqual below failed there. Reading the same seam keeps the two equal.
  for (const h of resolveHookRows(getPreset('claude-code').hooks)) {
    hooks[h.kind] = hooks[h.kind] || [];
    hooks[h.kind].push({
      ...(h.matcher ? { matcher: h.matcher } : {}),
      hooks: [{
        type: 'command',
        command: `node ${JSON.stringify(path.join(binDir, `${h.bin}.js`))} ${port} ${h.route}`,
        // A row may name its own timeout (the landing watcher's 12 h) and the
        // Claude-only asyncRewake flag; patchClaudeSettings writes both.
        timeout: h.timeoutS || ai.HOOK_TIMEOUT_S,
        ...(h.asyncRewake ? { asyncRewake: true } : {}),
      }],
    });
  }
  return hooks;
}

/** The ten pre-rename CTM Claude entries: the real plan for <port>, but
 *  every command points at a `.../claude-task-manager/bin/claude-hook.js` that does not exist. */
function seedPreRenameClaudePlan(homeDir, port) {
  return { hooks: buildPlanGroups(path.join(homeDir, 'ws', 'tools', 'claude-task-manager', 'bin'), port) };
}

test('composed boot keeps this CTM\'s own-port hooks when the script path moved (repo rename)', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boot-prune-home-'));
  const originalHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const settingsPath = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(seedPreRenameClaudePlan(home, 3456), null, 2) + '\n');

    const oldScript = path.join(home, 'ws', 'tools', 'claude-task-manager', 'bin', 'claude-hook.js');
    assert.strictEqual(fs.existsSync(oldScript), false, 'the pre-rename script path must not exist');
    assert.strictEqual(ai.hookStatus('claude-code', 3456).state, 'outdated', 'pre-run: the file holds the old-path plan');
    assert.ok(fs.readFileSync(settingsPath, 'utf8').includes('claude-task-manager'), 'pre-run: the file really points at the old path');

    const logLines = [];
    await scheduleClaudeHookPruneAtBoot({
      port: 3456,
      isPrimary: true,
      claudeSettingsPath: settingsPath,
      prune: (args) => pruneClaudeHooks(args),
      pruneCodex: async () => ({ changed: false, removed: [] }),
      refresh: () => refreshOutdatedHooks({
        agents: ['claude-code'], port: 3456, isPrimary: true,
        hookStatus: (agent, port) => ai.hookStatus(agent, port),
        install: (agent, port) => ai.install(agent, port),
        log: (line) => logLines.push(line),
      }),
      log: (line) => logLines.push(line),
      report: (scope, error) => { throw error; },
    });

    assert.ok(logLines.some((l) => l.includes('refreshed agent=claude-code')), 'the post-prune refresh rewrote the kept entries');

    const raw = fs.readFileSync(settingsPath, 'utf8');
    assert.ok(!raw.includes('claude-task-manager'), 'no pre-rename path survives in the file');
    // The file holds EXACTLY the current plan: the preset's events/matchers/routes, each command
    // pointing at THIS checkout's bin/claude-hook.js. Built from getPreset() + the checkout's bin
    // dir rather than from the install() call under test, so this is not tautological.
    assert.deepStrictEqual(JSON.parse(raw), { hooks: buildPlanGroups(path.resolve(__dirname, '..', 'bin'), 3456) });
    assert.strictEqual(ai.hookStatus('claude-code', 3456).state, 'installed');
  } finally {
    process.env.HOME = originalHome;
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
  }
});

// ─── plan-equality Codex hookStatus + the boot refresh ───
//
// A literal replay of the incident: a config that names the pre-rename
// `claude-task-manager` checkout must come out `outdated` (the old Codex branch returned `installed`
// without looking at any path), and the real refreshOutdatedHooks must rewrite it to the shim form.

const shim = require('../lib/agent-hooks-shim');
const CODEX_PORT = 3456;

/** A sample ~/.codex/config.toml, /home/u standing in for the home. */
const LEGACY_CODEX = [
  'notify = ["node", "/home/u/ws/project/claude-task-manager/bin/codex-notify.js", "3456", "stop"]',
  'model = "gpt-6.1-sol"',
  '',
  '[mcp_servers."memda"]',
  'args = ["/home/u/ws/project/memda/bin/memda-mcp-stdio.js"]',
  '',
  '[otel]',
  'exporter = { otlp-http = { endpoint = "http://localhost:3456/v1/logs", protocol = "json" } }',
  '',
  '[[hooks.PostToolUse]]',
  'matcher = ".*"',
  '',
  '[[hooks.PostToolUse.hooks]]',
  'type = "command"',
  'command = "node \\"/home/u/ws/project/claude-task-manager/bin/codex-workspace-hook.js\\" 3456 PostToolUse"',
  '',
  '[hooks.state]',
  '',
  '[hooks.state."/home/u/.codex/config.toml:post_tool_use:0:0"]',
  'trusted_hash = "sha256:3104630adbd7ec5d6cff4ef69c41220a3e2f09f32b636172a19a1e1158d1b939"',
  '',
].join('\n');

/** Run fn against a fresh temp HOME with a real ~/.codex/config.toml seeded from `config`. */
async function withCodexHome(config, fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-refresh-'));
  const orig = process.env.HOME;
  process.env.HOME = home;
  const cfg = path.join(home, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, config.replaceAll('/home/u', home));
  try { await fn({ home, cfg }); } finally {
    process.env.HOME = orig;
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
  }
}

/** The real refresh, wired to the real hookStatus/install — what server.js runs at primary boot. */
function realRefresh(logLines) {
  return () => refreshOutdatedHooks({
    agents: ['codex'], port: CODEX_PORT, isPrimary: true,
    hookStatus: (agent, port) => ai.hookStatus(agent, port),
    install: (agent, port) => ai.install(agent, port),
    log: (line) => logLines.push(line),
    report: (scope, error) => { throw error; },
  });
}

test('the rename replay — outdated, refreshed to the shim form, and a second refresh writes nothing', async () => {
  await withCodexHome(LEGACY_CODEX, async ({ home, cfg }) => {
    assert.strictEqual(ai.hookStatus('codex', CODEX_PORT).state, 'outdated', 'the pre-rename path is drift, not "installed"');
    assert.ok(fs.readFileSync(cfg, 'utf8').includes('claude-task-manager'), 'pre-run: the file really points at the pre-rename checkout');

    const logLines = [];
    await realRefresh(logLines)();
    assert.ok(logLines.some((l) => l.includes('refreshed agent=codex')), 'the boot refresh rewrote it');

    const after = fs.readFileSync(cfg, 'utf8');
    const shimPath = path.join(home, '.memda', 'bin', `ctm-hook-${CODEX_PORT}`);
    assert.ok(!after.includes('claude-task-manager'), 'no pre-rename path survives');
    assert.strictEqual((after.match(/^\[\[hooks\.PostToolUse\]\]$/gm) || []).length, 1, 'exactly one CTM group');
    assert.strictEqual((after.match(/^notify = \[/gm) || []).length, 1, 'exactly one notify');
    assert.ok(after.includes(`notify = [${JSON.stringify(shimPath)}, "codex-notify", "${CODEX_PORT}", "stop"]`));
    assert.ok(fs.existsSync(shimPath), 'the shim the config names exists');
    assert.strictEqual(ai.hookStatus('codex', CODEX_PORT).state, 'installed');

    const secondLog = [];
    await realRefresh(secondLog)();
    assert.deepStrictEqual(secondLog, [], 'the second refresh is a no-op');
    assert.strictEqual(fs.readFileSync(cfg, 'utf8'), after, 'and writes nothing');
  });
});

test('deleting the shim alone makes the status outdated, and the refresh recreates it without touching config.toml', async () => {
  await withCodexHome(LEGACY_CODEX, async ({ home, cfg }) => {
    await realRefresh([])();
    const shimPath = path.join(home, '.memda', 'bin', `ctm-hook-${CODEX_PORT}`);
    const installed = fs.readFileSync(cfg, 'utf8');
    fs.unlinkSync(shimPath);
    assert.strictEqual(ai.hookStatus('codex', CODEX_PORT).state, 'outdated', 'a missing shim is drift');

    await realRefresh([])();
    assert.ok(fs.existsSync(shimPath), 'the refresh recreated the shim');
    assert.strictEqual(fs.readFileSync(cfg, 'utf8'), installed, 'config.toml was not rewritten');
    assert.strictEqual(ai.hookStatus('codex', CODEX_PORT).state, 'installed');
  });
});

test('a refused config carries error, and the refresh writes neither the config nor the shim', async () => {
  const refused = [
    'hooks = { PostToolUse = [] }',
    'notify = ["/home/u/.memda/bin/ctm-hook-3456", "codex-notify", "3456", "stop"]',
    '',
    '[otel]',
    'exporter = { otlp-http = { endpoint = "http://localhost:3456/v1/logs", protocol = "json" } }',
    '',
  ].join('\n');
  await withCodexHome(refused, async ({ home, cfg }) => {
    const status = ai.hookStatus('codex', CODEX_PORT);
    assert.strictEqual(status.state, 'outdated');
    assert.strictEqual(status.error, 'refused:hooks-inline-shape');
    const before = fs.readFileSync(cfg, 'utf8');
    const shimPath = path.join(home, '.memda', 'bin', `ctm-hook-${CODEX_PORT}`);
    assert.strictEqual(fs.existsSync(shimPath), false, 'no shim yet');

    const logLines = [];
    await realRefresh(logLines)();
    assert.deepStrictEqual(logLines, [], 'a refused status is skipped');
    assert.strictEqual(fs.readFileSync(cfg, 'utf8'), before, 'the config is untouched');
    assert.strictEqual(fs.existsSync(shimPath), false, 'and no shim is written');
  });
});

// ─── A settings.json written before this change (no StopFailure entry) reads
//     `outdated` and the real install() repairs it ───────────────────────────────────────────────
// Real modules over a temp HOME: the file starts as the NEW installer's output with only the
// StopFailure event removed — exactly the shape an older installer left on disk — and the real
// hookStatus()/install() must report drift and then write the row back on route stop.
test('a settings.json lacking the StopFailure entry is outdated; install() writes it back on route stop', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boot-prune-stopfailure-'));
  const originalHome = process.env.HOME;
  const port = 4021;
  process.env.HOME = home;
  try {
    ai.install('claude-code', port);
    const settingsPath = path.join(home, '.claude', 'settings.json');
    const installed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.ok(installed.hooks.StopFailure, 'fixture: the current installer writes a StopFailure event');
    // The pre-change shape: the event is simply absent.
    delete installed.hooks.StopFailure;
    fs.writeFileSync(settingsPath, JSON.stringify(installed, null, 2) + '\n');

    const before = ai.hookStatus('claude-code', port);
    assert.strictEqual(before.state, 'outdated', 'a missing StopFailure row is drift, not "installed"');
    assert.ok(before.missing.some((m) => m.kind === 'StopFailure' && m.route === 'stop'), 'missing names the StopFailure row');

    ai.install('claude-code', port);
    assert.strictEqual(ai.hookStatus('claude-code', port).state, 'installed');
    const repaired = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    const rows = (repaired.hooks.StopFailure || []).flatMap((g) => (Array.isArray(g.hooks) ? g.hooks : [g]));
    assert.strictEqual(rows.length, 1, 'exactly one StopFailure command');
    assert.ok(rows[0].command.endsWith(` ${port} stop`), `the StopFailure command is on route stop (${rows[0].command})`);
  } finally {
    process.env.HOME = originalHome;
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
  }
});

// ─── The boot refresh must not renumber a positional trust key ──
// Codex keys hook trust by `source:event:group:child`, so refreshOutdatedHooks() may only edit CTM's
// own entry where it already is. The pre-fix remove-then-append form moved a CTM group behind a user
// group, pointing the owner's saved trust at the other definition.

const toml = require('../lib/agent-hooks-codex-toml');

/** The commands of every PostToolUse group, in file order (Codex's positional group index). */
function postToolUseGroups(text) {
  const scan = toml.scanTomlStatements(text);
  const groups = [];
  let group = null;
  for (const s of scan.statements) {
    if (s.kind === 'header') {
      if (s.header.isArray && s.table === 'hooks.PostToolUse') { group = []; groups.push(group); }
      else if (!(s.header.isArray && s.table === 'hooks.PostToolUse.hooks')) group = null;
      continue;
    }
    if (!group || s.kind !== 'key' || s.key !== 'command' || s.table !== 'hooks.PostToolUse.hooks') continue;
    const raw = scan.lines.slice(s.start, s.end + 1).join('\n');
    group.push(JSON.parse(raw.slice(raw.indexOf('=') + 1).trim()));
  }
  return groups;
}

const USER_POST_TOOL_USE_GROUP = [
  '[[hooks.PostToolUse]]',
  'matcher = "Read"',
  '',
  '[[hooks.PostToolUse.hooks]]',
  'type = "command"',
  'command = "/usr/local/bin/user-read-check"',
  '',
].join('\n');

test('the boot refresh edits the CTM group in place, so the user group stays index 0', async () => {
  const config = LEGACY_CODEX.replace('[[hooks.PostToolUse]]', USER_POST_TOOL_USE_GROUP + '[[hooks.PostToolUse]]');
  await withCodexHome(config, async ({ home, cfg }) => {
    assert.strictEqual(ai.hookStatus('codex', CODEX_PORT).state, 'outdated', 'the pre-rename command is drift');
    assert.deepStrictEqual(postToolUseGroups(fs.readFileSync(cfg, 'utf8')), [
      ['/usr/local/bin/user-read-check'],
      [`node ${JSON.stringify(path.join(home, 'ws', 'project', 'claude-task-manager', 'bin', 'codex-workspace-hook.js'))} ${CODEX_PORT} PostToolUse`],
    ], 'fixture: user group 0, CTM group 1');

    await realRefresh([])();

    const shimPath = shim.hookShimPath(CODEX_PORT, { homeDir: home });
    assert.deepStrictEqual(postToolUseGroups(fs.readFileSync(cfg, 'utf8')), [
      ['/usr/local/bin/user-read-check'],
      [`"${shimPath}" codex-workspace-hook ${CODEX_PORT} PostToolUse`],
    ], 'the user group is still index 0, and CTM migrated its own command at index 1');
  });
});

/** A config that declares CTM's own shim command twice for the same port: nothing may be rewritten. */
const DUPLICATE_OWNED_CODEX = [
  'notify = ["/home/u/.memda/bin/ctm-hook-3456", "codex-notify", "3456", "stop"]',
  '',
  '[otel]',
  'exporter = { otlp-http = { endpoint = "http://localhost:3456/v1/logs", protocol = "json" } }',
  '',
  '[[hooks.PostToolUse]]',
  'matcher = ".*"',
  '',
  '[[hooks.PostToolUse.hooks]]',
  'type = "command"',
  'command = "\\"/home/u/.memda/bin/ctm-hook-3456\\" codex-workspace-hook 3456 PostToolUse"',
  '',
  '[[hooks.PostToolUse]]',
  'matcher = ".*"',
  '',
  '[[hooks.PostToolUse.hooks]]',
  'type = "command"',
  'command = "\\"/home/u/.memda/bin/ctm-hook-3456\\" codex-workspace-hook 3456 PostToolUse"',
  '',
].join('\n');

test('a duplicated owned group is refused at boot — no config write, no shim, no partial migration', async () => {
  await withCodexHome(DUPLICATE_OWNED_CODEX, async ({ home, cfg }) => {
    const status = ai.hookStatus('codex', CODEX_PORT);
    assert.strictEqual(status.state, 'outdated');
    assert.strictEqual(status.error, 'refused:hooks-owned-ambiguous');
    const before = fs.readFileSync(cfg, 'utf8');
    const shimPath = shim.hookShimPath(CODEX_PORT, { homeDir: home });
    assert.strictEqual(fs.existsSync(shimPath), false, 'no shim yet');

    const logLines = [];
    await realRefresh(logLines)();

    assert.deepStrictEqual(logLines, [], 'a refused status is skipped');
    assert.strictEqual(fs.readFileSync(cfg, 'utf8'), before, 'the config is untouched');
    assert.strictEqual(fs.existsSync(shimPath), false, 'and no shim is written');
  });
});
