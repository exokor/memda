'use strict';
const { describe, it, test, after, before, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const childProcess = require('node:child_process');
const { codexStdioChildEnv } = require('../lib/stdio-proxy-env');
const { resolveAgentDir } = require('@memda/shared/repo-root.js');

// The live ~/.claude.json names the memda MCP server by the agent project's own
// directory name. DERIVED from the layout (packages/shared/repo-root.js) rather than
// re-spelled, per tools/layout-literal-lint.js — the refusal itself keys on the
// spawned SCRIPT's basename, so the name is only the fixture's readable label.
const MEMDA_MCP_SERVER = path.basename(resolveAgentDir(__dirname));

const originalHome = process.env.HOME;
const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-client-'));
const testClaudeDir = path.join(testHome, '.claude');
fs.mkdirSync(testClaudeDir, { recursive: true });
fs.writeFileSync(path.join(testClaudeDir, 'settings.json'), JSON.stringify({ mcpServers: {} }));
fs.writeFileSync(path.join(testHome, '.claude.json'), JSON.stringify({ mcpServers: {} }));
fs.writeFileSync(path.join(testClaudeDir, 'mcp.json'), JSON.stringify({ mcpServers: {} }));
fs.writeFileSync(path.join(testClaudeDir, '.credentials.json'), JSON.stringify({ mcpOAuth: {} }));
process.env.HOME = testHome;

const {
  loadMcpConfigs,
  StdioTransport,
  HttpTransport,
  getConnection,
  disconnectAll,
  getMcpLifecycleReport,
  listAllTools,
} = require('../skills/mcp-client');

after(() => {
  disconnectAll();
  if (originalHome == null) delete process.env.HOME;
  else process.env.HOME = originalHome;
  fs.rmSync(testHome, { recursive: true, force: true });
});

describe('mcp-client', () => {
  describe('loadMcpConfigs', () => {
    it('returns an object with server names as keys', () => {
      const configs = loadMcpConfigs();
      assert.strictEqual(typeof configs, 'object');
      assert.ok(configs !== null);
      // Each value should have a name property
      for (const [key, cfg] of Object.entries(configs)) {
        assert.strictEqual(cfg.name, key);
      }
    });
  });

  describe('StdioTransport', () => {
    it('stores config on construction', () => {
      const config = { name: 'test-server', command: 'node', args: ['--version'] };
      const transport = new StdioTransport(config);
      assert.strictEqual(transport.config.name, 'test-server');
      assert.strictEqual(transport.config.command, 'node');
      assert.strictEqual(transport.initialized, false);
      assert.strictEqual(transport.nextId, 1);
    });

    it('rejects pending requests and kills the process on disconnect', async () => {
      const transport = new StdioTransport({ name: 'test-server', command: 'node' });
      let killed = false;
      transport.process = {
        kill() { killed = true; },
      };

      const pending = new Promise((resolve) => {
        transport.pending.set(1, {
          resolve: () => {},
          reject: (err) => resolve(err),
        });
      });

      transport.disconnect();
      const err = await pending;
      assert.equal(killed, true);
      assert.equal(transport.process, null);
      assert.equal(transport.initialized, false);
      assert.equal(transport.pending.size, 0);
      assert.match(err.message, /disconnected/);
    });
  });

  describe('HttpTransport', () => {
    it('stores URL from config', () => {
      const config = { name: 'http-server', url: 'https://example.com/mcp', type: 'http' };
      const transport = new HttpTransport(config);
      assert.strictEqual(transport.url, 'https://example.com/mcp');
      assert.strictEqual(transport.initialized, false);
      assert.strictEqual(transport.nextId, 1);
      assert.deepStrictEqual(transport.authHeaders, {});
    });
  });

  describe('getConnection', () => {
    it('throws for unknown server name', async () => {
      await assert.rejects(
        () => getConnection('nonexistent-server-xyz-999'),
        /not found in config/
      );
    });
  });

  describe('disconnectAll', () => {
    it('clears connections without error', () => {
      // Should not throw even when there are no connections
      assert.doesNotThrow(() => disconnectAll());
    });
  });

  describe('listAllTools', () => {
    it('returns an array (may be empty if no servers reachable)', async () => {
      const tools = await listAllTools();
      assert.ok(Array.isArray(tools));
    });
  });

  describe('getMcpLifecycleReport', () => {
    it('returns a structured MCP health report', () => {
      const report = getMcpLifecycleReport();
      assert.strictEqual(typeof report.summary, 'string');
      assert.ok(Array.isArray(report.servers));
      assert.ok(Array.isArray(report.working));
      assert.ok(Array.isArray(report.failed));
    });
  });
});

// opts.envShape = 'inherit' (default: the child inherits this test process's full
// env, today's behaviour) | 'codex' (the child env is exactly what a Codex-launched
// stdio server would receive: the upstream 11-name allowlist plus opts.envVars
// names, resolved against the launcher env — see lib/stdio-proxy-env.js). The
// 'codex' shape is what let the missing MEMDA_API_TOKEN forwarding ship: a full
// inherit silently re-delivers any name Codex drops.
// A named constant (never a bare numeric literal — test hygiene) for the
// beat the no-daemon-request assertion waits so a straggler connection surfaces.
const NO_DAEMON_SETTLE_MS = 150;
// opts.toolName overrides the tools/call tool (default memda_delegate_implementation);
// opts.message overrides the whole JSON-RPC message written to the child (a batch
// is an array — the response then has id null);
// opts.daemonResult replaces the fake daemon's result body (default { content: [] });
// opts.expectNoDaemonRequest resolves on the response ALONE and asserts the fake
// daemon never received a request (the local refusal: nothing is forwarded).
async function invokeStdioDelegate(args, callerEnv, id, opts = {}) {
  let capturedResolve;
  let responseResolve;
  let capturedReject;
  let responseReject;
  let captured = false;
  let responseSeen = false;
  const capturedPromise = new Promise((resolve, reject) => { capturedResolve = resolve; capturedReject = reject; });
  const responsePromise = new Promise((resolve, reject) => { responseResolve = resolve; responseReject = reject; });
  let capturedHeaders = null;
  const fakeDaemon = http.createServer((req, res) => {
    capturedHeaders = req.headers;
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body);
        captured = true;
        capturedResolve(payload);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result: opts.daemonResult || { content: [] } }));
      } catch (error) {
        capturedReject(error);
        res.writeHead(400);
        res.end();
      }
    });
  });
  await new Promise((resolve, reject) => {
    fakeDaemon.once('error', reject);
    // Port 0, not a pre-chosen number: this daemon is in-process and binds BEFORE the child
    // that needs its port is spawned, so the live listener is the reservation. A leased number
    // (pickPortNumber) could already be held by another process when this bind runs -- the
    // recurring `listen EADDRINUSE 127.0.0.1:<leased port>` failure.
    fakeDaemon.listen(0, '127.0.0.1', resolve);
  });
  const { port } = fakeDaemon.address();

  // The launcher env: this test process's env minus the two caller-identity names
  // (same as today), then the caller's own values on top.
  const launcherEnv = { ...process.env };
  delete launcherEnv.CODEX_THREAD_ID;
  delete launcherEnv.CTM_SESSION_ID;
  Object.assign(launcherEnv, callerEnv);
  let childEnv;
  if (opts.envShape === 'codex') {
    // Codex builds the MCP child env from ITS OWN env (the launcher env), not from
    // ours: allowlist ∪ env_vars names, present keys only — nothing else.
    childEnv = codexStdioChildEnv(launcherEnv, opts.envVars);
  } else {
    childEnv = { ...launcherEnv };
  }
  // MEMDA_PORT / MEMDA_MCP_DAEMON_BREAKER are TEST PLUMBING (which fake daemon to
  // hit, breaker off) — they are not part of what any launcher forwards.
  childEnv.MEMDA_PORT = String(port);
  childEnv.MEMDA_MCP_DAEMON_BREAKER = '0';
  const child = spawn(process.execPath, [path.join(__dirname, '../bin/memda-mcp-stdio.js')], {
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let allStdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    allStdout += chunk;
    for (const line of stdout.split('\n').slice(0, -1)) {
      try {
        const message = JSON.parse(line);
        const wanted = Array.isArray(opts.message) ? null : id;
        if (message.id === wanted || (wanted === null && message.id === null)) {
          responseSeen = true;
          responseResolve(message);
        }
      } catch (error) {
        responseReject(new Error(`stdio child emitted invalid JSON: ${error.message}; line=${line.slice(0, 200)}`));
      }
    }
    stdout = stdout.split('\n').at(-1) || '';
  });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.once('error', (error) => { capturedReject(error); responseReject(error); });
  child.once('exit', (code, signal) => {
    const needCapture = !opts.expectNoDaemonRequest;
    if ((!captured && needCapture) || !responseSeen) {
      const reason = `stdio child exited early (code=${code}, signal=${signal || 'none'}); stdout=${stdout.slice(0, 200)}; stderr=${stderr.slice(0, 200)}`;
      const error = new Error(reason);
      capturedReject(error);
      responseReject(error);
    }
  });
  child.stdin.write(`${JSON.stringify(opts.message || {
    jsonrpc: '2.0', id, method: 'tools/call',
    params: { name: opts.toolName || 'memda_delegate_implementation', arguments: args },
  })}\n`);

  try {
    if (opts.expectNoDaemonRequest) {
      // The proxy refuses locally, so the response arrives with the
      // daemon never seeing a request. Give a straggler connection a beat to
      // surface, then assert zero captures.
      const response = await responsePromise;
      await new Promise((resolve) => setTimeout(resolve, NO_DAEMON_SETTLE_MS));
      assert.equal(captured, false, 'the fake daemon must receive ZERO requests when the proxy refuses locally');
      assert.equal(response.id, Array.isArray(opts.message) ? null : id, `stdio child failed: ${stderr}`);
      child.stdin.end();
      await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`stdio child exited ${code}: ${stderr}`)));
      });
      return { response, _headers: capturedHeaders, _stdoutAll: allStdout };
    }
    const [payload, response] = await Promise.all([capturedPromise, responsePromise]);
    assert.equal(response.id, id, `stdio child failed: ${stderr}`);
    child.stdin.end();
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`stdio child exited ${code}: ${stderr}`)));
    });
    return { ...payload, _headers: capturedHeaders, response };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await new Promise((resolve) => fakeDaemon.close(resolve));
  }
}

it('stdio delegation forwards caller identity to an isolated fake daemon', async () => {
  // Note: these cases pin IDENTITY forwarding, so each child now also gets a
  // MEMDA_API_TOKEN — the proxy's caller door otherwise refuses a
  // caller-context call locally and the daemon would never see the request.
  const codex = await invokeStdioDelegate({ prompt: 'codex' }, {
    CODEX_THREAD_ID: 'codex-caller', CTM_SESSION_ID: 'stale-ctm-session', MEMDA_API_TOKEN: 'identity-test-token',
  }, 91);
  assert.equal(codex.params.arguments.parent_agent_session_id, 'codex-caller');

  const claude = await invokeStdioDelegate({ prompt: 'claude' }, {
    CTM_SESSION_ID: 'claude-caller', MEMDA_API_TOKEN: 'identity-test-token',
  }, 92);
  assert.equal(claude.params.arguments.parent_agent_session_id, 'claude-caller');

  // The proxy's env-resolved identity ALWAYS wins over a supplied
  // `parent_agent_session_id` — a supplied value survives only when env resolved nothing.
  const explicit = await invokeStdioDelegate({ prompt: 'explicit', parent_agent_session_id: 'forged-lead-id' }, {
    CODEX_THREAD_ID: 'codex-caller', CTM_SESSION_ID: 'stale-ctm-session', MEMDA_API_TOKEN: 'identity-test-token',
  }, 93);
  assert.equal(explicit.params.arguments.parent_agent_session_id, 'codex-caller');

  // The "env resolved nothing" arm: identity and token BOTH absent. Before the fix the
  // supplied value rode the body to the daemon; the door fires first (no bearer)
  // and the call never leaves the proxy — the supplied value is now irrelevant
  // because the daemon is never asked.
  const emptyEnv = await invokeStdioDelegate({ prompt: 'empty-env', parent_agent_session_id: 'supplied-lead-id' }, {}, 94, { expectNoDaemonRequest: true });
  assert.equal(emptyEnv.response.error.code, -32001, 'no token means the proxy refuses before identity matters');
});

it('stdio proxy sends the Memda runtime bearer to the daemon and refuses locally without the token', async () => {
  const withToken = await invokeStdioDelegate({ prompt: 'bearer' }, {
    MEMDA_API_TOKEN: 'stdio-test-bearer-token',
  }, 95);
  assert.equal(withToken._headers.authorization, 'Bearer stdio-test-bearer-token');
  assert.ok(!JSON.stringify(withToken.params).includes('stdio-test-bearer-token'), 'the token must never ride the tool body');
  // A token-less proxy no longer forwards the doomed call for the
  // daemon to refuse with its generic text — it answers -32001 locally with the
  // true cause, and the daemon receives nothing.
  const withoutToken = await invokeStdioDelegate({ prompt: 'no-bearer' }, {
    MEMDA_API_TOKEN: '',
  }, 96, { expectNoDaemonRequest: true });
  assert.equal(withoutToken.response.error.code, -32001);
  assert.equal(withoutToken.response.error.message, 'caller_unauthenticated');
  // No env identity and no env token is
  // the external-lead shape, so the proxy tried the 0600 data-dir file and names why it did not answer
  // (the hermetic data dir has no config.json). A CTM-started env keeps proxy_token_missing.
  assert.equal(withoutToken.response.error.data.cause, 'token_file_missing');
  assert.match(withoutToken.response.error.data.next_step, /MEMDA_API_TOKEN is unset and .*config\.json has no memdaToken/);
});

// Credential exposure: the fake daemon listens on 127.0.0.1, so the loopback rule
// still delivers the bearer end-to-end; a non-loopback MEMDA_DAEMON_HOST (a LAN name — a real
// listener is impractical) must strip the Authorization header from the built headers, so
// MEMDA_API_TOKEN never leaves this machine in plaintext. The pure gate is pinned in
// tests/worker-delegate-args.test.js; here the real stdio child proves the loopback path.
// A non-loopback target now also yields the LOCAL non_loopback_daemon
// refusal — the proxy never forwards a caller-context call it cannot authenticate.
it('the bearer rides a 127.0.0.1 daemon, and a non-loopback MEMDA_DAEMON_HOST builds headers without it', async () => {
  const loopback = await invokeStdioDelegate({ prompt: 'loopback-bearer' }, {
    MEMDA_API_TOKEN: 'stdio-loopback-token', MEMDA_DAEMON_HOST: '127.0.0.1',
  }, 97);
  assert.equal(loopback._headers.authorization, 'Bearer stdio-loopback-token', 'the loopback daemon still receives the bearer');
  const { callerBearerHeader, PROXY_NEXT_STEPS } = require('../llm/worker-mcp-routing');
  const savedToken = process.env.MEMDA_API_TOKEN;
  try {
    process.env.MEMDA_API_TOKEN = 'stdio-nonloopback-token';
    // The exact expression proxyMcpMessage uses: hostname = daemonHostname() (MEMDA_DAEMON_HOST || 127.0.0.1).
    const hostname = 'daemon.example.test' || '127.0.0.1';
    assert.deepEqual(callerBearerHeader(hostname), {}, 'a non-loopback MEMDA_DAEMON_HOST gets NO Authorization header');
    assert.equal('Authorization' in callerBearerHeader(hostname), false, 'the token never leaves this machine');
  } finally {
    if (savedToken === undefined) delete process.env.MEMDA_API_TOKEN;
    else process.env.MEMDA_API_TOKEN = savedToken;
  }
  // The real proxy, pointed at a non-loopback MEMDA_DAEMON_HOST with the token set,
  // still refuses the caller-context call locally with non_loopback_daemon — the fix
  // withheld the header by design, and the door fires before any connection.
  const nonLoopback = await invokeStdioDelegate({ prompt: 'nonloopback-refusal' }, {
    MEMDA_API_TOKEN: 'stdio-nonloopback-token', MEMDA_DAEMON_HOST: 'daemon.example.test',
  }, 101, { expectNoDaemonRequest: true });
  assert.equal(nonLoopback.response.error.code, -32001);
  assert.equal(nonLoopback.response.error.data.cause, 'non_loopback_daemon');
  assert.equal(nonLoopback.response.error.data.next_step, PROXY_NEXT_STEPS.non_loopback_daemon);
});

// Spawn the real
// proxy with the env a CODEX-launched stdio server actually receives — the
// 11-name upstream allowlist plus the `env_vars` names read back from the
// block the real writer generates — instead of this process's full env. This
// is the blind spot that let the missing MEMDA_API_TOKEN forwarding ship:
// a full inherit re-delivers any name Codex drops.
let locksDir;
let prevLocksDir;
before(() => {
  // Save the prior value and restore it in after() (delete only when it was
  // undefined) — same pattern as tests/mcp-integration-tombstone.test.js, so a
  // host that exports MEMDA_LOCKS_DIR keeps it after this file runs.
  prevLocksDir = process.env.MEMDA_LOCKS_DIR;
  locksDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-client-locks-'));
  process.env.MEMDA_LOCKS_DIR = locksDir;
});
after(() => {
  if (locksDir) {
    fs.rmSync(locksDir, { recursive: true, force: true });
  }
  if (prevLocksDir === undefined) delete process.env.MEMDA_LOCKS_DIR;
  else process.env.MEMDA_LOCKS_DIR = prevLocksDir;
});

function readEnvVarsFromCodexConfig(cfgPath) {
  const text = fs.readFileSync(cfgPath, 'utf8');
  const block = text.match(/\[mcp_servers\."memda"\]\n[\s\S]*?(?=\n\[[^\n]+\]|$)/);
  assert.ok(block, `no managed memda block in ${cfgPath}: ${text}`);
  const line = block[0].match(/^env_vars\s*=\s*\[([^\]]*)\]$/m);
  assert.ok(line, `no env_vars line in the managed block: ${block[0]}`);
  return [...line[1].matchAll(/"([^"\\]*(?:\\.[^"\\]*)*)"/g)].map((m) => m[1]);
}

it('Codex-shaped proxy env carries the bearer: token present forwards it, token absent is refused locally, worker-shaped env stays token-less', async () => {
  const { ensureMcpIntegrations } = require('../lib/mcp-integration');
  const { PROXY_NEXT_STEPS } = require('../llm/worker-mcp-routing');
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-client-codex-'));
  try {
    // Generate the real managed block with the real writer (temp HOME only — the
    // live ~/.codex/config.toml is never touched). Same options shape the
    // tombstone test's codexOpts/opts use.
    fs.writeFileSync(path.join(codexHome, '.claude.json'), JSON.stringify({ mcpServers: {} }));
    fs.mkdirSync(path.join(codexHome, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(codexHome, '.codex', 'config.toml'), '');
    const results = await ensureMcpIntegrations(3457, {
      homeDir: codexHome, includeAgentInstructions: false, includeProjectConfigs: false, stdioScript: '/tmp/memda-mcp-stdio.js',
    });
    assert.equal(results.find((r) => r.tool === 'Codex').action, 'added');
    const envVars = readEnvVarsFromCodexConfig(path.join(codexHome, '.codex', 'config.toml'));
    assert.ok(envVars.includes('MEMDA_API_TOKEN'), `the generated block must forward the bearer by name: ${JSON.stringify(envVars)}`);

    // Case 1: launcher env holds the token → the proxy presents the bearer.
    const withToken = await invokeStdioDelegate({ prompt: 'codex-bearer' }, {
      CTM_SESSION_ID: 'codex-lead-id', MEMDA_API_TOKEN: 'test-bearer-codex',
    }, 98, { envShape: 'codex', envVars });
    assert.equal(withToken._headers.authorization, 'Bearer test-bearer-codex',
      'the real proxy, launched with exactly the env Codex builds, sends the runtime bearer');
    assert.equal(withToken.params.arguments.parent_agent_session_id, 'codex-lead-id');

    // Cases 2 and 3: a launcher env with EVERY token key absent. Assigning
    // undefined over an ambient key makes codexStdioChildEnv skip it, so these
    // cases stay honest even on a host that exports a token.
    const bareLauncherEnv = { MEMDA_API_TOKEN: undefined, MEMDA_CTM_TOKEN: undefined, CTM_TOKEN: undefined, CTM_API_TOKEN: undefined };

    // Case 2: a Codex lead's launcher env WITHOUT the token —
    // the proxy refuses LOCALLY with cause proxy_token_missing and the daemon
    // receives ZERO requests (before the fix it forwarded the doomed call bare and
    // the daemon door answered with its generic, false-for-this-caller text).
    const withoutToken = await invokeStdioDelegate({ prompt: 'no-token' }, {
      CTM_SESSION_ID: 'codex-lead-id', ...bareLauncherEnv,
    }, 99, { envShape: 'codex', envVars, expectNoDaemonRequest: true });
    assert.equal(withoutToken.response.error.code, -32001);
    assert.equal(withoutToken.response.error.message, 'caller_unauthenticated');
    assert.equal(withoutToken.response.error.data.cause, 'proxy_token_missing');
    assert.equal(withoutToken.response.error.data.next_step, PROXY_NEXT_STEPS.proxy_token_missing);

    // Case 3: a WORKER-shaped launcher env (all four token keys absent —
    // the agent-presets strip) forwards by name and still grants the worker
    // nothing: the same local refusal, cause proxy_token_missing.
    const worker = await invokeStdioDelegate({ prompt: 'worker-shaped' }, {
      CTM_SESSION_ID: 'worker-session', ...bareLauncherEnv,
    }, 100, { envShape: 'codex', envVars, expectNoDaemonRequest: true });
    assert.equal(worker.response.error.data.cause, 'proxy_token_missing',
      'a worker-shaped launcher env (all token keys absent) yields no bearer — refused locally');
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

// memda_memory_status through the
// real proxy reports the truthful caller_bearer/caller_id_source fields in the
// transport block — merged into BOTH structuredContent and the JSON text part —
// and the token value appears nowhere in the payload.
it('memda_memory_status through the proxy reports caller_bearer/caller_id_source, never the token', async () => {
  const memoryStatusResult = {
    structuredContent: { ok: true },
    content: [{ type: 'text', text: '{"ok":true}' }],
  };

  // Token-less proxy: bearer absent, identity from CTM_SESSION_ID.
  const absent = await invokeStdioDelegate({}, {
    CTM_SESSION_ID: 'status-lead-1',
  }, 110, { toolName: 'memda_memory_status', daemonResult: memoryStatusResult });
  assert.equal(absent.response.result.structuredContent.transport.caller_bearer, 'absent');
  assert.equal(absent.response.result.structuredContent.transport.caller_id_source, 'CTM_SESSION_ID');
  const absentText = JSON.parse(absent.response.result.content[0].text);
  assert.equal(absentText.transport.caller_bearer, 'absent', 'the JSON text part carries the same transport merge');
  assert.equal(absentText.transport.caller_id_source, 'CTM_SESSION_ID');
  assert.equal(absent._headers.authorization, undefined, 'no header was sent (memory_status needs none)');

  // Token-holding proxy: bearer present; the token value never reaches the wire.
  const present = await invokeStdioDelegate({}, {
    CTM_SESSION_ID: 'status-lead-2', MEMDA_API_TOKEN: 'status-proxy-token',
  }, 111, { toolName: 'memda_memory_status', daemonResult: memoryStatusResult });
  assert.equal(present.response.result.structuredContent.transport.caller_bearer, 'present');
  assert.equal(present.response.result.structuredContent.transport.caller_id_source, 'CTM_SESSION_ID');
  assert.ok(!JSON.stringify(present.response).includes('status-proxy-token'),
    'the token value must never appear in the status response');
  assert.ok(!JSON.stringify(present.response).includes('status-lead-2'),
    'the caller id value must never appear in the status response');
});

// Meta-test: a batch of 50 caller-context tools/call items with no
// token → ONE response with id null and cause proxy_token_missing, the daemon
// receiving ZERO requests — no socket, no breaker accounting, no fan-out.
it('meta: a 50-item batch of caller-context calls with no token gets one local refusal, zero daemon requests', async () => {
  const batch = Array.from({ length: 50 }, (_, i) => ({
    jsonrpc: '2.0', id: 200 + i, method: 'tools/call',
    params: { name: 'memda_delegate_implementation', arguments: { prompt: `item-${i}` } },
  }));
  const refused = await invokeStdioDelegate({}, {
    CTM_SESSION_ID: 'batch-lead',
  }, null, { message: batch, expectNoDaemonRequest: true });
  assert.equal(refused.response.id, null, 'a batch answers ONE response with id null');
  assert.equal(refused.response.error.code, -32001);
  assert.equal(refused.response.error.message, 'caller_unauthenticated');
  assert.equal(refused.response.error.data.cause, 'proxy_token_missing');
});

// A CTM refusal
// wrapped by ctm-context-client's _wrapCtmDelegateError keeps the parsed CTM body on err.body
// (with its next_step). The mcp-server tools/call catch must render that next_step instead of
// dropping it, so a lead that reads the returned error still learns the required next move.
// `memda_landing_status` is a thin pass-through to ctmContextClient.landingStatus with no catch
// of its own, so stubbing that ONE call drives the real tool-call error path end to end.
it('the mcp-server tools/call catch renders err.body.next_step; without it the text is unchanged', async () => {
  const { handleMcpMessage } = require('../mcp-server');
  const ctmContextClient = require('../memory/ctm-context-client');
  const originalLandingStatus = ctmContextClient.landingStatus;
  const baseMessage = 'caller_unauthenticated: this route needs the CTM runtime bearer';
  const nextStep = 'call it through the Memda MCP tools, not directly.';
  try {
    // Arm 1: a wrapped CTM error carrying body.next_step -> the rendered text gains a next_step line.
    const wrapped = new Error(baseMessage);
    wrapped.code = 'caller_unauthenticated';
    wrapped.body = { error: 'caller_unauthenticated', detail: 'this route needs the CTM runtime bearer', next_step: nextStep };
    ctmContextClient.landingStatus = async () => { throw wrapped; };
    const withNextStep = await handleMcpMessage({
      jsonrpc: '2.0', id: 700, method: 'tools/call',
      params: { name: 'memda_landing_status', arguments: {} },
    }, {});
    assert.equal(withNextStep.response.result.isError, true);
    assert.equal(
      withNextStep.response.result.content[0].text,
      `Error: ${baseMessage}\nnext_step: ${nextStep}`,
    );

    // Arm 2: a wrapped CTM error with NO next_step on the body -> the text is unchanged.
    const bare = new Error(baseMessage);
    bare.code = 'caller_unauthenticated';
    bare.body = { error: 'caller_unauthenticated', detail: 'this route needs the CTM runtime bearer' };
    ctmContextClient.landingStatus = async () => { throw bare; };
    const withoutNextStep = await handleMcpMessage({
      jsonrpc: '2.0', id: 701, method: 'tools/call',
      params: { name: 'memda_landing_status', arguments: {} },
    }, {});
    assert.equal(withoutNextStep.response.result.content[0].text, `Error: ${baseMessage}`);
  } finally {
    ctmContextClient.landingStatus = originalLandingStatus;
  }
});

// ---------------------------------------------------------------------------
// Class-level pin: a TEST PROCESS must never spawn the LIVE memda MCP stdio
// proxy. That config comes from the developer's own ~/.claude/mcp.json, so its
// child is the active install's daemon-backed proxy — a process that never exits,
// which can hang a runner indefinitely and hold a test slot. skills/mcp-client.js
// refuses it before any spawn; the two cases below pin the refusal and pin that a
// stdio server with any other script name is still spawned exactly as before.
// ---------------------------------------------------------------------------

// The stub is spawned in place of the proxy: it writes a spawn marker as its
// FIRST statement and then never exits on its own (it holds its stdin pipe open),
// so a spawn that should not have happened is both provable (the marker) and loud
// (the run hangs rather than passing quietly).
const STUB_STDIO_SERVER_SOURCE = [
  "'use strict';",
  "const fs = require('node:fs');",
  "fs.writeFileSync(process.env.STUB_SPAWN_MARKER, process.argv[1] + '\\n');",
  "process.stdin.setEncoding('utf8');",
  "let buffer = '';",
  "process.stdin.on('data', (chunk) => {",
  "  buffer += chunk;",
  "  const lines = buffer.split('\\n');",
  "  buffer = lines.pop() || '';",
  "  for (const line of lines) {",
  "    if (!line.trim()) continue;",
  "    const message = JSON.parse(line);",
  "    if (message.id === undefined) continue;",
  "    const result = message.method === 'tools/list' ? { tools: [{ name: 'stub_tool' }] } : {};",
  "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');",
  "  }",
  "});",
  '',
].join('\n');

describe('getConnection in a test process', () => {
  const MCP_CLIENT_PATH = require.resolve('../skills/mcp-client');
  const savedHome = process.env.HOME;
  const savedNetworkMode = process.env.CTM_NETWORK_MODE;
  const savedSpawn = childProcess.spawn;
  const spawnCalls = [];
  let home;
  let markerPath;
  let proxyStubPath;
  let otherStubPath;
  let mcpModule;
  let cachedModule;

  before(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-refusal-')));
    const stubDir = path.join(home, 'stub-servers');
    fs.mkdirSync(stubDir, { recursive: true });
    proxyStubPath = path.join(stubDir, 'memda-mcp-stdio.js');
    otherStubPath = path.join(stubDir, 'other-mcp-server.js');
    fs.writeFileSync(proxyStubPath, STUB_STDIO_SERVER_SOURCE);
    fs.writeFileSync(otherStubPath, STUB_STDIO_SERVER_SOURCE);
    markerPath = path.join(home, 'spawned.txt');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'mcp.json'), JSON.stringify({
      mcpServers: {
        [MEMDA_MCP_SERVER]: {
          command: process.execPath,
          args: [proxyStubPath],
          env: { STUB_SPAWN_MARKER: markerPath },
        },
        'other-server': {
          command: process.execPath,
          args: [otherStubPath],
          env: { STUB_SPAWN_MARKER: markerPath },
        },
      },
    }));
    // HOME must be set BEFORE the require: mcp-client.js captures CLAUDE_DIR at
    // module load. CTM_NETWORK_MODE must not be local-only, or loadMcpConfigs()
    // returns {} before it reads any config file.
    process.env.HOME = home;
    delete process.env.CTM_NETWORK_MODE;
    // A recording spawn (delegating to the real one) must be in place BEFORE the
    // require below — mcp-client.js destructures `spawn` at module load. It is the
    // deterministic not-spawned proof: the refusal must land before
    // child_process.spawn is reached at all, not after a spawn the caller kills.
    childProcess.spawn = function recordingSpawn(...args) {
      spawnCalls.push(args);
      return savedSpawn.apply(this, args);
    };
    cachedModule = require.cache[MCP_CLIENT_PATH];
    delete require.cache[MCP_CLIENT_PATH];
    mcpModule = require('../skills/mcp-client');
  });

  after(() => {
    try {
      mcpModule?.disconnectAll();
    } catch { /* expected: disconnectAll kills any stub child it still holds — a child that already exited makes that a no-op, never a test failure */ }
    childProcess.spawn = savedSpawn;
    if (cachedModule) require.cache[MCP_CLIENT_PATH] = cachedModule;
    else delete require.cache[MCP_CLIENT_PATH];
    if (savedHome == null) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedNetworkMode == null) delete process.env.CTM_NETWORK_MODE;
    else process.env.CTM_NETWORK_MODE = savedNetworkMode;
    fs.rmSync(home, { recursive: true, force: true });
  });

  beforeEach(() => { spawnCalls.length = 0; });

  it('refuses a stdio config whose script is memda-mcp-stdio.js, without spawning it', async () => {
    await assert.rejects(
      () => mcpModule.getConnection(MEMDA_MCP_SERVER),
      (err) => {
        assert.equal(err.code, 'MCP_TEST_LIVE_SPAWN_REFUSED');
        assert.ok(err.message.includes(`"${MEMDA_MCP_SERVER}"`), err.message);
        assert.match(err.message, /a test process may not spawn the live memda MCP stdio proxy/);
        assert.match(err.message, /enableMcpTools: false/);
        assert.match(err.message, /mcpClient/);
        return true;
      }
    );
    assert.equal(spawnCalls.length, 0, 'the refusal must land before child_process.spawn is reached');
    assert.equal(fs.existsSync(markerPath), false, 'the proxy stub must never have run');
  });

  it('still spawns and connects a stdio server whose script is not the memda proxy', async () => {
    const conn = await mcpModule.getConnection('other-server');
    try {
      assert.equal(spawnCalls.length, 1);
      // The stub writes its marker before it answers the initialize handshake, so
      // the connection resolving is the barrier that makes the marker readable.
      assert.equal(fs.readFileSync(markerPath, 'utf8').trim(), otherStubPath);
      assert.deepEqual(await conn.listTools(), [{ name: 'stub_tool' }]);
    } finally {
      conn.disconnect();
    }
  });
});

// ---------------------------------------------------------------------------
// The option-aware `{ config, cacheKey }` surface. Two scopes are two processes, a
// cacheKey re-uses its own live process, callMcpTool forwards the same options, and
// a no-option call still takes the plain loader path. This is mcp-client's own
// per-session connection contract, so it is pinned here.
// ---------------------------------------------------------------------------

const PER_SESSION_STUB_SOURCE = [
  "'use strict';",
  "const fs = require('node:fs');",
  "fs.appendFileSync(process.env.PER_SESSION_SPAWN_MARKER, process.pid + '\\n');",
  "process.stdin.setEncoding('utf8');",
  "let buffer = '';",
  "process.stdin.on('data', (chunk) => {",
  "  buffer += chunk;",
  "  const lines = buffer.split('\\n');",
  "  buffer = lines.pop() || '';",
  "  for (const line of lines) {",
  "    if (!line.trim()) continue;",
  "    const message = JSON.parse(line);",
  "    if (message.id === undefined) continue;",
  "    let result = {};",
  "    if (message.method === 'tools/list') result = { tools: [{ name: 'new_page' }] };",
  "    else if (message.method === 'tools/call') result = { content: [{ type: 'text', text: JSON.stringify({ argv: process.argv.slice(2) }) }] };",
  "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');",
  "  }",
  "});",
  '',
].join('\n');

test('a supplied { config, cacheKey } connection is per-scope, re-used, and callMcpTool forwards it', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-scoped-'));
  const serverPath = path.join(tmp, 'scoped-mcp-stub.js');
  const markerPath = path.join(tmp, 'spawns.txt');
  fs.writeFileSync(serverPath, PER_SESSION_STUB_SOURCE);
  const previousMarker = process.env.PER_SESSION_SPAWN_MARKER;
  process.env.PER_SESSION_SPAWN_MARKER = markerPath;
  const mcpModule = require('../skills/mcp-client');
  const config = { command: process.execPath, args: [serverPath, '--token-file', path.join(tmp, 'tok')] };
  const spawnedPids = () => (fs.existsSync(markerPath)
    ? fs.readFileSync(markerPath, 'utf8').trim().split('\n').filter(Boolean)
    : []);
  try {
    const first = await mcpModule.getConnection('ctm-chrome', { config, cacheKey: 'ctm-chrome#scope-a' });
    const second = await mcpModule.getConnection('ctm-chrome', { config, cacheKey: 'ctm-chrome#scope-b' });
    assert.notStrictEqual(first, second, 'each scope owns its own connection');
    assert.equal(spawnedPids().length, 2, `two scopes must be two processes: ${JSON.stringify(spawnedPids())}`);
    assert.notStrictEqual(spawnedPids()[0], spawnedPids()[1]);
    // The same cacheKey re-uses its live process.
    assert.strictEqual(await mcpModule.getConnection('ctm-chrome', { config, cacheKey: 'ctm-chrome#scope-a' }), first);
    assert.equal(spawnedPids().length, 2, 'a cached cacheKey spawns nothing new');
    // callMcpTool carries the same options through to the call.
    const result = await mcpModule.callMcpTool('ctm-chrome', 'new_page', {}, { config, cacheKey: 'ctm-chrome#scope-c' });
    assert.deepEqual(JSON.parse(result.content[0].text).argv, ['--token-file', path.join(tmp, 'tok')]);
    // No options: the plain loader path is unchanged (this file's fake HOME names no such server).
    await assert.rejects(() => mcpModule.getConnection('ctm-chrome'), /not found in config/);
    assert.strictEqual(mcpModule.disconnect('ctm-chrome#scope-b', 'ctm-chrome'), true);
    assert.equal(mcpModule.getActiveConnections().has('ctm-chrome#scope-b'), false);
    assert.equal(mcpModule.getActiveConnections().has('ctm-chrome#scope-a'), true, 'the other scope is untouched');
  } finally {
    if (previousMarker === undefined) delete process.env.PER_SESSION_SPAWN_MARKER;
    else process.env.PER_SESSION_SPAWN_MARKER = previousMarker;
    mcpModule.disconnectAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
