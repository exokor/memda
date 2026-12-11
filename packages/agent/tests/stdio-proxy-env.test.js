'use strict';

// The stdio proxy's caller bearer/env contract:
// one leaf (lib/stdio-proxy-env.js) owns the list of caller env names the
// Memda stdio proxy reads to identify/authenticate its caller. This spec pins:
//   (1) the managed Codex config.toml written by the real writer carries
//       NAMES ONLY: never the MEMDA_API_TOKEN value, never an
//       [mcp_servers."memda".env] sub-table.
//   (2) codexStdioChildEnv — the exact env Codex builds for a stdio MCP child:
//       11-name upstream allowlist ∪ env_vars names, present keys only.
//   (3) parity: every strFlag('<NAME>') the proxy's caller functions
//       (resolveCallerParentAgentSessionId, callerBearerHeader) read is a
//       STDIO_PROXY_CALLER_ENV entry, and every entry is actually read.
//   (4) both exported arrays are frozen (drift-proof by construction).

const { test, describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  STDIO_PROXY_CALLER_ENV,
  CODEX_STDIO_DEFAULT_ENV,
  codexStdioChildEnv,
} = require('../lib/stdio-proxy-env');
// Imported (not just source-scanned) so the parity guard below runs against
// the real module surface too.
const routing = require('../llm/worker-mcp-routing');
const { ensureMcpIntegrations } = require('../lib/mcp-integration');

// The 11 names codex-rs/rmcp-client/src/utils.rs DEFAULT_ENV_VARS forwards
// (head 322bbf4d848) — pinned so an accidental edit to the mirror is caught.
const UPSTREAM_DEFAULTS = ['HOME', 'LOGNAME', 'PATH', 'SHELL', 'USER',
  '__CF_USER_TEXT_ENCODING', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'TZ'];

test('STDIO_PROXY_CALLER_ENV lists exactly the caller identity + bearer names', () => {
  assert.deepEqual([...STDIO_PROXY_CALLER_ENV], ['CTM_SESSION_ID', 'CODEX_THREAD_ID', 'MEMDA_API_TOKEN']);
});

test('CODEX_STDIO_DEFAULT_ENV mirrors the upstream 11-name allowlist', () => {
  assert.deepEqual([...CODEX_STDIO_DEFAULT_ENV], UPSTREAM_DEFAULTS);
});

test('both exported arrays are frozen', () => {
  assert.ok(Object.isFrozen(STDIO_PROXY_CALLER_ENV), 'STDIO_PROXY_CALLER_ENV must be frozen');
  assert.ok(Object.isFrozen(CODEX_STDIO_DEFAULT_ENV), 'CODEX_STDIO_DEFAULT_ENV must be frozen');
});

describe('codexStdioChildEnv', () => {
  it('includes allowlisted names present in the launcher env', () => {
    const child = codexStdioChildEnv({ HOME: '/h', PATH: '/bin', USER: 'u' }, []);
    assert.equal(child.HOME, '/h');
    assert.equal(child.PATH, '/bin');
    assert.equal(child.USER, 'u');
  });

  it('skips allowlisted names absent from the launcher env (utils.rs filter_map)', () => {
    const child = codexStdioChildEnv({ HOME: '/h' }, []);
    assert.equal('PATH' in child, false, 'an absent name is skipped, never invented');
    assert.equal(Object.keys(child).length, 1);
  });

  it('includes env_vars names present in the launcher env', () => {
    const child = codexStdioChildEnv({ HOME: '/h', MEMDA_API_TOKEN: 't', CTM_SESSION_ID: 's' },
      ['MEMDA_API_TOKEN', 'CTM_SESSION_ID', 'CODEX_THREAD_ID']);
    assert.equal(child.MEMDA_API_TOKEN, 't');
    assert.equal(child.CTM_SESSION_ID, 's');
    assert.equal('CODEX_THREAD_ID' in child, false, 'absent env_vars name is skipped');
  });

  it('never forwards an unlisted name, even when the launcher env holds it', () => {
    const child = codexStdioChildEnv(
      { HOME: '/h', SECRET_X: 'leak-me', MEMDA_PORT: '9999', MEMDA_API_TOKEN: 't' },
      ['MEMDA_API_TOKEN'],
    );
    assert.equal('SECRET_X' in child, false, 'an unlisted launcher secret must not reach the child');
    assert.equal('MEMDA_PORT' in child, false, 'unlisted plumbing stays out too');
    assert.deepEqual(Object.keys(child).sort(), ['HOME', 'MEMDA_API_TOKEN']);
  });

  it('tolerates an undefined/empty env_vars list (a block may omit it)', () => {
    assert.deepEqual(codexStdioChildEnv({ HOME: '/h' }, undefined), { HOME: '/h' });
    assert.deepEqual(codexStdioChildEnv({ HOME: '/h' }, []), { HOME: '/h' });
  });

  it('handles a null/absent launcher env without throwing', () => {
    assert.deepEqual(codexStdioChildEnv(null, ['HOME']), {});
  });
});

// --- Parity guard ---------------------------------------------------------
// Slice the two caller-side function bodies out of the routing source by name
// (the module is also imported above, so behaviour is covered elsewhere; this
// is the static half that catches a NEW raw strFlag read the list missed).
function functionBody(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `routing source must define ${name}`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces slicing ${name}`);
}

test('every caller strFlag read in routing is a STDIO_PROXY_CALLER_ENV entry, and every entry is read', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'llm', 'worker-mcp-routing.js'), 'utf8');
  const bodies = [
    functionBody(source, 'resolveCallerParentAgentSessionId'),
    functionBody(source, 'callerBearerHeader'),
  ].join('\n');
  const reads = [...bodies.matchAll(/strFlag\(\s*'([A-Z0-9_]+)'/g)].map((m) => m[1]);
  assert.ok(reads.length >= 3, `expected the three caller env reads, found ${JSON.stringify(reads)}`);
  for (const name of reads) {
    assert.ok(STDIO_PROXY_CALLER_ENV.includes(name),
      `routing reads ${name} for the caller but the managed Codex block does not forward it`);
  }
  for (const name of STDIO_PROXY_CALLER_ENV) {
    assert.ok(reads.includes(name),
      `STDIO_PROXY_CALLER_ENV lists ${name} but no caller function reads it (dead entry or missed read)`);
  }
});

test('the imported routing module resolves identity and bearer through those same names', () => {
  const savedCodex = process.env.CODEX_THREAD_ID;
  const savedCtm = process.env.CTM_SESSION_ID;
  const savedToken = process.env.MEMDA_API_TOKEN;
  try {
    delete process.env.CODEX_THREAD_ID;
    process.env.CTM_SESSION_ID = 'parity-ctm-lead';
    process.env.MEMDA_API_TOKEN = 'parity-token';
    assert.equal(routing.resolveCallerParentAgentSessionId(), 'parity-ctm-lead');
    assert.deepEqual(routing.callerBearerHeader('127.0.0.1'), { Authorization: 'Bearer parity-token' });
    delete process.env.MEMDA_API_TOKEN;
    assert.deepEqual(routing.callerBearerHeader('127.0.0.1'), {});
  } finally {
    for (const [key, saved] of [['CODEX_THREAD_ID', savedCodex], ['CTM_SESSION_ID', savedCtm], ['MEMDA_API_TOKEN', savedToken]]) {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    }
  }
});

// --- no-secret-in-config -------------------------------------------------
// The writer runs with MEMDA_API_TOKEN actually set in this process: the
// generated ~/.codex/config.toml must contain NAMES only.
let prevToken;
let prevLocksDir;
let locksDir;

before(() => {
  prevToken = process.env.MEMDA_API_TOKEN;
  process.env.MEMDA_API_TOKEN = 'secret-e5-value';
  prevLocksDir = process.env.MEMDA_LOCKS_DIR;
  locksDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-stdio-proxy-env-locks-'));
  process.env.MEMDA_LOCKS_DIR = locksDir;
});

after(() => {
  if (prevToken === undefined) delete process.env.MEMDA_API_TOKEN;
  else process.env.MEMDA_API_TOKEN = prevToken;
  if (prevLocksDir === undefined) delete process.env.MEMDA_LOCKS_DIR;
  else process.env.MEMDA_LOCKS_DIR = prevLocksDir;
  try { fs.rmSync(locksDir, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
});

test('the managed Codex block writes env NAMES only — never the token value, never an .env table', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-stdio-proxy-env-home-'));
  try {
    fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({ mcpServers: {} }));
    fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(homeDir, '.codex', 'config.toml'), '');
    const results = await ensureMcpIntegrations(3457, {
      homeDir, includeAgentInstructions: false, includeProjectConfigs: false, stdioScript: '/tmp/memda-mcp-stdio.js',
    });
    assert.equal(results.find((r) => r.tool === 'Codex').action, 'added');
    const text = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8');
    assert.ok(!text.includes('secret-e5-value'), `the token value must never reach config.toml: ${text}`);
    assert.ok(!/^\[mcp_servers\."memda"\.env\]/m.test(text), `no .env sub-table may be written: ${text}`);
    const expectedLine = `env_vars = [${STDIO_PROXY_CALLER_ENV.map((n) => JSON.stringify(n)).join(', ')}]`;
    assert.ok(text.includes(expectedLine), `the three-name env_vars line must be present: ${text}`);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

// --- bounded proxy telemetry labels ---------------------------------------
// The stdio transport's OWN labels. The client family comes from the harness environment (before the
// client introduces itself) and then from the MCP `initialize` clientInfo family mapper; the surface
// of a direct stdio call is the fixed `explicit`. A tools/call argument is NEVER consulted, so a
// caller cannot nominate its own label — and the label is telemetry, never a credential.
test('process-derived telemetry labels ride the daemon request headers', () => {
  const { daemonRequestParts } = require('../bin/memda-mcp-stdio.js');
  const {
    clientFamilyFromClientInfo, proxyTelemetryHeaders, rememberClientInfo,
  } = require('../lib/mcp-usage-dispatch');

  // (1) The closed mapper: the existing codex/claude family mapper plus a bounded name match; an
  // unknown name is null (the caller records `unknown`), never a fabricated family.
  assert.equal(clientFamilyFromClientInfo({ name: 'Claude Code' }), 'claude');
  assert.equal(clientFamilyFromClientInfo({ name: 'codex-mcp-client' }), 'codex');
  assert.equal(clientFamilyFromClientInfo({ name: 'gemini-cli' }), 'gemini');
  assert.equal(clientFamilyFromClientInfo({ name: 'totally-unknown' }), null);
  assert.equal(clientFamilyFromClientInfo(null), null);

  // (2) Before any initialize: the harness environment is the fact; with no fact at all the label is
  // `unknown` (a first-class label, not an absence).
  assert.deepEqual(proxyTelemetryHeaders({ env: {} }), {
    'X-Memda-Memory-Client': 'unknown', 'X-Memda-Memory-Surface': 'explicit',
  });
  assert.equal(proxyTelemetryHeaders({ env: { CLAUDECODE: '1' } })['X-Memda-Memory-Client'], 'claude');
  assert.equal(proxyTelemetryHeaders({ env: { CODEX_THREAD_ID: 't' } })['X-Memda-Memory-Client'], 'codex');

  // (3) The real header builder: the surface is the fixed explicit one, and a tools/call argument
  // that LOOKS like a telemetry override is not read.
  const parts = daemonRequestParts({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'search_memories',
      arguments: { 'X-Memda-Memory-Client': 'supervisor', 'X-Memda-Memory-Surface': 'health' },
      _meta: { telemetry: { client: 'supervisor' } },
    },
  });
  assert.equal(parts.headers['X-Memda-Memory-Surface'], 'explicit', 'a direct stdio call is the explicit surface');
  assert.equal(parts.headers['X-Memda-Memory-Client'], proxyTelemetryHeaders({ env: process.env })['X-Memda-Memory-Client']);

  // (4) The client's OWN initialize introduction wins over the environment fact.
  rememberClientInfo({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { clientInfo: { name: 'Codex CLI', version: '1' } } });
  assert.equal(daemonRequestParts({ jsonrpc: '2.0', id: 2, method: 'tools/list' }).headers['X-Memda-Memory-Client'], 'codex');
});
