'use strict';
const S = require('../state');
const ptmpHome = require('../parts/01-tmp-home');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');


// If the user
// removes the memda MCP server from a client config by hand, the tombstone
// file <homeDir>/.memda/mcp-removed.json tells ensureMcpIntegrations() to
// leave it removed instead of silently re-adding it on the next pass. A
// stale tombstone (the user re-added the server themselves) is not
// honored — the user's current config always wins.
//
// Every test uses a fixture HOME (fs.mkdtemp) — the real ~/.claude.json,
// ~/.codex/config.toml, and ~/.memda/* are NEVER read or written here.

{ const __split_t = require('node:test'); S.test = __split_t.test; S.before = __split_t.before; S.after = __split_t.after; }





{ const __split_t = require('../../../lib/mcp-integration'); S.detectMcpIntegrations = __split_t.detectMcpIntegrations; S.ensureAgentMemoryInstructions = __split_t.ensureAgentMemoryInstructions; S.ensureMcpIntegrations = __split_t.ensureMcpIntegrations; S.readMcpTombstones = __split_t.readMcpTombstones; S.memdaMcpStdioConfig = __split_t.memdaMcpStdioConfig; S.memdaMcpStdioScript = __split_t.memdaMcpStdioScript; }
{ const __split_t = require('../../../lib/stdio-proxy-env'); S.STDIO_PROXY_CALLER_ENV = __split_t.STDIO_PROXY_CALLER_ENV; }

S.prevLocksDir = undefined;
S.locksDir = undefined;

S.before(() => {
  S.prevLocksDir = process.env.MEMDA_LOCKS_DIR;
  S.locksDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-tombstone-locks-'));
  process.env.MEMDA_LOCKS_DIR = S.locksDir;
});

S.after(() => {
  if (S.prevLocksDir === undefined) delete process.env.MEMDA_LOCKS_DIR;
  else process.env.MEMDA_LOCKS_DIR = S.prevLocksDir;
  try { fs.rmSync(S.locksDir, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
});

S.test('tombstoned targets are never written; file contents byte-identical before/after', async () => {
  const homeDir = ptmpHome.tmpHome();
  ptmpHome.seedBaseFixture(homeDir);
  ptmpHome.writeTombstones(homeDir, ['claude-code-user:memda', 'codex:memda']);

  const claudeBefore = fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8');
  const codexBefore = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8');

  const results = await S.ensureMcpIntegrations(3457, ptmpHome.opts(homeDir));

  const claudeResult = ptmpHome.byTool(results, 'Claude Code User');
  const codexResult = ptmpHome.byTool(results, 'Codex');
  assert.equal(claudeResult.action, 'tombstoned');
  assert.equal(codexResult.action, 'tombstoned');

  assert.equal(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'), claudeBefore);
  assert.equal(fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8'), codexBefore);
});

S.test('same fixture without a tombstone file adds memda to both', async () => {
  const homeDir = ptmpHome.tmpHome();
  ptmpHome.seedBaseFixture(homeDir);

  const results = await S.ensureMcpIntegrations(3457, ptmpHome.opts(homeDir));
  assert.equal(ptmpHome.byTool(results, 'Claude Code User').action, 'added');
  assert.equal(ptmpHome.byTool(results, 'Codex').action, 'added');
});

S.test('a stale tombstone over an UNKNOWN own tuple refuses (typed conflict, zero effects)', async () => {
  // The approved OWN-tuple authority is FINITE (the current generated
  // tuple, or the historical literal `node` with the exact current absolute
  // script). An arbitrary wrong absolute runtime/script is NOT a recognized
  // variant, so the mutation REFUSES rather than overwriting bytes it cannot
  // prove it owns — a tombstone never widens that authority.
  const homeDir = ptmpHome.tmpHome();
  const claudePath = path.join(homeDir, '.claude.json');
  const original = JSON.stringify({
    mcpServers: { 'memda': { type: 'stdio', command: '/usr/bin/wrong-node', args: ['/wrong/path.js'] } },
  }, null, 2) + '\n';
  fs.writeFileSync(claudePath, original);
  const codexDir = path.join(homeDir, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, 'config.toml'), '');
  ptmpHome.writeTombstones(homeDir, ['claude-code-user:memda']);

  await assert.rejects(
    () => S.ensureMcpIntegrations(3457, ptmpHome.opts(homeDir)),
    (error) => S.isClientConfigError(error) && error.code === 'CLIENT_CONFIG_CONFLICT',
  );
  assert.equal(fs.readFileSync(claudePath, 'utf8'), original, 'a refused tuple is never rewritten');
});

S.test('a stale tombstone over a RECOGNIZED own variant still upgrades (finite authority)', async () => {
  // The approved finite historical variant: literal `node` + exactly the
  // current authoritative absolute script, one argument. That shape IS
  // recognized, so the entry is upgraded in place (the stale tombstone never
  // blocks a repair of bytes we can prove are ours).
  const homeDir = ptmpHome.tmpHome();
  const claudePath = path.join(homeDir, '.claude.json');
  const script = S.memdaMcpStdioScript();
  fs.writeFileSync(claudePath, JSON.stringify({
    mcpServers: { 'memda': { command: 'node', args: [script] } },
  }, null, 2) + '\n');
  const codexDir = path.join(homeDir, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, 'config.toml'), '');
  ptmpHome.writeTombstones(homeDir, ['claude-code-user:memda']);

  const results = await S.ensureMcpIntegrations(3457, ptmpHome.opts(homeDir));
  const claudeResult = ptmpHome.byTool(results, 'Claude Code User');
  assert.equal(claudeResult.action, 'updated');
  const entry = JSON.parse(fs.readFileSync(claudePath, 'utf8')).mcpServers['memda'];
  assert.equal(entry.type, 'stdio');
  assert.equal(entry.command, S.memdaMcpStdioConfig().command);
  assert.deepEqual(entry.args, [script]);
});

S.test('a tombstone for one target only (codex) leaves claude-code-user "added"', async () => {
  const homeDir = ptmpHome.tmpHome();
  ptmpHome.seedBaseFixture(homeDir);
  ptmpHome.writeTombstones(homeDir, ['codex:memda']);

  const results = await S.ensureMcpIntegrations(3457, ptmpHome.opts(homeDir));
  assert.equal(ptmpHome.byTool(results, 'Claude Code User').action, 'added');
  assert.equal(ptmpHome.byTool(results, 'Codex').action, 'tombstoned');
});

S.test('an invalid tombstone file REFUSES the mutation, while the read-only reader still degrades', async () => {
  const homeDir = ptmpHome.tmpHome();
  ptmpHome.seedBaseFixture(homeDir);
  const memdaDir = path.join(homeDir, '.memda');
  fs.mkdirSync(memdaDir, { recursive: true });
  fs.writeFileSync(path.join(memdaDir, 'mcp-removed.json'), '{ not valid json');

  // READ-ONLY observation keeps its historical tolerant contract...
  assert.deepEqual(S.readMcpTombstones(homeDir), []);

  const claudePath = path.join(homeDir, '.claude.json');
  const codexPath = path.join(homeDir, '.codex', 'config.toml');
  const claudeBefore = fs.readFileSync(claudePath, 'utf8');
  const codexBefore = fs.readFileSync(codexPath, 'utf8');

  // ...but a MUTATOR must never treat a malformed opt-out record as
  // "no tombstones": it refuses every effect with a fixed diagnostic.
  await assert.rejects(
    () => S.ensureMcpIntegrations(3457, ptmpHome.opts(homeDir)),
    (error) => error && error.code === 'CLIENT_CONFIG_PARSE_REFUSED'
      && !String(error.message).includes(homeDir),
  );
  assert.equal(fs.readFileSync(claudePath, 'utf8'), claudeBefore, 'no config write on a strict tombstone refusal');
  assert.equal(fs.readFileSync(codexPath, 'utf8'), codexBefore, 'no config write on a strict tombstone refusal');
});

S.test('detectMcpIntegrations reports status "tombstoned" for a tombstoned+absent target', async () => {
  const homeDir = ptmpHome.tmpHome();
  ptmpHome.seedBaseFixture(homeDir);
  ptmpHome.writeTombstones(homeDir, ['claude-code-user:memda', 'codex:memda']);

  const results = S.detectMcpIntegrations(3457, ptmpHome.opts(homeDir));
  assert.equal(ptmpHome.byTool(results, 'Claude Code User').status, 'tombstoned');
  assert.equal(ptmpHome.byTool(results, 'Codex').status, 'tombstoned');
});

// codex-delegate caller-bearer: Codex
// passes a stdio MCP child only an env allowlist plus the names in `env_vars`,
// so the managed block must list every STDIO_PROXY_CALLER_ENV name (identity
// AND bearer) for the lead's id and token to reach Memda's MCP server.
S.ENV_VARS_LINE = `env_vars = [${S.STDIO_PROXY_CALLER_ENV.map((n) => JSON.stringify(n)).join(', ')}]`;

S.test('fresh Codex stdio block lists env_vars and is well-formed', async () => {
  const homeDir = ptmpHome.tmpHome();
  ptmpHome.seedBaseFixture(homeDir);
  const results = await S.ensureMcpIntegrations(3457, ptmpHome.codexOpts(homeDir));
  assert.equal(ptmpHome.byTool(results, 'Codex').action, 'added');
  const text = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8');
  assert.ok(text.includes(S.ENV_VARS_LINE), text);
  ptmpHome.assertTomlShape(text);
});

S.test('stdio block without env_vars is drift, rewritten in place; neighbours byte-identical', async () => {
  const homeDir = ptmpHome.tmpHome();
  ptmpHome.seedBaseFixture(homeDir);
  const cfg = path.join(homeDir, '.codex', 'config.toml');
  const head = '[mcp_servers.other]\ncommand = "x"\nargs = ["y"]\n';
  const tail = '\n[mcp_servers."memda".tools.memda_memory_status]\napproval_mode = "approve"\n\n[projects."/a"]\ntrust_level = "trusted"\n';
  // First learn the expected command/args from a fresh write, then seed old shape.
  const probe = await S.ensureMcpIntegrations(3457, ptmpHome.codexOpts(homeDir));
  assert.equal(ptmpHome.byTool(probe, 'Codex').action, 'added');
  const fresh = fs.readFileSync(cfg, 'utf8');
  const cmd = fresh.match(/^command = (".*")$/m)[1];
  const args = fresh.match(/^args = (\[.*\])$/m)[1];
  const oldBlock = `\n[mcp_servers."memda"]\ncommand = ${cmd}\nargs = ${args}\nenabled = true\n`;
  fs.writeFileSync(cfg, head + oldBlock + tail);

  const detected = S.detectMcpIntegrations(3457, ptmpHome.codexOpts(homeDir));
  assert.notEqual(ptmpHome.byTool(detected, 'Codex').status, 'configured');

  const results = await S.ensureMcpIntegrations(3457, ptmpHome.codexOpts(homeDir));
  assert.equal(ptmpHome.byTool(results, 'Codex').action, 'updated');
  const after = fs.readFileSync(cfg, 'utf8');
  assert.equal(after, head + oldBlock.replace('enabled = true', `${S.ENV_VARS_LINE}\nenabled = true`) + tail);
  assert.ok(after.startsWith(head));
  assert.ok(after.endsWith(tail));
  ptmpHome.assertTomlShape(after);
});

S.test('a block already carrying env_vars is configured and not rewritten', async () => {
  const homeDir = ptmpHome.tmpHome();
  ptmpHome.seedBaseFixture(homeDir);
  const cfg = path.join(homeDir, '.codex', 'config.toml');
  await S.ensureMcpIntegrations(3457, ptmpHome.codexOpts(homeDir));
  const before = fs.readFileSync(cfg, 'utf8');
  assert.equal(ptmpHome.byTool(S.detectMcpIntegrations(3457, ptmpHome.codexOpts(homeDir)), 'Codex').status, 'configured');
  const results = await S.ensureMcpIntegrations(3457, ptmpHome.codexOpts(homeDir));
  assert.equal(ptmpHome.byTool(results, 'Codex').action, 'already_configured');
  assert.equal(fs.readFileSync(cfg, 'utf8'), before);
});

// codex-delegate caller-bearer: the
// OLD two-name env_vars line (identity only, no MEMDA_API_TOKEN — the exact
// block every deployed config.toml carries today, the drift that made a
// Codex lead's delegate call die with -32001 caller_unauthenticated) is
// `wrong_command`-class drift: not configured, rewritten in place by the
// next ensure pass, with head/tail neighbours byte-identical.
S.test('the old two-name env_vars line is drift and is rewritten in place', async () => {
  const homeDir = ptmpHome.tmpHome();
  ptmpHome.seedBaseFixture(homeDir);
  const cfg = path.join(homeDir, '.codex', 'config.toml');
  const head = '[mcp_servers.other]\ncommand = "x"\nargs = ["y"]\n';
  const tail = '\n[mcp_servers."memda".tools.memda_memory_status]\napproval_mode = "approve"\n\n[projects."/a"]\ntrust_level = "trusted"\n';
  // First learn the expected command/args from a fresh write (same probe
  // pattern as the test above), then seed the stale two-name block.
  const probe = await S.ensureMcpIntegrations(3457, ptmpHome.codexOpts(homeDir));
  assert.equal(ptmpHome.byTool(probe, 'Codex').action, 'added');
  const fresh = fs.readFileSync(cfg, 'utf8');
  const cmd = fresh.match(/^command = (".*")$/m)[1];
  const args = fresh.match(/^args = (\[.*\])$/m)[1];
  const OLD_ENV_VARS_LINE = 'env_vars = ["CTM_SESSION_ID", "CODEX_THREAD_ID"]';
  const oldBlock = `\n[mcp_servers."memda"]\ncommand = ${cmd}\nargs = ${args}\n${OLD_ENV_VARS_LINE}\nenabled = true\n`;
  fs.writeFileSync(cfg, head + oldBlock + tail);

  const detected = S.detectMcpIntegrations(3457, ptmpHome.codexOpts(homeDir));
  assert.notEqual(ptmpHome.byTool(detected, 'Codex').status, 'configured');

  const results = await S.ensureMcpIntegrations(3457, ptmpHome.codexOpts(homeDir));
  assert.equal(ptmpHome.byTool(results, 'Codex').action, 'updated');
  const after = fs.readFileSync(cfg, 'utf8');
  // The writer replaces the whole managed table in place (mcp-integration.js
  // _upsertCodexMemdaBlock: the regex spans header→next [section]), so the
  // two-name env_vars line is replaced by the canonical three-name line and
  // command/args keep their learned bytes; neighbours stay byte-identical.
  assert.equal(after, head + oldBlock.replace(OLD_ENV_VARS_LINE, S.ENV_VARS_LINE) + tail);
  assert.ok(after.startsWith(head));
  assert.ok(after.endsWith(tail));
  assert.ok(after.includes(S.ENV_VARS_LINE), after);
  assert.ok(!after.includes(OLD_ENV_VARS_LINE), after);
  ptmpHome.assertTomlShape(after);
});


// ---------------------------------------------------------------------------
// Pinned native TOML/JSON parser regression cases (pure; no
// lock, no SQLite, no child process). These are the CAUSAL cases for the root
// red probe, which measured JSON 2 pass /
// healthy TOML 6 fail (CLIENT_CONFIG_PARSE_REFUSED) against the frozen adapter:
// the old adapter walked Program.body as if its elements were tables and
// switched on invented node types (TOMLBasicString/TOMLInteger); the pinned
// 0.12.0 AST is Program.body === [TOMLTopLevelTable] with scalars of type
// `TOMLValue` discriminated by `.kind`. Every assertion below is about the
// NATIVE pinned library's real output, through this repo's public leaf.
// ---------------------------------------------------------------------------

{ const __split_t = require('../../../lib/mcp-client-config'); S.parseClientConfig = __split_t.parseClientConfig; S.applySourceEdits = __split_t.applySourceEdits; S.isClientConfigError = __split_t.isClientConfigError; S.isSupportedCodexControl = __split_t.isSupportedCodexControl; S.ClientConfigError = __split_t.ClientConfigError; }

S.test('the exact red-probe inputs parse (JSON 2 + healthy TOML 6)', () => {
  const cases = [
    ['json', '{}'],
    ['json', '{"mcpServers":{"example":{"command":"/bin/tool","args":[],"cwd":"/tmp"}}}'],
    ['toml', ''],
    ['toml', '# harmless\n'],
    ['toml', 'answer = 42\n'],
    ['toml', '[mcp_servers.example]\ncommand = "/bin/tool"\nargs = []\ncwd = "/tmp"\n'],
    ['toml', '[mcp_servers."a.b"]\ncommand = "/bin/tool"\nargs = []\ncwd = "/tmp"\n'],
    ['toml', '[mcp_servers.example]\ncommand = "/bin/tool"\nargs = []\ncwd = "/tmp"\n'
      + '[mcp_servers.example.env]\nDEMO = "value"\n'],
  ];
  for (const [format, text] of cases) {
    const doc = S.parseClientConfig(text, { format });
    assert.equal(doc.format, format, `${format} ${JSON.stringify(text)}`);
  }
});

S.test('quoted "a.b" is a literal member, dotted a.b nests (segments never joined)', () => {
  const literal = S.parseClientConfig('[mcp_servers."a.b"]\ncommand = "/bin/tool"\n', { format: 'toml' });
  assert.ok(literal.exists(['mcp_servers', 'a.b']));
  assert.equal(literal.valueAt(['mcp_servers', 'a.b']).command, '/bin/tool');
  assert.equal(literal.exists(['mcp_servers', 'a']), false);

  const dotted = S.parseClientConfig('[mcp_servers.a.b]\ncommand = "/bin/tool"\n', { format: 'toml' });
  assert.ok(dotted.exists(['mcp_servers', 'a', 'b']));
  assert.equal(dotted.exists(['mcp_servers', 'a.b']), false);

  // An inline table is navigable the same way (the tree, not the spelling).
  const inline = S.parseClientConfig('env = { DEMO = "value", NESTED = { INNER = 1 } }\n', { format: 'toml' });
  assert.deepEqual(inline.valueAt(['env', 'NESTED']), { INNER: 1 });
  // A dotted key INSIDE an inline table nests rather than flattening to "a.b".
  const dottedInline = S.parseClientConfig('env = { a.b = 1 }\n', { format: 'toml' });
  assert.deepEqual(dottedInline.valueAt(['env']), { a: { b: 1 } });
  assert.equal(dottedInline.exists(['env', 'a.b']), false);
});

S.test('prototype-dangerous keys never mutate a native prototype', () => {
  const toml = S.parseClientConfig('["__proto__".x]\nconstructor = "y"\n', { format: 'toml' });
  const value = toml.valueAt(['__proto__']);
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  assert.ok(Object.prototype.hasOwnProperty.call(value, 'x'));
  assert.equal(value.x.constructor, 'y');
  assert.equal({}.polluted, undefined);

  const json = S.parseClientConfig('{"__proto__":{"polluted":true},"constructor":{"x":1}}', { format: 'json' });
  assert.equal(json.valueAt(['__proto__']).polluted, true);
  assert.equal({}.polluted, undefined);
});

S.test('duplicate definitions and trailing garbage refuse; valid unrelated opaque values do not', () => {
  assert.ok(ptmpHome.parseFails('[a]\nx = 1\n[a]\n', 'toml'));
  assert.ok(ptmpHome.parseFails('x = 1\nx = 2\n', 'toml'));
  assert.ok(ptmpHome.parseFails('x = "unterminated\n', 'toml'));
  assert.ok(ptmpHome.parseFails('{"a":1} trailing', 'json'));

  // A date, inf and an array-of-tables OUTSIDE the
  // affected entry are valid TOML and must not refuse the document...
  const opaque = S.parseClientConfig(
    'updated = 1979-05-27T07:32:00Z\nratio = inf\n[[unrelated]]\nname = "x"\n'
    + '\n[mcp_servers.example]\ncommand = "/bin/tool"\nargs = []\ncwd = "/tmp"\n',
    { format: 'toml' },
  );
  assert.equal(opaque.valueAt(['mcp_servers', 'example']).command, '/bin/tool');
  // ...and `exists` never decodes, so an opaque unrelated value stays a
  // non-refusing presence observation.
  assert.equal(opaque.exists(['updated']), true);
  assert.equal(opaque.exists(['unrelated']), true);

  // The SAME unrepresentable value inside the affected entry refuses (context
  // unsupported), never silently coerced.
  for (const affected of [
    '[mcp_servers.example]\ncommand = "/bin/tool"\nargs = []\ncwd = "/tmp"\nstarted = 1979-05-27T07:32:00Z\n',
    '[mcp_servers.example]\ncommand = "/bin/tool"\nargs = []\ncwd = "/tmp"\nratio = inf\n',
  ]) {
    // Decoding is LAZY and subtree-scoped: the refusal surfaces when the
    // AFFECTED entry's value is actually requested, not at parse time.
    const error = (() => {
      try {
        S.parseClientConfig(affected, { format: 'toml' }).valueAt(['mcp_servers', 'example']);
        return null;
      } catch (caught) {
        return caught;
      }
    })();
    assert.ok(error, affected);
    assert.ok(S.isClientConfigError(error));
    assert.equal(error.code, 'CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
  }
});

S.test('comments/CRLF/astral trivia outside an owned entry are preserved bytes', () => {
  const text = '# leading comment\r\n'
    + '[mcp_servers.example]\r\n'
    + 'command = "/bin/tool"\r\nargs = []\r\ncwd = "/tmp"\r\n'
    + '# trailing comment 🙂\r\n'
    + '[other]\r\nkey = "value"\r\n';
  const doc = S.parseClientConfig(text, { format: 'toml' });
  assert.equal(doc.valueAt(['other', 'key']), 'value');
  const region = doc.entryRegion(['mcp_servers', 'example']);
  assert.ok(region, 'a contiguous owned table has an exact region');
  // Splice proof: the emitted document keeps every unrelated byte.
  const emitted = S.applySourceEdits(text, [{
    start: region.start,
    end: region.end,
    replacement: region.raw.replace('args = []', 'args = ["--flag"]'),
  }]);
  assert.ok(emitted.startsWith('# leading comment\r\n'));
  assert.ok(emitted.endsWith('# trailing comment 🙂\r\n[other]\r\nkey = "value"\r\n'));
  assert.equal(S.parseClientConfig(emitted, { format: 'toml' }).valueAt(['mcp_servers', 'example']).args[0], '--flag');
});

S.test('a non-contiguous owned entry refuses its whole-entry region', () => {
  const text = '[mcp_servers.example]\ncommand = "/bin/tool"\n'
    + '[other]\nkey = "value"\n'
    + '[mcp_servers.example.env]\nDEMO = "value"\n';
  const doc = S.parseClientConfig(text, { format: 'toml' });
  // The descendant after an unrelated table is ambiguous: no provable
  // single contiguous region, so restore-shaped callers must refuse.
  assert.equal(doc.entryRegion(['mcp_servers', 'example']), null);
  assert.equal(doc.entryRegion(['other']).presence, 'table');
});

S.test('the schema byte limit is a POSITIVE safe integer (zero invalid)', () => {
  assert.equal(S.isSupportedCodexControl('tool_input_schema_max_bytes', 1), true);
  assert.equal(S.isSupportedCodexControl('tool_input_schema_max_bytes', 0), false);
  assert.equal(S.isSupportedCodexControl('tool_input_schema_max_bytes', 1.5), false);
  assert.equal(S.isSupportedCodexControl('tool_input_schema_max_bytes', -1), false);
  assert.equal(S.isSupportedCodexControl('tool_input_schema_max_bytes', Number.MAX_SAFE_INTEGER + 1), false);
  // The timeout spelling stays NONNEGATIVE, unchanged.
  assert.equal(S.isSupportedCodexControl('startup_timeout_ms', 0), true);
  assert.equal(S.isSupportedCodexControl('startup_timeout_ms', -1), false);
});

S.test('only errors this module built are recognized as owned safe errors', () => {
  const owned = new S.ClientConfigError('CLIENT_CONFIG_CONFLICT');
  assert.equal(S.isClientConfigError(owned), true);
  assert.equal(owned.message, 'client configuration conflicts with the planned change; nothing was changed');
  // Read-only code: identity fields cannot be mutated into arbitrary values.
  assert.throws(() => { 'use strict'; owned.code = 'EVIL'; }, TypeError);
  assert.equal(owned.code, 'CLIENT_CONFIG_CONFLICT');

  const spoof = Object.create(null);
  spoof.name = 'ClientConfigError';
  spoof.code = 'CLIENT_CONFIG_CONFLICT';
  spoof.message = '/Users/example-someone/.claude.json raw parser text';
  assert.equal(S.isClientConfigError(spoof), false);
  const plain = new Error('raw');
  plain.name = 'ClientConfigError';
  plain.code = 'CLIENT_CONFIG_CONFLICT';
  assert.equal(S.isClientConfigError(plain), false);
  assert.equal(S.isClientConfigError(null), false);
  assert.equal(S.isClientConfigError(undefined), false);
  assert.equal(S.isClientConfigError(false), false);
  // A throwing accessor is never executed by the predicate.
  let touched = false;
  const accessor = {};
  Object.defineProperty(accessor, 'code', {
    enumerable: true,
    get() { touched = true; throw new Error('boom'); },
  });
  accessor.name = 'ClientConfigError';
  assert.equal(S.isClientConfigError(accessor), false);
  assert.equal(touched, false);
});

S.test('applySourceEdits refuses overlaps and ambiguous same-offset insertions', () => {
  const text = 'abcdef';
  assert.equal(S.applySourceEdits(text, [{ start: 1, end: 2, replacement: 'X' }]), 'aXcdef');
  assert.throws(() => S.applySourceEdits(text, [
    { start: 1, end: 3, replacement: 'X' },
    { start: 2, end: 4, replacement: 'Y' },
  ]), (error) => S.isClientConfigError(error) && error.code === 'CLIENT_CONFIG_CONFLICT');
  assert.throws(() => S.applySourceEdits(text, [
    { start: 2, end: 2, replacement: 'X' },
    { start: 2, end: 2, replacement: 'Y' },
  ]), (error) => S.isClientConfigError(error) && error.code === 'CLIENT_CONFIG_CONFLICT');
  assert.throws(() => S.applySourceEdits(text, [{ start: 4, end: 2, replacement: 'X' }]),
    (error) => S.isClientConfigError(error) && error.code === 'CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
});

// ---------------------------------------------------------------------------
// schema2B insertion/removal boundary evidence. The frozen source
// recorded a property-only `emittedRaw`, which cannot authorize deleting
// a comma: restoring `{"mcpServers":{"memda":{},"other":{}}}` by removing only
// the property leaves `{,"other":{}}` (a leading comma) and a last-member
// removal leaves a trailing comma. These are the causal cases for the separator
// ownership rule (plus the reparse guard that keeps malformed output impossible).
// ---------------------------------------------------------------------------

{ const __split_t = require('../../../lib/mcp-client-config'); S.creationBoundaryEvidence = __split_t.creationBoundaryEvidence; S.entryEvidence = __split_t.entryEvidence; S.planEntryRestore = __split_t.planEntryRestore; S.validateOwnershipManifest = __split_t.validateOwnershipManifest; S.buildOwnershipManifest = __split_t.buildOwnershipManifest; S.OPERATIONS = __split_t.OPERATIONS; S.SCHEMA_VERSION = __split_t.SCHEMA_VERSION; }

S.test('JSON memberRemovalRegion classifies the owned separator (first/middle/last/sole)', () => {
  const doc = S.parseClientConfig('{"a":{"x":1},"b":{"y":2},"c":{"z":3}}', { format: 'json' });
  assert.equal(doc.memberRemovalRegion([], 'a').boundary, 'trailing');
  assert.equal(doc.memberRemovalRegion([], 'a').raw, '"a":{"x":1},');
  assert.equal(doc.memberRemovalRegion([], 'b').boundary, 'leading');
  assert.equal(doc.memberRemovalRegion([], 'b').raw, ',"b":{"y":2}');
  assert.equal(doc.memberRemovalRegion([], 'c').boundary, 'leading');
  assert.equal(doc.memberRemovalRegion([], 'c').raw, ',"c":{"z":3}');

  const sole = S.parseClientConfig('{"only":{"x":1}}', { format: 'json' });
  assert.equal(sole.memberRemovalRegion([], 'only').boundary, 'none');
  assert.equal(sole.memberRemovalRegion([], 'only').raw, '"only":{"x":1}');

  // Whitespace/newlines between members are tolerated: the comma is found by
  // scanning, never by assuming byte adjacency.
  const pretty = S.parseClientConfig('{\n  "a": 1,\n  "b": 2\n}\n', { format: 'json' });
  assert.equal(pretty.memberRemovalRegion([], 'a').boundary, 'trailing');
  assert.equal(pretty.memberRemovalRegion([], 'b').boundary, 'leading');
  assert.equal(pretty.memberRemovalRegion([], 'b').raw.startsWith(','), true);

  // A missing/ambiguous separator is not guessed at: the document itself
  // refuses (the native parser reports the error) rather than yielding a
  // removal span we cannot prove.
  assert.throws(() => S.parseClientConfig('{"a":1 "b":2}', { format: 'json' }),
    (error) => S.isClientConfigError(error) && error.code === 'CLIENT_CONFIG_PARSE_REFUSED');
});

S.test('every removal restores byte-exact text with no malformed JSON output', () => {
  const cases = [
    ['{"mcpServers":{},"other":{}}', 'mcpServers'],           // first
    ['{"a":1,"mcpServers":{},"b":2}', 'mcpServers'],           // middle
    ['{"a":1,"mcpServers":{}}', 'mcpServers'],                 // last
    ['{"mcpServers":{}}', 'mcpServers'],                       // sole
  ];
  for (const [text, key] of cases) {
    const doc = S.parseClientConfig(text, { format: 'json' });
    const region = doc.memberRemovalRegion([], key);
    assert.ok(region, text);
    const emitted = S.applySourceEdits(text, [{ start: region.start, end: region.end, replacement: '' }]);
    // The reparse guard: the emitted document is valid JSON, and the separator
    // this call owned is gone while every neighbor byte survives.
    const reparsed = S.parseClientConfig(emitted, { format: 'json' });
    assert.equal(reparsed.exists([key]), false, emitted);
    assert.ok(!/,\s*}/.test(emitted), `no dangling comma: ${emitted}`);
    assert.ok(!/{\s*,/.test(emitted), `no leading comma: ${emitted}`);
    for (const other of Object.keys(doc.valueAt([]))) {
      if (other === key) continue;
      assert.equal(reparsed.exists([other]), true, `${other} must survive: ${emitted}`);
    }
  }
});

S.test('entryEvidence binds the creation boundary and planEntryRestore round-trips it', () => {
  const originalText = '{\n  "other": {\n    "keep": true\n  }\n}\n';
  const originalDoc = S.parseClientConfig(originalText, { format: 'json' });
  const insertAt = originalText.indexOf('"other"');
  const edits = [{ start: insertAt, end: insertAt, replacement: '"mcpServers": {},\n  ' }];
  const emittedText = S.applySourceEdits(originalText, edits);
  const emittedDoc = S.parseClientConfig(emittedText, { format: 'json' });
  const creationBoundary = S.creationBoundaryEvidence(originalText, edits, ['mcpServers']);
  const row = S.entryEvidence(originalDoc, emittedDoc, ['mcpServers'], {
    client: 'claude',
    scope: 'global',
    name: 'mcpServers',
    creationBoundary,
  });
  // The owned span is exactly the inserted text, trivia included.
  assert.equal(row.emittedRegionRaw, '"mcpServers": {},\n  ');
  assert.equal(row.insertedLeading, 0);

  assert.equal(row.originalPresent, false);
  assert.equal(row.emittedPresent, true);
  assert.equal(row.presence, 'absent->present');
  assert.ok(['leading', 'trailing', 'none'].includes(row.boundary));
  assert.equal(row.insertedTrailing, 4, 'the exact inserted comma, newline and indentation are owned');

  // Round-trip: the recorded evidence restores the ORIGINAL text exactly.
  const plan = S.planEntryRestore(emittedDoc, row);
  assert.equal(plan.action, 'remove');
  const restored = S.applySourceEdits(emittedText, [{ start: plan.start, end: plan.end, replacement: '' }]);
  assert.equal(restored, originalText, 'restore must be byte-exact');
  assert.equal(JSON.parse(restored).other.keep, true);
});

S.test('restore refuses when a neighbor or the owned region changed', () => {
  const emittedText = '{"mcpServers":{},"other":{"keep":true}}';
  const emittedDoc = S.parseClientConfig(emittedText, { format: 'json' });
  const row = S.entryEvidence(null, emittedDoc, ['mcpServers'], { client: 'claude', scope: 'global', name: 'mcpServers' });

  // A user edit INSIDE the owned entry refuses.
  const editedOwn = S.parseClientConfig('{"mcpServers":{"user":1},"other":{}}', { format: 'json' });
  assert.equal(S.planEntryRestore(editedOwn, row).action, 'refuse');

  // A user edit in a NEIGHBOR still restores (unrelated bytes are never touched)...
  const neighbor = S.parseClientConfig('{"mcpServers":{},"other":{"keep":false},"third":1}', { format: 'json' });
  const plan = S.planEntryRestore(neighbor, row);
  assert.equal(plan.action, 'remove');
  const restored = S.applySourceEdits(neighbor.text, [{ start: plan.start, end: plan.end, replacement: '' }]);
  assert.equal(restored, '{"other":{"keep":false},"third":1}');
  assert.equal(S.parseClientConfig(restored, { format: 'json' }).valueAt(['other']).keep, false);

  // ...but a REORDERED member changes which separator WE owned: refuse rather
  // than delete a delimiter we cannot prove is ours.
  const reordered = S.parseClientConfig('{"other":{},"mcpServers":{}}', { format: 'json' });
  assert.equal(reordered.memberRemovalRegion([], 'mcpServers').boundary, 'leading');
  assert.equal(S.planEntryRestore(reordered, row).action, 'refuse');

  // An already-absent entry is a no-op skip, never a guess.
  const gone = S.parseClientConfig('{"other":{}}', { format: 'json' });
  assert.equal(S.planEntryRestore(gone, row).action, 'skip');
});

S.test('manifest validation requires the boundary proof and refuses unsupported transitions', () => {
  const emittedDoc = S.parseClientConfig('{"mcpServers":{},"other":{}}', { format: 'json' });
  const creation = S.entryEvidence(null, emittedDoc, ['mcpServers'], { client: 'claude', scope: 'global', name: 'mcpServers' });

  const good = S.buildOwnershipManifest({ operation: S.OPERATIONS[2], timestamp: 't', files: {}, entries: [creation] });
  assert.equal(S.validateOwnershipManifest(good, { operation: S.OPERATIONS[2] }).operation, S.OPERATIONS[2]);
  for (const field of ['insertedLeading', 'insertedTrailing']) {
    assert.throws(() => S.validateOwnershipManifest(S.buildOwnershipManifest({
      operation: S.OPERATIONS[2], timestamp: 't', files: {},
      entries: [{ ...creation, [field]: creation.emittedRegionRaw.length + 1 }],
    })), error => S.isClientConfigError(error) && error.code === 'CLIENT_CONFIG_RESTORE_REFUSED',
    'separator ownership cannot exceed the actual recorded region');
  }

  // A property-only creation row (the frozen defect) refuses: no separator proof.
  const propertyOnly = { ...creation };
  delete propertyOnly.boundary;
  delete propertyOnly.emittedRegionRaw;
  assert.throws(
    () => S.validateOwnershipManifest(S.buildOwnershipManifest({ operation: S.OPERATIONS[2], timestamp: 't', files: {}, entries: [propertyOnly] })),
    (error) => S.isClientConfigError(error) && error.code === 'CLIENT_CONFIG_RESTORE_REFUSED',
  );

  // An unknown boundary value refuses.
  assert.throws(
    () => S.validateOwnershipManifest(S.buildOwnershipManifest({
      operation: S.OPERATIONS[2], timestamp: 't', files: {}, entries: [{ ...creation, boundary: 'nope' }],
    })),
    (error) => S.isClientConfigError(error) && error.code === 'CLIENT_CONFIG_RESTORE_REFUSED',
  );

  // present->absent has no admitted anchor proof yet: manual, never guessed.
  assert.throws(
    () => S.validateOwnershipManifest(S.buildOwnershipManifest({
      operation: S.OPERATIONS[2],
      timestamp: 't',
      files: {},
      entries: [{ ...creation, originalPresent: true, originalRaw: '"mcpServers":{}', emittedPresent: false, emittedRaw: '' }],
    })),
    (error) => S.isClientConfigError(error) && error.code === 'CLIENT_CONFIG_RESTORE_REFUSED',
  );

  // absent->absent is not a transition at all.
  assert.throws(
    () => S.validateOwnershipManifest(S.buildOwnershipManifest({
      operation: S.OPERATIONS[2],
      timestamp: 't',
      files: {},
      entries: [{ ...creation, originalPresent: false, emittedPresent: false, emittedRaw: '' }],
    })),
    (error) => S.isClientConfigError(error) && error.code === 'CLIENT_CONFIG_RESTORE_REFUSED',
  );

  // Wrong operation discriminator (a newest own-inject record is never
  // disableGateway proof) and a wrong schema version refuse.
  assert.throws(
    () => S.validateOwnershipManifest(good, { operation: S.OPERATIONS[0] }),
    (error) => S.isClientConfigError(error) && error.code === 'CLIENT_CONFIG_RESTORE_REFUSED',
  );
  assert.throws(
    () => S.validateOwnershipManifest({ ...good, schemaVersion: S.SCHEMA_VERSION - 1 }),
    (error) => S.isClientConfigError(error) && error.code === 'CLIENT_CONFIG_RESTORE_REFUSED',
  );
});

S.test('a TOML row uses the contiguous entry extent and refuses an ambiguous layout', () => {
  const contiguous = '[mcp_servers.memda]\ncommand = "/bin/tool"\nargs = []\n';
  const doc = S.parseClientConfig(contiguous, { format: 'toml' });
  const row = S.entryEvidence(null, doc, ['mcp_servers', 'memda'], { client: 'Codex', scope: 'global', name: 'memda' });
  assert.equal(row.boundary, 'entry');
  assert.equal(row.emittedRegionRaw, doc.entryRegion(['mcp_servers', 'memda']).raw);
  const plan = S.planEntryRestore(doc, row);
  assert.equal(plan.action, 'remove');
  const restored = S.applySourceEdits(doc.text, [{ start: plan.start, end: plan.end, replacement: '' }]);
  assert.equal(restored.trim(), '');

  // A descendant AFTER an unrelated table is ambiguous: no provable region, so
  // restore refuses instead of deleting the wrong span.
  const ambiguous = '[mcp_servers.memda]\ncommand = "/bin/tool"\n[other]\nk = 1\n[mcp_servers.memda.env]\nA = "b"\n';
  const ambiguousDoc = S.parseClientConfig(ambiguous, { format: 'toml' });
  assert.equal(ambiguousDoc.entryRegion(['mcp_servers', 'memda']), null);
  assert.equal(S.planEntryRestore(ambiguousDoc, row).action, 'refuse');
  // The unrelated entry is still individually representable.
  assert.equal(ambiguousDoc.entryRegion(['other']).presence, 'table');
});

S.test('a creation row for an object-literal parent binds the exact inserted separator', () => {
  // The real ensure shape: a new member appended to a non-empty object.
  const original = '{\n  "mcpServers": {\n    "existing": {}\n  }\n}\n';
  const originalDoc = S.parseClientConfig(original, { format: 'json' });
  const insertAt = original.indexOf('"existing"');
  const edits = [{ start: insertAt, end: insertAt, replacement: '"memda": {},\n    ' }];
  const emitted = S.applySourceEdits(original, edits);
  const emittedDoc = S.parseClientConfig(emitted, { format: 'json' });
  const row = S.entryEvidence(originalDoc, emittedDoc, ['mcpServers', 'memda'], {
    client: 'claude',
    scope: 'global',
    name: 'memda',
    creationBoundary: S.creationBoundaryEvidence(original, edits, ['mcpServers', 'memda']),
  });
  assert.equal(row.originalPresent, false);
  const plan = S.planEntryRestore(emittedDoc, row);
  assert.equal(plan.action, 'remove');
  const restored = S.applySourceEdits(emitted, [{ start: plan.start, end: plan.end, replacement: '' }]);
  assert.equal(restored, original, 'the inserted member and its separator are removed exactly');
  assert.equal(S.planEntryRestore(S.parseClientConfig(restored, { format: 'json' }), row).action, 'skip');
});

// ---------------------------------------------------------------------------
// Creation-boundary offset arithmetic with MORE THAN ONE insertion.
//
// applySourceEdits() splices at ORIGINAL offsets (right-to-left only orders the
// application), so an insertion's own offset shifts by the length deltas of the
// edits to its LEFT — never by the edits to its right. The frozen source
// summed the right-hand deltas, so as soon as two members were inserted at
// different offsets the leftmost insertion could not be located at all
// (creationBoundaryEvidence returned null) and entryEvidence silently fell back
// to a separator-only span that left the call-inserted trivia behind. These
// cases are byte-exact against the fixed arithmetic.
// ---------------------------------------------------------------------------

S.test('creationBoundaryEvidence locates the LEFTMOST of several insertions (byte-exact owner span)', () => {
  const preText = '{\n  "p": {},\n  "q": {}\n}\n';
  const pStart = preText.indexOf('"p"');
  const qStart = preText.indexOf('"q"');
  const edits = [
    { start: pStart, end: pStart, replacement: '"mcpServers": {},\n  ' },
    { start: qStart, end: qStart, replacement: '"activated": [1],\n  ' },
  ];
  const stageText = S.applySourceEdits(preText, edits);
  assert.equal(stageText, '{\n  "mcpServers": {},\n  "p": {},\n  "activated": [1],\n  "q": {}\n}\n');

  const boundary = S.creationBoundaryEvidence(preText, edits, ['mcpServers']);
  assert.ok(boundary, 'the leftmost insertion must still be locatable');
  assert.equal(boundary.emittedRegionRaw, edits[0].replacement, 'the owned span is the inserted text verbatim');
  assert.equal(boundary.boundary, 'trailing');
  assert.equal(boundary.insertedLeading, 0);
  assert.equal(boundary.insertedTrailing, 4, 'the call-inserted comma, newline and indent are owned');

  const stageDoc = S.parseClientConfig(stageText, { format: 'json' });
  const row = S.entryEvidence(S.parseClientConfig(preText, { format: 'json' }), stageDoc, ['mcpServers'], {
    client: 'claude', scope: 'global', name: 'mcpServers', creationBoundary: boundary,
  });

  // Composing BOTH recordings restores the pre-insertion bytes exactly: each
  // row removes only its own inserted span, trivia included, and no user byte.
  const ops = [];
  for (const selector of [['mcpServers'], ['activated']]) {
    const plan = S.planEntryRestore(stageDoc, selector[0] === 'mcpServers'
      ? row
      : S.entryEvidence(S.parseClientConfig(preText, { format: 'json' }), stageDoc, selector, {
        client: 'claude', scope: 'global', name: selector[0],
        creationBoundary: S.creationBoundaryEvidence(preText, edits, selector),
      }));
    assert.equal(plan.action, 'remove', String(selector));
    ops.push({ start: plan.start, end: plan.end, replacement: '' });
  }
  assert.equal(S.applySourceEdits(stageText, ops), preText, 'multi-insertion restore is byte-exact');
});

S.test('a CRLF/astral document with several insertions restores byte-exact', () => {
  const preText = '{\r\n  "note": "emoji \u{1F680} \u00e9",\r\n  "p": {}\r\n}\r\n';
  const at = preText.indexOf('"p"');
  const edits = [
    { start: at, end: at, replacement: '"mcpServers": {},\r\n  ' },
    { start: at, end: at, replacement: '' }, // same-offset edit is refused, so use one insert
  ];
  const single = [{ start: at, end: at, replacement: '"mcpServers": {},\r\n  ' }];
  const stageText = S.applySourceEdits(preText, single);
  const boundary = S.creationBoundaryEvidence(preText, single, ['mcpServers']);
  assert.ok(boundary);
  assert.equal(boundary.emittedRegionRaw, single[0].replacement);
  const stageDoc = S.parseClientConfig(stageText, { format: 'json' });
  assert.equal(stageDoc.valueAt(['note']), 'emoji \u{1F680} \u00e9', 'astral/CRLF neighbours survive untouched');
  const row = S.entryEvidence(null, stageDoc, ['mcpServers'], {
    client: 'claude', scope: 'global', name: 'mcpServers', creationBoundary: boundary,
  });
  const plan = S.planEntryRestore(stageDoc, row);
  assert.equal(plan.action, 'remove');
  assert.equal(S.applySourceEdits(stageText, [{ start: plan.start, end: plan.end, replacement: '' }]), preText);
  // The same-offset pair is refused by the shared edit validator, never guessed.
  assert.throws(() => S.applySourceEdits(preText, edits),
    (error) => S.isClientConfigError(error) && error.code === 'CLIENT_CONFIG_CONFLICT');
});

S.test('a changed neighbour after a recorded creation refuses instead of deleting user bytes', () => {
  const preText = '{\n  "p": {},\n  "q": {}\n}\n';
  const at = preText.indexOf('"p"');
  const edits = [{ start: at, end: at, replacement: '"mcpServers": {},\n  ' }];
  const stageText = S.applySourceEdits(preText, edits);
  const row = S.entryEvidence(null, S.parseClientConfig(stageText, { format: 'json' }), ['mcpServers'], {
    client: 'claude', scope: 'global', name: 'mcpServers',
    creationBoundary: S.creationBoundaryEvidence(preText, edits, ['mcpServers']),
  });
  assert.equal(row.insertedTrailing, 4);

  // The user adds a member BEFORE ours, which changes the separator WE owned
  // (ours is no longer the first member): refuse rather than delete their comma.
  const reordered = S.parseClientConfig('{\n  "user": 1,\n  "mcpServers": {},\n  "p": {},\n  "q": {}\n}\n', { format: 'json' });
  assert.equal(S.planEntryRestore(reordered, row).action, 'refuse');

  // A user edit to the TRIVIA we inserted (re-indenting the next line) is also a
  // change to the owned span: refuse rather than rewrite their layout.
  const retrivia = S.parseClientConfig('{\n  "mcpServers": {},\n\t"p": {},\n  "q": {}\n}\n', { format: 'json' });
  assert.equal(S.planEntryRestore(retrivia, row).action, 'refuse');

  // A user edit INSIDE the owned span also refuses (never overwritten).
  const insideSpan = S.parseClientConfig('{\n  "mcpServers": {"x":1},\n  "p": {},\n  "q": {}\n}\n', { format: 'json' });
  assert.equal(S.planEntryRestore(insideSpan, row).action, 'refuse');
});

S.test('a TOML creation row binds the contiguous entry extent with healthy trivia around it', () => {
  // The real append shape: an unrelated table + comment above, the own block
  // appended after a blank line. The recorded extent must be the own block
  // only, and removing it must leave every unrelated byte (comment, table,
  // spacing) untouched.
  const pre = '# top comment\n[otel]\nexporter = "x"\n';
  const block = '\n[mcp_servers."memda"]\ncommand = "/bin/node"\nargs = ["/opt/memda-mcp-stdio.js"]\nenv_vars = ["CTM_SESSION_ID"]\nenabled = true\n';
  const emittedText = pre + block;
  const emittedDoc = S.parseClientConfig(emittedText, { format: 'toml' });

  const row = S.entryEvidence(null, emittedDoc, ['mcp_servers', 'memda'], {
    client: 'Codex',
    scope: 'global',
    name: 'memda',
  });
  assert.equal(row.boundary, 'entry');
  assert.equal(row.presence, 'absent->present');
  assert.equal(row.emittedRegionRaw, emittedDoc.entryRegion(['mcp_servers', 'memda']).raw);

  // The row is admissible evidence for its own operation discriminator.
  const manifest = S.buildOwnershipManifest({ operation: S.OPERATIONS[2], timestamp: 't', files: {}, entries: [row] });
  assert.equal(S.validateOwnershipManifest(manifest, { operation: S.OPERATIONS[2] }).entries.length, 1);

  const plan = S.planEntryRestore(emittedDoc, row);
  assert.equal(plan.action, 'remove');
  const restored = S.applySourceEdits(emittedText, [{ start: plan.start, end: plan.end, replacement: '' }]);
  assert.match(restored, /# top comment/, 'the unrelated comment survives');
  assert.match(restored, /\[otel\]/, 'the unrelated table survives');
  assert.match(restored, /exporter = "x"/);
  assert.ok(!/mcp_servers/.test(restored), 'exactly the inserted own block is gone');
  // The emitted replacement text reparses as valid TOML.
  assert.equal(S.parseClientConfig(restored, { format: 'toml' }).valueAt(['otel', 'exporter']), 'x');
  // A second restore is a no-op skip, never a second deletion.
  assert.equal(S.planEntryRestore(S.parseClientConfig(restored, { format: 'toml' }), row).action, 'skip');
});

// ---------------------------------------------------------------------------
// The pure `entryMatchesEmitted` predicate. It is deliberately
// NARROWER than planEntryRestore — a restored ORIGINAL is legal for idempotent
// disable but is NOT emitted-state proof — so an upgrade may never be
// authorized by an entry sitting at bytes this operation did not emit.
// ---------------------------------------------------------------------------
{ const __split_t = require('../../../lib/mcp-client-config'); S.entryMatchesEmitted = __split_t.entryMatchesEmitted; }

S.test('entryMatchesEmitted accepts the EMITTED state but never the restored ORIGINAL', () => {
  const originalText = '{"mcpServers":{"memda":{"type":"stdio","command":"/opt/old/bin/node"}},"other":{"keep":true}}';
  const emittedText = '{"mcpServers":{"memda":{"type":"stdio","command":"/opt/new/bin/node"}},"other":{"keep":true}}';
  const originalDoc = S.parseClientConfig(originalText, { format: 'json' });
  const emittedDoc = S.parseClientConfig(emittedText, { format: 'json' });
  const row = S.entryEvidence(originalDoc, emittedDoc, ['mcpServers', 'memda'], {
    client: 'claude', scope: 'global', name: 'memda',
  });
  assert.equal(row.presence, 'present->present');

  // The current document is byte-for-byte the state this operation emitted.
  assert.equal(S.entryMatchesEmitted(emittedDoc, row), true);

  // A second disable over an already-RESTORED document is still a legal restore
  // (planEntryRestore accepts the recorded ORIGINAL), but it is NOT emitted proof.
  assert.equal(S.planEntryRestore(originalDoc, row).action, 'replace');
  assert.equal(S.entryMatchesEmitted(originalDoc, row), false);

  // A user edit inside the owned region is neither.
  const edited = S.parseClientConfig('{"mcpServers":{"memda":{"type":"stdio","command":"/opt/user/bin/node"}},"other":{"keep":true}}', { format: 'json' });
  assert.equal(S.entryMatchesEmitted(edited, row), false);
  assert.equal(S.planEntryRestore(edited, row).action, 'refuse');

  // A now-absent entry, a legacy row without emitted bytes and a malformed
  // selector are never proof.
  assert.equal(S.entryMatchesEmitted(S.parseClientConfig('{"other":{}}', { format: 'json' }), row), false);
  assert.equal(S.entryMatchesEmitted(emittedDoc, { ...row, emittedRaw: undefined }), false);
  assert.equal(S.entryMatchesEmitted(emittedDoc, null), false);
  assert.equal(S.entryMatchesEmitted(emittedDoc, { ...row, selector: [] }), false);
});

S.test('a creation row is emitted proof only with its FULL separator + trivia span', () => {
  const originalText = '{"mcpServers":{}}';
  const innerStart = originalText.indexOf('{}') + 1;
  const edit = [{ start: innerStart, end: innerStart, replacement: '"memda": {"type": "stdio"}' }];
  const emittedText = S.applySourceEdits(originalText, edit);
  const emittedDoc = S.parseClientConfig(emittedText, { format: 'json' });
  const creationBoundary = S.creationBoundaryEvidence(originalText, edit, ['mcpServers', 'memda']);
  const row = S.entryEvidence(S.parseClientConfig(originalText, { format: 'json' }), emittedDoc, ['mcpServers', 'memda'], {
    client: 'claude', scope: 'global', name: 'memda', creationBoundary,
  });
  assert.equal(row.presence, 'absent->present');
  assert.equal(row.boundary, 'none');
  assert.equal(S.entryMatchesEmitted(emittedDoc, row), true);
  assert.equal(S.entryMatchesEmitted(emittedDoc, { ...row, emittedRaw: '"memda":{"command":"/foreign/node"}' }), false,
    'creation proof binds its semantic entry bytes as well as its separator region');

  // A legacy creation row (no boundary/region proof) stays manual: never proof.
  const legacy = { ...row };
  delete legacy.boundary;
  delete legacy.emittedRegionRaw;
  assert.equal(S.entryMatchesEmitted(emittedDoc, legacy), false);

  // Changed separator ownership is not proof.
  assert.equal(S.entryMatchesEmitted(emittedDoc, { ...row, boundary: 'trailing' }), false);

  // A widened owned span (bytes this call never inserted) is not proof.
  const padded = S.parseClientConfig(`${emittedText} `, { format: 'json' });
  assert.equal(S.entryMatchesEmitted(padded, { ...row, insertedTrailing: row.insertedTrailing + 1 }), false);

  // A TOML creation row is the contiguous entry extent.
  const tomlEmitted = '[mcp_servers."memda"]\ncommand = "/opt/node"\nargs = ["/opt/script.js"]\n';
  const tomlDoc = S.parseClientConfig(tomlEmitted, { format: 'toml' });
  const tomlRow = S.entryEvidence(null, tomlDoc, ['mcp_servers', 'memda'], { client: 'Codex', scope: 'global', name: 'memda' });
  assert.equal(S.entryMatchesEmitted(tomlDoc, tomlRow), true);
  const tomlWidened = S.parseClientConfig(`${tomlEmitted}enabled = true\n`, { format: 'toml' });
  assert.equal(S.entryMatchesEmitted(tomlWidened, tomlRow), false);
});

// ---------------------------------------------------------------------------
// The own managed-runtime authority producer, VM-loaded
// with the two literal shared readers mapped to TEST seams (a test-require
// mapping, never a production override/force API) while every installation
// RELATION it proves is a REAL temporary filesystem layout. Inert: no child
// process, no port, no runtime probe and no real HOME.
// ---------------------------------------------------------------------------



S.OWN_AUTHORITY_FILENAME = path.join(S.__dirname, '..', 'lib', 'mcp-own-authority.js');



// The FIXED installer-control vocabulary a FLAT payload must prove ABSENT.
S.FLAT_CONTROL_NAMES = Object.freeze([
  '.state', 'releases', '.staging', 'receipts', 'current', 'previous', '.update-lease.json',
  'update-failed.json',
]);