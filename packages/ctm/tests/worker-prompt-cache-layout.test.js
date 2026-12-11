'use strict';
//
// Anthropic's prompt cache is a PREFIX cache (tools -> system -> messages): two CTM-controlled bytes
// in that prefix used to vary between launches (and between rounds) even though nothing about the
// role changed:
//   The `--agents` role prompt embeds the worker's absolute report path (per worker, so no two
//          workers share the system prefix past ~9.6K tokens);
//   A warm resume re-probes the review-shell grant, so a probe that flips changes the tool
//          block (Read/Grep/Glob vs Read/Bash) and loses the whole cache.
// This file pins: constant per-profile role args, a resume argv equal to the spawn argv
// except the `--resume <id>` pair and the trailing prompt, the pinned review-shell grant,
// the `layered` section joiner and the no-model-id rule.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');

const { buildWorkerRoleArgs } = require('../lib/create/worker-role-profile');
const { resolveWorkerLaunchParams, buildWorkerPrompt } = require('../lib/create/resolve-launch-params');
const { TIERS, layered } = require('../lib/prompt-layout');
const { createWorkerContinuation } = require('../lib/session-create/worker-continuation');
const delegateWorker = require('../lib/session-create/delegate-worker');
const { createRequestBudgetStore, buildTerminalRecord } = require('../lib/model-proxy/request-budget-store');
const { BASELINE_POLICY } = require('../lib/model-proxy/request-budget');
// The canonical contract lines the worker prompt appends, and the two static delegate
// templates that pin them.
const { WORK_LEDGER_CONTRACT_LINES, WORK_LEDGER_D7_LINES, WORK_LEDGER_D7_LINE_E, WORK_LEDGER_D7_LINE_F, WORK_LEDGER_REQUEST_LINE, WORK_LEDGER_EXAMPLE, RECEIPT_ID_RE: SHARED_RECEIPT_ID_RE } = require('@memda/shared/work-ledger');
// The CTM receipt-id regex; the shared primitive re-declares the same pattern, so this
// pin (source + flags) keeps the two from drifting (the object is NOT shared — a stateful lastIndex on
// a global regex would corrupt matchAll in the other module).
const { RECEIPT_ID_RE: CTM_RECEIPT_ID_RE } = require('../lib/lane-review/constants');
// the standing rule every worker prompt now carries as its second line.
// The expectation below renders it from the module, never a copy, so the two cannot drift.
const { renderRealLifeRule } = require('@memda/shared/real-life-rule');
// The delegate templates live in the agent project; resolve its directory through the tree's own
// resolver rather than a layout literal (tools/layout-literal-lint.js refuses a new `'memda'` literal
// in a test file).
const { resolveAgentDir } = require('@memda/shared/repo-root');
const AGENT_DIR = resolveAgentDir(__dirname);

const SKILL_CLAUDE = path.join(AGENT_DIR, 'skills', '_templates', 'delegate-worker', 'templates', 'claude', 'SKILL.md');
const SKILL_CODEX = path.join(AGENT_DIR, 'skills', '_templates', 'delegate-worker', 'templates', 'codex', 'SKILL.md');

/** Run `fn` with CTM_WORK_LEDGER forced, restoring the previous value (hygiene: never leave env set). */
function withWorkLedger(value, fn) {
  const saved = process.env.CTM_WORK_LEDGER;
  if (value === undefined) delete process.env.CTM_WORK_LEDGER;
  else process.env.CTM_WORK_LEDGER = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_WORK_LEDGER;
    else process.env.CTM_WORK_LEDGER = saved;
  }
}

/** Run `fn` with CTM_TESTED_NEEDS_RECEIPT forced, restoring the previous value (hygiene: never leave env set). */
function withTestedNeedsReceipt(value, fn) {
  const saved = process.env.CTM_TESTED_NEEDS_RECEIPT;
  if (value === undefined) delete process.env.CTM_TESTED_NEEDS_RECEIPT;
  else process.env.CTM_TESTED_NEEDS_RECEIPT = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_TESTED_NEEDS_RECEIPT;
    else process.env.CTM_TESTED_NEEDS_RECEIPT = saved;
  }
}

/** Run `fn` with CTM_RELATED_SITES forced, restoring the previous value (hygiene: never leave env set). */
function withRelatedSites(value, fn) {
  const saved = process.env.CTM_RELATED_SITES;
  if (value === undefined) delete process.env.CTM_RELATED_SITES;
  else process.env.CTM_RELATED_SITES = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_RELATED_SITES;
    else process.env.CTM_RELATED_SITES = saved;
  }
}

/** Run `fn` with CTM_PROBE_DOOR forced, restoring the previous value (hygiene: never leave env set). */
function withProbeDoor(value, fn) {
  const saved = process.env.CTM_PROBE_DOOR;
  if (value === undefined) delete process.env.CTM_PROBE_DOOR;
  else process.env.CTM_PROBE_DOOR = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_PROBE_DOOR;
    else process.env.CTM_PROBE_DOOR = saved;
  }
}

/** Assert each line of `lines` appears in `text` after the previous, so order is pinned too. */
function assertOrdered(text, lines, label) {
  let at = -1;
  for (const line of lines) {
    const found = text.indexOf(line, at + 1);
    assert.ok(found > at, `${label}: "${line.slice(0, 48)}…" appears after the previous line`);
    at = found;
  }
}

const WORKER_AGENT_NAME = 'ctm-implementation-worker';
const roleOf = (args) => JSON.parse(args[args.indexOf('--agents') + 1])[WORKER_AGENT_NAME];
const argValue = (args, flag) => {
  const i = args.indexOf(flag);
  return i === -1 ? null : args[i + 1];
};

// ── The role args are byte-identical across report paths ─────────────────────────────────

test('buildWorkerRoleArgs is byte-identical for two report paths, each profile x grant', () => {
  for (const profile of ['implementation', 'review']) {
    for (const reviewShell of [true, false]) {
      const a = buildWorkerRoleArgs({ allowedTools: ['Read'], reportPath: '/tmp/worker-A/final-report.md', profile, reviewShell });
      const b = buildWorkerRoleArgs({ allowedTools: ['Read'], reportPath: '/tmp/worker-BB/differently-named.md', profile, reviewShell });
      assert.deepEqual(a, b, `${profile}/${reviewShell} role args carry no per-worker byte`);
    }
  }
});

// ── The report path lives in the task message, never the role prompt ──────────────────────

test('the role prompt carries no absolute path, and buildWorkerPrompt still names the report path', () => {
  const reportPath = '/tmp/worker-reports/the-abs-report.md';
  for (const profile of ['implementation', 'review']) {
    const prompt = roleOf(buildWorkerRoleArgs({ allowedTools: ['Read'], reportPath, profile })).prompt;
    assert.equal(prompt.includes(reportPath), false, `${profile}: the report path is not in the role prompt`);
    assert.equal(/(?:^|\s)\//.test(prompt), false, `${profile}: the role prompt carries no absolute path`);
    assert.match(prompt, /write the final result report to the report path your task message names/, `${profile}: the constant sentence is present`);
  }
  assert.match(roleOf(buildWorkerRoleArgs({ allowedTools: ['Read'], reportPath, profile: 'implementation' })).prompt, /Include changed files, verification results, and unresolved concerns\. If that path cannot be written, return the complete report as your final message\./);
  assert.match(roleOf(buildWorkerRoleArgs({ allowedTools: ['Read'], reportPath, profile: 'review' })).prompt, /Include findings with file:line evidence and unresolved questions\./);
  // The task message (the FIRST user turn) still names it verbatim.
  const msg = buildWorkerPrompt({ briefPath: '/tmp/brief.md', cwd: '/tmp/wt', reportPath });
  assert.ok(msg.includes(reportPath), 'buildWorkerPrompt still names the report path');
});

// ── The resume argv equals the spawn argv except --resume <id> and the trailing prompt ────

function launchOpts(over = {}) {
  return {
    agent: 'claude', alias: 'glm-route', model: 'glm-model', token: 'tok', proxyPort: 3999,
    briefPath: '/tmp/wt/brief.md', cwd: '/tmp/wt', reportPath: '/tmp/worker-reports/11111111-1111-1111-1111-111111111111.md',
    ...over,
  };
}

test('the resume argv differs from the cold argv only by --resume <id> and the trailing prompt', () => {
  const cases = [
    { workerProfile: 'implementation' },
    { workerProfile: 'review', reviewShell: { granted: true, reason: 'ok', pathPrefix: '/opt/ctm/bin' }, gitCommonDir: '/tmp/wt/.git' },
    { workerProfile: 'review', reviewShell: { granted: false, reason: 'nested_userns_denied' } },
  ];
  for (const opts of cases) {
    const cold = resolveWorkerLaunchParams(launchOpts(opts));
    const resumed = resolveWorkerLaunchParams(launchOpts({ ...opts, resumeSessionId: 'provider-abc', prompt: 'RESUME TURN TEXT' }));
    const idx = resumed.args.indexOf('--resume');
    assert.ok(idx > 0, 'the resume argv carries --resume');
    assert.equal(resumed.args[idx + 1], 'provider-abc');
    const withoutResume = [...resumed.args.slice(0, idx), ...resumed.args.slice(idx + 2)];
    assert.equal(withoutResume[withoutResume.length - 1], 'RESUME TURN TEXT', 'the prompt is the trailing element');
    withoutResume[withoutResume.length - 1] = cold.args[cold.args.length - 1];
    assert.deepEqual(withoutResume, cold.args, `${opts.workerProfile}: resume argv == cold argv (minus --resume + prompt)`);
  }
});

// ── The layered section joiner ────────────────────────────────────────────────────────────

test('TIERS is the frozen static/task/turn order', () => {
  assert.deepEqual(TIERS, ['static', 'task', 'turn']);
  assert.ok(Object.isFrozen(TIERS));
});

test('layered joins in tier order, renders a title, ends with one newline and reports offsets', () => {
  const { text, tierOffsets } = layered([
    { tier: 'static', title: 'Rules', text: 'be careful' },
    { tier: 'task', text: 'scope' },
    { tier: 'turn', title: 'Round', text: 'head abc' },
  ]);
  assert.equal(text, '## Rules\nbe careful\n\nscope\n\n## Round\nhead abc\n');
  assert.equal(text.endsWith('\n'), true);
  assert.equal(text.endsWith('\n\n'), false, 'exactly one trailing newline');
  assert.equal(tierOffsets.static, 0, 'the first static section starts at byte 0');
  assert.equal(tierOffsets.task, Buffer.byteLength('## Rules\nbe careful\n\n', 'utf8'));
  assert.equal(tierOffsets.turn, Buffer.byteLength('## Rules\nbe careful\n\nscope\n\n', 'utf8'));
  assert.ok(tierOffsets.static < tierOffsets.task && tierOffsets.task < tierOffsets.turn);
});

test('empty-text sections are skipped, and an all-empty input yields "" with -1 offsets', () => {
  const { text, tierOffsets } = layered([
    { tier: 'static', text: '' },
    { tier: 'task', text: 'kept' },
    { tier: 'turn', text: '' },
  ]);
  assert.equal(text, 'kept\n');
  assert.equal(tierOffsets.static, -1, 'a skipped static section leaves its tier absent');
  assert.equal(tierOffsets.task, 0, 'the surviving task section starts at byte 0');
  assert.equal(tierOffsets.turn, -1);
  const empty = layered([]);
  assert.deepEqual(empty, { text: '', tierOffsets: { static: -1, task: -1, turn: -1 } });
});

test('layered refuses a backwards tier (prompt_layout_order) and an unknown tier (prompt_layout_tier)', () => {
  assert.throws(
    () => layered([{ tier: 'turn', text: 'a' }, { tier: 'task', text: 'b' }]),
    (err) => err instanceof TypeError && err.code === 'prompt_layout_order',
  );
  assert.throws(
    () => layered([{ tier: 'static', text: 'a' }, { tier: 'nope', text: 'b' }]),
    (err) => err instanceof TypeError && err.code === 'prompt_layout_tier',
  );
  // Same tier twice in a row is legal (a later section may reuse a tier).
  assert.doesNotThrow(() => layered([{ tier: 'task', text: 'a' }, { tier: 'task', text: 'b' }]));
});

// ── The review-shell grant is pinned at spawn and reused on resume ────────────────────────

const GRANTED = { granted: true, reason: 'ok', pathPrefix: '/opt/ctm-claude-sandbox/bin' };
const REFUSED = { granted: false, reason: 'nested_userns_denied' };
const GIT_COMMON_DIR = '/tmp/proj/.git';
const BASE_REQUESTS = 128;
const BASE_OUTPUT_TOKENS = 100000;
const POLICY = { ...BASELINE_POLICY, maxProviderRequests: BASE_REQUESTS, maxOutputTokensTotal: BASE_OUTPUT_TOKENS, maxOutputTokensPerRequest: 32000 };

async function writeJournal(dataDir, ctmSessionId, generation) {
  const store = createRequestBudgetStore({ identity: { ctmSessionId, generation }, dataDir });
  await store.append({
    type: 'admit', requestId: `${generation}-1`, generation, reservation: 10, deadlineAt: Date.now() + 1800000, at: 1000 + generation,
    limits: { revision: 'exec-profile-v1', maxProviderRequests: BASE_REQUESTS, maxOutputTokensTotal: BASE_OUTPUT_TOKENS, maxOutputTokensPerRequest: 32000, maxConsecutiveTruncationsNoAction: 2, deadlineMs: 1800000, priorRequests: 0, priorOutputTokens: 0, startLease: 1, leaseCeiling: 8 },
  });
  return store.append(buildTerminalRecord({ generation, at: 2000 + generation, unit: 'request', providerRequests: 100, outputTokens: 1000, status: 'report_ready', failureClass: '' }));
}

// A review/implementation worker row driven through the REAL resume path (worker-continuation.js).
// `recordedReviewShell` (when supplied) is what a post-change spawn wrote to the recipe -- the pin
// the resume must reuse. `probe` is the live reviewShellFor helper.
async function resumeFixture(t, { workerProfile, recordedReviewShell, probe, launchJson, reportPath, routeAlias = 'glm-route', model = 'glm-model' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-layout-'));
  t.after(() => { if (session && session._progressGuard) session._progressGuard.stop(); });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const id = crypto.randomUUID();
  const transcript = path.join(dir, 'provider.jsonl');
  fs.writeFileSync(transcript, '{}\n');
  await writeJournal(dir, id, 1);
  let session = { _exitCode: 1, _exited: true };
  let row = {
    ctm_session_id: id, generation: 1, agent: 'claude', route_alias: routeAlias, model,
    parent_ctm_session_id: 'lead-ctm-id', terminal_at: '2026-10-01T00:00:00.000Z', terminal_status: 'report_ready', failure_json: '',
    report_path: reportPath || path.join(dir, 'worker-reports', `${id}.md`),
    launch_json: launchJson || JSON.stringify({
      cwd: dir, agent: 'claude', harness: 'claude-code', route: 'glm-route', model: 'glm-model',
      briefPath: path.join(dir, 'brief.md'), renderedBriefPath: path.join(dir, 'brief.md'),
      requestPolicy: POLICY,
      executionProfile: { values: { maxProviderRequests: BASE_REQUESTS, maxOutputTokensTotal: BASE_OUTPUT_TOKENS, deadlineMs: 1800000 } },
      ...(workerProfile ? { workerProfile, capabilityBasis: 'route-default-v1' } : {}),
      ...(recordedReviewShell ? { reviewShell: recordedReviewShell } : {}),
    }),
    runtime_json: JSON.stringify({ generation: 1 }),
  };
  const launches = [];
  const probeCalls = [];
  const dbModule = {
    getWorkerSession: (workerId) => (workerId === id ? row : null),
    getAgentSessionByCtmId: () => ({ jsonl_path: transcript, agent_session_id: 'provider-session', provider: 'claude', title: 'worker title' }),
    updateWorkerSession: (_id, patch) => { row = { ...row, ...patch }; return true; },
  };
  const continuation = createWorkerContinuation({
    getDeps: () => ({
      dbModule,
      getSession: (sessId) => (sessId === id ? session : sessId === 'lead-ctm-id' ? { id: 'lead-ctm-id', cwd: dir } : null),
      findProjectConfig: () => ({ data: {} }),
      getDataDir: () => dir,
      oauthProxySupervisor: {
        isRunning: () => true,
        mintWorkerToken: async () => 'fresh-token',
        revokeWorkerToken: async () => {},
      },
      oauthProxyPort: () => 3999,
      destroySession: async () => { session = null; return true; },
      resolveTranscriptSource: async () => ({ state: 'plain' }),
      readTranscriptHead: async () => '{}',
      createSession: async (options) => { session = { id, ...options }; return session; },
    }),
    admission: { admit: () => ({ ok: true }) },
    helpers: {
      resolveParent: (deps, parentInput) => (parentInput === 'lead-ctm-id'
        ? { parent_ctm_session_id: 'lead-ctm-id', parent_resolution: 'live' }
        : { parent_ctm_session_id: '', parent_resolution: 'unresolved' }),
      resolveRoute: async ({ route, model }) => ({ alias: route, model, baseUrl: 'http://local-proxy.invalid' }),
      waitForProxyHealth: async () => true, pushRoutesIfNeeded: async () => {}, probeUpstream: async () => {},
      reportPathForSession: () => row.report_path, lastMessagePathForSession: () => path.join(dir, 'worker-reports', `${id}.last.md`),
      resolveWorkerLaunchParams: (options) => { launches.push(options); return { cmd: 'claude', args: [], env: {} }; },
      ...(typeof probe === 'function' ? { reviewShellFor: async (args) => { probeCalls.push(args); return probe(args); } } : {}),
      tokenTtlMs: 60000,
    },
  });
  return { continuation, id, leadId: 'lead-ctm-id', dir, launches, probeCalls, getRow: () => row };
}

const resumeArgs = (fixture, clientMessageId) => ({
  message: 'continue', clientMessageId, parentAgentSessionId: fixture.leadId,
});

test('a review worker spawned with grant G is resumed with G (recorded grant reused verbatim)', async (t) => {
  const recorded = { reviewShell: GRANTED, gitCommonDir: GIT_COMMON_DIR, result: { granted: true, reason: 'ok', host_fix: 'installed', fixit: null } };
  const fixture = await resumeFixture(t, {
    workerProfile: 'review', recordedReviewShell: recorded,
    probe: async () => ({ reviewShell: GRANTED, gitCommonDir: GIT_COMMON_DIR, result: recorded.result }),
  });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, resumeArgs(fixture, 'review-recorded'));
  assert.equal(result.accepted, true, JSON.stringify(result));
  const opts = fixture.launches[0];
  assert.deepEqual(opts.reviewShell, GRANTED, 'the recorded grant rides the launch');
  assert.equal(opts.gitCommonDir, GIT_COMMON_DIR, 'the recorded git common dir rides the launch');
  assert.equal(fixture.probeCalls.length, 1, 'the live probe still ran (to prove agreement)');
});

test('a probe that disagrees with the recorded grant refuses review_shell_changed and launches nothing', async (t) => {
  const recorded = { reviewShell: GRANTED, gitCommonDir: GIT_COMMON_DIR, result: { granted: true, reason: 'ok', host_fix: 'installed', fixit: null } };
  const fixture = await resumeFixture(t, {
    workerProfile: 'review', recordedReviewShell: recorded,
    probe: async () => ({ reviewShell: REFUSED, gitCommonDir: null, result: { granted: false, reason: 'nested_userns_denied', host_fix: null, fixit: 'x' } }),
  });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, resumeArgs(fixture, 'review-flip'));
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'review_shell_changed');
  assert.equal(fixture.launches.length, 0, 'no launch happened');
});

test('no recorded grant (pre-change row) keeps today’s probe and is never refused', async (t) => {
  const fixture = await resumeFixture(t, {
    workerProfile: 'review',
    probe: async () => ({ reviewShell: GRANTED, gitCommonDir: GIT_COMMON_DIR, result: { granted: true, reason: 'ok', host_fix: 'installed', fixit: null } }),
  });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, resumeArgs(fixture, 'review-old-row'));
  assert.equal(result.accepted, true, JSON.stringify(result));
  assert.deepEqual(fixture.launches[0].reviewShell, GRANTED, 'the probed grant is used');
});

test('an implementation-profile worker is unaffected (no reviewShell, no refusal)', async (t) => {
  const fixture = await resumeFixture(t, { workerProfile: 'implementation', probe: async () => null });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, resumeArgs(fixture, 'impl-resume'));
  assert.equal(result.accepted, true, JSON.stringify(result));
  assert.equal(fixture.launches[0].reviewShell, null, 'an implementation worker resumes with reviewShell null');
});

// ── End to end: the REAL delegate writes the pin, the REAL resume reads it ─────────────────
// The recipe below is not hand-built: it is the `launch_json` the real create path
// (lib/session-create/delegate-worker/parts/01-read-worker.js) writes for a claude/review worker,
// captured through `delegateWorker.createWorkerSession`.

// The smallest world the real create path accepts: a live CTM lead, a review brief that owns no file,
// one routable provider, and a `createSession` that captures the worker row and then throws (the
// launch reached the CLI boundary -- exactly delegate-worker-external-lead.test.js's trick).
function makeSpawnWorld() {
  const tree = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spawn-world-')));
  fs.writeFileSync(path.join(tree, '.git'), 'invalid marker: this private world is deliberately not a repository\n');
  const dataDir = path.join(tree, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const coreDb = new Database(':memory:');
  coreDb.exec('CREATE TABLE agent_sessions (agent_session_id TEXT, ctm_session_id TEXT, provider_resume_id TEXT);');
  const liveSessions = new Map([['ctm-lead', { id: 'ctm-lead', agentRole: '', cwd: tree }]]);
  let launched = null;
  const deps = {
    getDataDir: () => dataDir,
    oauthProxyPort: () => 3459,
    homedir: os.homedir(),
    findProjectConfig: () => null,
    listProviders: async () => [{ id: 'route-x', enabled: true, routable: true, base_url: 'http://127.0.0.1:1', upstream_apis: ['anthropic-messages'] }],
    oauthProxySupervisor: {
      isRunning: () => true, start: () => ({ ok: true }), waitForHealth: async () => true,
      pushRoutesNow: async () => {}, probeRoute: async () => ({ reachable: true }),
      mintWorkerToken: async () => 'minted-1', revokeWorkerToken: async () => {},
    },
    createSession: async (args) => { launched = args; throw new Error('stop here'); },
    getSession: (id) => liveSessions.get(id) || null,
    destroySession: async () => true,
    retireStartupTask: async () => ({ retired: true }),
    dbModule: { getDomainDb: () => coreDb, getWorkerSession: () => null, getAgentSessionByCtmId: () => null },
  };
  const briefPath = path.join(tree, 'brief.md');
  fs.writeFileSync(briefPath, '# brief\n\n## Files owned\n\nNothing; this reviewer changes no workspace file.\n');
  return { tree, dataDir, coreDb, deps, briefPath, launchedRow: () => launched && launched.workerRow };
}

test('(spawn): the real delegate records the review-shell grant on the recipe', async (t) => {
  const world = makeSpawnWorld();
  t.after(() => { try { world.coreDb.close(); } catch { /* best-effort */ } });
  t.after(() => fs.rmSync(world.tree, { recursive: true, force: true }));
  delegateWorker.configure(world.deps);
  await assert.rejects(
    delegateWorker.createWorkerSession({
      briefPath: world.briefPath, cwd: world.tree, route: 'route-x', model: 'model-x', agent: 'claude',
      parentAgentSessionId: 'ctm-lead', workerProfile: 'review',
    }),
    (error) => { assert.equal(error.code, 'session_setup_failed', 'the launch reached createSession and died there'); return true; },
  );
  const row = world.launchedRow();
  assert.ok(row, 'the launch was not refused');
  const recipe = JSON.parse(row.launch_json);
  assert.ok(Object.hasOwn(recipe, 'reviewShell'), 'the real recipe carries the pin');
  assert.deepEqual(Object.keys(recipe.reviewShell), ['reviewShell', 'gitCommonDir', 'result'], 'the exact triple the resume reads');
  assert.equal(typeof recipe.reviewShell.reviewShell.granted, 'boolean');
  assert.equal(typeof recipe.reviewShell.reviewShell.reason, 'string');
  assert.ok(Object.hasOwn(recipe.reviewShell.result, 'granted') && Object.hasOwn(recipe.reviewShell.result, 'host_fix'));
  assert.equal(recipe.workerProfile, 'review');
  // An implementation worker must NOT carry the key (the resume's `Object.hasOwn` gate).
  const implWorld = makeSpawnWorld();
  t.after(() => { try { implWorld.coreDb.close(); } catch { /* best-effort */ } });
  t.after(() => fs.rmSync(implWorld.tree, { recursive: true, force: true }));
  delegateWorker.configure(implWorld.deps);
  await assert.rejects(
    delegateWorker.createWorkerSession({
      briefPath: implWorld.briefPath, cwd: implWorld.tree, route: 'route-x', model: 'model-x', agent: 'claude',
      parentAgentSessionId: 'ctm-lead', workerProfile: 'implementation',
    }),
    () => true,
  );
  const implRow = implWorld.launchedRow();
  if (implRow) assert.equal(Object.hasOwn(JSON.parse(implRow.launch_json), 'reviewShell'), false, 'an implementation recipe carries no pin');
});

test('(end to end): a resume of the REAL recipe with a flipped probe is refused review_shell_changed', async (t) => {
  const world = makeSpawnWorld();
  t.after(() => { try { world.coreDb.close(); } catch { /* best-effort */ } });
  t.after(() => fs.rmSync(world.tree, { recursive: true, force: true }));
  delegateWorker.configure(world.deps);
  await assert.rejects(
    delegateWorker.createWorkerSession({
      briefPath: world.briefPath, cwd: world.tree, route: 'route-x', model: 'model-x', agent: 'claude',
      parentAgentSessionId: 'ctm-lead', workerProfile: 'review',
    }),
    () => true,
  );
  const row = world.launchedRow();
  assert.ok(row, 'the spawn produced a worker row');
  const recipe = JSON.parse(row.launch_json);
  const recorded = recipe.reviewShell.reviewShell;
  // The live probe now answers the OPPOSITE of the recorded grant.
  const flipped = { granted: !recorded.granted, reason: recorded.granted ? 'nested_userns_denied' : 'ok', ...(recorded.granted ? {} : { pathPrefix: '/opt/ctm/bin' }) };
  const fixture = await resumeFixture(t, {
    launchJson: row.launch_json, reportPath: row.report_path, routeAlias: row.route_alias, model: row.model,
    probe: async () => ({ reviewShell: flipped, gitCommonDir: flipped.granted ? recipe.reviewShell.gitCommonDir : null, result: { granted: flipped.granted, reason: flipped.reason, host_fix: null, fixit: null } }),
  });
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, resumeArgs(fixture, 'real-recipe'));
  assert.equal(result.accepted, false, `expected a refusal, got ${JSON.stringify(result)}`);
  assert.equal(result.code, 'review_shell_changed');
  assert.equal(fixture.launches.length, 0, 'no launch happened');

  // The same REAL recipe with an AGREEING probe resumes on the recorded grant.
  const fixture2 = await resumeFixture(t, {
    launchJson: row.launch_json, reportPath: row.report_path, routeAlias: row.route_alias, model: row.model,
    probe: async () => ({ reviewShell: recorded, gitCommonDir: recipe.reviewShell.gitCommonDir, result: recipe.reviewShell.result }),
  });
  const result2 = await fixture2.continuation.resumeWorkerSession(fixture2.id, resumeArgs(fixture2, 'real-recipe-ok'));
  assert.equal(result2.accepted, true, JSON.stringify(result2));
  assert.deepEqual(fixture2.launches[0].reviewShell, recorded, 'the recorded grant rides the launch verbatim');
  assert.equal(fixture2.launches[0].gitCommonDir, recipe.reviewShell.gitCommonDir);
});

// ── the grep: no model-id literal in the new layout module outside comments ───────────────────────

test('lib/prompt-layout.js names no model id outside comments', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'prompt-layout.js'), 'utf8');
  const code = source.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
  assert.doesNotMatch(code, /opus|sonnet|haiku|deepseek|gpt-|claude-|gemini/i, 'a hard-coded model id must not appear in prompt-layout.js');
});

// ── The four contract lines + the ledger request in the worker prompt, and the
//    flag-off byte-identity pin ─────────────────────────────────────────────────────────────────

// Captured by running the pre-change buildWorkerPrompt (git show HEAD:…/resolve-launch-params.js)
// with the same briefPath/cwd/reportPath below. The report path is not a UUID, so workerScratchRoot()
// is null and the expected bytes carry no /tmp path. The no-real-life-examples rule is inserted as the
// second line -- a STATIC block, so it belongs in this stable prefix; the rule text is rendered from
// its own module rather than copied.
const BASE_WORKER_PROMPT = [
  'You are an implementation worker. Read the brief at /tmp/wt/brief.md first; it is the whole task.',
  ...renderRealLifeRule({ heading: '' }).split('\n'),
  'Work only inside /tmp/wt. Implement the scoped change and run the focused tests named in the brief.',
  'You are not alone in this workspace: your lead and other workers may edit files here at the same time. Edit only the files your brief assigns you, and re-read a file before changing it if it may have moved.',
  'For a regression, demonstrate the failure before the fix where practical.',
  'Report after the acceptance checks the brief names, before any optional exploration, and update a concise progress report after each implementation or verification milestone.',
  'If you need a file your brief does not list, or an operation is denied, report the path and the required change and stop that action; never change tools, permissions or settings to bypass the denial.',
  'Write your report to /tmp/worker-reports/final-report.md with: files changed, explanation, exact test commands and their',
  'verbatim outcomes, distinguishing passed / failed / skipped / unmeasured, and unresolved concerns.',
  'If the report path cannot be written, return the complete report as your final message.',
  'Do not commit, merge, push, deploy, restart services, or run repository-wide gates.',
  'If a ratchet lint fails on a file you own, report the overage; never compact or refactor to fit.',
  'Do not spawn sub-agents or reviewers; review is the lead\'s job. This is a subtask, not sign-off.',
].join('\n');

const wpPrompt = () => buildWorkerPrompt({ briefPath: '/tmp/wt/brief.md', cwd: '/tmp/wt', reportPath: '/tmp/worker-reports/final-report.md' });

test('the fourth/fifth contract views are the numbered lines + the ledger request', () => {
  assert.deepEqual(WORK_LEDGER_D7_LINES, WORK_LEDGER_CONTRACT_LINES.slice(0, 4));
  assert.equal(WORK_LEDGER_REQUEST_LINE, WORK_LEDGER_CONTRACT_LINES[4]);
  assert.ok(Object.isFrozen(WORK_LEDGER_D7_LINES));
  assert.equal(WORK_LEDGER_CONTRACT_LINES.length, 5);
});

test('the worker prompt carries the four numbered lines in order, then the ledger request and example', () => {
  const prompt = wpPrompt();
  assertOrdered(prompt, WORK_LEDGER_CONTRACT_LINES, 'worker prompt');
  assert.ok(prompt.includes(WORK_LEDGER_EXAMPLE), 'the minimal work-ledger example is present');
  assert.match(prompt, /```work-ledger\n\{.*\}\n```/, 'the example is a fenced work-ledger JSON block');
});

test('flag off renders the worker prompt byte-for-byte as the base commit', () => {
  const off = withWorkLedger('0', wpPrompt);
  assert.equal(off, BASE_WORKER_PROMPT);
  for (const line of WORK_LEDGER_CONTRACT_LINES) assert.equal(off.includes(line), false, 'no contract line with the flag off');
  assert.equal(off.includes('work-ledger'), false, 'no ledger request with the flag off');
});

test('both delegate SKILL.md templates carry the same numbered lines + example, identical to each other', () => {
  const claude = fs.readFileSync(SKILL_CLAUDE, 'utf8');
  const codex = fs.readFileSync(SKILL_CODEX, 'utf8');
  const sectionOf = (text) => text.slice(text.indexOf('## Worker: implement and test'), text.indexOf('## Lead: wait for the worker'));
  assert.notEqual(sectionOf(claude), '', 'the section marker exists');
  assert.equal(sectionOf(claude), sectionOf(codex), 'the changed section is byte-identical across the twins');
  for (const doc of [claude, codex]) {
    assertOrdered(doc, WORK_LEDGER_CONTRACT_LINES.map((line) => `- ${line}`), 'SKILL.md');
    assert.ok(doc.includes(WORK_LEDGER_EXAMPLE), 'the SKILL template carries the example verbatim');
    // Line (f) rides right after line (e) in each twin, and both twins are identical
    // (the sectionOf assertion above is the byte-identity pin; this is the position pin).
    const eBullet = `- ${WORK_LEDGER_D7_LINE_E}`;
    assert.ok(doc.includes(`- ${WORK_LEDGER_D7_LINE_F}`), 'the SKILL template carries line (f) verbatim');
    assert.equal(
      doc.indexOf(`- ${WORK_LEDGER_D7_LINE_F}`),
      doc.indexOf(eBullet) + eBullet.length + 1,
      'line (f) follows line (e)',
    );
  }
});

// ── The line (e) ──────────────────────────────────────────────────

test('the line (e) is its own constant and never entered WORK_LEDGER_CONTRACT_LINES', () => {
  assert.equal(typeof WORK_LEDGER_D7_LINE_E, 'string');
  assert.ok(WORK_LEDGER_D7_LINE_E.length > 0);
  assert.equal(WORK_LEDGER_CONTRACT_LINES.includes(WORK_LEDGER_D7_LINE_E), false, 'the base 5-line array is unchanged');
  assert.equal(WORK_LEDGER_CONTRACT_LINES.length, 5);
});

test('the worker prompt carries line (e) exactly once, right after line (d)', () => {
  const prompt = wpPrompt();
  const lines = prompt.split('\n');
  assert.equal(lines.filter((line) => line === WORK_LEDGER_D7_LINE_E).length, 1, 'line (e) appears exactly once');
  const d = WORK_LEDGER_D7_LINES[WORK_LEDGER_D7_LINES.length - 1];
  assert.equal(prompt.indexOf(WORK_LEDGER_D7_LINE_E), prompt.indexOf(d) + d.length + 1, 'line (e) sits right after line (d)');
  // the four numbered lines + the ledger request are still present and ordered around it.
  assertOrdered(prompt, WORK_LEDGER_CONTRACT_LINES, 'worker prompt with line (e)');
});

test('CTM_TESTED_NEEDS_RECEIPT off drops line (e); the prompt equals the contract-lines-only output', () => {
  const on = wpPrompt();
  const off = withTestedNeedsReceipt('0', wpPrompt);
  assert.equal(off.includes(WORK_LEDGER_D7_LINE_E), false, 'no line (e) with the flag off');
  assert.equal(off, on.split('\n').filter((line) => line !== WORK_LEDGER_D7_LINE_E).join('\n'), 'flag off is line (e) removed from flag on');
  assertOrdered(off, WORK_LEDGER_CONTRACT_LINES, 'worker prompt (flag off)');
  assert.ok(off.includes(WORK_LEDGER_EXAMPLE), 'the example survives the flag-off');
});

test('both delegate SKILL.md templates carry line (e) byte-identically, matching the constant', () => {
  const claude = fs.readFileSync(SKILL_CLAUDE, 'utf8');
  const codex = fs.readFileSync(SKILL_CODEX, 'utf8');
  for (const doc of [claude, codex]) {
    assert.ok(doc.includes(`- ${WORK_LEDGER_D7_LINE_E}`), 'the SKILL template carries line (e) verbatim');
    // line (e) sits immediately after line (d) in the carried bullet list.
    assert.equal(doc.indexOf(`- ${WORK_LEDGER_D7_LINE_E}`), doc.indexOf(`- ${WORK_LEDGER_D7_LINES[WORK_LEDGER_D7_LINES.length - 1]}`) + `- ${WORK_LEDGER_D7_LINES[WORK_LEDGER_D7_LINES.length - 1]}`.length + 1, 'line (e) follows line (d)');
  }
  const sectionOf = (text) => text.slice(text.indexOf('## Worker: implement and test'), text.indexOf('## Lead: wait for the worker'));
  assert.equal(sectionOf(claude), sectionOf(codex), 'the changed section is byte-identical across the twins');
});

// ── Line (f) ──────────────────────────────────────────────────────────
//    The worker prompt appends line (f) right after line (e) — or right after line (d) when line (e) is
//    off — and ONLY when the related_sites tool will actually be mounted (the related-sites flag AND the
//    probe door). With either switch off the prompt is byte-identical to the flag-on output minus line (f).

test('the worker prompt carries line (f) exactly once, right after line (e)', () => {
  const prompt = wpPrompt();
  const lines = prompt.split('\n');
  assert.equal(lines.filter((line) => line === WORK_LEDGER_D7_LINE_F).length, 1, 'line (f) appears exactly once');
  assert.equal(
    prompt.indexOf(WORK_LEDGER_D7_LINE_F),
    prompt.indexOf(WORK_LEDGER_D7_LINE_E) + WORK_LEDGER_D7_LINE_E.length + 1,
    'line (f) sits right after line (e)',
  );
  // the four numbered lines + the ledger request are still present and ordered around it.
  assertOrdered(prompt, WORK_LEDGER_CONTRACT_LINES, 'worker prompt with line (f)');
  // the contract lines are plain newline-joined lines (not bullets), and (f) precedes the request line.
  assert.ok(prompt.indexOf(WORK_LEDGER_D7_LINE_F) < prompt.indexOf(WORK_LEDGER_REQUEST_LINE), 'line (f) precedes the ledger request');
});

test('CTM_RELATED_SITES off drops line (f); the prompt equals the flag-on output minus line (f)', () => {
  const on = wpPrompt();
  const off = withRelatedSites('0', wpPrompt);
  assert.equal(off.includes(WORK_LEDGER_D7_LINE_F), false, 'no line (f) with the related-sites flag off');
  assert.equal(off, on.split('\n').filter((line) => line !== WORK_LEDGER_D7_LINE_F).join('\n'), 'flag off is line (f) removed from flag on');
  assert.ok(off.includes(WORK_LEDGER_D7_LINE_E), 'line (e) survives the related-sites flag off');
  assertOrdered(off, WORK_LEDGER_CONTRACT_LINES, 'worker prompt (related-sites off)');
});

test('a worker whose probe door is not mounted is never told to call related_sites', () => {
  const on = wpPrompt();
  const off = withProbeDoor('0', wpPrompt);
  assert.equal(off.includes(WORK_LEDGER_D7_LINE_F), false, 'no line (f) when the probe door is off');
  assert.equal(off, on.split('\n').filter((line) => line !== WORK_LEDGER_D7_LINE_F).join('\n'), 'probe door off is line (f) removed from flag on');
  assert.ok(off.includes(WORK_LEDGER_D7_LINE_E), 'line (e) is unaffected by the probe door');
});

test('with line (e) off, line (f) is the line right after line (d)', () => {
  const prompt = withTestedNeedsReceipt('0', wpPrompt);
  const lines = prompt.split('\n');
  assert.equal(lines.includes(WORK_LEDGER_D7_LINE_E), false, 'line (e) is off');
  assert.equal(lines.filter((line) => line === WORK_LEDGER_D7_LINE_F).length, 1, 'line (f) appears exactly once');
  const d = WORK_LEDGER_D7_LINES[WORK_LEDGER_D7_LINES.length - 1];
  assert.equal(prompt.indexOf(WORK_LEDGER_D7_LINE_F), prompt.indexOf(d) + d.length + 1, 'line (f) sits right after line (d)');
});

test('both switches off renders the raw base prompt (no line (f), no contract line)', () => {
  const off = withWorkLedger('0', wpPrompt);
  assert.equal(off, BASE_WORKER_PROMPT, 'CTM_WORK_LEDGER off is the base prompt');
  assert.equal(off.includes(WORK_LEDGER_D7_LINE_F), false);
});

test('the CTM and shared receipt-id regexes are the same pattern (do not drift)', () => {
  assert.equal(SHARED_RECEIPT_ID_RE.source, CTM_RECEIPT_ID_RE.source);
  assert.equal(SHARED_RECEIPT_ID_RE.flags, CTM_RECEIPT_ID_RE.flags);
  assert.equal(SHARED_RECEIPT_ID_RE.flags.includes('g'), true, 'the pattern is global (callers use matchAll)');
});
