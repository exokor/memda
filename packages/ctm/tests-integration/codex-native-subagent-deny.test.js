'use strict';

// real binary: a Codex launch that carries
// CODEX_NATIVE_SUBAGENT_DENY_ARGS must be unable to reach a native sub-agent.
// The probe is deliberately end-to-end and offline:
// * a loopback HTTP server answers `/v1/responses`, so nothing leaves the host and no
// credential is ever read (the throw-away CODEX_HOME's `[model_providers.mock]` sets
// `requires_openai_auth = false` and `env_key = "MOCK_KEY"`, a value this file invents);
// * `~/.codex` is never read: CODEX_HOME is a fresh mkdtemp directory per test;
// * the model comes from `fixtures/codex-gpt-6-astra-v2-catalog.json`, whose single entry
// declares `multi_agent_version: "v2"` — the shape for which the `--disable multi_agent_v2`
// CLI flag is bypassed, which is exactly why the launch has to carry the two `-c` overrides
// instead. Those overrides name `features.multi_agent_v2.disable_native_tools`, a config key
// only Codex >= 0.163.0 (CODEX_NATIVE_SUBAGENT_DENY_MIN_VERSION) can load, so a probe against
// an older binary is SKIPPED by name rather than run into a config-load exit 1.
// ALLOW (baseline): the mock answers the first `/v1/responses` of the run with a
// `spawn_agent` function call. Codex executes it, so a SECOND thread id reaches the mock.
// DENY: the same call comes back as `unsupported call: ...spawn_agent` — fed to the model as
// the call's output — and only ONE thread id ever reaches the mock; the lead turn still
// completes.
// The hermetic test harness sets CTM_TEST_AGENT_LAUNCH_DISABLED=1, and the guard behind it
// (lib/hermetic-agent-launch-guard.js) refuses a live `codex` by name on purpose. This file
// therefore SKIPS under `npm test` and runs only in an explicit live-agent invocation:
// CTM_TEST_AGENT_LAUNCH_DISABLED=0 node ../../tools/with-test-slots.js -- \
// node --test tests-integration/codex-native-subagent-deny.test.js
// It never disables a guard itself; the caller does that outside the suite.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { CODEX_NATIVE_SUBAGENT_DENY_ARGS, CODEX_NATIVE_SUBAGENT_DENY_MIN_VERSION } = require('../lib/session-create/subagent-pick');

const CATALOG_PATH = path.join(__dirname, 'fixtures', 'codex-gpt-6-astra-v2-catalog.json');
const MODEL = 'gpt-6-astra';
// The deny overrides only load on the Codex build that knows their config key; the lib owns the floor.
const MIN_CODEX_VERSION = String(CODEX_NATIVE_SUBAGENT_DENY_MIN_VERSION).split('.').map(Number);
const TURN_TIMEOUT_MS = 120_000;
const META_ATTEMPTS = 5;

function parseVersion(text) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(text || ''));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function versionAtLeast(version, minimum) {
  for (let index = 0; index < minimum.length; index += 1) {
    if (version[index] !== minimum[index]) return version[index] > minimum[index];
  }
  return true;
}

/** Resolve the codex binary and refuse the probe with a NAMED reason when it cannot run. */
function resolveCodex() {
  const bin = process.env.CODEX_BIN || 'codex';
  const probe = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] });
  if (probe.error || probe.status !== 0) {
    const detail = probe.error ? (probe.error.code || probe.error.message) : `exit ${probe.status}`;
    return { skip: `codex binary not runnable at ${bin}: ${detail}` };
  }
  const version = parseVersion(`${probe.stdout || ''}${probe.stderr || ''}`);
  if (!version) {
    return { skip: `codex --version output not parseable: ${JSON.stringify(String(probe.stdout || '').slice(0, 80))}` };
  }
  if (!versionAtLeast(version, MIN_CODEX_VERSION)) {
    return { skip: `codex ${version.join('.')} is older than ${MIN_CODEX_VERSION.join('.')}: `
      + 'features.multi_agent_v2.disable_native_tools is unknown to it (launch exits 1 at config load)' };
  }
  return { bin, version };
}

/** Why this probe cannot run inside the hermetic suite, or null when it can. */
function hermeticSkipReason() {
  if (process.env.CTM_TEST_AGENT_LAUNCH_DISABLED === '1') {
    // Must equal the reason in tests/platform-skips.json (tests-integration/platform-skips.test.js
    // compares them). Run explicitly with CTM_TEST_AGENT_LAUNCH_DISABLED=0 (see file header).
    return 'launches a real codex agent, which the hermetic suite refuses on every host';
  }
  return null;
}

/**
 * The loopback Responses API. The first `/v1/responses` of a run is answered with a v2
 * collaboration `spawn_agent` function call; every later call (including the sub-agent's own
 * turn, and the model's turn after a refusal) gets a completed text message. Thread ids are
 * recorded per call so a caller can count how many agents reached the API.
 */
function createMockApi() {
  // `drained()` resolves once no request is in flight. After the codex process has CLOSED no new
  // request can arrive, so close + drained is the complete set of calls -- no observation window.
  const state = { calls: [], responses: 0, inflight: 0, drained: null };
  const waiters = [];
  state.drained = () => (state.inflight === 0 ? Promise.resolve() : new Promise((resolve) => waiters.push(resolve)));
  const server = http.createServer((req, res) => {
    state.inflight += 1;
    res.once('close', () => { state.inflight -= 1; if (state.inflight === 0) waiters.splice(0).forEach((resolve) => resolve()); });
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (!req.url.endsWith('/responses')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      state.responses += 1;
      let payload = {};
      try { payload = JSON.parse(body); } catch { payload = {}; }
      const outputs = (payload.input || [])
        .filter((item) => item && item.type === 'function_call_output')
        .map((item) => String(typeof item.output === 'string' ? item.output : JSON.stringify(item.output)));
      state.calls.push({
        index: state.responses,
        model: payload.model,
        thread: (payload.client_metadata && payload.client_metadata.thread_id) || null,
        outputs,
      });

      const spawnCall = state.responses === 1;
      const item = spawnCall
        ? {
          type: 'function_call',
          id: 'fc_probe',
          call_id: 'call_probe',
          name: 'spawn_agent',
          namespace: 'collaboration',
          arguments: JSON.stringify({ task_name: 'probe', message: 'say OK', fork_turns: 'none' }),
          status: 'completed',
        }
        : {
          type: 'message',
          id: `msg_${state.responses}`,
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'done', annotations: [] }],
        };
      const usage = {
        input_tokens: 1,
        output_tokens: 1,
        total_tokens: 2,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = (type, payloadOut) => res.write(`event: ${type}\ndata: ${JSON.stringify(payloadOut)}\n\n`);
      event('response.created', {
        type: 'response.created',
        response: { id: `resp_${state.responses}`, object: 'response', created_at: 0, model: payload.model, output: [], status: 'in_progress' },
      });
      event('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item });
      event('response.completed', {
        type: 'response.completed',
        response: { id: `resp_${state.responses}`, object: 'response', created_at: 0, model: payload.model, status: 'completed', output: [item], usage },
      });
      res.end();
    });
  });
  return { state, server };
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => { server.close(() => resolve()); });
}

/** Remove a probe directory; Node retries the ENOTEMPTY a just-killed writer can leave behind. */
function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
}

/** A throw-away CODEX_HOME wired to the loopback mock. Never the caller's own home. */
function writeThrowAwayCodexHome(port) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-deny-probe-'));
  assert.notEqual(path.resolve(home), path.resolve(os.homedir()), 'the probe must not reuse the real CODEX_HOME');
  fs.writeFileSync(path.join(home, 'config.toml'), [
    'model_provider = "mock"',
    '[model_providers.mock]',
    'name = "mock"',
    `base_url = "http://127.0.0.1:${port}/v1"`,
    'wire_api = "responses"',
    'env_key = "MOCK_KEY"',
    'requires_openai_auth = false',
    '',
  ].join('\n'));
  return home;
}

/** One `codex exec` against the mock. Bounded: the child is killed at TURN_TIMEOUT_MS. */
function runCodex({ bin, home, extraArgs = [] }) {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-deny-wd-'));
  const args = [
    'exec',
    '--skip-git-repo-check',
    '-s', 'read-only',
    '-C', workdir,
    '-m', MODEL,
    '-c', `model_catalog_json="${CATALOG_PATH}"`,
    ...extraArgs,
    'probe',
  ];
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd: workdir,
      env: { ...process.env, CODEX_HOME: home, MOCK_KEY: 'probe-key' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* expected: already gone */ } }
    }, TURN_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ exitCode: null, stdout, stderr: `${stderr}${error.message}`, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      // The process group is the probe's: a helper codex left behind must not outlive the run.
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* expected: the group is already gone */ }
      resolve({ exitCode: code, stdout, stderr, timedOut, workdir });
    });
  });
}

function distinctThreads(calls) {
  return [...new Set(calls.map((call) => call.thread).filter(Boolean))];
}

const hermeticReason = hermeticSkipReason();
// Resolve the binary ONLY where a launch is allowed at all: under the hermetic harness the
// guard refuses even `codex --version` by name, and that refusal is the point -- the file
// must skip rather than fight it.
const codex = hermeticReason ? {} : resolveCodex();
const skipReason = hermeticReason || codex.skip || null;
// `{ skip: null }` still reads as "skipped" to node:test, so the option is only present when
// there is a real reason to report.
const testOptions = skipReason ? { skip: skipReason } : {};

test('a real codex launch spawns a native sub-agent WITHOUT the deny prefix', testOptions, async (t) => {
  const { state, server } = createMockApi();
  const port = await listen(server);
  const home = writeThrowAwayCodexHome(port);
  t.after(async () => { await closeServer(server); removeDir(home); });

  const result = await runCodex({ bin: codex.bin, home });
  t.after(() => removeDir(result.workdir));
  assert.equal(result.timedOut, false, `codex did not finish within ${TURN_TIMEOUT_MS} ms`);
  assert.equal(result.exitCode, 0, `codex exited ${result.exitCode}\n${result.stderr}`);
  assert.match(result.stdout, /done/, 'the lead turn completed');

  await state.drained();
  const threads = distinctThreads(state.calls);
  assert.equal(threads.length, 2, `expected the sub-agent to reach the mock: ${JSON.stringify(state.calls)}`);
  const spawnedCall = state.calls.find((call) => call.outputs.some((output) => output.includes('task_name')));
  assert.ok(spawnedCall, `the sub-agent turn carried the spawn task: ${JSON.stringify(state.calls)}`);
  assert.match(spawnedCall.outputs.join('\n'), /task_name"\s*:\s*"\/root\/probe"/);
});

test('the same launch WITH CODEX_NATIVE_SUBAGENT_DENY_ARGS refuses the spawn and never opens a second thread', testOptions, async (t) => {
  const { state, server } = createMockApi();
  const port = await listen(server);
  const home = writeThrowAwayCodexHome(port);
  t.after(async () => { await closeServer(server); removeDir(home); });

  const result = await runCodex({ bin: codex.bin, home, extraArgs: [...CODEX_NATIVE_SUBAGENT_DENY_ARGS] });
  t.after(() => removeDir(result.workdir));
  assert.equal(result.timedOut, false, `codex did not finish within ${TURN_TIMEOUT_MS} ms`);
  assert.equal(result.exitCode, 0, `codex exited ${result.exitCode}\n${result.stderr}`);
  assert.match(`${result.stdout}${result.stderr}`, /unsupported call:\s*\S*spawn_agent/,
    'the collaboration tool call was refused rather than executed');
  assert.match(result.stdout, /done/, 'the lead turn still completed after the refusal');

  await state.drained();
  assert.equal(distinctThreads(state.calls).length, 1, `only the lead thread may reach the mock: ${JSON.stringify(state.calls)}`);
  const refusal = state.calls.flatMap((call) => call.outputs).find((output) => output.includes('unsupported call:'));
  assert.ok(refusal, `the refusal was fed back to the model: ${JSON.stringify(state.calls)}`);
});

test('every spawn in a burst of five carries the deny prefix and refuses', testOptions, async (t) => {
  const outcomes = [];
  for (let attempt = 0; attempt < META_ATTEMPTS; attempt += 1) {
    const { state, server } = createMockApi();
    const port = await listen(server);
    const home = writeThrowAwayCodexHome(port);
    let workdir = null;
    try {
      const result = await runCodex({ bin: codex.bin, home, extraArgs: [...CODEX_NATIVE_SUBAGENT_DENY_ARGS] });
      workdir = result.workdir;
      outcomes.push({
        attempt,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        refused: /unsupported call:\s*\S*spawn_agent/.test(`${result.stdout}${result.stderr}`),
        leadCompleted: /done/.test(result.stdout),
        threads: (await state.drained(), distinctThreads(state.calls).length),
      });
    } finally {
      await closeServer(server);
      removeDir(home);
      if (workdir) removeDir(workdir);
    }
    assert.ok(outcomes[attempt].refused, `attempt ${attempt} was not refused: ${JSON.stringify(outcomes[attempt])}`);
    assert.equal(outcomes[attempt].threads, 1, `attempt ${attempt} opened a second thread: ${JSON.stringify(outcomes[attempt])}`);
    assert.equal(outcomes[attempt].leadCompleted, true, `attempt ${attempt} did not complete the lead turn`);
  }
  assert.equal(outcomes.length, META_ATTEMPTS);
});
