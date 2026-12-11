'use strict';

// @test-inputs: ../lib/lead-session-policy.js ../lib/launch-plan-worker.js ../lib/program/lane-launch.js

// Owner ruling: every
// INTERACTIVE Codex session — owner tab, sa/EM session and TL lane of BOTH arms — carries exactly one
// `-c model_auto_compact_token_limit=250000` at create AND at resume/restore. A delegated worker does
// not (lib/worker-context-policy.js owns its 244,800) and a Claude launch is untouched.
//
// THE SITE: the pair is applied on the PREPARED-PLAN argv, in the launch-plan worker —
// lib/launch-plan-worker.js#applyCodexCompactCap, called from `prepareLaunchPlan`'s codex branch on the
// line that takes `codexHealth.args` (the twin of the codex MCP-transport guard). It is no longer
// applied in lib/session-create/provider-process/parts/02-create-provider.js: a create with no trusted
// plan is refused before any spawn (lib/session-create/identity.js#prepareCreate) and a codex plan with
// no durable generation is refused too (parts/01-read-codex.js#prepareProviderSession), so the plan
// argv IS the spawn argv (lib/create/resolve-launch-params.js:159) — and both frozen functions are at
// their own ratchet ceilings, so the call had to cost them zero own-lines.
//
// TELEMETRY: the `lead-policy-applied {codex_compact_limit}` census row that the old spawn-site version
// wrote has NO home on this path — the plan worker thread has no `recordSessionDiagnostic` and the plan
// is deep-frozen (lib/launch-plan-pool.js#deepFreezePlan), so there is nothing to record it into
// without new wiring. Reported to the lead; the cap's own value is on the argv this file asserts.
//
// Tier: unit. Part 1 is the pure module; part 2 drives the REAL `prepareLaunchPlan` in-process (the
// harness pattern of tests-integration/codex-launch-mcp-gate.test.js / tests/claude-folder-trust.test.js)
// with a stub codex/claude binary in a temp dir and a pinned `codexVersion` (so no CLI probe is spawned),
// injected MCP probes (so no socket is opened), and asserts on the plan's own argv. No port, no PTY, no
// process.env write, no real session id.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { prepareLaunchPlan, applyCodexCompactCap } = require('../lib/launch-plan-worker');
const laneLaunch = require('../lib/program/lane-launch');
const policy = require('../lib/lead-session-policy');

const COMPACT_TOKEN = 'model_auto_compact_token_limit=';
const CAP_FLAG = 'CTM_CODEX_COMPACT_LIMIT';

// ── part 1: the pure cap ────────────────────────────────────────────────────────────────────────

test('the cap defaults to 250000 and an env override changes the value', () => {
  assert.equal(policy.CODEX_COMPACT_LIMIT_DEFAULT, 250000);
  assert.deepEqual(policy.codexCompactArgs({}, {}), ['-c', `${COMPACT_TOKEN}250000`]);
  // The value is the flag's, and only the flag's: an arm window, a ticket id or an agent role that is
  // not `worker` never moves it.
  assert.deepEqual(policy.codexCompactArgs({ agentRole: 'em' }, {}), ['-c', `${COMPACT_TOKEN}250000`]);
  assert.deepEqual(policy.codexCompactArgs({ agentRole: 'tl' }, {}), ['-c', `${COMPACT_TOKEN}250000`]);
  assert.deepEqual(policy.codexCompactArgs({}, { [CAP_FLAG]: '300000' }), ['-c', `${COMPACT_TOKEN}300000`]);
  assert.deepEqual(policy.codexCompactArgs({}, { [CAP_FLAG]: '20000' }), ['-c', `${COMPACT_TOKEN}20000`]);
  assert.deepEqual(policy.codexCompactArgs({}, { [CAP_FLAG]: '1000000' }), ['-c', `${COMPACT_TOKEN}1000000`]);
  // The lane twin is the SAME function: a lane is capped identically, on either arm.
  assert.deepEqual(policy.codexLaneCompactArgs({ ticketId: 'm3-lane-b' }, {}),
    policy.codexCompactArgs({}, {}));
  assert.deepEqual(policy.codexLaneCompactArgs({ ticketId: 't-gamma' }, { [CAP_FLAG]: '300000' }),
    ['-c', `${COMPACT_TOKEN}300000`]);
});

test('an invalid value falls back to 250000, and the literal 0 sets no key at all', () => {
  for (const bad of ['abc', '250000k', '1.5', '-1', '0x10', '9999', '1000001']) {
    assert.deepEqual(policy.codexCompactArgs({}, { [CAP_FLAG]: bad }), ['-c', `${COMPACT_TOKEN}250000`],
      `${bad} must fall back to the default`);
  }
  // The rule every flag in the module follows: '' is unset, '0' is "the key is NOT set".
  assert.deepEqual(policy.codexCompactArgs({}, { [CAP_FLAG]: '' }), ['-c', `${COMPACT_TOKEN}250000`]);
  assert.deepEqual(policy.codexCompactArgs({}, { [CAP_FLAG]: '0' }), []);
  // A delegated worker never gets the pair, whatever the flag says.
  assert.deepEqual(policy.codexCompactArgs({ agentRole: 'worker' }, { [CAP_FLAG]: '300000' }), []);
  assert.deepEqual(policy.codexLaneCompactArgs({ agentRole: 'worker' }, {}), []);
});

test('hasCodexCompactArg is the exactly-once rule, and it reads the key, not a prefix', () => {
  assert.equal(policy.hasCodexCompactArg(['-c', `${COMPACT_TOKEN}250000`]), true);
  assert.equal(policy.hasCodexCompactArg(['--sandbox', 'workspace-write', '-c', `${COMPACT_TOKEN}300000`]), true);
  assert.equal(policy.hasCodexCompactArg(['-m', 'gpt-6.1-sol', 'resume', 'thread-1']), false);
  assert.equal(policy.hasCodexCompactArg([]), false);
  assert.equal(policy.hasCodexCompactArg(undefined), false);
  assert.equal(policy.hasCodexCompactArg('model_auto_compact_token_limit=1'), false);
});

test('applyCodexCompactCap is pure — one pair, never doubled, never for a worker', () => {
  assert.deepEqual(applyCodexCompactCap(['--sandbox', 'workspace-write'], {}),
    ['-c', `${COMPACT_TOKEN}250000`, '--sandbox', 'workspace-write']);
  assert.deepEqual(applyCodexCompactCap(['-c', `${COMPACT_TOKEN}300000`], {}), ['-c', `${COMPACT_TOKEN}300000`],
    'an argv that already names the key is left byte-identical');
  assert.deepEqual(applyCodexCompactCap(['exec', 'resume', 't1'], { CTM_WORKER_AGENT: 'codex' }),
    ['exec', 'resume', 't1'], 'a worker launch env is never capped');
  assert.deepEqual(applyCodexCompactCap(undefined, {}), ['-c', `${COMPACT_TOKEN}250000`],
    'a non-array argv reads as the empty argv (which the cap then applies to, like a bare create)');
  assert.deepEqual(applyCodexCompactCap([], { [CAP_FLAG]: '0' }), [], 'the flag can switch the cap off');
});

// ── part 2: the real plan site ──────────────────────────────────────────────────────────────────

const ROOTS = [];
test.after(() => { for (const root of ROOTS) fs.rmSync(root, { recursive: true, force: true }); });

/** A temp launch root with stub `codex` and `claude` binaries (mode 0755) — never the host's CLIs. */
function makeLaunchRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-compact-cap-'));
  ROOTS.push(root);
  fs.mkdirSync(path.join(root, '.codex'), { recursive: true });
  for (const name of ['codex', 'claude']) {
    const bin = path.join(root, name);
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  return root;
}

/**
 * The plan spec. `codexVersion` is pinned so `codexCliVersionCached()` never spawns the stub, and both
 * MCP probes are injected so the readiness gate opens no socket (and waits 0 ms).
 */
function specFor(root, agent, args = [], extra = {}) {
  return {
    sessionId: 'compact-cap-spec',
    generation: 1,
    cmd: path.join(root, agent),
    args,
    cwd: root,
    homeDir: root,
    env: { HOME: root, PATH: root },
    codexVersion: '0.169.0',
    cliCacheFile: path.join(root, 'agent-cli-cache.json'),
    codexHome: path.join(root, '.codex'),
    memdaPort: 0,
    skipProjectConfig: true,
    skipSkillRepair: true,
    mcpProfile: 'full',
    codexTransportGuard: false,
    probeMcpGateway: async () => true,
    probeMemdaMcp: async () => true,
    ...extra,
  };
}

function capTokens(args) {
  return (Array.isArray(args) ? args : []).filter((arg) => String(arg).startsWith(COMPACT_TOKEN));
}

/** A ticket id that resolves to the requested arm (deterministic — laneArm hashes the id). */
function ticketForArm(arm) {
  for (let index = 0; index < 500; index += 1) {
    const ticketId = `T-CAP-${index}`;
    if (policy.laneArm(ticketId, { CTM_PROGRAM_LANE_COMPACT_WINDOW_B: '250000' }).arm === arm) return ticketId;
  }
  throw new Error(`no ticket id resolved to arm ${arm}`);
}

test('an owner tab and an EM codex plan each carry exactly one 250k pair', async () => {
  const root = makeLaunchRoot();
  for (const args of [[], ['--sandbox', 'workspace-write', '-m', 'gpt-6.1-sol']]) {
    const plan = await prepareLaunchPlan(specFor(root, 'codex', args));
    assert.equal(plan.agentType, 'codex');
    assert.deepEqual(capTokens(plan.args), [`${COMPACT_TOKEN}250000`], `plan argv: ${plan.args.join(' ')}`);
    const at = plan.args.indexOf(`${COMPACT_TOKEN}250000`);
    assert.equal(plan.args[at - 1], '-c', 'spelled as a codex config override');
    // The pair is a global option: it precedes any subcommand the argv carries.
    const resumeAt = plan.args.indexOf('resume');
    assert.ok(resumeAt === -1 || at < resumeAt, 'the global -c pair is placed before a subcommand');
    // Nothing the caller sent was dropped.
    for (const arg of args) assert.ok(plan.args.includes(arg), `${arg} must survive the plan`);
  }
});

test('a codex lane plan of arm A and of arm B carries exactly one pair — never doubled', async () => {
  const root = makeLaunchRoot();
  for (const arm of ['A', 'B']) {
    const ticketId = ticketForArm(arm);
    // The REAL lane argv builder, so this is the argv lib/program/lane-launch.js#buildLaneArgv hands the
    // create — which already carries the pair (both arms resolve to the same 250k cap).
    const built = laneLaunch.buildLaneArgv({ harness: 'codex-cli', model: 'gpt-6.1-sol', ticketId, env: {} });
    assert.equal(built.applied, true, `arm ${arm}: the lane argv must build`);
    assert.deepEqual(capTokens(built.args), [`${COMPACT_TOKEN}250000`], `arm ${arm} lane argv`);
    const plan = await prepareLaunchPlan(specFor(root, 'codex', built.args));
    assert.deepEqual(capTokens(plan.args), [`${COMPACT_TOKEN}250000`],
      `arm ${arm} (${ticketId}): the plan must not add a second pair — ${plan.args.join(' ')}`);
    assert.deepEqual(plan.args.filter((arg) => String(arg) === '-c').length >= 1, true);
  }
});

test('a codex resume/restore plan carries the pair, and it precedes the resume subcommand', async () => {
  const root = makeLaunchRoot();
  const plan = await prepareLaunchPlan(specFor(root, 'codex', ['--sandbox', 'workspace-write', '-m', 'gpt-6.1-sol', 'resume', 'thread-invented-1']));
  assert.deepEqual(capTokens(plan.args), [`${COMPACT_TOKEN}250000`], `restore argv: ${plan.args.join(' ')}`);
  assert.ok(plan.args.indexOf(`${COMPACT_TOKEN}250000`) < plan.args.indexOf('resume'),
    'the pair cannot be read as the resume target');
  assert.ok(plan.args.includes('thread-invented-1'), 'the resume target survives');
});

test('the plan site reads the flag from the launch env, and an argv that already names the key wins', async () => {
  const root = makeLaunchRoot();
  assert.deepEqual(capTokens((await prepareLaunchPlan(specFor(root, 'codex', [], { env: { HOME: root, PATH: root, [CAP_FLAG]: '300000' } }))).args),
    [`${COMPACT_TOKEN}300000`]);
  assert.deepEqual(capTokens((await prepareLaunchPlan(specFor(root, 'codex', [], { env: { HOME: root, PATH: root, [CAP_FLAG]: 'abc' } }))).args),
    [`${COMPACT_TOKEN}250000`], 'an invalid value falls back to the default');
  assert.deepEqual((await prepareLaunchPlan(specFor(root, 'codex', [], { env: { HOME: root, PATH: root, [CAP_FLAG]: '0' } }))).args
    .filter((arg) => String(arg).startsWith(COMPACT_TOKEN)), [], 'the cap can be switched off');
  // An owner-set value on the argv is kept exactly as it is (the exactly-once rule reads the KEY).
  const preset = ['-c', `${COMPACT_TOKEN}300000`, '--sandbox', 'workspace-write'];
  const plan = await prepareLaunchPlan(specFor(root, 'codex', preset));
  assert.deepEqual(capTokens(plan.args), [`${COMPACT_TOKEN}300000`]);
});

test('a codex worker launch is never capped, whatever the flag says', async () => {
  const root = makeLaunchRoot();
  // The exact worker env mark lib/create/resolve-launch-params.js#resolveWorkerLaunchParams mints.
  const workerEnv = { HOME: root, PATH: root, CTM_WORKER_AGENT: 'codex', CTM_WORKER_TOKEN: 'ctmw-invented' };
  const workerArgs = ['exec', '--skip-git-repo-check', '--json', '-s', 'workspace-write',
    '--add-dir', '/tmp/reports', '-c', 'mcp_servers={}', 'resume', 'thread-invented-2', 'go'];
  const plan = await prepareLaunchPlan(specFor(root, 'codex', workerArgs, {
    env: { ...workerEnv, [CAP_FLAG]: '300000' },
  }));
  assert.deepEqual(capTokens(plan.args), [], `worker argv: ${plan.args.join(' ')}`);
  assert.ok(!plan.args.some((arg) => String(arg).includes('model_auto_compact_token_limit')));
  // ...and the worker's own argv content is untouched.
  for (const arg of workerArgs) assert.ok(plan.args.includes(arg), `${arg} must survive for a worker`);
});

test('a Claude plan argv is byte-identical (no codex pair, no codex guard argv)', async () => {
  const root = makeLaunchRoot();
  for (const args of [['--resume', 'cls-invented-1'], []]) {
    const plan = await prepareLaunchPlan(specFor(root, 'claude', args));
    assert.equal(plan.agentType, 'claude');
    assert.deepEqual(plan.args, args, `Claude argv changed: ${plan.args.join(' ')}`);
    assert.deepEqual(capTokens(plan.args), []);
  }
});
