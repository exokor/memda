// The Codex config.toml patcher must never corrupt a user's config.
// Pure-text tests plus applyPlan against explicit temp-dir paths. Every HOME-relative case sets
// HOME to a temp dir in before() and asserts the resolved paths are inside it before applying —
// the real ~/.codex and ~/.memda are never read or written.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const toml = require('../lib/agent-hooks-codex-toml');
const shim = require('../lib/agent-hooks-shim');
// CTM's owned UserPromptSubmit timeout, imported (10 s), never restated.
const MEMORY_TIMEOUT_S = require('../lib/agent-hooks-codex-workspace').EVENT_SPECS.UserPromptSubmit.timeout;

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-toml-'));
let ORIGINAL_HOME;
let installer;
before(() => {
  ORIGINAL_HOME = process.env.HOME;
  process.env.HOME = TMP;
  installer = require('../lib/agent-hooks-installer');
});
after(() => {
  process.env.HOME = ORIGINAL_HOME;
  fs.rmSync(TMP, { recursive: true, force: true });
});

const patch = (text, opts) => toml.patchCodexConfig(text, 4000, opts);
// Built per call, never at module load: the shim path resolves os.homedir() and module load runs
// before before() swaps HOME for the temp dir.
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ctmNotify = (port = 4000) => new RegExp(`^${escapeRe(toml.codexNotifyLine(port))}$`, 'm');

/** Codex 0.166.0's hook identity hash: sha256 over compact, key-sorted JSON. */
function identityHash(command) {
  const identity = { event_name: 'post_tool_use', hooks: [{ async: false, command, timeout: 600, type: 'command' }], matcher: '.*' };
  return `sha256:${crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`;
}

/** A sample ~/.codex/config.toml, with /home/u standing in for the
 *  home dir so a test can swap it for the temp HOME. Port 3456 appears only as a string here. */
const LEGACY_CODEX_HOME = [
  'notify = ["node", "/home/u/ws/project/claude-task-manager/bin/codex-notify.js", "3456", "stop"]',
  'model = "gpt-6.1-sol"',
  'model_reasoning_effort = "high"',
  '',
  '[mcp_servers."memda"]',
  'command = "/home/u/.nvm/versions/node/v25.2.1/bin/node"',
  'args = ["/home/u/ws/project/memda/bin/memda-mcp-stdio.js"]',
  'env_vars = ["CTM_SESSION_ID", "CODEX_THREAD_ID", "MEMDA_API_TOKEN"]',
  'enabled = true',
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
  '[tui]',
  'screen_reader_detection_done = true',
  '',
  '[projects."/home/u/ws/project"]',
  'trust_level = "trusted"',
  '',
].join('\n');

test('workspace hook uninstall preserves user groups before and after its own group', () => {
  const user = '[[hooks.PostToolUse]]\nmatcher = "Read"\n[[hooks.PostToolUse.hooks]]\ntype = "command"\ncommand = "echo keep-before"\n';
  const tail = '[[hooks.PostToolUse]]\nmatcher = "Write"\n[[hooks.PostToolUse.hooks]]\ntype = "command"\ncommand = "echo keep-after"\n';
  const installed = patch(user).text + '\n' + tail;
  const removed = toml.unpatchCodexConfig(installed, 4000);
  assert.ok(removed.includes(user.trim()));
  assert.ok(removed.includes(tail.trim()));
  assert.equal(removed.includes('codex-workspace-hook.js'), false);
});

test('workspace hook planning ignores filename mentions and refreshes only its own port', () => {
  const comment = '# codex-workspace-hook.js is a hook filename\nmodel = "fake"\n';
  assert.ok(patch(comment).text.includes('[[hooks.PostToolUse.hooks]]'));
  const installed = patch('').text;
  const multi = toml.patchCodexConfig(installed, 4001).text;
  assert.ok(multi.includes('4001 PostToolUse'));
  assert.ok(multi.includes('4000 PostToolUse'));
  const removed = toml.unpatchCodexConfig(multi, 4000);
  assert.ok(removed.includes('4001 PostToolUse'));
  assert.equal(removed.includes('4000 PostToolUse'), false);
});

test('workspace hook planning refuses incompatible inline hook tables without rewriting them', () => {
  const input = 'hooks = { PostToolUse = [] }\nmodel = "fake"\n';
  const result = patch(input);
  assert.equal(result.text, input);
  assert.equal(result.changed, false);
  assert.equal(result.refused, 'hooks-inline-shape');
});

test('a multi-line user notify is refused, not patched', () => {
  const input = 'model = "gpt-5"\nnotify = [\n  "say",\n  "-message",\n  "done",\n]\n\n[otel]\nlog_user_prompt = true\n';
  const res = patch(input);
  assert.strictEqual(res.changed, false);
  assert.strictEqual(res.refused, 'notify-multiline');
  assert.strictEqual(res.text, input, 'text is returned untouched');
});

test('a single-line user notify without codex-notify.js is refused', () => {
  const input = 'notify = ["bash", "-c", "echo [done"]\nmodel = "gpt-5"\n';
  const res = patch(input);
  assert.strictEqual(res.refused, 'notify-user-value');
  assert.strictEqual(res.text, input);
});

test('uninstall never deletes the line after a notify whose string holds a bracket', () => {
  const input = 'notify = ["bash", "-c", "echo [done"]\nmodel = "gpt-5"\n';
  assert.strictEqual(toml.unpatchCodexConfig(input, 4000), input, 'user notify and model untouched');
  const ours = 'notify = ["node", "/x/codex-notify.js", "4000", "stop"]\nmodel = "gpt-5"\n';
  assert.strictEqual(toml.unpatchCodexConfig(ours, 4000), 'model = "gpt-5"\n', 'only our notify goes');
});

test('the insert never lands inside a multi-line top-level array', () => {
  const input = 'writable_roots = [\n  ["a"],\n  ["b"]\n]\nmodel = "x"\n';
  const res = patch(input);
  assert.strictEqual(res.refused, undefined);
  const lines = res.text.split('\n');
  const notifyAt = lines.findIndex((l) => l.startsWith('notify ='));
  const openAt = lines.indexOf('writable_roots = [');
  const closeAt = lines.indexOf(']');
  assert.ok(notifyAt > closeAt || notifyAt < openAt, 'notify is outside the array');
  assert.ok(res.text.includes('writable_roots = [\n  ["a"],\n  ["b"]\n]'), 'array intact');
});

test('an unbalanced config is refused', () => {
  const res = patch('writable_roots = [\n  "a"\nmodel = "x"\n');
  assert.strictEqual(res.refused, 'unbalanced-toml');
});

test('a notify key inside a table is never touched', () => {
  const input = 'model = "x"\n\n[profiles.work]\nnotify = true\n';
  const res = patch(input);
  assert.match(res.text, /\[profiles\.work\]\nnotify = true\n/);
  assert.strictEqual(toml.unpatchCodexConfig(res.text, 4000).includes('notify = true'), true);
  assert.deepStrictEqual(res.text.match(ctmNotify())?.length, 1);
});

test('install merges into an existing [otel] table and keeps the user keys and sub-tables', () => {
  const input = [
    'model = "x"', '',
    '[otel]', 'environment = "prod"', 'log_user_prompt = true',
    'exporter = { otlp-http = { endpoint = "http://old:1", protocol = "json" } }', '',
    '[otel.trace_exporter]', 'kind = "none"', '',
  ].join('\n');
  const res = patch(input);
  assert.strictEqual(res.refused, undefined);
  assert.match(res.text, /environment = "prod"/);
  assert.match(res.text, /log_user_prompt = true/);
  assert.match(res.text, /\[otel\.trace_exporter\]\nkind = "none"/);
  assert.match(res.text, /localhost:4000/);
  assert.doesNotMatch(res.text, /old:1/);
  assert.strictEqual((res.text.match(/^exporter =/gm) || []).length, 1);
  assert.strictEqual((res.text.match(/^\[otel\]$/gm) || []).length, 1);
});

test('a user [otel.exporter.*] sub-table is kept (install refuses rather than drop it)', () => {
  const input = 'model = "x"\n\n[otel]\nenvironment = "prod"\n\n[otel.exporter.otlp-http.headers]\nauthorization = "Bearer t"\n';
  const res = patch(input);
  assert.strictEqual(res.refused, 'otel-exporter-subtable');
  assert.strictEqual(res.text, input);
});

test('install is idempotent (second run byte-identical) on every shape', () => {
  const shapes = [
    '', 'model = "x"\n', 'model = "x"\n\n[projects."/a"]\ntrust_level = "trusted"\n',
    'model = "x"\n\n[otel]\nenvironment = "prod"\n\n[mcp_servers.a]\ncommand = "x"\n',
    'writable_roots = [\n  ["a"]\n]\n',
  ];
  for (const s of shapes) {
    const once = patch(s);
    assert.strictEqual(once.refused, undefined, JSON.stringify(s));
    const twice = patch(once.text);
    assert.strictEqual(twice.text, once.text, `idempotent for ${JSON.stringify(s)}`);
    assert.strictEqual(twice.changed, false);
  }
});

test('install then uninstall restores a config that had an [otel] table of the user', () => {
  const input = 'model = "x"\n\n[otel]\nenvironment = "prod"\n';
  const back = toml.unpatchCodexConfig(patch(input).text, 4000);
  assert.strictEqual(back, input);
});

test('uninstall drops an [otel] table that only held CTM keys', () => {
  const back = toml.unpatchCodexConfig(patch('model = "x"\n').text, 4000);
  assert.strictEqual(back, 'model = "x"\n');
});

test('applyPlan writes <file>.ctm-bak with the previous content before writing', () => {
  const file = path.join(TMP, 'a', 'config.toml');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, 'model = "old"\n');
  const res = patch('model = "old"\n');
  installer.applyPlan({ agent: 'codex', filePath: file, format: 'toml', currentText: 'model = "old"\n', nextText: res.text, willWrite: true });
  assert.strictEqual(fs.readFileSync(`${file}.ctm-bak`, 'utf8'), 'model = "old"\n');
  assert.match(fs.readFileSync(file, 'utf8'), ctmNotify());
  // A second write overwrites the previous backup.
  const second = toml.unpatchCodexConfig(fs.readFileSync(file, 'utf8'), 4000);
  installer.applyPlan({ agent: 'codex', filePath: file, format: 'toml', currentText: fs.readFileSync(file, 'utf8'), nextText: second, willWrite: true });
  assert.match(fs.readFileSync(`${file}.ctm-bak`, 'utf8'), ctmNotify());
});

test('a refused plan writes nothing and leaves no backup (planInstall under a temp HOME)', () => {
  const dir = path.join(TMP, '.codex');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'config.toml');
  const user = 'notify = [\n  "say",\n  "done",\n]\n';
  fs.writeFileSync(file, user);
  const warn = console.warn;
  const warned = [];
  console.warn = (m) => warned.push(String(m));
  let plan;
  try { plan = installer.planInstall('codex', 4000); } finally { console.warn = warn; }
  assert.ok(plan.filePath.startsWith(TMP), 'plan path is inside the temp HOME');
  assert.strictEqual(plan.refused, 'notify-multiline');
  assert.strictEqual(plan.willWrite, false);
  assert.ok(warned.some((m) => /refused \(notify-multiline\)/.test(m)), 'a diagnostic is logged');
  const result = installer.applyPlan(plan);
  assert.strictEqual(result.written, false);
  assert.strictEqual(result.refused, 'notify-multiline');
  assert.strictEqual(fs.readFileSync(file, 'utf8'), user);
  assert.strictEqual(fs.existsSync(`${file}.ctm-bak`), false);
});

test('boot migration honours strings and array elements and backs up before writing', async () => {
  const { pruneCodexNotify } = require('../lib/agent-hooks-prune');
  const file = path.join(TMP, 'b.toml');
  const text = 'writable_roots = [\n  ["a"]\n]\n\n[otel]\nnotify = ["node", "/x/codex-notify.js", "4000", "stop"]\n';
  fs.writeFileSync(file, text);
  const res = await pruneCodexNotify({ configPath: file });
  assert.strictEqual(res.changed, true);
  const out = fs.readFileSync(file, 'utf8');
  assert.ok(out.includes('writable_roots = [\n  ["a"]\n]'), 'array not split');
  assert.strictEqual(fs.readFileSync(`${file}.ctm-bak`, 'utf8'), text);
  const lines = out.split('\n');
  assert.ok(lines.findIndex((l) => l.startsWith('notify =')) < lines.indexOf('[otel]'), 'notify moved above [otel]');
});


test('the insert never lands inside a multi-line string whose last line starts with #', () => {
  const input = 'note = """\nline\n# not a comment\n"""\n\n[projects."/a"]\ntrust_level = "trusted"\n';
  const res = patch(input);
  assert.strictEqual(res.refused, undefined);
  assert.ok(res.text.includes('note = """\nline\n# not a comment\n"""'), 'string intact');
  assert.strictEqual(patch(res.text).text, res.text, 'idempotent');
  assert.strictEqual((res.text.match(/^notify =/gm) || []).length, 1);
  const mig = toml.migrateCodexNotify(input + '[otel]\nnotify = ["node", "/x/codex-notify.js", "4000", "stop"]\n');
  assert.ok(mig.text.includes('note = """\nline\n# not a comment\n"""'), 'boot migration keeps the string too');
  assert.strictEqual(toml.migrateCodexNotify(mig.text).removed.length, 0);
});

test('a top-level otel key or dotted otel exporter keys are refused, never redefined', () => {
  for (const input of [
    'otel.environment = "prod"\nmodel = "x"\n',
    'otel = { environment = "prod" }\nmodel = "x"\n',
    '"otel".environment = "prod"\n',
    'model = "x"\n\n[otel]\nexporter.otlp-http.endpoint = "http://u:1"\n',
  ]) {
    const res = patch(input);
    assert.strictEqual(res.refused, 'otel-top-level-key', input);
    assert.strictEqual(res.text, input);
  }
  const stranded = 'otel.environment = "p"\n\n[projects.a]\nnotify = ["node", "/x/codex-notify.js", "4000", "stop"]\n';
  assert.strictEqual(toml.migrateCodexNotify(stranded).text, stranded, 'migration also refuses');
});

test('a quoted top-level "notify" key is recognised (no second notify inserted)', () => {
  const user = '"notify" = ["bash", "-c", "echo hi"]\nmodel = "x"\n';
  assert.strictEqual(patch(user).refused, 'notify-user-value');
  const ours = `"notify" = ["node", "/x/codex-notify.js", "4000", "stop"]\nmodel = "x"\n`;
  const res = patch(ours);
  assert.strictEqual((res.text.match(/notify\W*=/g) || []).length, 1, res.text);
  assert.strictEqual(patch(res.text).text, res.text);
});

test('idempotency (second run byte-identical) for accepted shapes with comments and strings', () => {
  for (const s of [
    '# top comment\n\n# attached\n[projects.a]\nx = 1\n',
    'a = """\n# inner\n"""\n# attached to header\n[otel]\nenvironment = "p"\n',
  ]) {
    const once = patch(s);
    assert.strictEqual(once.refused, undefined);
    assert.strictEqual(patch(once.text).text, once.text);
  }
});

// --- the exporter endpoint carries /v1/logs; the path-less form is stale ---
const STALE_EXPORTER = 'exporter = { otlp-http = { endpoint = "http://localhost:4000", protocol = "json" } }';

test('a fresh install writes http://localhost:<port>/v1/logs', () => {
  const res = patch('model = "x"\n');
  assert.match(res.text, /endpoint = "http:\/\/localhost:4000\/v1\/logs"/);
  assert.strictEqual(toml.codexExporterForm(res.text, 4000), 'current');
});

test('the path-less endpoint is detected as stale and rewritten on install', () => {
  const input = `model = "x"\n\n[otel]\n${STALE_EXPORTER}\n`;
  assert.strictEqual(toml.codexExporterForm(input, 4000), 'stale');
  assert.strictEqual(toml.codexExporterForm(input, 400), null, 'a longer port is not a match');
  const res = patch(input);
  assert.strictEqual(res.changed, true);
  assert.match(res.text, /localhost:4000\/v1\/logs/);
  assert.doesNotMatch(res.text, /localhost:4000"/);
  assert.strictEqual((res.text.match(/^exporter =/gm) || []).length, 1);
});

test('uninstall removes both the current and the path-less exporter forms', () => {
  for (const exporter of [STALE_EXPORTER, STALE_EXPORTER.replace('4000"', '4000/v1/logs"')]) {
    const installed = patch(`model = "x"\n\n[otel]\n${exporter}\n`).text;
    const stripped = toml.unpatchCodexConfig(`model = "x"\n\n[otel]\n${exporter}\n`, 4000);
    assert.doesNotMatch(stripped, /localhost:4000/);
    assert.doesNotMatch(toml.unpatchCodexConfig(installed, 4000), /localhost:4000|codex-notify/);
  }
});

// ─── config.toml names the shim ───

/** The PostToolUse command the patcher wrote, parsed back out of the TOML text. */
function postToolUseCommand(text) {
  const line = text.split('\n').find((l) => l.startsWith('command = ') && l.includes('codex-workspace-hook'));
  assert.ok(line, `no CTM PostToolUse command in:\n${text}`);
  return JSON.parse(line.slice('command = '.length));
}

test('patchCodexConfig names the per-port shim for notify and the PostToolUse command', () => {
  const expectedShim = path.join(TMP, '.memda', 'bin', 'ctm-hook-4000');
  const res = patch('');
  assert.strictEqual(res.refused, undefined);
  assert.ok(res.text.includes(`notify = [${JSON.stringify(expectedShim)}, "codex-notify", "4000", "stop"]`), res.text);
  assert.strictEqual(postToolUseCommand(res.text), `"${expectedShim}" codex-workspace-hook 4000 PostToolUse`);
  // The raw TOML line, escaped exactly as written (os.tmpdir() is /tmp on Linux, /var/folders/... on macOS).
  const rawLine = `command = ${JSON.stringify(`"${expectedShim}" codex-workspace-hook 4000 PostToolUse`)}`;
  assert.ok(res.text.split('\n').includes(rawLine), `expected line ${rawLine} in:\n${res.text}`);
});

test('the box\'s legacy config migrates to exactly one shim-form group and notify, user content byte-preserved', () => {
  const home = TMP;
  const legacy = LEGACY_CODEX_HOME.replaceAll('/home/u', home);
  const res = toml.patchCodexConfig(legacy, 3456);
  assert.strictEqual(res.refused, undefined);
  const shimPath = path.join(home, '.memda', 'bin', 'ctm-hook-3456');
  assert.strictEqual(postToolUseCommand(res.text), `"${shimPath}" codex-workspace-hook 3456 PostToolUse`);
  assert.strictEqual((res.text.match(/^\[\[hooks\.PostToolUse\]\]$/gm) || []).length, 1, 'the legacy group is REPLACED, not duplicated');
  assert.strictEqual((res.text.match(/^\[\[hooks\.PostToolUse\.hooks\]\]$/gm) || []).length, 1);
  assert.strictEqual((res.text.match(/^notify = \[/gm) || []).length, 1);
  assert.ok(res.text.includes(`notify = [${JSON.stringify(shimPath)}, "codex-notify", "3456", "stop"]`));
  // User content survives byte-for-byte.
  for (const kept of [
    'model = "gpt-6.1-sol"',
    'model_reasoning_effort = "high"',
    '[mcp_servers."memda"]',
    `command = "${home}/.nvm/versions/node/v25.2.1/bin/node"`,
    `args = ["${home}/ws/project/memda/bin/memda-mcp-stdio.js"]`,
    'env_vars = ["CTM_SESSION_ID", "CODEX_THREAD_ID", "MEMDA_API_TOKEN"]',
    '[otel]',
    '[hooks.state]',
    `[hooks.state."${home}/.codex/config.toml:post_tool_use:0:0"]`,
    'trusted_hash = "sha256:3104630adbd7ec5d6cff4ef69c41220a3e2f09f32b636172a19a1e1158d1b939"',
    '[tui]',
    'screen_reader_detection_done = true',
    `[projects."${home}/ws/project"]`,
    'trust_level = "trusted"',
  ]) assert.ok(res.text.includes(kept), `kept: ${kept}\n${res.text}`);
  assert.ok(!res.text.includes('codex-workspace-hook.js'), 'the legacy script path is gone');
  assert.ok(!res.text.includes('codex-notify.js'), 'the legacy notify path is gone');
  assert.strictEqual(toml.patchCodexConfig(res.text, 3456).text, res.text, 'idempotent');
});

test('an installed config names no checkout path, and every resolved path is under the temp HOME', () => {
  // A dedicated home: the shared TMP/.codex/config.toml holds the refused fixture from an earlier test.
  const home = path.join(TMP, 'home-install');
  const orig = process.env.HOME;
  process.env.HOME = home;
  try {
    const file = path.join(home, '.codex', 'config.toml');
    installer.install('codex', 4000);
    const body = fs.readFileSync(file, 'utf8');
    const hookBinDir = path.resolve(__dirname, '..', 'bin');
    const resolved = { file: installer.planInstall('codex', 4000).filePath, shim: shim.hookShimPath(4000) };
    assert.ok(file.startsWith(TMP) && resolved.file.startsWith(TMP) && resolved.shim.startsWith(TMP), 'every resolved path is under the temp HOME');
    assert.ok(fs.existsSync(resolved.shim), 'install wrote the shim its config names');
    assert.ok(!body.includes(hookBinDir), `no HOOK_BIN_DIR substring in the config:\n${body}`);
    assert.ok(!body.includes(hookBinDir.replace(/\/bin$/, '')), 'no checkout directory either');
    assert.strictEqual(installer.hookStatus('codex', 4000).state, 'installed');
  } finally { process.env.HOME = orig; }
});

test('Codex\'s identity-hash formula (sha256 over the key-sorted, compact identity JSON)', () => {
  // The 0.166.0 trusted_hash is over a scrubbed checkout path; this literal is that same identity
  // JSON re-hashed for the scrubbed command (independent
  // recomputation -- sha256 of {"event_name":"post_tool_use","hooks":[{"async":false,"command":"…","timeout":600,"type":"command"}],"matcher":".*"}).
  const legacyCommand = 'node "/home/example-alice/ws/project/claude-task-manager/bin/codex-workspace-hook.js" 3456 PostToolUse';
  assert.strictEqual(identityHash(legacyCommand), 'sha256:2f9865e85bfa334139f9a4d32935cb7e7243a80acdaa2b15edaa52b5232e52d2');
});

test('the written command names only the shim, so its Codex identity hash is independent of HOOK_BIN_DIR', () => {
  // patchCodexConfig takes no checkout path at all: the command is a function of (home, port) only.
  // A checkout move therefore leaves the hashed text byte-identical; only the shim BODY changes
  // (hookShimState reports that as 'stale' — covered by a test in tests-integration).
  const shimPath = path.join(TMP, '.memda', 'bin', 'ctm-hook-4000');
  const command = postToolUseCommand(patch('').text);
  assert.strictEqual(command, `"${shimPath}" codex-workspace-hook 4000 PostToolUse`);
  assert.ok(!command.includes(path.resolve(__dirname, '..')), 'no checkout path in the hashed command');
  assert.strictEqual(identityHash(command), identityHash(postToolUseCommand(patch('model = "x"\n').text)), 'the hash depends on (home, port) only');
});

test('unpatchCodexConfig removes both the legacy and the shim group for its port, keeping other ports', () => {
  const home = TMP;
  const legacy = toml.patchCodexConfig(LEGACY_CODEX_HOME.replaceAll('/home/u', home), 3456).text;
  const multi = toml.patchCodexConfig(legacy, 4001).text;
  assert.ok(multi.includes('ctm-hook-4001'), 'a second port wrote its own group');
  const removed = toml.unpatchCodexConfig(multi, 3456);
  assert.ok(!removed.includes('ctm-hook-3456'), 'the shim group of the removed port is gone');
  assert.ok(!removed.includes('codex-workspace-hook.js'), 'so is its legacy group');
  assert.ok(removed.includes('ctm-hook-4001'), "another port's shim group survives");
  assert.ok(removed.includes(`[projects."${home}/ws/project"]`), 'user tables survive');
});

// ─── the Codex `UserPromptSubmit` memory group ─────────────────────────────────────
//
// The automatic-memory bridge needs its own Codex hook group, and this is the same patcher that
// already owns PostToolUse. Two invariants matter beyond "it writes the group":
//   * PostToolUse bytes must not change — Codex hashes them for hook trust, and the owner already
//     re-trusted that hook;
//   * ownership is the exact target+port+event command, never a filename or a comment, so a user
//     group (or another port's group) is never mistaken for ours.

/** Parse the TOML text back into CTM's `UserPromptSubmit` group: header line index, matcher and the
 *  child's key/value pairs (so the command is compared unescaped, exactly as Codex sees it). */
function userPromptSubmitGroup(text) {
  const lines = text.split('\n');
  const groupAt = lines.indexOf('[[hooks.UserPromptSubmit]]');
  const childAt = lines.indexOf('[[hooks.UserPromptSubmit.hooks]]');
  assert.ok(groupAt >= 0 && childAt >= 0, `no CTM UserPromptSubmit group in:\n${text}`);
  const child = {};
  for (let i = childAt + 1; i < lines.length && !lines[i].startsWith('['); i++) {
    const m = /^([A-Za-z_]+) = (.*)$/.exec(lines[i]);
    if (m) child[m[1]] = JSON.parse(m[2]);
  }
  return { groupAt, childAt, matcherLine: lines[groupAt + 1], child };
}

/** Every memory-bridge command in the text, unescaped (TOML stores the shim path quoted, so a raw
 *  substring test on the file text would have to re-escape it). */
function memoryHookCommands(text) {
  return [...text.matchAll(/^command = (.*)$/gm)]
    .map((m) => JSON.parse(m[1]))
    .filter((command) => command.includes('agent-memory-hook'));
}

test('patchCodexConfig writes exactly one CTM UserPromptSubmit group and leaves the PostToolUse bytes untouched', () => {
  const shimPath = path.join(TMP, '.memda', 'bin', 'ctm-hook-4000');
  const res = patch('');
  assert.strictEqual(res.refused, undefined);
  assert.strictEqual((res.text.match(/^\[\[hooks\.UserPromptSubmit\]\]$/gm) || []).length, 1, 'exactly one group');
  assert.strictEqual((res.text.match(/^\[\[hooks\.UserPromptSubmit\.hooks\]\]$/gm) || []).length, 1);
  const g = userPromptSubmitGroup(res.text);
  assert.strictEqual(g.matcherLine, 'matcher = ".*"');
  assert.deepStrictEqual(g.child, {
    type: 'command',
    command: `"${shimPath}" agent-memory-hook 4000 UserPromptSubmit`,
    timeout: MEMORY_TIMEOUT_S,
  });

  // PostToolUse is byte-identical to what CTM wrote before: same matcher, same command, and
  // deliberately NO `timeout` line. Codex hashes this group for hook trust, so any new byte here
  // would invalidate the owner's existing trust decision.
  const lines = res.text.split('\n');
  const postAt = lines.indexOf('[[hooks.PostToolUse]]');
  const postBlock = lines.slice(postAt, lines.indexOf('[[hooks.UserPromptSubmit]]', postAt)).join('\n').replace(/\n+$/, '');
  assert.strictEqual(postBlock, [
    '[[hooks.PostToolUse]]',
    'matcher = ".*"',
    '',
    '[[hooks.PostToolUse.hooks]]',
    'type = "command"',
    `command = ${JSON.stringify(`"${shimPath}" codex-workspace-hook 4000 PostToolUse`)}`,
  ].join('\n'));

  // A second install is byte-idempotent (the group is stripped by exact command and re-rendered).
  assert.strictEqual(toml.patchCodexConfig(res.text, 4000).text, res.text, 'idempotent');
});

test('the legacy box config gains the memory group once, and never fabricates a hooks.state trust entry', () => {
  const home = TMP;
  const legacy = LEGACY_CODEX_HOME.replaceAll('/home/u', home);
  const res = toml.patchCodexConfig(legacy, 3456);
  assert.strictEqual(res.refused, undefined);
  const shimPath = path.join(home, '.memda', 'bin', 'ctm-hook-3456');
  assert.strictEqual(userPromptSubmitGroup(res.text).child.command, `"${shimPath}" agent-memory-hook 3456 UserPromptSubmit`);
  assert.strictEqual((res.text.match(/^\[\[hooks\.UserPromptSubmit\]\]$/gm) || []).length, 1);
  // The user's Codex trust state is theirs: CTM reports the trust prompt, it never writes a hash.
  assert.ok(res.text.includes(`[hooks.state."${home}/.codex/config.toml:post_tool_use:0:0"]`), 'the user state table survives');
  assert.ok(!/user_prompt_submit/i.test(res.text), 'no fabricated trust entry for the new event');
  for (const kept of ['model = "gpt-6.1-sol"', '[mcp_servers."memda"]', '[otel]', `[projects."${home}/ws/project"]`]) {
    assert.ok(res.text.includes(kept), `kept: ${kept}`);
  }
  assert.strictEqual(toml.patchCodexConfig(res.text, 3456).text, res.text, 'idempotent over the migrated config');
});

test('user groups, comments and other ports survive patch and unpatch — ownership is the exact command', () => {
  const user = [
    '# my own prompt hooks',
    '[[hooks.UserPromptSubmit]]',
    'matcher = "mcp__.*"',
    '',
    '[[hooks.UserPromptSubmit.hooks]]',
    'type = "command"',
    'command = "/usr/local/bin/my-check"',
    'timeout = 20',
    '',
    '[[hooks.UserPromptSubmit]]',
    'matcher = ".*"',
    '',
    '[[hooks.UserPromptSubmit.hooks]]',
    'type = "command"',
    // Names a shim and our bin, but for a DIFFERENT port and a different event: not ours to touch.
    `command = ${JSON.stringify(`"${path.join(TMP, '.memda', 'bin', 'ctm-hook-9999')}" agent-memory-hook 9999 UserPromptSubmit`)}`,
    'timeout = 7',
    '',
  ].join('\n');
  const one = toml.patchCodexConfig(user, 4000).text;
  assert.ok(one.includes('# my own prompt hooks'), 'the user comment survives');
  assert.ok(one.includes('matcher = "mcp__.*"'), 'the user matcher survives');
  assert.strictEqual((one.match(/^\[\[hooks\.UserPromptSubmit\]\]$/gm) || []).length, 3, 'two user groups + ours');
  assert.strictEqual(toml.patchCodexConfig(one, 4000).text, one, 'idempotent over a mixed config');

  const multi = toml.patchCodexConfig(one, 4001).text;
  assert.ok(memoryHookCommands(multi).includes(`"${path.join(TMP, '.memda', 'bin', 'ctm-hook-4001')}" agent-memory-hook 4001 UserPromptSubmit`), multi);
  const removed = toml.unpatchCodexConfig(multi, 4000);
  assert.ok(!removed.includes('ctm-hook-4000'), 'our port is gone from both events');
  assert.ok(!removed.includes('codex-workspace-hook 4000 PostToolUse'), 'including the workspace hook');
  assert.ok(removed.includes('ctm-hook-4001'), "another port's groups survive");
  assert.ok(removed.includes('ctm-hook-9999'), "a look-alike user group from another port survives");
  assert.ok(removed.includes('/usr/local/bin/my-check'), 'a plain user hook survives');
  assert.ok(removed.includes('# my own prompt hooks'), 'and its comment does');
  assert.strictEqual((removed.match(/^\[\[hooks\.UserPromptSubmit\]\]$/gm) || []).length, 3, 'the two user groups plus the surviving 4001 group');
  // …and unpatching the other port leaves the user's config exactly as the user wrote it.
  const cleaned = toml.unpatchCodexConfig(removed, 4001);
  assert.deepStrictEqual(memoryHookCommands(cleaned), [`"${path.join(TMP, '.memda', 'bin', 'ctm-hook-9999')}" agent-memory-hook 9999 UserPromptSubmit`], 'only the user look-alike is left');
  assert.strictEqual((cleaned.match(/^\[\[hooks\.UserPromptSubmit\]\]$/gm) || []).length, 2);
  assert.ok(cleaned.includes('/usr/local/bin/my-check') && cleaned.includes('ctm-hook-9999'));
});

test('unsupported inline / non-array hook shapes refuse the whole patch instead of rewriting the config', () => {
  for (const [input, reason] of [
    ['hooks.UserPromptSubmit = []\nmodel = "x"\n', 'hooks-inline-shape'],
    ['hooks = { UserPromptSubmit = [] }\nmodel = "x"\n', 'hooks-inline-shape'],
    ['[hooks.UserPromptSubmit]\nmatcher = ".*"\n', 'hooks-table-shape'],
    ['[hooks]\nUserPromptSubmit = []\n', 'hooks-inline-shape'],
  ]) {
    const res = patch(input);
    assert.strictEqual(res.refused, reason, input);
    assert.strictEqual(res.changed, false, input);
    assert.strictEqual(res.text, input, `${input}: text is returned untouched`);
  }
});

// ─── installation identity — a refresh never moves a positional trust key ─────────────────
// Codex addresses a
// hook trust entry by POSITION (`source:event:group:child`, vendor hooks/src/lib.rs:125), so a
// refresh must edit CTM's own target where it already is. The old remove-then-append form turned
// `[ctm, user]` into `[user, ctm]`, pointing the owner's saved trust at the other definition.
// These assertions compare the parsed group/child INDEX MAP, so a reorder cannot pass.

/** The `[[hooks.<event>]]` groups in file order: group-level keys plus in-order children. */
/** Test-side reader for one `key = value [# comment]` line: quote-aware, comment-tolerant. */
function lineValue(line) {
  const body = line.slice(line.indexOf('=') + 1);
  let cut = body.length;
  let quote = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote) {
      if (quote === '"' && ch === '\\') i += 1;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#') { cut = i; break; }
  }
  const text = body.slice(0, cut).trim();
  if (text.startsWith('"') && text.endsWith('"') && text.length > 1) {
    try { return JSON.parse(text); } catch { /* fall through: not a basic string */ }
  }
  if (text.length > 1 && text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1);
  const num = Number(text);
  return text !== '' && !Number.isNaN(num) ? num : text;
}

function codexEventGroups(text, event) {
  const scan = toml.scanTomlStatements(text);
  const value = (s) => lineValue(scan.lines.slice(s.start, s.end + 1).join('\n'));
  const groups = [];
  let group = null;
  let child = null;
  for (const s of scan.statements) {
    if (s.kind === 'header') {
      if (s.header.isArray && s.table === `hooks.${event}`) { group = { keys: {}, children: [], line: s.start }; groups.push(group); child = null; }
      else if (s.header.isArray && s.table === `hooks.${event}.hooks`) { child = {}; if (group) group.children.push(child); }
      else { group = null; child = null; }
      continue;
    }
    if (s.kind !== 'key' || !group) continue;
    if (child && s.table === `hooks.${event}.hooks`) child[s.key] = value(s);
    else if (!child && s.table === `hooks.${event}`) group.keys[s.key] = value(s);
  }
  return groups;
}

/** Codex's positional trust map for <event>: `hooks.<event>:<group>:<child>` → the parsed command. */
function trustKeyMap(text, event) {
  const map = {};
  codexEventGroups(text, event).forEach((g, gi) => g.children.forEach((c, ci) => {
    map[`hooks.${event}:${gi}:${ci}`] = c.command;
  }));
  return map;
}

const CTM_SHIM = (port) => shim.hookShimPath(port, { homeDir: TMP });
const SHIM_WORKSPACE_CMD = (port) => `"${CTM_SHIM(port)}" codex-workspace-hook ${port} PostToolUse`;
const SHIM_MEMORY_CMD = (port) => `"${CTM_SHIM(port)}" agent-memory-hook ${port} UserPromptSubmit`;
const SHIM_LEAD_WORK_CMD = (port) => `"${CTM_SHIM(port)}" codex-lead-work-hook ${port} PreToolUse`;
// The before-edit seam is written only while a configured
// plugin contributes, and it runs the generic bin. The fixture contribution stands in for that
// plugin — the retired `repo-scope-hook` bin is only ever RECOGNIZED now, never written.
const FIXTURE_CONTRIBUTIONS = [{ pluginId: 'fixture-deny-edits', dir: '/fixture', module: '/fixture/hooks/pre-tool-use.js', matcher: 'Write|Edit' }];
const PLUGIN_OPTS = { contributions: FIXTURE_CONTRIBUTIONS };
const SHIM_PLUGIN_CMD = (port) => `"${CTM_SHIM(port)}" plugin-hook ${port} PreToolUse`;
const LEGACY_WORKSPACE_CMD = (port) => `node "/x/claude-task-manager/bin/codex-workspace-hook.js" ${port} PostToolUse`;

/** One CTM-style hook group, as TOML lines. */
function hookGroupLines(event, command, matcher = '.*') {
  return [
    `[[hooks.${event}]]`,
    `matcher = ${JSON.stringify(matcher)}`,
    '',
    `[[hooks.${event}.hooks]]`,
    'type = "command"',
    `command = ${JSON.stringify(command)}`,
  ];
}
const tomlBlock = (lines) => lines.join('\n') + '\n';

test('a refresh keeps CTM first and the user group second (the production reorder regression)', () => {
  const input = tomlBlock([
    ...hookGroupLines('PostToolUse', LEGACY_WORKSPACE_CMD(4000)),
    '',
    ...hookGroupLines('PostToolUse', '/usr/local/bin/user-check'),
  ]);
  const before = trustKeyMap(input, 'PostToolUse');
  const res = patch(input);
  assert.strictEqual(res.refused, undefined);
  assert.strictEqual(res.changed, true);
  const after = trustKeyMap(res.text, 'PostToolUse');
  assert.deepStrictEqual(Object.keys(after), Object.keys(before), 'every positional key survives');
  assert.strictEqual(after['hooks.PostToolUse:0:0'], SHIM_WORKSPACE_CMD(4000), 'CTM is still group 0, migrated in place');
  assert.strictEqual(after['hooks.PostToolUse:1:0'], '/usr/local/bin/user-check', "the user's group 1 still holds its own command");
  assert.ok(!res.text.includes('codex-workspace-hook.js'), 'the legacy script path is gone');
});

test('user-before-CTM and a user group after it both keep their indexes', () => {
  const input = tomlBlock([
    ...hookGroupLines('PostToolUse', '/usr/local/bin/user-first'),
    '',
    ...hookGroupLines('PostToolUse', LEGACY_WORKSPACE_CMD(4000)),
    '',
    ...hookGroupLines('PostToolUse', '/usr/local/bin/user-last'),
  ]);
  const before = trustKeyMap(input, 'PostToolUse');
  const res = patch(input);
  assert.strictEqual(res.refused, undefined);
  const after = trustKeyMap(res.text, 'PostToolUse');
  assert.deepStrictEqual(Object.keys(after), ['hooks.PostToolUse:0:0', 'hooks.PostToolUse:1:0', 'hooks.PostToolUse:2:0']);
  assert.strictEqual(after['hooks.PostToolUse:0:0'], before['hooks.PostToolUse:0:0']);
  assert.strictEqual(after['hooks.PostToolUse:1:0'], SHIM_WORKSPACE_CMD(4000));
  assert.strictEqual(after['hooks.PostToolUse:2:0'], before['hooks.PostToolUse:2:0']);
  assert.strictEqual(toml.patchCodexConfig(res.text, 4000).text, res.text, 'idempotent');
});

test('alternating ports and both events keep every group where it is and stay idempotent', () => {
  const commands = (text, event) => codexEventGroups(text, event).map((g) => g.children[0].command);
  let text = patch('model = "x"\n').text;
  text = toml.patchCodexConfig(text, 4001).text;
  const snapshot = { pt: commands(text, 'PostToolUse'), up: commands(text, 'UserPromptSubmit') };
  assert.deepStrictEqual(snapshot.pt, [SHIM_WORKSPACE_CMD(4000), SHIM_WORKSPACE_CMD(4001)]);
  assert.deepStrictEqual(snapshot.up, [SHIM_MEMORY_CMD(4000), SHIM_MEMORY_CMD(4001)]);
  for (const port of [4000, 4001, 4000, 4001]) {
    text = toml.patchCodexConfig(text, port).text;
    assert.deepStrictEqual(commands(text, 'PostToolUse'), snapshot.pt, `port ${port}: PostToolUse group order unchanged`);
    assert.deepStrictEqual(commands(text, 'UserPromptSubmit'), snapshot.up, `port ${port}: memory group order unchanged`);
  }
  assert.strictEqual(toml.patchCodexConfig(text, 4001).text, text, 'a repeat install of the last port is byte-identical');
});

test('comments and a literal-string user command survive, and no group moves', () => {
  const input = [
    '# CTM workspace status hook',
    '# (owner note: this one is CTM-owned)',
    ...hookGroupLines('PostToolUse', LEGACY_WORKSPACE_CMD(4000)),
    '',
    '# an unrelated user group',
    '[[hooks.PostToolUse]]',
    'matcher = "Bash"',
    '',
    '[[hooks.PostToolUse.hooks]]',
    'type = "command"',
    "command = '/usr/local/bin/literal-check'",
    '',
  ].join('\n');
  const res = patch(input);
  assert.strictEqual(res.refused, undefined);
  const groups = codexEventGroups(res.text, 'PostToolUse');
  assert.strictEqual(groups.length, 2);
  assert.strictEqual(groups[0].children[0].command, SHIM_WORKSPACE_CMD(4000));
  assert.strictEqual(groups[1].children[0].command, '/usr/local/bin/literal-check', 'the literal-string sibling is untouched');
  assert.strictEqual(groups[1].keys.matcher, 'Bash');
  assert.ok(res.text.includes('# CTM workspace status hook\n# (owner note: this one is CTM-owned)'), 'the comments above the group survive verbatim');
  assert.ok(res.text.includes('# an unrelated user group'), 'and so does the one below it');
  assert.strictEqual(toml.patchCodexConfig(res.text, 4000).text, res.text, 'idempotent');
});

test('a group shared with a user child keeps child order, and only owned fields change', () => {
  const input = tomlBlock([
    '[[hooks.PostToolUse]]',
    'matcher = ".*"',
    '',
    '[[hooks.PostToolUse.hooks]]',
    'type = "command"',
    "command = '/usr/local/bin/shared-user-check'",
    'timeout = 20',
    '',
    '[[hooks.PostToolUse.hooks]]',
    'type = "command"',
    `command = ${JSON.stringify(LEGACY_WORKSPACE_CMD(4000))}`,
  ]);
  const res = patch(input);
  assert.strictEqual(res.refused, undefined);
  const groups = codexEventGroups(res.text, 'PostToolUse');
  assert.strictEqual(groups.length, 1, 'no second CTM group is appended');
  assert.deepStrictEqual(groups[0].children.map((c) => c.command), ['/usr/local/bin/shared-user-check', SHIM_WORKSPACE_CMD(4000)], 'child order kept, own command migrated in place');
  assert.strictEqual(groups[0].children[0].timeout, 20, "the user child's timeout is not touched");
  assert.strictEqual(groups[0].keys.matcher, '.*', 'group metadata stays as the user wrote it');
  assert.ok(!/\[\[hooks\.PostToolUse\.hooks\]\]\ntype = "command"\ncommand = [^\n]*\ntimeout = 600/.test(res.text), 'no explicit PostToolUse timeout is introduced');
  assert.strictEqual(toml.patchCodexConfig(res.text, 4000).text, res.text, 'idempotent');
});

test("the memory entry's owned timeout is corrected in place, with no second group", () => {
  const input = tomlBlock([
    '[[hooks.UserPromptSubmit]]',
    'matcher = ".*"',
    '',
    '[[hooks.UserPromptSubmit.hooks]]',
    'type = "command"',
    `command = ${JSON.stringify(SHIM_MEMORY_CMD(4000))}`,
    'timeout = 7',
  ]);
  const res = patch(input);
  assert.strictEqual(res.refused, undefined);
  const groups = codexEventGroups(res.text, 'UserPromptSubmit');
  assert.strictEqual(groups.length, 1);
  assert.strictEqual(groups[0].children[0].command, SHIM_MEMORY_CMD(4000));
  assert.strictEqual(groups[0].children[0].timeout, MEMORY_TIMEOUT_S, 'the owned timeout is the one CTM writes');
  assert.strictEqual(toml.patchCodexConfig(res.text, 4000).text, res.text, 'idempotent');
});

test('the legacy checkout command migrates in its own position; user tables and trust state are byte-identical', () => {
  const home = TMP;
  const legacy = LEGACY_CODEX_HOME.replaceAll('/home/u', home);
  const legacyCmd = `node ${JSON.stringify(path.join(home, 'ws', 'tools', 'claude-task-manager', 'bin', 'codex-workspace-hook.js'))} 3456 PostToolUse`;
  const before = trustKeyMap(legacy, 'PostToolUse');
  assert.strictEqual(before['hooks.PostToolUse:0:0'], legacyCmd, 'fixture: the legacy command is CTM-owned');
  const res = toml.patchCodexConfig(legacy, 3456);
  assert.strictEqual(res.refused, undefined);
  const after = trustKeyMap(res.text, 'PostToolUse');
  assert.deepStrictEqual(Object.keys(after), Object.keys(before), 'the CTM group keeps group index 0');
  assert.strictEqual(after['hooks.PostToolUse:0:0'], SHIM_WORKSPACE_CMD(3456));
  const headers = (t) => toml.scanTomlStatements(t).statements.filter((s) => s.kind === 'header').map((s) => s.header.segments.join('.'));
  const beforeHeaders = headers(legacy);
  const afterHeaders = headers(res.text);
  assert.deepStrictEqual(afterHeaders.slice(0, beforeHeaders.length), beforeHeaders, 'no pre-existing table moved or was dropped');
  assert.deepStrictEqual(afterHeaders.slice(beforeHeaders.length), [
    'hooks.UserPromptSubmit', 'hooks.UserPromptSubmit.hooks',
    'hooks.PreToolUse', 'hooks.PreToolUse.hooks',
  ], 'CTM\'s groups are appended after every existing table (with no contributing plugin, PreToolUse carries only the lead-work group)');
  // Exactly CTM's two owned lines differ (its notify line and its command); the rest of the
  // pre-existing file, up to the appended group, is byte-identical.
  const head = res.text.slice(0, res.text.indexOf('[[hooks.UserPromptSubmit]]'));
  const legacyLines = legacy.split('\n');
  const diffs = legacyLines.map((l, i) => (head.split('\n')[i] === l ? null : i)).filter((i) => i !== null);
  assert.ok(legacyLines[0].startsWith('notify = ['), 'fixture: line 0 is the legacy notify');
  assert.deepStrictEqual(
    diffs,
    [0, legacyLines.findIndex((l) => l.includes('codex-workspace-hook.js'))],
    'only CTM\'s own notify and command lines changed',
  );
  for (const kept of [
    '[hooks.state]',
    `[hooks.state."${home}/.codex/config.toml:post_tool_use:0:0"]`,
    'trusted_hash = "sha256:3104630adbd7ec5d6cff4ef69c41220a3e2f09f32b636172a19a1e1158d1b939"',
  ]) assert.ok(res.text.includes(kept), `trust state kept: ${kept}`);
  assert.ok(!/user_prompt_submit/i.test(res.text), 'no trust entry is fabricated for the new event');
  assert.strictEqual(toml.patchCodexConfig(res.text, 3456).text, res.text, 'idempotent');
});

/** CTM's `[[hooks.PostToolUse]]` group verbatim: its own headers plus the child entry, up to the
 *  next unrelated table (the memory group or [otel]). Covers the command/type lines too, so this
 *  byte assertion cannot silently degenerate to the group header alone. */
function postToolUseBlock(text) {
  const lines = text.split('\n');
  const at = lines.indexOf('[[hooks.PostToolUse]]');
  assert.ok(at >= 0, `no PostToolUse group in:\n${text}`);
  const own = ['[[hooks.PostToolUse]]', '[[hooks.PostToolUse.hooks]]'];
  let end = at + 1;
  while (end < lines.length && !(lines[end].startsWith('[') && !own.includes(lines[end]))) end += 1;
  return lines.slice(at, end).join('\n').replace(/\n+$/, '');
}

test('adding the memory event leaves every PostToolUse byte alone', () => {
  const postOnly = tomlBlock(['model = "x"', '', ...hookGroupLines('PostToolUse', SHIM_WORKSPACE_CMD(4000))]);
  const blockBefore = postToolUseBlock(postOnly);
  const res = patch(postOnly);
  assert.strictEqual(res.refused, undefined);
  const blockAfter = postToolUseBlock(res.text);
  assert.strictEqual(blockAfter, blockBefore, 'the PostToolUse block is byte-identical');
  assert.ok(blockAfter.includes('[[hooks.PostToolUse.hooks]]'), 'the compared block really covers the child entry');
  assert.ok(blockAfter.includes('type = "command"') && blockAfter.includes('command = '), '…including its type and command lines');
  assert.ok(!/timeout/.test(blockAfter), "PostToolUse keeps Codex's implicit timeout");
  assert.strictEqual(trustKeyMap(res.text, 'PostToolUse')['hooks.PostToolUse:0:0'], SHIM_WORKSPACE_CMD(4000));
  assert.strictEqual(codexEventGroups(res.text, 'UserPromptSubmit')[0].children[0].timeout, MEMORY_TIMEOUT_S);
});

test('a duplicated owned target refuses the whole patch, unchanged and unwritten', () => {
  const dup = tomlBlock([
    ...hookGroupLines('PostToolUse', SHIM_WORKSPACE_CMD(4000)),
    '',
    ...hookGroupLines('PostToolUse', SHIM_WORKSPACE_CMD(4000)),
  ]);
  const res = patch(dup);
  assert.strictEqual(res.refused, 'hooks-owned-ambiguous');
  assert.strictEqual(res.changed, false);
  assert.strictEqual(res.text, dup, 'the entire input is returned untouched');

  const home = path.join(TMP, 'home-ambiguous');
  const orig = process.env.HOME;
  process.env.HOME = home;
  try {
    const file = path.join(home, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, dup);
    const warn = console.warn;
    const warned = [];
    console.warn = (m) => warned.push(String(m));
    let plan;
    try { plan = installer.planInstall('codex', 4000); } finally { console.warn = warn; }
    assert.strictEqual(plan.refused, 'hooks-owned-ambiguous');
    assert.strictEqual(plan.willWrite, false);
    assert.ok(warned.some((m) => /refused \(hooks-owned-ambiguous\)/.test(m)), 'the refusal is reported');
    const result = installer.applyPlan(plan);
    assert.strictEqual(result.written, false);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), dup, 'the config is not written');
    assert.strictEqual(fs.existsSync(`${file}.ctm-bak`), false, 'and no backup is created');
  } finally { process.env.HOME = orig; }
});

test('a nested owned command, and a shared group with a foreign matcher, both refuse untouched', () => {
  const nested = tomlBlock([
    '[[hooks.PostToolUse]]', 'matcher = ".*"', '',
    '[[hooks.PostToolUse.hooks]]', 'type = "command"', 'command = "/usr/local/bin/user-check"', '',
    '[[hooks.PostToolUse.hooks.nested]]', 'type = "command"', `command = ${JSON.stringify(SHIM_WORKSPACE_CMD(4000))}`,
  ]);
  const sharedMatcher = tomlBlock([
    '[[hooks.PostToolUse]]', 'matcher = "Bash"', '',
    '[[hooks.PostToolUse.hooks]]', 'type = "command"', 'command = "/usr/local/bin/user-check"', '',
    '[[hooks.PostToolUse.hooks]]', 'type = "command"', `command = ${JSON.stringify(SHIM_WORKSPACE_CMD(4000))}`,
  ]);
  for (const input of [nested, sharedMatcher]) {
    const res = patch(input);
    assert.strictEqual(res.refused, 'hooks-owned-ambiguous', input);
    assert.strictEqual(res.changed, false);
    assert.strictEqual(res.text, input);
  }
});

test('a refusal in the memory event cannot partially migrate PostToolUse', () => {
  const input = tomlBlock([
    ...hookGroupLines('PostToolUse', LEGACY_WORKSPACE_CMD(4000)),
    '',
    ...hookGroupLines('UserPromptSubmit', SHIM_MEMORY_CMD(4000)),
    '',
    ...hookGroupLines('UserPromptSubmit', SHIM_MEMORY_CMD(4000)),
  ]);
  const res = patch(input);
  assert.strictEqual(res.refused, 'hooks-owned-ambiguous');
  assert.strictEqual(res.changed, false);
  assert.strictEqual(res.text, input);
  assert.ok(res.text.includes('codex-workspace-hook.js'), 'the legacy PostToolUse command was NOT migrated');
});

test('an owned entry missing the canonical group/child fields is completed in place, never duplicated', () => {
  const input = tomlBlock([
    '[[hooks.PostToolUse]]',
    '',
    '[[hooks.PostToolUse.hooks]]',
    `command = ${JSON.stringify(LEGACY_WORKSPACE_CMD(4000))}`,
  ]);
  const res = patch(input);
  assert.strictEqual(res.refused, undefined);
  const groups = codexEventGroups(res.text, 'PostToolUse');
  assert.strictEqual(groups.length, 1, 'the owned group is completed, not re-declared');
  assert.strictEqual(groups[0].keys.matcher, '.*', 'the desired PostToolUse matcher is written once');
  assert.strictEqual(groups[0].children[0].type, 'command');
  assert.strictEqual(groups[0].children[0].command, SHIM_WORKSPACE_CMD(4000));
  assert.ok(!groups[0].children[0].timeout, "PostToolUse keeps Codex's implicit timeout");
  assert.strictEqual(toml.patchCodexConfig(res.text, 4000).text, res.text, 'idempotent');
});

// ─── comment-aware value reading, nested/typed ownership refusals ────────────
// Probe findings: an inline comment hid CTM's command (ownership
// lost → duplicate group appended), a nested sub-table beside a normal owned child was not refused,
// and an explicit non-`command` type was silently converted to `command`. Each case asserts the
// parsed index map and the exact returned text, not just `changed`.

const basicString = (text) => JSON.stringify(text);
const literalString = (text) => `'${text}'`;

test('a CTM command with an inline comment is still owned — migrated in place, comment kept', () => {
  for (const raw of [basicString(LEGACY_WORKSPACE_CMD(4000)), literalString(LEGACY_WORKSPACE_CMD(4000))]) {
    const input = tomlBlock([
      '[[hooks.PostToolUse]]',
      'matcher = ".*"',
      '',
      '[[hooks.PostToolUse.hooks]]',
      'type = "command"',
      `command = ${raw}  # ctm-owned`,
    ]);
    const res = patch(input);
    assert.strictEqual(res.refused, undefined, raw);
    const groups = codexEventGroups(res.text, 'PostToolUse');
    assert.strictEqual(groups.length, 1, `no duplicate group is appended for ${raw}`);
    assert.strictEqual(groups[0].children[0].command, SHIM_WORKSPACE_CMD(4000), raw);
    assert.ok(
      res.text.split('\n').includes(`command = ${JSON.stringify(SHIM_WORKSPACE_CMD(4000))}  # ctm-owned`),
      `the comment suffix survives the in-place migration:\n${res.text}`,
    );
    assert.strictEqual(toml.patchCodexConfig(res.text, 4000).text, res.text, 'idempotent');
  }
});

test('a `#` inside a quoted value is data, never a comment', () => {
  const input = tomlBlock([
    '[[hooks.PostToolUse]]',
    'matcher = ".* # not a comment"',
    '',
    '[[hooks.PostToolUse.hooks]]',
    'type = "command"',
    'command = "/usr/local/bin/hash#check"',
    '',
    ...hookGroupLines('PostToolUse', LEGACY_WORKSPACE_CMD(4000)),
  ]);
  const res = patch(input);
  assert.strictEqual(res.refused, undefined);
  const groups = codexEventGroups(res.text, 'PostToolUse');
  assert.strictEqual(groups.length, 2, 'one user group plus CTM, no duplicate');
  assert.strictEqual(groups[0].keys.matcher, '.* # not a comment');
  assert.strictEqual(groups[0].children[0].command, '/usr/local/bin/hash#check');
  assert.strictEqual(groups[1].children[0].command, SHIM_WORKSPACE_CMD(4000), 'CTM stayed group 1');
});

test('correctly valued matcher/type/timeout with inline comments stay byte-identical', () => {
  const input = tomlBlock([
    '[[hooks.UserPromptSubmit]]',
    'matcher = ".*" # ctm group',
    '',
    '[[hooks.UserPromptSubmit.hooks]]',
    'type = "command" # ctm child',
    `command = ${JSON.stringify(SHIM_MEMORY_CMD(4000))}`,
    `timeout = ${MEMORY_TIMEOUT_S} # ctm budget`,
  ]);
  const res = patch(input);
  assert.strictEqual(res.refused, undefined);
  for (const kept of ['matcher = ".*" # ctm group', 'type = "command" # ctm child', `timeout = ${MEMORY_TIMEOUT_S} # ctm budget`]) {
    assert.ok(res.text.includes(kept), `kept verbatim: ${kept}\n${res.text}`);
  }
  const groups = codexEventGroups(res.text, 'UserPromptSubmit');
  assert.strictEqual(groups.length, 1, 'no duplicate memory group');
  assert.strictEqual(groups[0].children[0].timeout, MEMORY_TIMEOUT_S);
  assert.strictEqual(toml.patchCodexConfig(res.text, 4000).text, res.text, 'idempotent');
});

test('an unreadable command value refuses instead of appending a duplicate', () => {
  const input = [
    '[[hooks.PostToolUse]]',
    'matcher = ".*"',
    '',
    '[[hooks.PostToolUse.hooks]]',
    'type = "command"',
    'command = """',
    LEGACY_WORKSPACE_CMD(4000),
    '"""',
    '',
  ].join('\n');
  const res = patch(input);
  assert.strictEqual(res.refused, 'hooks-owned-ambiguous');
  assert.strictEqual(res.changed, false);
  assert.strictEqual(res.text, input, 'nothing is rewritten and no duplicate group is appended');
});

test('an owned child beside an unknown nested sub-table refuses the whole patch', () => {
  const input = tomlBlock([
    '[[hooks.PostToolUse]]',
    'matcher = ".*"',
    '',
    '[[hooks.PostToolUse.hooks]]',
    'type = "command"',
    `command = ${JSON.stringify(SHIM_WORKSPACE_CMD(4000))}`,
    '',
    '[[hooks.PostToolUse.metadata]]',
    'note = "user metadata"',
  ]);
  const res = patch(input);
  assert.strictEqual(res.refused, 'hooks-owned-ambiguous');
  assert.strictEqual(res.changed, false);
  assert.strictEqual(res.text, input);
});

const LEGACY_MEMORY_CMD = (port) => `node "/x/agent-memory-hook.js" ${port} UserPromptSubmit`;

test('a nested owned group refuses BOTH events atomically — the legacy memory command is not migrated', () => {
  const input = tomlBlock([
    '[[hooks.PostToolUse]]',
    'matcher = ".*"',
    '',
    '[[hooks.PostToolUse.hooks]]',
    'type = "command"',
    `command = ${JSON.stringify(SHIM_WORKSPACE_CMD(4000))}`,
    '',
    '[[hooks.PostToolUse.metadata]]',
    'note = "user metadata"',
    '',
    '[[hooks.UserPromptSubmit]]',
    'matcher = ".*"',
    '',
    '[[hooks.UserPromptSubmit.hooks]]',
    'type = "command"',
    `command = ${JSON.stringify(LEGACY_MEMORY_CMD(4000))}`,
  ]);
  const res = patch(input);
  assert.strictEqual(res.refused, 'hooks-owned-ambiguous');
  assert.strictEqual(res.changed, false);
  assert.strictEqual(res.text, input, 'neither event is edited');
  assert.ok(res.text.includes(JSON.stringify(LEGACY_MEMORY_CMD(4000))), 'the legacy memory command was not migrated in place');
});

test('an explicit non-command type on a CTM-shaped command is refused, never converted', () => {
  const input = tomlBlock([
    '[[hooks.PostToolUse]]',
    'matcher = ".*"',
    '',
    '[[hooks.PostToolUse.hooks]]',
    'type = "prompt"',
    `command = ${JSON.stringify(SHIM_WORKSPACE_CMD(4000))}`,
  ]);
  const res = patch(input);
  assert.strictEqual(res.refused, 'hooks-owned-ambiguous');
  assert.strictEqual(res.changed, false);
  assert.strictEqual(res.text, input, 'the type is not silently converted to command');
});

// ─── a numeric `timeout` is read as a NUMBER ───────────────────────────────
// A Codex hook entry's `timeout` is a TOML integer, but the patcher only resolved quoted scalars, so
// an already-correct `timeout = 10` read as "unreadable" and every refresh rewrote the line,
// normalizing whatever spacing the owner had (`timeout<TAB>=<TAB>10   # note` became `timeout = 10   # note`).
// Reading the value as a TOML integer keeps a correct timeout's whole raw line byte-identical while
// still correcting a wrong number in place, comment and spacing suffix included, and a second call
// stays byte-identical. `+10` is the same integer; `0_10` is NOT a TOML integer (leading zero), so it
// is never read as 10 and left alone — CTM does not bless a value TOML does not define.
test('an already-correct numeric timeout keeps its raw line; a wrong number is corrected in place', () => {
  const cases = [
    [`timeout\t=\t${MEMORY_TIMEOUT_S}   # preserve formatting`, `timeout\t=\t${MEMORY_TIMEOUT_S}   # preserve formatting`],
    [`timeout = +${MEMORY_TIMEOUT_S}   # signed`, `timeout = +${MEMORY_TIMEOUT_S}   # signed`],
    ['timeout = 7   # ctm budget', `timeout = ${MEMORY_TIMEOUT_S}   # ctm budget`],
    ['timeout = 0_5   # invalid toml', `timeout = ${MEMORY_TIMEOUT_S}   # invalid toml`],
  ];
  for (const [raw, want] of cases) {
    const input = tomlBlock([
      '[[hooks.UserPromptSubmit]]',
      'matcher = ".*"',
      '',
      '[[hooks.UserPromptSubmit.hooks]]',
      'type = "command"',
      `command = ${JSON.stringify(SHIM_MEMORY_CMD(4000))}`,
      raw,
    ]);
    const res = patch(input);
    assert.strictEqual(res.refused, undefined, raw);
    const lines = res.text.split('\n');
    assert.ok(lines.includes(want), `expected the line ${JSON.stringify(want)}, got:\n${res.text}`);
    if (want !== raw) assert.ok(!lines.includes(raw), `the old value is gone:\n${res.text}`);
    const groups = codexEventGroups(res.text, 'UserPromptSubmit');
    assert.strictEqual(groups.length, 1, `no second group for ${raw}`);
    assert.strictEqual(groups[0].children[0].timeout, MEMORY_TIMEOUT_S, `the timeout reads back as the number ${MEMORY_TIMEOUT_S}: ${raw}`);
    assert.strictEqual(toml.patchCodexConfig(res.text, 4000).text, res.text, `idempotent: ${raw}`);
  }
});

// ─── the Codex PreToolUse lead-work hook ─────────────────────────────────
// Codex's
// native PreToolUse event carries "no" for a lead-work call CTM refuses, and CTM installs it as a
// THIRD group. The two groups Codex has already hashed for hook trust must not move a byte, so the
// new group is appended LAST and every existing line is copied through verbatim.

/** The PreToolUse command the patcher wrote, parsed back out of the TOML text. */
function preToolUseCommand(text) {
  const line = text.split('\n').find((l) => l.startsWith('command = ') && l.includes('codex-lead-work-hook'));
  assert.ok(line, `no CTM PreToolUse command in:\n${text}`);
  return JSON.parse(line.slice('command = '.length));
}

/** Every CTM-owned PreToolUse command the patcher wrote, in file order (the lead-work hook, then the
 *  generic before-edit seam while a plugin contributes, then the retired repo-scope bin if present). */
function preToolUseCommands(text) {
  return text.split('\n')
    .filter((l) => l.startsWith('command = ') && /(?:codex-lead-work-hook|plugin-hook|repo-scope-hook) \d+ PreToolUse"?$/.test(l))
    .map((l) => JSON.parse(l.slice('command = '.length)));
}

/** The lines from one group header up to the next `to` header — the group's exact bytes. */
function groupSegment(text, from, to) {
  const lines = text.split('\n');
  const at = lines.indexOf(from);
  assert.ok(at >= 0, `no ${from} in:\n${text}`);
  const end = lines.indexOf(to, at + 1);
  assert.ok(end > at, `no ${to} after ${from} in:\n${text}`);
  return lines.slice(at, end).join('\n').replace(/\n+$/, '');
}

test('a fresh install writes the CTM-owned PreToolUse groups, and the two existing groups stay byte-identical', () => {
  const shimPath = shim.hookShimPath(4000);
  const res = patch('', PLUGIN_OPTS);
  assert.strictEqual(res.refused, undefined);
  // PreToolUse carries TWO CTM-owned groups — the lead-work
  // deny, then the generic before-edit seam, written while the fixture plugin contributes.
  assert.deepStrictEqual(preToolUseCommands(res.text), [
    `"${shimPath}" codex-lead-work-hook 4000 PreToolUse`,
    `"${shimPath}" plugin-hook 4000 PreToolUse`,
  ], 'exactly the CTM-owned PreToolUse groups, in order');
  assert.strictEqual((res.text.match(/^\[\[hooks\.PreToolUse\]\]$/gm) || []).length, 2, 'exactly CTM\'s two groups');
  assert.strictEqual((res.text.match(/^\[\[hooks\.PreToolUse\.hooks\]\]$/gm) || []).length, 2);
  assert.strictEqual(preToolUseCommand(res.text), `"${shimPath}" codex-lead-work-hook 4000 PreToolUse`);
  // Ordering: the new groups are appended LAST, after both groups Codex already trusts.
  const headers = (t) => [...t.matchAll(/^\[\[hooks\.([A-Za-z]+)(?:\.hooks)?\]\]$/gm)].map((m) => m[0]);
  assert.deepStrictEqual(headers(res.text), [
    '[[hooks.PostToolUse]]', '[[hooks.PostToolUse.hooks]]',
    '[[hooks.UserPromptSubmit]]', '[[hooks.UserPromptSubmit.hooks]]',
    '[[hooks.PreToolUse]]', '[[hooks.PreToolUse.hooks]]',
    '[[hooks.PreToolUse]]', '[[hooks.PreToolUse.hooks]]',
  ], 'the new groups are appended after every table Codex already hashed');
  assert.strictEqual(groupSegment(res.text, '[[hooks.PostToolUse]]', '[[hooks.UserPromptSubmit]]'), [
    '[[hooks.PostToolUse]]',
    'matcher = ".*"',
    '',
    '[[hooks.PostToolUse.hooks]]',
    'type = "command"',
    `command = ${JSON.stringify(`"${shimPath}" codex-workspace-hook 4000 PostToolUse`)}`,
  ].join('\n'), 'PostToolUse is byte-identical to what CTM wrote before this change');
  assert.strictEqual(groupSegment(res.text, '[[hooks.UserPromptSubmit]]', '[[hooks.PreToolUse]]'), [
    '[[hooks.UserPromptSubmit]]',
    'matcher = ".*"',
    '',
    '[[hooks.UserPromptSubmit.hooks]]',
    'type = "command"',
    `command = ${JSON.stringify(`"${shimPath}" agent-memory-hook 4000 UserPromptSubmit`)}`,
    `timeout = ${MEMORY_TIMEOUT_S}`,
  ].join('\n'), 'UserPromptSubmit is byte-identical to what CTM wrote before this change');
  assert.strictEqual(res.text.slice(res.text.indexOf('[[hooks.PreToolUse]]')).trimEnd(), [
    '[[hooks.PreToolUse]]',
    'matcher = ".*"',
    '',
    '[[hooks.PreToolUse.hooks]]',
    'type = "command"',
    `command = ${JSON.stringify(`"${shimPath}" codex-lead-work-hook 4000 PreToolUse`)}`,
    '',
    '[[hooks.PreToolUse]]',
    'matcher = ".*"',
    '',
    '[[hooks.PreToolUse.hooks]]',
    'type = "command"',
    `command = ${JSON.stringify(`"${shimPath}" plugin-hook 4000 PreToolUse`)}`,
  ].join('\n'), 'the plugin-hook group is the last thing in the file and neither group carries a timeout line');
  assert.strictEqual(toml.patchCodexConfig(res.text, 4000, PLUGIN_OPTS).text, res.text, 'idempotent over both PreToolUse groups');
});

test('with no contributing plugin the install writes ONE PreToolUse group and never a seam bin', () => {
  const res = patch('');
  assert.strictEqual(res.refused, undefined);
  assert.deepStrictEqual(preToolUseCommands(res.text), [SHIM_LEAD_WORK_CMD(4000)], 'only the lead-work group');
  assert.strictEqual((res.text.match(/^\[\[hooks\.PreToolUse\]\]$/gm) || []).length, 1, 'one CTM-owned group');
  assert.ok(!res.text.includes('plugin-hook'), 'no generic seam bin');
  assert.ok(!res.text.includes('repo-scope-hook'), 'and no retired bin');
  assert.strictEqual(toml.patchCodexConfig(res.text, 4000).text, res.text, 'idempotent with no plugin');
});

test('a stale repo-scope group is removed while the lead-work group keeps its position and trust key', () => {
  const shimPath = shim.hookShimPath(4000);
  const legacy = [
    '[[hooks.PreToolUse]]', 'matcher = ".*"', '',
    '[[hooks.PreToolUse.hooks]]', 'type = "command"',
    `command = ${JSON.stringify(`"${shimPath}" codex-lead-work-hook 4000 PreToolUse`)}`, '',
    '[[hooks.PreToolUse]]', 'matcher = ".*"', '',
    '[[hooks.PreToolUse.hooks]]', 'type = "command"',
    `command = ${JSON.stringify(`"${shimPath}" repo-scope-hook 4000 PreToolUse`)}`,
  ].join('\n') + '\n';
  const before = trustKeyMap(legacy, 'PreToolUse');
  const res = patch(legacy);
  assert.strictEqual(res.refused, undefined);
  assert.ok(!res.text.includes('repo-scope-hook'), 'the retired group is gone');
  assert.deepStrictEqual(preToolUseCommands(res.text), [SHIM_LEAD_WORK_CMD(4000)]);
  const after = trustKeyMap(res.text, 'PreToolUse');
  assert.strictEqual(after['hooks.PreToolUse:0:0'], before['hooks.PreToolUse:0:0'], 'the lead-work trust key never moved');
});

test('the legacy box config gains the lead-work group once, and no trust state is fabricated for it', () => {
  const home = TMP;
  const legacy = LEGACY_CODEX_HOME.replaceAll('/home/u', home);
  const res = toml.patchCodexConfig(legacy, 3456, PLUGIN_OPTS);
  assert.strictEqual(res.refused, undefined);
  assert.strictEqual((res.text.match(/^\[\[hooks\.PreToolUse\]\]$/gm) || []).length, 2, 'lead-work + the generic seam');
  assert.deepStrictEqual(preToolUseCommands(res.text), [SHIM_LEAD_WORK_CMD(3456), SHIM_PLUGIN_CMD(3456)]);
  assert.strictEqual(preToolUseCommand(res.text), SHIM_LEAD_WORK_CMD(3456));
  assert.ok(!/pre_tool_use/i.test(res.text), 'CTM never writes a Codex trust entry — the owner reviews the hook');
  for (const kept of [
    'model = "gpt-6.1-sol"',
    '[mcp_servers."memda"]',
    '[otel]',
    `[hooks.state."${home}/.codex/config.toml:post_tool_use:0:0"]`,
    `[projects."${home}/ws/project"]`,
  ]) assert.ok(res.text.includes(kept), `kept: ${kept}\n${res.text}`);
  assert.strictEqual(toml.patchCodexConfig(res.text, 3456, PLUGIN_OPTS).text, res.text, 'idempotent over the migrated config');
});

test('uninstall removes CTM\'s PreToolUse group and leaves a user PreToolUse group and other ports untouched', () => {
  const user = [
    '[[hooks.PreToolUse]]',
    'matcher = "mcp__.*"',
    '',
    '[[hooks.PreToolUse.hooks]]',
    'type = "command"',
    'command = "/usr/local/bin/my-gate"',
    'timeout = 20',
    '',
    `command = ${JSON.stringify(SHIM_LEAD_WORK_CMD(9999))}`,
    '',
  ].join('\n');
  const installed = patch('model = "x"\n', PLUGIN_OPTS).text;
  assert.ok(installed.includes(`codex-lead-work-hook 4000 PreToolUse`));
  assert.ok(installed.includes(`plugin-hook 4000 PreToolUse`), 'the generic seam group is installed too');
  const removed = toml.unpatchCodexConfig(installed, 4000);
  assert.ok(!removed.includes('ctm-hook-4000'), 'our notify and every group for this port are gone');
  assert.ok(!removed.includes('codex-lead-work-hook'), 'including the lead-work group');
  assert.ok(!removed.includes('plugin-hook'), 'and the generic seam group');
  // A user's own PreToolUse hook (and another port's look-alike) is never ours to remove.
  const mixed = toml.patchCodexConfig(user, 4001, PLUGIN_OPTS).text;
  const cleaned = toml.unpatchCodexConfig(mixed, 4001);
  assert.ok(cleaned.includes('/usr/local/bin/my-gate'), 'the user hook survives');
  assert.ok(cleaned.includes(`codex-lead-work-hook 9999 PreToolUse`), "another port's group survives");
  assert.ok(!cleaned.includes('codex-lead-work-hook 4001 PreToolUse'), "our port's group is gone");
  assert.ok(!cleaned.includes('plugin-hook 4001 PreToolUse'), "and so is our port's generic seam group");
});

test('a second PreToolUse bin is recognised only as its OWN group (no duplicate on re-install)', () => {
  // With the fixture contributing, PreToolUse owns two groups. The
  // legacy node-form lead-work group is migrated in place; the retired repo-scope group is DROPPED
  // (its bin is in the recognition set, not the write set) and the generic seam takes its place.
  const shimPath = shim.hookShimPath(4000);
  const legacyBoth = [
    '[[hooks.PreToolUse]]', 'matcher = ".*"', '',
    '[[hooks.PreToolUse.hooks]]', 'type = "command"',
    `command = ${JSON.stringify(`node "/x/claude-task-manager/bin/codex-lead-work-hook.js" 4000 PreToolUse`)}`, '',
    '[[hooks.PreToolUse]]', 'matcher = ".*"', '',
    '[[hooks.PreToolUse.hooks]]', 'type = "command"',
    `command = ${JSON.stringify(`node "/x/claude-task-manager/bin/repo-scope-hook.js" 4000 PreToolUse`)}`,
  ].join('\n') + '\n';
  const res = patch(legacyBoth, PLUGIN_OPTS);
  assert.strictEqual(res.refused, undefined);
  assert.strictEqual((res.text.match(/^\[\[hooks\.PreToolUse\]\]$/gm) || []).length, 2, 'no third group');
  assert.deepStrictEqual(preToolUseCommands(res.text), [
    `"${shimPath}" codex-lead-work-hook 4000 PreToolUse`,
    `"${shimPath}" plugin-hook 4000 PreToolUse`,
  ], 'the lead-work path was migrated in its own group and the seam replaced the retired one');
  assert.ok(!res.text.includes('-hook.js'), 'no legacy script path survives');
  assert.strictEqual(toml.patchCodexConfig(res.text, 4000, PLUGIN_OPTS).text, res.text, 'idempotent over both groups');
});

test('two owned targets for ONE bin refuse (the ambiguous structure is never guessed at)', () => {
  // The other half of N-groups-per-event: relaxing "one owned entry per event" must not relax
  // "one owned entry per bin". Two lead-work groups for the same port cannot be replaced without
  // guessing which one Codex hashed, so the patch is refused and the config is left untouched.
  const shimPath = shim.hookShimPath(4000);
  const dup = [
    '[[hooks.PreToolUse]]', 'matcher = ".*"', '',
    '[[hooks.PreToolUse.hooks]]', 'type = "command"', `command = ${JSON.stringify(`"${shimPath}" codex-lead-work-hook 4000 PreToolUse`)}`, '',
    '[[hooks.PreToolUse]]', 'matcher = ".*"', '',
    '[[hooks.PreToolUse.hooks]]', 'type = "command"', `command = ${JSON.stringify(`"${shimPath}" codex-lead-work-hook 4000 PreToolUse`)}`,
  ].join('\n') + '\n';
  const res = patch(dup);
  assert.strictEqual(res.refused, 'hooks-owned-ambiguous');
  assert.strictEqual(res.text, dup, 'a refused patch writes nothing');
});

test('the shim body accepts the new target (an unlisted bin would be silently dropped)', () => {
  const body = shim.renderHookShim({ port: 4000, binDir: '/x/bin', nodePath: '/usr/bin/node' });
  assert.ok(body.includes('codex-lead-work-hook'), body);
  assert.ok(/case "\$1" in [^\n]*codex-lead-work-hook[^\n]*\) ;;/.test(body), `the case arm names it:\n${body}`);
  assert.ok(body.includes('plugin-hook'), 'and the generic seam target');
  assert.deepStrictEqual([...shim.SHIM_TARGETS], ['codex-workspace-hook', 'codex-notify', 'agent-memory-hook', 'codex-lead-work-hook', 'plugin-hook']);
});
