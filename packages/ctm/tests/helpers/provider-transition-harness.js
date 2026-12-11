'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { codexWorkerProviderArgs } = require('../../lib/codex-launch-health');
// The real `codex` children get the
// sandbox env (see isolatedEnv below).
const { buildSandboxCliEnv, sandboxPath } = require('@memda/shared/sandbox-cli-env');
const { waitFor } = require('../../../../tools/wait-for');
// The isolated
// authenticated CTM proxy the forked Codex target talks to, plus the real route/token registries.
const oauthProxy = require('../../oauth-proxy');
const routesMod = require('../../lib/model-proxy/routes');
const tokensMod = require('../../lib/model-proxy/tokens');
const { modelDeploymentsHash } = require('@memda/shared/coding-model-deployment');

// Reconciliation: the version probe (codexVersion/codexBinaryPath in the slow probe
// file) and the binary this fixture SPAWNS must be the same install. A hardcoded absolute path can
// disagree with the child's own `codex` resolution: a raw inherited PATH can name one install while
// the fixture executes another — and a
// sandboxed child resolves `codex` through the REBUILT PATH (packages/shared/sandbox-cli-env sandboxPath),
// never the inherited one. Resolve ONCE here, in the same order every child sees, and export it so
// every probe in the slow file names exactly the binary that ran. The absolute default stays as the
// explicit fallback for a host that keeps its install outside the sandbox PATH tail.
const CODEX_FALLBACK = '/opt/homebrew/bin/codex';
function resolveCodexBinary() {
  for (const dir of String(sandboxPath({}) || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, 'codex');
    try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* keep looking */ }
  }
  return CODEX_FALLBACK;
}
const CODEX = resolveCodexBinary();
const MODEL = 'deepseek-v4p1-flash';
const LARGE_USAGE = { input_tokens: 426762, output_tokens: 100, total_tokens: 426862,
  input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };

function response(res, usage) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const id = `resp_${process.pid}_${Date.now()}`;
  const item = { type: 'message', id: `${id}_msg`, role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: 'fixture complete', annotations: [] }] };
  const send = (type, fields) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  send('response.created', { response: { id, status: 'in_progress', output: [] } });
  send('response.output_item.done', { output_index: 0, item });
  send('response.completed', { response: { id, status: 'completed', output: [item], usage } });
  res.end();
}

function makeCatalog(model, context) {
  return { models: [{ slug: model, display_name: model, description: 'isolated provider fixture',
    supported_reasoning_levels: [{ effort: 'medium', description: 'medium' }], default_reasoning_level: 'medium',
    shell_type: 'unified_exec', visibility: 'list', supported_in_api: true, priority: 1,
    support_verbosity: false, supports_reasoning_summary_parameter: false,
    truncation_policy: { mode: 'tokens', limit: 10000 }, experimental_supported_tools: [],
    apply_patch_tool_type: 'freeform', supports_search_tool: false, input_modalities: ['text'],
    context_window: context, max_context_window: context, base_instructions: 'fixture instructions' }] };
}

function readRolloutEvents(home) {
  const result = [];
  const visit = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.name.endsWith('.jsonl')) {
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
          if (!line.trim()) continue;
          try { result.push(JSON.parse(line)); } catch { /* incomplete trailing record */ }
        }
      }
    }
  };
  visit(path.join(home, 'sessions'));
  return result;
}

function readRolloutFiles(home) {
  const files = [];
  const visit = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.name.endsWith('.jsonl')) {
        const raw = fs.readFileSync(file, 'utf8');
        const events = [];
        for (const line of raw.split('\n')) {
          if (!line.trim()) continue;
          try { events.push(JSON.parse(line)); } catch { /* incomplete trailing record */ }
        }
        files.push({ file, events, sha256: crypto.createHash('sha256').update(raw).digest('hex') });
      }
    }
  };
  visit(path.join(home, 'sessions'));
  return files;
}

// buildSandboxCliEnv rebuilds PATH itself, so the inherited PATH key this
// fixture used to carry is gone; every other key it set is kept.
function isolatedEnv(root, home, port) {
  const proxy = `http://127.0.0.1:${port}`;
  return buildSandboxCliEnv({
    baseEnv: {
      HOME: root, CODEX_HOME: home, TMPDIR: os.tmpdir(),
      HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy,
      NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
      CTM_WORKER_TOKEN: 'wp0-local-only', CTM_TEST_AGENT_LAUNCH_DISABLED: '',
    },
  });
}

// `timeoutMs` below is a /* hang guard */ for a real CLI child: it kills the process, it is not the
// verdict.
function runProcess(args, { cwd, env, timeoutMs = 180000, input, activeChildren } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(CODEX, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    activeChildren?.add(child);
    let stdout = '', stderr = '', finished = false;
    const appendBounded = (current, chunk) => (current + chunk.toString()).slice(-2_000_000);
    const finish = (err, result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (err) reject(err); else resolve(result);
    };
    child.stdout.on('data', (chunk) => { stdout = appendBounded(stdout, chunk); });
    child.stderr.on('data', (chunk) => { stderr = appendBounded(stderr, chunk); });
    child.on('error', (err) => finish(err));
    child.on('close', (code, signal) => { activeChildren?.delete(child); finish(null, { code, signal, stdout, stderr }); });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      const killTimer = setTimeout(() => child.kill('SIGKILL'), 2000);
      child.once('close', () => clearTimeout(killTimer));
    }, timeoutMs);
    if (input) child.stdin.end(input); else child.stdin.end();
  });
}

function startAppServer(harness) {
  const child = spawn(CODEX, ['app-server', ...harness.codexArgs(null)], {
    cwd: harness.cwd, env: harness.env, stdio: ['pipe', 'pipe', 'pipe'],
  });
  harness.activeChildren.add(child);
  const messages = [];
  let stderrTail = '';
  child.stderr.on('data', (chunk) => { stderrTail = (stderrTail + chunk.toString()).slice(-200000); });
  const waiters = new Set();
  let buffer = '';
  let closeError = null;
  const failWaiters = (error) => {
    closeError = error;
    for (const waiter of [...waiters]) waiter.fail(error);
  };
  child.on('error', (error) => failWaiters(error));
  child.on('close', (code, signal) => {
    harness.activeChildren.delete(child);
    failWaiters(new Error(`app-server closed before awaited message (code=${code}, signal=${signal}): ${stderrTail}`));
  });
  child.stdin.on('error', (error) => failWaiters(error));
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    if (Buffer.byteLength(buffer) > 1_000_000) {
      failWaiters(new Error(`app-server JSONL frame exceeded 1 MiB: ${stderrTail}`));
      buffer = '';
      return;
    }
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let value;
      try { value = JSON.parse(line); } catch { value = { _raw: line }; }
      if (messages.length < 10000) messages.push(value);
      for (const waiter of [...waiters]) if (waiter(value)) waiters.delete(waiter);
    }
  });
  let nextId = 1;
  return {
    child, messages, get stderrTail() { return stderrTail; },
    send(method, params) { const id = nextId++; child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); return id; },
    notify(method, params) { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`); },
    respond(id, result) { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`); },
    waitFor(predicate, timeoutMs = 30000) {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);
      if (closeError) return Promise.reject(closeError);
      return new Promise((resolve, reject) => {
        let done = false;
        const finish = (value) => { if (done) return; done = true; clearTimeout(timer); waiters.delete(check); resolve(value); };
        const check = (message) => { if (predicate(message)) { finish(message); return true; } return false; };
        check.fail = (error) => { if (done) return; done = true; clearTimeout(timer); waiters.delete(check); reject(error); };
        const timer = setTimeout(() => finish(null), timeoutMs);
        waiters.add(check);
      });
    },
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) { harness.activeChildren.delete(child); return; }
      child.kill('SIGTERM');
      // Wait on the process's own terminal event -- the caller's hang guard bounds the wait, not
      // a shortened 5 s verdict. A child that outlives its SIGTERM is still in activeChildren, so the
      // t.after cleanup SIGKILLs it.
      await waitFor(() => child.exitCode !== null || child.signalCode !== null,
        { label: 'provider-transition app-server exit after SIGTERM' });
      harness.activeChildren.delete(child);
    },
  };
}

async function initializeAppServer(server) {
  const requestId = server.send('initialize', { clientInfo: { name: 'wp0-provider-transition', version: '1' }, capabilities: {} });
  const initialized = await server.waitFor((message) => message.id === requestId, 10000);
  if (!initialized || initialized.error) throw new Error(`app-server initialize failed: ${JSON.stringify(initialized)} exit=${server.child.exitCode} stderr=${server.stderrTail} messages=${JSON.stringify(server.messages.slice(0, 5))}`);
  server.notify('initialized', {});
}

async function createHarness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-transition-'));
  const home = path.join(root, 'codex-home');
  const cwd = path.join(root, 'cwd');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const requests = [];
  const requestWaiters = new Set();
  const activeChildren = new Set();
  let usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2,
    input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
  let failResponses = false;
  let failedResponsesServed = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch { /* retain empty parsed body */ }
      // The raw request TEXT travels with the parsed body, because the proof reads the
      // exact bytes the provider received (a re-serialized parse could hide a forwarded declaration
      // behind key order or escaping), so both are captured together.
      requests.push({ method: req.method, path: req.url, body, raw });
      for (const waiter of [...requestWaiters]) if (waiter(requests.at(-1))) requestWaiters.delete(waiter);
      if (req.url.endsWith('/responses')) {
        if (failResponses) {
          failedResponsesServed += 1;
          res.writeHead(500, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: { message: 'isolated upstream failure', type: 'server_error' } }));
        }
        return response(res, usage);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  fs.writeFileSync(path.join(home, 'config.toml'), `openai_base_url = ${JSON.stringify(`${baseUrl}/v1`)}\n`);
  server.on('connect', (_request, socket) => {
    // The native source fixture uses the local openai_base_url above. Any accidental public
    // HTTPS destination is rejected at the local proxy and never receives a network tunnel.
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  });
  const codexArgs = (model) => codexWorkerProviderArgs({ proxyPort: port, alias: 'wp0', model });
  const nativeArgsFor = (model) => ['exec', '--skip-git-repo-check', '--json', '-m', model,
    '-c', `openai_base_url="${baseUrl}/v1"`];
  const writeCatalog = (model, context) => {
    const filename = path.join(root, `models-${model}.json`);
    fs.writeFileSync(filename, JSON.stringify(makeCatalog(model, context)));
    return filename;
  };
  const argsFor = (model, { catalog, contextOverride } = {}) => {
    const args = ['exec', '--skip-git-repo-check', '--json', ...codexArgs(model)];
    if (catalog) args.push('-c', `model_catalog_json=${JSON.stringify(catalog)}`);
    if (contextOverride) args.push('-c', `model_context_window=${contextOverride}`);
    return args;
  };
  t.after(async () => {
    for (const child of [...activeChildren]) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        const timer = setTimeout(() => { child.kill('SIGKILL'); }, 2000);
        child.once('close', () => { clearTimeout(timer); resolve(); });
      });
    }
    activeChildren.clear();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { root, home, cwd, port, baseUrl, requests, get usage() { return usage; }, set usage(v) { usage = v; },
    get failResponses() { return failResponses; }, set failResponses(v) { failResponses = !!v; },
    get failedResponsesServed() { return failedResponsesServed; },
    waitForRequest(predicate, timeoutMs = 30000) {
      const found = requests.find(predicate);
      if (found) return Promise.resolve(found);
      return new Promise((resolve) => {
        let done = false;
        const finish = (value) => { if (done) return; done = true; clearTimeout(timer); requestWaiters.delete(check); resolve(value); };
        const check = (request) => { if (predicate(request)) { finish(request); return true; } return false; };
        const timer = setTimeout(() => finish(null), timeoutMs);
        requestWaiters.add(check);
      });
    },
    env: isolatedEnv(root, home, port), activeChildren, codexArgs, argsFor, nativeArgsFor, writeCatalog, run: (args, opts = {}) => runProcess(args, { cwd, env: isolatedEnv(root, home, port), activeChildren, ...opts }),
    events: () => readRolloutEvents(home), rolloutFiles: () => readRolloutFiles(home), startAppServer, initializeAppServer,
    hasCodex: () => { try { execFileSync(CODEX, ['--version'], { stdio: 'ignore', env: isolatedEnv(root, home, port) }); return true; } catch { return false; } } };
}

// ── An isolated authenticated CTM proxy in front of this fixture's fake upstream ────
//
// The forked Codex target must reach the provider only THROUGH CTM's authenticated Responses
// proxy, because that proxy (not this fixture, and not Codex itself) is what removes a persisted
// historical `additional_tools` declaration from a trusted routed-primary Codex lead request.
// The fixture boots a
// real oauth-proxy instance on a brokered port, points one `openai-responses` route at the fake
// upstream, and registers one real `ctml_` lead token whose binding tuple matches that route's
// deployment — exactly the production shape (providerId `ctm-lead`, env key `CTM_LEAD_TOKEN`).
//
// Real registries are process-global, so teardown resets both; the proxy's data directory is under
// the caller's temp root, never the live CTM data dir, and no primary port (3456/3457) is touched.
async function startCtmLeadProxy(t, { alias, deployment, upstreamBaseUrl, dataDir }) {
  if (!alias || typeof alias !== 'string') throw new TypeError('startCtmLeadProxy: alias required');
  if (!deployment || !deployment.factsRevision) throw new TypeError('startCtmLeadProxy: deployment required');
  if (!upstreamBaseUrl || typeof upstreamBaseUrl !== 'string') throw new TypeError('startCtmLeadProxy: upstreamBaseUrl required');
  if (!dataDir || typeof dataDir !== 'string') throw new TypeError('startCtmLeadProxy: dataDir required');
  fs.mkdirSync(dataDir, { recursive: true });
  const adminSecret = crypto.randomBytes(16).toString('hex');
  const proxyServer = await oauthProxy.start({ port: 0, adminSecret, dataDir });
  const port = proxyServer.address().port;
  // ONE cleanup for the whole fixture: proxy, route table and token table. Order matters only for
  // the proxy (its close releases the leased port); the registries are in-memory maps. The
  // registries are cleared FIRST and the close cannot reject, so a teardown that runs after the
  // harness root is gone can only ever report a closed socket -- never leave a live route or token
  // behind for the next test in this process.
  t.after(async () => {
    routesMod.resetRoutes();
    tokensMod.resetTokens();
    await new Promise((resolve) => { try { proxyServer.close(() => resolve()); } catch { resolve(); } });
  });
  const metadataRevision = modelDeploymentsHash([deployment]);
  routesMod.setRoutes([{
    id: alias, type: 'openai-compatible', upstream_apis: ['openai-responses'],
    base_url: `${upstreamBaseUrl}/v1`, headers: {},
    reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
    model_deployments: [deployment], metadata_revision: metadataRevision, metadata_status: 'ready',
  }]);
  return {
    port, adminSecret, alias, metadataRevision,
    // The real routed-primary Codex lead registration: purpose default, harness codex-cli, and the
    // exact binding tuple `authorizeRoutedPrimaryTuple` re-checks on every request.
    registerLeadToken({ token, processGeneration, ctmSessionId = 'provider-transition-lead' }) {
      tokensMod.registerLeadToken({
        token, ctmSessionId, aliases: [alias],
        bindings: [{ alias, wireModelId: deployment.wireModelId, harness: 'codex-cli',
          metadataRevision: deployment.factsRevision }],
        processGeneration, purpose: 'routed-primary', harness: 'codex-cli',
      });
      return token;
    },
    // The negative control for the SAME route: a real, budgetless worker token is not a
    // routed-primary lead, so it must reach the provider UNFILTERED (the strip is scoped to the
    // authenticated lead lane, never global).
    mintUntrustedToken(ctmSessionId = 'provider-transition-untrusted-control') {
      return tokensMod.mintWorkerToken({ ctmSessionId, aliases: [alias], ttlMs: 60000 });
    },
  };
}

module.exports = { CODEX, CODEX_FALLBACK, resolveCodexBinary, MODEL, LARGE_USAGE, createHarness, readRolloutEvents,
  readRolloutFiles, startAppServer, initializeAppServer, startCtmLeadProxy };
