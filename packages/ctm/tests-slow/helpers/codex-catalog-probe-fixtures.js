'use strict';

// Fixtures extracted from tests-slow/codex-catalog-probe.test.js so the test file
// stays under the file-size cap. Moved verbatim; only require paths changed.
// `hangGuardMsFor(__filename)` is tier-based (tests-slow -> 405 000 ms), so the
// helper's own path yields the same CODEX_TIMEOUT_MS as the test file's did.

const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { buildSandboxCliEnv } = require('@memda/shared/sandbox-cli-env');
const { hangGuardMsFor } = require('../../../../tools/wait-for');
const { codexWorkerProviderArgs } = require('../../lib/codex-launch-health');
const { assessCodexSandboxHome } = require('../../lib/codex-sandbox-home');
const { CODEX } = require('../../tests/helpers/provider-transition-harness');

const ALIAS = 'x';
const MODEL = 'routed-worker-model';
// The codex CLI kill guard is this file's hang guard, never a verdict -- it sits just
// under the tier budget, so a genuinely hung CLI still dies with the named assertion below
// instead of being killed anonymously by the runner (and a slow-but-correct run is never
// mistaken for a hang).
const CODEX_TIMEOUT_MS = hangGuardMsFor(__filename);
// The source turn's own prompt text; it must survive into the forked target's provider request,
// which is what makes the missing declaration below a STRIP rather than an untravelled history.
const SOURCE_PROMPT = 'production runtime source checkpoint';

// The managed config names ~/.codex/example-skills as a writable root; `~` expands via $HOME,
// so the synthetic-home conformance cells reproduce the offending root on any machine.
const WRITABLE_ROOTS_ARG = 'sandbox_workspace_write.writable_roots=["~/.codex/example-skills"]';

function messageItem() {
  return {
    type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: 'done', annotations: [] }],
  };
}

// Turn the codex sandbox rule loose on: a single exec_command that writes a file and echoes a
// sentinel, so `wrote.txt exists AND WROTE_OK was seen` is the observed verdict.
function execCommandItem() {
  return {
    type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'exec_command',
    arguments: JSON.stringify({ cmd: 'touch ./wrote.txt && echo WROTE_OK' }),
    status: 'completed',
  };
}

function functionCallOutputs(body) {
  const input = Array.isArray(body && body.input) ? body.input : [];
  return input
    .filter((item) => item && item.type === 'function_call_output')
    .map((item) => String(item.output || ''));
}

function writeResponse(res, item) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const rid = 'resp_probe_1';
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ ...data, type: event })}\n\n`);
  send('response.created', { response: { id: rid, status: 'in_progress', output: [] } });
  send('response.output_item.done', { output_index: 0, item });
  send('response.completed', {
    response: {
      id: rid, status: 'completed', output: [item],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
    },
  });
  res.end();
}

function startFakeUpstream(capture, responder) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      if (req.method !== 'POST') { res.writeHead(404); res.end(); return; }
      let body;
      try { body = JSON.parse(raw); } catch { body = { _raw: raw.slice(0, 200) }; }
      capture.push({ method: req.method, path: req.url, body });
      const item = typeof responder === 'function' ? responder(body) : null;
      writeResponse(res, item || messageItem());
    });
  });
  return new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve(server)); });
}

function runCodex({ codexHome, cwd, argv, home, spawnArgs = [], prompt = 'say done', timeoutMs = CODEX_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    const env = { ...process.env, CODEX_HOME: codexHome, CTM_WORKER_TOKEN: 'x' };
    // The conformance cells inject a synthetic HOME; one probe deliberately leaves HOME ambient.
    if (home) env.HOME = home;
    // Spawn the SAME resolved binary the version probe reports (CODEX), never a second
    // PATH lookup that a different install could satisfy.
    const child = spawn(CODEX, ['exec', '--skip-git-repo-check', ...spawnArgs, ...argv, prompt], {
      cwd, env: buildSandboxCliEnv({ baseEnv: env }), stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, timeoutMs);
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, err }); });
    child.on('error', (error) => { clearTimeout(timer); resolve({ code: null, signal: null, err: `${err}\nspawn error: ${error.message}` }); });
  });
}

function tokenWindows(events) {
  return events.filter((event) => event.type === 'event_msg' && event.payload?.type === 'token_count')
    .map((event) => event.payload.info.model_context_window);
}

function jsonLines(stdout) {
  return stdout.split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
}

function threadRollout(harness, threadId) {
  return harness.rolloutFiles().find(({ events }) => events.some((event) => event.type === 'session_meta' &&
    (event.payload?.id === threadId || event.payload?.thread_id === threadId)));
}

function nativeThreadId(message) {
  return message?.params?.threadId || message?.params?.thread_id || message?.params?.thread?.id || null;
}

function isCompactItem(message, threadId, itemId = null) {
  const item = message?.params?.item;
  return nativeThreadId(message) === threadId && /contextCompaction/i.test(JSON.stringify(item || {})) &&
    (!itemId || item?.id === itemId);
}

function symlinkHome(root, { optInInHomeConfig = false } = {}) {
  const home = path.join(root, 'home');
  const linkTarget = path.join(root, 'linktarget');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(linkTarget, 'example-skills'), { recursive: true });
  fs.writeFileSync(path.join(linkTarget, 'config.toml'), optInInHomeConfig
    ? 'allow_symlinked_codex_home = true\n\n[profiles.default]\nmodel = "x"\n'
    : '[profiles.default]\nmodel = "x"\n');
  fs.symlinkSync(linkTarget, path.join(home, '.codex'));
  return home;
}

// A relocated (dev-style) CODEX_HOME directory with its own config.toml.
function relocatedCodexHome(root, { optIn = false } = {}) {
  const dir = path.join(root, 'devcodex');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.toml'), optIn
    ? 'allow_symlinked_codex_home = true\n\n[profiles.default]\nmodel = "y"\n'
    : 'model = "y"\n');
  return dir;
}

// Turn 1 -> one exec_command; turn 2 (any function_call_output present) -> a text completion.
// The exact SSE shape the codex CLI emits.
function sandboxResponder(body) {
  return functionCallOutputs(body).length === 0 ? execCommandItem() : messageItem();
}

async function runSandboxCell({ t, label, expectedUsable, build }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-sbx-conformance-'));
  t.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* cleanup is best-effort */ } });
  const { home, codexHomeDir } = build(root);
  const workDir = path.join(root, 'wd');
  fs.mkdirSync(workDir, { recursive: true });

  const capture = [];
  const server = await startFakeUpstream(capture, sandboxResponder);
  t.after(() => { server.close(); });

  const argv = codexWorkerProviderArgs({ proxyPort: server.address().port, alias: ALIAS, model: MODEL });
  const result = await runCodex({
    home, codexHome: codexHomeDir, cwd: workDir, argv,
    spawnArgs: ['--ephemeral', '-s', 'workspace-write', '-c', WRITABLE_ROOTS_ARG],
    prompt: 'run it',
  });

  const wrote = fs.existsSync(path.join(workDir, 'wrote.txt'));
  const outputs = capture.flatMap((c) => functionCallOutputs(c.body));
  const sawOk = outputs.some((o) => o.includes('WROTE_OK'));
  const observed = wrote && sawOk;
  const predicted = assessCodexSandboxHome({ homedir: () => home, codexHomeDir }).usable;

  t.diagnostic(`${label}: predicate.usable=${predicted} observed=${observed} (wrote.txt=${wrote}, WROTE_OK=${sawOk}, exit=${result.code}${result.signal ? `/${result.signal}` : ''})`
    + (observed ? '' : ` reason=${(outputs.join(' | ') || result.err).replace(/\s+/g, ' ').slice(0, 200)}`));
  assert.equal(predicted, observed,
    `${label}: predicate says usable=${predicted}, codex actually ${observed ? 'ran' : 'could not run'} the command.\ncodex output: ${outputs.join(' | ').slice(0, 600)}\ncodex stderr: ${result.err.slice(0, 600)}`);
  assert.equal(predicted, expectedUsable, `${label}: expected usable=${expectedUsable}`);
}

module.exports = {
  ALIAS,
  MODEL,
  CODEX_TIMEOUT_MS,
  SOURCE_PROMPT,
  WRITABLE_ROOTS_ARG,
  messageItem,
  execCommandItem,
  functionCallOutputs,
  writeResponse,
  startFakeUpstream,
  runCodex,
  tokenWindows,
  jsonLines,
  threadRollout,
  nativeThreadId,
  isCompactItem,
  symlinkHome,
  relocatedCodexHome,
  sandboxResponder,
  runSandboxCell,
};
