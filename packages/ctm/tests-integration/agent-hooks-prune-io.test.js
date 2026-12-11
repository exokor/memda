// Integration tests for lib/agent-hooks-prune.js pruneClaudeHooks(): real
// filesystem I/O against a temp HOME, real net.createServer for the
// "listening" probe. Never touches the real ~/.claude/settings.json.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hooks-prune-test-'));
const ORIGINAL_HOME = process.env.HOME;

before(() => { process.env.HOME = TEST_HOME; });
after(() => {
  process.env.HOME = ORIGINAL_HOME;
  try { fs.rmSync(TEST_HOME, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
});

// Import AFTER the HOME override so expandHome() resolves under TEST_HOME.
const { pruneClaudeHooks, pruneCodexNotify } = require('../lib/agent-hooks-prune');

const SETTINGS_PATH = path.join(TEST_HOME, '.claude', 'settings.json');
const EXISTING_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hooks-prune-bin-'));
fs.writeFileSync(path.join(EXISTING_DIR, 'claude-hook.js'), '// stub\n');
const DELETED_DIR = path.join(os.tmpdir(), 'ctm-hooks-prune-deleted-worktree-bin');

function writeSettings(obj) {
  fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(obj, null, 2) + '\n');
}

function ctmGroup(port, dir, route = 'start') {
  const command = `node "${dir}/claude-hook.js" ${port} ${route}`;
  return { hooks: [{ type: 'command', command, timeout: 5, __ctmMarker: `ctm:${port}:${dir}` }] };
}

test('prunes stale + duplicate CTM entries, rewrites atomically, keeps user hooks', async () => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const listeningPort = server.address().port;

  const userGroup = { hooks: [{ type: 'command', command: '/usr/local/bin/my-notifier' }] };
  const dupGroup = ctmGroup(listeningPort, EXISTING_DIR);
  writeSettings({
    model: 'opus',
    hooks: {
      SessionStart: [
        ctmGroup(59999, DELETED_DIR), // stale: script path gone
        dupGroup,
        JSON.parse(JSON.stringify(dupGroup)), // exact duplicate
        userGroup,
      ],
    },
  });

  const result = await pruneClaudeHooks({ ownPort: 3456, settingsPath: SETTINGS_PATH });
  assert.strictEqual(result.changed, true);
  assert.strictEqual(result.removedStale, 1);
  assert.strictEqual(result.removedDuplicates, 1);
  assert.strictEqual(result.kept, 1);

  // No leftover .tmp-* file.
  const dirEntries = fs.readdirSync(path.dirname(SETTINGS_PATH));
  assert.ok(!dirEntries.some((f) => f.includes('.tmp-')), 'no leftover tmp file');

  const after1 = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
  assert.strictEqual(after1.model, 'opus');
  assert.strictEqual(after1.hooks.SessionStart.length, 2);
  const commands = after1.hooks.SessionStart.map((g) => g.hooks[0].command);
  assert.ok(commands.some((c) => c.includes('/usr/local/bin/my-notifier')));
  assert.ok(commands.some((c) => c.includes(EXISTING_DIR)));
  assert.ok(!commands.some((c) => c.includes(DELETED_DIR)));

  const mtimeBefore = fs.statSync(SETTINGS_PATH).mtimeMs;
  const result2 = await pruneClaudeHooks({ ownPort: 3456, settingsPath: SETTINGS_PATH });
  assert.strictEqual(result2.changed, false, 'second run is a no-op');
  const mtimeAfter = fs.statSync(SETTINGS_PATH).mtimeMs;
  assert.strictEqual(mtimeAfter, mtimeBefore, 'no write on the second run');

  server.close();
});

test('invalid JSON throws and leaves the file untouched', async () => {
  writeSettings({ hooks: {} });
  fs.writeFileSync(SETTINGS_PATH, '{ not valid json');
  const before1 = fs.readFileSync(SETTINGS_PATH, 'utf8');
  await assert.rejects(() => pruneClaudeHooks({ ownPort: 3456, settingsPath: SETTINGS_PATH }), /not valid JSON/);
  const after1 = fs.readFileSync(SETTINGS_PATH, 'utf8');
  assert.strictEqual(after1, before1);
  const dirEntries = fs.readdirSync(path.dirname(SETTINGS_PATH));
  assert.ok(!dirEntries.some((f) => f.includes('.tmp-')), 'no tmp file left after a throw');
});

test('a failed rename cleans up the orphaned tmp file and rethrows', async () => {
  writeSettings({ hooks: { Stop: [ctmGroup(59999, DELETED_DIR)] } }); // stale -> guaranteed write attempt

  const originalRename = fs.promises.rename;
  fs.promises.rename = async () => { throw new Error('simulated rename failure'); };
  try {
    await assert.rejects(() => pruneClaudeHooks({ ownPort: 3456, settingsPath: SETTINGS_PATH }), /simulated rename failure/);
  } finally {
    fs.promises.rename = originalRename;
  }

  const dirEntries = fs.readdirSync(path.dirname(SETTINGS_PATH));
  assert.ok(!dirEntries.some((f) => f.includes('.tmp-')), 'the orphaned tmp file must be unlinked after a failed rename');
});

test('a real listening port is detected and its entry kept', async () => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const listeningPort = server.address().port;

  writeSettings({
    hooks: { Stop: [ctmGroup(listeningPort, EXISTING_DIR)] },
  });

  const result = await pruneClaudeHooks({ ownPort: 3456, settingsPath: SETTINGS_PATH });
  assert.strictEqual(result.changed, false);
  assert.strictEqual(result.kept, 1);
  const after1 = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
  assert.strictEqual(after1.hooks.Stop.length, 1);

  server.close();
});

test('mixed group over real I/O: a stale CTM hook is pruned but the user hook in the same group survives', async () => {
  const mixedGroup = {
    matcher: 'foo',
    hooks: [
      { type: 'command', command: `node "${DELETED_DIR}/claude-hook.js" 59999 start`, timeout: 5, __ctmMarker: `ctm:59999:${DELETED_DIR}` },
      { type: 'command', command: '/usr/local/bin/my-notifier' },
    ],
  };
  writeSettings({ hooks: { SessionStart: [mixedGroup] } });

  const result = await pruneClaudeHooks({ ownPort: 3456, settingsPath: SETTINGS_PATH });
  assert.strictEqual(result.changed, true);
  assert.strictEqual(result.removedStale, 1);
  const after1 = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
  assert.strictEqual(after1.hooks.SessionStart.length, 1, 'the group survives');
  assert.strictEqual(after1.hooks.SessionStart[0].hooks.length, 1, 'only the user hook remains');
  assert.strictEqual(after1.hooks.SessionStart[0].hooks[0].command, '/usr/local/bin/my-notifier');
});

test('pruneCodexNotify moves a notify stranded under [otel] to the top level on disk (temp HOME)', async () => {
  const cfg = path.join(TEST_HOME, '.codex', 'config.toml');
  assert.deepStrictEqual(await pruneCodexNotify({ configPath: cfg }), { changed: false, removed: [] }, 'missing config is a no-op');
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  const notify = 'notify = ["node", "/x/bin/codex-notify.js", "3456", "stop"]';
  const original = `model = "gpt-5"\n\n[otel]\nexporter = { otlp-http = { endpoint = "http://localhost:3456", protocol = "json" } }\n\n${notify}\n\n[tui]\nx = 1\n`;
  fs.writeFileSync(cfg, original);
  const res = await pruneCodexNotify({ configPath: cfg });
  assert.strictEqual(res.changed, true);
  assert.strictEqual(res.removed[0].table, 'otel');
  const after = fs.readFileSync(cfg, 'utf8');
  assert.ok(after.indexOf(notify) > -1 && after.indexOf(notify) < after.indexOf('[otel]'), 'notify now above the first table');
  assert.strictEqual(after.split(notify).length, 2, 'exactly one notify line');
  assert.match(after, /\[tui\]\nx = 1/);
  assert.strictEqual((await pruneCodexNotify({ configPath: cfg })).changed, false, 'idempotent');
  // The previous content is copied to <file>.ctm-bak before the rewrite; nothing else is left behind.
  assert.strictEqual(fs.readFileSync(`${cfg}.ctm-bak`, 'utf8'), original, 'backup holds the pre-rewrite config');
  assert.deepStrictEqual(fs.readdirSync(path.dirname(cfg)).sort(), ['config.toml', 'config.toml.ctm-bak'], 'no tmp file left behind');
});

test('without a path neither prune performs any I/O, even with HOME pointing at real-looking config', async () => {
  const cfg = path.join(TEST_HOME, '.codex', 'config.toml');
  const before = fs.readFileSync(cfg, 'utf8');
  const realFs = fs.promises;
  const calls = [];
  const names = ['readFile', 'writeFile', 'rename', 'mkdir', 'unlink', 'access'];
  const saved = names.map((n) => [n, realFs[n]]);
  for (const n of names) realFs[n] = (...a) => { calls.push(n); return saved.find(([k]) => k === n)[1].apply(realFs, a); };
  try {
    assert.deepStrictEqual(await pruneCodexNotify(), { skipped: true, reason: 'no-config-path', changed: false, removed: [] });
    const c = await pruneClaudeHooks({ ownPort: 3456 });
    assert.strictEqual(c.skipped, true);
    assert.strictEqual(c.changed, false);
  } finally {
    for (const [n, f] of saved) realFs[n] = f;
  }
  assert.deepStrictEqual(calls, [], 'no fs.promises call was made');
  assert.strictEqual(fs.readFileSync(cfg, 'utf8'), before);
});
