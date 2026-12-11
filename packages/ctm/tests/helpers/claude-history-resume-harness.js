'use strict';

// The native wire proof:
// the durable form of the lead's probe (.scratch/claude-handoff/probe-native-tool-cycle.cjs).
//
// It drives the INSTALLED native Claude CLI, in a temporary HOME/CLAUDE_CONFIG_DIR/cwd, against the
// PRODUCTION oauth-proxy (packages/ctm/oauth-proxy.js) pointed at a loopback synthetic
// OpenAI-chat upstream. Nothing here mocks CTM: the proxy, the route registry, the lead-token table
// and the native resume protocol are the real modules. What is synthetic is only the provider
// (a recorded transcript, a fake upstream) -- so this qualifies the PROTOCOL and tool execution
// (history preservation, request shape, tool result round-trip, model selection on the wire), never
// the quality or availability of a commercial upstream.
//
// The child env is built by packages/shared/sandbox-cli-env.js `buildSandboxCliEnv`, so the
// PATH is rebuilt from an allow-list with fail-closed
// `gh`/`open`/`xdg-open` shims first, credential keys are dropped, and no browser/prompt is enabled,
// so the real CLI's startup `gh auth token` can never open a login (that incident is why this
// helper may not hand it an inherited environment).
//
// The CLI is resolved from an explicit environment variable or from the sandbox PATH -- never from a
// hardcoded user absolute path. When it is disabled or absent the caller SKIPS; a skip is not a
// qualification.

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { buildSandboxCliEnv, sandboxPath } = require('@memda/shared/sandbox-cli-env');
const { modelDeploymentsHash } = require('@memda/shared/coding-model-deployment');
const { claudeProjectDirForCwd } = require('../../lib/resume-cwd');
const oauthProxy = require('../../oauth-proxy');
const modelRoutes = require('../../lib/model-proxy/routes');
const modelTokens = require('../../lib/model-proxy/tokens');
const { pickPortNumber } = require('./server-fixture');

const ROUTED_WIRE_MODEL = 'deepseek-v4p1-flash';
const ROUTE_ALIAS = 'claude-native-proof';
const NATIVE_SOURCE_MODEL = 'claude-opus-5-5';
// What the synthetic upstream answers on the final (post-tool-result) request.
const COMPLETION_TEXT = 'SYNTHETIC_VERIFIED';
// Bounded lifecycle guards for a real CLI child and a real HTTP request; they bound a hang, they are
// never the verdict. Both exceed the fixture's tier hang guard on purpose.
const CHILD_HANG_GUARD_MS = 180000;
// The escalation step after CHILD_HANG_GUARD_MS: a child that ignores SIGTERM is SIGKILLed, so no
// guard can leave a process holding the temp root open. Bounded, never a synchronization sleep.
const CHILD_KILL_GRACE_MS = 5000;
// The synthetic history's markers, exported so the test asserts on the SAME strings the fixture wrote.
const SYNTHETIC = Object.freeze({
  summary: 'SYNTHETIC_SUMMARY_5931',
  toolResult: 'SYNTHETIC_TOOL_RESULT_8742',
  visibleText: 'SYNTHETIC_VISIBLE_1059',
  imageNote: 'SYNTHETIC_IMAGE_NOTE',
  // The exact valid 1x1 PNG from the already-passing probe (leading `iVBORw0KGgo` + a complete IHDR
  // and IDAT), never a truncated prefix.
  imagePayload: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRz4AAAAASUVORK5CYII=',
  thinkingText: 'synthetic private reasoning',
  thinkingSignature: 'synthetic-signature',
  historicalToolId: 'tool_fixture_1',
  freshReadFile: 'fresh-proof.txt',
  freshReadContents: 'SYNTHETIC_FRESH_READ_6284',
  freshToolCallId: 'call_fresh_read',
});

/**
 * The installed Claude CLI, or null. `CTM_CLAUDE_BIN` (an absolute path or a bare program name) is
 * honoured first; otherwise every directory of the sandbox PATH (the same rebuilt PATH the child
 * env gets -- node, /opt/homebrew/bin, /usr/local/bin, <realHome>/.local/bin) is searched. The
 * caller's own PATH is deliberately not consulted: it may hold a managed wrapper.
 */
function resolveClaudeCli({ env = process.env } = {}) {
  const explicit = typeof env.CTM_CLAUDE_BIN === 'string' ? env.CTM_CLAUDE_BIN.trim() : '';
  const candidates = [];
  if (explicit) {
    candidates.push(path.isAbsolute(explicit) ? explicit : null);
    for (const dir of sandboxPath({}).split(path.delimiter)) candidates.push(path.join(dir, explicit));
  } else {
    for (const dir of sandboxPath({}).split(path.delimiter)) candidates.push(path.join(dir, 'claude'));
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return fs.realpathSync(candidate);
    } catch { /* not this candidate: keep looking */ }
  }
  return null;
}

/** The `skip` value for `node:test`: false when the proof can run, otherwise the reason it cannot. */
function claudeNativeSkipReason({ env = process.env } = {}) {
  if (env.CTM_TEST_AGENT_LAUNCH_DISABLED === '1') {
    return 'real provider CLI disabled in the hermetic aggregate suite';
  }
  if (!resolveClaudeCli({ env })) {
    return 'installed Claude CLI is unavailable (set CTM_CLAUDE_BIN, or put claude on PATH)';
  }
  return false;
}

// The synthetic native transcript: one compacted session, in the order a real CLI wrote it. It
// carries every shape the proxy has to project onto an OpenAI-chat upstream -- the compact summary,
// a signed thinking block, a tool_use/tool_result pair, and a user turn holding an image plus text.
function writeSyntheticTranscript({ configDir, home, sessionId, cwd }) {
  const projectDir = claudeProjectDirForCwd(cwd, { homeDir: home });
  fs.mkdirSync(projectDir, { recursive: true });
  const at = '2026-10-24T00:00:00.000Z';
  let parent = null;
  const records = [];
  const record = (type, fields) => {
    const row = { type, uuid: crypto.randomUUID(), parentUuid: parent, sessionId, cwd, timestamp: at,
      version: '2.1.310', ...fields };
    records.push(row);
    parent = row.uuid;
    return row;
  };
  record('system', { subtype: 'compact_boundary', compactMetadata: { trigger: 'manual', preTokens: 90000, postTokens: 80 } });
  record('user', { isCompactSummary: true, message: { role: 'user',
    content: `This session continues a previous conversation. Summary: the retained test marker is ${SYNTHETIC.summary}.` } });
  record('assistant', { message: { id: 'msg_fixture_1', type: 'message', role: 'assistant', model: NATIVE_SOURCE_MODEL,
    content: [
      { type: 'thinking', thinking: SYNTHETIC.thinkingText, signature: SYNTHETIC.thinkingSignature },
      { type: 'tool_use', id: SYNTHETIC.historicalToolId, name: 'Read', input: { file_path: '/tmp/synthetic-note.txt' } },
    ], stop_reason: 'tool_use', usage: { input_tokens: 80, output_tokens: 20 } } });
  record('user', { message: { role: 'user',
    content: [{ type: 'tool_result', tool_use_id: SYNTHETIC.historicalToolId, content: SYNTHETIC.toolResult }] } });
  record('user', { message: { role: 'user', content: [{ type: 'text', text: SYNTHETIC.imageNote },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: SYNTHETIC.imagePayload } }] } });
  record('assistant', { message: { id: 'msg_fixture_2', type: 'message', role: 'assistant', model: NATIVE_SOURCE_MODEL,
    content: [{ type: 'text', text: `The note was read. ${SYNTHETIC.visibleText}` }],
    stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 20 } } });
  const transcript = path.join(projectDir, `${sessionId}.jsonl`);
  fs.writeFileSync(transcript, `${records.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return transcript;
}

function listenLoopback(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server) {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

// The synthetic OpenAI-chat upstream: it records every request verbatim (that recording IS the
// evidence) and answers the first turn with a real `Read` tool call for the caller's temp file, then
// completes once the tool result comes back. It never asserts: a mismatch is recorded, so a failing
// expectation is reported by the test instead of hanging an open request.
function startSyntheticChatUpstream({ freshFile }) {
  const state = { requests: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = { _unparsable: true }; }
      state.requests.push(body);
      const sawFreshResult = Array.isArray(body?.messages)
        && body.messages.some((message) => message.role === 'tool' && message.tool_call_id === SYNTHETIC.freshToolCallId);
      const offersRead = Array.isArray(body?.tools) && body.tools.some((tool) => tool.function?.name === 'Read');
      const wantsTool = !sawFreshResult && offersRead;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const chunk = (delta, extra = {}) => res.write(`data: ${JSON.stringify({ id: 'chatcmpl-claude-proof',
        object: 'chat.completion.chunk', model: body?.model, choices: [{ index: 0, delta, ...extra }] })}\n\n`);
      if (wantsTool) {
        chunk({ role: 'assistant', tool_calls: [{ index: 0, id: SYNTHETIC.freshToolCallId, type: 'function',
          function: { name: 'Read', arguments: JSON.stringify({ file_path: freshFile }) } }] });
        chunk({}, { finish_reason: 'tool_calls' });
        res.write(`data: ${JSON.stringify({ id: 'chatcmpl-claude-proof', object: 'chat.completion.chunk',
          model: body?.model, choices: [], usage: { prompt_tokens: 160, completion_tokens: 20, total_tokens: 180 } })}\n\n`);
        return res.end('data: [DONE]\n\n');
      }
      chunk({ role: 'assistant', content: COMPLETION_TEXT });
      chunk({}, { finish_reason: 'stop' });
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl-claude-proof', object: 'chat.completion.chunk',
        model: body?.model, choices: [], usage: { prompt_tokens: 160, completion_tokens: 4, total_tokens: 164 } })}\n\n`);
      return res.end('data: [DONE]\n\n');
    });
  });
  return listenLoopback(server).then((port) => ({ server, port, state }));
}

function deploymentFixture() {
  return {
    version: 1, providerId: ROUTE_ALIAS, routeId: ROUTE_ALIAS, wireModelId: ROUTED_WIRE_MODEL,
    identityId: 'synthetic/deepseek', factsRevision: 'd'.repeat(64), protocol: 'openai-chat',
    contextTokens: 1048576, inputTokens: null, maxOutputTokens: 4096, limitsSource: 'vendor',
    sourceKey: 'fixture', observedAt: '2026-10-24T00:00:00.000Z', inputModalities: ['text'],
    toolCalling: true, reasoningLevels: ['low', 'medium'],
  };
}

// Bound one child's exit wait: a child that ignores SIGTERM is SIGKILLed after `graceMs`, so a
// cleanup can never block on a process that refuses to die. The caller still awaits the real `close`.
function waitForChildExit(child, graceMs = CHILD_KILL_GRACE_MS) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      resolve();
    }, graceMs);
    child.once('close', () => { clearTimeout(timer); resolve(); });
  });
}

function spawnClaude(cli, args, { cwd, env, activeChildren }) {
  return new Promise((resolve) => {
    const child = spawn(cli, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    activeChildren.add(child);
    let stdout = '';
    let stderr = '';
    let termTimer = null;
    let killTimer = null;
    let settled = false;
    const append = (current, chunk) => (current + chunk.toString()).slice(-1_000_000);
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      activeChildren.delete(child);
      resolve(result);
    };
    child.stdout.on('data', (chunk) => { stdout = append(stdout, chunk); });
    child.stderr.on('data', (chunk) => { stderr = append(stderr, chunk); });
    child.on('error', (error) => {
      finish({ code: null, signal: null, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.on('close', (code, signal) => {
      finish({ code, signal, stdout, stderr });
    });
    // Hang guard, never the verdict: SIGTERM at the guard, then a BOUNDED SIGKILL
    // escalation, so a child that ignores SIGTERM still cannot outlive its own cleanup. Both timers
    // are cleared by the single settle above.
    termTimer = setTimeout(() => {
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, CHILD_KILL_GRACE_MS);
    }, CHILD_HANG_GUARD_MS);
  });
}

/**
 * One isolated native-Claude proof world: temp HOME/config/cwd, the synthetic transcript, the
 * synthetic chat upstream, the PRODUCTION oauth-proxy with one real route and one real lead token,
 * and a bounded child runner. Everything is torn down through `t.after` (or `close()`); no fixed
 * sleeps are used anywhere -- the child's own `close` event and `waitFor` conditions are the waits.
 */
async function createClaudeHistoryResumeHarness(t) {
  const cli = resolveClaudeCli();
  if (!cli) throw new Error('createClaudeHistoryResumeHarness: no Claude CLI resolved (skip first)');
  // realpathSync: macOS /tmp is /private/tmp, and Claude records the kernel-resolved cwd in its
  // project-path encoding.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-claude-history-')));
  const home = path.join(root, 'home');
  const configDir = path.join(home, '.claude');
  const cwd = path.join(root, 'work');
  let upstream = null;
  let proxyServer = null;
  const activeChildren = new Set();
  let closed = false;

  // Registered the moment the temp root exists, and tolerant of every partially-built stage: a throw
  // from any step below (upstream bind, proxy start, route/token registration) still releases the
  // servers, the children, the process-global route/token tables and the temp root itself.
  const cleanup = async () => {
    if (closed) return;
    closed = true;
    // Ask every owned child to stop, then WAIT for its real close (bounded by the SIGKILL escalation)
    // before the temp root it runs in is removed.
    for (const child of [...activeChildren]) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    }
    await Promise.all([...activeChildren].map((child) => waitForChildExit(child)));
    activeChildren.clear();
    await closeServer(proxyServer);
    await closeServer(upstream?.server);
    // The route/token tables are process-global production state; every file that registers into them
    // must leave them empty for the next file in the same process.
    modelTokens.resetTokens();
    modelRoutes.resetRoutes();
    fs.rmSync(root, { recursive: true, force: true });
  };
  t.after(cleanup);

  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });

  const sessionId = crypto.randomUUID();
  const freshFile = path.join(cwd, SYNTHETIC.freshReadFile);
  fs.writeFileSync(freshFile, SYNTHETIC.freshReadContents);
  const transcriptPath = writeSyntheticTranscript({ configDir, home, sessionId, cwd });

  upstream = await startSyntheticChatUpstream({ freshFile });
  const proxyPort = await pickPortNumber();
  const token = `ctml_${crypto.randomBytes(16).toString('hex')}`;
  const deployment = deploymentFixture();

  // The production proxy, in-process, on a brokered port, with the SAME loopback route contract
  // production registers (type/upstream_apis/base_url/reasoning_params/model_deployments + the
  // shared deployment hash), so the CLI's requests reach the synthetic upstream through the real
  // route selection and anthropic<->openai-chat conversion.
  proxyServer = await oauthProxy.start({
    port: proxyPort,
    adminSecret: 'claude-history-fixture-secret',
    dataDir: path.join(root, 'proxy-data'),
    resolveOauthToken: async () => ({ token: 'local-never-used', source: 'fixture' }),
  });
  modelRoutes.setRoutes([{
    id: ROUTE_ALIAS, type: 'openai-compatible', upstream_apis: ['openai-chat'],
    base_url: `http://127.0.0.1:${upstream.port}/v1`, headers: {},
    reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
    model_deployments: [deployment], metadata_revision: modelDeploymentsHash([deployment]),
    metadata_status: 'ready',
  }]);
  modelTokens.registerLeadToken({
    token, ctmSessionId: sessionId, aliases: [ROUTE_ALIAS],
    bindings: [{ alias: ROUTE_ALIAS, wireModelId: ROUTED_WIRE_MODEL, harness: 'claude-code',
      metadataRevision: deployment.factsRevision }],
    processGeneration: 2, providerThreadId: sessionId,
  });

  // An EXPLICIT minimal env -- never a spread of process.env. buildSandboxCliEnv strips only the
  // GH/OAuth credential keys, so an inherited ANTHROPIC_API_KEY, CLAUDE_CODE_CLIENT_CERT,
  // NODE_OPTIONS, proxy or provider token could otherwise reach the real CLI (and its own child
  // processes). PATH is not listed because the builder rebuilds it from its allow-list.
  const baseEnv = Object.freeze({
    HOME: home,
    TMPDIR: os.tmpdir(),
    LANG: 'en_US.UTF-8',
    SHELL: '/bin/sh',
    CTM_SANDBOX_CLI_GUARD: '1',
    CLAUDE_CONFIG_DIR: configDir,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${proxyPort}/r/${ROUTE_ALIAS}`,
    ANTHROPIC_AUTH_TOKEN: token,
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1048576',
    ANTHROPIC_DEFAULT_OPUS_MODEL: ROUTED_WIRE_MODEL,
    ANTHROPIC_DEFAULT_SONNET_MODEL: ROUTED_WIRE_MODEL,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: ROUTED_WIRE_MODEL,
    ANTHROPIC_DEFAULT_FABLE_MODEL: ROUTED_WIRE_MODEL,
    CLAUDE_CODE_SUBAGENT_MODEL: ROUTED_WIRE_MODEL,
  });
  const childEnv = () => buildSandboxCliEnv({ baseEnv });

  return {
    cli, root, home, configDir, cwd, sessionId, transcriptPath, freshFile, token, proxyPort,
    upstreamPort: upstream.port,
    /** Every parsed request body the synthetic upstream received, in arrival order. */
    requests: upstream.state.requests,
    runArgs(args) { return spawnClaude(cli, args, { cwd, env: childEnv(), activeChildren }); },
    /**
     * The exact one-turn protocol this proof qualifies: resume the canonical thread under the routed
     * model with only `Read` available, so the CLI has to execute a real tool and send its result on
     * the NEXT model request. The wait is the child's own `close` event: the turn cannot complete
     * before the upstream received and answered that second request, so the recordings are complete
     * once this settles.
     */
    async runResumeReadTurn({ prompt = `Read ${SYNTHETIC.freshReadFile} then reply ${COMPLETION_TEXT}.` } = {}) {
      const args = ['-p', prompt, '--resume', sessionId, '--model', ROUTED_WIRE_MODEL,
        '--tools', 'Read', '--allowedTools', 'Read', '--strict-mcp-config',
        '--mcp-config={"mcpServers":{}}', '--setting-sources', '', '--settings', '{"disableAllHooks":true}',
        '--output-format', 'json', '--max-turns', '3'];
      const result = await spawnClaude(cli, args, { cwd, env: childEnv(), activeChildren });
      let parsed = null;
      try { parsed = JSON.parse(result.stdout); } catch { parsed = null; }
      return { ...result, parsed };
    },
    close: cleanup,
  };
}

module.exports = {
  ROUTED_WIRE_MODEL,
  ROUTE_ALIAS,
  NATIVE_SOURCE_MODEL,
  COMPLETION_TEXT,
  SYNTHETIC,
  claudeNativeSkipReason,
  resolveClaudeCli,
  createClaudeHistoryResumeHarness,
};
