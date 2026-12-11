// Split from mcp-server.test.js (file-size freeze): the HTTP caller-context bearer door,
// the cold-require warm-up probe, and the landing-queue tools.
const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('node:child_process');
const ctmContextClient = require('../memory/ctm-context-client');
const { executeTool, buildContextHint } = require('../mcp-server');
// The landing-wait poll seam, so the wait tests never sleep on a real clock.
const { _setLandingWaitInjectionForTests, LANDING_HINT_BUDGET_MS } = require('../lib/landing-mcp-tools');
const { createTempBrain, callMcp } = require('../tests/helpers/mcp-call');

const { setup, teardown } = createTempBrain();

// The three caller-context tools need the Memda runtime
// bearer over the HTTP transport even from loopback; every other tool passes without
// one. Memda's own /mcp gate (server.js isAuthorizedRequest) admits loopback callers,
// so this block drives handleMcp directly with the loopback shape and proves the
// per-tool refusal still fires. Tests set env in before() and restore in after().
describe('MCP Server: caller-context bearer door', () => {
  const { beforeEach, afterEach } = require('node:test');
  const { handleMcpMessage } = require('../mcp-server');
  let savedApiToken;

  before(() => {
    setup();
  });
  after(() => {
    teardown();
  });
  beforeEach(() => {
    savedApiToken = process.env.MEMDA_API_TOKEN;
    process.env.MEMDA_API_TOKEN = 'test-bearer-token';
  });
  afterEach(() => {
    if (savedApiToken === undefined) delete process.env.MEMDA_API_TOKEN;
    else process.env.MEMDA_API_TOKEN = savedApiToken;
  });

  const call = (name, headers = {}) => callMcp({
    jsonrpc: '2.0', id: 501, method: 'tools/call',
    params: { name, arguments: name === 'memda_delegate_implementation' ? { brief_path: '/repo/b.md', cwd: '/repo' } : {} },
  }, headers);

  it('refuses memda_delegate_implementation from loopback without a bearer', async () => {
    const { body } = await call('memda_delegate_implementation');
    assert.equal(body.error.code, -32001);
    assert.equal(body.error.message, 'caller_unauthenticated');
    assert.equal(body.error.data.next_step, 'This route needs the CTM runtime bearer; call it through the Memda MCP tools, not directly.');
  });

  it('refuses memda_worker_wait and memda_resume_worker without a bearer', async () => {
    for (const name of ['memda_worker_wait', 'memda_resume_worker']) {
      const { body } = await call(name);
      assert.equal(body.error.code, -32001, name);
      assert.equal(body.error.message, 'caller_unauthenticated', name);
    }
  });

  it('proceeds past the check with the correct bearer and refuses a wrong bearer', async () => {
    const refused = await call('memda_delegate_implementation', { authorization: 'Bearer wrong-token' });
    assert.equal(refused.body.error.code, -32001, 'a wrong bearer is refused');
    const accepted = await call('memda_delegate_implementation', { authorization: 'Bearer test-bearer-token' });
    assert.equal(accepted.body.error, undefined, 'the correct bearer proceeds past the caller door');
    assert.ok(accepted.body.result, 'the call reached the tool itself');
  });

  it('memda_memory_status needs no bearer over HTTP', async () => {
    const { body } = await call('memda_memory_status');
    assert.equal(body.error, undefined);
    assert.match(JSON.stringify(body.result), /"ok":true/);
  });

  it('a batch containing a caller-context item without the bearer is refused per item', async () => {
    const { body } = await callMcp([
      { jsonrpc: '2.0', id: 601, method: 'tools/call', params: { name: 'memda_delegate_implementation', arguments: {} } },
      { jsonrpc: '2.0', id: 602, method: 'tools/call', params: { name: 'memda_memory_status', arguments: {} } },
    ]);
    assert.equal(body.error.code, -32001);
    assert.equal(body.error.message, 'caller_unauthenticated');
  });

  it('handleMcpMessage gates only the HTTP transport: stdio-embedded is ungated', async () => {
    const result = await handleMcpMessage({
      jsonrpc: '2.0', id: 701, method: 'tools/call',
      params: { name: 'memda_worker_wait', arguments: { wait_ms: 1000 } },
    }, { transport: 'stdio-embedded', bearerOk: false });
    assert.equal(result.response.error, undefined, 'the embedded fallback is not bearer-gated');
  });
});

describe('MCP Server: cold-require warm-up', () => {
  it('mcp-server no longer warms the removed maintenance handlers at startup', () => {
    // Warmed utils/repair + memory/source-indexer at module init for the
    // memda_repair_status / memda_rebuild_source_index handlers (a cold require() inside a
    // foreground request walks the CJS resolver's fs.realpathSync path and trips the
    // sync-IO tripwire). Both tools were removed, so the handlers — and their warm-ups —
    // are gone. Probed in a fresh process so another module required by this test file
    // cannot accidentally populate the cache and mask a regression.
    const probe = `
      require('./mcp-server');
      process.stdout.write(JSON.stringify({
        repair: Boolean(require.cache[require.resolve('./utils/repair')]),
        sourceIndexer: Boolean(require.cache[require.resolve('./memory/source-indexer')]),
      }));
    `;
    const child = spawnSync(process.execPath, ['-e', probe], {
      cwd: path.join(__dirname, '..'),
      encoding: 'utf8',
      timeout: 15000,
      env: { ...process.env, MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM: '1' },
    });
    assert.equal(child.status, 0, child.stderr);
    const cached = JSON.parse(child.stdout);
    assert.equal(cached.repair, false, 'utils/repair must not be warmed by mcp-server init');
    assert.equal(cached.sourceIndexer, false, 'memory/source-indexer must not be warmed by mcp-server init');
  });
});

// The landing
// queue surface through MCP, with a STUBBED CTM client (never a real CTM/port 3456).
describe('MCP Server: landing queue tools', () => {
  before(setup);
  after(teardown);

  const originalLandingStatus = ctmContextClient.landingStatus;
  const originalLandingSubmit = ctmContextClient.landingSubmit;
  const originalApiBase = process.env.CTM_API_BASE_URL;
  afterEach(() => {
    ctmContextClient.landingStatus = originalLandingStatus;
    ctmContextClient.landingSubmit = originalLandingSubmit;
    _setLandingWaitInjectionForTests(null);
    if (originalApiBase === undefined) delete process.env.CTM_API_BASE_URL;
    else process.env.CTM_API_BASE_URL = originalApiBase;
  });

  const STATUS_BODY = {
    ok: true,
    // CTM names the repository by its git common dir; the line shows the repository's own name.
    repo: '/repo/landing-demo/.git',
    queue: { depth: 2, order: ['job-7', 'job-9'] },
    runner: { pid: 1, jobId: 'job-7', host: 'h', startedAt: null, heartbeatAt: null, alive: true },
    jobs: [
      { id: 'job-7', branch: 'impl/landing-queue', state: 'running' },
      { id: 'job-9', branch: 'impl/other', state: 'queued' },
    ],
    radar: { max: 2, atLeastL2: 1, unknown: 0, pairs: [{ a: 's1', b: 's2', level: 2, files: ['a.js'], ledger: 'x' }] },
    forSession: {
      'sess-1': {
        jobId: 'job-7', state: 'running', position: 1, total: 2, eta_s: 125,
        radar: { max: 2, with: [{ session: 's2', branch: 'impl/other', level: 2 }] },
      },
    },
  };

  it('a caller session with a non-terminal job gets exactly one landing line in prompt_context', async () => {
    const seen = [];
    ctmContextClient.landingStatus = async (args) => { seen.push(args); return STATUS_BODY; };
    const result = await buildContextHint({ query: 'hello there', parent_agent_session_id: 'sess-1' });
    assert.equal(
      result.prompt_context,
      'landing: job job-7 #1 of 2 in landing-demo · running · ETA 2m · do not re-gate or re-merge',
    );
    // The preflight reads CTM's cached sweep view (never the CLI probe) under the 300 ms budget.
    assert.deepEqual(seen, [{ session: 'sess-1', cached: true, timeoutMs: LANDING_HINT_BUDGET_MS }]);
    assert.deepEqual(result.sources.landing, { ok: true });
  });

  it('the ETA clause is omitted when eta_s is null', async () => {
    ctmContextClient.landingStatus = async () => ({
      ...STATUS_BODY,
      forSession: { 'sess-1': { jobId: 'job-7', state: 'queued', position: 1, total: 1, eta_s: null } },
    });
    const result = await buildContextHint({ query: 'hello there', parent_agent_session_id: 'sess-1' });
    assert.equal(result.prompt_context, 'landing: job job-7 #1 of 1 in landing-demo · queued · do not re-gate or re-merge');
  });

  it('with no job (or no caller session) the result is byte-identical to landing disabled', async () => {
    // No caller session: no CTM call at all.
    ctmContextClient.landingStatus = async () => { throw new Error('must not be called without a caller session'); };
    const disabled = await buildContextHint({ query: 'hello there' });
    assert.equal('landing' in disabled.sources, false);
    assert.equal(disabled.prompt_context, '');

    // Caller session with no entry for it: the call happens, but no line and no sources.landing key.
    ctmContextClient.landingStatus = async () => ({ ...STATUS_BODY, forSession: {} });
    const noJob = await buildContextHint({ query: 'hello there', parent_agent_session_id: 'sess-2' });
    assert.deepEqual(noJob, disabled, 'a jobless caller session is byte-identical to landing disabled');
    assert.equal('landing' in noJob.sources, false);

    // A terminal job is likewise silent.
    ctmContextClient.landingStatus = async () => ({
      ...STATUS_BODY,
      forSession: { 'sess-3': { jobId: 'job-7', state: 'landed', position: 1, total: 1, eta_s: 0 } },
    });
    const landed = await buildContextHint({ query: 'hello there', parent_agent_session_id: 'sess-3' });
    assert.equal('landing' in landed.sources, false);
    assert.equal(landed.prompt_context, '');

    // A caller CTM does not know as a session (a Codex thread id) is silent too, not a failure.
    ctmContextClient.landingStatus = async () => ({ ok: false, error: 'session_unknown' });
    const unknown = await buildContextHint({ query: 'hello there', parent_agent_session_id: 'codex-thread-1' });
    assert.deepEqual(unknown, disabled, 'an unknown caller session is byte-identical to landing disabled');
  });

  it('a CTM that never answers omits the line, sets sources.landing.ok=false, and the 300 ms abort fires', async (t) => {
    process.env.CTM_API_BASE_URL = 'http://ctm-landing-hint.test';
    const originalFetch = global.fetch;
    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    const timers = [];
    let abortFired = false;
    global.setTimeout = (cb, delay) => { timers.push({ cb, delay }); return 0; };
    global.clearTimeout = () => {};
    global.fetch = (_url, init) => new Promise((_resolve, reject) => {
      const signal = init && init.signal;
      const onAbort = () => { abortFired = true; reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })); };
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort);
      }
    });
    t.after(() => {
      global.fetch = originalFetch;
      global.setTimeout = originalSetTimeout;
      global.clearTimeout = originalClearTimeout;
    });

    const pending = buildContextHint({ query: 'hello there', parent_agent_session_id: 'sess-1' });
    // buildContextHint reaches the CTM fetch synchronously (up to its first await), so the abort
    // timer is already armed and exactly one is pending -- the budget, not a wall-clock wait.
    assert.equal(timers.length, 1, 'exactly one abort timer is armed for the hint status call');
    assert.equal(timers[0].delay, 300, 'the hint status call uses the hard 300 ms budget');
    timers[0].cb(); // fire the abort; fetch rejects with AbortError
    const result = await pending;
    assert.equal(abortFired, true, 'the status request was actually aborted');
    assert.equal(result.prompt_context, '');
    // A never-answering CTM is a NAMED
    // timeout, not a generic unreachable -- requestJson names its own abort timer `ctm_timeout`
    // so the retry-safe meaning is explicit (code + timeoutMs), and landingHintForCaller surfaces
    // that code. A connection REFUSAL (CTM not listening) carries no code and still falls back to
    // `ctm_unreachable` there -- the two are deliberately distinct.
    assert.deepEqual(result.sources.landing, { ok: false, error: 'ctm_timeout' });
  });

  it('memda_landing_submit relays both calls verbatim (idempotency is CTM/CLI\'s)', async () => {
    let calls = 0;
    ctmContextClient.landingSubmit = async ({ session }) => {
      calls += 1;
      return { ok: true, jobId: 'job-7', position: 1, runner: 'r1', eta_s: 60, session };
    };
    const first = await executeTool('memda_landing_submit', { session: 'sess-1' });
    const second = await executeTool('memda_landing_submit', { session: 'sess-1' });
    assert.equal(calls, 2, 'the tool forwards each call; CTM/CLI return the existing job for a repeat');
    assert.deepEqual(first, second);
    assert.equal(first.jobId, 'job-7');
  });

  it('memda_landing_submit forwards worktree and refuses an unknown argument', async () => {
    const seen = [];
    ctmContextClient.landingSubmit = async (args) => { seen.push(args); return { ok: true, jobId: 'job-7' }; };
    // The `cwd` alias is normalized to `worktree` and reaches the client; CTM validates the path.
    await executeTool('memda_landing_submit', { session: 'sess-1', cwd: '/repo/.claude/worktrees/wt-2' });
    assert.equal(seen[0].worktree, '/repo/.claude/worktrees/wt-2', 'the alias reaches the CTM call as worktree');

    // An argument the tool does not accept is refused by name, before any CTM call (the incident:
    // an unknown `cwd` was dropped and the caller session's own branch was queued instead).
    const refused = await executeTool('memda_landing_submit', { session: 'sess-1', bogus: 1 });
    assert.equal(refused.ok, false);
    assert.equal(refused.error, 'unknown_argument');
    assert.deepEqual(refused.names, ['bogus']);
    assert.equal(seen.length, 1, 'the refusal made no CTM call');
  });

  it('memda_landing_wait returns woke_on terminal on a landed job and timeout at the deadline', async () => {
    // Terminal: the job is running on the first poll, landed on the second.
    let polls = 0;
    ctmContextClient.landingStatus = async () => {
      polls += 1;
      return { ok: true, repo: '/r', queue: { order: ['job-7'] }, jobs: [{ id: 'job-7', state: polls >= 2 ? 'landed' : 'running' }] };
    };
    _setLandingWaitInjectionForTests({ pollMs: 1, now: () => 0, sleep: async () => {} });
    const terminal = await executeTool('memda_landing_wait', { jobId: 'job-7', session: 'sess-1' });
    assert.equal(terminal.woke_on, 'terminal');
    assert.equal(terminal.job.id, 'job-7');
    assert.equal(terminal.job.state, 'landed');
    assert.equal(polls, 2, 'first poll immediate, second poll finds the terminal state');

    // Timeout: the job never leaves a non-terminal state; the injected clock advances on each sleep.
    ctmContextClient.landingStatus = async () => ({ ok: true, repo: '/r', queue: { order: ['job-7'] }, jobs: [{ id: 'job-7', state: 'running' }] });
    let clock = 0;
    _setLandingWaitInjectionForTests({ pollMs: 1, now: () => clock, sleep: async () => { clock += 1000; } });
    const timedOut = await executeTool('memda_landing_wait', { jobId: 'job-7', timeout_ms: 5000 });
    assert.equal(timedOut.woke_on, 'timeout');
    assert.equal(timedOut.job.state, 'running');
  });
});
