'use strict';

// A maintenance-only launch-plan refresh times each of the four
// maintenance steps (rollout-index build, agent CLI cache lookup, Memda MCP ensure, codex
// skill-repair walk) so the launch-plan-pool/[resume] ledger can see which one crosses the
// requestTimeoutMs cap, and posts one `progress` postMessage per completed step so the pool can
// report `lastStep=` even on a timeout (where prepareLaunchPlan() never returns).
//
// refreshLaunchMaintenance() itself only times the first 3 steps (rollout-index, CLI cache, MCP
// ensure) -- the 4th, the codex skill-repair walk, is timed around prepareLaunchPlan()'s OWN
// (pre-existing, single) `codexLaunchHealth.prepareCodexLaunch({ skipSkillRepair: false, ... })`
// call, rather than a second dedicated call inside refreshLaunchMaintenance. That second call
// would run the whole-skill-tree walk (codex-launch-health.js's skillRepairScanSignature) TWICE
// per maintenance refresh -- a real behaviour change this check forbids (an earlier review finding). So
// this test drives the full `prepareLaunchPlan({ maintenanceOnly: true, cmd: 'codex', ... })`
// path -- the function that now produces the complete `{ ok, rolloutIdxMs, cliMs, mcpEnsureMs,
// skillWalkMs, totalMs, lastStep }` object (on `result.maintenance.timing`) -- and asserts
// `prepareCodexLaunch` is called exactly once.
//
// Direct calls inject a progress port per invocation. Bundle peers may import the
// worker module first, so progress capture cannot depend on mutating the global
// worker_threads.parentPort before the first require().

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const posted = [];
const progressPort = { postMessage: (msg) => posted.push(msg) };

const { prepareLaunchPlan } = require('../lib/launch-plan-worker');
const sessionHistory = require('../lib/session-history');
const agentCliCache = require('../lib/agent-cli-cache');
const memdaMcpAutoConfig = require('../lib/memda-mcp-auto-config');
const codexLaunchHealth = require('../lib/codex-launch-health');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// getAvailableAgents / prepareCodexLaunch run synchronously (not awaited) in
// refreshLaunchMaintenance / prepareLaunchPlan, so a real elapsed duration for them has to be a
// busy-wait, not an async sleep.
function busyWaitMs(ms) {
  const start = Date.now();
  while (Date.now() - start < ms) { /* spin */ }
}

test('a maintenance-only refresh times all four steps, posts one progress message per step, and calls prepareCodexLaunch exactly once', async () => {
  const originals = {
    prebuildCodexRolloutIndex: sessionHistory.prebuildCodexRolloutIndex,
    getAvailableAgents: agentCliCache.getAvailableAgents,
    ensureMemdaMcpForAgentSession: memdaMcpAutoConfig.ensureMemdaMcpForAgentSession,
    prepareCodexLaunch: codexLaunchHealth.prepareCodexLaunch,
  };
  let prepareCodexLaunchCalls = 0;
  sessionHistory.prebuildCodexRolloutIndex = async () => { await sleep(5); };
  agentCliCache.getAvailableAgents = () => { busyWaitMs(10); return { generatedAt: Date.now(), agents: {} }; };
  memdaMcpAutoConfig.ensureMemdaMcpForAgentSession = async () => { await sleep(15); return { ok: true }; };
  codexLaunchHealth.prepareCodexLaunch = () => {
    prepareCodexLaunchCalls += 1;
    busyWaitMs(20);
    return {
      args: [],
      skillReport: null,
      mcpReport: { args: [], disabled: [] },
      projectTrustReport: { args: [], added: false },
      transportReport: { args: [], added: false },
      timings: { skillWalkMs: -1, cfgMs: -1 },
    };
  };
  posted.length = 0;

  try {
    const result = await prepareLaunchPlan({
      maintenanceOnly: true,
      cmd: 'codex',
      args: [],
      cwd: os.tmpdir(),
      env: {},
      homeDir: os.tmpdir(),
      cliCacheFile: '',
      memdaPort: 0,
      skipProjectConfig: true,
      skipSkillRepair: false,
      codexTransportGuard: false,
    }, progressPort);

    assert.equal(prepareCodexLaunchCalls, 1, 'prepareCodexLaunch must be called exactly once per maintenance refresh');

    const timing = result.maintenance && result.maintenance.timing;
    assert.ok(timing, 'expected result.maintenance.timing to be populated for a maintenanceOnly refresh');
    assert.equal(timing.ok, true);
    for (const key of ['rolloutIdxMs', 'cliMs', 'mcpEnsureMs', 'skillWalkMs', 'totalMs']) {
      assert.ok(Number.isInteger(timing[key]), `${key} should be an integer, got ${timing[key]}`);
      assert.ok(timing[key] >= 0, `${key} should be >= 0, got ${timing[key]}`);
    }
    const maxStep = Math.max(timing.rolloutIdxMs, timing.cliMs, timing.mcpEnsureMs, timing.skillWalkMs);
    assert.ok(timing.totalMs >= maxStep, `totalMs (${timing.totalMs}) should be >= max step (${maxStep})`);
    assert.equal(timing.lastStep, 'skillWalk', 'lastStep should name the final step');

    // A maintenanceOnly request still runs the REST of prepareLaunchPlan (cliResolve, the codex
    // block, resumePreflight/transcriptStat, fingerprint, ...), so the full posted list now also
    // carries the 8 real-launch step names alongside the 4 maintenance ones -- 12 total. The 4
    // maintenance names keep firing exactly where they did before this change (their own
    // sub-sequence, unchanged), which is what this test originally asserted; the 8 new names are
    // asserted as their own ordered sub-sequence below (their exact interleave with the 4 is an
    // implementation detail of where each step's code happens to sit, not a wire contract).
    const allProgressMessages = posted.filter((m) => m && m.type === 'progress');
    const MAINTENANCE_STEPS = ['rolloutIdx', 'cli', 'mcpEnsure', 'skillWalk'];
    const REAL_LAUNCH_STEPS = [
      'cwdGuard', 'projectConfig', 'cliResolve', 'codexHealth',
      'mcpProbe', 'resumePreflight', 'transcriptStat', 'fingerprint',
    ];
    const progressMessages = allProgressMessages.filter((m) => MAINTENANCE_STEPS.includes(m.step));
    assert.deepEqual(
      progressMessages.map((m) => m.step),
      ['rolloutIdx', 'cli', 'mcpEnsure', 'skillWalk'],
      'exactly one progress message per step, in step order',
    );
    const realLaunchMessages = allProgressMessages.filter((m) => REAL_LAUNCH_STEPS.includes(m.step));
    assert.deepEqual(
      realLaunchMessages.map((m) => m.step),
      REAL_LAUNCH_STEPS,
      'a maintenanceOnly request also posts the 8 real-launch steps, in order, on top of the 4 maintenance ones',
    );
    assert.equal(allProgressMessages.length, MAINTENANCE_STEPS.length + REAL_LAUNCH_STEPS.length, 'a maintenance request posts 4 + 8 = 12 progress messages total');
    for (const msg of allProgressMessages) {
      assert.equal(typeof msg.elapsedMs, 'number');
      assert.ok(msg.elapsedMs >= 0);
      // launch-plan-pool.js resolves a progress message's pending entry via the SLOT's
      // busyRequestId, not a requestId on the message itself — the worker must never post
      // one (see postProgress in ../lib/launch-plan-worker.js). Documents the exact wire
      // contract the pool relies on.
      assert.deepEqual(Object.keys(msg).sort(), ['elapsedMs', 'step', 'type'].sort());
    }
  } finally {
    sessionHistory.prebuildCodexRolloutIndex = originals.prebuildCodexRolloutIndex;
    agentCliCache.getAvailableAgents = originals.getAvailableAgents;
    memdaMcpAutoConfig.ensureMemdaMcpForAgentSession = originals.ensureMemdaMcpForAgentSession;
    codexLaunchHealth.prepareCodexLaunch = originals.prepareCodexLaunch;
  }
});

// today a REAL (non-maintenance) launch posts no progress at all -- only a maintenanceOnly
// readiness refresh did. This test drives a real codex launch through prepareLaunchPlan and
// asserts the 8-step sequence names the SAME shape (`{type,step,elapsedMs}`) the maintenance
// steps already use, in the exact order the launch sequence requires, so a pool timeout on a real launch
// can finally report `lastStep=` too (see tests/launch-plan-pool-progress-timeout.test.js's
// CodexHealth case and tests/restore-failed-wire-contract.test.js's).
test('a real (non-maintenance) codex launch posts the 8 real-launch progress steps, in order', async () => {
  const originals = {
    prepareCodexLaunch: codexLaunchHealth.prepareCodexLaunch,
  };
  codexLaunchHealth.prepareCodexLaunch = () => ({
    args: [],
    skillReport: null,
    mcpReport: { args: [], disabled: [] },
    projectTrustReport: { args: [], added: false },
    transportReport: { args: [], added: false },
    timings: { skillWalkMs: -1, cfgMs: -1 },
  });
  posted.length = 0;

  try {
    await prepareLaunchPlan({
      // maintenanceOnly intentionally omitted/false -- this is the real-launch path.
      cmd: 'codex',
      args: [],
      cwd: os.tmpdir(),
      env: {},
      homeDir: os.tmpdir(),
      cliCacheFile: '',
      memdaPort: 0,
      skipProjectConfig: true,
      skipSkillRepair: false,
      codexTransportGuard: false,
      // Inject fakes so mcpReadinessGate never touches a real socket, even
      // though NODE_TEST_CONTEXT already makes the gate a no-op absent these.
      probeMcpGateway: async () => true,
      probeMemdaMcp: async () => true,
    }, progressPort);

    const progressMessages = posted.filter((m) => m && m.type === 'progress');
    assert.deepEqual(
      progressMessages.map((m) => m.step),
      ['cwdGuard', 'projectConfig', 'cliResolve', 'codexHealth', 'mcpProbe', 'resumePreflight', 'transcriptStat', 'fingerprint'],
      'exactly the 8 real-launch progress steps, in order',
    );
    for (const msg of progressMessages) {
      assert.equal(typeof msg.elapsedMs, 'number');
      assert.ok(msg.elapsedMs >= 0);
      assert.deepEqual(Object.keys(msg).sort(), ['elapsedMs', 'step', 'type'].sort());
    }
  } finally {
    codexLaunchHealth.prepareCodexLaunch = originals.prepareCodexLaunch;
  }
});

// Acceptance: a maintenance refresh (`_refreshLaunchReadiness`'s `maintenanceOnly:true` request)
// gets the SAME single-round probe every real launch gets -- never the server-side bounded wait,
// which server.js only ever awaits for a real launch's plan (`_awaitCodexMcpReadinessForPlan`).
// Always-false injected probes must therefore still complete near-instantly.
test('a maintenance refresh with always-false injected probes completes with no wait (waitedMs === 0, not the server-side bounded wait)', async () => {
  const originals = { prepareCodexLaunch: codexLaunchHealth.prepareCodexLaunch };
  codexLaunchHealth.prepareCodexLaunch = () => ({
    args: [],
    skillReport: null,
    mcpReport: { args: [], disabled: [] },
    projectTrustReport: { args: [], added: false },
    transportReport: { args: [], added: false },
    timings: { skillWalkMs: -1, cfgMs: -1 },
  });
  posted.length = 0;

  try {
    const plan = await prepareLaunchPlan({
      maintenanceOnly: true,
      cmd: 'codex',
      args: [],
      cwd: os.tmpdir(),
      env: {},
      homeDir: os.tmpdir(),
      cliCacheFile: '',
      memdaPort: 0,
      skipProjectConfig: true,
      skipSkillRepair: false,
      codexTransportGuard: false,
      probeMcpGateway: async () => false,
      probeMemdaMcp: async () => false,
    }, progressPort);

    const mcpProbeMsg = posted.find((m) => m && m.type === 'progress' && m.step === 'mcpProbe');
    assert.ok(mcpProbeMsg, 'expected an mcpProbe progress message');
    assert.equal(typeof mcpProbeMsg.elapsedMs, 'number');
    // "No wait" is proved structurally, not by a wall-clock bound: the gate is exactly
    // one round with maxWaitMs:0, so waitedMs===0 by construction -- the server-side bounded
    // wait (lib/codex-mcp-launch-wait.js) never ran here.
    assert.equal(plan.maintenance.codexHealth.mcpReadinessGate.waitedMs, 0);
  } finally {
    codexLaunchHealth.prepareCodexLaunch = originals.prepareCodexLaunch;
  }
});
